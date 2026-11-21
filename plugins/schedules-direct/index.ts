import { createSchedulesDirectProvider } from './provider.js';
import type { SchedulesDirectOptions } from './provider.js';
import type { ListingsActivationContext } from '../../src/plugins/listings-provider-types.js';

type Provider = ReturnType<typeof createSchedulesDirectProvider>;
interface SchedulesDirectServices {
  fileSystem: SchedulesDirectOptions['fileSystem'];
  liveTvCountries: SchedulesDirectOptions['imagePolicy'];
  serverVersion: string;
}

export async function activate(context: ListingsActivationContext<SchedulesDirectOptions, Provider>) {
  let provider: Provider | undefined;
  return { async connect(services: SchedulesDirectServices) {
    if (provider) return;
    provider = createSchedulesDirectProvider({
      ...context.options, get cachePath() { return context.paths.cachePath ?? context.cachePath; },
      fileSystem: services.fileSystem, imagePolicy: services.liveTvCountries,
      userAgent: 'MediaManager/' + services.serverVersion,
    });
    await context.register('listings', provider);
  } };
}
