import { existsSync } from 'node:fs';
import { machine, release } from 'node:os';
import { videoColorRange } from '../library/media-streams.js';
import { encoderVersionAtLeast } from '../playback/media-encoder.js';
import type { DeviceEncodingOptions } from './capabilities.js';
import type { ProbeMediaStream } from '../storage/probe-contracts.js';

type NullableStreamFlag = 'IsDefault' | 'IsForced' | 'IsHearingImpaired' | 'IsOriginal' | 'IsExternal' | 'IsInterlaced' | 'IsAnamorphic' | 'Hdr10PlusPresentFlag';
export interface VideoStream extends Omit<Partial<ProbeMediaStream>, 'Path' | 'Type' | NullableStreamFlag>,
  Partial<Record<NullableStreamFlag, boolean | null>> {
  Type?: string | number;
  Path?: string | null;
  ReferenceFrameRate?: number | null;
  VideoRangeType?: string | null;
}

export interface VideoDimensions {
  Width?: number | null;
  Height?: number | null;
  MaxWidth?: number | null;
  MaxHeight?: number | null;
}

export interface HardwareEncodingOptions extends DeviceEncodingOptions {
  EnableHardwareEncoding?: boolean;
  EnableTonemapping?: boolean;
  EnableEnhancedNvdecDecoder?: boolean;
  HardwareDecodingCodecs?: readonly string[] | null;
  EnableDecodingColorDepth10Hevc?: boolean;
  EnableDecodingColorDepth10Vp9?: boolean;
  EnableDecodingColorDepth10HevcRext?: boolean;
  EnableDecodingColorDepth12HevcRext?: boolean;
  PreferSystemNativeHwDecoder?: boolean;
  QsvDevice?: string | null;
}

export interface VideoCapabilities {
  encoders?: readonly string[];
  decoders?: readonly string[];
  filters?: readonly string[];
  hwaccels?: readonly string[];
  bsfs?: readonly string[];
  filterOptions?: Readonly<Record<string, boolean | undefined>>;
  bitstreamOptions?: Readonly<Record<string, boolean | undefined>>;
  vaapiDriver?: string | null;
  vaapiVulkanInterop?: boolean;
  vaapiVulkanModifier?: boolean;
  videotoolboxAv1?: boolean;
  version?: string | null;
}

interface HardwareHost {
  platform?: string;
  architecture?: string;
  osRelease?: string;
  version?: string | null;
  deviceExists?(path: string): boolean;
}

type VideoAccelerator = 'cuda' | 'd3d11va' | 'vaapi' | 'qsv' | 'videotoolbox' | 'rkmpp';
export type HardwareSurface = 'cuda' | 'd3d11' | 'vaapi' | 'qsv' | 'videotoolbox_vld' | 'drm_prime';

export interface VideoDecoderPlan {
  args: string[];
  surface?: HardwareSurface;
  accelerator?: VideoAccelerator;
}

export interface VideoHardwarePlan {
  encoder: string;
  decoder: VideoDecoderPlan;
  inputArgs: string[];
  environment: NodeJS.ProcessEnv | undefined;
}

// FFmpeg initializes the selected driver.
const hardwareTypes = new Set(['amf', 'nvenc', 'qsv', 'vaapi', 'videotoolbox', 'v4l2m2m', 'rkmpp']);
const fileTypes: ReadonlySet<unknown> = new Set(['VideoFile', 'Iso', 'Dvd', 'BluRay']);
const softwareEncoders = new Map([['h264', 'libx264'], ['hevc', 'libx265'], ['av1', 'libsvtav1']]);
const lower = (value: unknown) => String(value ?? '').toLowerCase();
const codecAliases: Readonly<Record<string, string | undefined>> = { avc: 'h264', h265: 'hevc' };
const canonicalCodec = (value: unknown) => {
  const codec = lower(value);
  return codecAliases[codec] ?? codec;
};
const supports = (capabilities: VideoCapabilities, kind: 'filters' | 'hwaccels' | 'encoders' | 'decoders', name: string) =>
  capabilities[kind]?.includes(name) === true;
