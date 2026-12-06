import { isCliEntry } from './cli-entry.ts';
import path from 'node:path';
import { publishProductionTarget, readProductionTarget } from '../src/production-target.js';

const usage = 'Usage: npm run target:publish -- --source <proposed-target.json> --output <current-target.json>';

function lookupEnvValue(environment: NodeJS.ProcessEnv, name: string | undefined) {
  if (!environment || !name) return undefined;
  if (Object.hasOwn(environment, name)) return environment[name];
  if (process.platform === 'win32') {
    const targetKey = name.toUpperCase();
    for (const [key, value] of Object.entries(environment)) {
      if (key.toUpperCase() === targetKey) return value;
    }
  }
  return undefined;
}

function redactConnectionSecrets(description: string, connection: string | undefined, environment: NodeJS.ProcessEnv) {
  let message = description;
  const sources = [connection];
  for (const key of ['PGPASSWORD', 'MEDIAMANAGER_POSTGRES', 'MEDIAMANAGER_TEST_POSTGRES']) {
    const envVal = lookupEnvValue(environment, key);
    if (envVal) sources.push(envVal);
  }
  const tokens = new Set<string>();
  for (const value of sources) {
    if (typeof value !== 'string' || !value) continue;
    tokens.add(value);
    try {
      const parsed = new URL(value);
      if (parsed.password) {
        tokens.add(parsed.password);
        try { tokens.add(decodeURIComponent(parsed.password)); } catch {}
      }
      for (const [k, v] of parsed.searchParams.entries()) {
        if (k.toLowerCase() === 'password' && v) {
          tokens.add(v);
          try { tokens.add(encodeURIComponent(v)); } catch {}
        }
      }
    } catch { /* non-URL libpq string handled below */ }
    for (const match of value.matchAll(/\bpassword\s*=\s*(?:'((?:\\.|[^'])*)'|"((?:\\.|[^"])*)"|([^\s;]+))/giu)) {
      const secret = match[1] ?? match[2] ?? match[3];
      if (secret) {
        tokens.add(secret);
        const unescaped = secret.replace(/\\(.)/gu, '$1');
        if (unescaped && unescaped !== secret) tokens.add(unescaped);
      }
    }
  }
  if (typeof connection === 'string' && connection) {
    message = message.replaceAll(connection, '[PostgreSQL connection redacted]');
    tokens.delete(connection);
  }
  for (const token of [...tokens].sort((a, b) => b.length - a.length)) {
    message = message.replaceAll(token, '[REDACTED]');
  }
  return message
    .replace(/\b(?:postgres(?:ql)?|socket):\/\/[^\s"'<>]+/giu, 'postgresql://[REDACTED]')
    .replace(/\bsocket:[^\s"'<>]+/giu, 'socket:[REDACTED]')
    .replace(/\b(password\s*=\s*)(?:'(?:\\.|[^'])*'|"(?:\\.|[^"])*"|[^\s;]+)/giu, '$1[REDACTED]');
}

export async function runPublishTargetCli(argv = process.argv.slice(2), { environment = process.env, stdout = process.stdout, stderr = process.stderr }: {
  environment?: NodeJS.ProcessEnv; stdout?: Pick<NodeJS.WritableStream, 'write'>; stderr?: Pick<NodeJS.WritableStream, 'write'>;
} = {}) {
  if (argv.length === 1 && argv[0] === '--help') { stdout.write(usage + '\n'); return 0; }
  let target;
  try {
    const options: Record<string, string | undefined> = {};
    for (let index = 0; index < argv.length; index += 2) {
      const name = argv[index], value = argv[index + 1];
      if (!['--source', '--output'].includes(name) || Object.hasOwn(options, name)
        || typeof value !== 'string' || !value || value.startsWith('--') || /[\0\r\n]/u.test(value)) throw new Error(usage);
      options[name] = path.resolve(value);
    }
    if (!options['--source'] || !options['--output']) throw new Error(usage);
    target = await readProductionTarget(options['--source']);
    const result = await publishProductionTarget(options['--output'], target, { environment });
    stdout.write(JSON.stringify({ ok: true, ...result }) + '\n'); return 0;
  } catch (error) {
    const connection = target && lookupEnvValue(environment, target.postgresUrlEnvironment);
    const message = redactConnectionSecrets(String(error && typeof error === 'object' && 'message' in error ? error.message ?? error : error), connection, environment);
    stderr.write(JSON.stringify({ ok: false, error: { message } }) + '\n'); return 1;
  }
}

if (isCliEntry(import.meta)) {
  process.exitCode = await runPublishTargetCli();
}
