import type { SyncPlayQueueEntry, SyncPlayRepeatMode, SyncPlayShuffleMode } from './queue.js';

export type TickInput = bigint | number | string;
export type SyncPlayState = 'Idle' | 'Waiting' | 'Playing' | 'Paused';

export interface SyncPlayItem {
  Id: string;
  RunTimeTicks?: TickInput | null;
}

export interface SyncPlaySessionIdentity {
  Id: string;
  UserId: string;
  UserName?: string | null;
}

export interface SyncPlaySession extends SyncPlaySessionIdentity {
  NowPlayingQueue?: readonly ({ Id?: string | null } | null)[] | null;
  PlayState: { PositionTicks?: TickInput | null; IsPaused?: boolean };
}

type Request<Action extends string, Body = Record<string, never>> = [action: Action, request: Body];
type PlaylistItemRequest = { PlaylistItemId: string };
type GroupQueueMode = 'Queue' | 'QueueNext' | number;
type RequestDateTime = { ticks: bigint; kind?: 'Unspecified' | 'Local' | 'Utc'; utcTicks?: bigint };
type BufferingRequest = PlaylistItemRequest & {
  When?: RequestDateTime;
  IsPlaying?: boolean;
  PositionTicks?: TickInput | null;
};

export type SyncPlaySelectionRequest =
  | Request<'Play', { PlayingQueue: string[]; PlayingItemPosition: number; StartPositionTicks?: TickInput | null }>
  | Request<'SetPlaylistItem', PlaylistItemRequest>;

export type SyncPlayBodylessAction = 'Unpause' | 'Pause' | 'Stop';

export type SyncPlayClientRequest =
  | SyncPlaySelectionRequest
  | Request<SyncPlayBodylessAction>
  | Request<'RemoveFromPlaylist', { ClearPlaylist: boolean; ClearPlayingItem: boolean; PlaylistItemIds: readonly string[] }>
  | Request<'MovePlaylistItem', PlaylistItemRequest & { NewIndex: number }>
  | Request<'Queue', { ItemIds: readonly string[]; Mode: GroupQueueMode }>
  | Request<'SetRepeatMode', { Mode: SyncPlayRepeatMode }>
  | Request<'SetShuffleMode', { Mode: SyncPlayShuffleMode | number }>
  | Request<'Ping', { Ping: bigint }>
  | Request<'IgnoreWait', { IgnoreWait: boolean }>
  | Request<'NextItem' | 'PreviousItem', PlaylistItemRequest>
  | Request<'Buffer', BufferingRequest>
  | Request<'Seek', { PositionTicks: TickInput }>
  | Request<'Ready', BufferingRequest & { When: RequestDateTime }>;

export type SyncPlayRequest = SyncPlayClientRequest | Request<'SessionJoined' | 'SessionLeaving'>;

export interface SyncPlayGroupInfo {
  GroupId: string;
  GroupName: string;
  State: SyncPlayState;
  Participants: (string | null | undefined)[];
  LastUpdatedAt: string;
}

export type SyncPlayCommand = 'Stop' | 'Pause' | 'Unpause' | 'Seek';
export type SyncPlayStateReason = 'Ready' | 'Buffer' | 'Seek' | 'Pause' | 'Unpause';
export type SyncPlayQueueReason = 'NewPlaylist' | 'SetCurrentItem' | 'RemoveItems' | 'MoveItem' | 'Queue'
  | 'QueueNext' | 'RepeatMode' | 'ShuffleMode' | 'NextItem' | 'PreviousItem';
export type SyncPlayGroupError = 'NotInGroup' | 'GroupDoesNotExist' | 'LibraryAccessDenied';

export type SyncPlayUpdateData = {
  GroupJoined: SyncPlayGroupInfo;
  GroupLeft: string;
  UserJoined: SyncPlaySession['UserName'];
  UserLeft: SyncPlaySession['UserName'];
  StateUpdate: { State: SyncPlayState; Reason: SyncPlayStateReason };
  PlayQueue: {
    Reason: SyncPlayQueueReason;
    LastUpdate: string;
    Playlist: SyncPlayQueueEntry[];
    PlayingItemIndex: number;
    StartPositionTicks: bigint;
    IsPlaying: boolean;
    ShuffleMode: SyncPlayShuffleMode;
    RepeatMode: SyncPlayRepeatMode;
  };
} & Record<SyncPlayGroupError, ''>;

export interface SyncPlayMessages {
  SyncPlayCommand: {
    GroupId: string;
    PlaylistItemId: string;
    When: string;
    PositionTicks: bigint;
    Command: SyncPlayCommand;
    EmittedAt: string;
  };
  SyncPlayGroupUpdate: {
    GroupId: string;
    Data: SyncPlayUpdateData[keyof SyncPlayUpdateData];
    Type: keyof SyncPlayUpdateData;
  };
}

export type SyncPlaySend = <Type extends keyof SyncPlayMessages>(
  sessionId: string, type: Type, data: SyncPlayMessages[Type]
) => void;
