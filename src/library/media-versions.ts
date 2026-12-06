import path from 'node:path';
import { idKey, sameId, nonemptyId, VIDEO_TYPES } from './records.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import invariantCharUpperMap from '../core/resources/invariant-char-upper.json' with { type: 'json' };
import { sortNative } from '../core/native-sort.js';

interface VersionItem {
  Id: string;
  Type?: string | null;
  SortName?: string | null;
  PrimaryVersionId?: string | null;
}
type VersionLink = { ParentId: string; ChildId: string | null; ChildType: number | string; SortOrder: number };
type VersionState<Item extends VersionItem> = { links: readonly VersionLink[]; byId: ReadonlyMap<string, Item> };
type VersionEntry<Item> = { item: Item; type: 'Default' | 'Grouping' };
type SourcePath = { Path?: string | null };
interface SourceItem extends SourcePath, VersionItem {
  Type: string;
  Name?: string | null;
  VideoType?: string | number | null;
  IsoType?: string | number | null;
  Video3DFormat?: unknown;
  IsPlaceHolder?: boolean;
  AdditionalParts?: { length: number } | null;
}
interface OrderableMediaSource extends SourcePath {
  Id?: string | null;
  Type?: string | number | null;
  VideoType?: string | number | null;
  Video3DFormat?: unknown;
  MediaStreams?: readonly ({ Type?: string | number | null; Width?: number | null } | null)[] | null;
}
const discTypes: ReadonlySet<unknown> = new Set(['Dvd', 'BluRay']);
const isVideoType = (type: VersionItem['Type']) => type != null && VIDEO_TYPES.has(type);
const invariantUppercase: Readonly<Record<string, string | undefined>> = invariantCharUpperMap;

export function versionChildren<Item extends VersionItem>(item: Pick<Item, 'Id'>, state: VersionState<Item>, type: number) {
  const entries = state.links.filter(link => sameId(link.ParentId, item.Id) && Number(link.ChildType) === type)
    .sort((a, b) => a.SortOrder - b.SortOrder).map(link => state.byId.get(idKey(link.ChildId))).filter(entry => entry != null);
  return type === 3 ? entries.filter(entry => isVideoType(entry.Type)).sort((a, b) => String(a.SortName ?? '').localeCompare(String(b.SortName ?? ''))) : entries;
}

export function mediaVersions<Item extends VersionItem>(item: Item, state: VersionState<Item>): VersionEntry<Item>[] {
  if (!isVideoType(item.Type)) return [{ item, type: 'Default' }];
  let primary = nonemptyId(item.PrimaryVersionId) ? state.byId.get(idKey(item.PrimaryVersionId)) : null;
  if (!primary || !isVideoType(primary.Type)) primary = null;
  const primaryLinked = primary ? versionChildren(primary, state, 3) : [];
  const grouped: VersionEntry<Item>[] = [{ item, type: 'Default' }, ...versionChildren(item, state, 3).map(item => ({ item, type: 'Grouping' } as const))];
  if (primary) grouped.push({ item: primary, type: primaryLinked.some(entry => sameId(entry.Id, item.Id)) ? 'Grouping' : 'Default' },
    ...primaryLinked.map(item => ({ item, type: 'Grouping' } as const)));
  const all = [...grouped, ...grouped.filter(entry => isVideoType(entry.item.Type))
    .flatMap(entry => versionChildren(entry.item, state, 2).map(item => ({ item, type: 'Default' } as const)))];
  const unique = new Map<string, VersionEntry<Item>>();
  for (const entry of all) if (!unique.has(idKey(entry.item.Id))) unique.set(idKey(entry.item.Id), entry);
  return [...unique.values()];
}

export function mediaSourceCount<Item extends VersionItem & { Type: string }>(item: Item, state: VersionState<Item>, seen = new Set<string>()): number {
  const primary = nonemptyId(item.PrimaryVersionId) && state.byId.get(idKey(item.PrimaryVersionId));
  if (primary && VIDEO_TYPES.has(primary.Type)) {
    if (!seen.has(idKey(primary.Id))) { seen.add(idKey(primary.Id)); return mediaSourceCount(primary, state, seen); }
    item = primary;
  }
  // The native count includes unresolved local links, but only resolved video group links.
  return 1 + versionChildren(item, state, 3).length + state.links.filter(link => sameId(link.ParentId, item.Id) && Number(link.ChildType) === 2).length;
}

const invariantCharUpper = (character: string) => invariantUppercase[character] ?? character;

export function commonVersionPrefix(names: readonly string[]) {
  if (!names.length) return '';
  let prefix = names[0];
  for (const name of names.slice(1)) {
    let count = 0;
    while (count < Math.min(prefix.length, name.length) && invariantCharUpper(prefix[count]) === invariantCharUpper(name[count])) count++;
    prefix = prefix.slice(0, count);
  }
  if (names.some(name => name.length === prefix.length)) return prefix;
  const decimal = (index: number) => index > 0 && prefix[index] === '.' && /\p{Nd}/u.test(prefix[index - 1])
    && (index + 1 < prefix.length ? /\p{Nd}/u.test(prefix[index + 1]) : names.every(name => name.length > index + 1 && /\p{Nd}/u.test(name[index + 1])));
  let cut = prefix.length;
  while (cut > 0 && (!'-_.'.includes(prefix[cut - 1]) || decimal(cut - 1))) cut--;
  if (!cut) { cut = prefix.length; while (cut > 0 && prefix[cut - 1] !== ' ') cut--; }
  return prefix.slice(0, cut);
}

