import { configuredTunerOrigins } from './core/live-tv-configuration-store.js';
import { availableParallelism, tmpdir } from 'node:os';
import { defaultServerVersion } from './core/server-identity.js';
import { PluginHost } from './plugins/host.js';
import { liveDirectoryItemResolvers } from './library/directory-item-resolver.js';
import { IntroProviderManager } from './library/intro-providers.js';
import { MediaSegmentService, embyMarkerProviderName, introSkipperProviderName, readProjectedSegmentFlags } from './library/media-segment-service.js';
import { hasNativeIntroSkipper } from './migration/intro-skipper.js';
import { readCreditFrames, readFingerprint } from './media-execution/segment-analysis.js';
import { initializeLiveTvState } from './database/live-tv-state-import.js';
import { LiveTvService } from './library/live-tv-service.js';
import { LiveTvTimersService } from './library/live-tv-timers-service.js';
import { remoteMetadataSearch } from './metadata/remote-lookup.js';
import { LiveTvDvr } from './library/live-tv-dvr.js';
import { saveRecordingAssets } from './library/live-tv-recording-assets.js';
import { LiveTvRecordingsService } from './library/live-tv-recordings-service.js';
import { LiveTvRecordingFolders } from './library/live-tv-recording-folders.js';
import { LiveTvSourcesService } from './library/live-tv-sources-service.js';
import { LiveTvTunerService } from './library/live-tv-tuner-service.js';
import { LiveTvChannelManagement, guidePreferences } from './library/live-tv-channel-management.js';
import { channelDisabled } from './database/live-tv-channel-preferences.js';
import { guideChannelId } from './library/live-tv-guide-channel.js';
import { idKey } from './library/records.js';
import { observePlayback } from './plugins/playback-observer.js';
import { observeLibrary } from './plugins/library-observer.js';
import { catalogReader } from './library/catalog-reader.js';
import { LiveTvGuideService } from './library/live-tv-guide-service.js';
import { LiveTvGuideImages } from './library/live-tv-guide-images.js';
import { LiveTvMediaSources } from './library/live-tv-media-sources.js';
import { createIntroPathResolver } from './library/intro-path-resolver.js';
import { guid, nonemptyId, libraryError, sameId } from './library/records.js';
import { LibraryTaskScheduler } from './library/library-task-scheduler.js';
import { createConfiguredStorage, defaultStorageConfigurationPath, withArchivedStorage } from './storage-bootstrap.js';
import { DomainStore } from './database/domain-store.js';
import { BackupRestored, SystemBackups } from './system/backups.js';
import { createBackupExport } from './system/backup-export.js';
import { ActivityLogManager } from './activity/manager.js';
import { UserService, AuthenticationService, ApiKeyService, DeviceService, QuickConnectService, PasswordResetService } from './users/index.js';
import { createAudioBookItemResolver, createAudioItemResolver, createBoxSetItemResolver, createPhotoAlbumResolver, createPhotoItemResolver, createPlaylistItemResolver, createTvItemResolver, createVideoFileResolver, DirectoryItemResolverPipeline, FolderValidationService, LibraryDirectoryMonitor, LibraryMonitorHost, ItemCreationService, ItemDeletionService, LibraryMetadataScanService, LibraryScanHost, LibraryScanLifecycle, LibraryScanService, LibraryService, LinkedChildReferenceService, MusicGenresPostScanTask, PlaylistService, ResolvedItemLifecycleHost, SimilarItemsManager, TopLevelFolderValidationService } from './library/index.js';
import { SessionService, UserDataService } from './sessions/index.js';
import { createApplication } from './http/application.js';
import { createCoreLocalization } from './core/i18n.js';
import { itemLibraryOptions, loadLibraryOptions, createVirtualPathExpander } from './library/options.js';
import { resumeFields, resumeOverrides } from './core/resume-options.js';
import { PlaybackService } from './playback/service.js';
import { LiveStreamsService } from './playback/live-streams.js';
import { LiveStreamProbe } from './playback/live-stream-probe.js';
import { probeRaw } from './storage/ffprobe.js';
import { normalizeProbe } from './storage/probe-normalizer.js';
import { localizeMediaStream } from './library/media-streams.js';
import { ProbeService } from './library/probe-service.js';
import { detectUdfDiscType } from './storage/udf-disc-type.js';
import { ExternalDataManager } from './library/external-data.js';
import { UnsafeItemDeletionService } from './library/unsafe-item-deletion-service.js';
import { GenresPostScanTask, StudiosPostScanTask } from './library/by-name-post-scan-task.js';
import { ArtistsPostScanTask } from './library/artists-post-scan-task.js';
import { CollectionPosterVerifyPostScanTask } from './library/collection-poster-post-scan-task.js';
import { createCollectionRuntimeServices } from './library/collection-runtime-services.js';
import { PostgresLinkedChildrenStore } from './library/postgres-linked-children.js';
import { copyNativeItemRepositoryFrame, publishNativeItemLinks } from './library/native-item-entity.js';
import { CleanDatabasePostScanTask, RefreshDatabaseStatisticsPostScanTask } from './library/clean-database-post-scan-task.js';
import { SplashscreenPostScanTask } from './library/splashscreen-post-scan-task.js';
import { ExtractionService } from './playback/extraction.js';
import { SubtitleBurnSource } from './playback/subtitle-burn-source.js';
import { SubtitleCache } from './playback/subtitle-cache.js';
import { RemuxService } from './playback/remux.js';
import { MediaEncoder } from './playback/media-encoder.js';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { HlsService } from './playback/hls.js';
import { ImageProcessor } from './images/processor.js';
import { ImageService } from './images/service.js';
import { SplashscreenImageGenerator } from './images/splashscreen.js';
import { MetadataImageAssets } from './metadata/image-assets.js';
import { MetadataImages } from './metadata/images.js';
import { MetadataUpdateHost } from './metadata/update-host.js';
import { MetadataRegistry, MetadataSaveHost, MetadataRefreshHost, ProviderRefreshService, SeriesMetadataLifecycleHost, createMetadataContextLoader } from './metadata/index.js';
import { serverFriendlyName } from './configuration.js';
import { albumArtwork } from './plugins/album-artwork.js';
import { memberLinks } from './plugins/member-links.js';
import { folderArtwork } from './plugins/folder-artwork.js';
import { channelImages } from './plugins/channel-images.js';
import { mediaFrames } from './plugins/media-frames.js';
import { BookArchiveService } from './storage/archive-reader.js';
import { CrossSourceWatchStore, deleteCrossSourceWatchStates } from './sessions/cross-source-watch.js';
import { SyncPlayService } from './syncplay/service.js';
import { UserViewService } from './library/user-view-service.js';
import { ChannelService } from './library/channel-service.js';
import { initializeLibraryRoot, prepareLibraryRootDirectories } from './library/root-initialization.js';
import { ScheduledTaskManager } from './tasks/index.js';
import { AutoDiscoveryService } from './network/auto-discovery.js';
import { MetadataEditorService } from './metadata/editor-service.js';
import { MetadataEditService } from './metadata/edit-service.js';
import { ServerConfigurationStore } from './core/server-configuration-store.js';
import { NamedConfigurationStore } from './core/named-configuration-store.js';
import { EncodingPaths } from './core/encoding-paths.js';
import { FallbackFonts } from './playback/fallback-fonts.js';
import { defaultConfiguration } from './core/configuration-xml.js';
import { nativePathWithin } from './library/native-path.js';
import { DotIgnoreRule } from './library/dot-ignore-rule.js';
import { BrandingConfigurationStore } from './branding/configuration.js';
import { BrandingService } from './branding/service.js';
import { LibraryOptionsStore } from './library/library-options-store.js';
import { LibraryConfigurationService } from './library/library-configuration-service.js';
import { refreshLibraryTaskId } from './tasks/refresh-library-task.js';
import { RefreshGuideTaskWorker, refreshGuideTaskId } from './tasks/refresh-guide-task.js';
import { KeyframeExtractionTaskWorker } from './tasks/keyframe-extraction-task.js';
import { MediaSegmentExtractionTaskWorker, RefreshChannelsTaskWorker } from './tasks/provider-tasks.js';
import { PluginUpdateTaskWorker } from './tasks/plugin-update-task.js';
import { AudioNormalizationTaskWorker } from './tasks/audio-normalization-task.js';
import { ChapterImagesTaskWorker } from './tasks/chapter-images-task.js';
import { RefreshPeopleTaskWorker } from './tasks/refresh-people-task.js';
import { createLyricService } from './lyrics/service.js';
import { DownloadMediaTaskWorker } from './tasks/download-media-tasks.js';
import { downloadMissingSubtitles } from './playback/automatic-subtitles.js';
import { CleanupUserDataTaskWorker, CleanActivityLogTaskWorker, CleanLogFilesTaskWorker, DeleteCacheFilesTaskWorker, DeleteTranscodeFilesTaskWorker } from './tasks/maintenance-tasks.js';
import { ChapterImages } from './library/chapter-images.js';
import { TrickplayImagesTaskWorker, TrickplayMoveImagesTaskWorker } from './tasks/trickplay-images-task.js';
import { TrickplayGeneration } from './library/trickplay-generation.js';
import { DisplayPreferencesService } from './users/display-preferences-service.js';
import { StartupService } from './users/startup-service.js';
import { clrTrim } from './metadata/whitespace.js';
import { createConfigurationBinding, namedConfigurationCodec } from './core/plugin-configuration.js';
import { networkConfigurationBaseUrl } from './core/network-configuration.js';
import { identityPathStyle, parseSourceUri } from './storage/uri.js';
import { NetworkService } from './network/network-service.js';
import { NetworkHost } from './network/host.js';
import { OutboundProxyStore } from './network/outbound-proxy.js';
import { failureProperty } from './core/operation-failure.js';
import type { IncomingMessage } from 'node:http';
import type { PostgresDatabase } from './database/postgres.js';
import type { ServerConfigurationValues } from './core/server-configuration-store.js';
import type { ConfigurationValues, NativeEncodingConfiguration, XbmcMetadataConfiguration } from './core/configuration-contract.js';
import type { NativeNetworkConfiguration } from './core/network-configuration.js';
import type { ProductionEnvironment } from './production-target.js';
import type { LifecycleControl } from './system/lifecycle.js';
import { StorageFileSystem } from './storage/files.js';
import type { IdentityAccessMap, IdentityReference } from './storage/identity-mapping.js';
import type { VirtualFileSystem } from './storage/vfs.js';
import type { ProbeExecutionOptions } from './storage/ffprobe.js';
import type { UserSnapshot } from './users/user-contracts.js';
import type { RemuxSource } from './playback/remux.js';
import type { PlaybackStream } from './media-execution/streaming.js';
import type { NativeItemEntity } from './library/native-item-entity.js';
import type { LibraryRootInitialization } from './library/root-initialization.js';

type RuntimeErrorReporter = (error: unknown, detail?: unknown) => unknown;
type RuntimeLibraryOptions = Awaited<ReturnType<typeof loadLibraryOptions>>;
type RuntimeDiscoveryOptions = Omit<NonNullable<ConstructorParameters<typeof AutoDiscoveryService>[0]>, 'serverId' | 'serverName' | 'onError'> & {
  publishedUrl?: string | null;
};
type RuntimeImageOptions = ConstructorParameters<typeof ImageProcessor>[0] & {
  cachePath?: string | null;
  userImagePath?: string | null;
  allowPrivateAddresses?: boolean;
};
type StorageAdmission = { libraryConfig: ReturnType<LibraryConfigurationService['admitOperation']> | null; release(): void };
type RuntimeStorage = Awaited<ReturnType<typeof createConfiguredStorage<StorageAdmission>>>;

