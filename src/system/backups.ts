import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { BackupRollback, collectRetiredRestores, restoreOperationId, retireRestoreDirectory, verifyRestoreVolume } from './backup-rollback.js';
import { parseConfigurationVersion } from '../core/configuration-xml.js';
import { failureProperty } from '../core/operation-failure.js';
import { backupFormat, payloadPath, publicManifest, stageBackupArchive, validateBackupArchiveDirectory, verifyStagedPayload, withBackupArchive, writeBackupArchive } from './backup-archive.js';
import { backupDestination, backupRoots, captureBackupFiles, captureStorageDefinition, preflightBackupVolumes, restoreBackupFile, snapshotBackupFiles, storageDefinitionKey, storageDefinitionTarget, validateHostRestoreTarget, validateRestoreTarget } from './backup-files.js';
import { captureBackupSnapshot, restoreBackupDatabase, validateBackupDatabase } from './backup-database.js';
import type { DomainStore } from '../database/domain-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { createConfiguredStorage } from '../storage-bootstrap.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { BackupOptions, BackupManifest, BackupFile } from './backup-archive.js';
import type { BackupPathApi, BackupPaths, BackupTarget, RestoreBinding } from './backup-files.js';
import type { LifecycleControl } from './lifecycle.js';

type Storage = Awaited<ReturnType<typeof createConfiguredStorage>>;
type StorageGeneration = ReturnType<Storage['retainGeneration']>;
type RestoreOperation<Result> = (files?: StorageFileSystem, binding?: RestoreBinding) => Result;

interface BackupServiceOptions {
  paths: BackupPaths;
  openStorage(): Promise<Pick<Storage, 'configuration' | 'retainGeneration' | 'withStableConfiguration'>>;
  storageConfigurationPath: string;
  withRestoreStorage<Result>(definition: unknown, operation: (files: StorageFileSystem, binding: RestoreBinding) => Result):
    Promise<Awaited<Result>>;
  store: Pick<DomainStore<PostgresDatabase>, 'run' | 'transaction'>;
  serverId?: string;
  serverVersion: string;
}

interface BackupVolumePlan {
  files: BackupFile[];
  destinations: ReadonlyMap<string, BackupTarget>;
  storageDefinition: BackupFile;
}

interface BackupPlan extends BackupVolumePlan {
  payloads: ReadonlyMap<string, string>;
}

const failure = (status: number, message: string) => Object.assign(new Error(message), { status });
const backupEngineVersion = '1.0.0';
const archiveFailureCodes = new Set<unknown>(['invalid-archive', 'ERR_BUFFER_OUT_OF_BOUNDS', 'Z_DATA_ERROR', 'Z_BUF_ERROR', 'ERR_BUFFER_TOO_LARGE']);
const pendingConflictCodes = new Set<unknown>(['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES']);
const fileDigest = /^[0-9a-f]{64}$/u;
const foldLocalPath = (api: BackupPathApi, value: string) => api === path.win32 || process.platform === 'win32' || process.platform === 'darwin'
  ? value.toLowerCase() : value;
const pathsOverlap = (api: BackupPathApi, left: string, right: string) => {
  if (!api.relative || !api.isAbsolute) return false; // URI volumes have no host filesystem path.
  const relative = api.relative(foldLocalPath(api, left), foldLocalPath(api, right));
  return !relative || !api.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + api.sep);
};

function stagedPath({ payloads }: Pick<BackupPlan, 'payloads'>, key: string): string {
  const filename = payloads.get(key);
  if (filename === undefined) throw new Error('Backup payload is missing: ' + key + '.');
  return filename;
}

export class BackupRestored extends Error {}

export class SystemBackups {
  declare readonly paths: BackupPaths;
  declare readonly openStorage: BackupServiceOptions['openStorage'];
  declare readonly storageConfigurationPath: string;
  declare readonly withRestoreStorage: BackupServiceOptions['withRestoreStorage'];
  declare readonly store: BackupServiceOptions['store'];
  declare readonly serverId?: string;
  declare readonly serverVersion: string;
  declare readonly directory: string;
  declare readonly pending: string;

  constructor({ paths, openStorage, storageConfigurationPath, withRestoreStorage, store, serverId, serverVersion }: BackupServiceOptions) {
    Object.assign(this, { paths, openStorage, storageConfigurationPath, withRestoreStorage, store, serverId, serverVersion });
    this.directory = path.join(paths.dataPath, 'backups');
    this.pending = path.join(this.directory, '.restore');
  }

