import { fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { negotiateSource, type NegotiationSource } from '../../src/playback/profile.js';
import { createTestPlaybackService } from '../helpers/playback-service.ts';
import { RemuxService, remuxPlan, remuxArguments } from '../../src/playback/remux.js';
import { hlsArguments, hlsPlan } from '../../src/playback/hls.js';
import { mediaInputIndex } from '../../src/media-execution/input.js';
import { readNativeMediaSourceInfoList } from '../../src/playback/live-stream-info.js';
import { StorageError } from '../../src/storage/errors.js';
import reference from './fixtures/remux-reference.json' with { type: 'json' };

test('native StreamBuilder URLs match for supported progressive profiles', () => {
  for (const entry of reference.profiles) {
    const source = structuredClone(reference.sources.find(source => source.name === entry.sourceName)!.source);
    negotiateSource(source, { Id: source.Id, MediaType: entry.mediaType }, entry.profile, { ...entry.options,
      CanRemux: (source, options) => { try { remuxPlan(source, options); return true; } catch { return false; } }, DeviceId: 'remux-fixture', PlaySessionId: 'fixture-session', AccessToken: 'fixture-token' });
    const native = reference.oracle.find(value => value.name === entry.name);
    const flags = (entry.options?.AllowVideoStreamCopy === false ? '&allowVideoStreamCopy=false' : '')
      + (entry.options?.AllowAudioStreamCopy === false ? '&allowAudioStreamCopy=false' : '');
    assert.equal(fixtureValue(source, "TranscodingUrl"), native!.url + flags, entry.name);
  }
});

test('direct streaming remains independent of local file playback and requires compatible tracks and transport', () => {
  const item = { Id: reference.sources[0].source.Id, MediaType: 'Video' };
  const profile = { DirectPlayProfiles: [{ Type: 'Video', Container: 'mkv', VideoCodec: 'h264', AudioCodec: 'aac' }] };
  const stream = (embyClient: boolean, available: boolean, changes = {}) => {
    const source = { ...structuredClone(reference.sources[0].source), SupportsDirectPlay: false, ...changes };
    return negotiateSource(source, item, profile, { embyClient, EnableDirectStream: true, EnableTranscoding: false,
      CanRemux: (_source, request) => available && request.Container === 'mkv'
        && request.PermitAudioEncoding === false && request.PermitVideoEncoding === false });
  };
  assert.equal(stream(true, false).SupportsDirectStream, true);
  assert.equal(stream(false, false).SupportsDirectStream, false);
  assert.equal(stream(false, true).SupportsDirectStream, true);
  for (const embyClient of [true, false]) {
    for (const changes of [{ SupportsDirectStream: false }, { Container: 'avi' }, { IsInfiniteStream: true },
      { VideoType: 'Dvd' }, { RequiresOpening: true }, { Bitrate: 50000000 }]) {
      assert.equal(stream(embyClient, true, changes).SupportsDirectStream, false);
    }
  }
});

test('playback uses a single supported container for original URLs and copy-only remux checks', () => {
  const item = { Id: reference.sources[0].source.Id, MediaType: 'Video' };
  const select = (embyClient: boolean, Container: string, Path: string) => {
    const source = { ...structuredClone(reference.sources[0].source), Container: 'mov,mp4,m4a,3gp,3g2,mj2', Path };
    const profile = { DirectPlayProfiles: [{ Type: 'Video', Container, VideoCodec: 'h264', AudioCodec: 'aac' }] };
    return negotiateSource(source, item, profile, { embyClient, EnableDirectPlay: false, EnableTranscoding: false,
      CanRemux: (input, options) => {
        try {
          const plan = remuxPlan(input, options);
          return plan.audioOutput?.encoder === 'copy' && plan.videoOutput?.encoder === 'copy';
        } catch { return false; }
      } });
  };
  const copy = select(false, 'mp4,m4v,mov', '/film.mp4');
  assert.equal(copy.Container, 'mp4');
  assert.equal(copy.SupportsDirectStream, true);
  assert.equal(select(false, 'mov', '/film.mp4').SupportsDirectStream, false);
  assert.equal(select(true, 'mov,mp4', 'https://media.invalid/film.MP4?sig=example.mov').Container, 'mp4');
  assert.equal(select(true, 'mov,mp4', '/film.mov').Container, 'mov');
  assert.equal(select(true, 'mp4', '/film.mov').Container, 'mp4');
  assert.equal(select(true, 'mov,mp4', '/film.m4v').Container, 'mp4');
  assert.equal(select(true, 'mkv', '/film.mkv').SupportsDirectStream, false);
});

test('Emby Web cannot play an unsupported MP4 codec through a wildcard probe alias', () => {
  const profile = {
    DirectPlayProfiles: [
      { Type: 'Video', Container: '3gp', VideoCodec: '', AudioCodec: 'aac' },
      { Type: 'Video', Container: 'mp4,m4v', VideoCodec: 'h264', AudioCodec: 'aac' },
    ],
    TranscodingProfiles: [{ Type: 'Video', Protocol: 'hls', Container: 'm4s,ts', VideoCodec: 'h264', AudioCodec: 'aac' }],
  };
  const play = (Path: string, codec: string, supported: string, embyClient = true) => {
    const input = structuredClone(reference.sources[0].source);
    input.MediaStreams[0].Codec = codec;
    const attempts: string[] = [];
    const source: NegotiationSource = { ...input, Path, Container: 'mov,mp4,m4a,3gp,3g2,mj2' };
    negotiateSource(source, { Id: input.Id, MediaType: 'Video' }, profile, {
      embyClient, AccessToken: 'viewer', PlaySessionId: 'session',
      CanHls: (_source, request) => {
        attempts.push(String(request.SegmentContainer));
        return request.SegmentContainer === supported;
      },
    });
    return { source, attempts };
  };
  for (const [file, format] of [['movie.MP4?name=video.3gp', 'mp4'], ['movie.m4v', 'ts']]) {
    const { source, attempts } = play(file, 'mpeg2video', format);
    assert.equal(source.Container, 'mp4');
    assert.equal(source.SupportsDirectPlay, false);
    assert.equal(source.SupportsDirectStream, false);
    assert.equal(source.MediaStreams?.[0]?.SupportsDirectPlay, false);
    assert.deepEqual(attempts, format === 'mp4' ? ['mp4'] : ['mp4', 'ts']);
    const url = new URL(source.TranscodingUrl!, 'https://example.test');
    assert.match(url.pathname, /\/master\.m3u8$/u);
    assert.equal(url.searchParams.get('VideoCodec'), 'h264');
    assert.equal(url.searchParams.get('SegmentContainer'), format);
    assert.equal(url.searchParams.get('api_key'), 'viewer');
    assert.equal(url.searchParams.get('PlaySessionId'), 'session');
  }
  const refused = play('movie.mp4', 'mpeg2video', 'none').source;
  assert.equal(refused.SupportsDirectStream, false);
  assert.equal(refused.SupportsTranscoding, false);
  assert.equal(refused.TranscodingUrl, undefined);
  assert.equal(play('movie.mp4', 'h264', 'none').source.SupportsDirectStream, true);
  assert.equal(play('movie.3gp', 'mpeg2video', 'none').source.SupportsDirectPlay, true);
  assert.equal(play('movie.mp4', 'mpeg2video', 'none', false).source.Container, '3gp');
});

test('copy plans enforce stream identity, container constraints and native EOF seek clamp', () => {
  const source = reference.sources[0].source;
  for (const options of [{ Container: 'hls' }, { Container: 'mp4', AudioStreamIndex: 99 }, { Container: 'webm' },
    { Container: 'mp4', StreamOptions: { 'h264-level': '1' } }, { Container: 'mp4', EnableAutoStreamCopy: false }]) assert.throws(() => remuxPlan(source, options), { code: 'not-supported' });
  assert.equal(remuxPlan(source, { Container: 'mp4', VideoCodec: 'hevc' }).videoOutput!.encoder, 'libx265');
  assert.equal(remuxPlan(source, { Container: 'mp4', MaxAudioChannels: 1 }).audioOutput!.channels, 1);
  assert.equal(remuxPlan(source, { Container: 'mp4', AudioSampleRate: 48000 }).audioOutput!.encoder, 'copy');
  const plan = remuxPlan(source, { Container: 'mp4', StartTimeTicks: 20000000 });
  assert.equal(plan.start, BigInt(source.RunTimeTicks) - 50000000n);
  const args = remuxArguments('http://127.0.0.1:1/' + 'a'.repeat(64), plan, 0, '8.0');
  assert.equal(args[args.indexOf('-c') + 1], 'copy');
  assert.equal(args[args.indexOf('-fflags') + 1], '+genpts');
  assert.throws(() => Reflect.apply(remuxArguments, undefined, ['file:///source.mkv', plan]));
  const audio = remuxPlan(reference.sources[1].source, { Container: 'm4a', MediaType: 'Audio' });
  assert.deepEqual(audio.streams.map(stream => stream.type), ['Audio']);
  const sparse = { ...source, MediaStreams: source.MediaStreams.filter(stream => stream.Index !== 1), DefaultAudioStreamIndex: 2 };
  assert.deepEqual(remuxPlan(sparse, { Container: 'mp4' }).streams.map(stream => stream.index), [0, 2]);
  assert.deepEqual(remuxPlan({ ...source, VideoType: 'Iso', IsoType: 'BluRay' }, { Container: 'mp4' }),
    remuxPlan(source, { Container: 'mp4' }), 'ISO sources use the same audited packet-copy limits');
  assert.equal(remuxPlan({ ...source, VideoType: 'Iso' }, { Container: 'mp4', VideoCodec: 'hevc' }).videoOutput!.encoder, 'libx265');
});

test('remux reads saved channel stream rows only as needed for selection', async t => {
  const Id = '22222222222222222222222222222222', Path = '/channel.mkv';
  const sources = readNativeMediaSourceInfoList(Buffer.from(JSON.stringify([{ Id, Path, Protocol: 'File', Container: 'mkv', MediaStreams: [
    { Type: 'Video', Index: 0, Codec: 'h264' }, { Type: 'Audio', Index: 1, Codec: 'aac' }, null,
  ] }])));
  const saved = requireFixture(sources?.[0], 'saved channel source');
  assert.equal(saved.Id, Id);
  const source: import('../../src/library/dto-contracts.js').DtoMediaSource = { ...saved, Id };
  const library = { getItemRecord: async () => ({ Id, Path, Type: 'Movie', MediaType: 'Video', SourceType: 'Channel' }),
    getMediaSources: async () => [source] };
  const vfs = {}, identityMap = { resolve: () => Path };
  const getEncodingOptions = () => ({});
  const remux = new RemuxService({ vfs: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof RemuxService>[0]>["vfs"]>>(vfs), bridge: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof RemuxService>[0]>["bridge"]>>({}), mediaEncoder: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof RemuxService>[0]>["mediaEncoder"]>>({ ready: true, getEncodingOptions }) });
  t.after(() => remux.close());
  const playback = createTestPlaybackService({ library: testDouble<NonNullable<NonNullable<Parameters<typeof createTestPlaybackService>[0]>["library"]>>(library), vfs: testDouble<NonNullable<NonNullable<Parameters<typeof createTestPlaybackService>[0]>["vfs"]>>(vfs), identityMap, remux, getEncodingOptions });
  const head = async () => {
    const result = await playback.remuxStream(Id, { MediaType: 'Video', Container: 'mkv',
      VideoStreamIndex: 0, AudioStreamIndex: 1, VideoCodec: 'copy', AudioCodec: 'copy' });
    const request = Object.assign(new EventEmitter(), { headers: {}, method: 'HEAD', aborted: false });
    const headers: Record<string, unknown> = {};
    const response = Object.assign(new EventEmitter(), {
      setHeader(name: string, value: string | number | readonly string[]) { headers[name] = value; return this; },
      end() { return this; },
    });
    await result.send(testDouble<Parameters<typeof result.send>[0]>(request), testDouble<Parameters<typeof result.send>[1]>(response));
    return headers;
  };
  assert.deepEqual(await head(), { 'Accept-Ranges': 'none', 'Content-Type': 'video/x-matroska' });
  const [video, audio] = requireFixture(source.MediaStreams, 'saved channel streams');
  source.MediaStreams = [video, null, audio];
  await assert.rejects(head(), { status: 502, message: "Cannot read properties of null (reading 'Type')" });
});

test('PlaybackInfo advertises remux and HLS only for sources resolvable through identity mapping and VFS', async () => {
  const fixture = reference.sources[0].source;
  const item = { Id: '22222222-2222-2222-2222-222222222222', MediaType: 'Video' };
  const source = { ...structuredClone(fixture), Path: 'https://media.invalid/source.mkv', Protocol: 'Http', IsRemote: true };
  let mapped = false, mounted = false;
  const library = {
    getItemRecord: async () => item,
    getMediaSources: async () => [structuredClone(source)],
  };
  const identityMap = { resolve: () => {
    if (!mapped) throw new StorageError('invalid-path', 'The remote source has no access mapping.');
    return '/media/source.mkv';
  } };
  const vfs = { resolve: () => {
    if (!mounted) throw new StorageError('not-found', 'The access path is not mounted.');
    return { path: '/source.mkv' };
  } };
  const copyExecutor = { initialize: async () => {}, supports: () => true };
  const service = createTestPlaybackService({ library: testDouble<NonNullable<NonNullable<Parameters<typeof createTestPlaybackService>[0]>["library"]>>(library), identityMap, vfs: testDouble<NonNullable<NonNullable<Parameters<typeof createTestPlaybackService>[0]>["vfs"]>>(vfs), remux: testDouble<RemuxService>(copyExecutor), hls: testDouble<import('../../src/playback/hls.js').HlsService>({ ...copyExecutor, initialize: async () => true }), sessions: testDouble<import('../../src/sessions/service.js').SessionService<import('../../src/database/postgres.js').PostgresDatabase>>({}) });
  const user = { Policy: { EnablePlaybackRemuxing: true, EnableMediaPlayback: true, RemoteClientBitrateLimit: 0 } };
  const info = <Value>(profile: Value) => service.info(item.Id, testDouble<NonNullable<Parameters<typeof service.info>[1]>>({ user: testDouble<import('../../src/users/user-contracts.js').UserSnapshot>(user), auth: { Token: 'token', DeviceId: 'device' }, posted: true,
    DeviceProfile: (profile as undefined | null | import('../../src/playback/profile.js').DeviceProfile), EnableDirectPlay: false }));
  const profile = (protocol: string) => ({ DirectPlayProfiles: [], TranscodingProfiles: [{ Type: 'Video', Context: 'Streaming', Protocol: protocol,
    Container: protocol === 'hls' ? 'ts' : 'mp4', VideoCodec: 'h264', AudioCodec: 'aac' }] });
  const sourceInfo = async (protocol: string) => (await info(profile(protocol))).MediaSources[0];

  for (const protocol of ['http', 'hls']) {
    const unresolved = await sourceInfo(protocol);
    assert.equal(unresolved.SupportsTranscoding, false, `${protocol}: unmapped source`);
    assert.equal(unresolved.TranscodingUrl, undefined, `${protocol}: unmapped source URL`);
  }
  mapped = true;
  for (const protocol of ['http', 'hls']) {
    const unresolved = await sourceInfo(protocol);
    assert.equal(unresolved.SupportsTranscoding, false, `${protocol}: unmounted access path`);
    assert.equal(unresolved.TranscodingUrl, undefined, `${protocol}: unmounted access path URL`);
  }
  mounted = true;
  for (const protocol of ['http', 'hls']) {
    const resolved = await sourceInfo(protocol);
    assert.equal(resolved.SupportsTranscoding, true, `${protocol}: resolved source`);
    assert.ok(resolved.TranscodingUrl, `${protocol}: executable URL`);
  }
});

test('external streams before embedded tracks preserve public indexes while mapping physical FFmpeg stream indexes', () => {
  const base = structuredClone(reference.sources[0].source);
  const embeddedVideo = { ...base.MediaStreams[0], Index: 2, IsExternal: false, Path: null };
  const embeddedAudio = { ...base.MediaStreams[1], Index: 3, IsExternal: false, Path: null };
  const embeddedPgs = {
    Type: 'Subtitle', Index: 4, Codec: 'hdmv_pgs_subtitle', IsExternal: false, IsTextSubtitleStream: false,
    Width: 1920, Height: 1080, Path: null,
  };
  const externalSub = {
    Type: 'Subtitle', Index: 0, Codec: 'srt', IsExternal: true, IsTextSubtitleStream: true,
    Path: 'Z:\\Remux\\movie.en.srt',
  };
  const externalAudio = {
    Type: 'Audio', Index: 1, Codec: 'aac', Channels: 2, SampleRate: 48000, BitRate: 128000,
    IsExternal: true, Path: 'Z:\\Remux\\movie.fr.mka',
  };
  const withExternal = {
    ...base,
    DefaultAudioStreamIndex: 3,
    MediaStreams: [externalSub, externalAudio, embeddedVideo, embeddedAudio, embeddedPgs],
  };
  const url = 'http://127.0.0.1:1/' + 'a'.repeat(64);
  const audioUrl = 'http://127.0.0.1:1/' + 'b'.repeat(64);
  const mapsOf = (args: readonly string[]) => args.flatMap((value, index) => value === '-map' ? [args[index + 1]] : []);

  const plan = remuxPlan(withExternal, { Container: 'mp4', VideoStreamIndex: 2, AudioStreamIndex: 3 });
  assert.deepEqual(plan.streams.map(stream => stream.index), [2, 3]);
  assert.deepEqual(plan.streams.map(stream => stream.inputIndex), [0, 1]);
  assert.equal(plan.inputVideoIndex, 0);
  assert.deepEqual(mapsOf(remuxArguments(url, plan, 0, '8.0')), ['0:0', '0:1']);

  const hls = hlsPlan(withExternal, { SegmentContainer: 'ts', VideoStreamIndex: 2, AudioStreamIndex: 3, VideoCodec: 'h264', AudioCodec: 'aac' });
  assert.equal(hls.audio?.Index, 3);
  assert.deepEqual(hls.streams.map(stream => stream.index), [2, 3]);
  assert.deepEqual(hls.streams.map(stream => stream.inputIndex), [0, 1]);
  assert.ok(hls.video);
  assert.deepEqual(mapsOf(hlsArguments(url, hls, '/tmp/hls', 0, 0n, { threads: 0, version: '8.0', maxMuxingQueueSize: 128 })), ['0:0', '0:1', '-0:s']);

  const burnPlan = remuxPlan(
    withExternal,
    { Container: 'mp4', VideoStreamIndex: 2, AudioStreamIndex: 3, SubtitleStreamIndex: 4, SubtitleMethod: 'Encode', VideoCodec: 'h264', MaxWidth: 640 },
    { capabilities: { encoders: ['libx264', 'aac'], filters: ['overlay', 'scale'] }, subtitleBurn: { supports: () => true } },
  );
  assert.equal(burnPlan.bitmapIndex, 2);
  assert.equal(burnPlan.inputVideoIndex, 0);
  const burnArgs = remuxArguments(url, burnPlan, 0, '8.0');
  const filterComplex = burnArgs[burnArgs.indexOf('-filter_complex') + 1];
  assert.ok(filterComplex.includes('[0:0]'), `Expected physical video [0:0] in filter_complex: ${filterComplex}`);
  assert.ok(filterComplex.includes('[0:2]'), `Expected physical bitmap subtitle [0:2] in filter_complex: ${filterComplex}`);
  assert.deepEqual(mapsOf(burnArgs), ['[video]', '0:1']);

  const externalAudioPlan = remuxPlan(
    withExternal,
    { Container: 'mp4', VideoStreamIndex: 2, AudioStreamIndex: 1 },
    { canOpenSidecar: true },
  );
  assert.deepEqual(externalAudioPlan.streams.map(stream => stream.index), [2, 1]);
  assert.deepEqual(externalAudioPlan.streams.map(stream => stream.inputIndex), [0, 0]);
  assert.deepEqual(mapsOf(remuxArguments(url, externalAudioPlan, 0, '8.0', null, audioUrl)), ['0:0', '1:0']);
  const externalHls = hlsPlan(
    withExternal,
    { SegmentContainer: 'ts', VideoStreamIndex: 2, AudioStreamIndex: 1, VideoCodec: 'h264', AudioCodec: 'aac' },
    { canOpenSidecar: true },
  );
  assert.equal(externalHls.audio?.Index, 1);

  // Sparse embedded indexes after filtering an embedded subtitle at public Index 3 (physical 1).
  const sparseWithExternal = {
    ...base,
    DefaultAudioStreamIndex: 5,
    MediaStreams: [
      externalSub,
      externalAudio,
      { ...embeddedVideo, Index: 2 },
      { ...embeddedPgs, Index: 4 },
      { ...embeddedAudio, Index: 5 },
    ],
  };
  const sparsePlan = remuxPlan(sparseWithExternal, { Container: 'mp4', VideoStreamIndex: 2, AudioStreamIndex: 5 });
  assert.deepEqual(sparsePlan.streams.map(stream => stream.index), [2, 5]);
  assert.deepEqual(sparsePlan.streams.map(stream => stream.inputIndex), [0, 3]);
  assert.deepEqual(mapsOf(remuxArguments(url, sparsePlan, 0, '8.0')), ['0:0', '0:3']);

  // Blu-ray hidden TrueHD/Atmos AC3 companion streams shift subsequent non-subtitle and subtitle tracks alike.
  const blurayTrueHd = { Type: 'Audio', Index: 2, Codec: 'TrueHD', Channels: 8, SampleRate: 48000, IsExternal: false, Path: null };
  const blurayAc3 = { Type: 'Audio', Index: 3, Codec: 'ac3', Channels: 6, SampleRate: 48000, IsExternal: false, Path: null };
  const bluraySub = { Type: 'Subtitle', Index: 4, Codec: 'hdmv_pgs_subtitle', IsExternal: false, IsTextSubtitleStream: false, Path: null };
  const blurayVideo = { ...embeddedVideo, Index: 1 };
  const bluraySource = {
    ...base,
    VideoType: 'BluRay',
    DefaultAudioStreamIndex: 3,
    MediaStreams: [externalSub, blurayVideo, blurayTrueHd, blurayAc3, bluraySub],
  };
  assert.equal(mediaInputIndex(bluraySource, blurayVideo), 0);
  assert.equal(mediaInputIndex(bluraySource, blurayTrueHd), 1);
  assert.equal(mediaInputIndex(bluraySource, blurayAc3), 3);
  assert.equal(mediaInputIndex(bluraySource, bluraySub), 4);
  const blurayPlan = remuxPlan(bluraySource, { Container: 'mkv', VideoStreamIndex: 1, AudioStreamIndex: 3 });
  assert.deepEqual(blurayPlan.streams.map(stream => stream.index), [1, 3]);
  assert.deepEqual(blurayPlan.streams.map(stream => stream.inputIndex), [0, 3]);
  assert.deepEqual(mapsOf(remuxArguments(url, blurayPlan, 0, '8.0')), ['0:0', '0:3']);
});
