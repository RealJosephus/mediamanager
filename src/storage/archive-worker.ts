import { parentPort, workerData } from 'node:worker_threads';
import { openSync, closeSync, readSync, unlinkSync, createReadStream } from 'node:fs';
import { createGunzip, createInflateRaw, crc32 } from 'node:zlib';
import { operationFailure, withCleanup } from '../core/operation-failure.js';
import { readArchiveBytes, readZipDirectory, zipEntryDataRange } from './zip-directory.js';
import { readDeflate64 } from './deflate64.js';
import { prepareRar4Entry, readRar4Directory } from './rar-entry.js';
import { archiveRecord } from './archive-contracts.js';
import { readProperty } from './property.js';
import type { ArchiveDirectoryMessage, ArchiveEntry, ArchiveWorkerData } from './archive-contracts.js';
import type { ArchiveCodec } from './resources/archive-codec.mjs';
import type { RarEntrySource } from './rar-entry.js';
import type { ZipDirectory } from './zip-directory.js';

function isWorkerData(value: unknown): value is ArchiveWorkerData {
  return archiveRecord(value) && typeof value.filename === 'string' && typeof value.size === 'number'
    && (value.zipOnly === undefined || typeof value.zipOnly === 'boolean')
    && (value.maxEntryBytes === undefined || typeof value.maxEntryBytes === 'number')
    && (value.maxEntries === undefined || typeof value.maxEntries === 'number');
}

