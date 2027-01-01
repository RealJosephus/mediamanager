import { invariantDouble } from '../core/invariant-number.js';
import { videoColorRange } from '../library/media-streams.js';
import { encoderVersionAtLeast } from '../playback/media-encoder.js';
import { fixedHardwareSize, hardwareTonemapAvailable, qsvPreferredPipeline, rkmppPreferredPipeline, supportsScaling, vaapiPreferredPipeline,
  videoBitDepth, videoHardware, videotoolboxPreferredPipeline } from './video-hardware.js';
import type { HardwareEncodingOptions, HardwareSurface, VideoCapabilities, VideoDimensions, VideoHardwarePlan, VideoStream } from './video-hardware.js';

export interface VideoStreamRequest extends VideoDimensions {
  VideoCodec?: string | null;
  VideoBitRate?: number | null;
  VideoRangeType?: string | null;
  Framerate?: number | null;
  MaxFramerate?: number | null;
  MaxVideoBitDepth?: number | null;
  MaxRefFrames?: number | null;
  Level?: string | number | null;
  Profile?: string | null;
  LiveStreamId?: string | null;
  AllowVideoStreamCopy?: boolean;
  EnableAutoStreamCopy?: boolean;
  PermitVideoEncoding?: boolean;
  BurnSubtitle?: boolean;
  RequireAvc?: boolean;
  RequireNonAnamorphic?: boolean;
  DeInterlace?: boolean;
  StreamOptions?: Readonly<Record<string, unknown>> | null;
}

export interface VideoEncodingOptions extends HardwareEncodingOptions {
  EnableIntelLowPowerH264HwEncoder?: boolean;
  EnableIntelLowPowerHevcHwEncoder?: boolean;
  AllowAv1Encoding?: boolean;
  AllowHevcEncoding?: boolean;
  DeinterlaceMethod?: string | null;
  DeinterlaceDoubleRate?: boolean;
  EnableVideoToolboxTonemapping?: boolean;
  EnableVppTonemapping?: boolean;
  EncoderPreset?: string | null;
  H264Crf?: number | null;
  H265Crf?: number | null;
  TonemappingAlgorithm?: string | null;
  TonemappingMode?: string | null;
  TonemappingRange?: string | null;
  TonemappingParam?: number | null;
  TonemappingPeak?: number | null;
  TonemappingDesat?: number | null;
  VppTonemappingBrightness?: number | null;
  VppTonemappingContrast?: number | null;
}

export interface TrickplayVideoOptions {
  EnableKeyFrameOnlyExtraction?: boolean;
  EnableHwAcceleration?: boolean;
  EnableHwEncoding?: boolean;
}

interface VideoSource {
  Container?: string | null;
  LiveStreamId?: string | null;
  VideoType?: string | number | null;
}

export interface VideoPlan {
  codec: string;
  encoder: string;
  width?: number | null;
  height?: number | null;
  frameRate?: number | null;
  bitrate: number;
  profile?: string | null;
  level?: number | null;
  hdr?: ReturnType<typeof copyHdrMetadata>;
  requestedRate?: number;
  requestedLevel?: unknown;
  filters?: string[];
  hardware?: VideoHardwarePlan;
  outputSurface?: string | null;
  hardwareSize?: ReturnType<typeof fixedHardwareSize>;
  preset?: string | null;
  crf?: number | null;
  crfDefault?: number;
  realFrameRate?: number | null;
  vaapiDriver?: string | null;
  intelLowPower?: boolean;
}

type VideoFilter = string | undefined;
interface VideoFilterContext {
  hardware?: HardwareSurface;
  hdrColors: string;
  sdrColors: string;
  method: 'yadif' | 'bwdif';
  deinterlace: string;
  doubleRate: boolean;
  needsDeinterlace: boolean;
  version?: string | null;
}
type VaapiFilterContext = VideoFilterContext & { caps: VideoCapabilities };

const codecProfiles: Readonly<Record<string, readonly string[] | undefined>> = {
  h264: ['constrainedbaseline', 'baseline', 'extended', 'main', 'high', 'progressivehigh', 'constrainedhigh', 'high10'],
  hevc: ['main', 'main10'],
  av1: ['main', 'high', 'professional'],
};
const lower = (value: unknown) => String(value ?? '').toLowerCase();
const normalizeCodec = (value: unknown) => lower(value) === 'h265' ? 'hevc' : lower(value);
const option = (request: VideoStreamRequest, codec: string, name: string) => request.StreamOptions?.[`${codec}-${name}`] ?? request.StreamOptions?.[name];
const list = (value: unknown) => lower(value).split(',').filter(Boolean);
const frameRate = (video: VideoStream) => video.ReferenceFrameRate ?? video.AverageFrameRate ?? video.RealFrameRate;
const formatProfile = (value: unknown) => lower(value).replace(/\s+/gu, '');
const codecFactors: Readonly<Record<string, number | undefined>> = { hevc: 0.6, vp9: 0.6, av1: 0.5 };
const codecFactor = (codec: unknown) => codecFactors[normalizeCodec(codec)] ?? 1;
const maxTranscodingLevels: Readonly<Record<string, number | undefined>> = { h264: 51, hevc: 150, av1: 15 };
const roundBitrate = (value: number) => {
  const floor = Math.floor(value);
  return value - floor === 0.5 ? floor + floor % 2 : Math.round(value);
};

export function normalizeTranscodingLevel(codec: string, value: unknown) {
  if (value == null || value === '') return;
  const level = Number(value);
  if (!Number.isFinite(level)) return;
  const maximum = maxTranscodingLevels[codec];
  return maximum != null && (level < 0 || level >= maximum) ? maximum : level;
}

function scaleBitrate(bitrate: number, input: unknown, output: unknown) {
  let scale = Math.max(codecFactor(output) / codecFactor(input), 1);
  if (bitrate <= 500000) scale = Math.max(scale, 4);
  else if (bitrate <= 1000000) scale = Math.max(scale, 3);
  else if (bitrate <= 2000000) scale = Math.max(scale, 2.5);
  else if (bitrate <= 3000000) scale = Math.max(scale, 2);
  else if (bitrate >= 30000000) scale = 1;
  return roundBitrate(bitrate * scale);
}

export function outputVideoBitrate(video: Pick<VideoStream, 'Width' | 'Height' | 'BitRate' | 'BitDepth' | 'Codec'> | null | undefined,
  request: VideoStreamRequest, codec?: string | null) {
  if (!video || request.VideoBitRate == null) return 0;
  let bitrate = request.VideoBitRate;
  const upscale = Number(request.Width) > Number(video.Width) && Number(request.Height) > Number(video.Height);
  const input = video.BitRate;
  if (input != null) {
    if (!upscale) {
      bitrate = Math.min(bitrate, input <= 2000000 ? roundBitrate(input * 2.5) : input <= 3000000 ? input * 2 : input);
    }
    if (video.BitDepth == null || video.BitDepth > 8) {
      const factor = input <= 4000000 ? 1.5 : input <= 8000000 ? 1.2 : input <= 12000000 ? 1.1 : 1.05;
      bitrate = roundBitrate(bitrate * factor);
    }
  }
  return Math.min(scaleBitrate(bitrate, video.Codec, codec), request.VideoBitRate, 400000000);
}

const doviCompatibility: Readonly<Record<string, string | undefined>> = { doviwithhdr10: 'db1p', doviwithhdr10plus: 'db1p', doviwithhlg: 'db4h' };

