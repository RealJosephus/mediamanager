import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { channelMediaSourceCachePath } from '../../src/library/channel-static-media-sources.js';
import { validationExecutable } from '../../tools/validation/paths.ts';
import { postgresTestRow } from '../database/postgres-fixture.ts';
import { createMetadataHttpFixture } from '../helpers/metadata-http-fixture.ts';
import { startHttpSource } from '../storage/helpers/http-source.ts';
import reference from './fixtures/remux-reference.json' with { type: 'json' };

export const requiredValidationServices = ['postgres'];

test('Emby channel playback keeps opaque version IDs and signed upstream ranges separate from player credentials', async t => {
  const { runtime, database, request, reader } = await createMetadataHttpFixture(t);
  const bytes = Buffer.from(reference.sources[0].media, 'base64');
  const upstream = await startHttpSource({ bytes });
  t.after(() => upstream.close());
  const id = 'cb200000-0000-0000-0000-000000000001', channel = 'cb200000-0000-0000-0000-000000000002';
  for (const [recordId, type, name] of [[channel, 'MediaBrowser.Controller.Channels.Channel', 'Video station'],
    [id, 'MediaBrowser.Controller.Entities.Movies.Movie', 'Remote film']] as const) {
    await database.insert('BaseItems', postgresTestRow('BaseItems', { Id: recordId, ChannelId: channel,
      Type: type, Name: name, SortName: name, Data: '{}', IsFolder: recordId === channel,
      MediaType: recordId === channel ? null : 'Video', PresentationUniqueKey: recordId.replaceAll('-', '') }));
  }
  const cache = channelMediaSourceCachePath({ Id: id, ChannelId: channel, SourceType: 'Channel', Type: 'Movie' }, runtime.applicationPaths.metadataPath);
  await mkdir(path.dirname(cache), { recursive: true });
  const target = '/redirect?sig=a%2Bb%2fc&expires=123';
  const video = { ...reference.sources[0].source, Id: 'source-1', Protocol: 'Http', Path: upstream.origin + target,
    IsRemote: true, SupportsDirectPlay: false, SupportsDirectStream: true };
  await writeFile(cache, JSON.stringify([video, { ...video, Id: 'source1', Container: 'M4V', Path: upstream.origin + '/missing' },
    { ...video, Id: 'provider-mkv', Path: upstream.origin + '/edition.mkv' }]));
  await runtime.storage.bindPath({ identityRoot: upstream.origin, instanceId: 'http:http', style: 'uri',
    capabilities: {}, returnAccess: 'Controlled video source.' });
  const route = `/emby/Items/${id}/PlaybackInfo?MediaSourceId=`;
  const negotiated = await request(route + 'source-1&EnableDirectStream=true&EnableTranscoding=false', {
    method: 'POST', token: reader, body: { DeviceProfile: {
      DirectPlayProfiles: [{ Type: 'Video', Container: 'mkv', VideoCodec: 'h264', AudioCodec: 'aac' }] } } });
  assert.equal(negotiated.status, 200);
  assert.equal(negotiated.body.MediaSources.length, 1);
  const source = negotiated.body.MediaSources[0];
  assert.equal(source.Id, 'source-1');
  assert.equal(source.Path, upstream.origin + target);
  assert.equal(source.SupportsDirectPlay, false);
  assert.equal(source.SupportsDirectStream, true);
  const url = '/emby' + source.DirectStreamUrl;
  const original = await request(url, { token: null, accept: '*/*', headers: { Range: 'bytes=40-71' } });
  assert.equal(original.status, 206);
  assert.equal(original.headers.get('content-range'), `bytes 40-71/${bytes.length}`);
  assert.deepEqual(original.bytes, bytes.subarray(40, 72));
  assert.ok(!JSON.stringify(upstream.events).includes(reader));
  assert.deepEqual(upstream.events.map(event => (event as { target: string }).target), [target, '/bytes?redirected=%2f+%252F']);
  const alternate = await request(route + 'source1', { token: reader });
  assert.equal(alternate.body.MediaSources.length, 1);
  assert.equal(alternate.body.MediaSources[0].Id, 'source1');
  assert.ok(alternate.body.MediaSources[0].DirectStreamUrl.includes('/stream.mp4?'));
  const disabled = await request(route + 'source1&EnableDirectStream=false', { token: reader });
  assert.equal(disabled.body.MediaSources[0].SupportsDirectStream, false);
  assert.equal(disabled.body.MediaSources[0].DirectStreamUrl, undefined);
  // Neither the preview query on master nor the MKV keyframe lookup on
  // main/segment may parse the provider's source identifier as a GUID.
  const retry = await request(route + 'provider-mkv&EnableDirectPlay=false&EnableDirectStream=false&AudioStreamIndex=2', {
    method: 'POST', token: reader, body: { DeviceProfile: { TranscodingProfiles: [{
      Type: 'Video', Protocol: 'hls', Context: 'Streaming', Container: 'ts', VideoCodec: 'h264', AudioCodec: 'aac', SegmentLength: 3,
    }] } } });
  assert.equal(retry.status, 200);
  const [selected] = retry.body.MediaSources;
  assert.equal(selected.Id, 'provider-mkv');
  assert.equal(selected.DefaultAudioStreamIndex, 2);
  assert.ok(selected.TranscodingUrl?.includes('/master.m3u8?'));
  let address: URL = new URL('/emby' + selected.TranscodingUrl, 'http://fixture.invalid');
  for (const stage of ['master', 'main', 'segment']) {
    assert.equal(address.searchParams.get('MediaSourceId'), selected.Id, stage);
    assert.ok(address.searchParams.get('api_key') === reader);
    const response = await request(address.pathname + address.search, { token: null, accept: '*/*' });
    assert.equal(response.status, 200, stage);
    if (stage === 'segment') {
      assert.equal(response.bytes[0], 0x47, 'The first transport stream packet must have a sync byte.');
      break;
    }
    const text = response.bytes.toString();
    assert.doesNotMatch(text, /#EXT-X-IMAGE-STREAM-INF/u);
    const next = text.split(/\r?\n/u).find(line => line && !line.startsWith('#'));
    assert.ok(next, stage);
    address = new URL(next, address);
  }
  assert.ok(upstream.events.slice(2).some(event => (event as { target: string }).target === '/edition.mkv'));
  assert.ok(!JSON.stringify(upstream.events).includes(reader));
  const stop = `/emby/Videos/ActiveEncodings?deviceId=metadata-http-reader&playSessionId=${retry.body.PlaySessionId}`;
  assert.equal((await request(stop, { method: 'DELETE', token: reader })).status, 204);
  const reads = upstream.events.length;
  const account = (await request('/Users/Me', { token: reader })).body;
  assert.equal((await request('/Users/' + account.Id + '/Policy', { method: 'POST',
    body: { ...account.Policy, ForceRemoteSourceTranscoding: true } })).status, 204);
  assert.equal((await request(url, { token: null, accept: '*/*' })).status, 403);
  assert.equal((await request(route + 'source-1', { token: reader })).body.MediaSources[0].DirectStreamUrl, undefined);
  assert.equal(upstream.events.length, reads);
});

async function remoteAudio(t: TestContext, codec: 'flac' | 'mp3') {
  const { runtime, database, request, reader } = await createMetadataHttpFixture(t);
  const duration = codec === 'flac' ? 8 : 2;
  const sampleRate = codec === 'flac' ? 48000 : 44100;
  const bytes = execFileSync(validationExecutable('ffmpeg'), ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    `sine=frequency=440:sample_rate=${sampleRate}:duration=${duration}`, '-c:a', codec === 'mp3' ? 'libmp3lame' : codec,
    '-f', codec, 'pipe:1'], { windowsHide: true });
  const bitrate = Math.round(bytes.length * 8 / duration);
  const upstream = await startHttpSource({ bytes });
  t.after(() => upstream.close());
  const id = 'cb100000-0000-0000-0000-000000000001', channel = 'cb100000-0000-0000-0000-000000000002';
  for (const [recordId, type, name] of [[channel, 'MediaBrowser.Controller.Channels.Channel', 'Audio station'],
    [id, 'MediaBrowser.Controller.Entities.Audio.Audio', 'Remote tone']] as const) {
    await database.insert('BaseItems', postgresTestRow('BaseItems', { Id: recordId, ChannelId: channel,
      Type: type, Name: name, SortName: name, Data: '{}', IsFolder: recordId === channel,
      MediaType: recordId === channel ? null : 'Audio', PresentationUniqueKey: recordId.replaceAll('-', '') }));
  }
  const cache = channelMediaSourceCachePath({ Id: id, ChannelId: channel, SourceType: 'Channel', Type: 'Audio' }, runtime.applicationPaths.metadataPath);
  await mkdir(path.dirname(cache), { recursive: true });
  await writeFile(cache, JSON.stringify([{ Id: id.replaceAll('-', ''), Protocol: 'Http', Path: upstream.origin + '/tone.' + codec,
    Type: 'Default', Container: codec, IsRemote: true, SupportsTranscoding: true, SupportsDirectPlay: true, SupportsDirectStream: true,
    Bitrate: bitrate, RunTimeTicks: duration * 10000000,
    MediaStreams: [{ Type: 'Audio', Index: 0, Channels: 1, SampleRate: sampleRate, Codec: codec, BitRate: bitrate }] }]));
  return { runtime, request, reader, id, upstream };
}

