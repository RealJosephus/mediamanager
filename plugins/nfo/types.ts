import type { UserDataItem } from '@mediamanager/plugin-sdk/sessions/user-data-contracts';
import type { StorageTimestamp } from '@mediamanager/plugin-sdk/storage/contracts';
import type { NfoPathItem } from './paths.js';

export type NfoUserDataItem = Omit<UserDataItem, 'Id'> & { Id?: string | null };

export type NfoItem = NfoUserDataItem & NfoPathItem & {
  OriginalTitle?: string | null;
  OriginalLanguage?: string | null;
  SortName?: string | null;
  ForcedSortName?: string | null;
  Overview?: string | null;
  PreferredMetadataLanguage?: string | null;
  PreferredMetadataCountryCode?: string | null;
  Tagline?: string | null;
  OfficialRating?: string | null;
  CustomRating?: string | null;
  IndexNumberEnd?: number | null;
  AirsBeforeEpisodeNumber?: number | null;
  AirsBeforeSeasonNumber?: number | null;
  AirsAfterSeasonNumber?: number | null;
  AiredSeasonNumber?: number | null;
  SeriesName?: string | null;
  TmdbCollectionName?: string | null;
  Artists?: string[] | null;
  AirTime?: string | null;
  AirDays?: readonly (string | number)[] | null;
  Status?: string | number | null;
  IsLocked?: boolean;
  LockedFields?: (string | number)[] | null;
  ProductionLocations?: string[] | null;
  AspectRatio?: string | null;
  DisplayOrder?: string | null;
  Studios?: string[] | null;
  Genres?: string[] | null;
  Tags?: string[] | null;
  ProductionYear?: number | null;
  CriticRating?: number | null;
  CommunityRating?: number | null;
  PremiereDate?: StorageTimestamp | null;
  EndDate?: StorageTimestamp | null;
  DateCreated?: StorageTimestamp | null;
  DateLastSaved?: StorageTimestamp | null;
  RemoteTrailers?: { Url: string }[] | null;
  Width?: number | null;
  Height?: number | null;
  Video3DFormat?: string | number | null;
  HasSubtitles?: boolean;
  SupportsLocalMetadata?: boolean | null;
  IsFileProtocol?: boolean | null;
};

export interface NfoPerson {
  Name?: string | null;
  Type?: string | number | null;
  Role?: string | null;
  SortOrder?: number | null;
  ImagePath?: string | null;
  ImageUrl?: string | null;
  ProviderIds?: Readonly<Record<string, string>> | null;
}

export interface NfoImageReference {
  Url: string;
  Type: string;
}

export type NfoUserDataImport = { item: NfoUserDataItem } & (
  | { field: 'Played'; value: boolean }
  | { field: 'PlayCount'; value: number }
  | { field: 'LastPlayedDate'; value: string }
);

export interface NfoParseResult {
  HasMetadata: true;
  Item: NfoItem;
  People: NfoPerson[];
  Images: { Type: string }[];
  RemoteImages: NfoImageReference[];
  LocalImageCandidates: NfoImageReference[];
  UserDataImports: NfoUserDataImport[];
  UserDataImportsApplied?: true;
  UserDataImportsAppliedCount?: number;
  ParseWarning?: string;
}
