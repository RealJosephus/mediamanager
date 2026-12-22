// Identity-preserving asset access. Both instance metadata and media sidecars use storage plugins.
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { StorageFileSystem } from '../storage/files.js';
import { StorageError } from '../storage/errors.js';
import { isWithin, normalizePath } from '../storage/paths.js';
import { conditionalReadVersion } from '../storage/read-version.js';
import { fileURLToPath } from 'node:url';
import { failureProperty, operationFailure, withCleanup } from '../core/operation-failure.js';
import { dateTicks } from '../library/records.js';
import { nativePathWithin, sameNativePath } from '../library/native-path.js';
import { normalizeProbeFileDate } from '../storage/probe-lifecycle.js';
import type { StorageFileStat } from '../storage/files.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { ResolvedStorageMount } from '../storage/vfs.js';
import type { StorageDeleteOptions, StorageDirectoryEntry, StorageDirectoryPage, StorageListOptions, StorageReadHandle,
  StorageReadOptions, StorageRequest, StorageStat, StorageTimestamp, StorageWriteOptions } from '../storage/contracts.js';

export const maxBufferedImageBytes = 128 * 1024 * 1024;
const metadataHeaderBytes = 1024 * 1024;

export type ImageAssetFileSystem = Pick<StorageFileSystem, 'stat' | 'lstat' | 'realpath'
  | 'openRead' | 'writeFile' | 'unlink' | 'rmdir' | 'rm'> & Partial<Pick<StorageFileSystem, 'accessPath' | 'vfs'>> & {
    mkdir(path: string, options: { recursive: true }): Promise<unknown>;
    readdir(path: string): Promise<string[]>;
  };
type ImageAssetVfs = StorageFileSystem['vfs'];
export type ImageAssetLocation = { identity: string } & (
  | { localPath: string; accessPath?: undefined }
  | { localPath?: undefined; accessPath: string }
);
export interface ImageAssetStat extends StorageStat { Path: string }
type ImageAssetDirectoryEntry = StorageDirectoryEntry & { Path: string };
export type ImageAssetSnapshot = StorageDirectoryPage | { deletionSafe: false; entries: readonly ImageAssetDirectoryEntry[] };
export interface ImageAssetReadOptions extends StorageReadOptions { maxBytes?: number; prefix?: boolean }
interface ImageAssetLocationOptions { literalIdentity?: boolean }
interface ImageAssetItem {
  Path?: string | null;
  Type?: string | null;
  IsFolder?: boolean;
  VideoType?: string | number | null;
  IsPlaceHolder?: boolean;
}
export interface MetadataImageAssetOptions {
  fileSystem?: ImageAssetFileSystem;
  vfs?: ImageAssetVfs;
  identityMap?: Pick<IdentityAccessMap, 'resolve'>;
  metadataPath?: string | null;
  stateRoots?: readonly string[];
}
type AssetRoots = readonly (string | null | undefined)[];
export type ImageStatOptions = StorageRequest & ImageAssetLocationOptions;
type ImageSwapOptions = ImageAssetReadOptions & StorageWriteOptions;
interface ScopedAssets { identity: string; access: string; api: typeof path.posix }
interface ItemImageSource { identity: string; accessPath?: string }
interface SwapAsset {
  identity: string;
  vfs?: ImageAssetVfs;
  accessPath?: string;
  resolved?: ResolvedStorageMount;
  modified?: StorageTimestamp;
}
const directoryImageTypes: ReadonlySet<unknown> = new Set(['Person', 'Genre', 'MusicGenre', 'Studio', 'Year', 'MusicArtist']);
const discImageTypes: ReadonlySet<unknown> = new Set(['Dvd', 'BluRay']);

export function sameImageModification(previous: StorageTimestamp | null | undefined, observed: StorageTimestamp | null | undefined) {
  if (!previous || !observed) return false;
  try {
    const ticks = dateTicks(normalizeProbeFileDate(observed));
    return ticks > 0n && ticks === dateTicks(normalizeProbeFileDate(previous));
  } catch { return false; }
}

