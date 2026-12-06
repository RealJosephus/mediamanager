import { testDouble, type WritableTestDouble } from '../helpers/test-double.ts';
import { fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import type { MetadataEventItem } from '../../src/metadata/update-host.js';

import { failureProperty } from '../../src/core/operation-failure.js';
import type { NativeItemRow } from '../../src/database/postgres-item-query-contracts.js';

import { failBaseItemDelete } from '../database/postgres-faults.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { setupChildrenFixture } from './children-fixture.ts';
import type { ContextLoader, LibraryContextOptions, LibraryMetadataContext, LoaderReference } from '../../src/library/metadata-context.js';
import { SeriesMetadataLifecycleHost } from '../../src/metadata/series-lifecycle-host.js';
import { MetadataRefreshHost } from '../../src/metadata/refresh-host.js';
import { afterSeriesMetadataRefresh } from '../../src/metadata/series-lifecycle.js';
import { EMPTY_ID, dateText, idKey, sameId } from '../../src/library/records.js';
import { ItemDeletionService } from '../../src/library/item-deletion-service.js';
import { LinkedChildReferenceService } from '../../src/library/linked-child-reference-service.js';
import { observeComparison } from '../comparison-observations.ts';

const root = new URL('./fixtures/series-lifecycle/', import.meta.url);
const input: typeof import('./fixtures/series-lifecycle/input.json') = JSON.parse(await readFile(new URL('input.json', root), 'utf8'));
const native = JSON.parse(await readFile(new URL('native.json', root), 'utf8')) as typeof import('./fixtures/series-lifecycle/native.json');
const expectedFor = (sample: { name: string; }) => native.results.find((result) => result.name === sample.name);
const capture = (item: MetadataEventItem) => {
  const tv = ['Season', 'Episode'].includes(item.Type!), episode = item.Type === 'Episode';
  return { id: item.Id.toLowerCase(), type: item.Type, Name: item.Name ?? null, Path: item.Path ?? null, ParentId: item.ParentId ?? EMPTY_ID,
    IndexNumber: item.IndexNumber ?? null, ParentIndexNumber: item.ParentIndexNumber ?? null, IsVirtualItem: item.IsVirtualItem ?? false,
    PresentationUniqueKey: item.PresentationUniqueKey ?? null, SeriesId: tv ? item.SeriesId ?? EMPTY_ID : null,
    SeriesName: tv ? item.SeriesName ?? null : null, SeriesPresentationUniqueKey: tv ? item.SeriesPresentationUniqueKey ?? null : null,
    SeasonId: episode ? item.SeasonId ?? EMPTY_ID : null, SeasonName: episode ? item.SeasonName ?? null : null,
    IndexNumberEnd: episode ? item.IndexNumberEnd ?? null : null, ProductionYear: item.ProductionYear ?? null,
    PremiereDate: fixtureValue(item, "PremiereDate") == null ? null : dateText(item.PremiereDate)!.replace(/\.0+Z$/, 'Z') };
};
const captureMapped = (row: NativeItemRow) => Object.fromEntries([...(['Id', 'Type', 'Name', 'IndexNumber', 'ParentId', 'SeriesId', 'SeriesName', 'SeriesPresentationUniqueKey',
  'PresentationUniqueKey', 'IsFolder', 'IsVirtualItem', 'MediaType', 'UnratedType', 'ChannelId', 'Data', 'SortName', 'CleanName', 'Genres', 'Studios', 'Tags', 'ProductionLocations'] as const)
  .map(key => [key, row[key]] as const), ...([['created', 'DateCreated'], ['modified', 'DateModified'], ['saved', 'DateLastSaved'], ['refreshed', 'DateLastRefreshed']] satisfies [unknown, unknown][])
  .map(([key, field]) => [key, row[(field as keyof typeof row)] != null] as const)]);
const compare = (actual: { calls: unknown; persisted: unknown }, expected: { calls: unknown; persisted: unknown }) => {
  assert.deepEqual(actual.calls, expected.calls);
  assert.deepEqual(actual.persisted, expected.persisted);
};

test('Series lifecycle recording binds the actual native service, entities, naming, id and mapper', async () => {
  const provenance: typeof import('./fixtures/series-lifecycle/provenance.json') = JSON.parse(await readFile(new URL('provenance.json', root), 'utf8'));
  for (const [key, file] of Object.entries({ input: 'input.json', native: 'native.json', oracle: 'Program.cs', project: 'Oracle.csproj' })) {
    assert.equal(createHash('sha256').update(await readFile(new URL(file, root))).digest('hex'), fixtureValue(provenance, "files", key, "sha256"));
  }
  assert.equal(createHash('sha256').update(await readFile(new URL('../Directory.Build.props', import.meta.url))).digest('hex'), provenance.files.buildProperties.sha256);
  assert.equal(native.inputSha256, provenance.files.input.sha256);
  assert.equal(native.candidateVerified, false); assert.equal(provenance.candidateVerified, false);
  assert.equal(input.length, 92); assert.equal(native.results.length, input.length);
  assert.equal(new Set(native.results.map((result) => result.name)).size, input.length);
  assert.deepEqual(native.results.map((result) => Boolean(result.exception)), input.map(sample => Boolean(sample.expectException)));
});

test('Series comparison detects omitted deletion, stale key and lost partial creation', () => {
  for (const name of ['duplicate virtual episode is deleted', 'grouping uses physical season over stale season id', 'new-season refresh failure retains created season'] as const) {
    const expected = requireFixture(expectedFor({ name }), name), clone = structuredClone(expected);
    const changed = { ...clone, persisted: [...clone.persisted] };
    if (name.startsWith('duplicate')) changed!.calls = [];
    else if (name.startsWith('grouping')) changed!.persisted.find((item) => item.type === 'Episode')!.SeriesPresentationUniqueKey = 'stale';
    else changed!.persisted = changed!.persisted.filter((item) => item.type !== 'Season' || item.Path);
    assert.throws(() => compare(changed!, expected!), { code: 'ERR_ASSERTION' });
  }
});

async function fixtureFor(t: import('node:test').TestContext, _dialect: string, sample: typeof input[number], { controlledRefresh = true }: { controlledRefresh?: boolean } = {}) {
  let host: InstanceType<typeof MetadataRefreshHost>;
  t.after(() => host?.close());
  const fixture = await setupChildrenFixture(t);
  fixture.library.options.programDataPath = 'Z:\\SeriesOracleState';
  fixture.configuration.PreferredMetadataLanguage = 'en';
  fixture.configuration.EnableCaseSensitiveItemIds = sample.caseSensitive ?? false;
  for (const item of sample.items.filter((item) => item.Path?.startsWith('Z:\\CHILDRENMETADATA\\'))) {
    fixture.identityMap.bind(item.Id, '/fixture/aggregate/' + item.Path!.slice('Z:\\ChildrenMetadata\\'.length).replaceAll('\\', '/'));
  }
  const loadContext: ContextLoader = Object.assign(async (reference: LoaderReference, options?: LibraryContextOptions) => {
    const loaded = await fixture.loadContext(reference, options);
    loaded.libraryOptions = { ...loaded.libraryOptions, ...sample.libraryOptions }; return loaded;
  }, fixture.loadContext);
  loadContext.withContext = async <Result>(reference: LoaderReference, options: LibraryContextOptions | undefined,
    operation: (loaded: LibraryMetadataContext) => Result | PromiseLike<Result>): Promise<Result> => {
    const loaded = await loadContext(reference, options);
    try { return await operation(loaded); } finally { await loaded.dispose(); }
  };
  host = new MetadataRefreshHost({ registry: fixture.registry, store: fixture.store, linkedChildren: fixture.linkedChildren, vfs: fixture.vfs, loadContext, now: () => fixture.now });
  const deletionServices = { ...fixture, loadContext, itemCreation: requireFixture(fixture.library.itemCreation, 'test item creation service'),
    updates: host.updates, externalData: host.externalData, now: () => fixture.now };
  fixture.library.itemDeletion = new ItemDeletionService(testDouble<NonNullable<ConstructorParameters<typeof ItemDeletionService>[0]>>({ ...deletionServices,
    linkedChildReferences: new LinkedChildReferenceService(deletionServices) }));

  const calls: Array<{ mapped?: ReturnType<typeof captureMapped>; relations?: Awaited<ReturnType<typeof relations>>; action: string; item?: ReturnType<typeof capture>; reason?: undefined | number; DeleteFileLocation?: boolean; notify?: boolean; id?: string; MetadataRefreshMode?: unknown; ImageRefreshMode?: unknown; IsAutomated?: unknown; ForceSave?: boolean; ReplaceAllMetadata?: boolean }> = [], attempts = new Map();
  const relations = async (id: string) => {
    const ancestors = await fixture.database.rows('AncestorIds', { where: { ItemId: id } }), values = await fixture.database.rows('ItemValues');
    const maps = await fixture.database.rows('ItemValuesMap', { where: { ItemId: id } });
    return { ancestorIds: ancestors.map(row => row.ParentItemId).sort(),
      inheritedTags: maps.map(row => values.find(value => idKey(value.ItemValueId) === idKey(row.ItemValueId))).filter(value => value!.Type === 6).map(value => value!.Value).sort() };
  };
  const fail = (action: string) => {
    attempts.set(action, (attempts.get(action) ?? 0) + 1);
    if (sample.failure === action && attempts.get(action) === (sample.failureAt ?? 1)) throw Object.assign(new Error('Injected ' + action + ' failure'), { code: 'io' });
  };
  const update = host.updates.update.bind(host.updates);
  host.updates.update = async (...args) => {
    fail('update'); const result = await update(...args);
    calls.findLast(call => call.action === 'update')!.relations = await relations(args[1].Item.Id);
    return result;
  };
  host.updates.on('ItemUpdated', event => calls.push({ action: 'update', item: capture(event.Item), reason: event.UpdateReason }));
  const remove = host.seriesLifecycle.remove.bind(host.seriesLifecycle);
  host.seriesLifecycle.remove = async item => {
    fail('delete'); const snapshot = capture(item);
    await remove(item); calls.push({ action: 'delete', item: snapshot, DeleteFileLocation: false, notify: false });
  };
  const create = host.seriesLifecycle.createSeason.bind(host.seriesLifecycle);
  host.seriesLifecycle.createSeason = (...args) => { fail('create'); return create(...args); };
  host.updates.on('ItemAdded', event => calls.push({ action: 'create', item: capture(event.Item) }));
  if (controlledRefresh) {
    const lifecycle = host.seriesLifecycle;
    assert.ok(lifecycle instanceof SeriesMetadataLifecycleHost, 'The fixture owns the default series lifecycle.');
    (lifecycle as WritableTestDouble<SeriesMetadataLifecycleHost>).refresh = async (id, options) => {
      const call = requireFixture(calls.findLast(call => call.action === 'create'), 'new season observation');
      call.mapped = captureMapped((await fixture.database.rows('BaseItems', { where: { Id: id } }))[0]);
      call.relations = await relations(id);
      fail('refresh'); options.signal?.throwIfAborted();
      calls.push({ action: 'refresh', id, MetadataRefreshMode: options.MetadataRefreshMode, ImageRefreshMode: options.ImageRefreshMode,
        IsAutomated: options.IsAutomated, ForceSave: options.ForceSave ?? false, ReplaceAllMetadata: options.ReplaceAllMetadata ?? false });
    };
  }
  const target = await fixture.seed(sample);
  return { ...fixture, host, target, calls };
}

for (const dialect of ['postgres'] as const) test(`${dialect}: Series lifecycle matches actual native controls and partial commits`, async t => {
  for (const sample of input) await t.test(sample.name, async t => {
    const fixture = await fixtureFor(t, dialect, sample), expected = expectedFor(sample);
    const cancellation = new AbortController(); if (sample.cancelled) cancellation.abort(Object.assign(new Error('Injected cancellation'), { code: 'cancelled' }));
    const options = { MetadataRefreshMode: 'None', ImageRefreshMode: 'None', ReplaceAllMetadata: (fixtureValue(sample, "replace") as boolean | null | undefined) ?? false, signal: cancellation.signal };
    const operation = sample.mode === 'refresh' ? () => fixture.host.refresh(fixture.target!, options)
      : async () => afterSeriesMetadataRefresh((await fixture.loadContext(fixture.target!)).item, options, fixture.host.seriesLifecycle);
    if (expected!.exception) await assert.rejects(operation, error => {
      observeComparison(t, sample.name + ' failure', { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), code: failureProperty(error, 'code'),
        status: failureProperty(error, 'status'), stack: failureProperty(error, 'stack') }, expected!.exception);
      if (sample.cancelled) { assert.equal(cancellation.signal.aborted, true); assert.equal(failureProperty(error, 'code'), 'cancelled'); }
      else if (sample.failure) assert.equal(failureProperty(error, 'code'), 'io');
      return true;
    });
    else {
      const result = await operation();
      if (sample.mode === 'refresh') {
        assert.ok(result);
        assert.equal(result.UpdateType, expected!.updateType);
      }
    }
    const persisted = (await fixture.state()).items.filter((item) => item.Type !== 'UserRootFolder').map(capture).sort((a, b) => a.id.localeCompare(b.id));
    compare({ calls: fixture.calls, persisted }, expected!);
    for (const episode of persisted.filter((item) => item.type === 'Episode' && item.SeasonId !== EMPTY_ID)) {
      if (!fixture.calls.some(call => call.action === 'update' && idKey(call.item!.id) === idKey(episode.id))) continue;
      const relations = await fixture.database.rows('AncestorIds', { where: { ItemId: episode.id } });
      const exists = (await fixture.database.rows('BaseItems', { where: { Id: episode.SeasonId } })).length;
      if (exists) assert.ok(relations.some(row => idKey(row.ParentItemId) === idKey(episode.SeasonId)));
    }
  });
});

