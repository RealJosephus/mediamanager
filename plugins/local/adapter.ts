import * as fs from 'node:fs/promises';
import { writeSync } from 'node:fs';
import type { BigIntStats, Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { StorageError, checkAbort, requireCapability, waitForStorageRead } from '@mediamanager/plugin-sdk/storage/errors';
import { normalizePath } from '@mediamanager/plugin-sdk/storage/paths';
import { resolveRange } from '@mediamanager/plugin-sdk/storage/range';
import { hostFolderCapacity } from '@mediamanager/plugin-sdk/storage/host-capacity';
import { lstatHostFile, setHostFileTimes, statHostFileHandle } from '@mediamanager/plugin-sdk/storage/host-file-times';
import { setWindowsMetadataAttributes } from '@mediamanager/plugin-sdk/storage/host-file-attributes';
import { renameExclusive } from '@mediamanager/plugin-sdk/storage/rename-exclusive';
import { watchDirectory } from './watch.js';
import type {
  AdapterListOptions, StorageAdapter, StorageCapabilities, StorageDeleteOptions, StorageDirectoryEntry, StorageDirectoryPage,
  StorageFactoryContext, StorageLease, StorageMkdirOptions, StorageReadHandle, StorageReadOptions, StorageReadSnapshot,
  StorageRenameOptions, StorageRequest, StorageTimestamp, StorageWatchOptions, StorageWriteData, StorageWriteOptions, StorageWriteResult
} from '@mediamanager/plugin-sdk/storage/contracts';

const codes: Readonly<Record<string, string | undefined>> = { ENOENT: 'not-found', ENOTDIR: 'not-directory', EISDIR: 'is-directory',
  EPERM: 'permission-denied', EACCES: 'permission-denied', EROFS: 'permission-denied', EEXIST: 'already-exists',
  ENOTEMPTY: 'not-empty', EBUSY: 'unavailable', ABORT_ERR: 'cancelled' };
const diagnostic = (error: unknown, key: string): unknown => {
  try {
    if (error == null) return undefined;
    const record: Readonly<Record<string, unknown>> = Object(error);
    return record[key];
  }
  catch { return undefined; }
};
const failureMessage = (error: unknown): string => {
  try { return String(diagnostic(error, 'message') ?? 'The local storage operation failed.'); }
  catch { return 'The local storage operation failed.'; }
};
const publicFailure = (error: unknown): Record<string, unknown> => {
  const fields: Record<string, unknown> = {};
  const record: Readonly<Record<string, unknown>> = Object(error);
  for (const key of ['status', 'statusCode', 'errors']) {
    try { if (Object.hasOwn(record, key)) fields[key] = record[key]; }
    catch { /* A diagnostic getter cannot replace a rejection or abort notification. */ }
  }
  return fields;
};
const failure = (error: unknown): StorageError => {
  if (error instanceof StorageError) return error;
  const nativeCode = diagnostic(error, 'code');
  const code = typeof nativeCode === 'string' && Object.hasOwn(codes, nativeCode) ? codes[nativeCode] : undefined;
  return Object.assign(new StorageError(code ?? 'unavailable',
    failureMessage(error), { nativeCode }), publicFailure(error), { cause: error });
};
const combinedFailure = (errors: readonly unknown[]): unknown => {
  if (errors.length === 1) return errors[0];
  const primary = failure(errors[0]);
  const code = diagnostic(primary, 'code'), message = failureMessage(primary);
  const details: Readonly<Record<string, unknown>> = Object(diagnostic(primary, 'details'));
  return Object.assign(new StorageError(typeof code === 'string' ? code : 'unavailable', message, details), publicFailure(primary),
    { cause: new AggregateError(errors, message, { cause: errors[0] }), errors });
};
const version = (info: BigIntStats) => `"${createHash('sha256').update([info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')).digest('hex')}"`;
const date = (ns: bigint) => {
  const fraction = (ns % 1000000000n + 1000000000n) % 1000000000n;
  return new Date(Number((ns - fraction) / 1000000n)).toISOString().replace('.000Z', `.${String(fraction / 100n).padStart(7, '0')}Z`);
};
function modifiedNanoseconds(value: StorageTimestamp): bigint {
  const milliseconds = new Date(value).getTime();
  if (!Number.isFinite(milliseconds)) throw new TypeError('Invalid local storage modification time.');
  const fraction = typeof value === 'string' && /T\d{2}:\d{2}:\d{2}\.(\d+)(?:Z|[+-]\d{2}:?\d{2})$/iu.exec(value.trim())?.[1];
  const submillisecond = fraction ? BigInt(fraction.padEnd(9, '0').slice(3, 9)) : 0n;
  return BigInt(milliseconds) * 1_000_000n + submillisecond;
}
const createdNanoseconds = (info: BigIntStats) => process.platform === 'linux'
  ? (info.ctimeNs < info.mtimeNs ? info.ctimeNs : info.mtimeNs) : info.birthtimeNs;
const creationStat = <Info extends Stats | BigIntStats>(info: Info): Info => {
  if (process.platform !== 'linux') return info;
  // Local metadata consumers use the filesystem creation value, which on
  // Linux is the earlier change/write time. Keep the other stat values intact.
  const field = 'mtimeNs' in info && info.mtimeNs !== undefined
    ? (info.ctimeNs < info.mtimeNs ? 'ctime' : 'mtime')
    : (info.ctimeMs < info.mtimeMs ? 'ctime' : 'mtime');
  info.birthtime = info[field]; info.birthtimeMs = info[`${field}Ms`];
  if ('mtimeNs' in info && info.mtimeNs !== undefined) info.birthtimeNs = info[`${field}Ns`];
  return info;
};
const entry = (name: string, info: BigIntStats): StorageDirectoryEntry => ({ name, kind: info.isDirectory() ? 'directory' : 'file',
  size: info.isDirectory() ? null : info.size, modified: date(info.mtimeNs), created: date(createdNanoseconds(info)),
  version: version(info) });

interface LocalConfiguration {
  root: string;
  writable?: boolean;
  createRoot?: boolean;
}

type LocalFileOptions = StorageRequest & { metadataHidden?: boolean };
type LocalFileHandle = FileHandle & { writeSync?(bytes: Uint8Array): number };
type UploadIterator = Iterator<Uint8Array, unknown> | AsyncIterator<Uint8Array, unknown>;

interface UploadSource {
  [Symbol.iterator]?(): Iterator<Uint8Array, unknown>;
  [Symbol.asyncIterator]?(): AsyncIterator<Uint8Array, unknown>;
  destroy?(cause: unknown): unknown;
}

function isLocalConfiguration(configuration: unknown): configuration is LocalConfiguration {
  if (!configuration || Object.keys(Object(configuration)).some(key => !['root', 'writable', 'createRoot'].includes(key))) return false;
  const input: Readonly<Record<string, unknown>> = Object(configuration);
  return typeof input.root === 'string' && path.isAbsolute(input.root)
    && (input.writable === undefined || typeof input.writable === 'boolean')
    && (input.createRoot === undefined || typeof input.createRoot === 'boolean');
}

// A root is an administrator-owned directory, not a sandbox against concurrent
// privileged OS mutations. Existing symlinks, junctions and alternate streams
// are rejected before every operation, including every recursive delete entry.
export class LocalAdapter implements StorageAdapter {
  #closed = false;
  #lifetime = new AbortController();
  #handles = new Set<StorageLease>();
  #pending = new Set<Promise<unknown>>();
  #writes: Promise<unknown> = Promise.resolve();
  #closing: Promise<void> | undefined;
  declare readonly root: string;
  declare readonly capabilities: StorageCapabilities;

  static async open(configuration: unknown, options: StorageFactoryContext = {}): Promise<LocalAdapter> {
    const adapter = new LocalAdapter(configuration);
    if (options.capabilitiesOnly) return adapter;
    try {
      await adapter.#target('/', { missing: true });
      const input: Readonly<Record<string, unknown>> = Object(configuration);
      if (input.createRoot && !options.existingRootsOnly) await fs.mkdir(adapter.root, { recursive: true });
      await adapter.#target('/');
    } catch (error) { throw failure(error); }
    checkAbort(options.signal);
    return adapter;
  }
  constructor(configuration: unknown) {
    if (!isLocalConfiguration(configuration)) {
      throw new TypeError('Local storage requires an absolute root and optional writable/createRoot booleans.');
    }
    this.root = path.resolve(configuration.root);
    const writable = configuration.writable === true;
    this.capabilities = Object.freeze({ randomRead: true, reliableLength: true, reliableVersion: false,
      directorySnapshot: true, create: writable, replace: writable, mkdir: writable, delete: writable,
      rename: writable, atomicReplace: writable, conditionalWrite: false, directLease: false, watch: true, writeModified: writable });
  }
  async #target(value: string, { missing = false, leafLink = false }: { missing?: boolean; leafLink?: boolean } = {}): Promise<string> {
    value = normalizePath(value);
    const parts = value.split('/').filter(Boolean);
    if (parts.some(part => /\0/u.test(part) || process.platform === 'win32'
      && (/[:\\]/u.test(part) || /[. ]$/u.test(part) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part)))) {
      throw new StorageError('invalid-path', 'The local file path contains a reserved component.');
    }
    const target = path.join(this.root, ...parts);
    let current = path.parse(this.root).root;
    const all = path.relative(current, target).split(path.sep).filter(Boolean);
    for (let index = 0; index < all.length; index++) {
      current = path.join(current, all[index]);
      try {
        const info = await fs.lstat(current);
        if (info.isSymbolicLink() && !(leafLink && index === all.length - 1)) {
          throw new StorageError('permission-denied', 'Local storage does not follow symbolic links or junctions.', { reason: 'link' });
        }
        if ((parts.length === 0 || index < all.length - 1) && !info.isDirectory()) throw new StorageError('not-directory', 'The storage root and its path ancestors must be directories.');
      } catch (error) { if (missing && diagnostic(error, 'code') === 'ENOENT') break; throw error; }
    }
    return target;
  }
  #operation<Value>(options: StorageRequest, work: (signal: AbortSignal) => Value, mutation = false): Promise<Awaited<Value>> {
    if (this.#closed) return Promise.reject(new StorageError('closed', 'Local storage is closed.'));
    const signal = options.signal ? AbortSignal.any([options.signal, this.#lifetime.signal]) : this.#lifetime.signal;
    const invoke = async (): Promise<Awaited<Value>> => {
      checkAbort(signal);
      try { return await work(signal); } catch (error) { throw failure(error); }
    };
    const operation = mutation ? this.#writes.then(invoke) : invoke();
    if (mutation) this.#writes = operation.catch(() => {});
    this.#pending.add(operation); void operation.then(() => this.#pending.delete(operation), () => this.#pending.delete(operation));
    return operation;
  }
  async #file(value: string, flags: string, options: LocalFileOptions = {}): Promise<LocalFileHandle> {
    const write = /[wa+]/u.test(flags);
    if (write) requireCapability(this, flags.includes('x') ? 'create' : 'replace');
    const target = await this.#target(value, { missing: write });
    const metadataFile = process.platform === 'win32' && flags === 'w' && typeof options.metadataHidden === 'boolean';
    if (metadataFile) setWindowsMetadataAttributes(target, { hidden: false, writable: true, missingOk: true });
    const raw = await fs.open(target, flags), owner = this;
    if (this.#closed || options.signal?.aborted) {
      await raw.close().catch(() => {});
      if (options.signal?.aborted) throw options.signal.reason;
      throw new StorageError('closed', 'Local storage is closed.');
    }
    let closing: Promise<void> | undefined;
    const close = () => {
      if (closing) return closing;
      closing = Promise.resolve().then(async () => {
        await raw.close();
        if (metadataFile && options.metadataHidden) setWindowsMetadataAttributes(await this.#target(value), { hidden: true });
      });
      void closing.then(() => owner.#handles.delete(handle), () => owner.#handles.delete(handle));
      return closing;
    };
    const handle = new Proxy(raw, { get(object, key) {
      if (key === 'close') return close;
      if (key === 'writeSync') return (bytes: Uint8Array) => { if (closing || owner.#closed) throw new StorageError('closed', 'The storage file is closed.'); return writeSync(raw.fd, bytes); };
      const property: unknown = Reflect.get(object, key, object);
      return typeof property === 'function' ? (...args: unknown[]) => {
        if (closing || owner.#closed) throw new StorageError('closed', 'The storage file is closed.');
        checkAbort(options.signal);
        if (key === 'stat') {
          const statOptions: Readonly<Record<string, unknown>> = Object(args[0]);
          return statHostFileHandle(object, args[0] == null ? undefined : statOptions);
        }
        return property.apply(object, args);
      } : property;
    } });
    this.#handles.add(handle); return handle;
  }
  openFile(value: string, flags: string, options: LocalFileOptions = {}) { return this.#operation(options, signal => this.#file(value, flags, { ...options, signal })); }
  fileStat(value: string, options: StorageRequest & { bigint?: boolean } = {}) {
    return this.#operation(options, async () => creationStat(await lstatHostFile(await this.#target(value), options)));
  }
  stat(value: string, options: StorageRequest = {}) {
    return this.#operation(options, async () => entry(path.posix.basename(value), await lstatHostFile(await this.#target(value), { bigint: true })));
  }
  getSpace(value: string, options: StorageRequest = {}) {
    return this.#operation(options, async signal => hostFolderCapacity(await this.#target(value), { signal }));
  }
  listPage(value: string, options: AdapterListOptions = {}): Promise<StorageDirectoryPage> {
    return this.#operation(options, async (signal): Promise<StorageDirectoryPage> => {
      if (options.cursor != null) throw new StorageError('invalid-response', 'Local directory cursor is invalid.');
      const target = await this.#target(value), before = await lstatHostFile(target, { bigint: true });
      if (!before.isDirectory()) throw new StorageError('not-directory', 'Local object is not a directory.');
      const entries: StorageDirectoryEntry[] = [];
      let skipped = false;
      for (const name of await fs.readdir(target)) {
        checkAbort(signal);
        let item: BigIntStats;
        try { item = await lstatHostFile(path.join(target, name), { bigint: true }); }
        catch (error) {
          if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
            throw new StorageError('version-changed', 'The local directory changed during enumeration.');
          }
          throw error;
        }
        if (options.regularEntriesOnly && !item.isFile() && !item.isDirectory()) { skipped = true; continue; }
        if (item.isSymbolicLink()) throw new StorageError('permission-denied', 'Local directory contains a link.', { reason: 'link' });
        if (!item.isFile() && !item.isDirectory()) throw new StorageError('not-supported', 'Local directory contains a special file.');
        entries.push(entry(name, item));
      }
      const after = await lstatHostFile(target, { bigint: true });
      if (version(before) !== version(after)) throw new StorageError('version-changed', 'The local directory changed during enumeration.');
      return { entries, complete: true, nextCursor: null, snapshot: version(after), consistency: 'snapshot', deletionSafe: !skipped };
    });
  }
  openReadSnapshot(value: string, options: StorageRequest = {}): Promise<StorageReadSnapshot> {
    return this.#operation(options, async (signal): Promise<StorageReadSnapshot> => {
      const file = await this.#file(value, 'r', { signal });
      try {
        const info = await file.stat({ bigint: true });
        if (!info.isFile()) throw new StorageError('is-directory', 'Local object is not a file.');
        let lastChange = info.ctimeNs;
        const verify = async () => {
          const current = await file.stat({ bigint: true });
          if (current.size !== info.size || current.mtimeNs !== info.mtimeNs) throw new StorageError('version-changed', 'The open media file was modified.');
          if (current.ctimeNs === lastChange) return;
          // A rename/unlink can change ctime without changing this descriptor's
          // bytes. A metadata change on the still-published inode is ambiguous.
          let published: BigIntStats | undefined;
          try { published = await fs.lstat(await this.#target(value, { missing: true }), { bigint: true }); }
          catch (error) { if (diagnostic(error, 'code') !== 'ENOENT') throw error; }
          if (published?.dev === info.dev && published.ino === info.ino) throw new StorageError('version-changed', 'The open media file was modified.');
          lastChange = current.ctimeNs;
        };
        return { kind: 'file', size: info.size, version: version(info), verify, close: () => file.close(),
          async readAt(position, bytes) {
            await verify();
            let offset = 0;
            while (offset < bytes.length) {
              checkAbort(signal);
              const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, position + BigInt(offset));
              if (!bytesRead) throw new StorageError('version-changed', 'The open file ended before its metadata range.');
              offset += bytesRead;
            }
            await verify();
          } };
      } catch (error) { await file.close(); throw error; }
    });
  }
  openRead(value: string, options: StorageReadOptions = {}): Promise<StorageReadHandle> {
    return this.#operation(options, async signal => {
      const file = await this.#file(value, 'r', { signal });
      try {
        const info = await file.stat({ bigint: true });
        if (!info.isFile()) throw new StorageError('is-directory', 'Local object is not a file.');
        if (options.ifMatch !== undefined && options.ifMatch !== version(info)) throw new StorageError('version-changed', 'The local file changed.');
        const requested = options.ifRange && options.ifRange !== version(info) ? null : options.range;
        const range = resolveRange(requested, info.size), close = () => file.close();
        async function* stream() {
          let position = range?.start ?? 0n, remaining = range ? range.end - range.start + 1n : 0n;
          try {
            while (remaining) {
              checkAbort(signal);
              const bytes = Buffer.allocUnsafe(Number(remaining > 65536n ? 65536n : remaining));
              const { bytesRead } = await file.read(bytes, 0, bytes.length, position);
              if (!bytesRead) throw new StorageError('version-changed', 'The local file ended during reading.');
              position += BigInt(bytesRead); remaining -= BigInt(bytesRead); yield bytes.subarray(0, bytesRead);
            }
          } finally { await close(); }
        }
        const contentLength = range ? range.end - range.start + 1n : 0n;
        return { stream: stream(), close, size: contentLength, contentLength,
          totalSize: info.size, version: version(info), modified: date(info.mtimeNs), range: requested ? range : null,
          rangeHonored: Boolean(requested), status: requested ? 206 : 200, contentType: null };
      } catch (error) { await file.close(); throw error; }
    });
  }
  write(value: string, data: StorageWriteData, options: StorageWriteOptions = {}): Promise<StorageWriteResult> {
    return this.#operation(options, async signal => {
      requireCapability(this, options.overwrite === false ? 'create' : 'replace');
      if (options.ifMatch !== undefined) requireCapability(this, 'conditionalWrite');
      value = normalizePath(value);
      if (value === '/') throw new StorageError('permission-denied', 'A storage root cannot be replaced.');
      const modified = options.modified === undefined ? undefined : modifiedNanoseconds(options.modified);
      const target = await this.#target(value, { missing: true });
      const temporary = options.atomic ? path.join(path.dirname(target), `.storage-${randomUUID()}.tmp`) : target;
      const metadataFile = process.platform === 'win32' && typeof options.metadataHidden === 'boolean';
      if (metadataFile && !options.atomic && options.overwrite !== false) {
        setWindowsMetadataAttributes(target, { hidden: false, writable: true, missingOk: true });
      }
      const handle = await fs.open(temporary, options.atomic || options.overwrite === false ? 'wx' : 'w');
      let count = 0n, result: StorageWriteResult | undefined;
      const errors: unknown[] = [];
      try {
        const source: UploadSource = data instanceof Uint8Array ? [data] : data;
        const cancellation = () => Object.assign(new StorageError('cancelled', 'Storage operation was cancelled.'),
          publicFailure(signal.reason), { cause: signal.reason });
        const active = () => { if (signal.aborted) throw cancellation(); };
        let iterator: UploadIterator | undefined;
        let sourceNext: Promise<IteratorResult<Uint8Array, unknown>> | undefined;
        try {
          const inputIterator = source[Symbol.asyncIterator]?.() ?? source[Symbol.iterator]?.();
          if (!inputIterator) throw new TypeError('The upload source does not return an iterator.');
          iterator = inputIterator;
          for (;;) {
            active();
            sourceNext = Promise.resolve().then(() => inputIterator.next());
            const next = await waitForStorageRead(sourceNext, signal, cancellation);
            if (next.done) break;
            const bytes = await next.value;
            active();
            if (!(bytes instanceof Uint8Array)) throw new TypeError('Upload chunks must be bytes.');
            for (let offset = 0; offset < bytes.length;) { const written = await handle.write(bytes, offset, bytes.length - offset); if (!written.bytesWritten) throw new Error('Write made no progress.'); offset += written.bytesWritten; }
            count += BigInt(bytes.length);
            if (options.size !== undefined && count > BigInt(options.size)) throw new StorageError('invalid-response', 'Upload exceeds its declared length.');
          }
          if (options.size !== undefined && count !== BigInt(options.size)) throw new StorageError('invalid-response', 'Upload does not match its declared length.');
        } catch (error) { errors.push(error); }
        finally {
          if (signal.aborted) try { await source?.destroy?.(signal.reason); } catch (error) { errors.push(error); }
          try { const returned = await iterator?.return?.(); await returned?.value; } catch (error) { errors.push(error); }
          // A custom iterator may finish return() while its previous next()
          // still owns I/O. Cancellation does not transfer that ownership.
          await Promise.allSettled([sourceNext]);
        }
        if (!errors.length) {
          if (modified !== undefined && process.platform !== 'win32') await setHostFileTimes(handle.fd, temporary, modified);
          await handle.sync(); await handle.close(); active();
          // NTFS can update its write time when the writing handle closes.
          if (modified !== undefined && process.platform === 'win32') await setHostFileTimes(undefined, temporary, modified);
          if (options.atomic) {
            active();
            await this.#target(value, { missing: true });
            if (options.overwrite === false) await renameExclusive(temporary, target);
            else {
              if (metadataFile) setWindowsMetadataAttributes(target, { hidden: false, writable: true, missingOk: true });
              await fs.rename(temporary, target);
            }
          }
          if (metadataFile && options.metadataHidden) setWindowsMetadataAttributes(await this.#target(value), { hidden: true });
          result = { size: count, version: version(await lstatHostFile(target, { bigint: true })), atomic: options.atomic === true };
        }
      } catch (error) { errors.push(error); }
      finally {
        try { await handle.close(); } catch (error) { errors.push(error); }
        if (options.atomic) try { await fs.rm(temporary, { force: true }); } catch (error) { errors.push(error); }
      }
      if (errors.length || !result) throw combinedFailure(errors);
      return result;
    }, true);
  }
  mkdir(value: string, options: StorageMkdirOptions = {}): Promise<void> { return this.#operation(options, async () => {
    requireCapability(this, 'mkdir'); await fs.mkdir(await this.#target(value, { missing: true }), { recursive: options.recursive === true });
  }, true); }
  delete(value: string, options: StorageDeleteOptions = {}): Promise<void> { return this.#operation(options, async signal => {
    requireCapability(this, 'delete');
    if (options.ifMatch !== undefined) requireCapability(this, 'conditionalWrite');
    if (normalizePath(value) === '/') throw new StorageError('permission-denied', 'A storage root cannot be deleted.');
    const remove = async (name: string, recursive: boolean): Promise<void> => {
      checkAbort(signal);
      const target = await this.#target(name, { leafLink: true }), info = await fs.lstat(target);
      if (info.isSymbolicLink()) return fs.unlink(target);
      if (info.isDirectory()) {
        if (recursive) for (const child of await fs.readdir(target)) await remove(path.posix.join(name, child), true);
        return fs.rmdir(target);
      }
      if (process.platform === 'win32' && (info.mode & 0o222) === 0) throw new StorageError('permission-denied', 'The local file is read-only.');
      await fs.unlink(target);
    };
    await remove(value, options.recursive === true);
  }, true); }
  rename(value: string, destination: string, options: StorageRenameOptions = {}): Promise<void> { return this.#operation(options, async signal => {
    requireCapability(this, 'rename');
    if (options.ifMatch !== undefined) requireCapability(this, 'conditionalWrite');
    const normalizedSource = normalizePath(value), normalizedDestination = normalizePath(destination);
    if (normalizedSource === '/' || normalizedDestination === '/') throw new StorageError('permission-denied', 'Storage roots cannot be renamed.');
    const source = await this.#target(normalizedSource);
    if (normalizedSource === normalizedDestination) return;
    const target = await this.#target(normalizedDestination, { missing: true });
    checkAbort(signal);
    if (options.overwrite === true) await fs.rename(source, target);
    else await renameExclusive(source, target);
  }, true); }
  async health(options: StorageRequest = {}) {
    try { await this.#operation(options, async () => { await this.#target('/'); }); return { state: 'available' }; }
    catch (error) {
      if (!(error instanceof StorageError) || ['cancelled', 'closed'].includes(error.code)) throw error;
      const retryAfter = error.details?.retryAfter;
      return { state: error.code, retryAfter: typeof retryAfter === 'number' || typeof retryAfter === 'string' ? retryAfter : null };
    }
  }
  watch(value: string, options: Partial<StorageWatchOptions> = {}) {
    return this.#operation(options, async signal => {
      const watcher = await watchDirectory(normalizePath(value), {
        ...options, signal, resolve: filename => this.#target(filename, { missing: true }), failure
      });
      const abort = () => { void handle.close().catch(() => {}); };
      const handle = { close: async () => {
        signal.removeEventListener('abort', abort);
        try { await watcher.close(); } finally { this.#handles.delete(handle); }
      } };
      this.#handles.add(handle);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) { await handle.close(); checkAbort(signal); }
      return handle;
    });
  }
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    const closing = Promise.withResolvers<void>();
    this.#closing = closing.promise;
    this.#closed = true; this.#lifetime.abort();
    (async () => {
      await Promise.allSettled([...this.#pending]);
      const results = await Promise.allSettled([...this.#handles].map(handle => handle.close()));
      const failures = results.filter(result => result.status === 'rejected').map((result): unknown => result.reason);
      if (failures.length) throw new AggregateError(failures, 'Local storage handles failed to close.');
    })().then(closing.resolve, closing.reject);
    return this.#closing;
  }
}