  archivePath(value: unknown) {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw failure(400, 'An archive filename is required.');
    const name = path.win32.basename(value);
    if (!/\.zip$/iu.test(name) || /[:/\\]/u.test(name)) throw failure(404, 'Backup archive not found.');
    return path.join(this.directory, name);
  }

  async manifest(value: unknown) {
    const filename = this.archivePath(value);
    try { return await withBackupArchive(filename, archive => publicManifest(filename, archive.json('manifest.json'))); }
    catch (error) {
      const code = failureProperty(error, 'code');
      if (code === 'ENOENT') throw failure(404, 'Backup archive not found.');
      if (code && !archiveFailureCodes.has(code)) throw error;
      return null;
    }
  }

  async list() {
    let entries;
    try { entries = await fs.readdir(this.directory, { withFileTypes: true }); }
    catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return []; throw error; }
    const result = [];
    for (const entry of entries.filter(entry => entry.isFile() && /\.zip$/iu.test(entry.name))) {
      let manifest;
      try { manifest = await this.manifest(entry.name); }
      catch (error) { if (failureProperty(error, 'status') === 404) continue; throw error; }
      if (manifest) result.push(manifest);
    }
    return result.sort((a, b) => Date.parse(String(b.DateCreated)) - Date.parse(String(a.DateCreated)));
  }

  async preflightCreate(options: BackupOptions, signal?: AbortSignal) {
    const storage = await this.openStorage();
    const generation = storage.retainGeneration();
    try {
      const managedFiles = await preflightBackupVolumes(backupRoots(this.paths, options), this.directory,
        this.storageConfigurationPath, generation, signal);
      return { ManagedFiles: managedFiles };
    } finally { generation.close(); }
  }

  async create(options: BackupOptions) {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const stage = await fs.mkdtemp(path.join(this.directory, '.create-'));
    let failed = false;
    let primary: unknown;
    try {
      const filename = path.join(this.directory, 'jellyfin-backup-' + randomUUID() + '.zip');
      const manifest = { DateCreated: new Date().toISOString(), ServerVersion: this.serverVersion, BackupEngineVersion: backupEngineVersion, Options: options };
      const descriptor = { format: backupFormat, serverId: this.serverId, metadataPath: this.paths.metadataPath };
      const temporary = path.join(stage, 'archive');
      const storage = await this.openStorage();
      const roots = backupRoots(this.paths, options);
      await writeBackupArchive(temporary, stage, manifest, descriptor, async save => {
        let generation: StorageGeneration | undefined;
        try {
          await storage.withStableConfiguration(async () => {
            generation = storage.retainGeneration();
            await captureStorageDefinition(this.storageConfigurationPath, storage.configuration(), save);
            await captureBackupFiles(roots.filter(root => root.local), this.directory, save, this.storageConfigurationPath);
          });
          if (!generation) throw new Error('Backup could not retain a storage generation.');
          const current = generation;
          const storageRoots = roots.filter(root => !root.local);
          const inventory = options.Database ? await this.store.run(db => captureBackupSnapshot(db, save,
            () => snapshotBackupFiles(storageRoots, this.directory, this.storageConfigurationPath, current))) : undefined;
          await captureBackupFiles(storageRoots, this.directory, save, this.storageConfigurationPath, current, inventory);
        } finally { generation?.close(); }
      });
      await fs.rename(temporary, filename);
      return publicManifest(filename, manifest);
    } catch (error) { failed = true; primary = error; throw error; }
    finally {
      try { await fs.rm(stage, { recursive: true, force: true }); }
      catch (cleanupError) {
        if (failed) throw new AggregateError([primary, cleanupError],
          String(failureProperty(primary, 'message') ?? 'Backup creation and stage cleanup failed.'), { cause: primary });
        throw cleanupError;
      }
    }
  }

  #checkVersions(manifest: BackupManifest) {
    const archived = parseConfigurationVersion(manifest.ServerVersion)?.split('.').map(Number);
    const running = parseConfigurationVersion(this.serverVersion)?.split('.').map(Number);
    if (!archived || !running) throw failure(422, 'Invalid backup or server version.');
    for (const [index, part] of archived.entries()) {
      // System.Version orders an omitted build or revision before zero.
      const current = running[index] ?? -1;
      if (part > current) throw failure(422, 'This backup requires a newer server version.');
      if (part < current) break;
    }
    if (parseConfigurationVersion(manifest.BackupEngineVersion) !== backupEngineVersion) {
      throw failure(422, 'Unsupported backup engine version.');
    }
  }

  #volumePlan(manifest: BackupManifest, descriptor: unknown): BackupVolumePlan {
    this.#checkVersions(manifest);
    const options = manifest.Options;
    const format = failureProperty(descriptor, 'format'), rawFiles = failureProperty(descriptor, 'files');
    if (format !== backupFormat
      || failureProperty(descriptor, 'serverId') !== this.serverId
      || options.Metadata && failureProperty(descriptor, 'metadataPath') !== this.paths.metadataPath
      || !Array.isArray(rawFiles)) {
      throw failure(422, 'This backup is incompatible with the active instance or its metadata root.');
    }
    const roots = backupRoots(this.paths, options);
    const keys = new Set<string>(), destinations = new Map<string, BackupTarget>(), seenLocalDestinations = new Set<string>();
    const files: BackupFile[] = [], inventory: readonly unknown[] = rawFiles;
    for (const raw of inventory) {
      const key = failureProperty(raw, 'key'), size = failureProperty(raw, 'size'), sha256 = failureProperty(raw, 'sha256');
      if (typeof key !== 'string' || keys.has(key) || typeof size !== 'number' || !Number.isSafeInteger(size)
        || size < 0 || typeof sha256 !== 'string' || !fileDigest.test(sha256)) {
        throw failure(422, 'Invalid backup file inventory.');
      }
      const file: BackupFile = { key, size, sha256 };
      files.push(file);
      keys.add(key);
      if (options.Database && /^Database\/(?:catalog\.json|(?:0|[1-9]\d*)\.ndjson)$/u.test(key)) continue;
      const target = key === storageDefinitionKey
        ? storageDefinitionTarget(this.storageConfigurationPath) : backupDestination(roots, key);
      const storageBinding = failureProperty(raw, 'storageBinding');
      if (!target.local && (typeof storageBinding !== 'string' || !fileDigest.test(storageBinding))) {
        throw failure(422, 'This backup does not identify the original storage volume for ' + key + '.');
      }
      if (key !== storageDefinitionKey && target.local
        && !path.relative(foldLocalPath(path, this.storageConfigurationPath), foldLocalPath(path, target.filename))) {
        throw failure(422, 'The selected storage configuration appears twice in the backup.');
      }
      const mode = failureProperty(raw, 'mode'), mtimeMs = failureProperty(raw, 'mtimeMs');
      if ((mode !== undefined && (!target.local || typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0 || mode > 0o777))
        || (mtimeMs !== undefined && (!target.local || typeof mtimeMs !== 'number'
          || !Number.isFinite(mtimeMs) || !Number.isFinite(new Date(mtimeMs).getTime())))) {
        throw failure(422, 'Invalid backup file attributes.');
      }
      const modified = failureProperty(raw, 'modified');
      if (modified !== undefined && (target.local || typeof modified !== 'string'
        || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/u.test(modified) || !Number.isFinite(Date.parse(modified)))) {
        throw failure(422, 'Invalid backup modification time.');
      }
      if (target.local) {
        const folded = foldLocalPath(path, target.filename);
        if (seenLocalDestinations.has(folded)) {
          throw failure(422, 'The backup contains case-colliding local paths for ' + key + '.');
        }
        seenLocalDestinations.add(folded);
      }
      if (pathsOverlap(target.api, this.directory, target.filename)) {
        throw failure(422, 'A backup entry overlaps the backup directory.');
      }
      file.mode = mode;
      file.mtimeMs = mtimeMs;
      file.modified = modified;
      if (typeof storageBinding === 'string') file.storageBinding = storageBinding;
      destinations.set(key, target);
    }
    if (options.Database && !keys.has('Database/catalog.json')) throw failure(422, 'The database catalog is missing.');
    const storageDefinition = files.find(file => file.key === storageDefinitionKey);
    if (!storageDefinition) throw failure(422, 'The archived storage definition is missing.');
    return { files, destinations, storageDefinition };
  }

  #plan(stage: string, manifest: BackupManifest, descriptor: unknown): BackupPlan {
    const plan = this.#volumePlan(manifest, descriptor);
    return { ...plan, payloads: new Map(plan.files.map((file, index) => [file.key, payloadPath(stage, index)])) };
  }

  async #stagedDefinition(plan: BackupPlan): Promise<unknown> {
    const { storageDefinition } = plan;
    const filename = stagedPath(plan, storageDefinitionKey);
    await verifyStagedPayload(filename, storageDefinition);
    return JSON.parse(await fs.readFile(filename, 'utf8'));
  }

  async #withStorage<Result>(plan: BackupPlan, operation: RestoreOperation<Result>): Promise<Awaited<Result>> {
    return this.withRestoreStorage(await this.#stagedDefinition(plan), operation);
  }

  async #verifyRestoreVolumes<Result>(plan: BackupVolumePlan, definition: () => unknown,
    operation: RestoreOperation<Result>, signal?: AbortSignal): Promise<Awaited<Result>> {
    const { destinations, files: entries } = plan;
    for (const [key, target] of destinations) {
      signal?.throwIfAborted();
      if (target.local) await validateHostRestoreTarget(target, key);
    }
    return this.withRestoreStorage(await definition(), async (files, getStorageBinding) => {
      for (const file of entries) {
        signal?.throwIfAborted();
        const target = destinations.get(file.key);
        if (!target || target.local) continue;
        await verifyRestoreVolume(getStorageBinding, target.filename, file.storageBinding, file.key);
        if (!files) throw new TypeError('The archived storage is unavailable.');
        await validateRestoreTarget(files, target, file.key, file);
      }
      return operation(files, getStorageBinding);
    });
  }

  async #withRestoreFiles<Result>(plan: BackupPlan, operation: RestoreOperation<Result>): Promise<Awaited<Result>> {
    return this.#verifyRestoreVolumes(plan, () => this.#stagedDefinition(plan), operation);
  }

  async preflightRestore(value: unknown, signal?: AbortSignal) {
    const filename = this.archivePath(value);
    let target: { plan: BackupVolumePlan; definition: unknown };
    try {
      target = await withBackupArchive(filename, archive => {
        const manifest = publicManifest(filename, archive.json('manifest.json'));
        if (!archive.directory.has('mediamanager.json')) throw failure(422, 'Unsupported backup database format.');
        const plan = this.#volumePlan(manifest, archive.json('mediamanager.json'));
        validateBackupArchiveDirectory(archive, plan.files);
        const definition = archive.json(storageDefinitionKey, undefined, plan.storageDefinition);
        return { plan, definition };
      });
    } catch (error) {
      const code = failureProperty(error, 'code');
      if (code === 'ENOENT') throw failure(404, 'Backup archive not found.');
      if (failureProperty(error, 'status') || code && !archiveFailureCodes.has(code)) throw error;
      throw Object.assign(new Error('Invalid backup archive.', { cause: error }), { status: 422 });
    }
    return this.#verifyRestoreVolumes(target.plan, () => target.definition, () => ({
      ManagedFiles: [...target.plan.destinations.values()].filter(destination => !destination.local).length,
    }), signal);
  }

  async stageRestore(value: unknown, lifecycle?: LifecycleControl | null) {
    const filename = this.archivePath(value);
    const manifest = await this.manifest(value);
    if (!manifest) throw failure(422, 'Invalid backup archive.');
    this.#checkVersions(manifest);
    if (!lifecycle) throw failure(503, 'The application has no lifecycle owner.');
    const reservation = lifecycle.admit('restart');
    let stage: string | null | undefined;
    let failed = false;
    let primary: unknown;
    try {
      const prepared = await fs.mkdtemp(path.join(this.directory, '.prepare-'));
      stage = prepared;
      await withBackupArchive(filename, async archive => {
        const current = publicManifest(filename, archive.json('manifest.json'));
        if (!archive.directory.has('mediamanager.json')) throw failure(422, 'Unsupported backup database format.');
        const descriptor = archive.json('mediamanager.json');
        const plan = this.#plan(prepared, current, descriptor);
        await stageBackupArchive(archive, prepared, plan.files);
        await this.#withRestoreFiles(plan, () => {});
        if (current.Options.Database) {
          const catalog: unknown = JSON.parse(await fs.readFile(stagedPath(plan, 'Database/catalog.json'), 'utf8'));
          await this.store.run(db => validateBackupDatabase(db, plan.payloads, catalog));
        }
        await fs.writeFile(path.join(prepared, 'request.json'), JSON.stringify({ manifest: current, descriptor }), { flag: 'wx', mode: 0o600 });
      });
      try { await fs.rename(prepared, this.pending); stage = null; }
      catch (error) {
        if (pendingConflictCodes.has(failureProperty(error, 'code')) && await fs.stat(this.pending).catch(() => null)) {
          throw failure(409, 'Another backup restore is already pending.');
        }
        throw error;
      }
      return reservation;
    } catch (error) { failed = true; primary = error; reservation.cancel(); throw error; }
    finally {
      if (stage) {
        try { await fs.rm(stage, { recursive: true, force: true }); }
        catch (cleanupError) {
          if (failed) throw new AggregateError([primary, cleanupError],
            String(failureProperty(primary, 'message') ?? 'Backup stage cleanup failed.'), { cause: primary });
          throw cleanupError;
        }
      }
    }
  }

  async restorePending() {
    await collectRetiredRestores(this.directory);
    try { await fs.access(this.pending); } catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return; throw error; }
    const receiptKey = 'lastBackupRestore';
    let operationId: string | undefined;
    let recovery: { id: string; plan: BackupPlan; rollback: BackupRollback } | undefined;
    try {
      await this.store.transaction(async db => {
        let contents;
        try { contents = await fs.readFile(path.join(this.pending, 'request.json'), 'utf8'); }
        catch (error) { if (failureProperty(error, 'code') === 'ENOENT' && !await fs.stat(this.pending).catch(() => null)) return; throw error; }
        const id = await restoreOperationId(this.pending);
        operationId = id;
        if (await db.getState(receiptKey) === id) return;
        const request: unknown = JSON.parse(contents);
        const manifest = publicManifest('', failureProperty(request, 'manifest'));
        const plan = this.#plan(this.pending, manifest, failureProperty(request, 'descriptor'));
        const { payloads, destinations, files: entries } = plan;
        const rollback = new BackupRollback(this.pending, entries, destinations);
        await rollback.undo(open => this.#withStorage(plan, open));
        for (const file of entries) await verifyStagedPayload(stagedPath(plan, file.key), file);
        const catalog: unknown = manifest.Options.Database && JSON.parse(await fs.readFile(stagedPath(plan, 'Database/catalog.json'), 'utf8'));
        await this.#withRestoreFiles(plan, async (files, getBinding) => {
          await fs.mkdir(rollback.directory, { mode: 0o700 });
          recovery = { id, plan, rollback };
          if (catalog) await restoreBackupDatabase(db, payloads, catalog);
          for (const [index, file] of entries.entries()) {
            const target = destinations.get(file.key);
            if (!target) continue;
            await rollback.prepare(index, files, getBinding);
            if (!target.local) await verifyRestoreVolume(getBinding, target.filename, file.storageBinding, file.key);
            await restoreBackupFile(target, stagedPath(plan, file.key), file, files);
          }
        });
        await db.setState(receiptKey, id);
      });
    } catch (error) {
      if (!recovery) throw error;
      const { id, plan, rollback } = recovery;
      // A COMMIT or advisory-lock release can fail after the server committed.
      // Reacquire the writer lock on a fresh operation before compensating.
      let committed;
      try {
        committed = await this.store.transaction(async db => {
          if (await db.getState(receiptKey) === id) return true;
          if (await fs.readFile(path.join(this.pending, 'operation-id'), 'utf8') !== id) {
            throw new Error('Pending backup restore changed before rollback.');
          }
          await rollback.undo(open => this.#withStorage(plan, open));
          return false;
        });
      } catch (recoveryError) {
        throw new AggregateError([error, recoveryError], 'Backup recovery pending in ' + rollback.directory, { cause: error });
      }
      if (!committed) throw error;
    }
    if (!operationId) return;
    await this.store.transaction(async db => {
      if (await db.getState(receiptKey) !== operationId) return;
      let current;
      try { current = await fs.readFile(path.join(this.pending, 'operation-id'), 'utf8'); }
      catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return; throw error; }
      if (current === operationId) await retireRestoreDirectory(this.pending, this.directory);
    });
    await collectRetiredRestores(this.directory);
    throw new BackupRestored('Reload restored instance configuration before admitting requests.');
  }
}
