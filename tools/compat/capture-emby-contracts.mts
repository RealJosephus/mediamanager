import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { captureSearchHistory, captureSearchOrder } from './emby-search-history-scenario.mts';
import { captureHomeModel, captureHomeSections } from './emby-home-sections-scenario.mts';
import type { EmbyRequestOptions, EmbyUser, SectionIdentities, SectionItem } from './emby-section-items-scenario.mts';
import { captureNamedChoices, captureSectionItems } from './emby-section-items-scenario.mts';
import { captureContinuation } from './emby-continuation-scenario.mts';
import { capturePlayQueue } from './emby-play-queue-scenario.mts';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Official reference capture requires an isolated CI runner.');
const scenario = process.env.MEDIAMANAGER_EMBY_CAPTURE_SCENARIO || 'user-copy';
assert.ok(['user-copy', 'search-history', 'search-order', 'home-sections', 'home-model', 'section-items', 'named-choices',
  'devices', 'transcoding', 'live-sources', 'continuation', 'play-queue'].includes(scenario));
const root = await realpath(process.env.MEDIAMANAGER_EMBY_REFERENCE_ROOT!);
const temporary = await realpath(process.env.RUNNER_TEMP!);
assert.equal(path.dirname(root), temporary);
assert.equal(path.basename(root), 'mediamanager-emby-reference');
const receipts = path.join(root, 'receipts'), packageRoot = path.join(root, 'package');
const instance = path.join(root, 'instance');
const dotnetRoot = await realpath(process.env.DOTNET_ROOT!);
const dotnet = path.join(dotnetRoot, process.platform === 'win32' ? 'dotnet.exe' : 'dotnet');
const dll = path.join(packageRoot, 'system/EmbyServer.dll');
const input = JSON.parse(await readFile(path.join(receipts, 'reference-input.json'), 'utf8'));
assert.equal(input.status, 'prepared');
const selectedVersion = process.env.MEDIAMANAGER_EMBY_CAPTURE_SERVER || '4.10.1.0';
assert.ok(['4.9.1.0', '4.10.1.0', '4.11.0.28'].includes(selectedVersion));
assert.equal(input.version, selectedVersion);
assert.equal(input.commit, process.env.GITHUB_SHA);
assert.equal(input.runId, process.env.GITHUB_RUN_ID);
assert.equal(input.runAttempt, process.env.GITHUB_RUN_ATTEMPT);
const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
async function describe(filename: undefined | string) {
  const stat = await lstat(filename!);
  assert.ok(stat.isFile() && !stat.isSymbolicLink(), 'A reference input is not an ordinary file.');
  const digest = createHash('sha256');
  for await (const bytes of createReadStream(filename!)) digest.update(bytes);
  return { bytes: stat.size, sha256: digest.digest('hex') };
}
async function inventory(directory: string) {
  const files: Array<{ bytes: number; sha256: string; path: string; }> = [];
  async function visit(relative = '') {
    for (const entry of (await readdir(path.join(directory, relative), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const next = relative ? relative + '/' + entry.name : entry.name;
      assert.ok(!entry.isSymbolicLink());
      if (entry.isDirectory()) await visit(next);
      else files.push({ path: next, ...await describe(path.join(directory, next)) });
    }
  }
  await visit();
  return { entriesSha256: sha(JSON.stringify(files)), files };
}
const archive = await describe(path.join(root, 'release.zip'));
assert.equal(archive.sha256, input.expectedSha256);
assert.equal(archive.bytes, input.expectedBytes);
const scenarioProducerPath = scenario === 'play-queue' ? fileURLToPath(new URL('./emby-play-queue-scenario.mts', import.meta.url))
  : scenario === 'continuation' ? fileURLToPath(new URL('./emby-continuation-scenario.mts', import.meta.url))
  : scenario === 'section-items' || scenario === 'named-choices'
  ? fileURLToPath(new URL('./emby-section-items-scenario.mts', import.meta.url))
  : scenario.startsWith('home-')
    ? fileURLToPath(new URL('./emby-home-sections-scenario.mts', import.meta.url))
    : scenario.startsWith('search-')
      ? fileURLToPath(new URL('./emby-search-history-scenario.mts', import.meta.url))
      : fileURLToPath(import.meta.url);
const initialReport = { kind: 'actual-emby-http-reference', version: input.version, scenario, input, archive,
  producer: { path: fileURLToPath(import.meta.url), ...await describe(fileURLToPath(import.meta.url)) },
  scenarioProducer: { path: scenarioProducerPath, ...await describe(scenarioProducerPath) },
  dotnet: { path: dotnet, ...await describe(dotnet) }, referenceBefore: await inventory(packageRoot),
  mediaTools: await Promise.all(['MEDIAMANAGER_FFMPEG', 'MEDIAMANAGER_FFPROBE'].map(async name => ({ name,
    path: process.env[name], ...await describe(process.env[name]) }))),
  runtimeBefore: { shared: await inventory(path.join(dotnetRoot, 'shared')), host: await inventory(path.join(dotnetRoot, 'host')) },
  requests: [] as Array<unknown>, processes: [] as Array<{ pid: undefined | number; executable: string; arguments: string[];  stopped?: unknown; }>, sockets: [] as Array<{ userId: unknown; messages: unknown; errors: unknown }>, outcome: 'started', candidateCompatibilityValidated: false,
  limitations: ['Isolated official Emby API observations, not a candidate compatibility test or production migration acceptance.'] };
const report: typeof initialReport & {
  identities?: SectionIdentities;
  mediaSeed?: { names: string[]; bytesEach: number; sha256Each: string; encoding: string; };
  targetMessagesBeforeCopy?: number;
  targetMessagesAfterCopy?: number;
  referenceAfter?: Awaited<ReturnType<typeof inventory>>;
  runtimeAfter?: { shared: { entriesSha256: string; files: { bytes: number; sha256: string; path: string; }[]; }; host: { entriesSha256: string; files: { bytes: number; sha256: string; path: string; }[]; }; };
  failure?: { message: unknown; stack: unknown };
  shutdownFailure?: unknown;
  processesStopped?: boolean;
  instanceLogs?: Array<{ bytes: number; sha256: string; name: string; }>;
  instanceRemoved?: boolean;
  cleanupFailure?: unknown;
} = initialReport;
const secrets = new Set<string>(), tokenDevices = new Map<string, string>(), password = randomBytes(32).toString('base64url');
secrets.add(password);
const redact = (value: string) => {
  for (const secret of secrets) if (secret) value = value.replaceAll(secret, '[isolated credential redacted]');
  return value;
};
await mkdir(instance);
await mkdir(path.join(instance, 'config'));
const listener = net.createServer();
listener.listen(0, '127.0.0.1');
await once(listener, 'listening');
const port = (listener.address() as { port: unknown }).port;
await new Promise<Error | undefined>(resolve => listener.close(resolve));
const origin = `http://127.0.0.1:${port}`;
await writeFile(path.join(instance, 'config/system.xml'), `<?xml version="1.0" encoding="utf-8"?>
<ServerConfiguration><IsStartupWizardCompleted>false</IsStartupWizardCompleted>
<HttpServerPortNumber>${port}</HttpServerPortNumber><PublicPort>${port}</PublicPort>
<EnableHttps>false</EnableHttps><EnableUPnP>false</EnableUPnP><EnableAutoUpdate>false</EnableAutoUpdate>
<EnableAutomaticRestart>false</EnableAutomaticRestart><EnableRemoteAccess>false</EnableRemoteAccess>
<AutoRunWebApp>false</AutoRunWebApp><LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses>
</ServerConfiguration>`);
let child: ReturnType<typeof spawn>, ended: ReturnType<typeof once>, output = '', adminToken: string | null | undefined, failure;
function launch() {
  const { MEDIAMANAGER_FFMPEG: ffmpeg, MEDIAMANAGER_FFPROBE: ffprobe } = process.env;
  assert.ok(ffmpeg && ffprobe, 'Both media executables are required for the Emby reference.');
  const args = [dll, '-programdata', instance, '-noautorunwebapp', '-ffmpeg', ffmpeg, '-ffprobe', ffprobe];
  child = spawn(dotnet, args, {
    cwd: instance, windowsHide: true, env: { ...process.env, DOTNET_CLI_HOME: path.join(root, 'dotnet-home') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  ended = once(child, 'exit'); ended.catch(() => {});
  child.stdout!.on('data', (bytes) => { output += bytes; });
  child.stderr!.on('data', (bytes) => { output += bytes; });
  const record = { pid: child.pid, executable: dotnet, arguments: args };
  report.processes.push(record);
  child.once('exit', (exitCode, signalCode) => Object.assign(record, { exitCode, signalCode, stopped: true }));
}
async function ready() {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Official Emby exited during startup: ' + redact(output.slice(-6000)));
    try {
      const response = await fetch(origin + '/emby/System/Info/Public', { signal: AbortSignal.timeout(1000) });
      if (response.ok) {
        const info = await response.json();
        assert.equal(info.Version, input.version);
        return;
      }
      await response.body?.cancel();
    } catch (error) { if (failureProperty(error, 'code') === 'ERR_ASSERTION') throw error; }
    await delay(200);
  }
  throw new Error('Official Emby did not become ready: ' + redact(output.slice(-6000)));
}
async function call<Body = unknown>(label: string, route: string, { token = adminToken, method = 'GET', body, form = false,
  deviceId = (token ? tokenDevices.get(token) : undefined) ?? 'emby-contracts-admin' }: EmbyRequestOptions = {}) {
  const response = await fetch(origin + '/emby' + route, { method, signal: AbortSignal.timeout(15000),
    headers: { Accept: 'application/json', 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
      Authorization: `Emby Client="Compatibility research", Device="Isolated CI", DeviceId="${deviceId}", Version="1.0"${token ? `, Token="${token}"` : ''}` },
    ...(body === undefined ? {} : { body: form ? new URLSearchParams((body as undefined | string | Record<string, string> | URLSearchParams | string[][])).toString() : JSON.stringify(body) }) });
  // Keep the actual byte count and HTTP metadata without publishing a
  // multi-megabyte random payload or decoding it as text.
  const transfer = response.ok && route.startsWith('/Playback/BitrateTest?')
    ? { bytes: (await response.arrayBuffer()).byteLength, length: response.headers.get('content-length'),
      encoding: response.headers.get('content-encoding'), cache: response.headers.get('cache-control') } : undefined;
  const bodyText = transfer ? '' : await response.text();
  let bodyJson: Body | undefined;
  try { bodyJson = JSON.parse(bodyText); } catch {}
  if (bodyJson && typeof bodyJson === 'object' && 'AccessToken' in bodyJson && typeof bodyJson.AccessToken === 'string' && bodyJson.AccessToken) {
    secrets.add(bodyJson.AccessToken); tokenDevices.set(bodyJson.AccessToken, deviceId);
  }
  const record = { label, method, route, authenticated: Boolean(token), ...(body === undefined ? {} : { requestBody: body }),
    status: response.status, contentType: response.headers.get('content-type'), bodyText,
    ...(bodyJson === undefined ? {} : { bodyJson }), ...(transfer && { transfer }) };
  report.requests.push(record);
  return record;
}
const openSockets: WebSocket[] = [];
async function connect(userId: string, token: string) {
  const initialObservation = { userId, messages: [] as Array<unknown>, errors: [] as Array<unknown> };
  const observation: typeof initialObservation & { closed?: boolean } = initialObservation;
  report.sockets.push(observation);
  const deviceId = tokenDevices.get(token) ?? 'emby-contracts-admin';
  const socket = new WebSocket(`${origin.replace(/^http/u, 'ws')}/emby?api_key=${encodeURIComponent(token)}&deviceId=${encodeURIComponent(deviceId)}`);
  openSockets.push(socket);
  socket.addEventListener('message', event => {
    try { observation.messages.push(JSON.parse(String(event.data))); }
    catch (error) { observation.errors.push(failureProperty(error, 'message')); }
  });
  socket.addEventListener('close', () => { observation.closed = true; });
  socket.addEventListener('error', (event) => observation.errors.push(failureProperty(event, 'message') ?? 'Websocket error'));
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true }); socket.addEventListener('error', reject, { once: true });
    }), new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Official websocket did not connect.')), 10000); })]);
  } finally { clearTimeout(timeout); }
  return observation;
}
const successful = <Body,>(response: { label: string; status: number; bodyText: string; bodyJson?: Body }) => {
  assert.ok(response.status >= 200 && response.status < 300, `${response.label}: ${response.status} ${redact(response.bodyText).slice(0, 1200)}`);
  return response.bodyJson;
};
function requiredBody<Body>(response: { label: string; status: number; bodyText: string; bodyJson?: Body }) {
  const body = successful(response);
  assert.ok(body != null, 'Expected a JSON body for ' + response.label);
  return body;
}
type Login = { AccessToken: string; User: EmbyUser };
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await call('graceful-shutdown', '/System/Shutdown', { method: 'POST' }).catch(() => {});
  let timeout: NodeJS.Timeout | undefined;
  try { await Promise.race([ended, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Official Emby shutdown timed out.')), 10000); })]); }
  catch (error) { child.kill('SIGKILL'); await ended; throw error; }
  finally { clearTimeout(timeout); }
}
try {
  launch();
  await ready();
  const startup = requiredBody(await call<{ Name: string }>('startup-user', '/Startup/User'));
  successful(await call('set-isolated-password', '/Startup/User', { method: 'POST', body: { Name: startup.Name, Password: password } }));
  const login = requiredBody(await call<Login>('administrator-login', '/Users/AuthenticateByName', { method: 'POST', body: { Username: startup.Name, Pw: password } }));
  adminToken = login.AccessToken;
  successful(await call('startup-configuration', '/Startup/Configuration', { method: 'POST', body: {
    ServerName: 'Isolated Emby interoperability reference', UICulture: 'en-US', MetadataCountryCode: 'US', PreferredMetadataLanguage: 'en',
  } }));
  successful(await call('complete-startup', '/Startup/Complete', { method: 'POST' }));
  successful(await call('actual-private-info', '/System/Info'));
  const reader = requiredBody(await call<EmbyUser>('create-reader', '/Users/New', { method: 'POST', body: { Name: 'Controlled reader' }, form: true }));
  const other = requiredBody(await call<EmbyUser>('create-other-reader', '/Users/New', { method: 'POST', body: { Name: 'Other controlled reader' }, form: true }));
  const readerLogin = requiredBody(await call<Login>('reader-login', '/Users/AuthenticateByName', { method: 'POST', deviceId: 'emby-contracts-reader', body: { Username: reader.Name, Pw: '' } }));
  const otherLogin = requiredBody(await call<Login>('other-reader-login', '/Users/AuthenticateByName', { method: 'POST', deviceId: 'emby-contracts-other', body: { Username: other.Name, Pw: '' } }));
  const token = readerLogin.AccessToken, user = `/Users/${reader.Id}`;
  await connect(reader.Id, token);
  const targetSocket = await connect(other.Id, otherLogin.AccessToken);
  const identities: SectionIdentities = { administrator: login.User.Id, reader: reader.Id, other: other.Id };
  const scenarioReport = Object.assign(report, { identities });
  const media = path.join(instance, 'controlled-music');
  await mkdir(media);
  const wave = Buffer.alloc(16044);
  wave.write('RIFF', 0); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
  wave.write('data', 36); wave.writeUInt32LE(16000, 40);
  const names = ['Controlled audio A.wav', 'Controlled audio B.wav', 'Controlled audio C.wav'];
  for (const name of names) await writeFile(path.join(media, name), wave);
  report.mediaSeed = { names, bytesEach: wave.length, sha256Each: sha(wave), encoding: 'One second of mono PCM silence at 8000 Hz, 16 bits.' };
  successful(await call('add-controlled-library', '/Library/VirtualFolders?name=Controlled%20music&collectionType=music&refreshLibrary=true', {
    method: 'POST', body: { LibraryOptions: { PathInfos: [{ Path: media }], EnableRealtimeMonitor: false,
      EnableInternetProviders: false, SaveLocalMetadata: false, MetadataSavers: [],
      TypeOptions: ['Audio', 'MusicAlbum', 'MusicArtist'].map(Type => ({ Type, MetadataFetchers: [], ImageFetchers: [] })) } },
  }));
  const libraryDeadline = Date.now() + 60000;
  let libraryItems: { Items: SectionItem[] };
  while (true) {
    libraryItems = requiredBody(await call<{ Items: SectionItem[] }>('await-controlled-audio', user + '/Items?Recursive=true&IncludeItemTypes=Audio&Fields=Path&Limit=4', { token }));
    if (libraryItems.Items?.length === names.length) break;
    assert.ok(Date.now() < libraryDeadline, 'The official server did not scan the actual controlled audio file.');
    await delay(500);
  }
  await call('actual-library-options', '/Library/VirtualFolders/Query');
  if (scenario === 'devices') {
    type DevicePage = { Items: { Id: string; ReportedDeviceId?: string }[] };
    const before = requiredBody(await call<DevicePage>('devices-original', '/Devices'));
    const known = new Set(before.Items.map(row => row.Id));
    const deviceId = randomUUID();
    const temporary = requiredBody(await call<Login>('device-login', '/Users/AuthenticateByName', {
      method: 'POST', deviceId, body: { Username: reader.Name, Pw: '' },
    }));
    const guest = { token: temporary.AccessToken };
    const mediaQuery = user + '/Items?Recursive=true&IncludeItemTypes=Audio&Limit=1';
    successful(await call('device-browse', mediaQuery, guest));
    await call('devices-immediate', '/Devices');
    await call('devices-user-scope', '/Devices?UserId=' + reader.Id);
    await call('devices-as-viewer', '/Devices', guest);
    await call('devices-sessions', '/Sessions');
    await call('devices-info', '/Devices/Info?Id=' + deviceId);
    await call('devices-options', '/Devices/Options?Id=' + deviceId);
    await call('devices-configuration', '/System/Configuration/devices');
    await call('devices-sorted', '/Devices?SortBy=DateLastActivity&SortOrder=Descending&StartIndex=0&Limit=1');
    await call('devices-page', '/Devices?StartIndex=1&Limit=2');
    await call('devices-count-off', '/Devices?StartIndex=1&Limit=2&EnableTotalRecordCount=false');
    await call('devices-past-end', '/Devices?StartIndex=99&Limit=2');
    await call('devices-name-order', '/Devices?SortBy=Name&SortOrder=Ascending');
    await call('devices-search', '/Devices?SearchTerm=Nonexistent');
    await delay(2500);
    const registered = requiredBody(await call<DevicePage>('devices-after-activity', '/Devices'));
    const fresh = registered.Items.filter(row => !known.has(row.Id));
    await call('device-remove', '/Devices/Delete?Id=' + deviceId, { method: 'POST' });
    await call('devices-after-removal', '/Devices');
    await call('device-check-removal', mediaQuery, guest);
    if (fresh.length === 1 && fresh[0]!.Id !== deviceId) {
      await call('device-remove-list-id', '/Devices/Delete?Id=' + encodeURIComponent(fresh[0]!.Id), { method: 'POST' });
      await call('devices-after-list-id', '/Devices');
      await call('device-check-list-id', mediaQuery, guest);
    }
    // Reproduce the Web deletion path independently of the reported-ID
    // probe. A successful response for an already absent device proves little.
    const shared = randomUUID();
    const login = async (label: string, username: string) => {
      const { AccessToken } = requiredBody(await call<Login>(label, '/Users/AuthenticateByName', {
        method: 'POST', deviceId: shared, body: { Username: username, Pw: '' },
      }));
      return { token: AccessToken };
    };
    const first = await login('device-shared-first', reader.Name);
    const firstPage = requiredBody(await call<DevicePage>('devices-shared-before', '/Devices'));
    const current = firstPage.Items.find(row => row.ReportedDeviceId === shared || row.Id === shared);
    assert.ok(current, 'Missing the independent registration for Web deletion.');
    const identifier = encodeURIComponent(current.Id);
    await call('devices-info-list-id', '/Devices/Info?Id=' + identifier);
    await call('devices-options-list-id', '/Devices/Options?Id=' + identifier);
    await call('devices-rename-list-id', '/Devices/Options?Id=' + identifier, { method: 'POST', body: { CustomName: 'Reading room' } });
    await call('devices-renamed', '/Devices');
    await call('devices-info-renamed', '/Devices/Info?Id=' + identifier);
    await call('devices-options-renamed', '/Devices/Options?Id=' + identifier);
    await call('devices-options-reported', '/Devices/Options?Id=' + shared);
    await call('devices-reset-list-id', '/Devices/Options?Id=' + identifier, { method: 'POST', body: { CustomName: '' } });
    await call('devices-info-reset', '/Devices/Info?Id=' + identifier);
    await call('devices-options-reset', '/Devices/Options?Id=' + identifier);
    await call('devices-reset', '/Devices');
    await call('devices-rename-reported', '/Devices/Options?Id=' + shared, { method: 'POST', body: { CustomName: 'Lobby' } });
    await call('devices-options-after-reported', '/Devices/Options?Id=' + identifier);
    await call('devices-info-after-reported', '/Devices/Info?Id=' + identifier);
    await call('devices-by-date', '/Devices?SortBy=DateLastActivity&SortOrder=Ascending&Limit=100');
    await call('devices-by-alias', '/Devices?SortBy=Name&SortOrder=Descending&Limit=100');
    await call('devices-start-only', '/Devices?StartIndex=1');
    await call('devices-zero', '/Devices?Limit=0');
    await call('devices-zero-offset', '/Devices?Limit=0&StartIndex=99');
    const second = await login('device-shared-second', other.Name);
    const visible = requiredBody(await call<DevicePage>('devices-shared-after', '/Devices'));
    const otherQuery = '/Users/' + other.Id + '/Items?Recursive=true&Limit=1';
    await call('device-check-first-active', mediaQuery, first);
    await call('device-check-second-active', otherQuery, second);
    const active = visible.Items.find(row => row.ReportedDeviceId === shared || row.Id === shared);
    assert.ok(active);
    await call('device-web-remove', '/Devices/Delete?Id=' + encodeURIComponent(active.Id), { method: 'POST' });
    await call('devices-after-web-removal', '/Devices');
    await call('devices-info-removed', '/Devices/Info?Id=' + identifier);
    await call('devices-options-removed', '/Devices/Options?Id=' + identifier);
    await call('devices-info-reported-removed', '/Devices/Info?Id=' + shared);
    await call('devices-options-reported-removed', '/Devices/Options?Id=' + shared);
    await call('devices-info-number', '/Devices/Info?Id=981782');
    await call('devices-options-number', '/Devices/Options?Id=981782');
    await call('devices-info-unknown', '/Devices/Info?Id=unknown');
    await call('devices-options-unknown', '/Devices/Options?Id=unknown');
    await call('device-check-first', mediaQuery, first);
    await call('device-check-second', otherQuery, second);
    successful(await call('unrelated-device-browse', mediaQuery, { token }));
    await stop();
    launch();
    await ready();
    await call('devices-after-restart', '/Devices');
    await call('device-check-restart', mediaQuery, guest);
    await call('device-check-second-restart', otherQuery, second);
    await login('device-shared-reconnect', reader.Name);
    await call('devices-reconnected', '/Devices');
    await call('devices-reconnected-options', '/Devices/Options?Id=' + shared);
    await stop();
  } else if (scenario === 'continuation' || scenario === 'play-queue') {
    const capture = scenario === 'play-queue' ? capturePlayQueue : captureContinuation;
    await capture({ call, reader, other, token, otherToken: otherLogin.AccessToken, items: libraryItems.Items,
      report: scenarioReport, instance, restart: async () => { await stop(); launch(); await ready(); } });
  } else if (scenario === 'live-sources') {
    const playlist = path.join(instance, 'test.m3u'), guide = path.join(instance, 'test.xml');
    await writeFile(playlist, '#EXTM3U\n#EXTINF:-1 tvg-id="a1" tvg-chno="1",Local channel\nhttp://127.0.0.1:1/original.ts\n');
    const now = Date.now();
    const stamp = (offset: number) => new Date(now + offset).toISOString().replace(/\D/gu, '').slice(0, 14) + ' +0000';
    await writeFile(guide, '<?xml version="1.0" encoding="UTF-8"?><tv><channel id="a1"><display-name>Local channel</display-name></channel>' +
      '<channel id="a2"><display-name>Alternate guide</display-name></channel>' +
      ['a1', 'a2'].map(id => '<programme start="' + stamp(-600000) + '" stop="' + stamp(3600000) +
        '" channel="' + id + '"><title>Controlled programme ' + id + '</title><category>News</category></programme>' +
        [1, 2, 3].map(episode => '<programme start="' + stamp(episode * 3600000) + '" stop="' + stamp((episode + 1) * 3600000) +
          '" channel="' + id + '"><title>Railway ' + id + '</title><sub-title>Report ' + episode + '</sub-title>' +
          '<episode-num system="xmltv_ns">0.' + (episode - 1) + '.0</episode-num><category>Series</category></programme>').join('')
      ).join('') + '</tv>');
    const discovery = {
      types: '/LiveTv/TunerHosts/Types', tuner: '/LiveTv/TunerHosts/Default/m3u', unknown: '/LiveTv/TunerHosts/Default/unknown',
      providers: '/LiveTv/ListingProviders/Available?Country=US', guide: '/LiveTv/ListingProviders/Default',
      available: '/LiveTv/ListingProviders/Available',
      config: '/System/Configuration/livetv', tuners: '/LiveTv/TunerHosts', guides: '/LiveTv/ListingProviders',
    };
    for (const [label, route] of Object.entries(discovery)) {
      await call('admin-' + label, route);
      await call('reader-' + label, route, { token });
      await call('anonymous-' + label, route, { token: null });
    }
    const tuner = await call<{ Id?: string }>('add-tuner', discovery.tuners, {
      method: 'POST', body: { Type: 'm3u', Url: playlist, FriendlyName: 'Local playlist', TunerCount: 2 },
    });
    const listing = await call<{ Id?: string }>('add-guide', discovery.guides + '?ValidateListings=true', {
      method: 'POST', body: { Type: 'xmltv', Path: guide, EnableAllTuners: true },
    });
    for (const [label, route] of [['config', discovery.config], ['tuners', discovery.tuners], ['guides', discovery.guides]]) {
      await call('saved-' + label, route);
    }
    if (listing.bodyJson?.Id) {
      const providerId = listing.bodyJson.Id;
      const tasks = await call<Array<{ Id: string; Key: string; State: string }>>('guide-tasks', '/ScheduledTasks');
      const refresh = tasks.bodyJson?.find(task => task.Key === 'RefreshGuide');
      if (refresh?.State === 'Idle') {
        await call('guide-refresh', '/ScheduledTasks/Running/' + encodeURIComponent(refresh.Id), { method: 'POST' });
      }
      const channels = '/LiveTv/Manage/Channels?SortBy=DefaultChannelOrder&SortOrder=Ascending&StartIndex=0&Limit=10';
      const mapping = '/LiveTv/ChannelMappingOptions?ProviderId=' + encodeURIComponent(providerId);
      for (const [key, route] of [['managed', channels], ['mapping', mapping]]) {
        await call('reader-' + key, route, { token });
        await call('anonymous-' + key, route, { token: null });
      }
      const deadline = Date.now() + 30000;
      for (let attempt = 1; ; attempt++) {
        const page = await call<{ Items?: { Id: string; ManagementId?: string }[] }>('managed-' + attempt, channels);
        const channel = page.bodyJson?.Items?.[0];
        if (channel?.ManagementId) {
          const item = discovery.guides + '?ChannelId=' + encodeURIComponent(channel.Id);
          await call('providers-by-channel', item);
          await call('initial-mapping', mapping);
          for (const [label, providerChannelId] of [['change', 'a2'], ['repeat', 'a2'], ['original', 'a1']]) {
            await call(label + '-mapping', '/LiveTv/ChannelMappings', { method: 'POST', form: true,
              body: { providerId, tunerChannelId: channel.ManagementId, providerChannelId } });
            await call(label + '-after-mapping', mapping);
            await call(label + '-after-config', discovery.config);
            await call(label + '-after-managed', channels);
          }
          break;
        }
        if (page.status !== 200 || Date.now() >= deadline) { await call('initial-mapping', mapping); break; }
        await delay(1000);
      }
      if (refresh) await call('guide-refresh-result', '/ScheduledTasks/' + encodeURIComponent(refresh.Id));
      await call('channels-after-refresh', '/LiveTv/Channels?Limit=10');
      await call('guide-window', '/LiveTv/GuideInfo', { token });
      await call('guide-window-admin', '/LiveTv/GuideInfo');
      const epg = '?Fields=PrimaryImageAspectRatio&ProgramFields=IsHD,Width&Limit=25&AddCurrentProgram=false' +
        '&EnableUserData=false&EnableImageTypes=Primary&SortBy=DefaultChannelOrder&SortOrder=Ascending' +
        '&MinEndDate=' + encodeURIComponent(new Date(now).toISOString()) +
        '&MaxStartDate=' + encodeURIComponent(new Date(now + 4 * 3600000).toISOString());
      const viewer = '&UserId=' + reader.Id;
      const routes = {
        folder: '/LiveTv/Folder', epg: '/LiveTv/EPG' + epg,
        channels: '/LiveTv/Channels' + epg, views: user + '/Views', info: '/LiveTv/Info',
        tags: '/LiveTv/ChannelTags?Recursive=true&EnableImages=false&EnableUserData=false&SortBy=SortName&SortOrder=Ascending',
        premieres: user + '/Items?Recursive=true&IncludeItemTypes=Program&HasAired=false&IsSeries=true&IsNews=false' +
          '&IsSports=false&IsKids=false&IsNewOrPremiere=true&GroupProgramsBySeries=true&SortBy=StartDate,SortName' +
          '&Fields=PrimaryImageAspectRatio,ChannelImageIfNoImage&ImageTypeLimit=1&EnableImageTypes=Primary,Thumb&Limit=16',
      };
      for (const [label, route] of Object.entries(routes)) {
        await call('tv-' + label + '-reader', route, { token });
        await call('tv-' + label + '-admin', route);
        await call('tv-' + label + '-anonymous', route, { token: null });
      }
      await call('tv-epg-scoped', routes.epg + viewer, { token });
      await call('tv-epg-other', routes.epg + '&UserId=' + other.Id, { token });
      await call('tv-epg-default', '/LiveTv/EPG', { token });
      await call('tv-epg-no-count', routes.epg + viewer + '&EnableTotalRecordCount=false', { token });
      await call('tv-epg-invalid-date', '/LiveTv/EPG?MinEndDate=invalid', { token });
      await call('tv-epg-invalid-tag', routes.epg + viewer + '&TagIds=missing', { token });
      await call('tv-channel-tag-page', routes.tags + viewer + '&Limit=2&StartIndex=1&EnableTotalRecordCount=false', { token });
      await call('tv-channel-tag-default', '/LiveTv/ChannelTags', { token });
      await call('tv-channel-tag-bad', routes.tags + '&TagIds=missing', { token });
      await call('tv-other-premieres', user + '/Items?IncludeItemTypes=Audio&Recursive=true&IsNewOrPremiere=true&Limit=2', { token });
      await call('tv-other-repeats', user + '/Items?IncludeItemTypes=Audio&Recursive=true&IsNewOrPremiere=false&Limit=2', { token });
      await call('tv-guide-scroll', '/LiveTv/Programs', { method: 'POST', token, body: {
        channelIds: '101,102', UserId: reader.Id, SortBy: 'StartDate', EnableTotalRecordCount: false,
        EnableUserData: false, Fields: 'IsHD,Width', ImageTypeLimit: 1,
        MinEndDate: new Date(now).toISOString(), MaxStartDate: new Date(now + 4 * 3600000).toISOString(),
      } });
      await call('tv-disable-access', user + '/Policy', { method: 'POST', body: { ...reader.Policy, EnableLiveTvAccess: false } });
      for (const [label, route] of Object.entries(routes)) await call('tv-' + label + '-restricted', route, { token });
      await call('tv-restore-access', user + '/Policy', { method: 'POST', body: reader.Policy });
      const requestFields = '?UserId=' + reader.Id + '&Fields=Overview,ChannelInfo&EnableImages=false&EnableTotalRecordCount=false';
      for (const [label, filter] of Object.entries({
        now: 'IsAiring=true&StartIndex=0&Limit=2', news: 'IsAiring=true&IsNews=true&Limit=2',
        later: 'IsAiring=false&HasAired=false&StartIndex=0&Limit=2',
        second: 'IsAiring=false&HasAired=false&StartIndex=1&Limit=2',
        type: 'IsAiring=false&HasAired=false&IsSeries=true&Limit=10',
        film: 'IsAiring=false&HasAired=false&IsMovie=true&Limit=10',
      })) {
        await call('guide-suggestions-' + label, '/LiveTv/Programs/Recommended' + requestFields + '&' + filter, { token });
        await call('guide-programs-' + label, '/LiveTv/Programs' + requestFields + '&' + filter, { token });
      }
    }
    for (const [route, id] of [[discovery.guides, listing.bodyJson?.Id], [discovery.tuners, tuner.bodyJson?.Id]] as const) {
      if (id) await call('remove-' + route.split('/').at(-1), route + '/Delete?Id=' + encodeURIComponent(id), { method: 'POST' });
    }
    await call('after-removal', discovery.config);
    await stop();
  } else if (scenario === 'transcoding') {
    await call('network-location', '/System/Endpoint', { token });
    for (const size of [17, 131072, 524288, 1048576]) {
      await call('network-transfer-' + size, '/Playback/BitrateTest?Size=' + size, { token });
    }
    await call('network-anonymous', '/Playback/BitrateTest?Size=17', { token: null });
    // The dashboard waits for the encoder before it reads the codec catalog.
    const deadline = Date.now() + 60_000;
    for (let attempt = 1; ; attempt++) {
      const initialization = await call('encoder-initialization-' + attempt, '/Encoding/ToneMapOptions');
      if (initialization.status !== 503 || Date.now() >= deadline) break;
      await delay(1000);
    }
    const pages = {
      encoding: '/System/Configuration/encoding',
      codecs: '/Encoding/CodecInformation/Video',
      defaults: '/Encoding/CodecConfiguration/Defaults',
      accelerations: '/Encoding/HardwareAccelerations',
      tone: '/Encoding/ToneMapOptions',
      toneEditor: '/Encoding/FullToneMapOptions',
      softwareEncoder: '/Encoding/CodecParameters?CodecId=V-E-libx264&ParameterContext=Playback',
    };
    for (const [label, route] of Object.entries(pages)) {
      const administrator = await call('admin-' + label, route);
      if (label === 'encoding') requiredBody(administrator);
      await call('reader-' + label, route, { token });
      await call('anonymous-' + label, route, { token: null });
    }
    // Recent Emby releases move encoder settings into server-provided
    // GenericUI pages. Bind each read to the isolated administrator's menu.
    const menu = requiredBody(await call<{ Name: string; Href?: string }[]>('admin-plugin-pages',
      '/web/ConfigurationPages?' + new URLSearchParams({
        PageType: 'PluginConfiguration', UserId: login.User.Id, EnableInUserMenu: 'false',
      })));
    const seen = new Set<string>();
    for (const page of menu) {
      if (!page.Href && (page.Name === 'Transcoding' || page.Name === 'Hwa')) {
        const resource = await call('admin-encoder-dashboard-' + page.Name, '/web/ConfigurationPage?name=' + page.Name);
        // Inspect only the controller names referenced by the installed
        // dashboard. Never load a controller in the capture process.
        if (resource.status === 200) {
          const scripts = new Set<string>();
          for (const match of resource.bodyText.matchAll(/(?:__plugin\/|[?&]name=)([a-z0-9._-]+\.?js)\b/giu)) {
            if (match[1]) scripts.add(match[1]);
          }
          for (const script of scripts) {
            const controller = await call('admin-encoder-controller-' + script, '/web/ConfigurationPage?name=' + encodeURIComponent(script));
            if (controller.status !== 200) continue;
            for (const match of controller.bodyText.matchAll(/Dashboard\.getConfigurationResourceUrl\(['"](Hwa[a-zA-Z]+Js)['"]\)/gu)) {
              const resource = match[1]!;
              if (seen.has(resource)) continue;
              seen.add(resource);
              await call('admin-encoder-module-' + resource, '/web/ConfigurationPage?name=' + encodeURIComponent(resource));
            }
            for (const name of ['HwaConfig', 'HwaConfigHasChanges', 'ImageExtractionToneMapParameters']) {
              const route = '/Encoding/' + name;
              if (seen.has(route) || !controller.bodyText.includes("'" + route.slice(1) + "'")) continue;
              seen.add(route);
              const deadline = Date.now() + 60_000;
              for (let attempt = 1; ; attempt++) {
                const response = await call<{ ChangeConfigWizardUrl?: string; IsInitialized?: boolean;
                  Form?: { Object?: Record<string, unknown>; EditorRoot?: { PostbackActions?: {
                    CommandParameterPropertyId: string; PostbackCommandId: string; TargetEditorId: string;
                  }[]; EditorItems?: { Id: string; ExtensionButtons?: { Id: string }[] }[] } } }>('admin-' + name + '-' + attempt, route);
                if (response.status === 200 && name === 'HwaConfig') {
                  const wizard = response.bodyJson?.ChangeConfigWizardUrl;
                  if (wizard && /^\/?genericui\?PageId=/iu.test(wizard)) {
                    const id = new URLSearchParams(wizard.split('?')[1]).get('PageId');
                    if (id) await call('admin-hwa-wizard', '/UI/View?' + new URLSearchParams({ PageId: id, ClientLocale: 'en-US' }));
                  }
                }
                if (response.status === 200 && name === 'ImageExtractionToneMapParameters') {
                  const form = response.bodyJson?.Form;
                  const action = form?.EditorRoot?.PostbackActions?.find(entry => entry.PostbackCommandId === 'RefreshCommand');
                  const editor = form?.EditorRoot?.EditorItems?.find(entry => entry.Id === action?.TargetEditorId);
                  const current = form?.Object && action && form.Object[action.CommandParameterPropertyId];
                  if (editor && typeof current === 'string') {
                    // Exercise the supplied draft, without saving it to the server.
                    const body = { Parent: form!.Object, Parameters: null };
                    await call('admin-tone-refresh', route + '/Command?' + new URLSearchParams({
                      CommandId: 'RefreshCommand', ItemId: current, Data: current, IsSubForm: 'false',
                    }), { method: 'POST', body });
                    const button = editor.ExtensionButtons?.[0]?.Id;
                    const descriptor = button && form?.Object?.[button];
                    if (descriptor && typeof descriptor === 'object' && 'Data1' in descriptor && 'Data2' in descriptor &&
                        descriptor.Data1 === 'FilterOptionsCommand' && descriptor.Data2 === editor.Id) {
                      const options = await call<{ Form?: { Object?: Record<string, unknown>; DefaultObject?: Record<string, unknown>;
                        EditorRoot?: { PostbackActions?: { CommandParameterPropertyId: string; PostbackCommandId: string; TargetEditorId: string }[] } };
                        Selection?: string; FilterId?: string; IsSeparateForm?: boolean }>(
                        'admin-tone-options', route + '/Command?' + new URLSearchParams({
                          CommandId: descriptor.Data1, ItemId: descriptor.Data2, Data: descriptor.Data2, IsSubForm: 'false',
                        }), { method: 'POST', body });
                      const sub = options.bodyJson;
                      if (sub?.IsSeparateForm && sub.Selection && sub.FilterId && sub.Form?.Object) {
                        const field = sub.Form.EditorRoot?.PostbackActions?.find(entry =>
                          entry.TargetEditorId === 'Tonemap' && entry.CommandParameterPropertyId === 'Tonemap' &&
                          entry.PostbackCommandId === 'RefreshCommand');
                        const algorithms = sub.Form.Object.TonemapOptions;
                        if (field && Array.isArray(algorithms) && algorithms.some(row =>
                          row?.Value === 'reinhard' && row.IsEnabled === true)) {
                          await call('admin-tone-refresh-parameters', route + '/Command?' + new URLSearchParams({
                            Selection: sub.Selection, FilterId: sub.FilterId, IsSubForm: 'true',
                            CommandId: field.PostbackCommandId, ItemId: 'reinhard', Data: 'reinhard',
                          }), { method: 'POST', body: { ...body, Parameters: { ...sub.Form.Object, Tonemap: 'reinhard' } } });
                        }
                        if (sub.Form.DefaultObject) {
                          await call('admin-tone-default-parameters', route + '/Command?' + new URLSearchParams({
                            Selection: sub.Selection, FilterId: sub.FilterId, IsSubForm: 'true', CommandId: 'RefreshCommand',
                          }), { method: 'POST', body: { ...body, Parameters: sub.Form.DefaultObject } });
                        }
                        await call('admin-tone-accept-options', route + '/SubOptions?' + new URLSearchParams({
                          Selection: sub.Selection, FilterId: sub.FilterId, IsAccepted: 'true',
                        }), { method: 'POST', body: { ...body, Parameters: sub.Form.Object } });
                      }
                      await call('admin-tone-reset', route + '/Command?CommandId=ResetCommand&IsSubForm=false', { method: 'POST', body });
                    }
                  }
                }
                if (response.status !== 503 || Date.now() >= deadline) break;
                await delay(1000);
              }
              await call('reader-' + name, route, { token });
              await call('anonymous-' + name, route, { token: null });
            }
          }
        }
      }
      if (!page.Href || !/^\/?genericui\?PageId=/iu.test(page.Href)) continue;
      const id = new URLSearchParams(page.Href.split('?')[1]).get('PageId');
      if (!id || seen.has(id) || !/encod|decod|codec|transcod|accelerat|tone.?map|subtitleprocessing|videoprocess/iu.test(page.Name + ' ' + id)) continue;
      seen.add(id);
      const route = '/UI/View?' + new URLSearchParams({ PageId: id, ClientLocale: 'en-US' });
      await call('admin-encoder-page-' + seen.size, route);
      await call('reader-encoder-page-' + seen.size, route, { token });
      await call('anonymous-encoder-page-' + seen.size, route, { token: null });
    }
    await stop();
  } else if (scenario.startsWith('search-') || scenario.startsWith('home-') || scenario === 'section-items' || scenario === 'named-choices') {
    const capture = scenario === 'named-choices' ? captureNamedChoices : scenario === 'section-items' ? captureSectionItems
      : scenario === 'home-model' ? captureHomeModel : scenario === 'home-sections' ? captureHomeSections
      : scenario === 'search-order' ? captureSearchOrder : captureSearchHistory;
    await capture({ call, reader, other, token, otherToken: otherLogin.AccessToken,
      items: libraryItems.Items, report: scenarioReport, instance, restart: async () => { await stop(); launch(); await ready(); } });
    await stop();
  } else {
    await call('configuration-user-menu', `/web/ConfigurationPages?EnableInUserMenu=true&UserId=${reader.Id}`, { token });
    await call('configuration-reader-unfiltered', '/web/ConfigurationPages', { token });
    await call('configuration-reader-other-user', `/web/ConfigurationPages?EnableInUserMenu=true&UserId=${other.Id}`, { token });
    await call('configuration-reader-invalid-user', '/web/ConfigurationPages?EnableInUserMenu=true&UserId=invalid', { token });
    await call('configuration-reader-invalid-flag', '/web/ConfigurationPages?EnableInUserMenu=invalid', { token });
    const copyOptions = await call<{ DataOptions?: { Id: string }[] }>('copy-options-admin', '/Users/CopyDataOptions');
    await call('copy-options-reader', '/Users/CopyDataOptions', { token });
    await call('copy-options-anonymous', '/Users/CopyDataOptions', { token: null });
    const sections = await call<{ Id: string }[]>('home-edit-defaults', user + '/HomeSections?IsEditMode=true', { token });
    for (const mode of ['mobile,desktop', 'tv']) await call('home-display-' + mode, user + '/HomeSections?DisplayMode=' + mode, { token });
    await call('home-other-user-reader', `/Users/${other.Id}/HomeSections`, { token });
    await call('home-anonymous', user + '/HomeSections', { token: null });
    if (sections.status === 200 && Array.isArray(sections.bodyJson)) {
      for (const section of sections.bodyJson.slice(0, 12)) {
        await call('section-items-' + section.Id, user + `/Sections/${section.Id}/Items?Limit=4&RandomSeed=1234567&Fields=BasicSyncInfo,CanDownload,PrimaryImageAspectRatio`, { token });
      }
      if (sections.bodyJson.length) {
        const first = sections.bodyJson[0];
        await call('save-custom-home-name', user + '/HomeSections', { token, method: 'POST', body: { ...first, CustomName: 'Controlled custom name', Subtitle: 'Controlled subtitle' } });
        await call('home-after-save', user + '/HomeSections?IsEditMode=true', { token });
        await call('move-home-section', user + '/HomeSections/Move', { token, method: 'POST', body: { Ids: [sections.bodyJson.at(-1)!.Id], NewIndex: 0 } });
        await call('home-after-move', user + '/HomeSections?IsEditMode=true', { token });
        await call('delete-home-section', user + '/HomeSections/Delete', { token, method: 'POST', body: { Ids: [first.Id] } });
        await call('home-after-delete', user + '/HomeSections?IsEditMode=true', { token });
      }
    }
    const ids = libraryItems.Items.map((item) => item.Id);
    for (const name of ['Controlled collection A', 'Controlled collection B']) {
      const response = await call<{ Id: string }>('create-' + name, '/Collections?Name=' + encodeURIComponent(name), { method: 'POST' });
      if (response.status === 200 && response.bodyJson?.Id) ids.push(response.bodyJson.Id);
    }
    identities.items = ids;
    const recent = user + '/Items?Recursive=true&WasSearched=true&SortBy=DateLastSearched&SortOrder=Descending&Fields=BasicSyncInfo,DateLastSearched&Limit=10';
    await call('recent-initial', recent, { token });
    for (const id of ids.slice(0, 2)) {
      await call('mark-searched-' + id, user + '/SearchedItems', { token, method: 'POST', body: { Ids: [id], WasSearched: true } });
      await call('items-with-sync-field-' + id, user + '/Items?Ids=' + id + '&Fields=BasicSyncInfo,CanDownload', { token });
      await call('items-without-sync-field-' + id, user + '/Items?Ids=' + id + '&Fields=CanDownload', { token });
    }
    await call('recent-after-mark', recent, { token });
    await call('update-reader-settings', `/UserSettings/${reader.Id}/Partial`, { token, method: 'POST', body: { enableAutoFolderJumpThrough: 'false', customUnknownKey: 'Controlled copy value' } });
    await call('update-target-settings-before-copy', `/UserSettings/${other.Id}/Partial`, { method: 'POST', body: { targetOnlyKey: 'Target value', customUnknownKey: 'Old target value' } });
    await call('update-reader-configuration', user + '/Configuration', { method: 'POST', body: {
      ...reader.Configuration, AudioLanguagePreference: 'zh-CN', SubtitleLanguagePreference: 'ja',
    } });
    const settingsOptions = (copyOptions.bodyJson?.DataOptions ?? []).map(option => option.Id)
      .filter((id: string) => /settings|configuration|home/iu.test(id));
    await call('copy-user-settings', user + '/CopyData', { method: 'POST', body: { ToUserIds: [other.Id], CopyOptions: settingsOptions } });
    await call('other-settings-after-copy', `/UserSettings/${other.Id}`);
    await call('other-user-after-copy', `/Users/${other.Id}`);
    await call('other-home-after-configuration-copy', `/Users/${other.Id}/HomeSections?IsEditMode=true`);
    await call('copy-with-empty-options', user + '/CopyData', { method: 'POST', body: { ToUserIds: [other.Id], CopyOptions: [] } });
    await call('copy-with-unknown-option', user + '/CopyData', { method: 'POST', body: { ToUserIds: [other.Id], CopyOptions: ['unknown-option'] } });
    await call('copy-with-missing-target', user + '/CopyData', { method: 'POST', body: { ToUserIds: ['00000000000000000000000000001234'], CopyOptions: ['userconfiguration'] } });
    if (ids.length) {
      await call('favorite-source-item', user + '/FavoriteItems/' + ids[0], { token, method: 'POST' });
      await call('played-source-item', user + '/PlayedItems/' + ids[0], { token, method: 'POST' });
      await call('favorite-target-overlap', `/Users/${other.Id}/FavoriteItems/${ids[1]}`, { method: 'POST' });
      await call('favorite-target-only', `/Users/${other.Id}/FavoriteItems/${ids[2]}`, { method: 'POST' });
      await delay(800);
      report.targetMessagesBeforeCopy = targetSocket.messages.length;
      await call('copy-playback-data', user + '/CopyData', { method: 'POST', body: { ToUserIds: [other.Id], CopyOptions: ['userdata'] } });
      await delay(800);
      report.targetMessagesAfterCopy = targetSocket.messages.length;
      await call('source-item-user-data', user + '/Items/' + ids[0], { token });
      await call('target-item-user-data', `/Users/${other.Id}/Items/${ids[0]}`);
      await call('target-overlap-after-copy', `/Users/${other.Id}/Items/${ids[1]}`);
      await call('target-only-after-copy', `/Users/${other.Id}/Items/${ids[2]}`);
      await call('target-recent-after-copy', recent.replace(reader.Id, other.Id));
    }
    await call('update-source-policy', user + '/Policy', { method: 'POST', body: {
      ...reader.Policy, EnableContentDownloading: false, EnableLiveTvAccess: false, RemoteClientBitrateLimit: 1234000,
    } });
    await call('copy-user-policy', user + '/CopyData', { method: 'POST', body: { ToUserIds: [other.Id], CopyOptions: ['userpolicy'] } });
    await call('target-policy-after-copy', `/Users/${other.Id}`);
    await call('copy-user-settings-as-reader', user + '/CopyData', { token, method: 'POST', body: { ToUserIds: [other.Id], CopyOptions: ['userconfiguration'] } });
    if (ids.length) await call('unmark-searched', user + '/SearchedItems', { token, method: 'POST', body: { Ids: [ids[0]], WasSearched: false } });
    await call('recent-after-unmark', recent, { token });
    await call('clear-searched', user + '/RecentlySearched/Delete', { token, method: 'POST' });
    await call('recent-after-clear', recent, { token });
    await stop();
    launch();
    await ready();
    await call('home-after-restart', user + '/HomeSections?IsEditMode=true', { token });
    await call('recent-after-restart', recent, { token });
    await stop();
  }
  report.referenceAfter = await inventory(packageRoot);
  assert.equal(report.referenceAfter.entriesSha256, report.referenceBefore.entriesSha256, 'The original server package changed during capture.');
  report.runtimeAfter = { shared: await inventory(path.join(dotnetRoot, 'shared')), host: await inventory(path.join(dotnetRoot, 'host')) };
  assert.equal(report.runtimeAfter.shared.entriesSha256, report.runtimeBefore.shared.entriesSha256, 'The .NET shared runtime changed during capture.');
  assert.equal(report.runtimeAfter.host.entriesSha256, report.runtimeBefore.host.entriesSha256, 'The .NET host changed during capture.');
  for (const tool of report.mediaTools) assert.deepEqual(await describe(tool.path), { bytes: tool.bytes, sha256: tool.sha256 });
  report.outcome = 'captured';
} catch (error) {
  failure = error;
  report.outcome = 'failed'; report.failure = { message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') };
} finally {
  for (const socket of openSockets) {
    try { socket.close(); } catch { /* ignore */ }
  }
  await stop().catch(error => { failure ??= error; report.shutdownFailure = error.message; });
  report.processesStopped = report.processes.every(process => process.stopped);
  try {
    const logs = path.join(instance, 'logs');
    report.instanceLogs = [];
    const logEntries = await readdir(logs, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of logEntries) {
      if (!entry.isFile() || !/\.(?:txt|log)$/iu.test(entry.name)) continue;
      const text = await readFile(path.join(logs, entry.name), 'utf8');
      const name = 'instance-' + entry.name;
      await writeFile(path.join(receipts, name), redact(text), { flag: 'wx' });
      report.instanceLogs.push({ name, ...await describe(path.join(receipts, name)) });
    }
    const actualInstance = await realpath(instance).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
    if (actualInstance) {
      assert.equal(path.dirname(actualInstance), root);
      assert.equal(path.basename(actualInstance), 'instance');
      await rm(actualInstance, { recursive: true });
      report.instanceRemoved = true;
    }
  } catch (error) { failure ??= error; report.cleanupFailure = failureProperty(error, 'message'); }
  if (failure) report.outcome = 'failed';
  await writeFile(path.join(receipts, 'server.log'), redact(output), { flag: 'wx' });
  await writeFile(path.join(receipts, 'observations.json'), redact(JSON.stringify(report, null, 2)) + '\n', { flag: 'wx' });
}
if (failure) throw new Error(redact((failureProperty(failure, 'message') as string)));
assert.ok(report.processesStopped);
console.log(JSON.stringify({ outcome: report.outcome, version: report.version, requests: report.requests.length, processesStopped: report.processesStopped }));
