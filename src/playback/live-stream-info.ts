import { bindJsonModel } from '../http/json-model-binding.js';
import { projectLiveStream } from '../library/media-streams.js';
import { withNativeNulls } from '../core/json.js';
import { readProperty } from '../storage/property.js';
import type { JsonModelObjectRule, JsonModelRule, JsonModelScalar, JsonModelSchema } from '../http/json-model-binding.js';
import type { ExactInteger } from '../storage/range.js';

export interface LiveStreamValues<StreamType extends string | number = string> {
  Type?: StreamType | null;
  Index?: number | null;
  Width?: number | null;
  Height?: number | null;
  Channels?: number | null;
  SampleRate?: number | null;
  AverageFrameRate?: number | null;
  RealFrameRate?: number | null;
  Level?: number | null;
  BitRate?: number | null;
  IsAVC?: boolean | null;
  IsExternal?: boolean | null;
  Language?: string | null;
}

export interface LiveMediaStream<StreamType extends string | number = string> extends LiveStreamValues<StreamType> {
  Type: StreamType;
  Index: number;
  DisplayTitle?: string | null;
  IsTextSubtitleStream?: boolean;
  SupportsExternalStream?: boolean;
}

export interface LiveMediaInfo {
  Bitrate?: number | null;
  Container?: string | null;
  Formats?: (string | null)[] | null;
  RunTimeTicks?: ExactInteger | null;
  Size?: ExactInteger | null;
  Timestamp?: string | null;
  Video3DFormat?: string | null;
  VideoType?: string | null;
  MediaStreams?: (LiveStreamValues | null)[] | null;
  People?: ({ Id?: string | null; Name?: string | null; Type?: string | null; Role?: string | null } | null)[] | null;
  AudioTags?: unknown;
}

export interface NativeMediaAttachment {
  Index: number;
  Codec?: string | null;
  CodecTag?: string | null;
  Comment?: string | null;
  FileName?: string | null;
  MimeType?: string | null;
  DeliveryUrl?: string | null;
}
export interface NativeSavedMediaSource extends Omit<LiveMediaInfo, 'VideoType' | 'MediaStreams' | 'Video3DFormat' | 'Timestamp'> {
  Id?: string | null;
  Path?: string | null;
  Name?: string | null;
  Type?: string | number | null;
  VideoType?: string | number | null;
  IsoType?: string | number | null;
  Video3DFormat?: string | number | null;
  Timestamp?: string | number | null;
  SupportsTranscoding?: boolean;
  SupportsDirectStream?: boolean;
  DefaultAudioStreamIndex?: number | null;
  DefaultSubtitleStreamIndex?: number | null;
  MediaStreams?: (LiveMediaStream<string | number> | null)[] | null;
  MediaAttachments?: (NativeMediaAttachment | null)[] | null;
}

const scalarNames: Record<Exclude<JsonModelScalar, 'guid'>, string> = { string: 'System.String', integer: 'System.Int32', long: 'System.Int64',
  boolean: 'System.Boolean', double: 'System.Double', float: 'System.Single', datetime: 'System.DateTime' };
const primitive = (type: keyof typeof scalarNames, nullable = true): JsonModelRule => ({ type, nullable, clrType: scalarNames[type] });
const enumeration = (names: readonly string[], nullable = false): JsonModelRule =>
  ({ type: 'enum', nullable, clrType: 'System.Enum', values: Object.fromEntries(names.map((name, index) => [name, index])) });
const object = (reference: string): JsonModelObjectRule => ({ type: 'object', nullable: true, clrType: reference, reference });
const array = (item: JsonModelRule): JsonModelRule => ({ type: 'array', nullable: true, item });
const dictionary: JsonModelRule = { type: 'dictionary', nullable: true, item: primitive('string') };
const fields = (type: keyof typeof scalarNames, names: string, nullable = true) =>
  Object.fromEntries(names.split(' ').filter(Boolean).map(name => [name, primitive(type, nullable)]));
