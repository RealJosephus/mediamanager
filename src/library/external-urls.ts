import { idKey, nonemptyId } from './records.js';
import type { MetadataRegistry } from '../metadata/registry.js';

interface ExternalUrlContextItem {
  Type?: string | null;
  ProviderIds?: object | null;
  SeriesId?: string | null;
  SeasonId?: string | null;
  IndexNumber?: number | null;
  ParentIndexNumber?: number | null;
  DisplayOrder?: unknown;
}
interface ExternalUrlContextState<Item> {
  byId: ReadonlyMap<string, Item>;
  ancestors(item: Item): readonly Item[];
  children(item: Item): readonly Item[];
}
interface ExternalUrlOptions {
  externalUrlRegistry?: Pick<MetadataRegistry, 'discover'>;
}

export function externalUrlContext<Item extends ExternalUrlContextItem>(item: Item, state: ExternalUrlContextState<Item>) {
  const parents = state.ancestors(item);
  const series = nonemptyId(item.SeriesId) ? state.byId.get(idKey(item.SeriesId)) : parents.find(parent => parent.Type === 'Series');
  const season = nonemptyId(item.SeasonId) ? state.byId.get(idKey(item.SeasonId)) : parents.find(parent => parent.Type === 'Season')
    ?? (series && item.ParentIndexNumber != null ? state.children(series).find(child => child.Type === 'Season' && child.IndexNumber === item.ParentIndexNumber) : undefined);
  return { ...item, ProviderIds: item.ProviderIds,
    SeriesProviderIds: series?.Type === 'Series' ? series.ProviderIds : undefined,
    SeriesDisplayOrder: series?.Type === 'Series' ? series.DisplayOrder : undefined,
    SeasonIndexNumber: season?.Type === 'Season' ? season.IndexNumber : undefined };
}

export function projectExternalUrls<Item extends ExternalUrlContextItem>(item: Item, state: ExternalUrlContextState<Item>,
  { externalUrlRegistry }: ExternalUrlOptions = {}) {
  if (!externalUrlRegistry) return [];
  const contextItem = externalUrlContext(item, state);
  return externalUrlRegistry.discover({ item: contextItem, kind: 'externalUrl' }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(provider => {
      const getExternalUrls = provider.getExternalUrls;
      if (typeof getExternalUrls !== 'function') throw new TypeError('provider.getExternalUrls is not a function');
      return getExternalUrls.call(provider, contextItem).map(Url => ({ Name: provider.name, Url }));
    });
}
