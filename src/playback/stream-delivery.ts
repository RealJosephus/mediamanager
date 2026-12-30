import { ReadableStream } from 'node:stream/web';
import { buildSignedProxyUrl, confirmsEndOfMedia, discardResponse, fetchForRequest, hasMediaTransform, isMediaErrorDocument,
  matchesMediaValidator, mediaModificationDate, mediaRangeLength, mediaResponseBody, parseKeepTracksParam, stripMatroskaBody,
  type MatroskaStripOptions } from '@mediamanager/proxy';
import { BinaryResult, binaryStreamResult, isEntityTag } from '../http/binary-result.js';
import { BindingError, httpError, type QueryValues } from '../http/binding.js';
import type { StorageResponseHandle, StorageResponseOptions, StorageStreamSource } from '../storage/contracts.js';
import { isSinglePartResponse } from '../storage/range.js';
import type { StorageStreamMode, VirtualFileSystem } from '../storage/vfs.js';
import { proxyMedia } from './proxy-media.js';
import { validStreamUrl, type MatroskaProxy, type ProxyCredentials } from './stream-proxy.js';
import { windowLifetimeSeconds, type MatroskaRelay } from './matroska-relay.js';

export const deliveryResponseHeaders = [
  'X-Stream-Strip-Mode', 'X-Stream-Stripped-Bytes', 'X-Stream-Raw-Bytes', 'X-Stream-Keep-Tracks', 'X-Stream-Window-Range',
  'X-Stream-Source-ETag', 'X-Stream-Source-Last-Modified', 'X-Stream-Window-Layout', 'X-Stream-Storage-Origin',
] as const;

export interface StreamDeliverySelection {
  route: 'auto' | 'server' | 'proxy';
  window?: { start: number; end: number; tracks: number[]; layout?: 'sparse' };
}

export function bindStreamDeliveryQuery(query: QueryValues, range: string | undefined) {
  const fields = new Map<string, string>();
  for (const [name, value] of query) {
    const key = name.toLowerCase();
    if (!['streamdelivery', 'mkvwindow', 'mkvtracks', 'mkvlayout'].includes(key)) continue;
    if (fields.has(key)) throw new BindingError(name, 'Specify each stream delivery parameter only once.');
    fields.set(key, value);
  }
  if (fields.has('mkvwindow') && range !== undefined) {
    throw new BindingError('mkvWindow', 'Request either an original byte range or a Cluster window.');
  }
  return bindStreamDelivery(fields.get('streamdelivery'), fields.get('mkvwindow'), fields.get('mkvtracks'), fields.get('mkvlayout'));
}

export function bindStreamDelivery(route?: string, window?: string, tracks?: string, layout?: string): StreamDeliverySelection | undefined {
  if (route === undefined && window === undefined && tracks === undefined && layout === undefined) return;
  if (route !== 'auto' && route !== 'server' && route !== 'proxy') throw new BindingError('streamDelivery', 'Invalid stream delivery route.');
  if (layout !== undefined && (layout !== 'sparse' || !window)) throw new BindingError('mkvLayout', 'Expected a sparse Cluster window.');
  if (window === undefined && tracks === undefined) return { route };
  const parsed = /^(\d+)-(\d+)$/u.exec(window ?? '');
  const start = Number(parsed?.[1]), end = Number(parsed?.[2]);
  // Even an empty Cluster needs its five-byte header and a Timestamp element.
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end - start < 6 || end - start >= 128 * 1024 * 1024) {
    throw new BindingError('mkvWindow', 'Expected a closed Cluster window between 7 bytes and 128 MiB.');
  }
  const keep = tracks && !/\s/u.test(tracks) ? parseKeepTracksParam(tracks) : undefined;
  if (!keep) throw new BindingError('mkvTracks', 'Expected up to 255 comma-separated Matroska track numbers from 1 to 4294967295.');
  return { route, window: { start, end, tracks: keep, ...(layout === 'sparse' && { layout }) } };
}