const port = parentPort;
if (!port || !isWorkerData(workerData)) throw new TypeError('An archive decoder requires worker input.');
const { filename, size, zipOnly, maxEntryBytes = 128 * 1024 * 1024, maxEntries = 65536 } = workerData;
const fd = openSync(filename, 'r');
const sources = new Map<number, number>([[0, fd]]);
let codec: ArchiveCodec | undefined;
let entries: (ArchiveEntry & { ordinal: number })[] | undefined;
let zip: ZipDirectory | undefined;
let archiveFormat = 0, gzip = false, closed = false;
let sourceFailure: { error: unknown } | undefined;
async function loadCodec(): Promise<ArchiveCodec> {
  const createCodec = (await import('./resources/archive-codec.mjs')).default;
  return createCodec({ archiveRead(token, pointer, capacity, position) {
    if (sourceFailure) return -1;
    try {
      const source = sources.get(token);
      if (source === undefined) throw failure('The archive source is closed.');
      if (!codec) throw failure('The archive decoder is unavailable.');
      return readSync(source, codec.HEAPU8, pointer, capacity, position);
    } catch (error) {
      // libarchive must unwind its own call before the worker reports the filesystem failure.
      sourceFailure = { error };
      return -1;
    }
  } });
}
const failure = (message: string) => Object.assign(new Error(message), { code: 'invalid-archive' });
function checkSource(): void {
  if (sourceFailure) {
    const { error } = sourceFailure;
    sourceFailure = undefined;
    throw error;
  }
}
function check(codec: ArchiveCodec, status: number, state: number): number {
  checkSource();
  if (status < 0) throw failure(codec.UTF8ToString(codec._mm_error(state)) || 'Archive decoding failed.');
  return status;
}
function openCodec(codec: ArchiveCodec, source = { token: 0, size }, independentRar4 = false): number {
  const state = codec._mm_create(source.token, source.size, zipOnly ? 1 : 0);
  if (!state) throw failure('Cannot allocate an archive reader.');
  try {
    if (independentRar4) check(codec, codec._mm_rar4_independent(state), state);
    check(codec, codec._mm_open(state), state); return state;
  }
  catch (error) {
    try { freeCodec(codec, state); }
    catch (cleanup) { throw operationFailure([error, cleanup]); }
    throw error;
  }
}
function freeCodec(codec: ArchiveCodec, state: number): void {
  codec._mm_free(state);
  checkSource();
}
async function initialize(): Promise<ArchiveDirectoryMessage> {
  const signature = size >= 4 ? readArchiveBytes(fd, 0, 4, size).readUInt32LE(0) : 0;
  if (zipOnly || [0x04034b50, 0x06054b50, 0x08074b50].includes(signature)) {
    zip = readZipDirectory(fd, size, { unicodePath: !zipOnly, maxEntries }); entries = zip.entries;
  } else {
    const classicEntries = signature === 0x21726152 ? readRar4Directory(fd, size, { maxEntries }) : null;
    if (classicEntries) {
      entries = classicEntries; archiveFormat = 0xd0000;
    } else if ((signature & 0xffff) === 0x8b1f) {
      gzip = true;
      const header = readArchiveBytes(fd, 0, 10, size), flags = header[3];
      if (header[2] !== 8 || flags & 0xe0) throw failure('The GZip header is invalid.');
      let offset = 10;
      if (flags & 4) { const length = readArchiveBytes(fd, offset, 2, size).readUInt16LE(0); offset += 2 + length; }
      let key = null;
      if (flags & 8) {
        const maxGzipFilenameBytes = 65536;
        const chunks: Buffer[] = []; let ended = false, nameLength = 0;
        while (offset < size && !ended) {
          const block = readArchiveBytes(fd, offset, Math.min(4096, size - offset), size), end = block.indexOf(0);
          const slice = end < 0 ? block : block.subarray(0, end);
          nameLength += slice.length;
          if (nameLength > maxGzipFilenameBytes) throw failure('The GZip filename exceeds the maximum supported length.');
          chunks.push(slice);
          offset += end < 0 ? block.length : end + 1; ended = end >= 0;
        }
        if (!ended) throw failure('The GZip filename is truncated.');
        key = Buffer.concat(chunks, nameLength).toString('utf8');
      }
      entries = [{ key, size: readArchiveBytes(fd, size - 4, 4, size).readUInt32LE(0), isDirectory: false, ordinal: 0 }];
    } else {
      const decoder = codec = await loadCodec();
      const state = openCodec(decoder);
      entries = await withCleanup(() => {
        const directory: (ArchiveEntry & { ordinal: number })[] = [];
        while (check(decoder, decoder._mm_next(state), state) !== 1) {
          if (directory.length >= maxEntries) throw failure('The archive exceeds the maximum entry count.');
          archiveFormat = decoder._mm_format(state) & 0xff0000;
          const rawKey = decoder.UTF8ToString(decoder._mm_key(state));
          const key = archiveFormat === 0x100000 && process.platform === 'win32'
            ? rawKey.replaceAll('\\', '-').replaceAll('/', '\\') : rawKey;
          directory.push({ key, size: decoder._mm_size(state),
            isDirectory: Boolean(decoder._mm_directory(state)), ordinal: directory.length });
          check(decoder, decoder._mm_skip(state), state);
        }
        return directory;
      }, [() => freeCodec(decoder, state)]);
    }
  }
  return { entries: entries.map(({ key, size: length, isDirectory }) => ({ key, size: length, isDirectory })), comment: zip?.comment ?? Buffer.alloc(0) };
}
async function readEntry(ordinal: number, requestedMaxBytes?: number): Promise<Buffer<ArrayBuffer>> {
  const limit = typeof requestedMaxBytes === 'number' && Number.isSafeInteger(requestedMaxBytes) && requestedMaxBytes >= 0
    ? Math.min(maxEntryBytes, requestedMaxBytes) : maxEntryBytes;
  const entry = entries?.[ordinal];
  if (!entry) throw failure('The archive entry does not exist.');
  if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > limit) {
    throw failure('The archive entry size is outside the supported decoded range.');
  }
  if (archiveFormat === 0x100000 && entry.isDirectory && entry.size === 0) return Buffer.alloc(0);
  const zipEntry = zip?.entries[ordinal];
  if (zipOnly && (!zipEntry || ![0, 8, 9].includes(zipEntry.method))) throw failure('The ZIP compression method is unsupported.');
  if (gzip) {
    const source = createReadStream(filename);
    const stream = source.pipe(createGunzip()); source.on('error', error => stream.destroy(error));
    try {
      const chunks: Buffer[] = []; let total = 0;
      for await (const chunk of stream) {
        if (!Buffer.isBuffer(chunk)) throw failure('The GZip decoder returned a non-byte chunk.');
        total += chunk.length;
        if (total > limit) throw failure('The archive entry exceeds the maximum decoded size.');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, total);
    }
    finally { stream.destroy(); source.destroy(); }
  }
  if (zipEntry?.method === 9) {
    if (zipEntry.flags & 1) throw failure('The archive entry requires a password.');
    const range = zipEntryDataRange(fd, zipEntry, size);
    const bytes = readDeflate64(fd, range.start, zipEntry.compressedSize, entry.size, limit);
    if (crc32(bytes) !== zipEntry.crc32) throw failure('The ZIP entry checksum is invalid.');
    return bytes;
  }
  if (zipEntry && [0, 8].includes(zipEntry.method)) {
    if (zipEntry.flags & 1) throw failure('The archive entry requires a password.');
    const range = zipEntryDataRange(fd, zipEntry, size);
    if (!zipEntry.compressedSize) {
      if (entry.size) throw failure('The ZIP entry data is truncated.');
      if (zipEntry.crc32 !== 0) throw failure('The ZIP entry checksum is invalid.');
      return Buffer.alloc(0);
    }
    const source = createReadStream(filename, range);
    const stream = zipEntry.method === 8 ? source.pipe(createInflateRaw()) : source;
    if (stream !== source) source.on('error', error => stream.destroy(error));
    try {
      const chunks: Buffer[] = []; let total = 0;
      for await (const chunk of stream) {
        if (!Buffer.isBuffer(chunk)) throw failure('The ZIP decoder returned a non-byte chunk.');
        total += chunk.length;
        if (total > limit || total > entry.size) throw failure('The archive entry exceeds its declared or maximum size.');
        chunks.push(chunk);
      }
      if (total !== entry.size) throw failure('The archive entry ended before its declared length.');
      const bytes = Buffer.concat(chunks, total);
      if (crc32(bytes) !== zipEntry.crc32) throw failure('The ZIP entry checksum is invalid.');
      return bytes;
    } finally { stream.destroy(); source.destroy(); }
  }
  const decoder = codec ??= await loadCodec();
  let derived: RarEntrySource | null | undefined;
  let state: number | undefined, pointer: number | undefined;
  return withCleanup(() => {
    derived = prepareRar4Entry(fd, size, ordinal, filename + '.entry', { maxEntries });
    if (derived) sources.set(1, openSync(derived.filename, 'r'));
    state = openCodec(decoder, derived ? { token: 1, size: derived.size } : undefined, Boolean(derived));
    pointer = decoder._malloc(65536);
    if (!pointer) throw failure('Cannot allocate an archive read buffer.');
    let current = 0;
    while (check(decoder, decoder._mm_next(state), state) !== 1) {
      const selected = zipEntry ? decoder._mm_header_position(state) === zipEntry.localOffset : current === (derived ? 0 : ordinal);
      if (selected) {
        const chunks: Buffer[] = [];
        let offset = 0;
        while (true) {
          const count = check(decoder, decoder._mm_read(state, pointer, 65536), state);
          if (!count) {
            if (offset !== entry.size) throw failure('The archive entry ended before its declared length.');
            return offset === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, offset);
          }
          if (count > limit - offset || count > entry.size - offset) {
            throw failure('The archive entry exceeds its declared or maximum size.');
          }
          chunks.push(Buffer.from(decoder.HEAPU8.subarray(pointer, pointer + count)));
          offset += count;
        }
      }
      check(decoder, decoder._mm_skip(state), state); current++;
    }
    throw failure('The archive entry cannot be located.');
  }, [
    () => { if (pointer) decoder._free(pointer); },
    () => { if (state) freeCodec(decoder, state); },
    () => { const derivedFd = sources.get(1); sources.delete(1); if (derivedFd !== undefined) closeSync(derivedFd); },
    () => { if (derived) unlinkSync(derived.filename); },
  ]);
}
interface WorkerDiagnostic { name: unknown; message: unknown; code: unknown; errors?: WorkerDiagnostic[] }
function workerError(error: unknown): WorkerDiagnostic {
  const property = (key: string): unknown => readProperty(error, key);
  const diagnostic: WorkerDiagnostic = { name: property('name'), message: property('message'), code: property('code') };
  if (error instanceof AggregateError) diagnostic.errors = error.errors.map(workerError);
  return diagnostic;
}
let tail = Promise.resolve();
port.on('message', (message: unknown) => {
  const id = archiveRecord(message) ? message.id : undefined;
  const ordinal = archiveRecord(message) ? message.ordinal : undefined;
  const requestedMaxBytes = archiveRecord(message) && typeof message.maxBytes === 'number' ? message.maxBytes : undefined;
  tail = tail.then(async () => {
    try {
      if (closed) throw failure('The archive reader is closed.');
      if (typeof ordinal !== 'number') throw failure('The archive entry ordinal is invalid.');
      const bytes = await readEntry(ordinal, requestedMaxBytes);
      const result = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : Uint8Array.from(bytes);
      port.postMessage({ id, result }, [result.buffer]);
    }
    catch (error) { port.postMessage({ id, error: workerError(error) }); }
  });
});
process.on('exit', () => { if (!closed) { closed = true; for (const source of sources.values()) closeSync(source); sources.clear(); } });
try { port.postMessage({ id: 0, result: await initialize() }); }
catch (error) { port.postMessage({ id: 0, error: workerError(error) }); }
