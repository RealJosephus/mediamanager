import type { PostgresRow } from './postgres-contracts.js';
import type { EmbyFormatKey } from './postgres-media-facets.js';

type ItemQueryFlag = 'islocked' | 'isseries' | 'isfolder' | 'ismovie' | 'isairing' | 'hasaired'
  | 'hasdeadparentid' | 'isdeadgenre' | 'isdeadstudio' | 'hasoverview' | 'hasimdbid' | 'hastmdbid'
  | 'hastvdbid' | 'isfavorite' | 'likes' | 'favoriteorlikes' | 'isresumable' | 'ismissing' | 'is3d'
  | 'hassubtitles' | 'haslyrics' | 'isduplicate' | 'enabletotalrecordcount' | 'enableimages' | 'enableuserdata' | 'recursive'
  | 'collapseboxsetitems' | 'isplayed' | 'isunaired' | 'isplaceholder' | 'issports' | 'isnews' | 'iskids'
  | 'ishd' | 'is4k' | 'hasofficialrating' | 'hasparentalrating' | 'hasthemesong' | 'hasthemevideo'
  | 'hasspecialfeature' | 'hastrailer' | 'wassearched' | 'canedititems' | 'groupprogramsbyseries' | 'isneworpremiere';

type ItemQueryList = EmbyFormatKey | 'ids' | 'listitemids' | 'tagids' | 'excludeitemids' | 'includeitemtypes' | 'excludeitemtypes' | 'mediatypes'
  | 'channelids' | 'albumids' | 'audiolanguages' | 'subtitlelanguages' | 'fields'
  | 'officialratings' | 'personids' | 'persontypes' | 'artistids' | 'artistcleannames' | 'albumartistids'
  | 'contributingartistids' | 'excludeartistids' | 'genreids' | 'studioids' | 'studionames' | 'studiocleannames';

type ItemQueryNumber = 'indexnumber' | 'parentindexnumber' | 'mincommunityrating' | 'mincriticrating'
  | 'minwidth' | 'minheight' | 'maxwidth' | 'maxheight' | 'startindex' | 'limit' | 'imagetypelimit' | 'minindexnumber';

type ItemQueryText = 'minstartdate' | 'maxstartdate' | 'minenddate' | 'maxenddate' | 'externalseriesid' | 'name'
  | 'minpremieredate' | 'maxpremieredate' | 'mindatelastsaved' | 'mindatelastsavedforuser'
  | 'namestartswith' | 'namestartswithorgreater' | 'namelessthan' | 'searchterm' | 'parentid' | 'userid'
  | 'person' | 'adjacentto' | 'artiststartswithorgreater' | 'albumartiststartswithorgreater';

type ItemQueryEnumList = 'sortby' | 'sortorder' | 'years' | 'seriesstatuses' | 'imagetypes' | 'enableimagetypes'
  | 'locationtypes' | 'excludelocationtypes' | 'videotypes' | 'filters';

export type PostgresItemQuery = Partial<Record<ItemQueryFlag, boolean>> &
  Partial<Record<ItemQueryList, readonly string[] | null>> & Partial<Record<ItemQueryNumber, number>> &
  Partial<Record<'genres' | 'tags', readonly (string | null)[] | null>> &
  Partial<Record<ItemQueryText, string | null>> & Partial<Record<ItemQueryEnumList, readonly (string | number)[] | null>> &
  Partial<Record<'minparentalrating' | 'maxparentalrating', { score: number; subScore?: number | null } | null>>;

export interface ItemQueryScope {
  ids?: readonly string[] | null;
  parentId?: string | null;
  parentIds?: readonly string[] | null;
  parentOrAncestorId?: string | null;
  parentOrLinkedId?: string | null;
  childParentId?: string | null;
  childParentIds?: readonly string[] | null;
  ancestorId?: string | null;
  ancestorIds?: readonly string[] | null;
  topParentIds?: readonly string[] | null;
  linkedParentId?: string | null;
  linkedParentIds?: readonly string[] | null;
  linkedChildAncestorIds?: readonly string[] | null;
  linkedTopParentIds?: readonly string[] | null;
  seriesPresentationKey?: string | null;
  seriesPresentationKeys?: readonly string[] | null;
  specialSeason?: boolean;
  boxSetRepositoryId?: string | null;
  sourceChildren?: readonly (Pick<DtoChildCountRequest, 'key' | 'parentIds'>)[] | null;
}

