import { randomUUID } from 'node:crypto';
import { nativeTextBytes, decodeNativeTextBytes } from '../database/native-text.js';
import { quoteIdentifier as q } from '../database/model.js';
import { removeDiacritics } from '../sessions/user-data.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { withCleanup } from '../core/operation-failure.js';
import { nonemptyId } from './records.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQuerySql } from '../database/postgres-item-query-contracts.js';
import type { FolderWork } from './postgres-folder-contracts.js';

type MusicGenrePage = readonly (string | null)[];
export type AppendMusicGenres = (names: MusicGenrePage) => Promise<void>;
type GenreNameSource = (append: AppendMusicGenres) => Promise<void>;
type MusicGenreLibrary = { getMusicGenre(name: string, signal?: AbortSignal): FolderWork<{ Id: string } | null | undefined> };
type MusicGenreSelection = ItemQuerySql & { readonly emptyMatchesAll: true };

/** DistinctNames preserves the first spelling, punctuation and whitespace.
 * Lookup failures are individual failures; an empty successful-ID relation
 * retains MusicManager's unrestricted random-audio selection. */
export async function withMusicGenreSelector<Result>(database: PostgresDatabase, library: MusicGenreLibrary, nameLists: GenreNameSource,
  select: (plan: MusicGenreSelection) => FolderWork<Result>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const name = q('mm_mix_genres_' + randomUUID().replaceAll('-', ''));
  const append: AppendMusicGenres = async names => {
    for (let offset = 0; offset < names.length; offset += 128) {
      signal?.throwIfAborted();
      const first = new Map<string, string | null>();
      for (const entry of names.slice(offset, offset + 128)) {
        const key = ordinalIgnoreCaseKey(removeDiacritics(entry));
        if (!first.has(key)) first.set(key, entry);
      }
      if (!first.size) continue;
      const inserted = await database.client.query<{ Key: Buffer }>({ text: `/* mix-distinct-name-page */
        INSERT INTO ${name} ("Key", "Name") SELECT * FROM unnest($1::bytea[], $2::bytea[])
        ON CONFLICT ("Key") DO NOTHING RETURNING "Key"`, values: [[...first.keys()].map(nativeTextBytes), [...first.values()].map(nativeTextBytes)], signal });
      const added = new Set(inserted.rows.map(row => decodeNativeTextBytes(row.Key))), keys: string[] = [], ids: string[] = [];
      for (const [key, value] of first) if (added.has(key)) {
        let genre: { Id: string } | null | undefined = null;
        signal?.throwIfAborted();
        try { if (typeof value === 'string') genre = await library.getMusicGenre(value, signal); } catch { /* Native per-name fallback. */ }
        signal?.throwIfAborted();
        if (genre && nonemptyId(genre.Id)) { keys.push(key); ids.push(genre.Id); }
      }
      if (keys.length) await database.client.query({ text: `UPDATE ${name} selected SET "GenreId" = value."Id"
        FROM unnest($1::bytea[], $2::bytea[]) value("Key", "Id") WHERE selected."Key" = value."Key"`, values: [keys.map(nativeTextBytes), ids.map(nativeTextBytes)], signal });
    }
  };
  return withCleanup(async () => {
    await database.client.query({ text: `CREATE TEMP TABLE ${name} ("Key" bytea PRIMARY KEY, "Name" bytea, "GenreId" bytea)`, signal });
    await nameLists(append);
    signal?.throwIfAborted();
    return await select(Object.freeze({
      text: `SELECT "GenreId" AS "Id" FROM ${name} WHERE "GenreId" IS NOT NULL`,
      values: Object.freeze([]), emptyMatchesAll: true,
    }));
  }, [() => database.client.query(`DROP TABLE IF EXISTS ${name}`)], 'Music genre selection cleanup failed.');
}
