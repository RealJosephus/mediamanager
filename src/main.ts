import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgresDatabase } from './database/postgres.js';
import { quoteIdentifier } from './database/model.js';
import { createRuntime, type RuntimeOptions } from './runtime.js';
import { failureProperty } from './core/operation-failure.js';
import { readInstanceConfiguration } from './configuration.js';
import { resolveProductionEnvironment, verifyProductionDatabaseContract } from './production-target.js';
import type { ProductionEnvironment } from './production-target.js';
import { readMediaEncoderStartupOptions } from './playback/encoder-startup.js';
import { readPublishedServerStartupOptions } from './network/startup.js';
import { SystemLifecycle } from './system/lifecycle.js';
import type { MigrationControl } from './http/migration-routes.js';
import type { LifecycleControl, RuntimeOwner } from './system/lifecycle.js';
import { BackupRestored } from './system/backups.js';
import { readEmbyImportManifest } from './migration/emby/files.js';
import { offlineHandoff } from './migration/offline-handoff.js';
import { verifyMetadataVolume } from './migration/metadata-volume.js';
import { serveHandoff } from './http/handoff-receipt.js';

type RuntimeApplication = Awaited<ReturnType<typeof createRuntime>>;
export type RunningProductionInstance = Omit<RuntimeApplication, 'close'> & { close(): Promise<void> };

