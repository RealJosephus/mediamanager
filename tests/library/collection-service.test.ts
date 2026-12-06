import { requireFixture } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import { testFileSystem } from '../storage/plugin-files.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { CollectionServiceOptions } from '../../src/library/collection-service.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import type { NativeItemEntity, NativeItemLease } from '../../src/library/native-item-entity-contracts.js';
import type { LibraryContextOptions, LibraryMetadataContext } from '../../src/library/metadata-context.js';
import { CollectionService } from '../../src/library/collection-service.js';
import { LibraryConfigurationService } from '../../src/library/library-configuration-service.js';
import { newNativeItemEntity, acquireNativeItemLinkOwner, nativeItemDescriptor } from '../../src/library/native-item-entity.js';
import { nativeContainsSubPath } from '../../src/library/native-path.js';
import { nativeFileSystemPathsEqual } from '../../src/library/root-folder-file-data.js';
import { idKey } from '../../src/library/records.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { LibraryService } from '../../src/library/library-service.js';
import { PostgresLinkedChildrenStore } from '../../src/library/postgres-linked-children.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';
import { readTestLinks, assignTestLinks, captureTestEvent } from './collection-test-consumers.ts';
const pg = { skip: !postgresTestConnectionString };
const firstContaining = (children: readonly NativeItemEntity[], directory: string) => children.find((item) => nativeItemDescriptor(item.NativeType).family === 'folder'
  && (nativeFileSystemPathsEqual(directory, item.Path) || nativeContainsSubPath(directory, item.Path))) ?? null;
async function boundary(t: test.TestContext, items = new Map<string | null, NativeItemEntity>(), excluded: readonly (string | null)[] = []) {
  const database = await createPostgresTestDatabase(null, 'collection_native');
  const store = new DomainStore<PostgresDatabase>(database), linkedChildren = new PostgresLinkedChildrenStore({ database });
  const library = new LibraryService({fileSystem: testFileSystem,  store, linkedChildren, serverId: 'collection-native-test', configuration: { MetadataCountryCode: 'US' } });
  const owners = new Set<NativeItemLease>();
  t.after(async () => {
    for (const owner of owners) owner.release();
    await linkedChildren.flushReleases(); await linkedChildren.close();
    await dropPostgresTestDatabase(database); await store.close();
  });
  await linkedChildren.initialize();
  const seed = async (item: NativeItemEntity) => {
    owners.add(acquireNativeItemLinkOwner(item));
    if (excluded.includes(guid(item.Id))) return;
    if (item.OwnerId && guid(item.OwnerId) !== guid(Id(0)) && !items.has(guid(item.OwnerId))) {
      if (!(await database.rows('BaseItems', { where: { Id: item.OwnerId } })).length) await database.insert('BaseItems',
        postgresTestRow('BaseItems', { Id: item.OwnerId, Type: 'MediaBrowser.Controller.Entities.Folder', Name: 'Controlled owner' }));
    }
    await database.insert('BaseItems', postgresTestRow('BaseItems', { Id: item.Id, Type: item.NativeType ?? 'MediaBrowser.Controller.Entities.Folder',
      Name: item.Name ?? '', Path: item.Path, ParentId: item.ParentId && guid(item.ParentId) !== guid(Id(0)) ? item.ParentId : null, IsFolder: item.IsFolder,
      IsMovie: item.Type === 'Movie', MediaType: item.Type === 'Movie' ? 'Video' : null,
      OwnerId: item.OwnerId && guid(item.OwnerId) !== guid(Id(0)) ? item.OwnerId : null, OfficialRating: item.OfficialRating,
      DateCreated: item.DateCreated, DateModified: item.DateModified, SortName: item.SortName ?? item.Name ?? '',
      Data: JSON.stringify({ PrimaryVersionId: item.PrimaryVersionId, LockedFields: item.LockedFields }) }));
  };
  for (const item of items.values()) await seed(item);
  const itemCreation = { retainItem: acquireNativeItemLinkOwner,
    getItemById: async (id: string) => items.get(guid(id)) ?? null,
    async withItem<Result>(id: string, operation: (item: NativeItemEntity | null) => Result | PromiseLike<Result>) {
      const item = await this.getItemById(id), owner = item ? this.retainItem(item) : null;
      try { return await operation(item); }
      finally { owner?.release(); await linkedChildren.flushReleases(); }
    } };
  const load = async (id: Parameters<CollectionServiceOptions['loadContext']>[0], { draft }: LibraryContextOptions = {}) => {
    const item = draft ?? items.get(guid(id));
    return testDouble<LibraryMetadataContext>({ item });
  };
  const loader = Object.assign(load, {
    async withContext<Result>(reference: Parameters<typeof load>[0], options: LibraryContextOptions | undefined,
      operation: (context: LibraryMetadataContext) => Result | PromiseLike<Result>) {
      return operation(await load(reference, options));
    },
  });
  const loadContext = testDouble<CollectionServiceOptions['loadContext']>(loader);
  return { database, store, linkedChildren, library, itemCreation, loadContext, seed };
}

