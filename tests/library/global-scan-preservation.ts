import assert from 'node:assert/strict';
import path from 'node:path';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import type { PostgresRow } from '../../src/database/postgres-contracts.js';
import { idKey } from '../../src/library/records.js';

/** DATA-4. Native removes the unreadable branch on its first enumeration
 * failure. Preserve that branch exactly as committed by the successful scan.
 * All readable siblings and their relations still use the full Native oracle. */
export async function captureUnreadableBranch(name: string, database: PostgresDatabase, mediaRoot: string) {
  if (name !== 'deep-enumeration-after-baseline') return undefined;
  const parent = path.join(mediaRoot, 'one', 'B'), child = path.join(parent, 'Keep');
  const before = await database.rows('BaseItems');
  const branch = [parent, child].map(filename => {
    const matches = before.filter(row => row.Path === filename);
    assert.equal(matches.length, 1, 'The successful scan persisted ' + filename);
    return matches[0];
  });
  assert.equal(idKey(branch[1].ParentId), idKey(branch[0].Id));
  const ids = new Set(branch.map(row => idKey(row.Id)));
  const related = (row: PostgresRow) => ids.has(idKey(row.ItemId)) || ids.has(idKey(row.ParentItemId));
  const ordered = (rows: readonly PostgresRow[]) => rows.filter(related).map(row => [idKey(row.ItemId), idKey(row.ParentItemId)]).sort();
  const ancestors = ordered(await database.rows('AncestorIds'));
  assert.ok(ancestors.some(([item, owner]) => item === idKey(branch[1].Id) && owner === idKey(branch[0].Id)));
  return {
    verifyItems<Row extends { Id: unknown }>(actual: Row[], native: readonly { Path?: unknown }[]) {
      assert.equal(native.some(row => row.Path === parent || row.Path === child), false, 'Native removed the unavailable branch.');
      for (const saved of branch) {
        assert.deepEqual(actual.filter(row => idKey(row.Id) === idKey(saved.Id)), [saved], 'Every retained database column is unchanged.');
      }
      return actual.filter(row => !ids.has(idKey(row.Id)));
    },
    verifyAncestors<Row extends PostgresRow>(actual: Row[]) {
      assert.deepEqual(ordered(actual), ancestors, 'All ancestor edges on the retained branch are unchanged.');
      return actual.filter(row => !related(row));
    },
  };
}