interface ProductionStartOptions {
  environment?: ProductionEnvironment;
  args?: string[];
  onError?: (error: unknown, detail?: unknown) => unknown;
  systemLifecycle?: LifecycleControl;
  migration?: MigrationControl;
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

export async function prepareProductionDatabase(
  database: Parameters<typeof verifyProductionDatabaseContract>[0] & Pick<PostgresDatabase, 'initializeRuntimeSchema'>,
  expectedServerId: string,
) {
  const portableMountContract = await verifyProductionDatabaseContract(database, expectedServerId);
  await database.initializeRuntimeSchema();
  return portableMountContract;
}

export async function startProductionInstance(options: ProductionStartOptions = {}): Promise<RunningProductionInstance> {
  const listeners: NonNullable<RuntimeOptions['restoreListeners']> = {};
  try { return await startProductionAttempt(options, listeners); }
  finally {
    // A restore can fail before the next runtime reaches its bind step.
    // In that case there is no new owner to close the old reservation.
    await listeners.previous?.host.close();
  }
}

async function startProductionAttempt({ environment = process.env, args = [], migration, onError = error => console.error(error),
  systemLifecycle, onApplication, _restoreAttempts = 0 }: ProductionStartOptions,
  restoreListeners: NonNullable<RuntimeOptions['restoreListeners']>): Promise<RunningProductionInstance> {
  environment = await resolveProductionEnvironment(environment);
  if (typeof environment.MEDIAMANAGER_POSTGRES !== 'string' || !environment.MEDIAMANAGER_POSTGRES.trim()) {
    throw new Error('MEDIAMANAGER_POSTGRES is required for the PostgreSQL runtime.');
  }
  if (typeof environment.MEDIAMANAGER_POSTGRES_SCHEMA !== 'string' || !environment.MEDIAMANAGER_POSTGRES_SCHEMA.trim()) {
    throw new Error('MEDIAMANAGER_POSTGRES_SCHEMA is required for the PostgreSQL runtime.');
  }
  const poolOptions = readPostgresPoolOptions(environment);
  const instance = environment.MEDIAMANAGER_INSTANCE;
  if (!instance) throw new Error('Set MEDIAMANAGER_INSTANCE to the instance configuration directory.');
  if (await offlineHandoff(instance)) throw new Error('This instance handed off its metadata. Keep it stopped and import the active server into a new instance.');
  const mediaEncoderOptions = readMediaEncoderStartupOptions({ args, environment });
  const networkStartup = readPublishedServerStartupOptions({ args, environment });
  const settings = await readInstanceConfiguration(instance, { onError, requireExistingIdentity: true });
  const embyImport = await readEmbyImportManifest(instance);
  await verifyMetadataVolume(instance, settings.serverId, settings.metadataPath, embyImport?.handoff?.artwork);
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
  let closeRuntime: RuntimeApplication['close'] | undefined;
  let closing: Promise<void> | undefined;
  let databaseOwnedByCaller = true;
  const close = () => closing ??= (async () => {
    const errors: unknown[] = [];
    // Runtime owns admission, scan cancellation and dependency drain as one
    // lifecycle, including configuration saves accepted before shutdown.
    try {
      if (closeRuntime) await closeRuntime();
      else if (databaseOwnedByCaller) await database.close();
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'The production instance could not close every resource.');
  })();
  try {
    if (!environment.MEDIAMANAGER_STORAGE && portableMountContract.mounts.length) {
      throw new Error('MEDIAMANAGER_STORAGE is required by the persisted portable VFS mount contract.');
    }
    let skipperProjection = false;
    if (database instanceof PostgresDatabase) {
      const format = quoteIdentifier(database.controlSchema) + '.intro_skipper_format';
      skipperProjection = Boolean((await database.client.query('SELECT 1 FROM ' + format + ' LIMIT 1')).rowCount);
    }
    const runtimeOptions = {
      ...settings,
      ...networkStartup,
      reserveListeners: true, restoreListeners,
      storageConfiguration: environment.MEDIAMANAGER_STORAGE, environment, portableMountContract,
      mediaEncoderOptions,
      importedMarkerReader: embyImport?.embyChapterMarkers === true,
      skipperProjection,
      systemLifecycle,
      migration,
      database,
      onError,
      autoDiscoveryOptions: {},
      onDatabaseOwnershipTransferred() { databaseOwnedByCaller = false; }
    };
    const application = await createRuntime(runtimeOptions);
    closeRuntime = application.close.bind(application);
    const running = Object.assign(application, { close });
    onApplication?.(running);
    await running.start();
    return running;
  } catch (error) {
    try { await close(); }
    catch (closeError) {
      try { await onError(closeError); }
      catch { /* Cleanup reporting must never replace the startup failure. */ }
    }
    if (error instanceof BackupRestored) {
      if (systemLifecycle?.closing) throw Object.assign(new Error('Backup restore completed during shutdown.', { cause: error }), { code: 'closed' });
      if (_restoreAttempts >= 3) throw new Error('Backup restore reload exceeded its retry limit.', { cause: error });
      return startProductionAttempt({ environment, args, migration, onError, systemLifecycle, onApplication,
        _restoreAttempts: _restoreAttempts + 1 }, restoreListeners);
    }
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Ordinary restarts retain the process selection. An explicitly approved
  // import may switch only a target managed by the first-start installer.
  const startup: { serverSelection(env: ProductionEnvironment, afterHandoff: boolean): Promise<ProductionEnvironment>;
    managedSelector(env: ProductionEnvironment): string | undefined } =
    await import(new URL('../tools/database/first-start.ts', import.meta.url).href);
  const selector = startup.managedSelector(process.env);
  const tools: { createMigrationService(env: ProductionEnvironment, selector?: string): MigrationControl } =
    await import(new URL('../tools/database/migration-service.ts', import.meta.url).href);
  let environment = startup.serverSelection(process.env, process.argv.slice(2).includes('--setup-after-handoff'));
  let migration: MigrationControl | undefined;
  const lifecycle = new SystemLifecycle<Pick<RunningProductionInstance, 'networkHost' | 'close'>>({
    async start(ownership) {
      const selected = await environment;
      if (!migration && selected.MEDIAMANAGER_INSTANCE && selected.MEDIAMANAGER_POSTGRES_SCHEMA && selected.MEDIAMANAGER_POSTGRES) {
        migration = tools.createMigrationService(selected, selector);
      }
      const activation = await migration?.beforeStart();
      if (selected.MEDIAMANAGER_INSTANCE) {
        const receipt = await offlineHandoff(selected.MEDIAMANAGER_INSTANCE);
        if (receipt) {
          console.log('Offline handoff complete. Only the receipt is available. Stop MediaManager before starting the destination.');
          if (selector) console.log('To reinstall later, stop the native server and start MediaManager once with --setup-after-handoff.');
          return serveHandoff(selected.MEDIAMANAGER_INSTANCE, receipt);
        }
      }
      if (activation) {
        let next: RunningProductionInstance | undefined;
        try {
          const replacement = tools.createMigrationService(activation.environment, selector);
          next = await startProductionInstance({ environment: activation.environment, args: process.argv.slice(2),
            migration: replacement, ...ownership });
          if (ownership.systemLifecycle.closing) throw new Error('Activation interrupted.');
          await activation.commit();
          migration = replacement;
          environment = Promise.resolve(activation.environment);
          return next;
        } catch {
          try { await next?.close(); }
          finally { await activation.cancel(); }
          if (ownership.systemLifecycle.closing) throw Object.assign(new Error('Closed'), { code: 'closed' });
          console.error('Imported instance could not start. Restoring the previous server.');
        }
      }
      return startProductionInstance({ environment: selected, args: process.argv.slice(2), migration, ...ownership });
    },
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
  catch (error) {
    const port = failureProperty(error, 'port');
    const code = failureProperty(error, 'code');
    if (code === 'EADDRINUSE' && typeof port === 'number')
      console.error('Port ' + port + ' is already in use. Check for an existing server. Free the port or update the selected instance in config/network.xml while stopped, then restart.');
    else if (['28P01', '28000', '3D000', '42501'].includes(String(code)))
      console.error('PostgreSQL rejected access. Check the database name, role, password and schema permissions for the configured connection, then restart.');
    else console.error(error);
    process.exitCode = 1;
  }
  finally { for (const signal of stopSignals) process.removeListener(signal, stop); }
}
