import type {
  NowPlayingQueueEntry, PlaybackProgressReport, PlaybackReportCommon, PlaybackStopReport, SessionCapabilities
} from './binding.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PlaybackQueryLibrary, PlaybackState } from '../library/playback-items.js';
import type { UserDataItem } from './user-data-contracts.js';
import type { UserDataUser } from './user-data.js';

export interface SessionUser extends UserDataUser {
  Username?: string | null;
  MaxActiveSessions?: number | null;
  EnableNextEpisodeAutoPlay?: boolean;
  LastActivityDate?: string | null;
  RowVersion?: number | bigint;
  Policy?: {
    IsAdministrator?: boolean;
    IsDisabled?: boolean;
    EnableSharedDeviceControl?: boolean;
    EnableRemoteControlOfOtherUsers?: boolean;
    EnableAllDevices?: boolean;
    EnabledDevices?: string[];
    EnableMediaPlayback?: boolean;
    EnableLiveTvAccess?: boolean;
  } | null;
}

export interface SessionAuthentication {
  Client?: string | null;
  Device?: string | null;
  DeviceId?: string | null;
  Version?: string | null;
  User?: SessionUser | null;
  UserId?: string | null;
  IsApiKey?: boolean;
  Token?: string | null;
}

export interface SessionMessageOptions {
  embyMessage?: { type: string; data: unknown };
  embyOnly?: boolean;
  signal?: AbortSignal;
}

export interface SessionControlOptions {
  controllingSessionId?: string | null;
  signal?: AbortSignal;
}

export interface SessionController {
  hasConnections?(): boolean;
  isActive(): boolean;
  supportsMediaControl?: boolean;
  /** Bind a private command to one connection before asynchronous access checks. */
  captureCommandReceiver?(): SessionController | null;
  sendMessage(type: string, id: string, data: unknown, options?: SessionMessageOptions): void | PromiseLike<void>;
}

export interface PlaystateCommand {
  Command: string | number | undefined;
  SeekPositionTicks?: bigint | null;
  ControllingUserId?: string | null;
}

export interface PlayCommand {
  ItemIds: readonly (string | undefined)[];
  PlayCommand: string | number;
  ControllingUserId?: string | null;
  StartPositionTicks?: bigint | null;
  MediaSourceId?: string | null;
  AudioStreamIndex?: number | null;
  SubtitleStreamIndex?: number | null;
  StartIndex?: number | null;
}

export interface SessionPlayState {
  PositionTicks: bigint | null;
  CanSeek: boolean;
  IsPaused: boolean;
  IsMuted: boolean;
  VolumeLevel: number | null;
  AudioStreamIndex: number | null;
  SubtitleStreamIndex: number | null;
  MediaSourceId: unknown;
  PlayMethod: PlaybackProgressReport['PlayMethod'] | null;
  RepeatMode: PlaybackProgressReport['RepeatMode'];
  PlaybackOrder: PlaybackProgressReport['PlaybackOrder'];
  LiveStreamId: unknown;
}

interface SessionSnapshot {
  Id: string;
  UserId: string;
  UserName: string | null;
  Client: string;
  DeviceId: string;
  DeviceName: string | null;
  HasCustomDeviceName: boolean;
  ApplicationVersion: string;
  ServerId: string;
  PlayState: SessionPlayState;
  AdditionalUsers: { UserId: string; UserName: SessionUser['Username'] }[];
  Capabilities: SessionCapabilities;
  RemoteEndPoint: string | null;
  LastActivityDate: string;
  LastPlaybackCheckIn: string;
  LastPausedDate: string | null;
  DeviceType: string | null;
  NowPlayingItem: unknown;
  NowViewingItem: unknown;
  TranscodingInfo: Record<string, unknown> | null;
  NowPlayingQueue: (NowPlayingQueueEntry | null)[];
  PlaylistItemId: unknown;
  UserPrimaryImageTag: string | null;
}

export interface SessionRecord extends SessionSnapshot {
  Controllers: SessionController[];
  Tokens: Set<string>;
  PlaybackGeneration: number;
  LastReportedPositionTicks: bigint | null | undefined;
  ReportedPlaySessionId?: string | null;
  FullNowPlayingItem?: UserDataItem | null;
  MeasuredRunTimeTicks?: bigint | null;
}

export interface SessionInfo extends SessionSnapshot {
  PlayableMediaTypes: SessionCapabilities['PlayableMediaTypes'];
  SupportedCommands: SessionCapabilities['SupportedCommands'];
  IsActive: boolean;
  SupportsMediaControl: boolean;
  SupportsRemoteControl: boolean;
}

