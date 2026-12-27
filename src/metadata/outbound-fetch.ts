import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import { Agent } from 'undici';
import { currentOutboundTransport } from '../network/outbound-transport.js';
export { outboundHttpOptions } from '../network/outbound-transport.js';

export interface OutboundUrlOptions {
  allowPrivateAddresses?: boolean;
  allowedPrivateHosts?: readonly string[];
  allowedPrivateOrigins?: readonly string[];
  allowedOrigins?: readonly string[] | null;
  lookup?(hostname: string): unknown;
  signal?: AbortSignal | null;
}

// Fetch consumes the dispatch interface shared by Node's bundled Undici and
// the pinned runtime Agent. Their full dispatcher declarations differ.
type OutboundRequestInit = Omit<RequestInit, 'dispatcher'> & {
  dispatcher?: RequestInit['dispatcher' & keyof RequestInit] | Agent;
};
type OutboundFetch = {
  fetch(url: string, options?: OutboundRequestInit): Promise<Response>;
}['fetch'];

export interface OutboundFetchOptions extends OutboundUrlOptions {
  fetch?: OutboundFetch;
  headers?: RequestInit['headers'];
  crossOriginHeaders?: RequestInit['headers'];
  method?: string;
  maxRedirects?: number;
  redirectUrl?(target: URL): string | URL | null | undefined;
}

export interface ApprovedOutboundDestination {
  url: URL;
  approvedLookup: LookupFunction | null;
}

const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const sensitiveRedirectHeaders = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'x-emby-token',
  'x-mediabrowser-token',
  'token',
]);

function stripSensitiveHeaders(headers: RequestInit['headers']): RequestInit['headers'] {
  if (!headers) return headers;
  const filtered = new Headers(headers);
  for (const name of sensitiveRedirectHeaders) filtered.delete(name);
  return filtered;
}

