import { withNativeFloats } from '../core/json.js';
import { applySubtitleIndexDefaults, hasStreamType } from '../media-execution/input.js';
import { findLanguage, streamLanguage } from '../core/languages.js';
import phrasesResource from './resources/stream-phrases.json' with { type: 'json' };
import type { PostgresDatabase } from '../database/postgres.js';
import type { PlaybackPreferences } from '../users/emby-preferences.js';

export type SourceProjection = 'details' | 'delivery';

// Jellyfin exposes compact lowercase GUIDs. Imported BaseItems and their
// keyframes retain the exact database text, including for alternate cuts.
const sourceRecords = new WeakMap<object, string>();
export function bindSourceRecord<Source extends object>(source: Source, itemId: string): Source {
  sourceRecords.set(source, itemId);
  return source;
}
export function sourceRecordId(source: object) {
  return sourceRecords.get(source);
}

type NullableText = string | null | undefined;
const columns = ['Codec', 'Language', 'ChannelLayout', 'Profile', 'AspectRatio', 'Path', 'BitRate', 'Channels', 'SampleRate', 'Height', 'Width',
  'AverageFrameRate', 'RealFrameRate', 'Level', 'PixelFormat', 'BitDepth', 'IsAnamorphic', 'RefFrames', 'CodecTag', 'Comment', 'NalLengthSize',
  'Title', 'TimeBase', 'CodecTimeBase', 'ColorPrimaries', 'ColorSpace', 'ColorTransfer', 'DvVersionMajor', 'DvVersionMinor', 'DvProfile',
  'DvLevel', 'RpuPresentFlag', 'ElPresentFlag', 'BlPresentFlag', 'DvBlSignalCompatibilityId', 'Rotation', 'Hdr10PlusPresentFlag'] as const;
type StreamColumn = (typeof columns)[number];
type StreamTextColumn = 'Codec' | 'Language' | 'ChannelLayout' | 'Profile' | 'AspectRatio' | 'Path' | 'PixelFormat' | 'CodecTag'
  | 'Comment' | 'NalLengthSize' | 'Title' | 'TimeBase' | 'CodecTimeBase' | 'ColorPrimaries' | 'ColorSpace' | 'ColorTransfer';
type StreamBooleanColumn = 'IsAnamorphic' | 'Hdr10PlusPresentFlag';
type StreamColumns = Partial<Record<StreamTextColumn, string | null>>
  & Partial<Record<StreamBooleanColumn, boolean | null>>
  & Partial<Record<Exclude<StreamColumn, StreamTextColumn | StreamBooleanColumn>, number | null>>;
const streamFlags = ['IsDefault', 'IsForced', 'IsExternal', 'IsOriginal', 'IsInterlaced', 'IsHearingImpaired'] as const;
type StreamFlag = (typeof streamFlags)[number];
type LocalizedStreamLabel = 'Default' | 'External' | 'Original' | 'Undefined' | 'Forced' | 'HearingImpaired';
type StreamLocalization = Partial<Record<`Localized${LocalizedStreamLabel | 'Language'}`, string | null>>;
interface MediaStreamProperties extends StreamColumns, Partial<Record<StreamFlag, boolean | null>>, StreamLocalization {
  IsAVC?: boolean | null;
  VideoRange?: string | null;
  VideoRangeType?: string | null;
  VideoDoViTitle?: string | null;
  AudioSpatialFormat?: string | null;
  ReferenceFrameRate?: number | null;
  IsTextSubtitleStream?: boolean;
  SupportsExternalStream?: boolean;
  DisplayTitle?: string | null;
  Score?: number | null;
}
export interface MediaStreamProjection<Type extends string | number = string | number> extends MediaStreamProperties {
  Index: number;
  Type: Type;
}
type LiveStreamInput<Type extends string | number> = MediaStreamProperties & { Type?: Type | null; Index?: number | null };
export interface MediaStreamRow extends StreamColumns, Partial<Record<StreamFlag, boolean | number | null>> {
  StreamIndex: number;
  StreamType: number | string;
  IsAvc?: boolean | null;
}
export interface StoredMediaStreamRow extends Required<StreamColumns>, Record<StreamFlag, boolean | null> {
  ItemId: string;
  StreamIndex: number;
  StreamType: number;
  IsAvc: boolean | null;
  IsDefault: boolean;
  IsExternal: boolean;
  IsForced: boolean;
  IsOriginal: boolean;
  KeyFrames: string | null;
}
declare module '../database/postgres-contracts.js' {
  interface PostgresRuntimeTables {
    MediaStreamInfos: StoredMediaStreamRow;
  }
}
export interface StreamProjectionOptions {
  localization?: { context: { uiCulture?: string | null } };
  culture?: string | null;
  configuration?: { UICulture?: string | null };
  expandPath?(path: string): NullableText;
}

