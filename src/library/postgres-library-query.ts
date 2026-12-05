import { decodeNativeTextBytes, nativeTextPathKey, nativeTextBytes } from '../database/native-text.js';
import { columnDefinition, tableDefinition } from '../database/model.js';
import type { NativeColumn } from '../database/model.js';
import { decodeValue } from '../database/values.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { withPostgresNativeQueryJitOff } from '../database/postgres-native-query-jit.js';
import { queryPostgresLibraryStatement } from '../database/postgres.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresRow } from '../database/postgres-contracts.js';
import type { ItemVisibility, NativeItemRow } from '../database/postgres-item-query-contracts.js';
import { quoteIdentifier as q } from '../database/model.js';
import { lowerInvariant } from '../core/identity.js';
import { postgresInvariantLowerFunctionName, postgresNativePathKeyFunctionName } from '../database/postgres-runtime-schema.js';
import { postgresAliasedVersionFamilyKey } from '../database/postgres-query-expressions.js';
import { nativePathKey } from './native-path.js';
import { queryPostgresSeriesEpisodePage } from './postgres-series-episodes-query.js';
import { resolveSeries } from './series-reference.js';
import { createPresentationUniqueKey } from './presentation-key.js';
import { clrTrim } from '../metadata/whitespace.js';
import { cleanValue, idKey, mapRecord, nonemptyId } from './records.js';

type RepositorySchema = Pick<PostgresDatabase, 'dialect' | 'schemaName'>;
type RepositoryQuery = RepositorySchema & Pick<PostgresDatabase, 'client'>;
type LibraryStatementDatabase = RepositoryQuery & Pick<PostgresDatabase, 'pool'>;
type SignalOptions = { signal?: AbortSignal };
type PathLookupOptions = SignalOptions & { itemTypes?: readonly string[]; maxOwnersPerPath?: number | null };
type NavigationOptions = SignalOptions & { deferBaseItemHydration?: boolean };
type PageGraphOptions = NavigationOptions & { includeManualLinks?: boolean; includeOwnedItems?: boolean };
type RepositoryIdResult = { Id: Buffer | null };
type ExactCount = number | string | bigint;
type ParentTranslation = { source: string; target: string | null };
type GraphSeed = { Id: string };
export type LibraryRepositoryRow = NativeItemRow;
export type LibraryPathOwner = Pick<NativeItemRow, 'Id' | 'Type' | 'Path'>;
export interface FolderPlayStats {
  RecursiveItemCount: number;
  UnplayedItemCount: number;
  Played: boolean;
  PlayedPercentage: number | null;
}
type MetadataGraphOptions<Seed extends GraphSeed> = {
  targetRows?: readonly Seed[] | null;
  targetType?: string | null;
  targetName?: string | null;
  includeDescendants?: boolean;
  includeChildren?: boolean;
  configuration?: { DisplaySpecialsWithinSeasons?: boolean | null };
};
const baseItemsDefinition = tableDefinition('BaseItems');
const baseItemColumns = baseItemsDefinition.columns;
const idColumn = columnDefinition(baseItemsDefinition, 'Id');
const columnsByName = new Map(baseItemColumns.map(column => [column.name, column]));

const NAVIGATION_TYPES = Object.freeze([
  'UserRootFolder',
  'AggregateFolder',
  'CollectionFolder',
  'PlaylistsFolder',
]);

function qualified(database: RepositorySchema, name: string) {
  if (database?.dialect !== 'postgres') throw new TypeError('A PostgreSQL database is required.');
  return `${q(database.schemaName)}.${q(name)}`;
}

const decodeRepositoryId = (row: RepositoryIdResult) => row.Id == null ? null : decodeNativeTextBytes(row.Id);
const hasRepositoryId = (id: string | null | undefined): id is string => !!nonemptyId(id);
async function itemIds(database: LibraryStatementDatabase, text: string, values: unknown[], signal?: AbortSignal) {
  const result = await queryPostgresLibraryStatement<RepositoryIdResult>(database, { text, values, ...(signal && { signal }) });
  return result.rows.map(decodeRepositoryId).filter(hasRepositoryId);
}

/** Count linked children only for the projected page, without loading links. */
export async function queryPostgresLinkedChildCounts(database: RepositoryQuery, ids: readonly unknown[]) {
  if (!ids.length) return new Map<string, number>();
  const result = await database.client.query<{ Key: string; Count: ExactCount }>({
    text: `SELECT replace(${nativeTextSql(database.schemaName).guidLower("\"ParentId\"")}, '-', '') AS "Key", count(*) AS "Count"
      FROM ${qualified(database, 'LinkedChildren')}
      WHERE replace(${nativeTextSql(database.schemaName).guidLower("\"ParentId\"")}, '-', '') = ANY($1::text[])
      GROUP BY replace(${nativeTextSql(database.schemaName).guidLower("\"ParentId\"")}, '-', '')`,
    values: [ids.map(idKey)],
  });
  return new Map(result.rows.map(row => [row.Key, safeNonnegativeInteger(row.Count, 'linked child count')]));
}

function safeNonnegativeInteger(value: unknown, description: string) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error(`PostgreSQL returned an invalid ${description}.`);
  }
  return number;
}

function matchesDecodedColumn(column: NativeColumn, value: unknown): boolean {
  if (value === null) return column.nullable;
  if (column.type === 'TEXT') return typeof value === 'string';
  if (column.type === 'BLOB') return value instanceof Uint8Array;
  const clrType = column.clrType.replace('?', '');
  if (clrType === 'bool') return typeof value === 'boolean';
  if (clrType === 'long' || clrType === 'uint') return typeof value === 'bigint';
  return typeof value === 'number';
}
function isDecodedLibraryRow(row: PostgresRow): row is LibraryRepositoryRow & PostgresRow {
  return baseItemColumns.every(column => matchesDecodedColumn(column, row[column.name]));
}
function requireDecodedLibraryRow(row: PostgresRow): LibraryRepositoryRow {
  if (!isDecodedLibraryRow(row)) throw new TypeError('Expected a decoded native item repository row.');
  return row;
}
export async function loadPostgresRowsByIds(database: LibraryStatementDatabase, ids: readonly unknown[],
  { signal }: SignalOptions = {}): Promise<LibraryRepositoryRow[]> {
  const unique = [...new Map(ids.filter(nonemptyId).map(id => [idKey(id), id])).values()];
  if (!unique.length) return [];
  // Preserve stored Guid TEXT, including hexadecimal case and N/D formatting.
  // Normalize only the selector; hydrate every matched stored row directly.
  // Native SQLite's BINARY Id-key comparison has separate cold-read behavior.
  const lookup = [...new Set(unique.map(idKey))];
  const result = await queryPostgresLibraryStatement(database, {
    text: `SELECT ${baseItemColumns.map(column => q(column.name)).join(', ')}
      FROM ${qualified(database, 'BaseItems')}
      WHERE replace(${nativeTextSql(database.schemaName).guidLower("\"Id\"")}, '-', '') = ANY($1::text[])
      ORDER BY "Id" ASC`,
    values: [lookup],
    ...(signal && { signal }),
  });
  const rows: LibraryRepositoryRow[] = [];
  for (const row of result.rows) {
    const id = decodeValue(idColumn, row.Id, 'postgres');
    // Match the ID-only reader's admission before decoding other TEXT cells.
    if (!nonemptyId(id)) continue;
    const decoded: PostgresRow = {};
    for (const column of baseItemColumns) decoded[column.name] = column.name === 'Id'
      ? id : decodeValue(column, row[column.name], 'postgres');
    rows.push(requireDecodedLibraryRow(decoded));
  }
  return rows;
}

