import http from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { failureProperty } from '../core/operation-failure.js';
import { captureOutboundScope } from '../network/outbound-dispatcher.js';
import { StorageError } from '../storage/errors.js';
import { joinPath, normalizePath, validateName } from '../storage/paths.js';
import { parseContentRange, rangeHeader, singleRange } from '../storage/range.js';
import { approveOutboundDestination, safeOutboundFetch } from '../metadata/outbound-fetch.js';
import type { OutboundFetchOptions } from '../metadata/outbound-fetch.js';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { StorageBytes, StorageReadHandle, StorageReadOptions } from '../storage/contracts.js';
import type { VirtualFileSystem } from '../storage/vfs.js';

const playlistLimit = 4 * 1024 * 1024;
const rewrittenPlaylistLimit = 16 * 1024 * 1024;
const readStatuses = new Map<unknown, number>([['not-found', 404], ['permission-denied', 403], ['range-not-satisfiable', 416]]);

export type LiveReadHandle = Omit<StorageReadHandle, 'stream'> & { stream?: StorageBytes };
export type OpenLiveRead = (options: { signal: AbortSignal }) => LiveReadHandle | PromiseLike<LiveReadHandle>;

type MappedRead = StorageReadHandle & { mapReference?(value: string): string };
type OpenMappedRead = (relative: string, options: StorageReadOptions) => Promise<MappedRead>;
type BridgeInput = { openRead: OpenLiveRead; suffix?: never; openMapped?: never } | { openMapped: OpenMappedRead; suffix: string; openRead?: never };
type BridgeLeaseState = BridgeInput & { signal: AbortSignal; requests: Set<Promise<void>>; failures: unknown[]; release(): Promise<void> };

function* playlistReferences(line: string) {
  if (!line.startsWith('#')) { yield { value: line, start: 0 }; return; }
  const colon = line.indexOf(':');
  if (colon < 0 || !line.startsWith('#EXT-X-')) return;
  const attributes = line.slice(colon + 1);
  if (!/^[ \t]*[A-Z0-9-]+[ \t]*=/iu.test(attributes)) return;
  const field = /[ \t]*([A-Z0-9-]+)[ \t]*=[ \t]*/iy;
  const invalid = () => new StorageError('invalid-response', 'A mapped HLS playlist contains an invalid attribute list.');
  let offset = 0;
  while (offset < attributes.length) {
    field.lastIndex = offset;
    const match = field.exec(attributes);
    if (!match) throw invalid();
    const start = field.lastIndex;
    let value;
    if (attributes[start] === '"') {
      const end = attributes.indexOf('"', start + 1);
      if (end < 0) throw invalid();
      value = attributes.slice(start + 1, end);
      offset = end + 1;
      while (offset < attributes.length && /[ \t]/u.test(attributes[offset])) offset++;
      if (offset < attributes.length && attributes[offset] !== ',') throw invalid();
    } else {
      const comma = attributes.indexOf(',', start);
      offset = comma < 0 ? attributes.length : comma;
      value = attributes.slice(start, offset).trim();
      if (!value || value.includes('"')) throw invalid();
    }
    offset++;
    const name = match[1].toUpperCase();
    if (name === 'URI' || name.endsWith('-URI')) yield { value, start: colon + 1 + start + Number(attributes[start] === '"') };
  }
}

function mappedPlaylist(text: string, url: URL, root: string, mapReference?: (value: string) => string) {
  const lines = text.split(/\r\n|\n|\r/u);
  let rewrittenBytes = mapReference ? Buffer.byteLength(text) : 0;
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line) continue;
    const parts: string[] = [];
    let offset = 0;
    for (const { value: reference, start } of playlistReferences(line)) {
      if (mapReference) {
        const mapped = mapReference(reference);
        rewrittenBytes += Buffer.byteLength(mapped) - Buffer.byteLength(reference);
        if (rewrittenBytes > rewrittenPlaylistLimit) throw new StorageError('invalid-response', 'The rewritten HLS playlist is too large.');
        parts.push(line.slice(offset, start), mapped);
        offset = start + reference.length;
        continue;
      }
      const target = URL.parse(reference, url.href);
      if (!reference || reference !== reference.trim() || !target || target.origin !== url.origin || !target.pathname.startsWith(root)
        || /^[\/\\]|^[A-Za-z][A-Za-z0-9+.-]*:|[\\\u0000-\u001f\u007f]|\{\$/u.test(reference)) {
        throw new StorageError('permission-denied', 'A mapped HLS reference must stay inside its storage mount.');
      }
    }
    if (parts.length) lines[index] = parts.join('') + line.slice(offset);
  }
  return mapReference ? lines.join('\n') : text;
}