function modeHeaders(mode: StorageStreamMode) {
  return { 'X-Stream-Strip-Mode': mode, 'Cache-Control': 'private, no-store' };
}

function redirect(location: string, mode: StorageStreamMode) {
  return new BinaryResult(async (_request, response) => {
    response.writeHead(302, { ...modeHeaders(mode), Location: location, 'Content-Length': '0', 'Referrer-Policy': 'no-referrer' });
    response.end();
  });
}

type DeliveryStorage = Pick<VirtualFileSystem, 'openResponse'> & Partial<Pick<VirtualFileSystem, 'resolveStreamDelivery' | 'resolve'>>;
type DeliveryResult = BinaryResult<Promise<void>>;
type Window = NonNullable<StreamDeliverySelection['window']>;

function matchesWindow(contentRange: unknown, window: Window) {
  const match = typeof contentRange === 'string' && /^bytes (\d+)-(\d+)\/(\d+)$/iu.exec(contentRange);
  return match && Number(match[1]) === window.start && Number(match[2]) === window.end
    && BigInt(match[3]) > BigInt(window.end);
}

function matchesSource(ifRange: StorageResponseOptions['ifRange'], tag: string | null, modified: string | null) {
  const expected = Array.isArray(ifRange) ? ifRange[0] : ifRange;
  const headers = new Headers();
  if (tag !== null) headers.set('ETag', tag);
  if (modified !== null) headers.set('Last-Modified', modified);
  return matchesMediaValidator(expected, headers);
}

function storageMetadata(handle: StorageResponseHandle) {
  const metadata = new Headers();
  for (const [key, value] of Object.entries(handle.headers)) {
    if (value !== undefined) metadata.append(key, typeof value === 'string' ? value : value.join(','));
  }
  // An adapter can also supply an opaque storage version. Only a genuine
  // HTTP entity tag can be compared or forwarded to another reader.
  if (isEntityTag(handle.entityTag)) {
    if (metadata.has('etag') && metadata.get('etag') !== handle.entityTag) {
      throw httpError(502, 'The storage source returned conflicting media versions.');
    }
    metadata.set('etag', handle.entityTag);
  }
  return metadata;
}

// Acquire the storage iterator on the first HTTP write. In particular, HEAD
// and responses rejected before sending must never begin a storage read.
async function* storageMedia(handle: StorageResponseHandle, signal?: AbortSignal, selection?: MatroskaStripOptions) {
  signal?.throwIfAborted();
  const source = ReadableStream.from(handle.stream);
  const body = selection ? stripMatroskaBody(source, selection) : source;
  try {
    yield* mediaResponseBody(body, signal ?? new AbortController().signal);
  } catch (error) {
    if (!signal?.aborted && error instanceof DOMException && error.name === 'TimeoutError') {
      throw httpError(504, 'The storage source stopped providing media.');
    }
    throw error;
  }
}

