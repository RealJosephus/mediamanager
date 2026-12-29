import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresRuntimeTables } from '../database/postgres-contracts.js';
import type { PersistedPersonRow } from '../database/postgres-persistence-query.js';
import type { ItemSortConfiguration } from '../database/postgres-item-query-contracts.js';
import type { NativeImageRow } from '../database/native-relation-order.js';
import type { ImageAssetFileSystem, MetadataImageAssets } from '../metadata/image-assets.js';
import type { UserDataDto, UserDataState } from '../sessions/user-data-contracts.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { StorageTimestamp } from '../storage/contracts.js';
import type { TrickplayInfoRow } from '../playback/trickplay.js';
import type { NativeMediaAttachment } from '../playback/live-stream-info.js';
import type { ItemImageTags } from './dto-inherited-images.js';
import type { LibraryIdentityOptions } from './identity.js';
import type { MediaStreamProjection, StreamProjectionOptions } from './media-streams.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { LiveTvTimer } from './live-tv-state.js';
import type { PathSubstitution } from './path-substitution.js';
import type { projectExternalUrls } from './external-urls.js';
import type { queryPostgresOwnedExtraCounts } from './postgres-owned-media-query.js';

type ValueOrTask<Value> = Value | PromiseLike<Value>;
type OptionalText = string | null | undefined;
type TextList = readonly (string | null)[];
type ScalarEnum = string | number;
type ExtraCounts = Awaited<ReturnType<typeof queryPostgresOwnedExtraCounts>> extends ReadonlyMap<string, infer Value> ? Value : never;
type ItemFlags = 'IsRepeat' | 'IsMovie' | 'IsSeries' | 'IsSports' | 'IsLive' | 'IsNews' | 'IsKids' | 'IsPremiere'
  | 'IsPlaceHolder' | 'IsLocked' | 'HasSubtitles' | 'IsHD' | 'IsRoot' | 'IsAccessedByName' | 'IsVirtualItem'
  | 'IsShortcut' | 'EnableMediaSourceDisplay' | 'EnableRememberingTrackSelections' | 'SupportsUserDataFromChildren';
type ItemDates = 'DateCreated' | 'DateModified' | 'DateLastMediaAdded' | 'StartDate' | 'EndDate';
type ItemText = 'Container' | 'MediaType' | 'OfficialRating' | 'OriginalLanguage' | 'EpisodeTitle' | 'Number'
  | 'Overview' | 'OriginalTitle' | 'CustomRating' | 'Tagline' | 'PreferredMetadataLanguage' | 'PreferredMetadataCountryCode'
  | 'Album' | 'AlbumArtist' | 'ShortcutPath' | 'AspectRatio' | 'AirTime' | 'CameraMake' | 'CameraModel' | 'Software'
  | 'DisplayParentId' | 'OwnerUserId' | 'PrimaryVersionId' | 'DisplayOrder';
type ItemNumbers = 'IndexNumberEnd' | 'CommunityRating' | 'CriticRating' | 'LUFS' | 'NormalizationGain'
  | 'Width' | 'Height' | 'TotalBitrate' | 'AirsBeforeSeasonNumber' | 'AirsAfterSeasonNumber' | 'AirsBeforeEpisodeNumber'
  | 'ExposureTime' | 'FocalLength' | 'Aperture' | 'ShutterSpeed' | 'Latitude' | 'Longitude' | 'Altitude' | 'IsoSpeedRating';
type ItemEnums = 'Audio' | 'LocationType' | 'ChannelType' | 'SourceType' | 'VideoType' | 'IsoType' | 'Video3DFormat'
  | 'ExtraType' | 'Timestamp' | 'Status' | 'CollectionType' | 'ViewType' | 'Orientation';

