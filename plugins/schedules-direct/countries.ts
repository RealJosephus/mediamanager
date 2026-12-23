import path from 'node:path';
import * as fs from 'node:fs/promises';
import { decodeNativeText } from '@mediamanager/plugin-sdk/core/native-text';
import { parseInvariantDate } from '@mediamanager/plugin-sdk/core/invariant-date-parse';
import { fields } from './response.js';
import { clrTrim } from '@mediamanager/plugin-sdk/metadata/whitespace';

const countryUrl = 'https://json.schedulesdirect.org/20141201/available/countries';
const nativeResponseArrayBuffer = typeof Response === 'function' ? new Response().arrayBuffer : null;
const cacheMilliseconds = 7 * 86400000;
const ioCodes: ReadonlySet<unknown> = new Set(['EIO', 'ENOENT', 'ENOTDIR', 'EMFILE', 'ENFILE', 'EBUSY', 'ENOSPC', 'EEXIST', 'ENAMETOOLONG', 'EROFS', 'EFBIG', 'EINVAL']);
const io = (error: unknown) => ioCodes.has(fields(error).code);
const unavailable = () => Object.assign(new Error('Live TV country discovery has closed.'), { status: 503 });

function httpFailure(reason: unknown) {
  const detail = (key: string) => fields(reason)[key];
  const error = new Error(`${detail('message') ?? 'The country discovery HTTP request failed.'}`, { cause: reason });
  return Object.assign(error,
    Object.fromEntries(['code', 'statusCode', 'errors'].filter(key => detail(key) !== undefined).map(key => [key, detail(key)])),
    { status: 500 }, detail('httpStatus') != null || detail('status') != null && detail('status') !== 500
      ? { httpStatus: detail('httpStatus') ?? detail('status') } : {});
}

function operationFailure(errors: readonly unknown[]): unknown {
  if (errors.length === 1) return errors[0];
  const primary = errors[0], detail = (key: string) => fields(primary)[key];
  const failure = new AggregateError(errors, `${detail('message') ?? 'Country cache cleanup failed.'}`, { cause: primary });
  return Object.assign(failure, Object.fromEntries(['code', 'status', 'statusCode']
    .filter(key => detail(key) !== undefined).map(key => [key, detail(key)])));
}

type Timestamp = Date | string | number;

