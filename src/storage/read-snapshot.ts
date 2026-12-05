import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { open, statfs, unlink } from 'node:fs/promises';
import path from 'node:path';
import { withCleanup } from '../core/operation-failure.js';
import { StorageError, checkAbort } from './errors.js';
import { resolveRange } from './range.js';
import type { ByteRange, ClosedByteRange, ExactInteger } from './range.js';

interface SnapshotInput {
  readonly size: bigint | null;
  verify?(): void | Promise<void>;
  readAt(position: bigint, buffer: Buffer): void | Promise<void>;
  close(): void | Promise<void>;
}

interface PinnedInput extends SnapshotInput {
  readonly size: bigint;
  readonly version?: string | null;
  available?: never;
  waitForEnd?: never;
}

interface SpoolingInput extends SnapshotInput {
  available(position: bigint, signal?: AbortSignal): Promise<bigint>;
  waitForEnd(signal?: AbortSignal): Promise<bigint>;
}

interface SourceRead {
  readonly stream: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  readonly contentLength?: ExactInteger | null;
  readonly version?: string | null;
  close(): void | Promise<void>;
}

interface SnapshotStorage {
  openReadSnapshot?(path: string, options: { signal?: AbortSignal }): Promise<PinnedInput | null | undefined>;
  openRead(path: string, options: { signal: AbortSignal; ifMatch?: string }): Promise<SourceRead>;
}

interface SnapshotRead {
  stream: AsyncIterable<Buffer>;
  version: string;
  totalSize: bigint | null;
  contentLength: bigint | null;
  range: ClosedByteRange | null;
  rangeHonored: boolean;
  close(): void;
}

interface ReadSnapshot {
  readonly size: bigint | null;
  readonly version: string;
  openRead(requested?: ByteRange | null, signal?: AbortSignal): Promise<SnapshotRead>;
  close(): void | Promise<void>;
}

const changed = () => new StorageError('version-changed', 'The media input changed during playback.');
const chunkSize = 65536n;
const maxSpoolPosition = BigInt(Number.MAX_SAFE_INTEGER);
const spoolFull = () => new StorageError('unavailable', 'The playback snapshot exceeds the available spool space.');

function snapshotRanges(input: PinnedInput | SpoolingInput): ReadSnapshot {
  return { get size() { return input.size; }, version: '"' + randomUUID() + '"', close: input.close,
    async openRead(requested, signal) {
      await input.verify?.();
      let size = input.size;
      if (size == null && input.available) {
        if (requested?.end != null) {
          await input.available(requested.end, signal);
          size = input.size;
        } else if (requested && requested.start !== 0n) {
          size = await input.waitForEnd(signal);
        }
      }
      const range = size != null ? resolveRange(requested, size) : requested?.end != null ? requested : null;
      const contentLength = range ? range.end - range.start + 1n : size == null ? null : 0n;
      async function* read() {
        let position = range?.start ?? 0n;
        while (contentLength == null || range && position <= range.end) {
          checkAbort(signal);
          const available = input.available ? await input.available(position, signal) : (size ?? input.size) - position;
          if (!available) return;
          const untilEnd = range ? range.end - position + 1n : available;
          const count = available < untilEnd ? available : untilEnd;
          const buffer = Buffer.allocUnsafe(Number(count > chunkSize ? chunkSize : count));
          await input.readAt(position, buffer);
          position += BigInt(buffer.length);
          yield buffer;
        }
      }
      return { stream: read(), version: this.version, totalSize: size, contentLength, range,
        rangeHonored: Boolean(requested && range), close() {} };
    } };
}

function readerWasCancelled(error: unknown, signal: AbortSignal): boolean {
  if (error === signal.reason) return true;
  if (error == null) return false;
  const reason = Object(error);
  if (Reflect.get(reason, 'name', error) === 'AbortError') return true;
  const code: unknown = Reflect.get(reason, 'code', error);
  return code === 'cancelled' || code === 'ABORT_ERR' || code === 'ERR_STREAM_PREMATURE_CLOSE';
}

