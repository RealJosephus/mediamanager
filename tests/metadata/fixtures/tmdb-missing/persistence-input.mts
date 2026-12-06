import assert from 'node:assert/strict';
import type { PostgresDatabase } from '../../../../src/database/postgres.js';
import type { PostgresRow } from '../../../../src/database/postgres-contracts.js';
import { postgresTestRow } from '../../../database/postgres-fixture.ts';

const names = ['series', 'season', 'episode', 'child', 'owned', 'grandchild', 'associated', 'outside',
  'user', 'person', 'sharedPerson', 'orphanPerson', 'value', 'unusedValue'] as const;
type FixtureIdentity = (typeof names)[number];

export const persistenceIds = Object.fromEntries(names.map((name, index) =>
  [name, `F3333333-3333-3333-3333-${String(index + 1).padStart(12, '0')}`])) as Record<FixtureIdentity, string>;
export const placeholderId = '00000000-0000-0000-0000-000000000001';

export async function seedPersistence(db: Pick<PostgresDatabase, 'insert'>) {
  const ids = persistenceIds;
  const entries: readonly (readonly [FixtureIdentity, string, PostgresRow])[] = [
    ['series', 'Series', {}], ['season', 'Season', { ParentId: ids.series }],
    ['episode', 'Episode', { ParentId: ids.season, IsVirtualItem: true }],
    ['child', 'Episode', { ParentId: ids.episode }], ['owned', 'Folder', { OwnerId: ids.episode }],
    ['grandchild', 'Episode', { ParentId: ids.owned }], ['associated', 'Episode', {}], ['outside', 'Episode', {}],
  ];
  for (const [name, type, values] of entries) await db.insert('BaseItems', postgresTestRow('BaseItems', { Id: ids[name], Name: name,
    SortName: name, IsFolder: ['Series', 'Season', 'Folder'].includes(type), Data: '{}',
    Type: `MediaBrowser.Controller.Entities.${type === 'Folder' ? '' : 'TV.'}${type}`, ...values }));
  await db.insert('BaseItems', postgresTestRow('BaseItems', { Id: placeholderId, Type: 'PLACEHOLDER', Name: 'PLACEHOLDER' }));
  await db.insert('BaseItemProviders', { ItemId: ids.episode, ProviderId: 'Tmdb', ProviderValue: '101' });
  await db.insert('AncestorIds', { ItemId: ids.episode, ParentItemId: ids.series });
  await db.insert('AncestorIds', { ItemId: ids.child, ParentItemId: ids.episode });
  await db.insert('AncestorIds', { ItemId: ids.outside, ParentItemId: ids.series });
  await db.insert('LinkedChildren', { ParentId: ids.episode, ChildId: ids.associated, ChildType: 0, SortOrder: 0 });
  await db.insert('LinkedChildren', { ParentId: ids.series, ChildId: ids.episode, ChildType: 0, SortOrder: 0 });
  await db.insert('Users', postgresTestRow('Users', { Id: ids.user, InternalId: 1, Username: 'Fixture', NormalizedUsername: 'FIXTURE' }));
  for (const [ItemId, CustomDataKey, LastPlayedDate, PlayCount, position] of [
    [ids.episode, 'shared', '2026-09-01 00:00:00', 3, 9007199254740993n],
    [ids.child, 'shared', '2026-09-02 00:00:00', 1, 9007199254740995n],
    [ids.owned, 'shared', '2026-09-02 00:00:00', 8, 9007199254740997n],
    [placeholderId, 'shared', '2026-09-03 00:00:00', 99, 99n],
    [ids.episode, 'unique', null, 2, 33n], [placeholderId, 'unrelated', null, 4, 44n],
  ]) await db.insert('UserData', postgresTestRow('UserData', { ItemId, UserId: ids.user, CustomDataKey, LastPlayedDate,
    PlayCount, PlaybackPositionTicks: position, IsFavorite: true, Played: true }));
  for (const name of ['person', 'sharedPerson', 'orphanPerson'] as const) await db.insert('Peoples', postgresTestRow('Peoples', { Id: ids[name], Name: name }));
  for (const [name, ItemId] of [['person', ids.episode], ['sharedPerson', ids.episode], ['sharedPerson', ids.associated]] as const) {
    await db.insert('PeopleBaseItemMap', postgresTestRow('PeopleBaseItemMap', { ItemId, PeopleId: ids[name], Role: 'role' }));
  }
  for (const name of ['value', 'unusedValue'] as const) await db.insert('ItemValues', postgresTestRow('ItemValues', { ItemValueId: ids[name], Type: 2,
    Value: name, CleanValue: name }));
  await db.insert('ItemValuesMap', { ItemId: ids.episode, ItemValueId: ids.value });
  // These four tables deliberately have no BaseItems FK; native deletion
  // explicitly removes related rows while retaining association-only targets.
  for (const [index, ItemId] of [ids.episode, ids.child, ids.owned, ids.associated].entries()) {
    await db.insert('CustomItemDisplayPreferences', postgresTestRow('CustomItemDisplayPreferences', { Id: index + 1,
      ItemId, UserId: ids.user, Client: 'Fixture', Key: 'Layout', Value: 'List' }));
    await db.insert('ItemDisplayPreferences', postgresTestRow('ItemDisplayPreferences', { Id: index + 1,
      ItemId, UserId: ids.user, Client: 'Fixture', SortBy: 'Name', RememberSorting: true }));
    await db.insert('MediaSegments', postgresTestRow('MediaSegments', { Id: ItemId, ItemId,
      SegmentProviderId: 'Fixture', StartTicks: 10n, EndTicks: 20n, Type: 1 }));
    await db.insert('TrickplayInfos', postgresTestRow('TrickplayInfos', { ItemId, Width: 320,
      Height: 180, TileHeight: 10, TileWidth: 10, ThumbnailCount: 1, Interval: 10000 }));
  }
}

const persistenceTables = ['BaseItems', 'AncestorIds', 'LinkedChildren', 'UserData', 'Peoples', 'PeopleBaseItemMap',
  'ItemValues', 'ItemValuesMap', 'CustomItemDisplayPreferences', 'ItemDisplayPreferences', 'MediaSegments', 'TrickplayInfos'] as const;
export async function persistenceProjection(db: Pick<PostgresDatabase, 'rows'>) {
  const result: Record<string, PostgresRow[]> = {};
  for (const table of persistenceTables) {
    if (table === 'BaseItems' || table === 'Peoples') {
      result[table] = (await db.rows(table)).map(row => ({ Id: row.Id, Name: row.Name }));
    } else if (table === 'ItemValues') {
      result[table] = (await db.rows(table)).map(row => ({ ItemValueId: row.ItemValueId, Value: row.Value }));
    } else {
      result[table] = (await db.rows(table)).map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => {
        if (typeof value === 'bigint') return [key, value.toString()];
        if (key.endsWith('Date') && value != null) {
          assert.ok(typeof value === 'string', key);
          return [key, value.replace(' ', 'T').replace(/Z?$/, 'Z')];
        }
        return [key, value];
      })));
    }
  }
  return result;
}
