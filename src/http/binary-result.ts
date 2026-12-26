import { once } from 'node:events';
import type { IncomingMessage, OutgoingHttpHeader, ServerResponse } from 'node:http';
import { failureProperty } from '../core/operation-failure.js';
import { StorageError, checkAbort } from '../storage/errors.js';
import type { StorageResponseHandle, StorageResponseOptions } from '../storage/contracts.js';
export { singleRange } from '../storage/range.js';

type HeaderValue = number | string | readonly string[];
export type BinaryRequest = Pick<IncomingMessage, 'aborted' | 'method' | 'headers' | 'once' | 'removeListener'>
  & Partial<Pick<IncomingMessage, 'headersDistinct'>>;
type BinarySender<Result> = (request: BinaryRequest, response: ServerResponse) => Result;

interface BinaryBytesOptions {
  knownLength?: boolean;
  headers?: Readonly<Record<string, HeaderValue | undefined>>;
}

export class BinaryResult<Result = unknown> {
  declare send: BinarySender<Result>;

  constructor(send: BinarySender<Result>) { this.send = send; }

  /** Deferred streams acquire their reader only on send. The peer may have
   * left during route resolution, before a sender could subscribe to close.
   * Results with an existing reservation still own their own finalization. */
  static stream(open: BinarySender<Promise<void>>) {
    return new BinaryResult(async (request, response) => {
      if (request.aborted || response.destroyed || response.closed || response.socket?.destroyed) {
        if (!response.destroyed && !response.closed) response.destroy();
        return;
      }
      await open(request, response);
    });
  }

  static bytes(bytes: Uint8Array, contentType: string, { knownLength = true, headers }: BinaryBytesOptions = {}) {
    return new BinaryResult(async (request, response) => {
      if (headers) for (const [name, value] of Object.entries(headers)) if (value !== undefined) response.setHeader(name, value);
      response.setHeader('Content-Type', contentType);
      if (knownLength) response.setHeader('Content-Length', bytes.length);
      if (request.method !== 'HEAD') response.write(bytes);
      response.end();
    });
  }
}

