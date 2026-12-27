import { randomUUID } from 'node:crypto';
import { quoteIdentifier } from '../database/model.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { nativeTextBytes, decodeNativeTextBytes } from '../database/native-text.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresClient, PostgresRow } from '../database/postgres-contracts.js';
import type { ItemPageOptions, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import { failureProperty } from '../core/operation-failure.js';
import { removeDiacritics } from '../sessions/user-data.js';
import { clrTrim } from '../metadata/whitespace.js';
import { cleanValue, EMPTY_ID, idKey, nonemptyId } from './records.js';
import type { ExternalCandidates } from './external-search.js';

type SearchDatabase = Pick<PostgresDatabase, 'client' | 'dialect' | 'schemaName'>;
type CollationDatabase = Pick<PostgresDatabase, 'client' | 'dialect' | 'connectionSession' | 'connectionActive'
  | 'inTransaction' | 'discardConnection'>;
type Culture = string | readonly string[] | null | undefined;
type CatalogCollation = { Schema: string; Name: string; Locale: string; Rules: string | null;
  Encoding: number; Version: string | null; Owner: string; ActualVersion: string };
type SearchScope = Pick<ItemPageOptions, 'userId' | 'visibility' | 'playlistSharing' | 'nameAccessTypes' | 'signal' | 'excludedSearchRoots' | 'liveTvSelection'>
  & { parentId?: string | null; limit?: number; externalScores?: ExternalCandidates };
export interface SearchCollationScope {
  readonly schema: string;
  readonly name: string;
  release(primaryError?: unknown): Promise<void>;
}
function table(database: Pick<SearchDatabase, 'schemaName'>, name: string) {
  const quote = (value: string) => `"${String(value).replaceAll('"', '""')}"`;
  return `${quote(database.schemaName)}.${quote(name)}`;
}

export async function findPostgresCultureCollation(database: { client: Pick<PostgresClient, 'query'> }, culture: Culture,
  { signal }: { signal?: AbortSignal } = {}) {
  let canonical: string;
  try { [canonical] = Intl.getCanonicalLocales(culture || 'en-US'); }
  catch { [canonical] = Intl.getCanonicalLocales('en-US'); }
  const language = canonical.split('-')[0];
  const candidates = [...new Set([
    `${canonical}-x-icu`,
    `${language}-x-icu`,
    'und-x-icu',
  ].map(name => name.toLowerCase()))];
  const result = await database.client.query<CatalogCollation>({
    text: `SELECT n.nspname AS "Schema", c.collname AS "Name", c.colllocale AS "Locale", c.collicurules AS "Rules",
      c.collencoding AS "Encoding", c.collversion AS "Version", current_user AS "Owner",
      pg_catalog.pg_collation_actual_version(c.oid) AS "ActualVersion"
      FROM pg_catalog.pg_collation c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.collnamespace
      WHERE n.nspname = 'pg_catalog' AND c.collprovider = 'i' AND lower(c.collname) = ANY($1::text[])
      ORDER BY array_position($1::text[], lower(c.collname)), c.oid
      LIMIT 1`,
    values: [candidates],
    signal,
  });
  const row = result.rows[0];
  if (row?.Schema !== 'pg_catalog' || !row?.Name || !row?.Locale || row.Encoding !== -1
    || typeof row.Owner !== 'string' || typeof row.ActualVersion !== 'string') {
    throw new Error(`PostgreSQL has no verified ICU collation for '${canonical}'.`);
  }
  return row;
}

export async function resolvePostgresSearchCollation(database: CollationDatabase, culture: Culture,
  { signal, numeric = false }: { signal?: AbortSignal; numeric?: boolean } = {}): Promise<SearchCollationScope> {
  if (database?.dialect !== 'postgres' || database.connectionSession !== true || database.connectionActive !== true) {
    throw new TypeError('PostgreSQL search collations require an active owned operation session.');
  }
  const row = await findPostgresCultureCollation(database, culture, { signal });
  // CLR culture comparison leaves culturally equal strings tied. PostgreSQL's
  // deterministic ICU collations add a binary tie-breaker, which would change
  // stable paging for native ignorable characters such as the BOM.
  // Every invocation owns a distinct temporary object. Nested searches on the
  // same physical session cannot dispose another invocation's collation.
  const name = 'mm_search_' + randomUUID().replaceAll('-', '');
  const quote = (value: string) => "'" + String(value).replaceAll("'", "''") + "'";
  const schema = 'pg_temp', createdInTransaction = database.inTransaction === true;
  const locale = numeric ? new Intl.Locale(row.Locale, { numeric: true }).toString() : row.Locale;
  const ddl = 'CREATE COLLATION ' + quoteIdentifier(schema) + '.' + quoteIdentifier(name)
    + ' (provider = icu, locale = ' + quote(locale) + ', deterministic = false'
    + (row.Rules ? ', rules = ' + quote(row.Rules) : '') + ')';
  let creationAttempted = false, releasing: Promise<void> | undefined;
  const scope: SearchCollationScope = Object.freeze({ schema, name, release: (primaryError?: unknown) => releasing ??= (async () => {
    if (!creationAttempted) return;
    if (database.connectionActive !== true) throw new TypeError('A search collation must be released before its owned operation session ends.');
    try {
      await database.client.query(`DROP COLLATION IF EXISTS ${quoteIdentifier(schema)}.${quoteIdentifier(name)}`);
    } catch (error) {
      // The transaction owner must roll back an aborted transaction. This
      // collation was created by that same transaction and rolls back with it.
      if (primaryError && createdInTransaction && database.inTransaction && failureProperty(error, 'code') === '25P02') return;
      // A failed autocommit cleanup cannot leave the object on a pooled backend.
      database.discardConnection(error);
      throw error;
    }
  })() });
  try {
    creationAttempted = true;
    await database.client.query({ text: ddl, signal });
    const actual = (await database.client.query<PostgresRow>({ text: `SELECT c.collprovider AS "Provider",
      c.collisdeterministic AS "Deterministic", c.collencoding AS "Encoding",
      c.collcollate AS "Collate", c.collctype AS "Ctype", c.colllocale AS "Locale",
      c.collicurules AS "Rules", c.collversion AS "Version",
      pg_catalog.pg_get_userbyid(c.collowner) AS "Owner",
      pg_catalog.pg_collation_actual_version(c.oid) AS "ActualVersion"
      FROM pg_catalog.pg_collation c WHERE c.collnamespace = pg_catalog.pg_my_temp_schema()
        AND c.collname = $1`, values: [name], signal })).rows[0];
    const expected = { Provider: 'i', Deterministic: false, Encoding: -1, Collate: null, Ctype: null,
      Locale: locale, Rules: row.Rules || null, Version: row.ActualVersion, Owner: row.Owner,
      ActualVersion: row.ActualVersion };
    if (!actual || Object.entries(expected).some(([key, value]) => actual[key] !== value)) {
      throw Object.assign(new Error('PostgreSQL temporary search collation differs from its controlled definition.'),
        { collationDefinition: { actual, expected } });
    }
    return scope;
  } catch (error) {
    await releasePostgresSearchCollation(scope, error);
    throw error;
  }
}

export async function releasePostgresSearchCollation(scope: SearchCollationScope | null | undefined,
  primaryError?: unknown, cleanupErrors: readonly unknown[] = []) {
  const errors = [...cleanupErrors];
  try { await scope?.release(primaryError); } catch (error) { errors.push(error); }
  if (!errors.length) return;
  if (primaryError) {
    const message = failureProperty(primaryError, 'message');
    throw new AggregateError([primaryError, ...errors], message === undefined ? undefined : String(message), { cause: primaryError });
  }
  if (errors.length === 1) throw errors[0];
  throw new AggregateError(errors, 'PostgreSQL search collation cleanup failed.');
}

// ItemsController passes Limit * 3 using Int32 arithmetic. Hint requests
// supply their own limit directly to the shared candidate planner.
export function itemSearchLimit(query: PostgresItemQuery) {
  return query.limit == null ? 100 : Math.imul(query.limit, 3);
}

/** Combine bounded search results with explicit IDs before the item query. */
export async function queryPostgresSearch(database: SearchDatabase, query: PostgresItemQuery, scope: SearchScope = {}) {
  const { signal } = scope;
  signal?.throwIfAborted();
  const plan = buildPostgresSearchProviderPlan(database, query, { ...scope, limit: itemSearchLimit(query) });
  if (!plan) return new Map<string, number>();
  const result = await database.client.query<{ Id: Buffer; Score: number }>({ ...plan, signal });
  return new Map(result.rows.map(row => [idKey(decodeNativeTextBytes(row.Id)), Number(row.Score)]));
}

export function buildPostgresSearchProviderPlan(database: Pick<SearchDatabase, 'dialect' | 'schemaName'>,
  query: PostgresItemQuery, scope: SearchScope) {
  const fallback = builtInPlan(database, query, scope);
  const { externalScores: scores, userId, parentId, visibility, excludedSearchRoots, playlistSharing, nameAccessTypes } = scope;
  if (!scores?.length || (scope.limit ?? 100) <= 0) return fallback;
  // Keep the ID restriction on the SQL scope. Treating provider IDs as
  // explicitly requested items would bypass the user's library roots.
  const sql = nativeTextSql(database.schemaName);
  const items = table(database, 'BaseItems');
  const access = buildPostgresItemPageQuery(database, {
    ismissing: false, includeitemtypes: query.includeitemtypes, excludeitemtypes: query.excludeitemtypes, mediatypes: query.mediatypes,
  }, {
    scope: nonemptyId(parentId) ? { parentOrAncestorId: parentId } : {},
    itemIdsPlan: { text: `SELECT source."Id" FROM ranked
      JOIN ${items} source ON ${sql.guidKey('source."Id"')} = ranked."Id"`, values: [] },
    userId, visibility, liveTvSelection: scope.liveTvSelection, excludedSearchRoots, nameAccessTypes, playlistSharing, includeOwnedItems: userId == null,
    includeAlternateVersions: true, groupByPresentationKey: false, resumableMode: 'repository', omitTotal: true,
  });
  const values = [...access.values, scores.map(row => row.id), scores.map(row => row.score), scope.limit ?? 100];
  // Filter the bounded union before choosing the source. Hidden or missing
  // references cannot suppress ordinary search. Keep an alternate when its
  // primary was not one of the visible candidates.
  const external = `WITH ranked AS MATERIALIZED (
      SELECT hit."Id", max(hit."Score") AS "Score"
      FROM unnest($${values.length - 2}::text[], $${values.length - 1}::real[]) WITH ORDINALITY AS hit("Id", "Score", "Ordinal")
      GROUP BY hit."Id" ORDER BY max(hit."Score") DESC, min(hit."Ordinal")
      LIMIT $${values.length}
    ), allowed AS MATERIALIZED (${access.text})
    SELECT item."Id", ranked."Score"
    FROM allowed
    JOIN ${items} item ON item."Id" = allowed."Id"
    JOIN ranked ON ranked."Id" = ${sql.guidKey('item."Id"')}
    WHERE item."PrimaryVersionId" IS NULL OR NOT EXISTS (
      SELECT 1 FROM allowed main WHERE ${sql.guidKey('main."Id"')} = ${sql.guidKey('item."PrimaryVersionId"')}
    )`;
  if (!fallback) return { text: external, values };
  const internal = fallback.text.replace(/\$(\d+)/gu, (_, index) => '$' + (Number(index) + values.length));
  return {
    text: `WITH external_matches AS MATERIALIZED (${external})
      SELECT "Id", "Score" FROM external_matches
      UNION ALL SELECT "Id", "Score" FROM (${internal}) local_matches
      WHERE NOT EXISTS (SELECT 1 FROM external_matches)`,
    values: [...values, ...fallback.values],
  };
}

function builtInPlan(database: Pick<SearchDatabase, 'dialect' | 'schemaName'>, query: PostgresItemQuery, {
  userId, parentId, visibility, liveTvSelection, excludedSearchRoots, playlistSharing = null, nameAccessTypes = [], limit = 100,
}: SearchScope = {}) {
  if (database?.dialect !== 'postgres') {
    throw new TypeError('PostgreSQL search-provider queries require a PostgreSQL database.');
  }
  const raw = removeDiacritics(clrTrim(query.searchterm ?? ''));
  const clean = cleanValue(raw);
  if (!raw || !clean || limit <= 0) return null;

  const providerQuery = {
    searchterm: raw,
    ismissing: false,
    excludeitemids: [EMPTY_ID],
    ...(query.includeitemtypes?.length ? { includeitemtypes: query.includeitemtypes }
      : query.excludeitemtypes?.length ? { excludeitemtypes: query.excludeitemtypes } : {}),
    ...(query.mediatypes?.length ? { mediatypes: query.mediatypes } : {}),
  };
  const candidatePlan = buildPostgresItemPageQuery(database, providerQuery, {
    scope: nonemptyId(parentId) ? { parentOrAncestorId: parentId } : {},
    liveTvSelection,
    excludedSearchRoots,
    userId,
    includeOwnedItems: userId == null,
    // A user suppresses an alternate whenever its primary is in the same
    // library. A userless search instead suppresses it only if that primary
    // was itself matched; the outer query below implements the latter rule.
    includeAlternateVersions: userId == null,
    groupByPresentationKey: false,
    omitTotal: true,
    nameAccessTypes,
    resumableMode: 'repository',
    playlistSharing,
    visibility,
  });

  const values = [...candidatePlan.values, nativeTextBytes(clean), nativeTextBytes(`${clean}%`), nativeTextBytes(`%${clean} %`), limit];
  const cleanParameter = `$${candidatePlan.values.length + 1}`;
  const prefixParameter = `$${candidatePlan.values.length + 2}`;
  const containsParameter = `$${candidatePlan.values.length + 3}`;
  const limitParameter = `$${candidatePlan.values.length + 4}`;
  const items = table(database, 'BaseItems');
  const text = `WITH provider_candidates AS MATERIALIZED (
  ${candidatePlan.text.replaceAll('\n', '\n  ')}
), scored AS (
  SELECT candidate."Id",
    CASE
      WHEN item."CleanName" = ${cleanParameter} THEN 100
      WHEN ${nativeTextSql(database.schemaName).sqliteLike('item."CleanName"', prefixParameter)} THEN 80
      WHEN ${nativeTextSql(database.schemaName).sqliteLike('item."CleanName"', containsParameter)} THEN 75
      ELSE 50
    END AS "Score"
  FROM provider_candidates candidate
  JOIN ${items} item ON ${nativeTextSql(database.schemaName).guidLower("item.\"Id\"")} = ${nativeTextSql(database.schemaName).guidLower("candidate.\"Id\"")}
  WHERE candidate."Id" IS NOT NULL
    AND (item."PrimaryVersionId" IS NULL OR NOT EXISTS (
      SELECT 1 FROM provider_candidates primary_match
      WHERE replace(${nativeTextSql(database.schemaName).guidLower("primary_match.\"Id\"")}, '-', '') = replace(${nativeTextSql(database.schemaName).guidLower("item.\"PrimaryVersionId\"")}, '-', '')
    ))
)
SELECT "Id", "Score"
FROM scored
ORDER BY "Score" DESC, ${nativeTextSql(database.schemaName).guidLower("\"Id\"")} ASC
LIMIT ${limitParameter}`;
  return { text, values };
}