const phrases: Readonly<Record<string, Readonly<Record<string, string>>>> = phrasesResource;
const types = ['Audio', 'Video', 'Subtitle', 'EmbeddedImage', 'Data', 'Lyric'];
const equal = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
function contains(value: NullableText, fragment: NullableText) {
  if (fragment == null) throw new TypeError(`Cannot read properties of ${fragment} (reading 'toLowerCase')`);
  return (value ?? '').toLowerCase().includes(fragment.toLowerCase());
}
const firstUpper = (value: string) => value ? value[0].toUpperCase() + value.slice(1) : value;
export function normalizeLanguage(value: NullableText): string[] {
  if (!value) return [];
  const entry = findLanguage(value);
  if (!entry) return [value];
  const tag = entry.TwoLetterISOLanguageName, separator = tag.indexOf('-');
  const codes = separator > 0 ? [tag, ...entry.ThreeLetterISOLanguageNames,
    ...findLanguage(tag.slice(0, separator))?.ThreeLetterISOLanguageNames ?? []] : [...entry.ThreeLetterISOLanguageNames];
  codes.push(value);
  return codes.filter((code, index) => codes.findIndex(other => equal(other, code)) === index);
}

function localized(key: LocalizedStreamLabel, options: StreamProjectionOptions) {
  const selected = options.localization?.context.uiCulture || options.culture || options.configuration?.UICulture || 'en-US';
  const name = Object.keys(phrases).find(name => equal(name.replaceAll('_', '-'), selected));
  return (name === undefined ? undefined : phrases[name]?.[key]) ?? phrases['en-US'][key] ?? key;
}

const enhancedDolbyProfiles: ReadonlySet<unknown> = new Set([5, 7, 8, 10]);
const dolbyCompatibilityIds: ReadonlySet<unknown> = new Set([0, 1, 4, 2, 6]);
const dvTitles: Readonly<Record<number, string | undefined>> = { 1: ' (HDR10)', 2: ' (SDR)', 4: ' (HLG)', 6: ' (HDR10)' };
const dolbyCodecs = ['dovi', 'dvh1', 'dvhe', 'dav1'];
type VideoRange = [range: string, rangeType: string];
type TypedStream = { Type?: string | number | null };
type ColorStream = TypedStream & Pick<MediaStreamProperties, 'ColorTransfer' | 'ColorSpace' | 'ColorPrimaries' | 'CodecTag'
  | 'DvProfile' | 'DvBlSignalCompatibilityId' | 'RpuPresentFlag' | 'BlPresentFlag' | 'Hdr10PlusPresentFlag'>;
