import type { PluginChildSequence, PluginLifecycleItem, PluginSeriesLifecycleCapability, PluginSeriesNamingContext,
  PluginSeriesState } from '@mediamanager/plugin-sdk/plugin-context';
import type { TmdbFields } from './remote.js';
import type { TmdbLogger } from './provider-types.js';

type Awaitable<T> = T | PromiseLike<T>;
export type TmdbTime = string | number | Date;

export type TmdbNativeItem = PluginLifecycleItem;
export type TmdbNativeImage = NonNullable<PluginLifecycleItem['ImageInfos']>[number];
export type TmdbNamingContext = PluginSeriesNamingContext;
export type TmdbChildSequence = PluginChildSequence;
export type TmdbSeriesState = PluginSeriesState;
export type TmdbPruningLifecycle = PluginSeriesLifecycleCapability;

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