const fixture = fileURLToPath(new URL('./fixtures/collection-manager/', import.meta.url));
const input: typeof import('./fixtures/collection-manager/input.json') = JSON.parse(await fs.readFile(path.join(fixture, 'input.json'), 'utf8'));
const native: typeof import('./fixtures/collection-manager/native.json') = JSON.parse(await fs.readFile(path.join(fixture, 'native.json'), 'utf8'));
const provenance: typeof import('./fixtures/collection-manager/provenance.json') = JSON.parse(await fs.readFile(path.join(fixture, 'provenance.json'), 'utf8'));
const Id = (index: unknown) => index === 0 ? '00000000-0000-0000-0000-000000000000' : `969d0000-0000-0000-0000-${String(index).padStart(12, '0')}`;
const guid = (value: unknown) => value == null ? null : idKey(value);

const project = async (item: NativeItemEntity) => ({ id: guid(item.Id), name: item.Name, path: item.Path, parentId: guid(item.ParentId),
  isLocked: item.IsLocked, providerIds: item.ProviderIds == null ? item.ProviderIds : { ...item.ProviderIds }, officialRating: item.OfficialRating,
  links: (await readTestLinks(item) ?? []).map(link => ({ itemId: guid(link.ItemId), type: link.Type ?? 0,
    path: link.Path ?? null, libraryItemId: link.LibraryItemId ?? null })) });

function normalize(value: unknown, program: string | RegExp, createdId: string): unknown {
  if (typeof value === 'string') {
    if (value === guid(createdId)) return '{collection}';
    const text = value.replaceAll(program, '{program}');
    return text.startsWith('{program}') ? text.replaceAll('\\', '/') : text;
  }
  if (Array.isArray(value)) return value.map(entry => normalize(entry, program, createdId));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .map(([key, entry]) => [key, normalize(entry, program, createdId)] as const));
  return value;
}

interface Sample {
  key: string;
  operation: string;
  name?: string | null;
  failure?: string;
  parentType?: string;
  parentPath?: string;
  existingFolder?: boolean;
  blockedDirectory?: string;
  items: { id: number; name: string; path?: string; rating: string | null; created?: string; ownerId?: number; primaryVersionId?: number }[];
  excludedFromBatch?: number[];
  officialRating?: string | null;
  isLocked?: boolean;
  lockedFields?: string[];
  links?: { id?: number; path?: string; type?: number; libraryItemId?: number }[] | null;
  ratingScores?: Record<string, { score: number; subScore: number | null }>;
  serverName?: string;
  resolveCreatedFolder?: boolean;
  ids?: number[];
  collectionId?: number;
  providerIds?: NativeItemEntity['ProviderIds'];
  createIfNeeded?: boolean;
}

interface TraceCall {
  action: string;
  value: unknown;
}