export const isFileSource = (item: SourcePath) => !item.Path || !/^(?:rtsp|rtmp|http|rtp|ftp|udp)/i.test(item.Path) && !/^[a-z][a-z\d+.-]*:\/\//i.test(item.Path);
export const sourceFileName = (item: { Path: string }) => path.win32.basename(item.Path, path.win32.extname(item.Path));

export function mediaSourceName<Item extends SourceItem>(item: Item, queriedItem: Item, state: VersionState<Item>, prefix?: string | null) {
  const terms: (string | null | undefined)[] = [];
  if (isFileSource(item) && item.Path) {
    const displayName = sourceFileName({ Path: item.Path });
    const addSuffix = (common: string | null | undefined) => {
      if (common && displayName.length > common.length && ordinalIgnoreCaseEquals(displayName.slice(0, common.length), common)) {
        const suffix = displayName.slice(common.length).replace(/^[ _.-]+/, '');
        if (suffix.trim()) terms.push(suffix);
      }
    };
    addSuffix(prefix);
    if (!terms.length && versionChildren(queriedItem, state, 2).length) {
      const sourcePath = queriedItem.Path;
      if (sourcePath == null) throw Object.assign(new TypeError(`The "path" argument must be of type string. Received ${sourcePath}`), {
        code: 'ERR_INVALID_ARG_TYPE',
      });
      const directory = discTypes.has(queriedItem.VideoType) && !queriedItem.IsPlaceHolder && !queriedItem.AdditionalParts?.length
        ? sourcePath : path.win32.dirname(sourcePath);
      addSuffix(path.win32.basename(directory));
    }
    if (!terms.length) terms.push(displayName);
  }
  if (!terms.length) terms.push(item.Name);
  if (VIDEO_TYPES.has(item.Type)) {
    if (item.Video3DFormat != null) terms.push('3D');
    if (item.VideoType === 'BluRay' || item.VideoType === 'Iso' && item.IsoType === 'BluRay') terms.push('Bluray');
    else if (item.VideoType === 'Dvd' || item.VideoType === 'Iso' && item.IsoType === 'Dvd') terms.push('DVD');
    else if (item.VideoType === 'Iso' && item.IsoType == null) terms.push('ISO');
  }
  return terms.join('/');
}

const videoStream = (source: OrderableMediaSource) => {
  const { MediaStreams } = source;
  if (MediaStreams == null) throw new TypeError(`Cannot read properties of ${MediaStreams} (reading 'find')`);
  return MediaStreams.find(stream => {
    if (stream == null) throw new TypeError(`Cannot read properties of ${stream} (reading 'Type')`);
    return stream.Type === 'Video';
  });
};
const width = (source: OrderableMediaSource) => videoStream(source)?.Width ?? 0;

// MediaSourceWidthComparator compares only identical paths, distinguishes an
// absent video stream, and retains the CLR's unchecked Int32 subtraction.
export function compareMediaSourceWidth(a: OrderableMediaSource | null | undefined, b: OrderableMediaSource | null | undefined) {
  if (a == null) return b == null ? 0 : -1;
  if (b == null) return 1;
  const samePath = a.Path == null ? b.Path == null : b.Path != null && ordinalIgnoreCaseEquals(a.Path, b.Path);
  if (!samePath) return 0;
  const first = videoStream(a), second = videoStream(b);
  if (first == null) return second == null ? 0 : -1;
  if (second == null) return 1;
  return ((first.Width ?? 0) - (second.Width ?? 0)) | 0;
}

export function sortMediaSources<Source extends OrderableMediaSource>(sources: Source[], preferredId?: string | null, playback = false) {
  // LINQ evaluates every playback width key before ordering/filtering, even
  // for a single source or a Placeholder later excluded from the result.
  const widths = playback ? new Map(sources.map(source => [source, width(source)])) : null;
  return sortNative(sources, (a, b) => Number(preferredId != null && ordinalIgnoreCaseEquals(b.Id ?? '', preferredId)) - Number(preferredId != null && ordinalIgnoreCaseEquals(a.Id ?? '', preferredId))
    || Number(a.VideoType !== 'VideoFile') - Number(b.VideoType !== 'VideoFile')
    || Number(a.Video3DFormat != null) - Number(b.Video3DFormat != null)
    || (widths ? (widths.get(b) ?? 0) - (widths.get(a) ?? 0) : -Math.sign(compareMediaSourceWidth(a, b))))
    .filter(source => !playback || source.Type !== 'Placeholder');
}
