import path from 'node:path';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { joinPath } from '../storage/paths.js';
import { identityPathStyle, parseSourceUri, sourceUriPath, sourceUriWithin } from '../storage/uri.js';
import { nativePathWithin } from '../library/native-path.js';
import { nativeDateFromUnixNanoseconds } from '../users/native.js';
import { maxBackupEntries } from './backup-archive.js';
import type { StorageFileStat, StorageFileSystem } from '../storage/files.js';
import type { ExactInteger } from '../storage/range.js';
import type { createConfiguredStorage } from '../storage-bootstrap.js';
import type { BackupFileAttributes, BackupOptions, SaveBackupPayload } from './backup-archive.js';

type UriPaths = Pick<typeof path, 'join' | 'dirname'> & { relative?: never; sep?: never; isAbsolute?: never };
export type BackupPathApi = typeof path | UriPaths;

export interface BackupPaths {
  configurationDirectoryPath?: string | null;
  programDataPath?: string | null;
  dataPath: string;
  defaultMetadataPath?: string | null;
  metadataPath?: string | null;
}

interface BackupRoot {
  prefix: string;
  root: string;
  local: boolean;
  topOnly: boolean;
  api: BackupPathApi;
}

export interface BackupTarget {
  root: string;
  parts: string[];
  api: BackupPathApi;
  local: boolean;
  filename: string;
}

type ConfiguredStorage = Awaited<ReturnType<typeof createConfiguredStorage>>;
type StorageGeneration = Pick<ReturnType<ConfiguredStorage['retainGeneration']>, 'fileSystem' | 'archiveBinding'>;
type SourceVolume = typeof fs | StorageGeneration['fileSystem'];
type BackupSource = { root: BackupRoot; filename: string; key: string };
export type BackupSourceVersion = BackupSource & { version: string; storageBinding: string | null };
export type RestoreBinding = StorageGeneration['archiveBinding'];

const configFile = (name: string) => /\.(?:xml|json)$/iu.test(name);
const windowsReservedName = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu;
const portableName = (name: string) => Boolean(name) && name !== '.' && name !== '..'
  && !/[/\\:\x00-\x1f]/u.test(name) && !/[. ]$/u.test(name) && !windowsReservedName.test(name);
const foldCompare = (api: BackupPathApi, value: string) => api === path.win32 || process.platform === 'win32' || process.platform === 'darwin'
  ? value.toLowerCase() : value;
const uriPrefix = (value: string) => parseSourceUri(value, { prefix: true });
const uriKey = (value: string) => uriPrefix(value).canonical;

function pathApi(root: string): BackupPathApi {
  const style = identityPathStyle(root);
  if (style !== 'uri') return style === 'windows' ? path.win32 : path.posix;
  const { origin, pathname, canonical } = uriPrefix(root);
  if (!origin || pathname && !pathname.startsWith('/')) throw new Error('Backup requires a hierarchical metadata URI.');
  return {
    join(directory: string, ...parts: string[]) {
      const url = new URL(directory);
      url.pathname = url.pathname.replace(/\/+$/u, '') + '/' + parts.map(encodeURIComponent).join('/');
      return url.href;
    },
    dirname(filename: string) {
      const url = new URL(filename), pathname = url.pathname.replace(/\/+$/u, '');
      if (!pathname) return filename;
      url.pathname = path.posix.dirname(pathname);
      return uriKey(url.href) === canonical ? root : url.href;
    },
  };
}

export function backupRoots(paths: BackupPaths, options: BackupOptions) {
  const { configurationDirectoryPath, programDataPath, dataPath, defaultMetadataPath, metadataPath } = paths;
  const roots: BackupRoot[] = [];
  function add(prefix: string, root: string | null | undefined, { local = false, topOnly = false } = {}) {
    if (root) roots.push({ prefix, root, local, topOnly, api: pathApi(root) });
  }
  if (configurationDirectoryPath) {
    add('Config', configurationDirectoryPath, { local: true, topOnly: true });
    for (const name of ['users', 'ScheduledTasks']) add('Config/' + name, path.join(configurationDirectoryPath, name), { local: true });
  }
  if (programDataPath) add('Root', path.join(programDataPath, 'root'));
  add('Data/ScheduledTasks', path.join(dataPath, 'ScheduledTasks'), { local: true });
  for (const name of ['collections', 'playlists',
    ...(options.Subtitles ? ['subtitles'] : []), ...(options.Trickplay ? ['trickplay'] : [])]) {
    add('Data/' + name, path.join(dataPath, name));
  }
  if (options.Metadata) {
    add('Data/metadata', metadataPath);
    if (defaultMetadataPath !== metadataPath) add('Data/metadata-default', defaultMetadataPath);
  }
  return roots;
}

