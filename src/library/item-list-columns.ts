import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { clrTrim } from '../metadata/whitespace.js';
import { itemHasArtist, itemHasAlbumArtist, requireNativeList } from './item-relations.js';

export const itemListFields = Object.freeze(['Genres', 'Studios', 'Tags', 'ProductionLocations', 'Artists', 'AlbumArtists'] as const);
type ItemListField = (typeof itemListFields)[number];
type ItemListSource = Partial<Record<ItemListField, unknown>> & { Type?: unknown; NativeType?: unknown };

export function itemListColumn(item: ItemListSource, field: ItemListField) {
  if (field === 'Artists' && !itemHasArtist(item) || field === 'AlbumArtists' && !itemHasAlbumArtist(item)) return null;
  const values = field === 'Genres' ? requireNativeList(item[field]) : item[field];
  if (values == null) return null;
  if (!Array.isArray(values)) throw new TypeError(`Native ${field} must be an array.`);
  const seen = new Set<string | null>(), result: (string | null | undefined)[] = [];
  const entries: readonly unknown[] = values;
  for (const value of entries) {
    if (value != null && typeof value !== 'string') throw new TypeError(`Native ${field} entries must be strings.`);
    if (field === 'ProductionLocations' && (value == null || clrTrim(value) === '')) continue;
    const key = value == null ? null : ordinalIgnoreCaseKey(value);
    if (seen.has(key)) continue;
    seen.add(key); result.push(value);
  }
  return result.join('|');
}
