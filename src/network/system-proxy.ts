import { isIP } from 'node:net';
import koffi from 'koffi';
import { gnomeProxyProperties, macProxyProperties, type DesktopProperties } from './desktop-proxy.js';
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

function desktopEndpoint(host: DesktopProperties[string], port: DesktopProperties[string]) {
  if (typeof host !== 'string' || !host.trim()) return;
  return endpoint(host.trim(), typeof port === 'number' ? String(port) : undefined);
}

export function macProxySettings(fields: DesktopProperties): SystemProxy {
  const bypass = Array.isArray(fields.ExceptionsList) ? [...fields.ExceptionsList] : [];
  if (fields.ExcludeSimpleHostnames === 1) bypass.push('<local>');
  const read = (key: string) => fields[key + 'Enable'] === 1
    ? desktopEndpoint(fields[key + 'Proxy'], fields[key + 'Port']) : undefined;
  return { http: read('HTTP'), https: read('HTTPS'), bypass };
}

export function gnomeProxySettings(fields: DesktopProperties): SystemProxy | undefined {
  if (fields.mode !== 'manual') return;
  const read = (key: string) => desktopEndpoint(fields[key + '.host'], fields[key + '.port']);
  let http = read('http');
  if (http && fields['http.use-authentication'] === true) {
    const user = fields['http.authentication-user'], password = fields['http.authentication-password'];
    if (typeof user === 'string' && user && typeof password === 'string') {
      const url = new URL(http);
      url.username = encodeURIComponent(user);
      url.password = encodeURIComponent(password);
      http = url.href;
    }
  }
  const bypass = fields['ignore-hosts'];
  return { http, https: fields['use-same-proxy'] === true ? http : read('https'),
    bypass: Array.isArray(bypass) ? [...bypass] : [] };
}

async function readDesktop(env: ProxyEnvironment): Promise<SystemProxy | undefined> {
  try {
    if (process.platform === 'win32') return windowsProxy();
    if (process.platform === 'darwin') return macProxySettings(macProxyProperties());
    if (process.platform === 'linux' && env.DBUS_SESSION_BUS_ADDRESS && /gnome|ubuntu|unity|cinnamon/i.test(env.XDG_CURRENT_DESKTOP ?? '')) {
      return gnomeProxySettings(gnomeProxyProperties());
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