export function backupDestination(roots: readonly BackupRoot[], key: string): BackupTarget {
  for (const root of roots) {
    if (!key.startsWith(root.prefix + '/')) continue;
    const parts = key.slice(root.prefix.length + 1).split('/');
    if (root.topOnly && (parts.length !== 1 || !configFile(parts[0]))) continue;
    if (parts.every(portableName)) return { ...root, parts, filename: root.api.join(root.root, ...parts) };
  }
  throw new Error('Backup entry is outside the selected file scopes.');
}

export const storageDefinitionKey = 'Storage/configuration.json';

export function storageDefinitionTarget(filename: string): BackupTarget {
  return { root: path.dirname(filename), parts: [path.basename(filename)], api: path, local: true, filename };
}

export async function validateRestoreTarget(files: StorageFileSystem, target: Pick<BackupTarget, 'filename' | 'api'>, key: string,
  { modified, requireSource = false }: { modified?: string; requireSource?: boolean } = {}) {
  const invalid = (detail: string) => Object.assign(new Error('Cannot restore ' + key + ': ' + detail), { status: 422 });
  const capabilities = files.resolve(target.filename).capabilities;
  for (const name of ['create', 'replace', 'atomicReplace'] as const) {
    if (!capabilities[name]) throw invalid('the storage mount does not support ' + name + '.');
  }
  if (modified !== undefined && !capabilities.writeModified) throw invalid('the storage mount cannot restore the modification time.');
  const stat = async (filename: string) => {
    try { return await files.lstat(filename); }
    catch (error) { if (failureProperty(error, 'code') !== 'ENOENT' || failureProperty(error, 'errors') !== undefined) throw error; }
  };
  const existing = await stat(target.filename);
  if (requireSource && !existing?.isFile()) throw changedFile(key);
  if (existing && !existing.isFile()) throw invalid('the destination is not a regular file.');
  if (!existing && !capabilities.delete) throw invalid('the mount cannot roll back a new file.');
  for (let parent = target.api.dirname(target.filename); ; parent = target.api.dirname(parent)) {
    const info = await stat(parent);
    if (info?.isDirectory()) break;
    const parentCapabilities = files.resolve(parent).capabilities;
    if (info || !parentCapabilities.mkdir || !parentCapabilities.delete || parent === target.api.dirname(parent)) {
      throw invalid('the destination directory cannot be created and rolled back.');
    }
  }
}

function fileAttributes(stat: StorageFileStat): BackupFileAttributes {
  if (!('mtimeNs' in stat) || !('mode' in stat) || typeof stat.mode !== 'bigint') {
    throw new TypeError('Host backup requires native file attributes.');
  }
  return { mtimeMs: Number(stat.mtimeNs) / 1e6, ...(process.platform !== 'win32' && { mode: Number(stat.mode & 0o777n) }) };
}

export function storageFileModified(files: StorageFileSystem, filename: string, stat: StorageFileStat) {
  if (files.resolve(filename).capabilities.writeModified) {
    if (!('mtimeNs' in stat)) throw new TypeError('Backup source has no nanosecond modification time.');
    return nativeDateFromUnixNanoseconds(stat.mtimeNs).replace(' ', 'T') + 'Z';
  }
}

export async function captureStorageDefinition(filename: string, configuration: unknown, save: SaveBackupPayload) {
  if (!(await fs.lstat(filename)).isFile()) throw new Error('The selected storage definition must be a regular file.');
  const file = await fs.open(filename, 'r');
  try {
    const bytes = await file.readFile();
    if (!isDeepStrictEqual(JSON.parse(bytes.toString('utf8')), configuration)) throw new Error('The selected storage definition differs from the active mounts.');
    await save(storageDefinitionKey, [bytes], fileAttributes(await file.stat({ bigint: true })));
  } finally { await file.close(); }
}

function requireGeneration(generation: StorageGeneration | undefined): StorageGeneration {
  if (!generation) throw new TypeError('Backup source requires an admitted storage generation.');
  return generation;
}