function copyHdrMetadata(video: VideoStream, codec: string, colorRange: string, rangeType: string,
  requested: readonly string[], capabilities: VideoCapabilities) {
  if (codec !== 'hevc' && codec !== 'av1') return;
  const dovi = rangeType.startsWith('dovi');
  const hdr10Plus = rangeType.endsWith('hdr10plus');
  if (!dovi && !hdr10Plus) return;
  const supportsDovi = requested.includes('dovi');
  let removeDovi = false, removeHdr10Plus = false;
  if (requested.length && (colorRange === 'HDR' || rangeType === 'doviinvalid')) {
    const supportsEnhancementLayer = requested.includes('doviwithel');
    removeDovi = rangeType === 'doviwithel' && !supportsEnhancementLayer && requested.includes('hdr10')
      || rangeType === 'doviinvalid' && supportsDovi;
    if (rangeType === 'doviwithelhdr10plus') {
      removeHdr10Plus = supportsEnhancementLayer && !requested.includes('doviwithelhdr10plus');
      removeDovi = !removeHdr10Plus;
    }
    removeHdr10Plus ||= rangeType === 'doviwithhdr10plus' && supportsDovi;
  }
  const filters = capabilities.bitstreamOptions ?? {};
  let filter;
  if (removeDovi) {
    if (codec === 'hevc' ? filters.HevcMetadataRemoveDovi : filters.Av1MetadataRemoveDovi) filter = `${codec}_metadata=remove_dovi=1`;
    else if (filters.DoviRpuStrip) filter = 'dovi_rpu=strip=1';
  } else if (removeHdr10Plus && (codec === 'hevc' ? filters.HevcMetadataRemoveHdr10Plus : filters.Av1MetadataRemoveHdr10Plus)) {
    filter = `${codec}_metadata=remove_hdr10plus=1`;
  }
  const doviRetained = dovi && !removeDovi;
  const doviTag = doviRetained && supportsDovi
    ? codec === 'av1' ? 'dav1' : video.DvProfile === 8 ? 'hvc1' : 'dvh1'
    : undefined;
  const doviCodec = doviRetained && video.DvProfile != null && video.DvLevel != null
    ? `${codec === 'av1' ? 'dav1' : 'dvh1'}.${String(video.DvProfile).padStart(2, '0')}.${String(video.DvLevel).padStart(2, '0')}`
    : undefined;
  const compatibility = doviCompatibility[rangeType];
  return { supported: !(removeDovi || removeHdr10Plus) || Boolean(filter), filter, doviTag,
    standaloneDoviCodec: rangeType === 'dovi' && supportsDovi ? doviCodec : undefined,
    supplementalDoviCodec: doviCodec && compatibility ? `${doviCodec}/${compatibility}` : undefined,
    supplementalHdr10Plus: hdr10Plus && !doviRetained && !removeHdr10Plus };
}

function canCopy(video: VideoStream, source: VideoSource, request: VideoStreamRequest,
  codecs: readonly string[], range: string, requestedRanges: readonly string[]) {
  const codec = normalizeCodec(video.Codec);
  if (!codec || request.BurnSubtitle || codecs.length > 0 && !codecs.includes(codec)
    || request.EnableAutoStreamCopy === false || request.AllowVideoStreamCopy === false) return false;
  if (request.RequireAvc && codec === 'h264' && video.IsAVC === false || request.RequireNonAnamorphic && video.IsAnamorphic
    || video.IsInterlaced && (request.DeInterlace || lower(option(request, codec, 'deinterlace')) === 'true')) return false;
  const fps = frameRate(video);
  const limits = [
    [request.MaxWidth, video.Width], [request.MaxHeight, video.Height],
    [request.MaxFramerate ?? request.Framerate, fps == null ? null : fps - 0.05],
  ];
  if (limits.some(([maximum, value]) => maximum != null && (value == null || value > maximum))) return false;
  if (request.VideoBitRate != null && (video.BitRate == null ? !source.LiveStreamId && !request.LiveStreamId?.trim()
    : video.BitRate > request.VideoBitRate)) return false;
  if (request.Width != null && request.Width !== video.Width || request.Height != null && request.Height !== video.Height) return false;
  const knownLimits: [unknown, number | null | undefined][] = [[request.Level ?? option(request, codec, 'level'), video.Level],
    [request.MaxVideoBitDepth ?? option(request, codec, 'videobitdepth'), video.BitDepth],
    [request.MaxRefFrames ?? option(request, codec, 'maxrefframes'), video.RefFrames]];
  if (knownLimits.some(([limit, value]) => limit != null && value != null && value > Number(limit))) return false;
  const profiles = list(request.Profile ?? option(request, codec, 'profile')).map(formatProfile);
  const current = formatProfile(video.Profile);
  if (profiles.length && current && !profiles.includes(current)) {
    const ranks = codecProfiles[codec] ?? [];
    const rank = ranks.indexOf(current);
    const maxRequestedRank = Math.max(...profiles.map(profile => ranks.indexOf(profile)));
    if (rank < 0 || maxRequestedRank < 0 || rank > maxRequestedRank) return false;
  }
  const rotations = list(option(request, codec, 'rotation'));
  if (rotations.length && video.Rotation && !rotations.includes(String(video.Rotation))) return false;
  const tag = option(request, codec, 'codectag');
  if (tag && !list(tag).includes(lower(video.CodecTag))) return false;
  if (requestedRanges.length) {
    if (range === 'unknown' || requestedRanges.length === 1 && requestedRanges[0] === 'sdr' && range !== 'sdr'
      || range === 'dovi' && !requestedRanges.includes('dovi')) return false;
    if (['hdr10', 'hdr10plus', 'hlg'].includes(range) && !requestedRanges.includes(range)
      && !(range === 'hdr10plus' && requestedRanges.includes('hdr10'))) return false;
  }
  return !(lower(source.Container) === 'avi' && codec === 'h264');
}

const resolutionBudgets = [[416, 365000], [640, 730000], [768, 1100000], [960, 3000000],
  [1280, 6000000], [1920, 13500000], [2560, 28000000], [3840, 50000000]];

function videoResolution(video: VideoStream, request: VideoStreamRequest, rate: number | null | undefined, codec: string, bitrate: number) {
  let { Width, Height, MaxWidth, MaxHeight } = request;
  if (video.BitRate != null && Number(request.VideoBitRate) >= video.BitRate && Width == null && Height == null && MaxWidth == null && MaxHeight == null) {
    return { Width, Height, MaxWidth: video.Width, MaxHeight: video.Height };
  }
  if (!(video.BitRate != null && bitrate >= video.BitRate && (MaxWidth != null || MaxHeight != null))) {
    const fps = rate || 30;
    const reference = scaleBitrate(bitrate, codec, 'h264') * (fps <= 30 ? 30 / fps : 1 / Math.sqrt(fps / 30));
    const ceiling = resolutionBudgets.find(([, value]) => Math.round(reference) <= value)?.[0];
    if (ceiling != null && (MaxWidth == null || MaxWidth > ceiling)) {
      MaxWidth = ceiling;
      MaxHeight = undefined;
    }
  }
  return { Width, Height, MaxWidth, MaxHeight };
}

function dimensions(video: VideoStream, { Width, Height, MaxWidth, MaxHeight }: VideoDimensions) {
  const swap = Math.abs(Number(video.Rotation)) === 90;
  const inputWidth = Number(swap ? video.Height : video.Width), inputHeight = Number(swap ? video.Width : video.Height);
  if (!(inputWidth > 0 && inputHeight > 0)) return { width: MaxWidth ?? Width, height: MaxHeight ?? Height };
  let width = Width ?? (Height ? Math.round(Height * inputWidth / inputHeight) : inputWidth);
  let height = Height ?? (Width ? Math.round(Width * inputHeight / inputWidth) : inputHeight);
  if (MaxHeight != null && MaxHeight > 0 && height > MaxHeight) { width = Math.round(width * MaxHeight / height); height = MaxHeight; }
  if (MaxWidth != null && MaxWidth > 0 && width > MaxWidth) { height = Math.round(height * MaxWidth / width); width = MaxWidth; }
  return { width, height };
}

