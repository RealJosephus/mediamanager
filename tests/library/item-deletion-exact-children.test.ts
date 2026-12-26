import { requireFixture } from '../helpers/required-fixture.ts';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import { fixtureField } from '../helpers/required-fixture.ts';

import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { ItemDeletionService } from '../../src/library/item-deletion-service.js';
import { cloneNativeItemEntity, releaseNativeItemLinks } from '../../src/library/native-item-entity.js';
import { setFolderChildren } from '../../src/library/folder-cache.js';
import { metadataEditRevision } from '../../src/metadata/edit-revision.js';
import { setupChildrenFixture, useIdentityPathReversalControl } from '../metadata/children-fixture.ts';

const options = { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES };
const parentId = 'fc1c0000-0000-0000-0000-000000000001';
const childId = 'fc1c0000-0000-0000-0000-000000000002';
const childPath = 'Z:\\ChildSelection\\ExactDeletion\\Movie.mkv';
const project = (item: import('../../src/library/library-directory-monitor.js').MonitorEventItem | { Id: unknown; Name?: unknown; Path?: unknown }) => ({ Id: item.Id, Name: item.Name, Path: item.Path });

test('reviewing a folder deletion binds the current descendant rows independently of the metadata form', options, async t => {
  const { database, library, external, removed } = await fixtureFor(t);
  const review = async () => (await library.getDeletionItem(parentId, { review: true }))?.revision;
  const before = await review(), form = await metadataEditRevision(database, parentId);
  assert.ok(before);
  assert.deepEqual(await review(), before);
  assert.equal(await database.update('BaseItems', { Id: childId }, { Name: 'New child title' }), 1n);
  const changed = await review();
  assert.ok(changed);
  assert.notDeepEqual(changed, before);
  assert.deepEqual(await metadataEditRevision(database, parentId), form);
  assert.equal(await database.update('BaseItems', { Id: childId }, { ParentId: null }), 1n);
  assert.notDeepEqual(await review(), changed);
  assert.deepEqual(external, []);
  assert.deepEqual(removed, []);
});

for (const [kind, dropStatement] of [
  ['logical items', /^DROP TABLE IF EXISTS "(mm_delete_logical_[0-9a-f]+)"/u],
  ['deletion scope', /^DROP TABLE IF EXISTS "(mm_item_delete_[0-9a-f]+_final)"/u],
] satisfies [unknown, unknown][]) test(`DeleteItem retires the physical connection when it cannot drop its ${kind} table`, options, async t => {
  const fixture = await fixtureFor(t), item = await fixture.library.itemCreation!.getItemById(childId);
  let temporary: { oid: unknown; pid: unknown }, dropFailure;
  fixture.database.queryHook = async (...args) => {
    const text = typeof args[0] === 'string' ? args[0] : args[0].text;
    const match = dropStatement.exec(text);
    if (match && !temporary) {
      [temporary] = ((await fixture.database.client.query(
        'SELECT pg_backend_pid() AS pid, to_regclass($1)::oid AS oid', [match[1]])).rows as Array<{ oid: unknown; pid: unknown; }>);
      try { await fixture.database.client.query('SELECT 1 / 0'); }
      catch (error) { dropFailure = error; throw error; }
    }
    return fixture.database.client.query(...args);
  };
  try { await assert.rejects(fixture.library.deleteItem(item, { DeleteFileLocation: false })); }
  finally { fixture.database.queryHook = null; }
  assert.equal(fixtureField(dropFailure, "code"), '22012');
  assert.ok(temporary!.oid, 'the table was present in the physical session when cleanup failed');
  const deadline = AbortSignal.timeout(5000);
  while ((await fixture.database.client.query('SELECT 1 FROM pg_stat_activity WHERE pid=$1', [temporary!.pid])).rowCount) {
    await delay(20, undefined, { signal: deadline });
  }
  assert.equal((await fixture.database.client.query('SELECT 1 FROM pg_class WHERE oid=$1', [temporary!.oid])).rowCount, 0);
  assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: childId } }), []);
  await emptyOwnedSelectionState(fixture);
});

