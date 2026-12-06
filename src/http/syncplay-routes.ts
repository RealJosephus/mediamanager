import { notFound, noContent } from './binding.js';
import { nativeGuid } from '../users/native.js';
import { bindSyncPlayBody, type SyncPlayDtoName } from './syncplay-binding.js';
import { formatUtcTicks, utcTicks } from '../syncplay/time.js';
import { isJsonDateTime } from './json-date-time.js';
import type { SessionService } from '../sessions/service.js';
import type { SyncPlayBodylessAction, SyncPlayClientRequest, SyncPlaySessionIdentity } from '../syncplay/contracts.js';
import type { SyncPlayService } from '../syncplay/service.js';
import type { JsonModelObject } from './json-model-binding.js';
import type { RouteContext, RouteRegistrar } from './route-contracts.js';

const trim = (value: string) => value.replace(/^[\u0009-\u000d\u0085\p{Zs}\p{Zl}\p{Zp}]+|[\u0009-\u000d\u0085\p{Zs}\p{Zl}\p{Zp}]+$/gu, '');

type SyncPlayAction = SyncPlayClientRequest[0];
const actionRoutes = [
  ['SetNewQueue', 'Play', 'PlayRequestDto'], ['SetPlaylistItem', 'SetPlaylistItem', 'SetPlaylistItemRequestDto'],
  ['RemoveFromPlaylist', 'RemoveFromPlaylist', 'RemoveFromPlaylistRequestDto'], ['MovePlaylistItem', 'MovePlaylistItem', 'MovePlaylistItemRequestDto'],
  ['Queue', 'Queue', 'QueueRequestDto'], ['Unpause', 'Unpause', null], ['Pause', 'Pause', null], ['Stop', 'Stop', null],
  ['Seek', 'Seek', 'SeekRequestDto'], ['Buffering', 'Buffer', 'BufferRequestDto'], ['Ready', 'Ready', 'ReadyRequestDto'],
  ['SetIgnoreWait', 'IgnoreWait', 'IgnoreWaitRequestDto'], ['NextItem', 'NextItem', 'NextItemRequestDto'],
  ['PreviousItem', 'PreviousItem', 'PreviousItemRequestDto'], ['SetRepeatMode', 'SetRepeatMode', 'SetRepeatModeRequestDto'],
  ['SetShuffleMode', 'SetShuffleMode', 'SetShuffleModeRequestDto'], ['Ping', 'Ping', 'PingRequestDto']
] as const satisfies readonly (readonly [string, SyncPlayAction, SyncPlayDtoName | null])[];

function boundText(dto: JsonModelObject, key: string): string {
  const value = dto[key];
  if (typeof value !== 'string') throw new TypeError(`Expected a bound SyncPlay string field ${key}.`);
  return value;
}
function boundBoolean(dto: JsonModelObject, key: string): boolean {
  const value = dto[key];
  if (typeof value !== 'boolean') throw new TypeError(`Expected a bound SyncPlay Boolean field ${key}.`);
  return value;
}
function boundInteger(dto: JsonModelObject, key: string): number {
  const value = dto[key];
  if (typeof value !== 'number') throw new TypeError(`Expected a bound SyncPlay Int32 field ${key}.`);
  return value;
}
function boundTicks(dto: JsonModelObject, key: string): bigint {
  const value = dto[key];
  if (typeof value !== 'bigint') throw new TypeError(`Expected a bound SyncPlay Int64 field ${key}.`);
  return value;
}
function boundIds(dto: JsonModelObject, key: string): string[] {
  const value = dto[key];
  if (!Array.isArray(value) || !value.every((id: unknown): id is string => typeof id === 'string')) {
    throw new TypeError(`Expected a bound SyncPlay GUID list ${key}.`);
  }
  return value;
}

