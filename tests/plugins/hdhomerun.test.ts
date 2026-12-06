import type { HdHomerunTuner, HdHomerunTunerOptions } from '../../plugins/hdhomerun/tuner.js';
import type { CurrentTunerStream, TunerConfiguration, TunerHostInfo } from '../../src/plugins/tuner-provider-types.js';
import { testDouble } from '../helpers/test-double.ts';
import { fixtureValue, fixtureString } from '../helpers/required-fixture.ts';
import { fixtureObject } from '../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import { observationVariants } from '../helpers/observation-variants.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { listeningPort } from '../helpers/listening-port.ts';
import test, { after } from 'node:test';
import { acquireTestResource } from '../helpers/test-resource-lease.ts';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import dgram from 'node:dgram';
import { createServer } from 'node:http';
import { Worker } from 'node:worker_threads';
import { createHash, randomUUID } from 'node:crypto';
import { PluginHost } from '../../src/plugins/host.js';
import { createConfiguredStorage } from '../../src/storage-bootstrap.js';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { parseModel, parseLineup } from '../../plugins/hdhomerun/json.js';
import { discoveryPacket } from '../../plugins/hdhomerun/discovery.js';
import { supportsTranscoding } from '../../plugins/hdhomerun/source.js';
import { LiveTvTunerService } from '../../src/library/live-tv-tuner-service.js';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance'];
const enabled = process.env.MEDIAMANAGER_JELLYFIN_DLL && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE;
let resourceLease: Awaited<ReturnType<typeof acquireTestResource>>;
after(async () => { await resourceLease?.release(); });
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const wire = (value: unknown) => JSON.parse(JSON.stringify(value, (_key, value) => value === null ? undefined : value));
const errorDiagnostic = (cause: unknown) => ({ name: failureProperty(cause, 'name'), message: failureProperty(cause, 'message'),
  code: failureProperty(cause, 'code'), status: failureProperty(cause, 'status'), httpStatus: failureProperty(cause, 'httpStatus'), stack: failureProperty(cause, 'stack') });
const failureValues = <Value extends object>(observation: Value) => ({ ...observation, error: failureProperty(observation, 'error') != null });
const defaults = <Value extends object>(values: Value) => ({ Id: 'official-hdhr', Url: '', Type: 'hdhomerun', DeviceId: 'before', FriendlyName: null,
  ImportFavoritesOnly: false, AllowHWTranscoding: true, AllowFmp4TranscodingContainer: false, AllowStreamSharing: true,
  FallbackMaxStreamingBitrate: 30000000, EnableStreamLooping: false, Source: null, TunerCount: 0, UserAgent: null,
  IgnoreDts: true, ReadAtNativeFramerate: false, ...values });

async function fixture(t: import('node:test').TestContext, { options = {}, root: supplied, preinstalled = false }: { options?: HdHomerunTunerOptions; root?: string; preinstalled?: boolean } = {}) {
  const root = supplied ?? await fs.mkdtemp(path.join(os.tmpdir(), 'hdhr-plugin-')); await fs.mkdir(root, { recursive: true });
  let host: Awaited<ReturnType<typeof PluginHost.open>>, storage: Awaited<ReturnType<typeof createConfiguredStorage>>; const diagnostics: unknown[] = [], cachePath = path.join(root, 'cache');
  t.after(async () => {
    try { await host?.close(); } finally { try { await storage?.close(); } finally {
      const resolved = path.resolve(root);
      assert.ok(supplied ? path.basename(resolved) === 'private-inputs' : path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith('hdhr-plugin-'));
      await fs.rm(resolved, { recursive: true, force: true });
    } }
  });
  let official: string | false = false;
  if (preinstalled) { official = path.join(root, 'official'); await fs.mkdir(official); await fs.cp(path.resolve('plugins/hdhomerun'), path.join(official, 'hdhomerun'), { recursive: true }); }
  let currentCachePath = cachePath;
  host = await PluginHost.open({ directory: path.join(root, 'host'), get cachePath() { return currentCachePath; }, preinstalled: official, options: { hdhomerun: options }, onError: cause => diagnostics.push(failureProperty(cause, 'message')) });
  await host.install(path.resolve('plugins/local')); if (!preinstalled) await host.install(path.resolve('plugins/hdhomerun'));
  storage = await createConfiguredStorage(undefined, { plugins: host });
  await storage.configure({ instances: [{ id: 'controlled', type: 'local', config: { root, writable: true } }],
    mounts: [{ path: '/controlled', instanceId: 'controlled', root: '/', capabilities: { create: true, replace: true, mkdir: true, delete: true, rename: true, atomicReplace: true } }],
    prefixes: [{ identityRoot: root, accessRoot: '/controlled', style: process.platform === 'win32' ? 'windows' : 'posix', caseSensitive: process.platform !== 'win32',
      purpose: 'library', returnAccess: 'The isolated HDHomeRun device stores its native channel cache through the configured mount.' }] });
  let configuration: TunerConfiguration = { TunerHosts: [] }, accepting = true, admitted = 0, released = 0;
  return { root, cachePath, host, storage, diagnostics, get tuner() { return host.entries('tuner')[0] as unknown as HdHomerunTuner; }, configure(hosts: TunerConfiguration['TunerHosts']) { configuration = { TunerHosts: hosts }; },
    setCachePath(value: string) { currentCachePath = value; },
    rejectAdmissions() { accepting = false; }, counters: () => ({ admitted, released }), connect: () => host.connect({ fileSystem: storage.fileSystem,
      liveTv: { admitRead() { if (!accepting) throw Object.assign(new Error('Configuration is closing.'), { status: 503 }); admitted++; let done = false;
        return { async getConfiguration() { return structuredClone(configuration); }, release() { if (!done) { done = true; released++; } } }; } } }) };
}
async function server(t: import('node:test').TestContext, handler: RequestListener<typeof IncomingMessage, typeof ServerResponse> | undefined) {
  const sockets = new Map(), value = createServer(handler);
  value.on('connection', socket => { const closed = Promise.withResolvers<void>(); sockets.set(socket, closed.promise); socket.once('close', () => { sockets.delete(socket); closed.resolve(); }); });
  await new Promise<void>((resolve, reject) => { value.once('error', reject); value.listen(0, '127.0.0.1', resolve); });
  t.after(async () => { value.closeAllConnections(); await new Promise<Error | undefined>(resolve => value.close(resolve)); await Promise.all([...sockets.values()]); assert.equal(sockets.size, 0); });
  return 'http://127.0.0.1:' + listeningPort(value);
}
const selected = async (value: Awaited<ReturnType<typeof fixture>>) => { const channel = (await value.tuner.getChannels(false, {}))[0] as { Id: string }; return { channel, source: (await value.tuner.getChannelStreamMediaSources(channel.Id, {}))[0] }; };
const open = (value: Awaited<ReturnType<typeof fixture>>, chosen: Awaited<ReturnType<typeof selected>>, signal?: AbortSignal, current: CurrentTunerStream[] = []) => value.tuner.getChannelStream(chosen.channel.Id, chosen.source.mediaSource.Id, current, { source: chosen.source, signal });
const channel = <Value extends object = {}>(origin: string, values: Value = {} as Value) => ({ GuideNumber: '7.1', GuideName: 'News <&> 台', HD: 1, Favorite: -1, DRM: 0, VideoCodec: 'h264', AudioCodec: 'ac3', URL: origin + '/live.ts', ...values });
const device = <Value extends object = {}>(origin: string, values: Value = {} as Value) => ({ FriendlyName: 'Controlled device', ModelNumber: 'HDHR5', DeviceID: 'C0FFEE', TunerCount: '2', BaseURL: origin, LineupURL: origin + '/lineup.json', ...values });

