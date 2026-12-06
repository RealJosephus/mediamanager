import { testDouble } from '../helpers/test-double.ts';
import { requireFixture } from '../helpers/required-fixture.ts';
import type { ProgramRecordingInfo } from '../../src/library/postgres-live-tv-state-query.js';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import type { InstanceState } from '../../src/migration/instance-state-contracts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { quoteIdentifier as q } from '../../src/database/model.js';
import { transferDatabase, databaseDigest } from '../../src/migration/database-transfer.js';
import { cloneStoppedInstance } from '../../src/migration/instance-copy.js';
import { discoverInstanceState } from '../../src/migration/instance-state.js';
import { createIsolatedOfflineCopyCaptureSession } from '../../src/migration/capture-session.js';
import { createStatePackage, restoreStatePackage, verifyStatePackage } from '../../src/migration/state-package.js';
import { liveTvStateKey } from '../../src/library/live-tv-state.js';
import { initializeLiveTvState } from '../../src/database/live-tv-state-import.js';
import { queryPostgresProgramRecordingInfo } from '../../src/library/postgres-live-tv-state-query.js';
import { LiveTvTimersService } from '../../src/library/live-tv-timers-service.js';
import { idKey } from '../../src/library/records.js';
import { currentNativeSqliteInputs } from '../../tools/validation/current-native-sqlite-inputs.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestRow } from '../database/postgres-fixture.ts';

export const requiredValidationServices = ['postgres', 'currentNativeSqlite', 'dotnet', 'jellyfinDll'];
const hash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
const json = (value: unknown) => JSON.stringify(value, (_, item) => typeof item === 'bigint' ? item.toString() : item, 2) + '\n';

