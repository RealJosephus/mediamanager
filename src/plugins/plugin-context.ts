import { failureProperty } from '../core/operation-failure.js';
import { libraryAccess, operations, segmentAccess, tunerAccess, userDataAccess } from './domain-capabilities.js';
import type { AnalyzableChapter, AnalyzableMediaItem } from '../library/media-segment-service.js';
import type { NativeItemEntity } from '../library/native-item-entity.js';
import type { ProviderItemsBatch, ProviderItemsBatchSelection, ProviderSeriesMaintenanceSelection } from '../library/provider-maintenance-query.js';
import type { UserDataValues } from '../sessions/user-data-contracts.js';
import { fileAccess, type PluginFileSystem } from './file-access.js';
export type { PluginFileSystem } from './file-access.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { PluginStateStore } from './plugin-state-store.js';
import type { PluginMediaFramesCapability } from './media-frames.js';
import type { PluginFolderArtworkCapability } from './folder-artwork.js';
import type { PluginAlbumArtworkCapability } from './album-artwork.js';
import type { PluginMemberLinksCapability } from './member-links.js';
import type { PluginArchiveCapability } from './archives.js';
import type { TunerConfigurationService } from './tuner-provider-types.js';
import type { ChannelProvider } from './live-tv-contract.js';
import type { PluginExtensionMap } from './extension-contracts.js';
export type { PluginExtensionMap, PluginIntroProvider, PluginIntroReference, PluginRouteContext, PluginRouteExtension, PluginRouteReply,
  PluginStorageExtension, PluginTaskExtension, PluginTaskOptions } from './extension-contracts.js';
export type { PluginMetadataContext, PluginMetadataContribution, PluginMetadataContextProvider, PluginImageRequest } from './metadata-context.js';
export type { PluginSimilarItem, PluginSimilarProvider, PluginSimilarQuery, PluginSimilarReference,
  PluginSimilarMovieRanking, PluginSimilarSelection } from './similar-provider.js';
export type { PluginSearchProvider, PluginSearchQuery, PluginSearchResult } from './search-provider.js';
export type { PluginRecordingMetadata, PluginRecordingNfo, PluginRecordingNfoProvider } from './recording-nfo.js';
export type { PluginLocalImageContext, PluginLocalImageEntry, PluginLocalImageProvider, PluginLocalImageSelection } from '../metadata/local-images.js';
export type { PluginItemResolver, PluginResolvedItem, PluginResolverEntry, PluginResolverSnapshot,
  PluginResolverBatch, PluginResolverContext } from './item-resolver.js';
export type { PluginAuthenticationProvider, PluginAccountIdentity, PluginPasswordResetAction, PluginPasswordResetProvider } from './account-provider.js';
export type { PluginPlaybackEvent, PluginPlaybackObserver } from './playback-observer.js';
export type { PluginLibraryChange, PluginLibraryContext, PluginLibraryItem, PluginLibraryNotification, PluginLibraryObserver,
  PluginLibraryPage, PluginLibraryQuery } from './library-observer.js';

type PluginAwaitable<T> = T | PromiseLike<T>;

export interface PluginLifecycleItem {
  Id: string;
  Type?: string;
  ProviderIds?: Readonly<Record<string, unknown>> | null;
  IsVirtualItem?: boolean;
  IsFileProtocol?: boolean | null;
  IndexNumber?: number | null;
  IndexNumberEnd?: number | null;
  ParentIndexNumber?: number | null;
  ForcedSortName?: string | null;
  PremiereDate?: string | number | Date | null;
  ProductionYear?: number | null;
  Name?: unknown;
  Overview?: unknown;
  ParentId?: string | null;
  SeasonId?: string | null;
  SeasonName?: unknown;
  SeriesName?: unknown;
  PresentationUniqueKey?: string | null;
  Path?: string | null;
  ImageInfos?: readonly { Type?: string | number | null }[] | null;
  Children?: readonly PluginLifecycleItem[] | null;
  MetadataLanguage?: string | null;
  MetadataCountryCode?: string | null;
}

export interface PluginSeriesNamingContext {
  parent?: PluginLifecycleItem | null;
  series?: { DisplayOrder?: string | null } | null;
  season?: Pick<PluginLifecycleItem, 'IndexNumber'> | null;
  resolveSeries?(item: PluginLifecycleItem): PluginSeriesNamingContext['series'];
  resolveSeason?(item: PluginLifecycleItem): PluginSeriesNamingContext['season'];
}