async function fixtureFor(t: test.TestContext) {
  const fixture = await setupChildrenFixture(t);
  useIdentityPathReversalControl(fixture);
  await fixture.seed({ target: 'parent', items: [
    { key: 'parent', type: 'Folder', Id: parentId, Name: 'Parent', Path: 'Z:\\ChildSelection\\ExactDeletion' },
    { key: 'child', type: 'Movie', Id: childId, Name: 'Persisted native child', Path: childPath, parent: 'parent',
      VideoType: 'VideoFile', IsShortcut: false, IsPlaceHolder: false, AdditionalParts: [],
      LocalAlternateVersions: [], LinkedAlternateVersions: [] }
  ] });
  const external: Array<{ Id: unknown; Name: unknown; Path: unknown; phase: string; }> = [] as { Id: unknown; Name: unknown; Path: unknown; phase: string; }[], removed: Array<{ Id: unknown; Name: unknown; Path: unknown; }> = [] as { Id: unknown; Name: unknown; Path: unknown; }[];
  const externalData = {
    async deleteInternalItemFiles(item: { Id: unknown; Name?: unknown; Path?: unknown }) { external.push({ phase: 'internal', ...project(item) }); },
    async deleteItemFiles(item: { Id: unknown; Name?: unknown; Path?: unknown }) { external.push({ phase: 'external', ...project(item) }); }
  };
  fixture.library.on('ItemRemoved', (event) => removed.push(project(event.Item)));
  const deletion = new ItemDeletionService({ ...fixture, itemCreation: fixture.library.itemCreation!,
    updates: fixture.host.updates, externalData: testDouble<import('../../src/library/external-data.js').ExternalDataManager>(externalData), linkedChildReferences: { async reroute() {} }, now: () => fixture.now });
  fixture.library.itemDeletion = deletion;
  return { ...fixture, deletion, external, removed };
}

async function emptyOwnedSelectionState(fixture: { linkedChildren: { flushOwnedReleases: () => unknown; flushReleases: () => unknown; withSession: (arg: (session: { client: { query: (arg: string) => PromiseLike<{ rows: unknown[]; }> | { rows: unknown[]; }; }; }) => Promise<void>) => unknown; schemaName: string } }) {
  await fixture.linkedChildren.flushOwnedReleases();
  await fixture.linkedChildren.flushReleases();
  await fixture.linkedChildren.withSession(async (session) => {
    for (const table of ['item_states', 'item_cohorts', 'pins']) assert.equal(BigInt((((await session.client.query(
      `SELECT count(*) AS count FROM "${fixture.linkedChildren.schemaName}".${table}`)).rows[0] as Record<string, unknown>).count as Parameters<typeof BigInt>[0])), 0n, table);
  });
}

