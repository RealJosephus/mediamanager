import { fixtureValue } from '../helpers/required-fixture.ts';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { PlaybackStream } from '../../src/media-execution/streaming.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HlsService, hlsPlan, hlsArguments, masterPlaylist } from '../../src/playback/hls.js';
import { remuxArguments, remuxPlan } from '../../src/playback/remux.js';
import { TranscodeJobs, transcodingInfo } from '../../src/playback/transcode-jobs.js';
import { StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { LocalAdapter } from '../../plugins/local/adapter.js';
import { negotiateSource } from '../../src/playback/profile.js';
import { createTestPlaybackService } from '../helpers/playback-service.ts';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { createTestMediaEncoder } from '../helpers/media-encoder.ts';
import { extractionFixture } from './extraction-fixture.ts';
import reference from './fixtures/hls-reference.json' with { type: 'json' };
import oracle from './fixtures/hls-oracle.json' with { type: 'json' };

async function eventually<Result>(condition: () => Result) { for (let index = 0; index < 300; index++) { if (await condition()) return; await delay(10); } assert.fail('The asynchronous operation did not finish.'); }

test('diagnostics parse signed Int32 flags or case-sensitive reason lists and merge audio copy failures', () => {
  const describe = (TranscodeReasons?: string | null, refused = false) => transcodingInfo(
    { videoOutput: { encoder: 'copy' }, audioOutput: { copyRefusedByCodec: refused } }, { TranscodeReasons }).TranscodeReasons;
  assert.deepEqual(describe(' VideoRotationNotSupported,\u0085ContainerNotSupported, ContainerNotSupported  ', true),
    ['ContainerNotSupported', 'AudioCodecNotSupported', 'VideoRotationNotSupported']);
  assert.deepEqual(describe('  +0005\t', true), ['ContainerNotSupported', 'AudioCodecNotSupported']);
  assert.deepEqual(describe(String((1 << 29) | (1 << 26) | (1 << 8))), ['VideoResolutionNotSupported', 'StreamCountExceedsLimit']);
  assert.deepEqual(describe('-2147483647'), ['ContainerNotSupported']);
  assert.equal(describe('-1').length, 28);
  for (const invalid of [null, undefined, '', '0', '2147483649', '-2147483649', '0x3', '1,4', 'audiocodecnotsupported',
    'VideoLevelNotSupported,', 'Unknown,ContainerNotSupported', 'ContainerNotSupported,constructor', '__proto__']) {
    assert.deepEqual(describe(invalid), [], String(invalid));
    assert.deepEqual(describe(invalid, true), ['AudioCodecNotSupported'], String(invalid));
  }
});

test('playback activity, diagnostics, keepalive and stop stay with the viewer on a shared device', async () => {
  const jobs = new TranscodeJobs(), calls: string[] = [];
  const start = (owner: string, label: string) => {
    const job = { active: true, options: { DeviceId: 'TV', PlaySessionId: 'Show', PlaybackUserId: owner } };
    jobs.register(job, {
      describe: () => transcodingInfo({ container: label }, {}),
      ping: paused => calls.push(label + ' ' + paused),
      stop: () => { calls.push(label + ' stopped'); jobs.unregister(job); },
    });
    jobs.activate(job);
  };
  start('11000000-0000-0000-0000-0000000000ab', 'first');
  start('22000000-0000-0000-0000-0000000000ab', 'second');
  const first = { userId: '110000000000000000000000000000AB' }, second = { userId: '220000000000000000000000000000AB' };
  assert.equal(jobs.getTranscodingInfo('tv', first)?.Container, 'first');
  assert.equal(jobs.getTranscodingInfo('tv', second)?.Container, 'second');
  assert.equal(jobs.getTranscodingInfo('tv', { userId: 'missing' }), undefined);
  jobs.ping('SHOW', true, first);
  jobs.ping('show', false, second);
  jobs.ping('show', true, { userId: null });
  assert.deepEqual(calls, ['first true', 'second false']);
  await jobs.stop('other-device', 'show', first);
  assert.equal(jobs.hasJob('show', first), false);
  assert.equal(jobs.hasJob('show', second), true);
  await assert.rejects(jobs.stop('tv', undefined, first), { status: 403 });
  await jobs.stop('tv', undefined, { ...first, isAdmin: true });
  assert.deepEqual(calls, ['first true', 'second false', 'first stopped', 'second stopped']);
});

test('diagnostics match the reported playback and device before selecting the newest active encoder', () => {
  const jobs = new TranscodeJobs();
  const start = (device: string, id: string, user: string, label: string) => {
    const job = { active: true, controller: new AbortController(),
      options: { DeviceId: device, PlaySessionId: id, PlaybackUserId: user } };
    jobs.register(job, { describe: () => transcodingInfo({ container: label }, {}), stop() {} });
    jobs.activate(job);
    return job;
  };
  const owner = { userId: 'viewer' };
  const show = start('TV', 'show', 'viewer', 'original');
  const switched = start('tv', 'SHOW', 'viewer', 'replacement');
  start('TV', 'next', 'viewer', 'preload');
  start('tablet', 'show', 'viewer', 'another device');
  start('TV', 'show', 'guest', 'another viewer');
  assert.equal(jobs.getTranscodingInfo('tv', owner)?.Container, 'preload');
  assert.equal(jobs.getTranscodingInfo('tv', owner, 'Show')?.Container, 'replacement');
  switched.controller.abort();
  assert.equal(jobs.getTranscodingInfo('tv', owner, 'show')?.Container, 'original');
  show.active = false;
  assert.equal(jobs.getTranscodingInfo('tv', owner, 'show'), undefined);
  assert.equal(jobs.getTranscodingInfo('tablet', owner, 'show')?.Container, 'another device');
});

test('HLS preserves audio from the copied video keyframe on mixed seeks except for WTV inputs', () => {
  const source = { ...reference.source, RunTimeTicks: 450000000 };
  const options = { VideoCodec: 'h264', AudioCodec: 'aac', AllowAudioStreamCopy: false };
  const url = 'http://127.0.0.1:1/' + 'a'.repeat(64);
  const audioUrl = 'http://127.0.0.1:1/' + 'b'.repeat(64);
  const command = (plan: ReturnType<typeof hlsPlan>, start = 312810000n) => hlsArguments(url, plan, tmpdir(), 5, start,
    { threads: 0, version: '8.0', maxMuxingQueueSize: 2048 }, undefined, undefined, audioUrl);
  for (const SegmentContainer of ['mp4', 'ts']) {
    const mixed = hlsPlan(source, { ...options, SegmentContainer });
    assert.deepEqual([mixed.videoOutput?.encoder, mixed.audioOutput?.encoder], ['copy', 'aac']);
    const args = command(mixed), seek = args.indexOf('-ss');
    assert.deepEqual(args.slice(seek, seek + 3), ['-ss', '00:00:31.781', '-noaccurate_seek']);
    assert.ok(seek < args.indexOf('-i'));
    assert.ok(!command(mixed, 0n).includes('-noaccurate_seek'));
  }
  const sidecar = hlsPlan({ ...source, MediaStreams: source.MediaStreams.map(stream => stream.Index === 1
    ? { ...stream, IsExternal: true, Path: 'Z:\\Media\\film.fr.mka' } : stream) },
  { ...options, AudioStreamIndex: 1 }, { canOpenSidecar: true });
  const args = command(sidecar);
  assert.deepEqual(args.filter(arg => arg === '-noaccurate_seek'), ['-noaccurate_seek', '-noaccurate_seek']);
  assert.deepEqual(args.slice(args.indexOf(audioUrl) - 4, args.indexOf(audioUrl)), ['-ss', '00:00:31.781', '-noaccurate_seek', '-i']);
  for (const plan of [
    hlsPlan(source, { ...options, AllowAudioStreamCopy: true }),
    hlsPlan(source, { ...options, AllowVideoStreamCopy: false }),
    hlsPlan({ ...source, Container: 'WtV' }, options),
    hlsPlan({ ...source, MediaStreams: source.MediaStreams.filter(stream => stream.Type !== 'Audio') }, options),
  ]) assert.ok(!command(plan).includes('-noaccurate_seek'));
  const progressive = remuxPlan(source, { ...options, Container: 'mp4', StartTimeTicks: 312810000 });
  assert.ok(!remuxArguments(url, progressive, 0, '8.0').includes('-noaccurate_seek'));
});

test('HLS drops copied packets before the transcoded video seek without replacing ADTS conversion', () => {
  const source = { ...reference.source, RunTimeTicks: 1200000000 };
  const options = { VideoCodec: 'h264', AudioCodec: 'aac', AllowVideoStreamCopy: false, AllowAudioStreamCopy: true };
  const command = (plan: ReturnType<typeof hlsPlan>, start = 630630000n, version = '5.0') =>
    hlsArguments('http://127.0.0.1:1/' + 'a'.repeat(64), plan, tmpdir(), 5, start,
      { threads: 0, version, maxMuxingQueueSize: 2048 });
  const filters = (args: string[]) => args.flatMap((arg, i) => arg === '-bsf:a' ? [args[i + 1]] : []);
  const drop = (time: string) => `noise=drop='lt(pts*tb\\,${time})'`;
  const mixed = hlsPlan(source, options);
  assert.deepEqual([mixed.videoOutput?.encoder, mixed.audioOutput?.encoder], ['libx264', 'copy']);
  assert.deepEqual(filters(command(mixed)), [drop('63.063')]);
  assert.deepEqual(filters(command(mixed, 10625000n)), [drop('1.062')]);
  assert.deepEqual(filters(command(mixed, 11875000n)), [drop('1.188')]);
  const end = command(mixed, 1180000000n);
  assert.equal(end[end.indexOf('-ss') + 1], '00:01:55.000');
  assert.deepEqual(filters(end), [drop('118.000')]);
  const adts = hlsPlan({ ...source, Container: 'ts' }, { ...options, SegmentContainer: 'mp4' });
  assert.deepEqual(filters(command(adts)), [drop('63.063') + ',aac_adtstoasc']);
  assert.deepEqual(filters(command(adts, 630630000n, '4.4.4')), ['aac_adtstoasc']);
  assert.deepEqual(filters(command(adts, 0n)), ['aac_adtstoasc']);
  for (const plan of [
    hlsPlan(source, { ...options, AllowVideoStreamCopy: true }),
    hlsPlan(source, { ...options, AllowAudioStreamCopy: false }),
    hlsPlan({ ...source, Container: 'WtV' }, options),
    hlsPlan(source, { MediaType: 'Audio', AudioCodec: 'copy', SegmentContainer: 'mp4' }),
  ]) assert.deepEqual(filters(command(plan)), []);
});

test('only copied ADTS audio needs conversion for fragmented MP4 HLS', () => {
  const command = (container: string, segment = 'mp4', copy = true) => {
    const live = container === 'hls';
    const plan = hlsPlan({ ...reference.source, Container: container,
      ...(live && { Protocol: 'Http', Path: 'https://tuner.example/live.m3u8', LiveStreamId: 'live', IsInfiniteStream: true }) }, {
      SegmentContainer: segment, AudioCodec: 'aac', AllowAudioStreamCopy: copy, LiveInput: live,
    });
    const args = hlsArguments('http://127.0.0.1:1/' + 'a'.repeat(64), plan, tmpdir(), 0, 0n,
      { threads: 0, version: '8.0', maxMuxingQueueSize: 2048 }, undefined, live ? 'b'.repeat(32) : undefined);
    assert.equal(args[args.indexOf('-codec:a:0') + 1], copy ? 'copy' : 'aac');
    return args;
  };
  for (const container of ['ts', 'MPEGTS', 'aac', 'hls', 'm3u8']) {
    const args = command(container);
    assert.equal(args[args.indexOf('-bsf:a') + 1], 'aac_adtstoasc');
  }
  for (const args of [command('mkv'), command('mp4'), command('ts', 'ts'), command('ts', 'mp4', false)]) {
    assert.ok(!args.includes('aac_adtstoasc'));
  }
});

test('native HLS StreamBuilder URLs and per-track copy eligibility', () => {
  for (const entry of reference.profiles) {
    const source = structuredClone(entry.source);
    negotiateSource(source, { Id: source.Id, MediaType: 'Video' }, entry.profile, { ...entry.options, CanHls: (source, options) => { try { hlsPlan(source, options); return true; } catch { return false; } }, DeviceId: 'remux-fixture', PlaySessionId: 'fixture-session', AccessToken: 'fixture-token' });
    const native = oracle.find(value => value.name === entry.name);
    assert.equal(fixtureValue(source, "TranscodingUrl"), native!.url + (entry.options?.AllowVideoStreamCopy === false ? '&allowVideoStreamCopy=false' : ''), entry.name);
  }
  for (const options of [{ SegmentContainer: 'webm' }, { AllowVideoStreamCopy: false }, { SubtitleStreamIndex: 0, SubtitleMethod: 'Encode' }]) assert.throws(() => hlsPlan(reference.source, options));
  assert.equal(hlsPlan(reference.source, { VideoCodec: 'hevc' }).videoOutput!.encoder, 'libx265');
  assert.equal(hlsPlan(reference.source, { AudioChannels: 1 }).audioOutput!.encoder, 'aac');
  assert.equal(hlsPlan(reference.source, { AudioSampleRate: 48000 }).audioOutput!.encoder, 'copy');
  const execution = { threads: 0, version: '8.0', maxMuxingQueueSize: 2048 };
  const plan = hlsPlan(reference.source, { SegmentContainer: 'mp4' }), args = hlsArguments('http://127.0.0.1:1/' + 'a'.repeat(64), plan, tmpdir(), 5, 300000000n, execution);
  assert.equal(args[args.indexOf('-ss') + 1], '00:00:25.021');
  assert.equal(args[args.indexOf('-codec:v:0') + 1], 'copy'); assert.equal(args[args.indexOf('-codec:a:0') + 1], 'copy');
  assert.throws(() => hlsArguments('file:///media.mkv', plan, tmpdir(), 0, 0n, execution));
});

test('an external SAMI stream negotiates a separate WebVTT HLS rendition', () => {
  const source = structuredClone(reference.source);
  const initialStream = { Type: 'Subtitle', Index: 3, Codec: 'sami', Path: 'Z:\\Hls\\source.ko.smi', Language: 'kor',
    IsExternal: true, IsTextSubtitleStream: true, SupportsExternalStream: true };
  const stream: typeof initialStream & { DeliveryMethod?: string } = initialStream;
  const streams: PlaybackStream[] = source.MediaStreams;
  streams.push(stream);
  const profile = { ...structuredClone(reference.profiles[0].profile), SubtitleProfiles: [{ Format: 'vtt', Method: 'Hls' }] };
  const playback = createTestPlaybackService();
  const deliverable = (value: PlaybackStream) => playback.canDeliverHlsSubtitle(source, value);
  negotiateSource(source, { Id: source.Id, MediaType: 'Video' }, profile, { SubtitleStreamIndex: stream.Index,
    CanHls: (value, options) => { try { hlsPlan(value, { ...options, CanDeliverHlsSubtitle: deliverable }); return true; } catch { return false; } } });
  assert.equal(source.SupportsTranscoding, true);
  assert.equal(stream.DeliveryMethod, 'Hls');
  const options = { SegmentContainer: 'ts', SubtitleStreamIndex: stream.Index, SubtitleMethod: 'Hls', CanDeliverHlsSubtitle: deliverable };
  assert.ok(hlsPlan(source, options).streams.every(value => value.type !== 'Subtitle'), 'SAMI remains a separate text rendition.');
  assert.match(masterPlaylist(source, options), /#EXT-X-MEDIA:TYPE=SUBTITLES[^\r\n]+Subtitles\/3\/subtitles\.m3u8/u);
  stream.Path = 'Z:\\Hls\\source.ko.sami';
  assert.throws(() => hlsPlan(source, options), { code: 'not-supported' }, 'The unimplemented .sami fallback is not advertised by its codec alone.');
});

test('real HLS network input sharing, version isolation, concurrency, cancellation and shutdown', async t => {
  const encoding = defaultConfiguration('encoding'), mediaEncoder = await createTestMediaEncoder(t, { configuration: encoding });
  const bytes = Buffer.from(reference.media, 'base64'), fixture = await extractionFixture({ '/source.mkv': bytes }, { delayMs: 300 });
  const directory = await mkdtemp(path.join(tmpdir(), 'mediamanager-hls-lifecycle-')), processes: Array<string[]> = [], exited = new Set<undefined | number>();
  const hls = new HlsService({ vfs: fixture.vfs, mediaEncoder, getCacheDirectory: async () => directory, getEncodingOptions: () => encoding, maxConcurrentJobs: 1, idleTimeoutMs: 5000,
    onProcess: ({ args }) => processes.push(args), onProgress: ({ phase, sequence }) => { if (phase === 'exit') exited.add(sequence); } });
  const server = http.createServer(async (request, response) => {
    const params = new URL(request.url!, 'http://localhost').searchParams, controller = new AbortController(), abort = () => { if (!response.writableFinished) controller.abort(); };
    request.once('aborted', abort); response.once('close', abort);
    try { await hls.segment(reference.source, '/source.mkv', { SegmentContainer: 'ts', SegmentLength: Number(params.get('length') ?? 6), DeviceId: params.get('device') ?? 'device', PlaySessionId: params.get('session') ?? 'session', PlaybackUserId: params.get('viewer'), CurrentRuntimeTicks: BigInt(params.get('runtime') ?? 0) }, 0, request, response, { signal: controller.signal }); }
    catch (error) { if (!response.headersSent && !controller.signal.aborted) { response.statusCode = failureProperty(error, 'code') === 'busy' ? 429 : 503; response.end(); } else response.destroy(); }
    finally { request.removeListener('aborted', abort); response.removeListener('close', abort); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); const origin = `http://127.0.0.1:${listeningPort(server)}`;
  const gets = () => fixture.requests.filter(request => request.method === 'GET').length;
  try {
    const abort = new AbortController(), first = fetch(origin, { signal: abort.signal }).catch(() => undefined);
    await eventually(() => gets() > 0);
    const shared = fetch(origin).then(async response => ({ status: response.status, bytes: Buffer.from(await response.arrayBuffer()) }));
    await delay(20); abort.abort(); await first;
    const sharedResult = await shared; assert.equal(sharedResult.status, 200); assert.equal(sharedResult.bytes.length, 359644); assert.equal(processes.length, 1);
    // A returned segment can precede process exit. Check retention only after completion,
    // then cross the short idle window used by the active-process cancellation controls.
    await eventually(() => exited.has(1));
    (hls as WritableTestDouble<typeof hls>).idleTimeoutMs = 80; hls.ping('SESSION', false);
    await delay(120); assert.equal(hls.hasJob('SESSION'), true, 'Native completed jobs retain their cache until stopped.');
    const cached = await fetch(origin); assert.equal(cached.status, 200); await cached.arrayBuffer(); assert.equal(processes.length, 1);
    const currentDirectories = await readdir(directory);
    const restarted = new HlsService({ vfs: fixture.vfs, mediaEncoder, getCacheDirectory: async () => directory, getEncodingOptions: () => encoding });
    await restarted.initialize(); assert.deepEqual(await readdir(directory), currentDirectories, 'Another live runtime owns this cache.'); await restarted.close();
    (hls as WritableTestDouble<typeof hls>).idleTimeoutMs = 5000;
    fixture.replace('/source.mkv', bytes);
    const changed = await fetch(origin); assert.equal(changed.status, 200); await changed.arrayBuffer(); assert.equal(processes.length, 2, 'A new VFS version starts a new job.');
    const resegmented = await fetch(origin + '/?length=3'); assert.equal(resegmented.status, 200); await resegmented.arrayBuffer();
    assert.equal(processes.length, 3, 'A changed byte-producing plan starts a new job instead of returning a cached segment.');
    assert.equal(processes.at(-1)![processes.at(-1)!.indexOf('-hls_time') + 1], '3');
    const resegmentedCached = await fetch(origin + '/?length=3'); assert.equal(resegmentedCached.status, 200); await resegmentedCached.arrayBuffer();
    assert.equal(processes.length, 3, 'An identical byte-producing plan reuses its completed segment.');
    await hls.stop('unrelated-device', 'SESSION'); assert.equal(hls.hasJob('session'), false);
    const shifted = await fetch(origin + '/?session=timeline&length=3&runtime=60000000'); assert.equal(shifted.status, 200); await shifted.arrayBuffer();
    const canonical = await fetch(origin + '/?session=timeline&length=3&runtime=0'); assert.equal(canonical.status, 200); await canonical.arrayBuffer();
    assert.equal(processes.length, 5, 'A changed segment-number timeline cannot return bytes from another seek position.');
    assert.ok(processes.at(-2)!.includes('-ss')); assert.ok(!processes.at(-1)!.includes('-ss'));
    await hls.stop('unrelated-device', 'timeline');
    assert.deepEqual(await readdir(directory), []);
    (hls as WritableTestDouble<typeof hls>).idleTimeoutMs = 80;
    fixture.setDelay(1000);
    let before = gets(); const waiting = fetch(origin + '/?session=busy').then(async response => { await response.arrayBuffer(); return response.status; });
    await eventually(() => gets() > before);
    assert.equal((await fetch(origin + '/?session=another')).status, 429);
    assert.equal((await fetch(origin + '/?session=busy&viewer=other')).status, 429,
      'A second viewer cannot replace the original encoder while the first segment is pending.');
    await assert.rejects(hls.stop('device', 'busy', { userId: 'other' }), { status: 403 });
    await hls.stop('wrong-device', 'busy'); assert.equal(await waiting, 503); assert.equal(hls.hasJob('busy'), false);
    before = gets(); const pinged = fetch(origin + '/?session=pinged').then(async response => { await response.arrayBuffer(); return response.status; });
    await eventually(() => gets() > before); hls.ping('pinged', false);
    assert.equal(await pinged, 503, 'Native named HLS check-ins arm the idle timer during an active read.');
    assert.equal(hls.hasJob('pinged'), false);
    before = gets(); const idleAbort = new AbortController(), idle = fetch(origin + '/?session=idle', { signal: idleAbort.signal }).catch(() => undefined);
    await eventually(() => gets() > before); idleAbort.abort(); await idle;
    await eventually(() => !hls.hasJob('idle')); assert.ok(fixture.closedReads > 0);
    before = gets(); const closing = fetch(origin + '/?session=shutdown').then(async response => { await response.arrayBuffer(); return response.status; });
    await eventually(() => gets() > before); await hls.close(); assert.equal(await closing, 503);
    assert.equal(hls.supports(reference.source, { SegmentContainer: 'ts' }), false); assert.deepEqual(await readdir(directory), []);
    assert.equal(fixture.requests.some(request => request.authorization), false);
  } finally {
    await hls.close(); server.closeAllConnections(); await new Promise<Error | undefined>(resolve => server.close(resolve)); await fixture.close();
    assert.equal(path.dirname(directory), tmpdir()); await rm(directory, { recursive: true, force: true });
  }
});

test('a pinned video input serves init, repeated startup and the next fragment on one viewer timeline', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'mediamanager-hls-pinned-'));
  const cache = path.join(root, 'cache'), file = path.join(root, 'library', 'source.mkv');
  const registry = new StorageRegistry(), vfs = new VirtualFileSystem(registry);
  const encoding = { ...defaultConfiguration('encoding'), EnableThrottling: false };
  const starts: string[][] = [], errors: unknown[] = [];
  const hls = new HlsService({ vfs, mediaEncoder: await createTestMediaEncoder(t, { configuration: encoding }),
    getCacheDirectory: () => cache, getEncodingOptions: () => encoding,
    onProcess: ({ args }) => starts.push(args), onError: error => errors.push(error) });
  const options = { SegmentContainer: 'mp4', SegmentLength: 3, VideoCodec: 'h264', AllowVideoStreamCopy: false,
    PlaySessionId: 'film', DeviceId: 'browser' };
  const length = hls.plan(reference.source, options).playlistSegmentTicks;
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://localhost'), index = Number(url.pathname.slice(1));
    try {
      await hls.segment(reference.source, '/library/source.mkv', { ...options, PlaybackUserId: url.searchParams.get('viewer'),
        CurrentRuntimeTicks: BigInt(Math.max(0, index)) * length }, index, request, response);
    } catch (error) {
      errors.push(error);
      if (!response.headersSent) response.writeHead(503).end();
      else response.destroy();
    }
  });
  t.after(async () => {
    await hls.close(); server.closeAllConnections();
    if (server.listening) await new Promise<Error | undefined>(resolve => server.close(resolve));
    await registry.close();
    assert.equal(path.dirname(root), tmpdir()); await rm(root, { recursive: true, force: true });
  });
  await mkdir(cache); await mkdir(path.dirname(file)); await writeFile(file, Buffer.from(reference.media, 'base64'));
  registry.registerType('disk', options => LocalAdapter.open(options));
  await registry.createInstance('first', 'disk', { root });
  vfs.mount({ path: '/', instanceId: 'first', capabilities: {} });
  assert.equal(vfs.capabilities('/library/source.mkv').reliableVersion, false);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const read = async (index: number, viewer = 'reader') => {
    const response = await fetch('http://127.0.0.1:' + listeningPort(server) + '/' + index + '?viewer=' + viewer);
    assert.deepEqual(errors, []);
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.ok(bytes.length > 0);
    return bytes;
  };
  assert.ok((await read(-1)).includes(Buffer.from('moov')));
  const first = await read(0);
  assert.ok(first.includes(Buffer.from('moof')));
  assert.ok((await read(0)).equals(first));
  assert.ok(!(await read(1)).equals(first));
  assert.equal(starts.length, 1);
  await read(0, 'guest');
  assert.equal(starts.length, 2);
  await hls.stop('browser', 'film', { userId: 'guest' });
  assert.ok(hls.jobs.hasJob('film', { userId: 'reader' }));
  await utimes(file, 100, 100);
  await read(0);
  assert.equal(starts.length, 3, 'A changed source requires another encoder.');
  await registry.createInstance('replacement', 'disk', { root });
  vfs.mount({ path: '/library', root: '/library', instanceId: 'replacement', capabilities: {} });
  await read(0);
  assert.equal(starts.length, 4, 'A different mount cannot inherit output from the same file.');
  await hls.stop('browser', 'film', { userId: 'reader' });
  assert.equal(hls.hasJob('film'), false);
  assert.deepEqual(await readdir(cache), []);
  assert.deepEqual(errors, []);
});

