import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';
import { testDouble } from '../helpers/test-double.ts';
import { testFileSystem } from '../storage/plugin-files.ts';
import { openMetadataRelations, trackMetadataContexts, attachMetadataItemCreation, closeMetadataFixture, removeMetadataTestRoot } from './relations-fixture.ts';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { quoteIdentifier, tableDefinition } from '../../src/database/model.js';
import { reattachUserData } from '../../src/metadata/persistence.js';
import { hydrateItem, userDataKeys } from '../../src/sessions/user-data.js';
import { LibraryService } from '../../src/library/library-service.js';
import { createMetadataContextLoader } from '../../src/library/metadata-context.js';
import { MetadataRefreshHost } from '../../src/metadata/refresh-host.js';
import { MetadataRegistry } from '../../src/metadata/registry.js';
import { ItemUpdateType } from '../../src/metadata/save-manager.js';

const placeholderId = '00000000-0000-0000-0000-000000000001';
const ids = {
  series: 'E7111111-1111-1111-1111-000000000001',
  season: 'E7111111-1111-1111-1111-000000000002',
  episode: 'E7111111-1111-1111-1111-000000000003',
  user: 'E7111111-1111-1111-1111-000000000004',
};
const empty = (table: string) => Object.fromEntries(tableDefinition(table).columns.filter(column => !column.generated)
  .map(column => [column.name, column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : 0] as const));
const itemRow = (Id: string, Type: string, values: { IsFolder?: boolean; ParentId?: string; SeriesId?: string; IndexNumber?: number; SeasonId?: string; ParentIndexNumber?: number } = {}) => ({ ...empty('BaseItems'), Id,
  Type: Type === 'PLACEHOLDER' ? Type : `MediaBrowser.Controller.Entities.TV.${Type}`,
  Name: Type, SortName: Type.toLowerCase(), CleanName: Type.toLowerCase(), Data: '{}', ...values });

