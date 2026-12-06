import { testDouble } from '../helpers/test-double.ts';
import { fixtureField, fixtureString, fixtureValue } from '../helpers/required-fixture.ts';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import { tableDefinition } from '../../src/database/model.js';
import { hydrateItem, userDataKeys, guidN, emptyGuid } from '../../src/sessions/user-data.js';

export const seriesUserId = 'a9400000-0000-0000-0000-000000000090';
const isEmpty = (value: undefined | string | null) => value == null || guidN(value) === emptyGuid;
const persistedId = (value: unknown) => String(value).toUpperCase();
export const blank = (table: string) => Object.fromEntries(tableDefinition(table).columns.filter(column => !column.generated)
  .map(column => [column.name, column.nullable ? null : column.clrType === 'bool' ? false
    : column.type === 'TEXT' ? '' : column.clrType === 'long' ? 0n : 0] as const));

type SeriesFixture = typeof import('./fixtures/series-reference/native.json')['raw'];
type SeriesCase = SeriesFixture['getters'][number] | SeriesFixture['parentItems'][number] |
  (SeriesFixture['ignoredAlias'] & { type: string });

const persisted = (entry: SeriesCase) => ({ ...blank('BaseItems'), Id: persistedId(entry.Id),
  Type: `MediaBrowser.Controller.Entities.${['Series', 'Season', 'Episode'].includes(entry.type) ? 'TV.' : ''}${entry.type}`,
  Name: fixtureField(entry, 'Name') ?? `${entry.type}-${fixtureField(entry, 'mode') ?? ''}`,
  SortName: fixtureField(entry, 'SortName') ?? entry.type.toLowerCase(), CleanName: entry.type.toLowerCase(),
  ParentId: isEmpty(entry.ParentId) ? null : persistedId(entry.ParentId),
  SeriesId: isEmpty(fixtureField(entry, 'SeriesId')) ? null : persistedId(fixtureField(entry, 'SeriesId')),
  SeriesName: fixtureField(entry, 'SeriesName') ?? null, ParentIndexNumber: fixtureField(entry, 'ParentIndexNumber') ?? null,
  IndexNumber: fixtureField(entry, 'IndexNumber') ?? fixtureField(entry, 'indexNumber') ?? null, IsFolder: entry.type !== 'Episode',
  MediaType: entry.type === 'Episode' ? 'Video' : 'Unknown', Data: fixtureField(entry, 'serializedData') ?? '{}' });

export async function seedSeriesReference(db: PostgresDatabase, raw: SeriesFixture) {
  await db.insert('Users', { ...blank('Users'), Id: persistedId(seriesUserId), InternalId: 90n,
    Username: 'SeriesGetterUser', NormalizedUsername: 'SERIESGETTERUSER', RowVersion: 0n });
  for (const entry of raw.parentItems) {
    await db.insert('BaseItems', persisted(entry));
    for (const [ProviderId, ProviderValue] of Object.entries(entry.ProviderIds)) {
      await db.insert('BaseItemProviders', { ItemId: persistedId(fixtureValue(entry, "Id")), ProviderId, ProviderValue });
    }
  }
  for (const entry of [raw.getters[0], raw.getters[6], { ...raw.ignoredAlias, type: 'Episode' as const }]) {
    await db.insert('BaseItems', persisted(entry));
    const keys = new Set<string>([entry.Id, ...raw.getters.filter(row => row.type === entry.type).flatMap(row => row.userDataKeys),
      fixtureValue(entry, "type") === 'Episode' ? 'serialized-fake-key001002' : 'serialized-fake-key000']);
    const suffix = fixtureValue(entry, "type") === 'Episode' ? '001002' : '000';
    for (const parent of raw.parentItems.filter((parent) => fixtureValue(parent, "type") === 'Series')) {
      keys.add(fixtureString(parent, 'ProviderIds', 'Tvdb') + suffix);
      keys.add(parent.Id + suffix);
    }
    let index = 0;
    for (const CustomDataKey of keys) await db.insert('UserData', { ...blank('UserData'),
      ItemId: persistedId(fixtureValue(entry, "Id")), UserId: persistedId(seriesUserId), CustomDataKey, PlayCount: ++index,
      PlaybackPositionTicks: BigInt(index) * 10000000n, Played: false, IsFavorite: index % 2 === 0 });
    for (const ParentItemId of [fixtureValue(raw.parentItems[1], "Id"), fixtureValue(raw.parentItems[0], "Id")]) {
      await db.insert('AncestorIds', { ItemId: persistedId(fixtureValue(entry, "Id")), ParentItemId: persistedId(ParentItemId) });
    }
  }
}

export async function setSeriesCase(db: PostgresDatabase, entry: SeriesCase) {
  const row = persisted(entry);
  await db.update('BaseItems', { Id: persistedId(entry.Id!) }, { ParentId: row.ParentId, SeriesId: row.SeriesId,
    ParentIndexNumber: row.ParentIndexNumber, IndexNumber: row.IndexNumber, SeriesName: row.SeriesName,
    Data: fixtureField(entry, 'serializedData') ?? JSON.stringify({ SeriesName: fixtureField(entry, 'SeriesName') ?? '' }) });
  return hydrateItem(db, (await db.rows('BaseItems', { where: { Id: persistedId(entry.Id!) } }))[0]);
}

export async function observeInitialUserData(db: PostgresDatabase, raw: SeriesFixture) {
  const output: Array<{ type: unknown; mode: unknown; input: { SeriesId: unknown; type: unknown; mode: unknown; userDataKeys: unknown; }; persistedKeys: string[]; domainKeys: string[]; expectedKeys: unknown; persistedEqual: boolean; domainEqual: boolean }> = [];
  for (const entry of raw.getters) {
    const hydrated = await setSeriesCase(db, entry);
    const plain = { ...hydrated, SeriesId: (entry.SeriesId as undefined | null | string) };
    const persistedKeys = await userDataKeys(db, hydrated!), domainKeys = await userDataKeys(db, testDouble<NonNullable<Parameters<typeof userDataKeys>[1]>>(plain));
    output.push({ type: entry.type, mode: entry.mode, input: entry,
      persistedKeys, domainKeys, expectedKeys: entry.userDataKeys,
      persistedEqual: JSON.stringify(persistedKeys) === JSON.stringify(entry.userDataKeys),
      domainEqual: JSON.stringify(domainKeys) === JSON.stringify(entry.userDataKeys) });
  }
  const alias = { ...raw.ignoredAlias, type: 'Episode' as const };
  const hydrated = await setSeriesCase(db, alias);
  const keys = await userDataKeys(db, hydrated!);
  return { output, ignoredAlias: { keys, expectedKeys: fixtureValue(alias, "userDataKeys"),
    equal: JSON.stringify(keys) === JSON.stringify(fixtureValue(alias, "userDataKeys")), hydrated },
    differing: output.filter(entry => !entry.persistedEqual || !entry.domainEqual).length +
      (JSON.stringify(keys) === JSON.stringify(fixtureValue(alias, "userDataKeys")) ? 0 : 1) };
}
