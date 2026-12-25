import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { buildPostgresItemPageQuery, nativeDateTextKey } from '../database/postgres-item-query.js';
import type { ItemPagePlan, ItemVisibility } from '../database/postgres-item-query-contracts.js';
import { postgresSignedPaddedInteger as padded } from '../database/postgres-query-expressions.js';
import type { PostgresDatabase } from '../database/postgres.js';
import { preferredEpisodeDataJoin } from './postgres-next-up-query.js';
import { standaloneSpecial } from './postgres-emby-episode-window.js';
import { buildPostgresSeriesEpisodePageQuery, episodeVisibility } from './postgres-series-episodes-query.js';
import { idKey } from './records.js';

type Selection = { kind: 'series'; key: string; includeSpecials: boolean }
  | { kind: 'album'; bookFolder: boolean };

type Options = { id: string; userId: string; visibility: ItemVisibility; startIndex?: number; limit?: number;
  resume?: boolean; partialOnly?: boolean };

// Use the same album artist, album, disc, track and title key as userDataKeysWithContext.
// A native import can have multiple rows for one item and user.
export function preferredAudioData(db: PostgresDatabase, user: string) {
  const sql = nativeTextSql(db.schemaName);
  const artist = `nullif(split_part(ltrim(${sql.projection('i."AlbumArtists"')}, '|'), '|', 1), '')`;
  const album = `nullif(${sql.projection('i."Album"')}, '')`;
  const name = `COALESCE(${sql.projection('i."Name"')}, '')`;
  const key = sql.fromProjection(`concat_ws('-', ${artist}, ${album}, ${padded('i."ParentIndexNumber"', 4)},
    COALESCE(${padded('i."IndexNumber"', 4)}, '') || ${name})`);
  return `LEFT JOIN LATERAL (
    SELECT data."Played", data."PlaybackPositionTicks", data."LastPlayedDate", data."PlayCount"
    FROM ${q(db.schemaName)}."UserData" data
    WHERE ${sql.guidKey('data."UserId"')} = ${user} AND ${sql.guidLower('data."ItemId"')} = ${sql.guidLower('i."Id"')}
    ORDER BY CASE WHEN data."CustomDataKey" = ${key} THEN 0
      WHEN ${sql.guidLower('data."CustomDataKey"')} = ${sql.guidLower('i."Id"')} THEN 1 ELSE 2 END, data."CustomDataKey"
    LIMIT 1
  ) preferred ON TRUE`;
}

// Emby Web uses this endpoint both for the single resume button and for a
// complete play queue. Select the authorized ordered relation first. A hidden
// episode or track must never move the cursor or contribute to the count.
export function buildEmbyContinuationPage(db: PostgresDatabase, selection: Selection, options: Options): ItemPagePlan {
  const { id, userId, visibility } = options;
  const series = selection.kind === 'series';
  const members = series
    ? buildPostgresSeriesEpisodePageQuery(db, {
      mode: 'series', seriesId: id, seriesKey: selection.key, includeSpecials: selection.includeSpecials,
      groupByPresentationKey: true, isMissing: false, visibility: episodeVisibility(visibility),
    }).relation
    : buildPostgresItemPageQuery(db, {
      includeitemtypes: [selection.bookFolder ? 'AudioBook' : 'Audio'], isfolder: false,
      sortby: ['ParentIndexNumber', 'IndexNumber', 'SortName'],
    }, { scope: { parentId: id }, userId, visibility, includeOrdinal: true });
  const sql = nativeTextSql(db.schemaName);
  const values = [...members.values];
  const bind = (value: string | number) => { values.push(value); return '$' + values.length; };
  const user = bind(idKey(userId));
  const history = series ? preferredEpisodeDataJoin(db, 'i', 'preferred', user) : preferredAudioData(db, user);
  const startIndex = Math.max(options.startIndex ?? 0, 0);
  const limit = options.limit == null ? undefined : Math.max(options.limit, 0);
  const page = (limit === undefined ? '' : ' LIMIT ' + bind(limit)) + (startIndex ? ' OFFSET ' + bind(startIndex) : '');
  // Both media types continue at the last played member, including when
  // the user has gone back to an earlier chapter. Items/Resume hides
  // completed entries after that point, while NextUp retains the full tail.
  const date = nativeDateTextKey(sql.projection('preferred."LastPlayedDate"'));
  const filter = options.partialOnly ? ' WHERE NOT h.finished AND h.partial' : options.resume ? ' WHERE NOT h.finished' : '';
  const text = `WITH members AS (${members.text}),
    history AS (
      SELECT i."Id", m.${series ? '"Ordinal"' : '"__ordinal"'} AS seq,
        preferred."Played" IS TRUE AS finished, preferred."PlaybackPositionTicks" > 0 AS partial,
        ${date} COLLATE "C" AS last_played
      FROM members m JOIN ${q(db.schemaName)}."BaseItems" i ON ${sql.guidLower('i."Id"')} = ${sql.guidLower('m."Id"')}
      ${history}
      ${series ? `WHERE NOT ${standaloneSpecial(db, 'i')}` : ''}
    ), started AS (
      SELECT seq FROM history WHERE finished OR partial ORDER BY last_played DESC NULLS LAST, seq LIMIT 1
    ), resume AS (
      SELECT min(h.seq) AS seq FROM history h JOIN started s ON h.seq >= s.seq WHERE NOT h.finished
    ), queue AS (
      SELECT h."Id", h.seq FROM history h JOIN resume r ON h.seq >= r.seq${filter}
    ), total AS (SELECT count(*)::bigint AS "TotalRecordCount" FROM queue),
    windowed AS (SELECT * FROM queue ORDER BY seq${page})
    SELECT w."Id", total."TotalRecordCount" FROM total LEFT JOIN windowed w ON TRUE ORDER BY w.seq NULLS LAST`;
  return { text, values, startIndex, limit };
}