function softwareScale({ Width, Height, MaxWidth, MaxHeight }: VideoDimensions, alignment: number) {
  if (Width && Height) return alignment === 64 ? `scale=trunc(${Width}/64)*64:trunc(${Height}/2)*2` : `scale=${Width}:${Height}`;
  if (MaxWidth && MaxHeight) return String.raw`scale=trunc(min(max(iw\,ih*a)\,min(${MaxWidth}\,${MaxHeight}*a))/${alignment})*${alignment}:trunc(min(max(iw/a\,ih)\,min(${MaxWidth}/a\,${MaxHeight}))/2)*2`;
  if (Width) return `scale=${Width}:trunc(ow/a/2)*2`;
  if (Height) return `scale=trunc(oh*a/${alignment})*${alignment}:${Height}`;
  if (MaxWidth) return String.raw`scale=trunc(min(max(iw\,ih*a)\,${MaxWidth})/${alignment})*${alignment}:trunc(ow/a/2)*2`;
  if (MaxHeight) return String.raw`scale=trunc(oh*a/${alignment})*${alignment}:min(max(iw/a\,ih)\,${MaxHeight})`;
}

function hardwareScale(filter: string, format: string, video: VideoStream, request: VideoDimensions, swapOutput?: boolean): string;
function hardwareScale(filter: string, format: string | undefined, video: VideoStream, request: VideoDimensions, swapOutput?: boolean): string | undefined;
function hardwareScale(filter: string, format: string | undefined, video: VideoStream, request: VideoDimensions, swapOutput = false) {
  const { width, height } = fixedHardwareSize(video, request);
  const args = [];
  if (width && height && (width !== video.Width || height !== video.Height)) {
    args.push('w=' + (swapOutput ? height : width), 'h=' + (swapOutput ? width : height));
  }
  if (format) args.push('format=' + format);
  return args.length ? filter + '=' + args.join(':') : undefined;
}

function hardwareTonemap(type: string, format: string, options: VideoEncodingOptions, version: string | null | undefined, stillImage: boolean) {
  const algorithm = options.TonemappingAlgorithm ?? 'bt2390';
  const args = [`tonemap_${type}=format=${format}:p=bt709:t=bt709:m=bt709:tonemap=${algorithm}`,
    'peak=' + invariantDouble(options.TonemappingPeak ?? 100), 'desat=' + invariantDouble(options.TonemappingDesat ?? 0)];
  const mode = options.TonemappingMode ?? '';
  if (['max', 'rgb'].includes(mode) && encoderVersionAtLeast(version, 5, 1, 3)
    || ['lum', 'itp'].includes(mode) && encoderVersionAtLeast(version, 7, 0, 1)) args.push('tonemap_mode=' + mode);
  if (options.TonemappingParam != null && options.TonemappingParam !== 0) args.push('param=' + invariantDouble(options.TonemappingParam));
  const range = stillImage ? 'pc' : options.TonemappingRange;
  if (range === 'pc' || range === 'tv') args.push('range=' + range);
  return args.join(':');
}

const transposeDirection: Readonly<Record<number, string | undefined>> = { 90: 'cclock', '-90': 'clock', 180: 'reversal', '-180': 'reversal' };
const transpose = (video: VideoStream) => transposeDirection[video.Rotation ?? NaN];
const hevcRext = (video: VideoStream) => normalizeCodec(video.Codec) === 'hevc' && (lower(video.Profile) === 'rext'
  || /^(?:yuv420p12le|yuv(?:422|444)p(?:10le|12le)?)$/u.test(lower(video.PixelFormat)));
const hdr10Compatible = (range: string) => ['HDR10', 'HDR10Plus', 'DOVIWithHDR10', 'DOVIWithHDR10Plus', 'DOVIWithEL', 'DOVIWithELHDR10Plus'].includes(range);

function qsvVideoFilters(video: VideoStream, request: VideoDimensions, options: VideoEncodingOptions, selected: VideoHardwarePlan,
  { hardware, hdrColors, sdrColors, method, deinterlace, doubleRate, needsDeinterlace, version }: VideoFilterContext) {
  const { decoder, encoder } = selected;
  const linux = process.platform === 'linux';
  const vaapi = hardware === 'vaapi', d3d11 = hardware === 'd3d11';
  const hardwareEncoder = encoder.endsWith('_qsv');
  const mjpeg = encoder.includes('mjpeg');
  const [range, rangeType] = videoColorRange(video);
  const vppTonemap = options.EnableVppTonemapping && range === 'HDR' && videoBitDepth(video) >= 10
    && lower(video.ColorTransfer) === 'smpte2084' && rangeType !== 'DOVI' && (linux || encoderVersionAtLeast(version, 7, 0, 1));
  const openclTonemap = !vppTonemap && hardwareTonemapAvailable(video, options, decoder, version);
  const tonemap = vppTonemap || openclTonemap;
  const rotation = transpose(video);
  const swap = Math.abs(Number(video.Rotation)) === 90;
  const size = swap ? { ...video, Width: video.Height, Height: video.Width } : video;
  const filters: VideoFilter[] = [tonemap ? hdrColors : sdrColors];
  if (!hardware) {
    if (needsDeinterlace) filters.push(method + '=' + deinterlace);
    const scale = softwareScale(request, 2);
    filters.push(mjpeg && !openclTonemap ? (scale ? scale + ':' : 'scale=') + 'out_range=pc' : scale,
      'format=' + (openclTonemap ? 'yuv420p10le' : 'nv12'));
    if (openclTonemap) filters.push('hwupload=derive_device=opencl');
  } else {
    const rext = hevcRext(video);
    const brightness = options.VppTonemappingBrightness;
    const contrast = options.VppTonemappingContrast;
    const procamp: [name: string, vaapiName: string, value: number][] = [];
    if (brightness && brightness >= -100 && brightness <= 100) procamp.push(['brightness', 'b', brightness]);
    if (contrast != null && contrast > 1 && contrast <= 10) procamp.push(['contrast', 'c', contrast]);
    const twoPass = !linux && vppTonemap && (rext || procamp.length > 0);
    const resizeFormat = (linux ? tonemap : openclTonemap) ? (rext || !vaapi && rotation ? 'p010' : undefined) : 'nv12';
    let scale = hardwareScale(vaapi ? 'scale_vaapi' : 'vpp_qsv', twoPass ? 'p010' : resizeFormat, size, request, !vaapi && swap);
    if (scale) {
      if (d3d11) scale += ':passthrough=0';
      if (!vaapi && rotation) scale += ':transpose=' + rotation;
      if (mjpeg) {
        if (!openclTonemap && (vaapi || encoderVersionAtLeast(version, 7, 0, 1))) scale += ':out_range=pc';
        if (vaapi) scale += ':mode=hq';
        else if (encoderVersionAtLeast(version, 6)) scale += ':scale_mode=hq';
      }
      if (vaapi) scale += ':extra_hw_frames=24';
      if (!linux && vppTonemap) {
        if (procamp.length) scale += ':' + procamp.map(([name, , value]) => `${name}=${value}`).join(':') + ':procamp=1:async_depth=2';
        else if (!twoPass) scale += ':tonemap=1';
      }
    }
    if (d3d11 && (scale || needsDeinterlace)) filters.push('hwmap=derive_device=qsv');
    if (needsDeinterlace) filters.push(vaapi ? 'deinterlace_vaapi=rate=' + (doubleRate ? 'field' : 'frame') : 'deinterlace_qsv=mode=2');
    if (vaapi && rotation) filters.push('transpose_vaapi=dir=' + rotation);
    filters.push(scale);
    if (vppTonemap && linux) {
      if (!vaapi) filters.push('hwmap=derive_device=vaapi', 'format=vaapi');
      const tonemapFilter = 'tonemap_vaapi=format=nv12:p=bt709:t=bt709:m=bt709:extra_hw_frames=32';
      filters.push(procamp.length ? 'procamp_vaapi=' + procamp.map(([, name, value]) => `${name}=${value}`).join(':') + ',' + tonemapFilter : tonemapFilter);
      if (!vaapi) filters.push('hwmap=derive_device=qsv', 'format=qsv');
    } else if (vppTonemap) {
      if (twoPass) filters.push('vpp_qsv=tonemap=1:format=nv12:async_depth=2');
      filters.push(sdrColors);
    }
    if (openclTonemap) filters.push('hwmap=derive_device=opencl:mode=read');
  }
  if (openclTonemap) filters.push(hardwareTonemap('opencl', 'nv12', options, version, mjpeg));
  if (hardware && !hardwareEncoder || !hardware && openclTonemap) {
    filters.push(!hardwareEncoder && (openclTonemap || vaapi) ? 'hwmap=mode=read' : 'hwdownload', 'format=nv12');
  } else if (hardware && openclTonemap) {
    filters.push('hwmap=derive_device=qsv:mode=write:reverse=1' + (linux ? ':extra_hw_frames=16' : ''), 'format=qsv');
  } else if (vaapi && hardwareEncoder) filters.push('hwmap=derive_device=qsv', 'format=qsv');
  return filters;
}