export interface PluginChildSequence {
  pages(): AsyncIterable<readonly PluginLifecycleItem[]>;
  withItemAtOrdinal<T>(ordinal: bigint, operation: (item: PluginLifecycleItem) => PluginAwaitable<T>): PluginAwaitable<T>;
}

/** Ordered, host-owned temporary items. Positive ordinals are local to the sequence. */
export interface PluginItemSequence {
  capture(item: PluginLifecycleItem, ordinal: bigint): Promise<void>;
  withItemAtOrdinal<T>(ordinal: bigint, operation: (item: PluginLifecycleItem) => PluginAwaitable<T>): Promise<T>;
  close(): Promise<void>;
}

export interface PluginSeriesState {
  createItemSequence(): Promise<PluginItemSequence>;
  presentationUniqueKey: string | null;
  getNewItemId(path: string, type: string): string;
  recursive(): PluginAwaitable<PluginChildSequence>;
  contextFor(item: PluginLifecycleItem): PluginAwaitable<PluginSeriesNamingContext>;
  close(): PluginAwaitable<unknown>;
}

export interface PluginSeriesLifecycleCapability {
  load(series: PluginLifecycleItem): PluginAwaitable<PluginSeriesState>;
  remove(item: PluginLifecycleItem): PluginAwaitable<unknown>;
}

export interface PluginItemCreationCapability {
  withItem<T>(item: PluginLifecycleItem, operation: (item: PluginLifecycleItem) => PluginAwaitable<T>): Promise<T>;
  createItems(items: PluginLifecycleItem[], parent: PluginLifecycleItem): PluginAwaitable<unknown>;
  getItemById(id: string): PluginAwaitable<PluginLifecycleItem | null | undefined>;
}

/** Only valid for the duration of a withContext callback. */
export interface PluginLoadedItemContext {
  readonly item: PluginLifecycleItem;
  save(reason: number, options?: { signal?: AbortSignal }): Promise<void>;
  savePrimaryIfMissing(url: string, options?: { signal?: AbortSignal }): Promise<boolean>;
}

export interface PluginContextLoaderCapability {
  withContext<T>(
    id: string,
    options: { draft: PluginLifecycleItem; includeChildren: false },
    operation: (loaded: PluginLoadedItemContext) => PluginAwaitable<T>,
  ): Promise<T>;
}

export interface PluginSeasonRefreshOptions {
  MetadataRefreshMode: 'Default';
  ImageRefreshMode: 'Default';
  IsAutomated: true;
  signal?: AbortSignal;
}

export interface PluginMetadataCapability {
  readonly externalIdInfos?: (item: NativeItemEntity) => readonly { Name: string; Key: string; Type: string | null }[];
  readonly refreshSeasonWithLiveSeries?: (
    season: PluginLifecycleItem,
    series: PluginLifecycleItem,
    options: PluginSeasonRefreshOptions,
  ) => PluginAwaitable<{ Item?: PluginLifecycleItem | null } | null | undefined>;
}

export type { PluginStateStore } from './plugin-state-store.js';

export interface PluginLogger {
  error(error: unknown, detail?: unknown, meta?: unknown): unknown;
  warn(error: unknown, detail?: unknown, meta?: unknown): unknown;
}

export interface PluginMetadataFilesCapability {
  /** Read the source media via its own mapping, separate from metadata destinations. */
  readonly media?: Pick<VirtualFileSystem, 'stat' | 'openRead'>;
  readonly vfs: Pick<VirtualFileSystem, 'stat' | 'openRead' | 'write' | 'delete' | 'mkdir' | 'capabilities'>;
  readonly identityMap?: Pick<IdentityAccessMap, 'resolve'>;
  readonly spoolRoot?: string | null;
}

