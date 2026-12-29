import { testDouble } from '../helpers/test-double.ts';
import { fixtureValue, requireFixture } from '../helpers/required-fixture.ts';

import type { WritableTestDouble } from '../helpers/test-double.ts';
import type { NativeItemEntity } from '../../src/library/native-item-entity.js';
import type { StorageWatchEvent, StorageWatchOptions } from '../../src/storage/contracts.js';
import type { NanosecondFileStat } from '../../src/storage/files.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { LibraryMonitorHost } from '../../src/library/library-monitor-host.js';
import { LibraryTaskScheduler } from '../../src/library/library-task-scheduler.js';
import { PostgresLinkedChildrenStore } from '../../src/library/postgres-linked-children.js';
import { newNativeItemEntity, acquireNativeItemLinkOwner } from '../../src/library/native-item-entity.js';
import { cloneNativeItemValue } from '../../src/library/native-item-value.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { getNewItemId } from '../../src/core/identity.js';
import { nativeGuid } from '../../src/users/native.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { IdentityAccessMap, StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { idKey } from '../../src/library/records.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestRow, postgresTestConnectionString } from '../database/postgres-fixture.ts';
import { knownAncestorIgnoreIdentityMap } from './ignore-namespace-fixture.ts';

const pg = { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 30000 };
const failureFields = (error: Error | DOMException) => ({ message: error?.message, code: (error as { code: unknown })?.code ?? null,
  status: failureProperty(error, 'status') ?? failureProperty(error, 'statusCode') ?? null });
const errorDiagnostic = (error: DOMException) => ({ ...failureFields(error), name: error?.name, stack: error?.stack });
const id = (value: unknown) => 'cd710000-0000-0000-0000-' + String(value).padStart(12, '0');
const initialNativeTypes = { AggregateFolder: 'MediaBrowser.Controller.Entities.AggregateFolder', Folder: 'MediaBrowser.Controller.Entities.Folder', Movie: 'MediaBrowser.Controller.Entities.Movies.Movie',
  CollectionFolder: 'MediaBrowser.Controller.Entities.CollectionFolder', MusicArtist: 'MediaBrowser.Controller.Entities.Audio.MusicArtist',
  MusicAlbum: 'MediaBrowser.Controller.Entities.Audio.MusicAlbum' };
const nativeTypes: typeof initialNativeTypes & { [key: string]: unknown } = initialNativeTypes;
const entity = <Value extends object = {}>(number: number, type = 'Folder', fields: Value = {} as Value) => Object.assign(newNativeItemEntity(nativeTypes[type] ?? type),
  { Id: id(number), Name: 'Item ' + number, Path: 'Z:\\Media\\' + number, ...fields });

function controlledHost<Overrides extends object = {}>(overrides: Overrides = {} as Overrides) {
  const collection = entity(9000, 'CollectionFolder');
  const items = new Map<string, NativeItemEntity & { Id: string; Name: string; Path: string; }>(), calls: Array<unknown[] | string[]> = [], library = Object.assign(new EventEmitter(), {
    options: { configuration: { UICulture: 'en-US' }, libraryOptions: new Map([[idKey(collection.Id), { EnableRealtimeMonitor: true }]] satisfies [unknown, unknown][]) } as { configuration: { UICulture: string; }; libraryOptions: Map<string, { EnableRealtimeMonitor: boolean; }> } & { programDataPath?: string },
    async getCollectionFolders(_reference: unknown) { return [collection]; }
  });
  const linkedChildren = { async flushReleases() {} };
  const itemCreation = { linkedChildren, async getItemById(key: unknown) { return items.get(idKey(key)) ?? null; },
    retainItem: (item: object) => acquireNativeItemLinkOwner(item),
    async withItem<Result>(key: unknown, operation: (arg: null | NativeItemEntity & { Id: string; Name: string; Path: string; }) => Result) { return operation(await this.getItemById(key)); } };
  const dependencies = { store: {}, library, itemCreation,
    scanHost: { async validateChildren(item: { Id: unknown }, options: unknown) { calls.push(['validate', item.Id, options]); } },
    metadata: { queue(itemId: unknown, options: unknown, priority: unknown) { calls.push(['queue', itemId, options, priority]); } },
    metadataScanner: { async refreshLiveItem(item: { Id: unknown }, options: unknown) { calls.push(['refresh', item.Id, options]); } },
    fileSystem: { async stat() { return { isDirectory: () => true, isFile: () => false }; } },
    vfs: {}, identityMap: {}, ...overrides };
  return { host: new LibraryMonitorHost(dependencies), dependencies, items, calls, library, itemCreation };
}

