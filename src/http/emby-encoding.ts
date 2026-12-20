import type { ConfigurationValues } from '../core/configuration-contract.js';
import { toneMappingCapabilities, videoEncoder, type VideoCapabilities } from '../media-execution/video-hardware.js';
import { videoEncoderPresets } from '../media-execution/video.js';
import { BindingError, HttpResult, queryValue } from './binding.js';
import { namedConfigurationBody } from './named-configuration-binding.js';

const encodingBody = namedConfigurationBody('encoding');
const encodingAliases = new Map([
  ['transcodingtemppath', 'TranscodingTempPath'], ['enablethrottling', 'EnableThrottling'],
  ['downmixaudioboost', 'DownMixAudioBoost'], ['enablesubtitleextraction', 'EnableSubtitleExtraction'],
  ['enablehevcencoding', 'AllowHevcEncoding'],
]);

type Settings = Readonly<ConfigurationValues>;
const software = [
  { codec: 'h264', title: 'H.264 (AVC)', name: 'x264', quality: 'H264Crf', crf: 23, type: 'EncoderParametersH264LibX' },
  { codec: 'hevc', title: 'H.265 (HEVC)', name: 'x265', quality: 'H265Crf', crf: 28, type: 'EncoderParametersH265LibX' },
];
const presets = ['auto', ...videoEncoderPresets.toReversed()];
function accelerationType(settings: Settings) {
  const type = settings.HardwareAccelerationType;
  return typeof type === 'string' && type && type.toLowerCase() !== 'none' ? type : undefined;
}

function record(value: unknown, name = ''): Settings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BindingError(name, 'A settings object is required.');
  return value as Settings;
}

function checkedPatch(current: Settings, patch: ConfigurationValues) {
  const validated = encodingBody.bindBody(patch);
  for (const key of Object.keys(patch)) {
    const value = validated[key];
    if (typeof value === 'number' && !Number.isFinite(value)) throw new BindingError(key, 'The value must be finite.');
    patch[key] = value;
  }
  return { ...current, ...patch };
}

export function videoCodecs(current: Settings, caps: VideoCapabilities) {
  const type = accelerationType(current);
  return software.flatMap(({ codec, title, name }) => {
    const base = { MediaTypeName: title, Direction: 'Encoder', VideoMediaType: codec, CodecKind: 'Video' };
    const framework = videoEncoder(codec, 'VideoFile');
    const hardware = videoEncoder(codec, 'VideoFile', { HardwareAccelerationType: type, EnableHardwareEncoding: true }, caps);
    // A compiled backend alone is not a configured device. Publish only the
    // selected pipeline and use the exact same encoder selection as playback.
    const enabled = current.EnableHardwareEncoding === true;
    return [
      ...caps.encoders?.includes(framework) ? [{
        ...base, Id: 'V-E-' + framework, Name: name, FrameworkCodec: framework, IsHardwareCodec: false,
        IsEnabledByDefault: false, DefaultPriority: 0, SupportsParameters: true,
        SupportedPresets: presets, MinConstantRateFactor: 0, MaxConstantRateFactor: 51,
      }] : [],
      ...hardware !== framework ? [{
        ...base, Id: 'V-E-' + hardware, Name: hardware, FrameworkCodec: hardware, IsHardwareCodec: true,
        IsEnabledByDefault: enabled, DefaultPriority: 20, SupportsParameters: false,
      }] : [],
    ];
  });
}

export function codecDefaults(current: Settings, caps: VideoCapabilities) {
  return videoCodecs(current, caps).filter(row => row.IsHardwareCodec)
    .map(row => ({ CodecId: row.Id, Priority: row.DefaultPriority, IsEnabled: row.IsEnabledByDefault }));
}

