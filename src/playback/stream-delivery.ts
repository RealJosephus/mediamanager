import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream, ReadableWritablePair as NodeStreamPair } from 'node:stream/web';
import { buildSignedProxyUrl, createMatroskaStripStream, matchesMediaValidator, mediaModificationDate, mediaRangeLength } from '@mediamanager/proxy';
import { BinaryResult, binaryStreamResult, isEntityTag } from '../http/binary-result.js';
import { BindingError, httpError, type QueryValues } from '../http/binding.js';
import type { StorageResponseHandle, StorageResponseOptions, StorageStreamSource } from '../storage/contracts.js';
import type { StorageStreamMode, VirtualFileSystem } from '../storage/vfs.js';

export const deliveryResponseHeaders = [
  'X-Stream-Strip-Mode', 'X-Stream-Stripped-Bytes', 'X-Stream-Raw-Bytes', 'X-Stream-Keep-Tracks', 'X-Stream-Window-Range',
  'X-Stream-Source-ETag', 'X-Stream-Source-Last-Modified', 'X-Stream-Window-Layout',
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
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end - start < 4 || end - start >= 128 * 1024 * 1024) {
    throw new BindingError('mkvWindow', 'Expected a closed Cluster byte window of at most 128 MiB.');
  }
  const keep = tracks?.split(',') ?? [];
  if (!keep.length || keep.length > 255 || keep.some(track => !/^\d{1,3}$/u.test(track) || Number(track) < 1 || Number(track) > 255)) {
    throw new BindingError('mkvTracks', 'Expected comma-separated Matroska track numbers from 1 to 255.');
  }
  return { route, window: { start, end, tracks: [...new Set(keep.map(Number))], ...(layout === 'sparse' && { layout }) } };
}

interface ProxyCredentials {
  url: string;
  signingSecret: string;
  sealingSecret?: string;
}

export function readStreamProxy(environment: Readonly<Record<string, string | undefined>>): ProxyCredentials | undefined {
  const url = environment.MEDIAMANAGER_STREAM_PROXY_URL;
  if (!url) return;
  const address = new URL(url);
  const signingSecret = environment.MEDIAMANAGER_STREAM_PROXY_SIGNING_SECRET;
  const sealingSecret = environment.MEDIAMANAGER_STREAM_PROXY_SEALING_SECRET || undefined;
  if (!validStreamUrl(address) || address.search || !signingSecret || signingSecret.length < 16 || sealingSecret && sealingSecret.length < 16) {
    throw new TypeError('Invalid stream proxy URL or signing/sealing secret.');
  }
  return { url: address.href, signingSecret, sealingSecret };
}

