import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isMainThread } from 'node:worker_threads';
import { lstat, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { inspectInstanceConfiguration } from './configuration.js';
import { PostgresDatabase } from './database/postgres.js';
import { verifyPostgresTransferContract } from './database/postgres-transfer-contract.js';
import { defaultPluginDirectory, PluginHost } from './plugins/host.js';
import { defaultStorageConfigurationPath, validateStorageConfiguration } from './storage-bootstrap.js';
import { failureProperty } from './core/operation-failure.js';
import { offlineHandoff } from './migration/offline-handoff.js';
import { readEmbyImportManifest } from './migration/emby/files.js';
import { verifyMetadataVolume } from './migration/metadata-volume.js';
import type { PortableMountContract } from './storage/portable-mount-contract.js';

export type ProductionEnvironment = Readonly<Record<string, string | undefined>>;

export interface ProductionTarget {
  readonly instancePath: string;
  readonly postgresSchema: string;
  readonly storageConfigurationPath: string | null;
  readonly postgresUrlEnvironment: string;
}

const selectionNames = ['MEDIAMANAGER_INSTANCE', 'MEDIAMANAGER_POSTGRES_SCHEMA', 'MEDIAMANAGER_STORAGE'];
// A plain spread loses Windows main-thread process.env's case-insensitive
// names. Workers and POSIX retain their native case-sensitive lookup.
const environmentName = (name: string) => process.platform === 'win32' && isMainThread ? name.toUpperCase() : name;
const captureEnvironment = (environment: ProductionEnvironment) => Object.fromEntries(Object.entries(environment)
  .map(([name, value]) => [environmentName(name), value]));
const absolutePath = (value: unknown, label: string) => {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\0\r\n]/u.test(value)) {
    throw new TypeError(`${label} must be an absolute filesystem path.`);
  }
  return path.resolve(value);
};

async function withCleanup<Result>(operation: () => Result, cleanup: () => unknown, message: string): Promise<Awaited<Result>> {
  let outcome: { value: Awaited<Result> } | { error: unknown };
  try { outcome = { value: await operation() }; }
  catch (error) { outcome = { error }; }
  try { await cleanup(); }
  catch (error) {
    if ('error' in outcome) {
      const primary = outcome.error, detail = failureProperty(primary, 'message');
      throw new AggregateError([primary, error], detail == null ? message : String(detail), { cause: primary });
    }
    throw error;
  }
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

export function canonicalProductionTarget(value: unknown): ProductionTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'instancePath,postgresSchema,postgresUrlEnvironment,storageConfigurationPath') {
    throw new TypeError('A production target requires exactly instancePath, postgresSchema, storageConfigurationPath and postgresUrlEnvironment.');
  }
  const properties: Record<string, unknown> = Object(value);
  const { postgresSchema, postgresUrlEnvironment } = properties;
  if (typeof postgresSchema !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,39}$/u.test(postgresSchema)) {
    throw new TypeError('Production target postgresSchema must be a PostgreSQL identifier of at most 40 ASCII characters.');
  }
  if (typeof postgresUrlEnvironment !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(postgresUrlEnvironment)
    || [...selectionNames, 'MEDIAMANAGER_TARGET'].includes(environmentName(postgresUrlEnvironment))) {
    throw new TypeError('Production target postgresUrlEnvironment must name one connection environment variable.');
  }
  return Object.freeze({ instancePath: absolutePath(properties.instancePath, 'Production target instancePath'),
    postgresSchema,
    storageConfigurationPath: properties.storageConfigurationPath === null ? null
      : absolutePath(properties.storageConfigurationPath, 'Production target storageConfigurationPath'),
    postgresUrlEnvironment });
}

export async function readProductionTarget(filename: unknown) {
  const file = await open(absolutePath(filename, 'Production target filename'), 'r');
  return withCleanup(async () => {
    if (!(await file.stat()).isFile()) throw new TypeError('Production target must be a regular file.');
    return canonicalProductionTarget(JSON.parse(await file.readFile('utf8')));
  }, () => file.close(), 'Production target read and close failed.');
}

function connectionValue(target: ProductionTarget, environment: ProductionEnvironment) {
  const value = environment[environmentName(target.postgresUrlEnvironment)];
  if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/u.test(value)) {
    throw new Error(`Production target connection environment variable ${target.postgresUrlEnvironment} is required.`);
  }
  return value;
}

