import type { NativeItemEntity } from './native-item-entity-contracts.js';

export type FolderCacheMember = object & { Type?: string | null; IsFolder?: boolean | null };
type FolderChildren = readonly NativeItemEntity[];
type FolderCacheEntry = { children?: FolderChildren | null };
type FolderListener = () => void;
type FolderListeners = WeakMap<FolderCacheMember, Set<FolderListener>>;
const caches = new WeakMap<FolderCacheMember, FolderCacheEntry>();
const invalidationListeners: FolderListeners = new WeakMap();
const idInvalidationListeners: FolderListeners = new WeakMap();
const assignmentListeners: FolderListeners = new WeakMap();
const hasIds = (item: FolderCacheMember) => item.Type === 'AggregateFolder' || item.Type === 'UserRootFolder';
const entryFor = (item: FolderCacheMember) => {
  let entry = caches.get(item);
  if (!entry) caches.set(item, entry = {});
  return entry;
};

// An existing live Children value is authoritative even for subclasses whose
// cold LoadChildren is empty. Reading it must neither load nor copy members.
export function cachedFolderChildrenSnapshot(item: FolderCacheMember) { return caches.get(item)?.children ?? undefined; }

function observe(mapping: FolderListeners, item: FolderCacheMember, listener: FolderListener, message: string) {
  if (typeof listener !== 'function') throw new TypeError(message);
  let listeners = mapping.get(item);
  if (!listeners) mapping.set(item, listeners = new Set());
  listeners.add(listener);
  const reference = new WeakRef(item);
  let released = false;
  return Object.freeze({ release() {
    if (released) return;
    released = true;
    listeners.delete(listener);
    const current = reference.deref();
    if (current && !listeners.size && mapping.get(current) === listeners) mapping.delete(current);
  } });
}

export function observeFolderChildrenAssignment(item: FolderCacheMember, listener: FolderListener) {
  return observe(assignmentListeners, item, listener, 'A Folder Children assignment listener is required.');
}

function assigned(item: FolderCacheMember) {
  for (const listener of assignmentListeners.get(item) ?? []) listener();
}

export function observeFolderChildrenInvalidation(item: FolderCacheMember, listener: FolderListener) {
  return observe(invalidationListeners, item, listener, 'A Folder cache invalidation listener is required.');
}

function invalidate(item: FolderCacheMember) {
  for (const listener of invalidationListeners.get(item) ?? []) listener();
}

export function clearFolderChildIds(item: FolderCacheMember) {
  if (!hasIds(item)) return;
  for (const listener of idInvalidationListeners.get(item) ?? []) listener();
}

export function observeFolderChildIdsInvalidation(item: FolderCacheMember, listener: FolderListener) {
  return observe(idInvalidationListeners, item, listener, 'A Folder ID cache invalidation listener is required.');
}

export function readCachedFolderChildren(item: FolderCacheMember, _state: unknown, query: () => FolderChildren | null | undefined) {
  const entry = entryFor(item);
  if (entry.children != null) { assigned(item); return entry.children; }
  entry.children = query();
  assigned(item);
  return entry.children;
}

export function setFolderChildren(item: FolderCacheMember, children: FolderChildren | null | undefined) {
  invalidate(item);
  if (children == null && item.Type === 'AggregateFolder') clearFolderChildIds(item);
  entryFor(item).children = children;
  assigned(item);
}

export function releaseCachedFolderChildren(item: FolderCacheMember) {
  invalidate(item);
  const entry = caches.get(item), children = entry?.children;
  if (entry) delete entry.children;
  assigned(item);
  for (const child of children ?? []) if (child.IsFolder) releaseCachedFolderChildren(child);
}