export function embyEncodingConfiguration(settings: Settings, caps: VideoCapabilities) {
  return {
    TranscodingTempPath: settings.TranscodingTempPath, EnableThrottling: settings.EnableThrottling,
    EncodingThreadCount: settings.EncodingThreadCount, H264Crf: settings.H264Crf, EnableHardwareEncoding: settings.EnableHardwareEncoding,
    DownMixAudioBoost: settings.DownMixAudioBoost, EnableSubtitleExtraction: settings.EnableSubtitleExtraction,
    EnableHevcEncoding: settings.AllowHevcEncoding, HardwareAccelerationMode: accelerationType(settings) ? 1 : 0,
    CodecConfigurations: codecDefaults(settings, caps), TranscodingMaxWidth: 0, EnableOnTheFlyAttachmentExtraction: true,
  };
}

function advancedEncoding(current: Settings, caps: VideoCapabilities, selection: unknown) {
  const codecs = codecDefaults(current, caps);
  if (!codecs.length || !Array.isArray(selection) || selection.length !== codecs.length) {
    throw new BindingError('CodecConfigurations', 'Select encoders from the configured hardware backend.');
  }
  const enabled = new Set<boolean>();
  for (const { CodecId } of codecs) {
    const entry = selection.find(row => row?.CodecId === CodecId);
    if (typeof entry?.IsEnabled !== 'boolean') throw new BindingError('CodecConfigurations', 'Invalid encoder selection.');
    enabled.add(entry.IsEnabled);
  }
  if (enabled.size !== 1) throw new BindingError('CodecConfigurations', 'This backend uses one hardware encoding switch for all codecs.');
  return enabled.has(true);
}

export function embyEncodingUpdate(current: Settings, body: unknown, caps: VideoCapabilities) {
  // The Web editor always sends a null acceleration type, even when the operator
  // only adjusts audio. Merge its controls into the live native model.
  const patch: ConfigurationValues = {};
  const values = new Map(Object.entries(record(body)).map(([key, value]) => [key.toLowerCase(), value]));
  for (const [key, name] of encodingAliases) {
    if (!values.has(key)) continue;
    const value = values.get(key);
    if (name === 'TranscodingTempPath' && value != null && typeof value !== 'string') {
      throw new BindingError(name, 'Expected a transcoding directory.');
    }
    patch[name] = name === 'DownMixAudioBoost' ? numberSetting(value, name, 0.5, 3, false) : value;
  }
  const mode = values.get('hardwareaccelerationmode');
  if (mode === 0 || mode === '0') {
    if (accelerationType(current)) patch.HardwareAccelerationType = 'none';
  } else if (mode === 2 || mode === '2') {
    patch.EnableHardwareEncoding = advancedEncoding(current, caps, values.get('codecconfigurations'));
  } else if (mode !== undefined && ((mode !== 1 && mode !== '1') || !accelerationType(current))) {
    throw new BindingError('HardwareAccelerationMode', 'Select an available acceleration backend in the server encoding settings.');
  }
  const width = values.get('transcodingmaxwidth');
  if (width != null && width !== 0 && width !== '0') throw new BindingError('TranscodingMaxWidth', 'Use the playback profile to limit video width.');
  if (values.has('enableontheflyattachmentextraction') && values.get('enableontheflyattachmentextraction') !== true) {
    throw new BindingError('EnableOnTheFlyAttachmentExtraction', 'On-demand attachment extraction cannot be disabled separately.');
  }
  return checkedPatch(current, patch);
}

function field(id: string, title: string, kind: string, options: ConfigurationValues = {}) {
  return { Id: id, Name: id.split('.').at(-1), DisplayName: title, EditorType: kind,
    AllowEmpty: false, IsReadOnly: false, IsAdvanced: false, FeatureRequiresPremiere: false, ...options };
}
function group(id: string, title: string, items: ConfigurationValues[]) {
  return field(id, title, 'Group', { EditorItems: items, PropertyConditions: [], PostbackActions: [] });
}
function choices(id: string, title: string, values: readonly string[], options: ConfigurationValues = {}) {
  return field(id, title, 'SelectSingle', {
    SelectOptions: values.map(Value => ({ Value, Name: Value, IsEnabled: true })),
    EmptyItemTitle: '', ShowAsRadio: false, MultiLine: false, ...options,
  });
}
function numeric(id: string, title: string, min: number, max: number, decimals: number, readOnly = false) {
  return field(id, title, 'Numeric', { DecimalPlaces: decimals, MaxValue: max, MinValue: min, IsReadOnly: readOnly });
}
function numberSetting(raw: unknown, key: string, min: number, max: number, integer = true) {
  const value = typeof raw === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) ? Number(raw) : raw;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || integer && !Number.isInteger(value)) {
    throw new BindingError(key, 'The value is outside the supported range.');
  }
  return value;
}