export interface RuntimeOptions {
  database: PostgresDatabase;
  configuration: ServerConfigurationValues;
  serverId: string;
  serverName?: string;
  serverVersion?: string;
  networkConfiguration?: ConfigurationValues | null;
  publicAddress?: string | null;
  programDataPath?: string | null;
  configurationDirectoryPath?: string | null;
  dataPath?: string | null;
  metadataPath?: string | null;
  cachePath?: string | null;
  logDirectoryPath?: string | null;
  libraryOptions?: RuntimeLibraryOptions;
  directoryItemResolvers?: NonNullable<ConstructorParameters<typeof DirectoryItemResolverPipeline>[0]>['resolvers'];
  pluginOptions?: ConstructorParameters<typeof PluginHost>[0];
  storageConfiguration?: string | null;
  reserveListeners?: boolean;
  restoreListeners?: { previous?: { host: NetworkHost; serverId: string } };
  environment?: ProductionEnvironment;
  portableMountContract?: unknown;
  importedMarkerReader?: boolean;
  skipperProjection?: boolean;
  vfs?: VirtualFileSystem;
  identityMap?: IdentityAccessMap;
  ignoreIdentityMap?: IdentityAccessMap;
  mediaEncoderOptions?: Pick<ConstructorParameters<typeof MediaEncoder>[0], 'startupFFmpegPath' | 'skipValidation'>;
  probeOptions?: ProbeExecutionOptions;
  extractionOptions?: Partial<ConstructorParameters<typeof ExtractionService>[0]>;
  remuxOptions?: Partial<ConstructorParameters<typeof RemuxService>[0]>;
  hlsOptions?: Partial<ConstructorParameters<typeof HlsService>[0]>;
  imageOptions?: RuntimeImageOptions;
  metadataOptions?: { similarCachePath?: string | null; similarNow?: () => number; metadataConfiguration?: ConfigurationValues };
  onError?: RuntimeErrorReporter;
  autoDiscoveryOptions?: RuntimeDiscoveryOptions;
  onDatabaseOwnershipTransferred?(): void;
  systemLifecycle?: LifecycleControl;
  migration?: import('./http/migration-routes.js').MigrationControl;
}

function absoluteApplicationPath(value: unknown, name: string, api = path) {
  if (value == null) return undefined;
  if (typeof value !== 'string' || !api.isAbsolute(value)) {
    throw new TypeError(`${name} must be an absolute path.`);
  }
  return api.resolve(value);
}

export async function createRuntime(options: RuntimeOptions) {
  if (options === undefined) throw new TypeError('A pooled PostgreSQL database is required.');
  const outboundProxy = new OutboundProxyStore(options.environment);
  try { return await outboundProxy.run(() => buildRuntime(options, outboundProxy)); }
  catch (error) { await outboundProxy.close(); throw error; }
}

