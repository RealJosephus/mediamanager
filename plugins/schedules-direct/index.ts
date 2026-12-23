import { createSchedulesDirectProvider } from './provider.js';
import { LiveTvCountriesClient } from './countries.js';
import { controller, setup } from './setup.js';
import type { SchedulesDirectOptions } from './provider.js';
import type { ListingsActivationContext } from '@mediamanager/plugin-sdk/live-tv/listings-provider-types';

type Provider = ReturnType<typeof createSchedulesDirectProvider>;

export async function activate(context: ListingsActivationContext<SchedulesDirectOptions, Provider>) {
  let provider: Provider | undefined;
  context.onReady?.(async capabilities => {
    if (provider) return;
    const userAgent = 'MediaManager/' + (capabilities.serverVersion ?? '');
    const countries = new LiveTvCountriesClient({
      get cachePath() {
        const directory = context.paths.cachePath ?? context.cachePath;
        if (!directory) throw new TypeError('Country discovery requires a cache path.');
        return directory;
      },
      userAgent, fileSystem: capabilities.fileSystem, fetch: context.options.fetch, now: context.options.now,
      onError: error => context.logger.error(error),
    });
    context.own?.(() => countries.close());
    await countries.initialize();
    provider = createSchedulesDirectProvider({
      ...context.options, get cachePath() { return countries.cachePath; },
      fileSystem: capabilities.fileSystem, imagePolicy: countries, userAgent,
    });
    await context.register('configurationPage', setup);
    await context.register('configurationPage', controller);
    await context.register('listings', provider);
  });
}