export interface DtoItem extends NativeItemEntity, Partial<Record<ItemFlags, boolean>>,
  Partial<Record<ItemDates | ItemText, string | null>>, Partial<Record<ItemNumbers, number | null>>,
  Partial<Record<ItemEnums, ScalarEnum | null>> {
  RunTimeTicks?: bigint | number | null;
  Size?: bigint | number | null;
  Artists?: TextList | null;
  AlbumArtists?: TextList | null;
  ProductionLocations?: TextList | null;
  AdditionalParts?: readonly string[] | null;
  RemoteTrailers?: readonly unknown[] | null;
  AirDays?: readonly ScalarEnum[] | null;
  Series?: DtoItem | null;
  VideoType?: string | null;
}

interface AttachmentRow {
  ItemId: string;
  Index: number;
  Codec: string | null;
  CodecTag: string | null;
  Comment: string | null;
  Filename: string | null;
  MimeType: string | null;
}
interface ChapterRow {
  ItemId: string;
  ChapterIndex: number;
  ImageDateModified: string | null;
  ImagePath: string | null;
  Name: string | null;
  StartPositionTicks: bigint;
}
interface MediaSegmentRow {
  Id: string;
  ItemId: string;
  SegmentProviderId: string;
  StartTicks: bigint;
  EndTicks: bigint;
  Type: number;
}
declare module '../database/postgres-contracts.js' {
  interface PostgresRuntimeTables {
    AttachmentStreamInfos: AttachmentRow;
    Chapters: ChapterRow;
    MediaSegments: MediaSegmentRow;
  }
}
export type DtoImageRow = Omit<NativeImageRow, 'Id' | 'Width' | 'Height' | 'Path' | 'DateModified'> & {
  Width?: number | null;
  Height?: number | null;
  Path?: OptionalText;
  DateModified?: StorageTimestamp | null;
};
export interface DtoCacheEntries {
  streamRowsByItem: PostgresRuntimeTables['MediaStreamInfos'][];
  imageRowsByItem: DtoImageRow[];
  attachmentRowsByItem: AttachmentRow[];
  chapterRowsByItem: ChapterRow[];
  segmentRowsByItem: MediaSegmentRow[];
  trickplayRowsByItem: TrickplayInfoRow[];
  metadataFieldRowsByItem: PostgresRuntimeTables['BaseItemMetadataFields'][];
  peopleLinksByItem: PostgresRuntimeTables['PeopleBaseItemMap'][];
  peopleById: PersistedPersonRow;
  dtoOwnedExtraCounts: ExtraCounts;
}
export type DtoRowCaches = { [Cache in keyof DtoCacheEntries]?: Map<string, DtoCacheEntries[Cache]> };
type DtoRelations = DtoRowCaches & {
  liveImageItems?: ReadonlySet<DtoItem> | WeakSet<DtoItem>;
};
type PlayStats = { UnplayedItemCount: number; Played: boolean; PlayedPercentage: number | null; RecursiveItemCount?: number };
type ItemVisibilityOptions = { checkStandaloneParents?: boolean; skipAllowedTags?: boolean; skipRelatedNameCheck?: boolean };
export type DtoUser = Pick<UserSnapshot, 'Id' | 'Policy' | 'Configuration'>;
export interface DtoViewer {
  Id: string;
  Policy?: Partial<UserSnapshot['Policy']> | null;
  Configuration?: Partial<UserSnapshot['Configuration']> | null;
}
export interface DtoState {
  db: PostgresDatabase;
  byId: Map<string, DtoItem>;
  items: DtoItem[];
  links: PostgresRuntimeTables['LinkedChildren'][];
  dtoRelations?: DtoRelations;
  projectedSegmentFlags?: Map<string, boolean>;
  dtoChannelNames?: Map<string, OptionalText>;
  dtoCurrentPrograms?: ReadonlyMap<string, ItemDto | null>;
  dtoProgramRecordingInfo?: ReadonlyMap<string, object>;
  dtoLinkedChildCounts?: ReadonlyMap<string, number>;
  dtoItemCounts?: ReadonlyMap<string, object>;
  dtoImageArtistsBatch?: ReadonlyMap<string, readonly DtoItem[] | undefined>;
  userData?: ReadonlyMap<string, UserDataState>;
  folderStats?: ReadonlyMap<string, PlayStats>;
  linkedChildrenByParent?: Pick<ReadonlyMap<string, unknown>, 'has'>;
  transientUserRoot?: DtoItem | null;
  ancestors(item: DtoItem): readonly DtoItem[];
  children(item: DtoItem): readonly DtoItem[];
  descendants(item: DtoItem): readonly DtoItem[];
  visible(item: DtoItem): boolean;
  isPlayed(item: DtoItem): boolean;
  countableLeaves?(item: DtoItem, options: { mergePresentationKey: boolean }): readonly DtoItem[];
  getChildCount?(item: DtoItem): ValueOrTask<number | undefined>;
  getItemCounts?(item: DtoItem): ValueOrTask<object | undefined | null>;
  getImageArtist?(name: string): ValueOrTask<DtoItem | null | undefined>;
  getDtoArtists?(names: readonly string[]): ValueOrTask<ReadonlyMap<string, readonly DtoItem[] | undefined>>;
  newUserView?(item: DtoItem): boolean;
  channelCanDelete?(item: DtoItem): unknown;
}

