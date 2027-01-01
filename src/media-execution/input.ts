import { StorageError } from '../storage/errors.js';

const ambiguousInputFormats = new Set(['m2ts', 'wmv', 'mts', 'vob', 'mpg', 'mpeg', 'rec', 'dvr-ms', 'ogm', 'divx', 'tp', 'rmvb', 'rtp', 'm4v', 'strm', 'iso']);

export const httpMediaProtocols = 'http,https,tcp,tls,crypto';
export function requireVirtualMediaPath(path: string | null | undefined): string {
  if (path == null) throw new StorageError('invalid-path', 'A mapped media input path is required.');
  return path;
}
export const isHlsManifest = (container?: string | null) => /^(?:hls|applehttp)$/iu.test(container?.split(',')[0] ?? '');

export function httpMediaUrl(value: unknown) {
  return typeof value === 'string' && /^https?:\/\//iu.test(value) && !/[\0\r\n]/u.test(value)
    && URL.canParse(value) ? value : undefined;
}

export function udpMediaUrl(value: unknown) {
  if (typeof value !== 'string' || !/^udp:\/\//iu.test(value) || /[\0\r\n]/u.test(value)) return;
  const input = URL.parse(value);
  if (input?.hostname && Number(input.port) > 0 && !input.username && !input.password) return 'udp:' + value.slice(4);
}

interface LiveMediaInput {
  LiveStreamId?: string | null;
  IsInfiniteStream?: boolean;
  Protocol?: string | null;
  Container?: string | null;
  Path?: string | null;
}

export function liveHttpHlsUrl(source: LiveMediaInput) {
  if (source.LiveStreamId && source.IsInfiniteStream && source.Protocol === 'Http' && isHlsManifest(source.Container)) {
    return httpMediaUrl(source.Path);
  }
}

interface InputStream {
  Path?: string | null;
}

// A migrated stream can keep the FFmpeg codec name instead of the name
// produced by the local probe. Its file suffix alone cannot identify MicroDVD.
export const isVobSubFormat = (format?: string | null) => /dvd_?sub|vobsub/iu.test(format ?? '');

export function requireSourceValue<Value>(value: Value, property: string): NonNullable<Value> {
  if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading '${property}')`);
  return value;
}

export function mediaStreams<Stream>(source: { MediaStreams?: readonly Stream[] | null }, method?: 'filter' | 'find' | 'some' | 'length') {
  const streams = source.MediaStreams;
  if (method) return requireSourceValue(streams, method);
  if (streams != null) return streams;
  throw new TypeError('source.MediaStreams is not iterable');
}

export function hasStreamType<Stream extends { Type?: string | number | null }, Kind extends string>(stream: Stream | null, type: Kind): stream is Stream & { Type: Kind } {
  return requireSourceValue(stream, 'Type').Type === type;
}

// MediaStream.Index is a non-nullable Int32 in the native DTO.
export function applySubtitleIndexDefaults(streams?: readonly ({ Type?: string | number | null; Index?: number | null } | null)[] | null) {
  for (const stream of streams ?? []) {
    if (stream?.Type === 'Subtitle' && stream.Index == null) stream.Index = 0;
  }
}

export function streamInputIndex(source: { MediaStreams?: readonly (InputStream | null)[] | null }, stream: InputStream) {
  let index = 0;
  for (const current of mediaStreams(source)) {
    if (current === stream) return index;
    if (current == null) throw new TypeError(`Cannot read properties of ${current} (reading 'Path')`);
    if ((current.Path ?? null) === (stream.Path ?? null)) index++;
  }
  throw new StorageError('not-found', 'The stream does not belong to this media source.');
}

interface SubtitleInputStream extends InputStream {
  Type?: string | number | null;
  Codec?: string | null;
  Index?: number | null;
  IsExternal?: boolean | null;
}

export function subtitleInputIndex(source: { VideoType?: string | number | null; MediaStreams?: readonly (SubtitleInputStream | null)[] | null }, stream: SubtitleInputStream) {
  const index = streamInputIndex(source, stream);
  if (source.VideoType !== 'BluRay' || stream.IsExternal) return index;
  const hidden = mediaStreams(source).filter(other => other?.Type === 'Audio' && !other.IsExternal
    && /^(?:truehd|atmos)$/iu.test(other.Codec ?? '') && (other.Index ?? 0) < (stream.Index ?? 0));
  return index + hidden.length;
}

/** Resolve a stream's physical 0-based index within its own FFmpeg input file,
 * keeping public MediaStream.Index separate from physical stream positions when
 * external streams precede embedded tracks, when embedded subtitles were filtered
 * out leaving sparse indexes, or when Blu-ray TrueHD/Atmos tracks carry hidden
 * companion streams. Stops scanning once the target stream is reached. */
export function mediaInputIndex(
  source: { VideoType?: string | number | null; MediaStreams?: readonly (SubtitleInputStream | null)[] | null },
  stream: SubtitleInputStream,
): number {
  if (stream.IsExternal || stream.Path != null) return streamInputIndex(source, stream);
  if (typeof stream.Index === 'number' && stream.Index < 0) return stream.Index;
  let internalCount = 0;
  let precedingExternal = 0;
  let hiddenBlurayAudio = 0;
  const isBluray = source.VideoType === 'BluRay';
  for (const current of mediaStreams(source)) {
    if (current === stream) {
      const base = typeof stream.Index === 'number' && stream.Index >= precedingExternal
        ? stream.Index - precedingExternal
        : internalCount;
      return base + hiddenBlurayAudio;
    }
    if (current == null) throw new TypeError(`Cannot read properties of ${current} (reading 'Path')`);
    const isExternal = current.IsExternal === true || current.Path != null;
    if (isExternal) {
      if (typeof stream.Index !== 'number' || typeof current.Index !== 'number' || (current.Index >= 0 && current.Index < stream.Index)) {
        precedingExternal++;
      }
      continue;
    }
    internalCount++;
    if (isBluray && current.Type === 'Audio' && /^(?:truehd|atmos)$/iu.test(current.Codec ?? '')
      && (typeof current.Index !== 'number' || typeof stream.Index !== 'number' || current.Index < stream.Index)) {
      hiddenBlurayAudio++;
    }
  }
  throw new StorageError('not-found', 'The stream does not belong to this media source.');
}

export function nativeInputFormat(container?: string | null) {
  const format = container?.toLowerCase();
  if (!format || !/^[a-z0-9,-]+$/u.test(format) || ambiguousInputFormats.has(format)) return;
  return format === 'ts' ? 'mpegts' : format.replaceAll('mkv', 'matroska');
}

export function mediaSeekTime(ticks: bigint) {
  const milliseconds = ticks / 10000n;
  const field = (value: bigint) => String(value).padStart(2, '0');
  return `${field(milliseconds / 3600000n)}:${field(milliseconds / 60000n % 60n)}:${field(milliseconds / 1000n % 60n)}.${String(milliseconds % 1000n).padStart(3, '0')}`;
}
