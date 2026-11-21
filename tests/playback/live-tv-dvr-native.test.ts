import { fixtureField, fixtureRows, fixtureString, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import type { Server } from 'node:http';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { BinaryLike } from 'node:crypto';
import type { PathLike } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { listeningPort } from '../helpers/listening-port.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { readInstanceConfiguration } from '../../src/configuration.js';
import { readXml, textOf } from '../../src/core/xml.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { dateTicks } from '../../src/library/records.js';
import { captureMediaProcess } from '../../src/media-execution/process.js';
import { recordTransportStream } from '../../src/media-execution/recording.js';
import { exportCurrentSqlite, transferDatabase } from '../../src/migration/database-transfer.js';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { createPrivateFilterOutput } from '../../tools/compat/filter-reference-output.ts';
import { validationExecutable, validationOutputRoot } from '../../tools/validation/paths.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { readFrozenAv } from '../helpers/frozen-av.ts';
import { startOwnedMediaProxy } from '../helpers/library-exchange-media-proxy.ts';
import { installStoppedExport, removeSyntheticPreparation, stoppedDatabase } from '../helpers/library-exchange-state.ts';
import { declareNativeHttpTestFile } from '../helpers/native-http-test-file.ts';
import { writeLocalFixtureStorage } from '../helpers/local-state-storage.ts';
import { createTestRuntime } from '../helpers/runtime.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const enabled = Boolean(process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && process.env.MEDIAMANAGER_TEST_POSTGRES);
const nativeCase = declareNativeHttpTestFile({ enabled });
const mediaLease = declareFileTestResource('native-media-5244', { enabled });
const digest = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const describe = (bytes: Buffer<ArrayBuffer> | NonSharedBuffer) => ({ length: bytes.length, sha256: digest(bytes) });
const pause = () => delay(150);
type Engine = 'native' | 'node';
type RestoredEngine = `${Engine}-restored`;
interface DvrRecovery {
  attempt: number;
  transitions: { status: unknown; retries: unknown; start: unknown; end: unknown; inputs: number; elapsedMs: number }[];
  ownersAtConflict?: { consumers: number; readers: number }[];
  ownersAfterClose?: { consumers: number; readers: number }[];
  releasedAfterMs?: number;
}
async function until<Value>(read: () => Value, matches: (value: NoInfer<Awaited<Value>>) => unknown, label: string, timeout = 60000) {
  const deadline = Date.now() + timeout;
  while (true) {
    const value = await read();
    if (matches(value)) return value;
    assert.ok(Date.now() < deadline, label);
    await pause();
  }
}

test('M3U EVENT and progressive playback, recordings, retries and XMLTV series schedules match Native', {
  skip: !enabled, timeout: 420000,
}, nativeCase((t, port) => mediaLease.run(async () => {
  const publication = await createPrivateFilterOutput(path.join(validationOutputRoot(), 'live-dvr-' + randomUUID()));
  const root = publication.root, referenceRoot = path.join(root, 'reference'), nativeOrigin = 'http://127.0.0.1:' + port;
  const remuxRequests: Record<Engine, number> & Partial<Record<RestoredEngine, number>> = { native: 0, node: 0 };
  const report = { native: {}, node: {} as { retry?: { bytes: { length: number; sha256: string; } } },
    source: {}, remuxRequests, retryProgress: {} as Partial<Record<Engine, DvrRecovery>> };
  const upstream: { engine: Engine | RestoredEngine; holding: boolean; livePlayback: boolean; closed: boolean }[] = [];
  let native: ReturnType<typeof current.start> | undefined, runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined, database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | Awaited<ReturnType<typeof PostgresDatabase.open>>, returned: Awaited<ReturnType<typeof createPostgresTestDatabase>>, source: Server <typeof IncomingMessage, typeof ServerResponse>, recordingProxy: Awaited<ReturnType<typeof startOwnedMediaProxy>>, authorization: string, failure: ReturnType<typeof publication.publicError> | undefined;
  let holding = false, livePlayback = false, engine: Engine | RestoredEngine = 'native';
  const requestAt = (origin: string) => async (route: string, { method = 'GET', body, status = 200 }: { method?: string; body?: unknown; status?: number } = {}) => {
    const response = await fetch(origin + route, { method, signal: t.signal, headers: {
      Authorization: authorization, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    assert.equal(response.status, status, `${engine} ${method} ${route} ${text}`);
    return text && response.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(text) : text;
  };
  const stopNative = async () => {
    if (!native) return;
    const instance = native; native = undefined;
    const outcome = await instance.stop(async () => {
      const response = await fetch(nativeOrigin + '/System/Shutdown', { method: 'POST', signal: AbortSignal.timeout(15000),
        headers: { Authorization: authorization, Connection: 'close' } });
      await response.arrayBuffer(); return response.status;
    }, () => new Promise<boolean>(resolve => {
      const server = createServer(); server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => server.close(error => resolve(!error)));
    }));
    (((report as typeof report & { shutdowns: unknown }).shutdowns ??= []) as Array<unknown>).push(outcome); assert.ok(outcome.cleanShutdown && outcome.pidGone && outcome.portAvailable);
  };
  const startNative = async (label: string) => {
    native = current.start({ referenceRoot, outputRoot: root, label, origin: nativeOrigin });
    await native.ready();
  };
  let current: Awaited<ReturnType<typeof currentNativeReference>>;
  try {
    await mkdir(root);
    current = await currentNativeReference();
    publication.addSecret(root);
    publication.addSecret(current.accessToken); publication.addSecret(process.env.MEDIAMANAGER_TEST_POSTGRES);
    authorization = `MediaBrowser Client="DVR fixture", Device="Isolated", DeviceId="fixture-dvr", Version="1", Token="${current.accessToken}"`;
    (report as typeof report & { reference: unknown }).reference = current.preparation;
    (report as typeof report & { bindings: Array<{ path: string; sha256: string; }> }).bindings = await current.sourceBindings(['src/Jellyfin.LiveTv/Recordings/RecordingsManager.cs',
      'src/Jellyfin.LiveTv/Timers/TimerManager.cs', 'src/Jellyfin.LiveTv/IO/DirectRecorder.cs',
      'MediaBrowser.Controller/Streaming/ProgressiveFileStream.cs', 'MediaBrowser.Controller/IO/LocalMediaProxy.cs']);
    await cp(current.sourceRoot, referenceRoot, { recursive: true }); await current.prepareClone(referenceRoot, port);
    removeSyntheticPreparation(referenceRoot, { allowAbsent: true });
    const fixture = await readFrozenAv('dual-avc.m2ts', { signal: t.signal });
    const input = path.join(root, 'source.m2ts'); await writeFile(input, fixture.bytes);
    const remux = async (format: string, repeated: string[] = []) => {
      const { exitCode, stdout } = await captureMediaProcess(validationExecutable('ffmpeg'), ['-nostdin', '-hide_banner', '-loglevel', 'error', ...repeated, '-i', input,
        '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-f', format, 'pipe:1'],
      { signal: t.signal, timeoutMs: 20000, maxOutputBytes: 16 * 1024 * 1024 });
      assert.equal(exitCode, 0);
      return stdout;
    };
    const [bytes, matroska, liveTransport] = await Promise.all([remux('mpegts'), remux('matroska'), remux('mpegts', ['-stream_loop', '8'])]);
    assert.ok(bytes.length >= 20000 && bytes.length % 188 === 0 && bytes[0] === 0x47);
    report.source = { media: fixture.source, transport: describe(bytes), matroska: describe(matroska) };
    const postProcessor = path.join(root, 'recording processor.mjs');
    await writeFile(postProcessor, `import { readFile, writeFile } from 'node:fs/promises';
const recording = process.argv[2];
await writeFile(recording + '.processed', String((await readFile(recording)).length));\n`);
    const baseTime = Math.floor(Date.now() / 1000) * 1000;
    const xmlDate = (value: number) => new Date(value).toISOString().replaceAll(/[-:T]/gu, '').slice(0, 14) + ' +0000';
    const entries = [false, true].map((repeat, index) => {
      const start = baseTime + (index + 2) * 86400000 + 7200000;
      return `<programme start="${xmlDate(start)}" stop="${xmlDate(start + 3600000)}" channel="dvr-fixture">`
        + `<title>DVR fixture series</title><sub-title>Episode ${index + 1}</sub-title><episode-num system="xmltv_ns">0.${index}.0</episode-num>`
        + (repeat ? '<previously-shown />' : '<new />') + '</programme>';
    });
    const retentionName = 'DVR retention series';
    const recordingName = (number: number) => `${retentionName} ${number}`;
    for (let index = 0; index < 3; index++) {
      const offset = index * 600000;
      entries.push(`<programme start="${xmlDate(baseTime - 3600000 + offset)}" stop="${xmlDate(baseTime + 3600000 + offset)}" channel="dvr-fixture">`
        + `<title>${recordingName(index + 1)}</title><sub-title>Episode ${index + 1}</sub-title><episode-num system="xmltv_ns">0.${index}.0</episode-num>`
        + '<new /></programme>');
    }
    const guide = '<?xml version="1.0" encoding="UTF-8"?><tv><channel id="dvr-fixture"><display-name>DVR fixture channel</display-name></channel>'
      + entries.join('') + '</tv>';
    let sourceOrigin: string;
    source = createServer((request, response) => {
      if (request.url === '/tuner.m3u') {
        response.setHeader('Content-Type', 'application/x-mpegURL');
        response.end('#EXTM3U\n#EXTINF:-1 tvg-id="dvr-fixture" tvg-chno="7",DVR fixture channel\n' + sourceOrigin + '/program.ts\n'
          + '#EXTINF:-1 tvg-id="dvr-remux" tvg-chno="8",DVR remux channel\n' + sourceOrigin + '/program.mkv\n');
        return;
      }
      if (request.url === '/tuner.xml') {
        response.setHeader('Content-Type', 'application/xml'); response.end(guide); return;
      }
      if (request.url === '/program.mkv') {
        remuxRequests[engine] = (remuxRequests[engine] ?? 0) + 1;
        response.setHeader('Content-Type', 'video/x-matroska'); response.end(matroska); return;
      }
      if (request.url !== '/program.ts') { response.writeHead(404).end(); return; }
      const observation = { engine, holding, livePlayback, closed: false };
      let timer: NodeJS.Timeout;
      upstream.push(observation); response.once('close', () => { observation.closed = true; clearInterval(timer); });
      response.setHeader('Content-Type', 'video/mp2t');
      if (livePlayback) {
        let offset = 0;
        timer = setInterval(() => {
          const end = Math.min(offset + 188 * 96, liveTransport.length);
          response.write(liveTransport.subarray(offset, end)); offset = end;
          if (offset === liveTransport.length) clearInterval(timer);
        }, 80);
      } else if (holding) response.write(bytes);
      else response.end(bytes);
    });
    await new Promise<void>((resolve, reject) => source.once('error', reject).listen(0, '127.0.0.1', resolve));
    sourceOrigin = 'http://127.0.0.1:' + listeningPort(source);
    const buffered: Array<Buffer<ArrayBufferLike>> = [];
    let recordingPublished = false;
    await recordTransportStream(testDouble<NonNullable<Parameters<typeof recordTransportStream>[0]>>({ ready: true, encoderPath: validationExecutable('ffmpeg'), getEncodingOptions: () => ({ EncodingThreadCount: 0 }) }),
      {}, sourceOrigin + '/program.mkv', bytes => {
        assert.equal(recordingPublished, true);
        buffered.push(bytes);
      }, async () => {
        // The entire short input can finish while the timer update is pending.
        await delay(1000, undefined, { signal: t.signal });
        recordingPublished = true;
      }, { signal: t.signal });
    const bufferedTransport = Buffer.concat(buffered);
    assert.ok(bufferedTransport.length > 20000 && bufferedTransport.length % 188 === 0 && bufferedTransport[0] === 0x47);
    (report as typeof report & { outputWhilePublishing: { length: number; sha256: string; } }).outputWhilePublishing = describe(bufferedTransport);
    await writeFile(path.join(referenceRoot, 'config/livetv.xml'), '<LiveTvOptions><TunerHosts /><ListingProviders /></LiveTvOptions>');
    await startNative('native-prepare');
    const nativeRequest = requestAt(nativeOrigin);
    for (const task of await nativeRequest('/ScheduledTasks')) {
      await nativeRequest('/ScheduledTasks/' + task.Id + '/Triggers', { method: 'POST', body: [], status: 204 });
    }
    await nativeRequest('/LiveTv/TunerHosts', { method: 'POST', body: { Type: 'm3u', Url: sourceOrigin + '/tuner.m3u',
      AllowStreamSharing: false, TunerCount: 2, EnableStreamLooping: false } });
    await nativeRequest('/LiveTv/ListingProviders', { method: 'POST', body: { Type: 'xmltv', Path: sourceOrigin + '/tuner.xml', EnableAllTuners: true } });
    const channels = await until(() => nativeRequest('/LiveTv/Channels?enableImages=false').then(value => value.Items),
      (channels: { length: number }) => channels.length === 2, 'The official M3U tuner must provide both live guide channels.');
    const channelId = fixtureValue((channels as Array<{ Name: string }>).find((value: { Name: string }) => value.Name === 'DVR fixture channel'), "Id");
    const remuxChannelId = fixtureValue((channels as Array<{ Name: string }>).find((value: { Name: string }) => value.Name === 'DVR remux channel')!, "Id");
    const programRoute = '/LiveTv/Programs?channelIds=' + channelId + '&enableImages=false&enableUserData=false';
    const readPrograms = async () => fixtureRows(await nativeRequest(programRoute), 'Items').map(value => ({
      Id: fixtureString(value, 'Id'), Name: fixtureString(value, 'Name'), StartDate: fixtureString(value, 'StartDate')
    }));
    const programs = await until(readPrograms,
      values => values.filter(value => value.Name === 'DVR fixture series').length === 2
        && values.filter(value => value.Name.startsWith(retentionName + ' ')).length === 3, 'The official XMLTV guide must provide all five episodes.');
    const byStart = (a: { StartDate: string }, b: { StartDate: string }) => Date.parse(a.StartDate) - Date.parse(b.StartDate);
    const futureEpisodes = programs.filter(value => value.Name === 'DVR fixture series').sort(byStart);
    const retentionEpisodes = programs.filter(value => value.Name.startsWith(retentionName + ' ')).sort(byStart);
    const [episode] = futureEpisodes;
    await stopNative();
    const configuration = await readInstanceConfiguration(referenceRoot);
    const sqlitePath = path.join(configuration.dataPath, 'jellyfin.db');
    const windows = process.platform === 'win32';
    const portableMountContract = { mounts: [{ mountId: 'media-fixture', identityRoot: referenceRoot, accessRoot: '/media-fixture',
      pathStyle: windows ? 'windows' : 'posix', caseSensitive: !windows, returnPolicy: 'required' }] };
    database = await createPostgresTestDatabase(null, 'live_dvr');
    const sqlite = new SqliteDatabase(sqlitePath, { readOnly: true, requireMigrationHistory: true });
    try {
      (report as typeof report & { transfer: import('../../src/migration/database-transfer.js').DatabaseTransferResult }).transfer = await transferDatabase(sqlite, database, { signal: t.signal, portableMountContract,
        instanceBinding: { serverId: configuration.serverId, originIdentityDigest: digest(await readFile(sqlitePath)) } });
    } finally { sqlite.close(); }
    const start = new Date(baseTime - 60000), finish = new Date(+start + 300000);
    const future = new Date(+start + 86400000);
    const timersPath = path.join(configuration.dataPath, 'livetv', 'timers.json');
    const readRows = async () => {
      const deadline = Date.now() + 2000;
      while (true) {
        try { return JSON.parse(await readFile(timersPath, 'utf8')); }
        catch (error) {
          if (failureProperty(error, 'code') === 'ENOENT') return [];
          // Native replaces the file contents in place while recordings change state.
          if (engine !== 'native' || !(error instanceof SyntaxError) || Date.now() >= deadline) throw error;
          await delay(30, undefined, { signal: t.signal });
        }
      }
    };
    const run = async (origin: string, side: Engine) => {
      const request = requestAt(origin), expected = report[side];
      const recordings = path.join(configuration.dataPath, side + '-recordings');
      await mkdir(recordings);
      await writeFile(path.join(recordings, '.ignore'), 'fixture-unrelated-folder/\n');
      const liveTv = await request('/System/Configuration/livetv');
      const [tuner] = liveTv.TunerHosts;
      await request('/LiveTv/TunerHosts', { method: 'POST', body: { ...tuner, AllowStreamSharing: false } });
      liveTv.TunerHosts = [{ ...tuner, AllowStreamSharing: false }];
      await request('/System/Configuration/livetv', { method: 'POST', body: { ...liveTv, RecordingPath: recordings,
        MediaLocationsCreated: [], EnableRecordingSubfolders: true, RecordingPostProcessor: process.execPath,
        RecordingPostProcessorArguments: `"${postProcessor}" "{PATH}"` }, status: 204 });
      const openToken = (await request('/Items/' + channelId + '/PlaybackInfo')).MediaSources[0].OpenToken;
      const inputSource = (await request('/LiveStreams/Open', { method: 'POST', body: { ItemId: channelId, OpenToken: openToken } })).MediaSource;
      (expected as { input: unknown }).input = { container: inputSource.Container, codecs: inputSource.MediaStreams.map((value: { Codec: unknown }) => value.Codec) };
      assert.equal(inputSource.Container, 'ts');
      await request('/LiveStreams/Close?liveStreamId=' + encodeURIComponent(inputSource.LiveStreamId), { method: 'POST', status: 204 });
      await request('/LiveTv/TunerHosts', { method: 'POST', body: { ...tuner, AllowStreamSharing: true } });
      const seed = { ChannelId: channelId, ServiceName: 'Emby', StartDate: future.toISOString(),
        EndDate: new Date(+future + 300000).toISOString(), Name: 'Scheduled DVR fixture', Priority: 20 };
      const lookup = (name: string) => request('/LiveTv/Timers').then(value => value.Items.find((item: { Name: string }) => item.Name === name));
      const post = <Value>(route: string, body: Value) => request(route, { method: 'POST', body, status: 204 });
      await post('/LiveTv/Timers', seed);
      const pending = await lookup(seed.Name);
      assert.ok(pending);
      assert.match(pending.ExternalId, /^[a-f0-9]{32}$/u);
      await post('/LiveTv/Timers/' + pending.Id, { ...pending, Name: 'Ignored update name', PrePaddingSeconds: 3,
        PostPaddingSeconds: 7, IsPrePaddingRequired: true });
      const updated = await lookup(seed.Name);
      (expected as { scheduled: unknown }).scheduled = { Name: updated.Name, Status: updated.Status, ChannelId: updated.ChannelId, Priority: updated.Priority,
        PrePaddingSeconds: updated.PrePaddingSeconds, PostPaddingSeconds: updated.PostPaddingSeconds, IsPrePaddingRequired: updated.IsPrePaddingRequired,
        Start: String(dateTicks(updated.StartDate)), End: String(dateTicks(updated.EndDate)) };
      await request('/LiveTv/Timers/' + pending.Id, { method: 'DELETE', status: 204 });
      assert.equal(await lookup(seed.Name), undefined);
      holding = true;
      const live = { ...seed, Name: 'Active DVR fixture', StartDate: start.toISOString(), EndDate: finish.toISOString() };
      await post('/LiveTv/Timers', live);
      const timer = (await until(() => lookup(live.Name), (value: { Status?: string }) => value?.Status === 'InProgress', side + ' must begin actual recording.') as { Id: string; ExternalId: string });
      await post('/LiveTv/Timers/' + timer.Id, { ...timer, PostPaddingSeconds: 33 });
      assert.equal((await lookup(live.Name)).PostPaddingSeconds, 0, 'Active recording padding remains fixed.');
      const stream = await fetch(origin + '/LiveTv/LiveRecordings/' + timer.ExternalId + '/stream', {
        signal: AbortSignal.any([t.signal, AbortSignal.timeout(25000)]),
      });
      assert.equal(stream.status, 200);
      assert.equal(stream.headers.get('content-type'), 'video/mp2t');
      assert.equal(stream.headers.get('content-length'), null);
      const reader = stream.body!.getReader(), chunks: Array<Buffer<ArrayBuffer>> = [];
      let length = 0;
      try {
        while (length < bytes.length) {
          const value = await reader.read();
          assert.equal(value.done, false, side + ' must supply the growing recording.');
          chunks.push(Buffer.from(value.value)); length += value.value.length;
        }
        (expected as { active: { length: number; sha256: string; } }).active = describe(Buffer.concat(chunks));
        assert.deepEqual(fixtureValue(expected, "active"), describe(bytes));
        assert.equal(upstream.some(value => value.engine === side && value.holding && !value.closed), true);
        await request('/LiveTv/Timers/' + timer.Id, { method: 'DELETE', status: 204 });
      } finally { await reader.cancel(); }
      const completed = (await until(() => readRows().then(values => values.find((value: { Id: unknown }) => value.Id === timer.ExternalId)),
        (value: { Status?: string }) => value?.Status === 'Completed', side + ' must finalize a nonempty cancelled recording.') as { Status: unknown; IsManual: unknown; Name: unknown; ChannelId: unknown; RecordingPath: string });
      (expected as { completed: { status: unknown; manual: unknown; name: unknown; channel: unknown; filename: string; bytes: { length: number; sha256: string; }; } }).completed = { status: completed.Status, manual: completed.IsManual, name: completed.Name,
        channel: completed.ChannelId, filename: path.relative(recordings, completed.RecordingPath).split(path.sep).join('/'),
        bytes: describe(await readFile(completed.RecordingPath)) };
      assert.deepEqual(fixtureValue(fixtureValue(expected, "completed"), "bytes"), describe(bytes));
      const processed = async (filename: unknown) => until(async () => {
        try { return await readFile(filename + '.processed', 'utf8'); }
        catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return ''; throw error; }
      }, Boolean, side + ' must run its configured post processor after the media file is finalized.');
      (fixtureValue(expected, "completed") as { postProcess: number }).postProcess = Number(await processed(completed.RecordingPath));
      assert.equal(fixtureValue(fixtureValue(expected, "completed"), "postProcess"), bytes.length);
      const nfo = async (filename: string) => {
        const content = await readFile(filename.replace(/\.ts$/u, '.nfo'), 'utf8');
        const xml = readXml(content.replace(/^\ufeff/u, ''));
        const added = Date.parse((textOf(xml, 'dateadded') ?? '').replace(' ', 'T') + 'Z');
        assert.ok(added >= baseTime && added <= Date.now());
        return { type: xml.name, values: xml.children.filter(value => value.name !== 'dateadded').map(value => [value.name, value.text]) };
      };
      (fixtureValue(expected, "completed") as { nfo: { type: string; values: string[][]; } }).nfo = await nfo(completed.RecordingPath);
      await request('/LiveTv/LiveRecordings/' + timer.ExternalId + '/stream', { status: 404 });
      assert.equal(await lookup(live.Name), undefined);
      await until(() => upstream.filter(value => value.engine === side && value.holding), (values: Array<{ closed: unknown }>) => values.length && values.every((value) => value.closed),
        side + ' must release the tuner upstream.');
      holding = false;

      livePlayback = true;
      const profile = { Name: 'Controlled event playback', DirectPlayProfiles: [], ContainerProfiles: [], CodecProfiles: [], SubtitleProfiles: [],
        TranscodingProfiles: [{ Type: 'Video', Context: 'Streaming', Protocol: 'hls', Container: 'ts',
          VideoCodec: 'h264', AudioCodec: 'aac', MinSegments: 2, SegmentLength: 2 }] };
      const playback = await request('/Items/' + channelId + '/PlaybackInfo', { method: 'POST', body: {
        DeviceProfile: profile, AutoOpenLiveStream: true, EnableDirectPlay: false, EnableDirectStream: false,
        EnableTranscoding: true, MaxStreamingBitrate: 8000000,
      } });
      const [liveSource] = playback.MediaSources;
      assert.ok(liveSource.LiveStreamId && liveSource.SupportsTranscoding && liveSource.TranscodingUrl, side + ' must negotiate an open HLS source.');
      const master = await request(liveSource.TranscodingUrl);
      const lines = (value: string) => value.split(/\r?\n/u).filter((line) => line && !line.startsWith('#'));
      const relative = (value: URL) => value.pathname + value.search;
      const playlistUri = new URL(lines(master)[0], new URL(liveSource.TranscodingUrl, origin));
      assert.match(playlistUri.pathname, /\/live\.m3u8$/iu);
      const event = await request(relative(playlistUri));
      assert.match(event, /#EXT-X-PLAYLIST-TYPE:EVENT/u);
      assert.doesNotMatch(event, /#EXT-X-ENDLIST/u);
      assert.ok(lines(event).length >= 2);
      const observation = upstream.find(value => value.engine === side && value.livePlayback);
      assert.ok(observation && !observation.closed, 'HLS segments are ready while the real tuner is still publishing.');
      const segment = new URL(lines(event)[0], playlistUri);
      const delivered = await fetch(segment, { headers: { Authorization: authorization }, signal: t.signal });
      assert.equal(delivered.status, 200);
      assert.equal(delivered.headers.get('content-type'), 'video/mp2t');
      const segmentBytes = Buffer.from(await delivered.arrayBuffer());
      assert.ok(segmentBytes.length >= 188 && segmentBytes[0] === 0x47);
      (expected as { live: unknown }).live = { segment: describe(segmentBytes), targetDuration: event.match(/#EXT-X-TARGETDURATION:\d+/u)?.[0] };
      const shared = (await request('/LiveStreams/Open', { method: 'POST', body: { ItemId: channelId, OpenToken: openToken } })).MediaSource;
      assert.equal(shared.LiveStreamId, liveSource.LiveStreamId);
      assert.equal(shared.Path, liveSource.Path);
      await request('/Videos/ActiveEncodings?' + new URLSearchParams({ deviceId: 'fixture-dvr', playSessionId: playback.PlaySessionId }),
        { method: 'DELETE', status: 204 });
      assert.equal(observation.closed, false, side + ' must retain the independent viewer while stopping HLS.');
      await request('/LiveStreams/Close?liveStreamId=' + encodeURIComponent(shared.LiveStreamId), { method: 'POST', status: 204 });
      await request('/LiveStreams/Close?liveStreamId=' + encodeURIComponent(shared.LiveStreamId), { method: 'POST', status: 204 });
      await until(() => observation.closed, Boolean, side + ' must release the shared event input.');
      livePlayback = false;

      const progressiveStart = upstream.length;
      livePlayback = true;
      const progressiveProfile = { ...profile, TranscodingProfiles: [{ Type: 'Video', Context: 'Streaming',
        Protocol: 'http', Container: 'ts', VideoCodec: 'h264', AudioCodec: 'ac3' }] };
      const progressiveInfo = await request('/Items/' + channelId + '/PlaybackInfo', { method: 'POST', body: {
        DeviceProfile: progressiveProfile, AutoOpenLiveStream: true, EnableDirectPlay: false, EnableDirectStream: false,
        EnableTranscoding: true, MaxStreamingBitrate: 8000000,
      } });
      const [progressiveSource] = progressiveInfo.MediaSources;
      assert.ok(progressiveSource.SupportsTranscoding && progressiveSource.LiveStreamId && progressiveSource.TranscodingUrl,
        side + ' must negotiate a progressive stream for the open tuner.');
      const progressiveUrl = new URL(progressiveSource.TranscodingUrl, origin);
      assert.match(progressiveUrl.pathname, /\/stream\.ts$/iu);
      assert.equal(progressiveUrl.searchParams.get('LiveStreamId'), progressiveSource.LiveStreamId);
      const signal = AbortSignal.any([t.signal, AbortSignal.timeout(30000)]);
      const response = await fetch(progressiveUrl, { headers: { Authorization: authorization }, signal });
      const progressiveResponse = (((report as typeof report & { progressiveResponse: unknown }).progressiveResponse ??= {}) as Record<string, unknown>)[side] = { status: response.status,
        streams: progressiveSource.MediaStreams.map((stream: { Type: unknown; Codec: unknown; Index: unknown }) => ({ type: stream.Type, codec: stream.Codec, index: stream.Index })) };
      if (!response.ok) (progressiveResponse as typeof progressiveResponse & { error: string }).error = await response.text();
      assert.equal(response.status, 200, (fixtureField(progressiveResponse, "error") as undefined | string | Error));
      assert.equal(response.headers.get('accept-ranges'), 'none');
      assert.equal(response.headers.get('content-type'), 'video/mp2t');
      const progressiveReader = response.body!.getReader(), progressiveChunks: Array<Uint8Array<ArrayBuffer>> = [];
      const sampleSize = 188 * 500;
      try {
        let received = 0;
        while (received < sampleSize) {
          const { value, done } = await progressiveReader.read();
          assert.equal(done, false, side + ' must deliver transport packets while the input remains open.');
          progressiveChunks.push(value); received += value.byteLength;
        }
        assert.ok(upstream.slice(progressiveStart).some(value => value.engine === side && value.livePlayback && !value.closed));
      } finally { await progressiveReader.cancel(); }
      await request('/Videos/ActiveEncodings?' + new URLSearchParams({ deviceId: 'fixture-dvr', playSessionId: progressiveInfo.PlaySessionId }),
        { method: 'DELETE', status: 204 });
      await request('/LiveStreams/Close?liveStreamId=' + encodeURIComponent(progressiveSource.LiveStreamId), { method: 'POST', status: 204 });
      await until(() => upstream.slice(progressiveStart).every(value => value.closed), Boolean, side + ' must release the progressive live input.');
      livePlayback = false;
      const progressiveFile = path.join(root, side + '-progressive-live.ts');
      await writeFile(progressiveFile, Buffer.concat(progressiveChunks).subarray(0, sampleSize));
      const codecs = await captureMediaProcess(validationExecutable('ffprobe'), ['-v', 'error', '-show_entries', 'stream=codec_name,codec_type',
        '-of', 'json', progressiveFile], { signal: t.signal, timeoutMs: 15000, maxOutputBytes: 65536 });
      assert.equal(codecs.exitCode, 0);
      const streams = JSON.parse(codecs.stdout.toString('utf8')).streams.map((stream: { codec_type: unknown; codec_name: unknown }) => [stream.codec_type, stream.codec_name]);
      assert.deepEqual(streams, [['video', 'h264'], ['audio', 'ac3']]);
      const decoded = await captureMediaProcess(validationExecutable('ffmpeg'), ['-v', 'error', '-i', progressiveFile,
        '-map', '0:v:0', '-an', '-frames:v', '8', '-f', 'framemd5', '-'], { signal: t.signal, timeoutMs: 15000, maxOutputBytes: 65536 });
      assert.equal(decoded.exitCode, 0);
      const hashes = decoded.stdout.toString().split(/\r?\n/u).filter(line => /^0\s*,/u.test(line)).map(line => line.split(',').at(-1)!.trim());
      assert.equal(hashes.length, 8);
      (expected as { progressive: { streams: string[][]; frames: string[]; deliveredBytes: number; } }).progressive = { streams, frames: hashes, deliveredBytes: sampleSize };

      await request('/LiveTv/TunerHosts', { method: 'POST', body: { ...tuner, AllowStreamSharing: false } });
      const token = (await request('/Items/' + remuxChannelId + '/PlaybackInfo')).MediaSources[0].OpenToken;
      const remuxSource = (await request('/LiveStreams/Open', { method: 'POST',
        body: { ItemId: remuxChannelId, OpenToken: token } })).MediaSource;
      assert.ok(remuxSource.Container && !/ts$/iu.test(remuxSource.Container), 'The Matroska source must select the FFmpeg recording path.');
      await request('/LiveStreams/Close?liveStreamId=' + encodeURIComponent(remuxSource.LiveStreamId), { method: 'POST', status: 204 });
      const encoded = { ...live, Name: 'Remux DVR fixture', ChannelId: remuxChannelId };
      await post('/LiveTv/Timers', encoded);
      const remuxRow = (await until(async () => {
        const row = (await readRows()).find((value: { Name: string }) => value.Name === encoded.Name);
        (((report as typeof report & { remuxProgress: unknown }).remuxProgress ??= {}) as Record<string, unknown>)[side] = row && { status: row.Status, retries: row.RetryCount };
        return row;
      },
        (value: { Status?: string }) => value?.Status === 'Completed', side + ' must remux the Matroska recording.') as { RecordingPath: string });
      const encodedBytes = await readFile(remuxRow.RecordingPath);
      assert.ok(encodedBytes.length > 20000 && encodedBytes.length % 188 === 0 && encodedBytes[0] === 0x47);
      (expected as { remux: unknown }).remux = { container: remuxSource.Container, bytes: describe(encodedBytes),
        postProcess: Number(await processed(remuxRow.RecordingPath)), nfo: await nfo(remuxRow.RecordingPath) };
      assert.equal(fixtureValue(fixtureValue(expected, "remux"), "postProcess"), encodedBytes.length);
      const recorded = await until(() => request('/LiveTv/Recordings?fields=Path&enableImages=false&enableUserData=false').then(value => value.Items),
        (values: Array<{ Path: unknown }>) => [completed, remuxRow].every(row => values.some((value) => value.Path === fixtureValue(row, "RecordingPath"))), side + ' must index both recordings.');
      (expected as { library: Array<{ type: unknown; name: unknown; mediaType: unknown; }> }).library = [completed, remuxRow].map(row => {
        const item = (recorded as Array<Record<string, unknown>>).find((value) => value.Path === fixtureValue(row, "RecordingPath"));
        return { type: item!.Type, name: item!.Name, mediaType: item!.MediaType };
      });

      const defaults = await request('/LiveTv/Timers/Defaults?programId=' + episode.Id);
      await post('/LiveTv/SeriesTimers', { ...defaults, RecordAnyTime: true, RecordNewOnly: true, SkipEpisodesInLibrary: false });
      const [{ Id: seriesId }] = (await request('/LiveTv/SeriesTimers')).Items;
      const series = await request('/LiveTv/SeriesTimers/' + seriesId);
      assert.equal(series.Name, 'DVR fixture series');
      assert.equal(series.RecordNewOnly, true);
      const occurrences = async () => (await request('/LiveTv/Timers?seriesTimerId=' + seriesId)).Items.map((item: { ProgramId: unknown; StartDate: unknown; EndDate: unknown; Status: unknown; PrePaddingSeconds: unknown; ChannelId: unknown }) => ({
        ProgramId: item.ProgramId, Start: String(dateTicks(item.StartDate)), End: String(dateTicks(item.EndDate)),
        Status: item.Status, PrePaddingSeconds: item.PrePaddingSeconds, ChannelId: item.ChannelId,
      })).sort((a: { Start: string }, b: { Start: string }) => a.Start.localeCompare(b.Start));
      (expected as { series: unknown }).series = { initial: await occurrences() };
      assert.deepEqual((fixtureValue(expected, "series") as { initial: Array<{ Status: unknown }> }).initial.map((value: { Status: unknown }) => value.Status), ['New', 'Cancelled']);
      await post('/LiveTv/SeriesTimers/' + seriesId, { ...series, RecordNewOnly: false, KeepUpTo: 2, PrePaddingSeconds: 11 });
      const updatedSeries = await request('/LiveTv/SeriesTimers/' + seriesId);
      assert.equal(updatedSeries.RecordNewOnly, false);
      assert.equal(updatedSeries.KeepUpTo, 2);
      (fixtureValue(expected, "series") as { updated: unknown }).updated = await occurrences();
      assert.deepEqual((fixtureValue(expected, "series") as { updated: Array<{ Status: unknown; PrePaddingSeconds: unknown }> }).updated.map((value: { Status: unknown; PrePaddingSeconds: unknown }) => [value.Status, value.PrePaddingSeconds]), [['New', 11], ['New', 11]]);
      const { Items: scheduled } = await request('/LiveTv/Timers?seriesTimerId=' + seriesId);
      assert.equal(new Set(scheduled.map((value: { ExternalId: unknown }) => value.ExternalId)).size, 2);
      await post('/LiveTv/SeriesTimers/' + seriesId, { ...updatedSeries, KeepUpTo: 0 });
      await request('/LiveTv/TunerHosts', { method: 'POST', body: { ...tuner, AllowStreamSharing: true } });
      const readEpisodeTimer = (number: number) => readRows().then(values => {
        const rows = values.filter((value: { Name: string }) => value.Name?.startsWith(retentionName + ' '));
        (((report as typeof report & { retentionProgress: unknown }).retentionProgress ??= {}) as Record<string, unknown>)[side] = rows.map((row: { Status: unknown; EpisodeNumber: unknown; SeriesTimerId: unknown }) => ({ status: row.Status, number: row.EpisodeNumber,
          series: row.SeriesTimerId === series.ExternalId }));
        return rows.find((value: { SeriesTimerId: unknown; EpisodeNumber: number }) => value.SeriesTimerId === series.ExternalId && value.EpisodeNumber === number);
      });
      const startEpisode = (number: number) => post('/LiveTv/Timers', { ...live, ProgramId: retentionEpisodes[number - 1].Id, SeriesTimerId: seriesId });
      const fileSize = async (filename: PathLike) => {
        try { return (await stat(filename)).size; }
        catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return 0; throw error; }
      };
      const cancelEpisode = async (row: { Name: string; EpisodeNumber: unknown; Id: unknown }) => {
        const file = path.join(recordings, 'Series', row.Name, 'Season 1', `${row.Name} S01E0${row.EpisodeNumber} Episode ${row.EpisodeNumber}.ts`);
        await until(() => fileSize(file), (size: number) => size >= bytes.length - 4096, side + ' must write the current episode before cancellation.');
        const active = (await request('/LiveTv/Timers?seriesTimerId=' + seriesId)).Items.find((value: { ExternalId: unknown }) => value.ExternalId === row.Id);
        assert.ok(active);
        await request('/LiveTv/Timers/' + active.Id, { method: 'DELETE', status: 204 });
      };
      const retained: Array<{ RecordingPath: PathLike }> = [];
      for (const number of [1, 2]) {
        holding = true;
        await startEpisode(number);
        const active = await until(() => readEpisodeTimer(number), (value: { Status?: string }) => value?.Status === 'InProgress', side + ' must start a previous episode.');
        await cancelEpisode((active as { Name: string; EpisodeNumber: unknown; Id: unknown; }));
        holding = false;
        const row = await until(() => readEpisodeTimer(number), (value: { Status?: string }) => value?.Status === 'Completed', side + ' must record a previous episode.');
        assert.deepEqual(describe(await readFile(((row as Record<string, unknown>).RecordingPath as Parameters<typeof readFile>[0]))), describe(bytes));
        retained.push((row as { RecordingPath: PathLike; }));
      }
      await until(() => request('/LiveTv/Recordings?fields=Path&enableImages=false').then(value => value.Items),
        (values: Array<{ Path: unknown }>) => retained.every(row => values.some((value) => value.Path === row.RecordingPath)), side + ' must index the previous episodes.');
      await post('/LiveTv/SeriesTimers/' + seriesId, { ...updatedSeries, KeepUpTo: 2 });
      holding = true;
      await startEpisode(3);
      const third = await until(() => readEpisodeTimer(3), (value: { Status?: string }) => value?.Status === 'InProgress', side + ' must record a third episode.');
      await until(async () => !await readEpisodeTimer(1) && !await fileSize(retained[0].RecordingPath),
        Boolean, side + ' must prune the oldest file and completed timer while recording the next episode.');
      assert.equal(await fileSize(retained[1].RecordingPath), bytes.length);
      await cancelEpisode((third as { Name: string; EpisodeNumber: unknown; Id: unknown; }));
      holding = false;
      const finalEpisode = await until(() => readEpisodeTimer(3), (value: { Status?: string }) => value?.Status === 'Completed', side + ' must retain the final episode.');
      const recordingItems = await until(() => request('/LiveTv/Recordings?fields=Path&enableImages=false').then(value => value.Items),
        (values: Array<{ Path: unknown }>) => [retained[1], finalEpisode].every(row => values.some((value) => value.Path === fixtureValue(row, "RecordingPath"))),
        side + ' must index both retained episodes.');
      assert.equal((recordingItems as Array<Record<string, unknown>>).some((value) => value.Path === retained[0].RecordingPath), false, side + ' must remove the old library entry.');
      (expected as { retention: Array<{ episode: unknown; filename: string; bytes: { length: number; sha256: string; }; }> }).retention = await Promise.all(([retained[1], finalEpisode] as Array<{ EpisodeNumber: unknown; RecordingPath: string }>).map(async (row: { EpisodeNumber: unknown; RecordingPath: string }) => ({ episode: row.EpisodeNumber,
        filename: path.relative(recordings, row.RecordingPath).split(path.sep).join('/'), bytes: describe(await readFile(row.RecordingPath)) })));
      assert.deepEqual((expected as { retention: Array<{ bytes: unknown }> }).retention.map((value: { bytes: unknown }) => value.bytes), [describe(bytes), describe(bytes)]);
      await request('/LiveTv/SeriesTimers/' + seriesId, { method: 'DELETE', status: 204 });
      assert.deepEqual((await request('/LiveTv/SeriesTimers')).Items, []);
      assert.deepEqual((await occurrences()).filter((value: { ProgramId: unknown }) => futureEpisodes.some(program => program.Id === value.ProgramId)), []);

      await request('/LiveTv/TunerHosts', { method: 'POST', body: { ...tuner, TunerCount: 1, AllowStreamSharing: false } });
      const viewer = (await request('/LiveStreams/Open', { method: 'POST',
        body: { ItemId: remuxChannelId, OpenToken: token } })).MediaSource;
      assert.ok(viewer.LiveStreamId);
      const attempt = Date.now();
      const recovery: DvrRecovery = { attempt, transitions: [] };
      report.retryProgress[side] = recovery;
      const owners = () => runtime?.liveStreams!.snapshot().map((value) => ({ consumers: value.ConsumerCount, readers: value.ReaderCount }));
      recovery.ownersAtConflict = owners();
      // There is a real one-minute retry. Leave a recording window after it
      // even when tuner acquisition and database work run on a busy runner.
      const retry = { ...live, Name: 'Retry DVR fixture', PrePaddingSeconds: 9,
        StartDate: new Date(attempt - 1000).toISOString(), EndDate: new Date(attempt + 120000).toISOString() };
      let lastState: string;
      const readRetry = async () => {
        const row = (await readRows()).find((value: { Name: string }) => value.Name === retry.Name);
        const state = { status: row?.Status ?? null, retries: row?.RetryCount, start: row?.StartDate, end: row?.EndDate,
          inputs: upstream.filter(value => value.engine === side).length };
        const observation = JSON.stringify(state);
        if (observation !== lastState) {
          recovery.transitions.push({ elapsedMs: Date.now() - attempt, ...state });
          lastState = observation;
        }
        return row;
      };
      const originalInputs = upstream.length;
      await post('/LiveTv/Timers', retry);
      const deferred = await until(readRetry, (value: { RetryCount?: number }) => value?.RetryCount === 1, side + ' must reschedule after the tuner conflict.');
      const nextStart = Date.parse((fixtureValue(deferred, "StartDate") as string));
      assert.ok(nextStart >= attempt + 59000 && nextStart <= Date.now() + 61000);
      assert.ok(nextStart < Date.parse((fixtureValue(deferred, "EndDate") as string)), 'The retry must still have time to capture the program.');
      assert.equal((deferred as Record<string, unknown>).Status, 'New');
      assert.equal((deferred as Record<string, unknown>).PrePaddingSeconds, 0);
      assert.ok(!(deferred as Record<string, unknown>).RecordingPath);
      assert.equal(upstream.length, originalInputs, side + ' must leave input acquisition to the retry.');
      const retryTimer = await lookup(retry.Name);
      assert.equal(retryTimer.Status, 'New');
      assert.equal(Date.parse(retryTimer.StartDate), nextStart);
      await request('/LiveStreams/Close?liveStreamId=' + encodeURIComponent(viewer.LiveStreamId), { method: 'POST', status: 204 });
      recovery.ownersAfterClose = owners();
      recovery.releasedAfterMs = Date.now() - attempt;
      holding = true;
      await until(readRetry, (value: { Status?: string }) => value?.Status === 'InProgress', side + ' must start the first retry after the tuner is released.',
        Math.max(30000, nextStart - Date.now() + 45000));
      const recovered = requireFixture(await until(readRetry, (value: { Status?: string }) => value?.Status === 'Completed',
        side + ' must finalize the retried recording.', Math.max(30000, Date.parse(fixtureString(deferred, 'EndDate')) - Date.now() + 45000)), 'completed retry timer');
      holding = false;
      assert.equal(fixtureString(recovered, 'Id'), fixtureString(deferred, 'Id'));
      const retryCount = fixtureValue(recovered, 'RetryCount');
      assert.equal(retryCount, 1);
      assert.equal(Date.parse(fixtureString(recovered, 'StartDate')), nextStart);
      assert.ok(Date.now() >= nextStart);
      const recordingPath = fixtureString(recovered, 'RecordingPath');
      const capturedRetry = { status: fixtureValue(recovered, 'Status'), retryCount, bytes: describe(await readFile(recordingPath)),
        postProcess: Number(await processed(recordingPath)) };
      Object.assign(expected, { retry: capturedRetry });
      assert.deepEqual(capturedRetry.bytes, describe(bytes));
      assert.equal(capturedRetry.postProcess, bytes.length);
      return recordingPath;
    };
    await startNative('native-recording');
    await run(nativeOrigin, 'native');
    await stopNative();
    // PostgreSQL starts with the pre-recording rows and a fresh timer document.
    await writeFile(timersPath, '[]');
    const storageConfiguration = await writeLocalFixtureStorage(path.join(referenceRoot, 'fixture-storage.json'), referenceRoot);
    engine = 'node';
    runtime = await createTestRuntime({ ...await readInstanceConfiguration(referenceRoot), database, storageConfiguration, portableMountContract,
      remuxOptions: { onProcess: process => (((report as typeof report & { progressiveProcesses: unknown }).progressiveProcesses ??= []) as Array<unknown>).push(process) }, onError: (error) => {
      const stack = (failureProperty(error, 'stack') as string)?.match(/\bsrc[/\\][a-z0-9-]+[/\\][a-z0-9-]+\.js:\d+/giu) ?? [];
      (((report as typeof report & { diagnostics: unknown }).diagnostics ??= []) as Array<unknown>).push({ message: publication.publicError(error).message, stack });
    } });
    const nodeOrigin = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(value => value.scheme === 'http')!.port;
    const recordingPath = await run(nodeOrigin, 'node');
    const authority = JSON.parse((await runtime.store.run(db => db.getState('liveTvNativeState')))!);
    assert.equal(authority.timers.sourceSha256, digest(await readFile(timersPath)));
    assert.deepEqual(runtime.liveStreams!.snapshot(), []);
    assert.deepEqual(report.node, report.native);

    const readRecording = async (origin: string) => {
      const request = requestAt(origin);
      const record = (await until(async () => (await request('/LiveTv/Recordings?fields=Path&enableImages=false')).Items
        .find((value: { Path: unknown }) => value.Path === recordingPath), Boolean, engine + ' must index the retried recording.') as { Id: unknown });
      const detail = await request(`/Items/${fixtureValue(record, "Id")}`);
      const { MediaSources: [source] } = await request(`/Items/${fixtureValue(record, "Id")}/PlaybackInfo`,
        { method: 'POST', body: { MediaSourceId: record.Id, EnableDirectPlay: true } });
      assert.ok(source?.Id, engine + ' must negotiate the saved recording.');
      const query = new URLSearchParams({ static: 'true', MediaSourceId: source.Id });
      const response = await fetch(origin + `/Videos/${fixtureValue(record, "Id")}/stream.ts?${query}`,
        { headers: { Authorization: authorization }, signal: t.signal });
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(response.status, 200, engine + ' must deliver the saved transport stream.');
      assert.equal(response.headers.get('content-type'), 'video/mp2t');
      const transport = describe(bytes);
      assert.deepEqual(transport, report.node.retry!.bytes);
      return { id: fixtureValue(record, "Id"), favorite: detail.UserData.IsFavorite, transport };
    };
    const recordingFiles = async () => ({ transport: describe(await readFile((recordingPath as Parameters<typeof readFile>[0]))),
      metadata: describe(await readFile((recordingPath as string).replace(/\.ts$/u, '.nfo'))),
      postProcessing: describe(await readFile(recordingPath + '.processed')),
      timersSha256: digest(await readFile(timersPath)) });
    const checkpoint = async () => {
      const snapshot = new SqliteDatabase(sqlitePath, { requireMigrationHistory: true });
      try { assert.equal(snapshot.database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()!.busy, 0); }
      finally { snapshot.close(); }
      await stoppedDatabase(sqlitePath);
    };
    const exchange = (report as typeof report & { exchange: unknown }).exchange = { node: await readRecording(nodeOrigin), files: await recordingFiles() } as { node: Awaited<ReturnType<typeof readRecording>>; files: Awaited<ReturnType<typeof recordingFiles>> } & {
      export?: Awaited<ReturnType<typeof exportCurrentSqlite>>;
      native?: Awaited<ReturnType<typeof readRecording>>;
      nativeContinued?: Awaited<ReturnType<typeof readRecording>>;
      nativeProxy?: unknown[];
      reimport?: Awaited<ReturnType<typeof transferDatabase>>;
      nodeReturned?: Awaited<ReturnType<typeof readRecording>>;
    };
    assert.equal(exchange.node.favorite, false);
    const schema = database.schemaName;
    await runtime.close(); runtime = undefined;
    database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema });
    const exported = path.join(root, 'node-recording.db');
    exchange.export = await exportCurrentSqlite(database, exported, { signal: t.signal });
    assert.equal(exchange.export.verified, true);
    await checkpoint();
    await installStoppedExport({ root, instanceRoot: referenceRoot, exported });
    recordingProxy = await startOwnedMediaProxy([{ filename: (recordingPath as string), contentType: 'video/mp2t',
      expected: { bytes: exchange.files.transport.length, sha256: exchange.files.transport.sha256 } }]);
    engine = 'native-restored';
    await startNative('native-restored-recording');
    exchange.native = await readRecording(nativeOrigin);
    assert.deepEqual(exchange.native, exchange.node);
    await requestAt(nativeOrigin)(`/UserFavoriteItems/${exchange.native.id}`, { method: 'POST' });
    exchange.nativeContinued = await readRecording(nativeOrigin);
    assert.deepEqual(exchange.nativeContinued, { ...exchange.node, favorite: true });
    await stopNative();
    await recordingProxy.close();
    exchange.nativeProxy = recordingProxy.report.requests
      .map(({ method, status, bodyBytes, sha256, completed }) => ({ method, status, bodyBytes, sha256, completed }));
    assert.deepEqual(recordingProxy.report.errors, []);
    assert.ok(recordingProxy.report.closed);
    assert.ok((exchange.nativeProxy as ReadonlyArray<{ method: string; status: number; completed: unknown; bodyBytes: number; sha256: string }>).some((value: { method: string; status: number; completed: unknown; bodyBytes: number; sha256: string }) => value.method === 'GET' && value.status === 200 && value.completed
      && value.bodyBytes === exchange.files.transport.length && value.sha256 === exchange.files.transport.sha256));
    assert.deepEqual(await recordingFiles(), exchange.files);

    returned = await createPostgresTestDatabase(null, 'live_dvr_return');
    await checkpoint();
    const continued = new SqliteDatabase(sqlitePath, { requireMigrationHistory: true, readOnly: true });
    try {
      exchange.reimport = await transferDatabase(continued, returned, { signal: t.signal, portableMountContract,
        instanceBinding: { serverId: configuration.serverId, originIdentityDigest: digest(await readFile(sqlitePath)) } });
    }
    finally { continued.close(); }
    engine = 'node-restored';
    runtime = await createTestRuntime({ ...await readInstanceConfiguration(referenceRoot), database: returned, storageConfiguration, portableMountContract });
    const returnedOrigin = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(value => value.scheme === 'http')!.port;
    exchange.nodeReturned = await readRecording(returnedOrigin);
    assert.deepEqual(exchange.nodeReturned, exchange.nativeContinued);
    assert.deepEqual(await recordingFiles(), exchange.files);
    await current.finish();
  } catch (error) { failure = publication.publicError(error); (report as typeof report & { error: string }).error = failure.message; }
  finally {
    for (const cleanup of [stopNative, () => recordingProxy?.close(), () => runtime?.close(), () => database && dropPostgresTestDatabase(database),
      () => returned && dropPostgresTestDatabase(returned), () => source && new Promise<void>((resolve, reject) => {
      source.closeAllConnections();
      source.close(error => error ? reject(error) : resolve());
    })]) try { await cleanup(); }
    catch (error) { failure ??= publication.publicError(error); }
    (report as typeof report & { upstream: Array<{ engine: string; holding: boolean; livePlayback: boolean; closed: boolean; }> }).upstream = upstream;
    try { await writeFile(path.join(root, 'capture.json'), JSON.stringify(report,
      (_key, value) => typeof value === 'bigint' ? value.toString() : value)); }
    finally { await publication.publishAndClose(); }
  }
  if (failure) throw failure;
}, { signal: t.signal })));
