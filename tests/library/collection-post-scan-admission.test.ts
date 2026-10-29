
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { CollectionPostScanTask } from '../../src/library/collection-post-scan-task.js';
import type { DomainOperation } from '../../src/database/domain-store.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import type { PostgresCollectionMaintenanceSource } from '../../src/library/postgres-collection-maintenance.js';
import type { PostgresClient, PostgresQueryArguments } from '../../src/database/postgres-contracts.js';

function unavailableSelection(): never { throw new Error('Selection must not start.'); }
const unusedSource: PostgresCollectionMaintenanceSource = {
  getRootFolder: unavailableSelection,
  getLibraryOptions: unavailableSelection,
  rootQuery: unavailableSelection,
  moviePageQuery: unavailableSelection,
  boxSetQuery: unavailableSelection,
};
type TaskOptions = ConstructorParameters<typeof CollectionPostScanTask>[0];

test('Collection task rejects new admission before acquiring a database session', async () => {
  let operations = 0;
  const task = new CollectionPostScanTask({ source: unusedSource, store: {
    async run() { operations++; throw new Error('Database admission must not start.'); },
  },
    collections: { admitPostScanOperation() { throw new Error('Collection management is closing.'); } } });
  await assert.rejects(task.run(), /Collection management is closing/u);
  assert.equal(operations, 0);
});

test('Collection task releases admitted dependencies after a database admission failure', async () => {
  let releases = 0;
  const task = new CollectionPostScanTask(testDouble<TaskOptions>({ source: unusedSource, store: { run() { throw new Error('Database store is closing.'); } },
    collections: { admitPostScanOperation: () => ({ release() { releases++; } }) } }));
  await assert.rejects(task.run(), /Database store is closing/u);
  assert.equal(releases, 1);
});

test('Collection task retains admission through final progress and temporary relation cleanup', async () => {
  const actions: string[] = [];
  const cleaning = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const db = { schemaName: 'admission', client: testDouble<PostgresClient>({ async query(input: PostgresQueryArguments[0]) {
    const text = typeof input === 'string' ? input : input.text;
    if (text.startsWith('DROP TABLE IF EXISTS')) { actions.push('cleanup'); started.resolve(); await cleaning.promise; }
    return { rows: text.includes('SELECT count(*)') ? [{ Count: '0' }] : [] };
  } }) };
  const source = { ...unusedSource, getRootFolder: () => ({ Id: 'bc100000-0000-0000-0000-000000000001' }),
    rootQuery: () => ({ text: 'SELECT 1 AS "Ordinal" WHERE false', values: [] }) };
  const task = new CollectionPostScanTask(testDouble<TaskOptions>({ source: source, store: testDouble<TaskOptions['store']>({ async run<Result>(callback: DomainOperation<PostgresDatabase, Result>) { return callback(testDouble<PostgresDatabase>(db)); } }),
    collections: { admitPostScanOperation() { actions.push('admit'); return { release() { actions.push('release'); } }; } } }));
  const running = task.run({ reportProgress(value) { assert.equal(value, 100); actions.push('progress'); } });
  await started.promise;
  assert.deepEqual(actions, ['admit', 'progress', 'cleanup']);
  cleaning.resolve(); await running;
  assert.deepEqual(actions, ['admit', 'progress', 'cleanup', 'release']);
});

test('a failed relation cleanup discards the connection and retains the original error', async () => {
  const primary = new Error('Collection selection failed.');
  const cleanup = new Error('Temporary relation cleanup failed.');
  const seen: Array<string> = [];
  const db = { schemaName: 'admission', discardConnection(error: string) { seen.push(error); },
    client: { async query() { throw cleanup; } } };
  const task = new CollectionPostScanTask(testDouble<TaskOptions>({ source: testDouble<PostgresCollectionMaintenanceSource>({ ...unusedSource, getRootFolder() { throw primary; } }),
    store: testDouble<TaskOptions['store']>({ async run<Result>(callback: DomainOperation<PostgresDatabase, Result>) { return callback(testDouble<PostgresDatabase>(db)); } }),
    collections: { admitPostScanOperation: () => ({ release() { seen.push('released'); } }) } }));
  await assert.rejects(task.run(), error => {
    assert.equal(failureProperty(error, 'cause'), primary);
    assert.deepEqual(failureProperty(error, 'errors'), [primary, cleanup]);
    return true;
  });
  assert.deepEqual(seen, [cleanup, 'released']);
});
