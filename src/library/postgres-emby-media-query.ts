import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemPagePlan, ItemQueryOptions, ItemVisibility, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';

const containers = new Set(['series', 'season', 'musicalbum', 'musicartist', 'genre', 'musicgenre',
  'studio', 'boxset', 'playlist', 'photoalbum']);

/** An untyped ParentId is still a children query (a series returns its seasons).
 * Explicit item lists and container selectors are expanded before queue paging. */
export function projectsContainers(query: PostgresItemQuery) {
  return Boolean(query.ids?.length || query.includeitemtypes?.some(kind => containers.has(kind.toLowerCase())));
}

/** Emby Web submits both mixed selections and typed library browses. Keep the
 * source's normal access checks, then perform a second, independent visibility
 * selection on the resulting media. Never hydrate an entire album or series to
 * find a single page. */
export function buildPostgresEmbyMediaPage(database: PostgresDatabase, query: PostgresItemQuery,
  options: ItemQueryOptions & { countByType?: false }, visibility: ItemVisibility | undefined): ItemPagePlan {
  const { startindex: startIndex = 0, limit, ...roots } = query;
  const albums = options.projectedType?.ids;
  const source = buildPostgresItemPageQuery(database, roots, { ...options, includeOrdinal: true,
    projectedType: options.projectedType && { ...options.projectedType,
      ids: { text: 'SELECT "Id" FROM emby_spoken_albums', values: [] } } });
  const sql = nativeTextSql(database.schemaName);
  const items = q(database.schemaName) + '."BaseItems"';
  const links = q(database.schemaName) + '."LinkedChildren"';
  const mappings = q(database.schemaName) + '."ItemValuesMap"';
  const names = q(database.schemaName) + '."ItemValues"';
  const key = sql.guidKey;
  const kind = (alias: string) => `substring(${sql.projection(alias + '."Type"')} from '[^.]+$')`;
  const media = buildPostgresItemPageQuery(database, {
    isfolder: false, mediatypes: ['Audio', 'Video', 'Photo'],
    sortby: query.sortby?.length ? query.sortby : ['ParentIndexNumber', 'IndexNumber', 'SortName'],
    sortorder: query.sortorder,
  }, {
    userId: options.userId, visibility, includeOrdinal: true,
    itemIdsPlan: { text: 'SELECT "Id" FROM emby_members', values: [] },
  });
  const eligible = media.text.replace(/\$(\d+)/gu, (_, index: string) => `$${Number(index) + source.values.length}`);
  const values = [...source.values, ...media.values];
  const spoken = albums?.text.replace(/\$(\d+)/gu, (_, index: string) => `$${Number(index) + values.length}`);
  if (albums) values.push(...albums.values);
  const bind = (value: number) => { values.push(value); return `$${values.length}`; };
  const pageLimit = limit === undefined ? '' : ` LIMIT ${bind(limit)}`;
  const offset = startIndex ? ` OFFSET ${bind(startIndex)}` : '';
  // For mixed Ids the current Web server orders members absent from the
  // requested list first. Explicit items then follow their request order.
  const queueOrder = query.sortby?.length ? 'media_order' :
    'direct_order NULLS FIRST, root_order, link_order, media_order';
  const text = `WITH ${spoken ? `emby_spoken_albums AS (${spoken}),` : ''} emby_source AS (${source.text}),
    emby_roots AS (
      SELECT i."Id", ${key('i."Id"')} AS root_key, ${kind('i')} AS kind,
        i."CleanName", i."IsFolder", s."__ordinal" AS root_order
      FROM emby_source s JOIN ${items} i ON i."Id" = s."Id"
    ),
    emby_members AS (
      SELECT r."Id", r.root_order, NULL::bigint AS link_order, r.root_order AS direct_order
      FROM emby_roots r WHERE NOT r."IsFolder" AND r.kind <> 'Playlist'
      UNION ALL
      SELECT m."Id", r.root_order, NULL, NULL
      FROM emby_roots r JOIN ${items} m ON ${key('m."ParentId"')} = r.root_key
      WHERE (r.kind = 'MusicAlbum' AND ${kind('m')} = 'Audio')
         ${spoken ? `OR (r.kind = 'Folder' AND ${kind('m')} = 'AudioBook'
           AND r."Id" IN (SELECT "Id" FROM emby_spoken_albums))` : ''}
         OR (r.kind = 'PhotoAlbum' AND ${kind('m')} IN ('Photo', 'Video'))
      UNION ALL
      SELECT e."Id", r.root_order, NULL, NULL
      FROM emby_roots r JOIN ${items} e ON ${key('e."SeriesId"')} = r.root_key
      WHERE r.kind = 'Series' AND ${kind('e')} = 'Episode'
      UNION ALL
      SELECT e."Id", r.root_order, NULL, NULL
      FROM emby_roots r JOIN ${items} e ON ${key('COALESCE(e."SeasonId", e."ParentId")')} = r.root_key
      WHERE r.kind = 'Season' AND ${kind('e')} = 'Episode'
      UNION ALL
      SELECT l."ChildId", r.root_order, l."SortOrder", NULL
      FROM emby_roots r JOIN ${links} l ON ${key('l."ParentId"')} = r.root_key
      -- Emby expands collections by Id. A playlist is a queue only as a
      -- ParentId, where repeated occurrences must keep their original order.
      WHERE r.kind = 'BoxSet'
      UNION ALL
      SELECT m."ItemId", r.root_order, NULL, NULL
      FROM emby_roots r JOIN ${names} v ON v."CleanValue" = r."CleanName"
        JOIN ${mappings} m ON ${key('m."ItemValueId"')} = ${key('v."ItemValueId"')}
      WHERE (r.kind = 'MusicArtist' AND v."Type" IN (0, 1))
         OR (r.kind IN ('MusicGenre', 'Genre') AND v."Type" = 2)
         OR (r.kind = 'Studio' AND v."Type" = 3)
    ),
    eligible AS (${eligible}),
    members AS (
      SELECT DISTINCT ON (e."Id") e."Id", m.root_order, m.link_order,
        m.direct_order, e."__ordinal" AS media_order
      FROM eligible e JOIN emby_members m ON ${key('m."Id"')} = ${key('e."Id"')}
      ORDER BY e."Id", m.direct_order NULLS LAST, m.root_order, m.link_order
    ),
    queue AS (
      SELECT "Id", row_number() OVER (ORDER BY ${queueOrder}) AS "__ordinal" FROM members
    ),
    totals AS (SELECT count(*)::bigint AS "TotalRecordCount" FROM queue),
    windowed AS (SELECT * FROM queue ORDER BY "__ordinal"${pageLimit}${offset})
    SELECT w."Id", totals."TotalRecordCount", w."__ordinal"
    FROM totals LEFT JOIN windowed w ON TRUE ORDER BY w."__ordinal" NULLS LAST`;
  return { text, values, startIndex, limit };
}