async function buildRuntime(options: RuntimeOptions, outboundProxy: OutboundProxyStore) {
  let { database, configuration, serverId, serverName = configuration?.ServerName || 'MediaManager', serverVersion = defaultServerVersion,
  networkConfiguration, publicAddress,
  programDataPath: initialProgramDataPath, configurationDirectoryPath: initialConfigurationDirectoryPath,
  dataPath: initialDataPath, metadataPath: initialMetadataPath, cachePath: initialCachePath, logDirectoryPath: initialLogDirectoryPath,
  libraryOptions, directoryItemResolvers,
  pluginOptions = {}, storageConfiguration, environment, portableMountContract, importedMarkerReader = false, skipperProjection = false,
  vfs: suppliedVfs, identityMap: suppliedIdentityMap, ignoreIdentityMap: suppliedIgnoreIdentityMap = suppliedIdentityMap,
  mediaEncoderOptions = {}, probeOptions, extractionOptions, remuxOptions, hlsOptions, imageOptions = {}, metadataOptions = {}, onError,
    autoDiscoveryOptions, onDatabaseOwnershipTransferred, systemLifecycle } = options;
  const programDataPath = absoluteApplicationPath(initialProgramDataPath, 'programDataPath');
  let configurationDirectoryPath = absoluteApplicationPath(initialConfigurationDirectoryPath, 'configurationDirectoryPath');
  let dataPath = absoluteApplicationPath(initialDataPath, 'dataPath');
  const metadataStyle = identityPathStyle(initialMetadataPath);
  let metadataPath: string | undefined;
  if (metadataStyle === 'uri' && initialMetadataPath != null) {
    parseSourceUri(initialMetadataPath);
    metadataPath = initialMetadataPath;
  } else {
    metadataPath = absoluteApplicationPath(initialMetadataPath, 'metadataPath', metadataStyle === 'windows' ? path.win32 : path.posix);
  }
  let cachePath = absoluteApplicationPath(initialCachePath, 'cachePath');
  let logDirectoryPath = absoluteApplicationPath(initialLogDirectoryPath, 'logDirectoryPath');
  const rollback: (() => unknown)[] = [];
  let cancelMetadata: () => unknown = () => {};
  let cancelViewRefreshes: () => void = () => {};
  let configuredStorage: RuntimeStorage | undefined;
  let closing: Promise<void> | undefined;
  try {
  const store = new DomainStore<PostgresDatabase, PostgresDatabase>(database);
  rollback.push(() => store.close());
  onDatabaseOwnershipTransferred?.();
  const linkedChildren = new PostgresLinkedChildrenStore({ database, relationDatabase: undefined });
  rollback.push(() => linkedChildren.close());
  await linkedChildren.initialize();
  const logger = { error: (error: unknown) => onError?.(error), warn: (error: unknown) => onError?.(error) };
  configurationDirectoryPath ??= programDataPath && path.resolve(programDataPath, '..', 'config');
  await outboundProxy.initialize(configurationDirectoryPath);
  dataPath ??= programDataPath && path.join(programDataPath, 'data');
  metadataPath ??= programDataPath && path.join(programDataPath, 'metadata');
  cachePath ??= programDataPath && path.join(programDataPath, 'cache');
  logDirectoryPath ??= programDataPath && path.resolve(programDataPath, '..', 'log');
  const defaultMetadataPath = programDataPath ? path.join(programDataPath, 'metadata') : metadataPath;
  const configuredMetadataPath = configuration.MetadataPath, configuredCachePath = configuration.CachePath;
  const applicationPaths = { programDataPath, dataPath, configurationDirectoryPath, logDirectoryPath, defaultMetadataPath,
    metadataPath: configuredMetadataPath != null && clrTrim(configuredMetadataPath) ? configuredMetadataPath : defaultMetadataPath,
    cachePath: configuredCachePath != null && clrTrim(configuredCachePath) ? configuredCachePath : cachePath,
    tempPath: programDataPath && path.join(programDataPath, 'cache', 'temp') };
  if (logDirectoryPath) await mkdir(logDirectoryPath, { recursive: true });
  await store.transaction(database => initializeLiveTvState(database, { dataPath, logger }));
  const namedConfiguration = configurationDirectoryPath ? new NamedConfigurationStore({ configurationDirectoryPath, onError,
    loadedConfigurations: networkConfiguration === undefined ? [] : [['network', networkConfiguration]] }) : undefined;
  if (namedConfiguration) {
    rollback.push(() => namedConfiguration.close());
    await namedConfiguration.getConfiguration('network');
    await namedConfiguration.getConfiguration('xbmcmetadata');
  }
  const componentNetworkConfiguration = namedConfiguration ? undefined : networkConfigurationBaseUrl(networkConfiguration ?? defaultConfiguration('network'));
  const getNetworkConfiguration = (): NativeNetworkConfiguration => {
    const current = namedConfiguration ? namedConfiguration.getCurrentConfiguration('network') : componentNetworkConfiguration;
    if (current == null) throw new TypeError(`Cannot read properties of ${current} (reading 'BaseUrl')`);
    return current;
  };
  const baseUrl = getNetworkConfiguration().BaseUrl;
  let application: Awaited<ReturnType<typeof createApplication>>, networkHost: NetworkHost | undefined;
  const network = new NetworkService({ getNetworkConfiguration, namedConfiguration,
    getApplicationHost: () => networkHost, publishedUrl: publicAddress ?? autoDiscoveryOptions?.publishedUrl, logger });
  rollback.push(() => network.close());
  await network.initialize();
  const listenerHost = networkHost = new NetworkHost({ network, getNetworkConfiguration,
    getSystemConfiguration: () => currentConfiguration(), namedConfiguration, onError });
  const restoreListeners = options.restoreListeners;
  rollback.push(() => restoreListeners?.previous?.host === listenerHost ? undefined : listenerHost.close());
  await listenerHost.initialize();
  // An occupied port must fail before plugin defaults or port authorization
  // rewrite files sealed by the migration review. Reuse these sockets at start.
  if (options.reserveListeners) {
    const previous = restoreListeners?.previous;
    if (previous && previous.serverId !== serverId) await previous.host.close();
    await listenerHost.reserve(previous?.serverId === serverId ? previous.host : undefined);
    if (restoreListeners) delete restoreListeners.previous;
  }
  const getSmartApiUrl = (request: IncomingMessage) => network.getSmartApiUrl(request);
  let componentNfoConfiguration: XbmcMetadataConfiguration = defaultConfiguration('xbmcmetadata');
  const nfoBinding = createConfigurationBinding({
    getCurrent: () => namedConfiguration ? namedConfiguration.getCurrentConfiguration('xbmcmetadata') : componentNfoConfiguration,
    save: (value: XbmcMetadataConfiguration) => namedConfiguration
      ? namedConfiguration.saveConfiguration('xbmcmetadata', value) : Promise.resolve(componentNfoConfiguration = value),
    fields: namedConfigurationCodec('xbmcmetadata').fields,
  });
  const nativeSkipper = programDataPath && await hasNativeIntroSkipper(programDataPath);
  const plugins = await PluginHost.open({ programDataPath, configurationDirectoryPath, dataPath,
    get metadataPath() { return applicationPaths.metadataPath; }, get cachePath() { return applicationPaths.cachePath; },
    imageCachePath: imageOptions.cachePath, onError, ...pluginOptions,
    // A disabled native package still owns its persisted provider identity.
    reservedMediaSegmentProviders: [...(pluginOptions.reservedMediaSegmentProviders ?? []),
      ...(importedMarkerReader ? [embyMarkerProviderName] : []),
      ...(nativeSkipper != null || skipperProjection ? [introSkipperProviderName] : [])],
    configurationBindings: new Map([...(pluginOptions.configurationBindings ?? []), ['xbmcmetadata', nfoBinding]]) });
  const openStorage = async () => {
    if (!configuredStorage) {
      const owner = await createConfiguredStorage<StorageAdmission>(storageConfiguration, { plugins, portableMountContract, prepareConfiguration });
      configuredStorage = owner;
      rollback.push(() => owner.close());
    }
    return configuredStorage;
  };
  let pluginsClosed = false;
  const closePlugins = () => {
    if (pluginsClosed) return;
    pluginsClosed = true;
    return plugins.close();
  };
  rollback.push(closePlugins);
  const hasDataPath = (paths: typeof applicationPaths): paths is typeof applicationPaths & { dataPath: string } => Boolean(paths.dataPath);
  const backups = hasDataPath(applicationPaths) ? new SystemBackups({ paths: applicationPaths, openStorage, store, serverId, serverVersion,
    storageConfigurationPath: storageConfiguration ?? defaultStorageConfigurationPath(plugins.directory),
    withRestoreStorage: (definition, operation) => withArchivedStorage(definition, {
      plugins, configurationFile: storageConfiguration ?? defaultStorageConfigurationPath(plugins.directory), portableMountContract,
    }, operation) }) : undefined;
  try { await backups?.restorePending(); }
  catch (error) {
    if (error instanceof BackupRestored && options.reserveListeners && restoreListeners) {
      // The next boot owns these unauthenticated, still gated listeners.
      // All database, plugin and configuration owners must be torn down.
      restoreListeners.previous = { host: listenerHost, serverId };
    }
    throw error;
  }
  const storage = await openStorage();
  // Ensure plugins close before configuredStorage on late construction rollback.
  rollback.push(closePlugins);
  const usesConfiguredStorage = Boolean(storageConfiguration || !suppliedVfs);
  const vfs = usesConfiguredStorage ? storage.vfs : suppliedVfs ?? storage.vfs;
  const identityMap = usesConfiguredStorage ? storage.identityMap : suppliedIdentityMap;
  const ignoreIdentityMap = usesConfiguredStorage ? storage.ignoreIdentityMap : suppliedIgnoreIdentityMap;
  const fileSystem = storage.fileSystem;
  // Configured storage combines metadata overrides with the media mapping.
  // A separately supplied media namespace is absent from that fallback.
  const mediaFiles = !usesConfiguredStorage && identityMap ? new StorageFileSystem({ vfs, identityMap }) : fileSystem;
  if (mediaFiles !== fileSystem) rollback.push(() => mediaFiles.close());
  const metadataVfs=usesConfiguredStorage?storage.metadataVfs:vfs;
  const metadataIdentityMap=usesConfiguredStorage?storage.metadataIdentityMap:identityMap;
  const storageReadiness: { ready: boolean; error: unknown } = { ready: false, error: null };
  const unavailableCodes = new Set<unknown>(['ENOTSUP','not-supported','unmapped-path']);
  const unavailableStorage = (error: unknown) => unavailableCodes.has(failureProperty(error, 'code'));
  const deferUnavailable = async (operation: () => unknown) => {
    try { await operation(); return true; }
    catch (error) { if (!unavailableStorage(error)) throw error; storageReadiness.error=failureProperty(error, 'message'); onError?.(error); return false; }
  };
  const hasServerConfigurationPaths = (paths: typeof applicationPaths): paths is typeof applicationPaths
    & { programDataPath: string; defaultMetadataPath: string } => paths.programDataPath != null && paths.defaultMetadataPath != null;
  const openServerConfiguration = (directory: string) => {
    if (!hasServerConfigurationPaths(applicationPaths)) {
      throw new TypeError('Server configuration persistence requires configuration, shared application paths and an absolute configuration directory.');
    }
    return new ServerConfigurationStore({ configuration, configurationDirectoryPath: directory,
      applicationPaths, metadataFileSystem: fileSystem, onError });
  };
  const configurationStore = configurationDirectoryPath ? openServerConfiguration(configurationDirectoryPath) : undefined;
  const configurationSource = configurationStore ?? { configuration };
  const currentConfiguration = () => configurationSource.configuration;
  if (configurationStore) {
    rollback.push(() => configurationStore.close());
    await deferUnavailable(() => configurationStore.initialize());
  }
  const localization = await createCoreLocalization({ serverCulture: configuration.UICulture || 'en-US' });
  const activities = new ActivityLogManager({ store, localization, onError });
  rollback.push(() => activities.close());
  const isLocalNetwork = (address?: string | null) => network.isInLocalNetwork(address);
  const users = new UserService({ store, serverId, activities, isLocalNetwork, logger: console, getCulture: () => localization.context.culture,
    authenticationProviders: () => plugins.entries('authentication'),
    deleteExtensionState: (session, user) => deleteCrossSourceWatchStates({ client: session.client, controlSchema: database.controlSchema }, user.Id),
    get castReceiverApplications() { return currentConfiguration().CastReceiverApplications ?? []; } });
  const crossSourceWatch = new CrossSourceWatchStore(store);
  const liveTv = new LiveTvService({ users, configurationDirectoryPath, onError });
  rollback.push(() => liveTv.close());
  rollback.push(() => plugins.releaseTunerReaders());
  const startup = new StartupService<NonNullable<Awaited<ReturnType<UserService['getFirstUser']>>>>({
    users, get configuration() { return currentConfiguration(); }, configurationStore, namedConfiguration
  });
  rollback.push(() => startup.close());
  const displayPreferences = new DisplayPreferencesService({ store, onError });
  rollback.push(() => displayPreferences.close());
  // A VFS-only runtime can explicitly own metadata state without a data path.
  const spoolStateRoot = dataPath ?? applicationPaths.metadataPath;
  const spoolRoot = spoolStateRoot && path.join(spoolStateRoot, 'metadata-spool');
  fileSystem.spoolRoot = spoolRoot;
  if (storage.mediaFileSystem) storage.mediaFileSystem.spoolRoot = spoolRoot;
  const bookArchives = new BookArchiveService({ vfs, identityMap,
    spoolPath: programDataPath && path.join(programDataPath, 'cache', 'book-archives') });
  rollback.push(() => bookArchives.close());
  let rootInitialization: Readonly<LibraryRootInitialization> | undefined, libraryScanHost: LibraryScanHost | undefined;
  const mergeCommittedRoot = (current: NativeItemEntity | null | undefined, committed: NativeItemEntity,
    currentFresh?: boolean, committedFresh?: boolean) => {
    if (!current || current.NativeType !== committed.NativeType || !sameId(current.Id, committed.Id)) {
      return { item: committed, fresh: Boolean(committedFresh) };
    }
    current.ParentId = committed.ParentId;
    current.DateLastSaved = committed.DateLastSaved;
    current.Path = committed.Path;
    copyNativeItemRepositoryFrame(current, committed);
    return { item: current, fresh: Boolean(currentFresh || committedFresh) };
  };
  const adoptRootInitialization = (initialized?: Readonly<LibraryRootInitialization> | null) => {
    if (!initialized?.aggregateFolder && !initialized?.playlistsFolder) return;
    if (libraryScanHost) {
      libraryScanHost.adoptRootInitialization(initialized);
      return;
    }
    const aggregate = initialized.aggregateFolder
      ? mergeCommittedRoot(rootInitialization?.aggregateFolder, initialized.aggregateFolder,
        rootInitialization?.freshAggregateFolder, initialized.freshAggregateFolder)
      : { item: rootInitialization?.aggregateFolder ?? null, fresh: Boolean(rootInitialization?.freshAggregateFolder) };
    const playlists = initialized.playlistsFolder
      ? mergeCommittedRoot(rootInitialization?.playlistsFolder, initialized.playlistsFolder,
        rootInitialization?.freshPlaylistsFolder, initialized.freshPlaylistsFolder)
      : { item: rootInitialization?.playlistsFolder ?? null, fresh: Boolean(rootInitialization?.freshPlaylistsFolder) };
    rootInitialization = Object.freeze({ aggregateFolder: aggregate.item, playlistsFolder: playlists.item,
      freshAggregateFolder: aggregate.fresh, freshPlaylistsFolder: playlists.fresh });
  };
  async function prepareMetadataSpool(files: StorageFileSystem) {
    if (!spoolRoot || !spoolStateRoot) return;
    const directory = spoolRoot;
    await files.mkdir(directory, { recursive: true });
    const info = await files.lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new TypeError('Metadata spool storage requires an owned state directory.');
    const root = await files.realpath(spoolStateRoot), actual = await files.realpath(directory), relative = path.relative(root, actual);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      throw new TypeError('Metadata spool storage must remain within its owned state root.');
    }
  }
  async function prepareConfiguration(files: StorageFileSystem) {
    // A playlist transaction can hold the database writer until handover.
    // Prepare the actual candidate directories without taking that writer.
    try {
      await prepareLibraryRootDirectories(files, programDataPath, dataPath);
      await prepareMetadataSpool(files);
    } catch (error) { if (!unavailableStorage(error)) throw error; }
  }
  const initializeStorageRoots = async () => {
    await initializeLibraryRoot({ fileSystem, store, programDataPath, dataPath, metadataPath: applicationPaths.metadataPath, configuration: currentConfiguration(),
      onCommitted: adoptRootInitialization });
    await prepareMetadataSpool(fileSystem);
  };
  storageReadiness.ready = await deferUnavailable(initializeStorageRoots);
  const libraryOptionsStore = programDataPath ? new LibraryOptionsStore({ fileSystem, programDataPath, dataPath,
    get metadataPath() { return applicationPaths.metadataPath; },
    ...(libraryOptions && { optionsById: libraryOptions }), onError }) : undefined;
  if (libraryOptionsStore) rollback.push(() => libraryOptionsStore.close());
  if (!libraryOptions) {
    await deferUnavailable(async () => { libraryOptions = await loadLibraryOptions(database, { fileSystem, programDataPath, dataPath, metadataPath: applicationPaths.metadataPath, onError, optionsStore: libraryOptionsStore }); });
    libraryOptions ??= libraryOptionsStore?.optionsById ?? new Map();
  }
  const expandPath = programDataPath ? createVirtualPathExpander({ programDataPath, dataPath,
    get metadataPath() { return applicationPaths.metadataPath; } }) : undefined;
  const registry = new MetadataRegistry();
  await plugins.bind('metadata', (extension, _id, admission) => {
    registry.register(extension, admission?.isAdmitted);
    return () => registry.unregister(extension.id);
  });
  const library = new LibraryService({ fileSystem, store, linkedChildren, serverId, programDataPath, dataPath,
    readProjectedSegmentFlags: skipperProjection ? readProjectedSegmentFlags : undefined,
    get metadataPath() { return applicationPaths.metadataPath; }, get configuration() { return currentConfiguration(); }, libraryOptions, localization, liveTv, expandPath, logger, onError, externalUrlRegistry: registry });
  rollback.push(() => library.close());
  const channels = new ChannelService({ plugins, library, users, getMetadata: () => metadata,
    get cachePath() { return applicationPaths.cachePath; }, onError });
  library.channels = channels;
  rollback.push(() => channels.close());
  const playlists = programDataPath && dataPath
    ? new PlaylistService({ fileSystem, store, library, registry, linkedChildren, spoolRoot, programDataPath, dataPath, get configuration() { return currentConfiguration(); }, vfs, identityMap, onError,
      preflightExternalSave: async playlist => {
        const updates = metadataUpdates;
        if (loadContext && updates) await loadContext.withContext(playlist.Id, {},
          loaded => updates.preflightMetadataSavers(loaded, 16));
      },
      updateExternalRepository: (playlist, changes) => {
        if (!loadContext) throw new TypeError("Cannot read properties of undefined (reading 'withContext')");
        return loadContext.withContext(playlist.Id, { includeChildren: false }, async loaded => {
          const item = loaded.item;
          if (item.Path !== playlist.Path) throw Object.assign(new Error('The playlist path changed before saving.'), { status: 409 });
          if (changes.name !== undefined) item.Name = changes.name;
          if (changes.shares !== undefined) item.Shares = changes.shares;
          if (changes.openAccess !== undefined) item.OpenAccess = changes.openAccess;
          if (changes.ownerUserId !== undefined) item.OwnerUserId = changes.ownerUserId;
          if (changes.links !== undefined) {
            publishNativeItemLinks(item, linkedChildren.retain(changes.links));
            await linkedChildren.flushReleases();
          }
          if (changes.mediaAdded) item.DateLastMediaAdded = new Date().toISOString();
          if (!metadataUpdates) throw new TypeError("Cannot read properties of undefined (reading 'update')");
          await metadataUpdates.update(loaded, { Item: item }, 16);
        });
      },
      queueExternalRefresh: playlist => {
        const ready = store.currentOperationCompletion();
        return store.runDetached(() => metadata?.queue(playlist.Id, { ForceSave: true }, 0, { ready }));
      } })
    : undefined;
  if (playlists) rollback.push(() => playlists.close());
  const userData = new UserDataService({ store, library, users, get configuration() { return currentConfiguration(); },
    async resumeOptions(item) {
      const configured = library.options.libraryOptions;
      if (!configured) return;
      const settings = configured instanceof Map ? configured.values() : Object.values(configured);
      for (const options of settings) {
        if (resumeFields.some(key => options?.[key] != null)) return resumeOverrides(await itemLibraryOptions(library, item));
      }
    },
  });
  const sessions = new SessionService({ store, library, userData, users, activities, serverId, get configuration() { return currentConfiguration(); }, onError });
  rollback.push(() => sessions.close());
  const stopObservingPackages = plugins.catalog.subscribe(async event => {
    // The native update event has an activity entry but no installation
    // completion notification. All package messages are administrator-only.
    await Promise.all([activities.packageEvent(event), event.type === 'PluginUpdateInstalled'
      ? undefined : sessions.sendMessageToAdminSessions(event.type, event.data)]);
  });
  rollback.push(stopObservingPackages);
  const stopObservingPlayback = observePlayback(sessions, () => plugins.entries('playbackObserver'), logger.warn);
  rollback.push(stopObservingPlayback);
  const liveTvTimers = new LiveTvTimersService({ store, serverId, liveTv, users, sessions, dataPath, onError,
    loadProgramDtos: (_database, ids, signal) => library.loadLiveTvTimerProgramDtos(ids, signal),
    loadProgram: (id, signal) => library.loadLiveTvTimerProgram(id, signal),
    resolveRecordingTimer: (dto, options) => library.resolveRecordingTimer(dto, options),
    loadRecordingPrograms: (ids, signal) => library.loadRecordingPrograms(ids, signal),
    visitRecordingSeriesPrograms: (series, now, options, visit) => library.visitRecordingSeriesPrograms(series, now, options, visit) });
  rollback.push(() => liveTvTimers.close());
  const syncPlay = new SyncPlayService<UserSnapshot>({ sessions, users, library, onError });
  rollback.push(() => syncPlay.close());
  const devices = new DeviceService({ store, users, sessions, onTokenRevoked: token => authentication.notifyTokenRevoked(token) });
  const refreshes = new ProviderRefreshService({ onError });
  const classifyIso = (candidate: { accessPath: string; entry: { version?: string | null } }, { signal }: { signal?: AbortSignal } = {}) => detectUdfDiscType(vfs, candidate.accessPath,
    { signal, version: candidate.entry.version });
  const resolverPipeline = vfs && identityMap && programDataPath ? liveDirectoryItemResolvers({
    resolvers: directoryItemResolvers ?? [createPlaylistItemResolver(), createBoxSetItemResolver(),
      createPhotoItemResolver(), createPhotoAlbumResolver(),
      createTvItemResolver({ localization, classifyIso, logger }), createAudioItemResolver(),
      createVideoFileResolver({ localization, classifyIso, logger }),
      createAudioBookItemResolver()],
    programDataPath,
    get configuration() { return currentConfiguration(); },
    onError
  }, () => plugins.entries('itemResolver')) : undefined;
  const authentication = new AuthenticationService<PostgresDatabase, UserSnapshot, ReturnType<UserService['getUserDto']>>({
    store, users, sessions, activities, serverId, serverName, serverVersion,
    // Both supported client protocols remain available independently of the
    // source server's switch for its older authorization transports.
    isLocalNetwork, enableLegacyAuthorization: true });
  Object.defineProperty(authentication, 'serverName', { get: () => serverFriendlyName(currentConfiguration(), serverName) });
  const apiKeys = new ApiKeyService({ store });
  rollback.push(() => apiKeys.close());
  authentication.syncPlay = syncPlay;
  const quickConnect = new QuickConnectService({ get configuration() { return currentConfiguration(); }, authentication });
  rollback.push(() => quickConnect.close());
  const passwordResets = new PasswordResetService<NonNullable<Awaited<ReturnType<UserService['getUserByName']>>>>({
    users, programDataPath, extensions: () => plugins.entries('passwordReset'),
    revokeSessions: userId => authentication.revokeUserTokens(userId),
  });
  rollback.push(() => passwordResets.close());
  if (namedConfiguration) {
    await namedConfiguration.getConfiguration('encoding');
    await namedConfiguration.getConfiguration('metadata');
  }
  const encodingDefaults = defaultConfiguration('encoding'), metadataDefaults = defaultConfiguration('metadata');
  const getEncodingOptions = () => {
    const current = namedConfiguration ? namedConfiguration.getCurrentConfiguration('encoding') : encodingDefaults;
    if (current === null) throw new TypeError('Native encoding configuration requires a value.');
    return current;
  };
  const getMetadataConfiguration = () => namedConfiguration ? namedConfiguration.getCurrentConfiguration('metadata') : metadataDefaults;
  const mediaEncoder = new MediaEncoder<NativeEncodingConfiguration>({ ...mediaEncoderOptions, environment, getEncodingOptions,
    saveEncodingOptions: async options => { if (namedConfiguration) await namedConfiguration.saveConfiguration('encoding', options); }, onError });
  rollback.push(() => mediaEncoder.close());
  const encodingPaths = new EncodingPaths({ applicationPaths, getEncodingOptions });
  const getTranscodeDirectory = async () => {
    const directory = await encodingPaths.getTranscodePath();
    if (directory === null) {
      throw Object.assign(new TypeError('The "paths[0]" argument must be of type string. Received null'), { code: 'ERR_INVALID_ARG_TYPE' });
    }
    return directory;
  };
  const fallbackFonts = new FallbackFonts({ fileSystem, getEncodingOptions, localization });
  rollback.push(() => fallbackFonts.close());
  const externalData = new ExternalDataManager({ fileSystem, store, vfs, identityMap: metadataIdentityMap, mediaIdentityMap: identityMap, dataPath,
    get metadataPath() { return applicationPaths.metadataPath; }, logger });
  const probe = vfs && identityMap ? new ProbeService({ store, vfs, identityMap, openBookArchive: bookArchives.openArchive, mediaEncoder, probeOptions, localization, library, externalData }) : undefined;
  if (probe) rollback.push(() => probe.close());
  const extraction = probe ? new ExtractionService({ vfs, bridge:probe.bridge, ...extractionOptions, mediaEncoder, getEncodingOptions,
    subtitleCache: new SubtitleCache({ fileSystem, dataPath, onError,
      sourceBinding: usesConfiguredStorage ? storage.sourceBinding : undefined,
      initialSourceBinding: usesConfiguredStorage ? identity => storage.initialSourceBinding(identity,
        nativePathWithin(identity, applicationPaths.metadataPath)) : undefined }) }) : undefined;
  if (extraction) rollback.push(() => extraction.close());
  const sidecarIdentityMap = identityMap && metadataIdentityMap && { resolve(binding: IdentityReference) {
    const mapping = nativePathWithin(binding.identityPath, applicationPaths.metadataPath) ? metadataIdentityMap : identityMap;
    return mapping.resolve(binding);
  } };
  const subtitleBurn = extraction && sidecarIdentityMap
    ? new SubtitleBurnSource<RemuxSource, PlaybackStream>({ vfs, identityMap: sidecarIdentityMap, extraction }) : undefined;
  const remux = probe ? new RemuxService({ vfs, bridge:probe.bridge, identityMap: sidecarIdentityMap, onError,
    getCacheDirectory: () => applicationPaths.cachePath || getEncodingOptions().TranscodingTempPath
      ? getTranscodeDirectory() : tmpdir(),
    ...remuxOptions, mediaEncoder, subtitleBurn }) : undefined;
  if (remux) rollback.push(() => remux.close());
  const tunerPrivateOrigins = (hostType?: string | null) => plugins.entries('tuner')
    .filter(provider => !hostType || provider.type.toLowerCase() === hostType.toLowerCase())
    .flatMap(provider => provider.allowedPrivateOrigins ?? []);
  const tunerHttpOrigins = async (hostId?: string | null) => configuredTunerOrigins(await liveTv.getConfiguration(), hostId, tunerPrivateOrigins);
  const hls = probe ? new HlsService({ vfs, bridge: probe.bridge, remux, onError, ...hlsOptions,
    mediaEncoder, getEncodingOptions, getCacheDirectory: getTranscodeDirectory, tunerHttpOrigins,
    onEventStop: (liveStreamId, playSessionId, userId, deviceId) => sessions.closeLiveStreamIfNeeded(liveStreamId, playSessionId,
      { userId: userId ?? null, session: { deviceId, playSessionId } }) }) : undefined;
  if (hls) rollback.push(() => hls.close());
  sessions.playbackJobs = remux?.jobs;
  let liveTvMediaSources: LiveTvMediaSources | undefined, liveStreams: LiveStreamsService | undefined, liveStreamProbe: LiveStreamProbe | undefined;
  const playback = new PlaybackService({ library, vfs, identityMap, sidecarIdentityMap, sessions, activities, get configuration() { return currentConfiguration(); }, getEncodingOptions, getNetworkConfiguration, getSmartApiUrl, serverVersion, isLocalNetwork, probe, extraction, remux, hls,
    getStreamProxy: storage.getStreamProxy, getMatroskaProxy: storage.getMatroskaProxy,
    getMatroskaRelayBase: host => network.getPeerApiUrl(host, address => listenerHost.getListeningApiUrl(address)),
    getLiveTvMediaSources: () => liveTvMediaSources, getLiveStreams: () => liveStreams });
  const chapterImages = probe && applicationPaths.metadataPath && new ChapterImages({ playback, probe, fileSystem, applicationPaths,
    getConfiguration: currentConfiguration, onError });
  if (chapterImages) probe.chapterImages = chapterImages;
  const trickplay = probe && dataPath && new TrickplayGeneration({ playback, probe, fileSystem, previewMediaFiles: mediaFiles,
    getConfiguration: currentConfiguration, onError });
  if (trickplay) rollback.push(() => trickplay.close());
  rollback.push(() => { playback.beginClose(); return playback.drainSubtitlePreparations(); });
  const { cachePath: imageCachePath, ...imageProcessorOptions } = imageOptions;
  const imageLimit = currentConfiguration().ParallelImageEncodingLimit ?? 0;
  const imageProcessor = new ImageProcessor({ fileSystem,
    parallelLimit: imageLimit > 0 ? imageLimit : availableParallelism(),
    withStorageGeneration: storage.withGeneration,
    get storageCacheKey() { return storage.configurationHash; },
    get cachePath() { return imageCachePath ?? (applicationPaths.cachePath && path.join(applicationPaths.cachePath, 'images')); },
    logger, ...imageProcessorOptions });
  rollback.push(() => imageProcessor.close());
  const splashscreen = dataPath ? new SplashscreenImageGenerator({ dataPath, logger,
    assets: new MetadataImageAssets({ fileSystem, vfs, identityMap:metadataIdentityMap, get metadataPath() { return applicationPaths.metadataPath; },
      stateRoots: [dataPath, ...(programDataPath ? [path.join(programDataPath, 'cache')] : [])] }) }) : undefined;
  if (splashscreen) rollback.push(() => splashscreen.close());
  let liveTvSources: LiveTvSourcesService | undefined;
  const metadataImages = new MetadataImages({
    processor: imageProcessor, logger,
    allowPrivateAddresses: imageOptions.allowPrivateAddresses === true,
    validateProviderImageBytes: true,
    resolveArtwork: url => liveTvSources?.resolveArtwork(url),
  });
  const similarItems = new SimilarItemsManager({ fileSystem, extensions: () => plugins.entries('similar'),
    get cachePath() { return metadataOptions.similarCachePath ?? applicationPaths.cachePath; },
    logger, now: metadataOptions.similarNow });
  library.similarItems = similarItems;
  library.searchProviders = () => plugins.entries('search');
  const ignoreRule = vfs && identityMap ? new DotIgnoreRule({ vfs, identityMap: ignoreIdentityMap,
    getLibraryRoots: () => library.configuration?.getLibraryRootPaths() ?? [] }) : undefined;
  type RuntimeMetadataLoader = ReturnType<typeof createMetadataContextLoader>;
  let loadContext: RuntimeMetadataLoader | undefined;
  let metadata: (MetadataRefreshHost<RuntimeMetadataLoader, MetadataRegistry> & { saver: MetadataSaveHost }) | undefined;
  let metadataUpdates: MetadataUpdateHost | undefined;
  let resolvedItemLifecycle: ResolvedItemLifecycleHost | undefined;
  let itemCreation: ItemCreationService | undefined;
  let seriesLifecycle: SeriesMetadataLifecycleHost | undefined;
  // Native instance items (including managed playlists) still have metadata
  // and deletion lifecycles before any media storage is configured. The
  // context loader separately requires VFS mappings for media-side items.
  if (programDataPath || vfs && identityMap) {
    loadContext = createMetadataContextLoader({ fileSystem, store, library, linkedChildren, spoolRoot, vfs, identityMap, metadataIdentityMap, get configuration() { return currentConfiguration(); }, contextExtensions: () => plugins.entries('context'),
      get metadataConfiguration() { return metadataOptions.metadataConfiguration ?? getMetadataConfiguration(); }, ignoreRule, externalData, logger });
    if (probe) probe.loadContext = loadContext;
    const creation = itemCreation = new ItemCreationService({ store, library, loadContext, linkedChildren });
    library.itemCreation = creation;
    rollback.push(() => creation.close());
    const saver = new MetadataSaveHost({ registry, loadContext, store, logger });
    saver.start(userData);
    rollback.push(() => saver.dispose());
    metadataUpdates = new MetadataUpdateHost({ registry, store, images: metadataImages, library, logger });
    resolvedItemLifecycle = new ResolvedItemLifecycleHost({ store, loadContext, updates: metadataUpdates, images: metadataImages });
    if (probe) probe.updates = metadataUpdates;
    const metadataNow = () => new Date().toISOString();
    seriesLifecycle = new SeriesMetadataLifecycleHost({ store, loadContext, updates: metadataUpdates, externalData,
      itemCreation: creation, refresh: (reference, options) => {
        if (!metadata) throw new TypeError("Cannot read properties of undefined (reading 'refresh')");
        return metadata.refresh(reference, options);
      }, logger, now: metadataNow });
    const refresh = new MetadataRefreshHost({ registry, loadContext, store, linkedChildren, vfs, logger, userData, probe, externalData, trickplay: trickplay || undefined,
      images: metadataImages, localImages: () => plugins.entries('localImage'), updates: metadataUpdates, seriesLifecycle, now: metadataNow });
    playback.metadata = refresh;
    cancelMetadata = () => refresh.cancel();
    rollback.push(async () => { await bookArchives.close(); await refresh.close(); });
    rollback.push(() => saver.stop());
    metadata = Object.assign(refresh, { saver });
  }
  library.itemCreation = itemCreation;
  const metadataOwners = metadata && loadContext && itemCreation && metadataUpdates && resolvedItemLifecycle
    ? { metadata, loadContext, itemCreation, metadataUpdates, resolvedItemLifecycle } : undefined;
  const introProviders = new IntroProviderManager({ extensions: () => plugins.entries('intro'), logger,
    getItem: async (id: unknown) => {
      const normalized = guid(id);
      if (!nonemptyId(normalized)) throw libraryError(400, "Guid can't be empty (Parameter 'id')");
      if (itemCreation) return itemCreation.getItemById(normalized);
      try { return await library.getItemRecord(normalized); }
      catch (error) {
        if (error == null) throw new TypeError(`Cannot read properties of ${error} (reading 'status')`);
        if (failureProperty(error, 'status') === 404) return null;
        throw error;
      }
    },
    resolvePath: resolverPipeline && identityMap && ignoreRule && programDataPath ? createIntroPathResolver({ vfs, identityMap, ignoreRule, resolverPipeline,
      applicationRootPath: path.join(programDataPath, 'root') }) : async () => null,
  });
  library.introProviders = introProviders;
  rollback.push(() => introProviders.close());
  const linkedChildReferences = metadataOwners
    ? new LinkedChildReferenceService<Awaited<ReturnType<RuntimeMetadataLoader>>>({ store,
      itemCreation: metadataOwners.itemCreation, loadContext: metadataOwners.loadContext, updates: metadataOwners.metadataUpdates })
    : undefined;
  const libraryTaskScheduler = metadataOwners ? new LibraryTaskScheduler<NativeItemEntity>({ get configuration() { return currentConfiguration(); },
    captureWorker: operation => metadataOwners.metadata.bindShutdownDrain(operation),
    runWorker: operation => store.runDetached(() => metadataOwners.loadContext.withDetachedScope(operation)), onError }) : undefined;
  if (libraryTaskScheduler) rollback.push(() => libraryTaskScheduler.close());
  const metadataScanner = metadataOwners && libraryTaskScheduler
    ? new LibraryMetadataScanService({ library, metadata: metadataOwners.metadata, logger, scheduler: libraryTaskScheduler }) : undefined;
  const folderValidation = metadataOwners && resolverPipeline ? new FolderValidationService({ store, library, itemCreation: metadataOwners.itemCreation,
    resolvedItemLifecycle: metadataOwners.resolvedItemLifecycle, vfs, identityMap, ignoreRule, resolverPipeline, loadContext: metadataOwners.loadContext, programDataPath, configurationDirectoryPath,
    get metadataConfiguration() { return metadataOptions.metadataConfiguration ?? getMetadataConfiguration(); }, get configuration() { return currentConfiguration(); }, refreshes,
    linkedChildReferences, metadataScanner, scheduler: libraryTaskScheduler, onError }) : undefined;
  library.folderValidation = folderValidation;
  const itemDeletion = metadataOwners && linkedChildReferences ? new ItemDeletionService({ store, library,
    loadContext: metadataOwners.loadContext, itemCreation: metadataOwners.itemCreation,
    updates: metadataOwners.metadataUpdates, externalData, linkedChildReferences, vfs, metadataVfs, identityMap, withStorageGeneration: storage.withGeneration,
    channelManager: channels, logger }) : undefined;
  library.itemDeletion = itemDeletion;
  const unsafeItemDeletion = itemCreation ? new UnsafeItemDeletionService({ store, library, itemCreation,
    externalData, vfs, identityMap, metadataIdentityMap, withStorageGeneration: storage.withGeneration, logger }) : undefined;
  library.unsafeItemDeletion = unsafeItemDeletion;
  const topLevelValidation = itemCreation && loadContext ? new TopLevelFolderValidationService({ library, itemCreation, loadContext,
    metadataScanner, get metadataConfiguration() { return metadataOptions.metadataConfiguration ?? getMetadataConfiguration(); },
    get configuration() { return currentConfiguration(); }, optionsStore: libraryOptionsStore }) : undefined;
  libraryScanHost = topLevelValidation ? new LibraryScanHost({ store, library, itemCreation, metadataScanner,
    topLevelValidation, ignoreRule, rootInitialization }) : undefined;
  rootInitialization = undefined;
  library.rootHost = libraryScanHost;
  if (libraryScanHost) {
    const host = libraryScanHost;
    rollback.push(() => host.close());
  }
  const musicGenresPostScanTask = itemCreation && metadataScanner
    ? new MusicGenresPostScanTask({ store, library, metadataScanner, logger }) : undefined;
  const artistsPostScanTask = itemCreation && metadataScanner
    ? new ArtistsPostScanTask({ store, library, linkedChildren, metadataScanner, logger }) : undefined;
  const genresPostScanTask = itemCreation && metadataScanner
    ? new GenresPostScanTask({ store, library, metadataScanner, logger }) : undefined;
  const studiosPostScanTask = itemCreation && metadataScanner
    ? new StudiosPostScanTask({ store, library, metadataScanner, logger }) : undefined;
  const collectionPosterVerifyPostScanTask = libraryScanHost && metadataScanner
    ? new CollectionPosterVerifyPostScanTask({ host: libraryScanHost, metadataScanner, logger }) : undefined;
  const cleanDatabasePostScanTask = itemCreation && itemDeletion
    ? new CleanDatabasePostScanTask({ store, library, itemCreation, itemDeletion, externalData, vfs, identityMap, logger }) : undefined;
  const splashscreenPostScanTask = splashscreen ? new SplashscreenPostScanTask({ library, imageGenerator: splashscreen, logger }) : undefined;
  // Runtimes without application paths have no persistent AggregateFolder.
  // Their query/session services remain usable without directory monitoring.
  let libraryMonitorHost: LibraryMonitorHost | undefined;
  let libraryMonitor: LibraryDirectoryMonitor | undefined;
  let libraryScanLifecycle: LibraryScanLifecycle<NativeItemEntity> | undefined;
  if (programDataPath && libraryScanHost && ignoreRule && metadataOwners && metadataScanner) {
    const { metadata, loadContext, itemCreation, metadataUpdates } = metadataOwners;
    const host = libraryMonitorHost = new LibraryMonitorHost({ store, library, itemCreation,
      scanHost: libraryScanHost, metadata, metadataScanner, fileSystem, vfs, identityMap,
      scheduler: libraryTaskScheduler, logger });
    const monitor = libraryMonitor = new LibraryDirectoryMonitor({ host,
      get configuration() { return currentConfiguration(); }, ignoreRule, logger,
      runBackground: operation => store.runDetached(() => loadContext.withDetachedScope(operation)) });
    rollback.push(() => monitor.close());
    metadata.queuedRefresh = (reference, options) => store.runDetached(() => loadContext.withDetachedScope(
      () => host.refreshQueuedItem(reference, options)));
    metadata.runQueuedBatch = (operation, options) => store.runDetached(() => loadContext.withDetachedScope(
      () => host.runQueuedBatch(operation, options)));
    metadata.saver.monitor = monitor;
    metadataUpdates.monitor = monitor;
    metadataImages.monitor = monitor;
    libraryScanLifecycle = new LibraryScanLifecycle({ host: libraryScanHost, monitor, logger,
      postScanTasks: [splashscreenPostScanTask, artistsPostScanTask, collectionPosterVerifyPostScanTask, genresPostScanTask,
        musicGenresPostScanTask, studiosPostScanTask, cleanDatabasePostScanTask, new RefreshDatabaseStatisticsPostScanTask(store)] });
  }
  const libraryScanner = libraryScanLifecycle ? new LibraryScanService({ lifecycle: libraryScanLifecycle, onError }) : undefined;
  if (libraryScanner) rollback.push(() => libraryScanner.close());
  const tasks = new ScheduledTaskManager({ scanner: libraryScanner, localization, onError, programDataPath, configurationDirectoryPath, dataPath });
  rollback.push(() => tasks.close());
  const hasCachePath = (paths: typeof applicationPaths): paths is typeof applicationPaths & { cachePath: string } => Boolean(paths.cachePath);
  await tasks.register({ create: options => new CleanupUserDataTaskWorker({ ...options, databaseStore: store }) });
  await tasks.register({ create: options => new MediaSegmentExtractionTaskWorker({ ...options, providers: () => plugins.entries('mediaSegment') }) });
  await tasks.register({ create: options => new RefreshChannelsTaskWorker({ ...options, channels }) });
  await tasks.register({ create: options => new PluginUpdateTaskWorker({ ...options, plugins, serverVersion,
    repositories: () => currentConfiguration().PluginRepositories }) });
  await tasks.register({ create: options => new CleanActivityLogTaskWorker({ ...options, activities, getConfiguration: currentConfiguration }) });
  await tasks.register({ create: options => new DeleteCacheFilesTaskWorker({ ...options, applicationPaths, fileSystem,
    withStorageGeneration: storage.withGeneration }) });
  await tasks.register({ create: options => new CleanLogFilesTaskWorker({ ...options, applicationPaths, getConfiguration: currentConfiguration }) });
  if (applicationPaths.cachePath) await tasks.register({ create: options => new DeleteTranscodeFilesTaskWorker({ ...options, encodingPaths }) });
  if (metadataScanner && libraryScanLifecycle) await tasks.register({ create: options => new RefreshPeopleTaskWorker({
    ...options, store, library, lifecycle: libraryScanLifecycle, metadataScanner, logger }) });
  if (probe) {
    await tasks.register({ create: options => new KeyframeExtractionTaskWorker({ ...options, playback }) });
    await tasks.register({ create: options => new AudioNormalizationTaskWorker({ ...options, playback, probe }) });
    if (chapterImages && hasCachePath(applicationPaths)) await tasks.register({ create: options => new ChapterImagesTaskWorker({ ...options,
      chapterImages, store, fileSystem, historyPath: () => path.join(applicationPaths.cachePath, 'chapter-failures.txt') }) });
    if (trickplay) {
      await tasks.register({ create: options => new TrickplayImagesTaskWorker({ ...options, trickplay, store }) });
      await tasks.register({ create: options => new TrickplayMoveImagesTaskWorker({ ...options, trickplay, store }) });
    }
  }
  await plugins.bind('task', (extension, _id, admission) => tasks.register(extension, admission));
  const libraryContext = loadContext, libraryMetadata = metadata;
  const libraryConfiguration = libraryScanLifecycle && libraryOptionsStore && programDataPath && libraryMonitor && libraryScanHost
    && libraryContext && libraryMetadata ? new LibraryConfigurationService({ fileSystem, users,
    programDataPath, optionsStore: libraryOptionsStore, get configuration() { return currentConfiguration(); }, configurationStore,
    mediaAssets: new MetadataImageAssets({ fileSystem, vfs, identityMap, get metadataPath() { return applicationPaths.metadataPath; },
      stateRoots: dataPath ? [dataPath] : [] }),
    lifecycle: libraryScanLifecycle, monitor: libraryMonitor, host: libraryScanHost, refreshes,
    invalidateDirectory: () => ignoreRule?.clearDirectoryCache(),
    refreshQueue: () => libraryMetadata.getRefreshQueue(),
    admitMetadataDrain: () => libraryMetadata.admitShutdownDrain(),
    runBackground: operation => store.runDetached(() => libraryContext.withDetachedScope(operation)),
    queueLibraryScan: () => tasks.queueScheduled(refreshLibraryTaskId), onError
  }) : undefined;
  if (libraryConfiguration) { rollback.push(() => libraryConfiguration.close()); await deferUnavailable(()=>libraryConfiguration.initialize()); }
  library.configuration = libraryConfiguration;
  const liveTvRecordingFolders = libraryConfiguration && dataPath && libraryContext ? new LiveTvRecordingFolders({ liveTv, libraryConfiguration,
    mediaAssets: libraryConfiguration.mediaAssets, dataPath,
    onLocations: roots => ignoreRule?.setRecordingRoots(roots),
    runBackground: operation => store.runDetached(() => libraryContext.withDetachedScope(operation)),
    queueLibraryScan: () => { void tasks.queueScheduled(refreshLibraryTaskId).catch(onError); }, onError
  }) : undefined;
  const liveTvRecordings = dataPath ? new LiveTvRecordingsService({ liveTv, library, dataPath,
    mediaAssets: libraryConfiguration?.mediaAssets
      ?? new MetadataImageAssets({ fileSystem, vfs, identityMap, get metadataPath() { return applicationPaths.metadataPath; }, stateRoots: [dataPath] }) }) : undefined;
  if (liveTvRecordingFolders) rollback.push(() => liveTvRecordingFolders.close());
  liveTvRecordingFolders?.start();
  let liveTvTuners: LiveTvTunerService | undefined, liveTvGuideImages: LiveTvGuideImages | undefined,
    liveTvGuide: LiveTvGuideService | undefined, liveTvManagement: LiveTvChannelManagement | undefined,
    guideTaskConfiguration: ReturnType<LiveTvService['admitRead']> | undefined, liveTvDvr: LiveTvDvr | undefined;
  const hasItemCreation = (service: LibraryService): service is LibraryService & { itemCreation: ItemCreationService } =>
    service.itemCreation !== undefined;
  if (liveTvRecordingFolders && hasCachePath(applicationPaths) && libraryContext && itemCreation && hasItemCreation(library)
    && itemDeletion && metadataScanner && metadataUpdates) {
    const sources = liveTvSources = new LiveTvSourcesService({ liveTv, plugins, onError,
      guidePreferences: guidePreferences(store),
      getCulture: () => localization.context.culture,
      refreshGuide: () => { void tasks.cancelIfRunningAndQueue(refreshGuideTaskId).catch(error => {
        if (failureProperty(error, 'code') !== 'cancelled') onError?.(error);
      }); } });
    rollback.push(() => sources.close());
    const tuners: LiveTvTunerService = liveTvTuners = new LiveTvTunerService({ plugins, sources, liveTv, onError,
      isDisabled: (external, signal) => store.run(db => channelDisabled(db, idKey(guideChannelId(tuners.name, external))), { signal }) });
    liveTvManagement = new LiveTvChannelManagement({ store, serverId, tuners, sources });
    rollback.push(() => tuners.close());
    const mediaSources = liveTvMediaSources = new LiveTvMediaSources({ tuners, library, onError,
      getRecording: item => {
        const input = liveTvDvr?.recordingInput(item);
        return input && liveStreamProbe ? { input, probe: liveStreamProbe } : undefined;
      },
      getLocalApiUrl: () => listenerHost.getListeningApiUrl('127.0.0.1') });
    rollback.push(() => mediaSources.close());
    const liveProbe = liveStreamProbe = new LiveStreamProbe({ get cachePath() { return applicationPaths.cachePath; }, mediaEncoder, probeOptions, onError,
      tunerHttpOrigins,
      probeFile: async (source, options) => {
        if (!probe) throw libraryError(503, 'Mapped live media probing is unavailable.');
        const location = playback.accessPath({ Id: source.Id, Path: source.Path }, source.Path, false);
        const result = await probeRaw(probe.bridge, location, options);
        if (result === undefined) throw new TypeError("Cannot read properties of undefined (reading 'raw')");
        const information = normalizeProbe(result.raw, { path: source.Path, protocol: source.Protocol, videoType: source.VideoType ?? null, isAudio: false });
        for (const stream of information.MediaStreams) localizeMediaStream(stream, { culture: 'en-US' });
        return information;
      } });
    rollback.push(() => liveProbe.close());
    const streams = liveStreams = new LiveStreamsService({ tuners, library, probe: liveProbe, onError,
      onStreamClosed: id => sessions.clearLiveStreamMappings(id),
      getRetainedDirectory: () => applicationPaths.cachePath && path.join(applicationPaths.cachePath, 'livetv'),
      getLocalApiUrl: () => listenerHost.getListeningApiUrl() });
    rollback.push(() => streams.close());
    sessions.liveStreams = streams;
    sessions.recordingSources = mediaSources;
    if (dataPath && fileSystem && liveTvRecordingFolders) {
      const dvr = liveTvDvr = new LiveTvDvr({ timers: liveTvTimers, library, dataPath, fileSystem, mediaEncoder, liveStreams: streams, onError,
        tunerPrivateOrigins,
        searchSeries: (searchInfo, signal) => remoteMetadataSearch('Series', { SearchInfo: searchInfo },
          { library, metadata, configuration: currentConfiguration(), signal }),
        mediaFileSystem: storage.mediaFileSystem,
        retainStorage: storage.retainGeneration,
        configuration: liveTv.admitRead(), mediaSources, folders: liveTvRecordingFolders, monitor: libraryMonitor,
        runBackground: operation => store.runDetached(() => libraryContext.withDetachedScope(operation)),
        saveAssets: options => saveRecordingAssets({ ...options, library, onError,
          recordingNfo: plugins.entries('recordingNfo'),
          downloadImage: (url, signal) => metadataImages.download(url, signal) }),
        queueRecordingRefresh: (filename, ready) => libraryMonitorHost?.recordingStarted(filename, ready),
        recordingChanged: (id, active) => liveTvTimers.recordingChanged(id, active),
        queueLibraryScan: () => { void tasks.queueScheduled(refreshLibraryTaskId).catch(onError); } });
      liveTvTimers.dvr = dvr;
      // Scheduled metadata tasks also consume mapped rows directly, before
      // LibraryService has expanded the native virtual path.
      library.options.isActiveRecording = item => dvr.isActiveRecording(library.options.expandPath?.(item.Path) ?? item.Path);
      library.options.activeRecordingInfo = item => dvr.activeRecordingInfo(item);
      library.options.activeRecordingPaths = timer => dvr.activeRecordingPaths(timer);
      rollback.push(() => dvr.close());
    }
    const guideImages = liveTvGuideImages = new LiveTvGuideImages({ store, linkedChildren, loadContext: libraryContext, itemCreation,
      updates: metadataUpdates, images: metadataImages,
      canDownloadImage: url => sources.artworkProvider(url)?.canDownloadImage?.(url) ?? true,
      reportImageSuccess: url => sources.artworkProvider(url)?.reportImageSuccess?.(url),
      reportImageFailure: (url, error) => sources.artworkProvider(url)?.reportImageFailure?.(url, error) ?? false,
      onError, runWorker: operation => store.runChild(() => libraryContext.withDetachedScope(operation)) });
    rollback.push(() => guideImages.close());
    const guideServices = () => [tuners];
    const guide = liveTvGuide = new LiveTvGuideService({ liveTv, services: guideServices, recordingFolders: liveTvRecordingFolders,
      sources, library, store, itemCreation, itemDeletion, linkedChildren, loadContext: libraryContext,
      updates: metadataUpdates, metadataScanner, images: guideImages, refreshTimers: signal => liveTvTimers.refreshGuideTimers(signal),
      metadataAssets: new MetadataImageAssets({ fileSystem, vfs: metadataVfs, identityMap: metadataIdentityMap,
        get metadataPath() { return applicationPaths.metadataPath; } }), onError });
    rollback.push(() => guide.close());
    // Task DTOs and ordered event publication may read configuration after
    // shutdown freezes new configuration admission. The task owner retains a
    // live read capability, with no second cache, until all task work drains.
    const guideConfiguration = guideTaskConfiguration = liveTv.admitRead();
    rollback.push(async () => { try { await tasks.close(); } finally { guideConfiguration.release(); } });
    await tasks.register({ create: options => new RefreshGuideTaskWorker({ ...options,
      getGuideServiceCount: () => guideServices().length,
      getGuideConfiguration: () => guideConfiguration.getConfiguration(),
      refreshGuide: options => guide.refresh(options) }) });
  }
  const collectionServices: Partial<ReturnType<typeof createCollectionRuntimeServices>> = libraryConfiguration && itemCreation && metadataUpdates && libraryContext && libraryMetadata
    && libraryScanHost && programDataPath && dataPath ? createCollectionRuntimeServices({ fileSystem,
    store, library, itemCreation, loadContext: libraryContext, updates: metadataUpdates, metadata: libraryMetadata, host: libraryScanHost,
    libraryConfiguration, monitor: libraryMonitor, programDataPath, dataPath, localization, linkedChildren, logger, onError
  }) : {};
  const { collections, collectionPostScanTask } = collectionServices;
  if (collectionPostScanTask && libraryScanLifecycle) {
    const position = collectionPosterVerifyPostScanTask ? libraryScanLifecycle.postScanTasks.indexOf(collectionPosterVerifyPostScanTask) + 1 : 0;
    libraryScanLifecycle.postScanTasks.splice(position, 0, collectionPostScanTask);
  }
  if (collections) rollback.push(() => collections.close());
  const images = new ImageService({ fileSystem, store, library, users, vfs, identityMap:metadataIdentityMap, mediaIdentityMap:identityMap, processor: imageProcessor, metadataImages, metadataUpdates, loadContext,
    get metadataPath() { return applicationPaths.metadataPath; }, logger,
    userImagePath: imageOptions.userImagePath ?? (configurationDirectoryPath && path.join(configurationDirectoryPath, 'users')) });
  library.options.getImageDimensions = (item, image) => images.getImageDimensions(item, image);
  rollback.push(() => images.close());
  const brandingStore = new BrandingConfigurationStore({ configurationDirectoryPath, onError });
  rollback.push(() => brandingStore.close());
  await brandingStore.initialize();
  const branding = new BrandingService({ configurationStore: brandingStore, images, dataPath,
    assets: new MetadataImageAssets({ fileSystem, vfs, identityMap:metadataIdentityMap, get metadataPath() { return applicationPaths.metadataPath; },
      stateRoots: [dataPath, programDataPath && path.join(programDataPath, 'cache')].filter((value): value is string => Boolean(value)) }) });
  rollback.push(() => branding.close());
  metadataUpdates ??= images.metadataUpdates;
  const userViews = new UserViewService({ fileSystem, library, registry, updates: metadataUpdates, metadata, images: metadataImages, refreshes });
  library.userViews = userViews;
  cancelViewRefreshes = () => userViews.cancelRefreshes();
  rollback.push(() => userViews.dispose());
  const metadataEditor = new MetadataEditorService({ library, get configuration() { return currentConfiguration(); }, configurationStore, localization });
  rollback.push(() => metadataEditor.close());
  const itemUpdates = new MetadataEditService({ library, loadContext, updates: metadataUpdates, refreshes: metadata });
  rollback.push(() => itemUpdates.close());
  const stopStorageAdmission = storage.subscribeAdmission?.(() => {
    const libraryConfig = libraryConfiguration ? libraryConfiguration.admitOperation() : null;
    return {
      libraryConfig,
      release() { libraryConfig?.release(); }
    };
  }) ?? (() => {});
  const stopBeforeStorageObserver = storage.subscribeBeforeChange(() => libraryMonitor?.stop());
  const stopAfterStorageObserver = storage.subscribe(async admissions => {
    const admittedConfig = Array.isArray(admissions) ? admissions.find(entry => entry?.libraryConfig)?.libraryConfig : null;
    const recoveringStorage = !storageReadiness.ready;
    storageReadiness.ready = false; storageReadiness.error = null;
    await deferUnavailable(() => configurationStore?.initialize());
    storageReadiness.ready = await deferUnavailable(async () => {
      await initializeStorageRoots();
      await libraryOptionsStore?.clear();
      if (libraryOptionsStore) await loadLibraryOptions(database, { fileSystem, programDataPath, dataPath, metadataPath: applicationPaths.metadataPath, onError, optionsStore: libraryOptionsStore });
      if (admittedConfig) await admittedConfig.initialize();
      else if (!closing) await libraryConfiguration?.initialize();
      if (!closing) await libraryMonitor?.start();
      // Cold management mode defers the recorder and port authorization persistence until storage is back.
      if (networkHost.coreStartupHasCompleted) {
        if (!currentConfiguration().IsPortAuthorized && configurationStore) {
          currentConfiguration().IsPortAuthorized = true;
          await configurationStore.saveConfiguration();
        }
        if (!closing && recoveringStorage) await liveTvRecordingFolders?.reconcile();
        if (!closing) await liveTvDvr?.start();
      }
    });
  });
  const stopStorageObserver = () => { stopStorageAdmission(); stopBeforeStorageObserver(); stopAfterStorageObserver(); };
  rollback.push(stopStorageObserver);
  const baseServices = {
    storage, storageReadiness, matroskaProxy: storage.matroskaProxy, fileSystem, previewMediaFiles: mediaFiles, environmentFileSystem: mediaFiles,
    libraryBrowseRoots: storage.libraryBrowseRoots,
    get configuration() { return currentConfiguration(); },
    get networkConfiguration() { return getNetworkConfiguration(); }, getNetworkConfiguration, getSmartApiUrl, network, baseUrl, publicAddress,
    store, activities, users, devices, library, itemCreation, itemDeletion, unsafeItemDeletion, folderValidation, linkedChildReferences, playlists,
    topLevelValidation, libraryScanHost, libraryScanLifecycle, libraryScanner, metadataScanner, artistsPostScanTask, genresPostScanTask,
    musicGenresPostScanTask, studiosPostScanTask, tasks, userData, crossSourceWatch, sessions, syncPlay, refreshes, authentication, localization, playback, probe,
    externalData, extraction, remux, hls, images, imageProcessor, metadata, metadataUpdates, resolvedItemLifecycle, metadataEditor, itemUpdates,
    plugins, similarItems, ignoreRule, serverId, serverName, serverVersion, collectionPosterVerifyPostScanTask
  };
  const readers = [...(importedMarkerReader ? [{ name: embyMarkerProviderName }] : []),
    ...(nativeSkipper || (nativeSkipper == null && skipperProjection) ? [{ name: introSkipperProviderName }] : [])];
  const contextLoader = loadContext;
  // Event delivery outlives its producer. Give notifier SQL and metadata work
  // their own scopes before timers or immediate batch sends can inherit a
  // request's read-only transaction, writer connection or release boundary.
  const runBackground = <Result>(operation: () => Result) => outboundProxy.run(() => store.runDetached(() => contextLoader
    ? contextLoader.withDetachedScope(operation) : operation()));
  type SegmentItem = { Id: string; Path?: string | null };
  const mediaServices = Object.assign(baseServices, {
    mediaSegments: new MediaSegmentService({ store, library, skipperProjection, providers: () => [...readers, ...plugins.entries('mediaSegment')] }),
    readSegmentFingerprint: probe && ((item: SegmentItem, start: number, duration: number, signal?: AbortSignal) =>
      readFingerprint(probe, playback.accessPath(item), start, duration, signal)),
    readSegmentCreditFrames: probe && ((item: SegmentItem, start: number, duration: number, signal?: AbortSignal) =>
      readCreditFrames(probe, playback.accessPath(item), start, duration, signal)),
    channels, liveTv, liveTvTimers, liveTvDvr, liveTvRecordings, liveTvRecordingFolders, liveTvSources, liveTvTuners, liveTvManagement,
    liveTvMediaSources, liveStreams, liveStreamProbe, liveTvGuide, liveTvGuideImages, cleanDatabasePostScanTask,
    splashscreen, branding, libraryOptionsStore, libraryConfiguration, mediaStorage: { vfs, identityMap }, collections, collectionPostScanTask,
    linkedChildren, runWithContext: contextLoader && (<Result>(operation: () => Result) => contextLoader.withScope(operation)), loadContext,
    runBackground, libraryMonitor, libraryMonitorHost
  });
  const downloadServices = Object.assign(mediaServices, { lyrics: createLyricService({ ...mediaServices, onError }) });
  if (probe) probe.downloadSubtitles = (item, options, streams, signal, checkVersion) =>
    downloadMissingSubtitles(downloadServices, plugins.entries('subtitle'), item, options, streams, signal, logger.error, checkVersion);
  for (const key of ['DownloadLyrics', 'DownloadSubtitles'] as const) {
    await tasks.register({ create: options => new DownloadMediaTaskWorker({ ...options, key, services: downloadServices, onError }) });
  }
  const backupExport = backups && await createBackupExport(backups, environment?.MEDIAMANAGER_BACKUP_EXPORT, async () => [
    environment?.MEDIAMANAGER_INSTANCE, environment?.MEDIAMANAGER_WEB_DIR, plugins.directory,
    ...storage.configuration().instances.flatMap(({ type, config }) =>
      type === 'local' && typeof config.root === 'string' ? [config.root] : []),
    ...(await libraryConfiguration?.getVirtualFolders() ?? []).flatMap(folder => folder.Locations)
  ]);
  const serverServices = Object.assign(downloadServices, {
    libraryTaskScheduler, quickConnect, passwordResets, displayPreferences, startup, apiKeys, splashscreenPostScanTask, configurationStore,
    namedConfiguration, mediaEncoder, encodingPaths, fallbackFonts, applicationPaths, networkHost: listenerHost, systemLifecycle, backups, backupExport
  });
  const services: typeof serverServices & { autoDiscovery?: AutoDiscoveryService } = serverServices;
  await plugins.connect({ ...services, get configuration() { return currentConfiguration(); }, vfs, identityMap, metadataVfs,
    metadataIdentityMap, loadContext, seriesLifecycle, metadataImages, spoolRoot, fileSystem,
    imageSize: (bytes: Buffer, filename: string, signal?: AbortSignal) => imageProcessor.getImageSize(bytes, filename, { signal }),
    channelImages: channelImages(channels),
    memberLinks: metadata ? memberLinks(linkedChildren) : undefined,
    externalIdInfos: (item: { Type: string }) => metadataEditor.externalIdInfos(item),
    folderArtwork: folderArtwork({ library, users, images: metadataImages, viewShutdown: userViews.refreshSignal }),
    albumArtwork: albumArtwork({ store, fileSystem, vfs, identityMap, metadataIdentityMap,
      get metadataPath() { return applicationPaths.metadataPath; },
      tempPath: applicationPaths.tempPath, images: metadataImages,
      get configuration() { return currentConfiguration(); }, expandPath: library.options.expandPath, logger }),
    archives: metadata ? { open: bookArchives.openArchive } : undefined,
    mediaFrames: metadata && probe && applicationPaths.cachePath ? mediaFrames({ playback, probe, getConfiguration: currentConfiguration }) : undefined });
  const libraryObservers = observeLibrary(library, catalogReader(store), logger.warn);
  rollback.push(libraryObservers.close);
  await plugins.bind('libraryObserver', libraryObservers.add);
  application = await createApplication({ ...services, migration: options.migration, outboundProxy, get configuration() { return currentConfiguration(); },
    webClientUrl: environment?.MEDIAMANAGER_WEB_CLIENT_URL,
    webClientDirectory: environment?.MEDIAMANAGER_WEB_DIR, onError });
  rollback.push(async () => { application.beginClose(); await application.drainRequests(); });
  const webSockets = application.webSockets;
  if (webSockets) rollback.push(() => webSockets.close());
  let autoDiscovery: AutoDiscoveryService | undefined;
  if (autoDiscoveryOptions !== undefined) {
    if (!autoDiscoveryOptions || typeof autoDiscoveryOptions !== 'object' || Array.isArray(autoDiscoveryOptions)) {
      throw new TypeError('autoDiscoveryOptions must be an object.');
    }
    const { resolveAddress, publishedUrl, ...serviceOptions } = autoDiscoveryOptions;
    const discovery = autoDiscovery = new AutoDiscoveryService({
      ...serviceOptions,
      enabled: serviceOptions.enabled ?? getNetworkConfiguration().AutoDiscovery,
      serverId,
      serverName,
      resolveAddress: resolveAddress ?? (remote => network.getApiUrlForAddress(remote.address)),
      onError
    });
    services.autoDiscovery = discovery;
    Object.defineProperty(discovery, 'serverName', { get: () => serverFriendlyName(currentConfiguration(), serverName) });
    rollback.push(() => discovery.close());
  }
  let discoveryStart: ReturnType<AutoDiscoveryService['start']> | undefined;
  const startAutoDiscovery = async () => {
    if (!listenerHost.listeners.some(entry => entry.server.listening)) {
      throw Object.assign(new Error('HTTP server must be listening before UDP auto-discovery starts.'), { code: 'ERR_HTTP_SERVER_NOT_LISTENING' });
    }
    const discovery = autoDiscovery;
    if (!discovery) return null;
    return discoveryStart ??= (() => {
      discovery.enabled = autoDiscoveryOptions?.enabled ?? getNetworkConfiguration().AutoDiscovery;
      return discovery.start();
    })();
  };
  let starting: Promise<NetworkHost['listeners']> | undefined, startupReady = false;
  const startupPrepared = Promise.withResolvers<void>();
  let wizardCompleted = Boolean(currentConfiguration().IsStartupWizardCompleted);
  const configurationUpdateWork = new Set<Promise<unknown>>();
  const configurationUpdated = () => {
    const next = Boolean(currentConfiguration().IsStartupWizardCompleted), changed = next !== wizardCompleted;
    wizardCompleted = next;
    if (changed) {
      const work = services.runBackground(() => tasks.queueScheduled(refreshLibraryTaskId)).catch(error => {
        if (failureProperty(error, 'code') === 'cancelled') return;
        onError?.(error);
      });
      configurationUpdateWork.add(work);
      void work.finally(() => configurationUpdateWork.delete(work)).catch(() => {});
    }
  };
  configurationStore?.on('updated', configurationUpdated);
  rollback.push(() => configurationStore?.off('updated', configurationUpdated));
  const close = () => closing ??= (async () => {
      const errors: unknown[] = [];
      const attempt = async (operation: () => unknown) => { try { await operation(); } catch (error) { errors.push(error); } };
      application.beginClose();
      playback.beginClose();
      // Keep the listeners available for shutdown responses until admitted
      // requests drain. Only an unfinished startup needs cancellation now.
      if (!startupReady) listenerHost.beginClose();
      // Release a held FFmpeg version process before waiting for startup.
      // A save already handed to configuration still drains below.
      const mediaEncoderClosing = attempt(() => mediaEncoder.close());
      if (starting && !startupReady) await startupPrepared.promise;
      const pluginMutationsClosing = attempt(() => plugins.beginClose());
      const fallbackFontsClosing = attempt(() => fallbackFonts.close());
      application.webSockets?.beginClose();
      stopObservingPlayback();
      libraryObservers.close();
      sessions.beginClose();
      // Stop detached view work before a user lookup can resume into a
      // closed channel provider. Foreground navigation drains with requests.
      cancelViewRefreshes();
      const channelsClosing = attempt(() => channels.close());
      const guideClosing = attempt(() => liveTvGuide?.close());
      // An admitted guide can still reach its token-independent image phase
      // after a program COMMIT. Keep that dependency admitted until guide drain.
      const guideImagesClosing = attempt(() => Promise.allSettled([guideClosing]).then(() => liveTvGuideImages?.close()));
      const dvrClosing = liveTvDvr && attempt(() => liveTvDvr.close());
      // DVR cancellation releases its private opens, including before the first
      // buffered packet. Public and shared owners can drain afterward.
      const publicStreamsClosing = attempt(() => dvrClosing ? dvrClosing.then(() => liveStreams?.close()) : liveStreams?.close());
      const liveProbeClosing = attempt(() => Promise.allSettled([publicStreamsClosing]).then(() => liveStreamProbe?.close()));
      const mediaSourcesClosing = attempt(() => Promise.allSettled([publicStreamsClosing]).then(() => liveTvMediaSources?.close()));
      const tunerClosing = attempt(() => Promise.allSettled([mediaSourcesClosing]).then(() => liveTvTuners?.close()));
      const sourcesClosing = attempt(() => liveTvSources?.close());
      // A poisoned mutation owner can reject immediately. Attach the aggregate
      // handler before another close phase yields so the fatal remains part of
      // this runtime close instead of becoming an unhandled rejection.
      const timerMutationsClosing = dvrClosing ? dvrClosing.then(() => attempt(() => liveTvTimers.close())) : attempt(() => liveTvTimers.close());
      // Freeze save admission before cancelling metadata. Each already queued
      // save synchronously reserved its recording-folder dependencies; those
      // reservations can finish their own reads and follow-up saves.
      const liveTvClosing = attempt(() => liveTv.close());
      // Reject new Collection/configuration calls synchronously. Admitted
      // mutations and recording-folder updates already own configuration and
      // metadata permits, which remain valid while their dependencies drain.
      const collectionsClosing = attempt(() => collections?.close());
      const libraryConfigurationClosing = attempt(() => libraryConfiguration?.close());
      // Reject new key operations in the synchronous admission phase. An
      // admitted writer can still be awaiting its caller while recording
      // folders drain; accepting another writer here can form a wait cycle.
      const apiKeysClosing = attempt(() => apiKeys.close());
      // Reject new setup work before the first asynchronous drain while
      // admitted user/password changes keep their database dependencies.
      const startupClosing = attempt(() => startup.close());
      const metadataEditorClosing = attempt(() => metadataEditor.close());
      // Stop authentication/reset admission before any asynchronous drain.
      // Already admitted operations retain their user and database dependencies
      // until these promises settle in the owner drain below.
      const quickConnectClosing = attempt(() => quickConnect.close());
      const passwordResetsClosing = attempt(() => passwordResets.close());
      const introProvidersClosing = attempt(() => introProviders.close());
      // Keep storage observers attached until admitted storage changes and HTTP
      // requests have drained, while still preventing new admissions below.
      stopStorageAdmission();
      // A scheduler worker can be awaiting a metadata provider's cancellation.
      // Signal it before waiting for any scan owner; savers and SQL ownership
      // remain available until those operations have completed their cleanup.
      cancelMetadata();
      // Cancel scan execution before waiting for any admitted producer. The
      // library task keeps its queue handoff open until the last configuration
      // save and updated callback have completed; new generations are owned
      // shutdown cancellations, with their real task history still persisted.
      const taskCancellation = attempt(() => tasks.cancelForShutdown());
      const scannerCancellation = attempt(() => libraryScanner?.beginClose());
      // Each admitted recording-folder update retains its configuration and
      // metadata permit. Drain it before closing the owners it still uses.
      await attempt(() => liveTvRecordingFolders?.close());
      // Signal every scan owner before awaiting any of them. A scheduled task
      // may wait behind a library generation which itself waits behind an
      // older folder scan; each owner must receive cancellation to release the
      // next layer of that dependency chain.
      await Promise.all([
        introProvidersClosing,
        quickConnectClosing,
        passwordResetsClosing,
        attempt(() => displayPreferences.close()),
        startupClosing,
        apiKeysClosing,
        attempt(() => splashscreen?.close()),
        attempt(() => branding.close()),
        collectionsClosing,
        libraryConfigurationClosing,
        attempt(() => libraryMonitor?.close()),
        taskCancellation,
        scannerCancellation,
        guideClosing,
        guideImagesClosing,
        tunerClosing,
        mediaSourcesClosing,
        publicStreamsClosing,
        liveProbeClosing,
        sourcesClosing,
        dvrClosing,
        timerMutationsClosing,
        channelsClosing,
        attempt(() => playlists?.close()),
        metadataEditorClosing,
        attempt(() => itemUpdates.close()),
        attempt(() => bookArchives.close())
      ]);
      await fallbackFontsClosing;
      await attempt(() => application.drainRequests());
      stopStorageObserver();
      await attempt(() => playback.drainSubtitlePreparations());
      await pluginMutationsClosing;
      stopObservingPackages();
      // Every admitted HTTP/setup/library/editor producer has now reached its
      // final configuration write. Keep the scheduler and its SQL/metadata
      // dependencies available until all saved updated events have handed off.
      await attempt(() => namedConfiguration?.close());
      await attempt(() => configurationStore?.close());
      await attempt(() => listenerHost.detachConfiguration());
      await attempt(() => network.close());
      configurationStore?.off('updated', configurationUpdated);
      await attempt(() => tasks.drainShutdown());
      await attempt(async () => {
        while (configurationUpdateWork.size) await Promise.all([...configurationUpdateWork]);
      });
      await attempt(() => application.webSockets?.close());
      await Promise.all([
        attempt(async () => { try { await tasks.close(); } finally { guideTaskConfiguration?.release(); } }),
        attempt(() => libraryScanner?.close())
      ]);
      // Admitted requests, tuners and the Guide task have drained. A package
      // can no longer pin named configuration until the later plugin shutdown.
      plugins.releaseTunerReaders();
      await liveTvClosing;
      await attempt(() => libraryTaskScheduler?.close());
      await attempt(() => metadata?.saver?.stop());
      await attempt(() => metadata?.close());
      await attempt(() => trickplay && trickplay.close());
      await attempt(() => metadata?.saver?.dispose());
      await attempt(() => libraryOptionsStore?.close());
      await attempt(() => libraryScanHost?.close());
      await attempt(() => itemCreation?.close());
      await attempt(() => library.close());
      await attempt(() => syncPlay.close());
      await attempt(() => autoDiscovery?.close());

      await attempt(() => hls?.close());
      await attempt(() => images.close());
      await attempt(() => imageProcessor.close());
      await attempt(() => extraction?.close());
      await attempt(() => remux?.close());
      await attempt(() => listenerHost.close());
      await attempt(() => probe?.close());
      await mediaEncoderClosing;
      await attempt(() => sessions.close());
      await attempt(() => plugins.close());
      await attempt(() => activities.close());
      if (mediaFiles !== fileSystem) await attempt(() => mediaFiles.close());
      await attempt(() => storage.close());
      await attempt(() => linkedChildren.flushReleases());
      await attempt(() => linkedChildren.close());
      await attempt(() => store.close());
      await attempt(() => outboundProxy.close());
      if (errors.length) throw new AggregateError(errors, 'The runtime could not close every resource.');
    })();
  const start = () => {
    if (closing) return Promise.reject(Object.assign(new Error('The runtime is closing.'), { code: 'closed', status: 503 }));
    return starting ??= (async () => {
      let failure: unknown;
      try {
        // Authorize captured ports before admitting application requests and
        // registering AppHost configuration consumers.
        if (!currentConfiguration().IsPortAuthorized) {
          if (!configurationStore) {
            currentConfiguration().IsPortAuthorized = true;
          } else if (storageReadiness.ready) {
            currentConfiguration().IsPortAuthorized = true;
            try { await configurationStore.saveConfiguration(); }
            catch (saveError) {
              if (!unavailableStorage(saveError)) throw saveError;
              currentConfiguration().IsPortAuthorized = false;
              storageReadiness.ready = false;
              storageReadiness.error = failureProperty(saveError, 'message');
              onError?.(saveError);
            }
          }
        }
        await listenerHost.start(application, configurationStore);
        await startAutoDiscovery();
        if (!await mediaEncoder.initialize()) throw new Error('Failed to find valid ffmpeg.');
        listenerHost.signal.throwIfAborted();
        if (storageReadiness.ready) await libraryMonitor?.start();
        await tasks.initialize();
        if (storageReadiness.ready) {
          await liveTvRecordingFolders?.reconcile();
          await liveTvDvr?.start();
        }
        listenerHost.completeStartup();
        startupReady = true;
        return listenerHost.listeners;
      } catch (error) { failure = error; }
      finally { startupPrepared.resolve(); }
      try { await close(); }
      catch (cleanup) { throw new AggregateError([failure, cleanup], 'Runtime startup and cleanup failed.', { cause: failure }); }
      throw failure;
    })();
  };
  rollback.length = 0;
  return { ...application, ...services, networkHost: listenerHost,
    get configuration() { return currentConfiguration(); }, get networkConfiguration() { return getNetworkConfiguration(); },
    get implementedRoutes() { return application.implementedRoutes; },
    start: () => outboundProxy.run(start), startAutoDiscovery: () => outboundProxy.run(startAutoDiscovery),
    close: () => outboundProxy.run(close) };
  } catch (error) {
    const errors = [error];
    // Late initialization may already have admitted a provider through the
    // shared scheduler. Cancel before any rollback owner waits for that work.
    try { cancelViewRefreshes(); } catch (cancelError) { errors.push(cancelError); }
    try { cancelMetadata(); } catch (cancelError) { errors.push(cancelError); }
    for (const dispose of rollback.reverse()) {
      try { await dispose(); }
      catch (closeError) { errors.push(closeError); }
    }
    if (error instanceof BackupRestored) {
      for (const closeError of errors.slice(1)) {
        try { onError?.(closeError); } catch { /* Restore reload takes precedence. */ }
      }
      throw error;
    }
    if (errors.length > 1) throw new AggregateError(errors, 'Runtime construction and cleanup failed.');
    throw error;
  }
}
