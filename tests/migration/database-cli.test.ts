import { testDouble } from '../helpers/test-double.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { PortableMount, PortableMountContract } from '../../src/storage/portable-mount-contract.js';
import type { DatabaseOpenOptions } from '../../src/database/postgres.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync, backup } from 'node:sqlite';
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { quoteIdentifier as q } from '../../src/database/model.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import {
  databaseDigest,
  pinnedNativeSqliteMigrationHistory,
  pinnedNativeSqliteSchemaFingerprint,
  postgresCommitOutcomeUnknownCode,
} from '../../src/migration/database-transfer.js';
import { importJellyfinSqlite, runImportJellyfinCli } from '../../tools/database/import-jellyfin.ts';
import { exportJellyfinSqlite, runExportJellyfinCli } from '../../tools/database/export-jellyfin.ts';
import { runEmby } from '../../tools/database/emby.ts';
import { captureSkipperData } from '../../tools/database/intro-skipper-data.ts';
import { skipperProvider } from '../../src/migration/intro-skipper.js';
import { createPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';
import { exchangeFixture, exchangeId, stoppedEmby, withCatalog } from './emby-exchange-fixture.ts';
import { toBlob } from '../../src/migration/emby/format.js';
import { exchangeMetadataRoot } from '../../src/migration/emby/assets.js';
import { createLockedSqliteSnapshot, databaseCliExitCodes, DatabaseCliError } from '../../tools/database/cli-common.ts';
import { currentNativeSqliteInputs } from '../../tools/validation/current-native-sqlite-inputs.ts';

const instanceBinding = {
  serverId: '0123456789abcdef0123456789abcdef',
  originIdentityDigest: '0123456789abcdef'.repeat(4),
};
const sourceContract: { mounts: (PortableMount & { baseUrl?: string })[] } = {
  mounts: [{
    mountId: 'movies-main',
    identityRoot: 'Z:\\Media',
    accessRoot: '/vfs/movies',
    pathStyle: 'windows',
    caseSensitive: false,
    returnPolicy: 'required',
  }],
};
const targetContract: PortableMountContract = {
  mounts: [{
    mountId: 'movies-main',
    identityRoot: '/srv/jellyfin/media',
    accessRoot: '/vfs/movies',
    pathStyle: 'posix',
    caseSensitive: true,
    returnPolicy: 'required',
  }],
};
const migrationResult = {
  nativeSchemaFingerprint: 'a'.repeat(64),
  migrationHistory: [{ MigrationId: 'one', ProductVersion: '1' }],
  tables: [{ name: 'BaseItems', rows: 1, sha256: 'b'.repeat(64) }],
  sqliteSequence: [],
  verified: true as const,
};

async function createInputs() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-database-cli-'));
  const source = path.join(directory, 'jellyfin.db');
  const bindingFile = path.join(directory, 'binding.json');
  const contract = path.join(directory, 'mounts.json');
  const target = path.join(directory, 'target-mounts.json');
  await Promise.all([
    writeFile(source, ''),
    writeFile(bindingFile, JSON.stringify(instanceBinding)),
    writeFile(contract, JSON.stringify(sourceContract)),
    writeFile(target, JSON.stringify(targetContract)),
  ]);
  return { directory, source, bindingFile, contract, target, output: path.join(directory, 'returned.db') };
}

function importArguments(input: { directory: string; source: string; bindingFile: string; contract: string; target: string; output: string; }, connection = ['--postgres-url-env', 'TEST_DATABASE_URL']) {
  return [
    '--source', input.source,
    ...connection,
    '--schema', 'jellyfin_cli_test',
    '--instance-binding', input.bindingFile,
    '--mount-contract', input.contract,
  ];
}

function exportArguments<Entry>(input: { directory: string; source: string; bindingFile: string; contract: string; target: string; output: string; }, extra: Iterable<Entry> = [], connection = ['--postgres-url-env', 'TEST_DATABASE_URL']) {
  return [
    ...connection,
    '--schema', 'jellyfin_cli_test',
    '--output', input.output,
    ...extra,
  ];
}

function fakeSource(events: string[] = []) {
  return testDouble<SqliteDatabase>({
    schema: { ddl: [], fingerprint: 'source', history: [], sqliteSequence: [] },
    close() { events.push('source:close'); },
  });
}

function passthroughSnapshot<Value>(filename: Value) {
  return {
    filename,
    async assertUnchanged() {},
    async close() {},
  };
}

function stringWriter() {
  let value = '';
  return { stream: { write(chunk: unknown) { value += chunk; } }, read: () => value };
}

