import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { StorageError } from './errors.js';
import { normalizePath, baseName, parentPath } from './paths.js';
import { conditionalReadVersion } from './read-version.js';
import { readProperty } from './property.js';
import { pinReadSnapshot, stageReadSnapshot } from './read-snapshot.js';
import { withCleanup } from '../core/operation-failure.js';
import { captureOutboundScope } from '../network/outbound-dispatcher.js';
import type { StorageAdapter, StorageCapabilities, StorageReadHandle } from './contracts.js';
import type { ByteRange } from './range.js';
import type { ResolvedStorageMount } from './vfs.js';

type ProbeMount = Pick<ResolvedStorageMount, 'adapter' | 'path'>;
type ReadSnapshot = Awaited<ReturnType<typeof stageReadSnapshot>>;

interface ProbeStorage extends Pick<StorageAdapter, 'openRead' | 'openReadSnapshot' | 'stat'> {
  resolve?(path: string): ProbeMount;
  capabilities(path: string): Partial<Pick<StorageCapabilities, 'randomRead' | 'reliableVersion'>>;
}

interface ProbeLeaseLifetime {
  signal?: AbortSignal;
  expiresInMs?: number | null;
}

export interface ProbeLeaseOptions extends ProbeLeaseLifetime {
  version?: string | null;
  relatedPaths?: readonly string[];
  vobSub?: { path: string; version?: string | null };
  extensionHint?: string;
  beforeRead?(signal: AbortSignal): unknown;
  snapshotDirectory?: string;
  /** Try the selected mount's snapshot handle without spooling a copy. */
  snapshotMount?: ProbeMount;
}

interface OpenProbeLease extends ProbeLeaseOptions {
  expiresInMs: number | null;
  acquisitionSignal: AbortSignal;
  relatedPaths: readonly string[];
  extensionHint: string;
}

type LeaseFile = {
  bytes?: never;
  path: string;
  resolvedMount?: ProbeMount;
  version?: string | null;
  ifMatch: string | null;
  snapshot?: ReadSnapshot;
};
type LeaseBuffer = { bytes: Buffer; snapshot?: never; ifMatch?: never };
type LeasedObject = LeaseFile | LeaseBuffer;
interface RegisteredLease {
  objects: ReadonlyMap<string, LeasedObject>;
  expiresAt: number | null;
  extensionHint: string;
  beforeRead?: ProbeLeaseOptions['beforeRead'];
  reads: Set<AbortController>;
  operations: Set<Promise<void>>;
  cleanupErrors: unknown[];
  release(): Promise<void>;
}

export interface ProbeLease {
  url: string;
  expiresAt: number | null;
  release(): Promise<void>;
  consistency: 'snapshot' | 'version-precondition' | 'unversioned';
}

const checkAbort = (signal?: AbortSignal): void => { if (signal?.aborted) throw Object.assign(new StorageError('cancelled', 'Probe transport was cancelled.'), { cause: signal.reason }); };
function checkLifetime(signal: AbortSignal | undefined, expiresInMs: number | null) {
  checkAbort(signal);
  if (expiresInMs === null ? !signal : !Number.isSafeInteger(expiresInMs) || expiresInMs < 1 || expiresInMs > 2147483647) {
    throw new TypeError('A lease requires a positive lifetime or an owning cancellation signal.');
  }
}
const failureStatuses = new Map<unknown, number>([
  ['not-found', 404], ['permission-denied', 403], ['authentication-required', 403],
  ['version-changed', 412], ['range-not-satisfiable', 416], ['cancelled', 499], ['timeout', 504],
]);

function failureField(error: unknown, field: string): unknown {
  try { return readProperty(error, field); }
  catch { return undefined; }
}

function rangeTotal(error: unknown): string | undefined {
  const total = failureField(failureField(error, 'details'), 'totalSize');
  if (typeof total === 'bigint' && total >= 0n || typeof total === 'number' && Number.isSafeInteger(total) && total >= 0
    || typeof total === 'string' && /^\d+$/u.test(total)) return String(total);
  return undefined;
}

