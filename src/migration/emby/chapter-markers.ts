import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { failureProperty } from '../../core/operation-failure.js';
import { embyMarkerProviderName, mediaSegmentProviderId } from '../../library/media-segment-service.js';
import { exactInteger, statement, writeStatement } from './format.js';
import { addSkipperMarker, blocksSkipperAddition, skipperProvider, updateSkipperMarker } from '../intro-skipper.js';
import type { AttachedSkipperLayout, SkipperInterval } from '../intro-skipper.js';
import type { ExchangeChapter, ExchangeEndpoint, ExchangeReport, ExchangeRow, RetainFieldBaseline } from './exchange-contracts.js';

export const markerProviderId = mediaSegmentProviderId(embyMarkerProviderName);
const intro = 'IntroSkip', credits = 'CreditsSkip';
const markerFields = [intro, credits] as const;
const nativeTypes = { [intro]: 5, [credits]: 4 };
const chapterTypes = { [intro]: [1, 2], [credits]: [3] };
const chapterNames = ['Chapter', 'Intro Start', 'Intro End', 'Credits Start'];
type MarkerField = (typeof markerFields)[number];
type TickValue = SkipperInterval['StartTicks'];
export type MarkerRange = { StartTicks: TickValue; EndTicks: TickValue | null };
export type MarkerCatalogItem = ExchangeRow & Partial<Record<MarkerField, MarkerRange | null>>;
type MarkerDatabase = Pick<DatabaseSync, 'prepare' | 'exec'>;
type NativeItemKey = string | number | bigint;
type NativeRow = Record<string, SQLOutputValue>;
export const isMarkerField = (name: string): name is MarkerField => Object.hasOwn(nativeTypes, name);
export function chapterMarkerName(type: SQLOutputValue | undefined) {
  const index = String(type ?? 0);
  return /^[0-3]$/u.test(index) ? ['Chapter', 'IntroStart', 'IntroEnd', 'CreditsStart'][Number(index)] : 'Unknown';
}

export function matchesMarker(field: string, a: unknown, b: unknown) {
  if (field !== credits || !a || !b || failureProperty(a, 'StartTicks') !== failureProperty(b, 'StartTicks')) return false;
  const leftEnd = failureProperty(a, 'EndTicks'), rightEnd = failureProperty(b, 'EndTicks');
  return leftEnd === null || rightEnd === null || leftEnd === rightEnd;
}

function isTick(value: unknown): value is TickValue {
  return typeof value === 'bigint' || typeof value === 'number' || typeof value === 'string';
}
function comparableTick(value: SQLOutputValue | undefined): bigint | undefined {
  if (!isTick(value) || typeof value === 'number' && !Number.isSafeInteger(value)
    || typeof value === 'string' && !/^[0-9]+$/u.test(value)) return undefined;
  const ticks = BigInt(value);
  return ticks >= 0n && ticks <= 9223372036854775807n ? ticks : undefined;
}

// A missing field represents a native layout we cannot safely edit. Null means
// that this kind is representable and is genuinely absent.
export function readMarkers<T extends MarkerCatalogItem>(db: MarkerDatabase, type: ExchangeEndpoint, items: { get(key: NativeItemKey): T | undefined; set(key: NativeItemKey, value: T): void },
  itemGuid: (key: NativeItemKey) => string | null | undefined, report: ExchangeReport) {
  const emby = type === 'emby';
  const sql = emby
    ? 'SELECT ItemId,MarkerType,StartPositionTicks,Name,ImagePath,ImageDateModified FROM Chapters3 WHERE MarkerType<>0 ORDER BY ItemId,ChapterIndex'
    : 'SELECT ItemId,Type,StartTicks,EndTicks FROM MediaSegments ORDER BY ItemId,rowid';
  let owner: NativeItemKey | undefined, group: NativeRow[] = [];
  const finish = () => {
    if (owner === undefined) return;
    const item = items.get(owner);
    if (!item) return;
    const id = itemGuid(owner);
    const runtime = item.RunTimeTicks == null ? null : exactInteger(item.RunTimeTicks);
    for (const field of markerFields) {
      if (emby && field === credits && group.some(row => chapterMarkerName(Number(row.MarkerType)) === 'Unknown')) {
        delete item[field];
        report('origin-only', 'item', id, field, 'unknown native marker types may describe additional credit boundaries');
        continue;
      }
      const candidates = group.filter(row => emby
        ? chapterTypes[field].includes(Number(row.MarkerType)) : Number(row.Type) === nativeTypes[field]);
      if (!candidates.length) continue;
      let start: SQLOutputValue | undefined, end: SQLOutputValue | undefined;
      if (emby) {
        const times = (marker: number) => candidates.filter(row => Number(row.MarkerType) === marker);
        const starts = times(chapterTypes[field][0]), ends = times(2);
        if (starts.length === 1 && (field === credits || ends.length === 1)) {
          start = starts[0].StartPositionTicks;
          end = field === credits ? null : ends[0].StartPositionTicks;
        }
      } else if (candidates.length === 1) {
        start = candidates[0].StartTicks;
        end = candidates[0].EndTicks;
      }
      const startOnly = emby && field === credits && start != null;
      const startTick = comparableTick(start), endTick = comparableTick(end);
      const valid = startTick != null && (runtime == null || startTick < runtime)
        && (startOnly || (endTick != null && endTick > startTick
          && (runtime == null || endTick <= runtime)
          && (field !== credits || endTick === runtime)));
      if (valid) item[field] = { StartTicks: String(startTick), EndTicks: startOnly ? null : String(endTick) };
      else {
        delete item[field];
        report('origin-only', 'item', id, field,
          'incomplete, duplicate or invalid boundaries, or credits do not end at the known runtime');
      }
    }
    items.set(owner, item);
    for (const row of group) {
      const value = Number(emby ? row.MarkerType : row.Type);
      if (!(emby ? [1, 2, 3] : [4, 5]).includes(value))
        report('origin-only', 'item', id, emby ? 'Chapters3.MarkerType' : 'MediaSegments.Type', String(value));
      else if (emby && (row.ImagePath || row.ImageDateModified || (row.Name && row.Name !== chapterNames[value])))
        report('origin-only', 'item', id, 'Chapters3.MarkerMetadata', 'native marker label or artwork retained in the origin');
    }
  };
  for (const row of statement(db, sql).iterate()) {
    const item = row.ItemId;
    if (!isTick(item)) continue;
    if (owner !== item) {
      finish();
      owner = item;
      group = [];
    }
    group.push(row);
  }
  finish();
}