export function contentDisposition(filename: string) {
  // ASP.NET ContentDispositionHeaderValue.SetHttpFileName replaces non-ASCII
  // characters in filename and retains Unicode in the RFC 5987 parameter.
  const safe = filename.replace(/[^\x20-\x7e]/g, '_').replace(/[\\"]/g, '\\$&');
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const token = /^[!#$%&'*+.^_`|~\w-]+$/.test(safe) ? safe : `"${safe}"`;
  return `attachment; filename=${token}; filename*=UTF-8''${encoded}`;
}

interface BinarySource extends StorageResponseHandle {
  modified?: string | null;
}

type OpenBinarySource = (options: StorageResponseOptions) => BinarySource | PromiseLike<BinarySource>;

interface BinaryStreamOptions {
  contentType?: string | null;
  filename?: string | null;
  requestHeaders?: StorageResponseOptions['requestHeaders'];
  preserveErrorHeaders?: readonly string[];
  physicalFile?: boolean;
  includeEntityTag?: boolean;
  includeSourceDate?: boolean;
  ranges?: boolean;
  attachment?: boolean;
}

interface BinaryFailure {
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  cause?: unknown;
}

function isFailureObject(error: unknown): error is BinaryFailure {
  return error !== null && (typeof error === 'object' || typeof error === 'function');
}

function streamCleanupFailure(primary: unknown, cleanup: unknown) {
  const message = failureProperty(primary, 'message') ?? 'Media stream and source cleanup failed.';
  const failure = new AggregateError([primary, cleanup], `${message}`, { cause: primary });
  return Object.assign(failure, Object.fromEntries(['code', 'status', 'statusCode']
    .filter(key => failureProperty(primary, key) !== undefined).map(key => [key, failureProperty(primary, key)])));
}

const storageStatuses: Readonly<Record<PropertyKey, number | undefined>> = { 'not-found': 404, 'permission-denied': 403, 'authentication-required': 403,
  'version-changed': 412, 'not-supported': 501, timeout: 504 };

export function isEntityTag(value: unknown): value is string {
  return typeof value === 'string' && /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/u.test(value);
}

export function vfsStreamResult(vfs: { openResponse(accessPath: string, options: StorageResponseOptions): ReturnType<OpenBinarySource> },
  accessPath: string, options?: BinaryStreamOptions) {
  return binaryStreamResult(readOptions => vfs.openResponse(accessPath, readOptions), options);
}

export function binaryStreamResult(openResponse: OpenBinarySource, {
  contentType, filename, requestHeaders, preserveErrorHeaders = [], physicalFile = false, includeEntityTag = false,
  includeSourceDate = true, ranges = true, attachment = false,
}: BinaryStreamOptions = {}) {
  return new BinaryResult(async (request, response) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.once('aborted', abort);
    response.once('close', abort);
    if (request.aborted || response.destroyed) abort();
    const previousHeaders = new Map<string, OutgoingHttpHeader | undefined>();
    // Node validates header values before storing them or writing a response.
    const headerResponse: { setHeader(name: string, value: unknown): unknown } = response;
    const sendHeader = (name: string, value: unknown) => { headerResponse.setHeader(name, value); };
    const setHeader = (name: string, value: HeaderValue | undefined) => {
      const key = name.toLowerCase();
      if (!previousHeaders.has(key)) previousHeaders.set(key, response.getHeader(name));
      sendHeader(name, value);
    };
    let handle: BinarySource | undefined, primary: unknown;
    let failed = false, cleanupFailed = false;
    try {
      // The pinned proxy uses GET even for HEAD; opening then closing preserves
      // upstream range metadata without consuming the media body.
      handle = await openResponse({ rangeHeader: ranges ? request.headers.range : undefined,
        ifRange: ranges ? request.headers['if-range'] : undefined, requestHeaders, signal: controller.signal });
      checkAbort(controller.signal);
      response.statusCode = handle.statusCode;
      if (attachment) setHeader('Content-Disposition', 'attachment');
      if (includeEntityTag && isEntityTag(handle.entityTag)) {
        setHeader('ETag', handle.entityTag);
      }
      if (physicalFile && handle.modified) {
        const modified = Math.floor(Date.parse(handle.modified) / 1000) * 1000;
        if (Number.isFinite(modified)) {
          setHeader('Last-Modified', new Date(modified).toUTCString());
          const since = Date.parse(request.headers['if-modified-since'] ?? ''), unmodified = Date.parse(request.headers['if-unmodified-since'] ?? '');
          const now = Date.now();
          const validUnmodified = Number.isFinite(unmodified) && unmodified <= now;
          if (validUnmodified && modified > unmodified) { response.statusCode = 412; response.end(); return; }
          if (!validUnmodified && Number.isFinite(since) && since <= now && modified <= since) {
            response.statusCode = 304; response.end(); return;
          }
        }
      }
      let upstreamType = false;
      for (const [name, value] of Object.entries(handle.headers)) {
        if (!includeSourceDate && name.toLowerCase() === 'last-modified') continue;
        if (!ranges && ['accept-ranges', 'content-range'].includes(name.toLowerCase())) continue;
        if (name.toLowerCase() === 'content-type') upstreamType = true;
        setHeader(name, value);
      }
      if (physicalFile || !response.hasHeader('Content-Type')) setHeader('Content-Type', contentType ?? 'application/octet-stream');
      if (!physicalFile) {
        if (upstreamType) {
          const type = String(response.getHeader('Content-Type')).split(';', 1)[0].trim().toLowerCase();
          if (type === 'text/html' || type === 'text/xml' || type === 'application/xml' || type.endsWith('+xml')
            || /(?:java|ecma)script$/u.test(type) || type === 'application/pdf') {
            setHeader('Content-Type', 'application/octet-stream');
          }
        }
        setHeader('X-Content-Type-Options', 'nosniff');
      }
      if (filename) setHeader('Content-Disposition', contentDisposition(filename));
      if (request.method === 'HEAD') { response.end(); return; }
      const declared = response.getHeader('Content-Length');
      const framed = declared !== undefined && ![204, 205, 304].includes(response.statusCode);
      if (framed && (Array.isArray(declared) || !/^\d+$/u.test(String(declared))
        || handle.contentLength != null && BigInt(String(declared)) !== BigInt(handle.contentLength))) {
        throw new StorageError('invalid-response', 'The media stream has conflicting length metadata.');
      }
      const length = handle.contentLength == null ? framed ? BigInt(String(declared)) : null : BigInt(handle.contentLength);
      let written = 0n, last: Uint8Array | undefined;
      for await (let chunk of handle.stream) {
        checkAbort(controller.signal);
        if (!chunk.byteLength) continue;
        written += BigInt(chunk.byteLength);
        if (length !== null && written > length) throw new StorageError('invalid-response', 'The media stream exceeded its declared length.');
        // A Content-Length reader can commit as soon as the last byte arrives.
        // Let the source confirm EOF before making that byte observable.
        if (written === length) {
          last = Uint8Array.of(chunk[chunk.byteLength - 1]);
          if (chunk.byteLength === 1) continue;
          chunk = chunk.subarray(0, -1);
        }
        if (!response.write(chunk)) await once(response, 'drain', { signal: controller.signal });
      }
      checkAbort(controller.signal);
      if (length !== null && written !== length) throw new StorageError('invalid-response', 'The media stream was truncated.');
      response.end(last);
    } catch (error) {
      failed = true; primary = error;
      if (response.headersSent || controller.signal.aborted) { response.destroy(); abort(); }
    } finally {
      request.removeListener('aborted', abort);
      response.removeListener('close', abort);
      try { await handle?.close(); }
      catch (error) {
        if (!failed) {
          throw isFailureObject(error) ? error : new Error('Media source cleanup failed.', { cause: error });
        }
        cleanupFailed = true;
        primary = streamCleanupFailure(primary, error);
      }
    }
    if (!failed) return;
    const error: BinaryFailure = isFailureObject(primary) ? primary : new Error('Media stream failed.', { cause: primary });
    if (response.headersSent || controller.signal.aborted) {
      if (!response.destroyed) response.destroy();
      if (cleanupFailed) throw error;
      return;
    }
    // An error response owns its body framing and type. Restore this send's
    // unpublished headers except source metadata explicitly retained by its
    // caller; existing outer response metadata remains authoritative.
    for (const [name, value] of previousHeaders) {
      if (preserveErrorHeaders.includes(name)) continue;
      if (value === undefined) response.removeHeader(name); else response.setHeader(name, value);
    }
    if (error.code === 'range-not-satisfiable') {
      const details = failureProperty(cleanupFailed ? error.cause : error, 'details');
      response.statusCode = 416;
      if (failureProperty(details, 'totalSize') != null) response.setHeader('Content-Range', `bytes */${failureProperty(details, 'totalSize')}`);
      if (failureProperty(details, 'contentType') || contentType) sendHeader('Content-Type', failureProperty(details, 'contentType') ?? contentType);
      if (filename) response.setHeader('Content-Disposition', contentDisposition(filename));
      sendHeader('Accept-Ranges', failureProperty(details, 'acceptRanges') || 'bytes');
      response.setHeader('Content-Length', '0');
      response.end();
      if (cleanupFailed) throw error;
      return;
    }
    // The property access applies JavaScript's property-key coercion.
    error.status ??= error.statusCode ?? storageStatuses[error.code as PropertyKey] ?? 502;
    throw error;
  });
}