async function visitBackupFiles(roots: readonly BackupRoot[], backupDirectory: string, storageConfigurationPath: string,
  generation: StorageGeneration | undefined, visitFile: (source: BackupSource, files: SourceVolume) => unknown) {
  const fileSystem = generation?.fileSystem;
  const prefixes = fileSystem?.identityMap.exportState().prefixes ?? [];
  for (const root of roots) {
    const mountedFiles = root.local ? undefined : requireGeneration(generation).fileSystem;
    const files = mountedFiles ?? fs;
    const rootStyle = identityPathStyle(root.root), uri = rootStyle === 'uri';
    const rootUriPath = uri ? uriPrefix(root.root).pathname : '';
    const relative = (left: string, right: string) => {
      if (!root.api.relative) throw new TypeError('The backup filesystem path API requires relative paths.');
      return root.api.relative(left, right);
    };
    const within = uri ? (filename: string, directory: string) => identityPathStyle(directory) === 'uri' && sourceUriWithin(filename, directory)
      : nativePathWithin;
    const same = uri ? (left: string, right: string) => identityPathStyle(left) === 'uri' && uriKey(left) === uriKey(right)
      : (left: string, right: string) => !relative(foldCompare(root.api, left), foldCompare(root.api, right));
    const mountKey = uri ? uriKey : (filename: string) => requireGeneration(generation).fileSystem.accessPath(filename);
    // A bound subtree need not have a directory entry on its parent's backend.
    // Walk each visible binding once, in the same storage generation as the parent.
    const mounted = new Map<string, { directory: string; prefix: string }>();
    if (mountedFiles) {
      for (const { identityRoot, accessRoot, style } of prefixes) {
        if (style !== rootStyle || !within(identityRoot, root.root) || within(identityRoot, backupDirectory)) continue;
        const subdirectory = uri ? uriPrefix(identityRoot).pathname.slice(rootUriPath.length + 1)
          : relative(root.root, identityRoot);
        if (!subdirectory) continue;
        const parts = uri ? subdirectory.split('/').map(decodeURIComponent) : subdirectory.split(root.api.sep ?? path.sep);
        const directory = uri ? root.api.join(root.root, ...parts) : root.api.join(root.root, subdirectory);
        const expectedAccess = uri ? joinPath(accessRoot, sourceUriPath(directory)) : accessRoot;
        if (mountedFiles.accessPath(directory) !== expectedAccess) continue;
        if (!parts.every(portableName)) throw new Error('A backup filename cannot be represented in this archive.');
        mounted.set(mountKey(directory), { directory, prefix: [root.prefix, ...parts].join('/') });
      }
    }
    async function visit(directory: string, prefix: string, optional = false): Promise<void> {
      let entries;
      try {
        if (!(await files.lstat(directory)).isDirectory()) throw new Error('Backup source must be a directory.');
        entries = mountedFiles ? await mountedFiles.readdir(directory, { withFileTypes: true })
          : await fs.readdir(directory, { withFileTypes: true });
      } catch (error) { if (optional && failureProperty(error, 'code') === 'ENOENT') return; throw error; }
      for (const entry of entries) {
        if (root.topOnly && (!entry.isFile() || !configFile(entry.name))) continue;
        if (!portableName(entry.name)) throw new Error('A backup filename cannot be represented in this archive.');
        const filename = root.api.join(directory, entry.name), key = prefix + '/' + entry.name;
        if (same(backupDirectory, filename) || same(storageConfigurationPath, filename)
          || mounted.size && mounted.has(mountKey(filename))) continue;
        if (entry.isDirectory()) { await visit(filename, key); continue; }
        if (!entry.isFile()) continue;
        await visitFile({ root, filename, key }, files);
      }
    }
    await visit(root.root, root.prefix, true);
    for (const { directory, prefix } of mounted.values()) await visit(directory, prefix);
  }
}

function strongVersion(stat: StorageFileStat): string | undefined {
  const version = failureProperty(stat, 'version');
  return failureProperty(stat, 'versionReliability') === 'strong' && typeof version === 'string' && version ? version : undefined;
}
const fileVersion = (stat: StorageFileStat) =>
  ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].map(name => failureProperty(stat, name)).concat(strongVersion(stat)).join(':');
