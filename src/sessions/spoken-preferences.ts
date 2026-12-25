import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextBytes } from '../database/native-text.js';
import type { PostgresDatabase } from '../database/postgres.js';
import { nativeGuid } from '../users/native.js';

// Emby favorites the album independently of the directory. Use the native
// per-user, per-item client namespace, keyed by the real folder so deletion,
// account removal and native database round trips retain their usual scope.
export const spokenClient = 'emby-spoken-album';
export type SpokenPreference = { favorite: boolean } | { likes: boolean | null };

export async function saveSpokenPreference(db: PostgresDatabase, user: string, folder: string, change: SpokenPreference) {
  const key = 'favorite' in change ? 'IsFavorite' : 'Likes';
  const value = 'favorite' in change ? change.favorite || null : change.likes;
  const parameters = [nativeGuid(user), nativeGuid(folder), spokenClient, key].map(item => nativeTextBytes(item));
  const table = q(db.schemaName) + '."CustomItemDisplayPreferences"';
  if (value === null) {
    await db.client.query(`DELETE FROM ${table} WHERE "UserId" = $1 AND "ItemId" = $2 AND "Client" = $3 AND "Key" = $4`,
      parameters);
    return;
  }
  await db.client.query(`INSERT INTO ${table} ("UserId", "ItemId", "Client", "Key", "Value")
    VALUES ($1, $2, $3, $4, $5) ON CONFLICT ("UserId", "ItemId", "Client", "Key")
    DO UPDATE SET "Value" = EXCLUDED."Value"`, [...parameters, nativeTextBytes(String(value))]);
}