export interface ItemQuerySql {
  readonly text: string;
  readonly values: readonly unknown[];
}

export interface ItemPagePlan extends ItemQuerySql {
  readonly startIndex: number;
  readonly limit?: number;
}

interface RatingFolder {
  id: string;
  type: string;
  path?: string | null;
  preferredCountry?: string | null;
  libraryCountry?: string | null;
  tags?: readonly string[];
  physicalLocations?: readonly (string | null)[] | null;
}
export type ItemRatingContext = {
  defaultCountry?: string | null;
  collectionOptions?: readonly { id: string; country?: string | null }[];
} & ({ folders: readonly RatingFolder[]; foldersPlan?: undefined } | { folders?: undefined; foldersPlan: ItemQuerySql });

interface RootFolder {
  Id: string;
  Path: string | null;
  PhysicalLocations: readonly (string | null)[] | null;
}
export interface ItemVisibility {
  topParentIds?: readonly string[] | null;
  libraryTopParentIds?: readonly string[] | null;
  ratingContext?: ItemRatingContext | null;
  blockedTags?: readonly string[] | null;
  allowedTags?: readonly string[] | null;
  maxRating?: number | null;
  maxSubRating?: number | null;
  blockUnratedTypes?: readonly (string | number)[] | null;
  boxSetStandalone?: boolean;
  boxSetTopParentExempt?: boolean;
  boxSetChildRatingMode?: 'repository' | 'memory' | 'both' | null;
  boxSetRootLookup?: 'folders' | 'children';
  boxSetUserRootIds?: readonly string[];
  boxSetRootFolders?: readonly RootFolder[];
  boxSetRootFoldersPlan?: ItemQuerySql;
  boxSetPathExpansion?: { appDataPath: string; metadataPath: string };
  itemMode?: 'repository' | 'standalone' | null;
  scopeTopParentAccess?: boolean | null;
}

export interface ItemSortConfiguration {
  MetadataCountryCode?: string | null;
  SortRemoveWords?: readonly string[] | null;
  SortRemoveCharacters?: readonly string[] | null;
  SortReplaceCharacters?: readonly string[] | null;
}
interface NativeVisibilityProjection {
  Id: string;
  OfficialRating: string | null;
  CustomRating: string | null;
  LibraryFolderIds: readonly string[] | null;
}
interface PlaylistSharing {
  userId?: string | null;
  dataPath?: string | null;
  alternateDataPaths?: readonly string[];
  programDataPath?: string | null;
  metadataPath?: string | null;
}

export interface ItemQueryOptions {
  /** Apply per-station tuning preferences before counting or paging a guide query. */
  liveTvSelection?: {
    schema: string; key: 'Id' | 'ChannelId' | 'TvItem'; orderIndex?: number;
    /** A search with an account must resolve its own TV view. Null denies only TV results. */
    searchView?: string | null;
  };
  scope?: ItemQueryScope;
  userId?: string | null;
  includeOwnedItems?: boolean;
  includeAlternateVersions?: boolean;
  includePlaceholderRows?: boolean;
  countByType?: boolean;
  groupByPresentationKey?: boolean;
  includeOrdinal?: boolean;
  /** A containing query owns the total and reads only this selection's rows. */
  omitTotal?: boolean;
  nameAccessTypes?: readonly string[];
  requireRelatedNameAccess?: boolean;
  searchScores?: readonly { id: string; score: number }[] | null;
  excludedSearchRoots?: readonly string[];
  /** Stable shuffle across pages of one server-defined home section. */
  randomSeed?: number;
  searchCollation?: { schema: string; name: string } | null;
  resumableMode?: 'repository' | 'memory';
  excludeVersionFamilyIds?: readonly unknown[];
  collapseTypes?: readonly string[] | null;
  collapseMode?: 'repository' | 'memory';
  collapseCollectionPath?: string | null;
  memorySortConfiguration?: ItemSortConfiguration;
  memoryRatingContext?: ItemRatingContext | null;
  memoryPresort?: string | null;
  memorySourceOrder?: 'stored-sort-name' | 'occurrence' | null;
  memoryFolderPlayback?: boolean;
  repositoryFolderPlayback?: boolean;
  memoryUserViewFilter?: boolean;
  nativeItemsPlan?: (ItemQuerySql & { repository?: ItemQuerySql }) | null;
  /** Visible linked occurrences for Folder.GetChildren's first-position order. */
  playlistMembers?: ItemQuerySql | null;
  itemIdsPlan?: ItemQuerySql | null;
  projectedType?: { from: string; to: string; ids: ItemQuerySql };
  genreIdsPlan?: (ItemQuerySql & { emptyMatchesAll: boolean }) | null;
  playedFolderScope?: ({ played: true; displayMissingEpisodes: boolean; now: string }
    | { played: false; displayMissingEpisodes: boolean; now?: string }) | null;
  playlistSharing?: PlaylistSharing | null;
  canManageCollections?: boolean;
  nativeVisibilityProjections?: readonly NativeVisibilityProjection[] | null;
  visibility?: ItemVisibility | null;
  signal?: AbortSignal;
}

