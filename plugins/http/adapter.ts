import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { MIMEType } from 'node:util';
import { isUint8Array } from 'node:util/types';
import { Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { StorageError, checkAbort } from '@mediamanager/plugin-sdk/storage/errors';
import { isMultipartResponse, isTransformedResponse, normalizeRange, rangeHeader, parseContentRange, resolveRange, validMediaVersion } from '@mediamanager/plugin-sdk/storage/range';
import { sourceUriFromPath, sourceUriWithin } from '@mediamanager/plugin-sdk/storage/uri';
import { approveOutboundDestination, outboundHttpOptions } from '@mediamanager/plugin-sdk/metadata/outbound-fetch';
import type {
  StorageAdapter, StorageCapabilities, StorageFactoryContext, StorageReadHandle, StorageReadOptions, StorageRequest, StorageResponseHandle,
  StorageResponseOptions, StorageStat
} from '@mediamanager/plugin-sdk/storage/contracts';
import type { ByteRangeInput, ClosedByteRange } from '@mediamanager/plugin-sdk/storage/range';

type WireDecoder = ReturnType<typeof createGunzip> | ReturnType<typeof createInflate> | ReturnType<typeof createBrotliDecompress>;
type TransportBody = http.IncomingMessage | Transform;
type HttpResponseOptions = StorageResponseOptions & { ifMatch?: string; range?: ByteRangeInput | null };

interface HttpResource {
  readonly closed?: boolean;
  on(event: 'error', callback: (error: Error) => void): unknown;
  once(event: 'close', callback: () => void): unknown;
  destroy(): unknown;
}

interface HttpReadScope {
  signal: AbortSignal;
  progress(): void;
  own<Resource extends HttpResource>(resource: Resource): Resource;
  error(cause: unknown): StorageError;
  close(): Promise<void>;
}

interface HttpSourceResponse extends StorageResponseHandle {
  headers: Readonly<Record<string, string | undefined>>;
  contentLength: bigint | null;
  stream: AsyncIterable<Uint8Array>;
  close(): Promise<void>;
}

const redirects = new Set([300, 301, 302, 303, 307, 308]);
const decoders: Readonly<Record<string, (() => WireDecoder) | undefined>> = {
  gzip: createGunzip, deflate: createInflate, br: createBrotliDecompress
};
const maxDecompressedBytes = 512 * 1024 * 1024;
const maxContentCodingLayers = 4;
const ignoreError = () => {};

function sourceUrl(path: string): URL {
  const url = new URL(sourceUriFromPath(path));
  if (!['http:', 'https:'].includes(url.protocol)) throw new StorageError('invalid-path', 'HTTP storage requires an HTTP source URI.');
  return url;
}

function length(value: string | undefined): bigint | null {
  if (value === undefined) return null;
  if (!/^\d+$/u.test(value)) throw new StorageError('invalid-response', 'The HTTP source returned an invalid content length.');
  return BigInt(value);
}

function responseType(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try { new MIMEType(value); return value; } catch { return undefined; }
}

function decodeContent(body: TransportBody, coding: string | undefined, scope: HttpReadScope): {
  body: TransportBody; wireDecoder?: WireDecoder;
} {
  const encodings = (coding ?? '').split(',').map(value => value.trim().toLowerCase())
    .filter(value => value && value !== 'identity');
  const factories = encodings.map(name => Object.hasOwn(decoders, name) ? decoders[name] : undefined);
  if (encodings.length > maxContentCodingLayers || !factories.every((factory): factory is () => WireDecoder => factory !== undefined)) {
    throw new StorageError('invalid-response', 'The HTTP source returned an unsupported content encoding.');
  }
  let wireDecoder: WireDecoder | undefined;
  for (const factory of factories.reverse()) {
    const decoder = scope.own(factory());
    wireDecoder ??= decoder;
    let bytes = 0;
    const limited = scope.own(new Transform({ transform(chunk, _encoding, done) {
      bytes += chunk.byteLength;
      if (bytes > maxDecompressedBytes) done(new StorageError('invalid-response', 'The decompressed HTTP source exceeded its maximum allowed length.'));
      else done(null, chunk);
    } }));
    body.once('error', cause => decoder.destroy(cause));
    decoder.once('error', cause => limited.destroy(cause));
    body.pipe(decoder).pipe(limited);
    body = limited;
  }
  return { body, wireDecoder };
}

function responseRange(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^([!#$%&'*+.^_`|~\w-]+) (?:(\d+)-(\d+)\/(\d+|\*)|\*\/(\d+))$/u.exec(value);
  if (!match) return undefined;
  const [, , start, end, total, unsatisfied] = match;
  const numbers = [start, end, total === '*' ? undefined : total, unsatisfied].filter(value => value !== undefined).map(BigInt);
  if (numbers.some(value => value > 9223372036854775807n)) return undefined;
  if (start !== undefined && (BigInt(start) > BigInt(end) || total !== '*' && BigInt(end) >= BigInt(total))) return undefined;
  return value;
}

const failureCodes: Readonly<Record<number, string | undefined>> = { 401: 'authentication-required', 403: 'permission-denied',
  404: 'not-found', 405: 'not-supported', 408: 'timeout', 412: 'version-changed', 416: 'range-not-satisfiable',
  429: 'rate-limited', 501: 'not-supported', 504: 'timeout' };

function httpFailure(status: number, headers: HttpSourceResponse['headers']): StorageError {
  const code = failureCodes[status] ?? 'unavailable';
  const total = /^bytes \*\/(\d+)$/u.exec(headers['content-range'] ?? '');
  return new StorageError(code, 'The HTTP source read failed.', { status,
    ...(total ? { totalSize: BigInt(total[1]) } : {}), contentType: headers['content-type'], acceptRanges: headers['accept-ranges'] });
}

export class HttpAdapter implements StorageAdapter {
  #timeoutMs: number;
  #privateHosts: readonly string[];
  #uriPrefixes: NonNullable<StorageFactoryContext['uriPrefixes']>;
  #closed = false;
  #closing: Promise<void> | undefined;
  #operations = new Set<HttpReadScope>();
  #opening = new Set<Promise<HttpSourceResponse>>();
  #inspectRoot: boolean;
  declare readonly capabilities: StorageCapabilities;

  constructor(configuration: unknown = {}, options?: Pick<StorageFactoryContext, 'capabilitiesOnly' | 'uriPrefixes'>) {
    if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration)
      || Object.keys(configuration).some(name => !['timeoutMs', 'allowedPrivateHosts'].includes(name))) throw new TypeError('HTTP storage configuration contains unsupported fields.');
    const input: Readonly<Record<string, unknown>> = Object(configuration);
    const timeoutMs = input.timeoutMs ?? 100000;
    if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
      throw new TypeError('The HTTP timeout must be an integer from 1 to 2147483647 milliseconds.');
    }
    this.#timeoutMs = timeoutMs;
    const hosts = input.allowedPrivateHosts ?? [];
    if (!Array.isArray(hosts)) throw new TypeError('HTTP allowedPrivateHosts must be a list of hostnames.');
    this.#privateHosts = Array.from(hosts, host => {
      if (typeof host !== 'string' || !host || new URL('http://' + host).hostname !== host.toLowerCase()) {
        throw new TypeError('HTTP private source entries must contain only a hostname.');
      }
      return host;
    });
    this.#uriPrefixes = options?.uriPrefixes ?? [];
    this.#inspectRoot = options?.capabilitiesOnly === true;
    this.capabilities = Object.freeze({ randomRead: 'conditional', reliableLength: false, reliableVersion: false,
      directorySnapshot: false, create: false, replace: false, mkdir: false, delete: false, rename: false,
      atomicReplace: false, conditionalWrite: false, directLease: false, watch: false });
  }

  #scope(options: StorageRequest): HttpReadScope {
    checkAbort(options.signal);
    if (this.#closed) throw new StorageError('closed', 'HTTP storage is closed.');
    const nextDuration = () => options.deadline === undefined ? this.#timeoutMs : Math.min(this.#timeoutMs, options.deadline - Date.now());
    const initialDuration = nextDuration();
    if (!Number.isFinite(initialDuration)) throw new TypeError('The HTTP operation deadline must be a timestamp.');
    if (initialDuration <= 0) throw new StorageError('timeout', 'The HTTP operation deadline expired.');
    const controller = new AbortController(), resources = new Set<{ resource: HttpResource; closed: Promise<void> }>();
    let timedOut = false, closing: Promise<void> | undefined, timer: NodeJS.Timeout | undefined;
    const aborted = () => controller.abort(options.signal?.reason);
    const arm = () => {
      clearTimeout(timer);
      if (closing || controller.signal.aborted) return;
      const duration = nextDuration();
      if (duration <= 0) { timedOut = true; controller.abort(); return; }
      timer = setTimeout(() => { timedOut = true; controller.abort(); }, duration);
      timer.unref();
    };
    arm();
    const scope: HttpReadScope = {
      signal: controller.signal,
      progress: () => arm(),
      own<Resource extends HttpResource>(resource: Resource): Resource {
        resource.on('error', ignoreError);
        const closed = resource.closed ? Promise.resolve() : new Promise<void>(resolve => {
          resource.once('close', resolve);
          // A failed asynchronous createConnection callback reports an error
          // without ever assigning a socket or emitting ClientRequest.close.
          // Once a socket exists, still drain both it and the request.
          if (resource instanceof http.ClientRequest) resource.once('error', () => {
            if (!resource.socket) resolve();
          });
        });
        resources.add({ resource, closed });
        if (controller.signal.aborted) resource.destroy();
        return resource;
      },
      error(cause) {
        if (cause instanceof StorageError && !(timedOut && cause.code === 'cancelled')) return cause;
        const code = controller.signal.aborted ? timedOut ? 'timeout' : 'cancelled' : 'unavailable';
        const result = new StorageError(code, timedOut ? 'The HTTP source read timed out.' : controller.signal.aborted
          ? 'The HTTP source read was cancelled.' : 'The HTTP source transport failed.');
        result.cause = cause;
        return result;
      },
      close: () => closing ??= Promise.resolve().then(async () => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', aborted);
        controller.signal.removeEventListener('abort', stop);
        controller.abort();
        let count: number;
        do {
          count = resources.size;
          for (const { resource } of resources) resource.destroy();
          await Promise.all([...resources].map(value => value.closed));
        } while (count !== resources.size);
        this.#operations.delete(scope);
      }),
    };
    const stop = () => { void scope.close().catch(ignoreError); };
    this.#operations.add(scope);
    options.signal?.addEventListener('abort', aborted, { once: true });
    controller.signal.addEventListener('abort', stop, { once: true });
    if (options.signal?.aborted) aborted();
    return scope;
  }

  #get(url: URL, headers: Readonly<Record<string, unknown>>, scope: HttpReadScope, lookup?: LookupFunction | null): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
      const transport = url.protocol === 'https:' ? https : http;
      // NamedClient.Default selects UTF-8 for request header values. Node writes
      // HTTP/1 header strings as Latin-1, so supply their actual UTF-8 octets.
      const encodedHeaders = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, Buffer.from(String(value), 'utf8').toString('latin1')]));
      const request = scope.own(transport.request(url, { method: 'GET', headers: encodedHeaders, signal: scope.signal,
        ...outboundHttpOptions(url, lookup, scope.signal) }, response => resolve(scope.own(response))));
      request.once('socket', socket => scope.own(socket));
      request.once('error', reject);
      request.end();
    });
  }

  async #follow(url: URL, headers: Readonly<Record<string, unknown>>, scope: HttpReadScope): Promise<http.IncomingMessage> {
    for (let count = 0; ; count++) {
      let destination: { approvedLookup?: LookupFunction | null };
      try {
        const address = new URL(url);
        address.username = ''; address.password = '';
        const scoped = this.#uriPrefixes.some(prefix => sourceUriWithin(address.href, prefix.identityRoot, prefix.caseSensitive));
        destination = await approveOutboundDestination(address, {
          allowedPrivateOrigins: scoped ? [address.origin] : [],
          allowedPrivateHosts: scoped ? [] : this.#privateHosts,
          signal: scope.signal,
        });
      }
      catch (cause) {
        if (scope.signal.aborted) throw scope.signal.reason;
        throw Object.assign(new StorageError('invalid-response', 'The HTTP source destination is disallowed.'), { cause });
      }
      let response: http.IncomingMessage;
      for (let attempt = 0; ; attempt++) {
        try { response = await this.#get(url, headers, scope, destination.approvedLookup); break; }
        catch (cause) {
          const error: Readonly<Record<string, unknown>> = Object(cause);
          if (scope.signal.aborted || error.code !== 'ECONNRESET' || attempt >= 3) throw cause;
        }
      }
      if (response.statusCode === undefined || !redirects.has(response.statusCode) || !response.headers.location || count >= 50) return response;
      const next = new URL(response.headers.location, url);
      if (!['http:', 'https:'].includes(next.protocol)) throw new StorageError('invalid-response', 'The HTTP redirect target uses an unsupported protocol.');
      if (url.protocol === 'https:' && next.protocol === 'http:') return response;
      const closed = response.closed ? Promise.resolve() : new Promise<void>(resolve => response.once('close', resolve));
      response.destroy(); await closed;
      // Follow the source client contract without forwarding URL credentials to
      // the next origin. The public adapter has no application credentials.
      next.username = ''; next.password = '';
      url = next;
    }
  }

  async resolveStreamSource(path: string, options: StorageRequest = {}) {
    const url = sourceUrl(path);
    const headers: Record<string, string> = {};
    if (url.username || url.password) {
      headers.Authorization = 'Basic ' + Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64');
      url.username = '';
      url.password = '';
    }
    const scoped = this.#uriPrefixes.some(prefix => sourceUriWithin(url.href, prefix.identityRoot, prefix.caseSensitive));
    await approveOutboundDestination(url, { allowedPrivateOrigins: scoped ? [url.origin] : [],
      allowedPrivateHosts: scoped ? [] : this.#privateHosts, signal: options.signal });
    return { url: url.href, headers, redirectAllowed: !url.search && !headers.Authorization };
  }

  openResponse(path: string, options: HttpResponseOptions = {}): Promise<HttpSourceResponse> {
    const opening = this.#openResponse(path, options);
    this.#opening.add(opening);
    void opening.finally(() => this.#opening.delete(opening)).catch(ignoreError);
    return opening;
  }

  async #openResponse(path: string, options: HttpResponseOptions): Promise<HttpSourceResponse> {
    const url = sourceUrl(path), scope = this.#scope(options);
    try {
      const requestHeaders: Readonly<Record<string, unknown>> = Object(options.requestHeaders);
      const get = requestHeaders.get;
      if (get != null && typeof get !== 'function') throw new TypeError('Request header lookup must be a function.');
      const header: unknown = get?.call(options.requestHeaders, 'User-Agent');
      const userAgent = header ?? requestHeaders['User-Agent'] ?? requestHeaders['user-agent'];
      const headers: Record<string, unknown> = {
        'User-Agent': userAgent || 'Jellyfin-Server/13.0.0', Accept: 'application/json; q=1.0, application/xml; q=0.9, */*; q=0.8',
        'Accept-Encoding': options.identityEncoding ? 'identity' : 'gzip, deflate, br' };
      if (options.rangeHeader !== undefined) headers.Range = options.rangeHeader;
      if (options.ifRange !== undefined) headers['If-Range'] = options.ifRange;
      if (options.ifMatch !== undefined) headers['If-Match'] = options.ifMatch;
      const upstream = await this.#follow(url, headers, scope);
      checkAbort(scope.signal);
      scope.progress();
      const statusCode = upstream.statusCode;
      if (statusCode === undefined) throw new StorageError('invalid-response', 'The HTTP source did not return a status code.');
      const originalBytes = options.identityEncoding || options.range;
      if ((statusCode >= 200 && statusCode < 300 || originalBytes && statusCode === 416)
        && isTransformedResponse(upstream.headersDistinct)) {
        throw new StorageError('invalid-response', 'The HTTP source returned transformed media.');
      }
      if (originalBytes && (statusCode === 200 || statusCode === 206 || statusCode === 416)
        && !validMediaVersion(upstream.headersDistinct)) {
        throw new StorageError('invalid-response', 'The HTTP source returned ambiguous media validators.');
      }
      if (options.identityEncoding && statusCode >= 200 && statusCode < 300
        && (upstream.headers['content-encoding'] ?? 'identity').toLowerCase() !== 'identity') {
        throw new StorageError('invalid-response', 'The HTTP source encoded a raw byte response.');
      }
      if (originalBytes && (statusCode === 200 || statusCode === 206) && isMultipartResponse(upstream.headersDistinct['content-type'])) {
        throw new StorageError('invalid-response', 'The HTTP source returned multiple parts for a single range.');
      }
      if (originalBytes && statusCode === 200 && upstream.headersDistinct['content-range'] !== undefined) {
        throw new StorageError('invalid-response', 'The HTTP source included a range on a full response.');
      }
      const { body, wireDecoder } = decodeContent(upstream, upstream.headers['content-encoding'], scope);
      const contentLength = wireDecoder ? null : length(upstream.headers['content-length']);
      const responseHeaders: Record<string, string> = { 'accept-ranges': upstream.headers['accept-ranges'] ?? (statusCode === 206 ? 'bytes' : 'none') };
      const type = responseType(upstream.headers['content-type']), range = responseRange(upstream.headers['content-range']);
      let expectedLength = contentLength;
      if (statusCode === 206 && /^bytes \d+-/iu.test(range ?? '')) {
        const { start, end } = parseContentRange(range);
        expectedLength = end - start + 1n;
        if (contentLength !== null && contentLength !== expectedLength) throw new StorageError('invalid-response', 'The HTTP source range length is inconsistent.');
      }
      if (type !== undefined) responseHeaders['content-type'] = type;
      const modified = upstream.headers['last-modified'];
      if (!wireDecoder && modified && Number.isFinite(Date.parse(modified)) && new Date(modified).toUTCString() === modified)
        responseHeaders['last-modified'] = modified;
      const date = upstream.headers.date;
      if (!wireDecoder && date && Number.isFinite(Date.parse(date)) && new Date(date).toUTCString() === date)
        responseHeaders.date = date;
      if (range !== undefined) responseHeaders['content-range'] = range;
      if (contentLength !== null) responseHeaders['content-length'] = String(contentLength);
      const stream = async function* () {
        let count = 0n;
        // The static HTTP proxy decodes both ranges of an encoded entity
        // and sources that compress the selected bytes. VFS byte reads
        // always require the requested number of decoded bytes.
        const compressedProxy = wireDecoder && !options.range;
        try {
          for await (const chunk of body) {
            checkAbort(scope.signal);
            if (!isUint8Array(chunk)) throw new StorageError('invalid-response', 'The HTTP source did not return byte chunks.');
            if (chunk.byteLength) scope.progress();
            count += BigInt(chunk.byteLength);
            if (expectedLength !== null && count > expectedLength && !compressedProxy) throw new StorageError('invalid-response', 'The HTTP source exceeded its declared length.');
            yield chunk;
          }
          if (expectedLength !== null && count !== expectedLength && !(compressedProxy && BigInt(wireDecoder.bytesWritten) === expectedLength)) {
            throw new StorageError('invalid-response', 'The HTTP source body does not match its declared length.');
          }
        } catch (cause) { throw scope.error(cause); }
        finally { await scope.close(); }
      };
      return { statusCode, headers: Object.freeze(responseHeaders), contentLength,
        entityTag: wireDecoder ? undefined : upstream.headers.etag,
        stream: stream(), close: scope.close };
    } catch (cause) { const failure = scope.error(cause); await scope.close(); throw failure; }
  }

  async openRead(path: string, options: StorageReadOptions = {}): Promise<StorageReadHandle> {
    if (options.ifMatch !== undefined) throw new StorageError('not-supported', 'HTTP storage cannot guarantee a source version.');
    const requestedRange = normalizeRange(options.range);
    const response = await this.openResponse(path, { ...options, rangeHeader: rangeHeader(requestedRange) });
    try {
      if (response.statusCode < 200 || response.statusCode >= 300) throw httpFailure(response.statusCode, response.headers);
      let range: ClosedByteRange | null = null, totalSize = response.contentLength;
      const rangeHonored = response.statusCode === 206;
      if (rangeHonored) {
        if (!requestedRange) throw new StorageError('invalid-response', 'The HTTP source returned an unsolicited partial response.');
        const parsed = parseContentRange(response.headers['content-range']);
        range = { start: parsed.start, end: parsed.end }; totalSize = parsed.totalSize;
        if (totalSize !== null) {
          const expected = resolveRange(requestedRange, totalSize);
          if (!expected || range.start !== expected.start || range.end !== expected.end) throw new StorageError('invalid-response', 'The HTTP source returned a different byte range.');
        } else if (requestedRange.suffix !== undefined || range.start !== requestedRange.start
          || requestedRange.end !== null && range.end > requestedRange.end) throw new StorageError('invalid-response', 'The HTTP source range cannot be verified.');
      }
      return { ...response, rangeHonored, range, totalSize, version: null,
        contentType: response.headers['content-type'], acceptRanges: response.headers['accept-ranges'] };
    } catch (cause) { await response.close(); throw cause; }
  }

  async stat(path: string, options: StorageRequest = {}): Promise<StorageStat> {
    // The scheme root has no remote URL. Publication verifies it without
    // attempting a network request, while ordinary reads still need a URI.
    if (this.#inspectRoot && path === '/') {
      checkAbort(options.signal);
      if (this.#closed) throw new StorageError('closed', 'HTTP storage is closed.');
      return { kind: 'directory', synthetic: true, size: null, modified: null, created: null, version: null };
    }
    // Ordinary HTTP sources may reject HEAD. A successful real GET proves the
    // object; close its body before exposing the reported metadata.
    const handle = await this.openRead(path, options);
    try { return { kind: 'file', size: handle.totalSize, modified: null, created: null, version: null,
      sizeReliability: 'reported', versionReliability: 'unavailable' }; }
    finally { await handle.close(); }
  }

  async listPage(_path: string, options: StorageRequest = {}): Promise<never> {
    checkAbort(options.signal);
    if (this.#closed) throw new StorageError('closed', 'HTTP storage is closed.');
    throw new StorageError('not-supported', 'HTTP storage does not enumerate directories.');
  }

  async health(options: StorageRequest = {}) {
    checkAbort(options.signal);
    if (this.#closed) throw new StorageError('closed', 'HTTP storage is closed.');
    return { state: 'available' };
  }

  close(): Promise<void> {
    this.#closed = true;
    return this.#closing ??= Promise.resolve().then(async () => {
      await Promise.all([...this.#operations].map(scope => scope.close()));
      await Promise.allSettled([...this.#opening]);
    });
  }
}
