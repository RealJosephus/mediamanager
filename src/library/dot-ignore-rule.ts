import path from 'node:path';
import { availableParallelism } from 'node:os';
import { NativeLruCache } from '../core/native-lru.js';
import { decodeNativeText } from '../core/native-text.js';
import { IgnoreRuleLimitError } from '../core/native-ignore-backreferences.js';
import { clrTrim } from '../metadata/whitespace.js';
import { NativeIgnoreRules } from './ignore-rules.js';
import { nativePathKey, nativePathWithin } from './native-path.js';
import { failureProperty } from '../core/operation-failure.js';
import type { StorageReadHandle, StorageReadOptions, StorageStat } from '../storage/contracts.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { VirtualFileSystem } from '../storage/vfs.js';

export interface IgnoreFileInfo {
  mapped: boolean;
  entry: StorageStat | null;
  accessPath?: string | null;
  stateIdentity?: string;
}

export interface IgnoreFileAccess {
  info(identity: string, signal?: AbortSignal): IgnoreFileInfo | PromiseLike<IgnoreFileInfo>;
  openRead(info: IgnoreFileInfo, options: StorageReadOptions): StorageReadHandle | PromiseLike<StorageReadHandle>;
}

interface DotIgnoreOptions {
  vfs?: Pick<VirtualFileSystem, 'resolve' | 'stat' | 'openRead'>;
  identityMap?: Pick<IdentityAccessMap, 'resolve'>;
  fileAccess?: IgnoreFileAccess;
  getLibraryRoots?(): readonly string[] | PromiseLike<readonly string[]>;
  processorCount?: number;
  normalizePath?: boolean;
}

interface IgnorePathCheckOptions {
  isDirectory?: boolean;
  signal?: AbortSignal;
}

type IgnoreLocation = { ignoreFile: string | null; complete: boolean };
type RulesObservation = Pick<StorageStat, 'modified' | 'size'> & (
  { rules: NativeIgnoreRules; failure?: undefined } | { rules?: undefined; failure: IgnoreRuleLimitError }
);
const pathApi = (value: string) => /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/u.test(value) ? path.win32 : path.posix;
const maxIgnoreFileBytes = 4 * 1024 * 1024;
const maxIgnoreFileSize = BigInt(maxIgnoreFileBytes);

function exceedsIgnoreLimit(size: StorageStat['size']) {
  if (size == null) return false;
  if (typeof size !== 'string') return size > maxIgnoreFileSize;
  try { return BigInt(size) > maxIgnoreFileSize; }
  catch { return false; }
}

export class DotIgnoreRule {
  #defaultFileAccess: boolean;
  #libraryRoots?: Promise<Set<string | null>>;
  #recordingRoots = new Set<string | null>();
  declare readonly vfs: DotIgnoreOptions['vfs'];
  declare readonly identityMap: DotIgnoreOptions['identityMap'];
  declare readonly getLibraryRoots: NonNullable<DotIgnoreOptions['getLibraryRoots']>;
  declare readonly processorCount: number;
  declare readonly normalizePath: boolean | undefined;
  readonly fileAccess: IgnoreFileAccess;
  directoryCache: NativeLruCache<string, IgnoreLocation>;
  rulesCache: NativeLruCache<string, RulesObservation>;

  constructor({ vfs, identityMap, fileAccess, getLibraryRoots = () => [], processorCount = availableParallelism(), normalizePath }: DotIgnoreOptions) {
    if (!fileAccess && (!vfs || !identityMap)) throw new TypeError('Ignore rules require an explicit file reader.');
    Object.assign(this, { vfs, identityMap, getLibraryRoots, processorCount, normalizePath });
    this.#defaultFileAccess = !fileAccess;
    this.fileAccess = fileAccess ?? {
      info: (identityPath, signal) => this.#mappedFileInfo(identityPath, signal),
      openRead: (info, options) => {
        if (!this.vfs || typeof info.accessPath !== 'string') throw new TypeError('An ignore file requires a mapped access path.');
        return this.vfs.openRead(info.accessPath, options);
      },
    };
    const capacity = Math.max(100, processorCount * 100);
    this.directoryCache = new NativeLruCache(capacity);
    this.rulesCache = new NativeLruCache(Math.max(32, Math.trunc(capacity / 4)));
  }