export interface PluginMediaSegmentsCapability {
  providerEnabled(id: string, name: string): Promise<boolean>;
  heldTypes(id: string, signal?: AbortSignal): Promise<ReadonlySet<number>>;
  /** Use the exact name of a writable provider registered by this activation. */
  saveMissing(
    item: Pick<AnalyzableMediaItem, 'Id' | 'Type' | 'Path' | 'RunTimeTicks' | 'DateModified'>,
    name: string,
    candidates: readonly { Id: string; Type: number; StartTicks: bigint; EndTicks: bigint }[],
    signal?: AbortSignal,
  ): Promise<void>;
  /** Only exposes publications available to this activation, excluding other owners. */
  hasPublishedProvider(name: string): Promise<boolean>;
  countAnalyzableItems(types: readonly string[], options?: { signal?: AbortSignal }): Promise<number>;
  listAnalyzableItems(
    types: readonly string[],
    options?: { afterId?: string; limit?: number; signal?: AbortSignal },
  ): Promise<readonly AnalyzableMediaItem[]>;
  listItemChapters(itemId: string, options?: { signal?: AbortSignal }): Promise<readonly AnalyzableChapter[]>;
  listSeasonPeerItems(
    item: { SeasonId?: string | null; Type: string; IndexNumber: number },
    options?: { limit?: number; signal?: AbortSignal },
  ): Promise<readonly AnalyzableMediaItem[]>;
  existingItemIds(ids: readonly string[], options?: { signal?: AbortSignal }): Promise<ReadonlySet<string>>;
}

export interface PluginMediaAnalysisCapability {
  readFingerprint?(item: { Id: string; Path: string }, start: number, duration: number, signal?: AbortSignal): Promise<Uint32Array | number[]>;
  readCreditFrames?(item: { Id: string; Path: string }, start: number, duration: number, signal?: AbortSignal): Promise<unknown>;
}

export interface PluginLibraryRepositoryCapability {
  validateChildren?(
    item: NativeItemEntity,
    options: {
      MetadataRefreshMode: 'Default';
      ImageRefreshMode: 'ValidationOnly';
      IsAutomated: true;
      recursive: true;
      signal?: AbortSignal;
      reportProgress(value: number): unknown;
    },
  ): unknown;
  queryProviderItemsBatch?(selection: ProviderItemsBatchSelection): Promise<ProviderItemsBatch<{
    byId: ReadonlyMap<string, NativeItemEntity>;
    dispose(): Promise<void>;
  }>>;
  queryProviderSeriesMaintenanceBatch?(selection: ProviderSeriesMaintenanceSelection): Promise<ProviderItemsBatch<{
    byId: ReadonlyMap<string, NativeItemEntity>;
    dispose(): Promise<void>;
  }>>;
  countSeasonEpisodes?(season: NativeItemEntity, options?: { physicalSeriesId?: string | null }): Promise<bigint>;
}

export interface PluginUsersCapability {
  isLocalNetwork?(host: string): boolean;
  exists?(userId: string): Promise<boolean>;
}

export interface PluginUserDataCapability {
  userExists?(userId: string): Promise<boolean>;
  readTransient(userId: string, item: object): Promise<Pick<UserDataValues, 'LastPlayedDate' | 'PlayCount' | 'Played'>>;
  mutate(
    userId: string,
    item: object,
    change: (data: Pick<UserDataValues, 'LastPlayedDate' | 'PlayCount' | 'Played'>) => void,
    reason: 'Import',
  ): Promise<unknown>;
}

export interface PluginChannelReference {
  Id: string;
  Name?: string | null;
  ChannelId?: string | null;
}

export interface PluginChannelImagesCapability {
  types(item: PluginChannelReference, signal?: AbortSignal): Promise<Awaited<ReturnType<ChannelProvider['getSupportedChannelImages']>>>;
  read(item: PluginChannelReference, type: string | number | undefined, signal?: AbortSignal): Promise<Awaited<ReturnType<ChannelProvider['getChannelImage']>>>;
}

export interface PluginCapabilities {
  readonly liveTv?: TunerConfigurationService;
  readonly liveTvSources?: { clearListingsCache(type: string, remove: (id: string) => Promise<void>): Promise<void> };
  readonly fileSystem?: PluginFileSystem;
  readonly metadataFiles?: PluginMetadataFilesCapability;
  readonly users?: PluginUsersCapability;
  readonly userData?: PluginUserDataCapability;
  readonly library?: PluginLibraryRepositoryCapability;
  readonly mediaSegments?: PluginMediaSegmentsCapability;
  readonly mediaAnalysis?: PluginMediaAnalysisCapability;
  readonly mediaFrames?: PluginMediaFramesCapability;
  readonly channelImages?: PluginChannelImagesCapability;
  readonly folderArtwork?: PluginFolderArtworkCapability;
  readonly albumArtwork?: PluginAlbumArtworkCapability;
  readonly memberLinks?: PluginMemberLinksCapability;
  /** Inspect an in-memory image. The filename is only a format hint. */
  readonly imageSize?: (bytes: Buffer, filename: string, signal?: AbortSignal) => Promise<{ Width: number; Height: number }>;
  readonly archives?: PluginArchiveCapability;
  readonly metadata?: PluginMetadataCapability | null;
  readonly metadataEnabled?: boolean;
  readonly folderValidationEnabled?: boolean;
  readonly seriesLifecycle?: PluginSeriesLifecycleCapability | null;
  readonly itemCreation?: PluginItemCreationCapability;
  readonly loadContext?: PluginContextLoaderCapability;
  readonly configuration?: { readonly PreferredMetadataLanguage?: string | null; readonly UICulture?: string };
  readonly serverVersion?: string;
}

