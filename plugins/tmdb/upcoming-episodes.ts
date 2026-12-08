import { idKey } from '@mediamanager/plugin-sdk/library/records';
import { resolveSeries } from '@mediamanager/plugin-sdk/library/series-reference';
import type { NativeItemEntity } from '@mediamanager/plugin-sdk/library/native-item-entity';
import { tmdbFields } from './remote.js';
import { enabledMissingEpisodeLibraryKeys } from './configuration.js';
import type { TmdbConfiguration } from './configuration.js';
import type { TmdbNativeItem, TmdbPruningLifecycle } from './missing-item-types.js';

type TmdbUpcomingConfiguration = Partial<Pick<TmdbConfiguration, 'ImportUnairedEpisodes' | 'ImportMissingEpisodes'
  | 'EnabledMissingEpisodeLibraries' | 'MissingEpisodeRefreshIntervalDays'>>;
type ProgressReporter = (value: number) => unknown;

interface TmdbUpcomingBatch {
  state: {
    byId: ReadonlyMap<string, NativeItemEntity>;
    dispose(): Promise<void>;
  };
  candidateIds: string[];
  total: number;
}

interface TmdbUpcomingLibrary {
  queryProviderItemsBatch(selection: {
    types: readonly string[];
    virtual?: boolean;
    providerId?: string;
    afterId?: string;
    limit?: number;
  }): Promise<TmdbUpcomingBatch>;
  queryProviderSeriesMaintenanceBatch(selection: {
    providerId: string;
    enabledLibraryKeys: readonly string[];
    afterId?: string;
    limit?: number;
  }): Promise<TmdbUpcomingBatch>;
  countSeasonEpisodes(season: NativeItemEntity, options?: { physicalSeriesId?: string | null }): Promise<bigint>;
  validateChildren(item: NativeItemEntity, options: {
    MetadataRefreshMode: 'Default';
    ImageRefreshMode: 'ValidationOnly';
    IsAutomated: true;
    recursive: true;
    signal?: AbortSignal;
    reportProgress: ProgressReporter;
  }): unknown;
}

export interface TmdbUpcomingOptions {
  store?: unknown;
  library?: TmdbUpcomingLibrary;
  lifecycle?: Pick<TmdbPruningLifecycle, 'remove'>;
  configuration?: TmdbUpcomingConfiguration | null;
  onError?(error: unknown, series: TmdbNativeItem): unknown;
}

const batchSize = 32;

function cancelled(error: unknown, signal?: AbortSignal) {
  const details = tmdbFields(error);
  return signal?.aborted || details.name === 'AbortError' || details.code === 'cancelled';
}

/**
 * Production implementation of TmdbUpcomingEpisodesTask.ExecuteAsync. The
 * scheduled-task worker owns timing/history/cancellation; this class owns only
 * the native TMDB selection and per-item lifecycle order.
 */
export class TmdbUpcomingEpisodesMaintenance {
  declare readonly library: TmdbUpcomingLibrary;
  declare readonly lifecycle: Pick<TmdbPruningLifecycle, 'remove'>;
  declare readonly configuration?: TmdbUpcomingConfiguration | null;
  declare readonly onError: NonNullable<TmdbUpcomingOptions['onError']>;

  constructor({ library, lifecycle, configuration, onError = () => {} }: TmdbUpcomingOptions = {}) {
    if (!library || !lifecycle || typeof lifecycle.remove !== 'function') {
      throw new TypeError('TMDB upcoming-episode maintenance requires library persistence and TV deletion lifecycle.');
    }
    if (configuration != null && typeof configuration !== 'object') {
      throw new TypeError('TMDB upcoming-episode maintenance configuration must be an object or null.');
    }
    if (typeof onError !== 'function') throw new TypeError('TMDB upcoming-episode maintenance error reporting must be a function.');
    Object.assign(this, { library, lifecycle, configuration, onError });
  }

