import { fixtureField, fixtureNumber } from '../helpers/required-fixture.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { machine, release } from 'node:os';
import path from 'node:path';
import { defaultConfiguration, parseConfigurationXml } from '../../src/core/configuration-xml.js';
import { discoverMediaCapabilities } from '../../src/media-execution/capabilities.js';
import { captureMediaProcess } from '../../src/media-execution/process.js';
import { videoHardware, type VideoCapabilities, type VideoStream } from '../../src/media-execution/video-hardware.js';
import { videoArguments, videoStreamPlan, type VideoEncodingOptions, type VideoStreamRequest } from '../../src/media-execution/video.js';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationExecutable, validationOutputRoot } from '../../tools/validation/paths.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const enabled = Boolean(process.env.MEDIAMANAGER_JELLYFIN_DLL);
const defaultVideo = { Type: 'Video', Index: 0, Codec: 'h264', PixelFormat: 'yuv420p', BitDepth: 8, Width: 1920, Height: 1080, Profile: 'Main' };
const filters = ['alphasrc', 'scale_cuda', 'yadif_cuda', 'tonemap_cuda', 'overlay_cuda', 'hwupload_cuda',
  'scale_opencl', 'overlay_opencl', 'tonemap_opencl', 'scale_vaapi', 'deinterlace_vaapi', 'tonemap_vaapi', 'procamp_vaapi',
  'transpose_vaapi', 'hwupload_vaapi', 'scale_rkrga', 'vpp_rkrga', 'overlay_rkrga',
  'yadif_videotoolbox', 'overlay_videotoolbox', 'tonemap_videotoolbox', 'scale_vt'];
const capabilities = {
  Encoders: ['libx264', 'libx265', 'libsvtav1', 'h264_nvenc', 'h264_qsv', 'h264_vaapi', 'h264_amf',
    'h264_videotoolbox', 'h264_rkmpp', 'h264_v4l2m2m', 'hevc_vaapi', 'mjpeg_vaapi'],
  Decoders: ['h264_cuvid', 'h264_qsv', 'hevc_qsv'], Filters: filters,
  Hwaccels: ['cuda', 'vaapi', 'drm', 'qsv', 'opencl', 'd3d11va', 'videotoolbox', 'rkmpp'],
  FilterOptions: { ScaleCudaFormat: true, TonemapCudaName: true, TonemapOpenclBt2390: true, OverlayOpenclFrameSync: true, OverlayVaapiFrameSync: true },
  VaapiDriver: 'iHD', VaapiVulkanInterop: false, VideotoolboxAv1: true, Version: '8.1.3',
};
const hdr10 = { Codec: 'hevc', Profile: 'Main 10', BitDepth: 10, PixelFormat: 'yuv420p10le',
  ColorPrimaries: 'bt2020', ColorSpace: 'bt2020nc', ColorTransfer: 'smpte2084' };

test('hardware quantization follows the codec and encoder version independently of rate control', () => {
  const command = (encoder: string, version: string | null, bitrate = 0, hls = false) =>
    videoArguments({ encoder, codec: encoder.split('_')[0], bitrate }, { version, hls, segmentLength: 3 }).slice(2);
  const header = ['-header_insertion_mode', 'gop'];
  for (const hls of [false, true]) {
    const args = (encoder: string) => command(encoder, '8.1.3', 0, hls);
    assert.deepEqual(args('h264_amf'), ['-quality', 'speed', '-vbaq', '1']);
    assert.deepEqual(args('hevc_amf'), ['-quality', 'speed', '-vbaq', '1', ...header, '-gops_per_idr', '1']);
    assert.deepEqual(args('av1_amf'), ['-quality', 'speed', '-aq_mode', 'caq', ...header]);
    assert.deepEqual(args('h264_nvenc'), ['-preset', 'p1']);
    for (const codec of ['hevc', 'av1'])
      assert.deepEqual(args(codec + '_nvenc'), ['-preset', 'p1', '-spatial-aq', '1', '-aq-strength', '15']);
    for (const codec of ['h264', 'hevc']) {
      assert.deepEqual(args(codec + '_qsv'), ['-preset', 'veryfast', '-mbbrc', '1']);
      assert.equal(command(codec + '_qsv', '8.1.3', 2000000, hls).filter(arg => arg === '-mbbrc').length, 1);
    }
    assert.deepEqual(args('av1_qsv'), ['-preset', 'veryfast']);
  }
  for (const version of [null, '7.0.2'])
    assert.deepEqual(command('av1_amf', version), ['-quality', 'speed', ...header]);
  assert.deepEqual(command('av1_amf', '7.1'), ['-quality', 'speed', '-aq_mode', 'caq', ...header]);
  assert.deepEqual(command('h264_amf', '8.1.3', 3236780, true), ['-quality', 'speed', '-vbaq', '1',
    '-rc', 'cbr', '-qmin', '0', '-qmax', '32', '-b:v', '3236780', '-maxrate', '3236780', '-bufsize', '6473560']);
});