export type ItemCountRow = { TotalRecordCount?: bigint | number | string | null };
export type ItemSelectionRow = ItemCountRow & PostgresRow & {
  Id?: Uint8Array | null; __SlotKey?: string | null; __Projection?: string | null;
};
export interface ItemPageOptions<Row extends ItemCountRow = ItemSelectionRow> extends ItemQueryOptions {
  countByType?: false;
  validateSelection?: (row: Row | undefined) => void;
}
export interface DtoChildCountRequest {
  key: string;
  parentIds: readonly string[];
  linkEligible: boolean;
}

export interface NativeItemRow {
  Id: string;
  Album: string | null;
  AlbumArtists: string | null;
  Artists: string | null;
  Audio: number | null;
  ChannelId: string | null;
  CleanName: string | null;
  CommunityRating: number | null;
  CriticRating: number | null;
  CustomRating: string | null;
  Data: string | null;
  DateCreated: string | null;
  DateLastMediaAdded: string | null;
  DateLastRefreshed: string | null;
  DateLastSaved: string | null;
  DateModified: string | null;
  EndDate: string | null;
  EpisodeTitle: string | null;
  ExternalId: string | null;
  ExternalSeriesId: string | null;
  ExternalServiceId: string | null;
  ExtraType: number | null;
  ForcedSortName: string | null;
  Genres: string | null;
  Height: number | null;
  IndexNumber: number | null;
  InheritedParentalRatingSubValue: number | null;
  InheritedParentalRatingValue: number | null;
  IsFolder: boolean;
  IsInMixedFolder: boolean;
  IsLocked: boolean;
  IsMovie: boolean;
  IsRepeat: boolean;
  IsSeries: boolean;
  IsVirtualItem: boolean;
  LUFS: number | null;
  MediaType: string | null;
  Name: string | null;
  NormalizationGain: number | null;
  OfficialRating: string | null;
  OriginalLanguage: string | null;
  OriginalTitle: string | null;
  Overview: string | null;
  OwnerId: string | null;
  ParentId: string | null;
  ParentIndexNumber: number | null;
  Path: string | null;
  PreferredMetadataCountryCode: string | null;
  PreferredMetadataLanguage: string | null;
  PremiereDate: string | null;
  PresentationUniqueKey: string | null;
  PrimaryVersionId: string | null;
  ProductionLocations: string | null;
  ProductionYear: number | null;
  RunTimeTicks: bigint | null;
  SeasonId: string | null;
  SeasonName: string | null;
  SeriesId: string | null;
  SeriesName: string | null;
  SeriesPresentationUniqueKey: string | null;
  ShowId: string | null;
  Size: bigint | null;
  SortName: string | null;
  StartDate: string | null;
  Studios: string | null;
  Tagline: string | null;
  Tags: string | null;
  TopParentId: string | null;
  TotalBitrate: number | null;
  Type: string;
  UnratedType: string | null;
  Width: number | null;
}

declare module './postgres-contracts.js' {
  interface PostgresRuntimeTables {
    BaseItems: NativeItemRow;
  }
}
