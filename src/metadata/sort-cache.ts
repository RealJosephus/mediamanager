import { sortName } from '../library/dto.js';
import { clearNativeItemSortCache, configureNativeItemSort, isNativeItemEntity } from '../library/native-item-entity.js';

interface SortItem { Name?: unknown; ForcedSortName?: string | null; SortName?: string | null }
type SortOptions = NonNullable<Parameters<typeof sortName>[1]>;
interface SortCache { value: unknown; options: SortOptions }
const caches = new WeakMap<object, SortCache>();

export function attachMetadataSortCache<Item extends SortItem>(item: Item, options: SortOptions = {}): Item {
  if (isNativeItemEntity(item)) { configureNativeItemSort(item, options); return item; }
  if (caches.has(item)) return item;
  const state: SortCache = { value: null, options };
  caches.set(item, state);
  for (const field of ['Name', 'ForcedSortName'] as const) {
    let value = item[field];
    Object.defineProperty(item, field, { enumerable: true, configurable: true,
      get: () => value, set: (next: unknown) => { value = next; state.value = null; } });
  }
  Object.defineProperty(item, 'SortName', { enumerable: true, configurable: true,
    get: () => state.value ??= sortName(item, state.options), set: (value: unknown) => { state.value = value; } });
  return item;
}

export function metadataSortName(item: SortItem, options: SortOptions = {}) {
  return attachMetadataSortCache(item, options).SortName;
}

export function clearMetadataSortCache(item: object) {
  if (isNativeItemEntity(item)) return clearNativeItemSortCache(item);
  const state = caches.get(item);
  if (state) state.value = null;
}
