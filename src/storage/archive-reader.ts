import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { operationFailure, withCleanup } from '../core/operation-failure.js';
import { identityPathStyle } from './uri.js';
import { archiveRecord } from './archive-contracts.js';
import { readProperty } from './property.js';
import type { ArchiveDirectoryMessage, ArchiveEntry, ArchiveWorkerData } from './archive-contracts.js';
import type { StorageAdapter, StorageReadHandle } from './contracts.js';
import type { IdentityAccessMap } from './identity-mapping.js';

const unavailable = (message: string) => Object.assign(new Error(message), { code: 'not-supported', status: 503 });
const closedError = () => Object.assign(new Error('The archive reader is closed.'), { code: 'closed' });
const startArchiveWorker = (workerData: ArchiveWorkerData) =>
  new Worker(new URL('./archive-worker.js', import.meta.url), { workerData, trackUnmanagedFds: true, resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 64, stackSizeMb: 4 } });
const cleanupMessage = 'Archive cleanup failed.';
const archiveTooLarge = () => unavailable('The archive exceeds the supported file range.');
const defaultMaxArchiveBytes = 512 * 1024 * 1024;
const defaultMaxEntryBytes = 128 * 1024 * 1024;
const defaultMaxEntries = 65536;
const defaultMaxConcurrentWorkers = 4;

type ArchiveWorker = Pick<Worker, 'on' | 'terminate' | 'postMessage'>;
type ArchiveWorkerFactory = (input: ArchiveWorkerData) => ArchiveWorker;
type ArchiveFile = Awaited<ReturnType<typeof fs.open>>;

interface ArchiveServiceOptions {
  vfs?: Pick<StorageAdapter, 'openRead'>;
  identityMap?: Pick<IdentityAccessMap, 'resolve'>;
  spoolPath?: string;
  createWorker?: ArchiveWorkerFactory;
  maxArchiveBytes?: number;
  maxEntryBytes?: number;
  maxEntries?: number;
  decodeTimeoutMs?: number;
  maxConcurrentWorkers?: number;
}

interface ArchiveItem {
  Id?: string | null;
  Path: string;
}

export interface ArchiveOpenOptions {
  signal?: AbortSignal;
  zipOnly?: boolean;
}

export interface BookArchive {
  entries: ArchiveEntry[];
  comment: Buffer;
  close(reason?: unknown): Promise<number>;
  read(entry: ArchiveEntry, options?: { signal?: AbortSignal; maxBytes?: number }): Promise<Buffer>;
  findEntry(key: string | null): ArchiveEntry | null;
}

interface ArchiveOpening {
  cleanupErrors: unknown[];
  operation: Promise<BookArchive>;
}

function isDirectoryMessage(value: unknown): value is ArchiveDirectoryMessage {
  if (!archiveRecord(value) || !Array.isArray(value.entries)) return false;
  if (!value.entries.every((entry: unknown) => archiveRecord(entry) && (typeof entry.key === 'string' || entry.key === null)
    && typeof entry.size === 'number' && (entry.isDirectory === undefined || typeof entry.isDirectory === 'boolean'))) return false;
  return value.comment instanceof Uint8Array || Array.isArray(value.comment) && value.comment.every(byte => typeof byte === 'number');
}

function workerFailure(error: unknown): Error {
  const field = (key: string): unknown => readProperty(error, key);
  const raw = field('message'), message = raw === undefined ? undefined : String(raw);
  const causes = field('errors');
  const errors = Array.isArray(causes) ? causes.map(workerFailure) : [];
  const result = errors.length ? new AggregateError(errors, message, { cause: errors[0] }) : new Error(message);
  return Object.assign(result, { name: field('name'), code: field('code') });
}

/** Operation-owned archive access. Only the selected entry is decoded into memory. */
export class BookArchiveService {
  #lifetime = new AbortController();
  #opening = new Set<ArchiveOpening>();
  #leases = new Set<BookArchive>();
  #close: Promise<void> | undefined;
  #activeWorkers = 0;
  #workerWaiters: Array<() => void> = [];
  declare readonly vfs?: ArchiveServiceOptions['vfs'];
  declare readonly identityMap?: ArchiveServiceOptions['identityMap'];
  declare readonly spoolPath?: string;
  declare readonly createWorker: ArchiveWorkerFactory;
  declare readonly maxArchiveBytes: number;
  declare readonly maxEntryBytes: number;
  declare readonly maxEntries: number;
  declare readonly decodeTimeoutMs: number;
  declare readonly maxConcurrentWorkers: number;

