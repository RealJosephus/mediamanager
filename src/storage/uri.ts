import { StorageError } from './errors.js';
import { normalizePath } from './paths.js';
import { ordinalIgnoreCaseKey } from './ordinal-comparer.js';

export type IdentityPathStyle = 'windows' | 'uri' | 'posix';
export interface ParsedSourceUri {
  scheme: string;
  origin: string | null;
  pathname: string;
  canonical: string;
}

const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/u;
const canonicalUriPath = (value: string) => value.replace(/%[0-9a-f]{2}/giu, token => {
  const character = String.fromCharCode(Number.parseInt(token.slice(1), 16));
  return /^[A-Za-z0-9._~-]$/u.test(character) ? character : token.toUpperCase();
});

export function identityPathStyle(value?: string | null): IdentityPathStyle {
  return /^(?:[A-Za-z]:(?:$|\\|\/(?!\/))|\\\\|\/\/[^\\/]+[\\/][^\\/]+)/u.test(value ?? '') ? 'windows'
    : scheme.test(value ?? '') ? 'uri' : 'posix';
}

export function parseSourceUri(value: unknown, { prefix = false }: { prefix?: boolean } = {}): ParsedSourceUri {
  if (typeof value !== 'string' || !scheme.test(value) || /[\\\u0000-\u001f\u007f]/u.test(value)) {
    throw new StorageError('invalid-path', 'The source URI must be absolute.');
  }
  if (prefix && /^[A-Za-z][A-Za-z0-9+.-]*:$/u.test(value)) {
    return { scheme: value.toLowerCase(), origin: null, pathname: '', canonical: value.toLowerCase() };
  }
  let url;
  try { url = new URL(value); }
  catch { throw new StorageError('invalid-path', 'The source URI is invalid.'); }
  if (prefix && (url.search || url.hash || url.username || url.password)) {
    throw new StorageError('invalid-path', 'A source URI prefix cannot contain credentials, a query or a fragment.');
  }
  const origin = url.origin === 'null' ? `${url.protocol}//${url.host.toLowerCase()}` : url.origin;
  const pathname = canonicalUriPath(prefix ? url.pathname.replace(/\/+$/u, '') : url.pathname);
  const rawPath = value.slice(value.indexOf(':') + 1).replace(/^\/\/[^/?#]*/u, '').split(/[?#]/u, 1)[0];
  const disallowed = /(?:%00|%5c)/iu;
  const traversal = /(?:^|\/|%2f)(?:\.|%2e){1,2}(?:\/|%2f|$)/iu;
  if (disallowed.test(pathname) || disallowed.test(rawPath) || traversal.test(pathname) || traversal.test(rawPath)) {
    throw new StorageError('invalid-path', 'The source URI path contains disallowed encoded or traversal segments.');
  }
  return { scheme: url.protocol, origin, pathname, canonical: origin + pathname };
}

export function sourceUriWithin(value: unknown, root: unknown, caseSensitive = true): boolean {
  const uri = parseSourceUri(value), prefix = parseSourceUri(root, { prefix: true });
  if (uri.scheme !== prefix.scheme || prefix.origin !== null && uri.origin !== prefix.origin) return false;
  if (prefix.origin === null) return true;
  const pathname = caseSensitive ? uri.pathname : ordinalIgnoreCaseKey(uri.pathname);
  const rootPath = caseSensitive ? prefix.pathname : ordinalIgnoreCaseKey(prefix.pathname);
  return !rootPath || pathname === rootPath || pathname.startsWith(rootPath + '/');
}

// A URI is one opaque VFS name. Query spelling and the stored identity survive
// access mapping; VFS path normalization never interprets URI path segments.
export function sourceUriPath(value: string): string {
  parseSourceUri(value);
  try { return '/' + encodeURIComponent(value); }
  catch { throw new StorageError('invalid-path', 'The source URI contains invalid text.'); }
}

export function sourceUriFromPath(value: unknown): string {
  const path = normalizePath(value);
  if (path === '/' || path.slice(1).includes('/')) throw new StorageError('invalid-path', 'A source URI requires one storage name.');
  let uri;
  try { uri = decodeURIComponent(path.slice(1)); }
  catch { throw new StorageError('invalid-path', 'The encoded source URI is invalid.'); }
  parseSourceUri(uri);
  return uri;
}
