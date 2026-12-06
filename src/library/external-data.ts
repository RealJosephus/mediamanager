import { isDeepStrictEqual } from 'node:util';
import { nativeGuid } from '../users/native.js';
import { StorageError } from '../storage/errors.js';
import { probeFileChanged, probeIsVideo } from '../storage/probe-lifecycle.js';
import { MetadataImageAssets, imagePathApi } from '../metadata/image-assets.js';
import { internalImagePath } from '../metadata/image-paths.js';
import { nativeContainingFolderPath, nativeFileName, nativeFileNameWithoutExtension } from './native-path.js';
import { ownsTrickplayStem } from './item-source-deletion.js';
import { VIDEO_TYPES, nonemptyId, sameId } from './records.js';
import { isNativeItemEntity } from './native-item-entity.js';
import { assertMetadataBaseline } from '../metadata/metadata-baseline.js';
import type { MetadataBaseline } from '../metadata/metadata-baseline.js';
import type { MetadataImageAssetOptions } from '../metadata/image-assets.js';
import type { StorageTimestamp } from '../storage/contracts.js';
import type { DomainStore } from '../database/domain-store.js';
import type { PostgresDatabase } from '../database/postgres.js';

type ExternalDataRoots = { dataPath?: string | null; metadataPath?: string | null; trickplayPath?: string | null };
type ExternalDataItem = Parameters<MetadataImageAssets['forItem']>[0] & Parameters<typeof internalImagePath>[0] & {
  Id: string;
  Type: string;
  Path?: string | null;
  NativeType?: string;
  OwnerId?: string | null;
  ParentId?: string | null;
  DateModified?: string | null;
  ExtraType?: unknown;
  Data?: unknown;
};
type ExternalDataLoaded = ExternalDataRoots & {
  imageAssets?: MetadataImageAssetOptions;
  context?: { accessPath?: string | null };
  getMediaSources?(item: ExternalDataItem): readonly { Id?: unknown }[] | PromiseLike<readonly { Id?: unknown }[]>;
};
type DataInvalidationScope = ExternalDataLoaded & MetadataBaseline & {
  creationIntent?: string | null;
  getNewItemId?(path: string, type: string): string;
};
type ExternalDataOptions = ExternalDataRoots & Omit<MetadataImageAssetOptions, 'metadataPath' | 'stateRoots'> & {
  mediaIdentityMap?: MetadataImageAssetOptions['identityMap'];
  store: Pick<DomainStore<PostgresDatabase>, 'serializeWrites' | 'transaction'>;
  segmentProviders?: readonly { name: string; cleanupExtractedData(id: string, options: { signal?: AbortSignal }): unknown }[];
  logger?: { warn?(error: unknown, detail: string): unknown; error?(error: unknown, detail: string): unknown };
};
type DeleteExternalData = { loaded?: ExternalDataLoaded | null; signal?: AbortSignal; onError?(error: unknown, directory: string): unknown };

