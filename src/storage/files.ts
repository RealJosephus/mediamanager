import path from 'node:path';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { StorageError, requireCapability } from './errors.js';
import { ownStorageAdapter } from './ownership.js';
import { conditionalReadVersion } from './read-version.js';
import { readProperty } from './property.js';
import { VirtualFileSystem } from './vfs.js';
import type { ResolvedStorageMount, StorageMountDefinition } from './vfs.js';
import type {
  StorageAdapter, StorageDeleteOptions, StorageLease, StorageListOptions, StorageMkdirOptions, StorageReadHandle,
  StorageReadOptions, StorageRequest, StorageTimestamp, StorageWriteData, StorageWriteOptions
} from './contracts.js';
import type { IdentityAccessMap } from './identity-mapping.js';
import type { ExactInteger } from './range.js';
import { isWithin } from './paths.js';
import { identityPathStyle } from './uri.js';
import { operationFailure as collectedFailure, withCleanup as finishOperations } from '../core/operation-failure.js';

const nativeCodes: Readonly<Record<string, string | undefined>> = { 'not-found': 'ENOENT', 'not-directory': 'ENOTDIR', 'is-directory': 'EISDIR',
  'already-exists': 'EEXIST', 'permission-denied': 'EACCES', 'not-empty': 'ENOTEMPTY', 'not-supported': 'ENOTSUP' };

type NativeStorageFile = Awaited<ReturnType<NonNullable<StorageAdapter['openFile']>>>;
type NativeStorageStat = Awaited<ReturnType<NonNullable<StorageAdapter['fileStat']>>>;
export type NativeFileFlags = 'r' | 'r+' | 'rs' | 'rs+' | 'w+' | 'wx+' | 'a' | 'ax' | 'a+' | 'ax+' | 'as' | 'as+';
type StorageFileOptions = StorageRequest & { metadataHidden?: boolean };
type FileReadOptions = StorageReadOptions & { encoding?: BufferEncoding | null; maxBytes?: number };
export type FileWriteOptions = StorageWriteOptions & { encoding?: BufferEncoding | null; flag?: string };
type StorageFileSystemVfs = Pick<VirtualFileSystem, keyof VirtualFileSystem>;
type PinnedAdapter = ReturnType<typeof ownStorageAdapter<StorageAdapter>>;

interface SpoolFile {
  write<Bytes extends NodeJS.ArrayBufferView>(buffer: Bytes, offset?: number | null, length?: number | null,
    position?: number | null): Promise<{ bytesWritten: number; buffer: Bytes }>;
  writeFile: NativeStorageFile['writeFile'];
  writeSync(bytes: Uint8Array): number;
  abort(): Promise<void>;
  close(): Promise<void>;
}

export interface RetainDirectoriesOptions {
  requiredCapabilities?: readonly string[];
  preserveMountRoots?: boolean;
}

interface DirectoryLease extends StorageLease {
  fileSystem: StorageFileSystem;
  close(): Promise<void>;
}

