import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { ReadableStreamReadResult } from 'node:stream/web';
import { StorageError, checkAbort, requireCapability, waitForStorageRead } from '@mediamanager/plugin-sdk/storage/errors';
import { baseName, normalizePath, parentPath, validateName } from '@mediamanager/plugin-sdk/storage/paths';
import { isMultipartResponse, isTransformedResponse, normalizeRange, parseContentRange, rangeHeader, resolveRange, unsignedInteger } from '@mediamanager/plugin-sdk/storage/range';
import { approveOutboundDestination, fetchApprovedDestination } from '@mediamanager/plugin-sdk/metadata/outbound-fetch';
import type {
  AdapterListOptions, StorageAdapter, StorageCapabilities, StorageDeleteOptions, StorageDirectoryEntry,
  StorageDirectoryPage, StorageMkdirOptions, StorageReadHandle, StorageReadOptions, StorageRenameOptions,
  StorageFetchRequest, StorageRequest, StorageStreamSource, StorageWriteData, StorageWriteOptions, StorageWriteResult
} from '@mediamanager/plugin-sdk/storage/contracts';
import type { ClosedByteRange } from '@mediamanager/plugin-sdk/storage/range';

export interface AListConfiguration {
  baseUrl: string | URL;
  credentialRef?: string | null;
  password?: string | null;
  timeoutMs?: number | null;
  pageSize?: number | null;
  maxJsonBytes?: number | null;
  capabilities?: unknown;
}

export interface AListAdapterOptions {
  resolveCredential?(reference: string, options: { signal: AbortSignal }): unknown;
  fetch?(input: string | URL | Request, init?: StorageFetchRequest): Promise<Response>;
}

interface AListScope {
  done: Promise<unknown[]>;
  cleanupErrors: unknown[];
  signal: AbortSignal;
  abort(): void;
  progress(): void;
  error(error: unknown): StorageError;
  dispose(): void;
}

interface AListRequest {
  scope?: AListScope;
  headers?: ConstructorParameters<typeof Headers>[0];
  method?: string;
  body?: StorageFetchRequest['body'];
}

type AListOperation = 'get' | 'list' | 'read' | 'put' | 'mkdir' | 'remove' | 'rename';
type AListReadOptions = Omit<StorageReadOptions, 'ifRange'> & { ifRange?: string };
type UploadIterator = Iterator<unknown, unknown> | AsyncIterator<unknown, unknown>;

const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const blockedDownloadHosts = new Set(['169.254.169.254', '169.254.170.2', 'fd00:ec2::254', 'metadata.google.internal']);
const configurableCapabilities = Object.freeze(['create', 'replace', 'mkdir', 'delete', 'rename']);

function writableCapabilities(value: unknown): Record<string, boolean> {
  if (value === undefined) value = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(name => !configurableCapabilities.includes(name))) {
    throw new TypeError('AList capabilities contain unsupported fields.');
  }
  for (const enabled of Object.values(value)) if (typeof enabled !== 'boolean') throw new TypeError('AList capability values must be boolean.');
  const declarations: Readonly<Record<string, unknown>> = Object(value);
  return Object.fromEntries(configurableCapabilities.map(name => [name, declarations[name] === true]));
}

function safeUrl(value: string | URL, base?: URL): URL {
  let url: URL;
  try { url = new URL(value, base); }
  catch { throw new StorageError('invalid-response', 'The backend supplied an invalid download URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new StorageError('invalid-response', 'The backend supplied an unsupported download URL.');
  }
  return url;
}

function downloadExpiry(url: URL): number | undefined {
  const parameters = new Map(Array.from(url.searchParams, ([name, value]) => [name.toLowerCase(), value] as const));
  const alist = /^[\w+/-]+={0,2}:(\d{10})$/u.exec(parameters.get('sign') ?? '');
  if (alist && parameters.size === 1) return Number(alist[1]) * 1000;
  const date = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u.exec(parameters.get('x-amz-date') ?? '');
  const ttl = Number(parameters.get('x-amz-expires'));
  if (date && parameters.has('x-amz-signature') && Number.isSafeInteger(ttl) && ttl > 0) {
    return Date.parse(`${date[1]}-${date[2]}-${date[3]}T${date[4]}:${date[5]}:${date[6]}Z`) + ttl * 1000;
  }
}

const statusCodes: Readonly<Record<number, string | undefined>> = {
  401: 'authentication-required', 403: 'permission-denied', 404: 'not-found',
  405: 'not-supported', 408: 'timeout', 409: 'version-changed', 412: 'version-changed',
  416: 'range-not-satisfiable', 429: 'rate-limited', 501: 'not-supported', 504: 'timeout'
};

function statusError(status: number, operation: AListOperation, retryAfter: string | null = null, message = ''): StorageError {
  let code = statusCodes[status] ?? 'unavailable';
  // FsStream and FsRename report destination conflicts with a code-403 envelope.
  if (status === 403 && (operation === 'put' && message === 'file exists' ||
    operation === 'rename' && /^file \[.*\] exists$/su.test(message))) code = 'already-exists';
  // AList wraps typed Go errors into a code-500 envelope. Only known terminal errors are classified.
  if (status === 500) {
    if (/(?:^|: )object not found$/u.test(message)) code = 'not-found';
    else if (/(?:^|: )not a folder$/u.test(message)) code = 'not-directory';
    else if (/(?:^|: )not a file$/u.test(message)) code = 'is-directory';
    else if (/(?:^|: )permission denied$/u.test(message)) code = 'permission-denied';
  }
  return new StorageError(code, `The AList ${operation} operation failed.`, { status, operation, retryAfter });
}

function parseJsonExact(text: string): unknown {
  try {
    return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
      if (typeof value === 'number' && context?.source && /^-?\d+$/u.test(context.source) && !Number.isSafeInteger(value)) {
        return BigInt(context.source);
      }
      return value;
    });
  } catch { throw new StorageError('invalid-response', 'AList returned malformed JSON.'); }
}

