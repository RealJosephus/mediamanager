import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { failureProperty } from '../core/operation-failure.js';
import { archiveRevision } from './backup-archive.js';
import type { SystemBackups } from './backups.js';

type Catalog = Awaited<ReturnType<SystemBackups['list']>>;
type Directory = { path: string; device: string; inode: string };
type ExportMode = 'copy' | 'verify';
const conflict = () => Object.assign(new Error('The reviewed backup or export destination changed.'), { status: 409 });
const sameFile = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const sameDirectory = (a: Directory, b: Directory) =>
  a.path === b.path && a.device === b.device && a.inode === b.inode;

function contains(parent: string, child: string) {
  const normalize = (value: string) => process.platform === 'darwin' ? value.toLowerCase() : value;
  const relative = path.relative(normalize(parent), normalize(child));
  return !relative || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

async function identify(target: string): Promise<Directory> {
  if (!path.isAbsolute(target) || /[\0\r\n]/u.test(target)) throw conflict();
  const absolute = path.resolve(target);
  const info = await fs.lstat(absolute, { bigint: true });
  if (!info.isDirectory() || !info.ino) throw conflict();
  const canonical = await fs.realpath(absolute);
  if (path.dirname(canonical) === canonical || !sameFile(info, await fs.lstat(canonical, { bigint: true }))) throw conflict();
  await fs.access(canonical, constants.W_OK | constants.X_OK);
  return { path: canonical, device: String(info.dev), inode: String(info.ino) };
}

async function hashArchive(file: fs.FileHandle, size: bigint, signal: AbortSignal, destination?: fs.FileHandle) {
  const hash = createHash('sha256');
  if (size <= 0n || size > BigInt(Number.MAX_SAFE_INTEGER)) throw conflict();
  const buffer = Buffer.allocUnsafe(256 * 1024);
  for (let offset = 0; offset < Number(size);) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, Number(size) - offset), offset);
    if (!bytesRead) throw conflict();
    const bytes = buffer.subarray(0, bytesRead);
    hash.update(bytes);
    if (destination) await destination.writeFile(bytes);
    offset += bytesRead;
  }
  return hash.digest('hex');
}

async function checkFile(filename: string, file: fs.FileHandle, revision: string) {
  const info = await fs.lstat(filename, { bigint: true });
  if (!info.isFile() || archiveRevision(info) !== revision || archiveRevision(await file.stat({ bigint: true })) !== revision) throw conflict();
  return info;
}

// Only an operator-configured path can receive an archive. Pin the mounted
// directory at startup so an unmount cannot silently redirect a later review.
export async function createBackupExport(backups: Pick<SystemBackups, 'directory' | 'paths' | 'list'>, configured: string | undefined,
  reserved: () => Promise<(string | undefined | null)[]>) {
  const initial = configured ? await identify(configured).catch(() => undefined) : undefined;
  async function destination() {
    if (!initial || !configured) throw conflict();
    const current = await identify(configured);
    if (!sameDirectory(initial, current)) throw conflict();
    for (const root of [backups.directory, ...Object.values(backups.paths), ...await reserved()]) {
      if (!root || !path.isAbsolute(root)) continue;
      const location = await fs.realpath(root).catch(error => {
        if (failureProperty(error, 'code') === 'ENOENT') return path.resolve(root);
        throw error;
      });
      if (contains(location, current.path) || contains(current.path, location)) throw conflict();
    }
    return current;
  }
  async function volumes() {
    const device = async (folder: string) => {
      try { return String((await fs.stat(folder, { bigint: true })).dev); }
      catch (error) {
        if (failureProperty(error, 'code') !== 'ENOENT') throw error;
        return undefined;
      }
    };
    // Data, configuration and artwork can each be mounted separately.
    // URI-backed assets do not identify a local device. New installations
    // may not have a data or backup directory until their first write.
    const sources = new Map<string, string>();
    const { programDataPath, dataPath, configurationDirectoryPath, metadataPath, defaultMetadataPath } = backups.paths;
    for (const folder of new Set([programDataPath, dataPath, configurationDirectoryPath, metadataPath, defaultMetadataPath])) {
      if (!folder || !path.isAbsolute(folder)) continue;
      const current = await device(folder);
      if (current) sources.set(folder, current);
    }
    const local = await device(backups.directory) ?? sources.get(dataPath) ?? sources.get(programDataPath ?? '');
    if (!local) throw conflict();
    return { originals: [...new Set(sources.values())].sort(), local };
  }
  async function review() {
    const archives = await backups.list();
    const target = await destination().catch(() => undefined);
    const devices = await volumes();
    const details = { Directory: backups.directory, LocalSameVolume: devices.originals.includes(devices.local),
      Configured: Boolean(configured), Available: Boolean(target),
      ...target && { Target: target.path, SameVolume: devices.originals.includes(target.device) || target.device === devices.local } };
    return { archives, target, details, revision: { archives, target, devices, details } };
  }
  async function archive(mode: ExportMode, name: string, check: (revision: Awaited<ReturnType<typeof review>>['revision']) => void, signal: AbortSignal) {
    const { archives, target, revision } = await review();
    check(revision);
    if (!target) throw conflict();
    const record = archives.find(entry => path.basename(entry.manifest.Path) === name);
    if (!record || !/^[^:/\\\0\r\n]+\.zip$/iu.test(name)) throw conflict();
    try { return await copyArchive(target, record, name, signal, destination, mode); }
    catch (error) {
      const code = failureProperty(error, 'code');
      if (code === 'ENOSPC' || code === 'EDQUOT') throw Object.assign(new Error('Insufficient backup storage.'), { status: 507 });
      if (code === 'ENOENT' || code === 'EEXIST' || code === 'ELOOP') throw conflict();
      if (code === 'EACCES' || code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'EROFS') {
        throw Object.assign(new Error('Backup destination does not permit publication.'), { status: 422 });
      }
      throw error;
    }
  }
  return { review, archive };
}