function parseRange(header: string | undefined): ByteRange | undefined {
  if (header === undefined) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header);
  if (!match || (!match[1] && !match[2])) throw new StorageError('range-not-satisfiable', 'The probe range is invalid.');
  if (!match[1]) {
    if (BigInt(match[2]) === 0n) throw new StorageError('range-not-satisfiable', 'The probe suffix is empty.');
    return { suffix: BigInt(match[2]) };
  }
  const start = BigInt(match[1]);
  if (!match[2]) return { start };
  const end = BigInt(match[2]);
  if (end < start) throw new StorageError('range-not-satisfiable', 'The probe range is reversed.');
  return { start, end };
}

// Private seekable VFS transport for probing and copy-only stream extraction.
export class ProbeReadBridge {
  #outbound = captureOutboundScope();
  #vfs: ProbeStorage;
  #server: http.Server | undefined;
  #origin: string | undefined;
  #acquiring = new Map<AbortController, Promise<void>>();
  #leases = new Map<string, RegisteredLease>();
  #releasing = new Set<Promise<void>>();
  #starting: Promise<void> | undefined;
  #closed = false;
  #closing: Promise<void> | undefined;
  #maxConcurrent: number;

  constructor(vfs: ProbeStorage, { maxConcurrentReads = 8 }: { maxConcurrentReads?: number } = {}) {
    if (!Number.isSafeInteger(maxConcurrentReads) || maxConcurrentReads < 1) throw new TypeError('A positive read concurrency limit is required.');
    this.#vfs = vfs;
    this.#maxConcurrent = maxConcurrentReads;
  }

