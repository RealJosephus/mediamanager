import type { PluginActivationContext } from '@mediamanager/plugin-sdk/plugin-context';
import { dateTicks, MIN_DATE } from '@mediamanager/plugin-sdk/library/records';
import { ItemUpdateType } from '@mediamanager/plugin-sdk/metadata/save-manager';
import { imagePathApi } from '@mediamanager/plugin-sdk/metadata/image-assets';
import { internalImagePath, nativeContainsSubPath, primaryCoverImage, type CoverImage, type CoverImageContext,
  type CoverItem, type PluginAlbumArtworkCapability } from '@mediamanager/plugin-sdk/metadata/artwork';

function protectedImage(item: CoverItem, current: CoverImage | undefined, root: string | null | undefined) {
  return current && (/^http/iu.test(current.Path) || !root || !nativeContainsSubPath(current.Path, internalImagePath(item, root)));
}

export function createPhotoAlbumImagePlugin(artwork: PluginAlbumArtworkCapability) {
  const provider = {
    id: 'photo-album-images', name: 'Dynamic Image Provider', kind: 'custom', itemTypes: ['PhotoAlbum'], forced: true, order: 0,
    async hasChanged(item: CoverItem, context: CoverImageContext = {}) {
      if (item.Type !== 'PhotoAlbum') return false;
      const current = primaryCoverImage(context.images ?? []);
      if (!current) return Boolean(await artwork.select(item, context));
      if (protectedImage(item, current, context.metadataPath ?? artwork.metadataPath)) return false;
      return dateTicks(current.DateModified) !== dateTicks(await artwork.modified(current.Path, context) ?? MIN_DATE);
    },
    async fetch(item: CoverItem, context: CoverImageContext = {}) {
      if (item.Type !== 'PhotoAlbum') return ItemUpdateType.None;
      const root = context.metadataPath ?? artwork.metadataPath;
      if (protectedImage(item, primaryCoverImage(context.images ?? []), root)) return ItemUpdateType.None;
      const selected = await artwork.select(item, context);
      const source = selected?.path;
      if (!selected || !source || /^http/iu.test(source)) return ItemUpdateType.None;
      const extension = imagePathApi(source).extname(source);
      if (!extension || extension === '.') return ItemUpdateType.None;
      await selected.copyToPrimary();
      return ItemUpdateType.None | ItemUpdateType.ImageUpdate;
    },
  };
  return { id: 'album-images', name: 'Photo album images', providers: [provider] };
}

export function activate(context: PluginActivationContext) {
  context.onReady(async ({ metadataEnabled, albumArtwork }) => {
    if (metadataEnabled && albumArtwork) await context.register('metadata', createPhotoAlbumImagePlugin(albumArtwork));
  });
}
