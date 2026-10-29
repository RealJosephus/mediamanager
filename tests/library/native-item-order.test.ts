import { fixtureValue } from '../helpers/required-fixture.ts';
import { observationVariants } from '../helpers/observation-variants.ts';


import type { CurrentLibraryOptions } from '../../src/library/library-service.js';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import { nativeTextBytes, decodeNativeTextBytes } from '../../src/database/native-text.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { parseLosslessJson } from '../../src/core/json.js';
import { tableDefinition, quoteIdentifier as q } from '../../src/database/model.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { orderNativeItemBatch, scanNativeRelationRows } from '../../src/database/native-relation-order.js';
import { databaseDigest, transferDatabase } from '../../src/migration/database-transfer.js';
import { buildPostgresArtistBatchLookupQuery } from '../../src/library/postgres-artist-maintenance.js';
import { newNativeItemEntity } from '../../src/library/native-item-entity.js';
import { ItemCreationService } from '../../src/library/item-creation-service.js';
import { nativeArtistIdentity } from '../../src/library/identity.js';
import { guid, idKey, MIN_DATE } from '../../src/library/records.js';
import { nativeGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { setupChildrenFixture } from '../metadata/children-fixture.ts';
import { fixturePathStyle } from './fixture-state-path.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';

const fixture = new URL('./fixtures/artist-maintenance/', import.meta.url);
const [nativeBytes, inputBytes, provenanceBytes] = await Promise.all(['native.json', 'input.json', 'provenance.json'].map(name => readFile(new URL(name, fixture))));
const native = parseLosslessJson(nativeBytes.toString()) as typeof import('./fixtures/artist-maintenance/native.json'), input: typeof import('./fixtures/artist-maintenance/input.json') = JSON.parse(inputBytes.toString('utf8')), provenance: typeof import('./fixtures/artist-maintenance/provenance.json') = JSON.parse(provenanceBytes.toString('utf8'));
const reverseFixture = new URL('reverse/', fixture);
const [reverseBytes, reverseInputBytes, reverseProvenanceBytes] = await Promise.all(['native.json', 'input.json', 'provenance.json'].map(name => readFile(new URL(name, reverseFixture))));
const reverse = parseLosslessJson(reverseBytes.toString()) as typeof import('./fixtures/artist-maintenance/reverse/native.json'), reverseInput: typeof import('./fixtures/artist-maintenance/reverse/input.json') = JSON.parse(reverseInputBytes.toString('utf8')), reverseProvenance: typeof import('./fixtures/artist-maintenance/reverse/provenance.json') = JSON.parse(reverseProvenanceBytes.toString('utf8'));
const recordings = [...native!.results, ...reverse!.results];
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const columns = tableDefinition('BaseItems').columns;
const placeholder = '00000000000000000000000000000001';
const id = (number: unknown) => `BA380000-0000-0000-0000-${String(number).padStart(12, '0')}`;
const readOrder = async (database: PostgresDatabase | SqliteDatabase) => {
  const ids = []; let after: Awaited<ReturnType<typeof scanNativeRelationRows>>['after'];
  while (true) {
    const page = await scanNativeRelationRows(database, 'BaseItems', { after, limit: 2 });
    ids.push(...page.rows.map(row => guid(row.Id))); after = page.after;
    if (page.rows.length < 2) return ids;
  }
};
const selected = async (database: PostgresDatabase, names: unknown[]) => {
  const query = buildPostgresArtistBatchLookupQuery(database, { text: `SELECT value AS "Name", ordinal AS "Ordinal"
    FROM unnest($1::bytea[]) WITH ORDINALITY requested(value, ordinal)`, values: [names.map(nativeTextBytes)] });
  return (await database.client.query(query)).rows.map(row => ({ name: decodeNativeTextBytes(row.__name, 'runtime'), id: row.Id ? guid(decodeNativeTextBytes(row.Id, 'runtime')) : null }));
};
const expectedSelection = (recording: { names: unknown[]; selections: Record<string, unknown> }) => recording.names.map((name: unknown) => {
  const candidates = recording.selections[(name as string)] ?? [];
  const winner = (candidates as Array<Record<string, unknown>>).find((item) => !item.IsAccessedByName) ?? (candidates as { "0": undefined | Record<string, unknown> })[0];
  return { name, id: winner?.Id ?? null };
});

async function observeDagOrder(t: import('node:test').TestContext, database: PostgresDatabase, operation: () => Promise<void>) {
  if (process.env.MEDIAMANAGER_TEST_QUERY_TIMINGS !== 'true') return operation();
  const output = path.join(validationOutputRoot(), 'native-item-order-dag-' + randomUUID());
  const initialReport = { schemaVersion: 1, scope: 'Diagnostic EXPLAIN without ANALYZE of the actual forty-item DAG ordering query. '
    + 'The production query retains its original statement_timeout and executes once; plan shape, costs, JIT and elapsed time are not acceptance gates.' };
  const report: typeof initialReport & {
    query?: { text: unknown; values: unknown };
    execution?: unknown;
    executionWallMs?: number;
    settings?: unknown;
    explain?: unknown;
    explainWallMs?: number;
    planningFailure?: ReturnType<typeof failure>;
    failure?: ReturnType<typeof failure>;
  } = initialReport;
  const query = database.client.query, actual = query.bind(database.client);
  const failure = (error: { name?: unknown; message?: unknown; code?: unknown; where?: unknown; routine?: unknown }) => ({ name: error?.name, message: error?.message, code: error?.code, where: error?.where, routine: error?.routine });
  database.client.query = async function<Row extends object>(...args: import('../../src/database/postgres-contracts.js').PostgresQueryArguments) {
    const [statement] = args;
    if (typeof statement === 'string' || !statement.text.startsWith('/* native-item-batch-order */')) return actual<Row>(...args);
    report.query = { text: statement.text, values: statement.values };
    let result: import('../../src/database/postgres-contracts.js').PostgresResult<Row> | undefined, executionFailure, executionFailed = false;
    try {
      // Execute first, so EXPLAIN cannot warm the production query's planning.
      // Recover only this statement's failed transaction state for diagnosis;
      // its original rejection still leaves through the normal outer rollback.
      await actual('SAVEPOINT native_order_execution');
      const started = performance.now();
      try { result = await actual<Row>(...args); report.execution = { completed: true, rows: result.rows }; }
      catch (error) { executionFailure = error; executionFailed = true; report.execution = { completed: false, failure: failure(error!) }; }
      finally { report.executionWallMs = performance.now() - started; }
      if (executionFailed) await actual('ROLLBACK TO SAVEPOINT native_order_execution');
      await actual('RELEASE SAVEPOINT native_order_execution');
      // A diagnostic planning error must not leave the real query in 25P02.
      // This separate savepoint preserves a successful UPDATE if EXPLAIN fails.
      await actual('SAVEPOINT native_order_explain');
      let planningFailed = false;
      try {
        report.settings = (await actual(`SELECT current_setting('server_version_num') AS server_version_num,
          current_setting('statement_timeout') AS statement_timeout,current_setting('jit') AS jit,
          current_setting('jit_above_cost') AS jit_above_cost,current_setting('jit_inline_above_cost') AS jit_inline_above_cost,
          current_setting('jit_optimize_above_cost') AS jit_optimize_above_cost,
          current_setting('recursive_worktable_factor',true) AS recursive_worktable_factor`)).rows[0];
        const started = performance.now();
        try { report.explain = fixtureValue((await actual({ text: 'EXPLAIN (FORMAT JSON) ' + statement.text, values: statement.values })).rows[0], "QUERY PLAN"); }
        finally { report.explainWallMs = performance.now() - started; }
      } catch (error) { planningFailed = true; report.planningFailure = failure(error!); }
      finally {
        if (planningFailed) await actual('ROLLBACK TO SAVEPOINT native_order_explain');
        await actual('RELEASE SAVEPOINT native_order_explain');
      }
      if (executionFailed) throw executionFailure;
      assert.ok(result, 'The recorded query must have completed.');
      return result;
    } catch (error) { report.failure = failure(error!); throw executionFailed ? executionFailure : error; }
    finally {
      try {
        await mkdir(output, { recursive: true });
        await writeFile(path.join(output, 'report.json'), JSON.stringify(report,
          (_key, value) => typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value, 2) + '\n');
      } catch (error) { t.diagnostic('Native item order diagnostic could not be saved: ' + failureProperty(error, 'message')); }
    }
  };
  try { return await operation(); }
  finally { database.client.query = query; }
}

test('native Artist observations bind raw insertion sequence to the actual batch lookup consumer', async () => {
  assert.equal(hash(nativeBytes), provenance.nativeSha256); assert.equal(hash(inputBytes), provenance.inputSha256);
  assert.equal(native!.results.length, 36); assert.equal(input.length, 36); assert.equal(columns.length, 72);
  assert.equal(native!.actualLibraryManager, true); assert.equal(native!.actualRepository, true);
  assert.equal(native!.actualSqlitePersistence, true); assert.equal(native!.metadataProviderControlled, true);
  assert.equal(provenance.build.status, 0); assert.equal(provenance.process.status, 0);
  assert.deepEqual(native!.sqliteRuntime, provenance.sqliteRuntime);
  for (const source of provenance.oracleSources) assert.equal(hash(await readFile(source.name === 'Directory.Build.props'
    ? new URL('../Directory.Build.props', import.meta.url) : new URL(source.name, fixture))), source.sha256);
  assert.equal(hash(reverseBytes), reverseProvenance.nativeSha256); assert.equal(hash(reverseInputBytes), reverseProvenance.inputSha256);
  assert.equal(reverse!.results.length, 2); assert.equal(reverseInput.length, 2);
  for (const source of reverseProvenance.oracleSources) assert.equal(hash(await readFile(source.name === 'Directory.Build.props'
    ? new URL('../Directory.Build.props', import.meta.url) : new URL(source.name, reverseFixture))), source.sha256);
  for (const recording of native!.results) assert.deepEqual(recording.before.insertionOrder.toSorted(), recording.before.rows.map((row) => row.Id).toSorted());
  assert.equal(expectedSelection(native!.results.find((row) => row.sample.Name === 'physical-tie-separate')!)[0].id, guid(id(150)));
  assert.equal(expectedSelection(native!.results.find((row) => row.sample.Name === 'named-tie-reverse')!)[0].id, guid(id(102)));
});

for (const recording of recordings) test('postgres: native Artist insertion order and lookup survive exchange ' + recording.sample.Name, {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const target = await createPostgresTestDatabase(t, 'item_order');
  const source = new SqliteDatabase(':memory:', { create: true }), exported = new SqliteDatabase(':memory:', { create: true });
  t.after(() => { source.close(); exported.close(); });
  const inputs = new Map(recording.before.rows.map((row) => [idKey(row.Id), row] as const));
  source.transaction(() => {
    source.database.exec('PRAGMA defer_foreign_keys = ON');
    for (const identity of recording.before.insertionOrder) {
      const row = inputs.get(idKey(identity));
      source.insert('BaseItems', Object.fromEntries(columns.map(column => [column.name,
        (row! as Record<string, unknown>)[column.name] != null && column.clrType.includes('Guid') ? nativeGuid((row! as Record<string, unknown>)[column.name]) : (row! as Record<string, unknown>)[column.name]] as const)));
    }
  });
  await transferDatabase(source, target, { batchSize: 2,
    instanceBinding: { serverId: 'ba380000000000000000000000000001', originIdentityDigest: '8'.repeat(64) } });
  assert.deepEqual(await readOrder(target), recording.before.insertionOrder);
  assert.deepEqual(await selected(target, recording.names), expectedSelection(recording));
  const reopened = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema: target.schemaName });
  try { assert.deepEqual(await readOrder(reopened), recording.before.insertionOrder); }
  finally { await reopened.close(); }
  await transferDatabase(target, exported, { batchSize: 1 });
  assert.deepEqual(await readOrder(exported), recording.before.insertionOrder);
  assert.deepEqual(await databaseDigest(target, { batchSize: 3 }), await databaseDigest(exported, { batchSize: 2 }));
  const returned = await createPostgresTestDatabase(t, 'returned_items');
  await transferDatabase(exported, returned, { batchSize: 3 });
  assert.deepEqual(await selected(returned, recording.names), expectedSelection(recording));
});

