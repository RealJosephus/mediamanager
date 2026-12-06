import { nonemptyId } from '../library/records.js';
import { newNativeItemEntity } from '../library/native-item-entity.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { clrTrim } from './whitespace.js';
import { failureProperty } from '../core/operation-failure.js';
import type { ConfigurationValues } from '../core/configuration-contract.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { MetadataLogger, ProviderIdTarget } from './contracts.js';
import type { MetadataDiscoveryItem, MetadataProvider, MetadataRegistry } from './registry.js';

const types: Readonly<Record<string, string | undefined>> = { Movie: 'Movies.Movie', BoxSet: 'Movies.BoxSet', Series: 'TV.Series', MusicArtist: 'Audio.MusicArtist', MusicAlbum: 'Audio.MusicAlbum' };
const resultFields = ['Name', 'ProviderIds', 'ProductionYear', 'IndexNumber', 'IndexNumberEnd', 'ParentIndexNumber',
  'PremiereDate', 'ImageUrl', 'SearchProviderName', 'Overview', 'AlbumArtist', 'Artists'];

export interface RemoteMetadataSearchQuery extends Record<string, unknown> {
  SearchInfo?: (Record<string, unknown> & { MetadataLanguage?: string | null; MetadataCountryCode?: string | null }) | null;
  ItemId?: string | null;
  SearchProviderName?: string | null;
  IncludeDisabledProviders?: boolean;
}
interface SearchResult extends ProviderIdTarget {
  ImageUrl?: string | null;
  Artists?: readonly SearchResult[] | null;
  AlbumArtist?: SearchResult | null;
}
type MergedSearchResult = SearchResult & { ProviderIds: Record<string, unknown>; SearchProviderName: string };
interface RemoteSearchProvider extends MetadataProvider {
  search?(lookup: Record<string, unknown>, context: Record<string, unknown>): readonly SearchResult[] | null | undefined
    | PromiseLike<readonly SearchResult[] | null | undefined>;
}
type SearchRegistry = Pick<MetadataRegistry<RemoteSearchProvider>, 'discover'>;
type SearchOptions = NonNullable<Parameters<SearchRegistry['discover']>[0]>;
export type RemoteLookupConfiguration = Readonly<ConfigurationValues> & NonNullable<SearchOptions['globalOptions']>;
interface SearchContext extends Pick<SearchOptions, 'item' | 'libraryOptions' | 'globalOptions' | 'isMetadataFetcherEnabled'> {
  context?: object;
  logger?: MetadataLogger;
}
export interface RemoteLookupItem extends MetadataDiscoveryItem { Id: string }
export interface RemoteLookupLibrary {
  getItemRecord(id: string, options: { user?: UserSnapshot | null }): PromiseLike<RemoteLookupItem>;
  options: { externalUrlRegistry?: SearchRegistry };
}
export interface RemoteLookupMetadata {
  registry?: SearchRegistry;
  loadContext?: { withContext<Result>(id: string, options: { includeChildren: false }, run: (loaded: SearchContext) => Result): Result | PromiseLike<Result> };
  logger?: MetadataLogger;
}
interface RemoteMetadataSearchServices {
  library: RemoteLookupLibrary;
  metadata?: RemoteLookupMetadata;
  configuration?: RemoteLookupConfiguration;
  user?: UserSnapshot | null;
  signal?: AbortSignal;
}

function wireResult(value: SearchResult): Record<string, unknown> {
  const result = { ProviderIds: {}, Artists: [], ...value };
  const normalized: Record<string, unknown> = { ...result };
  if (result.ProviderIds) normalized.ProviderIds = new Map(Object.entries(result.ProviderIds));
  if (result.AlbumArtist) normalized.AlbumArtist = wireResult(result.AlbumArtist);
  if (result.Artists) normalized.Artists = result.Artists.map(wireResult);
  return Object.fromEntries(resultFields.filter(key => normalized[key] != null).map(key => [key, normalized[key]]));
}

function addSearchResult(resultList: MergedSearchResult[], candidate: SearchResult, providerName: string) {
  const ids = Object.entries(candidate.ProviderIds ?? {});
  const existing = resultList.find(earlier => Object.entries(earlier.ProviderIds ?? {}).some(([name, value]) =>
    ids.some(([candidateName, candidateValue]) => candidateValue && ordinalIgnoreCaseEquals(name, candidateName)
      && ordinalIgnoreCaseEquals(value, candidateValue))));
  if (!existing) {
    resultList.push({ ...candidate, ProviderIds: Object.fromEntries(ids), SearchProviderName: providerName });
    return;
  }
  for (const [name, value] of ids) {
    if (Object.keys(existing.ProviderIds).some(existingName => ordinalIgnoreCaseEquals(name, existingName))) continue;
    Object.defineProperty(existing.ProviderIds, name, { value, enumerable: true, writable: true, configurable: true });
  }
  if (!existing.ImageUrl || !clrTrim(existing.ImageUrl)) existing.ImageUrl = candidate.ImageUrl;
}

export async function remoteMetadataSearch(type: string, query: RemoteMetadataSearchQuery,
  { library, metadata, configuration, user = null, signal }: RemoteMetadataSearchServices) {
  if (query.SearchInfo == null) throw new Error('Remote metadata search requires its lookup info.');
  let reference: RemoteLookupItem | undefined;
  if (query.ItemId != null && nonemptyId(query.ItemId)) {
    try { reference = await library.getItemRecord(query.ItemId, { user }); }
    catch (error) { if (failureProperty(error, 'status') !== 404) throw error; }
  }
  const registry = metadata?.registry ?? library.options.externalUrlRegistry;
  const lookup: Record<string, unknown> = { ...query.SearchInfo };
  for (const [field, source] of [['MetadataLanguage', 'PreferredMetadataLanguage'], ['MetadataCountryCode', 'MetadataCountryCode']] as const) {
    const value = query.SearchInfo[field];
    if (!value || !clrTrim(value)) {
      if (!configuration) throw new TypeError(`Cannot read properties of ${configuration} (reading '${source}')`);
      lookup[field] = configuration[source];
    }
  }
  const search = async (loaded: SearchContext) => {
    const providers = registry?.discover({ ...loaded, kind: 'remote', providerType: type,
      includeDisabled: query.IncludeDisabledProviders }) ?? [];
    const results: MergedSearchResult[] = [];
    for (const provider of providers) {
      if (!provider.search || query.SearchProviderName && !ordinalIgnoreCaseEquals(query.SearchProviderName, provider.name)) continue;
      try {
        signal?.throwIfAborted();
        for (const result of await provider.search(lookup, { ...loaded.context, signal }) ?? []) addSearchResult(results, result, provider.name);
      } catch (error) {
        signal?.throwIfAborted();
        loaded.logger?.error(error, `${provider.name} failed to retrieve search results`);
      }
    }
    return results.map(wireResult);
  };
  if (reference && metadata?.loadContext) return metadata.loadContext.withContext(reference.Id, { includeChildren: false }, search);
  const item = reference ?? newNativeItemEntity('MediaBrowser.Controller.Entities.' + (types[type] ?? type));
  return search({ item, globalOptions: configuration, logger: metadata?.logger });
}
