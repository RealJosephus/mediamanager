import { fixtureField, fixtureValue } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { BinaryLike } from 'node:crypto';
import { testFileSystem } from '../storage/plugin-files.ts';
import { attachLibraryNavigation, closeLibraryNavigation } from './navigation-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { tableDefinition, quoteIdentifier } from '../../src/database/model.js';
import { LibraryService } from '../../src/library/library-service.js';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { projectItemBody } from '../helpers/http-body-projection.ts';

const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const bytes = await readFile(new URL('./fixtures/resume-query-scope/parent-access.json', import.meta.url));
const fixture: typeof import('./fixtures/resume-query-scope/parent-access.json') = JSON.parse(bytes.toString('utf8'));
const key = (value: unknown) => String(value).replaceAll('-', '').toLowerCase();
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
  ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([name, entry]) => [name, normalize(entry)] as const)) : value;
const stable = (value: ArrayLike<unknown> | { [s: string]: unknown; }) => JSON.stringify(normalize(value), (_, entry) => typeof entry === 'bigint' ? entry.toString() : entry);
const observedNativeServerId = '416cfae20a6b4e638e02a01114c7c4b5';
const responseContract = (record: { body?: unknown; status: number }, native: boolean) => ({ ...record, ...(Object.hasOwn(record, 'body') && {
  body: projectItemBody(record.body, { status: record.status,
    serverId: native ? observedNativeServerId : 'resume-scope-fixture', serverToken: '$server', date: value => value }),
}) });

test('Resume parent fixture retains complete native errors, empty Guid and post-DTO repository counts', () => {
  assert.equal(sha(bytes), 'ad0eb81e06a4a6aaecb1cb982c879f17fdf0fba258ab0f82173af220ff7851ae');
  assert.equal(fixture.nativeVerified, true); assert.equal(fixture.phaseAcceptance, false);
  assert.equal(fixture.native.length, 17); assert.equal(fixture.actualUserAndViews.length, 6);
  assert.equal(fixture.actualConfigurationUpdates.length, 0); assert.equal(fixture.seed.BaseItems.length, 27); assert.equal(fixture.seed.UserData.length, 13);
  assert.equal(fixture.provenance.passed, true); assert.equal(fixture.provenance.cases, 17);
  assert.equal(fixture.provenance.dllSha256, '31236d2a520e52ab2130742515a552980b0edbde4cfe8da124c0a0cd87c9046c');
  assert.deepEqual(fixture.provenance.processResult, { code: 0, signal: null }); assert.equal(fixture.provenance.portAvailable, true);
  assert.equal(sha(fixture.provenance.executedRecorderSource), fixture.provenance.recorderSha256);
  assert.equal(sha(fixture.provenance.exactInputSource), fixture.provenance.fixtureSha256);
  assert.deepEqual(JSON.parse(fixture.provenance.exactInputSource), fixture.input);
  assert.equal(fixture.provenance.nativeRuntimeBindings.length, 230);
  assert.equal(fixture.nativeState.tables.length, 12); assert.equal(fixture.nativeState.filesystemDomains.length, 4);
  assert.deepEqual(fixture.nativeState.before.database.foreignKeyCheck, []);
  assert.equal(sha(JSON.stringify(fixture.nativeState.before)), fixture.nativeState.beforeSha256);
  assert.equal(fixture.nativeState.afterReadsSha256, fixture.nativeState.beforeSha256);
  assert.equal(fixture.nativeState.afterShutdownSha256, fixture.nativeState.beforeSha256);
  const databaseHash = sha(JSON.stringify(fixture.nativeState.before.database));
  const filesystemHash = sha(JSON.stringify(fixture.nativeState.before.filesystem));
  assert.equal(fixture.nativeState.endpoints.length, 17);
  for (const endpoint of fixture.nativeState.endpoints) {
    assert.equal(endpoint.databaseSha256, databaseHash); assert.equal(endpoint.filesystemSha256, filesystemHash);
  }
  for (const name of ['parent-only-blocked-physical-A', 'parent-only-blocked-no-count']) for (const endpoint of ['resume', 'resume-legacy']) {
    const record = fixture.native.find(row => row.name === name && row.endpoint === endpoint);
    assert.equal(record!.response.status, 200); assert.equal(fixtureValue(record, "response", "bodyJson", "TotalRecordCount"), 6);
    assert.deepEqual(((fixtureValue(record, "response", "bodyJson", "Items") as Record<string, unknown>[]) as Array<{ Name: unknown }>).map((item: { Name: unknown }) => item.Name), ['Stale parentB-topA-ancA', 'Stale parentB-topB-ancA', 'Stale parentNULL-topNULL-ancA']);
  }
  assert.equal(fixture.native.find(row => row.name === 'empty-parent' && row.endpoint === 'items')!.response.status, 400);
  for (const endpoint of ['resume', 'resume-legacy']) {
    const record = fixture.native.find(row => row.name === 'empty-parent' && row.endpoint === endpoint);
    assert.equal(record!.response.status, 200); assert.equal(fixtureValue(record, "response", "bodyJson", "TotalRecordCount"), 10); assert.equal(fixtureValue(record, "response", "bodyJson", "Items", "length"), 10);
  }
  for (const update of fixture.actualConfigurationUpdates) {
    assert.equal(fixtureValue(update, "status"), 204);
    const readback = fixture.actualUserAndViews.find(row => row.name === fixtureValue(update, "name"));
    assert.deepEqual(readback!.user.bodyJson.Configuration.LatestItemsExcludes.map(key).sort(), (fixtureValue(update, "configuration", "LatestItemsExcludes") as unknown[]).map(key).sort());
    assert.ok((fixtureValue(update, "configuration", "LatestItemsExcludes", "length") as number) > 0);
    for (const endpoint of ['resume', 'resume-legacy']) {
      const record = fixture.native.find(row => row.name === fixtureValue(update, "name") && row.endpoint === endpoint);
      assert.equal(record!.response.status, 200); assert.equal(fixtureValue(record, "response", "bodyJson", "TotalRecordCount"), 0); assert.deepEqual(fixtureValue(record, "response", "bodyJson", "Items"), []);
    }
  }
});