function vulkanVaapiVideoFilters(video: VideoStream, request: VideoDimensions, options: VideoEncodingOptions, selected: VideoHardwarePlan,
  { hardware, hdrColors, sdrColors, method, deinterlace, doubleRate, needsDeinterlace, version, caps }: VaapiFilterContext) {
  const encoding = selected.encoder.endsWith('_vaapi'), mjpeg = selected.encoder.includes('mjpeg');
  const tonemap = options.EnableTonemapping && videoColorRange(video)[0] === 'HDR' && videoBitDepth(video) === 10;
  const rotation = hardware && transpose(video);
  const swap = Math.abs(Number(video.Rotation)) === 90 && (!hardware || rotation);
  const size = swap ? { ...video, Width: video.Height, Height: video.Width } : video;
  const filters: VideoFilter[] = [tonemap ? hdrColors : sdrColors];
  const deint = 'deinterlace_vaapi=rate=' + (doubleRate ? 'field' : 'frame');
  if (!hardware) {
    if (needsDeinterlace) filters.push(method + '=' + deinterlace);
    if (tonemap) filters.push('hwupload=derive_device=vulkan', 'format=vulkan');
    else filters.push(softwareScale(request, 2), 'format=nv12');
  } else if (tonemap || rotation) {
    const modernInterop = encoderVersionAtLeast(version, 7, 0, 1);
    if (modernInterop) filters.push('hwmap=derive_device=drm', 'format=drm_prime');
    if (!modernInterop || rotation || !caps.vaapiVulkanModifier) {
      filters.push('hwmap=derive_device=vulkan', 'format=vulkan');
      if (modernInterop && !caps.vaapiVulkanModifier) filters.push('scale_vulkan');
    }
  } else {
    if (needsDeinterlace) filters.push(deint);
    const scale = hardwareScale('scale_vaapi', 'nv12', video, request);
    filters.push(mjpeg ? scale + ':out_range=pc:mode=hq' : scale);
  }
  if (rotation) filters.push(rotation === 'reversal' ? 'flip_vulkan' : 'transpose_vulkan=dir=' + rotation);
  if (tonemap) {
    const scale = hardwareScale('libplacebo', undefined, size, request)?.slice('libplacebo='.length);
    const name = options.TonemappingAlgorithm;
    const algorithm = name === 'bt2390' || !name ? 'bt.2390' : name === 'none' ? 'clip' : name;
    filters.push(['libplacebo=upscaler=none:downscaler=none', scale, 'format=bgra', 'tonemapping=' + algorithm, 'peak_detect=0',
      'color_primaries=bt709', 'color_trc=bt709', 'colorspace=bt709', 'range=pc'].filter(Boolean).join(':'), 'format=vulkan');
    filters.push('hwmap=derive_device=vaapi', 'format=vaapi',
      'scale_vaapi=format=nv12' + (mjpeg || options.TonemappingRange === 'pc' ? '' : ':out_range=tv'));
    if (needsDeinterlace) filters.push(deint);
  } else if (rotation) {
    filters.push('hwmap=derive_device=vaapi', 'format=vaapi', hardwareScale('scale_vaapi', 'nv12', size, request));
    if (needsDeinterlace) filters.push(deint);
  }
  if (!encoding && (tonemap || hardware)) filters.push('hwdownload', 'format=nv12');
  if (!hardware && encoding && !tonemap) filters.push('hwupload_vaapi');
  return filters;
}

function vaapiVideoFilters(video: VideoStream, request: VideoDimensions, options: VideoEncodingOptions, selected: VideoHardwarePlan,
  context: VaapiFilterContext) {
  if (selected.inputArgs.includes('vulkan=vk@dr')) return vulkanVaapiVideoFilters(video, request, options, selected, context);
  const { hardware, hdrColors, sdrColors, method, deinterlace, doubleRate, needsDeinterlace, version, caps } = context;
  const encoding = selected.encoder.endsWith('_vaapi'), mjpeg = selected.encoder.includes('mjpeg');
  const iHD = caps.vaapiDriver === 'iHD', i965 = caps.vaapiDriver === 'i965';
  const [range, rangeType] = videoColorRange(video);
  const vpp = hardware && iHD && options.EnableVppTonemapping && range === 'HDR' && videoBitDepth(video) >= 10 && hdr10Compatible(rangeType);
  const opencl = !vpp && hardwareTonemapAvailable(video, options, selected.decoder, version);
  const filters: VideoFilter[] = [vpp || opencl ? hdrColors : sdrColors];
  if (hardware) {
    const rotation = iHD && transpose(video);
    const size = rotation && Math.abs(Number(video.Rotation)) === 90 ? { ...video, Width: video.Height, Height: video.Width } : video;
    if (needsDeinterlace) filters.push('deinterlace_vaapi=rate=' + (doubleRate ? 'field' : 'frame'));
    if (rotation) filters.push('transpose_vaapi=dir=' + rotation);
    const format = vpp || opencl ? (iHD && hevcRext(video) ? 'p010' : undefined) : 'nv12';
    let scale = hardwareScale('scale_vaapi', format, size, request);
    if (scale) {
      if (mjpeg) scale += (opencl ? '' : ':out_range=pc') + ':mode=hq';
      filters.push(scale + ':extra_hw_frames=24');
    }
    if (vpp) {
      const { VppTonemappingBrightness: brightness, VppTonemappingContrast: contrast } = options;
      const procamp = [brightness && brightness >= -100 && brightness <= 100 && 'b=' + brightness,
        contrast != null && contrast > 1 && contrast <= 10 && 'c=' + contrast].filter(Boolean);
      const filter = 'tonemap_vaapi=format=nv12:p=bt709:t=bt709:m=bt709:extra_hw_frames=32';
      filters.push(procamp.length ? 'procamp_vaapi=' + procamp.join(':') + ',' + filter : filter);
    }
    if (opencl) {
      if (iHD || i965) filters.push('hwmap=derive_device=opencl' + (iHD ? ':mode=read' : ''));
      else filters.push('hwdownload', 'format=p010le', 'hwupload=derive_device=opencl');
    }
  } else {
    if (needsDeinterlace) filters.push(method + '=' + deinterlace);
    const scale = softwareScale(request, 2);
    filters.push(mjpeg && !opencl ? (scale ? scale + ':' : 'scale=') + 'out_range=pc' : scale,
      'format=' + (opencl ? 'yuv420p10le' : 'nv12'));
    if (opencl) filters.push('hwupload=derive_device=opencl');
  }
  if (opencl) filters.push(hardwareTonemap('opencl', 'nv12', options, version, mjpeg));
  const upload = opencl && (!hardware || !iHD && !i965);
  if (hardware && encoding && opencl && !upload) {
    filters.push('hwmap=derive_device=vaapi:' + (iHD ? 'mode=write:' : '') + 'reverse=1', 'format=vaapi');
  }
  if (hardware && !encoding || upload) {
    filters.push(upload && (!iHD || encoding) ? 'hwdownload' : iHD ? 'hwmap=mode=read' : 'hwmap', 'format=nv12');
  }
  if (encoding && (!hardware || upload)) filters.push('hwupload_vaapi');
  return filters;
}

