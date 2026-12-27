import { EventEmitter } from 'node:events';
import { idKey } from '../library/records.js';

export interface RefreshItem { Id: string }

/** CollectionFolder.GetRefreshProgress averages only active physical roots.
 * A root that just started contributes zero. Preserve the cached ID order
 * and multiplicity, including when several libraries share a physical root. */
export function activeFolderProgress(ids: readonly string[], read: (id: string) => number | null | undefined) {
  let total = 0, count = 0;
  for (const id of ids) {
    const value = read(id);
    if (value == null) continue;
    total += value;
    count++;
  }
  return count ? total / count : null;
}

type ProviderRefreshEvents<Item extends RefreshItem> = {
  RefreshStarted: [event: { Item: Item }];
  RefreshProgress: [event: { Item: Item; Progress: number }];
  RefreshCompleted: [event: { Item: Item }];
};

function itemKey(item: RefreshItem) {
  const key = idKey(item?.Id);
  if (!key) throw new TypeError('A provider refresh item with an Id is required.');
  return key;
}

export class ProviderRefreshService<Item extends RefreshItem = RefreshItem> extends EventEmitter<ProviderRefreshEvents<Item>> {
  #active = new Map<string, number>();
  onError: (error: unknown) => unknown;

  constructor({ onError = () => {} }: { onError?: (error: unknown) => unknown } = {}) {
    super();
    this.onError = onError;
  }

  #report(error: unknown) {
    try { this.onError(error); } catch { /* Refresh observers and error reporting cannot break a refresh. */ }
  }

  #notify(publish: () => void) {
    try { publish(); }
    catch (error) { this.#report(error); }
  }

  reportStarted(item: Item) {
    const key = itemKey(item);
    this.#active.set(key, 0);
    this.#notify(() => this.emit('RefreshStarted', { Item: item }));
  }

  reportProgress(item: Item, progress: number) {
    if (typeof progress !== 'number') throw new TypeError('Provider refresh progress must be a number.');
    const key = itemKey(item);
    const current = this.#active.get(key);
    if (current === undefined || progress <= current) return false;
    this.#active.set(key, progress);
    this.#notify(() => this.emit('RefreshProgress', { Item: item, Progress: progress }));
    return true;
  }

  reportCompleted(item: Item) {
    this.#active.delete(itemKey(item));
    this.#notify(() => this.emit('RefreshCompleted', { Item: item }));
  }

  getRefreshProgress(id: unknown) {
    const key = idKey(id);
    return this.#active.get(key) ?? null;
  }
  snapshot() { return new Map(this.#active); }
}
