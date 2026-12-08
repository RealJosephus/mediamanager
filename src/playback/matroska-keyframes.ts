import { checkAbort, StorageError } from '../storage/errors.js';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { StorageReadHandle, StorageReadSnapshot, StorageStat } from '../storage/contracts.js';
import type { ExactInteger } from '../storage/range.js';
import type { VirtualFileSystem } from '../storage/vfs.js';

type MatroskaStorage = Pick<VirtualFileSystem, 'stat' | 'openRead' | 'capabilities'> & Partial<Pick<VirtualFileSystem, 'openReadSnapshot'>>;
type ElementHeader = { id: bigint; start: bigint; dataStart: bigint; size: bigint | null; end: bigint | null };
type BoundedElement = ElementHeader & { end: bigint };
type MatroskaKeyframes = { TotalDuration: bigint; KeyframeTicks: bigint[] };
type SourceRevision = { size?: ExactInteger | null; version?: string | null };
type ExtractedKeyframes = MatroskaKeyframes & { source: SourceRevision };

function hasEnd(element: ElementHeader): element is BoundedElement { return element.end !== null; }

const ids = Object.freeze({
  segment: 0x18538067n,
  seekHead: 0x114d9b74n,
  seek: 0x4dbbn,
  seekId: 0x53abn,
  seekPosition: 0x53acn,
  info: 0x1549a966n,
  timestampScale: 0x2ad7b1n,
  duration: 0x4489n,
  tracks: 0x1654ae6bn,
  trackEntry: 0xaen,
  trackNumber: 0xd7n,
  trackType: 0x83n,
  cues: 0x1c53bb6bn,
  cuePoint: 0xbbn,
  cueTime: 0xb3n,
  cueTrackPositions: 0xb7n,
  cueTrack: 0xf7n,
  cueClusterPosition: 0xf1n,
});

const pageBytes = 64n * 1024n;
const maximumReadBytes = 64n * 1024n * 1024n;
const maximumSeekHeadDistance = 4n * 1024n * 1024n;
const maximumContainerBytes = 64n * 1024n * 1024n;
const maximumElements = 1000000;
const maximumInt64 = 2n ** 63n - 1n;

const invalid = (message: string) => new StorageError('invalid-response', `Invalid Matroska metadata: ${message}`);
const unsupported = (message: string) => new StorageError('not-supported', `Matroska keyframe extraction is unavailable: ${message}`);

function exactNonnegative(value: unknown, label: string) {
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw invalid(`${label} is not an exact nonnegative integer.`);
}

function sameVersion(actual: StorageStat | null | undefined, expected: SourceRevision['version'], size: SourceRevision['size']) {
  if (actual?.kind !== 'file' || actual.version == null || actual.version !== expected) return false;
  try { return exactNonnegative(actual.size, 'source size') === size; }
  catch { return false; }
}

class RangeReader {
  #pages = new Map<string, Buffer>();
  #readBytes = 0n;

  declare readonly vfs: MatroskaStorage;
  declare readonly virtualPath: string;
  declare readonly size: bigint;
  declare readonly version: string;
  declare readonly signal?: AbortSignal;
  declare readonly snapshot?: StorageReadSnapshot;

  constructor(vfs: MatroskaStorage, virtualPath: string, size: bigint, version: string, signal?: AbortSignal, snapshot?: StorageReadSnapshot) {
    Object.assign(this, { vfs, virtualPath, size, version, signal, snapshot });
  }

  async #page(start: bigint) {
    checkAbort(this.signal);
    const key = start.toString();
    const cached = this.#pages.get(key);
    if (cached) return cached;
    const end = start + pageBytes - 1n < this.size ? start + pageBytes - 1n : this.size - 1n;
    const length = end - start + 1n;
    if (this.#readBytes + length > maximumReadBytes) throw unsupported('the bounded metadata read budget was exceeded.');
    const bytes = this.snapshot ? Buffer.allocUnsafe(Number(length)) : await this.#readRange(start, end, length);
    if (this.snapshot) await this.snapshot.readAt(start, bytes);
    this.#readBytes += length;
    if (this.#pages.size >= 8) {
      const oldest = this.#pages.keys().next();
      if (!oldest.done) this.#pages.delete(oldest.value);
    }
    this.#pages.set(key, bytes);
    return bytes;
  }