function looksLikeHlsPlaylist(buffer: Buffer) {
  const prefix = buffer.toString('utf8').replace(/^\ufeff/u, '').replace(/^[\t\n\r ]+/u, '');
  return prefix.startsWith('#EXTM3U');
}

async function* mappedHlsBody(stream: StorageBytes, url: URL, root: string, mapReference?: (value: string) => string,
  reportRewrittenSize?: (size: number) => void) {
  const parts: Uint8Array[] = [];
  let size = 0, playlist: boolean | undefined;
  const sniffLimit = 4096;
  for await (const bytes of stream) {
    if (playlist === false) { yield bytes; continue; }
    parts.push(bytes);
    size += bytes.byteLength;
    if (playlist === undefined) {
      const prefix = Buffer.concat(parts, Math.min(size, sniffLimit)).toString('utf8').replace(/^\ufeff/u, '').replace(/^[\t\n\r ]+/u, '');
      if (prefix.length >= 7) {
        playlist = prefix.startsWith('#EXTM3U');
        if (!playlist) { yield* parts; parts.length = 0; }
      } else if (size >= sniffLimit) {
        throw new StorageError('invalid-response', 'The media input has no identifiable prefix.');
      }
    }
    if (playlist && size > playlistLimit) throw new StorageError('invalid-response', 'The mapped HLS playlist is too large.');
  }
  if (playlist === undefined && parts.length) {
    const prefix = Buffer.concat(parts, size).toString('utf8').replace(/^\ufeff/u, '').replace(/^[\t\n\r ]+/u, '');
    playlist = prefix.startsWith('#EXTM3U');
  }
  if (playlist) {
    const checked = mappedPlaylist(Buffer.concat(parts, size).toString('utf8'), url, root, mapReference);
    if (mapReference) {
      const rewritten = Buffer.from(checked);
      reportRewrittenSize?.(rewritten.byteLength);
      yield rewritten;
      return;
    }
  }
  yield* parts;
}

/** Private forward-only original bytes for ffprobe. Each HTTP request owns an
 * independent byte reader; it never creates another public open consumer. */
export class LiveStreamReadBridge {
  #outbound = captureOutboundScope();
  #server: Server | undefined;
  #starting: Promise<void> | undefined;
  #origin: string | undefined;
  #closed = false;
  #leases = new Map<string, BridgeLeaseState>();
  #requests = new Set<Promise<void>>();
  #closeFailures: unknown[] = [];
  #closing: Promise<void> | undefined;