export interface ScopedDtoState<State extends DtoState> extends DtoState {
  library: {
    isItemVisible(item: DtoItem, user: DtoViewer, state: State, options?: ItemVisibilityOptions): ValueOrTask<boolean>;
    getCollectionFolders(item: DtoItem, state: State): ValueOrTask<readonly DtoItem[]>;
  };
}

export interface DtoSelection {
  fields: Set<string>;
  enableImages: boolean;
  enableUserData: boolean;
  imageTypeLimit: number;
  imageTypes: readonly string[];
  includeChapterIndex?: boolean;
  addCurrentProgram?: boolean;
  precomputedDeleteFolders?: boolean;
}
export interface ActiveRecordingInfo {
  timer: LiveTvTimer;
  channel: Pick<NativeItemEntity, 'Name' | 'Path' | 'ImageInfos'>;
}

export interface DtoOptions extends Omit<StreamProjectionOptions, 'configuration' | 'expandPath'>,
  Omit<LibraryIdentityOptions, 'configuration'>, NonNullable<Parameters<typeof projectExternalUrls>[2]> {
  serverId?: string;
  owner?: DtoItem | null;
  fileSystem?: ImageAssetFileSystem;
  mediaAssets?: Pick<MetadataImageAssets, 'read'>;
  configuration?: ItemSortConfiguration & NonNullable<LibraryIdentityOptions['configuration']> & {
    UICulture?: string | null;
    PathSubstitutions?: readonly (PathSubstitution | null)[] | null;
  };
  expandPath?(path: string | null): OptionalText;
  readProjectedSegmentFlags?(database: PostgresDatabase, ids: readonly string[]): ValueOrTask<Iterable<readonly [string, boolean]>>;
  filterSourceIds?(database: PostgresDatabase, user: DtoViewer, ids: readonly string[]): ValueOrTask<ReadonlySet<string>>;
  getImageDimensions?(item: DtoItem, image: DtoImageRow): ValueOrTask<{ Width: number; Height: number } | null | undefined>;
  logger?: { error?(error: unknown, detail: string): unknown };
  collectionFolders?(): ValueOrTask<readonly DtoItem[]>;
  isActiveRecording?(item: DtoItem): unknown;
  activeRecordingInfo?(item: DtoItem): ActiveRecordingInfo | undefined;
}