export function videoColorRange(stream: ColorStream): VideoRange {
  if (stream.Type !== 'Video') return ['Unknown', 'Unknown'];
  const pq = equal(stream.ColorTransfer, 'smpte2084'), hlg = equal(stream.ColorTransfer, 'arib-std-b67');
  const base = pq || hlg ? 'HDR' : 'SDR';
  const profile = stream.DvProfile, compatibility = stream.DvBlSignalCompatibilityId ?? -1;
  if ((enhancedDolbyProfiles.has(profile) && stream.RpuPresentFlag === 1 && stream.BlPresentFlag === 1
      && dolbyCompatibilityIds.has(compatibility)) || dolbyCodecs.some(tag => equal(tag, stream.CodecTag))) {
    let range: VideoRange = ['SDR', 'SDR'];
    if (profile === 5) range = ['HDR', 'DOVI'];
    else if (profile === 7) range = ['HDR', 'DOVIWithEL'];
    else if (profile === 8 || profile === 10) {
      const formats: Readonly<Record<number, VideoRange | undefined>> = {
        0: profile === 10 ? ['HDR', 'DOVI'] : [base, 'DOVIInvalid'],
        1: ['HDR', 'DOVIWithHDR10'], 2: ['SDR', 'DOVIWithSDR'], 4: ['HDR', 'DOVIWithHLG'],
      };
      range = formats[compatibility] ?? [base, 'DOVIInvalid'];
    }
    const transfer = ['DOVIWithHDR10', 'DOVIWithEL'].includes(range[1]) ? 'smpte2084' : range[1] === 'DOVIWithHLG' ? 'arib-std-b67' : null;
    if (transfer && (!equal(stream.ColorSpace, 'bt2020nc') || !equal(stream.ColorTransfer, transfer) || !equal(stream.ColorPrimaries, 'bt2020'))) return [base, 'DOVIInvalid'];
    if (stream.Hdr10PlusPresentFlag) {
      if (range[1] === 'DOVIWithHDR10') range[1] = 'DOVIWithHDR10Plus';
      if (range[1] === 'DOVIWithEL') range[1] = 'DOVIWithELHDR10Plus';
    }
    return range;
  }
  return pq ? ['HDR', stream.Hdr10PlusPresentFlag ? 'HDR10Plus' : 'HDR10'] : hlg ? ['HDR', 'HLG'] : ['SDR', 'SDR'];
}

export function mediaStreamResolution(stream: Pick<MediaStreamProperties, 'Width' | 'Height' | 'IsInterlaced'>) {
  if (stream.Width == null || stream.Height == null) return null;
  const { Width, Height } = stream;
  const dimensions = [[256, 144, '144'], [426, 240, '240'], [640, 360, '360'], [682, 384, '384'], [720, 404, '404'], [854, 480, '480'], [960, 544, '540'], [1024, 576, '576'], [1280, 962, '720'], [2560, 1440, '1080'], [4096, 3072, '4K'], [8192, 6144, '8K']] as const;
  const label = dimensions.find(([width, height]) => Width <= width && Height <= height)?.[2];
  return label ? label.endsWith('K') ? label : label + (stream.IsInterlaced ? 'i' : 'p') : null;
}

const codecTitles: Readonly<Record<string, string | undefined>> = { ac3: 'Dolby Digital', eac3: 'Dolby Digital+', dca: 'DTS' };
type DisplayStream = MediaStreamProperties & { Type?: string | number | null };
export function mediaStreamDisplayTitle(stream: DisplayStream, { fallbackLabels = false } = {}) {
  const attributes: NullableText[] = [];
  const label = (name: LocalizedStreamLabel, fallback: string = name) =>
    fallbackLabels ? stream[`Localized${name}`] || fallback : stream[`Localized${name}`];
  if (stream.Type === 'Audio') {
    if (stream.Language && !['mis', 'mul', 'und', 'zxx'].some(code => equal(code, stream.Language))) attributes.push(firstUpper(stream.LocalizedLanguage ?? stream.Language));
    if (stream.Profile && !equal(stream.Profile, 'lc')) attributes.push(stream.Profile);
    else if (stream.Codec) attributes.push(codecTitles[stream.Codec.toLowerCase()] ?? stream.Codec.toUpperCase());
    if (stream.ChannelLayout) attributes.push(firstUpper(stream.ChannelLayout));
    else if (stream.Channels != null) attributes.push(`${stream.Channels} ch`);
    for (const name of ['Default', 'External', 'Original'] as const) if (stream[`Is${name}`]) attributes.push(label(name));
  } else if (stream.Type === 'Video') {
    const size = mediaStreamResolution(stream); if (size) attributes.push(size);
    if (stream.Codec) attributes.push(stream.Codec.toUpperCase());
    if (stream.VideoDoViTitle) attributes.push(stream.VideoDoViTitle);
    else if (stream.VideoRange !== 'Unknown') attributes.push(stream.VideoRange);
  } else if (stream.Type === 'Subtitle') {
    attributes.push(stream.Language ? firstUpper(stream.LocalizedLanguage ?? stream.Language) : label('Undefined', 'Und'));
    for (const name of ['HearingImpaired', 'Default', 'Forced'] as const) if (stream[`Is${name}`]) attributes.push(label(name, name === 'HearingImpaired' ? 'Hearing Impaired' : name));
    if (stream.Codec) attributes.push(stream.Codec.toUpperCase());
    if (stream.IsExternal) attributes.push(label('External'));
  } else return undefined;
  return stream.Title ? [stream.Title, ...attributes.filter(tag => !contains(stream.Title, tag))].join(' - ') : attributes.join(stream.Type === 'Video' ? ' ' : ' - ');
}