interface StorageDirectoryName {
  name: string;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export type StorageFileStat = NativeStorageStat | {
  size: ExactInteger;
  mtimeNs: bigint;
  birthtimeNs: bigint;
  ctimeNs: bigint;
  version?: string | null;
  versionReliability: 'strong' | 'unavailable';
  mtimeMs: bigint | number;
  birthtimeMs: bigint | number;
  mtime: Date;
  birthtime: Date;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
};
export type NanosecondFileStat = Extract<StorageFileStat, { mtimeNs: bigint }>;
type FileStatOptions = StorageRequest & { bigint?: boolean };

type OpenReader = (filename: string, options: StorageReadOptions) => StorageReadHandle | PromiseLike<StorageReadHandle>;

const field = readProperty;
const nativeError = (error: unknown): unknown => {
  try {
    const code = field(error, 'code');
    const key = typeof code === 'symbol' ? code : `${code}`;
    if (typeof key !== 'string' || !Object.hasOwn(nativeCodes, key)) return error;
    const message = field(error, 'message');
    return Object.assign(new Error(message === undefined ? undefined : `${message}`, { cause: error }),
      { code: nativeCodes[key], storageCode: code },
      Object.fromEntries(['status', 'statusCode', 'errors'].filter(key => Object.hasOwn(Object(error), key)).map(key => [key, field(error, key)])));
  } catch { return error; }
};
const cleanupMessage = 'Storage file cleanup failed.';
const operationFailure = (errors: readonly unknown[]) => collectedFailure(errors, cleanupMessage);
function streamFailure(error: unknown): Error {
  if (error instanceof Error) return error;
  let message = 'Storage file reading failed.';
  try { const value = field(error, 'message'); if (value != null) message = String(value); }
  catch { /* Diagnostics cannot replace the original reader rejection. */ }
  const keys = ['code', 'status', 'statusCode'] as const;
  const result: Error & Partial<Record<typeof keys[number], unknown>> = new Error(message, { cause: error });
  for (const key of keys) {
    try { const value = field(error, key); if (value !== undefined) result[key] = value; }
    catch { /* Preserve the original value in cause without executing getters again. */ }
  }
  return result;
}

const withCleanup = <Value>(operation: () => Value, cleanups: Iterable<() => unknown>) =>
  finishOperations(operation, cleanups, cleanupMessage);
const dateNs = (value: StorageTimestamp | null | undefined): bigint | undefined => {
  if (!value) return undefined;
  const text = `${value}`;
  const milliseconds = Date.parse(text), fraction = /\.(\d+)/u.exec(text)?.[1] ?? '';
  if (!Number.isFinite(milliseconds)) return undefined;
  return BigInt(milliseconds - ((milliseconds % 1000) + 1000) % 1000) * 1000000n
    + BigInt(fraction.padEnd(9, '0').slice(0, 9));
};
const identityPathApi = (identity: string) => identityPathStyle(identity) === 'windows' ? path.win32 : path.posix;
// These callers request a full read. Prefer the actual body length; never
// turn an unknown length into zero or coerce an exact byte count to Number.
const readSize = (handle: StorageReadHandle): ExactInteger | undefined =>
  handle.contentLength ?? handle.size ?? handle.totalSize ?? undefined;
function missingWithoutCleanup(error: unknown): boolean {
  try { return field(error, 'code') === 'not-found' && !(error instanceof AggregateError) && field(error, 'errors') === undefined; }
  catch { return false; }
}

/** Identity paths belong to the database. Only this facade resolves them to a
 * storage instance; it never falls back to the host operating system. */
export class StorageFileSystem<
  IdentityMap extends Pick<IdentityAccessMap, 'resolve'> = Pick<IdentityAccessMap, 'resolve'>,
  Vfs extends StorageFileSystemVfs = StorageFileSystemVfs,
> {
  #closed = false;
  #closing: Promise<void> | undefined;
  #opening = new Set<Promise<NativeStorageFile | SpoolFile>>();
  #handles = new Set<StorageLease>();
  #openReader: OpenReader;
  #retainStream?: (stream: Readable) => void;
  #retainLease?: () => () => void;
  declare readonly vfs: Vfs;
  declare readonly identityMap: IdentityMap;
  declare spoolRoot?: string | null;

  constructor({ vfs, identityMap, openReader, retainStream, retainLease }: {
    vfs: Vfs;
    identityMap: IdentityMap;
    openReader?: OpenReader;
    retainStream?: (stream: Readable) => void;
    retainLease?: () => () => void;
  }) {
    Object.assign(this, { vfs, identityMap });
    this.#openReader = openReader ?? ((filename, options) => vfs.openRead(filename, options));
    this.#retainStream = retainStream;
    this.#retainLease = retainLease;
  }
  accessPath(identity: string): string {
    return this.identityMap.resolve({ identityPath: identity,
      style: identityPathStyle(identity) });
  }
  resolve(identity: string): ResolvedStorageMount { return this.vfs.resolve(this.accessPath(identity)); }
  retainDirectory(identity: string, options?: RetainDirectoriesOptions): DirectoryLease {
    return this.retainDirectories([identity], options);
  }
  retainDirectories(identities: readonly string[], {
    requiredCapabilities = ['create', 'delete'], preserveMountRoots = false
  }: RetainDirectoriesOptions = {}): DirectoryLease {
    if (this.#closed) throw new StorageError('closed', 'Storage files are closed.');
    const definitions = new Map<string, Omit<StorageMountDefinition, 'instanceId'>>();
    for (const identity of identities) {
      const access = this.accessPath(identity), resolved = this.vfs.resolve(access);
      for (const capability of requiredCapabilities) requireCapability(resolved, capability);
      // A host mkdir continuation must preserve the original mount boundary:
      // clipping a missing target or ancestor would invent a protected root.
      // This affects retention only; configured mounts keep their root guard.
      const definition = preserveMountRoots ? resolved.mount
        : { path: access, root: resolved.path, capabilities: resolved.mount.capabilities };
      definitions.set(definition.path, definition);
    }
    // Preserve more specific mounts, including their restrictions and missing
    // instances. A retained parent must never redirect a child to its backend.
    const roots = [...definitions.keys()];
    for (const mount of this.vfs.mountDefinitions()) if (roots.some(root => isWithin(mount.path, root))) definitions.set(mount.path, mount);
    let closing: Promise<void> | undefined;
    type RetainedAdapter = { failed: true; error: unknown } | { failed?: never; adapter: StorageAdapter };
    const adapters = new Map<string, RetainedAdapter>(), leases = new Map<StorageAdapter, PinnedAdapter>();
    const vfs = new VirtualFileSystem({ hasInstance: () => false, getInstance(id) {
      if (closing) throw new StorageError('closed', 'The owned storage directories are closed.');
      const entry = adapters.get(id);
      if (!entry) throw new StorageError('not-supported', 'The retained storage adapter is unavailable.');
      if (entry.failed) throw entry.error;
      return entry.adapter;
    } });
    for (const [index, definition] of [...definitions.values()].entries()) {
      vfs.mount({ ...definition, instanceId: String(index) }, { deferred: true });
    }
    for (const [index, definition] of [...definitions.values()].entries()) {
      let entry: RetainedAdapter;
      try {
        const adapter = this.vfs.resolve(definition.path).adapter;
        let lease = leases.get(adapter);
        if (!lease) { lease = ownStorageAdapter(adapter); leases.set(adapter, lease); }
        entry = { adapter: lease.adapter };
      } catch (error) { entry = { failed: true, error }; }
      adapters.set(String(index), entry);
    }
    const fileSystem = new StorageFileSystem({ vfs, identityMap: this.identityMap });
    fileSystem.spoolRoot = this.spoolRoot;
    const releaseLease = this.#retainLease?.();
    const released = Promise.withResolvers<void>(), resource = { close: () => released.promise };
    void released.promise.catch(() => {});
    this.#handles.add(resource);
    // A spool consumer retains this generation until its own finally has
    // drained readers and removed its names. Shutdown joins that completion.
    return { fileSystem, close: () => {
      if (!closing) {
        closing = withCleanup(() => fileSystem.close(), [...leases.values()].reverse().map(lease => () => lease.close()));
        void closing.then(released.resolve, released.reject).finally(() => {
          this.#handles.delete(resource);
          releaseLease?.();
        });
      }
      return closing;
    } };
  }
  async #run<Value>(work: () => Value): Promise<Awaited<Value>> {
    try { return await work(); } catch (error) { throw nativeError(error); }
  }
  stat(identity: string, options: FileStatOptions & { bigint: true }): Promise<NanosecondFileStat>;
  stat(identity: string, options?: FileStatOptions): Promise<StorageFileStat>;
  async stat(identity: string, options: FileStatOptions = {}): Promise<StorageFileStat> {
    return this.#run(async (): Promise<StorageFileStat> => {
      const access = this.accessPath(identity);
      if (!this.vfs.isSyntheticDirectory(access)) {
        const resolved = this.vfs.resolve(access);
        if (resolved.adapter.fileStat) return resolved.adapter.fileStat(resolved.path, options);
      }
      const value = await this.vfs.stat(access, options), big = options.bigint === true;
      const mtimeNs = dateNs(value.modified) ?? 0n, birthtimeNs = dateNs(value.created) ?? mtimeNs;
      return { size: big ? value.size ?? 0n : Number(value.size ?? 0n), mtimeNs, birthtimeNs, ctimeNs: mtimeNs,
        version: value.version, versionReliability: conditionalReadVersion(this.vfs, access, value) ? 'strong' : 'unavailable',
        mtimeMs: big ? mtimeNs / 1000000n : Number(mtimeNs) / 1000000,
        birthtimeMs: big ? birthtimeNs / 1000000n : Number(birthtimeNs) / 1000000,
        mtime: new Date(Number(mtimeNs / 1000000n)), birthtime: new Date(Number(birthtimeNs / 1000000n)),
        isDirectory: () => value.kind === 'directory', isFile: () => value.kind === 'file', isSymbolicLink: () => false };
    });
  }
  lstat(identity: string, options: FileStatOptions & { bigint: true }): Promise<NanosecondFileStat>;
  lstat(identity: string, options?: FileStatOptions): Promise<StorageFileStat>;
  lstat(identity: string, options?: FileStatOptions) { return this.stat(identity, options); }
  getSpace(identity: string, options?: StorageRequest) { return this.vfs.getSpace(this.accessPath(identity), options); }
  async realpath(identity: string): Promise<string> {
    // Validate access and let the storage adapter reject links before returning
    // a normalized file identity or the original source URI.
    await this.stat(identity);
    if (identityPathStyle(identity) === 'uri') return identity;
    return identityPathApi(identity).resolve(identity);
  }
  readdir(identity: string, options: StorageListOptions & { withFileTypes: true }): Promise<StorageDirectoryName[]>;
  readdir(identity: string, options?: StorageListOptions & { withFileTypes?: false }): Promise<string[]>;
  readdir(identity: string, options: StorageListOptions & { withFileTypes?: boolean }): Promise<StorageDirectoryName[] | string[]>;
  async readdir(identity: string, options: StorageListOptions & { withFileTypes?: boolean } = {}): Promise<StorageDirectoryName[] | string[]> {
    return this.#run(async () => {
      const { entries } = await this.vfs.list(this.accessPath(identity), options);
      return options.withFileTypes ? entries.map(value => ({ name: value.name,
        isDirectory: () => value.kind === 'directory', isFile: () => value.kind === 'file', isSymbolicLink: () => false })) : entries.map(value => value.name);
    });
  }
  readFile(identity: string, options?: FileReadOptions & { encoding?: null }): Promise<Buffer>;
  readFile(identity: string, options: BufferEncoding | (FileReadOptions & { encoding: BufferEncoding })): Promise<string>;
  readFile(identity: string, options: BufferEncoding | FileReadOptions): Promise<Buffer | string>;
  async readFile(identity: string, options: BufferEncoding | FileReadOptions = {}): Promise<Buffer | string> {
    return this.#run(async () => {
      const encoding = typeof options === 'string' ? options : options.encoding;
      const maxBytes = typeof options === 'string' ? undefined : options.maxBytes;
      if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) throw new RangeError('Invalid file read byte limit.');
      const handle = await this.openRead(identity, typeof options === 'string' ? {} : options);
      return withCleanup(async () => {
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of handle.stream) {
          length += chunk.byteLength;
          if (maxBytes !== undefined && length > maxBytes) throw new RangeError('File exceeds the configured read byte limit.');
          chunks.push(Buffer.from(chunk));
        }
        const bytes = Buffer.concat(chunks, length); return encoding ? bytes.toString(encoding) : bytes;
      }, [() => handle.close()]);
    });
  }
  openRead(identity: string, options: StorageReadOptions = {}) { return this.#openReader(this.accessPath(identity), options); }
  createReadStream(identity: string, options: StorageReadOptions = {}): Readable {
    const owner = this;
    const stream = Readable.from((async function* () {
      let handle: StorageReadHandle | undefined;
      const errors: unknown[] = [];
      try { handle = await owner.openRead(identity, options); yield* handle.stream; } catch (error) { errors.push(error); }
      finally {
        try { await handle?.close(); } catch (error) { errors.push(error); }
        // Node streams require a truthy error to reject their async iterator.
        if (errors.length) throw streamFailure(operationFailure(errors));
      }
    })());
    this.#retainStream?.(stream);
    return stream;
  }
  async writeFile(identity: string, data: string | StorageWriteData, options: FileWriteOptions | BufferEncoding = {}): Promise<void> { return this.#run(async () => {
    if (typeof options === 'string') options = { encoding: options };
    const bytes = typeof data === 'string' ? Buffer.from(data, options.encoding ?? 'utf8') : data;
    await this.vfs.write(this.accessPath(identity), bytes, { signal: options.signal, atomic: options.atomic, modified: options.modified,
      overwrite: !options.flag?.includes('x'), size: bytes instanceof Uint8Array ? BigInt(bytes.length) : options.size });
  }); }
  async mkdir(identity: string, options: StorageMkdirOptions = {}): Promise<void> { return this.#run(async () => {
    const access = this.accessPath(identity);
    if (options.recursive) {
      try { const info = await this.vfs.stat(access, options); if (info.kind === 'directory') return;
        throw new StorageError('already-exists', 'The requested directory is a file.');
      } catch (error) { if (!missingWithoutCleanup(error)) throw error; }
      const parent = identityPathApi(identity).dirname(identity);
      if (parent !== identity) await this.mkdir(parent, options);
    }
    try { await this.vfs.mkdir(access, options); }
    catch (error) {
      if (!options.recursive || field(error, 'code') !== 'already-exists' || error instanceof AggregateError || field(error, 'errors') !== undefined) throw error;
      const info = await this.vfs.stat(access, options);
      if (info.kind !== 'directory') throw error;
    }
  }); }
  async mkdtemp(prefix: string): Promise<string> { const name = prefix + randomUUID(); await this.mkdir(name); return name; }
  unlink(identity: string): Promise<void> { return this.#run(async () => {
    const access = this.accessPath(identity);
    if ((await this.vfs.stat(access)).kind === 'directory') throw new StorageError('is-directory', 'A directory cannot be unlinked as a file.');
    return this.vfs.delete(access);
  }); }
  rmdir(identity: string): Promise<void> { return this.#run(async () => {
    const access = this.accessPath(identity);
    if ((await this.vfs.stat(access)).kind !== 'directory') throw new StorageError('not-directory', 'The object is not a directory.');
    return this.vfs.delete(access, { recursive: false });
  }); }
  async rm(identity: string, options: StorageDeleteOptions = {}): Promise<void> { return this.#run(async () => {
    try { await this.vfs.delete(this.accessPath(identity), options); }
    catch (error) { if (!(options.force && missingWithoutCleanup(error))) throw error; }
  }); }
  rename(identity: string, destination: string): Promise<void> {
    return this.#run(() => this.vfs.rename(this.accessPath(identity), this.accessPath(destination), { overwrite: true }));
  }
  async copyFile(identity: string, destination: string): Promise<void> { return this.#run(async () => {
    const sourcePath = this.accessPath(identity), targetPath = this.accessPath(destination);
    const handle = await this.vfs.openRead(sourcePath);
    await withCleanup(async () => {
      const source = this.vfs.resolve(sourcePath), target = this.vfs.resolveFileHandle(targetPath, 'w');
      // Opening the destination for writing would truncate an unread source.
      // Preserve same-file copies, including mount aliases and local hard links.
      if (source.adapter === target.adapter && source.path === target.path) return;
      if (source.adapter.fileStat && target.adapter.fileStat) {
        const from = await source.adapter.fileStat(source.path, { bigint: true });
        let to: NativeStorageStat | undefined;
        try { to = await target.adapter.fileStat(target.path, { bigint: true }); }
        catch (error) {
          const code = field(error, 'code');
          if (code !== 'ENOENT' && code !== 'not-found') throw error;
        }
        if (from.ino && from.dev != null && from.ino === to?.ino && from.dev === to?.dev) return;
      }
      await this.vfs.write(targetPath, handle.stream, { overwrite: true, size: readSize(handle) });
    }, [() => handle.close()]);
  }); }
  open(identity: string, flags?: NativeFileFlags, options?: StorageFileOptions): Promise<NativeStorageFile>;
  open(identity: string, flags: string, options?: StorageFileOptions): Promise<NativeStorageFile | SpoolFile>;
  open(identity: string, flags = 'r', options: StorageFileOptions = {}): Promise<NativeStorageFile | SpoolFile> {
    if (this.#closed) return Promise.reject(new StorageError('closed', 'Storage files are closed.'));
    const opening = this.#run(async () => {
      const resolved = this.vfs.resolveFileHandle(this.accessPath(identity), flags);
      if (resolved.adapter.openFile) {
        const targetOwner = ownStorageAdapter(resolved.adapter);
        const releaseLease = this.#retainLease?.();
        let file: NativeStorageFile;
        try {
          const open = targetOwner.adapter.openFile;
          if (!open) throw new TypeError('The retained storage cannot open a file handle.');
          file = await open.call(targetOwner.adapter, resolved.path, flags, options);
        } catch (error) {
          return withCleanup(() => { throw error; }, [() => targetOwner.close(), () => releaseLease?.()]);
        }
        if (this.#closed) {
          return withCleanup(() => { throw new StorageError('closed', 'Storage files are closed.'); }, [
            () => file.close(), () => targetOwner.close(), () => releaseLease?.(),
          ]);
        }
        let closing: Promise<void> | undefined;
        const close = () => {
          if (closing) return closing;
          closing = withCleanup(() => file.close(), [() => targetOwner.close(), () => releaseLease?.()]);
          void closing.then(() => this.#handles.delete(entry), () => this.#handles.delete(entry));
          return closing;
        };
        const entry = { close };
        this.#handles.add(entry);
        return new Proxy(file, {
          get(target, key) {
            if (key === 'close') return close;
            const value = (target as unknown as Record<PropertyKey, unknown>)[key];
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      }
      // Sequential metadata files can use the ordinary storage write contract.
      // Random access and synchronous spool handles are explicitly optional.
      if (!['w', 'wx'].includes(flags) || !this.spoolRoot) throw new StorageError('not-supported', 'This storage does not expose random file handles.');
      const temporary = identityPathApi(this.spoolRoot).join(this.spoolRoot, `file-${randomUUID()}.tmp`);
      const temporaryPath = this.accessPath(temporary), vfs = this.vfs;
      const spool = vfs.resolveFileHandle(temporaryPath, 'wx');
      if (!spool.adapter.openFile) throw new StorageError('not-supported', 'The configured spool storage must expose file handles.');
      requireCapability(spool, 'delete');
      const targetOwner = ownStorageAdapter(resolved.adapter);
      const releaseLease = this.#retainLease?.();
      let spoolOwner: PinnedAdapter | undefined, file: NativeStorageFile;
      try {
        spoolOwner = ownStorageAdapter(spool.adapter);
        const open = spoolOwner.adapter.openFile;
        if (!open) throw new TypeError('The retained spool storage cannot open a file handle.');
        file = await open.call(spoolOwner.adapter, spool.path, 'wx');
      } catch (error) {
        return withCleanup(() => { throw error; }, [() => spoolOwner?.close(), () => targetOwner.close(), () => releaseLease?.()]);
      }
      const owner = this, retainedSpool = spoolOwner;
      const cleanupSpool = [
        () => owner.#run(async () => {
          try {
            const remove = retainedSpool.adapter.delete;
            if (!remove) throw new TypeError('The retained spool storage cannot delete its file.');
            await remove.call(retainedSpool.adapter, spool.path);
          } catch (error) { if (field(error, 'code') !== 'not-found') throw error; }
        }),
        () => retainedSpool.close(),
        () => targetOwner.close(),
        () => releaseLease?.(),
      ];
      if (this.#closed) {
        return withCleanup(() => { throw new StorageError('closed', 'Storage files are closed.'); }, [
          () => file.close(),
          ...cleanupSpool,
        ]);
      }
      let closing: Promise<void> | undefined, aborting: Promise<void> | undefined;
      const requireOpen = () => {
        if (closing || aborting || owner.#closed) throw new StorageError('closed', 'The storage file is closed.');
      };
      const abort = () => {
        if (closing) return closing;
        if (aborting) return aborting;
        aborting = withCleanup(() => file.close(), cleanupSpool);
        void aborting.then(() => owner.#handles.delete(entry), () => owner.#handles.delete(entry));
        return aborting;
      };
      const close = () => {
        if (closing) return closing;
        if (aborting) {
          return aborting.then(() => { throw new StorageError('closed', 'The storage file was aborted before commit.'); });
        }
        let handle: StorageReadHandle | undefined;
        closing = owner.#run(() => withCleanup(async () => {
          await file.close(); handle = await retainedSpool.adapter.openRead(spool.path);
          const write = targetOwner.adapter.write;
          if (!write) throw new TypeError('The retained target storage cannot write the spool.');
          await write.call(targetOwner.adapter, resolved.path, handle.stream, { metadataHidden: options?.metadataHidden,
            overwrite: flags !== 'wx', size: readSize(handle) });
        }, [() => handle?.close(), ...cleanupSpool]));
        void closing.then(() => owner.#handles.delete(entry), () => owner.#handles.delete(entry));
        return closing;
      };
      const result: SpoolFile = {
        write(...args) { requireOpen(); return file.write(...args); },
        writeFile(...args) { requireOpen(); return file.writeFile(...args); },
        writeSync(...args) {
          requireOpen();
          if (!file.writeSync) throw new TypeError('The retained spool file cannot be written synchronously.');
          return file.writeSync(...args);
        },
        abort,
        close,
      };
      const entry = { close: () => (closing ?? abort()) };
      this.#handles.add(entry);
      return result;
    });
    this.#opening.add(opening);
    void opening.then(() => this.#opening.delete(opening), () => this.#opening.delete(opening));
    return opening;
  }
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    return this.#closing = (async () => {
      await Promise.allSettled([...this.#opening]);
      const results = await Promise.allSettled([...this.#handles].map(handle => handle.close()));
      const failures = results.filter(result => result.status === 'rejected').map((result): unknown => result.reason);
      if (failures.length) throw operationFailure(failures);
    })();
  }
}
