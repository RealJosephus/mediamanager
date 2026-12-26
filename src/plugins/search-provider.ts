import { failureProperty } from '../core/operation-failure.js';

/** Search providers return references. Only the server can project catalog data. */
export interface PluginSearchQuery {
  readonly searchTerm: string;
  readonly user: { readonly Id: string } | null;
  readonly parentId: string | null;
  readonly includeItemTypes: readonly string[];
  readonly excludeItemTypes: readonly string[];
  readonly mediaTypes: readonly string[];
  readonly limit: number;
}

export interface PluginSearchResult {
  readonly ItemId: string;
  readonly Score: number;
}

type Candidates = Iterable<PluginSearchResult> | AsyncIterable<PluginSearchResult>;
export interface PluginSearchProvider {
  readonly name: string;
  readonly priority?: number;
  canSearch?(query: PluginSearchQuery): boolean;
  search(query: PluginSearchQuery, signal: AbortSignal): Candidates | PromiseLike<Candidates>;
}

function request(query: PluginSearchQuery): PluginSearchQuery {
  return {
    searchTerm: query.searchTerm, user: query.user ? { Id: query.user.Id } : null,
    parentId: query.parentId, limit: query.limit,
    includeItemTypes: [...query.includeItemTypes], excludeItemTypes: [...query.excludeItemTypes], mediaTypes: [...query.mediaTypes],
  };
}

export function hostedSearchProvider(value: object, admitted: () => boolean,
  invoke: (key: 'canSearch' | 'search', args: unknown[]) => unknown) {
  const name = failureProperty(value, 'name'), priority = failureProperty(value, 'priority');
  const test = failureProperty(value, 'canSearch');
  if (typeof name !== 'string' || !name.trim() || typeof failureProperty(value, 'search') !== 'function') {
    throw new TypeError('A search provider requires a name and a search operation.');
  }
  if (priority !== undefined && (typeof priority !== 'number' || !Number.isInteger(priority) ||
      priority < -2147483648 || priority > 2147483647)) throw new TypeError('A search priority must be a signed 32-bit integer.');
  if (test !== undefined && typeof test !== 'function') throw new TypeError('A search applicability check must be callable.');
  return Object.freeze({
    name, priority: priority ?? 0, admitted,
    canSearch(query: PluginSearchQuery) {
      return test === undefined || invoke('canSearch', [request(query)]) === true;
    },
    search(query: PluginSearchQuery, signal: AbortSignal) {
      return invoke('search', [request(query), signal]) as Candidates | PromiseLike<Candidates>;
    },
  });
}

export type HostedSearchProvider = ReturnType<typeof hostedSearchProvider>;
