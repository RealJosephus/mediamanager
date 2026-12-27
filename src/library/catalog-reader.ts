import { quoteIdentifier as q } from '../database/model.js';
import { decodeNativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { LibraryReader, PluginLibraryQuery } from '../plugins/library-observer.js';
import { wireGuid } from '../users/native.js';

const pageLimit = 128;

interface CatalogRow {
  id: string;
  parent: string | null;
  type: string;
  name: unknown;
  original: unknown;
  year: number | string | null;
}
interface ProviderRow { id: string; key: unknown; value: unknown }

function selection(query: PluginLibraryQuery) {
  if (!query || typeof query !== 'object' || Array.isArray(query)) throw new TypeError('Expected a library query.');
  const { ids, types, afterId, limit } = query;
  const size = limit ?? pageLimit;
  if (!Number.isSafeInteger(size) || size < 1 || size > pageLimit) throw new RangeError('Library page size must be 1 to 128.');
  if (types !== undefined && (!Array.isArray(types) || !types.length || types.length > pageLimit ||
    types.some(type => typeof type !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,127}$/u.test(type)))) {
    throw new TypeError('Expected a list of library item types.');
  }
  if (ids !== undefined && (!Array.isArray(ids) || !ids.length || ids.length > pageLimit || afterId !== undefined || limit !== undefined)) {
    throw new TypeError('Select 1 to 128 library item IDs without pagination.');
  }
  return { size, types: types && [...new Set(types)], after: afterId === undefined ? undefined : wireGuid(afterId),
    ids: ids && [...new Set(ids.map(wireGuid))] };
}

/** Project only public catalog metadata. Never hydrate the item graph, open
 * media, or expose storage identities, user state or a database cursor. */
export function catalogReader(store: Pick<PostgresStore<PostgresDatabase>, 'run'>): LibraryReader {
  return async (query, signal) => {
    signal.throwIfAborted();
    const { ids, types, after, size } = selection(query);
    return store.run(async db => {
      const sql = nativeTextSql(db.schemaName), schema = q(db.schemaName);
      const key = sql.guidKey('i."Id"');
      const type = `substring(${sql.projection('i."Type"')} from '[^.]+$')`;
      const predicates: string[] = [];
      const values: unknown[] = [];
      if (ids) predicates.push(`${key} = ANY($${values.push(ids)}::text[])`);
      if (after) predicates.push(`${key} > $${values.push(after)}`);
      if (types) predicates.push(`${type} = ANY($${values.push(types)}::text[])`);
      const result = await db.client.query<CatalogRow>({
        text: `SELECT ${key} AS id, ${sql.guidKey('i."ParentId"')} AS parent, ${type} AS type,
          i."Name" AS name, i."OriginalTitle" AS original, i."ProductionYear" AS year
          FROM ${schema}."BaseItems" i
          ${predicates.length ? 'WHERE ' + predicates.join(' AND ') : ''}
          ORDER BY ${key} LIMIT $${values.push(size + 1)}`,
        values,
      });
      signal.throwIfAborted();
      const page = result.rows.slice(0, size);
      const providers = new Map<string, Record<string, string>>();
      if (page.length) {
        const owner = sql.guidKey('p."ItemId"');
        const records = await db.client.query<ProviderRow>({
          text: `SELECT ${owner} AS id, p."ProviderId" AS key, p."ProviderValue" AS value
            FROM ${schema}."BaseItemProviders" p
            WHERE ${owner} = ANY($1::text[]) ORDER BY ${owner}, p."ProviderId"`,
          values: [page.map(row => row.id)],
        });
        for (const row of records.rows) {
          if (row.key == null || row.value == null) continue;
          const values: Record<string, string> = providers.get(row.id) ?? Object.create(null);
          values[decodeNativeTextBytes(row.key)] = decodeNativeTextBytes(row.value);
          providers.set(row.id, values);
        }
      }
      signal.throwIfAborted();
      const items = page.map(row => Object.freeze({
        id: row.id, parentId: row.parent && !/^0+$/u.test(row.parent) ? row.parent : null,
        type: row.type, name: row.name == null ? null : decodeNativeTextBytes(row.name),
        originalTitle: row.original == null ? null : decodeNativeTextBytes(row.original),
        productionYear: row.year == null ? null : Number(row.year),
        providerIds: Object.freeze({ ...providers.get(row.id) }),
      }));
      return Object.freeze({ items: Object.freeze(items), nextAfterId: result.rows.length > size ? page.at(-1)!.id : null });
    }, { signal, readOnly: true, isolation: 'repeatable-read' });
  };
}