test('forward slash UNC roots map file lookups and watch events onto the same Windows share', async () => {
  const identityMap = new IdentityAccessMap(), changes: string[] = [];
  identityMap.addPrefix({ identityRoot: '//NAS/Share', accessRoot: '/network', style: 'windows', caseSensitive: false, returnAccess: 'NAS share' });
  const { host } = controlledHost({ identityMap, vfs: {
    async watch(access: string, { onChange }: StorageWatchOptions) { assert.equal(access, '/network/Films'); onChange({ type: 'change', path: access + '/movie.mkv' }); return { close() {} }; },
    async stat(access: unknown) { assert.equal(access, '/network/Films/movie.mkv'); return { kind: 'file' }; }
  } });
  const watcher = await host.watchPath('//nas/share/Films', { onChange: event => changes.push(event.path) });
  try {
    assert.deepEqual(changes, ['//nas/share/Films/movie.mkv']);
    assert.deepEqual(await host.getFileInfo('//nas/share/Films/movie.mkv'), { exists: true, isDirectory: false });
  } finally { await watcher.close(); }
});

test('monitor events project storage paths back to their watched identity root and reject escapes', async t => {
  const identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: 'Z:\\Media', accessRoot: '/media', style: 'windows', returnAccess: 'Monitor test' });
  let options;
  let closed = 0, phase = 'setup';
  const owner = { close() { closed++; } }, changes: StorageWatchEvent[] = [], errors: Array<{ phase: string; error: unknown; terminal: boolean; }> = [] as { phase: string; error: unknown; terminal: boolean; }[];
  const { host } = controlledHost({ identityMap, vfs: { async watch(access: unknown, input: unknown) {
    assert.equal(access, '/media/Films'); options = input; return owner;
  } } });
  const watch = await host.watchPath('Z:\\Media\\Films', { onChange: value => changes.push(value),
    onError: (error, input) => errors.push({ phase, error, terminal: input?.terminal }) });
  phase = 'valid-event';
  options!.onChange({ path: '/media/Films/One/movie.nfo', type: 'change' });
  options!.onChange({ path: '/media/Films', type: 'rename' });
  phase = 'escaped-event'; options!.onChange({ path: '/media/Other/file.nfo', type: 'change' });
  phase = 'valid-event'; options!.onChange({ path: '/media/Films/After/movie.nfo', type: 'change' });
  assert.deepEqual(changes, [{ path: 'Z:\\Media\\Films\\One\\movie.nfo', type: 'change' },
    { path: 'Z:\\Media\\Films', type: 'rename' }, { path: 'Z:\\Media\\Films\\After\\movie.nfo', type: 'change' }]);
  t.diagnostic(inspect({ errors }, { depth: null, maxArrayLength: null, maxStringLength: null }));
  for (const entry of errors) {
    if (entry.phase === 'escaped-event') assert.equal(fixtureValue(entry.error, "message"), 'A storage watch event escaped its watched root.');
    assert.equal(entry.terminal, false, 'An escaped event must not terminate the valid watch.');
  }
  await watch.close(); assert.equal(closed, 1);
});

test('recording refresh targets the nearest owner without widening a new directory to the aggregate root', async () => {
  const root = '/library/Recordings', directory = root + '/News', filename = directory + '/Morning.ts';
  for (const kind of ['existing', 'new', 'root', 'unknown']) {
    const { host, items, calls } = controlledHost();
    const parent = entity(1, kind === 'root' ? 'AggregateFolder' : 'Folder', { Path: '/library' });
    const found = entity(2, 'Folder', { Path: kind === 'existing' ? directory : root, ParentId: parent.Id });
    items.set(idKey(parent.Id), parent);
    let disposed = 0;
    host.resolveAffectedItem = async identity => {
      assert.equal(identity, directory);
      return kind === 'unknown' ? null : { item: found, dispose() { disposed++; } };
    };
    await host.recordingStarted(filename);
    if (kind === 'unknown') { assert.deepEqual(calls, []); assert.equal(disposed, 0); continue; }
    assert.equal(disposed, 1);
    assert.equal(calls.length, 1);
    const [action, owner, options, priority] = calls[0];
    assert.deepEqual([action, owner, priority], ['queue', kind === 'new' ? parent.Id : found.Id, 0]);
    assert.deepEqual(fixtureValue(options, 'RefreshPaths'), [filename, directory, root]);
    assert.equal(fixtureValue(options, 'IsAutomated'), false);
  }
});

test('ChangedExternally admits default automated High work without waiting, and skips plugin folders for monitoring', async t => {
  const deferred = Promise.withResolvers(), logged: unknown[] = [], failure = new Error('Queued failure');
  let admitted;
  const { host } = controlledHost({ metadata: { queue(...args: unknown[]) { admitted = args; return deferred.promise; } },
    logger: { error(error: unknown) { logged.push(error); } } });
  const item = entity(1, 'Movie');
  host.changedExternally(item);
  assert.equal(admitted![0], item.Id); assert.equal(admitted![2], 0);
  assert.equal(admitted![1].IsAutomated, true); assert.equal(admitted![1].MetadataRefreshMode, 'Default');
  assert.equal(admitted![1].ImageRefreshMode, 'Default'); assert.equal(admitted![1].ForceSave, false);
  assert.equal(await host.getWatchPath(item), item.Path, 'The ItemAdded branch does not require Folder.');
  assert.equal(await host.getWatchPath(entity(2, 'Emby.Server.Implementations.Playlists.PlaylistsFolder')), null);
  deferred.reject(failure); await new Promise<void>(resolve => setImmediate(resolve));
  t.diagnostic(inspect({ queuedDiagnostics: logged }, { depth: null, maxArrayLength: null, maxStringLength: null }));
});

