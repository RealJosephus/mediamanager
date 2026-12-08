import type { ResolverBatchContext, ResolverCollection } from '../../src/library/directory-resolver-contracts.js';
import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';
import { testDouble } from '../helpers/test-double.ts';
import { fixtureField, fixtureValue } from '../helpers/required-fixture.ts';


import type { WritableTestDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';

import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { fstatSync } from 'node:fs';
import { inspect } from 'node:util';
import { nativeModel, quoteIdentifier } from '../../src/database/model.js';
import { DirectoryItemResolverPipeline } from '../../src/library/directory-item-resolver.js';
import { FolderValidationService } from '../../src/library/folder-validation-service.js';
import { LibraryTaskScheduler } from '../../src/library/library-task-scheduler.js';
import { ItemCreationService } from '../../src/library/item-creation-service.js';
import { ItemDeletionService } from '../../src/library/item-deletion-service.js';
import { ResolvedItemLifecycleHost } from '../../src/library/resolved-item-lifecycle.js';
import { ProviderRefreshService } from '../../src/metadata/provider-refresh-service.js';
import { dateText, idKey } from '../../src/library/records.js';
import { discoveryFixture } from './video-discovery-fixture.ts';
import { readTestLinks } from './collection-test-consumers.ts';
import { testFileSystem } from '../storage/plugin-files.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';

async function observedItem(item: Awaited<ReturnType<typeof subject>>['parent']) {
  return JSON.parse(JSON.stringify({ ...item, LinkedChildren: await readTestLinks(item!) },
    (_key, value) => typeof value === 'bigint' ? { bigint: String(value) } : value));
}

function test(name: string, options: nodeTest.TestOptions | nodeTest.TestFn, run?: nodeTest.TestFn) {
  const settings = typeof options === 'function' ? {} : options;
  const callback = typeof options === 'function' ? options : run;
  assert.ok(callback);
  return nodeTest(name, { ...settings, skip: settings.skip || !process.env.MEDIAMANAGER_TEST_POSTGRES }, callback);
}

const sample = Object.freeze({
  name: 'folder-validation-failure',
  operation: 'resolvepaths',
  expectedType: 'Movie',
  resolverType: 'Movie',
  parseName: true,
  mixed: false,
  collectionType: 'movies',
  entries: ['Film'],
  files: ['Film/Film.mkv'],
  directories: ['Film'],
  ignoreFiles: []
});

async function databaseState(database: PostgresDatabase) {
  return Object.fromEntries(await Promise.all(nativeModel.tables.map(async table => [table.name,
    await database.rows(table.name)])));
}

type ResolverOptions = NonNullable<ConstructorParameters<typeof DirectoryItemResolverPipeline>[0]>;
async function subject(t: nodeTest.TestContext, { resolvers = [], failList = null }: { resolvers?: ResolverOptions['resolvers']; failList?: unknown } = {}) {
  const value = await discoveryFixture(t, 'postgres', sample, { captureDatabaseDeletes: false });
  const { fixture, loaded, childrenCleared } = value;
  const errors: unknown[] = [];
  let enumerationFailed = false;
  t.after(() => {
    const options = { depth: null, maxArrayLength: null, maxStringLength: null, getters: false, customInspect: false };
    try { t.diagnostic(inspect({ diagnostics: errors }, options)); }
    catch (inspectionFailure) {
      const diagnostics = errors.map(error => {
        if (error === null || typeof error !== 'object') return error;
        return Object.fromEntries(Object.getOwnPropertyNames(error).map(key => {
          try { return [key, Object.getOwnPropertyDescriptor(error, key)]; }
          catch (failure) { return [key, { unavailable: failureProperty(failure, 'message') }]; }
        }));
      });
      t.diagnostic(inspect({ diagnostics, inspectionFailure: failureProperty(inspectionFailure, 'message') }, options));
    }
  });
  const events: Array<unknown[]> = [];
  for (const name of ['ItemAdded', 'ItemUpdated', 'ItemRemoved'] as const) {
    fixture.library.on<typeof name>(name, (event) => events.push([name, event.Item.Id]));
  }
  const creator = new ItemCreationService({ ...fixture });
  const linkedChildReferences = { reroute: async () => {} };
  fixture.library.itemCreation = creator;
  creator.registerItem(loaded.parent!);
  fixture.library.itemDeletion = new ItemDeletionService({ ...fixture, itemCreation: creator,
    updates: fixture.host.updates, externalData: loaded.videoVersionDiscovery!.externalData,
    linkedChildReferences, now: () => fixture.now });
  t.after(() => creator.close());
  const resolverPipeline = new DirectoryItemResolverPipeline(testDouble<NonNullable<ConstructorParameters<typeof DirectoryItemResolverPipeline>[0]>>({
    resolvers,
    programDataPath: fixture.stateRoot,
    configuration: fixture.configuration,
    onError: error => errors.push(error)
  }));
  const vfs = failList == null ? fixture.vfs : Object.assign(Object.create(fixture.vfs), {
    list: async (...args: Parameters<typeof fixture.vfs.list>) => { await fixture.vfs.list(...args); enumerationFailed = true; throw failList; }
  });
  (fixture.host.updates as WritableTestDouble<typeof fixture.host.updates>).library = fixture.library;
  const emptyScan = async () => ({ attemptedCount: 0, updatedCount: 0, providerFailures: 0, errors: [], cancelled: false });
  const validation = new FolderValidationService({
    scheduler: new LibraryTaskScheduler({ configuration: fixture.configuration }),
    store: fixture.store,
    library: fixture.library,
    itemCreation: creator,
    resolvedItemLifecycle: new ResolvedItemLifecycleHost({ store: fixture.store, loadContext: fixture.loadContext,
      updates: fixture.host.updates, images: fixture.host.images }),
    vfs,
    identityMap: fixture.identityMap,
    ignoreRule: fixture.ignoreRule,
    resolverPipeline,
    loadContext: fixture.loadContext,
    programDataPath: fixture.stateRoot,
    configurationDirectoryPath: path.join(fixture.stateRoot, 'config'),
    refreshes: new ProviderRefreshService(),
    linkedChildReferences,
    metadataScanner: testDouble<FolderValidationService['metadataScanner']>({
      refreshAccessibleChildren: emptyScan,
      refreshContainer: emptyScan
    }),
    clock: () => fixture.now,
    onError: error => errors.push(error)
  });
  return { fixture, loaded, parent: loaded.parent, validation, errors, events, childrenCleared, enumerationFailed: () => enumerationFailed };
}

async function createFolderOwner(context: Awaited<ReturnType<typeof subject>>) {
  await context.fixture.database.delete('BaseItems', { Id: context.loaded.item.Id });
  await context.fixture.adapter.delete!('/discovery/primary.mkv');
  const result = await context.validation.validateChildren(context.parent, { collectionType: sample.collectionType });
  assert.equal(result.created.length, 1);
  const [owner] = await context.fixture.database.rows('BaseItems', { where: { Id: result.created[0].Id } });
  assert.ok(owner);
  context.events.length = 0;
  return owner;
}

const traversalIds = Object.freeze({
  aggregate: 'fa120000-0000-0000-0000-000000000001',
  series: 'fa120000-0000-0000-0000-000000000002',
  season: 'fa120000-0000-0000-0000-000000000003',
  artist: 'fa120000-0000-0000-0000-000000000004'
});

async function createTraversalParent(context: Awaited<ReturnType<typeof subject>>, kind: string) {
  const [physical] = await context.fixture.database.rows('BaseItems', { where: { Id: context.parent!.Id } });
  assert.ok(physical);
  await context.fixture.database.insert('BaseItems', {
    ...physical,
    Id: traversalIds.aggregate,
    Type: 'MediaBrowser.Controller.Entities.AggregateFolder',
    Name: 'Aggregate',
    CleanName: 'aggregate',
    SortName: 'aggregate',
    Path: null,
    ParentId: null,
    TopParentId: null
  });
  await context.fixture.database.update('BaseItems', { Id: physical.Id }, {
    ParentId: traversalIds.aggregate,
    TopParentId: physical.Id
  });
  const seriesPath = path.join(context.parent!.Path!, 'Shows');
  const seasonPath = path.join(seriesPath, 'Season 1');
  const artistPath = path.join(context.parent!.Path!, 'Artist');
  const rows = [
    {
      Id: traversalIds.series,
      Type: 'MediaBrowser.Controller.Entities.TV.Series',
      Name: 'Shows',
      Path: seriesPath,
      ParentId: physical.Id
    },
    {
      Id: traversalIds.season,
      Type: 'MediaBrowser.Controller.Entities.TV.Season',
      Name: 'Season 1',
      Path: seasonPath,
      ParentId: traversalIds.series
    },
    {
      Id: traversalIds.artist,
      Type: 'MediaBrowser.Controller.Entities.Audio.MusicArtist',
      Name: 'Artist',
      Path: artistPath,
      ParentId: physical.Id
    }
  ];
  for (const row of rows) await context.fixture.database.insert('BaseItems', {
    ...physical,
    ...row,
    CleanName: row.Name.toLowerCase(),
    SortName: row.Name.toLowerCase(),
    TopParentId: physical.Id
  });
  await context.fixture.adapter.mkdir!('/discovery/Shows');
  await context.fixture.adapter.mkdir!('/discovery/Shows/Season 1');
  await context.fixture.adapter.mkdir!('/discovery/Artist');
  const selected = rows.find(row => row.Type.endsWith(`.${kind}`));
  return {
    request: await context.fixture.library.getItemRecord(selected!.Id),
    physicalId: physical.Id,
    immediateParentId: selected!.ParentId
  };
}

for (const [name, setup] of [
  ['directory enumeration', (failure: unknown) => ({ failList: failure })],
  ['multi resolver', (failure: Error, entered: () => unknown) => ({ resolvers: [{
    id: 'failing-multi',
    nativeTypes: { 'MediaBrowser.Controller.Entities.Movies.Movie': { isFolder: false } },
    resolveMultiple() { entered(); throw failure; }
  }] })]
] as const) test(`Folder validation reports ${name} failure without reconciling`, async (t: nodeTest.TestContext) => {
  const failure = new Error(`controlled ${name} failure`);
  let entered = false;
  const context = await subject(t, setup(failure, () => { entered = true; }));
  const before = await databaseState(context.fixture.database);

  await context.validation.validateChildren(context.parent, { collectionType: sample.collectionType });

  assert.equal(name === 'directory enumeration' ? context.enumerationFailed() : entered, true);
  assert.deepEqual(context.events, []);
  assert.deepEqual(await databaseState(context.fixture.database), before);
  assert.equal(context.childrenCleared(), true);
  assert.deepEqual(context.parent!.UserData, []);
});

test('Folder validation propagates cancellation without reporting or reconciling', async (t: nodeTest.TestContext) => {
  const context = await subject(t);
  const before = await databaseState(context.fixture.database);
  const controller = new AbortController();
  const reason = new Error('controlled validation cancellation');
  controller.abort(reason);

  await assert.rejects(context.validation.validateChildren(context.parent, {
    collectionType: sample.collectionType,
    signal: controller.signal
  }), { message: reason.message });
  assert.equal(controller.signal.aborted, true);

  assert.deepEqual(context.events, []);
  assert.deepEqual(await databaseState(context.fixture.database), before);
  assert.equal(context.childrenCleared(), true);
  assert.deepEqual(context.parent!.UserData, []);
});

test('Folder validation preserves a custom cancellation reason raised during resolution', async (t: nodeTest.TestContext) => {
  const controller = new AbortController();
  const reason = new Error('controlled during-resolution cancellation');
  let entered = false;
  const context = await subject(t, { resolvers: [{
    id: 'cancel-during-multi',
    nativeTypes: { 'MediaBrowser.Controller.Entities.Movies.Movie': { isFolder: false } },
    resolveMultiple() {
      entered = true;
      controller.abort(reason);
      return null;
    }
  }] });
  const before = await databaseState(context.fixture.database);

  await assert.rejects(context.validation.validateChildren(context.parent, {
    collectionType: sample.collectionType,
    signal: controller.signal
  }), { message: reason.message });
  assert.equal(controller.signal.aborted, true);

  assert.equal(entered, true);
  assert.deepEqual(context.events, []);
  assert.deepEqual(await databaseState(context.fixture.database), before);
  assert.equal(context.childrenCleared(), true);
  assert.deepEqual(context.parent!.UserData, []);
});

test('Folder validation treats forged cancellation and invariant fields as ordinary resolution failures', async (t: import('node:test').TestContext) => {
  const failures = [
    ['AbortError name', Object.assign(new Error('forged abort name'), { name: 'AbortError' })],
    ['cancelled code', Object.assign(new Error('forged cancelled code'), { code: 'cancelled' })],
    ['invariant details', Object.assign(new Error('forged invariant details'), {
      details: Object.freeze({ resolverPipelineInvariant: true })
    })],
    ['hostile error getters', (() => {
      const error = new Error('hostile resolution error');
      for (const field of ['name', 'code', 'details']) Object.defineProperty(error, field, {
        configurable: true,
        get() { throw new Error(`resolution error ${field} must not be inspected`); }
      });
      return error;
    })()]
  ] satisfies [unknown, unknown][];

  for (const [name, failure] of failures) await t.test(name, async subtest => {
    let entered = false;
    const context = await subject(subtest, { resolvers: [{
      id: 'forged-multi-failure',
      nativeTypes: { 'MediaBrowser.Controller.Entities.Movies.Movie': { isFolder: false } },
      resolveMultiple() { entered = true; throw failure; }
    }] });
    const before = await databaseState(context.fixture.database);

    const result = await context.validation.validateChildren(context.parent, { collectionType: sample.collectionType });

    assert.equal(fixtureValue(result, "skipped"), true);
    assert.deepEqual(result.created, []);
    assert.deepEqual(result.resolved, []);
    assert.equal(entered, true);
    assert.deepEqual(context.events, []);
    assert.deepEqual(await databaseState(context.fixture.database), before);
    assert.equal(context.childrenCleared(), true);
    assert.deepEqual(context.parent!.UserData, []);
  });
});

test('Folder validation derives production collection context and preserves explicit unknown type', async (t: nodeTest.TestContext) => {
  const observed: ResolverCollection[] = [];
  const failure = new Error('stop after observing the production collection context');
  const context = await subject(t, { resolvers: [{
    id: 'observe-collection',
    nativeTypes: { 'MediaBrowser.Controller.Entities.Movies.Movie': { isFolder: false } },
    resolveMultiple({ collectionContext }) {
      assert.ok(collectionContext);
      observed.push(collectionContext);
      throw failure;
    }
  }] });
  context.fixture.configuration.ContentTypes = [{ Name: context.parent!.Path, Value: 'homevideos' }];
  const before = await databaseState(context.fixture.database);

  await context.validation.validateChildren(context.parent);
  await context.validation.validateChildren(context.parent, { collectionType: null });

  assert.equal(observed.length, 2);
  assert.equal(observed[0].collectionType, 'homevideos');
  assert.equal(observed[0].collectionTypeSource, 'content-type-override');
  assert.equal(observed[0].rootPath, context.parent!.Path);
  assert.equal(observed[1].collectionType, null);
  assert.deepEqual(context.events, []);
  assert.deepEqual(await databaseState(context.fixture.database), before);
});

for (const [kind, collectionType] of [
  ['Series', 'tvshows'],
  ['Season', 'tvshows'],
  ['MusicArtist', 'music']
] as const) test(`Folder validation resolves ${kind} children against the physical library root`, async (t: nodeTest.TestContext) => {
  const observed: ResolverBatchContext[] = [];
  const failure = new Error(`stop after observing ${kind} traversal context`);
  const context = await subject(t, { resolvers: [{
    id: `observe-${kind.toLowerCase()}-traversal`,
    nativeTypes: { 'MediaBrowser.Controller.Entities.Movies.Movie': { isFolder: false } },
    resolveMultiple(value) {
      observed.push(value);
      throw failure;
    }
  }] });
  const { request, physicalId, immediateParentId } = await createTraversalParent(context, kind);
  request.UserData = [];
  const liveBefore = await observedItem(request);
  const before = await databaseState(context.fixture.database);

  const result = await context.validation.validateChildren(request, { collectionType });

  assert.equal(fixtureValue(result, "skipped"), true);
  assert.equal(observed.length, 1);
  const { parent, root, collectionContext } = observed[0];
  assert.ok(parent && root && collectionContext?.rootItem && collectionContext.parents);
  assert.equal(parent.Id, request.Id);
  assert.equal(root.Id, physicalId);
  assert.notEqual(root.Id, request.Id);
  assert.equal(collectionContext.rootId, request.Id);
  assert.equal(collectionContext.rootPath, request.Path);
  assert.equal(collectionContext.rootItem.Id, request.Id);
  assert.equal(collectionContext.parents[0].Id, immediateParentId);
  assert.equal(collectionContext.collectionType, collectionType);
  assert.deepEqual(context.events, []);
  assert.deepEqual(await databaseState(context.fixture.database), before);
  assert.deepEqual(await observedItem(request), liveBefore);
});

test('Folder validation rejects a withheld partial sibling batch before any persistence', async (t: nodeTest.TestContext) => {
  let supported = 0, withheld = 0;
  const movieType = 'MediaBrowser.Controller.Entities.Movies.Movie';
  const context = await subject(t, { resolvers: [testDouble<NonNullable<NonNullable<NonNullable<Parameters<typeof subject>[1]>["resolvers"]>[0]>>({
    id: 'partial-sibling-resolution',
    nativeTypes: { [movieType]: { isFolder: false } },
    resolveFile({ candidate }: { candidate: unknown }) {
      supported++;
      return { nativeType: movieType, primary: candidate, consumedPaths: [candidate], draft: {
        Name: 'Supported', IsFolder: false, MediaType: 'Video', SourceType: 'Library'
      } };
    },
    resolveDirectory() {
      withheld++;
      return { withhold: true };
    }
  })] });
  await context.fixture.database.delete('BaseItems', { Id: context.loaded.item.Id });
  const before = await databaseState(context.fixture.database);
  const liveBefore = await observedItem(context.parent);

  await assert.rejects(context.validation.validateChildren(context.parent, {
    collectionType: sample.collectionType
  }), {
    code: 'not-supported',
    message: 'Folder validation cannot persist a partial sibling batch with withheld paths.'
  });

  assert.equal(supported, 1);
  assert.equal(withheld, 1);
  assert.deepEqual(context.events, []);
  assert.deepEqual(await databaseState(context.fixture.database), before);
  assert.deepEqual(await observedItem(context.parent), liveBefore);
  assert.equal(context.childrenCleared(), true);
});

for (const depth of ['Film', 'Film/Child'] as const) test(`Folder validation reconciles a failed read at ${depth} and its readable siblings`, async (t: import('node:test').TestContext) => {
  const context = await subject(t, { resolvers: [{
    id: 'inspect-nested-folder',
    nativeTypes: { 'MediaBrowser.Controller.Entities.Folder': { isFolder: true } },
    async resolveDirectory({ candidate, peekDirectory }) {
      if (candidate.entry.name === 'Film') {
        assert.ok(peekDirectory);
        const snapshot = await peekDirectory(candidate);
        assert.ok(snapshot);
        const child = snapshot.candidates.find((value) => value.entry.name === 'Child');
        if (child) await peekDirectory(child, { forExtras: true });
      }
      return null;
    }
  }] });
  const { fixture, parent, validation } = context;
  const owner = await createFolderOwner(context);
  const child = { Id: randomUUID(), ParentId: owner.Id, Name: 'Child', Path: path.join(parent!.Path!, 'Film', 'Child') };
  await fixture.adapter.mkdir!('/discovery/Film/Child');
  await fixture.database.insert('BaseItems', { ...owner, ...child });
  await fixture.database.insert('AncestorIds', { ItemId: child.Id, ParentItemId: owner.Id });
  const before = await Promise.all([fixture.database.rows('BaseItems', { whereIn: { Id: [owner.Id, child.Id] } }),
    fixture.database.rows('AncestorIds', { where: { ItemId: child.Id } })]);

  const list = fixture.vfs.list.bind(fixture.vfs);
  let unreadable = true, failures = 0;
  t.mock.method(fixture.vfs, 'list', async (accessPath: Parameters<(typeof fixture.vfs)['list']>[0], ...args: Parameters<typeof list> extends [unknown, ...infer Rest] ? Rest : never) => {
    if (unreadable && accessPath === '/discovery-write/discovery/' + depth) {
      failures++;
      throw Object.assign(new Error('Temporary directory read failure.'), { code: 'io' });
    }
    return list(accessPath, ...args);
  });
  await fixture.adapter.mkdir!('/discovery/Readable');
  const partial = await validation.validateChildren(parent, { collectionType: sample.collectionType });
  assert.equal(failures, 1);
  assert.ok(!partial.resolved.some(claim => idKey(claim.Id) === idKey(owner.Id)));
  assert.deepEqual(partial.created.map(item => item.Name), ['Readable']);
  const stored = await Promise.all([fixture.database.rows('BaseItems', { whereIn: { Id: [owner.Id, child.Id] } }),
    fixture.database.rows('AncestorIds', { where: { ItemId: child.Id } })]);
  if (depth === 'Film') {
    assert.deepEqual(stored, [[], []]);
    const removed = context.events.filter(([name]) => name === 'ItemRemoved').map(([, id]) => idKey(id));
    assert.deepEqual(removed, [idKey(child.Id), idKey(owner.Id)]);
    assert.equal((await fixture.adapter.stat('/discovery/Film/Child')).kind, 'directory');
  } else {
    assert.deepEqual(stored, before);
  }

  unreadable = false;
  const recovered = await validation.validateChildren(parent, { collectionType: sample.collectionType });
  if (depth === 'Film') {
    assert.deepEqual(recovered.created.map(item => idKey(item.Id)), [idKey(owner.Id)]);
  } else {
    assert.deepEqual(recovered.created, []);
    assert.deepEqual(await fixture.database.rows('AncestorIds', { where: { ItemId: child.Id } }), before[1]);
    assert.equal((await fixture.database.rows('BaseItems', { where: { Id: child.Id } })).length, 1);
  }
  assert.ok(recovered.resolved.some(claim => idKey(claim.Id) === idKey(owner.Id)));
});

test('Folder validation keeps existing rows when one child exceeds its ignore-file budget', async (t: import('node:test').TestContext) => {
  const context = await subject(t);
  const { fixture, validation, parent, errors } = context;
  const owner = await createFolderOwner(context);
  const ignoreFile = path.join(owner.Path!, '.ignore');
  const fileAccess = fixture.ignoreRule.fileAccess, info = fileAccess.info.bind(fileAccess);
  fixture.ignoreRule.clearDirectoryCache();
  t.mock.method(fileAccess, 'info', (identity: Parameters<(typeof fileAccess)['info']>[0], ...args: [signal?: undefined | AbortSignal]) => identity === ignoreFile
    ? { mapped: true, entry: { kind: 'file', size: 5n * 1024n * 1024n, modified: '2026-01-01T00:00:00Z' } }
    : info(identity, ...args));
  await fixture.adapter.mkdir!('/discovery/Readable');
  const before = await fixture.database.rows('BaseItems', { where: { Id: owner.Id } });

  const partial = await validation.validateChildren(parent, { collectionType: sample.collectionType });
  assert.deepEqual(partial.created.map(item => item.Name), ['Readable']);
  assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: owner.Id } }), before);
  assert.equal(errors.filter(error => failureProperty(error, 'code') === 'ignore-rule-limit').length, 1);
});

