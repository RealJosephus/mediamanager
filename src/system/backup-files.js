import path from 'node:path';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { withCleanup } from '../core/operation-failure.js';
import { joinPath } from '../storage/paths.js';
import { identityPathStyle, parseSourceUri, sourceUriPath, sourceUriWithin } from '../storage/uri.js';
import { nativePathWithin } from '../library/native-path.js';
import { nativeDateFromUnixNanoseconds } from '../users/native.js';
import { maxBackupEntries } from './backup-archive.js';

const configFile = name => /\.(?:xml|json)$/iu.test(name);
const windowsReservedName = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu;
const portableName = name => Boolean(name) && name !== '.' && name !== '..'
  && !/[/\\:\x00-\x1f]/u.test(name) && !/[. ]$/u.test(name) && !windowsReservedName.test(name);
const foldCompare = (api, value) => api === path.win32 || process.platform === 'win32' || process.platform === 'darwin'
  ? value.toLowerCase() : value;
const uriPrefix = value => parseSourceUri(value, { prefix: true });
const uriKey = value => uriPrefix(value).canonical;

function pathApi(root) {
  const style = identityPathStyle(root);
  if (style !== 'uri') return style === 'windows' ? path.win32 : path.posix;
  const { origin, pathname, canonical } = uriPrefix(root);
  if (!origin || pathname && !pathname.startsWith('/')) throw new Error('Backup requires a hierarchical metadata URI.');
  return {
    join(directory, ...parts) {
      const url = new URL(directory);
      url.pathname = url.pathname.replace(/\/+$/u, '') + '/' + parts.map(encodeURIComponent).join('/');
      return url.href;
    },
    dirname(filename) {
      const url = new URL(filename), pathname = url.pathname.replace(/\/+$/u, '');
      if (!pathname) return filename;
      url.pathname = path.posix.dirname(pathname);
      return uriKey(url.href) === canonical ? root : url.href;
    },
  };
}