/** Follow entity ParentId, including the user's physical-root translation.
 * AncestorIds and TopParentId are repository selectors, not this parent chain. */
export async function queryPostgresAncestorIds(database: LibraryStatementDatabase, id: unknown,
  translations: readonly ParentTranslation[] = []) {
  const items = qualified(database, 'BaseItems');
  const key = (alias: string) => `replace(${nativeTextSql(database.schemaName).guidLower(`${alias}."Id"`)}, '-', '')`;
  return itemIds(database, `/* item-ancestors */
    WITH RECURSIVE translations AS (
      SELECT * FROM jsonb_to_recordset($2::jsonb) AS mapping(source text, target text)
    ), chain("Id", depth, visited) AS (
      SELECT seed."Id", 0, ARRAY[${key('seed')}]
      FROM ${items} seed WHERE ${key('seed')} = $1
      UNION ALL
      SELECT parent."Id", chain.depth + 1, chain.visited || ${key('parent')}
      FROM chain
      JOIN ${items} current ON current."Id" = chain."Id"
      JOIN ${items} physical ON ${key('physical')}
        = replace(${nativeTextSql(database.schemaName).guidLower('current."ParentId"')}, '-', '')
      LEFT JOIN translations mapping ON mapping.source = ${key('physical')}
      JOIN ${items} parent ON ${key('parent')}
        = CASE WHEN mapping.source IS NULL THEN ${key('physical')} ELSE mapping.target END
      WHERE NOT (${key('parent')} = ANY(chain.visited))
    )
    SELECT "Id" FROM chain WHERE depth > 0 ORDER BY depth`,
  [idKey(id), JSON.stringify(translations)]);
}

/** Load only direct CollectionFolder children of a UserRootFolder for the
 * external-playlist provider. The JSON projection remains bounded to those
 * navigation rows; media descendants never cross the database boundary. */
function itemPhysicalLocations(item: object): readonly unknown[] {
  const properties: Readonly<Record<string, unknown>> = Object(item);
  const locations = properties.PhysicalLocations ?? [], list = properties.PhysicalLocationsList ?? [];
  if (!Array.isArray(locations) || !Array.isArray(list)) throw new TypeError('Expected native physical location arrays.');
  return [...locations, ...list];
}
export async function queryPostgresPlaylistLibraryRoots(database: LibraryStatementDatabase) {
  const baseItems = qualified(database, 'BaseItems');
  const ids = await itemIds(database,
    `/* playlist-library-roots */
      SELECT collection."Id"
      FROM ${baseItems} collection
      WHERE substring(${nativeTextSql(database.schemaName).projection("collection.\"Type\"")} from '[^.]+$') = 'CollectionFolder'
        AND EXISTS (
          SELECT 1
          FROM ${baseItems} root
          WHERE substring(${nativeTextSql(database.schemaName).projection("root.\"Type\"")} from '[^.]+$') = 'UserRootFolder'
            AND replace(${nativeTextSql(database.schemaName).guidLower("root.\"Id\"")}, '-', '') = replace(${nativeTextSql(database.schemaName).guidLower("collection.\"ParentId\"")}, '-', '')
        )
      ORDER BY collection."Id" ASC`, []);
  const rows = await loadPostgresRowsByIds(database, ids);
  const ignored = new Set(['livetv', 'boxsets', 'playlists']);
  const roots: unknown[] = [];
  for (const row of rows) {
    const item = mapRecord(row);
    if (item?.CollectionType == null || ignored.has(String(item.CollectionType).toLowerCase())) continue;
    roots.push(...itemPhysicalLocations(item));
  }
  return [...new Set(roots.filter((value): value is string => typeof value === 'string' && value.length > 0))];
}

/** Use the verified immutable native-path expression index, then apply optional
 * type and per-path result bounds before rows cross the database boundary. */
async function queryPostgresRowsByPaths(database: LibraryStatementDatabase, paths: readonly unknown[], {
  itemTypes = [],
  maxOwnersPerPath = 2, signal,
}: PathLookupOptions = {}): Promise<LibraryPathOwner[]> {
  const keys = [...new Map(paths.map(nativeTextPathKey).filter(value => value !== null)
    .map(value => [value.toString('hex'), value])).values()];
  if (!keys.length) return [];
  const nativePathKeySql = `${q(database.schemaName)}.${q(postgresNativePathKeyFunctionName)}`;
  const result = await queryPostgresLibraryStatement(database, {
    text: `/* folder-scan-path-owners */
      WITH matched AS (
        SELECT item."Id", item."Type", item."Path",
          ${nativePathKeySql}(item."Path") AS path_key,
          row_number() OVER (
            PARTITION BY ${nativePathKeySql}(item."Path")
            ORDER BY item."Path" ASC, item."Id" ASC
          ) AS collision_rank
        FROM ${qualified(database, 'BaseItems')} item
        WHERE ${nativePathKeySql}(item."Path") = ANY($1::bytea[])
          AND (cardinality($2::text[]) = 0
            OR substring(${nativeTextSql(database.schemaName).projection("item.\"Type\"")} from '[^.]+$') = ANY($2::text[]))
      )
      SELECT "Id", "Type", "Path"
      FROM matched
      WHERE $3::integer IS NULL OR collision_rank <= $3
      ORDER BY "Path" ASC, "Id" ASC`,
    values: [keys, itemTypes, maxOwnersPerPath], ...(signal && { signal }),
  });
  return result.rows.map(row => {
    const decoded: PostgresRow = Object.fromEntries(Object.entries(row).map(([key, value]) => {
      const column = columnsByName.get(key);
      return [key, column ? decodeValue(column, value) : value];
    }));
    const { Id, Type, Path } = decoded;
    if (typeof Id !== 'string' || typeof Type !== 'string' || Path !== null && typeof Path !== 'string') {
      throw new TypeError('Expected a decoded native path owner.');
    }
    return Object.assign(decoded, { Id, Type, Path });
  });
}

/** Load no more than two owners for each requested native path. Two rows are
 * sufficient for folder reconciliation to distinguish unique ownership from
 * a collision without transferring an arbitrarily large duplicate set. */
export async function loadPostgresRowsByPaths(database: LibraryStatementDatabase, paths: readonly unknown[]) {
  return queryPostgresRowsByPaths(database, paths);
}