test('Folder validation keeps existing rows when a nested subdirectory exceeds its ignore-file budget', async (t: import('node:test').TestContext) => {
  const context = await subject(t);
  const { fixture, validation, parent, errors } = context;
  const owner = await createFolderOwner(context);
  await fixture.adapter.mkdir!('/discovery/Film/Nested');
  await fixture.adapter.write!('/discovery/Film/Nested/clip.mkv', Buffer.from('nested'));
  const nestedIgnore = path.join(owner.Path!, 'Nested', '.ignore');
  const fileAccess = fixture.ignoreRule.fileAccess, info = fileAccess.info.bind(fileAccess);
  fixture.ignoreRule.clearDirectoryCache();
  t.mock.method(fileAccess, 'info', (identity: Parameters<(typeof fileAccess)['info']>[0], ...args: [signal?: undefined | AbortSignal]) => identity === nestedIgnore
    ? { mapped: true, entry: { kind: 'file', size: 5n * 1024n * 1024n, modified: '2026-01-01T00:00:00Z' } }
    : info(identity, ...args));
  await fixture.adapter.mkdir!('/discovery/ReadableNested');
  const before = await fixture.database.rows('BaseItems', { where: { Id: owner.Id } });

  const partial = await validation.validateChildren(parent, { collectionType: sample.collectionType });
  assert.deepEqual(partial.created.map(item => item.Name), ['ReadableNested']);
  assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: owner.Id } }), before);
  assert.ok(errors.some(error => failureProperty(error, 'code') === 'ignore-rule-limit'));
});