async function runSample(t: test.TestContext, sample: Sample, directory: string,
  { dataPath, blockCreate }: { dataPath?: string; blockCreate?: () => unknown } = {}) {
  const program = path.join(directory, 'program'), data = dataPath ?? path.join(program, 'data'), collections = path.join(data, 'collections');
  await fs.mkdir(program, { recursive: true });
  const map = (value: string | undefined) => {
    // Recorded instance paths use Windows separators. Rebase only declared
    // state roots; bare legacy links such as \\movie.mkv keep their raw bytes.
    const statePath = /^(?:\{collections\}|\{data\}|\{program\})(?:[\\/]|$)/u.test(value ?? '')
      ? value!.replaceAll('\\', path.sep) : value;
    return statePath?.replaceAll('{collections}', collections).replaceAll('{data}', data).replaceAll('{program}', program);
  };
  const pending: Promise<void>[] = [], calls: TraceCall[] = [];
  const trace = (action: string, value: unknown = null) => {
    calls.push({ action, value: structuredClone(value) });
    if (sample.failure === action) throw new Error(`Controlled ${action} failure.`);
  };
  const root = newNativeItemEntity('MediaBrowser.Controller.Entities.AggregateFolder');
  Object.assign(root, { Id: Id(1), Path: path.join(program, 'root') });
  const parent = newNativeItemEntity(sample.parentType === 'MusicArtist' ? 'MediaBrowser.Controller.Entities.Audio.MusicArtist' : 'MediaBrowser.Controller.Entities.Folder');
  Object.assign(parent, { Id: Id(2), Name: 'collection-root', ParentId: sample.parentType === 'MusicArtist' ? Id(0) : root.Id, Path: map(sample.parentPath ?? '{collections}') });
  let children: NativeItemEntity[] = [];
  if (sample.existingFolder !== false) { await fs.mkdir(parent.Path!, { recursive: true }); children = [parent]; }
  if (sample.blockedDirectory) { await fs.mkdir(collections, { recursive: true }); await fs.writeFile(path.join(collections, sample.blockedDirectory + ' [boxset]'), 'blocked'); }
  const items = new Map<string | null, NativeItemEntity>([[guid(root.Id), root], [guid(parent.Id), parent]]);
  for (const specification of sample.items) {
    const item = newNativeItemEntity('MediaBrowser.Controller.Entities.Movies.Movie');
    Object.assign(item, { Id: Id(specification.id), Name: specification.name, Path: map(specification.path ?? '{program}/movie.mkv'),
      OfficialRating: specification.rating ?? null, DateCreated: specification.created ?? '0001-01-01T00:00:00.0000000Z',
      OwnerId: Id(specification.ownerId ?? 0), PrimaryVersionId: specification.primaryVersionId == null ? null : Id(specification.primaryVersionId) });
    items.set(guid(item.Id), item);
  }
  const runtime = await boundary(t, items, (sample.excludedFromBatch ?? []).map(index => guid(Id(index))));
  const capturedTrace = (action: string, capture: ReturnType<typeof project> | Promise<string[]>) => {
    const call: TraceCall = { action, value: null }; calls.push(call);
    pending.push(Promise.resolve(capture).then(value => { call.value = value; }));
    if (sample.failure === action) throw new Error('Controlled ' + action + ' failure.');
  };
  let collection: NativeItemEntity | undefined;
  if (!['create', 'ensure'].includes(sample.operation)) {
    collection = newNativeItemEntity('MediaBrowser.Controller.Entities.Movies.BoxSet');
    Object.assign(collection, { Id: Id(100), Name: 'Existing', Path: path.join(collections, 'Existing [boxset]'), ParentId: parent.Id,
      OfficialRating: sample.officialRating === undefined ? 'R' : sample.officialRating,
      IsLocked: sample.isLocked === true, LockedFields: sample.lockedFields ?? [] });
    const initialLinks = sample.links === null ? null : (sample.links ?? []).map((link) => ({
      ItemId: link.id == null ? null : Id(link.id), Type: link.type ?? 0, Path: map(link.path) ?? null,
      LibraryItemId: link.libraryItemId == null ? null : guid(Id(link.libraryItemId)) }));
    items.set(guid(collection.Id), collection);
    await runtime.seed(collection);
    await assignTestLinks(runtime, collection, initialLinks);
  }
  if (sample.ratingScores) {
    const scores = JSON.stringify(sample.ratingScores).replaceAll("'", "''");
    await runtime.database.client.query('CREATE OR REPLACE FUNCTION "' + runtime.database.schemaName + '".mm_parental_rating_score(source_bytes bytea,context jsonb) RETURNS integer[] LANGUAGE sql AS $score$ SELECT ARRAY[(entry->>\'score\')::integer,(entry->>\'subScore\')::integer] FROM (SELECT \'' + scores + '\'::jsonb->convert_from($1,\'UTF8\') entry) scores $score$');
  }
  const service = new CollectionService({fileSystem: testFileSystem,  store: runtime.store, linkedChildren: runtime.linkedChildren,
  programDataPath: program, dataPath: data, library: { options: { configuration: { MetadataCountryCode: 'US' } },
    load: runtime.library.load.bind(runtime.library) },
  itemCreation: testDouble<CollectionServiceOptions['itemCreation']>({ ...runtime.itemCreation, createItems: async ([item]) => {
    collection = item;
    trace('create', await project(item));
    await blockCreate?.();
    items.set(guid(item.Id), item);
    await runtime.seed(item);
    return [item];
  } }), loadContext: runtime.loadContext,
  updates: testDouble<import('../../src/metadata/update-host.js').MetadataUpdateHost>({}), updateRepository: async item => trace('save', await project(item)),
  findByPath: async value => [...items.values()].filter(item => item.Path === value && (!item.OwnerId || guid(item.OwnerId) === guid(Id(0)) || item.ExtraType != null)
    && (item.PrimaryVersionId == null || !items.has(guid(item.PrimaryVersionId)))).sort((left, right) => ((right.DateCreated ?? '') as string).localeCompare(((left.DateCreated ?? '' as string) as string)))[0] ?? null,
  metadata: { queue: (id, options, priority) => trace('queue', { id: guid(id), options: { ...options, ForceSave: options!.ForceSave ?? false }, priority: priority === 0 ? 'High' : priority })! },
  localization: { serverCulture: 'en-US', text: () => sample.serverName ?? 'Collections' },
  host: { getAggregateFolder: async () => root, withCachedChildren: async (_root, operation) => operation(testDouble<NonNullable<Parameters<typeof operation>[0]>>({
    firstContainingPath: async (directory: string) => firstContaining(children, directory)
  })), invalidateChildren: () => trace('root-invalidate') },
  libraryConfiguration: { admitOperation: () => ({ addVirtualFolder: async (name, type, options, refresh) => {
    trace('library-add', { name, type, options: { PathInfos: options.PathInfos, EnableRealtimeMonitor: options.EnableRealtimeMonitor,
      SaveLocalMetadata: options.SaveLocalMetadata }, refresh });
    if (sample.resolveCreatedFolder !== false) children = [parent];
  }, release() {} }) }, monitor: { reportFileSystemChangeBeginning: (filename: string) => trace('begin', filename),
    reportFileSystemChangeComplete: (filename, refresh) => trace('complete', { path: filename, refresh }) } });
  service.on('CollectionCreated', ({ Collection }) => capturedTrace('created-event', project(Collection)));
  service.on('ItemsAddedToCollection', ({ Items }) => capturedTrace('added-event', captureTestEvent(Items)));
  service.on('ItemsRemovedFromCollection', ({ Items }) => capturedTrace('removed-event', captureTestEvent(Items)));
  let failed = false, foundFolder: boolean | null = null, operationError;
  try {
    const ids = (sample.ids ?? []).map(Id), collectionId = Id(sample.collectionId ?? 100);
    if (sample.operation === 'create') await service.create({ Name: sample.name === undefined ? 'Collection' : sample.name,
      IsLocked: sample.isLocked === true, ProviderIds: sample.providerIds === undefined ? {} : sample.providerIds, ItemIdList: ids, ParentId: Id(999), UserIds: [Id(998)] });
    else if (sample.operation === 'add') await service.add(collectionId, ids);
    else if (sample.operation === 'remove') await service.remove(collectionId, ids);
    else foundFolder = await service.getCollectionsFolder(sample.createIfNeeded === true) !== null;
  } catch (error) { failed = true; operationError = error; }
  await Promise.all(pending); await service.close();
  const directories = (await fs.readdir(program, { recursive: true, withFileTypes: true })).filter(entry => entry.isDirectory())
    .map(entry => path.relative(program, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/')).sort();
  return { result: { key: sample.key, failed, foundFolder, calls,
    collection: collection?.LinkedChildren != null ? await project(collection) : null, directories }, service, collection, program, data, operationError };
}

test('collection manager fixture binds actual source and loaded assemblies', async () => {
  for (const [filename, expected] of Object.entries(provenance.fixtureSha256)) {
    assert.equal(createHash('sha256').update(await fs.readFile(path.join(fixture, filename))).digest('hex'), expected, filename);
  }
  assert.equal(native.inputSha256, provenance.fixtureSha256['input.json']);
  assert.equal(native.actualCollectionManager, true);
  assert.equal(native.actualBoxSet, true);
  assert.equal(native.realDirectories, true);
  assert.equal(native.results.length, input.length);
  assert.ok(native.assemblies.every(assembly => /^[a-f0-9]{64}$/u.test(assembly.sha256)));
  assert.deepEqual(native.assemblies, provenance.actualAssemblyBinding);
  assert.ok(provenance.sourceFiles.every(source => source.designatedSourceMatchesOracleBuildCopy && /^[a-f0-9]{64}$/u.test(source.sha256)));
  assert.equal(createHash('sha256').update(await fs.readFile(new URL('../Directory.Build.props', import.meta.url))).digest('hex'), provenance.sharedBuildPropsSha256);
  assert.equal(provenance.build.status, 0); assert.equal(provenance.process.status, 0);
  for (const sample of native.results) for (const query of sample.pathQueries ?? []) {
    assert.equal(query.IncludeOwnedItems, false); assert.equal(query.IncludeAlternateVersions, false); assert.equal(query.Limit, 1);
    assert.deepEqual(query.order, [{ name: 'DateCreated', direction: 'Descending' }]);
  }
});

for (const sample of input) test(`CollectionManager differential: ${sample.key}`, pg, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'collection-manager-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert.ok(path.basename(directory).startsWith('collection-manager-'));
    return fs.rm(directory, { recursive: true, force: true }); });
  const expected = requireFixture(native.results.find(result => result.key === sample.key), sample.key);
  const { result, program, collection, operationError } = await runSample(t, sample, directory);
  const expectedProgram = expected!.collection?.path.slice(0, expected!.collection.path.indexOf('\\program') + '\\program'.length)
    ?? native.results.find(result => result.key === 'create-empty')!.collection!.path.replace('create-empty', sample.key).split('\\data')[0];
  const { exception: _exception, timestamps: _timestamps, pathQueries: _pathQueries, ...contract }:
    typeof expected & { exception?: unknown; timestamps?: unknown; pathQueries?: unknown } = expected;
  contract.directories = contract.directories.map((value) => value.replaceAll('\\', '/'));
  assert.deepEqual(normalize(result, program, collection?.Id ?? Id(100)), normalize(contract, expectedProgram, Id(100)),
    operationError ? 'Candidate operation failed: ' + inspect(operationError, { depth: 8 }) : undefined);
});

