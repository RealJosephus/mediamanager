import { ordinalIgnoreCaseKey } from '@mediamanager/plugin-sdk/storage/ordinal-comparer';
import type { PluginSimilarItem, PluginSimilarProvider } from '@mediamanager/plugin-sdk/plugin-context';
import { requiredTmdbFields, tmdbArray, tmdbFields } from './remote.js';
import type { TmdbClient } from './client.js';
import type { TmdbLogger } from './provider-types.js';

interface SimilarOptions {
  client?: Pick<TmdbClient, 'configuration' | 'recommendations'>;
  logger?: TmdbLogger;
}

const ordinalKey = (value: unknown) => ordinalIgnoreCaseKey(String(value));
function createTmdbSimilarProvider(itemType: 'Series' | 'Movie', { client, logger = {} }: SimilarOptions = {}) {
  return {
    name: 'TheMovieDb',
    kind: 'remote' as const,
    itemTypes: [itemType],
    cacheDuration() {
      const days = Number(client?.configuration?.SimilarItemsCacheDays ?? 0);
      return days > 0 ? days * 86_400_000 : null;
    },
    async *getReferences(item: Pick<PluginSimilarItem, 'ProviderIds'>, _query: unknown, signal?: AbortSignal) {
      const value = Object.entries(item.ProviderIds ?? {})
        .find(([name]) => ordinalKey(name) === ordinalKey('Tmdb'))?.[1];
      const text = String(value ?? '').trim();
      if (!/^[+-]?\d+$/u.test(text)) return;
      const tmdbId = Number(text);
      if (!Number.isSafeInteger(tmdbId) || tmdbId < -2_147_483_648 || tmdbId > 2_147_483_647) return;
      let page = 1, totalPages = 1;
      while (page <= totalPages && !signal?.aborted) {
        let response: Awaited<ReturnType<TmdbClient['recommendations']>>;
        try {
          if (!client) throw new TypeError("Cannot read properties of undefined (reading 'recommendations')");
          response = await client.recommendations(itemType, tmdbId, page, 'null,en', { signal });
        }
        catch (error) {
          if (signal?.aborted || tmdbFields(error).name === 'AbortError') throw error;
          const label = itemType === 'Movie' ? 'movies' : 'TV shows';
          logger.warn?.(error, `Failed to get recommended ${label} from TMDb for ${tmdbId} page ${page}`); return;
        }
        const results = response?.Results ?? [];
        totalPages = Number(response?.TotalPages ?? 0);
        if (!tmdbFields(results).length) return;
        for (const recommendation of typeof results === 'string' ? results : tmdbArray(results)) {
          yield { ProviderName: 'Tmdb', ProviderId: String(requiredTmdbFields(recommendation, 'id').id), Score: null };
        }
        page++;
      }
    },
  } satisfies PluginSimilarProvider;
}

export const createTmdbSeriesSimilarProvider = (options?: SimilarOptions) => createTmdbSimilarProvider('Series', options);
export const createTmdbMovieSimilarProvider = (options?: SimilarOptions) => createTmdbSimilarProvider('Movie', options);
