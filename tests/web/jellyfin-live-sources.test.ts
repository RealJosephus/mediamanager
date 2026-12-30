import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { refreshGuideTaskId } from '../../src/tasks/refresh-guide-task.js';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { listeningPort } from '../helpers/listening-port.ts';
import { runMediaTool } from '../helpers/media-tool.ts';
import { administrator, selectDashboardFile } from './fixtures/dashboard/administrator.mts';
import { observeHlsPlayback } from './fixtures/hls-playback.mts';
import { configureLiveTv, prepareOriginal, serveOriginal, until } from './fixtures/live-tv/scenario.mts';

export const requiredValidationServices = ['postgres', 'currentNativeSqlite', 'jellyfinWeb', 'browser'];
const discovery = declareFileTestResource('hdhomerun-discovery-65001');

test('Jellyfin Web stops a growing recording in an existing library and keeps the captured video',
  { timeout: 240000 }, t => discovery.run(async () => {
    let phase = 'prepare a recording in a library with filesystem watching disabled';
    const deletes: string[] = [];
    const nativeEvents: string[] = [];
    t.after(() => t.diagnostic(JSON.stringify({ phase, deletes })));
    const { fixture, client, page, userRequest, check, runtimeFailures } = await administrator(t, async server => {
      const current = await server.administratorRequest('/Users/' + server.userId);
      assert.equal(current.status, 200);
      const { Policy } = await current.json();
      const grant = await server.administratorRequest('/Users/' + server.userId + '/Policy', {
        method: 'POST', body: { ...Policy, EnableContentDownloading: true, EnableLiveTvAccess: true, EnableLiveTvManagement: true },
      });
      assert.equal(grant.status, 204);
    }, true, tab => tab.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
      const { MessageType } = JSON.parse(String(payload));
      if (/^(?:RecordingStarted|RecordingEnded|TimerCreated|TimerCancelled)$/u.test(MessageType)) nativeEvents.push(MessageType);
    })));
    const movie = fixture.media?.item;
    assert.ok(movie?.Path);
    const directory = path.dirname(path.dirname(movie.Path));
    const bytes = await runMediaTool('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', movie.Path,
      '-t', '18', '-map', '0:v:0', '-map', '0:a:0', '-vf', 'scale=320:-2,fps=20',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-g', '20', '-sc_threshold', '0',
      '-c:a', 'aac', '-f', 'mpegts', 'pipe:1'], [], t.signal);
    assert.ok(bytes.length > 20000 && bytes.length % 188 === 0 && bytes[0] === 0x47);
    const name = 'Recording channel';
    const split = Math.floor(bytes.length * 0.7 / 188) * 188;
    const resume = Promise.withResolvers<void>();
    let connections = 0;
    const source = createServer((request, response) => {
      if (request.url === '/channels.m3u') {
        response.setHeader('Content-Type', 'audio/x-mpegurl');
        response.end('#EXTM3U\n#EXTINF:-1 tvg-id="web-original" tvg-chno="1",' + name + '\n' + origin + '/stream.ts\n');
        return;
      }
      if (request.url !== '/stream.ts') { response.writeHead(404).end(); return; }
      response.setHeader('Content-Type', 'video/mp2t');
      if (request.method === 'HEAD') { response.end(); return; }
      connections++;
      response.once('close', () => { connections--; });
      response.write(bytes.subarray(0, split));
      void resume.promise.then(() => { if (!response.destroyed) response.write(bytes.subarray(split)); });
    });
    await new Promise<void>((resolve, reject) => source.once('error', reject).listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve, reject) => {
      source.close(error => error ? reject(error) : resolve());
      source.closeAllConnections();
    }));
    const origin = 'http://127.0.0.1:' + listeningPort(source);
    const read = async (endpoint: string) => {
      const result = await userRequest(endpoint);
      assert.equal(result.status, 200, endpoint);
      return result.json();
    };
    const config = '/System/Configuration/livetv';
    assert.equal((await fixture.administratorRequest(config, { method: 'POST', body: {
      ...await read(config), RecordingPath: directory, MediaLocationsCreated: [], EnableRecordingSubfolders: false,
    } })).status, 204);
    const channel = await configureLiveTv(fixture, { origin, name }, {});
    phase = 'connect an independent Emby recording monitor';
    const monitorLogin = await fetch(fixture.origin + '/Users/AuthenticateByName', {
      method: 'POST', signal: t.signal, headers: {
        Authorization: 'MediaBrowser Client="Emby Web", Device="Web", DeviceId="recording-monitor", Version="4.9.1.0"',
        'Content-Type': 'application/json',
      }, body: JSON.stringify({ Username: fixture.username, Pw: fixture.password }),
    });
    assert.equal(monitorLogin.status, 200);
    const { AccessToken } = await monitorLogin.json();
    assert.ok(AccessToken);
    fixture.secrets.add(AccessToken);
    const monitor = new WebSocket(fixture.origin.replace(/^http/u, 'ws') + '/embywebsocket?api_key=' + encodeURIComponent(AccessToken));
    t.after(() => monitor.terminate());
    const events: unknown[] = [];
    const ready = Promise.withResolvers<void>();
    monitor.on('error', ready.reject);
    monitor.on('message', data => {
      const { MessageType, Data } = JSON.parse(data.toString());
      if (MessageType === 'ForceKeepAlive') {
        monitor.send(JSON.stringify({ MessageType: 'KeepAlive' }));
        ready.resolve();
      }
      if (MessageType === 'RecordingStarted' || MessageType === 'RecordingEnded') events.push([MessageType, Data]);
    });
    await ready.promise;
    phase = 'record the current guide program without running a manual library scan';
    const timer = await read('/LiveTv/Timers/Defaults?ProgramId=' + channel.listing.Id);
    assert.equal(timer.ProgramId, channel.listing.Id);
    assert.equal((await fixture.administratorRequest('/LiveTv/Timers', { method: 'POST', body: timer })).status, 204);
    const activeList = '/LiveTv/Recordings?IsInProgress=true&Fields=CanDownload&EnableImages=false';
    const entry = await until(async () => (await read(activeList)).Items[0],
      item => !!item?.TimerId, 'the active file in the existing movie library');
    assert.equal(entry.Type, 'Recording');
    assert.equal(entry.Status, 'InProgress');
    assert.equal(entry.ChannelName, name);
    assert.equal(entry.CanDownload, false);
    assert.equal(entry.RunTimeTicks, undefined);
    const timerPath = '/LiveTv/Timers/' + entry.TimerId;
    const linked = await read(timerPath);
    assert.equal(linked.ChannelId, channel.Id);
    assert.equal(linked.ProgramId, channel.listing.Id);
    assert.equal(linked.Status, 'InProgress');
    assert.notEqual(entry.Id, linked.Id);
    assert.ok(entry.ServerId && connections > 0);
    await until(() => events.length, count => count > 0, 'Emby recording discovery');
    assert.deepEqual(events, [['RecordingStarted', { TimerId: linked.Id }]]);

    phase = 'resolve the Emby Web live playback menu without changing native recording queries';
    const activeFor = async (id: string, client: 'Emby Web' | 'Jellyfin Web' = 'Emby Web') => {
      const response = await fixture.administratorRequest((client === 'Emby Web' ? '/emby' : '') + activeList +
        '&TimerId=' + encodeURIComponent(id), { client });
      assert.equal(response.status, 200);
      const page = await response.json();
      assert.equal(page.TotalRecordCount, page.Items.length);
      return page.Items.map((item: { Id: string; TimerId: string }) => [item.Id, item.TimerId]);
    };
    assert.deepEqual(await activeFor(linked.Id), [[entry.Id, linked.Id]]);
    assert.deepEqual(await activeFor(linked.ProgramId), []);
    assert.deepEqual(await activeFor(linked.ProgramId, 'Jellyfin Web'), [[entry.Id, linked.Id]]);

    phase = 'discover a live source and read through a growing file without opening a second tuner';
    const info = '/Items/' + entry.Id + '/PlaybackInfo';
    const playback = await read(info);
    assert.equal(playback.MediaSources.length, 1);
    const detailSources = (await read('/LiveTv/Recordings/' + entry.Id)).MediaSources;
    assert.ok(detailSources.length > 0);
    assert.ok(detailSources.every((source: { Type: string }) => source.Type === 'Placeholder'));
    // The dynamic playback probe must not persist a partial scan on the library item.
    assert.equal(detailSources[0].RunTimeTicks, undefined);
    assert.deepEqual(detailSources[0].MediaStreams, []);
    const live = playback.MediaSources.find((source: { IsInfiniteStream?: boolean }) => source.IsInfiniteStream);
    assert.ok(live?.Id && live.Id !== entry.Id);
    assert.equal(live.Id, linked.ExternalId);
    assert.equal(live.Protocol, 'File');
    assert.equal(live.EncoderProtocol, 'Http');
    assert.equal(new URL(live.EncoderPath).pathname, '/LiveTv/LiveRecordings/' + live.Id + '/stream');
    assert.equal(live.SupportsDirectPlay, false);
    assert.equal(live.RequiresOpening, false);
    assert.equal(live.RequiresClosing, false);
    assert.equal(live.BufferMs, 0);
    assert.equal(live.RunTimeTicks, undefined);
    assert.ok(live.MediaStreams.some((stream: { Type: string }) => stream.Type === 'Video'));
    assert.ok(live.MediaStreams.some((stream: { Type: string }) => stream.Type === 'Audio'));
    const session = new URLSearchParams({ DeviceId: 'web-recording-viewer', PlaySessionId: randomUUID().replaceAll('-', '') });
    const query = new URLSearchParams({ MediaSourceId: live.Id, VideoCodec: 'h264', AudioCodec: 'aac', SegmentContainer: 'ts',
      ...Object.fromEntries(session) });
    const master = await userRequest('/Videos/' + entry.Id + '/master.m3u8?' + query);
    assert.equal(master.status, 200);
    const firstUri = async (result: Response, isMaster = false) => {
      const text = await result.text();
      assert.equal(result.status, 200);
      assert.match(text, /^#EXTM3U/mu);
      if (isMaster) assert.match(text, /^live\.m3u8\?/mu);
      else assert.match(text, /^#EXT-X-PLAYLIST-TYPE:EVENT/mu);
      const uri = text.split(/\r?\n/u).find(line => line && !line.startsWith('#'));
      assert.ok(uri);
      return new URL(uri, result.url);
    };
    const variant = await firstUri(master, true);
    assert.equal(variant.searchParams.get('MediaSourceId'), live.Id);
    const watching = await userRequest('/Videos/' + entry.Id + '/stream.ts?Static=true&MediaSourceId=' + live.Id);
    assert.equal(watching.status, 200);
    assert.equal(watching.headers.get('content-type'), 'video/mp2t');
    const reader = watching.body!.getReader();
    let received = 0;
    async function readThrough(end: number) {
      while (received < end) {
        const { done, value } = await reader.read();
        assert.ok(!done && value);
        assert.deepEqual(Buffer.from(value), bytes.subarray(received, received + value.length));
        received += value.length;
      }
      assert.equal(received, end);
    }
    await readThrough(split);
    resume.resolve();
    await readThrough(bytes.length);
    assert.equal(connections, 1);

    phase = 'decode a live HLS segment and release only the playback session';
    const segmentUrl = await firstUri(await userRequest(variant.href));
    const segment = await userRequest(segmentUrl.href);
    assert.equal(segment.status, 200);
    const payload = Buffer.from(await segment.arrayBuffer());
    assert.ok(payload.length > 1880 && payload.length % 188 === 0 && payload[0] === 0x47);
    const sample = path.join(path.dirname(directory), 'recording-segment.ts');
    await writeFile(sample, payload);
    const probe = await runMediaTool('ffprobe', ['-v', 'error', '-count_frames',
      '-show_entries', 'stream=codec_name,nb_read_frames', '-of', 'json', sample], [], t.signal);
    const { streams } = JSON.parse(probe.toString('utf8'));
    for (const codec of ['h264', 'aac']) assert.ok(streams.some((stream: { codec_name: string; nb_read_frames: string }) =>
      stream.codec_name === codec && Number(stream.nb_read_frames) > 0));
    assert.equal((await userRequest('/Videos/ActiveEncodings?' + session, { method: 'DELETE' })).status, 204);
    assert.equal((await read(timerPath)).Status, 'InProgress');
    assert.equal(connections, 1);

    phase = 'decode copied AAC and H.264 in fragmented MP4 while the recorder keeps writing';
    const webSession = new URLSearchParams(session);
    webSession.set('PlaySessionId', randomUUID().replaceAll('-', ''));
    const webQuery = new URLSearchParams({ ...Object.fromEntries(query), ...Object.fromEntries(webSession),
      SegmentContainer: 'mp4', SegmentLength: '3', MinSegments: '1' });
    const webVariant = await firstUri(await userRequest('/Videos/' + entry.Id + '/master.m3u8?' + webQuery), true);
    const webResponse = await userRequest(webVariant.href);
    const manifest = await webResponse.text();
    assert.equal(webResponse.status, 200, manifest);
    assert.match(manifest, /^#EXT-X-PLAYLIST-TYPE:EVENT/mu);
    assert.doesNotMatch(manifest, /#EXT-X-ENDLIST/u);
    const init = manifest.match(/^#EXT-X-MAP:URI="([^"]+)"/mu)?.[1];
    const fragment = manifest.split(/\r?\n/u).find(line => line && !line.startsWith('#'));
    assert.ok(init && fragment);
    const chunks: Buffer[] = [];
    for (const part of [init, fragment]) {
      const current = await userRequest(new URL(part, webVariant).href);
      assert.equal(current.status, 200);
      chunks.push(Buffer.from(await current.arrayBuffer()));
    }
    const mp4 = path.join(path.dirname(directory), 'recording-segment.mp4');
    await writeFile(mp4, Buffer.concat(chunks));
    const decoded = await runMediaTool('ffprobe', ['-v', 'error', '-count_frames',
      '-show_entries', 'stream=codec_name,nb_read_frames', '-of', 'json', mp4], [], t.signal);
    for (const codec of ['h264', 'aac']) assert.ok(JSON.parse(decoded.toString('utf8')).streams.some(
      (row: { codec_name: string; nb_read_frames: string }) => row.codec_name === codec && Number(row.nb_read_frames) > 0), codec);
    assert.equal((await userRequest('/Videos/ActiveEncodings?' + webSession, { method: 'DELETE' })).status, 204);
    assert.equal((await read(timerPath)).Status, 'InProgress');
    assert.equal(connections, 1);

    const verifyUnmatchedSession = async (source: string) => {
      const body = { ItemId: entry.Id, MediaSourceId: source, PlaylistItemId: 'stale-' + source, PlayMethod: 'DirectPlay',
        CanSeek: false, PositionTicks: 0, IsPaused: true };
      const post = async (suffix: string) => {
        const result = await userRequest('/Sessions/Playing' + suffix, { method: 'POST', body });
        assert.equal(result.status, 204, await result.text());
      };
      await post('');
      try {
        const session = (await read('/Sessions')).find((row: { PlaylistItemId?: string }) => row.PlaylistItemId === body.PlaylistItemId);
        assert.equal(session.NowPlayingItem.Id, entry.Id);
        assert.equal(session.PlayState.MediaSourceId, source);
        assert.equal(session.NowPlayingItem.MediaStreams, undefined);
      } finally { await post('/Stopped'); }
    };
    phase = 'reject the tracks of an unrelated recording source';
    await verifyUnmatchedSession('f'.repeat(32));

    phase = 'play the recording from the unmodified Web detail';
    const playlists: Record<string, string>[] = [];
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.origin === fixture.origin && url.pathname.endsWith('/live.m3u8')) {
        playlists.push(Object.fromEntries([...url.searchParams].filter(([key, value]) =>
          /^(?:VideoCodec|AudioCodec|VideoBitRate|AudioBitRate|VideoStreamIndex|AudioStreamIndex|SubtitleStreamIndex|SegmentContainer|SegmentLength|MinSegments|StartTimeTicks|AllowVideoStreamCopy|AllowAudioStreamCopy|RequireAvc|TranscodeReasons)$/iu.test(key)
          && /^[a-z0-9,._-]{1,160}$/iu.test(value))));
      }
      if (url.origin === fixture.origin && request.method() === 'DELETE' && url.pathname !== '/Videos/ActiveEncodings') {
        deletes.push(url.pathname);
      }
    });
    await page.goto(client.origin + '/index.html#/details?id=' + entry.Id + '&serverId=' + entry.ServerId);
    const detail = page.locator('#itemDetailPage:visible');
    const stop = detail.locator('.btnCancelTimer:visible');
    await stop.waitFor();
    assert.equal(await detail.locator('.btnDownload:visible').count(), 0);
    assert.equal(await detail.locator('.selectSource option').count(), 0);
    const posted = (endpoint: string) => page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === fixture.origin && url.pathname === endpoint && response.request().method() === 'POST';
    });
    const verifyPlayback = await observeHlsPlayback(t, page, fixture.origin);
    const [negotiation, playing] = await Promise.all([
      posted(info), posted('/Sessions/Playing'),
      page.waitForFunction(() => {
        const video = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer');
        return video && !video.paused && !video.error && video.readyState >= 2 && video.currentTime >= 2 && video.videoWidth === 320;
      }).catch(async error => {
        const clocks = await page.evaluate(() => Array.from(document.querySelectorAll('video'), video => ({
          paused: video.paused, width: video.videoWidth, ready: video.readyState, error: video.error?.code,
          time: video.currentTime, buffered: Array.from({ length: video.buffered.length },
            (_, index) => [video.buffered.start(index), video.buffered.end(index)]),
        })));
        t.diagnostic(JSON.stringify({ clocks, playlists, runtimeErrors: runtimeFailures() }));
        throw error;
      }),
      detail.locator('.btnPlay:visible').first().click(),
    ]);
    assert.equal(negotiation.status(), 200);
    const negotiated = await negotiation.json();
    assert.deepEqual(negotiated.MediaSources.map((source: { Id: string }) => source.Id), [live.Id]);
    assert.equal(negotiated.MediaSources[0].IsInfiniteStream, true);
    assert.equal(playing.status(), 204);
    const report = playing.request().postDataJSON();
    assert.equal(report.ItemId, entry.Id);
    assert.equal(report.MediaSourceId, live.Id);
    assert.ok(report.PlaySessionId && report.PlaySessionId === negotiated.PlaySessionId);
    assert.ok(!report.LiveStreamId);
    phase = 'inspect the live tracks reported to other Jellyfin clients';
    const viewing = (await read('/Sessions')).find((session: { NowPlayingItem?: { Id: string } }) =>
      session.NowPlayingItem?.Id === entry.Id);
    assert.equal(viewing.PlayState.MediaSourceId, live.Id);
    assert.ok(!viewing.PlayState.LiveStreamId);
    assert.equal(viewing.NowPlayingItem.Type, 'Recording');
    assert.equal(viewing.NowPlayingItem.RunTimeTicks, undefined);
    const track = ({ Index, Type, Codec }: { Index: number; Type: string; Codec: string }) => ({ Index, Type, Codec });
    assert.deepEqual(viewing.NowPlayingItem.MediaStreams.map(track), live.MediaStreams.map(track));
    phase = 'leave the player without cancelling the recorder';
    const [stopped] = await Promise.all([posted('/Sessions/Playing/Stopped'), page.goBack()]);
    assert.equal(stopped.status(), 204);
    const last = stopped.request().postDataJSON();
    assert.equal(last.PlaySessionId, report.PlaySessionId);
    assert.equal(last.MediaSourceId, live.Id);
    assert.ok(last.PositionTicks > 0);
    await stop.waitFor();
    assert.equal(connections, 1);
    assert.equal((await read(timerPath)).Status, 'InProgress');
    assert.deepEqual(deletes, []);
    phase = 'stop only the linked timer in the unmodified Web detail';
    const [cancel] = await Promise.all([page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === fixture.origin && url.pathname === timerPath && response.request().method() === 'DELETE';
    }), stop.click()]);
    assert.equal(cancel.status(), 204);
    assert.equal((await reader.read()).done, true);
    await until(() => connections, count => count === 0, 'the released M3U input');
    await stop.waitFor({ state: 'hidden' });
    assert.deepEqual(deletes, [timerPath]);
    phase = 'verify the recording survived cancellation and is now a downloadable movie';
    await until(() => events.length, count => count > 1, 'Emby recording end');
    assert.deepEqual(events, [['RecordingStarted', { TimerId: linked.Id }], ['RecordingEnded', { TimerId: linked.Id }]]);
    await until(() => nativeEvents, events => events.includes('TimerCancelled'), 'native timer cancellation');
    assert.deepEqual(nativeEvents, ['TimerCreated', 'TimerCancelled']);
    assert.deepEqual(await activeFor(linked.Id), []);
    assert.equal((await read(activeList)).TotalRecordCount, 0);
    const finished = await read('/LiveTv/Recordings/' + entry.Id);
    assert.equal(finished.Type, 'Movie');
    assert.equal(finished.TimerId, undefined);
    assert.equal(finished.CanDownload, true);
    assert.ok(finished.MediaSources.length > 0);
    assert.ok(finished.MediaSources.every((source: { Type: string }) => source.Type === 'Default'));
    assert.ok((await read(info)).MediaSources.every((source: { Id: string; IsInfiniteStream: boolean }) =>
      source.Id !== live.Id && !source.IsInfiniteStream));
    phase = 'reject the expired source on static, remux and HLS paths';
    for (const [method, suffix] of [
      ['GET', 'stream.ts?Static=true&MediaSourceId=' + live.Id],
      ['HEAD', 'stream.ts?Static=true&MediaSourceId=' + live.Id],
      ['GET', 'stream.ts?' + query],
      ['GET', 'master.m3u8?' + query],
      ['HEAD', 'master.m3u8?' + query],
      ['GET', 'live.m3u8?' + query],
      ['GET', live.Id + '/Subtitles/0/subtitles.m3u8?SegmentLength=6'],
    ] as const) {
      const stale = await userRequest('/Videos/' + entry.Id + '/' + suffix, { method });
      assert.equal(stale.status, 404, method + ' ' + suffix);
      for (const header of ['Accept-Ranges', 'Content-Range', 'Content-Disposition']) assert.equal(stale.headers.get(header), null);
      if (method === 'HEAD') assert.equal(await stale.text(), '');
      else {
        const { traceId, ...problem } = await stale.json();
        assert.ok(traceId);
        assert.deepEqual(problem, { type: 'https://tools.ietf.org/html/rfc9110#section-15.5.5', title: 'Not Found', status: 404 });
      }
    }
    phase = 'exclude stale recording tracks after the timer stops';
    await verifyUnmatchedSession(live.Id);
    const copy = await userRequest('/Items/' + entry.Id + '/Download');
    assert.equal(copy.status, 200);
    assert.deepEqual(Buffer.from(await copy.arrayBuffer()), bytes);
    await verifyPlayback();
    check({ recording: entry.Id, channel: channel.Id, timer: linked.Id, capturedBytes: bytes.length, segmentBytes: payload.length,
      webPlayback: { mediaSource: last.MediaSourceId, position: last.PositionTicks, method: report.PlayMethod }, deletes });
    phase = 'complete';
  }));

