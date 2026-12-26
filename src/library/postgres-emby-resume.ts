import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { buildPostgresItemPageQuery, nativeDateTextKey } from '../database/postgres-item-query.js';
import type { ItemPagePlan, ItemQueryScope, ItemVisibility, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import { postgresAliasedVersionFamilyKey } from '../database/postgres-query-expressions.js';
import type { PostgresDatabase } from '../database/postgres.js';
import { preferredAudioData } from './postgres-emby-continuation.js';
import { embySeriesOrder, standaloneSpecial } from './postgres-emby-episode-window.js';
import { embySpokenAlbumPlan } from './postgres-emby-spoken.js';
import { preferredEpisodeDataJoin } from './postgres-next-up-query.js';
import { idKey } from './records.js';

type Options = { userId: string; scope: ItemQueryScope; visibility: ItemVisibility; activeItemIds: readonly unknown[];
  includeNextUp: boolean; excludedSearchRoots?: readonly string[] };

// A home card represents one series, one spoken album, or one partially
// played file. The details endpoint for a specific parent returns a queue
// instead. Never cut the candidate list at the requested card count.
export function buildEmbyResumePage(db: PostgresDatabase, query: PostgresItemQuery,
  { userId, scope, visibility, activeItemIds, includeNextUp, excludedSearchRoots }: Options): ItemPagePlan {
  const { limit, startindex: startIndex = 0, ...filters } = query;
  const types = filters.includeitemtypes ?? [], media = filters.mediatypes ?? [];
  const episodes = includeNextUp && (media.length === 1 && media[0] === 'Video'
    || types.includes('Episode') && !types.includes('Audio'));
  const books = media.includes('Audio') || types.includes('AudioBook');
  const sql = nativeTextSql(db.schemaName);
  const items = q(db.schemaName) + '."BaseItems"';
  const data = q(db.schemaName) + '."UserData"';
  const kind = (alias: string) => `substring(${sql.projection(alias + '."Type"')} from '[^.]+$')`;
  const candidates = buildPostgresItemPageQuery(db, {
    ...filters, isfolder: false, sortby: ['ParentIndexNumber', 'IndexNumber', 'SortName'], sortorder: ['Ascending'],
  }, {
    userId, scope, visibility, excludedSearchRoots, includeOrdinal: true, includeAlternateVersions: true,
    excludeVersionFamilyIds: activeItemIds,
    itemIdsPlan: { text: 'SELECT "Id" FROM related_media', values: [] },
  });
  const values = [...candidates.values];
  const bind = (value: string | number) => { values.push(value); return '$' + values.length; };
  const user = bind(idKey(userId));
  const albums = books && embySpokenAlbumPlan(db, { userId, visibility });
  const spoken = albums && albums.text.replace(/\$(\d+)/gu, (_, index: string) => `$${Number(index) + values.length}`);
  if (albums) values.push(...albums.values);
  const history = (field: string) => episodes
    ? `CASE WHEN ${kind('i')} = 'Episode' THEN episode_data."${field}" ELSE preferred."${field}" END`
    : `preferred."${field}"`;
  const stamp = nativeDateTextKey(sql.projection(history('LastPlayedDate')));
  const page = (limit === undefined ? '' : ' LIMIT ' + bind(limit)) + (startIndex ? ' OFFSET ' + bind(startIndex) : '');
  // The initial index only narrows the rows that need a policy check. All
  // cursor positions and timestamps below come from the authorized relation.
  const text = `WITH touched AS (
    SELECT i."Id", i."ParentId", i."SeriesId", ${kind('i')} AS kind
    FROM ${data} d JOIN ${items} i ON ${sql.guidLower('i."Id"')} = ${sql.guidLower('d."ItemId"')}
    WHERE ${sql.guidKey('d."UserId"')} = ${user} AND (d."Played" OR d."PlaybackPositionTicks" > 0)
  ), ${spoken ? `spoken_albums AS (${spoken}),` : ''}
  related_media AS (
    SELECT "Id" FROM touched
    ${episodes ? `UNION ALL SELECT e."Id" FROM ${items} e WHERE ${sql.guidKey('e."SeriesId"')}
      IN (SELECT ${sql.guidKey('"SeriesId"')} FROM touched WHERE kind = 'Episode')` : ''}
    ${books ? `UNION ALL SELECT b."Id" FROM ${items} b WHERE ${sql.guidKey('b."ParentId"')}
      IN (SELECT ${sql.guidKey('"ParentId"')} FROM touched WHERE kind = 'AudioBook')` : ''}
  ), candidates AS (${candidates.text}),
  history AS (
    SELECT i."Id",
      CASE
        ${episodes ? `WHEN ${kind('i')} = 'Episode' AND i."SeriesId" IS NOT NULL THEN 'show-' || ${sql.guidKey('i."SeriesId"')}` : ''}
        ${books ? `WHEN ${kind('i')} = 'AudioBook' AND ${sql.guidKey('i."ParentId"')}
          IN (SELECT ${sql.guidKey('"Id"')} FROM spoken_albums) THEN 'book-' || ${sql.guidKey('i."ParentId"')}` : ''}
        WHEN TRUE THEN 'file-' || ${postgresAliasedVersionFamilyKey(db.schemaName, 'i')} END AS title,
      ${history('Played')} IS TRUE AS finished, ${history('PlaybackPositionTicks')} > 0 AS partial,
      ${stamp} COLLATE "C" AS last_played,
      ${episodes ? `row_number() OVER (ORDER BY ${embySeriesOrder(db, 'c."__ordinal"')})` : 'c."__ordinal"'} AS seq
    FROM candidates c JOIN ${items} i ON i."Id" = c."Id"
    ${episodes ? preferredEpisodeDataJoin(db, 'i', 'episode_data', user) : ''}
    ${preferredAudioData(db, user)}
    WHERE NOT i."IsVirtualItem" ${episodes ? `AND (${kind('i')} <> 'Episode' OR NOT ${standaloneSpecial(db, 'i')})` : ''}
  ), started AS (
    SELECT DISTINCT ON (title) title, last_played AS latest, seq AS anchor
    FROM history WHERE finished OR partial ORDER BY title, last_played DESC NULLS LAST, seq
  ), cards AS (
    SELECT DISTINCT ON (h.title) h."Id", s.latest, h.title
    FROM history h JOIN started s ON s.title = h.title
    WHERE NOT h.finished AND CASE WHEN h.title LIKE 'file-%' THEN h.partial ELSE h.seq >= s.anchor END
    ORDER BY h.title, CASE WHEN h.title LIKE 'file-%' THEN h.last_played END DESC NULLS LAST, h.seq
  ), totals AS (SELECT count(*)::bigint AS "TotalRecordCount" FROM cards),
  windowed AS (SELECT * FROM cards ORDER BY latest DESC NULLS LAST, title${page})
  SELECT w."Id", totals."TotalRecordCount" FROM totals LEFT JOIN windowed w ON TRUE
  ORDER BY w.latest DESC NULLS LAST, w.title`;
  return { text, values, startIndex, limit };
}