const allFilters = (capabilities: VideoCapabilities, ...names: string[]) => names.every(name => supports(capabilities, 'filters', name));
const allOptions = (capabilities: VideoCapabilities, ...names: string[]) => names.every(name => capabilities.filterOptions?.[name]);
const deviceArg = (value: string) => ['-init_hw_device', value];

function openclAvailable(caps: VideoCapabilities) {
  return supports(caps, 'hwaccels', 'opencl') && allFilters(caps, 'scale_opencl')
    && allOptions(caps, 'TonemapOpenclBt2390', 'OverlayOpenclFrameSync');
}

export function qsvPreferredPipeline(video: VideoStream, caps: VideoCapabilities, platform: string = process.platform) {
  const nativeDecoder = platform === 'win32' && supports(caps, 'hwaccels', 'd3d11va')
    || platform === 'linux' && canonicalCodec(video.Codec) !== 'mpeg4' && supports(caps, 'hwaccels', 'vaapi');
  return nativeDecoder && supports(caps, 'hwaccels', 'qsv') && openclAvailable(caps) && allFilters(caps, 'alphasrc');
}

export function hardwareTonemapAvailable(video: VideoStream, options: HardwareEncodingOptions, decoder: VideoDecoderPlan, version?: string | null) {
  const [range, type] = videoColorRange(video);
  return Boolean(options.EnableTonemapping && range === 'HDR' && videoBitDepth(video) >= 10
    && (type !== 'DOVI' || !decoder.args.length || ['cuda', 'd3d11va', 'vaapi', 'videotoolbox'].includes(decoder.accelerator ?? '')
      || decoder.accelerator === 'rkmpp' && canonicalCodec(video.Codec) === 'hevc' && encoderVersionAtLeast(version, 7, 1, 1)));
}

const rkmppAvailable = (caps: VideoCapabilities) => supports(caps, 'hwaccels', 'rkmpp') && allFilters(caps, 'scale_rkrga', 'vpp_rkrga', 'overlay_rkrga');
export const rkmppPreferredPipeline = (caps: VideoCapabilities) => rkmppAvailable(caps) && openclAvailable(caps) && allFilters(caps, 'alphasrc');

function cudaAvailable(caps: VideoCapabilities) {
  return supports(caps, 'hwaccels', 'cuda') && allFilters(caps, 'yadif_cuda', 'overlay_cuda', 'hwupload_cuda')
    && allOptions(caps, 'ScaleCudaFormat', 'TonemapCudaName');
}

export function vaapiPreferredPipeline(video: VideoStream, caps: VideoCapabilities, platform: string = process.platform) {
  return platform === 'linux' && canonicalCodec(video.Codec) !== 'mpeg4'
    && supports(caps, 'hwaccels', 'vaapi') && supports(caps, 'hwaccels', 'drm')
    && allOptions(caps, 'OverlayVaapiFrameSync') && openclAvailable(caps)
    && allFilters(caps, 'alphasrc', 'scale_vaapi', 'deinterlace_vaapi', 'tonemap_vaapi', 'procamp_vaapi', 'transpose_vaapi', 'hwupload_vaapi');
}

function videotoolboxSurfaces(caps: VideoCapabilities, version?: string | null) {
  return encoderVersionAtLeast(version, 7, 0, 1)
    && allFilters(caps, 'yadif_videotoolbox', 'overlay_videotoolbox', 'tonemap_videotoolbox', 'scale_vt');
}

export const videotoolboxPreferredPipeline = (caps: VideoCapabilities, version?: string | null) => supports(caps, 'hwaccels', 'videotoolbox')
  && allFilters(caps, 'alphasrc') && videotoolboxSurfaces(caps, version);

export function toneMappingCapabilities(type: string | undefined, caps: VideoCapabilities) {
  const openCl = openclAvailable(caps) && allFilters(caps, 'tonemap_opencl');
  const hardware = type === 'nvenc' ? cudaAvailable(caps) && allFilters(caps, 'tonemap_cuda')
    : type === 'videotoolbox' ? videotoolboxPreferredPipeline(caps, caps.version)
    : type === 'rkmpp' ? rkmppPreferredPipeline(caps) && openCl
    : (type === 'qsv' || type === 'amf' || type === 'vaapi') && openCl;
  return { software: allFilters(caps, 'tonemapx'), hardware, openCl };
}

