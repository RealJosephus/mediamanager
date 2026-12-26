import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { EmbyCaptureScenario } from './emby-section-items-scenario.mts';

// The Web player reports an index even when no PlaylistItemId is present.
// Include two occurrences of the same track so a lookup by item cannot pass.
export async function capturePlayQueue({ call, reader, other, token, otherToken, items, report }: EmbyCaptureScenario) {
  const ids = [...items].sort((a, b) => a.Name.localeCompare(b.Name)).map(item => item.Id);
  assert.equal(new Set(ids).size, 3);
  report.identities.items = ids;
  await call('receiver-capabilities', '/Sessions/Capabilities/Full', { token, method: 'POST', body: {
    PlayableMediaTypes: ['Audio', 'Video'], SupportsMediaControl: true,
    SupportedCommands: ['SetCurrentPlaylistItem', 'MovePlaylistItem', 'RemoveFromPlaylist', 'SetShuffle'],
  } });
  type Session = { Id: string; UserId: string; DeviceId: string };
  const sessions = (await call<Session[]>('sessions', '/Sessions')).bodyJson;
  const target = sessions?.find(row => row.UserId === reader.Id);
  assert.ok(target?.Id);
  const id = encodeURIComponent(target.Id);
  const queue = '/Sessions/PlayQueue?Id=' + id;
  const state = '/Sessions?Id=' + id;
  await call('empty', queue, { token });
  await call('missing-id', '/Sessions/PlayQueue', { token });
  await call('unknown-id', '/Sessions/PlayQueue?Id=00000000000000000000000000000000', { token });
  const entries = [ids[0], ids[1], ids[0], ids[2]].map((Id, index) => ({ Id, PlaylistItemId: 'playlistItem' + index }));
  const base = { ItemId: ids[0], MediaSourceId: ids[0], PlayMethod: 'DirectPlay', CanSeek: true,
    PlaySessionId: '0123456789abcdef0123456789abcdef', IsPaused: true, PositionTicks: 2100000, Shuffle: false };
  const observe = async (label: string, extra: object, phase = '/Progress') => {
    await call(label + '-report', '/Sessions/Playing' + phase, { method: 'POST', token, body: { ...base, ...extra } });
    await call(label + '-session', state, { token });
    await call(label + '-queue', queue, { token });
  };
  const positions = { PlaylistIndex: 2, PlaylistLength: entries.length };
  await observe('start', { ...positions, NowPlayingQueue: entries }, '');
  await call('administrator', queue);
  await call('other-user', queue, { token: otherToken });
  await call('unauthenticated', queue, { token: null });
  await call('lowercase', '/Sessions/PlayQueue?id=' + id, { token });
  await call('page', queue + '&StartIndex=1&Limit=2', { token });
  await call('other-policy', '/Users/' + other.Id + '/Policy', { method: 'POST',
    body: { ...other.Policy, EnableRemoteControlOfOtherUsers: true } });
  await call('other-controller', queue, { token: otherToken });
  for (const [Name, Arguments] of [
    ['SetCurrentPlaylistItem', { PlaylistItemId: entries[2].PlaylistItemId }],
    ['MovePlaylistItem', { PlaylistItemId: entries[3].PlaylistItemId, NewIndex: '1' }],
    ['RemoveFromPlaylist', { PlaylistItemIds: entries[1].PlaylistItemId + ',' + entries[3].PlaylistItemId }],
  ] as const) {
    await call('command-' + Name, '/Sessions/' + id + '/Command', { method: 'POST', token: otherToken, body: { Name, Arguments } });
  }
  await delay(400);
  await observe('time', { ...positions, EventName: 'timeupdate' });
  await observe('reordered', { ...positions, PlaylistIndex: 1, EventName: 'playlistitemmove',
    NowPlayingQueue: [entries[0], entries[2], entries[1], entries[3]] });
  await observe('removed', { PlaylistIndex: 0, PlaylistLength: 2, EventName: 'playlistitemremove',
    PlaylistItemIds: [entries[0].PlaylistItemId, entries[1].PlaylistItemId], NowPlayingQueue: [entries[2], entries[3]] });
  await observe('occurrence', { ...positions, NowPlayingQueue: entries, PlaylistItemId: entries[2].PlaylistItemId });
  await observe('partial', { EventName: 'pause' });
  await observe('unknown-track', { ...positions, NowPlayingQueue: [...entries.slice(0, 3), { Id: '2147483000', PlaylistItemId: 'missing' }] });
  await observe('stopped', { ...positions, NowPlayingQueue: entries }, '/Stopped');
  // Compare Play requests with the actual Play payloads sent to the
  // authenticated receiver. The last occurrence cannot be identified by ID.
  const repeated = [ids[0], ids[1], ids[0]].join(',');
  for (const [label, playCommand, itemIds, extra] of [
    ['single', 'PlayNow', ids[0]!, {}],
    ['pair', 'PlayNow', ids.slice(0, 2).join(','), { startIndex: '1' }],
    ['repeat', 'PlayNow', repeated, { startIndex: '2' }],
    ['version', 'PlayNow', repeated, { startIndex: '2', mediaSourceId: ids[0]!, startPositionTicks: '25000000' }],
    ['next', 'PlayNext', repeated, {}],
    ['last', 'PlayLast', repeated, {}],
  ] as const) {
    const query = new URLSearchParams({ playCommand, itemIds, ...extra });
    const request = await call('send-' + label, '/Sessions/' + id + '/Playing?' + query, {
      method: 'POST', token: otherToken,
    });
    assert.equal(request.status, 204);
  }
  await delay(400);
}