/** Count bounded video rows whose native JSON will take the mapper fallback. */
export async function countPostgresNullVideoTypeRows(database: RepositoryQuery, ids: readonly unknown[]) {
  const lookup = [...new Set(ids.filter(nonemptyId).map(idKey))];
  if (!lookup.length) return 0;
  const result = await database.client.query<{ Count: ExactCount }>({
    text: `SELECT count(*)::bigint AS "Count"
      FROM ${qualified(database, 'BaseItems')} item
      WHERE replace(${nativeTextSql(database.schemaName).guidLower("item.\"Id\"")}, '-', '') = ANY($1::text[])
        AND substring(${nativeTextSql(database.schemaName).projection("item.\"Type\"")} from '[^.]+$') IN ('Movie', 'Video', 'Episode', 'MusicVideo', 'Trailer')
        AND COALESCE(${nativeTextSql(database.schemaName).projection('item."Data"')}, '') ~ '"VideoType"[[:space:]]*:[[:space:]]*null'`,
    values: [lookup],
  });
  const count = Number(result.rows[0]?.Count ?? 0);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('PostgreSQL returned an invalid native-data diagnostic count.');
  return count;
}

async function loadPostgresDiscoveryRowsByIds(database: RepositoryQuery, ids: readonly unknown[],
  { signal }: SignalOptions = {}): Promise<LibraryRepositoryRow[]> {
  const lookup = [...new Set(ids.filter(nonemptyId).map(idKey))];
  if (!lookup.length) return [];
  const result = await database.client.query({
    text: `SELECT * FROM ${qualified(database, 'BaseItems')}
      WHERE replace(${nativeTextSql(database.schemaName).guidLower("\"Id\"")}, '-', '') = ANY($1::text[])`,
    values: [lookup],
    ...(signal && { signal }),
  });
  return result.rows.map(row => requireDecodedLibraryRow(Object.fromEntries(Object.entries(row).map(([key, value]) => {
    const column = columnsByName.get(key);
    return [key, column ? decodeValue(column, value) : value];
  }))));
}

/** Return only link-type presence for bounded parents, never their child rows. */
export async function queryPostgresLinkTypes(database: RepositoryQuery, parentIds: readonly unknown[]) {
  const ids = [...new Set(parentIds.filter(nonemptyId).map(idKey))];
  if (!ids.length) return new Map<string, Set<number>>();
  const keyExpr = `replace(${nativeTextSql(database.schemaName).guidLower('"ParentId"')}, '-', '')`;
  const result = await database.client.query<{ Key: string; ChildTypes: number[] }>({
    text: `SELECT ${keyExpr} AS "Key", array_agg(DISTINCT "ChildType" ORDER BY "ChildType") AS "ChildTypes"
      FROM ${qualified(database, 'LinkedChildren')}
      WHERE ${keyExpr} = ANY($1::text[])
      GROUP BY ${keyExpr}`,
    values: [ids],
  });
  return new Map(result.rows.map(row => [row.Key, new Set(row.ChildTypes.map(Number))]));
}

/** The caller freezes this complete selection in SQL and hydrates bounded pages. */
export function buildPostgresValidationChildrenQuery(database: RepositorySchema, parentId: unknown) {
  return {
    text: `SELECT row_number() OVER(ORDER BY "SortName" ASC NULLS FIRST, "Id") AS "Ordinal", item.*
      FROM ${qualified(database, 'BaseItems')} item
      WHERE replace(${nativeTextSql(database.schemaName).guidLower("\"ParentId\"")}, '-', '') = $1
        AND ("OwnerId" IS NULL
          OR replace(${nativeTextSql(database.schemaName).guidLower("\"OwnerId\"")}, '-', '') = '00000000000000000000000000000000'
          OR "ExtraType" IS NOT NULL)
      ORDER BY "SortName" ASC NULLS FIRST, "Id" ASC`,
    values: [nonemptyId(parentId) ? idKey(parentId) : null],
  };
}

/**
 * Resolve each Albums query token to at most one repository album id.
 *
 * The native controller runs a separate global MusicAlbum query for every
 * token with its default SortName ordering and Limit=1.  A lateral selector
 * preserves that per-token behavior without materializing every duplicate
 * album in Node.  A null selector represents a CLR-trimmed empty token and
 * therefore matches the first eligible album globally.
 */
export async function queryPostgresAlbumSelectorIds(database: RepositoryQuery, names: readonly string[]) {
  if (!names.length) return [];
  const selectorNames = names.map(name => name === '' ? null : cleanValue(name));
  const baseItems = qualified(database, 'BaseItems');
  const result = await database.client.query<RepositoryIdResult>({
    text: `SELECT selected."Id"
      FROM unnest($1::bytea[]) WITH ORDINALITY requested("CleanName", "Ordinal")
      JOIN LATERAL (
        SELECT album."Id"
        FROM ${baseItems} album
        WHERE substring(${nativeTextSql(database.schemaName).projection("album.\"Type\"")} from '[^.]+$') = 'MusicAlbum'
          AND (requested."CleanName" IS NULL OR album."CleanName" = requested."CleanName")
          AND (album."OwnerId" IS NULL OR album."ExtraType" IS NOT NULL)
          AND (album."PrimaryVersionId" IS NULL
            OR replace(${nativeTextSql(database.schemaName).guidLower("album.\"PrimaryVersionId\"")}, '-', '') = '00000000000000000000000000000000'
            OR NOT EXISTS (
              SELECT 1 FROM ${baseItems} primary_album
              WHERE replace(${nativeTextSql(database.schemaName).guidLower("primary_album.\"Id\"")}, '-', '') = replace(${nativeTextSql(database.schemaName).guidLower("album.\"PrimaryVersionId\"")}, '-', '')
                AND replace(${nativeTextSql(database.schemaName).guidLower("primary_album.\"TopParentId\"")}, '-', '')
                  IS NOT DISTINCT FROM replace(${nativeTextSql(database.schemaName).guidLower("album.\"TopParentId\"")}, '-', '')
            ))
        ORDER BY album."SortName" ASC NULLS FIRST,
          album."Id" ASC
        LIMIT 1
      ) selected ON TRUE
      ORDER BY requested."Ordinal"`,
    values: [selectorNames.map(value => value == null ? null : nativeTextBytes(value))],
  });
  return result.rows.map(decodeRepositoryId).filter(hasRepositoryId);
}