function syncPlayRequest(action: Exclude<SyncPlayAction, SyncPlayBodylessAction>, dto: JsonModelObject): SyncPlayClientRequest {
  switch (action) {
    case 'Play': return [action, { PlayingQueue: boundIds(dto, 'PlayingQueue'), PlayingItemPosition: boundInteger(dto, 'PlayingItemPosition'),
      StartPositionTicks: boundTicks(dto, 'StartPositionTicks') }];
    case 'SetPlaylistItem': case 'NextItem': case 'PreviousItem':
      return [action, { PlaylistItemId: boundText(dto, 'PlaylistItemId') }];
    case 'RemoveFromPlaylist': return [action, { PlaylistItemIds: boundIds(dto, 'PlaylistItemIds'),
      ClearPlaylist: boundBoolean(dto, 'ClearPlaylist'), ClearPlayingItem: boundBoolean(dto, 'ClearPlayingItem') }];
    case 'MovePlaylistItem': return [action, { PlaylistItemId: boundText(dto, 'PlaylistItemId'), NewIndex: boundInteger(dto, 'NewIndex') }];
    case 'Queue': {
      const { Mode } = dto;
      if (Mode !== 'Queue' && Mode !== 'QueueNext' && typeof Mode !== 'number') throw new TypeError('Expected a bound SyncPlay queue mode.');
      return [action, { ItemIds: boundIds(dto, 'ItemIds'), Mode }];
    }
    case 'Seek': return [action, { PositionTicks: boundTicks(dto, 'PositionTicks') }];
    case 'Buffer': case 'Ready': {
      const { When } = dto;
      if (!isJsonDateTime(When)) throw new TypeError('Expected a bound SyncPlay DateTime.');
      return [action, { When, PositionTicks: boundTicks(dto, 'PositionTicks'), IsPlaying: boundBoolean(dto, 'IsPlaying'),
        PlaylistItemId: boundText(dto, 'PlaylistItemId') }];
    }
    case 'IgnoreWait': return [action, { IgnoreWait: boundBoolean(dto, 'IgnoreWait') }];
    case 'SetRepeatMode': {
      const { Mode } = dto;
      if (Mode !== 'RepeatOne' && Mode !== 'RepeatAll' && Mode !== 'RepeatNone' && typeof Mode !== 'number') {
        throw new TypeError('Expected a bound SyncPlay repeat mode.');
      }
      return [action, { Mode }];
    }
    case 'SetShuffleMode': {
      const { Mode } = dto;
      if (Mode !== 'Sorted' && Mode !== 'Shuffle' && typeof Mode !== 'number') throw new TypeError('Expected a bound SyncPlay shuffle mode.');
      return [action, { Mode }];
    }
    case 'Ping': return [action, { Ping: boundTicks(dto, 'Ping') }];
  }
}

interface SyncPlayRouteServices {
  sessions: Pick<SessionService, 'logActivity'>;
  syncPlay: Pick<SyncPlayService<object>, 'create' | 'join' | 'leave' | 'list' | 'get' | 'handle'>;
}

export function registerSyncPlayRoutes(add: RouteRegistrar, { sessions, syncPlay }: SyncPlayRouteServices) {
  add('GET', '/GetUtcTime', () => ({ RequestReceptionTime: formatUtcTicks(utcTicks()), ResponseTransmissionTime: formatUtcTicks(utcTicks()) }), { public: true });
  const current = (context: Pick<RouteContext, 'auth' | 'remoteEndPoint'>) => sessions.logActivity(context.auth, { remoteEndPoint: context.remoteEndPoint });
  const body = (type: SyncPlayDtoName, policy: string) => ({ policy, body: true as const, bodyParameter: 'requestData',
    bindBody: (value: unknown, source: string) => bindSyncPlayBody(type, value, source) });
  add('POST', '/SyncPlay/New', async context => syncPlay.create(await current(context), trim(boundText(context.body, 'GroupName'))), body('NewGroupRequestDto', 'SyncPlayCreateGroup'));
  add('POST', '/SyncPlay/Join', async context => { await syncPlay.join(await current(context), boundText(context.body, 'GroupId')); return noContent(); }, body('JoinGroupRequestDto', 'SyncPlayJoinGroup'));
  add('POST', '/SyncPlay/Leave', async context => { await syncPlay.leave(await current(context)); return noContent(); }, { policy: 'SyncPlayIsInGroup' });
  add('GET', '/SyncPlay/List', async context => syncPlay.list(await current(context)), { policy: 'SyncPlayJoinGroup' });
  add('GET', '/SyncPlay/{id}', async context => (await syncPlay.get(await current(context), nativeGuid(context.params.id))) ?? notFound(), {
    policy: 'SyncPlayJoinGroup', constraints: { id: value => { try { nativeGuid(value); return true; } catch { return false; } } }
  });
  const bodyless = {
    Unpause: (session: SyncPlaySessionIdentity) => syncPlay.handle(session, 'Unpause', undefined),
    Pause: (session: SyncPlaySessionIdentity) => syncPlay.handle(session, 'Pause', undefined),
    Stop: (session: SyncPlaySessionIdentity) => syncPlay.handle(session, 'Stop', undefined)
  };
  for (const [path, action, dto] of actionRoutes) {
    if (dto === null) add('POST', `/SyncPlay/${path}`, async context => {
      await bodyless[action](await current(context));
      return noContent();
    }, { policy: 'SyncPlayIsInGroup' });
    else add('POST', `/SyncPlay/${path}`, async context => {
      await syncPlay.handle(await current(context), ...syncPlayRequest(action, context.body));
      return noContent();
    }, body(dto, path === 'Ping' ? 'SyncPlayHasAccess' : 'SyncPlayIsInGroup'));
  }
}
