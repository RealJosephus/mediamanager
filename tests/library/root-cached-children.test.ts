import { fixtureField, fixtureValue } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { testFileSystem } from '../storage/plugin-files.ts';
import { attachLibraryNavigation, closeLibraryNavigation } from './navigation-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, mkdir, writeFile, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { tableDefinition, quoteIdentifier } from '../../src/database/model.js';
import { LibraryService } from '../../src/library/library-service.js';
import { stringifyNativeJson } from '../../src/core/json.js';
import { expandStatePath } from './fixture-state-path.ts';
import { projectItemBody } from '../helpers/http-body-projection.ts';

type NativeRootFixture = typeof import('./fixtures/root-cached-children/native.json') | typeof import('./fixtures/root-cached-children/native-virtual-controls.json');
const fixtures: NativeRootFixture[] = [];
for (const [filename, sha256, items] of [['native.json', '1f8dc1d59020c9a62a82c53befbc345c4af782ed4695653347626eb916a10c27', 22], ['native-virtual-controls.json', '1dca856c6066d5b3d88a19350d4783d72061e15e481611c7a0fa6bb36a6cb3dd', 26]] satisfies [unknown, unknown, unknown][]) {
  const bytes = await readFile(new URL('./fixtures/root-cached-children/' + filename, import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256);
  const fixture: NativeRootFixture = JSON.parse(bytes.toString('utf8')); fixtures.push(fixture);
  assert.equal(fixture.nativeVerified, true); assert.equal(fixture.phaseAcceptance, false);
  assert.equal(fixture.native.length, 24); assert.equal(fixture.actualUserAndViews.length, 12); assert.equal(fixture.seed.BaseItems.length, items);
  assert.equal(fixture.provenance.passed, true); assert.deepEqual(fixture.provenance.processResult, { code: 0, signal: null });
  assert.equal(fixture.provenance.portAvailable, true); assert.equal(fixture.provenance.dllSha256, '31236d2a520e52ab2130742515a552980b0edbde4cfe8da124c0a0cd87c9046c');
  for (const row of fixture.actualUserAndViews) {
    const intended = fixture.input.cases.find((testCase) => testCase.name === row.name)!.policy;
    assert.equal(row.user.status, 200); assert.equal(row.views.status, 200);
    assert.equal(row.user.bodyJson.Policy.EnableAllFolders, intended.EnableAllFolders);
    assert.deepEqual(row.user.bodyJson.Policy.EnabledFolders.map((id: string) => id.replaceAll('-', '').toLowerCase()).sort(), intended.EnabledFolders.map((id: string) => id.replaceAll('-', '').toLowerCase()).sort());
    assert.deepEqual(row.user.bodyJson.Policy.BlockedMediaFolders, []);
  }
  for (const stage of fixture.audit.stages.concat(fixture.audit.endpoints)) {
    assert.ok(stage.tables.every((table) => table.unchanged)); assert.ok(stage.filesystem.every((domain) => domain.unchanged)); assert.deepEqual(stage.foreignKeyCheck, []);
  }
}

const columns = (table: string) => tableDefinition(table).columns.filter(column => !column.generated);
const empty = (table: string) => Object.fromEntries(columns(table).map(column => [column.name, column.nullable ? null : column.clrType === 'bool' ? false
  : column.type === 'TEXT' ? '' : column.clrType === 'long' || column.clrType === 'uint' ? 0n : 0] as const));
function adapt(table: string, row: Record<string, unknown>) {
  const values: Record<string, unknown> = empty(table);
  for (const column of columns(table)) {
    if (!Object.hasOwn(row, column.name)) continue;
    const value = row[column.name];
    if (value == null) values[column.name] = null;
    else if (column.clrType === 'bool') values[column.name] = Boolean(value);
    else if (column.clrType === 'long' || column.clrType === 'uint') {
      assert.ok(typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean');
      values[column.name] = BigInt(value);
    } else values[column.name] = value;
  }
  return values;
}
const normalize = (value: unknown): unknown => Array.isArray(value) ? value.map(normalize) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => [key, normalize(entry)] as const)) : value;
const stable = (value: ArrayLike<unknown> | { [s: string]: unknown; }) => JSON.stringify(normalize(value));
const candidateServerId = 'candidate-search-audit';

