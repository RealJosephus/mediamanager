import { failureProperty } from '../core/operation-failure.js';
import type { MetadataChildrenLibrary } from '../library/metadata-children.js';
import type { AnalyzableChapter, AnalyzableMediaItem } from '../library/media-segment-service.js';
import type { NativeItemEntity } from '../library/native-item-entity.js';
import type { ProviderItemsBatch, ProviderItemsBatchSelection, ProviderSeriesMaintenanceSelection } from '../library/provider-maintenance-query.js';
import type { UserDataValues } from '../sessions/user-data-contracts.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { PluginStateStore } from './plugin-state-store.js';
import type { TunerConfigurationService } from './tuner-provider-types.js';

export type { PluginStateStore } from './plugin-state-store.js';

export interface PluginLogger {
  error(error: unknown, detail?: unknown, meta?: unknown): unknown;
  warn(error: unknown, detail?: unknown, meta?: unknown): unknown;
}

export interface PluginMetadataFilesCapability {
  readonly vfs: Pick<VirtualFileSystem, 'stat' | 'openRead' | 'write' | 'delete' | 'mkdir' | 'resolve' | 'capabilities'>;
  readonly identityMap?: Pick<IdentityAccessMap, 'resolve'>;
  readonly spoolRoot?: string | null;
}

export interface PluginMediaSegmentsCapability {
  providerEnabled(id: string, name: string): Promise<boolean>;
  heldTypes(id: string, signal?: AbortSignal): Promise<ReadonlySet<number>>;
  saveMissing(
    item: Pick<AnalyzableMediaItem, 'Id' | 'Type' | 'Path' | 'RunTimeTicks' | 'DateModified'>,
    name: string,
    candidates: readonly { Id: string; Type: number; StartTicks: bigint; EndTicks: bigint }[],
    signal?: AbortSignal,
  ): Promise<void>;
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
  readonly canReadPublishedIntroSkipper?: boolean;
  readFingerprint?(item: { Id: string; Path: string }, start: number, duration: number, signal?: AbortSignal): Promise<Uint32Array | number[]>;
  readCreditFrames?(item: { Id: string; Path: string }, start: number, duration: number, signal?: AbortSignal): Promise<unknown>;
}

export interface PluginLibraryRepositoryCapability {
  readonly options?: MetadataChildrenLibrary['options'];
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

export interface PluginCapabilities {
  readonly liveTv?: TunerConfigurationService;
  readonly liveTvSources?: { clearListingsCache(type: string, remove: (id: string) => Promise<void>): Promise<void> };
  readonly liveTvCountries?: {
    getCountries(): Promise<Buffer>;
    canDownloadImage(url: string): boolean;
    reportImageSuccess(url: string): Promise<void> | void;
    reportImageFailure(url: string, error: unknown): Promise<void> | void;
  };
  readonly fileSystem?: StorageFileSystem;
  readonly metadataVfs?: VirtualFileSystem;
  readonly metadataIdentityMap?: IdentityAccessMap;
  readonly metadataFiles?: PluginMetadataFilesCapability;
  readonly spoolRoot?: string | null;
  readonly users?: PluginUsersCapability;
  readonly userData?: PluginUserDataCapability;
  readonly library?: PluginLibraryRepositoryCapability;
  readonly mediaSegments?: PluginMediaSegmentsCapability;
  readonly mediaAnalysis?: PluginMediaAnalysisCapability;
  readonly metadata?: { readonly refreshSeasonWithLiveSeries?: (...args: never[]) => unknown } | null;
  readonly metadataEnabled?: boolean;
  readonly folderValidationEnabled?: boolean;
  readonly seriesLifecycle?: unknown;
  readonly itemCreation?: unknown;
  readonly loadContext?: unknown;
  readonly metadataUpdates?: unknown;
  readonly metadataImages?: unknown;
  readonly configuration?: { readonly PreferredMetadataLanguage?: string | null };
  readonly serverVersion?: string;
}

export interface PluginActivationContext<Options = Record<string, unknown>> {
  readonly id: string;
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
  register(kind: string, extension: object): Promise<unknown>;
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
  const metadataVfs = get('metadataVfs') as VirtualFileSystem | undefined;
  const metadataIdentityMap = get('metadataIdentityMap') as IdentityAccessMap | undefined;
  const spoolRoot = get('spoolRoot') as string | null | undefined;
  const rawUsers = get('users') as PluginUsersCapability | undefined;
  const rawUserData = get('userData') as PluginUserDataCapability | undefined;
  const rawMediaAnalysis = get('mediaAnalysis') as PluginMediaAnalysisCapability | undefined;
  const readFingerprint = get('readSegmentFingerprint') as PluginMediaAnalysisCapability['readFingerprint'];
  const readCreditFrames = get('readSegmentCreditFrames') as PluginMediaAnalysisCapability['readCreditFrames'];
  const canReadPublishedIntroSkipper = get('canReadPublishedIntroSkipper') as boolean | undefined;

