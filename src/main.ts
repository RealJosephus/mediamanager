import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgresDatabase } from './database/postgres.js';
import { quoteIdentifier } from './database/model.js';
import { createRuntime } from './runtime.js';
import { readInstanceConfiguration } from './configuration.js';
import { resolveProductionEnvironment, verifyProductionDatabaseContract } from './production-target.js';
import type { ProductionEnvironment } from './production-target.js';
import { readMediaEncoderStartupOptions } from './playback/encoder-startup.js';
import { readPublishedServerStartupOptions } from './network/startup.js';
import { SystemLifecycle } from './system/lifecycle.js';
import type { LifecycleControl, RuntimeOwner } from './system/lifecycle.js';
import { BackupRestored } from './system/backups.js';
import { readEmbyImportManifest } from './migration/emby/files.js';
import { repairEmbyPostgresFolders } from './migration/emby/folder-classification.js';

type RuntimeApplication = Awaited<ReturnType<typeof createRuntime>>;
type RunningProductionInstance = Omit<RuntimeApplication, 'close'> & { close(): Promise<void> };

interface ProductionStartOptions {
  environment?: ProductionEnvironment;
  args?: string[];
  onError?: (error: unknown, detail?: unknown) => unknown;
  systemLifecycle?: LifecycleControl;
  onApplication?: (owner: RuntimeOwner) => unknown;
  _restoreAttempts?: number;
}

