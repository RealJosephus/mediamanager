import { nonemptyId, sameId } from './records.js';
import { nativeGuid } from '../users/native.js';
import {
  collectPostgresItemDeletionKeys,
  deletePostgresInheritedItemValueMaps,
  deletePostgresItemRows,
} from '../database/postgres-persistence-query.js';
import type { PersistenceDatabase } from '../database/postgres-persistence-query.js';
import type { PostgresStore } from '../database/query-contracts.js';

export const retainedUserDataItemId = '00000000-0000-0000-0000-000000000001';
type DeletionOptions = { now?: () => string };
type ItemPersistenceStore = Pick<PostgresStore<PersistenceDatabase>, 'transaction'>;
export async function collectItemDeletionIds(db: PersistenceDatabase, ids: readonly string[]) {
  if (!Array.isArray(ids) || !ids.length || ids.some((id: unknown) => !nonemptyId(id) || sameId(id, retainedUserDataItemId))) {
    throw new TypeError('Deletion requires nonempty item ids other than the retention placeholder.');
  }
  return new Map((await collectPostgresItemDeletionKeys(db, ids)).map(key => [key, nativeGuid(key)]));
}

export async function deleteItemsInDatabase(db: PersistenceDatabase, ids: readonly string[], { now = () => new Date().toISOString() }: DeletionOptions = {}) {
  const retentionDate = now(), related = await collectItemDeletionIds(db, ids);
  await deletePostgresItemRows(db, [...related.keys()], {
    retainedItemId: retainedUserDataItemId,
    retentionDate,
  });
  return new Set(related.keys());
}

export function deletePersistedItems(store: ItemPersistenceStore, ids: readonly string[], options?: DeletionOptions) {
  return store.transaction(db => deleteItemsInDatabase(db, ids, options));
}

// Native post-scan cleanup removes inherited tag links, retaining ItemValues.
// It has no request token and commits independently of earlier scan operations.
export function updateInheritedValues(store: ItemPersistenceStore) {
  return store.transaction(async db => {
    await deletePostgresInheritedItemValueMaps(db);
  });
}