/** Resolve native Artists selectors in request order without hydrating candidates. */
export async function queryPostgresArtistSelectorIds(database: RepositoryQuery, names: readonly string[],
  { matchCleanName = true } = {}) {
  if (!names.length) return [];
  const normalize: (name: string) => string | null = matchCleanName ? name => clrTrim(name) === '' ? null : cleanValue(name)
    : name => name === '' ? null : lowerInvariant(name);
  const normalizedNames = names.map(normalize);
  const selectorName = matchCleanName ? 'artist."CleanName"'
    : `${q(database.schemaName)}.${q(postgresInvariantLowerFunctionName)}(artist."Name")`;
  const baseItems = qualified(database, 'BaseItems');
  const result = await database.client.query<RepositoryIdResult>({
    text: `/* artist-selectors */
      SELECT selected."Id"
      FROM unnest($1::bytea[]) WITH ORDINALITY requested("Name", "Ordinal")
      LEFT JOIN LATERAL (
        SELECT artist."Id"
        FROM ${baseItems} artist
        WHERE substring(${nativeTextSql(database.schemaName).projection("artist.\"Type\"")} from '[^.]+$') = 'MusicArtist'
          AND (requested."Name" IS NULL OR ${selectorName} = requested."Name")
          AND (artist."OwnerId" IS NULL OR artist."ExtraType" IS NOT NULL)
          AND (artist."PrimaryVersionId" IS NULL
            OR replace(${nativeTextSql(database.schemaName).guidLower("artist.\"PrimaryVersionId\"")}, '-', '') = '00000000000000000000000000000000'
            OR NOT EXISTS (
              SELECT 1 FROM ${baseItems} primary_artist
              WHERE replace(${nativeTextSql(database.schemaName).guidLower("primary_artist.\"Id\"")}, '-', '')
                  = replace(${nativeTextSql(database.schemaName).guidLower("artist.\"PrimaryVersionId\"")}, '-', '')
                AND replace(${nativeTextSql(database.schemaName).guidLower("primary_artist.\"TopParentId\"")}, '-', '')
                  IS NOT DISTINCT FROM replace(${nativeTextSql(database.schemaName).guidLower("artist.\"TopParentId\"")}, '-', '')
            ))
        ORDER BY (artist."ParentId" IS NULL
            OR replace(${nativeTextSql(database.schemaName).guidLower("artist.\"ParentId\"")}, '-', '') = '00000000000000000000000000000000'),
          artist."SortName" ASC NULLS FIRST,
          artist."Id" ASC
        LIMIT 1
      ) selected ON TRUE
      ORDER BY requested."Ordinal"`,
    values: [normalizedNames.map(value => value == null ? null : nativeTextBytes(value))],
  });
  return result.rows.map(decodeRepositoryId);
}

/** Resolve a direct artist lookup from the stored display name. */
export async function queryPostgresArtistSelectorId(database: RepositoryQuery, name: string) {
  return (await queryPostgresArtistSelectorIds(database, [name], { matchCleanName: false }))[0] ?? undefined;
}

/** Select the first FindArtists result consumed by DTO references and images. */
export async function queryPostgresDtoArtistIds(database: RepositoryQuery & Pick<PostgresDatabase, 'controlSchema'>, names: readonly string[]) {
  const result = new Map<string, string[]>(names.map(name => [name, []]));
  if (!names.length) return result;
  const rows = await database.client.query<{ Name: Buffer; Id: Buffer }>({
    text: `/* dto-artists-by-name */
      SELECT requested."Name", selected."Id"
      FROM unnest($1::bytea[], $2::bytea[]) WITH ORDINALITY requested("Name", "CleanName", "Ordinal")
      JOIN LATERAL (
        SELECT artist."Id" FROM ${qualified(database, 'BaseItems')} artist
        JOIN ${q(database.controlSchema)}.${q('item_order')} ordering ON ordering.item_id = artist."Id"
        WHERE artist."CleanName" = requested."CleanName" AND artist."Type" = $3::bytea
        ORDER BY ordering.position LIMIT 1
      ) selected ON TRUE
      ORDER BY requested."Ordinal"`,
    values: [names.map(nativeTextBytes), names.map(name => nativeTextBytes(cleanValue(name))),
      nativeTextBytes('MediaBrowser.Controller.Entities.Audio.MusicArtist')],
  });
  for (const row of rows.rows) {
    const artists = result.get(decodeNativeTextBytes(row.Name));
    if (!artists) throw new TypeError('Expected a requested DTO artist name.');
    artists.push(decodeNativeTextBytes(row.Id));
  }
  return result;
}

/** Resolve deterministic by-name identities in request order in one lookup. */
export async function queryPostgresIdentitySelectorIds(database: RepositoryQuery, ids: readonly unknown[]) {
  if (!ids.length) return [];
  const baseItems = qualified(database, 'BaseItems');
  const result = await database.client.query<RepositoryIdResult>({
    text: `/* identity-selectors */
      SELECT selected."Id"
      FROM unnest($1::text[]) WITH ORDINALITY requested("Id", "Ordinal")
      LEFT JOIN LATERAL (
        SELECT item."Id"
        FROM ${baseItems} item
        WHERE replace(${nativeTextSql(database.schemaName).guidLower("item.\"Id\"")}, '-', '') = requested."Id"
        ORDER BY item."Id" ASC
        LIMIT 1
      ) selected ON TRUE
      ORDER BY requested."Ordinal"`,
    values: [ids.map(idKey)],
  });
  return result.rows.map(decodeRepositoryId);
}

/**
 * Load only the small navigation plane needed to resolve a client Items scope.
 * Media rows are intentionally excluded; they are selected by the page query.
 */
export async function loadPostgresNavigationRows(database: LibraryStatementDatabase, parentId?: string | null, {
  deferBaseItemHydration = false, signal,
}: NavigationOptions = {}): Promise<LibraryRepositoryRow[]> {
  const baseItems = qualified(database, 'BaseItems');
  const loadRows = deferBaseItemHydration ? loadPostgresDiscoveryRowsByIds : loadPostgresRowsByIds;
  const sql = nativeTextSql(database.schemaName);
  const leafType = (alias: string) => `substring(${sql.projection(`${alias}."Type"`)} from '[^.]+$')`;
  const ids = await itemIds(database,
    `/* navigation-root-ids */
     WITH roots AS MATERIALIZED (
       SELECT root."Id", ${leafType('root')} AS "Type"
       FROM ${baseItems} root
       WHERE ${leafType('root')} = ANY(ARRAY['UserRootFolder', 'AggregateFolder']::text[])
     )
     SELECT item."Id" FROM ${baseItems} item WHERE ${leafType('item')} = ANY($1::text[])
     UNION
     SELECT child."Id" FROM roots root
     JOIN ${baseItems} child ON ${sql.guidKey('child."ParentId"')} = ${sql.guidKey('root."Id"')}
     WHERE root."Type" = 'UserRootFolder' OR ${leafType('child')} = 'Folder'`,
    [NAVIGATION_TYPES], signal);
  if (hasRepositoryId(parentId)) ids.push(parentId);

  const rows = new Map((await loadRows(database, ids, { signal })).map(row => [idKey(row.Id), row]));
  // CollectionFolder can bind a physical root by persisted location even when
  // PhysicalFolderIds is empty or stale. Resolve only those SQL-matched paths;
  // returning every Folder row would turn this navigation read into a library
  // scan. The database expression mirrors the stored separator/case boundary
  // needed by nativePathKey while the final native comparison remains in the
  // caller that consumes these candidates.
  const physicalLocations = [...rows.values()].flatMap(row => {
    const item = mapRecord(row);
    return item?.Type === 'CollectionFolder'
      ? itemPhysicalLocations(item).filter(location => nativePathKey(location) !== null)
      : [];
  });
  if (physicalLocations.length) {
    const locationIds = (await queryPostgresRowsByPaths(database, physicalLocations, {
      itemTypes: ['Folder'],
      maxOwnersPerPath: null, signal,
    })).map(row => row.Id);
    for (const row of await loadRows(database, locationIds, { signal })) rows.set(idKey(row.Id), row);
  }
  // Display parents, persisted parents and physical library roots form a finite
  // graph rooted in the navigation entities. Resolve it to a fixed point without
  // touching unrelated descendants in the media catalogue.
  for (;;) {
    const references: unknown[] = [];
    for (const row of rows.values()) {
      const item = mapRecord(row);
      if (!item) continue;
      const physicalFolderIds = item.PhysicalFolderIds ?? [];
      if (!Array.isArray(physicalFolderIds)) throw new TypeError('Expected native physical folder IDs.');
      const physicalIds: readonly unknown[] = physicalFolderIds;
      for (const id of [item.ParentId, item.DisplayParentId, ...physicalIds]) {
        if (nonemptyId(id) && !rows.has(idKey(id))) references.push(id);
      }
    }
    if (!references.length) break;
    const added = await loadRows(database, references, { signal });
    if (!added.length) break;
    for (const row of added) rows.set(idKey(row.Id), row);
  }
  return [...rows.values()];
}