test('managed collections support a declared external data root', pg, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'collection-external-data-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert.ok(path.basename(directory).startsWith('collection-external-data-'));
    return fs.rm(directory, { recursive: true, force: true }); });
  const sample = { key: 'external-data', operation: 'create', name: 'External', existingFolder: false, items: [] };
  const { result, collection, data } = await runSample(t, sample, directory, { dataPath: path.join(directory, 'external-data') });
  assert.equal(result.failed, false);
  assert.equal(collection!.Path, path.join(data, 'collections', 'External [boxset]'));
  assert.equal((await fs.stat(collection!.Path)).isDirectory(), true);
});

test('managed collection creation rejects junction traversal', pg, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'collection-junction-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert.ok(path.basename(directory).startsWith('collection-junction-'));
    return fs.rm(directory, { recursive: true, force: true }); });
  const program = path.join(directory, 'program'), external = path.join(directory, 'external');
  await fs.mkdir(path.join(program, 'data'), { recursive: true }); await fs.mkdir(external);
  await fs.symlink(external, path.join(program, 'data', 'collections'), process.platform === 'win32' ? 'junction' : 'dir');
  const { result } = await runSample(t, { key: 'junction', operation: 'create', name: 'Escape', items: [] }, directory);
  assert.equal(result.failed, true);
  assert.deepEqual(result.calls, []);
  assert.deepEqual(await fs.readdir(external), []);
});

