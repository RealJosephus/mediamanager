import { trimCharacters } from '../metadata/whitespace.js';

type AuthorizationHeaders = ConstructorParameters<typeof Headers>[0] | Iterable<readonly [string, string]> |
  Readonly<Record<string, string | readonly string[] | undefined>>;
const RequestHeaders = Headers as new (init?: AuthorizationHeaders) => Headers;
interface AuthorizationRequest {
  headers?: AuthorizationHeaders;
  query?: URLSearchParams;
  url?: string | null;
}

export interface AuthorizationInfo {
  Client: string | null;
  Device: string | null;
  DeviceId: string | null;
  Version: string | null;
  Token: string | null;
  IsAuthenticated: boolean;
}

type AuthorizationParts = Record<string, string | null | undefined>;

/** URL-only players may pass through gateways that accept just one spelling. */
export function mediaTokenParameter(embyClient = false) {
  return embyClient ? 'api_key' : 'ApiKey';
}

const legacyQueryFields: ReadonlyArray<readonly [keyof Omit<AuthorizationInfo, 'IsAuthenticated'>, string]> = [
  ['Client', 'X-Emby-Client'], ['Device', 'X-Emby-Device-Name'], ['DeviceId', 'X-Emby-Device-Id'],
  ['Version', 'X-Emby-Client-Version'], ['Token', 'X-Emby-Token']
];

function urlDecode(value: string) {
  // URLSearchParams follows form-url-encoded '+' and invalid UTF-8 replacement rules.
  return new URLSearchParams(`value=${value.replaceAll('&', '%26').replaceAll('#', '%23')}`).get('value');
}

export function parseAuthorizationParts(value: string): AuthorizationParts {
  const result: AuthorizationParts = Object.create(null);
  let escaped = false;
  let start = 0;
  let key = '';
  let i;
  for (i = 0; i < value.length; i++) {
    const token = value[i];
    if (token === '"' || token === ',') {
      escaped = (!escaped) === (token === '"');
      if (token === ',' && !escaped) {
        if (start < i) { result[key] = urlDecode(trimCharacters(value.slice(start, i), '"')); key = ''; }
        start = i + 1;
      }
    } else if (!escaped && token === '=') { key = value.slice(start, i).trim(); start = i + 1; }
  }
  if (start < i) result[key] = urlDecode(trimCharacters(value.slice(start, i), '"'));
  return result;
}

function requestSearchParams(url: AuthorizationRequest['url']) {
  if (typeof url !== 'string') return new URLSearchParams();
  if (url.startsWith('/')) {
    const hash = url.indexOf('#');
    const clean = hash < 0 ? url : url.slice(0, hash);
    const query = clean.indexOf('?');
    return new URLSearchParams(query < 0 ? '' : clean.slice(query + 1));
  }
  try { return new URL(url, 'http://localhost').searchParams; }
  catch { return new URLSearchParams(); }
}

export function readAuthorization(request: AuthorizationRequest, { enableLegacyAuthorization = false } = {}): AuthorizationInfo {
  const headers = new RequestHeaders(request.headers);
  const query = request.query instanceof URLSearchParams ? request.query : requestSearchParams(request.url);
  const queryValue = (name: string) => [...query].filter(([key]) => key.toLowerCase() === name.toLowerCase())
    .map(([, value]) => value).join(',');
  let raw = headers.get('Authorization');
  if (enableLegacyAuthorization && !raw) raw = headers.get('X-Emby-Authorization');
  let parts: AuthorizationParts = Object.create(null);
  const space = raw?.indexOf(' ') ?? -1;
  if (raw !== null && space !== -1) {
    const scheme = raw.slice(0, space).toLowerCase();
    if (scheme === 'mediabrowser' || (enableLegacyAuthorization && scheme === 'emby')) parts = parseAuthorizationParts(raw.slice(space + 1));
  }
  const info: AuthorizationInfo = { Client: parts.Client ?? null, Device: parts.Device ?? null,
    DeviceId: parts.DeviceId ?? null, Version: parts.Version ?? null, Token: parts.Token ?? null, IsAuthenticated: false };
  if (enableLegacyAuthorization) {
    for (const [field, key] of legacyQueryFields) {
      if (!info[field]) info[field] = queryValue(key);
    }
    if (!info.Token) info.Token = headers.get('X-Emby-Token') ?? '';
    if (!info.Token) info.Token = headers.get('X-MediaBrowser-Token') ?? '';
  }
  if (!info.Token) info.Token = queryValue('ApiKey');
  if (enableLegacyAuthorization && !info.Token) info.Token = queryValue('api_key');
  return info;
}
