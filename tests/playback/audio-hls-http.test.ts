import { fixtureValue } from '../helpers/required-fixture.ts';

import type { ObservationVariants } from '../helpers/observation-variants.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import { createPlaybackState } from './runtime-state.ts';
import { validationExecutable } from '../../tools/validation/paths.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, realpath, rename, stat, utimes, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { tableDefinition } from '../../src/database/model.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { IdentityAccessMap, StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { sourceUriPath } from '../../src/storage/uri.js';
import { ProbeReadBridge } from '../../src/storage/probe-bridge.js';
import { LocalAdapter } from '../../plugins/local/adapter.js';
import { HttpAdapter } from '../../plugins/http/adapter.js';
import { HlsService } from '../../src/playback/hls.js';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { createTestMediaEncoder } from '../helpers/media-encoder.ts';
import { extractionFixture } from './extraction-fixture.ts';
import reference from './fixtures/audio-hls-reference.json' with { type: 'json' };
import { playbackTransportSummary, projectHlsRequestIdentities, withStreamDiagnostics } from '../helpers/playback-transport-projection.ts';
import { startHttpSource } from '../storage/helpers/http-source.ts';



import library from '../library/fixtures/reference-media.json' with { type: 'json' };

const id = '88888888888888888888888888888888';
const headersOf = (response: Response) => ({ status: response.status, headers: Object.fromEntries(['content-type', 'content-length', 'accept-ranges', 'expires', 'cache-control', 'etag', 'last-modified'].map(key => [key, response.headers.get(key)] as const)) });
const projection = (probe: { streams: Array<Record<string, unknown>>; packets: Array<Record<string, unknown>> }) => ({ streams: probe.streams?.map((value) => Object.fromEntries(['codec_name', 'profile', 'width', 'height', 'pix_fmt', 'sample_rate', 'channels'].filter(key => value[key] != null).map(key => [key, value[key]] as const))),
  packets: probe.packets?.map((value) => Object.fromEntries(['stream_index', 'pts_time', 'dts_time', 'duration_time', 'size', 'data_hash', 'flags'].filter(key => value[key] != null).map(key => [key, value[key]] as const))) });

test('playback snapshot ranges stay on the original local descriptor across a replacement', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'mediamanager-audio-descriptor-'));
  const registry = new StorageRegistry(), vfs = new VirtualFileSystem(registry), bridge = new ProbeReadBridge(vfs);
  t.after(async () => { await bridge.close(); await registry.close(); await rm(root, { recursive: true, force: true }); });
  registry.registerType('local', options => LocalAdapter.open(options));
  await registry.createInstance('disk', 'local', { root }); vfs.mount({ path: '/', instanceId: 'disk', capabilities: {} });
  const current = path.join(root, 'track'), original = path.join(root, 'old');
  await writeFile(current, 'abcdef');
  const lease = await bridge.lease('/track', { snapshotDirectory: root });
  const ranges = (range: string) => fetch(lease.url, { headers: { Range: range } });
  assert.equal(await (await ranges('bytes=0-1')).text(), 'ab');
  await rename(current, original); await writeFile(current, '123456');
  assert.equal(await (await ranges('bytes=2-3')).text(), 'cd');
  await writeFile(original, 'fedcba'); await utimes(original, 1, 1);
  assert.equal((await ranges('bytes=4-5')).status, 412);
  await lease.release();
  assert.deepEqual((await readdir(root)).sort(), ['old', 'track']);
});

test('unversioned playback can read the start while a single upstream response is still arriving', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'mediamanager-audio-spool-'));
  const tail = Promise.withResolvers<void>(); let opens = 0, closes = 0;
  const bridge = new ProbeReadBridge({
    stat: async () => ({ kind: 'file', version: null }), capabilities: () => ({ reliableVersion: false }),
    async openRead() {
      opens++;
      return { stream: (async function* () {
        yield Buffer.from('abc'); await tail.promise; yield Buffer.from('def');
      })(), close() { closes++; } };
    },
  });
  t.after(async () => { tail.resolve(); await bridge.close(); await rm(root, { recursive: true, force: true }); });
  const lease = await bridge.lease('/track', { snapshotDirectory: root });
  const first = await fetch(lease.url, { headers: { Range: 'bytes=0-' }, signal: AbortSignal.timeout(10000) });
  const reader = first.body!.getReader();
  assert.equal(Buffer.from((await reader.read()).value!).toString(), 'abc');
  const prefix = await fetch(lease.url, { headers: { Range: 'bytes=1-2' }, signal: AbortSignal.timeout(10000) });
  assert.equal(prefix.status, 206); assert.equal(await prefix.text(), 'bc');
  tail.resolve();
  assert.equal(Buffer.from((await reader.read()).value!).toString(), 'def');
  assert.equal((await reader.read()).done, true);
  const range = await fetch(lease.url, { headers: { Range: 'bytes=2-4' } });
  assert.equal(range.status, 206); assert.equal(await range.text(), 'cde');
  assert.equal(opens, 1); assert.equal(closes, 1);
  await lease.release();
  assert.deepEqual(await readdir(root), []);
});