const changedFile = (key: string, cause?: unknown) => Object.assign(new Error('A source file changed during backup: ' + key, { cause }), { status: 409 });
const changedCodes = new Set<unknown>(['ENOENT', 'ENOTDIR', 'EISDIR', 'not-found', 'not-directory', 'is-directory', 'version-changed']);
const sourceFailure = (key: string, error: unknown) => failureProperty(error, 'errors') === undefined && changedCodes.has(failureProperty(error, 'code'))
  ? changedFile(key, error) : error;

function validateBackupVolumeIdentity(key: string, binding: string | null | undefined) {
  if (!/^[0-9a-f]{64}$/u.test(binding ?? '')) {
    throw Object.assign(new Error('Cannot back up ' + key + ' without a stable storage volume identity.'), { status: 422 });
  }
}

export async function preflightBackupVolumes(roots: readonly BackupRoot[], backupDirectory: string, storageConfigurationPath: string,
  generation: StorageGeneration, signal?: AbortSignal) {
  const { fileSystem, archiveBinding } = generation;
  const directoryStats: NonNullable<Parameters<RestoreBinding>[1]>['directoryStats'] = new Map();
  let count = 0;
  await visitBackupFiles(roots.filter(root => !root.local), backupDirectory, storageConfigurationPath, generation, async ({ filename, key, root }) => {
    signal?.throwIfAborted();
    if (++count + 2 > maxBackupEntries) throw new Error('Backup exceeds the maximum supported ZIP entry count.');
    const info = await fileSystem.stat(filename, { bigint: true });
    validateBackupVolumeIdentity(key, await archiveBinding(filename, { directoryStats }));
    await validateRestoreTarget(fileSystem, { filename, api: root.api }, key,
      { modified: storageFileModified(fileSystem, filename, info), requireSource: true });
  });
  return count;
}

export async function snapshotBackupFiles(roots: readonly BackupRoot[], backupDirectory: string, storageConfigurationPath: string,
  generation: StorageGeneration) {
  // Share parent observations only within this inventory. Copy and restore
  // verify against the current directory and mount identities independently.
  const inventory: BackupSourceVersion[] = [];
  const directoryStats: NonNullable<Parameters<RestoreBinding>[1]>['directoryStats'] = new Map();
  await visitBackupFiles(roots, backupDirectory, storageConfigurationPath, generation, async (source, files) => {
    if (inventory.length + 3 > maxBackupEntries) throw new Error('Backup exceeds the maximum supported ZIP entry count.');
    const stat = await files.stat(source.filename, { bigint: true });
    inventory.push({ ...source, version: fileVersion(stat), storageBinding: await generation.archiveBinding(source.filename, { directoryStats }) });
  });
  return inventory;
}

export async function captureBackupFiles(roots: readonly BackupRoot[], backupDirectory: string, save: SaveBackupPayload,
  storageConfigurationPath: string, generation?: StorageGeneration, inventory?: readonly BackupSourceVersion[]) {
  async function capture({ root, filename, key, version, storageBinding }: BackupSource & Partial<Pick<BackupSourceVersion, 'version' | 'storageBinding'>>,
    files: SourceVolume) {
    const observe = async <Value>(operation: () => Value): Promise<Awaited<Value>> => {
      try { return await operation(); } catch (error) { throw sourceFailure(key, error); }
    };
    const sourceStat = () => observe(() => files.stat(filename, { bigint: true }));
    const before = await sourceStat();
    if (!before.isFile()) throw changedFile(key);
    const storage = root.local ? undefined : requireGeneration(generation);
    const attributes: BackupFileAttributes = !storage ? fileAttributes(before) : {
      storageBinding: await observe(() => storage.archiveBinding(filename)),
      modified: storageFileModified(storage.fileSystem, filename, before),
    };
    if (version !== undefined && (version !== fileVersion(before) || storageBinding !== attributes.storageBinding)) throw changedFile(key);
    if (storage) {
      validateBackupVolumeIdentity(key, attributes.storageBinding);
      await observe(() => validateRestoreTarget(storage.fileSystem, { filename, api: root.api }, key,
        { modified: attributes.modified, requireSource: true }));
    }
    const handle = storage ? await observe(() => storage.fileSystem.openRead(filename, { ifMatch: strongVersion(before) })) : undefined;
    async function* read() {
      const source = handle ? handle.stream : createReadStream(filename);
      try { yield* source; } catch (error) { throw sourceFailure(key, error); }
    }
    const size = await withCleanup(() => save(key, read(), attributes), [() => handle?.close()], 'Backup file capture and close failed.');
    const after = await sourceStat();
    if (!after.isFile() || BigInt(size) !== before.size || fileVersion(before) !== fileVersion(after)
      || root.local && failureProperty(before, 'mode') !== failureProperty(after, 'mode')) throw changedFile(key);
  }
  if (inventory) {
    const { fileSystem } = requireGeneration(generation);
    for (const source of inventory) await capture(source, fileSystem);
  } else await visitBackupFiles(roots, backupDirectory, storageConfigurationPath, generation, capture);
}

