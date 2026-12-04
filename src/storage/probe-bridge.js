import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { StorageError } from './errors.js';
import { normalizePath, baseName, parentPath } from './paths.js';
import { conditionalReadVersion } from './read-version.js';
import { stageReadSnapshot } from './read-snapshot.js';
import { withCleanup } from '../core/operation-failure.js';

const checkAbort = signal => { if (signal?.aborted) throw Object.assign(new StorageError('cancelled', 'Probe transport was cancelled.'), { cause: signal.reason }); };
function checkLifetime(signal, expiresInMs) {
  checkAbort(signal);
  if (expiresInMs === null ? !signal : !Number.isSafeInteger(expiresInMs) || expiresInMs < 1) {
    throw new TypeError('A lease requires a positive lifetime or an owning cancellation signal.');
  }
}
const failureStatuses = new Map([
  ['not-found', 404], ['permission-denied', 403], ['authentication-required', 403],
  ['version-changed', 412], ['range-not-satisfiable', 416], ['cancelled', 499], ['timeout', 504],
]);

function failureField(error, field) {
  try { return error?.[field]; } catch { return undefined; }
}

function rangeTotal(error) {
  const total = failureField(failureField(error, 'details'), 'totalSize');
  if (typeof total === 'bigint' && total >= 0n || Number.isSafeInteger(total) && total >= 0
    || typeof total === 'string' && /^\d+$/u.test(total)) return String(total);
  return undefined;
}

function parseRange(header) {
  if (header === undefined) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header);
  if (!match || (!match[1] && !match[2])) throw new StorageError('range-not-satisfiable', 'The probe range is invalid.');
  if (!match[1]) {
    if (BigInt(match[2]) === 0n) throw new StorageError('range-not-satisfiable', 'The probe suffix is empty.');
    return { suffix: BigInt(match[2]) };
  }
  const range = { start: BigInt(match[1]) };
  if (match[2]) range.end = BigInt(match[2]);
  if (range.end !== undefined && range.end < range.start) throw new StorageError('range-not-satisfiable', 'The probe range is reversed.');
  return range;
}

// Private seekable VFS transport for probing and copy-only stream extraction.
export class ProbeReadBridge {
  #vfs;
  #server;
  #origin;
  #acquiring = new Map();
  #leases = new Map();
  #releasing = new Set();
  #starting;
  #closed = false;
  #closing;
  #maxConcurrent;

  constructor(vfs, { maxConcurrentReads = 8 } = {}) {
    if (!Number.isSafeInteger(maxConcurrentReads) || maxConcurrentReads < 1) throw new TypeError('A positive read concurrency limit is required.');
    this.#vfs = vfs;
    this.#maxConcurrent = maxConcurrentReads;
  }

