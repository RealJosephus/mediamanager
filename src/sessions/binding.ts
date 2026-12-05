import { domainError, equalsIgnoreCase, nativeGuid, normalizeMembers } from '../users/native.js';
import { emptyGuid, guidN, int64 } from './user-data.js';
import { bindDeviceProfile } from '../http/playback-binding.js';

const playMethods = ['Transcode', 'DirectStream', 'DirectPlay'] as const;
const repeatModes = ['RepeatNone', 'RepeatAll', 'RepeatOne'] as const;
const playbackOrders = ['Default', 'Shuffle'] as const;
export const mediaTypes = ['Unknown', 'Video', 'Audio', 'Photo', 'Book'];
const commands = ['MoveUp', 'MoveDown', 'MoveLeft', 'MoveRight', 'PageUp', 'PageDown', 'PreviousLetter', 'NextLetter', 'ToggleOsd', 'ToggleContextMenu', 'Select', 'Back', 'TakeScreenshot', 'SendKey', 'SendString', 'GoHome', 'GoToSettings', 'VolumeUp', 'VolumeDown', 'Mute', 'Unmute', 'ToggleMute', 'SetVolume', 'SetAudioStreamIndex', 'SetSubtitleStreamIndex', 'ToggleFullscreen', 'DisplayContent', 'GoToSearch', 'DisplayMessage', 'SetRepeatMode', 'ChannelUp', 'ChannelDown', 'Guide', 'ToggleStats', 'PlayMediaSource', 'PlayTrailers', 'SetShuffleQueue', 'PlayState', 'PlayNext', 'ToggleOsdMenu', 'Play', 'SetMaxStreamingBitrate', 'SetPlaybackOrder'];
type Nullable<Value> = Value | null | undefined;

export interface SessionCapabilities {
  PlayableMediaTypes: Nullable<(string | number | null)[]>;
  SupportedCommands: Nullable<(string | number | null)[]>;
  SupportsMediaControl: boolean;
  SupportsPersistentIdentifier: boolean;
  DeviceProfile: unknown;
  AppStoreUrl: unknown;
  IconUrl: unknown;
}

export interface NowPlayingQueueEntry {
  Id: string;
  PlaylistItemId: unknown;
}

export interface PlaybackReportCommon {
  Item: unknown;
  ItemId: string;
  SessionId: unknown;
  MediaSourceId: unknown;
  PositionTicks: Nullable<bigint>;
  LiveStreamId: unknown;
  PlaySessionId: unknown;
  NowPlayingQueue: Nullable<(NowPlayingQueueEntry | null)[]>;
  PlaylistItemId: unknown;
}

export interface PlaybackStopReport extends PlaybackReportCommon {
  Failed: boolean;
  NextMediaType: unknown;
}

export interface PlaybackProgressReport extends PlaybackReportCommon {
  CanSeek: boolean;
  AudioStreamIndex: Nullable<number>;
  SubtitleStreamIndex: Nullable<number>;
  IsPaused: boolean;
  IsMuted: boolean;
  PlaybackStartTimeTicks: Nullable<bigint>;
  VolumeLevel: Nullable<number>;
  Brightness: Nullable<number>;
  AspectRatio: unknown;
  PlayMethod: typeof playMethods[number] | number;
  RepeatMode: typeof repeatModes[number] | number;
  PlaybackOrder: typeof playbackOrders[number] | number;
}

export const defaultCapabilities = (): SessionCapabilities => ({
  PlayableMediaTypes: [], SupportedCommands: [], SupportsMediaControl: false, SupportsPersistentIdentifier: true,
  DeviceProfile: null, AppStoreUrl: null, IconUrl: null
});

export function enumName<Name extends string>(value: unknown, names: readonly Name[]): Name | number {
  let numeric = value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^[+-]?\d+$/.test(text)) numeric = Number(text);
    else {
      let combined = 0;
      for (const part of text.split(',')) {
        const index = names.findIndex(name => equalsIgnoreCase(name, part.trim()));
        if (index < 0) throw domainError(400, 'Invalid enum value.');
        combined |= index;
      }
      numeric = combined;
    }
  }
  if (typeof numeric !== 'number' || !Number.isInteger(numeric) || numeric < -2147483648 || numeric > 2147483647) {
    throw domainError(400, 'Invalid enum value.');
  }
  return names[numeric] ?? numeric;
}

export const playCommands = ['PlayNow', 'PlayNext', 'PlayLast', 'PlayInstantMix', 'PlayShuffle'];
export const playstateCommands = ['Stop', 'Pause', 'Unpause', 'NextTrack', 'PreviousTrack', 'Seek', 'Rewind', 'FastForward', 'PlayPause'];
export const generalCommands = commands;
export const itemKinds = ['AggregateFolder', 'Audio', 'AudioBook', 'BasePluginFolder', 'Book', 'BoxSet', 'Channel', 'ChannelFolderItem', 'CollectionFolder', 'Episode', 'Folder', 'Genre', 'ManualPlaylistsFolder', 'Movie', 'LiveTvChannel', 'LiveTvProgram', 'MusicAlbum', 'MusicArtist', 'MusicGenre', 'MusicVideo', 'Person', 'Photo', 'PhotoAlbum', 'Playlist', 'PlaylistsFolder', 'Program', 'Recording', 'Season', 'Series', 'Studio', 'Trailer', 'TvChannel', 'TvProgram', 'UserRootFolder', 'UserView', 'Video', 'Year'];

