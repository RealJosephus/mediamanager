import { guidN, itemType, isVideo, removeDiacritics } from '../sessions/user-data.js';
import { lowerInvariant } from '../core/identity.js';
import { failureProperty } from '../core/operation-failure.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import type { LibraryOptionsMap } from './options.js';

interface PresentationItem<Value = unknown> {
  Type?: string | null;
  Id?: string | null;
  Name?: unknown;
  MetadataLanguage?: string | null;
  ProviderIds?: Readonly<Record<string, Value>> | Map<string, Value> | null;
  PrimaryVersionId?: string | null;
  IndexNumber?: number | null;
  SourceType?: string | number | null;
  ExternalId?: string | null;
}
interface PresentationOptions {
  libraryOptions?: { EnableAutomaticSeriesGrouping?: boolean | null } | LibraryOptionsMap;
  metadataLanguage?: string | null;
  collectionFolders?: readonly { Id?: string | null }[];
  series?: { PresentationUniqueKey?: string | null } | null;
}
type UngroupedPresentationOptions = Omit<PresentationOptions, 'libraryOptions'> & {
  libraryOptions?: { EnableAutomaticSeriesGrouping?: false | null } | LibraryOptionsMap;
};
const namedTypes = new Set(['Person', 'Genre', 'MusicGenre', 'Studio']);
function providerValue<Value>(item: PresentationItem<Value>, name: string) {
  const providers = item.ProviderIds;
  const entries = providers == null ? [] : providers instanceof Map ? [...providers] : Object.entries(providers);
  return entries.find(([key]) => ordinalIgnoreCaseKey(key) === ordinalIgnoreCaseKey(name))?.[1];
}

export function createPresentationUniqueKey(item: PresentationItem, options?: UngroupedPresentationOptions): string;
export function createPresentationUniqueKey<Value>(item: PresentationItem<Value>, options?: PresentationOptions): string | NonNullable<Value>;
export function createPresentationUniqueKey<Value>(item: PresentationItem<Value>,
  { libraryOptions = {}, metadataLanguage = item.MetadataLanguage, collectionFolders = [], series }: PresentationOptions = {}): string | NonNullable<Value> {
  const type = itemType(item);
  if (namedTypes.has(type)) return `${type}-${removeDiacritics(item.Name)}`;
  if (type === 'MusicArtist') return `Artist-${removeDiacritics(item.Name)}`;
  if (isVideo(item) && item.PrimaryVersionId != null) return guidN(item.PrimaryVersionId);
  if (type === 'Season' && item.IndexNumber != null && series) {
    const index = item.IndexNumber < 0 ? '-' + String(-item.IndexNumber).padStart(3, '0') : String(item.IndexNumber).padStart(3, '0');
    return `${series.PresentationUniqueKey ?? ''}-${index}`;
  }
  if (type === 'Series' && failureProperty(libraryOptions, 'EnableAutomaticSeriesGrouping')) {
    let key: string | Value | undefined;
    for (const name of ['Custom', 'Tvdb', 'Imdb']) {
      const value = providerValue(item, name);
      if (value != null && value !== '') { key = value; break; }
    }
    if (!key && (item.SourceType === 'Channel' || item.SourceType === 1) && item.ExternalId) key = item.ExternalId;
    if (!key && item.Name) {
      if (typeof item.Name !== 'string') throw new TypeError('Expected a native item name.');
      key = 'series-' + lowerInvariant(item.Name);
    }
    if (key) {
      if (metadataLanguage) key += '-' + metadataLanguage;
      const folders = collectionFolders.map(folder => guidN(folder.Id)).sort();
      return folders.length ? key + '-' + folders.join('-') : key;
    }
  }
  return guidN(item.Id);
}
