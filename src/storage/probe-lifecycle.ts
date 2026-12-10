import { dateText, dateTicks } from '../library/records.js';
import { ordinalIgnoreCaseKey } from './ordinal-comparer.js';
import type { StorageTimestamp } from './contracts.js';

interface ProbeItem {
  Type?: unknown;
  Path?: string | null;
  IsFileProtocol?: boolean | null;
  IsCompleteMedia?: boolean | null;
  SourceType?: string | number | null;
  Tags?: readonly (string | null)[] | null;
  DateModified?: string | null;
  RunTimeTicks?: bigint | number | null;
  TotalBitrate?: bigint | number | null;
  IsVirtualItem?: boolean;
  IsShortcut?: boolean;
  IsPlaceHolder?: boolean;
}

const videoTypes = new Set(['Movie', 'Video', 'Episode', 'MusicVideo', 'Trailer']);
export function probeItemType(item: Pick<ProbeItem, 'Type'>): string {
  const type = String(item.Type ?? '');
  return type.slice(type.lastIndexOf('.') + 1);
}
export const probeIsVideo = (item: Pick<ProbeItem, 'Type'>) => videoTypes.has(probeItemType(item));
export const supportsProbeMetadata = (item: Pick<ProbeItem, 'Type'>) => probeIsVideo(item) || ['Audio', 'AudioBook', 'Book'].includes(probeItemType(item));
export const probeFileProtocol = (item: ProbeItem) => item.IsFileProtocol ?? Boolean(item.Path && !/^(?:http|rtsp|rtmp|rtp|ftp|udp)/iu.test(item.Path) && !item.Path.includes('://'));
export const probeCompleteMedia = (item: ProbeItem) => item.IsCompleteMedia ?? (item.SourceType !== 'Channel' || !(item.Tags ?? []).some(tag => {
  if (tag === null) throw new TypeError('value is not iterable');
  return ordinalIgnoreCaseKey(tag) === 'LIVESTREAM';
}));

export function normalizeProbeFileDate(value: StorageTimestamp) {
  const text = value instanceof Date ? value.toISOString() : `${value}`;
  // AList exposes RFC3339 timestamps with offsets and up to nanosecond precision.
  // Native file times compare at 100 ns precision; retain that precision when
  // normalizing the transport timestamp instead of rounding through Date.
  const match = /^(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/u.exec(text);
  return match ? new Date(match[1].replace(' ', 'T') + match[3]).toISOString().slice(0, 19) + '.' + (match[2] ?? '').padEnd(7, '0').slice(0, 7) + 'Z' : dateText(text);
}

export function probeFileChanged(item: Pick<ProbeItem, 'DateModified'>, modified: StorageTimestamp | null | undefined): boolean {
  if (modified == null) return false;
  const difference = dateTicks(item.DateModified) - dateTicks(normalizeProbeFileDate(modified));
  return (difference < 0n ? -difference : difference) > 10000000n;
}

export function missingProbeInfo(item: ProbeItem): boolean {
  if (item.RunTimeTicks != null || item.TotalBitrate != null || item.IsVirtualItem || item.IsShortcut || !probeFileProtocol(item)) return false;
  return probeIsVideo(item) ? !item.IsPlaceHolder && probeCompleteMedia(item) : ['Audio', 'AudioBook'].includes(probeItemType(item));
}

export function probeExternalFilesChanged(previous: readonly (string | null)[] | null = [], candidates: readonly string[] = []): boolean {
  // Native comparison uses an ordinal saved set against the first spelling of
  // each path in an ordinal-ignore-case discovered set.
  const discovered = new Map<string, string>();
  for (const filename of candidates) if (!discovered.has(ordinalIgnoreCaseKey(filename))) discovered.set(ordinalIgnoreCaseKey(filename), filename);
  const stored = new Set(previous);
  return stored.size !== discovered.size || [...discovered.values()].some(filename => !stored.has(filename));
}

export function probeFetchDecision(
  item: ProbeItem, options: { MetadataRefreshMode?: string | null; EnableRemoteContentProbe?: boolean | null } = {}
) {
  if (!supportsProbeMetadata(item)) return 'unsupported-type';
  if (options.MetadataRefreshMode === 'None') return 'metadata-disabled';
  if (probeIsVideo(item) && item.IsPlaceHolder) return 'placeholder';
  if (probeIsVideo(item) && !probeCompleteMedia(item)) return 'incomplete-media';
  if (item.IsVirtualItem) return 'virtual-item';
  if (!options.EnableRemoteContentProbe && !probeFileProtocol(item)) return 'remote-probe-disabled';
  return null;
}
