import { BinaryResult } from './binary-result.js';
import type { RouteHandler, RouteRegistrar } from './route-contracts.js';

const productName = 'MediaManager';
const index = Buffer.from('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>MediaManager</title></head><body><main>MediaManager</main></body></html>');
const strings = Buffer.from(JSON.stringify({ AppName: productName }));
const manifest = Buffer.from(JSON.stringify({ name: productName, short_name: productName,
  lang: 'en-US', display: 'minimal-ui', start_url: 'index.html' }));

export function registerClientDiscoveryRoutes(add: RouteRegistrar,
  { webClientUrl, publicSystemInfo }: { webClientUrl?: string | null; publicSystemInfo: RouteHandler }) {
  let webEntry: RouteHandler = publicSystemInfo;
  if (webClientUrl != null && webClientUrl !== '') {
    let client: URL;
    try { client = new URL(webClientUrl); }
    catch { throw new TypeError('MEDIAMANAGER_WEB_CLIENT_URL must be an absolute HTTP or HTTPS client URL.'); }
    if (!['http:', 'https:'].includes(client.protocol) || client.username || client.password) {
      throw new TypeError('MEDIAMANAGER_WEB_CLIENT_URL must be an HTTP or HTTPS client URL without credentials.');
    }
    webEntry = () => new BinaryResult((_request, response) => {
      response.writeHead(302, { Location: client.href, 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' });
      response.end();
    });
  }
  for (const method of ['GET', 'HEAD']) {
    add(method, '/web', webEntry, { public: true });
    // Hosted clients inspect these product resources during server discovery.
    add(method, '/web/manifest.json', () => BinaryResult.bytes(manifest, 'application/manifest+json; charset=utf-8'), { public: true });
    add(method, '/web/index.html', () => BinaryResult.bytes(index, 'text/html; charset=utf-8'), { public: true });
    add(method, '/web/strings/en-US.json', () => BinaryResult.bytes(strings, 'application/json; charset=utf-8'), { public: true });
  }
}
