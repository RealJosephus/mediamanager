import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { ReadableStreamReadResult } from 'node:stream/web';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { StorageError, checkAbort, requireCapability, waitForStorageRead } from '@mediamanager/plugin-sdk/storage/errors';
import { baseName, isWithin, normalizePath, parentPath, validateName } from '@mediamanager/plugin-sdk/storage/paths';
import { isMultipartResponse, isTransformedResponse, normalizeRange, parseContentRange, rangeHeader, resolveRange, unsignedInteger } from '@mediamanager/plugin-sdk/storage/range';
import type {
  AdapterListOptions, StorageAdapter, StorageCapabilities, StorageDeleteOptions, StorageDirectoryEntry,
  StorageDirectoryPage, StorageMkdirOptions, StorageReadHandle, StorageReadOptions, StorageRenameOptions,
  StorageFetchRequest, StorageRequest, StorageWriteData, StorageWriteOptions, StorageWriteResult
} from '@mediamanager/plugin-sdk/storage/contracts';
import type { ClosedByteRange } from '@mediamanager/plugin-sdk/storage/range';

export interface WebDavConfiguration {
  baseUrl: string;
  credentialRef?: string;
  timeoutMs?: number | null;
  pageSize?: number | null;
  maxXmlBytes?: number | null;
  capabilities?: unknown;
}

export interface WebDavAdapterOptions {
  resolveCredential?(reference: string, options: { signal: AbortSignal }): unknown;
  fetch?(input: string | URL | Request, init?: StorageFetchRequest): Promise<Response>;
}

interface WebDavScope {
  cleanup: boolean;
  retained: boolean;
  done: Promise<void>;
  responseCloseFailures: StorageError[];
  signal: AbortSignal;
  abort(): void;
  progress(): void;
  error(error: unknown): StorageError;
  dispose(): void;
}

interface WebDavInfo extends StorageDirectoryEntry {
  size: bigint | null;
  modified: string | null;
  created: string | null;
  version: string | null;
  contentType: string | null;
}

interface WebDavResource {
  path: string;
  info: WebDavInfo;
}

interface WebDavMutation {
  method: 'PUT' | 'MOVE' | 'MKCOL' | 'DELETE';
  headers?: ConstructorParameters<typeof Headers>[0];
  body?: NonNullable<StorageFetchRequest['body']>;
  statuses: readonly number[];
  options: StorageRequest;
  errorContext?: { destinationExclusive?: boolean };
  scope?: WebDavScope;
  accepted?(): void;
}

interface WebDavCursor {
  path: string;
  digest: string;
  offset: number;
}

type WebDavOperation = 'propfind' | 'read' | 'write' | 'mkdir' | 'delete' | 'rename';
type UploadItem = IteratorResult<unknown, unknown>;
interface UploadIterator {
  next(): UploadItem | PromiseLike<UploadItem>;
  return?(): UploadItem | PromiseLike<UploadItem>;
}
type UploadSource = { [Symbol.asyncIterator]?: () => UploadIterator; [Symbol.iterator]?: () => UploadIterator };

