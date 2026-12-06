import { bindJsonModel, validateJsonModel, type JsonModelObject, type JsonModelDefinition,
  type JsonModelObjectRule, type JsonModelRule } from './json-model-binding.js';
import { BindingError } from './binding.js';
import { emptyGuid } from '../syncplay/queue.js';

const guid = { type: 'guid', clrType: 'System.Guid', nullAsDefault: emptyGuid, preserveEmptyGuid: true } satisfies JsonModelRule;
const long = { type: 'long', clrType: 'System.Int64' } satisfies JsonModelRule;
const integer = { type: 'integer', clrType: 'System.Int32' } satisfies JsonModelRule;
const boolean = { type: 'boolean', clrType: 'System.Boolean' } satisfies JsonModelRule;
const ids = { type: 'array', clrType: 'System.Collections.Generic.IReadOnlyList`1[System.Guid]', nullable: true, item: guid } satisfies JsonModelRule;
const enumeration = (type: string, values: readonly string[]): JsonModelRule => ({ type: 'enum', clrType: `MediaBrowser.Model.SyncPlay.${type}`, values: Object.fromEntries(values.map((name, index) => [name, index])) });
const baseDefinitions = {
  NewGroupRequestDto: { defaults: { GroupName: '' }, fields: { GroupName: { type: 'string', clrType: 'System.String', nullable: true } }, required: ['GroupName'] },
  JoinGroupRequestDto: { defaults: { GroupId: emptyGuid }, fields: { GroupId: guid } },
  PlayRequestDto: { defaults: { PlayingQueue: [], PlayingItemPosition: 0, StartPositionTicks: 0n }, fields: { PlayingQueue: ids, PlayingItemPosition: integer, StartPositionTicks: long }, required: ['PlayingQueue'] },
  SetPlaylistItemRequestDto: { defaults: { PlaylistItemId: emptyGuid }, fields: { PlaylistItemId: guid } },
  RemoveFromPlaylistRequestDto: { defaults: { PlaylistItemIds: [], ClearPlaylist: false, ClearPlayingItem: false }, fields: { PlaylistItemIds: ids, ClearPlaylist: boolean, ClearPlayingItem: boolean }, required: ['PlaylistItemIds'] },
  MovePlaylistItemRequestDto: { defaults: { PlaylistItemId: emptyGuid, NewIndex: 0 }, fields: { PlaylistItemId: guid, NewIndex: integer } },
  QueueRequestDto: { defaults: { ItemIds: [], Mode: 'Queue' }, fields: { ItemIds: ids, Mode: enumeration('GroupQueueMode', ['Queue', 'QueueNext']) }, required: ['ItemIds'] },
  SeekRequestDto: { defaults: { PositionTicks: 0n }, fields: { PositionTicks: long } },
  BufferRequestDto: { defaults: { When: { ticks: 0n, kind: 'Unspecified' }, PositionTicks: 0n, IsPlaying: false, PlaylistItemId: emptyGuid }, fields: { When: { type: 'datetime', clrType: 'System.DateTime' }, PositionTicks: long, IsPlaying: boolean, PlaylistItemId: guid } },
  IgnoreWaitRequestDto: { defaults: { IgnoreWait: false }, fields: { IgnoreWait: boolean } },
  SetRepeatModeRequestDto: { defaults: { Mode: 'RepeatOne' }, fields: { Mode: enumeration('GroupRepeatMode', ['RepeatOne', 'RepeatAll', 'RepeatNone']) } },
  SetShuffleModeRequestDto: { defaults: { Mode: 'Sorted' }, fields: { Mode: enumeration('GroupShuffleMode', ['Sorted', 'Shuffle']) } },
  PingRequestDto: { defaults: { Ping: 0n }, fields: { Ping: long } }
} satisfies Readonly<Record<string, JsonModelDefinition>>;
const definitions = {
  ...baseDefinitions,
  ReadyRequestDto: baseDefinitions.BufferRequestDto,
  PreviousItemRequestDto: baseDefinitions.SetPlaylistItemRequestDto,
  NextItemRequestDto: baseDefinitions.SetPlaylistItemRequestDto
};
export type SyncPlayDtoName = keyof typeof definitions;
const schema = { definitions };
const rootFor = (type: SyncPlayDtoName): JsonModelObjectRule => ({ type: 'object', clrType: `Jellyfin.Api.Models.SyncPlayDtos.${type}`, reference: type, nullable: true });

export function bindSyncPlayDto(type: SyncPlayDtoName, body: unknown, source?: string | null) {
  return bindJsonModel(body, { schema, root: rootFor(type), source });
}

export function bindSyncPlayBody(type: SyncPlayDtoName, body: unknown, source?: string | null) {
  const root = rootFor(type);
  let value: JsonModelObject | null | undefined;
  try {
    value = bindSyncPlayDto(type, body, source);
    if (value == null) throw new BindingError('', 'A non-empty request body is required.');
  } catch (error) {
    if (error instanceof BindingError) error.errors.requestData = ['The requestData field is required.'];
    throw error;
  }
  try {
    validateJsonModel(value, { schema, root });
    if (type === 'NewGroupRequestDto' && typeof value.GroupName === 'string' && value.GroupName.length > 200) throw new BindingError('GroupName', 'Group name must not exceed 200 characters.');
  } catch (error) { if (error instanceof BindingError) error.modelValidated = true; throw error; }
  return value;
}
