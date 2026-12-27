import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { decodeNativeTextBytes, nativeTextBytes } from '../database/native-text.js';
import { buildPostgresItemPageQuery, queryPostgresItemPage } from '../database/postgres-item-query.js';
import { cleanValue, idKey, NAME_TYPES, repositoryCleanName } from './records.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQueryScope, ItemQuerySql, ItemVisibility, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';

const valueTypes = Object.freeze({ Studio: [3], Genre: [2], MusicGenre: [2], MusicArtist: [0, 1] });
const countedTypes = Object.freeze({ Movie: 'MovieCount', Series: 'SeriesCount', Episode: 'EpisodeCount',
  MusicArtist: 'ArtistCount', LiveTvProgram: 'ProgramCount', Trailer: 'TrailerCount', Audio: 'SongCount',
  MusicAlbum: 'AlbumCount', MusicVideo: 'MusicVideoCount', BoxSet: 'BoxSetCount', Book: 'BookCount' });
const publicCounts = Object.values(countedTypes).filter(name => !['BoxSetCount', 'BookCount'].includes(name));
type NamedValueKind = keyof typeof valueTypes;
type NamedIdRow = { Id: Buffer };
type NamedPageRow = { Id: Buffer | null; Total: bigint };
type NamedAccessOptions = { kind?: string; scope?: ItemQueryScope; userId?: string | null; visibility?: ItemVisibility | null;
  excludedSearchRoots?: readonly string[];
  itemValueTypes?: readonly number[] };
type NamedPageOptions = NamedAccessOptions & { mediaQuery?: PostgresItemQuery; nameQuery?: PostgresItemQuery;
  topParentIds?: readonly string[]; startIndex?: number; limit?: number; mediaItemIdsPlan?: ItemQuerySql | null;
  enableTotalRecordCount?: boolean };
type NamedCountOptions = NamedAccessOptions & { ids?: readonly string[]; query?: PostgresItemQuery; includeEmpty?: boolean };
type NamedItemCounts = Record<string, number> & { ChildCount: number };
type CountRow = NamedIdRow & Record<(typeof countedTypes)[keyof typeof countedTypes], bigint>;

const leaf = (sql: ReturnType<typeof nativeTextSql>, alias: string) => `substring(${sql.projection(`${alias}."Type"`)} from '[^.]+$')`;
const int32 = (expression: string) => `(((((${expression})::bigint + 2147483648) % 4294967296 + 4294967296) % 4294967296) - 2147483648)`;

/** Year.GetTaggedItems uses Int32.TryParse(NumberStyles.Integer, InvariantCulture).
 * Accept signs, integer ASCII whitespace and final NULs, but never overflow. */
export function yearNameSql(sql: ReturnType<typeof nativeTextSql>, name: string) {
  const text = `btrim(regexp_replace(${sql.projection(name)}, '(' || chr(1) || '0)*$', ''),
    chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || ' ')`;
  return sql.safeInt32(sql.fromProjection(text));
}

function isNamedValueKind(kind: string | undefined): kind is NamedValueKind {
  return kind !== undefined && Object.hasOwn(valueTypes, kind);
}
function requireNamedValueKind(kind: string | undefined) {
  if (!isNamedValueKind(kind)) throw new TypeError(`Unsupported named item kind: ${kind}`);
  return kind;
}

function context(database: Pick<PostgresDatabase, 'schemaName'>) {
  const sql = nativeTextSql(database.schemaName);
  const table = (name: string) => `${q(database.schemaName)}.${q(name)}`;
  const values: unknown[] = [], ctes: string[] = [];
  const bind = (value: unknown) => { values.push(value); return `$${values.length}`; };
  const append = (name: string, plan: ItemQuerySql) => {
    const text = plan.text.replace(/\$(\d+)/gu, (_match: string, ordinal: string) => `$${Number(ordinal) + values.length}`);
    values.push(...plan.values);
    ctes.push(`${name} AS (${text})`);
  };
  const same = (a: string, b: string) => `${sql.guidKey(a)} = ${sql.guidKey(b)}`;
  return { sql, table, values, ctes, bind, append, same };
}

