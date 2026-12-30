import { observationVariants } from '../helpers/observation-variants.ts';
import { requireFixture, fixtureField, fixtureRows } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';


import { failureProperty } from '../../src/core/operation-failure.js';
import type { LosslessJsonValue } from '../../src/core/json.js';
import type { UserDataQueryDatabase } from '../../src/sessions/postgres-user-data-mutation.js';
import type { SessionInfo } from '../../src/sessions/session-contracts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createTestRuntime } from '../helpers/runtime.ts';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { quoteIdentifier } from '../../src/database/model.js';
import pg from 'pg';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { md5Guid } from '../../src/core/identity.js';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { guidN } from '../../src/sessions/user-data.js';
import { loadPostgresUserDataRows } from '../../src/sessions/postgres-user-data-mutation.js';
import { readLiveMediaInfoCache } from '../../src/playback/live-stream-info.js';
import { refreshGuideTaskId } from '../../src/tasks/refresh-guide-task.js';
import { validationExecutable, validationOutputRoot } from '../../tools/validation/paths.ts';
import { filterEvidenceJson } from '../../tools/compat/filter-reference-output.ts';
import { errorRecord, originalServer, originalWave, rawReader, sha256, socketClient, until, within } from './fixtures/live-stream-session-runtime/scenario.mts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';

export const requiredValidationServices = ['postgres'];
const discovery = declareFileTestResource('hdhomerun-discovery-65001', { enabled: Boolean(process.env.MEDIAMANAGER_TEST_POSTGRES) });

async function fileSnapshot(root: string) {
  const files: Array<{ path: string | Buffer<ArrayBuffer>; bytes: number; sha256: string }> = [];
  async function visit(directory: string, relative: string | Buffer<ArrayBuffer> = '') {
    let entries: import('node:fs').Dirent<string>[]; try { entries = await readdir(directory, { withFileTypes: true }); } catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return; throw error; }
    for (const entry of entries.toSorted((left, right) => left.name.localeCompare(right.name))) {
      const filename = path.join(directory, entry.name), name = relative ? relative + '/' + entry.name : entry.name;
      assert.equal(entry.isSymbolicLink(), false, 'Private fixture trees cannot contain an indirect input.');
      if (entry.isDirectory()) await visit(filename, name);
      else { const bytes = await readFile(filename); files.push({ path: name, bytes: bytes.length, sha256: sha256(bytes) }); }
    }
  }
  await visit(root); return files;
}

