import { quoteIdentifier as q } from '../database/model.js';
import { decodeNativeTextBytes, nativeTextOrdinalIgnoreCaseKey } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import {
  postgresNativeJsonEnumFunctionName,
  postgresNativeJsonGuidKeyFunctionName,
  postgresOrdinalIgnoreCaseKeyFunctionName,
  postgresSafeNativeItemDataFunctionName,
} from '../database/postgres-runtime-schema.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { NativeItemRow } from '../database/postgres-item-query-contracts.js';
import type { PostgresStore } from '../database/query-contracts.js';
import { loadPostgresPageGraph, loadPostgresRowsByIds } from './postgres-library-query.js';
import { idKey } from './records.js';

interface CandidateRow {
  Id: unknown;
  __TotalRecordCount: unknown;
}

export interface ProviderItemsBatchSelection {
  types: readonly string[];
  virtual?: boolean;
  providerId?: string;
  afterId?: string;
  limit?: number;
}

export interface ProviderSeriesMaintenanceSelection {
  providerId: string;
  enabledLibraryKeys: readonly string[];
  afterId?: string;
  limit?: number;
}

export interface ProviderItemsBatch<State> {
  state: State;
  candidateIds: string[];
  total: number;
}

export interface ProviderQueryLibrary<State> {
  load(
    database: PostgresDatabase,
    user: null,
    options: { includeUserData: false; baseRows: readonly NativeItemRow[]; includeFolderLinks: false; includeLinkGraph: false },
  ): Promise<State>;
}

const defaultBatchSize = 32;
const postgresOrdinalKey = (db: PostgresDatabase, expression: string) =>
  `${q(db.schemaName)}.${q(postgresOrdinalIgnoreCaseKeyFunctionName)}(${expression})`;

export async function queryProviderItemsBatch<State>(
  store: Pick<PostgresStore<PostgresDatabase>, 'run'>,
  library: ProviderQueryLibrary<State>,
  { types, virtual, providerId, afterId = '', limit = defaultBatchSize }: ProviderItemsBatchSelection,
): Promise<ProviderItemsBatch<State>> {
  return store.run(async db => {
    const predicates = [`substring(${nativeTextSql(db.schemaName).projection('item."Type"')} from '[^.]+$') = ANY($1::text[])`];
    const values: unknown[] = [types];
    if (virtual !== undefined) predicates.push(`item."IsVirtualItem" IS ${virtual ? 'TRUE' : 'FALSE'}`);
    if (providerId) {
      const keyHex = nativeTextOrdinalIgnoreCaseKey(providerId).toString('hex');
      predicates.push(`EXISTS (
        SELECT 1 FROM ${q(db.schemaName)}."BaseItemProviders" provider
        WHERE ${nativeTextSql(db.schemaName).guidKey('provider."ItemId"')} = ${nativeTextSql(db.schemaName).guidKey('item."Id"')}
          AND ${postgresOrdinalKey(db, 'provider."ProviderId"')} = decode('${keyHex}', 'hex')
          AND provider."ProviderValue" <> ''
      )`);
    }
    values.push(idKey(afterId), limit);
    const result = await db.client.query<CandidateRow>({
      text: `SELECT item."Id", count(*) OVER () AS "__TotalRecordCount"
        FROM ${q(db.schemaName)}."BaseItems" item
        WHERE ${predicates.join(' AND ')}
          AND ${nativeTextSql(db.schemaName).guidKey('item."Id"')} > $${values.length - 1}
        ORDER BY ${nativeTextSql(db.schemaName).guidKey('item."Id"')} ASC
        LIMIT $${values.length}`,
      values,
    });
    const rows = await loadPostgresRowsByIds(db, result.rows.map(row => decodeNativeTextBytes(row.Id)));
    const graphRows = await loadPostgresPageGraph(db, rows, []);
    const total = result.rows.length ? Number(result.rows[0].__TotalRecordCount) : 0;
    if (!Number.isSafeInteger(total) || total < 0) throw new Error('PostgreSQL returned an invalid provider maintenance count.');
    return {
      state: await library.load(db, null, { includeUserData: false, baseRows: graphRows, includeFolderLinks: false, includeLinkGraph: false }),
      candidateIds: result.rows.map(row => decodeNativeTextBytes(row.Id)),
      total,
    };
  }, { readOnly: true, lockTimeoutMs: 250 });
}

