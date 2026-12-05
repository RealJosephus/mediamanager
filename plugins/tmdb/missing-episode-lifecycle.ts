import { saveMetadataItem } from '@mediamanager/plugin-sdk/metadata/save-item';
import { publishNativeImageInfos, type MetadataImageRow } from '@mediamanager/plugin-sdk/metadata/images';
import { ItemUpdateType } from '@mediamanager/plugin-sdk/metadata/save-manager';
import type { MetadataSaveRegistry } from '@mediamanager/plugin-sdk/metadata/save-manager';
import { copyNativeItemState, newNativeItemEntity } from '@mediamanager/plugin-sdk/library/native-item-entity';
import { createPresentationUniqueKey } from '@mediamanager/plugin-sdk/library/presentation-key';
import { guid, MIN_DATE } from '@mediamanager/plugin-sdk/library/records';
import type { TmdbFields } from './remote.js';
import type { TmdbLogger } from './provider-types.js';
import type { TmdbActiveLifecycle, TmdbLinkedChildren, TmdbNativeItem, TmdbPruningLifecycle,
  TmdbSeriesState, TmdbTime } from './missing-item-types.js';

type Awaitable<T> = T | PromiseLike<T>;
interface TmdbLoadedItem {
  item: TmdbNativeItem;
  context: { images: MetadataImageRow[] };
}
interface TmdbContextLoader {
  linkedChildren: TmdbLinkedChildren;
  withContext<T>(id: string, options: { draft: TmdbNativeItem; includeChildren: false },
    operation: (loaded: TmdbLoadedItem) => Awaitable<T>): Awaitable<T>;
}
interface TmdbItemCreation {
  retainItem(item: TmdbNativeItem): { release(): void };
  createItems(items: TmdbNativeItem[], parent: TmdbNativeItem): Awaitable<unknown>;
  getItemById(id: string): Awaitable<TmdbNativeItem | null | undefined>;
}
interface TmdbSavedItem {
  Item: TmdbNativeItem;
  People: null;
  Images?: MetadataImageRow[];
}
interface TmdbUpdateHost {
  registry?: MetadataSaveRegistry;
  update(loaded: TmdbLoadedItem, result: TmdbSavedItem, reason: number, options?: { signal?: AbortSignal }): Awaitable<unknown>;
}
interface TmdbImageHost {
  saveRemote(loaded: TmdbLoadedItem, images: MetadataImageRow[], image: { Type: 'Primary'; Url: string },
    options: { signal?: AbortSignal }): Awaitable<unknown>;
}
interface TmdbSeasonRefreshOptions {
  MetadataRefreshMode: 'Default';
  ImageRefreshMode: 'Default';
  IsAutomated: true;
  signal?: AbortSignal;
}
export interface TmdbMissingEpisodeHostOptions {
  seriesLifecycle: TmdbPruningLifecycle;
  itemCreation: TmdbItemCreation;
  loadContext: TmdbContextLoader;
  updates: TmdbUpdateHost;
  images: TmdbImageHost;
  refreshSeason(season: TmdbNativeItem, series: TmdbNativeItem, options: TmdbSeasonRefreshOptions): Awaitable<{
    Item?: TmdbNativeItem | null;
  } | null | undefined>;
  logger?: TmdbLogger;
  now?(): TmdbTime;
}

const seasonNativeType = 'MediaBrowser.Controller.Entities.TV.Season';
const episodeNativeType = 'MediaBrowser.Controller.Entities.TV.Episode';

function utcToday(value: TmdbTime) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError('TMDB missing-episode clock returned an invalid date.');
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())).toISOString();
}
function airDateYear(value: unknown) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getFullYear() : null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? ''));
  return match ? Number(match[1]) : null;
}

/**
 * Persistence boundary used only by TMDB's per-Series virtual episode pass.
 * It composes the ordinary TV cleanup, ItemCreationService, repository update
 * and image hosts; no provider-specific row writes are allowed here.
 */
export class TmdbMissingEpisodeLifecycleHost implements TmdbActiveLifecycle {
  declare readonly seriesLifecycle: TmdbPruningLifecycle;
  declare readonly itemCreation: TmdbItemCreation;
  declare readonly loadContext: TmdbContextLoader;
  declare readonly updates: TmdbUpdateHost;
  declare readonly images: TmdbImageHost;
  declare readonly refreshSeason: TmdbMissingEpisodeHostOptions['refreshSeason'];
  declare readonly logger: TmdbLogger;
  declare readonly now: () => TmdbTime;

  constructor({ seriesLifecycle, itemCreation, loadContext, updates, images, refreshSeason,
    logger = { error() {} }, now = () => new Date().toISOString() }: TmdbMissingEpisodeHostOptions) {
    if (!seriesLifecycle || !itemCreation || typeof loadContext !== 'function' || !updates || !images
      || typeof refreshSeason !== 'function') {
      throw new TypeError('TMDB missing episodes require TV, creation, update, image and nested-refresh lifecycles.');
    }
    Object.assign(this, { seriesLifecycle, itemCreation, loadContext, updates, images, refreshSeason, logger, now });
  }

