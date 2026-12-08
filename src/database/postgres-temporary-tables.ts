import { failureProperty } from '../core/operation-failure.js';
import type { PostgresClient } from './postgres-contracts.js';

interface TemporaryTableSession {
  client: Pick<PostgresClient, 'query'>;
  connectionReleaseError?: unknown;
  inTransaction?: boolean;
  discardConnection?(error: unknown): void;
}

export async function dropPostgresTemporaryTables(database: TemporaryTableSession, quotedNames: readonly string[]): Promise<void> {
  if (database.connectionReleaseError || !quotedNames.length) return;
  try {
    await database.client.query(`DROP TABLE IF EXISTS ${quotedNames.map(name => `pg_temp.${name}`).join(', ')}`);
  } catch (error) {
    // The failed transaction already owns rollback of its temporary objects.
    if (database.inTransaction && failureProperty(error, 'code') === '25P02') return;
    database.discardConnection?.(error);
    throw error;
  }
}