for (const dialect of ['postgres']) test(`${dialect}: Resume parent routes preserve native status, complete DTO membership and repository counts`, {
  skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async () => {
  const schema = `resume_parent_${process.pid}_${randomBytes(4).toString('hex')}`;
  const connectionString = process.env.MEDIAMANAGER_TEST_POSTGRES;
  const db = await PostgresDatabase.open({ connectionString, schema, create: true });
  const records = [], differences = [], snapshots = {} as { before?: ArrayLike<unknown> | { [s: string]: unknown; }; after?: unknown };
  const cleanup = { databaseClosed: false, schemasRemoved: false, closeProbe: false };
  let library: InstanceType<typeof LibraryService> | undefined;
  try {
    const userId = fixture.seed.UserData[0].UserId;
    assert.equal(key(userId), key(fixture.input.userId));
    await db.insert('Users', { ...empty('Users'), Id: userId, Username: 'Resume scope fixture', NormalizedUsername: 'RESUME SCOPE FIXTURE', InternalId: 1 });
    await db.transaction(async transaction => {
      await transaction.client.query('SET CONSTRAINTS ALL DEFERRED');
      for (const row of fixture.seed.BaseItems) {
        await transaction.insert('BaseItems', adapt('BaseItems', row));
      }
    }, { isolation: 'read-committed' });
    for (const table of fixture.nativeState.tables.filter((table) => table !== 'BaseItems')) for (const row of fixture.seed[(table as keyof typeof fixture.seed)]) await db.insert(table, adapt(table, row));
    const snapshot = async () => Object.fromEntries(await Promise.all(fixture.nativeState.tables.map(async table => [table, await db.rows(table)])));
    snapshots.before = await snapshot();
    library = new LibraryService({fileSystem: testFileSystem,  store: new DomainStore<PostgresDatabase>(db), serverId: 'resume-scope-fixture',
      configuration: { EnableGroupingMoviesIntoCollections: false, EnableGroupingShowsIntoCollections: false } });
    await attachLibraryNavigation(library);
    for (const expected of fixture.native) {
      const readback = fixture.actualUserAndViews.find(row => row.name === expected.name)!.user.bodyJson;
      const rating = fixtureField(readback.Policy, 'MaxParentalRating'), subrating = fixtureField(readback.Policy, 'MaxParentalSubRating');
      assert.ok(rating == null || typeof rating === 'number');
      assert.ok(subrating == null || typeof subrating === 'number');
      const user = { ...readback, Username: readback.Name, Id: userId, MaxParentalRatingScore: rating, MaxParentalRatingSubScore: subrating };
      const query = Object.fromEntries(new URL(expected.route, 'http://localhost').searchParams);
      let actual: { body?: unknown; bodyText?: string; status: number };
      try { actual = { status: 200, body: parseLosslessJson(stringifyNativeJson(await (expected.endpoint === 'items'
        ? library.queryItems(query, { user }) : library.queryResumeItems(query, { user })))!) }; }
      catch (error) {
        const status = failureProperty(error, 'status') ?? 500;
        assert.ok(typeof status === 'number');
        actual = { status, ...(status === 401 ? { body: failureProperty(error, 'message') } : { bodyText: 'Error processing request.' }) };
      }
      const wanted = { status: expected.response.status, ...(expected.response.bodyJson !== undefined ? { body: expected.response.bodyJson } : { bodyText: expected.response.bodyText }) };
      const stateAfter = await snapshot();
      const row = { name: expected.name, endpoint: expected.endpoint, route: expected.route, actual, expected: wanted,
        matched: stable(responseContract(actual, false)) === stable(responseContract(wanted, true)), stateUnchanged: stable(stateAfter) === stable(snapshots.before!) };
      records.push(row); if (!row.matched || !row.stateUnchanged) differences.push(row);
    }
    snapshots.after = await snapshot();
  } finally {
    await closeLibraryNavigation(library!);
    await db.client.query('DROP SCHEMA ' + quoteIdentifier(db.schemaName) + ' CASCADE');
    await db.client.query('DROP SCHEMA ' + quoteIdentifier(db.controlSchema) + ' CASCADE');
    cleanup.schemasRemoved = (await db.client.query('SELECT nspname FROM pg_namespace WHERE nspname=ANY($1::text[])', [[db.schemaName, db.controlSchema]])).rows.length === 0;
    await db.close(); cleanup.databaseClosed = true;
    try { await db.client.query('SELECT 1'); }
    catch { cleanup.closeProbe = true; }
  }
  const evidence = process.env.MEDIAMANAGER_RESUME_PARENT_EVIDENCE;
  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await writeFile(path.join(evidence, `${dialect}.json`), JSON.stringify({ schema, fixtureSha256: sha(bytes), records, differences, snapshots, cleanup,
      phaseAcceptance: false }, (_, entry) => typeof entry === 'bigint' ? entry.toString() : entry, 2) + '\n');
  }
  assert.equal(records.length, 17); assert.deepEqual(differences, []);
  assert.equal(cleanup.schemasRemoved, true); assert.equal(cleanup.databaseClosed, true); assert.equal(cleanup.closeProbe, true);
});