for (const [field, value] of [
  ['IsInMixedFolder', true],
  ['AdditionalParts', ['unpersisted-part.mkv']],
  ['LocalAlternateVersions', ['unpersisted-alternate.mkv']],
  ['VideoType', 'Dvd']
] as const) test(`Folder validation saves existing ${field} changes before creating new siblings`, async (t: nodeTest.TestContext) => {
  const movieType = 'MediaBrowser.Controller.Entities.Movies.Movie';
  const context = await subject(t, { resolvers: [testDouble<NonNullable<NonNullable<NonNullable<Parameters<typeof subject>[1]>["resolvers"]>[0]>>({
    id: 'controlled-structural-child',
    nativeTypes: { [movieType]: { isFolder: false } },
    resolveDirectory({ candidate }: { candidate: unknown }) {
      return { nativeType: movieType, primary: candidate, consumedPaths: [candidate], draft: {
        Name: 'Film', IsFolder: false, MediaType: 'Video',
        data: {}
      } };
    }
  })] });
  await context.fixture.database.delete('BaseItems', { Id: context.loaded.item.Id });
  await context.fixture.adapter.delete!('/discovery/primary.mkv');
  await context.validation.validateChildren(context.parent, { collectionType: 'movies' });
  const original = await context.fixture.library.itemCreation!.getItemById(context.events[0][1]);
  assert.ok(original);
  assert.ok(Reflect.set(original, field, value));
  original!.Name = 'Curated title';
  original!.Overview = 'Preserved overview';
  await context.fixture.library.itemCreation!.saveItems([original]);
  await context.fixture.adapter.mkdir!('/discovery/NewSibling');
  context.events.length = 0;

  const result = await context.validation.validateChildren(context.parent, { collectionType: 'movies' });
  assert.equal(result.created.length, 1);
  const updated = await context.fixture.library.itemCreation!.getItemById(original!.Id);
  assert.deepEqual(updated![field], field === 'IsInMixedFolder' ? false : field === 'VideoType' ? 'VideoFile' : []);
  assert.equal(updated!.Name, 'Curated title');
  assert.equal(updated!.Overview, 'Preserved overview');
  const [row] = await context.fixture.database.rows('BaseItems', { where: { Id: original!.Id } });
  assert.equal(row.Name, 'Curated title');
  assert.equal(row.Overview, 'Preserved overview');
  assert.equal(dateText(row.DateLastSaved), dateText(context.fixture.now));
  if (field === 'IsInMixedFolder') assert.equal(row.IsInMixedFolder, false);
  else assert.deepEqual(JSON.parse(row.Data!)[field], updated![field]);

  assert.deepEqual(context.events, [['ItemUpdated', original!.Id], ['ItemAdded', result.created[0].Id]]);
  assert.equal(context.childrenCleared(), true);
  assert.equal(context.parent!.UserData, null);
});

