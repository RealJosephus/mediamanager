import { decodeNativeTextBytes, nativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { quoteIdentifier as q } from '../database/model.js';
import { buildPostgresItemPageQuery, queryPostgresItemPage } from '../database/postgres-item-query.js';
import { postgresOrdinalIgnoreCaseKeyFunctionName } from '../database/postgres-runtime-schema.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { guid, idKey } from './records.js';
import { calculateSimilarScore } from './similar-items.js';
import { failureProperty } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemVisibility } from '../database/postgres-item-query-contracts.js';

type SimilarDatabase = Pick<PostgresDatabase, 'dialect' | 'schemaName' | 'controlSchema'>;
type IdList = readonly unknown[] | null;
type SimilarAccessOptions = { userId?: string | null; visibility?: ItemVisibility | null;
  nameAccessTypes?: readonly string[]; signal?: AbortSignal };
type GenreTagOptions = { limit?: number | null; excludeItemIds?: IdList; excludeArtistIds?: IdList };
type SimilarGenreTagItem = { Type: string; Genres?: readonly (string | null)[] | null; Tags?: readonly (string | null)[] | null;
  IsMovie?: boolean | null; IsSeries?: boolean | null };
type LocalSimilarOptions = SimilarAccessOptions & GenreTagOptions & {
  itemType?: string;
  includeItemTypes?: readonly string[];
  genres?: readonly (string | null)[] | null;
  tags?: readonly (string | null)[] | null;
  groupByPresentationKey?: boolean;
  matchNoItems?: boolean;
};
type MovieSimilarOptions = Pick<SimilarAccessOptions, 'userId' | 'visibility'> & {
  sourceIds?: IdList;
  excludeItemIds?: IdList;
  enableExternalContent?: boolean;
  limit?: number;
};
type MovieSimilarPageOptions = Omit<MovieSimilarOptions, 'sourceIds'> & { sourceId?: unknown; signal?: AbortSignal };
type ResolvedAccessOptions = SimilarAccessOptions & { includeOwnedItems?: boolean; includeAlternateVersions?: boolean };
type SimilarCursor = { ordinal: number; id: string };
type RemoteReference = { ProviderName: string; ProviderId: string; Score?: unknown };
type RemoteSimilarOptions = SimilarAccessOptions & {
  itemType?: string;
  references?: readonly unknown[];
  referencePositions?: readonly number[] | null;
  providerOrderIndex?: number;
  limit?: number;
  after?: SimilarCursor | null;
};
type MovieSimilarRow = { Id: Buffer | null; HasCandidates?: boolean };
type SimilarReferenceRow = { Id: Buffer; Ordinal: number };

function table(database: SimilarDatabase, name: string) {
  if (database?.dialect !== 'postgres') throw new TypeError('A PostgreSQL database is required.');
  return `${q(database.schemaName)}.${q(name)}`;
}

function ordinalKey(database: SimilarDatabase, expression: string) {
  return `${q(database.schemaName)}.${q(postgresOrdinalIgnoreCaseKeyFunctionName)}(${expression})`;
}

function uniqueIds(ids?: IdList) {
  return [...new Map((ids ?? []).filter(value => value != null && String(value) !== '')
    .map(value => [idKey(value), guid(value)])).values()];
}

function validatePositions(positions: readonly number[], length: number) {
  if (!Array.isArray(positions) || positions.length !== length
    || positions.some((position: unknown) => typeof position !== 'number' || !Number.isSafeInteger(position) || position < 0)) {
    throw new TypeError('Remote similar-items reference positions must match the reference page.');
  }
}

