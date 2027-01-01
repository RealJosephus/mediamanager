import { postgresUserDataKeyMap, readUserDataRows, readUserData } from '../sessions/user-data.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { availableParallelism } from 'node:os';
import { EventEmitter } from 'node:events';
import { getNewItemId, md5Guid } from '../core/identity.js';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import type { UserDataItem } from '../sessions/user-data-contracts.js';
import { loadLibrary, mapRecord, dtoId, idKey, sameId, nonemptyId, guid, dateText, dateTicks, libraryError, unsupported, repositoryCleanName, repositoryTopParentId, repositoryValue, repositoryIdPresent, NAME_TYPES, VIDEO_TYPES, MIN_DATE, EMPTY_ID } from './records.js';
import { visibleItem, visibleLibrary } from './permissions.js';
import { parentChainForItem, userRootItem } from './collection-membership.js';
import type { CollectionState } from './collection-membership.js';
import { canDeleteItem, hasFileProtocol } from './delete-permission.js';
import { metadataEditRevision } from '../metadata/edit-revision.js';
import { requireNativeList } from './item-relations.js';
import { parseQuery, resolveOfficialRatingRanges, binaryCompare, type EmbyFacetPage, type EmbyTagPage } from './query.js';
import { dtoOptions, inheritedOriginalLanguage, prefetchPostgresDtoRelations, projectItem, projectSessionSource, projectUserData, projectSearchHints, mediaSources } from './dto.js';
import { sortMediaSources } from './media-versions.js';
import { selectDefaultTracks, type SourceProjection } from './media-streams.js';
import { nativePathWithin, sameNativePath } from './native-path.js';
import { nativeArtistIdentity, nativeGenreIdentity, nativeMusicGenreIdentity, nativePersonIdentity, nativeStudioIdentity, nativeUserSubviewIdentity } from './identity.js';
import { nativeYearIdentity } from './year-identity.js';
import { nativeDateFromUnixNanoseconds, nativeGuid } from '../users/native.js';
import { guideChannelId } from './live-tv-guide-channel.js';
import { guideProgramId } from './live-tv-guide-program.js';
import { newNativeItemEntity, nativeItemDescriptor, nativeItemTypes, isNativeItemEntity, acquireNativeItemLinkOwner, bindNativeItemChannelAccess, bindNativeItemRecordingAccess } from './native-item-entity.js';
import { BoundedItemCache } from './bounded-item-cache.js';
import { createNativeItemCohort } from './native-item-cohort.js';
import { prepareUserRootNavigation } from './user-root-navigation.js';
import { withPostgresCachedFolderChildren } from './postgres-cached-folder-children.js';
import { decodeNativeTextBytes, nativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { attachEmbyMetadata, embyTagScope, queryEmbyTagPrefixes, queryEmbyTags } from './postgres-emby-tags.js';
import { queryItemNamePrefixes, type NamePrefix } from '../database/postgres-name-prefixes.js';
import { attachEmbySpoken, authorizedSpokenFolders, embySpokenAlbumPlan, spokenFolderCandidates,
  type SpokenProjection } from './postgres-emby-spoken.js';
import { buildSpokenPage, similarSpokenAlbums } from './postgres-emby-spoken-page.js';
import { createPostgresFolderLinksQuery } from './postgres-folder-links-query.js';
import { createPostgresFolderCollectionCollapse } from './postgres-folder-collection-collapse.js';
import { MetadataImageAssets } from '../metadata/image-assets.js';
import { queryPostgresInstantMix, queryPostgresInstantMixGenres } from './playback-items.js';
import { querySplashscreenImagePaths } from './splashscreen-image-query.js';
import { boxSetCollapsePlan } from './boxset-collapse.js';
import { prepareItemsController, itemsDispatch } from './items-dispatch.js';
import { boxSetDisplayOrder, isLegacyBoxSet } from './boxset-state.js';
import { collectionType, groupedMediaFolders, eligibleForGrouping } from './user-view-query.js';
import { UserViewService } from './user-view-service.js';
import { createVirtualPathExpander, createVirtualPathReverser, defaultLibraryOptions } from './options.js';
import { nextUpTopParentIds } from './next-up.js';
import { childCountSourceIds } from './child-counts.js';
import { postgresParentalRatingContext, comparisonItemRating, preferredMetadataCountryBeforeFolders } from './parental-rating.js';
import { onMetadataChanged } from '../metadata/metadata-changed.js';
import { resolveSeries } from './series-reference.js';
import { clrTrim } from '../metadata/whitespace.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { createPresentationUniqueKey } from './presentation-key.js';
import { SimilarItemsManager } from './similar-items.js';
import type { SimilarItemIdentity, SimilarPageOptions, SimilarReference } from './similar-items.js';
import { readNativeImageRows } from '../database/native-relation-order.js';
import { channelDisabled } from '../database/live-tv-channel-preferences.js';
import { buildPostgresItemPageQuery, queryPostgresDtoChildCounts, queryPostgresItemPage, visitPostgresItemPages,
  visitPostgresItemPlanPages } from '../database/postgres-item-query.js';
import { queryPostgresLibraryStatement } from '../database/postgres.js';
import { loadPostgresItemGraph, loadPostgresNavigationRows, loadPostgresPageGraph, loadPostgresRowsByIds, queryPostgresFolderStats,
  countPostgresNullVideoTypeRows, queryPostgresAlbumSelectorIds, queryPostgresArtistSelectorId,
  queryPostgresArtistSelectorIds, queryPostgresDtoArtistIds,
  queryPostgresAncestorIds,
  queryPostgresLinkTypes, queryPostgresLinkedChildCounts } from './postgres-library-query.js';
import { NativeItemJsonError } from './native-item-data.js';
import { postgresUpcomingScope, queryPostgresSeriesSeasonPage, queryPostgresUpcomingEpisodePage } from './postgres-shows-query.js';
import { queryPostgresNextUpPage } from './postgres-next-up-query.js';
import { buildPostgresEmbyMediaPage, projectsContainers } from './postgres-emby-media-query.js';
import { buildPostgresEmbyPlaylistPage, buildPostgresSessionQueuePage } from './postgres-emby-playlist-query.js';
import { canEditPlaylist } from './permissions.js';
import { queryPostgresLatestItems } from './postgres-latest-items-query.js';
import { liveTvChannelTagPlan, visitPostgresRecommendedPrograms, visitPostgresPrograms, queryPostgresChannels, queryPostgresCurrentPrograms,
  queryPostgresExistingRecordingEpisodes } from './postgres-live-tv-query.js';
import { queryPostgresProgramRecordingInfo, queryPostgresSeriesTimerProgramFilter } from './postgres-live-tv-state-query.js';
import { queryPostgresRecordingFolderSources, orderPostgresRecordingFolders, createPostgresRecordingQuery } from './postgres-live-tv-recordings-query.js';
import { recordingSourceVisibleWithoutUser, recordingFoldersMissingUser } from './live-tv-recording-folders-access.js';
import { buildPostgresNamedItemPlan, postgresNamedItemSourcePages, queryPostgresNamedItemCounts, queryPostgresNamedSlug } from './postgres-named-items-query.js';
import { visitPostgresPeople } from './postgres-people-query.js';
import type { PeopleDiscoveryInput } from './postgres-people-query.js';
import { visitPostgresMovieRecommendations } from './postgres-movie-recommendations.js';
import { dtoItemCountKinds, queryPostgresDtoItemCounts, queryPostgresLibraryCounts } from './postgres-dto-item-counts-query.js';
import { queryEmbyFilterPage, queryEmbyMediaPage, queryPostgresItemFilters } from './postgres-item-filters-query.js';
import { embyFormatKeys } from '../database/postgres-media-facets.js';
import { querySuggestions } from './suggestions.js';
import { queryYears } from './years.js';
import { createYearSpecialChildren } from './year-user-view-source.js';
import { queryPostgresThemeItems } from './postgres-theme-items-query.js';
import { orderPostgresVideoPartOccurrences, visitPostgresOwnedExtras, queryPostgresVideoParts } from './postgres-owned-media-query.js';
import { createPostgresItemCollectionsQuery } from './postgres-item-collections-query.js';
import { loadLocalizationData } from '../core/localization-data.js';
import { queryPostgresUserViewChildPresence } from './postgres-user-views-query.js';
import { channelCatalogRange, createPostgresChannelFeatureQuery, createPostgresChannelCatalog, orderPostgresChannelProviders } from './postgres-channel-query.js';
import { createPostgresChannelItemsQuery, createPostgresStaleChannelItemQuery } from './postgres-channel-items-query.js';
import { itemSearchLimit, queryPostgresSearch, resolvePostgresSearchCollation } from './postgres-search-provider.js';
import { catalogMatchPlan, type CatalogIdentifiers } from './catalog-match.js';
import { buildSearchHintsPlan, searchHintParameters } from './search-hints.js';
import { collectExternalSearch, type ExternalCandidates } from './external-search.js';
import type { HostedSearchProvider } from '../plugins/search-provider.js';
import { matchesPostgresUserViewGenre, queryPostgresUserViewGenrePage } from './postgres-user-view-genre-query.js';
import { episodeVisibility, queryPostgresSeriesEpisodeIds, queryPostgresSeriesEpisodePage, type SeriesEpisodeOptions } from './postgres-series-episodes-query.js';
import { buildEmbyContinuationPage } from './postgres-emby-continuation.js';
import { saveSpokenPreference, type SpokenPreference } from '../sessions/spoken-preferences.js';
import { buildEmbyResumePage } from './postgres-emby-resume.js';
import { buildEmbyEpisodeWindow, type EpisodeWindow } from './postgres-emby-episode-window.js';
import { filterPostgresSimilarAccessRows, hasPostgresVisibleArtistRelation, localSimilarSelection, queryPostgresLocalSimilarRows,
  queryPostgresMovieSimilarRows,
  resolvePostgresRemoteSimilarRows } from './postgres-similar-items-query.js';
import { queryPostgresUserViewMenuPage, nativeUserViewFilterQuery } from './postgres-user-view-menu-query.js';
import { buildPostgresPlaylistMembers, buildPostgresPlaylistVisibility, isManagedPlaylistPath, queryPostgresPlaylistAccess,
  queryPostgresPlaylistAccessBatch } from './postgres-playlist-query.js';
import { createMetadataChildren } from './metadata-children.js';
import { queryProviderItemsBatch, queryProviderSeriesMaintenanceBatch } from './provider-maintenance-query.js';
import type { ProviderItemsBatchSelection, ProviderSeriesMaintenanceSelection } from './provider-maintenance-query.js';
import type { DomainStore } from '../database/domain-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresRuntimeTables } from '../database/postgres-contracts.js';
import type { DtoChildCountRequest, ItemQueryOptions, ItemQueryScope, ItemQuerySql, ItemVisibility, NativeItemRow, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import type { ServerConfigurationValues } from '../core/server-configuration-store.js';
import type { Localization } from '../core/i18n.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { UserDataRow, UserDataState } from '../sessions/user-data-contracts.js';
import type { NativeItemEntity, NativeItemLease } from './native-item-entity-contracts.js';
import type { LibraryState } from './records.js';
import type { LibraryOptionsMap } from './options.js';
import type { PostgresLinkedChildrenStore } from './postgres-linked-children.js';
import type { LiveTvRecordingQuery } from './postgres-live-tv-recordings-query.js';
import type { ChannelCatalogOperation, ChannelFolderSelection, ChannelItemOperation, ChannelList, ChannelMetadataHost,
  ChannelSelectionConsumer, ChannelService } from './channel-service.js';
import type { LiveTvService } from './live-tv-service.js';
import type { LiveTvDiscoveredSource } from './live-tv-media-sources.js';
import type { LibraryConfigurationService } from './library-configuration-service.js';
import type { LibraryScanHost } from './library-scan-host.js';
import type { ItemCreationService } from './item-creation-service.js';
import type { ItemDeletionService } from './item-deletion-service.js';
import type { FolderValidationService } from './folder-validation-service.js';
import type { UnsafeItemDeletionService } from './unsafe-item-deletion-service.js';
import type { IntroProviderManager } from './intro-providers.js';
import type { PlaylistService } from './playlist-service.js';
import type { CollectionService } from './collection-service.js';
import type { DtoItem, DtoOptions, DtoSelection, DtoState, DtoViewer, ItemDto } from './dto-contracts.js';
import type { DtoQuery } from './dto.js';
import type { LiveTvTimerBody } from '../http/live-tv-timer-binding.js';
import type { RecordingEpisode, RecordingProgram, RecordingSeries } from './live-tv-series-schedule.js';
import type { ChannelItemsQuery, ChannelViewer } from './postgres-channel-items-query.js';
import type { ChannelCatalogQuery } from './postgres-channel-query.js';
import type { ChannelProvider } from '../plugins/live-tv-contract.js';
import type { FolderPlayStats } from './postgres-library-query.js';
import type { LibraryAccessUser, LibraryVisibilityOptions, RatedItem } from './permissions.js';
import type { CachedFolderView } from './postgres-cached-folder-children.js';
import type { NativeItemCohort } from './native-item-cohort.js';
import type { RootNavigationItem } from './user-root-navigation.js';
import type { MonitorEventItem } from './library-directory-monitor.js';
import type { SearchHintInput } from './search-hints.js';
import type { SuggestionsInput } from './postgres-suggestions-query.js';
import type { PostgresYearsSource } from './postgres-years-source.js';
import type { YearFramePage, YearVisibility } from './year-traversal.js';
import type { YearQueryInput } from './years.js';

type ChannelAdmission = ReturnType<ChannelService['admitOperation']>;
type LibraryUser = DtoViewer & ChannelViewer & LibraryAccessUser;
function readerPolicy(user: LibraryUser) {
  if (!user.Policy) throw new TypeError('Library access requires an authoritative user policy.');
  return user.Policy;
}
type LiveTvItemsInput = PostgresItemQuery & DtoQuery & { enablefavoritesorting?: boolean; libraryseriesid?: string | null;
  seriestimerid?: string | null; guidecategories?: readonly string[] };
type LiveTvReadScope = NonNullable<Parameters<typeof queryPostgresChannels>[2]> & {
  navigationRows: Awaited<ReturnType<typeof loadPostgresNavigationRows>>;
};
type RecommendationInput = DtoQuery & { parentId?: string | null; categoryLimit?: number; itemLimit?: number };
type RecommendationCategory = { CategoryId: string; BaselineItemName?: string | null; RecommendationType?: string; Items: ItemDto[] };
const facetClassification = [['isAiring', 'isairing'], ['isMovie', 'ismovie'], ['isSports', 'issports'],
  ['isKids', 'iskids'], ['isNews', 'isnews'], ['isSeries', 'isseries']] as const;
type ItemFacetsInput = Partial<Record<(typeof facetClassification)[number][0], boolean>> & {
  parentId?: string | null; includeItemTypes?: readonly string[]; mediaTypes?: readonly string[]; recursive?: boolean;
};
type PlaylistPathContext = { userId: string; programDataPath?: string; dataPath?: string; metadataPath?: string };
type RecordingMetadataEntity = DtoItem & { ExternalSeriesId?: string | null; ShowId?: string | null; ServiceName?: string | null; IsHD?: boolean };
type RequestQuery = URLSearchParams | Readonly<Record<string, unknown>>;
type PhysicalFolder = NativeItemEntity & { Path: string };
interface CollectionItem extends NativeItemEntity {
  PhysicalFolderIds?: readonly string[] | null;
  PhysicalLocations?: readonly (string | null)[] | null;
  PhysicalLocationsList?: readonly (string | null)[] | null;
}
type PhysicalFolderProjection = Pick<CollectionItem, 'Id' | 'PhysicalFolderIds' | 'PhysicalLocations' | 'PhysicalLocationsList'>;
interface VisibilityItem {
  Id: string;
  OfficialRating?: string | null;
  CustomRating?: string | null;
  LibraryFolderIds?: readonly string[] | null;
}
type ScopeRootFrame = Awaited<ReturnType<typeof prepareUserRootNavigation>>;
type LibraryItemVisibility = ItemVisibility & Required<Pick<ItemVisibility, 'boxSetUserRootIds' | 'boxSetRootFoldersPlan' | 'boxSetPathExpansion'>>;
type ItemVisibilityResult = { visible: boolean } | { failed: true; failure: unknown };
type BaseLibraryState = LibraryState<PostgresDatabase>;
type CollectionLookupState = CollectionState & Pick<BaseLibraryState, 'db' | 'adoptItem'>;
type CollectionReference = Pick<MonitorEventItem, 'Id' | 'Path' | 'ParentId' | 'OwnerId'>;
type CollectionSlotRow = { Invalid: boolean; Ordinal: bigint | string | null; SlotKey: string | null };
type LibraryUpdateReferences = Partial<Record<'itemsAdded' | 'itemsUpdated' | 'itemsRemoved' | 'foldersAddedTo' | 'foldersRemovedFrom', readonly MonitorEventItem[]>>;
type ItemValueRow = { ItemValueId: string; Type: number; Value: string; CleanValue: string };
type ItemValueLink = { ItemId: string; ItemValueId: string };
type ItemMap = Map<string, NativeItemEntity[]>;
type ItemUserData = Map<string, UserDataState>;
type OrderUserData = Map<string, Partial<UserDataState>>;
type LeafOptions = { includeOwnedItems?: boolean; mergePresentationKey?: boolean };
type NamedSortColumn = 'SeriesDatePlayed' | 'Artist' | 'AlbumArtist' | 'Studio';
type NamedQueryContext = {
  scope: ItemQueryScope;
  topParentIds: readonly string[];
  excludedSearchRoots?: readonly string[];
  visibility?: ItemVisibility;
  navigation: NativeItemRow[];
  musicGenreParent: boolean;
};

declare module '../database/postgres-contracts.js' {
  interface PostgresRuntimeTables {
    ItemValues: ItemValueRow;
    ItemValuesMap: ItemValueLink;
  }
}

export interface LibraryQueryState extends BaseLibraryState {
  library: LibraryService;
  dtoRelations: BaseLibraryState['dtoRelations'] & Omit<NonNullable<DtoState['dtoRelations']>, 'liveImageItems'> & {
    liveImageItems?: WeakSet<NativeItemEntity>;
  };
  liveUserRoot?: NativeItemEntity;
  rootNavigation?: { user: LibraryUser | null | undefined; frame: ScopeRootFrame };
  channelCanDelete(target: NativeItemEntity): unknown;
  now: string;
  visible(item: NativeItemEntity): boolean;
  getChildCount(item: NativeItemEntity): Promise<number | undefined>;
  getImageArtist(name: string): Promise<NativeItemEntity | null | undefined> | undefined;
  getDtoArtists(names: readonly string[]): Promise<Map<string, NativeItemEntity[] | undefined>>;
  getItemCounts(item: NativeItemEntity): Promise<object | undefined>;
  newUserView(item: NativeItemEntity): boolean;
  itemValues: ItemValueRow[];
  itemValueLinks: ItemValueLink[];
  valuesFor(item: NativeItemEntity, type: number): string[];
  people: PostgresRuntimeTables['Peoples'][];
  peopleLinks: PostgresRuntimeTables['PeopleBaseItemMap'][];
  relatedItems(item: NativeItemEntity): NativeItemEntity[];
  userData: ItemUserData;
  orderUserData: OrderUserData;
  userDataRows: UserDataRow[];
  rowsFor(item: Pick<NativeItemEntity, 'Id'>): UserDataRow[];
  orderRowsFor(item: NativeItemEntity): UserDataRow[];
  repositorySortValue(item: NativeItemEntity, column: NamedSortColumn, query?: PostgresItemQuery): string | null;
  alternatesByPrimary: ItemMap;
  foldersByPresentationKey: ItemMap;
  linkedChildrenByParent: ItemMap;
  countableLeaves(item: NativeItemEntity, options?: LeafOptions): NativeItemEntity[];
  leafIsPlayed(item: NativeItemEntity): boolean;
  isPlayed(item: NativeItemEntity): boolean;
  resumeWinnerIds: Map<string, Set<string>>;
  isResumable(item: NativeItemEntity): boolean;
  ensureAllUserDataForOrdering(): Promise<void>;
  folderStats?: ReadonlyMap<string, FolderPlayStats>;
  dtoChildCounts?: ReadonlyMap<string, number>;
  dtoCurrentPrograms?: Map<string, ItemDto | null>;
  dtoImageArtistsBatch?: DtoState['dtoImageArtistsBatch'];
  dtoItemCounts?: Map<string, object>;
  dtoItemCountContext?: Promise<NamedQueryContext>;
  dtoLinkedChildCounts?: DtoState['dtoLinkedChildCounts'];
  dtoProgramRecordingInfo?: DtoState['dtoProgramRecordingInfo'];
}
type LibraryStateDraft = BaseLibraryState & Partial<Omit<LibraryQueryState, keyof BaseLibraryState>> & {
  dtoRelations: LibraryQueryState['dtoRelations'];
};
export interface LibraryLoadOptions {
  baseRows?: readonly object[];
  deliveryItem?: string;
  signal?: AbortSignal;
  includeUserData?: boolean;
  includeFolderLinks?: boolean;
  includeLinkGraph?: boolean;
  channelAccess?: ChannelAdmission;
  expandPath?: (path: string | null | undefined) => string | null | undefined;
}
interface LibraryOperationScope {
  active: boolean;
  signal?: AbortSignal;
  states: Set<Pick<BaseLibraryState, 'dispose'>>;
  rootFrames: Map<string | null, Promise<ScopeRootFrame>>;
  readyRootFrames: Map<string | null, ScopeRootFrame>;
  channelAccess?: ChannelAdmission;
  viewConfiguration?: ReturnType<LiveTvService['admitRead']>;
}
type UserQueryOptions = { user?: LibraryUser | null };
type NamedSelectionOptions = UserRequestOptions & { autoMusicGenre?: boolean; itemValueTypes?: readonly number[] };
type ItemDtoRequestOptions = UserRequestOptions & Omit<DtoQuery, 'fields' | 'enableimagetypes'> & {
  embyClient?: boolean;
  fields?: string | DtoQuery['fields'];
  enableimagetypes?: string | DtoQuery['enableimagetypes'];
  enableImages?: boolean;
  enableUserData?: boolean;
};
type MediaOwnerOptions = UserQueryOptions & { embyClient?: boolean };
type ThemeMediaOptions = MediaOwnerOptions & {
  kind?: string;
  enableThemeSongs?: boolean;
  enableThemeVideos?: boolean;
  userRoot?: boolean;
  inheritFromParent?: boolean;
  sortBy?: readonly string[];
  sortOrder?: readonly string[];
};
interface ThemeMediaPage { Items: ItemDto[]; TotalRecordCount: number; StartIndex: number; OwnerId: string }
type ThemeMediaResult = ThemeMediaPage | {
  ThemeSongsResult: ThemeMediaPage;
  ThemeVideosResult: ThemeMediaPage;
  SoundtrackSongsResult: ThemeMediaPage;
};
type UserRequestOptions = UserQueryOptions & { signal?: AbortSignal };
type BeforeProjection = () => unknown;
type ProjectionRequestOptions = UserRequestOptions & { beforeProjection?: BeforeProjection | null };
interface DiscoveryRequest extends Readonly<Record<string, unknown>> {
  parentId?: string | null;
  fields?: readonly string[];
  startIndex?: number;
  limit?: number;
}
interface NamedDiscoveryRequest extends DiscoveryRequest {
  namedQuery?: PostgresItemQuery & { studios?: readonly string[]; mediaIds?: readonly string[] };
  includeItemTypes?: readonly string[];
  excludeItemTypes?: readonly string[];
  isFavorite?: boolean;
  searchTerm?: string;
  nameStartsWith?: string;
  nameStartsWithOrGreater?: string;
  nameLessThan?: string;
  enableTotalRecordCount?: boolean;
}
interface LatestDiscoveryRequest extends DiscoveryRequest {
  isPlayed?: boolean | null;
  includeItemTypes?: readonly string[];
  groupItems?: boolean;
}
interface NextUpDiscoveryRequest extends DiscoveryRequest {
  seriesId?: string | null;
  nextUpDateCutoff?: string | null;
  enableRewatching?: boolean;
  enableResumable?: boolean;
  enableuserdata?: boolean;
  enableTotalRecordCount?: boolean;
}
interface SeriesDiscoveryRequest extends DiscoveryRequest {
  seriesId?: string | null;
  seasonId?: string | null;
  season?: number | null;
  isMissing?: boolean;
  isSpecialSeason?: boolean;
  startItemId?: string | null;
  adjacentTo?: string | null;
  sortBy?: readonly string[];
}
interface SimilarDiscoveryRequest extends DiscoveryRequest {
  itemId?: string | null;
  excludeArtistIds?: readonly string[];
}
interface InstantMixRequest extends DiscoveryRequest {
  itemId?: string | null;
  genreName?: string;
}
interface HomeSectionOptions {
  linkedType?: 'Playlist' | 'BoxSet';
  excludedFolders?: readonly string[];
  collectionTypes?: readonly string[];
  randomSeed?: number;
}
type ItemQueryRequestOptions = UserRequestOptions & {
  isApiKey?: boolean; fromUserViewChildren?: boolean; embyClient?: boolean;
  catalogIds?: CatalogIdentifiers;
  visitNativePage?: (items: readonly NativeItemEntity[]) => Promise<void>;
  sessionQueue?: readonly { id: string; occurrence: string }[];
  homeSection?: HomeSectionOptions;
  aggregateFacets?: boolean | 'media';
  playedFolderScope?: ItemQueryOptions['playedFolderScope']; checkParentAccess?: boolean;
};
type PageProjection<Result = unknown> = (database: PostgresDatabase, plan: ItemQuerySql,
  owner?: Pick<CachedFolderView, 'withSlot'>) => Result | PromiseLike<Result>;
type ItemQueryExecutionOptions<Result> = ItemQueryRequestOptions & {
  project: boolean | PageProjection<Result>; externalScores?: ExternalCandidates;
};
type ProjectedItemQuery = PostgresItemQuery & DtoQuery;
type EmbyResumeOptions = { includeNextUp: boolean; signal: AbortSignal; homeSection?: HomeSectionOptions };
type MenuPageOptions = NonNullable<Parameters<typeof queryPostgresUserViewMenuPage>[3]>;
interface VisibilityCheckOptions {
  checkStandaloneParents?: boolean;
  skipRelatedNameCheck?: boolean;
  preparingRoot?: boolean;
  skipAllowedTags?: boolean;
  playlistVisibilityChecked?: boolean;
  resolveCollectionFolders?: ((item: CollectionReference) => readonly NativeItemEntity[] | PromiseLike<readonly NativeItemEntity[]>) | null;
}
type RetainedRootSource = Pick<CachedFolderView, 'pathPlan' | 'withSlot' | 'flush' | 'release'>;
type RootQueryScope = Pick<RetainedRootSource, 'withSlot'> & { session: PostgresDatabase; plan: ItemQuerySql };
type QueryScopeOptions = NonNullable<Parameters<DomainStore<PostgresDatabase>['run']>[1]> & {
  channelViews?: boolean; channelItems?: boolean; channelAccess?: ChannelAdmission;
};
type LibraryConfiguration = ServerConfigurationValues & {
  CacheSize?: number | null;
  DisplaySpecialsWithinSeasons?: boolean;
  EnableExternalContentInSuggestions?: boolean;
};
type LibraryLogger = { error?(error: unknown, detail?: string, value?: unknown): unknown; warn?(detail: string): unknown };
interface LibraryServiceOptions {
  store: DomainStore<PostgresDatabase>;
  serverId: string;
  fileSystem?: StorageFileSystem;
  linkedChildren?: PostgresLinkedChildrenStore;
  libraryOptions?: LibraryOptionsMap;
  programDataPath?: string;
  dataPath?: string;
  metadataPath?: string;
  spoolRoot?: string | null;
  configuration?: LibraryConfiguration;
  expandPath?: ReturnType<typeof createVirtualPathExpander>;
  userRoot?: NativeItemRow | ({ Id: string; Type?: string; Path?: string | null } & Record<string, unknown>);
  userRootPath?: string;
  localization?: Localization;
  liveTv?: LiveTvService;
  externalUrlRegistry?: NonNullable<Parameters<typeof import('./external-urls.js').projectExternalUrls>[2]>['externalUrlRegistry'];
  logger?: LibraryLogger;
  clock?(): Date;
  onError?(error: unknown): unknown;
  readProjectedSegmentFlags?(database: PostgresDatabase, ids: readonly string[]): Iterable<readonly [string, boolean]> | PromiseLike<Iterable<readonly [string, boolean]>>;
}
export type CurrentLibraryOptions = Omit<LibraryServiceOptions, 'store' | 'configuration' | 'libraryOptions' | 'logger'>
  & LibraryVisibilityOptions & {
  configuration: LibraryConfiguration;
  libraryOptions: LibraryOptionsMap;
  logger: LibraryLogger;
  reversePath(identity: string): string;
  filterSourceIds(db: PostgresDatabase, user: LibraryUser | null, ids: readonly string[]): Promise<ReadonlySet<string>>;
  activeRecordingPaths?(activeTimerId?: string): readonly string[];
  isActiveRecording?(item: NativeItemEntity): boolean;
  activeRecordingInfo?: DtoOptions['activeRecordingInfo'];
  getImageDimensions?: DtoOptions['getImageDimensions'];
};
export type LibraryEvent = { Item: MonitorEventItem; Parent: MonitorEventItem | null; UpdateReason?: number };
type LibraryEventName = 'ItemAdded' | 'ItemRemoved' | 'ItemUpdated';
type LibraryEvents = Record<LibraryEventName, [event: LibraryEvent]>;

const resumeQueryKeys = new Set(['userid', 'startindex', 'limit', 'searchterm', 'parentid', 'fields', 'mediatypes',
  'enableuserdata', 'imagetypelimit', 'enableimagetypes', 'excludeitemtypes', 'includeitemtypes',
  'enabletotalrecordcount', 'enableimages']);

function libraryScopeFailure(errors: readonly unknown[], fallback: string) {
  if (errors.length === 1) return errors[0];
  const primary = errors[0];
  let message = fallback;
  try { const value = failureProperty(primary, 'message'); if (typeof value === 'string') message = value; }
  catch { /* Diagnostic properties cannot replace the query's actual failure. */ }
  const failure = new AggregateError(errors, message, { cause: primary });
  for (const name of ['code', 'status', 'statusCode']) {
    try { if (primary != null && Object.hasOwn(primary, name)) Object.assign(failure, { [name]: failureProperty(primary, name) }); }
    catch { /* Keep the original reason even when a public diagnostic getter throws. */ }
  }
  return failure;
}

// Reserve optional DTO consumers before awaiting their dependencies. Full query
// validation keeps its position after the item lookup and visibility check.
function requestsItemField(input: object, name: string, allFields = false) {
  let supplied = false;
  const requested: unknown[] = [];
  for (const [key, value] of input instanceof URLSearchParams ? input.entries() : Object.entries(input)) {
    if (key.toLowerCase() !== 'fields' || value == null || value === '') continue;
    supplied = true;
    requested.push(...(Array.isArray(value) ? value : String(value).split(',')));
  }
  return supplied ? requested.some(field => clrTrim(String(field)).toLowerCase() === name.toLowerCase()) : allFields;
}

function nativeVisibilityProjections(items: readonly VisibilityItem[]) {
  const projections = new Map<string, Required<VisibilityItem>>();
  for (const item of items) projections.set(idKey(item.Id), { Id: item.Id,
    OfficialRating: item.OfficialRating ?? null, CustomRating: item.CustomRating ?? null,
    LibraryFolderIds: item.LibraryFolderIds ?? null });
  return [...projections.values()];
}

function versionFamilyKey(item: NativeItemEntity) {
  return idKey(nonemptyId(item.PrimaryVersionId) ? item.PrimaryVersionId : item.Id);
}

function latestUserDataDate(rows: readonly UserDataRow[], predicate: (row: UserDataRow) => boolean = () => true) {
  let latest: string | null = null;
  let latestTicks: bigint | null = null;
  for (const row of rows) {
    if (!predicate(row) || row.LastPlayedDate == null) continue;
    const ticks = dateTicks(row.LastPlayedDate);
    if (latestTicks == null || ticks > latestTicks) {
      latest = dateText(row.LastPlayedDate);
      latestTicks = ticks;
    }
  }
  return latest;
}

function spokenProjection(item: NativeItemEntity, dto: ItemDto, state: LibraryState): SpokenProjection {
  const parentId = item.ParentId;
  if (dto.CollectionType !== 'books') return { dto, parentId };
  const display = item.Type === 'UserView'
    ? state.byId.get(idKey(nonemptyId(item.DisplayParentId) ? item.DisplayParentId : parentId)) : item;
  return { dto, parentId, roots: display?.Type === 'CollectionFolder' ? resolvedPhysicalFolderIds(display, state) : [] };
}

function resolvedPhysicalFolderIds(folder: PhysicalFolderProjection, state: LibraryState) {
  const stored = folder.PhysicalFolderIds ?? [];
  if (stored.length) return stored;
  const locations = [...(folder.PhysicalLocations ?? []), ...(folder.PhysicalLocationsList ?? [])];
  const result = new Map<string, string>();
  for (const location of locations) {
    const matches = state.items.filter(candidate => candidate.IsFolder && candidate.Type !== 'CollectionFolder'
      && sameNativePath(candidate.Path, location));
    const physical = matches.find(candidate => state.byId.get(idKey(candidate.ParentId))?.Type === 'AggregateFolder')
      ?? matches.find(candidate => sameId(candidate.Id, repositoryTopParentId(candidate)))
      ?? matches[0];
    if (physical) result.set(idKey(physical.Id), physical.Id);
  }
  return [...result.values()];
}

function queryTopParentIds(item: RootNavigationItem | null | undefined, state: LibraryState, user: LibraryUser | null | undefined,
  rootFolders: readonly RootNavigationItem[], seen = new Set<string>()): readonly string[] {
  if (!item || seen.has(idKey(item.Id))) return [];
  seen = new Set(seen).add(idKey(item.Id));
  if (item.Type === 'UserView') {
    if (collectionType(item) === 'livetv') return [item.Id];
    const displayId = nonemptyId(item.DisplayParentId) ? item.DisplayParentId : item.ParentId;
    if (nonemptyId(displayId)) return queryTopParentIds(state.byId.get(idKey(displayId)), state, user, rootFolders, seen);
    const type = collectionType(item);
    if (user && type !== 'unknown' && ['', 'movies', 'tvshows'].includes(type)
      && user.Configuration?.GroupedFolders?.length) {
      const grouped = groupedMediaFolders(rootFolders, user);
      return grouped.filter(folder => !collectionType(folder) || collectionType(folder) === type)
        .flatMap(folder => queryTopParentIds(folder, state, user, rootFolders, seen));
    }
    return [];
  }
  if (item.Type === 'CollectionFolder') return resolvedPhysicalFolderIds(item, state);
  let top = item;
  while (true) {
    const parent = state.byId.get(idKey(top.ParentId));
    // BaseItem.GetTopParent searches the live ParentId chain for IsTopParent;
    // an orphan is not its own top parent and stored TopParentId/OwnerId do
    // not supply a replacement parent for this API.
    if (['BasePluginFolder', 'PlaylistsFolder', 'Channel'].includes(top.Type) || collectionType(top) === 'livetv'
      || parent?.Type === 'AggregateFolder') return [top.Id];
    if (!parent || seen.has(idKey(parent.Id))) break;
    seen.add(idKey(parent.Id));
    top = parent;
  }
  return [];
}

const itemType = (item: { NativeType?: unknown; Type?: unknown } | null | undefined) => String(item?.NativeType ?? item?.Type ?? '').split('.').at(-1);
const librarySource = (item: Readonly<Record<PropertyKey, unknown>> | null | undefined) =>
  item?.SourceType == null || item.SourceType === 0 || item.SourceType === 'Library';
const hasItem = <Item>(item: Item): item is NonNullable<Item> => Boolean(item);
function requireProjectionItem(item: NativeItemEntity | null | undefined, field: 'Id' | 'Name' | 'IsFolder') {
  if (item == null) throw new TypeError(`Cannot read properties of ${item} (reading '${field}')`);
  return item;
}
const hasStringId = (id: unknown): id is string => typeof id === 'string' && Boolean(nonemptyId(id));
const arrayValue = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];
const physicalFolder = (item: NativeItemEntity | null | undefined): item is PhysicalFolder =>
  itemType(item) === 'Folder' && item?.NativeType === 'MediaBrowser.Controller.Entities.Folder'
  && item.IsFolder === true && !item.IsVirtualItem && !nonemptyId(item.OwnerId) && !nonemptyId(item.PrimaryVersionId)
  && librarySource(item) && typeof item.Path === 'string' && item.Path.length > 0
  && !/^[a-z][a-z\d+.-]*:\/\//iu.test(item.Path);

function requestedParent(query: PostgresItemQuery, state: LibraryState) {
  if (!Object.hasOwn(query, 'parentid')) return null;
  if (!nonemptyId(query.parentid)) throw libraryError(400, 'Error processing request.');
  const parent = state.byId.get(idKey(query.parentid));
  // LibraryManager.GetParentItem dispatches a supplied nullable Guid through
  // GetItemById even when it is Guid.Empty. Both Empty and a missing id surface
  // as an ArgumentException/HTTP 400 rather than selecting an implicit root.
  if (!parent) throw libraryError(400, 'Error processing request.');
  return parent;
}

function physicalFoldersForCollection(collection: CollectionItem, items: readonly NativeItemEntity[], byId: ReadonlyMap<string, NativeItemEntity>) {
  const result = new Map<string, PhysicalFolder>();
  for (const value of arrayValue(collection.PhysicalFolderIds)) {
    const item = byId.get(idKey(value));
    if (physicalFolder(item)) result.set(idKey(item.Id), item);
  }
  for (const location of [...arrayValue(collection.PhysicalLocations), ...arrayValue(collection.PhysicalLocationsList)]) {
    const matches = items.filter((item): item is PhysicalFolder => physicalFolder(item) && sameNativePath(item.Path, location));
    for (const item of matches) result.set(idKey(item.Id), item);
  }
  return [...result.values()];
}

function outermostPhysicalFolders(items: PhysicalFolder[]) {
  const unique: PhysicalFolder[] = [];
  for (const item of items.sort((left, right) => left.Path.localeCompare(right.Path, 'en')
    || idKey(left.Id).localeCompare(idKey(right.Id), 'en'))) {
    if (unique.some(candidate => sameNativePath(candidate.Path, item.Path))) {
      throw libraryError(500, 'Multiple physical library roots own the same native path.');
    }
    unique.push(item);
  }
  return unique.filter((item, index) => !unique.some((candidate, candidateIndex) => candidateIndex !== index
    && !sameNativePath(item.Path, candidate.Path) && nativePathWithin(item.Path, candidate.Path)));
}

export class LibraryService extends EventEmitter<LibraryEvents> {
  #userViews?: UserViewService;
  #stateScopes = new AsyncLocalStorage<LibraryOperationScope>();
  #operations = new Set<Promise<unknown>>();
  #records: BoundedItemCache<string, NativeItemEntity>;
  #recordOwners = new WeakMap<NativeItemEntity, NativeItemLease>();
  #rootSources = new WeakMap<LibraryQueryState, Promise<RetainedRootSource>>();
  #closing = false;
  #closePromise?: Promise<void>;
  declare readonly store: DomainStore<PostgresDatabase>;
  declare readonly options: CurrentLibraryOptions;
  declare readonly clock: NonNullable<LibraryServiceOptions['clock']>;
  declare readonly onError: NonNullable<LibraryServiceOptions['onError']>;
  declare channels?: ChannelService;
  declare similarItems?: SimilarItemsManager;
  declare searchProviders?: () => readonly HostedSearchProvider[];
  declare configuration?: LibraryConfigurationService;
  declare rootHost?: LibraryScanHost;
  declare itemCreation?: ItemCreationService;
  declare itemDeletion?: ItemDeletionService;
  declare unsafeItemDeletion?: UnsafeItemDeletionService;
  declare folderValidation?: FolderValidationService;
  declare playlists?: PlaylistService<LibraryQueryState>;
  declare introProviders?: IntroProviderManager;
  declare collections?: CollectionService;

  constructor(options: LibraryServiceOptions) {
    super();
    let { fileSystem, store, linkedChildren, serverId, libraryOptions = {}, programDataPath, dataPath, configuration = {}, expandPath, userRoot, userRootPath, localization, liveTv, externalUrlRegistry, logger = {}, clock = () => new Date(), onError = () => {} } = options;
    if (!store || !serverId) throw new TypeError('LibraryService requires store and serverId.');
    expandPath ??= programDataPath ? createVirtualPathExpander({ programDataPath,
      get dataPath() { return options.dataPath; }, get metadataPath() { return options.metadataPath; } }) : undefined;
    Object.assign(this, { store, options: { fileSystem, linkedChildren, serverId, libraryOptions, programDataPath, dataPath, get metadataPath() { return options.metadataPath; }, get configuration() { const { configuration = {} } = options; return configuration; }, expandPath, userRoot, userRootPath, localization, liveTv, externalUrlRegistry, logger }, clock, onError });
    this.options.reversePath = identity => this.options.programDataPath
      ? createVirtualPathReverser({ programDataPath: this.options.programDataPath, dataPath: this.options.dataPath,
        metadataPath: this.options.metadataPath })(identity) : identity;
    this.options.filterSourceIds = (db, user, ids) => this.#filterMediaSourceIds(db, user, ids);
    this.options.readProjectedSegmentFlags = options.readProjectedSegmentFlags;
    const rawCacheSize = configuration.CacheSize ?? availableParallelism() * 100;
    const cacheSize = Number.isInteger(rawCacheSize) ? Math.max(3, rawCacheSize) : Math.max(3, availableParallelism() * 100);
    this.#records = new BoundedItemCache<string, NativeItemEntity>(cacheSize,
      { onRemove: item => { this.#recordOwners.get(item)?.release(); this.#recordOwners.delete(item); } });
  }

  get userViews(): UserViewService { return this.#userViews ??= new UserViewService({ library: this }); }

  #metadataRoot() {
    const { metadataPath, programDataPath } = this.options;
    if (metadataPath != null) return metadataPath;
    if (programDataPath == null) throw new TypeError('The library requires a program data path for metadata storage.');
    return path.join(programDataPath, 'metadata');
  }
  set userViews(value) { this.#userViews = value; }
  close() {
    if (this.#closePromise) return this.#closePromise;
    this.#userViews?.dispose();
    this.#closing = true;
    return this.#closePromise = (async () => {
      while (this.#operations.size) await Promise.allSettled([...this.#operations]);
      try { await this.#userViews?.close(); }
      finally { this.#records.clear(); await this.options.linkedChildren?.flushReleases(); }
    })();
  }

  #rememberRecord<Item extends NativeItemEntity>(item: Item) {
    if (!this.#recordOwners.has(item)) this.#recordOwners.set(item, acquireNativeItemLinkOwner(item));
    this.#records.set(idKey(item.Id), item);
    return item;
  }

  get channelViewsAccess() { return this.#stateScopes.getStore()?.channelAccess; }
  get liveTvViewsAccess() { return this.#stateScopes.getStore()?.viewConfiguration; }

  #runWithStates<Result>(operation: (database: PostgresDatabase) => Result | PromiseLike<Result>,
    { channelViews = false, channelItems = false, channelAccess: suppliedChannels, ...options }: QueryScopeOptions = {}): Promise<Result> {
    if (this.#closing && !this.#stateScopes.getStore()?.active) return Promise.reject(libraryError(503, 'The library is closing.'));
    const parent = this.#stateScopes.getStore();
    const channelAccess = suppliedChannels ?? (parent?.active && parent.channelAccess || ((channelViews || channelItems) ? this.channels?.admitOperation() : undefined));
    const ownsChannels = !suppliedChannels && channelAccess && channelAccess !== parent?.channelAccess;
    const inherited = parent?.active ? parent.viewConfiguration : undefined;
    const scope: LibraryOperationScope = { active: true, signal: options.signal, states: new Set(), rootFrames: new Map(), readyRootFrames: new Map(),
      channelAccess, viewConfiguration: inherited };
    let work: Promise<Result>;
    try {
      // External views consult the current tuner configuration after the
      // channel and SQL reads. Reserve that read before either can block.
      if (channelViews && !inherited) scope.viewConfiguration = this.options.liveTv?.admitRead();
      work = this.store.run(db => this.#stateScopes.run(scope, async () => {
        let primary: unknown, primaryFailed = false;
        try { return await operation(db); }
        catch (error) { primary = error; primaryFailed = true; throw error; }
        finally {
          try {
            const failures = [];
            for (const state of scope.states) try { await state.dispose({ session: db }); } catch (error) { failures.push(error); }
            for (const frame of scope.readyRootFrames.values()) try { await frame.close(primary); } catch (error) { failures.push(error); }
            try { await this.options.linkedChildren?.flushReleases({ session: db }); } catch (error) { failures.push(error); }
            if (failures.length) throw libraryScopeFailure(primaryFailed ? [primary, ...failures] : failures,
              'Library query state release failed.');
          } finally { scope.active = false; }
        }
      }), options);
    } catch (error) { work = Promise.reject(error); }
    const task = (async () => {
      let outcome: { success: true; value: Result } | { success: false; error: unknown };
      try { outcome = { success: true, value: await work }; } catch (error) { outcome = { success: false, error }; }
      scope.active = false;
      if (!inherited) scope.viewConfiguration?.release();
      try { if (ownsChannels) await channelAccess.release(); }
      catch (error) {
        if (outcome.success) throw error;
        throw libraryScopeFailure([outcome.error, error], 'Library channel access release failed.');
      }
      if (!outcome.success) throw outcome.error;
      return outcome.value;
    })();
    this.#operations.add(task);
    void task.finally(() => this.#operations.delete(task)).catch(() => {});
    return task;
  }

  async withItemRecord<Result>(id: unknown, options: UserRequestOptions,
    operation: (item: NativeItemEntity) => Result | PromiseLike<Result>): Promise<Result> {
    if (typeof operation !== 'function') throw new TypeError('An item record consumer is required.');
    return this.#runWithStates(async () => {
      const item = await this.getItemRecord(id, options), owner = acquireNativeItemLinkOwner(item);
      try { return await operation(item); }
      finally { owner.release(); await this.options.linkedChildren?.flushReleases(); }
    });
  }

  #report(name: LibraryEventName, event: LibraryEvent) {
    try { this.emit(name, event); }
    catch (error) { try { this.onError(error); } catch { /* Library observers cannot break a committed write. */ } }
  }

  reportItemAdded(Item: MonitorEventItem, Parent: MonitorEventItem | null = null) { this.#report('ItemAdded', { Item, Parent }); }
  reportItemUpdated(Item: MonitorEventItem, Parent: MonitorEventItem | null = null, UpdateReason = 0) { this.#report('ItemUpdated', { Item, Parent, UpdateReason }); }
  reportItemRemoved(Item: MonitorEventItem, Parent: MonitorEventItem | null = null) { this.#report('ItemRemoved', { Item, Parent }); }

  createItems(items: Parameters<ItemCreationService["createItems"]>[0], parent: Parameters<ItemCreationService["createItems"]>[1], options?: Parameters<ItemCreationService["createItems"]>[2]) {
    if (!this.itemCreation) throw libraryError(501, 'Item creation requires mapped media storage and metadata.');
    return this.itemCreation.createItems(items, parent, options);
  }

  validateChildren(parent: Parameters<FolderValidationService["validateChildren"]>[0], options: Parameters<FolderValidationService["validateChildren"]>[1]) {
    if (!this.folderValidation) throw libraryError(501, 'Folder validation requires mapped media storage and metadata.');
    return this.folderValidation.validateChildren(parent, options);
  }

  deleteItem(item: Parameters<ItemDeletionService["deleteItem"]>[0], options?: Parameters<ItemDeletionService["deleteItem"]>[1], parent?: Parameters<ItemDeletionService["deleteItem"]>[2], notifyParentItem?: Parameters<ItemDeletionService["deleteItem"]>[3], channelAccess?: ChannelAdmission) {
    if (!this.itemDeletion) throw libraryError(501, 'Item deletion requires mapped media storage and metadata.');
    return this.itemDeletion.deleteItem(item, options, parent, notifyParentItem, channelAccess);
  }

  deleteQueryItemsUnsafeFast(query: Parameters<UnsafeItemDeletionService["deleteQueryItems"]>[0], options: Parameters<UnsafeItemDeletionService["deleteQueryItems"]>[1]) {
    if (!this.unsafeItemDeletion) throw libraryError(501, 'Batch deletion requires the native entity lifecycle.');
    return this.unsafeItemDeletion.deleteQueryItems(query, options);
  }

  async getPhysicalScanRoots({ collectionId, signal }: { collectionId?: string | null; signal?: AbortSignal } = {}) {
    return this.#runWithStates(async db => {
      const baseRows = await loadPostgresNavigationRows(db, collectionId);
      const items = baseRows.filter(row => row.Type !== 'PLACEHOLDER').map(row => mapRecord(row))
        .filter((item): item is NativeItemEntity => item !== null);
      const byId = new Map(items.map(item => [idKey(item.Id), item]));
      const collections = items.filter(item => itemType(item) === 'CollectionFolder');
      let selectedCollections = collections;
      if (collectionId != null) {
        const collection = byId.get(idKey(collectionId));
        if (!collection || itemType(collection) !== 'CollectionFolder') throw libraryError(404, 'Collection folder not found.');
        selectedCollections = [collection];
      }

      const roots = new Map<string, PhysicalFolder>();
      if (collectionId == null) {
        for (const item of items) {
          if (physicalFolder(item) && itemType(byId.get(idKey(item.ParentId))) === 'AggregateFolder') {
            roots.set(idKey(item.Id), item);
          }
        }
      }
      for (const collection of selectedCollections) {
        for (const item of physicalFoldersForCollection(collection, items, byId)) roots.set(idKey(item.Id), item);
      }

      return outermostPhysicalFolders([...roots.values()])
        .sort((left, right) => left.Path.localeCompare(right.Path, 'en') || idKey(left.Id).localeCompare(idKey(right.Id), 'en'));
    }, { signal, readOnly: true, lockTimeoutMs: 250 });
  }

  async load(db: PostgresDatabase, user: LibraryUser | null | undefined, { includeUserData = true, baseRows, deliveryItem, signal,
    includeFolderLinks = false, includeLinkGraph = true, channelAccess, expandPath = this.options.expandPath }: LibraryLoadOptions = {}): Promise<LibraryQueryState> {
    if (baseRows === undefined) throw new TypeError('LibraryService.load requires SQL-scoped baseRows.');
    if (!this.options.userRoot && this.options.programDataPath) {
      const rootPaths = /^[A-Za-z]:[\\/]|^\\\\/u.test(this.options.programDataPath) ? path.win32 : path.posix;
      const rootPath = this.options.userRootPath ?? rootPaths.join(this.options.programDataPath, 'root', 'default');
      const nativeType = 'MediaBrowser.Controller.Entities.UserRootFolder';
      const id = getNewItemId(rootPath, nativeType, { programDataPath: this.options.programDataPath, enableCaseSensitiveItemIds: this.options.configuration.EnableCaseSensitiveItemIds });
      // ManagedFileSystem leaves DirectoryInfo timestamps at MinValue, so
      // ResolverHelper uses the initialization time for this transient root.
      this.options.userRoot = { Id: guid(id).toUpperCase(), Type: nativeType, Name: rootPaths.basename(rootPath), Path: rootPath, ParentId: EMPTY_ID, IsFolder: true, IsRoot: true, IsLocked: /\[dontfetchmeta\]/i.test(rootPath), SourceType: 'Library', MediaType: 'Unknown', DateCreated: this.clock().toISOString(), DateModified: MIN_DATE, DateLastSaved: MIN_DATE, Data: '{}' };
    }
    const loadUserData = Boolean(user && includeUserData);
    const state: LibraryStateDraft = await loadLibrary<PostgresDatabase>(db, { ...this.options, expandPath }, {
      baseRows, deliveryItem, includeFolderLinks, includeLinkGraph, includeUserData: loadUserData, userId: user?.Id, signal,
    });
    state.library = this;
    const storedRoot = userRootItem(state);
    const hostedRoot = this.rootHost?.userRootFolder;
    const liveRoot = hostedRoot && sameId(hostedRoot.Id, this.options.userRoot?.Id)
      ? hostedRoot : storedRoot && this.itemCreation?.getCachedItemById(storedRoot.Id);
    if (liveRoot) {
      state.adoptItem(liveRoot);
      state.liveUserRoot = liveRoot;
    }
    for (const item of state.items) this.bindChannelAccess(item, state);
    const scope = this.#stateScopes.getStore();
    const rootFrame = scope?.readyRootFrames.get(user ? idKey(user.Id) : null);
    if (rootFrame) state.rootNavigation = { user, frame: rootFrame };
    const channelItems = channelAccess ?? scope?.channelAccess;
    state.channelCanDelete = target => {
      if (!this.channels) return false;
      if (!channelItems) throw new TypeError('Channel deletion permission requires an admitted item scope.');
      return channelItems.canDelete(target);
    };
    if (scope?.active) {
      scope.states.add(state);
      const dispose = state.dispose.bind(state);
      state.dispose = async options => { try { await dispose(options); } finally { scope.states.delete(state); } };
    }
    try {
    // DTO and count callbacks retain this query state after its fields are installed.
    let completedState: LibraryQueryState;
    state.now = dateText(this.clock().toISOString());
    const visible = state.visible = (item: NativeItemEntity) => visibleItem(item, user, state, this.options);
    state.getChildCount = item => this.getDtoChildCount(item, completedState, user);
    const imageArtists = new Map<string, Promise<NativeItemEntity | null | undefined>>();
    state.getImageArtist = name => {
      if (!imageArtists.has(name)) imageArtists.set(name, this.#getArtistPostgres(db, name));
      return imageArtists.get(name);
    };
    const dtoArtists = new Map<string, NativeItemEntity[]>();
    state.getDtoArtists = async names => {
      const missing = [...new Set(names)].filter(name => !dtoArtists.has(name));
      if (missing.length) {
        const idsByName = await queryPostgresDtoArtistIds(db, missing);
        const rows = await loadPostgresRowsByIds(db, [...new Set([...idsByName.values()].flat())]);
        const artistsById = new Map<string, NativeItemEntity>(rows.map(row => {
          const artist = mapRecord(row);
          if (!artist) throw new TypeError('An artist row requires a known native item.');
          artist.Path = expandPath?.(artist.Path) ?? artist.Path;
          return [idKey(artist.Id), artist];
        }));
        for (const [name, ids] of idsByName) dtoArtists.set(name, ids.map(id => artistsById.get(idKey(id))).filter(item => item !== undefined));
        const missingImages = [...artistsById.values()].filter(artist => !state.dtoRelations.imageRowsByItem.has(idKey(artist.Id)));
        for (const artist of missingImages) state.dtoRelations.imageRowsByItem.set(idKey(artist.Id), []);
        if (missingImages.length) for (const image of await readNativeImageRows(db, missingImages.map(artist => artist.Id))) {
          const images = state.dtoRelations.imageRowsByItem.get(idKey(image.ItemId));
          if (!images) throw new TypeError('The artist image row is outside the requested item scope.');
          images.push(image);
        }
      }
      return new Map(names.map(name => [name, dtoArtists.get(name)]));
    };
    state.getItemCounts = async item => {
      if (!Object.hasOwn(dtoItemCountKinds, item.Type)) return undefined;
      await this.#prefetchItemCounts([item], completedState, user);
      return state.dtoItemCounts?.get(idKey(item.Id));
    };
    state.newUserView = item => this.#userViews?.createdInThisInstance(item.Id) === true;
    const scopedIds = state.items
      .filter(item => item !== state.transientUserRoot).map(item => item.Id);
    const valueLinks = state.relationPresence.ItemValuesMap ? await db.rows('ItemValuesMap', { whereIn: { ItemId: scopedIds } }) : [];
    const valueIds = [...new Set(valueLinks.map(link => link.ItemValueId))];
    const values = valueIds.length ? await db.rows('ItemValues', { whereIn: { ItemValueId: valueIds } }) : [];
    state.itemValues = values;
    state.itemValueLinks = valueLinks;
    state.valuesFor = (item, type) => valueLinks.filter(link => sameId(link.ItemId, item.Id))
      .map(link => values.find(value => sameId(value.ItemValueId, link.ItemValueId)))
      .filter((value): value is ItemValueRow => value !== undefined && value.Type === type).map(value => value.CleanValue);
    const valuesById = new Map(values.map(value => [idKey(value.ItemValueId), value]));
    const minimumValuesByItem = new Map<string, Map<number, string>>();
    for (const link of valueLinks) {
      const value = valuesById.get(idKey(link.ItemValueId));
      if (!value || ![0, 1, 3].includes(value.Type)) continue;
      const itemId = idKey(link.ItemId);
      let itemValues = minimumValuesByItem.get(itemId);
      if (!itemValues) minimumValuesByItem.set(itemId, itemValues = new Map());
      const current = itemValues.get(value.Type);
      if (current === undefined || binaryCompare(value.CleanValue, current) < 0) {
        itemValues.set(value.Type, value.CleanValue);
      }
    }
    const peopleLinks = state.relationPresence.PeopleBaseItemMap ? await db.rows('PeopleBaseItemMap', { whereIn: { ItemId: scopedIds } }) : [];
    const peopleIds = [...new Set(peopleLinks.map(link => link.PeopleId))];
    const people = peopleIds.length ? await db.rows('Peoples', { whereIn: { Id: peopleIds } }) : [];
    state.people = people;
    state.peopleLinks = peopleLinks;
    const peopleLinksByItem = new Map<string, PostgresRuntimeTables['PeopleBaseItemMap'][]>(
      state.items.map(item => [idKey(item.Id), []]));
    for (const link of peopleLinks) {
      const key = idKey(link.ItemId);
      let links = peopleLinksByItem.get(key);
      if (!links) peopleLinksByItem.set(key, links = []);
      links.push(link);
    }
    state.dtoRelations.peopleLinksByItem = peopleLinksByItem;
    state.dtoRelations.peopleById = new Map(people.map(person => [idKey(person.Id), person]));
    state.relatedItems = nameItem => {
      const ids = new Set<string>();
      if (nameItem.Type === 'Person') {
        for (const person of people.filter(person => person.Name === nameItem.Name)) for (const link of peopleLinks.filter(link => sameId(link.PeopleId, person.Id))) ids.add(idKey(link.ItemId));
      } else {
        const typeIds: Readonly<Record<string, readonly number[]>> = { Genre: [2], MusicGenre: [2], MusicArtist: [0, 1], Studio: [3] };
        const types = typeIds[nameItem.Type] ?? [];
        for (const value of values.filter(value => types.includes(value.Type) && value.CleanValue === repositoryCleanName(nameItem))) for (const link of valueLinks.filter(link => sameId(link.ItemValueId, value.ItemValueId))) ids.add(idKey(link.ItemId));
      }
      return [...ids].map(id => state.byId.get(id)).filter(item => item !== undefined);
    };
    state.userData = new Map();
    state.userDataRows = state.repositoryUserDataRows;
    const userDataRowsByItem = new Map<string, UserDataRow[]>();
    for (const row of state.userDataRows) {
      const key = idKey(row.ItemId);
      let rows = userDataRowsByItem.get(key);
      if (!rows) userDataRowsByItem.set(key, rows = []);
      rows.push(row);
    }
    const rowsFor = state.rowsFor = (item: Pick<NativeItemEntity, 'Id'>) => userDataRowsByItem.get(idKey(item.Id)) ?? [];
    const orderRowsByItem = loadUserData ? userDataRowsByItem : new Map<string, UserDataRow[]>();
    const addOrderRows = (rows: readonly UserDataRow[]) => { for (const row of rows) {
      const key = idKey(row.ItemId);
      let entry = orderRowsByItem.get(key);
      if (!entry) orderRowsByItem.set(key, entry = []);
      entry.push(row);
    } };
    const orderRowsFor = state.orderRowsFor = (item: NativeItemEntity) => orderRowsByItem.get(idKey(item.Id)) ?? [];
    let seriesPlayedDates: Map<unknown, string> | null = null;
    const rebuildSeriesPlayedDates = () => {
      seriesPlayedDates = new Map();
      for (const member of state.items) {
        const date = latestUserDataDate(orderRowsFor(member), row => row.Played);
        if (date == null) continue;
        const key = member.SeriesPresentationUniqueKey ?? null;
        const previous = seriesPlayedDates.get(key);
        if (previous == null || dateTicks(date) > dateTicks(previous)) {
          seriesPlayedDates.set(key, date);
        }
      }
    };
    state.repositorySortValue = (item, column, query) => {
      if (column === 'SeriesDatePlayed') {
        if (seriesPlayedDates === null) rebuildSeriesPlayedDates();
        const hasSearch = query?.searchterm != null && query.searchterm !== '';
        if (!hasSearch && item.PresentationUniqueKey == null) return null;
        return seriesPlayedDates?.get(item.PresentationUniqueKey ?? null) ?? null;
      }
      const type = { Artist: 0, AlbumArtist: 1, Studio: 3 }[column];
      if (type === undefined) throw libraryError(501, `Unsupported repository sort value: ${column}`);
      return minimumValuesByItem.get(idKey(item.Id))?.get(type) ?? null;
    };
    if (loadUserData) for (const item of state.items) {
      let keyedItem = item;
      if (['Episode', 'Season'].includes(item.Type)) {
        keyedItem = { ...item, Series: resolveSeries(item, state.byId) };
      }
      state.userData.set(idKey(item.Id), await readUserDataRows(db, keyedItem, rowsFor(item)));
    }
    const alternatesByPrimary: ItemMap = state.alternatesByPrimary = new Map();
    const foldersByPresentationKey: ItemMap = state.foldersByPresentationKey = new Map();
    const linkedChildrenByParent: ItemMap = state.linkedChildrenByParent = new Map();
    for (const item of state.items) {
      if (repositoryIdPresent(item, 'PrimaryVersionId')) {
        const key = idKey(repositoryValue(item, 'PrimaryVersionId'));
        let alternates = alternatesByPrimary.get(key);
        if (!alternates) alternatesByPrimary.set(key, alternates = []);
        alternates.push(item);
      }
      if (item.IsFolder && item.PresentationUniqueKey) {
        let folders = foldersByPresentationKey.get(item.PresentationUniqueKey);
        if (!folders) foldersByPresentationKey.set(item.PresentationUniqueKey, folders = []);
        folders.push(item);
      }
    }
    for (const link of state.links) {
      const key = idKey(link.ParentId);
      let children = linkedChildrenByParent.get(key);
      if (!children) linkedChildrenByParent.set(key, children = []);
      const child = state.byId.get(idKey(link.ChildId));
      if (child) children.push(child);
    }
    const descendantCandidateCache = new Map<string, NativeItemEntity[]>();
    const descendantCandidates = (folder: NativeItemEntity) => {
      const key = idKey(folder.Id);
      const cached = descendantCandidateCache.get(key);
      if (cached) return cached;
      const candidates = new Map(state.descendants(folder).map(item => [idKey(item.Id), item]));
      for (const child of linkedChildrenByParent.get(key) ?? []) {
        candidates.set(idKey(child.Id), child);
        if (child.IsFolder) for (const item of state.descendants(child)) candidates.set(idKey(item.Id), item);
      }
      const result = [...candidates.values()];
      descendantCandidateCache.set(key, result);
      return result;
    };
    const countableLeafCache = new Map<string, NativeItemEntity[]>();
    const countableLeaves = state.countableLeaves = (folder: NativeItemEntity,
      { includeOwnedItems = false, mergePresentationKey = false }: LeafOptions = {}) => {
      const cacheKey = `${idKey(folder.Id)}:${includeOwnedItems ? 'all' : 'default'}:${mergePresentationKey ? 'merged' : 'single'}`;
      const cached = countableLeafCache.get(cacheKey);
      if (cached) return cached;
      const members = mergePresentationKey && folder.PresentationUniqueKey
        ? foldersByPresentationKey.get(folder.PresentationUniqueKey) ?? [folder]
        : [folder];
      const candidates = new Map<string, NativeItemEntity>();
      for (const member of members) for (const item of descendantCandidates(member)) candidates.set(idKey(item.Id), item);
      const leaves = [...candidates.values()].filter(item => {
        if (item.IsFolder || item.IsVirtualItem || !visible(item)) return false;
        if (includeOwnedItems) return true;
        if (nonemptyId(item.OwnerId) && item.ExtraType == null) return false;
        if (nonemptyId(item.PrimaryVersionId)) {
          const primary = state.byId.get(idKey(item.PrimaryVersionId));
          if (primary && sameId(repositoryTopParentId(primary), repositoryTopParentId(item))) return false;
        }
        return true;
      });
      countableLeafCache.set(cacheKey, leaves);
      return leaves;
    };
    const playedVersionFamilies = new Set(state.items
      .filter(item => rowsFor(item).some(row => row.Played))
      .map(versionFamilyKey));
    const leafIsPlayed = state.leafIsPlayed = (item: NativeItemEntity) => playedVersionFamilies.has(versionFamilyKey(item));
    state.isPlayed = item => item.IsFolder ? countableLeaves(item).every(leafIsPlayed) : leafIsPlayed(item);

    const resumeWinnerBuckets = new Map<string, Map<'undated' | 'dated', { item: NativeItemEntity; lastPlayedDate: string | null }>>();
    for (const item of state.items) {
      const rows = rowsFor(item);
      if (!rows.some(row => row.PlaybackPositionTicks > 0n)) continue;
      const family = versionFamilyKey(item);
      const lastPlayedDate = latestUserDataDate(rows, row => row.PlaybackPositionTicks > 0n);
      let winners = resumeWinnerBuckets.get(family);
      if (!winners) resumeWinnerBuckets.set(family, winners = new Map());
      const bucket = lastPlayedDate == null ? 'undated' : 'dated';
      const previous = winners.get(bucket);
      const played = lastPlayedDate == null ? null : dateTicks(lastPlayedDate);
      const previousPlayed = previous?.lastPlayedDate == null ? null : dateTicks(previous.lastPlayedDate);
      if (!previous || played != null && played > (previousPlayed ?? 0n)
        || played === previousPlayed && idKey(item.Id) < idKey(previous.item.Id)) {
        winners.set(bucket, { item, lastPlayedDate });
      }
    }
    const resumeWinnerIds = state.resumeWinnerIds = new Map([...resumeWinnerBuckets].map(([family, buckets]) =>
      [family, new Set([...buckets.values()].map(entry => idKey(entry.item.Id)))]));
    state.isResumable = item => {
      if (!item.IsFolder) return resumeWinnerIds.get(versionFamilyKey(item))?.has(idKey(item.Id)) ?? false;
      if (!['Series', 'Season'].includes(item.Type)) return false;
      if (countableLeaves(item, { includeOwnedItems: true })
        .some(leaf => rowsFor(leaf).some(row => row.PlaybackPositionTicks > 0n))) return true;
      return new Set(countableLeaves(item).map(leafIsPlayed)).size > 1;
    };

    // Native DatePlayed ordering aggregates every user-data key and the direct
    // alternate versions of a primary. DTO projection still uses readUserData's
    // preferred key, so sorting cannot change the UserData object clients see.
    const rebuildOrderUserData = () => {
      const orderUserData: OrderUserData = new Map(state.userData);
      for (const item of state.items) {
        const rows = [...orderRowsFor(item)];
        if (!nonemptyId(item.PrimaryVersionId)) {
          for (const alternate of alternatesByPrimary.get(idKey(item.Id)) ?? []) rows.push(...orderRowsFor(alternate));
        }
        orderUserData.set(idKey(item.Id), {
          ...orderUserData.get(idKey(item.Id)),
          LastPlayedDate: latestUserDataDate(rows),
        });
      }
      return orderUserData;
    };
    state.orderUserData = loadUserData ? rebuildOrderUserData() : state.userData;
    let allUserDataLoad: Promise<void> | null = null;
    state.ensureAllUserDataForOrdering = () => {
      if (user) return Promise.resolve();
      allUserDataLoad ??= state.loadAllRepositoryUserData().then(rows => {
        addOrderRows(rows);
        state.orderUserData = rebuildOrderUserData();
        seriesPlayedDates = null;
      });
      return allUserDataLoad;
    };
    completedState = Object.assign(state, {
      library: state.library, channelCanDelete: state.channelCanDelete, now: state.now, visible: state.visible,
      getChildCount: state.getChildCount, getImageArtist: state.getImageArtist, getDtoArtists: state.getDtoArtists,
      getItemCounts: state.getItemCounts, newUserView: state.newUserView, itemValues: state.itemValues,
      itemValueLinks: state.itemValueLinks, valuesFor: state.valuesFor, people: state.people,
      peopleLinks: state.peopleLinks, relatedItems: state.relatedItems, userData: state.userData,
      orderUserData: state.orderUserData, userDataRows: state.userDataRows, rowsFor: state.rowsFor,
      orderRowsFor: state.orderRowsFor, repositorySortValue: state.repositorySortValue,
      alternatesByPrimary: state.alternatesByPrimary, foldersByPresentationKey: state.foldersByPresentationKey,
      linkedChildrenByParent: state.linkedChildrenByParent, countableLeaves: state.countableLeaves,
      leafIsPlayed: state.leafIsPlayed, isPlayed: state.isPlayed, resumeWinnerIds: state.resumeWinnerIds,
      isResumable: state.isResumable, ensureAllUserDataForOrdering: state.ensureAllUserDataForOrdering,
    });
    return completedState;
    } catch(error) { await state.dispose({session:db}); throw error; }
  }

  async #folderStats(db: PostgresDatabase, folderIds: readonly string[], user: LibraryUser | null | undefined, state: LibraryQueryState,
    { visibility, signal }: { visibility?: ItemVisibility; signal?: AbortSignal } = {}): Promise<ReadonlyMap<string, FolderPlayStats>> {
    if (!user || !folderIds.length) return new Map();
    let effectiveVisibility = visibility;
    if (!effectiveVisibility) {
      effectiveVisibility = await this.#postgresVisibility(state, user);
    }
    return queryPostgresFolderStats(db, folderIds, user.Id, { visibility: effectiveVisibility, signal });
  }

  async #loadPostgresItemState(db: PostgresDatabase, ids: readonly string[], user: LibraryUser | null | undefined,
    { includeUserData = true, includeFolderStats = true, navigationRows = [], deliveryItem, signal }:
      { includeUserData?: boolean; includeFolderStats?: boolean; navigationRows?: readonly NativeItemRow[];
        deliveryItem?: string; signal?: AbortSignal } = {}): Promise<LibraryQueryState> {
    const loaded = await loadPostgresItemGraph(db, ids, { signal });
    const requestedIds = new Set(ids.map(idKey));
    const hasRequestedFolder = loaded.some(row => requestedIds.has(idKey(row.Id)) && row.IsFolder === true);
    const restrictFolders = user?.Policy?.EnableAllFolders !== true || Boolean(user?.Policy?.BlockedMediaFolders?.length);
    if (user && includeUserData && includeFolderStats && hasRequestedFolder && !navigationRows.length && restrictFolders) {
      navigationRows = await loadPostgresNavigationRows(db, undefined, { signal });
    }
    const graphRows = [...new Map([...navigationRows, ...loaded].map(row => [idKey(row.Id), row])).values()];
    const itemRows = graphRows.filter(row => requestedIds.has(idKey(row.Id)));
    const state = await this.load(db, user, { includeUserData, baseRows: graphRows, deliveryItem, signal });
    if (user && includeUserData && includeFolderStats) {
      state.folderStats = await this.#folderStats(db,
        itemRows.filter(row => row.IsFolder === true).map(row => row.Id), user, state, { signal });
    }
    return state;
  }

  async loadNavigation(db: PostgresDatabase, user: LibraryUser | null | undefined, { baseRows, ...options }: LibraryLoadOptions = {}) {
    const state = await this.load(db, user, { ...options,
      baseRows: baseRows ?? await loadPostgresNavigationRows(db, undefined, { signal: options.signal }) });
    try { await this.#prepareRootNavigation(db, user, state); return state; }
    catch (error) { await state.dispose({ session: db }); throw error; }
  }

  async #prepareRootNavigation(db: PostgresDatabase, user: LibraryUser | null | undefined, state: LibraryQueryState) {
    if (!user) throw libraryError(400, "Value cannot be null. (Parameter 'user')");
    if (state.rootNavigation?.user === user) return state.rootNavigation.frame;
    const scope = this.#stateScopes.getStore();
    const signal = scope?.active ? scope.signal : undefined;
    signal?.throwIfAborted();
    const key = user ? idKey(user.Id) : null;
    const prepare = () => prepareUserRootNavigation({ library: this, session: db, state, user,
      initialItems: ({ root }) => this.#rootChildSequence(db, state, root),
      filterPage: async items => {
        const pageState = await this.load(db, user, { includeUserData: false, signal,
          baseRows: await loadPostgresItemGraph(db, items.map(item => item.Id), { signal }) });
        try {
          for (const item of items) this.adoptLiveItem(pageState, item);
          const mask = [];
          for (const item of items) mask.push(await this.#postgresStandaloneVisible(db, item, user, pageState, {
            checkStandaloneParents: false, skipRelatedNameCheck: true, preparingRoot: true,
          }));
          return mask;
        } finally { await pageState.dispose({ session: db }); }
      } });
    let frame: ScopeRootFrame;
    if (scope?.active) {
      let pending = scope.rootFrames.get(key);
      if (!pending) { pending = prepare(); scope.rootFrames.set(key, pending); }
      frame = await pending;
      scope.readyRootFrames.set(key, frame);
    } else {
      frame = await prepare();
      const dispose = state.dispose.bind(state);
      state.dispose = async options => {
        let primary;
        try { await dispose(options); } catch (error) { primary = error; throw error; }
        finally { await frame.close(primary); }
      };
    }
    state.rootNavigation = { user, frame };
    return frame;
  }

  async navigationChildren(state: LibraryQueryState, user: LibraryUser | null | undefined) {
    if (user) {
      await this.#prepareRootNavigation(state.db, user, state);
      return this.rootChildren(state, user);
    }
    const live = new Map<string, WeakRef<NativeItemEntity>>(), result: NativeItemEntity[] = [];
    const linkedChildren = this.options.linkedChildren;
    let cohort: NativeItemCohort | undefined;
    let winners: Awaited<ReturnType<NativeItemCohort['view']>> | undefined;
    let failure: unknown;
    try {
      if (!linkedChildren) throw new TypeError('Anonymous root navigation requires linked child storage.');
      cohort = await createNativeItemCohort({ linkedChildren, resolveLiveItem: (_id, slot) => live.get(slot)?.deref() });
      let ordinal = 0n;
      for await (const item of this.#rootChildSequence(state.db, state, userRootItem(state))) {
        if (item.Type === 'CollectionFolder' && !visibleLibrary(item, null, this.options.libraryOptions)) continue;
        state.adoptItem(item);
        const slot = await cohort.capture(item, { ordinal: ++ordinal });
        live.set(slot, new WeakRef(item));
      }
      await cohort.flush();
      const source = cohort.orderedPlan(), sql = nativeTextSql(state.db.schemaName);
      winners = await cohort.view({ session: state.db, plan: {
        text: `WITH occurrences AS (${source.text}), ranked AS (
          SELECT min(occurrence."Ordinal") OVER(PARTITION BY ${sql.guidKey('occurrence."Id"')}) AS "Ordinal",
            occurrence."SlotKey",row_number() OVER(PARTITION BY ${sql.guidKey('occurrence."Id"')}
              ORDER BY occurrence."Ordinal" DESC) AS rank FROM occurrences occurrence
        ) SELECT "Ordinal","SlotKey" FROM ranked WHERE rank=1 ORDER BY "Ordinal"`, values: source.values,
      } });
      for (let after = 0n;;) {
        const page = await winners.page({ after, limit: 128 });
        try {
          if (!page.entries.length) return result;
          result.push(...page.entries.map(entry => entry.item));
          after = page.entries[page.entries.length - 1].Ordinal;
        } finally { await page.release(); }
      }
    } catch (error) { failure = error; throw error; }
    finally {
      const errors = [];
      for (const release of [() => winners?.release(), () => cohort?.release(), () => linkedChildren?.flushReleases({ session: state.db })]) {
        try { await release(); } catch (error) { errors.push(error); }
      }
      live.clear();
      if (errors.length) {
        const message = failureProperty(failure, 'message');
        throw new AggregateError(failure ? [failure, ...errors] : errors,
          message == null ? 'Anonymous root catalogue cleanup failed.' : String(message), failure ? { cause: failure } : undefined);
      }
    }
  }

  async #prepareBoxSetRootNavigation(db: PostgresDatabase, user: LibraryUser | null | undefined, state: LibraryQueryState, items: readonly RatedItem[]) {
    if (!user || !items.length) return undefined;
    const ready = this.#stateScopes.getStore()?.readyRootFrames.get(idKey(user.Id));
    if (ready) state.rootNavigation = { user, frame: ready };
    const policy = user.Policy;
    if (!policy) throw new TypeError('Library access requires an authoritative user policy.');
    const parentalFolders = policy.BlockedTags?.length || policy.AllowedTags?.length
      || items.some(item => comparisonItemRating(item, state) != null
        && !preferredMetadataCountryBeforeFolders(item, state).found);
    let context = parentalFolders ? await this.#postgresVisibility(state, user)
      : this.#postgresVisibilityContext(state, user, this.#rootFolderProjection());
    const requiresLookup = async (target: NonNullable<ItemVisibility['boxSetRootLookup']>) => {
      for (let offset = 0; offset < items.length; offset += 128) {
        const batch = items.slice(offset, offset + 128);
        const { boxSetUserRootIds: _unconsumedRootIds, ...visibility } = context;
        const required = await queryPostgresItemPage(db, { ids: batch.map(item => item.Id), limit: 1 }, {
          userId: user.Id, includeOwnedItems: true, includeAlternateVersions: true,
          resumableMode: 'memory', nativeVisibilityProjections: nativeVisibilityProjections(batch),
          visibility: { ...visibility, itemMode: 'standalone', boxSetStandalone: true,
            boxSetRootLookup: target, boxSetChildRatingMode: 'memory' },
        });
        if (required.total > 0) return true;
      }
      return false;
    };
    // Own/parent country and an empty tag policy need no root catalogue. SQL
    // first checks parental access, raw links and explicit empty membership.
    if (!parentalFolders) {
      if (!await requiresLookup('folders')) return context;
      context = await this.#postgresVisibility(state, user);
    }
    if (state.rootNavigation?.user !== user && await requiresLookup('children')) {
      await this.#prepareRootNavigation(db, user, state);
      context = await this.#postgresVisibility(state, user);
    }
    return context;
  }

  async #prepareFolderQueryVisibility(db: PostgresDatabase, user: LibraryUser | null | undefined, state: LibraryQueryState,
    plan: ItemQuerySql, options: ItemQueryOptions) {
    return this.#prepareBoxSetQueryVisibility(db, user, state,
      { includeitemtypes: ['BoxSet'], limit: 1 }, { ...options, scope: {}, nativeItemsPlan: plan });
  }

  async #prepareBoxSetQueryVisibility(db: PostgresDatabase, user: LibraryUser | null | undefined, state: LibraryQueryState,
    query: PostgresItemQuery, options: ItemQueryOptions) {
    if (!user || !options.visibility?.boxSetStandalone) return options;
    if (query.includeitemtypes?.length && !query.includeitemtypes.some(type => type.toLowerCase() === 'boxset')) return options;
    if (state.rootNavigation?.user !== user) {
      const { boxSetUserRootIds: _unconsumedRootIds, ...visibility } = options.visibility;
      const required = await queryPostgresItemPage(db, { ...query, includeitemtypes: ['BoxSet'],
        startindex: 0, limit: 1, enabletotalrecordcount: true, sortby: [], sortorder: [] }, {
        ...options, countByType: false, collapseTypes: null, includeOwnedItems: true,
        includeAlternateVersions: true, groupByPresentationKey: false,
        visibility: { ...visibility, itemMode: 'standalone', scopeTopParentAccess: false,
          boxSetRootLookup: 'children', boxSetChildRatingMode: 'memory' },
      });
      if (required.total > 0) await this.#prepareRootNavigation(db, user, state);
    }
    const context = await this.#postgresVisibility(state, user);
    return { ...options, visibility: { ...options.visibility,
      boxSetUserRootIds: context.boxSetUserRootIds, boxSetRootFoldersPlan: context.boxSetRootFoldersPlan,
      boxSetPathExpansion: context.boxSetPathExpansion } };
  }

  async #filterMediaSourceIds(db: PostgresDatabase, user: LibraryUser | null, ids: readonly string[]) {
    const visible = new Set<string>();
    // The source list is an explicit saved input. Database work remains in
    // bounded batches on the caller's already-admitted SQL session.
    for (let offset = 0; offset < ids.length;) {
      if (!nonemptyId(ids[offset])) throw libraryError(400, "Guid can't be empty (Parameter 'id')");
      const batch = [];
      while (offset < ids.length && batch.length < 128 && nonemptyId(ids[offset])) batch.push(ids[offset++]);
      const state = await this.#loadPostgresItemState(db, [...new Set(batch)], user, { includeUserData: false });
      try {
        const candidates = batch.map(id => state.byId.get(idKey(id))).filter(item => item !== undefined);
        for (const item of await this.#filterPostgresStandalonePage(db, candidates, user, state, { checkStandaloneParents: true })) visible.add(idKey(item.Id));
      } finally { await state.dispose({ session: db }); }
    }
    return visible;
  }

  #postgresPhysicalIds(folders: readonly (PhysicalFolderProjection & { Type: string })[], state: LibraryQueryState) {
    return [...new Map(folders.flatMap<unknown>(folder => folder.Type === 'CollectionFolder'
      ? resolvedPhysicalFolderIds(folder, state) : [repositoryTopParentId(folder) ?? folder.Id])
      .filter(hasStringId).map(id => [idKey(id), id])).values()];
  }

  #excludedSearchRoots(state: LibraryQueryState, user: LibraryUser | null | undefined, section?: HomeSectionOptions) {
    const options = this.options.libraryOptions;
    const folders = state.items.filter(item => item.Type === 'CollectionFolder');
    const identifiers = new Set(section?.excludedFolders?.map(idKey));
    const types = new Set(section?.collectionTypes?.map(type => type.toLowerCase()));
    const excluded = new Set(folders.filter(folder => {
      const { Id } = folder;
      if (section) return identifiers.has(idKey(Id)) || types.size > 0 && !types.has((collectionType(folder) ?? '').toLowerCase());
      return (options instanceof Map
        ? options.get(idKey(Id)) ?? options.get(Id) : options[idKey(Id)] ?? options[Id])?.ExcludeFromSearch;
    }));
    if (!excluded.size) return [];
    // A physical folder can back several libraries. Keep a hit if the user
    // also has a searchable route to it, without widening their access.
    const included = folders.filter(folder => !excluded.has(folder) && visibleLibrary(folder, user, options));
    const shared = new Set(this.#postgresPhysicalIds(included, state).map(idKey));
    const physical = this.#postgresPhysicalIds([...excluded], state).filter(id => !shared.has(idKey(id)));
    return [...physical, ...[...excluded].map(folder => folder.Id)];
  }

  #rootFolderProjection(source?: Pick<RetainedRootSource, 'pathPlan'>): ItemQuerySql {
    if (!source) return Object.freeze({ text: `SELECT NULL::bigint AS "Ordinal",NULL::uuid AS "SlotKey",NULL::bytea AS "Id",NULL::bytea AS "NativeType",
      NULL::bytea AS "Path",NULL::bytea[] AS "PhysicalLocations",NULL::bytea AS "PreferredCountry",NULL::bytea[] AS "Tags" WHERE FALSE`, values: Object.freeze([]) });
    const plan = source.pathPlan(), folders = nativeItemTypes.filter(type => nativeItemDescriptor(type).family === 'folder').map(nativeTextBytes);
    return Object.freeze({ text: `SELECT source.* FROM (${plan.text}) source WHERE source."NativeType"=ANY($${plan.values.length + 1}::bytea[])`,
      values: Object.freeze([...plan.values, folders]) });
  }

  async withRootFolderPlan<Result>(state: CollectionState, operation: (scope: RootQueryScope) => Result | PromiseLike<Result>): Promise<Result> {
    if (typeof operation !== 'function') throw new TypeError('A root-folder plan consumer is required.');
    return this.store.run(async session => {
      const root = userRootItem(state);
      if (!root) return operation(Object.freeze({ session, plan: this.#rootFolderProjection(),
        withSlot() { throw new TypeError('The root-folder slot has no admitted source.'); } }));
      return withPostgresCachedFolderChildren({ session, library: this, item: root }, async (source: RetainedRootSource) => {
        await source.flush();
        return operation(Object.freeze({ session, plan: this.#rootFolderProjection(source), withSlot: source.withSlot.bind(source) }));
      });
    });
  }

  async rootFolderPlan(state: LibraryQueryState) {
    const root = userRootItem(state);
    if (!root) return this.#rootFolderProjection();
    let pending = this.#rootSources.get(state);
    if (!pending) {
      pending = (async () => {
        const retained: { source?: RetainedRootSource } = {};
        try {
          await withPostgresCachedFolderChildren({ session: state.db, library: this, item: root },
            (current: { retain(): RetainedRootSource }) => { retained.source = current.retain(); });
          const source = retained.source;
          if (!source) throw new TypeError('The root-folder slot has no admitted source.');
          const dispose = state.dispose.bind(state);
          state.dispose = async options => { try { await dispose(options); } finally { await source.release(); } };
          return source;
        } catch (error) { await retained.source?.release(); throw error; }
      })();
      this.#rootSources.set(state, pending);
    }
    const source = await pending;
    await source.flush();
    return this.#rootFolderProjection(source);
  }

  async withRootFolderSlot<Result>(state: LibraryQueryState, slot: string, operation: (item: NativeItemEntity) => Result | PromiseLike<Result>): Promise<Result> {
    if (typeof operation !== 'function') throw new TypeError('A root-folder slot consumer is required.');
    await this.rootFolderPlan(state);
    const source = await this.#rootSources.get(state);
    if (!source) throw new TypeError('The root-folder slot has no admitted source.');
    return source.withSlot(slot, operation);
  }

  #postgresVisibility(state: LibraryQueryState, user: LibraryUser): Promise<LibraryItemVisibility>;
  #postgresVisibility(state: LibraryQueryState, user: LibraryUser | null | undefined): Promise<LibraryItemVisibility | undefined>;
  async #postgresVisibility(state: LibraryQueryState, user: LibraryUser | null | undefined) {
    if (!user) return undefined;
    return this.#postgresVisibilityContext(state, user, await this.rootFolderPlan(state));
  }

  #postgresVisibilityContext(state: LibraryQueryState, user: LibraryUser, foldersPlan: ItemQuerySql): LibraryItemVisibility {
    const policy = user.Policy;
    if (!policy) throw new TypeError('Library access requires an authoritative user policy.');
    const libraryFolders = state.items.filter(item => item.Type === 'CollectionFolder');
    const allowedLibraries = state.items
      .filter(item => item.Type === 'CollectionFolder' && visibleLibrary(item, user, this.options.libraryOptions));
    const playlistFolders = this.#rootVirtualChildren(state)
      .filter(item => item.Type === 'PlaylistsFolder');
    const libraryTopParentIds = [...new Map([...this.#postgresPhysicalIds(libraryFolders, state),
      ...libraryFolders.map(item => item.Id)].map(id => [idKey(id), id])).values()];
    const topParentIds = [...new Map([...this.#postgresPhysicalIds(allowedLibraries, state),
      ...allowedLibraries.map(item => item.Id),
      ...playlistFolders.map(item => item.Id)].map(id => [idKey(id), id])).values()];
    const maxRating = user.MaxParentalRatingScore ?? policy.MaxParentalRatingScore ?? policy.MaxParentalRating;
    const maxSubRating = user.MaxParentalRatingSubScore ?? policy.MaxParentalRatingSubScore ?? policy.MaxParentalSubRating;
    return {
      ...(libraryFolders.length ? { topParentIds, libraryTopParentIds } : {}),
      boxSetUserRootIds: state.rootNavigation?.user === user
        ? state.rootNavigation.frame.items.map(item => item.Id) : [],
      boxSetRootFoldersPlan: foldersPlan,
      boxSetPathExpansion: { appDataPath: this.options.expandPath?.('%AppDataPath%') ?? '%AppDataPath%',
        metadataPath: this.options.expandPath?.('%MetadataPath%') ?? '%MetadataPath%' },
      blockedTags: policy.BlockedTags ?? [],
      allowedTags: policy.AllowedTags ?? [],
      maxRating,
      maxSubRating,
      ratingContext: postgresParentalRatingContext(this.options, foldersPlan),
      blockUnratedTypes: policy.BlockUnratedItems ?? [],
    };
  }

  async isItemVisible(item: NativeItemEntity, user: LibraryUser | null | undefined, state: LibraryQueryState, options: VisibilityCheckOptions = {}) {
    return this.#postgresStandaloneVisible(state.db, item, user, state, options);
  }

  async #baseItemVisible(db: PostgresDatabase, item: RatedItem, user: LibraryUser, state: LibraryQueryState, {
    checkStandaloneParents = true, skipRelatedNameCheck = false, skipAllowedTags = false,
    resolveCollectionFolders = null,
  }: VisibilityCheckOptions = {}) {
    const policy = user.Policy;
    if (!policy) throw new TypeError('Library access requires an authoritative user policy.');
    const hasId = (values: readonly unknown[] | null | undefined, id: unknown) => (values ?? []).some(value => sameId(value, id));
    // These overrides precede BaseItem's parental/tag checks in Native.
    if (item.Type === 'Channel') {
      const blocked = policy.BlockedChannels ?? [];
      if (blocked.length ? hasId(blocked, item.Id)
        : policy.EnableAllChannels !== true && !hasId(policy.EnabledChannels, item.Id)) return false;
    }
    if (item.Type === 'CollectionFolder' && !visibleLibrary(item, user, this.options.libraryOptions)) return false;
    const parents = parentChainForItem(item, state);
    let matched: readonly NativeItemEntity[] | undefined;
    const folders = async (): Promise<readonly NativeItemEntity[]> => matched ??= await (resolveCollectionFolders
      ? resolveCollectionFolders(item) : this.getCollectionFolders(item, state));
    const hasTags = policy.BlockedTags?.length || policy.AllowedTags?.length;
    const needsCountry = comparisonItemRating(item, state) != null
      && !preferredMetadataCountryBeforeFolders(item, state).found;
    if (hasTags) {
      // GetInheritedTags consumes own/parent lists before requesting the root
      // membership, then every matched folder list before checking overlap.
      for (const source of [item, ...parents]) requireNativeList(source.Tags, 'collection');
      for (const source of await folders()) requireNativeList(source.Tags, 'collection');
    } else if (needsCountry) await folders();
    if (!visibleItem(item, user, state, { ...this.options, query: false,
      checkStandaloneParents: false, skipRelatedNameCheck: true,
      skipAllowedTags: skipAllowedTags || item.Type === 'Person', playlistVisibilityChecked: true }, matched ?? [])) return false;
    if (checkStandaloneParents) {
      for (const parent of parents) if (!await this.#postgresStandaloneVisible(db, parent, user, state,
        { checkStandaloneParents: false, skipAllowedTags: true, resolveCollectionFolders })) return false;
      if (item.SourceType === 'Channel') {
        if (!nonemptyId(item.ChannelId)) throw libraryError(400, 'Guid cannot be empty.');
        const channel = state.byId.get(idKey(item.ChannelId));
        if (channel?.Type !== 'Channel') throw libraryError(500, 'The source channel is unavailable.');
        // A Channel is its own source. Rechecking that root would require
        // leaf allow-list tags even when it is only a navigation parent.
        if (channel !== item && !await this.#postgresStandaloneVisible(db, channel, user, state,
          { checkStandaloneParents: false, resolveCollectionFolders })) return false;
      } else {
        const last = parents.at(-1);
        const top = last?.Type === 'AggregateFolder' && (last.Path == null || last.Path === '')
          ? parents.at(-2) ?? item : last ?? item;
        if (top.Path != null && top.Path !== '') {
          const collectionFolders = await folders();
          if (collectionFolders.length) {
            const blocked = policy.BlockedMediaFolders ?? [];
            if (blocked.length ? !collectionFolders.some(folder => !hasId(blocked, folder.Id))
              : policy.EnableAllFolders !== true && !collectionFolders.some(folder => hasId(policy.EnabledFolders, folder.Id))) return false;
          }
        }
      }
    }
    const max = user.MaxParentalRatingScore ?? policy.MaxParentalRatingScore ?? policy.MaxParentalRating;
    if (!skipRelatedNameCheck && item.Type !== 'Person' && NAME_TYPES.has(item.Type ?? '')
      && (policy.EnableAllFolders !== true || max != null || policy.BlockUnratedItems?.length
        || policy.BlockedMediaFolders?.length || policy.BlockedTags?.length || policy.AllowedTags?.length)) {
      for await (const ids of postgresNamedItemSourcePages(db, item)) {
        const relatedState = await this.#loadPostgresItemState(db, ids, user, { includeUserData: false });
        const visible = await withCleanup(async () => {
          for (const id of ids) {
            const related = relatedState.byId.get(idKey(id));
            if (await this.#postgresStandaloneVisible(db, related, user, relatedState)) return true;
          }
          return false;
        }, [() => relatedState.dispose({ session: db })], 'Named item visibility cleanup failed.');
        if (visible) return true;
      }
      return false;
    }
    return true;
  }

  async #postgresStandaloneVisible(db: PostgresDatabase, item: RatedItem | null | undefined, user: LibraryUser | null | undefined, state: LibraryQueryState, {
    checkStandaloneParents = true, skipRelatedNameCheck = false, preparingRoot = false,
    skipAllowedTags = false, playlistVisibilityChecked = false,
    resolveCollectionFolders = null,
  }: VisibilityCheckOptions = {}) {
    if (!item) return false;
    if (!user) return true;
    if (item.Type === 'Playlist' && !playlistVisibilityChecked) {
      const managed = isManagedPlaylistPath(item.Path, this.#playlistSharingOption(user));
      if (!managed && !await this.#baseItemVisible(db, item, user, state,
        { checkStandaloneParents, skipRelatedNameCheck, skipAllowedTags, resolveCollectionFolders })) return false;
      return queryPostgresPlaylistAccess(db, item, {
        ...this.#playlistSharingOption(user), user, signal: this.#stateScopes.getStore()?.signal,
        visibility: buildPostgresPlaylistVisibility(state.items, user, this.options.libraryOptions),
      });
    }
    if (item.Type !== 'BoxSet') {
      return this.#baseItemVisible(db, item, user, state,
        { checkStandaloneParents, skipRelatedNameCheck, skipAllowedTags, resolveCollectionFolders });
    }
    const linked = await db.rows('LinkedChildren', {
      where: { ParentId: item.Id },
      columns: ['ParentId'],
      limit: 1,
    });
    if (isLegacyBoxSet(item, linked.length > 0, this.options.programDataPath)) {
      return this.#baseItemVisible(db, item, user, state,
        { checkStandaloneParents, skipRelatedNameCheck, skipAllowedTags, resolveCollectionFolders });
    }
    const visibility = preparingRoot ? await this.#postgresVisibility(state, user)
      : await this.#prepareBoxSetRootNavigation(db, user, state, [item]);
    const page = await queryPostgresItemPage(db, { ids: [item.Id], limit: 1 }, {
      userId: user.Id,
      includeOwnedItems: true,
      includeAlternateVersions: true,
      resumableMode: 'memory',
      nativeVisibilityProjections: nativeVisibilityProjections([item]),
      visibility: {
        ...visibility,
        itemMode: 'standalone',
        boxSetStandalone: true,
        boxSetChildRatingMode: 'memory',
      },
    });
    return page.total === 1;
  }

  async #postgresChildCountRequest(item: NativeItemEntity, state: LibraryQueryState, user: LibraryUser | null | undefined): Promise<DtoChildCountRequest | { count: number }> {
    let needsRoot = false;
    const viewType = item.Type === 'UserView' ? collectionType(item) : null;
    let sources = childCountSourceIds(item, state, user, { ...this.options,
      rootChildren: () => { needsRoot = true; return []; } });
    if (needsRoot || viewType === 'folders') {
      await this.#prepareRootNavigation(state.db, user, state);
      sources = childCountSourceIds(item, state, user, { ...this.options,
        rootChildren: (current, reader) => this.rootChildren(current, reader) });
    }
    if (viewType === 'folders') {
      return { count: this.rootChildren(state, user).length };
    }
    if ((viewType === 'movies' || viewType === 'tvshows') && Array.isArray(sources) && !sources.length) {
      return { count: (await this.userViews.menu(viewType, item, state.db, state)).length };
    }
    const displayParent = item.Type === 'UserView' && sources == null
      ? state.byId.get(idKey(nonemptyId(item.DisplayParentId) ? item.DisplayParentId : item.ParentId))
      : null;
    const displaySources = displayParent?.Type === 'CollectionFolder'
      ? resolvedPhysicalFolderIds(displayParent, state)
      : displayParent?.IsFolder ? [displayParent.Id] : [];
    return {
      key: idKey(item.Id),
      parentIds: sources?.length ? sources : displaySources.length ? displaySources : [item.Id],
      linkEligible: !Array.isArray(sources) || sources.length > 0
        || item.Type === 'CollectionFolder' && user != null,
    };
  }

  async #prefetchItemCounts(items: readonly NativeItemEntity[], state: LibraryQueryState, user: LibraryUser | null | undefined) {
    const missing = items.filter(item => Object.hasOwn(dtoItemCountKinds, item.Type)
      && !state.dtoItemCounts?.has(idKey(item.Id)));
    if (!missing.length) return;
    state.dtoItemCountContext ??= this.#namedQueryContext(state.db, user);
    const context = await state.dtoItemCountContext;
    const counts = await queryPostgresDtoItemCounts(state.db, missing, { ...context, userId: user?.Id });
    state.dtoItemCounts ??= new Map();
    for (const [id, value] of counts) state.dtoItemCounts.set(id, value);
  }

  prefetchPostgresDtos(items: readonly NativeItemEntity[], state: LibraryQueryState, user: LibraryUser | null | undefined, selected: DtoSelection,
    options?: { artistBatch?: boolean }) {
    return this.#prefetchPostgresDtos(items, state, user, selected, options);
  }

  async #prefetchPostgresDtos(items: readonly DtoItem[], state: LibraryQueryState, user: LibraryUser | null | undefined, selected: DtoSelection,
    { artistBatch = true }: { artistBatch?: boolean } = {}) {
    // A latest-media page may project the same item more than once. Prefetch
    // caches by identity; repeated requests must not multiply its child counts.
    items = [...new Map(items.map(item => [idKey(item.Id), item])).values()];
    const scope = this.#stateScopes.getStore();
    const signal = scope?.active ? scope.signal : undefined;
    signal?.throwIfAborted();
    const programs = items.filter(item => item.Type === 'LiveTvProgram');
    if (programs.length) state.dtoProgramRecordingInfo = await queryPostgresProgramRecordingInfo(state.db, programs.map(item => item.Id), signal);
    const channels = items.filter(item => item.Type === 'LiveTvChannel');
    if (channels.length && selected.addCurrentProgram !== false) {
      await this.#prefetchCurrentProgramDtos(channels, state, user, selected, signal);
    }
    if (artistBatch) {
      const names = [...new Set(items.flatMap(item => ['Audio', 'AudioBook', 'MusicAlbum', 'MusicVideo'].includes(item.Type)
        ? [...(item.Artists ?? []), ...(item.AlbumArtists ?? [])].filter((name): name is string => name != null && !!clrTrim(name)) : []))];
      state.dtoImageArtistsBatch = await state.getDtoArtists(names);
    }
    await prefetchPostgresDtoRelations(items, state, user, selected, this.options);
    if (selected.fields.has('itemcounts')) await this.#prefetchItemCounts(items, state, user);
    if (!user) return;
    const implicitCountItems = items.filter(item => item.IsFolder
      && ['MusicAlbum', 'Season', 'Playlist'].includes(item.Type)
      && (item.SourceType == null || item.SourceType === 'Library' || item.SourceType === 0));
    if (implicitCountItems.length) state.dtoLinkedChildCounts = await queryPostgresLinkedChildCounts(state.db,
      implicitCountItems.map(item => item.Id));
    if (!selected.fields.has('childcount')) return;
    const cached = new Map<string, number>();
    const requests: DtoChildCountRequest[] = [];
    for (const item of items) {
      if (!item.IsFolder) continue;
      const request = await this.#postgresChildCountRequest(item, state, user);
      if ('count' in request) cached.set(idKey(item.Id), request.count);
      else requests.push(request);
    }
    if (requests.length) {
      const hideMissing = !(user.DisplayMissingEpisodes ?? user.Configuration?.DisplayMissingEpisodes);
      const { topParentIds: _ignoredTopParents, ...visibility } = await this.#postgresVisibility(state, user) ?? {};
      const counts = await queryPostgresDtoChildCounts(state.db, requests,
        hideMissing ? { ismissing: false } : {}, {
          userId: user.Id,
          visibility,
        });
      for (const [key, count] of counts) cached.set(key, count);
    }
    state.dtoChildCounts = cached;
  }

  async #filterPostgresStandalonePage<Item extends RatedItem>(db: PostgresDatabase, items: readonly Item[], user: LibraryUser | null | undefined, state: LibraryQueryState, {
    skipRelatedNameCheck = false,
    checkStandaloneParents = false, signal,
  }: Pick<VisibilityCheckOptions, "skipRelatedNameCheck" | "checkStandaloneParents"> & { signal?: AbortSignal } = {}): Promise<readonly Item[]> {
    signal?.throwIfAborted();
    if (!user || !items.length) return items;
    if (checkStandaloneParents) return this.#filterPostgresStandaloneBatch(db, items, user, state, signal);
    const boxSetIds = items.filter(item => item.Type === 'BoxSet').map(item => item.Id);
    const linkTypes = boxSetIds.length ? await queryPostgresLinkTypes(db, boxSetIds, { signal }) : new Map();
    const modernBoxSets = new Set(items.filter(item => item.Type === 'BoxSet'
      && !isLegacyBoxSet(item, linkTypes.has(idKey(item.Id)), this.options.programDataPath))
      .map(item => idKey(item.Id)));
    const modernVisibility = modernBoxSets.size ? await this.#prepareBoxSetRootNavigation(db, user, state,
      items.filter(item => modernBoxSets.has(idKey(item.Id)))) : undefined;
    const entityAccess = items.filter(item => !modernBoxSets.has(idKey(item.Id)) && (item.SourceType === 'Channel'
      || ['LiveTvChannel', 'LiveTvProgram'].includes(item.Type ?? '')));
    const entityKeys = new Set(entityAccess.map(item => idKey(item.Id)));
    const ordinary = items.filter(item => !modernBoxSets.has(idKey(item.Id)) && !entityKeys.has(idKey(item.Id)));
    const baseVisibility = ordinary.length ? await this.#postgresVisibility(state, user) : undefined;
    const queryVisibleIds = async (candidates: readonly RatedItem[], visibility: ItemVisibility, nameAccessTypes: readonly string[] = []) => {
      const result: string[] = [];
      for (let offset = 0; offset < candidates.length; offset += 128) {
        const batch = candidates.slice(offset, offset + 128);
        const page = await queryPostgresItemPage(db, { ids: batch.map(item => item.Id) }, {
          scope: { ids: batch.map(item => item.Id) },
          userId: user.Id, signal, omitTotal: true,
          includeOwnedItems: true,
          includeAlternateVersions: true,
          resumableMode: 'memory',
          nameAccessTypes,
          requireRelatedNameAccess: nameAccessTypes.length > 0,
          memorySortConfiguration: this.options.configuration,
          memoryRatingContext: visibility.ratingContext,
          nativeVisibilityProjections: nativeVisibilityProjections(batch),
          visibility,
        });
        result.push(...page.rows.map(row => idKey(row.Id)));
      }
      return result;
    };
    const relatedNameTypes = skipRelatedNameCheck ? [] : [...NAME_TYPES];
    const visible = new Set(await queryVisibleIds(ordinary, {
      ...baseVisibility,
      itemMode: 'standalone',
      scopeTopParentAccess: false,
    }, relatedNameTypes));
    // DTO batches invoke IsVisible after repository paging. The separate
    // direct-item reader invokes IsVisibleStandalone, including parent/channel
    // access. Neither check changes the repository's count or page window.
    for (const item of entityAccess) if (await this.#postgresStandaloneVisible(db, item, user, state, {
      checkStandaloneParents, skipRelatedNameCheck,
    })) visible.add(idKey(item.Id));
    const modern = items.filter(item => modernBoxSets.has(idKey(item.Id)));
    for (const key of await queryVisibleIds(modern, {
      ...modernVisibility,
      itemMode: 'standalone',
      boxSetStandalone: true,
      boxSetChildRatingMode: 'memory',
    })) visible.add(key);

    const playlistVisibility = buildPostgresPlaylistVisibility(state.items, user,
      this.options.libraryOptions);
    const visiblePlaylists = ordinary.filter(item => item.Type === 'Playlist'
      && visible.has(idKey(item.Id)));
    if (visiblePlaylists.length) {
      const playlistAccess = await queryPostgresPlaylistAccessBatch(db, visiblePlaylists, {
        ...this.#playlistSharingOption(user), user, signal,
        visibility: playlistVisibility,
      });
      for (const item of visiblePlaylists) {
        if (playlistAccess.get(idKey(item.Id)) !== true) visible.delete(idKey(item.Id));
      }
    }
    return items.filter(item => visible.has(idKey(item.Id)));
  }

  async #filterPostgresStandaloneBatch<Item extends RatedItem>(db: PostgresDatabase, items: readonly Item[], user: LibraryUser | null | undefined,
    state: LibraryQueryState, signal?: AbortSignal): Promise<readonly Item[]> {
    signal?.throwIfAborted();
    if (!user || !items.length) return items;
    const selected: Item[] = [];
    for (let offset = 0; offset < items.length; offset += 128) {
      const page = items.slice(offset, offset + 128);
      const boxSetIds = page.filter(item => item.Type === 'BoxSet').map(item => item.Id);
      const linkTypes = boxSetIds.length ? await queryPostgresLinkTypes(db, boxSetIds, { signal }) : new Map();
      const modern = page.map(item => item.Type === 'BoxSet'
        && !isLegacyBoxSet(item, linkTypes.has(idKey(item.Id)), this.options.programDataPath));
      const modernVisibility = new Map<number, ItemVisibilityResult>(), playlistAccess = new Map<number, ItemVisibilityResult>();
      const groupPositions = (start: number, eligible: (position: number) => boolean) => {
        // A failed statement aborts its caller-owned transaction. Preserve
        // that first failure without speculative reads or attribution retries.
        if (db.inTransaction) return [start];
        const positions = [], identities = new Set();
        for (let next = start; next < page.length; next++) {
          if (!eligible(next)) continue;
          const key = idKey(page[next].Id);
          if (identities.has(key)) break;
          identities.add(key); positions.push(next);
        }
        return positions;
      };
      const readBatch = async (positions: readonly number[], readMany: () => Promise<readonly boolean[]>, readOne: (position: number) => Promise<boolean>) => {
        const outcomes = new Map<number, ItemVisibilityResult>();
        try {
          const visible = await readMany();
          for (const [index, position] of positions.entries()) outcomes.set(position, { visible: visible[index] });
        } catch (batchFailure) {
          signal?.throwIfAborted();
          if (positions.length === 1) {
            outcomes.set(positions[0], { failed: true, failure: batchFailure }); return outcomes;
          }
          // A speculative read can encounter a later item's invalid data.
          // Attribute failures within this bounded page before consuming its
          // results in source order. Never turn an unreproduced batch failure
          // into success; SQL/connection failures remain failures as well.
          for (const position of positions) {
            try { outcomes.set(position, { visible: await readOne(position) }); }
            catch (failure) { outcomes.set(position, { failed: true, failure }); return outcomes; }
          }
          outcomes.set(positions[0], { failed: true, failure: batchFailure });
        }
        return outcomes;
      };
      const resolveCollectionFolders = this.#collectionFolderResolver(state);
      for (let index = 0; index < page.length; index++) {
        signal?.throwIfAborted();
        const item = page[index];
        // Modern BoxSet.IsVisibleStandalone calls IsVisible directly. Reuse
        // one bounded query across intervening ordinary items, then consume
        // its answers at the original positions. Repeated identities start a
        // new group so distinct live values never overwrite one another.
        if (modern[index]) {
          if (!modernVisibility.has(index)) {
            const positions = groupPositions(index, next => modern[next]);
            const batch = positions.map(position => page[position]);
            const outcomes = await readBatch(positions, async () => {
              const visible = new Set(await this.#filterPostgresStandalonePage(db, batch, user, state));
              return batch.map(item => visible.has(item));
            }, async position => (await this.#filterPostgresStandalonePage(db, [page[position]], user, state)).length > 0);
            for (const [position, outcome] of outcomes) modernVisibility.set(position, outcome);
          }
          const outcome = modernVisibility.get(index);
          if (!outcome) throw new TypeError('The box set has no visibility result.');
          if ('failure' in outcome) throw outcome.failure;
          if (outcome.visible) selected.push(item);
        } else if (item.Type === 'Playlist') {
          if (!playlistAccess.has(index)) {
            const positions = groupPositions(index, next => page[next].Type === 'Playlist'), allowed: number[] = [];
            const paths = this.#playlistSharingOption(user);
            for (const position of positions) {
              const playlist = page[position];
              const managed = isManagedPlaylistPath(playlist.Path, paths);
              try {
                const visible = managed || await this.#baseItemVisible(db, playlist, user, state, { resolveCollectionFolders });
                playlistAccess.set(position, { visible: false });
                if (visible) allowed.push(position);
              } catch (failure) {
                playlistAccess.set(position, { failed: true, failure }); break;
              }
            }
            if (allowed.length) {
              const options = { ...paths, user, signal,
                visibility: buildPostgresPlaylistVisibility(state.items, user, this.options.libraryOptions) };
              const outcomes = await readBatch(allowed, async () => {
                const access = await queryPostgresPlaylistAccessBatch(db, allowed.map(position => page[position]), options);
                return allowed.map(position => access.get(idKey(page[position].Id)) === true);
              }, position => queryPostgresPlaylistAccess(db, page[position], options));
              for (const [position, outcome] of outcomes) playlistAccess.set(position, outcome);
            }
          }
          const outcome = playlistAccess.get(index);
          if (!outcome) throw new TypeError('The playlist has no visibility result.');
          if ('failure' in outcome) throw outcome.failure;
          if (outcome.visible) selected.push(item);
        } else if (await this.#postgresStandaloneVisible(db, item, user, state, { resolveCollectionFolders })) selected.push(item);
      }
    }
    return selected;
  }

  async queryItems(input: RequestQuery = {}, { user = null, isApiKey = false, fromUserViewChildren = false, embyClient = false,
    homeSection, sessionQueue, signal, catalogIds }: ItemQueryRequestOptions = {}) {
    return this.#queryItems<never>(input, { user, isApiKey, fromUserViewChildren, embyClient, homeSection, sessionQueue, signal, catalogIds }, true);
  }

  async queryEmbyFacets(input: URLSearchParams, { user, signal, isApiKey }: ItemQueryRequestOptions, page: EmbyFacetPage) {
    // Paging always applies to the distinct choices. A linked tag's own
    // metadata filters are independent of the items that grant visibility.
    const tags = page.facet === 'tags' ? embyTagScope(input) : undefined;
    const controls = new Set(['limit', 'startindex', 'sortby', 'sortorder', 'fields', 'enabletotalrecordcount',
      'recursive', 'collapseboxsetitems', 'groupitemsintocollections', 'groupprogramsbyseries', 'outerids',
      page.facet === 'media' ? page.field : page.facet === 'years' ? 'years' : 'officialratings']);
    if (page.facet === 'media') {
      for (const name of ['streamtype', 'searchterm', 'namestartswith', 'namestartswithorgreater', 'namelessthan']) controls.add(name);
      controls.delete('recursive');
    }
    const media = tags?.media ?? new URLSearchParams([...input].filter(([key]) => !controls.has(key.toLowerCase())));
    if (![...media.keys()].some(key => key.toLowerCase() === 'recursive')) media.set('Recursive', 'true');
    media.set('CollapseBoxSetItems', 'false');
    let result: { Items: { Name: string; Id?: string }[]; TotalRecordCount: number } = { Items: [], TotalRecordCount: 0 };
    await this.#queryItems(media, { user, signal, isApiKey, embyClient: true, aggregateFacets: page.facet === 'media' ? 'media' : true }, async (db, plan) => {
      if (tags && !tags.matches) return;
      result = page.facet === 'tags' ? await queryEmbyTags(db, plan, page, signal)
        : page.facet === 'media' ? await queryEmbyMediaPage(db, plan, page, signal)
          : await queryEmbyFilterPage(db, plan, page, signal);
    });
    return result;
  }

  async queryItemPrefixes(input: URLSearchParams, { user, signal, isApiKey }: ItemQueryRequestOptions, page?: EmbyTagPage) {
    const tags = page && embyTagScope(input);
    if (tags && !tags.matches) return [];
    const filters = tags?.media ?? new URLSearchParams([...input]
      .filter(([key]) => !/^(?:limit|startindex|sortby|sortorder|fields|enabletotalrecordcount)$/i.test(key)));
    if (tags) {
      filters.set('Recursive', 'true');
      filters.set('CollapseBoxSetItems', 'false');
    }
    let result: NamePrefix[] = [];
    await this.#queryItems(filters, { user, signal, isApiKey, embyClient: true, aggregateFacets: Boolean(tags) }, async (db, plan) => {
      result = page ? await queryEmbyTagPrefixes(db, plan, page, signal) : await queryItemNamePrefixes(db, plan, signal);
    });
    return result;
  }

  async queryItemTypes(input: URLSearchParams, { user, signal, isApiKey }: ItemQueryRequestOptions,
    page: { startIndex: number; limit?: number; descending: boolean }) {
    // The Web search tabs describe all visible hits, even if the first page contains one type.
    const filters = new URLSearchParams([...input].filter(([key]) => !/^(?:limit|startindex|sortby|sortorder)$/i.test(key)));
    const result = { Items: [] as { Name: string; Count: number }[], TotalRecordCount: 0 };
    await this.#queryItems(filters, { user, signal, isApiKey, embyClient: true }, async (db, plan) => {
      const type = `substring(${nativeTextSql(db.schemaName).projection('item."Type"')} from '[^.]+$')`;
      const parameters = [...plan.values, page.startIndex, page.limit ?? null];
      const direction = page.descending ? 'DESC' : 'ASC';
      const rows = await db.client.query<{ name: string | null; hits: number; total: number }>({ text: `WITH matches AS (${plan.text}),
        counts AS (SELECT CASE ${type} WHEN 'LiveTvProgram' THEN 'Program' WHEN 'LiveTvChannel' THEN 'TvChannel'
            WHEN 'PlaylistsFolder' THEN 'ManualPlaylistsFolder' ELSE ${type} END AS name, count(*)::int AS hits
          FROM matches JOIN "BaseItems" item ON item."Id" = matches."Id" GROUP BY 1)
        SELECT name, hits, total FROM (SELECT count(*)::int AS total FROM counts) totals
        LEFT JOIN (SELECT * FROM counts ORDER BY name ${direction} OFFSET $${parameters.length - 1} LIMIT $${parameters.length}) page ON true
        ORDER BY name ${direction}`, values: parameters, signal });
      for (const { name, hits, total } of rows.rows) {
        result.TotalRecordCount = total;
        if (name) result.Items.push({ Name: name, Count: hits });
      }
    });
    return result;
  }

  async queryRecommendedPrograms(input: LiveTvItemsInput = {}, { user = null, signal }: UserRequestOptions = {}) {
    return this.#queryLiveTvPrograms(input, { user, signal, recommended: true });
  }

  async getInternalLiveTvFolder() {
    return this.#runWithStates(async db => {
      const navigation = await this.load(db, null, { includeUserData: false, baseRows: await loadPostgresNavigationRows(db) });
      return this.userViews.global('livetv', this.options.localization?.text('HeaderLiveTV') ?? 'Live TV', db, navigation);
    });
  }

  async #prefetchCurrentProgramDtos(channels: readonly NativeItemEntity[], state: LibraryQueryState, user: LibraryUser | null | undefined, selected: DtoSelection, signal?: AbortSignal) {
    const db = state.db, navigationRows = await loadPostgresNavigationRows(db, undefined, { signal });
    const navigation = await this.load(db, user, { includeUserData: false, baseRows: navigationRows, signal });
    const root = await this.userViews.global('livetv', this.options.localization?.text('HeaderLiveTV') ?? 'Live TV', db, navigation);
    const { topParentIds: _topParents, libraryTopParentIds: _libraries, ...visibility } = await this.#postgresVisibility(navigation, user) ?? {};
    const winners = await queryPostgresCurrentPrograms(db, channels.map(item => item.Id), { rootId: root.Id, userId: user?.Id, visibility, signal });
    state.dtoCurrentPrograms = new Map();
    if (!winners.length) return;
    const programState = await this.#loadPostgresItemState(db, [...winners.map(item => item.id), ...channels.map(item => item.Id)], user,
      { navigationRows, signal });
    const candidates = winners.map(item => programState.byId.get(idKey(item.id))).filter(hasItem);
    const visible = await this.#filterPostgresStandalonePage(db, candidates, user, programState, { signal });
    const options = { ...selected, fields: new Set(selected.fields) };
    for (const field of ['candelete', 'candownload', 'displaypreferencesid', 'etag']) options.fields.delete(field);
    await this.#prefetchPostgresDtos(visible, programState, user, options);
    for (const item of visible) state.dtoCurrentPrograms.set(idKey(item.ChannelId), await projectItem(item, programState, user, options, this.options));
  }

  async getLiveTvView({ user = null, includeChannelTags = false, signal }: ItemQueryRequestOptions & { includeChannelTags?: boolean } = {}) {
    return this.#runWithStates(async db => {
      const state = await this.load(db, user, { baseRows: await loadPostgresNavigationRows(db, undefined, { signal }), signal });
      const root = await this.userViews.global('livetv', this.options.localization?.text('HeaderLiveTV') ?? 'Live TV', db, state);
      const options = dtoOptions({}, true);
      await this.#prefetchPostgresDtos([root], state, user, options);
      const view = await projectItem(root, state, user, options, this.options);
      if (!includeChannelTags) return { view, hasChannelTags: false };
      // Do not expose a tab for labels that exist only on inaccessible channels.
      const plan = liveTvChannelTagPlan(db, {}, {
        rootId: root.Id, userId: user?.Id, visibility: await this.#channelVisibility(state, user),
      });
      const tags = await queryEmbyTags(db, plan, { facet: 'tags', startIndex: 0, limit: 1, descending: false, enableTotalRecordCount: false }, signal);
      return { view, hasChannelTags: tags.Items.length > 0 };
    }, { signal });
  }

  async #channelVisibility(state: LibraryQueryState, user: LibraryUser | null) {
    const { topParentIds: _topParents, libraryTopParentIds: _libraries, ...visibility } = await this.#postgresVisibility(state, user) ?? {};
    return visibility;
  }

  async #liveTvScope(db: PostgresDatabase, user: LibraryUser | null, signal?: AbortSignal) {
    const navigationRows = await loadPostgresNavigationRows(db, undefined, { signal });
    const navigation = await this.load(db, user, { includeUserData: false, baseRows: navigationRows, signal });
    const root = await this.userViews.global('livetv', this.options.localization?.text('HeaderLiveTV') ?? 'Live TV', db, navigation);
    return { navigationRows, signal, rootId: root.Id, userId: user?.Id, visibility: await this.#channelVisibility(navigation, user) };
  }

  async queryLiveTvChannels(input: LiveTvItemsInput = {}, { user = null, signal }: UserRequestOptions = {}) {
    return this.#runWithStates(async db => this.#liveTvChannels(db, input, user, await this.#liveTvScope(db, user, signal)), { signal });
  }

  async queryLiveTvChannelTags(input: LiveTvItemsInput, { user = null, signal }: ItemQueryRequestOptions,
    page: EmbyTagPage, prefixes = false) {
    return this.#runWithStates(async db => {
      const plan = liveTvChannelTagPlan(db, input, await this.#liveTvScope(db, user, signal));
      if (prefixes) return await queryEmbyTagPrefixes(db, plan, page, signal);
      return queryEmbyTags(db, plan, page, signal);
    }, { signal });
  }

  async #liveTvChannels(db: PostgresDatabase, input: LiveTvItemsInput, user: LibraryUser | null, scope: LiveTvReadScope) {
    const { navigationRows, signal } = scope;
    const page = await queryPostgresChannels(db, input, scope);
    const state = await this.load(db, user, { baseRows: await loadPostgresPageGraph(db, page.rows, navigationRows, { signal }), signal });
    const selected = page.rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
    const visible = await this.#filterPostgresStandalonePage(db, selected, user, state, { signal });
    const options = dtoOptions(input);
    for (const field of ['candelete', 'candownload', 'displaypreferencesid', 'etag']) options.fields.delete(field);
    await this.#prefetchPostgresDtos(visible, state, user, options);
    const items = [];
    for (const item of visible) items.push(await projectItem(item, state, user, options, this.options));
    return { Items: items, TotalRecordCount: page.total, StartIndex: input.startindex ?? 0 };
  }

  async queryLiveTvGuide(channels: LiveTvItemsInput, programs: LiveTvItemsInput, { user = null, signal }: UserRequestOptions = {}) {
    return this.#runWithStates(async db => {
      // Keep channel paging, visibility and program projection in one read. Empty channel
      // selectors mean "all" to the repository, so never issue one for an empty page.
      const scope = await this.#liveTvScope(db, user, signal);
      const page = await this.#liveTvChannels(db, channels, user, scope);
      const Items = page.Items.map(Channel => ({ Channel, Programs: new Array<ItemDto>() }));
      if (Items.length) {
        const byChannel = new Map(Items.map(row => [idKey(row.Channel.Id), row.Programs]));
        const schedule = await this.#liveTvPrograms(db, { ...programs, channelids: page.Items.map(item => item.Id),
          enabletotalrecordcount: false }, user, scope, false);
        for (const program of schedule.Items) if (program.ChannelId) byChannel.get(idKey(program.ChannelId))?.push(program);
      }
      return { Items, TotalRecordCount: page.TotalRecordCount };
    }, { signal });
  }

  async queryLiveTvPrograms(input: LiveTvItemsInput = {}, { user = null, signal }: UserRequestOptions = {}) {
    return this.#queryLiveTvPrograms(input, { user, signal });
  }

  async #queryLiveTvPrograms(input: LiveTvItemsInput, { user = null, signal, recommended = false }: UserRequestOptions & { recommended?: boolean }) {
    return this.#runWithStates(async db => this.#liveTvPrograms(db, input, user, await this.#liveTvScope(db, user, signal), recommended), { signal });
  }

  async #liveTvPrograms(db: PostgresDatabase, input: LiveTvItemsInput, user: LibraryUser | null, scope: LiveTvReadScope, recommended: boolean) {
    const { navigationRows, signal } = scope;
    let query = input;
    if (!recommended) {
      const { libraryseriesid, seriestimerid, ...filters } = input;
      query = filters;
      if (hasStringId(libraryseriesid)) {
        query.isseries = true;
        const [series] = await loadPostgresRowsByIds(db, [libraryseriesid], { signal });
        if (series?.Type === 'MediaBrowser.Controller.Entities.TV.Series') query.name = series.Name;
      }
      if (seriestimerid && clrTrim(seriestimerid)) {
        const external = await queryPostgresSeriesTimerProgramFilter(db, seriestimerid, signal);
        if (external === null) return { Items: [], TotalRecordCount: 0, StartIndex: 0 };
        query.externalseriesid = external;
      }
    }
    const options = dtoOptions(input);
    for (const field of ['candelete', 'candownload', 'displaypreferencesid', 'etag']) options.fields.delete(field);
    if (user && readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
    const visitPrograms = recommended ? visitPostgresRecommendedPrograms : visitPostgresPrograms;
    const items: ItemDto[] = [];
    let selectedCount = 0;
    const { total } = await visitPrograms(db, query, {
      ...scope, configuration: this.options.configuration,
    }, async ({ rows }) => {
      if (!rows.length) return;
      selectedCount += rows.length;
      const channels = await loadPostgresRowsByIds(db, [...new Set(rows.map(row => row.ChannelId).filter(nonemptyId))], { signal });
      const state = await this.load(db, user, {
        baseRows: await loadPostgresPageGraph(db, rows, [...navigationRows, ...channels], { signal }), signal,
      });
      await withCleanup(async () => {
        const selected = rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
        // DTO visibility follows the manager's Take. Filtering can shorten
        // the response without changing the repository count.
        const visible = await this.#filterPostgresStandalonePage(db, selected, user, state, { signal });
        await this.#prefetchPostgresDtos(visible, state, user, options);
        for (const item of visible) items.push(await projectItem(item, state, user, options, this.options));
      }, [() => state.dispose({ session: db })], 'Live TV program page cleanup failed.');
    });
    return { Items: items, TotalRecordCount: (!recommended || input.isairing !== true) && input.enabletotalrecordcount === false
      ? selectedCount : total, StartIndex: input.startindex ?? 0 };
  }

  async getLiveTvProgram(id: unknown, { user = null, signal }: UserRequestOptions = {}) {
    let normalized;
    try { normalized = nativeGuid(id); }
    catch { throw libraryError(500, 'Invalid program id.'); }
    return this.#runWithStates(async db => {
      const [row] = await loadPostgresRowsByIds(db, [normalized], { signal });
      if (!row || hasStringId(row.ChannelId) && await channelDisabled(db, idKey(row.ChannelId), signal)) return null;
      const related = hasStringId(row.ChannelId) ? [row.ChannelId] : [];
      const navigationRows = user ? await loadPostgresNavigationRows(db, undefined, { signal }) : [];
      const state = await this.#loadPostgresItemState(db, [normalized, ...related], user, { navigationRows, signal });
      const item: RecordingMetadataEntity | undefined = state.byId.get(idKey(normalized));
      if (!item || item.Type !== 'LiveTvProgram') return null;
      if (user && !await this.isItemVisible(item, user, state)) return null;
      const options = dtoOptions({}, true);
      await this.#prefetchPostgresDtos([item], state, user, options);
      return projectItem(item, state, user, options, this.options);
    }, { signal });
  }

  async loadLiveTvTimerProgramDtos(ids: readonly string[], signal?: AbortSignal) {
    if (!Array.isArray(ids) || ids.length > 128) throw new TypeError('Timer program DTOs require a batch of at most 128 identities.');
    if (!ids.length) return new Map();
    return this.#runWithStates(async db => {
      const rows = await loadPostgresRowsByIds(db, ids, { signal });
      const programIds = rows.filter(row => row.Type === 'MediaBrowser.Controller.LiveTv.LiveTvProgram').map(row => row.Id);
      if (!programIds.length) return new Map();
      const state = await this.#loadPostgresItemState(db, programIds, null, { includeUserData: false, signal });
      const items = programIds.map(id => state.byId.get(idKey(id))).filter(hasItem);
      const options = dtoOptions({}, true);
      // Native program projection adds recording associations before the
      // outer timer DTO applies the selected timer's own values.
      await this.#prefetchPostgresDtos(items, state, null, options);
      const result = new Map();
      for (const item of items) result.set(idKey(item.Id), await projectItem(item, state, null, options, this.options));
      return result;
    }, { signal });
  }

  async loadLiveTvTimerProgram(id: unknown, signal?: AbortSignal) {
    let normalized;
    try { normalized = nativeGuid(id); }
    catch { throw libraryError(500, 'Invalid program id.'); }
    if (!nonemptyId(normalized)) throw libraryError(400, "Guid can't be empty. (Parameter 'id')");
    return this.#runWithStates(async db => {
      const state = await this.#loadPostgresItemState(db, [normalized], null, { includeUserData: false, signal });
      const item: RecordingMetadataEntity | undefined = state.byId.get(idKey(normalized));
      if (item?.Type !== 'LiveTvProgram') throw libraryError(500, 'The timer default program was not found.');
      const channel: RecordingMetadataEntity | undefined = state.byId.get(idKey(item.ChannelId));
      if (channel?.Type !== 'LiveTvChannel' || !channel.ServiceName || channel.ServiceName.toLowerCase() !== 'emby') {
        throw libraryError(500, 'The timer default program has no registered channel service.');
      }
      const dto = await this.getLiveTvProgram(normalized, { signal });
      const { Id, Name, Overview, StartDate, EndDate, ExternalId, IsRepeat } = item;
      return { item: { Id, Name, Overview, StartDate, EndDate, ExternalId, IsRepeat },
        dto, channel: { Id: channel.Id, Name: channel.Name, ServiceName: channel.ServiceName } };
    }, { signal });
  }

  #recordingMetadata(program: RecordingMetadataEntity, channel?: RecordingMetadataEntity | null,
    ProgramId?: string | null, ChannelId?: string | null): RecordingProgram {
    const providerIds = program.ProviderIds ?? {};
    const values: readonly (readonly [string, string | null])[] = providerIds instanceof Map ? [...providerIds] : Object.entries(providerIds);
    return { ProgramId, ChannelId: channel?.ExternalId || ChannelId, Name: program.Name,
      StartDate: dateText(program.StartDate), EndDate: dateText(program.EndDate),
      SeasonNumber: program.ParentIndexNumber, EpisodeNumber: program.IndexNumber, IsMovie: program.IsMovie,
      ProductionYear: program.ProductionYear, EpisodeTitle: program.EpisodeTitle, OriginalAirDate: dateText(program.PremiereDate),
      IsProgramSeries: program.IsSeries, IsSeries: program.IsSeries, CommunityRating: program.CommunityRating,
      Overview: program.Overview, OfficialRating: program.OfficialRating, IsRepeat: program.IsRepeat,
      SeriesId: program.ExternalSeriesId, ProviderIds: providerIds, Tags: program.Tags,
      SeriesProviderIds: Object.fromEntries(values.filter(([name]) => /^series/iu.test(name)).map(([name, value]) => [name.slice(6), value])) };
  }

  loadRecordingPrograms(externalIds: readonly string[], signal: AbortSignal | undefined) {
    return this.#runWithStates(async db => {
      const state = await this.#loadPostgresItemState(db, externalIds.map(guideProgramId), null, { includeUserData: false });
      const programs = new Map<string, RecordingProgram>();
      for (const id of externalIds) {
        signal?.throwIfAborted();
        const program = state.byId.get(idKey(guideProgramId(id)));
        if (program?.Type !== 'LiveTvProgram') continue;
        const channel = state.byId.get(idKey(program.ChannelId));
        programs.set(id, this.#recordingMetadata(program, channel, id));
      }
      return programs;
    }, { signal });
  }

  resolveRecordingTimer(dto: LiveTvTimerBody, { series = false }: { series?: boolean } = {}): Promise<RecordingProgram> {
    return this.store.run(async database => {
      const load = async (id: string | null | undefined, type: 'LiveTvChannel' | 'LiveTvProgram'): Promise<RecordingMetadataEntity | null> => {
        if (!nonemptyId(id)) return null;
        if (!this.itemCreation) throw new TypeError('Recording lookup requires native item creation.');
        const item = await this.itemCreation.getItemById(nativeGuid(id));
        return item?.Type === type ? item : null;
      };
      const hasText = (value: string | null | undefined): value is string => typeof value === 'string' && Boolean(clrTrim(value));
      const ChannelId = dto.ExternalChannelId || (await load(dto.ChannelId, 'LiveTvChannel'))?.ExternalId;
      const ProgramId = dto.ExternalProgramId || (await load(dto.ProgramId, 'LiveTvProgram'))?.ExternalId;
      let program = hasText(ProgramId) ? await load(guideProgramId(ProgramId), 'LiveTvProgram') : null;
      if (series) return { ChannelId, ProgramId, ...(program && { SeriesId: program.ExternalSeriesId ?? null }) };
      const start = Date.parse(String(dto.StartDate));
      if (!program && hasText(ChannelId) && Number.isFinite(start)) {
        const date = (value: number) => new Date(value).toISOString();
        const { rows } = await queryPostgresItemPage(database, {
          includeitemtypes: ['LiveTvProgram'], sortby: ['StartDate'], limit: 1, enabletotalrecordcount: false,
          minstartdate: date(Math.max(start - 180000, Date.parse(MIN_DATE))), maxstartdate: date(start + 180000),
          channelids: [guideChannelId('Emby', ChannelId)],
        });
        program = rows.length ? await load(rows[0].Id, 'LiveTvProgram') : null;
      }
      if (!program) return { ChannelId, ProgramId };
      const channel = await load(program.ChannelId, 'LiveTvChannel');
      return this.#recordingMetadata(program, channel, program.ExternalId || ProgramId, ChannelId);
    });
  }

  visitRecordingSeriesPrograms(series: RecordingSeries, now: number, { signal }: UserRequestOptions, visit: (entry: RecordingEpisode) => void) {
    return this.store.run(async database => {
      const query = { includeitemtypes: ['LiveTvProgram'], minenddate: new Date(now).toISOString(), enabletotalrecordcount: false,
        ...(series.SeriesId ? { externalseriesid: series.SeriesId } : { name: series.Name }),
        ...(!series.RecordAnyChannel && { channelids: [guideChannelId('Emby', series.ChannelId)] }) };
      await visitPostgresItemPages(database, query, { signal }, async ({ rows }) => {
        if (!rows.length) return;
        const state = await this.load(database, null, { baseRows: rows, includeUserData: false, includeLinkGraph: false });
        try {
          const programs = rows.map(row => state.byId.get(idKey(row.Id)))
            .filter((item): item is RecordingMetadataEntity => item?.Type === 'LiveTvProgram' && Boolean(item.EndDate));
          const channelRows = await loadPostgresRowsByIds(database, programs.map(item => item.ChannelId));
          const channels = new Map(channelRows.map(row => [idKey(row.Id), mapRecord(row)]));
          const existing = series.SkipEpisodesInLibrary && await queryPostgresExistingRecordingEpisodes(database, programs, { signal });
          for (const [index, item] of programs.entries()) {
            signal?.throwIfAborted();
            const channel = channels.get(idKey(item.ChannelId));
            const program = this.#recordingMetadata(item, channel, item.ExternalId, series.RecordAnyChannel ? undefined : series.ChannelId);
            visit({ program: { ...program, ShowId: item.ShowId, Genres: [] }, channelHd: Boolean(channel?.IsHD),
              inLibrary: Boolean(existing && existing.has(index)) });
          }
        } finally {
          await state.dispose({ session: database });
        }
      });
    }, { signal });
  }

  async resolveLiveTvRecordingFolders(paths: readonly string[], { user = null, includeDtos = false, signal }: UserRequestOptions & { includeDtos?: boolean } = {}) {
    if (!Array.isArray(paths)) throw new TypeError('Recording folder paths must be an array.');
    return this.#runWithStates(async db => {
      const reverse = this.options.programDataPath ? createVirtualPathReverser({ programDataPath: this.options.programDataPath,
        dataPath: this.options.dataPath, metadataPath: this.options.metadataPath }) : (value: string) => value;
      const navigationRows = await loadPostgresNavigationRows(db, undefined, { signal });
      const folders = new Map<string, NativeItemEntity>();
      // FindByPath and standalone access apply to each physical source before
      // collection membership. Collection-folder DTO visibility is later.
      for (let offset = 0; offset < paths.length; offset += 128) {
        const sources = await queryPostgresRecordingFolderSources(db, paths.slice(offset, offset + 128).map(reverse), signal);
        const state = await this.#loadPostgresItemState(db, sources.map(row => row.Id), user,
          { includeUserData: false, navigationRows, signal });
        try {
          const candidates = sources.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
          const visible = user ? await this.#filterPostgresStandaloneBatch(db, candidates, user, state, signal)
            : candidates.filter(item => recordingSourceVisibleWithoutUser(item, this.options));
          for (const source of visible) for (const folder of await this.getCollectionFolders(source, state)) {
            if (!folders.has(idKey(folder.Id))) folders.set(idKey(folder.Id), folder);
          }
        } finally { await state.dispose({ session: db }); }
      }
      // Native requests provider roots with user.Id after physical sources.
      // An empty source sequence (or a disabled CollectionFolder) reaches this
      // dereference; an ordinary physical source already failed with 400.
      if (!user) recordingFoldersMissingUser();
      const ordered = await orderPostgresRecordingFolders(db, [...folders.values()],
        { culture: this.options.localization?.context?.culture ?? 'en-US', signal });
      const folderIds = ordered.map(folder => folder.Id);
      if (!includeDtos || !folderIds.length) return { folderIds, Items: [] };
      const Items = [];
      for (let offset = 0; offset < folderIds.length; offset += 128) {
        const ids = folderIds.slice(offset, offset + 128);
        const state = await this.#loadPostgresItemState(db, ids, user, { navigationRows, signal });
        try {
          const selected = [];
          for (const id of ids) {
            const item = state.byId.get(idKey(id));
            if (item && await this.#postgresStandaloneVisible(db, item, user, state, { checkStandaloneParents: false })) selected.push(item);
          }
          const options = dtoOptions({}, true);
          await this.#prefetchPostgresDtos(selected, state, user, options);
          for (const item of selected) Items.push(await projectItem(item, state, user, options, this.options));
        } finally { await state.dispose({ session: db }); }
      }
      return { folderIds, Items };
    }, { signal });
  }

  async queryLiveTvRecordings(input: LiveTvRecordingQuery & DtoQuery = {},
    { user = null, folderIds = [], signal }: UserRequestOptions & { folderIds?: readonly string[] } = {}) {
    if (!user || !folderIds.length) return { Items: [], TotalRecordCount: 0, StartIndex: input.startindex ?? 0 };
    return this.#runWithStates(async db => {
      const navigationRows = await loadPostgresNavigationRows(db, undefined, { signal });
      const navigation = await this.load(db, user, { includeUserData: false, baseRows: navigationRows, signal });
      const { topParentIds: _topParents, libraryTopParentIds: _libraries,
        ...visibility } = await this.#postgresVisibility(navigation, user) ?? {};
      const options = dtoOptions(input);
      for (const field of ['candelete', 'candownload', 'displaypreferencesid', 'etag']) options.fields.delete(field);
      if (input.isinprogress === true) options.fields.add('tags');
      const Items = [];
      const active = input.isinprogress === true ? (this.options.activeRecordingPaths?.(input.activeTimerId) ?? []) : [];
      if (input.activeTimerId !== undefined && !active.length) {
        return { Items: [], TotalRecordCount: 0, StartIndex: input.startindex ?? 0 };
      }
      const expand = this.options.expandPath ?? ((value: string) => value);
      const query = await createPostgresRecordingQuery(db, input, { folderIds, userId: user.Id, visibility, signal,
        activeRecordingPaths: active.map(identity => expand(identity)), pathExpansion: active.length ? {
          appDataPath: expand('%AppDataPath%'), metadataPath: expand('%MetadataPath%'),
        } : undefined });
      let failure;
      try {
        for (let offset = 0; ; offset += 128) {
          const page = await query.page({ offset, limit: 128 });
          const state = await this.load(db, user, { baseRows: await loadPostgresPageGraph(db, page.rows, navigationRows, { signal }), signal });
          try {
            const selected = [];
            const resolveCollectionFolders = this.#collectionFolderResolver(state);
            for (const row of page.rows) {
              const item = state.byId.get(idKey(row.Id));
              if (item && await this.#postgresStandaloneVisible(db, item, user, state,
                { checkStandaloneParents: false, resolveCollectionFolders })) selected.push(item);
            }
            await this.#prefetchPostgresDtos(selected, state, user, options);
            for (const item of selected) {
              const dto = await projectItem(item, state, user, options, this.options);
              // The writer can stop or be replaced while the page is materialized.
              if (input.activeTimerId === undefined || dto.Type === 'Recording' && sameId(dto.TimerId, input.activeTimerId)) Items.push(dto);
            }
          } finally { await state.dispose({ session: db }); }
          if (page.rows.length < 128) break;
        }
        return { Items, TotalRecordCount: input.activeTimerId === undefined ? query.total : Items.length, StartIndex: input.startindex ?? 0 };
      } catch (error) { failure = error; throw error; }
      finally { await query.close(failure); }
    }, { signal });
  }

  async queryUpcomingEpisodes(input: PostgresItemQuery & DtoQuery = {}, { user = null, signal }: UserRequestOptions = {}) {
    const minimum = new Date(this.clock());
    minimum.setUTCHours(0, 0, 0, 0);
    minimum.setUTCDate(minimum.getUTCDate() - 1);
    return this.#runWithStates(async db => {
      const requestedParentId = nonemptyId(input.parentid) ? guid(input.parentid) : input.parentid;
      const navigationRows = await loadPostgresNavigationRows(db, requestedParentId, { signal });
      const navigation = await this.load(db, user, { includeUserData: false, baseRows: navigationRows, signal });
      const parent = nonemptyId(requestedParentId) ? navigation.byId.get(idKey(requestedParentId)) : null;
      if (user && parent && !['UserRootFolder', 'AggregateFolder'].includes(parent.Type)
        && !await this.#postgresStandaloneVisible(db, parent, user, navigation)) {
        return { Items: [], TotalRecordCount: 0, StartIndex: input.startindex ?? 0 };
      }
      const rootFolders = user ? await this.navigationChildren(navigation, user) : [];
      const scope = postgresUpcomingScope({
        parentId: requestedParentId,
        parent,
        state: navigation,
        user,
        rootFolders,
        physicalIdsFor: folder => resolvedPhysicalFolderIds(folder, navigation),
      });
      let visibility = await this.#postgresVisibility(navigation, user);
      if (visibility && nonemptyId(requestedParentId)) {
        const { topParentIds: _repositoryScope, ...explicitVisibility } = visibility;
        visibility = explicitVisibility;
      }
      const startIndex = input.startindex ?? 0;
      const page = await queryPostgresUpcomingEpisodePage(db, {
        scope, signal,
        userId: user?.Id,
        visibility,
        // Native dates are stored as sortable text. The cutoff is always a
        // UTC midnight, so use the repository's space-separated floor form.
        minimumPremiereDate: minimum.toISOString().slice(0, 19).replace('T', ' '),
        startIndex,
        limit: input.limit,
        groupByPresentationKey: Boolean(user),
      });
      const graphRows = await loadPostgresPageGraph(db, page.rows, navigationRows, { signal });
      const state = await this.load(db, user, { baseRows: graphRows, signal });
      const options = dtoOptions(input);
      if (user && readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
      const projectionItems = page.rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
      await this.#prefetchPostgresDtos(projectionItems, state, user, options);
      const dtos = [];
      for (const item of projectionItems) {
        signal?.throwIfAborted();
        dtos.push(await projectItem(item, state, user, options, this.options));
      }
      return { Items: dtos, TotalRecordCount: dtos.length, StartIndex: startIndex };
    }, { channelItems: requestsItemField(input, 'CanDelete'), signal });
  }

  async #namedQueryContext(db: PostgresDatabase, user: LibraryUser | null | undefined, parentId?: string | null,
    searchTerm?: string | null, signal?: AbortSignal): Promise<NamedQueryContext> {
    const requested = parentId === undefined ? [] : await loadPostgresRowsByIds(db, [parentId], { signal });
    const navigation = await loadPostgresPageGraph(db, requested, await loadPostgresNavigationRows(db, parentId, { signal }), { signal });
    const state = await this.load(db, user, { includeUserData: false, baseRows: navigation, signal });
    const requestedItem = parentId === undefined ? null : state.byId.get(idKey(parentId));
    if (parentId !== undefined && (!nonemptyId(parentId) || !requestedItem)) throw libraryError(400, 'Error processing request.');
    const rootFolders = await this.navigationChildren(state, user);
    const topIds = (item: NativeItemEntity): readonly string[] => item.Type === 'PlaylistsFolder' ? [item.Id]
      : queryTopParentIds(item, state, user, rootFolders);
    let scope: ItemQueryScope = {};
    let topParentIds: readonly string[] = [];
    if (requestedItem) {
      const parent = requestedItem;
      if (user && !['UserRootFolder', 'AggregateFolder'].includes(parent.Type)
        && !await this.#postgresStandaloneVisible(db, parent, user, state)) {
        scope = { ids: [] };
      } else if (!parent.IsFolder) scope = { ids: [parent.Id] };
      else if (['CollectionFolder', 'UserView', 'PlaylistsFolder', 'BasePluginFolder'].includes(parent.Type)) {
        topParentIds = topIds(parent);
        scope = topParentIds.length ? { topParentIds } : { ancestorId: parent.Type === 'UserView'
          ? hasStringId(parent.DisplayParentId) ? parent.DisplayParentId : nonemptyId(parent.ParentId) ? parent.ParentId : parent.Id
          : parent.Id };
      } else scope = { ancestorId: parent.Id };
    } else if (user) {
      const views = await this.userViews.views(state, user, { includeHidden: true });
      topParentIds = [...new Map(views.flatMap(topIds).map(id => [idKey(id), id])).values()];
      scope = { topParentIds };
    }
    const { topParentIds: _topParentIds, libraryTopParentIds: _libraryTopParentIds,
      ...visibility } = await this.#postgresVisibility(state, user) ?? {};
    const parent = parentId === undefined ? null : state.byId.get(idKey(parentId));
    return { scope, topParentIds, visibility: user ? visibility : undefined, navigation,
      excludedSearchRoots: clrTrim(searchTerm ?? '') ? this.#excludedSearchRoots(state, user) : undefined,
      musicGenreParent: parent?.Type === 'CollectionFolder' && ['music', 'musicvideos'].includes(collectionType(parent)) };
  }

  async #filterQueryContext(db: PostgresDatabase, user: LibraryUser | null | undefined,
    input: { parentId?: string | null; recursive?: boolean }, legacy: boolean, signal?: AbortSignal) {
    const requested = input.parentId === undefined ? [] : await loadPostgresRowsByIds(db, [input.parentId], { signal });
    const navigation = await loadPostgresPageGraph(db, requested, await loadPostgresNavigationRows(db, input.parentId, { signal }), { signal });
    const state = await this.load(db, user, { includeUserData: false, baseRows: navigation, signal });
    let parent;
    if (input.parentId !== undefined) {
      if (!nonemptyId(input.parentId)) throw libraryError(400, 'Error processing request.');
      parent = state.byId.get(idKey(input.parentId));
      if (!parent && legacy) throw libraryError(400, 'Error processing request.');
    } else if (legacy) {
      parent = user ? state.byId.get(idKey(this.options.userRoot?.Id))
        : state.items.find(item => item.Type === 'AggregateFolder');
    }
    if (legacy && !parent?.IsFolder) return { empty: true };
    const rootFolders = await this.navigationChildren(state, user);
    const topIds = (item: NativeItemEntity) => queryTopParentIds(item, state, user, rootFolders);
    let scope: ItemQueryScope = {}, topParentIds: readonly string[] = [];
    const virtualRoot = (legacy || input.recursive !== false) && ['UserRootFolder', 'AggregateFolder'].includes(parent?.Type ?? '');
    if (parent && !virtualRoot) {
      if (user && !await this.#postgresStandaloneVisible(db, parent, user, state)) {
        return { empty: true };
      }
      if (legacy || input.recursive !== false || ['UserView', 'CollectionFolder'].includes(parent.Type)) {
        if (['UserView', 'CollectionFolder'].includes(parent.Type)) topParentIds = topIds(parent);
        scope = topParentIds.length ? { topParentIds } : { ancestorId: parent.Id };
      } else scope = { parentId: parent.Id };
    } else if (user) {
      const views = await this.userViews.views(state, user, { includeHidden: true });
      topParentIds = [...new Map(views.flatMap(topIds).map(id => [idKey(id), id])).values()];
      scope = { topParentIds };
    }
    const { topParentIds: _topParentIds, libraryTopParentIds: _libraryTopParentIds,
      ...visibility } = await this.#postgresVisibility(state, user) ?? {};
    return { scope, topParentIds, visibility: user ? visibility : undefined };
  }

  queryItemCounts({ isFavorite }: { isFavorite?: boolean } = {},
    { user = null, embyClient = false, signal }: MediaOwnerOptions & { signal?: AbortSignal } = {}) {
    if (!user && isFavorite !== undefined) throw libraryError(500, 'A favorite item count requires a user.');
    return this.#runWithStates(async db => {
      let visibility;
      if (user) {
        const state = await this.load(db, user, { includeUserData: false, baseRows: await loadPostgresNavigationRows(db, undefined, { signal }), signal });
        visibility = await this.#postgresUserViewVisibility(state, user);
      }
      signal?.throwIfAborted();
      const access = { userId: user?.Id, visibility, signal };
      const counts = await queryPostgresLibraryCounts(db, { ...access, isFavorite });
      if (!embyClient) return counts;
      // The Web client sees recorded books as songs and multi-part books
      // as albums. Use exactly the same visible parents as the shelf query.
      const { AudioBookCount, ...categories } = counts;
      if (AudioBookCount > 1) {
        const albums = embySpokenAlbumPlan(db, access);
        const { rows } = await db.client.query<{ total: number }>({
          text: 'SELECT count(*)::integer AS total FROM (' + albums.text + ') visible_albums',
          values: [...albums.values], ...(signal && { signal }),
        });
        categories.AlbumCount += rows[0].total;
      }
      categories.SongCount += AudioBookCount;
      // Capture 51752091749. The protocol leaves the aggregate at zero
      // even with nonempty categories. Jellyfin has no game entities.
      return { ...categories, GameCount: 0, GameSystemCount: 0, ItemCount: 0 };
    }, { channelViews: Boolean(user), signal });
  }

  async #postgresUserViewVisibility(state: LibraryQueryState, user: LibraryUser) {
    const views = await this.userViews.views(state, user, { includeHidden: true });
    const roots = await this.navigationChildren(state, user);
    const topParentIds = views.flatMap(item => queryTopParentIds(item, state, user, roots));
    return { ...await this.#postgresVisibility(state, user), topParentIds };
  }

  #playlistSharingOption(user: LibraryUser): PlaylistPathContext;
  #playlistSharingOption(user: LibraryUser | null | undefined): PlaylistPathContext | null;
  #playlistSharingOption(user: LibraryUser | null | undefined): PlaylistPathContext | null {
    if (!user) return null;
    return {
      userId: user.Id,
      programDataPath: this.options.programDataPath,
      dataPath: this.options.dataPath,
      metadataPath: this.options.metadataPath,
    };
  }

  #externalSearch(query: PostgresItemQuery, user: LibraryUser | null, signal?: AbortSignal) {
    const providers = this.searchProviders?.();
    if (providers?.length) return collectExternalSearch(providers, query, user?.Id, signal,
      message => this.options.logger.warn?.(message));
  }

  async querySearchHints(input: SearchHintInput, { user = null, signal }: UserRequestOptions = {}) {
    signal?.throwIfAborted();
    const parameters = searchHintParameters(input);
    const externalScores = parameters ? await this.#externalSearch(parameters.provider, user, signal) : undefined;
    return this.#runWithStates(async db => {
      const navigationRows = await loadPostgresNavigationRows(db, input.parentId, { signal });
      const navigation = await this.load(db, user, { includeUserData: false, baseRows: navigationRows, signal });
      const visibility = user ? await this.#postgresUserViewVisibility(navigation, user) : undefined;
      const plan = buildSearchHintsPlan(db, input, {
        userId: user?.Id,
        visibility,
        excludedSearchRoots: this.#excludedSearchRoots(navigation, user),
        playlistSharing: this.#playlistSharingOption(user),
        externalScores,
      }, parameters);
      const SearchHints: Awaited<ReturnType<typeof projectSearchHints>> = [];
      if (!plan) return { SearchHints, TotalRecordCount: 0 };
      const { total } = await visitPostgresItemPlanPages(db, plan, { signal }, async page => {
        if (!page.rows.length) return;
        const baseRows = await loadPostgresPageGraph(db, page.rows, navigationRows, { signal });
        const state = await this.load(db, user, { baseRows, includeUserData: false, signal });
        await withCleanup(async () => {
          signal?.throwIfAborted();
          const items = page.rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
          SearchHints.push(...await projectSearchHints(items, state, this.options, signal));
        }, [() => state.dispose({ session: db })], 'Search hint page cleanup failed.');
      });
      return { SearchHints, TotalRecordCount: total };
    }, { channelViews: Boolean(user), signal });
  }

  querySuggestions(input: SuggestionsInput = {}, { user = null, signal }: UserRequestOptions = {}) {
    return this.#runWithStates(db => querySuggestions(this, db, input, {
      user, signal,
      visibilityFor: state => this.#postgresVisibility(state, user),
      topParentIdsFor: async (views, state) => {
        const roots = await this.navigationChildren(state, user);
        return views.flatMap(item => queryTopParentIds(item, state, user, roots));
      },
      filterItems: (items, state) => this.#filterPostgresStandalonePage(db, items, user, state),
      prefetchDtos: (items, state, options) => this.#prefetchPostgresDtos(items, state, user, options),
    }), { channelViews: Boolean(user), channelItems: true, signal });
  }

  queryMovieRecommendations(input: RecommendationInput, { user, signal }: UserRequestOptions = {}) {
    if (!user) throw libraryError(400, 'Error processing request.');
    return this.#runWithStates(async db => {
      const parentId = hasStringId(input.parentId) ? input.parentId : undefined;
      const navigationRows = await loadPostgresNavigationRows(db, parentId, { signal });
      const state = await this.load(db, user, { baseRows: navigationRows, includeUserData: false, signal });
      const visibility = await this.#postgresUserViewVisibility(state, user);
      signal?.throwIfAborted();
      const { topParentIds, libraryTopParentIds: _libraryTopParentIds, ...baselineVisibility } = visibility;
      let baselineScope: ItemQueryScope = { topParentIds };
      if (parentId !== undefined) {
        const parent = state.byId.get(idKey(parentId));
        if (!parent) baselineScope = { parentId };
        else if (!['UserRootFolder', 'AggregateFolder'].includes(parent.Type)
          && !await this.#postgresStandaloneVisible(db, parent, user, state)) {
          return [];
        } else if (['CollectionFolder', 'UserView'].includes(parent.Type)) {
          const roots = await this.navigationChildren(state, user);
          const ids = queryTopParentIds(parent, state, user, roots);
          baselineScope = ids.length ? { topParentIds: ids } : { ancestorId: parent.Type === 'UserView'
            ? [parent.DisplayParentId, parent.ParentId, parent.Id].find(hasStringId) : parent.Id };
        } else if (['BoxSet', 'Playlist'].includes(parent.Type)
          && (await queryPostgresLinkTypes(db, [parent.Id], { signal })).has(idKey(parent.Id))) {
          baselineScope = { boxSetRepositoryId: parent.Id };
        } else baselineScope = { ancestorId: parent.Id };
      }
      const options = dtoOptions(input);
      const types = ['SimilarToRecentlyPlayed', 'SimilarToLikedItem', 'HasDirectorFromRecentlyPlayed', 'HasActorFromRecentlyPlayed'];
      const categories = new Map<string, RecommendationCategory>();
      const batch = this.similarItems?.movieRecommendations();
      const selectionSignal = batch ? (signal ? AbortSignal.any([signal, batch.lifetime]) : batch.lifetime) : signal;
      await visitPostgresMovieRecommendations(db, input, {
        userId: user.Id, visibility, baselineScope, baselineVisibility, ranking: batch?.ranking,
        enableExternalContent: this.options.configuration.EnableExternalContentInSuggestions ?? true, signal: selectionSignal,
      }, async (rows, baselineNames) => {
        selectionSignal?.throwIfAborted();
        const ids = rows.map(row => decodeNativeTextBytes(row.Id));
        const page = await this.#loadPostgresItemState(db, ids, user, { navigationRows, signal: selectionSignal });
        await withCleanup(async () => {
          const items = ids.map(id => page.byId.get(idKey(id)));
          const visible = await this.#filterPostgresStandalonePage(db, [...new Set(items.filter(hasItem))], user, page, { signal: selectionSignal });
          selectionSignal?.throwIfAborted();
          await this.#prefetchPostgresDtos(visible, page, user, options);
          const allowed = new Set(visible);
          for (const [index, row] of rows.entries()) {
            selectionSignal?.throwIfAborted();
            const key = decodeNativeTextBytes(row.CategoryKey);
            const identity = row.Kind + ':' + key;
            let category = categories.get(identity);
            if (!category) {
              category = { CategoryId: row.Kind < 2 ? idKey(key) : md5Guid(key),
                BaselineItemName: row.Kind < 2 ? baselineNames.get(idKey(key)) : key,
                RecommendationType: types[row.Kind], Items: [] };
              categories.set(identity, category);
            }
            const item = items[index];
            if (item && allowed.has(item)) category.Items.push(await projectItem(item, page, user, options, this.options));
          }
        }, [() => page.dispose({ session: db })], 'Movie recommendation page cleanup failed.');
      });
      selectionSignal?.throwIfAborted();
      return [...categories.values()];
    }, { channelViews: true, channelItems: requestsItemField(input, 'CanDelete'), signal });
  }

  async queryItemFilters(input: ItemFacetsInput = {}, { user = null, legacy = false, signal }: UserRequestOptions & { legacy?: boolean } = {}) {
    const types = input.includeItemTypes ?? [];
    const bypassParent = types.length === 1 && ['Trailer', 'Program'].includes(types[0]);
    if (legacy && bypassParent) return { Genres: [], Tags: [], OfficialRatings: [], Years: [] };
    return this.#runWithStates(async db => {
      const context = await this.#filterQueryContext(db, user,
        bypassParent ? { ...input, parentId: undefined } : input, legacy, signal);
      if (context.empty) return { Genres: [], Tags: [], OfficialRatings: [], Years: [],
        ...(!legacy && { AudioLanguages: [], SubtitleLanguages: [] }) };
      const query: PostgresItemQuery = { includeitemtypes: types };
      if (legacy) query.mediatypes = input.mediaTypes ?? [];
      else for (const [source, target] of facetClassification) {
        if (input[source] !== undefined) query[target] = input[source];
      }
      const streamQuery = { ...query };
      if ((types.includes('Series') || types.includes('Season')) && !types.includes('Episode')) {
        streamQuery.includeitemtypes = [...types, 'Episode'];
      }
      const facets = await queryPostgresItemFilters(db, { query, streamQuery, ...context, userId: user?.Id,
        legacy, signal, includeLanguages: types.some(type => ['Movie', 'Series', 'Season', 'Episode'].includes(type)),
        languageResolver: loadLocalizationData().languageResolverData() });
      if (legacy) return facets;
      const kind = types.length === 1 && ['MusicAlbum', 'MusicVideo', 'MusicArtist', 'Audio'].includes(types[0])
        ? 'MusicGenre' : 'Genre';
      const plan = buildPostgresNamedItemPlan(db, { kind, mediaQuery: query, ...context, userId: user?.Id,
        enableTotalRecordCount: false });
      const Genres: { Name: string; Id: string }[] = [];
      await visitPostgresItemPlanPages(db, plan, { signal }, page => {
        for (const row of page.rows) Genres.push({ Name: row.Name ?? '', Id: idKey(row.Id) });
      });
      return { Genres, ...facets };
    }, { channelViews: Boolean(user), signal });
  }

  async #namedSelection(db: PostgresDatabase, kind: string, input: NamedDiscoveryRequest,
    { user = null, autoMusicGenre, itemValueTypes, signal }: NamedSelectionOptions) {
    signal?.throwIfAborted();
    const context = await this.#namedQueryContext(db, user, input.parentId, input.searchTerm, signal);
    if (autoMusicGenre && context.musicGenreParent) kind = 'MusicGenre';
    const extra = { ...input.namedQuery };
    if (extra.ids?.length === 0) return null;
    if (extra.studios?.length) {
      const ids = [];
      for (const name of extra.studios) {
        signal?.throwIfAborted();
        try { ids.push((await this.getStudio(name, signal)).Id); } catch { signal?.throwIfAborted(); }
      }
      extra.studioids = ids;
    }
    const mediaQuery = { includeitemtypes: input.includeItemTypes ?? [], excludeitemtypes: input.excludeItemTypes ?? [],
      mediatypes: extra.mediatypes ?? [], ids: extra.mediaIds };
    const nameFields = ['ids', 'tags', 'officialratings', 'genres', 'genreids', 'studioids', 'years', 'isplayed',
      'isfavorite', 'likes', 'favoriteorlikes', 'sortby', 'sortorder'] as const;
    const nameQuery: PostgresItemQuery = {
      ...Object.fromEntries(nameFields.filter(key => extra[key] !== undefined
          && (user || !['isplayed', 'isfavorite', 'likes', 'favoriteorlikes'].includes(key))).map(key => [key, extra[key]])),
      ...(user && input.isFavorite !== undefined ? { isfavorite: input.isFavorite } : {}),
      ...(input.searchTerm ? { searchterm: input.searchTerm } : {}),
      ...(input.nameStartsWith !== undefined ? { namestartswith: input.nameStartsWith } : {}),
      ...(input.nameStartsWithOrGreater !== undefined ? { namestartswithorgreater: input.nameStartsWithOrGreater } : {}),
      ...(input.nameLessThan !== undefined ? { namelessthan: input.nameLessThan } : {}),
    };
    if (extra.isfavorite !== undefined && user) nameQuery.isfavorite = extra.isfavorite;
    return { kind, mediaQuery, nameQuery, ...context, userId: user?.Id,
      ...(itemValueTypes ? { itemValueTypes } : {}) };
  }

  async queryNamedPrefixes(kind: string, input: NamedDiscoveryRequest, options: NamedSelectionOptions & { signal: AbortSignal }) {
    return this.#runWithStates(async db => {
      const selection = await this.#namedSelection(db, kind, input, options);
      return selection ? await queryItemNamePrefixes(db, buildPostgresNamedItemPlan(db, {
        ...selection, enableTotalRecordCount: false,
      }), options.signal) : [];
    }, { channelViews: Boolean(options.user), signal: options.signal });
  }

  async queryNamedItems(requestedKind: string, input: NamedDiscoveryRequest = {}, selectionOptions: NamedSelectionOptions = {}) {
    const { user = null, signal } = selectionOptions;
    return this.#runWithStates(async db => {
      const selection = await this.#namedSelection(db, requestedKind, input, selectionOptions);
      if (!selection) return { Items: [], TotalRecordCount: 0, StartIndex: input.startIndex ?? 0 };
      const { kind, mediaQuery, nameQuery, ...context } = selection;
      const plan = buildPostgresNamedItemPlan(db, { ...selection,
        startIndex: input.startIndex ?? 0, limit: input.limit, enableTotalRecordCount: input.enableTotalRecordCount !== false });
      // Named-query counts have their own scope and inheritance rules, so this
      // controller projects them after the ordinary DTO fields.
      const includeCounts = input.fields?.some(field => field.toLowerCase() === 'itemcounts');
      const options = dtoOptions({ ...input,
        fields: input.fields?.filter(field => field.toLowerCase() !== 'itemcounts') });
      const Items: ItemDto[] = [];
      const { total, startIndex } = await visitPostgresItemPlanPages(db, plan, { signal }, async page => {
        if (!page.rows.length) return;
        const baseRows = await loadPostgresPageGraph(db, page.rows, context.navigation, { signal });
        const state = await this.load(db, user, { baseRows, signal });
        await withCleanup(async () => {
          signal?.throwIfAborted();
          const items = page.rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
          await this.#prefetchPostgresDtos(items, state, user, options);
          const counts = includeCounts ? await queryPostgresNamedItemCounts(db, {
            kind, ids: items.map(item => item.Id), query: { excludeitemtypes: mediaQuery.excludeitemtypes,
              mediatypes: mediaQuery.mediatypes, ...(nameQuery.isplayed === undefined ? {} : { isplayed: nameQuery.isplayed }) },
            ...context, signal,
          }) : new Map();
          for (const item of items) {
            signal?.throwIfAborted();
            const dto = await projectItem(item, state, user, options, this.options);
            if (counts.has(idKey(item.Id))) Object.assign(dto, counts.get(idKey(item.Id)));
            Items.push(dto);
          }
        }, [() => state.dispose({ session: db })], 'Named item page cleanup failed.');
      });
      return { Items, TotalRecordCount: total, StartIndex: startIndex };
    }, { channelViews: Boolean(user), signal });
  }

  async getStudioDto(name: string, { user = null }: UserQueryOptions = {}) {
    return this.getNamedItemDto('Studio', name, { user });
  }

  queryPeople(input: PeopleDiscoveryInput & DtoQuery & { fields: readonly string[] }, { user = null, signal }: UserRequestOptions = {}) {
    return this.#runWithStates(async db => {
      const navigationRows = await loadPostgresNavigationRows(db, undefined, { signal });
      const navigation = await this.load(db, user, { baseRows: navigationRows, includeUserData: false, signal });
      const policy = user?.Policy;
      const restricted = policy && (policy.EnableAllFolders !== true || policy.BlockedMediaFolders?.length
        || (user.MaxParentalRatingScore ?? policy.MaxParentalRatingScore ?? policy.MaxParentalRating) != null
        || policy.BlockedTags?.length || policy.AllowedTags?.length || policy.BlockUnratedItems?.length);
      const excludedSearchRoots = clrTrim(input.searchTerm ?? '') ? this.#excludedSearchRoots(navigation, user) : undefined;
      const visibility = user && (restricted || excludedSearchRoots?.length)
        ? await this.#postgresUserViewVisibility(navigation, user) : undefined;
      // The by-name list has no tagged-item counts. The repository requires a
      // Person row before paging, then the individual DTOs are checked for visibility.
      const options = dtoOptions({ ...input, fields: input.fields.filter(field => field.toLowerCase() !== 'itemcounts') });
      const Items: ItemDto[] = [];
      const { total, startIndex } = await visitPostgresPeople(db, input, {
        userId: user?.Id, visibility, excludedSearchRoots, culture: this.options.localization?.context?.culture, signal,
      }, async names => {
        if (!names.length) return;
        const ids = names.map(name => nativePersonIdentity(name, this.options).Id);
        const state = await this.#loadPostgresItemState(db, ids, user, { navigationRows, signal });
        await withCleanup(async () => {
          const items = ids.map(id => state.byId.get(idKey(id))).filter(hasItem).filter(item => item.Type === 'Person');
          const visible = await this.#filterPostgresStandalonePage(db, items, user, state, { skipRelatedNameCheck: true, signal });
          await this.#prefetchPostgresDtos(visible, state, user, options);
          for (const item of visible) {
            signal?.throwIfAborted();
            Items.push(await projectItem(item, state, user, options, this.options));
          }
        }, [() => state.dispose({ session: db })], 'People query page cleanup failed.');
      });
      return { Items, TotalRecordCount: total, StartIndex: startIndex };
    }, { channelViews: Boolean(user), signal });
  }

  queryYears(input: YearQueryInput = {}, { user = null, hasUser = Boolean(user), signal }: UserRequestOptions & { hasUser?: boolean } = {}) {
    return this.#runWithStates(async db => {
      let navigationRows = await loadPostgresNavigationRows(db, input.parentId, { signal });
      if (nonemptyId(input.parentId)) {
        const rows = await loadPostgresRowsByIds(db, [input.parentId], { signal });
        navigationRows = await loadPostgresPageGraph(db, rows, navigationRows, { signal });
      }
      const state = await this.load(db, user, { includeUserData: false, baseRows: navigationRows });
      let parent;
      if (input.parentId !== undefined) {
        if (!nonemptyId(input.parentId)) throw libraryError(400, 'Error processing request.');
        parent = state.byId.get(idKey(input.parentId));
        if (!parent) throw libraryError(400, 'Error processing request.');
      } else parent = hasUser ? userRootItem(state) : state.items.find(item => item.Type === 'AggregateFolder');
      if (!parent) throw libraryError(500, 'Error processing request.');
      if (hasUser && input.recursive === false && parent.Type === 'AggregateFolder') {
        parent = userRootItem(state) ?? parent;
      }
      const virtualChildren = (source: LibraryQueryState) => this.#rootVirtualChildren(source);
      const visiblePage: YearVisibility = (source, entries) => this.#yearVisibilityPage(db, user, source, entries, signal);
      const specialChildren = createYearSpecialChildren<LibraryQueryState, LibraryUser | null | undefined>({ library: this, database: db, state, user,
        navigationRows, signal, visiblePage, virtualChildren,
        visibilityFor: source => this.#postgresVisibility(source, user),
        physicalIdsFor: items => this.#postgresPhysicalIds(items, state),
        nextUpIdsFor: items => nextUpTopParentIds(items, state, (folder: PhysicalFolderProjection) => resolvedPhysicalFolderIds(folder, state), user, this),
        prepareVisibility: (plan, options) => this.#prepareFolderQueryVisibility(db, user, state, plan, options),
        memoryRatingContext: async () => postgresParentalRatingContext(this.options, await this.rootFolderPlan(state)),
        internalPlan: (query, consume) => this.#queryItems(query,
          { user, signal, fromUserViewChildren: true, checkParentAccess: false }, (_database, plan, owner) => consume(plan, owner)),
      });
      const selected = dtoOptions({ ...input, fields: input.fields?.filter(field => field.toLowerCase() !== 'itemcounts') });
      const projectPage = async (items: readonly NativeItemEntity[]) => {
        const page = await this.load(db, user, { baseRows: await loadPostgresPageGraph(db,
          await loadPostgresRowsByIds(db, items.map(item => item.Id), { signal }), navigationRows, { signal }) });
        let failed = false, primary;
        try {
          for (const item of items) this.adoptLiveItem(page, item);
          await this.#prefetchPostgresDtos(items, page, user, selected);
          const result = [];
          for (const item of items) result.push(await projectItem(item, page, user, selected, this.options));
          return result;
        } catch (reason) { failed = true; primary = reason; throw reason; }
        finally {
          try { await page.dispose({ session: db }); }
          catch (cleanup) { throw libraryScopeFailure(failed ? [primary, cleanup] : [cleanup], 'Year DTO release failed.'); }
        }
      };
      const execute = (item: NativeItemEntity) => queryYears<LibraryQueryState, LibraryUser | null | undefined, ItemDto>({ library: this, database: db, input, user, hasUser,
        parent: this.adoptLiveItem(state, item), state, virtualChildren, specialChildren, visiblePage, projectPage, signal });
      return this.itemCreation ? this.itemCreation.withItem(parent.Id, item => execute(item ?? parent)) : execute(parent);
    }, { channelViews: Boolean(user), signal });
  }

  async #yearVisibilityPage(db: PostgresDatabase, user: LibraryUser | null | undefined, source: PostgresYearsSource,
    entries: YearFramePage, signal: AbortSignal | undefined) {
    if (!user) throw libraryError(400, "Value cannot be null. (Parameter 'user')");
    const withGraph = async <Result>(ids: readonly string[], consume: (state: LibraryQueryState) => Result | PromiseLike<Result>): Promise<Result> => {
      signal?.throwIfAborted();
      const page = await this.load(db, user, { includeUserData: false,
        baseRows: await loadPostgresItemGraph(db, ids) });
      let failed = false, primary;
      try { return await consume(page); }
      catch (reason) { failed = true; primary = reason; throw reason; }
      finally {
        try { await page.dispose({ session: db }); }
        catch (cleanup) { throw libraryScopeFailure(failed ? [primary, cleanup] : [cleanup], 'Year visibility release failed.'); }
      }
    };
    const check = async (item: NativeItemEntity, page: LibraryQueryState, resolveCollectionFolders?: VisibilityCheckOptions['resolveCollectionFolders']) => {
      signal?.throwIfAborted();
      const key = idKey(item.Id), stored = page.byId.get(key);
      this.adoptLiveItem(page, item);
      try {
        return await this.#postgresStandaloneVisible(db, item, user, page,
          { checkStandaloneParents: false, resolveCollectionFolders });
      } finally {
        if (stored) page.byId.set(key, stored);
        else page.byId.delete(key);
      }
    };
    const single = (item: NativeItemEntity) => {
      // Collection visibility can reject this live item before reading its relations.
      if (item.Type === 'CollectionFolder' && user.Policy && !visibleLibrary(item, user, this.options.libraryOptions)) return false;
      return withGraph([item.Id], page => check(item, page));
    };
    // These consumers can enumerate relations in the admitted graph. Keep
    // their graph scoped to the individual occurrence, in traversal order.
    const sharesGraph = (type: string, folder?: boolean | null) => !folder && !NAME_TYPES.has(type) && type !== 'BoxSet' && type !== 'Playlist';
    const mask: boolean[] = [];
    for (let start = 0; start < entries.length;) {
      let end = start + 1;
      if (sharesGraph(entries[start].type, entries[start].folder)) {
        while (end < entries.length && sharesGraph(entries[end].type, entries[end].folder)) end++;
      }
      if (end === start + 1) mask.push(await source.withSlot(entries[start].slot, single));
      else {
        const group = entries.slice(start, end);
        const decisions = await withGraph(group.map(entry => entry.id), page => {
          const resolve = this.#collectionFolderResolver(page);
          return source.withSlots(group.map(entry => entry.slot), item => {
            const stored = page.byId.get(idKey(item.Id));
            // A live occurrence may have changed since it entered the queue.
            // Use its own graph if its parent or rating lookups can differ.
            const sameReferences = stored && stored.Type === item.Type && ['ParentId', 'OwnerId', 'SeasonId', 'SeriesId']
              .every(key => idKey(stored[key]) === idKey(item[key]));
            return sameReferences && sharesGraph(item.Type, item.IsFolder) ? check(item, page, resolve) : single(item);
          });
        });
        mask.push(...decisions);
      }
      start = end;
    }
    return mask;
  }

  async getYearDto(year: number, { user = null, resolveUser }: UserQueryOptions & { resolveUser?: () => LibraryUser | null | PromiseLike<LibraryUser | null> } = {}) {
    if (!Number.isInteger(year) || year <= 0 || year > 2147483647) {
      throw libraryError(400, 'Years less than or equal to 0 are invalid.');
    }
    return this.#runWithStates(async () => {
      const named = await this.getYear(year);
      if (resolveUser) user = await resolveUser();
      return this.#projectNamedItemDto(named, user);
    }, { channelViews: Boolean(user || resolveUser) });
  }

  async getNamedItemDto(kind: string, name: string, { user = null }: UserQueryOptions = {}) {
    return this.#runWithStates(async () => {
    const factories: Readonly<Record<string, 'getStudio' | 'getGenre' | 'getMusicGenre' | 'getArtist' | 'getPerson' | undefined>> =
      { Studio: 'getStudio', Genre: 'getGenre', MusicGenre: 'getMusicGenre', MusicArtist: 'getArtist', Person: 'getPerson' };
    const factory = factories[kind];
    if (!factory || !Object.hasOwn(factories, kind)) throw new TypeError('Unsupported named item kind.');
    let named: NativeItemEntity | null;
    if (['Genre', 'MusicGenre'].includes(kind) && name.includes('-')) {
      const row = await this.#runWithStates(db => queryPostgresNamedSlug(db, kind, name));
      if (row) named = mapRecord(row);
      else if (kind === 'MusicGenre') return null;
      else {
        named = newNativeItemEntity('MediaBrowser.Controller.Entities.Genre');
      }
    } else named = await this[factory](name);
    return named ? this.#projectNamedItemDto(named, user) : null;
    }, { channelViews: Boolean(user) });
  }

  #projectNamedItemDto(named: NativeItemEntity, user: LibraryUser | null | undefined) {
    return this.#runWithStates(async db => {
      const context = await this.#namedQueryContext(db, user);
      const state = await this.#loadPostgresItemState(db, nonemptyId(named.Id) ? [named.Id] : [], user,
        { navigationRows: context.navigation });
      const item = state.byId.get(idKey(named.Id)) ?? named;
      if (!state.byId.has(idKey(item.Id))) { state.adoptItem(item); state.byId.set(idKey(item.Id), item); state.items.push(item); }
      const options = dtoOptions({}, true);
      await this.#prefetchPostgresDtos([item], state, user, options, { artistBatch: false });
      return projectItem(item, state, user, options, this.options);
    });
  }

  async queryLatestItems(input: LatestDiscoveryRequest = {}, { user, signal }: UserRequestOptions = {}) {
    return this.#runWithStates(async db => {
      const configuration = () => {
        if (!user?.Configuration) throw new TypeError('Latest items require an authoritative user configuration.');
        return user.Configuration;
      };
      const requestedRows = nonemptyId(input.parentId) ? await loadPostgresRowsByIds(db, [input.parentId], { signal }) : [];
      const navigationRows = await loadPostgresNavigationRows(db, input.parentId, { signal });
      const navigationGraph = await loadPostgresPageGraph(db, requestedRows, navigationRows, { signal });
      const navigation = await this.load(db, user, { includeUserData: false, baseRows: navigationGraph, signal });
      const parent = navigation.byId.get(idKey(input.parentId));
      const selectPage = async () => {
        if (parent?.IsFolder && parent.Type !== 'Channel' && !await this.#postgresStandaloneVisible(db, parent, user, navigation,
          { skipAllowedTags: parent.Type !== 'Playlist' })) {
          return { rows: [], childCounts: [] };
        }
        if (parent?.Type === 'Channel') {
          if (user && !await this.#postgresStandaloneVisible(db, parent, user, navigation, { skipAllowedTags: true })) {
            return { rows: [], childCounts: [] };
          }
          const access = this.channelViewsAccess;
          if (!access) return { rows: [], childCounts: [] };
          signal?.throwIfAborted();
          return access.withLatestChannelItems({ User: user, ChannelIds: [parent.Id],
            IsPlayed: input.isPlayed ?? (configuration().HidePlayedInLatest ? false : undefined),
            Limit: (input.limit ?? 20) + (input.startIndex ?? 0), IncludeItemTypes: input.includeItemTypes ?? [], EnableTotalRecordCount: false },
            async channelQuery => channelQuery ? queryPostgresLatestItems(db, {
              ...await this.#channelQueryContext(db, channelQuery, user, signal), channelQuery, signal,
              groupItems: input.groupItems !== false, limit: input.limit ?? 20, startIndex: input.startIndex,
            }) : { rows: [], childCounts: [] });
        }
        let parents: readonly RootNavigationItem[] = parent?.IsFolder ? [parent] : [];
        let isPlayed = input.isPlayed ?? (configuration().HidePlayedInLatest ? false : undefined);
        // The source clears the played filter only for an explicit music collection,
        // before it falls back to the user root's authorized folders.
        if (parents.some(item => item.Type === 'CollectionFolder' && collectionType(item) === 'music')) isPlayed = undefined;
        const rootFolders = await this.navigationChildren(navigation, user);
        const isCollection = (item: RootNavigationItem) => ['CollectionFolder', 'PlaylistsFolder', 'BasePluginFolder'].includes(item.Type);
        if (!parents.length) parents = rootFolders.filter(item => {
          if (!item.IsFolder) return false;
          const excluded = configuration().LatestItemsExcludes;
          if (!excluded) throw new TypeError('Latest items require the user exclusion list.');
          return !excluded.some(id => sameId(id, item.Id));
        });
        if (!parents.length) return { rows: [], childCounts: [] };

        let includeItemTypes = input.includeItemTypes ?? [];
        if (!includeItemTypes.length) {
          const views = parents.filter(item => item.Type === 'UserView');
          if (views.length && views.every(item => collectionType(item) === 'movies')) includeItemTypes = ['Movie'];
          else if (views.length && views.every(item => collectionType(item) === 'tvshows')) includeItemTypes = ['Episode'];
        }
        const mediaTypes = includeItemTypes.length ? [] : [...new Set(parents
          .filter(isCollection).flatMap(item => {
            switch (collectionType(item)) {
              case 'books': return ['Book', 'Audio'];
              case 'music': return ['Audio'];
              case 'photos': case 'homevideos': return ['Photo', 'Video'];
              default: return ['Video'];
            }
          }))];
        const query = {
          includeitemtypes: includeItemTypes,
          mediatypes: mediaTypes,
          ...(includeItemTypes.length ? {} : { isfolder: false }),
          ...(!includeItemTypes.length && !mediaTypes.length
            ? { excludeitemtypes: ['Person', 'Studio', 'Year', 'MusicGenre', 'Genre'] } : {}),
          ismissing: false,
          ...(isPlayed === undefined ? {} : { isplayed: isPlayed }),
          sortby: ['DateCreated', 'SortName', 'ProductionYear'],
          sortorder: ['Descending', 'Descending', 'Descending'],
        };
        const ancestorIds = () => parents.map(item => {
          if (item.Type !== 'UserView') return item.Id;
          if (typeof item.DisplayParentId === 'string' && nonemptyId(item.DisplayParentId)) return item.DisplayParentId;
          return item.ParentId && nonemptyId(item.ParentId) ? item.ParentId : item.Id;
        });
        let scope: ItemQueryScope;
        if (parents.every(item => isCollection(item) || item.Type === 'UserView')) {
          const topParentIds = [...new Map(parents.flatMap(item => item.Type === 'PlaylistsFolder'
            ? [item.Id] : queryTopParentIds(item, navigation, user, rootFolders))
            .map(id => [idKey(id), id])).values()];
          scope = topParentIds.length ? { topParentIds } : { ancestorIds: ancestorIds() };
        } else if (parents.length === 1 && ['BoxSet', 'Playlist'].includes(parents[0].Type)
          && (await db.rows('LinkedChildren', { where: { ParentId: parents[0].Id }, columns: ['ParentId'], limit: 1, signal })).length) {
          scope = { boxSetRepositoryId: parents[0].Id };
        } else scope = { ancestorIds: ancestorIds() };
        const parentType = parents.filter(item => isCollection(item) || item.Type === 'UserView')
          .map(item => collectionType(item) || null).find(type => type != null) ?? null;
        const containerVisibility = await this.#postgresVisibility(navigation, user);
        if (!containerVisibility || !user) throw new TypeError('Latest items require an authoritative viewer.');
        const { topParentIds: _topParentIds, libraryTopParentIds: _libraryTopParentIds, ...visibility } = containerVisibility;
        return queryPostgresLatestItems(db, { query, scope, userId: user.Id, visibility, containerVisibility, signal,
          collectionType: parentType, groupItems: input.groupItems !== false, limit: input.limit ?? 20, startIndex: input.startIndex });
      };
      const page = await selectPage();
      signal?.throwIfAborted();
      if (!page.rows.length) return [];
      const graphRows = await loadPostgresPageGraph(db, page.rows, parent?.Type === 'Channel'
        ? await loadPostgresNavigationRows(db, input.parentId, { signal }) : navigationGraph, { signal });
      const state = await this.load(db, user, { baseRows: graphRows, signal });
      const options = dtoOptions(input);
      if (options.enableUserData) state.folderStats = await this.#folderStats(db,
        page.rows.filter(row => row.IsFolder).map(row => row.Id), user, state, { signal });
      if (!user) throw new TypeError('Latest item projection requires an authoritative viewer.');
      if (readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
      const selections = page.rows.flatMap((row, index) => {
        const item = state.byId.get(idKey(row.Id));
        return item ? [{ item, childCount: page.childCounts[index] }] : [];
      });
      signal?.throwIfAborted();
      await this.#prefetchPostgresDtos(selections.map(entry => entry.item), state, user, options);
      const dtos = [];
      for (const { item, childCount } of selections) {
        signal?.throwIfAborted();
        const dto = await projectItem(item, state, user, options, this.options);
        if (childCount > 0) dto.ChildCount = childCount;
        dtos.push(dto);
      }
      return dtos;
    }, { channelViews: Boolean(user && requestsItemField(input, 'ItemCounts')), channelItems: true, signal });
  }

  async queryNextUpEpisodes(input: NextUpDiscoveryRequest = {}, { user, signal }: UserRequestOptions = {}) {
    return this.#runWithStates(db => this.#queryNextUpEpisodesPostgres(db, input, user, signal),
      { channelItems: requestsItemField(input, 'CanDelete'), signal });
  }

  async #embyAlbumFolders(db: PostgresDatabase, user: LibraryUser | null | undefined, ids: readonly (string | undefined)[], signal?: AbortSignal) {
    const folders = await spokenFolderCandidates(db, ids, signal);
    if (!folders.length) return new Map<string, string>();
    const state = await this.#loadPostgresItemState(db, folders, user, { includeUserData: false,
      navigationRows: await loadPostgresNavigationRows(db, undefined, { signal }), signal });
    const candidates = folders.map(id => state.byId.get(idKey(id))).filter(hasItem);
    const visible = await this.#filterPostgresStandalonePage(db, candidates, user, state, { checkStandaloneParents: true, signal });
    signal?.throwIfAborted();
    return authorizedSpokenFolders(db, { userId: user?.Id, visibility: await this.#postgresVisibility(state, user), signal },
      visible.map(item => item.Id));
  }

  async updateEmbyAlbumPreference(id: string, user: LibraryUser, change: SpokenPreference) {
    return this.store.serializeWrites(() => this.#runWithStates(async db => {
      const directory = (await this.#embyAlbumFolders(db, user, [id])).get(idKey(id));
      if (!directory) return false;
      await this.store.transaction(current => saveSpokenPreference(current, user.Id, directory, change));
      return true;
    }));
  }

  async queryEmbyContinuation(kind: 'series' | 'album', id: string | null | undefined,
    input: DiscoveryRequest & DtoQuery, { user, signal, scopedResume, partialOnly }: {
      user: LibraryUser; signal: AbortSignal; scopedResume?: boolean; partialOnly?: boolean;
    }) {
    const empty = { Items: [] as ItemDto[], TotalRecordCount: 0 };
    if (!id || !nonemptyId(id)) return empty;
    return this.#runWithStates(async db => {
      signal.throwIfAborted();
      const directory = kind === 'album' ? (await this.#embyAlbumFolders(db, user, [id], signal)).get(idKey(id)) : undefined;
      const scopeId = directory ?? id;
      const requested = await loadPostgresRowsByIds(db, [scopeId], { signal });
      const navigationRows = await loadPostgresNavigationRows(db, scopeId, { signal });
      const graph = await loadPostgresPageGraph(db, requested, navigationRows, { signal });
      const navigation = await this.load(db, user, { includeUserData: false, baseRows: graph, signal });
      const root = navigation.byId.get(idKey(scopeId));
      const expected = kind === 'series' ? 'Series' : directory ? 'Folder' : 'MusicAlbum';
      if (scopedResume && root && root.Type !== expected) return null;
      if (!root || root.Type !== expected
        || !await this.#postgresStandaloneVisible(db, root, user, navigation)) {
        return kind === 'album' ? null : empty;
      }
      const visibility = await this.#postgresVisibility(navigation, user);
      const plan = buildEmbyContinuationPage(db, kind === 'series' ? {
        kind, key: root.PresentationUniqueKey || createPresentationUniqueKey(root, { libraryOptions: this.options.libraryOptions }),
        includeSpecials: this.options.configuration.DisplaySpecialsWithinSeasons ?? true,
      } : { kind, bookFolder: root.Type === 'Folder' }, {
        id: root.Id, userId: user.Id, visibility, startIndex: input.startIndex, limit: input.limit,
        resume: scopedResume, partialOnly,
      });
      const options = dtoOptions(input);
      if (readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
      const Items: ItemDto[] = [];
      const { total } = await visitPostgresItemPlanPages(db, plan, { signal }, async page => {
        signal.throwIfAborted();
        const baseRows = await loadPostgresPageGraph(db, page.rows, graph, { signal });
        const state = await this.load(db, user, { baseRows, signal });
        await withCleanup(async () => {
          const ordered = page.rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
          await this.#prefetchPostgresDtos(ordered, state, user, options);
          for (const item of ordered) {
            signal.throwIfAborted();
            const dto = await projectItem(item, state, user, options, this.options);
            if (item.Type === 'AudioBook') {
              dto.AlbumId = dtoId(id);
              dto.Album ??= root.Name;
            }
            Items.push(dto);
          }
        }, [() => state.dispose({ session: db })], 'Continuation page cleanup failed.');
      });
      return { Items, TotalRecordCount: total };
    }, { channelItems: requestsItemField(input, 'CanDelete'), signal });
  }

  async #queryNextUpEpisodesPostgres(db: PostgresDatabase, input: NextUpDiscoveryRequest, user: LibraryUser | null | undefined,
    signal?: AbortSignal) {
    if (!user) throw libraryError(400, 'Error processing request.');
    if (input.parentId !== undefined && sameId(input.parentId, EMPTY_ID)) {
      throw libraryError(400, "Guid can't be empty (Parameter 'id')");
    }

    const navigationRows = await loadPostgresNavigationRows(db, undefined, { signal });
    const requestedRows = await loadPostgresRowsByIds(db, [input.seriesId, input.parentId].filter(nonemptyId), { signal });
    const navigationGraph = await loadPostgresPageGraph(db, requestedRows, navigationRows, { signal });
    const navigation = await this.load(db, user, { includeUserData: false, baseRows: navigationGraph, signal });
    const series = nonemptyId(input.seriesId) ? navigation.byId.get(idKey(input.seriesId)) : null;
    if (series && !await this.#postgresStandaloneVisible(db, series, user, navigation, { checkStandaloneParents: false })) {
      return { Items: [], TotalRecordCount: 0, StartIndex: input.startIndex ?? 0 };
    }
    const seriesKey = series?.Type === 'Series'
      ? series.PresentationUniqueKey ?? createPresentationUniqueKey(series,
        { libraryOptions: this.options.libraryOptions })
      : null;

    let parents: readonly RootNavigationItem[] = [];
    if (!seriesKey) {
      if (input.parentId !== undefined) {
        const parent = navigation.byId.get(idKey(input.parentId));
        if (parent && !['UserRootFolder', 'AggregateFolder'].includes(parent.Type)
          && !await this.#postgresStandaloneVisible(db, parent, user, navigation, { checkStandaloneParents: false })) {
          return { Items: [], TotalRecordCount: 0, StartIndex: input.startIndex ?? 0 };
        }
        parents = parent ? [parent] : [];
      } else {
        const excluded = user.Configuration?.LatestItemsExcludes ?? [];
        parents = (await this.navigationChildren(navigation, user))
          .filter(item => item.IsFolder && !excluded.some(id => sameId(id, item.Id)));
      }
    }

    const topParentIds = seriesKey ? [] : [...await nextUpTopParentIds(parents, navigation,
      folder => resolvedPhysicalFolderIds(folder, navigation), user, this)];
    const visibility = await this.#postgresVisibility(navigation, user);
    // A Live TV view is its own top parent. It has no CollectionFolder or
    // physical library entry. Admit only the requested, authorized view.
    const roots = seriesKey && series ? [repositoryTopParentId(series)] : topParentIds;
    for (const id of roots) {
      if (!nonemptyId(id)) continue;
      const root = navigation.byId.get(idKey(id));
      if (root?.Type !== 'UserView' || collectionType(root) !== 'livetv') continue;
      if (!user.Policy?.EnableLiveTvAccess || nonemptyId(root.UserId) && !sameId(user.Id, root.UserId)) {
        return { Items: [], TotalRecordCount: 0, StartIndex: input.startIndex ?? 0 };
      }
      if (visibility.topParentIds) visibility.topParentIds = [...visibility.topParentIds, root.Id];
    }
    const page = await queryPostgresNextUpPage(db, {
      ...(seriesKey ? { seriesKeys: [seriesKey] } : { seriesDiscovery: {
        topParentIds,
        nextUpDateCutoff: input.nextUpDateCutoff ?? MIN_DATE,
        limit: series?.Type === 'Series' ? 11 : undefined,
      } }),
      userId: user.Id,
      // ParentId scopes key discovery. Rank every copy of a discovered series
      // across the user's allowed libraries, including for an explicit series.
      visibility,
      displaySpecialsWithinSeasons: this.options.configuration.DisplaySpecialsWithinSeasons === true,
      enableRewatching: input.enableRewatching === true,
      signal,
      enableResumable: input.enableResumable !== false,
      enableUserData: input.enableuserdata !== false,
      startIndex: input.startIndex ?? 0,
      limit: input.limit,
      enableTotalRecordCount: input.enableTotalRecordCount !== false,
    });
    const graphRows = await loadPostgresPageGraph(db, page.rows, navigationGraph, { signal });
    const state = await this.load(db, user, { baseRows: graphRows, signal });
    const options = dtoOptions(input);
    if (readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
    const projectionItems = page.rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
    await this.#prefetchPostgresDtos(projectionItems, state, user, options);
    const items = [];
    for (const item of projectionItems) {
      signal?.throwIfAborted();
      items.push(await projectItem(item, state, user, options, this.options));
    }
    return { Items: items, TotalRecordCount: page.total, StartIndex: input.startIndex ?? 0 };
  }

  async querySeriesEpisodes(input: SeriesDiscoveryRequest = {}, { user = null, isApiKey = false, forPlayback = false, signal }:
    UserRequestOptions & { isApiKey?: boolean; forPlayback?: boolean } = {}) {
    return this.#runWithStates(async db => {
      const requestedId = input.seasonId ?? input.seriesId;
      // The controller looks up the season instead of the route series when
      // SeasonId is supplied. Only the ID passed to LibraryManager is required.
      if (sameId(requestedId, EMPTY_ID)) throw libraryError(400, "Guid can't be empty (Parameter 'id')");
      const requestedRows = await loadPostgresRowsByIds(db, [requestedId], { signal });
      const navigationRows = await loadPostgresNavigationRows(db, requestedId, { signal });
      const targetGraph = await loadPostgresPageGraph(db, requestedRows, navigationRows, { signal });
      const navigation = await this.load(db, user, { includeUserData: false, baseRows: targetGraph, signal });
      const target = navigation.byId.get(idKey(requestedId));
      let series;
      let mode: 'series' | 'season' | 'number';
      if (input.seasonId) {
        if (!target || target.Type !== 'Season' || user && !await this.#postgresStandaloneVisible(db, target, user, navigation)) {
          throw Object.assign(libraryError(404, `No season exists with Id ${guid(input.seasonId)}`),
            { showsNotFound: true });
        }
        series = resolveSeries(target, navigation.byId);
        mode = 'season';
      } else {
        if (!target || target.Type !== 'Series' || user && !await this.#postgresStandaloneVisible(db, target, user, navigation)) {
          throw Object.assign(libraryError(404, 'Series not found'), { showsNotFound: true });
        }
        series = target;
        mode = input.season === undefined ? 'series' : 'number';
      }

      // StartItemId.HasValue triggers a video lookup even for an empty list.
      // Check it after target visibility so a missing series still returns 404.
      if (!forPlayback && sameId(input.startItemId, EMPTY_ID)) throw libraryError(400, "Guid can't be empty (Parameter 'id')");

      // Season.GetEpisodes short-circuits channel series before issuing its
      // repository query. Series.GetEpisodes supplies a preloaded episode list.
      if (mode !== 'series' && (!series || series.SourceType === 'Channel' || series.SourceType === 1)) {
        return { Items: [], TotalRecordCount: 0, StartIndex: input.startIndex ?? 0 };
      }
      const rawSeriesKey = series?.PresentationUniqueKey;
      const seriesKey = typeof rawSeriesKey === 'string' && clrTrim(rawSeriesKey)
        ? rawSeriesKey
        : (series ? createPresentationUniqueKey(series, { libraryOptions: this.options.libraryOptions }) : null);
      const visibility = await this.#postgresVisibility(navigation, user);
      const includeMissing = Boolean(isApiKey
        || (user?.DisplayMissingEpisodes ?? user?.Configuration?.DisplayMissingEpisodes));
      const selection: SeriesEpisodeOptions = {
        mode, signal,
        seriesKey,
        seriesId: series?.Id,
        seasonId: target?.Id,
        seasonNumber: input.season,
        includeMissing,
        includeSpecials: this.options.configuration.DisplaySpecialsWithinSeasons ?? true,
        groupByPresentationKey: Boolean(user),
        isMissing: input.isMissing,
        forPlayback,
        startItemId: input.startItemId,
        adjacentTo: input.adjacentTo,
        random: String(input.sortBy ?? '').toLowerCase() === 'random',
        startIndex: input.startIndex,
        limit: input.limit,
        visibility: episodeVisibility(visibility),
      };
      if (forPlayback) {
        // The remote command only sends ids. Visibility is rechecked in
        // bounded batches by filterPlaybackItems before dispatch.
        const page = await queryPostgresSeriesEpisodeIds(db, selection);
        return { Items: page.ids.map(Id => ({ Id, Type: 'Episode' })), TotalRecordCount: page.total, StartIndex: page.startIndex };
      }
      const page = await queryPostgresSeriesEpisodePage(db, selection);
      const graphRows = await loadPostgresPageGraph(db, page.rows, targetGraph, { signal });
      const state = await this.load(db, user, { baseRows: graphRows, signal });
      const options = dtoOptions(input);
      if (user && readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
      const projectionItems = page.rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
      await this.#prefetchPostgresDtos(projectionItems, state, user, options);
      const items = [];
      for (const episode of projectionItems) {
        signal?.throwIfAborted();
        items.push(await projectItem(episode, state, user, options, this.options));
      }
      return { Items: items, TotalRecordCount: page.total, StartIndex: input.startIndex ?? 0 };
    }, { channelItems: requestsItemField(input, 'CanDelete'), signal });
  }

  async querySeriesSeasons(input: SeriesDiscoveryRequest = {}, { user = null, beforeProjection = null, signal }: ProjectionRequestOptions = {}) {
    return this.#runWithStates(async db => {
      if (sameId(input.seriesId, EMPTY_ID)) throw libraryError(400, "Guid can't be empty (Parameter 'id')");
      const seriesId = guid(input.seriesId);
      const navigationRows = await loadPostgresNavigationRows(db, seriesId, { signal });
      const navigation = await this.load(db, user, { includeUserData: false, baseRows: navigationRows, signal });
      const target = navigation.byId.get(idKey(seriesId));
      if (!target || target.Type !== 'Series' || user && !await this.#postgresStandaloneVisible(db, target, user, navigation)) {
        throw Object.assign(libraryError(404, 'Series not found'), { showsNotFound: true });
      }
      const seriesKey = target.PresentationUniqueKey ?? createPresentationUniqueKey(target,
        { libraryOptions: this.options.libraryOptions });
      let isMissing = input.isMissing;
      if (user && !(user.DisplayMissingEpisodes ?? user.Configuration?.DisplayMissingEpisodes)) isMissing = false;
      let visibility = await this.#postgresVisibility(navigation, user);
      if (visibility) {
        const { topParentIds: _repositoryScope, ...explicitVisibility } = visibility;
        visibility = explicitVisibility;
      }
      const page = await queryPostgresSeriesSeasonPage(db, {
        seriesKey, signal,
        isSpecialSeason: input.isSpecialSeason,
        isMissing,
        adjacentTo: input.adjacentTo,
        userId: user?.Id,
        visibility,
        groupByPresentationKey: Boolean(user),
      });
      const graphRows = await loadPostgresPageGraph(db, page.rows, navigationRows, { signal });
      const state = await this.load(db, user, { baseRows: graphRows, signal });
      state.folderStats = await this.#folderStats(db, page.rows.map(row => row.Id), user, state, { signal });
      beforeProjection?.();
      const options = dtoOptions(input);
      if (user && readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
      const projectionItems = page.rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
      await this.#prefetchPostgresDtos(projectionItems, state, user, options);
      const items = [];
      for (const season of projectionItems) {
        signal?.throwIfAborted();
        items.push(await projectItem(season, state, user, options, this.options));
      }
      return { Items: items, TotalRecordCount: page.total, StartIndex: 0 };
    }, { channelItems: requestsItemField(input, 'CanDelete'), signal });
  }

  async querySimilarItems(input: SimilarDiscoveryRequest = {}, {
    user = null, beforeProjection = null, signal, embyClient,
  }: ProjectionRequestOptions & { embyClient?: boolean } = {}) {
    return this.#runWithStates(db => this.#querySimilarItemsPostgres(
      db, input, { user, beforeProjection, signal }, embyClient), { channelViews: Boolean(user), channelItems: requestsItemField(input, 'CanDelete') });
  }
  async #querySimilarItemsPostgres(db: PostgresDatabase, input: SimilarDiscoveryRequest,
    { user, beforeProjection, signal }: ProjectionRequestOptions, embyClient = false) {
    const navigationRows = await loadPostgresNavigationRows(db,
      sameId(input.itemId, EMPTY_ID) ? undefined : input.itemId);
    const navigation = await this.load(db, user, { includeUserData: false, baseRows: navigationRows });
    let source;
    if (sameId(input.itemId, EMPTY_ID)) {
      source = navigation.items.find(item => item.Type === (user ? 'UserRootFolder' : 'AggregateFolder'));
    } else {
      source = navigation.byId.get(idKey(input.itemId));
      if (source && user) {
        const policy = readerPolicy(user);
        const maxRating = user.MaxParentalRatingScore ?? policy.MaxParentalRatingScore
          ?? policy.MaxParentalRating;
        const requiresRelatedArtist = source.Type === 'MusicArtist' && Boolean(policy.EnableAllFolders !== true
          || maxRating != null || policy.BlockUnratedItems?.length || policy.BlockedTags?.length
          || policy.AllowedTags?.length);
        if (!await this.#postgresStandaloneVisible(db, source, user, navigation,
          { skipRelatedNameCheck: requiresRelatedArtist })) source = null;
        else if (requiresRelatedArtist && !await hasPostgresVisibleArtistRelation(db, source.Id, {
          userId: user.Id,
          visibility: await this.#postgresVisibility(navigation, user),
          signal,
        })) source = null;
      }
    }
    if (!source && embyClient && input.itemId) {
      const directory = (await this.#embyAlbumFolders(db, user, [input.itemId], signal)).get(idKey(input.itemId));
      if (directory) {
        beforeProjection?.();
        const access = { userId: user?.Id, visibility: await this.#postgresVisibility(navigation, user), signal };
        const plan = similarSpokenAlbums(db, directory, input.limit ?? 50, input.excludeArtistIds ?? [], access);
        const Items: ItemDto[] = [];
        const options = dtoOptions(input);
        if (user && readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
        await visitPostgresItemPlanPages(db, plan, { signal }, async page => {
          const baseRows = await loadPostgresPageGraph(db, page.rows, navigationRows, { signal });
          const state = await this.load(db, user, { baseRows, signal });
          await withCleanup(async () => {
            const ordered = page.rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
            await this.#prefetchPostgresDtos(ordered, state, user, options);
            const spoken: SpokenProjection[] = [];
            for (const item of ordered) {
              signal?.throwIfAborted();
              const dto = await projectItem(item, state, user, options, this.options);
              spoken.push(spokenProjection(item, dto, state));
              Items.push(dto);
            }
            await attachEmbySpoken(db, access, spoken, state.getDtoArtists);
          }, [() => state.dispose({ session: db })], 'Related book page cleanup failed.');
        });
        return { Items, TotalRecordCount: Items.length, StartIndex: 0 };
      }
    }
    if (!source) throw Object.assign(libraryError(404, 'Item not found'), { showsNotFound: true });

    // LibraryController returns these types before constructing DtoOptions,
    // reading library options, invoking a provider, or projecting DTOs.
    if (source.Type === 'Episode' || NAME_TYPES.has(source.Type) && source.Type !== 'MusicArtist') {
      return { Items: [], TotalRecordCount: 0, StartIndex: 0 };
    }

    beforeProjection?.();
    const requestedLimit = input.limit ?? 50;
    const projectionInput = { ...input,
      fields: [...new Set([...(input.fields ?? []), 'ProviderIds'])] };
    if (requestedLimit <= 0) return { Items: [], TotalRecordCount: 0, StartIndex: 0 };
    const manager = this.similarItems ??= new SimilarItemsManager({ fileSystem: this.options.fileSystem, logger: this.options.logger });
    if (!manager.discoverProviders(source.Type).length) {
      return { Items: [], TotalRecordCount: 0, StartIndex: 0 };
    }

    const optionsFor = (id: string | undefined) => this.options.libraryOptions instanceof Map
      ? this.options.libraryOptions.get(idKey(id)) ?? (id === undefined ? undefined : this.options.libraryOptions.get(id))
      : this.options.libraryOptions?.[String(id)] ?? this.options.libraryOptions?.[idKey(id)];
    const itemStates = new WeakMap<SimilarItemIdentity, LibraryQueryState>([[source, navigation]]);
    const foldersFor = (item: SimilarItemIdentity) => {
      const reference = isNativeItemEntity(item) ? item : { ...item, Id: String(item.Id) };
      return item.Type === 'CollectionFolder' ? Promise.resolve([reference])
        : this.getCollectionFolders(reference, itemStates.get(item) ?? navigation);
    };
    const libraryOptionsFor = async (item: SimilarItemIdentity) => optionsFor((await foldersFor(item))
      .find(folder => folder.Type === 'CollectionFolder')?.Id) ?? {};
    const libraryOptions = await libraryOptionsFor(source);
    const typeOptions = (libraryOptions.TypeOptions ?? []).find(options => {
      if (!options) throw new TypeError("Cannot read properties of null (reading 'Type')");
      return String(options.Type ?? '').toLowerCase() === source.Type.toLowerCase();
    });

    const sourceNameAccessTypes = NAME_TYPES.has(source.Type) ? [source.Type] : [];
    const restrictedNameAccess = Boolean(user && (readerPolicy(user).EnableAllFolders !== true
      || readerPolicy(user).BlockedMediaFolders?.length
      || (user.MaxParentalRatingScore ?? readerPolicy(user).MaxParentalRatingScore
        ?? readerPolicy(user).MaxParentalRating) != null
      || readerPolicy(user).BlockUnratedItems?.length || readerPolicy(user).BlockedTags?.length
      || readerPolicy(user).AllowedTags?.length));
    const accessVisibility = async () => {
      if (!user) return undefined;
      // SimilarItemsAccessFilter resolves views lazily for each provider/access
      // boundary. Besides defining reachability, this preserves creation and
      // refresh side effects of the native user-view lifecycle.
      const views = await this.userViews.views(navigation, user, { includeHidden: true });
      const reachableKeys = await nextUpTopParentIds(views, navigation,
        folder => resolvedPhysicalFolderIds(folder, navigation), user, this);
      // nextUpTopParentIds exposes normalized comparison keys; SQL compares
      // the persisted GUID spelling and therefore needs the stored ids. Keep
      // collection-configured physical ids even when their Folder row is
      // temporarily absent from this navigation snapshot.
      const baseVisibility = await this.#postgresVisibility(navigation, user);
      const spellings = new Map([...navigation.items.map(item => item.Id),
        ...(baseVisibility?.topParentIds ?? [])].map(id => [idKey(id), id]));
      const reachable = [...reachableKeys].map(key => spellings.get(key) ?? guid(key));
      const visibility: ItemVisibility = { ...baseVisibility, topParentIds: reachable };
      if (sourceNameAccessTypes.length && !restrictedNameAccess) {
        delete visibility.topParentIds;
        delete visibility.libraryTopParentIds;
      }
      return visibility;
    };
    const hydrateRows = async (rows: readonly NativeItemRow[]) => {
      if (!rows.length) return [];
      const graphRows = await loadPostgresPageGraph(db, rows, navigationRows);
      const state = await this.load(db, user, { includeUserData: false, baseRows: graphRows });
      const items = rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
      for (const item of items) itemStates.set(item, state);
      return items;
    };

    const presentationKey = async (item: SimilarItemIdentity) => {
      if (item.PresentationUniqueKey != null) return item.PresentationUniqueKey;
      const libraryOptions = await libraryOptionsFor(item), collectionFolders = await foldersFor(item);
      if (isNativeItemEntity(item)) return createPresentationUniqueKey(item, { libraryOptions, collectionFolders });
      const providers = item.ProviderIds;
      const ProviderIds: Map<string, unknown> | Record<string, unknown> | undefined = providers instanceof Map
        ? providers : providers !== null && typeof providers === 'object' ? Object.fromEntries(Object.entries(providers)) : undefined;
      return createPresentationUniqueKey({ ...item, Id: String(item.Id), ProviderIds }, { libraryOptions, collectionFolders });
    };
    const enableExternalContent = this.options.configuration?.EnableExternalContentInSuggestions ?? true;
    const resolveRemote = async (references: readonly SimilarReference[], {
      limit, after, referencePositions, providerOrderIndex,
    }: SimilarPageOptions) => {
      const page = await resolvePostgresRemoteSimilarRows(db, {
        itemType: source.Type,
        references,
        referencePositions,
        providerOrderIndex,
        limit,
        after,
        userId: user?.Id,
        visibility: await accessVisibility(),
        nameAccessTypes: sourceNameAccessTypes,
        signal,
      });
      return { items: await hydrateRows(page.rows), nextCursor: page.nextCursor };
    };
    const filterAccess = async (allowed: readonly SimilarItemIdentity[]) => {
      if (!user || !allowed.length) return allowed;
      const rows = await filterPostgresSimilarAccessRows(db, allowed.map(item => item.Id), {
        userId: user.Id,
        visibility: await accessVisibility(),
        nameAccessTypes: sourceNameAccessTypes,
        signal,
      });
      const selected = new Set(rows.map(row => idKey(row.Id)));
      return allowed.filter(item => selected.has(idKey(item.Id)));
    };
    const allowed = await manager.getSimilarItems({
      item: source,
      itemType: source.Type,
      typeOptions,
      catalog: query => ({
        enableExternalContent,
        async read(selection, providerSignal) {
          providerSignal.throwIfAborted();
          const access = { userId: user?.Id, visibility: await accessVisibility(), signal: providerSignal };
          const rows = 'itemTypes' in selection ? await queryPostgresLocalSimilarRows(db, {
            ...localSimilarSelection(selection, source, query), ...access,
            nameAccessTypes: sourceNameAccessTypes, groupByPresentationKey: Boolean(user),
          }) : await queryPostgresMovieSimilarRows(db, {
            ...access, ranking: selection, sourceId: source.Id, excludeItemIds: query.excludeItemIds,
            enableExternalContent, limit: query.limit,
          });
          providerSignal.throwIfAborted();
          return hydrateRows(rows);
        },
      }),
      excludeArtistIds: input.excludeArtistIds ?? [],
      user,
      fields: projectionInput.fields,
      limit: input.limit,
      signal,
      idKey,
      presentationKey,
      presentationKeyKey: key => {
        if (typeof key !== 'string') throw new TypeError('value is not iterable');
        return ordinalIgnoreCaseKey(key);
      },
      resolveRemote,
      filterAccess,
    });

    if (!allowed.length) return { Items: [], TotalRecordCount: 0, StartIndex: 0 };
    const selectedIds = allowed.map(item => String(item.Id));
    const selectedRows = await loadPostgresRowsByIds(db, selectedIds);
    const graphRows = await loadPostgresPageGraph(db, selectedRows, navigationRows);
    const state = await this.load(db, user, { baseRows: graphRows });
    state.folderStats = await this.#folderStats(db, selectedIds, user, state);
    const options = dtoOptions(projectionInput);
    if (user && readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
    const projectionItems = allowed.map(selected => state.byId.get(idKey(selected.Id))).filter(hasItem);
    await this.#prefetchPostgresDtos(projectionItems, state, user, options);
    const items = [];
    for (const item of projectionItems) items.push(await projectItem(item, state, user, options, this.options));
    return { Items: items, TotalRecordCount: items.length, StartIndex: 0 };
  }

  async getItemList(input: RequestQuery & { PlayedFolderScope?: ItemQueryOptions['playedFolderScope'] } = {},
    options: UserQueryOptions & { checkParentAccess?: boolean; embyClient?: boolean } = {}): Promise<readonly NativeItemEntity[]> {
    const items: NativeItemEntity[] = [];
    await this.visitItemList(input, options, async page => { items.push(...page); });
    return items;
  }

  /** Visit hydrated children in native order while their linked records are live. */
  async visitItemList(input: RequestQuery & { PlayedFolderScope?: ItemQueryOptions['playedFolderScope'] },
    { user = null, embyClient = false, checkParentAccess = true, signal }: UserRequestOptions & { embyClient?: boolean; checkParentAccess?: boolean },
    visitNativePage: (items: readonly NativeItemEntity[]) => Promise<void>) {
    // Keep PlayedFolderScope out of the public binder, applying its predicate in SQL.
    const { PlayedFolderScope: playedFolderScope = null, ...publicInput } = input;
    const result = await this.#queryItems(publicInput, { user, fromUserViewChildren: true, playedFolderScope,
      checkParentAccess, embyClient, visitNativePage, signal }, false);
    // Virtual menus and the plain user root can return native children directly.
    const items = failureProperty(result, 'Items');
    if (!Array.isArray(items) || !items.every(isNativeItemEntity)) throw new TypeError('An internal item list requires native entities.');
    for (let start = 0; start < items.length; start += 128) {
      signal?.throwIfAborted();
      await visitNativePage(items.slice(start, start + 128));
    }
  }

  /** Consume an internal item query relationally after its normal dispatch and
   * permission checks, without materializing the complete result in Node. */
  async withItemQueryPlan<Result>(input: RequestQuery, { user = null }: UserQueryOptions = {}, operation: PageProjection<Result>): Promise<Result> {
    if (typeof operation !== 'function') throw new TypeError('An item query plan requires a consumer.');
    const projection: { completed?: { value: Result } } = {};
    await this.#queryItems(input, { user, fromUserViewChildren: true }, async (db, plan) => {
      const value = await operation(db, plan);
      projection.completed = { value };
      return value;
    });
    if (!projection.completed) throw new TypeError('This item query does not expose a relational plan.');
    return projection.completed.value;
  }

  async #queryItems<Result>(input: RequestQuery, {
    user = null, isApiKey = false, fromUserViewChildren = false, playedFolderScope = null, checkParentAccess = true,
    embyClient = false, aggregateFacets = false, homeSection, sessionQueue, signal, catalogIds, visitNativePage,
  }: ItemQueryRequestOptions, project: boolean | PageProjection<Result>) {
    const query = resolveOfficialRatingRanges(parseQuery(input, { allowNegativePaging: true, embyClient }), this.options.configuration);
    signal?.throwIfAborted();
    const externalScores = !fromUserViewChildren && clrTrim(query.searchterm ?? '')
      ? await this.#externalSearch({ ...query, limit: itemSearchLimit(query) }, user, signal) : undefined;
    return this.#runWithStates(db => this.#queryItemsPostgres(db, query,
      { user, isApiKey, fromUserViewChildren, playedFolderScope, checkParentAccess, embyClient, aggregateFacets, homeSection,
        project, signal, externalScores, sessionQueue, catalogIds, visitNativePage }),
    { signal, channelViews: Boolean(user), channelItems: project === true && requestsItemField(query, 'CanDelete') });
  }
  async #queryItemsPostgres<Result>(db: PostgresDatabase,
    query: ReturnType<typeof resolveOfficialRatingRanges> & Pick<PostgresItemQuery, 'artistcleannames'>, {
    user, isApiKey, fromUserViewChildren, playedFolderScope, checkParentAccess, embyClient, aggregateFacets, homeSection, project, signal, externalScores, sessionQueue, catalogIds, visitNativePage,
  }: ItemQueryExecutionOptions<Result>) {
    const projectToMedia = embyClient && query.projecttomedia === true;
    delete query.projecttomedia;
    const episodeWindow: EpisodeWindow = { special: query.isspecialepisode, standalone: query.isstandalonespecial,
      startItemId: query.startitemid };
    delete query.isspecialepisode;
    delete query.isstandalonespecial;
    delete query.startitemid;
    let ownedSearchCollation: Awaited<ReturnType<typeof resolvePostgresSearchCollation>> | undefined;
    let folderLinks: Awaited<ReturnType<typeof createPostgresFolderLinksQuery>> | undefined;
    let folderCollections: Awaited<ReturnType<typeof createPostgresFolderCollectionCollapse>> | undefined;
    let primaryError: unknown, primaryFailed = false;
    try {
    const spokenIds = embyClient ? await this.#embyAlbumFolders(db, user,
      [query.parentid, ...query.ids ?? [], ...query.albumids ?? [], ...query.excludeitemids ?? []], signal) : new Map<string, string>();
    const physical = (id: string) => spokenIds.get(idKey(id)) ?? id;
    const originalIds = query.ids, originalExcluded = query.excludeitemids;
    const requestedAlbum = originalIds?.some(id => spokenIds.has(idKey(id)));
    if (spokenIds.size) {
      if (query.parentid) query.parentid = physical(query.parentid);
      if (query.ids && projectToMedia) query.ids = query.ids.map(physical);
      if (query.excludeitemids) query.excludeitemids = query.excludeitemids.filter(id => !spokenIds.has(idKey(id)));
    }
    if (embyClient && query.albumids?.length) {
      // AlbumIds accepts a real album or a virtual book album but never
      // treats an arbitrary physical folder as an album.
      const actual = await loadPostgresRowsByIds(db, query.albumids.filter(id => !spokenIds.has(idKey(id))), { signal });
      const keys = new Set(actual.filter(row => row.Type?.endsWith('.MusicAlbum')).map(row => idKey(row.Id)));
      query.albumids = query.albumids.filter(id => spokenIds.has(idKey(id)) || keys.has(idKey(id))).map(physical);
      if (!query.albumids.length) return { Items: [], TotalRecordCount: 0, StartIndex: query.startindex ?? 0 };
    }
    let navigationRows = await loadPostgresNavigationRows(db, query.parentid, { signal });
    const requestedParentRow = nonemptyId(query.parentid)
      ? navigationRows.find(row => sameId(row.Id, query.parentid)) : null;
    if (requestedParentRow) {
      // Parent authorization for linked containers depends on their bounded
      // linked/ancestor graph, not merely the navigation entity itself.
      navigationRows = await loadPostgresPageGraph(db, [requestedParentRow], navigationRows, { signal });
    }
    const navigation = await this.load(db, user, { includeUserData: false, baseRows: navigationRows, signal });
    const suppliedParent = query.parentid ? navigation.byId.get(idKey(query.parentid)) : undefined;
    // A saved link can outlive the target or its sharing policy. Check the
    // same snapshot used for member paging before dispatch can select a root.
    if (homeSection?.linkedType && (!user || suppliedParent?.Type !== homeSection.linkedType
      || !await this.#postgresStandaloneVisible(db, suppliedParent, user, navigation, { checkStandaloneParents: false }))) {
      return { Items: [], TotalRecordCount: 0, StartIndex: query.startindex ?? 0 };
    }
    const episodeSelector = episodeWindow.special !== undefined || episodeWindow.standalone !== undefined;
    if (embyClient && suppliedParent && !query.ids?.length && (episodeSelector || query.isfolder === false ||
      query.includeitemtypes?.length === 1 && query.includeitemtypes[0] === 'Episode')) {
      const series = suppliedParent.Type === 'Season' ? resolveSeries(suppliedParent, navigation.byId)
        : suppliedParent.Type === 'Series' ? suppliedParent : null;
      if (series) episodeWindow.series = { id: series.Id, key: series.PresentationUniqueKey ||
        createPresentationUniqueKey(series, { libraryOptions: this.options.libraryOptions }),
        seasonId: suppliedParent.Type === 'Season' ? suppliedParent.Id : undefined };
    }
    const playlist = embyClient && suppliedParent?.Type === 'Playlist' && requestedParentRow
      ? { Id: suppliedParent.Id, DateLastSaved: dateText(requestedParentRow.DateLastSaved) ?? MIN_DATE } : undefined;
    const expandQueue = !playlist && projectToMedia && projectsContainers(query);
    // IsFolder=false describes the queue's leaves. Applying it to the
    // requested albums or seasons would remove them before expansion.
    if (expandQueue && query.isfolder === false) delete query.isfolder;
    const listOrder = embyClient && query.sortby?.some(sort => sort.toLowerCase() === 'listitemorder');
    const descending = query.sortorder?.[0]?.toLowerCase() === 'descending';
    if (listOrder) {
      if (query.sortby?.length !== 1 || !nonemptyId(query.parentid) || requestedParentRow && !playlist) {
        throw libraryError(400, 'ListItemOrder requires a playlist.');
      }
      delete query.sortby;
      delete query.sortorder;
    }
    if (query.ids?.length || suppliedParent?.Type !== 'UserView' || collectionType(suppliedParent) !== 'tvnextup') {
      for (const key of ['startindex', 'limit'] as const) if ((query[key] ?? 0) < 0) throw libraryError(400, `${key} must not be negative.`);
    }
    // Emby Web refreshes the playlist's members while leaving its deleted
    // detail page. Never let a vanished list turn into an unrestricted root
    // query or an explicit-id lookup. Existing lists still require access.
    if (listOrder && !requestedParentRow) return { Items: [], TotalRecordCount: 0, StartIndex: query.startindex ?? 0 };

    let explicitParent = requestedParent(query, navigation);
    // Sharing is committed with the playlist row. An older navigation
    // instance can outlive both a grant and its revocation. Keep the same
    // authorized snapshot for the parent, its entries and their handles.
    if (explicitParent && explicitParent.Type !== 'Playlist' && this.itemCreation) {
      const current = this.itemCreation.getCachedItemById(explicitParent.Id)
        ?? (nonemptyId(query.parentid) ? await this.itemCreation.getItemById(explicitParent.Id, { signal }) : null);
      if (current) explicitParent = this.adoptLiveItem(navigation, current);
    }
    // The controller may rewrite an IncludeItemTypes=BoxSet/Playlist request
    // to the user root before it performs the access check. Resolve that
    // synchronous dispatch first, then perform its potentially relational
    // PostgreSQL standalone check against the actual access item.
    const prepared = prepareItemsController(query, explicitParent, navigation, user, undefined,
      { controller: !fromUserViewChildren });
    const accessItem = prepared.item;
    if (checkParentAccess && accessItem && !(homeSection?.linkedType && accessItem === suppliedParent)
      && accessItem.Type !== 'UserRootFolder' && user && !isApiKey
      && !await this.#postgresStandaloneVisible(db, accessItem, user, navigation, { checkStandaloneParents: false })) {
      throw libraryError(401, `${user.Username} is not permitted to access Library ${accessItem.Name}.`);
    }
    if (checkParentAccess && prepared.linkedChildAncestorIds.length && explicitParent
      && explicitParent !== accessItem && explicitParent.Type !== 'UserRootFolder' && user && !isApiKey
      && !await this.#postgresStandaloneVisible(db, explicitParent, user, navigation, { checkStandaloneParents: false })) {
      throw libraryError(401, `${user.Username} is not permitted to access Library ${explicitParent.Name}.`);
    }

    if (query.artists !== undefined) {
      const resolved = [];
      const selectorIds = await queryPostgresArtistSelectorIds(db, query.artists, { signal });
      const selectedRows = await loadPostgresRowsByIds(db, selectorIds.filter(nonemptyId), { signal });
      const selectedById = new Map(selectedRows.map(row => [idKey(row.Id), row]));
      let selectorsChanged = false;
      for (let index = 0; index < query.artists.length; index++) {
        signal?.throwIfAborted();
        const name = query.artists[index];
        try {
          if (selectorsChanged) {
            // A preceding creation is visible to every later native lookup,
            // including an unfiltered blank selector. Keep the normal read-only
            // path batched and refresh only the still-pending bounded selectors.
            const pendingIds = await queryPostgresArtistSelectorIds(db, query.artists.slice(index), { signal });
            selectorIds.splice(index, pendingIds.length, ...pendingIds);
            const pendingRows = await loadPostgresRowsByIds(db, pendingIds.filter(nonemptyId), { signal });
            for (const row of pendingRows) selectedById.set(idKey(row.Id), row);
            selectorsChanged = false;
          }
          const selector = await this.#getArtistPostgres(db, name, {
            selectorResolved: true, signal,
            selectorRow: selectorIds[index] ? selectedById.get(idKey(selectorIds[index])) : null,
            onCreated: () => { selectorsChanged = true; },
          });
          resolved.push(selector.Id);
        } catch {
          // A failed selector leaves the effects of earlier selectors in place.
          signal?.throwIfAborted();
        }
      }
      if (resolved.length) query.artistids = resolved;
      else delete query.artistids;
      delete query.artists;
    }
    if (query.albums !== undefined) {
      const resolved = await queryPostgresAlbumSelectorIds(db, query.albums, signal);
      if (resolved.length) query.albumids = resolved;
      else delete query.albumids;
      delete query.albums;
    }
    if (query.studios !== undefined) {
      const selectors = [];
      for (const name of query.studios) {
        signal?.throwIfAborted();
        try {
          selectors.push(await this.getStudio(name, signal));
        } catch {
          // Match the controller's per-name failure boundary.
          signal?.throwIfAborted();
        }
      }
      query.studioids = selectors.map(selector => selector.Id);
      delete query.studios;
    }
    if (!query.sortby?.length && (query.artistids?.length || query.artistcleannames?.length)
      && query.includeitemtypes?.length === 1
      && query.includeitemtypes[0].toLowerCase() === 'musicalbum') {
      query.sortby = ['ProductionYear', 'SortName'];
      query.sortorder = ['Descending', 'Ascending'];
    }

    const searchParentId = query.parentid;
    let rootFolders: readonly RootNavigationItem[] = [];
    const physicalIds = (folders: readonly (PhysicalFolderProjection & { Type: string })[]) => this.#postgresPhysicalIds(folders, navigation);
    let baseVisibility = await this.#postgresVisibility(navigation, user);
    const groupTypes = query.includeitemtypes?.map(type => type.toLowerCase()) ?? [];
    const excludedTypes = new Set(query.excludeitemtypes?.map(type => type.toLowerCase()) ?? []);
    const explicitNameTypes = [...NAME_TYPES].filter(nameType => groupTypes.includes(nameType.toLowerCase()));
    const providerNameTypes = [...NAME_TYPES].filter(nameType => (!groupTypes.length || groupTypes.includes(nameType.toLowerCase()))
      && !excludedTypes.has(nameType.toLowerCase()));
    let searchScores: ReadonlyMap<string, number> | undefined;
    let searchCollation: Awaited<ReturnType<typeof resolvePostgresSearchCollation>> | undefined;
    // Apply the same exclusions before the provider's limit and on the
    // repository fallback when no provider returned matches.
    const excludedSearchRoots = homeSection ? this.#excludedSearchRoots(navigation, user, homeSection)
      : clrTrim(query.searchterm ?? '') ? this.#excludedSearchRoots(navigation, user) : undefined;
    // Both SqlSearchProvider and the repository use exclusions only when
    // there is no include list. Use the same rule to scope the TV view.
    const searchTv: ItemQueryOptions['liveTvSelection'] = !fromUserViewChildren && clrTrim(query.searchterm ?? '')
      && ['livetvprogram', 'livetvchannel'].some(type => groupTypes.length ? groupTypes.includes(type) : !excludedTypes.has(type))
      ? { schema: db.controlSchema, key: 'TvItem', searchView: user ? null : undefined } : undefined;
    const searchVisibility = (source: LibraryItemVisibility | undefined) => source?.topParentIds && searchTv?.searchView
      ? { ...source, topParentIds: [...source.topParentIds, searchTv.searchView] } : source;
    if (!fromUserViewChildren && clrTrim(query.searchterm ?? '')) {
      try {
        // SearchQueryAccessFilter configures the user's named views before
        // asking providers for matches.  Besides supplying the access scope,
        // that call owns the observable lazy-creation lifecycle even when the
        // provider returns no rows.  The PostgreSQL provider applies the same
        // access predicate in SQL, but must still run the view builder here.
        if (user) {
          const views = await this.userViews.views(navigation, user, { includeHidden: true });
          if (searchTv) searchTv.searchView = views.find(view => view.Type === 'UserView' && collectionType(view) === 'livetv')?.Id ?? null;
        }
        const results = await queryPostgresSearch(db, query, {
          signal,
          externalScores,
          playlistSharing: externalScores ? this.#playlistSharingOption(user) : null,
          userId: user?.Id,
          parentId: searchParentId,
          visibility: searchVisibility(baseVisibility),
          liveTvSelection: searchTv,
          excludedSearchRoots,
          nameAccessTypes: nonemptyId(searchParentId) ? explicitNameTypes
            : providerNameTypes.length ? providerNameTypes : explicitNameTypes,
        });
        if (results.size) {
          const resolvedSearchCollation = await resolvePostgresSearchCollation(db,
            this.options.configuration.UICulture || 'en-US', { signal });
          ownedSearchCollation = resolvedSearchCollation;
          searchScores = results;
          searchCollation = resolvedSearchCollation;
          query.ids = [...new Map([...(query.ids ?? []), ...results.keys()]
            .map(id => [idKey(id), guid(id)])).values()];
          delete query.searchterm;
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        // SearchManager observes a failed provider and continues through the
        // ordinary item path when no provider produced a result.
        try { this.onError(error); } catch { /* Error observers do not alter the search result. */ }
      }
    }
    signal?.throwIfAborted();
    const dispatch = itemsDispatch(query, explicitParent, navigation, user, undefined, { prepared });
    const { parent, isUserRoot, recursive, repository: repositoryQuery } = dispatch;
    if (!query.ids?.length && (isUserRoot || ['UserView', 'BoxSet'].includes(parent?.Type ?? '')
      || dispatch.foldersView || dispatch.defaultViewChildren || dispatch.menuType)) {
      rootFolders = await this.navigationChildren(navigation, user);
    }
    baseVisibility = searchVisibility(await this.#postgresVisibility(navigation, user));
    if (user && repositoryQuery && isUserRoot && !query.ids?.length && !searchScores) {
      // AddUserToQuery obtains named views for an otherwise unscoped user-root
      // repository request. The lazy view creation is observable even when a
      // filter returns no media.
      await this.userViews.views(navigation, user, { includeHidden: true });
    }
    const searchProviderOrdering = Boolean(searchScores);
    if (!repositoryQuery && !user) {
      const requiringUser = query.sortby?.map(sort => ({
        dateplayed: 'DatePlayed', playcount: 'PlayCount', isunplayed: 'IsUnplayed', isfavoriteorliked: 'IsFavoriteOrLiked',
      })[sort.toLowerCase()]).find(Boolean);
      if (requiringUser) throw libraryError(400, `Sort key '${requiringUser}' requires a user, but none was provided.`);
    }

    // Synthetic user-view menus are persisted entities rather than catalogue
    // rows.  Their construction is being kept explicit so a future view type
    // cannot silently fall back to an unbounded JavaScript scan.
    if (typeof project === 'function' && (dispatch.nextUpView || dispatch.foldersView || dispatch.menuType)) {
      throw new TypeError('This item query does not expose a relational plan.');
    }
    if (dispatch.nextUpView) {
      return this.#queryNextUpViewPostgres(db, query, user, parent, navigationRows, navigation, project, signal);
    }
    if (dispatch.foldersView) {
      return this.#queryUserViewItemsPostgres(db, query, user,
        rootFolders.map(item => item.Id), navigationRows, navigation, project);
    }
    if (dispatch.defaultViewChildren) {
      const aggregate = navigation.items.find(item => item.Type === 'AggregateFolder');
      const folders = user ? groupedMediaFolders(rootFolders, user)
        : navigation.items.filter(item => sameId(item.ParentId, aggregate?.Id) && eligibleForGrouping(item));
      const childScope = { sourceChildren: folders.map(folder => ({ key: folder.Id,
        parentIds: folder.Type === 'CollectionFolder' ? resolvedPhysicalFolderIds(folder, navigation) : [folder.Id] })) };
      const { topParentIds: _topParents, libraryTopParentIds: _libraryParents, ...visibility } = baseVisibility ?? {};
      return this.#queryUserViewItemsPostgres(db, query, user, [], navigationRows, navigation, project, { childScope,
        visibility: user ? { ...visibility, itemMode: 'standalone' } : undefined });
    }
    if (dispatch.menuType === 'movies' || dispatch.menuType === 'tvshows') {
      if (!parent) throw new TypeError('A user view menu requires an admitted parent.');
      return this.#queryUserViewMenuPostgres(db, query, user, dispatch.menuType,
        parent, navigationRows, navigation, project);
    }
    if (dispatch.menuType === 'moviegenres' || dispatch.menuType === 'tvgenres') {
      if (!parent) throw new TypeError('A genre menu requires an admitted parent.');
      return this.#queryUserViewGenreMenuPostgres(db, query, user, dispatch.menuType,
        parent, navigationRows, navigation, project);
    }
    if (dispatch.menuType || dispatch.memoryView && parent?.Type === 'UserView') {
      throw libraryError(501, `PostgreSQL query plan for user view '${dispatch.menuType ?? collectionType(parent)}' is not implemented.`);
    }

    if (!fromUserViewChildren && prepared.item?.Type === 'UserRootFolder' && !repositoryQuery) {
      // ItemsController returns GetChildren directly for the plain user root;
      // its cached folder order and complete result bypass sorting and paging.
      const result = { Items: rootFolders, TotalRecordCount: rootFolders.length, StartIndex: query.startindex ?? 0 };
      if (!project) return result;
      const frame = await this.#prepareRootNavigation(db, user, navigation);
      if (typeof project === 'function') return project(db, frame.orderedPlan());
      const options = { ...dtoOptions(query), includeChapterIndex: embyClient };
      if (user && readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
      const Items: ItemDto[] = [];
      for (let after = 0n;;) {
        const next = await frame.withPage({ after }, async page => {
          signal?.throwIfAborted();
          if (!page.entries.length) return null;
          const state = await this.load(db, user, {
            baseRows: await loadPostgresItemGraph(db, page.entries.map(entry => entry.item.Id), { signal }), signal,
          });
          try {
            const items = page.entries.map(entry => this.adoptLiveItem(state, entry.item));
            state.folderStats = await this.#folderStats(db,
              items.filter(item => item.IsFolder).map(item => item.Id), user, state, { signal });
            await this.#prefetchPostgresDtos(items, state, user, options);
            for (const item of items) {
              signal?.throwIfAborted();
              Items.push(await projectItem(item, state, user, options, this.options));
            }
            return page.after;
          } finally { await state.dispose({ session: db }); }
        });
        if (next === null) break;
        after = next;
      }
      return { ...result, Items };
    }

    if (repositoryQuery && (query.searchterm == null || query.searchterm === '')) {
      // ApplySeriesDatePlayedOrder replaces the complete requested chain with
      // its own direction and a SortName ascending tie-break. Do this before
      // building the relational page so COUNT, adjacency and paging all share
      // the same native order.
      const index = query.sortby?.findIndex(sort => sort.toLowerCase() === 'seriesdateplayed') ?? -1;
      if (index >= 0) query = { ...query, sortby: ['SeriesDatePlayed', 'SortName'],
        sortorder: [query.sortorder?.[index] ?? query.sortorder?.[0] ?? 'Ascending', 'Ascending'] };
    }
    if (repositoryQuery && !user
      && query.sortby?.some(sort => ['playcount', 'isplayed', 'isunplayed', 'isfavoriteorliked']
        .includes(sort.toLowerCase()))) {
      // ApplySeriesDatePlayedOrder replaces the original chain before the
      // repository captures query.User.Id for any surviving user-data sort.
      throw libraryError(500, 'Error processing request.');
    }

    const folderChildrenSource = !repositoryQuery && !recursive && parent !== undefined
      && (parent.Type === 'Folder' || parent.Type === 'CollectionFolder');
    const playlistMembers = !playlist && !repositoryQuery && parent?.Type === 'Playlist' && user
      ? buildPostgresPlaylistMembers(db, parent.Id,
        buildPostgresPlaylistVisibility(navigationRows, user, this.options.libraryOptions)) : null;
    const linkedParentTypes = parent?.Type === 'BoxSet' || parent?.Type === 'Playlist'
      ? await queryPostgresLinkTypes(db, [parent.Id], { signal })
      : new Map();
    const parentHasLinks = linkedParentTypes.has(idKey(parent?.Id));
    const legacyBoxSet = parent?.Type === 'BoxSet'
      && isLegacyBoxSet(parent, parentHasLinks, this.options.programDataPath);
    if (folderChildrenSource) folderLinks = await createPostgresFolderLinksQuery({ session: db, library: this, item: parent, user });
    let scope: ItemQueryScope = {};
    const preauthorizedRootScope = dispatch.foldersView || isUserRoot && !recursive;
    // Both Jellyfin Web's search and Emby Web's guide use Items. The live
    // TV view is a synthetic root, outside the user's physical libraries.
    // Only TV-only root queries may substitute that scope. Keep all parental,
    // tag and per-user filters and intersect any requested IDs with the root.
    const tvRoot = recursive && isUserRoot && !query.parentid && groupTypes.length > 0
      && groupTypes.every(type => type === 'livetvprogram' || type === 'livetvchannel');
    if (tvRoot) {
      if (user?.Policy?.IsAdministrator || user?.Policy?.EnableLiveTvAccess || !user && isApiKey) {
        const root = await this.userViews.global('livetv', this.options.localization?.text('HeaderLiveTV') ?? 'Live TV', db, navigation);
        scope = { topParentIds: [root.Id] };
        if (baseVisibility) {
          const { topParentIds: _libraries, libraryTopParentIds: _physical, ...allowed } = baseVisibility;
          baseVisibility = allowed;
        }
      } else scope = { ids: [] };
    } else if (playlist) scope = { linkedParentId: playlist.Id };
    else if (query.ids?.length) scope = {};
    else if (preauthorizedRootScope) {
      scope = { ids: rootFolders.map(item => item.Id) };
    } else if (parent?.Type === 'CollectionFolder') {
      const roots = resolvedPhysicalFolderIds(parent, navigation);
      scope = roots.length ? recursive ? { topParentIds: roots } : { parentIds: roots }
        : fromUserViewChildren && user ? { linkedParentId: parent.Id }
          : { ids: [] };
    } else if (parent?.Type === 'UserView') {
      const displayId = hasStringId(parent.DisplayParentId) ? parent.DisplayParentId : parent.ParentId;
      const topParents = queryTopParentIds(parent, navigation, user, rootFolders);
      scope = topParents.length ? { topParentIds: topParents }
        : { ancestorId: nonemptyId(displayId) ? displayId : parent.Id };
    } else if (isUserRoot) {
      const roots = physicalIds(rootFolders.filter(folder => folder.IsFolder));
      scope = { topParentIds: searchTv?.searchView ? [...roots, searchTv.searchView] : roots };
    } else if (parent?.Type === 'BoxSet') {
      if (repositoryQuery) {
        scope = { boxSetRepositoryId: parent.Id };
        if (user && parentHasLinks) {
          scope.topParentIds = physicalIds(rootFolders.filter(folder => folder.IsFolder));
        }
      }
      else if (legacyBoxSet) scope = { parentId: parent.Id };
      else scope = user ? { linkedParentId: parent.Id } : { ids: [] };
      // Only the modern in-memory LinkedChildren path intersects members with
      // the user's visible root folders. Legacy Folder.Children and recursive
      // repository traversal deliberately do not inherit that library scope.
      if (user && !repositoryQuery && !legacyBoxSet) {
        const visibleTopParents = physicalIds(rootFolders.filter(folder => folder.IsFolder));
        scope.linkedTopParentIds = visibleTopParents;
      }
    } else if (parent?.Type === 'Playlist') {
      scope = playlistMembers ? {} : { linkedParentId: parent.Id };
    } else if (parent) scope = recursive ? { ancestorId: parent.Id }
      : folderChildrenSource ? {} : { parentId: parent.Id };
    if (dispatch.linkedChildAncestorIds.length) {
      scope.linkedChildAncestorIds = dispatch.linkedChildAncestorIds;
    }

    let visibility = baseVisibility;
    // RootChildren has already applied library/entity visibility before its
    // exact identifiers become the SQL scope. Likewise, internal Folder and
    // CollectionFolder GetChildren paths authorize the container before links.
    // Reapplying the repository TopParentIds predicate would discard
    // the synthetic playlists root and linked rows whose stored top parent is
    // intentionally empty.
    if (visibility && preauthorizedRootScope && !query.ids?.length) visibility = undefined;
    else if (visibility && (fromUserViewChildren && parent?.Type === 'CollectionFolder'
      && scope.linkedParentId != null || folderChildrenSource)) {
      const { topParentIds: _topParentIds, ...directVisibility } = visibility;
      visibility = directVisibility;
    }
    if (visibility) {
      const boxSetStandalone = !repositoryQuery || dispatch.postFilter
        || parent?.Type === 'CollectionFolder' && collectionType(parent) === 'boxsets';
      visibility = {
      ...visibility,
      boxSetStandalone,
      boxSetTopParentExempt: repositoryQuery,
      boxSetChildRatingMode: boxSetStandalone ? 'both' : 'repository',
      };
      if (parent?.Type === 'BoxSet' && (legacyBoxSet || repositoryQuery && !parentHasLinks)
        && visibility.libraryTopParentIds) {
        // BoxSet.GetItems applies per-item parental visibility with library
        // scoping disabled. Keep the complete library universe available for
        // standalone nested-BoxSet rules without restricting it to the user's
        // enabled folders.
        visibility.topParentIds = visibility.libraryTopParentIds;
      }
    }
    const repositoryNeedsLibraryScope = isUserRoot || parent?.Type === 'UserView' || parent?.Type === 'BoxSet';
    if (visibility && !playlist && !projectToMedia && !searchProviderOrdering && repositoryQuery
      && !(embyClient && (query.ids?.length || parent?.Type === 'Folder'))
      && (query.ids?.length || !repositoryNeedsLibraryScope
        && (!visibility.boxSetStandalone || parent?.Type === 'PlaylistsFolder'))) {
      // AddUserToQuery does not derive a library scope for explicit ItemIds.
      // The repository still applies the user's rating and tag restrictions.
      const { topParentIds: _repositoryScope, ...directVisibility } = visibility;
      visibility = directVisibility;
    }
    const nameAccessTypes = expandQueue && query.ids?.length ? [...NAME_TYPES]
      : (searchProviderOrdering || !homeSection && excludedSearchRoots?.length) && providerNameTypes.length
        ? providerNameTypes : explicitNameTypes;
    // Tags belong to each visible item. A representative row can lack values
    // attached to another member of the same (including null) presentation key.
    const groupByPresentationKey = Boolean(!aggregateFacets && repositoryQuery && user && !query.isresumable
      && (!groupTypes.length || groupTypes.some(type => ['episode', 'video', 'movie', 'musicvideo', 'series', 'season'].includes(type))));
    const collapse = dispatch.directRepository
      ? { active: query.collapseboxsetitems === true && !query.ids?.length && !query.searchterm?.trim(), types: [] }
      : boxSetCollapsePlan(query, {
        parent,
        user,
        configuration: this.options.configuration,
        repository: repositoryQuery,
      });
    const boxSetMemoryOrder = !repositoryQuery && !recursive && !query.ids?.length
      && parent?.Type === 'BoxSet';
    const selectAlbums = embyClient && !excludedTypes.has('musicalbum') && (groupTypes.includes('musicalbum')
      || !groupTypes.length && requestedAlbum && !query.parentid);
    const postgresQueryOptions: ItemQueryOptions & { countByType?: false } = {
      signal,
      scope,
      ...(catalogIds && { itemIdsPlan: catalogMatchPlan(db.schemaName, catalogIds) }),
      liveTvSelection: searchTv ?? (tvRoot || groupTypes.some(type => type === 'livetvchannel' || type === 'livetvprogram')
        ? { schema: db.controlSchema, key: 'TvItem' } : undefined),
      playlistMembers,
      projectedType: expandQueue
        ? { from: 'Folder', to: 'MusicAlbum', ids: embySpokenAlbumPlan(db, { userId: user?.Id, visibility: baseVisibility }) }
        : undefined,
      excludedSearchRoots,
      randomSeed: homeSection?.randomSeed,
      userId: user?.Id,
      includeOwnedItems: tvRoot || repositoryQuery && (query.ishd !== undefined || query.is4k !== undefined || query.is3d !== undefined
        || query.haslyrics !== undefined
        || Boolean(query.videotypes?.length || query.hassubtitles !== undefined || query.audiolanguages?.length || query.subtitlelanguages?.length)
        || embyFormatKeys.some(key => query[key]?.length)),
      includeAlternateVersions: aggregateFacets === 'media' || tvRoot || repositoryQuery && query.isresumable === true,
      groupByPresentationKey,
      nameAccessTypes,
      searchScores: searchScores ? [...searchScores].map(([id, score]) => ({ id, score })) : null,
      searchCollation,
      resumableMode: repositoryQuery ? 'repository' : 'memory',
      collapseTypes: collapse.active ? collapse.types : null,
      collapseMode: repositoryQuery ? 'repository' : 'memory',
      collapseCollectionPath: !repositoryQuery && this.options.programDataPath
        ? path.join(this.options.programDataPath, 'data', 'collections') : null,
      memorySortConfiguration: this.options.configuration,
      memoryRatingContext: postgresParentalRatingContext(this.options, await this.rootFolderPlan(navigation)),
      memoryPresort: boxSetMemoryOrder && user ? boxSetDisplayOrder(parent) : null,
      memorySourceOrder: boxSetMemoryOrder ? 'stored-sort-name' : null,
      memoryFolderPlayback: boxSetMemoryOrder && Boolean(user),
      playedFolderScope,
      playlistSharing: user && !searchScores ? this.#playlistSharingOption(user) : null,
      canManageCollections: user?.Policy?.IsAdministrator === true || user?.Policy?.EnableCollectionManagement === true,
      visibility,
    };
    let pageQuery: PostgresItemQuery = query;
    // The designated Jellyfin repository does not apply the critic threshold.
    // Keep it for UserViewBuilder's in-memory filter and for Emby requests.
    if (repositoryQuery && !embyClient && query.mincriticrating !== undefined) {
      pageQuery = { ...query };
      delete pageQuery.mincriticrating;
    }
    let folderLinkPlan: Awaited<ReturnType<NonNullable<typeof folderLinks>['prepare']>> | undefined;
    if (folderLinks) {
      folderLinkPlan = await folderLinks.prepare(query, postgresQueryOptions, {
        prepareVisibility: (plan, options) => this.#prepareFolderQueryVisibility(db, user, navigation, plan, options),
      });
      Object.assign(postgresQueryOptions, { nativeItemsPlan: folderLinkPlan, visibility: undefined, scope: {},
        includeOwnedItems: true, includeAlternateVersions: true, groupByPresentationKey: false,
        memorySourceOrder: 'occurrence', memoryFolderPlayback: Boolean(user), memoryUserViewFilter: true });
      pageQuery = nativeUserViewFilterQuery(query, Boolean(user));
    } else {
      // Repository and post-filter branches also evaluate BoxSet.IsVisible.
      // Derive membership in SQL first, then acquire actual visible root
      // children only when a matching linked BoxSet consumes that source.
      Object.assign(postgresQueryOptions, await this.#prepareBoxSetQueryVisibility(db,
        user, navigation, pageQuery, postgresQueryOptions));
    }
    // A visible directory can contain a recording whose own library is
    // disabled. Check each direct child again even for live folder slots.
    if (embyClient && baseVisibility && folderLinks && parent?.Type === 'Folder') {
      postgresQueryOptions.itemIdsPlan = buildPostgresItemPageQuery(db, {}, {
        userId: user?.Id, visibility: baseVisibility, scope: { parentId: parent.Id },
      });
    }
    const leadingEmptyMemorySelector = !repositoryQuery
      ? (['studioids', 'genreids'] as const).find(key => query[key]?.length && !nonemptyId(query[key][0]))
      : undefined;
    if (leadingEmptyMemorySelector) {
      // UserViewBuilder evaluates selector Any() lazily for each candidate.
      // A leading Guid.Empty therefore throws only after the candidate scope
      // and earlier named-entity predicates have produced at least one row.
      // Probe that existence relationally so an empty folder or a failing
      // Genres/Studios precondition retains the native successful empty page.
      const selectorProbe = { ...pageQuery, startindex: 0, limit: 1 };
      delete selectorProbe[leadingEmptyMemorySelector];
      const probe = await queryPostgresItemPage(db, selectorProbe, {
        ...postgresQueryOptions,
        includeOwnedItems: true,
        includeAlternateVersions: true,
        groupByPresentationKey: false,
      });
      if (probe.total > 0) throw libraryError(400, 'Error processing request.');
    }
    if (query.videotypes?.length && query.ids?.length) {
      const nullVideoTypes = await countPostgresNullVideoTypeRows(db, query.ids);
      for (let index = 0; index < nullVideoTypes; index++) {
        try {
          this.onError(new NativeItemJsonError('null-nonnullable', '$.VideoType',
            'A nonnullable VideoType cannot read null.'));
        } catch { /* Error observers do not alter item queries. */ }
      }
    }
    if (folderLinks && folderLinkPlan && collapse.active) {
      folderCollections = await createPostgresFolderCollectionCollapse({ session: db, library: this,
        source: folderLinks, sourcePlan: folderLinkPlan, query: pageQuery,
        options: { ...postgresQueryOptions, visibility }, user,
        prepareVisibility: (plan, options) => this.#prepareFolderQueryVisibility(db, user, navigation, plan, options) });
      Object.assign(postgresQueryOptions, { nativeItemsPlan: folderCollections.plan, collapseTypes: null });
      // Full predicates have consumed the source before CollectionManager.
      // Only name predicates are repeated against introduced collections.
      const afterCollapseKeys = new Set(['sortby', 'sortorder', 'startindex', 'limit', 'adjacentto',
        'namestartswith', 'namestartswithorgreater', 'namelessthan', 'enabletotalrecordcount']);
      pageQuery = Object.fromEntries(Object.entries(pageQuery).filter(([key]) => afterCollapseKeys.has(key)));
    }
    const pagePlan = sessionQueue
      ? buildPostgresSessionQueuePage(db, pageQuery, postgresQueryOptions, sessionQueue)
      : playlist
      ? buildPostgresEmbyPlaylistPage(db, pageQuery, postgresQueryOptions, playlist,
        buildPostgresPlaylistVisibility(navigationRows, user, this.options.libraryOptions), descending)
      : expandQueue
      ? buildPostgresEmbyMediaPage(db, pageQuery, postgresQueryOptions, baseVisibility)
      : embyClient && (episodeWindow.series || episodeSelector || episodeWindow.startItemId)
      ? buildEmbyEpisodeWindow(db, pageQuery, postgresQueryOptions, baseVisibility, episodeWindow)
      : selectAlbums
      ? buildSpokenPage(db, pageQuery, postgresQueryOptions, { ids: originalIds, excluded: originalExcluded,
        folders: spokenIds, visibility: baseVisibility })
      : buildPostgresItemPageQuery(db, pageQuery, { ...postgresQueryOptions, includeOrdinal: typeof project === 'function' });
    if (typeof project === 'function') {
      const owner = folderCollections ?? folderLinks;
      return await project(db, pagePlan,
        owner ? { withSlot: (slot, operation) => owner.withSlot(slot, operation) } : undefined);
    }
    const options = project ? { ...dtoOptions(query), includeChapterIndex: embyClient } : null;
    if (options && user && readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
    const Items: (NativeItemEntity | ItemDto)[] = [];
    const { total, startIndex } = await visitPostgresItemPlanPages(db, pagePlan, postgresQueryOptions, async page => {
      signal?.throwIfAborted();
      const graphRows = await loadPostgresPageGraph(db, page.rows, navigationRows, { signal });
      const state = await this.load(db, user, { baseRows: graphRows, signal });
      await withCleanup(async () => {
        const items: NativeItemEntity[] = [];
        const entryIds = new Map<string, string[]>();
        if (playlist || sessionQueue) {
          for (const selected of page.slots ?? []) {
            const key = idKey(selected.id);
            const item = state.byId.get(key);
            if (!item) continue;
            if (!selected.slot) throw new Error('Missing playlist entry identifier.');
            const ids = entryIds.get(key) ?? [];
            const entry = sessionQueue ? sessionQueue[Number(selected.slot) - 1]?.occurrence : selected.slot;
            if (!entry) throw new Error('Missing playback queue occurrence.');
            ids.push(entry);
            entryIds.set(key, ids);
            items.push(item);
          }
        } else if (folderLinks) {
          if (!page.slots) throw new TypeError('page.slots is not iterable');
          for (const selected of page.slots) {
            if (selected.slot) await (folderCollections ?? folderLinks).withSlot(selected.slot,
              item => items.push(this.adoptLiveItem(state, item)));
            else { const item = state.byId.get(idKey(selected.id)); if (item) items.push(item); }
          }
        } else items.push(...page.rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem));
        state.folderStats = await this.#folderStats(db,
          items.filter(item => item.IsFolder).map(item => item.Id), user, state, { signal });
        if (!options) {
          if (visitNativePage) await visitNativePage(items);
          else Items.push(...items);
          return;
        }
        const projectionItems = searchScores && user
          ? await this.#filterPostgresStandalonePage(db, items, user, state, { skipRelatedNameCheck: true, signal })
          : items;
        await this.#prefetchPostgresDtos(projectionItems, state, user, options);
        const linked: ItemDto[] = [];
        const spoken: SpokenProjection[] = [];
        const variants = new Map<string, boolean[]>();
        if (selectAlbums) for (const cell of page.slots ?? []) {
          const key = idKey(cell.id), entries = variants.get(key) ?? [];
          entries.push(cell.projection === 'MusicAlbum');
          variants.set(key, entries);
        }
        for (const item of projectionItems) {
          signal?.throwIfAborted();
          const dto = await projectItem(item, state, user, options, this.options);
          if (embyClient && (dto.LockedFields || dto.Tags || dto.ForcedSortName)) linked.push(dto);
          if (embyClient && (item.Type === 'Folder' && variants.get(idKey(item.Id))?.shift()
            || item.Type === 'AudioBook' || dto.CollectionType === 'books')) {
            spoken.push(spokenProjection(item, dto, state));
          }
          if (embyClient && item.Type === 'Playlist') dto.CanEditItems = canEditPlaylist(item, user);
          if (playlist || sessionQueue) {
            const entry = entryIds.get(idKey(item.Id))?.shift();
            if (!entry) throw new Error('Missing playlist entry identifier.');
            dto.PlaylistItemId = entry;
            if (playlist) dto.ListItemEntryId = entry;
          }
          Items.push(dto);
        }
        if (linked.length) await attachEmbyMetadata(db, linked, signal);
        if (spoken.length) await attachEmbySpoken(db, { userId: user?.Id, visibility: baseVisibility, signal }, spoken, state.getDtoArtists);
      }, [() => state.dispose({ session: db })], 'Item query page cleanup failed.');
    });
    const totalRecordCount = !project || searchScores || projectToMedia || sessionQueue ? total : dispatch.pageResult ? Items.length
      : query.enabletotalrecordcount === false && dispatch.postFilter ? 0
        : repositoryQuery && query.enabletotalrecordcount === false ? Items.length : total;
    return { Items, TotalRecordCount: totalRecordCount, StartIndex: startIndex };
    } catch (error) { primaryError = error; primaryFailed = true; throw error; }
    finally {
      const failures = [];
      // The query owns its business failure. Child owners receive that reason
      // as release context but report only their actual cleanup failures.
      for (const release of [() => folderCollections?.close(primaryError, { failed: false }),
        () => folderLinks?.close(primaryError, { failed: false }), () => ownedSearchCollation?.release(primaryError)]) {
        try { await release(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw libraryScopeFailure(primaryFailed ? [primaryError, ...failures] : failures,
        'Item query cleanup failed.');
    }
  }

  async #queryNextUpViewPostgres<Result>(db: PostgresDatabase, query: ProjectedItemQuery, user: LibraryUser | null | undefined,
    parent: NativeItemEntity | undefined, navigationRows: readonly NativeItemRow[], navigation: LibraryQueryState,
    project: boolean | PageProjection<Result>, signal?: AbortSignal) {
    if (!user) throw libraryError(400, 'Error processing request.');
    const parents = parent?.Type === 'UserView'
      ? groupedMediaFolders(await this.navigationChildren(navigation, user), user)
        .filter(folder => collectionType(folder) === 'tvshows')
      : parent ? [parent] : [];
    const topParentIds = [...await nextUpTopParentIds(parents, navigation,
      (folder: PhysicalFolderProjection) => resolvedPhysicalFolderIds(folder, navigation), user, this)];
    const visibility = await this.#postgresVisibility(navigation, user);
    const page = await queryPostgresNextUpPage(db, {
      seriesDiscovery: { topParentIds, nextUpDateCutoff: MIN_DATE },
      signal,
      userId: user.Id,
      visibility,
      displaySpecialsWithinSeasons: this.options.configuration.DisplaySpecialsWithinSeasons === true,
      enableUserData: query.enableuserdata !== false,
      startIndex: query.startindex ?? 0,
      limit: query.limit,
    });
    const graphRows = await loadPostgresPageGraph(db, page.rows, navigationRows, { signal });
    const state = await this.load(db, user, { baseRows: graphRows, signal });
    const selectedItems = page.rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
    const result = { Items: selectedItems, TotalRecordCount: page.total, StartIndex: query.startindex ?? 0 };
    if (!project) return result;
    const options = dtoOptions(query);
    if (readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
    await this.#prefetchPostgresDtos(result.Items, state, user, options);
    const items = [];
    for (const item of result.Items) {
      signal?.throwIfAborted();
      items.push(await projectItem(item, state, user, options, this.options));
    }
    return { ...result, Items: items };
  }

  async #queryUserViewMenuPostgres<Result>(db: PostgresDatabase, query: ProjectedItemQuery, user: LibraryUser | null | undefined,
    menuType: 'movies' | 'tvshows', parent: NativeItemEntity, navigationRows: readonly NativeItemRow[],
    navigation: LibraryQueryState, project: boolean | PageProjection<Result>) {
    const generated = await this.userViews.menu(menuType, parent, db, navigation);
    return this.#queryUserViewItemsPostgres(db, query, user,
      generated.map(item => item.Id), navigationRows, navigation, project);
  }

  async #queryUserViewItemsPostgres<Result>(db: PostgresDatabase, query: ProjectedItemQuery, user: LibraryUser | null | undefined,
    itemIds: readonly string[], navigationRows: readonly NativeItemRow[], navigation: LibraryQueryState,
    project: boolean | PageProjection<Result>, scopeOptions: Omit<MenuPageOptions, 'onPlan'> = {}) {
    const start = query.startindex ?? 0;
    const planning = {
      userId: user?.Id,
      memorySortConfiguration: this.options.configuration,
      memoryRatingContext: postgresParentalRatingContext(this.options, await this.rootFolderPlan(navigation)),
      ...scopeOptions,
    };
    if (typeof project === 'function') return queryPostgresUserViewMenuPage(db, query, itemIds, { ...planning, onPlan: plan => project(db, plan) });
    const page = await queryPostgresUserViewMenuPage(db, query, itemIds, planning);
    const graphRows = await loadPostgresPageGraph(db, page.rows, navigationRows);
    const state = await this.load(db, user, { baseRows: graphRows });
    const items = page.rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
    if (!project) return { Items: items, TotalRecordCount: page.total, StartIndex: start };
    const options = dtoOptions(query);
    if (user && readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
    await this.#prefetchPostgresDtos(items, state, user, options);
    const dtos = [];
    for (const item of items) dtos.push(await projectItem(item, state, user, options, this.options));
    return { Items: dtos, TotalRecordCount: page.total, StartIndex: start };
  }

  async #queryUserViewGenreMenuPostgres<Result>(db: PostgresDatabase, query: ProjectedItemQuery, user: LibraryUser | null | undefined,
    menuType: 'moviegenres' | 'tvgenres', parent: NativeItemEntity, navigationRows: readonly NativeItemRow[],
    navigation: LibraryQueryState, project: boolean | PageProjection<Result>) {
    let sourceScope: ItemQueryScope;
    if (parent?.Type === 'CollectionFolder') {
      sourceScope = { topParentIds: resolvedPhysicalFolderIds(parent, navigation) };
    } else if (parent?.Type === 'UserView') {
      const type = collectionType(parent);
      if (user && ['', 'movies', 'tvshows'].includes(type)) {
        const folders = groupedMediaFolders(await this.navigationChildren(navigation, user), user)
          .filter(folder => collectionType(folder) === '' || collectionType(folder) === type);
        sourceScope = { topParentIds: this.#postgresPhysicalIds(folders, navigation) };
      } else {
        const ancestorId = hasStringId(parent.DisplayParentId) ? parent.DisplayParentId
          : nonemptyId(parent.ParentId) ? parent.ParentId : parent.Id;
        sourceScope = { ancestorId };
      }
    } else sourceScope = { ancestorId: parent?.Id };

    const baseVisibility = await this.#postgresVisibility(navigation, user);
    let sourceVisibility: ItemVisibility | undefined;
    if (baseVisibility) {
      sourceVisibility = Object.fromEntries((['blockedTags', 'allowedTags', 'maxRating', 'maxSubRating',
        'blockUnratedTypes'] as const).map(key => [key, baseVisibility[key]]));
    }
    const viewType = menuType === 'moviegenres' ? 'moviegenre' : 'tvgenre';
    const subviewId = nativeUserSubviewIdentity(parent.Id, viewType, this.options).Id;
    const seedRows = await loadPostgresRowsByIds(db, [subviewId]);
    const scopedRows = new Map([...navigationRows, ...seedRows].map(row => [idKey(row.Id), row]));
    const state = await this.load(db, user, { baseRows: [...scopedRows.values()] });
    const page = await queryPostgresUserViewGenrePage(db, query, {
      itemType: menuType === 'moviegenres' ? 'Movie' : 'Series',
      scope: sourceScope,
      groupByPresentationKey: Boolean(user),
      visibility: sourceVisibility,
      itemId: subviewId,
    });

    if (page.seedName === undefined) {
      return { Items: [], TotalRecordCount: 0, StartIndex: page.startIndex };
    }

    // SQL selects the page and shared-view seed before GetGenre performs its
    // native name lookup and creation. Those entities need no DTO graph.
    const hydrateName = async (name: string | null) => {
      let generated: NativeItemEntity | undefined;
      for await (const item of this.userViews.genreMenu(menuType, parent, [{ Genres: [name] }], db, state)) {
        generated ??= item;
      }
      return generated;
    };

    const menuItem = await hydrateName(page.seedName);
    if (!menuItem) return { Items: [], TotalRecordCount: 0, StartIndex: page.startIndex };
    if ([...(query.genreids ?? []), ...(query.studioids ?? [])].some(id => !nonemptyId(id))) {
      throw libraryError(400, 'Error processing request.');
    }
    const matches = await matchesPostgresUserViewGenre(db, query, {
      itemId: menuItem.Id,
      userId: user?.Id,
      memorySortConfiguration: this.options.configuration,
      memoryRatingContext: postgresParentalRatingContext(this.options, await this.rootFolderPlan(navigation)),
    });
    const items: NativeItemEntity[] = [];
    let seedAvailable = true;
    for (const row of page.rows) {
      let item;
      if (seedAvailable && row.name === page.seedName) {
        seedAvailable = false;
        item = menuItem;
      } else item = await hydrateName(row.name);
      if (matches && item) items.push(item);
    }
    const total = matches ? page.total : 0;
    if (!project) return { Items: items, TotalRecordCount: total, StartIndex: page.startIndex };
    const options = dtoOptions(query);
    if (user && readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
    await this.#prefetchPostgresDtos(items, state, user, options);
    const dtos = [];
    for (const item of items) dtos.push(await projectItem(item, state, user, options, this.options));
    return { Items: dtos, TotalRecordCount: total, StartIndex: page.startIndex };
  }

  async #getArtistPostgres(db: PostgresDatabase, name: string, { selectorResolved = false, selectorRow = null, onCreated, signal }: {
    selectorResolved?: boolean; selectorRow?: NativeItemRow | null; onCreated?: () => unknown; signal?: AbortSignal;
  } = {}): Promise<NativeItemEntity> {
    signal?.throwIfAborted();
    if (!selectorResolved) {
      const selectorId = await queryPostgresArtistSelectorId(db, name, signal);
      selectorRow = selectorId ? (await loadPostgresRowsByIds(db, [selectorId], { signal }))[0] : null;
    }
    if (selectorRow) {
      const selector = mapRecord(selectorRow);
      if (!selector) throw new TypeError("Cannot read properties of null (reading 'Path')");
      selector.Path = this.options.expandPath?.(selector.Path) ?? selector.Path;
      return selector;
    }
    return this.#getItemByName(name, nativeArtistIdentity, 'MusicArtist',
      'MediaBrowser.Controller.Entities.Audio.MusicArtist', { onCreated, signal });
  }

  getArtist(name: unknown) {
    if (typeof name !== 'string') return Promise.reject(new TypeError('An artist name is required.'));
    return this.store.serializeWrites(db => this.#getArtistPostgres(db, name));
  }

  getGenre(name: string | null) {
    return this.#getItemByName(name, nativeGenreIdentity, 'Genre', 'MediaBrowser.Controller.Entities.Genre');
  }

  getPerson(name: string) {
    const { Id } = nativePersonIdentity(name, this.options);
    return this.store.run(async db => {
      const person = this.itemCreation ? await this.itemCreation.getItemById(Id)
        : mapRecord((await loadPostgresRowsByIds(db, [Id]))[0]);
      if (person?.Type !== 'Person') return null;
      person.Path = this.options.expandPath?.(person.Path) ?? person.Path;
      return person;
    });
  }

  getOrCreatePerson(name: string) {
    return this.#getItemByName(name, nativePersonIdentity, 'Person', 'MediaBrowser.Controller.Entities.Person');
  }

  getStudio(name: string, signal?: AbortSignal) {
    return this.#getItemByName(name, nativeStudioIdentity, 'Studio', 'MediaBrowser.Controller.Entities.Studio', { signal });
  }

  getMusicGenre(name: string | null, signal?: AbortSignal) {
    return this.#getItemByName(name, nativeMusicGenreIdentity, 'MusicGenre', 'MediaBrowser.Controller.Entities.Audio.MusicGenre', { signal });
  }

  getYear(year: unknown) {
    const value = Number(year);
    if (!Number.isInteger(value) || value <= 0 || value > 2147483647) {
      return Promise.reject(libraryError(400, 'Years less than or equal to 0 are invalid.'));
    }
    return this.#getItemByName(String(value), nativeYearIdentity, 'Year', 'MediaBrowser.Controller.Entities.Year');
  }

  async #getItemByName<Name extends string | null>(name: Name,
    identify: (name: Name, options: CurrentLibraryOptions) => { Id: string; Path: string }, type: string, nativeType: string,
    { onCreated, signal }: { onCreated?: () => unknown; signal?: AbortSignal } = {}): Promise<NativeItemEntity> {
    signal?.throwIfAborted();
    const identity = identify(name, this.options);
    return this.store.serializeWrites(async db => {
      const existing = this.itemCreation ? await this.itemCreation.getItemById(identity.Id, { signal })
        : mapRecord((await loadPostgresRowsByIds(db, [identity.Id], { signal }))[0]);
      // Once creation starts the directory and native item belong to the library.
      signal?.throwIfAborted();
      if (existing?.Type === type) {
        existing.Path = this.options.expandPath?.(existing.Path) ?? existing.Path;
        return existing;
      }
      if (!this.itemCreation) throw libraryError(501, `${type} creation requires the native entity lifecycle.`);
      const metadataPath = this.#metadataRoot();
      const assets = new MetadataImageAssets({ fileSystem: this.options.fileSystem, metadataPath });
      const directory = await assets.createDirectory(identity.Path);
      const item = newNativeItemEntity(nativeType);
      Object.assign(item, { Id: identity.Id, Name: name, Path: identity.Path,
        DateCreated: nativeDateFromUnixNanoseconds(directory.birthtimeNs),
        DateModified: nativeDateFromUnixNanoseconds(directory.mtimeNs) });
      await this.itemCreation.createItems([item], null, { creationIntent: 'library-save' });
      onCreated?.();
      return item;
    });
  }

  async queryInstantMix(input: InstantMixRequest = {},
    { user = null, playlistOnly = false, beforeProjection, signal }: ProjectionRequestOptions & { playlistOnly?: boolean } = {}) {
    signal?.throwIfAborted();
    return this.#runWithStates(async db => {
      let source = null;
      if (input.genreName === undefined) {
        if (!nonemptyId(input.itemId)) throw libraryError(400, 'Error processing request.');
        try {
          if (this.itemCreation) {
            source = await this.itemCreation.getItemById(input.itemId, { signal });
            if (source && user && source.Type !== 'UserRootFolder') {
              const state = await this.#loadPostgresItemState(db,
                [source.Id, source.ParentId, source.OwnerId].filter(nonemptyId), user, { includeUserData: false, signal });
              if (!await this.#postgresStandaloneVisible(db, source, user, state)) source = null;
            }
            if (!source) throw libraryError(404, 'Item not found.');
          } else source = await this.getItemRecord(input.itemId, { user, signal });
        }
        catch (error) {
          if (failureProperty(error, 'status') === 404) Object.assign(Object(error), { instantMixNotFound: true });
          throw error;
        }
        if (playlistOnly && source.Type !== 'Playlist') {
          throw Object.assign(libraryError(404, 'Item not found.'), { instantMixNotFound: true });
        }
      }
      const mixed = source ? await queryPostgresInstantMix(db, this, source, user, { signal })
        : await queryPostgresInstantMixGenres(db, this, [input.genreName ?? null], user, { signal });
      signal?.throwIfAborted();
      const total = mixed.length;
      const selected = input.limit === undefined ? mixed : mixed.slice(0, Math.max(0, input.limit));
      if (!selected.length) return { Items: [], TotalRecordCount: total, StartIndex: 0 };
      beforeProjection?.();
      const state = await this.#loadPostgresItemState(db, selected.map(item => item.Id), user, { signal });
      const options = dtoOptions(input);
      const items = selected.map(item => state.byId.get(idKey(item.Id)) ?? item);
      await this.#prefetchPostgresDtos(items, state, user, options);
      const dtos = [];
      for (const item of items) {
        signal?.throwIfAborted();
        dtos.push(await projectItem(item, state, user, options, this.options));
      }
      return { Items: dtos, TotalRecordCount: total, StartIndex: 0 };
    }, { signal, channelItems: requestsItemField(input, 'CanDelete') });
  }

  async queryResumeItems(input: RequestQuery = {}, { user, activeItemIds = [], emby, signal = emby?.signal }:
    UserRequestOptions & { activeItemIds?: readonly unknown[]; emby?: EmbyResumeOptions } = {}) {
    signal?.throwIfAborted();
    if (!user) throw libraryError(400, 'userId is required');
    // Resume is inherently recursive. Neither native controller binds a
    // Recursive argument, including malformed values sent by generic clients.
    const nonRecursive = ([name]: readonly [string, unknown]) => name.toLowerCase() !== 'recursive';
    const query = parseQuery(input instanceof URLSearchParams ? new URLSearchParams([...input].filter(nonRecursive))
      : Object.fromEntries(Object.entries(input).filter(nonRecursive)), { embyClient: Boolean(emby) });
    for (const key of Object.keys(query)) {
      if (!resumeQueryKeys.has(key)) unsupported(`Resume query parameter '${key}' is not implemented.`);
    }
    query.recursive = true;
    if (emby) {
      if (!query.mediatypes?.length && !query.includeitemtypes?.length) {
        return { Items: [], TotalRecordCount: 0, StartIndex: query.startindex ?? 0 };
      }
    } else {
      query.isresumable = true;
      query.sortby = ['DatePlayed'];
      query.sortorder = ['Descending'];
    }
    return this.#runWithStates(db => this.#queryResumeItemsPostgres(db, query, user, activeItemIds, emby, signal),
      { channelItems: requestsItemField(query, 'CanDelete'), signal });
  }

  async #queryResumeItemsPostgres(db: PostgresDatabase, query: ProjectedItemQuery, user: LibraryUser,
    activeItemIds: readonly unknown[], emby?: EmbyResumeOptions, signal?: AbortSignal) {
    const hasParent = nonemptyId(query.parentid);
    const navigationRows = await loadPostgresNavigationRows(db, hasParent ? query.parentid : undefined, { signal });
    const navigation = await this.load(db, user, { includeUserData: false, baseRows: navigationRows, signal });
    const explicitParent = hasParent ? navigation.byId.get(idKey(query.parentid)) : null;
    if ((explicitParent?.Type === 'Playlist' || explicitParent?.Type === 'Channel')
      && !await this.#postgresStandaloneVisible(db, explicitParent, user, navigation)) {
      return { Items: [], TotalRecordCount: 0, StartIndex: query.startindex ?? 0 };
    }
    const rootFolders = await this.navigationChildren(navigation, user);
    let scope: ItemQueryScope = {};
    if (explicitParent?.Type === 'CollectionFolder') {
      const roots = resolvedPhysicalFolderIds(explicitParent, navigation);
      scope = roots.length ? { topParentIds: roots } : { ancestorId: explicitParent.Id };
    } else if (explicitParent?.Type === 'UserView') {
      const displayId = hasStringId(explicitParent.DisplayParentId) ? explicitParent.DisplayParentId : explicitParent.ParentId;
      const display = navigation.byId.get(idKey(displayId));
      if (display?.Type === 'CollectionFolder') scope = { topParentIds: resolvedPhysicalFolderIds(display, navigation) };
      else scope = { ancestorId: nonemptyId(displayId) ? displayId : explicitParent.Id };
    } else if (explicitParent && ['BoxSet', 'Playlist'].includes(explicitParent.Type)) {
      const linked = await db.rows('LinkedChildren', { where: { ParentId: explicitParent.Id }, columns: ['ParentId'], limit: 1, signal });
      scope = linked.length ? { linkedParentId: explicitParent.Id } : { ancestorId: explicitParent.Id };
    } else if (explicitParent) scope = { ancestorId: explicitParent.Id };
    else if (hasParent) scope = { parentId: query.parentid };
    else {
      const latestExcludes = user.Configuration?.LatestItemsExcludes ?? [];
      if (latestExcludes.length) scope = { ancestorIds: rootFolders
        .filter(folder => folder.IsFolder && !latestExcludes.some(id => sameId(id, folder.Id)))
        .map(folder => folder.Id) };
    }

    let visibility = await this.#postgresVisibility(navigation, user);
    signal?.throwIfAborted();
    if (emby) {
      const { includeNextUp } = emby;
      const excludedSearchRoots = emby.homeSection ? this.#excludedSearchRoots(navigation, user, emby.homeSection) : undefined;
      const plan = buildEmbyResumePage(db, query, { userId: user.Id, scope, visibility, activeItemIds, includeNextUp, excludedSearchRoots });
      const options = dtoOptions(query);
      if (readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
      const Items: ItemDto[] = [];
      const { total, startIndex } = await visitPostgresItemPlanPages(db, plan, { signal }, async page => {
        const baseRows = await loadPostgresPageGraph(db, page.rows, navigationRows, { signal });
        const state = await this.load(db, user, { baseRows, signal });
        await withCleanup(async () => {
          const batch = page.rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
          const visible = await this.#filterPostgresStandalonePage(db, batch, user, state, { signal });
          await this.#prefetchPostgresDtos(visible, state, user, options);
          const spoken: SpokenProjection[] = [];
          for (const item of visible) {
            signal?.throwIfAborted();
            const dto = await projectItem(item, state, user, options, this.options);
            if (item.Type === 'AudioBook') spoken.push(spokenProjection(item, dto, state));
            Items.push(dto);
          }
          if (spoken.length) await attachEmbySpoken(db, { userId: user.Id, visibility, signal }, spoken);
        }, [() => state.dispose({ session: db })], 'Resume card page cleanup failed.');
      });
      return { Items, TotalRecordCount: startIndex >= total ? 0 : total, StartIndex: startIndex };
    }
    if (visibility && (hasParent || user.Configuration?.LatestItemsExcludes?.length)) {
      const { topParentIds: _repositoryScope, ...explicitVisibility } = visibility;
      visibility = explicitVisibility;
    }
    const page = await queryPostgresItemPage(db, query, {
      scope,
      userId: user.Id,
      includeOwnedItems: true,
      includeAlternateVersions: true,
      excludeVersionFamilyIds: activeItemIds,
      resumableMode: 'repository',
      visibility, signal,
    });
    const graphRows = await loadPostgresPageGraph(db, page.rows, navigationRows, { signal });
    const state = await this.load(db, user, { baseRows: graphRows, signal });
    state.folderStats = await this.#folderStats(db,
      page.rows.filter(row => row.IsFolder).map(row => row.Id), user, state, { signal });
    const options = dtoOptions(query);
    if (readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
    const pagedItems = page.rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
    const projectionItems = await this.#filterPostgresStandalonePage(db, pagedItems, user, state, { signal });
    await this.#prefetchPostgresDtos(projectionItems, state, user, options);
    const dtos = [];
    for (const item of projectionItems) {
      signal?.throwIfAborted();
      dtos.push(await projectItem(item, state, user, options, this.options));
    }
    return {
      Items: dtos,
      TotalRecordCount: query.enabletotalrecordcount === false ? page.rows.length : page.total,
      StartIndex: page.startIndex,
    };
  }

  #rootVirtualChildren(state: LibraryQueryState): readonly NativeItemEntity[] {
    // CreateRootFolder registers the plug-in at DataPath/playlists using its
    // derived identity. Other stored PlaylistsFolder rows are not virtual
    // children merely because they share an Aggregate parent or path.
    const programDataPath = this.options.programDataPath;
    const playlistPath = programDataPath ? path.join(programDataPath, 'data', 'playlists') : null;
    const playlistId = playlistPath ? getNewItemId(playlistPath, 'Emby.Server.Implementations.Playlists.PlaylistsFolder', {
      programDataPath, enableCaseSensitiveItemIds: this.options.configuration.EnableCaseSensitiveItemIds,
    }) : null;
    const playlist = playlistId ? state.byId.get(idKey(playlistId)) : null;
    const registeredPlaylist = playlist?.Type === 'PlaylistsFolder' && playlistPath !== null && typeof playlist.Path === 'string'
      && ordinalIgnoreCaseKey(playlist.Path) === ordinalIgnoreCaseKey(playlistPath) ? [playlist] : [];
    const aggregate = state.items.find(item => item.Type === 'AggregateFolder' && item.IsRoot);
    const liveAggregate = aggregate && this.itemCreation?.getCachedItemById(aggregate.Id);
    if (!liveAggregate) return registeredPlaylist;
    if (!liveAggregate.VirtualChildren) throw new TypeError('The live aggregate folder requires virtual children.');
    return liveAggregate.VirtualChildren;
  }

  async *#rootChildSequence(db: PostgresDatabase, state: LibraryQueryState, root: NativeItemEntity | null | undefined) {
    const retained: { source?: CachedFolderView } = {};
    try {
      if (root) await withPostgresCachedFolderChildren({ session: db, library: this, item: root }, current => {
        retained.source = current.retain();
      });
      if (retained.source) for await (const page of retained.source.pages()) yield* page;
      yield* this.#rootVirtualChildren(state);
    } finally { await retained.source?.release(); }
  }

  rootChildren(state: LibraryQueryState, user: LibraryUser | null | undefined) {
    if (state.rootNavigation?.user !== user || !state.rootNavigation) throw new TypeError('User-root navigation requires an admitted root frame.');
    return state.rootNavigation.frame.items;
  }

  async hasVisibleUserViewChild(folder: RootNavigationItem, state: LibraryQueryState, user: LibraryUser | null | undefined) {
    const parentIds = folder.Type === 'CollectionFolder'
      ? resolvedPhysicalFolderIds(folder, state) : [folder.Id];
    const { topParentIds: _topParentIds, libraryTopParentIds: _libraryTopParentIds,
      ...visibility } = await this.#postgresVisibility(state, user) ?? {};
    return queryPostgresUserViewChildPresence(state.db, {
      parentIds,
      userId: user?.Id,
      // RootChildren has already authorized this collection folder. The
      // native repository child query disables its separate library scope.
      visibility: user ? visibility : undefined,
    });
  }

  async getDtoChildCount(item: NativeItemEntity, state: LibraryQueryState, user: LibraryUser | null | undefined) {
    const key = idKey(item.Id);
    if (state.dtoChildCounts?.has(key)) return state.dtoChildCounts.get(key);
    const request = await this.#postgresChildCountRequest(item, state, user);
    if ('count' in request) return request.count;
    const hideMissing = user && !(user.DisplayMissingEpisodes ?? user.Configuration?.DisplayMissingEpisodes);
    const { topParentIds: _ignoredTopParents, ...visibility } = await this.#postgresVisibility(state, user) ?? {};
    const counts = await queryPostgresDtoChildCounts(state.db, [request],
      hideMissing ? { ismissing: false } : {}, {
        userId: user?.Id,
        visibility: user ? visibility : undefined,
      });
    return counts.get(key) ?? 0;
  }

  async getCollectionFolders(reference: CollectionReference | string | null | undefined,
    admittedState?: CollectionLookupState): Promise<NativeItemEntity[]> {
    if (admittedState) return this.#collectionFolders(reference, admittedState);
    return this.#runWithStates(async db => {
      const referenceIds = typeof reference === 'object' && reference?.Id
        ? [reference.Id, reference.ParentId, reference.OwnerId, repositoryTopParentId(reference)].filter(hasStringId)
        : [];
      const state = await this.#loadPostgresItemState(db, referenceIds, null, { includeUserData: false });
      try { return await this.#collectionFolders(reference, state); }
      finally { await state.dispose({ session: db }); }
    });
  }

  #collectionFolderTarget(reference: CollectionReference | string | null | undefined, state: CollectionLookupState) {
    let target = typeof reference === 'object' && reference?.Id ? reference : state.byId.get(idKey(reference)) ?? null;
    const seen = new Set<string>();
    while (target && !seen.has(idKey(target.Id))) {
      seen.add(idKey(target.Id));
      const parent = state.byId.get(idKey(target.ParentId));
      if (parent?.Type === 'AggregateFolder') break;
      if (parent) { target = parent; continue; }
      const owner = state.byId.get(idKey(target.OwnerId));
      if (!owner) break;
      target = owner;
    }
    return target;
  }

  #collectionFolderResolver(state: LibraryQueryState) {
    const memberships = new Map<string | null, Promise<NativeItemEntity[]>>();
    return (reference: CollectionReference) => {
      // Membership depends on the resolved Parent/Owner path, not on the
      // child identity. Share only this page's lookup; each item's parental,
      // tag, channel and managed-playlist checks still execute normally.
      const target = this.#collectionFolderTarget(reference, state);
      if (!target) return [];
      const key = target.Path ?? null;
      let membership = memberships.get(key);
      if (!membership) memberships.set(key, membership = this.getCollectionFolders(reference, state));
      return membership;
    };
  }

  async #collectionFolders(reference: CollectionReference | string | null | undefined, state: CollectionLookupState): Promise<NativeItemEntity[]> {
    const db = state.db;
    const root = userRootItem(state), target = this.#collectionFolderTarget(reference, state);
    if (!target || !root) return [];
    return await withPostgresCachedFolderChildren({ session: db, library: this, item: root }, async source => {
      await source.flush();
      const plan = source.pathPlan(), offset = plan.values.length, sql = nativeTextSql(db.schemaName);
      const path = `$${offset + 1}::bytea`, span = `COALESCE(${path},decode('','hex'))`;
      const folders = nativeItemTypes.filter(type => nativeItemDescriptor(type).family === 'folder').map(nativeTextBytes);
      const values = [...plan.values, target.Path == null ? null : nativeTextBytes(target.Path), folders];
      const pathMatches = `${sql.ordinalIgnoreCaseKey('source."Path"')} IS NOT DISTINCT FROM ${sql.ordinalIgnoreCaseKey(path)}`;
      const folderSource = `(SELECT * FROM (${plan.text}) child WHERE child."NativeType"=ANY($${offset + 2}::bytea[])) source`;
      const result: NativeItemEntity[] = [];
      for (let after = 0n;;) {
        const rows = (await queryPostgresLibraryStatement<CollectionSlotRow>(db, { text: `WITH folders AS MATERIALIZED (
            SELECT source."Ordinal",source."SlotKey",source."Path",source."PhysicalLocations" FROM ${folderSource}
          ), invalid AS MATERIALIZED (
            SELECT source."Ordinal" FROM folders source
            WHERE $${offset + 3}::bigint=0 AND source."PhysicalLocations" IS NULL AND NOT (${pathMatches})
            ORDER BY source."Ordinal" LIMIT 1
          )
          SELECT TRUE AS "Invalid",NULL::bigint AS "Ordinal",NULL::uuid AS "SlotKey" FROM invalid
          UNION ALL (
          SELECT FALSE AS "Invalid",source."Ordinal",source."SlotKey" FROM folders source
          WHERE NOT EXISTS(SELECT 1 FROM invalid) AND source."Ordinal">$${offset + 3} AND ((${pathMatches}) OR EXISTS(
            SELECT 1 FROM unnest(source."PhysicalLocations") location WHERE ${sql.ordinalIgnoreCaseKey("COALESCE(location,decode('','hex'))")}=${sql.ordinalIgnoreCaseKey(span)}))
          ORDER BY source."Ordinal" LIMIT 128)
          ORDER BY "Ordinal"`, values: [...values, after] })).rows;
        if (rows.some(row => row.Invalid)) throw libraryError(500, "Value cannot be null. (Parameter 'source')");
        if (!rows.length) return result;
        for (const row of rows) {
          if (row.SlotKey == null || row.Ordinal == null) throw new TypeError('Collection membership requires an admitted folder slot.');
          await source.withSlot(row.SlotKey, folder => { state.adoptItem(folder); result.push(this.#rememberRecord(folder)); });
          after = BigInt(row.Ordinal);
        }
      }
    });
  }

  async getLibraryUpdateInfo({ itemsAdded = [], itemsUpdated = [], itemsRemoved = [], foldersAddedTo = [], foldersRemovedFrom = [] }: LibraryUpdateReferences = {},
    { user }: UserQueryOptions = {}) {
    if (!user) throw libraryError(404, 'User not found.');
    return this.#runWithStates(async db => {
      const references = [...itemsAdded, ...itemsUpdated, ...itemsRemoved, ...foldersAddedTo, ...foldersRemovedFrom]
        .map(item => item?.Id).filter(nonemptyId);
      const state = await this.#loadPostgresItemState(db, references, user, { includeUserData: false });
      const root = state.items.find(item => item.Type === 'UserRootFolder');
      const type = (item: MonitorEventItem) => String(item?.Type ?? item?.NativeType ?? '').split('.').at(-1);
      const standaloneVisibility = new Map<string, boolean>();
      const unique = new Map([...itemsAdded, ...itemsUpdated, ...foldersAddedTo, ...foldersRemovedFrom]
        .filter(item => nonemptyId(item?.Id)).map(item => [idKey(item.Id), item]));
      const candidates = [...unique].map(([key, reference]) => state.byId.get(key) ?? reference);
      const visible = new Set((await this.#filterPostgresStandaloneBatch(db, candidates, user, state))
        .map(item => idKey(item.Id)));
      for (const key of unique.keys()) standaloneVisibility.set(key, visible.has(key));
      const isVisible = async (item: MonitorEventItem) => {
        const key = idKey(item.Id);
        return standaloneVisibility.get(key) ?? this.#postgresStandaloneVisible(db, item, user, state);
      };
      const translate = async (items: readonly MonitorEventItem[], includeIfNotFound = false) => {
        const result = [];
        const seen = new Set();
        for (const item of items) {
          let translated: MonitorEventItem | undefined = item;
          if (type(item) === 'AggregateFolder') translated = root;
          else if (!includeIfNotFound && !await isVisible(item)) continue;
          if (!translated) continue;
          const id = idKey(translated.Id);
          if (!id || seen.has(id)) continue;
          seen.add(id);
          result.push(id);
        }
        return result;
      };
      const changedParents = [...foldersAddedTo, ...foldersRemovedFrom];
      if (changedParents.some(item => type(item) !== 'AggregateFolder')) await this.#prepareRootNavigation(db, user, state);
      const collectionFolders = [];
      if (changedParents.some(item => type(item) !== 'AggregateFolder')) {
        const seen = new Set();
        for (const item of this.rootChildren(state, user)) if (item.IsFolder && await isVisible(item)
          && !seen.has(idKey(item.Id))) { seen.add(idKey(item.Id)); collectionFolders.push(idKey(item.Id)); }
      }
      return {
        FoldersAddedTo: await translate(foldersAddedTo),
        FoldersRemovedFrom: await translate(foldersRemovedFrom),
        ItemsAdded: await translate(itemsAdded),
        ItemsRemoved: await translate(itemsRemoved, true),
        ItemsUpdated: await translate(itemsUpdated),
        CollectionFolders: collectionFolders
      };
    });
  }

  async filterPlaybackItems<Item extends Pick<NativeItemEntity, 'Id'>>(database: PostgresDatabase, items: readonly Item[],
    user: LibraryUser | null | undefined, signal?: AbortSignal): Promise<readonly Item[]> {
    signal?.throwIfAborted();
    if (!user || !items.length) return items;
    const navigationRows = await loadPostgresNavigationRows(database, undefined, { signal }), allowed = new Set();
    const ids = [...new Set(items.map(item => idKey(item.Id)))];
    for (let offset = 0; offset < ids.length; offset += 128) {
      const page = ids.slice(offset, offset + 128);
      const state = await this.#loadPostgresItemState(database, page, user,
        { navigationRows, includeUserData: false, includeFolderStats: false, signal });
      await withCleanup(async () => {
        const candidates = page.map(id => state.byId.get(id)).filter(hasItem);
        const visible = await this.#filterPostgresStandaloneBatch(database, candidates, user, state, signal);
        for (const item of visible) allowed.add(idKey(item.Id));
      }, [() => state.dispose({ session: database })], 'Playback visibility cleanup failed.');
    }
    return items.filter(item => allowed.has(idKey(item.Id)));
  }

  async #readVisibleRecord<Result>(id: unknown, user: LibraryUser | null, embyClient: boolean,
    project: (item: DtoItem, state: LibraryQueryState) => Result | PromiseLike<Result>, signal?: AbortSignal,
    projection: SourceProjection = 'details'): Promise<Result> {
    signal?.throwIfAborted();
    const requested = guid(id);
    return this.#runWithStates<Result>(async db => {
      const normalized = embyClient ? (await this.#embyAlbumFolders(db, user, [requested], signal)).get(idKey(requested)) ?? requested : requested;
      const state = await this.#loadPostgresItemState(db, nonemptyId(normalized) ? [normalized] : [], user, {
        includeFolderStats: false, signal, deliveryItem: projection === 'delivery' ? normalized : undefined });
      const item = nonemptyId(normalized) ? state.byId.get(idKey(normalized)) : state.items.find(item => item.Type === 'UserRootFolder');
      const visible = item && (!user || await this.#postgresStandaloneVisible(db, item, user, state));
      if (!visible) throw libraryError(404, 'Item not found.');
      if (user && (item.Type === 'LiveTvChannel' || item.Type === 'LiveTvProgram') &&
        await channelDisabled(db, idKey(item.Type === 'LiveTvChannel' ? item.Id : item.ChannelId), signal)) throw libraryError(404, 'Item not found.');
      signal?.throwIfAborted();
      return project(item, state);
    }, { signal });
  }

  getItemRecord(id: unknown, { user = null, embyClient = false, signal }: UserRequestOptions & { embyClient?: boolean } = {}): Promise<NativeItemEntity> {
    return this.#readVisibleRecord(id, user, embyClient, item => this.#rememberRecord(item), signal);
  }

  getPlaybackItemSources(id: unknown, { user = null, signal, projection }: UserRequestOptions & { projection?: SourceProjection } = {}) {
    // Project the versions against this request's visibility and user data.
    // Tuner and growing recording discovery must run outside the SQL scope.
    return this.#readVisibleRecord(id, user, false, async (item, state) => {
      const sources = item.SourceType === 'LiveTV' || item.Type === 'LiveTvChannel'
        ? undefined : await this.#projectMediaSources(item, state, user, [], projection);
      return { item: this.#rememberRecord(item), sources };
    }, signal, projection);
  }

  getPlaybackContext(id: unknown, { user = null, signal }: UserRequestOptions = {}) {
    return this.#readVisibleRecord(id, user, false, async (item, state) => {
      const data = user ? state.userData?.get(idKey(item.Id)) ?? await readUserData(state.db, user.Id, item) : undefined;
      return { item: this.#rememberRecord(item), data, originalLanguage: inheritedOriginalLanguage(item, state.byId) };
    }, signal);
  }

  async getDeletionItem(id: unknown, { user = null, channelAccess, checkCanDelete = true, review = false }:
    UserQueryOptions & { channelAccess?: ChannelAdmission; checkCanDelete?: boolean; review?: boolean } = {}) {
    const normalized = guid(id);
    // LibraryManager.GetItemById rejects Guid.Empty; unlike DTO/root reads it
    // never treats this deletion ID as the user-root selector.
    if (!nonemptyId(normalized)) throw libraryError(400, "Guid can't be empty. (Parameter 'id')");
    const itemCreation = this.itemCreation;
    if (!itemCreation) throw libraryError(501, 'Item deletion requires native entity hydration.');
    const lookup = () => this.#runWithStates(async db => {
      const item = await itemCreation.getItemById(normalized);
      if (!item) return null;
      const state = await this.#loadPostgresItemState(db, [normalized], user, { includeUserData: false });
      // Authorization uses the bounded current SQL frame. A queued Playlist
      // mutation may retain a live deletion entity with older share metadata.
      const permissionItem = state.byId.get(idKey(normalized)) ?? item;
      if (user && permissionItem.Type !== 'UserRootFolder' && !await this.#postgresStandaloneVisible(db, permissionItem, user, state)) return null;
      const canDelete = !checkCanDelete || !user || await canDeleteItem(item.SourceType === 'Channel' ? item : permissionItem, user, {
        collectionFolders: () => this.getCollectionFolders(permissionItem, state),
        isActiveRecording: this.options.isActiveRecording,
        channelCanDelete: state.channelCanDelete,
      });
      if (!review || !canDelete) return { item, canDelete };
      // Include the complete stored membership, even when some linked items
      // are invisible to this viewer. Only the opaque validator leaves the server.
      if (item.Type !== permissionItem.Type || item.Path !== permissionItem.Path) throw libraryError(409, 'The deletion target changed.');
      return { item, canDelete, revision: await metadataEditRevision(db, permissionItem.Id, 'delete') };
    }, { channelItems: Boolean(checkCanDelete && user), channelAccess });
    // BoxSet visibility builds a live user-root frame on a nontransactional
    // connection. Keep that admission and the SQL revision together under
    // the same writer boundary that the final conditional deletion reuses.
    return review ? this.store.ensureSerializedWrites(lookup) : lookup();
  }

  async getItem<Options extends ItemDtoRequestOptions>(id: unknown, options?: Options, playingSourceId?: string) {
    const { user = null, embyClient = false, signal, ...query } = options ?? {};
    signal?.throwIfAborted();
    const requested = guid(id);
    return this.#runWithStates(async db => {
      const directory = embyClient ? (await this.#embyAlbumFolders(db, user, [requested], signal)).get(idKey(requested)) : undefined;
      const normalized = directory ?? requested;
      const state = await this.#loadPostgresItemState(db, nonemptyId(normalized) ? [normalized] : [], user, { signal });
      const item = nonemptyId(normalized) ? state.byId.get(idKey(normalized)) : state.items.find(item => item.Type === 'UserRootFolder');
      const visible = item && (!user || await this.#postgresStandaloneVisible(db, item, user, state));
      if (!visible) throw libraryError(404, 'Item not found.');
      if (user && (item.Type === 'LiveTvChannel' || item.Type === 'LiveTvProgram') &&
        await channelDisabled(db, idKey(item.Type === 'LiveTvChannel' ? item.Id : item.ChannelId), signal)) throw libraryError(404, 'Item not found.');
      signal?.throwIfAborted();
      const options = { ...dtoOptions(parseQuery(query), true), precomputedDeleteFolders: false, includeChapterIndex: embyClient };
      if (['LiveTvChannel', 'LiveTvProgram'].includes(item.Type)) await this.#prefetchPostgresDtos([item], state, user, options);
      const dto = await projectItem(item, state, user, options, this.options);
      if (playingSourceId) await projectSessionSource(dto, item, state, user, playingSourceId, this.options);
      if (embyClient) await attachEmbyMetadata(db, [dto], signal);
      if (embyClient && (directory || item.Type === 'AudioBook' || dto.CollectionType === 'books')) {
        await attachEmbySpoken(db, { userId: user?.Id, visibility: await this.#postgresVisibility(state, user), signal },
          [spokenProjection(item, dto, state)], state.getDtoArtists);
      }
      if (embyClient && item.Type === 'Playlist') dto.CanEditItems = canEditPlaylist(item, user);
      return dto;
    }, { signal, channelViews: Boolean(user && requestsItemField(query, 'ItemCounts', true)), channelItems: requestsItemField(query, 'CanDelete', true) });
  }

  async getItemDto(item: Pick<NativeItemEntity, 'Id'>, options: ItemDtoRequestOptions = {}, playingSourceId?: string) {
    return this.getItem(item.Id, options, playingSourceId);
  }

  async projectMediaFolderPage(db: PostgresDatabase, items: readonly NativeItemEntity[]) {
    const rows = await loadPostgresRowsByIds(db, items.map(item => item.Id));
    const state = await this.load(db, null, { baseRows: await loadPostgresPageGraph(db, rows), includeUserData: false });
    return withCleanup(async () => {
      const selected = dtoOptions({}, true), result = [];
      for (const item of items) this.adoptLiveItem(state, item);
      await this.#prefetchPostgresDtos(items, state, null, selected);
      for (const item of items) result.push(await projectItem(item, state, null, selected, this.options));
      return result;
    }, [() => state.dispose({ session: db })], 'Media folder DTO page cleanup failed.');
  }

  async getAdditionalParts(id: unknown, { user = null, userRoot = Boolean(user) }: UserQueryOptions & { userRoot?: boolean } = {}) {
    const normalized = guid(id);
    return this.#runWithStates(async db => {
      const initial = await this.#loadPostgresItemState(db, nonemptyId(normalized) ? [normalized] : [], user);
      const video = nonemptyId(normalized) ? initial.byId.get(idKey(normalized))
        : initial.items.find(item => item.Type === (userRoot ? 'UserRootFolder' : 'AggregateFolder'));
      if (!video || nonemptyId(normalized) && user && video.Type !== 'UserRootFolder'
        && !await this.#postgresStandaloneVisible(db, video, user, initial)) {
        throw libraryError(404, 'Item not found.');
      }
      if (!VIDEO_TYPES.has(video.Type)) return { Items: [], TotalRecordCount: 0, StartIndex: 0 };
      // Video.GetAdditionalPartIds derives Video identities from the stored
      // paths. Missing rows and rows of another type do not become parts;
      // neither OwnerId nor an unrelated relation substitutes for that lookup.
      const additionalParts = video.AdditionalParts;
      if (additionalParts == null) throw new TypeError(`Cannot read properties of ${additionalParts} (reading 'map')`);
      if (!Array.isArray(additionalParts)) throw new TypeError('video.AdditionalParts.map is not a function');
      const ids = additionalParts.map((identityPath: unknown) => getNewItemId(identityPath,
        'MediaBrowser.Controller.Entities.Video', { programDataPath: this.options.programDataPath,
          enableCaseSensitiveItemIds: this.options.configuration.EnableCaseSensitiveItemIds }));
      const page = await queryPostgresVideoParts(db, ids, { userId: user?.Id,
        visibility: await this.#postgresVisibility(initial, user), configuration: this.options.configuration });
      const state = await this.#loadPostgresItemState(db, [video.Id, ...page.rows.map(row => row.Id)], user);
      const parts = page.rows.map(row => state.byId.get(idKey(row.Id)));
      const ordered = await orderPostgresVideoPartOccurrences(db, ids, parts,
        { culture: this.options.localization?.context?.culture ?? 'en-US' });
      const options = dtoOptions({}, true), Items = [];
      await this.#prefetchPostgresDtos(parts.filter(hasItem), state, user, options, { artistBatch: false });
      for (const id of ordered.ids) {
        const part = requireProjectionItem(state.byId.get(idKey(id)), 'Name');
        Items.push(await projectItem(part, state, user, options, { ...this.options, owner: video }));
      }
      return { Items, TotalRecordCount: ordered.total, StartIndex: 0 };
    }, { channelItems: true });
  }

  async getLocalTrailers(id: unknown, options: MediaOwnerOptions = {}) {
    return this.#getOwnedExtras(id, options, 'trailers');
  }

  async getSpecialFeatures(id: unknown, options: MediaOwnerOptions = {}) {
    return this.#getOwnedExtras(id, options, 'features');
  }

  async #getOwnedExtras(id: unknown, { user, embyClient }: MediaOwnerOptions, kind: 'trailers' | 'features') {
    if (!user) throw libraryError(404, 'User not found.');
    const requested = guid(id);
    return this.#runWithStates(async db => {
      const normalized = embyClient ? (await this.#embyAlbumFolders(db, user, [requested])).get(idKey(requested)) ?? requested : requested;
      const initial = await this.#loadPostgresItemState(db, nonemptyId(normalized) ? [normalized] : [], user);
      const owner = nonemptyId(normalized) ? initial.byId.get(idKey(normalized))
        : initial.items.find(item => item.Type === 'UserRootFolder');
      if (!owner || nonemptyId(normalized) && owner.Type !== 'UserRootFolder'
        && !await this.#postgresStandaloneVisible(db, owner, user, initial)) {
        throw libraryError(404, 'Item not found.');
      }
      let seriesKey;
      if (owner.Type === 'Series') {
        const collectionFolders = await this.getCollectionFolders(owner, initial);
        const folder = collectionFolders.find(item => item.Type === 'CollectionFolder');
        const configured = this.options.libraryOptions;
        const libraryOptions = (configured instanceof Map ? configured.get(idKey(folder?.Id)) : configured?.[idKey(folder?.Id)])
          ?? defaultLibraryOptions();
        if (libraryOptions.EnableAutomaticSeriesGrouping) {
          seriesKey = owner.PresentationUniqueKey ?? createPresentationUniqueKey(owner, { libraryOptions, collectionFolders });
        }
      }
      const result: ItemDto[] = [], options = dtoOptions({}, true);
      await visitPostgresOwnedExtras(db, owner.Id, { kind, userId: user.Id, seriesKey,
        visibility: await this.#postgresVisibility(initial, user) }, async ({ rows }) => {
        if (!rows.length) return;
        const state = await this.#loadPostgresItemState(db, [owner.Id, ...rows.map(row => row.Id)], user);
        await withCleanup(async () => {
          const items = rows.map(row => requireProjectionItem(state.byId.get(idKey(row.Id)), 'Id'));
          await this.#prefetchPostgresDtos(items, state, user, options, { artistBatch: false });
          for (const item of items) result.push(await projectItem(item, state, user, options, { ...this.options, owner }));
        }, [() => state.dispose({ session: db })], 'Owned extra page cleanup failed.');
      });
      return result;
    }, { channelItems: true });
  }

  async getIntros(id: unknown, { user }: UserQueryOptions = {}) {
    const normalized = guid(id);
    return this.#runWithStates(async db => {
    const item = await this.getItemRecord(normalized, { user: nonemptyId(normalized) ? user : null });
    const intros = await this.introProviders?.getIntros(item, user) ?? [];
    if (!intros.length) return { Items: [], TotalRecordCount: 0, StartIndex: 0 };
      const state = await this.#loadPostgresItemState(db, intros.map(intro => intro.Id), user);
      const items = intros.map(intro => state.byId.get(idKey(intro.Id)) ?? intro);
      const options = dtoOptions({}, true);
      await this.#prefetchPostgresDtos(items, state, user, options, { artistBatch: false });
      const projected = [];
      for (const intro of items) projected.push(await projectItem(intro, state, user, options, this.options));
      return { Items: projected, TotalRecordCount: projected.length, StartIndex: 0 };
    }, { channelItems: true });
  }

  getThemeMedia(id: unknown, options: ThemeMediaOptions & { kind: 'songs' | 'videos' }): Promise<ThemeMediaPage>;
  getThemeMedia(id: unknown, options?: ThemeMediaOptions): Promise<ThemeMediaResult>;
  async getThemeMedia(id: unknown, { kind = 'all', user = null, userRoot = Boolean(user),
    inheritFromParent = false, sortBy = [], sortOrder = [], embyClient = false,
    enableThemeSongs = true, enableThemeVideos = true }: ThemeMediaOptions = {}): Promise<ThemeMediaResult> {
    if (!['all', 'songs', 'videos'].includes(kind)) throw new TypeError('A theme media kind is required.');
    const requested = guid(id);
    return this.#runWithStates(async db => {
      const directory = embyClient ? (await this.#embyAlbumFolders(db, user, [requested])).get(idKey(requested)) : undefined;
      const normalized = directory ?? requested;
      const initial = await this.#loadPostgresItemState(db, nonemptyId(normalized) ? [normalized] : [], user);
      const item = nonemptyId(normalized) ? initial.byId.get(idKey(normalized))
        : initial.items.find(item => item.Type === (userRoot ? 'UserRootFolder' : 'AggregateFolder'));
      if (!item || nonemptyId(normalized) && user && !await this.#postgresStandaloneVisible(db, item, user, initial)) {
        throw libraryError(404, 'Item not found.');
      }
      if (!user) {
        const required = sortBy.find(value => ['dateplayed', 'playcount', 'isunplayed', 'isfavoriteorliked'].includes(String(value).toLowerCase()));
        if (required !== undefined) throw libraryError(400, `Sort key '${required}' requires a user, but none was provided.`);
      }
      const visibility = await this.#postgresVisibility(initial, user);
      const ratingContext = postgresParentalRatingContext(this.options, await this.rootFolderPlan(initial));
      const empty = (): ThemeMediaPage => ({ Items: [], TotalRecordCount: 0, StartIndex: 0, OwnerId: dtoId(EMPTY_ID) });
      const read = async (extraType: 8 | 9): Promise<ThemeMediaPage> => {
        // A projected album has no parent on Emby. It owns media in its
        // directory without inheriting themes from the physical tree.
        const page = await queryPostgresThemeItems(db, item, { extraType,
          inheritFromParent: !directory && inheritFromParent, sortBy, sortOrder, userId: user?.Id,
          visibility, configuration: this.options.configuration, ratingContext });
        const state = await this.#loadPostgresItemState(db, [page.ownerId, ...page.ids], user);
        const owner = state.byId.get(idKey(page.ownerId)) ?? item;
        const items = page.ids.map(id => state.byId.get(idKey(id))).filter(hasItem);
        const options = dtoOptions({}, true);
        await this.#prefetchPostgresDtos(items, state, user, options, { artistBatch: false });
        const projected = [];
        for (const extra of items) projected.push(await projectItem(extra, state, user, options, { ...this.options, owner }));
        return { Items: projected, TotalRecordCount: projected.length, StartIndex: 0, OwnerId: dtoId(directory ? requested : page.ownerId) };
      };
      if (kind !== 'all') return read(kind === 'songs' ? 8 : 9);
      return {
        ThemeSongsResult: enableThemeSongs ? await read(8) : empty(),
        ThemeVideosResult: enableThemeVideos ? await read(9) : empty(),
        SoundtrackSongsResult: empty(),
      };
    }, { channelItems: true });
  }

  async getItemCollections(id: unknown, { user, startIndex = null, limit = null, fields = [] }: UserQueryOptions & { startIndex?: number | null; limit?: number | null; fields?: readonly string[] } = {}) {
    if (!user) throw libraryError(401, 'Unauthorized');
    const normalized = guid(id);
    if (!nonemptyId(normalized)) throw libraryError(400, "Guid can't be empty (Parameter 'id')");
    const selectedFields = fields.filter(value => typeof value === 'string');
    return this.#runWithStates(async db => {
      const initial = await this.#loadPostgresItemState(db, [normalized], user, { includeUserData: false });
      const target = this.itemCreation?.getCachedItemById(normalized) ?? initial.byId.get(idKey(normalized));
      if (target) this.adoptLiveItem(initial, target);
      if (!target || target.Type !== 'UserRootFolder' && !await this.#postgresStandaloneVisible(db, target, user, initial)) {
        return null;
      }
      const { linkedChildren } = this.options;
      if (linkedChildren == null) throw new TypeError(`Cannot read properties of ${linkedChildren} (reading 'admitScope')`);
      const cohort = await createNativeItemCohort({ linkedChildren,
        resolveLiveItem: itemId => this.itemCreation?.getCachedItemById(itemId) });
      let query: Awaited<ReturnType<typeof createPostgresItemCollectionsQuery>> | undefined, failure: unknown;
      try {
        query = await createPostgresItemCollectionsQuery(db, target.Id);
        for (let after = 0n;;) {
          const candidates = await query.candidates(after); if (!candidates.length) break;
          const state = await this.#loadPostgresItemState(db, candidates.map(entry => entry.Id), user, { includeUserData: false });
          try {
            const ordinals = new Map<NativeItemEntity, bigint>(), items: NativeItemEntity[] = [];
            for (const entry of candidates) {
              const item = this.itemCreation?.getCachedItemById(entry.Id) ?? state.byId.get(idKey(entry.Id));
              if (item?.Type !== 'BoxSet') continue;
              items.push(item); ordinals.set(item, entry.ordinal);
            }
            for (const item of items) this.adoptLiveItem(state, item);
            const visible = await this.#filterPostgresStandalonePage(db, items, user, state, { checkStandaloneParents: true });
            const slots = await cohort.captureSlots(visible);
            const entries = visible.map((item,index) => ({ ordinal: ordinals.get(item)!, Id: item.Id,
              SortName: item.SortName, Name: item.Name, slot: slots[index] }));
            if (entries.length) await query.append(entries);
          } finally { await state.dispose({ session: db }); }
          after = candidates[candidates.length - 1].ordinal;
        }
        const selected = await query.select({ startIndex, limit }), Items = [];
        const options = dtoOptions({ fields: selectedFields });
        for (let offset = 0;; offset += 128) {
          const page = await selected.page(offset); if (!page.length) break;
          const state = await this.#loadPostgresItemState(db, page.map(entry => entry.Id), user, { includeFolderStats: false });
          try {
            const items: NativeItemEntity[] = [];
            await cohort.withSlots(page.map(entry => entry.slot), item => { items.push(this.adoptLiveItem(state, item)); });
            const accessible = await this.#filterPostgresStandalonePage(db, items, user, state);
            // Native DTO counts for an admitted collection apply parental restrictions without a library scope.
            const { topParentIds: _topParents, libraryTopParentIds: _libraries, ...visibility } = await this.#postgresVisibility(state, user);
            state.folderStats = await this.#folderStats(db, accessible.filter(item => item.IsFolder).map(item => item.Id), user, state, { visibility });
            await this.#prefetchPostgresDtos(accessible, state, user, options);
            for (const item of accessible) Items.push(await projectItem(item, state, user, options, this.options));
          } finally { await state.dispose({ session: db }); }
        }
        return { Items, TotalRecordCount: selected.total, StartIndex: selected.startIndex };
      } catch (error) { failure = error; throw error; }
      finally {
        const cleanupErrors: unknown[] = [];
        for (const cleanup of [() => query?.close(failure), () => cohort.release()]) {
          try { await cleanup(); } catch (error) { cleanupErrors.push(error); }
        }
        if (cleanupErrors.length) {
          const message = failureProperty(failure, 'message');
          throw new AggregateError(failure ? [failure, ...cleanupErrors] : cleanupErrors,
            message == null ? 'Item collection query cleanup failed.' : `${message}`, failure ? { cause: failure } : undefined);
        }
      }
    }, { channelItems: selectedFields.some(value => value.toLowerCase() === 'candelete') });
  }

  async getAncestors(id: unknown, { user = null, embyClient = false, signal }: MediaOwnerOptions & UserRequestOptions = {}) {
    signal?.throwIfAborted();
    const normalized = guid(id);
    if (!nonemptyId(normalized)) throw libraryError(400, "Guid can't be empty (Parameter 'id')");
    return this.#runWithStates(async db => {
      if (embyClient && (await this.#embyAlbumFolders(db, user, [normalized], signal)).has(idKey(normalized))) return [];
      const state = await this.#loadPostgresItemState(db, [normalized], user, { signal });
      const item = state.byId.get(idKey(normalized));
      if (!item || user && !await this.#postgresStandaloneVisible(db, item, user, state)) {
        throw libraryError(404, 'Item not found.');
      }
      const translations = [];
      if (user) {
        await this.#prepareRootNavigation(db, user, state);
        const children = this.rootChildren(state, user);
        for (const physical of state.items) {
          if (state.byId.get(idKey(physical.ParentId))?.Type !== 'AggregateFolder') continue;
          const translated = children.find(child => {
            const locations = isNativeItemEntity(child) ? child.PhysicalLocations : hasFileProtocol(child) ? [child.Path] : [];
            if (locations == null) throw new TypeError(`Cannot read properties of ${locations} (reading 'includes')`);
            return locations.includes(physical.Path);
          });
          translations.push({ source: idKey(physical.Id), target: translated ? idKey(translated.Id) : null });
        }
      }
      const ids = await queryPostgresAncestorIds(db, normalized, translations, signal);
      const parents = ids.map(parentId => requireProjectionItem(state.byId.get(idKey(parentId)), user ? 'IsFolder' : 'Id'));
      if (user) state.folderStats = await this.#folderStats(db,
        parents.filter(parent => parent.IsFolder).map(parent => parent.Id), user, state, { signal });
      const selected = dtoOptions({}, true);
      await this.#prefetchPostgresDtos(parents, state, user, selected);
      const result = [];
      for (const parent of parents) {
        signal?.throwIfAborted();
        result.push(await projectItem(parent, state, user, selected, this.options));
      }
      return result;
    }, { channelItems: true, signal });
  }

  async getUserDataList(references: readonly { item?: UserDataItem | null; id?: string | null; fallbackId?: string | null }[],
    { user }: UserQueryOptions = {}) {
    if (!user) throw libraryError(404, 'User not found.');
    return this.#runWithStates(async db => {
      const ids = references.flatMap(reference => [reference.item?.Id, reference.id, reference.fallbackId])
        .filter((id): id is string => Boolean(nonemptyId(id)));
      const state = await this.#loadPostgresItemState(db, ids, user);
      const prepared: { item: UserDataItem; keyedItem: UserDataItem | null }[] = [];
      for (const reference of references) {
        let item = reference.item ?? state.byId.get(idKey(reference.id));
        if (!item && nonemptyId(reference.fallbackId)) item = state.byId.get(idKey(reference.fallbackId));
        if (!item) continue;
        let keyedItem: UserDataItem | null = null;
        if (reference.item) {
          keyedItem = item.Type === 'Episode' || item.Type === 'Season'
            ? { ...item, Series: resolveSeries<UserDataItem>(item, state.byId) }
            : item;
        }
        prepared.push({ item, keyedItem });
      }
      const keyedItems = prepared.map(entry => entry.keyedItem).filter(hasItem);
      const keyMap = keyedItems.length ? await postgresUserDataKeyMap(db, keyedItems) : null;
      const result = new Map<string, Awaited<ReturnType<typeof projectUserData>>>();
      for (const { item, keyedItem } of prepared) {
        let ownData = null;
        if (keyedItem) {
          ownData = await readUserDataRows(db, keyedItem, state.rowsFor(item),
            keyMap?.get(idKey(item.Id)));
        }
        const dto = await projectUserData(item, state, user, ownData);
        if (dto) result.set(idKey(item.Id), dto);
      }
      return [...result.values()];
    });
  }

  async getMediaSources(id: unknown, { user = null, dynamicSources = [], signal }: UserRequestOptions & { dynamicSources?: readonly LiveTvDiscoveredSource[] } = {}) {
    signal?.throwIfAborted();
    return this.#runWithStates(async db => {
      const normalized = guid(id);
      const state = await this.#loadPostgresItemState(db, [normalized], user, { signal });
      const item: DtoItem | undefined = state.byId.get(idKey(normalized));
      const visible = item && (!user || await this.#postgresStandaloneVisible(db, item, user, state));
      if (!visible) throw libraryError(404, 'Item not found.');
      signal?.throwIfAborted();
      return this.#projectMediaSources(item, state, user, dynamicSources);
    }, { signal });
  }

  async #projectMediaSources(item: DtoItem, state: LibraryQueryState, user: LibraryUser | null, dynamicSources: readonly LiveTvDiscoveredSource[],
    projection: SourceProjection = 'details') {
    if (!VIDEO_TYPES.has(item.Type) && !['Audio', 'AudioBook', 'LiveTvChannel'].includes(item.Type)) return [];
    const sources: LiveTvDiscoveredSource[] = await mediaSources(item, state, user, this.options, false, projection);
    for (const source of dynamicSources) {
      if (source.SupportsDirectStream) source.SupportsDirectStream = source.Protocol === 'File'
        || source.Protocol === 'Http' && source.Path != null && !source.Path.toLowerCase().includes('.m3u');
      if (user) {
        selectDefaultTracks(source, item, user, state.userData?.get(idKey(item.Id)) ?? await readUserData(state.db, user.Id, item),
          inheritedOriginalLanguage(item, state.byId));
        if (item.MediaType === 'Audio') source.SupportsTranscoding = readerPolicy(user).EnableAudioPlaybackTranscoding;
        else if (item.MediaType === 'Video') {
          source.SupportsTranscoding = readerPolicy(user).EnableVideoPlaybackTranscoding;
          // MediaSourceManager reports the viewer's remux permission here.
          // The opened tuner input and device profile decide actual delivery.
          source.SupportsDirectStream = readerPolicy(user).EnablePlaybackRemuxing === true;
        }
      }
      sources.push(source);
    }
    let preferredId;
    try { preferredId = nativeGuid(sources[0]?.Id); } catch { preferredId = item.Id; }
    return sortMediaSources(sources, nonemptyId(preferredId) ? idKey(preferredId) : null, true);
  }

  getSplashscreenImagePaths(imageType: string) {
    return this.#runWithStates(async db => {
      const paths = await querySplashscreenImagePaths(db, imageType);
      return paths.map(value => this.options.expandPath?.(value) ?? value);
    });
  }

  async getLiveMediaSources(item: unknown) {
    if (!isNativeItemEntity(item)) throw new TypeError('Live media sources require a native entity.');
    if (!VIDEO_TYPES.has(item.Type) && !['Audio', 'AudioBook', 'LiveTvChannel'].includes(item.Type)) return [];
    return this.#runWithStates(async db => {
      const state = await this.#loadPostgresItemState(db, [item.Id], null, { includeUserData: false });
      state.byId.set(idKey(item.Id), item);
      return mediaSources(item, state, null, this.options);
    });
  }

  async getRoot({ user = null, signal }: UserRequestOptions = {}) {
    return this.#runWithStates(async db => {
      const state = await this.#loadPostgresItemState(db, [], user, { signal });
      const root = state.items.find(item => item.Type === 'UserRootFolder');
      if (!root) unsupported('The native user root has not been initialized.');
      return projectItem(root, state, user, dtoOptions({}, true), this.options);
    }, { signal });
  }

  async getViews(input: object = {}, { user, embyClient = false, projection, signal }: UserRequestOptions & {
    embyClient?: boolean; projection?: DtoQuery;
  } = {}) {
    if (!user) throw libraryError(400, 'userId is required');
    const query = Object.fromEntries(Object.entries(input).map(([key, value]) => [key.toLowerCase(), value]));
    for (const key of Object.keys(query)) if (!['includehidden', 'includeexternalcontent', 'presetviews', 'userid'].includes(key)) unsupported(`User view parameter '${key}' is not implemented.`);
    return this.#runWithStates(async db => {
      const state = await this.load(db, user, { baseRows: await loadPostgresNavigationRows(db, undefined, { signal }), signal });
      signal?.throwIfAborted();
      const items = await this.userViews.views(state, user, { includeHidden: query.includehidden === true,
        includeExternalContent: query.includeexternalcontent !== false, presetViews: query.presetviews ?? [] });
      signal?.throwIfAborted();
      const options = dtoOptions(projection, !projection);
      await this.#prefetchPostgresDtos(items, state, user, options);
      const dtos = [];
      const spoken: SpokenProjection[] = [];
      for (const item of items) {
        signal?.throwIfAborted();
        const dto = await projectItem(item, state, user, options, this.options);
        if (embyClient && dto.CollectionType === 'books') spoken.push(spokenProjection(item, dto, state));
        dtos.push(dto);
      }
      if (spoken.length) await attachEmbySpoken(db, { userId: user.Id, visibility: await this.#postgresVisibility(state, user), signal }, spoken);
      return { Items: dtos, TotalRecordCount: dtos.length, StartIndex: 0 };
    }, { channelViews: query.includeexternalcontent !== false, signal });
  }

  async getViewGroupingOptions(user: LibraryUser | null | undefined, signal?: AbortSignal) {
    return this.#runWithStates(async db => {
      const state = await this.load(db, user, { baseRows: await loadPostgresNavigationRows(db, undefined, { signal }), includeUserData: false, signal });
      const folders = await this.navigationChildren(state, user);
      signal?.throwIfAborted();
      const compare = new Intl.Collator(this.options.localization?.context?.culture ?? 'en-US').compare;
      return folders.filter(eligibleForGrouping).map(folder => ({ Id: dtoId(folder.Id), Name: folder.Name }))
        .sort((left, right) => compare(String(left.Name), String(right.Name)));
    }, { signal });
  }

  withChannelEntity<Result>(id: unknown, project: (item: NativeItemEntity | null | undefined) => Result | PromiseLike<Result>): Promise<Result> {
    const normalized = nativeGuid(id);
    if (!nonemptyId(normalized)) return Promise.reject(libraryError(400, "Guid can't be empty (Parameter 'id')"));
    return this.#runWithStates(async db => {
      if (this.itemCreation) {
        const item = await this.itemCreation.getItemById(normalized);
        return project(item);
      }
      const state = await this.#loadPostgresItemState(db, [normalized], null, { includeUserData: false });
      const item = state.byId.get(idKey(normalized));
      return project(item);
    });
  }

  withChannelItemOperation<Result>(channelAccess: ChannelAdmission, operation: () => Result | PromiseLike<Result>): Promise<Result> {
    if (!channelAccess || typeof operation !== 'function') throw new TypeError('Channel item work requires an admitted channel operation.');
    return this.#runWithStates(() => operation(), { channelAccess });
  }

  async #channelQueryContext(db: PostgresDatabase, query: ChannelItemsQuery, user: LibraryUser | null | undefined, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!user) return { userId: undefined, scope: {}, configuration: this.options.configuration };
    const navigation = await this.load(db, user, { includeUserData: false, baseRows: await loadPostgresNavigationRows(db, undefined, { signal }), signal });
    let scope: ItemQueryScope = {};
    if (!nonemptyId(query.ParentId) && !query.ChannelIds?.length) {
      const folders = await this.navigationChildren(navigation, user);
      const views = await this.userViews.views(navigation, user, { includeHidden: true, includeExternalContent: true });
      const topParentIds = views.flatMap(item => queryTopParentIds(item, navigation, user, folders));
      scope = { topParentIds: topParentIds.length ? topParentIds : [randomUUID()] };
    }
    const { topParentIds: _topParents, libraryTopParentIds: _libraries, ...visibility } = await this.#postgresVisibility(navigation, user);
    return { userId: user.Id, visibility, scope, configuration: this.options.configuration,
      culture: this.options.localization?.context?.culture ?? 'en-US' };
  }

  queryChannelItems<Result>(query: ChannelItemsQuery, options: ChannelItemOperation & { project: ChannelSelectionConsumer<Result> }): Promise<Result>;
  queryChannelItems(query: ChannelItemsQuery, options: ChannelItemOperation & { project: false }): Promise<ChannelFolderSelection>;
  queryChannelItems(query: ChannelItemsQuery, options?: ChannelItemOperation & { project?: true }): Promise<ChannelList<ItemDto>>;
  queryChannelItems<Result>(query: ChannelItemsQuery,
    { user = null, channelAccess, project = true }: ChannelItemOperation & { project?: boolean | ChannelSelectionConsumer<Result> } = {}) {
    if ((!project || typeof project === 'function') && !this.#stateScopes.getStore()?.active) {
      return Promise.reject(new TypeError('An internal channel selection requires an active channel item operation.'));
    }
    return this.#runWithStates(async db => {
      const selected = await createPostgresChannelItemsQuery(db, query, await this.#channelQueryContext(db, query, user));
      let transferred = false, failed = false, failure: unknown, hydratedCount = 0;
      try {
        // The native repository constructs every selected entity before the
        // first DTO or Latest folder refresh. Validate in bounded pages while
        // keeping the immutable result rows in the owned SQL snapshot.
        for (let offset = 0;; offset += 128) {
          const page = await selected.page({ offset });
          if (!page.rows.length) break;
          const state = await this.load(db, null, { includeUserData: false, includeFolderLinks: true,
            includeLinkGraph: false, baseRows: page.rows });
          try {
            hydratedCount += page.rows.filter(row => state.byId.get(idKey(row.Id))?.NativeType === row.Type).length;
          } finally { await state.dispose({ session: db }); }
        }
        if (typeof project === 'function') {
          const pending = new Set<ReturnType<typeof selected.page>>();
          let active = true, callback: { value: Result } | { failure: unknown };
          const page = (options?: Parameters<typeof selected.page>[0]) => {
            if (!active) return Promise.reject(new Error('Channel item selection is closed.'));
            const task = selected.page(options); pending.add(task);
            void task.finally(() => pending.delete(task)).catch(() => {});
            return task;
          };
          try { callback = { value: await project(Object.freeze({ total: selected.total ?? hydratedCount, startIndex: selected.startIndex, page })) }; }
          catch (failure) { callback = { failure }; }
          active = false;
          // A callback may return or fail while an already admitted page still
          // owns its query/decoder. Drain it before dropping the SQL snapshot.
          const pageFailures = (await Promise.allSettled([...pending])).filter(result => result.status === 'rejected').map(result => result.reason);
          if ('failure' in callback) throw libraryScopeFailure([callback.failure, ...pageFailures], 'Channel selection consumer failed.');
          if (pageFailures.length) throw libraryScopeFailure(pageFailures, 'Channel selection consumer failed.');
          return callback.value;
        }
        if (!project) {
          const result: ChannelFolderSelection = Object.freeze({ total: selected.total, startIndex: selected.startIndex, close: selected.close,
            page: async options => {
              const page = await selected.page(options);
              return { ...page, rows: page.rows.flatMap(row => {
                try { return [{ Id: row.Id, IsTypedFolder: nativeItemDescriptor(row.Type).family === 'folder' }]; }
                catch (error) { if (error instanceof TypeError) return []; throw error; }
              }), endOfSelection: page.rows.length === 0 };
            } });
          transferred = true;
          return result;
        }
        const options = dtoOptions({ fields: query.Fields ?? [] }), Items: ItemDto[] = [];
        if (user && readerPolicy(user).AllowedTags?.length) options.fields.add('tags');
        for (let offset = 0;; offset += 128) {
          const page = await selected.page({ offset });
          if (!page.rows.length) break;
          const graph = await loadPostgresItemGraph(db, page.rows.map(row => row.Id));
          const frozen = new Map(page.rows.map(row => [idKey(row.Id), row]));
          const state = await this.load(db, user, { baseRows: [
            ...graph.filter(row => !frozen.has(idKey(row.Id))), ...page.rows,
          ] });
          try {
            const items = page.rows.map(row => state.byId.get(idKey(row.Id))).filter(hasItem);
            const visible = [];
            for (const item of items) if (!user || await this.#postgresStandaloneVisible(db, item, user, state,
              { checkStandaloneParents: false })) visible.push(item);
            if (user) state.folderStats = await this.#folderStats(db,
              visible.filter(item => item.IsFolder).map(item => item.Id), user, state);
            await this.#prefetchPostgresDtos(visible, state, user, options);
            for (const item of visible) Items.push(await projectItem(item, state, user, options, this.options));
          } finally { await state.dispose({ session: db }); }
        }
        return { Items, TotalRecordCount: selected.total ?? hydratedCount, StartIndex: selected.startIndex };
      } catch (error) { failed = true; failure = error; throw error; }
      finally {
        if (!transferred) try { await selected.close(); }
        catch (cleanup) { throw libraryScopeFailure(failed ? [failure, cleanup] : [cleanup], 'Channel selection cleanup failed.'); }
      }
    }, { channelAccess });
  }

  isChannelParentVisible(parent: NativeItemEntity | null | undefined, user: LibraryUser | null | undefined) {
    if (!user || !parent) return Promise.resolve(true);
    return this.#runWithStates(async db => {
      const navigationRows = await loadPostgresNavigationRows(db, parent.Id);
      const state = await this.load(db, user, { includeUserData: false, baseRows: navigationRows });
      const loaded = state.byId.get(idKey(parent.Id)) ?? parent;
      return this.#postgresStandaloneVisible(db, loaded, user, state, { checkStandaloneParents: true });
    });
  }

  deleteStaleChannelItems(query: ChannelItemsQuery, liveIds: readonly string[],
    { user = null, parent, channelId, channelAccess }:
      UserQueryOptions & { parent?: NativeItemEntity | null; channelId?: string; channelAccess?: ChannelAdmission } = {}) {
    const ownerChannelId = nonemptyId(channelId) ? channelId
      : parent?.Type === 'Channel' ? parent.Id : parent?.ChannelId;
    if (!hasStringId(ownerChannelId)) {
      return Promise.reject(libraryError(400, 'Channel stale cleanup requires a channel owner.'));
    }
    const scopedQuery = { ...query, ChannelIds: [ownerChannelId] };
    return this.#runWithStates(async db => {
      const selected = await createPostgresStaleChannelItemQuery(db, scopedQuery, liveIds,
        await this.#channelQueryContext(db, scopedQuery, user));
      let failure;
      try {
        for (let offset = 0;; offset += 128) {
          const page = await selected.page({ offset });
          if (!page.rows.length) break;
          for (const row of page.rows) {
            if (!this.itemCreation) throw new TypeError('Stale channel cleanup requires native item creation.');
            const item = await this.itemCreation.getItemById(row.Id);
            if (item && item.Type !== 'Channel' && item.SourceType === 'Channel' && sameId(item.ChannelId, ownerChannelId)) {
              await this.deleteItem(item, { DeleteFileLocation: false, DeleteFromExternalProvider: false },
                parent, false, channelAccess);
            }
          }
        }
      } catch (error) { failure = error; throw error; }
      finally { await selected.close(failure); }
    }, { channelAccess });
  }

  orderChannelProviders(providers: readonly ChannelProvider[]) {
    return this.#runWithStates(db => orderPostgresChannelProviders(db, providers,
      this.options.localization?.context?.culture ?? 'en-US'));
  }

  bindChannelAccess(item: NativeItemEntity, state: Pick<BaseLibraryState, 'byId'>) {
    bindNativeItemRecordingAccess(item, candidate => this.options.isActiveRecording?.(candidate));
    return bindNativeItemChannelAccess(item, value => this.channels?.enableMediaSourceDisplay(value,
      state.byId.get(idKey(value.ChannelId))) ?? true);
  }

  adoptLiveItem(state: Pick<BaseLibraryState, 'adoptItem' | 'byId'> & {
    dtoRelations: BaseLibraryState['dtoRelations'] & { liveImageItems?: WeakSet<NativeItemEntity> };
  }, item: NativeItemEntity) {
    state.adoptItem(item); state.byId.set(idKey(item.Id), item); this.bindChannelAccess(item, state);
    (state.dtoRelations.liveImageItems ??= new WeakSet()).add(item);
    return item;
  }

  ensureChannel(provider: ChannelProvider, id: string, { metadata }: { metadata?: ChannelMetadataHost | null } = {}) {
    return this.#runWithStates(async db => {
      const existing = this.itemCreation ? await this.itemCreation.getItemById(id)
        : (await this.#loadPostgresItemState(db, [id], null, { includeUserData: false })).byId.get(idKey(id));
      if (!this.itemCreation || !metadata) throw libraryError(501, 'Channel creation requires the native entity and metadata lifecycle.');
      const metadataPath = this.#metadataRoot();
      const assets = new MetadataImageAssets({ fileSystem: this.options.fileSystem, metadataPath });
      const directoryPath = path.join(metadataPath, 'channels', dtoId(id), 'metadata');
      let item = existing?.Type === 'Channel' ? existing : null, isNew = !item, forceSave = false;
      if (!item) {
        const directory = await assets.createDirectory(directoryPath);
        item = newNativeItemEntity('MediaBrowser.Controller.Channels.Channel');
        Object.assign(item, { Id: nativeGuid(id), Name: provider.name,
          DateCreated: nativeDateFromUnixNanoseconds(directory.birthtimeNs), DateModified: nativeDateFromUnixNanoseconds(directory.mtimeNs) });
      }
      if (typeof item.Path !== 'string' || ordinalIgnoreCaseKey(item.Path) !== ordinalIgnoreCaseKey(directoryPath)) isNew = true;
      if (!sameId(item.ChannelId, id) || nonemptyId(item.ParentId)) forceSave = true;
      const ratings: Readonly<Record<string, string | undefined>> = { Adult: 'XXX', UsR: 'R', UsPG13: 'PG-13', UsPG: 'PG', 4: 'XXX', 3: 'R', 2: 'PG-13', 1: 'PG' };
      Object.assign(item, { Path: directoryPath, ChannelId: nativeGuid(id), ParentId: EMPTY_ID,
        OfficialRating: ratings[String(provider.parentalRating)] ?? null,
        Overview: provider.description ?? null });
      if (!clrTrim(item.Name ?? '')) item.Name = provider.name;
      if (isNew) {
        const loaded = await metadata.loadContext(item.Id, { draft: item });
        try { onMetadataChanged(item, await loaded.parentalRating(item)); }
        finally { await loaded.dispose(); }
        await this.itemCreation.createItems([item], null, { creationIntent: 'library-save' });
      }
      await metadata.refreshLiveItem(item, { MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', ForceSave: !isNew && forceSave });
      return item;
    });
  }

  readChannelCatalog(query: ChannelCatalogQuery, operation: ChannelCatalogOperation & { internal: true }): Promise<ChannelList<NativeItemEntity>>;
  readChannelCatalog(query: ChannelCatalogQuery, operation: ChannelCatalogOperation): Promise<ChannelList<NativeItemEntity | ItemDto>>;
  readChannelCatalog(query: ChannelCatalogQuery, { providers, user, ensureEntity, markers, isEnabledFor, internal = false }: ChannelCatalogOperation): Promise<ChannelList<NativeItemEntity | ItemDto>> {
    return this.#runWithStates(async db => {
      const linkedChildren = this.options.linkedChildren;
      if (!linkedChildren) throw new TypeError('The channel catalogue requires linked child storage.');
      const cohort = await createNativeItemCohort({ linkedChildren,
        resolveLiveItem: id => this.itemCreation?.getCachedItemById(id) });
      let catalog: Awaited<ReturnType<typeof createPostgresChannelCatalog>> | undefined, failure: unknown;
      try {
        catalog = await createPostgresChannelCatalog(db, { culture: this.options.localization?.context?.culture ?? 'en-US' });
        let entries: Array<Parameters<typeof catalog.append>[0][number]> = [], ordinal = 0;
        for (const provider of providers) {
          const item = await ensureEntity(provider);
          entries.push({ Id: item.Id, SortName: item.SortName, ordinal: ++ordinal, slot: await cohort.captureSlot(item), recordings: null, latest: null, deletion: null });
          if (entries.length === 128) { await catalog.append(entries); entries = []; }
        }
        if (entries.length) await catalog.append(entries);
        // Every missing provider root is now persisted. Capability evaluation
        // follows the live SortName order, before favorite/user predicates.
        const previous: Partial<ChannelCatalogQuery> = {};
        for (const [queryKey, column] of [['IsRecordingsFolder', 'recordings'], ['SupportsLatestItems', 'latest'], ['SupportsMediaDeletion', 'deletion']] as const) {
          if (query[queryKey] == null) continue;
          for (let offset = 0;; offset += 128) {
            const candidates = await catalog.markerCandidates(previous, offset); if (!candidates.length) break;
            const decisions = [];
            for (const candidate of candidates) decisions.push({ ordinal: candidate.ordinal,
              value: await cohort.withSlot(candidate.slot, item => markers(item, queryKey)) });
            await catalog.setMarker(column, decisions);
          }
          previous[queryKey] = query[queryKey];
        }
        // Capability filters precede favorite and visibility predicates. An
        // empty source must not hydrate an unrelated user-root catalogue.
        if (await catalog.markerCount(query) === 0) {
          const { startIndex } = channelCatalogRange(query, 0);
          return { Items: [], TotalRecordCount: 0, StartIndex: startIndex };
        }
        // Native GetUserData throws only for a surviving favorite candidate.
        if (query.IsFavorite != null && !user) {
          throw libraryError(400, "Value cannot be null. (Parameter 'user')");
        }
        const navigationRows = await loadPostgresNavigationRows(db);
        const navigation = await this.load(db, user, { baseRows: navigationRows, includeUserData: false });
        const { topParentIds: _top, libraryTopParentIds: _libraries, ...visibility } = await this.#postgresVisibility(navigation, user) ?? {};
        const access: Parameters<typeof catalog.seal>[1] = { userId: user?.Id, channelPolicy: user?.Policy,
          visibility: user ? { ...visibility, itemMode: 'standalone', scopeTopParentAccess: false } : undefined };
        await catalog.seal(query.IsFavorite != null && !user ? { ...query, IsFavorite: undefined } : query, access);
        if (user) for (let offset = 0;; offset += 128) {
          const candidates = await catalog.enabledCandidates(offset); if (!candidates.length) break;
          const enabled = [];
          for (const candidate of candidates) enabled.push({ ordinal: candidate.ordinal,
            enabled: await cohort.withSlot(candidate.slot, item => isEnabledFor(item, user)) });
          await catalog.setEnabled(enabled);
        }
        const selected = await catalog.select(query, access), Items: (NativeItemEntity | ItemDto)[] = [];
        for (let offset = 0;; offset += 128) {
          const page = await selected.page(offset); if (!page.length) break;
          const state = await this.#loadPostgresItemState(db, page.map(entry => entry.Id), user, { navigationRows });
          try {
            const items: NativeItemEntity[] = [];
            for (const entry of page) await cohort.withSlot(entry.slot, item => {
              items.push(this.adoptLiveItem(state, item));
            });
            if (internal) for (const item of items) Items.push(this.#rememberRecord(item));
            else { const options = dtoOptions({}, true); await this.#prefetchPostgresDtos(items, state, user, options);
              for (const item of items) if (!user || await this.#postgresStandaloneVisible(db, item, user, state, { checkStandaloneParents: false })) Items.push(await projectItem(item, state, user, options, this.options)); }
          } finally { await state.dispose({ session: db }); }
        }
        return { Items, TotalRecordCount: selected.total, StartIndex: selected.startIndex };
      } catch (error) { failure = error; throw error; }
      finally { try { await catalog?.close(failure); } finally { await cohort.release(); } }
    });
  }

  readChannelFeatures<Result>(project: (item: NativeItemEntity | null | undefined) => Result | PromiseLike<Result>): Promise<readonly Result[]> {
    return this.#runWithStates(async db => {
      const query = await createPostgresChannelFeatureQuery(db), result: Result[] = []; let failure: unknown;
      try {
        for (let offset = 0;; offset += 128) {
          const ids = await query.page(offset); if (!ids.length) return result;
          const state = await this.#loadPostgresItemState(db, ids, null, { includeUserData: false });
          try {
            for (const id of ids) {
              const item = this.itemCreation ? await this.itemCreation.getItemById(id) : state.byId.get(idKey(id));
              result.push(await project(item?.Type === 'Channel' ? item : null));
            }
          } finally { await state.dispose({ session: db }); }
        }
      } catch (error) { failure = error; throw error; }
      finally { await query.close(failure); }
    });
  }

  queryProviderItemsBatch(selection: ProviderItemsBatchSelection) {
    return queryProviderItemsBatch(this.store, this, selection);
  }

  queryProviderSeriesMaintenanceBatch(selection: ProviderSeriesMaintenanceSelection) {
    return queryProviderSeriesMaintenanceBatch(this.store, this, selection);
  }

  async countSeasonEpisodes(season: NativeItemEntity, { physicalSeriesId }: { physicalSeriesId?: string | null } = {}): Promise<bigint> {
    const children = createMetadataChildren({
      store: this.store,
      library: this,
      linkedChildren: this.options.linkedChildren,
      configuration: this.options.configuration,
      libraryOptions: this.options.libraryOptions,
    });
    const episodes = await children.seasonEpisodes(season, { physicalSeriesId });
    try { return await episodes.count(); }
    finally { await episodes.close(); }
  }
}