test('HDHomeRun distinguishes a successful empty lineup from the same JSON on HTTP 503', { timeout: 30000 }, async t => {
  let status = 200;
  const origin = await server(t, (request, response) => {
    const discovery = request.url === '/discover.json';
    response.writeHead(discovery ? 200 : status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(discovery ? device(origin) : []));
  });
  const value = await fixture(t);
  value.configure([defaults({ Url: origin })]);
  await value.connect();
  assert.deepEqual(await value.tuner.getChannelListing!(false, {}), { channels: [], complete: true });
  status = 503;
  assert.deepEqual(await value.tuner.getChannelListing!(false, {}), { channels: [], complete: false });
  assert.deepEqual(await value.tuner.getChannels(false, {}), []);
});

test('installed and official HDHomeRun use shared admitted configuration and a mapped native cache', { timeout: 30000 }, async t => {
  const requests: Array<undefined | string> = [];
  const origin = await server(t, (request, response) => { requests.push(request.url); response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(request.url === '/discover.json' ? device(origin) : [channel(origin)])); });
  for (const preinstalled of [false, true]) {
    const value = await fixture(t, { preinstalled }); assert.equal(value.host.get('hdhomerun').status, 'active'); assert.equal(value.tuner.name, 'HD Homerun');
    assert.throws(() => value.tuner.getChannels(false, {}), { status: 503 });
    value.configure([defaults({ Url: origin })]); await value.connect();
    const first = await value.tuner.getChannels(false, {}); assert.equal(first[0]!.Id, 'hdhr_7.1'); assert.equal(first[0]!.Name, 'News <&> 台');
    assert.equal(first[0]!.IsHD, true); assert.equal(first[0]!.IsFavorite, true); assert.equal(first[0]!.Path, origin + '/live.ts');
    const cache = JSON.parse(await fs.readFile(path.join(value.cachePath, 'official-hdhr_channels'), 'utf8'));
    assert.equal(cache[0].ChannelType, 0); assert.equal(cache[0].TunerChannelId, null); assert.equal(Object.hasOwn(cache[0], 'IsLegacyTuner'), false);
    const before = requests.length; await value.tuner.getChannels(true, {}); assert.equal(requests.length, before);
    const info = defaults({ Url: origin }); await value.tuner.validate!(info, {}); assert.equal(info.DeviceId, 'C0FFEE');
    await assert.rejects(value.host.configure('hdhomerun', { Url: origin }), /shared Live TV configuration/);
    const outside = path.join(value.root, 'outside_channels'), sentinel = Buffer.from('Owned outer cache must remain intact.\0中文');
    await fs.writeFile(outside, sentinel);
    for (const id of ['../outside', 'nested/channel', 'nested\\channel', 'volume:stream', 'nul\0id']) {
      value.configure([defaults({ Id: id, Url: origin })]); await assert.rejects(value.tuner.getChannels(false, {}), /one file-name component/);
      assert.deepEqual(await fs.readFile(outside), sentinel);
    }
    value.rejectAdmissions(); assert.throws(() => value.tuner.getChannels(true, {}), { status: 503 });
    assert.equal(value.counters().admitted, value.counters().released);
  }
});

for (const preinstalled of [false, true]) for (const id of ['.', '..']) test(`HDHomeRun ${preinstalled ? 'official' : 'installed'} cache ${JSON.stringify(id)} survives a fresh cold source failure`, { timeout: 30000 }, async t => {
  let sourceFails = false, twoChannels = true;
  const requests: Array<{ url: undefined | string; status: number }> = [] as Array<{ url: string | undefined; status: number; }>, origin = await server(t, (request, response) => {
    requests.push({ url: request.url, status: sourceFails ? 503 : 200 });
    response.writeHead(sourceFails ? 503 : 200, { 'Content-Type': 'application/json' });
    response.end(sourceFails ? '{}' : JSON.stringify(request.url === '/discover.json' ? device(origin)
      : twoChannels ? [channel(origin), channel(origin, { GuideNumber: '8.1', GuideName: 'Removed' })] : [channel(origin)]));
  });
  const value = await fixture(t, { preinstalled }), observed = { id, preinstalled, requests, phases: [] as Array<{ name: string; source: string; startedAt: string; } | { name: string; channels: unknown; cacheFile: string; bytesBase64: string; sha256: ReturnType<typeof sha> }>, diagnostics: value.diagnostics, cleanup: {} as Partial<Record<string, { closedAt: string; } | { reasonType: "string" | "number" | "bigint" | "boolean" | "symbol" | "undefined" | "object" | "function"; message: unknown; }>> };
  let failure, failed = false;
  const closeErrors = [];
  try {
    value.configure([defaults({ Id: id, Url: origin })]); await value.connect();
    const force = value.tuner, forcePhase = { name: 'force', source: origin, startedAt: new Date().toISOString() };
    observed.phases.push(forcePhase);
    const cacheFile = path.join(value.cachePath, id + '_channels');
    const first = await force.getChannels(false, {});
    assert.equal(first.length, 2);
    const bytes = await fs.readFile(cacheFile);
    Object.assign(forcePhase, { channels: first, cacheFile, bytesBase64: bytes.toString('base64'), sha256: sha(bytes) });
    assert.equal(first[0]!.Path, origin + '/live.ts');
    assert.deepEqual(wire(JSON.parse(bytes.toString('utf8')).map((channel: { ChannelType: number }) => ({ ...channel, ChannelType: channel.ChannelType === 0 ? 'TV' : channel.ChannelType }))), wire(first));
    await value.host.setEnabled('hdhomerun', false);
    assert.throws(() => force.getChannels(true, {}), { status: 503 });
    sourceFails = true; await value.host.setEnabled('hdhomerun', true); await value.connect();
    const cold = value.tuner, fallback = await cold.getChannels(true, {}), after = await fs.readFile(cacheFile);
    observed.phases.push({ name: 'cold-source-failure', channels: fallback, cacheFile, bytesBase64: after.toString('base64'), sha256: sha(after) });
    assert.deepEqual(wire(fallback), wire(first)); assert.deepEqual(after, bytes);
    sourceFails = false; twoChannels = false;
    assert.equal((await cold.getChannels(false, {})).length, 1);
    const shorter = await fs.readFile(cacheFile);
    assert.equal(shorter.length, bytes.length);
    assert.throws(() => JSON.parse(shorter.toString('utf8')), SyntaxError);
    await value.host.setEnabled('hdhomerun', false);
    assert.throws(() => cold.getChannels(true, {}), { status: 503 });
  } catch (error) { failed = true; failure = error; }
  finally {
    for (const [name, close] of [['host', () => value.host.close()], ['storage', () => value.storage.close()]] as const) {
      try { await close(); observed.cleanup[name] = { closedAt: new Date().toISOString() }; }
      catch (error) { closeErrors.push(error); observed.cleanup[name] = { reasonType: typeof error, message: failureProperty(error, 'message') }; }
    }
    if (closeErrors.length) {
      const errors = failed ? [failure, ...closeErrors] : closeErrors;
      failed = true; failure = errors.length === 1 ? errors[0] : new AggregateError(errors, 'HDHomeRun cache consumer cleanup failed.', { cause: errors[0] });
    }
    try { t.diagnostic(JSON.stringify(observed)); } catch { /* Preserve the actual consumer outcome. */ }
  }
  if (failed) throw failure;
});