function constructorItems(sample: typeof recordings[number]['sample'], stateRoot: string, options: CurrentLibraryOptions ) {
  const sources: Array<ReturnType<typeof create>> = [], named: Array<ReturnType<typeof create>> = [];
  const create = (type: string, number: number, Name: null | string, fields: { Path?: string | null; DateLastRefreshed?: string; IsLocked?: boolean; Overview?: string } = {}) => Object.assign(newNativeItemEntity('MediaBrowser.Controller.Entities.' + type),
    { Id: id(number), Name, ...fields });
  const addSource = (number: number, name: string | number, type = 'Movies.Movie') => sources.push(create(type, number, name + ' source'));
  for (const [index, name] of sample.Names.entries()) addSource(index + 1, name);
  if (sample.SourceKinds) for (const [number, name, type] of [[10, 'Audio', 'Audio.Audio'], [11, 'Book', 'AudioBook'],
    [12, 'MusicVideo', 'MusicVideo'], [13, 'Album', 'Audio.MusicAlbum'], [14, 'Artist', 'Audio.MusicArtist'],
    [15, 'Unmapped', 'Movies.Movie'], [16, 'Z lower', 'Movies.Movie'], [17, 'A upper', 'Movies.Movie'],
    [18, 'Tag', 'Movies.Movie'], [19, 'AlbumArtist', 'Movies.Movie']] satisfies [unknown, unknown, unknown][]) addSource(number, name, type);
  const addNamed = (number: number, name: string | null, locked = false) => {
    const item = create('Audio.MusicArtist', number, name, { Path: path.join(stateRoot, 'metadata/artists', 'Initial' + number),
      DateLastRefreshed: sample.NeverRefreshed ? MIN_DATE : '2026-10-01T00:00:00.0000000Z', IsLocked: locked, Overview: 'Curated ' + (name ?? '') });
    named.push(item); return item;
  };
  for (const [index, name] of sample.Existing.entries()) addNamed(100 + index, name);
  if (sample.InitialLookup != null) {
    const item = addNamed(106, sample.InitialName); item.Id = nativeArtistIdentity(sample.InitialLookup, options).Id;
    if (sample.InitialOwner || sample.InitialAlternate) sources.push(create('Folder', 901, 'Initial identity anchor'));
    if (sample.InitialOwner) item.OwnerId = id(901);
  }
  if (sample.Physical) {
    sources.push(create('Folder', 905, 'Physical parent', { Path: path.join(stateRoot, 'physical') }));
    Object.assign(addNamed(150, 'Rock'), { ParentId: id(905), Path: path.join(stateRoot, 'physical/Rock'), ForcedSortName: 'zz physical' });
    if (sample.PhysicalTwin) Object.assign(addNamed(149, 'Rock'), { ParentId: id(905), Path: path.join(stateRoot, 'physical/Rock Twin'), ForcedSortName: 'aa physical' });
  }
  if (sample.NullInitialName) addNamed(105, null);
  if (sample.Dead) { addNamed(200, 'DeadFirst'); addNamed(201, 'DeadSecond'); }
  if (sample.Locked) addNamed(203, 'DeadLocked', true);
  if (sample.DeadNullPath) named.find(item => item.Id === id(201))!.Path = null;
  return { sources, named };
}

