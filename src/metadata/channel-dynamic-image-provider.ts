import type { ImagePathItem } from './image-paths.js';
import type { ChannelProvider } from '../plugins/live-tv-contract.js';

type ChannelImageType = string | number;
interface ChannelImageItem extends ImagePathItem { ImageInfos: readonly { Type: ChannelImageType }[] }
interface ChannelImageOptions extends Record<string, unknown> {
  type?: ChannelImageType;
  images?: readonly { Type: ChannelImageType }[];
  signal?: AbortSignal;
}
type ChannelImageProvider = Pick<ChannelProvider, 'getSupportedChannelImages' | 'getChannelImage'>;
interface ChannelImages {
  getMetadataProvider(item: ChannelImageItem): ChannelImageProvider | PromiseLike<ChannelImageProvider>;
}

/** ChannelImageProvider delegates to the installed IChannel equivalent. The
 * refresh host owns these callbacks and the plugin host owns provider work. */
export function createChannelDynamicImagePlugin({ channels }: { channels: ChannelImages }) {
  if (typeof channels?.getMetadataProvider !== 'function') throw new TypeError('Channel images require the installed channel inventory.');
  const supported = async (item: ChannelImageItem, options: ChannelImageOptions) => (await channels.getMetadataProvider(item)).getSupportedChannelImages(options);
  return { id: 'builtin-channel-images', name: 'Channel Images', providers: [{
    id: 'channel-images', name: 'Channel Image Provider', kind: 'image', imageSource: 'dynamic', itemTypes: ['Channel'],
    async hasChanged(item: ChannelImageItem, options: ChannelImageOptions = {}) {
      const types = await supported(item, options), images = options.images ?? item.ImageInfos;
      return types.some(type => !images.some(image => image.Type === type));
    },
    imageTypesFor: supported,
    async getImage(item: ChannelImageItem, { type, ...options }: ChannelImageOptions = {}) {
      return (await channels.getMetadataProvider(item)).getChannelImage(type, options);
    },
  }] };
}