test('HDHomeRun follows cache path updates between requests and keeps an admitted cache write on its original path', { timeout: 30000 }, async t => {
  for (const preinstalled of [false, true]) {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), origin = 'http://controlled.invalid';
    let lineups = 0, explicitCachePath: ReturnType<typeof path.join>;
    const value = await fixture(t, { preinstalled, options: {
      get cachePath() { return explicitCachePath; },
      async fetch(url) {
        if (String(url).endsWith('/discover.json')) return new Response(JSON.stringify(device(origin)));
        if (++lineups === 1) { entered.resolve(); await release.promise; }
        return new Response(JSON.stringify([channel(origin)]));
      },
    } });
    value.configure([defaults({ Url: origin })]); await value.connect();
    const pending = value.tuner.getChannels(false, {});
    try {
      await Promise.race([entered.promise, observationVariants(pending).then!(() => { throw new Error('The lineup completed before its held response.'); })]);
      const nextCachePath = path.join(value.root, 'next-cache'); value.setCachePath(nextCachePath);
      release.resolve();
      const first = await pending;
      const filename = 'official-hdhr_channels', original = await fs.readFile(path.join(value.cachePath, filename));
      assert.equal(first[0]!.Path, origin + '/live.ts');
      await assert.rejects(fs.readFile(path.join(nextCachePath, filename)), { code: 'ENOENT' });
      assert.deepEqual(await value.tuner.getChannels(false, {}), first);
      assert.deepEqual(await fs.readFile(path.join(nextCachePath, filename)), original);
      explicitCachePath = path.join(value.root, 'explicit-cache');
      const unusedCachePath = path.join(value.root, 'later-server-cache'); value.setCachePath(unusedCachePath);
      assert.deepEqual(await value.tuner.getChannels(false, {}), first);
      assert.deepEqual(await fs.readFile(path.join(explicitCachePath, filename)), original);
      await assert.rejects(fs.readFile(path.join(unusedCachePath, filename)), { code: 'ENOENT' });
      assert.deepEqual(await fs.readFile(path.join(value.cachePath, filename)), original);
      assert.deepEqual(await fs.readdir(path.join(value.root, 'host', 'cache', 'hdhomerun')), []);
      assert.equal(value.counters().admitted, value.counters().released);
    } finally { release.resolve(); await Promise.allSettled([pending]); }
  }
});

test('HDHomeRun raw HTTP waits for first bytes, ignores upstream status, shares independent consumers, and creates no stream file', { timeout: 30000 }, async t => {
  let live: ServerResponse<IncomingMessage> & { req: IncomingMessage; } | undefined, opened = Promise.withResolvers<void>(), requests = 0;
  const origin = await server(t, (request, response) => {
    if (request.url === '/discover.json') { response.end(JSON.stringify(device(origin))); return; }
    if (request.url === '/lineup.json') { response.end(JSON.stringify([channel(origin)])); return; }
    requests++; response.writeHead(503, { 'Content-Type': 'video/mp2t' }); response.flushHeaders(); live = response; opened.resolve();
  });
  const value = await fixture(t); value.configure([defaults({ Url: origin, TunerCount: 1, AllowStreamSharing: false, EnableStreamLooping: true })]); await value.connect();
  const chosen = await selected(value); let delivered = false;
  const opening = open(value, chosen).then((result) => { delivered = true; return result; }); await opened.promise; await turn(); assert.equal(delivered, false);
  live!.write(Buffer.from([0, 255, 71, 0])); const first = await opening, second = await first.sharing.retain({});
  assert.equal(first.mediaSource.Protocol, 'Http'); assert.equal(first.mediaSource.Path, origin + '/live.ts');
  assert.deepEqual((await first.stream.next()).value, Buffer.from([0, 255, 71, 0])); assert.deepEqual((await second.stream.next()).value, Buffer.from([0, 255, 71, 0]));
  await assert.rejects(open(value, chosen, undefined, [{ tunerHostId: 'OFFICIAL-HDHR' }]), { status: 409 });
  await first.close(); const next = second.stream.next(); live!.write('unaltered'); assert.equal((await next).value!.toString(), 'unaltered');
  assert.equal(requests, 1); await second.close(); assert.equal(first.sharing.enabled, false); await assert.rejects(first.sharing.retain({}), { status: 503 });
  assert.deepEqual(await fs.readdir(value.cachePath), ['official-hdhr_channels']);
});

test('HDHomeRun zero-byte EOF fails opening and close drains a held first-byte read and late response', { timeout: 30000 }, async t => {
  let mode = 'empty'; const held = Promise.withResolvers<void>();
  const origin = await server(t, (request, response) => {
    if (request.url === '/discover.json') { response.end(JSON.stringify(device(origin))); return; }
    if (request.url === '/lineup.json') { response.end(JSON.stringify([channel(origin)])); return; }
    if (mode === 'empty') response.end(); else { response.flushHeaders(); held.resolve(); }
  });
  const value = await fixture(t); value.configure([defaults({ Url: origin })]); await value.connect(); const chosen = await selected(value);
  await assert.rejects(open(value, chosen), { status: 409 }); mode = 'held'; const pending = open(value, chosen);
  const rejected = assert.rejects(pending, (cause: unknown) => failureProperty(cause, 'status') === 503 || failureProperty(cause, 'name') === 'AbortError' || failureProperty(cause, 'status') === 409);
  await held.promise; const tuner = value.tuner; await value.host.setEnabled('hdhomerun', false); await rejected;
  assert.throws(() => tuner.getChannels(false, {}), { status: 503 }); assert.equal(value.counters().admitted, value.counters().released);
  const late = Promise.withResolvers<Response>(), entered = Promise.withResolvers<void>(); let canceled = 0;
  const other = await fixture(t, { options: { fetch: async (url, _options) => {
    if (String(url).endsWith('/discover.json')) return new Response(JSON.stringify(device(origin)));
    if (String(url).endsWith('/lineup.json')) return new Response(JSON.stringify([channel(origin)]));
    entered.resolve(); return late.promise;
  } } }); other.configure([defaults({ Url: origin })]); await other.connect(); const selection = await selected(other);
  const opening = open(other, selection), failed = assert.rejects(opening, (cause: unknown) => [409, 503].includes((failureProperty(cause, 'status') as number)) || failureProperty(cause, 'name') === 'AbortError'); await entered.promise;
  let disabled = false; const disabling = other.host.setEnabled('hdhomerun', false).then(() => { disabled = true; }); await turn(); assert.equal(disabled, false);
  late.resolve(new Response(new ReadableStream({ cancel() { canceled++; } }))); await failed; await disabling; assert.equal(canceled, 1);
});

test('HDHomeRun opens an advertised device profile and rejects a mismatched source identity', { timeout: 30000 }, async t => {
  let legacy = false;
  const requests: Array<undefined | string> = [];
  const origin = await server(t, (request, response) => {
    if (request.url === '/discover.json') response.end(JSON.stringify(device(origin, { ModelNumber: 'HDTC-2US' })));
    else if (request.url === '/lineup.json') response.end(JSON.stringify([channel(origin, { URL: legacy ? 'hdhomerun://192.0.2.2/tuner0/v7.1' : origin + '/stream' })]));
    else { requests.push(request.url); response.write('device provided bytes'); }
  });
  const value = await fixture(t); value.configure([defaults({ Url: origin })]); await value.connect(); let chosen = await selected(value);
  const sources = await value.tuner.getChannelStreamMediaSources(chosen.channel.Id, {});
  assert.deepEqual(sources.map((source) => source.profile), ['heavy', 'internet540', 'internet480', 'internet360', 'internet240', 'mobile', 'native']);
  assert.equal(fixtureObject(chosen.source, "mediaSource").SupportsTranscoding, true);
  await assert.rejects(value.tuner.getChannelStream(chosen.channel.Id, 'heavy_native', [], { source: chosen.source }), { code: 'not-supported', status: 400 });
  const internet360 = sources.find((source) => source.profile === 'internet360');
  const lease = await open(value, { ...chosen, source: internet360! });
  assert.equal(lease.mode, 'device'); assert.equal(lease.mediaSource.Protocol, 'Http');
  assert.equal((await lease.stream!.next()).value!.toString(), 'device provided bytes');
  await lease.close();
  value.configure([defaults({ Url: origin, AllowHWTranscoding: false })]);
  assert.deepEqual((await value.tuner.getChannelStreamMediaSources(chosen.channel.Id, {})).map((source) => source.profile), ['native']);
  legacy = true;
  chosen = await selected(value);
  assert.equal(fixtureObject(chosen.source, "mediaSource").Protocol, 'Udp');
  assert.deepEqual((await value.tuner.getChannelStreamMediaSources(chosen.channel.Id, {})).map((source) => source.profile), ['native']);
  assert.deepEqual(requests, ['/stream?transcode=internet360']);
});