test('SQLite import snapshots hold a write barrier and remain stable after the source changes', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-import-snapshot-test-'));
  const sourceFilename = path.join(directory, 'source.db');
  const source = new DatabaseSync(sourceFilename);
  source.exec('CREATE TABLE values_table (value INTEGER NOT NULL); INSERT INTO values_table VALUES (1)');
  const sourceBytes = await readFile(sourceFilename);
  let snapshot: Awaited<ReturnType<typeof createLockedSqliteSnapshot>> | undefined;
  try {
    snapshot = await createLockedSqliteSnapshot(sourceFilename, {
      busyTimeoutMs: 0,
      async backupDatabase(reader, destination) {
        const competingWriter = new DatabaseSync(sourceFilename);
        try {
          competingWriter.exec('PRAGMA busy_timeout = 0');
          assert.throws(() => competingWriter.exec('BEGIN IMMEDIATE'), /locked/iu);
        } finally { competingWriter.close(); }
        await backup(reader, destination);
      },
    });
    assert.deepEqual(await readFile(sourceFilename), sourceBytes);
    source.exec('UPDATE values_table SET value = 2');
    await snapshot.assertUnchanged();
    const captured = new DatabaseSync(snapshot.filename, { readOnly: true });
    try { assert.equal(captured.prepare('SELECT value FROM values_table').get()!.value, 1); }
    finally { captured.close(); }
    const privateFilename = snapshot.filename;
    await snapshot.close();
    await assert.rejects(access(privateFilename), error => failureProperty(error, 'code') === 'ENOENT');
  } finally {
    try { await snapshot?.close(); } catch {}
    source.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Intro Skipper inspection and capture both read the snapshot with the same SQLite settings', {
  skip: !postgresTestConnectionString,
}, async t => {
  const database = await createPostgresTestDatabase(t, 'skipper_capture');
  await database.writeInstanceBinding(instanceBinding);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-skipper-capture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const name = 'introskipper.db', file = path.join(dir, name);
  const source = new DatabaseSync(file);
  try {
    source.exec('CREATE TABLE DbSegment(ItemId TEXT, Type INTEGER, Start REAL, End REAL)');
    source.prepare('INSERT INTO DbSegment VALUES(?,?,?,?)').run(instanceBinding.serverId, 0, 1.5, 4.125);
  } finally { source.close(); }
  const snapshot = await createLockedSqliteSnapshot(file);
  try {
    const connections = new Map(), prepare = DatabaseSync.prototype.prepare;
    t.mock.method(DatabaseSync.prototype, 'prepare', function (this: typeof DatabaseSync.prototype, statement: Parameters<(typeof DatabaseSync.prototype)['prepare']>[0], ...args: Parameters<typeof prepare> extends [unknown, ...infer Rest] ? Rest : never) {
      if (statement === 'PRAGMA main.table_info(Segments)' && !connections.has(this)) {
        connections.set(this, [prepare.call(this, 'PRAGMA trusted_schema').get()!.trusted_schema,
          prepare.call(this, 'PRAGMA query_only').get()!.query_only]);
      }
      return prepare.call(this, statement, ...args);
    });
    assert.deepEqual(await captureSkipperData(database, [{ name, snapshot }]), [name]);
    assert.deepEqual([...connections.values()], [[0, 1], [0, 1]]);
    const segments = await database.client.query(`SELECT start_ticks::text, end_ticks::text FROM ${q(database.controlSchema)}.intro_skipper_segments`);
    assert.deepEqual(segments.rows, [{ start_ticks: '15000000', end_ticks: '41250000' }]);
  } finally { await snapshot.close(); }
});

test('legacy Intro Skipper capture preserves published IDs across GUID spellings, raw text bytes, and duplicate intervals without PK conflict', {
  skip: !postgresTestConnectionString,
}, async t => {
  const database = await createPostgresTestDatabase(t, 'skipper_legacy_dup');
  await database.writeInstanceBinding(instanceBinding);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-skipper-legacy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const itemGuid = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
  const publishedIntroA = '11111111-1111-1111-1111-111111111111';
  const publishedIntroB = '22222222-2222-2222-2222-222222222222';
  const publishedCommercial = '33333333-3333-3333-3333-333333333333';
  const foreignWithNul = '44444444-4444-4444-4444-444444444444';
  // Publish with mixed GUID spellings for ItemId and SegmentProviderId, duplicate published rows
  // for the same interval, and a foreign row containing raw NUL bytes in text columns.
  await database.insertBatch('MediaSegments', [
    { Id: publishedIntroA, ItemId: itemGuid.replaceAll('-', '').toLowerCase(), Type: 5, StartTicks: 10000000n, EndTicks: 50000000n, SegmentProviderId: skipperProvider.replaceAll('-', '').toUpperCase() },
    { Id: publishedIntroB, ItemId: itemGuid.toLowerCase(), Type: 5, StartTicks: 10000000n, EndTicks: 50000000n, SegmentProviderId: skipperProvider },
    { Id: publishedCommercial, ItemId: itemGuid.toLowerCase(), Type: 1, StartTicks: 60000000n, EndTicks: 70000000n, SegmentProviderId: skipperProvider.toLowerCase() },
    { Id: foreignWithNul, ItemId: `${itemGuid}\0raw`, Type: 5, StartTicks: 10000000n, EndTicks: 50000000n, SegmentProviderId: 'other\0provider' },
  ]);
  const name = 'introskipper.db', file = path.join(dir, name);
  const source = new DatabaseSync(file);
  try {
    source.exec('CREATE TABLE DbSegment(ItemId TEXT, Type INTEGER, Start REAL, End REAL)');
    // Native Type 0 maps to MediaSegmentType 5 (Intro); Type 4 maps to 1 (Commercial).
    // Duplicate identical intervals are deduplicated by active filtering and primary-key conflict handling.
    source.prepare('INSERT INTO DbSegment VALUES(?,?,?,?)').run(itemGuid, 0, 1.0, 5.0);
    source.prepare('INSERT INTO DbSegment VALUES(?,?,?,?)').run(itemGuid, 0, 1.0, 5.0);
    source.prepare('INSERT INTO DbSegment VALUES(?,?,?,?)').run(itemGuid, 4, 6.0, 7.0);
    source.prepare('INSERT INTO DbSegment VALUES(?,?,?,?)').run(itemGuid, 4, 6.0, 7.0);
  } finally { source.close(); }
  const snapshot = await createLockedSqliteSnapshot(file);
  try {
    assert.deepEqual(await captureSkipperData(database, [{ name, snapshot }]), [name]);
    const rows = (await database.client.query<{ id: string }>(
      `SELECT convert_from(id, 'UTF8') AS id FROM ${q(database.controlSchema)}.intro_skipper_segments ORDER BY position`,
    )).rows;
    assert.deepEqual(rows.map(row => row.id), [publishedIntroA, publishedCommercial]);
  } finally { await snapshot.close(); }
});