export interface DtoMediaSource {
  Id: string;
  IsRemote?: boolean;
  Path?: OptionalText;
  Protocol?: OptionalText;
  Name?: OptionalText;
  Type?: ScalarEnum | null;
  Container?: OptionalText;
  MediaStreams?: readonly (MediaStreamProjection | null)[] | null;
  MediaAttachments?: readonly (NativeMediaAttachment | null)[] | null;
  Bitrate?: number | null;
  BufferMs?: number | null;
  FallbackMaxStreamingBitrate?: number | null;
  OpenToken?: string | null;
  LiveStreamId?: string | null;
  RequiresOpening?: boolean;
  RequiresClosing?: boolean;
  RequiresLooping?: boolean;
  RequiredHttpHeaders?: Readonly<Record<string, string>> | Map<string, string> | null;
  VideoType?: ScalarEnum | null;
  Video3DFormat?: ScalarEnum | null;
  SupportsTranscoding?: boolean;
  SupportsDirectStream?: boolean;
  DefaultAudioStreamIndex?: number | null;
  DefaultSubtitleStreamIndex?: number | null;
}

type NamedId = { Name: string | null; Id: string };
export interface PersonDto {
  Id: string;
  Name: string;
  Role: string;
  Type: string | number;
  PrimaryImageTag?: string;
  ImageBlurHashes?: ItemImageTags['ImageBlurHashes'];
}
type RelatedProjection = 'ChannelNumber' | 'ChannelType' | 'ChannelPrimaryImageTag' | 'CurrentProgram' | 'DisplayPreferencesId'
  | 'Etag' | 'EpisodeTitle' | 'NormalizationGain' | 'AlbumNormalizationGain' | 'AlbumId' | 'AlbumPrimaryImageTag'
  | 'PartCount' | 'MediaSourceCount' | 'Year' | 'ParentId' | 'SeriesStudio' | 'AirDays'
  | 'Chapters' | 'Trickplay' | 'RemoteTrailers' | 'ExternalUrls' | 'ProviderIds' | 'ProductionLocations' | 'Taglines'
  | 'GenreItems' | 'Artists' | 'ArtistItems' | 'AlbumArtists' | 'Genres' | 'Studios' | 'Tags' | 'People'
  | 'ImageOrientation' | 'CanDownload' | 'CanDelete' | 'PlayAccess' | 'HasLyrics' | 'CumulativeRunTimeTicks' | 'Number';

export interface ItemDto extends ItemImageTags, Partial<Record<ItemFlags | ItemText | ItemNumbers | ItemEnums | ItemDates | RelatedProjection, unknown>> {
  Id: string;
  Type: string;
  TimerId?: string;
  SeriesTimerId?: string;
  CompletionPercentage?: number;
  PlaylistItemId?: string;
  ListItemEntryId?: string;
  TagItems?: { Name: string; Id?: string }[];
  HasThumbnailSet?: boolean;
  SupportsResume?: boolean;
  LockedFields?: (string | number)[];
  CanEditItems?: boolean;
  Name?: OptionalText;
  IsFolder?: boolean;
  ServerId?: string;
  CollectionType?: ScalarEnum;
  ChannelId: string | null;
  ChannelName?: OptionalText;
  IndexNumber?: number | null;
  ParentIndexNumber?: number | null;
  ProductionYear?: number | null;
  RunTimeTicks?: bigint | number | null;
  ImageBlurHashes: NonNullable<ItemImageTags['ImageBlurHashes']>;
  BackdropImageTags?: string[];
  Path?: OptionalText;
  SortName?: OptionalText;
  ForcedSortName?: OptionalText;
  SeriesName?: OptionalText;
  SeasonName?: OptionalText;
  SeriesId?: string | null;
  SeasonId?: string | null;
  PremiereDate?: string;
  PrimaryImageAspectRatio?: number;
  MediaSources?: DtoMediaSource[];
  MediaStreams?: readonly (MediaStreamProjection | null)[];
  UserData?: UserDataDto;
  RecursiveItemCount?: number;
  ChildCount?: number;
  LocalTrailerCount?: number;
  SpecialFeatureCount?: number;
}
export type DtoNamedItem = NamedId;
