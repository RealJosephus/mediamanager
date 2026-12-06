import { fixtureString } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { quoteIdentifier as q, tableDefinition } from '../../src/database/model.js';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { nativeGuid } from '../../src/users/native.js';
import { nativeTextBytes, decodeNativeTextBytes } from '../../src/database/native-text.js';
import { guid } from '../../src/library/records.js';
import { buildPostgresCollectionRootQuery, buildPostgresCollectionMoviePageQuery,
  buildPostgresCollectionBoxSetQuery, createPostgresCollectionMaintenanceSource } from '../../src/library/postgres-collection-maintenance.js';
import { currentCollectionSource, input, recordCollectionCandidate } from './collection-source-current.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];
const id = (number: unknown) => 'cb210000-0000-0000-0000-' + String(number).padStart(12, '0');
const decode = (value: Buffer<ArrayBufferLike>) => value == null ? null : decodeNativeTextBytes(value);
const decodeRow = (row: ArrayLike<unknown> | { [s: string]: unknown; }) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
  Buffer.isBuffer(value) ? decode(value) : value] as const));
const byteaJsonRow = (table: string, row: Record<string, unknown>) => Object.fromEntries(tableDefinition(table).columns.map(column => [column.name,
  column.type === 'TEXT' && row[column.name] != null ? '\\x' + nativeTextBytes(row[column.name]).toString('hex') : row[column.name]] as const));
const inputRow = (table: string, row: Record<string, unknown>) => Object.fromEntries(tableDefinition(table).columns.filter(column => !column.generated)
  .map(column => [column.name, row[column.name] != null && column.clrType.includes('Guid')
    ? nativeGuid(row[column.name]) : row[column.name]] as const));

test('Collection source independently executes current LibraryManager, Folder.Children, repository and SQLite observations', async () => {
  const { native, report } = await currentCollectionSource();
  assert.deepEqual(native.pages.map((page: { sample: unknown }) => page.sample), input.Queries);
  assert.equal(native.pages.length, 23);
  for (const name of ['actualLibraryManager', 'actualFolderChildren', 'actualRepository', 'actualSqlite']) assert.equal(native[name], true);
  assert.equal(native.mediaOpened, false); assert.equal(native.portOpened, false);
  assert.equal(report.nativeExecutionRecorded, true); assert.equal(report.captures.length, 2);
  assert.equal(report.sourceBindings.length, 15); assert.equal(report.phaseAcceptance, false);
  const columns = tableDefinition('BaseItems').columns.map(column => column.name).sort();
  for (const row of native.rows) assert.deepEqual(Object.keys(row).sort(), columns);
});

test('Collection source requires live root options and enforces native Movie page bounds', () => {
  assert.throws(() => createPostgresCollectionMaintenanceSource(testDouble<NonNullable<Parameters<typeof createPostgresCollectionMaintenanceSource>[0]>>({ host: testDouble<NonNullable<NonNullable<Parameters<typeof createPostgresCollectionMaintenanceSource>[0]>["host"]>>({}) })), TypeError);
  const host = { getAggregateFolder: () => ({ Id: id(1) }) }, callback = (parent: { Id: string }) => ({ AutomaticallyAddToCollection: parent.Id === id(2) });
  const source = createPostgresCollectionMaintenanceSource({ host, getLibraryOptions: callback });
  assert.deepEqual(source.getLibraryOptions({ Id: id(2) }), { AutomaticallyAddToCollection: true });
  assert.deepEqual(source.getLibraryOptions({ Id: id(3) }), { AutomaticallyAddToCollection: false });
  assert.deepEqual(source.getRootFolder(), { Id: id(1) });
  for (const query of [{}, { StartIndex: 0, Limit: 1001 }, { StartIndex: -1, Limit: 1000 }, { StartIndex: 0, Limit: 0 }]) {
    assert.throws(() => buildPostgresCollectionMoviePageQuery(testDouble<NonNullable<Parameters<typeof buildPostgresCollectionMoviePageQuery>[0]>>({}), { Id: id(2) }, testDouble<Parameters<typeof buildPostgresCollectionMoviePageQuery>[2]>(query)), TypeError);
  }
});