test('SQLite import snapshot creation fails closed when another writer owns the reservation', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-import-snapshot-lock-test-'));
  const sourceFilename = path.join(directory, 'source.db');
  const writer = new DatabaseSync(sourceFilename);
  writer.exec('CREATE TABLE values_table (value INTEGER NOT NULL); BEGIN IMMEDIATE');
  try {
    await assert.rejects(createLockedSqliteSnapshot(sourceFilename, { busyTimeoutMs: 0 }),
      /write barrier could not be acquired/iu);
  } finally {
    writer.exec('ROLLBACK');
    writer.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('import CLI requires explicit inputs and passes canonical binding and mount contract to one atomic transfer', async () => {
  const input = await createInputs();
  const events: string[] = [];
  let openedOptions, transferredOptions;
  const target = testDouble<PostgresDatabase>({ async close() { events.push('target:close'); } });
  try {
    const result = await importJellyfinSqlite(importArguments(input), testDouble<NonNullable<Parameters<typeof importJellyfinSqlite>[1]>>({
      environment: { TEST_DATABASE_URL: 'postgresql://user:secret@database.invalid/media' },
      createSourceSnapshot: passthroughSnapshot,
      createSource(filename, options) {
        assert.equal(filename, path.resolve(input.source));
        assert.deepEqual(options, { readOnly: true, requireMigrationHistory: true });
        events.push('source:open');
        return fakeSource(events);
      },
      assertEnvelope(envelope: { fingerprint: unknown; }) {
        assert.equal(envelope.fingerprint, pinnedNativeSqliteSchemaFingerprint);
        events.push('source:validated');
      },
      async openPostgres(options: DatabaseOpenOptions) { openedOptions = options; events.push('target:open'); return target; },
      async initializeTarget(actualTarget) {
        assert.equal(actualTarget, target);
        events.push('target:indexes');
      },
      async transfer(source, actualTarget, options: import('../../src/migration/database-transfer.js').DatabaseTransferOptions) {
        assert.ok(source); assert.equal(actualTarget, target); transferredOptions = options;
        events.push('transfer');
        return migrationResult;
      },
    }));
    assert.deepEqual(openedOptions, {
      connectionString: 'postgresql://user:secret@database.invalid/media',
      schema: 'jellyfin_cli_test',
      create: true,
      deferRuntimeSchemaInitialization: true,
    });
    assert.deepEqual(transferredOptions, {
      instanceBinding,
      portableMountContract: sourceContract,
    });
    assert.deepEqual(events, [
      'source:open', 'source:validated', 'target:open', 'transfer', 'target:indexes',
      'target:close', 'source:close',
    ]);
    assert.deepEqual(result.mountIds, ['movies-main']);
    assert.equal(result.verified, true);
    assert.equal(JSON.stringify(result).includes('secret'), false);
  } finally { await rm(input.directory, { recursive: true, force: true }); }
});

test('import CLI resolves a lost PostgreSQL COMMIT acknowledgement through the persisted receipt', async () => {
  const input = await createInputs();
  const events: string[] = [];
  let transfers = 0;
  const target = testDouble<PostgresDatabase>({
    async dropSchemasCreatedByThisOpen() { events.push('unexpected target drop'); },
    async close() { events.push('target:close'); },
  });
  try {
    const result = await importJellyfinSqlite(importArguments(input), testDouble<NonNullable<Parameters<typeof importJellyfinSqlite>[1]>>({
      environment: { TEST_DATABASE_URL: 'postgresql://database.invalid/media' },
      createSourceSnapshot: passthroughSnapshot,
      createSource() { return fakeSource(events); },
      assertEnvelope() {},
      async openPostgres() { events.push('target:created'); return target; },
      async transfer(source, actualTarget, options: import('../../src/migration/database-transfer.js').DatabaseTransferOptions) {
        assert.ok(source); assert.equal(actualTarget, target);
        assert.deepEqual(options, { instanceBinding, portableMountContract: sourceContract });
        transfers += 1;
        events.push(`transfer:${transfers}`);
        if (transfers === 1) {
          const error: InstanceType<typeof Error> & { code?: string } = new Error('injected lost COMMIT acknowledgement');
          error.code = postgresCommitOutcomeUnknownCode;
          throw error;
        }
        return migrationResult;
      },
      async initializeTarget() { events.push('target:indexes'); },
    }));
    assert.equal(result.verified, true);
    assert.deepEqual(events, [
      'target:created', 'transfer:1', 'transfer:2', 'target:indexes',
      'target:close', 'source:close',
    ]);
  } finally { await rm(input.directory, { recursive: true, force: true }); }
});

test('import CLI rejects storage configuration fields before opening either database', async () => {
  const input = await createInputs();
  try {
    const value = structuredClone(sourceContract);
    value.mounts[0].baseUrl = 'https://storage.invalid';
    await writeFile(input.contract, JSON.stringify(value));
    let opened = false;
    await assert.rejects(importJellyfinSqlite(importArguments(input), testDouble<NonNullable<Parameters<typeof importJellyfinSqlite>[1]>>({
      environment: { TEST_DATABASE_URL: 'postgresql://database.invalid/media' },
      createSource() { opened = true; throw new Error('Unexpected SQLite source open.'); },
      openPostgres() { opened = true; throw new Error('Unexpected PostgreSQL target open.'); },
    })), error => error instanceof DatabaseCliError
      && error.code === 'INPUT_JSON_INVALID'
      && error.exitCode === databaseCliExitCodes.input);
    assert.equal(opened, false);
  } finally { await rm(input.directory, { recursive: true, force: true }); }
});

test('import CLI drops only the schema created by this invocation when transfer fails', async () => {
  const input = await createInputs();
  const events: string[] = [];
  const target = testDouble<PostgresDatabase>({
    async dropSchemasCreatedByThisOpen() { events.push('target:dropped'); },
    async close() { events.push('target:close'); },
  });
  try {
    await assert.rejects(importJellyfinSqlite(importArguments(input), testDouble<NonNullable<Parameters<typeof importJellyfinSqlite>[1]>>({
      environment: { TEST_DATABASE_URL: 'postgresql://database.invalid/media' },
      createSourceSnapshot: passthroughSnapshot,
      createSource() { return fakeSource(events); },
      assertEnvelope() {},
      async openPostgres() { events.push('target:created'); return target; },
      async transfer() { events.push('transfer'); throw new Error('injected transfer failure'); },
    })), error => error instanceof DatabaseCliError
      && error.code === 'SQLITE_IMPORT_FAILED'
      && error.exitCode === databaseCliExitCodes.operation);
    assert.deepEqual(events, ['target:created', 'transfer', 'target:dropped', 'target:close', 'source:close']);
  } finally { await rm(input.directory, { recursive: true, force: true }); }
});

test('import CLI drops its new target when the private source snapshot changes after transfer', async () => {
  const input = await createInputs();
  const events: string[] = [];
  let checks = 0;
  const target = testDouble<PostgresDatabase>({ async close() { events.push('target:close'); } });
  try {
    await assert.rejects(importJellyfinSqlite(importArguments(input), testDouble<NonNullable<Parameters<typeof importJellyfinSqlite>[1]>>({
      environment: { TEST_DATABASE_URL: 'postgresql://database.invalid/media' },
      createSourceSnapshot(filename: string) {
        return {
          filename,
          async assertUnchanged() {
            checks += 1;
            if (checks === 4) throw new Error('injected private snapshot mutation');
          },
          async close() { events.push('snapshot:close'); },
        };
      },
      createSource() { return fakeSource(events); },
      assertEnvelope() {},
      async openPostgres() { events.push('target:created'); return target; },
      async transfer() { events.push('transfer:committed'); return migrationResult; },
      async initializeTarget() { events.push('unexpected target indexes'); },
      async dropTarget(actual) { assert.equal(actual, target); events.push('target:dropped'); },
    })), error => error instanceof DatabaseCliError
      && error.code === 'SQLITE_IMPORT_FAILED'
      && /private snapshot mutation/u.test(error.message));
    assert.deepEqual(events, [
      'target:created', 'transfer:committed', 'target:dropped',
      'target:close', 'source:close', 'snapshot:close',
    ]);
  } finally { await rm(input.directory, { recursive: true, force: true }); }
});

test('import CLI drops a committed bulk load when deferred runtime index creation fails', async () => {
  const input = await createInputs();
  const events: string[] = [];
  const target = testDouble<PostgresDatabase>({
    async dropSchemasCreatedByThisOpen() { events.push('target:dropped'); },
    async close() { events.push('target:close'); },
  });
  try {
    await assert.rejects(importJellyfinSqlite(importArguments(input), testDouble<NonNullable<Parameters<typeof importJellyfinSqlite>[1]>>({
      environment: { TEST_DATABASE_URL: 'postgresql://database.invalid/media' },
      createSourceSnapshot: passthroughSnapshot,
      createSource() { return fakeSource(events); },
      assertEnvelope() {},
      async openPostgres(options: DatabaseOpenOptions) {
        assert.equal(options.deferRuntimeSchemaInitialization, true);
        events.push('target:created');
        return target;
      },
      async transfer() { events.push('transfer:committed'); return migrationResult; },
      async initializeTarget(actual) {
        assert.equal(actual, target);
        events.push('target:indexes');
        throw new Error('injected runtime index failure');
      },
    })), error => error instanceof DatabaseCliError
      && error.code === 'SQLITE_IMPORT_FAILED'
      && /runtime index failure/u.test(error.message));
    assert.deepEqual(events, [
      'target:created', 'transfer:committed', 'target:indexes', 'target:dropped',
      'target:close', 'source:close',
    ]);
  } finally { await rm(input.directory, { recursive: true, force: true }); }
});

test('import CLI reports pinned source incompatibility without creating PostgreSQL state', async () => {
  const input = await createInputs();
  const events: string[] = [];
  try {
    await assert.rejects(importJellyfinSqlite(importArguments(input), testDouble<NonNullable<Parameters<typeof importJellyfinSqlite>[1]>>({
      environment: { TEST_DATABASE_URL: 'postgresql://database.invalid/media' },
      createSourceSnapshot: passthroughSnapshot,
      createSource() { return fakeSource(events); },
      assertEnvelope() { throw new Error('wrong native history'); },
      async openPostgres() { events.push('unexpected target open'); throw new Error('Unexpected PostgreSQL target open.'); },
    })), error => error instanceof DatabaseCliError
      && error.code === 'SOURCE_SQLITE_INCOMPATIBLE'
      && error.exitCode === databaseCliExitCodes.compatibility);
    assert.deepEqual(events, ['source:close']);
  } finally { await rm(input.directory, { recursive: true, force: true }); }
});

test('export CLI passes an explicit target contract to the atomic export API', async () => {
  const input = await createInputs();
  const events: string[] = [];
  let exportOptions;
  const source = testDouble<PostgresDatabase>({ async close() { events.push('source:close'); } });
  try {
    const result = await exportJellyfinSqlite(exportArguments(input, ['--target-mount-contract', input.target]), testDouble<NonNullable<Parameters<typeof exportJellyfinSqlite>[1]>>({
      environment: { TEST_DATABASE_URL: 'postgresql://user:secret@database.invalid/media' },
      async openPostgres(options: DatabaseOpenOptions) {
        assert.deepEqual(options, {
          connectionString: 'postgresql://user:secret@database.invalid/media', schema: 'jellyfin_cli_test',
          deferRuntimeSchemaInitialization: true,
        });
        events.push('source:open'); return source;
      },
      async verifyPostgres(actualSource) {
        assert.equal(actualSource, source);
        events.push('source:verified');
      },
      async exportSqlite(actualSource, filename: string, options: import('../../src/migration/database-transfer.js').SqliteExportOptions) {
        assert.equal(actualSource, source); assert.equal(filename, path.resolve(input.output));
        const { readSourceSnapshot, ...selection } = options;
        assert.equal(typeof readSourceSnapshot, 'function');
        exportOptions = selection; events.push('export');
        return { ...migrationResult, pathProjection: { auditedPaths: 9, rewrittenPaths: 8 },
          portableMountContract: targetContract };
      },
    }));
    assert.deepEqual(exportOptions, { targetPortableMountContract: targetContract });
    assert.deepEqual(events, ['source:open', 'source:verified', 'export', 'source:close']);
    assert.equal(result.output, path.resolve(input.output));
    assert.equal(result.pathProjection.rewrittenPaths, 8);
    assert.equal(JSON.stringify(result).includes('secret'), false);
  } finally { await rm(input.directory, { recursive: true, force: true }); }
});

test('export CLI uses only the persisted source contract when no target contract is supplied', async () => {
  const input = await createInputs();
  let exportOptions;
  try {
    await exportJellyfinSqlite(exportArguments(input), testDouble<NonNullable<Parameters<typeof exportJellyfinSqlite>[1]>>({
      environment: { TEST_DATABASE_URL: 'postgresql://database.invalid/media' },
      async openPostgres() { return testDouble<PostgresDatabase>({ async close() {} }); },
      async verifyPostgres() {},
      async exportSqlite(_source, _output: string, options: import('../../src/migration/database-transfer.js').SqliteExportOptions) {
        const { readSourceSnapshot, ...selection } = options;
        assert.equal(typeof readSourceSnapshot, 'function');
        exportOptions = selection;
        return { ...migrationResult, pathProjection: { auditedPaths: 0, rewrittenPaths: 0 },
          portableMountContract: sourceContract };
      },
    }));
    assert.deepEqual(exportOptions, {});
  } finally { await rm(input.directory, { recursive: true, force: true }); }
});

test('export CLI rejects an incomplete PostgreSQL transfer contract before starting the SQLite export', async () => {
  const input = await createInputs();
  const events: string[] = [];
  try {
    await assert.rejects(exportJellyfinSqlite(exportArguments(input), testDouble<NonNullable<Parameters<typeof exportJellyfinSqlite>[1]>>({
      environment: { TEST_DATABASE_URL: 'postgresql://database.invalid/media' },
      async openPostgres(options: DatabaseOpenOptions) {
        assert.equal(options.deferRuntimeSchemaInitialization, true);
        events.push('source:open');
        return testDouble<PostgresDatabase>({ async close() { events.push('source:close'); } });
      },
      async verifyPostgres() {
        events.push('source:verify');
        throw new Error('The PostgreSQL schema has no completed database transfer receipt.');
      },
      async exportSqlite() { events.push('unexpected export'); throw new Error('Unexpected SQLite export.'); },
    })), error => error instanceof DatabaseCliError
      && error.code === 'SQLITE_EXPORT_FAILED'
      && /no completed database transfer receipt/u.test(error.message));
    assert.deepEqual(events, ['source:open', 'source:verify', 'source:close']);
  } finally { await rm(input.directory, { recursive: true, force: true }); }
});

test('export CLI preserves the core exporter failure and never rewrites an existing output itself', async () => {
  const input = await createInputs();
  const original = Buffer.from('existing output');
  await writeFile(input.output, original);
  try {
    await assert.rejects(exportJellyfinSqlite(exportArguments(input), {
      environment: { TEST_DATABASE_URL: 'postgresql://database.invalid/media' },
      async openPostgres() { return testDouble<PostgresDatabase>({ async close() {} }); },
      async verifyPostgres() {},
      async exportSqlite() {
        assert.deepEqual(await readFile(input.output), original);
        throw new Error('Migration target already exists');
      },
    }), error => error instanceof DatabaseCliError
      && error.code === 'SQLITE_EXPORT_FAILED'
      && error.exitCode === databaseCliExitCodes.operation);
    assert.deepEqual(await readFile(input.output), original);
  } finally { await rm(input.directory, { recursive: true, force: true }); }
});

test('CLI wrappers expose stable exit codes, JSON errors, redaction and English help', async () => {
  const stdout = stringWriter(), stderr = stringWriter();
  const code = await runImportJellyfinCli([
    '--postgres-url', 'postgresql://user:top-secret@database.invalid/media',
  ], { stdout: stdout.stream, stderr: stderr.stream });
  assert.equal(code, databaseCliExitCodes.usage);
  assert.equal(stdout.read(), '');
  const failure = JSON.parse(stderr.read());
  assert.equal(failure.ok, false);
  assert.equal(failure.error.code, 'USAGE_MISSING_OPTION');
  assert.equal(stderr.read().includes('top-secret'), false);

  const helpOut = stringWriter(), helpError = stringWriter();
  assert.equal(await runExportJellyfinCli(['--help'], { stdout: helpOut.stream, stderr: helpError.stream }), 0);
  assert.match(helpOut.read(), /^Usage:/u);
  assert.equal(helpError.read(), '');
});

test('executable import CLI rejects unknown options with documented process exit code', () => {
  const result = spawnSync(process.execPath, ['tools/database/import-jellyfin.ts', '--unknown', 'value'], {
    cwd: path.resolve('.'), encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, databaseCliExitCodes.usage);
  assert.equal(result.stdout, '');
  assert.equal(JSON.parse(result.stderr).error.code, 'USAGE_UNKNOWN_OPTION');
});

test('PostgreSQL create-open removes only its newly created schemas when later initialization fails', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
  timeout: 60_000,
}, async () => {
  const schema = `cli_open_cleanup_${process.pid}_${Date.now().toString(36)}`;
  const originalTransaction = PostgresDatabase.prototype.transaction;
  const client = new pg.Client({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES });
  PostgresDatabase.prototype.transaction = async function injectedInitializationFailure(callback, options) {
    if (this.schemaName === schema && options?.readOnly !== true) {
      throw new Error('injected post-create initialization failure');
    }
    return originalTransaction.bind(this)(callback, options);
  };
  try {
    await assert.rejects(PostgresDatabase.open({
      connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
      schema,
      create: true,
    }), /injected post-create initialization failure/u);
  } finally {
    PostgresDatabase.prototype.transaction = originalTransaction;
  }
  try {
    await client.connect();
    const { rows } = await client.query(
      'SELECT to_regnamespace($1)::text AS application, to_regnamespace($2)::text AS control',
      [schema, `${schema}__mm`],
    );
    assert.deepEqual(rows[0], { application: null, control: null });
  } finally { await client.end().catch(() => {}); }
});

test('PostgreSQL schema cleanup rejects a database open that did not create the target', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
  timeout: 60_000,
}, async () => {
  const schema = `cli_owner_cleanup_${process.pid}_${Date.now().toString(36)}`;
  let owner: Awaited<ReturnType<typeof PostgresDatabase.open>> | undefined, observer: Awaited<ReturnType<typeof PostgresDatabase.open>> | undefined;
  try {
    owner = await PostgresDatabase.open({
      connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true,
    });
    await assert.rejects(PostgresDatabase.open({
      connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true,
    }), /already exists/u);
    assert.equal(await owner.preflight(), true);
    observer = await PostgresDatabase.open({
      connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema,
    });
    await assert.rejects(observer.dropSchemasCreatedByThisOpen(), /not owned by this database open/u);
    await owner.dropSchemasCreatedByThisOpen();
    await assert.rejects(owner.dropSchemasCreatedByThisOpen(), /not owned by this database open/u);
  } finally {
    await observer?.close().catch(() => {});
    await owner?.close().catch(() => {});
    const cleanup = new pg.Client({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES });
    try {
      await cleanup.connect();
      await cleanup.query(`DROP SCHEMA IF EXISTS ${q(schema)}, ${q(`${schema}__mm`)} CASCADE`);
    } finally { await cleanup.end().catch(() => {}); }
  }
});

test('schema cleanup preserves a replacement with the same name and rolls back both renames', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 60_000,
}, async () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
  const schema = 'cleanup_' + suffix, moved = 'moved_' + suffix;
  const owner = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
    schema, create: true, deferRuntimeSchemaInitialization: true });
  try {
    await owner.client.query(`ALTER SCHEMA ${q(schema)} RENAME TO ${q(moved)};
      CREATE SCHEMA ${q(schema)}; CREATE TABLE ${q(schema)}.replacement(value integer);
      INSERT INTO ${q(schema)}.replacement VALUES (17)`);
    await assert.rejects(owner.dropSchemasCreatedByThisOpen(), /ownership changed/u);
    assert.deepEqual((await owner.client.query(`SELECT value FROM ${q(schema)}.replacement`)).rows, [{ value: 17 }]);
    assert.ok(await owner.getState('schemaCreation'));
    await owner.client.query(`DROP SCHEMA ${q(schema)} CASCADE; ALTER SCHEMA ${q(moved)} RENAME TO ${q(schema)}`);
    await owner.dropSchemasCreatedByThisOpen();
  } finally {
    try { await owner.client.query(`DROP SCHEMA IF EXISTS ${[schema, moved, schema + '__mm'].map(q).join(', ')} CASCADE`); }
    finally { await owner.close(); }
  }
});