test('current native state package binds saved Live TV documents to PostgreSQL and reimports their native meaning', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES || !process.env.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE
    || !process.env.MEDIAMANAGER_JELLYFIN_DLL, timeout: 300000,
}, async () => {
  const output = path.join(validationOutputRoot(), 'live-tv-state-package-' + randomUUID());
  await mkdir(output);
  const directory = await mkdtemp(path.join(tmpdir(), 'mm-tv-state-package-'));
  const initialReport = { cleanup: {} as { postgresSchemasRemoved?: boolean; privateInstanceRemoved?: boolean; errors?: unknown[] } };
  const report: typeof initialReport & {
    imported?: Awaited<ReturnType<typeof transferDatabase>>;
    input?: { sqliteSha256: unknown; bindings: unknown[]; build: unknown; nativeInputSha256: ReturnType<typeof hash> };
    comparison?: unknown;
    error?: { message: unknown; stack: unknown; };
  } = initialReport;
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | undefined, reimported: Awaited<ReturnType<typeof createPostgresTestDatabase>> | undefined, source: InstanceType<typeof SqliteDatabase> | undefined, restored: InstanceType<typeof SqliteDatabase> | undefined, failure;
  try {
    const supplied = await currentNativeSqliteInputs();
    const sourceState = await discoverInstanceState({ instanceRoot: supplied.initialization.root });
    const cloned = await cloneStoppedInstance({ instanceState: sourceState, destination: path.join(directory, 'instance') });
    assert.equal(hash(await readFile(cloned.paths.sqlite)), supplied.receipt.input.sha256);
    source = new SqliteDatabase(cloned.paths.sqlite, { requireMigrationHistory: true });
    source.database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    source.database.exec('PRAGMA journal_mode=DELETE');
    const sample = (JSON.parse(await readFile(new URL('../library/fixtures/live-tv-state/input.json', import.meta.url), 'utf8')) as typeof import('../library/fixtures/live-tv-state/input.json')).lookups[0];
    const liveTvPath = path.join(cloned.paths.programData, 'data/livetv');
    await mkdir(liveTvPath, { recursive: true });
    const documents = [['timers.json', sample.timers], ['seriestimers.json', sample.seriesTimers]] satisfies [unknown, unknown][];
    for (const [filename, text] of documents) await writeFile(path.join(liveTvPath, filename), text);
    const state = await discoverInstanceState({ instanceRoot: cloned.instanceRoot });
    database = await createPostgresTestDatabase(null, 'tv_package');
    const binding = (current: InstanceState) => ({ serverId: current.identity.serverId, originIdentityDigest: current.identity.digest });
    report.imported = await transferDatabase(source, database, {
      instanceBinding: binding(state), portableMountContract: supplied.receipt.mountContract,
    });
    source.close(); source = undefined;
    for (const program of sample.programs) await database.insert('BaseItems', postgresTestRow('BaseItems', {
      Id: program.id.toUpperCase(), Name: 'Saved guide program', Type: 'MediaBrowser.Controller.LiveTv.LiveTvProgram',
      ExternalId: program.externalId, ExternalSeriesId: program.externalSeriesId,
    }));
    assert.equal(await database.transaction(db => initializeLiveTvState(db, { dataPath: path.dirname(liveTvPath) })), true);
    const importedState = await database.getState(liveTvStateKey);
    const lookup = (db: PostgresDatabase) => queryPostgresProgramRecordingInfo(db, sample.programs.map((program) => program.id));
    const project = (values: Map<string, ProgramRecordingInfo >) => sample.programs.map((program) => ({ id: idKey(program.id), ...values.get(idKey(program.id)) }));
    const importedLinks = project(await database.transaction(lookup));
    type ImportedTimer = { id: string; internalId: string };
    const importedDocument = JSON.parse(requireFixture(importedState, 'imported Live TV state')) as { timers: { rows: ImportedTimer[] } };
    const externalId = (row: ImportedTimer) => Buffer.from(row.id, 'hex').toString('utf8');
    type TimerStore = NonNullable<NonNullable<ConstructorParameters<typeof LiveTvTimersService>[0]>['store']>;
    const serializeWrites: TimerStore['serializeWrites'] = async operation => operation(requireFixture(database, 'target Live TV database'));
    const mutation = new LiveTvTimersService({
      store: testDouble<TimerStore>({ serializeWrites }),
      serverId: 'state-package-mutation',
      dataPath: path.dirname(liveTvPath), loadProgramDtos: async () => new Map(),
    });
    const linked = importedDocument.timers.rows.find(row => externalId(row) === 'timer-A');
    const unlinked = importedDocument.timers.rows.find(row => externalId(row) === 'program-b');
    assert.ok(linked && unlinked);
    assert.equal(await mutation.cancelTimer(linked.internalId), true);
    assert.equal(await mutation.cancelTimer(unlinked.internalId), true);
    await mutation.close();
    const authoritativeState = await database.getState(liveTvStateKey), before = await databaseDigest(database);
    const authoritativeDocuments = await Promise.all(documents.map(([filename]) => readFile(path.join(liveTvPath, filename))));
    const authoritativeLinks = project(await database.transaction(lookup));
    assert.notEqual(authoritativeState, importedState);
    assert.notDeepEqual(authoritativeLinks, importedLinks);
    const capture = async (name: string) => {
      const instanceState = await discoverInstanceState({ instanceRoot: cloned.instanceRoot });
      return createStatePackage({ database: requireFixture(database, 'source Live TV database'), instanceState, destination: path.join(directory, name),
        baseline: 'current-native-' + supplied.receipt.input.sha256,
        captureSession: createIsolatedOfflineCopyCaptureSession({ instanceState,
          ownerId: path.basename(directory), assertHeld: () => database!.preflight() }) });
    };
    const manifest = await capture('package');
    assert.equal(manifest.source.database.liveTvState!.files.length, 2);
    assert.deepEqual(manifest.source.database.liveTvState!.files.map(file => ({ bytes: file.bytes, sha256: file.sha256 })),
      authoritativeDocuments.map(bytes => ({ bytes: bytes.length, sha256: hash(bytes) })));
    await verifyStatePackage(path.join(directory, 'package'));
    const returned = await restoreStatePackage(path.join(directory, 'package'), path.join(directory, 'restored'));
    const returnedState = await discoverInstanceState({ instanceRoot: returned.destination });
    restored = new SqliteDatabase(returnedState.paths.sqlite, { readOnly: true, requireMigrationHistory: true });
    assert.deepEqual(await databaseDigest(restored), manifest.database.tables);
    const returnedDocuments: Array<string> = [];
    for (const [index, [filename]] of documents.entries()) {
      const actual = await readFile(path.join(returnedState.paths.programData, 'data/livetv', filename));
      assert.deepEqual(actual, authoritativeDocuments[index]);
      returnedDocuments.push(actual.toString('utf8'));
    }
    reimported = await createPostgresTestDatabase(null, 'tv_returned');
    await transferDatabase(restored, reimported, {
      instanceBinding: binding(returnedState), portableMountContract: supplied.receipt.mountContract,
    });
    assert.equal(await reimported.transaction(db => initializeLiveTvState(db, {
      dataPath: path.join(returnedState.paths.programData, 'data'),
    })), true);
    assert.equal(await reimported.getState(liveTvStateKey), authoritativeState);
    assert.deepEqual(project(await reimported.transaction(lookup)), authoritativeLinks);
    restored.close(); restored = undefined;

    const nativeInput = { documents: returnedDocuments.map((text, index) => ({ text,
      name: documents[index][0], kind: index === 0 ? 'timers' : 'seriesTimers' })),
    lookups: [{ ...sample, timers: returnedDocuments[0], seriesTimers: returnedDocuments[1] }] };
    const nativeInputFile = path.join(output, 'native-input.json'), inputBytes = Buffer.from(json(nativeInput));
    await writeFile(nativeInputFile, inputBytes, { flag: 'wx' });
    const record = await recordOracle({ project: 'tests/library/fixtures/live-tv-state/Oracle.csproj',
      output: path.join(output, 'native'), args: [nativeInputFile, '{output}/native.json'] });
    const native = JSON.parse(await readFile(path.join(output, 'native/native.json'), 'utf8'));
    assert.ok(record.passed && native.actualItemDataProvider && native.actualRecordingInfo && native.privateInputsRemoved);
    assert.equal(native.recordingExecutorsStarted, false);
    assert.equal(native.inputSha256, hash(inputBytes));
    assert.equal(native.lookups[0].error, undefined);
    assert.deepEqual(native.lookups[0].items, authoritativeLinks);

    const timerFile = path.join(liveTvPath, 'timers.json');
    await writeFile(timerFile, '[]');
    assert.equal(await database.transaction(db => initializeLiveTvState(db, { dataPath: path.dirname(liveTvPath) })), false);
    assert.deepEqual(project(await database.transaction(lookup)), authoritativeLinks);
    assert.deepEqual(await readFile(timerFile), authoritativeDocuments[0],
      'startup reconciliation restores the PostgreSQL-authoritative source after an interrupted publication');
    await writeFile(timerFile, '[]');
    await assert.rejects(capture('edited-source'), /native file differs from PostgreSQL Live TV state/u);
    await writeFile(timerFile, authoritativeDocuments[0]);
    await unlink(timerFile);
    await assert.rejects(capture('deleted-source'), /native file differs from PostgreSQL Live TV state/u);
    await writeFile(timerFile, authoritativeDocuments[0]);
    const corrupt = JSON.parse(authoritativeState!);
    corrupt.timers.sourceSha256 = 'f'.repeat(64);
    await database.setState(liveTvStateKey, json(corrupt));
    await assert.rejects(capture('invalid-state'), /invalid native exchange documents/u);
    await database.setState(liveTvStateKey, authoritativeState!);

    // Missing native files are a distinct saved state. A file appearing after
    // that import cannot silently become the exported authority either.
    for (const [filename] of documents) await unlink(path.join(liveTvPath, filename));
    await database.client.query(`DELETE FROM ${q(database.controlSchema)}.state WHERE key = $1`, [liveTvStateKey]);
    assert.equal(await database.transaction(db => initializeLiveTvState(db, { dataPath: path.dirname(liveTvPath) })), true);
    const absent = await capture('absent-documents');
    assert.deepEqual(absent.source.database.liveTvState!.files.map(file => [file.bytes, file.sha256]), [[null, null], [null, null]]);
    await verifyStatePackage(path.join(directory, 'absent-documents'));
    await writeFile(timerFile, '[]');
    await assert.rejects(capture('unexpected-source'), /native file differs from PostgreSQL Live TV state/u);
    for (const [index, [filename]] of documents.entries()) {
      await writeFile(path.join(liveTvPath, filename), authoritativeDocuments[index]);
    }
    await database.setState(liveTvStateKey, authoritativeState!);
    assert.equal(await database.getState(liveTvStateKey), authoritativeState);
    assert.deepEqual(project(await database.transaction(lookup)), authoritativeLinks);
    assert.deepEqual(await databaseDigest(database), before);
    report.input = { sqliteSha256: supplied.receipt.input.sha256, bindings: supplied.inputs,
      build: supplied.initialization.build, nativeInputSha256: hash(inputBytes) };
    report.comparison = { passed: true, releaseAcceptance: false, liveTvState: manifest.source.database.liveTvState,
      rawDocumentsPreserved: true, completeNativeDatabasePreserved: true, reimportedLinks: authoritativeLinks,
      nodeCancellationCaptured: true, nodeCancellationReimported: true,
      nativeReaderDocuments: native.documents.length, nativeReaderLinks: native.lookups[0].items.length,
      changedSourceReconciled: true, changedSourceRejected: true, deletedSourceRejected: true,
      invalidPostgresSourceDigestRejected: true,
      absentDocumentsPreserved: true, unexpectedSourceRejected: true,
      postgresSourceUnchanged: true, recordingExecutorsStarted: false };
  } catch (error) { failure = error; report.error = { message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') }; }
  finally {
    const errors = [];
    for (const handle of [source, restored]) try { handle?.close(); } catch (error) { errors.push(error); }
    for (const db of [database, reimported]) try { await dropPostgresTestDatabase(db); } catch (error) { errors.push(error); }
    report.cleanup.postgresSchemasRemoved = errors.length === 0;
    try {
      assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
      assert.ok(path.basename(directory).startsWith('mm-tv-state-package-'));
      await rm(directory, { recursive: true });
      report.cleanup.privateInstanceRemoved = true;
    } catch (error) { errors.push(error); }
    report.cleanup.errors = errors.map(error => failureProperty(error, 'message'));
    await writeFile(path.join(output, 'report.json'), json(report));
    if (!failure && errors.length) failure = new AggregateError(errors, 'Live TV state package cleanup failed.');
  }
  if (failure) throw failure;
});