test('Folder validation excludes direct owned non-extra and parentless alternate rows from current children', async (t: nodeTest.TestContext) => {
  const context = await subject(t);
  const owner = await createFolderOwner(context);
  await context.fixture.database.insert('BaseItems', {
    ...owner,
    Id: 'fa110000-0000-0000-0000-000000000001',
    Name: 'Owned non-extra',
    Path: path.join(context.parent!.Path!, 'owned-part.mkv'),
    ParentId: context.parent!.Id,
    OwnerId: owner.Id,
    PrimaryVersionId: null,
    ExtraType: null
  });
  await context.fixture.database.insert('BaseItems', {
    ...owner,
    Id: 'fa110000-0000-0000-0000-000000000002',
    Name: 'Parentless alternate',
    Path: path.join(context.parent!.Path!, 'alternate.mkv'),
    ParentId: null,
    OwnerId: owner.Id,
    PrimaryVersionId: owner.Id,
    ExtraType: null
  });
  const before = await databaseState(context.fixture.database);

  const result = await context.validation.validateChildren(context.parent, { collectionType: sample.collectionType });

  assert.deepEqual(result.created, []);
  assert.equal(result.resolved.length, 1);
  assert.deepEqual(context.events, []);
  assert.deepEqual(await databaseState(context.fixture.database), before);
});

