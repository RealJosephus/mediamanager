import path from 'node:path';
import { StorageError } from '../storage/errors.js';
import { encoderVersionAtLeast } from '../playback/media-encoder.js';
import { audioArguments, audioStreamPlan } from './audio.js';
import { finalVideoSurface, videoArguments, videoStreamPlan } from './video.js';
import { hasStreamType, isHlsManifest, liveHttpHlsUrl, mediaInputIndex, mediaSeekTime, mediaStreams, nativeInputFormat, streamInputIndex } from './input.js';
import type { ExactInteger } from '../storage/range.js';
import type { AudioEncodingOptions, AudioStreamRequest } from './audio.js';
import type { VideoEncodingOptions, VideoPlan, VideoStreamRequest } from './video.js';
import type { VideoCapabilities, VideoStream } from './video-hardware.js';

export interface PlaybackStream extends Omit<VideoStream, 'Type' | 'Index'> {
  Type?: VideoStream['Type'] | null;
  Index?: number | null;
  IsAttachedPic?: boolean;
  IsTextSubtitleStream?: boolean;
  DisplayTitle?: string | null;
  ReferenceFrameRate?: number | null;
}

export interface RemuxPlaybackSource<Stream extends PlaybackStream = PlaybackStream> {
  Protocol?: string | null;
  Path?: string | null;
  Container?: string | null;
  VideoType?: string | number | null;
  LiveStreamId?: string | null;
  IsInfiniteStream?: boolean;
  RequiresOpening?: boolean;
  RequiresClosing?: boolean;
  MediaStreams?: readonly (Stream | null)[] | null;
  DefaultAudioStreamIndex?: number | null;
  AnalyzeDurationMs?: number | null;
  ReadAtNativeFramerate?: boolean;
  IgnoreDts?: boolean;
  IgnoreIndex?: boolean;
  GenPtsInput?: boolean;
  DiscardCorruptFrames?: boolean;
  RunTimeTicks?: ExactInteger | null;
}

export interface RemuxRequest extends AudioStreamRequest, VideoStreamRequest {
  Container?: string | null;
  LiveInput?: boolean;
  HlsManifest?: boolean;
  VideoStreamIndex?: number | null;
  AudioStreamIndex?: number | null;
  SubtitleStreamIndex?: number | null;
  SubtitleMethod?: string | number | null;
  SubtitleCodec?: string | null;
  AlwaysBurnInSubtitleWhenTranscoding?: boolean;
  StartTimeTicks?: ExactInteger | null;
  CopyTimestamps?: boolean;
  EnableMpegtsM2TsMode?: boolean;
}

export type StreamingEncodingOptions = AudioEncodingOptions & VideoEncodingOptions;

interface RemuxPlanningOptions<Source extends RemuxPlaybackSource> {
  capabilities?: VideoCapabilities;
  configuration?: StreamingEncodingOptions;
  version?: string | null;
  subtitleBurn?: { supports(source: Source, stream: PlaybackStream): boolean };
  canOpenSidecar?: boolean;
}

interface OutputContainer {
  muxer: string;
  mime: string;
  video?: readonly string[];
  audio: readonly string[];
  subtitle?: readonly string[];
}

interface SubtitleOverlayPlan {
  encoder: string;
  filter: string;
  format: string;
  upload: string;
  alpha?: string;
  scaledOverlay?: boolean;
}

type Subtitles = { bitmap?: { filename: string; format: string }; filter?: string };
type StreamMapping = { type: 'Video' | 'Audio' | 'Subtitle'; codec?: string | null; index: number | null | undefined; inputIndex?: number | null };
type StreamSeek = readonly string[];

const failure = (code: string, message: string) => new StorageError(code, message);
const ffmpegSeconds = (ticks: bigint) => `${ticks / 10000000n}.${String(ticks % 10000000n / 10n).padStart(6, '0')}`;