  async #readRange(start: bigint, end: bigint, length: bigint) {
    let handle: StorageReadHandle | undefined;
    return withCleanup(async () => {
      try {
        handle = await this.vfs.openRead(this.virtualPath, { range: { start, end }, ifMatch: this.version, signal: this.signal });
        checkAbort(this.signal);
        if (!handle.rangeHonored || handle.version !== this.version || handle.totalSize !== this.size
          || handle.range?.start !== start || handle.range?.end !== end || handle.contentLength !== length) {
          throw unsupported('the VFS did not prove the requested source range and version.');
        }
        const chunks: Buffer[] = [];
        let received = 0n;
        for await (const chunk of handle.stream) {
          checkAbort(this.signal);
          const bytes = Buffer.from(chunk);
          received += BigInt(bytes.length);
          if (received > length) throw invalid('a source range exceeded its declared length.');
          chunks.push(bytes);
        }
        if (received !== length) throw invalid('a source range ended before its declared length.');
        return Buffer.concat(chunks);
      } catch (error) {
        checkAbort(this.signal);
        throw error;
      }
    }, [() => handle?.close()], 'Matroska range read and close failed.');
  }

  async read(offset: bigint, length: bigint) {
    offset = exactNonnegative(offset, 'range offset');
    length = exactNonnegative(length, 'range length');
    if (length > BigInt(Number.MAX_SAFE_INTEGER)) throw unsupported('one metadata value exceeds the in-memory limit.');
    if (offset > this.size || length > this.size - offset) throw invalid('an element range is outside the source.');
    if (length === 0n) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    let position = offset;
    while (position < offset + length) {
      const pageStart = position / pageBytes * pageBytes;
      const page = await this.#page(pageStart);
      const pageOffset = Number(position - pageStart);
      const count = Number((offset + length - position) < BigInt(page.length - pageOffset)
        ? offset + length - position : BigInt(page.length - pageOffset));
      chunks.push(page.subarray(pageOffset, pageOffset + count));
      position += BigInt(count);
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  }
}

function vintLength(first: number, maximum: number) {
  if (first === 0) throw invalid('an EBML variable integer has no marker bit.');
  let marker = 0x80;
  for (let length = 1; length <= maximum; length++, marker >>= 1) if ((first & marker) !== 0) return length;
  throw invalid('an EBML variable integer is too wide.');
}

async function elementHeader(reader: RangeReader, offset: bigint, boundary: bigint): Promise<ElementHeader> {
  offset = exactNonnegative(offset, 'element offset');
  boundary = exactNonnegative(boundary, 'container boundary');
  if (offset >= boundary) throw invalid('an element header starts outside its container.');
  const firstId = (await reader.read(offset, 1n))[0];
  const idLength = vintLength(firstId, 4);
  const idBytes = await reader.read(offset, BigInt(idLength));
  let id = 0n;
  for (const byte of idBytes) id = id << 8n | BigInt(byte);
  const sizeOffset = offset + BigInt(idLength);
  if (sizeOffset >= boundary) throw invalid('an element is missing its size.');
  const firstSize = (await reader.read(sizeOffset, 1n))[0];
  const sizeLength = vintLength(firstSize, 8);
  const sizeBytes = await reader.read(sizeOffset, BigInt(sizeLength));
  const marker = 1 << (8 - sizeLength);
  let size = BigInt(firstSize & (marker - 1));
  for (let index = 1; index < sizeBytes.length; index++) size = size << 8n | BigInt(sizeBytes[index]);
  const unknown = size === (1n << BigInt(7 * sizeLength)) - 1n;
  const dataStart = sizeOffset + BigInt(sizeLength);
  if (dataStart > boundary) throw invalid('an element header crosses its container boundary.');
  const end = unknown ? null : dataStart + size;
  if (end != null && end > boundary) throw invalid('an element payload crosses its container boundary.');
  return { id, start: offset, dataStart, size: unknown ? null : size, end };
}

