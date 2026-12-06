import { HttpResult } from './binding.js';
import { maximumClientLogBytes, writeClientLog } from '../system/client-log.js';
import type { Localization } from '../core/i18n.js';
import type { ConfigurationValues } from '../core/configuration-contract.js';
import type { RouteRegistrar } from './route-contracts.js';

interface ClientLogServices {
  configuration: Readonly<ConfigurationValues>;
  applicationPaths?: { logDirectoryPath?: string };
}

export function registerClientLogRoutes(add: RouteRegistrar, services: ClientLogServices, localization: Pick<Localization, 'context'>) {
  add('POST', '/ClientLog/Document', async context => {
    if (!services.configuration.AllowClientLogUpload) return new HttpResult(403);
    const declared = context.request.headers['content-length'];
    if (declared !== undefined && BigInt(declared) > BigInt(maximumClientLogBytes)) {
      const limit = new Intl.NumberFormat(localization.context.culture).format(maximumClientLogBytes);
      return new HttpResult(413, `Payload must be less than ${limit} bytes`);
    }
    const stopBody = () => context.request.destroy();
    context.signal?.addEventListener('abort', stopBody, { once: true });
    try {
      if (context.signal?.aborted) stopBody();
      const FileName = await writeClientLog({ directory: services.applicationPaths?.logDirectoryPath,
        clientName: context.auth.Client ?? 'unknown-client',
        clientVersion: context.auth.IsApiKey ? 'apikey' : context.auth.Version ?? 'unknown-version', source: context.request });
      return { FileName };
    } finally { context.signal?.removeEventListener('abort', stopBody); }
  });
}