export type PlaybackPhase = 'start' | 'progress' | 'stop';
export type SessionPlaybackReport = PlaybackReportCommon & Partial<PlaybackProgressReport & PlaybackStopReport>;
export type SessionPlaybackPosition = SessionPlaybackReport & {
  LastReportedPositionTicks: bigint | null | undefined;
  PlaybackGeneration: number;
};

export interface SessionPlaybackEvent {
  Item: UserDataItem | null | undefined;
  Users: SessionUser[];
  PlaybackPositionTicks: bigint | null | undefined;
  MediaSourceId: unknown;
  MediaInfo: unknown;
  DeviceName: string | null;
  ClientName: string;
  DeviceId: string;
  Session: SessionInfo;
  PlaySessionId: unknown;
  IsPaused?: boolean;
  IsAutomated?: boolean;
  PlayedToCompletion?: boolean;
}

type SessionInfoEvent = { SessionInfo: SessionInfo };
export type SessionEvents = Record<
  'SessionStarted' | 'SessionEnded' | 'SessionActivity' | 'SessionControllerConnected' | 'CapabilitiesChanged',
  [event: SessionInfoEvent]
> & Record<'PlaybackStart' | 'PlaybackProgress' | 'PlaybackStopped', [event: SessionPlaybackEvent]>
  & { SessionError: [error: unknown] };

export type SessionDatabase = PostgresDatabase;

export interface SessionStore<Database> {
  run<Result>(operation: (database: Database) => Result | PromiseLike<Result>, options?: { readOnly?: boolean }): Promise<Result>;
  transaction<Result>(operation: (database: Database) => Result | PromiseLike<Result>): Promise<Result>;
}

interface SessionMediaDto {
  MediaStreams?: unknown;
  RunTimeTicks?: unknown;
}

export interface SessionLibrary extends PlaybackQueryLibrary<PlaybackState> {
  getItemRecord(id: string, options: { user: SessionUser | null | undefined }): Promise<UserDataItem | null | undefined>;
  getItemDto(item: UserDataItem, options: { user?: SessionUser | null; fields: string[]; enableUserData: false },
    playingSourceId?: string): Promise<SessionMediaDto | null | undefined>;
}

export interface SessionUserData {
  versions(item: UserDataItem): Promise<readonly UserDataItem[]>;
  playback(user: SessionUser, item: UserDataItem, phase: PlaybackPhase, report: SessionPlaybackReport,
    isCurrentViewer?: () => boolean): Promise<boolean>;
}

type UserEvent = 'UserCreated' | 'UserUpdated' | 'UserLockedOut' | 'UserDeleted';
type UserEventListener = (user: SessionUser | null | undefined) => void;
export interface SessionUserAccess {
  getUser(id: string): Promise<SessionUser | null | undefined>;
  on?(event: UserEvent, listener: UserEventListener): void;
  off?(event: UserEvent, listener: UserEventListener): void;
  primaryImageTag?(user: SessionUser | null | undefined): string | null;
  canAccessDevice?(user: SessionUser, deviceId: string): boolean;
}

export interface SessionActivities {
  sessionEvent(type: 'SessionStarted' | 'SessionEnded', info: SessionInfo): void | PromiseLike<unknown>;
  playbackEvent(phase: 'start' | 'stop', event: SessionPlaybackEvent): void | PromiseLike<unknown>;
}

export interface SessionPlaybackJobs {
  hasJob(playSessionId: unknown, owner: { userId: string | null }): boolean;
  getTranscodingInfo(deviceId: string, owner: { userId: string | null }, playSessionId?: string | null): Record<string, unknown> | null | undefined;
  ping(playSessionId: unknown, isPaused: boolean, owner: { userId: string | null }): void;
}

export interface SessionLiveAccess {
  userId: string | null;
  session: { deviceId?: string | null; playSessionId?: string | null };
}

export interface SessionLiveStreams {
  assertPlaybackOwner(id: string, itemId: string | undefined, access: SessionLiveAccess): void;
  getLiveStream(id: string, itemId?: string, access?: SessionLiveAccess): { MediaStreams?: unknown; RunTimeTicks?: unknown } | null | undefined;
  closeLiveStream(id: string, access?: SessionLiveAccess): void | PromiseLike<void>;
}

export interface SessionOptions<Database> {
  store: SessionStore<Database>;
  library: SessionLibrary;
  userData: SessionUserData;
  users?: SessionUserAccess | null;
  activities?: SessionActivities;
  serverId: string;
  clock?: () => Date;
  automaticProgress?: boolean;
  httpSessionIdleTimeoutMs?: number;
  onError?: (error: unknown) => void;
  configuration?: { InactiveSessionThreshold?: number | null };
}
