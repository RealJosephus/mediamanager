import type { SqliteDatabase } from '../../src/database/sqlite.js';
import type { SQLOutputValue } from 'node:sqlite';
import { nativeModel } from '../../src/database/model.js';
import { relocateDatabaseText } from './relocate-paths.ts';

// The caller owns the transaction so fixture-specific edits can commit together.
export function relocateDatabaseRows(database: Pick<SqliteDatabase, 'rows' | 'update'>, fromRoot: string, toRoot: string) {
  for (const table of nativeModel.tables) {
    for (const row of database.rows(table.name)) {
      const changes: Record<string, SQLOutputValue> = {};
      for (const [field, value] of Object.entries(row)) {
        if (typeof value !== 'string') continue;
        const relocated = relocateDatabaseText(value, fromRoot, toRoot);
        if (relocated !== value) changes[field] = relocated;
      }
      if (Object.keys(changes).length) {
        const key = Object.fromEntries(table.primaryKey.map(field => [field, row[field]]));
        database.update(table.name, key, changes);
      }
    }
  }
}
