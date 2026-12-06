import type { PostgresDatabase } from '../database/postgres.js';
import type { StorageTimestamp } from '../storage/contracts.js';

export type NativeProviderIds = Record<string, string | null>;

export interface NativeItemImage {
  Type?: string | number | null;
  Path?: string | null;
  BlurHash?: string | null;
  Width?: number | null;
  Height?: number | null;
  DateModified?: StorageTimestamp | null;
}

export interface NativeItemEntity extends Record<PropertyKey, unknown> {
  Id: string;
  readonly NativeType: string;
  readonly Type: string;
  readonly IsFolder?: boolean;
  readonly IsHidden?: boolean;
  ParentId: string;
  OwnerId: string;
  ChannelId: string;
  Path: string | null;
  Name?: string | null;
  Overview?: string | null;
  CommunityRating?: number | null;
  CriticRating?: number | null;
  ForcedSortName?: string | null;
  SortName?: string | null;
  DisplayOrder?: string | null;
  IndexNumber?: number | null;
  ParentIndexNumber?: number | null;
  SeriesId?: string | null;
  ExternalId?: string | null;
  SeriesName?: string | null;
  SeasonId?: string | null;
  SeasonName?: string | null;
  ProductionYear: number | null;
  PremiereDate?: string | null;
  DateLastSaved: string;
  PresentationUniqueKey: string | null;
  PhysicalFolderIds?: readonly string[] | null;
  readonly PhysicalLocations?: readonly (string | null)[] | null;
  readonly VirtualChildren?: NativeItemEntity[];
  PrimaryVersionId?: string | null;
  LocalAlternateVersions?: readonly (string | null)[] | null;
  LinkedAlternateVersions?: readonly ({
    ItemId?: string | null;
    Type?: string | number | null;
    Path?: string | null;
    LibraryItemId?: string | null;
  } | null)[] | null;
  ProviderIds: NativeProviderIds | null;
  InheritedParentalRatingValue?: number | null;
  InheritedParentalRatingSubValue?: number | null;
  Genres: readonly (string | null)[];
  Studios: readonly (string | null)[];
  Tags: readonly (string | null)[];
  ImageInfos: readonly NativeItemImage[] | null;
  LinkedChildren?: unknown;
  NativeRepositoryColumns?: Readonly<Record<string, unknown>>;
}

export type NativeDateJsonState = Readonly<{
  value: string;
  kind: 'Utc' | 'Local' | 'Unspecified';
  offsetMinutes: number | null;
}>;
export type NativeLinkPin = Readonly<{
  runtimeId: string; scopeId: string; slotId: string; setId: string; revision: string;
}>;
export type NativeLinkSession = Pick<PostgresDatabase, 'client' | 'connectionSession' | 'dialect' | 'inTransaction'>
  & Partial<Pick<PostgresDatabase, 'discardConnection'>>;
type NativeLinkScope = { session?: NativeLinkSession | null };
export interface NativeItemLinkStore {
  resourceGraph?: NativeResourceGraphContract;
  queueRelease(handle: NativeItemLinkHandle): void;
  pinState(handle: NativeItemLinkHandle, options: NativeLinkScope & { scopeId?: string; slotId?: string }): Promise<NativeLinkPin>;
  restoreState(token: NativeLinkPin | null, options?: NativeLinkScope): Promise<NativeItemLinkHandle>;
  release(handle: NativeItemLinkHandle, options?: NativeLinkScope): Promise<void>;
}
export interface NativeItemLinkHandle {
  readonly store: NativeItemLinkStore;
  retain(): NativeItemLinkHandle;
  observe(listener: (handle: NativeItemLinkHandle) => void): NativeItemLease;
}
export interface NativeItemLease { release(): void }
export interface NativeGraphLease extends NativeItemLease {
  retain(): NativeGraphLease;
  run<Result>(operation: () => Result | PromiseLike<Result>): Promise<Result>;
}
export interface NativeGraphEntity {
  readonly id: symbol;
  retain(): NativeGraphLease;
}
export type NativeGraphEdgeOptions = { slot?: string | symbol | null };
export interface NativeGraphResource {
  readonly id: symbol;
  retain(): NativeGraphLease;
  refresh(): void;
  replaceLinks(children: Iterable<NativeGraphEntity>): Promise<unknown>;
  link(child: NativeGraphEntity, options?: NativeGraphEdgeOptions): NativeItemLease;
  unbind(): void;
}
export interface NativeResourceGraphContract {
  entity(value: object): NativeGraphEntity;
  bind(entity: NativeGraphEntity, callbacks: { detach(): unknown; release(): unknown;
    prepare?(resource: NativeGraphResource): unknown }): Promise<NativeGraphResource>;
}
export interface NativeItemResource {
  retain(): NativeItemLease;
  detached?(): void;
}
export type NativeItemSortValues = { name: unknown; forcedSortName: unknown; sortName: unknown };
export type NativeItemDateState = { value: unknown; json: NativeDateJsonState | null };
export interface CapturedNativeItemState {
  values: Record<string, unknown>;
  hiddenValues: Record<string, unknown>;
  repositoryColumns?: Readonly<Record<string, unknown>>;
  folder: { loaded: boolean; kind: 'null' | 'empty' | 'relation'; token: NativeLinkPin | null } | null;
  date: NativeItemDateState | undefined;
  sorting: NativeItemSortValues;
}