const containers: Readonly<Record<string, OutputContainer | undefined>> = {
  mp4: { muxer: 'mp4', mime: 'video/mp4', video: ['h264', 'hevc', 'av1', 'vp9', 'mpeg4'], audio: ['aac', 'ac3', 'eac3', 'mp3', 'alac'], subtitle: ['mov_text'] },
  mkv: { muxer: 'matroska', mime: 'video/x-matroska', video: ['h264', 'hevc', 'av1', 'vp8', 'vp9', 'mpeg1video', 'mpeg2video', 'mpeg4', 'mjpeg'], audio: ['aac', 'ac3', 'eac3', 'mp3', 'flac', 'alac', 'opus', 'vorbis', 'dts', 'truehd', 'pcm_s16le', 'pcm_s24le', 'pcm_s32le'], subtitle: ['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'pgssub', 'dvdsub'] },
  ts: { muxer: 'mpegts', mime: 'video/mp2t', video: ['h264', 'hevc', 'mpeg1video', 'mpeg2video', 'mpeg4'], audio: ['aac', 'ac3', 'eac3', 'mp2', 'mp3'], subtitle: ['dvbsub'] },
  webm: { muxer: 'webm', mime: 'video/webm', video: ['vp8', 'vp9', 'av1'], audio: ['opus', 'vorbis'], subtitle: ['webvtt'] },
  m4a: { muxer: 'mp4', mime: 'audio/mp4', audio: ['aac', 'alac', 'ac3', 'eac3', 'mp3'] },
  mp3: { muxer: 'mp3', mime: 'audio/mpeg', audio: ['mp3'] },
  aac: { muxer: 'adts', mime: 'audio/aac', audio: ['aac'] },
  flac: { muxer: 'flac', mime: 'audio/flac', audio: ['flac'] },
  ogg: { muxer: 'ogg', mime: 'audio/ogg', audio: ['vorbis', 'opus', 'flac'] },
  wav: { muxer: 'wav', mime: 'audio/wav', audio: ['pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_u8', 'pcm_f32le', 'pcm_f64le'] },
};
const openclOutput = 'hwmap=derive_device=d3d11va:mode=write:reverse=1';
const vaapiUpload = /^(?:hwupload_vaapi|hwupload=derive_device=vaapi)$/u;
const privateUrl = /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}$/u;
const privateMappedUrl = /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9]{1,16})?$/u;
const privateSubtitleUrl = /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}(?:\.[a-z]+|\/[^/?#\\]+)?$/u;
const subtitleCodecs: Readonly<Record<string, string | undefined>> = { hdmv_pgs_subtitle: 'pgssub', dvd_subtitle: 'dvdsub', vobsub: 'dvdsub',
  dvb_subtitle: 'dvbsub', vtt: 'webvtt' };
const subtitleCodec = (codec: string) => subtitleCodecs[codec] ?? codec;

function videoInitialSurface(video?: VideoPlan) {
  return video?.hardware?.inputArgs?.includes('-hwaccel_output_format') ? video.hardware.decoder?.surface ?? null : null;
}

function cpuSubtitleSplitIndex(video?: VideoPlan) {
  const filters = video?.filters ?? [];
  const initialSurface = videoInitialSurface(video);
  const encoder = video?.encoder ?? '';
  let tail = filters.length - 1;
  while (tail > 0 && /^fps=/u.test(filters[tail])) tail--;
  if (tail >= 0 && vaapiUpload.test(filters[tail])) {
    if (finalVideoSurface(initialSurface, filters.slice(0, tail), encoder) === null) return tail;
    return -1;
  }
  return finalVideoSurface(initialSurface, filters, encoder) === null ? filters.length : -1;
}

function hardwareSubtitles(video: VideoPlan, bitmap: boolean, capabilities?: VideoCapabilities) {
  const surface = video.outputSurface !== undefined
    ? video.outputSurface
    : finalVideoSurface(videoInitialSurface(video), video.filters, video.encoder);
  if (!surface) return;
  if (!video.hardware?.decoder.surface && cpuSubtitleSplitIndex(video) >= 0) return;
  const plans: Readonly<Record<string, SubtitleOverlayPlan | undefined>> = {
    cuda: { encoder: 'nvenc', filter: 'overlay_cuda', format: 'yuva420p', upload: 'hwupload=derive_device=cuda', alpha: 'OverlayCudaAlphaFormat' },
    d3d11: { encoder: 'amf', filter: 'overlay_opencl', format: 'yuva420p', upload: 'hwupload=derive_device=opencl', alpha: 'OverlayOpenclAlphaFormat' },
    videotoolbox_vld: { encoder: 'videotoolbox', filter: 'overlay_videotoolbox', format: 'bgra', upload: 'hwupload' },
    vaapi: { encoder: 'vaapi', filter: 'overlay_vaapi', format: 'bgra', upload: 'hwupload=derive_device=vaapi', scaledOverlay: true },
  };
  const plan = plans[surface];
  if (!plan || !video.encoder.endsWith('_' + plan.encoder) || !capabilities?.filters?.includes(plan.filter)) return;
  if (surface === 'vaapi' && video.vaapiDriver !== 'iHD') return;
  if (!bitmap && (!capabilities.filters.includes('alphasrc') || !(Number(video.hardwareSize?.width) > 0 && Number(video.hardwareSize?.height) > 0))) return;
  const finish = surface === 'd3d11' ? video.filters?.indexOf(openclOutput) ?? -1 : -1;
  if (surface === 'd3d11' && finish < 0) return;
  return { ...plan, finish, premultiplied: capabilities.filterOptions?.[plan.alpha ?? ''] === true };
}

function insertTextSubtitle(filters: string[], text: string) {
  let tail = filters.length - 1;
  while (tail > 0 && /^fps=/u.test(filters[tail])) tail--;
  if (tail >= 0 && vaapiUpload.test(filters[tail])) filters.splice(tail, 0, text);
  else filters.push(text);
}

function bitmapInputArguments(subtitles: Subtitles | null | undefined, overlay: ReturnType<typeof subtitleOverlay>, seek: StreamSeek, probe: readonly string[] = []) {
  if (!subtitles?.bitmap) return [];
  if (!overlay) throw new TypeError('A staged bitmap subtitle requires an overlay.');
  const { filename, format } = subtitles.bitmap;
  return ['-protocol_whitelist', 'file', ...probe, ...seek, ...overlay.canvas, '-f', format, '-i', filename];
}

function externalAudioArguments(plan: StreamingPlan, url: string | null | undefined, seek: StreamSeek) {
  if (!plan.externalAudio) return [];
  if (!url || !privateUrl.test(url)) throw new TypeError('External audio requires a private VFS input.');
  return ['-protocol_whitelist', 'http,tcp', ...seek, '-i', url];
}

function streamMap(stream: StreamMapping, plan: StreamingPlan, subtitles?: Subtitles | null) {
  const inputIndex = stream.inputIndex ?? stream.index;
  if (stream.type === 'Audio' && plan.externalAudio) return `${subtitles?.bitmap || plan.externalSubtitle ? 2 : 1}:${plan.externalAudio.index}`;
  if (stream.type === 'Subtitle' && plan.externalSubtitle) return `1:${inputIndex}`;
  return `0:${inputIndex}`;
}

function probeInput(plan: StreamingPlan) {
  const duration = Number(plan.analyzeDurationMs);
  return ['-analyzeduration', duration > 0 ? String(duration * 1000) : '200M', '-probesize', '1G'];
}

function inputFlags(plan: StreamingPlan) {
  const flags = [plan.ignoreDts && '+igndts', plan.ignoreIndex && '+ignidx',
    (plan.genPts || plan.videoOutput?.encoder === 'copy') && '+genpts', plan.discardCorrupt && '+discardcorrupt'].filter(Boolean);
  return flags.length ? ['-fflags', flags.join('')] : [];
}

function inputPacing(plan: StreamingPlan, version?: string | null) {
  if (!plan.readAtNativeFramerate) return [];
  return encoderVersionAtLeast(version, 7, 1) ? ['-re', '-readrate_catchup', '100'] : ['-re'];
}

function subtitleOverlay(plan: StreamingPlan, subtitles: Subtitles | null | undefined, ticks: bigint, shift: string | null) {
  const hardware = plan.subtitleHardware;
  const bitmap = plan.bitmapIndex != null;
  if (!bitmap && !hardware) return null;
  if (!plan.burnSubtitle || !plan.videoOutput || !plan.inputVideo) throw new TypeError('A subtitle overlay requires a video and subtitle input.');
  const { Width, Height, Codec } = plan.burnSubtitle;
  const width = Number(Width), height = Number(Height);
  const mainFilters = plan.videoOutput.filters ?? [];
  const cpuSplit = !hardware ? cpuSubtitleSplitIndex(plan.videoOutput) : -1;
  const finish = hardware && hardware.finish >= 0 ? hardware.finish : !hardware && cpuSplit >= 0 && cpuSplit < mainFilters.length ? cpuSplit : -1;
  const filters = finish >= 0 ? mainFilters.slice(0, finish) : mainFilters;
  const size = (hardware ? plan.videoOutput.hardwareSize : plan.videoOutput) ?? {};
  const videoWidth = Number(size.width), videoHeight = Number(size.height);
  const targetHeight = hardware?.scaledOverlay ? Math.min(videoHeight, 1080) : videoHeight;
  const targetWidth = targetHeight < videoHeight ? Math.floor(videoWidth * targetHeight / videoHeight / 2) * 2 : videoWidth;
  const knownSize = width > 0 && height > 0;
  const canvas = bitmap && knownSize && !/^dvb_?sub(?:title)?$/iu.test(Codec ?? '') ? ['-canvas_size', `${width}x${height}`] : [];
  let scale = '';
  if (bitmap && targetWidth > 0 && targetHeight > 0) {
    const closeAspect = knownSize && Math.abs(targetWidth / targetHeight - width / height) < 0.01;
    scale = closeAspect ? `scale,scale=${targetWidth}:${targetHeight}:fast_bilinear`
      : String.raw`scale,scale=-1:${targetHeight}:fast_bilinear,crop,pad=max(${targetWidth}\,iw):max(${targetHeight}\,ih):(ow-iw)/2:(oh-ih)/2:black@0,crop=${targetWidth}:${targetHeight}`;
  }
  const video = `[0:${plan.inputVideoIndex ?? plan.inputVideo.Index}]`;
  const external = bitmap && plan.burnSubtitle.IsExternal;
  if (external && !subtitles?.bitmap) throw new TypeError('An external bitmap overlay requires a staged subtitle.');
  let subtitle = bitmap ? `[${external ? 1 : 0}:${plan.bitmapIndex}]` : '';
  const subFilters = [scale].filter(Boolean);
  let overlay = 'overlay';
  let outputOptions = hardware?.scaledOverlay && videoWidth > 0 && videoHeight > 0 ? `:w=${videoWidth}:h=${videoHeight}` : '';
  if (hardware) {
    overlay = hardware.filter;
    if (!bitmap) {
      if (!subtitles) throw new TypeError('A hardware overlay requires the staged text subtitle.');
      const rawFrameRate = plan.inputVideo.RealFrameRate;
      const frameRate = /^(?:ass|ssa)$/iu.test(Codec ?? '')
        ? Math.min(rawFrameRate != null && rawFrameRate > 0 ? rawFrameRate : 25, 60) : 10;
      const start = ticks > 0n ? ffmpegSeconds(ticks) : '0';
      subFilters.push(`alphasrc=s=${targetWidth}x${targetHeight}:r=${frameRate}:start=${start}`, 'format=' + hardware.format,
        subtitles.filter + ':alpha=1:sub2video=1');
      if (shift !== null) subFilters.push(`setpts=PTS-${shift}/TB`);
      if (hardware.premultiplied) outputOptions += ':alpha_format=premultiplied';
    } else subFilters.push('format=' + hardware.format);
    subFilters.push(hardware.upload);
  }
  const base = filters.length ? `${video}${filters.join(',')}[main];` : '';
  const prepared = subFilters.length ? `${subtitle}${subFilters.join(',')}[sub];` : '';
  if (prepared) subtitle = '[sub]';
  const output = finish >= 0 ? ',' + mainFilters.slice(finish).join(',') : '';
  return { canvas, graph: prepared + base + `${base ? '[main]' : video}${subtitle}${overlay}=eof_action=pass:repeatlast=0${outputOptions}${output}[video]` };
}

export function remuxPlan<Stream extends PlaybackStream, Source extends RemuxPlaybackSource<Stream>>(
  source: Source & RemuxPlaybackSource<Stream>, options: RemuxRequest = {},
  { capabilities, configuration, version, subtitleBurn, canOpenSidecar }: RemuxPlanningOptions<Source> = {}) {
  options = { ...options };
  const live = options.LiveInput === true && source.IsInfiniteStream === true;
  const liveHttpHls = Boolean(live && options.HlsManifest === true && liveHttpHlsUrl(source));
  const discInput = source.VideoType === 'Dvd' || source.VideoType === 'BluRay';
  if (!options.LiveInput && (source.IsInfiniteStream || source.RequiresOpening || source.RequiresClosing)
    || source.VideoType && !discInput && source.VideoType !== 'VideoFile' && source.VideoType !== 'Iso'
    || discInput && source.Protocol !== 'File'
    || isHlsManifest(source.Container) && !liveHttpHls
    || /^dash$/iu.test(source.Container ?? '')) throw failure('not-supported', 'Streaming requires an opened media input.');
  const container = options.Container?.toLowerCase();
  const output = containers[container ?? ''];
  if (!container || !output) throw failure('not-supported', 'The requested container has no audited packet-copy muxer.');
  const select = <Kind extends 'Video' | 'Audio' | 'Subtitle'>(type: Kind, index?: number | null) => {
    const streams = mediaStreams<Stream | null>(source, 'find');
    if (index != null) return streams.find((stream): stream is Stream & { Type: Kind } =>
      hasStreamType(stream, type) && stream.Index === index);
    return streams.find((stream): stream is Stream & { Type: Kind } =>
      hasStreamType(stream, type) && !stream.IsAttachedPic && (type !== 'Audio' || stream.Index === source.DefaultAudioStreamIndex))
      ?? streams.find((stream): stream is Stream & { Type: Kind } =>
        hasStreamType(stream, type) && !stream.IsAttachedPic);
  };
  const video = options.MediaType === 'Audio' ? undefined : select('Video', options.VideoStreamIndex);
  const audio = options.AudioStreamIndex === -1 && !live ? undefined
    : select('Audio', live && options.AudioStreamIndex === -1 ? undefined : options.AudioStreamIndex);
  const selectsSubtitle = Number(options.SubtitleStreamIndex) >= 0;
  const selectedSubtitle = selectsSubtitle ? select('Subtitle', options.SubtitleStreamIndex) : undefined;
  if (options.SubtitleMethod === 'Embed' && selectedSubtitle?.Codec?.toLowerCase() === 'dvbsub') options.SubtitleMethod = 'Encode';
  const burnsByDelivery = options.SubtitleMethod == null || options.SubtitleMethod === 'Encode';
  options.BurnSubtitle = Boolean(selectedSubtitle && burnsByDelivery);
  const separateHlsSubtitle = options.HlsManifest === true && options.SubtitleMethod === 'Hls';
  if (!video && !audio || options.MediaType !== 'Audio' && !video || Number(options.AudioStreamIndex) >= 0 && !audio
    || Number(options.VideoStreamIndex) >= 0 && !video || selectsSubtitle && !selectedSubtitle && (burnsByDelivery || separateHlsSubtitle)) {
    throw failure('not-supported', 'The selected streams require an unavailable processing branch.');
  }
  let videoOutput;
  if (video) {
    if (!video.IsExternal && !video.Path && output.video) {
      videoOutput = videoStreamPlan(video, source, options, output.video, { configuration, capabilities, version });
    }
    if (!videoOutput) throw failure('not-supported', 'The selected video stream cannot be delivered in this container.');
  }
  const videoInputIndex = video ? mediaInputIndex(source, video) : undefined;
  const burnSubtitle = selectedSubtitle && videoOutput?.encoder !== 'copy'
    && (burnsByDelivery || options.AlwaysBurnInSubtitleWhenTranscoding) ? selectedSubtitle : undefined;
  const bitmapIndex = burnSubtitle && !burnSubtitle.IsTextSubtitleStream ? mediaInputIndex(source, burnSubtitle) : undefined;
  const hasFilter = (name: string) => capabilities?.filters?.includes(name);
  const subtitleHardware = burnSubtitle && videoOutput ? hardwareSubtitles(videoOutput, bitmapIndex != null, capabilities) : undefined;
  if (burnSubtitle && !subtitleHardware && videoOutput?.encoder.endsWith('_vaapi')) {
    const surface = videoOutput.outputSurface !== undefined
      ? videoOutput.outputSurface
      : finalVideoSurface(videoInitialSurface(videoOutput), videoOutput.filters, videoOutput.encoder);
    if (surface === 'vaapi' && cpuSubtitleSplitIndex(videoOutput) < 0) {
      (videoOutput.filters ??= []).push('hwdownload', 'format=nv12', 'hwupload_vaapi');
      videoOutput.outputSurface = 'vaapi';
    }
  }
  if (burnSubtitle && (!videoOutput || (bitmapIndex == null ? !hasFilter('subtitles') : !subtitleHardware && !hasFilter('overlay'))
    || (bitmapIndex != null || subtitleHardware) && (!video || Number(videoInputIndex) < 0) || !subtitleBurn?.supports(source, burnSubtitle)
    || !subtitleHardware && cpuSubtitleSplitIndex(videoOutput) < 0)) {
    throw failure('not-supported', 'The selected subtitle requires an unavailable video filter.');
  }
  const subtitle = !burnSubtitle && options.SubtitleMethod === 'Embed' ? selectedSubtitle : undefined;
  if (selectsSubtitle && options.SubtitleMethod === 'Embed' && !selectedSubtitle) throw failure('not-found', 'The selected subtitle stream does not exist.');
  let subtitleEncoder, externalSubtitle;
  if (subtitle) {
    const input = subtitle.Codec?.toLowerCase();
    const requested = options.SubtitleCodec?.split(',')[0]?.trim().toLowerCase();
    subtitleEncoder = !requested || requested === input || requested === 'copy' ? 'copy' : subtitleCodec(requested);
    const outputCodec = subtitleEncoder === 'copy' ? subtitleCodec(input ?? '') : subtitleEncoder;
    if (!output.subtitle?.includes(outputCodec) || subtitleEncoder !== 'copy' && !capabilities?.encoders?.includes(subtitleEncoder)
      || (subtitle.IsExternal ? !subtitle.Path || !canOpenSidecar : Boolean(subtitle.Path))) {
      throw failure('not-supported', 'The selected subtitle cannot be embedded into this container.');
    }
    if (subtitle.IsExternal) externalSubtitle = subtitle;
  }
  let audioOutput, externalAudio: { path: string; index: number } | undefined;
  if (audio) {
    const allowed = [...output.audio];
    if (container === 'mp4' && options.HlsManifest) allowed.push('flac', 'opus', 'dts', 'truehd');
    if (container === 'mp4' && options.MediaType === 'Audio' && !mediaStreams(source, 'some').some(stream => hasStreamType(stream, 'Video'))) allowed.push('flac');
    if (audio.IsExternal && audio.Path && canOpenSidecar) externalAudio = { path: audio.Path, index: streamInputIndex(source, audio) };
    if (externalAudio || !audio.IsExternal && !audio.Path) {
      audioOutput = audioStreamPlan(audio, options, allowed, capabilities, { videoCopy: videoOutput && videoOutput.encoder === 'copy',
        hls: options.HlsManifest === true, configuration });
    }
    if (!audioOutput) throw failure('not-supported', 'The selected audio stream cannot be delivered in this container.');
  }
  let start = BigInt(options.StartTimeTicks ?? 0);
  if (start < 0n || start > 9223372036854775807n) throw failure('invalid-request', 'The start time must be a nonnegative Int64.');
  // EncodingHelper leaves five seconds before EOF so the muxer receives packets.
  const runtime = source.RunTimeTicks;
  if (start > 0n && runtime != null && Number(runtime) > 0) {
    const duration = BigInt(runtime);
    const maximum = duration > 50000000n ? duration - 50000000n : 0n;
    if (start > maximum) start = maximum;
  }
  const inputFormat = video && configuration?.HardwareAccelerationType && configuration.HardwareAccelerationType !== 'none'
    && source.VideoType === 'VideoFile' ? nativeInputFormat(source.Container) : undefined;
  const adts = options.HlsManifest && container === 'mp4' && !externalAudio && audioOutput?.encoder === 'copy'
    && audioOutput.codec === 'aac' && (isHlsManifest(source.Container)
      || source.Container?.split(',').some(name => /^(?:ts|mpegts|aac|adts|m3u8)$/iu.test(name.trim())));
  const preserveAudioPreroll = options.HlsManifest && videoOutput?.encoder === 'copy'
    && audioOutput && audioOutput.encoder !== 'copy' && source.Container?.toLowerCase() !== 'wtv';
  const trimCopiedAudio = options.HlsManifest && videoOutput && videoOutput.encoder !== 'copy'
    && audioOutput?.encoder === 'copy' && source.Container?.toLowerCase() !== 'wtv';
  return { container, ...output, inputVideo: video, inputVideoIndex: videoInputIndex, inputFormat, discInput, videoOutput, audioOutput, externalAudio, burnSubtitle,
    ...(adts && { convertAdts: true }),
    ...(preserveAudioPreroll && { preserveAudioPreroll: true }),
    ...(trimCopiedAudio && { trimCopiedAudio: true }),
    bitmapIndex, subtitleHardware, subtitleEncoder, externalSubtitle, live, liveHttpHls, analyzeDurationMs: source.AnalyzeDurationMs,
    readAtNativeFramerate: source.ReadAtNativeFramerate, ignoreDts: source.IgnoreDts, ignoreIndex: source.IgnoreIndex,
    genPts: source.GenPtsInput, discardCorrupt: source.DiscardCorruptFrames,
    streams: [video, audio, subtitle].filter(stream => stream !== undefined)
      .map(stream => ({ type: stream.Type, codec: stream.Codec, index: stream.Index, inputIndex: mediaInputIndex(source, stream) })),
    start, seek: BigInt(options.StartTimeTicks ?? 0) > 0n, copyTimestamps: options.CopyTimestamps === true, m2ts: options.EnableMpegtsM2TsMode === true, mediaType: options.MediaType ?? 'Video' };
}

export type RemuxPlan = ReturnType<typeof remuxPlan>;
type StreamingPlan = Omit<RemuxPlan, 'video' | 'audio' | 'subtitle'>;
export type HlsPlan = Omit<StreamingPlan, 'videoOutput'> & (
  { video: true | PlaybackStream; videoOutput: VideoPlan } | { video: false | undefined; videoOutput: VideoPlan | undefined }
) & { runtime: bigint; segmentLength: number; audioClipDuration?: bigint; normalizeAudioTimeline?: boolean };

function copiedVideoBitstream(plan: StreamingPlan) {
  const output = plan.videoOutput;
  if (output?.encoder !== 'copy') return [];
  const annexB = !plan.live && plan.inputVideo?.NalLengthSize !== '0' && ['h264', 'hevc'].includes(output.codec)
    ? `${output.codec}_mp4toannexb` : undefined;
  const filters = [annexB, output.hdr?.filter].filter(Boolean);
  return filters.length ? ['-bsf:v', filters.join(',')] : [];
}

export function remuxArguments(url: string, plan: RemuxPlan, threads: number, version?: string | null, subtitles?: Subtitles | null,
  audioUrl?: string | null, subtitleUrl?: string | null) {
  if (!privateUrl.test(url)) throw new TypeError('Remuxing requires a private VFS input.');
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'http,tcp'];
  const seekTicks = plan.seek ? plan.start - plan.start % 10000n : 0n;
  const seek = plan.seek ? ['-ss', mediaSeekTime(seekTicks)] : [];
  if (plan.live) args.push(...probeInput(plan));
  args.push(...seek);
  if (plan.live) args.push(...inputPacing(plan, version), ...inputFlags(plan));
  else if (plan.videoOutput?.encoder === 'copy') args.push('-fflags', '+genpts');
  if (plan.discInput) args.push('-f', 'concat', '-safe', '0');
  else if (plan.inputFormat) args.push('-f', plan.inputFormat);
  const subtitleOffset = subtitles?.filter && !plan.copyTimestamps && seekTicks > 0n ? ffmpegSeconds(seekTicks) : null;
  const overlay = subtitleOverlay(plan, subtitles, seekTicks, subtitleOffset);
  args.push(...(plan.videoOutput?.hardware?.inputArgs ?? []), ...(overlay?.canvas ?? []), '-i', url,
    ...bitmapInputArguments(subtitles, overlay, seek));
  if (plan.externalSubtitle) {
    if (!subtitleUrl || !privateSubtitleUrl.test(subtitleUrl)) throw new TypeError('Embedding a subtitle requires a private VFS input.');
    args.push('-protocol_whitelist', 'http,tcp', ...seek, '-i', subtitleUrl);
  }
  args.push(...externalAudioArguments(plan, audioUrl, seek));
  if (plan.videoOutput?.hardware?.decoder.args.length) args.push('-noautoscale');
  args.push('-threads', String(threads));
  if (overlay) args.push('-filter_complex', overlay.graph);
  // The tuner can supply codec information before it knows any stream index.
  const autoMap = plan.live && plan.streams.some(stream => stream.type !== 'Subtitle' && Number(stream.inputIndex ?? stream.index) < 0);
  if (!autoMap) for (const stream of plan.streams) args.push('-map', overlay && stream.type === 'Video' ? '[video]' : streamMap(stream, plan, subtitles));
  args.push('-map_metadata', '-1', '-map_chapters', '-1', '-c', 'copy');
  if (plan.videoOutput && plan.videoOutput.encoder !== 'copy') {
    const filters = overlay ? [] : [...(plan.videoOutput.filters ?? [])];
    if (!overlay && subtitles?.filter) {
      // Input seek rebases decoded packets. Render text on the source timeline, then restore output PTS.
      const filter = subtitleOffset === null ? subtitles.filter
        : `setpts=PTS+${subtitleOffset}/TB,${subtitles.filter},setpts=PTS-${subtitleOffset}/TB`;
      insertTextSubtitle(filters, filter);
    }
    args.push(...videoArguments({ ...plan.videoOutput, filters }, { version }));
  }
  if (plan.audioOutput && plan.audioOutput.encoder !== 'copy') args.push(...audioArguments(plan.audioOutput));
  if (plan.subtitleEncoder) args.push('-codec:s:0', plan.subtitleEncoder, '-disposition:s:0', 'default');
  const audioCodec = plan.audioOutput?.codec;
  if (['opus', 'dts', 'truehd'].includes(audioCodec ?? '') || audioCodec === 'flac' && !encoderVersionAtLeast(version, 6)) args.push('-strict', '-2');
  if (!plan.streams.some(stream => stream.type === 'Video')) args.push('-vn');
  if (!plan.streams.some(stream => stream.type === 'Audio')) args.push('-an');
  if (autoMap || !plan.streams.some(stream => stream.type === 'Subtitle')) args.push('-sn');
  args.push('-dn');
  if (plan.container === 'ts') {
    args.push(...copiedVideoBitstream(plan));
    if (plan.m2ts) args.push('-mpegts_m2ts_mode', '1');
  }
  if (plan.copyTimestamps) args.push('-copyts', '-avoid_negative_ts', 'disabled', '-start_at_zero');
  if (plan.muxer === 'mp4') args.push('-movflags', plan.mediaType === 'Audio' ? 'empty_moov+delay_moov' : 'frag_keyframe+empty_moov+delay_moov');
  args.push('-f', plan.muxer, 'pipe:1');
  return args;
}

function copiedAudioCut(ticks: bigint) {
  const seconds = Number(ticks) / 10000000;
  // Invariant F3 rounds exact halfway cases to even. The only binary
  // fractions exactly halfway between milliseconds are odd sixteenths.
  const milliseconds = seconds * 1000;
  return (Number.isInteger(seconds * 16) && milliseconds % 2 === 0.5
    ? Math.floor(milliseconds) / 1000 : seconds).toFixed(3);
}

export function hlsArguments(url: string, plan: HlsPlan, directory: string, startNumber = 0, runtimeTicks = 0n,
  { threads, version, maxMuxingQueueSize }: {
    threads: number; version?: string | null; maxMuxingQueueSize: number; requestHeaders?: object | null;
  }, subtitles?: Subtitles | null, eventId?: string | null, audioUrl?: string | null) {
  if (plan.liveHttpHls ? !eventId || !(privateMappedUrl.test(url) || privateUrl.test(url)) : !privateUrl.test(url)) {
    throw new TypeError('HLS requires a private VFS input or a bridged live HTTP tuner manifest.');
  }
  if (eventId != null && !/^[a-f0-9]{32}$/u.test(eventId)) throw new TypeError('Invalid HLS event playlist identity.');
  const prefix = eventId ?? 'segment';
  const probe = probeInput(plan);
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-stats', '-stats_period', '0.5', '-protocol_whitelist',
    'http,tcp', ...probe];
  const seek = [];
  if (plan.audioClipDuration) {
    // Seek before the cut so demuxers that land on an earlier packet still
    // supply every packet in the requested output window.
    const preroll = 10000000n;
    if (runtimeTicks > preroll) seek.push('-ss', ffmpegSeconds(runtimeTicks - preroll));
    args.push(...seek);
  } else if (runtimeTicks > 0n) {
    const maximum = plan.runtime > 50000000n ? plan.runtime - 50000000n : 0n;
    const seekTicks = runtimeTicks + (plan.videoOutput?.encoder === 'copy' ? 5000000n : 0n);
    seek.push('-ss', mediaSeekTime(seekTicks > maximum ? maximum : seekTicks));
    // Copied video starts at the preceding keyframe. Keep the corresponding
    // audio instead of discarding it up to the half-second seek offset.
    if (plan.preserveAudioPreroll) seek.push('-noaccurate_seek');
    args.push(...seek);
  }
  args.push(...inputPacing(plan, version), ...inputFlags(plan));
  if (plan.discInput) args.push('-f', 'concat', '-safe', '0');
  else if (plan.inputFormat) args.push('-f', plan.inputFormat);
  const overlay = subtitleOverlay(plan, subtitles, runtimeTicks > 0n ? runtimeTicks : plan.start, null);
  args.push(...(plan.videoOutput?.hardware?.inputArgs ?? []), ...(overlay?.canvas ?? []),
    '-i', url,
    ...bitmapInputArguments(subtitles, overlay, seek, probe), ...externalAudioArguments(plan, audioUrl, seek));
  if (plan.audioClipDuration) {
    const time = ffmpegSeconds(runtimeTicks);
    args.push('-ss', time, '-t', ffmpegSeconds(plan.audioClipDuration), '-output_ts_offset', time);
  }
  if (plan.videoOutput?.hardware?.decoder.args.length) args.push('-noautoscale');
  args.push('-map_metadata', '-1', '-map_chapters', '-1', '-threads', String(threads));
  if (overlay) args.push('-filter_complex', overlay.graph);
  if (plan.streams.some(stream => Number(stream.inputIndex ?? stream.index) < 0)) args.push('-sn');
  else {
    for (const stream of plan.streams) args.push('-map', overlay && stream.type === 'Video' ? '[video]' : streamMap(stream, plan, subtitles));
    args.push('-map', '-0:s');
  }
  if (plan.video) {
    const output = { ...plan.videoOutput, filters: overlay ? [] : [...(plan.videoOutput.filters ?? [])] };
    if (!overlay && subtitles?.filter) insertTextSubtitle(output.filters, subtitles.filter);
    args.push(...videoArguments(output, { hls: true, event: eventId != null, segmentLength: plan.segmentLength, version }));
    if (output.hdr?.doviTag) args.push('-tag:v:0', output.hdr.doviTag, '-strict', '-2');
    else if (output.codec === 'hevc') args.push('-tag:v:0', 'hvc1');
    if (plan.videoOutput.encoder === 'copy') {
      args.push(...copiedVideoBitstream(plan), '-start_at_zero');
    }
    if (subtitles?.filter) args.push('-start_at_zero');
    if (eventId && plan.container === 'ts') args.push('-flags', '-global_header');
  } else args.push('-vn');
  if (plan.normalizeAudioTimeline) args.push('-start_at_zero');
  args.push(...audioArguments(plan.audioOutput));
  // Accurate input seeking discards decoded video before the requested
  // segment, but copied packets still start at the previous keyframe.
  // Match the requested timeline even when -ss is clamped near EOF.
  const audioFilters = [];
  if (plan.trimCopiedAudio && runtimeTicks > 0n && encoderVersionAtLeast(version, 5))
    audioFilters.push(`noise=drop='lt(pts*tb\\,${copiedAudioCut(runtimeTicks)})'`);
  // With the HLS muxer, explicitly supply the AAC configuration before
  // the fragmented MP4 child muxer writes its initialization segment.
  if (plan.convertAdts) audioFilters.push('aac_adtstoasc');
  if (audioFilters.length) args.push('-bsf:a', audioFilters.join(','));
  if (['opus', 'dts', 'truehd'].includes(plan.audioOutput?.codec ?? '') || plan.audioOutput?.codec === 'flac' && !encoderVersionAtLeast(version, 6)) args.push('-strict', '-2');
  args.push('-copyts', '-avoid_negative_ts', 'disabled', '-max_muxing_queue_size', String(maxMuxingQueueSize), '-f', 'hls', '-max_delay', '5000000', '-hls_time', String(plan.segmentLength), '-hls_segment_type', plan.container === 'mp4' ? 'fmp4' : 'mpegts');
  if (plan.container === 'mp4') args.push('-hls_fmp4_init_filename', process.platform === 'win32' ? path.join(directory, `${prefix}-1.mp4`) : `${prefix}-1.mp4`);
  args.push('-start_number', String(startNumber));
  if (eventId) args.push('-hls_base_url', `hls/${eventId}/`);
  args.push('-hls_segment_filename', path.join(directory, `${prefix}%d.${plan.container}`), '-hls_playlist_type', eventId ? 'event' : 'vod', '-hls_list_size', '0');
  if (plan.container === 'mp4' && plan.video) args.push(encoderVersionAtLeast(version, 5) ? '-hls_segment_options' : '-hls_ts_options', 'movflags=+frag_discont+skip_sidx');
  if (plan.audioClipDuration) args.push(encoderVersionAtLeast(version, 5) ? '-hls_segment_options' : '-hls_ts_options', 'movflags=+frag_discont');
  args.push('-y', path.join(directory, 'main.m3u8'));
  return args;
}
