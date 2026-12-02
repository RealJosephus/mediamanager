import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { checkBackupHostDirectory, renameWithWindowsRetry, restoreBackupFile, storageFileModified } from './backup-files.js';
import { copyAndHash, verifyStagedPayload } from './backup-archive.js';

const operationIdPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u;
const missing = error => error?.code === 'ENOENT' && !error.errors;
const directoryOwner = info => info?.isDirectory() && info.dev != null && info.ino ? info.dev + ':' + info.ino : null;

async function optionalStat(volume, filename) {
  try { return await volume.lstat(filename, { bigint: true }); }
  catch (error) { if (!missing(error)) throw error; }
}

async function checkRollbackFile(volume, target, entry, record) {
  const current = await optionalStat(volume, target.filename);
  if (!current || (record.existed && !record.sha256)) return current;
  const archivedSize = current.size === BigInt(entry.size);
  const originalSize = record.sha256 && current.size === BigInt(record.size);
  if (current.isFile() && (archivedSize || originalSize)) {
    const stream = target.local ? createReadStream(target.filename) : volume.createReadStream(target.filename);
    const { sha256 } = await copyAndHash(stream, null, current.size);
    if (sha256 === entry.sha256 || sha256 === record.sha256) return current;
  }
  throw new Error('Rollback destination changed independently: ' + record.key);
}

export async function verifyRestoreVolume(getBinding, filename, expected, key) {
  let actual;
  try { actual = await getBinding(filename); }
  catch (cause) { throw Object.assign(new Error('The archived volume is unavailable for ' + key + '.', { cause }), { status: 422 }); }
  if (!expected || actual !== expected) {
    throw Object.assign(new Error('The original storage volume does not match ' + key + '.'), { status: 422 });
  }
}

async function discardRetired(filename) {
  try { await fs.rm(filename, { recursive: true, force: true, maxRetries: 3 }); }
  catch (error) { process.emitWarning(error); } // A subsequent cold start retries this retired directory.
}

export async function collectRetiredRestores(directory) {
  let entries;
  try { entries = await fs.readdir(directory, { withFileTypes: true }); }
  catch (error) { if (missing(error)) return; throw error; }
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.startsWith('.applied-') && operationIdPattern.test(entry.name.slice(9))) {
      await discardRetired(path.join(directory, entry.name));
    }
  }
}

export async function retireRestoreDirectory(source, backupDirectory) {
  const retired = path.join(backupDirectory, '.applied-' + randomUUID());
  await renameWithWindowsRetry(source, retired);
  return retired;
}

export async function restoreOperationId(pending) {
  const filename = path.join(pending, 'operation-id');
  try {
    const id = await fs.readFile(filename, 'utf8');
    if (!operationIdPattern.test(id)) throw new Error('Invalid pending restore operation ID.');
    return id;
  }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const id = randomUUID(), temp = path.join(pending, id + '.tmp');
  try {
    await fs.writeFile(temp, id, { flag: 'wx', mode: 0o600, flush: true });
    await fs.rename(temp, filename);
    return id;
  } finally { await fs.rm(temp, { force: true }); }
}

// Publish file records before overwrites. Only a successful exclusive mkdir
// establishes ownership of a directory, and rmdir must still find it empty.
export class BackupRollback {
  constructor(pending, entries, destinations) {
    this.directory = path.join(pending, 'rollback');
    this.entries = entries;
    this.destinations = destinations;
  }