async function copyArchive(target: Directory, record: Catalog[number], name: string, signal: AbortSignal,
  destination: () => Promise<Directory>, mode: ExportMode) {
  const filename = record.manifest.Path;
  const output = path.join(target.path, name);
  const temporary = path.join(target.path, '.' + randomUUID() + '.partial');
  const requireTarget = async () => {
    if (!sameDirectory(target, await destination())) throw conflict();
    signal.throwIfAborted();
  };
  signal.throwIfAborted();
  if (!(await fs.lstat(filename)).isFile()) throw conflict();
  const source = await fs.open(filename, 'r');
  try {
    const info = await checkFile(filename, source, record.revision);
    const existing = await fs.lstat(output, { bigint: true }).catch(error => {
      if (failureProperty(error, 'code') !== 'ENOENT') throw error;
    });
    // Recover a lost response by reading both files. Only an explicit copy
    // can open a temporary file or publish a missing destination.
    if (!existing && mode !== 'copy') throw Object.assign(new Error('No published backup copy.'), { status: 404 });
    if (existing && (!existing.isFile() || existing.size !== info.size || sameFile(existing, info))) throw conflict();
    await requireTarget();
    // A repeat checks the previous receipt against both files. Never truncate
    // an existing destination, even when it has the expected name and size.
    const candidate = existing ? output : temporary;
    const file = await fs.open(candidate, existing ? 'r' : 'wx+', 0o600);
    let owned: BigIntStats | undefined;
    try {
      if (!existing) owned = await file.stat({ bigint: true });
      else await checkFile(candidate, file, archiveRevision(existing));
      const digest = await hashArchive(source, info.size, signal, existing ? undefined : file);
      if (!existing) await file.sync();
      const saved = existing ?? await file.stat({ bigint: true });
      if (!saved.ino || saved.size !== info.size || await hashArchive(file, saved.size, signal) !== digest) throw conflict();
      await requireTarget();
      await checkFile(filename, source, record.revision);
      await checkFile(candidate, file, archiveRevision(saved));
      if (!existing) await fs.link(temporary, output);
      const published = await fs.lstat(output, { bigint: true });
      if (!published.isFile() || !sameFile(saved, published) || published.size !== info.size ||
          published.mtimeNs !== saved.mtimeNs || !sameDirectory(target, await identify(target.path))) throw conflict();
      return { ArchiveFileName: name, Bytes: String(info.size), Sha256: digest, AlreadyPresent: Boolean(existing) };
    } finally {
      await file.close();
      if (owned && sameDirectory(target, await identify(target.path))) {
        const remaining = await fs.lstat(temporary, { bigint: true }).catch(error => {
          if (failureProperty(error, 'code') !== 'ENOENT') throw error;
        });
        if (remaining?.isFile() && sameFile(owned, remaining)) await fs.unlink(temporary);
      }
    }
  } finally { await source.close(); }
}