function rkmppVideoFilters(video: VideoStream, request: VideoDimensions, options: VideoEncodingOptions, selected: VideoHardwarePlan,
  { hardware, hdrColors, sdrColors, method, deinterlace, needsDeinterlace, version }: Omit<VideoFilterContext, 'doubleRate'>) {
  const { decoder, encoder } = selected;
  const hardwareEncoder = encoder.endsWith('_rkmpp');
  const mjpeg = encoder.includes('mjpeg');
  const tonemap = hardwareTonemapAvailable(video, options, decoder, version);
  const filters: VideoFilter[] = [tonemap ? hdrColors : sdrColors];
  if (hardware) {
    const format = tonemap ? 'p010' : 'nv12';
    const rotation = transpose(video), swap = Math.abs(Number(video.Rotation)) === 90;
    const size = swap ? { ...video, Width: video.Height, Height: video.Width } : video;
    const scaling = hardwareScale('vpp_rkrga', undefined, size, request, swap);
    const onePass = supportsScaling(video, request, 8);
    if (scaling && !onePass) {
      const intermediate = tonemap ? 'nv15' : mjpeg ? 'bgra' : format;
      filters.push(`scale_rkrga=w=iw/7.9:h=ih/7.9:format=${intermediate}:force_original_aspect_ratio=increase:force_divisible_by=4:afbc=1`);
    } else if (mjpeg && !tonemap) filters.push('vpp_rkrga=format=bgra:afbc=1');
    let scale = hardwareScale('vpp_rkrga', format, size, request, swap);
    if (rotation) scale += ':transpose=' + rotation;
    if (!tonemap && /^(h264|hevc)_rkmpp$/u.test(encoder)) scale += ':afbc=1';
    filters.push(scale);
    if (tonemap) filters.push('hwmap=derive_device=opencl');
  } else {
    if (needsDeinterlace) filters.push(method + '=' + deinterlace);
    let scale = softwareScale(request, 2);
    if (mjpeg && !tonemap) scale = scale ? scale + ':out_range=pc' : 'scale=out_range=pc';
    if (scale) filters.push(scale + ':flags=fast_bilinear');
    filters.push(tonemap ? 'format=yuv420p10le' : 'format=nv12');
    if (tonemap) filters.push('hwupload=derive_device=opencl');
  }
  if (tonemap) filters.push(hardwareTonemap('opencl', 'nv12', options, version, mjpeg));
  if (hardware && !hardwareEncoder || !hardware && tonemap) filters.push('hwdownload', 'format=nv12');
  else if (hardware && tonemap) filters.push('hwmap=derive_device=rkmpp:reverse=1', 'format=drm_prime');
  return filters;
}

function videotoolboxVideoFilters(video: VideoStream, request: VideoDimensions, options: VideoEncodingOptions, caps: VideoCapabilities,
  { encoder, decoder }: VideoHardwarePlan, hardware: HardwareSurface | undefined, needsDeinterlace: boolean,
  method: 'yadif' | 'bwdif', deinterlace: string, version?: string | null) {
  const [range, type] = videoColorRange(video);
  const vtTonemap = options.EnableVideoToolboxTonemapping && range === 'HDR' && videoBitDepth(video) >= 10
    && (hdr10Compatible(type) || ['HLG', 'DOVIInvalid'].includes(type));
  const metalTonemap = !vtTonemap && hardwareTonemapAvailable(video, options, decoder, version);
  const rotation = caps.filters?.includes('transpose_vt') && transpose(video);
  const size = rotation && Math.abs(Number(video.Rotation)) === 90 ? { ...video, Width: video.Height, Height: video.Width } : video;
  const pixelFormat = lower(video.PixelFormat);
  const format = pixelFormat === 'yuv420p' ? undefined : metalTonemap ? pixelFormat === 'yuv420p10le' ? undefined : 'p010le' : 'nv12';
  let scale = hardwareScale('scale_vt', format, size, request);
  if (vtTonemap) scale = (scale ? scale + ':' : 'scale_vt=') + 'color_matrix=bt709:color_primaries=bt709:color_transfer=bt709';
  const filters = [];
  if (needsDeinterlace) {
    const filter = method === 'bwdif' && caps.filters?.includes('bwdif_videotoolbox') ? 'bwdif' : 'yadif';
    filters.push(filter + '_videotoolbox=' + deinterlace);
  }
  if (rotation) filters.push('transpose_vt=dir=' + rotation);
  if (scale) filters.push(scale);
  if (metalTonemap) filters.push(hardwareTonemap('videotoolbox', 'nv12', options, version, encoder.includes('mjpeg')));
  if (!hardware && filters.length) filters.unshift('format=nv12|p010le|videotoolbox_vld', 'hwupload');
  if ((hardware || filters.length) && !encoder.endsWith('_videotoolbox')) filters.push('hwdownload', 'format=nv12');
  return filters;
}