/** Translate the native unweighted providers' bounded query contract. */
export function localGenreTagSimilarQuery(item: SimilarGenreTagItem, query: GenreTagOptions = {}, { enableExternalContent = true } = {}) {
  const program = item.Type === 'LiveTvProgram';
  const movie = program && item.IsMovie;
  const requestedLimit = query.limit ?? 50;
  const includeItemTypes = movie ? enableExternalContent ? ['Movie', 'Trailer', 'LiveTvProgram'] : ['Movie']
    : program ? item.IsSeries ? ['Series'] : ['Program'] : [item.Type];
  return {
    includeItemTypes,
    genres: item.Genres ?? [],
    tags: item.Tags ?? [],
    excludeItemIds: query.excludeItemIds ?? [],
    excludeArtistIds: ['Series', 'LiveTvProgram'].includes(item.Type) ? [] : query.excludeArtistIds ?? [],
    limit: movie ? Math.max(0, (requestedLimit + 4) | 0) : Math.max(0, requestedLimit),
    // The pin's GetBaseItemKind is Program, which ItemTypeLookup does not map.
    // Its empty WhereOneOrMany type set matches nothing, not all TV programs.
    matchNoItems: program && !item.IsMovie && !item.IsSeries,
  };
}

/**
 * Execute Jellyfin's local genre/tag similar-items provider entirely in
 * PostgreSQL. The returned rows are bounded by the provider's requested limit;
 * no catalogue rows are materialised by the application process.
 */
export async function queryPostgresLocalSimilarRows(database: PostgresDatabase, {
  itemType,
  includeItemTypes = itemType ? [itemType] : [],
  genres = [],
  tags = [],
  excludeItemIds = [],
  excludeArtistIds = [],
  limit,
  userId,
  visibility,
  nameAccessTypes = [],
  groupByPresentationKey = false,
  matchNoItems = false,
  signal,
}: LocalSimilarOptions = {}) {
  if (limit == null || !Number.isSafeInteger(limit) || limit < 0) throw new TypeError('Similar-items limit must be a non-negative integer.');
  if (!includeItemTypes.length) throw new TypeError('Similar-items types are required.');
  if (matchNoItems) return [];
  const page = await queryPostgresItemPage(database, {
    includeitemtypes: includeItemTypes,
    genres,
    tags,
    excludeitemids: uniqueIds(excludeItemIds),
    excludeartistids: uniqueIds(excludeArtistIds),
    sortby: ['Random'],
    sortorder: ['Ascending'],
    limit,
  }, {
    userId,
    visibility,
    nameAccessTypes,
    requireRelatedNameAccess: nameAccessTypes.length > 0,
    groupByPresentationKey,
    signal,
  });
  return page.rows;
}

/**
 * Movie/Trailer weighting, pre-access shortlist, access filtering, exact-key
 * deduplication and paging remain relational. Only the final page is decoded.
 * Each source key is distinct, while duplicate matching candidate map rows
 * intentionally contribute repeatedly, as in MovieSimilarItemsProvider.
 */
