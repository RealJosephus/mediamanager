import { assertDisconnectedReads } from '../helpers/disconnected-reads.ts';
import { fixtureField, requireFixture } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { ConnectionOperation } from '../../src/database/postgres.js';
import type { TimerIdentity } from '../../src/library/live-tv-timers-service.js';


import type { BinaryLike } from 'node:crypto';
import { testDouble } from '../helpers/test-double.ts';
import { createTestApplication } from '../helpers/application.ts';
import { listeningPort } from '../helpers/listening-port.ts';
import type { Server } from 'node:http';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { PostgresQueryArguments, PostgresQueryConfig, PostgresRow } from '../../src/database/postgres-contracts.js';
import type { PathLike, RmOptions } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { DomainStore } from '../../src/database/domain-store.js';
import { md5Guid } from '../../src/core/identity.js';
import { initializeLiveTvState } from '../../src/database/live-tv-state-import.js';
import { quoteIdentifier as q } from '../../src/database/model.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { createApplication } from '../../src/http/application.js';
import { AuthenticationService } from '../../src/users/authentication-service.js';
import { LiveTvDvr } from '../../src/library/live-tv-dvr.js';
import { decodeLiveTvDocument, liveTvStateKey, type LiveTvTimer } from '../../src/library/live-tv-state.js';
import { LiveTvTimersService } from '../../src/library/live-tv-timers-service.js';
import { planSeriesEpisodes } from '../../src/library/live-tv-series-schedule.js';
import { LibraryService } from '../../src/library/library-service.js';
import { guideChannelId } from '../../src/library/live-tv-guide-channel.js';
import { guideProgramId } from '../../src/library/live-tv-guide-program.js';
import { cleanValue } from '../../src/library/records.js';
import { attachLibraryNavigation } from './navigation-fixture.ts';
import { testFileSystem } from '../storage/plugin-files.ts';
import { openStorageFixture } from '../storage/configured-fixture.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase,
  postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';

export const requiredValidationServices = ['postgres'];

const hash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');

function timerFromInput(value: Partial<LiveTvTimer>) {
  const { entries, issue } = decodeLiveTvDocument('timers', JSON.stringify([value]));
  assert.equal(issue, null);
  return requireFixture(entries[0], 'decoded recording timer');
}

async function bounded<T>(promise: Promise<T>, timeoutMs = 10_000) {
  const controller = new AbortController();
  try {
    return await Promise.race([
      promise,
      setTimeout(timeoutMs, undefined, { signal: controller.signal }).then(() => {
        throw new Error(`Operation exceeded ${timeoutMs}ms`);
      }),
    ]);
  } finally { controller.abort(); }
}

function timerService(store: DomainStore<PostgresDatabase>, dataPath: string) {
  return new LiveTvTimersService({
    store,
    dataPath,
    serverId: 'live-tv-timer-postgres',
    loadProgramDtos: async () => new Map(),
  });
}

