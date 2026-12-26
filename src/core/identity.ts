import { createHash } from 'node:crypto';
import invariantLowerMapping from './resources/invariant-lower.json' with { type: 'json' };

const lowerMap: Readonly<Record<string, string | undefined>> = invariantLowerMapping;

export function lowerInvariant(value: string) {
  return [...value].map(character => lowerMap[character] ?? character).join('');
}

/** Jellyfin uses this identity for both persisted cues and provider selection. */
export const mediaSegmentProviderId = (name: string) => md5Guid(lowerInvariant(name));

export function md5Guid(value: string) {
  // Encoding.Unicode uses U+FFFD for unpaired UTF-16 surrogates.
  const bytes = createHash('md5').update(Buffer.from(value.toWellFormed(), 'utf16le')).digest();
  const swapped = Buffer.from(bytes);
  swapped.writeUInt32BE(bytes.readUInt32LE(0), 0);
  swapped.writeUInt16BE(bytes.readUInt16LE(4), 4);
  swapped.writeUInt16BE(bytes.readUInt16LE(6), 6);
  return swapped.toString('hex');
}

interface ItemIdentityOptions {
  programDataPath?: string | null;
  enableCaseSensitiveItemIds?: boolean;
  forceCaseInsensitive?: boolean;
}

export function getNewItemId(key: unknown, typeName: unknown,
  { programDataPath, enableCaseSensitiveItemIds = false, forceCaseInsensitive = false }: ItemIdentityOptions = {}) {
  if (typeof key !== 'string' || !key) throw new TypeError('The identity key must be a nonempty string.');
  if (typeof typeName !== 'string' || !typeName) throw new TypeError('The native full type name is required.');
  if (typeof programDataPath !== 'string' || !programDataPath) throw new TypeError('The native program data path is required.');
  // Preserve the baseline ordinal prefix behavior, including non-segment prefixes.
  const localKey = key.startsWith(programDataPath) ? key.slice(programDataPath.length).replace(/^[/\\]+/, '').replaceAll('/', '\\') : key;
  return md5Guid(typeName + (forceCaseInsensitive || !enableCaseSensitiveItemIds ? lowerInvariant(localKey) : localKey));
}