export function videoEncoder(value: unknown, videoType: string | number | null | undefined, options: HardwareEncodingOptions = {}, caps: VideoCapabilities = {}) {
  const codec = canonicalCodec(value) || 'copy', type = options.HardwareAccelerationType;
  if (videoType === 'VideoFile' && options.EnableHardwareEncoding && type && hardwareTypes.has(type)) {
    const mjpegAvailable = codec === 'mjpeg' && ['qsv', 'vaapi', 'videotoolbox', 'rkmpp'].includes(type)
      && (type !== 'vaapi' || caps.vaapiDriver === 'iHD');
    const candidate = codec + '_' + type;
    if ((mjpegAvailable || softwareEncoders.has(codec)) && supports(caps, 'encoders', candidate)) return candidate;
  }
  return softwareEncoders.get(codec) ?? codec;
}

export function fixedHardwareSize(video: VideoStream, request: VideoDimensions) {
  const width = request.Width ?? video.Width;
  const height = request.Height ?? video.Height;
  if (width == null || height == null || !(width > 0) || !(height > 0)) return {};
  const maxWidth = Math.min(request.MaxWidth ?? width, 4096);
  const maxHeight = Math.min(request.MaxHeight ?? height, 4096);
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return { width: 2 * Math.trunc(Math.round(width * scale) / 2), height: 2 * Math.trunc(Math.round(height * scale) / 2) };
}

export function supportsScaling(video: VideoStream, request: VideoDimensions, maxRatio: number) {
  const size = fixedHardwareSize(video, request);
  return [[size.width, video.Width], [size.height, video.Height]].every(([out, input]) => {
    const ratio = Number(out) / Number(input);
    return ratio >= 1 / maxRatio && ratio <= maxRatio;
  });
}

export function videoBitDepth(video: VideoStream) {
  const pixel = lower(video.PixelFormat);
  return video.BitDepth ?? (/^yuv(?:420|422|444)p(10|12)le$/u.exec(pixel) ? Number(pixel.slice(-4, -2)) : 8);
}