/** Load only the related identities needed for standalone name visibility. */
export async function* postgresNamedItemSourcePages(database: PostgresDatabase, item: { Type?: string | null }) {
  const name = repositoryCleanName(item);
  if (item.Type == null || !isNamedValueKind(item.Type) || name == null) return;
  const types = valueTypes[item.Type], { sql, table, same } = context(database);
  let after: Buffer | null = null;
  for (;;) {
    const rows: NamedIdRow[] = (await database.client.query<NamedIdRow>({
      text: `SELECT DISTINCT media."Id"
        FROM ${table('ItemValues')} value
        JOIN ${table('ItemValuesMap')} relation ON ${same('relation."ItemValueId"', 'value."ItemValueId"')}
        JOIN ${table('BaseItems')} media ON ${same('media."Id"', 'relation."ItemId"')}
        WHERE value."Type" = ANY($1::integer[]) AND value."CleanValue" = $2
          AND ${sql.projection('media."Type"')} <> 'PLACEHOLDER'
          AND ${leaf(sql, 'media')} <> ALL($3::text[])
          AND ($4::bytea IS NULL OR media."Id" > $4)
        ORDER BY media."Id" LIMIT 128`,
      values: [types, nativeTextBytes(name), [...NAME_TYPES], after],
    })).rows;
    if (!rows.length) return;
    yield rows.map(row => decodeNativeTextBytes(row.Id));
    if (rows.length < 128) return;
    after = rows[rows.length - 1].Id;
  }
}

/** Resolve source relations, filter the named entities, collapse and page in SQL. */
export function buildPostgresNamedItemPlan(database: PostgresDatabase, {
  kind, mediaQuery = {}, nameQuery = {}, scope = {}, userId, visibility, excludedSearchRoots,
  topParentIds = [], startIndex = 0, limit, mediaItemIdsPlan,
  itemValueTypes,
}: NamedPageOptions = {}) {
  const nameKind = requireNamedValueKind(kind);
  const { sql, table, values, ctes, bind, append, same } = context(database);
  append('media_ids', buildPostgresItemPageQuery(database, mediaQuery, { scope, userId, visibility, excludedSearchRoots, itemIdsPlan: mediaItemIdsPlan,
    nameAccessTypes: ['Person', 'Genre', 'MusicGenre', 'Studio', 'Year', 'MusicArtist']
      .filter(type => mediaQuery.includeitemtypes?.includes(type)) }));
  // Both sets enforce BlockedTags. Only media_ids also applies AllowedTags.
  append('name_ids', buildPostgresItemPageQuery(database, { ...nameQuery, includeitemtypes: [nameKind] }, {
    userId, excludedSearchRoots, visibility: !visibility ? visibility : { ...visibility, allowedTags: [] }, includeOrdinal: true, repositoryFolderPlayback: true,
  }));
  const types = bind(itemValueTypes === undefined ? valueTypes[nameKind] : itemValueTypes);
  const preferred = kind === 'MusicArtist'
    ? `COALESCE(${sql.guidKey('named."TopParentId"')} = ANY(${bind(topParentIds.map(idKey))}::text[]), FALSE) DESC, ` : '';
  ctes.push(`candidates AS (
    SELECT named.*, names."__ordinal" AS __name_order,
      row_number() OVER (PARTITION BY named."PresentationUniqueKey"
        ORDER BY ${preferred}${sql.guidKey('named."Id"')} COLLATE "C") AS __representative
    FROM name_ids names JOIN ${table('BaseItems')} named ON ${same('named."Id"', 'names."Id"')}
    WHERE EXISTS (SELECT 1 FROM ${table('ItemValues')} value
      JOIN ${table('ItemValuesMap')} relation ON ${same('relation."ItemValueId"', 'value."ItemValueId"')}
      JOIN media_ids media ON ${same('media."Id"', 'relation."ItemId"')}
      WHERE value."Type" = ANY(${types}::integer[])
        AND value."CleanValue" IS NOT DISTINCT FROM named."CleanName")
  )`, 'representatives AS (SELECT * FROM candidates WHERE __representative = 1)',
  `page AS (SELECT "Id", __name_order FROM representatives ORDER BY __name_order
    ${limit === undefined || limit < 0 ? '' : `LIMIT ${bind(limit)}`} OFFSET ${bind(Math.max(startIndex, 0))})`);
  return {
    text: `WITH ${ctes.join(',\n')}, total AS (SELECT count(*) AS "Total" FROM representatives)
      SELECT page."Id", total."Total" FROM total LEFT JOIN page ON TRUE ORDER BY page.__name_order`, values,
  };
}

export async function queryPostgresNamedItemPage(database: PostgresDatabase, options?: NamedPageOptions) {
  const { enableTotalRecordCount = true, startIndex = 0 } = options ?? {};
  const result = await database.client.query<NamedPageRow>(buildPostgresNamedItemPlan(database, options));
  const ids = result.rows.filter(row => row.Id != null).map(row => decodeNativeTextBytes(row.Id));
  const rows = ids.length ? await database.rows('BaseItems', { whereIn: { Id: ids } }) : [];
  const byId = new Map(rows.map(row => [idKey(row.Id), row]));
  const total = enableTotalRecordCount ? Number(result.rows[0]?.Total ?? 0) : 0;
  if (!Number.isSafeInteger(total) || total < 0) throw new Error('PostgreSQL returned an invalid named item count.');
  return { rows: ids.map(id => byId.get(idKey(id))).filter(row => row !== undefined), total, startIndex };
}