for (const dialect of ['postgres'] as const) test(`${dialect}: created season runs real metadata host and keeps flat episode physical parent`, async t => {
  const sample = input.find(sample => sample.name === 'flat unrefreshed path resolves season first');
  const fixture = await fixtureFor(t, dialect, sample!, { controlledRefresh: false });
  const events: Array<{ name: string; id: unknown }> = []; for (const name of ['ItemAdded', 'ItemUpdated', 'ItemRemoved'] as const) fixture.library.on(name, (event: { Item: { Id: unknown } }) => events.push({ name, id: event.Item.Id }));
  await fixture.host.refresh(fixture.target!, { MetadataRefreshMode: 'None', ImageRefreshMode: 'None' });
  const state = await fixture.state(), created = state.items.find((item) => item.Type === 'Season' && item.IndexNumber === 2), episode = state.byId.get(idKey(sample!.items.find(item => item.key === 'unrefreshed')!.Id));
  assert.ok(created); assert.equal(created.Path, null); assert.equal(created.PresentationUniqueKey, sample!.items[0].PresentationUniqueKey + '-002');
  assert.equal(episode!.SeasonId, created.Id); assert.equal(episode!.ParentIndexNumber, 2); assert.equal(episode!.IndexNumber, 5);
  assert.equal(episode!.ParentId, fixture.target); assert.equal(episode!.SeasonName, 'Season 2');
  assert.equal(events[0].name, 'ItemAdded'); assert.equal(events[0].id, created.Id);
  assert.ok(events.some(event => event.name === 'ItemUpdated' && event.id === created.Id));
  assert.equal(events.at(-1)!.id, episode!.Id);
  const row = (await fixture.database.rows('BaseItems', { where: { Id: created.Id } }))[0];
  assert.ok(row.DateLastSaved); assert.equal(row.Data, null);
  const relations = await fixture.database.rows('AncestorIds', { where: { ItemId: episode!.Id } });
  assert.ok(relations.some(row => row.ParentItemId === created.Id));
});

