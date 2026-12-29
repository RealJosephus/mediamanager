import { failureProperty } from '../core/operation-failure.js';
import type { NativeProviderIds } from '../library/native-item-entity-contracts.js';

export interface UserDataItemIdentity {
  Id?: string | null;
  OwnerId?: string | null;
  ParentId?: string | null;
}

export interface UserDataReference<Item extends UserDataItemIdentity = UserDataItemIdentity> {
  id: string;
  fallbackId?: string | null;
  item?: Item | null;
}

export interface UserDataValues {
  AudioStreamIndex: number | null;
  IsFavorite: boolean;
  LastPlayedDate: string | null;
  Likes: boolean | null;
  PlaybackPositionTicks: bigint;
  PlayCount: number;
  Played: boolean;
  Rating: number | null;
  SubtitleStreamIndex: number | null;
}

export interface UserDataRow extends UserDataValues {
  ItemId: string;
  UserId: string;
  CustomDataKey: string;
  RetentionDate: string | null;
}

export interface UserDataState extends UserDataValues {
  Key: string | undefined;
}

export interface UserDataDto {
  Rating: number | null;
  PlayedPercentage: number | null;
  UnplayedItemCount: number | null;
  PlaybackPositionTicks: bigint;
  PlayCount: number;
  IsFavorite: boolean;
  Likes: boolean | null;
  LastPlayedDate: string | null;
  Played: boolean;
  Key: string | undefined;
  ItemId: string;
}

export interface PlayStateItem {
  Type?: string | null;
  IsFolder?: boolean;
  ExtraType?: string | number | null;
  RunTimeTicks?: bigint | number | null;
  SupportsPlayedStatus?: boolean;
  SupportsPositionTicksResume?: boolean;
}

export interface UserDataItem extends UserDataItemIdentity, PlayStateItem {
  Id: string;
  Path?: string | null;
  SourceType?: string | number | null;
  ExternalId?: string | null;
  IsSeries?: boolean | null;
  EpisodeTitle?: string | null;
  Name?: string | null;
  ParentIndexNumber?: number | null;
  IndexNumber?: number | null;
  Album?: string | null;
  AlbumArtists?: readonly (string | null)[] | null;
  ProviderIds?: NativeProviderIds | Map<string, string | null> | null;
  SeriesId?: string | null;
  Series?: UserDataItem | null;
  PrimaryVersionId?: string | null;
  UserData?: readonly UserDataRow[] | null;
}

export interface UserDataSavedEvent {
  Keys: readonly string[];
  UserData: UserDataState;
  SaveReason: string;
  UserId: string;
  Item: UserDataItem;
  ChangeReferences: readonly UserDataReference<UserDataItem>[] | null;
}

export function isNotFound(error: unknown): boolean {
  return failureProperty(error, 'status') === 404;
}
