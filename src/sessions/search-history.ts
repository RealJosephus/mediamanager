import { nativeGuid, domainError } from '../users/native.js';
import { isNotFound } from './user-data-contracts.js';
import type { PostgresTableReader } from '../database/query-contracts.js';
import type { DisplayPreferenceTables, UserSnapshot } from '../users/user-contracts.js';

export const searchHistoryClient = 'emby-search-history';
export const searchHistoryKey = 'DateLastSearched';

type HistoryTable = 'CustomItemDisplayPreferences';
type HistoryOwner = {
  UserId: string;
  Client: typeof searchHistoryClient;
  Key: typeof searchHistoryKey;
};
type HistoryKey = HistoryOwner & {
  ItemId: string;
};

interface SearchHistoryWriteDatabase extends PostgresTableReader<Pick<DisplayPreferenceTables, HistoryTable>> {
  update(table: HistoryTable, where: { Id: number }, changes: { Value: string }): Promise<unknown>;
  insert(table: HistoryTable, row: HistoryKey & { Value: string }): Promise<unknown>;
}

interface MarkSearchOptions<User, Item, Database> {
  users: { getUser(id: string): Promise<User | null | undefined> };
  library: { getItemRecord(id: string, options: { user: User }): Promise<Item> };
  userData: { mutate(id: string, item: Item, operation: (data: unknown, database: Database) => Promise<void>,
    reason: 'UpdateUserData'): Promise<unknown> };
}

interface SearchHistoryDeleteDatabase {
  deleteWhere(table: HistoryTable, where: HistoryOwner): Promise<unknown>;
}

interface ClearSearchOptions<Database> {
  store: { transaction(operation: (database: Database) => Promise<void>): Promise<unknown> };
  users: { loadUser(database: Database, userId: string): Promise<UserSnapshot | null> };
}

export async function markSearchedItems<User extends object, Item extends { Id: string }, Database extends SearchHistoryWriteDatabase>(
  { users, library, userData }: MarkSearchOptions<User, Item, Database>, userId: string, ids: readonly string[],
  { clock = () => Date.now() }: { clock?: () => number } = {}) {
  const owner = nativeGuid(userId);
  const user = await users.getUser(owner);
  if (!user) throw domainError(500, 'Object reference not set to an instance of an object.');
  for (const id of [...new Set(ids.map(nativeGuid))]) {
    let item;
    try { item = await library.getItemRecord(id, { user }); }
    catch (error) { if (isNotFound(error)) continue; throw error; }
    await userData.mutate(owner, item, async (_data, database) => {
      const where: HistoryKey = { UserId: owner, ItemId: nativeGuid(item.Id), Client: searchHistoryClient, Key: searchHistoryKey };
      const current = (await database.rows('CustomItemDisplayPreferences', { where, columns: ['Id'], limit: 1 }))[0];
      // Emby stores DateLastSearchedInt in whole Unix seconds. WasSearched is
      // not bound by the marking action; every submitted existing item is set.
      const Value = String(Math.floor(clock() / 1000));
      if (current) await database.update('CustomItemDisplayPreferences', { Id: current.Id }, { Value });
      else await database.insert('CustomItemDisplayPreferences', { ...where, Value });
    }, 'UpdateUserData');
  }
}

export async function clearSearchHistory<Database extends SearchHistoryDeleteDatabase>(
  { store, users }: ClearSearchOptions<Database>, userId: string, verify?: (owner: UserSnapshot | null) => Promise<void>) {
  const UserId = nativeGuid(userId);
  await store.transaction(async database => {
    const owner = await users.loadUser(database, UserId);
    await verify?.(owner);
    if (!owner) throw domainError(500, 'Object reference not set to an instance of an object.');
    await database.deleteWhere('CustomItemDisplayPreferences', { UserId, Client: searchHistoryClient, Key: searchHistoryKey });
  });
}