// Pin a local descriptor when possible. For an unversioned remote object copy
// one GET into a seekable spool while FFmpeg consumes the bytes already copied.
export async function stageReadSnapshot(
  vfs: SnapshotStorage,
  sourcePath: string,
  info: { readonly version?: string | null; readonly ifMatch?: string | null },
  directory: string,
  signal?: AbortSignal
): Promise<ReadSnapshot> {
  const local = await vfs.openReadSnapshot?.(sourcePath, { signal });
  if (local) {
    if (info.version != null && local.version !== info.version) {
      return withCleanup(() => { throw changed(); }, [local.close], 'Playback snapshot changed before opening.');
    }
    return snapshotRanges(local);
  }
  const filename = path.join(directory, 'audio-input-' + randomUUID());
  const file = await open(filename, 'wx+', 0o600);
  const controller = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let source: SourceRead | undefined;
  let total: bigint | null;
  let capacity: bigint;
  try {
    const { bavail, bsize } = await statfs(directory, { bigint: true });
    const freeBytes = bavail * bsize;
    capacity = freeBytes < maxSpoolPosition ? freeBytes : maxSpoolPosition;
    source = await vfs.openRead(sourcePath, { signal: lifetime, ifMatch: info.ifMatch ?? undefined });
    if (info.version != null && source.version != null && source.version !== info.version) throw changed();
    total = source.contentLength == null ? null : BigInt(source.contentLength);
    if (total != null && total < 0n) throw new StorageError('invalid-response', 'The playback snapshot length is invalid.');
    if (capacity < 0n || total != null && total > capacity) throw spoolFull();
  } catch (error) {
    return withCleanup(() => { throw error; }, [() => source?.close(), () => file.close(), () => unlink(filename)], 'Playback snapshot source failed to open.');
  }
  const updates = new EventEmitter();
  const openedSource = source;
  let length = 0n, finished = false;
  let fault: { error: unknown; observed: boolean } | undefined;
  let closing: Promise<void> | undefined;
  let sourceClosing: Promise<void> | undefined;
  const closeSource = () => sourceClosing ??= Promise.resolve().then(() => openedSource.close());
  const writer = withCleanup(async () => {
    try {
      for await (const chunk of openedSource.stream) {
        checkAbort(lifetime);
        const nextLength = length + BigInt(chunk.byteLength);
        if (total != null && nextLength > total) throw new StorageError('invalid-response', 'The playback snapshot exceeds the upstream Content-Length.');
        if (nextLength > capacity) throw spoolFull();
        for (let offset = 0; offset < chunk.byteLength;) {
          const { bytesWritten } = await file.write(chunk, offset, chunk.byteLength - offset, Number(length));
          if (!bytesWritten) throw new StorageError('invalid-response', 'Writing the playback snapshot stalled.');
          offset += bytesWritten; length += BigInt(bytesWritten);
          updates.emit('change');
        }
      }
      checkAbort(lifetime);
      if (total != null && total !== length) throw changed();
    } catch (error) {
      const cancelled = readerWasCancelled(error, lifetime);
      if (!lifetime.aborted || !cancelled) throw error;
    }
  }, [closeSource], 'Playback snapshot source cleanup failed.').catch(error => { fault = { error, observed: false }; })
    .finally(() => { finished = true; updates.emit('change'); });
  const wait = async (position: bigint | null, waiterSignal?: AbortSignal) => {
    while (!finished && (position == null || position >= length)) {
      checkAbort(waiterSignal);
      await once(updates, 'change', { signal: waiterSignal });
    }
    if (fault) { fault.observed = true; throw fault.error; }
  };
  return snapshotRanges({
    get size() { return total ?? (finished ? length : null); },
    async waitForEnd(signal) { await wait(null, signal); return length; },
    async available(position, signal) { await wait(position, signal); return position < length ? length - position : 0n; },
    async readAt(position, buffer) {
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, position + BigInt(offset));
        if (!bytesRead) throw new StorageError('invalid-response', 'The private playback snapshot ended unexpectedly.');
        offset += bytesRead;
      }
    },
    close() {
      controller.abort();
      return closing ??= withCleanup(async () => {
        // Start closing the source to unblock its iterator. The writer owns the result.
        void closeSource().catch(() => {});
        await writer;
        if (fault && !fault.observed) throw fault.error;
      }, [() => file.close(), () => unlink(filename)], 'Playback snapshot cleanup failed.');
    },
  });
}