for (const dialect of ['postgres']) test(`${dialect}: obsolete cleanup retains linked targets and rolls back failed SQL deletion`, async t => {
  const sample = structuredClone(input.find(sample => sample.name === 'duplicate virtual episode is deleted'));
  const virtual = sample!.items.find(item => item.key === 'duplicate'), physical = sample!.items.find(item => item.key === 'episode');
  const fixture = await fixtureFor(t, dialect, sample!), db = fixture.database;
  await db.insert('LinkedChildren', { ParentId: virtual!.Id, ChildId: physical!.Id, ChildType: 0, SortOrder: 0 });
  const before = await db.rows('BaseItems'), links = await db.rows('LinkedChildren'), removed: string[] = [];
  fixture.library.on('ItemRemoved', event => removed.push(event.Item.Id));
  const restoreDelete = await failBaseItemDelete(db, virtual!.Id, 'Injected SQL delete failure');
  try {
    await assert.rejects(fixture.host.refresh(fixture.target!, { MetadataRefreshMode: 'None', ImageRefreshMode: 'None' }), /Injected SQL delete failure/);
    assert.deepEqual(await db.rows('BaseItems'), before); assert.deepEqual(await db.rows('LinkedChildren'), links); assert.deepEqual(removed, []);
  } finally { await restoreDelete(); }
  await fixture.host.refresh(fixture.target!, { MetadataRefreshMode: 'None', ImageRefreshMode: 'None' });
  assert.deepEqual(removed, [virtual!.Id]); assert.equal((await db.rows('BaseItems', { where: { Id: physical!.Id } })).length, 1);
  assert.equal((await db.rows('BaseItems', { where: { Id: virtual!.Id } })).length, 0);
  assert.deepEqual(await db.rows('LinkedChildren'), []);
  // Deletion has no source-file write; unrelated technical relations remain.
  for (const table of ['BaseItemProviders', 'MediaStreamInfos', 'KeyframeData', 'MediaSegments', 'TrickplayInfos']) assert.deepEqual(await db.rows(table), []);
});

