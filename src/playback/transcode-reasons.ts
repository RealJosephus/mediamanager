import { clrTrim, clrTrimStart } from '../metadata/whitespace.js';

// TranscodeReason is an Int32 flags enum. Jellyfin serializes the set bits in
// numeric order, even when the input listed the names in a different order.
const reasonNames = ['ContainerNotSupported', 'VideoCodecNotSupported', 'AudioCodecNotSupported', 'SubtitleCodecNotSupported', 'AudioIsExternal', 'SecondaryAudioNotSupported',
  'VideoProfileNotSupported', 'VideoLevelNotSupported', 'VideoResolutionNotSupported', 'VideoBitDepthNotSupported', 'VideoFramerateNotSupported', 'RefFramesNotSupported',
  'AnamorphicVideoNotSupported', 'InterlacedVideoNotSupported', 'AudioChannelsNotSupported', 'AudioProfileNotSupported', 'AudioSampleRateNotSupported', 'AudioBitDepthNotSupported',
  'ContainerBitrateExceedsLimit', 'VideoBitrateNotSupported', 'AudioBitrateNotSupported', 'UnknownVideoStreamInfo', 'UnknownAudioStreamInfo', 'DirectPlayError',
  'VideoRangeTypeNotSupported', 'VideoCodecTagNotSupported', 'StreamCountExceedsLimit', 'VideoRotationNotSupported'];
export const reasons = Object.freeze(Object.fromEntries(reasonNames.map((name, index) => [name, 1 << index])));

export function transcodeReasonNames(mask: number) {
  return reasonNames.filter(name => mask & reasons[name]);
}

export function transcodeReasonMask(value?: string | null) {
  if (!value) return 0;
  const input = clrTrimStart(value);
  if (/^[+-]?[0-9]+[\t-\r ]*\0*$/u.test(input)) {
    const number = Number.parseInt(input, 10);
    return number >= -2147483648 && number <= 2147483647 ? number : 0;
  }
  let mask = 0;
  for (const part of input.split(',')) {
    const name = clrTrim(part);
    if (!Object.hasOwn(reasons, name)) return 0;
    mask |= reasons[name];
  }
  return mask;
}