test('monitor eligibility reads the first collection options without loading media and preserves lookup errors', async () => {
  const { host, library } = controlledHost({
    fileSystem: { stat() { assert.fail('Option lookup must not inspect media.'); } },
    identityMap: { resolve() { assert.fail('Option lookup must not resolve media access.'); } }
  });
  const first = entity(91, 'CollectionFolder'), second = entity(92, 'CollectionFolder'), item = entity(93);
  library.options.libraryOptions = new Map([[idKey(first.Id), { EnableRealtimeMonitor: false }],
    [idKey(second.Id), { EnableRealtimeMonitor: true }]] satisfies [unknown, unknown][]);
  let lookups = 0;
  library.getCollectionFolders = async (reference: unknown) => {
    assert.deepEqual(cloneNativeItemValue(reference), cloneNativeItemValue(item));
    lookups++; return [entity(94), first, second];
  };
  assert.equal(await host.getWatchPath(item), null, 'The first CollectionFolder decides eligibility.');
  library.options.libraryOptions.get(idKey(first.Id))!.EnableRealtimeMonitor = true;
  assert.equal(await host.getWatchPath(item), item.Path, 'Live option changes are visible without a cached metadata context.');
  library.options.libraryOptions.delete(idKey(first.Id));
  assert.equal(await host.getWatchPath(item), null, 'Missing first-library options use native defaults, not another matching library.');
  assert.equal(lookups, 3);
  host.library.options.libraryOptions = { [idKey(second.Id)]: { EnableRealtimeMonitor: true } };
  assert.equal(await host.getWatchPath(second), second.Path, 'A CollectionFolder reads its own options directly.');
  assert.equal(lookups, 3);
  const failure = new Error('Collection lookup failed');
  library.getCollectionFolders = async () => { throw failure; };
  await assert.rejects(host.getWatchPath(item), (error: Error) => {
    assert.deepEqual(failureFields(error), failureFields(failure)); return true;
  });
  assert.equal(await host.getWatchPath(entity(95, 'Emby.Server.Implementations.Playlists.PlaylistsFolder')), null);
});

test('an unmapped identity can use state storage only inside a declared application root', async () => {
  const identityMap = new IdentityAccessMap(), observed: Array<unknown[]> = [];
  identityMap.addPrefix({ identityRoot: 'Z:\\Media', accessRoot: '/media', style: 'windows', returnAccess: 'Preserve media identity.' });
  const { host, library } = controlledHost({ identityMap,
    vfs: { async stat(access: unknown) { observed.push(['media', access]); return { kind: 'directory' }; } },
    fileSystem: { async stat(identity: unknown) { observed.push(['state', identity]); return { isDirectory: () => true, isFile: () => false }; } } });
  library.options.programDataPath = 'Z:\\State';
  assert.deepEqual(await host.getFileInfo('Z:\\State\\root'), { isDirectory: true, exists: true });
  assert.deepEqual(await host.getFileInfo('Z:\\Media\\Film'), { isDirectory: true, exists: true });
  assert.deepEqual(await host.getFileInfo('Z:\\State-other\\Film'), { isDirectory: false, exists: false });
  assert.deepEqual(await host.getFileInfo('Z:\\Unknown\\Film'), { isDirectory: false, exists: false });
  assert.deepEqual(observed, [['state', 'Z:\\State\\root'], ['media', '/media/Film']]);
});

test('queued batch cache boundaries finish after ordinary failures and omit the final clear during shutdown', async t => {
  const { host } = controlledHost(), calls: string[] = [];
  host.scanHost.clearIgnoreRuleCache = () => calls.push('clear');
  const failure = new Error('Provider boundary failure');
  await assert.rejects(host.runQueuedBatch(async () => { calls.push('process'); throw failure; }), (error: Error) => {
    assert.deepEqual(failureFields(error), failureFields(failure)); return true;
  });
  assert.deepEqual(calls, ['clear', 'process', 'clear']);
  calls.length = 0;
  const lifetime = new AbortController();
  await host.runQueuedBatch(async () => { calls.push('process'); lifetime.abort(); }, { signal: lifetime.signal });
  assert.deepEqual(calls, ['clear', 'process']);
  calls.length = 0;
  await assert.rejects(host.runQueuedBatch(() => assert.fail('Closed queues cannot run.'), { signal: lifetime.signal }), (error: Error) => {
    t.diagnostic(inspect({ cancellation: error }, { depth: null, maxArrayLength: null, maxStringLength: null }));
    assert.deepEqual(failureFields(error), failureFields(lifetime.signal.reason)); return true;
  });
  assert.deepEqual(calls, []);
});