async function eachChild(reader: RangeReader, container: ElementHeader, callback: (child: BoundedElement, count: number) => Promise<boolean | void>,
  { maximumBytes = maximumContainerBytes } = {}) {
  if (container.end == null) throw invalid('an unknown-size metadata container cannot be traversed safely.');
  if (container.end - container.dataStart > maximumBytes) throw unsupported('a metadata container exceeds the bounded parser limit.');
  let offset = container.dataStart;
  for (let count = 0; offset < container.end; count++) {
    if (count >= maximumElements) throw unsupported('a metadata container has too many elements.');
    const child = await elementHeader(reader, offset, container.end);
    if (!hasEnd(child)) throw invalid('an unknown-size child metadata element is unsupported.');
    if (await callback(child, count) === false) return false;
    if (child.end <= offset) throw invalid('an element did not advance the parser.');
    offset = child.end;
  }
  if (offset !== container.end) throw invalid('a metadata container ended between elements.');
  return true;
}

async function findChild(reader: RangeReader, container: ElementHeader, identifier: bigint, start = container.dataStart, maximumBytes = maximumContainerBytes) {
  if (container.end == null) throw invalid('an unknown-size metadata container cannot be traversed safely.');
  if (container.end - container.dataStart > maximumBytes) throw unsupported('a metadata container exceeds the bounded parser limit.');
  let offset = start;
  for (let count = 0; offset < container.end; count++) {
    if (count >= maximumElements) throw unsupported('a metadata container has too many elements.');
    const child = await elementHeader(reader, offset, container.end);
    if (!hasEnd(child)) throw invalid('an unknown-size child metadata element is unsupported.');
    if (child.id === identifier) return child;
    offset = child.end;
  }
  return undefined;
}

async function unsignedValue(reader: RangeReader, element: ElementHeader, label: string) {
  if (element.size == null || element.size > 8n) throw invalid(`${label} must contain zero to eight bytes.`);
  if (element.size === 0n) return 0n;
  const bytes = await reader.read(element.dataStart, element.size);
  let value = 0n;
  for (const byte of bytes) value = value << 8n | BigInt(byte);
  return value;
}

async function binaryIdentifier(reader: RangeReader, element: ElementHeader) {
  if (element.size == null || element.size < 1n || element.size > 4n) throw invalid('SeekID must contain a valid EBML identifier.');
  const bytes = await reader.read(element.dataStart, element.size);
  if (vintLength(bytes[0], 4) !== bytes.length) throw invalid('SeekID has a non-canonical identifier width.');
  let value = 0n;
  for (const byte of bytes) value = value << 8n | BigInt(byte);
  return value;
}

async function floatValue(reader: RangeReader, element: ElementHeader) {
  if (element.size !== 4n && element.size !== 8n) throw invalid('Duration must contain a four- or eight-byte float.');
  const bytes = await reader.read(element.dataStart, element.size);
  const value = element.size === 4n ? bytes.readFloatBE() : bytes.readDoubleBE();
  if (!Number.isFinite(value) || value < 0) throw invalid('Duration is not finite and nonnegative.');
  return value;
}

function roundedScaledDuration(value: number, scale: bigint) {
  // Preserve the CLR operation order: UInt64 scale converts to binary64, the
  // multiplication and division each round in binary64, then Convert.ToInt64
  // applies midpoint-to-even rounding.
  const scaled = value * Number(scale) / 100;
  if (!Number.isFinite(scaled) || scaled < 0 || scaled >= 2 ** 63) throw invalid('Duration exceeds the Int64 tick range.');
  const floor = Math.floor(scaled);
  const fraction = scaled - floor;
  const rounded = fraction < 0.5 ? floor : fraction > 0.5 ? floor + 1 : floor % 2 === 0 ? floor : floor + 1;
  return BigInt(rounded);
}

function scaledCueTime(value: bigint, scale: bigint) {
  if (value > maximumInt64) throw invalid('a cue time exceeds the supported Int64 input range.');
  // The pinned native extractor performs unchecked Int64 multiplication. Do
  // not reproduce its wraparound for hostile metadata: reject before the
  // multiply so a large CueTime cannot silently become a different timestamp.
  if (value !== 0n && scale > maximumInt64 / value) throw invalid('a cue time overflows the Int64 scaling intermediate.');
  const result = value * scale / 100n;
  if (result > maximumInt64) throw invalid('a cue time exceeds the Int64 tick range.');
  return result;
}