function day(value: Timestamp, utc = true) {
  const date = new Date(value);
  return utc ? date.toISOString().slice(0, 10) : `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

const imageKey = (url: string) => url.replace(/^.*?\/image\//iu, '').split(/[?#]/u, 1)[0];
export function isSchedulesDirectUrl(url: unknown) {
  if (typeof url !== 'string' || !url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.replace(/\.+$/u, '').toLowerCase();
    return host === 'schedulesdirect.org' || host.endsWith('.schedulesdirect.org');
  } catch {
    return false;
  }
}

export function schedulesDirectArtworkUrl(value: string | URL | null | undefined) {
  if (value == null) return null;
  try {
    const url = new URL(value);
    return url.origin === 'https://json.schedulesdirect.org' && !url.username && !url.password
      && url.pathname.startsWith('/20141201/image/') ? url : null;
  } catch { return null; }
}

export function removeSchedulesDirectArtworkToken<Value extends string | URL | null | undefined>(value: Value): string | Value {
  const url = schedulesDirectArtworkUrl(value);
  if (!url) return value;
  for (const name of [...url.searchParams.keys()]) if (name.toLowerCase() === 'token') url.searchParams.delete(name);
  return url.href;
}

interface CountryFileSystem {
  stat(filename: string): Promise<{ isDirectory(): boolean; mtimeMs: number | bigint }>;
  readFile(filename: string): Promise<Uint8Array>;
  open(filename: string, mode: 'w' | 'a'): Promise<{ writeFile(bytes: string | Uint8Array): Promise<unknown>; close(): Promise<unknown> }>;
  mkdir(directory: string, options: { recursive: true }): Promise<unknown>;
  unlink(filename: string): Promise<unknown>;
  writeFile(filename: string, text: string): Promise<unknown>;
}

interface CountryResponse {
  ok: boolean;
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  body?: { cancel(): Promise<unknown> } | null;
}

type CountryFetch = (url: string | URL, options: { signal: AbortSignal; headers: Record<string, string> }) => Promise<CountryResponse>;

interface CountriesOptions {
  cachePath: string;
  fileSystem?: CountryFileSystem;
  fetch?: CountryFetch;
  now?: () => Timestamp;
  url?: string | URL;
  timeoutMs?: number;
  userAgent?: string;
  onError?(error: unknown): unknown;
}

/** Shared Schedules Direct country cache and per-image admission state. */
export class LiveTvCountriesClient {
  #cache: Buffer | undefined;
  #httpLifetime = new AbortController();
  #closed = false;
  #closing: Promise<void> | undefined;
  #work = new Set<Promise<void>>();
  #initialization: Promise<void> | undefined;
  #imageLimitDate: string | null = null;
  #metadataInitialization: Promise<void> | undefined;
  #metadataLimitDate: string | null = null;
  #tokenGeneration = 0;
  #rejectedImages: Promise<Set<string>> | undefined;
  #consecutiveFailures = 0;
  #rejectionWrite = Promise.resolve();

  declare fileSystem: CountryFileSystem;
  declare fetch: CountryFetch;
  declare now: () => Timestamp;
  declare url: string | URL;
  declare timeoutMs: number;
  declare userAgent: string | undefined;
  declare onError: (error: unknown) => unknown;
  declare pathOptions: CountriesOptions;

  constructor(options: CountriesOptions);
  constructor(options: Partial<CountriesOptions> = {}) {
    const { cachePath, fileSystem = fs, fetch = globalThis.fetch, now = () => new Date(), url = countryUrl,
      timeoutMs = 100000, userAgent, onError = () => {} } = options;
    if (typeof cachePath !== 'string' || !cachePath || typeof fileSystem?.stat !== 'function'
      || typeof fileSystem?.readFile !== 'function' || typeof fileSystem?.open !== 'function'
      || typeof fileSystem?.mkdir !== 'function' || typeof fileSystem?.unlink !== 'function'
      || typeof fetch !== 'function' || typeof now !== 'function' || !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647
      || userAgent !== undefined && typeof userAgent !== 'string') throw new TypeError('Country discovery requires its instance cache, filesystem, HTTP client and clock.');
    Object.assign(this, { fileSystem, fetch, now, url, timeoutMs, userAgent, onError, pathOptions: options });
  }
  get cachePath() { return this.pathOptions.cachePath; }
  get tokenGeneration() { return this.#tokenGeneration; }

  #admit<Result>(operation: () => Promise<Result>): Promise<Result> {
    if (this.#closed) return Promise.reject(unavailable());
    const completion = Promise.withResolvers<void>(); this.#work.add(completion.promise);
    return (async () => {
      try { return await operation(); }
      finally { this.#work.delete(completion.promise); completion.resolve(); }
    })();
  }

  initialize() { return this.#admit(() => this.#initialize()); }
  #initialize() {
    return this.#initialization ??= this.#loadDailyLimitDate().then(value => { this.#imageLimitDate = value; })
      .catch(error => { this.#initialization = undefined; throw error; });
  }
  async #exists(filename: string) {
    try { return !(await this.fileSystem.stat(filename)).isDirectory(); }
    catch { return false; }
  }
  async #tryDelete(filename: string) {
    try { await this.fileSystem.unlink(filename); }
    catch (error) { if (!io(error)) throw error; }
  }
  async #loadDailyLimitDate(name = 'sd-image-limit.txt') {
    const filename = path.join(this.cachePath, name);
    if (!await this.#exists(filename)) return null;
    try {
      const text = clrTrim(decodeNativeText(await this.fileSystem.readFile(filename)));
      const parsed = parseInvariantDate(text, { now: new Date(this.now()) });
      if (parsed !== null) {
        // RoundtripKind preserves a Z DateTime as UTC; explicit offsets and
        // unspecified dates are local DateTime wall values before DateOnly.
        const date = day(parsed, /Z$/iu.test(text.replace(/\0+$/gu, '')));
        if (date < day(this.now())) { await this.fileSystem.unlink(filename); return null; }
        return date;
      }
    } catch (error) { if (!io(error)) throw error; await this.#tryDelete(filename); }
    return null;
  }

  async #limitActive(metadata: boolean) {
    if (metadata) {
      await (this.#metadataInitialization ??= this.#loadDailyLimitDate('sd-metadata-limit.txt')
        .then(date => { this.#metadataLimitDate = date; })
        .catch(error => { this.#metadataInitialization = undefined; throw error; }));
    } else await this.#initialize();
    const date = metadata ? this.#metadataLimitDate : this.#imageLimitDate;
    if (date === null) return false;
    if (date >= day(this.now())) return true;
    if (metadata) this.#metadataLimitDate = null;
    else { this.#imageLimitDate = null; this.#consecutiveFailures = 0; }
    await this.#tryDelete(path.join(this.cachePath, metadata ? 'sd-metadata-limit.txt' : 'sd-image-limit.txt'));
    return false;
  }
  isImageDailyLimitActive() { return this.#admit(() => this.#limitActive(false)); }
  isMetadataDailyLimitActive() { return this.#admit(() => this.#limitActive(true)); }

  async #imageKeys() {
    return this.#rejectedImages ??= (async () => {
      const keys = new Set<string>(), cutoff = day(new Date(this.now()).getTime() - 30 * 86400000);
      const file = path.join(this.cachePath, 'sd-rejected-images.txt');
      if (await this.#exists(file)) {
        const lines = decodeNativeText(await this.fileSystem.readFile(file)).split(/\r?\n/u);
        for (const line of lines) {
          const match = /^(\d{4}-\d{2}-\d{2})\t(.+)$/u.exec(line);
          if (match && match[1] >= cutoff && keys.size < 10000) keys.add(match[2]);
        }
      }
      return keys;
    })().catch(error => { this.#rejectedImages = undefined; throw error; });
  }
  canDownloadImage(url: string) {
    return this.#admit(async () => !isSchedulesDirectUrl(url) || !await this.#limitActive(false)
      && !(await this.#imageKeys()).has(imageKey(url)));
  }
  async #markLimit(metadata: boolean) {
    await this.#limitActive(metadata);
    const stamp = new Date(this.now());
    if (metadata) this.#metadataLimitDate = day(stamp);
    else this.#imageLimitDate = day(stamp);
    try {
      await this.fileSystem.mkdir(this.cachePath, { recursive: true });
      await this.fileSystem.writeFile(path.join(this.cachePath, metadata ? 'sd-metadata-limit.txt' : 'sd-image-limit.txt'), stamp.toISOString());
    } catch (error) { if (!io(error)) throw error; }
  }
  markImageLimit() { return this.#admit(() => this.#markLimit(false)); }
  markMetadataLimit() { return this.#admit(() => this.#markLimit(true)); }
  reportImageSuccess(url: string) { if (isSchedulesDirectUrl(url)) this.#consecutiveFailures = 0; }
  reportImageFailure(url: string, error: unknown) {
    return this.#admit(async () => {
      if (!isSchedulesDirectUrl(url)) return false;
      if (error == null) throw new TypeError(`Cannot read properties of ${error} (reading 'sdCode')`);
      const code = fields(error).sdCode;
      if (code == null) {
        if (++this.#consecutiveFailures === 10) await this.#markLimit(false);
        return false;
      }
      this.#consecutiveFailures = 0;
      if (typeof code !== 'number') return false;
      if ([1004, 1010, 4006].includes(code)) this.#tokenGeneration++;
      if ([4009, 4010].includes(code)) await this.#markLimit(true);
      if ([4009, 4010, 5002, 5003, 5004].includes(code)) await this.#markLimit(false);
      if (code === 5000) {
        const keys = await this.#imageKeys(), key = imageKey(url);
        if (key && !/[\r\n\t]/u.test(key) && keys.size < 10000 && !keys.has(key)) {
          keys.add(key);
          const file = path.join(this.cachePath, 'sd-rejected-images.txt');
          const write = this.#rejectionWrite.then(async () => {
            await this.fileSystem.mkdir(this.cachePath, { recursive: true });
            const line = day(this.now()) + '\t' + key + '\n';
            const handle = await this.fileSystem.open(file, 'a');
            try { await handle.writeFile(line); } finally { await handle.close(); }
          });
          this.#rejectionWrite = write.catch(writeError => {
            try { void Promise.resolve(this.onError?.(writeError)).catch(() => {}); } catch { /* Diagnostics cannot replace failure classification. */ }
          });
          await this.#rejectionWrite;
        }
      }
      return [1004, 1010, 4006, 5000, 5004].includes(code);
    });
  }

  getCountries(signal?: AbortSignal) {
    return this.#admit(async () => {
      signal?.throwIfAborted();
      await this.#initialize();
      return this.#getCountries(signal);
    });
  }

  async #getCountries(caller?: AbortSignal) {
    caller?.throwIfAborted();
    if (this.#cache !== undefined) return Buffer.from(this.#cache);
    const filename = path.join(this.cachePath, 'sd-countries.json');
    // File.Exists suppresses filesystem observation errors and excludes dirs.
    const exists = await this.#exists(filename);
    if (exists) {
      let modified;
      try { modified = (await this.fileSystem.stat(filename)).mtimeMs; }
      catch (error) {
        const code = fields(error).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
        modified = Date.parse('1601-01-01T00:00:00Z');
      }
      const now = new Date(this.now()).getTime();
      if (typeof modified === 'bigint') throw new TypeError('Cannot mix BigInt and other types, use explicit conversions');
      if (now - modified < cacheMilliseconds) {
        try {
          const bytes = await this.fileSystem.readFile(filename);
          this.#cache = Buffer.from(bytes); return Buffer.from(this.#cache);
        } catch (error) {
          if (!io(error)) throw error;
          await this.#tryDelete(filename);
        }
      }
    }
    let response: CountryResponse | undefined, bytes: Buffer; const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new DOMException('The HTTP client request timed out.', 'TimeoutError')), this.timeoutMs); timer.unref?.();
    try {
      const signal = AbortSignal.any([timeout.signal, this.#httpLifetime.signal, ...caller ? [caller] : []]);
      signal.throwIfAborted();
      response = await this.fetch(this.url, { signal, headers: { Accept: 'application/json; q=1.0, application/xml; q=0.9, */*; q=0.8',
        ...(this.userAgent ? { 'User-Agent': this.userAgent } : {}) } });
      // Default HttpClient.GetAsync buffers content before EnsureSuccessStatusCode.
      const maxCountryBytes = 16 * 1024 * 1024;
      const body = response.body as AsyncIterable<Uint8Array> | null | undefined;
      const standardArrayBuffer = nativeResponseArrayBuffer !== null && response.arrayBuffer === nativeResponseArrayBuffer;
      if (standardArrayBuffer && body && typeof (body as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function') {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of body) {
          signal.throwIfAborted();
          const buf = Buffer.from(chunk);
          total += buf.byteLength;
          if (total > maxCountryBytes) {
            throw Object.assign(new Error(`Country list response exceeded ${maxCountryBytes} bytes.`), { code: 'response-too-large', status: 502 });
          }
          chunks.push(buf);
        }
        bytes = Buffer.concat(chunks, total);
      } else {
        bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.byteLength > maxCountryBytes) {
          throw Object.assign(new Error(`Country list response exceeded ${maxCountryBytes} bytes.`), { code: 'response-too-large', status: 502 });
        }
      }
      signal.throwIfAborted();
      if (!response.ok) throw Object.assign(new Error(`Response status code does not indicate success: ${response.status}.`),
        { code: 'http-error', httpStatus: response.status, status: 500 });
    } catch (error) {
      this.#httpLifetime.signal.throwIfAborted();
      caller?.throwIfAborted();
      throw httpFailure(error);
    } finally { clearTimeout(timer); await response?.body?.cancel().catch(() => {}); }
    await this.fileSystem.mkdir(path.dirname(filename), { recursive: true });
    // Match File.WriteAllBytesAsync: create/truncate before the async write,
    // and do not publish memory bytes until both write and disposal succeed.
    const file = await this.fileSystem.open(filename, 'w'), errors: unknown[] = [];
    try { await file.writeFile(bytes); }
    catch (error) { errors.push(error); }
    try { await file.close(); } catch (error) { errors.push(error); }
    if (errors.length) throw operationFailure(errors);
    this.#cache = bytes; return Buffer.from(bytes);
  }

  close() {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#httpLifetime.abort(unavailable());
    return this.#closing = (async () => { while (this.#work.size) await Promise.allSettled([...this.#work]); })();
  }
}