export function videoDecoder(video: VideoStream | null | undefined, videoType: string | number | null | undefined, outputCodec: string,
  request: VideoDimensions, options: HardwareEncodingOptions, caps: VideoCapabilities = {}, host: HardwareHost = {}): VideoDecoderPlan {
  const empty: VideoDecoderPlan = { args: [], surface: undefined, accelerator: undefined };
  const type = options.HardwareAccelerationType;
  if (!video?.Codec || !fileTypes.has(videoType ?? '') || outputCodec === 'copy' || !type || !hardwareTypes.has(type)) return empty;
  const platform = host.platform ?? process.platform;
  const linux = platform === 'linux', windows = platform === 'win32', mac = platform === 'darwin';
  const appleSilicon = (host.architecture ?? machine()) === 'arm64';
  // Darwin 23.6 is the kernel shipped with macOS 14.6.
  const osRelease = host.osRelease ?? release();
  const hi10p = type === 'rkmpp' || type === 'videotoolbox' && appleSilicon && encoderVersionAtLeast(osRelease, 23, 6);
  const codec = canonicalCodec(video.Codec), pixel = lower(video.PixelFormat), profile = lower(video.Profile);
  const bitDepth = videoBitDepth(video);
  if (codec === 'h264' && (bitDepth === 10 && !hi10p
    || /4:2:2|4:4:4/u.test(profile) && !(type === 'videotoolbox' && appleSilicon))) return empty;
  if (!options.HardwareDecodingCodecs?.some(name => lower(name) === codec)) return empty;

  const yuv8 = ['yuv420p', 'yuvj420p'].includes(pixel);
  const yuv10 = pixel === 'yuv420p10le';
  const yuv12 = pixel === 'yuv420p12le';
  const expanded = /^(?:yuv422p|yuv444p)(?:(?:10|12)le)?$/u.test(pixel);
  const common8 = ['h264', 'vc1', 'mpeg2video', 'vp8'].includes(codec);
  const common10 = codec === 'vp9' || codec === 'av1';
  const version = host.version ?? caps.version ?? null;
  const legacyExplicitAv1 = codec === 'av1' && version != null && !encoderVersionAtLeast(version, 6);
  const formatChange = video.Rotation && encoderVersionAtLeast(version, 6);
  const vaapi = linux && codec !== 'mpeg4' && supports(caps, 'hwaccels', 'vaapi');
  const d3d11 = windows && supports(caps, 'hwaccels', 'd3d11va');
  const opencl = openclAvailable(caps);
  const alpha = allFilters(caps, 'alphasrc');
  const cuda = (linux || windows) && cudaAvailable(caps);
  let accelerator: VideoAccelerator | undefined, surface: HardwareSurface | undefined;
  let explicitDecoder: string | undefined, afbc: boolean | undefined;
  const rest: string[] = [];
  const rext = codec === 'hevc' && (profile === 'rext' || yuv12 || expanded);
  const tenBitBlocked = codec === 'hevc' && bitDepth === 10 && options.EnableDecodingColorDepth10Hevc === false
    || codec === 'vp9' && bitDepth === 10 && options.EnableDecodingColorDepth10Vp9 === false;
  const hwaccelAllowed = type === 'videotoolbox' || (rext
    ? (bitDepth > 10 || options.EnableDecodingColorDepth10HevcRext) && (bitDepth !== 12 || options.EnableDecodingColorDepth12HevcRext)
      && (type !== 'vaapi' || caps.vaapiDriver === 'iHD')
    : !tenBitBlocked);
  if (type === 'qsv' && (linux || windows)
    && (common8 && yuv8 || common10 && (yuv8 || yuv10) || codec === 'hevc' && (yuv8 || yuv10 || yuv12 || expanded))) {
    const qsv = supports(caps, 'hwaccels', 'qsv');
    const native = options.PreferSystemNativeHwDecoder !== false;
    const keepSurfaces = qsvPreferredPipeline(video, caps, platform);
    if (hwaccelAllowed) {
      accelerator = native ? (vaapi ? 'vaapi' : d3d11 ? 'd3d11va' : undefined) : qsv ? 'qsv' : undefined;
      if (keepSurfaces && accelerator) surface = accelerator === 'd3d11va' ? 'd3d11' : accelerator;
    }
    if (!native && !tenBitBlocked) explicitDecoder = (codec === 'mpeg2video' ? 'mpeg2' : codec) + '_qsv';
  }
  if (type === 'nvenc' && (linux || windows)
    && ((common8 || codec === 'mpeg4') && yuv8 || common10 && (yuv8 || yuv10)
      || codec === 'hevc' && (yuv8 || yuv10 || yuv12 || /^yuv444p/u.test(pixel)))) {
    const enhanced = options.EnableEnhancedNvdecDecoder !== false;
    if (cuda && hwaccelAllowed) {
      accelerator = 'cuda';
      if (alpha) surface = 'cuda';
      if (enhanced) {
        if (encoderVersionAtLeast(version, 6)) rest.push('-hwaccel_flags', '+unsafe_output');
        rest.push('-threads', '1');
        if (legacyExplicitAv1) rest.push('-c:v', 'av1');
      }
    }
    if (!enhanced && !tenBitBlocked) explicitDecoder = (codec === 'mpeg2video' ? 'mpeg2' : codec) + '_cuvid';
  }
  if (type === 'amf' && d3d11 && hwaccelAllowed
    && (yuv8 && common8 && codec !== 'vp8' || (yuv8 || yuv10) && (codec === 'hevc' || common10))) {
    accelerator = 'd3d11va';
    if (opencl && alpha) surface = 'd3d11';
  }
  if (type === 'vaapi' && vaapi && hwaccelAllowed
    && (common8 && yuv8 || common10 && (yuv8 || yuv10) || codec === 'hevc' && (yuv8 || yuv10 || yuv12 || expanded))) {
    accelerator = 'vaapi';
    if (vaapiPreferredPipeline(video, caps, platform)) surface = 'vaapi';
  }
  if (type === 'videotoolbox' && mac && supports(caps, 'hwaccels', 'videotoolbox')
    && (codec === 'vp8' && yuv8 || ['h264', 'vp9'].includes(codec) && (yuv8 || yuv10)
      || codec === 'hevc' && (yuv8 || yuv10 || yuv12 || expanded)
      || codec === 'av1' && caps.videotoolboxAv1 && (yuv8 || yuv10 || yuv12))) {
    accelerator = 'videotoolbox';
    if (videotoolboxSurfaces(caps, version)) surface = 'videotoolbox_vld';
  }
  if (type === 'rkmpp' && linux && hwaccelAllowed && rkmppAvailable(caps) && supportsScaling(video, request, 16)) {
    const keepSurfaces = rkmppPreferredPipeline(caps);
    const modernCodec = ['h264', 'hevc', 'vp9', 'av1'].includes(codec);
    if (modernCodec && (yuv8 || yuv10 && keepSurfaces) || yuv8 && ['mpeg1video', 'mpeg2video', 'mpeg4', 'vp8'].includes(codec)) {
      accelerator = 'rkmpp';
      if (keepSurfaces) surface = 'drm_prime';
      afbc = keepSurfaces && modernCodec && codec !== 'av1' && supportsScaling(video, request, 8);
    }
  }

  const args = [];
  if (accelerator) {
    args.push('-hwaccel', accelerator);
    if (surface) args.push('-hwaccel_output_format', surface);
    if (surface || accelerator === 'videotoolbox') {
      args.push('-noautorotate');
      if (formatChange) args.push('-display_rotation', '0');
    }
    if (['vaapi', 'd3d11va'].includes(accelerator)) {
      if (codec === 'h264' && profile === 'baseline') args.push('-hwaccel_flags', '+allow_profile_mismatch');
      if (accelerator === 'd3d11va') args.push('-threads', '2');
      if (legacyExplicitAv1) args.push('-c:v', 'av1');
    }
    args.push(...rest);
    if (afbc) args.push('-afbc', 'rga');
  }
  if (explicitDecoder && supports(caps, 'decoders', explicitDecoder)) args.push('-c:v', explicitDecoder);
  return { args, surface, accelerator };
}

