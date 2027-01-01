import { guid } from '../library/records.js';
import { mediaTokenParameter } from '../core/authorization.js';
import { member } from '../http/binding.js';
import { stringifyNativeJson, withNativeFloats } from '../core/json.js';
import { videoColorRange } from '../library/media-streams.js';
import { applySubtitleIndexDefaults, hasStreamType, mediaStreams, requireSourceValue } from '../media-execution/input.js';
import { isExternalSubtitleFallback, isSamiSidecar, isVobSubFormat, subtitleExtractionFormat, subtitleInputFormat, vobSubSidecar } from './subtitle-source.js';
import { supportsSubtitleTextConversion } from './subtitles.js';
import { reasons, transcodeReasonNames } from './transcode-reasons.js';
import type { PlaybackStream, RemuxPlaybackSource } from '../media-execution/streaming.js';
import type { HlsOptions } from './hls.js';
import type { NativeMediaAttachment } from './live-stream-info.js';
import type { RemuxOptions } from './remux.js';

type ProfileEnum = string | number;
type CodecType = 'Video' | 'VideoAudio' | 'Audio';

interface ProfileCondition {
  Property?: ProfileEnum | null;
  Condition?: ProfileEnum | null;
  Value?: string | number | boolean | null;
  IsRequired?: boolean | null;
}

interface DirectPlayProfile {
  Type?: ProfileEnum | null;
  Container?: string | null;
  VideoCodec?: string | null;
  AudioCodec?: string | null;
}

interface TranscodingProfile extends DirectPlayProfile {
  Protocol?: ProfileEnum | null;
  Context?: ProfileEnum | null;
  Conditions?: readonly ProfileCondition[] | null;
  AudioDirectStream?: boolean;
  MaxAudioChannels?: string | number | null;
  CopyTimestamps?: boolean;
  EnableMpegtsM2TsMode?: boolean;
  SegmentLength?: number | null;
  MinSegments?: number | null;
  EnableSubtitlesInManifest?: boolean;
  EstimateContentLength?: boolean;
  TranscodeSeekInfo?: ProfileEnum | null;
  EnableAudioVbrEncoding?: boolean;
}

interface CodecProfile {
  Type?: ProfileEnum | null;
  Container?: string | null;
  Codec?: string | null;
  ApplyConditions?: readonly ProfileCondition[] | null;
  Conditions?: readonly ProfileCondition[] | null;
}

interface SubtitleProfile {
  Protocol?: string | null;
  Format?: string | null;
  Language?: string | null;
  Container?: string | null;
  Method?: ProfileEnum | null;
}

export interface DeviceProfile {
  Id?: string | null;
  DirectPlayProfiles?: readonly DirectPlayProfile[] | null;
  TranscodingProfiles?: readonly TranscodingProfile[] | null;
  CodecProfiles?: readonly CodecProfile[] | null;
  ContainerProfiles?: readonly CodecProfile[] | null;
  SubtitleProfiles?: readonly SubtitleProfile[] | null;
  MaxStreamingBitrate?: number | null;
  MusicStreamingTranscodingBitrate?: number | null;
}

export interface NegotiationStream extends PlaybackStream {
  VideoRangeType?: string | null;
  PacketLength?: number | null;
  Score?: number | null;
  SupportsExternalStream?: boolean;
  DirectPlayErrors?: string[];
  SupportsDirectPlay?: boolean;
  DeliveryMethod?: ProfileEnum;
  DeliveryUrl?: string | null;
  IsExternalUrl?: boolean;
}

export interface NegotiationSource extends RemuxPlaybackSource<NegotiationStream> {
  Id?: string | null;
  Bitrate?: number | null;
  IsRemote?: boolean;
  SupportsDirectPlay?: boolean;
  SupportsDirectStream?: boolean;
  DirectStreamUrl?: string | null;
  SupportsTranscoding?: boolean;
  UseMostCompatibleTranscodingProfile?: boolean;
  TranscodingSubProtocol?: string | null;
  TranscodingContainer?: string | null;
  TranscodingUrl?: string | null;
  ETag?: string | null;
  Timestamp?: ProfileEnum | null;
  DefaultAudioIndexSource?: number | null;
  DefaultSubtitleStreamIndex?: number | null;
  TranscodeReasons?: string[];
  MediaAttachments?: readonly (NativeMediaAttachment | null)[] | null;
}

interface SubtitleDeliveryOptions {
  PlayMethod?: string | null;
  TranscodingSubProtocol?: string | null;
  EnableSubtitleExtraction?: boolean;
  VerifiedVobSubData?: ReadonlySet<string>;
  CanExtractSubtitle?(stream: NegotiationStream, format?: string | null): boolean;
}

export interface NegotiationOptions<Source extends NegotiationSource = NegotiationSource> extends HlsOptions, SubtitleDeliveryOptions {
  EnableDirectPlay?: boolean;
  EnableDirectStream?: boolean;
  EnableTranscoding?: boolean;
  EnableRemuxing?: boolean;
  MaxStreamingBitrate?: number | null;
  CanRemux?(source: Source, options: RemuxOptions): boolean;
  CanHls?(source: Source, options: HlsOptions): boolean;
  CanEncodeAudio?(codec?: string | null): boolean;
}

interface NegotiationItem { Id: string; MediaType?: string | null }
interface SubtitleDelivery { Method: 'Embed' | 'External' | 'Hls' | 'Encode'; Format?: string | null }
type ProjectedNumbers = 'AudioBitrate' | 'AudioSampleRate' | 'MaxWidth' | 'MaxHeight' | 'VideoBitrate' | 'MaxFramerate';
type RemuxProjection = Partial<Record<ProjectedNumbers, number | null>> & {
  StreamOptions: Map<string, number | string | undefined>;
  MaxAudioChannels?: number | null;
  RequireAvc?: boolean;
  RequireNonAnamorphic?: boolean;
};

function get<Owner extends object, Name extends keyof Owner & string>(object: Owner | null | undefined, name: Name): NonNullable<Owner[Name]> | undefined;
function get<Owner extends object, Name extends keyof Owner & string, Fallback>(object: Owner | null | undefined, name: Name, fallback: Fallback): NonNullable<Owner[Name]> | Fallback;
function get(object: object | null | undefined, name: string, fallback?: unknown): unknown { return member(object ?? {}, name) ?? fallback; }