for (const tunerHostId of ['official-hdhr', null]) test(`official HDHomeRun capacity uses its actual ${tunerHostId === null ? 'null' : 'string'} host identity through the default consumer`, { timeout: 30000 }, async t => {
  let gets = 0, upstream;
  const origin = await server(t, (request, response) => {
    if (request.url === '/discover.json') response.end(JSON.stringify(device(origin)));
    else if (request.url === '/lineup.json') response.end(JSON.stringify([channel(origin)]));
    else { gets++; upstream = response; response.write('initial'); }
  });
  const value = await fixture(t); value.configure([defaults({ Id: tunerHostId, Url: origin, TunerCount: 1 })]); await value.connect(); const chosen = await selected(value);
  const service = new LiveTvTunerService({ plugins: value.host, sources: { async addProviderMetadata() {}, async getPrograms() { return []; } } }); t.after(() => service.close());
  const options: NonNullable<Parameters<typeof service.getChannelStream>[2]> = { source: chosen.source, currentLiveStreams: [] }, first = await service.getChannelStream(chosen.channel.Id, null, options), child = await first.sharing!.retain({});
  options.currentLiveStreams = [first, child];
  assert.equal(first.tunerHostId, tunerHostId); assert.equal(child.tunerHostId, tunerHostId);
  assert.equal(service.getLiveStreams()[0].TunerHostId, tunerHostId); assert.equal(service.getLiveStreams()[0].ConsumerCount, 2);
  const stream = child.stream![Symbol.asyncIterator]();
  assert.equal(((await stream.next()).value as Buffer).toString(), 'initial');
  const bytes = stream.next(); upstream!.write('retained bytes'); assert.equal(((await bytes).value as Buffer).toString(), 'retained bytes');
  await assert.rejects(service.getChannelStream(chosen.channel.Id, '', options), { status: 409 }); assert.equal(gets, 1);
  await first.close(); options.currentLiveStreams = [child]; await assert.rejects(service.getChannelStream(chosen.channel.Id, null, options), { status: 409 });
  await child.close(); options.currentLiveStreams = []; assert.deepEqual(service.getLiveStreams(), []);
  const replacement = await service.getChannelStream(chosen.channel.Id, null, options); assert.equal(gets, 2); assert.equal(replacement.tunerHostId, tunerHostId); await replacement.close();
});

const sourceFields = ['Protocol', 'Id', 'Path', 'Type', 'Formats', 'MediaAttachments', 'RequiredHttpHeaders', 'RequiresOpening', 'RequiresClosing',
  'RequiresLooping', 'SupportsProbing', 'BufferMs', 'Container', 'SupportsDirectPlay', 'SupportsDirectStream', 'SupportsTranscoding', 'IsInfiniteStream',
  'IgnoreDts', 'IgnoreIndex', 'GenPtsInput', 'ReadAtNativeFramerate', 'IsRemote', 'UseMostCompatibleTranscodingProfile', 'FallbackMaxStreamingBitrate', 'Bitrate', 'HasSegments'];
const streamFields = ['Type', 'Index', 'IsInterlaced', 'IsDefault', 'IsForced', 'IsHearingImpaired', 'IsOriginal', 'IsExternal', 'SupportsExternalStream', 'Codec', 'Width', 'Height', 'BitRate', 'NalLengthSize'];
const projectSource = (source: { MediaStreams: Array<Record<string, unknown>>; [key: string]: unknown }) => wire({ ...Object.fromEntries(sourceFields.map(key => [key, source[key]] as const)), MediaStreams: source.MediaStreams.map((stream) => Object.fromEntries(streamFields.map(key => [key, stream[key]] as const))) });

interface TunerAction {
  kind: string; model: string; lineup: string; enabled?: boolean; restart?: boolean; channelId?: string;
  streamId?: string; modelStatus?: number; lineupStatus?: number;
}
interface TunerCase { name: string; infos: TunerHostInfo[]; actions: TunerAction[]; cacheBase64?: string; cacheIdentity?: boolean }
interface TunerDefinitions {
  defaultInfo: TunerHostInfo; origin: string; discoveryDurationMs: number;
  models: Array<{ name: string; body: string; status?: number }>;
  lineups: Array<{ name: string; body: string; status?: number }>;
  cases: TunerCase[];
}
function definitions(origin: string): TunerDefinitions {
  const info = defaults({ Url: origin }), model = JSON.stringify(device(origin)), lineup = JSON.stringify([channel(origin), channel(origin, { GuideNumber: '7.1', GuideName: 'Duplicate' }), channel(origin, { GuideNumber: '8', DRM: 1 })]);
  const action = (kind: string, other: Partial<TunerAction> = {}) => ({ kind, model, lineup, ...other });
  return { defaultInfo: info, origin, discoveryDurationMs: 3000,
    models: [
      { name: 'model-defaults', body: '{}' }, { name: 'model-null', body: 'null' }, { name: 'model-quoted', body: '{"DeviceID":42,"TunerCount":"+3","FriendlyName":false}' },
      { name: 'model-case', body: '{"DeviceID":"old","DeviceID":"new","deviceId":"wrong","tunercount":7}' },
      { name: 'model-invalid-prefix', body: '{"TunerCount":"bad","TunerCount":2}' }, { name: 'model-404', body: '{}', status: 404 }, { name: 'model-503', body: '{}', status: 503 },
    ],
    lineups: [
      { name: 'lineup-defaults', body: '[{}]' }, { name: 'lineup-null', body: 'null' }, { name: 'lineup-numeric-bools', body: '[{"GuideNumber":4,"GuideName":false,"Favorite":-2,"DRM":0,"HD":1}]' },
      { name: 'lineup-invalid-boolean-prefix', body: '[{"HD":"true","HD":true}]' }, { name: 'lineup-null-member', body: '[null]' },
      { name: 'lineup-case', body: '[{"GuideNumber":"x","GuideName":"first","GuideName":"last","guideName":"wrong","hd":1}]' },
    ],
    cases: [
      { name: 'cache-retention-and-short-write', infos: [info], actions: [action('channels', { enabled: false }), action('channels', { enabled: true, modelStatus: 503, lineupStatus: 503 }),
        action('channels', { enabled: false, lineup: '[]' }), action('channels', { enabled: true }), action('channels', { enabled: true, restart: true, modelStatus: 503 })] },
      { name: 'favorite-filter-and-number-bools', infos: [defaults({ Url: origin, ImportFavoritesOnly: true })], actions: [action('channels', { enabled: false })] },
      { name: 'lineup-status-is-not-ensured', infos: [info], actions: [action('channels', { enabled: false, lineupStatus: 503 })] },
      { name: 'cache-strict-reader', infos: [info], cacheBase64: Buffer.from('[{"Id":5}]').toString('base64'), actions: [action('channels', { enabled: true, modelStatus: 503 })] },
      { name: 'cache-root-null', infos: [info], cacheBase64: Buffer.from('null').toString('base64'), actions: [action('channels', { enabled: true, modelStatus: 503 })] },
      { name: 'validate-keeps-channel-memory', infos: [info], actions: [action('channels', { enabled: false }), action('validate', { model: JSON.stringify(device(origin, { DeviceID: 'replacement' })) }), action('channels', { enabled: true }), action('sources', { channelId: 'HDHR_7.1' })] },
      { name: 'validate-404-no-device-mutation', infos: [info], actions: [action('validate', { modelStatus: 404 })] },
      { name: 'validate-null-failure', infos: [info], actions: [action('validate', { model: 'null' })] },
      { name: 'all-host-dedup', infos: [info, defaults({ Id: 'second', Type: 'HDHOMERUN', Url: origin }), defaults({ Id: 'ignored', Type: 'm3u', Url: origin })], actions: [action('channels', { enabled: false }), action('sources', { channelId: 'hdhr_7.1' })] },
      { name: 'modern-source-and-construction', infos: [info], actions: [action('sources', { channelId: 'hdhr_7.1' }), action('construct', { streamId: 'native_controlled' })] },
      { name: 'hdtc-device-sources', infos: [info], actions: [action('sources', { channelId: 'hdhr_7.1', model: JSON.stringify(device(origin, { ModelNumber: 'HDTC-2US' })) }),
        action('construct', { streamId: 'internet360_controlled', model: JSON.stringify(device(origin, { ModelNumber: 'HDTC-2US' })) })] },
      { name: 'hdtc-device-profiles-disabled', infos: [{ ...info, AllowHWTranscoding: false }],
        actions: [action('sources', { channelId: 'hdhr_7.1', model: JSON.stringify(device(origin, { ModelNumber: 'HDTC-2US' })) })] },
      { name: 'sd-mpeg2-truncated-channel-key', infos: [info], actions: [action('sources', { channelId: 'hdhr_3_4', lineup: JSON.stringify([channel(origin, { GuideNumber: '3_4', HD: 0, VideoCodec: 'MPEG2', AudioCodec: 'aac' })]) })] },
      { name: 'default-lineup-channel-source', infos: [info], actions: [action('sources', { channelId: 'hdhr_', lineup: '[{}]' })] },
      { name: 'legacy-source-and-construction', infos: [info], actions: [action('sources', { channelId: 'hdhr_7.1', lineup: JSON.stringify([channel(origin, { URL: 'hdhomerun://192.0.2.2/tuner0/v7.1' })]) }), action('construct', { streamId: 'native_controlled' })] },
      { name: 'wrong-channel-prefix', infos: [info], actions: [action('sources', { channelId: 'other_7.1' })] },
      ...['.', '..'].map((id, index) => ({ name: 'cache-identity-' + (index === 0 ? 'dot' : 'dotdot'), cacheIdentity: true,
        infos: [defaults({ Id: id, Url: origin })], actions: [action('channels', { enabled: false }),
          action('channels', { enabled: true, restart: true, modelStatus: 503, lineupStatus: 503 })] })),
    ] };
}

