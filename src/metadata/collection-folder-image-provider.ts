import { randomUUID } from 'node:crypto';
import { dateTicks } from '../library/records.js';
import { nativeContainsSubPath } from '../library/native-path.js';
import { withCollectionFolderImageCandidates, type CollectionFolderImageLibrary } from '../library/collection-folder-image-query.js';
import { composeUserViewCollage } from '../images/user-view-collage.js';
import { internalImagePath } from './image-paths.js';
import { MetadataImageAssets, imagePathApi } from './image-assets.js';
import { ItemUpdateType } from './save-manager.js';
import { coverSaveScope, primaryCoverImage, type ComposeCover, type CoverImage, type CoverImageContext, type CoverImageSelection,
  type CoverItem, type CoverLibraryOptions } from './cover-images.js';
import type { MetadataImages } from './images.js';

const week = 7n * 24n * 60n * 60n * 10000000n;
interface CollectionCoverOptions {
  library: CollectionFolderImageLibrary & { options: CoverLibraryOptions; clock(): Date; onError(error: unknown): unknown };
  images: Pick<MetadataImages, 'saveImage'>;
  compose?: ComposeCover;
}

export function createCollectionFolderImagePlugin({ library, images: metadataImages, compose = composeUserViewCollage }: CollectionCoverOptions) {
  if (!library || !metadataImages) throw new TypeError('Collection images require the library and image saving.');
  const activeMetadataPath = (context: CoverImageContext) => context.metadataPath ?? library.options.metadataPath ?? (library.options.programDataPath
    && imagePathApi(library.options.programDataPath).join(library.options.programDataPath, 'metadata'));
  const fileSystem = library.options.fileSystem;
  const assets = (metadataPath: string | null | undefined) => new MetadataImageAssets({ fileSystem, vfs: fileSystem?.vfs, identityMap: fileSystem?.identityMap, metadataPath });
  const tempPath = library.options.programDataPath
    && imagePathApi(library.options.programDataPath).join(library.options.programDataPath, 'cache', 'temp');
  const protectedImage = (item: CoverItem, image: CoverImage | undefined, metadataPath: string | null | undefined) => image && (/^http/iu.test(image.Path)
    || !metadataPath || !nativeContainsSubPath(image.Path, internalImagePath(item, metadataPath)));
  const provider = { id: 'collection-folder-images', name: 'Dynamic Image Provider', kind: 'custom',
    itemTypes: ['CollectionFolder'], forced: true, order: 0,
    async hasChanged(item: CoverItem, context: CoverImageContext = {}) {
      if (item.Type !== 'CollectionFolder') return false;
      const metadataPath = activeMetadataPath(context), { images = [] } = context;
      const image = primaryCoverImage(images);
      if (!image) return withCollectionFolderImageCandidates(library, item, (selected: CoverImageSelection) => selected.hasItems());
      if (protectedImage(item, image, metadataPath)) return false;
      return dateTicks(library.clock().toISOString()) - dateTicks(image.DateModified) > week;
    },
    async fetch(item: CoverItem, context: CoverImageContext = {}) {
      if (item.Type !== 'CollectionFolder') return ItemUpdateType.None;
      const metadataPath = activeMetadataPath(context), { images = [], imageAssets = assets(metadataPath), signal } = context;
      if (protectedImage(item, primaryCoverImage(images), metadataPath)) return ItemUpdateType.None;
      const temporaryAssets = new MetadataImageAssets({ fileSystem, metadataPath, stateRoots: tempPath ? [tempPath] : [] });
      // The native synchronous query and collage precede cancellation-aware SaveImage.
      const output: Uint8Array | null | undefined = await withCollectionFolderImageCandidates(library, item, async (selected: CoverImageSelection) => {
        if (!metadataPath || !tempPath) throw Object.assign(new Error('Collection image storage requires mapped metadata and temporary paths.'),
          { code: 'metadata-context-required', status: 503 });
        await temporaryAssets.createDirectory(tempPath);
        const paths = selected.paths(), first = await paths.next();
        if (first.done) return null;
        const firstPath = first.value;
        async function* sources() { try { yield firstPath; yield* paths; } finally { await paths.return(); } }
        return compose(sources(), item.Name, { assets: imageAssets });
      });
      if (!output) return ItemUpdateType.None;
      if (!tempPath) throw Object.assign(new Error('Collection image storage requires mapped metadata and temporary paths.'),
        { code: 'metadata-context-required', status: 503 });
      const temporary = imagePathApi(tempPath).join(tempPath, randomUUID().replaceAll('-', '') + '.png');
      await temporaryAssets.write(temporary, output);
      const capturePathScope = coverSaveScope(context, imageAssets, () => activeMetadataPath(context));
      try {
        await metadataImages.saveImage({ item, metadataPath, imageAssets, capturePathScope,
          globalOptions: library.options.configuration, saveLocalMetadataEnabled: false }, images,
        { Type: 'Primary', bytes: await temporaryAssets.read(temporary), mimeType: 'image/png' }, { signal, index: 0 });
      } finally {
        try { await temporaryAssets.delete(temporary); } catch (error) { library.onError(error); }
      }
      return ItemUpdateType.ImageUpdate;
    }
  };
  return { id: 'builtin-collection-folder-images', name: 'Collection Folder Images', providers: [provider] };
}
