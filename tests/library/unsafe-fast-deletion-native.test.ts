import { fixtureRows, fixtureValue } from '../helpers/required-fixture.ts';
import type { LosslessFixture } from '../helpers/lossless-fixture.ts';
import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';

import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import { testFileSystem } from '../storage/plugin-files.ts';
import { decodeNativeTextBytes } from '../../src/database/native-text.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, mkdir, writeFile, readdir, stat, chmod } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLosslessJson } from '../../src/core/json.js';
import { tableDefinition } from '../../src/database/model.js';
import { UnsafeItemDeletionService } from '../../src/library/unsafe-item-deletion-service.js';
import { ItemCreationService } from '../../src/library/item-creation-service.js';
import { ExternalDataManager } from '../../src/library/external-data.js';
import { dateText, dateTicks, guid } from '../../src/library/records.js';
import { nativeGuid } from '../../src/users/native.js';
import { setupChildrenFixture } from '../metadata/children-fixture.ts';
import { expandStatePath } from './fixture-state-path.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';

const fixture = new URL('./fixtures/unsafe-fast-deletion/', import.meta.url);
const bytes = await readFile(new URL('native.json', fixture));
const native = parseLosslessJson(bytes.toString('utf8')) as LosslessFixture<typeof import('./fixtures/unsafe-fast-deletion/native.json'), 'PlaybackPositionTicks'>;
const provenance: typeof import('./fixtures/unsafe-fast-deletion/provenance.json') = JSON.parse(await readFile(new URL('provenance.json', fixture), 'utf8'));
const inputFile = new URL('./fixtures/unsafe-fast-deletion-runtime/input.json', import.meta.url);
const inputBytes = await readFile(inputFile), sampleNames: typeof import('./fixtures/unsafe-fast-deletion-runtime/input.json') = JSON.parse(inputBytes.toString('utf8'));
const hash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
const encode = (value: unknown) => JSON.stringify(value, (_, entry) => typeof entry === 'bigint' ? JSON.rawJSON(String(entry)) : entry);
const initialTables = { rows: 'BaseItems', users: 'Users', userData: 'UserData', links: 'LinkedChildren' };
const tables = initialTables;
const stamp = '2026-10-12T00:00:00.1234567Z';
function normalize(table: string, row: Record<string, string | undefined | number>) {
  return Object.fromEntries(tableDefinition(table).columns.map(column => {
    let value = row[column.name];
    if (value != null && column.clrType.includes('Guid')) value = guid(value);
    if (value != null && column.clrType.includes('DateTime')) value = dateText(value);
    if (typeof value === 'bigint' && Number.isSafeInteger(Number(value))) value = Number(value);
    return [column.name, value] as const;
  }));
}
const order = (table: string, rows: Array<Record<string, unknown>>) => (rows as Array<{ [x: string]: number; }>).sort((left: { [x: string]: number; }, right: { [x: string]: number; }) => {
  for (const key of tableDefinition(table).primaryKey) {
    if (left[key] < right[key]) return -1;
    if (left[key] > right[key]) return 1;
  }
  return 0;
});
// Only the declared isolated state-root prefix relocates. Virtual metadata
// suffixes now come from this platform's fresh native persistence, not Windows.
const rebase = (value: string, from: string, to: string) => expandStatePath(value, from, to);
let recording;
function currentNative() {
  return recording ??= (async () => {
    const output = path.join(validationOutputRoot(), 'unsafe-fast-deletion-runtime-' + randomUUID());
    const receipt = await recordOracle({ project: 'tests/library/fixtures/unsafe-fast-deletion-runtime/Oracle.csproj', output,
      args: [fileURLToPath(inputFile), '{output}/native.json', '{output}/cases'] });
    const recordedBytes = await readFile(path.join(output, 'native.json'));
    const reference = parseLosslessJson(recordedBytes.toString('utf8')) as { inputSha256: string; platform: string; assemblies: Array<{ name: string; sha256: unknown; }>; observations: Array<{ sample: unknown; }>; mediaOpened: boolean; portOpened: boolean; [key: string]: unknown };
    assert.equal(receipt.passed, true);
    assert.equal(reference!.inputSha256, hash(inputBytes)); assert.equal(reference!.platform, process.platform);
    assert.equal(receipt.outputs.find(file => path.basename(file.filename) === 'native.json')!.sha256, hash(recordedBytes));
    assert.ok(reference!.assemblies.some((assembly) => assembly.name === 'jellyfin' && assembly.sha256 === receipt.jellyfinDll!.sha256));
    assert.deepEqual(reference!.observations.map((sample) => sample.sample), sampleNames);
    for (const flag of ['actualLibraryManagerUnsafeFast', 'actualSqlitePersistence', 'actualPathManager', 'actualExternalDataFiles']) assert.equal(reference![flag], true);
    assert.equal(reference!.mediaOpened, false); assert.equal(reference!.portOpened, false);
    for (const sample of reference!.observations) {
      assert.deepEqual(fixtureValue(sample, "release"), { readonlyAttributesReset: true, databaseExclusiveOpen: true });
      assert.equal(Boolean(fixtureValue(sample, "readonlyControl")), ['later-internal-readonly', 'later-source-readonly'].includes((sample.sample as string)));
      for (const side of ['before', 'after']) for (const [field, table] of Object.entries(tables)) {
        for (const row of fixtureRows(sample, side, field)) assert.deepEqual(Object.keys(row).sort(), tableDefinition((table as string)).columns.map(column => column.name).sort());
      }
    }
    return { output, reference, nativeSha256: hash(recordedBytes) };
  })();
}
async function tree(root: string) {
  const entries: Array<{ path: string; directory: boolean; sha256: null | string }> = [] as Array<{ path: string; directory: boolean; sha256: string | null; }>;
  async function visit(folder: string) {
    for (const name of await readdir(folder)) {
      const filename = path.join(folder, name), info = await stat(filename), directory = info.isDirectory();
      entries.push({ path: path.relative(root, filename).replaceAll('\\', '/'), directory,
        sha256: directory ? null : hash(await readFile(filename)) });
      if (directory) await visit(filename);
    }
  }
  for (const folder of ['metadata', 'data']) {
    const filename = path.join(root, folder);
    try { await stat(filename); } catch (error) { if (failureProperty(error, 'code') === 'ENOENT') continue; throw error; }
    await visit(filename);
  }
  return entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
const normalizeCalls = (calls: Array<{ id: unknown; ids: unknown[]; parent: unknown }>) => calls.map((call) => ({ ...call,
  ...(call.id ? { id: guid(call.id) } : {}), ...(call.ids ? { ids: call.ids.map(guid) } : {}),
  ...(call.parent ? { parent: guid(call.parent) } : {}) }));

test('UnsafeFast seals actual batch preparation, filesystem, SQLite closure, cache and Removed observations', async () => {
  assert.equal(hash(bytes), provenance.nativeSha256); assert.equal(native!.observations.length, 13);
  assert.deepEqual(sampleNames, native!.observations.map((sample) => sample.sample), 'The live recorder retains all thirteen historical controls in their original order.');
  for (const flag of (['actualLibraryManagerUnsafeFast', 'actualSqlitePersistence', 'actualPathManager', 'actualExternalDataFiles'] as const)) assert.equal(native![flag], true);
  assert.equal(native!.mediaOpened, false); assert.equal(native!.portOpened, false);
  for (const source of provenance.oracleSources) assert.equal(hash(await readFile(source.name === 'Directory.Build.props'
    ? new URL('../Directory.Build.props', import.meta.url) : new URL(source.name, fixture))), source.sha256, source.name);
  for (const sample of native!.observations) for (const side of (['before', 'after'] as const)) for (const [field, table] of Object.entries(tables)) {
    for (const row of fixtureRows(sample, side, field)) assert.deepEqual(Object.keys(row).sort(), tableDefinition((table as string)).columns.map(column => column.name).sort());
  }
});

for (const sampleName of sampleNames) test('postgres: UnsafeFast matches native ' + sampleName, {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES || !process.env.MEDIAMANAGER_JELLYFIN_DLL, timeout: 180000,
}, async t => {
  const recorded = await currentNative(), sample = recorded.reference.observations.find((entry: { sample: string }) => entry.sample === sampleName);
  const value = await setupChildrenFixture(t), { database, library, store, stateRoot, configuration } = value;
  configuration.CacheSize = 64;
  const creator = new ItemCreationService({ store, library, linkedChildren:value.linkedChildren,loadContext:value.loadContext });
  library.itemCreation = creator; t.after(() => creator.close());
  const external = new ExternalDataManager({fileSystem: testFileSystem,  store, metadataPath: path.join(stateRoot, 'metadata'), dataPath: path.join(stateRoot, 'data') });
  const service = new UnsafeItemDeletionService({ store, library, itemCreation: creator, externalData: external, now: () => stamp });
  library.unsafeItemDeletion = service;
  await store.transaction(async (db) => {
    await db.client.query('SET CONSTRAINTS ALL DEFERRED');
    for (const field of ['rows', 'users', 'links', 'userData'] as const) {
    const table = tables[field];
    // Entire pre-action rows are independent constructor/persistence inputs.
    for (const row of sample.before[field]) await db.insert(table, Object.fromEntries(tableDefinition(table).columns.map(column => {
      let entry = rebase(row[column.name], sample.root, stateRoot);
      if (entry != null && column.clrType.includes('Guid')) entry = nativeGuid(entry);
      return [column.name, entry] as const;
    })));
    }
  });
  if (sample.sample === 'relational-closure') {
    // Ancestor input is independently declared in the recorder, not inferred
    // from the post-deletion rows being compared.
    for (const [item, parent] of [[34, 10], [35, 34], [36, 35]] satisfies [unknown, unknown][]) await database.insert('AncestorIds', {
      ItemId: nativeGuid('ba360000-0000-0000-0000-' + String(item).padStart(12, '0')),
      ParentItemId: nativeGuid('ba360000-0000-0000-0000-' + String(parent).padStart(12, '0')),
    });
  }
  for (const entry of sample.before.tree) {
    const filename = path.join(stateRoot, entry.path);
    if (entry.directory) await mkdir(filename, { recursive: true });
    else {
      await mkdir(path.dirname(filename), { recursive: true });
      const content = path.basename(filename) === 'data.bin' ? 'external' : path.basename(filename) === 'internal.jpg' ? 'internal' : 'source';
      assert.equal(hash(content), entry.sha256); await writeFile(filename, content);
    }
  }
  for (const id of sample.warmed) assert.ok(await creator.getItemById(id));
  if (sample.sample === 'later-internal-readonly') await chmod(path.join(stateRoot, 'metadata/library/ba/ba360000000000000000000000000020/internal.jpg'), 0o444);
  if (sample.sample === 'later-source-readonly') await chmod(path.join(stateRoot, 'metadata/Studio/Second/poster.jpg'), 0o444);
  if (sample.readonlyControl) {
    assert.equal(sample.readonlyControl.isReadOnly, true);
    assert.equal((await stat(path.join(stateRoot, sample.readonlyControl.path))).mode & 0o222, 0,
      'Both sides apply the actual OS read-only mechanism; its deletion outcome is recorded on this platform.');
  }
  t.after(async () => { for (const entry of await tree(stateRoot)) if (!entry.directory) await chmod(path.join(stateRoot, entry.path), 0o666); });
  assert.deepEqual(await tree(stateRoot), sample.before.tree);
  const calls: Array<{ action: string; id?: string; name?: undefined | null | string; parent?: null | string; ids?: string[] }> = [], deleteFiles = external.deleteItemFiles.bind(external);
  external.deleteItemFiles = async item => {
    calls.push({ action: 'external', id: guid(item.Id), name: (fixtureValue(item, "Name") as string) });
    if (sample.sample === 'later-external-failure' && fixtureValue(item, "Name") === 'Second') throw new Error('Controlled external failure');
    return deleteFiles(item);
  };
  library.on('ItemRemoved', ({ Item, Parent }) => calls.push({ action: 'removed', id: guid(Item.Id), name: Item.Name, parent: Parent ? guid(Parent.Id) : null }));
  const transaction = store.transaction.bind(store);
  let failure;
  await store.serializeWrites(async db => {
    const query = db.client.query.bind(db.client); let rootRelation: string;
    db.client.query = async <Row extends object>(...args: PostgresQueryArguments) => {
      const text = typeof args[0] === 'string' ? args[0] : args[0].text;
      const match = /^CREATE TEMP TABLE ("mm_unsafe_[a-z0-9]+_roots")/u.exec(text);
      const result = await query<Row>(...args); if (match) rootRelation = match[1]; return result;
    };
    store.transaction = async (...args) => {
      const selected = (await query(`SELECT "Id" FROM ${rootRelation} ORDER BY "__ordinal" LIMIT 129`)).rows;
      assert.ok(selected.length < 129, 'Small oracle recording observer stays bounded.');
      calls.push({ action: 'persist', ids: selected.map(row => guid(decodeNativeTextBytes(row.Id,'runtime'))) });
      if (sample.sample === 'persistence-failure') throw new Error('Controlled persistence failure');
      return transaction(...args);
    };
    try {
      if (sample.sample === 'sqlite-trigger-failure') await query(`CREATE FUNCTION controlled_unsafe_failure() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'Controlled database failure'; END; $$;
        CREATE TRIGGER controlled_unsafe_failure BEFORE DELETE ON "BaseItems" FOR EACH ROW EXECUTE FUNCTION controlled_unsafe_failure()`);
      try { await library.deleteQueryItemsUnsafeFast({ ids: sample.rootIds, ...(sample.rootIds.length ? {} : { includeitemtypes: ['Genre'] }) }, { deleteSourceFiles: sample.deleteSourceFiles }); }
      catch (error) { failure = error; }
      assert.deepEqual((await query("SELECT relname FROM pg_class WHERE relnamespace = pg_my_temp_schema() AND relname LIKE 'mm_%'")).rows, []);
    } finally { store.transaction = transaction; db.client.query = query; }
  });
  const actual: Record<string, unknown> = { tree: await tree(stateRoot) };
  const expected: Record<string, unknown> = { tree: sample.after.tree };
  for (const [field, table] of Object.entries(tables)) {
    actual[field] = order((table as string), ((await database.rows((table as string))) as Array<Record<string, undefined | string | number>>).map((row: Record<string, undefined | string | number>) => normalize((table as string), row)));
    expected[field] = order((table as string), sample.after[field].map((row: ArrayLike<unknown> | { [s: string]: unknown; }) => normalize((table as string), Object.fromEntries(Object.entries(row).map(([key, entry]) => [key, rebase((entry as string), sample.root, stateRoot)] as const)))));
  }
  for (const row of fixtureRows(actual, 'userData')) if (row.RetentionDate) {
    assert.equal(row.RetentionDate, stamp); row.RetentionDate = '$DELETION_NOW';
  }
  for (const row of fixtureRows(expected, 'userData')) if (row.RetentionDate) {
    assert.ok(dateTicks(row.RetentionDate) >= dateTicks(sample.started) && dateTicks(row.RetentionDate) <= dateTicks(sample.ended));
    row.RetentionDate = '$DELETION_NOW';
  }
  const warmedAfter: Array<{ id: string; exists: boolean }> = [] as { id: string; exists: boolean; }[];
  for (const id of sample.warmed) warmedAfter.push({ id: guid(id), exists: await creator.getItemById(id) !== null });
  const evidence = { actual, calls, warmedAfter, nativeSha256: recorded.nativeSha256,
    failure: failure ? { name: failureProperty(failure, 'name'), code: failureProperty(failure, 'code'), message: failureProperty(failure, 'message') } : null };
  await writeFile(path.join(recorded.output, sampleName + '.candidate.json'), encode(evidence) + '\n', { flag: 'wx' });
  assert.equal(Boolean(failure), Boolean(sample.failure), ((failureProperty(failure, 'stack') ?? 'Native failure boundary' as undefined | string | Error) as undefined | string | Error));
  if (sample.sample === 'sqlite-trigger-failure') assert.equal(failureProperty(failure, 'code'), 'P0001');
  t.diagnostic(encode({ failure: evidence.failure, nativeFailure: sample.failure }));
  assert.deepEqual(actual, expected);
  assert.deepEqual(calls, normalizeCalls(sample.calls));
  if (sample.sample === 'relational-closure') {
    assert.deepEqual(sample.warmedAfter.map((row: { exists: unknown }) => row.exists), [true]);
    assert.deepEqual(warmedAfter, sample.warmedAfter.map((row: { id: unknown }) => ({ id: guid(row.id), exists: false })));
  } else assert.deepEqual(warmedAfter, sample.warmedAfter.map(<FixtureValue extends { id: unknown }>(row: FixtureValue) => ({ ...row, id: guid(row.id) })));
  await writeFile(path.join(recorded.output, sampleName + '.comparison.json'), encode({ passed: true,
    nativeSha256: recorded.nativeSha256, tables: Object.values(tables), calls: calls.length }) + '\n', { flag: 'wx' });
  if (process.env.MEDIAMANAGER_UNSAFE_FAST_EVIDENCE) {
    await mkdir(process.env.MEDIAMANAGER_UNSAFE_FAST_EVIDENCE, { recursive: true });
    await writeFile(path.join(process.env.MEDIAMANAGER_UNSAFE_FAST_EVIDENCE, sample.sample + '.json'), encode(evidence) + '\n', { flag: 'wx' });
  }
});