async function fixture(t: import('node:test').TestContext) {
  const schema = `userdata_reattach_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const db = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
  const store = new DomainStore<PostgresDatabase>(db);
  t.after(async () => {
    await db.client.query(`DROP SCHEMA ${quoteIdentifier(db.schemaName)} CASCADE`);
    await db.client.query(`DROP SCHEMA ${quoteIdentifier(db.controlSchema)} CASCADE`);
    await store.close();
  });
  await db.insert('BaseItems', itemRow(placeholderId, 'PLACEHOLDER'));
  await db.insert('BaseItems', itemRow(ids.series, 'Series', { IsFolder: true }));
  await db.insert('BaseItems', itemRow(ids.season, 'Season', { IsFolder: true, ParentId: ids.series, SeriesId: ids.series, IndexNumber: 1 }));
  await db.insert('BaseItems', itemRow(ids.episode, 'Episode', {
    ParentId: ids.season, SeriesId: ids.series, SeasonId: ids.season, ParentIndexNumber: 1, IndexNumber: 2,
  }));
  for (const [ProviderId, ProviderValue] of [['Imdb', 'tt-series'], ['Tvdb', 'tvdb-series'], ['Custom', 'custom-series']] satisfies [unknown, unknown][]) {
    await db.insert('BaseItemProviders', { ItemId: ids.series, ProviderId, ProviderValue });
  }
  await db.insert('Users', { ...empty('Users'), Id: ids.user, InternalId: 71, Username: 'Fixture', NormalizedUsername: 'FIXTURE' });
  const item = await hydrateItem(db, (await db.rows('BaseItems', { where: { Id: ids.episode } }))[0]);
  const keys = await userDataKeys(db, item!);
  assert.deepEqual(keys, [
    'custom-series001002', 'tvdb-series001002', 'tt-series001002', ids.episode.toLowerCase(),
  ]);
  return { db, store, item, keys };
}

async function seedDetached(db: PostgresDatabase, keys: string[]) {
  for (const [index, CustomDataKey] of keys.entries()) await db.insert('UserData', {
    ...empty('UserData'), ItemId: placeholderId, UserId: ids.user, CustomDataKey,
    PlayCount: index + 1, PlaybackPositionTicks: BigInt(index + 1) * 9007199254740993n,
    RetentionDate: `2026-09-0${index + 1} 12:00:00`,
  });
  await db.insert('UserData', {
    ...empty('UserData'), ItemId: placeholderId, UserId: ids.user, CustomDataKey: 'unrelated',
    PlayCount: 99, PlaybackPositionTicks: 99n, RetentionDate: '2026-08-01 12:00:00',
  });
}

for (const dialect of ['postgres']) test(`${dialect}: first-refresh user data reattachment is complete and atomic`, async t => {
  await t.test('the initial save leaves rows detached; final save then reattaches in native order', async t => {
    const { db, store, keys } = await fixture(t);
    await seedDetached(db, keys);
    const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'metadata-reattach-'));
    const spoolRoot = path.join(stateRoot, 'metadata-spool'), contextLoaders: Array<{ close(): unknown }> = [];
    const linkedChildren = await openMetadataRelations(db, spoolRoot);
    const library = new LibraryService({fileSystem: testFileSystem,  store, linkedChildren, spoolRoot, programDataPath: stateRoot, serverId: 'reattach-lifecycle-test' });
    const loadContext = trackMetadataContexts(createMetadataContextLoader({fileSystem: testFileSystem,  store, library, linkedChildren, spoolRoot, vfs: testDouble<import('../../src/storage/vfs.js').VirtualFileSystem>({}), identityMap: testDouble<import('../../src/storage/identity-mapping.js').IdentityAccessMap>({}) }), contextLoaders);
    const itemCreation = attachMetadataItemCreation({ store, library, linkedChildren, loadContext });
    const registry = new MetadataRegistry(), events: string[] = [];
    registry.register(testDouble<import('../../src/metadata/registry.js').MetadataExtension<import('../../src/metadata/registry.js').MetadataProvider>>({ id: 'lifecycle', name: 'Lifecycle', providers: [{
      id: 'lifecycle', name: 'Lifecycle', kind: 'custom', itemTypes: ['Episode'],
      async fetch() {
        events.push('provider');
        assert.equal((await db.rows('UserData', { where: { ItemId: ids.episode } })).length, 0);
        assert.equal((await db.rows('UserData', { where: { ItemId: placeholderId } })).length, keys.length + 1);
        return ItemUpdateType.None;
      },
    }] }));
    const host = new MetadataRefreshHost({ registry, store, linkedChildren, loadContext, vfs: testDouble<import('../../src/storage/vfs.js').VirtualFileSystem>({}), now: () => '2026-10-04T01:02:03Z' });
    host.updates.on('ItemUpdated', () => events.push('save'));
    host.updates.on('UserDataReattached', () => events.push('reattach'));
    try {
      await host.refresh(ids.episode, { MetadataRefreshMode: 'Default', ImageRefreshMode: 'None' });
      assert.deepEqual(events, ['save', 'provider', 'save', 'reattach']);
      assert.deepEqual((await db.rows('UserData', { where: { ItemId: ids.episode } })).map(row => row.CustomDataKey), [...keys].sort());
    } finally { await closeMetadataFixture({ library, itemCreation, linkedChildren, contexts: contextLoaders,
      before: [() => host.close()], after: [() => removeMetadataTestRoot(stateRoot, 'metadata-reattach-')] }); }
  });

  await t.test('provider cancellation after the initial save does not reattach early', async t => {
    const { db, store, keys } = await fixture(t);
    await seedDetached(db, keys);
    const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'metadata-reattach-'));
    const spoolRoot = path.join(stateRoot, 'metadata-spool'), contextLoaders: Array<{ close(): unknown }> = [];
    const linkedChildren = await openMetadataRelations(db, spoolRoot);
    const library = new LibraryService({fileSystem: testFileSystem,  store, linkedChildren, spoolRoot, programDataPath: stateRoot, serverId: 'reattach-cancellation-test' });
    const loadContext = trackMetadataContexts(createMetadataContextLoader({fileSystem: testFileSystem,  store, library, linkedChildren, spoolRoot, vfs: testDouble<import('../../src/storage/vfs.js').VirtualFileSystem>({}), identityMap: testDouble<import('../../src/storage/identity-mapping.js').IdentityAccessMap>({}) }), contextLoaders);
    const itemCreation = attachMetadataItemCreation({ store, library, linkedChildren, loadContext });
    const registry = new MetadataRegistry(), events: string[] = [], controller = new AbortController();
    const expected = new Error('Injected provider cancellation');
    registry.register(testDouble<import('../../src/metadata/registry.js').MetadataExtension<import('../../src/metadata/registry.js').MetadataProvider>>({ id: 'cancel', name: 'Cancel', providers: [{
      id: 'cancel', name: 'Cancel', kind: 'custom', itemTypes: ['Episode'],
      async fetch() { events.push('provider'); controller.abort(expected); throw expected; },
    }] }));
    const host = new MetadataRefreshHost({ registry, store, linkedChildren, loadContext, vfs: testDouble<import('../../src/storage/vfs.js').VirtualFileSystem>({}) });
    host.updates.on('ItemUpdated', () => events.push('save'));
    host.updates.on('UserDataReattached', () => events.push('reattach'));
    try {
      await assert.rejects(host.refresh(ids.episode, { MetadataRefreshMode: 'Default', ImageRefreshMode: 'None', signal: controller.signal }),
        error => error === expected);
      assert.deepEqual(events, ['save', 'provider']);
      assert.equal((await db.rows('UserData', { where: { ItemId: ids.episode } })).length, 0);
      assert.equal((await db.rows('UserData', { where: { ItemId: placeholderId } })).length, keys.length + 1);
    } finally { await closeMetadataFixture({ library, itemCreation, linkedChildren, contexts: contextLoaders,
      before: [() => host.close()], after: [() => removeMetadataTestRoot(stateRoot, 'metadata-reattach-')] }); }
  });

  await t.test('moves every native key, clears retention and rehydrates the item cache', async t => {
    const { db, store, item, keys } = await fixture(t);
    await seedDetached(db, keys);
    const attached = await reattachUserData(store, item!);
    assert.deepEqual(attached.map(row => row.CustomDataKey), [...keys].sort());
    for (const [index, key] of keys.entries()) {
      const [row] = await db.rows('UserData', { where: { ItemId: ids.episode, UserId: ids.user, CustomDataKey: key } });
      assert.equal(row.RetentionDate, null); assert.equal(row.PlayCount, index + 1);
      assert.equal(row.PlaybackPositionTicks, BigInt(index + 1) * 9007199254740993n);
    }
    assert.deepEqual(item!.UserData, attached);
    const [unrelated] = await db.rows('UserData', { where: { ItemId: placeholderId, UserId: ids.user, CustomDataKey: 'unrelated' } });
    assert.equal(unrelated.RetentionDate, '2026-08-01 12:00:00');
  });

  await t.test('reconciles existing and detached rows per user without primary-key conflicts', async t => {
    const { db, store, item, keys } = await fixture(t);
    await seedDetached(db, keys);
    const conflictKey = [...keys].sort().at(-1);
    await db.insert('UserData', {
      ...empty('UserData'), ItemId: ids.episode, UserId: ids.user, CustomDataKey: conflictKey,
      PlayCount: 777, PlaybackPositionTicks: 777n,
    });
    const attached = await reattachUserData(store, item!);
    assert.deepEqual(attached.map(row => row.CustomDataKey), [...keys].sort());
    for (const key of keys) {
      const [row] = await db.rows('UserData', { where: { ItemId: ids.episode, UserId: ids.user, CustomDataKey: key } });
      assert.equal(row.RetentionDate, null);
      assert.equal(row.PlayCount, 777);
      assert.equal(row.PlaybackPositionTicks, 777n);
    }
    assert.deepEqual(item!.UserData, attached);
    const remainingPlaceholder = await db.rows('UserData', { where: { ItemId: placeholderId } });
    assert.deepEqual(remainingPlaceholder.map(row => row.CustomDataKey), ['unrelated']);
  });

  await t.test('cancels the in-flight update while another connection still holds the table lock', async t => {
    const { db, store, item, keys } = await fixture(t);
    await seedDetached(db, keys);
    const before = await db.rows('UserData');
    const table = `${quoteIdentifier(db.schemaName)}."UserData"`;
    const blocker = await db.pool.connect();
    const controller = new AbortController(), reason = new Error('Cancel blocked reattachment');
    let outcome;
    try {
      await blocker.query('BEGIN');
      await blocker.query(`LOCK TABLE ${table} IN SHARE MODE`);
      outcome = reattachUserData(store, item!, { signal: controller.signal }).then(() => null, error => error);
      const deadline = AbortSignal.timeout(10000);
      while (!(await db.client.query(`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE relation=$1::regclass
        AND mode='RowExclusiveLock' AND NOT granted) AS waiting`, [table])).rows[0].waiting) {
        await delay(20, undefined, { signal: deadline });
      }
      controller.abort(reason);
      assert.equal(await Promise.race([outcome, delay(5000, 'lock still held', { ref: false })]), reason);
    } finally {
      try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
      await outcome;
    }
    assert.deepEqual(await db.rows('UserData'), before);
    assert.deepEqual(item!.UserData, []);
  });

  for (const mode of ['cancellation', 'failure']) await t.test(`${mode} after the first migrated row rolls back every row`, async t => {
    const { db, store, item, keys } = await fixture(t);
    await seedDetached(db, keys);
    const before = await db.rows('UserData');
    const beforeUserData = item!.UserData;
    const controller = new AbortController(), expected = new Error(`Injected reattachment ${mode}`);
    let migrated = 0;
    db.queryHook = async <Row extends object>(...args: PostgresQueryArguments) => {
      const result = await db.client.query<Row>(...args);
      const text = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
      if (/UPDATE\s+"[^"]+"\."UserData"/u.test(text) && result.rowCount! > 0 && ++migrated === 1) {
        if (mode === 'cancellation') controller.abort(expected);
        else throw expected;
      }
      return result;
    };
    try {
      await assert.rejects(reattachUserData(store, item!, { signal: controller.signal }), error => error === expected);
    } finally {
      db.queryHook = null;
    }
    assert.deepEqual(await db.rows('UserData'), before);
    assert.equal(item!.UserData, beforeUserData);
    assert.deepEqual(item!.UserData, []);
  });
});
