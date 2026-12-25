import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import type { ItemPagePlan, ItemQueryOptions, ItemQuerySql, ItemVisibility, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import type { PostgresDatabase } from '../database/postgres.js';
import { embySpokenAlbumPlan } from './postgres-emby-spoken.js';
import { idKey } from './records.js';

type Selection = {
  ids?: readonly string[] | null; excluded?: readonly string[] | null;
  folders: ReadonlyMap<string, string>; visibility?: ItemVisibility;
};

// Match only credits, tags and genres of recordings admitted to the current
// viewer. Repeating a genre on every chapter does not increase its weight.
export function similarSpokenAlbums(db: PostgresDatabase, folder: string, limit: number, excluded: readonly string[],
  access: { userId?: string; visibility?: ItemVisibility }): ItemPagePlan {
  const books = embySpokenAlbumPlan(db, access);
  const tracks = buildPostgresItemPageQuery(db, { includeitemtypes: ['AudioBook'] }, access);
  const key = nativeTextSql(db.schemaName).guidKey;
  const table = (name: string) => q(db.schemaName) + '.' + q(name);
  const members = tracks.text.replace(/\$(\d+)/gu, (_, index: string) => '$' + (books.values.length + Number(index)));
  const values = [...books.values, ...tracks.values];
  const bind = (value: unknown) => { values.push(value); return '$' + values.length; };
  const source = bind(idKey(folder));
  const text = `WITH albums AS (${books.text}), visible AS (${members}),
    attributes AS (
      SELECT DISTINCT album."Id", tag."Type", tag."CleanValue"
      FROM visible v JOIN ${table('BaseItems')} b ON b."Id" = v."Id"
      JOIN albums album ON ${key('album."Id"')} = ${key('b."ParentId"')}
      JOIN ${table('ItemValuesMap')} m ON ${key('m."ItemId"')} = ${key('b."Id"')}
      JOIN ${table('ItemValues')} tag ON ${key('tag."ItemValueId"')} = ${key('m."ItemValueId"')}
      WHERE tag."Type" IN (0, 1, 2, 4) AND tag."CleanValue" IS NOT NULL
    ), excluded AS (
      SELECT credit."Id" FROM attributes credit JOIN ${table('BaseItems')} artist
        ON artist."CleanName" = credit."CleanValue"
      WHERE credit."Type" IN (0, 1) AND ${key('artist."Id"')} = ANY(${bind(excluded.map(idKey))}::text[])
    ), overlap AS (
      SELECT candidate."Id", count(*) AS hits FROM attributes candidate JOIN attributes original
        ON original."Type" = candidate."Type" AND original."CleanValue" = candidate."CleanValue"
      WHERE ${key('original."Id"')} = ${source} GROUP BY candidate."Id"
    ), ranked AS (
      SELECT a."Id", row_number() OVER (ORDER BY o.hits DESC NULLS LAST, a.title, a."Id") AS n
      FROM albums a LEFT JOIN overlap o ON o."Id" = a."Id"
      WHERE ${key('a."Id"')} <> ${source} AND NOT EXISTS (SELECT 1 FROM excluded e WHERE e."Id" = a."Id")
    ), selected AS (SELECT * FROM ranked ORDER BY n LIMIT ${bind(Math.max(0, limit))})
    SELECT "Id", count(*) OVER () AS "TotalRecordCount" FROM selected ORDER BY n`;
  return { text, values, startIndex: 0, limit };
}

// An Emby MusicAlbum is an additional result. Folder,MusicAlbum must be
// able to return the same physical key twice, with distinct user data.
// Select both sets before assigning a single order, count and page.
export function buildSpokenPage(db: PostgresDatabase, query: PostgresItemQuery,
  options: ItemQueryOptions & { countByType?: false }, selection: Selection): ItemPagePlan {
  const { startindex: startIndex = 0, limit, sortby, sortorder, ...filters } = query;
  const { folders, ids, excluded, visibility } = selection;
  const access = { userId: options.userId ?? undefined, visibility };
  const sql = nativeTextSql(db.schemaName);
  const items = q(db.schemaName) + '."BaseItems"';
  const values: unknown[] = [];
  const bind = (value: unknown) => { values.push(value); return '$' + values.length; };
  const add = (relation: ItemQuerySql) => {
    const text = relation.text.replace(/\$(\d+)/gu, (_, index: string) => '$' + (values.length + Number(index)));
    values.push(...relation.values);
    return text;
  };
  const virtual = (ids: readonly string[]) => ids.flatMap(id => {
    const folder = folders.get(idKey(id));
    return folder ? [folder] : [];
  });
  const native = (ids: readonly string[]) => ids.filter(id => !folders.has(idKey(id)));
  const base = { ...options, projectedType: undefined, includeOrdinal: true };
  const nativeRows = ids?.length && !native(ids).length ? undefined : add(buildPostgresItemPageQuery(db, {
    ...filters, ...(ids?.length && { ids: native(ids) }), ...(excluded?.length && { excludeitemids: native(excluded) }),
  }, base));
  const albumFilters = { ...filters, includeitemtypes: ['Folder'], excludeitemtypes: undefined,
    ...(ids?.length && { ids: virtual(ids) }), excludeitemids: excluded ? virtual(excluded) : undefined };
  const matched: string[] = [];
  const { isfavorite, likes, favoriteorlikes, isplayed } = filters;
  const userFilter = isfavorite != null || likes != null || favoriteorlikes || isplayed != null;
  const albums = add(embySpokenAlbumPlan(db, access, ids?.length ? virtual(ids) : undefined, Boolean(userFilter)));
  if (userFilter && !access.userId) matched.push('FALSE');
  else {
    if (isfavorite != null) matched.push('a.favorite IS ' + (isfavorite ? 'TRUE' : 'NOT TRUE'));
    if (likes != null) matched.push('a.likes IS ' + (likes ? 'TRUE' : 'FALSE'));
    if (favoriteorlikes) matched.push('(a.favorite IS TRUE OR a.likes IS TRUE)');
    if (isplayed != null) matched.push('a.finished ' + (isplayed ? '=' : '<') + ' a.parts');
  }
  for (const key of ['isfavorite', 'likes', 'favoriteorlikes', 'isplayed'] as const) delete albumFilters[key];
  // Tags, genres and credits originate on the visible recordings. Never
  // infer a relation from another person's hidden copy of the book.
  const sound: PostgresItemQuery = { includeitemtypes: ['AudioBook'] };
  for (const key of ['artistids', 'artistcleannames', 'albumartistids', 'contributingartistids',
    'genreids', 'tagids', 'genres', 'tags'] as const) {
    if (filters[key]?.length) Object.assign(sound, { [key]: filters[key] });
    delete albumFilters[key];
  }
  const parentsOf = (tracks: PostgresItemQuery) => {
    const children = add(buildPostgresItemPageQuery(db, tracks, access));
    return `SELECT ${sql.guidKey('m."ParentId"')} FROM (${children}) c JOIN ${items} m ON m."Id" = c."Id"`;
  };
  if (Object.keys(sound).length > 1) matched.push(`${sql.guidKey('a."Id"')} IN (${parentsOf(sound)})`);
  if (filters.excludeartistids?.length) {
    const excludedArtists = parentsOf({ includeitemtypes: ['AudioBook'], artistids: filters.excludeartistids });
    matched.push(`NOT EXISTS (SELECT 1 FROM (${excludedArtists}) AS blocked(id)
      WHERE blocked.id = ${sql.guidKey('a."Id"')})`);
    delete albumFilters.excludeartistids;
  }
  const candidates = add(buildPostgresItemPageQuery(db, albumFilters, base));
  const order = add(buildPostgresItemPageQuery(db, {
    sortby: sortby?.length ? sortby : ['SortName'], sortorder,
  }, { userId: options.userId, includeOrdinal: true, includeAlternateVersions: true, includeOwnedItems: true,
    itemIdsPlan: { text: 'SELECT "Id" FROM spoken_results', values: [] } }));
  const slot = (alias: string) => options.nativeItemsPlan ? alias + '."__SlotKey"' : 'NULL::text';
  const pagination = (limit === undefined || limit < 0 ? '' : ' LIMIT ' + bind(limit)) +
    (startIndex > 0 ? ' OFFSET ' + bind(startIndex) : '');
  const text = `WITH spoken_albums AS (${albums}),
    spoken_candidates AS (${candidates}),
    spoken_results AS (
      ${nativeRows ? `SELECT n."Id", ${slot('n')} AS "__SlotKey", NULL::text AS "__Projection" FROM (${nativeRows}) n
        WHERE n."Id" IS NOT NULL UNION ALL` : ''}
      SELECT b."Id", ${slot('b')} AS "__SlotKey", 'MusicAlbum'::text AS "__Projection"
      FROM spoken_candidates b JOIN spoken_albums a ON a."Id" = b."Id"
      ${matched.length ? 'WHERE ' + matched.join(' AND ') : ''}
    ),
    spoken_order AS (${order}),
    ranked AS (
      SELECT r.*, row_number() OVER (ORDER BY o."__ordinal", r."__Projection" NULLS FIRST) AS pos
      FROM spoken_results r JOIN spoken_order o ON o."Id" = r."Id"
    ),
    totals AS (SELECT count(*)::bigint AS "TotalRecordCount" FROM ranked),
    windowed AS (SELECT * FROM ranked ORDER BY pos${pagination})
    SELECT w."Id", w."__SlotKey", w."__Projection", w.pos AS "__ordinal", totals."TotalRecordCount"
    FROM totals LEFT JOIN windowed w ON TRUE ORDER BY w.pos`;
  return { text, values, startIndex, limit };
}
