import { failureProperty } from '../core/operation-failure.js';

type Results<T> = Iterable<T> | AsyncIterable<T>;
type ProviderResults<T> = Results<T> | PromiseLike<Results<T>>;

/** A detached view of the seed, without repository or linked-child handles. */
export interface PluginSimilarItem {
  readonly Id: string;
  readonly Type?: string | null;
  readonly IsMovie?: boolean | null;
  readonly IsSeries?: boolean | null;
  readonly Name?: string | null;
  readonly OriginalTitle?: string | null;
  readonly ProductionYear?: number | null;
  readonly Genres?: readonly string[];
  readonly Tags?: readonly string[];
  readonly ProviderIds?: Readonly<Record<string, string | null>>;
}

export interface PluginSimilarQuery {
  readonly user: { readonly Id: string } | null;
  readonly limit: number;
  readonly fields: readonly (string | number)[];
  readonly excludeItemIds: readonly string[];
  readonly excludeArtistIds: readonly string[];
}

export interface PluginSimilarReference {
  readonly ProviderName: string;
  readonly ProviderId: string;
  readonly Score?: number | null;
}

/** A bounded, viewer-scoped selection using the seed's catalog attributes. */
export interface PluginSimilarSelection {
  readonly itemTypes: readonly string[];
  readonly matchGenres?: boolean;
  readonly matchTags?: boolean;
  readonly excludeArtists?: boolean;
  readonly groupByMetadataKey?: boolean;
}

/** Shared weights for a single movie and the batch recommendation shelves. */
export interface PluginSimilarMovieRanking {
  readonly genre: number;
  readonly tag: number;
  readonly studio: number;
  readonly director: number;
  readonly cast: number;
  readonly candidateMultiplier: number;
}

export type CatalogSelection = PluginSimilarSelection | PluginSimilarMovieRanking;
export interface SimilarCatalog {
  readonly enableExternalContent: boolean;
  read(selection: CatalogSelection, signal: AbortSignal): Promise<readonly { Id: string | number }[]>;
}

interface ProviderIdentity {
  readonly name: string;
  readonly itemTypes?: readonly string[];
}

export type PluginSimilarProvider = ProviderIdentity & ({
  readonly kind: 'local';
  getItems(item: PluginSimilarItem, query: PluginSimilarQuery, signal: AbortSignal): ProviderResults<PluginSimilarItem>;
} | {
  readonly kind: 'local';
  select(item: PluginSimilarItem, query: PluginSimilarQuery & { readonly enableExternalContent: boolean },
    signal: AbortSignal): PluginSimilarSelection | null | PromiseLike<PluginSimilarSelection | null>;
} | {
  readonly kind: 'local';
  readonly movieRanking: PluginSimilarMovieRanking;
} | {
  readonly kind: 'remote';
  getReferences(item: PluginSimilarItem, query: PluginSimilarQuery, signal: AbortSignal): ProviderResults<PluginSimilarReference>;
  readonly cacheDuration?: number | null | (() => number | null | PromiseLike<number | null>);
});

function seed(item: PluginSimilarItem): PluginSimilarItem {
  const providers = item.ProviderIds instanceof Map ? item.ProviderIds.entries() : Object.entries(item.ProviderIds ?? {});
  return {
    Id: item.Id, Type: item.Type, IsMovie: item.IsMovie, IsSeries: item.IsSeries,
    Name: item.Name, OriginalTitle: item.OriginalTitle, ProductionYear: item.ProductionYear,
    Genres: item.Genres?.slice(), Tags: item.Tags?.slice(), ProviderIds: Object.fromEntries(providers),
  };
}

function request(query: PluginSimilarQuery): PluginSimilarQuery {
  return {
    user: query.user ? { Id: query.user.Id } : null,
    limit: query.limit,
    fields: [...query.fields], excludeItemIds: [...query.excludeItemIds], excludeArtistIds: [...query.excludeArtistIds],
  };
}

function movieRanking(value: unknown): PluginSimilarMovieRanking {
  const weight = (key: keyof PluginSimilarMovieRanking, max = 1000) => {
    const number = failureProperty(value, key);
    if (typeof number !== 'number' || !Number.isInteger(number) || number < 1 || number > max) {
      throw new TypeError('Invalid movie similarity weight: ' + key);
    }
    return number;
  };
  return Object.freeze({ genre: weight('genre'), tag: weight('tag'), studio: weight('studio'),
    director: weight('director'), cast: weight('cast'), candidateMultiplier: weight('candidateMultiplier', 16) });
}