/** Resolve one startup selection before any asynchronous instance/database work. */
export async function resolveProductionEnvironment(environment: ProductionEnvironment): Promise<ProductionEnvironment> {
  const captured = captureEnvironment(environment);
  if (captured.MEDIAMANAGER_TARGET === undefined) return captured;
  if (selectionNames.some(name => captured[name] !== undefined)) {
    throw new Error('MEDIAMANAGER_TARGET cannot be combined with direct instance, schema or storage selection.');
  }
  const target = await readProductionTarget(captured.MEDIAMANAGER_TARGET);
  if (captured.MEDIAMANAGER_POSTGRES !== undefined && environmentName(target.postgresUrlEnvironment) !== 'MEDIAMANAGER_POSTGRES') {
    throw new Error('MEDIAMANAGER_TARGET cannot be combined with an unrelated MEDIAMANAGER_POSTGRES connection.');
  }
  delete captured.MEDIAMANAGER_TARGET;
  return { ...captured, MEDIAMANAGER_INSTANCE: target.instancePath, MEDIAMANAGER_POSTGRES_SCHEMA: target.postgresSchema,
    MEDIAMANAGER_POSTGRES: connectionValue(target, captured),
    ...(target.storageConfigurationPath === null ? {} : { MEDIAMANAGER_STORAGE: target.storageConfigurationPath }) };
}

export async function verifyProductionDatabaseContract(
  database: Parameters<typeof verifyPostgresTransferContract>[0], expectedServerId: string
): Promise<PortableMountContract> {
  const contract = await verifyPostgresTransferContract(database, {
    expectedServerId, requirePinnedEnvelope: true, requirePortableMountContract: true,
  });
  if (!contract.portableMountContract) throw new Error('The PostgreSQL schema has no portable VFS mount contract.');
  return contract.portableMountContract;
}

/** Publish a verified choice for the next process; existing runtimes retain their owners. */
export async function publishProductionTarget(
  filename: unknown, value: unknown, { environment = process.env }: { environment?: ProductionEnvironment } = {}
) {
  const capturedEnvironment = captureEnvironment(environment);
  const target = canonicalProductionTarget(value), connectionString = connectionValue(target, capturedEnvironment);
  const requested = absolutePath(filename, 'Production target filename');
  const settings = await inspectInstanceConfiguration(target.instancePath);
  const verifyOwnership = async () => {
    if (await offlineHandoff(target.instancePath))
      throw new Error('This instance handed off its metadata. Keep it stopped and import the active server into a new instance.');
    const embyImport = await readEmbyImportManifest(target.instancePath);
    await verifyMetadataVolume(target.instancePath, settings.serverId, settings.metadataPath, embyImport?.handoff?.artwork);
  };
  await verifyOwnership();
  const database = await PostgresDatabase.open({ connectionString, schema: target.postgresSchema, deferRuntimeSchemaInitialization: true });
  await withCleanup(async () => {
    const mounts = await verifyProductionDatabaseContract(database, settings.serverId);
    if (target.storageConfigurationPath === null && mounts.mounts.length) {
      throw new Error('Production target storage configuration is required by the persisted portable VFS mount contract.');
    }
    const pluginDirectory = defaultPluginDirectory(settings.programDataPath);
    const storageFile = target.storageConfigurationPath ?? defaultStorageConfigurationPath(pluginDirectory);
    let contents;
    try { contents = await readFile(storageFile, 'utf8'); }
    catch (error) {
      // With no explicit selection the first startup initializes a missing definition.
      if (failureProperty(error, 'code') === 'ENOENT' && target.storageConfigurationPath === null) return;
      throw error;
    }
    await validateStorageConfiguration(JSON.parse(contents), mounts, { configurationFile: storageFile,
      openPlugins: () => PluginHost.open({ snapshotOf: pluginDirectory }) });
  }, () => database.close(), 'Production target verification and PostgreSQL close failed.');
  const directory = await realpath(path.dirname(requested)), destination = path.join(directory, path.basename(requested));
  try {
    if (!(await lstat(destination)).isFile()) throw new TypeError('An existing production target must be a regular file.');
  } catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
  const temporary = path.join(directory, '.' + path.basename(destination) + '.' + randomUUID() + '.tmp');
  let created = false;
  await withCleanup(async () => {
    const file = await open(temporary, 'wx', 0o600);
    created = true;
    await withCleanup(async () => { await file.writeFile(JSON.stringify(target, null, 2) + '\n'); await file.sync(); },
      () => file.close(), 'Production target write and close failed.');
    await verifyOwnership();
    // Windows may briefly deny replacement while another process reads the
    // target. Retry the same atomic rename without removing the current file.
    const deadline = performance.now() + 1000;
    for (;;) {
      try { await rename(temporary, destination); break; }
      catch (error) {
        const code = failureProperty(error, 'code');
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES') || performance.now() >= deadline) throw error;
        await delay(10);
      }
    }
    created = false;
  }, async () => { if (created) await rm(temporary, { force: true }); }, 'Production target publication and temporary-file cleanup failed.');
  return { filename: destination, target };
}