export class ExternalDataManager {
  #options: ExternalDataOptions;
  declare readonly store: ExternalDataOptions['store'];
  declare readonly vfs: ExternalDataOptions['vfs'];
  declare readonly fileSystem: ExternalDataOptions['fileSystem'];
  declare readonly identityMap: ExternalDataOptions['identityMap'];
  declare readonly segmentProviders: NonNullable<ExternalDataOptions['segmentProviders']>;
  declare readonly logger: NonNullable<ExternalDataOptions['logger']>;
  constructor(options: ExternalDataOptions) {
    const { fileSystem, store, vfs, identityMap, segmentProviders = [], logger = {} } = options;
    if (!store) throw new TypeError('External data cleanup requires native persistence.');
    this.#options = options;
    Object.assign(this, { fileSystem, store, vfs, identityMap, segmentProviders, logger });
  }
  get dataPath() { return this.#options.dataPath; }
  get trickplayPath() { return this.#options.trickplayPath; }
  get metadataPath() { return this.#options.metadataPath; }

  #roots(loaded?: ExternalDataRoots | null): ExternalDataRoots {
    const dataPath = loaded?.dataPath ?? this.dataPath, metadataPath = loaded?.metadataPath ?? this.metadataPath;
    const trickplayPath = this.trickplayPath ?? (dataPath && imagePathApi(dataPath).join(dataPath, 'trickplay'));
    return { dataPath, metadataPath, trickplayPath };
  }

  paths(item: ExternalDataItem, loaded?: ExternalDataRoots | null) { return this.#paths(item, this.#roots(loaded)); }

  #localTrickplay(item: ExternalDataItem) {
    if (!item.Path) return;
    const name = nativeFileName(item.Path), folder = nativeContainingFolderPath(item);
    if (name && folder) return { folder, name, path: imagePathApi(item.Path).join(folder, nativeFileNameWithoutExtension(name) + '.trickplay') };
  }

  #paths(item: ExternalDataItem, { dataPath, metadataPath, trickplayPath }: ExternalDataRoots) {
    const id = nativeGuid(item.Id).toLowerCase(), paths = [];
    if (dataPath) for (const directory of ['attachments', 'subtitles']) paths.push(imagePathApi(dataPath).join(dataPath, directory, id.slice(0, 2), id));
    if (trickplayPath) paths.push(imagePathApi(trickplayPath).join(trickplayPath, id.slice(0, 2), id));
    const local = this.#localTrickplay(item);
    if (local) paths.push(local.path);
    if (metadataPath) paths.push(imagePathApi(metadataPath).join(internalImagePath(item, metadataPath), 'chapters'));
    return paths;
  }

  async internalPaths(item: ExternalDataItem, loaded?: ExternalDataLoaded | null) {
    return this.#internalPaths(item, loaded, this.#roots(loaded));
  }

  async #internalPaths(item: ExternalDataItem, loaded: ExternalDataLoaded | null | undefined, { dataPath, metadataPath, trickplayPath }: ExternalDataRoots) {
    const id = nativeGuid(item.Id).toLowerCase(), paths = [];
    if (metadataPath) paths.push(internalImagePath(item, metadataPath));
    if (VIDEO_TYPES.has(item.Type)) {
      if (trickplayPath) paths.push(imagePathApi(trickplayPath).join(trickplayPath, id.slice(0, 2), id));
      if (metadataPath) paths.push(imagePathApi(metadataPath).join(internalImagePath(item, metadataPath), 'chapters'));
      if (typeof loaded?.getMediaSources !== 'function') throw new TypeError('Internal video cleanup requires actual live media sources.');
      // LibraryManager enumerates GetMediaSources(false) before file deletion.
      // A promoted linked alternate keeps its own metadata and trickplay, but
      // its extracted subtitles and attachments belong to this cleanup too.
      for (const source of await loaded.getMediaSources(item)) {
        let sourceId;
        try { sourceId = nativeGuid(source.Id).toLowerCase(); }
        catch { continue; } // PathManager has no on-disk folder for a non-GUID source.
        if (dataPath) for (const directory of ['subtitles', 'attachments']) {
          paths.push(imagePathApi(dataPath).join(dataPath, directory, sourceId.slice(0, 2), sourceId));
        }
      }
    }
    return paths;
  }