test('Intel low-power flags apply only to the configured output codec and supported hardware encoder', () => {
  for (const codec of ['h264', 'hevc']) {
    for (const [type, vaapiDriver, intel] of [['qsv', null, true], ['vaapi', 'iHD', true], ['vaapi', 'i965', true],
      ['vaapi', 'amd', false], ['vaapi', null, false], ['nvenc', null, false]] as const) {
      for (const enabledCodec of [codec, codec === 'h264' ? 'hevc' : 'h264', 'none']) {
        const encoder = codec + '_' + type;
        const configuration = { ...defaultConfiguration('encoding'), HardwareAccelerationType: type, EnableHardwareEncoding: true,
          AllowHevcEncoding: true, EnableIntelLowPowerH264HwEncoder: enabledCodec === 'h264',
          EnableIntelLowPowerHevcHwEncoder: enabledCodec === 'hevc' };
        const plan = videoStreamPlan({ ...defaultVideo, Codec: 'vp9' }, { VideoType: 'VideoFile' },
          { VideoCodec: codec }, [codec], { configuration, capabilities: { vaapiDriver, encoders: [encoder] } });
        assert.ok(plan);
        assert.equal(plan.encoder, encoder);
        const args = videoArguments(plan), index = args.indexOf('-low_power');
        assert.equal(index >= 0, intel && enabledCodec === codec);
        if (index >= 0) assert.equal(args[index + 1], '1');
      }
    }
  }
});
type NativeVideoCapabilities = {
  [Field in keyof VideoCapabilities as Capitalize<Field>]: VideoCapabilities[Field];
};
interface HardwareControls {
  options?: VideoEncodingOptions;
  video?: VideoStream;
  caps?: NativeVideoCapabilities;
  output?: string;
  videoType?: string;
  request?: VideoStreamRequest;
}
interface HardwareCase {
  Name: string;
  Video: VideoStream;
  VideoType: string;
  OutputCodec: string;
  Request: VideoStreamRequest;
  Options: VideoEncodingOptions;
  Capabilities: NativeVideoCapabilities;
  FilterSelection?: boolean;
}
const scope = (name: string, type: string, {
  options, video, caps, output = 'h264', videoType = 'VideoFile', request = { MaxWidth: 960 }
}: HardwareControls = {}): HardwareCase => ({
  Name: name, Video: { ...defaultVideo, ...video }, VideoType: videoType, OutputCodec: output, Request: request,
  Options: { HardwareAccelerationType: type, HardwareDecodingCodecs: ['h264', 'hevc', 'vc1', 'vp9', 'av1'], ...options },
  Capabilities: { ...capabilities, ...caps },
});

