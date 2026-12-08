import { requireFixture } from '../helpers/required-fixture.ts';
import { listeningPort } from '../helpers/listening-port.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { captureMediaProcess } from '../../src/media-execution/process.js';
import { refreshGuideTaskId } from '../../src/tasks/refresh-guide-task.js';
import { validationExecutable } from '../../tools/validation/paths.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { createTestRuntime } from '../helpers/runtime.ts';
import { until } from './fixtures/live-stream-session-runtime/scenario.mts';

export const requiredValidationServices = ['postgres'];
const discovery = declareFileTestResource('hdhomerun-discovery-65001', { enabled: Boolean(process.env.MEDIAMANAGER_TEST_POSTGRES) });

for (const channelType of ['TV', 'Radio']) test(`an opened ${channelType} channel negotiates and serves HLS from the original HTTP manifest`, {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 120000,
}, async t => discovery.run(async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-live-hls-playback-'));
  const radio = channelType === 'Radio';
  const codecs = radio ? ['aac'] : ['h264', 'aac'];
  const ffmpeg = validationExecutable('ffmpeg');
  const programDataPath = path.join(root, 'data'), cachePath = path.join(programDataPath, 'cache');
  const agent = 'Original HLS channel agent', requests: Array<{ path: undefined | string; agent: undefined | string }> = [] as Array<{ path: string | undefined; agent: string | undefined; }>, processes: Array<string[]> = [];
  const manifests = new Map([
    ['/channel/master.m3u8', '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=300000\nmedia/variant.m3u8\n'],
    ['/channel/media/variant.m3u8', '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.0,\n../segments/intro.ts?channel=1\n#EXT-X-ENDLIST\n'],
  ] satisfies [unknown, unknown][]);
  const segmentPath = '/channel/segments/intro.ts?channel=1';
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | undefined, runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined, server: http.Server<typeof http.IncomingMessage, typeof http.ServerResponse> | undefined, backend: string;
  try {
    const media = await captureMediaProcess(ffmpeg, [
      '-nostdin', '-v', 'error', ...(radio ? [] : ['-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=10:duration=4']),
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
      ...(radio ? [] : ['-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-g', '10', '-sc_threshold', '0']),
      '-c:a', 'aac', '-f', 'mpegts', 'pipe:1',
    ], { signal: t.signal, timeoutMs: 10000, maxOutputBytes: 1024 * 1024 });
    assert.equal(media.exitCode, 0, media.stderr.toString());
    assert.ok(media.stdout.length > 1880);
    server = http.createServer((request, response) => {
      if (radio && request.url!.startsWith('/edge/')) {
        const upstream = http.request(backend + request.url!.slice('/edge'.length),
          { method: request.method, headers: request.headers }, incoming => {
            response.writeHead(incoming.statusCode!, incoming.headers);
            incoming.pipe(response);
          });
        upstream.on('error', () => response.destroy());
        request.pipe(upstream);
        return;
      }
      requests.push({ path: request.url, agent: request.headers['user-agent'] });
      if (request.headers['user-agent'] !== agent) { response.writeHead(403).end(); return; }
      const manifest = manifests.get(request.url!);
      if (manifest) response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(manifest);
      else if (request.url === segmentPath) response.writeHead(200, { 'Content-Type': 'video/mp2t' }).end(media.stdout);
      else response.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const target = `http://127.0.0.1:${listeningPort(server)}/channel/master.m3u8`;
    await mkdir(cachePath, { recursive: true });
    await writeFile(path.join(cachePath, 'sd-countries.json'), '{"Controlled":[]}\n');
    const playlist = path.join(programDataPath, 'source.m3u');
    await writeFile(playlist, '#EXTM3U\n#EXTINF:-1 tvg-id="controlled-hls",HLS channel\n' + target + '\n');
    database = await createPostgresTestDatabase(null, 'live_hls');
    runtime = await createTestRuntime({ database, programDataPath, cachePath, configuration: { IsStartupWizardCompleted: true },
      networkConfiguration: { BaseUrl: radio ? '/media' : '' },
      serverId: 'live-hls-playback', mediaEncoderOptions: { startupFFmpegPath: ffmpeg },
      probeOptions: { timeoutMs: 15000 }, hlsOptions: { timeoutMs: 20000, onProcess: entry => processes.push(entry.args) } });
    await runtime.plugins.configure('m3u', { allowedPrivateOrigins: [new URL(target).origin] });
    const admin = await runtime.users.createUser({ Name: 'HLS administrator', Password: 'controlled' });
    const { Policy } = requireFixture(await runtime.users.getUser(admin.Id), 'persisted test user');
    await runtime.users.updatePolicy(admin.Id, { ...Policy, IsAdministrator: true, EnablePlaybackRemuxing: true,
      EnableAudioPlaybackTranscoding: radio, EnableVideoPlaybackTranscoding: false });
    backend = `http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
    const origin = radio ? new URL(target).origin : backend;
    const prefix = radio ? '/edge/media' : '';
    const headers = { Authorization: 'MediaBrowser Client="HLS Fixture", Device="HTTP", DeviceId="hls-fixture", Version="1"',
      'Content-Type': 'application/json' };
    const request = (route: string | URL, body?: unknown) => fetch(route instanceof URL ? route : new URL(prefix + route, origin), { headers, signal: t.signal,
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) });
    const success = async (route: string | URL, body?: { Username?: string; Pw?: string; Type?: string; Url?: string; UserAgent?: string; AllowStreamSharing?: boolean; TunerCount?: number; ItemId?: unknown; OpenToken?: unknown; DeviceProfile?: { TranscodingProfiles: unknown } }) => {
      const response = await request(route, body), text = await response.text();
      assert.equal(response.status, 200, text);
      return text;
    };
    const login = JSON.parse(await success('/Users/AuthenticateByName', { Username: admin.Name, Pw: 'controlled' }));
    headers.Authorization += `, Token="${login.AccessToken}"`;
    await success('/LiveTv/TunerHosts', { Type: 'm3u', Url: playlist, UserAgent: agent, AllowStreamSharing: true, TunerCount: 0 });
    const { channel } = await until(async () => ({
      task: await runtime!.tasks.get(refreshGuideTaskId),
      channel: JSON.parse(await success('/LiveTv/Channels?enableImages=false')).Items[0],
    }), (state) => state.task?.LastExecutionResult?.Status === 'Completed' && state.channel, 'M3U HLS channel', 60000);
    if (radio) {
      // M3U discovery defaults to TV. Persist the same radio kind that a native library import supplies.
      const record = await runtime.itemCreation!.getItemById(channel.Id);
      assert.ok(record);
      record.ChannelType = 'Radio';
      await runtime.itemCreation!.saveItems([record]);
      assert.equal((await runtime.library.getItemRecord(channel.Id)).MediaType, 'Audio');
    }
    const { MediaSources: [candidate] } = JSON.parse(await success(`/Items/${channel.Id}/PlaybackInfo`));
    const { MediaSource: opened } = JSON.parse(await success('/LiveStreams/Open', { ItemId: channel.Id, OpenToken: candidate.OpenToken,
      DeviceProfile: { TranscodingProfiles: [{ Type: radio ? 'Audio' : 'Video', Context: 'Streaming', Protocol: 'hls', Container: 'ts',
        ...(radio ? {} : { VideoCodec: 'h264' }), AudioCodec: 'aac', SegmentLength: 1 }] } }));
    assert.equal(opened.Container, 'hls');
    assert.equal(opened.Path, target);
    assert.equal(opened.SupportsDirectPlay, false);
    assert.equal(opened.SupportsDirectStream, false);
    assert.equal(opened.SupportsTranscoding, true);
    assert.deepEqual(opened.MediaStreams.map((stream: { Codec: unknown }) => stream.Codec), codecs);
    assert.equal(runtime.liveStreams!.hasByteReader(opened.LiveStreamId), false);
    const masterUrl = new URL(prefix + opened.TranscodingUrl, origin);
    assert.match(masterUrl.pathname.slice(prefix.length), radio ? /^\/audio\//iu : /^\/videos\//iu);
    const uri = (text: string) => text.split(/\r?\n/u).find((line) => line && !line.startsWith('#'));
    const variant = new URL(uri(await success(masterUrl))!, masterUrl);
    assert.match(variant.pathname, /\/live\.m3u8$/u);
    assert.equal(variant.searchParams.get('LiveStreamId'), opened.LiveStreamId);
    assert.equal(variant.searchParams.get('ApiKey'), login.AccessToken);
    assert.equal(variant.origin, origin);
    const itemPath = masterUrl.pathname.split('/').at(-2);
    assert.equal(variant.pathname.toLowerCase(), `${prefix}/videos/${itemPath}/live.m3u8`);
    const eventResponse = await fetch(variant, { signal: t.signal });
    const event = await eventResponse.text();
    assert.equal(eventResponse.status, 200, event);
    assert.match(event, /#EXT-X-PLAYLIST-TYPE:EVENT/u);
    const segmentUrl = new URL(uri(event)!, variant);
    if (radio) {
      assert.equal(segmentUrl.origin, origin);
      assert.ok(segmentUrl.pathname.startsWith(`${prefix}/Videos/${itemPath}/hls/`));
      const nestedUrl = new URL('stream.m3u8', segmentUrl);
      const nested = await success(nestedUrl);
      assert.equal(new URL(uri(nested)!, nestedUrl).href, segmentUrl.href);
      for (const route of ['/Audio/{itemId}/live.m3u8', '/Audio/{itemId}/hls/{playlistId}/stream.m3u8',
        '/Audio/{itemId}/hls/{playlistId}/{segmentId}.{segmentContainer}']) {
        assert.ok(!runtime.implementedRoutes.includes('GET ' + route), route);
      }
      for (const url of [variant, nestedUrl, segmentUrl]) {
        const audio = new URL(url);
        audio.pathname = audio.pathname.replace('/Videos/', '/Audio/');
        const unavailable = await request(audio);
        assert.equal(unavailable.status, 404, audio.pathname);
        await unavailable.arrayBuffer();
      }
    }
    const segment = radio ? await fetch(segmentUrl, { signal: t.signal }) : await request(segmentUrl);
    assert.equal(segment.status, 200);
    const bytes = Buffer.from(await segment.arrayBuffer());
    assert.ok(bytes.length > 1880 && bytes.length % 188 === 0 && bytes[0] === 0x47);
    const downloaded = path.join(root, 'delivered.ts');
    await writeFile(downloaded, bytes);
    const checked = await captureMediaProcess(validationExecutable('ffprobe'),
      ['-v', 'error', '-show_entries', 'stream=codec_name,channels,sample_rate', '-of', 'json', downloaded],
      { signal: t.signal, timeoutMs: 10000, maxOutputBytes: 10000 });
    assert.equal(checked.exitCode, 0, checked.stderr.toString());
    const { streams } = JSON.parse(checked.stdout.toString('utf8'));
    assert.deepEqual(streams.map((stream: { codec_name: unknown }) => stream.codec_name), codecs);
    if (radio) {
      assert.equal(variant.searchParams.get('AudioCodec'), 'aac');
      assert.equal(streams[0].channels, 1);
      assert.equal(streams[0].sample_rate, '44100');
      const pcm = await captureMediaProcess(ffmpeg, ['-nostdin', '-v', 'error', '-i', downloaded, '-map', '0:a:0',
        '-t', '0.5', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'], { signal: t.signal, timeoutMs: 10000, maxOutputBytes: 16000 });
      assert.equal(pcm.exitCode, 0, pcm.stderr.toString());
      const start = 800, end = pcm.stdout.length / 2;
      assert.ok(end - start >= 1600);
      let peak = 0, risingCrossings = 0;
      for (let index = start; index < end; index++) {
        const sample = pcm.stdout.readInt16LE(index * 2);
        peak = Math.max(peak, Math.abs(sample));
        if (sample > 0 && pcm.stdout.readInt16LE((index - 1) * 2) <= 0) risingCrossings++;
      }
      assert.ok(peak > 1000, 'The delivered radio should contain audible samples.');
      const frequency = risingCrossings * 8000 / (end - start);
      assert.ok(Math.abs(frequency - 440) < 10, 'The radio source played at ' + frequency + ' Hz.');
    }
    for (const location of [...manifests.keys(), segmentPath]) {
      assert.ok(requests.filter(entry => entry.path === location).length >= 2, location + ' must be probed and encoded.');
    }
    assert.ok(requests.every(entry => entry.agent === agent));
    assert.equal(processes.length, 1);
    if (radio) {
      const audioFlag = processes[0].indexOf('-codec:a:0');
      assert.ok(audioFlag >= 0);
      assert.ok(['aac', 'libfdk_aac', 'aac_at'].includes(processes[0][audioFlag + 1]));
    }
    assert.ok(!processes[0].includes('-headers'), 'Live HTTP HLS must scope RequiredHttpHeaders in the bridge instead of passing raw headers to FFmpeg.');
    assert.equal(processes[0][processes[0].indexOf('-protocol_whitelist') + 1], 'http,tcp');
    assert.ok(processes[0].includes('[private source]'));
  } finally {
    await runtime?.close();
    if (database) await dropPostgresTestDatabase(database);
    if (server?.listening) await new Promise<Error | undefined>(resolve => { server!.closeAllConnections(); server!.close(resolve); });
    await rm(root, { recursive: true, force: true });
  }
}));
