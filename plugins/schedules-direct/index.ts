import { createSchedulesDirectProvider } from './provider.js';
import type { SchedulesDirectOptions } from './provider.js';
import type { ListingsActivationContext } from '@mediamanager/plugin-sdk/live-tv/listings-provider-types';

type Provider = ReturnType<typeof createSchedulesDirectProvider>;

export async function activate(context: ListingsActivationContext<SchedulesDirectOptions, Provider>) {
  let provider: Provider | undefined;
  context.onReady?.(async capabilities => {
    if (provider) return;
    provider = createSchedulesDirectProvider({
      ...context.options, get cachePath() { return context.paths.cachePath ?? context.cachePath; },
      fileSystem: capabilities.fileSystem, imagePolicy: capabilities.liveTvCountries as SchedulesDirectOptions['imagePolicy'],
      userAgent: 'MediaManager/' + (capabilities.serverVersion ?? ''),
    });
    await context.register('listings', provider);
  });
}