function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw domainError(400, 'Invalid Boolean.');
  return value;
}
function integer(value: unknown): number {
  const result = int64(value);
  if (result < -2147483648n || result > 2147483647n) throw domainError(400, 'Int32 out of range.');
  return Number(result);
}

function bindCapabilityNames(value: unknown, names: readonly string[], embyClient: boolean): Nullable<(string | number | null)[]> {
  if (value == null) return value;
  if (!Array.isArray(value)) throw domainError(400, 'An array is required.');
  return value.map((entry: unknown) => {
    if (!embyClient) return enumName(entry, names);
    if (entry === null || typeof entry === 'string') return entry;
    throw domainError(400, 'A string is required.');
  });
}

export function bindCapabilities(value: unknown, { embyClient = false } = {}): SessionCapabilities {
  const result: Record<string, unknown> = normalizeMembers(value, defaultCapabilities());
  const SupportsMediaControl = boolean(result.SupportsMediaControl);
  const SupportsPersistentIdentifier = boolean(result.SupportsPersistentIdentifier);
  const PlayableMediaTypes = bindCapabilityNames(result.PlayableMediaTypes, mediaTypes, embyClient);
  const SupportedCommands = bindCapabilityNames(result.SupportedCommands, commands, embyClient);
  return {
    PlayableMediaTypes,
    SupportedCommands,
    SupportsMediaControl,
    SupportsPersistentIdentifier,
    DeviceProfile: result.DeviceProfile == null ? result.DeviceProfile : bindDeviceProfile(result.DeviceProfile),
    AppStoreUrl: result.AppStoreUrl,
    IconUrl: result.IconUrl
  };
}

function bindQueue(value: unknown): PlaybackReportCommon['NowPlayingQueue'] {
  if (value == null) return value;
  if (!Array.isArray(value)) throw domainError(400, 'An array is required.');
  return value.map((entry: unknown) => {
    if (entry == null) return null;
    const item: Record<string, unknown> = normalizeMembers(entry, { Id: emptyGuid, PlaylistItemId: null });
    return { Id: guidN(nativeGuid(item.Id)), PlaylistItemId: item.PlaylistItemId };
  });
}

function nullable<Value>(value: unknown, read: (value: unknown) => Value): Nullable<Value> {
  return value == null ? value : read(value);
}

function playbackCommon(result: Record<string, unknown>, ItemId: string, PositionTicks: Nullable<bigint>): PlaybackReportCommon {
  return {
    Item: result.Item,
    ItemId,
    SessionId: result.SessionId,
    MediaSourceId: result.MediaSourceId,
    PositionTicks,
    LiveStreamId: result.LiveStreamId,
    PlaySessionId: result.PlaySessionId,
    NowPlayingQueue: bindQueue(result.NowPlayingQueue),
    PlaylistItemId: result.PlaylistItemId
  };
}

export function bindPlaybackReport(value: unknown, options: { stopped: true }): PlaybackStopReport;
export function bindPlaybackReport(value: unknown, options?: { stopped?: false }): PlaybackProgressReport;
export function bindPlaybackReport(value: unknown, options: { stopped?: boolean }): PlaybackProgressReport | PlaybackStopReport;
export function bindPlaybackReport(value: unknown, { stopped = false } = {}): PlaybackProgressReport | PlaybackStopReport {
  const common = { Item: null, ItemId: emptyGuid, SessionId: null, MediaSourceId: null, PositionTicks: null,
    LiveStreamId: null, PlaySessionId: null, NowPlayingQueue: null, PlaylistItemId: null };
  const result: Record<string, unknown> = normalizeMembers(value, stopped
    ? { ...common, Failed: false, NextMediaType: null }
    : { ...common, CanSeek: false, AudioStreamIndex: null, SubtitleStreamIndex: null, IsPaused: false,
      IsMuted: false, PlaybackStartTimeTicks: null, VolumeLevel: null, Brightness: null, AspectRatio: null,
      PlayMethod: 'Transcode', RepeatMode: 'RepeatNone', PlaybackOrder: 'Default' });
  const ItemId = guidN(nativeGuid(result.ItemId));
  if (stopped) {
    const Failed = boolean(result.Failed);
    const PositionTicks = nullable(result.PositionTicks, int64);
    return { ...playbackCommon(result, ItemId, PositionTicks), Failed, NextMediaType: result.NextMediaType };
  }
  const CanSeek = boolean(result.CanSeek);
  const IsPaused = boolean(result.IsPaused);
  const IsMuted = boolean(result.IsMuted);
  const PositionTicks = nullable(result.PositionTicks, int64);
  const PlaybackStartTimeTicks = nullable(result.PlaybackStartTimeTicks, int64);
  const AudioStreamIndex = nullable(result.AudioStreamIndex, integer);
  const SubtitleStreamIndex = nullable(result.SubtitleStreamIndex, integer);
  const VolumeLevel = nullable(result.VolumeLevel, integer);
  const Brightness = nullable(result.Brightness, integer);
  const PlayMethod = enumName(result.PlayMethod, playMethods);
  const RepeatMode = enumName(result.RepeatMode, repeatModes);
  const PlaybackOrder = enumName(result.PlaybackOrder, playbackOrders);
  return {
    ...playbackCommon(result, ItemId, PositionTicks),
    CanSeek, AudioStreamIndex, SubtitleStreamIndex, IsPaused, IsMuted, PlaybackStartTimeTicks, VolumeLevel, Brightness,
    AspectRatio: result.AspectRatio, PlayMethod, RepeatMode, PlaybackOrder
  };
}