interface DiscoveryReply {
  index: number; queuedAt: string; acceptedByNativePrefix: boolean; bytesBase64: string; address: string; port: number;
  callbackAt?: string; callback?: { code: unknown; name?: unknown; message?: unknown };
}
interface DiscoveryReceipt {
  phase: string; receivedAt: string; bytesBase64: string; address: string; port: number; replies: DiscoveryReply[];
}
interface SocketObservation {
  bound: ReturnType<dgram.Socket['address']> | null; closed: boolean; listeningAt?: string; closedAt?: string;
  messages: Array<{ receivedAt: string; bytesBase64: string; address: string; port: number }>;
  errors: Array<{ code: unknown; name: string; message: string }>;
}
async function udpFixture(t: import('node:test').TestContext, port = 0) {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true }), receipts: DiscoveryReceipt[] = [], pending = new Set<Promise<void>>(), errors: Array<{ name: string; code: unknown; message: string }> = [] as { name: string; code: unknown; message: string; }[], transitions: Array<{ phase: string; at: string; pendingReplySends: number }> = [] as { phase: string; at: string; pendingReplySends: number; }[];
  let phase = 'default', closing, closed = false, closedAt: string;
  socket.once('close', () => { closed = true; closedAt = new Date().toISOString(); }); socket.on('error', cause => errors.push({ name: cause.name, code: failureProperty(cause, 'code'), message: cause.message }));
  socket.on('message', (bytes, remote) => {
    const receipt: DiscoveryReceipt = { phase, receivedAt: new Date().toISOString(), bytesBase64: bytes.toString('base64'), address: remote.address, port: remote.port, replies: [] }; receipts.push(receipt);
    const valid = Buffer.alloc(14); valid[1] = 3;
    for (const [index, reply] of [Buffer.from([0, 3]), Buffer.alloc(14), valid, valid].entries()) {
      const initialObservation = { index, queuedAt: new Date().toISOString(), acceptedByNativePrefix: index >= 2, bytesBase64: reply.toString('base64'), address: remote.address, port: remote.port };
      const observation: typeof initialObservation & { callbackAt?: string; callback?: { code: unknown; name: unknown; message: unknown; } | { code: number; } } = initialObservation;
      receipt.replies.push(observation);
      const work = new Promise<void>(resolve => {
        const done = (cause: unknown) => { observation.callbackAt = new Date().toISOString(); observation.callback = cause ? { code: failureProperty(cause, 'code'), name: failureProperty(cause, 'name'), message: failureProperty(cause, 'message') } : { code: 0 }; resolve(); };
        try { socket.send(reply, remote.port, remote.address, done); } catch (cause) { done(cause); }
      });
      pending.add(work); work.then(() => pending.delete(work));
    }
  });
  await new Promise<void>((resolve, reject) => { socket.once('error', reject); socket.bind(port, '0.0.0.0', resolve); });
  const settle = async () => { while (pending.size) await Promise.all([...pending]); };
  const close = () => closing ??= (async () => { await settle(); await new Promise<void>(resolve => socket.close(resolve)); assert.equal(closed, true); })();
  t.after(close);
  return { receipts, errors, transitions, port: socket.address().port, settle, close,
    setPhase(value: string) { transitions.push({ phase: value, at: new Date().toISOString(), pendingReplySends: pending.size }); phase = value; },
    get closed() { return closed; }, get closedAt() { return closedAt; } };
}

function discoveryRequests(receipts: DiscoveryReceipt[], phase: string, localPort: number) {
  const selected = receipts.filter((value) => value.phase === phase); assert.ok(selected.length > 0, phase + ' must send a real discovery packet.');
  for (const receipt of selected) {
    assert.equal(receipt.port, localPort, phase + ' packets must belong to the actual observed discovery socket.');
    assert.deepEqual(Buffer.from(receipt.bytesBase64, 'base64'), discoveryPacket);
    assert.equal(receipt.replies!.length, 4);
    for (const [index, reply] of receipt.replies!.entries()) {
      assert.equal(reply.port, localPort); assert.equal(reply.address, receipt.address); assert.equal(reply.index, index); assert.equal(reply.callback?.code, 0);
      const expected = index === 0 ? Buffer.from([0, 3]) : Buffer.alloc(14); if (index >= 2) expected[1] = 3;
      assert.deepEqual(Buffer.from(reply.bytesBase64, 'base64'), expected);
    }
  }
  return selected;
}

function observedDiscoverySocket(records: SocketObservation[], options: dgram.SocketOptions) {
  const socket = dgram.createSocket(options), record: SocketObservation = { bound: null, messages: [] as Array<{ receivedAt: string; bytesBase64: string; address: string; port: number; }>, errors: [] as Array<{ code: unknown; name: string; message: string; }>, closed: false }; records.push(record);
  socket.once('listening', () => { record.bound = socket.address(); record.listeningAt = new Date().toISOString(); });
  socket.once('close', () => { record.closed = true; record.closedAt = new Date().toISOString(); });
  socket.on('message', (bytes, remote) => record.messages.push({ receivedAt: new Date().toISOString(), bytesBase64: bytes.toString('base64'), address: remote.address, port: remote.port }));
  socket.on('error', cause => record.errors.push({ code: failureProperty(cause, 'code'), name: cause.name, message: cause.message })); return socket;
}