test('postgres: a failed series selection cleanup preserves the deletion error and discards its connection', async t => {
  const sample = input.find(sample => sample.name === 'duplicate virtual episode is deleted');
  const fixture = await fixtureFor(t, 'postgres', sample!), db = fixture.database;
  const deletion = Object.assign(new Error('Controlled episode deletion failure'), { code: 'io' });
  const cleanup = new Error('Controlled selection cleanup failure');
  fixture.host.seriesLifecycle.remove = async () => { throw deletion; };
  let discarded: undefined | import('../../src/database/postgres.js').PostgresDatabase;
  db.queryHook = async (...args) => {
    const sql = typeof args[0] === 'string' ? args[0] : args[0].text;
    if (sql.startsWith('DROP TABLE IF EXISTS pg_temp."mm_tv_selected_')) {
      discarded = db.operationContext!.getStore();
      throw cleanup;
    }
    return db.client.query(...args);
  };
  try {
    await assert.rejects(fixture.host.refresh(fixture.target!, { MetadataRefreshMode: 'None', ImageRefreshMode: 'None' }), error => {
      assert.equal(failureProperty(error, 'cause'), deletion);
      assert.equal(failureProperty(error, 'code'), deletion.code);
      assert.deepEqual(failureProperty(error, 'errors'), [deletion, cleanup]);
      return true;
    });
  } finally { db.queryHook = null; }
  assert.equal(discarded?.connectionReleaseError, cleanup);
  assert.equal(discarded.connectionActive, false);
  await db.preflight();
});

