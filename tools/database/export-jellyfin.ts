import { isCliEntry } from '../cli-entry.ts';
import path from 'node:path';
import { isServerIdentity } from '../../src/core/server-identity.js';
import { openSkipperPublication, stageSkipperData } from './intro-skipper-data.ts';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { verifyPostgresTransferContract } from '../../src/database/postgres-transfer-contract.js';
import { exportCurrentSqlite, type InstanceRelocation } from '../../src/migration/database-transfer.js';
import { pendingJellyfinLogins } from '../../src/migration/jellyfin-stream.js';
import { canonicalPortableMountContract } from '../../src/storage/portable-mount-contract.js';
import {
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

export const exportJellyfinUsage = `
Usage:
  npm run db:export -- (--postgres-url <url> | --postgres-url-env <name>) --schema <schema> --output <new-jellyfin.db> [--target-mount-contract <contract.json>] [--intro-skipper-output <directory>] [--expect-server-id <id>]

Run on the receiving computer to build the SQLite file there from a remote
PostgreSQL connection. Use a private connection and check the server ID.
Rows are read in batches. No SQLite export is staged on the database host.

An existing output is accepted only after verification against the current
PostgreSQL snapshot. Export never replaces an existing file. Export uses the
portable mount contract persisted in PostgreSQL. An optional target contract may
explicitly retarget identity paths between Windows and POSIX without changing
mount IDs or VFS access roots. Use --intro-skipper-output to restore the plugin's
captured databases to the chosen directory alongside the Jellyfin database.
`;

interface ExportOptions {
  verifiedState?: (result: Awaited<ReturnType<typeof exportCurrentSqlite>>) => void;
  relocation?: InstanceRelocation;
  environment?: NodeJS.ProcessEnv;
  openPostgres?: typeof PostgresDatabase.open;
  verifyPostgres?: (database: PostgresDatabase) => unknown;
  exportSqlite?: typeof exportCurrentSqlite;
  afterMainPublish?: () => unknown;
}

export async function exportJellyfinSqlite(argv: readonly string[], {
  environment = process.env,
  verifiedState,
  relocation,
  openPostgres = options => PostgresDatabase.open(options),
  verifyPostgres = database => verifyPostgresTransferContract(database, {
    requirePinnedEnvelope: true,
    requirePortableMountContract: true,
  }),
  exportSqlite = exportCurrentSqlite,
  afterMainPublish,
}: ExportOptions = {}) {
  const options = parseNamedOptions(argv, {
    required: ['--schema', '--output'],
    optional: ['--postgres-url', '--postgres-url-env', '--target-mount-contract', '--intro-skipper-output', '--expect-server-id'],
  });
  const expected = options['--expect-server-id'];
  if (expected && !isServerIdentity(expected)) throw new Error('Invalid expected server identity.');
  const connectionString = readExplicitPostgresUrl(options, environment);
  const schema = readExplicitPostgresSchema(options);
  const output = path.resolve(options['--output']);
  const targetContract = options['--target-mount-contract']
    ? (await readStableJsonFile(options['--target-mount-contract'], 'Target portable mount contract',
      canonicalPortableMountContract)).value
    : undefined;

  let source;
  try { source = await openPostgres({ connectionString, schema, deferRuntimeSchemaInitialization: true }); }
  catch (cause) {
    throw cliError('POSTGRES_SOURCE_OPEN_FAILED',
      `The PostgreSQL export source could not be opened: ${errorMessage(cause)}`,
      databaseCliExitCodes.postgres, cause);
  }

  let result, operationError, publication;
  let pendingLogins = 0;
  let skipper: Awaited<ReturnType<typeof stageSkipperData>> | undefined;
  try {
    await verifyPostgres(source);
    const exportOptions: NonNullable<Parameters<typeof exportCurrentSqlite>[2]> = {
      ...targetContract && { targetPortableMountContract: targetContract },
      ...relocation && { instanceStatePaths: relocation.instanceStatePaths, targetInstanceStatePaths: relocation.targetInstanceStatePaths },
    };
    const companion = options['--intro-skipper-output'] && path.resolve(options['--intro-skipper-output']);
    if (companion) publication = await openSkipperPublication(companion, output);
    const stage = publication?.stage;
    exportOptions.readSourceSnapshot = async session => {
      if (session.dialect !== 'postgres') throw new Error('Export requires the PostgreSQL source snapshot.');
      if (expected && (await session.readInstanceBinding())?.serverId !== expected)
        throw new Error('PostgreSQL is bound to a different MediaManager instance.');
      pendingLogins = await pendingJellyfinLogins(session);
      if (stage) skipper = await stageSkipperData(session, stage);
    };
    result = await exportSqlite(source, output, exportOptions);
    if (publication) {
      if (afterMainPublish) await afterMainPublish();
      if (!skipper) throw new Error('The export did not stage its Intro Skipper snapshot.');
      await publication.publish(skipper.files);
    }
  } catch (cause) {
    operationError = cliError('SQLITE_EXPORT_FAILED', `The PostgreSQL to SQLite export failed: ${errorMessage(cause)}`,
      databaseCliExitCodes.operation, cause);
  }
  const cleanupErrors = await closeResources([publication, source]);
  if (operationError) {
    throw combineOperationAndCleanupError(operationError, cleanupErrors, 'SQLITE_EXPORT_CLEANUP_FAILED');
  }
  if (cleanupErrors.length) {
    throw cliError('SQLITE_EXPORT_CLOSE_FAILED',
      `The SQLite export was published, but PostgreSQL cleanup failed: ${cleanupErrors.map(errorMessage).join('; ')}`,
      databaseCliExitCodes.operation, new AggregateError(cleanupErrors));
  }

  if (!result) throw new Error('The transfer completed without a verification result.');
  verifiedState?.(result);
  return {
    ok: true,
    operation: 'postgres-to-sqlite',
    ...pendingLogins && { pendingLogins },
    ...(expected && { serverId: expected }),
    schema,
    ...(skipper?.files.length ? {
      introSkipperDatabases: skipper.files.map(file => file.name),
      ...(skipper.baseline ? { introSkipperCapture: skipper.baseline } : {}),
    } : {}),
    output,
    nativeSchemaFingerprint: result.nativeSchemaFingerprint,
    migrationHistoryRows: result.migrationHistory.length,
    tables: result.tables,
    pathProjection: result.pathProjection,
    portableMountContract: result.portableMountContract,
    verified: result.verified === true,
  };
}

export async function runExportJellyfinCli(argv = process.argv.slice(2),
  options: ExportOptions & Pick<Parameters<typeof runDatabaseCli>[0], 'stdout' | 'stderr'> = {}) {
  return runDatabaseCli({
    argv,
    usage: exportJellyfinUsage,
    operation: args => exportJellyfinSqlite(args, options),
    stdout: options.stdout,
    stderr: options.stderr,
    environment: options.environment,
  });
}

if (isCliEntry(import.meta)) {
  process.exitCode = await runExportJellyfinCli();
}
