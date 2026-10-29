import { requireFixture } from '../helpers/required-fixture.ts';
import { seedItemValues } from './item-value-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { NativeItemEntity } from '../../src/library/native-item-entity.js';
import { testFileSystem } from '../storage/plugin-files.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { nativeModel, quoteIdentifier, tableDefinition } from '../../src/database/model.js';
import { nativeInsertionOrderedTables, nativeRelationOrderDefinition } from '../../src/database/native-relation-order.js';
import { EMPTY_ID, idKey, nonemptyId } from '../../src/library/records.js';
import { applyNativeItemValues, newNativeItemEntity } from '../../src/library/native-item-entity.js';
import { persistMetadata } from '../../src/metadata/persistence.js';
import { parentChainForItem, collectionFoldersForItem } from '../../src/library/collection-membership.js';
import { LibraryService, DirectoryItemResolverPipeline } from '../../src/library/index.js';
import { IdentityAccessMap, StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { knownAncestorIgnoreRule } from './ignore-namespace-fixture.ts';
import { createResolvedItemLifecycleFixture } from './resolved-item-lifecycle-fixture.ts';
import { createFolderValidationScanFixture } from '../helpers/folder-validation-scan-fixture.ts';

import { itemListColumn, itemListFields } from '../../src/library/item-list-columns.js';

const root = new URL('./fixtures/item-null-precedence/', import.meta.url);
const [input, native, provenance] = await Promise.all(['input.json', 'native.json', 'provenance.json'].map(async name => JSON.parse(await readFile(new URL(name, root), 'utf8')))) as [typeof import('./fixtures/item-null-precedence/input.json'), typeof import('./fixtures/item-null-precedence/native.json'), typeof import('./fixtures/item-null-precedence/provenance.json')];
const hash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
const compare = (actual: unknown, expected: unknown) => assert.deepEqual(actual, expected);
const assertNullListFailure = (failure: {}) => { assert.ok(failure); assert.equal(failureProperty(failure, 'status'), 500); return true; };
const blank = Object.fromEntries(tableDefinition('BaseItems').columns.filter(column => !column.generated).map(column => [column.name,
  column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : column.clrType === 'long' ? 0n : 0] as const));
const names = new Map(native.results.map(value => [input.find(sample => sample.name === value.name)!.item.type, value.nativeType] as const));
const nativeType = (type: string) => names.get(type) ?? 'MediaBrowser.Controller.Entities.' + type;
const related = (definition: { [x: string]: unknown; id: unknown; type: unknown; }) => {
  const { id, type, ...values } = definition;
  return applyNativeItemValues(newNativeItemEntity(nativeType((type as string))), values, { Id: id, Name: type });
};
const ordinal = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
const rowFor = (definition: NativeItemEntity) => ({ ...blank, Id: definition.Id, Type: definition.NativeType, Name: definition.Name, SortName: definition.Name,
  Path: definition.Path ?? null, ParentId: nonemptyId(definition.ParentId) ? definition.ParentId : null,
  OwnerId: nonemptyId(definition.OwnerId) ? definition.OwnerId : null, IsFolder: definition.IsFolder,
  Tags: (definition.Tags ?? []).join('|'), Data: JSON.stringify({ PhysicalLocationsList: definition.PhysicalLocationsList ?? [], PhysicalFolderIds: definition.PhysicalFolderIds ?? [] }) });

test('native combined-null item save seals actual CreateItems, literal collection lookup and verified deterministic identities', async () => {
  for (const file of Object.values(provenance.files)) assert.equal(hash(await readFile(new URL('../../' + file.path, import.meta.url))), file.sha256, file.path);
  assert.equal(native.inputSha256, provenance.files.input.sha256); assert.equal(native.sourceFilesSha256, provenance.sourceFilesSha256);
  assert.equal(native.actualFrozenItemNullPrecedence, true); assert.equal(native.candidateVerified, false); assert.equal(provenance.candidateVerified, false);
  assert.equal(provenance.runtime.jellyfinDll.sha256, '29c34541350089dc0522c4309ecd617e78fd402774681f32491d089803939c03');
  assert.equal(input.length, 81); assert.equal(native.results.length, 81);
  assert.deepEqual(native.results.map(value => value.name), input.map(value => value.name));
  assert.equal(native.results.filter(value => value.exception != null).length, 80);
  compare(native.results.filter(value => value.exception == null).map(value => value.name), ['null-ProductionLocations']);
});
test('nullable list comparison rejects wrong inferred collections, lost values and failed NULL policy', () => {
  const expected = native.results.find(value => value.name === 'null-ProductionLocations');
  for (const mutate of [(value: { ancestors: unknown[] }) => value.ancestors.pop(), (value: { maps: unknown[] }) => value.maps.pop(), (value: { collectionIds: string[] }) => value.collectionIds.push(input[0].collections[1].id), (value: { storedDataIsNull: boolean }) => { value.storedDataIsNull = !value.storedDataIsNull; }]) {
    const changed = structuredClone(expected); mutate(changed!);
    assert.throws(() => compare(changed, expected), assert.AssertionError);
  }
});
let databaseOwner: { database: PostgresDatabase; store: DomainStore<PostgresDatabase>; reset: string };
async function databaseForCase() {
  if (!databaseOwner) {
    const schema = 'item_null_precedence_' + randomUUID().replaceAll('-', '').slice(0, 16);
    const database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
    const nativeTables = nativeModel.tables.map(table => `${quoteIdentifier(schema)}.${quoteIdentifier(table.name)}`);
    const orderTables = nativeInsertionOrderedTables.map(table =>
      `${quoteIdentifier(database.controlSchema)}.${quoteIdentifier(nativeRelationOrderDefinition(table).table)}`);
    databaseOwner = { database, store: new DomainStore<PostgresDatabase>(database),
      reset: `TRUNCATE TABLE ${[...nativeTables, ...orderTables].join(', ')} RESTART IDENTITY` };
  } else {
    // Every case seeds an empty catalog with fresh insertion positions. Keep
    // the verified table definitions and the file's connection owner in place.
    await databaseOwner.database.client.query(databaseOwner.reset);
  }
  return databaseOwner;
}
after(async () => {
  if (!databaseOwner) return;
  try { await databaseOwner.database.dropSchemasCreatedByThisOpen(); }
  finally { await databaseOwner.store.close(); }
});
function stateFor(sample: typeof scanSamples[number]) {
  const item = related(sample.item), parents = sample.parents.map(related), folders = sample.collections.map(related);
  if (!Object.hasOwn(sample.item, 'ParentId')) item.ParentId = parents[0]?.Id ?? EMPTY_ID;
  parents.forEach((parent, index) => { parent.ParentId = parents[index + 1]?.Id ?? EMPTY_ID; });
  const items = [item, ...parents, ...folders];
  return { item, parents, folders, state: { items, byId: new Map(items.map(item => [idKey(item.Id), item] as const)) } };
}
async function seedRelations(database: PostgresDatabase, sample: typeof scanSamples[number], { item, parents, folders }: ReturnType<typeof stateFor>) {
  const definitions = new Map([item, ...parents, ...folders].map(value => [idKey(value.Id), value] as const));
  for (const persisted of sample.persistedItems) await database.insert('BaseItems', definitions.has(idKey(persisted.id))
    ? { ...rowFor(requireFixture(definitions.get(idKey(persisted.id)), "get")), ParentId: null, OwnerId: null } : { ...blank, Id: persisted.id, Type: nativeType('Folder'), Name: 'Seed' });
  for (const persisted of sample.persistedItems) {
    const definition = definitions.get(idKey(persisted.id));
    if (definition) {
      const row = rowFor(definition);
      await database.update('BaseItems', { Id: persisted.id }, { ParentId: row.ParentId, OwnerId: row.OwnerId });
    }
  }
  await seedItemValues(database, sample.values);
  for (const ParentItemId of sample.ancestors) await database.insert('AncestorIds', { ItemId: sample.item.id, ParentItemId });
}
async function capture(database: PostgresDatabase, sample: { values: Array<{ id: unknown }>; item: { id: unknown } }) {
  const values = await database.rows('ItemValues'), seeded = new Set(sample.values.map((value) => idKey(value.id)));
  const valueId = (id: string) => { const value = values.find((value) => idKey(value.ItemValueId) === idKey(id)); assert.ok(value);
    return seeded.has(idKey(id)) ? id.toLowerCase() : '$NEW/' + value.Type + '/' + value.Value; };
  const stored = (await database.rows('BaseItems')).find((row) => idKey(row.Id) === idKey(sample.item.id));
  assert.ok(stored, 'The real creation path must preserve the native deterministic identity.');
  return { values: values.map((value) => ({ id: valueId(value.ItemValueId), type: value.Type, value: value.Value, cleanValue: value.CleanValue })).sort((a, b) => ordinal(a.id, b.id)),
    maps: (await database.rows('ItemValuesMap')).map((row) => ({ itemId: row.ItemId.toLowerCase(), valueId: valueId(row.ItemValueId) })).sort((a, b) => ordinal(a.itemId, b.itemId) || ordinal(a.valueId, b.valueId)),
    ancestors: (await database.rows('AncestorIds')).map((row) => ({ itemId: row.ItemId.toLowerCase(), parentId: row.ParentItemId.toLowerCase() })).sort((a, b) => ordinal(a.itemId, b.itemId) || ordinal(a.parentId, b.parentId)),
    storedDataIsNull: stored.Data === null,
    columns: Object.fromEntries((['Artists', 'AlbumArtists', 'Genres', 'Studios', 'Tags', 'ProductionLocations'] as const).map(key => [key, stored[key]] as const)) };
}
for (const sample of input) test('native mapper display columns ' + sample.name, () => {
  const expected = native.results.find(value => value.name === sample.name), item = related(sample.item);
  let columns: ReturnType<typeof Object.fromEntries>, error;
  try { columns = Object.fromEntries(itemListFields.map(field => [field, itemListColumn(item, field)] as const)); }
  catch (failure) { error = failure; }
  assert.equal(Boolean(error), expected!.mapperException != null);
  if (error) assertNullListFailure(error);
  if (!error) compare(columns, expected!.mapperColumns);
});
const savedProjection = (expected: Record<string, unknown>) => Object.fromEntries(['values', 'maps', 'ancestors', 'storedDataIsNull', 'columns'].map(key => [key, expected[key]] as const));
for (const sample of input) test(`postgres: actual collection discovery feeds metadata save ${sample.name}`,
  { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, async () => {
    const { database, store } = await databaseForCase(), current = stateFor(sample), expected = native.results.find(value => value.name === sample.name);
    await seedRelations(database, sample, current);
    const { item, state, folders } = current;
    const collections = collectionFoldersForItem(item, state, folders);
    compare(collections.map(value => value.Id), expected!.collectionIds);
    if (!(await database.rows('BaseItems', { where: { Id: item.Id } })).length) await database.insert('BaseItems', rowFor(item));
    const loaded = { item, snapshot: (await database.rows('BaseItems', { where: { Id: item.Id } }))[0], relationships: {},
      parents: parentChainForItem(item, state), collectionFolders: collections, sortName: () => item.Name,
      capturePathScope: () => ({ reversePath: <Value>(value: Value) => value }) };
    const before: Partial<Record<string, import('../../src/database/postgres-contracts.js').PostgresRow[]>> = {};
    for (const table of ['BaseItems', 'ItemValues', 'ItemValuesMap', 'AncestorIds']) before[table] = await database.rows(table);
    if (expected!.exception) {
      await assert.rejects(persistMetadata(store, loaded, { Item: item }), assertNullListFailure);
      for (const [table, rows] of Object.entries(before)) compare(await database.rows(table), rows);
      return;
    }
    await persistMetadata(store, loaded, { Item: item });
    compare(await capture(database, sample), savedProjection(expected!));
  });

const scanSamples = input.filter(sample => !/^(parent|root|collection)-tags-null-/.test(sample.name) && sample.parents.length > 0 && !['Season', 'Episode'].includes(sample.item.type)
  && !['stale-persisted-ancestor', 'repeat-create'].includes(sample.name));
for (const sample of scanSamples) test(`postgres: Folder validation creates native relations ${sample.name}`,
  { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
    const { database, store } = await databaseForCase(), current = stateFor(sample), expected = native.results.find(value => value.name === sample.name);
    const userRootId = '97b00000-0000-0000-0000-000000000008';
    await seedRelations(database, sample, current);
    await database.insert('BaseItems', { ...blank, Id: userRootId, Type: nativeType('UserRootFolder'), Name: 'User root', IsFolder: true, Data: '{}' });
    for (const folder of current.folders) await database.update('BaseItems', { Id: folder.Id }, { ParentId: userRootId });
    const registry = new StorageRegistry(); registry.registerType('memory', options => new MemoryStorageAdapter(options!));
    const adapter = await registry.createInstance('library', 'memory', {}), vfs = new VirtualFileSystem(registry);
    vfs.mount({ path: '/library', instanceId: 'library', capabilities: {} });
    const identityMap = new IdentityAccessMap(); identityMap.addPrefix({ identityRoot: 'Z:\\Library', accessRoot: '/library', style: 'windows', returnAccess: 'Isolated creation control' });
    if (current.item.IsFolder) await adapter.mkdir!('/Child'); else await adapter.write!('/Child', Buffer.from('isolated source'));
    const programDataPath = 'C:\\ProgramData\\MediaManager', configuration = { EnableCaseSensitiveItemIds: fixtureValue(sample, "caseSensitive") === true };
    const library = new LibraryService({fileSystem: testFileSystem,  store, serverId: 'item-list-columns', configuration });
    const lists = Object.fromEntries(itemListFields.map(field => [field, sample.item[field]] as const));
    const claim = <Value>(candidate: Value) => ({ nativeType: expected!.nativeType, primary: candidate, consumedPaths: [candidate], traversal: 'none',
      draft: { Name: sample.item.type, IsFolder: current.item.IsFolder, MediaType: ['Audio', 'AudioBook'].includes(sample.item.type) ? 'Audio' : current.item.IsFolder ? 'Unknown' : 'Video', SourceType: 'Library', data: lists } });
    const resolver = { id: 'controlled-item', priority: 10, nativeTypes: { [expected!.nativeType]: { isFolder: current.item.IsFolder } },
      resolveDirectory: ({ candidate }: { candidate: unknown }) => claim(candidate), resolveFile: ({ candidate }: { candidate: unknown }) => claim(candidate) };
    const resolverPipeline = new DirectoryItemResolverPipeline(testDouble<NonNullable<ConstructorParameters<typeof DirectoryItemResolverPipeline>[0]>>({ programDataPath, configuration, resolvers: [resolver] }));
    const lifecycleFixture = await createResolvedItemLifecycleFixture({ store, library, vfs, identityMap, configuration });
    const validationFixture = createFolderValidationScanFixture({ store, library, vfs, identityMap,
      ignoreRule: await knownAncestorIgnoreRule({ registry, vfs, identityMap, identityRoots: ['Z:\\Library'] }),
      programDataPath, configuration, resolverPipeline, lifecycleFixture });
    t.after(async () => { await validationFixture.close(); await lifecycleFixture.close(); await registry.close(); });
    const calls: Array<{ action: string; id: string; parentId: undefined | string }> = [] as Array<{ action: string; id: string; parentId: string | undefined; }>; library.on('ItemAdded', ({ Item, Parent }) => calls.push({ action: 'added', id: Item.Id.toLowerCase(), parentId: Parent?.Id.toLowerCase() }));
    const validate = () => validationFixture.itemCreation.withItem(current.parents[0].Id, (parent) =>
      validationFixture.validation.validateChildren(parent, { refreshChildMetadata: false }));
    const before: Partial<Record<string, import('../../src/database/postgres-contracts.js').PostgresRow[]>> = {};
    for (const table of ['BaseItems', 'ItemValues', 'ItemValuesMap', 'AncestorIds']) before[table] = await database.rows(table);
    if (expected!.exception) {
      await assert.rejects(validate(), assertNullListFailure);
      for (const [table, rows] of Object.entries(before)) compare(await database.rows(table), rows);
      compare(calls, []); return;
    }
    const receipt = await validate(); assert.equal(receipt.created.length, 1);
    compare(await capture(database, sample), savedProjection(expected!)); compare(calls, expected!.calls);
    const second = await validate(); assert.equal(second.created.length, 0);
    compare(await capture(database, sample), savedProjection(expected!)); assert.equal(calls.length, 1);
  });