// M3U preparation queues Guide, including the official HDHomeRun discovery scan.
test('production PG official M3U raw HTTP readers compose with Session HTTP, WebSocket detach, UserData and runtime close', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 180000,
}, async t => discovery.run(async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-live-session-runtime-'));
  const output = path.join(validationOutputRoot(), 'live-stream-session-runtime-' + randomUUID()); await mkdir(output);
  const bytes = originalWave(), errors: unknown[] = [], readers: Array<ReturnType<typeof import('./fixtures/live-stream-session-runtime/scenario.mts').rawReader>> = [], sockets: Array<Awaited<ReturnType<typeof import('./fixtures/live-stream-session-runtime/scenario.mts').socketClient>>> = [], saved: Array<{ reason: string; userId: string; itemId: string }> = [], ended: SessionInfo[] = [], playback: Array<{ event: string; sessionId: unknown; position: unknown; playSessionId: unknown }> = [];
  const secrets = new Set<string>([process.env.MEDIAMANAGER_TEST_POSTGRES, 'controlled'].filter((value): value is NonNullable<typeof value> => Boolean(value)));
  const initialReport = { scope: 'production createRuntime with fresh real PostgreSQL; actual HTTP/WS, official M3U, original bytes and real ffprobe',
    input: { bytes: bytes.length, sha256: sha256(bytes), preparation: 'handwritten PCM WAV, served at .ts without an encoder' },
    phases: [] as Array<string>, requests: [] as Array<{ requestBody?: string | undefined; value?: LosslessJsonValue | undefined; text?: string | undefined; deviceId: string; route: string; method: string; status: number; }>, observations: [] as Array<{ label: string; streams: { ReaderCount: unknown; }[]; }>, userData: {} as {
      startMessages?: unknown;
      afterStarts?: import('../../src/sessions/user-data-contracts.js').UserDataRow[];
      sqlItemKey?: ReturnType<typeof guidN>;
      rawItemIds?: unknown[];
      progressSession?: unknown;
      beforeRuntimeClose?: import('../../src/sessions/user-data-contracts.js').UserDataRow[];
      preShutdown?: import('../../src/sessions/user-data-contracts.js').UserDataRow[];
      reopenedAfterShutdown?: import('../../src/sessions/user-data-contracts.js').UserDataRow[];
      saves?: typeof saved;
    }, phaseAcceptance: false, releaseAcceptance: false,
    actualNativeHttpCompared: false, actualSharedHttpStreamOpenExecuted: false, retainedTransportBufferExecuted: false };
  const report: typeof initialReport & {
    mediaProbe?: { executable: ReturnType<typeof validationExecutable>; actualFfprobeExecuted: boolean; cacheBytes: number; cacheSha256: ReturnType<typeof sha256>; cacheStreams: undefined | null | Array<null | import('../../src/playback/live-stream-info.js').LiveStreamValues<string>> };
    filesBeforePlayback?: Awaited<ReturnType<typeof fileSnapshot>>;
    pluginHostLease?: { path: string; pid: number; sha256: string;  removedAfterShutdown?: boolean; };
    filesAfterShutdown?: Awaited<ReturnType<typeof fileSnapshot>>;
    passed?: boolean;
    upstream?: Array<{ id: number; method: string | undefined; path: string | undefined; mode: string; bytesWritten: number; closed: boolean; finished: boolean; }>;
    rawReaders?: Array<{ sha256: string; label: string; url: string; events: Array<string>; received: number; cancelled: boolean; complete: boolean; }>;
    webSockets?: Array<{ label: string; messages: LosslessJsonValue[]; errors: Array<ReturnType<typeof errorRecord>>; closed: boolean; }>;
    sessionEnded?: typeof ended;
    playbackEvents?: typeof playback;
    diagnostics?: unknown;
    cleanup?: { postgresSchemasRemoved?: boolean; postgresError?: ReturnType<typeof errorRecord>; privateTreeRemoved?: boolean; privateTreeError?: ReturnType<typeof errorRecord> };
    failure?: ReturnType<typeof errorRecord>;
  } = initialReport;
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | undefined, runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined, source: Awaited<ReturnType<typeof originalServer>> | undefined, failure, closing: ReturnType<NonNullable<typeof runtime>["close"]> | undefined, channel: { Id: string ; Name: string; }, cacheFile: ReturnType<typeof path.join>, cacheBytes: Awaited<ReturnType<typeof readFile>>, origin: string, openToken: string;
  const mark = async (phase: string) => {
    report.phases.push(phase); await appendFile(path.join(output, 'progress.log'), phase + '\n');
  };
  const observe = (label: string) => {
    const snapshot = runtime!.liveStreams!.snapshot(); report.observations.push({ label, streams: snapshot }); return snapshot;
  };
  const userRows = (db: UserDataQueryDatabase) => loadPostgresUserDataRows(db, null, [channel.Id]);
  try {
    source = await originalServer(bytes);
    const programDataPath = path.join(root, 'data'), cachePath = path.join(programDataPath, 'cache');
    await mkdir(cachePath, { recursive: true });
    await writeFile(path.join(cachePath, 'sd-countries.json'), '{"Controlled":[]}\n');
    const playlist = path.join(programDataPath, 'source.m3u');
    const playlistBytes = Buffer.from('#EXTM3U\n#EXTINF:-1 tvg-id="memory-original" tvg-chno="1",Original byte channel\n' + source.origin + '/original.ts\n');
    await writeFile(playlist, playlistBytes);
    database = await createPostgresTestDatabase(null, 'live_session');
    t.signal.throwIfAborted();
    runtime = await createTestRuntime({ database, programDataPath, cachePath, configuration: { IsStartupWizardCompleted: true },
      serverId: 'live-stream-session-runtime', mediaEncoderOptions: { startupFFmpegPath: validationExecutable('ffmpeg') }, probeOptions: { timeoutMs: 15000 },
      onError: error => errors.push(error) });
    assert.ok(runtime.liveTvSources && runtime.liveTvTuners && runtime.liveStreams && runtime.liveStreamProbe);
    runtime.userData.on('UserDataSaved', event => saved.push({ reason: event.SaveReason, userId: guidN(event.UserId), itemId: guidN(event.Item.Id) }));
    runtime.sessions.on('SessionEnded', event => ended.push(event.SessionInfo));
    for (const event of ['PlaybackStart', 'PlaybackProgress', 'PlaybackStopped'] as const) runtime.sessions.on(event, (value: { Session: { Id: unknown }; PlaybackPositionTicks: unknown; PlaySessionId: unknown }) => playback.push({ event,
      sessionId: value.Session.Id, position: value.PlaybackPositionTicks, playSessionId: value.PlaySessionId }));
    await runtime.plugins.configure('m3u', { allowedPrivateOrigins: [source.origin] });
    const admin = await runtime.users.createUser({ Name: 'Original administrator', Password: 'controlled' });
    await runtime.users.updatePolicy(admin.Id, { ...requireFixture(await runtime.users.getUser(admin.Id), 'persisted test user').Policy, IsAdministrator: true });
    const firstUser = await runtime.users.createUser({ Name: 'Original first', Password: 'controlled' });
    const secondUser = await runtime.users.createUser({ Name: 'Original second', Password: 'controlled' });
    origin = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port;

    const authorization = (client: { deviceId: string; token?: string }) => 'MediaBrowser Client="OriginalRuntime", Device="HTTP and WS", DeviceId="' + client.deviceId + '", Version="1", Token="' + (client.token ?? '') + '"';
    const request = async (client: { deviceId: string; }, route: string, { method = 'GET', body }: { method?: string; body?: { Type?: string; Url?: string; AllowStreamSharing?: boolean; TunerCount?: number;  Username?: unknown; OpenToken?: string; LiveStreamId?: unknown; Pw?: string; ItemId?: string; PositionTicks?: number | bigint; } } = {}) => {
      const response = await fetch(origin + route, { method, signal: AbortSignal.timeout(30000), headers: { Authorization: authorization(client), Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: stringifyNativeJson(body) }) });
      const text = await response.text(); let value: ReturnType<typeof parseLosslessJson> | undefined; if (text && response.headers.get('content-type')?.startsWith('application/json')) value = parseLosslessJson(text);
      report.requests.push({ deviceId: client.deviceId, route, method, status: response.status,
        ...(route === '/Users/AuthenticateByName' ? {} : { value, text, ...(body === undefined ? {} : { requestBody: stringifyNativeJson(body) }) }) });
      return { status: response.status, value };
    };
    const login = async (user: { Name: unknown; Id: unknown }, deviceId: string) => {
      const initialClient = { deviceId };
      const client: typeof initialClient & { token?: undefined | string; sessionId?: string; userId?: unknown } = initialClient; const response = await request(client, '/Users/AuthenticateByName', { method: 'POST', body: { Username: user.Name, Pw: 'controlled' } });
      assert.equal(response.status, 200); client.token = ((response.value! as Record<string, unknown>).AccessToken as undefined | string); client.sessionId = ((fixtureValue(response.value!, "SessionInfo") as Record<string, unknown>).Id as undefined | string); client.userId = user.Id;
      if (client.token !== undefined) secrets.add(client.token);
      return client;
    };
    const administrator = await login(admin, 'original-administrator'), first = await login(firstUser, 'original-first'), second = await login(secondUser, 'original-second');
    const configured = await request(administrator, '/LiveTv/TunerHosts', { method: 'POST', body: { Type: 'm3u', Url: playlist, AllowStreamSharing: true, TunerCount: 0 } });
    assert.equal(configured.status, 200);
    await until(async () => {
      const task = await runtime!.tasks.get(refreshGuideTaskId);
      const response = await request(first, '/LiveTv/Channels?enableImages=false'); assert.equal(response.status, 200);
      return { task, channels: fixtureRows(response.value, 'Items') };
    }, state => {
      if (!state.task) return false;
      if (state.task.State === 'Idle' && state.task.LastExecutionResult?.Status === 'Failed') throw new Error('The real official-M3U guide failed: ' + stringifyNativeJson(state.task));
      if (state.task.State !== 'Idle' || state.task.LastExecutionResult?.Status !== 'Completed' || state.channels.length !== 1) return false;
      channel = (state.channels[0] as typeof channel); return true;
    }, 'official M3U guide channel', 60000);
    assert.equal(channel!.Name, 'Original byte channel');
    const discovery = await request(first, '/Items/' + channel!.Id + '/PlaybackInfo'); assert.equal(discovery.status, 200);
    assert.equal(fixtureValue(discovery.value!, "MediaSources", "length"), 1); openToken = ((fixtureValue(discovery.value!, "MediaSources") as Array<Record<string, unknown>>)[0].OpenToken as string);
    assert.equal((fixtureValue(discovery.value!, "MediaSources") as Array<Record<string, unknown>>)[0].Path, source.origin + '/original.ts');
    assert.equal(source.records.length, 0, 'Discovery must not acquire original bytes.');
    const open = async (client: { deviceId: string; }) => {
      const response = await request(client, '/LiveStreams/Open', { method: 'POST', body: { OpenToken: openToken, ItemId: channel.Id } });
      assert.equal(response.status, 200); assert.equal((fixtureValue(response.value!, "MediaSource") as Record<string, unknown>).SupportsTranscoding, false);
      assert.equal((fixtureValue(response.value!, "MediaSource") as Record<string, unknown>).Protocol, 'Http'); assert.equal(new URL(((fixtureValue(response.value!, "MediaSource") as Record<string, unknown>).Path as string | URL)).origin, origin);
      assert.match(new URL(((fixtureValue(response.value!, "MediaSource") as Record<string, unknown>).Path as string | URL)).pathname, /^\/LiveTv\/LiveStreamFiles\/[a-f0-9]{32}\/stream\.ts$/u);
      return (response.value! as Record<string, unknown>).MediaSource;
    };
    const warmed = await open(first);
    cacheFile = path.join(cachePath, 'mediainfo', md5Guid(openToken) + '.json'); cacheBytes = await readFile(cacheFile);
    const cache = readLiveMediaInfoCache(cacheBytes);
    assert.equal(fixtureField(cache!.MediaStreams![0]!, "Codec"), 'pcm_s16le'); assert.equal(cache!.MediaStreams![0]!.Index, 0);
    report.mediaProbe = { executable: validationExecutable('ffprobe'), actualFfprobeExecuted: true,
      cacheBytes: cacheBytes.length, cacheSha256: sha256(cacheBytes), cacheStreams: cache!.MediaStreams };
    assert.equal(fixtureValue(warmed, "MediaStreams", 0, "Codec"), 'pcm_s16le'); assert.equal(fixtureValue(warmed, "MediaStreams", 0, "Index"), -1);
    assert.equal(source.records.length, 1); assert.equal(source.records[0].mode, 'finite'); assert.equal(source.records[0].bytesWritten, bytes.length);
    const identity = fixtureValue(warmed, 'LiveStreamId');
    assert.ok(typeof identity === 'string');
    const inspect = (client: typeof first, LiveStreamId: unknown, prefix = '') =>
      request(client, prefix + '/LiveStreams/MediaInfo', { method: 'POST', body: { LiveStreamId } });
    // Domain rejections reach the runtime error observer. Match each one
    // to the request that caused it and retain the clean shutdown check.
    const rejected = (response: { status: number }, status: number, message: string) => {
      assert.equal(response.status, status);
      assert.deepEqual(errors.map(error => [failureProperty(error, 'status'), failureProperty(error, 'message')]),
        [[status, message]]);
      errors.shift();
    };
    const denied = 'User is not permitted to access this live stream.';
    for (const invalid of ['', ' ', null, 18, {}]) assert.equal((await inspect(first, invalid)).status, 400);
    rejected(await inspect(second, identity), 403, denied);
    const existing = (client: typeof first, LiveStreamId: unknown = identity) => request(client, '/Items/' + channel.Id + '/PlaybackInfo',
      { method: 'POST', body: { LiveStreamId } });
    rejected(await existing(second), 403, denied);
    assert.equal((await existing(first)).status, 200);
    const unrelated = { ItemId: channel!.Id, MediaSourceId: fixtureValue(warmed, 'Id'), LiveStreamId: identity,
      PlaySessionId: randomUUID().replaceAll('-', ''), PositionTicks: 0, PlayMethod: 'DirectStream' };
    for (const route of ['/Sessions/Playing', '/Sessions/Playing/Progress']) {
      rejected(await request(second, route, { method: 'POST', body: unrelated }), 403,
        'The live stream does not belong to this playback.');
    }
    assert.equal(runtime.sessions.getSession(second.sessionId!).NowPlayingItem, null);
    rejected(await request(second, '/Sessions/Playing/Stopped', { method: 'POST',
      body: { ...unrelated, PositionTicks: -1 } }), 400, "The PlaybackStopInfo's PositionTicks was negative. (Parameter 'info')");
    assert.equal((await existing(first)).status, 200, 'A rejected Stop must leave another viewer connected.');
    rejected(await inspect(first, 'missing'), 404, 'Live stream not found.');
    for (const prefix of ['', '/emby']) {
      const current = await inspect(first, identity.toUpperCase(), prefix);
      assert.equal(current.status, 200);
      assert.equal(fixtureValue(current.value, 'LiveStreamId'), identity);
      assert.equal(fixtureValue(current.value, 'MediaStreams', 0, 'Codec'), 'pcm_s16le');
      assert.equal(fixtureValue(current.value, 'MediaStreams', 0, 'Index'), 0);
      assert.equal(fixtureValue(current.value, 'Path'), fixtureValue(warmed, 'Path'));
    }
    assert.equal(source.records.length, 1, 'Refreshing tracks must reuse retained bytes from the original tuner.');
    assert.equal(runtime.liveStreams.snapshot()[0].ConsumerCount, 1);
    assert.equal(runtime.liveStreams.snapshot()[0].ReaderCount, 0);
    assert.deepEqual(await readFile(cacheFile), cacheBytes);
    assert.equal((await request(first, '/LiveStreams/Close?liveStreamId=' + (warmed as Record<string, unknown>).LiveStreamId, { method: 'POST' })).status, 204);
    rejected(await inspect(first, identity), 404, 'Live stream not found.');
    assert.deepEqual(observe('actual ffprobe warm owner closed'), []);
    await mark('official-m3u-guide-real-open-ffprobe-cache');
    source.hold();
    const firstSource = (await open(first) as { LiveStreamId: unknown; Path: string | URL }), secondSource = (await open(second) as { Path: string | URL }), liveId = firstSource.LiveStreamId;
    assert.equal(fixtureValue(secondSource, "LiveStreamId"), liveId); assert.equal(secondSource.Path, firstSource.Path);
    assert.equal(source.records.length, 2, 'Two public consumers retain one actual original HTTP input.');
    const held = source.records[1]; assert.equal(held.mode, 'held'); assert.equal(held.bytesWritten, source.prefixLength);
    assert.equal(observe('two public opens, no readers')[0].ConsumerCount, 2);
    assert.equal(runtime.liveStreams.snapshot()[0].ReaderCount, 0, 'A real typed-cache hit must not open a probe reader.');
    // Take the lock after tuner registration so discovery and item creation
    // run normally. The response never delivers its new public owner.
    const table = quoteIdentifier(database.schemaName) + '."BaseItems"';
    const lock = new pg.Client({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES });
    await lock.connect();
    const context = runtime.library.getPlaybackContext.bind(runtime.library);
    const intercept = t.mock.method(runtime.library, 'getPlaybackContext', async (...args: Parameters<typeof context>) => {
      await lock.query('LOCK TABLE ' + table + ' IN ACCESS EXCLUSIVE MODE');
      return context(...args);
    });
    try {
      const readers = async () => (await lock.query(`SELECT DISTINCT pid FROM pg_locks WHERE NOT granted
        AND relation = $1::regclass AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`, [table])).rows.length;
      for (const [route, body] of [
        ['/LiveStreams/Open', { OpenToken: openToken, ItemId: channel!.Id }],
        ['/Items/' + channel!.Id + '/PlaybackInfo', { AutoOpenLiveStream: true }],
      ] as const) {
        await lock.query('BEGIN');
        const controller = new AbortController();
        const pending = fetch(origin + route, { method: 'POST', signal: controller.signal,
          headers: { Authorization: authorization(first), 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
          .then(response => response.status, (error: Error) => error.name);
        try {
          await until(readers, count => count === 1, route + ' waits for track selection');
          assert.equal(observe(route + ' awaiting response')[0].ConsumerCount, 3);
          controller.abort();
          assert.equal(await pending, 'AbortError');
          await until(readers, count => count === 0, route + ' releases the database reader');
          await until(() => runtime!.liveStreams!.snapshot(), rows => rows.length === 1 && rows[0].ConsumerCount === 2,
            route + ' releases only the abandoned owner');
        } finally {
          controller.abort();
          await lock.query('ROLLBACK');
        }
        assert.equal((await existing(first, liveId)).status, 200);
        assert.equal((await existing(second, liveId)).status, 200);
        assert.equal(source.records.length, 2);
        assert.equal(held.closed, false);
      }
    } finally {
      intercept.mock.restore();
      await lock.end();
    }
    assert.deepEqual(await readFile(cacheFile), cacheBytes);
    report.filesBeforePlayback = await fileSnapshot(root);
    const hostLockPath = path.join(programDataPath, 'plugins', 'node', 'host.lock');
    const hostLock = await readFile(hostLockPath), hostLockRelative = path.relative(root, hostLockPath).replaceAll('\\', '/');
    assert.equal(JSON.parse(hostLock.toString()).pid, process.pid, 'The diagnostic lock must belong to this actual plugin host.');
    assert.equal(report.filesBeforePlayback.find((file) => file.path === hostLockRelative)?.sha256, sha256(hostLock));
    report.pluginHostLease = { path: hostLockRelative, pid: process.pid, sha256: sha256(hostLock) };
    const adminSocket = await socketClient(origin, administrator.token, 'administrator'); sockets.push(adminSocket);
    adminSocket.socket.send('{"MessageType":"SessionsStart","Data":"0,0"}'); await adminSocket.barrier();
    const firstSocket = await socketClient(origin, first.token, 'first playback'); sockets.push(firstSocket);
    const secondSocket = await socketClient(origin, second.token, 'second playback one'); sockets.push(secondSocket);
    const secondSocketOther = await socketClient(origin, second.token, 'second playback two'); sockets.push(secondSocketOther);
    const firstPlay = randomUUID().replaceAll('-', ''), secondPlay = randomUUID().replaceAll('-', ''), exactPosition = 9007199254740993n;
    const playing = (sourceInfo: typeof firstSource | typeof secondSource | typeof finalSource, playSessionId: string, position = 0n) => ({ ItemId: channel.Id, MediaSourceId: fixtureValue(sourceInfo, "Id"),
      LiveStreamId: observationVariants(sourceInfo).LiveStreamId, PlaySessionId: playSessionId, PositionTicks: position, PlayMethod: 'DirectStream', IsPaused: true, CanSeek: false });
    assert.equal((await request(first, '/Sessions/Playing', { method: 'POST', body: playing(firstSource, firstPlay) })).status, 204);
    assert.equal((await request(second, '/Sessions/Playing', { method: 'POST', body: playing(secondSource, secondPlay) })).status, 204);
    await adminSocket.message('Sessions', message => fixtureRows(message, 'Data').some((value) => value.Id === first.sessionId && fixtureField(value.NowPlayingItem, 'Id') === channel.Id)
      && fixtureRows(message, 'Data').some((value) => value.Id === second.sessionId && fixtureField(value.NowPlayingItem, 'Id') === channel.Id));
    const playingChannelChanged = (message: LosslessJsonValue) => fixtureRows(message, 'Data', 'UserDataList')
      .some(data => data.ItemId === channel.Id && data.PlayCount === 1);
    const firstChange = await firstSocket.message('UserDataChanged', playingChannelChanged);
    const forSecondSession = (message: NonNullable<typeof firstChange>) =>
      message.MessageType === 'UserDataChanged' && playingChannelChanged(message);
    const secondMessages = await until(() => [...secondSocket.record.messages, ...secondSocketOther.record.messages],
      values => values.some(forSecondSession), 'second session UserDataChanged');
    const secondChange = secondMessages.find(forSecondSession);
    report.userData.startMessages = [firstChange, secondChange];
    const readData = async (client: { deviceId: string; }) => {
      const response = await request(client, '/UserItems/' + channel.Id + '/UserData'); assert.equal(response.status, 200); return response.value;
    };
    const assertLiveData = (data: LosslessJsonValue | undefined, count: number) => { assert.equal((data! as Record<string, unknown>).PlayCount, count); assert.equal((data! as Record<string, unknown>).PlaybackPositionTicks, 0); assert.equal((data! as Record<string, unknown>).Played, false); assert.ok((data! as Record<string, unknown>).LastPlayedDate); };
    assertLiveData(await readData(first), 1); assertLiveData(await readData(second), 1);
    report.userData.afterStarts = await database.withConnection(userRows);
    report.userData.sqlItemKey = guidN(channel!.Id);
    report.userData.rawItemIds = [...new Set(report.userData.afterStarts.map((row) => row.ItemId))];
    assert.deepEqual([...new Set(report.userData.afterStarts.map((row) => guidN(row.UserId)))].sort(),
      [guidN(firstUser.Id), guidN(secondUser.Id)].sort(), 'SQL readback must contain both committed playback users before testing shutdown preservation.');
    assert.ok(report.userData.afterStarts.every((row) => guidN(row.ItemId) === report.userData.sqlItemKey && row.PlayCount === 1));
    assert.equal((await request(first, '/Sessions/Playing/Progress', { method: 'POST', body: playing(firstSource, firstPlay, exactPosition) })).status, 204);
    const progressSnapshot = await adminSocket.message('Sessions', message => fixtureRows(message, 'Data').some((value) => value.Id === first.sessionId && fixtureField(value.PlayState, 'PositionTicks') === exactPosition));
    report.userData.progressSession = fixtureRows(progressSnapshot, 'Data').find(value => value.Id === first.sessionId);
    assertLiveData(await readData(first), 1);
    const firstReader = rawReader(firstSource.Path, 'first raw reader'); readers.push(firstReader);
    await firstReader.waitBytes(source.prefixLength); assert.deepEqual(firstReader.bytes(), bytes.subarray(0, source.prefixLength));
    const secondReader = (rawReader(secondSource.Path, 'second raw reader') as (ReturnType<typeof import('./fixtures/live-stream-session-runtime/scenario.mts').rawReader>) & { record: { events: Array<unknown>; expectedEnd: string; complete: unknown } }); readers.push(secondReader);
    await until(() => runtime!.liveStreams!.snapshot(), (values: Array<{ ReaderCount: number }>) => values.length === 1 && values[0].ReaderCount === 2, 'both HTTP readers');
    observe('both actual HTTP readers admitted');
    await source.write(held.id, source.prefixLength, source.middleEnd);
    await firstReader.waitBytes(source.middleEnd); await secondReader.waitBytes(source.middleEnd);
    assert.deepEqual(firstReader.bytes(), bytes.subarray(0, source.middleEnd));
    assert.deepEqual(secondReader.bytes(), bytes.subarray(0, source.middleEnd), 'Both readers replay the short retained input from its start.');
    report.retainedTransportBufferExecuted = true;
    for (const reader of readers) { assert.equal(fixtureValue(reader, "record", "status"), 200); assert.equal(fixtureValue(reader, "record", "contentType"), 'video/mp2t'); assert.equal(fixtureValue(reader, "record", "contentRange"), null); }
    await firstReader.cancel();
    await until(() => runtime!.liveStreams!.snapshot(), (values: Array<{ ReaderCount: number }>) => values.length === 1 && values[0].ReaderCount === 1, 'cancelled reader release');
    assert.equal(observe('one reader cancelled, both public consumers retained')[0].ConsumerCount, 2); assert.equal(held.closed, false);
    await mark('real-http-bytes-two-readers-cancel-isolated');
    const changeCount = firstSocket.record.messages.length;
    assert.equal((await request(first, '/Sessions/Playing/Stopped', { method: 'POST', body: playing(firstSource, firstPlay, exactPosition) })).status, 204);
    assert.equal(observe('first HTTP Stop leaves second public consumer')[0].ConsumerCount, 1);
    rejected(await existing(first), 403, denied);
    assert.equal((await existing(second)).status, 200, 'Stop must release the reporting viewer, not the most recent opener.');
    assert.equal(runtime.sessions.getSession(first.sessionId!).NowPlayingItem, null);
    assert.equal((runtime.sessions.getSession(second.sessionId!).NowPlayingItem as Record<string, unknown>).Id, channel!.Id);
    assertLiveData(await readData(first), 1);
    await adminSocket.message('Sessions', message => fixtureRows(message, 'Data').some((value) => value.Id === first.sessionId && value.NowPlayingItem == null)
      && fixtureRows(message, 'Data').some((value) => value.Id === second.sessionId && fixtureField(value.NowPlayingItem, 'Id') === channel.Id));
    await firstSocket.message('UserDataChanged', value => firstSocket.record.messages.indexOf(value) >= changeCount && fixtureRows(value, 'Data', 'UserDataList').some((data) => data.ItemId === channel.Id));
    const endedBefore = ended.length; await secondSocket.close(); await secondSocketOther.barrier();
    assert.equal(ended.length, endedBefore); assert.equal(observe('first of two WebSockets disconnected')[0].ConsumerCount, 1);
    await source.write(held.id, source.middleEnd, bytes.length); await secondReader.waitBytes(bytes.length);
    assert.deepEqual(secondReader.bytes(), bytes); assert.equal(held.closed, false);
    assert.equal(secondReader.record.events.includes('response-close'), false); assert.equal(runtime.liveStreams.snapshot()[0].ReaderCount, 1);
    secondReader.record.expectedEnd = 'last session WebSocket disconnect';
    await secondSocketOther.close();
    await until(() => ended, (values: Array<{ Id: unknown }>) => values.some((value) => value.Id === second.sessionId), 'last-controller SessionEnded');
    await within(secondReader.closed, 'last WS detach closes its independent HTTP reader');
    await until(() => held.closed, (value) => value, 'last session closes original HTTP input');
    assert.deepEqual(observe('last WS detach removes public input and readers'), []);
    assert.equal(secondReader.record.complete, false, 'The held live response ends through owner cancellation, not a forged EOF.');
    assert.throws(() => runtime!.sessions.getSession(second.sessionId!), { status: 404 });
    await adminSocket.message('Sessions', message => fixtureRows(message, 'Data').every((value) => value.Id !== second.sessionId));
    report.userData.beforeRuntimeClose = await database.withConnection(userRows);
    assert.equal(saved.filter(event => event.userId === guidN(second.userId) && event.reason === 'PlaybackFinished').length, 0, 'Native controller detach closes the live owner without inventing a Stop report.');
    await mark('http-stop-and-final-ws-detach-distinct-owners');
    const finalClient = await login(firstUser, 'original-runtime-close');
    const finalSocket = await socketClient(origin, finalClient.token, 'runtime-close playback'); sockets.push(finalSocket);
    const finalSource = (await open(finalClient) as { Path: string | URL }), finalPlay = randomUUID().replaceAll('-', '');
    assert.equal((await request(finalClient, '/Sessions/Playing', { method: 'POST', body: playing(finalSource, finalPlay) })).status, 204);
    const finalReader = (rawReader(finalSource.Path, 'runtime-close raw reader') as (ReturnType<typeof import('./fixtures/live-stream-session-runtime/scenario.mts').rawReader>) & { record: { events: Array<unknown>; expectedEnd: string; complete: unknown } }); readers.push(finalReader);
    await finalReader.waitBytes(source.prefixLength); assert.deepEqual(finalReader.bytes(), bytes.subarray(0, source.prefixLength));
    const finalInput = source.records[2]; assert.ok(finalInput && !finalInput.closed); assert.equal(source.records.length, 3);
    assert.equal(observe('runtime close admitted reader and live session')[0].ConsumerCount, 1);
    assert.equal(runtime.liveStreams.snapshot()[0].ReaderCount, 1); assert.equal(finalReader.record.events.includes('response-close'), false);
    finalReader.record.expectedEnd = 'runtime shutdown';
    report.userData.preShutdown = await database.withConnection(userRows);
    assertLiveData(await readData(finalClient), 2);
    await mark('runtime-close-with-active-ws-public-owner-and-pending-byte-read');
    closing = runtime.close(); await within(closing, 'production runtime close with original byte read and WebSockets');
    await within(Promise.all([finalReader.closed, finalSocket.closed, adminSocket.closed, firstSocket.closed]), 'runtime HTTP and WS transports close');
    await until(() => finalInput.closed, (value) => value, 'runtime closes final original HTTP input');
    assert.equal(finalReader.record.complete, false); assert.deepEqual(observe('runtime fully closed'), []);
    assert.deepEqual(finalReader.bytes(), bytes.subarray(0, source.prefixLength));
    assert.ok(runtime.networkHost.listeners.every(entry => !entry.server.listening)); assert.equal(database.closed, true);
    assert.throws(() => runtime!.sessions.getSession(finalClient.sessionId!), { status: 404 });
    assert.equal(fixtureValue(finalSocket, "record", "closeCode"), 1000); assert.equal(fixtureValue(finalSocket, "record", "closeReason"), 'System Shutdown');
    assert.deepEqual(await readFile(cacheFile), cacheBytes); assert.deepEqual(await readFile(playlist), playlistBytes);
    const reopened = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema: database.schemaName });
    try { report.userData.reopenedAfterShutdown = await reopened.withConnection(userRows); }
    finally { await reopened.close(); }
    assert.deepEqual(report.userData.reopenedAfterShutdown, report.userData.preShutdown, 'Runtime shutdown cannot drop or invent a playback UserData save.');
    const actualRows = report.userData.reopenedAfterShutdown;
    for (const user of [firstUser, secondUser]) {
      const rows = actualRows.filter((row) => guidN(row.UserId) === guidN(user.Id)); assert.ok(rows.length > 0);
      for (const row of rows) { assert.equal(row.PlayCount, user === firstUser ? 2 : 1); assert.equal(row.PlaybackPositionTicks, 0n); assert.equal(row.Played, false); }
    }
    report.filesAfterShutdown = await fileSnapshot(root);
    await assert.rejects(readFile(hostLockPath), { code: 'ENOENT' }); report.pluginHostLease.removedAfterShutdown = true;
    const isRetainedInput = (file: NonNullable<typeof report['filesBeforePlayback']>[number]) => /^data\/cache\/livetv\/mediamanager-live-[a-f0-9-]+\.ts$/u.test(String(file.path));
    assert.equal(report.filesBeforePlayback.filter(isRetainedInput).length, 1);
    assert.deepEqual(report.filesAfterShutdown, report.filesBeforePlayback.filter((file) => file.path !== hostLockRelative && !isRetainedInput(file)),
      'Shutdown removes its owned plugin-host lock and retained input and preserves persistent bytes.');
    assert.equal(source.records.every(value => value.closed), true); assert.deepEqual(errors, []);
    for (const client of sockets) assert.deepEqual(client.record.errors, []);
    assert.deepEqual(saved.map(value => value.reason), ['PlaybackStart', 'PlaybackStart', 'PlaybackProgress', 'PlaybackFinished', 'PlaybackStart']);
    assert.deepEqual(playback.map(value => value.event), ['PlaybackStart', 'PlaybackStart', 'PlaybackProgress', 'PlaybackStopped', 'PlaybackStart']);
    await mark('runtime-closed-pg-reopened-and-input-bytes-preserved');
    report.passed = true;
  } catch (error) { failure = error; }
  finally {
    for (const reader of readers) reader.destroy();
    for (const client of sockets) client.terminate();
    try { await source?.close(); } catch (error) { failure ??= error; }
    try { if (runtime) await within(closing ?? runtime.close(), 'finally runtime drain'); } catch (error) { failure ??= error; }
    report.upstream = source?.records; report.rawReaders = readers.map(reader => ({ ...reader.record, sha256: sha256(reader.bytes()) }));
    report.webSockets = sockets.map(client => client.record); report.userData.saves = saved; report.sessionEnded = ended; report.playbackEvents = playback;
    report.diagnostics = (errors as Array<Parameters<typeof errorRecord>[0]>).map(errorRecord); report.cleanup = {};
    try { await dropPostgresTestDatabase(database); report.cleanup!.postgresSchemasRemoved = true; }
    catch (error) { failure ??= error; report.cleanup!.postgresError = errorRecord((error as { name: string; code?: unknown; message: string; stack: undefined | string; })); }
    try {
      assert.equal(path.dirname(root), path.resolve(os.tmpdir())); assert.ok(path.basename(root).startsWith('mm-live-session-runtime-'));
      await rm(root, { recursive: true, force: true }); report.cleanup!.privateTreeRemoved = true;
    } catch (error) { failure ??= error; report.cleanup!.privateTreeError = errorRecord((error as { name: string; code?: unknown; message: string; stack: undefined | string; })); }
    if (failure) { report.passed = false; report.failure = errorRecord((failure as { name: string; code?: unknown; message: string; stack: undefined | string; })); }
    await writeFile(path.join(output, 'report.json'), filterEvidenceJson(report, secrets));
  }
  if (failure) throw failure;
}, { signal: t.signal }));