test('weak-version HLS output without a pinned input is discarded after overlapping readers finish', async t => {
  const encoding = defaultConfiguration('encoding'), mediaEncoder = await createTestMediaEncoder(t, { configuration: encoding });
  const bytes = Buffer.from(reference.media, 'base64'), fixture = await extractionFixture({ '/source.mkv': bytes }, { reliableVersion: false, advisoryVersion: true, delayMs: 200 });
  const directory = await mkdtemp(path.join(tmpdir(), 'mediamanager-hls-unversioned-')), processes: Array<string[]> = [];
  const hls = new HlsService({ vfs: fixture.vfs, mediaEncoder, getCacheDirectory: async () => directory, getEncodingOptions: () => encoding, idleTimeoutMs: 80, activityTimeoutMs: 1200, onProcess: ({ args }) => processes.push(args) });
  const server = http.createServer(async (request, response) => {
    const controller = new AbortController(), abort = () => { if (!response.writableFinished) controller.abort(); };
    request.once('aborted', abort); response.once('close', abort);
    try { await hls.segment(reference.source, '/source.mkv', { SegmentContainer: 'ts', DeviceId: 'unversioned-device', PlaySessionId: 'unversioned-session', PlaybackUserId: 'viewer', CurrentRuntimeTicks: 0n }, 0, request, response, { signal: controller.signal }); }
    catch (error) { if (!response.headersSent && !controller.signal.aborted) { response.statusCode = 503; response.end(); } else response.destroy(); }
    finally { request.removeListener('aborted', abort); response.removeListener('close', abort); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); const origin = `http://127.0.0.1:${listeningPort(server)}`;
  try {
    assert.equal(fixture.adapter.capabilities.reliableVersion, false);
    assert.notEqual((await fixture.adapter.stat('/source.mkv')).version, null, 'The backend exposes only an advisory version.');
    const overlapping = await Promise.all([fetch(origin), fetch(origin)]);
    for (const response of overlapping) { assert.equal(response.status, 200); assert.equal((await response.arrayBuffer()).byteLength, 359644); }
    await eventually(async () => (await readdir(directory)).length === 0);
    assert.equal(processes.length, 1, 'Overlapping readers share one weak-version process.');
    assert.equal(hls.hasJob('unversioned-session'), true, 'Evicting weak-version bytes retains playback activity.');
    assert.equal(hls.getTranscodingInfo('unversioned-device')!.Container, 'ts');
    fixture.replace('/source.mkv', bytes);
    const later = await fetch(origin); assert.equal(later.status, 200); assert.equal((await later.arrayBuffer()).byteLength, 359644);
    await eventually(async () => (await readdir(directory)).length === 0);
    assert.equal(processes.length, 2, 'An unversioned source starts a fresh copy process for a later request.');
    hls.ping('unversioned-session', true);
    await delay(120);
    assert.equal(hls.hasJob('unversioned-session'), true, 'Completed playback activity survives the active-process idle window.');
    assert.equal(hls.getTranscodingInfo('unversioned-device')!.Container, 'ts');
    await eventually(() => !hls.hasJob('unversioned-session'));
    assert.equal(hls.getTranscodingInfo('unversioned-device'), undefined, 'An abandoned weak-version session expires.');
    const stat = fixture.adapter.stat.bind(fixture.adapter);
    fixture.adapter.stat = async (...args) => ({ ...await stat(...args), versionReliability: 'strong' });
    const launches = processes.length;
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(origin); assert.equal(response.status, 200); await response.arrayBuffer();
    }
    assert.equal(processes.length, launches + 1, 'A strong per-file ETag reuses the process on a mixed-version backend.');
    assert.ok(fixture.requests.some(request => request.method === 'GET' && request.ifMatch));
    await hls.stop('wrong-device', 'unversioned-session'); assert.equal(hls.hasJob('unversioned-session'), false);
  } finally {
    await hls.close(); server.closeAllConnections(); await new Promise<Error | undefined>(resolve => server.close(resolve)); await fixture.close();
    assert.equal(path.dirname(directory), tmpdir()); await rm(directory, { recursive: true, force: true });
  }
});

test('HLS response backpressure permits concurrent reads and drains readers before cache removal', async t => {
  const encoding = defaultConfiguration('encoding'), mediaEncoder = await createTestMediaEncoder(t, { configuration: encoding });
  for (const reliableVersion of [true, false]) for (const action of ['finish', 'cancel', 'stop', 'close']) {
    const fixture = await extractionFixture({ '/source.mkv': Buffer.from(reference.media, 'base64') }, { reliableVersion });
    const directory = await mkdtemp(path.join(tmpdir(), 'mediamanager-hls-backpressure-')), processes: Array<{ pid: number | undefined; args: string[]; }> = [] as import('../../src/playback/hls.js').HlsProcessEvent[];
    const hls = new HlsService({ vfs: fixture.vfs, mediaEncoder, getCacheDirectory: async () => directory, getEncodingOptions: () => encoding, onProcess: entry => processes.push(entry) });
    let slowResponse: http.ServerResponse<http.IncomingMessage> & { req: http.IncomingMessage; } | undefined, slowFinished = false;
    const server = http.createServer(async (request, response) => {
      if (request.url === '/slow') {
        slowResponse = response;
        // Hold the real HTTP writable above its high-water mark. This makes
        // response backpressure deterministic without changing HLS or ffmpeg.
        response.cork();
      }
      const controller = new AbortController(), abort = () => { if (!response.writableFinished) controller.abort(); };
      request.once('aborted', abort); response.once('close', abort);
      try {
        await hls.segment(reference.source, '/source.mkv', { SegmentContainer: 'ts', DeviceId: 'device', PlaySessionId: 'session', CurrentRuntimeTicks: 0n }, 0, request, response, { signal: controller.signal });
      } catch { response.destroy(); }
      finally {
        request.removeListener('aborted', abort); response.removeListener('close', abort);
        if (request.url === '/slow') slowFinished = true;
      }
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const origin = `http://127.0.0.1:${listeningPort(server)}`, controller = new AbortController();
    const slow = fetch(origin + '/slow', { signal: controller.signal })
      .then(async response => ({ status: response.status, bytes: Buffer.from(await response.arrayBuffer()) } as { status: number; bytes: Buffer<ArrayBuffer> } & { error?: never }))
      .catch(error => ({ error }));
    try {
      await eventually(() => slowResponse?.writableNeedDrain);
      const concurrent = await fetch(origin, { signal: AbortSignal.timeout(5000) });
      assert.equal(concurrent.status, 200);
      const bytes = Buffer.from(await concurrent.arrayBuffer()); assert.equal(bytes.length, 359644);
      assert.equal(processes.length, 1, 'Concurrent responses share the same packet-copy process.');
      assert.equal(slowFinished, false, 'The first reader is still backpressured.');
      assert.equal((await readdir(directory)).length, 1, 'An active reader retains its cache.');
      if (action === 'finish') {
        slowResponse!.uncork(); const actual = await slow;
        assert.equal(fixtureValue(actual, "status"), 200); assert.deepEqual(fixtureValue(actual, "bytes"), bytes);
      } else if (action === 'cancel') { controller.abort(); assert.ok((await slow).error); }
      else {
        if (action === 'stop') await hls.stop('device', 'session'); else await hls.close();
        assert.equal(slowResponse!.destroyed, true, action + ' closes the blocked HTTP response.');
        assert.ok((await slow).error);
        assert.equal(hls.hasJob('session'), false);
        assert.deepEqual(await readdir(directory), []);
      }
      await eventually(() => slowFinished);
      if (!reliableVersion) await eventually(async () => (await readdir(directory)).length === 0);
    } finally {
      controller.abort(); await slow;
      await hls.close(); server.closeAllConnections(); await new Promise<Error | undefined>(resolve => server.close(resolve)); await fixture.close();
      assert.equal(path.dirname(directory), tmpdir()); await rm(directory, { recursive: true, force: true });
    }
  }
});

test('HLS startup removes abandoned owned caches and preserves unrelated directories', async t => {
  const encoding = defaultConfiguration('encoding'), mediaEncoder = await createTestMediaEncoder(t, { configuration: encoding });
  const fixture = await extractionFixture({}), directory = await mkdtemp(path.join(tmpdir(), 'mediamanager-hls-restart-'));
  const abandoned = path.join(directory, 'mediamanager-hls-abandoned'), foreign = path.join(directory, 'mediamanager-hls-foreign');
  const hls = new HlsService({ vfs: fixture.vfs, mediaEncoder, getCacheDirectory: async () => directory, getEncodingOptions: () => encoding });
  try {
    await mkdir(abandoned); await mkdir(foreign);
    await writeFile(path.join(abandoned, 'owner.json'), JSON.stringify({ kind: 'mediamanager-hls', pid: process.pid, id: 'terminated-runtime' }));
    await writeFile(path.join(abandoned, 'segment0.ts'), 'abandoned output');
    await writeFile(path.join(foreign, 'keep.txt'), 'unrelated data');
    await hls.initialize();
    assert.deepEqual(await readdir(directory), ['mediamanager-hls-foreign']);
    assert.equal(await readFile(path.join(foreign, 'keep.txt'), 'utf8'), 'unrelated data');
  } finally { await hls.close(); await fixture.close(); assert.equal(path.dirname(directory), tmpdir()); await rm(directory, { recursive: true, force: true }); }
});