async function openClusterWindow(
  storage: DeliveryStorage, path: string, window: Window, options: StorageResponseOptions, headOnly: boolean,
): Promise<StorageResponseHandle> {
  const rangeHeader = `bytes=${window.start}-${window.end}`;
  const handle = await storage.openResponse(path, { ...options, identityEncoding: true, rangeHeader });
  try {
    const metadata = storageMetadata(handle);
    const contentRange = metadata.get('content-range');
    const sourceTag = metadata.get('etag');
    const sourceModified = metadata.get('last-modified');
    const validator = Array.isArray(options.ifRange) ? options.ifRange[0] : options.ifRange;
    const windowLength = window.end - window.start + 1;
    if (handle.statusCode !== 206 || !contentRange || hasMediaTransform(metadata)
      || mediaRangeLength(rangeHeader, validator, metadata, { exact: true, requireTotal: true }) !== BigInt(windowLength)
      || handle.contentLength != null && BigInt(handle.contentLength) !== BigInt(windowLength)) {
      throw httpError(502, 'The storage source did not return the requested Cluster byte window.');
    }
    const headers = { ...modeHeaders('server'), 'X-Stream-Raw-Bytes': String(windowLength),
      ...(isEntityTag(sourceTag) ? { 'X-Stream-Source-ETag': sourceTag } : {}),
      ...(sourceModified ? { 'X-Stream-Source-Last-Modified': sourceModified } : {}),
      ...(window.layout && { 'X-Stream-Window-Layout': window.layout }),
      'X-Stream-Keep-Tracks': window.tracks.join(','), 'X-Stream-Window-Range': contentRange };
    if (headOnly) return { statusCode: 200, headers, stream: [], close: () => handle.close() };
    const stream = storageMedia(handle, options.signal, { keepTracks: window.tracks, windowLength, preserveOffsets: window.layout === 'sparse' });
    return { statusCode: 200, headers, stream, close: () => handle.close() };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// A negotiated raw read can be combined with a filtered Cluster, an attachment
// or a later seek from another route. It needs the original representation even
// when an HTTP adapter also supports transparent decoding for ordinary clients.
async function openRawMedia(storage: DeliveryStorage, path: string, options: StorageResponseOptions,
  purpose: 'playback' | 'download' = 'playback'): Promise<StorageResponseHandle> {
  const handle = await storage.openResponse(path, { ...options, identityEncoding: true });
  try {
    const metadata = storageMetadata(handle);
    const validator = Array.isArray(options.ifRange) ? options.ifRange[0] : options.ifRange;
    const { statusCode } = handle;
    if (statusCode === 416 && !hasMediaTransform(metadata) && matchesMediaValidator(validator, metadata)
      && confirmsEndOfMedia(options.rangeHeader, metadata)) {
      // Keep the verified file identity and length, never the storage error page.
      const tag = metadata.get('etag'), modified = metadata.get('last-modified'), date = mediaModificationDate(metadata.get('date'));
      return { statusCode, entityTag: isEntityTag(tag) ? tag : undefined,
        headers: { ...(purpose === 'playback' && modeHeaders('server')), 'content-range': metadata.get('content-range')!,
          ...(modified && { 'last-modified': modified }), ...(date && { date }), 'accept-ranges': 'bytes', 'content-length': '0' },
        stream: [], close: () => handle.close() };
    }
    if (statusCode !== 200 && statusCode !== 206) {
      throw httpError(statusCode >= 400 && statusCode <= 599 && statusCode !== 416 ? statusCode : 502,
        'The storage source could not read the requested media.');
    }
    const span = statusCode === 206 ? mediaRangeLength(options.rangeHeader, validator, metadata, { requireTotal: true }) : undefined;
    const declared = metadata.get('content-length');
    if (hasMediaTransform(metadata) || !isSinglePartResponse(metadata.get('content-type')) || isMediaErrorDocument(metadata.get('content-type'))
      || (metadata.get('content-encoding') ?? 'identity').toLowerCase() !== 'identity'
      || (statusCode === 206 ? span === undefined : metadata.has('content-range') || !matchesMediaValidator(null, metadata))
      || declared !== null && !/^\d+$/u.test(declared)) {
      throw httpError(502, 'The storage source did not return the requested original bytes.');
    }
    const length = span ?? (declared === null ? undefined : BigInt(declared));
    if (length !== undefined && handle.contentLength != null && length !== BigInt(handle.contentLength)) {
      throw httpError(502, 'The storage source returned conflicting media lengths.');
    }
    const headers = Object.fromEntries([...metadata].filter(([key, value]) =>
      ['content-type', 'content-range', 'accept-ranges', 'last-modified'].includes(key) ||
      key === 'date' && mediaModificationDate(value)));
    const etag = metadata.get('etag');
    const contentLength = length ?? handle.contentLength;
    return { statusCode, contentLength, entityTag: isEntityTag(etag) ? etag : undefined,
      headers: { ...headers, ...(purpose === 'playback' && { ...modeHeaders('server'), 'X-Stream-Stripped-Bytes': '0' }),
        ...(contentLength != null && { 'content-length': String(contentLength) }) },
      stream: storageMedia(handle, options.signal), close: () => handle.close() };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// Check storage metadata before the attachment writer maps active document
// types to octet-stream. Downloads never negotiate a playback delivery mode.
export function originalMediaDownload(storage: DeliveryStorage, path: string, contentType: string | null, filename: string) {
  return binaryStreamResult(options => openRawMedia(storage, path, options, 'download'),
    { contentType, filename, includeEntityTag: true });
}

function serverResult(storage: DeliveryStorage, path: string, window: Window | undefined, contentType: string | null,
  requestHeaders: StorageResponseOptions['requestHeaders'], filename?: string) {
  if (window) return new BinaryResult((request, response) => binaryStreamResult(
    options => openClusterWindow(storage, path, window, options, request.method === 'HEAD'),
    { contentType, requestHeaders }).send(request, response));
  return binaryStreamResult(options => openRawMedia(storage, path, options),
    { contentType, filename, requestHeaders, includeEntityTag: true });
}

function unavailableWindow() {
  return httpError(409, 'Matroska filtering is unavailable. Request the original byte range.');
}

function relayResult(storage: DeliveryStorage, path: string, window: Window, contentType: string | null,
  requestHeaders: StorageResponseOptions['requestHeaders']) {
  const resolved = storage.resolve?.(path);
  return binaryStreamResult(async options => {
    if (resolved) {
      const current = storage.resolve?.(path);
      if (current?.adapter !== resolved.adapter || current.path !== resolved.path) throw unavailableWindow();
    }
    // A changed file can turn If-Range into 200, or clip the end of the range.
    // Only the exact original extent may leave the server under this grant.
    const handle = await openRawMedia(storage, path, options);
    if (handle.statusCode !== 206 || !matchesWindow(handle.headers['content-range'], window)) {
      await handle.close();
      throw unavailableWindow();
    }
    return handle;
  }, { contentType, requestHeaders, includeEntityTag: true });
}

interface WindowGrant extends Window { method: 'GET' | 'HEAD'; noRedirect?: true }

async function delegatedUrl(proxy: ProxyCredentials, source: StorageStreamSource, mode: 'proxy-via-server' | 'redirect-proxy', window?: WindowGrant) {
  const nowEpochSeconds = Math.floor(Date.now() / 1000);
  const maxAge = window ? windowLifetimeSeconds : 300;
  const ttlSeconds = Math.min(maxAge, source.expiresAt !== undefined ? Math.floor(source.expiresAt / 1000) - nowEpochSeconds : maxAge);
  if (!(ttlSeconds > 0)) return;
  return buildSignedProxyUrl({ proxyBaseUrl: proxy.url, signingSecret: proxy.signingSecret,
    sealingSecret: proxy.sealingSecret, upstreamUrl: source.url, upstreamHeaders: { ...source.headers },
    sealUpstreamUrl: true, mode: mode === 'proxy-via-server' ? 'server-proxy' : mode,
    mediaScope: window ? { start: window.start, end: window.end, method: window.method,
      layout: window.layout, noRedirect: window.noRedirect } : 'raw',
    keepTracks: window?.tracks, ttlSeconds, nowEpochSeconds });
}

function proxyResult(target: string, contentType: string | null, original: DeliveryResult | undefined, window?: Window) {
  return new BinaryResult(async (request, response) => {
    const lifetime = new AbortController();
    let opened: Response | undefined;
    const tunneled = binaryStreamResult(async options => {
      const headers = new Headers();
      if (!window && options.rangeHeader) headers.set('Range', options.rangeHeader);
      if (typeof options.ifRange === 'string') headers.set('If-Range', options.ifRange);
      headers.set('Accept-Encoding', 'identity');
      const signal = options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal;
      const upstream = await fetchForRequest(fetch, target, { method: request.method, headers, signal, redirect: 'error' });
      opened = upstream;
      signal.throwIfAborted();
      // A stale proxy can return a well-formed 416 for a shorter version.
      // Let the mounted storage determine EOF using the original range and validator.
      if (upstream.status !== 200 && upstream.status !== 206) {
        throw httpError(502, 'The stream proxy could not read the upstream media.');
      }
      // A proxy can be deployed independently of this server. Validate its response
      // before committing the client to a particular representation or file offset.
      const contentLength = !window && upstream.status === 206
        ? mediaRangeLength(options.rangeHeader, headers.get('If-Range'), upstream.headers, { requireTotal: true }) : undefined;
      // Older relays omit this field. A new relay may report one opaque
      // 32-byte origin ID in unpadded base64url, never a storage URL.
      const storageOrigin = upstream.headers.get('x-stream-storage-origin');
      if ((upstream.headers.get('content-encoding') ?? 'identity').toLowerCase() !== 'identity'
        || !isSinglePartResponse(upstream.headers.get('content-type')) || isMediaErrorDocument(upstream.headers.get('content-type'))
        || storageOrigin !== null && !/^[\w-]{42}[AEIMQUYcgkosw048]$/u.test(storageOrigin)
        || upstream.headers.get('x-stream-strip-mode') !== 'server-proxy'
        || upstream.headers.get('x-stream-window-layout') !== (window?.layout ?? null)
        || !window && (hasMediaTransform(upstream.headers)
          || upstream.status === 206 && contentLength === undefined
          || upstream.status === 200 && (options.rangeHeader || upstream.headers.has('content-range')
            || !matchesMediaValidator(null, upstream.headers)))) {
        throw httpError(502, 'The stream proxy did not return the requested media range.');
      }
      const rawBytes = upstream.headers.get('x-stream-raw-bytes');
      if (window && (upstream.status !== 200 || upstream.headers.has('content-range') || upstream.headers.has('etag')
        || upstream.headers.has('accept-ranges') || upstream.headers.has('last-modified')
        || ['x-stream-retained-bytes', 'x-stream-stripped-tracks', 'x-stream-stripped-bytes'].some(name => upstream.headers.has(name))
        || !matchesSource(options.ifRange, upstream.headers.get('x-stream-source-etag'), upstream.headers.get('x-stream-source-last-modified'))
        || !matchesWindow(upstream.headers.get('x-stream-window-range'), window)
        || upstream.headers.get('x-stream-keep-tracks') !== window.tracks.join(',')
        || !rawBytes || !/^\d+$/u.test(rawBytes) || Number(rawBytes) !== window.end - window.start + 1)) {
        throw httpError(502, 'The stream proxy did not return the selected Cluster window and tracks.');
      }
      const forwarded = { ...Object.fromEntries([...upstream.headers].filter(([key, value]) =>
        !window && key === 'date' && mediaModificationDate(value) ||
        ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified',
          ...deliveryResponseHeaders.map(name => name.toLowerCase())].includes(key) && key !== 'x-stream-strip-mode')),
      ...(contentLength !== undefined && { 'content-length': String(contentLength) }),
      ...(window && { 'x-stream-raw-bytes': String(window.end - window.start + 1) }), ...modeHeaders('proxy-via-server') };
      return { statusCode: upstream.status, headers: forwarded, contentLength,
        stream: proxyMedia(upstream, window, signal), close() { lifetime.abort(); } };
    }, { contentType });
    // Give the mounted source a chance to respond inside the player's 15 s
    // window. The opening deadline must never truncate a playing stream.
    const opening = setTimeout(() => { if (!response.headersSent) lifetime.abort(); }, 10_000);
    try {
      try { await tunneled.send(request, response); }
      finally {
        clearTimeout(opening);
        lifetime.abort();
        // HEAD and rejected metadata never enter the body iterator. A fetch
        // implementation may stop observing the signal as soon as it resolves.
        if (opened && !opened.bodyUsed) discardResponse(opened);
      }
    } catch (error) {
      if (request.aborted || response.headersSent || response.destroyed) throw error;
      if (!original) throw unavailableWindow();
      await original.send(request, response);
    }
  });
}

export async function negotiateStreamDelivery(storage: DeliveryStorage, path: string, contentType: string | null,
  selection: StreamDeliverySelection, proxy: ProxyCredentials | undefined,
  { signal, extraHeaders, requestHeaders, filename, matroskaProxy, relay }: {
    matroskaProxy?: MatroskaProxy; relay?: MatroskaRelay;
    signal?: AbortSignal; filename?: string; extraHeaders?: Readonly<Record<string, string>> | null;
    requestHeaders?: StorageResponseOptions['requestHeaders'] } = {},
): Promise<DeliveryResult> {
  const { window } = selection;
  if (window && (!matroskaProxy || matroskaProxy.mode === 'disabled')) throw unavailableWindow();
  if (window && contentType !== 'video/x-matroska' && contentType !== 'audio/x-matroska') {
    throw httpError(400, 'Cluster windows are available for Matroska media.');
  }
  if (window && matroskaProxy?.mode === 'built-in' || !window && selection.route === 'server') {
    return serverResult(storage, path, window, contentType, requestHeaders, filename);
  }
  let delivery: Awaited<ReturnType<VirtualFileSystem['resolveStreamDelivery']>> | undefined;
  try { delivery = await storage.resolveStreamDelivery?.(path, { signal }); }
  catch { signal?.throwIfAborted(); }
  const source = delivery?.mode === 'server' ? undefined : delivery?.source;
  const address = source && URL.parse(source.url);
  const direct = source && address && validStreamUrl(address) && (source.expiresAt === undefined || source.expiresAt > Date.now())
    ? { ...source, url: address.href, headers: { ...source.headers, ...extraHeaders } } : undefined;
  if (window) {
    if (matroskaProxy?.mode !== 'external') throw unavailableWindow();
    const selected = matroskaProxy.proxy;
    // Only the configured Matroska proxy may filter. Keep server-only
    // requests and proxy-via-server mounts on the same client connection.
    const mode = selection.route === 'server' || delivery?.mode === 'proxy-via-server' || !delivery
      ? 'proxy-via-server' : 'redirect-proxy';
    return BinaryResult.stream(async (request, response) => {
      const { method } = request;
      const ifRange = request.headers['if-range'];
      if (method !== 'GET' && method !== 'HEAD' || Array.isArray(ifRange)) throw unavailableWindow();
      const upstream = direct ?? await relay?.issue(selected, {
        method, range: `bytes=${window.start}-${window.end}`, ifRange,
        read: relayResult(storage, path, window, contentType, requestHeaders),
      });
      if (!upstream) throw unavailableWindow();
      const target = await delegatedUrl(selected, upstream, mode, { ...window, method, ...(!direct && { noRedirect: true }) });
      if (!target) throw unavailableWindow();
      const result = mode === 'redirect-proxy' ? redirect(target, mode) : proxyResult(target, contentType, undefined, window);
      await result.send(request, response);
    });
  }
  const server = serverResult(storage, path, undefined, contentType, requestHeaders, filename);
  if (!delivery || !direct) return server;
  let { mode } = delivery;
  if (mode === 'redirect-302') {
    if (selection.route !== 'proxy' && direct.redirectAllowed && !Object.keys(direct.headers).length) return redirect(direct.url, mode);
    mode = 'redirect-proxy';
  }
  if (!proxy || mode === 'server') return server;
  const target = await delegatedUrl(proxy, direct, mode);
  if (!target) return server;
  return mode === 'redirect-proxy' ? redirect(target, mode) : proxyResult(target, contentType, server);
}