function videoFilters(video: VideoStream, request: VideoDimensions, options: VideoEncodingOptions, caps: VideoCapabilities,
  selected: VideoHardwarePlan, requestedRate: number | undefined, needsDeinterlace: boolean, version?: string | null) {
  const { encoder, decoder } = selected;
  const hardware = selected.inputArgs.includes('-hwaccel_output_format') ? decoder.surface : undefined;
  const filters: VideoFilter[] = [];
  const method = options.DeinterlaceMethod === 'yadif' ? 'yadif' : 'bwdif';
  const doubleRate = Boolean(options.DeinterlaceDoubleRate && Number(frameRate(video)) <= 30);
  const deinterlace = doubleRate ? '1:-1:0' : '0:-1:0';
  const [range, rangeType] = videoColorRange(video);
  const hdr = range === 'HDR' && videoBitDepth(video) >= 10;
  const transfer = lower(video.ColorTransfer) === 'arib-std-b67' ? 'arib-std-b67' : 'smpte2084';
  const hdrColors = `setparams=color_primaries=bt2020:color_trc=${transfer}:colorspace=bt2020nc`;
  const sdrColors = 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709';
  const cuda = hardware === 'cuda' || encoder.endsWith('_nvenc') && selected.inputArgs.includes('cuda=cu:0') && caps.filters?.includes('alphasrc');
  const amd = options.HardwareAccelerationType === 'amf' && selected.inputArgs.includes('opencl=ocl@dx11') && caps.filters?.includes('alphasrc');
  const convertHdr = options.EnableTonemapping && hdr;
  const stillImage = encoder.includes('mjpeg');
  if (requestedRate && !needsDeinterlace) filters.push('fps=' + requestedRate);

  if (cuda) {
    const tonemap = convertHdr && !decoder.args.includes('hevc_cuvid');
    filters.push(tonemap ? hdrColors : sdrColors);
    if (hardware === 'cuda') {
      if (needsDeinterlace) filters.push((method === 'bwdif' && caps.filters?.includes('bwdif_cuda') ? 'bwdif_cuda=' : 'yadif_cuda=') + deinterlace);
      const format = tonemap ? /^yuv(?:422|444)p/u.test(lower(video.PixelFormat)) ? 'p010' : undefined : 'yuv420p';
      filters.push(hardwareScale('scale_cuda', format, video, request));
    } else {
      if (needsDeinterlace) filters.push(method + '=' + deinterlace);
      filters.push(softwareScale(request, 2), tonemap ? 'format=p010le' : 'format=yuv420p');
      if (tonemap) filters.push('hwupload=derive_device=cuda');
    }
    if (tonemap) filters.push(hardwareTonemap('cuda', 'yuv420p', options, version, stillImage));
    if (hardware === 'cuda' && !encoder.endsWith('_nvenc')) filters.push('hwdownload', 'format=yuv420p');
  } else if (amd && (hardware === 'd3d11' || convertHdr)) {
    filters.push(convertHdr ? hdrColors : sdrColors);
    if (hardware === 'd3d11') {
      filters.push('hwmap=derive_device=opencl:mode=read');
      if (needsDeinterlace && caps.filters?.includes('yadif_opencl') && caps.filters?.includes('bwdif_opencl')) filters.push(method + '_opencl=' + deinterlace);
      const rotation = transpose(video);
      const useRotation = rotation && caps.filterOptions?.TransposeOpenclReversal;
      if (useRotation) filters.push('transpose_opencl=dir=' + rotation);
      const size = useRotation && Math.abs(Number(video.Rotation)) === 90 ? { ...video, Width: video.Height, Height: video.Width } : video;
      filters.push(hardwareScale('scale_opencl', convertHdr ? undefined : 'nv12', size, request));
    } else {
      if (needsDeinterlace) filters.push(method + '=' + deinterlace);
      filters.push(softwareScale(request, 2), 'format=yuv420p10le', 'hwupload=derive_device=d3d11va:extra_hw_frames=24',
        'format=d3d11', 'hwmap=derive_device=opencl:mode=read');
    }
    if (convertHdr) filters.push(hardwareTonemap('opencl', 'nv12', options, version, stillImage));
    if (hardware === 'd3d11' && !encoder.endsWith('_amf')) filters.push('hwmap=mode=read', 'format=nv12');
    else filters.push('hwmap=derive_device=d3d11va:mode=write:reverse=1', 'format=d3d11');
  } else if (options.HardwareAccelerationType === 'qsv' && (hardware || encoder.endsWith('_qsv')) && qsvPreferredPipeline(video, caps)) {
    filters.push(...qsvVideoFilters(video, request, options, selected, { hardware, hdrColors, sdrColors, method,
      deinterlace, doubleRate, needsDeinterlace, version }));
  } else if (options.HardwareAccelerationType === 'rkmpp' && process.platform === 'linux' && (hardware || encoder.endsWith('_rkmpp'))
    && rkmppPreferredPipeline(caps)) {
    filters.push(...rkmppVideoFilters(video, request, options, selected, { hardware, hdrColors, sdrColors, method, deinterlace, needsDeinterlace, version }));
  } else if (options.HardwareAccelerationType === 'videotoolbox' && process.platform === 'darwin'
    && (hardware === 'videotoolbox_vld' || encoder.endsWith('_videotoolbox')) && videotoolboxPreferredPipeline(caps, version)) {
    filters.push(...videotoolboxVideoFilters(video, request, options, caps, selected, hardware, needsDeinterlace, method, deinterlace, version));
  } else if (options.HardwareAccelerationType === 'vaapi' && (hardware === 'vaapi' || encoder.endsWith('_vaapi'))
    && vaapiPreferredPipeline(video, caps)) {
    filters.push(...vaapiVideoFilters(video, request, options, selected, { hardware, hdrColors, sdrColors, method,
      deinterlace, doubleRate, needsDeinterlace, version, caps }));
  } else {
    if (hardware) filters.push('hwdownload', 'format=nv12');
    const tonemap = hdr && caps.filters?.includes('tonemapx');
    filters.push(tonemap ? hdrColors : sdrColors);
    if (needsDeinterlace) filters.push(method + '=' + deinterlace);
    const alignment = encoder === 'h264_v4l2m2m' ? 64 : 2;
    const format = encoder.endsWith('_vaapi') || decoder.args.length ? 'nv12' : 'yuv420p';
    filters.push(softwareScale(request, alignment));
    if (tonemap) {
      const args = ['tonemap=' + (options.TonemappingAlgorithm ?? 'bt2390'), 'desat=' + invariantDouble(options.TonemappingDesat ?? 0),
        'peak=' + invariantDouble(options.TonemappingPeak ?? 100), 't=bt709', 'm=bt709', 'p=bt709',
        'format=' + (rangeType === 'DOVI' ? 'yuv420p' : format)];
      if (options.TonemappingParam != null && options.TonemappingParam !== 0) args.push('param=' + invariantDouble(options.TonemappingParam));
      if (options.TonemappingRange === 'tv' || options.TonemappingRange === 'pc') args.push('range=' + options.TonemappingRange);
      filters.push('tonemapx=' + args.join(':'));
    } else filters.push('format=' + format);
    if (encoder.endsWith('_vaapi')) filters.push('hwupload=derive_device=vaapi');
  }
  const clean = filters.filter((value): value is string => Boolean(value));
  if (requestedRate && needsDeinterlace) {
    if (/^(?:hwupload_vaapi|hwupload=derive_device=vaapi)$/u.test(clean.at(-1) ?? '')) {
      clean.splice(clean.length - 1, 0, 'fps=' + requestedRate);
    } else {
      clean.push('fps=' + requestedRate);
    }
  }
  return clean;
}

const deviceToSurface: Readonly<Record<string, string | undefined>> = {
  cuda: 'cuda',
  d3d11va: 'd3d11',
  d3d11: 'd3d11',
  vaapi: 'vaapi',
  vulkan: 'vulkan',
  opencl: 'opencl',
  qsv: 'qsv',
  drm: 'drm_prime',
  rkmpp: 'drm_prime',
  videotoolbox: 'videotoolbox_vld',
};

export function finalVideoSurface(initialSurface?: string | null, filters: readonly unknown[] = [], encoder = '') {
  let surface = initialSurface ?? null;
  for (const entry of filters) {
    if (typeof entry !== 'string' || !entry) continue;
    for (const part of entry.split(',')) {
      const stage = part.trim();
      if (!stage) continue;
      if (/^hwdownload\b/u.test(stage) || /^hwmap=mode=read\b/u.test(stage) || stage === 'hwmap') {
        surface = null;
      } else if (/^hwupload_vaapi\b/u.test(stage)) {
        surface = 'vaapi';
      } else if (/^hwupload_cuda\b/u.test(stage)) {
        surface = 'cuda';
      } else {
        const derived = /^(?:hwupload|hwmap)=[^,]*derive_device=([^:,]+)/u.exec(stage);
        if (derived) {
          surface = deviceToSurface[derived[1].toLowerCase()] ?? derived[1].toLowerCase();
        } else if (/^hwupload(?::|=|$)/u.test(stage)) {
          if (encoder.endsWith('_videotoolbox')) surface = 'videotoolbox_vld';
          else if (encoder.endsWith('_vaapi')) surface = 'vaapi';
          else if (encoder.endsWith('_nvenc')) surface = 'cuda';
          else if (encoder.endsWith('_qsv')) surface = 'qsv';
          else if (encoder.endsWith('_amf')) surface = 'd3d11';
          else if (encoder.endsWith('_rkmpp')) surface = 'drm_prime';
          else surface = surface ?? 'hardware';
        } else {
          const formatted = /^format=(cuda|d3d11|vaapi|qsv|vulkan|drm_prime|opencl|videotoolbox_vld)$/u.exec(stage);
          if (formatted) surface = formatted[1];
        }
      }
    }
  }
  return surface;
}