  utcToday() { return utcToday(this.now()); }

  load(series: TmdbNativeItem) { return this.seriesLifecycle.load(series); }

  async withItem<T>(item: TmdbNativeItem, operation: (item: TmdbNativeItem) => Awaitable<T>) {
    const owner = this.itemCreation.retainItem(item);
    try { return await operation(item); }
    finally { owner.release(); await this.loadContext.linkedChildren.flushReleases(); }
  }

  async remove(item: TmdbNativeItem) {
    await this.seriesLifecycle.remove(item);
  }

  async update(item: TmdbNativeItem, reason: number, signal?: AbortSignal, _state?: TmdbSeriesState) {
    return this.loadContext.withContext(item.Id, { draft: item, includeChildren: false }, async loaded => {
      await saveMetadataItem(this.updates, loaded, { Item: loaded.item, People: null }, reason, { signal });
      if (loaded.item !== item) copyNativeItemState(item, loaded.item);
    });
  }

  async createSeason(series: TmdbNativeItem, number: number, name: unknown, state: TmdbSeriesState, signal?: AbortSignal) {
    const season = newNativeItemEntity(seasonNativeType);
    const owner = this.itemCreation.retainItem(season);
    try {
    const timestamp = this.now();
    Object.assign(season, {
      Id: guid(state.getNewItemId(`${guid(series.Id).replaceAll('-', '')}Season${number}`, seasonNativeType)),
      Name: name ?? null,
      IndexNumber: number,
      IsVirtualItem: true,
      ParentId: series.Id,
      SeriesId: series.Id,
      SeriesName: series.Name,
      SeriesPresentationUniqueKey: state.presentationUniqueKey,
      DateCreated: timestamp,
      DateModified: timestamp,
      DateLastRefreshed: MIN_DATE,
      DateLastSaved: MIN_DATE,
      ProviderIds: {},
      LockedFields: [],
    });
    // AddChild/CreateItem does not consume the request token. A later nested
    // refresh failure deliberately leaves this independently committed season.
    await this.itemCreation.createItems([season], series);
    const result = await this.refreshSeason(season, series, {
      MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', IsAutomated: true, signal
    });
    const refreshed = result?.Item ?? await this.itemCreation.getItemById(season.Id) ?? season;
    return refreshed;
    } finally { owner.release(); await this.loadContext.linkedChildren.flushReleases(); }
  }

  async createEpisode(series: TmdbNativeItem, season: TmdbNativeItem, remote: TmdbFields, episodeNumber: number,
    premiereDate: string | null, state: TmdbSeriesState) {
    const seasonNumber = season.IndexNumber ?? 0;
    const episode = newNativeItemEntity(episodeNativeType);
    const owner = this.itemCreation.retainItem(episode);
    try {
    const timestamp = this.now();
    Object.assign(episode, {
      Id: guid(state.getNewItemId(`${guid(series.Id).replaceAll('-', '')}Season${seasonNumber}Episode${episodeNumber}`, episodeNativeType)),
      Name: remote.name ?? null,
      IndexNumber: episodeNumber,
      ParentIndexNumber: seasonNumber,
      IsVirtualItem: true,
      ParentId: season.Id,
      PremiereDate: premiereDate,
      ProductionYear: airDateYear(remote.air_date),
      Overview: remote.overview ?? null,
      SeasonId: season.Id,
      SeasonName: season.Name,
      SeriesId: series.Id,
      SeriesName: series.Name,
      SeriesPresentationUniqueKey: state.presentationUniqueKey,
      DateCreated: timestamp,
      DateModified: timestamp,
      ProviderIds: Number(remote.id) > 0 ? { Tmdb: String(remote.id) } : {},
      LockedFields: [],
    });
    const keyContext = { series, libraryOptions: undefined };
    episode.PresentationUniqueKey = createPresentationUniqueKey(episode, keyContext);
    await this.itemCreation.createItems([episode], season);
    return episode;
    } finally { owner.release(); await this.loadContext.linkedChildren.flushReleases(); }
  }

  async saveStill(item: TmdbNativeItem, url: string, signal?: AbortSignal) {
    return this.loadContext.withContext(item.Id, { draft: item, includeChildren: false }, async loaded => {
      const images = loaded.context.images;
      if (images.some(image => image.Type === 'Primary')) return false;
      await this.images.saveRemote(loaded, images, { Type: 'Primary', Url: url }, { signal });
      publishNativeImageInfos(loaded.item, images);
      await saveMetadataItem(this.updates, loaded, { Item: loaded.item, People: null, Images: images },
        ItemUpdateType.ImageUpdate, { signal });
      if (loaded.item !== item) copyNativeItemState(item, loaded.item);
      return true;
    });
  }
}
