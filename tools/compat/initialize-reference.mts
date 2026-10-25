import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { verifyNativeBuild } from '../validation/native-build-inputs.ts';
import { describeFile } from '../validation/inventory.ts';
import { prepareNativeApplicationData } from '../validation/native-application-data.ts';
import { validationExecutable } from '../validation/paths.ts';
import { assertFreshReferenceOutput, captureReferenceInput } from './reference-inputs.ts';
import { resolveNativeTools, verifyNativeProcessInputs } from './native-process-inputs.ts';

const [destination, ...extra] = process.argv.slice(2);
if (!destination || extra.length) throw new Error('Usage: node tools/compat/initialize-reference.mts NEW_OUTPUT_DIRECTORY (requires the same-run native build environment)');
const build = await verifyNativeBuild();
const { dotnet, ffmpeg, executables } = await resolveNativeTools();
const dll = build.dll, outputRoot = path.resolve(destination), root = path.join(outputRoot, 'instance');
assertFreshReferenceOutput(outputRoot, [build.root, ...executables.flatMap(executable =>
  [executable, ...executable.dispatch].map(identity => path.dirname(identity.filename)))]);
const initializer = await describeFile(fileURLToPath(import.meta.url));
const nativeProcessInputs = await describeFile(fileURLToPath(new URL('./native-process-inputs.ts', import.meta.url)));
const nativeApplicationData = await describeFile(fileURLToPath(new URL('../validation/native-application-data.ts', import.meta.url)));
await mkdir(root, { recursive: true });
for (const name of ['data', 'config', 'cache', 'log']) await mkdir(path.join(root, name));
const { runtimeEnvironment, subtitleEditDataDirectory } = await prepareNativeApplicationData(root);
const listener = net.createServer();
listener.listen(0, '127.0.0.1');
await once(listener, 'listening');
const port = (listener.address() as { port: unknown }).port;
await new Promise<Error | undefined>(resolve => listener.close(resolve));
await writeFile(path.join(root, 'config', 'network.xml'), `<?xml version="1.0" encoding="utf-8"?>
<NetworkConfiguration>
  <InternalHttpPort>${port}</InternalHttpPort><PublicHttpPort>${port}</PublicHttpPort>
  <AutoDiscovery>false</AutoDiscovery><EnableUPnP>false</EnableUPnP>
  <EnableIPv4>true</EnableIPv4><EnableIPv6>false</EnableIPv6>
  <EnableHttps>false</EnableHttps><RequireHttps>false</RequireHttps>
  <EnableRemoteAccess>false</EnableRemoteAccess>
  <LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses>
</NetworkConfiguration>
`);
const args = [dll, '--nowebclient', '--datadir', path.join(root, 'data'), '--configdir', path.join(root, 'config'),
  '--cachedir', path.join(root, 'cache'), '--logdir', path.join(root, 'log'), '--ffmpeg', ffmpeg];
