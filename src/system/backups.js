import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { BackupRollback, collectRetiredRestores, restoreOperationId, retireRestoreDirectory, verifyRestoreVolume } from './backup-rollback.js';
import { parseConfigurationVersion } from '../core/configuration-xml.js';
import { backupFormat, legacyBackupFormat, mountedTaskHistoryFormat, payloadPath, publicManifest, stageBackupArchive, verifyStagedPayload, withBackupArchive, writeBackupArchive } from './backup-archive.js';
import { backupDestination, backupRoots, captureBackupFiles, captureStorageDefinition, restoreBackupFile, snapshotBackupFiles, storageDefinitionKey, storageDefinitionTarget, validateHostRestoreTarget, validateRestoreTarget } from './backup-files.js';
import { captureBackupSnapshot, restoreBackupDatabase, validateBackupDatabase } from './backup-database.js';

const failure = (status, message) => Object.assign(new Error(message), { status });
const backupEngineVersion = '1.0.0';
const foldLocalPath = (api, value) => api === path.win32 || process.platform === 'win32' || process.platform === 'darwin'
  ? value.toLowerCase() : value;
const pathsOverlap = (api, left, right) => {
  const relative = api.relative(foldLocalPath(api, left), foldLocalPath(api, right));
  return !relative || !api.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + api.sep);
};
export class BackupRestored extends Error {}

export class SystemBackups {
  constructor({ paths, openStorage, storageConfigurationPath, withRestoreStorage, store, serverId, serverVersion }) {
    Object.assign(this, { paths, openStorage, storageConfigurationPath, withRestoreStorage, store, serverId, serverVersion });
    this.directory = path.join(paths.dataPath, 'backups');
    this.pending = path.join(this.directory, '.restore');
  }

  archivePath(value) {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw failure(400, 'An archive filename is required.');
    const name = path.win32.basename(value);
    if (!/\.zip$/iu.test(name) || /[:/\\]/u.test(name)) throw failure(404, 'Backup archive not found.');
    return path.join(this.directory, name);
  }

  async manifest(value) {
    const filename = this.archivePath(value);
    try { return await withBackupArchive(filename, archive => publicManifest(filename, archive.json('manifest.json'))); }
    catch (error) {
      if (error.code === 'ENOENT') throw failure(404, 'Backup archive not found.');
      if (error.code && !['invalid-archive', 'ERR_BUFFER_OUT_OF_BOUNDS', 'Z_DATA_ERROR', 'Z_BUF_ERROR', 'ERR_BUFFER_TOO_LARGE'].includes(error.code)) throw error;
      return null;
    }
  }