async function timerFixture(t: import('node:test').TestContext, prefix: string, { timers, seriesTimers = '[]' }: { timers: string | ((root: string) => string); seriesTimers?: string }) {
  const dataPath = await mkdtemp(path.join(tmpdir(), 'mm-live-tv-timer-postgres-'));
  const stateDirectory = path.join(dataPath, 'livetv');
  const timerFile = path.join(stateDirectory, 'timers.json');
  const seriesFile = path.join(stateDirectory, 'seriestimers.json');
  let primaryDatabase: Awaited<ReturnType<typeof createPostgresTestDatabase>>, secondaryDatabase: Awaited<ReturnType<typeof PostgresDatabase.open>>, primaryStore: DomainStore<PostgresDatabase>, secondaryStore: DomainStore<PostgresDatabase>, primaryService: ReturnType<typeof timerService>, secondaryService: ReturnType<typeof timerService>;
  t.after(async () => {
    const errors = [];
    for (const service of [primaryService, secondaryService]) if (service) {
      try { await service.close(); } catch (error) { errors.push(error); }
    }
    for (const store of [primaryStore, secondaryStore]) if (store) {
      try { await store.close(); } catch (error) { errors.push(error); }
    }
    try { await dropPostgresTestDatabase(primaryDatabase); } catch (error) { errors.push(error); }
    try {
      assert.equal(path.dirname(path.resolve(dataPath)), path.resolve(tmpdir()));
      assert.ok(path.basename(dataPath).startsWith('mm-live-tv-timer-postgres-'));
      await rm(dataPath, { recursive: true });
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Live TV timer PostgreSQL fixture cleanup failed.');
  });
  await mkdir(stateDirectory, { recursive: true });
  await writeFile(timerFile, typeof timers === 'function' ? timers(dataPath) : timers, { flag: 'wx' });
  await writeFile(seriesFile, seriesTimers, { flag: 'wx' });
  primaryDatabase = await createPostgresTestDatabase(null, prefix, { max: 3 });
  primaryStore = new DomainStore<PostgresDatabase>(primaryDatabase);
  assert.equal(await primaryStore.transaction(database => initializeLiveTvState(database, { dataPath })), true);
  secondaryDatabase = await PostgresDatabase.open({
    connectionString: postgresTestConnectionString,
    schema: primaryDatabase.schemaName,
    max: 3,
  });
  secondaryStore = new DomainStore<PostgresDatabase>(secondaryDatabase);
  primaryService = timerService(primaryStore, dataPath);
  secondaryService = timerService(secondaryStore, dataPath);
  return { dataPath, stateDirectory, timerFile, seriesFile, primaryDatabase, secondaryDatabase,
    primaryStore, secondaryStore, primaryService, secondaryService };
}

async function savedState(database: PostgresDatabase) {
  const raw = await database.getState(liveTvStateKey);
  assert.equal(typeof raw, 'string');
  return { raw, value: JSON.parse(raw!) };
}

async function assertSourceMatchesFile(database: PostgresDatabase, kind: string, filename: string) {
  const { value } = await savedState(database), bytes = await readFile(filename);
  assert.equal(value[kind].sourceHex, bytes.toString('hex'));
  assert.equal(value[kind].sourceSha256, hash(bytes));
  return { state: value[kind], bytes };
}

test('a recording keeps its original Local backend through HTTP remap and publishes after it is reachable again', {
  skip: !postgresTestConnectionString, timeout: 60000,
}, async t => {
  const original = { Id: 'recording', Name: 'Pinned recording', ChannelId: 'test', Status: 'New',
    StartDate: new Date().toISOString(), EndDate: new Date(Date.now() + 60000).toISOString(),
    PrePaddingSeconds: 0, PostPaddingSeconds: 0, RetryCount: 0 };
  const { dataPath, timerFile, primaryDatabase, primaryService, primaryStore, secondaryService, secondaryStore } =
    await timerFixture(t, 'dvr_remap', { timers: JSON.stringify([original]) });
  const recordingRoot = path.join(dataPath, 'recordings'), spool = path.join(dataPath, 'spool');
  const a = path.join(dataPath, 'backend-a'), b = path.join(dataPath, 'backend-b');
  await Promise.all([mkdir(a), mkdir(b)]);
  const capabilities = { create: true, replace: true, mkdir: true, delete: true, rename: true };
  const style = process.platform === 'win32' ? 'windows' : 'posix';
  const configuration = (backend: string) => ({
    instances: ([['app', dataPath], ['media', backend]] satisfies [unknown, unknown][]).map(([id, root]) => ({ id, type: 'local', config: { root, writable: true } })),
    mounts: ['app', 'media'].map(id => ({ path: '/' + id, instanceId: id, capabilities })),
    prefixes: ([[dataPath, '/app'], [recordingRoot, '/media']] satisfies [unknown, unknown][]).map(([identityRoot, accessRoot]) => ({
      identityRoot, accessRoot, style, caseSensitive: style !== 'windows', returnAccess: 'Isolated DVR storage',
    })),
  });
  const configFile = path.join(dataPath, 'storage.json');
  await writeFile(configFile, JSON.stringify(configuration(a)));
  const storage = await openStorageFixture(t, configFile);
  storage.fileSystem.spoolRoot = spool;
  const instances: LiveTvDvr[] = [], scans: string[] = [], errors: string[] = [];
  const firstWrite = Promise.withResolvers<void>(), keepWriting = Promise.withResolvers<void>();
  const firstBytes = Buffer.alloc(3760, 0x47), moreBytes = Buffer.alloc(188, 0x42);
  const source = { Container: 'ts', Protocol: 'Http', RequiresOpening: true };
  let tunes = 0, server: Server <typeof IncomingMessage, typeof ServerResponse> | undefined;
  function createDvr(timers: LiveTvTimersService, store: DomainStore<PostgresDatabase>) {
    const attempt = Promise.withResolvers<void>();
    const dvr = new LiveTvDvr(testDouble<NonNullable<ConstructorParameters<typeof LiveTvDvr>[0]>>({ dataPath, timers, fileSystem: storage.fileSystem, mediaFileSystem: storage.mediaFileSystem,
      retainStorage: storage.retainGeneration, configuration: { getConfiguration: async () => ({ RecordingPath: recordingRoot }), release() {} },
      library: { itemCreation: { getItemById: async () => ({ Type: 'LiveTvChannel' }) } },
      mediaSources: { getMediaSources: async () => { tunes++; return [source]; } },
      liveStreams: { openOwned: async () => ({ MediaSource: { ...source, LiveStreamId: 'owned-recording-input', RequiresClosing: true }, async release() {}, async openRead(options) {
        const signal = requireFixture(options?.signal, 'recording cancellation signal');
        return { async close() {}, stream: (async function* () {
          yield firstBytes;
          firstWrite.resolve();
          await keepWriting.promise;
          yield moreBytes;
          if (!signal.aborted) await once(signal, 'abort');
        })() };
      } }) },
      runBackground: operation => store.runDetached(operation).finally(attempt.resolve),
      queueLibraryScan: () => scans.push('scan'), onError: error => errors.push((failureProperty(error, 'code') as string)),
    }));
    timers.dvr = dvr;
    instances.push(dvr);
    return { dvr, attempted: attempt.promise };
  }
  const publicationRoot = path.join(spool, 'dvr-publications');
  const journal = async () => {
    const entries = await readdir(publicationRoot);
    assert.equal(entries.length, 1);
    return JSON.parse(await readFile(path.join(publicationRoot, entries[0], 'publication.json'), 'utf8'));
  };
  try {
    const application = await createApplication(testDouble<import('../../src/http/application.js').ApplicationServices>({ storage, plugins: { async bind() {} }, storageReadiness: { ready: true },
      configuration: { IsStartupWizardCompleted: true }, authentication: { read: () => ({}),
        authenticate: async () => ({ IsAuthenticated: true, IsApiKey: true, IsAdministrator: true }),
        authorize: (_auth, request) => assert.equal(request.policy, 'RequiresElevation') } }));
    server = createServer(application.handler).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const switchTo = async (backend: string) => {
      const response = await fetch(`http://127.0.0.1:${fixtureValue(server!.address(), "port")}/Storage/Configuration`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(configuration(backend)), signal: t.signal,
      });
      assert.equal(response.status, 200, await response.text());
    };
    assert.equal(await primaryService.updateRecordingTimer(original, { EndDate: new Date(Date.now() + 10000).toISOString() }), true);
    const first = createDvr(primaryService, primaryStore);
    await first.dvr.start();
    await Promise.race([firstWrite.promise, first.attempted.then(() => { throw new Error('Recording stopped before writing.'); })]);
    const started = await journal();
    const mediaPath = path.join(a, path.relative(recordingRoot, started.path));
    assert.deepEqual(await readFile(mediaPath), firstBytes);
    await switchTo(b);
    assert.equal(first.dvr.isActive(original.Id), true);
    assert.equal((await secondaryService.readRecordingTimers())[0].Status, 'InProgress');
    keepWriting.resolve();
    await first.attempted;
    await first.dvr.close();
    assert.deepEqual(await readFile(mediaPath), Buffer.concat([firstBytes, moreBytes]));
    assert.deepEqual(await readdir(b), []);
    const { bytes } = await assertSourceMatchesFile(primaryDatabase, 'timers', timerFile);
    const [saved] = JSON.parse(bytes.toString('utf8'));
    assert.equal(saved.RecordingPath, started.path);
    assert.equal(saved.Status, 'Completed');
    const pending = await journal();
    assert.equal(pending.fileIdentity, started.fileIdentity);
    assert.equal(pending.phase, 'post-processing');

    const hidden = createDvr(secondaryService, secondaryStore);
    await hidden.dvr.start(); await hidden.attempted; await hidden.dvr.close();
    assert.deepEqual(await journal(), pending);
    assert.deepEqual(scans, []);
    assert.deepEqual((await primaryService.readRecordingTimers()).map(timer => timer.Status), ['Completed']);

    await switchTo(a);
    const restored = createDvr(secondaryService, secondaryStore);
    await restored.dvr.start(); await restored.attempted; await restored.dvr.close();
    assert.deepEqual(scans, ['scan']);
    assert.deepEqual(await readdir(publicationRoot), []);
    assert.deepEqual(await readdir(b), []);
    assert.equal(tunes, 1);
    assert.ok(errors.every(code => code === 'recording-unavailable'));
  } finally {
    keepWriting.resolve();
    for (const dvr of instances) await dvr.close();
    if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    await storage.close();
  }
});