for (const recording of recordings) test('postgres: native SaveItems batch insertion layers ' + recording.sample.Name, {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const { database, store, library, stateRoot, loadContext, identityMap, linkedChildren } = await setupChildrenFixture(t);
  identityMap.addPrefix({ identityRoot: path.join(stateRoot, 'physical'), accessRoot: '/fixture/physical', style: fixturePathStyle, returnAccess: 'isolated order fixture' });
  library.options.configuration.EnableNormalizedItemByNameIds = true;
  const creator = new ItemCreationService({ store, library, loadContext, linkedChildren }); t.after(() => creator.close());
  library.itemCreation = creator;
  const { sources, named } = constructorItems(recording.sample, stateRoot, library.options);
  if (recording.sample.SeparateSeeds) {
    await creator.saveItems(sources);
    for (const item of recording.sample.ReverseSeeds ? named.toReversed() : named) await creator.saveItems([item]);
  } else await creator.saveItems(observationVariants(recording.sample).ReverseBatch ? [...sources, ...named].toReversed() : [...sources, ...named]);
  assert.deepEqual(await readOrder(database), recording.before.insertionOrder.filter((identity) => idKey(identity) !== placeholder));
  assert.deepEqual(await selected(database, recording.names), expectedSelection(recording));
});

test('postgres: item insertion positions survive updates and rollback and renew after reinsertion', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const { database, store, library, loadContext, linkedChildren } = await setupChildrenFixture(t);
  const creator = new ItemCreationService({ store, library, loadContext, linkedChildren }); t.after(() => creator.close());
  const first = Object.assign(newNativeItemEntity('MediaBrowser.Controller.Entities.Audio.MusicArtist'), { Id: id(90), Name: 'First' });
  const second = Object.assign(newNativeItemEntity('MediaBrowser.Controller.Entities.Audio.MusicArtist'), { Id: id(80), Name: 'Second' });
  await creator.saveItems([first]); await creator.saveItems([second]);
  await creator.saveItems([first, second]); assert.deepEqual(await readOrder(database), [guid(first.Id), guid(second.Id)]);
  await assert.rejects(store.transaction(async (db) => { await db.delete('BaseItems', { Id: first.Id }); throw new Error('controlled rollback'); }), /controlled rollback/);
  assert.deepEqual(await readOrder(database), [guid(first.Id), guid(second.Id)]);
  await database.delete('BaseItems', { Id: first.Id }); await creator.saveItems([first]);
  assert.deepEqual(await readOrder(database), [guid(second.Id), guid(first.Id)]);
  await database.preflight();
  await database.client.query(`DELETE FROM ${q(database.controlSchema)}.item_order WHERE item_id = $1`, [first.Id]);
  await assert.rejects(database.preflight(), /native relation order is incomplete/);
});

