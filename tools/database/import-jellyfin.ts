import { isCliEntry } from '../cli-entry.ts';
import { failureProperty } from '../../src/core/operation-failure.ts';
import path from 'node:path';
import { captureSkipperData, snapshotJellyfinAndSkipper } from './intro-skipper-data.ts';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { canonicalNativeSqliteSchema } from '../../src/database/sqlite-schema.js';
import { canonicalInstanceBinding, PostgresDatabase } from '../../src/database/postgres.js';
import { assertPinnedJellyfinEnvelope, postgresCommitOutcomeUnknownCode,
  transferDatabase } from '../../src/migration/database-transfer.js';
import type { InstanceRelocation } from '../../src/migration/database-transfer.js';
import { canonicalPortableMountContract } from '../../src/storage/portable-mount-contract.js';
import {
  assertRegularInputFile,
  cliError,
  errorMessage,
  closeResources,
  combineOperationAndCleanupError,
  databaseCliExitCodes,
  parseNamedOptions,
  readExplicitPostgresSchema,
  readExplicitPostgresUrl,
  readStableJsonFile,
  runDatabaseCli,
} from './cli-common.ts';

export const importJellyfinUsage = `
Usage:
  npm run db:import -- --source <jellyfin.db> (--postgres-url <url> | --postgres-url-env <name>) --schema <new-schema> --instance-binding <binding.json> --mount-contract <contract.json> [--intro-skipper-data <directory>]

The PostgreSQL schema and its control schema must not already exist. The source
must be a pinned Jellyfin SQLite database on writable storage. The command holds
an SQLite write barrier only while creating a private point-in-time snapshot and
imports that snapshot. Binding and mount contract files are mandatory and are
never inferred from a storage URL. A sibling introskipper directory is imported
automatically for jellyfin.db. Use --intro-skipper-data to select another location.
`;

async function dropCreatedPostgresTarget(database: PostgresDatabase) {
  if (typeof database?.dropSchemasCreatedByThisOpen !== 'function') {
    throw new Error('PostgreSQL target does not expose proof that this invocation created its schemas');
  }
  await database.dropSchemasCreatedByThisOpen();
}

function sourceEnvelope(source: SqliteDatabase) {
  const canonical = canonicalNativeSqliteSchema(source.schema.canonicalFingerprint);
  return {
    ...canonical,
    history: source.schema.history,
    sqliteSequence: source.schema.sqliteSequence,
  };
}

interface ImportOptions {
  environment?: NodeJS.ProcessEnv;
  relocation?: InstanceRelocation;
  createSource?: (...args: ConstructorParameters<typeof SqliteDatabase>) => SqliteDatabase | Promise<SqliteDatabase>;
  createSourceSnapshot?: Parameters<typeof snapshotJellyfinAndSkipper>[2];
  openPostgres?: typeof PostgresDatabase.open;
  assertEnvelope?: (envelope: ReturnType<typeof sourceEnvelope>) => void;
  transfer?: typeof transferDatabase;
  initializeTarget?: (database: PostgresDatabase) => unknown;
  dropTarget?: (database: PostgresDatabase) => unknown;
}