/** Count the selected names, including studio/genre inheritance to episodes. */
export async function queryPostgresNamedItemCounts(database: PostgresDatabase, {
  kind, ids, query = {}, scope = {}, userId, visibility, itemValueTypes, excludedSearchRoots,
  includeEmpty = false,
}: NamedCountOptions = {}) {
  if (!ids) throw new TypeError('Named item counts require item IDs.');
  const counts = new Map<string, NamedItemCounts>(includeEmpty ? ids.map(id => [idKey(id), {
    ...Object.fromEntries(publicCounts.map(name => [name, 0] as const)), ChildCount: 0,
  }]) : []);
  if (!ids.length) return counts;
  const nameKind = requireNamedValueKind(kind);
  const { sql, table, values, ctes, bind, append, same } = context(database);
  const requested = bind(ids.map(idKey));
  const countedValueTypes = itemValueTypes === undefined ? valueTypes[nameKind] : itemValueTypes;
  const types = bind(countedValueTypes);
  // Both native count paths carry access scope without IncludeItemTypes;
  // the scalar related-kind restriction is a separate source predicate.
  append('source_ids', buildPostgresItemPageQuery(database, query, { scope, userId, visibility, excludedSearchRoots, repositoryFolderPlayback: true }));
  ctes.push(`requested AS (SELECT "Id", "CleanName" FROM ${table('BaseItems')}
      WHERE ${sql.guidKey('"Id"')} = ANY(${requested}::text[])
        ${includeEmpty ? '' : 'AND "CleanName" IS NOT NULL AND octet_length("CleanName") > 0'} )`,
  `sources AS (SELECT item.* FROM source_ids source JOIN ${table('BaseItems')} item
      ON ${same('item."Id"', 'source."Id"')})`,
  `tagged AS (SELECT DISTINCT requested."Id" AS __name_id, item."Id", item."Type", item."SeriesId"
    FROM requested JOIN ${table('ItemValues')} value ON value."CleanValue" = requested."CleanName"
    JOIN ${table('ItemValuesMap')} relation ON ${same('relation."ItemValueId"', 'value."ItemValueId"')}
    JOIN sources item ON ${same('item."Id"', 'relation."ItemId"')}
    WHERE value."Type" = ANY(${types}::integer[]))`);
  const inheritEpisodes = countedValueTypes.some(type => type === 2 || type === 3);
  ctes.push(`counted AS (SELECT __name_id, "Id", "Type" FROM tagged
    ${inheritEpisodes ? `UNION SELECT tagged.__name_id, episode."Id", episode."Type" FROM tagged
      JOIN sources episode ON ${same('episode."SeriesId"', 'tagged."Id"')}
      WHERE ${leaf(sql, 'tagged')} = 'Series' AND ${leaf(sql, 'episode')} = 'Episode'` : ''})`);
  const result = await database.client.query<CountRow>({
    text: `WITH ${ctes.join(',\n')} SELECT requested."Id",
      ${Object.entries(countedTypes).map(([type, name]) =>
    `${int32(`count(*) FILTER (WHERE ${leaf(sql, 'counted')} = '${type}')`)} AS ${q(name)}`).join(',\n')}
      FROM requested LEFT JOIN counted ON ${same('counted.__name_id', 'requested."Id"')}
      GROUP BY requested."Id" ${includeEmpty ? '' : 'HAVING count(counted."Id") > 0'}`, values,
  });
  for (const row of result.rows) {
    const values = Object.fromEntries(Object.values(countedTypes).map(name => [name, Number(row[name])] as const));
    const dto = {
      ...Object.fromEntries(publicCounts.map(name => [name, values[name]] as const)),
      ChildCount: Object.values(values).reduce((sum, value) => (sum + value) | 0, 0),
    };
    counts.set(idKey(decodeNativeTextBytes(row.Id)), dto);
  }
  return counts;
}

/** Slug lookups use the repository's clean-name comparison without user scope. */
export async function queryPostgresNamedSlug(database: PostgresDatabase, kind: string, name: string) {
  const nameKind = requireNamedValueKind(kind);
  const { table } = context(database);
  for (const replacement of ['&', '/', '?']) {
    const page = await queryPostgresItemPage(database, { includeitemtypes: [nameKind], limit: 1 }, {
      itemIdsPlan: { text: `SELECT "Id" FROM ${table('BaseItems')} WHERE "CleanName" = $1`,
        values: [nativeTextBytes(cleanValue(name.replaceAll('-', replacement)))] },
    });
    if (page.rows.length) return page.rows[0];
  }
  return null;
}