  async list() {
    let entries;
    try { entries = await fs.readdir(this.directory, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const result = [];
    for (const entry of entries.filter(entry => entry.isFile() && /\.zip$/iu.test(entry.name))) {
      let manifest;
      try { manifest = await this.manifest(entry.name); }
      catch (error) { if (error?.status === 404) continue; throw error; }
      if (manifest) result.push(manifest);
    }
    return result.sort((a, b) => Date.parse(b.DateCreated) - Date.parse(a.DateCreated));
  }

  async create(options) {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const stage = await fs.mkdtemp(path.join(this.directory, '.create-'));
    let failed = false, primary;
    try {
      const filename = path.join(this.directory, 'jellyfin-backup-' + randomUUID() + '.zip');
      const manifest = { DateCreated: new Date().toISOString(), ServerVersion: this.serverVersion, BackupEngineVersion: backupEngineVersion, Options: options };
      const descriptor = { format: backupFormat, serverId: this.serverId, metadataPath: this.paths.metadataPath };
      const temporary = path.join(stage, 'archive');
      const storage = await this.openStorage();
      const roots = backupRoots(this.paths, options);
      await writeBackupArchive(temporary, stage, manifest, descriptor, async save => {
        let generation;
        try {
          await storage.withStableConfiguration(async () => {
            generation = storage.retainGeneration();
            await captureStorageDefinition(this.storageConfigurationPath, storage.configuration(), save);
            await captureBackupFiles(roots.filter(root => root.local), this.directory, save, this.storageConfigurationPath);
          });
          const storageRoots = roots.filter(root => !root.local);
          const inventory = options.Database ? await this.store.run(db => captureBackupSnapshot(db, save,
            () => snapshotBackupFiles(storageRoots, this.directory, this.storageConfigurationPath, generation))) : undefined;
          await captureBackupFiles(storageRoots, this.directory, save, this.storageConfigurationPath, generation, inventory);
        } finally { generation?.close(); }
      });
      await fs.rename(temporary, filename);
      return publicManifest(filename, manifest);
    } catch (error) { failed = true; primary = error; throw error; }
    finally {
      try { await fs.rm(stage, { recursive: true, force: true }); }
      catch (cleanupError) {
        if (failed) throw new AggregateError([primary, cleanupError], primary?.message ?? 'Backup creation and stage cleanup failed.', { cause: primary });
        throw cleanupError;
      }
    }
  }

  #checkVersions(manifest) {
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

  #plan(stage, manifest, descriptor) {
    this.#checkVersions(manifest);
    const options = manifest.Options;
    if (![backupFormat, mountedTaskHistoryFormat, legacyBackupFormat].includes(descriptor.format) || descriptor.serverId !== this.serverId ||
      (options.Metadata && descriptor.metadataPath !== this.paths.metadataPath) || !Array.isArray(descriptor.files)) {
      throw failure(422, 'This backup is incompatible with the active instance or its metadata root.');
    }
    // Older writers read task history through storage. Keep those bytes on the
    // archived volume even when the host scheduler uses the same path spelling.
    const roots = backupRoots(this.paths, options, { localTaskHistory: descriptor.format === backupFormat });
    const payloads = new Map(), destinations = new Map();
    const hasDefinition = descriptor.format !== legacyBackupFormat;
    for (const [index, file] of descriptor.files.entries()) {
      const { key, size, sha256 } = file;
      if (typeof key !== 'string' || payloads.has(key) || !Number.isSafeInteger(size) || size < 0 || !/^[0-9a-f]{64}$/u.test(sha256)) {
        throw failure(422, 'Invalid backup file inventory.');
      }
      payloads.set(key, payloadPath(stage, index));
      if (options.Database && /^Database\/(?:catalog\.json|(?:0|[1-9]\d*)\.ndjson)$/u.test(key)) continue;
      const target = hasDefinition && key === storageDefinitionKey
        ? storageDefinitionTarget(this.storageConfigurationPath) : backupDestination(roots, key);
      if (!target.local && (!hasDefinition || !/^[0-9a-f]{64}$/u.test(file.storageBinding))) {
        throw failure(422, 'This backup does not identify the original storage volume for ' + key + '.');
      }
      if (hasDefinition && key !== storageDefinitionKey && target.local
        && !path.relative(foldLocalPath(path, this.storageConfigurationPath), foldLocalPath(path, target.filename))) {
        throw failure(422, 'The selected storage configuration appears twice in the backup.');
      }
      if ((file.mode !== undefined && (!target.local || !Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777))
        || (file.mtimeMs !== undefined && (!target.local || !Number.isFinite(file.mtimeMs) || !Number.isFinite(new Date(file.mtimeMs).getTime())))) {
        throw failure(422, 'Invalid backup file attributes.');
      }
      if (file.modified !== undefined && (target.local || typeof file.modified !== 'string'
        || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/u.test(file.modified) || !Number.isFinite(Date.parse(file.modified)))) {
        throw failure(422, 'Invalid backup modification time.');
      }
      if (pathsOverlap(target.api, this.directory, target.filename)) {
        throw failure(422, 'A backup entry overlaps the backup directory.');
      }
      destinations.set(key, target);
    }
    if (options.Database && !payloads.has('Database/catalog.json')) throw failure(422, 'The database catalog is missing.');
    if (hasDefinition && !payloads.has(storageDefinitionKey)) throw failure(422, 'The archived storage definition is missing.');
    return { payloads, destinations, storageDefinition: descriptor.files.find(file => file.key === storageDefinitionKey) };
  }

  async #withStorage({ payloads, storageDefinition }, operation) {
    if (!storageDefinition) return operation(); // Legacy local files and database rows.
    const filename = payloads.get(storageDefinitionKey);
    await verifyStagedPayload(filename, storageDefinition);
    const definition = JSON.parse(await fs.readFile(filename, 'utf8'));
    return this.withRestoreStorage(definition, operation);
  }