export function buildPostgresMovieSimilarPlan(database: SimilarDatabase, {
  sourceIds,
  excludeItemIds = [],
  enableExternalContent = true,
  limit = 50,
  userId,
  visibility,
}: MovieSimilarOptions = {}) {
  if (!Number.isInteger(limit) || limit < 0 || limit > 2_147_483_647) {
    throw new TypeError('Movie similar-items limit must be a non-negative Int32.');
  }
  const sources = uniqueIds(sourceIds).map(idKey);
  // LINQ Take receives the unchecked native Int32 multiplication.
  const candidateLimit = Math.max(0, Math.imul(limit, 3));
  if (!sources.length || !candidateLimit) return null;
  const baseItems = table(database, 'BaseItems');
  const maps = table(database, 'ItemValuesMap');
  const itemValues = table(database, 'ItemValues');
  const people = table(database, 'Peoples');
  const peopleMaps = table(database, 'PeopleBaseItemMap');
  const valueOrder = `${q(database.controlSchema)}.${q('item_value_order')}`;
  const { guidKey, projection } = nativeTextSql(database.schemaName);
  const accessPlan = buildPostgresItemPageQuery(database, {
    includeitemtypes: enableExternalContent ? ['Movie', 'Trailer', 'LiveTvProgram'] : ['Movie'],
    excludeitemids: uniqueIds(excludeItemIds),
    ismovie: true,
    isplayed: false,
  }, {
    itemIdsPlan: { text: `SELECT candidate."Id" FROM ${baseItems} candidate
      WHERE ${guidKey('candidate."Id"')} IN (SELECT "Id" FROM similar_shortlist)`, values: [] },
    userId,
    visibility,
    // The provider applies TranslateQuery, not the repository's usual grouping.
    groupByPresentationKey: false,
  });
  const offset = 3;
  const accessText = accessPlan.text.replace(/\$(\d+)/gu,
    (_match: string, ordinal: string) => `$${Number(ordinal) + offset}`);
  const hiddenVersion = `NOT EXISTS (SELECT 1 FROM ${baseItems} alternate
    JOIN ${baseItems} primary_item ON ${guidKey('primary_item."Id"')} = ${guidKey('alternate."PrimaryVersionId"')}
      AND ${guidKey('primary_item."TopParentId"')} IS NOT DISTINCT FROM ${guidKey('alternate."TopParentId"')}
    WHERE ${guidKey('alternate."Id"')} = ${guidKey('candidate_map."ItemId"')}
      AND alternate."PrimaryVersionId" IS NOT NULL)`;
  // The pinned native access lookup uses IX_BaseItems_Type_TopParentId_Id
  // for a parent-constrained query and the Id key otherwise. Its subsequent
  // score sort is stable; preserve that observed order for equal scores.
  const accessTieOrder = visibility?.topParentIds?.length
    ? 'item."Type", item."TopParentId", item."Id"'
    : 'item."Id"';
  const scoreCtes = `/* movie-similar-weighted-page */
      WITH sources AS (SELECT * FROM unnest($1::text[]) WITH ORDINALITY AS source("SourceId", "SourceOrder")),
      source_values AS (
        SELECT DISTINCT ON (source."SourceId", value."Type", value."CleanValue")
          source."SourceId", value."Type", value."CleanValue", value."Value" AS "KeyOrder"
        FROM ${maps} source_map
        JOIN ${itemValues} value ON ${guidKey('value."ItemValueId"')} = ${guidKey('source_map."ItemValueId"')}
        JOIN sources source ON ${guidKey('source_map."ItemId"')} = source."SourceId"
        WHERE value."Type" IN (2, 4, 3)
        ORDER BY source."SourceId", value."Type", value."CleanValue", value."Value" ASC NULLS LAST
      ), ordered_values AS (
        SELECT source_values.*, row_number() OVER (PARTITION BY "SourceId", "Type" ORDER BY "KeyOrder") AS "KeyPosition"
        FROM source_values
      ), source_people AS (
        SELECT DISTINCT source."SourceId", ${guidKey('source_map."PeopleId"')} AS "PeopleId",
          CASE ${projection('person."PersonType"')} WHEN 'Director' THEN 50 ELSE 15 END AS "Weight"
        FROM ${peopleMaps} source_map
        JOIN ${people} person ON ${guidKey('person."Id"')} = ${guidKey('source_map."PeopleId"')}
        JOIN sources source ON ${guidKey('source_map."ItemId"')} = source."SourceId"
        WHERE ${projection('person."PersonType"')} COLLATE "C" IN ('Director', 'Actor', 'GuestStar')
      ), ordered_people AS (
        SELECT source_people.*, min("PeopleId" COLLATE "C") OVER (PARTITION BY "SourceId", "Weight") AS "WeightOrder"
        FROM source_people
      ), dimension_matches AS (
        SELECT source_value."SourceId", ${guidKey('candidate_map."ItemId"')} AS "Id",
          CASE source_value."Type" WHEN 2 THEN 10 ELSE 5 END AS "Weight",
          (CASE source_value."Type" WHEN 2 THEN '0/' WHEN 4 THEN '1/' ELSE '2/' END
            || lpad(source_value."KeyPosition"::text, 20, '0') || '/'
            || lpad(value_sequence.position::text, 20, '0') || '/' || ${guidKey('candidate_map."ItemId"')}) AS "EntryOrder"
        FROM ordered_values source_value
        JOIN ${itemValues} value ON value."Type" = source_value."Type"
          AND value."CleanValue" = source_value."CleanValue"
        JOIN ${valueOrder} value_sequence ON value_sequence.value_id = value."ItemValueId"
        JOIN ${maps} candidate_map ON ${guidKey('candidate_map."ItemValueId"')} = ${guidKey('value."ItemValueId"')}
        WHERE ${guidKey('candidate_map."ItemId"')} <> source_value."SourceId" AND ${hiddenVersion}
        UNION ALL
        SELECT source_person."SourceId", ${guidKey('candidate_map."ItemId"')}, source_person."Weight",
          '3/' || source_person."WeightOrder" || '/' || source_person."PeopleId" || '/' || ${guidKey('candidate_map."ItemId"')}
        FROM ordered_people source_person
        JOIN ${peopleMaps} candidate_map ON ${guidKey('candidate_map."PeopleId"')} = source_person."PeopleId"
        WHERE ${guidKey('candidate_map."ItemId"')} <> source_person."SourceId" AND ${hiddenVersion}
      ), similar_scores AS (
        SELECT "SourceId", "Id", sum("Weight") AS "Score", min("EntryOrder" COLLATE "C") AS "FirstEntry"
        FROM dimension_matches GROUP BY "SourceId", "Id"
      ), similar_shortlist AS MATERIALIZED (
        SELECT "Id", "SourceId", "Score" FROM (
          SELECT "Id", "SourceId", "Score", row_number() OVER (PARTITION BY "SourceId"
            ORDER BY "Score" DESC, "FirstEntry" COLLATE "C") AS "Rank" FROM similar_scores
        ) ranked_sources WHERE "Rank" <= $2
      )`;
  if (!userId) {
    // A null user only throws after scoring produced a shortlist. Do not
    // confuse a source-only relation with an actual comparison candidate.
    return {
      text: `${scoreCtes} SELECT EXISTS (SELECT 1 FROM similar_shortlist) AS "HasCandidates"`,
      values: [sources, candidateLimit],
    };
  }
  return {
    text: `${scoreCtes}, accessible AS (
        ${accessText}
      ), ranked AS (
        SELECT item."Id", scores."SourceId", scores."Score", item."PrimaryVersionId" IS NOT NULL AS "Alternate",
          row_number() OVER (PARTITION BY scores."SourceId" ORDER BY ${accessTieOrder}) AS "AccessOrdinal",
          row_number() OVER (PARTITION BY scores."SourceId", item."PresentationUniqueKey"
            ORDER BY scores."Score" DESC, item."PrimaryVersionId" IS NOT NULL, ${accessTieOrder}) AS "KeyRank"
        FROM accessible
        JOIN ${baseItems} item ON item."Id" = accessible."Id"
        JOIN similar_shortlist scores ON scores."Id" = ${guidKey('item."Id"')}
      ), picked AS (
        SELECT "Id", "SourceId", row_number() OVER (PARTITION BY "SourceId"
          ORDER BY "Score" DESC, "Alternate", "AccessOrdinal") AS "ItemOrder"
        FROM ranked WHERE "KeyRank" = 1
      )
      SELECT picked.*, sources."SourceOrder" FROM picked JOIN sources USING ("SourceId")
      WHERE "ItemOrder" <= $3 ORDER BY "SourceOrder", "ItemOrder"`,
    values: [sources, candidateLimit, limit, ...accessPlan.values],
  };
}

