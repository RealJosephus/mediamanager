import type { TestContext } from 'node:test';
import type { PostgresRow } from '../../src/database/postgres-contracts.js';
import { randomUUID } from 'node:crypto';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { quoteIdentifier as q, tableDefinition } from '../../src/database/model.js';

export const postgresTestConnectionString = process.env.MEDIAMANAGER_TEST_POSTGRES;

export function postgresTestRow(table: string, values: PostgresRow): PostgresRow {
  const defaults = Object.fromEntries(tableDefinition(table).columns.filter(column => !column.generated).map(column =>
    [column.name, column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? ''
      : ['long', 'uint'].includes(column.clrType) ? 0n : 0]));
  return { ...defaults, ...Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) };
}

export function recordedPostgresValues(
  columns: ReturnType<typeof tableDefinition>['columns'], row: object,
): PostgresRow {
  return Object.fromEntries(columns.map(column => {
    const value: unknown = Reflect.get(row, column.name);
    if (column.clrType.replace('?', '') !== 'long' || value == null) return [column.name, value];
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'boolean') {
      throw new TypeError('Expected a recorded PostgreSQL integer for ' + column.name);
    }
    return [column.name, BigInt(value)];
  }));
}

function schemaName(prefix: string) {
  const safePrefix = String(prefix).replace(/[^A-Za-z0-9_]/gu, '_').replace(/^[^A-Za-z_]/u, '_').slice(0, 15);
  return `${safePrefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
}

export async function dropPostgresTestDatabase(database?: PostgresDatabase | null) {
  if (!database) return;
  let cleanup = database;
  if (database.closed) {
    cleanup = await PostgresDatabase.open({
      connectionString: postgresTestConnectionString,
      schema: database.schemaName,
    });
  }
  try {
    await cleanup.client.query(`DROP SCHEMA IF EXISTS ${q(cleanup.schemaName)}, ${q(cleanup.controlSchema)} CASCADE`);
  } finally {
    await cleanup.close();
  }
}

export async function createPostgresTestDatabase(t: Pick<TestContext, 'after'> | null | undefined, prefix: string,
  options: Partial<Parameters<typeof PostgresDatabase.open>[0]> = {}) {
  if (!postgresTestConnectionString) throw new Error('MEDIAMANAGER_TEST_POSTGRES is required.');
  const database = await PostgresDatabase.open({
    connectionString: postgresTestConnectionString,
    schema: schemaName(prefix),
    create: true,
    ...options,
  });
  t?.after(() => dropPostgresTestDatabase(database));
  return database;
}
