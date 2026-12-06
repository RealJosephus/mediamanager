import { fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { negotiateSource } from '../../src/playback/profile.js';
import { createTestPlaybackService } from '../helpers/playback-service.ts';
import { RemuxService, remuxPlan, remuxArguments } from '../../src/playback/remux.js';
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
