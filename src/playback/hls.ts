import { startMediaProcess } from '../media-execution/process.js';
import { mediaTokenParameter } from '../core/authorization.js';
import { canThrottleHls, HlsThrottle } from '../media-execution/hls-throttle.js';
import { createHash, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { failureProperty, operationFailure as orderedFailure } from '../core/operation-failure.js';
import { StorageError, checkAbort } from '../storage/errors.js';
import { conditionalReadVersion } from '../storage/read-version.js';
import { BinaryResult, singleRange } from '../http/binary-result.js';
import { videoColorRange } from '../library/media-streams.js';
import { remuxPlan, RemuxService } from './remux.js';
import { leaseDiscInput, resolveDiscInput } from '../media-execution/disc-input.js';
import { getEncodingThreadCount } from './media-encoder.js';
import { hlsArguments } from '../media-execution/streaming.js';
import { stageSubtitleBurn } from '../media-execution/subtitle-burn.js';
import { normalizeTranscodingLevel } from '../media-execution/video.js';
import { hasStreamType, mediaStreams, requireVirtualMediaPath } from '../media-execution/input.js';
import { matchesTranscodeJob as matchesJob, transcodingInfo } from './transcode-jobs.js';
import { TranscodeCache } from './transcode-cache.js';
import { LiveStreamReadBridge } from './live-stream-bridge.js';
import type { ServerResponse } from 'node:http';
import type { Readable } from 'node:stream';
import type { BinaryRequest } from '../http/binary-result.js';
import type { AudioPlan } from '../media-execution/audio.js';
import type { HlsPlan as HlsArgumentPlan, PlaybackStream } from '../media-execution/streaming.js';
import type { StorageAdapter, StorageReadHandle } from '../storage/contracts.js';
import type { ProbeLease, ProbeLeaseOptions } from '../storage/probe-bridge.js';
import type { ByteRange, ExactInteger } from '../storage/range.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { OpenLiveRead } from './live-stream-bridge.js';
import type { RemuxOptions, RemuxSource } from './remux.js';
import type { TranscodeJob, TranscodeProgress, TranscodeSession, TranscodeStopOwnership } from './transcode-jobs.js';

export { hlsArguments };

export interface HlsSource extends RemuxSource {
  Id?: string | null;
  RequiredHttpHeaders?: object | null;
}

interface KeyframeData {
  TotalDuration: ExactInteger;
  KeyframeTicks: readonly ExactInteger[];
}

export interface HlsOptions extends RemuxOptions {
  embyClient?: boolean;
  SegmentContainer?: string | null;
  SegmentLength?: number | null;
  MinSegments?: number | null;
  UserAgent?: string | null;
  KeyframeData?: KeyframeData | null;
  LivePlaylistPath?: string | null;
  AccessToken?: string | null;
  MediaSourceId?: string | null;
  PlaybackUserId?: string | null;
  CurrentRuntimeTicks?: ExactInteger | null;
  ActualSegmentLengthTicks?: ExactInteger | null;
  EnableAdaptiveBitrateStreaming?: boolean;
  RemoteClient?: boolean;
  TrickplayResolutions?: readonly { Width: number; Height: number; Bandwidth: number }[] | null;
  CanDeliverHlsSubtitle?(stream: PlaybackStream): boolean | null | undefined;
}

type HlsTools = Parameters<typeof remuxPlan<PlaybackStream, HlsSource>>[2];
type HlsDeliveryPlan = HlsArgumentPlan & {
  video: PlaybackStream | undefined;
  audio?: PlaybackStream;
  playlistSegmentTicks: bigint;
  keyframeSegments?: bigint[];
  keyframeStarts?: bigint[];
};

export interface HlsProgress extends TranscodeProgress {
  TranscodingPositionTicks?: bigint;
  BytesTranscoded?: bigint;
}

const failure = (code: string, message: string) => new StorageError(code, message);
async function waitForTurn(previous: Promise<void>, signal?: AbortSignal) {
  checkAbort(signal);
  if (!signal) return previous;
  const canceled = Promise.withResolvers<never>();
  const listener = addAbortListener(signal, () => canceled.reject(signal.reason));
  try { await Promise.race([previous, canceled.promise]); }
  finally { listener[Symbol.dispose](); }
  checkAbort(signal);
}
const lower = (value: unknown) => String(value ?? '').toLowerCase();
const liveInitUri = /#EXT-X-MAP:URI="[^"\r\n]+"/u;
const round = (value: number) => { const floor = Math.floor(value); return value - floor === 0.5 ? floor + floor % 2 : Math.round(value); };
export const defaultVttTimestampMapMpegts = 900000n;
const ticksPerSecond = 10000000n;
const int64Minimum = -(2n ** 63n);
const int64Maximum = 2n ** 63n - 1n;
const doubleBits = Buffer.allocUnsafe(8);
const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
const encodeQueryValue = (value: string, preserveComma: boolean) => preserveComma ? encode(value).replaceAll('%2C', ',') : encode(value);
const json = (value: unknown) => JSON.stringify(value, (_, value: unknown) => typeof value === 'bigint' ? value.toString() : value);
const cachePlan = (plan: HlsDeliveryPlan) => ({
  container: plan.container,
  segmentLength: plan.segmentLength,
  runtime: plan.runtime,
  keyframeSegments: plan.keyframeSegments,
  streams: plan.streams.map(stream => [stream.type, stream.index]),
  audio: plan.audioOutput,
  convertAdts: plan.convertAdts,
  preserveAudioPreroll: plan.preserveAudioPreroll,
  trimCopiedAudio: plan.trimCopiedAudio,
  externalAudio: plan.externalAudio,
  videoOutput: plan.videoOutput,
  subtitle: plan.burnSubtitle?.Index,
  video: plan.video ? [lower(plan.video.Codec), String(plan.video.NalLengthSize ?? '')] : null,
});

// A retained tuner initially exposes one automatic AV pair (index -1).
// MediaInfo can replace it with a complete, indexed track list while this
// EVENT is playing. Polls of the same negotiated request must keep using the
// original encoder and segment timeline. Explicit track/quality changes and
// changes in the viewer's encoding permissions must still select a new job.
function retainedEventKey(directory: string, itemId: string | undefined, source: HlsSource, userAgent: string | undefined,
  { AccessToken: _accessToken, QueryString: _query, CanDeliverHlsSubtitle: _deliver, StreamOptions, ...settings }: HlsOptions & { QueryString?: string }) {
  const sorted = (values: Record<string, unknown>) => Object.keys(values).sort().map(key => [key, values[key]]);
  return createHash('sha256').update(json(['retained-event', directory, normalizeHlsId(itemId), source.LiveStreamId, source.Path,
    userAgent, sorted(settings), sorted(StreamOptions ?? {})])).digest('hex');
}

function int64(value: unknown, field: string) {
  if (typeof value === 'number' && !Number.isSafeInteger(value) || typeof value !== 'bigint' && typeof value !== 'number' && typeof value !== 'string'
    || !/^-?\d+$/.test(String(value))) throw new TypeError(`${field} must be an Int64.`);
  const result = BigInt(value);
  if (result < int64Minimum || result > int64Maximum) throw new RangeError(`${field} exceeds the Int64 range.`);
  return result;
}

function compareRationalPower10(numerator: bigint, denominator: bigint, exponent: number) {
  return exponent >= 0 ? numerator - denominator * 10n ** BigInt(exponent)
    : numerator * 10n ** BigInt(-exponent) - denominator;
}

function dotnetDoubleDecimal(value: number) {
  if (value === 0) return { digits: '0', decimalPosition: 1 };
  doubleBits.writeDoubleBE(value);
  const bits = doubleBits.readBigUInt64BE();
  const exponentBits = Number(bits >> 52n & 0x7ffn);
  const fraction = bits & (1n << 52n) - 1n;
  const significand = exponentBits === 0 ? fraction : fraction | 1n << 52n;
  const binaryExponent = exponentBits === 0 ? -1074 : exponentBits - 1023 - 52;
  let numerator = significand, denominator = 1n;
  if (binaryExponent >= 0) numerator <<= BigInt(binaryExponent);
  else denominator <<= BigInt(-binaryExponent);

  let decimalExponent = Math.floor(Math.log10(value));
  while (compareRationalPower10(numerator, denominator, decimalExponent) < 0n) decimalExponent--;
  while (compareRationalPower10(numerator, denominator, decimalExponent + 1) >= 0n) decimalExponent++;
  const scale = 14 - decimalExponent;
  if (scale >= 0) numerator *= 10n ** BigInt(scale);
  else denominator *= 10n ** BigInt(-scale);
  let rounded = numerator / denominator;
  const remainder = numerator % denominator;
  const comparison = remainder * 2n - denominator;
  if (comparison > 0n || comparison === 0n && rounded % 2n !== 0n) rounded++;
  if (rounded === 10n ** 15n) { rounded /= 10n; decimalExponent++; }
  return { digits: rounded.toString().padStart(15, '0'), decimalPosition: decimalExponent + 1 };
}

// .NET custom numeric formatting first converts Double to a 15-significant-
// digit decimal buffer with midpoint-to-even rounding, then rounds the fixed
// decimals away from zero. JavaScript's toFixed skips that first stage.
export function formatHlsDurationTicks(value: ExactInteger) {
  const ticks = int64(value, 'HLS segment duration');
  const seconds = Number(ticks) / Number(ticksPerSecond);
  const negative = seconds < 0;
  const { digits, decimalPosition } = dotnetDoubleDecimal(Math.abs(seconds));
  const retainedDigits = decimalPosition + 6;
  let scaled = 0n;
  if (retainedDigits > 0) {
    const retained = digits.slice(0, retainedDigits).padEnd(retainedDigits, '0');
    scaled = BigInt(retained || '0');
    if (retainedDigits < digits.length && digits[retainedDigits] >= '5') scaled++;
  } else if (retainedDigits === 0 && digits[0] >= '5') scaled = 1n;
  const whole = scaled / 1000000n;
  const fraction = String(scaled % 1000000n).padStart(6, '0');
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

// The native playlist converts each TimeSpan duration to Double seconds and
// back to Int64 ticks for its URL parameters. Preserve that binary64 round
// trip, including midpoint-to-even conversion, instead of emitting the exact
// source delta when Double has already lost low bits.
export function hlsDurationUrlTicks(value: ExactInteger) {
  const ticks = int64(value, 'HLS segment duration');
  const scaled = Number(ticks) / Number(ticksPerSecond) * Number(ticksPerSecond);
  if (!Number.isFinite(scaled)) throw new RangeError('HLS segment duration exceeds the Int64 range.');
  const negative = scaled < 0;
  const absolute = Math.abs(scaled);
  const floor = Math.floor(absolute);
  const fraction = absolute - floor;
  const rounded = fraction < 0.5 ? floor : fraction > 0.5 ? floor + 1 : floor % 2 === 0 ? floor : floor + 1;
  const result = (negative ? -1n : 1n) * BigInt(rounded);
  if (result < int64Minimum || result > int64Maximum) throw new RangeError('HLS segment duration exceeds the Int64 range.');
  return result;
}

const invariantFloat = (value: unknown) => {
  if (typeof value !== 'string' || !/^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|NaN|Infinity)$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && Number.isFinite(Math.fround(parsed)) ? Math.fround(parsed) : undefined;
};

function ffmpegTimeSpanTicks(value: string) {
  const match = /^(-)?(?:(\d+)\.)?([0-1]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,7}))?$/.exec(value);
  if (!match) return undefined;
  const fraction = BigInt((match[6] ?? '').padEnd(7, '0'));
  const ticks = (BigInt(match[2] ?? 0) * 86400n + BigInt(match[3]) * 3600n + BigInt(match[4]) * 60n + BigInt(match[5])) * ticksPerSecond + fraction;
  if (ticks > int64Maximum) return undefined;
  return match[1] ? -ticks : ticks;
}