function codecParameters(caps: VideoCapabilities, query: URLSearchParams) {
  const id = queryValue(query, 'CodecId');
  if (queryValue(query, 'ParameterContext')?.toLowerCase() !== 'playback') {
    throw new BindingError('ParameterContext', 'Only the Playback context is supported.');
  }
  const encoder = software.find(({ codec }) => 'V-E-' + videoEncoder(codec, 'VideoFile') === id);
  if (!encoder || !caps.encoders?.includes(videoEncoder(encoder.codec, 'VideoFile'))) {
    throw new HttpResult(404, 'The requested encoder is unavailable.');
  }
  return encoder;
}

export function codecEditor(current: Settings, caps: VideoCapabilities, query: URLSearchParams) {
  const { name, crf, quality, type } = codecParameters(caps, query);
  const defaults = { SupportedPresets: presets, Preset: 'auto', ConstantRateFactor: crf, ThreadCount: 0,
    EditorTitle: name, FeatureRequiresPremiere: false, IsNewItem: false };
  return { TypeName: type, DefaultObject: defaults,
    Object: { ...defaults, Preset: current.EncoderPreset || 'auto', ConstantRateFactor: current[quality] ?? crf,
      ThreadCount: Math.max(0, Number(current.EncodingThreadCount)) },
    EditorRoot: group('ROOT', name, [
      choices('Preset', 'Encoding preset (shared across encoders)', presets, { StaticItemsSourceId: 'SupportedPresets' }),
      numeric('ConstantRateFactor', 'Constant rate factor', 0, 51, 0),
      numeric('ThreadCount', 'Encoding threads (shared, 0 for automatic)', 0, 2147483647, 0),
    ]) };
}

export function updateCodec(current: Settings, caps: VideoCapabilities, query: URLSearchParams, input: unknown) {
  const { quality } = codecParameters(caps, query);
  const body = record(input);
  const patch: ConfigurationValues = {};
  if (Object.hasOwn(body, 'Preset')) {
    if (typeof body.Preset !== 'string' || !presets.includes(body.Preset)) throw new BindingError('Preset', 'Unknown encoding preset.');
    patch.EncoderPreset = body.Preset;
  }
  if (Object.hasOwn(body, 'ConstantRateFactor')) {
    patch[quality] = numberSetting(body.ConstantRateFactor, 'ConstantRateFactor', 0, 51);
  }
  if (Object.hasOwn(body, 'ThreadCount')) {
    const count = numberSetting(body.ThreadCount, 'ThreadCount', 0, 2147483647);
    if (count || Number(current.EncodingThreadCount) > 0) patch.EncodingThreadCount = count;
  }
  return checkedPatch(current, patch);
}

const algorithms = ['Bt2390', 'Reinhard', 'Hable', 'Mobius', 'Clip', 'Linear', 'Gamma', 'None'];
function toneFeatures(current: Settings, caps: VideoCapabilities) {
  const type = accelerationType(current);
  const { software, hardware, openCl } = toneMappingCapabilities(type, caps);
  return { ShowAdvanced: true, IsSoftwareToneMappingAvailable: software,
    IsAnyHardwareToneMappingAvailable: hardware, IsOpenClAvailable: openCl, ShowNvidiaOptions: type === 'nvenc',
    ShowQuickSyncOptions: type === 'qsv', ShowVaapiOptions: type === 'vaapi' };
}

