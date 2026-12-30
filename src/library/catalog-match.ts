import { quoteIdentifier } from '../database/model.js';
import { nativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { postgresCatalogValue } from '../database/postgres-query-expressions.js';
import type { ItemQuerySql } from '../database/postgres-item-query-contracts.js';

export const catalogProviders = ['tmdb', 'imdb', 'tvdb', 'musicbrainz', 'anilist'] as const;
export type CatalogIdentifiers = readonly (readonly [typeof catalogProviders[number], string])[];

// Intersect the ordinary visible item query before grouping, counting and paging.
// One agreeing provider is sufficient only when no other shared ID contradicts it.
export function catalogMatchPlan(schema: string, ids: CatalogIdentifiers): ItemQuerySql {
  if (!ids.length) throw new TypeError('Expected at least one catalog identifier.');
  const table = quoteIdentifier(schema) + '."BaseItemProviders"';
  const sql = nativeTextSql(schema);
  const values: Buffer[] = [];
  // An ambiguous alias on any authoritative provider invalidates the whole
  // identity, even when the discovery card only supplied a different ID.
  const supplied = new Map(ids);
  const rows = catalogProviders.map(name => {
    const key = values.push(nativeTextBytes(name));
    const value = supplied.get(name)?.trim();
    const id = value ? values.push(nativeTextBytes(name === 'imdb' || name === 'musicbrainz' ? value.toLowerCase() : value)) : null;
    return `($${key}::bytea, ${id ? '$' + id : 'NULL'}::bytea)`;
  });
  const stored = postgresCatalogValue(schema, 'stored."ProviderId"', 'stored."ProviderValue"');
  return {
    text: `WITH wanted(provider, id) AS (VALUES ${rows.join(', ')})
      SELECT p."ItemId" AS "Id" FROM wanted JOIN ${table} p
        ON ${sql.invariantLower('p."ProviderId"')} = wanted.provider
          AND ${postgresCatalogValue(schema, 'p."ProviderId"', 'p."ProviderValue"')} = wanted.id
      WHERE wanted.id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM wanted other JOIN ${table} stored
            ON ${sql.invariantLower('stored."ProviderId"')} = other.provider
          WHERE ${sql.guidLower('stored."ItemId"')} = ${sql.guidLower('p."ItemId"')}
            AND ${stored} <> ''::bytea
          GROUP BY other.provider, other.id
          HAVING count(DISTINCT ${stored}) > 1 OR bool_or(${stored} <> other.id)
        )`,
    values,
  };
}