test('collection folder lookup borrows the host-selected exact cached folder', pg, async t => {
  const program = path.join(os.tmpdir(), 'collection-page-instance'), data = path.join(program, 'data');
  const itemAt = (index: number, nativeType: string, filename: string) =>
    Object.assign(newNativeItemEntity('MediaBrowser.Controller.Entities.' + nativeType), { Id: Id(index), Path: filename });
  const descendants = Array.from({ length: 129 }, (_, index) => itemAt(index + 1000, 'Movies.Movie', data));
  descendants.push(itemAt(2000, 'Folder', path.join(data, 'collections', 'child')));
  const ancestor = itemAt(2001, 'Folder', data);
  descendants.push(ancestor, itemAt(2002, 'Folder', path.join(data, 'collections')));
  const requests: string[] = [], runtime = await boundary(t);
  const host: CollectionServiceOptions['host'] = {
    getAggregateFolder: async () => itemAt(1, 'AggregateFolder', program),
    async withCachedChildren(_parent, operation) {
      return operation({
        firstContainingPath: async (directory) => {
          requests.push(directory);
          return firstContaining(descendants, directory);
        },
      });
    },
    invalidateChildren() {},
  };
  const service = new CollectionService({
    fileSystem: testFileSystem, store: runtime.store, linkedChildren: runtime.linkedChildren,
    library: testDouble<CollectionServiceOptions['library']>({}),
    itemCreation: testDouble<CollectionServiceOptions['itemCreation']>({
      ...runtime.itemCreation,
      getItemById: async id => descendants.find(item => guid(item.Id) === guid(id)) ?? null,
    }),
    loadContext: runtime.loadContext,
    updates: testDouble<CollectionServiceOptions['updates']>({}), metadata: testDouble<CollectionServiceOptions['metadata']>({}),
    libraryConfiguration: { admitOperation() { throw new Error('Read-only lookup must not acquire configuration admission.'); } },
    programDataPath: program, dataPath: data, host,
  });
  assert.equal(await service.getCollectionsFolder(false), ancestor);
  assert.deepEqual(requests, [path.join(data, 'collections')]);
  await service.close(); await assert.rejects(service.getCollectionsFolder(false), { status: 503 });
});