  clearDirectoryCache() {
    this.#libraryRoots = undefined;
    this.directoryCache = new NativeLruCache(this.directoryCache.capacity);
  }
  async #configuredRoots() {
    const pending = this.#libraryRoots ??= Promise.resolve(this.getLibraryRoots())
      .then(roots => new Set(roots.filter(Boolean).map(nativePathKey)));
    try { return await pending; }
    catch (error) {
      if (this.#libraryRoots === pending) this.#libraryRoots = undefined;
      throw error;
    }
  }
  setRecordingRoots(roots: readonly string[]) {
    const next = new Set(roots.map(nativePathKey));
    if (next.size === this.#recordingRoots.size && [...next].every(root => this.#recordingRoots.has(root))) return;
    this.#recordingRoots = next;
    this.clearDirectoryCache();
  }
  clone() {
    const rule = new DotIgnoreRule({ ...this,
      fileAccess: this.#defaultFileAccess ? undefined : this.fileAccess });
    rule.directoryCache = this.directoryCache.clone();
    rule.#libraryRoots = this.#libraryRoots;
    rule.rulesCache = this.rulesCache.clone();
    rule.#recordingRoots = this.#recordingRoots;
    return rule;
  }

  async #mappedFileInfo(identityPath: string, signal?: AbortSignal): Promise<IgnoreFileInfo> {
    if (!this.vfs || !this.identityMap) throw new TypeError('Ignore rules require an explicit file reader.');
    const api = pathApi(identityPath);
    let accessPath;
    try {
      accessPath = this.identityMap.resolve({ identityPath, style: api === path.win32 ? 'windows' : 'posix' });
      this.vfs.resolve(accessPath);
    } catch (error) {
      if (failureProperty(error, 'code') !== 'not-found') throw error;
      return { mapped: false, entry: null, accessPath: null };
    }
    try { return { mapped: true, entry: await this.vfs.stat(accessPath, { signal }), accessPath }; }
    catch (error) {
      if (failureProperty(error, 'code') !== 'not-found') throw error;
      return { mapped: true, entry: null, accessPath };
    }
  }

  async #findIgnoreFile(directory: string, signal?: AbortSignal) {
    const cache = this.directoryCache;
    const cached = cache.get(directory);
    if (cached) return cached;
    const api = pathApi(directory), checked = [directory];
    const roots = await this.#configuredRoots();
    let stopDirectory;
    for (let current = directory; roots.size; current = api.dirname(current)) {
      if (roots.has(nativePathKey(current))) stopDirectory = current;
      if (api.dirname(current) === current) break;
    }
    let complete = true, recordingRoot;
    const finish = (ignoreFile: string | null, known = complete, cacheRoot?: string) => {
      const entry = { ignoreFile, complete: known };
      // Unknown mappings do not establish a cached native absence.
      if (known) for (const current of checked) {
        if (!cacheRoot || nativePathWithin(current, cacheRoot)) cache.set(current, entry);
      }
      return entry;
    };
    for (let current = directory;; current = api.dirname(current)) {
      if (current !== directory) {
        const parentCached = cache.get(current);
        if (parentCached) return finish(parentCached.ignoreFile, complete && parentCached.complete);
      }
      const ignoreFile = api.join(current, '.ignore');
      const info = await this.fileAccess.info(ignoreFile, signal);
      // A registered recording library can be bounded by application storage.
      // Keep reading mapped ancestors when an administrator supplied them.
      if (recordingRoot && !info.mapped) return finish(null, complete, recordingRoot);
      complete &&= info.mapped;
      if (info.mapped && this.#recordingRoots.has(nativePathKey(current))) recordingRoot ??= current;
      if (info.entry?.kind === 'file') return finish(ignoreFile);
      if (current !== directory) checked.push(current);
      if (current === stopDirectory || api.dirname(current) === current) return finish(null);
    }
  }

  async #getParsedRules(ignoreFile: string, signal?: AbortSignal) {
    const info = await this.fileAccess.info(ignoreFile, signal);
    if (!info.mapped || info.entry?.kind !== 'file') {
      this.rulesCache.delete(ignoreFile);
      return { rules: null, complete: info.mapped };
    }
    const { entry } = info;
    const cached = this.rulesCache.get(ignoreFile);
    if (cached && entry.modified != null && entry.size != null
      && cached.modified === entry.modified && cached.size === entry.size) {
      if (cached.failure) throw cached.failure;
      return { rules: cached.rules, complete: true };
    }
    if (cached) this.rulesCache.delete(ignoreFile);
    const observation = { modified: entry.modified, size: entry.size };
    try {
      const rules = await this.#readRules(ignoreFile, info, entry, signal);
      this.rulesCache.set(ignoreFile, { ...observation, rules });
      return { rules, complete: true };
    } catch (error) {
      if (error instanceof IgnoreRuleLimitError) this.rulesCache.set(ignoreFile, { ...observation, failure: error });
      throw error;
    }
  }

  async #readRules(ignoreFile: string, info: IgnoreFileInfo, entry: StorageStat, signal?: AbortSignal) {
    if (entry.size !== 0n) {
      const sizeError = () => new IgnoreRuleLimitError(`Ignore file ${ignoreFile} exceeds maximum size of ${maxIgnoreFileBytes} bytes.`);
      if (exceedsIgnoreLimit(entry.size)) {
        throw sizeError();
      }
      const handle = await this.fileAccess.openRead(info, { signal }), parts = [];
      let total = 0;
      try {
        for await (const bytes of handle.stream) {
          const chunk = Buffer.from(bytes);
          total += chunk.length;
          if (total > maxIgnoreFileBytes) throw sizeError();
          parts.push(chunk);
        }
      }
      finally { await handle.close(); }
      const text = decodeNativeText(Buffer.concat(parts));
      return new NativeIgnoreRules(clrTrim(text) ? text.split('\n').map(clrTrim).filter(Boolean) : []);
    }
    return new NativeIgnoreRules([]);
  }

  async check(identityPath: string, { isDirectory = false, signal }: IgnorePathCheckOptions = {}) {
    const api = pathApi(identityPath);
    const directory = isDirectory ? identityPath : api.dirname(identityPath);
    const found = await this.#findIgnoreFile(directory, signal);
    if (!found.ignoreFile) return { ignored: false, complete: found.complete };
    const parsed = await this.#getParsedRules(found.ignoreFile, signal);
    if (!parsed.rules) {
      // Invalidate this lookup only, retaining the native intermediate entries.
      this.directoryCache.delete(directory);
      return { ignored: false, complete: found.complete && parsed.complete };
    }
    const normalizePath = this.normalizePath ?? (api === path.win32);
    return { ignored: parsed.rules.isIgnored(identityPath, { isDirectory, normalizePath, signal }),
      complete: found.complete && parsed.complete };
  }

  async shouldIgnore(identityPath: string, options?: IgnorePathCheckOptions) {
    const result = await this.check(identityPath, options);
    if (!result.complete) throw Object.assign(new Error('The ignore search includes an unmapped ancestor path.'), {
      status: 501, code: 'ignore-search-unmapped'
    });
    return result.ignored;
  }
}
