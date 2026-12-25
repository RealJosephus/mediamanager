import type { ChannelService } from '../library/channel-service.js';
import type { PluginChannelImagesCapability } from './plugin-context.js';

/** Resolve the active channel for every callback. Keep the provider, user
 * inventory, and unrelated channel operations outside the metadata package. */
export function channelImages(channels: Pick<ChannelService, 'getMetadataProvider'>): PluginChannelImagesCapability {
  return Object.freeze<PluginChannelImagesCapability>({
    async types({ Id, Name, ChannelId }, signal) {
      signal?.throwIfAborted();
      const provider = await channels.getMetadataProvider({ Id, Name, ChannelId });
      signal?.throwIfAborted();
      return provider.getSupportedChannelImages({ signal });
    },
    async read({ Id, Name, ChannelId }, type, signal) {
      signal?.throwIfAborted();
      const provider = await channels.getMetadataProvider({ Id, Name, ChannelId });
      signal?.throwIfAborted();
      return provider.getChannelImage(type, { signal });
    },
  });
}