export function toneOptions(current: Settings, caps: VideoCapabilities) {
  const visibility = toneFeatures(current, caps);
  const algorithm = algorithms.find(value => value.toLowerCase() === current.TonemappingAlgorithm);
  return { OptionsVisibility: visibility, EditorTitle: 'Tone mapping', FeatureRequiresPremiere: false, IsNewItem: false,
    EnableSoftwareToneMapping: visibility.IsSoftwareToneMappingAvailable,
    EnableHardwareToneMapping: current.EnableTonemapping === true,
    SoftwareToneMapOptions: { SoftwareToneMapAlgorithm: algorithm ?? current.TonemappingAlgorithm ?? 'Bt2390',
      TonemapParameter: current.TonemappingParam ?? 0, DesaturationStrength: current.TonemappingDesat ?? 0 } };
}

export function toneEditor(current: Settings, caps: VideoCapabilities) {
  const value = toneOptions(current, caps);
  const visibility = value.OptionsVisibility;
  const readOnly = !visibility.IsSoftwareToneMappingAvailable && !visibility.IsAnyHardwareToneMappingAvailable;
  const defaults = { ...value, EnableHardwareToneMapping: false,
    SoftwareToneMapOptions: { SoftwareToneMapAlgorithm: 'Bt2390', TonemapParameter: 0, DesaturationStrength: 0 } };
  return { TypeName: 'ToneMapOptions', DefaultObject: defaults, Object: value,
    EditorRoot: group('ROOT', value.EditorTitle, [
      field('EnableSoftwareToneMapping', 'Automatic software tone mapping', 'Boolean', { IsReadOnly: true }),
      field('EnableHardwareToneMapping', 'Hardware tone mapping', 'Boolean', { IsReadOnly: !visibility.IsAnyHardwareToneMappingAvailable }),
      group('SoftwareToneMapOptions', 'Shared tone mapping settings', [
        choices('SoftwareToneMapOptions.SoftwareToneMapAlgorithm', 'Algorithm', algorithms, { IsReadOnly: readOnly }),
        numeric('SoftwareToneMapOptions.TonemapParameter', 'Algorithm parameter', -2147483648, 2147483647, 1, readOnly),
        numeric('SoftwareToneMapOptions.DesaturationStrength', 'Desaturation strength', 0, 2147483647, 2, readOnly),
      ]),
    ]) };
}

export function updateTone(current: Settings, caps: VideoCapabilities, input: unknown) {
  const body = record(input), options = toneOptions(current, caps);
  const patch: ConfigurationValues = {};
  const visibility = options.OptionsVisibility;
  if (Object.hasOwn(body, 'EnableSoftwareToneMapping') && body.EnableSoftwareToneMapping !== options.EnableSoftwareToneMapping) {
    throw new BindingError('EnableSoftwareToneMapping', 'Software tone mapping is selected automatically by the media pipeline.');
  }
  if (Object.hasOwn(body, 'EnableHardwareToneMapping') && body.EnableHardwareToneMapping !== options.EnableHardwareToneMapping) {
    if (!visibility.IsAnyHardwareToneMappingAvailable || typeof body.EnableHardwareToneMapping !== 'boolean') {
      throw new BindingError('EnableHardwareToneMapping', 'Hardware tone mapping is unavailable.');
    }
    patch.EnableTonemapping = body.EnableHardwareToneMapping;
  }
  if (Object.hasOwn(body, 'SoftwareToneMapOptions')) {
    const values = record(body.SoftwareToneMapOptions, 'SoftwareToneMapOptions');
    const before = options.SoftwareToneMapOptions;
    for (const [key, value] of Object.entries(values)) {
      if (!Object.hasOwn(before, key) || value === before[key as keyof typeof before]) continue;
      if (!visibility.IsSoftwareToneMappingAvailable && !visibility.IsAnyHardwareToneMappingAvailable) {
        throw new BindingError(key, 'Tone mapping is unavailable.');
      }
      if (key === 'SoftwareToneMapAlgorithm') {
        if (typeof value !== 'string' || !algorithms.includes(value)) throw new BindingError(key, 'Unknown tone mapping algorithm.');
        patch.TonemappingAlgorithm = value.toLowerCase();
      } else if (key === 'TonemapParameter') patch.TonemappingParam = numberSetting(value, key, -2147483648, 2147483647, false);
      else if (key === 'DesaturationStrength') patch.TonemappingDesat = numberSetting(value, key, 0, 2147483647, false);
    }
  }
  return checkedPatch(current, patch);
}
