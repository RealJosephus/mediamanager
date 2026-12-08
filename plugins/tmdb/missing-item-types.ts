import type { CohortLinkStore } from '@mediamanager/plugin-sdk/library/native-item-cohort';
import type { TmdbFields } from './remote.js';
import type { TmdbLogger } from './provider-types.js';

type Awaitable<T> = T | PromiseLike<T>;
export type TmdbTime = string | number | Date;

export interface TmdbNativeImage {
  Type?: string | number | null;
}

export interface TmdbNativeItem {
  Id: string;
  Type?: string;
  ProviderIds?: Readonly<Record<string, unknown>> | null;
  IsVirtualItem?: boolean;
  IsFileProtocol?: boolean | null;
  IndexNumber?: number | null;
  IndexNumberEnd?: number | null;
  ParentIndexNumber?: number | null;
  ForcedSortName?: string | null;
  PremiereDate?: TmdbTime | null;
  ProductionYear?: number | null;
  Name?: unknown;
  Overview?: unknown;
  ParentId?: string | null;
  SeasonId?: string | null;
  SeasonName?: unknown;
  SeriesName?: unknown;
  PresentationUniqueKey?: string | null;
  Path?: string | null;
  ImageInfos?: readonly TmdbNativeImage[] | null;
  Children?: readonly TmdbNativeItem[] | null;
  MetadataLanguage?: string | null;
  MetadataCountryCode?: string | null;
}

export interface TmdbNamingContext {
  parent?: TmdbNativeItem | null;
  series?: { DisplayOrder?: string | null } | null;
  season?: Pick<TmdbNativeItem, 'IndexNumber'> | null;
  resolveSeries?(item: TmdbNativeItem): TmdbNamingContext['series'];
  resolveSeason?(item: TmdbNativeItem): TmdbNamingContext['season'];
}

export type TmdbLinkedChildren = CohortLinkStore;

export interface TmdbChildSequence {
  pages(): AsyncIterable<readonly TmdbNativeItem[]>;
  withItemAtOrdinal<T>(ordinal: bigint, operation: (item: TmdbNativeItem) => Awaitable<T>): Awaitable<T>;
}

export interface TmdbSeriesState {
  linkedChildren: TmdbLinkedChildren;
  presentationUniqueKey: string | null;
  getNewItemId(path: string, type: string): string;
  recursive(): Awaitable<TmdbChildSequence>;
  contextFor(item: TmdbNativeItem): Awaitable<TmdbNamingContext>;
  close(): Awaitable<unknown>;
}

export interface TmdbPruningLifecycle {
  load(series: TmdbNativeItem): Awaitable<TmdbSeriesState>;
  remove(item: TmdbNativeItem): Awaitable<unknown>;
}

export interface TmdbActiveLifecycle extends TmdbPruningLifecycle {
  logger?: TmdbLogger;
  utcToday(): TmdbTime;
  update(item: TmdbNativeItem, reason: number, signal: AbortSignal | undefined, state: TmdbSeriesState): Awaitable<unknown>;
  createSeason(series: TmdbNativeItem, number: number, name: unknown, state: TmdbSeriesState,
    signal?: AbortSignal): Awaitable<TmdbNativeItem>;
  createEpisode(series: TmdbNativeItem, season: TmdbNativeItem, remote: TmdbFields, episodeNumber: number,
    premiere: string | null, state: TmdbSeriesState): Awaitable<TmdbNativeItem>;
  saveStill(item: TmdbNativeItem, url: string, signal?: AbortSignal): Awaitable<boolean>;
  withItem<T>(item: TmdbNativeItem, operation: (item: TmdbNativeItem) => Awaitable<T>): Awaitable<T>;
}

export type TmdbMissingLifecycle = TmdbPruningLifecycle & Partial<TmdbActiveLifecycle>;