// Large originals can still supply dimensions and leading photo tags. Only
// complete inputs are passed on to pixel decoders and BlurHash.
export async function readImageMetadataBytes(assets: Pick<MetadataImageAssets, 'read'>, identity: string, options?: ImageAssetReadOptions) {
  try { return { bytes: await assets.read(identity, options), complete: true }; }
  catch (error) {
    if (failureProperty(error, 'code') !== 'image-input-limit' || error instanceof AggregateError) throw error;
    return { bytes: await assets.read(identity, { ...options, maxBytes: metadataHeaderBytes, prefix: true }), complete: false };
  }
}

export const imagePathApi = (value: string | null | undefined) => /^[A-Za-z]:[\\/]|^\\\\|^\/\//.test(value ?? '') ? path.win32 : path.posix;
export function imageIdentityPath(value: string) {
  if (!/^file:/i.test(value)) return value;
  const url = new URL(value);
  if (/^\/[A-Za-z]:\//.test(url.pathname)) return decodeURIComponent(url.pathname.slice(1)).replaceAll('/', '\\');
  return fileURLToPath(url);
}
export function isPhotoOriginal(item: ImageAssetItem, image: string | null | undefined) {
  return item.Type === 'Photo' && !!item.Path && !!image && sameNativePath(imageIdentityPath(item.Path), imageIdentityPath(image));
}
const contained = (root: string, value: string) => { const relative = path.relative(root, value); return relative === '' || !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative); };
const errorCode = (error: unknown) => {
  const code = failureProperty(error, 'code');
  if (code === 'ENOENT') Object.assign(Object(error), { code: 'not-found' });
  else if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') Object.assign(Object(error), { code: 'permission-denied' });
  return error;
};
const modifiedDate = (value: StorageFileStat) => {
  const nanoseconds = failureProperty(value, 'mtimeNs');
  if (typeof nanoseconds !== 'bigint') throw new TypeError('Image file time requires nanosecond precision.');
  const fraction = (nanoseconds % 1000000000n + 1000000000n) % 1000000000n;
  const seconds = (nanoseconds - fraction) / 1000000000n;
  return new Date(Number(seconds * 1000n)).toISOString().replace('.000Z', `.${String(fraction / 100n).padStart(7, '0')}Z`);
};

async function moveCompleted(vfs: ImageAssetVfs, source: string, target: string) {
  try { await vfs.stat(source); return false; }
  catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; }
  try { return (await vfs.stat(target)).kind === 'file'; }
  catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; return false; }
}

async function swapStoragePaths<Result>(vfs: ImageAssetVfs, left: string, right: string, signal: AbortSignal | undefined, readResult: () => Result) {
  // Sibling renames also work on backends that cannot move files between
  // directories. The last rename consumes the staged file.
  const staged = path.posix.join(path.posix.dirname(left), '.image-swap-' + randomUUID());
  signal?.throwIfAborted();
  const move = (source: string, target: string) => vfs.rename(source, target, { overwrite: false });
  const undo: [string, string][] = [], errors: unknown[] = [];
  const completed = async (source: string, target: string) => {
    try { return await moveCompleted(vfs, source, target); }
    catch (error) { errors.push(error); return false; }
  };
  try {
    for (const [source, target] of [[left, staged], [right, left], [staged, right]]) {
      try { await move(source, target); }
      catch (error) {
        errors.push(error);
        // A lost response can follow a completed rename. Include that move
        // in recovery when the backend confirms where the file ended up.
        if (await completed(source, target)) undo.push([target, source]);
        throw error;
      }
      undo.push([target, source]);
    }
    return await readResult();
  } catch (error) { if (!errors.length) errors.push(error); }
  while (undo.length) {
    const [source, target] = undo[undo.length - 1];
    undo.pop();
    try { await move(source, target); }
    catch (error) {
      errors.push(error);
      if (!await completed(source, target)) break;
    }
  }
  // If undo failed, the sibling can still hold the only copy of an image.
  throw operationFailure(errors, 'Image swap or recovery failed.');
}