async function findSegment(reader: RangeReader): Promise<BoundedElement> {
  let offset = 0n;
  for (let count = 0; offset < reader.size && count < 32; count++) {
    if (offset > maximumSeekHeadDistance) throw unsupported('the Segment header is outside the bounded prefix scan.');
    const element = await elementHeader(reader, offset, reader.size);
    if (element.id === ids.segment) return { ...element, end: element.end ?? reader.size };
    if (element.end == null) throw invalid('an unknown-size top-level element precedes Segment.');
    offset = element.end;
  }
  throw invalid('the file has no Segment container in its bounded prefix.');
}

async function findSeekHead(reader: RangeReader, segment: BoundedElement) {
  let offset = segment.dataStart;
  for (let count = 0; offset < segment.end && count < 4096; count++) {
    if (offset - segment.dataStart > maximumSeekHeadDistance) throw unsupported('SeekHead is outside the bounded Segment scan.');
    const element = await elementHeader(reader, offset, segment.end);
    if (element.id === ids.seekHead) return element;
    if (element.end == null) throw invalid('an unknown-size Segment child precedes SeekHead.');
    offset = element.end;
  }
  throw invalid('the Segment has no supported SeekHead.');
}

async function readSeekHead(reader: RangeReader, segment: BoundedElement, seekHead: ElementHeader) {
  const requiredIds: readonly bigint[] = [ids.info, ids.tracks, ids.cues];
  const positions = new Map<bigint, bigint>();
  const visitedHeads = new Set<bigint>([seekHead.dataStart]);
  const pendingHeads: ElementHeader[] = [seekHead];
  let followed = 0;
  while (pendingHeads.length && followed < 4) {
    const currentHead = pendingHeads.shift()!;
    followed++;
    await eachChild(reader, currentHead, async child => {
      if (child.id !== ids.seek) return;
      if (child.end == null || child.end - child.dataStart > 1024n * 1024n) throw unsupported('a Seek entry exceeds the bounded parser limit.');
      const seekId = await elementHeader(reader, child.dataStart, child.end);
      if (seekId.id !== ids.seekId || seekId.size == null || seekId.size < 1n || seekId.size > 4n || seekId.end == null) throw invalid('a Seek entry does not start with a valid SeekID.');
      const target = await binaryIdentifier(reader, seekId);
      if (requiredIds.includes(target) || target === ids.seekHead) {
        if (seekId.end >= child.end) throw invalid('a required Seek entry has no SeekPosition.');
        const seekPosition = await elementHeader(reader, seekId.end, child.end);
        if (seekPosition.id !== ids.seekPosition) throw invalid('SeekPosition does not follow SeekID.');
        const position = await unsignedValue(reader, seekPosition, 'SeekPosition');
        if (position > maximumInt64) throw invalid('SeekPosition exceeds Int64.');
        if (target === ids.seekHead) {
          const absolute = segment.dataStart + position;
          if (absolute >= segment.dataStart && absolute < segment.end) {
            const nextHead = await elementHeader(reader, absolute, segment.end);
            if (nextHead.id === ids.seekHead && !visitedHeads.has(nextHead.dataStart)) {
              visitedHeads.add(nextHead.dataStart);
              pendingHeads.push(nextHead);
            }
          }
        } else if (!positions.has(target)) {
          positions.set(target, position);
        }
      }
      if (requiredIds.every(targetId => positions.has(targetId))) return false;
    }, { maximumBytes: 1024n * 1024n });
    if (requiredIds.every(targetId => positions.has(targetId))) break;
  }
  for (const target of requiredIds) if (!positions.has(target)) {
    throw invalid('SeekHead does not contain Info, Tracks, and Cues positions.');
  }
  const result = new Map<bigint, BoundedElement>();
  for (const [target, relative] of positions) {
    const absolute = segment.dataStart + relative;
    if (absolute < segment.dataStart || absolute >= segment.end) throw invalid('a SeekPosition is outside Segment.');
    const element = await elementHeader(reader, absolute, segment.end);
    if (element.id !== target) throw invalid('a SeekPosition does not address its declared element.');
    if (!hasEnd(element)) throw invalid('a sought metadata element has unknown size.');
    result.set(target, element);
  }
  return result;
}

