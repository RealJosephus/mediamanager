import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { directory } from '../../src/migration/emby/files.js';
import { isCliEntry } from '../cli-entry.ts';
import { collectConnectionSecrets, parseNamedOptions, readExplicitPostgresUrl, redactMessage } from './cli-common.ts';
import { describePlan, executeAssistant, planAssistant, ReviewError, reviewFolders } from './assistant-plan.ts';
import type { Input, Job } from './assistant-plan.ts';

const usage = `
Usage:
npm run instance:assistant -- [--workspace <existing-private-directory>] [--client-origin <trusted-client-origin>]
  [--jellyfin <program-data>] [--config <config>] [--cache <cache>] [--log <logs>]
  [--emby <program-data>] [--instance <MediaManager-root>] [--template <Emby-template>]
  [--metadata-root <directory>] [--template-metadata-root <directory>] [--asset-roots <json>]
  [--paths <json>] [--rclone-mounts <json>] [--mount-contract <json>]

Set MEDIAMANAGER_POSTGRES privately. This single-operation assistant listens
only on 127.0.0.1:17747. Open Add source in a trusted MediaManager client.
For a web client authorize its exact origin, including the port. The pairing
code grants local migration access. Keep it private. Do not expose this port.
An SSH local forward must bind to 127.0.0.1 on your own computer.
The default workspace is the operating system user's home directory.
Stop both services before review. Keep this terminal open until verification.
`;

