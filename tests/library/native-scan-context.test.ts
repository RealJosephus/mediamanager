import { testDouble } from '../helpers/test-double.ts';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { CollectionState } from '../../src/library/collection-membership.js';
import type { ResolverBatchContext } from '../../src/library/directory-resolver-contracts.js';
import type { ScanItem } from '../../src/library/scan-context.js';
import { testFileSystem } from '../storage/plugin-files.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { tableDefinition } from '../../src/database/model.js';
import { LibraryService, DirectoryItemResolverPipeline } from '../../src/library/index.js';
import { idKey } from '../../src/library/records.js';
import { collectionFoldersForItem, parentChainForItem, userRootFolders } from '../../src/library/collection-membership.js';
import { buildScanCollectionContext, configuredItemType, inheritedItemType } from '../../src/library/scan-context.js';
import { createVideoFileResolver } from '../../src/library/video-file-resolver.js';
import { IdentityAccessMap, StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { knownAncestorIgnoreRule } from './ignore-namespace-fixture.ts';
import { createResolvedItemLifecycleFixture } from './resolved-item-lifecycle-fixture.ts';
import { createFolderValidationScanFixture } from '../helpers/folder-validation-scan-fixture.ts';
import { assertValidationOutputChild, validationOutputRoot } from '../../tools/validation/paths.ts';
import { assertProjectedEqual } from '../comparison-observations.ts';

const compare = (actual: unknown, expected: unknown) => assert.deepEqual(actual, expected);
const hash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
type RecordedInput = { name: string; item: InputItem; parents: InputItem[]; collections: InputItem[];
  contentTypes?: ({ Name: string; Value: string | null } | null)[] | null; expectException?: string };
type InputItem = { id: string; type: string; Path: string; ParentId?: string; OwnerId?: string; country?: string;
  CollectionType?: string | number | null; PhysicalLocationsList?: (string | null)[] | null };
type Recording = typeof import('./fixtures/native-scan-context/native.json') | typeof import('./fixtures/native-scan-context-edges/native.json');
type ControlledItem = Omit<ScanItem, 'PhysicalFolderIds'> & { Id: string; Type: string; NativeType: string;
  country?: string; SortName?: string | null; PhysicalFolderIds?: readonly string[] | null };

function hostAncestorControl(sample: RecordedInput): RecordedInput {
  if (process.platform === 'win32' || !['override-ancestor', 'override-ancestor-order'].includes(sample.name)) return sample;
  // ContainsSubPath uses the host separator. Relocate only the ancestor precedence controls.
  const relocate = (value: string) => value.startsWith('Z:\\') ? '/native-scan-context/' + value.slice(3).replaceAll('\\', '/') : value;
  const entity = (value: InputItem): InputItem => ({ ...value, Path: relocate(value.Path),
    ...(value.PhysicalLocationsList ? { PhysicalLocationsList: value.PhysicalLocationsList.map(p => p === null ? p : relocate(p)) } : {}) });
  const overrides = sample.contentTypes;
  return { ...sample, item: entity(sample.item), parents: sample.parents.map(entity), collections: sample.collections.map(entity),
    ...(overrides ? { contentTypes: overrides.map(value => value && ({ ...value, Name: relocate(value.Name) })) } : {}) };
}
const fixtures: Array<{ input: RecordedInput[]; native: Recording }> = [];
for (const [name, count, flag] of [['native-scan-context', 28, 'actualFrozenNativeScanContext'], ['native-scan-context-edges', 43, 'actualFrozenNativeScanContextEdges']] as const) {
  const root = new URL('./fixtures/' + name + '/', import.meta.url);
  const [input, native, provenance] = (await Promise.all(['input.json', 'native.json', 'provenance.json'].map(async file => JSON.parse(await readFile(new URL(file, root), 'utf8')))) as [typeof import('./fixtures/native-scan-context/input.json') | typeof import('./fixtures/native-scan-context-edges/input.json'), typeof import('./fixtures/native-scan-context/native.json') | typeof import('./fixtures/native-scan-context-edges/native.json'), typeof import('./fixtures/native-scan-context/provenance.json') | typeof import('./fixtures/native-scan-context-edges/provenance.json')]);
  fixtures.push({ input: input.map(hostAncestorControl), native });
  test(name + ' seals actual manager getter calls and live options/order controls', async () => {
    for (const file of Object.values(provenance.files)) assert.equal(hash(await readFile(new URL('../../' + file.path, import.meta.url))), file.sha256, file.path);
    assert.equal(native.inputSha256, provenance.files.input.sha256); assert.equal(native.sourceFilesSha256, provenance.sourceFilesSha256);
    assert.equal((native as Record<string, unknown>)[flag], true); assert.equal(native.candidateVerified, false); assert.equal(provenance.candidateVerified, false);
    assert.equal(input.length, count); assert.equal(native.results.length, count);
    assert.equal(provenance.runtime.jellyfinDll.sha256, '29c34541350089dc0522c4309ecd617e78fd402774681f32491d089803939c03');
    compare(native.results.map((value) => value.name), input.map((value) => value.name));
    compare(native.results.map((value) => value.exception != null), input.map((value) => Boolean('expectException' in value && value.expectException)));
  });
}
const userRootId = '97910000-0000-0000-0000-000000000099';
const blank = Object.fromEntries(tableDefinition('BaseItems').columns.filter(column => !column.generated).map(column => [column.name,
  column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : column.clrType === 'long' ? 0n : 0] as const));
const nativeType = (type: string) => type === 'Movie' ? 'MediaBrowser.Controller.Entities.Movies.Movie'
  : type === 'PlaylistsFolder' ? 'Emby.Server.Implementations.Playlists.PlaylistsFolder' : 'MediaBrowser.Controller.Entities.' + type;
function controlledState(sample: RecordedInput) {
  const entity = (definition: InputItem): ControlledItem & { Path: string } => ({ ...definition, Id: definition.id,
    Type: definition.type, NativeType: nativeType(definition.type), IsFolder: definition.type !== 'Movie' });
  const item = entity(sample.item), parents = sample.parents.map(entity), collections = sample.collections.map(entity);
  if (!Object.hasOwn(sample.item, 'ParentId')) item.ParentId = parents[0]?.Id ?? null;
  parents.forEach((parent, index) => { parent.ParentId = parents[index + 1]?.Id ?? null; });
  const userRoot = { Id: userRootId, Type: 'UserRootFolder', NativeType: nativeType('UserRootFolder'), IsFolder: true };
  collections.forEach((collection, index) => { collection.ParentId = userRoot.Id; collection.SortName = String(index).padStart(3, '0'); });
  const items: ControlledItem[] = [item, ...parents, ...collections, userRoot];
  const options = Object.fromEntries([...collections, item].filter(value => value.Type === 'CollectionFolder')
    .map((value) => [idKey(value.Id), { MetadataCountryCode: value.country ?? 'CONTROL' }] as const));
  return { item, items, options, state: { items, byId: new Map(items.map(value => [idKey(value.Id), value] as const)) } };
}
function projection(item: ScanItem & { Id: string }, state: CollectionState<ControlledItem>, options: ReturnType<typeof controlledState>['options'], sample: RecordedInput) {
  const selected = collectionFoldersForItem(item, state);
  const context = buildScanCollectionContext({ root: item, collectionFolders: selected, libraryOptions: options, state,
    configuration: { ContentTypes: sample.contentTypes === undefined ? [] : sample.contentTypes } });
  return { collectionIds: selected.map(value => value.Id.toLowerCase()), country: context.libraryOptions.MetadataCountryCode ?? null,
    configured: configuredItemType(item, context.contentTypeOverrides), inherited: inheritedItemType(item, parentChainForItem(item, state), userRootFolders(state), context.contentTypeOverrides),
    contentType: context.collectionType };
}
async function capture(action: () => ReturnType<typeof projection>) {
  try { return { exception: null, parameterName: null, result: await action() }; }
  catch (error) {
    const parameterName = failureProperty(error, 'parameterName');
    return { exception: { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'),
      code: failureProperty(error, 'code'), status: failureProperty(error, 'status'), nativeException: failureProperty(error, 'nativeException'),
      parameterName, stack: failureProperty(error, 'stack') }, parameterName: parameterName ?? null, result: null };
  }
}
const expectedProjection = (value: { exception: unknown; result: unknown }) => ({ failed: value.exception != null, result: value.result });
test('context comparison detects changed user-root order, options selection and override value', () => {
  const expected = fixtures[0].native.results.find((value) => value.name === 'first-high-id-movies');
  assert.ok(expected?.result);
  type Result = NonNullable<typeof expected.result>;
  const changes: Array<(r: Result) => void> = [r => r.collectionIds.reverse(), r => { r.country = 'BB'; }, r => { r.contentType = null; }];
  for (const change of changes) {
    const actual = structuredClone(expected);
    assert.ok(actual.result);
    change(actual.result);
    assert.throws(() => compare(expectedProjection(actual), expectedProjection(expected)), assert.AssertionError);
  }
});
for (const fixture of fixtures) for (const sample of fixture.input) {
  const expected = fixture.native.results.find((value) => value.name === sample.name);
  test('live native manager context projection ' + sample.name, async t => {
    const current = controlledState(sample);
    assert.ok(expected);
    assertProjectedEqual(t, sample.name, await capture(() => projection(current.item, current.state, current.options, sample)), expected, expectedProjection);
  });
}
function createScanJournal(name: string) {
  const directory = validationOutputRoot(); mkdirSync(directory, { recursive: true });
  const filename = path.join(directory, 'native-scan-context-' + randomUUID() + '.jsonl');
  assertValidationOutputChild(filename);
  writeFileSync(filename, JSON.stringify({ name, scope: 'Actual operation entry and settlement; no forced release, timeout replacement or changed functional expectation.' }) + '\n', { flag: 'wx' });
  let sequence = 0;
  const pending = new Map();
  const record = <Value extends object>(value: Value) => appendFileSync(filename, JSON.stringify({ ...value, time: new Date().toISOString() }) + '\n');
  const observe = (owner: object | undefined, method: string, label: string) => {
    if (!owner) return;
    const original: unknown = Reflect.get(owner, method);
    if (typeof original !== 'function') return;
    Reflect.set(owner, method, function (this: unknown, ...args: unknown[]) {
      const id = ++sequence, entry = { id, label, stack: new Error('Actual operation acquisition').stack,
        ...(label === 'database.query' ? { sql: typeof args[0] === 'string' ? args[0] : failureProperty(args[0], 'text') } : {}) };
      pending.set(id, entry); record({ phase: 'start', ...entry });
      const settled = (phase: string, error?: unknown) => {
        pending.delete(id); record({ id, label, phase, pending: [...pending.keys()],
          ...(error ? { error: { name: failureProperty(error, 'name'), code: failureProperty(error, 'code'), message: failureProperty(error, 'message') } } : {}) });
      };
      try {
        const value: unknown = Reflect.apply(original, this, args);
        const then = failureProperty(value, 'then');
        if (typeof then !== 'function') { settled('settled'); return value; }
        return Reflect.apply(then, value, [(result: unknown) => { settled('settled'); return result; },
          (error: unknown) => { settled('failed', error); throw error; }]);
      } catch (error) { settled('failed', error); throw error; }
    });
  };
  return { observe, record };
}
async function databaseFor(t: import('node:test').TestContext, dialect: string, journal?: ReturnType<typeof createScanJournal>) {
  const schema = 'native_scan_context_' + randomUUID().replaceAll('-', '').slice(0, 16);
  const database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
  const store = new DomainStore<PostgresDatabase>(database);
  journal?.observe(database.client, 'query', 'database.query');
  journal?.observe(store, 'close', 'store.close');
  t.after(async () => { if (dialect === 'postgres') { await database.client.query(`DROP SCHEMA "${schema}" CASCADE`); await database.client.query(`DROP SCHEMA "${schema}__mm" CASCADE`); } await store.close(); });
  return { database, store };
}
function rowFor(item: ControlledItem) {
  return { ...blank, Id: item.Id, Type: item.NativeType, Name: item.Type, SortName: item.SortName ?? 'item', Path: item.Path ?? null,
    IsFolder: item.IsFolder, ParentId: null, OwnerId: null,
    Data: item.Type === 'PlaylistsFolder' ? null : JSON.stringify({ CollectionType: item.CollectionType ?? null,
      PhysicalLocationsList: item.PhysicalLocationsList === undefined ? [] : item.PhysicalLocationsList,
      PhysicalFolderIds: item.PhysicalFolderIds ?? [] }) };
}
async function seed(database: PostgresDatabase, current: ReturnType<typeof controlledState>) {
  const unique = new Map(current.items.map((item) => [idKey(item.Id), item] as const));
  for (const item of unique.values()) await database.insert('BaseItems', rowFor(item));
  for (const item of unique.values()) await database.update('BaseItems', { Id: item.Id }, {
    ParentId: item.ParentId && idKey(item.ParentId) !== '00000000000000000000000000000000' ? item.ParentId : null,
    OwnerId: item.OwnerId ?? null });
}
for (const dialect of ['postgres']) for (const fixture of fixtures) for (const sample of fixture.input) {
  test(dialect + ': hydrated native collection/options/type context ' + sample.name,
    { skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
      const { database, store } = await databaseFor(t, dialect), current = controlledState(sample);
      await seed(database, current);
      const library = new LibraryService({ fileSystem: testFileSystem, store, serverId: 'native-scan-context', libraryOptions: current.options }); t.after(() => library.close());
      const before = await database.rows('BaseItems'), state = await store.run(db => library.load(db, null, {
        includeUserData: false,
        baseRows: before,
      }));
      const item = state.byId.get(idKey(current.item.Id)), expected = fixture.native.results.find(value => value.name === sample.name);
      assert.ok(item); assert.ok(expected);
      assertProjectedEqual(t, sample.name, await capture(() => projection(item, state, current.options, sample)), expected, expectedProjection);
      compare(await database.rows('BaseItems'), before);
    });
}
for (const dialect of ['postgres']) for (const name of ['first-high-id-movies', 'first-low-id-music', 'first-missing-type', 'physical-location-case', 'override-invalid-first', 'override-numeric-value']) {
  test(dialect + ': Folder validation receives frozen native ordered context ' + name,
    { skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
      const fixture = fixtures[0], sample = fixture.input.find((value) => value.name === name), native = fixture.native.results.find((value) => value.name === name);
      assert.ok(sample); assert.ok(native?.result);
      const journal = createScanJournal(name);
      const { database, store } = await databaseFor(t, dialect, journal), current = controlledState(sample); await seed(database, current);
      const registry = new StorageRegistry(); registry.registerType('memory', options => new MemoryStorageAdapter(options!));
      const adapter = await registry.createInstance('library', 'memory', {}), vfs = new VirtualFileSystem(registry);
      vfs.mount({ path: '/library', instanceId: 'library', capabilities: {} }); await adapter.write!('/Film.mkv', Buffer.from('native context control'));
      const identityMap = new IdentityAccessMap(); identityMap.addPrefix({ identityRoot: current.item.Path, accessRoot: '/library', style: 'windows', returnAccess: 'Isolated native context scan control' });
      const configuration = { ContentTypes: sample.contentTypes ?? [] }, library = new LibraryService(testDouble<NonNullable<ConstructorParameters<typeof LibraryService>[0]>>({ fileSystem: testFileSystem, store, serverId: 'native-scan-context-scanner', libraryOptions: current.options, configuration }));
      const seen: Array<{ ids: string[]; country: unknown; type: unknown }> = [], observer = { id: 'ordered-context-observer', priority: 1, nativeTypes: { 'MediaBrowser.Controller.Entities.Folder': { isFolder: true } },
        resolveMultiple: ({ collectionContext }: ResolverBatchContext) => {
          assert.ok(collectionContext?.collectionFolderIds && collectionContext.libraryOptions);
          seen.push({ ids: collectionContext.collectionFolderIds.map(id => { assert.ok(id); return id.toLowerCase(); }),
            country: collectionContext.libraryOptions.MetadataCountryCode ?? null, type: collectionContext.collectionType }); return null; } };
      const programDataPath = 'C:\\ProgramData\\MediaManager', resolverPipeline = new DirectoryItemResolverPipeline(testDouble<NonNullable<ConstructorParameters<typeof DirectoryItemResolverPipeline>[0]>>({ programDataPath, configuration, resolvers: [observer, createVideoFileResolver()] }));
      const lifecycleFixture = await createResolvedItemLifecycleFixture({ store, library, vfs, identityMap, configuration });
      journal.observe(library, 'load', 'library.load'); journal.observe(library, 'close', 'library.close');
      journal.observe(lifecycleFixture, 'close', 'lifecycle.close');
      journal.observe(lifecycleFixture.linkedChildren, 'close', 'linkedChildren.close');
      journal.observe(lifecycleFixture.linkedChildren.resourceGraph, 'close', 'resourceGraph.close');
      const errors: unknown[] = [];
      t.after(() => t.diagnostic(inspect({ name, errors }, { depth: null })));
      const validationFixture = createFolderValidationScanFixture(testDouble<NonNullable<Parameters<typeof createFolderValidationScanFixture>[0]>>({ store, library, vfs, identityMap,
        ignoreRule: await knownAncestorIgnoreRule({ registry, vfs, identityMap, identityRoots: [current.item.Path] }),
        programDataPath, configuration, resolverPipeline, lifecycleFixture, onError: (error: unknown) => errors.push(error) }));
      journal.observe(validationFixture.validation, 'validateChildren', 'validation.validateChildren');
      journal.observe(validationFixture.itemCreation, 'withItem', 'itemCreation.withItem');
      journal.observe(validationFixture, 'close', 'validation.close');
      t.after(async () => { await validationFixture.close(); await lifecycleFixture.close(); await library.close(); await registry.close(); });
      const receipt = await validationFixture.itemCreation.withItem(current.item.Id, (parent) =>
        validationFixture.validation.validateChildren(parent, { refreshChildMetadata: false }));
      assert.ok(seen.length > 0); for (const value of seen) compare(value, { ids: native.result.collectionIds, country: native.result.country, type: native.result.contentType });
      // The context remains the native observation; a null content type now
      // also admits ordinary movies through the actual mixed-library resolver.
      const createsMovie = native.result.contentType == null || native.result.contentType === 'movies';
      assert.equal(receipt.created.length, createsMovie ? 1 : 0);
      const rows = (await database.rows('BaseItems', { where: { ParentId: current.item.Id } }));
      assert.equal(rows.length, createsMovie ? 1 : 0);
      if (rows.length) assert.equal(rows[0].Type, 'MediaBrowser.Controller.Entities.Movies.Movie');
    });
}

for (const dialect of ['postgres']) for (const sample of fixtures[1].input.filter((value) => value.name.startsWith('deep-'))) {
  test(dialect + ': recursive Folder validation keeps actual intermediate parents ' + sample.name,
    { skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
      const native = fixtures[1].native.results.find((value) => value.name === sample.name);
      assert.ok(native?.result);
      const { database, store } = await databaseFor(t, dialect), current = controlledState(sample);
      const scanRoot = current.items.find(item => idKey(item.Id) === idKey(sample.parents[1].id));
      assert.ok(scanRoot?.Path);
      current.items = current.items.filter(item => ![sample.item.id, sample.parents[0].id].some(id => idKey(id) === idKey(item.Id)));
      await seed(database, current);
      const registry = new StorageRegistry(); registry.registerType('memory', options => new MemoryStorageAdapter(options!));
      const adapter = await registry.createInstance('library', 'memory', {}), vfs = new VirtualFileSystem(registry);
      vfs.mount({ path: '/library', instanceId: 'library', capabilities: {} });
      await adapter.mkdir!('/A'); await adapter.mkdir!('/A/B'); await adapter.write!('/A/B/Film.mkv', Buffer.from('deep native context control'));
      const identityMap = new IdentityAccessMap(); identityMap.addPrefix({ identityRoot: scanRoot.Path, accessRoot: '/library', style: 'windows', returnAccess: 'Isolated native deep context scan control' });
      const configuration = { ContentTypes: sample.contentTypes }, library = new LibraryService(testDouble<NonNullable<ConstructorParameters<typeof LibraryService>[0]>>({ fileSystem: testFileSystem, store, serverId: 'native-deep-scan-context', libraryOptions: current.options, configuration }));
      const seen: Array<{ path: unknown; type: unknown }> = [], observer = { id: 'deep-context-observer', priority: 1, nativeTypes: { 'MediaBrowser.Controller.Entities.Folder': { isFolder: true } },
        resolveMultiple: ({ parent, collectionContext, available }: ResolverBatchContext) => {
          assert.ok(parent && collectionContext);
          seen.push({ path: parent.Path, type: collectionContext.collectionType });
          const directories = available.filter((candidate) => candidate.entry.kind === 'directory');
          return directories.length ? { items: directories.map((candidate) => ({
            nativeType: 'MediaBrowser.Controller.Entities.Folder', primary: candidate, consumedPaths: [candidate], traversal: 'children',
            draft: { Name: candidate.entry.name, IsFolder: true, MediaType: 'Unknown', SourceType: 'Library' }
          })), extraFiles: available.filter((candidate) => candidate.entry.kind === 'file') } : null;
        } };
      const programDataPath = 'C:\\ProgramData\\MediaManager', resolverPipeline = new DirectoryItemResolverPipeline(testDouble<NonNullable<ConstructorParameters<typeof DirectoryItemResolverPipeline>[0]>>({ programDataPath, configuration, resolvers: [observer, createVideoFileResolver()] }));
      const lifecycleFixture = await createResolvedItemLifecycleFixture({ store, library, vfs, identityMap, configuration });
      const errors: unknown[] = [];
      t.after(() => t.diagnostic(inspect({ name: sample.name, errors }, { depth: null })));
      const validationFixture = createFolderValidationScanFixture(testDouble<NonNullable<Parameters<typeof createFolderValidationScanFixture>[0]>>({ store, library, vfs, identityMap,
        ignoreRule: await knownAncestorIgnoreRule({ registry, vfs, identityMap, identityRoots: [scanRoot.Path] }),
        programDataPath, configuration, resolverPipeline, lifecycleFixture, onError: (error: unknown) => errors.push(error) }));
      t.after(async () => { await validationFixture.close(); await lifecycleFixture.close(); await library.close(); await registry.close(); });
      await validationFixture.itemCreation.withItem(scanRoot.Id, (parent) =>
        validationFixture.validation.validateChildren(parent, { recursive: true, refreshChildMetadata: false }));
      compare(seen.filter(value => value.path === sample.item.Path), [{ path: sample.item.Path, type: native.result.contentType }]);
      const videos = await database.rows('BaseItems', { where: { Path: sample.item.Path + '\\Film.mkv' } });
      assert.equal(videos.length, native.result.contentType === 'movies' ? 1 : 0);
      if (videos.length) assert.equal(videos[0].Type, 'MediaBrowser.Controller.Entities.Movies.Movie');
    });
}