const equal = (a: unknown, b: unknown) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
const conditionProperties = ['AudioChannels', 'AudioBitrate', 'AudioProfile', 'Width', 'Height', 'Has64BitOffsets', 'PacketLength', 'VideoBitDepth', 'VideoBitrate', 'VideoFramerate', 'VideoLevel', 'VideoProfile', 'VideoTimestamp', 'IsAnamorphic', 'RefFrames', undefined, 'NumAudioStreams', 'NumVideoStreams', 'IsSecondaryAudio', 'VideoCodecTag', 'IsAvc', 'IsInterlaced', 'AudioSampleRate', 'AudioBitDepth', 'VideoRangeType', 'NumStreams', 'VideoRotation'];
const conditionTypes = ['Equals', 'NotEquals', 'LessThanEqual', 'GreaterThanEqual', 'EqualsAny'];
const rangeTypes = ['Unknown', 'SDR', 'HDR10', 'HLG', 'DOVI', 'DOVIWithHDR10', 'DOVIWithHLG', 'DOVIWithSDR', 'DOVIWithEL', 'DOVIWithHDR10Plus', 'DOVIWithELHDR10Plus', 'DOVIInvalid', 'HDR10Plus'];
const timestampTypes = ['None', 'Zero', 'Valid'];
const profileTypes = ['Audio', 'Video', 'Photo', 'Subtitle', 'Lyric'];
const codecTypes = ['Video', 'VideoAudio', 'Audio'];
const subtitleMethods = ['Encode', 'Embed', 'External', 'Hls', 'Drop'];
function enumValue(value: unknown, names: readonly (string | undefined)[]) {
  const text = String(value).trim();
  if (/^[+-]?\d+$/.test(text)) {
    const number = Number(text);
    return number >= -2147483648 && number <= 2147483647 ? number : null;
  }
  let result = 0;
  for (const part of text.split(',')) {
    const index = names.findIndex(name => name && equal(name, part.trim()));
    if (index < 0) return null;
    result |= index;
  }
  return result;
}
function enumName<Value extends ProfileEnum>(value: Value, names: readonly (string | undefined)[]) {
  const number = enumValue(value, names);
  return number === null ? value : names[number] ?? value;
}
const conditionProperty = (condition: ProfileCondition) => enumName(get(condition, 'Property', 'AudioChannels'), conditionProperties);
export function containsContainer(profile: string | null | undefined, value: string | null | undefined, negativeLists = true) {
  const negative = negativeLists && profile?.startsWith('-');
  if (negative && profile) profile = profile.slice(1);
  if (!value && negativeLists) return Boolean(negative);
  if (!profile) return true;
  const matched = String(value ?? '').split(',').filter(Boolean).some(part => profile.split(',').some(entry => equal(entry, part)));
  return negative ? !matched : matched;
}

