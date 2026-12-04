import { fixtureString, requireFixture } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';

import type { LosslessJsonValue } from '../../src/core/json.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';

const positionTicks = 123456789n;

// This consumer exercises the public disconnect path. It is not a frozen
// recording or a claim that a native instance ran alongside this scenario.
export async function recordSyncPlayDisconnect(origin: string) {
  const actors: Record<string, { token: string; messages: Array<{ MessageType?: string; }> ; socket?: WebSocket; }> = {}, sockets: Array<WebSocket> = [], requests: Array<{ status: number; bodyText: string; body: LosslessJsonValue; route: string; actor: string; }> = [] as { status: number; bodyText: string; body: LosslessJsonValue; route: string; actor: string; }[], raw: Array<{ actor: string; message: unknown }> = [] as { actor: string; message: LosslessJsonValue; }[], socketErrors: Array<{ message: string; code: unknown }> = [] as { message: string; code: unknown; }[];
  const header = (actor: string) => `MediaBrowser Client="SyncPlayDisconnect", Device="Isolated", DeviceId="sync-disconnect-${actor}", Version="1"${actors[actor]?.token ? `, Token="${actors[actor].token}"` : ''}`;
  const request = async (route: string, actor: string, body: { Username?: string; Pw?: string; GroupName?: string; PlayingQueue?: string[]; StartPositionTicks?: bigint; PositionTicks?: bigint; When?: string; IsPlaying?: boolean } | undefined) => {
    const response = await fetch(origin + route, { method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(10000),
      headers: { Authorization: header(actor), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : stringifyNativeJson(body) });
    const bodyText = await response.text();
    return { status: response.status, bodyText, body: bodyText === '' ? null : parseLosslessJson(bodyText) };
  };
  const call = async (route: string, actor: string, body: { GroupName?: string; GroupId?: unknown; PlayingQueue?: string[]; StartPositionTicks?: bigint; Username?: string; Pw?: string; PositionTicks?: bigint; When?: string; IsPlaying?: boolean } | undefined, status: number) => {
    const result = await request(route, actor, body);
    requests.push({ route, actor, ...result }); assert.equal(result.status, status, route);
    return result;
  };
  const waitFor = async <Result>(condition: () => Result) => {
    const deadline = performance.now() + 10000;
    while (!await condition()) {
      assert.ok(performance.now() < deadline, 'The public SyncPlay disconnect state did not settle.');
      await delay(20);
    }
  };
  const disconnect = async (actor: string) => {
    const socket = requireFixture(actors[actor].socket, 'active SyncPlay socket');
    const closed = once(socket, 'close'); socket.terminate(); await closed;
  };
  let waiting, playing, finalGroups;
  try {
    for (const actor of ['ready', 'buffering', 'observer']) {
      const login = await request('/Users/AuthenticateByName', actor, { Username: 'CoreFlowAdmin', Pw: 'isolated-core-flow-password' });
      assert.equal(login.status, 200);
      const token = fixtureString(login.body, 'AccessToken');
      actors[actor] = { token, messages: [] };
      if (actor === 'observer') continue;
      const socket = new WebSocket(`${origin.replace('http', 'ws')}/socket?ApiKey=${token}`); sockets.push(socket);
      actors[actor].socket = socket;
      socket.on('error', error => socketErrors.push({ message: error.message, code: failureProperty(error, 'code') }));
      socket.on('message', bytes => {
        const message = parseLosslessJson(bytes.toString()); raw.push({ actor, message });
        actors[actor].messages.push((message as { MessageType?: string; }));
      });
      await once(socket, 'open');
      await waitFor(() => actors[actor].messages.some((message) => message.MessageType === 'ForceKeepAlive'));
    }
    const group = (await call('/SyncPlay/New', 'ready', { GroupName: 'Disconnect recovery' }, 200)).body as { GroupId: unknown };
    await call('/SyncPlay/Join', 'buffering', { GroupId: group!.GroupId }, 204);
    await call('/SyncPlay/SetNewQueue', 'ready', { PlayingQueue: ['22222222222222222222222222222222'], StartPositionTicks: positionTicks }, 204);
    await waitFor(() => actors.ready.messages.some((message) => (message as { Data: { Type: unknown } }).Data?.Type === 'PlayQueue'));
    const playlist = fixtureValue(fixtureValue(actors.ready.messages.find((message) => (message as { Data: { Type: unknown } }).Data?.Type === 'PlayQueue')!, "Data"), "Data");
    await call('/SyncPlay/Ready', 'ready', testDouble<NonNullable<Parameters<typeof call>[2]>>({ PlaylistItemId: fixtureValue(playlist, "Playlist", 0, "PlaylistItemId"),
      PositionTicks: positionTicks, When: '0001-01-01T00:00:00Z', IsPlaying: false }), 204);
    waiting = (await call(`/SyncPlay/${group!.GroupId}`, 'observer', undefined, 200)).body;
    assert.equal((waiting! as Record<string, unknown>).State, 'Waiting');
    const beforeDisconnect = actors.ready.messages.length;
    await disconnect('buffering');
    await waitFor(async () => {
      playing = (await call(`/SyncPlay/${group!.GroupId}`, 'observer', undefined, 200)).body;
      return fixtureValue(playing, "State") === 'Playing';
    });
    await waitFor(() => actors.ready.messages.slice(beforeDisconnect).some((message) => (message as { Data: { Type: unknown } }).Data?.Type === 'UserLeft')
      && actors.ready.messages.slice(beforeDisconnect).some((message) => message.MessageType === 'SyncPlayCommand' && fixtureValue(message, "Data", "Command") === 'Unpause'));
    const recovery = actors.ready.messages.slice(beforeDisconnect);
    assert.ok(recovery.filter((message) => message.MessageType === 'SyncPlayCommand').every((message) => BigInt((fixtureValue(message, "Data", "PositionTicks") as string | number | bigint | boolean)) === positionTicks));
    await disconnect('ready');
    await waitFor(async () => {
      finalGroups = (await call('/SyncPlay/List', 'observer', undefined, 200)).body;
      return fixtureValue(finalGroups, "length") === 0;
    });
    assert.deepEqual(socketErrors, []);
    return { requests, raw, states: { waiting, playing, finalGroups },
      cleanup: { clientSocketsClosed: sockets.every(socket => socket.readyState === WebSocket.CLOSED) } };
  } finally {
    await Promise.all(sockets.map(socket => {
      if (socket.readyState === WebSocket.CLOSED) return;
      const closed = new Promise<void>(resolve => socket.once('close', resolve)); socket.terminate(); return closed;
    }));
  }
}
