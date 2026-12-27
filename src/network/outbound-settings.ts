import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { networkSubnet } from '../users/network.js';
import { systemBypassRule } from './system-proxy.js';

type Credentials = { Username: string; Password: string };
export interface OutboundSettings {
  Mode: 'system' | 'direct' | 'manual';
  Url: string;
  Bypass: string[];
  Credentials: Credentials | null;
}

export const initialOutboundSettings = (): OutboundSettings => ({ Mode: 'system', Url: '', Bypass: [], Credentials: null });
export type ProxyEnvironment = Readonly<Record<string, string | undefined>>;
export interface ProxyEndpoint {
  origin: string;
  authorization?: string;
}

function invalid(): never {
  // Never include a URL, a parser exception or input fragments in an API error.
  throw Object.assign(new Error('Invalid outbound proxy configuration.'), { status: 400 });
}

function fields(value: unknown, names: readonly string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const name = names.find(name => name.toLowerCase() === key.toLowerCase());
    if (!name || Object.hasOwn(result, name)) invalid();
    result[name] = item;
  }
  return result;
}

function credentials(value: unknown): Credentials | null {
  if (value === null) return null;
  const { Username, Password } = fields(value, ['Username', 'Password']);
  if (typeof Username !== 'string' || typeof Password !== 'string' || !Username.trim() || Username.includes(':')
    || Username.length > 1024 || Password.length > 4096 || /[\u0000-\u001f\u007f]/u.test(Username + Password)) invalid();
  return { Username, Password };
}

function proxyUrl(raw: string, environment = false) {
  if (raw.length > 8192 || !/^https?:\/\/[^/?#\\\s]+\/?$/iu.test(raw) || /:\/?$/u.test(raw)
    || /[\u0000-\u001f\u007f]/u.test(raw) || !environment && raw.includes('@')) invalid();
  let url: URL;
  try { url = new URL(raw); } catch { invalid(); }
  if (!url.hostname || url.port === '0' || !['http:', 'https:'].includes(url.protocol)) invalid();
  return url;
}

function authorization(value: Credentials | null) {
  return value ? 'Basic ' + Buffer.from(value.Username + ':' + value.Password, 'utf8').toString('base64') : undefined;
}

function environmentEndpoint(raw: string): ProxyEndpoint {
  const url = proxyUrl(raw, true);
  const auth = url.username || url.password ? credentials({
    Username: decodeURIComponent(url.username), Password: decodeURIComponent(url.password)
  }) : null;
  return { origin: url.origin, authorization: authorization(auth) };
}

type Match = (host: string, port: number) => boolean;

function bypassRule(text: string): Match {
  if (!text || text.length > 512 || /[\s\\?#@%\u0000-\u001f\u007f]/u.test(text)) invalid();
  if (text === '*') return () => true;
  if (text.includes('/')) {
    const network = networkSubnet(text);
    if (!network || !isIP(text.split('/')[0])) invalid();
    return host => !!isIP(host) && network.contains(host);
  }
  const parsed = isIP(text) ? [text, text] : /^(\[[^\]]+\]|[^:]+)(?::([0-9]+))?$/u.exec(text);
  if (!parsed) invalid();
  const port = parsed[2] === undefined ? undefined : Number(parsed[2]);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) invalid();
  const host = parsed[1], address = host.replace(/^\[|\]$/gu, '');
  if (isIP(address)) {
    if (host.startsWith('[') && isIP(address) !== 6) invalid();
    const ip = isIP(address) === 6 ? new URL('http://[' + address + ']').hostname.slice(1, -1) : address;
    return (value, target) => (port === undefined || target === port) && value === ip;
  }
  const prefix = host.startsWith('*.') ? '*.' : host.startsWith('.') ? '.' : '';
  const name = domainToASCII(host.slice(prefix.length).replace(/\.$/u, '')).toLowerCase();
  if (!name || name.length > 253 || name.split('.').some(part => !/^[a-z0-9_-]{1,63}$/u.test(part))) invalid();
  return (value, target) => (port === undefined || target === port)
    && (prefix !== '*.' && value === name || prefix !== '' && value.endsWith('.' + name));
}

export function parseOutboundSettings(input: unknown, previous: OutboundSettings): OutboundSettings {
  const body = fields(input, ['Mode', 'Url', 'Bypass', 'Credentials', 'HasCredentials']);
  const Mode = body.Mode;
  if (Mode !== 'system' && Mode !== 'manual' && Mode !== 'direct') invalid();
  const raw = body.Url === undefined ? previous.Url : body.Url;
  if (typeof raw !== 'string') invalid();
  const Url = raw.trim() ? proxyUrl(raw.trim()).origin : '';
  if (!Url && Mode === 'manual') invalid();
  const items = body.Bypass === undefined ? previous.Bypass : body.Bypass;
  if (!Array.isArray(items) || items.length > 256) invalid();
  const Bypass = items.map((item: unknown) => {
    if (typeof item !== 'string') invalid();
    const rule = item.trim();
    bypassRule(rule);
    return rule;
  });
  // Credentials are bound to an origin. Never move a saved password to a new endpoint.
  const Credentials = body.Credentials === undefined ? Url === previous.Url ? previous.Credentials : null : credentials(body.Credentials);
  if (Credentials && !Url) invalid();
  return { Mode, Url, Bypass, Credentials };
}

/** Snapshot both environment and manual settings when opening a connection pool. */
export function outboundSelector(settings: OutboundSettings, env: ProxyEnvironment) {
  const manual = settings.Mode === 'manual';
  const endpoint = { origin: settings.Url, authorization: authorization(settings.Credentials) };
  const all = env.all_proxy ?? env.ALL_PROXY;
  const http = env.http_proxy ?? env.HTTP_PROXY ?? all;
  const https = env.https_proxy ?? env.HTTPS_PROXY ?? all ?? http;
  const exclusions = (env.no_proxy ?? env.NO_PROXY ?? '').split(/[\s,]+/u).filter(Boolean);
  const rules = manual ? settings.Bypass.map(bypassRule) : exclusions.flatMap(value => {
    try { return [systemBypassRule(value) ?? bypassRule(value)]; } catch { return []; }
  });
  return (protocol: string, hostname: string, port: number): ProxyEndpoint | undefined => {
    const host = hostname.toLowerCase().replace(/^\[|\]$|\.$/gu, '');
    if (settings.Mode === 'direct' || rules.some(matches => matches(host, port))) return;
    if (manual) return endpoint;
    const raw = protocol === 'https:' ? https : http;
    if (!raw?.trim()) return;
    try { return environmentEndpoint(raw.trim()); }
    catch { throw new Error('Invalid outbound proxy environment.'); }
  };
}
