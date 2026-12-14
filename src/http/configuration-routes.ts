import { httpError, noContent } from './binding.js';
import { embyConfiguration, saveEmbyConfiguration } from './emby-configuration.js';
import { bindLiveTvConfiguration } from './live-tv-configuration-binding.js';
import { bindServerConfiguration, defaultMetadataOptions, serverConfigurationDto } from './server-configuration-binding.js';
import { namedConfigurationBody, namedConfigurationDto } from './named-configuration-binding.js';
import { namedConfigurationRoots, type NamedConfigurationStore } from '../core/named-configuration-store.js';
import type { ConfigurationValues } from '../core/configuration-contract.js';
import type { LiveTvConfigurationAccess } from '../core/live-tv-configuration-store.js';
import type { ServerConfigurationStore } from '../core/server-configuration-store.js';
import type { RouteBindingContext, RouteRegistrar } from './route-contracts.js';

interface ConfigurationRouteServices {
  configuration: Readonly<ConfigurationValues>;
  configurationStore?: Pick<ServerConfigurationStore, 'replaceConfiguration'>;
  liveTv?: LiveTvConfigurationAccess;
  namedConfiguration?: Pick<NamedConfigurationStore, 'getConfiguration' | 'saveConfiguration'>;
}

function configurationRequest(body: unknown, source: string, { embyClient }: RouteBindingContext) {
  return embyClient ? { emby: true as const, value: body }
    : { emby: false as const, value: bindServerConfiguration(body, source) };
}

export function registerConfigurationRoutes(add: RouteRegistrar, services: ConfigurationRouteServices) {
  const { configurationStore, liveTv, namedConfiguration } = services;
  // The controller's default authorization also applies to elevated actions.
  const elevated = ['Default', 'RequiresElevation'];
  // ConfigurationController.GetConfiguration uses ordinary authentication.
  // Runtime-only network/path helpers do not belong to ServerConfiguration.
  let pending = Promise.resolve();
  function serialize(operation: () => Promise<void>) {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  }
  add('GET', '/System/Configuration', context => context.embyClient && (context.auth.IsAdministrator || context.auth.IsApiKey)
    ? embyConfiguration(services) : serverConfigurationDto(services.configuration));
  add('POST', '/System/Configuration', async context => {
    const request = context.body;
    if (request.emby) await serialize(() => saveEmbyConfiguration(services, request.value, false));
    else {
      if (!configurationStore) throw httpError(503, 'Server configuration persistence is unavailable.');
      await serialize(() => configurationStore.replaceConfiguration(request.value));
    }
    return noContent();
  }, { policy: elevated, body: true, bodyParameter: 'configuration',
    bodyType: 'MediaBrowser.Model.Configuration.ServerConfigurationDto',
    bindBody: configurationRequest });
  add('POST', '/System/Configuration/Partial', async context => {
    await serialize(() => saveEmbyConfiguration(services, context.body, true));
    return noContent();
  }, { policy: elevated, body: true });
  add('GET', '/System/Configuration/MetadataOptions/Default', defaultMetadataOptions, { policy: elevated });
  if (liveTv) {
    add('GET', '/System/Configuration/LiveTv', () => liveTv.getConfiguration());
    add('POST', '/System/Configuration/LiveTv', async context => {
      await liveTv.saveConfiguration(context.body);
      return noContent();
    }, { policy: elevated, body: true, bodyParameter: 'configuration',
      bodyType: 'MediaBrowser.Model.LiveTv.LiveTvOptionsDto', bindBody: bindLiveTvConfiguration });
  }
  if (namedConfiguration) {
    for (const key of namedConfigurationRoots) {
      const route = '/System/Configuration/' + key;
      add('GET', route, async () => {
        const configuration = await namedConfiguration.getConfiguration(key);
        if (configuration == null) throw new TypeError('Expected a named configuration object.');
        return namedConfigurationDto(key, configuration);
      });
      add('POST', route, async ({ body }) => {
        if (key === 'network') await serialize(() => namedConfiguration.saveConfiguration(key, body));
        else await namedConfiguration.saveConfiguration(key, body);
        return noContent();
      }, { policy: elevated, ...namedConfigurationBody(key) });
    }
  }
}