/**
 * Expand a SQL-selected page with the finite relationship graph required for
 * DTO projection. Ancestors supply context but never become roots for member
 * expansion. Only selected entities and their explicit version/link/owned
 * families can contribute members.
 */
export async function loadPostgresPageGraph<Page extends GraphSeed, Navigation extends GraphSeed = LibraryRepositoryRow>(
  database: PostgresDatabase, pageRows: readonly Page[], navigationRows: readonly Navigation[] = [], {
  includeManualLinks = false,
  includeOwnedItems = false,
  deferBaseItemHydration = false, signal,
}: PageGraphOptions = {}): Promise<(Page | Navigation | LibraryRepositoryRow)[]> {
  const loadRows = deferBaseItemHydration ? loadPostgresDiscoveryRowsByIds : loadPostgresRowsByIds;
  const rows = new Map<string, Page | Navigation | LibraryRepositoryRow>([...navigationRows, ...pageRows].map(row => [idKey(row.Id), row]));

  // Navigation supplies library policy and display context, but is not part
  // of the selected page. Expanding its links loads unrelated media.
  const seeds = [...new Set(pageRows.map(row => idKey(row.Id)))];
  if (!seeds.length) return [...rows.values()];
  const baseItems = qualified(database, 'BaseItems');
  const ancestors = qualified(database, 'AncestorIds');
  const links = qualified(database, 'LinkedChildren');
  // Resolve the complete upward/version/link frame in one recursive statement.
  // Selected/member rows also load their ChannelId root and its parents. That
  // root does not expand another ChannelId: Channel.IsChannelVisible performs
  // one lookup followed by IsVisible, without recursively opening that root.
  // The recursive relation appears once and every expansion is correlated to
  // its current frontier row, so query count remains constant as depth grows.
  // OFFSET 0 keeps the referenced-Id lookup dependent on its current key
  // when PostgreSQL plans the recursive join.
  const result = await withPostgresNativeQueryJitOff(database, session => queryPostgresLibraryStatement<RepositoryIdResult>(session, {
    text: `/* page-relationship-graph */
      WITH RECURSIVE graph("Id", "ExpandMembers") AS (
        SELECT seed."Id", TRUE
        FROM ${baseItems} seed
        WHERE replace(${nativeTextSql(database.schemaName).guidLower("seed.\"Id\"")}, '-', '') = ANY($1::text[])
        UNION
        SELECT edge."Id", edge."ExpandMembers"
        FROM graph parent
        CROSS JOIN LATERAL (
          SELECT referenced."Id", parent."ExpandMembers" AND reference."Version" AS "ExpandMembers"
          FROM ${baseItems} current
          CROSS JOIN LATERAL (VALUES
            (current."ParentId", FALSE), (current."TopParentId", FALSE),
            (current."SeasonId", FALSE), (current."SeriesId", FALSE),
            (current."OwnerId", FALSE), (current."PrimaryVersionId", TRUE),
            (CASE WHEN parent."ExpandMembers" THEN current."ChannelId" END, FALSE)
          ) reference("Id", "Version")
          CROSS JOIN LATERAL (
            SELECT referenced."Id" FROM ${baseItems} referenced
            WHERE replace(${nativeTextSql(database.schemaName).guidLower("referenced.\"Id\"")}, '-', '') = replace(${nativeTextSql(database.schemaName).guidLower("reference.\"Id\"")}, '-', '')
            OFFSET 0
          ) referenced
          WHERE replace(${nativeTextSql(database.schemaName).guidLower("current.\"Id\"")}, '-', '') = replace(${nativeTextSql(database.schemaName).guidLower("parent.\"Id\"")}, '-', '')
            AND reference."Id" IS NOT NULL
          UNION
          SELECT referenced."Id", FALSE
          FROM ${ancestors} relation
          JOIN ${baseItems} referenced ON ${nativeTextSql(database.schemaName).guidLower("referenced.\"Id\"")} = ${nativeTextSql(database.schemaName).guidLower("relation.\"ParentItemId\"")}
          WHERE ${nativeTextSql(database.schemaName).guidLower("relation.\"ItemId\"")} = ${nativeTextSql(database.schemaName).guidLower("parent.\"Id\"")}
          UNION
          SELECT alternate."Id", TRUE
          FROM ${baseItems} current
          JOIN ${baseItems} alternate
            ON replace(${nativeTextSql(database.schemaName).guidLower("alternate.\"PrimaryVersionId\"")}, '-', '')
              = replace(${nativeTextSql(database.schemaName).guidLower("current.\"Id\"")}, '-', '')
          WHERE replace(${nativeTextSql(database.schemaName).guidLower("current.\"Id\"")}, '-', '') = replace(${nativeTextSql(database.schemaName).guidLower("parent.\"Id\"")}, '-', '')
            AND parent."ExpandMembers"
            AND (current."PrimaryVersionId" IS NULL
              OR replace(${nativeTextSql(database.schemaName).guidLower("current.\"PrimaryVersionId\"")}, '-', '')
                = '00000000000000000000000000000000')
          UNION
          SELECT child."Id", TRUE
          FROM ${links} relation
          JOIN ${baseItems} child ON ${nativeTextSql(database.schemaName).guidLower("child.\"Id\"")} = ${nativeTextSql(database.schemaName).guidLower("relation.\"ChildId\"")}
          WHERE ${nativeTextSql(database.schemaName).guidLower("relation.\"ParentId\"")} = ${nativeTextSql(database.schemaName).guidLower("parent.\"Id\"")}
            AND parent."ExpandMembers"
            AND ($2::boolean OR relation."ChildType" IN (2, 3))
          UNION
          SELECT owned."Id", TRUE
          FROM ${baseItems} owned
          WHERE $3::boolean AND parent."ExpandMembers"
            AND replace(${nativeTextSql(database.schemaName).guidLower("owned.\"OwnerId\"")}, '-', '') = replace(${nativeTextSql(database.schemaName).guidLower("parent.\"Id\"")}, '-', '')
        ) edge
      )
      SELECT DISTINCT "Id" FROM graph`,
    values: [seeds, includeManualLinks === true, includeOwnedItems === true], ...(signal && { signal }),
  }));
  const missingIds = result.rows.map(decodeRepositoryId).filter(hasRepositoryId).filter(id => !rows.has(idKey(id)));
  for (const row of await loadRows(database, missingIds, { signal })) rows.set(idKey(row.Id), row);

  return [...rows.values()];
}