// Native chapter indexes are also used to request chapter images. Keep them
// intact, moving a marker only if an ordinary chapter explicitly needs its slot.
function freeIndex(used: ReadonlySet<number>) {
  let largest = -1;
  for (const index of used) if (index > largest) largest = index;
  if (largest < 2147483647) return largest + 1;
  for (let index = 0; index <= largest; index++) if (!used.has(index)) return index;
  throw new Error('No free Emby chapter index');
}

function chapterIndex(value: SQLOutputValue) {
  if (typeof value !== 'number') throw new TypeError('Expected a numeric native chapter index');
  return value;
}
export function reserveChapterIndexes(db: MarkerDatabase, item: number | bigint, chapters: readonly ExchangeChapter[]) {
  const wanted = new Set(chapters.map(chapter => chapter.ChapterIndex).filter(index => index !== null));
  const markers = writeStatement(db, `SELECT ChapterIndex FROM Chapters3 WHERE ItemId=? AND MarkerType<>0
    AND typeof(ChapterIndex)='integer' AND ChapterIndex BETWEEN -2147483648 AND 2147483647 ORDER BY ChapterIndex`).all(item);
  const indexes = markers.map(row => chapterIndex(row.ChapterIndex));
  const used = new Set([...wanted, ...indexes]);
  for (const ChapterIndex of indexes) {
    if (!wanted.has(ChapterIndex)) continue;
    const index = freeIndex(used);
    writeStatement(db, 'UPDATE Chapters3 SET ChapterIndex=? WHERE ItemId=? AND ChapterIndex=?').run(index, item, ChapterIndex);
    used.add(index);
  }
}

