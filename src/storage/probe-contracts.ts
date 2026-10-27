export type ProbeTags = Readonly<Partial<Record<string, string>>>;
type ProbeNumber = number | string | null;

export interface ProbeSideData {
  side_data_type?: string | null;
  rotation?: number | null;
  dv_version_major?: number | null;
  dv_version_minor?: number | null;
  dv_profile?: number | null;
  dv_level?: number | null;
  rpu_present_flag?: number | null;
  el_present_flag?: number | null;
  bl_present_flag?: number | null;
  dv_bl_signal_compatibility_id?: number | null;
}

export interface RawProbeStream {
  codec_type?: string | null;
  codec_name?: string | null;
  codec_tag?: ProbeNumber;
  codec_tag_string?: string | null;
  profile?: string | null;
  index?: number | null;
  id?: ProbeNumber;
  width?: number | null;
  height?: number | null;
  level?: number | null;
  pix_fmt?: string | null;
  nal_length_size?: ProbeNumber;
  time_base?: string | null;
  codec_time_base?: string | null;
  disposition?: {
    default?: number | null;
    forced?: number | null;
    hearing_impaired?: number | null;
    original?: number | null;
    attached_pic?: number | null;
  } | null;
  bit_rate?: ProbeNumber;
  bits_per_sample?: number | null;
  bits_per_raw_sample?: ProbeNumber;
  channels?: number | null;
  sample_rate?: ProbeNumber;
  channel_layout?: string | null;
  is_avc?: boolean | string | null;
  avg_frame_rate?: string | null;
  r_frame_rate?: string | null;
  field_order?: string | null;
  sample_aspect_ratio?: string | null;
  display_aspect_ratio?: string | null;
  refs?: number | null;
  color_range?: string | null;
  color_space?: string | null;
  color_transfer?: string | null;
  color_primaries?: string | null;
  duration?: ProbeNumber;
  tags?: ProbeTags | null;
  side_data_list?: readonly ProbeSideData[] | null;
}

export interface RawProbeFrame {
  stream_index?: number | null;
  side_data_list?: readonly ProbeSideData[] | null;
}

export interface RawProbeFormat {
  format_name?: string | null;
  bit_rate?: ProbeNumber;
  duration?: ProbeNumber;
  size?: ProbeNumber;
  tags?: ProbeTags | null;
}

export interface RawProbeData {
  streams?: readonly RawProbeStream[] | null;
  format?: RawProbeFormat | null;
  frames?: readonly RawProbeFrame[] | null;
  chapters?: readonly { start_time?: ProbeNumber; tags?: ProbeTags | null }[] | null;
}

export interface ProbeMediaStream {
  Type: 'Audio' | 'Video' | 'Subtitle' | 'Data' | 'EmbeddedImage';
  Index: number;
  Codec: string | null;
  Profile: string | null;
  Width: number | null;
  Height: number | null;
  Level: number | null;
  PixelFormat: string | null;
  NalLengthSize: number | string | null;
  TimeBase: string | null;
  CodecTimeBase: string | null;
  CodecTag: string | null;
  Language: string | null;
  Comment: string | null;
  Title: string | null;
  IsDefault: boolean;
  IsForced: boolean;
  IsHearingImpaired: boolean;
  IsOriginal: boolean;
  IsExternal: boolean;
  IsInterlaced: boolean;
  BitRate: number | null;
  BitDepth?: number | null;
  Channels?: number | null;
  SampleRate?: number | null;
  ChannelLayout?: string | null;
  IsAVC?: boolean | null;
  AverageFrameRate?: number | null;
  RealFrameRate?: number | null;
  AspectRatio?: string | null;
  IsAnamorphic?: boolean;
  RefFrames?: number | null;
  ColorRange?: string | null;
  ColorSpace?: string | null;
  ColorTransfer?: string | null;
  ColorPrimaries?: string | null;
  DvVersionMajor?: number | null;
  DvVersionMinor?: number | null;
  DvProfile?: number | null;
  DvLevel?: number | null;
  RpuPresentFlag?: number | null;
  ElPresentFlag?: number | null;
  BlPresentFlag?: number | null;
  DvBlSignalCompatibilityId?: number | null;
  Rotation?: number | null;
  Hdr10PlusPresentFlag?: true | null;
  Path?: string;
}