const softwareEncoderAliases: Readonly<Record<string, string | undefined>> = { vp8: 'libvpx', vp9: 'libvpx-vp9' };

export function videoStreamPlan(video: Omit<VideoStream, 'Index' | 'Type'>, source: VideoSource, request: VideoStreamRequest, allowed: readonly string[],
  { configuration = {}, capabilities = {}, version }: { configuration?: VideoEncodingOptions; capabilities?: VideoCapabilities; version?: string | null } = {}
): VideoPlan | undefined {
  const inputCodec = normalizeCodec(video.Codec);
  const codecs = list(request.VideoCodec).map(normalizeCodec);
  const copyBitrate = outputVideoBitrate(video, request, inputCodec);
  const [colorRange, range] = videoColorRange(video);
  const rangeType = lower(video.VideoRangeType ?? range);
  const ranges = lower(request.VideoRangeType || option(request, inputCodec, 'rangetype')).split(/[|,]/u).filter(Boolean);
  const hdr = copyHdrMetadata(video, inputCodec, colorRange, rangeType, ranges, capabilities);
  if (hdr?.supported !== false && allowed.includes(inputCodec) && (codecs[0] === 'copy' || canCopy(video, source, request, codecs, rangeType, ranges))) {
    return { codec: inputCodec, encoder: 'copy', width: video.Width, height: video.Height, frameRate: frameRate(video), bitrate: copyBitrate,
      profile: video.Profile, level: video.Level, hdr };
  }
  if (request.PermitVideoEncoding === false || video.IsExternal || video.Path) return;
  if ([request.Width, request.Height, request.MaxWidth, request.MaxHeight].some(value => value != null
    && (!Number.isInteger(value) || value < 2))) return;
  const rate = frameRate(video);
  const validRate = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
  const explicitRate = validRate(request.Framerate), maxRate = validRate(request.MaxFramerate);
  const requestedRate = explicitRate ?? (maxRate != null && Number(rate) > maxRate ? maxRate : undefined);
  // Jellyfin's ShiftVideoCodecsIfNeeded rotates a disfavored prefix. A
  // single requested codec remains usable, as do HEVC and AV1 stream copies.
  const candidates = codecs.filter(name => allowed.includes(name) && ['h264', 'hevc', 'av1', 'vp8', 'vp9', 'mpeg4', 'mpeg2video'].includes(name));
  const first = candidates.findIndex(name => (name !== 'av1' || configuration.AllowAv1Encoding)
    && (name !== 'hevc' || configuration.AllowHevcEncoding));
  if (first > 0) candidates.push(...candidates.splice(0, first));
  const selectEncoder = () => {
    for (const codec of candidates) {
      const target = outputVideoBitrate(video, request, codec);
      const resized = videoResolution(video, request, requestedRate ?? rate, codec, target);
      const selected = videoHardware(video, source.VideoType ?? 'VideoFile', codec, resized, configuration, capabilities, { version });
      const encoder = softwareEncoderAliases[selected.encoder] ?? selected.encoder;
      if (capabilities.encoders && !capabilities.encoders.includes(encoder)) continue;
      // An unknown input rate can expose the client's entire network budget.
      // SVT-AV1 rejects targets above 100,000 kb/s during initialization.
      const bitrate = encoder === 'libsvtav1' ? Math.min(target, 100_000_000) : target;
      return { codec, encoder, selected, resized, bitrate };
    }
  };
  const output = selectEncoder();
  if (!output) return;
  const { codec, encoder, selected, resized, bitrate } = output;
  const rawProfile = formatProfile(list(request.Profile ?? option(request, codec, 'profile'))[0]);
  let profile = codecProfiles[codec]?.includes(rawProfile) ? rawProfile : undefined;
  if (profile === 'extended' || profile === 'main10') profile = 'main';
  if (profile?.includes('baseline')) profile = /_(?:vaapi|amf)$/u.test(encoder) ? 'constrained_baseline' : 'baseline';
  if (codec === 'h264' && profile?.includes('high')) profile = 'high';
  if (codec === 'av1' && profile && profile !== 'main') profile = 'main';
  const requestedLevel = request.Level === '' ? option(request, codec, 'level') : request.Level ?? option(request, codec, 'level');
  const level = normalizeTranscodingLevel(codec, requestedLevel);
  const deinterlace = Boolean(video.IsInterlaced && (request.DeInterlace || lower(option(request, codec, 'deinterlace')) === 'true'));
  const filters = videoFilters(video, resized, configuration, capabilities, selected, requestedRate, deinterlace, version);
  const initialSurface = selected.inputArgs.includes('-hwaccel_output_format') ? selected.decoder.surface ?? null : null;
  const outputSurface = finalVideoSurface(initialSurface, filters, encoder);
  const crf = codec === 'hevc' ? configuration.H265Crf : configuration.H264Crf;
  const intel = encoder.endsWith('_qsv') || (encoder.endsWith('_vaapi') && ['iHD', 'i965'].includes(capabilities.vaapiDriver ?? ''));
  const lowPower = intel && ((codec === 'h264' && configuration.EnableIntelLowPowerH264HwEncoder)
    || (codec === 'hevc' && configuration.EnableIntelLowPowerHevcHwEncoder));
  return { codec, encoder, ...dimensions(video, resized), frameRate: requestedRate ?? rate, requestedRate, bitrate, profile,
    level, requestedLevel, filters, hardware: selected, outputSurface,
    hardwareSize: (selected.decoder.surface || outputSurface) ? fixedHardwareSize(video, resized) : undefined,
    preset: configuration.EncoderPreset, crf, crfDefault: codec === 'hevc' ? 28 : 23, realFrameRate: video.RealFrameRate,
    vaapiDriver: capabilities.vaapiDriver, ...(lowPower && { intelLowPower: true }) };
}

export const videoEncoderPresets = Object.freeze(['veryslow', 'slower', 'slow', 'medium', 'fast', 'faster', 'veryfast', 'superfast', 'ultrafast']);

