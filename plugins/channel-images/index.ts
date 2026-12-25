import type { PluginActivationContext, PluginChannelImagesCapability, PluginChannelReference } from '@mediamanager/plugin-sdk/plugin-context';

type ChannelImageType = string | number;
interface ChannelImageItem extends PluginChannelReference { ImageInfos: readonly { Type: ChannelImageType }[] }
interface ChannelImageOptions extends Record<string, unknown> {
  type?: ChannelImageType;
  images?: readonly { Type: ChannelImageType }[];
  signal?: AbortSignal;
}
/** ChannelImageProvider delegates to the installed IChannel equivalent. The
 * refresh host owns these callbacks and the plugin host owns provider work. */
export function createChannelDynamicImagePlugin(images: PluginChannelImagesCapability) {
  const supported = (item: ChannelImageItem, options: ChannelImageOptions = {}) => images.types(item, options.signal);
  return { id: 'channel-images', name: 'Channel Images', providers: [{
    id: 'channel-images', name: 'Channel Image Provider', kind: 'image', imageSource: 'dynamic', itemTypes: ['Channel'],
    async hasChanged(item: ChannelImageItem, options: ChannelImageOptions = {}) {
      const types = await supported(item, options), current = options.images ?? item.ImageInfos;
      return types.some(type => !current.some(image => image.Type === type));
    },
    imageTypesFor: supported,
    async getImage(item: ChannelImageItem, { type, signal }: ChannelImageOptions = {}) {
      return images.read(item, type, signal);
    },
  }] };
}

export function activate(context: PluginActivationContext) {
  context.onReady(async ({ metadataEnabled, channelImages }) => {
    if (metadataEnabled && channelImages) await context.register('metadata', createChannelDynamicImagePlugin(channelImages));
  });
}
