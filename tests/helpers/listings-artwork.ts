import { LiveTvSourcesService } from '../../src/library/live-tv-sources-service.js';
import type { LiveTvListingsConfiguration } from '../../src/core/live-tv-configuration-store.js';
import type { PluginHost } from '../../src/plugins/host.js';
import { testDouble } from './test-double.ts';

export function artworkSources(plugins: Pick<PluginHost, 'entries'>, listings: LiveTvListingsConfiguration[]) {
  type Services = Required<NonNullable<ConstructorParameters<typeof LiveTvSourcesService>[0]>>;
  const liveTv = testDouble<Services['liveTv']>({
    admitRead: () => ({ getConfiguration: async () => ({ ListingProviders: listings }), release() {} }),
    admitMutation() { throw new Error('Artwork cannot mutate the live configuration.'); },
  });
  return new LiveTvSourcesService({ liveTv, plugins, refreshGuide() { throw new Error('Unexpected refresh.'); } });
}
