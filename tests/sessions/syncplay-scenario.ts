import { fixtureArray, fixtureObject, fixtureString, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import type { LosslessJsonValue } from '../../src/core/json.js';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { setTimeout as delay } from 'node:timers/promises';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { projectProblemTrace } from '../helpers/http-body-projection.ts';

const movie = '22222222222222222222222222222222', other = '33333333333333333333333333333333';
const missing = 'ffffffffffffffffffffffffffffffff', empty = '00000000000000000000000000000000';
export async function recordSyncPlay(origin: string) {
  type Actor = { AccessToken: string; User: { Id: string }; socket?: Awaited<ReturnType<typeof socket>> };
  type Step = { name: string; status: number; body: LosslessJsonValue; messages: Record<string, LosslessJsonValue[]> };
  const records: Step[] = [], raw: Array<{ actor: string; message: LosslessJsonValue }> = [], actors: Record<string, Actor> = {}, sockets: WebSocket[] = [];
  const auth = (actor: string | number = 'a') => `MediaBrowser Client="SyncPlayTest", Device="Isolated", DeviceId="sync-${actor}", Version="1"${actors[actor]?.AccessToken ? `, Token="${actors[actor].AccessToken}"` : ''}`;
  async function request(route: string, { actor = 'a', method = 'GET', body, source, contentType = 'application/json' }: { method?: string; actor?: string; body?: unknown; source?: string; contentType?: string } | undefined = {}) {
    const response = await fetch(origin + route, { method, headers: { Authorization: auth(actor), ...(method === 'POST' ? { 'Content-Type': contentType } : {}) }, body: source ?? (body === undefined ? undefined : stringifyNativeJson(body)) });
    const text = await response.text(); let value: LosslessJsonValue = text; try { value = parseLosslessJson(text); } catch {}
    return { status: response.status, body: value };
  }
  async function socket(actor: string) {
    const messages: LosslessJsonValue[] = [], ws = new WebSocket(`${origin.replace('http', 'ws')}/socket?ApiKey=${actors[actor].AccessToken}`);
    sockets.push(ws);
    ws.on('message', bytes => {
      const message = parseLosslessJson(bytes.toString()); raw.push({ actor, message });
      if ((fixtureValue(message!, "MessageType") as string).startsWith('SyncPlay')) messages.push(message);
    });
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    return { ws, messages };
  }
  async function step(name: string, route: string, options?: { method?: string; actor?: string; body?: unknown; source?: string; contentType?: string }) {
    const response = await request(route, options);
    await delay(70);
    const messages = Object.fromEntries(Object.entries(actors).filter(([, actor]) => actor.socket).map(([key, actor]) => [key, actor.socket!.messages.splice(0)] as const));
    const record = { name, ...response, messages }; records.push(record); return record;
  }
  const post = <Value>(name: string, path: string, body?: Value, actor = 'a') => step(name, `/SyncPlay/${path}`, { method: 'POST', actor, body });
  try {
    for (const actor of ['a', 'b', 'c']) {
      const login = await request('/Users/AuthenticateByName', { actor, method: 'POST', body: { Username: 'CoreFlowAdmin', Pw: 'isolated-core-flow-password' } });
      assert.equal(login.status, 200); actors[actor] = { AccessToken: fixtureString(login.body, 'AccessToken'), User: { Id: fixtureString(login.body, 'User', 'Id') } };
    }
    for (const actor of ['a', 'b']) actors[actor].socket = await socket(actor);
    await step('public-clock', '/GetUtcTime', { actor: 'anonymous' });
    await step('anonymous-list', '/SyncPlay/List', { actor: 'anonymous' });
    await step('unconstrained-route', '/SyncPlay/bad', { actor: 'anonymous' });
    await step('missing-group', `/SyncPlay/${missing}`);
    await step('initial-list', '/SyncPlay/List');
    await post('pause-without-membership', 'Pause');
    await post('ping-without-membership', 'Ping', { Ping: 10 });
    await post('join-unknown', 'Join', { GroupId: missing });
    let created = await post('create', 'New', { GroupName: '\u0085 Together 中文 \u0085' });
    let group = fixtureString(created.body, 'GroupId');
    for (const [name, endpoint, source] of [
      ['empty-body', 'New', ''], ['null-body', 'New', 'null'], ['array-body', 'New', '[]'],
      ['null-name', 'New', '{"GroupName":null}'], ['long-name', 'New', JSON.stringify({ GroupName: 'x'.repeat(201) })],
      ['object-name', 'New', '{"GroupName":{}}'], ['bad-id', 'Join', '{"GroupId":"bad"}'],
      ['invalid-queue', 'SetNewQueue', '{"PlayingQueue":"x"}'], ['null-queue', 'SetNewQueue', '{"PlayingQueue":null}'],
      ['null-remove', 'RemoveFromPlaylist', '{"PlaylistItemIds":null}'], ['null-add', 'Queue', '{"ItemIds":null}'],
      ['null-guid-element', 'Queue', '{"ItemIds":[null]}'], ['bad-integer', 'MovePlaylistItem', '{"NewIndex":2147483648}'],
      ['bad-long', 'Seek', '{"PositionTicks":9223372036854775808}'], ['null-bool', 'SetIgnoreWait', '{"IgnoreWait":null}'],
      ['bad-when', 'Ready', '{"When":"2024-02-30T00:00:00Z"}'], ['null-when', 'Buffering', '{"When":null}'],
      ['bad-enum', 'SetRepeatMode', '{"Mode":"bad"}'], ['enum-overflow', 'SetShuffleMode', '{"Mode":2147483648}'],
      ['duplicate-invalid', 'Ping', '{"Ping":false,"Ping":1}']
    ] satisfies [unknown, unknown, unknown][]) await step(name, `/SyncPlay/${endpoint}`, { method: 'POST', source });
    await step('unsupported-content', '/SyncPlay/New', { method: 'POST', source: '{}', contentType: 'text/plain' });
    await step('get-group', `/SyncPlay/${group}`);
    await step('get-group-dashed', `/SyncPlay/${group.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5')}`);
    await post('other-session-authorized', 'Pause', undefined, 'c');
    await post('join-idle', 'Join', { GroupId: group }, 'b');
    await post('rejoin-idle', 'Join', { GroupId: group }, 'b');
    await post('ping-a', 'Ping', { Ping: 10000 }); await post('ping-b', 'Ping', { Ping: '10000' }, 'b');
    await step('deduplicated-participants', '/SyncPlay/List');
    const setQueue = (name: string) => post(name, 'SetNewQueue', { PlayingQueue: [movie, other, movie], PlayingItemPosition: 1, StartPositionTicks: 100000000 });
    await setQueue('play');
    const playlist = () => {
      const updates = [...records].reverse().flatMap(entry => Object.values(entry.messages).flat());
      const update = updates.find(message => fixtureValue(message, 'MessageType') === 'SyncPlayGroupUpdate' && fixtureValue(message, 'Data', 'Type') === 'PlayQueue');
      const queue = fixtureObject(requireFixture(update, 'PlayQueue update'), 'Data', 'Data');
      return { entries: fixtureArray(queue, 'Playlist'), index: queue.PlayingItemIndex };
    };
    let id = fixtureString(playlist().entries[1], 'PlaylistItemId');
    const ready = (name: string, actor: string, position = 100000000, playing = false, itemId = id) => post(name, 'Ready', { PlaylistItemId: itemId, When: '0001-01-01T00:00:00', PositionTicks: position, IsPlaying: playing }, actor);
    await ready('ready-wrong-item', 'a', 100000000, false, missing);
    await ready('ready-needs-seek', 'a', 0, true);
    await ready('ready-a', 'a'); await ready('ready-b', 'b');
    await step('playing-info', `/SyncPlay/${group}`);
    await post('unpause-playing', 'Unpause'); await post('pause-playing', 'Pause'); await post('pause-paused', 'Pause');
    await post('seek-paused', 'Seek', { PositionTicks: -1 }); await ready('ready-paused-a', 'a', 0); await ready('ready-paused-b', 'b', 0);
    await post('seek-runtime-clamp', 'Seek', { PositionTicks: '9223372036854775807' });
    await post('pause-waiting', 'Pause'); await post('unpause-waiting', 'Unpause'); await post('force-unpause', 'Unpause');
    await post('forced-buffer-ignored', 'Buffering', { PlaylistItemId: id });
    await post('stop-playing', 'Stop'); await post('stop-idle', 'Stop'); await post('seek-idle', 'Seek', { PositionTicks: 10 });
    await post('unpause-idle', 'Unpause'); await post('ignore-a', 'SetIgnoreWait', { IgnoreWait: true }); await post('ignore-b', 'SetIgnoreWait', { IgnoreWait: true }, 'b');
    await post('stop-after-ignore', 'Stop'); await post('restore-wait-a', 'SetIgnoreWait', { IgnoreWait: false }); await post('restore-wait-b', 'SetIgnoreWait', { IgnoreWait: false }, 'b');
    await setQueue('replace-queue'); id = fixtureString(playlist().entries[1], 'PlaylistItemId');
    await post('queue-next', 'Queue', { ItemIds: [other, movie], Mode: 'QueueNext' });
    await post('queue-unknown-mode', 'Queue', { ItemIds: [other], Mode: 77 });
    await post('queue-denied', 'Queue', { ItemIds: [missing] });
    await post('move-current', 'MovePlaylistItem', { PlaylistItemId: id, NewIndex: 2147483647 });
    await post('move-missing', 'MovePlaylistItem', { PlaylistItemId: missing, NewIndex: 0 });
    await post('repeat-unknown', 'SetRepeatMode', { Mode: 77 }); await post('repeat-default', 'SetRepeatMode', {});
    await post('repeat-one-next', 'NextItem', { PlaylistItemId: id });
    await post('sorted-redundant', 'SetShuffleMode', {});
    await post('repeat-all', 'SetRepeatMode', { Mode: 'RepeatAll' });
    await post('next-wrap', 'NextItem', { PlaylistItemId: id }); id = fixtureString(playlist().entries, Number(playlist().index), 'PlaylistItemId');
    await post('previous-wrap', 'PreviousItem', { PlaylistItemId: id }); id = fixtureString(playlist().entries, Number(playlist().index), 'PlaylistItemId');
    await post('next-stale-id', 'NextItem', { PlaylistItemId: missing });
    await post('set-missing', 'SetPlaylistItem', { PlaylistItemId: missing });
    await post('restore-current', 'SetPlaylistItem', { PlaylistItemId: id });
    await post('remove-before-current', 'RemoveFromPlaylist', { PlaylistItemIds: playlist().entries.slice(0, 2).map(item => fixtureString(item, 'PlaylistItemId')) });
    await post('clear-preserve-current', 'RemoveFromPlaylist', { ClearPlaylist: true });
    await post('clear-current', 'RemoveFromPlaylist', { ClearPlaylist: true, ClearPlayingItem: true });
    await post('empty-queue-rejected', 'SetNewQueue', {});
    await post('empty-guid-queue-rejected', 'SetNewQueue', { PlayingQueue: [empty] });
    await post('missing-queue-rejected', 'SetNewQueue', { PlayingQueue: [missing] });
    await post('wrong-index-queue-rejected', 'SetNewQueue', { PlayingQueue: [movie], PlayingItemPosition: -1 });
    await post('unknown-join-keeps-group', 'Join', {});
    created = await post('create-switches-group', 'New', { GroupName: 123 });
    const newGroup = fixtureString(created.body, 'GroupId');
    await step('two-groups', '/SyncPlay/List');
    await post('switch-join', 'Join', { GroupId: newGroup }, 'b'); group = newGroup;
    await step('one-group-after-switch', '/SyncPlay/List');
    await post('leave-b', 'Leave', undefined, 'b'); await post('leave-b-again', 'Leave', undefined, 'b');
    await post('leave-last', 'Leave'); await step('no-groups', '/SyncPlay/List');
    await post('in-group-policy-revoked', 'Seek', { PositionTicks: 0 }, 'b');
    return { records, raw, identities: { userId: actors.a.User.Id } };
  } finally { for (const ws of sockets) ws.terminate(); }
}

export function normalizeSyncPlay(recording: { records: readonly unknown[] }) {
  const groups = new Map<string, string>(), playlist = new Map<string, string>();
  type WireRecord = { name?: unknown; status?: unknown; body?: unknown; messages?: Record<string, unknown[]> };
  const records = recording.records.map(record => fixtureObject(record) as WireRecord);
  const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
  const isGuid = (value: unknown): value is string => typeof value === 'string' && /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/iu.test(value);
  const guid = (value: unknown) => isGuid(value) ? value.replaceAll('-', '').toLowerCase() : value;
  const register = (values: Map<string, string>, value: unknown, role: string) => {
    if (!isGuid(value)) return;
    const key = value.replaceAll('-', '').toLowerCase();
    if (key !== empty && !values.has(key)) values.set(key, `<${role}-${values.size}>`);
  };
  const reference = (values: Map<string, string>, value: unknown) => {
    const key = guid(value);
    return typeof key === 'string' ? values.get(key) ?? key : key;
  };
  type FieldRoles = Record<string, (value: unknown) => unknown>;
  const projectFields = (value: Record<string, unknown>, roles: FieldRoles) => Object.fromEntries(Object.entries(value)
    .map(([key, entry]) => [key, Object.hasOwn(roles, key) ? roles[key](entry) : entry]));
  const fields = (value: unknown, roles: FieldRoles) => object(value) ? projectFields(value, roles) : value;
  const isGroupInfo = (value: unknown): value is Record<string, unknown> & { GroupId: string; GroupName: string; Participants: unknown[] } => object(value) && typeof value.GroupId === 'string' && typeof value.GroupName === 'string'
    && Array.isArray(value.Participants) && Object.hasOwn(value, 'State') && Object.hasOwn(value, 'LastUpdatedAt');
  // Bind actual GroupInfo declarations and actual queue entries before their
  // references. GroupName, participant names and unknown GUID text are not IDs.
  for (const record of records) {
    for (const body of record.status === 200 ? Array.isArray(record.body) ? record.body : [record.body] : []) {
      if (isGroupInfo(body)) register(groups, body.GroupId, 'group');
    }
    for (const messages of Object.values(record.messages ?? {})) for (const message of messages) {
      if (!object(message) || message.MessageType !== 'SyncPlayGroupUpdate' || !object(message.Data)) continue;
      if (message.Data?.Type === 'GroupJoined' && isGroupInfo(message.Data.Data)) register(groups, message.Data.Data.GroupId, 'group');
      if (message.Data?.Type === 'PlayQueue' && object(message.Data.Data) && Array.isArray(message.Data.Data.Playlist)) {
        for (const item of message.Data.Data.Playlist) register(playlist, item.PlaylistItemId, 'playlist');
      }
    }
  }
  const time = (value: unknown) => {
    assert.ok(typeof value === 'string');
    assert.match(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/u);
    assert.ok(Number.isFinite(Date.parse(value))); return '<server-time>';
  };
  const group = (value: unknown) => reference(groups, value), playlistId = (value: unknown) => reference(playlist, value);
  const groupInfo = (value: unknown) => isGroupInfo(value) ? fields(value, { GroupId: group, LastUpdatedAt: time,
    // GetInfo enumerates a ConcurrentDictionary and then Distinct user names.
    // Sort only this membership list, preserving names and duplicate counts.
    Participants: values => Array.isArray(values) && values.every(value => typeof value === 'string') ? [...values].sort() : values,
  }) : value;
  const queue = (value: unknown) => fields(value, { LastUpdate: time,
    Playlist: values => Array.isArray(values) ? values.map(item => fields(item, { ItemId: guid, PlaylistItemId: playlistId })) : values,
  });
  const message = (value: unknown) => {
    if (!object(value) || (value.MessageType !== 'SyncPlayCommand' && value.MessageType !== 'SyncPlayGroupUpdate')) return value;
    const result = projectFields(value, { MessageId: value => { assert.ok(typeof value === 'string'); assert.match(value, /^[0-9a-f]{32}$/u); return '<MessageId>'; } });
    const updateType = fixtureValue(value.Data, 'Type');
    if (Object.hasOwn(value, 'Data')) result.Data = value.MessageType === 'SyncPlayCommand'
      ? fields(value.Data, { GroupId: group, PlaylistItemId: playlistId, When: time, EmittedAt: time })
      : fields(value.Data, { GroupId: group, Data: data => updateType === 'GroupJoined' ? groupInfo(data)
        : updateType === 'PlayQueue' ? queue(data) : updateType === 'GroupLeft' ? group(data) : data });
    return result;
  };
  return records.map(record => {
    let body = projectProblemTrace(record.body, record.status);
    if (record.status === 200) {
      if (record.name === 'public-clock') body = fields(body, { RequestReceptionTime: time, ResponseTransmissionTime: time });
      else if (Array.isArray(body) && body.every(isGroupInfo)) {
        // The group dictionary's enumeration order is not a protocol order.
        body = body.map(groupInfo).sort((a, b) => fixtureString(a, 'GroupId').localeCompare(fixtureString(b, 'GroupId')));
      } else body = groupInfo(body);
    }
    return { ...record, ...(Object.hasOwn(record, 'body') ? { body } : {}),
      ...(Object.hasOwn(record, 'messages') ? { messages: Object.fromEntries(Object.entries(record.messages!)
        .map(([actor, values]) => [actor, values.map(message)])) } : {}) };
  });
}