/** Discover a bounded item/navigation relationship graph, then hydrate it once. */
export async function loadPostgresItemGraph(database: PostgresDatabase, ids: readonly unknown[], {
  includeManualLinks = false, signal,
}: Pick<PageGraphOptions, 'includeManualLinks' | 'signal'> = {}) {
  const requestedRows = await loadPostgresDiscoveryRowsByIds(database, ids, { signal });
  const navigationRows = await loadPostgresNavigationRows(database, undefined,
    { deferBaseItemHydration: true, signal });
  const graphRows = await loadPostgresPageGraph(database, requestedRows, navigationRows,
    { includeManualLinks, deferBaseItemHydration: true, signal });
  return loadPostgresRowsByIds(database, graphRows.map(row => row.Id), { signal });
}

/**
 * Load the relationship frame needed by metadata refresh for one item. Direct
 * children and owned extras are bounded by the requested item. Folder metadata
 * traverses its physical subtree; by-name artists and TV items use their native
 * repository selectors, including presentation-key members outside that tree.
 */
export async function loadPostgresMetadataRows<Seed extends GraphSeed = LibraryRepositoryRow>(database: PostgresDatabase,
  referenceId: string | undefined, {
  targetRows,
  targetType,
  targetName,
  includeDescendants = false,
  includeChildren = true,
  configuration = {},
}: MetadataGraphOptions<Seed> = {}): Promise<(Seed | LibraryRepositoryRow)[]> {
  const requestedRows: readonly (Seed | LibraryRepositoryRow)[] = targetRows ?? await loadPostgresRowsByIds(database, [referenceId]);
  const navigationRows = await loadPostgresNavigationRows(database, referenceId);
  const target = requestedRows[0] ? mapRecord(requestedRows[0]) : null;
  targetType ??= target?.Type;
  targetName ??= target?.Name;
  const baseItems = qualified(database, 'BaseItems');
  const ancestors = qualified(database, 'AncestorIds');
  const itemValues = qualified(database, 'ItemValues');
  const itemValuesMap = qualified(database, 'ItemValuesMap');
  const rawSeriesKey = targetType === 'Series' ? target?.PresentationUniqueKey : null;
  const seriesKey = targetType === 'Series'
    ? (typeof rawSeriesKey === 'string' && clrTrim(rawSeriesKey) ? rawSeriesKey : (target && createPresentationUniqueKey(target)))
    : null;
  const hasSeriesKey = typeof seriesKey === 'string' && clrTrim(seriesKey).length > 0;
  const values = [idKey(referenceId), targetType ?? '', nativeTextBytes(cleanValue(targetName ?? '')), includeDescendants === true,
    !nonemptyId(target?.ParentId), hasSeriesKey ? nativeTextBytes(seriesKey) : null, hasSeriesKey, includeChildren];
  const discoversRelated = includeChildren || targetType === 'Series' || (targetType === 'MusicArtist' && !nonemptyId(target?.ParentId));
  const result = discoversRelated ? await queryPostgresLibraryStatement<RepositoryIdResult>(database, {
    text: `SELECT item."Id"
      FROM ${baseItems} item
      WHERE $8::boolean AND (replace(${nativeTextSql(database.schemaName).guidLower("item.\"ParentId\"")}, '-', '') = $1
        OR replace(${nativeTextSql(database.schemaName).guidLower("item.\"OwnerId\"")}, '-', '') = $1)
      UNION
      SELECT descendant."ItemId" AS "Id"
      FROM ${ancestors} descendant
      WHERE replace(${nativeTextSql(database.schemaName).guidLower("descendant.\"ParentItemId\"")}, '-', '') = $1
        AND $8::boolean AND ($4::boolean OR $2 = ANY(ARRAY['Folder', 'PhotoAlbum', 'Series', 'Season', 'MusicAlbum', 'MusicArtist']::text[]))
      UNION
      SELECT subtree."Id"
      FROM (
        WITH RECURSIVE descendants("Id") AS (
          SELECT child."Id"
          FROM ${baseItems} child
          WHERE replace(${nativeTextSql(database.schemaName).guidLower("child.\"ParentId\"")}, '-', '') = $1
          UNION
          SELECT child."Id"
          FROM descendants parent
          JOIN ${baseItems} child ON ${nativeTextSql(database.schemaName).guidLower("child.\"ParentId\"")} = ${nativeTextSql(database.schemaName).guidLower("parent.\"Id\"")}
        )
        SELECT "Id" FROM descendants
      ) subtree
      WHERE $8::boolean AND ($4::boolean OR $2 = ANY(ARRAY['Folder', 'PhotoAlbum', 'Series', 'Season', 'MusicAlbum', 'MusicArtist']::text[]))
      UNION
      SELECT album."Id"
      FROM ${baseItems} album
      JOIN ${itemValuesMap} value_map ON ${nativeTextSql(database.schemaName).guidLower("value_map.\"ItemId\"")} = ${nativeTextSql(database.schemaName).guidLower("album.\"Id\"")}
      JOIN ${itemValues} value ON ${nativeTextSql(database.schemaName).guidLower("value.\"ItemValueId\"")} = ${nativeTextSql(database.schemaName).guidLower("value_map.\"ItemValueId\"")}
      WHERE $2 = 'MusicArtist' AND $5::boolean
        AND substring(${nativeTextSql(database.schemaName).projection("album.\"Type\"")} from '[^.]+$') IN ('MusicAlbum', 'Audio', 'MusicVideo')
        AND album."IsFolder" IS FALSE
        AND value."Type" IN (0, 1)
        AND value."CleanValue" = $3
      UNION
      SELECT member."Id"
      FROM ${baseItems} member
      WHERE $2 = 'Series' AND substring(${nativeTextSql(database.schemaName).projection("member.\"Type\"")} from '[^.]+$') IN ('Season', 'Episode')
        AND (($7::boolean AND member."SeriesPresentationUniqueKey" = $6)
          OR (NOT $7::boolean AND (
            replace(${nativeTextSql(database.schemaName).guidLower("member.\"SeriesId\"")}, '-', '') = $1
            OR replace(${nativeTextSql(database.schemaName).guidLower("member.\"ParentId\"")}, '-', '') = $1
            OR EXISTS (
              SELECT 1 FROM ${ancestors} member_ancestor
              WHERE ${nativeTextSql(database.schemaName).guidLower("member_ancestor.\"ItemId\"")} = ${nativeTextSql(database.schemaName).guidLower("member.\"Id\"")}
                AND replace(${nativeTextSql(database.schemaName).guidLower("member_ancestor.\"ParentItemId\"")}, '-', '') = $1
            )
          )))`,
    values,
  }) : { rows: [] };
  const relatedRows = await loadPostgresRowsByIds(database,
    result.rows.map(decodeRepositoryId).filter(hasRepositoryId));
  const relationshipSeeds = [...requestedRows, ...relatedRows];
  let graphRows = await loadPostgresPageGraph(database, relationshipSeeds, [],
    { includeManualLinks: includeChildren, includeOwnedItems: includeChildren });
  if (target?.Type === 'Season') {
    const byId = new Map(graphRows.map(row => [idKey(row.Id), mapRecord(row)]));
    const series = resolveSeries(target, byId);
    if (series && series.SourceType !== 'Channel' && series.SourceType !== 1) {
      const seasonSeriesKey = typeof series.PresentationUniqueKey === 'string' && clrTrim(series.PresentationUniqueKey)
        ? series.PresentationUniqueKey : createPresentationUniqueKey(series);
      const page = await queryPostgresSeriesEpisodePage(database, {
        mode: 'season', seasonId: target.Id,
        seriesKey: seasonSeriesKey,
        seriesId: series.Id,
        includeMissing: true,
        includeSpecials: configuration.DisplaySpecialsWithinSeasons ?? true,
      });
      graphRows = await loadPostgresPageGraph(database, [...relationshipSeeds, ...page.rows], [],
        { includeManualLinks: true, includeOwnedItems: true });
    }
  }
  // A flat Episode can point directly at its Series while relying on
  // ParentIndexNumber to recover the persisted Season.  Upward graph loading
  // reaches the Series but intentionally never expands its children, so load
  // only the matching numbered Season sibling instead of the Series subtree.
  if (target?.Type === 'Episode' && target.ParentIndexNumber != null) {
    const graphItems = new Map(graphRows.map(row => {
      const item = mapRecord(row);
      return [idKey(row.Id), item];
    }));
    const parent = graphItems.get(idKey(target.ParentId));
    const seriesId = nonemptyId(target.SeriesId) ? target.SeriesId
      : parent?.Type === 'Series' ? parent.Id
        : parent?.Type === 'Season' ? parent.SeriesId ?? parent.ParentId : null;
    if (nonemptyId(seriesId)) {
      const seasonIds = await database.client.query<RepositoryIdResult>({
        text: `SELECT season."Id"
          FROM ${baseItems} season
          WHERE substring(${nativeTextSql(database.schemaName).projection("season.\"Type\"")} from '[^.]+$') = 'Season'
            AND (replace(${nativeTextSql(database.schemaName).guidLower("season.\"ParentId\"")}, '-', '') = $1
              OR replace(${nativeTextSql(database.schemaName).guidLower("season.\"SeriesId\"")}, '-', '') = $1)
            AND season."IndexNumber" = $2`,
        values: [idKey(seriesId), target.ParentIndexNumber],
      });
      const seasonRows = await loadPostgresRowsByIds(database,
        seasonIds.rows.map(row => row.Id).filter(nonemptyId));
      if (seasonRows.length) graphRows = await loadPostgresPageGraph(database,
        [...relationshipSeeds, ...seasonRows], [], { includeManualLinks: true, includeOwnedItems: true });
    }
  }
  // Keep navigation out of every ownership/link expansion, including later
  // generations of extras. Merge the context only after discovery converges.
  return [...new Map([...navigationRows, ...graphRows].map(row => [idKey(row.Id), row])).values()];
}

