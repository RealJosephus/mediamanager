import type { LosslessJsonValue } from '../../src/core/json.js';
import { fixtureString, fixtureValue } from '../helpers/required-fixture.ts';


import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { setTimeout as delay } from 'node:timers/promises';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';

export async function recordSyncPlayWait(origin: string) {
  type Update = { MessageType: string; Data: { Type: string; Data: { Playlist: { PlaylistItemId: string }[] } } };
  const actors: Record<string, { token: string; messages: Update[]; groupId?: string; playlistId?: string }> = {}, sockets: WebSocket[] = [];
  const records: Array<{ name: string; status: number; body: LosslessJsonValue; messages: Record<string, Update[]> }> = [];
  const raw: Array<{ actor: string; message: unknown }> = [];
  async function call(route: string, actor: string, body?: { Username?: string; Pw?: string;  GroupName?: undefined | string; PlayingQueue?: undefined | string[]; StartPositionTicks?: undefined | number; PlaylistItemId?: unknown }) {
    const response = await fetch(origin + route, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `MediaBrowser Client="SyncPlayWait", Device="Isolated", DeviceId="sync-wait-${actor}", Version="1"${actors[actor]?.token ? `, Token="${actors[actor].token}"` : ''}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : stringifyNativeJson(body) });
    const text = await response.text(); let value: LosslessJsonValue = text; try { value = parseLosslessJson(text); } catch {}
    return { status: response.status, body: value };
  }
  async function step(name: string, route: string, actor: string, body?: { GroupName?: string; PlayingQueue?: string[]; StartPositionTicks?: number; PlaylistItemId?: unknown }) {
    const response = await call(route, actor, body); await delay(70);
    records.push({ name, ...response, messages: Object.fromEntries(Object.entries(actors).map(([key, value]) => [key, value.messages.splice(0)] as const)) });
    return response.body;
  }
  try {
    for (const actor of ['playing', 'paused']) {
      const login = await call('/Users/AuthenticateByName', actor, { Username: 'CoreFlowAdmin', Pw: 'isolated-core-flow-password' }); assert.equal(login.status, 200);
      actors[actor] = { token: fixtureString(login.body, 'AccessToken'), messages: [] };
      const ws = new WebSocket(`${origin.replace('http', 'ws')}/socket?ApiKey=${actors[actor].token}`); sockets.push(ws);
      ws.on('message', bytes => { const message = parseLosslessJson(bytes.toString()) as Update; raw.push({ actor, message }); if (message.MessageType.startsWith('SyncPlay')) actors[actor].messages.push(message); });
      await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    }
    for (const actor of ['playing', 'paused']) {
      const group = await step(`create-${actor}`, '/SyncPlay/New', actor, { GroupName: actor }); actors[actor].groupId = fixtureString(group, 'GroupId');
      await step(`queue-${actor}`, '/SyncPlay/SetNewQueue', actor, { PlayingQueue: ['22222222222222222222222222222222'], StartPositionTicks: 123456789 });
      actors[actor].playlistId = records.at(-1)!.messages[actor].find((message) => message.Data.Type === 'PlayQueue')!.Data.Data.Playlist[0].PlaylistItemId;
      if (actor === 'paused') await step('pause-waiting', '/SyncPlay/Pause', actor, {});
    }
    const started = performance.now();
    await step('repeat-buffer-keeps-deadline', '/SyncPlay/Buffering', 'playing', { PlaylistItemId: actors.playing.playlistId });
    await delay(31500);
    const waitedMs = performance.now() - started;
    await step('playing-timeout', `/SyncPlay/${actors.playing.groupId}`, 'playing');
    await step('paused-timeout', `/SyncPlay/${actors.paused.groupId}`, 'paused');
    await step('late-buffer-ignored', '/SyncPlay/Buffering', 'playing', { PlaylistItemId: actors.playing.playlistId });
    await step('late-ready-resumes-client', '/SyncPlay/Ready', 'playing', { PlaylistItemId: actors.playing.playlistId });
    await step('new-item-restores-wait', '/SyncPlay/SetPlaylistItem', 'playing', { PlaylistItemId: actors.playing.playlistId });
    await step('waiting-again', `/SyncPlay/${actors.playing.groupId}`, 'playing');
    assert.equal(fixtureValue(records.find(entry => entry.name === 'playing-timeout')!.body, 'State'), 'Playing');
    assert.equal(fixtureValue(records.find(entry => entry.name === 'paused-timeout')!.body, 'State'), 'Paused');
    assert.equal(fixtureValue(records.at(-1)!.body, 'State'), 'Waiting');
    return { records, raw, waitedMs };
  } finally { for (const ws of sockets) ws.terminate(); }
}
