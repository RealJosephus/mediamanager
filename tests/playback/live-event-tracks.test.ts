import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { captureMediaProcess } from '../../src/media-execution/process.js';
import { refreshGuideTaskId } from '../../src/tasks/refresh-guide-task.js';
import { validationExecutable } from '../../tools/validation/paths.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { listeningPort } from '../helpers/listening-port.ts';
import { requireFixture } from '../helpers/required-fixture.ts';
import { createTestRuntime } from '../helpers/runtime.ts';
import { until } from './fixtures/live-stream-session-runtime/scenario.mts';

export const requiredValidationServices = ['postgres'];
const discovery = declareFileTestResource('hdhomerun-discovery-65001', { enabled: Boolean(process.env.MEDIAMANAGER_TEST_POSTGRES) });
const entries = (playlist: string) => playlist.split(/\r?\n/u).filter(line => line && !line.startsWith('#'));

test('a tuned MPEG-TS event survives track discovery and can switch audio without reopening the tuner', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 150000,
}, async t => discovery.run(async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-tuned-event-'));
  const programDataPath = path.join(root, 'data'), cachePath = path.join(programDataPath, 'cache');
  const ffmpeg = validationExecutable('ffmpeg');
  const encode = (args: string[]) => captureMediaProcess(ffmpeg, ['-nostdin', '-v', 'error', ...args],
    { signal: t.signal, timeoutMs: 30000, maxOutputBytes: 16 * 1024 * 1024 });
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | undefined;
  let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  const tuner = createServer();
  try {
    const media = await encode(['-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=10:duration=120',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=120', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=120',
      '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1',
      '-g', '10', '-sc_threshold', '0', '-c:a', 'aac', '-disposition:a:0', 'default', '-f', 'mpegts', 'pipe:1']);
    assert.equal(media.exitCode, 0, media.stderr.toString());
    assert.ok(media.stdout.length > 20000 && media.stdout.length % 188 === 0);
    let opens = 0, closes = 0;
    tuner.listen(0, '127.0.0.1');
    await once(tuner, 'listening');
    const endpoint = 'http://127.0.0.1:' + listeningPort(tuner);
    tuner.on('request', (request, response) => {
      if (request.url === '/channels.m3u') {
        response.end('#EXTM3U\n#EXTINF:-1 tvg-id="event",Concert\n' + endpoint + '/concert.ts\n');
        return;
      }
      if (request.url !== '/concert.ts') { response.writeHead(404).end(); return; }
      response.setHeader('Content-Type', 'video/mp2t');
      if (request.method === 'HEAD') { response.end(); return; }
      opens++;
      // Keep delivering new transport packets after the first probe and
      // leave the input open until the playback session closes it.
      const step = 188 * Math.ceil(media.stdout.length / (120 * 188));
      let offset = 0;
      const timer = setInterval(() => {
        if (offset >= media.stdout.length || response.writableNeedDrain) return;
        response.write(media.stdout.subarray(offset, offset + step));
        offset += step;
      }, 250);
      response.once('close', () => { clearInterval(timer); closes++; });
    });
    await mkdir(cachePath, { recursive: true });
    await writeFile(path.join(cachePath, 'sd-countries.json'), '{"Controlled":[]}\n');
    database = await createPostgresTestDatabase(null, 'tuned_event');
    const launches: string[][] = [];
    runtime = await createTestRuntime({ database, programDataPath, cachePath, configuration: { IsStartupWizardCompleted: true },
      serverId: 'live-event-tracks', mediaEncoderOptions: { startupFFmpegPath: ffmpeg },
      probeOptions: { timeoutMs: 20000 }, hlsOptions: { timeoutMs: 25000, onProcess: entry => launches.push(entry.args) } });
    const admin = await runtime.users.createUser({ Name: 'Concert viewer', Password: 'controlled' });
    const { Policy } = requireFixture(await runtime.users.getUser(admin.Id), 'concert viewer');
    await runtime.users.updatePolicy(admin.Id, { ...Policy, IsAdministrator: true, EnablePlaybackRemuxing: true });
    const origin = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(row => row.scheme === 'http')!.port;
    const headers = { Authorization: 'MediaBrowser Client="Concert", Device="HTTP", DeviceId="tuned", Version="1"',
      'Content-Type': 'application/json' };
    const request = async (route: string | URL, body?: unknown, expected = 200, client = headers, method = body === undefined ? 'GET' : 'POST') => {
      const response = await fetch(new URL(route, origin), { signal: t.signal, headers: client, method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (response.status !== expected) assert.fail('Unexpected ' + response.status + ' from ' + new URL(response.url).pathname + ': ' + await response.text());
      return response;
    };
    const login = await (await request('/Users/AuthenticateByName', { Username: admin.Name, Pw: 'controlled' })).json();
    headers.Authorization += ', Token="' + login.AccessToken + '"';
    await (await request('/LiveTv/TunerHosts', { Type: 'm3u', Url: endpoint + '/channels.m3u', TunerCount: 3 })).arrayBuffer();
    const { channel } = await until(async () => ({
      task: await runtime!.tasks.get(refreshGuideTaskId),
      channel: (await (await request('/LiveTv/Channels?enableImages=false')).json()).Items[0],
    }), state => state.task?.LastExecutionResult?.Status === 'Completed' && state.channel, 'M3U concert channel', 60000);
    const MaxStreamingBitrate = 2147483647;
    const profile = { Context: 'Streaming', Protocol: 'hls', Container: 'ts', AudioCodec: 'aac', SegmentLength: 3 };
    const negotiation = { UserId: login.User.Id, EnableDirectPlay: false, EnableDirectStream: true, MaxStreamingBitrate,
      DeviceProfile: { MaxStreamingBitrate, DirectPlayProfiles: [],
        TranscodingProfiles: [{ ...profile, Type: 'Video', VideoCodec: 'h264' }, { ...profile, Type: 'Audio' }] } };
    const { PlaySessionId, MediaSources: [candidate] } = await (await request('/Items/' + channel.Id + '/PlaybackInfo',
      { ...negotiation, AutoOpenLiveStream: false })).json();
    assert.ok(PlaySessionId && candidate.RequiresOpening && candidate.OpenToken && !candidate.LiveStreamId);
    assert.equal(opens, 0);
    const { MediaSource: source } = await (await request('/LiveStreams/Open',
      { ...negotiation, ItemId: channel.Id, PlaySessionId, OpenToken: candidate.OpenToken })).json();
    const { LiveStreamId } = source;
    assert.ok(LiveStreamId && source.SupportsTranscoding && source.TranscodingUrl && runtime.liveStreams!.hasByteReader(LiveStreamId));
    assert.deepEqual(source.MediaStreams.map((row: { Index: number }) => row.Index), [-1, -1]);
    const master = new URL(source.TranscodingUrl, origin);
    assert.equal(master.searchParams.get('MediaSourceId'), source.Id);
    assert.equal(master.searchParams.get('PlaySessionId'), PlaySessionId);
    assert.equal(master.searchParams.get('LiveStreamId'), LiveStreamId);
    const variant = new URL(entries(await (await request(master)).text())[0], master);
    const playlist = async (url: URL) => {
      const value = await (await request(url)).text();
      assert.match(value, /#EXT-X-PLAYLIST-TYPE:EVENT/u);
      assert.doesNotMatch(value, /#EXT-X-ENDLIST/u);
      return entries(value);
    };
    const first = await playlist(variant);
    assert.ok(first.length >= 3);
    const playing = { ItemId: channel.Id, PlaySessionId, MediaSourceId: source.Id, LiveStreamId, PlayMethod: 'Transcode' };
    await request('/Sessions/Playing', { ...playing, PositionTicks: 0 }, 204);
    // Both clients use the same account on other devices. Emby sends the
    // selection in the query and only the profile and token in the body.
    const join = async (emby: boolean) => {
      const name = emby ? 'Emby Web' : 'Jellyfin Web', prefix = emby ? '/emby' : '';
      const client = { ...headers, Authorization: 'MediaBrowser Client="' + name + '", Device="HTTP", DeviceId="' +
        (emby ? 'tablet' : 'lounge') + '", Version="1"' };
      const call = (path: string, body?: unknown, expected = 200) => request(prefix + path, body, expected, client, 'POST');
      const user = await (await call('/Users/AuthenticateByName', { Username: admin.Name, Pw: 'controlled' })).json();
      client.Authorization += ', Token="' + user.AccessToken + '"';
      const { DeviceProfile, UserId } = negotiation;
      const selection = emby ? '?' + new URLSearchParams({ UserId, IsPlayback: 'true', AutoOpenLiveStream: 'false',
        EnableDirectPlay: 'false', EnableDirectStream: 'true', MaxStreamingBitrate: String(MaxStreamingBitrate) }) : '';
      const info = await (await call('/Items/' + channel.Id + '/PlaybackInfo' + selection,
        emby ? { DeviceProfile } : { ...negotiation, AutoOpenLiveStream: false })).json();
      const { OpenToken } = info.MediaSources[0];
      assert.ok(OpenToken && info.PlaySessionId && info.PlaySessionId !== PlaySessionId);
      const ids = { UserId, ItemId: channel.Id, PlaySessionId: info.PlaySessionId };
      const options = emby ? '?' + new URLSearchParams({ ...ids, StartTimeTicks: '0', EnableDirectPlay: 'false' }) : '';
      const { MediaSource } = await (await call('/LiveStreams/Open' + options,
        emby ? { DeviceProfile, OpenToken } : { ...negotiation, ...ids, OpenToken })).json();
      assert.equal(MediaSource.LiveStreamId, LiveStreamId);
      assert.equal(MediaSource.Id, source.Id);
      assert.equal(MediaSource.Path, source.Path);
      const url = new URL(MediaSource.TranscodingUrl, origin);
      assert.match(url.pathname, /\/master\.m3u8$/iu);
      assert.equal(url.searchParams.get('PlaySessionId'), info.PlaySessionId);
      assert.equal(url.searchParams.get('LiveStreamId'), LiveStreamId);
      assert.ok(url.searchParams.get(emby ? 'api_key' : 'ApiKey') === user.AccessToken);
      return { call, playing: { ...playing, PlaySessionId: info.PlaySessionId, PositionTicks: 0 } };
    };
    const tablet = await join(true), lounge = await join(false);
    assert.equal(runtime.liveStreams!.snapshot()[0].ConsumerCount, 3);
    // The tablet abandons its player before reading. The newest owner must
    // still be able to start and stop even if the tablet repeats Close.
    for (let attempt = 0; attempt < 2; attempt++) {
      await tablet.call('/LiveStreams/Close?LiveStreamId=' + encodeURIComponent(LiveStreamId), undefined, 204);
      assert.equal(runtime.liveStreams!.snapshot()[0].ConsumerCount, 2);
    }
    await lounge.call('/Sessions/Playing', lounge.playing, 204);
    await lounge.call('/Sessions/Playing/Stopped', lounge.playing, 204);
    assert.equal(runtime.liveStreams!.snapshot()[0].ConsumerCount, 1);
    assert.equal(opens, 1);
    assert.equal(closes, 0);
    const inspect = async () => (await request('/LiveStreams/MediaInfo', { LiveStreamId })).json();
    const [info, concurrent] = await Promise.all([inspect(), inspect()]);
    for (const result of [info, concurrent]) {
      assert.equal(result.LiveStreamId, LiveStreamId);
      assert.equal(result.Id, source.Id);
      assert.deepEqual(result.MediaStreams.map((row: { Index: number; Codec: string }) => [row.Index, row.Codec]),
        [[0, 'h264'], [1, 'aac'], [2, 'aac']]);
    }
    const extended = await until(async () => {
      await delay(150, undefined, { signal: t.signal });
      const next = await playlist(variant);
      assert.deepEqual(next.slice(0, first.length), first);
      return next;
    }, list => list.length > first.length, 'new segments on the original timeline');
    assert.equal(launches.length, 1);
    const decode = async (segment: string, frequency: number) => {
      const file = path.join(root, frequency + '.ts'), frames = file + '.md5';
      const bytes = Buffer.from(await (await request(new URL(segment, variant))).arrayBuffer());
      assert.ok(bytes.length > 1880 && bytes.length % 188 === 0 && bytes[0] === 0x47);
      await writeFile(file, bytes);
      const result = await encode(['-i', file, '-map', '0:v:0', '-t', '1', '-threads', '1', '-f', 'framemd5', frames,
        '-map', '0:a:0', '-t', '0.5', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1']);
      assert.equal(result.exitCode, 0, result.stderr.toString());
      assert.ok((await readFile(frames, 'utf8')).split(/\r?\n/u).filter(line => /^0\s*,/u.test(line)).length >= 3);
      const start = 800, end = result.stdout.length / 2;
      assert.ok(end - start >= 1600);
      let rising = 0;
      for (let i = start; i < end; i++) if (result.stdout.readInt16LE(i * 2) > 0 && result.stdout.readInt16LE(i * 2 - 2) <= 0) rising++;
      assert.ok(Math.abs(rising * 8000 / (end - start) - frequency) < 12, 'The segment used the wrong audio track.');
    };
    await decode(extended.at(-1)!, 440);
    const alternative = new URL(variant);
    alternative.searchParams.set('AudioStreamIndex', '2');
    const switched = await playlist(alternative);
    assert.notEqual(switched[0], first[0]);
    await decode(switched.at(-1)!, 880);
    assert.equal(launches.length, 2);
    assert.equal(closes, 0);
    await request('/Sessions/Playing/Progress', { ...playing, AudioStreamIndex: 2, PositionTicks: 30000000 }, 204);
    await request('/Sessions/Playing/Stopped', { ...playing, PositionTicks: 30000000 }, 204);
    await until(() => closes === 1 && !runtime!.liveStreams!.snapshot().length && !runtime!.hls!.hasJob(PlaySessionId),
      Boolean, 'release of the tuned event');
    await (await request('/LiveStreams/MediaInfo', { LiveStreamId }, 404)).arrayBuffer();
    assert.equal(opens, 1);
  } finally {
    await runtime?.close();
    if (database) await dropPostgresTestDatabase(database);
    tuner.closeAllConnections();
    if (tuner.listening) await new Promise(resolve => tuner.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}));