export async function queryPostgresMovieSimilarRows(database: PostgresDatabase,
  { sourceId, signal, ...options }: MovieSimilarPageOptions = {}) {
  const plan = buildPostgresMovieSimilarPlan(database, { ...options, sourceIds: [sourceId] });
  if (!plan) return [];
  const result = await database.client.query<MovieSimilarRow>({ ...plan, signal });
  if (!options.userId) {
    if (result.rows[0]?.HasCandidates) throw new TypeError('Movie similar-items IsPlayed filtering requires a user.');
    return [];
  }
  const ids = result.rows.map(row => decodeNativeTextBytes(row.Id));
  const rows = ids.length ? await database.rows('BaseItems', { whereIn: { Id: ids } }) : [];
  const byId = new Map(rows.map(row => [idKey(row.Id), row]));
  return ids.map(id => byId.get(idKey(id))).filter(row => row !== undefined);
}

async function filterPostgresSimilarRows(database: PostgresDatabase, ids: IdList | undefined, {
  userId,
  visibility,
  nameAccessTypes = [],
  includeOwnedItems,
  includeAlternateVersions,
  signal,
}: ResolvedAccessOptions = {}) {
  const requested = uniqueIds(ids);
  if (!requested.length) return [];
  const page = await queryPostgresItemPage(database, { limit: requested.length }, {
    scope: { ids: requested },
    userId,
    visibility,
    nameAccessTypes,
    requireRelatedNameAccess: nameAccessTypes.length > 0,
    includeOwnedItems,
    includeAlternateVersions,
    signal,
  });
  const selected = new Map(page.rows.map(row => [idKey(row.Id), row]));
  return requested.map(id => selected.get(idKey(id))).filter(row => row !== undefined);
}