async function readInfo(reader: RangeReader, info: BoundedElement) {
  const timestampElement = await findChild(reader, info, ids.timestampScale, info.dataStart, 1024n * 1024n);
  if (!timestampElement) throw invalid('Info has no TimestampScale.');
  const timestampScale = await unsignedValue(reader, timestampElement, 'TimestampScale');
  if (timestampScale < 1n || timestampScale > maximumInt64) throw invalid('Info has no valid TimestampScale.');
  const durationElement = await findChild(reader, info, ids.duration, timestampElement.end, 1024n * 1024n);
  const duration = durationElement ? await floatValue(reader, durationElement) : 0;
  return { timestampScale, duration };
}

async function readVideoTrack(reader: RangeReader, tracks: BoundedElement) {
  let videoTrack: bigint | undefined;
  await eachChild(reader, tracks, async child => {
    if (child.id !== ids.trackEntry) return;
    const numberElement = await findChild(reader, child, ids.trackNumber, child.dataStart, 4n * 1024n * 1024n);
    if (!numberElement) throw invalid('a TrackEntry has no TrackNumber.');
    const trackNumber = await unsignedValue(reader, numberElement, 'TrackNumber');
    const typeElement = await findChild(reader, child, ids.trackType, numberElement.end, 4n * 1024n * 1024n);
    if (!typeElement || trackNumber < 1n || trackNumber > maximumInt64) throw invalid('a TrackEntry has no valid TrackNumber followed by TrackType.');
    const trackType = await unsignedValue(reader, typeElement, 'TrackType');
    if (trackType === 1n) { videoTrack = trackNumber; return false; }
  }, { maximumBytes: 16n * 1024n * 1024n });
  if (videoTrack == null) throw invalid('Tracks has no video track.');
  return videoTrack;
}

async function readCuePosition(reader: RangeReader, cueTrackPositions: BoundedElement, segment: BoundedElement) {
  const trackElement = await findChild(reader, cueTrackPositions, ids.cueTrack, cueTrackPositions.dataStart, 1024n * 1024n);
  if (!trackElement) return { track: undefined, absoluteCluster: undefined };
  const track = await unsignedValue(reader, trackElement, 'CueTrack');
  let absoluteCluster: bigint | undefined;
  const clusterElement = await findChild(reader, cueTrackPositions, ids.cueClusterPosition, trackElement.end, 1024n * 1024n);
  if (clusterElement?.size != null && clusterElement.size >= 1n && clusterElement.size <= 8n) {
    // Native keyframe selection does not require CueClusterPosition. Parse a
    // valid value using its Segment-payload base, but do not reject a cue
    // solely because this unused optional position is absent or out of range.
    const relativeCluster = await unsignedValue(reader, clusterElement, 'CueClusterPosition');
    if (relativeCluster <= maximumInt64) {
      const absolute = segment.dataStart + relativeCluster;
      if (absolute >= segment.dataStart && absolute < segment.end) absoluteCluster = absolute;
    }
  }
  if (track == null || track < 1n || track > maximumInt64) throw invalid('CueTrackPositions has no valid CueTrack.');
  return { track, absoluteCluster };
}

async function readCues(reader: RangeReader, cues: BoundedElement, segment: BoundedElement, videoTrack: bigint, timestampScale: bigint) {
  const keyframes: bigint[] = [];
  await eachChild(reader, cues, async child => {
    if (child.id !== ids.cuePoint) return;
    const timeElement = await findChild(reader, child, ids.cueTime, child.dataStart, 1024n * 1024n);
    if (!timeElement) throw invalid('a CuePoint has no CueTime.');
    const cueTime = await unsignedValue(reader, timeElement, 'CueTime');
    let offset = timeElement.end;
    let foundPosition = false;
    let matchedVideo = false;
    for (let count = 0; offset < child.end; count++) {
      if (count >= maximumElements) throw unsupported('a CuePoint has too many elements.');
      const next = await elementHeader(reader, offset, child.end);
      if (!hasEnd(next)) throw invalid('an unknown-size child metadata element is unsupported.');
      if (next.id === ids.cueTrackPositions) {
        foundPosition = true;
        const position = await readCuePosition(reader, next, segment);
        if (position.track === videoTrack) { matchedVideo = true; break; }
      }
      offset = next.end;
    }
    if (!foundPosition) throw invalid('a CuePoint has no CueTrackPositions after CueTime.');
    if (matchedVideo) keyframes.push(scaledCueTime(cueTime, timestampScale));
  });
  return keyframes;
}

