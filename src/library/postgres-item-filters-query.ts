import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { nativeTextBytes, decodeNativeTextBytes } from '../database/native-text.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import { mediaFacetSource } from '../database/postgres-media-facets.js';
import { loadLocalizationData } from '../core/localization-data.js';
import type { EmbyMediaPage } from './query.js';
import { resolvePostgresSearchCollation, releasePostgresSearchCollation } from './postgres-search-provider.js';
import type { SearchCollationScope } from './postgres-search-provider.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQueryScope, ItemQuerySql, ItemVisibility, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';

type ItemFilterOptions = {
  signal?: AbortSignal;
  query?: PostgresItemQuery;
  streamQuery?: PostgresItemQuery;
  scope?: ItemQueryScope;
  userId?: string | null;
  visibility?: ItemVisibility | null;
  legacy?: boolean;
  includeLanguages?: boolean;
  languageResolver?: { aliases: readonly string[]; displayNames: readonly string[] };
};
type TextFacet = 'Genres' | 'Tags' | 'OfficialRatings';
type LanguageFacet = 'AudioLanguages' | 'SubtitleLanguages';
type FilterFacetRow = { Kind: TextFacet | 'Years'; Value: Buffer | null; Name: null }
  | { Kind: LanguageFacet; Value: Buffer | null; Name: Buffer | null };
type LanguageChoice = string | null | { Name: string; Value: string | null };

type EmbyFilterPage = Exclude<import('./query.js').EmbyFacetPage, { facet: 'tags' | 'media' }>;

/** Scope before extracting formats. Multiple tracks or alternate files can
 * contribute the same menu value, but never consume a second page slot. */
export async function queryEmbyMediaPage(database: PostgresDatabase, plan: ItemQuerySql, page: EmbyMediaPage, signal?: AbortSignal) {
  const values = [...plan.values];
  const bind = (value: unknown) => '$' + values.push(value);
  const sql = nativeTextSql(database.schemaName);
  const source = mediaFacetSource(database.schemaName, page.field);
  const fold = (value: string) => sql.ordinalIgnoreCaseKey(sql.fromProjection(value));
  let label = 'upper(id COLLATE "C")', names = '';
  if (page.field.endsWith('languages')) {
    const resolver = loadLocalizationData().languageResolverData();
    const aliases = bind(resolver.aliases.map(nativeTextBytes)), display = bind(resolver.displayNames.map(nativeTextBytes));
    names = `LEFT JOIN (
      SELECT DISTINCT ON (${sql.ordinalIgnoreCaseKey('alias')}) ${sql.ordinalIgnoreCaseKey('alias')} AS key, name
      FROM unnest(${aliases}::bytea[], ${display}::bytea[]) WITH ORDINALITY AS labels(alias, name, ordinal)
      ORDER BY ${sql.ordinalIgnoreCaseKey('alias')}, ordinal
    ) labels ON labels.key = ${fold('id')}`;
    label = `COALESCE(${sql.projection('labels.name')}, CASE WHEN id = 'und' THEN 'Undetermined' ELSE id END)`;
  } else if (page.field === 'extendedvideotypes') {
    label = `CASE id WHEN 'None' THEN 'SDR' WHEN 'DolbyVision' THEN 'Dolby Vision'
      WHEN 'Hdr10' THEN 'HDR 10' WHEN 'Hdr10Plus' THEN 'HDR 10+' WHEN 'HyperLogGamma' THEN 'HLG' ELSE id END`;
  } else if (page.field === 'audiolayouts') {
    label = `CASE id WHEN 'mono' THEN 'Mono' WHEN 'stereo' THEN 'Stereo' ELSE id END`;
  }
  const filters: string[] = [];
  if (page.ids?.length) {
    filters.push(`${fold('id')} IN (SELECT ${sql.ordinalIgnoreCaseKey('requested')} FROM unnest(${bind(page.ids.map(nativeTextBytes))}::bytea[]) selected(requested))`);
  }
  const target = (value: string) => sql.ordinalIgnoreCaseKey(bind(nativeTextBytes(value)) + '::bytea');
  const name = fold('name');
  if (page.searchTerm) {
    const term = target(page.searchTerm);
    filters.push(`(position(${term} in ${name}) > 0 OR position(${term} in ${fold('id')}) > 0)`);
  }
  if (page.startsWith) filters.push(`position(${target(page.startsWith)} in ${name}) = 1`);
  if (page.lowerBound) filters.push(`${name} >= ${target(page.lowerBound)}`);
  if (page.upperBound) filters.push(`${name} < ${target(page.upperBound)}`);
  const order = page.descending ? 'DESC' : 'ASC';
  const paging = `OFFSET ${bind(page.startIndex)} LIMIT ${bind(page.limit ?? null)}`;
  const count = page.enableTotalRecordCount ? 'SELECT count(*)::integer AS total FROM choices' : 'SELECT 0::integer AS total';
  const text = `WITH visible AS (${plan.text}), identities AS (
      SELECT DISTINCT ${source.value} AS id FROM ${source.from} JOIN visible
        ON ${sql.guidKey(source.owner)} = ${sql.guidKey('visible."Id"')}
      WHERE ${source.where}
    ), named AS (
      SELECT id, ${label} AS name FROM identities ${names}
      WHERE id IS NOT NULL AND id <> '' AND position(',' in id) = 0
    ), choices AS (
      SELECT id, name, ${name} AS ordering FROM named ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''}
    ), requested AS (
      SELECT * FROM choices ORDER BY ordering ${order}, id COLLATE "C" ${order} ${paging}
    ), counts AS (${count})
    SELECT ${sql.fromProjection('id')} AS id, ${sql.fromProjection('name')} AS name, total
      FROM counts LEFT JOIN requested ON true ORDER BY ordering ${order}, requested.id COLLATE "C" ${order}`;
  const { rows } = await database.client.query<{ id: Buffer | null; name: Buffer | null; total: number }>({ text, values, signal });
  return { Items: rows.flatMap(row => row.id && row.name ? [{
    Id: decodeNativeTextBytes(row.id), Name: decodeNativeTextBytes(row.name),
  }] : []), TotalRecordCount: rows[0]?.total ?? 0 };
}

