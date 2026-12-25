import { randomUUID } from 'node:crypto';
import { withCleanup } from '../core/operation-failure.js';
import { quoteIdentifier } from '../database/model.js';
import { nativeTextBytes, decodeNativeTextBytes } from '../database/native-text.js';
import type { PostgresDatabase } from '../database/postgres.js';

export type PluginMemberIndex = {
  readonly kind: 'ordered';
  /** Omit the value to reserve a key without replacing a previous value. */
  put(position: number, value?: string): Promise<void>;
  values(): AsyncIterable<string | null>;
} | {
  readonly kind: 'unique';
  insert(name: string): Promise<boolean>;
  clear(): Promise<void>;
};

type IndexedValue = { number: number | bigint | string; path: Uint8Array | null };

/** A callback-scoped index, never a SQL identifier, expression or connection
 * supplied by a package. Keys retain native string ordering and equality. */
export async function withMemberIndex<T>(session: PostgresDatabase, kind: PluginMemberIndex['kind'],
  operation: (index: PluginMemberIndex) => T | PromiseLike<T>, check: () => void, retire: (error: unknown) => void): Promise<T> {
  if (kind !== 'ordered' && kind !== 'unique') throw new TypeError('Unknown member index type.');
  const table = quoteIdentifier('playlist_parse_' + randomUUID().replaceAll('-', ''));
  await session.client.query(kind === 'ordered'
    ? `CREATE TEMP TABLE ${table}(number bigint PRIMARY KEY,path bytea)`
    : `CREATE TEMP TABLE ${table}(name bytea PRIMARY KEY)`);
  let closed = false;
  function active() {
    check();
    if (closed) throw new Error('The member index is closed.');
  }
  const index: PluginMemberIndex = kind === 'ordered' ? {
    kind,
    async put(position, value) {
      active();
      if (!Number.isSafeInteger(position) || value !== undefined && typeof value !== 'string') {
        throw new TypeError('An integer position and an optional text value are required.');
      }
      await session.client.query(`INSERT INTO ${table}(number,path) VALUES ($1,$2) ON CONFLICT(number)
        DO UPDATE SET path=COALESCE(EXCLUDED.path,${table}.path)`, [position, value === undefined ? null : nativeTextBytes(value)]);
    },
    async *values() {
      let after: IndexedValue['number'] | null = null;
      for (;;) {
        active();
        const { rows }: { rows: IndexedValue[] } = await session.client.query<IndexedValue>(
          `SELECT number,path FROM ${table} WHERE $1::bigint IS NULL OR number>$1 ORDER BY number LIMIT 128`, [after]);
        if (!rows.length) return;
        for (const row of rows) {
          active();
          yield row.path == null ? null : decodeNativeTextBytes(row.path, 'runtime');
        }
        after = rows[rows.length - 1].number;
      }
    },
  } : {
    kind,
    async insert(name) {
      active();
      if (typeof name !== 'string') throw new TypeError('A text key is required.');
      const result = await session.client.query(`INSERT INTO ${table}(name) VALUES ($1) ON CONFLICT DO NOTHING`, [nativeTextBytes(name)]);
      return Boolean(result.rowCount);
    },
    async clear() { active(); await session.client.query(`DELETE FROM ${table}`); },
  };
  return withCleanup(() => { active(); return operation(Object.freeze(index)); }, [async () => {
    closed = true;
    try { await session.client.query(`DROP TABLE ${table}`); }
    catch (error) { retire(error); throw error; }
  }], 'The member index failed to close.');
}