function millisecondsToTicks(value: number) {
  const ticks = value * 10000;
  if (!Number.isFinite(ticks) || ticks < Number(int64Minimum) || ticks > Number(int64Maximum)) return undefined;
  const negative = ticks < 0, absolute = Math.abs(ticks), floor = Math.floor(absolute), fraction = absolute - floor;
  const rounded = fraction < 0.5 ? floor : fraction > 0.5 ? floor + 1 : floor % 2 === 0 ? floor : floor + 1;
  const result = (negative ? -1n : 1n) * BigInt(rounded);
  return result < int64Minimum || result > int64Maximum ? undefined : result;
}

// Parse FFmpeg's status display at its printed precision. The fps field
// uses a single-space look-ahead. Size and bitrate consume the next token.
export function parseHlsProgressLine(line: string, runtimeTicks: ExactInteger | null | undefined, startTimeTicks: ExactInteger = 0n): HlsProgress | undefined {
  const runtime = runtimeTicks == null ? undefined : int64(runtimeTicks, 'HLS runtime');
  const start = int64(startTimeTicks, 'HLS start time');
  let framerate, completionPercentage, transcodingPositionTicks, bytesTranscoded, bitrate;
  const parts = line.split(' '), totalMs = runtime == null ? 0 : Number(runtime) / 10000, startMs = Number(start) / 10000;
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index], normalized = part.toLowerCase();
    if (normalized === 'fps=' && index + 1 < parts.length) framerate = invariantFloat(parts[index + 1]);
    else if (normalized.startsWith('fps=')) framerate = invariantFloat(part.slice(part.indexOf('=') + 1));
    else if (runtime != null && normalized.startsWith('time=')) {
      const elapsedTicks = ffmpegTimeSpanTicks(part.slice(part.indexOf('=') + 1));
      if (elapsedTicks != null) {
        const currentMs = startMs + Number(elapsedTicks) / 10000;
        transcodingPositionTicks = millisecondsToTicks(currentMs);
        // A live event has an advancing encoder clock but no final duration.
        // Zero is the live plan's sentinel, including the first time=00:00:00.
        completionPercentage = totalMs > 0 && transcodingPositionTicks != null ? 100 * currentMs / totalMs : undefined;
      }
    } else if (normalized.startsWith('size=')) {
      let value = part.slice(part.indexOf('=') + 1);
      if (/kb/i.test(value)) {
        value = value.replace(/kb/gi, '');
        if (/^[+-]?\d+$/.test(value)) bytesTranscoded = BigInt.asIntN(64, BigInt(value) * 1024n);
      }
    } else if (normalized.startsWith('bitrate=')) {
      let value = part.slice(part.indexOf('=') + 1);
      if (/kbits\/s/i.test(value)) {
        value = value.replace(/kbits\/s/gi, '');
        const parsed = invariantFloat(value);
        if (parsed != null) {
          const bits = Math.fround(parsed * 1024);
          if (Number.isFinite(bits)) bitrate = Math.ceil(bits);
        }
      }
    }
  }
  if (framerate == null && transcodingPositionTicks == null) return undefined;
  return { TranscodingPositionTicks: transcodingPositionTicks, Framerate: framerate, CompletionPercentage: completionPercentage, BytesTranscoded: bytesTranscoded, Bitrate: bitrate };
}

export function createHlsProgressParser(runtimeTicks: ExactInteger | null | undefined, startTimeTicks: ExactInteger, report: (progress: HlsProgress) => unknown) {
  if (typeof report !== 'function') throw new TypeError('HLS progress requires a report callback.');
  let pending = '';
  const parse = (line: string) => { const progress = parseHlsProgressLine(line, runtimeTicks, startTimeTicks); if (progress) report(progress); };
  return {
    write(text: string) {
      pending += text;
      const lines = pending.split(/[\r\n]/); pending = lines.pop() ?? '';
      for (const line of lines) parse(line);
    },
    end(text = '') { this.write(text); if (pending) parse(pending); pending = ''; }
  };
}

function watchLiveOutput(output: Readable, timer: NodeJS.Timeout, signal: AbortSignal) {
  // The machine-readable output counters also work for audio-only HLS and
  // durations beyond the range of the display clock used in session reports.
  const previous = new Map<string, bigint>();
  let pending = '';
  output.setEncoding('utf8').on('data', (text: string) => {
    pending += text;
    const lines = pending.split('\n'); pending = lines.pop() ?? '';
    for (const line of lines) {
      const counter = /^(frame|out_time_us)=\s*(-?\d+)\s*$/u.exec(line);
      if (!counter || signal.aborted) continue;
      const value = BigInt(counter[2]);
      if (value > (previous.get(counter[1]) ?? 0n)) {
        previous.set(counter[1], value);
        timer.refresh();
      }
    }
  });
}

export function storedKeyframeData(row?: { KeyframeTicks?: unknown; TotalDuration?: unknown } | null) {
  if (!row) return undefined;
  const text = row.KeyframeTicks;
  let ticks: bigint[] = [];
  if (text != null) {
    if (typeof text !== 'string') throw new TypeError('KeyframeData.KeyframeTicks must contain the native JSON primitive collection.');
    const body = text.trim();
    if (!/^\[(?:\s*|\s*-?(?:0|[1-9]\d*)\s*(?:,\s*-?(?:0|[1-9]\d*)\s*)*)\]$/.test(body)) throw new TypeError('KeyframeData.KeyframeTicks contains invalid native JSON.');
    const values = body.slice(1, -1).trim();
    if (values) ticks = values.split(',').map((value, index) => int64(value.trim(), `KeyframeData.KeyframeTicks[${index}]`));
  }
  return { TotalDuration: int64(row.TotalDuration, 'KeyframeData.TotalDuration'), KeyframeTicks: ticks };
}

export function computeKeyframeSegments(keyframeData: KeyframeData | null | undefined, desiredSegmentLengthMs: number) {
  if (!Number.isSafeInteger(desiredSegmentLengthMs) || desiredSegmentLengthMs <= 0) throw new TypeError('A positive integral segment length is required.');
  const keyframes = keyframeData?.KeyframeTicks;
  if (!keyframeData || !Array.isArray(keyframes)) throw new TypeError('KeyframeData.KeyframeTicks must be an array.');
  const frames = keyframes.map((value: unknown, index) => int64(value, `KeyframeData.KeyframeTicks[${index}]`));
  let totalDuration = int64(keyframeData.TotalDuration, 'KeyframeData.TotalDuration');
  const last = frames.at(-1);
  if (last !== undefined && totalDuration < last) totalDuration = last;
  const desiredSegmentLengthTicks = BigInt(desiredSegmentLengthMs) * 10000n;
  let lastKeyframe = 0n, desiredCutTime = desiredSegmentLengthTicks;
  const segments = [];
  for (const keyframe of frames) {
    if (keyframe < desiredCutTime) continue;
    segments.push(keyframe - lastKeyframe);
    lastKeyframe = keyframe;
    desiredCutTime += desiredSegmentLengthTicks;
  }
  const remaining = totalDuration - lastKeyframe;
  if (remaining > 0n) segments.push(remaining);
  return segments;
}

function keyframeTimeline(keyframeData: KeyframeData | null | undefined, segmentLength: number) {
  if (!keyframeData) return {};
  const keyframeSegments = computeKeyframeSegments(keyframeData, segmentLength * 1000);
  // Native extractors do not persist an empty keyframe result. Treat a
  // malformed or manually inserted empty row as unavailable metadata so the
  // playlist retains a valid second-based target duration.
  if (!keyframeSegments.length) return {};
  const keyframeStarts = [];
  let start = 0n;
  for (const duration of keyframeSegments) { keyframeStarts.push(start); start += hlsDurationUrlTicks(duration); }
  return { keyframeSegments, keyframeStarts };
}

function isHlsTextSubtitle(stream: PlaybackStream | null): stream is PlaybackStream & { Type: 'Subtitle'; Index: number } {
  return hasStreamType(stream, 'Subtitle') && stream.IsTextSubtitleStream === true && typeof stream.Index === 'number';
}

export function hlsPlan(source: HlsSource, options: HlsOptions = {}, tools?: HlsTools): HlsDeliveryPlan {
  const container = lower(options.SegmentContainer ?? options.Container ?? 'ts');
  if (!['ts', 'mp4'].includes(container)) throw failure('not-supported', 'HLS requires MPEG-TS or fragmented MP4 segments.');
  const streams = mediaStreams(source, 'filter');
  const audioStreams = streams.filter((stream): stream is PlaybackStream & { Index: number } =>
    hasStreamType(stream, 'Audio') && typeof stream.Index === 'number').sort((a, b) => a.Index - b.Index);
  const audioOnly = options.MediaType === 'Audio';
  const live = options.LiveInput === true && source.IsInfiniteStream === true;
  const audioIndex = (audioOnly ? undefined : audioStreams.find(stream => stream.Index === options.AudioStreamIndex)?.Index)
    ?? audioStreams.find(stream => (stream.Channels ?? 0) > 0)?.Index ?? audioStreams[0]?.Index;
  const audioCodec = options.AudioCodec || (audioOnly ? undefined : 'aac');
  const plan = remuxPlan<PlaybackStream, HlsSource>(source, { ...options, AudioCodec: audioCodec,
    AudioStreamIndex: live && audioIndex === -1 ? undefined : audioIndex, Container: container, StartTimeTicks: 0n, HlsManifest: true }, tools);
  const video = plan.inputVideo;
  if (plan.streams.some(stream => typeof stream.index !== 'number')) throw failure('not-supported', 'The selected HLS track has no stream index.');
  const selectedAudio = plan.streams.find(stream => stream.type === 'Audio');
  const audio = audioStreams.find(stream => stream.Index === selectedAudio?.index);
  const textSubtitles = streams.filter(isHlsTextSubtitle);
  const selectedSubtitle = textSubtitles.find(stream => stream.Index === options.SubtitleStreamIndex);
  // The current master endpoint does not bind EnableSubtitlesInManifest from
  // its query DTO. A separate subtitle rendition is therefore active only
  // when the selected delivery method itself is Hls.
  const subtitleGroup = textSubtitles.length > 0 && options.SubtitleMethod === 'Hls';
  const externalHlsFormat = (stream: PlaybackStream) => ['srt', 'subrip', 'vtt', 'webvtt', 'ass', 'ssa', 'smi'].includes(lower(path.win32.extname(stream.Path ?? '').slice(1) || stream.Codec));
  const deliverable = (stream: PlaybackStream) => options.CanDeliverHlsSubtitle?.(stream) ?? (stream.IsExternal && externalHlsFormat(stream));
  const videoOutput = plan.videoOutput;
  if (!audioOnly && (!video || !['h264', 'hevc', 'av1', 'vp9'].includes(videoOutput?.codec ?? '')) || plan.streams.some(stream => stream.type === 'Subtitle')
    || options.SubtitleMethod === 'Hls' && (!selectedSubtitle || !deliverable(selectedSubtitle))
    || subtitleGroup && textSubtitles.some(stream => !deliverable(stream))) throw failure('not-supported', 'This HLS stream requires an unavailable manifest or processing branch.');
  const rate = plan.videoOutput?.frameRate;
  const copy = plan.videoOutput?.encoder === 'copy';
  const mobileApple = /appletv|cfnetwork|ipad|iphone|ipod/iu.test(options.UserAgent ?? '');
  const segmentLength = options.SegmentLength ?? (!copy || live && !mobileApple ? 3 : 6);
  const runtime = BigInt(source.RunTimeTicks ?? 0);
  if (!Number.isSafeInteger(segmentLength) || segmentLength <= 0 || segmentLength > 86400 || !live && runtime <= 0n) throw failure('invalid-request', 'HLS requires a valid duration and a positive segment length.');
  if ((runtime + BigInt(segmentLength) * 10000000n - 1n) / (BigInt(segmentLength) * 10000000n) > 100000n) throw failure('invalid-request', 'The HLS playlist exceeds the supported segment count.');
  let playlistMilliseconds = segmentLength * 1000;
  if (!copy && rate && Math.abs(rate - Math.floor(rate + 0.001)) > 0.001) {
    playlistMilliseconds = Math.ceil(playlistMilliseconds * Math.ceil(rate) / rate);
  }
  const timeline = copy ? keyframeTimeline(options.KeyframeData, segmentLength) : {};
  if ((timeline.keyframeSegments?.length ?? 0) > 100000) throw failure('invalid-request', 'The HLS playlist exceeds the supported segment count.');
  const details = { ...plan, video, audio, segmentLength, playlistSegmentTicks: BigInt(playlistMilliseconds) * 10000n, runtime, ...timeline };
  if (!video) return { ...details, video };
  if (!videoOutput) throw failure('not-supported', 'The selected HLS video stream cannot be processed.');
  return { ...details, video, videoOutput };
}