function optionalEnvironmentInteger(environment: ProductionEnvironment, name: string, minimum: number, description: string) {
  const raw = environment[name];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^(?:0|[1-9]\d*)$/u.test(raw)) {
    throw new Error(`${name} must be ${description}.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`${name} must be ${description}.`);
  return value;
}

export function readPostgresPoolOptions(environment: ProductionEnvironment) {
  const max = optionalEnvironmentInteger(environment, 'MEDIAMANAGER_POSTGRES_POOL_MAX', 1, 'a positive integer');
  const connectionTimeoutMillis = optionalEnvironmentInteger(environment, 'MEDIAMANAGER_POSTGRES_CONNECT_TIMEOUT_MS', 0, 'a non-negative integer');
  const idleTimeoutMillis = optionalEnvironmentInteger(environment, 'MEDIAMANAGER_POSTGRES_IDLE_TIMEOUT_MS', 0, 'a non-negative integer');
  return {
    ...(max !== undefined && { max }),
    ...(connectionTimeoutMillis !== undefined && { connectionTimeoutMillis }),
    ...(idleTimeoutMillis !== undefined && { idleTimeoutMillis })
  };
}

export { verifyProductionDatabaseContract };

export async function prepareProductionDatabase(database: PostgresDatabase, expectedServerId: string) {
  const portableMountContract = await verifyProductionDatabaseContract(database, expectedServerId);
  await database.initializeRuntimeSchema();
  return portableMountContract;
}

export async function startProductionInstance({ environment = process.env, args = [], onError = error => console.error(error),
  systemLifecycle, onApplication, _restoreAttempts = 0 }: ProductionStartOptions = {}): Promise<RunningProductionInstance> {
  environment = await resolveProductionEnvironment(environment);
  if (environment.MEDIAMANAGER_DATABASE !== undefined) {
    throw new Error('MEDIAMANAGER_DATABASE is no longer supported; the production runtime always uses PostgreSQL.');
  }
  if (typeof environment.MEDIAMANAGER_POSTGRES !== 'string' || !environment.MEDIAMANAGER_POSTGRES.trim()) {
    throw new Error('MEDIAMANAGER_POSTGRES is required for the PostgreSQL runtime.');
  }
  if (typeof environment.MEDIAMANAGER_POSTGRES_SCHEMA !== 'string' || !environment.MEDIAMANAGER_POSTGRES_SCHEMA.trim()) {
    throw new Error('MEDIAMANAGER_POSTGRES_SCHEMA is required for the PostgreSQL runtime.');
  }
  const poolOptions = readPostgresPoolOptions(environment);
  const instance = environment.MEDIAMANAGER_INSTANCE;
  if (!instance) throw new Error('MEDIAMANAGER_INSTANCE must point to a Jellyfin-compatible instance configuration directory.');
  const mediaEncoderOptions = readMediaEncoderStartupOptions({ args, environment });
  const networkStartup = readPublishedServerStartupOptions({ args, environment });
  const settings = await readInstanceConfiguration(instance, { onError, requireExistingIdentity: true });
  const database = await PostgresDatabase.open({
    connectionString: environment.MEDIAMANAGER_POSTGRES,
    schema: environment.MEDIAMANAGER_POSTGRES_SCHEMA,
    deferRuntimeSchemaInitialization: true,
    ...poolOptions
  });
  let portableMountContract;
  try {
    portableMountContract = await prepareProductionDatabase(database, settings.serverId);
  } catch (error) {
    try { await database.close(); }
    catch (closeError) {
      try { await onError(closeError); }
      catch { /* Cleanup reporting must never replace the startup failure. */ }
    }
    throw error;
  }
  let application: RuntimeApplication | undefined;
  let closing: Promise<void> | undefined;
  let databaseOwnedByCaller = true;
  const close = () => closing ??= (async () => {
    const errors: unknown[] = [];
    // Runtime owns admission, scan cancellation and dependency drain as one
    // lifecycle, including configuration saves accepted before shutdown.
    try {
      if (application) await application.close();
      else if (databaseOwnedByCaller) await database.close();
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'The production instance could not close every resource.');
  })();
  try {
    if (!environment.MEDIAMANAGER_STORAGE && portableMountContract.mounts.length) {
      throw new Error('MEDIAMANAGER_STORAGE is required by the persisted portable VFS mount contract.');
    }
    const embyImport = await readEmbyImportManifest(instance);
    await repairEmbyPostgresFolders(database, embyImport?.originIdentity);
    let skipperProjection = false;
    if (database instanceof PostgresDatabase) {
      const format = quoteIdentifier(database.controlSchema) + '.intro_skipper_format';
      if ((await database.client.query<{ relation: string | null }>('SELECT to_regclass($1) AS relation', [format])).rows[0].relation)
        skipperProjection = Boolean((await database.client.query('SELECT 1 FROM ' + format + ' LIMIT 1')).rowCount);
    }
    const runtimeOptions = {
      ...settings,
      ...networkStartup,
      storageConfiguration: environment.MEDIAMANAGER_STORAGE, environment, portableMountContract,
      mediaEncoderOptions,
      importedMarkerReader: embyImport?.embyChapterMarkers === true,
      skipperProjection,
      systemLifecycle,
      database,
      onError,
      autoDiscoveryOptions: {},
      onDatabaseOwnershipTransferred() { databaseOwnedByCaller = false; }
    };
    application = await createRuntime(runtimeOptions);
    onApplication?.({ close });
    await application.start();
    return { ...application, close };
  } catch (error) {
    try { await close(); }
    catch (closeError) {
      try { await onError(closeError); }
      catch { /* Cleanup reporting must never replace the startup failure. */ }
    }
    if (error instanceof BackupRestored) {
      if (systemLifecycle?.closing) throw Object.assign(new Error('Backup restore completed during shutdown.', { cause: error }), { code: 'closed' });
      if (_restoreAttempts >= 3) throw new Error('Backup restore reload exceeded its retry limit.', { cause: error });
      return startProductionInstance({ environment, args, onError, systemLifecycle, onApplication, _restoreAttempts: _restoreAttempts + 1 });
    }
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // A published target selects the next process. Runtime restarts keep this
  // process's captured instance, database and storage selection.
  const environment = resolveProductionEnvironment(process.env);
  const lifecycle = new SystemLifecycle<RunningProductionInstance>({
    start: async ownership => startProductionInstance({ environment: await environment, args: process.argv.slice(2), ...ownership }),
    onReady(application) {
      for (const listener of application.networkHost.listeners) {
        const address = listener.address.includes(':') ? '[' + listener.address + ']' : listener.address;
        console.log(`MediaManager listening on ${listener.scheme}://${address}:${listener.port}.`);
      }
    },
  });
  const stop = () => { void lifecycle.close().catch(() => {}); };
  const stopSignals = ['SIGINT', 'SIGTERM'] as const;
  for (const signal of stopSignals) process.once(signal, stop);
  try { await lifecycle.run(); }
  catch (error) { console.error(error); process.exitCode = 1; }
  finally { for (const signal of stopSignals) process.removeListener(signal, stop); }
}