for (const cachedChildren of [false, true]) test('postgres: DeleteItem preserves '
  + (cachedChildren ? 'explicit independent Children' : 'cold repository Children')
  + ' when a different same-ID manager cache entity exists', options, async t => {
  const fixture = await fixtureFor(t), creator = fixture.library.itemCreation;
  const parent = await creator!.getItemById(parentId), cached = await creator!.getItemById(childId);
  const exact = cachedChildren ? cloneNativeItemEntity(cached) : null;
  if (exact) { exact.Name = 'Exact captured native child'; setFolderChildren(parent!, [exact]); }
  cached!.Name = 'Different manager cached child';
  cached!.Path = 'Z:\\ChildSelection\\WrongCache\\Other.mkv';
  assert.equal(creator!.getCachedItemById(childId), cached);
  const expectedChild = { Id: childId, Name: exact?.Name ?? 'Persisted native child', Path: childPath };
  // Native LibraryManager.DeleteItem (555-557, 599-602, 621-626) consumes the
  // GetRecursiveChildren result directly. It does not look these IDs up again.
  try {
    await fixture.store.run(async session => {
      const before = (await session.client.query('SELECT relname FROM pg_class WHERE relnamespace=pg_my_temp_schema() AND relkind=\'r\' ORDER BY relname')).rows;
      await fixture.library.deleteItem(parent, { DeleteFileLocation: false }, null);
      assert.deepEqual((await session.client.query('SELECT relname FROM pg_class WHERE relnamespace=pg_my_temp_schema() AND relkind=\'r\' ORDER BY relname')).rows, before);
    });
    assert.deepEqual(fixture.external, [
      { phase: 'internal', Id: parentId, Name: 'Parent', Path: parent!.Path },
      { phase: 'internal', ...expectedChild },
      { phase: 'external', Id: parentId, Name: 'Parent', Path: parent!.Path },
      { phase: 'external', ...expectedChild }
    ]);
    assert.deepEqual(fixture.removed, [expectedChild, { Id: parentId, Name: 'Parent', Path: parent!.Path }]);
    assert.deepEqual(await fixture.database.rows('BaseItems', { whereIn: { Id: [parentId, childId] } }), []);
    assert.equal(creator!.getCachedItemById(childId), null);
    await emptyOwnedSelectionState(fixture);
  } finally { if (exact) releaseNativeItemLinks(exact); await fixture.linkedChildren.flushReleases(); }
});

test('postgres: exact child selection keeps an actual SQL primary when its temporary metadata context also fails after release', options, async t => {
  const fixture = await fixtureFor(t), parent = await fixture.library.itemCreation!.getItemById(parentId);
  const originalLoader = fixture.loadContext;
  let primary: { code?: unknown }, cleanup: { code?: unknown }, disposed = 0;
  (fixture.deletion as WritableTestDouble<NonNullable<typeof fixture.deletion>>).loadContext = Object.assign(async (...args: Parameters<typeof originalLoader>) => {
    const loaded = await originalLoader(...args);
    if ((typeof args[0] === 'string' ? args[0] : requireFixture(args[0], "fixture value").Id) === childId) {
      const dispose = loaded.dispose.bind(loaded);
      loaded.dispose = async (...options) => {
        await dispose(...options); disposed += 1;
        if (!cleanup) await fixture.store.run(async session => {
          try { await session.client.query('SELECT 1 / 0'); } catch (error) { cleanup = (error as typeof cleanup); throw error; }
        });
      };
    }
    return loaded;
  }, originalLoader);
  fixture.database.queryHook = async (...args) => {
    const text = typeof args[0] === 'string' ? args[0] : args[0].text;
    const values = typeof args[0] === 'string' ? args[1] : args[0].values;
    if (!primary && /^INSERT INTO "mm_delete_logical_/u.test(text) && values?.[0] === 1n) {
      try { await fixture.database.client.query("SELECT 'invalid-integer'::integer"); }
      catch (error) { primary = (error as typeof primary); throw error; }
    }
    return fixture.database.client.query(...args);
  };
  try {
    await fixture.store.run(async session => {
      const before = (await session.client.query('SELECT relname FROM pg_class WHERE relnamespace=pg_my_temp_schema() AND relkind=\'r\' ORDER BY relname')).rows;
      await assert.rejects(fixture.library.deleteItem(parent, { DeleteFileLocation: false }, null), error => {
        assert.equal(primary?.code, '22P02'); assert.equal(cleanup?.code, '22012');
        assert.ok(error instanceof AggregateError); assert.equal(error.cause, primary);
        assert.deepEqual(error.errors, [primary, cleanup]); return true;
      });
      assert.deepEqual((await session.client.query('SELECT relname FROM pg_class WHERE relnamespace=pg_my_temp_schema() AND relkind=\'r\' ORDER BY relname')).rows, before);
    });
  } finally { fixture.database.queryHook = null; }
  assert.equal(disposed, 1);
  assert.deepEqual(fixture.external, []); assert.deepEqual(fixture.removed, []);
  assert.equal((await fixture.database.rows('BaseItems', { whereIn: { Id: [parentId, childId] } })).length, 2);
  await emptyOwnedSelectionState(fixture);
});