/**
 * Compute Jellyfin folder user-data counters in PostgreSQL for only the folders
 * on the selected page.  Presentation-key replicas and linked descendants are
 * folded before ownership/version filtering, matching DTO aggregation without
 * materialising every descendant in the application process.
 */
export async function queryPostgresFolderStats(database: PostgresDatabase, folderIds: readonly unknown[], userId: string | null | undefined,
  { visibility, signal }: SignalOptions & { visibility?: ItemVisibility | null } = {}): Promise<Map<string, Readonly<FolderPlayStats>>> {
  const ids = [...new Set(folderIds.filter(nonemptyId).map(idKey))];
  if (!ids.length || !nonemptyId(userId)) return new Map<string, Readonly<FolderPlayStats>>();
  const baseItems = qualified(database, 'BaseItems');
  const ancestors = qualified(database, 'AncestorIds');
  const links = qualified(database, 'LinkedChildren');
  const userData = qualified(database, 'UserData');
  const itemValues = qualified(database, 'ItemValues');
  const itemValuesMap = qualified(database, 'ItemValuesMap');
  const sql = nativeTextSql(database.schemaName);
  const family = (alias: string) => postgresAliasedVersionFamilyKey(database.schemaName, alias);
  const values: unknown[] = [ids, idKey(userId)];
  const bind = (value: unknown) => { values.push(value); return `$${values.length}`; };
  const topParentFilter = (alias: string) => {
    if (!visibility?.libraryTopParentIds?.length) return null;
    const libraries = `${bind(visibility.libraryTopParentIds.map(idKey))}::text[]`;
    const allowed = `${bind((visibility.topParentIds ?? []).map(idKey))}::text[]`;
    const key = sql.guidKey(`${alias}."TopParentId"`);
    return `(${alias}."TopParentId" IS NULL OR NOT (${key} = ANY(${libraries})) OR ${key} = ANY(${allowed}))`;
  };
  const accessPredicates = (alias: string) => {
    if (!visibility) return [];
    const predicates: string[] = [];
    const scope = topParentFilter(alias);
    if (scope) predicates.push(scope);
    const inheritedTagExists = (names: readonly string[]) => {
      const parameter = `${bind(names.map(value => nativeTextBytes(cleanValue(value))))}::bytea[]`;
      return `EXISTS (
        SELECT 1 FROM ${itemValuesMap} permission_map
        JOIN ${itemValues} permission_value ON ${sql.guidKey('permission_value."ItemValueId"')} = ${sql.guidKey('permission_map."ItemValueId"')}
        WHERE permission_value."Type" = 4
          AND permission_value."CleanValue" = ANY(${parameter})
          AND (${sql.guidKey('permission_map."ItemId"')} = ${sql.guidKey(`${alias}."Id"`)}
            OR ${sql.guidKey('permission_map."ItemId"')} = ${sql.guidKey(`${alias}."TopParentId"`)}
            OR ${sql.guidKey('permission_map."ItemId"')} = ${sql.guidKey(`${alias}."SeriesId"`)}
            OR ${sql.guidKey('permission_map."ItemId"')} IN (
              SELECT ${sql.guidKey('permission_ancestor."ParentItemId"')}
              FROM ${ancestors} permission_ancestor
              WHERE ${sql.guidKey('permission_ancestor."ItemId"')} = ${sql.guidKey(`${alias}."Id"`)}
            ))
      )`;
    };
    if (visibility.blockedTags?.length) predicates.push(`NOT ${inheritedTagExists(visibility.blockedTags)}`);
    if (visibility.allowedTags?.length) predicates.push(inheritedTagExists(visibility.allowedTags));
    if (visibility.maxRating != null) {
      const maxRating = bind(visibility.maxRating);
      const maxSub = bind(visibility.maxSubRating ?? 0);
      predicates.push(`(${alias}."InheritedParentalRatingValue" IS NULL
        OR ${alias}."InheritedParentalRatingValue" < ${maxRating}
        OR (${alias}."InheritedParentalRatingValue" = ${maxRating}
          AND COALESCE(${alias}."InheritedParentalRatingSubValue", 0) <= ${maxSub}))`);
    }
    if (visibility.blockUnratedTypes?.length) {
      const blockedTypes = `${bind(visibility.blockUnratedTypes.map(nativeTextBytes))}::bytea[]`;
      predicates.push(`(${alias}."InheritedParentalRatingValue" IS NULL
        AND ${alias}."UnratedType" = ANY(${blockedTypes})) IS NOT TRUE`);
    }
    return predicates;
  };
  const memberScope = topParentFilter('member');
  const leafAccess = accessPredicates('leaf');
  const versionAccess = accessPredicates('version_item');
  const result = await withPostgresNativeQueryJitOff(database,
    session => session.client.query<{ Id: Buffer; RecursiveItemCount: ExactCount; PlayedItemCount: ExactCount }>({
    text: `WITH RECURSIVE requested AS (
      SELECT folder."Id", folder."PresentationUniqueKey"
      FROM ${baseItems} folder
      WHERE ${sql.guidKey('folder."Id"')} = ANY($1::text[])
    ), members AS (
      SELECT requested."Id" AS "FolderId", member."Id" AS "MemberId"
      FROM requested
      JOIN ${baseItems} member ON ${sql.guidKey('member."Id"')} = ${sql.guidKey('requested."Id"')}
        OR (requested."PresentationUniqueKey" IS NOT NULL
          AND member."IsFolder" IS TRUE
          AND member."PresentationUniqueKey" = requested."PresentationUniqueKey"
          ${memberScope ? `AND ${memberScope}` : ''}
          AND NOT EXISTS (SELECT 1 FROM ${links} own_link WHERE ${sql.guidKey('own_link."ParentId"')} = ${sql.guidKey('requested."Id"')}))
    ), parent_tree("FolderId", "ItemId") AS (
      SELECT members."FolderId", child."Id"
      FROM members
      JOIN ${baseItems} child ON ${sql.guidKey('child."ParentId"')} = ${sql.guidKey('members."MemberId"')}
      UNION
      SELECT parent_tree."FolderId", child."Id"
      FROM parent_tree
      JOIN ${baseItems} child ON ${sql.guidKey('child."ParentId"')} = ${sql.guidKey('parent_tree."ItemId"')}
    ), candidate_ids AS (
      SELECT parent_tree."FolderId", parent_tree."ItemId"
      FROM parent_tree
      UNION
      SELECT members."FolderId", relation."ItemId"
      FROM members JOIN ${ancestors} relation ON ${sql.guidKey('relation."ParentItemId"')} = ${sql.guidKey('members."MemberId"')}
      UNION
      SELECT members."FolderId", relation."ChildId"
      FROM members JOIN ${links} relation ON ${sql.guidKey('relation."ParentId"')} = ${sql.guidKey('members."MemberId"')}
      UNION
      SELECT members."FolderId", descendant."ItemId"
      FROM members
      JOIN ${links} relation ON ${sql.guidKey('relation."ParentId"')} = ${sql.guidKey('members."MemberId"')}
      JOIN ${ancestors} descendant ON ${sql.guidKey('descendant."ParentItemId"')} = ${sql.guidKey('relation."ChildId"')}
    ), leaves AS (
      SELECT DISTINCT candidate_ids."FolderId", leaf.*
      FROM candidate_ids JOIN ${baseItems} leaf ON ${sql.guidKey('leaf."Id"')} = ${sql.guidKey('candidate_ids."ItemId"')}
      WHERE leaf."IsFolder" IS FALSE AND leaf."IsVirtualItem" IS FALSE
        AND (leaf."OwnerId" IS NULL OR leaf."ExtraType" IS NOT NULL)
        AND (leaf."PrimaryVersionId" IS NULL OR NOT EXISTS (
          SELECT 1 FROM ${baseItems} primary_item
          WHERE ${sql.guidKey('primary_item."Id"')} = ${sql.guidKey('leaf."PrimaryVersionId"')}
            AND ${sql.guidKey('primary_item."TopParentId"')} IS NOT DISTINCT FROM ${sql.guidKey('leaf."TopParentId"')}
        ))
        ${leafAccess.length ? `AND ${leafAccess.join('\n        AND ')}` : ''}
    ), leaf_state AS (
      SELECT leaves."FolderId", leaves."Id",
        EXISTS (
          SELECT 1 FROM ${baseItems} version_item
          JOIN ${userData} played_data ON ${sql.guidKey('played_data."ItemId"')} = ${sql.guidKey('version_item."Id"')}
          WHERE ${family('version_item')} = ${family('leaves')}
            ${versionAccess.length ? `AND ${versionAccess.join('\n            AND ')}` : ''}
            AND ${sql.guidKey('played_data."UserId"')} = $2
            AND played_data."Played" IS TRUE
        ) AS "Played"
      FROM leaves
    )
    SELECT requested."Id", count(leaf_state."Id")::bigint AS "RecursiveItemCount",
      count(leaf_state."Id") FILTER (WHERE leaf_state."Played")::bigint AS "PlayedItemCount"
    FROM requested LEFT JOIN leaf_state ON leaf_state."FolderId" = requested."Id"
    GROUP BY requested."Id"`,
    values, ...(signal && { signal }),
  }));
  return new Map(result.rows.map(row => {
    const total = safeNonnegativeInteger(row.RecursiveItemCount, 'folder recursive-item count');
    const played = safeNonnegativeInteger(row.PlayedItemCount, 'folder played-item count');
    if (played > total) throw new Error('PostgreSQL returned inconsistent folder item counts.');
    return [idKey(decodeNativeTextBytes(row.Id)), Object.freeze({
      RecursiveItemCount: total,
      UnplayedItemCount: total - played,
      Played: played === total,
      PlayedPercentage: total ? played / total * 100 : null,
    })];
  }));
}