  async start() {
    if (this.#closed) throw new StorageError('closed', 'The probe bridge is closed.');
    if (this.#starting) return this.#starting;
    this.#starting = (async () => {
      this.#server = http.createServer((request, response) => { void this.#serve(request, response); });
      this.#server.requestTimeout = 30000;
      this.#server.headersTimeout = 10000;
      this.#server.listen(0, '127.0.0.1');
      await once(this.#server, 'listening');
      this.#origin = `http://127.0.0.1:${this.#server.address().port}`;
    })();
    return this.#starting;
  }

  async lease(path, { signal, expiresInMs = 60000, version, relatedPaths = [], extensionHint = '', beforeRead, snapshotDirectory } = {}) {
    checkLifetime(signal, expiresInMs);
    path = normalizePath(path);
    if (!['', '.smi', '.sami', '.srt', '.subrip', '.ass', '.ssa', '.vtt', '.webvtt'].includes(extensionHint)) {
      throw new TypeError('A probe filename hint must be a supported text subtitle extension.');
    }
    if (this.#closed) throw new StorageError('closed', 'The probe bridge is closed.');
    const controller = new AbortController(), completion = Promise.withResolvers();
    this.#acquiring.set(controller, completion.promise);
    try {
      const acquisitionSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      return await this.#openLease(path, { signal, acquisitionSignal, expiresInMs, version, relatedPaths, extensionHint, beforeRead, snapshotDirectory });
    } finally {
      this.#acquiring.delete(controller);
      completion.resolve();
    }
  }

  async leaseBuffer(bytes, { signal, expiresInMs = 60000 } = {}) {
    if (!Buffer.isBuffer(bytes)) throw new TypeError('A private buffer lease requires bytes.');
    checkLifetime(signal, expiresInMs);
    await this.start();
    this.#checkAcquisition(signal);
    return this.#registerLease(new Map([['', { bytes: Buffer.from(bytes) }]]), { signal, expiresInMs });
  }

  #checkAcquisition(signal) {
    checkAbort(signal);
    if (this.#closed) throw new StorageError('closed', 'The probe bridge is closed.');
  }

  #checkMount({ path, resolvedMount }) {
    if (!resolvedMount) return;
    const current = this.#vfs.resolve(path);
    if (current.adapter !== resolvedMount.adapter || current.path !== resolvedMount.path) {
      throw new StorageError('version-changed', 'The leased storage mount changed.');
    }
  }

  async #openLease(path, { signal, acquisitionSignal, expiresInMs, version, relatedPaths, extensionHint, beforeRead, snapshotDirectory }) {
    await this.start();
    this.#checkAcquisition(signal);
    const resolvedMount = this.#vfs.resolve?.(path);
    const info = await this.#vfs.stat(path, { signal: acquisitionSignal });
    this.#checkAcquisition(signal);
    if (info.kind !== 'file') throw new StorageError('is-directory', 'A probe lease requires a file.');
    if (version != null && info.version !== version) throw new StorageError('version-changed', 'The leased object changed before it was opened.');
    const objects = new Map();
    const filename = relatedPaths.length ? encodeURIComponent(baseName(path)) : '';
    objects.set(filename, { path, resolvedMount, version: info.version, ifMatch: conditionalReadVersion(this.#vfs, path, info) });
    for (const related of relatedPaths) {
      const relatedPath = normalizePath(related);
      if (parentPath(relatedPath) !== parentPath(path)) throw new StorageError('invalid-path', 'Related probe objects must share their directory.');
      const relatedMount = this.#vfs.resolve?.(relatedPath);
      const relatedInfo = await this.#vfs.stat(relatedPath, { signal: acquisitionSignal });
      this.#checkAcquisition(signal);
      if (relatedInfo.kind !== 'file') throw new StorageError('is-directory', 'Related probe objects must be files.');
      objects.set(encodeURIComponent(baseName(relatedPath)), {
        path: relatedPath, resolvedMount: relatedMount, version: relatedInfo.version, ifMatch: conditionalReadVersion(this.#vfs, relatedPath, relatedInfo),
      });
    }
    for (const object of objects.values()) this.#checkMount(object);
    if (snapshotDirectory) {
      try {
        for (const object of objects.values()) {
          object.snapshot = await stageReadSnapshot(this.#vfs, object.path, object, snapshotDirectory, acquisitionSignal);
          this.#checkMount(object);
          object.version = object.snapshot.version;
        }
        this.#checkAcquisition(signal);
        return await this.#registerLease(objects, { signal, expiresInMs, extensionHint, filename, beforeRead });
      } catch (error) {
        return withCleanup(() => { throw error; }, [...objects.values()].map(object => () => object.snapshot?.close()), 'Playback snapshot lease failed.');
      }
    }
    return this.#registerLease(objects, { signal, expiresInMs, extensionHint, filename, beforeRead });
  }

  async #registerLease(objects, { signal, expiresInMs, extensionHint = '', filename = '', beforeRead }) {
    const token = randomBytes(32).toString('hex');
    const expiresAt = expiresInMs === null ? null : Date.now() + expiresInMs;
    const lease = { objects, expiresAt, extensionHint, beforeRead, reads: new Set(), operations: new Set(), cleanupErrors: [], release: null };
    let timer, releasing;
    const release = () => {
      if (releasing) return releasing;
      releasing = (async () => {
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
      this.#releasing.add(releasing);
      void releasing.finally(() => this.#releasing.delete(releasing)).catch(() => {});
      return releasing;
    };
    const onAbort = () => { void release().catch(() => {}); };
    lease.release = release;
    this.#leases.set(token, lease);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (expiresInMs !== null) { timer = setTimeout(onAbort, expiresInMs); timer.unref(); }
    if (signal?.aborted) { await release(); checkAbort(signal); }
    return { url: `${this.#origin}/${token}${extensionHint}${filename ? '/' + filename : ''}`, expiresAt, release,
      consistency: objects.get(filename).snapshot ? 'snapshot' : objects.get(filename).ifMatch ? 'version-precondition' : 'unversioned' };
  }

  async #serve(request, response) {
    let lease;
    let controller;
    let handle;
    const finished = Promise.withResolvers();
    const stop = () => controller?.abort();
    try {
      const match = /^\/([a-f0-9]{64})(\.(?:smi|sami|srt|subrip|ass|ssa|vtt|webvtt))?(?:\/([^/]+))?$/u.exec(request.url ?? '');
      const token = match?.[1];
      lease = this.#leases.get(token);
      if (!lease || lease.extensionHint !== (match?.[2] ?? '') || lease.expiresAt !== null && Date.now() >= lease.expiresAt) { response.writeHead(404); response.end(); return; }
      lease.operations.add(finished.promise);
      const object = lease.objects.get(match?.[3] ?? '');
      if (!object) { response.writeHead(404); response.end(); return; }
      if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405, { Allow: 'GET, HEAD' }); response.end(); return; }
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
        response.setHeader('Content-Range', `bytes ${handle.range.start}-${handle.range.end}/${handle.totalSize ?? '*'}`);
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

  close() {
    if (this.#closing) return this.#closing;
    const completed = Promise.withResolvers(); this.#closing = completed.promise;
    void this.#close().then(completed.resolve, completed.reject);
    return this.#closing;
  }

  async #close() {
    this.#closed = true;
    const acquiring = [...this.#acquiring];
    const reason = new StorageError('closed', 'The probe bridge is closed.');
    for (const [controller] of acquiring) controller.abort(reason);
    const errors = [], releases = new Set([...this.#releasing, ...[...this.#leases.values()].map(lease => lease.release())]);
    const [startup] = await Promise.allSettled([this.#starting, ...acquiring.map(([, done]) => done)]);
    if (startup.status === 'rejected') errors.push(startup.reason);
    for (const result of await Promise.allSettled([...releases])) if (result.status === 'rejected') errors.push(result.reason);
    try {
      if (this.#server?.listening) await new Promise((resolve, reject) => {
        this.#server.closeAllConnections();
        this.#server.close((error) => error ? reject(error) : resolve());
      });
    } catch (error) { errors.push(error); }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Probe bridge cleanup failed.', { cause: errors[0] });
  }
}
