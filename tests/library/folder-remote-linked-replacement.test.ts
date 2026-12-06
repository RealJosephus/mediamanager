import { requireFixture } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';

import { testFileSystem } from '../storage/plugin-files.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { describeFile, sha256 } from '../../tools/validation/inventory.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { readFile } from 'node:fs/promises';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { tableDefinition } from '../../src/database/model.js';
import { DirectoryItemResolverPipeline, folderNativeType } from '../../src/library/directory-item-resolver.js';
import { createOwnedFolderValidationFixture, ownedStatePaths, ownedRefreshOptions } from '../helpers/owned-folder-validation-fixture.ts';
import { ItemCreationService } from '../../src/library/item-creation-service.js';
import { ItemDeletionService } from '../../src/library/item-deletion-service.js';
import { LinkedChildReferenceService } from '../../src/library/linked-child-reference-service.js';
import { LibraryService } from '../../src/library/library-service.js';
import { idKey, mapRecord, nonemptyId } from '../../src/library/records.js';
import { createVideoFileResolver, movieNativeType } from '../../src/library/video-file-resolver.js';
import { ProviderRefreshService } from '../../src/metadata/provider-refresh-service.js';
import { IdentityAccessMap, StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { knownAncestorIgnoreRule } from './ignore-namespace-fixture.ts';
import { createResolvedItemLifecycleFixture } from './resolved-item-lifecycle-fixture.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];

const inputFile = new URL('./fixtures/folder-remote-linked-replacement/input.json', import.meta.url);
const inputBytes = await readFile(inputFile);
const samples: typeof import('./fixtures/folder-remote-linked-replacement/input.json') = JSON.parse(inputBytes.toString('utf8'));

interface NativeStage {
  exception: string | null;
  rows: Array<{ id: string; path: string | null; ownerId: string | null; primaryVersionId: string | null }>;
  files: string[];
  links: Array<{ parentId: string; childId: string; childType: number; sortOrder: number }>;
  trace: Array<{ action: string; id?: string; ids?: string[] }>;
}

interface NativeReplacementCapture {
  actualRemoteLinkedReplacement: boolean;
  inputSha256: string;
  assemblies: Array<{ name: string; sha256: string }>;
  results: Array<{
    name: string;
    ids: { oldPrimary: string; remote: string; manual: string };
    beforeLinks: NativeStage['links'];
    stages: NativeStage[];
  }>;
}

let nativeReplacement: Promise<NativeReplacementCapture> | undefined;
function currentReplacement() {
  return nativeReplacement ??= (async () => {
    const output = path.join(validationOutputRoot(), 'folder-remote-linked-replacement-' + randomUUID());
    const receipt = await recordOracle({ project: 'tests/library/fixtures/folder-remote-linked-replacement/Oracle.csproj', output,
      args: [fileURLToPath(inputFile), '{output}/native.json', '{output}/cases'] });
    assert.equal(receipt.passed, true);
    const bytes = await readFile(path.join(output, 'native.json'));
    const capture: NativeReplacementCapture = JSON.parse(bytes.toString('utf8'));
    assert.equal(requireFixture(receipt.outputs.find(file => path.basename(file.filename) === 'native.json'), 'native replacement output').sha256, sha256(bytes));
    assert.equal(capture.actualRemoteLinkedReplacement, true);
    assert.equal(capture.inputSha256, sha256(inputBytes));
    assert.deepEqual(capture.results.map(result => result.name), samples.map(sample => sample.name));
    const nativeDirectory = path.dirname(requireFixture(receipt.jellyfinDll, 'designated Jellyfin assembly').filename);
    assert.deepEqual(capture.assemblies.map(assembly => assembly.name).sort(),
      ['Emby.Server.Implementations', 'Jellyfin.Server.Implementations', 'MediaBrowser.Controller']);
    for (const assembly of capture.assemblies) {
      assert.equal((await describeFile(path.join(nativeDirectory, assembly.name + '.dll'))).sha256, assembly.sha256);
    }
    return capture;
  })();
}

const programDataPath = 'C:\\ProgramData\\MediaManager';
const rootPath = 'Z:\\Movies\\Film';
const rootId = 'B7300000-0000-0000-0000-000000000001';
const aggregateId = 'B7300000-0000-0000-0000-000000000002';
const userRootId = 'B7300000-0000-0000-0000-000000000003';
const collectionId = 'B7300000-0000-0000-0000-000000000004';
const remoteId = 'B7300000-0000-0000-0000-000000000005';
const blank = Object.fromEntries(tableDefinition('BaseItems').columns.filter(column => !column.generated)
  .map(column => [column.name, column.nullable ? null : column.clrType === 'bool' ? false
    : column.type === 'TEXT' ? '' : column.clrType === 'long' ? 0n : 0] as const));

function row<Value>(Id: Value, Type: string, values: { IsFolder?: boolean; Name?: string; Path?: string; ParentId?: string; TopParentId?: string; Data?: string; PrimaryVersionId?: string; MediaType?: string } = {}) {
  return {
    ...blank, Id, Type, Name: values.Name ?? Type.split('.').at(-1), CleanName: '', SortName: '',
    IsFolder: values.IsFolder ?? false, MediaType: values.MediaType ?? 'Unknown',
    Data: values.Data ?? (Type.includes('CollectionFolder') ? JSON.stringify({}) : null), ...values
  };
}

const movie = async (value: { database: PostgresDatabase }, filename: string) => {
  const [stored] = await value.database.rows('BaseItems', { where: { Path: filename } });
  return stored && mapRecord(stored);
};

async function fixture(t: import('node:test').TestContext, dialect: string, versionCount: number, { manual = true }: { manual?: boolean } = {}) {
  const schema = `remote_linked_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
  const store = new DomainStore<PostgresDatabase>(database), registry = new StorageRegistry();
  let validationFixture: ReturnType<typeof createOwnedFolderValidationFixture>, itemCreation: InstanceType<typeof ItemCreationService>, lifecycleFixture: Awaited<ReturnType<typeof createResolvedItemLifecycleFixture>>, library: InstanceType<typeof LibraryService>, referenceOwner: ReturnType<typeof itemCreation.retainItem>;
  t.after(async () => {
    referenceOwner?.release(); await validationFixture?.close(); await itemCreation?.close(); await lifecycleFixture?.close(); await library?.close();
    await registry.close();
    if (dialect === 'postgres') {
      await database.client.query(`DROP SCHEMA "${schema}" CASCADE`);
      await database.client.query(`DROP SCHEMA "${schema}__mm" CASCADE`);
    }
    await database.close();
  });
  registry.registerType('memory', options => new MemoryStorageAdapter(options!));
  const adapter = await registry.createInstance('movies', 'memory', {});
  const vfs = new VirtualFileSystem(registry);
  vfs.mount({ path: '/movies', instanceId: 'movies', capabilities: { create: true, replace: true, mkdir: true, delete: true } });
  const identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: rootPath, accessRoot: '/movies', style: 'windows', returnAccess: 'remote linked fixture' });
  await database.insert('BaseItems', row(aggregateId, 'MediaBrowser.Controller.Entities.AggregateFolder', { IsFolder: true }));
  await database.insert('BaseItems', row(userRootId, 'MediaBrowser.Controller.Entities.UserRootFolder', { IsFolder: true }));
  await database.insert('BaseItems', row(rootId, folderNativeType, {
    Name: 'Film', Path: rootPath, ParentId: aggregateId, TopParentId: rootId, IsFolder: true,
    Data: JSON.stringify({ SourceType: 'Library' })
  }));
  await database.insert('BaseItems', row(collectionId, 'MediaBrowser.Controller.Entities.CollectionFolder', {
    Name: 'Movies', ParentId: userRootId, IsFolder: true,
    Data: JSON.stringify({ CollectionType: 'movies', PhysicalFolderIds: [rootId], PhysicalLocationsList: [rootPath] })
  }));
  library = new LibraryService({fileSystem: testFileSystem, ...await ownedStatePaths(t), store, serverId: 'remote-linked-replacement', programDataPath, userRoot: row(userRootId, 'MediaBrowser.Controller.Entities.UserRootFolder', { IsFolder: true }) });
  const ignoreRule = await knownAncestorIgnoreRule({ registry, vfs, identityMap, identityRoots: [rootPath] });
  lifecycleFixture = await createResolvedItemLifecycleFixture({ store, library, vfs, identityMap, ignoreRule });
  itemCreation = new ItemCreationService({ store, library, linkedChildren:lifecycleFixture.linkedChildren!, loadContext: lifecycleFixture.loadContext });
  library.itemCreation = itemCreation;
  const linkedChildReferences = new LinkedChildReferenceService({ store, itemCreation,
    loadContext: lifecycleFixture.loadContext, updates: lifecycleFixture.updates });
  const trace: Array<{ phase: string; id?: string; ids?: string[] }> = [] as Array<{ phase: string; id: string; } | { phase: string; ids: string[]; }>;
  const update = lifecycleFixture.updates.update.bind(lifecycleFixture.updates);
  lifecycleFixture.updates.update = async (loaded, result, reason, options) => {
    trace.push({ phase: 'save:start', id: idKey(result.Item.Id) });
    const value = await update(loaded, result, reason, options);
    trace.push({ phase: 'save:end', id: idKey(result.Item.Id) });
    return value;
  };
  const externalData = {
    async deleteInternalItemFiles(item: { Id: unknown }) { trace.push({ phase: 'cleanup:internal', id: idKey(item.Id) }); },
    async deleteItemFiles(item: { Id: unknown }) { trace.push({ phase: 'cleanup:external', id: idKey(item.Id) }); }
  };
  const itemDeletion = new ItemDeletionService({ store, library, itemCreation,
    loadContext: lifecycleFixture.loadContext, updates: lifecycleFixture.updates,
    linkedChildReferences, vfs, externalData });
  library.itemDeletion = itemDeletion;
  const createItems = itemCreation.createItems.bind(itemCreation);
  itemCreation.createItems = async (items, ...args) => {
    trace.push({ phase: 'create:start', ids: items.map(item => idKey(item.Id)) });
    const value = await createItems(items, ...args);
    trace.push({ phase: 'create:end', ids: items.map(item => idKey(item.Id)) });
    return value;
  };
  validationFixture = createOwnedFolderValidationFixture({
    ignoreRule, lifecycleFixture, configuration: { LibraryScanFanoutConcurrency: 1 },
    store, library, vfs, identityMap, refreshes: new ProviderRefreshService(), programDataPath,
    resolverPipeline: new DirectoryItemResolverPipeline({ programDataPath, resolvers: [createVideoFileResolver()] }),
    resolvedItemLifecycle: lifecycleFixture.lifecycle, itemCreation, itemDeletion: library.itemDeletion, linkedChildReferences
  });
  const reference = await itemCreation.getItemById(rootId);
  referenceOwner = itemCreation.retainItem(reference!);
  const { validation } = validationFixture;
  for (const name of ['Film - 2160p.mkv', 'Film - 1080p.mkv', ...(versionCount === 3 ? ['Film - 720p.mkv'] : [])]) {
    await adapter.write!(`/${name}`, Buffer.from(name));
  }
  await validation.validateChildren(reference, ownedRefreshOptions);
  const source = await movie({ database }, `${rootPath}\\Film - 2160p.mkv`);
  assert.ok(source && !nonemptyId(source.PrimaryVersionId) && !nonemptyId(source.OwnerId));
  const manualId = manual ? randomUUID() : null;
  if (manual) {
    await database.insert('BaseItems', row(manualId, 'MediaBrowser.Controller.Entities.Movies.BoxSet', {
      Name: 'Manual incoming', IsFolder: true, Data: JSON.stringify({ SourceType: 'Library' })
    }));
    await database.insert('LinkedChildren', { ParentId: manualId, SortOrder: 0, ChildId: source.Id, ChildType: 0 });
  }
  await database.insert('BaseItems', row(remoteId, movieNativeType, {
    Name: 'Remote linked alternate', Path: 'https://media.invalid/film-linked.mkv', ParentId: aggregateId,
    PrimaryVersionId: source.Id, MediaType: 'Video',
    Data: JSON.stringify({ SourceType: 'Library', VideoType: 'VideoFile', AdditionalParts: [], LocalAlternateVersions: [] })
  }));
  await database.insert('LinkedChildren', { ParentId: source.Id, SortOrder: versionCount - 1, ChildId: remoteId, ChildType: 3 });
  itemCreation.unregisterItem(source.Id);
  await itemCreation.getItemById(source.Id); await itemCreation.getItemById(remoteId);
  if (manual) await itemCreation.getItemById(manualId);
  trace.length = 0;
  return { database, adapter, vfs, validation, reference, source, manualId, trace };

}

type ReplacementFixture = Awaited<ReturnType<typeof fixture>>;
type NativeCase = NativeReplacementCapture['results'][number];
const remotePath = 'https://media.invalid/film-linked.mkv';
const oldPrimaryName = 'Film - 2160p.mkv';

function projectVersions(stage: Pick<NativeStage, 'rows' | 'links'>,
  ids: { oldPrimary: string; remote: string; manual: string }) {
  const alias = new Map([
    [idKey(ids.oldPrimary), oldPrimaryName], [idKey(ids.remote), 'remote'], [idKey(ids.manual), 'manual'],
  ]);
  const videos = stage.rows.filter(row => row.path === remotePath || row.path && /(?:[/\\])Film(?: - \d+p)?\.mkv$/u.test(row.path));
  for (const row of videos) alias.set(idKey(row.id), row.path === remotePath ? 'remote' : path.win32.basename(row.path!));
  const key = (id: string | null) => nonemptyId(id) ? alias.get(idKey(id)) ?? idKey(id) : null;
  const rows = videos.map(row => ({ item: key(row.id), primary: key(row.primaryVersionId), owner: key(row.ownerId) }));
  const links = stage.links.filter(link => alias.has(idKey(link.parentId)) && alias.has(idKey(link.childId))).map(link =>
    ({ parent: key(link.parentId), child: key(link.childId), type: link.childType, position: link.sortOrder }));
  const ordered = <Member>(values: Member[]) => values.toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  return { rows: ordered(rows), links: ordered(links), key };
}

async function verifyReplacementStage(t: test.TestContext, value: ReplacementFixture, expected: NativeCase, stage: number) {
  const native = expected.stages[stage];
  const nativeState = projectVersions(native, expected.ids);
  const started = value.trace.length;
  const outcome = await value.validation.validateChildren(value.reference, ownedRefreshOptions).then(
    () => ({ failed: false as const }), error => ({ failed: true as const, error }));
  const rows = (await value.database.rows('BaseItems')).map(row => ({
    id: idKey(row.Id), path: typeof row.Path === 'string' ? row.Path : null,
    ownerId: idKey(row.OwnerId), primaryVersionId: idKey(row.PrimaryVersionId),
  }));
  const links = (await value.database.rows('LinkedChildren')).map(link => ({
    parentId: idKey(link.ParentId), childId: idKey(link.ChildId), childType: Number(link.ChildType), sortOrder: Number(link.SortOrder),
  }));
  const nodeState = projectVersions({ rows, links }, {
    oldPrimary: value.source.Id, remote: remoteId, manual: requireFixture(value.manualId, 'manual collection reference'),
  });
  const cleanups = {
    native: native.trace.filter(entry => entry.action === 'external-files').map(entry => nativeState.key(entry.id ?? null)),
    node: value.trace.slice(started).filter(entry => entry.phase === 'cleanup:external').map(entry => nodeState.key(entry.id ?? null)),
  };
  const files = (await value.vfs.list('/movies')).entries.map(entry => entry.name).sort();
  t.diagnostic(JSON.stringify({ sample: expected.name, stage, native: native.exception,
    node: outcome.failed ? failureProperty(outcome.error, 'code') : null, cleanups, rows: nodeState.rows, links: nodeState.links, files }));
  assert.equal(outcome.failed, native.exception !== null);
  if (outcome.failed) {
    assert.equal(native.exception, 'DbUpdateException');
    assert.equal(failureProperty(outcome.error, 'code'), '23503');
  }
  assert.deepEqual(nodeState.rows, nativeState.rows);
  assert.deepEqual(nodeState.links, nativeState.links);
  assert.deepEqual(cleanups.node, cleanups.native);
  assert.deepEqual(files, native.files);
}

test('remote linked replacement native oracle is sealed and records the requested branch', {
  skip: !process.env.MEDIAMANAGER_JELLYFIN_DLL,
}, async t => {
  const oracle = await currentReplacement();
  assert.equal(oracle.results.length, samples.length);
  for (const [index, result] of oracle.results.entries()) {
    assert.ok(result.beforeLinks.some(link => link.parentId === result.ids.oldPrimary && link.childId === result.ids.remote && link.childType === 3));
    assert.equal(result.stages.length, samples[index].stages.length);
    t.diagnostic(JSON.stringify({ nativeReplacement: result }));
  }
});

for (const dialect of ['postgres']) {
  const candidate = (name: string, fn: (context: test.TestContext, dialect: string) => Promise<void>) => test(`${dialect}: ${name}`, {
    skip: !process.env.MEDIAMANAGER_TEST_POSTGRES || !process.env.MEDIAMANAGER_JELLYFIN_DLL
  }, (t) => fn(t, dialect));

  candidate('two-version replacement deletes a missing HTTP linked alternate and succeeds', async (t, dialect) => {
    const value = await fixture(t, dialect, 2);
    const expected = requireFixture((await currentReplacement()).results.find(result => result.name === 'two-version-primary-removal'), 'native two-version replacement');
    await value.adapter.delete!('/Film - 2160p.mkv');
    await verifyReplacementStage(t, value, expected, 0);
    const target = await movie(value, `${rootPath}\\Film - 1080p.mkv`);
    assert.ok(target && !nonemptyId(target.PrimaryVersionId) && !nonemptyId(target.OwnerId));
  });

  candidate('three-version replacement keeps the committed native prefix', async (t, dialect) => {
    const value = await fixture(t, dialect, 3);
    const expected = requireFixture((await currentReplacement()).results.find(result => result.name === 'three-version-primary-removal'), 'native three-version replacement');
    await value.adapter.delete!('/Film - 2160p.mkv');
    await verifyReplacementStage(t, value, expected, 0);
  });

  candidate('exact-primary demotion and later removal keep the native version links', async (t, dialect) => {
    const value = await fixture(t, dialect, 2);
    const expected = requireFixture((await currentReplacement()).results.find(result => result.name === 'exact-primary-demotion-then-removal'), 'native exact-primary replacement');
    await value.adapter.write!('/Film.mkv', Buffer.from('exact'));
    await verifyReplacementStage(t, value, expected, 0);
    await value.adapter.delete!('/Film.mkv');
    await verifyReplacementStage(t, value, expected, 1);
  });

  candidate('outgoing ChildType=3 alone activates the two-version native delete path', async (t, dialect) => {
    const value = await fixture(t, dialect, 2, { manual: false });
    await value.adapter.delete!('/Film - 2160p.mkv');
    await value.validation.validateChildren(value.reference, ownedRefreshOptions);
    const target = await movie(value, `${rootPath}\\Film - 1080p.mkv`);
    assert.ok(target && !nonemptyId(target.PrimaryVersionId) && !nonemptyId(target.OwnerId));
    assert.equal((await value.database.rows('BaseItems', { where: { Id: value.source.Id } })).length, 0);
    assert.equal((await value.database.rows('BaseItems', { where: { Id: remoteId } })).length, 0);
    const remoteCleanupAt = value.trace.findIndex(entry => entry.phase === 'cleanup:external' && entry.id === idKey(remoteId));
    const targetSaveAt = value.trace.findIndex(entry => entry.phase === 'save:start' && entry.id === idKey(target.Id));
    const sourceCleanupAt = value.trace.findIndex(entry => entry.phase === 'cleanup:external' && entry.id === idKey(value.source.Id));
    const createAt = value.trace.findIndex(entry => entry.phase === 'create:start' && entry.ids?.includes(idKey(target.Id)));
    assert.ok(remoteCleanupAt >= 0 && remoteCleanupAt < targetSaveAt && targetSaveAt < sourceCleanupAt
      && sourceCleanupAt < createAt, JSON.stringify(value.trace));
  });

  candidate('outgoing ChildType=3 alone activates exact-primary demotion', async (t, dialect) => {
    const value = await fixture(t, dialect, 2, { manual: false });
    await value.adapter.write!('/Film.mkv', Buffer.from('exact'));
    await value.validation.validateChildren(value.reference, ownedRefreshOptions);
    const exact = await movie(value, `${rootPath}\\Film.mkv`);
    const [remote] = await value.database.rows('BaseItems', { where: { Id: remoteId } });
    const links = await value.database.rows('LinkedChildren');
    assert.ok(exact && remote);
    assert.equal(idKey(remote.PrimaryVersionId), idKey(exact.Id));
    assert.equal(links.some(link => Number(link.ChildType) === 3), false);
  });
}
