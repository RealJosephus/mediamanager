import path from 'node:path';
import { once } from 'node:events';
import { BinaryResult } from '../http/binary-result.js';
import { HttpResult } from '../http/binding.js';
import { getMimeType } from '../http/mime-types.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { nativeDateFromUnixNanoseconds, wireDate } from '../users/native.js';
import { dateTicks } from '../library/records.js';
import { parseInvariantDateExact } from '../core/invariant-date-format.js';
import { clrTrim, clrWhitespace } from '../metadata/whitespace.js';
import { failureProperty, operationFailure } from '../core/operation-failure.js';
import { readProperty } from '../storage/property.js';
import type { OutgoingHttpHeader, ServerResponse } from 'node:http';
import type { BinaryRequest } from '../http/binary-result.js';
import type { StorageReadHandle } from '../storage/contracts.js';
import type { StorageFileStat, StorageFileSystem } from '../storage/files.js';

type FontFileSystem = Pick<StorageFileSystem, 'resolve' | 'stat' | 'readdir' | 'openRead'>;
interface FallbackFontOptions { FallbackFontPath: string | null; EnableFallbackFont: boolean }
interface FallbackFontsDependencies {
  fileSystem: FontFileSystem;
  getEncodingOptions(): FallbackFontOptions | PromiseLike<FallbackFontOptions>;
  localization?: { readonly context: { culture?: string | null } };
}
interface FontOperation { cleanupFailure?: unknown }
interface FontResource { Name: string; Size: bigint; DateCreated: string | null; DateModified: string | null }

const extensions = ['.woff', '.woff2', '.ttf', '.otf'];
const maximumBytes = 20n * 1024n * 1024n;
const pathApi = (value: string) => /^[A-Za-z]:[\\/]|^\\\\/u.test(value) ? path.win32 : path.posix;
const closedError = () => Object.assign(new Error('Fallback font access is closing.'), { code: 'closed', status: 503 });
const missingFiles = new Set<unknown>(['ENOENT', 'ENOTDIR', 'not-found', 'not-directory']);
const missingDirectories = new Set<unknown>(['ENOENT', 'ENOTDIR', 'invalid-path']);
const missingFile = (error: unknown) => missingFiles.has(failureProperty(error, 'code'));
const compare = (left: bigint, right: bigint) => left < right ? -1 : left > right ? 1 : 0;
const dateWhitespace = new RegExp(`[${clrWhitespace}]+`, 'gu');
const httpDateFormats = [
  ...['yyyy', 'yy'].flatMap(year => ['', 'ddd, '].flatMap(prefix => ['', " 'GMT'"].map(zone => `${prefix}d MMM ${year} H:m:s${zone}`))),
  "dddd, d-MMM-yy H:m:s 'GMT'", 'dddd, d-MMM-yy H:m:s', "ddd, d-MMM-yyyy H:m:s 'GMT'", 'ddd MMM d H:m:s yyyy',
  'ddd, d MMM yyyy H:m:s zzz', 'd MMM yyyy H:m:s zzz',
];
function httpDate(value: unknown) {
  if (typeof value !== 'string') return NaN;
  const text = clrTrim(value).replace(dateWhitespace, ' ').replace(/ *, */gu, ', ').replace(/ *: */gu, ':');
  for (const format of httpDateFormats) {
    const parsed = parseInvariantDateExact(text, format); if (parsed !== null) return Date.parse(parsed);
  }
  return NaN;
}
function cancelled(error: unknown, signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every((value: unknown) => cancelled(value, signal));
  const code = failureProperty(error, 'code');
  return error === signal.reason || failureProperty(error, 'name') === 'AbortError' || code === 'ABORT_ERR' || code === 'cancelled';
}
const failure = (errors: readonly unknown[]) => operationFailure(errors, 'Fallback font resources failed to close.');

function nanoseconds(stat: StorageFileStat, field: 'birthtimeNs' | 'mtimeNs') {
  const timestamp = readProperty(stat, field);
  if (typeof timestamp !== 'bigint') throw new TypeError('A bigint filesystem timestamp is required.');
  return timestamp;
}

/** The configured directory is an identity path resolved by storage plugins. */
export class FallbackFonts {
  #closed = false;
  #closing: Promise<void> | undefined;
  #lifetime = new AbortController();
  #operations = new Set<Promise<unknown>>();
  #responses = new Set<ServerResponse>();
  #closeFailures: unknown[] = [];

  declare readonly fileSystem: FontFileSystem;
  declare readonly getEncodingOptions: FallbackFontsDependencies['getEncodingOptions'];
  declare readonly localization?: FallbackFontsDependencies['localization'];