test('HDHomeRun discovery owns an actual UDP socket, validates only native reply prefix, keeps duplicates and cancels pending receive', { timeout: 15000 }, async t => {
  const udp = await udpFixture(t), urls: unknown[] = [];
  const value = await fixture(t, { options: testDouble<NonNullable<NonNullable<Parameters<typeof fixture>[1]>["options"]>>({ discoveryAddress: '127.0.0.1', discoveryPort: udp.port, fetch: async (url: string, options: { signal: AbortSignal }) => {
    urls.push(url); options.signal.throwIfAborted(); return new Response(JSON.stringify(device('http://127.0.0.1')));
  } }) }); await value.connect();
  const devices = await value.tuner.discoverDevices(150, {});
  assert.deepEqual(udp.receipts.map(value => Buffer.from(value.bytesBase64, 'base64')), [discoveryPacket]);
  assert.equal(devices.length, 2); assert.deepEqual(devices[0], devices[1]); assert.deepEqual(urls, ['http://127.0.0.1/discover.json', 'http://127.0.0.1/discover.json']);
  const tuner = value.tuner;
  const waiting = tuner.discoverDevices(-1, {}), rejected = assert.rejects(waiting, { status: 503 }); udp.receipts.length = 0;
  // The first discovery already proved the socket path; close must cancel the
  // infinite receive instead of waiting for a request timeout or another packet.
  await turn(); await value.host.setEnabled('hdhomerun', false); await rejected;
  assert.throws(() => tuner.discoverDevices(1, {}), { status: 503 });
});

test('HDHomeRun caller cancellation drains a real discovery HTTP body and UDP socket with an arbitrary Error reason', { timeout: 15000 }, async t => {
  const udp = await udpFixture(t), entered = Promise.withResolvers<void>(), bodyClosed = Promise.withResolvers<void>(), sockets: SocketObservation[] = [];
  const caller = new AbortController(), reason = Object.assign(new Error('Caller stopped discovery.'), { code: 'caller-stop' });
  let requests = 0, signal;
  const origin = await server(t, (_request, response) => {
    requests++; response.once('close', () => bodyClosed.resolve());
    response.writeHead(200, { 'Content-Type': 'application/json' }); response.write('{"DeviceID":'); entered.resolve();
  });
  const value = await fixture(t, { options: { discoveryAddress: '127.0.0.1', discoveryPort: udp.port,
    createSocket: (options: dgram.SocketOptions) => observedDiscoverySocket(sockets, options), fetch: (_url, options) => {
      signal = options!.signal; return fetch(origin + '/discover.json', options);
    } } }); await value.connect();
  const pending = value.tuner.discoverDevices(-1, { signal: caller.signal });
  const rejected = assert.rejects(pending, (error: unknown) => {
    assert.equal(failureProperty(error, 'message'), reason.message); assert.equal(failureProperty(error, 'code'), reason.code); return true;
  });
  t.after(async () => { caller.abort(reason); await Promise.allSettled([pending, rejected]); });
  await entered.promise; caller.abort(reason); await rejected; await bodyClosed.promise;
  assert.equal(signal!.aborted, true); assert.equal(signal!.reason.message, reason.message); assert.equal(signal!.reason.code, reason.code);
  assert.equal(requests, 1); assert.equal(sockets.length, 1); assert.equal(sockets[0].closed, true);
  assert.equal(value.counters().admitted, value.counters().released);
  t.diagnostic(JSON.stringify({ callerCancelled: signal!.aborted, reason: errorDiagnostic(signal!.reason), httpBodyClosed: true,
    udpClosed: sockets[0].closed, diagnostics: value.diagnostics }));
});

