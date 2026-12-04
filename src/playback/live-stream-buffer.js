import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withCleanup } from '../core/operation-failure.js';
import { libraryError } from '../library/records.js';
import { StorageError } from '../storage/errors.js';

const defaultMaxBufferBytes = 4 * 1024 * 1024 * 1024;

/** One rolling transport file per opened tuner input. Readers have independent
 * positions so a paused client cannot delay recording or another viewer. */
export class LiveStreamBuffer {
  #controller = new AbortController();
  #first = Promise.withResolvers();
  #filename;
  #file;
  #size = 0;
  #start = 0;
  #maxBufferBytes;
  #openedAt;
  #finished = false;
  #failure;
  #work;
  #closing;
  #activeReads = new Set();

  constructor(directory, openRead, onError, { maxBufferBytes = defaultMaxBufferBytes } = {}) {
    if (maxBufferBytes !== Infinity && (!Number.isSafeInteger(maxBufferBytes) || maxBufferBytes < 1)) {
      throw new TypeError('Live stream buffer limit must be a positive integer or Infinity.');
    }
    this.#maxBufferBytes = maxBufferBytes;
    this.ready = this.#first.promise;
    void this.ready.catch(() => {});
    this.#work = this.#write(directory, openRead).catch(error => {
      this.#first.reject(error);
      if (!this.#controller.signal.aborted) {
        this.#failure = error;
        onError(error);
      }
    }).finally(() => { this.#finished = true; });
  }

  async #write(directory, openRead) {
    const signal = this.#controller.signal;
    await mkdir(directory, { recursive: true });
    signal.throwIfAborted();
    const filename = path.join(directory, `mediamanager-live-${randomUUID()}.ts`);
    this.#file = await open(filename, 'wx+', 0o600);
    this.#filename = filename;
    const input = await openRead({ signal });
    await withCleanup(async () => {
      for await (const chunk of input.stream) {
        signal.throwIfAborted();
        const bytes = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk);
        if (!bytes.length) continue;
        let written = 0;
        while (written < bytes.length) {
          signal.throwIfAborted();
          const offset = this.#size % this.#maxBufferBytes;
          const length = Math.min(bytes.length - written, this.#maxBufferBytes - offset, 65536);
          const start = this.#size + length - this.#maxBufferBytes;
          if (start > this.#start) {
            // Reserve the overwritten interval before yielding. Future reads can
            // only access the retained window; let already-started reads finish.
            this.#start = start;
            if (this.#activeReads.size) await Promise.allSettled([...this.#activeReads]);
          }
          const { bytesWritten } = await this.#file.write(bytes, written, length, offset);
          if (bytesWritten <= 0) throw libraryError(502, 'The live stream buffer write stalled.');
          written += bytesWritten;
          this.#size += bytesWritten;
          if (this.#openedAt === undefined) {
            this.#openedAt = performance.now();
            this.#first.resolve();
          }
        }
      }
      if (this.#openedAt === undefined) throw libraryError(502, 'The tuner did not supply any stream bytes.');
    }, [() => input.close()], 'Live tuner input and cleanup failed.');
  }

  async waitUntilReady(signal) {
    signal.throwIfAborted();
    const canceled = Promise.withResolvers();
    const listener = addAbortListener(signal, () => canceled.reject(signal.reason));
    try { await Promise.race([this.ready, canceled.promise]); }
    finally { listener[Symbol.dispose](); }
    signal.throwIfAborted();
  }

  async openRead({ signal } = {}) {
    const reader = new AbortController();
    const combined = AbortSignal.any([reader.signal, this.#controller.signal, ...(signal ? [signal] : [])]);
    await this.waitUntilReady(combined);
    const start = Math.max(this.#start, performance.now() - this.#openedAt > 10000 ? this.#size - 20000 : 0);
    return { stream: this.#read(start, combined), close: () => reader.abort() };
  }

  async *#read(position, signal) {
    while (true) {
      signal.throwIfAborted();
      if (position < this.#start) throw new StorageError('range-not-satisfiable', 'The reader fell behind the retained live stream.');
      const available = this.#size - position;
      if (available > 0) {
        const offset = position % this.#maxBufferBytes;
        const bytes = Buffer.allocUnsafe(Math.min(available, this.#maxBufferBytes - offset, 65536));
        const read = this.#file.read(bytes, 0, bytes.length, offset);
        this.#activeReads.add(read);
        let bytesRead;
        try { ({ bytesRead } = await read); }
        finally { this.#activeReads.delete(read); }
        if (!bytesRead) throw libraryError(502, 'The retained tuner data ended unexpectedly.');
        position += bytesRead;
        yield bytes.subarray(0, bytesRead);
      } else if (this.#finished) {
        if (this.#failure) throw this.#failure;
        return;
      } else await delay(50, undefined, { signal });
    }
  }

  close() {
    this.#controller.abort();
    return this.#closing ??= withCleanup(async () => {
      await this.#work;
      while (this.#activeReads.size) await Promise.allSettled([...this.#activeReads]);
    }, [() => this.#file?.close(),
      () => this.#filename && rm(this.#filename, { force: true, maxRetries: 4, retryDelay: 100 })], 'Retained tuner data failed to close.');
  }
}