function assertAudioCodec(bytes: Buffer, codec: string) {
  const info = JSON.parse(execFileSync(validationExecutable('ffprobe'), ['-v', 'error', '-show_streams', '-of', 'json', 'pipe:0'],
    { input: bytes, encoding: 'utf8', windowsHide: true }));
  assert.deepEqual(info.streams.map((stream: { codec_name: string }) => stream.codec_name), [codec]);
}

test('Universal Audio falls back to AAC when the first FLAC remux profile requires MPEG-TS', { timeout: 120000 }, async t => {
  const { runtime, request, reader, id, upstream } = await remoteAudio(t, 'flac');
  await runtime.storage.bindPath({ identityRoot: upstream.origin, instanceId: 'http:http', style: 'uri',
    capabilities: {}, returnAccess: 'Controlled lossless audio.' });
  const master = new URL('/Audio/' + id + '/universal', 'http://fixture.invalid');
  master.search = new URLSearchParams({ Container: 'ts|flac,mp4|flac', TranscodingContainer: 'ts',
    TranscodingProtocol: 'hls', AudioCodec: 'aac', DeviceId: 'lossless', PlaySessionId: 'retry' }).toString();
  const read = (url: URL) => request(url.pathname + url.search, { token: reader, accept: '*/*' });
  const next = async (url: URL) => {
    const response = await read(url);
    assert.equal(response.status, 200);
    const uri = response.bytes.toString().split(/\r?\n/u).find(line => line && !line.startsWith('#'));
    assert.ok(uri);
    return new URL(uri, url);
  };
  const variant = await next(master);
  assert.equal(variant.searchParams.get('AudioCodec'), 'aac');
  assert.equal(variant.searchParams.get('SegmentContainer'), 'ts');
  assert.equal(variant.searchParams.get('TranscodeReasons'), 'ContainerNotSupported, AudioCodecNotSupported');
  const segment = await read(await next(variant));
  assert.equal(segment.status, 200);
  assertAudioCodec(segment.bytes, 'aac');
  assert.deepEqual(runtime.hls!.getTranscodingInfo('lossless')?.TranscodeReasons, ['ContainerNotSupported', 'AudioCodecNotSupported']);
  assert.equal((await request('/Videos/ActiveEncodings?deviceId=lossless&playSessionId=retry', { token: reader, method: 'DELETE' })).status, 204);
  master.searchParams.set('Container', 'mp4|flac,ts|flac');
  const copy = await next(master);
  assert.equal(copy.searchParams.get('AudioCodec'), 'copy');
  assert.equal(copy.searchParams.get('SegmentContainer'), 'mp4');
  assert.equal(copy.searchParams.get('TranscodeReasons'), 'ContainerNotSupported');
});