for (const [name, values] of [
  ['direct owned extra', { OwnerId: 'owner', PrimaryVersionId: null, ExtraType: 1 }],
  ['direct alternate included by validation', { OwnerId: null, PrimaryVersionId: 'owner', ExtraType: null }]
] as const) test(`Folder validation includes and removes stale ${name}`, async (t: nodeTest.TestContext) => {
  const context = await subject(t);
  const owner = await createFolderOwner(context);
  const replaceOwner = (value: null | string) => value === 'owner' ? owner.Id : value;
  const staleId = name === 'direct owned extra' ? 'fa110000-0000-0000-0000-000000000003'
    : 'fa110000-0000-0000-0000-000000000004';
  await context.fixture.database.insert('BaseItems', {
    ...owner,
    Id: staleId,
    Name: name,
    Path: path.join(context.parent!.Path!, `${name}.mkv`),
    ParentId: context.parent!.Id,
    OwnerId: replaceOwner(values.OwnerId),
    PrimaryVersionId: replaceOwner(values.PrimaryVersionId),
    ExtraType: values.ExtraType
  });
  const before = await context.fixture.database.rows('BaseItems');

  const result = await context.validation.validateChildren(context.parent, {
    collectionType: sample.collectionType
  });

  assert.deepEqual(result.created, []);
  assert.deepEqual(context.events, [['ItemRemoved', staleId]]);
  assert.deepEqual(await context.fixture.database.rows('BaseItems'), before.filter(row => row.Id !== staleId));
  assert.equal(context.childrenCleared(), true);
  assert.equal(context.parent!.UserData, null);
  assert.equal((await context.fixture.adapter.stat('/discovery/Film/Film.mkv')).kind, 'file');
});

const rawInspection = (value: unknown) => inspect(value, { depth: null, maxArrayLength: null, maxStringLength: null });
const functionalError = (value: unknown): unknown => {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(functionalError);
  return Object.fromEntries(Object.getOwnPropertyNames(value)
    .filter(key => !(value instanceof Error && ['name', 'stack'].includes(key)))
    .map(key => [key, functionalError((value as Record<string, unknown>)[key])] as const));
};
const ownCause = (value: unknown) => value !== null && typeof value === 'object' && Object.hasOwn(value, 'cause');
const failureObservation = (reason: unknown) => ({ type: typeof reason, ownCause: ownCause(reason),
  functional: functionalError(reason), raw: rawInspection(reason) });
