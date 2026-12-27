import { quoteIdentifier } from '../database/model.js';
import { nativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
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
  const rows = ids.map(([name, value]) => {
    const key = values.push(nativeTextBytes(name));
    const id = values.push(nativeTextBytes(value));
    return `(${sql.ordinalIgnoreCaseKey('$' + key + '::bytea')}, $${id}::bytea, ${name === 'imdb' || name === 'musicbrainz' ? 'TRUE' : 'FALSE'})`;
  });
  const key = sql.ordinalIgnoreCaseKey('p."ProviderId"');
  const folded = sql.ordinalIgnoreCaseKey('p."ProviderValue"');
  const expected = sql.ordinalIgnoreCaseKey('wanted.id');
  return {
    text: `WITH wanted(provider, id, folded) AS (VALUES ${rows.join(', ')})
      SELECT p."ItemId" AS "Id" FROM wanted JOIN ${table} p
        ON ${key} = wanted.provider AND ${folded} = ${expected}
      WHERE (wanted.folded OR p."ProviderValue" = wanted.id)
        AND NOT EXISTS (
          SELECT 1 FROM wanted other JOIN ${table} stored
            ON ${sql.ordinalIgnoreCaseKey('stored."ProviderId"')} = other.provider
          WHERE ${sql.guidLower('stored."ItemId"')} = ${sql.guidLower('p."ItemId"')}
            AND stored."ProviderValue" <> ''::bytea
            AND CASE WHEN other.folded
              THEN ${sql.ordinalIgnoreCaseKey('stored."ProviderValue"')} <> ${sql.ordinalIgnoreCaseKey('other.id')}
              ELSE stored."ProviderValue" <> other.id END
        )`,
    values,
  };
}