export function videoArguments(plan: VideoPlan, { hls = false, event = false, segmentLength, version }: {
  hls?: boolean; event?: boolean; segmentLength?: number; version?: string | null;
} = {}) {
  const args = ['-codec:v:0', plan.encoder];
  if (plan.encoder === 'copy') return args;
  if (plan.intelLowPower) args.push('-low_power', '1');
  const preset = plan.preset ?? (hls && !event ? 'veryfast' : 'superfast');
  const presetIndex = videoEncoderPresets.indexOf(preset);
  if (plan.encoder === 'libx264' || plan.encoder === 'libx265') {
    const crf = Number(plan.crf);
    args.push('-preset', presetIndex < 0 ? 'veryfast' : preset, '-crf', String(crf >= 0 && crf <= 51 ? plan.crf : plan.crfDefault));
  } else if (plan.encoder === 'libsvtav1') args.push('-preset', String(presetIndex < 0 ? 10 : presetIndex + 5));
  else if (plan.encoder.endsWith('_nvenc')) {
    args.push('-preset', 'p' + (presetIndex < 0 ? 1 : Math.max(1, 7 - presetIndex)));
    // Keep H.264 usable on first-generation Maxwell.
    if (plan.codec === 'hevc' || plan.codec === 'av1') args.push('-spatial-aq', '1', '-aq-strength', '15');
  } else if (plan.encoder.endsWith('_qsv')) {
    args.push('-preset', presetIndex >= 0 && presetIndex < 7 ? preset : 'veryfast');
    if (plan.codec === 'h264' || plan.codec === 'hevc') args.push('-mbbrc', '1');
  } else if (plan.encoder.endsWith('_vaapi') && plan.vaapiDriver === 'iHD' && presetIndex >= 0) args.push('-compression_level', String(Math.min(7, 1 + presetIndex)));
  else if (plan.encoder.endsWith('_videotoolbox')) args.push('-prio_speed', presetIndex >= 0 && presetIndex <= 3 ? '0' : '1');
  else if (plan.encoder.endsWith('_amf')) {
    args.push('-quality', presetIndex < 0 || presetIndex > 3 ? 'speed' : presetIndex === 3 ? 'balanced' : 'quality');
    if (plan.codec === 'h264' || plan.codec === 'hevc') args.push('-vbaq', '1');
    else if (plan.codec === 'av1' && encoderVersionAtLeast(version, 7, 1)) args.push('-aq_mode', 'caq');
    if (plan.codec === 'hevc' || plan.codec === 'av1') args.push('-header_insertion_mode', 'gop');
    if (plan.codec === 'hevc') args.push('-gops_per_idr', '1');
  }
  if (plan.bitrate > 0) {
    const bitrate = plan.encoder === 'h264_qsv' ? Math.max(1000, plan.bitrate) : plan.bitrate;
    const rate = String(bitrate), buffer = String(bitrate * 2);
    if (/^libx26[45]$/u.test(plan.encoder)) args.push('-maxrate', rate, '-bufsize', buffer);
    else if (plan.encoder === 'libsvtav1') args.push('-b:v', rate, '-bufsize', buffer);
    else if (plan.encoder.endsWith('_videotoolbox')) args.push('-b:v', rate, '-qmin', '-1', '-qmax', '-1');
    else if (plan.encoder.endsWith('_qsv')) {
      const factor = plan.codec === 'h264' && plan.requestedLevel != null && plan.requestedLevel !== ''
        && Number(plan.requestedLevel) < 51 ? 1 : 2;
      args.push('-b:v', rate, '-maxrate', String(bitrate + 1), '-rc_init_occupancy', String(bitrate * factor), '-bufsize', String(bitrate * 2 * factor));
    } else {
      if (plan.encoder.endsWith('_vaapi')) args.push('-rc_mode', plan.vaapiDriver === 'i965' ? 'CBR' : 'VBR');
      if (plan.encoder.endsWith('_amf') && plan.codec !== 'av1') args.push('-rc', 'cbr', '-qmin', '0', '-qmax', '32');
      args.push('-b:v', rate, '-maxrate', rate, '-bufsize', buffer);
    }
  }
  if (plan.requestedRate) args.push('-r', String(plan.requestedRate));
  if (plan.profile && !['av1_nvenc', 'h264_v4l2m2m'].includes(plan.encoder)) args.push('-profile:v:0', plan.profile);
  if (plan.level != null) {
    if (['libsvtav1', 'av1_qsv'].includes(plan.encoder)) {
      if (Number.isInteger(plan.level)) {
        const major = 2 + Math.floor(plan.level / 4), minor = plan.level % 4;
        args.push('-level', String(10 * major + minor));
      }
    } else if (plan.encoder !== 'libx265' && !plan.encoder.endsWith('_nvenc')
      && (!plan.encoder.endsWith('_vaapi') || ['iHD', 'i965'].includes(plan.vaapiDriver ?? ''))) {
      args.push('-level', String(plan.encoder === 'hevc_qsv' ? plan.level / 3 : plan.level));
    }
  }
  if (plan.encoder === 'libx264') args.push('-x264opts:0', 'subme=0:me_range=16:rc_lookahead=10:me=hex:open_gop=0');
  if (plan.encoder === 'libx265') args.push('-x265-params:0', 'no-scenecut=1:no-open-gop=1:no-info=1');
  if (plan.encoder === 'libsvtav1' && encoderVersionAtLeast(version, 5, 1)) args.push('-svtav1-params:0', 'rc=1:tune=0:film-grain=0:enable-overlays=1:enable-tf=0');
  if (hls) {
    const onlyGop = /_(?:qsv|nvenc|amf|rkmpp)$/u.test(plan.encoder) || plan.encoder === 'libsvtav1';
    const onlyExpression = /^libx26[45]$/u.test(plan.encoder) || plan.encoder.endsWith('_vaapi');
    if (!onlyGop) args.push('-force_key_frames:0', `expr:gte(t,n_forced*${segmentLength})`);
    if (plan.encoder === 'libx264') args.push('-sc_threshold:v:0', '0');
    if (!onlyExpression && plan.realFrameRate != null && plan.realFrameRate > 0) {
      const gop = String(Math.ceil(Number(segmentLength) * plan.realFrameRate));
      args.push('-g:v:0', gop, '-keyint_min:v:0', gop);
    }
  }
  if (plan.filters?.length) args.push('-vf', plan.filters.join(','));
  return args;
}

export function trickplayVideoPlan(video: VideoStream, source: { VideoType?: string | number | null }, width: number, interval: number,
  trickplay: TrickplayVideoOptions, configuration: VideoEncodingOptions, caps: VideoCapabilities, version?: string | null) {
  const type = configuration.HardwareAccelerationType;
  const keyframes = trickplay.EnableKeyFrameOnlyExtraction;
  const supported = type === 'nvenc' && configuration.EnableEnhancedNvdecDecoder
    || type === 'amf' && process.platform === 'win32' || type === 'qsv' && configuration.PreferSystemNativeHwDecoder
    || ['vaapi', 'videotoolbox', 'rkmpp'].includes(type ?? '');
  const accelerated = trickplay.EnableHwAcceleration && (!keyframes || supported) && type !== 'none';
  const options = accelerated ? { ...configuration, EnableHardwareEncoding: configuration.EnableHardwareEncoding && trickplay.EnableHwEncoding }
    : { HardwareAccelerationType: 'none', EnableHardwareEncoding: false };
  const [darWidth, darHeight] = (video.AspectRatio ?? '').split(':').map(Number);
  const inputWidth = Number(video.Width), inputHeight = Number(video.Height);
  const changed = darWidth > 0 && darHeight > 0 && Math.abs(inputWidth * darHeight - inputHeight * darWidth) > 0.05;
  const stream = changed ? { ...video, Height: Math.round(inputWidth * darHeight / darWidth) } : video;
  const request = { MaxWidth: width };
  const selected = videoHardware(stream, source.VideoType, 'mjpeg', request, options, caps, { version });
  const rate = 1000 / interval;
  const fps = frameRate(stream);
  const requested = fps && fps <= rate ? undefined : rate;
  const filters = videoFilters(stream, request, options, caps, selected, requested, false, version);
  if (!keyframes && requested) {
    const index = filters.findIndex(value => value.startsWith('fps='));
    const rate = stream.ReferenceFrameRate;
    const nominal = rate != null && rate > 0 ? rate : 30;
    filters.splice(index, 0, `setpts=N/${nominal.toFixed(3)}/TB`);
  }
  return { ...selected, filters, accelerated, keyframes };
}
