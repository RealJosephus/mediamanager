import { connectionAddress, networkAddress } from '../users/network.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { validateHeaderValue } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { failureProperty } from '../core/operation-failure.js';

interface RequestSocket {
  readonly remoteAddress?: string;
  readonly localAddress?: string;
  readonly destroyed?: boolean;
  readonly readable?: boolean;
  readonly encrypted?: boolean;
}

export interface NetworkRequest {
  readonly url?: string;
  readonly headers: IncomingHttpHeaders;
  readonly socket?: RequestSocket | null;
}

export interface RequestNetworkInfo {
  remoteEndPoint: string | null;
  localAddress: string | null;
  isLocal: boolean;
  scheme: string;
  host: string;
}

export function requestNetworkInfo(request: NetworkRequest): RequestNetworkInfo {
  const socket = request.socket;
  const hasRealSocket = socket != null
    && ('remoteAddress' in socket || 'localAddress' in socket || 'destroyed' in socket || 'readable' in socket);
  const local = socket?.localAddress, remote = socket?.remoteAddress;
  const parsedRemote = remote == null ? null : networkAddress(remote);
  const parsedLocal = local == null ? null : connectionAddress(local);
  return {
    remoteEndPoint: hasRealSocket ? parsedRemote : (parsedRemote ?? '127.0.0.1'),
    localAddress: parsedLocal,
    isLocal: hasRealSocket
      ? (parsedLocal != null && remote != null && parsedLocal === connectionAddress(remote))
      : (local == null && remote == null || parsedLocal != null && remote != null && parsedLocal === connectionAddress(remote)),
    scheme: socket?.encrypted ? 'https' : 'http',
    host: request.headers.host ?? 'localhost',
  };
}

export function requestIsLocal(info: Partial<Pick<RequestNetworkInfo, 'isLocal' | 'localAddress' | 'remoteEndPoint'>>) {
  return info.isLocal ?? (info.localAddress == null && !info.remoteEndPoint || info.localAddress === info.remoteEndPoint);
}

export function requestUrl(request: NetworkRequest) {
  const source = request.url ?? '/';
  const rawHost = request.headers.host ?? 'localhost';
  if (typeof rawHost !== 'string' || !rawHost || /[/\\?#@\s\x00-\x1f]/u.test(rawHost)) {
    throw Object.assign(new TypeError('Invalid request URL or Host header.'), { status: 400, statusCode: 400 });
  }
  const origin = (request.socket?.encrypted ? 'https://' : 'http://') + rawHost;
  try {
    if (!source.startsWith('/')) return new URL(source, origin);
    // Origin-form can begin with several slashes. URL(source, origin) would
    // reinterpret them as an authority and silently remove part of the path.
    const result = new URL(origin), query = source.indexOf('?');
    result.pathname = query < 0 ? source : source.slice(0, query);
    result.search = query < 0 ? '' : source.slice(query);
    return result;
  } catch (error) {
    if (failureProperty(error, 'code') === 'ERR_INVALID_URL') {
      throw Object.assign(new TypeError('Invalid request URL or Host header.', { cause: error }), { status: 400, statusCode: 400 });
    }
    throw error;
  }
}

export function requestPath(request: NetworkRequest) {
  const encoded = requestUrl(request).pathname;
  try { return decodeURIComponent(encoded.replace(/%2f/giu, value => '%25' + value.slice(1))); }
  catch { return encoded; }
}

// This runs before forwarded headers, as BaseUrlRedirectionMiddleware does.
export function baseUrlRedirect(request: NetworkRequest, prefix: string, defaultPath = 'web/') {
  const url = requestUrl(request);
  // The redirect middleware compares the URI form of the path. Routing and
  // Map use its decoded form instead, so Unicode prefixes can still redirect.
  const local = requestPath(request).replace(/%[0-9a-f]{2}|[^!$&'()*+,\-./0-9:;=@A-Z_a-z~]/giu,
    value => /^%[0-9a-f]{2}$/iu.test(value) ? value : encodeURIComponent(value));
  const location = (value: string) => {
    validateHeaderValue('Location', value);
    if (/[^\x09\x20-\x7e]/u.test(value)) throw Object.assign(new TypeError('The redirect Location contains a non-ASCII header character.'), { code: 'invalid-response-header' });
    return value;
  };
  if (local && !ordinalIgnoreCaseEquals(local, prefix) && !ordinalIgnoreCaseEquals(local, prefix + '/')
    && ordinalIgnoreCaseEquals(local.slice(0, prefix.length), prefix)) return null;
  if (ordinalIgnoreCaseEquals(local, '/health') || ordinalIgnoreCaseEquals(local, '/health/')) return location(prefix + '/health');
  const target = new URL(url.origin);
  target.pathname = prefix + '/' + defaultPath;
  const parent = url.pathname.split('/'); parent.pop();
  const destination = target.pathname.split('/');
  let common = 0;
  while (common < parent.length && common < destination.length && parent[common] === destination[common]) common += 1;
  let relative = '../'.repeat(parent.length - common) + destination.slice(common).join('/');
  if (relative.startsWith('/') || relative.split('/')[0].includes(':')) relative = './' + relative;
  return location(decodeURI(relative || './'));
}
