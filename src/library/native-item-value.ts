import { types } from 'node:util';

/** Copy native DTO values through observable properties, including proxy-backed
 * dictionaries and arrays. Relationship handles belong to entity ownership. */
export function cloneNativeItemValue<Value>(value: readonly Value[]): Value[];
export function cloneNativeItemValue(value: Record<string, unknown>): Record<string, unknown>;
export function cloneNativeItemValue(value: unknown, seen?: Map<object, unknown>): unknown;
export function cloneNativeItemValue(value: unknown, seen = new Map<object, unknown>()): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView) return new DataView(value.buffer.slice(0), value.byteOffset, value.byteLength);
    if (types.isTypedArray(value)) return value.slice();
    throw new TypeError('Expected a native DTO typed array');
  }
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (value instanceof Map) {
    const source: ReadonlyMap<unknown, unknown> = value, copy = new Map<unknown, unknown>();
    seen.set(value, copy);
    for (const [key, entry] of source) copy.set(cloneNativeItemValue(key, seen), cloneNativeItemValue(entry, seen));
    return copy;
  }
  if (value instanceof Set) {
    const source: ReadonlySet<unknown> = value, copy = new Set<unknown>();
    seen.set(value, copy);
    for (const entry of source) copy.add(cloneNativeItemValue(entry, seen));
    return copy;
  }
  const copy: unknown[] | Record<string, unknown> = Array.isArray(value) ? [] : {};
  const fields: Record<string, unknown> = Object(value);
  seen.set(value, copy);
  for (const [key, entry] of Object.entries(fields)) Object.defineProperty(copy, key, {
    value: cloneNativeItemValue(entry, seen), enumerable: true, writable: true, configurable: true
  });
  return copy;
}