  constructor({ vfs, identityMap, spoolPath, createWorker = startArchiveWorker,
    maxArchiveBytes = defaultMaxArchiveBytes, maxEntryBytes = defaultMaxEntryBytes, maxEntries = defaultMaxEntries,
    decodeTimeoutMs = 60_000, maxConcurrentWorkers = defaultMaxConcurrentWorkers }: ArchiveServiceOptions = {}) {
    if (!Number.isInteger(decodeTimeoutMs) || decodeTimeoutMs < 1 || decodeTimeoutMs > 2147483647) {
      throw new RangeError('The archive decode timeout must be a positive timer interval.');
    }
    if (!Number.isInteger(maxConcurrentWorkers) || maxConcurrentWorkers < 1) {
      throw new RangeError('The archive worker concurrency limit must be a positive integer.');
    }
    Object.assign(this, { vfs, identityMap, spoolPath, createWorker, maxArchiveBytes, maxEntryBytes, maxEntries, decodeTimeoutMs, maxConcurrentWorkers });
    this.openArchive = this.openArchive.bind(this);
  }
  async #acquireWorkerSlot(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    while (this.#activeWorkers >= this.maxConcurrentWorkers) {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const wake = () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          const index = this.#workerWaiters.indexOf(wake);
          if (index >= 0) this.#workerWaiters.splice(index, 1);
          reject(signal.reason);
        };
        this.#workerWaiters.push(wake);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      if (signal.aborted) {
        if (this.#activeWorkers < this.maxConcurrentWorkers) {
          const next = this.#workerWaiters.shift();
          next?.();
        }
        signal.throwIfAborted();
      }
    }
    this.#activeWorkers += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#activeWorkers -= 1;
      const next = this.#workerWaiters.shift();
      next?.();
    };
  }
  openArchive(item: ArchiveItem, options: ArchiveOpenOptions = {}): Promise<BookArchive> {
    if (this.#lifetime.signal.aborted) return Promise.reject(closedError());
    const cleanupErrors: unknown[] = [];
    const operation = this.#open(item, options, cleanupErrors);
    const opening = { cleanupErrors, operation };
    this.#opening.add(opening);
    operation.finally(() => this.#opening.delete(opening)).catch(() => {});
    return operation;
  }
  async #open(item: ArchiveItem, { signal: ownerSignal, zipOnly = false }: ArchiveOpenOptions, cleanupErrors: unknown[]): Promise<BookArchive> {
    if (!this.vfs || !this.identityMap || !this.spoolPath) throw unavailable('Book archive access requires media storage and an instance spool directory.');
    const signal = ownerSignal ? AbortSignal.any([ownerSignal, this.#lifetime.signal]) : this.#lifetime.signal;
    signal.throwIfAborted();
    const access = this.identityMap.resolve({ itemId: item.Id, identityPath: item.Path,
      style: identityPathStyle(item.Path) });
    await fs.mkdir(this.spoolPath, { recursive: true });
    const filename = path.join(this.spoolPath, 'archive-' + randomUUID() + '.tmp');
    const removeSpools = async () => {
      const results = await Promise.allSettled([filename, filename + '.entry'].map(async spool => {
        try { await fs.unlink(spool); }
        catch (error) { if (readProperty(error, 'code') !== 'ENOENT') throw error; }
      }));
      const errors = results.filter(result => result.status === 'rejected').map((result): unknown => result.reason);
      if (errors.length) throw operationFailure(errors, cleanupMessage);
    };
    let destination: ArchiveFile | undefined;
    let source: StorageReadHandle | undefined;
    let worker: ArchiveWorker | undefined;
    let releaseWorkerSlot: (() => void) | undefined;
    let size = 0;
    let lease: BookArchive | undefined;
    const cleanup = async <Value>(operation: () => Value): Promise<Awaited<Value>> => {
      try { return await operation(); }
      catch (error) { cleanupErrors.push(error); throw error; }
    };
    const closeSource = async () => { const current = source; source = undefined; await cleanup(() => current?.close()); };
    const closeDestination = async () => { const current = destination; destination = undefined; await cleanup(() => current?.close()); };
    try {
      destination = await fs.open(filename, 'wx');
      source = await this.vfs.openRead(access, { signal });
      const announcedSize = source.contentLength ?? source.totalSize ?? source.size;
      if (announcedSize != null && (typeof announcedSize === 'string' ? Number(announcedSize) : announcedSize) > this.maxArchiveBytes) {
        throw archiveTooLarge();
      }
      for await (const chunk of source.stream) {
        signal.throwIfAborted();
        size += chunk.length;
        if (!Number.isSafeInteger(size) || size > this.maxArchiveBytes) throw archiveTooLarge();
        await destination.writeFile(chunk);
      }
      await closeSource();
      await closeDestination();
      signal.throwIfAborted();
      releaseWorkerSlot = await this.#acquireWorkerSlot(signal);
      worker = this.createWorker({ filename, size, zipOnly, maxEntryBytes: this.maxEntryBytes, maxEntries: this.maxEntries });
      const archiveWorker = worker;
      const pending = new Map<number, PromiseWithResolvers<unknown>>();
      let ordinal = 0;
      let closing: Promise<number> | undefined;
      const fail = (error: unknown) => { for (const { reject } of pending.values()) reject(error); pending.clear(); };
      const ready = Promise.withResolvers<unknown>();
      pending.set(0, ready);
      worker.on('message', (message: unknown) => {
        if (!archiveRecord(message)) return;
        const { id, result, error } = message;
        if (typeof id !== 'number') return;
        const request = pending.get(id); if (!request) return;
        pending.delete(id);
        if (error) request.reject(workerFailure(error));
        else request.resolve(result);
      });
      const terminate = (error: unknown) => { fail(error); lease?.close(error).catch(() => {}); };
      worker.on('error', terminate);
      worker.on('exit', status => terminate(status ? new Error('Archive worker exited with status ' + status + '.') : closedError()));
      const onAbort = () => { activeLease.close(signal.reason).catch(() => {}); };
      const lifetime = this.#lifetime.signal;
      const onLifetimeAbort = () => { activeLease.close(lifetime.reason).catch(() => {}); };
      const activeLease: BookArchive = {
        entries: [],
        comment: Buffer.alloc(0),
        async close(reason = closedError()) {
          if (closing) return closing;
          fail(reason);
          signal.removeEventListener('abort', onAbort);
          lifetime.removeEventListener('abort', onLifetimeAbort);
          closing = Promise.resolve().then(() => withCleanup(() => archiveWorker.terminate(), [removeSpools], cleanupMessage))
            .finally(() => {
              owner.#leases.delete(activeLease);
              releaseWorkerSlot?.();
            });
          return closing;
        },
        async read(entry, { signal: readSignal, maxBytes } = {}) {
          if (closing) throw closedError();
          lifetime.throwIfAborted(); readSignal?.throwIfAborted();
          if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
            throw new RangeError('Invalid archive entry byte limit.');
          }
          const index = activeLease.entries.indexOf(entry);
          if (index < 0) throw new TypeError('The archive entry belongs to a different reader.');
          if (maxBytes !== undefined && entry.size > maxBytes) {
            throw new RangeError('The archive entry exceeds the maximum supported size.');
          }
          const abort = () => activeLease.close(readSignal?.reason).catch(() => {});
          readSignal?.addEventListener('abort', abort, { once: true });
          const id = ++ordinal;
          try {
            const completion = Promise.withResolvers<unknown>();
            pending.set(id, completion);
            try { archiveWorker.postMessage(maxBytes === undefined ? { id, ordinal: index } : { id, ordinal: index, maxBytes }); }
            catch (error) { pending.delete(id); completion.reject(error); }
            const bytes = await awaitDecode(completion.promise);
            lifetime.throwIfAborted(); readSignal?.throwIfAborted();
            if (!(bytes instanceof Uint8Array)) throw new TypeError('The archive decoder did not return entry bytes.');
            if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
              throw new RangeError('The archive entry exceeds the maximum supported size.');
            }
            return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          } catch (error) {
            if (closing) return await withCleanup(() => { throw error; }, [() => closing], cleanupMessage);
            throw error;
          } finally { readSignal?.removeEventListener('abort', abort); }
        },
        findEntry(key) { return activeLease.entries.find(entry => entry.key === key) ?? null; }
      };
      lease = activeLease;
      const owner = this;
      const awaitDecode = async <Value>(completion: Promise<Value>): Promise<Value> => {
        const timer = setTimeout(() => {
          const error = Object.assign(new Error('Archive decoding exceeded its time budget.'), { code: 'timeout' });
          activeLease.close(error).catch(() => {});
        }, owner.decodeTimeoutMs);
        try { return await completion; } finally { clearTimeout(timer); }
      };
      this.#leases.add(lease);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
      const result = await awaitDecode(ready.promise);
      if (!isDirectoryMessage(result)) throw new TypeError('The archive decoder did not return a directory.');
      lease.entries = result.entries;
      lease.comment = Buffer.from(result.comment);
      signal.throwIfAborted();
      signal.removeEventListener('abort', onAbort);
      lifetime.addEventListener('abort', onLifetimeAbort, { once: true });
      if (lifetime.aborted) onLifetimeAbort();
      return lease;
    } catch (error) {
      const closingLease = lease;
      return withCleanup(() => { throw error; }, closingLease ? [() => closingLease.close(error)]
        : [() => cleanup(() => worker?.terminate()), () => { releaseWorkerSlot?.(); }, closeSource, closeDestination, () => cleanup(removeSpools)], cleanupMessage);
    }
  }
  close(): Promise<void> {
    if (this.#close) return this.#close;
    const readers = [...this.#leases], openings = [...this.#opening];
    this.#lifetime.abort(closedError());
    this.#close = (async () => {
      await Promise.allSettled(openings.map(opening => opening.operation));
      const results = await Promise.allSettled(readers.map(lease => lease.close()));
      const errors = [...openings.flatMap(opening => opening.cleanupErrors),
        ...results.filter(result => result.status === 'rejected').map((result): unknown => result.reason)];
      if (errors.length) throw operationFailure(errors, cleanupMessage);
    })();
    return this.#close;
  }
}
