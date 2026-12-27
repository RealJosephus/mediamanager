import type { PostgresClient } from './postgres-contracts.js';
import type { ItemQuerySql } from './postgres-item-query-contracts.js';
import { nativeTextSql } from './native-text-sql.js';

interface PrefixDatabase {
  readonly client: Pick<PostgresClient, 'query'>;
  readonly schemaName: string;
}

export type NamePrefix = { Name: string };

// The caller supplies its authorized, filtered selection before paging. Collapse
// equal initials before invariant case conversion, even for large libraries.
export async function queryNamePrefixes(database: PrefixDatabase, selection: ItemQuerySql, signal?: AbortSignal) {
  const sql = nativeTextSql(database.schemaName);
  const upper = sql.projection(sql.invariantCharUpper(sql.fromProjection('initial')));
  const result = await database.client.query<{ prefix: string }>({
    text: `WITH selection AS (${selection.text}), initials AS (
        SELECT DISTINCT left(sort_name, 1) COLLATE "C" AS initial FROM selection WHERE sort_name <> ''
      ) SELECT DISTINCT ${upper} COLLATE "C" AS prefix FROM initials ORDER BY prefix`,
    values: selection.values, signal,
  });
  return result.rows.map(({ prefix }) => ({ Name: prefix }));
}

export async function queryItemNamePrefixes(database: PrefixDatabase, selection: ItemQuerySql, signal?: AbortSignal) {
  const sql = nativeTextSql(database.schemaName);
  return queryNamePrefixes(database, {
    text: `WITH visible AS (${selection.text})
      SELECT ${sql.projection('item."SortName"')} AS sort_name
      FROM visible JOIN "BaseItems" item ON item."Id" = visible."Id"`,
    values: selection.values,
  }, signal);
}
