import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { failureProperty, operationFailure } from '../core/operation-failure.js';
import { checkAbort } from '../storage/errors.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { resolveRange, singleRange } from '../storage/range.js';
import type { FileHandle } from 'node:fs/promises';
import type { ByteRange, ClosedByteRange } from '../storage/range.js';

const fileFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
const missingCodes = new Set<unknown>(['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG']);
const missing = (error: unknown) => missingCodes.has(failureProperty(error, 'code'));
const unavailable = () => Object.assign(new Error('The cached HLS artifact was not found.'), { status: 404 });

export async function existingHlsCacheDirectory(directory?: string | null) {
  if (!directory) return null;
  try { return await realpath(directory); }
  catch (error) { if (missing(error)) return null; throw error; }
}

export function isLegacyHlsSegmentForPlaylist(playlistId: string, segmentId: string) {
  const prefix = ordinalIgnoreCaseKey(playlistId);
  const segment = ordinalIgnoreCaseKey(segmentId);
  if (!prefix || !segment.startsWith(prefix)) return false;
  const suffix = segment.slice(prefix.length);
  return suffix === '-1' || /^[0-9]+$/u.test(suffix);
}

export async function hasLegacyHlsPlaylist(directory: string | null | undefined, playlistId: string, extension: string, signal?: AbortSignal) {
  if (!directory) return false;
  const key = ordinalIgnoreCaseKey(playlistId);
  const targetExtension = ordinalIgnoreCaseKey(extension);
  const playlistExtension = ordinalIgnoreCaseKey('.m3u8');
  try {
    for await (const entry of await opendir(directory)) {
      checkAbort(signal);
      if (!entry.isFile()) continue;
      const rawExtension = path.extname(entry.name);
      const entryExtension = ordinalIgnoreCaseKey(rawExtension);
      const stem = entry.name.slice(0, entry.name.length - rawExtension.length);
      if (entryExtension === playlistExtension && ordinalIgnoreCaseKey(stem) === key) return true;
      if (entryExtension === targetExtension && isLegacyHlsSegmentForPlaylist(playlistId, stem)) return true;
    }
  } catch (error) { if (!missing(error)) throw error; }
  return false;
}

function readWindow(rangeHeader: string | undefined, ifRange: string | string[] | null | undefined, modified: Date, size: bigint):
  { window?: ClosedByteRange | null; unsatisfied?: boolean } {
  if (ifRange != null && Date.parse(String(ifRange)) !== Math.floor(modified.valueOf() / 1000) * 1000) return {};
  let range: ByteRange | undefined;
  try { range = singleRange(rangeHeader); }
  catch (error) {
    if (/^bytes\s*=\s*-0\s*$/iu.test(rangeHeader ?? '')) return { unsatisfied: true };
    const code = failureProperty(error, 'code');
    if (code !== 'not-supported' && code !== 'range-not-satisfiable') throw error;
  }
  if (!range) return {};
  try { return { window: resolveRange(range, size) }; }
  catch (error) { if (failureProperty(error, 'code') === 'range-not-satisfiable') return { unsatisfied: true }; throw error; }
}

async function* readBytes(handle: FileHandle, position: bigint, length: bigint, signal?: AbortSignal) {
  while (length > 0n) {
    checkAbort(signal);
    const buffer = Buffer.allocUnsafe(Number(length > 65536n ? 65536n : length));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (!bytesRead) break;
    position += BigInt(bytesRead);
    length -= BigInt(bytesRead);
    yield buffer.subarray(0, bytesRead);
  }
}

export async function openLegacyHlsArtifact(directory: string | null | undefined, name: string, { rangeHeader, ifRange, signal }: {
  rangeHeader?: string; ifRange?: string | string[] | null; signal?: AbortSignal;
}) {
  if (!directory) throw unavailable();
  checkAbort(signal);
  const filename = path.join(directory, name);
  let handle: FileHandle | undefined;
  try {
    const entry = await lstat(filename, { bigint: true });
    if (!entry.isFile()) throw unavailable();
    const file = await open(filename, fileFlags);
    handle = file;
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.dev !== entry.dev || info.ino !== entry.ino) throw unavailable();
    const modified = new Date(Number(info.mtimeMs));
    const { window, unsatisfied } = readWindow(rangeHeader, ifRange, modified, info.size);
    const length = unsatisfied ? 0n : window ? window.end - window.start + 1n : info.size;
    const headers: Record<string, string> = { 'Accept-Ranges': 'bytes', 'Content-Length': String(length) };
    if (unsatisfied) headers['Content-Range'] = `bytes */${info.size}`;
    if (window) headers['Content-Range'] = `bytes ${window.start}-${window.end}/${info.size}`;
    return { statusCode: unsatisfied ? 416 : window ? 206 : 200, modified: modified.toISOString(), headers,
      contentLength: length, stream: readBytes(file, window?.start ?? 0n, length, signal), close: () => file.close() };
  } catch (error) {
    const faults = [missing(error) ? unavailable() : error];
    try { await handle?.close(); } catch (error) { faults.push(error); }
    throw operationFailure(faults, 'Cached HLS file open and cleanup failed.');
  }
}
