import type { PluginActivationContext } from '@mediamanager/plugin-sdk/plugin-context';
import { dateTicks, MIN_DATE } from '@mediamanager/plugin-sdk/library/records';
import { ItemUpdateType } from '@mediamanager/plugin-sdk/metadata/save-manager';
import { collectionType, primaryCoverImage, nativeContainsSubPath, internalImagePath,
  type ArtworkFolder, type CoverImage, type CoverImageContext, type PluginFolderArtworkCapability } from '@mediamanager/plugin-sdk/metadata/artwork';

const week = 7n * 24n * 60n * 60n * 10000000n;
const supportedViews = new Set(['movies', 'tvshows', 'playlists']);

function protectedImage(item: ArtworkFolder, image: CoverImage | undefined, root: string | null | undefined) {
  return image && (/^http/iu.test(image.Path) || !root || !nativeContainsSubPath(image.Path, internalImagePath(item, root)));
}

export function folderProvider(artwork: PluginFolderArtworkCapability, type: 'UserView' | 'CollectionFolder') {
  const view = type === 'UserView';
  const supports = (item: ArtworkFolder) => item.Type === type && (!view || supportedViews.has(collectionType(item)));
  const destination = (context: CoverImageContext) => view
    ? context.metadataPath || artwork.metadataPath : context.metadataPath ?? artwork.metadataPath;
  return {
    id: view ? 'user-view-dynamic-images' : 'collection-folder-images', name: 'Dynamic Image Provider',
    kind: 'custom', itemTypes: [type], forced: true, order: 0, supports,
    async hasChanged(item: ArtworkFolder, context: CoverImageContext = {}) {
      if (!supports(item)) return false;
      const root = destination(context);
      if (view && !root) return false;
      const current = primaryCoverImage(context.images ?? []);
      if (!current) return artwork.hasCandidates(item);
      if (!root || protectedImage(item, current, root)) return false;
      if (!view) return dateTicks(artwork.utcNow()) - dateTicks(current.DateModified) > week;
      const modified = await artwork.modified(current.Path, context, root);
      return dateTicks(current.DateModified) !== dateTicks(modified ?? MIN_DATE);
    },
    async fetch(item: ArtworkFolder, context: CoverImageContext = {}) {
      if (!supports(item)) return ItemUpdateType.None;
      const root = destination(context);
      if (view && !root || protectedImage(item, primaryCoverImage(context.images ?? []), root)) return ItemUpdateType.None;
      // Preserve the native order. A query failure or an empty result comes
      // before cancellation of the caller's image write.
      const output = await artwork.collage(item, context, root);
      if (!output) return ItemUpdateType.None;
      if (!root) throw Object.assign(new Error('Folder images require mapped metadata storage.'), { code: 'metadata-context-required', status: 503 });
      await artwork.save(item, context, root, output);
      return ItemUpdateType.ImageUpdate;
    },
  };
}

export function activate(context: PluginActivationContext) {
  context.onReady(async ({ folderArtwork, metadataEnabled }) => {
    if (!folderArtwork) return;
    const providers = [folderProvider(folderArtwork, 'UserView')];
    if (metadataEnabled) providers.push(folderProvider(folderArtwork, 'CollectionFolder'));
    await context.register('metadata', { id: context.id, name: 'Folder images', providers });
  });
}
