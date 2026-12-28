import type { ExactInteger } from '../storage/range.js';

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const metadataStrings = ['Artist', 'Album', 'Title', 'Author', 'By', 'Creator', 'Version'] as const;
const int64 = (value: unknown): value is bigint | number => (typeof value === 'bigint' || typeof value === 'number' && Number.isSafeInteger(value))
  && BigInt(value) >= -9223372036854775808n && BigInt(value) <= 9223372036854775807n;

export const lyricSignalPositions = Object.freeze({ search: 1, getLyrics: 1 });

export type LyricMetadata = Partial<Record<typeof metadataStrings[number], string | null>> & {
  Length?: bigint | number | null;
  Offset?: bigint | number | null;
  IsSynced?: boolean | null;
};
export interface LyricResponse {
  format: string;
  bytes: Uint8Array;
}
export interface LyricProviderResult {
  id: string;
  providerName: string;
  metadata: LyricMetadata | null;
  lyrics: LyricResponse;
}
export interface LyricProviderRequest {
  mediaPath?: string | null;
  songName?: string | null;
  albumName?: string | null;
  albumArtistsNames?: readonly (string | null)[] | null;
  artistNames?: readonly (string | null)[] | null;
  duration?: ExactInteger | null;
  isAutomated: boolean;
  providerIds: Map<string, string>;
}
export interface LyricExtension {
  name: string;
  order?: number;
  search(input: LyricProviderRequest, options: { signal?: AbortSignal }): readonly LyricProviderResult[] | PromiseLike<readonly LyricProviderResult[]>;
  getLyrics(id: string, options: { signal?: AbortSignal }): LyricResponse | null | PromiseLike<LyricResponse | null>;
}

export function validateLyricExtension(value: unknown): asserts value is LyricExtension {
  if (!object(value) || !text(value.name) || typeof value.search !== 'function' || typeof value.getLyrics !== 'function') {
    throw new TypeError('A lyric extension requires name, search and getLyrics.');
  }
  const { order } = value;
  if (order !== undefined && (typeof order !== 'number' || !Number.isInteger(order) || order < -2147483648 || order > 2147483647)) {
    throw new TypeError('A lyric provider order must be an Int32.');
  }
}

function response(value: unknown): LyricResponse {
  if (!object(value) || typeof value.format !== 'string' || !(value.bytes instanceof Uint8Array)) {
    throw new TypeError('A lyric response requires a format string and detached bytes.');
  }
  return { format: value.format, bytes: Buffer.from(value.bytes) };
}

function metadata(value: unknown): LyricMetadata | null {
  if (value === null) return null;
  if (!object(value)) throw new TypeError('Lyric search metadata must be an object or null.');
  const result: LyricMetadata = {};
  for (const key of metadataStrings) {
    const entry = value[key];
    if (entry === undefined) continue;
    if (entry !== null && typeof entry !== 'string') throw new TypeError(`Lyric metadata ${key} must be text or null.`);
    result[key] = entry;
  }
  for (const key of ['Length', 'Offset'] as const) {
    const entry = value[key];
    if (entry === undefined) continue;
    if (entry !== null && !int64(entry)) throw new TypeError(`Lyric metadata ${key} requires exact Int64 ticks or null.`);
    result[key] = entry === null ? null : BigInt(entry);
  }
  if (value.IsSynced !== undefined) {
    if (value.IsSynced !== null && typeof value.IsSynced !== 'boolean') throw new TypeError('Lyric metadata IsSynced must be boolean or null.');
    result.IsSynced = value.IsSynced;
  }
  return result;
}

/** Transfer Node-owned values out of the plugin call before it settles. The
 * provider owns and closes upstream readers inside search/getLyrics. */
export function copyLyricProviderResult(method: 'search', value: unknown): LyricProviderResult[];
export function copyLyricProviderResult(method: 'getLyrics', value: unknown): LyricResponse | null;
export function copyLyricProviderResult(method: PropertyKey, value: unknown): LyricProviderResult[] | LyricResponse | null;
export function copyLyricProviderResult(method: PropertyKey, value: unknown): LyricProviderResult[] | LyricResponse | null {
  if (method === 'getLyrics') return value === null ? null : response(value);
  if (!Array.isArray(value)) throw new TypeError('Lyric search must return an array.');
  const entries: readonly unknown[] = value;
  const seen = new Set<string>();
  return entries.map(entry => {
    if (!object(entry) || typeof entry.id !== 'string' || !entry.id || typeof entry.providerName !== 'string') {
      throw new TypeError('A lyric search entry requires id and providerName strings.');
    }
    if (seen.has(entry.id)) throw new TypeError('Duplicate lyric search result identifier.');
    seen.add(entry.id);
    return { id: entry.id, providerName: entry.providerName, metadata: metadata(entry.metadata), lyrics: response(entry.lyrics) };
  });
}