export class MetadataImageAssets {
  #options: MetadataImageAssetOptions;
  declare fileSystem?: ImageAssetFileSystem;
  declare vfs?: ImageAssetVfs;
  declare identityMap?: Pick<IdentityAccessMap, 'resolve'>;
  declare scope?: ScopedAssets;
  declare source?: ItemImageSource;

  constructor(options: MetadataImageAssetOptions) {
    const { fileSystem, vfs, identityMap } = options;
    this.#options = options;
    Object.assign(this, { fileSystem: fileSystem ?? (vfs && identityMap ? new StorageFileSystem({vfs,identityMap}) : undefined), vfs, identityMap });
  }
  get metadataPath() { const value = this.#options.metadataPath; return value && path.resolve(value); }
  get stateRoots() { return (this.#options.stateRoots ?? []).map(value => path.resolve(value)); }
  #roots() { return [this.metadataPath, ...this.stateRoots]; }
  #localFiles() {
    if (!this.fileSystem) throw new TypeError('The image asset file system is unavailable.');
    return this.fileSystem;
  }
  #virtualFiles() {
    if (!this.vfs) throw new TypeError('The image asset VFS is unavailable.');
    return this.vfs;
  }
  withMetadataPath(metadataPath: string | null | undefined) {
    // A save can select a new instance root while retaining the already loaded
    // item's media mapping and outstanding access to its previous state files.
    const scoped = new MetadataImageAssets({ fileSystem: this.fileSystem, vfs: this.vfs,
      identityMap: this.identityMap, metadataPath,
      stateRoots: [this.metadataPath, ...this.stateRoots].filter((value): value is string => Boolean(value)) });
    scoped.scope = this.scope;
    scoped.source = this.source;
    return scoped;
  }
  forItem(item: ImageAssetItem, accessPath?: string | null) {
    const scoped = new MetadataImageAssets(this), api = imagePathApi(item.Path);
    scoped.#options = this.#options;
    if (item.Type === 'Photo' && item.Path) scoped.source = { identity: imageIdentityPath(item.Path), accessPath: accessPath || undefined };
    if (!item.Path || !accessPath) return scoped;
    const directory = item.IsFolder || directoryImageTypes.has(item.Type) || discImageTypes.has(item.VideoType) && !item.IsPlaceHolder;
    scoped.scope = { identity: directory ? item.Path : api.dirname(item.Path), access: directory ? accessPath : path.posix.dirname(accessPath), api };
    return scoped;
  }
  // The embedded photo provider also registers the media file as its Primary
  // image. Only the library's media deletion path can remove that original.
  #requireArtwork(location: ImageAssetLocation, recursive = false) {
    const source = this.source;
    if (!source) return;
    const matches = recursive ? nativePathWithin : sameNativePath;
    const access = location.localPath === undefined ? location.accessPath :
      this.vfs && this.fileSystem?.vfs === this.vfs && this.fileSystem.accessPath?.(location.localPath);
    if (matches(source.identity, location.identity) || source.accessPath && access && matches(source.accessPath, access)) {
      throw new StorageError('permission-denied', 'An original photo cannot be modified as artwork.');
    }
  }
  async resolve(identity: string, options?: ImageAssetLocationOptions): Promise<ImageAssetLocation> {
    return this.#resolve(identity, options, this.#roots());
  }
  async #resolve(identity: string, options: ImageAssetLocationOptions | undefined, roots: AssetRoots) {
    try { return await this.#location(identity, options, roots); } catch (error) { throw errorCode(error); }
  }
  async #location(identity: string, { literalIdentity = false }: ImageAssetLocationOptions = {}, roots: AssetRoots): Promise<ImageAssetLocation> {
    // NFO file URIs are Windows DirectoryService lookup literals. They must
    // neither decode into a different identity nor enter the VFS identity map.
    if (literalIdentity) throw Object.assign(new Error('A literal image identity has no VFS mapping.'), { code: 'unmapped-path', path: identity });
    identity = imageIdentityPath(identity);
    if (this.source?.identity === identity && this.source.accessPath) return { identity, accessPath: this.source.accessPath };
    const target = path.isAbsolute(identity) && (process.platform !== 'win32' || path.parse(identity).root.length > 1)
      ? path.resolve(identity) : null;
    const stateRoot = target && roots.find(root => root && contained(root, target));
    try { if (!stateRoot && this.identityMap) return { accessPath: this.identityMap.resolve({ identityPath: identity, style: imagePathApi(identity) === path.win32 ? 'windows' : 'posix' }), identity }; }
    catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; }
    if (!stateRoot && this.scope && imagePathApi(identity) === this.scope.api
      && this.scope.api.isAbsolute(identity) === this.scope.api.isAbsolute(this.scope.identity)) {
      const relative = this.scope.api.relative(this.scope.identity, identity);
      if (relative === '' || relative !== '..' && !relative.startsWith(`..${this.scope.api.sep}`) && !this.scope.api.isAbsolute(relative)) {
        const segments = relative === '' ? [] : this.scope.api === path.win32 ? relative.split(/[\\/]/u) : relative.split('/');
        if (segments.some(segment => !segment || segment === '.' || segment === '..' || /[/\\\0]/u.test(segment))) {
          throw new StorageError('invalid-path', 'Scoped image path cannot be represented within the item VFS scope.');
        }
        const scopeRoot = normalizePath(this.scope.access);
        const accessPath = segments.length ? normalizePath(`${scopeRoot}/${segments.join('/')}`) : scopeRoot;
        if (!isWithin(accessPath, scopeRoot)) {
          throw new StorageError('permission-denied', 'Scoped image path escapes its item VFS scope.');
        }
        return { identity, accessPath };
      }
    }
    if (!stateRoot || target === null) throw Object.assign(new Error('Image asset has no VFS mapping or instance metadata location.'), { code: 'unmapped-path', path: identity });
    // Existing links must not turn the state-root permission into arbitrary host-file access.
    let ancestor = target;
    while (true) {
      try {
        const actual = await this.#localFiles().realpath(ancestor);
        if (!contained(stateRoot, actual)) {
          // A configured root can sit below a system directory alias. Its
          // physical boundary still applies to every descendant.
          const rootInfo = await this.#localFiles().lstat(stateRoot);
          if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || !contained(await this.#localFiles().realpath(stateRoot), actual)) {
            throw Object.assign(new Error('Metadata image path escapes its state root.'), { code: 'permission-denied' });
          }
        }
        break;
      }
      catch (error) {
        if (failureProperty(error, 'code') !== 'ENOENT') throw error;
        // A dangling link exists even though realpath cannot resolve it. Do
        // not let a later mkdir or write follow it beyond the state root.
        try {
          await this.#localFiles().lstat(ancestor);
          throw Object.assign(new Error('Metadata image path traverses an unresolved link or reparse point.'), { code: 'permission-denied' });
        } catch (linkError) { if (failureProperty(linkError, 'code') !== 'ENOENT') throw linkError; }
        const parent = path.dirname(ancestor);
        if (parent === ancestor || !contained(stateRoot, parent)) break;
        ancestor = parent;
      }
    }
    return { localPath: target, identity };
  }
  async stat(identity: string, options: ImageStatOptions = {}) {
    return this.#stat(identity, options, this.#roots());
  }
  async #stat(identity: string, options: ImageStatOptions, roots: AssetRoots): Promise<ImageAssetStat> {
    try { const location = await this.#resolve(identity, options, roots); options.signal?.throwIfAborted();
      if (location.accessPath !== undefined) {
        const vfs = this.#virtualFiles();
        const value = await vfs.stat(location.accessPath, options);
        return { ...value, Path: location.identity,
          versionReliability: conditionalReadVersion(vfs, location.accessPath, value) ? 'strong' : 'unavailable' };
      }
      const value = await this.#localFiles().stat(location.localPath, { bigint: true });
      const inode = failureProperty(value, 'ino'), ctime = failureProperty(value, 'ctimeNs');
      const hostVersion = inode != null && ctime != null
        ? [failureProperty(value, 'dev'), inode, value.size, failureProperty(value, 'mtimeNs'), ctime].join(':') : null;
      const reportedVersion = failureProperty(value, 'version'), reliability = failureProperty(value, 'versionReliability');
      return { Path: location.identity, name: path.basename(location.localPath), kind: value.isDirectory() ? 'directory' : 'file',
        size: value.size, modified: modifiedDate(value),
        version: hostVersion ?? (typeof reportedVersion === 'string' || reportedVersion === null ? reportedVersion : undefined),
        versionReliability: hostVersion ? 'strong' : reliability === 'strong' || reliability === 'unavailable' || reliability === 'weak' ? reliability : undefined };
    } catch (error) { throw errorCode(error); }
  }
  async createDirectory(identity: string) {
    const roots = this.#roots(), location = await this.#resolve(identity, undefined, roots);
    if (!location.localPath) throw Object.assign(new Error('A by-name metadata directory requires instance state.'), { code: 'unmapped-path' });
    await this.#localFiles().mkdir(location.localPath, { recursive: true });
    // Resolve again after creation so an intervening link cannot grant a
    // directory outside the configured metadata root.
    await this.#resolve(identity, undefined, roots);
    return this.#localFiles().stat(location.localPath, { bigint: true });
  }
  async read(identity: string, { maxBytes = maxBufferedImageBytes, prefix = false, ...options }: ImageAssetReadOptions = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > maxBufferedImageBytes) {
      throw new RangeError('Invalid buffered image byte limit.');
    }
    const handle = await this.openRead(identity, options);
    return withCleanup(async () => {
      options.signal?.throwIfAborted();
      const announced = handle.contentLength ?? handle.size ?? handle.totalSize;
      const tooLarge = () => Object.assign(new RangeError('Image input exceeds the buffered byte limit.'), { code: 'image-input-limit' });
      const length = typeof announced === 'string' ? Number(announced) : announced;
      if (!prefix && length != null && length > maxBytes) throw tooLarge();
      const expected = Math.min(maxBytes, Number(announced ?? 0));
      let bytes = Buffer.alloc(0), used = 0;
      for await (const chunk of handle.stream) {
        options.signal?.throwIfAborted();
        if (!prefix && chunk.byteLength > maxBytes - used) throw tooLarge();
        const length = Math.min(chunk.byteLength, maxBytes - used);
        const end = used + length;
        if (end > bytes.length) {
          const capacity = Math.min(maxBytes, Math.max(expected, end, bytes.length * 2));
          const grown = Buffer.allocUnsafe(capacity);
          bytes.copy(grown, 0, 0, used);
          bytes = grown;
        }
        bytes.set(chunk.subarray(0, length), used);
        used = end;
        if (prefix && used === maxBytes) break;
      }
      options.signal?.throwIfAborted();
      return bytes.subarray(0, used);
    }, [() => handle.close()], 'Image asset read failed.');
  }
  async openRead(identity: string, options: StorageReadOptions = {}): Promise<StorageReadHandle> {
    try {
      const location = await this.resolve(identity); options.signal?.throwIfAborted();
      if (location.accessPath !== undefined) return this.#virtualFiles().openRead(location.accessPath, options);
      try { return await this.#localFiles().openRead(location.localPath, options); }
      catch (error) {
        if (failureProperty(error, 'code') === 'is-directory') throw Object.assign(new Error('Image asset is not a file.'), { code: 'not-found' });
        throw error;
      }
    } catch (error) { throw errorCode(error); }
  }
  async write(identity: string, bytes: Uint8Array, options: StorageWriteOptions = {}) {
    try { const roots = this.#roots(), location = await this.#resolve(identity, undefined, roots); options.signal?.throwIfAborted();
      this.#requireArtwork(location);
      if (location.localPath !== undefined) {
        await this.#localFiles().mkdir(path.dirname(location.localPath), { recursive: true });
        await this.#resolve(identity, undefined, roots);
        await this.#localFiles().writeFile(location.localPath, bytes, { signal: options.signal, modified: options.modified, atomic: options.atomic,
          ...(options.overwrite === false ? { flag: 'wx' } : {}) });
      }
      else {
        const parent = path.posix.dirname(location.accessPath);
        const createParent = async (directory: string) => {
          try {
            const info = await this.#virtualFiles().stat(directory, options);
            if (info.kind !== 'directory') throw Object.assign(new Error('Image parent is not a directory.'), { code: 'not-directory' });
          } catch (error) {
            if (failureProperty(error, 'code') !== 'not-found' || path.posix.dirname(directory) === directory) throw error;
            await createParent(path.posix.dirname(directory));
            try { await this.#virtualFiles().mkdir(directory, options); }
            catch (failure) {
              if (failureProperty(failure, 'code') !== 'already-exists') throw failure;
              if ((await this.#virtualFiles().stat(directory, options)).kind !== 'directory') throw failure;
            }
          }
        };
        await createParent(parent);
        await this.#virtualFiles().write(location.accessPath, bytes, { ...options, overwrite: options.overwrite ?? true, size: BigInt(bytes.length) });
      }
      return this.#stat(identity, options, roots);
    } catch (error) { throw errorCode(error); }
  }
  async swap(first: string, second: string, options: ImageSwapOptions = {}) {
    if (first === second) throw new Error('The image paths must be different.');
    const entries: SwapAsset[] = [];
    for (const identity of [first, second]) {
      const location = await this.resolve(identity);
      this.#requireArtwork(location);
      const vfs = location.accessPath !== undefined ? this.vfs : this.#localFiles().vfs;
      const accessPath = location.accessPath ?? (vfs && location.localPath !== undefined ? this.#localFiles().accessPath?.(location.localPath) : undefined);
      if (vfs && accessPath === undefined) throw new TypeError('The image asset access path is unavailable.');
      const resolved = vfs && accessPath !== undefined ? vfs.resolveFileHandle(accessPath, 'w') : undefined;
      const entry = await this.stat(identity, options);
      if (entry.kind !== 'file') throw Object.assign(new Error('Only files can be swapped as image assets.'), { code: 'not-found' });
      entries.push({ identity, vfs, accessPath, resolved, modified: entry.modified ?? undefined });
    }
    const [a, b] = entries;
    if (a.vfs && a.vfs === b.vfs && a.resolved && b.resolved && a.accessPath !== undefined && b.accessPath !== undefined && a.resolved.mount === b.resolved.mount) {
      if (a.resolved.path === b.resolved.path) throw new Error('The image paths must be different.');
      if (a.resolved.capabilities.rename) {
        try {
          return await swapStoragePaths(a.vfs, a.accessPath, b.accessPath, options.signal,
            () => Promise.all(entries.map(entry => this.stat(entry.identity, options))));
        } catch (error) {
          if (error instanceof AggregateError || failureProperty(error, 'code') !== 'not-supported'
            || path.posix.dirname(a.resolved.path) === path.posix.dirname(b.resolved.path)) throw error;
          // A backend may only allow sibling renames. Recovery restored both
          // paths before trying the overwrite path for different directories.
        }
      }
    }
    const originalBytes = await Promise.all(entries.map(entry => this.read(entry.identity, options)));
    const attempted: number[] = [], swapped: ImageAssetStat[] = [];
    try {
      for (const [index, entry] of entries.entries()) {
        options.signal?.throwIfAborted();
        attempted.push(index);
        const other = 1 - index;
        swapped.push(await this.write(entry.identity, originalBytes[other], { ...options, modified: entries[other].modified }));
      }
      return swapped;
    } catch (error) {
      const errors = [error];
      // A write can publish its bytes before it rejects. Restore each attempted file even after cancellation.
      for (const index of attempted.reverse()) {
        const { identity, modified } = entries[index];
        try { await this.write(identity, originalBytes[index], { modified }); }
        catch (failure) { errors.push(failure); }
      }
      throw operationFailure(errors, 'Image swap or recovery failed.');
    }
  }
  async delete(identity: string, options: StorageDeleteOptions = {}) {
    try { const location = await this.resolve(identity); options.signal?.throwIfAborted();
      this.#requireArtwork(location, !!options.recursive);
      if (location.localPath !== undefined) await this.#localFiles().unlink(location.localPath);
      else await this.#virtualFiles().delete(location.accessPath, options);
    } catch (error) { throw errorCode(error); }
  }
  async deleteEmptyDirectory(identity: string, options: StorageDeleteOptions = {}) {
    try {
      const location = await this.resolve(identity); options.signal?.throwIfAborted();
      if (location.localPath !== undefined) {
        if (!(await this.#localFiles().stat(location.localPath)).isDirectory()) return false;
        if ((await this.#localFiles().readdir(location.localPath)).length) return false;
        await this.#localFiles().rmdir(location.localPath); return true;
      }
      const directory = await this.#virtualFiles().stat(location.accessPath, options);
      if (directory.kind !== 'directory') return false;
      if ((await this.#virtualFiles().list(location.accessPath, options)).entries.length) return false;
      await this.#virtualFiles().delete(location.accessPath, options); return true;
    } catch (error) { throw errorCode(error); }
  }
  async deleteDirectory(identity: string, options: StorageDeleteOptions = {}) {
    try {
      const roots = this.#roots(), location = await this.#resolve(identity, undefined, roots); options.signal?.throwIfAborted();
      this.#requireArtwork(location, true);
      if (location.localPath === undefined) {
        const resolved = this.#virtualFiles().resolve(location.accessPath);
        if (resolved.path === resolved.mount.root) {
          throw new StorageError('permission-denied', 'A media mount root cannot be deleted as an extracted directory.');
        }
        return await this.#virtualFiles().delete(location.accessPath, { ...options, recursive: true });
      }
      const target = path.resolve(location.localPath);
      if (roots.some(root => root && path.relative(root, target) === '')) throw Object.assign(new Error('An instance state root cannot be removed as an extracted directory.'), { code: 'permission-denied' });
      if (!(await this.#localFiles().stat(target)).isDirectory()) throw Object.assign(new Error('Extracted data path is not a directory.'), { code: 'ENOTDIR', path: target });
      await this.#localFiles().rm(target, { ...options, recursive:true });
    } catch (error) { throw errorCode(error); }
  }
  async directorySnapshot(identity: string, options: StorageListOptions = {}): Promise<ImageAssetSnapshot> {
    const location = await this.resolve(identity);
    if (location.accessPath !== undefined) return this.#virtualFiles().list(location.accessPath, options);
    const files = this.#localFiles();
    if (files.vfs && files.accessPath) {
      return files.vfs.list(files.accessPath(location.localPath), options);
    }
    return { deletionSafe: false, entries: await this.list(identity, options) };
  }
  async list(identity: string, options: StorageListOptions = {}): Promise<ImageAssetDirectoryEntry[]> {
    try { const roots = this.#roots(), location = await this.#resolve(identity, undefined, roots); options.signal?.throwIfAborted();
      const entries = location.localPath !== undefined ? await Promise.all((await this.#localFiles().readdir(location.localPath)).map(async name => {
        try { return await this.#stat(path.join(identity, name), options, roots); }
        catch (error) { if (failureProperty(error, 'code') === 'not-found') return null; throw error; }
      }))
        : (await this.#virtualFiles().list(location.accessPath, options)).entries;
      return entries.filter(entry => entry != null).map(entry => {
        const { name } = entry;
        if (name === undefined) throw new TypeError('An image directory entry requires a name.');
        return { ...entry, name, Path: imagePathApi(identity).join(identity, name) };
      });
    } catch (error) { throw errorCode(error); }
  }
}