const childEnvironment = { ...process.env, ...runtimeEnvironment, MEDIAMANAGER_DOTNET: dotnet };
const child = spawn(validationExecutable('dotnet', childEnvironment), args, { cwd: root, env: childEnvironment,
  windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
const ended = once(child, 'exit');
ended.catch(() => {});
let output = '', spawnError, token: string;
child.stdout.on('data', chunk => { output += chunk; });
child.stderr.on('data', chunk => { output += chunk; });
child.on('error', error => { spawnError = error; });
const password = randomBytes(32).toString('base64url');
const redact = (value: string) => value.replaceAll(password, '[isolated password redacted]').replaceAll(token ?? '\0', '[isolated token redacted]');
const base = `http://127.0.0.1:${port}`;
const observations: Array<{ route: string | URL; status: number }> = [] as Array<{ route: string | URL; status: number; } | { route: string; status: number; }>;
async function call(route: string | URL, { body, auth = false }: { body?: { ServerName?: string; UICulture?: string; MetadataCountryCode?: string; PreferredMetadataLanguage?: string;  Name?: unknown; Username?: unknown;  Password?: string; Pw?: string; }; auth?: boolean } = {}) {
  const response = await fetch(new URL(route, base), {
    method: body !== undefined || route === '/Startup/Complete' || route === '/System/Shutdown' ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: auth ? `MediaBrowser Token="${token}"`
      : 'MediaBrowser Client="CompatibilityValidation", Device="IsolatedReference", DeviceId="reference-initializer", Version="1.0"' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5000),
  });
  observations.push({ route, status: response.status });
  const text = await response.text();
  if (!response.ok) throw new Error(`Reference ${route} returned ${response.status}: ${redact(text).slice(0, 1000)}`);
  return text ? JSON.parse(text) : null;
}
let report: { schemaVersion: number; createdAt: string; root: string; port: unknown; base: string; initializedFromEmpty: boolean; credentialsRecorded: boolean; initializer: unknown; nativeProcessInputs: unknown; nativeApplicationData: unknown; executables: unknown; runtimeEnvironment: NodeJS.ProcessEnv; subtitleEditDataDirectory: string | undefined; build: { root: typeof build.root; identitySha256: typeof build.identitySha256; runtimeIdentitySha256: typeof build.runtimeIdentitySha256; source: typeof build.receipt.source; commit: typeof build.receipt.commit; runId: typeof build.receipt.runId; runAttempt: typeof build.receipt.runAttempt; runtimeEntriesSha256: typeof build.runtimeEntriesSha256; runtimeUnchanged: boolean }; dotnet: string; dll: string; ffmpeg: string; serverId: (Awaited<ReturnType<typeof call>>)['Id']; version: (Awaited<ReturnType<typeof call>>)['Version']; observations: Array<{ route: string | URL; status: number; }>; database: { filename: string; sha256: string; tables: number; migrationHistory: number; }; assemblies: Awaited<Promise<{ name: string; sha256: string; }[]>>; process: { pid: number | undefined; exitCode: number; signalCode: NodeJS.Signals | null; stopped: boolean; }; limitations: string[]; instanceEntriesSha256?: (Awaited<ReturnType<typeof captureReferenceInput>>)['entriesSha256'] } | undefined, failure, buildIdentityChange: { before: typeof build.identitySha256; after: (Awaited<ReturnType<typeof verifyNativeBuild>>)['identitySha256']; entries: unknown } | undefined;
try {
  let initialUser;
  for (let attempt = 0; attempt < 300; attempt++) {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Reference exited during initialization: ${redact(output.slice(-4000))}`);
    try {
      const response = await fetch(`${base}/Startup/User`, { signal: AbortSignal.timeout(500) });
      if (response.ok && response.headers.get('content-type')?.includes('application/json')) {
        initialUser = await response.json();
        observations.push({ route: '/Startup/User', status: response.status });
        break;
      }
      await response.body?.cancel();
    } catch {}
    if (attempt === 299) throw new Error('Reference did not become ready within the bounded startup wait.');
    await delay(200);
  }
  await call('/Startup/User', { body: { Name: initialUser.Name, Password: password } });
  const authentication = await call('/Users/AuthenticateByName', { body: { Username: initialUser.Name, Pw: password } });
  token = authentication.AccessToken;
  await call('/Startup/Configuration', { body: { ServerName: 'IsolatedCompatibilityReference', UICulture: 'en-US', MetadataCountryCode: 'US', PreferredMetadataLanguage: 'en' } });
  await call('/Startup/Complete');
  const info = await call('/System/Info', { auth: true });
  await call('/System/Shutdown', { auth: true });
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([ended, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Reference shutdown timed out.')), 10000); })]);
  } finally { clearTimeout(timer); }
  if (child.exitCode !== 0) throw new Error(`Reference shutdown was unsuccessful: ${child.exitCode}/${child.signalCode}`);
  const after = await verifyNativeBuild();
  if (after.identitySha256 !== build.identitySha256) {
    type BuildEntry = (typeof build.identityEntries)[number];
    type ChildEntry = NonNullable<Extract<BuildEntry, { entries?: unknown }>['entries']>[number];
    const flatten = (entries: readonly BuildEntry[]) => {
      const values = new Map<string, { bytes?: number; kind?: string; sha256?: string }>();
      const visit = (entry: BuildEntry | ChildEntry, filename: string) => {
        values.set(filename, { kind: entry.kind, sha256: ('sha256' in entry ? entry.sha256 : undefined) ?? ('entriesSha256' in entry ? entry.entriesSha256 : undefined),
          ...('bytes' in entry && entry.bytes != null ? { bytes: entry.bytes } : {}) });
        for (const child of ('entries' in entry ? entry.entries : undefined) ?? []) visit(child, path.join(filename, child.name));
      };
      for (const entry of entries) visit(entry, entry.filename);
      return values;
    };
    const previous = flatten(build.identityEntries), current = flatten(after.identityEntries);
    buildIdentityChange = { before: build.identitySha256, after: after.identitySha256,
      entries: [...new Set([...previous.keys(), ...current.keys()])].sort().flatMap(filename => {
        const before = previous.get(filename) ?? null, after = current.get(filename) ?? null;
        return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ filename, before, after }];
      }) };
    throw new Error('Native build inputs changed during initialization.');
  }
  await verifyNativeProcessInputs({ executables, subtitleEditDataDirectory });
  const filename = path.join(root, 'data', 'data', 'jellyfin.db');
  const database = new SqliteDatabase(filename, { readOnly: true, requireMigrationHistory: true });
  try {
    report = { schemaVersion: 1, createdAt: new Date().toISOString(), root, port, base, initializedFromEmpty: true, credentialsRecorded: false,
      initializer, nativeProcessInputs, nativeApplicationData, executables, runtimeEnvironment, subtitleEditDataDirectory,
      build: { root: build.root, identitySha256: build.identitySha256,
        runtimeIdentitySha256: build.runtimeIdentitySha256,
        source: build.receipt.source, commit: build.receipt.commit, runId: build.receipt.runId, runAttempt: build.receipt.runAttempt,
        runtimeEntriesSha256: build.runtimeEntriesSha256, runtimeUnchanged: true },
      dotnet, dll, ffmpeg, serverId: info.Id, version: info.Version, observations,
      database: { filename, sha256: createHash('sha256').update(await readFile(filename)).digest('hex'),
        tables: database.schema.tables.length, migrationHistory: database.schema.history.length },
      assemblies: await Promise.all((await readdir(path.dirname(dll))).filter(name => name.endsWith('.dll')).sort().map(async name => ({
        name, sha256: createHash('sha256').update(await readFile(path.join(path.dirname(dll), name))).digest('hex'),
      }))),
      process: { pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode, stopped: true },
      limitations: ['Empty native instance; no full media library or client acceptance.'] };
  } finally { database.close(); }
  report.instanceEntriesSha256 = (await captureReferenceInput(root)).entriesSha256;
} catch (error) { failure = error; }
finally {
  if (child.pid && child.exitCode === null && child.signalCode === null) { child.kill(); await ended; }
  await writeFile(path.join(outputRoot, 'initialization.log'), redact(output));
  await writeFile(path.join(outputRoot, 'initialization.json'), `${JSON.stringify(report ?? { failure: redact(String(failure)), observations,
    ...(buildIdentityChange ? { buildIdentityChange } : {}),
    process: { pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode, stopped: child.exitCode !== null || child.signalCode !== null } }, null, 2)}\n`);
}
if (failure) throw failure;
console.log(JSON.stringify({ instance: root, observations, migrationHistory: report!.database.migrationHistory, stopped: true }));