  async #withRestoreFiles(plan, descriptor, operation) {
    const { destinations } = plan;
    for (const [key, target] of destinations) {
      if (target.local) await validateHostRestoreTarget(target, key);
    }
    return this.#withStorage(plan, async (files, getStorageBinding) => {
      for (const file of descriptor.files) {
        const target = destinations.get(file.key);
        if (!target || target.local) continue;
        await verifyRestoreVolume(getStorageBinding, target.filename, file.storageBinding, file.key);
        await validateRestoreTarget(files, target, file.key, file);
      }
      return operation(files, getStorageBinding);
    });
  }

  async stageRestore(value, lifecycle) {
    const filename = this.archivePath(value);
    const manifest = await this.manifest(value);
    if (!manifest) throw failure(422, 'Invalid backup archive.');
    this.#checkVersions(manifest);
    if (!lifecycle) throw failure(503, 'The application has no lifecycle owner.');
    const reservation = lifecycle.admit('restart');
    let stage, failed = false, primary;
    try {
      stage = await fs.mkdtemp(path.join(this.directory, '.prepare-'));
      await withBackupArchive(filename, async archive => {
        const current = publicManifest(filename, archive.json('manifest.json'));
        if (!archive.directory.has('mediamanager.json')) throw failure(422, 'Unsupported backup database format.');
        const descriptor = archive.json('mediamanager.json');
        const plan = this.#plan(stage, current, descriptor);
        await stageBackupArchive(archive, stage, descriptor.files);
        await this.#withRestoreFiles(plan, descriptor, () => {});
        if (current.Options.Database) {
          const catalog = JSON.parse(await fs.readFile(plan.payloads.get('Database/catalog.json'), 'utf8'));
          await this.store.run(db => validateBackupDatabase(db, plan.payloads, catalog));
        }
        await fs.writeFile(path.join(stage, 'request.json'), JSON.stringify({ manifest: current, descriptor }), { flag: 'wx', mode: 0o600 });
      });
      try { await fs.rename(stage, this.pending); stage = null; }
      catch (error) {
        if (['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES'].includes(error.code) && await fs.stat(this.pending).catch(() => null)) {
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
          if (failed) throw new AggregateError([primary, cleanupError], primary?.message ?? 'Backup stage cleanup failed.', { cause: primary });
          throw cleanupError;
        }
      }
    }
  }

  async restorePending() {
    await collectRetiredRestores(this.directory);
    try { await fs.access(this.pending); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const receiptKey = 'lastBackupRestore';
    let operationId, plan, descriptor, rollback;
    let started = false;
    try {
      await this.store.transaction(async db => {
        let contents;
        try { contents = await fs.readFile(path.join(this.pending, 'request.json'), 'utf8'); }
        catch (error) { if (error.code === 'ENOENT' && !await fs.stat(this.pending).catch(() => null)) return; throw error; }
        operationId = await restoreOperationId(this.pending);
        if (await db.getState(receiptKey) === operationId) return;
        const request = JSON.parse(contents);
        descriptor = request.descriptor;
        plan = this.#plan(this.pending, publicManifest('', request.manifest), descriptor);
        const { payloads, destinations } = plan;
        rollback = new BackupRollback(this.pending, descriptor.files, destinations);
        await rollback.undo(open => this.#withStorage(plan, open));
        for (const file of descriptor.files) await verifyStagedPayload(payloads.get(file.key), file);
        const catalog = request.manifest.Options.Database && JSON.parse(await fs.readFile(payloads.get('Database/catalog.json'), 'utf8'));
        await this.#withRestoreFiles(plan, descriptor, async (files, getBinding) => {
          await fs.mkdir(rollback.directory, { mode: 0o700 });
          started = true;
          if (catalog) await restoreBackupDatabase(db, payloads, catalog);
          for (const [index, file] of descriptor.files.entries()) {
            const target = destinations.get(file.key);
            if (!target) continue;
            await rollback.prepare(index, files, getBinding);
            if (!target.local) await verifyRestoreVolume(getBinding, target.filename, file.storageBinding, file.key);
            await restoreBackupFile(target, payloads.get(file.key), file, files);
          }
        });
        await db.setState(receiptKey, operationId);
      });
    } catch (error) {
      if (!started) throw error;
      // A COMMIT or advisory-lock release can fail after the server committed.
      // Reacquire the writer lock on a fresh operation before compensating.
      let committed;
      try {
        committed = await this.store.transaction(async db => {
          if (await db.getState(receiptKey) === operationId) return true;
          if (await fs.readFile(path.join(this.pending, 'operation-id'), 'utf8') !== operationId) {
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
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
      if (current === operationId) await retireRestoreDirectory(this.pending, this.directory);
    });
    await collectRetiredRestores(this.directory);
    throw new BackupRestored('Reload restored instance configuration before admitting requests.');
  }
}
