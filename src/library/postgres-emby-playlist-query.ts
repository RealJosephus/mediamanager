import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import { idKey, libraryError } from './records.js';
import { buildPostgresPlaylistMembers } from './postgres-playlist-query.js';
import type { PlaylistVisibility } from './postgres-playlist-query.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemPagePlan, ItemQueryOptions, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';

interface PlaylistSnapshot {
  Id: string;
  DateLastSaved: string;
}

// A receiver supplies an ordered list of occurrences rather than a stored
// playlist. Join only to the caller's visible rows, retaining repeats across
// cursor pages. The slot carries the ordinal, never an untrusted SQL value.
export function buildPostgresSessionQueuePage(db: PostgresDatabase, query: PostgresItemQuery,
  options: ItemQueryOptions & { countByType?: false }, queue: readonly { id: string }[]): ItemPagePlan {
  const items = buildPostgresItemPageQuery(db, query, { ...options, groupByPresentationKey: false,
    includeAlternateVersions: true, collapseTypes: null });
  const values = [...items.values, queue.map(entry => idKey(entry.id))];
  const key = nativeTextSql(db.schemaName).guidKey('i."Id"');
  const text = `WITH visible AS (${items.text}), entries AS (
      SELECT i."Id", e.ordinal AS "__ordinal", e.ordinal::text AS "__SlotKey"
      FROM unnest($${values.length}::text[]) WITH ORDINALITY AS e(id, ordinal)
      JOIN visible i ON ${key} = e.id
    ), totals AS (SELECT count(*)::bigint AS "TotalRecordCount" FROM entries)
    SELECT e."Id", totals."TotalRecordCount", e."__SlotKey", e."__ordinal"
    FROM totals LEFT JOIN entries e ON TRUE ORDER BY e."__ordinal" NULLS LAST`;
  return { text, values, startIndex: 0 };
}

/** Emby Web reads a playlist via Items. Apply the usual item filters, but
 * count and page stored occurrences, including repeated media identifiers.
 * The Ids lookup before removing entries must remain inside this playlist. */
export function buildPostgresEmbyPlaylistPage(db: PostgresDatabase, query: PostgresItemQuery,
  options: ItemQueryOptions & { countByType?: false }, playlist: PlaylistSnapshot,
  visibility: PlaylistVisibility | null, descending: boolean): ItemPagePlan {
  const { startindex: startIndex = 0, limit, ...filters } = query;
  const members = buildPostgresPlaylistMembers(db, playlist.Id, visibility, playlist.DateLastSaved);
  const items = buildPostgresItemPageQuery(db, filters, { ...options, groupByPresentationKey: false,
    collapseTypes: null, includeOrdinal: true });
  const selected = items.text.replace(/\$(\d+)/gu, (_, index: string) => `$${Number(index) + members.values.length}`);
  const values = [...members.values, ...items.values];
  const bind = (value: number) => { values.push(value); return `$${values.length}`; };
  const pageLimit = limit === undefined ? '' : ` LIMIT ${bind(limit)}`;
  const offset = startIndex ? ` OFFSET ${bind(startIndex)}` : '';
  const sort = query.sortby?.length ? 'i."__ordinal", ' : '';
  const direction = descending ? 'DESC' : 'ASC';
  const text = `WITH occurrences AS (${members.text}), filtered AS (${selected}),
    playlist AS (
      SELECT i."Id", m."__EntryId" AS "__SlotKey",
        row_number() OVER (ORDER BY ${sort}m."__SortOrder" ${direction}) AS "__ordinal"
      FROM occurrences m JOIN filtered i ON i."Id" = m."Id"
    ), totals AS (SELECT count(*)::bigint AS "TotalRecordCount" FROM playlist),
    windowed AS (SELECT * FROM playlist ORDER BY "__ordinal"${pageLimit}${offset})
    SELECT w."Id", totals."TotalRecordCount", w."__SlotKey", w."__ordinal"
    FROM totals LEFT JOIN windowed w ON TRUE ORDER BY w."__ordinal" NULLS LAST`;
  return { text, values, startIndex, limit };
}

/** Resolve every requested ID or reject the whole mutation. No inaccessible
 * member, unrequested playlist or stale index can serve as a write target. */
export async function resolvePlaylistRemoval(db: PostgresDatabase, playlist: PlaylistSnapshot,
  visibility: PlaylistVisibility | null, entryIds: readonly unknown[]) {
  const handles = new Set(entryIds.map(String));
  const members = buildPostgresPlaylistMembers(db, playlist.Id, visibility, playlist.DateLastSaved);
  const values = [...members.values, [...handles]];
  const result = await db.client.query<{ position: string; handle: string }>({
    text: `WITH visible AS (${members.text})
      SELECT "__SortOrder"::text AS position, "__EntryId" AS handle
      FROM visible WHERE "__EntryId" = ANY($${values.length}::text[])`, values,
  });
  for (const row of result.rows) handles.delete(row.handle);
  if (!result.rows.length || handles.size) throw libraryError(409, 'Playlist entries changed.');
  return result.rows.map(row => row.position);
}

export async function resolvePlaylistMove(db: PostgresDatabase, playlist: PlaylistSnapshot,
  visibility: PlaylistVisibility | null, entryId: unknown, newIndex: number) {
  const members = buildPostgresPlaylistMembers(db, playlist.Id, visibility, playlist.DateLastSaved);
  const values = [...members.values, String(entryId), newIndex, idKey(playlist.Id)];
  const source = '$' + (values.length - 2), destination = '$' + (values.length - 1);
  // A stored SortOrder can have gaps or be negative. Count actual rows in
  // storage, including unresolved/hidden entries, to obtain move ordinals.
  const result = await db.client.query<{ moving: string | null; target: string | null }>({
    text: `WITH visible AS (${members.text}), requested AS (
        SELECT (SELECT "__SortOrder" FROM visible WHERE "__EntryId" = ${source}) AS src,
          (SELECT "__SortOrder" FROM visible ORDER BY "__SortOrder" OFFSET ${destination}::bigint LIMIT 1) AS dst
      ), positions AS (
        SELECT "SortOrder", row_number() OVER (ORDER BY "SortOrder") AS ordinal
        FROM ${q(db.schemaName)}."LinkedChildren"
        WHERE ${nativeTextSql(db.schemaName).guidKey('"ParentId"')} = $${values.length}
      )
      SELECT (SELECT ordinal::text FROM positions WHERE "SortOrder" = requested.src) AS moving,
        (SELECT ordinal::text FROM positions WHERE "SortOrder" = requested.dst) AS target
      FROM requested`, values,
  });
  const { moving, target } = result.rows[0];
  if (moving == null) throw libraryError(409, 'Playlist entries changed.');
  if (target == null) throw libraryError(400, 'newIndex is outside the visible playlist.');
  if (moving === target) return null;
  return { movingOrdinal: BigInt(moving), insertionIndex: BigInt(target) - 1n };
}