const bodyLimit = 65536;
const nativeOrigins = new Set(['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost']);
function allowedOrigin(origin: string) {
  const url = new URL(origin);
  if (url.origin !== origin || !(url.protocol === 'https:' ||
    url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    throw new Error('Use an exact HTTPS or local client origin without path or credentials.');
  return url.origin;
}
export async function startAssistant(argv: readonly string[], environment = process.env, port = 17747,
  log: (reason: unknown) => void = () => {}) {
  const args = parseNamedOptions(argv, { optional: ['--workspace', '--client-origin', '--jellyfin', '--config',
    '--log', '--cache', '--emby', '--instance', '--template', '--metadata-root', '--template-metadata-root',
    '--asset-roots', '--paths', '--rclone-mounts', '--mount-contract'] });
  const workspace = await directory(args['--workspace'] ?? homedir());
  readExplicitPostgresUrl({ '--postgres-url-env': 'MEDIAMANAGER_POSTGRES' }, environment);
  const browser = args['--client-origin'] && allowedOrigin(args['--client-origin']);
  const secret = randomBytes(24).toString('base64url'), proof = randomBytes(16).toString('base64url');
  const expected = Buffer.from('Bearer ' + secret);
  let pending: { id: string; input: Input; plan: Awaited<ReturnType<typeof planAssistant>>; expires: number } | undefined;
  let job: Job | undefined, reviewing = false, bound: string | undefined, idle: NodeJS.Timeout;
  const refresh = () => {
    clearTimeout(idle);
    idle = setTimeout(() => {
      if (job?.state === 'running' || reviewing) refresh();
      else server.close();
    }, 30 * 60_000);
    idle.unref();
  };
  const problem = (reason: unknown) => {
    if (reason instanceof ReviewError) return reason.message;
    log(reason);
    return 'operator';
  };
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (request, response) => {
    const reply = (code: number, data: object) => {
      response.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      response.end(JSON.stringify(data));
    };
    const origin = request.headers.origin;
    if (request.headers.host !== '127.0.0.1:' + request.socket.localPort || request.url !== '/v1/migration'
      || request.socket.remoteAddress !== '127.0.0.1' || origin !== undefined && !nativeOrigins.has(origin) && origin !== browser)
      return reply(403, {});
    if (origin) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Access-Control-Allow-Methods', 'POST');
      response.setHeader('Access-Control-Allow-Headers', 'authorization,content-type');
      response.setHeader('Access-Control-Allow-Private-Network', 'true');
      response.setHeader('Vary', 'Origin');
    }
    if (request.method === 'OPTIONS') return reply(204, {});
    const auth = Buffer.from(request.headers.authorization ?? '');
    const owner = origin ?? 'native';
    if (request.method !== 'POST' || request.headers['content-type'] !== 'application/json' ||
      auth.length !== expected.length || !timingSafeEqual(auth, expected) || bound !== undefined && owner !== bound)
      return reply(403, {});
    try {
      const blocks: Buffer[] = [];
      let size = 0;
      for await (const block of request) {
        size += block.length;
        if (size > bodyLimit) return reply(413, {});
        blocks.push(block);
      }
      const input: Input = JSON.parse(Buffer.concat(blocks).toString('utf8'));
      if (!input || Array.isArray(input) || typeof input !== 'object') return reply(400, {});
      if (bound !== undefined && bound !== owner) return reply(403, {});
      bound = owner;
      refresh();
      if (input.action === 'status') return reply(200, { proof, workspace,
        schema: environment.MEDIAMANAGER_POSTGRES_SCHEMA || 'media', ...job ?? { state: 'idle' } });
      if (job || reviewing) return reply(409, { problem: 'active' });
      if (input.action === 'folders') {
        if (!pending || pending.id !== input.id || pending.expires <= Date.now()) return reply(409, { problem: 'changed' });
        reviewing = true;
        try {
          const next = await reviewFolders(args, pending.input, pending.plan, input.paths, environment);
          pending = { id: randomUUID(), ...next, expires: Date.now() + 15 * 60_000 };
          return reply(200, { id: pending.id, plan: describePlan(next.plan) });
        } finally { reviewing = false; }
      }
      if (input.action === 'review') {
        pending = undefined;
        reviewing = true;
        try {
          const { direction, name, source, schema, compact, reuse, stopped, port } = input;
          const fields = { direction, name, source, schema, compact, reuse, stopped, port };
          const plan = await planAssistant(args, fields, environment);
          pending = { id: randomUUID(), input: fields, plan, expires: Date.now() + 15 * 60_000 };
          return reply(200, { id: pending.id, plan: describePlan(plan) });
        } finally { reviewing = false; }
      }
      if (input.action !== 'execute' || !pending || pending.id !== input.id || pending.expires <= Date.now())
        return reply(409, { problem: 'changed' });
      if (input.confirm !== true || input.stopped !== true ||
        pending.plan.metadataMode === 'reuse' && input.exclusive !== true) return reply(400, { problem: 'confirm' });
      const { input: reviewed, plan } = pending;
      pending = undefined;
      job = { state: 'running' };
      void executeAssistant(args, reviewed, plan, input, environment).then(receipt => {
        job = { state: 'done', receipt };
      }, reason => {
        // Never log a submitted password or a native account record.
        job = { state: 'failed', problem: reason instanceof ReviewError ? reason.message : 'operator' };
        if (typeof input.password !== 'string') problem(reason);
      }).finally(refresh);
      return reply(202, job);
    } catch (reason) { return reply(400, { problem: reason instanceof SyntaxError ? 'request' : problem(reason) }); }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  server.once('close', () => clearTimeout(idle));
  refresh();
  return { server, code: secret + '.' + proof, workspace };
}
if (isCliEntry(import.meta)) {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === '--help') process.stdout.write(usage);
  else {
    const secrets = collectConnectionSecrets(argv, process.env, [process.env.MEDIAMANAGER_POSTGRES ?? '']);
    const log = (error: unknown) => process.stderr.write(redactMessage(error instanceof Error ? error.message : 'Assistant failed', secrets) + '\n');
    try {
      const { code, workspace } = await startAssistant(argv, process.env, 17747, log);
      process.stdout.write('Private migration workspace: ' + workspace + '\nPairing code: ' + code + '\n');
    } catch (error) { log(error); process.exitCode = 1; }
  }
}
