import { HttpResult, httpError } from './binding.js';
import type { MatroskaProxyInfo } from '../playback/stream-proxy.js';
import type { RouteAuthentication, RouteRegistrar } from './route-contracts.js';

export interface MatroskaProxySource {
  current(): MatroskaProxyInfo;
  subscribe(listener: () => void): () => void;
}

export function canReceiveMatroskaProxy(auth: RouteAuthentication) {
  return auth.IsAuthenticated && !auth.IsApiKey && !!auth.User && !auth.User.Policy.IsDisabled &&
    auth.User.Policy.EnableMediaPlayback === true;
}

export function matroskaProxyMessage(info: MatroskaProxyInfo) {
  switch (info.mode) {
    case 'external': return { Mode: 'External', ProxyUrl: info.url };
    case 'built-in': return { Mode: 'BuiltIn' };
    case 'disabled': return { Mode: 'Disabled' };
  }
}

export function registerMatroskaProxyRoute(add: RouteRegistrar, source?: MatroskaProxySource) {
  if (!source) return;
  // Only an explicit request for this extension opts into discovery. Standard
  // playback responses never advertise proxy configuration.
  add('GET', '/Playback/MatroskaProxy', ({ auth }) => {
    if (!canReceiveMatroskaProxy(auth)) throw httpError(403, 'A playback account is required.');
    return new HttpResult(200, matroskaProxyMessage(source.current()), { headers: { 'Cache-Control': 'private, no-store' } });
  });
}
