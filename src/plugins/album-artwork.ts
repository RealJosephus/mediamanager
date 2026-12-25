import { randomUUID } from 'node:crypto';
import { queryPhotoAlbumCover } from '../library/photo-album-cover.js';
import { sameNativePath } from '../library/native-path.js';
import { MetadataImageAssets, imagePathApi, type MetadataImageAssetOptions } from '../metadata/image-assets.js';
import { getMimeType } from '../http/mime-types.js';
import { failureProperty } from '../core/operation-failure.js';
import { coverSaveScope, type CoverImageContext, type CoverItem } from '../metadata/cover-images.js';
import type { ImageSaveContext, ImageWriteAssets, MetadataImages } from '../metadata/images.js';
import type { MetadataLogger } from '../metadata/contracts.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { StorageTimestamp } from '../storage/contracts.js';

type PhotoCoverDatabase = Pick<PostgresDatabase, 'client' | 'schemaName' | 'dialect'>;
export interface PhotoAlbumImageOptions extends MetadataImageAssetOptions {
  store: Pick<PostgresStore<PhotoCoverDatabase>, 'run'>;
  images: Pick<MetadataImages, 'saveRemote'>;
  metadataIdentityMap?: MetadataImageAssetOptions['identityMap'];
  configuration?: ImageSaveContext['globalOptions'];
  tempPath?: string | null;
  expandPath?(path: string | null | undefined): string | null | undefined;
  logger?: MetadataLogger;
}

export interface PluginAlbumImage {
  readonly path: string | null | undefined;
  copyToPrimary(signal?: AbortSignal): Promise<void>;
}
export interface PluginAlbumArtworkCapability {
  readonly metadataPath?: string | null;
  modified(path: string, context: CoverImageContext, signal?: AbortSignal): Promise<StorageTimestamp | null | undefined>;
  select(item: CoverItem, context: CoverImageContext, signal?: AbortSignal): Promise<PluginAlbumImage | null>;
}

export function albumArtwork(options: PhotoAlbumImageOptions): PluginAlbumArtworkCapability {
  const { store, fileSystem, vfs, identityMap, metadataIdentityMap = identityMap,
    images: metadataImages, configuration = {}, expandPath = value => value, logger = { error() {} } } = options;
  if (!store || !metadataImages) {
    throw new TypeError('Photo album images require authoritative storage and image saving.');
  }
  const metadataAssets = (metadataPath: string | null | undefined) => new MetadataImageAssets({ fileSystem, vfs, identityMap: metadataIdentityMap, metadataPath });

  async function copy(item: CoverItem, selected: NonNullable<Awaited<ReturnType<typeof queryPhotoAlbumCover>>>,
    source: string, context: CoverImageContext, metadataPath: string | null | undefined, lifetime?: AbortSignal) {
    const tempPath = options.tempPath;
    const { images = [], imageAssets = metadataAssets(metadataPath) } = context;
    const extension = imagePathApi(source).extname(source);
    const signal = lifetime && context.signal ? AbortSignal.any([lifetime, context.signal]) : lifetime ?? context.signal;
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
    lifetime?.throwIfAborted();
    const bytes = await assets.read(source);
    lifetime?.throwIfAborted();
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
  }

  return Object.freeze<PluginAlbumArtworkCapability>({
    get metadataPath() { return options.metadataPath; },
    async modified(path, context, signal) {
      signal?.throwIfAborted();
      try { return (await (context.imageAssets ?? metadataAssets(context.metadataPath ?? options.metadataPath)).stat(path)).modified; }
      catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; }
    },
    async select(item, context, signal) {
      signal?.throwIfAborted();
      if (item.Type !== 'PhotoAlbum') throw new TypeError('Expected a photo album.');
      const id = item.Id, metadataPath = context.metadataPath ?? options.metadataPath;
      const selected = await store.run(database => queryPhotoAlbumCover(database, id), { readOnly: true });
      if (!selected) return null;
      const source = expandPath(selected.ImagePath);
      // The copy operation is bound to the exact database selection. Neither
      // the source identity nor its mapped access path can be replaced.
      return Object.freeze<PluginAlbumImage>({
        path: source,
        async copyToPrimary(lifetime) {
          signal?.throwIfAborted();
          lifetime?.throwIfAborted();
          if (item.Id !== id || item.Type !== 'PhotoAlbum' || !source || /^http/iu.test(source)
            || !/^[.][^./\\]+$/u.test(imagePathApi(source).extname(source))) {
            throw new TypeError('A local album image with a file extension is required.');
          }
          await copy(item, selected, source, context, metadataPath,
            lifetime && signal ? AbortSignal.any([lifetime, signal]) : lifetime ?? signal);
        },
      });
    },
  });
}