/**
 * Resolve a bounded remote-provider reference batch through
 * BaseItemProviders. Access policy is evaluated in PostgreSQL, while owned and
 * alternate rows are intentionally retained until SimilarItemsManager's final
 * access-filter boundary.
 */
export async function resolvePostgresRemoteSimilarRows(database: PostgresDatabase, {
  itemType,
  references = [],
  referencePositions,
  providerOrderIndex = 10,
  limit,
  after,
  userId,
  visibility,
  nameAccessTypes = [],
  signal,
}: RemoteSimilarOptions = {}) {
  if (!itemType) throw new TypeError('Similar-items type is required.');
  if (limit === undefined || !Number.isSafeInteger(limit) || limit < 0) {
    throw new TypeError('Remote similar-items page limit must be a non-negative integer.');
  }
  if (!Number.isSafeInteger(providerOrderIndex) || providerOrderIndex < 0) {
    throw new TypeError('Remote similar-items provider order must be a non-negative integer.');
  }
  if (after != null && (!after || !Number.isSafeInteger(after.ordinal) || after.ordinal < 1
    || typeof after.id !== 'string' || !after.id)) {
    throw new TypeError('Remote similar-items cursor must contain a positive ordinal and item id.');
  }
  const values = references.filter((reference): reference is RemoteReference => Boolean(reference)
    && typeof failureProperty(reference, 'ProviderName') === 'string' && typeof failureProperty(reference, 'ProviderId') === 'string');
  if (!values.length || limit === 0) return { rows: [], nextCursor: null };
  const positions: readonly number[] = referencePositions ?? values.map((_reference, index) => index);
  validatePositions(positions, values.length);
  const providerOrders = new Map<string, number>();
  const providerOrder = values.map(reference => {
    const key = ordinalIgnoreCaseKey(reference.ProviderName);
    const current = providerOrders.get(key);
    if (current !== undefined) return current;
    const order = providerOrders.size;
    providerOrders.set(key, order);
    return order;
  });
  const priorities = Array<number>(values.length);
  values.map((reference, index) => ({
    index,
    position: positions[index],
    score: calculateSimilarScore(reference.Score, providerOrderIndex, positions[index]),
  })).sort((left, right) => right.score - left.score || left.position - right.position || left.index - right.index)
    .forEach((entry, index) => { priorities[entry.index] = index + 1; });
  const result = await database.client.query<SimilarReferenceRow>({
    text: `WITH reference("ProviderName", "ProviderValue", "ProviderOrder", "Position", "Priority") AS (
      SELECT * FROM unnest($1::bytea[], $2::bytea[], $3::integer[], $4::integer[], $5::integer[])
    ), matched AS (
      SELECT item."Id", reference."Priority",
        row_number() OVER (PARTITION BY item."Id"
          ORDER BY reference."ProviderOrder", reference."Position", reference."Priority") AS "MatchRank"
      FROM reference
      JOIN ${table(database, 'BaseItemProviders')} provider
        ON ${ordinalKey(database, 'provider."ProviderId"')}
          = ${ordinalKey(database, 'reference."ProviderName"')}
        AND ${ordinalKey(database, 'provider."ProviderValue"')}
          = ${ordinalKey(database, 'reference."ProviderValue"')}
      JOIN ${table(database, 'BaseItems')} item ON ${nativeTextSql(database.schemaName).guidLower("item.\"Id\"")} = ${nativeTextSql(database.schemaName).guidLower("provider.\"ItemId\"")}
      WHERE substring(${nativeTextSql(database.schemaName).projection("item.\"Type\"")} from '[^.]+$') = $6
        AND ${nativeTextSql(database.schemaName).projection('item."Type"')} <> 'PLACEHOLDER'
    ), chosen AS (
      SELECT "Id", "Priority" FROM matched WHERE "MatchRank" = 1
    )
    SELECT "Id", "Priority" AS "Ordinal"
    FROM chosen
    WHERE $7::integer IS NULL OR ("Priority", "Id") > ($7::integer, $8::bytea)
    ORDER BY "Priority", "Id"
    LIMIT $9`,
    values: [values.map(reference => nativeTextBytes(reference.ProviderName)),
      values.map(reference => nativeTextBytes(reference.ProviderId)), providerOrder, positions, priorities, itemType,
      after?.ordinal ?? null, nativeTextBytes(after?.id ?? ''), limit],
    signal,
  });
  const ids = result.rows.map(row => decodeNativeTextBytes(row.Id));
  if (!ids.length) return { rows: [], nextCursor: null };
  const rows = await filterPostgresSimilarRows(database, ids, {
    userId,
    visibility,
    nameAccessTypes,
    includeOwnedItems: true,
    includeAlternateVersions: true,
    signal,
  });
  const last = result.rows[result.rows.length - 1];
  const ordinal = Number(last.Ordinal);
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) {
    throw new Error('PostgreSQL returned an invalid remote similar-items cursor.');
  }
  return {
    rows,
    // A full page might be the final page. Returning its cursor can cost one
    // empty bounded probe, while avoiding an extra look-ahead row that would
    // exceed the manager's current hydration allowance.
    nextCursor: result.rows.length === limit ? { ordinal, id: decodeNativeTextBytes(last.Id) } : null,
  };
}

/**
 * Apply SimilarItemsManager's final user access filter to only the already
 * selected identifiers. Input order is retained because provider scores have
 * already established the result order at this boundary.
 */
export async function filterPostgresSimilarAccessRows(database: PostgresDatabase, ids: IdList | undefined, {
  userId,
  visibility,
  nameAccessTypes = [],
  signal,
}: SimilarAccessOptions = {}) {
  return filterPostgresSimilarRows(database, ids, {
    userId,
    visibility,
    nameAccessTypes,
    includeOwnedItems: false,
    includeAlternateVersions: false,
    signal,
  });
}

/** Determine whether a MusicArtist has at least one bounded, visible relation. */
export async function hasPostgresVisibleArtistRelation(database: PostgresDatabase, artistId: unknown, {
  userId,
  visibility,
  signal,
}: SimilarAccessOptions = {}) {
  const page = await queryPostgresItemPage(database, {
    artistids: uniqueIds([artistId]),
    limit: 1,
  }, {
    userId,
    visibility,
    includeOwnedItems: true,
    includeAlternateVersions: true,
    signal,
  });
  return page.rows.length > 0;
}