const fileObservation = (bytes: Buffer<ArrayBufferLike> | Buffer<ArrayBuffer> | NonSharedBuffer) => ({ bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), base64: bytes.toString('base64') });
const json = (value: unknown) => JSON.stringify(value, (_key, entry) => typeof entry === 'bigint' ? JSON.rawJSON(String(entry)) : entry, 2) + '\n';
async function outcome<Result>(operation: () => Result) {
  try { return { failed: false as const, value: await operation() }; }
  catch (reason) { return { failed: true as const, reason }; }
}
async function orderedDatabaseState(database: PostgresDatabase) {
  const value = await databaseState(database);
  for (const table of nativeModel.tables) value[table.name].sort((left: Record<string, unknown>, right: Record<string, unknown>) => {
    for (const key of table.primaryKey) {
      const a = String(left[key]), b = String(right[key]); if (a < b) return -1; if (a > b) return 1;
    }
    return 0;
  });
  return value;
}

test('Folder validation retains real repository and Local prefixes across falsy operation and ordered owner cleanup failures', async (t: import('node:test').TestContext) => {
  const directory = path.join(validationOutputRoot(), 'folder-validation-failures-' + randomUUID());
  await mkdir(directory, { recursive: true });
  const reasons = [['false', false], ['zero', 0], ['empty', ''], ['null', null], ['undefined', undefined],
    ['structured-error', Object.assign(new Error('Repository operation rejected.', {
      cause: { name: 'Business cause', stack: 'Retained business stack', value: undefined },
    }), { code: 'repository-failure', status: 409, statusCode: 422,
      errors: [false, 0, '', null, undefined, new Error('Nested failure.', { cause: undefined })] })],
    ['business-object', { name: 'Business rejection', stack: 'Retained business stack', message: 'Business operation rejected.',
      code: 0, status: 422, statusCode: 409, cause: undefined, errors: [false, 0, '', null, undefined] }]] satisfies [unknown, unknown][];
  const movieType = 'MediaBrowser.Controller.Entities.Movies.Movie';
  const temporaryObjectsSql = 'SELECT oid::text,relname,relkind FROM pg_class WHERE relnamespace=pg_my_temp_schema() ORDER BY oid';
  for (const [label, reason] of reasons) await t.test(label, async subtest => {
    const context = await subject(subtest, { resolvers: [testDouble<NonNullable<NonNullable<NonNullable<Parameters<typeof subject>[1]>["resolvers"]>[0]>>({ id: 'prefix-movie', nativeTypes: { [movieType]: { isFolder: false } },
      resolveDirectory({ candidate }: { candidate: unknown }) { return { nativeType: movieType, primary: candidate, consumedPaths: [candidate],
        draft: { Name: 'Film', IsFolder: false, MediaType: 'Video', data: {} } }; } })] });
    const { database, library, linkedChildren } = context.fixture;
    const ownerScopesSql = `SELECT scope_id::text AS id FROM ${quoteIdentifier(linkedChildren.schemaName)}.item_states
      UNION SELECT scope_id::text AS id FROM ${quoteIdentifier(linkedChildren.schemaName)}.item_cohorts ORDER BY id`;
    const row = await createFolderOwner(context), creator = library.itemCreation;
    const source = path.join(context.fixture.stateRoot, 'operation-source.bin');
    const witness = path.join(context.fixture.stateRoot, 'metadata-prefix.bin');
    const original = Buffer.from('Original Local source bytes\0資料 survive failed validation.\n');
    await testFileSystem.writeFile(source, original);
    const initialReport = { schemaVersion: 1, scope: label, expected: failureObservation(reason), cases: [] as Array<{ stage: string; cleanup: boolean; }>, comparisonsCompleted: false,
      consumer: 'Folder validation component errors and SQL reconciliation ownership; HTTP is not exercised.',
      serialization: 'JSON omits own undefined fields and converts undefined array entries to null; original reason, own cause presence and ordered errors are compared in process. Raw inspections retain undefined.',
      actualPostgres: true, actualLocal: true, actualNativeExecuted: false, phaseAcceptance: false, releaseAcceptance: false };
    const report: typeof initialReport & {
      original?: { local: { bytes: number; sha256: string; base64: string; }; media: { bytes: number; sha256: string; base64: string; }; };
      failure?: ReturnType<typeof failureObservation>;
    } = initialReport;
    const publishReport = async () => {
      await writeFile(path.join(directory, label + '.json'), json(report), { flag: 'wx' });
      await writeFile(path.join(directory, label + '.txt'), rawInspection(report) + '\n', { flag: 'wx' });
      subtest.diagnostic(json({ report: path.join(directory, label + '.json') }));
    };
    let comparisonFailed = false, comparisonFailure;
    try {
      const readMedia = async () => {
        const handle = await context.fixture.vfs.openRead('/discovery-write/discovery/Film/Film.mkv');
        try { const chunks: Array<Buffer<ArrayBuffer>> = []; for await (const chunk of handle.stream) chunks.push(Buffer.from(chunk)); return Buffer.concat(chunks); }
        finally { await handle.close(); }
      };
      const media = await readMedia(); report.original = { local: fileObservation(await testFileSystem.readFile(source)), media: fileObservation(media) };
      for (const stage of ['repository', 'child-metadata'] as const) for (const cleanup of [false, true]) {
        const initialRecord = { stage, cleanup };
        const record: typeof initialRecord & {
          before?: Awaited<ReturnType<typeof orderedDatabaseState>>;
          ownerScopesBefore?: import('../../src/database/postgres-contracts.js').PostgresRow[];
          beforeEvents?: unknown[];
          ownerFileRelease?: ReturnType<typeof failureObservation>;
          fixtureFileRelease?: unknown;
          completedFlushFailure?: ReturnType<typeof failureObservation>;
          local?: { source: ReturnType<typeof fileObservation>; prefix: ReturnType<typeof fileObservation>; fd: unknown };
          prefix?: Awaited<ReturnType<typeof orderedDatabaseState>>;
          events?: unknown[];
          ownedScopes?: import('../../src/database/postgres-contracts.js').PostgresRow[];
          temporaryObjects?: import('../../src/database/postgres-contracts.js').PostgresRow[];
          backend?: import('../../src/database/postgres-contracts.js').PostgresRow;
          scopeRelease?: { statement: string; backend: import('../../src/database/postgres-contracts.js').PostgresRow; tables: unknown; remaining: import('../../src/database/postgres-contracts.js').PostgresRow[] };
          repositoryResult?: { changed: boolean };
          children?: Array<{ Id: string; Path: string | null; Name: string | null | undefined; }>;
          outcome?: { failed: boolean; reason: ReturnType<typeof failureObservation> };
          closedLocalRead?: { failed: boolean; reason: ReturnType<typeof failureObservation> };
          afterBackend?: import('../../src/database/postgres-contracts.js').PostgresRow[];
          after?: Awaited<ReturnType<typeof orderedDatabaseState>>;
          remainingScopes?: import('../../src/database/postgres-contracts.js').PostgresRow[];
          recovery?: { result: typeof restored; database: Awaited<ReturnType<typeof orderedDatabaseState>>; events: unknown[]; source: ReturnType<typeof fileObservation>; witness: ReturnType<typeof fileObservation>; media: ReturnType<typeof fileObservation> };
        } = initialRecord; report.cases.push(record);
        const current = await creator!.getItemById(row.Id);
        current!.IsInMixedFolder = true; current!.Name = 'Curated title'; current!.Overview = 'Curated overview';
        assert.ok(current);
        await creator!.saveItems([current]);
        record.before = await orderedDatabaseState(database);
        record.ownerScopesBefore = (await database.client.query(ownerScopesSql)).rows;
        record.beforeEvents = structuredClone(context.events); context.events.length = 0;
        const load = library.load, apply = context.validation.resolvedItemLifecycle.apply;
        const scan = context.validation.metadataScanner.refreshAccessibleChildren;
        const flush = linkedChildren.flushReleases;
        const flushFailure = Object.assign(new Error('Cleanup after the actual release flush.'), {
          code: 'release-flush', status: 507, statusCode: 503, cause: 0, errors: [undefined, 'released'] });
        let captured = false, resource: ({ closed: unknown; file: unknown; fd?: number; }) & { file: { close: () => PromiseLike<unknown>; fd: undefined | number; readFile: () => PromiseLike<unknown>; stat: () => unknown } }, ownerFault = false, flushFault = false, dropFault = false, scopeQuery!: ({ session: unknown; query: unknown; } | undefined) & { session: { client: { query: unknown } } };
        const releaseFile = async (owner: boolean) => {
          if (!resource || resource.closed) return;
          await resource.file.close();
          // Observe this descriptor immediately, before another actual open can reuse it.
          let failure; try { fstatSync(resource.fd!); } catch (error) { failure = error; }
          resource.closed = true;
          const observation = failureObservation((failure as unknown[]));
          if (owner) record.ownerFileRelease = observation; else record.fixtureFileRelease = observation;
          assert.equal(failureProperty(failure, 'code'), 'EBADF');
        };
        library.load = async (...args) => {
          const state = await Reflect.apply(load, library, args);
          if (!captured) {
            captured = true; const dispose = state.dispose.bind(state);
            state.dispose = async (...options) => {
              const failures = [];
              try { await dispose(...options); } catch (error) { failures.push(error); }
              try { await releaseFile(true); } catch (error) { failures.push(error); }
              if (failures.length) throw new AggregateError(failures, 'Fixture state release failed.', { cause: failures[0] });
              if (ownerFault) { ownerFault = false; flushFault = true; throw 0; }
            };
          }
          return state;
        };
        linkedChildren.flushReleases = async (...args) => {
          const result = await Reflect.apply(flush, linkedChildren, args);
          if (flushFault) { flushFault = false; record.completedFlushFailure = failureObservation((flushFailure)); throw flushFailure; }
          return result;
        };
        const rejectAfterWork = async () => {
          const sourceBytes = await testFileSystem.readFile(source);
          assert.deepEqual(sourceBytes, original);
          const prefix = Buffer.concat([sourceBytes, Buffer.from(stage + '/' + cleanup + '/' + label + '\n')]);
          await testFileSystem.writeFile(witness, prefix);
          resource = { file: await testFileSystem.open(witness, 'r'), closed: false };
          resource.fd = (fixtureValue(resource, "file", "fd") as undefined | number);
          assert.equal(fstatSync(resource.fd!).isFile(), true);
          const actual = await resource.file.readFile(); assert.deepEqual(actual, prefix);
          record.local = { source: fileObservation(sourceBytes), prefix: fileObservation(actual), fd: resource.fd };
          await writeFile(path.join(directory, label + '-' + stage + '-' + cleanup + '.bin'), actual, { flag: 'wx' });
          record.prefix = await orderedDatabaseState(database); record.events = structuredClone(context.events);
          record.ownedScopes = (await database.client.query(ownerScopesSql)).rows.filter(value => !record.ownerScopesBefore!.some((previous) => previous.id === value.id));
          const saved = record.prefix.BaseItems.find((value: { Id: unknown }) => idKey(value.Id) === idKey(row.Id));
          assert.equal(saved.IsInMixedFolder, false); assert.equal(saved.Name, 'Curated title'); assert.equal(saved.Overview, 'Curated overview');
          for (const table of nativeModel.tables) if (table.name !== 'BaseItems') assert.deepEqual(record.prefix[table.name], record.before[table.name]);
          assert.deepEqual(record.prefix.BaseItems.filter((value: { Id: unknown }) => idKey(value.Id) !== idKey(row.Id)), record.before.BaseItems.filter((value: { Id: unknown }) => idKey(value.Id) !== idKey(row.Id)));
          if (stage === 'repository') {
            const session = database.operationContext!.getStore();
            if (!session) throw new Error('The repository rejection requires its actual PostgreSQL operation owner.');
            const query = session.client.query;
            record.temporaryObjects = (await Reflect.apply(query, session.client, [temporaryObjectsSql])).rows;
            const tables = record.temporaryObjects.filter((value) => value.relkind === 'r');
            assert.ok(tables.length > 0);
            record.backend = (await Reflect.apply(query, session.client, [
              'SELECT pid,extract(epoch FROM backend_start)::text AS started FROM pg_stat_activity WHERE pid=pg_backend_pid()',
            ])).rows[0];
            if (cleanup) {
              scopeQuery = { session, query }; dropFault = true;
              session.client.query = async <Row extends object>(...args: PostgresQueryArguments) => {
                const execute = query<Row>;
                const result = await execute.call(session.client, ...args);
                const [statement] = args;
                if (dropFault && typeof statement === 'string' && statement.startsWith('DROP TABLE IF EXISTS ')
                  && tables.every(value => statement.includes(quoteIdentifier(value.relname)))) {
                  const remaining = (await Reflect.apply(query, session.client, [
                    'SELECT oid::text,relname FROM pg_class WHERE oid=ANY($1::oid[]) ORDER BY oid',
                    [record.temporaryObjects!.map((value) => value.oid)],
                  ])).rows;
                  const backend = (await Reflect.apply(query, session.client, [
                    'SELECT pid,extract(epoch FROM backend_start)::text AS started FROM pg_stat_activity WHERE pid=pg_backend_pid()',
                  ])).rows[0];
                  record.scopeRelease = { statement: typeof args[0] === 'string' ? args[0] : args[0].text, backend, tables, remaining };
                  assert.deepEqual(backend, record.backend);
                  assert.deepEqual(remaining, []);
                  dropFault = false;
                  // Reject only after this real operation owner has dropped its
                  // observed objects; relation-pool cleanup cannot consume it.
                  throw 0;
                }
                return result;
              };
            }
          } else ownerFault = cleanup;
          throw reason;
        };
        context.validation.resolvedItemLifecycle.apply = async (...args) => {
          const result = await Reflect.apply(apply, context.validation.resolvedItemLifecycle, args);
          record.repositoryResult = result;
          if (stage === 'repository') await rejectAfterWork();
          return result;
        };
        context.validation.metadataScanner.refreshAccessibleChildren = async (...args) => {
          const result = await Reflect.apply(scan, context.validation.metadataScanner, args);
          const children: Array<{ Id: string; Path: null | string; Name: undefined | null | string }> = [] as Array<{ Id: string; Path: string | null; Name: string | null | undefined; }>;
          for await (const page of args[0].pages()) for (const child of page) children.push({ Id: child.Id, Path: child.Path, Name: child.Name });
          record.children = children; assert.ok(children.some(value => idKey(value.Id) === idKey(row.Id)));
          await rejectAfterWork();
          return result;
        };
        let actual: Awaited<ReturnType<typeof outcome>>;
        try {
          actual = await outcome(() => context.validation.validateChildren(context.parent, { collectionType: 'movies' }));
          record.outcome = { failed: actual.failed, reason: failureObservation((actual.reason as unknown[])) };
        } finally {
          library.load = load; context.validation.resolvedItemLifecycle.apply = apply;
          context.validation.metadataScanner.refreshAccessibleChildren = scan;
          if (scopeQuery) scopeQuery.session.client.query = scopeQuery.query;
          linkedChildren.flushReleases = flush;
          await releaseFile(false);
        }
        assert.equal(actual.failed, true);
        assert.equal(record.repositoryResult!.changed, true);
        assert.equal(failureProperty(record.ownerFileRelease?.functional, 'code'), 'EBADF', 'The operation owner closes the real Local handle before fixture fallback.');
        const closedRead = await outcome(() => resource.file.stat());
        record.closedLocalRead = { failed: closedRead.failed, reason: failureObservation((closedRead.reason as unknown[])) };
        assert.equal(closedRead.failed, true); assert.equal((closedRead.reason as Record<string, unknown>).code, 'closed');
        if (cleanup) {
          assert.equal(ownCause((actual.reason as Record<string, unknown>)), true);
          assert.deepEqual(functionalError((actual.reason as Record<string, unknown>).cause), functionalError(reason));
          assert.deepEqual(functionalError((actual.reason as Record<string, unknown>).errors), [reason, 0, ...(stage === 'child-metadata' ? [flushFailure] : [])].map(functionalError));
          assert.equal((actual.reason as Record<string, unknown>).message, stage === 'repository' ? failureProperty(reason, 'message') ?? 'Folder validation ownership cleanup failed.' : 'Folder validation ownership cleanup failed.');
          for (const key of ['code', 'status', 'statusCode']) {
            assert.equal((actual.reason as Record<string, unknown>)[key], fixtureField(reason, key));
            assert.equal(Object.hasOwn((actual.reason as Record<string, unknown>), key), fixtureField(reason, key) !== undefined);
          }
          if (stage === 'repository') {
            assert.deepEqual(record.scopeRelease!.remaining, []);
            record.afterBackend = (await database.client.query('SELECT pid,extract(epoch FROM backend_start)::text AS started FROM pg_stat_activity WHERE pid=$1', [record.backend!.pid])).rows;
            assert.equal(record.afterBackend.some((value) => value.started === record.backend!.started), false);
          }
        } else {
          assert.equal(typeof actual.reason, typeof reason); assert.equal(ownCause((actual.reason as Record<string, unknown>)), ownCause((reason as Parameters<typeof ownCause>[0])));
          assert.deepEqual(functionalError(actual.reason), functionalError(reason));
        }
        record.after = await orderedDatabaseState(database); assert.deepEqual(record.after, record.prefix);
        record.remainingScopes = (await database.client.query(ownerScopesSql)).rows.filter(value => record.ownedScopes!.some((previous) => previous.id === value.id));
        assert.deepEqual(record.remainingScopes, [], 'Each actually observed operation relation is released before fixture cleanup.');
        assert.deepEqual(context.events, record.events);
        assert.deepEqual(await testFileSystem.readFile(source), original);
        assert.deepEqual(await testFileSystem.readFile(witness), Buffer.from(record.local!.prefix.base64, 'base64'));
        assert.deepEqual(await readMedia(), media);
        const restored = await context.validation.validateChildren(context.parent, { collectionType: 'movies' });
        record.recovery = { result: restored, database: await orderedDatabaseState(database), events: structuredClone(context.events),
          source: fileObservation(await testFileSystem.readFile(source)), witness: fileObservation(await testFileSystem.readFile(witness)),
          media: fileObservation(await readMedia()) };
        assert.deepEqual(restored.created, []);
        assert.deepEqual(restored.resolved.map(({ Id, nativeType, identityPath }) => ({ Id: idKey(Id), nativeType, identityPath })),
          [{ Id: idKey(row.Id), nativeType: movieType, identityPath: row.Path }]);
        assert.deepEqual(record.recovery.database, record.prefix);
        assert.deepEqual(record.recovery.source, record.local!.source); assert.deepEqual(record.recovery.witness, record.local!.prefix);
        assert.deepEqual(record.recovery.media, report.original.media);
      }
      report.comparisonsCompleted = true;
    } catch (failure) {
      comparisonFailed = true; comparisonFailure = failure;
      report.failure = failureObservation((failure as unknown[])); throw failure;
    } finally {
      try { await publishReport(); }
      catch (failure) {
        if (!comparisonFailed) throw failure;
        throw new AggregateError([comparisonFailure, failure], 'Folder validation comparison and report publication failed.', { cause: comparisonFailure });
      }
    }
  });
});