async function seedNative(database: PostgresDatabase, native: { rows: unknown; ancestors: unknown; links: unknown }) {
  await database.transaction(async db => {
    await db.client.query('SET CONSTRAINTS ALL DEFERRED');
    for (const [table, rows] of [['BaseItems', native.rows], ['AncestorIds', native.ancestors], ['LinkedChildren', native.links]] as const) {
      await db.insertBatch(table, ((rows as unknown[]) as Array<ReturnType<typeof import('../../src/users/native.js').normalizeMembers>>).map((row: ReturnType<typeof import('../../src/users/native.js').normalizeMembers>) => inputRow(table, row)));
    }
  });
}

test('postgres: Collection source matches native roots, 23 manager Movie pages and initial BoxSet order', async t => {
  const { native } = await currentCollectionSource();
  const database = await createPostgresTestDatabase(t, 'collection_src');
  await seedNative(database, native);
  const snapshot = async () => Object.fromEntries(await Promise.all(['BaseItems', 'AncestorIds', 'LinkedChildren']
    .map(async table => [table, await database.rows(table)])));
  const before = await snapshot(), observations = { before, pages: [] as Array<{ sample: unknown; failure: { name: unknown; code: unknown; message: unknown; } | undefined } | { sample: unknown; rows: { Id: string; PrimaryVersionId: string | null; }[]; raw: { [k: string]: unknown; }[] }> };
  try {
    await database.withConnection(async db => {
      const rootQuery = buildPostgresCollectionRootQuery(db, { Id: id(1) });
      const roots = (await db.client.query(rootQuery)).rows.map(decodeRow);
      (observations as typeof observations & { roots: Array<{ Id: string; ParentId: string; }> }).roots = roots.map(({ Ordinal, ...row }) => ({ ...row, Id: guid(row.Id), ParentId: guid(row.ParentId) }));
      assert.deepEqual(fixtureValue(observations, "roots"), native.rootItems);
      assert.equal(roots.some(row => guid(row.Id) === id(10)), false, 'the native repository skips unknown types');
      for (const page of native.pages) {
        const parent = native.rows.find((row: { Id: unknown }) => guid(row.Id) === id(page.sample.Parent));
        const query = buildPostgresCollectionMoviePageQuery(db, parent, { StartIndex: page.sample.Start, Limit: page.sample.Limit });
        if (page.failure) {
          assert.equal(page.sample.Parent, 22, 'the captured failure is explicit null PhysicalFolderIds');
          let failure: { name: ReturnType<typeof failureProperty>; code: ReturnType<typeof failureProperty>; message: ReturnType<typeof failureProperty> } | undefined;
          try { await db.client.query(query); } catch (error) { failure = { name: failureProperty(error, 'name'), code: failureProperty(error, 'code'), message: failureProperty(error, 'message') }; }
          observations.pages.push({ sample: page.sample, failure });
          assert.ok(failure, page.sample.Name);
          continue;
        }
        const rows = (await db.client.query(query)).rows.map(decodeRow);
        const projected = rows.map(({ Ordinal, ...row }) => ({ ...row, Id: guid(row.Id),
          PrimaryVersionId: row.PrimaryVersionId == null ? null : guid(row.PrimaryVersionId) }));
        observations.pages.push({ sample: page.sample, rows: projected, raw: rows });
        assert.deepEqual(projected, page.rows, page.sample.Name);
        assert.deepEqual(rows.map(row => Number(row.Ordinal)), rows.map((_, index) => index + 1), 'ordinals are page local');
      }
      const boxes = (await db.client.query(buildPostgresCollectionBoxSetQuery(db))).rows.map(decodeRow);
      (observations as typeof observations & { boxes: Array<{ Id: string; }> }).boxes = boxes.map(({ Ordinal, ...row }) => ({ ...row, Id: guid(row.Id) }));
      assert.deepEqual(fixtureValue(observations, "boxes"), native.boxes);
    });
    (observations as typeof observations & { after: unknown }).after = await snapshot();
    assert.deepEqual(fixtureValue(observations, "after"), before);
  } finally { await recordCollectionCandidate('query-results', observations); }
});

