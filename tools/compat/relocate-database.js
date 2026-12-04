import { nativeModel } from '../../src/database/model.js';
import { relocateDatabaseText } from './relocate-paths.js';

// The caller owns the transaction so fixture-specific edits can commit together.
export function relocateDatabaseRows(database, fromRoot, toRoot) {
  for (const table of nativeModel.tables) {
    for (const row of database.rows(table.name)) {
      const changes = {};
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
