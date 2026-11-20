import { fixtureValue } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { hlsPlan, hlsArguments } from '../../src/playback/hls.js';
import { negotiateSource } from '../../src/playback/profile.js';
import { createTestApplication } from '../helpers/application.ts';
import { createTestPlaybackService } from '../helpers/playback-service.ts';
import reference from './fixtures/audio-hls-reference.json' with { type: 'json' };
import oracle from './fixtures/audio-hls-oracle.json' with { type: 'json' };

test('playback negotiation and HLS only require the metadata each operation reads', async t => {
  const source = structuredClone(reference.source);
  const item = { Id: source.Id, MediaType: 'Audio' };
  const library = { getItemRecord: async () => item, getMediaSources: async () => [structuredClone(source)] };
  const user = { Id: '1'.repeat(32), Policy: { EnableMediaPlayback: true, EnablePlaybackRemuxing: true, EnableAudioPlaybackTranscoding: true } };
  const options = { MediaType: 'Audio', AudioCodec: 'copy', SegmentContainer: 'mp4' };
  const playback = createTestPlaybackService(testDouble<NonNullable<Parameters<typeof createTestPlaybackService>[0]>>({ library: testDouble<NonNullable<NonNullable<Parameters<typeof createTestPlaybackService>[0]>["library"]>>(library),
    identityMap: { resolve: binding => binding.identityPath! }, vfs: { resolve: () => testDouble<import('../../src/storage/vfs.js').ResolvedStorageMount>(({})) },
    hls: { initialize: async () => true, mediaTools: () => ({ configuration: {}, capabilities: {}, version: null, subtitleBurn: undefined, canOpenSidecar: undefined }), supports: (input, request) => Boolean(hlsPlan(input, request)) }
  }));
  const errors: unknown[] = [];
  const app = await createTestApplication({ library, playback, users: { getUser: async () => user },
    configuration: { IsStartupWizardCompleted: true }, onError: error => errors.push(failureProperty(error, 'message')),
    authentication: { authenticate: async () => ({ IsAuthenticated: true, UserId: user.Id, User: user, DeviceId: 'fixture', Token: 'fixture' }),
      authorize: identity => assert.equal(identity.IsAuthenticated, true) }
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => { app.beginClose(); await app.drainRequests(); await new Promise<Error | undefined>(resolve => app.server.close(resolve)); });
  const origin = `http://127.0.0.1:${listeningPort(app.server)}`;
  const query = 'AudioCodec=copy&SegmentContainer=mp4';
  const master = `${origin}/Audio/${item.Id}/master.m3u8?mediaSourceId=${item.Id}&${query}`;
  const main = `${origin}/Audio/${item.Id}/main.m3u8?${query}`;
  const profile = reference.profiles.find(entry => entry.name === 'mp4')!.profile;
  const readPlaylist = async (url: string) => {
    const response = await fetch(url);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.match(text, /^#EXTM3U/u);
    return text;
  };
  const expectedMaster = await readPlaylist(master), expectedMain = await readPlaylist(main);
  for (const extra of [{ Type: 'Data', Codec: 'bin_data' }, { Codec: 'bin_data' }, { Type: null, Codec: 'bin_data' }]) {
    Reflect.set(source, 'MediaStreams', [extra, ...reference.source.MediaStreams]);
    assert.equal(await readPlaylist(master), expectedMaster);
    const response = await fetch(`${origin}/Items/${item.Id}/PlaybackInfo`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ DeviceProfile: profile }) });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const [negotiated] = JSON.parse(body).MediaSources;
    assert.equal(negotiated.SupportsTranscoding, true);
    assert.match(negotiated.TranscodingUrl, /\/master\.m3u8\?/u);
    assert.deepEqual(negotiated.MediaStreams.map((stream: { Codec: unknown }) => stream.Codec), source.MediaStreams.map(stream => stream.Codec));
    assert.deepEqual(hlsPlan(source, options).streams.map(stream => stream.index), [0]);
  }
  source.MediaStreams = reference.source.MediaStreams;
  delete (source as Partial<typeof source>).Id;
  assert.equal(await readPlaylist(main), expectedMain);
  Reflect.set(source, 'Id', null);
  assert.equal(await readPlaylist(main), expectedMain);
  assert.deepEqual(errors, []);

  source.Id = item.Id;
  source.MediaStreams = [...reference.source.MediaStreams, null!];
  const invalid = await fetch(master);
  assert.equal(invalid.status, 502, await invalid.text());
  assert.deepEqual(errors, ["Cannot read properties of null (reading 'Type')"]);
});