type LocalizableStream = TypedStream & Pick<MediaStreamProperties, 'Language'> & StreamLocalization;
export function localizeMediaStream<Stream extends LocalizableStream>(stream: Stream, options: StreamProjectionOptions = {}): Stream {
  if (stream.Type === 'Audio' || stream.Type === 'Subtitle') {
    const labels: readonly LocalizedStreamLabel[] = stream.Type === 'Audio' ? ['Default', 'External', 'Original']
      : ['Default', 'External', 'Undefined', 'Forced', 'HearingImpaired'];
    for (const name of labels) stream[`Localized${name}`] = localized(name, options);
    if (stream.Language) stream.LocalizedLanguage = findLanguage(stream.Language)?.DisplayName.split(/[;,]/)[0].trim();
  }
  return stream;
}

function copyStreamColumn<Column extends StreamColumn>(stream: StreamColumns, row: StreamColumns, column: Column) {
  stream[column] = row[column];
}
const knownDolbyProfiles: ReadonlySet<unknown> = new Set([4, 5, 7, 8, 9, 10]);
export function isTextSubtitleStream(stream: { Type?: string | number | null; Codec?: string | null; IsExternal?: boolean | null }) {
  const codec = (stream.Codec ?? '').toLowerCase();
  return stream.Type === 'Subtitle' && (Boolean(codec) || stream.IsExternal === true)
    && (codec.includes('microdvd') || (!['pgs', 'dvdsub', 'vobsub', 'dvbsub'].some(value => codec.includes(value)) && !['sup', 'sub'].includes(codec)));
}

export function projectStream(row: MediaStreamRow, options: StreamProjectionOptions = {}): MediaStreamProjection {
  const { StreamType } = row;
  const Type = typeof StreamType === 'number' || /^(?:0|[1-9]\d*)$/u.test(StreamType) ? types[Number(StreamType)] ?? StreamType : StreamType;
  const stream: MediaStreamProjection = { Index: row.StreamIndex, Type, IsAVC: row.IsAvc };
  for (const name of columns) copyStreamColumn(stream, row, name);
  for (const name of streamFlags) stream[name] = Boolean(row[name]);
  if (stream.Path && options.expandPath) stream.Path = options.expandPath(stream.Path);
  stream.Language = streamLanguage(stream.Language);
  localizeMediaStream(stream, options);
  [stream.VideoRange, stream.VideoRangeType] = videoColorRange(stream);
  if (stream.RpuPresentFlag === 1 && stream.BlPresentFlag === 1 && knownDolbyProfiles.has(stream.DvProfile)) {
    const compatibility = stream.DvBlSignalCompatibilityId ?? -1;
    stream.VideoDoViTitle = `Dolby Vision Profile ${stream.DvProfile}${compatibility > 0 ? `.${compatibility}` : ''}${dvTitles[compatibility] ?? ''}`;
  }
  stream.AudioSpatialFormat = stream.Type === 'Audio' && contains(stream.Profile, 'Dolby Atmos') ? 'DolbyAtmos' : stream.Type === 'Audio' && contains(stream.Profile, 'DTS:X') ? 'DTSX' : 'None';
  stream.ReferenceFrameRate = stream.AverageFrameRate != null && stream.AverageFrameRate < 1000 ? stream.AverageFrameRate : stream.RealFrameRate;
  const codec = (stream.Codec ?? '').toLowerCase();
  const isExternal = stream.IsExternal === true;
  stream.IsTextSubtitleStream = isTextSubtitleStream(stream);
  stream.SupportsExternalStream = isExternal || stream.IsTextSubtitleStream || (stream.Type === 'Subtitle' && (['pgs', 'dvdsub', 'vobsub'].some(value => codec.includes(value)) || codec === 'sup'));
  stream.DisplayTitle = mediaStreamDisplayTitle(stream);
  return withNativeFloats(stream, ['AverageFrameRate', 'RealFrameRate', 'ReferenceFrameRate']);
}