test('a stopped Emby installation hands its one artwork tree to PostgreSQL and back using only field differences', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 120_000,
}, async t => {
  const fixture = await exchangeFixture(t);
  const dir = fixture.directory;
  const originalText = 'Do not duplicate this unchanged text '.repeat(400);
  fixture.emby.exec('ALTER TABLE MediaItems ADD COLUMN PrivateImageHint BLOB');
  fixture.emby.exec(`ALTER TABLE MediaStreams2 ADD COLUMN StreamType INTEGER;
    ALTER TABLE MediaStreams2 ADD COLUMN Codec TEXT;
    ALTER TABLE MediaStreams2 ADD COLUMN IsExternal INTEGER;
    ALTER TABLE MediaStreams2 ADD COLUMN Path TEXT;
    INSERT INTO MediaStreams2 VALUES (1,1,3,'srt',1,'/films/Mountain.en.srt')`);
  const media = path.join(dir, 'Films'), mapping = path.join(dir, 'folders.json');
  const subtitle = path.join(media, 'Mountain.en.srt');
  await mkdir(media);
  await writeFile(subtitle, '1\n00:02:00,000 --> 00:02:04,000\nAbove the lake.\n');
  await writeFile(mapping, JSON.stringify({ '/films': media }));
  fixture.emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,Overview,PrivateImageHint,Images) VALUES(1,?,5,?,?,?,?)')
    .run(toBlob(exchangeId(1)), 'Mountain', originalText, Buffer.from([255, 0, 3]),
      '%MetadataPath%/poster.jpg*638514387012345679*Primary*240*360*6*private');
  const source = await stoppedEmby(fixture);
  const artwork = path.join(source, 'metadata'), poster = path.join(artwork, 'poster.jpg');
  await mkdir(artwork);
  await writeFile(poster, 'first');
  const before = await readFile(path.join(source, 'data/library.db'));
  const schema = 'handoff_' + randomUUID().replaceAll('-', '').slice(0, 16);
  const other = schema + '_next';
  const client = new pg.Client({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES });
  await client.connect();
  t.after(async () => {
    try { for (const name of [schema, other]) await client.query(`DROP SCHEMA IF EXISTS ${q(name)}, ${q(name + '__mm')} CASCADE`); }
    finally { await client.end(); }
  });
  const manager = path.join(dir, 'manager'), returned = path.join(dir, 'returned'), next = path.join(dir, 'next');
  const flags = ['--metadata', 'reuse', '--paths', mapping, '--postgres-url-env', 'MEDIAMANAGER_TEST_POSTGRES'];
  for (const name of ['library.db-wal', 'users.db-journal']) {
    const log = path.join(source, 'data', name);
    const pending = Buffer.from('pending native recovery');
    await writeFile(log, pending, { flag: 'wx' });
    await assert.rejects(runEmby('import', [...flags, '--source', source, '--output', manager, '--schema', schema]),
      /Let Emby recover/);
    assert.deepEqual(await readFile(log), pending);
    await assert.rejects(access(manager), { code: 'ENOENT' });
    await rm(log);
  }
  await runEmby('import', [...flags, '--source', source, '--output', manager, '--schema', schema]);
  const state = '.mediamanager-exchange';
  const absent = async (name: string) => assert.rejects(access(name), { code: 'ENOENT' });
  await absent(path.join(manager, state, 'origin'));
  await absent(path.join(manager, 'data/data/jellyfin.db'));
  await absent(path.join(manager, 'data/metadata'));
  assert.equal(await exchangeMetadataRoot(manager, 'jellyfin'), artwork);
  const receiptFiles = await readdir(path.join(manager, state));
  assert.equal(receiptFiles.some(file => /^source-\d+\.json$/u.test(file)), false);
  for (const name of receiptFiles.filter(file => file.endsWith('.json')))
    assert.ok(!(await readFile(path.join(manager, state, name), 'utf8')).includes(originalText));
  const handBack = () => runEmby('export', [...flags, '--source', manager, '--template', source,
    '--output', returned, '--schema', schema]);
  // A detached volume must not appear as a new directory in the retained
  // installation. Its fingerprint is checked independently of the mount.
  const detached = path.join(dir, 'detached-metadata');
  await rename(artwork, detached);
  await mkdir(artwork);
  await assert.rejects(handBack(), /metadata volume/);
  await absent(returned);
  await rm(artwork, { recursive: true });
  await rename(detached, artwork);
  await writeFile(path.join(source, 'data/device.txt'), 'unrelated server');
  await assert.rejects(handBack(), /unchanged, stopped original/);
  await absent(returned);
  await writeFile(path.join(source, 'data/device.txt'), 'catalog-test');
  await rename(poster, poster + '-missing');
  await assert.rejects(handBack(), /prevent a lossless handoff/);
  await absent(returned);
  const reviews = (await readdir(dir)).filter(name => /^handoff-review-.*\.json$/u.test(name));
  assert.equal(reviews.length, 1);
  assert.ok(JSON.parse(await readFile(path.join(dir, reviews[0]), 'utf8')).issueCounts.missing > 0);
  await rename(poster + '-missing', poster);
  await rename(subtitle, subtitle + '.offline');
  await assert.rejects(handBack(), /prevent a lossless handoff/);
  await absent(returned);
  await rename(subtitle + '.offline', subtitle);
  await writeFile(poster, 'new image');
  await client.query(`UPDATE ${q(schema)}."BaseItems" SET "Name"='New title' WHERE "Name"='Mountain'`);
  await handBack();
  assert.equal(await exchangeMetadataRoot(returned, 'emby'), artwork);
  await absent(path.join(returned, 'metadata'));
  await absent(path.join(returned, state, 'origin/data/data/jellyfin.db'));
  await absent(path.join(returned, state, 'source-metadata'));
  withCatalog(returned, 'emby', db => {
    const row = db.prepare('SELECT * FROM MediaItems WHERE Id=1').get()!;
    assert.equal(row.Name, 'New title');
    assert.equal(row.Overview, originalText);
    assert.deepEqual([...Buffer.from(row.PrivateImageHint as Uint8Array)], [255, 0, 3]);
    assert.match(String(row.Images), /638514387012345679\*Primary\*240\*360\*6\*private/);
    assert.equal(db.prepare('SELECT Path FROM MediaStreams2 WHERE ItemId=1').get()?.Path, '/films/Mountain.en.srt');
    db.exec("UPDATE MediaItems SET Name='Returning' WHERE Id=1");
  });
  const inbound = [...flags, '--source', returned, '--output', next, '--schema', other];
  const { previousHandoff, handoffDigest, rememberHandoff, rememberEmbySource, rememberedEmbySource } =
    await import('../../tools/database/handoff-schema.ts');
  const connection = process.env.MEDIAMANAGER_TEST_POSTGRES!;
  const digest = await handoffDigest(returned);
  assert.equal(await previousHandoff(connection, digest), undefined);
  const control = await PostgresDatabase.open({ connectionString: connection, schema, deferRuntimeSchemaInitialization: true });
  try {
    const structure = await control.inspectControlSchema();
    await rememberHandoff(connection, schema, returned);
    assert.deepEqual(await control.inspectControlSchema(), structure);
  }
  finally { await control.close(); }
  assert.equal(await previousHandoff(connection, digest), schema);
  assert.equal(await previousHandoff(connection, '0'.repeat(64)), undefined);
  await assert.rejects(runEmby('import', inbound), /retained PostgreSQL catalog/);
  // An old managed installation was accidentally started while Emby was
  // active. Even one changed field must block the next import.
  const resume = [...inbound, '--previous-schema', schema];
  assert.equal((await client.query(`UPDATE ${q(schema)}."BaseItems" SET "Name"='Stale' WHERE "Name"='New title'`)).rowCount, 1);
  await assert.rejects(runEmby('import', resume), /retained PostgreSQL catalog/);
  await absent(next);
  assert.equal((await client.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [other])).rowCount, 0);
  await client.query(`UPDATE ${q(schema)}."BaseItems" SET "Name"='New title' WHERE "Name"='Stale'`);
  // Simulate process loss after the transaction, before the instance
  // rename. The prepared SQLite file belongs to this job only.
  await assert.rejects(runEmby('import', resume, process.env, {
    afterDatabaseCommit() { throw new Error('simulated outage'); },
  }), /simulated outage/);
  await absent(next);
  assert.equal((await client.query(`SELECT "Name" FROM ${q(other)}."BaseItems" WHERE "Name"='Returning'`)).rowCount, 1);
  await runEmby('import', resume);
  assert.equal((await client.query(`SELECT "Name" FROM ${q(other)}."BaseItems" WHERE "Name"='Returning'`)).rowCount, 1);
  assert.equal(await exchangeMetadataRoot(next, 'jellyfin'), artwork);
  await rememberEmbySource(connection, other, next, dir, returned);
  assert.equal(await rememberedEmbySource(connection, other, next, dir), returned);
  assert.equal(await rememberedEmbySource(connection, other, manager, dir), undefined);
  const { installationChoices } = await import('../../tools/database/migration-plan.ts');
  assert.deepEqual(await installationChoices({ '--instance': next, '--workspace': dir }, 'to-emby', {
    MEDIAMANAGER_POSTGRES: connection, MEDIAMANAGER_POSTGRES_SCHEMA: other,
  }), [returned]);
  assert.equal(await readFile(poster, 'utf8'), 'new image');
  assert.match(await readFile(subtitle, 'utf8'), /Above the lake/);
  await absent(path.join(artwork, 'migration-assets'));
  assert.deepEqual(await readFile(path.join(source, 'data/library.db')), before);
  await absent(path.join(next, state, 'origin'));
  await absent(path.join(next, 'data/data/jellyfin.db'));
  await absent(path.join(next, 'data/metadata'));
  assert.equal((await readdir(dir)).some(name => /^\.mm-exchange-[0-9a-f]+$/u.test(name)), false);
});