test('queued leaf, Folder and CollectionFolder work follows metadata then actual child validation order', async () => {
  const f = controlledHost(), leaf = entity(1, 'Movie'), folder = entity(2), collection = entity(3, 'CollectionFolder',
    { PhysicalFolderIds: [id(2), id(999), id(1), id(2)] });
  for (const item of [leaf, folder, collection]) f.items.set(idKey(item.Id), item);
  await f.host.refreshQueuedItem(id(999));
  await f.host.refreshQueuedItem(leaf.Id, { IsAutomated: true });
  await f.host.refreshQueuedItem(folder.Id, { IsAutomated: true });
  await f.host.refreshQueuedItem(collection.Id, { IsAutomated: true });
  assert.deepEqual(f.calls.map(call => call.slice(0, 2)), [['refresh', leaf.Id], ['refresh', folder.Id], ['validate', folder.Id],
    ['refresh', collection.Id], ['refresh', folder.Id], ['validate', folder.Id], ['refresh', folder.Id], ['validate', folder.Id]]);
  for (const call of f.calls.filter(call => call[0] === 'validate')) {
    assert.equal((call[2] as Record<string, unknown>).recursive, true); assert.equal((call[2] as Record<string, unknown>).refreshChildMetadata, true); assert.equal((call[2] as Record<string, unknown>).allowRemoveRoot, false);
  }
  f.dependencies.metadataScanner.refreshLiveItem = async () => { throw new Error('Metadata failed'); };
  const count = f.calls.length;
  await assert.rejects(f.host.refreshQueuedItem(folder.Id), /Metadata failed/u); assert.equal(f.calls.length, count);
});

async function postgresFixture(t: import('node:test').TestContext) {
  const database = await createPostgresTestDatabase(null, 'monitor_host', { max: 1 });
  const store = new DomainStore<PostgresDatabase>(database), links = new PostgresLinkedChildrenStore({ database });
  await links.initialize();
  const scheduler = new LibraryTaskScheduler({ configuration: { LibraryScanFanoutConcurrency: 1 } });
  const f = controlledHost({ store, scheduler });
  f.itemCreation.linkedChildren = links;
  t.after(async () => {
    const failures = [];
    for (const close of [() => scheduler.close(), () => links.close(), () => store.close(), () => dropPostgresTestDatabase(database)]) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Monitor fixture cleanup failed.');
  });
  const seed = async (number: number, type = 'Folder', fields: { Path?: string; DateCreated?: string; OwnerId?: string; ParentId?: unknown; ExtraType?: number; Name?: string; CleanName?: string; AlbumArtists?: unknown; Data?: string } = {}) => {
    const item = entity(number, type, fields); f.items.set(idKey(item.Id), item);
    await database.insert('BaseItems', postgresTestRow('BaseItems', { Id: item.Id, Type: item.NativeType, Name: item.Name,
      Path: item.Path, SortName: item.Name, IsFolder: item.IsFolder, DateCreated: '2026-10-16 00:00:00.0000000',
      Data: '{}', ...fields }));
    return item;
  };
  const released = async () => {
    await links.flushReleases();
    for (const table of ['item_states', 'item_cohorts', 'pins', 'sets']) assert.equal(BigInt(((await database.client.query(
      `SELECT count(*) AS count FROM "${links.schemaName}".${table}`)).rows[0].count as Parameters<typeof BigInt>[0])), 0n, table);
    assert.deepEqual((await database.client.query(`SELECT relname FROM pg_class WHERE relnamespace=pg_my_temp_schema()
      AND relname LIKE 'mm_monitor_%'`)).rows, []);
  };
  return { ...f, store, database, links, scheduler, seed, released };
}

test('postgres: affected lookup chooses the newest exact path, ascends deleted owners and retains its final item', pg, async t => {
  const f = await postgresFixture(t);
  const owner = await f.seed(1), parent = await f.seed(2);
  owner.Overview = 'Unsaved watched owner value';
  const older = await f.seed(3, 'Movie', { Path: 'Z:\\Media\\Movie.mkv' });
  const recent = await f.seed(4, 'Movie', { Path: older.Path, DateCreated: '2026-10-16 01:00:00.0000000', OwnerId: owner.Id, ParentId: parent.Id, ExtraType: 1 });
  const observed: string[] = [];
  f.host.fileSystem.stat = async identity => {
    observed.push(identity);
    if (identity === recent.Path) throw Object.assign(new Error('Missing'), { code: 'ENOENT' });
    return testDouble<NanosecondFileStat>({ isDirectory: () => true, isFile: () => false });
  };
  const result = await f.host.resolveAffectedItem(recent.Path + '\\sidecar.nfo');
  assert.deepEqual(cloneNativeItemValue(result!.item), cloneNativeItemValue(owner)); assert.deepEqual(observed, [recent.Path, owner.Path]);
  await result!.dispose(); await result!.dispose();
  f.items.delete(idKey(owner.Id)); observed.length = 0;
  const fallback = await f.host.resolveAffectedItem(recent.Path);
  assert.deepEqual(cloneNativeItemValue(fallback!.item), cloneNativeItemValue(parent)); await fallback!.dispose();
  assert.equal(await f.host.resolveAffectedItem('Z:\\Unmapped\\Nothing'), null);
  await f.released();
});

