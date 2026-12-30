import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { inspectInstanceConfiguration } from '../configuration.js';
import { readAuthorization } from '../core/authorization.js';
import { networkConfigurationBaseUrl } from '../core/network-configuration.js';
import { NetworkService } from '../network/network-service.js';
import { NetworkHost } from '../network/host.js';
import { applyCors } from './cors.js';
import type { offlineHandoff } from '../migration/offline-handoff.js';

// No PostgreSQL pool, runtime, plugins or scheduled tasks. Only the exact
// administrator session that ordered the switch can read its short-lived
// receipt. Do not mount the normal HTTP router on this listener.
export async function serveHandoff(instance: string, saved: NonNullable<Awaited<ReturnType<typeof offlineHandoff>>>) {
  const settings = await inspectInstanceConfiguration(instance);
  if (!settings.networkConfiguration) throw new Error('Missing handoff listener configuration.');
  const configuration = networkConfigurationBaseUrl(settings.networkConfiguration);
  const getNetworkConfiguration = () => configuration;
  const network = new NetworkService({ getNetworkConfiguration });
  const networkHost = new NetworkHost({ network, getNetworkConfiguration, getSystemConfiguration: () => ({}) });
  async function close() {
    try { await networkHost.close(); } finally { network.close(); }
  }
  async function handle(request: IncomingMessage, response: ServerResponse) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Connection', 'close');
    const reject = (status: number) => { response.writeHead(status); response.end(); };
    if (request.url !== configuration.BaseUrl + '/System/Migrations') return reject(503);
    const info = network.getRequestInfo(request);
    if (!network.shouldAllowServerAccess(info.remoteEndPoint) || configuration.RequireHttps && networkHost.listenWithHttps &&
      info.scheme !== 'https' && !network.isInLocalNetwork(info.remoteEndPoint)) return reject(403);
    if (applyCors(request, response, { CorsHosts: settings.configuration.CorsHosts })) return;
    if (request.method !== 'POST') return reject(503);
    const { Token } = readAuthorization(request, { enableLegacyAuthorization: true });
    if (Date.now() >= saved.expires || !Token ||
      !timingSafeEqual(createHash('sha256').update(Token).digest(), Buffer.from(saved.session, 'hex'))) return reject(403);
    let raw = '';
    request.setEncoding('utf8');
    for await (const chunk of request) {
      raw += chunk;
      if (raw.length > 1024) return reject(413);
    }
    const input = JSON.parse(raw);
    const status = input.action === 'status' && input.direction === saved.status.direction;
    if (!status && !(input.action === 'acknowledge' && input.id === saved.status.id)) return reject(403);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(status ? saved.status : { state: 'idle' }));
  }
  try {
    await network.initialize();
    await networkHost.initialize();
    await networkHost.start({ handler(request, response) {
      void handle(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(400);
        response.end();
      });
    } });
    networkHost.completeStartup();
    return { networkHost, close };
  } catch (error) { await close(); throw error; }
}
