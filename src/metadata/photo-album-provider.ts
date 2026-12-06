import { randomUUID } from 'node:crypto';
import { queryPhotoAlbumCover } from '../library/photo-album-cover.js';
import { dateTicks, MIN_DATE } from '../library/records.js';
import { nativeContainsSubPath, sameNativePath } from '../library/native-path.js';
import { MetadataImageAssets, imagePathApi, type MetadataImageAssetOptions } from './image-assets.js';
import { internalImagePath } from './image-paths.js';
import { ItemUpdateType } from './save-manager.js';
import { getMimeType } from '../http/mime-types.js';
import { failureProperty } from '../core/operation-failure.js';
import { coverSaveScope, primaryCoverImage, type CoverImage, type CoverImageContext, type CoverItem } from './cover-images.js';
import type { ImageSaveContext, ImageWriteAssets, MetadataImages } from './images.js';
import type { MetadataLogger } from './contracts.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { StorageTimestamp } from '../storage/contracts.js';

type PhotoCoverDatabase = Pick<PostgresDatabase, 'client' | 'schemaName' | 'dialect'>;
interface PhotoAlbumImageOptions extends MetadataImageAssetOptions {
  store: Pick<PostgresStore<PhotoCoverDatabase>, 'run'>;
  images: Pick<MetadataImages, 'saveRemote'>;
  metadataIdentityMap?: MetadataImageAssetOptions['identityMap'];
  configuration?: ImageSaveContext['globalOptions'];
  tempPath?: string | null;
  expandPath?(path: string | null | undefined): string | null | undefined;
  logger?: MetadataLogger;
}
const remote = (value: string | null | undefined) => /^http/iu.test(String(value));
export function createPhotoAlbumImagePlugin(options: PhotoAlbumImageOptions) {
  const { store, fileSystem, vfs, identityMap, metadataIdentityMap = identityMap,
    images: metadataImages, configuration = {}, expandPath = value => value, logger = { error() {} } } = options;
  if (!store || !metadataImages) {
    throw new TypeError('Photo album images require authoritative storage and image saving.');
  }
  const metadataAssets = (metadataPath: string | null | undefined) => new MetadataImageAssets({ fileSystem, vfs, identityMap: metadataIdentityMap, metadataPath });
  const protectedImage = (item: CoverItem, image: CoverImage | undefined, metadataPath: string | null | undefined) => image && (remote(image.Path)
    || !metadataPath || !nativeContainsSubPath(image.Path, internalImagePath(item, metadataPath)));
  const select = (item: CoverItem) => store.run(database => queryPhotoAlbumCover(database, item.Id), { readOnly: true });
  const provider = { id: 'photo-album-images', name: 'Dynamic Image Provider', kind: 'custom',
    itemTypes: ['PhotoAlbum'], forced: true, order: 0,
    async hasChanged(item: CoverItem, context: CoverImageContext = {}) {
      if (item.Type !== 'PhotoAlbum') return false;
      const metadataPath = context.metadataPath ?? options.metadataPath;
      const { images = [], imageAssets = metadataAssets(metadataPath) } = context;
      const image = primaryCoverImage(images);
      if (!image) return Boolean(await select(item));
      if (protectedImage(item, image, metadataPath)) return false;
      let modified: StorageTimestamp = MIN_DATE;
      try { modified = (await imageAssets.stat(image.Path)).modified ?? MIN_DATE; }
      catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; }
      return dateTicks(image.DateModified) !== dateTicks(modified);
    },
    async fetch(item: CoverItem, context: CoverImageContext = {}) {
      if (item.Type !== 'PhotoAlbum') return ItemUpdateType.None;
      const metadataPath = context.metadataPath ?? options.metadataPath, tempPath = options.tempPath;
      const { images = [], imageAssets = metadataAssets(metadataPath), signal } = context;
      if (protectedImage(item, primaryCoverImage(images), metadataPath)) return ItemUpdateType.None;
      // The synchronous native selection/copy precedes cancellation-aware SaveImage.
      const selected = await select(item);
      if (!selected) return ItemUpdateType.None;
      const source = expandPath(selected.ImagePath);
      if (remote(source) || !source) return ItemUpdateType.None;
      const extension = imagePathApi(source).extname(source);
      if (!extension || extension === '.') return ItemUpdateType.None;
      if (!metadataPath || !tempPath) throw Object.assign(new Error('Photo album image storage requires mapped metadata and temporary paths.'),
        { code: 'metadata-context-required', status: 503 });
      const mediaAssets = new MetadataImageAssets({ fileSystem, vfs, identityMap, metadataPath });
      const temporaryAssets = new MetadataImageAssets({ fileSystem, vfs, identityMap: metadataIdentityMap, metadataPath,
        stateRoots: [tempPath] });
      let assets = imageAssets;
      if (selected.Type === 'Photo' && sameNativePath(source, expandPath(selected.Path))) {
        let accessPath;
        if (identityMap) try {
          const identityPath = expandPath(selected.Path);
          if (identityPath == null) throw new TypeError('The selected photo path is unavailable.');
          accessPath = identityMap.resolve({ itemId: selected.Id, identityPath,
            style: imagePathApi(source).sep === '\\' ? 'windows' : 'posix' });
        } catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; }
        assets = accessPath ? mediaAssets.forItem({ ...selected, Path: source }, accessPath) : mediaAssets;
      }
      const bytes = await assets.read(source);
      const temporary = imagePathApi(tempPath).join(tempPath, randomUUID().replaceAll('-', '') + extension);
      await temporaryAssets.write(temporary, bytes);
      const sourceMimeType = getMimeType(temporary);
      const mimeType = sourceMimeType.toLowerCase() === 'application/octet-stream' ? 'image/png' : sourceMimeType;
      const savingAssets = (assets: MetadataImageAssets): ImageWriteAssets => ({
        async write(identity, value, options) {
          // ImageSaver creates/truncates the file before its cancellation-aware
          // stream copy. Keep that observable prefix on cancellation or failure.
          await assets.write(identity, Buffer.alloc(0));
          options?.signal?.throwIfAborted();
          return assets.write(identity, value, options);
        },
        delete: (identity, options) => assets.delete(identity, options),
        withMetadataPath: metadataPath => savingAssets(assets.withMetadataPath(metadataPath))
      });
      const capturePathScope = coverSaveScope(context, imageAssets, () => context.metadataPath ?? options.metadataPath);
      try {
        const { configuration: currentConfiguration = configuration } = options;
        await metadataImages.saveRemote({ item, imageAssets: savingAssets(imageAssets), metadataPath, capturePathScope, globalOptions: currentConfiguration,
          saveLocalMetadataEnabled: false }, images, { Type: 'Primary', Url: temporary }, {
          signal, index: 0, download: async () => ({ bytes: await temporaryAssets.read(temporary), mimeType })
        });
      } finally {
        // The actual ProviderManager file overload removes its copied source,
        // including ordinary SaveImage failure and cancellation.
        try { await temporaryAssets.delete(temporary); }
        catch (error) { logger.error(error, 'Could not remove the copied photo album image.'); }
      }
      return ItemUpdateType.None | ItemUpdateType.ImageUpdate;
    }
  };
  return { id: 'builtin-photo-album-images', name: 'Photo Album Images', providers: [provider] };
}