/** Public static dashboard resource. Keep private settings behind authenticated APIs. */
export interface PluginConfigurationPage {
  readonly name: string;
  readonly content: string;
  readonly contentType?: 'text/html' | 'application/javascript' | 'application/x-javascript' | 'text/css';
  readonly displayName?: string | null;
  readonly menuSection?: string | null;
  readonly menuIcon?: string | null;
  readonly enableInMainMenu?: boolean;
  readonly enableInUserMenu?: boolean;
  readonly isMainConfigPage?: boolean;
  /** Public resource used by a dedicated editor, omitted from the general dashboard list. */
  readonly resourceOnly?: boolean;
}

export interface PluginActivationContext<Options = Record<string, unknown>> {
  readonly id: string;
  /** Stable public identity used by the package catalog, dashboard and configuration APIs. */
  readonly guid: string;
  readonly paths: { readonly cachePath?: string | null; readonly programDataPath?: string | null };
  readonly dataPath: string;
  readonly cachePath: string;
  readonly stateStore: PluginStateStore;
  readonly options: Options;
  readonly signal: AbortSignal;
  readonly logger: PluginLogger;
  getConfiguration(): unknown;
  readLegacyPluginConfiguration?(filename: string): string | null;
  own(dispose: () => unknown): void;
  run<T>(operation: (signal: AbortSignal) => T): Promise<T>;
  onReady(callback: (capabilities: PluginCapabilities) => unknown): void;
  register<Kind extends keyof PluginExtensionMap>(kind: Kind, extension: PluginExtensionMap[Kind]): Promise<unknown>;
}

/**
 * Narrow internal host services into the public, documented capability surface
 * exposed to plugins via `context.onReady(capabilities)`. Internal primitives
 * such as raw database connections, authentication, sessions, API keys and
 * backup handles are intentionally excluded.
 */