test('HLS refuses to map a selected audio track without a stream index', () => {
  const audio = { ...reference.source.MediaStreams[0], Index: null };
  assert.throws(() => hlsPlan({ ...reference.source, MediaStreams: [audio] }, { MediaType: 'Audio', AudioCodec: 'copy' }),
    { code: 'not-supported' });
});

test('an independent audio fragment keeps its full seek and presentation offset past 24 hours', () => {
  const plan = { ...hlsPlan(reference.source, { MediaType: 'Audio', AudioCodec: 'copy', SegmentContainer: 'mp4' }),
    audioClipDuration: 30000000n, normalizeAudioTimeline: true };
  const args = hlsArguments('http://127.0.0.1:1/' + 'a'.repeat(64), plan, tmpdir(), 28801, 864030000000n,
    { threads: 0, version: '8.0', maxMuxingQueueSize: 2048 });
  assert.equal(args[args.indexOf('-ss') + 1], '86402.000000');
  assert.equal(args[args.lastIndexOf('-ss') + 1], '86403.000000');
  assert.equal(args[args.indexOf('-output_ts_offset') + 1], '86403.000000');
});

test('audio HLS uses native StreamBuilder URLs and chooses copy or encoding from the request', () => {
  for (const entry of reference.profiles) {
    const source = structuredClone(entry.source);
    negotiateSource(source, { Id: source.Id, MediaType: 'Audio' }, entry.profile, { ...entry.options,
      CanHls: (source, options) => { try { hlsPlan(source, options); return true; } catch { return false; } },
      DeviceId: 'remux-fixture', PlaySessionId: 'fixture-session', AccessToken: 'fixture-token' });
    const native = oracle.find(value => value.name === entry.name);
    assert.equal(source.SupportsTranscoding, true);
    assert.equal(fixtureValue(source, "TranscodingUrl"), native!.url + (entry.name === 'no-audio-copy' ? '&allowAudioStreamCopy=false' : ''), entry.name);
  }
  const plan = hlsPlan(reference.source, { MediaType: 'Audio', AudioStreamIndex: 1, SegmentContainer: 'mp4' });
  assert.equal(plan.audio!.Index, 0, 'The native audio request selects its first valid stream independently of AudioStreamIndex.');
  assert.equal(plan.segmentLength, 3);
  const args = hlsArguments('http://127.0.0.1:1/' + 'a'.repeat(64), plan, tmpdir(), 2, 60000000n, { threads: 0, version: '8.0', maxMuxingQueueSize: 2048 });
  assert.equal(args[args.indexOf('-ss') + 1], '00:00:06.000');
  assert.ok(args.includes('-vn')); assert.equal(args[args.indexOf('-codec:a:0') + 1], 'copy');
  for (const option of ['-fflags', '-start_at_zero', '-hls_segment_options', '-codec:v:0']) assert.ok(!args.includes(option));
  for (const [options, encoder] of [[{ AudioCodec: 'ac3' }, 'ac3'], [{ AudioBitRate: 128000 }, 'aac'],
    [{ AllowAudioStreamCopy: false }, 'aac'], [{ AudioChannels: 1 }, 'aac'], [{ AudioSampleRate: 48000 }, 'copy']] satisfies [unknown, unknown][]) {
    assert.equal(hlsPlan(reference.source, { MediaType: 'Audio', ...options }).audioOutput!.encoder, encoder);
  }
});