test('the real FFmpeg listing and host encode probes distinguish tool support from usable hardware', { timeout: 90000 }, async t => {
  const executable = validationExecutable('ffmpeg');
  const tools = await discoverMediaCapabilities(executable, { signal: t.signal, onError: error => { throw error; } });
  for (const filter of ['scale', 'format', 'subtitles']) assert.ok(tools.filters.includes(filter), filter);
  const platform = process.platform;
  const windows = platform === 'win32', linux = platform === 'linux';
  const init = <Value>(value: Value) => ['-init_hw_device', value];
  const adapters = [
    ...(windows || linux ? [
      { name: 'nvenc', input: init('cuda=cu:0'), output: [] },
      { name: 'qsv', input: [...init(windows ? 'd3d11va=dx11:,vendor=0x8086' : 'vaapi=va:,vendor_id=0x8086,driver=iHD'),
        ...init('qsv=qs@' + (windows ? 'dx11' : 'va')), '-filter_hw_device', 'qs'], output: ['-vf', 'format=nv12,hwupload=extra_hw_frames=16'] },
    ] : []),
    ...(windows ? [{ name: 'amf', input: init('d3d11va=dx11:,vendor=0x1002'), output: [] }] : []),
    ...(linux ? [{ name: 'vaapi', input: [...init('vaapi=va'), '-filter_hw_device', 'va'], output: ['-vf', 'format=nv12,hwupload'] },
      { name: 'rkmpp', input: init('rkmpp=rk'), output: ['-pix_fmt', 'nv12'] }, { name: 'v4l2m2m', input: [], output: [] }] : []),
    ...(platform === 'darwin' ? [{ name: 'videotoolbox', input: init('videotoolbox=vt'), output: ['-allow_sw', '0'] }] : []),
  ];
  const probes: Array<{ name: string; encoder: string; installed: boolean; exitCode?: null | number; terminationSignal?: null | string; bytes?: number }> = [];
  for (const { name, input, output } of adapters) {
    const encoder = `h264_${name}`;
    if (!tools.encoders.includes(encoder)) { probes.push({ name, encoder, installed: false }); continue; }
    const { stdout, exitCode, signal: terminationSignal } = await captureMediaProcess(executable, ['-nostdin', '-hide_banner', '-loglevel', 'error',
      ...input, '-f', 'lavfi', '-i', 'testsrc2=size=360x240:rate=24', ...output, '-frames:v', '2', '-c:v', encoder,
      '-f', 'h264', 'pipe:1'], { signal: t.signal, timeoutMs: 15000, maxOutputBytes: 4 * 1024 * 1024 });
    assert.ok(Number.isInteger(exitCode) || terminationSignal, name);
    if (exitCode === 0) assert.ok(stdout.length > 4 && stdout.readUInt32BE() === 1, name + ' produced H.264');
    probes.push({ name, encoder, installed: true, exitCode, terminationSignal, bytes: stdout.length });
  }
  const root = path.join(validationOutputRoot(), 'video-hardware-host-' + randomUUID());
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'host-encode-probes.json'), JSON.stringify({ platform, architecture: machine(), release: release(), probes }, null, 2));
});