  async #start() {
    if (this.#closed) throw new Error('The live stream probe bridge is closed.');
    if (!this.#starting) {
      const pending = (async () => {
        const server = http.createServer((request, response) => {
          const handled = this.#outbound(() => this.#serve(request, response)); this.#requests.add(handled);
          void handled.finally(() => this.#requests.delete(handled)).catch(() => {});
        });
        server.requestTimeout = 0; server.headersTimeout = 10000;
        server.listen(0, '127.0.0.1');
        try { await once(server, 'listening'); }
        catch (error) { server.close(); throw error; }
        this.#server = server;
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('The live stream probe bridge did not bind a TCP socket.');
        this.#origin = `http://127.0.0.1:${address.port}`;
      })();
      this.#starting = pending;
      void pending.catch(() => { if (this.#starting === pending) this.#starting = undefined; });
    }
    return this.#starting;
  }

  async lease(openRead: OpenLiveRead, { signal }: { signal?: AbortSignal } = {}) {
    if (typeof openRead !== 'function') throw new TypeError('A live probe bridge requires owned byte readers.');
    return this.#lease({ openRead }, signal);
  }

  async leaseMappedHls(vfs: Pick<VirtualFileSystem, 'resolve' | 'openRead'>, filename: string, { signal }: { signal?: AbortSignal } = {}) {
    filename = normalizePath(filename);
    const { mount, adapter } = vfs.resolve(filename);
    const suffix = filename.slice(mount.path === '/' ? 1 : mount.path.length + 1).split('/').map(encodeURIComponent).join('/');
    const openMapped: OpenMappedRead = (relative, options) => {
      const parts = relative.split('/').map(name => validateName(decodeURIComponent(name)));
      const target = joinPath(mount.path, parts.join('/'));
      const resolved = vfs.resolve(target);
      if (resolved.mount !== mount || resolved.adapter !== adapter) throw new StorageError('permission-denied', 'The HLS storage mount changed.');
      return vfs.openRead(target, options);
    };
    return this.#lease({ suffix, openMapped }, signal);
  }

  async leaseRemoteHttp(url: string, { signal, allowedPrivateOrigins, headers, lookup, fetch: fetchImpl }: {
    signal?: AbortSignal;
    allowedPrivateOrigins: readonly string[];
    headers?: RequestInit['headers'];
    lookup?: OutboundFetchOptions['lookup'];
    fetch?: OutboundFetchOptions['fetch'];
  }) {
    await approveOutboundDestination(url, { allowedPrivateOrigins, lookup, signal });
    const origin = new URL(url).origin, secret = randomBytes(32);
    const signature = (key: string) => createHmac('sha256', secret).update(key).digest('base64url');
    // Signed names let long-running live playlists rotate segments without accumulating server state.
    const resource = (reference: string, base: string) => {
      const target = URL.parse(reference, base);
      if (!reference || !target || !/^https?:$/u.test(target.protocol) || target.username || target.password
        || /[\\\u0000-\u001f\u007f]|\{\$/u.test(reference) || target.href.length > 8192) {
        throw new StorageError('permission-denied', 'Unsupported remote media reference.');
      }
      const key = Buffer.from(target.href).toString('base64url');
      return key + '.' + signature(key) + (/\.[A-Za-z0-9]{1,16}$/u.exec(target.pathname)?.[0] ?? '');
    };
    const openMapped: OpenMappedRead = async (relative, options) => {
      const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)(?:\.[A-Za-z0-9]{1,16})?$/u.exec(relative);
      if (!match || signature(match[1]) !== match[2]) throw new StorageError('permission-denied', 'Unknown remote media reference.');
      const target = new URL(Buffer.from(match[1], 'base64url').toString('utf8'));
      const outbound = new Headers(target.origin === origin ? headers : undefined);
      const crossOrigin = new Headers();
      const range = rangeHeader(options.range);
      if (range && range !== 'bytes=0-') { outbound.set('Range', range); crossOrigin.set('Range', range); }
      else outbound.delete('Range');
      outbound.set('Accept-Encoding', 'identity');
      crossOrigin.set('Accept-Encoding', 'identity');
      const lifetime = new AbortController();
      const readSignal = options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal;
      try {
        const result = await safeOutboundFetch(target, { headers: outbound, crossOriginHeaders: crossOrigin, allowedPrivateOrigins, lookup, fetch: fetchImpl, signal: readSignal });
        if (!result.ok || !result.body) throw new StorageError('invalid-response', 'The remote media resource could not be read.');
        const partial = result.status === 206 ? parseContentRange(result.headers.get('content-range')) : undefined;
        const encoding = result.headers.get('content-encoding')?.trim().toLowerCase();
        if (encoding && encoding !== 'identity') {
          throw new StorageError('invalid-response', 'The remote media resource returned an unexpected Content-Encoding.');
        }
        const declaredLength = result.headers.get('content-length');
        const size = declaredLength && /^\d+$/u.test(declaredLength)
          ? BigInt(declaredLength) : null;
        return { stream: result.body, close: () => lifetime.abort(), range: partial, rangeHonored: Boolean(partial),
          totalSize: partial ? partial.totalSize : size, contentLength: partial ? partial.end - partial.start + 1n : size,
          mapReference: value => resource(value, result.url || target.href) };
      } catch (error) { lifetime.abort(); throw error; }
    };
    return this.#lease({ suffix: resource(url, url), openMapped }, signal);
  }

  async #lease(input: BridgeInput, signal?: AbortSignal) {
    signal?.throwIfAborted(); await this.#start(); signal?.throwIfAborted();
    if (this.#closed) throw new Error('The live stream probe bridge is closed.');
    const token = randomBytes(32).toString('hex'), lifetime = new AbortController();
    const requests = new Set<Promise<void>>(), failures: unknown[] = [];
    let closing: Promise<void> | undefined;
    const release = () => closing ??= (async () => {
      this.#leases.delete(token); lifetime.abort(); signal?.removeEventListener('abort', aborted);
      while (requests.size) await Promise.allSettled([...requests]);
      if (failures.length) throw new AggregateError(failures, 'A live probe byte reader failed to close.');
    })();
    const aborted = () => { void release().catch(() => {}); };
    const state: BridgeLeaseState = { ...input, signal: signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal, requests, failures, release };
    this.#leases.set(token, state); signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) { await release(); signal.throwIfAborted(); }
    return Object.freeze({ url: `${this.#origin}/${token}${input.suffix ? '/' + input.suffix : ''}`, release });
  }

  async #serve(request: IncomingMessage, response: ServerResponse) {
    const match = /^\/([a-f0-9]{64})(?:\/([^?#]+)(?:\?[^#]*)?)?$/u.exec(request.url ?? '');
    const token = match?.[1];
    const state = token === undefined ? undefined : this.#leases.get(token);
    const relative = match?.[2];
    if (!state || Boolean(relative) !== Boolean(state.openMapped) || state.signal.aborted) { response.writeHead(404); response.end(); return; }
    if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405, { Allow: 'GET, HEAD' }); response.end(); return; }
    if (state.requests.size >= 8) { response.writeHead(429); response.end(); return; }
    const lifetime = new AbortController(), signal = AbortSignal.any([state.signal, lifetime.signal]);
    let handle: (LiveReadHandle & Pick<MappedRead, 'mapReference'>) | undefined;
    const aborted = () => { lifetime.abort(); void Promise.resolve(handle?.close()).catch(() => {}); };
    request.once('aborted', aborted); response.once('close', aborted); signal.addEventListener('abort', aborted, { once: true });
    const completion = Promise.withResolvers<void>(); state.requests.add(completion.promise);
    try {
      response.setHeader('Content-Type', 'application/octet-stream'); response.setHeader('Cache-Control', 'no-store');
      if (!relative && request.method === 'HEAD') { response.writeHead(200); response.end(); return; }
      const requestedRange = relative ? singleRange(request.headers.range) : undefined;
      if (relative && state.openMapped && requestedRange
        && ((requestedRange.start ?? 0n) > 0n || requestedRange.end != null || requestedRange.suffix != null)) {
        const probeHandle = await state.openMapped(relative, { signal, range: { start: 0n, end: 4095n } });
        try {
          const chunks: Uint8Array[] = [];
          let total = 0;
          for await (const bytes of probeHandle.stream) {
            chunks.push(bytes);
            total += bytes.byteLength;
            if (total >= 4096) break;
          }
          if (looksLikeHlsPlaylist(Buffer.concat(chunks, Math.min(total, 4096)))) {
            throw new StorageError('permission-denied', 'Partial range requests are not allowed on mapped HLS playlists.');
          }
        } finally {
          await probeHandle?.close();
        }
      }
      handle = await (relative ? state.openMapped?.(relative, { signal, range: requestedRange }) : state.openRead?.({ signal }));
      signal.throwIfAborted();
      if (!handle?.stream || !(Symbol.asyncIterator in handle.stream) || !handle.stream[Symbol.asyncIterator]) throw new TypeError('The original input has no byte reader.');
      let stream = handle.stream;
      if (relative) {
        if (handle.contentLength != null) response.setHeader('Content-Length', String(handle.contentLength));
        if (handle.rangeHonored) {
          response.setHeader('Accept-Ranges', 'bytes');
          if (!handle.range) throw new StorageError('invalid-response', 'A mapped byte reader has no honored range bounds.');
          response.setHeader('Content-Range', `bytes ${handle.range.start}-${handle.range.end}/${handle.totalSize ?? '*'}`);
        }
        if (request.method === 'HEAD') {
          if (handle.mapReference && !handle.rangeHonored) response.removeHeader('Content-Length');
          response.writeHead(handle.rangeHonored ? 206 : 200).end();
          return;
        }
        const partial = handle.rangeHonored;
        stream = mappedHlsBody(stream, new URL(request.url ?? '', this.#origin), `/${token}/`, handle.mapReference, size => {
          if (partial) throw new StorageError('permission-denied', 'Partial range requests are not allowed on mapped HLS playlists.');
          response.setHeader('Content-Length', String(size));
        });
      }
      if (relative) response.statusCode = handle.rangeHonored ? 206 : 200;
      else response.writeHead(200);
      for await (const bytes of stream) {
        signal.throwIfAborted();
        if (!(bytes instanceof Uint8Array)) throw new TypeError('An original stream must yield bytes.');
        if (!response.write(bytes)) await once(response, 'drain', { signal });
      }
      response.end();
    } catch (error) {
      if (response.headersSent) response.destroy();
      else {
        response.removeHeader('Content-Length');
        response.removeHeader('Content-Range');
        const status = signal.aborted ? 499 : readStatuses.get(failureProperty(error, 'code')) ?? 502;
        response.writeHead(status).end();
      }
    } finally {
      request.removeListener('aborted', aborted); response.removeListener('close', aborted); signal.removeEventListener('abort', aborted);
      try { await handle?.close(); }
      catch (error) { state.failures.push(error); this.#closeFailures.push(error); }
      finally { state.requests.delete(completion.promise); completion.resolve(); }
    }
  }

  close() {
    this.#closed = true;
    return this.#closing ??= (async () => {
      if (this.#starting) await this.#starting;
      await Promise.allSettled([...this.#leases.values()].map(state => state.release()));
      while (this.#requests.size) await Promise.allSettled([...this.#requests]);
      const server = this.#server;
      if (server) await new Promise<void>((resolve, reject) => {
        server.closeAllConnections(); server.close(error => error ? reject(error) : resolve());
      });
      if (this.#closeFailures.length) throw new AggregateError(this.#closeFailures, 'Live probe byte readers failed to drain.');
    })();
  }
}