/** Emby lists these values as separate name-only pages. Apply the media
 * predicates before DISTINCT, including the account's visibility plan. */
export async function queryEmbyFilterPage(database: PostgresDatabase, plan: ItemQuerySql, page: EmbyFilterPage, signal?: AbortSignal) {
  const sql = nativeTextSql(database.schemaName);
  const years = page.facet === 'years';
  const field = years ? 'item."ProductionYear"' : 'item."OfficialRating"';
  const present = years ? field + ' > 0' : 'octet_length(' + field + ') > 0';
  const values = [...plan.values];
  const start = '$' + values.push(page.startIndex);
  const limit = '$' + values.push(page.limit ?? null);
  const count = page.enableTotalRecordCount ? 'count(*)::integer' : '0::integer';
  const direction = page.descending ? 'DESC' : 'ASC';
  const text = `WITH visible AS (${plan.text}), choices AS (
      SELECT DISTINCT ${field} AS value
      FROM visible JOIN ${q(database.schemaName)}."BaseItems" item
        ON ${sql.guidKey('item."Id"')} = ${sql.guidKey('visible."Id"')}
      WHERE ${present}
    ), requested AS (
      SELECT value FROM choices ORDER BY value ${direction} OFFSET ${start} LIMIT ${limit}
    ), counts AS (SELECT ${count} AS total${page.enableTotalRecordCount ? ' FROM choices' : ''})
    SELECT value, CASE WHEN total > ${start} THEN total ELSE 0 END AS total
      FROM counts LEFT JOIN requested ON true ORDER BY value ${direction}`;
  const { rows } = await database.client.query<{ value: Buffer | number | null; total: number }>({ text, values, signal });
  return { Items: rows.flatMap(({ value }) => value == null ? [] : [{
    Name: Buffer.isBuffer(value) ? decodeNativeTextBytes(value) : String(value),
  }]), TotalRecordCount: rows[0]?.total ?? 0 };
}

