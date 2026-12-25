import type { PluginActivationContext } from '@mediamanager/plugin-sdk/plugin-context';
import { createPhotoMetadataPlugin } from './photo-provider.js';

export function activate(context: PluginActivationContext) {
  context.onReady(async ({ metadataEnabled, imageSize }) => {
    if (!metadataEnabled || !imageSize) return;
    await context.register('metadata', createPhotoMetadataPlugin({
      imageProcessor: { getImageSize: imageSize }, logger: context.logger,
    }));
  });
}
