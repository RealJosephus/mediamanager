import { nativeGuid } from '../../users/native.js';

type IdentityAliases = Record<string, string>;
export const identityGroups = ['items', 'users'] as const;
export type IdentityMap = Record<(typeof identityGroups)[number], IdentityAliases>;

const rowRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function readIdentityMap(value: unknown): IdentityMap {
  if (
    !rowRecord(value) ||
    Object.keys(value).some((k) => !identityGroups.some(group => group === k))
  )
    throw new Error('Invalid identity mapping');
  const result: IdentityMap = { items: {}, users: {} };
  for (const group of identityGroups) {
    const entries = value[group];
    if (!rowRecord(entries))
      throw new Error('Expected a GUID mapping for ' + group);
    const pairs = Object.entries(entries).map(([a, b]): [string, string] => [nativeGuid(a), nativeGuid(b)]);
    if (
      new Set(pairs.map(([id]) => id)).size !== pairs.length ||
      new Set(pairs.map(([, id]) => id)).size !== pairs.length
    )
      throw new Error('Identity map must be one-to-one');
    result[group] = Object.fromEntries(pairs);
  }
  return result;
}

/** The exchange command composes optional user and item overrides before sealing the complete map. */
export function readIdentityOverrides(value: unknown): IdentityMap {
  if (!rowRecord(value)) throw new Error('Invalid identity mapping');
  return readIdentityMap({ items: {}, users: {}, ...value });
}