async function controlledOwners(t: import('node:test').TestContext, { gateLookup = false, gatedLibrary, gateScan = false, failLibrary = false }: { gateLookup?: boolean; gatedLibrary?: string; gateScan?: boolean; failLibrary?: boolean } = {}) {
  const program = await fs.mkdtemp(path.join(os.tmpdir(), 'collection-lifecycle-'));
  const data = path.join(program, 'data'), views = path.join(program, 'root', 'default'), collections = path.join(data, 'collections');
  await fs.mkdir(views, { recursive: true }); await fs.mkdir(data);
  const lookupEntered = Promise.withResolvers<void>(), lookupResume = Promise.withResolvers<void>(),
    saveEntered = Promise.withResolvers<void>(), saveResume = Promise.withResolvers<void>(),
    scanEntered = Promise.withResolvers<void>(), scanResume = Promise.withResolvers<void>();
  const root = newNativeItemEntity('MediaBrowser.Controller.Entities.AggregateFolder');
  root.Id = Id(1);
  const parent = newNativeItemEntity('MediaBrowser.Controller.Entities.Folder');
  Object.assign(parent, { Id: Id(2), Path: collections, ParentId: root.Id });
  const calls: string[] = [], items = new Map<string | null, NativeItemEntity>([[guid(root.Id), root], [guid(parent.Id), parent]]);
  let children: NativeItemEntity[] = [], firstLookup = true, collectionLibrarySaved = false;
  const host = {
    getAggregateFolder: async () => {
      calls.push('lookup');
      if (firstLookup && gateLookup) { firstLookup = false; lookupEntered.resolve(); await lookupResume.promise; }
      return root;
    },
    getUserRootFolder: async () => root,
    async withCachedChildren<Result>(_root: Pick<NativeItemEntity, 'Id'>, operation: (children: {
      firstByPath(directory: string): Promise<NativeItemEntity | null>;
      firstContainingPath(directory: string): Promise<NativeItemEntity | null>;
    }) => Result | PromiseLike<Result>): Promise<Result> {
      return operation({
        firstByPath: async directory => children.find(item => item.Path === directory) ?? null,
        firstContainingPath: async directory => firstContaining(children, directory),
      });
    },
    invalidateChildren: () => calls.push('invalidate')
  };
  const configuration = new LibraryConfigurationService({fileSystem: testFileSystem,  programDataPath: program, host: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LibraryConfigurationService>[0]>["host"]>>(host),
    optionsStore: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LibraryConfigurationService>[0]>["optionsStore"]>>({ reversePath: (value) => value, save: async (directory, options) => {
      calls.push(`save:${path.basename(directory)}`);
      if (path.basename(directory) === gatedLibrary) { saveEntered.resolve(); await saveResume.promise; }
      if (path.basename(directory) === 'Collections' && failLibrary) throw new Error('Controlled library save failure.');
      collectionLibrarySaved ||= options.PathInfos?.some(info => info!.Path === collections) === true;
    } }),
    mediaAssets: testDouble<import('../../src/metadata/image-assets.js').MetadataImageAssets>({ stat: async identity => ({ kind: (await fs.stat(identity)).isDirectory() ? 'directory' as const : 'file' as const }) }),
    lifecycle: { isScanRunning: false, validateTopLibraryFolders: async () => {
      calls.push('validate'); if (collectionLibrarySaved) children = [parent];
    } },
    monitor: { stop: async () => calls.push('stop'), start: async () => calls.push('start') }, sleep: async () => {},
    queueLibraryScan: async () => { calls.push('scan'); scanEntered.resolve(); if (gateScan) await scanResume.promise; }
  });
  const runtime = await boundary(t, items);
  const service = new CollectionService(testDouble<NonNullable<ConstructorParameters<typeof CollectionService>[0]>>({fileSystem: testFileSystem,  store: runtime.store, linkedChildren: runtime.linkedChildren, library: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof CollectionService>[0]>["library"]>>({}), programDataPath: program, dataPath: data, host: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof CollectionService>[0]>["host"]>>(host),
    libraryConfiguration: configuration, updates: testDouble<import('../../src/metadata/update-host.js').MetadataUpdateHost>({}), loadContext: runtime.loadContext, metadata: { queue: async () => calls.push('queue') },
    itemCreation: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof CollectionService>[0]>['itemCreation']>>({ ...runtime.itemCreation, getItemById: async id => items.get(guid(id)) ?? null,
      createItems: async ([item]) => { calls.push('create'); items.set(guid(item.Id), item); await runtime.seed(item); return [item]; } }) }));
  t.after(async () => {
    lookupResume.resolve(); saveResume.resolve(); scanResume.resolve();
    await Promise.allSettled([service.close(), configuration.close()]);
    assert.equal(path.dirname(path.resolve(program)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(program).startsWith('collection-lifecycle-'));
    await fs.rm(program, { recursive: true, force: true });
  });
  return { service, configuration, calls, program, views, parent, lookupEntered, lookupResume,
    saveEntered, saveResume, scanEntered, scanResume };
}

test('collection and configuration closure reject late requests while admitted queued work and background scans drain', { ...pg, timeout: 30000 }, async t => {
  const owners = await controlledOwners(t, { gateLookup: true, gatedLibrary: 'Earlier', gateScan: true });
  const { service, configuration, calls, views, parent, lookupEntered, lookupResume, saveEntered, saveResume, scanEntered, scanResume } = owners;
  const earlier = configuration.addVirtualFolder('Earlier', 'boxsets', { PathInfos: [] });
  await saveEntered.promise;
  const created = service.create({ Name: 'Admitted' }), ensured = service.getCollectionsFolder(true);
  await lookupEntered.promise;
  const collectionClosing = service.close();
  const configurationClosed = [false, false];
  const observedClose = Promise.all([configuration.close(), configuration.close()]
    .map((operation, index) => operation.then(() => { configurationClosed[index] = true; })));
  assert.throws(() => configuration.admitOperation(), { status: 503 });
  await assert.rejects(configuration.addVirtualFolder('Late', 'boxsets', { PathInfos: [] }), { status: 503 });
  await assert.rejects(configuration.getVirtualFolders(), { status: 503 });
  await assert.rejects(configuration.addMediaPath('Earlier', { Path: views }), { status: 503 });
  await assert.rejects(configuration.updateMediaPath('Earlier', {}), { status: 503 });
  await assert.rejects(configuration.removeMediaPath('Earlier', views), { status: 503 });
  await assert.rejects(configuration.removeVirtualFolder('Earlier'), { status: 503 });
  await assert.rejects(service.create({ Name: 'Late' }), { status: 503 });
  await assert.rejects(service.getCollectionsFolder(true), { status: 503 });
  await assert.rejects(service.getCollectionsFolder(false), { status: 503 });
  await assert.rejects(service.add(Id(100), []), { status: 503 });
  await assert.rejects(service.remove(Id(100), []), { status: 503 });
  saveResume.resolve(); await earlier;
  assert.deepEqual(configurationClosed, [false, false]);
  lookupResume.resolve();
  const collection = await created;
  assert.equal(collection.Name, 'Admitted'); assert.equal(await ensured, parent);
  await scanEntered.promise; await collectionClosing;
  assert.deepEqual(configurationClosed, [false, false], 'Every configuration close must also wait for the admitted background scan.');
  scanResume.resolve(); await observedClose;
  assert.deepEqual(configurationClosed, [true, true]);
  assert.deepEqual(calls.filter(call => call.startsWith('save:')), ['save:Earlier', 'save:Collections']);
  assert.equal(calls.filter(call => call === 'create').length, 1);
  assert.deepEqual((await fs.readdir(views)).sort(), ['Collections', 'Earlier']);
});

test('an admitted collections folder request can create its dependency after both owners close', { ...pg, timeout: 30000 }, async t => {
  const { service, configuration, parent, calls, lookupEntered, lookupResume } = await controlledOwners(t, { gateLookup: true });
  const ensured = service.getCollectionsFolder(true);
  await lookupEntered.promise;
  const closing = Promise.all([service.close(), configuration.close()]);
  lookupResume.resolve();
  assert.equal(await ensured, parent); await closing;
  assert.deepEqual(calls.filter(call => call.startsWith('save:')), ['save:Collections']);
  assert.equal(calls.includes('create'), false);
});

test('collection creation releases configuration admission after an early failure', { ...pg, timeout: 30000 }, async t => {
  const { service, configuration, calls, views } = await controlledOwners(t);
  const failed = assert.rejects(service.create({ Name: null }), { status: 500 });
  const closing = Promise.all([service.close(), configuration.close()]);
  await failed; await closing;
  assert.deepEqual(calls, []); assert.deepEqual(await fs.readdir(views), []);
});

test('collection creation releases configuration admission after a gated dependency failure', { ...pg, timeout: 30000 }, async t => {
  const { service, configuration, calls, saveEntered, saveResume } = await controlledOwners(t, { gatedLibrary: 'Collections', failLibrary: true });
  const failed = assert.rejects(service.create({ Name: 'Failed' }), /Controlled library save failure/u);
  await saveEntered.promise;
  const closing = Promise.all([service.close(), configuration.close()]);
  await assert.rejects(configuration.getVirtualFolders(), { status: 503 });
  saveResume.resolve(); await failed; await closing;
  assert.equal(calls.includes('validate'), true); assert.equal(calls.includes('create'), false);
});

test('released configuration admission rejects further writes and close waits for its queued write', { ...pg, timeout: 30000 }, async t => {
  const { configuration, views, saveEntered, saveResume } = await controlledOwners(t, { gatedLibrary: 'Admitted' });
  const admission = configuration.admitOperation();
  assert.equal(Object.isFrozen(admission), true);
  const pending = admission.addVirtualFolder('Admitted', 'boxsets', { PathInfos: [] });
  await saveEntered.promise;
  admission.release(); admission.release();
  let closed = false;
  const closing = configuration.close().then(() => { closed = true; });
  await assert.rejects(admission.addVirtualFolder('Released', 'boxsets', { PathInfos: [] }), { status: 503 });
  await assert.rejects(Reflect.apply(configuration.addVirtualFolder, configuration, ['Late', 'boxsets', { PathInfos: [] }, false, admission]), { status: 503 });
  assert.equal(closed, false);
  saveResume.resolve(); await pending; await closing;
  assert.deepEqual(await fs.readdir(views), ['Admitted']);
});