// Live sources retain MediaStream's raw localizations. Their public properties
// still evaluate the same native getters as stored media streams.
const calculatedColumns = ['VideoRange', 'VideoRangeType', 'VideoDoViTitle', 'AudioSpatialFormat', 'ReferenceFrameRate', 'IsTextSubtitleStream'] as const;
function copyCalculatedColumn<Column extends (typeof calculatedColumns)[number]>(stream: MediaStreamProperties,
  calculated: MediaStreamProperties, column: Column) {
  stream[column] = calculated[column];
}
export function projectLiveStream<Type extends string | number = string>(values: LiveStreamInput<Type>): MediaStreamProjection<Type | string> {
  const Type = values.Type ?? 'Audio', Index = values.Index ?? 0;
  const stream: MediaStreamProjection<Type | string> = { IsInterlaced: false, IsDefault: false, IsForced: false, IsHearingImpaired: false,
    IsOriginal: false, IsExternal: false, SupportsExternalStream: false, ...values, Type, Index };
  const calculated = projectStream({ ...stream, StreamType: typeof Type === 'string' ? types.indexOf(Type) : -1,
    StreamIndex: Index, IsAvc: stream.IsAVC });
  for (const name of calculatedColumns) copyCalculatedColumn(stream, calculated, name);
  stream.DisplayTitle = mediaStreamDisplayTitle(stream, { fallbackLabels: true }) ?? null;
  return withNativeFloats(stream, ['AverageFrameRate', 'RealFrameRate', 'ReferenceFrameRate']);
}

export async function loadStreams(db: Pick<PostgresDatabase, 'rows'>, item: { Id: string }, options?: StreamProjectionOptions,
  prefetchedRows?: readonly MediaStreamRow[] | null) {
  const rows = prefetchedRows ?? await db.rows('MediaStreamInfos', { where: { ItemId: item.Id } });
  return [...rows].sort((a, b) => a.StreamIndex - b.StreamIndex).map(row => projectStream(row, options));
}

type PlaybackTrack = Partial<Pick<MediaStreamProjection, 'Language' | 'IsForced' | 'IsDefault' | 'IsOriginal' | 'SupportsExternalStream'
  | 'IsTextSubtitleStream' | 'IsExternal' | 'IsHearingImpaired' | 'Score'>> & { Type?: string | number | null; Index?: number | null };
type NullableTrack = PlaybackTrack | null;
const isAudioTrack = (stream: NullableTrack) => hasStreamType(stream, 'Audio');
const isSubtitleTrack = (stream: NullableTrack) => hasStreamType(stream, 'Subtitle');
type TrackSource = {
  MediaStreams?: readonly NullableTrack[] | null;
  DefaultAudioStreamIndex?: number | null;
  DefaultAudioIndexSource?: number | null;
  DefaultSubtitleStreamIndex?: number | null;
};
type TrackPreferences = {
  AudioLanguagePreference?: string | null;
  SubtitleLanguagePreference?: string | null;
  SubtitleMode?: string | number | null;
  RememberAudioSelections?: boolean;
  RememberSubtitleSelections?: boolean;
  PlayDefaultAudioTrack?: boolean;
};
type TrackUser = TrackPreferences & { Configuration?: TrackPreferences | null; playbackPreferences?: PlaybackPreferences };
type TrackItem = { MediaType?: string | null; OriginalLanguage?: string | null; EnableRememberingTrackSelections?: boolean };
type TrackHistory = { AudioStreamIndex?: number | null; SubtitleStreamIndex?: number | null };
const matches = (language: NullableText, preferences: readonly string[]) => preferences.length === 0 || preferences.some(value => equal(value, language));
const undefinedLanguage = (language: NullableText) => !language || ['und', 'unknown', 'undetermined', 'mul', 'zxx'].some(value => equal(value, language));
export function streamScore(stream: PlaybackTrack, preferences: readonly string[]) {
  const index = preferences.findIndex(value => equal(value, stream.Language));
  let score = index < 0 ? 1 : 101 - index;
  for (const flag of [stream.IsForced, stream.IsDefault, stream.SupportsExternalStream, stream.IsTextSubtitleStream, stream.IsExternal]) score = score * 10 + (flag ? 2 : 1);
  return score;
}
const forcedStreams = (streams: readonly PlaybackTrack[], preferred: readonly string[]) => streams
  .filter(stream => stream.IsForced && (matches(stream.Language, preferred) || undefinedLanguage(stream.Language)))
  .sort((a, b) => Number(matches(b.Language, preferred)) - Number(matches(a.Language, preferred))
    || Number(undefinedLanguage(b.Language)) - Number(undefinedLanguage(a.Language)));