test('a signed-in listener can use forced remote transcoding through PlaybackInfo, Universal Audio and HLS', { timeout: 120000 }, async t => {
  const { runtime, request, reader, id, upstream } = await remoteAudio(t, 'mp3');
  const read = (route: string) => request(route, { token: reader, accept: '*/*' });
  const probe = async (route: string, codec: string) => {
    const response = await read(route);
    assert.equal(response.status, 200, response.status === 200 ? undefined : response.bytes.toString());
    assertAudioCodec(response.bytes, codec);
  };
  const account = (await request('/Users/Me', { token: reader })).body;
  const update = async (allow: boolean) => {
    const policy = { ...account.Policy, ForceRemoteSourceTranscoding: true, EnableAudioPlaybackTranscoding: allow };
    assert.equal((await request('/Users/' + account.Id + '/Policy', { method: 'POST', body: policy })).status, 204);
    const persisted = (await request('/Users/Me', { token: reader })).body.Policy;
    assert.equal(persisted.ForceRemoteSourceTranscoding, true);
    assert.equal(persisted.EnableAudioPlaybackTranscoding, allow);
  };
  const playbackInfo = async () => {
    const response = await request('/Items/' + id + '/PlaybackInfo', { method: 'POST', token: reader, body: { DeviceProfile: {
      DirectPlayProfiles: [{ Type: 'Audio', Container: 'mp3', AudioCodec: 'mp3' }],
      TranscodingProfiles: [{ Type: 'Audio', Context: 'Streaming', Protocol: 'http', Container: 'wav', AudioCodec: 'pcm_s16le' }],
    } } });
    assert.equal(response.status, 200);
    return response.body.MediaSources[0];
  };
  const route = '/Audio/' + id + '/universal';
  const wav = route + '?Container=wav&AudioCodec=pcm_s16le&TranscodingContainer=wav';
  assert.equal((await playbackInfo()).SupportsDirectPlay, true);
  assert.equal((await read(wav)).status, 502);
  assert.equal(upstream.events.length, 0);
  await runtime.storage.bindPath({ identityRoot: upstream.origin, instanceId: 'http:http', style: 'uri',
    capabilities: {}, returnAccess: 'Controlled audio source.' });
  await probe(wav, 'pcm_s16le');
  await update(true);
  const source = await playbackInfo();
  assert.equal(source.IsRemote, true);
  assert.equal(source.SupportsDirectPlay, false);
  assert.equal(source.SupportsDirectStream, false);
  assert.equal(source.SupportsTranscoding, true);
  const playback = new URL(source.TranscodingUrl, 'http://fixture.invalid');
  assert.equal(playback.searchParams.get('allowAudioStreamCopy'), 'false');
  assert.equal(playback.searchParams.get('allowVideoStreamCopy'), 'false');
  await probe(playback.pathname + playback.search, 'pcm_s16le');
  await probe(wav, 'pcm_s16le');

  assert.equal((await read(route + '?Container=mp3&AudioCodec=copy&TranscodingContainer=mp3')).status, 400);
  const hls = route + '?Container=ts%7Cmp3&TranscodingContainer=ts&TranscodingProtocol=hls&AudioCodec=aac';
  const firstUri = async (route: string) => {
    const response = await read(route);
    assert.equal(response.status, 200);
    const lines = response.bytes.toString().split(/\r?\n/u);
    assert.equal(lines[0], '#EXTM3U');
    const segment = lines.find(line => line && !line.startsWith('#'));
    assert.ok(segment, 'The HLS playlist must contain a media URI.');
    const next = new URL(segment, 'http://fixture.invalid' + route);
    return next.pathname + next.search;
  };
  const variant = await firstUri(hls);
  assert.equal(new URL(variant, 'http://fixture.invalid').searchParams.get('AudioCodec'), 'aac');
  await probe(await firstUri(variant), 'aac');
  await update(false);
  const reads = upstream.events.length, denied = await playbackInfo();
  assert.equal(denied.SupportsDirectPlay, false);
  assert.equal(denied.SupportsTranscoding, false);
  assert.ok(!denied.TranscodingUrl);
  assert.equal((await read(wav)).status, 400);
  assert.equal((await read(hls)).status, 400);
  assert.equal(upstream.events.length, reads);
});