function selection(value: unknown): PluginSimilarSelection {
  const types = failureProperty(value, 'itemTypes');
  if (!Array.isArray(types) || !types.length || types.length > 128) throw new TypeError('Invalid similarity selection types.');
  const itemTypes = Array.from(types, (name: unknown) => {
    if (typeof name !== 'string' || !/^[a-z][a-z0-9]{0,127}$/iu.test(name)) throw new TypeError('Invalid similarity item type.');
    return name;
  });
  const flag = (key: keyof PluginSimilarSelection) => {
    const setting = failureProperty(value, key);
    if (setting !== undefined && typeof setting !== 'boolean') throw new TypeError('Invalid similarity option: ' + key);
    return setting === true;
  };
  return { itemTypes, matchGenres: flag('matchGenres'), matchTags: flag('matchTags'),
    excludeArtists: flag('excludeArtists'), groupByMetadataKey: flag('groupByMetadataKey') };
}

// Only the registered operation is callable. The host chooses the cache root
// and takes a stable snapshot of the provider identity for this activation.
export function hostedSimilarProvider(value: object, cachePath: string,
  lifetime: AbortSignal, invoke: (receiver: object, key: 'getItems' | 'getReferences' | 'cacheDuration', args: unknown[]) => unknown) {
  const name = failureProperty(value, 'name'), kind = failureProperty(value, 'kind');
  const itemTypes = failureProperty(value, 'itemTypes');
  if (typeof name !== 'string' || !name.trim() || kind !== 'local' && kind !== 'remote') {
    throw new TypeError('A similar items provider requires a name and a local or remote kind.');
  }
  if (itemTypes !== undefined && (!Array.isArray(itemTypes) || !itemTypes.length ||
    Array.from(itemTypes).some(type => typeof type !== 'string' || !type.trim()))) {
    throw new TypeError('Similar item types must be nonempty names.');
  }
  const key = kind === 'local' ? 'getItems' : 'getReferences';
  const rank = failureProperty(value, 'movieRanking'), select = failureProperty(value, 'select');
  const operation = failureProperty(value, key);
  if (Number(operation !== undefined) + Number(select !== undefined) + Number(rank !== undefined) !== 1 ||
    failureProperty(value, kind === 'local' ? 'getReferences' : 'getItems') !== undefined ||
    operation !== undefined && typeof operation !== 'function' ||
    select !== undefined && typeof select !== 'function' || kind === 'remote' && operation === undefined) {
    throw new TypeError('A similar items provider must register exactly one operation for its kind.');
  }
  if (rank !== undefined && (!itemTypes || !itemTypes.includes('Movie') ||
    itemTypes.some(type => type !== 'Movie' && type !== 'Trailer'))) {
    throw new TypeError('Movie similarity weights require Movie and optionally Trailer.');
  }
  const ranking = rank === undefined ? undefined : movieRanking(rank);
  // The host runs both selection and database work under the same activation
  // lease. The selector never receives the internal catalog callback.
  const local = {
    async getItems(item: PluginSimilarItem, query: PluginSimilarQuery & { catalog?: SimilarCatalog }, signal: AbortSignal) {
      const { catalog } = query;
      if (!catalog) throw new TypeError('The similar items catalog is unavailable.');
      if (ranking) return catalog.read(ranking, signal);
      if (typeof select !== 'function') throw new TypeError('Missing similarity selector.');
      const criteria: unknown = await select.call(value, seed(item),
        { ...request(query), enableExternalContent: catalog.enableExternalContent }, signal);
      signal.throwIfAborted();
      return criteria === null ? [] : catalog.read(selection(criteria), signal);
    },
  };
  const duration = failureProperty(value, 'cacheDuration');
  if (duration != null && typeof duration !== 'function' && !Number.isFinite(duration)) {
    throw new TypeError('A similarity cache duration must be finite milliseconds or a function.');
  }
  return Object.freeze({
    name, kind, itemTypes: itemTypes && Object.freeze([...itemTypes]), cachePath,
    ...(ranking && { recommendations: Object.freeze({ ranking, lifetime }) }),
    cacheDuration: typeof duration === 'function' ? () => invoke(value, 'cacheDuration', []) : duration,
    [key](item: PluginSimilarItem, query: PluginSimilarQuery, signal?: AbortSignal) {
      return operation === undefined ? invoke(local, 'getItems', [item, query, signal])
        : invoke(value, key, [seed(item), request(query), signal]);
    },
  });
}
