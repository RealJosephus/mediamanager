import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { open, readdir, stat } from 'node:fs/promises';
import { failureProperty } from '../core/operation-failure.js';
import { nativeFileName } from '../library/native-path.js';

export const maximumClientLogBytes = 1_000_000;
export const maximumTotalClientLogBytes = 100 * 1024 * 1024;
const leaf = (value?: string | null) => {
  if (value == null || value === '') return null;
  const name = nativeFileName(value, { windows: process.platform === 'win32' });
  return !name || name === '.' || name === '..' ? null : name;
};
const statusError = (status: number, message: string) => Object.assign(new Error(message), { status });

interface ClientLogUpload {
  directory?: string | null;
  clientName?: string | null;
  clientVersion?: string | null;
  source: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>;
}

const directoryLocks = new Map<string, Promise<void>>();

async function withDirectoryLock<Result>(directory: string, work: () => Promise<Result>): Promise<Result> {
  const key = process.platform === 'win32' ? path.resolve(directory).toLowerCase() : path.resolve(directory);
  const previous = directoryLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => current, () => current);
  directoryLocks.set(key, tail);
  await previous.catch(() => {});
  try { return await work(); }
  finally {
    release();
    if (directoryLocks.get(key) === tail) directoryLocks.delete(key);
  }
}

/** Logs are instance infrastructure, independent of media/metadata mounts. */
export async function writeClientLog({ directory, clientName, clientVersion, source }: ClientLogUpload) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw statusError(503, 'Client log storage is unavailable.');
  const client = leaf(clientName) ?? 'unknown-client', version = leaf(clientVersion) ?? 'unknown-version';
  const timestamp = new Date().toISOString().replace(/\D/gu, '').slice(0, 14);
  const filename = `upload_${client}_${version}_${timestamp}_${randomUUID().replaceAll('-', '')}.log`;
  if (filename.includes('\0')) throw statusError(400, 'The client log filename contains a null character.');
  if (process.platform === 'win32' && /[<>:"|?*\x01-\x1f]/u.test(filename)) {
    throw statusError(400, 'The client log filename contains an invalid character.');
  }
  const destination = path.join(directory, filename), relative = path.relative(directory, destination);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw statusError(400, 'The client log filename is outside its log directory.');
  }
  return withDirectoryLock(directory, async () => {
    let existingTotal = 0;
    try {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isFile() || !/^upload_.*\.log$/u.test(entry.name)) continue;
        try {
          existingTotal += (await stat(path.join(directory, entry.name))).size;
          if (existingTotal >= maximumTotalClientLogBytes) {
            throw statusError(413, 'Client log directory storage quota exceeded.');
          }
        } catch (error) {
          if (failureProperty(error, 'status') === 413) throw error;
        }
      }
    } catch (error) {
      if (failureProperty(error, 'status') === 413) throw error;
      const code = failureProperty(error, 'code');
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
    let file;
    try { file = await open(destination, 'wx'); }
    catch (error) {
      const code = failureProperty(error, 'code');
      if (error != null && (code === 'ENOENT' || code === 'ENOTDIR')) Object.assign(error, { status: 404 });
      throw error;
    }
    let primary: unknown;
    let failed = false, bytes = 0;
    try {
      for await (const chunk of source) {
        bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
        // Like the native request-body limit, this fails while copying and
        // retains only bytes which were actually written before the failure.
        if (bytes > maximumClientLogBytes) throw new Error('The client log request body exceeds its configured limit.');
        if (existingTotal + bytes > maximumTotalClientLogBytes) throw statusError(413, 'Client log directory storage quota exceeded.');
        await file.writeFile(chunk);
      }
    } catch (error) { primary = error; failed = true; }
    try { await file.close(); }
    catch (error) {
      if (!failed) throw error;
      const fields = ['code', 'status', 'statusCode'] as const;
      const failure: AggregateError & Partial<Record<typeof fields[number], unknown>> =
        new AggregateError([primary, error], 'Client log upload and file close failed.', { cause: primary });
      for (const name of fields) {
        try { if (primary != null && Object.hasOwn(primary, name)) failure[name] = failureProperty(primary, name); }
        catch { /* Preserve both original reasons. */ }
      }
      throw failure;
    }
    if (failed) throw primary;
    return filename;
  });
}
