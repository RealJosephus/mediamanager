import { createReadStream } from 'node:fs';
import { BackupRejection } from './backup-rejection.js';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { failureProperty } from '../core/operation-failure.js';
import { checkBackupHostDirectory, renameWithWindowsRetry, restoreBackupFile, storageFileModified } from './backup-files.js';
import { copyAndHash, verifyStagedPayload } from './backup-archive.js';
import type { StorageFileStat, StorageFileSystem } from '../storage/files.js';
import type { BackupTarget, RestoreBinding } from './backup-files.js';
import type { BackupFile, BackupFileAttributes } from './backup-archive.js';

const operationIdPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u;
const missing = (error: unknown) => failureProperty(error, 'code') === 'ENOENT' && !failureProperty(error, 'errors');
const occupiedDirectoryCodes = new Set<unknown>(['ENOTEMPTY', 'EEXIST']);

interface OriginalFileRecord extends Omit<BackupFileAttributes, 'mtimeMs' | 'storageBinding'> {
  key: string;
  existed: boolean;
  size?: string;
  sha256?: string;
  mtime?: string;
  parentOwner: string | null;
}

interface CreatedDirectoryRecord {
  key: string;
  owner: string;
  storageBinding?: string | null;
}

type JournalEntry = { name: string; index: number; level: number };
type JournalRecord = { kind: 'file'; value: OriginalFileRecord } | { kind: 'directory'; value: CreatedDirectoryRecord };
type RollbackVolume = typeof fs | StorageFileSystem;
type RestoreOperation<Result> = (files?: StorageFileSystem, getBinding?: RestoreBinding) => Result;

function directoryOwner(info?: StorageFileStat) {
  if (!info?.isDirectory()) return null;
  const dev = failureProperty(info, 'dev'), ino = failureProperty(info, 'ino');
  return dev != null && ino ? String(dev) + ':' + String(ino) : null;
}

function journalRecord(value: unknown, level: number): JournalRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const key = failureProperty(value, 'key');
  if (typeof key !== 'string') return;
  if (level) {
    const owner = failureProperty(value, 'owner');
    if (typeof owner !== 'string' || !owner) return;
    const storageBinding = failureProperty(value, 'storageBinding');
    if (storageBinding !== undefined && storageBinding !== null && typeof storageBinding !== 'string') return;
    return { kind: 'directory', value: { key, owner, storageBinding } };
  }
  const existed = failureProperty(value, 'existed'), size = failureProperty(value, 'size');
  const sha256 = failureProperty(value, 'sha256'), mtime = failureProperty(value, 'mtime');
  const mode = failureProperty(value, 'mode'), modified = failureProperty(value, 'modified');
  const parentOwner = failureProperty(value, 'parentOwner');
  if (typeof existed !== 'boolean' || !Object.hasOwn(value, 'parentOwner')
    || (parentOwner !== null && typeof parentOwner !== 'string')) return;
  if (existed) {
    if (typeof size !== 'string' || typeof sha256 !== 'string' || !sha256) return;
    if (mtime !== undefined && typeof mtime !== 'string' || mode !== undefined && typeof mode !== 'number'
      || modified !== undefined && typeof modified !== 'string') return;
  } else if (size !== undefined || sha256 !== undefined || mtime !== undefined || mode !== undefined || modified !== undefined) {
    return;
  }
  return { kind: 'file', value: { key, existed, size, sha256, mtime, mode, modified, parentOwner } };
}

function archivedFiles(files: StorageFileSystem | undefined): StorageFileSystem {
  if (!files) throw new TypeError('The archived storage is unavailable.');
  return files;
}

async function optionalStat(volume: RollbackVolume, filename: string): Promise<StorageFileStat | undefined> {
  try { return await volume.lstat(filename, { bigint: true }); }
  catch (error) { if (!missing(error)) throw error; }
}

