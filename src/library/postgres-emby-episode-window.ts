import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import type { ItemPagePlan, ItemQueryOptions, ItemVisibility, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import type { PostgresDatabase } from '../database/postgres.js';
import { buildPostgresSeriesEpisodePageQuery, episodeVisibility, extractedInteger } from './postgres-series-episodes-query.js';
import { idKey } from './records.js';

export type EpisodeWindow = { special?: boolean; standalone?: boolean; startItemId?: string;
  series?: { id: string; key: string; seasonId?: string } };

export function standaloneSpecial(db: PostgresDatabase, alias: string) {
  return `(${alias}."ParentIndexNumber" IS NOT DISTINCT FROM 0 AND
    ${extractedInteger(db, alias, 'AirsAfterSeasonNumber')} IS NULL AND
    ${extractedInteger(db, alias, 'AirsBeforeSeasonNumber')} IS NULL)`;
}

export function embySeriesOrder(db: PostgresDatabase, fallback: string) {
  const after = extractedInteger(db, 'i', 'AirsAfterSeasonNumber');
  const before = extractedInteger(db, 'i', 'AirsBeforeSeasonNumber');
  const episode = extractedInteger(db, 'i', 'AirsBeforeEpisodeNumber');
  return `
    CASE WHEN i."ParentIndexNumber" = 0 THEN COALESCE(${after}, ${before}, 0) ELSE i."ParentIndexNumber" END,
    CASE WHEN i."ParentIndexNumber" = 0 AND ${after} IS NOT NULL THEN 1 ELSE 0 END,
    CASE WHEN i."ParentIndexNumber" = 0 AND ${before} IS NOT NULL THEN COALESCE(${episode}, 0) ELSE i."IndexNumber" END,
    i."ParentIndexNumber", i."IndexNumber", ${fallback}`;
}

// Emby Web uses Items for inline episodes, the specials rail and the
// count from the focused episode to the end of the filtered series.
export function buildEmbyEpisodeWindow(db: PostgresDatabase, query: PostgresItemQuery,
  options: ItemQueryOptions & { countByType?: false }, visibility: ItemVisibility | undefined,
  { series, special, standalone, startItemId }: EpisodeWindow): ItemPagePlan {
  const { startindex: startIndex = 0, limit, ...filters } = query;
  const items = q(db.schemaName) + '."BaseItems"';
  const sql = nativeTextSql(db.schemaName);
  const scope = series && buildPostgresSeriesEpisodePageQuery(db, {
    mode: series.seasonId ? 'season' : 'series', seriesId: series.id, seriesKey: series.key, seasonId: series.seasonId,
    includeSpecials: true, includeMissing: query.ismissing === true, groupByPresentationKey: !!options.userId,
    visibility: episodeVisibility(visibility),
  }).relation;
  const source = buildPostgresItemPageQuery(db, filters, { ...options, includeOrdinal: true,
    ...(scope && { scope: {}, itemIdsPlan: scope, visibility }) });
  const values = [...source.values];
  const bind = (value: string | number) => { values.push(value); return '$' + values.length; };
  const clauses = ['candidate."Id" IS NOT NULL'];
  if (special !== undefined || standalone !== undefined) {
    clauses.push(`substring(${sql.projection('i."Type"')} from '[^.]+$') = 'Episode'`);
    if (special !== undefined) clauses.push(`i."ParentIndexNumber" IS ${special ? 'NOT ' : ''}DISTINCT FROM 0`);
    if (standalone !== undefined) clauses.push((standalone ? '' : 'NOT ') + standaloneSpecial(db, 'i'));
  }
  // With an explicit sort the normal item query owns the order. The
  // default series order inserts a special immediately before its anchor,
  // or after the last episode of the season when only an after key exists.
  const order = !series || query.sortby?.length ? 'candidate."__ordinal"' : embySeriesOrder(db, 'candidate."__ordinal"');
  const anchor = startItemId ? `WHERE n >= (SELECT min(n) FROM numbered WHERE ${sql.guidKey('"Id"')} = ${bind(idKey(startItemId))})` : '';
  const countOnly = startItemId && limit == null;
  const pagination = (countOnly ? ' LIMIT 0' : limit == null ? '' : ' LIMIT ' + bind(limit)) +
    (startIndex ? ' OFFSET ' + bind(startIndex) : '');
  const slot = options.nativeItemsPlan ? ', candidate."__SlotKey"' : '';
  const text = `WITH root AS (${source.text}), numbered AS (
    SELECT candidate."Id"${slot}, row_number() OVER (ORDER BY ${order}) AS n
    FROM root candidate JOIN ${items} i ON i."Id" = candidate."Id"
    WHERE ${clauses.join(' AND ')}
  ), matching AS (SELECT * FROM numbered ${anchor}),
  totals AS (SELECT count(*)::bigint AS "TotalRecordCount" FROM matching),
  windowed AS (SELECT * FROM matching ORDER BY n${pagination})
  SELECT w."Id", w.n AS "__ordinal"${slot ? ', w."__SlotKey"' : ''}, totals."TotalRecordCount"
  FROM totals LEFT JOIN windowed w ON TRUE ORDER BY w.n NULLS LAST`;
  return { text, values, startIndex, limit };
}