test('postgres: UNC watch events resolve stored files and the nearest stored directory for new files', pg, async t => {
  const f = await postgresFixture(t), identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: '//NAS/Share', accessRoot: '/network', style: 'windows',
    caseSensitive: false, returnAccess: 'NAS metadata' });
  const root = '/network/Films', moviePath = root + '/Movie.mkv';
  const scanned = (access: string) => identityMap.identityFor(access).identityPath;
  const folder = await f.seed(1, 'Folder', { Path: scanned(root) });
  const movie = await f.seed(2, 'Movie', { Path: scanned(moviePath), ParentId: folder.Id });
  const imported = await f.seed(3, 'Movie', { Path: path.win32.normalize(movie.Path), ParentId: folder.Id,
    DateCreated: '2026-10-17 01:00:00.0000000' });
  let sendChange, changed;
  (f.host as WritableTestDouble<typeof f.host>).identityMap = identityMap;
  (f.host as WritableTestDouble<typeof f.host>).vfs = {
    async watch(access, options) { assert.equal(access, root); sendChange = requireFixture(options?.onChange, 'owned watch callback'); return { close() {} }; },
    async stat(access) {
      if (access === root) return testDouble<NonNullable<import('../../src/storage/contracts.js').StorageDirectoryEntry>>({ kind: 'directory' });
      if (access === moviePath) return testDouble<NonNullable<import('../../src/storage/contracts.js').StorageDirectoryEntry>>({ kind: 'file' });
      throw Object.assign(new Error('Missing media'), { code: 'not-found' });
    }
  };
  const check = async (identity: string, expected: NativeItemEntity & { Id: string; Name: string; Path: string; }) => {
    const owner = await f.host.resolveAffectedItem(identity);
    try { assert.equal(owner?.item.Id, expected.Id, identity); } finally { await owner?.dispose(); }
  };
  const watcher = await f.host.watchPath(folder.Path, { onChange: event => { changed = event.path; } });
  try {
    sendChange!({ path: moviePath, type: 'change' });
    assert.equal(changed, movie.Path);
    await check(changed, movie); // A newer row uses the other spelling.
    await check(imported.Path, imported);
    sendChange!({ path: root + '/New/unscanned.mkv', type: 'rename' });
    await check(changed, folder);
    await check('\\\\nas\\share\\Films\\Movie.mkv', movie); // The configured share spelling is retained by scans.
    await check('\\\\NAS\\Share\\Films\\movie.mkv', folder); // Filename case is still exact.
  } finally { await watcher.close(); }
  await f.released();
});

test('postgres: watch paths remain distinct, sorted and bounded across pages, with early iterator cleanup', pg, async t => {
  const f = await postgresFixture(t);
  const roots = Array.from({ length: 260 }, (_, index) => entity(index + 1, 'CollectionFolder',
    { Path: 'Z:\\Views\\' + index, PhysicalLocationsList: ['Z:\\Media\\' + String(index).padStart(3, '0')] }));
  roots.push(entity(500, 'Movie'), entity(501, 'Emby.Server.Implementations.Playlists.PlaylistsFolder'));
  roots.push(entity(502, 'CollectionFolder', { PhysicalLocationsList: roots[0].PhysicalLocationsList }));
  for (const root of roots.filter(item => item.Type === 'CollectionFolder'))
    f.library.options.libraryOptions.set(idKey(root.Id), { EnableRealtimeMonitor: true });
  f.host.scanHost.getAggregateFolder = async () => entity(503, 'AggregateFolder');
  f.host.scanHost.withChildSnapshot = async (_root, operation) => operation({ async *pages() {
    for (let offset = 0; offset < roots.length; offset += 128) yield roots.slice(offset, offset + 128);
  } });
  const paths: Array<null | string> = []; for await (const identity of f.host.getWatchPaths()) paths.push(identity);
  assert.deepEqual(paths, Array.from({ length: 260 }, (_, index) => 'Z:\\Media\\' + String(index).padStart(3, '0')));
  for await (const identity of f.host.getWatchPaths()) { assert.equal(identity, paths[0]); break; }
  await f.released();
});