test('postgres: item batch ordering bounds overlapping dependency paths and rejects cycles atomically', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const database = await createPostgresTestDatabase(t, 'item_order_dag');
  const template = native!.results.find((row) => row.sample.Name === 'existing')!.before.rows.find((row) => row.Name === 'Rock');
  const identities = Array.from({ length: 40 }, (_, index) => id(500 + index));
  await database.transaction(async db => {
    await db.client.query('SET CONSTRAINTS ALL DEFERRED');
    await db.client.query("SET LOCAL statement_timeout = '5s'");
    for (let index = identities.length - 1; index >= 0; index--) await db.insert('BaseItems', {
      ...template, Id: identities[index], Name: 'Dependency ' + index,
      ParentId: index > 0 ? identities[index - 1] : null, OwnerId: index > 1 ? identities[index - 2] : null,
    });
    await observeDagOrder(t, db, () => orderNativeItemBatch(db, identities));
  });
  assert.deepEqual(await readOrder(database), identities.map(guid));
  const before = await readOrder(database);
  await assert.rejects(database.transaction(async db => {
    await db.update('BaseItems', { Id: identities[0] }, { OwnerId: identities.at(-1) });
    await orderNativeItemBatch(db, identities);
  }), /acyclic insertion dependencies/);
  assert.deepEqual(await readOrder(database), before);
  assert.equal((await database.rows('BaseItems', { where: { Id: identities[0] } }))[0].OwnerId, null);
});
