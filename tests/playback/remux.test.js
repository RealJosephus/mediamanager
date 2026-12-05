import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { negotiateSource } from '../../src/playback/profile.js';
import { PlaybackService } from '../../src/playback/service.js';
import { RemuxService, remuxPlan, remuxArguments } from '../../src/playback/remux.js';
import { readNativeMediaSourceInfoList } from '../../src/playback/live-stream-info.js';
import { StorageError } from '../../src/storage/errors.js';
import reference from './fixtures/remux-reference.json' with { type: 'json' };

test('native StreamBuilder URLs match for supported progressive profiles', () => {
  for (const entry of reference.profiles) {
    const source = structuredClone(reference.sources.find(source => source.name === entry.sourceName).source);
    negotiateSource(source, { Id: source.Id, MediaType: entry.mediaType }, entry.profile, { ...entry.options,
      CanRemux: (source, options) => { try { remuxPlan(source, options); return true; } catch { return false; } }, DeviceId: 'remux-fixture', PlaySessionId: 'fixture-session', AccessToken: 'fixture-token' });
    const native = reference.oracle.find(value => value.name === entry.name);
    const flags = (entry.options?.AllowVideoStreamCopy === false ? '&allowVideoStreamCopy=false' : '')
      + (entry.options?.AllowAudioStreamCopy === false ? '&allowAudioStreamCopy=false' : '');
    assert.equal(source.TranscodingUrl, native.url + flags, entry.name);
  }
});

test('copy plans enforce stream identity, container constraints and native EOF seek clamp', () => {
  const source = reference.sources[0].source;
  for (const options of [{ Container: 'hls' }, { Container: 'mp4', AudioStreamIndex: 99 }, { Container: 'webm' },
    { Container: 'mp4', StreamOptions: { 'h264-level': '1' } }, { Container: 'mp4', EnableAutoStreamCopy: false }]) assert.throws(() => remuxPlan(source, options), { code: 'not-supported' });
  assert.equal(remuxPlan(source, { Container: 'mp4', VideoCodec: 'hevc' }).videoOutput.encoder, 'libx265');
  assert.equal(remuxPlan(source, { Container: 'mp4', MaxAudioChannels: 1 }).audioOutput.channels, 1);
  assert.equal(remuxPlan(source, { Container: 'mp4', AudioSampleRate: 48000 }).audioOutput.encoder, 'copy');
  const plan = remuxPlan(source, { Container: 'mp4', StartTimeTicks: 20000000 });
  assert.equal(plan.start, BigInt(source.RunTimeTicks) - 50000000n);
  const args = remuxArguments('http://127.0.0.1:1/' + 'a'.repeat(64), plan, 0, '8.0');
  assert.equal(args[args.indexOf('-c') + 1], 'copy');
  assert.equal(args[args.indexOf('-fflags') + 1], '+genpts');
  assert.throws(() => remuxArguments('file:///source.mkv', plan));
  const audio = remuxPlan(reference.sources[1].source, { Container: 'm4a', MediaType: 'Audio' });
  assert.deepEqual(audio.streams.map(stream => stream.type), ['Audio']);
  const sparse = { ...source, MediaStreams: source.MediaStreams.filter(stream => stream.Index !== 1), DefaultAudioStreamIndex: 2 };
  assert.deepEqual(remuxPlan(sparse, { Container: 'mp4' }).streams.map(stream => stream.index), [0, 2]);
  assert.deepEqual(remuxPlan({ ...source, VideoType: 'Iso', IsoType: 'BluRay' }, { Container: 'mp4' }),
    remuxPlan(source, { Container: 'mp4' }), 'ISO sources use the same audited packet-copy limits');
  assert.equal(remuxPlan({ ...source, VideoType: 'Iso' }, { Container: 'mp4', VideoCodec: 'hevc' }).videoOutput.encoder, 'libx265');
});

test('remux reads saved channel stream rows only as needed for selection', async t => {
  const Id = '22222222222222222222222222222222', Path = '/channel.mkv';
  const [source] = readNativeMediaSourceInfoList(JSON.stringify([{ Id, Path, Protocol: 'File', Container: 'mkv', MediaStreams: [
    { Type: 'Video', Index: 0, Codec: 'h264' }, { Type: 'Audio', Index: 1, Codec: 'aac' }, null,
  ] }]));
  const library = { getItemRecord: async () => ({ Id, Path, Type: 'Movie', MediaType: 'Video', SourceType: 'Channel' }),
    getMediaSources: async () => [source] };
  const vfs = {}, identityMap = { resolve: () => Path };
  const getEncodingOptions = () => ({});
  const remux = new RemuxService({ vfs, bridge: {}, mediaEncoder: { ready: true, getEncodingOptions } });
  t.after(() => remux.close());
  const playback = new PlaybackService({ library, vfs, identityMap, remux, getEncodingOptions });
  const head = async () => {
    const result = await playback.remuxStream(Id, { MediaType: 'Video', Container: 'mkv',
      VideoStreamIndex: 0, AudioStreamIndex: 1, VideoCodec: 'copy', AudioCodec: 'copy' });
    const request = Object.assign(new EventEmitter(), { headers: {}, method: 'HEAD' });
    const headers = {};
    const response = Object.assign(new EventEmitter(), { setHeader: (name, value) => { headers[name] = value; }, end: () => {} });
    await result.send(request, response);
    return headers;
  };
  assert.deepEqual(await head(), { 'Accept-Ranges': 'none', 'Content-Type': 'video/x-matroska' });
  const [video, audio] = source.MediaStreams;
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
  const service = new PlaybackService({ library, identityMap, vfs, remux: copyExecutor, hls: copyExecutor, sessions: {}, getEncodingOptions: () => defaultConfiguration('encoding') });
  const user = { Policy: { EnablePlaybackRemuxing: true, EnableMediaPlayback: true, RemoteClientBitrateLimit: 0 } };
  const info = profile => service.info(item.Id, { user, auth: { Token: 'token', DeviceId: 'device' }, posted: true,
    DeviceProfile: profile, EnableDirectPlay: false });
  const profile = protocol => ({ DirectPlayProfiles: [], TranscodingProfiles: [{ Type: 'Video', Context: 'Streaming', Protocol: protocol,
    Container: protocol === 'hls' ? 'ts' : 'mp4', VideoCodec: 'h264', AudioCodec: 'aac' }] });
  const sourceInfo = async protocol => (await info(profile(protocol))).MediaSources[0];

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