function validStreamUrl(url: URL) {
  return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !url.hash;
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

type DeliveryStorage = Pick<VirtualFileSystem, 'openResponse'> & Partial<Pick<VirtualFileSystem, 'resolveStreamDelivery'>>;
type DeliveryResult = BinaryResult<Promise<void>>;
type Window = NonNullable<StreamDeliverySelection['window']>;

function matchesWindow(contentRange: unknown, window: Window) {
  const match = typeof contentRange === 'string' && /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(contentRange);
  return match && Number(match[1]) === window.start && Number(match[2]) === window.end
    && BigInt(match[3]) > BigInt(window.end);
}

function matchesSource(ifRange: StorageResponseOptions['ifRange'], tag: unknown, modified: unknown) {
  const expected = Array.isArray(ifRange) ? ifRange[0] : ifRange;
  const headers = new Headers();
  if (isEntityTag(tag)) headers.set('ETag', tag);
  const date = mediaModificationDate(modified);
  if (date) headers.set('Last-Modified', date);
  return matchesMediaValidator(expected, headers);
}

async function openClusterWindow(
  storage: DeliveryStorage, path: string, window: Window, options: StorageResponseOptions, headOnly: boolean,
): Promise<StorageResponseHandle> {
  const handle = await storage.openResponse(path, { ...options, rangeHeader: `bytes=${window.start}-${window.end}` });
  try {
    const contentRange = handle.headers['content-range'];
    const sourceTag = handle.headers.etag ?? handle.entityTag;
    const sourceModified = mediaModificationDate(handle.headers['last-modified']);
    const windowLength = window.end - window.start + 1;
    if (handle.statusCode !== 206 || typeof contentRange !== 'string' || !matchesWindow(contentRange, window)
      || (handle.headers['content-encoding'] ?? 'identity') !== 'identity'
      || handle.headers['content-length'] !== undefined && handle.headers['content-length'] !== String(windowLength)
      || !matchesSource(options.ifRange, sourceTag, sourceModified)
      || handle.contentLength != null && Number(handle.contentLength) !== windowLength) {
      throw httpError(502, 'The storage source did not return the requested Cluster byte window.');
    }
    const headers = { ...modeHeaders('server'), 'X-Stream-Raw-Bytes': String(windowLength),
      ...(isEntityTag(sourceTag) ? { 'X-Stream-Source-ETag': sourceTag } : {}),
      ...(sourceModified ? { 'X-Stream-Source-Last-Modified': sourceModified } : {}),
      ...(window.layout && { 'X-Stream-Window-Layout': window.layout }),
      'X-Stream-Keep-Tracks': window.tracks.join(','), 'X-Stream-Window-Range': contentRange };
    if (headOnly) return { statusCode: 200, headers, stream: [], close: () => handle.close() };
    const filter = createMatroskaStripStream({ keepTracks: window.tracks, windowLength, preserveOffsets: window.layout === 'sparse' }).stream;
    const raw = Readable.from(handle.stream, { objectMode: false, signal: options.signal });
    // The Web adapter counts chunks by default. Do not treat the Node byte
    // watermark as permission to queue thousands of VFS reads on a slow client.
    const source = Readable.toWeb(raw, { strategy: { highWaterMark: 1 } }) as NodeReadableStream<Uint8Array>;
    const transformed = source.pipeThrough(filter as unknown as NodeStreamPair<Uint8Array, Uint8Array>);
    const stream = Readable.fromWeb(transformed, { signal: options.signal });
    return { statusCode: 200, headers, stream,
      async close() { try { stream.destroy(); raw.destroy(); } finally { await handle.close(); } } };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function serverResult(storage: DeliveryStorage, path: string, window: Window | undefined, contentType: string | null,
  original: DeliveryResult, requestHeaders: StorageResponseOptions['requestHeaders']) {
  if (window) return new BinaryResult((request, response) => binaryStreamResult(
    options => openClusterWindow(storage, path, window, options, request.method === 'HEAD'),
    { contentType, requestHeaders }).send(request, response));
  return new BinaryResult(async (request, response) => {
    for (const [name, value] of Object.entries(modeHeaders('server'))) response.setHeader(name, value);
    response.setHeader('X-Stream-Stripped-Bytes', '0');
    await original.send(request, response);
  });
}

async function delegatedUrl(proxy: ProxyCredentials, source: StorageStreamSource, mode: 'proxy-via-server' | 'redirect-proxy', window?: Window) {
  const nowEpochSeconds = Math.floor(Date.now() / 1000);
  const ttlSeconds = Math.min(300, source.expiresAt !== undefined ? Math.floor(source.expiresAt / 1000) - nowEpochSeconds : 300);
  if (!(ttlSeconds > 0)) return;
  const url = new URL(await buildSignedProxyUrl({ proxyBaseUrl: proxy.url, signingSecret: proxy.signingSecret,
    sealingSecret: proxy.sealingSecret, upstreamUrl: source.url, upstreamHeaders: { ...source.headers },
    sealUpstreamUrl: true, mode: mode === 'proxy-via-server' ? 'server-proxy' : mode,
    keepTracks: window?.tracks, ttlSeconds, nowEpochSeconds }));
  if (window) url.searchParams.set('window', `${window.start}-${window.end}`);
  if (window?.layout) url.searchParams.set('layout', window.layout);
  return url.href;
}

function proxyResult(target: string, contentType: string | null, original: DeliveryResult, window?: Window) {
  return new BinaryResult(async (request, response) => {
    const tunneled = binaryStreamResult(async options => {
      const headers = new Headers();
      if (!window && options.rangeHeader) headers.set('Range', options.rangeHeader);
      if (typeof options.ifRange === 'string') headers.set('If-Range', options.ifRange);
      headers.set('Accept-Encoding', 'identity');
      const upstream = await fetch(target, { method: request.method, headers, signal: options.signal, redirect: 'error' });
      // A stale proxy can return a well-formed 416 for a shorter version.
      // Let the mounted storage determine EOF using the original range and validator.
      if (upstream.status !== 200 && upstream.status !== 206) {
        await upstream.body?.cancel();
        throw httpError(502, 'The stream proxy could not read the upstream media.');
      }
      // A proxy can be deployed independently of this server. Validate its response
      // before committing the client to a particular representation or file offset.
      const contentLength = !window && upstream.status === 206
        ? mediaRangeLength(options.rangeHeader, headers.get('If-Range'), upstream.headers, { requireTotal: true }) : undefined;
      if ((upstream.headers.get('content-encoding') ?? 'identity').toLowerCase() !== 'identity'
        || upstream.headers.get('x-stream-strip-mode') !== 'server-proxy'
        || upstream.headers.get('x-stream-window-layout') !== (window?.layout ?? null)
        || !window && (upstream.headers.has('x-stream-window-range') || upstream.headers.has('x-stream-keep-tracks')
          || upstream.headers.has('x-stream-source-etag') || upstream.headers.has('x-stream-source-last-modified')
          || upstream.status === 206 && contentLength === undefined
          || upstream.status === 200 && (options.rangeHeader || upstream.headers.has('content-range')))) {
        await upstream.body?.cancel();
        throw httpError(502, 'The stream proxy did not return the requested media range.');
      }
      if (window && (upstream.status !== 200 || upstream.headers.has('content-range') || upstream.headers.has('etag')
        || upstream.headers.has('accept-ranges') || upstream.headers.has('last-modified')
        || !matchesSource(options.ifRange, upstream.headers.get('x-stream-source-etag'), upstream.headers.get('x-stream-source-last-modified'))
        || !matchesWindow(upstream.headers.get('x-stream-window-range'), window)
        || upstream.headers.get('x-stream-keep-tracks') !== window.tracks.join(',')
        || upstream.headers.get('x-stream-raw-bytes') !== String(window.end - window.start + 1))) {
        await upstream.body?.cancel();
        throw httpError(502, 'The stream proxy did not return the selected Cluster window and tracks.');
      }
      const forwarded = { ...Object.fromEntries([...upstream.headers].filter(([key]) =>
        ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified',
          ...deliveryResponseHeaders.map(name => name.toLowerCase())].includes(key) && key !== 'x-stream-strip-mode')),
      ...(contentLength !== undefined && { 'content-length': String(contentLength) }), ...modeHeaders('proxy-via-server') };
      const stream = upstream.body && Readable.fromWeb(upstream.body as unknown as NodeReadableStream, { signal: options.signal });
      return { statusCode: upstream.status, headers: forwarded, contentLength, stream: stream || [], close() { stream?.destroy(); } };
    }, { contentType });
    try { await tunneled.send(request, response); }
    catch (error) {
      if (request.aborted || response.headersSent || response.destroyed) throw error;
      await original.send(request, response);
    }
  });
}

export async function negotiateStreamDelivery(storage: DeliveryStorage, path: string, contentType: string | null,
  selection: StreamDeliverySelection, original: DeliveryResult, proxy: ProxyCredentials | undefined,
  { signal, extraHeaders, requestHeaders }: { signal?: AbortSignal; extraHeaders?: Readonly<Record<string, string>> | null;
    requestHeaders?: StorageResponseOptions['requestHeaders'] } = {},
): Promise<DeliveryResult> {
  const { window } = selection;
  if (window && contentType !== 'video/x-matroska' && contentType !== 'audio/x-matroska') {
    throw httpError(400, 'Cluster windows are available for Matroska media.');
  }
  const server = serverResult(storage, path, window, contentType, original, requestHeaders);
  if (selection.route === 'server') return server;
  let delivery: Awaited<ReturnType<VirtualFileSystem['resolveStreamDelivery']>> | undefined;
  try { delivery = await storage.resolveStreamDelivery?.(path, { signal }); }
  catch { signal?.throwIfAborted(); return server; }
  if (!delivery?.source) return server;
  const { source } = delivery;
  let address: URL;
  try { address = new URL(source.url); }
  catch { return server; }
  if (!validStreamUrl(address) || source.expiresAt !== undefined && source.expiresAt <= Date.now()) return server;
  const headers = { ...source.headers, ...extraHeaders };
  let { mode } = delivery;
  if (mode === 'redirect-302') {
    if (!window && selection.route !== 'proxy' && source.redirectAllowed && !Object.keys(headers).length) return redirect(address.href, mode);
    mode = 'redirect-proxy';
  }
  if (!proxy || mode === 'server') return server;
  const target = await delegatedUrl(proxy, { ...source, headers }, mode, window);
  if (!target) return server;
  return mode === 'redirect-proxy' ? redirect(target, mode) : proxyResult(target, contentType, server, window);
}
