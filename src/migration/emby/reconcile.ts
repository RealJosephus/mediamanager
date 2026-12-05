import { same } from './format.js';
import { isMarkerField, matchesMarker } from './chapter-markers.js';
import { mergeProviderIds } from './provider-ids.js';
import type { ExchangeChange, ExchangeChapter, ExchangeEndpoint, ExchangeReport, ExchangeRows, ExchangeStream,
  RetainFieldBaseline, RetainRowBaseline } from './exchange-contracts.js';

function legacyChapterFields(chapters: readonly ExchangeChapter[] | null | undefined) {
  if (!chapters) throw new TypeError('Expected native chapter records');
  return chapters.map(({ ImageDateModified, ...row }) => row);
}

const streamTypes = {
  jellyfin: ['Audio', 'Video', 'Subtitle', 'EmbeddedImage', 'Data', 'Lyric'],
  emby: ['Unknown', 'Audio', 'Video', 'Subtitle', 'EmbeddedImage', 'Attachment', 'Data'],
};
type IndexedStream = ExchangeStream & { StreamIndex: number };
const indexed = (row: ExchangeStream): row is IndexedStream => row.StreamIndex !== null;
const byStreamIndex = (rows?: readonly ExchangeStream[] | null) => new Map(rows?.filter(indexed).map(row => [row.StreamIndex, row]));
const streamKind = (types: readonly string[], ordinal: ExchangeStream['StreamType']): string | undefined =>
  ordinal === null ? undefined : types[ordinal];
type StreamIssue = (status: 'conflict' | 'origin-only', detail: string) => void;
type ProviderStateByItem = ReadonlyMap<string, ReadonlyMap<string, unknown>>;
interface ReconcileOptions {
  legacyChapters?: boolean;
  sourceType?: ExchangeEndpoint;
  pendingProviders?: ProviderStateByItem;
  pendingProviderEdits?: ProviderStateByItem;
  legacyProviderItems?: ReadonlySet<string> | false | null;
  rememberTargetEdit?(id: string, provider: string): void;
  sourceHasSearchHistory?: boolean;
  retainFieldBaseline?: RetainFieldBaseline;
  retainRowBaseline?: RetainRowBaseline | null;
}

// Receipts store each endpoint's native rows. Translate only the comparison and
// write projection, so an earlier receipt and an untouched origin remain usable.
function projectStreams(rows: readonly ExchangeStream[], target: readonly ExchangeStream[] | null | undefined,
  previousSource: readonly ExchangeStream[] | null | undefined, previousTarget: readonly ExchangeStream[] | null | undefined,
  sourceType: ExchangeEndpoint, issue?: StreamIssue) {
  const sourceKinds = streamTypes[sourceType];
  const targetKinds = sourceType === 'emby' ? streamTypes.jellyfin : streamTypes.emby;
  const existing = byStreamIndex(target);
  const beforeSource = byStreamIndex(previousSource);
  const beforeTarget = byStreamIndex(previousTarget);
  const result = new Map<number, IndexedStream>();
  for (const row of existing.values()) {
    const kind = streamKind(targetKinds, row.StreamType);
    if (kind === undefined || !sourceKinds.includes(kind)) result.set(row.StreamIndex, row);
  }
  for (const row of rows) {
    if (!indexed(row)) continue;
    const index = row.StreamIndex;
    const kind = streamKind(sourceKinds, row.StreamType);
    const mapped = kind === undefined ? -1 : targetKinds.indexOf(kind);
    const current = existing.get(index);
    if (mapped < 0) {
      issue?.('origin-only', 'stream ' + index + ' has no target type for ' + (kind ?? row.StreamType));
      if (current) result.set(index, current);
    } else if (result.has(index)) {
      issue?.('conflict', 'stream ' + index + ' is occupied by a target-only type');
    } else if (current && current.StreamType === row.StreamType &&
        beforeSource.get(index)?.StreamType === row.StreamType && beforeTarget.get(index)?.StreamType === row.StreamType) {
      // Older writers copied the ordinal. Neither endpoint proves which type is
      // correct until it has been re-probed or explicitly corrected.
      issue?.('conflict', 'stream ' + index + ' retains the same ordinal with different native meanings; verify against the media');
      result.set(index, current);
    } else {
      const stream: IndexedStream = { ...row, StreamType: mapped };
      if (current) {
        // An older catalog can describe the track without knowing this flag.
        if (!Object.hasOwn(current, 'IsHearingImpaired')) delete stream.IsHearingImpaired;
        else if (!Object.hasOwn(row, 'IsHearingImpaired')) stream.IsHearingImpaired = current.IsHearingImpaired;
      }
      result.set(index, stream);
    }
  }
  return [...result.values()].sort((a, b) => a.StreamIndex - b.StreamIndex);
}