export function buildPluginCapabilities(raw: unknown): PluginCapabilities {
  if (!raw || typeof raw !== 'object') return Object.freeze({});
  const get = (key: string) => failureProperty(raw, key);
  const rawMetadataFiles = get('metadataFiles') as PluginMetadataFilesCapability | undefined;
  const metadataVfs = rawMetadataFiles?.vfs ?? get('metadataVfs') as VirtualFileSystem | undefined;
  const mediaVfs = rawMetadataFiles?.media ?? get('vfs') as VirtualFileSystem | undefined;
  const metadataIdentityMap = rawMetadataFiles?.identityMap ?? get('metadataIdentityMap') as IdentityAccessMap | undefined;
  const spoolRoot = rawMetadataFiles?.spoolRoot !== undefined
    ? rawMetadataFiles.spoolRoot
    : get('spoolRoot') as string | null | undefined;
  const rawUsers = get('users') as PluginUsersCapability | undefined;
  const rawUserData = get('userData') as PluginUserDataCapability | undefined;
  const rawMediaAnalysis = get('mediaAnalysis') as PluginMediaAnalysisCapability | undefined;
  const readFingerprint = get('readSegmentFingerprint') as PluginMediaAnalysisCapability['readFingerprint'];
  const readCreditFrames = get('readSegmentCreditFrames') as PluginMediaAnalysisCapability['readCreditFrames'];

  const users: PluginUsersCapability | undefined = rawUsers || rawUserData?.userExists ? Object.freeze({
    ...(typeof rawUsers?.isLocalNetwork === 'function' ? { isLocalNetwork: (host: string) => rawUsers.isLocalNetwork!(host) } : {}),
    ...(typeof rawUsers?.exists === 'function'
      ? { exists: (userId: string) => rawUsers.exists!(userId) }
      : typeof rawUserData?.userExists === 'function'
        ? { exists: (userId: string) => rawUserData.userExists!(userId) }
        : {}),
  }) : undefined;

  const mediaAnalysis: PluginMediaAnalysisCapability | undefined = rawMediaAnalysis
    ?? ((readFingerprint || readCreditFrames)
      ? Object.freeze({
        ...(readFingerprint ? { readFingerprint } : {}),
        ...(readCreditFrames ? { readCreditFrames } : {}),
      })
      : undefined);

  const capabilities: Record<string, unknown> = {};
  const assign = (key: string, value: unknown) => {
    if (value !== undefined) capabilities[key] = value;
  };
  const liveTv = get('liveTv') as PluginCapabilities['liveTv'];
  const liveTvSources = get('liveTvSources') as PluginCapabilities['liveTvSources'];
  const fileSystem = get('fileSystem') as PluginFileSystem | undefined;
  const library = get('library') as PluginLibraryRepositoryCapability | undefined;
  const segments = get('mediaSegments') as PluginMediaSegmentsCapability | undefined;
  if (liveTv?.admitRead) assign('liveTv', tunerAccess(liveTv));
  if (liveTvSources) assign('liveTvSources', operations(liveTvSources, ['clearListingsCache']));
  if (fileSystem) assign('fileSystem', fileAccess(fileSystem));
  if (metadataVfs) {
    const media: PluginMetadataFilesCapability['media'] = mediaVfs && typeof mediaVfs.stat === 'function' && typeof mediaVfs.openRead === 'function'
      ? operations(mediaVfs, ['stat', 'openRead']) : undefined;
    assign('metadataFiles', Object.freeze({
      vfs: operations(metadataVfs, ['stat', 'openRead', 'write', 'delete', 'mkdir', 'capabilities']),
      media, identityMap: metadataIdentityMap && operations(metadataIdentityMap, ['resolve']), spoolRoot,
    }));
  }
  assign('users', users);
  if (rawUserData) assign('userData', userDataAccess(rawUserData));
  if (library) assign('library', libraryAccess(library));
  if (segments) assign('mediaSegments', segmentAccess(segments));
  if (mediaAnalysis) assign('mediaAnalysis', operations(mediaAnalysis, ['readFingerprint', 'readCreditFrames']));
  assign('mediaFrames', get('mediaFrames'));
  assign('channelImages', get('channelImages'));
  assign('folderArtwork', get('folderArtwork'));
  assign('albumArtwork', get('albumArtwork'));
  assign('memberLinks', get('memberLinks'));
  assign('imageSize', get('imageSize'));
  assign('archives', get('archives'));
  const metadata = get('metadata') as PluginMetadataCapability | null | undefined;
  const externalIdInfos = get('externalIdInfos') as PluginMetadataCapability['externalIdInfos'];
  const refreshSeason = metadata?.refreshSeasonWithLiveSeries;
  const metadataApi: PluginMetadataCapability | null | undefined = metadata && Object.freeze({
    ...(typeof refreshSeason === 'function' ? {
      async refreshSeasonWithLiveSeries(season: PluginLifecycleItem, series: PluginLifecycleItem, options: PluginSeasonRefreshOptions) {
        const result = await refreshSeason.call(metadata, season, series, {
          MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', IsAutomated: true, signal: options.signal,
        });
        return result && { Item: result.Item };
      },
    } : {}),
    ...(typeof externalIdInfos === 'function' ? { externalIdInfos } : {}),
  });
  assign('metadata', metadataApi);
  assign('metadataEnabled', Boolean(metadata));
  assign('folderValidationEnabled', Boolean(get('folderValidation')));
  assign('serverVersion', get('serverVersion'));
  if ('configuration' in raw) {
    Object.defineProperty(capabilities, 'configuration', {
      enumerable: true,
      get() {
        const value = failureProperty(raw, 'configuration');
        if (!value || typeof value !== 'object') return value;
        const culture = failureProperty(value, 'UICulture');
        return Object.freeze({
          PreferredMetadataLanguage: failureProperty(value, 'PreferredMetadataLanguage') as string | null | undefined,
          ...(typeof culture === 'string' && { UICulture: culture }),
        });
      },
    });
  }
  return Object.freeze(capabilities) as PluginCapabilities;
}
