import { constants } from 'node:fs';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { failureProperty, operationFailure } from '../core/operation-failure.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { nativeDateFromUnixNanoseconds, wireDate } from '../users/native.js';
import type { Dirent } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { StorageResponseHandle } from '../storage/contracts.js';

const missing = (error: unknown) => {
  const code = failureProperty(error, 'code');
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP';
};
const inaccessible = (error: unknown) => {
  const code = failureProperty(error, 'code');
  return code === 'EACCES' || code === 'EPERM';
};
const fileEntry = (entry: Dirent) => entry.isFile() || entry.isSymbolicLink();
const withinRealRoot = (root: string, target: string) => {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return target.length > prefix.length && target.startsWith(prefix);
};
function createCollator(culture?: string | null) {
  try { return new Intl.Collator(culture || 'en-US').compare; }
  catch { return new Intl.Collator('en-US').compare; }
}

async function entries(directory: string) {
  try { return await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if (missing(error) || inaccessible(error)) return [];
    throw error;
  }
}

export async function getServerLogs(directory?: string | null, culture?: string | null, signal?: AbortSignal) {
  if (!directory) return [];
  const result = [];
  let rootReal;
  try { rootReal = await realpath(directory); }
  catch (error) { if (missing(error) || inaccessible(error)) return []; throw error; }
  for (const entry of await entries(directory)) {
    signal?.throwIfAborted();
    if (!fileEntry(entry) || !/\.(?:txt|log)$/iu.test(entry.name)) continue;
    const filename = path.join(directory, entry.name);
    let info;
    try {
      const targetReal = await realpath(filename);
      if (!withinRealRoot(rootReal, targetReal)) continue;
      info = await stat(targetReal, { bigint: true });
    } catch (error) { if (missing(error) || inaccessible(error)) continue; throw error; }
    if (!info.isFile()) continue;
    const created = process.platform === 'linux' ? (info.mtimeNs < info.ctimeNs ? info.mtimeNs : info.ctimeNs) : info.birthtimeNs;
    result.push({ Name: entry.name, Size: info.size, DateCreated: nativeDateFromUnixNanoseconds(created),
      DateModified: nativeDateFromUnixNanoseconds(info.mtimeNs) });
  }
  const compare = createCollator(culture);
  result.sort((a, b) => b.DateModified.localeCompare(a.DateModified, 'en')
    || b.DateCreated.localeCompare(a.DateCreated, 'en') || compare(a.Name, b.Name));
  return result.map(log => ({ ...log, DateCreated: wireDate(log.DateCreated), DateModified: wireDate(log.DateModified) }));
}

interface SelectedServerLog {
  filename: string;
  dev: bigint;
  ino: bigint;
}

export async function selectServerLog(directory: string | null | undefined, name: string): Promise<SelectedServerLog | null> {
  if (!directory) return null;
  let rootReal;
  try { rootReal = await realpath(directory); }
  catch (error) { if (missing(error) || inaccessible(error)) return null; throw error; }
  for (const entry of await entries(directory)) {
    if (!fileEntry(entry) || !ordinalIgnoreCaseEquals(entry.name, name)) continue;
    const filename = path.join(directory, entry.name);
    try {
      const targetReal = await realpath(filename);
      if (!withinRealRoot(rootReal, targetReal)) continue;
      const info = await stat(targetReal, { bigint: true });
      if (info.isFile() && await realpath(filename) === targetReal) return { filename: targetReal, dev: info.dev, ino: info.ino };
    } catch (error) { if (!missing(error) && !inaccessible(error)) throw error; }
  }
  return null;
}

export async function findServerLog(directory: string | null | undefined, name: string) {
  return (await selectServerLog(directory, name))?.filename ?? null;
}

export async function openServerLog(selected: SelectedServerLog | string, { signal }: { signal?: AbortSignal } = {}): Promise<StorageResponseHandle> {
  const faults: unknown[] = [];
  let handle: FileHandle | undefined;
  try {
    const filename = typeof selected === 'string' ? await realpath(selected) : selected.filename;
    const file = await open(filename, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    handle = file;
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || (typeof selected !== 'string' && (info.dev !== selected.dev || info.ino !== selected.ino))) {
      throw Object.assign(new Error('Log file not found.'), { status: 404 });
    }
    const stream = async function* () {
      let remaining = info.size;
      while (remaining > 0n) {
        signal?.throwIfAborted();
        const buffer = Buffer.allocUnsafe(Number(remaining > 65536n ? 65536n : remaining));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        remaining -= BigInt(bytesRead);
        yield buffer.subarray(0, bytesRead);
      }
    };
    return { statusCode: 200, headers: { 'Content-Length': String(info.size) },
      contentLength: info.size, stream: stream(), close: () => file.close() };
  } catch (error) {
    const status = missing(error) || inaccessible(error) ? 404 : failureProperty(error, 'status') ?? 500;
    faults.push(error == null ? error : Object.assign(error, { status }));
  }
  try { await handle?.close(); } catch (error) { faults.push(error); }
  throw operationFailure(faults, 'Server log open and cleanup failed.');
}
