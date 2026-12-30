import type { CatalogStore } from './catalog-store.js';

export function catalogMap<K, V>(store?: CatalogStore): Map<K, V> {
  return store ? store.map<K, V>() : new Map<K, V>();
}
export function catalogSet<K>(store?: CatalogStore) {
  const keys = catalogMap<K, boolean>(store);
  return {
    get size() { return keys.size; },
    has: (key: K) => keys.has(key),
    add(key: K) { if (!keys.has(key)) keys.set(key, true); },
    delete: (key: K) => keys.delete(key),
    [Symbol.iterator]: () => keys.keys(),
  };
}
export function catalogList<T>(store?: CatalogStore) {
  const entries = catalogMap<number, T>(store);
  let length = 0;
  return {
    get length() { return length; },
    push(value: T) { entries.set(length++, value); },
    [Symbol.iterator]: () => entries.values(),
  };
}
export function select<T, U extends T>(values: Iterable<T>, predicate: (value: T) => value is U): Iterable<U>;
export function select<T>(values: Iterable<T>, predicate: (value: T) => boolean): Iterable<T>;
export function select<T>(values: Iterable<T>, predicate: (value: T) => boolean): Iterable<T> {
  return { *[Symbol.iterator]() { for (const value of values) if (predicate(value)) yield value; } };
}
export function concatenate<T>(...sequences: Iterable<T>[]): Iterable<T> {
  return { *[Symbol.iterator]() { for (const values of sequences) yield* values; } };
}

// Projections usually change just a few paths. Keep one copy of every
// unchanged row and retain the original insertion order in sealed receipts.
export class CatalogOverlay<K, V extends object> implements ReadonlyMap<K, V> {
  private readonly edits;
  private readonly deleted;
  constructor(base: ReadonlyMap<K, V>, store?: CatalogStore, decode?: (key: K, edit: V) => V) {
    this.base = base;
    this.decode = decode;
    this.edits = catalogMap<K, V>(store);
    this.deleted = catalogSet<K>(store);
  }
  private readonly base: ReadonlyMap<K, V>;
  private readonly decode?: (key: K, edit: V) => V;
  get size() {
    let size = this.base.size - this.deleted.size;
    for (const key of this.edits.keys()) if (!this.base.has(key)) size++;
    return size;
  }
  has(key: K) { return !this.deleted.has(key) && (this.edits.has(key) || this.base.has(key)); }
  private edit(key: K) {
    const row = this.edits.get(key);
    return row && this.decode ? this.decode(key, row) : row;
  }
  get(key: K) { return this.deleted.has(key) ? undefined : this.edit(key) ?? this.base.get(key); }
  set(key: K, value: V) { this.deleted.delete(key); this.edits.set(key, value); }
  delete(key: K) { this.edits.delete(key); if (this.base.has(key)) this.deleted.add(key); }
  *entries(): Generator<[K, V], undefined> {
    for (const [key, value] of this.base) {
      if (!this.deleted.has(key)) yield [key, this.edit(key) ?? value];
    }
    for (const [key, value] of this.edits) if (!this.base.has(key)) yield [key, this.decode ? this.decode(key, value) : value];
  }
  *keys(): Generator<K, undefined> {
    for (const key of this.base.keys()) if (!this.deleted.has(key)) yield key;
    for (const key of this.edits.keys()) if (!this.base.has(key)) yield key;
  }
  *values(): Generator<V, undefined> { for (const [, value] of this) yield value; }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn: (value: V, key: K, map: ReadonlyMap<K, V>) => void, receiver?: unknown) {
    for (const [key, value] of this) fn.call(receiver, value, key, this);
  }
}