test('Emby import resumes its own empty schema after creation committed before the data receipt', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 120_000,
}, async t => {
  const fixture = await exchangeFixture(t);
  const source = await stoppedEmby(fixture), output = path.join(fixture.directory, 'manager');
  const schema = 'emby_resume_' + randomUUID().replaceAll('-', '').slice(0, 16);
  const options = { connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, deferRuntimeSchemaInitialization: true };
  const run = () => runEmby('import', ['--source', source, '--output', output, '--schema', schema,
    '--postgres-url-env', 'MEDIAMANAGER_TEST_POSTGRES']);
  const open = PostgresDatabase.open.bind(PostgresDatabase);
  const interrupted = t.mock.method(PostgresDatabase, 'open', async (requested: DatabaseOpenOptions ) => {
    const database = await open(requested);
    if (!requested.create) return database;
    await database.close();
    throw new Error('interrupted after schema creation');
  });
  let observer: Awaited<ReturnType<typeof open>> | undefined;
  try {
    await assert.rejects(run(), /interrupted after schema creation/u);
    interrupted.mock.restore();
    const builds = (await readdir(fixture.directory)).filter(name => /^\.mm-exchange-[0-9a-f]{32}$/u.test(name));
    assert.equal(builds.length, 1);
    const build = path.join(fixture.directory, builds[0], 'build');
    await assert.rejects(access(path.join(build, 'target/data/data/jellyfin.db')), { code: 'ENOENT' });
    const converted = path.join(build, 'postgres-input.db');
    const original = await readFile(converted);
    await writeFile(converted, 'changed during interruption');
    await assert.rejects(run(), /prepared PostgreSQL input changed/u);
    await writeFile(converted, original);
    observer = await open(options);
    assert.equal(await observer.readTransferReceipt(), null);
    const creation = await observer.getState('schemaCreation');
    await observer.client.query(`DELETE FROM ${q(observer.controlSchema)}.state WHERE key = 'schemaCreation'`);
    await assert.rejects(run(), /does not belong to this schema creation/u);
    await assert.rejects(access(output), { code: 'ENOENT' });
    await observer.client.query(`INSERT INTO ${q(observer.controlSchema)}.state VALUES ('schemaCreation',$1)`, [creation]);
    const result = await run();
    assert.equal(fixtureValue(result, "output"), output);
    assert.ok(await observer.readTransferReceipt());
    await access(path.join(output, 'data', 'data', 'device.txt'));
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      await assert.rejects(access(path.join(output, 'data/data/jellyfin.db' + suffix)), { code: 'ENOENT' });
    }
    await assert.rejects(access(converted), { code: 'ENOENT' });
  } finally {
    const cleanup = new pg.Client({ connectionString: options.connectionString });
    try {
      await observer?.close();
      await cleanup.connect();
      await cleanup.query(`DROP SCHEMA IF EXISTS ${q(schema)}, ${q(schema + '__mm')} CASCADE`);
    } finally { await cleanup.end(); }
  }
});

