import { DatabaseSync, StatementSync, type SQLInputValue } from 'node:sqlite';
import { failureProperty } from '../../../../src/core/operation-failure.js';
import { SqliteDatabase } from '../../../../src/database/sqlite.js';
import { PostgresDatabase } from '../../../../src/database/postgres.js';
import { tableDefinition, quoteIdentifier as q } from '../../../../src/database/model.js';
import { errorObservation } from '../../../helpers/error-observation.ts';

const statementSubject = (text: string) => {
  if (typeof text !== 'string') return 'unknown';
  const command = /^\s*(\w+)/u.exec(text)?.[1]?.toUpperCase() ?? 'unknown';
  if (command === 'CREATE') {
    const index = /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+("[^"]+"|\w+)/iu.exec(text);
    return index ? 'INDEX ' + index[1] : command;
  }
  if (['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(command)) {
    const relation = /\b(?:FROM|INTO|UPDATE)\s+(?:"[^"]+"\.)?"([^"]+)"/iu.exec(text);
    return command + (relation ? ' ' + relation[1] : '');
  }
  return command;
};

interface Metric {
  phase: string;
  dialect: string;
  operation: string;
  subject: string;
  calls: number;
  failures: number;
  elapsedMilliseconds: number;
  maximumMilliseconds: number;
  returnedRows: number;
  affectedRows: number;
  inputRows: number;
  maximumInputRows: number;
  inputCells: number;
}

interface PageStatement<Value> {
  phase: string;
  table: string;
  cursorPage: boolean;
  text: string;
  values: Value[];
}

function capturePage<Value>(pages: Map<string, PageStatement<Value>>, phase: string,
  dialect: 'postgres' | 'sqlite', text: string, values: readonly Value[]) {
  const match = /\bFROM "(AncestorIds|UserData)"(?: WHERE [\s\S]*?)? ORDER BY ([\s\S]+?) LIMIT /u.exec(text);
  if (!match) return;
  const [, table, ordering] = match;
  const columnPrefix = dialect === 'sqlite' ? q(table) + '.' : '';
  const expected = tableDefinition(table).primaryKey.map(key => columnPrefix + q(key) + ' ASC').join(', ');
  if (ordering !== expected) return;
  const cursorPage = text.includes(dialect === 'sqlite' ? ' WHERE (' : ' WHERE ROW(');
  const key = table + ':' + cursorPage;
  if (!pages.has(key)) pages.set(key, { phase, table, cursorPage, text, values: [...values] });
}

const sqliteValue = (value: unknown): value is SQLInputValue => value === null || typeof value === 'string'
  || typeof value === 'number' || typeof value === 'bigint' || ArrayBuffer.isView(value);

/** Collect timings and row counts while forwarding the real driver calls and return values. */
export function observeDatabaseMetrics() {
  const records: Metric[] = [], groups = new Map<string, Metric>(), restore: Array<() => void> = [];
  const postgresPages = new Map<string, PageStatement<unknown>>();
  const sqlitePages = new Map<string, PageStatement<SQLInputValue>>();
  const statements = new WeakMap<StatementSync, { text: string; subject: string }>();
  let phase = 'between-stages';

  function group(dialect: string, operation: string, subject: string) {
    const key = [phase, dialect, operation, subject].join('\0');
    let entry = groups.get(key);
    if (!entry) {
      entry = { phase, dialect, operation, subject, calls: 0, failures: 0, elapsedMilliseconds: 0,
        maximumMilliseconds: 0, returnedRows: 0, affectedRows: 0, inputRows: 0, maximumInputRows: 0, inputCells: 0 };
      groups.set(key, entry);
      records.push(entry);
    }
    return entry;
  }

  function observe<Result>(entry: Metric, invoke: () => Result) {
    const started = performance.now();
    entry.calls++;
    const finish = (value: unknown, failed: boolean) => {
      const elapsed = performance.now() - started;
      entry.elapsedMilliseconds += elapsed;
      entry.maximumMilliseconds = Math.max(entry.maximumMilliseconds, elapsed);
      if (failed) { entry.failures++; return; }
      const rows = Array.isArray(value) ? value : failureProperty(value, 'rows');
      if (Array.isArray(rows)) entry.returnedRows += rows.length;
      const changes = typeof value === 'bigint' ? value : failureProperty(value, 'changes');
      const count = failureProperty(value, 'rowCount');
      if (typeof changes === 'bigint') entry.affectedRows += Number(changes);
      else if (typeof count === 'number' && Number.isSafeInteger(count)) entry.affectedRows += count;
    };
    try {
      const value = invoke();
      if (value instanceof Promise) void value.then(result => finish(result, false), () => finish(undefined, true));
      else finish(value, false);
      return value;
    } catch (error) {
      finish(undefined, true);
      throw error;
    }
  }

  function wrap<Owner, Key extends keyof Owner>(owner: Owner, key: Key, decorate: (original: Owner[Key]) => Owner[Key]) {
    const original = owner[key];
    owner[key] = decorate(original);
    restore.push(() => { owner[key] = original; });
  }

  for (const owner of [SqliteDatabase.prototype, PostgresDatabase.prototype]) {
    for (const method of ['rows', 'insertBatch', 'relationRowsInInsertionOrder'] as const) {
      wrap(owner, method, original => new Proxy(original, {
        apply(target, receiver: SqliteDatabase | PostgresDatabase, args: [string, ...unknown[]]) {
          const invoke = () => Reflect.apply(target, receiver, args);
          // The root delegates this batch to a session that is measured separately.
          if (method === 'insertBatch' && receiver instanceof PostgresDatabase && !receiver.connectionSession) return invoke();
          const entry = group(receiver.dialect, method, args[0]);
          const values = args[1];
          if (method === 'insertBatch' && Array.isArray(values)) {
            entry.inputRows += values.length;
            entry.maximumInputRows = Math.max(entry.maximumInputRows, values.length);
            if (values[0]) entry.inputCells += values.length * Object.keys(values[0]).length;
          }
          return observe(entry, invoke);
        },
      }));
    }
  }

  wrap(PostgresDatabase.prototype, 'dispatchOperationQuery', original => new Proxy(original, {
    apply(target, receiver: PostgresDatabase, args: Parameters<typeof original>) {
      const [, , statement, parameters] = args;
      const text = typeof statement === 'string' ? statement : statement.text;
      if (phase === 'snapshot-pg-imported') {
        const values = (typeof statement === 'string' ? parameters : statement.values) ?? [];
        capturePage(postgresPages, phase, 'postgres', text, values.map(value => Buffer.isBuffer(value) ? Buffer.from(value) : value));
      }
      return observe(group('postgres', 'driver.query', statementSubject(text)), () => Reflect.apply(target, receiver, args));
    },
  }));

  wrap(DatabaseSync.prototype, 'prepare', original => function (this: DatabaseSync, text) {
    const subject = statementSubject(text);
    const statement = observe(group('sqlite', 'driver.prepare', subject), () => original.call(this, text));
    statements.set(statement, { text, subject });
    return statement;
  });
  for (const method of ['all', 'get', 'run'] as const) {
    wrap(StatementSync.prototype, method, original => new Proxy(original, {
      apply(target, receiver: StatementSync, args: unknown[]) {
        const statement = statements.get(receiver);
        if (method === 'all' && phase === 'snapshot-native-seeded' && statement && args.every(sqliteValue)) {
          capturePage(sqlitePages, phase, 'sqlite', statement.text,
            args.map(value => value instanceof Uint8Array ? Buffer.from(value) : value));
        }
        return observe(group('sqlite', 'driver.' + method, statement?.subject ?? 'unclassified'),
          () => Reflect.apply(target, receiver, args));
      },
    }));
  }
  return {
    records,
    primaryKeyPageStatements: () => [...postgresPages.values()],
    explainSqlitePrimaryKeyPages(database: SqliteDatabase, { signal }: { signal?: AbortSignal } = {}) {
      return [...sqlitePages.values()].map(statement => {
        signal?.throwIfAborted();
        const observation = { ...statement, diagnosticOnly: true };
        try {
          const query = database.database.prepare('EXPLAIN QUERY PLAN ' + statement.text);
          query.setReadBigInts(true);
          return { ...observation, current: query.all(...statement.values) };
        } catch (error) { return { ...observation, currentError: errorObservation(error) }; }
      });
    },
    setPhase(value: string) { phase = value; },
    restore() { for (const operation of restore.toReversed()) operation(); },
  };
}