export function backupRoots(paths, options, { localTaskHistory = true } = {}) {
  const { configurationDirectoryPath, programDataPath, dataPath, defaultMetadataPath, metadataPath } = paths;
  const roots = [];
  function add(prefix, root, { local = false, topOnly = false } = {}) {
    if (root) roots.push({ prefix, root, local, topOnly, api: pathApi(root) });
  }
  if (configurationDirectoryPath) {
    add('Config', configurationDirectoryPath, { local: true, topOnly: true });
    for (const name of ['users', 'ScheduledTasks']) add('Config/' + name, path.join(configurationDirectoryPath, name), { local: true });
  }
  if (programDataPath) add('Root', path.join(programDataPath, 'root'));
  add('Data/ScheduledTasks', path.join(dataPath, 'ScheduledTasks'), { local: localTaskHistory });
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

export function backupDestination(roots, key) {
  for (const root of roots) {
    if (!key.startsWith(root.prefix + '/')) continue;
    const parts = key.slice(root.prefix.length + 1).split('/');
    if (root.topOnly && (parts.length !== 1 || !configFile(parts[0]))) continue;
    if (parts.every(portableName)) return { ...root, parts, filename: root.api.join(root.root, ...parts) };
  }
  throw new Error('Backup entry is outside the selected file scopes.');
}

export const storageDefinitionKey = 'Storage/configuration.json';

export function storageDefinitionTarget(filename) {
  return { root: path.dirname(filename), parts: [path.basename(filename)], api: path, local: true, filename };
}

export async function validateRestoreTarget(files, target, key, { modified, requireSource = false } = {}) {
  const invalid = detail => Object.assign(new Error('Cannot restore ' + key + ': ' + detail), { status: 422 });
  const capabilities = files.resolve(target.filename).capabilities;
  for (const name of ['create', 'replace', 'atomicReplace']) {
    if (!capabilities[name]) throw invalid('the storage mount does not support ' + name + '.');
  }
  if (modified !== undefined && !capabilities.writeModified) throw invalid('the storage mount cannot restore the modification time.');
  const stat = async filename => {
    try { return await files.lstat(filename); }
    catch (error) { if (error.code !== 'ENOENT' || error.errors !== undefined) throw error; }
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

function fileAttributes(stat) {
  return { mtimeMs: Number(stat.mtimeNs) / 1e6, ...(process.platform !== 'win32' && { mode: Number(stat.mode & 0o777n) }) };
}

export function storageFileModified(files, filename, stat) {
  if (files.resolve(filename).capabilities.writeModified) return nativeDateFromUnixNanoseconds(stat.mtimeNs).replace(' ', 'T') + 'Z';
}

export async function captureStorageDefinition(filename, configuration, save) {
  if (!(await fs.lstat(filename)).isFile()) throw new Error('The selected storage definition must be a regular file.');
  const file = await fs.open(filename, 'r');
  try {
    const bytes = await file.readFile();
    if (!isDeepStrictEqual(JSON.parse(bytes), configuration)) throw new Error('The selected storage definition differs from the active mounts.');
    await save(storageDefinitionKey, [bytes], fileAttributes(await file.stat({ bigint: true })));
  } finally { await file.close(); }
}

async function visitBackupFiles(roots, backupDirectory, storageConfigurationPath, generation, visitFile) {
  const fileSystem = generation?.fileSystem;
  const prefixes = fileSystem?.identityMap.exportState().prefixes ?? [];
  for (const root of roots) {
    const files = root.local ? fs : fileSystem;
    const rootStyle = identityPathStyle(root.root), uri = rootStyle === 'uri';
    const rootUriPath = uri ? uriPrefix(root.root).pathname : undefined;
    const within = uri ? (filename, directory) => identityPathStyle(directory) === 'uri' && sourceUriWithin(filename, directory)
      : nativePathWithin;
    const same = uri ? (left, right) => identityPathStyle(left) === 'uri' && uriKey(left) === uriKey(right)
      : (left, right) => !root.api.relative(foldCompare(root.api, left), foldCompare(root.api, right));
    const mountKey = uri ? uriKey : filename => files.accessPath(filename);
    // A bound subtree need not have a directory entry on its parent's backend.
    // Walk each visible binding once, in the same storage generation as the parent.
    const mounted = new Map();
    if (!root.local) {
      for (const { identityRoot, accessRoot, style } of prefixes) {
        if (style !== rootStyle || !within(identityRoot, root.root) || within(identityRoot, backupDirectory)) continue;
        const relative = uri ? uriPrefix(identityRoot).pathname.slice(rootUriPath.length + 1)
          : root.api.relative(root.root, identityRoot);
        if (!relative) continue;
        const parts = uri ? relative.split('/').map(decodeURIComponent) : relative.split(root.api.sep);
        const directory = uri ? root.api.join(root.root, ...parts) : root.api.join(root.root, relative);
        const expectedAccess = uri ? joinPath(accessRoot, sourceUriPath(directory)) : accessRoot;
        if (files.accessPath(directory) !== expectedAccess) continue;
        if (!parts.every(portableName)) throw new Error('A backup filename cannot be represented in this archive.');
        mounted.set(mountKey(directory), { directory, prefix: [root.prefix, ...parts].join('/') });
      }
    }
    async function visit(directory, prefix, optional = false) {
      let entries;
      try {
        if (!(await files.lstat(directory)).isDirectory()) throw new Error('Backup source must be a directory.');
        entries = await files.readdir(directory, { withFileTypes: true });
      } catch (error) { if (optional && error.code === 'ENOENT') return; throw error; }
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

const strongVersion = stat => stat.versionReliability === 'strong' && typeof stat.version === 'string' && stat.version ? stat.version : undefined;
const fileVersion = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, strongVersion(stat)].join(':');
const changedFile = (key, cause) => Object.assign(new Error('A source file changed during backup: ' + key, { cause }), { status: 409 });
const sourceFailure = (key, error) => error?.errors === undefined && ['ENOENT', 'ENOTDIR', 'EISDIR', 'not-found', 'not-directory', 'is-directory', 'version-changed'].includes(error?.code)
  ? changedFile(key, error) : error;

export async function snapshotBackupFiles(roots, backupDirectory, storageConfigurationPath, generation) {
  // Share parent observations only within this inventory. Copy and restore
  // verify against the current directory and mount identities independently.
  const inventory = [], directoryStats = new Map();
  await visitBackupFiles(roots, backupDirectory, storageConfigurationPath, generation, async (source, files) => {
    if (inventory.length + 3 > maxBackupEntries) throw new Error('Backup exceeds the maximum supported ZIP entry count.');
    const stat = await files.stat(source.filename, { bigint: true });
    inventory.push({ ...source, version: fileVersion(stat), storageBinding: await generation.archiveBinding(source.filename, { directoryStats }) });
  });
  return inventory;
}

export async function captureBackupFiles(roots, backupDirectory, save, storageConfigurationPath, generation, inventory) {
  async function capture({ root, filename, key, version, storageBinding }, files) {
    const observe = async operation => {
      try { return await operation(); } catch (error) { throw sourceFailure(key, error); }
    };
    const sourceStat = () => observe(() => files.stat(filename, { bigint: true }));
    const before = await sourceStat();
    if (!before.isFile()) throw changedFile(key);
    const attributes = root.local ? fileAttributes(before) : {
      storageBinding: await observe(() => generation.archiveBinding(filename)),
      modified: storageFileModified(files, filename, before),
    };
    if (version !== undefined && (version !== fileVersion(before) || storageBinding !== attributes.storageBinding)) throw changedFile(key);
    if (!root.local && !/^[0-9a-f]{64}$/u.test(attributes.storageBinding)) {
      throw Object.assign(new Error('Cannot back up ' + key + ' without a stable storage volume identity.'), { status: 422 });
    }
    if (!root.local) await observe(() => validateRestoreTarget(files, { filename, api: root.api }, key,
      { modified: attributes.modified, requireSource: true }));
    const handle = root.local ? undefined : await observe(() => files.openRead(filename, { ifMatch: strongVersion(before) }));
    async function* read() {
      const source = handle ? handle.stream : createReadStream(filename);
      try { yield* source; } catch (error) { throw sourceFailure(key, error); }
    }
    const size = await withCleanup(() => save(key, read(), attributes), [() => handle?.close()], 'Backup file capture and close failed.');
    const after = await sourceStat();
    if (!after.isFile() || BigInt(size) !== before.size || fileVersion(before) !== fileVersion(after) || root.local && before.mode !== after.mode) throw changedFile(key);
  }
  if (inventory) {
    for (const source of inventory) await capture(source, generation.fileSystem);
  } else await visitBackupFiles(roots, backupDirectory, storageConfigurationPath, generation, capture);
}

export async function renameWithWindowsRetry(source, destination) {
  for (let attempt = 0; ; attempt++) {
    try { await fs.rename(source, destination); return; }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error?.code) || attempt >= 5) throw error;
      await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

export async function checkBackupHostDirectory(target, { create }) {
  let parent = target.root;
  for (const part of ['', ...target.parts.slice(0, -1)]) {
    parent = target.api.join(parent, part);
    try { if (!(await fs.lstat(parent)).isDirectory()) throw new Error('Invalid backup destination directory.'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!create) return;
      await fs.mkdir(parent, { recursive: part === '' });
    }
  }
}

export async function validateHostRestoreTarget(target, key) {
  try {
    await checkBackupHostDirectory(target, { create: false });
    const info = await fs.lstat(target.filename).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info && !info.isFile()) throw new Error('The destination is not a regular file.');
    if (info && process.platform === 'win32') await fs.access(target.filename, fs.constants.W_OK);
    let parent = target.api.dirname(target.filename);
    for (;;) {
      try { await fs.access(parent, fs.constants.W_OK | fs.constants.X_OK); break; }
      catch (error) {
        const next = target.api.dirname(parent);
        if (error.code !== 'ENOENT' || next === parent) throw error;
        parent = next;
      }
    }
  } catch (cause) {
    throw Object.assign(new Error('Cannot restore host file ' + key + ': ' + cause.message, { cause }), { status: 422 });
  }
}

export async function restoreBackupFile(target, source, { size, mode, mtimeMs, modified }, files) {
  const { api, local, filename } = target;
  const directory = api.dirname(filename);
  if (local) {
    const temporary = api.join(directory, '.restore-' + randomUUID());
    let failed = false, primary;
    try {
      await fs.copyFile(source, temporary, fs.constants.COPYFILE_EXCL);
      if (mtimeMs !== undefined) await fs.utimes(temporary, new Date(), String(mtimeMs / 1000));
      if (mode !== undefined && process.platform !== 'win32') await fs.chmod(temporary, mode);
      await renameWithWindowsRetry(temporary, filename);
    } catch (error) { failed = true; primary = error; throw error; }
    finally {
      try { await fs.rm(temporary, { force: true }); }
      catch (cleanupError) {
        if (failed) throw new AggregateError([primary, cleanupError], primary?.message ?? 'Backup restore and temporary cleanup failed.', { cause: primary });
        throw cleanupError;
      }
    }
  } else {
    const input = createReadStream(source);
    try { await files.writeFile(filename, input, { size: BigInt(size), atomic: true, modified }); }
    finally { input.destroy(); }
  }
}