  constructor({ fileSystem, getEncodingOptions, localization }: FallbackFontsDependencies) {
    if (typeof getEncodingOptions !== 'function' || !fileSystem
      || (['resolve', 'stat', 'readdir', 'openRead'] as const).some(name => typeof fileSystem[name] !== 'function')) {
      throw new TypeError('Fallback fonts require mapped file access and a current encoding configuration getter.');
    }
    Object.assign(this, { fileSystem, getEncodingOptions, localization });
  }

  #run<Result>(signal: AbortSignal | undefined, operation: (signal: AbortSignal, state: FontOperation) => Promise<Result>) {
    if (this.#closed) return Promise.reject(closedError());
    const combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
    const operationState: FontOperation = {};
    const pending = Promise.resolve().then<Result>(async () => {
      try { combined.throwIfAborted(); return await operation(combined, operationState); }
      catch (error) {
        if (missingFile(error)) {
          const diagnostic: { status?: unknown } = Object(error);
          diagnostic.status ??= 404;
        }
        throw error;
      }
    });
    this.#operations.add(pending);
    const finished = (failed: boolean, error?: unknown) => {
      this.#operations.delete(pending);
      // Record each operation once. A cleanup failure remains observable at
      // owner close even if its HTTP response has already finished.
      if (Object.hasOwn(operationState, 'cleanupFailure')) this.#closeFailures.push(operationState.cleanupFailure);
      else if (this.#closed && failed && !cancelled(error, this.#lifetime.signal)) this.#closeFailures.push(error);
    };
    pending.then(() => finished(false), error => finished(true, error));
    return pending;
  }

  async #files(root: string, signal: AbortSignal) {
    // Establish an actual mapped backend before treating a missing directory
    // as Directory.Exists=false. Missing mappings and instances are failures.
    this.fileSystem.resolve(root);
    let directory;
    try { directory = await this.fileSystem.stat(root, { signal }); }
    catch (error) {
      // Directory.Exists also returns false for an impossible filename. The
      // mapping above must succeed before a backend path probe is classified.
      if (missingDirectories.has(failureProperty(error, 'code'))) return [];
      throw error;
    }
    signal.throwIfAborted();
    if (!directory.isDirectory()) return [];
    const entries = await this.fileSystem.readdir(root, { withFileTypes: true, signal });
    signal.throwIfAborted(); return entries.filter(entry => entry.isFile());
  }