// Compare each endpoint with its own last projection. The target can legitimately
// have lower precision or a different set of expressible fields.
export function changesBetween(source: ExchangeRows, target: ExchangeRows, baseSource: ExchangeRows, baseTarget: ExchangeRows, report: ExchangeReport, {
  legacyChapters = false, sourceType, pendingProviders, pendingProviderEdits, legacyProviderItems, rememberTargetEdit,
  sourceHasSearchHistory = true, retainFieldBaseline, retainRowBaseline,
}: ReconcileOptions = {}): ExchangeChange[] {
  const changes: ExchangeChange[] = [];
  for (const key of new Set([...source.keys(), ...baseSource.keys(), ...target.keys(), ...baseTarget.keys()])) {
    let value = source.get(key), before = baseSource.get(key);
    const current = target.get(key);
    let previous = baseTarget.get(key);
    const [kind, id] = key.split('/');
    if (kind === 'search' && !sourceHasSearchHistory) continue;
    const pending = kind === 'item' && pendingProviders?.get(id);
    const owed = kind === 'item' && pendingProviderEdits?.get(id);
    const legacy = kind === 'item' && Boolean(legacyProviderItems && legacyProviderItems.has(id));
    const targetProviderEdit = current && previous?.Providers && !same(current.Providers, previous.Providers);
    // Both native writers replace these relations by index. With an unknown
    // key we cannot identify the corresponding target row, including index 0.
    const invalidChapters = value?.Chapters?.some(row => row.ChapterIndex === null) || current?.Chapters?.some(row => row.ChapterIndex === null);
    const invalidStreams = value?.Streams?.some(row => row.StreamIndex === null) || current?.Streams?.some(row => row.StreamIndex === null);
    const writable = (field: string) => !(field === 'Streams' && invalidStreams || field === 'Chapters' && invalidChapters);
    if (invalidChapters || invalidStreams) {
      for (const field of ['Chapters', 'Streams'].filter(name => !writable(name))) {
        retainFieldBaseline?.(key, field);
        report('conflict', kind, id, field, 'preserved because a native row has no usable index');
      }
      if (!value) { retainRowBaseline?.(key); continue; }
    }
    if (sourceType && !invalidStreams && value?.Streams && (value.Streams.length || current?.Streams?.length || before?.Streams?.length)) {
      const priorStreams = before?.Streams;
      const project = (rows: readonly ExchangeStream[], issue?: StreamIssue) =>
        projectStreams(rows, current?.Streams, priorStreams, previous?.Streams, sourceType, issue);
      value = { ...value, Streams: project(value.Streams, (status, detail) => report(status, kind, id, 'Streams', detail)) };
      if (before?.Streams) before = { ...before, Streams: project(before.Streams) };
      if (previous?.Streams && current?.Streams) {
        const tracks = byStreamIndex(current.Streams);
        // Older receipts omitted the flag. A still-empty target can accept
        // a newly visible source value without inventing a target edit.
        previous = { ...previous, Streams: previous.Streams.map(track => {
          const now = track.StreamIndex === null ? undefined : tracks.get(track.StreamIndex);
          return !Object.hasOwn(track, 'IsHearingImpaired') && now?.IsHearingImpaired === null
            ? { ...track, IsHearingImpaired: null } : track;
        }) };
      }
    }
    if (same(value, before)) {
      if (!value || !current) {
        if ((value || current) && !same(current, previous)) retainRowBaseline?.(key);
        continue;
      }
      if (!pending && !owed && !legacy && !targetProviderEdit
        && !(retainFieldBaseline && previous && !same(current, previous))) continue;
    }
    if (!value) {
      if (!current) continue;
      if (!same(current, previous)) {
        retainRowBaseline?.(key);
        report('conflict', kind, id, 'deletion', 'target has edits');
        continue;
      }
      changes.push({ key, value: null, fields: [] });
      continue;
    }
    if (!current) {
      if (previous) {
        retainRowBaseline?.(key);
        report('conflict', kind, id, 'deletion', 'target removed a source-edited object');
        continue;
      }
      if (value.Providers)
        value = { ...value, Providers: mergeProviderIds(value.Providers, [], [], [], {
          targetType: sourceType === 'jellyfin' ? 'emby' : 'jellyfin',
          issue: (status, reason, evidence) => report(status, kind, id, 'Providers', reason, evidence),
        }) };
      changes.push({ key, value, fields: Object.keys(value).filter(writable) });
      continue;
    }
    const changed: string[] = [];
    for (const name of Object.keys(value)) {
      if (!writable(name)) continue;
      if (name === 'Providers') {
        const merged = mergeProviderIds(value.Providers, current.Providers, before?.Providers, previous?.Providers, {
          pending, owed, legacy, targetType: sourceType === 'jellyfin' ? 'emby' : 'jellyfin',
          issue: (status, reason, evidence) => report(status, kind, id, name, reason, evidence),
          rememberTargetEdit: provider => rememberTargetEdit?.(id, provider),
        });
        if (!same(merged, current.Providers ?? [])) {
          value = { ...value, Providers: merged };
          changed.push(name);
        }
        continue;
      }
      if (same(value[name], current[name]) || matchesMarker(name, value[name], current[name])) continue;
      const targetEdited = previous && !same(previous[name], current[name]);
      if (same(value[name], before?.[name])) {
        if (targetEdited && previous && Object.hasOwn(before ?? {}, name) && Object.hasOwn(previous, name)) retainFieldBaseline?.(key, name);
        continue;
      }
      if (name === 'Chapters' && legacyChapters && before?.Chapters && previous?.Chapters) {
        const input = legacyChapterFields(value.Chapters), output = legacyChapterFields(current.Chapters);
        if (same(input, legacyChapterFields(before.Chapters)) || same(input, output)) continue;
        if (same(output, legacyChapterFields(previous.Chapters))) changed.push(name);
        else report('conflict', kind, id, name, 'older exchange stored typed markers as ordinary chapters');
        continue;
      }
      if (isMarkerField(name) && !Object.hasOwn(previous ?? {}, name) && !Object.hasOwn(before ?? {}, name)) {
        // Older exchanges did not track marker semantics. Fill an empty target;
        // its existing native markers predate our ability to compare edits.
        if (value[name] && current[name] === null) changed.push(name);
        else if (value[name]) report('conflict', kind, id, name, 'pre-existing or unrepresentable target markers');
        continue;
      }
      if (!before || !previous) {
        retainRowBaseline?.(key);
        report('conflict', kind, id, name, before || previous
          ? 'only one endpoint has a comparison baseline' : 'identity already exists on the target');
        continue;
      }
      if (targetEdited) {
        retainFieldBaseline?.(key, name);
        report('conflict', kind, id, name, 'both endpoints edited');
        continue;
      }
      changed.push(name);
    }
    if (changed.length) changes.push({ key, value, fields: changed });
  }
  return changes;
}