/**
 * Reads only version-bound VFS ranges and returns native 100 ns keyframe ticks.
 * Unsupported or malformed files throw; the HLS integration decides whether a
 * failure is eligible for the native equal-segment fallback.
 */
export async function extractMatroskaKeyframes(vfs: MatroskaStorage, virtualPath: string, { signal }: { signal?: AbortSignal } = {}) {
  let snapshot: StorageReadSnapshot | null | undefined;
  return withCleanup(async () => {
    try {
      checkAbort(signal);
      const capabilities = vfs.capabilities(virtualPath);
      if (capabilities.randomRead !== true || capabilities.reliableLength !== true) throw unsupported('the VFS cannot prove random ranges and length.');
      if (capabilities.reliableVersion !== true) {
        snapshot = await vfs.openReadSnapshot?.(virtualPath, { signal });
        if (!snapshot) throw unsupported('the VFS cannot pin the source for metadata reads.');
      }
      const before = snapshot ?? await vfs.stat(virtualPath, { signal });
      if (before.kind !== 'file') throw new StorageError('is-directory', 'The Matroska source is not a file.');
      const size = exactNonnegative(before.size, 'source size');
      if (size < 1n || before.version == null) throw unsupported('the VFS did not supply a reliable source length and version.');
      const reader = new RangeReader(vfs, virtualPath, size, before.version, signal, snapshot ?? undefined);
      const segment = await findSegment(reader);
      const seekHead = await findSeekHead(reader, segment);
      const sought = await readSeekHead(reader, segment, seekHead);
      const infoElement = sought.get(ids.info), tracks = sought.get(ids.tracks), cues = sought.get(ids.cues);
      if (!infoElement || !tracks || !cues) throw invalid('SeekHead does not contain Info, Tracks, and Cues positions.');
      const info = await readInfo(reader, infoElement);
      const videoTrack = await readVideoTrack(reader, tracks);
      const keyframeTicks = await readCues(reader, cues, segment, videoTrack, info.timestampScale);
      const after = await vfs.stat(virtualPath, { signal });
      if (!sameVersion(after, before.version, size)) throw new StorageError('version-changed', 'The Matroska source changed during keyframe extraction.');
      checkAbort(signal);
      return { TotalDuration: roundedScaledDuration(info.duration, info.timestampScale), KeyframeTicks: keyframeTicks,
        source: { size, version: before.version } };
    } catch (error) {
      if (error instanceof AggregateError) throw error;
      // Storage adapters may surface their native AbortError instead of a
      // StorageError. Keep cancellation stable at the extraction boundary so
      // the owner rejects while independent waiters can retry the shared work.
      checkAbort(signal);
      throw error;
    }
  }, [() => snapshot?.close()], 'Matroska keyframe extraction and snapshot close failed.');
}

function rowIdentity(row?: { Id?: unknown; Path?: unknown; DateModified?: unknown; Size?: unknown; Data?: unknown; RunTimeTicks?: unknown } | null) {
  return row && JSON.stringify([row.Id, row.Path, row.DateModified, row.Size?.toString(), row.Data, row.RunTimeTicks?.toString()]);
}

function waitForActive<Result>(promise: Promise<Result>, signal?: AbortSignal) {
  checkAbort(signal);
  if (!signal) return promise;
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(new StorageError('cancelled', 'Matroska keyframe extraction was cancelled.'));
  signal.addEventListener('abort', abort, { once: true });
  return Promise.race([promise, cancelled.promise]).finally(() => signal.removeEventListener('abort', abort));
}

interface KeyframeServiceOptions {
  store: Pick<PostgresStore<PostgresDatabase>, 'run' | 'transaction'>;
  vfs: MatroskaStorage;
  probe?(virtualPath: string, source: StorageStat, options: { signal?: AbortSignal }): PromiseLike<ExtractedKeyframes | undefined>;
  onError?(error: unknown): unknown;
}

type ActiveKeyframeExtraction = { virtualPath: string; promise: Promise<MatroskaKeyframes | undefined>; scheduled: boolean };

export class MatroskaKeyframeService {
  #active = new Map<string, ActiveKeyframeExtraction>();

  declare readonly store: KeyframeServiceOptions['store'];
  declare readonly vfs: MatroskaStorage;
  declare readonly probe?: KeyframeServiceOptions['probe'];
  declare readonly onError: NonNullable<KeyframeServiceOptions['onError']>;