async function checkRollbackFile(volume: RollbackVolume, target: BackupTarget, entry: BackupFile, record: OriginalFileRecord) {
  const current = await optionalStat(volume, target.filename);
  if (!current) return current;
  const archivedSize = current.size === BigInt(entry.size);
  const originalSize = record.existed && record.size !== undefined && current.size === BigInt(record.size);
  if (current.isFile() && (archivedSize || originalSize)) {
    const stream = 'createReadStream' in volume ? volume.createReadStream(target.filename) : createReadStream(target.filename);
    const { sha256 } = await copyAndHash(stream, null, current.size);
    if (sha256 === entry.sha256 || (record.existed && sha256 === record.sha256)) return current;
  }
  throw new Error('Rollback destination changed independently: ' + record.key);
}

export async function verifyRestoreVolume(getBinding: RestoreBinding | undefined, filename: string, expected: unknown, key: string) {
  let actual;
  try {
    if (!getBinding) throw new TypeError('A storage volume binding is required.');
    actual = await getBinding(filename);
  }
  catch (cause) { throw new BackupRejection('unavailable_volume', 'The archived volume is unavailable for ' + key + '.', { cause }); }
  if (!expected || actual !== expected) {
    throw new BackupRejection('volume_mismatch', 'The original storage volume does not match ' + key + '.');
  }
}

async function discardRetired(filename: string) {
  try { await fs.rm(filename, { recursive: true, force: true, maxRetries: 3 }); }
  catch (error) { process.emitWarning(error instanceof Error ? error : String(error)); } // A subsequent cold start retries this retired directory.
}

export async function collectRetiredRestores(directory: string) {
  let entries;
  try { entries = await fs.readdir(directory, { withFileTypes: true }); }
  catch (error) { if (missing(error)) return; throw error; }
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.startsWith('.applied-') && operationIdPattern.test(entry.name.slice(9))) {
      await discardRetired(path.join(directory, entry.name));
    }
  }
}

export async function retireRestoreDirectory(source: string, backupDirectory: string) {
  const retired = path.join(backupDirectory, '.applied-' + randomUUID());
  await renameWithWindowsRetry(source, retired);
  return retired;
}

export async function restoreOperationId(pending: string) {
  const filename = path.join(pending, 'operation-id');
  try {
    const id = await fs.readFile(filename, 'utf8');
    if (!operationIdPattern.test(id)) throw new Error('Invalid pending restore operation ID.');
    return id;
  }
  catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
  const id = randomUUID(), temp = path.join(pending, id + '.tmp');
  try {
    await fs.writeFile(temp, id, { flag: 'wx', mode: 0o600, flush: true });
    await renameWithWindowsRetry(temp, filename);
    return id;
  } finally { await fs.rm(temp, { force: true }); }
}

// Publish file records before overwrites. Only a successful exclusive mkdir
// establishes ownership of a directory, and rmdir must still find it empty.
export class BackupRollback {
  declare readonly directory: string;
  declare readonly entries: readonly BackupFile[];
  declare readonly destinations: ReadonlyMap<string, BackupTarget>;

  constructor(pending: string, entries: readonly BackupFile[], destinations: ReadonlyMap<string, BackupTarget>) {
    this.directory = path.join(pending, 'rollback');
    this.entries = entries;
    this.destinations = destinations;
  }