function skipperInterval(value: MarkerRange): SkipperInterval {
  if (value.EndTicks == null) throw new TypeError('Cannot convert null to a BigInt');
  return { StartTicks: value.StartTicks, EndTicks: value.EndTicks };
}
export function writeMarker(db: MarkerDatabase, type: ExchangeEndpoint, item: NativeItemKey, id: string, field: MarkerField,
  value: MarkerRange | null | undefined, target: MarkerCatalogItem | null | undefined, runtime: TickValue | null | undefined,
  report: ExchangeReport, creditsEnd: 'preserve' | 'runtime' = 'preserve', skipperLayout?: AttachedSkipperLayout,
  retainFieldBaseline?: RetainFieldBaseline) {
  const itemKey = 'item/' + id;
  if (target && !Object.hasOwn(target, field)) {
    retainFieldBaseline?.(itemKey, field);
    report('conflict', 'item', id, field, 'target contains native markers with ambiguous or unrepresentable bounds');
    return;
  }
  if (!value && !target?.[field]) return;
  if (value && field === credits && value.EndTicks === null && type === 'jellyfin') {
    const knownEnd = target?.[field]?.EndTicks;
    if (!knownEnd && (creditsEnd !== 'runtime' || runtime == null)) {
      report('origin-only', 'item', id, field, 'Emby supplies a credits start without a verified end');
      return;
    }
    value = { ...value, EndTicks: knownEnd ?? String(runtime) };
    if (!knownEnd) report('inferred', 'item', id, field, 'used the media runtime as the credits end by request');
  }
  if (value && value.EndTicks != null && ((runtime != null && BigInt(value.EndTicks) > BigInt(runtime))
      || BigInt(value.StartTicks) >= BigInt(value.EndTicks)
      || (field === credits && (runtime == null || BigInt(value.EndTicks) !== BigInt(runtime))))) {
    retainFieldBaseline?.(itemKey, field);
    report('conflict', 'item', id, field, 'target runtime differs from segment bounds');
    return;
  }
  if (value && value.EndTicks == null && (BigInt(value.StartTicks) < 0n || runtime != null && BigInt(value.StartTicks) >= BigInt(runtime))) {
    retainFieldBaseline?.(itemKey, field);
    report('conflict', 'item', id, field, 'target runtime differs from segment bounds');
    return;
  }
  if (type === 'jellyfin') {
    if (typeof item !== 'string') throw new TypeError('Jellyfin segment storage requires a text item ID');
    const segmentType = nativeTypes[field];
    const old = writeStatement(db, 'SELECT * FROM MediaSegments WHERE ItemId=? AND Type=?', true).all(item, segmentType);
    if (old.length > 1) throw new Error('Ambiguous target segment identity');
    if (old[0]?.SegmentProviderId === skipperProvider && skipperLayout) {
      if (skipperLayout === 'unknown') {
        retainFieldBaseline?.(itemKey, field);
        report('conflict','item',id,field,'unknown Intro Skipper database format');
        return;
      }
      const { Id, ItemId, StartTicks, EndTicks } = old[0];
      if (typeof Id !== 'string' || typeof ItemId !== 'string' || !isTick(StartTicks) || !isTick(EndTicks)) {
        throw new TypeError('Invalid native segment row');
      }
      if (!updateSkipperMarker(db, skipperLayout, { Id, ItemId, StartTicks, EndTicks, Type: segmentType },
        value && skipperInterval(value), report)) {
        retainFieldBaseline?.(itemKey, field);
        return;
      }
    } else if (!old.length && value && blocksSkipperAddition(db, skipperLayout, item, segmentType, value)) {
      retainFieldBaseline?.(itemKey, field);
      report('conflict','item',id,field,'Intro Skipper disabled detection or suppressed this range');
      return;
    }
    if (!value) writeStatement(db, 'DELETE FROM MediaSegments WHERE ItemId=? AND Type=?').run(item, segmentType);
    else if (old.length) writeStatement(db, 'UPDATE MediaSegments SET StartTicks=?,EndTicks=? WHERE Id=?')
      .run(BigInt(value.StartTicks), exactInteger(value.EndTicks), old[0].Id);
    else {
      const segmentId = randomUUID().toUpperCase(), start = BigInt(value.StartTicks), end = exactInteger(value.EndTicks);
      const owned = skipperLayout && addSkipperMarker(db, skipperLayout, segmentId, item, segmentType, start, end);
      if (skipperLayout && !owned) report('retained', 'item', id, field, 'kept exact ticks under the imported marker provider');
      writeStatement(db, 'INSERT INTO MediaSegments(Id,ItemId,Type,StartTicks,EndTicks,SegmentProviderId) VALUES (?,?,?,?,?,?)')
        .run(segmentId, item, segmentType, start, end, owned ? skipperProvider : markerProviderId);
    }
    return;
  }
  for (const kind of chapterTypes[field]) {
    const params = [item, kind];
    if (!value) {
      writeStatement(db, 'DELETE FROM Chapters3 WHERE ItemId=? AND MarkerType=?').run(...params);
      continue;
    }
    const ticks = exactInteger(kind === 2 ? value.EndTicks : value.StartTicks);
    const changed = writeStatement(db, 'UPDATE Chapters3 SET StartPositionTicks=? WHERE ItemId=? AND MarkerType=?').run(ticks, ...params);
    if (!changed.changes) {
      const used = new Set(writeStatement(db, `SELECT ChapterIndex FROM Chapters3 WHERE ItemId=?
        AND typeof(ChapterIndex)='integer' AND ChapterIndex BETWEEN 0 AND 2147483647`).all(item).map(r => chapterIndex(r.ChapterIndex)));
      writeStatement(db, 'INSERT INTO Chapters3(ItemId,ChapterIndex,StartPositionTicks,MarkerType,Name) VALUES (?,?,?,?,?)')
        .run(item, freeIndex(used), ticks, kind, chapterNames[kind]);
    }
  }
  // Emby's chapter writer invalidates its cached intro detection result on an edit.
  writeStatement(db, "DELETE FROM ItemExtradata WHERE ItemId=? AND ExtradataTypeId IN (SELECT ExtradataTypeId FROM ItemExtradataTypes WHERE Name='IntroDetectionExtradata')").run(item);
}
