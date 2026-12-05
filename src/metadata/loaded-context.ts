import type { NativeItemEntity } from '../library/native-item-entity.js';
import type { NativeLinkSession } from '../library/native-item-entity-contracts.js';
import type { createVirtualPathExpander, LibraryOptionsMap } from '../library/options.js';
import type { StreamProjectionOptions } from '../library/media-streams.js';
import type { ItemSortConfiguration } from '../database/postgres-item-query-contracts.js';
import type { ServerConfigurationValues } from '../core/server-configuration-store.js';
import type { Localization } from '../core/i18n.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { MetadataImageAssets } from './image-assets.js';
import type { ImageWriteAssets, MetadataImageContext } from './images.js';
import type { MetadataPerson } from './contracts.js';
import type { MetadataPersistenceContext } from './persistence.js';
import type { MetadataSaveLoaded, MetadataSaverContext } from './save-manager.js';
import type { onMetadataChanged } from './metadata-changed.js';

type Awaitable<Value> = Value | PromiseLike<Value>;
export interface MetadataLibraryRuntimeOptions extends StreamProjectionOptions {
  programDataPath?: string;
  dataPath?: string;
  metadataPath?: string;
  fileSystem?: StorageFileSystem;
  libraryOptions: LibraryOptionsMap;
  configuration?: ServerConfigurationValues & ItemSortConfiguration & { CacheSize?: number | null };
  expandPath?: ReturnType<typeof createVirtualPathExpander>;
  localization?: Pick<Localization, 'context' | 'text' | 'format' | 'serverCulture'>;
  userRoot?: { Id: string; Path?: string | null } | null;
}
export interface MetadataPathScope {
  programDataPath?: string;
  dataPath?: string;
  metadataPath?: string;
  fileSystem?: StorageFileSystem;
  expandPath: ReturnType<typeof createVirtualPathExpander>;
  reversePath: ReturnType<typeof createVirtualPathExpander>;
  libraryRuntimeOptions: MetadataLibraryRuntimeOptions;
  personIdentity(name: string): { Id: string; Path: string };
  imageAssets: MetadataImageAssets;
}
export interface CaptureMetadataPaths {
  (): MetadataPathScope;
  (overrides: { imageAssets: ImageWriteAssets }): ReturnType<MetadataImageContext['capturePathScope']>;
}
export interface MetadataContext extends MetadataSaverContext {
  accessPath?: string | null;
  getPeople(item: NativeItemEntity): Awaitable<MetadataPerson[]>;
  people?: MetadataPerson[] | null;
}
export type MetadataLoadOptions = {
  draft?: NativeItemEntity;
  includeChildren?: boolean;
  collectionRefresh?: boolean;
  paths?: MetadataPathScope;
};
export interface MetadataContextLoader {
  (id: string | null | { Id: string }, options?: MetadataLoadOptions): Awaitable<MetadataLoaded>;
  withContext<Result>(id: string | null | { Id: string }, options: MetadataLoadOptions,
    operation: (loaded: MetadataLoaded) => Awaitable<Result>): Awaitable<Result>;
}
type ReloadableMetadata = Omit<MetadataSaveLoaded, 'reloadMetadataContext' | 'context' | 'dispose'>;

export type MetadataLoaded = Omit<MetadataPersistenceContext, 'capturePathScope' | 'relationships' | 'dispose' | 'loadDraftContext'> &
  Omit<MetadataImageContext, 'capturePathScope' | 'context' | 'series'> & ReloadableMetadata & {
    capturePathScope: CaptureMetadataPaths;
    context: MetadataContext;
    relationships: Record<string, readonly object[]>;
    parent?: NativeItemEntity | null;
    series?: (NativeItemEntity & { DisplayOrder?: string | null }) | null;
    providerIdsIgnoreCase?: boolean;
    parentalRating(item: NativeItemEntity, drafts?: ReadonlyMap<string, NativeItemEntity>): Awaitable<Parameters<typeof onMetadataChanged>[1]>;
    versionItemCache: Map<string, NativeItemEntity>;
    videoVersionDiscovery?: {
      prepare(loaded: MetadataLoaded, options: { baseline: MetadataLoaded; reportRemoved(item: NativeItemEntity, parent?: NativeItemEntity | null): void }):
        Awaitable<readonly NativeItemEntity[] | null | undefined>;
    };
    reloadMetadataContext(id: string | null, options?: MetadataLoadOptions): Awaitable<MetadataLoaded>;
    loadDraftContext(item: NativeItemEntity): Awaitable<MetadataLoaded>;
    dispose(options?: { session?: NativeLinkSession | null }): unknown;
  };