function objectInfo(value: unknown): StorageDirectoryEntry {
  const info: Readonly<Record<string, unknown>> = Object(value);
  if (!value || typeof info.name !== 'string' || typeof info.is_dir !== 'boolean') {
    throw new StorageError('invalid-response', 'AList returned invalid object metadata.');
  }
  // Root responses may use an empty name. Directory pages validate nonempty names separately.
  if (info.name) validateName(info.name);
  let size: bigint | null = null;
  if (!info.is_dir && info.size != null) {
    try { size = unsignedInteger(info.size, 'object size'); }
    catch { throw new StorageError('invalid-response', 'AList returned an invalid object size.'); }
  }
  return { name: info.name, kind: info.is_dir ? 'directory' : 'file', size,
    modified: typeof info.modified === 'string' ? info.modified : null,
    created: typeof info.created === 'string' ? info.created : null,
    version: null, sizeReliability: 'reported', versionReliability: 'unavailable' };
}

function lengthHeader(value: string | null): bigint | null {
  if (value === null) return null;
  if (!/^\d+$/u.test(value)) throw new StorageError('invalid-response', 'The backend returned an invalid content length.');
  return BigInt(value);
}

const sourceFailure = (reason: unknown, message: string): StorageError => reason instanceof StorageError ? reason
  : Object.assign(new StorageError('unavailable', message), { cause: reason });
const diagnostic = (error: unknown, key: string): unknown => {
  try {
    if (error == null) return undefined;
    const record: Readonly<Record<string, unknown>> = Object(error);
    return record[key];
  } catch { return undefined; }
};
function combinedFailure(errors: readonly unknown[]): unknown {
  if (errors.length === 1) return errors[0];
  const primary = errors[0];
  const primaryCode = diagnostic(primary, 'code');
  const code = typeof primaryCode === 'string' ? primaryCode : 'unavailable';
  const message = diagnostic(primary, 'message');
  const text = typeof message === 'string' ? message : 'The AList operation failed during cleanup.';
  let failure: StorageError;
  try {
    const details: Readonly<Record<string, unknown>> = Object(diagnostic(primary, 'details'));
    failure = new StorageError(code, text, details);
  }
  catch { failure = new StorageError(code, text); }
  for (const key of ['status', 'statusCode']) {
    const value = diagnostic(primary, key);
    if (value !== undefined) Object.assign(failure, { [key]: value });
  }
  return Object.assign(failure, { cause: new AggregateError(errors, text, { cause: primary }), errors });
}
const expectedAbort = (error: unknown, scope: AListScope): boolean => scope.signal.aborted
  && (diagnostic(error, 'name') === 'AbortError' || diagnostic(error, 'code') === 'ABORT_ERR');

export class AListAdapter implements Omit<StorageAdapter, 'mkdir' | 'delete' | 'rename'> {
  #baseUrl;
  #credentialRef;
  #resolveCredential;
  #password;
  #fetch;
  #timeoutMs;
  #pageSize;
  #maxJsonBytes;
  #closed = false;
  #closing?: Promise<void>;
  #operations = new Set<AListScope>();
  readonly capabilities: StorageCapabilities;