test('DVR retention pages preserve active and untracked files while pruning completed timers', {
  skip: !postgresTestConnectionString, timeout: 120000,
}, async t => {
  const seriesId = 'BatchRetain', title = 'Batch DVR';
  const opaque = '{ "Id":"unrelated", "SeriesTimerId":"Unrelated", "Status":"Completed", "Opaque":9223372036854775807 }';
  const future = '2050-01-01T00:00:00Z';
  const newTimer = (number: number) => ({ Id: `live-${number}`, Name: title, ChannelId: 'dvr', Status: 'New', StartDate: future, EndDate: future,
    IsProgramSeries: true, SeasonNumber: 1, EpisodeNumber: number, SeriesTimerId: seriesId, RetryCount: 0 });
  const active = newTimer(90), later = newTimer(91);
  const archived = (root: string, id: string, end: string) => ({ Id: id, Status: 'Completed', EndDate: end,
    RecordingPath: path.join(root, 'timer-files', `${id}.ts`), SeriesTimerId: seriesId.toLowerCase() });
  let history: Array<{ Id: string; Status: string; EndDate: string; RecordingPath: string; SeriesTimerId: string; }> | undefined;
  const fixture = await timerFixture(t, 'dvr_retention_pages', {
    seriesTimers: JSON.stringify([{ Id: seriesId.toUpperCase(), KeepUpTo: 3 }, { Id: seriesId, KeepUpTo: 1 }, { Id: 'Unrelated', KeepUpTo: 1 }]),
    timers(root: string) {
      history = [archived(root, 'z-first-tie', '2024-01-01T00:00:00.0000001Z'),
        archived(root, 'a-second-tie', '2024-01-01T00:00:00.0000001Z'),
        archived(root, 'most-recent', '2024-01-01T00:00:00.0000002Z'),
        archived(root, 'missing', '2025-01-01T00:00:00Z'),
        ...Array.from({ length: 130 }, (_, n) => archived(root, `old-${n}`, '2020-01-01T00:00:00Z'))];
      const unrelated = Array.from({ length: 260 }, (_, n) => ({ ...archived(root, `other-${n}`, future), SeriesTimerId: 'Unrelated' }));
      return `[${[opaque, ...[...history, ...unrelated, active, later].map(row => JSON.stringify(row))].join(',')}]`;
    },
  });
  const { dataPath, primaryDatabase: database, primaryStore: store, primaryService: timers, timerFile } = fixture;
  const originalSource = await readFile(timerFile);
  const persisted = await database.getState(liveTvStateKey);
  assert.ok(persisted);
  const documents = JSON.parse(persisted);
  assert.equal(documents.version, 1);
  await store.transaction(async session => {
    assert.equal(await initializeLiveTvState(session, { dataPath }), false);
  });
  assert.equal(await database.getState(liveTvStateKey), persisted);
  for (const version of [undefined, '1', 99]) {
    await assert.rejects(store.transaction(async session => {
      await session.setState(liveTvStateKey, JSON.stringify({ ...documents, version }));
      await assert.rejects(timers.getTimers(), /Unsupported Live TV state format/u);
      await assert.rejects(timers.readRecordingTimers(), /Unsupported Live TV state format/u);
      await initializeLiveTvState(session, { dataPath });
    }), /Unsupported Live TV state format/u);
  }
  assert.equal(await database.getState(liveTvStateKey), persisted);
  assert.deepEqual(await readFile(timerFile), originalSource);

  const root = path.join(dataPath, 'recordings'), series = path.join(root, title), season = path.join(series, 'Season 1');
  const activeFile = path.join(season, `${title} S01E90.ts`), retry = history!.find((timer) => timer.Id === 'old-129');
  const episodes = Array.from({ length: 130 }, (_, n) => ({ id: md5Guid(`retention episode ${n}`),
    filename: path.join(season, `library-${n}.ts`), date: new Date(Date.UTC(2020, 0, 1, 0, n)).toISOString() } as { id: ReturnType<typeof md5Guid>; filename: string; date: string } & { virtual?: unknown }));
  const virtual = { id: md5Guid('retention virtual'), filename: path.join(season, 'virtual.ts'), date: future, virtual: true };
  await Promise.all([mkdir(path.join(dataPath, 'timer-files')), mkdir(season, { recursive: true })]);
  const footage = Buffer.alloc(3760, 0x47);
  await Promise.all([...history!.filter((timer) => timer.Id !== 'missing').map((timer) => timer.RecordingPath),
    ...episodes.map(episode => episode.filename), virtual.filename].map(filename => writeFile(filename, footage)));
  const seriesKey = md5Guid('retention library series'), seasonKey = md5Guid('retention library season');
  const channel = guideChannelId('Emby', 'dvr');
  await store.transaction(async db => {
    const insert = <Value extends object>(data: Value) => db.insert('BaseItems', postgresTestRow('BaseItems', { Name: title, Data: '{}', ...data }));
    await insert({ Id: channel, Type: 'MediaBrowser.Controller.LiveTv.LiveTvChannel' });
    await insert({ Id: seriesKey, Type: 'MediaBrowser.Controller.Entities.TV.Series', Path: series, IsFolder: true });
    await insert({ Id: seasonKey, Type: 'MediaBrowser.Controller.Entities.TV.Season', ParentId: seriesKey, Path: season, IsFolder: true });
    for (const row of [...episodes, virtual, { id: md5Guid('retention active episode'), filename: activeFile, date: '2019-01-01T00:00:00Z' }]) {
      await insert({ Id: row.id, Type: 'MediaBrowser.Controller.Entities.TV.Episode', ParentId: seasonKey,
        Path: row.filename, DateCreated: row.date, IsVirtualItem: row.virtual ?? false });
      for (const ParentItemId of [seasonKey, seriesKey]) await db.insert('AncestorIds', { ItemId: row.id, ParentItemId });
    }
  });
  const issue = new Error('Controlled retention unlink failure.'), errors: Array<{ message: string; code?: unknown; stack?: undefined | string }> = [], attempts: string[] = [], deletedEpisodes: Array<string | null> = [];
  const files = new Proxy(testFileSystem, { get(target, property) {
    if (property === 'unlink') return (filename: string) => {
      attempts.push(filename);
      if (filename === retry!.RecordingPath && attempts.filter(value => value === filename).length === 1) throw issue;
      return target.unlink(filename);
    };
    const value: unknown = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const library = new LibraryService({ store, serverId: 'dvr-retention-pages', fileSystem: files });
  const navigation = await attachLibraryNavigation(library);
  const release = Promise.withResolvers<void>(), firstSweep = Promise.withResolvers<{ active: boolean; failure: unknown; }>();
  const attemptsFinished = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const source = { Container: 'ts', Protocol: 'Http', RequiresOpening: true };
  let tunes = 0, jobs = 0;
  const dvr = new LiveTvDvr(testDouble<NonNullable<ConstructorParameters<typeof LiveTvDvr>[0]>>({ timers, library, fileSystem: files, dataPath,
    configuration: { getConfiguration: async () => ({ RecordingPath: root }), release() {} },
    mediaSources: { getMediaSources: async () => { tunes++; return [source]; } },
    liveStreams: { openOwned: async () => ({ MediaSource: { ...source, LiveStreamId: 'owned-recording-input', RequiresClosing: true }, async release() {}, async openRead(options) {
        const signal = requireFixture(options?.signal, 'recording cancellation signal');
      return { async close() {}, stream: (async function* () {
        yield footage;
        if (tunes === 1 && !signal.aborted) await Promise.race([release.promise, once(signal, 'abort')]);
      })() };
    } }) },
    runBackground: operation => store.runDetached(operation).finally(attemptsFinished[jobs++].resolve),
    onError: error => errors.push((error as { message: string; code?: unknown; stack?: undefined | string; })),
  }));
  timers.dvr = dvr;
  const visitRetention = timers.withRecordingRetention.bind(timers);
  timers.withRecordingRetention = async (...args) => {
    let failure;
    try { return await visitRetention(...args); }
    catch (error) { failure = error; throw error; }
    finally { firstSweep.resolve({ active: dvr.isActive(active.Id), failure }); }
  };
  library.deleteItem = async (item, options) => {
    assert.equal(options!.DeleteFileLocation, true);
    await files.unlink(item!.Path!);
    await store.transaction(db => db.delete('BaseItems', { Id: item!.Id }));
    deletedEpisodes.push(item!.Path);
  };
  const published = async () => JSON.parse((await assertSourceMatchesFile(database, 'timers', timerFile)).bytes.toString('utf8'));
  const arm = (timer: TimerIdentity ) => timers.updateRecordingTimer(timer, { StartDate: new Date().toISOString(), EndDate: new Date(Date.now() + 45000).toISOString() });
  const cursors = new Map<string, 'timers' | 'episodes'>();
  const pages = { timers: [] as number[], episodes: [] as number[] };
  const originalQuery = database.client.query.bind(database.client);
  database.client.query = async <Row extends object>(...args: PostgresQueryArguments) => {
    const [statement] = args;
    const text = typeof statement === 'string' ? statement : statement.text;
    const declaration = /^DECLARE ("mm_item_page_[a-f0-9]+")/u.exec(text);
    if (declaration) cursors.set(declaration[1], text.includes('live-tv-recording-retention-order') ? 'timers' : 'episodes');
    const result = await originalQuery<Row>(...args);
    const fetch = /^FETCH FORWARD (\d+) FROM ("mm_item_page_[a-f0-9]+")/u.exec(text);
    if (fetch) {
      const kind = cursors.get(fetch[2]);
      if (kind) {
        assert.equal(Number(fetch[1]), 128);
        assert.ok(result.rows.length <= 128);
        pages[kind].push(result.rows.length);
      }
    }
    return result;
  };
  try {
    assert.equal(await arm(active), true);
    await dvr.start();
    const sweep = await Promise.race([firstSweep.promise, attemptsFinished[0].promise.then(() => null)]);
    assert.ok(sweep, 'The active recording did not reach retention.');
    assert.ifError(sweep.failure);
    assert.equal(sweep.active, true);
    assert.deepEqual(deletedEpisodes, []);
    assert.deepEqual(pages.timers.slice(0, 2), [128, history!.length - 128]);
    assert.deepEqual(pages.episodes, []);
    for (const filename of [activeFile, virtual.filename, retry!.RecordingPath, ...episodes.map(row => row.filename)]) {
      assert.deepEqual(await readFile(filename), footage);
    }
    release.resolve(); await attemptsFinished[0].promise;
    const selected = (rows: Array<{ SeriesTimerId: string ; Id: unknown; }>) => rows.filter((row) => row.SeriesTimerId?.toLowerCase() === seriesId.toLowerCase()).map((row) => row.Id);
    assert.deepEqual(selected(await published()), ['z-first-tie', 'most-recent', 'missing', retry!.Id, active.Id, later.Id]);
    assert.ok(errors.includes(issue));

    assert.equal(await arm(later), true);
    await attemptsFinished[1].promise;
    assert.equal(attempts.filter(value => value === retry!.RecordingPath).length, 2);
    await assert.rejects(readFile(retry!.RecordingPath), { code: 'ENOENT' });
    const final = await published();
    assert.deepEqual(final.filter((row: { SeriesTimerId: string }) => row.SeriesTimerId === 'Unrelated').map((row: { Id: unknown }) => row.Id),
      ['unrelated', ...Array.from({ length: 260 }, (_, n) => `other-${n}`)]);
    assert.ok((await readFile(timerFile, 'utf8')).includes(opaque));
    const reimport = await createPostgresTestDatabase(t, 'retention_reimport');
    assert.equal(await reimport.transaction(db => initializeLiveTvState(db, { dataPath })), true);
    await assertSourceMatchesFile(reimport, 'timers', timerFile);
    await assertSourceMatchesFile(reimport, 'seriesTimers', fixture.seriesFile);
    t.diagnostic(JSON.stringify({ pages, deletedEpisodes: deletedEpisodes.length, retainedUnrelatedTimers: 261 }));
  } catch (error) {
    t.diagnostic(JSON.stringify({ pages, deletedEpisodes: deletedEpisodes.length, unlinks: attempts.length,
      tunes, errors: errors.map(cause => ({ message: cause.message, code: cause.code, stack: cause.stack })) }));
    throw error;
  } finally {
    release.resolve(); await dvr.close();
    database.client.query = originalQuery;
    await navigation.close();
  }
});

test('series planning consumes each guide page immediately and indexes existing timer IDs', async () => {
  const series = { Id: 'indexed-rule', RecordAnyTime: true, RecordAnyChannel: true };
  for (const count of [128, 512]) {
    let idReads = 0;
    const entries = Array.from({ length: count }, (_, index) => {
      const ProgramId = `program-${index}`, id = md5Guid(series.Id + ProgramId).toUpperCase();
      return { ...timerFromInput({ Id: id, ProgramId, Status: 'New' }), get Id() { idReads++; return id; } };
    });
    const plan = await planSeriesEpisodes(series, entries, async visit => {
      for (let offset = 0; offset < count; offset += 128) {
        for (let index = offset; index < offset + 128; index++) {
          visit(testDouble<import('../../src/library/live-tv-series-schedule.js').RecordingEpisode>({ program: { ProgramId: `program-${index}`, Name: `Episode ${index}` } }));
        }
        assert.equal(fixtureField(entries[offset], "Name"), `Episode ${offset}`, 'A completed page must already be planned.');
      }
    }, testDouble<NonNullable<Parameters<typeof planSeriesEpisodes>[3]>>({ isActive: () => false }));
    assert.deepEqual(plan.append, []);
    assert.deepEqual(plan.events, []);
    assert.deepEqual([...plan.changes.keys()], entries.map((_, index) => index));
    assert.ok(idReads <= count * 3, `${idReads} ID reads for ${count} guide occurrences`);
  }
});

test('series planning updates the first saved program alias after an exact ID match reassigns one', async () => {
  const series = { Id: 'aliases', RecordAnyTime: true, RecordAnyChannel: true, RecordNewOnly: true };
  const entries = [
    { Id: md5Guid(series.Id + 'updated'), ProgramId: 'old', IsManual: true, Status: 'InProgress' },
    { Id: 'first-manual', ProgramId: 'OLD', IsManual: true, Status: 'New' },
    { Id: 'second-manual', ProgramId: 'old', IsManual: true, Status: 'Cancelled' },
  ].map(value => timerFromInput({ ...value, Status: value.Status as LiveTvTimer['Status'] }));
  const plan = await planSeriesEpisodes(series, entries, async visit => {
    visit(testDouble<import('../../src/library/live-tv-series-schedule.js').RecordingEpisode>({ program: { ProgramId: 'updated', IsRepeat: true, Name: 'Updated' } }));
    visit(testDouble<import('../../src/library/live-tv-series-schedule.js').RecordingEpisode>({ program: { ProgramId: 'Old', IsRepeat: true, Name: 'Manual episode' } }));
  }, testDouble<NonNullable<Parameters<typeof planSeriesEpisodes>[3]>>({ isActive: () => false }));
  assert.deepEqual(plan.append, []);
  assert.deepEqual([...plan.changes].map(([index, change]) => [index, change.ProgramId, change.Status]), [
    [0, 'updated', 'InProgress'], [1, 'Old', 'New'],
  ]);
  assert.deepEqual(entries.slice(1).map(timer => [timer.Id, timer.Status]), [['first-manual', 'New'], ['second-manual', 'Cancelled']]);
});

test('guide refresh updates one-off timers, removes withdrawn programs and preserves active and completed recordings', {
  skip: !postgresTestConnectionString, timeout: 30000,
}, async t => {
  const start = '2050-01-01T10:00:00Z', end = '2050-01-01T11:00:00Z', channel = 'guide-channel';
  const scheduled = (Id: string, extra: { PrePaddingSeconds?: number; Custom?: string; Status?: string; ProgramId?: null; EndDate?: string } = {}) => ({ Id, ProgramId: Id, ChannelId: channel, Name: 'Old name', Status: 'New',
    StartDate: start, EndDate: end, ...extra });
  const fixture = await timerFixture(t, 'live_tv_guide_timers', { timers: JSON.stringify([
    scheduled('moved', { PrePaddingSeconds: 30, Custom: 'retain' }), scheduled('withdrawn'),
    scheduled('completed', { Status: 'Completed' }), scheduled('active', { Status: 'InProgress' }),
    scheduled('manual', { ProgramId: null }), scheduled('expired', { EndDate: '2000-01-01T10:00:00Z' }),
  ]) });
  const service = fixture.primaryService, database = fixture.primaryDatabase;
  const library = new LibraryService({ store: fixture.primaryStore, serverId: 'guide-refresh', fileSystem: testFileSystem });
  const navigation = await attachLibraryNavigation(library);
  try {
    const channelId = guideChannelId('Emby', channel);
    await database.insert('BaseItems', postgresTestRow('BaseItems', { Id: channelId,
      Type: 'MediaBrowser.Controller.LiveTv.LiveTvChannel', ExternalId: channel, Name: 'Channel', Data: '{}' }));
    await database.insert('BaseItems', postgresTestRow('BaseItems', { Id: guideProgramId('moved'),
      Type: 'MediaBrowser.Controller.LiveTv.LiveTvProgram', ExternalId: 'moved', Name: 'Corrected name', ChannelId: channelId,
      StartDate: '2050-01-01T12:00:00Z', EndDate: '2050-01-01T13:00:00Z', IndexNumber: 7, Data: '{}' }));
    (service as WritableTestDouble<typeof service>).loadRecordingPrograms = library.loadRecordingPrograms.bind(library);
    let synced;
    service.dvr = { isActive: id => id === 'active', syncTimers: timers => { synced = timers; } };
    assert.equal(await service.refreshGuideTimers(), true);
    const timers = JSON.parse((await assertSourceMatchesFile(database, 'timers', fixture.timerFile)).bytes.toString('utf8'));
    assert.deepEqual(timers.map((timer: { Id: unknown }) => timer.Id), ['moved', 'completed', 'active', 'manual']);
    assert.deepEqual(synced!.map((timer: { Id: unknown }) => timer.Id), timers.map((timer: { Id: unknown }) => timer.Id));
    assert.equal(timers[0].Name, 'Corrected name');
    assert.equal(Date.parse(timers[0].StartDate), Date.parse('2050-01-01T12:00:00Z'));
    assert.equal(timers[0].EpisodeNumber, 7);
    assert.equal(timers[0].PrePaddingSeconds, 30);
    assert.equal(timers[0].Custom, 'retain');
    assert.equal(await service.refreshGuideTimers(), false);
  } finally { await navigation.close(); }
});

test('series refresh batches PostgreSQL work while retaining the saved order and episode choices', {
  skip: !postgresTestConnectionString, timeout: 30000,
}, async t => {
  const name = 'Batch series: Édition', channel = 'owned-sd', seriesId = 'owned-guide-series', ruleId = 'owned-rule';
  const guideId = (index: unknown) => `owned-${String(index).padStart(3, '0')}`;
  const startDate = (index: number) => new Date(Date.UTC(2050, 0, 1, 0, index === 130 ? 1 : index + 15)).toISOString().replace('.000Z', '.0000001Z');
  const fixture = await timerFixture(t, 'live_tv_series_batch', {
    timers: JSON.stringify([
      { Id: 'manual-id', ProgramId: guideId(0), Status: 'InProgress', IsManual: true, Opaque: 'preserve' },
      { Id: 'missing-from-guide', SeriesTimerId: ruleId, Status: 'New', StartDate: startDate(0) },
    ]),
    seriesTimers: JSON.stringify([{ Id: ruleId, Name: name, ChannelId: channel, SeriesId: seriesId,
      RecordAnyChannel: false, RecordAnyTime: true, RecordNewOnly: false, SkipEpisodesInLibrary: true }]),
  });
  const db = fixture.primaryDatabase, service = fixture.primaryService;
  const library = new LibraryService({ store: fixture.primaryStore, serverId: 'series-query', fileSystem: testFileSystem });
  const navigation = await attachLibraryNavigation(library);
  service.dvr = { isActive: () => false, syncTimers() {} };
  (service as WritableTestDouble<typeof service>).visitRecordingSeriesPrograms = library.visitRecordingSeriesPrograms.bind(library);
  const insert = (values: PostgresRow) => db.insert('BaseItems', postgresTestRow('BaseItems', values));
  const program = <Overrides extends object = {}>(index: number, overrides: Overrides = {} as Overrides) => ({ Id: guideProgramId(guideId(index)), Type: 'MediaBrowser.Controller.LiveTv.LiveTvProgram',
    ExternalId: guideId(index), Name: name, CleanName: cleanValue(name), SortName: guideId(index), ExternalSeriesId: seriesId,
    ChannelId: guideChannelId('Emby', channel), IsSeries: true, Data: '{}',
    StartDate: startDate(index), EndDate: '2050-01-01T04:00:00.0000002Z', ParentIndexNumber: 1, IndexNumber: index + 1,
    ShowId: [6, 130].includes(index) ? 'same-airing' : `show-${index}`, ...overrides });
  const seedPrograms = async (start: number, end: number) => {
    for (let index = end - 1; index >= start; index--) await insert(program(index));
  };

  async function refresh() {
    const statements: PostgresQueryConfig[] = [];
    const original = db.withConnection.bind(db);
    db.withConnection = <Result>(operation: ConnectionOperation<Result>) => original<Result>(async session => {
      const query = session.client.query.bind(session.client);
      session.client.query = <Row extends object>(...args: PostgresQueryArguments) => {
        const [statement] = args;
        statements.push(typeof statement === 'string' ? { text: statement } : statement);
        return query<Row>(...args);
      };
      try { return await operation(session); }
      finally { session.client.query = query; }
    });
    try { assert.equal(await service.refreshSeriesTimers(), true); }
    finally { db.withConnection = original; }
    assert.match(statements[0].text, /pg_try_advisory_lock/u);
    assert.match(statements.at(-1)!.text, /pg_advisory_unlock/u);
    return statements;
  }

  try {
    const otherChannel = guideChannelId('Emby', 'other-hd'), matchedSeries = md5Guid('owned library series');
    const unrelatedSeries = md5Guid('unrelated library series'), primary = md5Guid('unrelated primary item');
    for (const [externalId, id, height] of [[channel, guideChannelId('Emby', channel), 480], ['other-hd', otherChannel, 1080]] satisfies [unknown, unknown, unknown][]) {
      await insert({ Id: id, Type: 'MediaBrowser.Controller.LiveTv.LiveTvChannel', Name: externalId, ExternalId: externalId, Height: height, Data: '{}' });
    }
    for (const [id, title] of [[matchedSeries, 'batch series - edition'], [unrelatedSeries, 'Unrelated']] satisfies [unknown, unknown][]) {
      await insert({ Id: id, Type: 'MediaBrowser.Controller.Entities.TV.Series', Name: title, CleanName: cleanValue(title), Data: '{}' });
    }
    await insert({ Id: primary, Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Name: 'Primary', Data: '{}' });
    for (const [index, ancestor, overrides] of [[1, matchedSeries, {}], [2, matchedSeries, { IsVirtualItem: true }],
      [3, unrelatedSeries, {}], [4, matchedSeries, { PrimaryVersionId: primary }]] satisfies [unknown, unknown, unknown][]) {
      const id = md5Guid(`library episode ${index}`);
      await insert({ Id: id, Type: 'MediaBrowser.Controller.Entities.TV.Episode', ParentIndexNumber: 1, IndexNumber: index + 1,
        IsVirtualItem: false, Data: '{}', ...overrides });
      await db.insert('AncestorIds', { ItemId: id, ParentItemId: ancestor });
    }
    await insert(program(140, { ChannelId: otherChannel }));
    await insert(program(141, { ExternalSeriesId: 'unrelated-guide-series' }));

    await seedPrograms(0, 1);
    await db.insert('BaseItemProviders', { ItemId: guideProgramId(guideId(0)), ProviderId: 'SeriesTvdb', ProviderValue: '1234' });
    const single = await refresh();
    await seedPrograms(1, 24);
    const withinPage = await refresh();
    await seedPrograms(24, 131);
    const multiplePages = await refresh();
    const version = (await db.client.query('SHOW server_version')).rows[0].server_version;
    t.diagnostic(`PostgreSQL ${version}, SQL calls under the writer lock for 1 / 24 / 131 programs: ${single.length} / ${withinPage.length} / ${multiplePages.length}`);
    assert.ok(withinPage.length <= single.length + 2, 'Adding programs within a page must not add per-program queries.');
    assert.ok(multiplePages.length <= withinPage.length + 10, 'Crossing one page adds only a bounded set of queries.');
    const batches = (statements: PostgresQueryConfig[]) => statements.filter((statement) => statement.text.startsWith('SELECT request.ordinal')).map((statement) => fixtureValue(statement.values![0], "length"));
    assert.deepEqual(batches(single), [1]);
    assert.deepEqual(batches(withinPage), [24]);
    assert.deepEqual(batches(multiplePages), [128, 3]);

    const { bytes } = await assertSourceMatchesFile(db, 'timers', fixture.timerFile);
    const [manual, removed, ...scheduled] = JSON.parse(bytes.toString('utf8'));
    assert.equal(manual.Id, 'manual-id');
    assert.equal(manual.Status, 'InProgress');
    assert.equal(manual.IsManual, true);
    assert.equal(manual.Opaque, 'preserve');
    assert.equal(manual.StartDate, startDate(0));
    assert.equal(manual.ChannelId, channel);
    assert.deepEqual(manual.SeriesProviderIds, { Tvdb: '1234' });
    assert.equal(removed.Id, 'missing-from-guide');
    assert.equal(removed.Status, 'Cancelled');
    assert.deepEqual(scheduled.map((timer: { Id: unknown; ProgramId: unknown; Status: unknown; SeriesTimerId: unknown }) => [timer.Id, timer.ProgramId, timer.Status, timer.SeriesTimerId]),
      Array.from({ length: 130 }, (_, i) => {
        const index = i + 1, programId = guideId(index);
        return [md5Guid(ruleId + programId), programId, [1, 6].includes(index) ? 'Cancelled' : 'New', ruleId];
      }));
  } finally { await navigation.close(); }
});

async function withTimerServers(run: (listen: (service: LiveTvTimersService) => Promise<string>) => Promise<void>) {
  const applications: Awaited<ReturnType<typeof createTestApplication>>[] = [];
  const authorization = new AuthenticationService({
    store: testDouble<import('../../src/database/query-contracts.js').PostgresStore<import('../../src/users/device-contracts.js').DeviceDatabase>>({}),
    users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>['users']>>({}),
    serverId: 'live-tv-timer-postgres',
  });
  const listen = async (service: LiveTvTimersService) => {
    service.dvr = { isActive: () => false, syncTimers() {} };
    const editable = service as WritableTestDouble<LiveTvTimersService>;
    editable.resolveRecordingTimer = () => ({ ChannelId: 'station', SeriesId: 'show' });
    editable.visitRecordingSeriesPrograms = async () => {};
    const app = await createTestApplication({ liveTvTimers: service, configuration: { IsStartupWizardCompleted: true },
      authentication: { authorize: authorization.authorize.bind(authorization),
        authenticate: async () => ({ IsAuthenticated: true, IsApiKey: false, IsAdministrator: false, UserId: 'a'.repeat(32),
          User: { Id: 'a'.repeat(32), Policy: { EnableLiveTvAccess: true, EnableLiveTvManagement: true,
            EnableRemoteAccess: true, IsAdministrator: false, BlockUnratedItems: [] } } }) } });
    applications.push(app);
    await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + listeningPort(app.server);
  };
  try { await run(listen); } finally {
    for (const app of applications) {
      app.beginClose();
      await new Promise<void>((resolve, reject) => {
        app.server.close(error => error ? reject(error) : resolve()); app.server.closeAllConnections();
      });
      await app.drainRequests();
    }
  }
}

test('disconnected timer reads release state locks before a later request', {
  skip: !postgresTestConnectionString,
}, async t => {
  const fixture = await timerFixture(t, 'live_tv_timer_disconnect', { timers: '[]' });
  await withTimerServers(async listen => {
    const origin = await listen(fixture.primaryService);
    await assertDisconnectedReads(t, q(fixture.primaryDatabase.controlSchema) + '.state',
      (route, { signal }) => fetch(origin + route, { signal }), [
        '/LiveTv/Timers', '/LiveTv/SeriesTimers',
        '/emby/LiveTv/Timers/' + 'a'.repeat(32), '/emby/LiveTv/SeriesTimers/' + 'b'.repeat(32),
      ]);
    for (const kind of ['Timers', 'SeriesTimers']) {
      const response = await fetch(origin + '/LiveTv/' + kind);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { Items: [], TotalRecordCount: 0, StartIndex: 0 });
    }
  });
});

test('conditional DVR writes on independent HTTP servers compare the locked timer and publish only one winner', {
  skip: !postgresTestConnectionString,
}, async t => {
  const common = { Name: 'Studio', ChannelId: 'station', StartDate: '2034-05-01T10:00:00Z', EndDate: '2034-05-01T10:45:00Z',
    PrePaddingSeconds: 30, PostPaddingSeconds: 60, Opaque: { unchanged: true } };
  const fixture = await timerFixture(t, 'live_tv_timer_revision', {
    timers: JSON.stringify([{ ...common, Id: 'one', Status: 'New' }, { ...common, Id: 'other', Status: 'New' }]),
    seriesTimers: JSON.stringify([{ ...common, Id: 'series', SeriesId: 'show', Days: ['Monday', 'Friday'],
      RecordAnyTime: true, RecordAnyChannel: false, RecordNewOnly: true, SkipEpisodesInLibrary: true }]),
  });
  await withTimerServers(async listen => {
    const left = await listen(fixture.primaryService), right = await listen(fixture.secondaryService);
    const initial = (await savedState(fixture.primaryDatabase)).value;
    for (const [kind, endpoint, filename] of [
      ['timers', 'Timers', fixture.timerFile], ['seriesTimers', 'SeriesTimers', fixture.seriesFile],
    ] as const) {
      const id = initial[kind].rows[0].internalId;
      const route = '/LiveTv/' + endpoint + '/' + id;
      const get = async (origin: string) => {
        const response = await fetch(origin + route);
        assert.equal(response.status, 200);
        const tag = requireFixture(response.headers.get('etag'), 'strong timer revision');
        assert.match(tag, /^"[0-9a-f]{64}"$/u);
        return { tag, dto: await response.json() as { Id: string; ExternalId: string; PrePaddingSeconds: number } };
      };
      const { tag, dto } = await get(left);
      assert.equal((await get(right)).tag, tag);
      assert.equal((await fetch(right + route, { headers: { 'If-None-Match': 'W/' + tag } })).status, 304);
      const write = async (origin: string, match: string, body?: object) => {
        const response = await fetch(origin + route, { method: body ? 'POST' : 'DELETE',
          headers: { 'Content-Type': 'application/json', 'If-Match': match },
          ...(body && { body: JSON.stringify(body) }) });
        await response.arrayBuffer();
        return response.status;
      };
      assert.equal(await write(left, 'W/' + tag, dto), 412);
      assert.equal(await write(left, 'bad', dto), 400);
      assert.equal(await write(left, tag, { ...dto, ExternalId: 'other' }), 412);
      assert.equal(await write(right, tag, { ...dto, Id: '0'.repeat(32) }), 412);
      const results = await bounded(Promise.all([write(left, tag, { ...dto, PrePaddingSeconds: 77 }),
        write(right, '"old,revision", ' + tag, { ...dto, PrePaddingSeconds: 99 })]));
      assert.deepEqual([...results].sort(), [204, 412]);
      const winner = await get(right);
      assert.notEqual(winner.tag, tag);
      assert.equal(winner.dto.PrePaddingSeconds, results[0] === 204 ? 77 : 99);
      assert.equal(await write(left, tag), 412);
      const { bytes } = await assertSourceMatchesFile(fixture.primaryDatabase, kind, filename);
      const rows = JSON.parse(bytes.toString('utf8'));
      assert.equal(rows[0].PrePaddingSeconds, winner.dto.PrePaddingSeconds);
      assert.deepEqual(rows[0].Opaque, common.Opaque);
      if (kind === 'timers') assert.equal(rows[1].PrePaddingSeconds, 30);
      else assert.deepEqual(rows[0].Days, ['Monday', 'Friday']);
      assert.equal(await write(left, winner.tag), 204);
      assert.equal(await write(right, '*'), 412);
      const remaining = await assertSourceMatchesFile(fixture.primaryDatabase, kind, filename);
      assert.equal(JSON.parse(remaining.bytes.toString('utf8')).length, kind === 'timers' ? 1 : 0);
    }
  });
});

test('independent PostgreSQL stores serialize timer cancellations and publish the complete winning source', {
  skip: !postgresTestConnectionString,
}, async t => {
  const source = '[{"Id":"first","SeriesTimerId":"series-a","Status":"New","IsManual":false},'
    + '{"Id":"second","SeriesTimerId":"series-b","Status":"New","IsManual":false},'
    + '{"Id":"untouched","SeriesTimerId":"series-c","Status":"New","Opaque":{"value":1}}]';
  const fixture = await timerFixture(t, 'live_tv_timer_serial', {
    timers: source,
  });
  const initial = await savedState(fixture.primaryDatabase);
  const firstId = initial.value.timers.rows[0].internalId;
  const secondId = initial.value.timers.rows[1].internalId;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const blocker = fixture.primaryStore.serializeWrites(async () => {
    entered.resolve();
    await release.promise;
  });
  let first: ReturnType<typeof fixture.primaryService.cancelTimer>, second: ReturnType<typeof fixture.secondaryService.cancelTimer>;
  let firstSettled = false, secondSettled = false;
  try {
    await bounded(entered.promise);
    first = fixture.primaryService.cancelTimer(firstId);
    second = fixture.secondaryService.cancelTimer(secondId);
    void first.then(() => { firstSettled = true; }, () => { firstSettled = true; });
    void second.then(() => { secondSettled = true; }, () => { secondSettled = true; });
    await setImmediate();
    assert.equal(firstSettled, false);
    assert.equal(secondSettled, false, 'the second store cannot publish while the first writer boundary is held');
    assert.equal((await readFile(fixture.timerFile)).toString(), source);
  } finally { release.resolve(); }
  await bounded(blocker);
  assert.deepEqual(await bounded(Promise.all([first, second])), [true, true]);

  const { state, bytes } = await assertSourceMatchesFile(fixture.primaryDatabase, 'timers', fixture.timerFile);
  const documents = JSON.parse(bytes.toString('utf8'));
  assert.deepEqual(documents.map((timer: { Id: unknown; Status: unknown; IsManual: unknown }) => ({ Id: timer.Id, Status: timer.Status, IsManual: timer.IsManual })), [
    { Id: 'first', Status: 'Cancelled', IsManual: true },
    { Id: 'second', Status: 'Cancelled', IsManual: true },
    { Id: 'untouched', Status: 'New', IsManual: undefined },
  ]);
  assert.equal(documents[2].Opaque.value, 1);
  assert.equal(state.rows.length, 3);
  await assertSourceMatchesFile(fixture.secondaryDatabase, 'seriesTimers', fixture.seriesFile);
  assert.deepEqual((await readdir(fixture.stateDirectory)).sort(), ['seriestimers.json', 'timers.json']);
});

test('a deferred PostgreSQL failure rolls back after file publication and restores the authoritative bytes', {
  skip: !postgresTestConnectionString,
}, async t => {
  const fixture = await timerFixture(t, 'live_tv_timer_rollback', {
    timers: '[{"Id":"rollback","SeriesTimerId":"series","Status":"New","IsManual":false}]',
  });
  const before = await savedState(fixture.primaryDatabase);
  const timerBefore = await readFile(fixture.timerFile), seriesBefore = await readFile(fixture.seriesFile);
  const control = q(fixture.primaryDatabase.controlSchema);
  let functionCreated = false, triggerCreated = false;
  try {
    await fixture.primaryDatabase.client.query(`CREATE FUNCTION ${control}.fail_live_tv_timer_commit()
      RETURNS trigger LANGUAGE plpgsql AS $live_tv_timer_test$
      BEGIN
        IF NEW.key = 'liveTvNativeState' THEN
          RAISE EXCEPTION 'Controlled Live TV deferred rollback.';
        END IF;
        RETURN NEW;
      END;
      $live_tv_timer_test$`);
    functionCreated = true;
    await fixture.primaryDatabase.client.query(`CREATE CONSTRAINT TRIGGER fail_live_tv_timer_commit
      AFTER UPDATE ON ${control}.state DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION ${control}.fail_live_tv_timer_commit()`);
    triggerCreated = true;

    await assert.rejects(fixture.primaryService.cancelTimer(before.value.timers.rows[0].internalId),
      /Controlled Live TV deferred rollback/u);
    assert.equal((await savedState(fixture.primaryDatabase)).raw, before.raw);
    assert.deepEqual(await readFile(fixture.timerFile), timerBefore);
    assert.deepEqual(await readFile(fixture.seriesFile), seriesBefore);
    await assertSourceMatchesFile(fixture.primaryDatabase, 'timers', fixture.timerFile);
    await assertSourceMatchesFile(fixture.primaryDatabase, 'seriesTimers', fixture.seriesFile);
    assert.deepEqual((await readdir(fixture.stateDirectory)).sort(), ['seriestimers.json', 'timers.json']);
  } finally {
    const cleanupErrors = [];
    if (triggerCreated) try {
      await fixture.primaryDatabase.client.query(`DROP TRIGGER fail_live_tv_timer_commit ON ${control}.state`);
    } catch (error) { cleanupErrors.push(error); }
    if (functionCreated) try {
      await fixture.primaryDatabase.client.query(`DROP FUNCTION ${control}.fail_live_tv_timer_commit()`);
    } catch (error) { cleanupErrors.push(error); }
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'Deferred Live TV rollback fixture cleanup failed.');
  }
});

test('close drains an admitted cancellation waiting on another PostgreSQL writer and rejects later admission', {
  skip: !postgresTestConnectionString,
}, async t => {
  const fixture = await timerFixture(t, 'live_tv_timer_close', {
    timers: '[{"Id":"closing","SeriesTimerId":"series","Status":"New"}]',
  });
  const before = await savedState(fixture.primaryDatabase);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const blocker = fixture.primaryStore.serializeWrites(async () => {
    entered.resolve();
    await release.promise;
  });
  let cancellation: ReturnType<typeof fixture.secondaryService.cancelTimer>, closing: ReturnType<typeof fixture.secondaryService.close>;
  let cancellationSettled = false, closeSettled = false;
  try {
    await bounded(entered.promise);
    cancellation = fixture.secondaryService.cancelTimer(before.value.timers.rows[0].internalId);
    closing = fixture.secondaryService.close();
    void cancellation.then(() => { cancellationSettled = true; }, () => { cancellationSettled = true; });
    void closing.then(() => { closeSettled = true; }, () => { closeSettled = true; });
    await setImmediate();
    assert.equal(cancellationSettled, false);
    assert.equal(closeSettled, false, 'close must retain the admitted operation until its writer boundary completes');
    await assert.rejects(fixture.secondaryService.cancelTimer(before.value.timers.rows[0].internalId), { status: 503 });
  } finally { release.resolve(); }
  await bounded(blocker);
  assert.equal(await bounded(cancellation), true);
  await bounded(closing);
  const { bytes } = await assertSourceMatchesFile(fixture.primaryDatabase, 'timers', fixture.timerFile);
  assert.deepEqual(JSON.parse(bytes.toString('utf8')), [
    { Id: 'closing', SeriesTimerId: 'series', Status: 'Cancelled', IsManual: true },
  ]);
});

test('idempotent cancellation preserves staging failures, closes the actual file and recovers on the next operation', {
  skip: !postgresTestConnectionString,
}, async t => {
  const fixture = await timerFixture(t, 'live_tv_timer_noop_failure', {
    timers: '[{"Id":"cancelled","SeriesTimerId":"series","Status":"Cancelled","IsManual":true}]',
  });
  const before = await savedState(fixture.primaryDatabase), timerBefore = await readFile(fixture.timerFile);
  const requested = before.value.timers.rows[0].internalId;
  for (const [name, reason] of [['false', false], ['zero', 0], ['empty', ''], ['null', null], ['undefined', undefined],
    ['errno', Object.assign(new Error('Controlled timer staging write failure.'), { code: 'ENOSPC', statusCode: 507 })]] satisfies [unknown, unknown][]) {
    await t.test(name, async () => {
      const handles: fs.FileHandle[] = [], removed: Array<string | Buffer<ArrayBuffer | SharedArrayBuffer> | URL> = [];
      (fixture.primaryService as WritableTestDouble<typeof fixture.primaryService>).stateFileSystem = { ...fs,
        async open(filename: PathLike, flags: string | number | undefined) {
          const handle = await fs.open(filename, flags); handles.push(handle);
          return { async writeFile(bytes: Buffer) {
            await handle.writeFile(bytes.subarray(0, 7));
            throw reason;
          }, close: () => handle.close() };
        },
        async rm(filename: PathLike, options: RmOptions | undefined) { await fs.rm(filename, options); removed.push(filename); },
      };
      try {
        await assert.rejects(fixture.primaryService.cancelTimer(requested), error => Object.is(error, reason));
        assert.equal(handles.length, 1); assert.equal(removed.length, 1);
        await assert.rejects(handles[0].stat(), { code: 'EBADF' });
        assert.deepEqual((await savedState(fixture.primaryDatabase)).value, before.value);
        assert.deepEqual(await readFile(fixture.timerFile), timerBefore);
        assert.deepEqual((await readdir(fixture.stateDirectory)).sort(), ['seriestimers.json', 'timers.json']);
      } finally { (fixture.primaryService as WritableTestDouble<typeof fixture.primaryService>).stateFileSystem = fs; }
      assert.equal(await fixture.primaryService.cancelTimer(requested), true);
      await assertSourceMatchesFile(fixture.primaryDatabase, 'timers', fixture.timerFile);
      assert.deepEqual(await readFile(fixture.timerFile), timerBefore);
    });
  }
});

test('timer staging reports write, close and removal failures in order after actual cleanup without poisoning PostgreSQL', {
  skip: !postgresTestConnectionString,
}, async t => {
  const fixture = await timerFixture(t, 'live_tv_timer_cleanup_failure', {
    timers: '[{"Id":"cleanup","SeriesTimerId":"series","Status":"New"}]',
  });
  const before = await savedState(fixture.primaryDatabase), timerBefore = await readFile(fixture.timerFile);
  const primary = Object.assign(new Error('Controlled timer partial write failure.'), { code: 'ENOSPC', status: 507 });
  const closeFailure = { operation: 'close' }, removeFailure = 0, handles: fs.FileHandle[] = [], order: string[] = [];
  (fixture.primaryService as WritableTestDouble<typeof fixture.primaryService>).stateFileSystem = { ...fs,
    async open(filename: PathLike, flags: string | number | undefined) {
      const handle = await fs.open(filename, flags); handles.push(handle);
      return { async writeFile(bytes: Buffer) { await handle.writeFile(bytes.subarray(0, 11)); order.push('write'); throw primary; },
        async close() { await handle.close(); order.push('close'); throw closeFailure; } };
    },
    async rm(filename: PathLike, options: RmOptions | undefined) { await fs.rm(filename, options); order.push('remove'); throw removeFailure; },
  };
  try {
    await assert.rejects(fixture.primaryService.cancelTimer(before.value.timers.rows[0].internalId), failure => {
      assert.ok(failure instanceof AggregateError); assert.equal(failure.cause, primary);
      assert.deepEqual(failure.errors, [primary, closeFailure, removeFailure]);
      assert.equal(failureProperty(failure, 'code'), 'ENOSPC'); assert.equal(failureProperty(failure, 'status'), 507); return true;
    });
    assert.deepEqual(order, ['write', 'close', 'remove']);
    assert.equal(handles.length, 1); await assert.rejects(handles[0].stat(), { code: 'EBADF' });
    assert.deepEqual((await savedState(fixture.primaryDatabase)).value, before.value);
    assert.deepEqual(await readFile(fixture.timerFile), timerBefore);
    assert.deepEqual((await readdir(fixture.stateDirectory)).sort(), ['seriestimers.json', 'timers.json']);
  } finally { (fixture.primaryService as WritableTestDouble<typeof fixture.primaryService>).stateFileSystem = fs; }
  assert.equal(await fixture.primaryService.cancelTimer(before.value.timers.rows[0].internalId), true);
  await assertSourceMatchesFile(fixture.primaryDatabase, 'timers', fixture.timerFile);
});