test('playback snapshot rejects an inconsistent upstream length before writing and reports the failure on release', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'mediamanager-audio-length-'));
  const closed = Promise.withResolvers<void>();
  let closes = 0;
  const bridge = new ProbeReadBridge({
    stat: async () => ({ kind: 'file', version: null }), capabilities: () => ({ reliableVersion: false }),
    async openRead() {
      return { contentLength: 2n, stream: (async function* () { yield Buffer.from('abc'); })(),
        close() { closes++; closed.resolve(); } };
    },
  });
  t.after(async () => { await bridge.close(); await rm(root, { recursive: true, force: true }); });

  const lease = await bridge.lease('/track', { snapshotDirectory: root });
  await closed.promise;
  const [spool] = await readdir(root);
  assert.equal((await stat(path.join(root, spool))).size, 0);
  await assert.rejects(lease.release(), { code: 'invalid-response', message: /Content-Length/u });
  assert.equal(closes, 1);
  assert.deepEqual(await readdir(root), []);
});

test('sequential audio fMP4 requests preserve copied packets and seek when the source supports it', { timeout: 60000 }, async t => {
  const temporaryRoot = await realpath(tmpdir()), root = await mkdtemp(path.join(temporaryRoot, 'mediamanager-audio-clips-'));
  const input = path.join(root, 'source.mka'), cache = path.join(root, 'cache');
  const registry = new StorageRegistry(), vfs = new VirtualFileSystem(registry);
  const configuration = defaultConfiguration('encoding'), processes: Array<string[]> = [], errors: Array<{ message: unknown }> = [];
  const mediaEncoder = await createTestMediaEncoder(t, { configuration });
  const hls = new HlsService({ vfs, mediaEncoder, getCacheDirectory: () => cache, getEncodingOptions: () => configuration,
    onProcess: ({ args }) => processes.push(args), onError: (error: { message: unknown; }) => errors.push(error) });
  const inputBytes = Buffer.from(reference.media, 'base64');
  let pending: Promise<void | Promise<void>>, origin: Awaited<ReturnType<typeof startHttpSource>>;
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://localhost');
    const [segment, backend] = url.pathname.slice(1).split('/'), index = Number(segment);
    const encodingSession = url.searchParams.get('encode');
    const inputPath = backend ? '/http' + sourceUriPath(`${origin.origin}/${backend}`) : '/source.mka';
    pending = hls.segment(reference.source, inputPath, { MediaType: 'Audio', AudioCodec: encodingSession ? 'aac' : 'copy',
      AllowAudioStreamCopy: !encodingSession, SegmentContainer: 'mp4',
      SegmentLength: 3, PlaySessionId: encodingSession ?? backend ?? 'audio-clips', DeviceId: 'audio-clips',
      CurrentRuntimeTicks: BigInt(Math.max(index, 0)) * 30000000n },
    index, request, response).catch(error => {
      errors.push(error);
      if (response.headersSent) response.destroy(error);
      else response.writeHead(error.status ?? 500).end();
    });
  });
  t.after(async () => {
    await hls.close(); server.closeAllConnections();
    if (server.listening) await new Promise<Error | undefined>(resolve => server.close(resolve));
    await registry.close();
    await origin?.close();
    assert.equal(path.dirname(root), temporaryRoot); await rm(root, { recursive: true });
  });
  await mkdir(cache); await writeFile(input, inputBytes);
  registry.registerType('local', options => LocalAdapter.open(options));
  await registry.createInstance('audio', 'local', { root });
  vfs.mount({ path: '/', instanceId: 'audio', capabilities: {} });
  origin = await startHttpSource({ bytes: inputBytes });
  registry.registerType('http', options => new HttpAdapter(options));
  await registry.createInstance('audio-http', 'http', { allowedPrivateHosts: [new URL(origin.origin).hostname] });
  vfs.mount({ path: '/http', instanceId: 'audio-http', capabilities: {} });
  assert.equal(vfs.capabilities('/source.mka').reliableVersion, false);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');

  const request = async (index: number, backend?: string | boolean | null, encodingSession?: string) => {
    const resource = backend ? `${index}/${backend}` : index;
    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/${resource}${encodingSession ? '?encode=' + encodingSession : ''}`);
    const bytes = Buffer.from(await response.arrayBuffer()); await pending;
    assert.equal(response.status, 200, errors.map(error => error.message).join('\n'));
    return bytes;
  };
  const probe = (filename: string) => {
    const result = spawnSync(validationExecutable('ffprobe'), ['-v', 'error', '-select_streams', 'a:0', '-show_packets',
      '-show_entries', 'packet=pts_time,duration_time,data_hash', '-show_data_hash', 'sha256', '-of', 'json', filename],
    { windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).packets;
  };
  const source = probe(input), init = await request(-1);
  const readSegment = async (index: number, suffix = '') => {
    const filename = path.join(root, `check-${index}${suffix}.mp4`);
    await writeFile(filename, Buffer.concat([init, await request(index)]));
    return probe(filename);
  };
  const data = (packets: Array<{ data_hash: unknown }>) => packets.map((packet) => packet.data_hash);
  let before: ReturnType<typeof data> | undefined;
  for (const index of [0, 1, 2, 8]) {
    const packets = await readSegment(index), start = index * 3, args = processes.at(-1);
    assert.deepEqual(data(packets), data(source.filter((packet: { pts_time: unknown }) => Number(packet.pts_time) >= start && Number(packet.pts_time) < start + 3)));
    assert.ok(Math.abs(Number(packets[0].pts_time) - Number(source.find((packet: { pts_time: unknown }) => Number(packet.pts_time) >= start).pts_time)) < 0.001);
    if (index > 0) {
      assert.equal(args![args!.indexOf('-start_number') + 1], String(index));
      assert.notEqual(args!.indexOf('-ss'), -1);
      assert.ok(args!.indexOf('-ss') < args!.indexOf('-i'));
    }
    if (index === 1) before = data(packets);
  }

  const changed = spawnSync(validationExecutable('ffmpeg'), ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'sine=frequency=1700:sample_rate=44100', '-t', '8', '-ac', '2', '-c:a', 'aac', '-output_ts_offset', '7', '-y', input],
  { windowsHide: true, encoding: 'utf8' });
  assert.equal(changed.status, 0, changed.stderr);
  const rebased = await readSegment(1, '-replacement');
  assert.notDeepEqual(data(rebased), before);
  assert.ok(Number(probe(input)[0].pts_time) >= 6, 'The replacement has a nonzero media origin.');
  assert.ok(Number(rebased[0].pts_time) >= 3 && Number(rebased[0].pts_time) < 3.03);
  assert.equal(processes.length, 6);

  const expected = source.filter((packet: { pts_time: unknown }) => Number(packet.pts_time) >= 24 && Number(packet.pts_time) < 27);
  for (const [backend, seekable] of [['bytes', true], ['ignore-range', false]] satisfies [unknown, unknown][]) {
    const fragment = await request(8, backend), args = processes.at(-1);
    const initialization = await request(-1, backend);
    const filename = path.join(root, `${backend}.mp4`);
    await writeFile(filename, Buffer.concat([initialization, fragment]));
    const packets = probe(filename);
    assert.deepEqual(data(packets), data(expected));
    assert.ok(Math.abs(Number(packets[0].pts_time) - Number(expected[0].pts_time)) < 0.001);
    assert.equal(args![args!.indexOf('-start_number') + 1], seekable ? '8' : '0');
    assert.equal(args!.includes('-ss'), seekable);
    assert.ok(origin.events.some(entry => (entry as Record<string, unknown>).target === '/' + backend && (fixtureValue(entry, "headers") as Record<string, unknown>).range === 'bytes=1-'));
  }
  const priorProcesses = processes.length;
  await request(-1, null, 'encoding-one');
  await request(0, null, 'encoding-one');
  const firstFragment = await request(1, null, 'encoding-one');
  assert.equal(processes.length, priorProcesses + 1);
  await writeFile(input, inputBytes);
  assert.deepEqual(await request(1, null, 'encoding-one'), firstFragment);
  assert.notDeepEqual(await request(1, null, 'encoding-two'), firstFragment);
  assert.equal(processes.length, priorProcesses + 2);
  assert.deepEqual(errors, []);
});

async function seed(database: PostgresDatabase) {
  for (const [table, rows] of Object.entries(reference.tables)) {
    const columns = tableDefinition(table).columns, pending = [...rows], inserted = new Set();
    while (pending.length) {
      const index = table === 'BaseItems' ? pending.findIndex(row => [(row as ObservationVariants<typeof row>).ParentId, (row as ObservationVariants<typeof row>).OwnerId].every(value => !value || inserted.has(value))) : 0;
      assert.notEqual(index, -1);
      const [row] = pending.splice(index, 1);
      await database.insert(table, Object.fromEntries(Object.entries(row).map(([name, value]) => [name, value != null && typeof value === 'string' && columns.find(column => column.name === name)?.type === 'INTEGER' ? BigInt(value) : value] as const)));
      inserted.add((row as ObservationVariants<typeof row>).Id);
    }
  }
}

test('native audio HLS manifests, copy packets, seek and task lifecycle on PostgreSQL', { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, async () => {
  const schema = `hls_http_${randomBytes(8).toString('hex')}`;
  const fixture = await extractionFixture({ '/source.mka': Buffer.from(reference.media, 'base64') });
  fixture.identityMap = new IdentityAccessMap(); fixture.identityMap.bind(id, '/source.mka');
  const directory = await mkdtemp(path.join(tmpdir(), 'mediamanager-hls-test-')), processes: Array<string[]> = [], errors: Array<{ message: unknown; code: unknown; details: unknown }> = [] as { message: unknown; code: unknown; details: unknown; }[];
  const state = await createPlaybackState({ TranscodingTempPath: directory });
  let database: Awaited<ReturnType<typeof PostgresDatabase.open>>, runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  try {
    database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
    await seed(database);
    runtime = await createTestRuntime({ database, configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true }, serverId: library.serverId, programDataPath: state.root,
      vfs: fixture.vfs, identityMap: fixture.identityMap, hlsOptions: { onProcess: entry => processes.push(entry.args) }, onError: error => errors.push({ message: failureProperty(error, 'message'), code: failureProperty(error, 'code'), details: failureProperty(error, 'details') }) });
    const user = await runtime.users.createUser({ Name: 'HlsReader', Password: 'isolated-hls-password' });
    const policy = { ...library.user.Policy, EnableAudioPlaybackTranscoding: true, EnableVideoPlaybackTranscoding: false, EnablePlaybackRemuxing: true };
    await runtime.users.updatePolicy(user.Id, policy);

    const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
    const login = await fetch(origin + '/Users/AuthenticateByName', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="HLS Fixture", Device="Isolated", DeviceId="hls-fixture", Version="1"' }, body: JSON.stringify({ Username: 'HlsReader', Pw: 'isolated-hls-password' }) });
    assert.equal(login.status, 200); const token = (await login.json()).AccessToken;
    const headers = { Authorization: `MediaBrowser Token="${token}"`, 'Content-Type': 'application/json' };
    const info = async (entry: { profile: unknown; options: unknown }) => { const response = await fetch(origin + `/Items/${id}/PlaybackInfo`, { method: 'POST', headers, body: JSON.stringify({ DeviceProfile: entry.profile, MediaSourceId: id, ...(entry.options as object) }) }); return { status: response.status, body: await response.json() }; };
    let lastSegment: URL | undefined, lastBytes: ReturnType<typeof Buffer.from>;
    for (const expected of reference.records) {
      const entry = reference.profiles.find(value => value.name === expected.name), actualInfo = await info(entry!);
      const expectedInfo = { ...expected.info, body: withStreamDiagnostics(expected.info.body, () => ['ContainerNotSupported', 'AudioCodecNotSupported']) };
      assert.deepEqual({ ...actualInfo, body: playbackTransportSummary(actualInfo.body, token) }, expectedInfo, expected.name + ' PlaybackInfo');
      const masterUrl = new URL(actualInfo.body.MediaSources[0].TranscodingUrl, origin), playSessionId = actualInfo.body.PlaySessionId;
      // The recorded manifests and packet hashes were captured with this
      // explicit copy request.
      masterUrl.searchParams.set('AudioCodec', 'copy');
      masterUrl.searchParams.set('StartTimeTicks', '120000000');
      const master = await fetch(masterUrl, { headers }), masterText = await master.text();
      assert.deepEqual({ ...headersOf(master), text: projectHlsRequestIdentities(masterText, { token, playSessionId }) }, expected.master, expected.name + ' master');
      assert.deepEqual(headersOf(await fetch(masterUrl, { headers, method: 'HEAD' })), expected.head);
      const variant = masterText.split(/\r?\n/).find(line => line && !line.startsWith('#')), mainUrl = new URL(variant!, masterUrl);
      const main = await fetch(mainUrl, { headers }), mainText = await main.text();
      assert.deepEqual({ ...headersOf(main), text: projectHlsRequestIdentities(mainText, { token, playSessionId }) }, expected.main, expected.name + ' main');
      assert.equal(runtime.hls!.hasJob(playSessionId), false, 'Manifests must not start a process.');
      let init = Buffer.alloc(0);
      for (const segment of expected.segments) {
        const url = new URL(segment.url.replaceAll('<token>', token).replaceAll('<session>', playSessionId), mainUrl);
        const response = await fetch(url, { headers }), bytes = Buffer.from(await response.arrayBuffer()), actualHeaders = headersOf(response);
        assert.equal(response.status, segment.status, `${expected.name} ${url.pathname}: ${JSON.stringify(errors)}`);
        assert.ok(Number.isFinite(Date.parse(actualHeaders.headers['last-modified']!))); actualHeaders.headers['last-modified'] = '<date>';
        assert.deepEqual(actualHeaders, { status: segment.status, headers: segment.headers }, expected.name + ' ' + url.pathname);
        assert.equal(bytes.length, segment.size);
        if (url.pathname.endsWith('/-1.mp4')) { init = bytes; continue; }
        const file = path.join(directory, expected.name + '-' + path.basename(url.pathname)); await writeFile(file, Buffer.concat([init, bytes]));
        const probe = spawnSync(validationExecutable('ffprobe'), ['-v', 'error', '-show_streams', '-show_packets', '-show_data_hash', 'sha256', '-of', 'json', file], { windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
        assert.equal(probe.status, 0, probe.stderr); const result = JSON.parse(probe.stdout);
        assert.equal(result.packets.length, segment.packetCount, expected.name + ' packet count');
        assert.equal(createHash('sha256').update(JSON.stringify(projection(result))).digest('hex'), segment.packetHash, expected.name + ' packet hash');
        lastSegment = url; lastBytes = bytes;
      }
      assert.equal(runtime.hls!.hasJob(playSessionId), true);
      assert.equal((await fetch(origin + `/Sessions/Playing/Ping?playSessionId=${playSessionId}`, { method: 'POST', headers })).status, expected.ping);
      const range = await fetch(lastSegment!, { headers: { ...headers, Range: 'bytes=10-99' } });
      assert.equal(range.status, 206); assert.deepEqual(Buffer.from(await range.arrayBuffer()), lastBytes!.subarray(10, 100));
      assert.equal((await fetch(origin + `/Videos/ActiveEncodings?deviceId=hls-fixture&playSessionId=${playSessionId}`, { method: 'DELETE', headers })).status, expected.stop);
      assert.equal(runtime.hls!.hasJob(playSessionId), false);
    }
    for (const args of processes) { assert.equal(args[args.indexOf('-codec:a:0') + 1], 'copy'); assert.ok(args.includes('-vn')); assert.ok(!args.includes('-vf') && !args.includes('-af')); }
    const low = structuredClone(reference.profiles[0]); low.profile.MusicStreamingTranscodingBitrate = 128000;
    for (const [entry, codec] of [[reference.profiles.find(value => value.name === 'no-audio-copy'), 'aac'],
      [reference.profiles.find(value => value.name === 'wrong-codec'), 'ac3'], [low, 'aac']] satisfies [unknown, unknown][]) {
      const infoResult = (await info(entry!)).body;
      const [source] = infoResult.MediaSources;
      assert.equal(source.SupportsTranscoding, true);
      const masterUrl = new URL(source.TranscodingUrl, origin);
      const variantResponse = await fetch(masterUrl, { headers });
      assert.equal(variantResponse.status, 200);
      const variantUrl = new URL((await variantResponse.text()).split(/\r?\n/u).find(line => line && !line.startsWith('#'))!, masterUrl);
      assert.equal(variantUrl.searchParams.get('AudioCodec'), codec);
      const playlist = await fetch(variantUrl, { headers });
      assert.equal(playlist.status, 200);
      const segmentUrl = new URL((await playlist.text()).split(/\r?\n/u).find(line => line && !line.startsWith('#'))!, variantUrl);
      const segment = await fetch(segmentUrl, { headers });
      assert.equal(segment.status, 200);
      const file = path.join(directory, entry!.name + '-encoded.ts');
      await writeFile(file, Buffer.from(await segment.arrayBuffer()));
      const probe = spawnSync(validationExecutable('ffprobe'), ['-v', 'error', '-show_streams', '-of', 'json', file], { windowsHide: true, encoding: 'utf8' });
      assert.equal(probe.status, 0, probe.stderr);
      assert.equal(JSON.parse(probe.stdout).streams[0].codec_name, codec);
      assert.notEqual(processes.at(-1)![processes.at(-1)!.indexOf('-codec:a:0') + 1], 'copy');
      assert.equal(runtime.hls!.getTranscodingInfo('hls-fixture')!.IsAudioDirect, false);
      assert.equal((await fetch(origin + '/Videos/ActiveEncodings?' + new URLSearchParams({ deviceId: 'hls-fixture',
        playSessionId: infoResult.PlaySessionId }), { method: 'DELETE', headers })).status, 204);
    }
    const universal = new URL('/Audio/' + id + '/universal', origin);
    universal.search = new URLSearchParams({ Container: 'mkv|ac3', TranscodingContainer: 'ts', TranscodingProtocol: 'hls',
      AudioCodec: 'ac3', DeviceId: 'hls-fixture', playSessionId: '1718099812551', StartTimeTicks: '100000000' }).toString();
    const next = async (address: URL) => {
      const playlist = await fetch(address, { headers });
      assert.equal(playlist.status, 200);
      const uri = (await playlist.text()).split(/\r?\n/u).find(line => line && !line.startsWith('#'));
      assert.ok(uri);
      return new URL(uri, address);
    };
    const variant = await next(universal);
    assert.equal(variant.searchParams.get('PlaySessionId'), '1718099812551');
    assert.equal(variant.searchParams.get('AudioCodec'), 'ac3');
    assert.equal(variant.searchParams.get('TranscodeReasons'), 'AudioCodecNotSupported');
    const segment = await next(variant);
    assert.equal(segment.searchParams.get('PlaySessionId'), '1718099812551');
    assert.equal(segment.searchParams.get('TranscodeReasons'), 'AudioCodecNotSupported');
    assert.equal(segment.searchParams.has('StartTimeTicks'), false);
    const media = await fetch(segment, { headers });
    assert.equal(media.status, 200);
    assert.ok((await media.arrayBuffer()).byteLength);
    assert.equal(runtime.hls!.hasJob('1718099812551'), true);
    assert.deepEqual(runtime.hls!.getTranscodingInfo('hls-fixture')?.TranscodeReasons, ['AudioCodecNotSupported']);
    const session = variant.searchParams.get('PlaySessionId');
    assert.ok(session);
    assert.equal((await fetch(origin + '/Videos/ActiveEncodings?' + new URLSearchParams({ deviceId: 'hls-fixture',
      playSessionId: session }), { method: 'DELETE', headers })).status, 204);
    assert.equal(runtime.hls!.hasJob('1718099812551'), false);
    const progressive = new URL(universal);
    progressive.searchParams.set('playSessionId', '1718099812552');
    progressive.searchParams.set('TranscodingProtocol', 'http');
    progressive.searchParams.set('TranscodingContainer', 'wav');
    progressive.searchParams.set('AudioCodec', 'pcm_s16le');
    const wave = await fetch(progressive, { headers });
    assert.equal(wave.status, 200);
    assert.equal(Buffer.from(await wave.arrayBuffer()).subarray(0, 4).toString(), 'RIFF');
    assert.equal(runtime.hls!.hasJob('1718099812552'), true);
    assert.deepEqual(runtime.hls!.getTranscodingInfo('hls-fixture')?.TranscodeReasons, ['AudioCodecNotSupported']);
    assert.equal((await fetch(origin + '/Videos/ActiveEncodings?deviceId=hls-fixture&playSessionId=1718099812552',
      { method: 'DELETE', headers })).status, 204);
    assert.equal(runtime.hls!.hasJob('1718099812552'), false);
    assert.equal((await fetch(origin + '/Audio/' + id + '/master.m3u8', { headers })).status, 400);
  } finally {
    await runtime?.close(); await fixture.close(); await state.close();
    const cleanup = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema });
    try { await cleanup.client.query(`DROP SCHEMA IF EXISTS "${schema}", "${schema}__mm" CASCADE`); } finally { await cleanup.close(); }
    assert.equal(path.dirname(directory), tmpdir()); await rm(directory, { recursive: true, force: true });
  }
});
