import { execFile } from 'node:child_process';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import koffi from 'koffi';
import type { ProxyEnvironment } from './outbound-settings.js';

interface SystemProxy {
  http?: string;
  https?: string;
  bypass: string[];
}

function endpoint(address?: string, port?: string) {
  if (!address) return;
  const name = isIP(address) === 6 ? '[' + address + ']' : address;
  const suffix = port && port !== '0' ? ':' + port : '';
  return (/^[a-z][a-z0-9+.-]*:\/\//i.test(name) ? name : 'http://' + name) + suffix;
}

/** Internet Options can specify one gateway for all destinations or
 * distinct gateways for HTTP and HTTPS. HTTPS here is the target scheme. */
export function windowsProxySettings(proxy: string, exceptions: string): SystemProxy {
  const values = proxy.split(/[;\s]+/).filter(Boolean);
  const routes = new Map<string, string>();
  let common: string | undefined;
  for (const pair of values) {
    const split = pair.indexOf('=');
    if (split < 0) common ??= pair;
    else routes.set(pair.slice(0, split).toLowerCase(), pair.slice(split + 1));
  }
  return { http: endpoint(routes.get('http') ?? common), https: endpoint(routes.get('https') ?? common),
    bypass: exceptions.split(/[;\s]+/).filter(Boolean) };
}

function windowsProxy() {
  const config = koffi.struct({ autoDetect: 'int32_t', autoConfigUrl: 'void *', proxy: 'void *', bypass: 'void *' });
  const read = koffi.load('winhttp.dll').func('__stdcall', 'WinHttpGetIEProxyConfigForCurrentUser', 'int32_t',
    [koffi.out(koffi.pointer(config))]);
  const free = koffi.load('kernel32.dll').func('void * __stdcall GlobalFree(void *ptr)');
  const result: { proxy?: unknown; bypass?: unknown; autoConfigUrl?: unknown } = {};
  if (!read(result)) return;
  try {
    return windowsProxySettings(result.proxy ? koffi.decode.string16(result.proxy) : '',
      result.bypass ? koffi.decode.string16(result.bypass) : '');
  } finally {
    for (const ptr of [result.proxy, result.bypass, result.autoConfigUrl]) if (ptr) free(ptr);
  }
}

export function macProxySettings(output: string): SystemProxy {
  const entries = new Map<string, string>(), bypass: string[] = [];
  let exceptions = false;
  for (const line of output.split(/\r?\n/)) {
    if (line.trim() === '}') exceptions = false;
    const match = /^\s*(\w+)\s+:\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    if (match[1] === 'ExceptionsList') exceptions = true;
    else if (exceptions && /^\d+$/.test(match[1])) bypass.push(match[2]);
    else entries.set(match[1], match[2]);
  }
  if (entries.get('ExcludeSimpleHostnames') === '1') bypass.push('<local>');
  const read = (key: string) => entries.get(key + 'Enable') === '1'
    ? endpoint(entries.get(key + 'Proxy'), entries.get(key + 'Port')) : undefined;
  return { http: read('HTTP'), https: read('HTTPS'), bypass };
}

// GSettings prints GVariant strings with either quote style. Keep escaped
// delimiters and non-ASCII credentials intact without evaluating shell syntax.
function gvariantString(text: string | undefined) {
  if (!text || text.length < 2 || !/^['"]/.test(text) || text[0] !== text.at(-1)) return;
  const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', a: '\x07', v: '\v' };
  return text.slice(1, -1).replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/gu,
    (_, code: string) => code.length > 1 ? String.fromCodePoint(parseInt(code.slice(1), 16)) : escapes[code] ?? code);
}

export function gnomeProxySettings(output: string): SystemProxy | undefined {
  const entries = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^org\.gnome\.system\.proxy(\.https?)? ([a-z-]+) (.*)$/.exec(line);
    if (match) entries.set((match[1]?.slice(1) ?? '') + ':' + match[2], match[3]);
  }
  if (gvariantString(entries.get(':mode')) !== 'manual') return;
  const read = (key: string) => endpoint(gvariantString(entries.get(key + ':host')), entries.get(key + ':port'));
  let http = read('http');
  if (http && entries.get('http:use-authentication') === 'true') {
    const user = gvariantString(entries.get('http:authentication-user'));
    const password = gvariantString(entries.get('http:authentication-password'));
    if (user && password !== undefined) {
      const url = new URL(http);
      url.username = encodeURIComponent(user);
      url.password = encodeURIComponent(password);
      http = url.href;
    }
  }
  return { http, https: entries.get(':use-same-proxy') === 'true' ? http : read('https'),
    bypass: [...(entries.get(':ignore-hosts') ?? '').matchAll(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/gu)]
      .map(match => gvariantString(match[0]) ?? '').filter(Boolean) };
}

const execute = promisify(execFile);
async function readDesktop(env: ProxyEnvironment): Promise<SystemProxy | undefined> {
  const options = { timeout: 2500, maxBuffer: 128 * 1024, windowsHide: true, encoding: 'utf8' as const };
  try {
    if (process.platform === 'win32') return windowsProxy();
    if (process.platform === 'darwin') {
      return macProxySettings((await execute('/usr/sbin/scutil', ['--proxy'], options)).stdout);
    }
    if (process.platform === 'linux' && env.DBUS_SESSION_BUS_ADDRESS && /gnome|ubuntu|unity|cinnamon/i.test(env.XDG_CURRENT_DESKTOP ?? '')) {
      return gnomeProxySettings((await execute('/usr/bin/gsettings', ['list-recursively', 'org.gnome.system.proxy'], options)).stdout);
    }
  } catch {
    // Background services can run without a desktop session or user profile.
  }
}

/** Snapshot a user's static proxy settings at startup or when switching
 * back to system mode. A service's explicit environment takes precedence.
 * Never issue WPAD requests or execute a remotely supplied PAC script. */
export async function systemProxyEnvironment(env: ProxyEnvironment, discover = readDesktop): Promise<ProxyEnvironment> {
  if ([env.http_proxy, env.HTTP_PROXY, env.https_proxy, env.HTTPS_PROXY, env.all_proxy, env.ALL_PROXY]
    .some(value => value !== undefined)) return env;
  const desktop = await discover(env);
  if (!desktop?.http && !desktop?.https) return env;
  return { http_proxy: desktop.http ?? '', https_proxy: desktop.https ?? '',
    no_proxy: [...desktop.bypass, env.no_proxy ?? env.NO_PROXY ?? ''].join(',') };
}

/** Handle desktop exception lists without changing the manual rule syntax. */
export function systemBypassRule(value: string): ((host: string, port: number) => boolean) | undefined {
  if (value.toLowerCase() === '<local>') return host => !host.includes('.') && !isIP(host);
  if (!value.includes('*') || value === '*' || value.startsWith('*.') && !value.slice(2).includes('*')) return;
  const match = /^([a-z0-9_.*-]{1,253})(?::(\d{1,5}))?$/i.exec(value);
  if (!match) return;
  const pattern = match[1].toLowerCase(), port = Number(match[2]);
  return (host, target) => {
    if (match[2] && target !== port) return false;
    let i = 0, j = 0, star = -1, retry = 0;
    while (i < host.length) {
      if (pattern[j] === '*') { star = j++; retry = i; }
      else if (pattern[j] === host[i]) { i++; j++; }
      else if (star >= 0) { j = star + 1; i = ++retry; }
      else return false;
    }
    while (pattern[j] === '*') j++;
    return j === pattern.length;
  };
}