const redirectStatuses = new Set([300, 301, 302, 303, 304, 305, 306, 307, 308]);
const configurationKeys = new Set(['baseUrl', 'credentialRef', 'timeoutMs', 'pageSize', 'maxXmlBytes', 'capabilities']);
const capabilityKeys = new Set(['create', 'replace', 'conditionalWrite', 'mkdir', 'delete', 'rename']);
const propfindBody = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:creationdate/><d:getetag/><d:getcontenttype/></d:prop></d:propfind>`;
const xmlParser = new XMLParser({
  ignoreAttributes: false,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: true,
  ignoreDeclaration: true,
  ignorePiTags: true,
});

const statusCodes: Readonly<Record<number, string | undefined>> = {
  401: 'authentication-required', 403: 'permission-denied', 404: 'not-found',
  405: 'not-supported', 408: 'timeout', 409: 'version-changed', 412: 'version-changed',
  416: 'range-not-satisfiable', 423: 'unavailable', 429: 'rate-limited',
  500: 'unavailable', 501: 'not-supported', 502: 'unavailable', 503: 'unavailable',
  504: 'timeout', 507: 'unavailable',
};

function statusError(status: number, operation: WebDavOperation, retryAfter: string | null = null,
  { destinationExclusive = false }: { destinationExclusive?: boolean } = {}): StorageError {
  let code = statusCodes[status] ?? 'unavailable';
  if (operation === 'mkdir' && status === 405) code = 'already-exists';
  if (status === 412 && destinationExclusive) code = 'already-exists';
  return new StorageError(code, `The WebDAV ${operation} operation failed.`, { status, operation, retryAfter });
}

function invalidResponse(message: string): StorageError {
  return new StorageError('invalid-response', message);
}

function pathPart(reference: string): string {
  const end = reference.search(/[?#]/u);
  const withoutQuery = end < 0 ? reference : reference.slice(0, end);
  const absolute = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*(.*)$/su.exec(withoutQuery);
  if (absolute) return absolute[1] || '/';
  if (withoutQuery.startsWith('//')) {
    const slash = withoutQuery.indexOf('/', 2);
    return slash < 0 ? '/' : withoutQuery.slice(slash);
  }
  return withoutQuery;
}

function validateRawReferencePath(reference: unknown, errorFactory: () => Error): void {
  if (typeof reference !== 'string' || !reference || /[\r\n\0\\]/u.test(reference)) throw errorFactory();
  const path = pathPart(reference);
  const segments = path.split('/');
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (!segment) {
      if (index !== 0 && index !== segments.length - 1) throw errorFactory();
      continue;
    }
    let decoded: string;
    try { decoded = decodeURIComponent(segment); }
    catch { throw errorFactory(); }
    if (decoded === '.' || decoded === '..' || /[/\\\0]/u.test(decoded)) throw errorFactory();
  }
}

function decodedPathSegments(url: URL, errorFactory: () => Error): string[] {
  const encoded = url.pathname.split('/');
  if (encoded[0] === '') encoded.shift();
  if (encoded.at(-1) === '') encoded.pop();
  const decoded: string[] = [];
  for (const segment of encoded) {
    if (!segment) throw errorFactory();
    let value: string;
    try { value = decodeURIComponent(segment); }
    catch { throw errorFactory(); }
    if (!value || value === '.' || value === '..' || /[/\\\0]/u.test(value)) throw errorFactory();
    decoded.push(value);
  }
  return decoded;
}

function parseBaseUrl(value: unknown): URL {
  if (typeof value !== 'string' || !value) throw new TypeError('WebDAV baseUrl is required.');
  const invalid = () => new TypeError('The WebDAV base URL is invalid.');
  validateRawReferencePath(value, invalid);
  let url: URL;
  try { url = new URL(value); }
  catch { throw invalid(); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw invalid();
  decodedPathSegments(url, invalid);
  url.pathname = `${url.pathname.replace(/\/*$/u, '')}/`;
  return url;
}

function list(value: unknown): readonly unknown[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nodeText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (isRecord(value) && typeof value['#text'] === 'string') return value['#text'].trim();
  return null;
}

function namespaceBindings(node: unknown, inherited: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  if (!isRecord(node)) return inherited;
  let bindings: Map<string, string> | undefined;
  for (const [key, value] of Object.entries(node)) {
    if (key === '@_xmlns') {
      bindings ??= new Map(inherited);
      bindings.set('', String(value));
    } else if (key.startsWith('@_xmlns:')) {
      bindings ??= new Map(inherited);
      bindings.set(key.slice(8), String(value));
    }
  }
  return bindings ?? inherited;
}

function qualifiedName(name: string) {
  const separator = name.indexOf(':');
  return separator < 0 ? { prefix: '', local: name }
    : { prefix: name.slice(0, separator), local: name.slice(separator + 1) };
}

function normalizeDavNode(node: unknown, namespaces: ReadonlyMap<string, string>): unknown {
  if (!node || typeof node !== 'object') return node;
  const normalized: Record<string, unknown> = Object.create(null);
  const children: [string, unknown][] = Object.entries(node);
  for (const [key, value] of children) {
    if (key.startsWith('@_')) continue;
    if (key === '#text') { normalized[key] = value; continue; }
    const { prefix, local } = qualifiedName(key);
    const items: unknown[] = [];
    for (const item of list(value)) {
      const childNamespaces = namespaceBindings(item, namespaces);
      const namespace = childNamespaces.get(prefix);
      if (!local || (prefix && !namespace)) throw invalidResponse('WebDAV returned an invalid XML namespace.');
      if (namespace === 'DAV:') items.push(normalizeDavNode(item, childNamespaces));
    }
    if (!items.length) continue;
    if (Object.hasOwn(normalized, local)) {
      const existing = normalized[local];
      if (Array.isArray(existing)) existing.push(...items);
      else normalized[local] = [existing, ...items];
    } else normalized[local] = items.length === 1 ? items[0] : items;
  }
  return normalized;
}

function normalizeDavDocument(parsed: unknown): unknown {
  if (!isRecord(parsed)) throw invalidResponse('WebDAV returned an invalid XML document.');
  const roots = Object.entries(parsed).filter(([key]) => !key.startsWith('?') && !key.startsWith('@_'));
  if (roots.length !== 1) throw invalidResponse('WebDAV returned an invalid XML document.');
  const [qualifiedRoot, rootNode] = roots[0];
  const namespaces = namespaceBindings(rootNode, new Map());
  const { prefix, local } = qualifiedName(qualifiedRoot);
  if (local !== 'multistatus' || namespaces.get(prefix) !== 'DAV:') {
    throw invalidResponse('WebDAV returned a multistatus document outside the DAV namespace.');
  }
  return normalizeDavNode(rootNode, namespaces);
}

function statusCode(value: unknown): number {
  const match = /^HTTP\/(?:1\.[01]|2(?:\.0)?)\s+(\d{3})(?:\s|$)/iu.exec(nodeText(value) ?? '');
  if (!match) throw invalidResponse('WebDAV returned an invalid multistatus status line.');
  return Number(match[1]);
}

function propertyText(properties: Readonly<Record<string, unknown>>, name: string): string | null {
  if (!Object.hasOwn(properties, name)) return null;
  if (Array.isArray(properties[name])) throw invalidResponse(`WebDAV repeated the ${name} property.`);
  const value = nodeText(properties[name]);
  if (value === null) throw invalidResponse(`WebDAV returned an invalid ${name} property.`);
  return value || null;
}

function lastModified(properties: Readonly<Record<string, unknown>>): string | null {
  const value = propertyText(properties, 'getlastmodified');
  if (value === null) return null;
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(value)
    || !Number.isFinite(Date.parse(value))) {
    throw invalidResponse('WebDAV returned an invalid last-modified date.');
  }
  const timestamp = Date.parse(value);
  return new Date(timestamp).toISOString();
}

function entityTag(value: string | null): string | null {
  if (value === null) return null;
  if (/[\r\n\0]/u.test(value) || !/^(?:W\/)?"[^"\r\n]*"$/u.test(value)) {
    throw invalidResponse('WebDAV returned an invalid entity tag.');
  }
  return value;
}

function strongEntityTag(value: unknown, operation = 'operation'): string {
  if (typeof value !== 'string' || !/^"[^"\r\n\0]*"$/u.test(value)) {
    throw new StorageError('not-supported', `The WebDAV ${operation} requires a strong entity tag.`);
  }
  return value;
}

function safeHeader(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || /[\r\n\0]/u.test(value)) throw new TypeError(`${label} is invalid.`);
  return value;
}

function validateIfRange(value: unknown): asserts value is string {
  const header = safeHeader(value, 'WebDAV If-Range');
  if (/^W\/"[^"\r\n\0]*"$/u.test(header)) {
    throw new StorageError('not-supported', 'WebDAV If-Range does not accept weak entity tags.');
  }
  if (/^"[^"\r\n\0]*"$/u.test(header)) return;
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(header)
    || !Number.isFinite(Date.parse(header))) {
    throw new TypeError('WebDAV If-Range must be a strong entity tag or an HTTP date.');
  }
}

function responseInfo(path: string, properties: unknown): WebDavInfo {
  if (!isRecord(properties) || !Object.hasOwn(properties, 'resourcetype')) {
    throw invalidResponse('WebDAV omitted the resource type.');
  }
  const resourceType = properties.resourcetype;
  const directory = resourceType && typeof resourceType === 'object' && !Array.isArray(resourceType)
    && Object.hasOwn(resourceType, 'collection');
  if (Array.isArray(resourceType)) throw invalidResponse('WebDAV repeated the resource type.');
  let size: bigint | null = null;
  if (!directory) {
    const length = propertyText(properties, 'getcontentlength');
    if (length !== null) {
      try { size = unsignedInteger(length, 'object size'); }
      catch { throw invalidResponse('WebDAV returned an invalid object size.'); }
    }
  }
  const version = entityTag(propertyText(properties, 'getetag'));
  return {
    name: baseName(path), kind: directory ? 'directory' : 'file', size,
    modified: lastModified(properties),
    created: propertyText(properties, 'creationdate'),
    version,
    contentType: propertyText(properties, 'getcontenttype'),
    sizeReliability: size === null ? 'unavailable' : 'reported',
    versionReliability: version === null ? 'unavailable' : version.startsWith('W/') ? 'weak' : 'strong',
  };
}

function exactLength(value: string | null): bigint | null {
  if (value === null) return null;
  if (!/^\d+$/u.test(value)) throw invalidResponse('WebDAV returned an invalid content length.');
  return BigInt(value);
}

function observationDigest(entries: readonly WebDavInfo[]): string {
  const records = entries.map((entry): [string, string, string | null, string | null, string | null, string | null] => [
    entry.name, entry.kind, entry.size === null ? null : String(entry.size), entry.modified, entry.created, entry.version,
  ]).sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0);
  return createHash('sha256').update(JSON.stringify(records)).digest('hex');
}

function isDirectoryCursor(cursor: unknown, path: string): cursor is WebDavCursor {
  return isRecord(cursor) && Object.keys(cursor).every((key) => ['path', 'digest', 'offset'].includes(key))
    && cursor.path === path && typeof cursor.digest === 'string' && /^[a-f0-9]{64}$/u.test(cursor.digest)
    && typeof cursor.offset === 'number' && Number.isSafeInteger(cursor.offset) && cursor.offset >= 1;
}

const cleanupFailure = (reason: unknown, message: string): StorageError => reason instanceof StorageError ? reason
  : Object.assign(new StorageError('unavailable', message), { cause: reason });
const combinedFailure = (errors: readonly StorageError[]): StorageError => errors.length === 1 ? errors[0]
  : Object.assign(new StorageError(errors[0].code, errors[0].message, errors[0].details),
    { cause: new AggregateError(errors, errors[0].message, { cause: errors[0] }), errors });
const expectedAbort = (error: unknown, scope: WebDavScope): boolean => {
  const reason: Readonly<Record<string, unknown>> = Object(error);
  return scope.signal.aborted
    && (error === scope.signal.reason || reason.name === 'AbortError' || reason.code === 'ABORT_ERR');
};

export class WebDavAdapter implements StorageAdapter {
  #baseUrl;
  #baseSegments;
  #credentialRef;
  #resolveCredential;
  #fetch;
  #timeoutMs;
  #pageSize;
  #maxXmlBytes;
  #closed = false;
  #operations = new Set<WebDavScope>();
  #cleanupFailures: StorageError[] = [];
  #creates = new Set<Promise<StorageError[]>>();
  #closePromise?: Promise<void>;
  readonly capabilities: StorageCapabilities;

  constructor(config: WebDavConfiguration,
    { resolveCredential, fetch: fetchImplementation = globalThis.fetch }: WebDavAdapterOptions = {}) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('WebDAV configuration must be an object.');
    if (Object.keys(config).some((key) => !configurationKeys.has(key))) throw new TypeError('WebDAV configuration contains unsupported fields.');
    this.#baseUrl = parseBaseUrl(config.baseUrl);
    this.#baseSegments = decodedPathSegments(this.#baseUrl, () => new TypeError('The WebDAV base URL is invalid.'));
    this.#credentialRef = config.credentialRef;
    if (this.#credentialRef !== undefined && (typeof this.#credentialRef !== 'string' || !this.#credentialRef)) {
      throw new TypeError('WebDAV credentialRef must be a nonempty string.');
    }
    if (this.#credentialRef !== undefined && typeof resolveCredential !== 'function') throw new TypeError('A credential resolver is required.');
    if (typeof fetchImplementation !== 'function') throw new TypeError('A fetch implementation is required.');
    this.#resolveCredential = resolveCredential;
    this.#fetch = fetchImplementation;
    this.#timeoutMs = config.timeoutMs ?? 30000;
    this.#pageSize = config.pageSize ?? 200;
    this.#maxXmlBytes = config.maxXmlBytes ?? 8 * 1024 * 1024;
    for (const value of [this.#timeoutMs, this.#pageSize, this.#maxXmlBytes]) {
      if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('WebDAV limits must be positive safe integers.');
    }
    if (this.#timeoutMs > 2147483647) throw new TypeError('The WebDAV timeout exceeds the timer range.');
    const declared = config.capabilities ?? {};
    if (!isRecord(declared)
      || Object.keys(declared).some((key) => !capabilityKeys.has(key))
      || Object.values(declared).some((value) => typeof value !== 'boolean')) {
      throw new TypeError('WebDAV capabilities must contain only supported boolean fields.');
    }
    if (declared.conditionalWrite === true && declared.replace !== true) {
      throw new TypeError('WebDAV conditionalWrite requires replace capability.');
    }
    this.capabilities = Object.freeze({
      randomRead: 'conditional', reliableLength: false, reliableVersion: false, directorySnapshot: false,
      create: declared.create === true, replace: declared.replace === true,
      conditionalWrite: declared.conditionalWrite === true,
      mkdir: declared.mkdir === true, delete: declared.delete === true, rename: declared.rename === true,
      atomicReplace: false, directLease: false, watch: false,
    });
  }

  #scope(options: StorageRequest, { cleanup = false, retained = false } = {}): WebDavScope {
    checkAbort(options.signal);
    if (this.#closed && !cleanup) throw new StorageError('closed', 'The WebDAV adapter is closed.');
    const deadline = options.deadline;
    const timeRemaining = () => deadline === undefined ? this.#timeoutMs : Math.min(this.#timeoutMs, deadline - Date.now());
    const timeout = timeRemaining();
    if (!Number.isFinite(timeout)) throw new TypeError('The operation deadline must be a timestamp.');
    if (timeout <= 0) throw new StorageError('timeout', 'The storage operation deadline expired.');
    const controller = new AbortController();
    let timedOut = false;
    const completed = Promise.withResolvers<void>();
    const onAbort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const expire = () => {
      if (controller.signal.aborted) return;
      timedOut = true;
      controller.abort();
    };
    let timer = setTimeout(expire, timeout).unref();
    const scope: WebDavScope = {
      cleanup, retained,
      done: completed.promise,
      responseCloseFailures: [],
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
        const cause: Readonly<Record<string, unknown>> = Object(error);
        let result: StorageError;
        if (timedOut && cause.code === 'cancelled') result = new StorageError('timeout', 'The storage operation timed out.');
        else if (error instanceof StorageError) return error;
        else if (controller.signal.aborted) result = new StorageError(timedOut ? 'timeout' : 'cancelled', timedOut ? 'The storage operation timed out.' : 'The storage operation was cancelled.');
        else result = new StorageError('unavailable', 'The WebDAV transport failed.');
        Object.defineProperty(result, 'cause', { value: error });
        return result;
      },
      dispose: () => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        this.#operations.delete(scope);
        if (!retained && !cleanup) {
          this.#cleanupFailures.push(...scope.responseCloseFailures);
          if (this.#cleanupFailures.length > 256) this.#cleanupFailures.splice(0, this.#cleanupFailures.length - 256);
        }
        completed.resolve();
      },
    };
    this.#operations.add(scope);
    return scope;
  }

  #url(path: string, directory = false): URL {
    path = normalizePath(path);
    const url = new URL(this.#baseUrl);
    const suffix = path === '/' ? '' : path.slice(1).split('/').map((part) => encodeURIComponent(part)).join('/');
    url.pathname = `${this.#baseUrl.pathname}${suffix}${directory && suffix && !suffix.endsWith('/') ? '/' : ''}`;
    return url;
  }

  #pathFromHref(value: unknown, requestUrl: URL): string {
    const href = nodeText(value);
    if (!href) throw invalidResponse('WebDAV returned an invalid resource href.');
    validateRawReferencePath(href, () => invalidResponse('WebDAV returned an unsafe resource href.'));
    let url: URL;
    try { url = new URL(href, requestUrl); }
    catch { throw invalidResponse('WebDAV returned an invalid resource href.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== this.#baseUrl.origin || url.username || url.password || url.search || url.hash) {
      throw invalidResponse('WebDAV returned a resource href outside the configured origin.');
    }
    const segments = decodedPathSegments(url, () => invalidResponse('WebDAV returned an unsafe resource href.'));
    if (segments.length < this.#baseSegments.length
      || this.#baseSegments.some((segment, index) => segments[index] !== segment)) {
      throw invalidResponse('WebDAV returned a resource href outside the configured collection.');
    }
    const relative = segments.slice(this.#baseSegments.length);
    for (const segment of relative) validateName(segment);
    return normalizePath(`/${relative.join('/')}`);
  }

  async #headers(scope: WebDavScope, initial: ConstructorParameters<typeof Headers>[0] = {}): Promise<Headers> {
    const headers = new Headers(initial);
    if (this.#credentialRef !== undefined && this.#resolveCredential) {
      let credential: unknown;
      try { credential = await this.#resolveCredential(this.#credentialRef, { signal: scope.signal }); }
      catch (error) {
        if (scope.signal.aborted || error instanceof StorageError && error.code === 'cancelled') throw error;
        throw new StorageError('authentication-required', 'WebDAV credentials are unavailable.');
      }
      if (typeof credential !== 'string' || !credential || /[\r\n\0]/u.test(credential)) {
        throw new StorageError('authentication-required', 'WebDAV credentials are unavailable.');
      }
      headers.set('Authorization', credential);
    }
    checkAbort(scope.signal);
    return headers;
  }

  async #cancelBody(response: Response | undefined, scope: WebDavScope, preserveFailure = false): Promise<void> {
    if (response?.body && !response.bodyUsed) {
      try { await response.body.cancel(); }
      catch (error) {
        if (preserveFailure) throw error;
        if (!expectedAbort(error, scope)) throw cleanupFailure(error, 'The WebDAV response did not close.');
      }
    }
  }

  async #xmlBody(response: Response): Promise<readonly unknown[]> {
    const parts: Buffer[] = [];
    let count = 0;
    const body: ReadableStream<Uint8Array> | null = response.body;
    for await (const chunk of body ?? []) {
      count += chunk.byteLength;
      if (count > this.#maxXmlBytes) throw invalidResponse('The WebDAV response exceeded the metadata size limit.');
      parts.push(Buffer.from(chunk));
    }
    let xml: string;
    try { xml = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)); }
    catch { throw invalidResponse('WebDAV returned metadata that is not valid UTF-8.'); }
    if (!xml || /<!DOCTYPE|<!ENTITY/iu.test(xml) || XMLValidator.validate(xml) !== true) {
      throw invalidResponse('WebDAV returned malformed XML.');
    }
    let parsed: unknown;
    try { parsed = xmlParser.parse(xml); }
    catch { throw invalidResponse('WebDAV returned malformed XML.'); }
    const root = normalizeDavDocument(parsed);
    if (!isRecord(root)) throw invalidResponse('WebDAV returned an invalid multistatus document.');
    return list(root.response);
  }

  #parseResponse(node: unknown, requestUrl: URL, operation: WebDavOperation): WebDavResource {
    if (!isRecord(node) || Array.isArray(node.href)) {
      throw invalidResponse('WebDAV returned an invalid resource response.');
    }
    const path = this.#pathFromHref(node.href, requestUrl);
    const successful: unknown[] = [];
    const failures: number[] = [];
    for (const propstat of list(node.propstat)) {
      if (!isRecord(propstat)) throw invalidResponse('WebDAV returned an invalid property response.');
      const status = statusCode(propstat.status);
      if (status >= 200 && status < 300) successful.push(propstat.prop);
      else failures.push(status);
    }
    if (!successful.length) {
      const status = node.status === undefined ? failures[0] : statusCode(node.status);
      if (!status) throw invalidResponse('WebDAV returned no successful properties for a resource.');
      throw statusError(status, operation);
    }
    const properties: Record<string, unknown> = Object.create(null);
    for (const prop of successful) {
      if (!isRecord(prop)) throw invalidResponse('WebDAV returned invalid resource properties.');
      for (const [key, value] of Object.entries(prop)) {
        if (Object.hasOwn(properties, key)) throw invalidResponse(`WebDAV repeated the ${key} property.`);
        properties[key] = value;
      }
    }
    return { path, info: responseInfo(path, properties) };
  }

  async #propfind(path: string, depth: 0 | 1, options: StorageRequest = {}): Promise<WebDavResource[]> {
    path = normalizePath(path);
    const scope = this.#scope(options);
    const requestUrl = this.#url(path, depth === 1);
    let response: Response | undefined;
    let result: WebDavResource[] = [];
    const errors: StorageError[] = [];
    try {
      const headers = await this.#headers(scope, {
        Depth: String(depth), 'Content-Type': 'application/xml; charset=utf-8', 'Accept-Encoding': 'identity',
      });
      response = await this.#fetch(requestUrl, {
        method: 'PROPFIND', headers, body: propfindBody, redirect: 'manual', signal: scope.signal,
      });
      checkAbort(scope.signal);
      if (redirectStatuses.has(response.status)) throw invalidResponse('WebDAV redirects are not allowed.');
      if (response.status !== 207) {
        if (response.status >= 200 && response.status < 300) throw invalidResponse('WebDAV returned an unexpected successful PROPFIND status.');
        throw statusError(response.status, 'propfind', response.headers.get('retry-after'));
      }
      const nodes = await this.#xmlBody(response);
      checkAbort(scope.signal);
      result = nodes.map((node) => this.#parseResponse(node, requestUrl, 'propfind'));
    } catch (error) { errors.push(scope.error(error)); }
    finally {
      try { await this.#cancelBody(response, scope); }
      catch (error) {
        const failure = cleanupFailure(error, 'The WebDAV response did not close.');
        errors.push(failure); scope.responseCloseFailures.push(failure);
      }
      finally { scope.dispose(); }
    }
    if (errors.length) throw combinedFailure(errors);
    return result;
  }

  async health(options: StorageRequest = {}) {
    try { await this.stat('/', options); return { state: 'available' }; }
    catch (error) {
      if (!(error instanceof StorageError) || ['cancelled', 'closed'].includes(error.code)) throw error;
      const retryAfter = error.details.retryAfter;
      return { state: error.code, retryAfter: typeof retryAfter === 'string' || typeof retryAfter === 'number' ? retryAfter : null };
    }
  }

  async stat(path: string, options: StorageRequest = {}): Promise<WebDavInfo> {
    path = normalizePath(path);
    const responses = await this.#propfind(path, 0, options);
    if (responses.length !== 1 || responses[0].path !== path) throw invalidResponse('WebDAV returned the wrong resource for a property request.');
    return responses[0].info;
  }

  async listPage(path: string, options: AdapterListOptions = {}): Promise<StorageDirectoryPage> {
    path = normalizePath(path);
    const cursor = options.cursor ?? null;
    if (cursor !== null && !isDirectoryCursor(cursor, path)) throw new TypeError('The WebDAV cursor is invalid.');
    const responses = await this.#propfind(path, 1, options);
    const seen = new Set<string>();
    let self: WebDavInfo | null = null;
    const entries: WebDavInfo[] = [];
    for (const response of responses) {
      if (seen.has(response.path)) throw new StorageError('incomplete-listing', 'WebDAV repeated a normalized directory entry.');
      seen.add(response.path);
      if (response.path === path) { self = response.info; continue; }
      if (parentPath(response.path) !== path) throw invalidResponse('WebDAV returned a resource that is not a direct child of the requested directory.');
      validateName(response.info.name);
      entries.push(response.info);
    }
    if (!self) throw invalidResponse('WebDAV omitted the requested directory from its listing.');
    if (self.kind !== 'directory') throw new StorageError('not-directory', 'The WebDAV object is not a directory.');
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    // Depth 1 already returned every child. Aggregate consumers can use that
    // response directly; independent cursors still validate their next read.
    if (!cursor && options.preferCompletePage) return {
      entries, complete: true, nextCursor: null, consistency: 'weak', snapshot: null, deletionSafe: false,
    };
    const digest = observationDigest(entries);
    if (cursor && cursor.digest !== digest) throw new StorageError('version-changed', 'The WebDAV directory changed during enumeration.');
    const offset = cursor?.offset ?? 0;
    if (offset >= entries.length && offset !== 0) throw new TypeError('The WebDAV cursor is outside the directory listing.');
    const pageEntries = entries.slice(offset, offset + this.#pageSize);
    const nextOffset = offset + pageEntries.length;
    const complete = nextOffset === entries.length;
    return {
      entries: pageEntries,
      complete,
      nextCursor: complete ? null : { path, digest, offset: nextOffset },
      consistency: 'weak',
      snapshot: null,
      deletionSafe: false,
    };
  }

  async resolveStreamSource(path: string, options: StorageRequest = {}) {
    const scope = this.#scope(options);
    try {
      const headers = await this.#headers(scope);
      return { url: this.#url(path).href, headers: Object.fromEntries(headers), redirectAllowed: !headers.has('Authorization') };
    } finally { scope.dispose(); }
  }

  async openRead(path: string, options: StorageReadOptions = {}): Promise<StorageReadHandle<AsyncGenerator<Uint8Array>>> {
    path = normalizePath(path);
    const requestedRange = normalizeRange(options.range);
    if (options.ifMatch !== undefined) strongEntityTag(options.ifMatch, 'conditional read');
    if (options.ifRange !== undefined) validateIfRange(options.ifRange);
    const metadata = await this.stat(path, options);
    if (metadata.kind !== 'file') throw new StorageError('is-directory', 'The WebDAV object is a directory.');
    if (options.ifMatch && metadata.version && metadata.version !== options.ifMatch) {
      throw new StorageError('version-changed', 'The WebDAV object version changed.');
    }
    const scope = this.#scope(options);
    let response: Response | undefined;
    try {
      const headers = await this.#headers(scope, { 'Accept-Encoding': 'identity' });
      const rangeRequestHeader = rangeHeader(requestedRange);
      if (rangeRequestHeader !== undefined) headers.set('Range', rangeRequestHeader);
      if (options.ifMatch) headers.set('If-Match', options.ifMatch);
      if (options.ifRange) headers.set('If-Range', options.ifRange);
      response = await this.#fetch(this.#url(path), { method: 'GET', headers, redirect: 'manual', signal: scope.signal });
      checkAbort(scope.signal);
      scope.progress();
      if (redirectStatuses.has(response.status)) throw invalidResponse('WebDAV redirects are not allowed.');
      if (![200, 206].includes(response.status)) {
        const error = statusError(response.status, 'read', response.headers.get('retry-after'));
        if (response.status === 416) {
          const total = /^bytes \*\/(\d+)$/u.exec(response.headers.get('content-range') ?? '');
          throw new StorageError(error.code, error.message, {
            ...error.details, totalSize: total ? BigInt(total[1]) : null,
            contentType: response.headers.get('content-type'), acceptRanges: response.headers.get('accept-ranges'),
          });
        }
        throw error;
      }
      if (isTransformedResponse(response.headers)) throw invalidResponse('WebDAV returned transformed media.');
      if ((response.headers.get('content-encoding') ?? 'identity').toLowerCase() !== 'identity') {
        throw invalidResponse('WebDAV encoded a raw byte response.');
      }
      const version = entityTag(response.headers.get('etag'));
      if (options.ifMatch && version !== options.ifMatch) {
        throw new StorageError(version ? 'version-changed' : 'not-supported', 'WebDAV did not prove the requested object version.');
      }
      if (response.status === 206 && typeof options.ifRange === 'string') {
        if (/^"[^"\r\n\0]*"$/u.test(options.ifRange)) {
          if (version !== options.ifRange) {
            throw new StorageError(version ? 'version-changed' : 'not-supported', 'WebDAV returned a different entity for the conditional range.');
          }
        } else {
          const modified = response.headers.get('last-modified');
          const expectedTime = Date.parse(options.ifRange), actualTime = modified ? Date.parse(modified) : Number.NaN;
          if (!Number.isFinite(actualTime) || actualTime !== expectedTime) {
            throw new StorageError(modified ? 'version-changed' : 'not-supported', 'WebDAV returned a different modification date for the conditional range.');
          }
        }
      }
      const rangeHonored = response.status === 206;
      let range: ClosedByteRange | null = null;
      let totalSize: bigint | null = null;
      const contentLength = exactLength(response.headers.get('content-length'));
      if (rangeHonored) {
        if (!requestedRange) throw invalidResponse('WebDAV returned an unsolicited partial response.');
        if (isMultipartResponse(response.headers.get('content-type'))) throw invalidResponse('WebDAV returned multiple parts for a single range.');
        const parsed = parseContentRange(response.headers.get('content-range'));
        range = { start: parsed.start, end: parsed.end };
        totalSize = parsed.totalSize;
        if (contentLength !== null && contentLength !== range.end - range.start + 1n) {
          throw invalidResponse('The WebDAV range length is inconsistent.');
        }
        if (totalSize !== null) {
          const expected = resolveRange(requestedRange, totalSize);
          if (!expected || range.start !== expected.start || range.end !== expected.end) throw invalidResponse('WebDAV returned a different byte range.');
        } else if (requestedRange.suffix !== undefined || range.start !== requestedRange.start
          || requestedRange.end !== null && range.end > requestedRange.end) {
          throw invalidResponse('The WebDAV range cannot be verified.');
        }
      } else {
        if (response.headers.has('content-range')) throw invalidResponse('WebDAV returned a full response with a partial range header.');
        totalSize = contentLength;
      }
      const readResponse = response;
      const expectedLength = range ? range.end - range.start + 1n : contentLength;
      let closing: Promise<void> | undefined;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let readFailed = false, readFailure: unknown;
      const aborted = () => { void close().catch(() => {}); };
      const close = () => {
        if (closing) return closing;
        scope.signal.removeEventListener('abort', aborted);
        closing = Promise.resolve().then(async () => {
          const failures: StorageError[] = [];
          try { if (reader) await reader.cancel(); else await readResponse.body?.cancel(); }
          catch (error) {
            // An errored ReadableStream repeats its stored read rejection from
            // cancel(). It is the already delivered transport failure, not a
            // second failure releasing the response.
            if (!(readFailed && readFailure instanceof Error && error === readFailure) && !expectedAbort(error, scope)) {
              failures.push(cleanupFailure(error, 'The WebDAV read did not close.'));
            }
          } finally {
            try { reader?.releaseLock(); }
            catch (error) { failures.push(cleanupFailure(error, 'The WebDAV read lock did not release.')); }
            finally { scope.responseCloseFailures.push(...failures); scope.abort(); scope.dispose(); }
          }
          if (failures.length) throw combinedFailure(failures);
        });
        return closing;
      };
      scope.signal.addEventListener('abort', aborted, { once: true });
      async function* stream(): AsyncGenerator<Uint8Array> {
        let count = 0n;
        const errors: StorageError[] = [];
        try {
          if (closing) throw new StorageError('closed', 'The read handle is closed.');
          const body: ReadableStream<Uint8Array> | null = readResponse.body;
          reader = body?.getReader();
          if (reader) while (true) {
            let part: ReadableStreamReadResult<Uint8Array>;
            try { part = await reader.read(); }
            catch (error) { readFailed = true; readFailure = error; throw error; }
            const { value, done } = part;
            checkAbort(scope.signal);
            if (done) break;
            count += BigInt(value.byteLength);
            if (expectedLength !== null && count > expectedLength) throw invalidResponse('WebDAV sent more bytes than declared.');
            if (value.byteLength) scope.progress();
            yield value;
          }
          if (expectedLength !== null && count !== expectedLength) throw invalidResponse('The WebDAV read ended before its declared length.');
        } catch (error) { errors.push(scope.error(error)); }
        finally {
          try { await close(); } catch (error) { errors.push(cleanupFailure(error, 'The WebDAV read did not close.')); }
          if (errors.length) throw combinedFailure(errors);
        }
      }
      return {
        stream: stream(), rangeHonored, range, totalSize, contentLength, version, modified: response.headers.get('last-modified'),
        contentType: response.headers.get('content-type'), acceptRanges: response.headers.get('accept-ranges'), close,
      };
    } catch (error) {
      const errors = [scope.error(error)];
      try { await this.#cancelBody(response, scope); }
      catch (cleanup) {
        const failure = cleanupFailure(cleanup, 'The WebDAV response did not close.');
        errors.push(failure); scope.responseCloseFailures.push(failure); scope.abort();
      }
      finally { scope.dispose(); }
      throw combinedFailure(errors);
    }
  }

  #writeCapabilities(options: StorageWriteOptions): void {
    if (options.overwrite === false && options.ifMatch !== undefined) throw new TypeError('A create-only WebDAV write cannot also require an existing version.');
    if (options.overwrite === false) requireCapability(this, 'create');
    else if (options.ifMatch !== undefined) {
      requireCapability(this, 'replace');
      requireCapability(this, 'conditionalWrite');
    } else {
      requireCapability(this, 'create');
      requireCapability(this, 'replace');
    }
  }

  async #mutation(operation: WebDavOperation, path: string, { method, headers: initialHeaders = {}, body, statuses, options,
    errorContext = {}, scope: admittedScope, accepted }: WebDavMutation): Promise<{ version: string | null }> {
    const scope = admittedScope ?? this.#scope(options);
    let response: Response | undefined;
    let version: string | null = null;
    let failure: StorageError | undefined;
    try {
      const headers = await this.#headers(scope, initialHeaders);
      checkAbort(scope.signal);
      const request: StorageFetchRequest = { method, headers, redirect: 'manual', signal: scope.signal };
      if (body !== undefined) {
        request.body = body;
        if (!(body instanceof Uint8Array) && typeof body !== 'string') request.duplex = 'half';
      }
      response = await this.#fetch(this.#url(path), request);
      if (redirectStatuses.has(response.status)) throw invalidResponse('WebDAV redirects are not allowed.');
      if (!statuses.includes(response.status)) {
        if (response.status >= 200 && response.status < 300) throw invalidResponse(`WebDAV returned an unsafe successful ${operation} status.`);
        throw statusError(response.status, operation, response.headers.get('retry-after'), errorContext);
      }
      accepted?.();
      checkAbort(scope.signal);
      version = entityTag(response.headers.get('etag'));
    } catch (error) {
      failure = scope.error(error);
    }
    finally {
      try { await this.#cancelBody(response, scope, scope.retained || scope.cleanup); }
      catch (error) {
        const closeFailure = scope.retained || scope.cleanup ? scope.error(error) : cleanupFailure(error, 'The WebDAV response did not close.');
        scope.responseCloseFailures.push(closeFailure);
        if (!failure) failure = closeFailure;
        else if (!admittedScope) failure = combinedFailure([failure, closeFailure]);
      }
      finally { if (!admittedScope) scope.dispose(); }
    }
    if (failure) throw failure;
    return { version };
  }

  async #create(path: string, data: StorageWriteData, size: bigint, headers: Record<string, string>,
    options: StorageWriteOptions): Promise<StorageWriteResult> {
    const scope = this.#scope(options, { retained: true });
    const pending = Promise.withResolvers<StorageError[]>();
    this.#creates.add(pending.promise);
    const parent = parentPath(path);
    const scratch = `${parent === '/' ? '' : parent}/.mediamanager-create-${randomUUID()}`;
    let owned = false, published = false;
    let failure: StorageError | undefined;
    let version: string | null = null;
    let iterator: UploadIterator | undefined, upload: Readable | undefined;
    let uploadClosed: Promise<void> | undefined, uploadFinished: Promise<void> | undefined, sourceClose: Promise<void> | undefined;
    let sourceNext: Promise<UploadItem> | undefined;
    const cleanupErrors: StorageError[] = [];
    const cancellation = new StorageError('cancelled', 'The WebDAV upload was cancelled.');
    const closeSource = () => {
      if (!sourceClose) {
        sourceClose = (async () => {
          const release = iterator?.return;
          if (release != null) {
            const result = await release.call(iterator);
            await result?.value;
          }
        })();
        // The owner awaits this exact rejection during teardown.
        sourceClose.catch(() => {});
      }
      return sourceClose;
    };
    const cancelUpload = () => { upload?.destroy(cancellation); closeSource(); };
    try {
      const input: UploadSource = data instanceof Uint8Array ? [data] : data;
      const iterate = input?.[Symbol.asyncIterator] ?? input?.[Symbol.iterator];
      if (typeof iterate !== 'function') throw new TypeError('An upload must provide bytes.');
      const source = iterator = iterate.call(input);
      await this.#mutation('mkdir', scratch, { method: 'MKCOL', statuses: [201], options, scope,
        // A lost/unsafe MKCOL response cannot establish ownership. Never delete
        // a collection unless this request observed its exclusive creation.
        accepted: () => { owned = true; } });
      scope.progress();
      async function* body(): AsyncGenerator<Uint8Array> {
        let count = 0n;
        for (;;) {
          checkAbort(scope.signal);
          let part: UploadItem;
          try {
            sourceNext = Promise.resolve().then(() => source.next());
            part = await waitForStorageRead(sourceNext, scope.signal, () => cancellation);
          }
          catch (reason) {
            if (reason instanceof Error) throw reason;
            const error = new StorageError('unavailable', 'The WebDAV upload source failed.');
            Object.defineProperty(error, 'cause', { value: reason });
            throw error;
          }
          checkAbort(scope.signal);
          if (part.done) break;
          const bytes = await part.value;
          checkAbort(scope.signal);
          if (!(bytes instanceof Uint8Array)) throw new TypeError('Upload chunks must be bytes.');
          count += BigInt(bytes.byteLength);
          if (count > size) throw invalidResponse('The WebDAV upload exceeded its declared length.');
          if (bytes.byteLength) scope.progress();
          yield bytes;
        }
        if (count !== size) throw invalidResponse('The WebDAV upload ended before its declared length.');
      }
      const uploading = upload = Readable.from(body(), { objectMode: false, autoDestroy: true });
      uploadClosed = new Promise(resolve => uploading.once('close', resolve));
      uploadFinished = finished(uploading, { cleanup: true });
      uploadFinished.catch(() => {});
      scope.signal.addEventListener('abort', cancelUpload, { once: true });
      let requestBody: NonNullable<StorageFetchRequest['body']> = uploading;
      if (size === 0n) {
        for await (const _chunk of upload) { /* Validate and drain an empty entity's real producer. */ }
        requestBody = Buffer.alloc(0);
      }
      await this.#mutation('write', scratch + '/payload', { method: 'PUT', headers, body: requestBody,
        statuses: [200, 201, 204], options, scope });
      await uploadFinished;
      scope.progress();
      const result = await this.#mutation('rename', scratch + '/payload', {
        method: 'MOVE', headers: { Destination: this.#url(path).href, Overwrite: 'F' }, statuses: [201],
        errorContext: { destinationExclusive: true }, options, scope,
        accepted: () => { published = true; },
      });
      version = result.version;
    } catch (error) {
      failure = scope.error(error);
    } finally {
      scope.signal.removeEventListener('abort', cancelUpload);
      cleanupErrors.push(...scope.responseCloseFailures);
      // No business stage may resume during teardown. Abort its transport even
      // when response cancellation itself rejected; cleanup has its own scope.
      scope.abort();
      if (upload) upload.destroy(cancellation);
      try { await closeSource(); }
      catch (error) {
        const safe = error instanceof StorageError ? error
          : new StorageError('unavailable', 'The WebDAV upload source did not close.');
        if (!(error instanceof StorageError)) Object.defineProperty(safe, 'cause', { value: error });
        cleanupErrors.push(safe);
      }
      if (sourceNext) await Promise.allSettled([sourceNext]);
      if (uploadClosed) await uploadClosed;
      if (uploadFinished) {
        try { await uploadFinished; }
        catch (error) {
          if (!failure && error !== cancellation) failure = scope.error(error);
        }
      }
      if (owned) {
        // Cleanup belongs to this admitted create. It has its own bounded
        // transport lifetime after caller cancellation or adapter close.
        const cleanupScope = this.#scope({}, { cleanup: true });
        try {
          await this.#mutation('delete', scratch, { method: 'DELETE', statuses: [200, 204, 404],
            options: {}, scope: cleanupScope });
        } catch (error) { cleanupErrors.push(cleanupScope.error(error)); }
        finally {
          for (const error of cleanupScope.responseCloseFailures) if (!cleanupErrors.includes(error)) cleanupErrors.push(error);
          cleanupScope.dispose();
        }
      }
      scope.dispose();
      pending.resolve(cleanupErrors);
      this.#creates.delete(pending.promise);
      if (cleanupErrors.length) {
        for (const err of cleanupErrors) {
          if (this.#cleanupFailures.length < 256) this.#cleanupFailures.push(err);
        }
        const primary = failure ?? cleanupErrors[0];
        const error = new StorageError(primary.code, 'The WebDAV create could not finish every owned operation.',
          { ...primary.details, publicationConfirmed: published });
        const causes = failure ? [failure, ...cleanupErrors.filter(error => error !== failure)] : cleanupErrors;
        Object.defineProperty(error, 'cause', { value: new AggregateError(causes,
          'WebDAV create and staging cleanup failures.', { cause: primary }) });
        throw error;
      }
      if (failure) {
        if (published) {
          const error = new StorageError(failure.code, failure.message, { ...failure.details, publicationConfirmed: true });
          Object.defineProperty(error, 'cause', { value: failure });
          throw error;
        }
        throw failure;
      }
    }
    return { size, atomic: false, version };
  }

  async write(path: string, data: StorageWriteData, options: StorageWriteOptions = {}): Promise<StorageWriteResult> {
    this.#writeCapabilities(options);
    if (options.atomic === true) throw new StorageError('not-supported', 'WebDAV does not guarantee atomic replacement.');
    if (options.modified !== undefined) throw new StorageError('not-supported', 'WebDAV does not provide a portable modification-time write.');
    path = normalizePath(path);
    if (path === '/') throw new StorageError('permission-denied', 'The WebDAV root cannot be replaced.');
    if (options.ifMatch !== undefined) strongEntityTag(options.ifMatch, 'conditional write');
    const bytes = data instanceof Uint8Array ? data : null;
    const size = bytes ? BigInt(bytes.byteLength) : unsignedInteger(options.size, 'upload size');
    if (options.size !== undefined && unsignedInteger(options.size, 'upload size') !== size) {
      throw new TypeError('The upload size does not match its byte array.');
    }
    const headers: Record<string, string> = {
      'Content-Type': options.contentType === undefined ? 'application/octet-stream' : safeHeader(options.contentType, 'WebDAV content type'),
      'Content-Length': String(size),
    };
    if (options.overwrite === false) return this.#create(path, data, size, headers, options);
    if (options.ifMatch !== undefined) headers['If-Match'] = options.ifMatch;
    const scope = this.#scope(options), errors: StorageError[] = [];
    const cancellation = new StorageError('cancelled', 'The WebDAV upload was cancelled.');
    let iterator: UploadIterator | undefined, upload: Readable | undefined;
    let uploadFinished: Promise<void> | undefined, uploadClosed: Promise<void> | undefined, sourceClose: Promise<void> | undefined;
    let sourceNext: Promise<UploadItem> | undefined;
    let version: string | null = null;
    let bodyFailed = false, bodyFailure: unknown;
    const closeSource = () => {
      if (!sourceClose) {
        sourceClose = (async () => { const part = await iterator?.return?.(); await part?.value; })();
        void sourceClose.catch(() => {});
      }
      return sourceClose;
    };
    const cancel = () => { upload?.destroy(cancellation); closeSource(); };
    try {
      const input: UploadSource = bytes ? [bytes] : data;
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
            if (count > size) throw invalidResponse('The WebDAV upload exceeded its declared length.');
            if (chunk.byteLength) scope.progress();
            yield chunk;
          }
          if (count !== size) throw invalidResponse('The WebDAV upload ended before its declared length.');
        } catch (error) {
          bodyFailed = true; bodyFailure = error;
          throw cleanupFailure(error, 'The WebDAV upload source failed.');
        }
      }
      const uploading = upload = Readable.from(body(), { objectMode: false, autoDestroy: true });
      uploadClosed = new Promise(resolve => uploading.once('close', resolve));
      uploadFinished = finished(uploading, { cleanup: true });
      void uploadFinished.catch(() => {});
      scope.signal.addEventListener('abort', cancel, { once: true });
      checkAbort(scope.signal);
      let requestBody: NonNullable<StorageFetchRequest['body']> = uploading;
      if (size === 0n) {
        for await (const _chunk of upload) { /* Validate the empty entity's actual producer. */ }
        requestBody = Buffer.alloc(0);
      }
      const result = await this.#mutation('write', path, {
        method: 'PUT', headers, body: requestBody,
        statuses: options.ifMatch !== undefined ? [200, 204] : [200, 201, 204], options, scope,
      });
      version = result.version;
      await uploadFinished;
      checkAbort(scope.signal);
    } catch (error) {
      let failedSource = false;
      if (bodyFailed && error instanceof StorageError && error.code === 'unavailable') {
        failedSource = !error.details?.operation && !scope.responseCloseFailures.includes(error);
      }
      errors.push(failedSource ? scope.error(cleanupFailure(bodyFailure, 'The WebDAV upload source failed.')) : scope.error(error));
    } finally {
      for (const failure of scope.responseCloseFailures) if (!errors.includes(failure)) errors.push(failure);
      scope.abort(); cancel(); scope.signal.removeEventListener('abort', cancel);
      try { await closeSource(); }
      catch (error) {
        const failure = cleanupFailure(error, 'The WebDAV upload source did not close.');
        errors.push(failure); scope.responseCloseFailures.push(failure);
      }
      // return() need not wait for a next() already executing in a producer.
      // Both belong to this write, even when fetch has stopped pulling bytes.
      if (sourceNext) await Promise.allSettled([sourceNext]);
      if (uploadClosed) await uploadClosed;
      if (uploadFinished) {
        try { await uploadFinished; }
        catch (error) { if (!errors.length && error !== cancellation) errors.push(scope.error(error)); }
      }
      scope.dispose();
    }
    if (errors.length) throw combinedFailure(errors);
    return { size, atomic: false, version };
  }

  async mkdir(path: string, options: StorageMkdirOptions = {}): Promise<void> {
    requireCapability(this, 'mkdir');
    path = normalizePath(path);
    if (path === '/') throw new StorageError('permission-denied', 'The WebDAV root cannot be created.');
    try { await this.#mutation('mkdir', path, { method: 'MKCOL', statuses: [201], options }); }
    catch (error) {
      const failure: Readonly<Record<string, unknown>> = Object(error);
      if (!options.recursive || failure.errors) throw error;
      if (failure.code === 'already-exists') {
        if ((await this.stat(path, options)).kind !== 'directory') throw error;
        return;
      }
      const details: Readonly<Record<string, unknown>> = Object(failure.details);
      if (details.status === 409) {
        const parent = parentPath(path);
        if (parent !== '/' && parent !== path) {
          await this.mkdir(parent, options);
          try { await this.#mutation('mkdir', path, { method: 'MKCOL', statuses: [201], options }); }
          catch (retryError) {
            const retryFailure: Readonly<Record<string, unknown>> = Object(retryError);
            if (retryFailure.code !== 'already-exists' || retryFailure.errors) throw retryError;
            if ((await this.stat(path, options)).kind !== 'directory') throw retryError;
          }
          return;
        }
      }
      throw error;
    }
  }

  async delete(path: string, options: StorageDeleteOptions = {}): Promise<void> {
    requireCapability(this, 'delete');
    path = normalizePath(path);
    if (path === '/') throw new StorageError('permission-denied', 'The WebDAV root cannot be removed.');
    const headers: Record<string, string> = {};
    if (options.ifMatch !== undefined) {
      requireCapability(this, 'conditionalWrite');
      headers['If-Match'] = strongEntityTag(options.ifMatch, 'conditional delete');
    }
    // RFC 4918 section 9.6.1 requires recursive collection DELETE. Checking
    // whether a collection is empty does not provide a nonrecursive delete.
    if (options.recursive !== true && (await this.stat(path, options)).kind === 'directory') {
      throw new StorageError('not-supported', 'WebDAV directory deletion requires recursive: true.');
    }
    await this.#mutation('delete', path, { method: 'DELETE', headers, statuses: [200, 204], options });
  }

  async rename(path: string, destination: string, options: StorageRenameOptions = {}): Promise<void> {
    requireCapability(this, 'rename');
    path = normalizePath(path);
    destination = normalizePath(destination);
    if (path === '/' || destination === '/') throw new StorageError('permission-denied', 'The WebDAV root cannot be renamed.');
    if (path === destination) return;
    if (isWithin(destination, path)) throw new StorageError('invalid-path', 'A WebDAV object cannot be moved into itself.');
    if (options.overwrite === true) requireCapability(this, 'replace');
    const headers: Record<string, string> = { Destination: this.#url(destination).href, Overwrite: options.overwrite === true ? 'T' : 'F' };
    if (options.ifMatch !== undefined) {
      requireCapability(this, 'conditionalWrite');
      headers['If-Match'] = strongEntityTag(options.ifMatch, 'conditional rename');
    }
    await this.#mutation('rename', path, {
      method: 'MOVE', headers, statuses: options.overwrite === true ? [201, 204] : [201], options,
      errorContext: { destinationExclusive: options.overwrite !== true && options.ifMatch === undefined },
    });
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    const closing = Promise.withResolvers<void>();
    this.#closePromise = closing.promise;
    this.#closed = true;
    const operations = [...this.#operations];
    for (const scope of operations) if (!scope.cleanup) scope.abort();
    (async () => {
      await Promise.all(operations.map(scope => scope.done));
      const failures = [...this.#cleanupFailures, ...(await Promise.all([...this.#creates])).flat()];
      if (failures.length) throw new AggregateError(failures, 'WebDAV resources failed to close.', { cause: failures[0] });
    })().then(closing.resolve, closing.reject);
    return this.#closePromise;
  }
}