test('the designated EncodingHelper selects hardware encode, decode, device and filter stages', { skip: !enabled, timeout: 180000 }, async () => {
  const numeric = parseConfigurationXml(Buffer.from('<EncodingOptions><TonemappingParam>NaN</TonemappingParam>'
    + '<TonemappingPeak>1E+17</TonemappingPeak><TonemappingDesat>1E-05</TonemappingDesat></EncodingOptions>'), 'encoding');
  const numericToneMap = { EnableTonemapping: true, TonemappingParam: fixtureNumber(numeric, 'TonemappingParam'),
    TonemappingPeak: fixtureNumber(numeric, 'TonemappingPeak'), TonemappingDesat: fixtureNumber(numeric, 'TonemappingDesat') };
  assert.ok(Number.isNaN(numericToneMap.TonemappingParam));
  const cases = ['none', 'nvenc', 'qsv', 'amf', 'vaapi', 'videotoolbox', 'rkmpp', 'v4l2m2m'].flatMap(type => [
    scope(type + '-copy', type, { output: 'copy' }),
    scope(type + '-resize', type),
    scope(type + '-software-encoder', type, { options: { EnableHardwareEncoding: false } }),
    scope(type + '-software-decoder', type, { options: { HardwareDecodingCodecs: [] } }),
    scope(type + '-dvd', type, { videoType: 'Dvd' }),
  ]);
  cases.push(scope('nvenc-h264-high10', 'nvenc', { video: { Profile: 'High 10', BitDepth: 10, PixelFormat: 'yuv420p10le' } }),
    scope('nvenc-legacy-cuvid', 'nvenc', { options: { EnableEnhancedNvdecDecoder: false } }),
    scope('nvenc-filter-unavailable', 'nvenc', { caps: { FilterOptions: {} } }),
    scope('qsv-explicit-decoder', 'qsv', { options: { PreferSystemNativeHwDecoder: false, QsvDevice: '1' } }),
    scope('vaapi-restricted-filter-chain', 'vaapi', { caps: { FilterOptions: {}, VaapiDriver: 'i965' } }),
    scope('vaapi-amd', 'vaapi', { caps: { VaapiDriver: 'amd' } }),
    scope('vt-av1-supported', 'videotoolbox', { video: { Codec: 'av1', BitDepth: 10, PixelFormat: 'yuv420p10le' } }),
    scope('vt-av1-unavailable', 'videotoolbox', { video: { Codec: 'av1', BitDepth: 10, PixelFormat: 'yuv420p10le' }, caps: { VideotoolboxAv1: false } }),
    scope('rkmpp-scale-limit', 'rkmpp', { request: { MaxWidth: 64 } }),
    scope('rkmpp-ten-bit', 'rkmpp', { video: { BitDepth: 10, PixelFormat: 'yuv420p10le' } }),
    scope('encoder-absent', 'qsv', { output: 'av1' }));
  cases.push({ ...scope('software-numeric-tonemap', 'none', { video: hdr10, options: numericToneMap,
    caps: { Filters: [...filters, 'tonemapx'] }, request: { MaxWidth: 960, VideoBitRate: 8000000, AllowVideoStreamCopy: false } }), FilterSelection: true });
  if (['win32', 'linux'].includes(process.platform)) {
    for (const [name, changes] of [
      ['native-surface', {}], ['download', { options: { EnableHardwareEncoding: false } }],
      ['explicit-decoder', { options: { PreferSystemNativeHwDecoder: false } }],
      ['software-input', { options: { HardwareDecodingCodecs: [] } }],
      ['copy-back', { caps: { FilterOptions: {} } }],
      ['rotation', { video: { Rotation: 90 } }],
      ['deinterlace', { video: { IsInterlaced: true },
        request: { DeInterlace: true }, options: { DeinterlaceDoubleRate: true } }],
      ['deinterlace-double', { video: { IsInterlaced: true, AverageFrameRate: 25 },
        request: { DeInterlace: true }, options: { DeinterlaceDoubleRate: true } }],
      ['hdr-vpp', { video: hdr10, options: { EnableVppTonemapping: true } }],
      ['hdr-vpp-direct', { video: hdr10, options: { EnableVppTonemapping: true, VppTonemappingBrightness: 0 } }],
      ['hdr-opencl', { video: hdr10, options: { EnableTonemapping: true } }],
      ['numeric-tonemap', { video: hdr10, options: numericToneMap }],
      ['hdr-opencl-upload', { video: hdr10, options: { EnableTonemapping: true, HardwareDecodingCodecs: [] } }],
    ] satisfies [string, HardwareControls][]) {
      cases.push({ ...scope('qsv-filter-' + name, 'qsv', { ...changes, request: {
        MaxWidth: 960, VideoBitRate: 8000000, AllowVideoStreamCopy: false, ...fixtureField(changes, "request"),
      } }), FilterSelection: true });
    }
    if (process.platform === 'linux') for (const [name, changes] of [
      ['single-pass', {}], ['two-pass', { request: { MaxWidth: 160 } }],
      ['rotation', { video: { Rotation: -90 } }], ['readback', { options: { EnableHardwareEncoding: false } }],
      ['software-input', { options: { HardwareDecodingCodecs: [] } }],
      ['hdr-opencl', { video: hdr10, options: { EnableTonemapping: true } }],
      ['hdr-upload', { video: hdr10, options: { EnableTonemapping: true, HardwareDecodingCodecs: [] } }],
    ] satisfies [string, HardwareControls][]) {
      cases.push({ ...scope('rkmpp-filter-' + name, 'rkmpp', { ...changes, request: {
        MaxWidth: 960, VideoBitRate: 8000000, AllowVideoStreamCopy: false, ...fixtureField(changes, "request"),
      } }), FilterSelection: true });
    }
  }
  if (process.platform === 'linux') {
    const amdVulkan = { VaapiDriver: 'amd', VaapiVulkanInterop: true, VaapiVulkanModifier: true,
      Hwaccels: [...capabilities.Hwaccels, 'vulkan'],
      Filters: [...filters, 'scale_vulkan', 'libplacebo', 'transpose_vulkan', 'flip_vulkan'],
      FilterOptions: { ...capabilities.FilterOptions, OverlayVulkanFrameSync: true } };
    for (const [name, changes] of [
      ['retained', {}], ['download', { options: { EnableHardwareEncoding: false } }],
      ['upload', { options: { HardwareDecodingCodecs: [] } }], ['rotation', { video: { Rotation: 90 } }],
      ['fallback', { caps: { FilterOptions: {} } }],
      ['vpp', { video: hdr10, options: { EnableVppTonemapping: true } }],
      ['opencl', { video: hdr10, options: { EnableTonemapping: true } }],
      ['opencl-upload', { video: hdr10, options: { EnableTonemapping: true, HardwareDecodingCodecs: [] } }],
      ['i965-opencl', { video: hdr10, options: { EnableTonemapping: true }, caps: { VaapiDriver: 'i965' } }],
      ['amd-opencl', { video: hdr10, options: { EnableTonemapping: true }, caps: { VaapiDriver: 'amd' } }],
      ['amd-vulkan', { video: hdr10, options: { EnableTonemapping: true }, caps: amdVulkan }],
      ['amd-vulkan-intermediate', { video: { ...hdr10, Rotation: -90 }, options: { EnableTonemapping: true },
        caps: { ...amdVulkan, VaapiVulkanModifier: false } }],
    ] satisfies [string, HardwareControls][]) {
      cases.push({ ...scope('vaapi-filter-' + name, 'vaapi', { ...changes, request: {
        MaxWidth: 960, VideoBitRate: 8000000, AllowVideoStreamCopy: false,
      } }), FilterSelection: true });
    }
  }
  if (process.platform === 'darwin') for (const [name, changes] of [
    ['retained', {}], ['download', { options: { EnableHardwareEncoding: false } }],
    ['upload', { options: { HardwareDecodingCodecs: [] } }],
    ['rotation', { video: { Rotation: 90 }, caps: { Filters: [...filters, 'transpose_vt'] } }],
    ['hdr-vt', { video: hdr10, options: { EnableVideoToolboxTonemapping: true } }],
    ['hdr-metal', { video: hdr10, options: { EnableTonemapping: true } }],
  ] satisfies [string, HardwareControls][]) {
    cases.push({ ...scope('videotoolbox-filter-' + name, 'videotoolbox', { ...changes, request: {
      MaxWidth: 960, VideoBitRate: 8000000, AllowVideoStreamCopy: false,
    } }), FilterSelection: true });
  }
  const root = path.join(validationOutputRoot(), 'video-hardware-' + randomUUID());
  await mkdir(root, { recursive: true });
  const input = path.join(root, 'input.json');
  await writeFile(input, JSON.stringify(cases, (_key, value) => Number.isNaN(value) ? 'NaN' : value, 2));
  await recordOracle({ project: 'tests/playback/fixtures/video-hardware/Oracle.csproj', output: path.join(root, 'native'),
    args: [input, '{output}/selection.json'] });
  const rows = JSON.parse(await readFile(path.join(root, 'native/selection.json'), 'utf8'));
  const observed = cases.map(row => {
    const caps: VideoCapabilities = Object.fromEntries(Object.entries(row.Capabilities).map(([key, value]) => [key[0].toLowerCase() + key.slice(1), value] as const));
    const options = { ...defaultConfiguration('encoding'), ...row.Options };
    const selection = videoHardware(row.Video, row.VideoType, row.OutputCodec, row.Request, options, caps,
      { platform: process.platform, architecture: machine(), osRelease: release() });
    const plan = row.FilterSelection && videoStreamPlan(row.Video, { VideoType: row.VideoType },
      { ...row.Request, VideoCodec: row.OutputCodec }, [row.OutputCodec], { configuration: options, capabilities: caps, version: caps.version });
    return { Name: row.Name, Encoder: selection.encoder, Decoder: selection.decoder.args, Input: selection.inputArgs, Filters: plan ? plan.filters : null };
  });
  await writeFile(path.join(root, 'node-selection.json'), JSON.stringify(observed, null, 2));
  for (const row of observed.filter(row => row.Name.endsWith('numeric-tonemap'))) {
    const filter = row.Filters?.find(value => value.includes('param=NaN'));
    assert.ok(filter?.includes('peak=1E+17') && filter.includes('desat=1E-05'), row.Name);
  }
  const split = (value: string) => (value.match(/(?:[^\s"]+|"[^"]*")+/gu) ?? []).map((token: string) => token.replaceAll('"', ''));
  assert.deepEqual(observed, rows.map((row: { Decoder: string; Input: string }) => ({ ...row, Decoder: split(row.Decoder), Input: split(row.Input) })));
});