  list({ signal }: { signal?: AbortSignal } = {}) {
    return this.#run(signal, async currentSignal => {
      const options = await this.getEncodingOptions(), root = options.FallbackFontPath;
      currentSignal.throwIfAborted();
      if (root === null || root === '') { options.EnableFallbackFont = false; return []; }
      const api = pathApi(root), files = await this.#files(root, currentSignal), fonts: FontResource[] = [];
      for (const entry of files) {
        const dot = entry.name.lastIndexOf('.'), suffix = dot < 0 || dot === entry.name.length - 1 ? '' : entry.name.slice(dot);
        if (!extensions.some(extension => ordinalIgnoreCaseEquals(extension, suffix))) continue;
        const info = await this.fileSystem.stat(api.join(root, entry.name), { bigint: true, signal: currentSignal });
        currentSignal.throwIfAborted();
        fonts.push({ Name: entry.name, Size: BigInt(info.size),
          DateCreated: wireDate(nativeDateFromUnixNanoseconds(nanoseconds(info, 'birthtimeNs'))),
          DateModified: wireDate(nativeDateFromUnixNanoseconds(nanoseconds(info, 'mtimeNs'))) });
      }
      const names = new Intl.Collator(this.localization?.context.culture ?? 'en-US');
      fonts.sort((left, right) => compare(left.Size, right.Size) || names.compare(left.Name, right.Name)
        || compare(dateTicks(right.DateModified), dateTicks(left.DateModified))
        || compare(dateTicks(right.DateCreated), dateTicks(left.DateCreated)));
      let size = 0n;
      const result = [];
      for (const font of fonts) { size += font.Size; if (size >= maximumBytes) break; result.push(font); }
      return result;
    });
  }

  file(name: string, { signal }: { signal?: AbortSignal } = {}) {
    return this.#run(signal, async currentSignal => {
      const options = await this.getEncodingOptions(), root = options.FallbackFontPath;
      currentSignal.throwIfAborted();
      if (root === null || root === '') { options.EnableFallbackFont = false; return new HttpResult(200); }
      const entries = await this.#files(root, currentSignal);
      const selected = entries.find(entry => ordinalIgnoreCaseEquals(entry.name, name));
      if (!selected || !extensions.some(extension => ordinalIgnoreCaseEquals(extension, pathApi(root).extname(selected.name)))) {
        return new HttpResult(200);
      }
      const filename = pathApi(root).join(root, selected.name);
      const info = await this.fileSystem.stat(filename, { bigint: true, signal: currentSignal });
      currentSignal.throwIfAborted();
      if ((typeof info.size === 'string' ? BigInt(info.size) : info.size) <= 0n) return new HttpResult(200);
      return new BinaryResult((request, response) => this.#run(signal, (active, operation) => this.#send(filename, request, response, active, operation)));
    });
  }

  async #send(filename: string, request: BinaryRequest, response: ServerResponse, active: AbortSignal, operation: FontOperation) {
    const controller = new AbortController(), abort = () => controller.abort();
    const signal = AbortSignal.any([active, controller.signal]);
    request.once('aborted', abort); response.once('close', abort); this.#responses.add(response);
    if (request.aborted || response.destroyed) controller.abort();
    const previousHeaders = new Map<string, OutgoingHttpHeader | undefined>();
    const setHeader = (name: string, value: OutgoingHttpHeader) => {
      const key = name.toLowerCase();
      if (!previousHeaders.has(key)) previousHeaders.set(key, response.getHeader(name));
      response.setHeader(name, value);
    };
    let handle: StorageReadHandle | undefined, failed = false, primary: unknown;
    try {
      signal.throwIfAborted();
      // PhysicalFile resolves its file information when the result executes.
      const info = await this.fileSystem.stat(filename, { bigint: true, signal });
      if (!info.isFile()) throw Object.assign(new Error('The fallback font is no longer a file.'), { code: 'ENOENT', status: 404 });
      const mtimeNs = nanoseconds(info, 'mtimeNs');
      const fraction = (mtimeNs % 1_000_000_000n + 1_000_000_000n) % 1_000_000_000n;
      const modified = Number((mtimeNs - fraction) / 1_000_000_000n) * 1000;
      setHeader('Last-Modified', new Date(modified).toUTCString());
      const since = httpDate(request.headers['if-modified-since']), unmodified = httpDate(request.headers['if-unmodified-since']);
      const now = Math.floor(Date.now() / 1000) * 1000;
      const validSince = Number.isFinite(since) && since <= now, validUnmodified = Number.isFinite(unmodified) && unmodified <= now;
      if (validUnmodified && modified > unmodified) {
        response.statusCode = 412; response.end(); return;
      }
      if (validSince && modified <= since && !validUnmodified) {
        response.statusCode = 304; response.end(); return;
      }
      setHeader('Content-Type', getMimeType(filename));
      setHeader('X-Content-Type-Options', 'nosniff');
      setHeader('Content-Length', String(info.size));
      if (request.method === 'HEAD') { response.end(); return; }
      handle = await this.fileSystem.openRead(filename, { signal });
      const length = typeof info.size === 'string' ? BigInt(info.size) : info.size;
      let written = 0n;
      for await (const chunk of handle.stream) {
        signal.throwIfAborted(); written += BigInt(chunk.byteLength);
        if (written > length) throw Object.assign(new Error('The fallback font exceeded its declared length.'), { code: 'invalid-response' });
        if (!response.write(chunk)) await once(response, 'drain', { signal });
      }
      if (written !== info.size) throw Object.assign(new Error('The fallback font ended before its declared length.'), { code: 'invalid-response' });
      response.end();
    } catch (error) {
      failed = true; primary = error;
      if (response.headersSent || cancelled(error, signal)) response.destroy();
      if (!cancelled(error, signal)) {
        // PhysicalFile keeps its length and timestamp if the selected file
        // disappears after the executor has set its headers.
        if (!response.headersSent && !missingFile(error)) for (const [name, value] of previousHeaders) {
          if (value === undefined) response.removeHeader(name); else response.setHeader(name, value);
        }
        throw error;
      }
    } finally {
      request.removeListener('aborted', abort); response.removeListener('close', abort); this.#responses.delete(response);
      try { await handle?.close(); }
      catch (cleanup) {
        operation.cleanupFailure = failed ? failure([primary, cleanup]) : cleanup;
        throw operation.cleanupFailure;
      }
    }
  }

  close() {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    const completion = Promise.withResolvers<void>(); this.#closing = completion.promise;
    this.#lifetime.abort(closedError());
    for (const response of this.#responses) response.destroy();
    void (async () => {
      while (this.#operations.size) {
        await Promise.allSettled([...this.#operations]);
      }
      if (this.#closeFailures.length) throw failure(this.#closeFailures);
    })().then(completion.resolve, completion.reject);
    return this.#closing;
  }
}