export async function importJellyfinSqlite(argv: readonly string[], {
  environment = process.env,
  relocation,
  createSource = (filename, options) => new SqliteDatabase(filename, options),
  createSourceSnapshot,
  openPostgres = options => PostgresDatabase.open(options),
  assertEnvelope = assertPinnedJellyfinEnvelope,
  transfer = transferDatabase,
  initializeTarget = database => database.initializeRuntimeSchema(),
  dropTarget = dropCreatedPostgresTarget,
}: ImportOptions = {}) {
  const options = parseNamedOptions(argv, {
    required: ['--source', '--schema', '--instance-binding', '--mount-contract'],
    optional: ['--postgres-url', '--postgres-url-env', '--intro-skipper-data'],
  });
  const connectionString = readExplicitPostgresUrl(options, environment);
  const schema = readExplicitPostgresSchema(options);
  const [sourceFilename, bindingInput, contractInput] = await Promise.all([
    assertRegularInputFile(options['--source'], 'SQLite source'),
    readStableJsonFile(options['--instance-binding'], 'Instance binding', canonicalInstanceBinding),
    readStableJsonFile(options['--mount-contract'], 'Portable mount contract', canonicalPortableMountContract),
  ]);

  const skipper = options['--intro-skipper-data'] ?? (path.basename(sourceFilename).toLowerCase() === 'jellyfin.db'
    ? path.join(path.dirname(sourceFilename), 'introskipper') : null);
  let snapshot: Awaited<ReturnType<typeof snapshotJellyfinAndSkipper>>['main'] | undefined;
  let companions: Awaited<ReturnType<typeof snapshotJellyfinAndSkipper>>['companions'] = [];
  try {
    ({ main: snapshot, companions } = await snapshotJellyfinAndSkipper(sourceFilename, skipper, createSourceSnapshot));
    if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.filename !== 'string'
      || !snapshot.filename || typeof snapshot.assertUnchanged !== 'function'
      || typeof snapshot.close !== 'function') {
      throw new TypeError('SQLite source snapshot provider returned an invalid resource');
    }
    if (options['--intro-skipper-data'] && !companions.length)
      throw new Error('No recognized Intro Skipper database files in the requested directory');
  }
  catch (cause) {
    const error = cliError('SOURCE_SQLITE_SNAPSHOT_FAILED',
      `The SQLite source could not be captured behind a write barrier: ${errorMessage(cause)}`,
      databaseCliExitCodes.operation, cause);
    throw combineOperationAndCleanupError(error, await closeResources([snapshot, ...(companions ?? []).map(file => file.snapshot)]),
      'SOURCE_SQLITE_CLOSE_FAILED');
  }
  const snapshots = [snapshot, ...companions.map(file => file.snapshot)];

  let source;
  try {
    await snapshot.assertUnchanged();
    source = await createSource(snapshot.filename, { readOnly: true, requireMigrationHistory: true });
    assertEnvelope(sourceEnvelope(source));
    await snapshot.assertUnchanged();
  } catch (cause) {
    const error = cliError('SOURCE_SQLITE_INCOMPATIBLE',
      `SQLite source validation failed: ${errorMessage(cause)}`,
      databaseCliExitCodes.compatibility, cause);
    throw combineOperationAndCleanupError(error, await closeResources([source, ...snapshots]), 'SOURCE_SQLITE_CLOSE_FAILED');
  }

  let target;
  try {
    // Runtime expression/covering indexes are intentionally built after the
    // bulk load so PostgreSQL can construct each one set-wise exactly once.
    target = await openPostgres({
      connectionString,
      schema,
      create: true,
      deferRuntimeSchemaInitialization: true,
    });
  } catch (cause) {
    const error = cliError('POSTGRES_TARGET_CREATE_FAILED',
      `The new PostgreSQL target could not be created: ${errorMessage(cause)}`,
      databaseCliExitCodes.postgres, cause);
    throw combineOperationAndCleanupError(error, await closeResources([source, ...snapshots]), 'SOURCE_SQLITE_CLOSE_FAILED');
  }

  let result, operationError, skipperFiles;
  try {
    await snapshot.assertUnchanged();
    const transferOptions = {
      instanceBinding: bindingInput.value,
      portableMountContract: contractInput.value,
      ...relocation && { relocation },
    };
    try { result = await transfer(source, target, transferOptions); }
    catch (cause) {
      if (failureProperty(cause, 'code') !== postgresCommitOutcomeUnknownCode) throw cause;
      // The first COMMIT may already be durable. Re-running with the identical
      // immutable snapshot lets the persisted receipt prove success or fail
      // closed if the target contains anything else.
      await snapshot.assertUnchanged();
      result = await transfer(source, target, transferOptions);
    }
    await snapshot.assertUnchanged();
    await initializeTarget(target);
    skipperFiles = await captureSkipperData(target, companions);
  } catch (cause) {
    operationError = cliError('SQLITE_IMPORT_FAILED', `The SQLite to PostgreSQL import failed: ${errorMessage(cause)}`,
      databaseCliExitCodes.operation, cause);
  }

  const cleanupErrors = [];
  if (operationError) {
    try { await dropTarget(target); }
    catch (error) { cleanupErrors.push(error); }
  }
  cleanupErrors.push(...await closeResources([target, source, ...snapshots]));
  if (operationError) {
    throw combineOperationAndCleanupError(operationError, cleanupErrors, 'SQLITE_IMPORT_CLEANUP_FAILED');
  }
  if (cleanupErrors.length) {
    throw cliError('SQLITE_IMPORT_CLOSE_FAILED',
      `The import committed, but resource cleanup failed: ${cleanupErrors.map(errorMessage).join('; ')}`,
      databaseCliExitCodes.operation, new AggregateError(cleanupErrors));
  }

  if (!result) throw new Error('The transfer completed without a verification result.');
  return {
    ok: true,
    operation: 'sqlite-to-postgres',
    source: sourceFilename,
    schema,
    ...(skipperFiles ? { introSkipperDatabases: skipperFiles } : {}),
    nativeSchemaFingerprint: result.nativeSchemaFingerprint,
    migrationHistoryRows: result.migrationHistory.length,
    tables: result.tables,
    mountIds: contractInput.value.mounts.map(mount => mount.mountId),
    verified: result.verified === true,
  };
}

export async function runImportJellyfinCli(argv = process.argv.slice(2),
  options: ImportOptions & Pick<Parameters<typeof runDatabaseCli>[0], 'stdout' | 'stderr'> = {}) {
  return runDatabaseCli({
    argv,
    usage: importJellyfinUsage,
    operation: args => importJellyfinSqlite(args, options),
    stdout: options.stdout,
    stderr: options.stderr,
    environment: options.environment,
  });
}

if (isCliEntry(import.meta)) {
  process.exitCode = await runImportJellyfinCli();
}