function preferenceOrder(languages: readonly string[]) {
  const rank = new Map<string, number>();
  const codes: string[] = [];
  for (const [i, language] of languages.entries()) {
    for (const code of normalizeLanguage(language)) {
      if (rank.has(code.toLowerCase())) continue;
      rank.set(code.toLowerCase(), i);
      codes.push(code);
    }
  }
  return { codes, compare: (a: PlaybackTrack, b: PlaybackTrack) =>
    (rank.get(a.Language?.toLowerCase() ?? '') ?? languages.length)
    - (rank.get(b.Language?.toLowerCase() ?? '') ?? languages.length) };
}
const defaultAudio = (streams: readonly NullableTrack[], preferred: readonly string[], preferDefault?: boolean,
  order?: ReturnType<typeof preferenceOrder>) => {
  const audio = streams.filter(isAudioTrack).sort((a, b) => order?.compare(a, b)
    || streamScore(b, preferred) - streamScore(a, preferred));
  return (preferDefault ? audio.find(stream => stream.IsDefault) ?? audio[0] : audio[0])?.Index;
};

export function selectDefaultTracks(source: TrackSource, item: TrackItem, user: TrackUser, data: TrackHistory = {}, originalLanguage = item.OriginalLanguage) {
  const streams = source.MediaStreams;
  applySubtitleIndexDefaults(streams);
  const linqStreams = () => {
    if (streams == null) throw Object.assign(new TypeError("Value cannot be null. (Parameter 'source')"),
      { status: 400, statusCode: 400 });
    return streams;
  };
  Object.defineProperty(source, 'DefaultAudioIndexSource', { value: source.DefaultAudioIndexSource ?? 0, writable: true, configurable: true, enumerable: false });
  if (item.MediaType === 'Audio') { source.DefaultAudioStreamIndex = linqStreams().find(isAudioTrack)?.Index; return; }
  if (item.MediaType !== 'Video') return;
  const config = { ...user.Configuration, ...user };
  const allowRemembering = item.EnableRememberingTrackSelections !== false;
  const overrides = user.playbackPreferences;
  const original = equal(config.AudioLanguagePreference, 'OriginalLanguage');
  const audioOrder = overrides?.audioLanguages && preferenceOrder(overrides.audioLanguages.map(language =>
    equal(language, 'OriginalLanguage') && originalLanguage?.trim() ? originalLanguage : language));
  const audioPreferred = audioOrder?.codes ?? normalizeLanguage(original && originalLanguage?.trim() ? originalLanguage : config.AudioLanguagePreference);
  if (allowRemembering && config.RememberAudioSelections && data.AudioStreamIndex != null && linqStreams().some(stream => isAudioTrack(stream) && stream.Index === data.AudioStreamIndex)) {
    source.DefaultAudioStreamIndex = data.AudioStreamIndex;
    source.DefaultAudioIndexSource = 4;
  }
  else {
    // The original-language branch requires the stream list to be present.
    let originalIndex = -1;
    if (original && !config.PlayDefaultAudioTrack) {
      if (streams == null) throw new TypeError(`Cannot read properties of ${streams} (reading 'findIndex')`);
      originalIndex = streams.findIndex(stream => isAudioTrack(stream) && stream.IsOriginal);
    }
    if (original && config.PlayDefaultAudioTrack) source.DefaultAudioStreamIndex = defaultAudio(linqStreams(), normalizeLanguage(originalLanguage), true);
    // MediaSourceManager returns the list position only on the IsOriginal branch.
    // A provider can number its streams sparsely, unlike ordinary files.
    else if (originalIndex >= 0 && (!originalLanguage?.trim()
      || normalizeLanguage(streams?.[originalIndex]?.Language).includes(normalizeLanguage(originalLanguage)[0]))) {
      source.DefaultAudioStreamIndex = originalIndex;
    }
    else {
      source.DefaultAudioStreamIndex = defaultAudio(linqStreams(), audioPreferred, config.PlayDefaultAudioTrack, audioOrder);
      if (config.PlayDefaultAudioTrack) source.DefaultAudioIndexSource = (source.DefaultAudioIndexSource ?? 0) | 1;
      if (audioPreferred.length) source.DefaultAudioIndexSource = (source.DefaultAudioIndexSource ?? 0) | 2;
    }
  }
  const mode = typeof config.SubtitleMode === 'number' ? ['Default', 'Always', 'OnlyForced', 'None', 'Smart'][config.SubtitleMode] : config.SubtitleMode ?? 'Default';
  const availableStreams = linqStreams();
  const savedSubtitle = availableStreams.find(stream => isSubtitleTrack(stream) && stream.Index === data.SubtitleStreamIndex);
  if (allowRemembering && config.RememberSubtitleSelections && mode !== 'None' && data.SubtitleStreamIndex != null && (data.SubtitleStreamIndex === -1 || savedSubtitle && (mode !== 'OnlyForced' || savedSubtitle.IsForced))) { source.DefaultSubtitleStreamIndex = data.SubtitleStreamIndex; return; }
  if (mode === 'None' || !['Default', 'Smart', 'Always', 'OnlyForced'].includes(mode)) {
    // A provider can supply its own index. A disabled selector must replace it.
    source.DefaultSubtitleStreamIndex = undefined;
    return;
  }
  const subtitleOrder = overrides?.subtitleLanguages && preferenceOrder(overrides.subtitleLanguages);
  const preferred = subtitleOrder?.codes ?? normalizeLanguage(config.SubtitleLanguagePreference);
  const audioLanguage = availableStreams.find(stream => isAudioTrack(stream) && stream.Index === source.DefaultAudioStreamIndex)?.Language;
  const subtitles = availableStreams.filter(isSubtitleTrack);
  // Match MediaStreamSelector's stable ordering. An exact regional match wins
  // over a base-language fallback only after external, default and forced flags.
  const sorted = subtitles.map(stream => {
    const rank = preferred.findIndex(language => equal(language, stream.Language));
    const match = preferred.length === 0 || rank >= 0;
    return { stream, rank: rank < 0 ? preferred.length : rank, match, forced: !!stream.IsForced };
  }).sort((a, b) => Number(!!b.stream.IsExternal) - Number(!!a.stream.IsExternal)
    || Number(!!b.stream.IsDefault) - Number(!!a.stream.IsDefault)
    || Number(!b.forced && b.match) - Number(!a.forced && a.match)
    || Number(b.forced && b.match) - Number(a.forced && a.match)
    || a.rank - b.rank
    || Number(b.forced && undefinedLanguage(b.stream.Language)) - Number(a.forced && undefinedLanguage(a.stream.Language))
    || Number(b.forced) - Number(a.forced)).map(entry => entry.stream);
  const audioMatches = preferred.some(value => equal(value, audioLanguage));
  const filtered = (values: readonly PlaybackTrack[]) => mode === 'Default' ? values.filter(stream => stream.IsExternal || stream.IsDefault || stream.IsForced) : mode === 'Smart' && !audioMatches ? values.filter(stream => matches(stream.Language, preferred)) : mode === 'Always' ? values.filter(stream => !stream.IsForced && matches(stream.Language, preferred)) : forcedStreams(values, preferred);
  const candidates = filtered(sorted);
  // Only rank within languages requested by this account. An SDH track
  // in a fallback language must not displace a preferred-language track.
  if (subtitleOrder || overrides?.hearingImpaired) {
    candidates.sort((a, b) => subtitleOrder?.compare(a, b) || (overrides?.hearingImpaired
      ? Number(!!b.IsHearingImpaired) - Number(!!a.IsHearingImpaired) : 0));
  }
  source.DefaultSubtitleStreamIndex = (candidates[0] ?? (mode === 'Always' ? forcedStreams(sorted, preferred)[0] : undefined))?.Index;
  for (const stream of filtered(subtitles)) stream.Score = streamScore(stream, preferred);
}
