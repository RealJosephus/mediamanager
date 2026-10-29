import type { Pool, PoolClient } from 'pg';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { PathLike } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { appendFile, writeFile } from 'node:fs/promises';
import { filterEvidenceJson } from '../../tools/compat/filter-reference-output.ts';

export async function createObservationJournal(filename: PathLike | FileHandle, { secrets = new Set(), scope }: { secrets: Set<string>; scope: string }) {
  await writeFile(filename, JSON.stringify({ scope, diagnosticOnly: true }) + '\n', { flag: 'wx' });
  let writes = Promise.resolve();
  return {
    record(value: unknown) {
      const line = JSON.stringify(JSON.parse(filterEvidenceJson({ at: new Date().toISOString(), ...(value as object) }, secrets))) + '\n';
      writes = writes.then(() => appendFile(filename, line));
      writes.catch(() => {});
    },
    close: () => writes,
  };
}

/** Observe public physical queries without replacing their SQL or arguments. */
export function observePostgresQueries(database: PostgresDatabase, journal: Awaited<ReturnType<typeof createObservationJournal>>,
  context: () => object = () => ({})) {
  const clients = new Map<PoolClient, { original: PoolClient['query']; query: PoolClient['query'] }>(), statements = new Set<string>();
  let ordinal = 0;
  const acquire = (client: PoolClient) => {
    if (clients.has(client)) return;
    const original = client.query;
    function query(this: PoolClient, ...args: unknown[]) {
      const sql = typeof args[0] === 'string' ? args[0] : failureProperty(args[0], 'text');
      const statement = typeof sql === 'string' ? createHash('sha256').update(sql).digest('hex') : null;
      if (statement && !statements.has(statement)) { statements.add(statement); journal.record({ kind: 'sql-statement', statement, sql }); }
      const observation = { kind: 'sql-query', ordinal: ++ordinal, statement, ...context() }, started = performance.now();
      journal.record({ ...observation, phase: 'started' });
      const finish = (result: { rowCount?: number | null; rows?: readonly unknown[] } | null, error?: unknown) => journal.record({ ...observation, phase: 'settled', durationMs: performance.now() - started,
        rowCount: result?.rowCount, rows: result?.rows?.length,
        error: error && { name: failureProperty(error, 'name'), code: failureProperty(error, 'code'), message: failureProperty(error, 'message') } });
      let pending: unknown;
      try { pending = Reflect.apply(original, this, args); }
      catch (error) { finish(null, error); throw error; }
      if (pending == null || (typeof pending !== 'object' && typeof pending !== 'function') || !('then' in pending) || typeof pending.then !== 'function') { journal.record({ ...observation, phase: 'completion-not-observed' }); return pending; }
      return pending.then((result: { rowCount?: number | null; rows?: readonly unknown[] }) => { finish(result); return result; }, (error: unknown) => { finish(null, error); throw error; });
    }
    const wrapped = query as PoolClient['query'];
    clients.set(client, { original, query: wrapped }); client.query = wrapped;
  };
  const pool = database.pool;
  if (!pool || !('off' in pool) || typeof pool.off !== 'function') throw new TypeError('Observing PostgreSQL requires pool acquire subscriptions.');
  pool.on('acquire', acquire);
  return () => {
    (pool.off as Pool['off']).call(pool as Pool, 'acquire', acquire);
    for (const [client, { original, query }] of clients) if (client.query === query) client.query = original;
    clients.clear();
  };
}
