import { clearFolderChildIds } from '../library/folder-cache.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { idKey } from '../library/records.js';
import { requireNativeList } from '../library/item-relations.js';

export const internalFolderTypes = Object.freeze(['AggregateFolder', 'UserRootFolder', 'CollectionFolder', 'PlaylistsFolder']);
// Carried only by top-level directory validation into its child refreshes.
export const validateCollectionLocations = Symbol('validateCollectionLocations');
const flags = new WeakMap<object, boolean>();
const resolvedFolderTypes: ReadonlySet<unknown> = new Set(['AggregateFolder', 'CollectionFolder']);
const rootFolderTypes: ReadonlySet<unknown> = new Set(['AggregateFolder', 'UserRootFolder']);
export interface InternalFolderItem {
  Type?: string | null;
  Name?: string | null;
  PhysicalLocationsList?: readonly string[] | null;
  PhysicalFolderIds?: readonly string[] | null;
}
const hasFlag = (item: InternalFolderItem) => resolvedFolderTypes.has(item.Type);
const sequenceEquals = <Value>(left: readonly Value[] | null | undefined, right: readonly Value[] | null | undefined,
  select: (value: Value) => unknown = value => value) => {
  const first: readonly Value[] = requireNativeList(left, 'first');
  const second: readonly Value[] = requireNativeList(right, 'second');
  return first.length === second.length && first.every((value, index) => select(value) === select(second[index]));
};

export function internalFolderRefreshFlag(item: InternalFolderItem) { return hasFlag(item) ? flags.get(item) ?? false : null; }
export function markInternalFolderRefresh(item: InternalFolderItem, value: unknown) {
  if (hasFlag(item)) flags.set(item, Boolean(value));
}

export function recordInternalFolderResolve(item: InternalFolderItem, locations: readonly string[], setLocations = false) {
  if (!hasFlag(item)) throw new TypeError('Resolve args require AggregateFolder or CollectionFolder.');
  // The native string-array SequenceEqual overload treats null as an empty span.
  flags.set(item, internalFolderRefreshFlag(item) || !sequenceEquals(locations, item.PhysicalLocationsList ?? []));
  if (setLocations) item.PhysicalLocationsList = locations;
}

interface FolderRefreshOptions {
  baseRequiresRefresh?: boolean;
  resolveArgs?(setLocations: boolean): { locations: readonly string[] } | PromiseLike<{ locations: readonly string[] }>;
  physicalFolders?(): readonly { Id: string }[] | PromiseLike<readonly { Id: string }[]>;
}
export async function requiresInternalFolderRefresh(item: InternalFolderItem,
  { baseRequiresRefresh = false, resolveArgs, physicalFolders }: FolderRefreshOptions = {}) {
  if (baseRequiresRefresh || internalFolderRefreshFlag(item)) return true;
  if (!hasFlag(item)) return false;
  if (!resolveArgs) throw new TypeError('resolveArgs is not a function');
  const resolved = await resolveArgs(false);
  if (!sequenceEquals(item.PhysicalLocationsList ?? [], resolved.locations)) return true;
  if (item.Type !== 'CollectionFolder') return false;
  if (!physicalFolders) throw new TypeError('physicalFolders is not a function');
  return !sequenceEquals(item.PhysicalFolderIds, (await physicalFolders()).map(folder => folder.Id), idKey);
}

export function beforeInternalFolderMetadataRefresh(item: InternalFolderItem, baseChanged = false) {
  if (rootFolderTypes.has(item.Type)) clearFolderChildIds(item);
  let changed = baseChanged || internalFolderRefreshFlag(item) === true;
  if (hasFlag(item)) flags.set(item, false);
  if (item.Type === 'UserRootFolder' && ordinalIgnoreCaseEquals(item.Name, 'default')) {
    item.Name = 'Media Folders'; changed = true;
  }
  return changed;
}