test('postgres: Collection source retains page gates and projects only bounded rows at library scale', async t => {
  const { native } = await currentCollectionSource();
  const database = await createPostgresTestDatabase(t, 'collection_size');
  const root = inputRow('BaseItems', native.rows.find((row: { Id: unknown }) => guid(row.Id) === id(1)));
  const parent = inputRow('BaseItems', native.rows.find((row: { Id: unknown }) => guid(row.Id) === id(5)));
  await database.insertBatch('BaseItems', [root, parent]);
  const movie = inputRow('BaseItems', native.rows.find((row: { Id: unknown }) => guid(row.Id) === id(10000)));
  await database.withConnection(async db => {
    const items = `${q(db.schemaName)}.${q('BaseItems')}`, ancestors = `${q(db.schemaName)}.${q('AncestorIds')}`;
    await db.client.query({ text: `INSERT INTO ${items} SELECT selected.* FROM generate_series(1, 20000) number
      CROSS JOIN LATERAL jsonb_populate_record(NULL::${items}, $1::jsonb || jsonb_build_object(
        'Id', '\\x' || encode(convert_to($2 || lpad(number::text, 12, '0'), 'UTF8'), 'hex'),
        'Name', '\\x' || encode(convert_to('Scale ' || number, 'UTF8'), 'hex'),
        'SortName', '\\x' || encode(convert_to(lpad(number::text, 12, '0'), 'UTF8'), 'hex'),
        'Data', '\\x' || encode(convert_to(CASE WHEN number <= 1000 THEN '{"TmdbCollectionName":""}' ELSE '{"TmdbCollectionName":"Scale"}' END, 'UTF8'), 'hex'))) selected`,
      values: [JSON.stringify(byteaJsonRow('BaseItems', movie)), 'cb220000-0000-0000-0000-'] });
    await db.client.query({ text: `INSERT INTO ${ancestors} SELECT "Id", $1 FROM ${items}
      WHERE substring("Id" FROM 1 FOR 8) = $2`, values: [nativeTextBytes(parent.Id), nativeTextBytes('cb220000')] });
    const run = db.client.query.bind(db.client); let maximumRows = 0;
    db.client.query = async <Row extends object>(...args: PostgresQueryArguments) => { const result = await run<Row>(...args); maximumRows = Math.max(maximumRows, result.rows.length); return result; };
    const pages: Array<{ StartIndex: number; counts: import('../../src/database/postgres-contracts.js').PostgresRow }> = [];
    try {
      for (const StartIndex of [0, 1000, 20000] as const) {
        const query = buildPostgresCollectionMoviePageQuery(db, { ...parent, Id: fixtureString(parent, 'Id') }, { StartIndex, Limit: 1000 });
        await db.client.query({ text: `CREATE TEMP TABLE collection_scale_page AS ${query.text}`, values: query.values });
        const [counts] = (await db.client.query(`SELECT count(*) AS "Rows", count(*) FILTER
          (WHERE "CollectionName" IS NOT NULL AND octet_length("CollectionName") > 0 AND "PrimaryVersionId" IS NULL) AS "Members"
          FROM collection_scale_page`)).rows;
        pages.push({ StartIndex, counts });
        assert.equal(Number(counts.Rows), StartIndex === 20000 ? 0 : 1000);
        assert.equal(Number(counts.Members), StartIndex === 1000 ? 1000 : 0);
        await db.client.query('DROP TABLE collection_scale_page');
      }
      assert.equal(maximumRows, 1, 'the native page and its gates stay in SQL; Node receives one count row');
    } finally { db.client.query = run; await recordCollectionCandidate('scale', { pages, maximumRows }); }
  });
});