test('Jellyfin Web publishes a scoped XMLTV guide, finds live results and edits a remote reservation',
  { timeout: 240000 }, t => discovery.run(async () => {
    let phase = 'prepare';
    const calls: string[] = [];
    t.after(() => t.diagnostic(JSON.stringify({ phase, calls })));
    const media = await prepareOriginal({}, { signal: t.signal });
    t.after(() => media.close());
    const upstream = await serveOriginal(media.bytes, []);
    t.after(() => upstream.close());
    const notifications: Array<{ type: string; id: string; programId?: string }> = [];
    const { fixture, client, page, userRequest, waitForQueryExpiry, check } = await administrator(t, async server => {
      const current = await server.administratorRequest('/Users/' + server.userId);
      assert.equal(current.status, 200);
      const { Policy } = await current.json();
      const grant = await server.administratorRequest('/Users/' + server.userId + '/Policy', {
        method: 'POST', body: { ...Policy, EnableLiveTvAccess: true, EnableLiveTvManagement: true },
      });
      assert.equal(grant.status, 204);
    }, 'books', tab => tab.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
      const { MessageType, Data } = JSON.parse(String(payload));
      if (MessageType === 'TimerCreated' || MessageType === 'TimerCancelled') {
        notifications.push({ type: MessageType, id: Data.Id, programId: Data.ProgramId });
      }
    })));
    assert.ok(fixture.media?.filename);
    const root = path.dirname(fixture.media.filename), folder = 'TV & radio';
    const playlist = 'Local channels.m3u', listings = 'Current guide.xml';
    const playlistPath = path.join(root, folder, playlist), listingsPath = path.join(root, folder, listings);
    const { origin } = fixture;
    const cache = fixture.application.liveStreamProbe?.cachePath;
    assert.ok(cache);
    await mkdir(cache, { recursive: true });
    await writeFile(path.join(cache, 'sd-countries.json'), '{"Controlled":[]}\n');
    await mkdir(path.join(root, folder));
    const input = await fetch(upstream.origin + '/channels.m3u', { signal: t.signal });
    assert.equal(input.status, 200);
    await writeFile(playlistPath, new Uint8Array(await input.arrayBuffer()));
    const now = Math.floor(Date.now() / 1000) * 1000;
    const stamp = (ms: number) => new Date(ms).toISOString().replace(/\D/gu, '').slice(0, 14) + ' +0000';
    const start = now - 900000, end = now + 2700000;
    await writeFile(listingsPath, '<tv><channel id="web-original"><display-name>' + upstream.name + '</display-name></channel>' +
      '<programme channel="web-original" start="' + stamp(start) + '" stop="' + stamp(end) + '">' +
      '<title>Ocean &amp; sky</title><category>Bulletin</category></programme>' +
      '<programme channel="web-original" start="' + stamp(end) + '" stop="' + stamp(end + 3600000) + '">' +
      '<title>Evening dispatch</title><category>Bulletin</category></programme></tv>');
    page.on('response', response => {
      const url = new URL(response.url());
      if (url.origin === origin && /^\/(?:Environment\/|LiveTv\/|System\/Configuration\/livetv)/iu.test(url.pathname)) {
        calls.push(response.request().method() + ' ' + url.pathname + ' ' + response.status());
      }
    });
    const read = async (endpoint: string) => {
      const response = await userRequest(endpoint);
      assert.equal(response.status, 200);
      return response.json();
    };
    const dashboard = page.locator('#liveTvStatusPage:visible');
    async function save(editor: ReturnType<typeof page.locator>, endpoint: string) {
      const [response] = await Promise.all([page.waitForResponse(item => {
        const url = new URL(item.url());
        return url.origin === origin && url.pathname === endpoint && item.request().method() === 'POST';
      }), editor.locator('button[type="submit"]:visible').click()]);
      assert.equal(response.status(), 200);
      const result = await response.json();
      assert.ok(result.Id);
      await dashboard.waitFor();
      return { result, request: response.request().postDataJSON(), url: new URL(response.url()) };
    }
    const refreshed = async () => {
      const task = await fixture.application.tasks.get(refreshGuideTaskId);
      if (task?.State !== 'Idle') return false;
      assert.notEqual(task.LastExecutionResult?.Status, 'Failed');
      return task.LastExecutionResult?.Status === 'Completed';
    };

    phase = 'add the tuner';
    await page.goto(client.origin + '/index.html#/dashboard/livetv');
    await dashboard.getByRole('link', { name: 'Add Tuner Device', exact: true }).click();
    const tuner = page.locator('#liveTvTunerPage:visible');
    await tuner.locator('.selectType').selectOption('m3u');
    await selectDashboardFile(page, origin, tuner.locator('.btnSelectPath'), tuner.locator('.txtDevicePath'), root, folder, playlist);
    await tuner.locator('.txtTunerCount').fill('3');
    await tuner.locator('.txtUserAgent').fill('GuideFixture/1.0');
    const created = await save(tuner, '/LiveTv/TunerHosts');
    assert.equal(created.request.TunerCount, '3');
    assert.equal(created.result.TunerCount, 3);
    assert.equal(created.result.Url, playlistPath);
    assert.equal(created.result.UserAgent, 'GuideFixture/1.0');
    phase = 'wait for the channel';
    const channel = await until(async () => {
      if (!await refreshed()) return;
      const channels = await read('/LiveTv/Channels?EnableImages=false');
      return channels.Items.find((entry: { Name: string }) => entry.Name === upstream.name);
    }, Boolean, 'submitted M3U channel');
    assert.ok(channel.Id);

    // The Web client restores fresh named configuration from IndexedDB across reloads.
    // Verify its own revalidation and the resulting tuner card without clearing browser state.
    phase = 'bind the guide to the tuner';
    const expiry = await waitForQueryExpiry();
    const [configuration] = await Promise.all([
      page.waitForResponse(item => {
        const url = new URL(item.url());
        return url.origin === origin && url.pathname === '/System/Configuration/livetv' && item.request().method() === 'GET';
      }),
      page.reload(),
    ]);
    assert.equal(configuration.status(), 200);
    assert.equal((await configuration.json()).TunerHosts[0].Id, created.result.Id);
    await dashboard.getByText(playlistPath, { exact: true }).waitFor();
    await dashboard.getByRole('button', { name: 'Add Provider', exact: true }).click();
    await page.getByRole('menuitem', { name: 'XMLTV', exact: true }).click();
    const guide = page.locator('#liveTvGuideProviderPage:visible .xmltvForm');
    const choice = guide.locator('.chkTuner');
    await choice.waitFor({ state: 'attached' });
    assert.equal(await choice.getAttribute('data-id'), created.result.Id);
    await selectDashboardFile(page, origin, guide.locator('#btnSelectPath'), guide.locator('.txtPath'), root, folder, listings);
    const all = guide.locator('.chkAllTuners');
    if (await all.isChecked()) await all.locator('..').click();
    if (!await choice.isChecked()) await choice.locator('..').click();
    await guide.locator('.txtNews').fill('News|Bulletin');
    const added = await save(guide, '/LiveTv/ListingProviders');
    assert.equal(added.url.searchParams.get('ValidateListings'), 'true');
    assert.deepEqual(added.request.EnabledTuners, [created.result.Id]);
    const options = await read('/System/Configuration/livetv');
    assert.equal(options.TunerHosts.length, 1);
    assert.equal(options.TunerHosts[0].Id, created.result.Id);
    assert.equal(options.TunerHosts[0].TunerCount, 3);
    assert.equal(options.ListingProviders.length, 1);
    const [stored] = options.ListingProviders;
    assert.equal(stored.Id, added.result.Id);
    assert.equal(stored.Path, listingsPath);
    assert.equal(stored.EnableAllTuners, false);
    assert.deepEqual(stored.EnabledTuners, [created.result.Id]);
    assert.deepEqual(stored.NewsCategories, ['News', 'Bulletin']);

    phase = 'verify the airing program';
    const program = await until(async () => {
      if (!await refreshed()) return;
      const airing = await read('/LiveTv/Programs?ChannelIds=' + channel.Id + '&IsAiring=true&EnableImages=false');
      return airing.Items.find((item: { Name: string }) => item.Name === 'Ocean & sky');
    }, Boolean, 'current XMLTV program on the submitted channel');
    assert.equal(program.ChannelId, channel.Id);
    assert.equal(program.IsNews, true);
    assert.equal(Date.parse(program.StartDate), start);
    assert.equal(Date.parse(program.EndDate), end);
    phase = 'search the published guide in Jellyfin Web';
    await page.goto(client.origin + '/index.html#/search?collectionType=livetv');
    const search = page.locator('#searchPage:visible');
    const find = async (term: string, type: string, id: string) => {
      phase = 'search ' + type;
      const [result] = await Promise.all([
        page.waitForResponse(item => {
          const url = new URL(item.url());
          if (url.origin !== origin || url.pathname !== '/Items') return false;
          const params = new URLSearchParams(url.search.toLowerCase());
          return params.get('searchterm') === term.toLowerCase() && params.get('includeitemtypes') === type.toLowerCase()
            && (type !== 'LiveTvProgram' || params.get('isnews') === 'true');
        }),
        search.locator('#searchTextInput').fill(term),
      ]);
      assert.equal(result.status(), 200);
      assert.deepEqual((await result.json()).Items.map((item: { Id: string }) => item.Id), [id]);
      await search.locator('.searchResults .card[data-id="' + id + '"]').first().waitFor();
    };
    await find('Ocean', 'LiveTvProgram', program.Id);
    await find('Original', 'TvChannel', channel.Id);
    phase = 'open a future airing without a timer';
    const upcoming = await read('/LiveTv/Programs?ChannelIds=' + channel.Id + '&EnableImages=false');
    const future = upcoming.Items.find((entry: { Name: string }) => entry.Name === 'Evening dispatch');
    assert.ok(future?.Id && future.ServerId);
    assert.equal(Date.parse(future.StartDate), end);
    const programPath = '/LiveTv/Programs/' + future.Id;
    const waitFor = (path: string, method = 'GET') => page.waitForResponse(item => {
      const url = new URL(item.url());
      return url.origin === origin && url.pathname === path && item.request().method() === method;
    });
    const [opened] = await Promise.all([waitFor(programPath),
      page.goto(client.origin + '/index.html#/details?id=' + future.Id + '&serverId=' + future.ServerId)]);
    assert.equal(opened.status(), 200);
    assert.equal((await opened.json()).TimerId, undefined);
    const fields = page.locator('#itemDetailPage:visible .recordingFields');
    const edit = fields.locator('.btnManageRecording:visible');
    await fields.locator('.singleRecordingButton:visible').first().waitFor();
    assert.equal(await edit.count(), 0);

    phase = 'receive a reservation from another session in the open Jellyfin Web detail';
    const defaults = await fixture.administratorRequest('/LiveTv/Timers/Defaults?ProgramId=' + future.Id);
    assert.equal(defaults.status, 200);
    const body = await defaults.json();
    assert.equal(body.ProgramId, future.Id);
    const refresh = waitFor(programPath);
    const scheduled = await fixture.administratorRequest('/LiveTv/Timers', { method: 'POST', body });
    assert.equal(scheduled.status, 204);
    const updated = await refresh;
    assert.equal(updated.status(), 200);
    const detail = await updated.json();
    assert.equal(detail.Id, future.Id);
    assert.equal(detail.Status, 'New');
    assert.ok(detail.TimerId);
    const timerPath = '/LiveTv/Timers/' + detail.TimerId;
    const [timer] = await Promise.all([waitFor(timerPath), edit.click()]);
    assert.equal(timer.status(), 200);
    const original = await timer.json();
    assert.equal(original.ProgramId, future.Id);
    assert.equal(original.Id, detail.TimerId);
    assert.ok(original.ExternalId && original.ExternalId !== original.Id);
    assert.deepEqual(notifications, [{ type: 'TimerCreated', id: original.ExternalId, programId: future.Id }]);

    phase = 'edit the timer through the original recording options dialog';
    const editor = page.locator('.recordingDialog:visible');
    const pre = editor.locator('#txtPrePaddingMinutes'), post = editor.locator('#txtPostPaddingMinutes');
    await page.waitForFunction(() => !!document.querySelector<HTMLInputElement>('#txtPostPaddingMinutes')?.value);
    assert.equal(Number(await pre.inputValue()) * 60, original.PrePaddingSeconds);
    assert.equal(Number(await post.inputValue()) * 60, original.PostPaddingSeconds);
    await pre.fill('3');
    await post.fill('8');
    // The editor submits on "closing". Its final "close" event follows the
    // dialog's history.back(), which must finish before reloading the detail.
    const closed = await editor.evaluateHandle(dialog => {
      const state = { done: false };
      dialog.addEventListener('close', () => { state.done = true; }, { once: true });
      return state;
    });
    const [change] = await Promise.all([waitFor(timerPath, 'POST'), editor.locator('.btnCancel').click(),
      page.waitForFunction(state => state.done, closed)]);
    await closed.dispose();
    await editor.waitFor({ state: 'hidden' });
    assert.equal(change.status(), 204);
    assert.equal(change.request().postDataJSON().ExternalId, original.ExternalId);
    const saved = await read(timerPath);
    assert.equal(saved.PrePaddingSeconds, 180);
    assert.equal(saved.PostPaddingSeconds, 480);
    assert.equal(saved.ChannelId, channel.Id);
    assert.equal(saved.ProgramId, future.Id);
    assert.equal(Date.parse(saved.StartDate), end);

    phase = 'cancel in the other session and reopen the same program';
    const cancelled = await fixture.administratorRequest(timerPath, { method: 'DELETE' });
    assert.equal(cancelled.status, 204);
    await until(() => notifications.length, size => size === 2, 'timer cancellation');
    assert.equal(notifications[1].type, 'TimerCancelled');
    assert.equal(notifications[1].id, original.ExternalId);
    const [reopened] = await Promise.all([waitFor(programPath), page.reload()]);
    assert.equal(reopened.status(), 200);
    assert.equal((await reopened.json()).TimerId, undefined);
    await fields.locator('.singleRecordingButton:visible').first().waitFor();
    assert.equal(await edit.count(), 0);
    assert.equal((await read('/LiveTv/Timers')).TotalRecordCount, 0);
    check({ expiry, host: created.result.Id, provider: stored.Id, channel: channel.Id, program: program.Id,
      future: future.Id, timer: original.Id, notifications });
    phase = 'complete';
  }));
