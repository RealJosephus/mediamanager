import { createExternalUrlRegistry } from '../metadata/external-url-providers.js';
import { idKey, nonemptyId } from './records.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { failureProperty } from '../core/operation-failure.js';
import type { MetadataRegistry } from '../metadata/registry.js';

type ExternalUrlConfiguration = { programDataPath?: string | null; onError?(error: unknown): unknown };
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
  musicBrainzServer?: string;
}

export async function loadExternalUrlConfiguration({ programDataPath, onError = () => {} }: ExternalUrlConfiguration = {}) {
  const defaults = { musicBrainzServer: 'https://musicbrainz.org' };
  if (!programDataPath) return defaults;
  try {
    const xml = await readFile(path.join(programDataPath, 'plugins', 'configurations', 'Jellyfin.Plugin.MusicBrainz.xml'), 'utf8');
    if (/<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true) throw new Error('Invalid native MusicBrainz configuration XML.');
    const parsed: unknown = new XMLParser({ parseTagValue: false, trimValues: false }).parse(xml);
    const node = failureProperty(parsed, 'PluginConfiguration');
    if (node == null) throw new Error('Missing native MusicBrainz configuration root.');
    const server = failureProperty(node, 'Server');
    if (server == null) return defaults;
    if (typeof server !== 'string') throw new Error('Invalid native MusicBrainz server value.');
    return { musicBrainzServer: server.replace(/\/+$/, '') };
  } catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') onError(error); return defaults; }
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
  { externalUrlRegistry = createExternalUrlRegistry(), musicBrainzServer = 'https://musicbrainz.org' }: ExternalUrlOptions = {}) {
  const contextItem = externalUrlContext(item, state);
  return externalUrlRegistry.discover({ item: contextItem, kind: 'externalUrl' }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(provider => {
      const getExternalUrls = provider.getExternalUrls;
      if (typeof getExternalUrls !== 'function') throw new TypeError('provider.getExternalUrls is not a function');
      return getExternalUrls.call(provider, contextItem, { musicBrainzServer }).map(Url => ({ Name: provider.name, Url }));
    });
}
