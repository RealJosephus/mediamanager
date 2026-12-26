import { failureProperty } from '../core/operation-failure.js';

type Results<T> = Iterable<T> | AsyncIterable<T>;
type ProviderResults<T> = Results<T> | PromiseLike<Results<T>>;

/** A detached view of the seed, without repository or linked-child handles. */
export interface PluginSimilarItem {
  readonly Id: string;
  readonly Type?: string | null;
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

interface ProviderIdentity {
  readonly name: string;
  readonly itemTypes?: readonly string[];
}

export type PluginSimilarProvider = ProviderIdentity & ({
  readonly kind: 'local';
  getItems(item: PluginSimilarItem, query: PluginSimilarQuery, signal: AbortSignal): ProviderResults<PluginSimilarItem>;
} | {
  readonly kind: 'remote';
  getReferences(item: PluginSimilarItem, query: PluginSimilarQuery, signal: AbortSignal): ProviderResults<PluginSimilarReference>;
  readonly cacheDuration?: number | null | (() => number | null | PromiseLike<number | null>);
});

function seed(item: PluginSimilarItem): PluginSimilarItem {
  const providers = item.ProviderIds instanceof Map ? item.ProviderIds.entries() : Object.entries(item.ProviderIds ?? {});
  return {
    Id: item.Id, Type: item.Type, Name: item.Name, OriginalTitle: item.OriginalTitle, ProductionYear: item.ProductionYear,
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

// Only the registered operation is callable. The host chooses the cache root
// and takes a stable snapshot of the provider identity for this activation.
export function hostedSimilarProvider(value: object, cachePath: string,
  invoke: (key: 'getItems' | 'getReferences' | 'cacheDuration', args: unknown[]) => unknown) {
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
  if (typeof failureProperty(value, key) !== 'function') throw new TypeError('A similar items provider requires ' + key + '.');
  const duration = failureProperty(value, 'cacheDuration');
  if (duration != null && typeof duration !== 'function' && !Number.isFinite(duration)) {
    throw new TypeError('A similarity cache duration must be finite milliseconds or a function.');
  }
  return Object.freeze({
    name, kind, itemTypes: itemTypes && Object.freeze([...itemTypes]), cachePath,
    cacheDuration: typeof duration === 'function' ? () => invoke('cacheDuration', []) : duration,
    [key](item: PluginSimilarItem, query: PluginSimilarQuery, signal?: AbortSignal) {
      return invoke(key, [seed(item), request(query), signal]);
    },
  });
}