  async start(): Promise<void> {
    if (this.#closed) throw new StorageError('closed', 'The probe bridge is closed.');
    if (this.#starting) return this.#starting;
    this.#starting = (async () => {
      this.#server = http.createServer((request, response) => { void this.#outbound(() => this.#serve(request, response)); });
      this.#server.requestTimeout = 30000;
      this.#server.headersTimeout = 10000;
      this.#server.listen(0, '127.0.0.1');
      await once(this.#server, 'listening');
      const address = this.#server.address();
      if (!address || typeof address === 'string') throw new TypeError('The probe bridge has no listening TCP address.');
      this.#origin = `http://127.0.0.1:${address.port}`;
    })();
    return this.#starting;
  }

  async lease(path: string, {
    signal, expiresInMs = 60000, version, relatedPaths = [], vobSub, extensionHint = '', beforeRead, snapshotDirectory, snapshotMount
  }: ProbeLeaseOptions = {}): Promise<ProbeLease> {
    checkLifetime(signal, expiresInMs);
    path = normalizePath(path);
    if (vobSub) {
      const data = normalizePath(vobSub.path);
      if (extensionHint || relatedPaths.length || !/\.idx$/iu.test(path) || !/\.sub$/iu.test(data)
        || data.slice(0, -3) !== path.slice(0, -3)) throw new StorageError('invalid-path', 'A VobSub lease requires a matching index and data file.');
      relatedPaths = [data];
    }
    if (!['', '.smi', '.sami', '.srt', '.subrip', '.ass', '.ssa', '.vtt', '.webvtt'].includes(extensionHint)) {
      throw new TypeError('A probe filename hint must be a supported text subtitle extension.');
    }
    if (this.#closed) throw new StorageError('closed', 'The probe bridge is closed.');
    const controller = new AbortController(), completion = Promise.withResolvers<void>();
    this.#acquiring.set(controller, completion.promise);
    try {
      const acquisitionSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      return await this.#openLease(path, { signal, acquisitionSignal, expiresInMs, version, relatedPaths, vobSub, extensionHint, beforeRead, snapshotDirectory, snapshotMount });
    } finally {
      this.#acquiring.delete(controller);
      completion.resolve();
    }
  }

  async leaseBuffer(bytes: Buffer, { signal, expiresInMs = 60000 }: ProbeLeaseLifetime = {}): Promise<ProbeLease> {
    if (!Buffer.isBuffer(bytes)) throw new TypeError('A private buffer lease requires bytes.');
    checkLifetime(signal, expiresInMs);
    await this.start();
    this.#checkAcquisition(signal);
    return this.#registerLease(new Map([['', { bytes: Buffer.from(bytes) }]]), { signal, expiresInMs });
  }

  #checkAcquisition(signal?: AbortSignal): void {
    checkAbort(signal);
    if (this.#closed) throw new StorageError('closed', 'The probe bridge is closed.');
  }

  #checkMount({ path, resolvedMount }: Pick<LeaseFile, 'path' | 'resolvedMount'>): void {
    if (!resolvedMount) return;
    const current = this.#vfs.resolve?.(path);
    if (!current || current.adapter !== resolvedMount.adapter || current.path !== resolvedMount.path) {
      throw new StorageError('version-changed', 'The leased storage mount changed.');
    }
  }

  async #openLease(path: string, {
    signal, acquisitionSignal, expiresInMs, version, relatedPaths, vobSub, extensionHint, beforeRead, snapshotDirectory, snapshotMount
  }: OpenProbeLease): Promise<ProbeLease> {
    await this.start();
    this.#checkAcquisition(signal);
    const resolvedMount = snapshotMount ?? this.#vfs.resolve?.(path);
    if (snapshotMount) this.#checkMount({ path, resolvedMount });
    const info = await this.#vfs.stat(path, { signal: acquisitionSignal });
    this.#checkAcquisition(signal);
    if (info.kind !== 'file') throw new StorageError('is-directory', 'A probe lease requires a file.');
    if (version != null && info.version !== version) throw new StorageError('version-changed', 'The leased object changed before it was opened.');
    const objects = new Map<string, LeaseFile>();
    // Expose just the two fixed names to the demuxer. The nested companion
    // request never needs the storage names or a second credential.
    const filename = vobSub ? 'subtitle.idx' : relatedPaths.length ? encodeURIComponent(baseName(path)) : '';
    objects.set(filename, { path, resolvedMount, version: info.version, ifMatch: conditionalReadVersion(this.#vfs, path, info) });
    for (const related of relatedPaths) {
      const relatedPath = normalizePath(related);
      if (parentPath(relatedPath) !== parentPath(path)) throw new StorageError('invalid-path', 'Related probe objects must share their directory.');
      const relatedMount = this.#vfs.resolve?.(relatedPath);
      const relatedInfo = await this.#vfs.stat(relatedPath, { signal: acquisitionSignal });
      this.#checkAcquisition(signal);
      if (relatedInfo.kind !== 'file') throw new StorageError('is-directory', 'Related probe objects must be files.');
      if (vobSub?.version != null && relatedInfo.version !== vobSub.version) {
        throw new StorageError('version-changed', 'The VobSub data file changed before it was opened.');
      }
      objects.set(vobSub ? 'subtitle.sub' : encodeURIComponent(baseName(relatedPath)), {
        path: relatedPath, resolvedMount: relatedMount, version: relatedInfo.version, ifMatch: conditionalReadVersion(this.#vfs, relatedPath, relatedInfo),
      });
    }
    for (const object of objects.values()) this.#checkMount(object);
    if (snapshotDirectory || snapshotMount) {
      try {
        for (const object of objects.values()) {
          object.snapshot = snapshotDirectory
            ? await stageReadSnapshot(this.#vfs, object.path, object, snapshotDirectory, acquisitionSignal)
            : await pinReadSnapshot(this.#vfs, object.path, object, acquisitionSignal);
          this.#checkMount(object);
          if (object.snapshot) object.version = object.snapshot.version;
        }
        this.#checkAcquisition(signal);
        return await this.#registerLease(objects, { signal, expiresInMs, extensionHint, filename, beforeRead });
      } catch (error) {
        return withCleanup(() => { throw error; }, [...objects.values()].map(object => () => object.snapshot?.close()), 'Playback snapshot lease failed.');
      }
    }
    return this.#registerLease(objects, { signal, expiresInMs, extensionHint, filename, beforeRead });
  }

  async #registerLease(objects: ReadonlyMap<string, LeasedObject>, {
    signal, expiresInMs, extensionHint = '', filename = '', beforeRead
  }: {
    signal?: AbortSignal;
    expiresInMs: number | null;
    extensionHint?: string;
    filename?: string;
    beforeRead?: ProbeLeaseOptions['beforeRead'];
  }): Promise<ProbeLease> {
    const primary = objects.get(filename);
    if (!primary) throw new TypeError('A probe lease must include its primary object.');
    const token = randomBytes(32).toString('hex');
    const expiresAt = expiresInMs === null ? null : Date.now() + expiresInMs;
    let timer: NodeJS.Timeout | undefined;
    let releasing: Promise<void> | undefined;
    const release = (): Promise<void> => {
      if (releasing) return releasing;
      const releaseOperation = (async () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.#leases.delete(token);
        for (const controller of lease.reads) controller.abort(signal?.reason);
        await Promise.allSettled([...lease.operations]);
        for (const object of objects.values()) {
          try { await object.snapshot?.close(); } catch (error) { lease.cleanupErrors.push(error); }
        }
        if (lease.cleanupErrors.length === 1) throw lease.cleanupErrors[0];
        if (lease.cleanupErrors.length) throw new AggregateError(lease.cleanupErrors, 'Probe lease read cleanup failed.', { cause: lease.cleanupErrors[0] });
      })();
      releasing = releaseOperation;
      this.#releasing.add(releaseOperation);
      void releaseOperation.finally(() => this.#releasing.delete(releaseOperation)).catch(() => {});
      return releaseOperation;
    };
    const onAbort = () => { void release().catch(() => {}); };
    let servedObjects = objects;
    if (/\.idx$/iu.test(filename)) {
      // FFmpeg derives a lowercase .sub URL from the leased index.
      const dataName = filename.slice(0, -3) + 'sub';
      if (!objects.has(dataName)) {
        const matches = [...objects].filter(([name]) => name.slice(0, -3) === dataName.slice(0, -3) && /\.sub$/iu.test(name));
        if (matches.length === 1) servedObjects = new Map(objects).set(dataName, matches[0][1]);
      }
    }
    const lease: RegisteredLease = { objects: servedObjects, expiresAt, extensionHint, beforeRead, reads: new Set(), operations: new Set(), cleanupErrors: [], release };
    this.#leases.set(token, lease);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (expiresInMs !== null) { timer = setTimeout(onAbort, expiresInMs); timer.unref(); }
    if (signal?.aborted) { await release(); checkAbort(signal); }
    return { url: `${this.#origin}/${token}${extensionHint}${filename ? '/' + filename : ''}`, expiresAt, release,
      consistency: primary.snapshot ? 'snapshot' : primary.ifMatch ? 'version-precondition' : 'unversioned' };
  }

  async #serve(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    let lease: RegisteredLease | undefined;
    let controller: AbortController | undefined;
    let handle: StorageReadHandle | undefined;
    const finished = Promise.withResolvers<void>();
    const stop = () => controller?.abort();
    try {
      const match = /^\/([a-f0-9]{64})(\.(?:smi|sami|srt|subrip|ass|ssa|vtt|webvtt))?(?:\/([^/]+))?$/u.exec(request.url ?? '');
      const token = match?.[1];
      lease = token === undefined ? undefined : this.#leases.get(token);
      if (!lease || lease.extensionHint !== (match?.[2] ?? '') || lease.expiresAt !== null && Date.now() >= lease.expiresAt) { response.writeHead(404); response.end(); return; }
      lease.operations.add(finished.promise);
      const object = lease.objects.get(match?.[3] ?? '');
      if (!object) { response.writeHead(404); response.end(); return; }
      if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405, { Allow: 'GET, HEAD' }); response.end(); return; }
      if (lease.reads.size >= this.#maxConcurrent) { response.writeHead(429); response.end(); return; }
      controller = new AbortController();
      lease.reads.add(controller);
      request.once('aborted', stop);
      response.once('close', stop);
      response.setHeader('Cache-Control', 'no-store');
      if (object.bytes) {
        response.setHeader('Content-Type', 'application/octet-stream');
        response.setHeader('Content-Length', String(object.bytes.length));
        response.setHeader('Accept-Ranges', 'none');
        response.writeHead(200);
        response.end(request.method === 'HEAD' ? undefined : object.bytes);
        return;
      }
      if (!object.snapshot) this.#checkMount(object);
      if (request.method === 'HEAD') {
        const info = object.snapshot ?? await this.#vfs.stat(object.path, { signal: controller.signal });
        if (object.version && object.version !== info.version) throw new StorageError('version-changed', 'The leased object changed.');
        if (info.size != null) response.setHeader('Content-Length', String(info.size));
        if (info.version) response.setHeader('ETag', info.version);
        response.setHeader('Accept-Ranges', object.snapshot || this.#vfs.capabilities(object.path).randomRead === true ? 'bytes' : 'none');
        response.writeHead(200); response.end(); return;
      }
      const requested = parseRange(request.headers.range);
      handle = object.snapshot
        ? await object.snapshot.openRead(request.headers['if-range'] && request.headers['if-range'] !== object.version ? null : requested, controller.signal)
        : await this.#vfs.openRead(object.path, { signal: controller.signal, range: requested,
          ifMatch: object.ifMatch ?? undefined, ifRange: request.headers['if-range'] });
      if ((object.ifMatch || handle.version != null && object.version) && handle.version !== object.version) {
        throw new StorageError('version-changed', 'The leased object changed during its read.');
      }
      response.setHeader('Content-Type', handle.contentType ?? 'application/octet-stream');
      if (handle.contentLength != null) response.setHeader('Content-Length', String(handle.contentLength));
      if (handle.version) response.setHeader('ETag', handle.version);
      if (handle.rangeHonored) {
        const range = handle.range;
        if (!range) throw new TypeError('An honored storage range must have a start and end.');
        response.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${handle.totalSize ?? '*'}`);
        response.setHeader('Accept-Ranges', 'bytes');
      }
      response.writeHead(handle.rangeHonored ? 206 : 200);
      for await (const chunk of handle.stream) {
        checkAbort(controller.signal);
        if (lease.beforeRead) await lease.beforeRead(controller.signal);
        if (!response.write(chunk)) await once(response, 'drain', { signal: controller.signal });
      }
      response.end();
    } catch (error) {
      if (response.headersSent) response.destroy();
      else {
        const status = failureStatuses.get(failureField(error, 'code')) ?? 502;
        if (status === 416) {
          const total = rangeTotal(error);
          if (total !== undefined) response.setHeader('Content-Range', `bytes */${total}`);
        }
        response.writeHead(status); response.end();
      }
    } finally {
      request.removeListener('aborted', stop);
      response.removeListener('close', stop);
      if (controller) lease?.reads.delete(controller);
      try { await handle?.close(); }
      catch (error) { lease?.cleanupErrors.push(error); response.destroy(); }
      lease?.operations.delete(finished.promise); finished.resolve();
    }
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    const completed = Promise.withResolvers<void>(); this.#closing = completed.promise;
    void this.#close().then(completed.resolve, completed.reject);
    return this.#closing;
  }

  async #close(): Promise<void> {
    this.#closed = true;
    const acquiring = [...this.#acquiring];
    const reason = new StorageError('closed', 'The probe bridge is closed.');
    for (const [controller] of acquiring) controller.abort(reason);
    const errors: unknown[] = [];
    const releases = new Set([...this.#releasing, ...[...this.#leases.values()].map(lease => lease.release())]);
    const [startup] = await Promise.allSettled([this.#starting, ...acquiring.map(([, done]) => done)]);
    if (startup.status === 'rejected') errors.push(startup.reason);
    for (const result of await Promise.allSettled([...releases])) if (result.status === 'rejected') errors.push(result.reason);
    try {
      const server = this.#server;
      if (server?.listening) await new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => error ? reject(error) : resolve());
      });
    } catch (error) { errors.push(error); }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Probe bridge cleanup failed.', { cause: errors[0] });
  }
}