  async #record(name, entry) {
    const temp = path.join(this.directory, name + '.tmp');
    await fs.writeFile(temp, JSON.stringify(entry), { flag: 'wx', mode: 0o600, flush: true });
    await fs.rename(temp, path.join(this.directory, name));
  }

  async prepare(index, files, getBinding) {
    const { key, storageBinding } = this.entries[index];
    const target = this.destinations.get(key), { api, local, filename } = target;
    const volume = local ? fs : files;
    if (local) await checkBackupHostDirectory(target, { create: false });
    else await verifyRestoreVolume(getBinding, filename, storageBinding, key);
    const copy = path.join(this.directory, index + '.original');
    const stat = await optionalStat(volume, filename);
    const record = { key, existed: Boolean(stat) };
    if (stat) {
      if (!stat.isFile()) throw new Error('Invalid restore destination: ' + key);
      const source = local ? createReadStream(filename) : files.createReadStream(filename);
      const { size, sha256 } = await copyAndHash(source, copy, stat.size, { flush: true });
      if (BigInt(size) !== stat.size) throw new Error('Original file changed before restore: ' + key);
      record.size = String(stat.size);
      record.sha256 = sha256;
      if (local) {
        record.mode = Number(stat.mode & 0o777n);
        record.mtime = String(Number(stat.mtimeNs) / 1e9);
      } else record.modified = storageFileModified(files, filename, stat);
    }
    const parents = [];
    for (let parent = api.dirname(filename); ; parent = api.dirname(parent)) {
      const info = await optionalStat(volume, parent);
      if (info?.isDirectory()) break;
      if (info || parent === api.dirname(parent)) throw new Error('Invalid restore directory for ' + key);
      parents.push(parent);
    }
    for (let level = parents.length; level > 0; level--) {
      const parent = parents[level - 1];
      const binding = local ? undefined : await getBinding(parent);
      if (!local && (!binding || !files.resolve(parent).capabilities.delete)) throw new Error('Cannot roll back directory for ' + key);
      try { await volume.mkdir(parent); }
      catch (error) {
        if (error.code === 'EEXIST' && !error.errors && (await optionalStat(volume, parent))?.isDirectory()) continue;
        throw error;
      }
      const owner = directoryOwner(await optionalStat(volume, parent));
      try { await this.#record(index + '-' + level + '.dir', { key, owner, storageBinding: binding }); }
      catch (error) {
        try { if (owner && directoryOwner(await optionalStat(volume, parent)) === owner) await volume.rmdir(parent); }
        catch (cleanup) { throw new AggregateError([error, cleanup], 'Failed to journal the new restore directory.', { cause: error }); }
        throw error;
      }
      if (!owner) throw new Error('Cannot identify the created restore directory for ' + key);
    }
    record.parentOwner = directoryOwner(await optionalStat(volume, api.dirname(filename)));
    await this.#record(index + '.json', record);
  }

  async #undoRecord({ index, level, name }, files, getBinding, unavailable) {
    const journal = path.join(this.directory, name);
    const record = JSON.parse(await fs.readFile(journal, 'utf8'));
    const entry = this.entries[index], target = this.destinations.get(record.key);
    const valid = level ? record.owner === null || typeof record.owner === 'string' : typeof record.existed === 'boolean';
    if (!target || record.key !== entry?.key || !valid) {
      throw new Error('Invalid backup rollback record at index ' + index);
    }
    const { api, filename, local } = target, volume = local ? fs : files;
    if (!local) {
      if (unavailable) throw unavailable;
      await verifyRestoreVolume(getBinding, filename, entry.storageBinding, record.key);
    }
    if (level) {
      let folder = filename;
      for (let i = 0; i < level; i++) {
        folder = api.dirname(folder);
        if (folder === api.dirname(folder)) throw new Error('Invalid rollback directory for ' + record.key);
      }
      if (local) await checkBackupHostDirectory({ ...target, parts: target.parts.slice(0, -level) }, { create: false });
      else {
        // Earlier directory records used the JSON field "binding".
        const storageBinding = record.storageBinding ?? Object.entries(record).find(([field]) => field === 'binding')?.[1];
        await verifyRestoreVolume(getBinding, folder, storageBinding, record.key);
      }
      const current = await optionalStat(volume, folder);
      if (current && !record.owner) throw new Error('Cannot identify the created restore directory for ' + record.key);
      if (current && directoryOwner(current) === record.owner) {
        try { await volume.rmdir(folder); }
        catch (error) {
          // A pending sibling may still own a child. Retry the directory after
          // other targets recover, without removing an independent occupant.
          if (!error.errors && ['ENOTEMPTY', 'EEXIST'].includes(error.code)) return;
          if (!missing(error)) throw error;
        }
      }
      await fs.rename(journal, journal + '.done');
      return;
    }
    if (local) await checkBackupHostDirectory(target, { create: false });
    const parentOwner = directoryOwner(await optionalStat(volume, api.dirname(filename)));
    if (record.parentOwner && parentOwner && parentOwner !== record.parentOwner) {
      if (record.existed) throw new Error('The original parent directory is unavailable for ' + record.key);
    } else {
      const current = await checkRollbackFile(volume, target, entry, record);
      if (record.existed) {
        const copy = path.join(this.directory, index + '.original');
        const { size } = await fs.stat(copy, { bigint: true });
        if (record.size !== undefined && String(size) !== record.size) throw new Error('Original rollback file has changed size: ' + record.key);
        if (record.sha256) await verifyStagedPayload(copy, { size: Number(size), sha256: record.sha256 });
        if (local) await checkBackupHostDirectory(target, { create: true });
        else await files.mkdir(api.dirname(filename), { recursive: true });
        const mtimeMs = record.mtime === undefined ? undefined : Number(record.mtime) * 1000;
        await restoreBackupFile(target, copy, { size, mode: record.mode, mtimeMs, modified: record.modified }, files);
      } else if (current) {
        try { await volume.unlink(filename); } catch (error) { if (!missing(error)) throw error; }
      }
    }
    // Keep originals until the whole journal retires. Do not overwrite an
    // independently recovered file again while an offline volume is returning.
    await fs.rename(journal, journal + '.done');
  }

  async undo(openStorage) {
    let names;
    try { names = await fs.readdir(this.directory); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    // Files precede directories. Later files own later directory creations, and
    // levels count up from the leaf, so a child is removed before its parent.
    const records = names.flatMap(name => {
      const match = /^(0|[1-9]\d*)(?:-([1-9]\d*)\.dir|\.json)$/u.exec(name);
      return match ? [{ name, index: Number(match[1]), level: Number(match[2] ?? 0) }] : [];
    }).sort((a, b) => Number(Boolean(a.level)) - Number(Boolean(b.level)) || b.index - a.index || a.level - b.level);
    const errors = [];
    const restore = async (files, getBinding, unavailable) => {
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