test('real CLI roundtrip preserves the current native SQLite source in PostgreSQL', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES || !process.env.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE
    || !process.env.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE_MOUNT_CONTRACT_JSON,
  timeout: 120_000,
}, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-database-cli-real-'));
  const schema = `cli_${process.pid}_${Date.now().toString(36)}`;
  const binding = path.join(directory, 'binding.json');
  const contract = path.join(directory, 'contract.json');
  const source = path.join(directory, 'source.db');
  const output = path.join(directory, 'jellyfin.db');
  await writeFile(binding, JSON.stringify(instanceBinding));
  await writeFile(contract, process.env.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE_MOUNT_CONTRACT_JSON!);
  let client: InstanceType<typeof pg.Client>, native: InstanceType<typeof SqliteDatabase> | undefined, returned: InstanceType<typeof SqliteDatabase> | undefined;
  try {
    const supplied = await currentNativeSqliteInputs();
    // Even a no-change write reservation can alter WAL shared-memory bytes.
    // The shared sealed input is only copied; every SQLite handle owns this
    // private copy, including the CLI's actual write barrier.
    await copyFile(supplied.filename, source);
    const sourceBytes = await readFile(source);
    assert.equal(createHash('sha256').update(sourceBytes).digest('hex'), supplied.receipt.input.sha256);
    const imported = await importJellyfinSqlite([
      '--source', source,
      '--postgres-url-env', 'MEDIAMANAGER_TEST_POSTGRES',
      '--schema', schema,
      '--instance-binding', binding,
      '--mount-contract', contract,
    ]);
    assert.equal(imported.source, source);
    assert.equal(imported.verified, true);
    assert.equal(imported.nativeSchemaFingerprint, pinnedNativeSqliteSchemaFingerprint);
    assert.equal(imported.migrationHistoryRows, pinnedNativeSqliteMigrationHistory.length);
    const exported = await exportJellyfinSqlite([
      '--postgres-url-env', 'MEDIAMANAGER_TEST_POSTGRES', '--schema', schema, '--output', output,
    ]);
    assert.equal(exported.verified, true);
    assert.equal(exported.nativeSchemaFingerprint, pinnedNativeSqliteSchemaFingerprint);
    assert.equal(exported.migrationHistoryRows, pinnedNativeSqliteMigrationHistory.length);
    native = new SqliteDatabase(source, {
      readOnly: true, requireMigrationHistory: true,
    });
    returned = new SqliteDatabase(output, { readOnly: true, requireMigrationHistory: true });
    assert.deepEqual(returned.schema.history, native.schema.history);
    assert.deepEqual(await databaseDigest(returned), await databaseDigest(native));
    assert.equal(returned.database.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
    assert.deepEqual(returned.database.prepare('PRAGMA foreign_key_check').all(), []);
    assert.deepEqual(await readFile(source), sourceBytes);
    assert.deepEqual(await readFile(supplied.filename), sourceBytes);
    assert.deepEqual((await currentNativeSqliteInputs()).inputs, supplied.inputs);
  } finally {
    returned?.close();
    native?.close();
    client = new pg.Client({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES });
    try {
      await client.connect();
      await client.query(`DROP SCHEMA IF EXISTS ${q(schema)}, ${q(`${schema}__mm`)} CASCADE`);
    } finally { await client.end().catch(() => {}); }
    await rm(directory, { recursive: true, force: true });
  }
});