  async #record(name: string, entry: OriginalFileRecord | CreatedDirectoryRecord) {
    const temp = path.join(this.directory, name + '.tmp');
    await fs.writeFile(temp, JSON.stringify(entry), { flag: 'wx', mode: 0o600, flush: true });
    await renameWithWindowsRetry(temp, path.join(this.directory, name));
  }

  async prepare(index: number, files?: StorageFileSystem, getBinding?: RestoreBinding) {
    const { key, storageBinding } = this.entries[index];
    const target = this.destinations.get(key);
    if (!target) throw new Error('Backup restore target is missing for ' + key + '.');
    const { api, local, filename } = target;
    if (local) await checkBackupHostDirectory(target, { create: false });
    else await verifyRestoreVolume(getBinding, filename, storageBinding, key);
    const volume = local ? fs : archivedFiles(files);
    const copy = path.join(this.directory, index + '.original');
    const stat = await optionalStat(volume, filename);
    const record: OriginalFileRecord = { key, existed: Boolean(stat), parentOwner: null };
    if (stat) {
      if (!stat.isFile()) throw new Error('Invalid restore destination: ' + key);
      const source = local ? createReadStream(filename) : archivedFiles(files).createReadStream(filename);
      const { size, sha256 } = await copyAndHash(source, copy, stat.size, { flush: true });
      if (BigInt(size) !== stat.size) throw new Error('Original file changed before restore: ' + key);
      record.size = String(stat.size);
      record.sha256 = sha256;
      if (local) {
        if (!('mtimeNs' in stat) || !('mode' in stat) || typeof stat.mode !== 'bigint') {
          throw new TypeError('Host rollback requires native file attributes.');
        }
        record.mode = Number(stat.mode & 0o777n);
        record.mtime = String(Number(stat.mtimeNs) / 1e9);
      } else record.modified = storageFileModified(archivedFiles(files), filename, stat);
    }
    const parents = [];
    for (let parent = api.dirname(filename); ; parent = api.dirname(parent)) {
      const info = await optionalStat(volume, parent);
      if (info?.isDirectory()) {
        if (parents.length && !directoryOwner(info)) throw new Error('Cannot identify the restore directory for ' + key);
        break;
      }
      if (info || parent === api.dirname(parent)) throw new Error('Invalid restore directory for ' + key);
      parents.push(parent);
    }
    for (let level = parents.length; level > 0; level--) {
      const parent = parents[level - 1];
      const binding = local ? undefined : await getBinding?.(parent);
      if (!local && (!binding || !archivedFiles(files).resolve(parent).capabilities.delete)) throw new Error('Cannot roll back directory for ' + key);
      try { await volume.mkdir(parent); }
      catch (error) {
        if (failureProperty(error, 'code') === 'EEXIST' && !failureProperty(error, 'errors')
          && (await optionalStat(volume, parent))?.isDirectory()) continue;
        throw error;
      }
      const owner = directoryOwner(await optionalStat(volume, parent));
      if (!owner) throw new Error('Cannot identify the created restore directory for ' + key);
      try { await this.#record(index + '-' + level + '.dir', { key, owner, storageBinding: binding }); }
      catch (error) {
        try { if (directoryOwner(await optionalStat(volume, parent)) === owner) await volume.rmdir(parent); }
        catch (cleanup) { throw new AggregateError([error, cleanup], 'Failed to journal the new restore directory.', { cause: error }); }
        throw error;
      }
    }
    record.parentOwner = directoryOwner(await optionalStat(volume, api.dirname(filename)));
    await this.#record(index + '.json', record);
  }

  async #undoRecord({ index, level, name }: JournalEntry, files?: StorageFileSystem, getBinding?: RestoreBinding, unavailable?: unknown) {
    const journal = path.join(this.directory, name);
    const plan = journalRecord(JSON.parse(await fs.readFile(journal, 'utf8')), level);
    const entry = this.entries[index];
    if (!plan || plan.value.key !== entry?.key) {
      throw new Error('Invalid backup rollback record at index ' + index);
    }
    const { key } = plan.value;
    const target = this.destinations.get(key);
    if (!target) throw new Error('Invalid backup rollback record at index ' + index);
    const { api, filename, local } = target;
    if (!local) {
      if (unavailable) throw unavailable;
      await verifyRestoreVolume(getBinding, filename, entry.storageBinding, key);
    }
    const volume = local ? fs : archivedFiles(files);
    if (plan.kind === 'directory') {
      const record = plan.value;
      let folder = filename;
      for (let i = 0; i < level; i++) {
        folder = api.dirname(folder);
        if (folder === api.dirname(folder)) throw new Error('Invalid rollback directory for ' + record.key);
      }
      if (local) await checkBackupHostDirectory({ ...target, parts: target.parts.slice(0, -level) }, { create: false });
      else await verifyRestoreVolume(getBinding, folder, record.storageBinding, record.key);
      const current = await optionalStat(volume, folder);
      if (current && directoryOwner(current) === record.owner) {
        try { await volume.rmdir(folder); }
        catch (error) {
          // A pending sibling may still own a child. Retry the directory after
          // other targets recover, without removing an independent occupant.
          if (!failureProperty(error, 'errors') && occupiedDirectoryCodes.has(failureProperty(error, 'code'))) return;
          if (!missing(error)) throw error;
        }
      }
      await renameWithWindowsRetry(journal, journal + '.done');
      return;
    }
    const record = plan.value;
    if (local) await checkBackupHostDirectory(target, { create: false });
    const parentOwner = directoryOwner(await optionalStat(volume, api.dirname(filename)));
    if (record.parentOwner && parentOwner && parentOwner !== record.parentOwner) {
      if (record.existed) throw new Error('The original parent directory is unavailable for ' + record.key);
    } else {
      const current = await checkRollbackFile(volume, target, entry, record);
      if (record.existed) {
        const copy = path.join(this.directory, index + '.original');
        const { size } = await fs.stat(copy, { bigint: true });
        if (String(size) !== record.size) throw new Error('Original rollback file has changed size: ' + record.key);
        await verifyStagedPayload(copy, { size: Number(size), sha256: record.sha256! });
        if (local) await checkBackupHostDirectory(target, { create: true });
        else await archivedFiles(files).mkdir(api.dirname(filename), { recursive: true });
        const mtimeMs = record.mtime === undefined ? undefined : Number(record.mtime) * 1000;
        await restoreBackupFile(target, copy, { size, mode: record.mode, mtimeMs, modified: record.modified }, files);
      } else if (current) {
        try { await volume.unlink(filename); } catch (error) { if (!missing(error)) throw error; }
      }
    }
    // Keep originals until the whole journal retires. Do not overwrite an
    // independently recovered file again while an offline volume is returning.
    await renameWithWindowsRetry(journal, journal + '.done');
  }

  async undo(openStorage: (operation: RestoreOperation<Promise<void>>) => unknown) {
    let names;
    try { names = await fs.readdir(this.directory); }
    catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return; throw error; }
    // Files precede directories. Later files own later directory creations, and
    // levels count up from the leaf, so a child is removed before its parent.
    const records = names.flatMap(name => {
      const match = /^(0|[1-9]\d*)(?:-([1-9]\d*)\.dir|\.json)$/u.exec(name);
      return match ? [{ name, index: Number(match[1]), level: Number(match[2] ?? 0) }] : [];
    }).sort((a, b) => Number(Boolean(a.level)) - Number(Boolean(b.level)) || b.index - a.index || a.level - b.level);
    const errors: unknown[] = [];
    const restore = async (files?: StorageFileSystem, getBinding?: RestoreBinding, unavailable?: unknown) => {
      for (const record of records) {
        try { await this.#undoRecord(record, files, getBinding, unavailable); }
        catch (error) { errors.push(error); }
      }
    };
    if (records.some(({ index }) => this.destinations.get(this.entries[index]?.key)?.local === false)) {
      let entered = false;
      try { await openStorage((files, getBinding) => { entered = true; return restore(files, getBinding); }); }
      catch (error) {
        if (entered) errors.push(error);
        else await restore(undefined, undefined, error);
      }
    } else await restore();
    if (errors.length) throw new AggregateError(errors, 'Original files and rollback records retained in ' + this.directory);
    await discardRetired(await retireRestoreDirectory(this.directory, path.dirname(path.dirname(this.directory))));
  }
}