test('postgres: runtime starts with unavailable media and reads real enabled and disabled library options before watch setup', pg, async t => {
  const programDataPath = await mkdtemp(path.join(os.tmpdir(), 'library-monitor-unmapped-'));
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, runtime: Awaited<ReturnType<typeof createTestRuntime>>;
  t.after(async () => {
    const errors = [];
    for (const close of [() => runtime?.close(), () => dropPostgresTestDatabase(database), async () => {
      assert.equal(path.dirname(programDataPath), os.tmpdir());
      assert.ok(path.basename(programDataPath).startsWith('library-monitor-unmapped-'));
      await rm(programDataPath, { recursive: true, force: true });
    }]) try { await close(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Unmapped monitor fixture cleanup failed.');
  });
  database = await createPostgresTestDatabase(null, 'monitor_unmapped', { max: 1 });
  const rootPath = path.join(programDataPath, 'root'), userRootPath = path.join(rootPath, 'default');
  const aggregateType = 'MediaBrowser.Controller.Entities.AggregateFolder', userRootType = 'MediaBrowser.Controller.Entities.UserRootFolder';
  const rootId = nativeGuid(getNewItemId(rootPath, aggregateType, { programDataPath }));
  const userRootId = nativeGuid(getNewItemId(userRootPath, userRootType, { programDataPath }));
  const seed = <Value extends object>(values: Value) => database.insert('BaseItems', postgresTestRow('BaseItems', { Data: '{}', IsFolder: true, ...values }));
  await seed({ Id: rootId, Type: aggregateType, Name: 'Root', Path: rootPath });
  await seed({ Id: userRootId, Type: userRootType, Name: 'User root', Path: userRootPath });
  const media: Array<NativeItemEntity & { Id: string; Name: string; Path: string; }> = [];
  for (const [index, enabled] of [true, false].entries()) {
    const name = enabled ? 'Enabled' : 'Disabled', physical = entity(920 + index, 'Folder', {
      Path: 'Z:\\UnavailableMonitor\\' + name, ParentId: rootId, TopParentId: id(920 + index)
    });
    const directory = path.join(userRootPath, name);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'options.xml'), `<LibraryOptions><EnableRealtimeMonitor>${enabled}</EnableRealtimeMonitor></LibraryOptions>`);
    await seed({ Id: physical.Id, Type: physical.NativeType, Name: name, SortName: name, Path: physical.Path,
      ParentId: physical.ParentId, TopParentId: physical.TopParentId });
    await seed({ Id: id(930 + index), Type: nativeTypes.CollectionFolder, Name: name, SortName: name,
      Path: directory, ParentId: userRootId,
      Data: JSON.stringify({ PhysicalLocationsList: [physical.Path], PhysicalFolderIds: [physical.Id], CollectionType: 'movies' }) });
    media.push(physical);
  }
  const errors: unknown[] = [];
  runtime = await createTestRuntime({ database, programDataPath, configurationDirectoryPath: path.join(programDataPath, 'config'), serverId: 'monitor-unmapped',
    configuration: { UICulture: 'en-US' }, onError: error => errors.push(error) });
  assert.ok(runtime.library.listeners('ItemAdded').includes(runtime.libraryMonitor!.onItemAdded));
  const paths: Array<null | string> = []; for await (const identity of runtime.libraryMonitorHost!.getWatchPaths()) paths.push(identity);
  assert.deepEqual(paths, [media[0].Path]);
  assert.equal(await runtime.libraryMonitorHost!.getWatchPath(media[1]), null);
  await assert.rejects(runtime.libraryMonitorHost!.watchPath(media[0].Path), { code: 'not-found' },
    'The library option lookup must not invent a mapping for unavailable media.');
  await runtime.libraryMonitor!.close();
  t.diagnostic(inspect({ diagnostics: errors }, { depth: null, maxArrayLength: null, maxStringLength: null }));
  assert.deepEqual((await database.client.query(`SELECT relname FROM pg_class WHERE relnamespace=pg_my_temp_schema()
    AND relname LIKE 'mm_monitor_%'`)).rows, []);
});

test('postgres: queued Artist validates unique physical album artists before itself and preserves failure boundaries', pg, async t => {
  const f = await postgresFixture(t);
  const requested = await f.seed(1, 'MusicArtist', { Name: 'Selected', CleanName: 'selected' });
  await f.seed(10);
  const physical = await f.seed(2, 'MusicArtist', { ParentId: id(10) });
  const fallback: NativeItemEntity = await f.seed(3, 'MusicArtist', { ParentId: id(10) });
  const seeds = [[4, physical.Id, []], [5, physical.Id, []], [6, null, ['Fallback']]] satisfies [unknown, unknown, unknown][];
  const ItemValueId = id(104);
  await f.database.insert('ItemValues', { ItemValueId, Type: 1, Value: 'Selected', CleanValue: 'selected' });
  for (const [number, ParentId, AlbumArtists] of seeds) {
    const album = await f.seed(number, 'MusicAlbum', { ParentId, AlbumArtists: AlbumArtists!.join('|'), Data: JSON.stringify({ AlbumArtists }) });
    await f.database.insert('ItemValuesMap', { ItemValueId, ItemId: album.Id });
  }
  f.host.library.getArtist = async name => { assert.equal(name, 'Fallback'); return fallback; };
  await f.host.refreshQueuedItem(requested.Id, { IsAutomated: true });
  assert.deepEqual(f.calls.map(call => call.slice(0, 2)), [['validate', physical.Id], ['validate', fallback.Id], ['refresh', requested.Id]]);
  f.calls.length = 0;
  f.host.scanHost.validateChildren = async artist => { f.calls.push(['validate', artist.Id]); if (artist.Id === physical.Id) throw new Error('Validation failed'); };
  await assert.rejects(f.host.refreshQueuedItem(requested.Id), /Validation failed/u);
  assert.deepEqual(f.calls.map(call => call.slice(0, 2)), [['validate', physical.Id], ['validate', fallback.Id]]);
  await f.released();
});