export async function renameWithWindowsRetry(source: string, destination: string) {
  for (let attempt = 0; ; attempt++) {
    try { await fs.rename(source, destination); return; }
    catch (error) {
      if (process.platform !== 'win32') throw error;
      const code = failureProperty(error, 'code');
      if ((code !== 'EPERM' && code !== 'EACCES') || attempt >= 5) throw error;
      await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

export async function checkBackupHostDirectory(target: BackupTarget, { create }: { create: boolean }) {
  let parent = target.root;
  for (const part of ['', ...target.parts.slice(0, -1)]) {
    parent = target.api.join(parent, part);
    try { if (!(await fs.lstat(parent)).isDirectory()) throw new Error('Invalid backup destination directory.'); }
    catch (error) {
      if (failureProperty(error, 'code') !== 'ENOENT') throw error;
      if (!create) return;
      await fs.mkdir(parent, { recursive: part === '' });
    }
  }
}

export async function validateHostRestoreTarget(target: BackupTarget, key: string) {
  try {
    await checkBackupHostDirectory(target, { create: false });
    const info = await fs.lstat(target.filename).catch(error => {
      if (failureProperty(error, 'code') !== 'ENOENT') throw error;
    });
    if (info && !info.isFile()) throw new Error('The destination is not a regular file.');
    if (info && process.platform === 'win32') await fs.access(target.filename, fs.constants.W_OK);
    let parent = target.api.dirname(target.filename);
    for (;;) {
      try { await fs.access(parent, fs.constants.W_OK | fs.constants.X_OK); break; }
      catch (error) {
        const next = target.api.dirname(parent);
        if (failureProperty(error, 'code') !== 'ENOENT' || next === parent) throw error;
        parent = next;
      }
    }
  } catch (cause) {
    throw Object.assign(new Error('Cannot restore host file ' + key + ': ' + String(failureProperty(cause, 'message')), { cause }), { status: 422 });
  }
}

export async function restoreBackupFile(target: BackupTarget, source: string,
  { size, mode, mtimeMs, modified }: BackupFileAttributes & { size: ExactInteger }, files?: StorageFileSystem) {
  const { api, local, filename } = target;
  const directory = api.dirname(filename);
  if (local) {
    const temporary = api.join(directory, '.restore-' + randomUUID());
    let failed = false;
    let primary: unknown;
    try {
      // Open the staging file exclusively with owner write access so setting a
      // read-only POSIX mode (e.g. 0444/0400) never blocks syncing on the open fd.
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        const input = await fs.open(source, 'r');
        try {
          const buffer = Buffer.allocUnsafe(64 * 1024);
          for (;;) {
            const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
            if (bytesRead === 0) break;
            let offset = 0;
            while (offset < bytesRead) {
              const { bytesWritten } = await handle.write(buffer, offset, bytesRead - offset);
              offset += bytesWritten;
            }
          }
        } finally { await input.close(); }
        if (mtimeMs !== undefined) await handle.utimes(new Date(), String(mtimeMs / 1000));
        if (mode !== undefined && process.platform !== 'win32') await handle.chmod(mode);
        await handle.sync();
      } finally { await handle.close(); }
      await renameWithWindowsRetry(temporary, filename);
    } catch (error) { failed = true; primary = error; throw error; }
    finally {
      try { await fs.rm(temporary, { force: true }); }
      catch (cleanupError) {
        if (failed) throw new AggregateError([primary, cleanupError],
          String(failureProperty(primary, 'message') ?? 'Backup restore and temporary cleanup failed.'), { cause: primary });
        throw cleanupError;
      }
    }
  } else {
    if (!files) throw new TypeError('The archived storage is unavailable.');
    const input = createReadStream(source);
    try { await files.writeFile(filename, input, { size: BigInt(size), atomic: true, modified }); }
    finally { input.destroy(); }
  }
}