  #assets(item: ExternalDataItem, loaded: ExternalDataLoaded | null | undefined, { dataPath, metadataPath, trickplayPath }: ExternalDataRoots) {
    const assets = new MetadataImageAssets({ fileSystem: this.fileSystem, vfs: this.vfs, identityMap: this.identityMap, ...loaded?.imageAssets,
      metadataPath, stateRoots: [...loaded?.imageAssets?.stateRoots ?? [], ...[dataPath, trickplayPath].filter((value): value is string => Boolean(value))] });
    return assets.forItem(item, loaded?.context?.accessPath);
  }

  async deleteItemFiles(item: ExternalDataItem, { loaded, onError }: DeleteExternalData = {}) {
    const roots = this.#roots(loaded), assets = this.#assets(item, loaded, roots);
    const local = this.#localTrickplay(item);
    for (const directory of this.#paths(item, roots)) {
      // Directory.Exists ignores missing paths, files and inaccessible locations.
      let info;
      try { info = await assets.stat(directory); } catch { continue; }
      if (info.kind !== 'directory') continue;
      try {
        if (local?.path === directory) {
          if (!ownsTrickplayStem(await assets.directorySnapshot(local.folder), local.name, item.Type)) continue;
          if (this.vfs && this.#options.mediaIdentityMap) {
            const media = this.#options.mediaIdentityMap.resolve({ identityPath: local.folder });
            if (!ownsTrickplayStem(await this.vfs.list(media), local.name, item.Type)) continue;
          }
        }
        await assets.deleteDirectory(directory);
      }
      catch (error) {
        if (onError) onError(error, directory);
        else this.logger.warn?.(error, `Unable to prune external item data at ${directory}`);
      }
    }
  }

  async deleteInternalItemFiles(item: ExternalDataItem, { loaded }: Pick<DeleteExternalData, 'loaded'> = {}) {
    const roots = this.#roots(loaded), assets = this.#assets(item, loaded, roots);
    // LibraryManager removes the internal metadata directory for every item;
    // only Video adds extracted-data paths before attempting the source. The
    // later external cleanup repeats them and adds media-local trickplay.
    for (const directory of await this.#internalPaths(item, loaded, roots)) {
      let info;
      try { info = await assets.stat(directory); } catch { continue; }
      if (info.kind !== 'directory') continue;
      try { await assets.deleteDirectory(directory); }
      catch (error) { this.logger.error?.(error, `Error deleting ${directory}`); }
    }
  }

  async deleteItemData(item: ExternalDataItem, { loaded, signal }: DeleteExternalData = {}) {
    return this.store.serializeWrites(async () => {
      await this.deleteItemFiles(item, { loaded });
      const itemId = nativeGuid(item.Id);
      // Each native manager executes its own deletion. A later failure retains
      // earlier files and database deletions rather than rolling them back.
      await this.store.transaction(database => database.deleteWhere('KeyframeData', { ItemId: itemId }), { signal });
      for (const provider of this.segmentProviders) {
        try { await provider.cleanupExtractedData(itemId, { signal }); }
        catch (error) { this.logger.error?.(error, `Provider ${provider.name} failed to clean up extracted data for item ${itemId}`); }
      }
      await this.store.transaction(database => database.deleteWhere('MediaSegments', { ItemId: itemId }), { signal });
      await this.store.transaction(database => database.deleteWhere('TrickplayInfos', { ItemId: itemId }), { signal });
      await this.store.transaction(database => database.deleteWhere('Chapters', { ItemId: itemId }), { signal });
    }, { signal });
  }

  async invalidateChangedVideo(item: ExternalDataItem, modified: StorageTimestamp | null | undefined,
    { expectedSnapshot, loaded }: { expectedSnapshot?: object; loaded?: DataInvalidationScope | null } = {}) {
    if (!probeIsVideo(item) || !probeFileChanged(item, modified)) return false;
    return this.store.serializeWrites(async database => {
      const current = (await database.rows('BaseItems', { where: { Id: nativeGuid(item.Id) } }))[0];
      const changed = expectedSnapshot ? !isDeepStrictEqual(current, expectedSnapshot)
        : !current || current.Path !== item.Path || current.Data !== item.Data || current.DateModified !== item.DateModified;
      const creatingOwnedExtra = !current && expectedSnapshot === undefined && loaded?.snapshot === undefined
        && loaded?.creationIntent === 'owned-extra' && loaded.ownedExtraOwner?.snapshot
        && isNativeItemEntity(loaded.item) && sameId(loaded.item.Id, item.Id)
        && ['Video', 'Trailer'].includes(item.Type) && item.ExtraType != null
        && nonemptyId(item.OwnerId) && !nonemptyId(item.ParentId)
        && item.Path != null && item.NativeType != null && typeof loaded.getNewItemId === 'function'
        && sameId(item.Id, loaded.getNewItemId(item.Path, item.NativeType));
      if (changed && !creatingOwnedExtra) throw new StorageError('version-changed', 'The media item changed before external data invalidation.');
      // BeforeSave may invalidate extracted data before the first INSERT.
      // Validate the absent-row/owner/relationship frame under the write lock
      // before any file or independently committed database cleanup.
      if (creatingOwnedExtra) await assertMetadataBaseline(database, loaded);
      // MetadataService invokes this cleanup with CancellationToken.None.
      await this.deleteItemData(item, { loaded });
      return true;
    });
  }
}