const sourceFields = {
  ...fields('string', 'Id Path EncoderPath Container Name ETag OpenToken LiveStreamId TranscodingUrl TranscodingContainer'),
  ...fields('long', 'Size RunTimeTicks'), ...fields('integer', 'BufferMs Bitrate FallbackMaxStreamingBitrate AnalyzeDurationMs DefaultAudioStreamIndex DefaultSubtitleStreamIndex'),
  ...fields('boolean', 'IsRemote ReadAtNativeFramerate IgnoreDts IgnoreIndex GenPtsInput SupportsTranscoding SupportsDirectStream SupportsDirectPlay IsInfiniteStream UseMostCompatibleTranscodingProfile RequiresOpening RequiresClosing RequiresLooping SupportsProbing HasSegments', false),
  Protocol: enumeration(['File', 'Http', 'Rtmp', 'Rtsp', 'Udp', 'Rtp', 'Ftp']),
  EncoderProtocol: enumeration(['File', 'Http', 'Rtmp', 'Rtsp', 'Udp', 'Rtp', 'Ftp'], true), Type: enumeration(['Default', 'Grouping', 'Placeholder']),
  VideoType: enumeration(['VideoFile', 'Iso', 'Dvd', 'BluRay'], true), IsoType: enumeration(['Dvd', 'BluRay'], true),
  Video3DFormat: enumeration(['HalfSideBySide', 'FullSideBySide', 'FullTopAndBottom', 'HalfTopAndBottom', 'MVC'], true),
  Timestamp: enumeration(['None', 'Zero', 'Valid'], true), TranscodingSubProtocol: enumeration(['http', 'hls']),
  Formats: array(primitive('string')), RequiredHttpHeaders: dictionary, MediaStreams: array(object('MediaStream')),
  MediaAttachments: array(object('MediaAttachment')),
};
const streamFields = {
  ...fields('string', 'Codec CodecTag Language ColorRange ColorSpace ColorTransfer ColorPrimaries Comment TimeBase CodecTimeBase Title LocalizedUndefined LocalizedDefault LocalizedForced LocalizedExternal LocalizedHearingImpaired LocalizedLanguage LocalizedOriginal NalLengthSize ChannelLayout Profile AspectRatio DeliveryUrl Path PixelFormat'),
  ...fields('integer', 'DvVersionMajor DvVersionMinor DvProfile DvLevel RpuPresentFlag ElPresentFlag BlPresentFlag DvBlSignalCompatibilityId Rotation BitRate BitDepth RefFrames PacketLength Channels SampleRate Height Width Score'),
  ...fields('boolean', 'Hdr10PlusPresentFlag IsAVC IsExternalUrl IsAnamorphic'),
  ...fields('boolean', 'IsInterlaced IsDefault IsForced IsHearingImpaired IsOriginal IsExternal SupportsExternalStream', false),
  ...fields('float', 'AverageFrameRate RealFrameRate'), ...fields('double', 'Level'), Index: primitive('integer', false),
  Type: enumeration(['Audio', 'Video', 'Subtitle', 'EmbeddedImage', 'Data', 'Lyric']),
  DeliveryMethod: enumeration(['Encode', 'Embed', 'External', 'Hls', 'Drop'], true),
};

export function mediaSourceDefaults() {
  return { Protocol: 'File', Type: 'Default', IsRemote: false, ReadAtNativeFramerate: false, IgnoreDts: false, IgnoreIndex: false,
    GenPtsInput: false, SupportsTranscoding: true, SupportsDirectStream: true, SupportsDirectPlay: true, IsInfiniteStream: false,
    UseMostCompatibleTranscodingProfile: false, RequiresOpening: false, RequiresClosing: false, RequiresLooping: false, SupportsProbing: true,
    MediaStreams: [], MediaAttachments: [], Formats: [], RequiredHttpHeaders: {}, TranscodingSubProtocol: 'http', HasSegments: false };
}

export function liveMediaInfoDefaults() {
  return { ...mediaSourceDefaults(), Chapters: [], Artists: [], AlbumArtists: [], Studios: [], Genres: [], People: [], ProviderIds: {} };
}