for (const dialect of ['postgres'] as const) test(`${dialect}: 48 complete cached-root and virtual-root DTO responses match native`, {
  skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async () => {
  const schema = `root_cached_${process.pid}_${randomBytes(4).toString('hex')}`;
  const db = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
  const cases = [], differences = [], cleanup = { databaseClosed: false, schemasRemoved: false, closeProbe: false };
  const seedReadback: Array<{ nativeInputSha256: unknown; before: Record<string, unknown>; after: Record<string, unknown>; unchanged: boolean; libraryClosed: boolean }> = [], runtimes: Array<string> = [];
  try {
    for (const run of fixtures) {
      const observedNativeServerId = fixtureField(run.native.flatMap<unknown>(record => record.response.bodyJson?.Items ?? [])
        .find((item) => typeof fixtureValue(item, "Id") === 'string' && typeof fixtureValue(item, "Type") === 'string'), 'ServerId');
      assert.equal(typeof observedNativeServerId, 'string');
      for (const table of ['PeopleBaseItemMap', 'Peoples', 'ItemValuesMap', 'ItemValues', 'AncestorIds', 'BaseItems', 'Users']) {
        await db.client.query('DELETE FROM ' + quoteIdentifier(table));
      }
      await db.insert('Users', { ...empty('Users'), Id: run.input.userId, Username: 'Search audit', NormalizedUsername: 'SEARCH AUDIT', InternalId: 1 });
      // The fixture preserves actual native table rows. Deferred parent keys
      // permit this recorded insertion order without replacing the root graph.
      await db.transaction(async transaction => {
        await transaction.client.query('SET CONSTRAINTS ALL DEFERRED');
        for (const source of run.seed.BaseItems) {
          const row = { ...source };
          for (const macro of ['%AppDataPath%', '%MetadataPath%'] as const) row.Path = expandStatePath(fixtureValue(row, "Path"), macro, macro);
          await transaction.insert('BaseItems', adapt('BaseItems', row));
        }
      });
      for (const table of ['AncestorIds', 'ItemValues', 'ItemValuesMap', 'Peoples', 'PeopleBaseItemMap'] as const) {
        for (const row of run.seed[table]) await db.insert(table, adapt(table, row));
      }
      const before: Partial<Record<string, import('../../src/database/postgres-contracts.js').PostgresRow[]>> = {};
      for (const table of ['BaseItems', 'AncestorIds', 'ItemValues', 'ItemValuesMap', 'Peoples', 'PeopleBaseItemMap']) before[table] = await db.rows(table);
      const runtime = await mkdtemp(path.join(tmpdir(), 'mm-root-cached-')); runtimes.push(runtime);
      const library = new LibraryService({fileSystem: testFileSystem,  store: new DomainStore<PostgresDatabase>(db), serverId: candidateServerId, programDataPath: runtime,
        configuration: { EnableGroupingMoviesIntoCollections: false, EnableGroupingShowsIntoCollections: false } });
      await attachLibraryNavigation(library);
      try {
      for (const expected of run.native) {
        const readback = run.actualUserAndViews.find((row) => row.name === expected.name)!.user.bodyJson;
        const rating = fixtureField(readback.Policy, 'MaxParentalRating'), subrating = fixtureField(readback.Policy, 'MaxParentalSubRating');
        assert.ok(rating == null || typeof rating === 'number');
        assert.ok(subrating == null || typeof subrating === 'number');
        const user = { ...readback, MaxParentalRatingScore: rating, MaxParentalRatingSubScore: subrating };
        const query = Object.fromEntries(new URL(expected.route, 'http://localhost').searchParams);
        let actual;
        try { actual = { status: 200, body: JSON.parse(stringifyNativeJson(await (expected.endpoint.startsWith('views') ? library.getViews({ userId: run.input.userId, includeHidden: true }, { user }) : library.queryItems(query, { user })))!) }; }
        catch (error) { actual = { status: failureProperty(error, 'status') ?? 500, error: { name: failureProperty(error, 'name'), message: failureProperty(error, 'message') } }; }
        const wanted = { status: expected.response.status, body: expected.response.bodyJson };
        const row = { nativeInputSha256: run.provenance.fixtureSha256, name: expected.name, endpoint: expected.endpoint, route: expected.route, actual, expected: wanted };
        cases.push(row);
        const comparable = Object.hasOwn(actual, 'body') ? { ...actual, body: projectItemBody(actual.body,
          { serverId: candidateServerId, serverToken: (observedNativeServerId as string), date: value => value }) } : actual;
        if (stable(comparable) !== stable(wanted)) differences.push(row);
      }
      } finally { await closeLibraryNavigation(library); }
      const after: Partial<Record<string, import('../../src/database/postgres-contracts.js').PostgresRow[]>> = {}; for (const table of Object.keys(before)) after[table] = await db.rows(table);
      assert.deepEqual(after, before, 'Candidate reads preserve the raw recorded seed');
      seedReadback.push({ nativeInputSha256: run.provenance.fixtureSha256, before, after, unchanged: true, libraryClosed: true });
    }
  } finally {
    await db.client.query('DROP SCHEMA ' + quoteIdentifier(db.schemaName) + ' CASCADE');
    await db.client.query('DROP SCHEMA ' + quoteIdentifier(db.controlSchema) + ' CASCADE');
    cleanup.schemasRemoved = (await db.client.query('SELECT nspname FROM pg_namespace WHERE nspname=ANY($1::text[])', [[db.schemaName, db.controlSchema]])).rows.length === 0;
    await db.close(); cleanup.databaseClosed = true;
    try {
      await db.client.query('SELECT 1');
    } catch (error) { cleanup.closeProbe = /not open|closed/i.test((failureProperty(error, 'message') as string)); }
    if (process.env.MEDIAMANAGER_ROOT_CACHED_ARTIFACT_DIR) {
      const directory = path.resolve(process.env.MEDIAMANAGER_ROOT_CACHED_ARTIFACT_DIR);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, dialect + '.json'), JSON.stringify({ phaseAcceptance: false, dialect, schema, cases, differences, seedReadback, runtimes, cleanup,
        boundary: 'Actual database service and native serializer replay complete DTO/status. Native recorded policy/view inputs and raw built-in Playlists row are supplied; an independent runtime program data path expands its recorded %AppDataPath% placeholder and derives the same portable native ID; candidate HTTP transport, authentication and legacy routing are not invoked.' }, (_, value) => typeof value === 'bigint' ? value.toString() : value, 2) + '\n');
    }
  }
  assert.deepEqual(cleanup, { databaseClosed: true, schemasRemoved: true, closeProbe: true });
  assert.equal(cases.length, 48);
  assert.deepEqual(differences, []);
});