export function videoHardware(video: VideoStream, videoType: string | number | null | undefined, outputCodec: string,
  request: VideoDimensions, options: HardwareEncodingOptions, caps: VideoCapabilities = {}, host: HardwareHost = {}): VideoHardwarePlan {
  const encoder = videoEncoder(outputCodec, videoType, options, caps);
  const decoder = videoDecoder(video, videoType, outputCodec, request, options, caps, host);
  const empty: VideoHardwarePlan = { encoder, decoder, inputArgs: [], environment: undefined };
  if (encoder === 'copy') return empty;
  const platform = host.platform ?? process.platform;
  const linux = platform === 'linux', windows = platform === 'win32';
  const type = options.HardwareAccelerationType;
  const available = (accelerator: string) => supports(caps, 'hwaccels', accelerator);
  const encoding = encoder.endsWith('_' + type);
  const retained = decoder.args.length > 0;
  const args = [];
  const device = host.deviceExists ?? existsSync;
  let environment: NodeJS.ProcessEnv | undefined;
  if (type === 'nvenc') {
    if (!(linux || windows) || !cudaAvailable(caps) || !retained && !encoding) return empty;
    args.push(...deviceArg('cuda=cu:0'), '-filter_hw_device', 'cu');
  }
  if (type === 'videotoolbox') {
    if (platform !== 'darwin' || !available('videotoolbox') || !retained && !encoding) return empty;
    args.push(...deviceArg('videotoolbox=vt'));
  }
  if (type === 'amf') {
    if (!windows || !available('d3d11va') || !retained && !encoding) return empty;
    args.push(...deviceArg('d3d11va=dx11:,vendor=0x1002'));
    if (openclAvailable(caps)) args.push(...deviceArg('opencl=ocl@dx11'), '-filter_hw_device', 'ocl');
  }
  if (type === 'qsv') {
    if (!(linux || windows) || !available('qsv') || !retained && !encoding) return empty;
    if (linux) {
      const input = options.QsvDevice && !/[,=:\0]/u.test(options.QsvDevice) && device(options.QsvDevice) ? options.QsvDevice
        : encoderVersionAtLeast(host.version ?? caps.version ?? null, 7, 0, 1) ? ',vendor_id=0x8086' : ',kernel_driver=i915';
      args.push(...deviceArg('vaapi=va:' + input + ',driver=iHD'), ...deviceArg('qsv=qs@va'));
    } else {
      const value = /^[-+]?\d+$/u.test(options.QsvDevice?.trim() ?? '') ? Number(options.QsvDevice) : undefined;
      const adapter = value == null || value < -2147483648 || value > 2147483647 ? ',vendor=0x8086' : String(Math.max(0, value));
      args.push(...deviceArg('d3d11va=dx11:' + adapter), ...deviceArg('qsv=qs@dx11'));
    }
    let filterDevice = 'qs';
    if ((available('vaapi') || available('d3d11va')) && openclAvailable(caps) && hardwareTonemapAvailable(video, options, decoder)) {
      args.push(...deviceArg('opencl=ocl@' + (linux ? 'va' : 'dx11')));
      if (!retained) filterDevice = 'ocl';
    }
    args.push('-filter_hw_device', filterDevice);
  }
  if (type === 'vaapi') {
    if (!linux || !available('vaapi') || !retained && !encoding) return empty;
    const safeDevice = options.VaapiDevice && !/[,=:\0]/u.test(options.VaapiDevice) && device(options.VaapiDevice) ? options.VaapiDevice : '';
    const input = safeDevice;
    const opencl = openclAvailable(caps) && hardwareTonemapAvailable(video, options, decoder, host.version ?? caps.version);
    if (caps.vaapiDriver === 'iHD' || caps.vaapiDriver === 'i965') {
      args.push(...deviceArg('vaapi=va:' + input + ',driver=' + caps.vaapiDriver));
      if (caps.vaapiDriver === 'i965') environment = { LIBVA_DRIVER_NAME: 'i965', LIBVA_DRIVER_NAME_JELLYFIN: 'i965' };
      if (opencl && decoder.accelerator !== 'vaapi') args.push(...deviceArg('opencl=ocl@va'), '-filter_hw_device', 'ocl');
    } else if (caps.vaapiDriver === 'amd') {
      environment = { AMD_DEBUG: 'noefc' };
      const vulkan = available('vulkan') && allFilters(caps, 'libplacebo', 'scale_vulkan', 'transpose_vulkan', 'flip_vulkan')
        && allOptions(caps, 'OverlayVulkanFrameSync') && caps.vaapiVulkanInterop
        && encoderVersionAtLeast(host.osRelease ?? release(), 5, 15);
      if (vulkan) {
        args.push(...deviceArg('drm=dr:' + (safeDevice || '/dev/dri/renderD128')),
          ...deviceArg('vaapi=va@dr'), ...deviceArg('vulkan=vk@dr'), '-filter_hw_device', 'vk');
      } else {
        args.push(...deviceArg('vaapi=va' + (input ? ':' + input : '')));
        if (opencl) args.push(...deviceArg('opencl=ocl:.0,device_vendor=Advanced Micro Devices'));
        args.push('-filter_hw_device', opencl ? 'ocl' : 'va');
      }
    } else {
      args.push(...deviceArg('vaapi=va' + (input ? ':' + input : '')));
      if (opencl) args.push(...deviceArg('opencl=ocl:0.0'), '-filter_hw_device', 'ocl');
      else args.push('-filter_hw_device', 'va');
    }
  }
  if (type === 'rkmpp') {
    if (!linux || !available('rkmpp') || !retained && !encoding) return empty;
    args.push(...deviceArg('rkmpp=rk'));
    if (!retained && openclAvailable(caps) && hardwareTonemapAvailable(video, options, decoder, host.version ?? caps.version)) {
      args.push(...deviceArg('opencl=ocl@rk'), '-filter_hw_device', 'ocl');
    }
  }
  return { encoder, decoder, inputArgs: [...args, ...decoder.args], environment };
}