/** Aggregate facets over relational item scopes; only the final choices leave SQL. */
export async function queryPostgresItemFilters(database: PostgresDatabase, {
  query = {}, streamQuery = query, scope = {}, userId, visibility,
  legacy = false, includeLanguages = false, languageResolver, signal,
}: ItemFilterOptions = {}) {
  const sql = nativeTextSql(database.schemaName);
  const table = (name: string) => `${q(database.schemaName)}.${q(name)}`;
  const same = (a: string, b: string) => `${sql.guidKey(a)} = ${sql.guidKey(b)}`;
  const values: unknown[] = [], ctes: string[] = [];
  const bind = (value: unknown) => { values.push(value); return `$${values.length}`; };
  const append = (name: string, plan: ItemQuerySql) => {
    const text = plan.text.replace(/\$(\d+)/gu, (_match: string, index: string) => `$${Number(index) + values.length}`);
    values.push(...plan.values);
    ctes.push(`${name} AS (${text})`);
  };
  const plan = (input: PostgresItemQuery, includeOwnedItems = false) => buildPostgresItemPageQuery(database, input, {
    scope, userId, visibility, includeOwnedItems, omitTotal: true,
    nameAccessTypes: ['Person', 'Genre', 'MusicGenre', 'Studio', 'Year', 'MusicArtist']
      .filter(type => input.includeitemtypes?.includes(type)),
  });
  append('source_ids', plan(query));
  // SQLite MIN ignores nulls and compares the raw TEXT bytes. DISTINCT ON
  // selects that representative without PostgreSQL's locale-dependent MIN.
  ctes.push(`named_values AS (SELECT DISTINCT ON (value."Type", value."CleanValue")
      value."Type", value."Value"
    FROM ${table('ItemValues')} value
    JOIN ${table('ItemValuesMap')} relation ON ${same('relation."ItemValueId"', 'value."ItemValueId"')}
    JOIN source_ids item ON ${same('item."Id"', 'relation."ItemId"')}
    WHERE value."Type" = ANY(${bind(legacy ? [2, 4] : [4])}::integer[])
    ORDER BY value."Type", value."CleanValue", value."Value" NULLS LAST)`);
  let collation: SearchCollationScope | null | undefined, primaryError: unknown;
  try {
    const facets = [
      `SELECT CASE WHEN "Type" = 2 THEN 'Genres' ELSE 'Tags' END AS "Kind", "Value", NULL::bytea AS "Name"
        FROM named_values`,
    ];
    ctes.push(`sources AS (SELECT item.* FROM source_ids source JOIN ${table('BaseItems')} item
        ON ${same('item."Id"', 'source."Id"')})`);
    facets.push(`SELECT DISTINCT 'Years', convert_to("ProductionYear"::text, 'UTF8'), NULL::bytea
        FROM sources WHERE "ProductionYear" > 0`,
      `SELECT DISTINCT 'OfficialRatings', "OfficialRating", NULL::bytea FROM sources
        WHERE "OfficialRating" IS NOT NULL AND octet_length("OfficialRating") > 0`);
    if (!legacy && includeLanguages) {
      append('stream_ids', plan(streamQuery, true));
      if (!languageResolver) throw new TypeError('Language facets require a language resolver.');
      ctes.push(`languages AS (SELECT DISTINCT stream."StreamType",
          CASE WHEN stream."Language" IS NULL OR octet_length(stream."Language") = 0
            THEN ${bind(nativeTextBytes('und'))}::bytea ELSE stream."Language" END AS language
        FROM ${table('MediaStreamInfos')} stream JOIN stream_ids item ON ${same('item."Id"', 'stream."ItemId"')}
        WHERE stream."StreamType" IN (0, 2))`,
      `language_names AS (SELECT ${sql.ordinalIgnoreCaseKey('alias')} AS key, name
        FROM unnest(${bind(languageResolver.aliases.map(nativeTextBytes))}::bytea[],
          ${bind(languageResolver.displayNames.map(nativeTextBytes))}::bytea[]) names(alias, name))`);
      collation = await resolvePostgresSearchCollation(database, 'en-US', { signal });
      facets.push(`SELECT CASE WHEN language."StreamType" = 0 THEN 'AudioLanguages' ELSE 'SubtitleLanguages' END,
        language.language, CASE WHEN names.name IS NULL THEN language.language
          ELSE names.name || convert_to(' (', 'UTF8') || language.language || convert_to(')', 'UTF8') END
        FROM languages language LEFT JOIN language_names names
          ON names.key = ${sql.ordinalIgnoreCaseKey('language.language')}`);
    }
    const rows = (await database.client.query<FilterFacetRow>({
      text: `WITH ${ctes.join(',\n')}, facets AS (${facets.join('\nUNION ALL\n')})
        SELECT * FROM facets ORDER BY "Kind" COLLATE "C",
          CASE WHEN "Kind" = 'Years' THEN ${sql.projection('"Value"')}::integer END,
          ${collation ? `${sql.projection('"Name"')} COLLATE ${q(collation.schema)}.${q(collation.name)},` : ''}
          "Value" NULLS FIRST`, values, signal,
    })).rows;
    const textChoices: Record<TextFacet, (string | null)[]> = { Genres: [], Tags: [], OfficialRatings: [] };
    const languageChoices: Record<LanguageFacet, LanguageChoice[]> = { AudioLanguages: [], SubtitleLanguages: [] };
    const years: number[] = [];
    for (const row of rows) {
      const value = row.Value == null ? null : decodeNativeTextBytes(row.Value);
      if (row.Kind === 'Years') years.push(Number(value));
      else if (row.Kind === 'AudioLanguages' || row.Kind === 'SubtitleLanguages') {
        languageChoices[row.Kind].push(row.Name == null ? value : { Name: decodeNativeTextBytes(row.Name), Value: value });
      } else textChoices[row.Kind].push(value);
    }
    const { Genres, Tags, OfficialRatings } = textChoices;
    return legacy ? { Genres, Tags, OfficialRatings, Years: years }
      : { Tags, ...languageChoices, Years: years, OfficialRatings };
  } catch (error) { primaryError = error; throw error; }
  finally { await releasePostgresSearchCollation(collation, primaryError); }
}