  constructor(config: AListConfiguration, { resolveCredential, fetch: fetchImplementation = globalThis.fetch }: AListAdapterOptions = {}) {
    this.#baseUrl = safeUrl(config.baseUrl);
    if (this.#baseUrl.search || this.#baseUrl.hash) throw new TypeError('The AList base URL cannot contain a query or fragment.');
    this.#baseUrl.pathname = this.#baseUrl.pathname.replace(/\/*$/u, '/');
    this.#credentialRef = config.credentialRef;
    if (this.#credentialRef && typeof resolveCredential !== 'function') throw new TypeError('A credential resolver is required.');
    this.#resolveCredential = resolveCredential;
    this.#password = config.password ?? '';
    if (typeof this.#password !== 'string' || /[\r\n\0]/u.test(this.#password)) throw new TypeError('The directory password is invalid.');
    this.#fetch = fetchImplementation;
    this.#timeoutMs = config.timeoutMs ?? 30000;
    this.#pageSize = config.pageSize ?? 200;
    this.#maxJsonBytes = config.maxJsonBytes ?? 8 * 1024 * 1024;
    for (const value of [this.#timeoutMs, this.#pageSize, this.#maxJsonBytes]) {
      if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('AList limits must be positive safe integers.');
    }
    if (this.#timeoutMs > 2147483647) throw new TypeError('The AList timeout exceeds the timer range.');
    const writable = writableCapabilities(config.capabilities);
    this.capabilities = Object.freeze({ randomRead: 'conditional', reliableLength: false, reliableVersion: false,
      directorySnapshot: false, create: writable.create, replace: writable.replace, mkdir: writable.mkdir,
      delete: writable.delete, rename: writable.rename,
      atomicReplace: false, conditionalWrite: false, directLease: false, watch: false,
      writeModified: writable.create });
  }

  #scope(options: StorageRequest): AListScope {
    checkAbort(options.signal);
    if (this.#closed) throw new StorageError('closed', 'The AList adapter is closed.');
    const deadline = options.deadline;
    const timeRemaining = () => deadline === undefined ? this.#timeoutMs : Math.min(this.#timeoutMs, deadline - Date.now());
    const timeout = timeRemaining();
    if (!Number.isFinite(timeout)) throw new TypeError('The operation deadline must be a timestamp.');
    if (timeout <= 0) throw new StorageError('timeout', 'The storage operation deadline expired.');
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const expire = () => {
      if (controller.signal.aborted) return;
      timedOut = true;
      controller.abort();
    };
    let timer = setTimeout(expire, timeout).unref();
    const completed = Promise.withResolvers<unknown[]>();
    const scope: AListScope = {
      done: completed.promise, cleanupErrors: [],
      signal: controller.signal,
      abort: () => controller.abort(),
      progress: () => {
        if (deadline === undefined) timer.refresh();
        else {
          clearTimeout(timer);
          const remaining = timeRemaining();
          if (remaining <= 0) expire();
          else timer = setTimeout(expire, remaining).unref();
        }
        checkAbort(controller.signal);
      },
      error: (error) => {
        if (timedOut && diagnostic(error, 'code') === 'cancelled') {
          return Object.assign(new StorageError('timeout', 'The storage operation timed out.'), { cause: error });
        }
        if (error instanceof StorageError) return error;
        if (controller.signal.aborted) {
          return Object.assign(new StorageError(timedOut ? 'timeout' : 'cancelled',
            timedOut ? 'The storage operation timed out.' : 'The storage operation was cancelled.'), { cause: error });
        }
        return Object.assign(new StorageError('unavailable', 'The storage transport failed.'), { cause: error });
      },
      dispose: () => {
        clearTimeout(timer); options.signal?.removeEventListener('abort', onAbort);
        this.#operations.delete(scope); completed.resolve(scope.cleanupErrors);
      },
    };
    this.#operations.add(scope);
    return scope;
  }

  async #jsonBody(response: Response): Promise<unknown> {
    const parts: Uint8Array[] = [];
    let count = 0;
    const body: ReadableStream<Uint8Array> | null = response.body;
    for await (const chunk of body ?? []) {
      count += chunk.byteLength;
      if (count > this.#maxJsonBytes) throw new StorageError('invalid-response', 'The AList response exceeded the metadata size limit.');
      parts.push(chunk);
    }
    return parseJsonExact(Buffer.concat(parts).toString('utf8'));
  }

  async #cancelBody(response: Response | undefined, scope: AListScope): Promise<void> {
    if (response?.body && !response.bodyUsed) {
      try { await response.body.cancel(); }
      catch (error) { if (!expectedAbort(error, scope)) throw sourceFailure(error, 'The AList response did not close.'); }
    }
  }

  async #api(operation: AListOperation, body: object | null, options: StorageRequest = {}, request: AListRequest = {}): Promise<unknown> {
    const scope = request.scope ?? this.#scope(options);
    let response: Response | undefined;
    let result: unknown;
    const errors: unknown[] = [];
    try {
      const headers = new Headers(request.headers);
      if (this.#credentialRef && this.#resolveCredential) {
        let token: unknown;
        try { token = await this.#resolveCredential(this.#credentialRef, { signal: scope.signal }); }
        catch (error) {
          if (scope.signal.aborted || error instanceof StorageError && error.code === 'cancelled') throw error;
          throw new StorageError('authentication-required', 'AList credentials are unavailable.');
        }
        if (typeof token !== 'string' || !token || /[\r\n\0]/u.test(token)) throw new StorageError('authentication-required', 'AList credentials are unavailable.');
        headers.set('Authorization', token);
      }
      checkAbort(scope.signal);
      if (!request.body) headers.set('Content-Type', 'application/json');
      response = await this.#fetch(new URL(`api/fs/${operation}`, this.#baseUrl), {
        method: request.method ?? 'POST', headers,
        body: request.body ?? JSON.stringify(body), redirect: 'manual', signal: scope.signal,
        ...(request.body ? { duplex: 'half' } : {}),
      });
      checkAbort(scope.signal);
      if (redirectStatuses.has(response.status)) throw new StorageError('invalid-response', 'AList API redirects are not allowed.');
      if (!response.ok) throw statusError(response.status, operation, response.headers.get('retry-after'));
      const payload = await this.#jsonBody(response);
      checkAbort(scope.signal);
      const envelope: Readonly<Record<string, unknown>> = Object(payload);
      if (!payload || typeof envelope.code !== 'number' || !Number.isSafeInteger(envelope.code)) throw new StorageError('invalid-response', 'AList returned an invalid response envelope.');
      if (envelope.code !== 200) throw statusError(envelope.code, operation, response.headers.get('retry-after'), String(envelope.message ?? ''));
      result = envelope.data;
    } catch (error) { errors.push(scope.error(error)); }
    finally {
      try { await this.#cancelBody(response, scope); }
      catch (error) { errors.push(error); scope.cleanupErrors.push(error); }
      finally { if (!request.scope) scope.dispose(); }
    }
    if (errors.length) throw combinedFailure(errors);
    return result;
  }

  async #get(path: string, options: StorageRequest): Promise<unknown> {
    return this.#api('get', { path: normalizePath(path), password: this.#password }, options);
  }

  async health(options: StorageRequest = {}) {
    try { await this.#get('/', options); return { state: 'available' }; }
    catch (error) {
      if (!(error instanceof StorageError) || ['cancelled', 'closed'].includes(error.code)) throw error;
      const retryAfter = error.details.retryAfter;
      return { state: error.code, retryAfter: typeof retryAfter === 'string' || typeof retryAfter === 'number' ? retryAfter : null };
    }
  }

  async stat(path: string, options: StorageRequest = {}): Promise<StorageDirectoryEntry> { return objectInfo(await this.#get(path, options)); }

  async resolveStreamSource(path: string, options: StorageRequest = {}): Promise<StorageStreamSource | undefined> {
    const payload = await this.#get(normalizePath(path), options);
    const data: Readonly<Record<string, unknown>> = Object(payload);
    if (objectInfo(payload).kind !== 'file' || typeof data.raw_url !== 'string' || !data.raw_url) return;
    const url = safeUrl(data.raw_url, this.#baseUrl);
    const host = url.hostname.replace(/^\[|\]$|\.+$/gu, '').toLowerCase();
    if (blockedDownloadHosts.has(host)) throw new StorageError('invalid-response', 'The backend download target is disallowed.');
    await approveOutboundDestination(url, { allowedPrivateHosts: url.origin === this.#baseUrl.origin ? [this.#baseUrl.hostname] : [],
      signal: options.signal });
    const expiresAt = downloadExpiry(url);
    return { url: url.href, expiresAt, redirectAllowed: !url.search || expiresAt !== undefined && expiresAt > Date.now() };
  }

  async listPage(path: string, options: AdapterListOptions = {}): Promise<StorageDirectoryPage> {
    path = normalizePath(path);
    const suppliedCursor = options.cursor;
    const cursor: Readonly<Record<string, unknown>> | undefined = suppliedCursor == null ? undefined : Object(suppliedCursor);
    const page = cursor?.page ?? 1;
    if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || (suppliedCursor && cursor?.path !== path)) throw new TypeError('The AList cursor is invalid.');
    const payload = await this.#api('list', { path, password: this.#password, page, per_page: this.#pageSize, refresh: options.refresh === true }, options);
    const data: Readonly<Record<string, unknown>> = Object(payload);
    if (!payload || (data.content !== null && !Array.isArray(data.content))) throw new StorageError('invalid-response', 'AList returned an invalid directory page.');
    let total: bigint;
    try { total = unsignedInteger(data.total, 'directory total'); }
    catch { throw new StorageError('invalid-response', 'AList returned an invalid directory total.'); }
    if (suppliedCursor && String(total) !== cursor?.total) throw new StorageError('version-changed', 'The AList directory size changed during enumeration.');
    const content: readonly unknown[] = data.content ?? [];
    const entries = content.map(objectInfo);
    const offset = BigInt(page - 1) * BigInt(this.#pageSize);
    const expected = total > offset ? (total - offset > BigInt(this.#pageSize) ? BigInt(this.#pageSize) : total - offset) : 0n;
    if (BigInt(entries.length) !== expected || offset > total) throw new StorageError('incomplete-listing', 'AList returned an incomplete directory page.');
    for (const entry of entries) validateName(entry.name);
    const complete = offset + BigInt(entries.length) === total;
    return { entries, complete, nextCursor: complete ? null : { page: page + 1, total: String(total), path },
      consistency: 'weak', snapshot: null, deletionSafe: false };
  }

  async #discardDownloadResponse(response: Response | undefined, scope: AListScope, primary?: StorageError): Promise<void> {
    try { await this.#cancelBody(response, scope); }
    catch (cleanup) {
      scope.cleanupErrors.push(cleanup);
      scope.abort();
      throw primary ? combinedFailure([primary, cleanup]) : cleanup;
    }
  }

  async #download(url: URL, headers: Headers, scope: AListScope): Promise<Response> {
    for (let redirects = 0; redirects <= 5; redirects++) {
      const allowedPrivateHosts = url.origin === this.#baseUrl.origin ? [this.#baseUrl.hostname] : [];
      const host = url.hostname.replace(/^\[|\]$|\.+$/gu, '').toLowerCase();
      if (blockedDownloadHosts.has(host)) throw new StorageError('invalid-response', 'The backend download target is disallowed.');
      let destination: Awaited<ReturnType<typeof approveOutboundDestination>>;
      try { destination = await approveOutboundDestination(url, { allowedPrivateHosts, signal: scope.signal }); }
      catch (cause) {
        if (scope.signal.aborted) throw scope.signal.reason;
        throw Object.assign(new StorageError('invalid-response', 'The backend download target is disallowed.'), { cause });
      }
      const response: Response = await fetchApprovedDestination(destination, this.#fetch, { method: 'GET', headers, signal: scope.signal });
      if (!redirectStatuses.has(response.status)) return response;
      let next: URL;
      try {
        const location = response.headers.get('location');
        if (!location || redirects === 5) throw new StorageError('invalid-response', 'The backend download redirect chain is invalid.');
        next = safeUrl(location, url);
        if (url.protocol === 'https:' && next.protocol !== 'https:') {
          throw new StorageError('invalid-response', 'The backend download redirect target is disallowed.');
        }
      } catch (error) {
        const primary = scope.error(error);
        await this.#discardDownloadResponse(response, scope, primary);
        throw primary;
      }
      await this.#discardDownloadResponse(response, scope);
      checkAbort(scope.signal);
      url = next;
    }
    throw new StorageError('invalid-response', 'The backend download redirect chain is invalid.');
  }

  async openRead(path: string, options: AListReadOptions = {}): Promise<StorageReadHandle<AsyncGenerator<Uint8Array>>> {
    path = normalizePath(path);
    const requestedRange = normalizeRange(options.range);
    const payload = await this.#get(path, options);
    const info = objectInfo(payload);
    let data: Readonly<Record<string, unknown>> = Object(payload);
    if (info.kind !== 'file') throw new StorageError('is-directory', 'The AList object is a directory.');
    const scope = this.#scope(options);
    let response: Response | undefined;
    try {
      const headers = new Headers({ 'Accept-Encoding': 'identity' });
      const rangeRequestHeader = rangeHeader(requestedRange);
      if (rangeRequestHeader !== undefined) headers.set('Range', rangeRequestHeader);
      if (options.ifMatch) {
        if (!/^"[^"\r\n]*"$/u.test(options.ifMatch)) throw new StorageError('not-supported', 'Conditional reads require a strong entity tag.');
        headers.set('If-Match', options.ifMatch);
      }
      if (options.ifRange) headers.set('If-Range', options.ifRange);
      for (let attempt = 0; ; attempt++) {
        if (typeof data.raw_url !== 'string' || !data.raw_url) throw new StorageError('invalid-response', 'AList did not supply a download URL.');
        const url = safeUrl(data.raw_url, this.#baseUrl);
        response = await this.#download(url, headers, scope);
        checkAbort(scope.signal);
        scope.progress();
        if (attempt === 0 && [401, 403, 404, 410].includes(response.status)) {
          const expired = response;
          const primary = statusError(expired.status, 'read', expired.headers.get('retry-after'));
          response = undefined;
          await this.#discardDownloadResponse(expired, scope, primary);
          const refreshedPayload = await this.#get(path, { ...options, signal: scope.signal });
          if (refreshedPayload == null) throw new TypeError('The refreshed AList metadata is missing.');
          const refreshed: Readonly<Record<string, unknown>> = Object(refreshedPayload);
          if (refreshed.raw_url && refreshed.raw_url !== data.raw_url) { data = refreshed; continue; }
          throw primary;
        }
        break;
      }
      if (![200, 206].includes(response.status)) {
        const error = statusError(response.status, 'read', response.headers.get('retry-after'));
        if (response.status === 416) {
          const total = /^bytes \*\/(\d+)$/u.exec(response.headers.get('content-range') ?? '');
          throw new StorageError(error.code, error.message, { ...error.details, totalSize: total ? BigInt(total[1]) : null,
            contentType: response.headers.get('content-type'), acceptRanges: response.headers.get('accept-ranges') });
        }
        throw error;
      }
      if (isTransformedResponse(response.headers)) throw new StorageError('invalid-response', 'The backend returned transformed media.');
      if ((response.headers.get('content-encoding') ?? 'identity').toLowerCase() !== 'identity') {
        throw new StorageError('invalid-response', 'The backend encoded a raw byte response.');
      }
      const version = response.headers.get('etag');
      if (options.ifMatch && version !== options.ifMatch) throw new StorageError(version ? 'version-changed' : 'not-supported', 'The backend did not prove the requested object version.');
      const rangeHonored = response.status === 206;
      if (rangeHonored && options.ifRange) {
        const condition = options.ifRange;
        const matches = /^"[^"\r\n\0]*"$/u.test(condition)
          ? version === condition
          : !condition.startsWith('W/') && Date.parse(condition) === Date.parse(response.headers.get('last-modified') ?? '');
        if (!matches) throw new StorageError('version-changed', 'AList did not confirm the requested range validator.');
      }
      let range: ClosedByteRange | null = null;
      let totalSize: bigint | null = null;
      const contentLength = lengthHeader(response.headers.get('content-length'));
      if (rangeHonored) {
        if (!requestedRange) throw new StorageError('invalid-response', 'The backend returned an unsolicited partial response.');
        if (isMultipartResponse(response.headers.get('content-type'))) {
          throw new StorageError('invalid-response', 'The backend returned multiple parts for a single range.');
        }
        const parsed = parseContentRange(response.headers.get('content-range'));
        range = { start: parsed.start, end: parsed.end };
        totalSize = parsed.totalSize;
        if (contentLength !== null && contentLength !== range.end - range.start + 1n) throw new StorageError('invalid-response', 'The backend range length is inconsistent.');
        if (totalSize !== null) {
          const expected = resolveRange(requestedRange, totalSize);
          if (!expected || range.start !== expected.start || range.end !== expected.end) throw new StorageError('invalid-response', 'The backend returned a different range.');
        } else if (requestedRange.suffix !== undefined || range.start !== requestedRange.start || (requestedRange.end !== null && range.end > requestedRange.end)) {
          throw new StorageError('invalid-response', 'The backend range cannot be verified.');
        }
      } else {
        if (response.headers.has('content-range')) throw new StorageError('invalid-response', 'The backend returned a full response with a partial range header.');
        totalSize = contentLength;
      }
      const readResponse = response;
      const expectedLength = range ? range.end - range.start + 1n : contentLength;
      let closing: Promise<void> | undefined;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let readFailure: unknown;
      const close = () => {
        if (closing) return closing;
        scope.signal.removeEventListener('abort', abort);
        closing = Promise.resolve().then(async () => {
          const failures: unknown[] = [];
          try { if (reader) await reader.cancel(); else await readResponse.body?.cancel(); }
          catch (error) {
            // A failed ReadableStream repeats its stored error from cancel().
            // Only independent cleanup failures belong to the closing owner.
            if (!(readFailure instanceof Error && error === readFailure) && !expectedAbort(error, scope)) {
              failures.push(sourceFailure(error, 'The AList read did not close.'));
            }
          }
          try { reader?.releaseLock(); }
          catch (error) { failures.push(sourceFailure(error, 'The AList read lock did not release.')); }
          finally { scope.cleanupErrors.push(...failures); scope.abort(); scope.dispose(); }
          if (failures.length) throw combinedFailure(failures);
        });
        return closing;
      };
      const abort = () => { void close().catch(() => {}); };
      scope.signal.addEventListener('abort', abort, { once: true });
      if (scope.signal.aborted) { await close(); checkAbort(scope.signal); }
      async function* stream(): AsyncGenerator<Uint8Array> {
        let count = 0n;
        const errors: unknown[] = [];
        try {
          if (closing) throw new StorageError('closed', 'The read handle is closed.');
          const body: ReadableStream<Uint8Array> | null = readResponse.body;
          reader = body?.getReader();
          if (reader) while (true) {
            let part: ReadableStreamReadResult<Uint8Array>;
            try { part = await reader.read(); }
            catch (error) { readFailure = error; throw error; }
            const { value, done } = part;
            checkAbort(scope.signal);
            if (done) break;
            count += BigInt(value.byteLength);
            if (expectedLength !== null && count > expectedLength) throw new StorageError('invalid-response', 'The backend sent more bytes than declared.');
            if (value.byteLength) scope.progress();
            yield value;
          }
          if (expectedLength !== null && count !== expectedLength) throw new StorageError('invalid-response', 'The backend read ended before its declared length.');
        } catch (error) { errors.push(scope.error(error)); }
        finally {
          try { await close(); } catch (error) { errors.push(error); }
          if (errors.length) throw combinedFailure(errors);
        }
      }
      return { stream: stream(), rangeHonored, range, totalSize, contentLength, modified: response.headers.get('last-modified'),
        version, contentType: response.headers.get('content-type'), acceptRanges: response.headers.get('accept-ranges'), close };
    } catch (error) {
      const primary = scope.error(error);
      try { await this.#discardDownloadResponse(response, scope, primary); }
      finally { scope.dispose(); }
      throw primary;
    }
  }

  async write(path: string, data: StorageWriteData, options: StorageWriteOptions = {}): Promise<StorageWriteResult> {
    if (options.ifMatch !== undefined || options.atomic === true) throw new StorageError('not-supported', 'AList does not provide conditional or atomic writes.');
    requireCapability(this, 'create');
    if (options.overwrite !== false) requireCapability(this, 'replace');
    path = normalizePath(path);
    const bytes = data instanceof Uint8Array ? data : null;
    const size = bytes ? BigInt(bytes.byteLength) : unsignedInteger(options.size, 'upload size');
    if (options.size !== undefined && unsignedInteger(options.size) !== size) throw new TypeError('The upload size does not match its byte array.');
    const headers: Record<string, string> = { 'Content-Type': options.contentType ?? 'application/octet-stream',
      'Content-Length': String(size), 'File-Path': encodeURIComponent(path),
      Password: Buffer.from(this.#password, 'utf8').toString('latin1'),
      'As-Task': 'false', Overwrite: String(options.overwrite !== false) };
    if (options.modified !== undefined) {
      const modified = Date.parse(String(options.modified));
      if (!Number.isFinite(modified)) throw new TypeError('The modification time is invalid.');
      headers['Last-Modified'] = String(modified);
    }
    const scope = this.#scope(options), errors: unknown[] = [];
    const cancellation = new StorageError('cancelled', 'The AList upload was cancelled.');
    let iterator: UploadIterator | undefined;
    let upload: Readable | undefined;
    let uploadFinished: Promise<void> | undefined, uploadClosed: Promise<void> | undefined;
    let sourceClose: Promise<void> | undefined, sourceNext: Promise<IteratorResult<unknown, unknown>> | undefined;
    let bodyFailed = false, bodyFailure: unknown;
    const closeSource = () => {
      if (!sourceClose) {
        sourceClose = (async () => { const result = await iterator?.return?.(); await result?.value; })();
        void sourceClose.catch(() => {});
      }
      return sourceClose;
    };
    const cancel = () => { upload?.destroy(cancellation); closeSource(); };
    try {
      const input: { [Symbol.asyncIterator]?: () => UploadIterator; [Symbol.iterator]?: () => UploadIterator } = bytes ? [bytes] : data;
      const iterate = input?.[Symbol.asyncIterator] ?? input?.[Symbol.iterator];
      if (typeof iterate !== 'function') throw new TypeError('An upload must provide bytes.');
      const source = iterator = iterate.call(input);
      async function* body(): AsyncGenerator<Uint8Array> {
        let count = 0n;
        try {
          for (;;) {
            checkAbort(scope.signal);
            sourceNext = Promise.resolve().then(() => source.next());
            const part = await waitForStorageRead(sourceNext, scope.signal, () => cancellation);
            checkAbort(scope.signal);
            if (part.done) break;
            const chunk = await part.value;
            checkAbort(scope.signal);
            if (!(chunk instanceof Uint8Array)) throw new TypeError('Upload chunks must be bytes.');
            count += BigInt(chunk.byteLength);
            if (count > size) throw new StorageError('invalid-response', 'The upload exceeded its declared length.');
            if (chunk.byteLength) scope.progress();
            yield chunk;
          }
          if (count !== size) throw new StorageError('invalid-response', 'The upload ended before its declared length.');
        } catch (error) {
          bodyFailed = true; bodyFailure = error;
          throw sourceFailure(error, 'The AList upload source failed.');
        }
      }
      const uploading = upload = Readable.from(body(), { objectMode: false, autoDestroy: true });
      uploadClosed = new Promise(resolve => uploading.once('close', resolve));
      uploadFinished = finished(uploading, { cleanup: true });
      void uploadFinished.catch(() => {});
      scope.signal.addEventListener('abort', cancel, { once: true });
      checkAbort(scope.signal);
      let requestBody: StorageFetchRequest['body'] = uploading;
      if (size === 0n) {
        for await (const _chunk of upload) { /* Validate the empty entity's actual producer. */ }
        requestBody = Buffer.alloc(0);
      }
      await this.#api('put', null, options, { method: 'PUT', headers, body: requestBody, scope });
      await uploadFinished;
      checkAbort(scope.signal);
    } catch (error) {
      // Fetch wraps producer failures in a transport error. Keep an actual API
      // rejection authoritative when its early response also stops the body.
      const failure: Readonly<Record<string, unknown>> = Object(error);
      let failedSource = false;
      if (bodyFailed && failure.code === 'unavailable') {
        const details: Readonly<Record<string, unknown>> = Object(failure.details);
        failedSource = !details.operation && !failure.errors;
      }
      errors.push(failedSource ? scope.error(sourceFailure(bodyFailure, 'The AList upload source failed.')) : scope.error(error));
    } finally {
      // Closing the adapter joins this owner until both the upload stream and
      // its original producer have completed cleanup, including a pending next().
      scope.abort(); cancel(); scope.signal.removeEventListener('abort', cancel);
      try { await closeSource(); }
      catch (error) {
        const failure = sourceFailure(error, 'The AList upload source did not close.');
        errors.push(failure); scope.cleanupErrors.push(failure);
      }
      await Promise.allSettled([sourceNext]);
      if (uploadClosed) await uploadClosed;
      if (uploadFinished) {
        try { await uploadFinished; }
        catch (error) { if (!errors.length && error !== cancellation) errors.push(scope.error(error)); }
      }
      scope.dispose();
    }
    if (errors.length) throw combinedFailure(errors);
    return { size, atomic: false };
  }

  async mkdir(path: string, options: StorageMkdirOptions = {}): Promise<unknown> {
    requireCapability(this, 'mkdir');
    return this.#api('mkdir', { path: normalizePath(path) }, options);
  }

  async delete(path: string, options: StorageDeleteOptions = {}): Promise<unknown> {
    requireCapability(this, 'delete');
    if (options.ifMatch !== undefined) throw new StorageError('not-supported', 'AList does not provide conditional deletes.');
    path = normalizePath(path);
    if (path === '/') throw new StorageError('permission-denied', 'The AList root cannot be removed.');
    // FsRemove recursively removes directories. A prior empty listing cannot
    // make that operation nonrecursive when another writer adds a child.
    if (options.recursive !== true && (await this.stat(path, options)).kind === 'directory') {
      throw new StorageError('not-supported', 'AList directory deletion requires recursive: true.');
    }
    return this.#api('remove', { dir: parentPath(path), names: [baseName(path)] }, options);
  }

  async rename(path: string, destination: string, options: StorageRenameOptions = {}): Promise<unknown> {
    requireCapability(this, 'rename');
    if (options.overwrite === true) requireCapability(this, 'replace');
    if (options.ifMatch !== undefined) throw new StorageError('not-supported', 'AList does not provide conditional renames.');
    path = normalizePath(path);
    destination = normalizePath(destination);
    if (path === '/' || destination === '/') throw new StorageError('permission-denied', 'The AList root cannot be renamed.');
    if (parentPath(path) !== parentPath(destination)) throw new StorageError('not-supported', 'AList rename only supports the same parent directory.');
    return this.#api('rename', { path, name: baseName(destination), overwrite: options.overwrite === true }, options);
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    const completed = Promise.withResolvers<void>(); this.#closing = completed.promise;
    this.#closed = true;
    const operations = [...this.#operations];
    for (const scope of operations) scope.abort();
    (async () => {
      const failures = (await Promise.all(operations.map(scope => scope.done))).flat();
      if (failures.length) throw combinedFailure(failures);
    })().then(completed.resolve, completed.reject);
    return this.#closing;
  }
}