for (const concurrentEdit of [false, true]) test(`postgres: live series refresh ${concurrentEdit ? 'rejects a repository edit during season saves' : 'retains its draft through season saves'}`, async t => {
  const sample = structuredClone(input.find(sample => sample.name === 'refresh unchanged physical hierarchy'));
  const season = sample!.items.find(item => item.key === 'season');
  season!.IndexNumber = null;
  const fixture = await fixtureFor(t, 'postgres', sample!), db = fixture.database;
  const series = await fixture.library.itemCreation!.getItemById(fixture.target);
  series!.Overview = 'Live series overview';
  const options = { MetadataRefreshMode: 'None', ImageRefreshMode: 'None', ForceSave: true };
  if (concurrentEdit) {
    const update = fixture.host.seriesLifecycle.update.bind(fixture.host.seriesLifecycle);
    fixture.host.seriesLifecycle.update = async (item, ...args) => {
      const result = await update(item, ...args);
      if (sameId(item.Id, season!.Id)) await db.update('BaseItems', { Id: series!.Id }, { Overview: 'Concurrent series edit' });
      return result;
    };
    await assert.rejects(fixture.host.refreshLiveItem(series!, options), { code: 'metadata-conflict', status: 409 });
  } else {
    const result = await fixture.host.refreshLiveItem(series!, options);
    assert.equal(result.Item, series);
  }
  const [storedSeries] = await db.rows('BaseItems', { where: { Id: series!.Id } });
  const [storedSeason] = await db.rows('BaseItems', { where: { Id: season!.Id } });
  assert.equal(storedSeries.Overview, concurrentEdit ? 'Concurrent series edit' : 'Live series overview');
  assert.equal(storedSeason.IndexNumber, 1);
});
