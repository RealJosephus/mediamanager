import { nativeItemDescriptor } from './native-item-entity.js';

export function itemRequiresJson(item: string | { NativeType?: unknown; Type?: unknown } | null | undefined): boolean {
  const type = typeof item === 'string' ? item : item?.NativeType ?? item?.Type;
  return nativeItemDescriptor(type).requiresJson;
}