async function runtimeFixture(t: import('node:test').TestContext) {
  const programDataPath = await mkdtemp(path.join(os.tmpdir(), 'library-monitor-host-'));
  const database = await createPostgresTestDatabase(null, 'monitor_pipeline', { max: 1 });
  const registry = new StorageRegistry(); let runtime: Awaited<ReturnType<typeof createTestRuntime>>;
  t.after(async () => {
    const failures = [];
    for (const close of [() => runtime?.close(), () => registry.close(), () => dropPostgresTestDatabase(database), async () => {
      assert.equal(path.dirname(programDataPath), os.tmpdir()); assert.ok(path.basename(programDataPath).startsWith('library-monitor-host-'));
      await rm(programDataPath, { recursive: true, force: true });
    }]) try { await close(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Monitor runtime cleanup failed.');
  });
  registry.registerType('memory', options => new MemoryStorageAdapter(options!));
  const adapter = await registry.createInstance('media', 'memory', {});
  await adapter.mkdir!('/Watched');
  await adapter.mkdir!('/Watched/Existing');
  const vfs = new VirtualFileSystem(registry); vfs.mount({ path: '/media', instanceId: 'media', capabilities: {} });
  const identityMap = new IdentityAccessMap(), identityRoot = 'Z:\\MonitorHostMedia';
  identityMap.addPrefix({ identityRoot, accessRoot: '/media', style: 'windows', returnAccess: 'Monitor pipeline fixture' });
  const ignoreIdentityMap = await knownAncestorIgnoreIdentityMap({ registry, vfs, identityMap, identityRoots: [identityRoot] });
  const directory = path.join(programDataPath, 'root', 'default', 'Watched'); await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'location.mblink'), identityRoot + '\\Watched');
  await writeFile(path.join(directory, 'options.xml'), '<LibraryOptions><EnableRealtimeMonitor>true</EnableRealtimeMonitor><SaveLocalMetadata>false</SaveLocalMetadata></LibraryOptions>');
  runtime = await createTestRuntime({ database, programDataPath, vfs, identityMap, ignoreIdentityMap, serverId: 'monitor-pipeline',
    configuration: { UICulture: 'en-US', EnableCaseSensitiveItemIds: true, LibraryScanFanoutConcurrency: 1 } });
  await runtime.libraryScanLifecycle!.validateTopLibraryFolders();
  return { database, runtime, adapter, identityRoot, host: runtime.libraryMonitorHost };
}

test('postgres: an admitted filesystem change executes the actual metadata and Folder validation pipeline', pg, async t => {
  const { database, runtime, adapter, identityRoot, host } = await runtimeFixture(t);
  await adapter.mkdir!('/Watched/Added');
  const selected = await host!.resolveAffectedItem(identityRoot + '\\Watched\\Added');
  assert.ok(selected, JSON.stringify((await database.rows('BaseItems')).map(row => ({ type: row.Type, path: row.Path }))));
  assert.equal(selected.item.Path, identityRoot + '\\Watched', JSON.stringify((await database.rows('BaseItems')).map(row => ({ id: row.Id, type: row.Type, path: row.Path }))));
  host!.changedExternally(selected.item); await selected.dispose(); await runtime.metadata!.drain();
  const added = await database.rows('BaseItems', { where: { Path: identityRoot + '\\Watched\\Added' } });
  assert.equal(added.length, 1); assert.equal(added[0].Type, nativeTypes.Folder); assert.ok(added[0].DateLastRefreshed);
});