  #report(error: unknown, series: TmdbNativeItem) {
    try {
      void Promise.resolve(this.onError(error, series)).catch(() => {});
    } catch { /* Per-series diagnostics cannot replace the scheduled pass. */ }
  }

  async #removeAllVirtualItems(reportProgress: ProgressReporter, signal?: AbortSignal) {
    let afterId: string | undefined = '', processed = 0, episodeTotal: number | null = null;
    for (;;) {
      const batch = await this.library.queryProviderItemsBatch({
        types: ['Episode'], virtual: true, providerId: 'Tmdb', afterId, limit: batchSize,
      });
      try {
        const candidates = batch.candidateIds.map(id => batch.state.byId.get(idKey(id))).filter(item => item != null);
        episodeTotal ??= batch.total;
        if (!candidates.length) break;
        for (const episode of candidates) {
          signal?.throwIfAborted();
          await this.lifecycle.remove(episode);
          processed++;
          if (episodeTotal > 0) reportProgress(95 * Math.min(processed, episodeTotal) / episodeTotal);
        }
        afterId = batch.candidateIds.at(-1);
      } finally { await batch.state.dispose(); }
    }

    // Query again after the independently committed episode deletions. Native
    // GetItemList observes that new repository state before deciding whether a
    // virtual season is empty.
    afterId = '';
    for (;;) {
      const batch = await this.library.queryProviderItemsBatch({
        types: ['Season'], virtual: true, providerId: 'Tmdb', afterId, limit: batchSize,
      });
      try {
        const seasons = batch.candidateIds.map(id => batch.state.byId.get(idKey(id))).filter(item => item != null);
        if (!seasons.length) break;

        for (const season of seasons) {
          signal?.throwIfAborted();
          const episodeCount = await this.library.countSeasonEpisodes(season, {
            physicalSeriesId: resolveSeries(season, batch.state.byId)?.Id,
          });
          if (episodeCount === 0n) await this.lifecycle.remove(season);
        }
        afterId = batch.candidateIds.at(-1);
      } finally { await batch.state.dispose(); }
    }
    reportProgress(100);
  }

  async run({ signal, reportProgress = () => {} }: { signal?: AbortSignal; reportProgress?: ProgressReporter } = {}) {
    const configuration = this.configuration;
    if (configuration == null) {
      reportProgress(100);
      return;
    }
    const enabledLibraries = configuration.ImportUnairedEpisodes || configuration.ImportMissingEpisodes
      ? configuration.EnabledMissingEpisodeLibraries : [];
    if (enabledLibraries == null) throw new TypeError(`Cannot read properties of ${enabledLibraries} (reading 'length')`);
    if (enabledLibraries.length === 0) {
      await this.#removeAllVirtualItems(reportProgress, signal);
      return;
    }

    const enabledLibraryKeys = enabledMissingEpisodeLibraryKeys(enabledLibraries);
    let afterId: string | undefined = '', processed = 0, total: number | null = null;
    for (;;) {
      const batch = await this.library.queryProviderSeriesMaintenanceBatch({
        providerId: 'Tmdb', enabledLibraryKeys, afterId, limit: batchSize,
      });
      try {
        const series = batch.candidateIds.map(id => batch.state.byId.get(idKey(id))).filter(item => item != null);
        total ??= batch.total;
        if (!series.length) break;
        for (const item of series) {
          signal?.throwIfAborted();
          try {
            await this.library.validateChildren(item, {
              MetadataRefreshMode: 'Default',
              ImageRefreshMode: 'ValidationOnly',
              IsAutomated: true,
              recursive: true,
              signal,
              reportProgress() {},
            });
          } catch (error) {
            if (cancelled(error, signal)) throw error;
            this.#report(error, item);
          }
          processed++;
          if (total > 0) reportProgress(100 * Math.min(processed, total) / total);
        }
        afterId = batch.candidateIds.at(-1);
      } finally { await batch.state.dispose(); }
    }
    if (processed !== total) reportProgress(100);
  }
}
