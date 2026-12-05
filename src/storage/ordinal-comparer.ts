// Scalar equivalence classes recorded from the pinned Jellyfin .NET runtime.
// OrdinalIgnoreCase is distinct from invariant lower/upper casing.
import mapping from './resources/ordinal-ignore-case.json' with { type: 'json' };

const scalarMapping: Readonly<Record<string, string | undefined>> = mapping;

export function ordinalIgnoreCaseKey(value: string): string {
  return [...value].map(character => scalarMapping[character] ?? character).join('');
}

export function ordinalIgnoreCaseEquals(left: unknown, right: unknown): boolean {
  return typeof left === 'string' && typeof right === 'string' && left.length === right.length && ordinalIgnoreCaseKey(left) === ordinalIgnoreCaseKey(right);
}
