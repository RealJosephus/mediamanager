import type { IncomingMessage, ServerResponse } from 'node:http';
import { lowerInvariant } from '../core/identity.js';

// Match the complete browser origin, including its scheme and port.
function normalizeOrigin(origin: string) {
  const authority = /^https?:\/\/([^/?#]*)/iu.exec(origin)?.[1];
  if (authority && /[^\x00-\x7f]/u.test(authority.split('@').at(-1) ?? '')) {
    try { return new URL(origin).origin; } catch { /* Invalid origins remain exact values. */ }
  }
  return lowerInvariant(origin);
}

type CorsRequest = Pick<IncomingMessage, 'headers' | 'method'>;
type CorsResponse = Pick<ServerResponse, 'appendHeader' | 'setHeader' | 'removeHeader' | 'end' | 'statusCode'>;

export function allowsAnyOrigin({ CorsHosts: hosts }: { CorsHosts?: unknown }) {
  return hosts === undefined || Array.isArray(hosts) && (hosts.length === 0 || hosts.length === 1 && hosts[0] === '*');
}

export function applyCors(request: CorsRequest, response: CorsResponse, configuration: { CorsHosts?: unknown }) {
  const origin = request.headers.origin;
  const hosts = configuration.CorsHosts;
  const configured = Array.isArray(hosts);
  const anyOrigin = allowsAnyOrigin(configuration);
  if (!anyOrigin) response.appendHeader('Vary', 'Origin');
  if (origin === undefined) return false;
  const preflight = request.method === 'OPTIONS' && Object.hasOwn(request.headers, 'access-control-request-method');
  if (origin && (anyOrigin || configured && hosts.some((host: unknown) => typeof host === 'string' && normalizeOrigin(host) === origin))) {
    response.setHeader('Access-Control-Allow-Origin', anyOrigin ? '*' : origin);
    if (!anyOrigin) response.setHeader('Access-Control-Allow-Credentials', 'true');
    if (preflight) {
      const method = request.headers['access-control-request-method'];
      if (method) response.setHeader('Access-Control-Allow-Methods', method);
      const headers = request.headers['access-control-request-headers']?.split(',').map(value => value.trim()).filter(Boolean);
      if (headers?.length) response.setHeader('Access-Control-Allow-Headers', headers.join(','));
    }
  }
  // The CORS middleware terminates every preflight, including denied origins;
  // absence of allow headers tells the browser to reject the actual request.
  if (preflight) {
    response.removeHeader('Content-Language');
    response.statusCode = 204;
    response.end();
  }
  return preflight;
}