export async function queryProviderSeriesMaintenanceBatch<State>(
  store: Pick<PostgresStore<PostgresDatabase>, 'run'>,
  library: ProviderQueryLibrary<State>,
  { providerId, enabledLibraryKeys, afterId = '', limit = defaultBatchSize }: ProviderSeriesMaintenanceSelection,
): Promise<ProviderItemsBatch<State>> {
  const keyHex = nativeTextOrdinalIgnoreCaseKey(providerId).toString('hex');
  return store.run(async db => {
    const sql = nativeTextSql(db.schemaName), baseItems = `${q(db.schemaName)}."BaseItems"`;
    const data = `${q(db.schemaName)}.${q(postgresSafeNativeItemDataFunctionName)}(collection."Type", collection."Data")`;
    const array = (property: 'PhysicalFolderIds' | 'PhysicalLocations' | 'PhysicalLocationsList') => `json_array_elements(CASE WHEN json_typeof(data -> '${property}') = 'array'
      THEN data -> '${property}' ELSE '[]'::json END)`;
    const enabledRoots = `enabled_collections AS MATERIALIZED (
      SELECT ${data} AS data FROM ${baseItems} collection
      WHERE substring(${sql.projection('collection."Type"')} from '[^.]+$') = 'CollectionFolder'
        AND ${sql.guidKey('collection."Id"')} = ANY($1::text[])
    ), enabled_roots AS (
      SELECT ${q(db.schemaName)}.${q(postgresNativeJsonGuidKeyFunctionName)}(entry.value) AS "Key"
      FROM enabled_collections CROSS JOIN LATERAL ${array('PhysicalFolderIds')} entry(value)
      UNION
      SELECT ${sql.guidKey('physical."Id"')} AS "Key"
      FROM enabled_collections CROSS JOIN LATERAL (
        SELECT value FROM ${array('PhysicalLocations')}
        UNION ALL SELECT value FROM ${array('PhysicalLocationsList')}
      ) location JOIN ${baseItems} physical
        ON ${sql.pathKey('physical."Path"')} = ${sql.pathKey(sql.fromProjection("location.value #>> '{}'"))}
      WHERE substring(${sql.projection('physical."Type"')} from '[^.]+$') = 'Folder'
    )`;
    const result = await db.client.query<CandidateRow>({
      text: `WITH ${enabledRoots} SELECT item."Id", count(*) OVER () AS "__TotalRecordCount"
        FROM ${q(db.schemaName)}."BaseItems" item
        WHERE substring(${sql.projection('item."Type"')} from '[^.]+$') = 'Series'
          AND EXISTS (
            SELECT 1 FROM ${q(db.schemaName)}."BaseItemProviders" provider
            WHERE ${sql.guidKey('provider."ItemId"')} = ${sql.guidKey('item."Id"')}
              AND ${postgresOrdinalKey(db, 'provider."ProviderId"')} = decode('${keyHex}', 'hex')
              AND provider."ProviderValue" <> ''
          )
          AND (${q(db.schemaName)}.${q(postgresNativeJsonEnumFunctionName)}(
            ${q(db.schemaName)}.${q(postgresSafeNativeItemDataFunctionName)}(
              item."Type", item."Data") -> 'Status', 'SeriesStatus') IS DISTINCT FROM 'Ended'
            OR NOT COALESCE(${sql.guidKey('item."TopParentId"')} IN (SELECT "Key" FROM enabled_roots), FALSE))
          AND ${sql.guidKey('item."Id"')} > $2
        ORDER BY ${sql.guidKey('item."Id"')} ASC
        LIMIT $3`,
      values: [enabledLibraryKeys, idKey(afterId), limit],
    });
    const rows = await loadPostgresRowsByIds(db, result.rows.map(row => decodeNativeTextBytes(row.Id)));
    const graphRows = await loadPostgresPageGraph(db, rows, []);
    const total = result.rows.length ? Number(result.rows[0].__TotalRecordCount) : 0;
    if (!Number.isSafeInteger(total) || total < 0) throw new Error('PostgreSQL returned an invalid provider series count.');
    return {
      state: await library.load(db, null, { includeUserData: false, baseRows: graphRows, includeFolderLinks: false, includeLinkGraph: false }),
      candidateIds: result.rows.map(row => decodeNativeTextBytes(row.Id)),
      total,
    };
  }, { readOnly: true, lockTimeoutMs: 250 });
}