test('postgres: queued Artist cancellation reaches every physical validation and preserves the final metadata catch boundary', pg, async t => {
  const { database, runtime, adapter, identityRoot } = await runtimeFixture(t);
  const [parent] = await database.rows('BaseItems', { where: { Path: identityRoot + '\\Watched' } });
  assert.ok(parent);
  const seed = async (number: number, type: string, name: string, ParentId = parent.Id, relative = name) => {
    const item = { Id: id(number), Type: nativeTypes[type], Name: name, CleanName: name.toLowerCase(),
      SortName: name, Path: identityRoot + '\\Watched\\' + relative.replaceAll('/', '\\'), ParentId, TopParentId: parent.Id,
      IsFolder: true, DateCreated: '2026-10-16 00:00:00.0000000', Data: '{}' };
    await database.insert('BaseItems', postgresTestRow('BaseItems', item));
    await adapter.mkdir!('/Watched/' + relative);
    return item;
  };
  const selected = await seed(701, 'MusicArtist', 'Selected');
  const empty = await seed(702, 'MusicArtist', 'NoAlbums');
  const physical = [await seed(703, 'MusicArtist', 'PhysicalA'), await seed(704, 'MusicArtist', 'PhysicalB')];
  const ItemValueId = id(705);
  await database.insert('ItemValues', { ItemValueId, Type: 1, Value: selected.Name, CleanValue: selected.CleanName });
  for (let index = 0; index < physical.length; index++) {
    const album = await seed(706 + index, 'MusicAlbum', 'Album' + index, physical[index].Id, physical[index].Name + '/Album' + index);
    await database.insert('ItemValuesMap', { ItemValueId, ItemId: album.Id });
  }
  const physicalIds = physical.map(item => item.Id).sort(), started: Array<string> = [], completed: Array<string> = [], metadata: string[] = [], metadataFailures: unknown[] = [];
  let controller: InstanceType<typeof AbortController>, cancelWhenStarted = false, reason: InstanceType<typeof DOMException>;
  const onStarted = ({ Item }: { Item: { Id: string } }) => {
    if (!physicalIds.includes(Item.Id)) return;
    started.push(Item.Id);
    if (cancelWhenStarted) { cancelWhenStarted = false; controller.abort(reason); }
  };
  const onCompleted = ({ Item }: { Item: { Id: string } }) => { if (physicalIds.includes(Item.Id)) completed.push(Item.Id); };
  runtime.refreshes.on('RefreshStarted', onStarted);
  runtime.refreshes.on('RefreshCompleted', onCompleted);
  const refresh = runtime.metadataScanner!.refreshLiveItem.bind(runtime.metadataScanner);
  runtime.metadataScanner!.refreshLiveItem = async (item, options) => {
    metadata.push(item.Id);
    try { return await refresh(item, options); }
    catch (error) { metadataFailures.push(error); throw error; }
  };
  try {
    for (const phase of ['before-physical-validation', 'during-physical-validation']) {
      started.length = completed.length = metadata.length = metadataFailures.length = 0;
      controller = new AbortController(); reason = new DOMException(phase, 'AbortError');
      cancelWhenStarted = phase === 'during-physical-validation';
      if (!cancelWhenStarted) controller.abort(reason);
      // Both entries use the actual shared provider queue. Its second entry
      // has no physical artists, so native RefreshArtist catches its own
      // metadata cancellation and still lets the queue finish normally.
      const results = await Promise.allSettled([
        runtime.metadata!.queue(selected.Id, { signal: controller.signal }),
        runtime.metadata!.queue(empty.Id, { signal: controller.signal })
      ]);
      await runtime.metadata!.drain();
      t.diagnostic(JSON.stringify({ phase, reason: errorDiagnostic(reason),
        results: results.map(value => ({ status: value.status,
          ...(value.status === 'rejected' ? { reason: errorDiagnostic(value.reason) } : {}) })),
        metadataFailures: (metadataFailures as Array<DOMException>).map(errorDiagnostic) }));
      assert.equal(results[0].status, 'rejected', phase);
      assert.deepEqual(failureFields(results[0].reason), failureFields(reason), phase);
      assert.equal(results[1].status, 'fulfilled', phase);
      assert.deepEqual(started.sort(), physicalIds, phase);
      assert.deepEqual(completed.sort(), physicalIds, phase);
      assert.deepEqual(metadata, [empty.Id], phase);
      assert.deepEqual((metadataFailures as Array<(Error) & { code?: null | null | undefined; status?: unknown; statusCode?: unknown }>).map(failureFields), [failureFields(reason)], phase);
      assert.equal(runtime.metadata!.getRefreshQueue().size, 0);
      assert.equal(runtime.refreshes.snapshot().size, 0);
      await runtime.linkedChildren.flushOwnedReleases();
      await runtime.linkedChildren.flushReleases();
      assert.deepEqual((await database.client.query(`SELECT relname FROM pg_class WHERE relnamespace=pg_my_temp_schema()
        AND relname LIKE 'mm_monitor_%'`)).rows, []);
    }
  } finally {
    runtime.refreshes.off('RefreshStarted', onStarted);
    runtime.refreshes.off('RefreshCompleted', onCompleted);
    runtime.metadataScanner!.refreshLiveItem = refresh;
  }
  const relationSchema = runtime.linkedChildren.schemaName;
  await runtime.close();
  const observer = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema: database.schemaName });
  try {
    assert.equal((await observer.client.query('SELECT to_regnamespace($1) AS namespace', [relationSchema])).rows[0].namespace, null,
      'Normal runtime shutdown releases its cached artists, roots and every owned relation.');
  } finally { await observer.close(); }
});