  constructor({ store, vfs, probe, onError = () => {} }: KeyframeServiceOptions) {
    if (!store || !vfs) throw new TypeError('Matroska keyframe extraction requires a domain store and VFS.');
    Object.assign(this, { store, vfs, probe, onError });
  }

  async get(itemId: string, virtualPath: string, { signal, scheduled = false }: { signal?: AbortSignal; scheduled?: boolean } = {}): Promise<MatroskaKeyframes | undefined> {
    checkAbort(signal);
    const active = this.#active.get(itemId);
    if (active) {
      try {
        const result = await waitForActive(active.promise, signal);
        if (active.virtualPath === virtualPath && (result || !scheduled || active.scheduled)) return result;
        if (this.#active.get(itemId) === active) this.#active.delete(itemId);
        return this.get(itemId, virtualPath, { signal, scheduled });
      }
      catch (error) {
        // The owner uses its request signal so a lone aborted request stops
        // remote reads. An independent waiter retries instead of inheriting
        // that caller's cancellation.
        if (failureProperty(error, 'code') !== 'cancelled' || signal?.aborted) throw error;
        if (this.#active.get(itemId) === active) this.#active.delete(itemId);
        return this.get(itemId, virtualPath, { signal, scheduled });
      }
    }
    const promise = this.#extractAndSave(itemId, virtualPath, signal, scheduled);
    const pending = { virtualPath, promise, scheduled };
    this.#active.set(itemId, pending);
    try { return await promise; }
    finally { if (this.#active.get(itemId) === pending) this.#active.delete(itemId); }
  }

  async #extractAndSave(itemId: string, virtualPath: string, signal: AbortSignal | undefined, scheduled: boolean) {
    const { initial, cached } = await this.store.run(async database => ({
      initial: (await database.rows('BaseItems', { where: { Id: itemId }, limit: 1 }))[0],
      cached: scheduled && (await database.rows('KeyframeData', { where: { ItemId: itemId }, limit: 1 }))[0],
    }));
    if (!initial) throw new StorageError('not-found', 'The media item does not exist.');
    if (cached) return undefined;
    let data: ExtractedKeyframes | undefined;
    if (!scheduled || /\.mkv$/iu.test(String(initial.Path ?? ''))) {
      try { data = await extractMatroskaKeyframes(this.vfs, virtualPath, { signal }); }
      catch (error) {
        if (failureProperty(error, 'code') === 'cancelled' || signal?.aborted) throw error;
        this.onError(error);
      }
    }
    try {
      if (scheduled && this.probe && !data?.KeyframeTicks.length) {
        const source = await this.vfs.stat(virtualPath, { signal });
        if (source.kind === 'file') data = await this.probe(virtualPath, source, { signal });
      }
    }
    catch (error) {
      const code = failureProperty(error, 'code');
      if (code === 'cancelled' || signal?.aborted) throw error;
      if (code !== 'not-found') this.onError(error);
      return undefined;
    }
    if (!data?.KeyframeTicks.length) return undefined;
    const extracted = data;
    checkAbort(signal);
    try {
      // The remote stat can wait independently of the writer. Compare the
      // repository snapshot again when the transaction is admitted.
      const source = await this.vfs.stat(virtualPath, { signal });
      if (!sameVersion(source, extracted.source.version, extracted.source.size)) throw new StorageError('version-changed', 'The media source changed before keyframe persistence.');
      await this.store.transaction(async database => {
        const current = (await database.rows('BaseItems', { where: { Id: itemId }, limit: 1 }))[0];
        if (rowIdentity(current) !== rowIdentity(initial)) throw new StorageError('version-changed', 'The media item changed during keyframe extraction.');
        await database.delete('KeyframeData', { ItemId: itemId });
        await database.insert('KeyframeData', { ItemId: itemId, TotalDuration: extracted.TotalDuration,
          KeyframeTicks: `[${extracted.KeyframeTicks.map(String).join(',')}]` });
        checkAbort(signal);
      }, { signal });
    } catch (error) {
      if (error instanceof StorageError && error.code === 'version-changed') { this.onError(error); return undefined; }
      throw error;
    }
    return { TotalDuration: extracted.TotalDuration, KeyframeTicks: extracted.KeyframeTicks };
  }
}