function audioBitrate(audio: PlaybackStream | undefined, options: HlsOptions) {
  if (!audio) return 0;
  const channels = audio.Channels ?? 2;
  return ['aac', 'mp3', 'opus', 'vorbis', 'ac3', 'eac3', ''].includes(lower(options.AudioCodec)) ? Math.min(options.AudioBitRate ?? 2147483647, channels >= 6 ? 640000 : channels * 128000) : ['alac', 'flac', 'truehd'].includes(lower(options.AudioCodec)) ? audio.BitRate ?? 0 : channels * 128000;
}

const adaptiveBitrateSteps = [
  [10000000, 2000000], [5000000, 1500000], [3000000, 1000000], [2000000, 500000],
  [1000000, 300000], [600000, 200000], [400000, 100000],
];

const defaultPlaylistLevels: Readonly<Record<string, number | undefined>> = { h264: 41, hevc: 120, av1: 19 };
const vp9PictureLevels = [[36864, 10], [73728, 11], [122880, 20], [245760, 21], [552960, 30], [983040, 31]];

function transcodedPlaylistLevel(codec: string | undefined, options: HlsOptions) {
  if (codec === undefined) return;
  const defaultLevel = defaultPlaylistLevels[codec];
  if (defaultLevel == null) return;
  const h265 = codec === 'hevc' ? options.StreamOptions?.['h265-level'] : undefined;
  const value = [options.Level, h265, options.StreamOptions?.[`${codec}-level`]].find(entry => entry != null && entry !== '');
  return normalizeTranscodingLevel(codec, value ?? defaultLevel);
}

function vp9PlaylistLevel(video: PlaybackStream) {
  const pixels = (video.Width ?? 0) * (video.Height ?? 0);
  if (pixels <= 0 || pixels > 35651584) return 0;
  const smallPicture = vp9PictureLevels.find(([maximum]) => pixels <= maximum);
  if (smallPicture) return smallPicture[1];
  const sampleRate = Math.fround(Math.fround(pixels) * Math.fround(video.ReferenceFrameRate ?? 30));
  if (pixels <= 2228224) return sampleRate <= 83558400 ? 40 : 41;
  if (pixels <= 8912896) return sampleRate <= 311951360 ? 50 : sampleRate <= 588251136 ? 51 : 52;
  return sampleRate <= 1176502272 ? 60 : sampleRate <= 4706009088 ? 61 : 62;
}

function playlistVideoCodec(codec: string | undefined, profile: string | null | undefined, level: number | null | undefined, copiedVideo?: PlaybackStream) {
  if (!level || !Number.isInteger(level)) return '';
  const copiedBitDepth = copiedVideo?.BitDepth;
  const bitDepth = copiedBitDepth != null && [8, 10, 12].includes(copiedBitDepth) ? copiedBitDepth : 8;
  const twoDigits = (value: number) => String(value).padStart(2, '0');
  if (codec === 'h264') {
    const profiles: Readonly<Record<string, string | undefined>> = { high: '6400', main: '4D40', baseline: '42E0' };
    const prefix = profiles[lower(profile)] ?? '4240';
    return `avc1.${prefix}${level.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  if (codec === 'hevc') return `hvc1.${['main10', 'main 10'].includes(lower(profile)) ? '2' : '1'}.4.L${level}.B0`;
  if (codec === 'av1') {
    const profiles: Readonly<Record<string, number | undefined>> = { high: 1, professional: 2 };
    const profileId = profiles[lower(profile)] ?? 0;
    return `av01.${profileId}.${twoDigits(level > 0 && level <= 31 ? level : 19)}M.${twoDigits(bitDepth)}`;
  }
  if (codec === 'vp9' && copiedVideo) {
    const formats: Readonly<Record<string, number | undefined>> = { yuv422p: 1, yuv444p: 1, yuv420p10le: 2, yuv420p12le: 2,
      yuv422p10le: 3, yuv422p12le: 3, yuv444p10le: 3, yuv444p12le: 3 };
    const profileId = formats[copiedVideo.PixelFormat ?? ''] ?? 0;
    return `vp09.${twoDigits(profileId)}.${twoDigits(vp9PlaylistLevel(copiedVideo))}.${twoDigits(bitDepth)}`;
  }
  return '';
}

function requestedPlaylistProfile(codec: string | undefined, options: HlsOptions) {
  const value = options.Profile || options.StreamOptions?.[`${codec}-profile`];
  return typeof value === 'string' ? value.split(/[|,]/u).find(Boolean) : undefined;
}

function playlistAudioCodec(output: AudioPlan | undefined, stream: PlaybackStream | undefined, options: HlsOptions) {
  if (!output) return;
  const copy = output.encoder === 'copy';
  if (output.codec === 'aac') {
    const profile = copy ? stream?.Profile : requestedPlaylistProfile('aac', options);
    return lower(profile) === 'he-aac' ? 'mp4a.40.5' : 'mp4a.40.2';
  }
  if (output.codec === 'dts') {
    const profile = copy ? lower(stream?.Profile) : 'dts';
    if (['dts-hd hra', 'dts-hd ma', 'dts-hd ma + dts:x', 'dts-hd ma + dts:x imax'].includes(profile)) return 'dtsh';
    return profile === 'dts express' ? 'dtse' : 'dtsc';
  }
  const codecs: Readonly<Record<string, string | undefined>> = { mp3: 'mp4a.40.34', ac3: 'ac-3', eac3: 'ec-3', alac: 'alac', flac: 'fLaC', opus: 'Opus', truehd: 'mlpa' };
  return codecs[output.codec];
}

export function masterPlaylist(source: HlsSource, options: HlsOptions = {}, query = '', tools?: HlsTools) {
  const plan = hlsPlan(source, options, tools), { video, videoOutput, audio, audioOutput } = plan;
  // The variant timeline is driven by each segment's runtimeTicks. Carrying
  // the master's resume position into segment requests makes them invalid.
  const parameters = [...new URLSearchParams(query)].filter(([name]) => lower(name) !== 'starttimeticks');
  const videoCopied = videoOutput?.encoder === 'copy';
  if (videoCopied && plan.container === 'ts' && video?.Rotation) {
    // MPEG-TS cannot carry the display matrix used by the original file.
    const allowCopy = parameters.find(([name]) => lower(name) === 'allowvideostreamcopy');
    if (allowCopy) allowCopy[1] = 'false'; else parameters.push(['AllowVideoStreamCopy', 'false']);
    if (!parameters.some(([name]) => lower(name) === 'videocodec')) parameters.push(['VideoCodec', options.VideoCodec || 'h264']);
  }
  if (audioOutput) {
    const audioKey = parameters.find(entry => lower(entry[0]) === 'audiocodec');
    const codec = audioOutput.encoder === 'copy' ? 'copy' : audioOutput.codec;
    if (audioKey) audioKey[1] = codec; else parameters.push(['AudioCodec', codec]);
  }
  if (options.SegmentContainer && !parameters.some(([key]) => lower(key) === 'segmentcontainer')) parameters.push(['SegmentContainer', options.SegmentContainer]);
  if (options.TranscodeReasons?.trim() && !parameters.some(([key]) => lower(key) === 'transcodereasons')) {
    parameters.push(['TranscodeReasons', options.TranscodeReasons]);
  }
  const playlist = plan.live ? options.LivePlaylistPath ?? 'live.m3u8' : 'main.m3u8';
  const variantUrl = (entries: readonly [string, string][]) => playlist + '?'
    + entries.map(([key, value]) => `${encode(key)}=${encodeQueryValue(value, Boolean(video))}`).join('&');
  const profile = videoCopied && videoOutput.profile ? videoOutput.profile : requestedPlaylistProfile(videoOutput?.codec, options);
  const level = (videoCopied ? videoOutput.level : undefined) ?? transcodedPlaylistLevel(videoOutput?.codec, options);
  const videoCodec = playlistVideoCodec(videoOutput?.codec, profile, level, videoCopied ? video : undefined);
  const audioCodec = playlistAudioCodec(audioOutput, audio, options);
  const bitrate = (videoOutput?.bitrate ?? 0) + (audioOutput?.encoder === 'copy'
    ? audioBitrate(audio, video ? options : { ...options, AudioCodec: 'copy' }) : audioOutput?.bitrate ?? 0);
  const ranges: readonly string[] = video ? videoCopied ? videoColorRange(video) : ['SDR', 'SDR'] : ['Unknown', 'Unknown'];
  const [range, rangeType] = ranges;
  const subtitles = mediaStreams(source, 'filter').filter(isHlsTextSubtitle);
  const subtitleGroup = subtitles.length > 0 && options.SubtitleMethod === 'Hls' ? 'subs' : null;
  const videoRange = range === 'HDR' ? rangeType.includes('HLG') || video?.ColorTransfer === 'arib-std-b67' ? 'HLG' : 'PQ' : range;
  let attributes = '';
  if (videoOutput?.width && videoOutput?.height) attributes += `,RESOLUTION=${videoOutput.width}x${videoOutput.height}`;
  const frameRate = video && (options.Framerate ?? (options.MaxFramerate != null ? Math.min(options.MaxFramerate, video.RealFrameRate ?? options.MaxFramerate) : video.RealFrameRate));
  if (frameRate) attributes += `,FRAME-RATE=${round(frameRate * 1000) / 1000}`;
  if (subtitleGroup) attributes += `,SUBTITLES="${subtitleGroup}"`;
  const streamInfo = (bandwidth: number, range = videoRange, codec = videoCodec, supplemental?: string | null) => {
    const rangeField = range === 'Unknown' ? '' : `,VIDEO-RANGE=${range}`;
    const codecs = [codec, audioCodec].filter(Boolean).join(',');
    const codecsField = codecs ? `,CODECS="${codecs}"` : '';
    const supplementalField = supplemental ? `,SUPPLEMENTAL-CODECS="${supplemental}"` : '';
    return `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},AVERAGE-BANDWIDTH=${bandwidth}${rangeField}${codecsField}${supplementalField}${attributes}`;
  };
  const escapeM3u8Attribute = (value: unknown) => String(value ?? '').replace(/[\r\n"]/gu, ' ');
  const lines = ['#EXTM3U'];
  const token = options.AccessToken ?? parameters.find(([key]) => /^api_?key$/iu.test(key))?.[1] ?? '';
  const credential = `${mediaTokenParameter(options.embyClient)}=${encodeURIComponent(String(token))}`;
  const mediaSourceId = plan.live ? source.Id : (options.MediaSourceId ?? source.Id);
  const encodedMediaSourceId = encodeURIComponent(String(mediaSourceId ?? ''));
  if (subtitleGroup) {
    const selectedIndex = options.SubtitleStreamIndex;
    const timestampMap = lower(options.SegmentContainer) === 'mp4' ? 0n : defaultVttTimestampMapMpegts;
    for (const stream of subtitles) lines.push(`#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${escapeM3u8Attribute(stream.DisplayTitle)}",DEFAULT=${stream.Index === selectedIndex ? 'YES' : 'NO'},FORCED=${stream.IsForced ? 'YES' : 'NO'},AUTOSELECT=YES,URI="${encodedMediaSourceId}/Subtitles/${stream.Index}/subtitles.m3u8?SegmentLength=30&${credential}&VttTimestampMapMpegts=${timestampMap}",LANGUAGE="${escapeM3u8Attribute(stream.Language ?? 'Unknown')}"`);
  }
  const hdr = videoOutput?.hdr;
  if (hdr?.standaloneDoviCodec) lines.push(streamInfo(bitrate, 'PQ', hdr.standaloneDoviCodec), variantUrl(parameters));
  const supplemental = hdr?.supplementalDoviCodec ?? (hdr?.supplementalHdr10Plus && videoCodec ? `${videoCodec}/cdm4` : undefined);
  lines.push(streamInfo(bitrate, videoRange, videoCodec, supplemental), variantUrl(parameters));
  if (videoCopied && range === 'HDR' && options.PermitVideoEncoding !== false) {
    const { AllowAv1Encoding, AllowHevcEncoding } = tools?.configuration ?? {};
    const copyCodec = videoOutput.codec;
    const sameCodecSdr = copyCodec === 'hevc' && AllowHevcEncoding || copyCodec === 'av1' && AllowAv1Encoding;
    for (const codec of sameCodecSdr ? [copyCodec, 'h264'] : ['h264']) {
      const variants = new URLSearchParams(parameters);
      const settings: Record<string, string> = { VideoCodec: codec, AllowVideoStreamCopy: 'false' };
      if (codec !== 'h264') settings[`${codec}-profile`] = 'main';
      for (const [key, value] of Object.entries(settings)) {
        const existing = [...variants.keys()].find(name => lower(name) === lower(key));
        variants.set(existing ?? key, value);
      }
      const variantProfile = requestedPlaylistProfile(codec, options);
      const variantLevel = transcodedPlaylistLevel(codec, options);
      lines.push(streamInfo(bitrate, 'SDR', playlistVideoCodec(codec, variantProfile, variantLevel)), variantUrl([...variants]));
    }
  }
  if (videoCopied && range === 'SDR' && videoOutput.codec === 'hevc' && (level ?? 0) > 150) {
    lines.push(streamInfo(bitrate, videoRange, playlistVideoCodec('hevc', profile, 150), supplemental), variantUrl(parameters));
  }
  if (options.EnableAdaptiveBitrateStreaming && options.RemoteClient && !plan.live && source.Path?.trim()
    && videoOutput && !videoCopied && audioOutput?.encoder !== 'copy' && options.VideoBitRate != null) {
    const variation = adaptiveBitrateSteps.find(([threshold]) => bitrate >= threshold)?.[1] ?? 50000;
    const variants = parameters.filter(([key]) => lower(key) !== 'videobitrate');
    const index = parameters.findIndex(([key]) => lower(key) === 'videobitrate');
    const key = index < 0 ? 'VideoBitrate' : parameters[index][0];
    const position = index < 0 ? variants.length : index;
    for (const reduction of [variation, 2 * variation]) {
      const variantVideoBitrate = options.VideoBitRate - reduction;
      const variantBandwidth = bitrate - reduction;
      if (variantVideoBitrate <= 0 || variantBandwidth <= 0) continue;
      const entries = variants.slice();
      entries.splice(position, 0, [key, String(variantVideoBitrate)]);
      lines.push(streamInfo(variantBandwidth), variantUrl(entries));
    }
  }
  for (const resolution of options.TrickplayResolutions ?? []) {
    const { Width, Height, Bandwidth } = resolution;
    const uri = `Trickplay/${Width}/tiles.m3u8?MediaSourceId=${encodedMediaSourceId}&${credential}`;
    lines.push(`#EXT-X-IMAGE-STREAM-INF:BANDWIDTH=${Bandwidth},RESOLUTION=${Width}x${Height},CODECS="jpeg",URI="${uri}"`);
  }
  lines.push('');
  return lines.join('\r\n');
}