function isBlockedIpv4Parts(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function parseIpv6Groups(address: string): number[] | null {
  const clean = address.split('%')[0].toLowerCase();
  const halves = clean.split('::');
  if (halves.length > 2) return null;
  const parseSide = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.includes('.')) {
        if (i !== tokens.length - 1 || isIP(token) !== 4) return null;
        const octets = token.split('.').map(Number);
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/u.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (!left || !right) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

export function isBlockedIpAddress(address: unknown): boolean {
  if (typeof address !== 'string' || !address) return true;
  const stripped = address.replace(/^\[|\]$/gu, '').split('%')[0];
  const version = isIP(stripped);
  if (version === 4) {
    const octets = stripped.split('.').map(Number);
    return octets.length !== 4 || isBlockedIpv4Parts(octets[0], octets[1], octets[2], octets[3]);
  }
  if (version === 6) {
    const g = parseIpv6Groups(stripped);
    if (!g) return true;
    const allZeroPrefix5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    if (allZeroPrefix5 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true; // :: and ::1
    if (allZeroPrefix5 && (g[5] === 0xffff || g[5] === 0)) {
      return isBlockedIpv4Parts(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
    }
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return isBlockedIpv4Parts(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 || g[2] === 1)) return true; // NAT64
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard
    if (g[0] === 0x2002 || g[0] === 0x2001 && g[1] === 0) return true; // IPv6 transition ranges
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
    if ((g[0] & 0xfe00) === 0xfc00) return true; // ULA
    if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true; // link-local / site-local
    if ((g[0] & 0xff00) === 0xff00) return true; // multicast
    return false;
  }
  return true;
}

function blockedError(message: string, status = 400) {
  return Object.assign(new Error(message), { code: 'http-error', status });
}

const canonicalHost = (hostname: string) => hostname.replace(/^\[|\]$|\.+$/gu, '').toLowerCase();

function isBlockedHostname(hostname: string): boolean {
  const normalized = canonicalHost(hostname);
  if (!normalized) return true;
  return normalized === 'localhost'
    || normalized.endsWith('.localhost')
    || normalized.endsWith('.local')
    || normalized.endsWith('.internal');
}

function validateOutboundUrlSync(url: string | URL,
  { allowPrivateAddresses = false, allowedPrivateHosts = [], allowedPrivateOrigins = [], allowedOrigins = null, signal }: OutboundUrlOptions = {}) {
  signal?.throwIfAborted();
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw blockedError('The outbound URL is invalid.', 400); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw blockedError(`Unsupported outbound URL scheme '${parsed.protocol}'.`, 400);
  }
  if (parsed.username || parsed.password) {
    throw blockedError('Outbound URLs must not contain embedded credentials.', 400);
  }
  if (allowedOrigins !== null) {
    if (!Array.isArray(allowedOrigins) || !allowedOrigins.length || !allowedOrigins.includes(parsed.origin)) {
      throw blockedError('Outbound URL origin is not in the configured allowlist.', 400);
    }
  }
  const rawHost = parsed.hostname.replace(/^\[|\]$/gu, '');
  let needsDns = false;
  if (!allowPrivateAddresses && !allowedPrivateOrigins.includes(parsed.origin)
    && !allowedPrivateHosts.some(host => canonicalHost(host) === canonicalHost(rawHost))) {
    if (isBlockedHostname(rawHost)) {
      throw blockedError('Outbound requests to local or internal hostnames are not allowed.', 400);
    }
    if (isIP(rawHost)) {
      if (isBlockedIpAddress(rawHost)) {
        throw blockedError('Outbound requests to private, loopback, or link-local addresses are not allowed.', 400);
      }
    } else {
      needsDns = true;
    }
  }
  signal?.throwIfAborted();
  return { parsed, rawHost, needsDns };
}

async function assertSafeOutboundHostDns(rawHost: string, { lookup, signal }: Pick<OutboundUrlOptions, 'lookup' | 'signal'> = {}) {
  const resolver = lookup ?? (host => dnsLookup(host, { all: true, verbatim: true }));
  let records: unknown;
  try {
    records = signal
      ? await new Promise<unknown>((resolve, reject) => {
          if (signal.aborted) { reject(signal.reason); return; }
          const onAbort = () => reject(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
          Promise.resolve().then(() => { signal.throwIfAborted(); return resolver(rawHost); }).then(
            value => { signal.removeEventListener('abort', onAbort); resolve(value); },
            error => { signal.removeEventListener('abort', onAbort); reject(error); },
          );
        })
      : await resolver(rawHost);
  } catch (cause) {
    if (signal?.aborted) throw signal.reason;
    throw Object.assign(blockedError('Failed to resolve outbound host address.', 502), { cause });
  }
  signal?.throwIfAborted();
  const entries: readonly unknown[] = Array.isArray(records) ? records : [records];
  const addresses = entries.map(entry => {
    if (typeof entry === 'string') return entry;
    if (entry == null) return undefined;
    const record: Readonly<Record<string, unknown>> = Object(entry);
    return record.address;
  }).filter(Boolean);
  if (!addresses.length || !addresses.every((address): address is string => !isBlockedIpAddress(address))) {
    throw blockedError('Outbound host resolved to a disallowed or empty address.', 400);
  }
  return addresses.map(address => ({ address, family: isIP(address) }));
}

/** Resolve a permitted destination once and retain those addresses for the transport. */
export async function approveOutboundDestination(url: string | URL, options: OutboundUrlOptions = {}): Promise<ApprovedOutboundDestination> {
  const { parsed, rawHost, needsDns } = validateOutboundUrlSync(url, options);
  const addresses = needsDns ? await assertSafeOutboundHostDns(rawHost, options) : null;
  options.signal?.throwIfAborted();
  const approvedLookup: LookupFunction | null = addresses && ((host, lookupOptions, callback) => {
    const candidates = canonicalHost(host) === canonicalHost(rawHost)
      ? addresses.filter(record => !lookupOptions.family || record.family === lookupOptions.family) : [];
    if (!candidates.length) return callback(blockedError('No approved address for the requested host.'), '');
    if (lookupOptions.all) return callback(null, candidates);
    callback(null, candidates[0].address, candidates[0].family);
  });
  return { url: parsed, approvedLookup };
}

export async function assertSafeOutboundUrl(url: string | URL, options?: OutboundUrlOptions): Promise<URL> {
  return (await approveOutboundDestination(url, options)).url;
}

export async function fetchApprovedDestination(destination: ApprovedOutboundDestination, fetchImpl: OutboundFetch,
  options?: RequestInit): Promise<Response> {
  // Keep the original URL and TLS server name while using only the already
  // approved addresses for every connection on this hop.
  const lookup = destination.approvedLookup;
  const dispatcher = lookup && (currentOutboundTransport()?.pinned(lookup, options?.signal) ?? new Agent({ connect: { lookup } }));
  try {
    return await fetchImpl(destination.url.toString(), { ...options, redirect: 'manual', ...(dispatcher && { dispatcher }) });
  } finally {
    if (dispatcher) void dispatcher.close().catch(() => {});
  }
}

export async function safeOutboundFetch(url: string | URL, {
  fetch: fetchImpl = globalThis.fetch,
  signal,
  headers,
  crossOriginHeaders,
  method,
  maxRedirects = 5,
  allowPrivateAddresses = false,
  allowedPrivateHosts = [],
  allowedPrivateOrigins = [],
  allowedOrigins = null,
  redirectUrl,
  lookup,
}: OutboundFetchOptions = {}): Promise<Response> {
  let current = url, initialOrigin: string | null = null, currentHeaders = headers;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    signal?.throwIfAborted();
    const destination = await approveOutboundDestination(current, { allowPrivateAddresses, allowedPrivateHosts, allowedPrivateOrigins, allowedOrigins, lookup, signal });
    const parsed = destination.url;
    if (initialOrigin === null) initialOrigin = parsed.origin;
    else if (parsed.origin !== initialOrigin) currentHeaders = crossOriginHeaders !== undefined ? crossOriginHeaders : stripSensitiveHeaders(currentHeaders);
    const response = await fetchApprovedDestination(destination, fetchImpl, { signal, headers: currentHeaders, ...(method && { method }) });
    if (redirectStatuses.has(response.status)) {
      const location = response.headers?.get?.('location');
      await response.body?.cancel?.().catch(() => {});
      if (!location) throw blockedError('Outbound redirect response had no Location header.', 502);
      if (hop >= maxRedirects) throw blockedError('Outbound request exceeded the maximum redirect count.', 502);
      try {
        const target = new URL(location, parsed);
        current = new URL(redirectUrl?.(target) ?? target, parsed);
      }
      catch { throw blockedError('Outbound redirect Location header is invalid.', 502); }
      if (parsed.protocol === 'https:' && current.protocol !== 'https:') throw blockedError('Outbound redirect cannot downgrade HTTPS.', 502);
      continue;
    }
    return response;
  }
  throw blockedError('Outbound request exceeded the maximum redirect count.', 502);
}