  const users: PluginUsersCapability | undefined = rawUsers || rawUserData?.userExists ? Object.freeze({
    ...(typeof rawUsers?.isLocalNetwork === 'function' ? { isLocalNetwork: (host: string) => rawUsers.isLocalNetwork!(host) } : {}),
    ...(typeof rawUsers?.exists === 'function'
      ? { exists: (userId: string) => rawUsers.exists!(userId) }
      : typeof rawUserData?.userExists === 'function'
        ? { exists: (userId: string) => rawUserData.userExists!(userId) }
        : {}),
  }) : undefined;

  const mediaAnalysis: PluginMediaAnalysisCapability | undefined = rawMediaAnalysis
    ?? ((readFingerprint || readCreditFrames || canReadPublishedIntroSkipper !== undefined)
      ? Object.freeze({
        ...(canReadPublishedIntroSkipper !== undefined ? { canReadPublishedIntroSkipper } : {}),
        ...(readFingerprint ? { readFingerprint } : {}),
        ...(readCreditFrames ? { readCreditFrames } : {}),
      })
      : undefined);

  const capabilities: Record<string, unknown> = {};
  const assign = (key: string, value: unknown) => {
    if (value !== undefined) capabilities[key] = value;
  };
  assign('liveTv', get('liveTv'));
  assign('liveTvSources', get('liveTvSources'));
  assign('liveTvCountries', get('liveTvCountries'));
  assign('fileSystem', get('fileSystem'));
  assign('metadataVfs', metadataVfs);
  assign('metadataIdentityMap', metadataIdentityMap);
  if (metadataVfs) {
    assign('metadataFiles', Object.freeze({ vfs: metadataVfs, identityMap: metadataIdentityMap, spoolRoot }));
  }
  assign('spoolRoot', spoolRoot);
  assign('users', users);
  assign('userData', rawUserData);
  assign('library', get('library'));
  assign('mediaSegments', get('mediaSegments'));
  assign('mediaAnalysis', mediaAnalysis);
  const metadata = get('metadata');
  assign('metadata', metadata);
  assign('metadataEnabled', Boolean(metadata));
  assign('folderValidationEnabled', Boolean(get('folderValidation')));
  assign('seriesLifecycle', get('seriesLifecycle'));
  assign('itemCreation', get('itemCreation'));
  assign('loadContext', get('loadContext'));
  assign('metadataUpdates', get('metadataUpdates'));
  assign('metadataImages', get('metadataImages'));
  assign('serverVersion', get('serverVersion'));
  if ('configuration' in raw) {
    Object.defineProperty(capabilities, 'configuration', {
      enumerable: true,
      get() {
        const value = failureProperty(raw, 'configuration');
        if (!value || typeof value !== 'object') return value;
        return Object.freeze({
          PreferredMetadataLanguage: failureProperty(value, 'PreferredMetadataLanguage') as string | null | undefined,
        });
      },
    });
  }
  return Object.freeze(capabilities) as PluginCapabilities;
}