export function subtitlePlaylist(source: Pick<HlsSource, 'RunTimeTicks'>, segmentLength: number, accessToken: string | null = '',
  vttTimestampMapMpegts: ExactInteger = defaultVttTimestampMapMpegts, embyClient = false) {
  const runtime = BigInt(source.RunTimeTicks ?? -1);
  if (runtime <= 0n) throw failure('invalid-request', 'HLS subtitles are not supported for this media.');
  // SubtitleController accepts any positive Int32. Allocation is bounded
  // by the number of segments, independent of the requested duration.
  if (!Number.isInteger(segmentLength) || segmentLength <= 0 || segmentLength > 2147483647)
    throw failure('invalid-request', 'The subtitle segment length must be a positive Int32.');
  const segmentTicks = BigInt(segmentLength) * 10000000n;
  if ((runtime + segmentTicks - 1n) / segmentTicks > 100000n) throw failure('invalid-request', 'The HLS subtitle playlist exceeds the supported segment count.');
  const credential = `${mediaTokenParameter(embyClient)}=${encodeURIComponent(String(accessToken))}`;
  const lines = ['#EXTM3U', `#EXT-X-TARGETDURATION:${segmentLength}`, '#EXT-X-VERSION:3', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
  for (let position = 0n; position < runtime; position += segmentTicks) {
    const length = runtime - position < segmentTicks ? runtime - position : segmentTicks;
    const seconds = Number(length) / 10000000;
    const end = runtime < position + segmentTicks ? runtime : position + segmentTicks;
    lines.push(`#EXTINF:${seconds},`, `stream.vtt?CopyTimestamps=true&AddVttTimeMap=true&StartPositionTicks=${position}&EndPositionTicks=${end}&${credential}&VttTimestampMapMpegts=${vttTimestampMapMpegts}`);
  }
  lines.push('#EXT-X-ENDLIST', '');
  return lines.join('\r\n');
}

export function mainPlaylist(source: HlsSource, options: HlsOptions = {}, query = '', tools?: HlsTools) {
  const plan = hlsPlan(source, options, tools), length = plan.playlistSegmentTicks;
  const suffix = query ? '?' + query.replace(/^\?/, '') + '&' : '?';
  const segment = (index: number, start: number | bigint, duration: number | bigint) => `hls1/main/${index}.${plan.container}${suffix}runtimeTicks=${start}&actualSegmentLengthTicks=${duration}`;
  const durations = plan.keyframeSegments ?? Array.from({ length: Number((plan.runtime + length - 1n) / length) }, (_, index) => {
    const start = BigInt(index) * length;
    return plan.runtime - start < length ? plan.runtime - start : length;
  });
  const maximum = durations.reduce((left, right) => left > right ? left : right);
  const lines = ['#EXTM3U', '#EXT-X-PLAYLIST-TYPE:VOD', `#EXT-X-VERSION:${plan.container === 'mp4' ? 7 : 3}`, `#EXT-X-TARGETDURATION:${Math.ceil(Number(maximum) / Number(ticksPerSecond))}`, '#EXT-X-MEDIA-SEQUENCE:0'];
  if (plan.container === 'mp4') lines.push(`#EXT-X-MAP:URI="${segment(-1, 0, 0)}"`);
  let start = 0n;
  for (let index = 0; index < durations.length; index++) {
    const duration = durations[index];
    const urlDuration = hlsDurationUrlTicks(duration);
    lines.push(`#EXTINF:${formatHlsDurationTicks(duration)}, nodesc`, segment(index, start, urlDuration));
    start += urlDuration;
  }
  lines.push('#EXT-X-ENDLIST', '');
  return lines.join('\r\n');
}

const exists = async (file: string) => stat(file).catch((error: unknown) => { if (failureProperty(error, 'code') !== 'ENOENT') throw error; });
const operationFailure = (errors: readonly unknown[]) => orderedFailure(errors, 'HLS cleanup failed.');

interface HlsEncoding extends ReturnType<RemuxService['mediaEncoder']['getEncodingOptions']> {
  AllowOnDemandMetadataBasedKeyframeExtractionForExtensions?: readonly (string | null)[] | null;
  MaxMuxingQueueSize?: number | null;
  EnableThrottling?: boolean;
  ThrottleDelaySeconds?: number | null;
  EnableSegmentDeletion?: boolean;
  SegmentKeepSeconds?: number | null;
}

type HlsStorage = Pick<VirtualFileSystem, 'openRead' | 'openReadSnapshot' | 'list' | 'stat' | 'capabilities'> & Partial<Pick<VirtualFileSystem, 'resolve'>>;
type HlsRemux = Pick<RemuxService, 'available' | 'bridge' | 'canOpenSidecar' | 'close' | 'jobs' | 'leaseSidecar' | 'subtitleBurn'>;
export type HlsProcessEvent = { pid: number | undefined; args: string[] };
type HlsPhase = 'start' | 'progress' | 'exit';
export type HlsProgressEvent = HlsProgress & TranscodeSession & { phase: HlsPhase; sequence?: number };
type HlsCleanup = { promise: Promise<void>; error?: unknown };
type HlsExecution = { threads: number; version: string | null; maxMuxingQueueSize: number };
type HlsExecutablePlan = HlsDeliveryPlan & { execution: HlsExecution };
type HlsDiskInput = Awaited<ReturnType<typeof resolveDiscInput>>;
type HlsInputLease = Pick<ProbeLease, 'url' | 'release'> & { redact?(text: string): string };

interface HlsServiceOptions {
  vfs: HlsStorage;
  bridge?: RemuxService['bridge'];
  remux?: HlsRemux;
  mediaEncoder: RemuxService['mediaEncoder'];
  getCacheDirectory(): string | PromiseLike<string>;
  getEncodingOptions(): HlsEncoding;
  maxConcurrentJobs?: number;
  maxCompletedCacheJobs?: number;
  idleTimeoutMs?: number;
  completedCacheTtlMs?: number;
  activityTimeoutMs?: number;
  timeoutMs?: number;
  onError?(error: unknown): unknown;
  onProcess?(event: HlsProcessEvent): unknown;
  onProgress?(event: HlsProgressEvent): unknown;
  onEventStop?(liveStreamId: string, playSessionId?: string | null, userId?: string | null, deviceId?: string | null): unknown;
  tunerHttpOrigins?(hostId?: string | null): Promise<string[]>;
}

interface HlsJobInput {
  key: string;
  plan: HlsExecutablePlan;
  options: HlsOptions;
  source: HlsSource;
  virtualPath: string | undefined;
  version?: string | null;
  cacheDirectory: string;
  openRead?: OpenLiveRead;
  eventId?: string;
  itemId?: string;
  tunerHostId?: string | null;
  disc?: HlsDiskInput;
  audioTimeline?: string;
}

function liveHttpHeaders(headers: object | null | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const entries = Object.entries(headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export interface HlsEventAccess {
  itemId?: string;
  userId?: string;
  isApiKey?: boolean;
}

const normalizeHlsId = (value: string | null | undefined) => value?.replaceAll('-', '').toLowerCase() ?? '';

interface HlsJob extends HlsJobInput, TranscodeJob {
  options: HlsOptions;
  controller: AbortController;
  directory: Promise<string>;
  readers: number;
  activeSegments: Map<number, number>;
  pendingReaders: Set<Promise<void>>;
  tail: Promise<void>;
  lastTouchedAt: number;
  idle?: NodeJS.Timeout;
  cleaner?: NodeJS.Timeout;
  failedExpiry?: number;
  processController?: AbortController;
  progress?: HlsProgress;
  done?: Promise<void>;
  removing?: Promise<void>;
  cleaning?: Promise<void>;
  eventStart?: Promise<void>;
  releaseLiveStream?: boolean;
  isPaused?: boolean;
  sessionBound?: boolean;
  sessionAudio?: boolean;
  videoInput?: { version: string; mount: NonNullable<ProbeLeaseOptions['snapshotMount']> };
  initializationReady?: boolean;
  exited?: boolean;
  served?: boolean;
  throttle?: HlsThrottle | null;
  requestedEnd?: bigint;
  downloadPositionTicks?: bigint;
  startNumber?: number;
  error?: unknown;
}

interface HlsActivity extends TranscodeJob {
  plan: HlsExecutablePlan;
  options: HlsOptions;
  expiry: NodeJS.Timeout;
  progress?: HlsProgress;
}

export class HlsService {
  #jobs = new Map<string, HlsJob>();
  #liveJobs = new Set<HlsJob>();
  #events = new Map<string, HlsJob>();
  #liveBridge: LiveStreamReadBridge | undefined;
  #activity = new Map<string, HlsActivity>();
  #inputAdapters = new WeakMap<StorageAdapter, string>();
  #closed = false;
  #closing: Promise<void> | undefined;
  #lifetime = new AbortController();
  #pending = new Set<Promise<unknown>>();
  #launchTail = Promise.resolve();
  #cacheReady: { directory: string; promise: Promise<void> } | undefined;
  #initializations = new Set<{ error?: unknown }>();
  #cache: TranscodeCache;
  #cleanup = new Set<HlsCleanup>();

  declare readonly vfs: HlsStorage;
  declare readonly mediaEncoder: RemuxService['mediaEncoder'];
  declare readonly remux: HlsRemux;
  declare readonly ownsRemux: boolean;
  declare readonly getCacheDirectory: HlsServiceOptions['getCacheDirectory'];
  declare readonly getEncodingOptions: HlsServiceOptions['getEncodingOptions'];
  declare readonly maxConcurrentJobs: number;
  declare readonly maxCompletedCacheJobs: number;
  declare readonly idleTimeoutMs: number;
  declare readonly completedCacheTtlMs: number;
  declare readonly activityTimeoutMs: number;
  declare readonly timeoutMs: number;
  declare readonly onError: NonNullable<HlsServiceOptions['onError']>;
  declare readonly onProcess: NonNullable<HlsServiceOptions['onProcess']>;
  declare readonly onProgress: NonNullable<HlsServiceOptions['onProgress']>;
  declare readonly onEventStop?: HlsServiceOptions['onEventStop'];
  declare readonly tunerHttpOrigins?: HlsServiceOptions['tunerHttpOrigins'];

  constructor({ vfs, bridge, remux, mediaEncoder, getCacheDirectory, getEncodingOptions, maxConcurrentJobs = 4, maxCompletedCacheJobs = 64, idleTimeoutMs = 60000,
    completedCacheTtlMs = 24 * 60 * 60 * 1000, activityTimeoutMs = 5 * 60 * 1000, timeoutMs = 21600000,
    onError = () => {}, onProcess = () => {}, onProgress = () => {}, onEventStop, tunerHttpOrigins }: HlsServiceOptions) {
    if (!vfs) throw new TypeError('HLS requires VFS.');
    if (!mediaEncoder) throw new TypeError('HLS requires its startup media encoder.');
    if (typeof getCacheDirectory !== 'function' || typeof getEncodingOptions !== 'function') throw new TypeError('HLS requires current encoding and transcode directory callbacks.');
    for (const value of [maxConcurrentJobs, maxCompletedCacheJobs, idleTimeoutMs, completedCacheTtlMs, activityTimeoutMs, timeoutMs]) if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Positive HLS limits are required.');
    Object.assign(this, { vfs, mediaEncoder, remux: remux ?? new RemuxService({ vfs, bridge, mediaEncoder }), ownsRemux: !remux,
      getCacheDirectory, getEncodingOptions, maxConcurrentJobs, maxCompletedCacheJobs, idleTimeoutMs, completedCacheTtlMs, activityTimeoutMs, timeoutMs, onError, onProcess, onProgress, onEventStop, tunerHttpOrigins });
    this.#cache = new TranscodeCache('hls', onError);
  }
  #track<Result>(operation: () => Result | PromiseLike<Result>): Promise<Result> {
    if (this.#closed) return Promise.reject(failure('closed', 'HLS is closed.'));
    const pending = Promise.resolve().then<Result>(() => { checkAbort(this.#lifetime.signal); return operation(); });
    this.#pending.add(pending);
    const finish = () => this.#pending.delete(pending); pending.then(finish, finish);
    return pending;
  }
  async initialize() { return (await this.#initialize()).available; }
  #initialize() {
    return this.#track(async () => {
      const initialization: { error?: unknown } = {}; this.#initializations.add(initialization);
      try {
        const directory = path.resolve(await this.getCacheDirectory()); this.#lifetime.signal.throwIfAborted();
        let ready = this.#cacheReady;
        if (ready?.directory !== directory) {
          ready = { directory, promise: this.#cache.prepare(directory) }; this.#cacheReady = ready;
          ready.promise.catch(() => { if (this.#cacheReady === ready) this.#cacheReady = undefined; });
        }
        await ready.promise; this.#lifetime.signal.throwIfAborted();
        const available = this.mediaEncoder.ready; this.#lifetime.signal.throwIfAborted();
        return { directory, available };
      } catch (error) {
        if (!this.#lifetime.signal.aborted || error !== this.#lifetime.signal.reason) initialization.error = error;
        throw error;
      } finally { if (!Object.hasOwn(initialization, 'error')) this.#initializations.delete(initialization); }
    });
  }
  mediaTools(configuration = this.getEncodingOptions()) {
    return { configuration, capabilities: this.mediaEncoder.capabilities, version: this.mediaEncoder.version,
      subtitleBurn: this.remux.subtitleBurn, canOpenSidecar: this.remux.canOpenSidecar };
  }
  plan(source: HlsSource, options: HlsOptions, configuration = this.getEncodingOptions()) {
    return hlsPlan(source, options, this.mediaTools(configuration));
  }
  supports(source: HlsSource, options: HlsOptions) { if (!this.remux.available || this.#closed) return false; try { this.plan(source, options); return true; } catch { return false; } }
  get jobs() { return this.remux.jobs; }
  hasJob(playSessionId?: string | null) { return this.jobs.hasJob(playSessionId); }
  getTranscodingInfo(deviceId?: string | null) { return this.jobs.getTranscodingInfo(deviceId); }
  #describe(job: HlsJob | HlsActivity) {
    const { videoOutput, audio, audioOutput } = job.plan;
    const bitrate = (videoOutput?.bitrate ?? 0)
      + (audioOutput?.encoder === 'copy' ? audioBitrate(audio, job.options) : audioOutput?.bitrate ?? 0);
    return transcodingInfo(job.plan, job.options, job.progress, this.getEncodingOptions().HardwareAccelerationType, bitrate);
  }

  #reportProgress(job: HlsJob, progress: HlsProgress | undefined, phase: HlsPhase) {
    job.progress = progress;
    try { this.onProgress({ phase, sequence: job.sequence, DeviceId: job.options.DeviceId, PlaySessionId: job.options.PlaySessionId, ...(progress ?? {}) }); }
    catch (error) { this.onError(error); }
  }
  ping(playSessionId?: string | null, isPaused?: boolean | null, ownership?: TranscodeStopOwnership) {
    this.jobs.ping(playSessionId, isPaused, ownership);
  }
  #touch(job: HlsJob) {
    clearTimeout(job.idle);
    const now = Date.now();
    if (job.eventId && job.exited && job.error) job.failedExpiry ??= now + this.idleTimeoutMs;
    if ((job.eventId || job.sessionBound) && job.readers || job.controller.signal.aborted || job.removing) return;
    job.lastTouchedAt = now;
    let delayMs = this.idleTimeoutMs;
    if (!job.active || job.exited && !job.eventId) {
      if (job.readers) return;
      if (!job.eventId && !job.sessionBound && !(job.error && job.active)) delayMs = this.completedCacheTtlMs;
    }
    if (job.failedExpiry !== undefined) delayMs = Math.max(0, job.failedExpiry - now);
    job.idle = setTimeout(() => { this.#remove(job).catch(error => this.onError(error)); }, delayMs); job.idle.unref();
  }
  #activityKey(options: TranscodeSession) {
    const owner = normalizeHlsId(options.PlaybackUserId);
    if (options.PlaySessionId?.trim()) return `${owner}:session:${lower(options.PlaySessionId)}`;
    if (options.DeviceId?.trim()) return `${owner}:device:${lower(options.DeviceId)}`;
  }
  #versionOwner(path: string | undefined, version?: string | null) {
    if (version == null || path == null) return;
    const binding = this.vfs.resolve?.(path);
    if (!binding) return;
    if (!this.#inputAdapters.has(binding.adapter)) this.#inputAdapters.set(binding.adapter, randomUUID());
    return [this.#inputAdapters.get(binding.adapter), binding.path];
  }
  #retainActivity(job: HlsJob) {
    const key = this.#activityKey(job.options); if (!key) return;
    if (this.#activity.has(key)) this.#forgetActivity(key);
    const activity: HlsActivity = { active: true, plan: job.plan, options: job.options, sequence: job.sequence,
      expiry: setTimeout(() => this.#forgetActivity(key), this.activityTimeoutMs).unref() };
    this.#activity.set(key, activity);
    this.jobs.register(activity, { describe: () => this.#describe(activity), stop: () => this.#forgetActivity(key), ping: () => activity.expiry.refresh() });
  }
  #forgetActivity(key: string) {
    const activity = this.#activity.get(key);
    if (!activity) return;
    clearTimeout(activity.expiry);
    this.jobs.unregister(activity);
    this.#activity.delete(key);
  }
  #dropActivity(options: TranscodeSession) {
    for (const [key, activity] of this.#activity) {
      if (matchesJob(activity, options.DeviceId, options.PlaySessionId, { userId: options.PlaybackUserId })) this.#forgetActivity(key);
    }
  }
  async #remove(job: HlsJob) {
    if (job.removing) return job.removing;
    job.controller.abort(); clearTimeout(job.idle); clearInterval(job.cleaner);
    if (this.#jobs.get(job.key) === job) this.#jobs.delete(job.key);
    this.jobs.unregister(job);
    if (job.eventId && this.#events.get(job.eventId) === job) this.#events.delete(job.eventId);
    job.removing = (async () => {
      await job.tail; await Promise.all([...job.pendingReaders]);
      const errors: unknown[] = []; let directory: string | undefined;
      try { await job.done; } catch (error) { errors.push(error); }
      if (job.releaseLiveStream && job.options.LiveStreamId) {
        try { await this.onEventStop?.(job.options.LiveStreamId, job.options.PlaySessionId, job.options.PlaybackUserId, job.options.DeviceId); }
        catch (error) { errors.push(error); }
      }
      try { directory = await job.directory; } catch (error) { errors.push(error); }
      if (directory !== undefined) try {
        await this.#cache.remove(job.cacheDirectory, directory);
      } catch (error) { errors.push(error); }
      this.#liveJobs.delete(job);
      if (errors.length) throw operationFailure(errors);
    })();
    const cleanup: HlsCleanup = { promise: job.removing }; this.#cleanup.add(cleanup);
    job.removing.then(() => this.#cleanup.delete(cleanup), error => { cleanup.error = error; this.onError(error); });
    return job.removing;
  }
  async stop(deviceId?: string | null, playSessionId?: string | null, ownership?: { userId?: string | null; isAdmin?: boolean }) {
    await this.jobs.stop(deviceId, playSessionId, ownership);
  }
  #evictCompletedCacheOverflow() {
    const completed = [...this.#jobs.values()]
      .filter(value => value.exited && !value.readers && !value.removing && !value.eventId);
    if (completed.length < this.maxCompletedCacheJobs) return;
    completed.sort((a, b) => (a.lastTouchedAt ?? 0) - (b.lastTouchedAt ?? 0));
    const overflow = completed.length - this.maxCompletedCacheJobs + 1;
    for (const victim of completed.slice(0, overflow)) {
      void this.#remove(victim).catch(error => this.onError(error));
    }
  }
  #createJob({ key, plan, options, source, virtualPath, version, cacheDirectory, openRead, eventId, itemId, tunerHostId, disc, audioTimeline }: HlsJobInput) {
    if (this.#closed) throw failure('closed', 'HLS is closed.');
    this.#evictCompletedCacheOverflow();
    if ([...this.#jobs.values()].filter(value => !value.exited
      && !matchesJob(value, options.DeviceId, options.PlaySessionId, { userId: options.PlaybackUserId })).length >= this.maxConcurrentJobs) {
      throw failure('busy', 'The HLS concurrency limit has been reached.');
    }
    const job: HlsJob = { key, plan, options, source, virtualPath, version, cacheDirectory, openRead, eventId, itemId, tunerHostId, disc, audioTimeline,
      controller: new AbortController(), readers: 0, activeSegments: new Map(), pendingReaders: new Set(), tail: Promise.resolve(), lastTouchedAt: Date.now(),
      directory: this.#cache.create(cacheDirectory) };
    job.directory.catch(() => {});
    this.#liveJobs.add(job);
    this.#jobs.set(key, job);
    if (eventId) this.#events.set(eventId, job);
    this.jobs.register(job, {
      describe: () => this.#describe(job), stop: () => this.#remove(job),
      ping: isPaused => { if (isPaused != null) job.isPaused = isPaused; this.#touch(job); },
    });
    return job;
  }

  async #withEventReader<Result>(job: HlsJob, request: BinaryRequest, response: ServerResponse, operation: (signal: AbortSignal) => Result) {
    if (job.failedExpiry !== undefined && Date.now() >= job.failedExpiry) {
      if (!job.readers) await this.#remove(job);
      throw failure('not-found', 'The HLS event has expired.');
    }
    const reader = new AbortController();
    const cancel = () => { if (!response.writableFinished) reader.abort(); };
    request.once('aborted', cancel); response.once('close', cancel);
    if (request.aborted || response.destroyed) cancel();
    const signal = AbortSignal.any([reader.signal, job.controller.signal, this.#lifetime.signal]);
    const finished = Promise.withResolvers<void>();
    job.readers++; clearTimeout(job.idle); job.pendingReaders.add(finished.promise);
    try { return await operation(signal); }
    finally {
      request.removeListener('aborted', cancel); response.removeListener('close', cancel);
      job.readers--; job.pendingReaders.delete(finished.promise); finished.resolve();
      if (!job.readers && (!job.active || job.error && !job.served)) await this.#remove(job);
      else this.#touch(job);
    }
  }

  eventPlaylist(source: HlsSource, virtualPath: string | undefined, options: HlsOptions, request: BinaryRequest, response: ServerResponse,
    { openRead, itemId, tunerHostId }: { openRead?: OpenLiveRead; itemId?: string; tunerHostId?: string | null } = {}) {
    return this.#track(async () => {
      const { directory: cacheDirectory, available } = await this.#initialize();
      if (!available) throw failure('unavailable', 'The HLS process is unavailable.');
      const ownerItemId = itemId ?? source.Id ?? undefined;
      const retainedKey = openRead && options.LiveInput && source.IsInfiniteStream && source.LiveStreamId
        ? retainedEventKey(cacheDirectory, ownerItemId, source, request.headers['user-agent'], options) : undefined;
      const retained = retainedKey ? this.#jobs.get(retainedKey) : undefined;
      const configuration = this.getEncodingOptions();
      const plan: HlsExecutablePlan = retained?.plan ?? { ...this.plan(source, options, configuration), execution: {
        threads: getEncodingThreadCount(configuration, options.CpuCoreLimit), version: this.mediaEncoder.version,
        maxMuxingQueueSize: Math.max(128, configuration.MaxMuxingQueueSize ?? 128),
      } };
      let version: string | null | undefined;
      const disc = !openRead && plan.discInput ? await resolveDiscInput(this.vfs, source.VideoType, requireVirtualMediaPath(virtualPath), this.#lifetime.signal) : undefined;
      if (plan.liveHttpHls && openRead) throw failure('not-supported', 'A live HLS manifest requires its HTTP origin.');
      if (!openRead && !plan.liveHttpHls && !plan.burnSubtitle?.Path && !plan.externalAudio) {
        if (disc) version = disc.version;
        else {
          const inputPath = requireVirtualMediaPath(virtualPath);
          const info = await this.vfs.stat(inputPath, { signal: this.#lifetime.signal });
          version = conditionalReadVersion(this.vfs, inputPath, info);
        }
      }
      const key = retainedKey ?? createHash('sha256').update(json(['event', cacheDirectory, ownerItemId ? normalizeHlsId(ownerItemId) : null,
        source.LiveStreamId || openRead ? [source.LiveStreamId ?? source.Id, source.Path] : virtualPath,
        version, disc ? undefined : this.#versionOwner(virtualPath, version), request.headers['user-agent'], options.DeviceId, options.PlaySessionId, options.PlaybackUserId, cachePlan(plan)])).digest('hex');
      const current = this.#jobs.get(key);
      const job = current ?? this.#createJob({ key, plan, options, source, virtualPath, version, cacheDirectory, openRead, disc,
        eventId: randomUUID().replaceAll('-', ''), itemId: ownerItemId, tunerHostId });
      await this.#withEventReader(job, request, response, async signal => {
        const directory = await job.directory, playlist = path.join(directory, 'main.m3u8');
        if (!job.eventStart) {
          const startSignal = AbortSignal.any([job.controller.signal, this.#lifetime.signal]);
          const pending = this.#start(job, plan, options, 0, 0n, undefined, startSignal);
          job.eventStart = pending;
          void pending.catch(() => { if (job.eventStart === pending) job.eventStart = undefined; });
        }
        const eventStart = job.eventStart;
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) { reject(failure('cancelled', 'Storage operation was cancelled.')); return; }
          const onAbort = () => reject(failure('cancelled', 'Storage operation was cancelled.'));
          signal.addEventListener('abort', onAbort, { once: true });
          eventStart.then(
            value => { signal.removeEventListener('abort', onAbort); resolve(value); },
            error => { signal.removeEventListener('abort', onAbort); reject(error); },
          );
        });
        const minSegments = current ? 0 : options.MinSegments ?? (plan.segmentLength >= 10 ? 2 : 3);
        let text: string | undefined;
        while (true) {
          checkAbort(signal);
          if (job.error) throw job.error;
          try { text = await readFile(playlist, 'utf8'); }
          catch (error) {
            const code = failureProperty(error, 'code');
            if (code !== 'ENOENT' && code !== 'EBUSY' && code !== 'EPERM') throw error;
          }
          if (text && (job.exited || (text.match(/^#EXTINF:/gmu)?.length ?? 0) >= minSegments)) break;
          if (job.exited) throw failure('not-found', 'The event playlist was not produced.');
          await delay(50, undefined, { signal });
        }
        if (plan.container === 'mp4') text = text.replace(liveInitUri, `#EXT-X-MAP:URI="hls/${job.eventId}/${job.eventId}-1.mp4"`);
        response.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        response.end(text); job.served = true;
      });
    });
  }

  hasEventPlaylist(playlistId: string) {
    return this.#events.has(lower(playlistId));
  }

  eventArtifact(playlistId: string, filename: string, isPlaylist = false, access?: HlsEventAccess) {
    const job = this.#events.get(lower(playlistId));
    if (!job) return null;
    if (access?.itemId !== undefined && job.itemId !== undefined && normalizeHlsId(job.itemId) !== normalizeHlsId(access.itemId)) return null;
    if (isPlaylist && job.options.PlaybackUserId && access?.userId && !access.isApiKey
      && normalizeHlsId(job.options.PlaybackUserId) !== normalizeHlsId(access.userId)) return null;
    if (!isPlaylist && !new RegExp(`^${job.eventId}(?:[0-9]+${job.plan.container === 'mp4' ? '|-1' : ''})\\.${job.plan.container}$`, 'u').test(filename)) return null;
    return new BinaryResult((request, response) => this.#track(async () => {
      await this.#withEventReader(job, request, response, async signal => {
        checkAbort(signal);
        const file = path.join(await job.directory, isPlaylist ? 'main.m3u8' : filename);
        if (!await exists(file)) throw Object.assign(failure('not-found', 'Hls segment not found.'), { status: 404 });
        if (isPlaylist) {
          let text = (await readFile(file, 'utf8')).replaceAll(`hls/${job.eventId}/`, '');
          if (job.plan.container === 'mp4') text = text.replace(liveInitUri, `#EXT-X-MAP:URI="${job.eventId}-1.mp4"`);
          response.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
          response.end(text);
        } else await this.#send(file, job.plan.mime, request, response, signal);
      });
    }));
  }
  segment(source: HlsSource, virtualPath: string, options: HlsOptions, index: number | undefined, request: BinaryRequest, response: ServerResponse,
    { signal }: { signal?: AbortSignal } = {}) {
    const current = this.getEncodingOptions();
    const muxingQueueSize = current.MaxMuxingQueueSize;
    const execution = { threads: getEncodingThreadCount(current, options.CpuCoreLimit), version: this.mediaEncoder.version,
      maxMuxingQueueSize: muxingQueueSize != null && muxingQueueSize > 128 ? muxingQueueSize : 128 };
    return this.#track(() => this.#segment(source, virtualPath, options, current, execution, index, request, response,
      AbortSignal.any([this.#lifetime.signal, ...(signal ? [signal] : [])])));
  }

  async #audioInputCanSeek(virtualPath: string, capability: boolean | 'conditional' | undefined, signal: AbortSignal) {
    if (capability !== 'conditional') return capability === true;
    // An origin can advertise ranges and still return the whole object. Check
    // an actual nonzero offset before FFmpeg uses a byte seek for a time cut.
    let handle: StorageReadHandle | undefined;
    try {
      handle = await this.vfs.openRead(virtualPath, { range: { start: 1n }, signal });
      return handle.rangeHonored === true && handle.range?.start === 1n;
    } catch (error) {
      const code = failureProperty(error, 'code');
      if (code === 'not-supported' || code === 'range-not-satisfiable') return false;
      throw error;
    } finally { await handle?.close(); }
  }

  async #segment(source: HlsSource, virtualPath: string, options: HlsOptions, configuration: HlsEncoding, execution: HlsExecution,
    index: number | undefined, request: BinaryRequest, response: ServerResponse, signal: AbortSignal) {
    const plan: HlsExecutablePlan = { ...this.plan(source, options, configuration), execution };
    const runtimeTicks = BigInt(options.CurrentRuntimeTicks ?? 0);
    if (BigInt(options.StartTimeTicks ?? 0) > 0n) throw failure('invalid-request', 'StartTimeTicks is not allowed for HLS segments.');
    if (index === undefined || !Number.isSafeInteger(index) || index < -1 || index === -1 && plan.container !== 'mp4' || runtimeTicks < 0n) throw failure('invalid-request', 'The HLS segment is invalid.');
    const { directory: cacheDirectory, available } = await this.#initialize();
    if (!available) throw failure('unavailable', 'The HLS process is unavailable.');
    const disc = plan.discInput ? await resolveDiscInput(this.vfs, source.VideoType, virtualPath, signal) : undefined;
    const capabilities = disc ? undefined : this.vfs.capabilities(virtualPath);
    const privateAudio = options.PlaySessionId?.trim() && !plan.video && plan.container === 'mp4'
      && (plan.externalAudio || plan.audioOutput?.encoder !== 'copy') && (plan.externalAudio || capabilities?.reliableVersion !== true);
    const before = disc || privateAudio ? undefined : await this.vfs.stat(virtualPath, { signal }); checkAbort(signal);
    const inputVersion = disc ? disc.version : before ? conditionalReadVersion(this.vfs, virtualPath, before) : null;
    const version = plan.burnSubtitle?.Path || plan.externalAudio ? null : inputVersion;
    // The native cache identity uses the source, user agent, device and play session.
    // Pin the VFS version and byte-producing plan so a changed object, selected stream,
    // segment length, muxer or segment-number timeline cannot reuse earlier output.
    // Canonical playlist segments share an offset of zero across their distinct ticks.
    const canonicalStart = index >= 0 && plan.keyframeStarts?.[index] != null ? plan.keyframeStarts[index] : BigInt(Math.max(index, 0)) * plan.playlistSegmentTicks;
    const timelineOffset = runtimeTicks - canonicalStart;
    const weakAudioTimeline = version == null && !plan.video && plan.container === 'mp4' && timelineOffset === 0n && canonicalStart < plan.runtime;
    const independentCopy = weakAudioTimeline && !plan.externalAudio && plan.audioOutput?.encoder === 'copy';
    const sessionAudio = Boolean(weakAudioTimeline && !independentCopy && options.PlaySessionId?.trim());
    const throttleSession = Boolean(configuration.EnableThrottling && options.PlaySessionId?.trim() && canThrottleHls(source, plan));
    // A weak file version alone cannot authorize cache reuse. Only retain a
    // named viewer's canonical VOD timeline if the adapter actually pins it.
    // A changed file or remount must also invalidate a completed session.
    const mount = version == null && before?.version && plan.video && !options.LiveInput && !plan.live
      && !plan.burnSubtitle && !plan.externalAudio && capabilities?.randomRead && timelineOffset === 0n
      && canonicalStart < plan.runtime && options.PlaySessionId?.trim() && options.PlaybackUserId?.trim()
      ? this.vfs.resolve?.(virtualPath) : undefined;
    const videoInput = mount?.adapter.openReadSnapshot && before?.version ? { version: before.version, mount } : undefined;
    const snapshotUser = version == null && (sessionAudio || throttleSession || videoInput) ? options.PlaybackUserId : undefined;
    const selection = version ?? videoInput?.version ?? (throttleSession ? before?.version : null);
    const timelineKey = createHash('sha256').update(json([cacheDirectory, virtualPath, selection,
      disc ? undefined : this.#versionOwner(virtualPath, selection), request.headers['user-agent'], options.DeviceId,
      options.PlaySessionId, snapshotUser, cachePlan(plan), timelineOffset])).digest('hex');
    if (independentCopy) plan.normalizeAudioTimeline = true;
    if (independentCopy && index > 0 && await this.#audioInputCanSeek(virtualPath, capabilities?.randomRead, signal)) {
      const remaining = plan.runtime - canonicalStart;
      plan.audioClipDuration = remaining < plan.playlistSegmentTicks ? remaining : plan.playlistSegmentTicks;
    }
    let key = plan.audioClipDuration ? `${timelineKey}:${index}` : timelineKey;
    let job = this.#jobs.get(key);
    if (job && (job.removing || job.controller.signal.aborted)) job = undefined;
    if (job && job.exited && !job.readers) {
      const candidate = job;
      const existingDirectory = await candidate.directory.catch(() => null);
      if (!existingDirectory || !await exists(existingDirectory)) {
        if (this.#jobs.get(key) === candidate && candidate.exited && !candidate.readers && !candidate.removing) {
          await this.#remove(candidate).catch(error => this.onError(error));
        }
        job = this.#jobs.get(key);
        if (job && (job.removing || job.controller.signal.aborted)) job = undefined;
      } else if (this.#jobs.get(key) !== candidate || candidate.removing || candidate.controller.signal.aborted) {
        job = this.#jobs.get(key);
        if (job && (job.removing || job.controller.signal.aborted)) job = undefined;
      }
    }
    if (job && normalizeHlsId(job.options.PlaybackUserId) !== normalizeHlsId(options.PlaybackUserId)) {
      // Authorized viewers may read complete cached segments. A cache miss or
      // seek must never relaunch another viewer's encoder under this identity.
      const directory = await job.directory.catch(() => null);
      const ready = directory && (await exists(path.join(directory, `segment${index}.${plan.container}`)))?.size
        && (job.exited || index === -1 && job.initializationReady
          || await exists(path.join(directory, `segment${index === -1 ? job.startNumber : index + 1}.${plan.container}`)));
      if (!ready || this.#jobs.get(key) !== job || job.removing || job.controller.signal.aborted) {
        key += ':viewer:' + normalizeHlsId(options.PlaybackUserId);
        job = this.#jobs.get(key);
        if (job && (job.removing || job.controller.signal.aborted)) job = undefined;
      }
    }
    job ??= this.#createJob({ key, plan, options, source, virtualPath, version, cacheDirectory, disc,
      audioTimeline: independentCopy ? timelineKey : undefined });
    if (videoInput) job.videoInput = videoInput;
    if (sessionAudio) job.sessionAudio = true;
    if (sessionAudio || throttleSession) job.sessionBound = true;
    job.readers++;
    job.activeSegments.set(index, (job.activeSegments.get(index) ?? 0) + 1);
    if (job.sessionBound || !job.options.PlaySessionId?.trim()) clearTimeout(job.idle);
    const { promise: finished, resolve: finishReader } = Promise.withResolvers<void>(); job.pendingReaders.add(finished);
    const previous = job.tail, { promise: turn, resolve: unlock } = Promise.withResolvers<void>();
    job.tail = previous.then(() => turn);
    const combined = AbortSignal.any([job.controller.signal, ...(signal ? [signal] : [])]);
    // Keep one clock for inputs without byte seeks and for encoders that need
    // their priming samples at the start of the presentation.
    const audioFromOrigin = weakAudioTimeline && !plan.audioClipDuration;
    const copyStartNumber = audioFromOrigin ? 0 : Math.max(index, 0);
    const copyRuntimeTicks = audioFromOrigin ? 0n : runtimeTicks;
    const rawActualTicks = options.ActualSegmentLengthTicks != null ? BigInt(options.ActualSegmentLengthTicks) : null;
    const maxAllowedActualTicks = plan.playlistSegmentTicks > 0n ? plan.playlistSegmentTicks * 4n : 600_000_000n;
    const boundedActualTicks = rawActualTicks != null && rawActualTicks >= 0n && rawActualTicks <= maxAllowedActualTicks
      ? rawActualTicks : plan.playlistSegmentTicks;
    try {
      await waitForTurn(previous, combined);
      const requestedEnd = runtimeTicks + boundedActualTicks;
      job.throttle?.requested(requestedEnd);
      job.requestedEnd = requestedEnd;
      const directory = await job.directory, file = path.join(directory, `segment${index}.${plan.container}`);
      const initialization = index === -1;
      let started = false;
      if (!await exists(file) && (!initialization || !job.done || job.exited)) {
        const numbers = (await readdir(directory)).map(name => new RegExp(`^segment(\\d+)\\.${plan.container}$`).exec(name)?.[1]).filter(value => value != null).map(Number);
        const current = job.exited ? undefined : numbers.length ? Math.max(...numbers) : job.plan.container === plan.container ? job.startNumber : undefined;
        const requestedIndex = Math.max(index, 0);
        if ((!job.sessionAudio || !job.done) && (current == null || requestedIndex < current || requestedIndex - current > 24 / plan.segmentLength || job.exited)) {
          await this.#start(job, plan, options, copyStartNumber, copyRuntimeTicks, current, combined);
          started = true;
        }
      }
      // After a seek there may be no segment zero. Opening the first fragment
      // of the current run is enough to confirm the muxer has written its init.
      const next = () => path.join(directory, `segment${initialization ? job.startNumber : index + 1}.${plan.container}`);
      while (true) {
        checkAbort(combined);
        if (job.error && job.active) throw job.error;
        const generated = await exists(file);
        if ((generated?.size ?? 0) > 0 && (job.exited || initialization && job.initializationReady || await exists(next()))) {
          // A complete fragment proves init was written even after the
          // segment retention pass removes the first fragment of this run.
          if (plan.container === 'mp4') job.initializationReady = true;
          break;
        }
        if (job.exited) {
          if (((await exists(file))?.size ?? 0) > 0) break;
          if (job.active === false) throw failure('cancelled', 'HLS playback was superseded.');
          // A process can finish between selection and waiting. Reevaluate the
          // missing segment once using this request's selected copy origin.
          if (!started && !job.sessionAudio) { await this.#start(job, plan, options, copyStartNumber, copyRuntimeTicks, undefined, combined); started = true; continue; }
          throw new StorageError('not-found', 'The HLS segment was not produced.', { startNumber: job.startNumber, segment: index, files: await readdir(directory) });
        }
        await delay(25, undefined, { signal: combined });
      }
      // Selection and process changes are serialized, but response backpressure
      // must not block a reader that prefetches another segment before draining
      // this one. Keep the reader lease until its HTTP pipeline has settled.
      unlock();
      await this.#send(file, plan.mime, request, response, combined); job.served = true;
      const downloaded = runtimeTicks + (rawActualTicks != null ? boundedActualTicks : 0n);
      if (downloaded > (job.downloadPositionTicks ?? 0n)) job.downloadPositionTicks = downloaded;
    } finally {
      unlock(); job.readers--; job.pendingReaders.delete(finished); finishReader();
      const remaining = (job.activeSegments.get(index) ?? 1) - 1;
      if (remaining <= 0) job.activeSegments.delete(index); else job.activeSegments.set(index, remaining);
      // Do not retain a pinned encoder abandoned before the first response.
      if (!job.readers && (job.version == null && (!job.sessionBound || job.videoInput && !job.served
        || job.error && !(job.sessionAudio && job.served)) || !job.done)) {
        if (job.version == null && job.served && !job.controller.signal.aborted && !this.#closed) this.#retainActivity(job);
        await this.#remove(job);
      }
      else if (!job.readers) this.#touch(job);
    }
  }
  async #start(job: HlsJob, plan: HlsExecutablePlan, options: HlsOptions, startNumber: number, runtimeTicks: bigint,
    current: number | undefined, signal: AbortSignal) {
    const previous = this.#launchTail, { promise: turn, resolve: unlock } = Promise.withResolvers<void>();
    this.#launchTail = previous.then(() => turn);
    try {
      await waitForTurn(previous, signal);
      this.#dropActivity(job.options);
      for (const other of [...this.#jobs.values()]) if (other !== job
        && matchesJob(other, job.options.DeviceId, job.options.PlaySessionId, { userId: job.options.PlaybackUserId })) {
        if (job.audioTimeline && job.audioTimeline === other.audioTimeline && other.readers) continue;
        // A track switch replaces the encoder, but the same playback still
        // owns the tuner. Only its last event may release that reservation.
        if (job.eventId && other.releaseLiveStream && job.options.LiveStreamId
          && lower(job.options.LiveStreamId) === lower(other.options.LiveStreamId) && job.source.Path === other.source.Path
          && job.options.PlaySessionId === other.options.PlaySessionId && job.options.DeviceId === other.options.DeviceId) {
          other.releaseLiveStream = false;
          job.releaseLiveStream = true;
        }
        other.active = false; clearTimeout(other.idle); other.processController?.abort();
        if ((other.version == null || other.eventId) && !other.readers) await this.#remove(other);
        else if (!other.readers) this.#touch(other);
      }
      if ([...this.#jobs.values()].filter(value => value !== job && value.active && !value.exited).length >= this.maxConcurrentJobs) throw failure('busy', 'The HLS concurrency limit has been reached.');
      job.processController?.abort(); await job.done;
      if (current != null) await unlink(path.join(await job.directory, `segment${current}.${plan.container}`)).catch((error: unknown) => { if (failureProperty(error, 'code') !== 'ENOENT') throw error; });
      checkAbort(signal);
      if (runtimeTicks < (job.downloadPositionTicks ?? 0n)) job.downloadPositionTicks = runtimeTicks;
      job.error = undefined; job.exited = false; job.active = true; job.plan = plan; job.options = options; job.startNumber = startNumber;
      job.initializationReady = false;
      this.jobs.activate(job);
      this.#reportProgress(job, undefined, 'start');
      if (job.eventId && options.LiveStreamId) job.releaseLiveStream = true;
      job.done = this.#run(job, startNumber, runtimeTicks);
      // The job owner observes completion even when a resource failure occurs
      // between a reader's polling iterations. Removal still awaits this task.
      job.done.catch(() => {}).then(() => {
        if (!job.plan.live || failureProperty(job.error, 'code') !== 'timeout') return;
        job.active = false;
        if (!job.readers) return this.#remove(job);
      }).catch(() => {});
    } finally { unlock(); }
  }
  async #run(job: HlsJob, startNumber: number, runtimeTicks: bigint) {
    const controller = new AbortController(); job.processController = controller;
    const signal = AbortSignal.any([job.controller.signal, controller.signal]);
    const live = job.plan.live;
    const timer = setTimeout(() => controller.abort(failure('timeout', 'HLS processing timed out.')), this.timeoutMs).unref();
    const lifetime: ProbeLeaseOptions = { signal, expiresInMs: live ? null : this.timeoutMs };
    const throttle = !job.eventId && canThrottleHls(job.source, job.plan)
      ? new HlsThrottle(() => this.getEncodingOptions(), this.mediaEncoder.version) : null;
    job.throttle = throttle;
    if (throttle) {
      throttle.requested(job.requestedEnd ?? runtimeTicks);
      lifetime.beforeRead = signal => throttle.beforeRead(signal);
    }
    let lease: HlsInputLease | undefined;
    let subtitles: Awaited<ReturnType<typeof stageSubtitleBurn>>, externalAudio: ProbeLease | undefined;
    try {
      if (job.sessionAudio) lifetime.snapshotDirectory = await job.directory;
      const bufferMs = job.source.BufferMs;
      if (job.plan.live && bufferMs != null && bufferMs > 0) await delay(bufferMs, undefined, { signal });
      if (job.plan.liveHttpHls) {
        if (!job.source.Path) throw failure('invalid-response', 'The HLS source has no readable input.');
        const allowedPrivateOrigins = (await this.tunerHttpOrigins?.(job.tunerHostId)) ?? [];
        this.#liveBridge ??= new LiveStreamReadBridge();
        lease = await this.#liveBridge.leaseRemoteHttp(job.source.Path, {
          signal,
          allowedPrivateOrigins,
          headers: liveHttpHeaders(job.source.RequiredHttpHeaders),
        });
      } else if (job.openRead) {
        this.#liveBridge ??= new LiveStreamReadBridge();
        lease = await this.#liveBridge.lease(job.openRead, { signal });
      } else if (job.disc) lease = await leaseDiscInput(this.remux.bridge, job.disc, this.mediaEncoder, lifetime);
      else {
        const input = await this.remux.bridge.lease(requireVirtualMediaPath(job.virtualPath), {
          ...lifetime, version: job.videoInput?.version ?? job.version, snapshotMount: job.videoInput?.mount,
        });
        lease = input;
        if (job.videoInput) job.sessionBound = input.consistency === 'snapshot';
      }
      const inputUrl = lease?.url;
      if (!inputUrl) throw failure('invalid-response', 'The HLS source has no readable input.');
      subtitles = await stageSubtitleBurn(this.remux.subtitleBurn, job.source, job.plan.burnSubtitle, job.virtualPath, signal);
      if (job.plan.externalAudio) externalAudio = await this.remux.leaseSidecar(job.plan.externalAudio.path, lifetime);
      const args = hlsArguments(inputUrl, job.plan, await job.directory, startNumber, runtimeTicks,
        job.plan.execution, subtitles, job.eventId, externalAudio?.url);
      if (live) args.unshift('-progress', 'pipe:1');
      if (throttle?.interactive) args[args.indexOf('-nostdin')] = '-stdin';
      checkAbort(signal);
      const overrides = job.plan.videoOutput?.hardware?.environment;
      const environment = overrides ? { ...(this.mediaEncoder.environment ?? process.env), ...overrides } : this.mediaEncoder.environment;
      const child = startMediaProcess(this.mediaEncoder.encoderPath, args, { environment, cwd: subtitles?.cwd,
        input: throttle?.interactive ? 'pipe' : 'ignore', output: live ? 'pipe' : 'ignore' });
      throttle?.attach(child);
      if (live) {
        if (!child.stdout) throw new TypeError('Live HLS processing requires an output progress pipe.');
        watchLiveOutput(child.stdout, timer, signal);
      }
      if (job.plan.video && job.plan.runtime >= 3000000000n) {
        job.cleaner = setInterval(() => {
          if (job.cleaning || job.exited) return;
          job.cleaning = this.#cleanSegments(job, signal).catch(error => { if (!signal.aborted) this.onError(error); }).finally(() => { job.cleaning = undefined; });
        }, 20000); job.cleaner.unref();
      }
      const done = new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
      let killTimer: NodeJS.Timeout | undefined;
      const abort = () => {
        if (killTimer || child.exitCode !== null || child.signalCode !== null) return;
        throttle?.close();
        try { child.kill(); } catch { /* Already exited. */ }
        killTimer = setTimeout(() => {
          try { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); } catch { /* Already exited. */ }
        }, 1000).unref();
      };
      signal.addEventListener('abort', abort, { once: true });
      let diagnostics = ''; const decoder = new StringDecoder('utf8');
      const progressParser = createHlsProgressParser(job.plan.runtime, runtimeTicks, progress => {
        throttle?.encoded(progress.TranscodingPositionTicks);
        this.#reportProgress(job, progress, 'progress');
      });
      const consume = (text: string) => {
        diagnostics = (diagnostics + text).slice(-8192);
        throttle?.inspectKeys(diagnostics);
        progressParser.write(text);
      };
      child.stderr.on('data', (bytes: Buffer) => consume(decoder.write(bytes)));
      try {
        this.onProcess({ pid: child.pid, args: args.map((value, index) => {
          if (args[index - 1] === '-headers') return '[private headers]';
          return value === inputUrl || value === externalAudio?.url ? '[private source]' : value;
        }) });
        const code = await done; const finalText = decoder.end(); diagnostics = (diagnostics + finalText).slice(-8192); progressParser.end(finalText); checkAbort(signal);
        if (code !== 0) {
          if (job.plan.liveHttpHls) throw new StorageError('invalid-response', 'The live HLS streams could not be processed.', { exitCode: code });
          let diagnostic = lease?.redact?.(diagnostics) ?? diagnostics.replaceAll(inputUrl, '[private source]');
          if (externalAudio) diagnostic = diagnostic.replaceAll(externalAudio.url, '[private source]');
          throw new StorageError('invalid-response', 'The HLS streams could not be processed.', { exitCode: code, diagnostic });
        }
        if (job.disc) await job.disc.verify(signal);
        else if (job.version != null && (await this.vfs.stat(requireVirtualMediaPath(job.virtualPath), { signal })).version !== job.version) throw failure('version-changed', 'The HLS source changed.');
      } finally {
        signal.removeEventListener('abort', abort); abort(); await done.catch(() => {}); clearTimeout(killTimer);
      }
    } catch (error) { job.error = signal.aborted ? signal.reason ?? failure('cancelled', 'HLS was cancelled.') : error; }
    finally {
      throttle?.close(); job.throttle = null;
      clearTimeout(timer); clearTimeout(job.idle); clearInterval(job.cleaner);
      const errors: unknown[] = [];
      try { await job.cleaning; } catch (error) { errors.push(error); }
      try { await subtitles?.release(); } catch (error) { errors.push(error); }
      try { await externalAudio?.release(); } catch (error) { errors.push(error); }
      try { await lease?.release(); } catch (error) { errors.push(error); }
      job.exited = true;
      try { this.#reportProgress(job, undefined, 'exit'); } catch (error) { errors.push(error); }
      if (errors.length) job.error = operationFailure(job.error ? [job.error, ...errors] : errors);
      if (job.eventId || !job.readers) this.#touch(job);
      if (errors.length) throw job.error;
    }
  }
  async #cleanSegments(job: HlsJob, signal: AbortSignal) {
    const options = this.getEncodingOptions();
    if (!options.EnableSegmentDeletion) return;
    const keep = Math.max(options.SegmentKeepSeconds ?? 720, 20), downloaded = round(Number(job.downloadPositionTicks ?? 0n) / 10000000);
    const maximum = Math.floor((downloaded - keep) / job.plan.segmentLength);
    if (maximum <= 0) return;
    await delay(1500, undefined, { signal });
    const directory = await job.directory;
    const minActive = job.activeSegments?.size ? Math.min(...job.activeSegments.keys()) : Infinity;
    for (const name of await readdir(directory)) {
      const match = /^segment(\d+)\.(?:ts|mp4)$/.exec(name);
      const seg = match ? Number(match[1]) : -1;
      if (match && seg <= maximum && seg < minActive && !job.activeSegments?.has(seg)) {
        await unlink(path.join(directory, name)).catch((error: unknown) => { if (failureProperty(error, 'code') !== 'ENOENT') this.onError(error); });
      }
    }
  }
  async #send(file: string, mime: string, request: BinaryRequest, response: ServerResponse, signal: AbortSignal) {
    const info = await stat(file), modified = new Date(Math.floor(info.mtimeMs / 1000) * 1000);
    response.setHeader('Last-Modified', modified.toUTCString());
    const since = Date.parse(request.headers['if-modified-since'] ?? ''), unmodified = Date.parse(request.headers['if-unmodified-since'] ?? '');
    if (unmodified <= Date.now() && modified.getTime() > unmodified) { response.statusCode = 412; response.setHeader('Content-Length', '0'); response.end(); return; }
    if (since <= Date.now() && modified.getTime() <= since) { response.statusCode = 304; response.end(); return; }
    response.setHeader('Content-Type', mime); response.setHeader('Accept-Ranges', 'bytes');
    let range: ByteRange | undefined;
    const condition = request.headers['if-range'];
    try { if (!condition || Date.parse(String(condition)) === modified.getTime()) range = singleRange(request.headers.range); }
    catch (error) {
      if (/^bytes\s*=\s*-0\s*$/i.test(request.headers.range ?? '')) { response.statusCode = 416; response.setHeader('Content-Range', `bytes */${info.size}`); response.setHeader('Content-Length', '0'); response.end(); return; }
      const code = failureProperty(error, 'code');
      if (code !== 'not-supported' && code !== 'range-not-satisfiable') throw error;
    }
    if (info.size === 0) {
      if (range) { response.statusCode = 416; response.setHeader('Content-Range', 'bytes */0'); response.setHeader('Content-Length', '0'); response.end(); return; }
      response.setHeader('Content-Length', '0');
      response.end();
      return;
    }
    let start = 0n, end = BigInt(info.size) - 1n;
    if (range) { start = range.suffix != null ? (range.suffix > BigInt(info.size) ? 0n : BigInt(info.size) - range.suffix) : range.start; end = range.end == null || range.end > end ? end : range.end;
      if (start > end) { response.statusCode = 416; response.setHeader('Content-Range', `bytes */${info.size}`); response.setHeader('Content-Length', '0'); response.end(); return; }
      response.statusCode = 206; response.setHeader('Content-Range', `bytes ${start}-${end}/${info.size}`);
    }
    response.setHeader('Content-Length', String(end - start + 1n));
    if (request.method === 'HEAD') { response.end(); return; }
    try { await pipeline(createReadStream(file, { start: Number(start), end: Number(end) }), response, { signal }); }
    catch (error) { if (!response.writableFinished || failureProperty(error, 'code') !== 'ABORT_ERR') throw error; }
  }
  close() {
    if (this.#closing) return this.#closing;
    const completion = Promise.withResolvers<void>(); this.#closing = completion.promise;
    this.#closed = true; this.#lifetime.abort(failure('cancelled', 'Storage operation was cancelled.'));
    for (const key of this.#activity.keys()) this.#forgetActivity(key);
    void (async () => {
      const errors: unknown[] = [], removing = [...new Set([...this.#jobs.values(), ...this.#liveJobs])].map(job => this.#remove(job));
      await Promise.allSettled(removing);
      // Initializers can still be awaiting the path callback, and accepted
      // readers can be between initialization and taking their job lease.
      while (this.#pending.size) await Promise.allSettled([...this.#pending]);
      const cleanup = [...this.#cleanup]; await Promise.allSettled(cleanup.map(operation => operation.promise));
      errors.push(...cleanup.filter(operation => Object.hasOwn(operation, 'error')).map(operation => operation.error));
      errors.push(...[...this.#initializations].map(initialization => initialization.error));
      this.#cache.close();
      try { await this.#liveBridge?.close(); } catch (error) { errors.push(error); }
      if (this.ownsRemux) try { await this.remux.close(); } catch (error) { errors.push(error); }
      if (errors.length) throw operationFailure(errors);
    })().then(completion.resolve, completion.reject);
    return this.#closing;
  }
}