function originalExtension(source: Pick<NegotiationSource, 'Path'>) {
  const extension = source.Path?.split(/[?#]/u, 1)[0].match(/\.([a-z0-9_-]+)$/iu)?.[1].toLowerCase();
  return extension === 'm4v' ? 'mp4' : extension;
}

// ffprobe can identify one input as e.g. mov,mp4,m4a,3gp,3g2,mj2.
// StreamBuilder takes the first format supported by the matching profile.
// For Emby original URLs prefer the real extension among those formats.
export function originalContainers(source: Pick<NegotiationSource, 'Path' | 'Container'>, profile?: DirectPlayProfile, preferExtension = true) {
  const allowed = profile && get(profile, 'Container');
  const formats = (source.Container ?? '').split(',').map(name => name.trim())
    .filter(name => /^[a-z0-9][a-z0-9_-]*$/iu.test(name) && containsContainer(allowed, name));
  if (preferExtension && formats.length > 1) {
    const extension = originalExtension(source);
    const index = formats.findIndex(name => name.toLowerCase() === extension);
    if (index > 0) formats.unshift(...formats.splice(index, 1));
  }
  return formats;
}

const conditionReasons: Readonly<Record<string, string | undefined>> = { ExtendedVideoSubType: 'VideoRangeTypeNotSupported',
  AudioBitrate: 'AudioBitrateNotSupported', AudioChannels: 'AudioChannelsNotSupported', AudioProfile: 'AudioProfileNotSupported',
  AudioSampleRate: 'AudioSampleRateNotSupported', Height: 'VideoResolutionNotSupported', Width: 'VideoResolutionNotSupported', IsAnamorphic: 'AnamorphicVideoNotSupported',
  IsInterlaced: 'InterlacedVideoNotSupported', IsSecondaryAudio: 'SecondaryAudioNotSupported', NumStreams: 'StreamCountExceedsLimit', RefFrames: 'RefFramesNotSupported',
  VideoBitDepth: 'VideoBitDepthNotSupported', AudioBitDepth: 'AudioBitDepthNotSupported', VideoBitrate: 'VideoBitrateNotSupported', VideoCodecTag: 'VideoCodecTagNotSupported',
  VideoFramerate: 'VideoFramerateNotSupported', VideoLevel: 'VideoLevelNotSupported', VideoProfile: 'VideoProfileNotSupported', VideoRangeType: 'VideoRangeTypeNotSupported', VideoRotation: 'VideoRotationNotSupported' };

function audioContainerRemuxProfile(source: NegotiationSource, profiles: readonly DirectPlayProfile[], audio: NegotiationStream) {
  return profiles.find(entry => !containsContainer(get(entry, 'Container'), source.Container)
    && (equal(get(entry, 'AudioCodec'), audio.Codec) || equal(get(entry, 'Container'), audio.Codec)));
}

function streamingProfiles(profile: DeviceProfile, mediaType?: string | null, embyClient = false) {
  const profiles = get(profile, 'TranscodingProfiles', []).filter(entry => {
    const protocol = get(entry, 'Protocol', 'http');
    const normalizedProtocol = typeof protocol === 'string' ? protocol.toLowerCase() : protocol;
    return equal(enumName(get(entry, 'Type', 'Audio'), profileTypes), mediaType)
      && ['http', 'hls', 0, 1].includes(normalizedProtocol)
      && equal(enumName(get(entry, 'Context', 'Streaming'), ['Streaming', 'Static']), 'Streaming');
  });
  if (!embyClient || mediaType !== 'Video') return profiles;
  // Emby Web can offer "m4s,ts" in a single HLS profile. Each candidate
  // must pass the encoder's checks with its own segment and codec limits.
  return profiles.flatMap(entry => {
    const protocol = get(entry, 'Protocol');
    if (protocol !== 1 && !equal(protocol, 'hls')) return [entry];
    const containers = get(entry, 'Container', '').split(',').map(value => value.trim().toLowerCase())
      .map(value => value === 'm4s' ? 'mp4' : value).filter(value => value === 'mp4' || value === 'ts');
    return [...new Set(containers)].map(Container => ({ ...entry, Container }));
  });
}

function videoTargetAudioBitrate(audio: NegotiationStream | undefined, codecs: readonly string[], maxBitrate: number, maxChannels?: number | null) {
  const target = codecs.find(codec => equal(codec, audio?.Codec)) ?? codecs[0];
  const currentChannels = audio?.Channels;
  const downmix = maxChannels != null && currentChannels != null && currentChannels > maxChannels;
  const shiftCodec = maxChannels != null && currentChannels != null && target && !equal(target, audio?.Codec);
  const channels = downmix ? maxChannels : shiftCodec ? currentChannels : maxChannels ?? 0;
  const defaultBitrate = ['aac', 'mp3', 'ac3', 'eac3'].some(codec => equal(codec, target))
    ? channels < 2 ? 128000 : channels >= 6 ? 640000 : 384000
    : ['flac', 'alac'].some(codec => equal(codec, target)) ? channels < 2 ? 768000 : channels >= 6 ? 3584000 : 1536000 : 192000;
  let estimate = audio?.BitRate ?? defaultBitrate;
  if (downmix || shiftCodec) estimate = defaultBitrate;
  const budgets = [[640000, 128000], [2000000, 384000], [3000000, 448000], [4000000, 640000], [5000000, 768000],
    [10000000, 1536000], [15000000, 2304000], [20000000, 3584000]];
  if (maxBitrate > 0) estimate = Math.min(estimate, budgets.find(([limit]) => maxBitrate <= limit)?.[1] ?? 7168000);
  if (audio?.Channels === 1 && (audio.BitRate ?? 0) < 64000) estimate = Math.min(estimate, 64000);
  return estimate;
}

const hlsTsAudio = new Set(['aac', 'ac3', 'eac3', 'mp3']);
const hlsMp4Audio = new Set([...hlsTsAudio, 'alac', 'flac', 'opus', 'dts', 'truehd']);
const hlsAudioCodecs = (container?: string | null) => equal(container, 'mp4') ? hlsMp4Audio : hlsTsAudio;

export function universalAudioHlsRemux(source: NegotiationSource, profile: DeviceProfile & { DirectPlayProfiles: readonly DirectPlayProfile[] },
  maxBitrate: number, requestedContainer: string) {
  if (!source.SupportsDirectStream || !source.IsRemote && (source.Bitrate ?? 40000000) > (maxBitrate > 0 ? maxBitrate : 2147483647)) return;
  const streams = mediaStreams(source, 'filter').filter(stream => hasStreamType(stream, 'Audio'));
  const audio = streams.find(stream => stream.IsDefault) ?? streams[0];
  if (!audio?.Codec) return;
  const profiles = profile.DirectPlayProfiles;
  if (profiles.some(entry => containsContainer(entry.Container, source.Container) && containsContainer(entry.AudioCodec, audio.Codec))) return;
  const remux = audioContainerRemuxProfile(source, profiles, audio);
  if (!remux) return;
  const container = remux.Container?.toLowerCase();
  if (container === undefined) throw new TypeError('An audio remux profile requires a container.');
  const segmentContainer = ['ts', 'mp4'].includes(container) ? container : requestedContainer;
  // The first remux profile wins. If that container cannot carry the codec
  // StreamBuilder falls through to the requested transcoding profile.
  return { container: segmentContainer, copy: hlsAudioCodecs(segmentContainer).has(remux.AudioCodec ?? remux.Container ?? '') };
}

export function conditionSatisfied(condition: ProfileCondition, value: unknown) {
  const property = conditionProperty(condition);
  if (value == null || value === '' || property === 'VideoRangeType' && value === 'Unknown') return !get(condition, 'IsRequired', true);
  const operation = enumName(get(condition, 'Condition', 'Equals'), conditionTypes);
  const expected = get(condition, 'Value', '');
  if (property === 'ExtendedVideoSubType') {
    const matches = String(expected).split('|').some(part => equal(part.trim(), value));
    return operation === 'NotEquals' ? !matches : (operation === 'Equals' || operation === 'EqualsAny') && matches;
  }
  if (property === 'VideoRangeType' && value === 'HDR10Plus' && operation !== 'NotEquals' && conditionSatisfied(condition, 'HDR10')) return true;
  if (property === 'VideoRangeType' || property === 'VideoTimestamp') {
    const names = property === 'VideoRangeType' ? rangeTypes : timestampTypes;
    const current = enumValue(value, names);
    if (property === 'VideoRangeType' && operation === 'EqualsAny') return String(expected).split('|').some(part => { const target = enumValue(part, names); return target !== null && target === current; });
    const target = enumValue(expected, names);
    if (target === null) {
      if (property === 'VideoTimestamp') throw new Error(`Requested value '${expected}' was not found.`);
      return false;
    }
    if (operation === 'Equals') return current === target;
    if (operation === 'NotEquals') return current !== target;
    throw new Error(`Unexpected ProfileConditionType: ${operation}`);
  }
  const numeric = (input: unknown) => {
    const text = String(input).trim();
    if (property === 'VideoLevel' || property === 'VideoFramerate') {
      if (!/^[+-]?(?:(?:\d[\d,]*(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|Infinity|NaN)$/i.test(text)) return null;
      if (/^[+-]?nan$/i.test(text)) return NaN;
      if (/^[+-]?infinity$/i.test(text)) return text.startsWith('-') ? -Infinity : Infinity;
      return Number(text.replaceAll(',', ''));
    }
    if (!/^[+-]?\d+$/.test(text)) return null;
    const result = Number(text);
    return result >= -2147483648 && result <= 2147483647 ? result : null;
  };
  if (operation === 'EqualsAny') {
    if (typeof value === 'boolean') {
      if (!/^(true|false)$/i.test(String(expected).trim())) return false;
      throw new Error(`Unexpected ProfileConditionType: ${operation}`);
    }
    return String(expected).split('|').some(part => typeof value === 'number' ? numeric(part) === value : equal(part, value));
  }
  let target: unknown = expected;
  if (typeof value === 'number') { target = numeric(expected); if (target === null) return false; }
  if (typeof value === 'boolean') { if (!/^(true|false)$/i.test(String(expected).trim())) return false; target = equal(String(expected).trim(), 'true'); }
  if (operation === 'Equals') return typeof value === 'string' ? equal(value, target) : value === target;
  if (operation === 'NotEquals') return typeof value === 'string' ? !equal(value, target) : value !== target;
  if (typeof value !== 'number' || typeof target !== 'number') throw new Error(`Unexpected ProfileConditionType: ${operation}`);
  if (operation === 'LessThanEqual') return value <= target;
  if (operation === 'GreaterThanEqual') return value >= target;
  throw new Error(`Unexpected ProfileConditionType: ${operation}`);
}

function properties(source: NegotiationSource, stream: NegotiationStream | undefined, type: CodecType): Readonly<Record<string, unknown>> {
  if (type !== 'Video') return { AudioChannels: stream?.Channels, AudioBitrate: stream?.BitRate, AudioSampleRate: stream?.SampleRate,
    AudioBitDepth: stream?.BitDepth, ...(type === 'VideoAudio' ? { AudioProfile: stream?.Profile, IsSecondaryAudio: stream && !stream.IsExternal ? mediaStreams(source, 'find').find(s => hasStreamType(s, 'Audio') && !s.IsExternal)?.Index !== stream.Index : false } : {}) };
  const streams = mediaStreams(source, 'length');
  return { Width: stream?.Width, Height: stream?.Height, VideoBitDepth: stream?.BitDepth, VideoBitrate: stream?.BitRate, VideoProfile: stream?.Profile,
    ExtendedVideoSubType: stream?.DvProfile == null ? undefined
      : `DoviProfile${stream.DvProfile}${stream.DvBlSignalCompatibilityId ?? 0}`,
    VideoRangeType: stream ? stream.VideoRangeType ?? videoColorRange(stream)[1] : undefined, VideoLevel: stream?.Level, VideoFramerate: (stream?.AverageFrameRate != null && stream.AverageFrameRate < 1000 ? stream.AverageFrameRate : stream?.RealFrameRate) ?? 0,
    PacketLength: stream?.PacketLength, VideoTimestamp: stream ? source.Timestamp : 'None', IsAnamorphic: stream?.IsAnamorphic, IsInterlaced: stream?.IsInterlaced,
    IsAvc: stream?.IsAVC, RefFrames: stream?.RefFrames, NumStreams: streams.length, NumVideoStreams: streams.filter(s => hasStreamType(s, 'Video')).length,
    NumAudioStreams: streams.filter(s => hasStreamType(s, 'Audio')).length, VideoCodecTag: stream?.CodecTag, VideoRotation: stream?.Rotation };
}
function failures(conditions: readonly ProfileCondition[] | null | undefined, values: Readonly<Record<string, unknown>>, type: CodecType) {
  return (conditions ?? []).filter(condition => {
    const property = conditionProperty(condition);
    if (!(property in values)) {
      if (type === 'Video') return false;
      throw new Error(`Unexpected condition on audio file: ${property}`);
    }
    return !conditionSatisfied(condition, values[property]);
  });
}
function compatibility(source: NegotiationSource, stream: NegotiationStream | undefined, profile: DeviceProfile, type: CodecType) {
  const values = properties(source, stream, type);
  const entries = get(profile, 'CodecProfiles', []).filter(entry => equal(enumName(get(entry, 'Type', 'Video'), codecTypes), type)
    && containsContainer(get(entry, 'Container'), source.Container) && containsContainer(get(entry, 'Codec'), stream?.Codec, false)
    && !failures(get(entry, 'ApplyConditions', []), values, type).length);
  return entries.flatMap(entry => failures(get(entry, 'Conditions', []), values, type))
    .reduce((mask, condition) => mask | (reasons[conditionReasons[conditionProperty(condition)] ?? ''] ?? 0), 0);
}

function containerCompatibility(source: NegotiationSource, stream: NegotiationStream | undefined, profile: DeviceProfile) {
  const values = properties(source, stream, 'Video');
  return get(profile, 'ContainerProfiles', []).filter(entry => equal(enumName(get(entry, 'Type', 'Audio'), profileTypes), 'Video') && containsContainer(get(entry, 'Container'), source.Container))
    .flatMap(entry => failures(get(entry, 'Conditions', []), values, 'Video'))
    .reduce((mask, condition) => mask | (reasons[conditionReasons[conditionProperty(condition)] ?? ''] ?? 0), 0);
}

function audioCandidates(source: NegotiationSource, selected: NegotiationStream | undefined, requestedIndex?: number | null) {
  let candidates = selected ? [selected] : [];
  const flags = source.DefaultAudioIndexSource ?? 0;
  if (!(flags & 4) && (requestedIndex == null || requestedIndex < 0)) {
    const streams = mediaStreams(source, 'filter').filter(stream => hasStreamType(stream, 'Audio'));
    if (flags === 0 && selected) candidates = selected.IsDefault ? streams.filter(stream => stream.IsDefault) : streams;
    if (flags & 2) {
      candidates = streams.filter(stream => stream.Language === selected?.Language);
      if (flags & 1) {
        const defaults = candidates.filter(stream => stream.IsDefault);
        candidates = defaults.length ? defaults : streams.filter(stream => stream.IsDefault);
      }
    } else if (flags & 1) candidates = streams.filter(stream => stream.IsDefault);
  }
  return candidates;
}

const isTextFormat = (format?: string | null) => /microdvd/i.test(format ?? '') || !isVobSubFormat(format) && !/(?:pgs|dvbsub)/i.test(format ?? '') && !/^(?:sup|sub)$/i.test(format ?? '');
const textStream = (stream: NegotiationStream) => stream.IsTextSubtitleStream ?? (Boolean(stream.Codec || stream.IsExternal) && isTextFormat(stream.Codec));
const canConvert = (stream: NegotiationStream, format?: string | null) => textStream(stream) && !/^(?:ass|ssa)$/i.test(stream.Codec ?? '') && !/^(?:ass|ssa)$/i.test(format ?? '');
const vobSubMksDeliveryProfile = (profile: SubtitleProfile) => isVobSubFormat(get(profile, 'Format'))
  && String(get(profile, 'Container', '')).trim() !== '' && containsContainer(get(profile, 'Container'), 'mks');
const vobSubMksProfile = (profile: SubtitleProfile, stream: NegotiationStream) => vobSubMksDeliveryProfile(profile) && isVobSubFormat(stream.Codec)
  && (!stream.IsExternal || /\.mks$/i.test(stream.Path ?? ''));
function acceptsVobSubPair(entry: SubtitleProfile) {
  return enumName(get(entry, 'Method', 'Encode'), subtitleMethods) === 'External'
    && !get(entry, 'Container') && isVobSubFormat(get(entry, 'Format'));
}
export function acceptsVobSubPairs(profile: DeviceProfile) {
  return get(profile, 'SubtitleProfiles', []).some(acceptsVobSubPair);
}
export function subtitleProfile(source: NegotiationSource, stream: NegotiationStream, profile: DeviceProfile, container = source.Container,
  options: SubtitleDeliveryOptions = {}): SubtitleDelivery {
  const profiles = get(profile, 'SubtitleProfiles', []).filter(entry => !get(entry, 'Language') || containsContainer(get(entry, 'Language'), stream.Language || 'und'));
  const exact = (entry: SubtitleProfile) => equal(get(entry, 'Format'), stream.Codec);
  const transcode = options.PlayMethod === 'Transcode';
  // In-band CEA captions survive original video delivery, not arbitrary subtitle conversion.
  if (!transcode && !stream.IsExternal && /^eia_(608|708)$/i.test(stream.Codec ?? '')
    && profiles.some(entry => get(entry, 'Method') === 'VideoSideData' && exact(entry)
      && (!entry.Protocol || equal(entry.Protocol, source.Container) || equal(entry.Protocol, source.TranscodingSubProtocol)))) {
    return { Method: 'Embed', Format: stream.Codec };
  }
  const canEmbed = transcode ? !equal(options.TranscodingSubProtocol, 'hls')
    && !containsContainer('ts,mpegts,mp4', container, false) && containsContainer('mkv,matroska', container, false) : !stream.IsExternal;
  if (canEmbed) {
    const embedded = profiles.filter(entry => equal(enumName(get(entry, 'Method', 'Encode'), subtitleMethods), 'Embed') && containsContainer(get(entry, 'Container'), container));
    const embed = embedded.find(entry => textStream(stream) === isTextFormat(get(entry, 'Format')) && exact(entry)) ?? embedded.find(entry => canConvert(stream, get(entry, 'Format')));
    if (embed) return { Method: 'Embed', Format: get(embed, 'Format') };
  }
  // External bytes or a configured subtitle extractor must actually be available.
  const externalFile = stream.IsExternal && !/\.mks$/i.test(stream.Path ?? '');
  const textFallback = externalFile && isExternalSubtitleFallback(stream);
  const sami = externalFile && textStream(stream) && isSamiSidecar(stream);
  const externalProfile = (allowConversion: boolean): SubtitleDelivery | undefined => {
    for (const entry of profiles) {
      const method = enumName(get(entry, 'Method', 'Encode'), subtitleMethods);
      if (method !== 'External' && !(options.PlayMethod === 'Transcode' && method === 'Hls')) continue;
      if (method === 'Hls' && !textStream(stream)) continue;
      if (!stream.IsExternal && options.PlayMethod === 'Transcode' && options.EnableSubtitleExtraction === false
        && !isVobSubFormat(stream.Codec) && !/pgs|^sup$/iu.test(stream.Codec ?? '')) continue;
      if (method === 'External' && vobSubMksProfile(entry, stream)) return { Method: method, Format: get(entry, 'Format') };
      // A file pair is not an MKS input. An unrestricted DVDSub profile
      // can receive one losslessly remuxed language from the pair.
      if (externalFile && isVobSubFormat(stream.Codec)) {
        const pair = vobSubSidecar(stream);
        if (pair && (stream.Path === pair.index || options.VerifiedVobSubData?.has(pair.data)) && acceptsVobSubPair(entry)
          && options.CanExtractSubtitle?.(stream, 'mks')) return { Method: method, Format: get(entry, 'Format') };
        continue;
      }
      // The codec name is not a writer format. Prefer the actual document
      // when the client accepts it, including on hosts without an extractor.
      if (sami && /^sa?mi$/iu.test(get(entry, 'Format') ?? '')) {
        if (method === 'External' && equal(get(entry, 'Format'), 'smi')) return { Method: method, Format: 'smi' };
        continue;
      }
      if (vobSubMksDeliveryProfile(entry) || textStream(stream) !== isTextFormat(get(entry, 'Format'))
        || !(textFallback ? options.CanExtractSubtitle?.(stream) : externalFile || options.CanExtractSubtitle?.(stream, get(entry, 'Format')))) continue;
      if (exact(entry)) return { Method: method, Format: get(entry, 'Format') };
      if (allowConversion && canConvert(stream, get(entry, 'Format')) && !source.IsInfiniteStream && stream.SupportsExternalStream !== false) {
        const extracted = externalFile ? undefined : subtitleExtractionFormat(stream);
        const inputFormat = textFallback ? 'srt' : extracted?.[0] ?? subtitleInputFormat(stream);
        if (supportsSubtitleTextConversion(inputFormat, get(entry, 'Format'))) {
          return { Method: method, Format: get(entry, 'Format') };
        }
      }
    }
  };
  const external = externalProfile(false) ?? externalProfile(true);
  if (external) return external;
  return { Method: 'Encode', Format: stream.Codec };
}

function directPlayStreamErrors(source: NegotiationSource, stream: NegotiationStream, profile: DeviceProfile, profiles: readonly DirectPlayProfile[],
  videoSource: boolean, options: SubtitleDeliveryOptions) {
  if (stream.Type === 'Subtitle') {
    const { Method } = subtitleProfile(source, stream, profile, source.Container, { ...options, PlayMethod: 'DirectPlay' });
    return ['Embed', 'External', 'Drop'].includes(Method) ? 0 : reasons.SubtitleCodecNotSupported;
  }
  if (stream.Type !== 'Audio' && stream.Type !== 'Video') return 0;

  const codec = `${stream.Type}Codec` as const;
  const matchingCodec = profiles.filter(entry => containsContainer(get(entry, codec), stream.Codec));
  const candidates = matchingCodec.length ? matchingCodec : profiles;
  let mask = candidates.some(entry => containsContainer(get(entry, 'Container'), source.Container)) ? 0 : reasons.ContainerNotSupported;
  if (!matchingCodec.length) return mask | reasons[`${codec}NotSupported`];

  const type = stream.Type === 'Audio' && videoSource ? 'VideoAudio' : stream.Type;
  mask |= compatibility(source, stream, profile, type);
  if (stream.Type === 'Audio' && stream.IsExternal) mask |= reasons.AudioIsExternal;
  return mask;
}

export function negotiateSource<Source extends NegotiationSource>(source: Source, item: NegotiationItem, profile: DeviceProfile, options: NegotiationOptions<Source> = {}) {
  const video = item.MediaType !== 'Audio';
  const directProfiles = get(profile, 'DirectPlayProfiles', []);
  const profilesOf = (type: 'Audio' | 'Video') => directProfiles.filter(entry => equal(enumName(get(entry, 'Type', 'Audio'), profileTypes), type));
  const videoProfiles = profilesOf('Video');
  const profiles = video ? videoProfiles : profilesOf('Audio');
  if (options.embyClient && source.Container?.includes(',')) {
    // Emby serves the original bytes. An unrestricted 3GP entry cannot
    // override the browser's explicit MP4 codec list for an MP4 file.
    const actual = originalExtension(source);
    if (actual && containsContainer(source.Container, actual) && profiles.some(entry => {
      const formats = get(entry, 'Container');
      return formats && !formats.startsWith('-') && containsContainer(formats, actual);
    })) source.Container = actual;
  }
  const streams = mediaStreams<NegotiationStream | null>(source);
  applySubtitleIndexDefaults(streams);
  for (const entry of streams) {
    const stream = requireSourceValue(entry, 'Type');
    const failures = directPlayStreamErrors(source, stream, profile, stream.Type === 'Video' ? videoProfiles : profiles, video, options);
    stream.DirectPlayErrors = transcodeReasonNames(failures);
    stream.SupportsDirectPlay = failures === 0;
  }
  const audioStreams = streams.filter(stream => hasStreamType(stream, 'Audio'));
  const audioIndex = options.AudioStreamIndex ?? source.DefaultAudioStreamIndex;
  let audio: NegotiationStream | undefined = (video && audioIndex != null ? audioStreams.find(stream => stream.Index === audioIndex) : undefined)
    ?? audioStreams.find(stream => stream.IsDefault) ?? audioStreams[0];
  const videoStream = streams.find((stream): stream is NegotiationStream => hasStreamType(stream, 'Video') && !stream.IsAttachedPic);
  let subtitleIndex = options.SubtitleStreamIndex ?? source.DefaultSubtitleStreamIndex;
  const subtitles = streams.filter((stream): stream is NegotiationStream & { Index: number } =>
    hasStreamType(stream, 'Subtitle') && typeof stream.Index === 'number');
  if (options.SubtitleStreamIndex == null) {
    const scored = subtitles.filter(stream => stream.Score != null);
    const best = Math.max(-1, ...scored.map(stream => stream.Score ?? -1));
    const top = scored.filter(stream => stream.Score === best);
    if (top.length > 1) subtitleIndex = top.find(stream => get(profile, 'SubtitleProfiles', []).some(entry => equal(enumName(get(entry, 'Method', 'Encode'), subtitleMethods), 'External')
      && (vobSubMksProfile(entry, stream) || !vobSubMksDeliveryProfile(entry)
        && equal(get(entry, 'Format'), isSamiSidecar(stream) ? 'smi' : stream.Codec))))?.Index ?? subtitleIndex;
  }
  const subtitle = subtitles.find(stream => stream.Index === subtitleIndex);
  const maxBitrate = options.MaxStreamingBitrate ?? get(profile, 'MaxStreamingBitrate', 8000000);
  const exceeded = !source.IsRemote && (source.Bitrate ?? 40000000) > (maxBitrate > 0 ? maxBitrate : 2147483647);
  const eligible = !exceeded
    && (!video || source.VideoType !== 'Dvd' && source.VideoType !== 'BluRay' && !containsContainer('hls,applehttp,dash', source.Container));
  let mask = exceeded ? reasons.ContainerBitrateExceedsLimit : 0;
  let compatible: { entry: DirectPlayProfile; audio?: NegotiationStream } | undefined;
  if (eligible) {
    const candidates = audioCandidates(source, audio, options.AudioStreamIndex);
    const analyzed = profiles.map((entry, index) => {
      let failed = 0;
      if (!containsContainer(get(entry, 'Container'), source.Container)) failed |= reasons.ContainerNotSupported;
      if (video && !containsContainer(get(entry, 'VideoCodec'), videoStream?.Codec)) failed |= reasons.VideoCodecNotSupported;
      const selected = (video ? candidates : audio ? [audio] : []).find(stream => containsContainer(get(entry, 'AudioCodec'), stream.Codec));
      if ((video ? candidates.length : Boolean(audio)) && !selected) failed |= reasons.AudioCodecNotSupported;
      if (video) {
        failed |= containerCompatibility(source, videoStream, profile);
        if (videoStream && !(failed & reasons.VideoCodecNotSupported)) failed |= compatibility(source, videoStream, profile, 'Video');
        if (subtitle && !['Embed', 'External', 'Drop'].includes(subtitleProfile(source, subtitle, profile, source.Container, options).Method)) failed |= reasons.SubtitleCodecNotSupported;
      }
      if (selected && !(failed & reasons.AudioCodecNotSupported)) {
        failed |= compatibility(source, selected, profile, video ? 'VideoAudio' : 'Audio');
        if (video && selected.IsExternal) failed |= reasons.AudioIsExternal;
      }
      return { entry, audio: selected, failed, index };
    });
    compatible = analyzed.find(entry => entry.failed === 0);
    if (!compatible || options.EnableDirectPlay === false || !source.SupportsDirectPlay) {
      const containerSupported = analyzed.some(entry => !(entry.failed & reasons.ContainerNotSupported));
      const rankings = [reasons.VideoCodecNotSupported, 0x9903fc0, reasons.AudioCodecNotSupported, 0x13c030, reasons.ContainerNotSupported | reasons.ContainerBitrateExceedsLimit];
      const rank = (entry: { failed: number }) => { const i = rankings.findIndex(flag => entry.failed & flag); return i < 0 ? rankings.length : i; };
      const failed = analyzed.filter(entry => !containerSupported || !(entry.failed & reasons.ContainerNotSupported)).sort((a, b) => rank(b) - rank(a) || a.index - b.index)[0];
      mask |= failed?.failed || reasons.DirectPlayError;
      if (!video && !containerSupported) {
        // StreamBuilder only checks codec wildcards within a supported input
        // container. A matching remux profile can still carry the audio.
        mask = audio && audioContainerRemuxProfile(source, profiles, audio) ? reasons.ContainerNotSupported
          : reasons.ContainerNotSupported | reasons.VideoCodecNotSupported | reasons.AudioCodecNotSupported;
      }
    }
  }
  const directPlay = Boolean(compatible && options.EnableDirectPlay !== false && source.SupportsDirectPlay);
  const streamAllowed = options.EnableDirectStream !== false && source.SupportsDirectStream !== false
    && (!video || options.AllowVideoStreamCopy !== false) && (!audio || options.AllowAudioStreamCopy !== false);
  // Emby reads the original over HTTP. Jellyfin's stream.<container>
  // without Static remuxes the selected tracks and must work without encoders.
  const streamCandidate = !directPlay && compatible && source.SupportsDirectStream && streamAllowed
    && options.EnableRemuxing !== false && !source.LiveStreamId && !source.IsInfiniteStream && !source.RequiresOpening
    && (source.Protocol === 'File' || source.Protocol === 'Http');
  const formats = compatible && (video || options.embyClient) ? originalContainers(source, compatible.entry, options.embyClient === true) : [];
  // A decoder may accept both MOV and MP4 while only MP4 is a viable
  // packet-copy output. Advertise the container the endpoint can actually mux.
  const copyContainer = streamCandidate && !options.embyClient && video && videoStream
    ? formats.find(Container => options.CanRemux?.(source, {
      MediaType: item.MediaType, Container, AudioStreamIndex: compatible?.audio?.Index,
      SubtitleStreamIndex: options.SubtitleStreamIndex, PermitAudioEncoding: false, PermitVideoEncoding: false,
    })) : undefined;
  const canStreamInstead = Boolean(streamCandidate && (options.embyClient || copyContainer));
  if (source.Container?.includes(',') && formats.length) source.Container = copyContainer ?? formats[0];
  // Both mobile clients disable DirectPlay when requesting a different
  // quality. Keep an executable conversion in that case.
  const transcode = !directPlay && (!canStreamInstead || options.EnableDirectPlay === false)
    ? selectTranscode(source, item, profile, options, audio, videoStream, subtitle, mask) : undefined;
  const chosen = directPlay || canStreamInstead && !transcode ? compatible : undefined;
  source.SupportsDirectPlay = directPlay;
  // Jellyfin can try a copy-only container URL before falling back to HLS.
  // Emby interprets this flag as permission to fetch the static original.
  source.SupportsDirectStream = directPlay ? streamAllowed : canStreamInstead && (!transcode
    || !options.embyClient && options.EnableDirectStream === true && transcode.audio?.Index === compatible?.audio?.Index);
  const canTranscode = options.EnableTranscoding !== false && options.EnableRemuxing !== false;
  source.SupportsTranscoding = Boolean(transcode || chosen && canTranscode && streamingProfiles(profile, item.MediaType, options.embyClient).length);
  if (transcode) {
    source.TranscodingContainer = transcode.container;
    source.TranscodingSubProtocol = transcode.protocol;
    source.TranscodingUrl = transcode.url;
    if (transcode.audio) audio = transcode.audio;
    mask = transcode.mask;
  }
  if (chosen) delete source.TranscodeReasons;
  else Object.defineProperty(source, 'TranscodeReasons', { value: transcodeReasonNames(mask), enumerable: false, configurable: true, writable: true });
  if (chosen?.audio) audio = chosen.audio;
  source.DefaultAudioStreamIndex = video ? audio?.Index : undefined;
  source.DefaultSubtitleStreamIndex = video ? subtitleIndex : undefined;
  for (const stream of subtitles) {
    const delivery = subtitleProfile(source, stream, profile, transcode?.container ?? source.Container, {
      ...options, PlayMethod: transcode ? 'Transcode' : 'DirectPlay', TranscodingSubProtocol: transcode?.protocol });
    stream.DeliveryMethod = delivery.Method;
    if (delivery.Method === 'External') {
      // VobSub/DVDSub URLs use the negotiated codec name even though
      // their payload is a Matroska subtitle container.
      const credential = options.AccessToken ? `?${mediaTokenParameter(options.embyClient)}=${encodeURIComponent(options.AccessToken)}` : '';
      stream.DeliveryUrl = `/Videos/${guid(item.Id).toLowerCase()}/${source.Id}/Subtitles/${stream.Index}/0/Stream.${delivery.Format}${credential}`;
      stream.IsExternalUrl = false;
    }
  }
  if (source.MediaAttachments == null) throw new TypeError('source.MediaAttachments is not iterable');
  for (const entry of source.MediaAttachments) {
    const attachment = requireSourceValue(entry, 'Index');
    attachment.DeliveryUrl = `/Videos/${guid(item.Id).toLowerCase()}/${source.Id}/Attachments/${attachment.Index}`;
  }
  return source;
}

function selectTranscode<Source extends NegotiationSource>(source: Source, item: NegotiationItem, profile: DeviceProfile, options: NegotiationOptions<Source>,
  audio: NegotiationStream | undefined, video: NegotiationStream | undefined, subtitle: NegotiationStream | undefined, sourceMask: number) {
  if (!options.CanRemux && !options.CanHls || options.EnableRemuxing === false || options.EnableTranscoding === false) return;
  const isVideo = item.MediaType !== 'Audio';
  const candidates = isVideo ? audioCandidates(source, audio, options.AudioStreamIndex) : audio ? [audio] : [];
  let entries = streamingProfiles(profile, item.MediaType, options.embyClient);
  if (isVideo) {
    if (source.UseMostCompatibleTranscodingProfile) entries = entries.filter(entry => equal(get(entry, 'Container'), 'ts'));
    const rank = (entry: TranscodingProfile) => {
      const target = { ...source, Container: get(entry, 'Container') };
      const compatibleVideo = video && options.AllowVideoStreamCopy !== false && containsContainer(get(entry, 'VideoCodec'), video.Codec);
      const videoRank = compatibleVideo ? compatibility(target, video, profile, 'Video') ? 2 : 1 : 3;
      let audioRank = 3;
      if (audio && options.AllowAudioStreamCopy !== false) for (const codec of get(entry, 'AudioCodec', '').split(',').filter(Boolean)) {
        if (!compatibility(target, { ...audio, Codec: codec }, profile, 'VideoAudio')) audioRank = Math.min(audioRank, equal(codec, audio.Codec) ? 1 : 2);
      }
      return videoRank * 4 + audioRank;
    };
    entries = entries.map(entry => ({ entry, rank: rank(entry) })).sort((left, right) => left.rank - right.rank).map(({ entry }) => entry);
  }
  // Native audio direct-stream selection falls back to MPEG-TS when no transcode container is set.
  const audioDirectProfile = !isVideo && audio && audioContainerRemuxProfile(source,
    get(profile, 'DirectPlayProfiles', []).filter(entry => equal(enumName(get(entry, 'Type', 'Audio'), profileTypes), 'Audio')), audio);
  const canDirectStreamAudio = !isVideo && source.SupportsDirectStream && options.EnableDirectStream !== false
    && !(sourceMask & reasons.ContainerBitrateExceedsLimit);
  const flacAudioMp4 = equal(audio?.Codec, 'flac') && !mediaStreams(source, 'some').some(stream => hasStreamType(stream, 'Video'))
    && audioDirectProfile && equal(get(audioDirectProfile, 'Container'), 'mp4') && equal(get(audioDirectProfile, 'AudioCodec'), 'flac');
  if (canDirectStreamAudio && flacAudioMp4) entries = [{ Container: get(audioDirectProfile, 'Container'), Protocol: source.TranscodingSubProtocol ?? 'http', AudioDirectStream: true }];
  else if (canDirectStreamAudio && get(profile, 'DirectPlayProfiles', []).some(entry => equal(enumName(get(entry, 'Type', 'Audio'), profileTypes), 'Audio')
    && containsContainer(get(entry, 'AudioCodec'), audio?.Codec, false))) entries = [{ Container: 'ts', AudioDirectStream: true }];
  for (const entry of entries) {
    let mask = sourceMask;
    const protocolValue = get(entry, 'Protocol', 'http');
    const protocol = protocolValue === 1 || equal(protocolValue, 'hls') ? 'hls' : 'http';
    const container = get(entry, 'Container');
    const target = { ...source, Container: container };
    const audioDirect = get(entry, 'AudioDirectStream', false);
    let videoCodecs = get(entry, 'VideoCodec', video?.Codec ?? '').split(',').filter(Boolean);
    let audioCodecs = get(entry, 'AudioCodec', isVideo ? audio?.Codec ?? '' : '').split(',').filter(Boolean);
    if (isVideo && protocol === 'hls') {
      // The designated StreamBuilder uses case-sensitive HLS codec allowlists.
      videoCodecs = videoCodecs.filter(codec => ['h264', 'hevc', 'vp9', 'av1'].includes(codec));
      const allowedAudio = hlsAudioCodecs(container);
      audioCodecs = audioCodecs.filter(codec => allowedAudio.has(codec));
    }
    if (isVideo && video && !videoCodecs.some(codec => equal(codec, video.Codec))) mask |= reasons.VideoCodecNotSupported;
    if (!isVideo && !audioDirect && options.CanEncodeAudio && !options.CanEncodeAudio(get(entry, 'AudioCodec', container))) continue;
    const configuredChannels = get(entry, 'MaxAudioChannels');
    const maxChannels = configuredChannels == null || typeof configuredChannels === 'string' && !configuredChannels.trim()
      ? undefined : Number(configuredChannels);
    const matching = candidates.find(stream => audioCodecs.some(codec => equal(codec, stream.Codec)));
    const audioFailures = matching && isVideo ? compatibility(target, matching, profile, 'VideoAudio') : 0;
    const exceedsChannels = isVideo && matching && matching.Channels != null && maxChannels != null && matching.Channels > maxChannels;
    if (isVideo && audio && !matching) mask |= reasons.AudioCodecNotSupported;
    if (exceedsChannels) mask |= reasons.AudioChannelsNotSupported;
    mask |= audioFailures;
    const directAudio = isVideo && matching && !audioFailures && !exceedsChannels && !(mask & reasons.ContainerBitrateExceedsLimit) ? matching : undefined;
    if (directAudio?.Codec) audioCodecs = [directAudio.Codec];
    const selected = directAudio ?? audio;
    const delivery: SubtitleDelivery = subtitle ? subtitleProfile(source, subtitle, profile, container, {
      ...options, PlayMethod: 'Transcode', TranscodingSubProtocol: protocol }) : { Method: 'Encode' };
    const projected: RemuxProjection = { AudioSampleRate: directAudio?.SampleRate, MaxFramerate: video?.ReferenceFrameRate ?? video?.AverageFrameRate ?? video?.RealFrameRate,
      StreamOptions: new Map(), MaxAudioChannels: maxChannels };
    const qualify = (stream: NegotiationStream, name: string, value: string | number | null | undefined) => {
      if (value != null && value !== '') projected.StreamOptions.set(`${stream.Codec}-${name}`, value);
    };
    if (video) {
      qualify(video, 'level', video.Level); qualify(video, 'videobitdepth', video.BitDepth); qualify(video, 'profile', video.Profile?.toLowerCase());
      qualify(video, 'audiochannels', directAudio?.Channels);
      if (directAudio) { qualify(directAudio, 'profile', directAudio.Profile?.toLowerCase()); if (directAudio.Level) qualify(directAudio, 'level', directAudio.Level); }
    }
    const applyCodec = (stream: NegotiationStream | undefined, type: CodecType, codecs: readonly string[]) => {
      const values = properties(source, stream, type);
      for (const entry of get(profile, 'CodecProfiles', []).slice().reverse()) {
        if (!equal(enumName(get(entry, 'Type', 'Video'), codecTypes), type) || !containsContainer(get(entry, 'Container'), container)
          || failures(get(entry, 'ApplyConditions', []), values, type).length) continue;
        const matches = codecs.filter(codec => containsContainer(get(entry, 'Codec'), codec, false));
        for (const codec of type === 'Video' ? matches : matches.slice(0, 1)) {
          applyRemuxConditions(projected, get(entry, 'Conditions', []), type === 'Audio' ? undefined : codec);
        }
      }
    };
    applyCodec(video, 'Video', videoCodecs);
    const bitrate = options.MaxStreamingBitrate ?? get(profile, 'MaxStreamingBitrate', 8000000);
    if (isVideo) projected.AudioBitrate = Math.min(projected.AudioBitrate ?? Infinity,
      videoTargetAudioBitrate(selected, audioCodecs, bitrate, exceedsChannels ? maxChannels : options.MaxAudioChannels ?? maxChannels));
    applyCodec(selected, isVideo ? 'VideoAudio' : 'Audio', audioCodecs);
    if (!isVideo && !audioDirect) projected.AudioBitrate = Math.min(bitrate, get(profile, 'MusicStreamingTranscodingBitrate', 128000), projected.AudioBitrate ?? 2147483647);
    if (video && bitrate != null) projected.VideoBitrate = Math.max(64000, Math.min(projected.VideoBitrate ?? bitrate, bitrate - (projected.AudioBitrate ?? 0)));
    const videoFailures = ['VideoCodecNotSupported', 'VideoProfileNotSupported', 'VideoLevelNotSupported', 'VideoResolutionNotSupported', 'VideoBitDepthNotSupported', 'VideoFramerateNotSupported',
      'RefFramesNotSupported', 'AnamorphicVideoNotSupported', 'InterlacedVideoNotSupported', 'VideoBitrateNotSupported', 'VideoRangeTypeNotSupported', 'VideoRotationNotSupported', 'ContainerBitrateExceedsLimit'];
    if (videoFailures.some(name => mask & reasons[name])) applyRemuxConditions(projected, get(entry, 'Conditions', []));
    const requested = { ...options, ...projected, StreamOptions: Object.fromEntries(projected.StreamOptions), Container: container, MediaType: item.MediaType, AudioStreamIndex: selected?.Index,
      VideoCodec: videoCodecs.join(','), AudioCodec: audioDirect ? 'copy' : audioCodecs.join(','), SubtitleStreamIndex: subtitle?.Index, SubtitleMethod: delivery.Method, SubtitleCodec: delivery.Format,
      MaxAudioChannels: options.MaxAudioChannels, TranscodingMaxAudioChannels: maxChannels, CopyTimestamps: get(entry, 'CopyTimestamps', false), EnableMpegtsM2TsMode: get(entry, 'EnableMpegtsM2TsMode', false),
      SegmentContainer: container, SegmentLength: get(entry, 'SegmentLength') || undefined, EnableSubtitlesInManifest: get(entry, 'EnableSubtitlesInManifest', false) };
    requested.VideoBitRate = projected.VideoBitrate; requested.AudioBitRate = projected.AudioBitrate;
    if (!(protocol === 'hls' ? options.CanHls?.(source, requested) : options.CanRemux?.(source, requested))) continue;
    const query: string[] = [];
    const append = (name: string, value: unknown) => {
      if (value != null && value !== '') query.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(value)).replaceAll('%2C', ',')}`);
    };
    append('DeviceProfileId', get(profile, 'Id')?.replaceAll('-', '').toLowerCase());
    append('DeviceId', options.DeviceId);
    append('MediaSourceId', source.Id);
    if (!audioDirect) {
      append('VideoCodec', requested.VideoCodec);
      append('AudioCodec', requested.AudioCodec);
      if (isVideo) append('AudioStreamIndex', selected?.Index);
      if (subtitle && (options.AlwaysBurnInSubtitleWhenTranscoding || delivery.Method !== 'External')) append('SubtitleStreamIndex', subtitle.Index);
      append('VideoBitrate', projected.VideoBitrate);
      append('AudioBitrate', projected.AudioBitrate);
      append('AudioSampleRate', projected.AudioSampleRate);
      if (projected.MaxFramerate != null) {
        const serialized = stringifyNativeJson(withNativeFloats({ rate: projected.MaxFramerate }, ['rate']));
        const normalized: unknown = serialized === undefined ? undefined : JSON.parse(serialized);
        if (typeof normalized === 'object' && normalized !== null) append('MaxFramerate', member(normalized, 'rate'));
      }
      append('MaxWidth', projected.MaxWidth); append('MaxHeight', projected.MaxHeight);
    }
    if (protocol === 'hls') {
      append('SegmentContainer', container);
      const segmentLength = get(entry, 'SegmentLength'), minSegments = get(entry, 'MinSegments');
      if (segmentLength != null && segmentLength > 0) append('SegmentLength', segmentLength);
      if (minSegments != null && minSegments > 0) append('MinSegments', minSegments);
    } else if (BigInt(options.StartTimeTicks ?? 0) !== 0n) append('StartTimeTicks', options.StartTimeTicks);
    append('PlaySessionId', options.PlaySessionId);
    append(mediaTokenParameter(options.embyClient), options.AccessToken);
    append('LiveStreamId', source.LiveStreamId);
    if (projected.RequireNonAnamorphic) append('RequireNonAnamorphic', 'True');
    if (maxChannels != null && get(entry, 'MaxAudioChannels') != null) append('TranscodingMaxAudioChannels', maxChannels);
    if (get(entry, 'EnableSubtitlesInManifest', false)) append('EnableSubtitlesInManifest', 'True');
    if (requested.EnableMpegtsM2TsMode) append('EnableMpegtsM2TsMode', 'True');
    if (get(entry, 'EstimateContentLength', false)) append('EstimateContentLength', 'True');
    const seek = enumName(get(entry, 'TranscodeSeekInfo', 'Auto'), ['Auto', 'Bytes']);
    if (seek !== 'Auto') append('TranscodeSeekInfo', seek);
    if (requested.CopyTimestamps) append('CopyTimestamps', 'True');
    append('RequireAvc', String(projected.RequireAvc ?? false));
    append('EnableAudioVbrEncoding', String(!audioDirect && get(entry, 'EnableAudioVbrEncoding', true)));
    append('Tag', source.ETag);
    if (isVideo && (subtitle || options.SubtitleStreamIndex != null || source.DefaultSubtitleStreamIndex != null)
      && delivery.Method !== 'External') append('SubtitleMethod', delivery.Method);
    if (subtitle && delivery.Method === 'Embed') append('SubtitleCodec', delivery.Format);
    if (!audioDirect) for (const [name, value] of projected.StreamOptions) append(name, String(value).replaceAll(' ', ''));
    append('TranscodeReasons', audioDirect ? 'ContainerNotSupported' : transcodeReasonNames(mask).join(','));
    if (options.AllowVideoStreamCopy === false) append('allowVideoStreamCopy', 'false');
    if (options.AllowAudioStreamCopy === false) append('allowAudioStreamCopy', 'false');
    if (options.AlwaysBurnInSubtitleWhenTranscoding) append('alwaysBurnInSubtitleWhenTranscoding', 'true');
    const id = guid(item.Id).toLowerCase();
    return { container, protocol, audio: selected, mask, url: `/${isVideo ? 'videos' : 'audio'}/${id}/${protocol === 'hls' ? 'master.m3u8' : 'stream.' + container}?${query.join('&')}` };
  }
}

function applyRemuxConditions(target: RemuxProjection, conditions: readonly ProfileCondition[], qualifier?: string) {
  const numericFields: Readonly<Record<string, ProjectedNumbers | undefined>> = { AudioBitrate: 'AudioBitrate', AudioSampleRate: 'AudioSampleRate',
    Width: 'MaxWidth', Height: 'MaxHeight', VideoBitrate: 'VideoBitrate', VideoFramerate: 'MaxFramerate' };
  const numericOptions: Readonly<Record<string, string | undefined>> = { AudioChannels: 'audiochannels', RefFrames: 'maxrefframes', VideoBitDepth: 'videobitdepth', VideoLevel: 'level' };
  const stringOptions: Readonly<Record<string, string | undefined>> = { VideoProfile: 'profile', VideoRangeType: 'rangetype', VideoCodecTag: 'codectag', VideoRotation: 'rotation' };
  for (const condition of conditions) {
    const value = String(get(condition, 'Value', '')), property = conditionProperty(condition), operation = enumName(get(condition, 'Condition', 'Equals'), conditionTypes);
    if (!value || operation === 'GreaterThanEqual') continue;
    const name = numericFields[property], option = numericOptions[property], key = qualifier ? `${qualifier}-${option ?? stringOptions[property]}` : option;
    if (name || option && (qualifier || property !== 'VideoLevel')) {
      const number = Number(value);
      if (!Number.isFinite(number) || property !== 'VideoFramerate' && (!Number.isInteger(number) || number < -2147483648 || number > 2147483647)) continue;
      const current = name ? target[name] : (key === undefined ? undefined : target.StreamOptions.get(key))
        ?? (property === 'AudioChannels' ? target.MaxAudioChannels : undefined);
      const result = operation === 'Equals' ? number : operation === 'LessThanEqual' ? Math.min(number, Number(current ?? number)) : undefined;
      if (result != null) { if (name) target[name] = result; else if (key !== undefined) target.StreamOptions.set(key, result); }
    } else if (stringOptions[property] && qualifier && key !== undefined) {
      const values = value.split('|').filter(Boolean).map(value => property === 'VideoProfile' ? value : value.trim());
      const current = target.StreamOptions.get(key);
      if (operation === 'Equals') target.StreamOptions.set(key, values.join(','));
      else if (operation === 'EqualsAny') target.StreamOptions.set(key, values.some(value => equal(value, current)) ? current : values.join(','));
      else if (property === 'VideoRangeType' && operation === 'NotEquals') target.StreamOptions.set(key, rangeTypes.filter(value => !values.includes(value)).join(','));
    } else if ((property === 'IsAvc' || property === 'IsAnamorphic' || property === 'IsInterlaced') && /^(?:true|false)$/i.test(value)) {
      const boolean = equal(value, 'true');
      if (property === 'IsInterlaced') {
        if (!boolean && operation === 'Equals' || boolean && operation === 'NotEquals') target.StreamOptions.set(qualifier ? `${qualifier}-deinterlace` : 'deinterlace', 'true');
      } else if (boolean && operation === 'Equals' || !boolean && operation === 'NotEquals') target[property === 'IsAvc' ? 'RequireAvc' : 'RequireNonAnamorphic'] = true;
    }
  }
}
