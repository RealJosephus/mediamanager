import { BinaryResult } from './binary-result.js';
import { serverLanding } from './server-landing.js';
import type { RouteHandler, RouteRegistrar } from './route-contracts.js';

const productName = 'MediaManager';
const strings = Buffer.from(JSON.stringify({ AppName: productName }));
const manifest = Buffer.from(JSON.stringify({ name: productName, short_name: productName,
  lang: 'en-US', display: 'minimal-ui', start_url: 'index.html' }));

export function registerClientDiscoveryRoutes(add: RouteRegistrar,
  { webClientUrl, publicSystemInfo, language, isReady }: {
    webClientUrl?: string | null; publicSystemInfo: RouteHandler; language(): string; isReady(): boolean;
  }) {
  let invitation: URL | undefined;
  const index: RouteHandler = context => serverLanding(language(), isReady(), context.embyPath, !!webClientUrl, invitation);
  let webEntry: RouteHandler = context => {
    const { headers } = context.request;
    const mode = headers['sec-fetch-mode'], dest = headers['sec-fetch-dest'];
    const accept = headers.accept?.split(',')[0]?.split(';')[0]?.trim().toLowerCase();
    // Keep anonymous product discovery on the JSON path for API clients,
    // compatibility prefixes and programmatic fetches from hosted clients.
    if (!context.embyPath && !context.embyClient && accept === 'text/html'
      && (!mode || mode === 'navigate') && (!dest || dest === 'document')) return index(context);
    return publicSystemInfo(context);
  };
  if (webClientUrl != null && webClientUrl !== '') {
    let client: URL;
    try { client = new URL(webClientUrl); }
    catch { throw new TypeError('MEDIAMANAGER_WEB_CLIENT_URL must be an absolute HTTP or HTTPS client URL.'); }
    if (!['http:', 'https:'].includes(client.protocol) || client.username || client.password) {
      throw new TypeError('MEDIAMANAGER_WEB_CLIENT_URL must be an HTTP or HTTPS client URL without credentials.');
    }
    if (client.hash === '#add-source') {
      if (client.search) throw new TypeError('The add-source Web client entry must not contain a query.');
      invitation = client;
    } else webEntry = () => new BinaryResult((_request, response) => {
      response.writeHead(302, { Location: client.href, 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' });
      response.end();
    });
  }
  for (const method of ['GET', 'HEAD']) {
    add(method, '/web', webEntry, { public: true });
    // Hosted clients inspect these product resources during server discovery.
    add(method, '/web/manifest.json', () => BinaryResult.bytes(manifest, 'application/manifest+json; charset=utf-8'), { public: true });
    add(method, '/web/index.html', index, { public: true });
    add(method, '/web/strings/en-US.json', () => BinaryResult.bytes(strings, 'application/json; charset=utf-8'), { public: true });
  }
}