export const nativeMediaSourceInfoDefinitions = {
  MediaSourceInfo: { fields: sourceFields, defaults: mediaSourceDefaults() },
  MediaInfo: { fields: { ...sourceFields,
    ...fields('string', 'Album ShowName ForcedSortName OfficialRating OfficialRatingDescription Overview'),
    ...fields('integer', 'IndexNumber ParentIndexNumber ProductionYear'), PremiereDate: primitive('datetime'),
    ...Object.fromEntries(['Artists', 'AlbumArtists', 'Studios', 'Genres'].map(name => [name, array(primitive('string'))])),
    Chapters: array(object('ChapterInfo')), People: array(object('BaseItemPerson')), ProviderIds: dictionary,
  }, defaults: liveMediaInfoDefaults() },
  MediaStream: { fields: streamFields, defaults: { Type: 'Audio', Index: 0, IsInterlaced: false, IsDefault: false, IsForced: false,
    IsHearingImpaired: false, IsOriginal: false, IsExternal: false, SupportsExternalStream: false } },
  MediaAttachment: { fields: { ...fields('string', 'Codec CodecTag Comment FileName MimeType DeliveryUrl'), Index: primitive('integer', false) }, defaults: { Index: 0 } },
  ChapterInfo: { fields: { ...fields('string', 'Name ImagePath'), StartPositionTicks: primitive('long', false), ImageDateModified: primitive('datetime', false),
    ImageTag: primitive('string') }, defaults: { StartPositionTicks: 0n, ImageDateModified: '0001-01-01T00:00:00.0000000' } },
  BaseItemPerson: { fields: { ...fields('string', 'Name Role PrimaryImageTag'), Id: { type: 'guid', nullable: false, clrType: 'System.Guid', preserveEmptyGuid: true },
    Type: enumeration(['Unknown', 'Actor', 'Director', 'Composer', 'Writer', 'GuestStar', 'Producer', 'Conductor', 'Lyricist', 'Arranger', 'Engineer', 'Mixer', 'Remixer', 'Creator', 'Artist', 'AlbumArtist', 'Author', 'Illustrator', 'Penciller', 'Inker', 'Colorist', 'Letterer', 'CoverArtist', 'Editor', 'Translator', 'Narrator']),
    ImageBlurHashes: { type: 'dictionary', nullable: true, key: enumeration(['Primary', 'Art', 'Backdrop', 'Banner', 'Logo', 'Thumb', 'Disc', 'Box', 'Screenshot', 'Menu', 'Chapter', 'BoxRear', 'Profile']), item: dictionary } },
    defaults: { Id: '00000000000000000000000000000000', Type: 'Unknown' } },
} satisfies JsonModelSchema['definitions'];
const schema: JsonModelSchema = { definitions: nativeMediaSourceInfoDefinitions };

/** JsonDefaults.Options is case-sensitive, ignores unknown/read-only members,
 * permits quoted numbers, and constructs collection/scalar defaults. */
function readNativeModel(bytes: Buffer, root: JsonModelRule) {
  const source = bytes.toString('utf8');
  return bindJsonModel(null, { schema, root, source, caseInsensitiveProperties: false });
}

export function readLiveMediaInfoCache(bytes: Buffer) {
  const value = readNativeModel(bytes, object('MediaInfo')) as LiveMediaInfo | null | undefined;
  if (value?.MediaStreams) value.MediaStreams = value.MediaStreams.map(stream => stream && liveMediaStream(stream));
  if (value?.People) value.People = value.People.map(person => person?.Id === '00000000000000000000000000000000' ? withNativeNulls({ ...person, Id: null }, ['Id']) : person);
  return value;
}

/** ChannelManager's saved MediaSourceInfo[] retains null roots and members. */
export function readNativeMediaSourceInfoList(bytes: Buffer) {
  const value: unknown = readNativeModel(bytes, array(object('MediaSourceInfo')));
  if (value == null) return value;
  if (!isSavedSourceList(value)) throw new TypeError('Expected a native media source cache list.');
  for (const source of value) {
    if (source?.MediaStreams) source.MediaStreams = source.MediaStreams.map(stream => stream && liveMediaStream(stream));
  }
  return value;
}
function isSavedSourceList(value: unknown): value is (NativeSavedMediaSource | null)[] {
  if (!Array.isArray(value)) return false;
  const members: readonly unknown[] = value;
  return members.every(source => {
    if (source === null) return true;
    if (typeof source !== 'object' || Array.isArray(source)) return false;
    const streams = readProperty(source, 'MediaStreams');
    if (streams == null) return true;
    if (!Array.isArray(streams)) return false;
    const tracks: readonly unknown[] = streams;
    // The model binder checks stream field types. Confirm its constructed index
    // and enum defaults before evaluating the public getter projection.
    return tracks.every(track => {
      if (track === null) return true;
      const type = readProperty(track, 'Type');
      return typeof readProperty(track, 'Index') === 'number' && (typeof type === 'string' || typeof type === 'number');
    });
  });
}

/** Preserve native stream values while calculating its public getter fields.
 * Dynamic/live sources do not receive DtoService's language localization pass. */
export function liveMediaStream<StreamType extends string | number = string>(values: LiveStreamValues<StreamType>): LiveMediaStream<StreamType | string> {
  const Type = values.Type ?? 'Audio', Index = values.Index ?? 0;
  const constructor = schema.definitions.MediaStream.defaults;
  const source = { ...constructor, ...Object.fromEntries(Object.keys(streamFields).filter(name => Object.hasOwn(values, name))
    .map(name => [name, readProperty(values, name)])), Type, Index };
  return projectLiveStream(source);
}