test('HDHomeRun designated model/lineup/cache/validation/source construction and UDP discovery match actual components over real HTTP', {
  skip: !enabled, timeout: 240000,
}, async t => {
  resourceLease = await acquireTestResource('hdhomerun-discovery-65001', { signal: t.signal });
  let input: ReturnType<typeof definitions>; const requests: Array<{ name: undefined | string | string[]; step: number; url: undefined | string; method: undefined | string }> = [] as Array<{ name: string | string[] | undefined; step: number; url: string | undefined; method: string | undefined; }>;
  const origin = await server(t, (request, response) => {
    const name = request.headers['x-fixture-sample'] as string | undefined, step = Number(request.headers['x-fixture-step']), model = request.url!.endsWith('/discover.json');
    requests.push({ name, step, url: request.url, method: request.method });
    const parser = [...input.models, ...input.lineups].find(value => value.name === name), sample = input.cases.find((value) => value.name === name);
    const action = observationVariants(sample?.actions[step]);
    const body = name === 'discovery' ? JSON.stringify(device(origin)) : parser && (name!.startsWith('model-') || !model) ? parser.body
      : model ? action?.model ?? JSON.stringify(device(origin)) : action?.lineup;
    response.writeHead(parser && name!.startsWith('model-') ? parser.status ?? 200 : model ? action?.modelStatus ?? 200 : action?.lineupStatus ?? 200, { 'Content-Type': 'application/json' }); response.end(body);
  });
  input = definitions(origin); const udp = await udpFixture(t, 65001);
  const root = path.join(validationOutputRoot(), 'hdhomerun-' + randomUUID()); await fs.mkdir(root);
  const initialReport = { comparisons: [] as Array<{ actual: ReturnType<typeof failureValues>; expected: ReturnType<typeof failureValues>; raw: { actual: unknown; native: unknown } } | { name: string; index: ({ actual: { value: unknown; }; index: number; })['index']; actual: ReturnType<typeof failureValues>; expected: ReturnType<typeof failureValues>; raw: { actual: ({ actual: { value: unknown; }; index: number; })['actual']; native: unknown } }>, cleanup: {} as {
    workerExited?: boolean;
    nativeProcessExitedAt?: string;
    pluginAndStorageClosed?: boolean;
    udpFixtureClosed?: boolean;
    udpFixtureClosedAt?: string;
    udpFailure?: { name: unknown; message: unknown; };
  }, httpRequests: requests, udp: { receipts: udp.receipts, phaseTransitions: udp.transitions } as { receipts: Array<{ phase: string; }>; phaseTransitions: unknown[] } & {
    native?: unknown;
    nativeSocketPort?: number;
    nativePacketCount?: number;
    nodeSockets?: SocketObservation[];
    node?: unknown;
    nodeHttpRequests?: unknown[];
    nodePacketCount?: number;
    fixtureErrors?: unknown[];
  } };
  const report: typeof initialReport & {
    nodeCacheSha256?: ReturnType<typeof sha>;
    sourceBindings?: Array<{ path: string; sha256: string; }>;
    nativeSha256?: ReturnType<typeof sha>;
    inputSha256?: ReturnType<typeof sha>;
    nativeDiscovery?: unknown;
    nativeDiagnostics?: unknown;
    nodeInterfaces?: unknown;
    nodeHttpRequests?: unknown[];
    nativeConstruction?: unknown;
  } = initialReport; let failure;
  try {
    const producer = await fixture(t, { options: { fetch: (url, options) => fetch(url, { ...options,
      headers: { ...options!.headers, 'X-Fixture-Sample': 'cache-retention-and-short-write', 'X-Fixture-Step': '0' } }) } });
    producer.configure([defaults({ Url: origin })]); await producer.connect(); await producer.tuner.getChannels(false, {});
    const produced = await fs.readFile(path.join(producer.cachePath, 'official-hdhr_channels'));
    input.cases.push({ name: 'native-reads-node-produced-cache', infos: [defaults({ Url: origin })], cacheBase64: produced.toString('base64'),
      actions: [{ kind: 'channels', enabled: true, modelStatus: 503, model: '{}', lineup: '[]' },
        { kind: 'sources', channelId: 'hdhr_7.1', modelStatus: 503, model: '{}', lineup: '[]' }] });
    report.nodeCacheSha256 = sha(produced); await producer.host.close(); await producer.storage.close();
    const reference = await currentNativeReference(); report.sourceBindings = await reference.sourceBindings([
      'src/Jellyfin.LiveTv/TunerHosts/BaseTunerHost.cs', 'src/Jellyfin.LiveTv/TunerHosts/HdHomerun/HdHomerunHost.cs',
      'src/Jellyfin.LiveTv/TunerHosts/HdHomerun/DiscoverResponse.cs', 'src/Jellyfin.LiveTv/TunerHosts/HdHomerun/Channels.cs',
      'src/Jellyfin.LiveTv/TunerHosts/SharedHttpStream.cs', 'src/Jellyfin.LiveTv/TunerHosts/HdHomerun/HdHomerunUdpStream.cs',
      'src/Jellyfin.Networking/Udp/SocketFactory.cs', 'src/Jellyfin.Extensions/Json/Converters/JsonBoolNumberConverter.cs',
      'src/Jellyfin.Extensions/Json/JsonDefaults.cs', 'MediaBrowser.Controller/LiveTv/ChannelInfo.cs', 'MediaBrowser.Model/Dto/MediaSourceInfo.cs']);
    const inputBytes = Buffer.from(JSON.stringify(input)), filename = path.join(root, 'input.json'); await fs.writeFile(filename, inputBytes);
    udp.setPhase('native');
    const worker = new Worker(new URL('./fixtures/hdhomerun/oracle-worker.mts', import.meta.url), { workerData: { project: 'tests/plugins/fixtures/hdhomerun/Oracle.csproj', output: path.join(root, 'native'), args: [filename, '{output}/native.json'] }, trackUnmanagedFds: true });
    t.after(async () => { if (worker.threadId !== -1) await worker.terminate(); });
    await new Promise<void>((resolve, reject) => { let result: { record?: { passed?: boolean }; error?: { message?: string } }, messages = 0, failed: Error;
      worker.on('message', value => { result = value; messages++; }); worker.once('error', cause => { failed = cause; });
      worker.once('exit', code => { if (failed || code !== 0 || messages !== 1 || result?.record?.passed !== true) reject(failed ?? new Error(result?.error?.message ?? 'HDHomeRun oracle did not finish.')); else resolve(); });
    });
    assert.equal(worker.threadId, -1); report.cleanup.workerExited = true; report.cleanup.nativeProcessExitedAt = new Date().toISOString(); await udp.settle(); udp.setPhase('between');
    const nativeBytes = await fs.readFile(path.join(root, 'native/native.json')), native = JSON.parse(nativeBytes.toString('utf8'));
    assert.ok(native.actualHdHomerunHost && native.actualBaseTunerHost && native.actualUdpSocketFactory && native.actualHttpClient && native.privateInputsRemoved);
    assert.equal(native.streamOpenInvoked, false); assert.equal(native.recordingOrTranscodingStarted, false); assert.equal(native.inputSha256, sha(inputBytes));
    for (const assembly of native.assemblies) assert.equal(sha(await fs.readFile(assembly.path)), assembly.sha256);
    report.nativeSha256 = sha(nativeBytes); report.inputSha256 = sha(inputBytes);
    report.nativeDiscovery = native.discovery; report.nativeDiagnostics = native.diagnostics; report.nodeInterfaces = os.networkInterfaces();
    report.udp.native = native.discovery;
    assert.equal(native.discovery.allSocketsDisposed, true);
    assert.equal(native.discovery.sockets.length, 1); assert.equal(native.discovery.sockets[0].EnableBroadcast, true);
    assert.match(native.discovery.sockets[0].endpoint, /^0\.0\.0\.0:\d+$/u);
    const nativePort = Number(native.discovery.sockets[0].endpoint.split(':').at(-1)); assert.ok(Number.isInteger(nativePort) && nativePort > 0 && nativePort <= 65535);
    const nativePackets = discoveryRequests(udp.receipts, 'native', nativePort);
    report.udp.nativeSocketPort = nativePort; report.udp.nativePacketCount = nativePackets.length;
    const nativeDeviceOrigins = nativePackets.flatMap((receipt) => ['http://' + receipt.address, 'http://' + receipt.address]);
    assert.equal(native.discovery.devices.length, nativePackets.length * 2); assert.equal(native.discovery.requests.length, nativePackets.length * 2);
    assert.deepEqual(native.discovery.devices.map((value: { Url: unknown }) => value.Url), nativeDeviceOrigins);
    for (let index = 0; index < native.discovery.devices.length; index += 2) assert.deepEqual(native.discovery.devices[index], native.discovery.devices[index + 1]);
    for (const [index, value] of native.discovery.devices.entries()) {
      assert.equal(native.discovery.requests[index].uri, value.Url + '/discover.json');
    }
    for (const sample of input.models) {
      let value: null | import('../../plugins/hdhomerun/json.js').HdHomerunModel = null, error = null;
      try { if ((sample.status ?? 200) >= 400) { if (sample.status === 404) value = parseModel('{"ModelNumber":"HDHR"}'); else throw Object.assign(new Error('Controlled model HTTP failure.'), { code: 'http-error', httpStatus: sample.status }); } else value = parseModel(sample.body); }
      catch (caught) { error = errorDiagnostic(caught); }
      const actual = wire({ name: sample.name, value: value && { ...value, SupportsTranscoding: supportsTranscoding(value) }, error }), expected = native.models.find((value: { name: string }) => value.name === sample.name);
      const actualValues = failureValues(actual), expectedValues = failureValues(expected);
      report.comparisons.push({ actual: actualValues, expected: expectedValues, raw: { actual, native: expected } });
      assert.deepEqual(actualValues, expectedValues, sample.name);
    }
    for (const sample of input.lineups) {
      let value = null, error = null;
      try { value = parseLineup(sample.body).filter(entry => !entry!.DRM); }
      catch (caught) { error = errorDiagnostic(caught); }
      const actual = wire({ name: sample.name, value, error }), expected = native.lineups.find((value: { name: string }) => value.name === sample.name);
      const actualValues = failureValues(actual), expectedValues = failureValues(expected);
      report.comparisons.push({ actual: actualValues, expected: expectedValues, raw: { actual, native: expected } });
      assert.deepEqual(actualValues, expectedValues, sample.name);
    }
    let activeName: string, step: number, opened: Array<{ uri: unknown; clientName: string }> = []; const nodeDiscoverySockets: SocketObservation[] = []; report.nodeHttpRequests = opened; report.udp.nodeSockets = nodeDiscoverySockets;
    const controlled = await fixture(t, { root: path.join(root, 'private-inputs'), options: { discoveryPort: udp.port,
      createSocket: (options: dgram.SocketOptions) => observedDiscoverySocket(nodeDiscoverySockets, options),
      fetch: async (url, options) => {
        opened.push({ uri: url, clientName: 'Default' });
        const destination = activeName === 'discovery' ? origin + '/discover.json' : url;
        return fetch(destination, { ...options, headers: { ...options!.headers, 'X-Fixture-Sample': activeName, 'X-Fixture-Step': String(step) } });
      } } }); await controlled.connect();
    const cacheIdentityComparisons: Array<{ actualValues: { error: boolean; }; expectedValues: { error: boolean; }; name: string; index: number }> = [] as { actualValues: { error: boolean; }; expectedValues: { error: boolean; }; name: string; index: number; }[];
    for (const sample of input.cases) {
      // Fresh plugin activation, rather than a synthetic cache reset, owns both
      // model and channel dictionaries for each native component scenario.
      await controlled.host.setEnabled('hdhomerun', false); await controlled.host.setEnabled('hdhomerun', true); await controlled.connect();
      const infos = structuredClone(sample.infos); controlled.configure(infos); const observations: Array<{ index: number; actual: unknown }> = []; activeName = sample.name;
      const cacheFile = path.join(controlled.cachePath, (infos[0].Id ?? '') + '_channels');
      for (const existing of await fs.readdir(controlled.cachePath).catch(cause => cause.code === 'ENOENT' ? [] : Promise.reject(cause))) await fs.unlink(path.join(controlled.cachePath, existing));
      if (sample.cacheBase64 !== undefined) { await fs.mkdir(controlled.cachePath, { recursive: true }); await fs.writeFile(cacheFile, Buffer.from(sample.cacheBase64, 'base64')); }
      for (const [index, action] of sample.actions.entries()) {
        step = index; if (action.restart) { await controlled.host.setEnabled('hdhomerun', false); await controlled.host.setEnabled('hdhomerun', true); await controlled.connect(); }
        const before = opened.length; let value: unknown = null, error = null;
        try {
          if (action.kind === 'channels') value = await controlled.tuner.getChannels(action.enabled!, {});
          else if (action.kind === 'validate') { const info = infos[0]; await controlled.tuner.validate!(info, {}); value = info; controlled.configure(infos); }
          else if (action.kind === 'sources') value = (await controlled.tuner.getChannelStreamMediaSources(action.channelId!, {})).map((source) => source.mediaSource);
          else continue; // Construction is inspected below against the actual native object; never execute its Open.
        } catch (caught) { error = errorDiagnostic(caught); }
        const cacheBase64 = await fs.readFile(cacheFile).then(bytes => bytes.toString('base64'), cause => cause.code === 'ENOENT' ? null : Promise.reject(cause));
        observations.push({ index, actual: wire({ value, error, requests: opened.slice(before), cacheBase64 }) });
      }
      const expected = native.results.find((value: { name: string }) => value.name === sample.name);
      for (const observation of observations) {
        let actual = observation.actual as { value: unknown }, target = expected.observations[observation.index];
        if (sample.actions[observation.index].kind === 'sources') {
          target = { ...target, value: (target.value ?? []).map(projectSource) };
          actual = { ...actual, value: ((actual.value ?? []) as Parameters<typeof projectSource>[0][]).map(projectSource) };
        }
        const actualValues = failureValues(actual), expectedValues = failureValues(target);
        report.comparisons.push({ name: sample.name, index: observation.index, actual: actualValues, expected: expectedValues,
          raw: { actual: observation.actual, native: expected.observations[observation.index] } });
        if (fixtureValue(sample, "cacheIdentity")) cacheIdentityComparisons.push({ actualValues, expectedValues, name: sample.name, index: observation.index });
        else if (sample.name === 'cache-retention-and-short-write' && observation.index >= 2) {
          const previous = Buffer.from(expected.observations[0].cacheBase64, 'base64'), empty = Buffer.from('[]');
          assert.deepEqual(Buffer.from(fixtureString(expectedValues, 'cacheBase64'), 'base64'), Buffer.concat([empty, previous.subarray(empty.length)]));
          if (fixtureValue(sample.actions[observation.index], 'restart')) assert.equal(expectedValues.error, true);
          assert.deepEqual(actualValues, expectedValues, sample.name + ':' + observation.index);
        }
        else assert.deepEqual(actualValues, expectedValues, sample.name + ':' + observation.index);
      }
    }
    const constructions = native.results.filter((value: { name: string }) => value.name.endsWith('-construction')).map((value: { name: unknown; observations: unknown[] }) => ({ name: value.name, observation: value.observations.at(-1) }));
    assert.equal(constructions.length, 2);
    for (const { name, observation } of constructions) {
      assert.equal(observation.error != null, false); assert.equal(observation.value.OriginalStreamId, 'native_controlled');
      assert.equal(observation.value.EnableStreamSharing, true); assert.equal(observation.value.ConsumerCount, 1);
      assert.deepEqual(observation.value.MediaSource, observation.value.OriginalMediaSource);
      assert.equal(observation.value.MediaSource.Protocol, name.startsWith('legacy') ? 'Udp' : 'Http');
    }
    const deviceSource = native.results.find((value: { name: string }) => value.name === 'hdtc-device-sources').observations.at(-1);
  assert.equal(deviceSource.error, undefined);
    assert.equal(deviceSource.value.MediaSource.Protocol, 'Http');
    assert.equal(deviceSource.value.MediaSource.Path, origin + '/live.ts?transcode=internet360');
    report.nativeConstruction = constructions;
    activeName = 'discovery'; step = 0; const before = opened.length; udp.setPhase('node');
    const found = wire(await controlled.tuner.discoverDevices(input.discoveryDurationMs, {})); await udp.settle(); udp.setPhase('after');
    report.udp.node = found; report.udp.nodeSockets = nodeDiscoverySockets; report.udp.nodeHttpRequests = opened.slice(before);
    assert.equal(nodeDiscoverySockets.length, 1); const nodeSocket = nodeDiscoverySockets[0];
    assert.equal(nodeSocket.bound?.address, '0.0.0.0'); assert.ok(nodeSocket.bound.port > 0);
    assert.notEqual(nodeSocket.bound.port, nativePort, 'Independent phases must not reuse the native socket port.');
    assert.equal(nodeSocket.closed, true); assert.deepEqual(nodeSocket.errors, []);
    const nodePackets = discoveryRequests(udp.receipts, 'node', nodeSocket.bound.port); report.udp.nodePacketCount = nodePackets.length;
    assert.equal(nodePackets.length, nativePackets.length, 'The same real broadcast topology must deliver the same request multiplicity to each phase.');
    assert.deepEqual(nodeSocket.messages.map((value) => value.bytesBase64).sort(), nodePackets.flatMap((receipt) => receipt.replies!.map((reply: { bytesBase64: unknown }) => reply.bytesBase64)).sort());
    assert.ok(nodeSocket.messages.every((value) => value.port === udp.port));
    assert.deepEqual(found.map((value: { Url: unknown }) => value.Url), nodePackets.flatMap((receipt) => ['http://' + receipt.address, 'http://' + receipt.address]));
    assert.equal(found.length, nodePackets.length * 2); assert.equal(opened.length - before, nodePackets.length * 2);
    assert.deepEqual(opened.slice(before).map(value => value.uri), found.map((value: { Url: unknown }) => value.Url + '/discover.json'));
    assert.deepEqual(found, native.discovery.devices);
    await controlled.host.close(); await controlled.storage.close(); report.cleanup.pluginAndStorageClosed = true;
    assert.equal(controlled.counters().admitted, controlled.counters().released);
    assert.ok(requests.every(value => value.method === 'GET'));
    // Capture both actual safe identities and finish every original consumer
    // and owner before reporting the first new cache-boundary difference.
    for (const comparison of cacheIdentityComparisons) assert.deepEqual(comparison.actualValues, comparison.expectedValues,
      comparison.name + ':' + comparison.index);
  } catch (cause) { failure = cause; }
  finally {
    try {
      await udp.close(); report.cleanup.udpFixtureClosed = udp.closed; report.cleanup.udpFixtureClosedAt = udp.closedAt; report.udp.fixtureErrors = udp.errors;
      assert.deepEqual(udp.errors, []); assert.ok(udp.receipts.every(value => ['native', 'node'].includes(value.phase)), 'A late discovery packet crossed its owned execution phase.');
    } catch (cause) { failure ??= cause; report.cleanup.udpFailure = { name: failureProperty(cause, 'name'), message: failureProperty(cause, 'message') }; }
    await fs.writeFile(path.join(root, 'comparison.json'), JSON.stringify({ ...report, passed: !failure, phaseAcceptance: false, releaseAcceptance: false,
      nativeRawCopyExecuted: false, publicPlaybackValidated: false, error: failureProperty(failure, 'stack') }, null, 2) + '\n');
  }
  if (failure) throw failure;
});
