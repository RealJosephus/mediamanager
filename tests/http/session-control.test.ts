import { fixtureArray, requireFixture, fixtureValue } from '../helpers/required-fixture.ts';

import type { LosslessFixture } from '../helpers/lossless-fixture.ts';

import { fixtureField } from '../helpers/required-fixture.ts';
import type { LosslessJsonValue } from '../../src/core/json.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { setTimeout as delay } from 'node:timers/promises';
import { tableDefinition } from '../../src/database/model.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { getNewItemId } from '../../src/core/identity.js';
import { record } from '../sessions/control-scenario.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestRow } from '../database/postgres-fixture.ts';
import { projectSessionControlRecord } from '../sessions/control-projection.ts';

function movie() {
  const defaults = Object.fromEntries(tableDefinition('BaseItems').columns.map(column => [column.name,
    column.clrType.replace('?', '') === 'DateTime' ? '2026-09-26 00:00:00' : column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : column.clrType === 'long' ? 0n : 0] as const));
  return { ...defaults, Id: '22222222-2222-2222-2222-222222222222', Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Name: 'Movie', CleanName: 'movie', SortName: 'movie', Data: '{}', MediaType: 'Video', Path: 'Z:\\Isolated\\movie.mkv', IsFolder: false };
}
async function setup<Value extends object = {}>(configuration: Value = {} as Value, { metadata = false }: { metadata?: boolean } = {}) {
  const database = await createPostgresTestDatabase(null, 'session_control');
  let stateRoot: string | null, runtime: Awaited<ReturnType<typeof createTestRuntime>>, close: () => Promise<void>, closePromise;
  const dispose = () => closePromise ??= (async () => {
    try { if (close) await close(); else await database.close(); }
    finally {
      try { await dropPostgresTestDatabase(database); }
      finally {
        if (stateRoot) {
          const resolved = path.resolve(stateRoot);
          assert.equal(path.dirname(resolved), path.resolve(tmpdir()));
          assert.ok(path.basename(resolved).startsWith('mediamanager-session-mix-'));
          await rm(resolved, { recursive: true, force: true });
        }
      }
    }
  })();
  try {
  stateRoot = metadata ? await mkdtemp(path.join(tmpdir(), 'mediamanager-session-mix-')) : null;
  runtime = await createTestRuntime({ database, ...(stateRoot ? {
    programDataPath: path.join(stateRoot, 'instance'), configurationDirectoryPath: path.join(stateRoot, 'config'),
  } : {}), configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true, ...configuration }, serverId: 'session-control-test' });
  close = runtime.close.bind(runtime);
  runtime.close = dispose;
  await database.insert('BaseItems', movie());
  const user = await runtime.users.createUser({ Name: 'CoreFlowAdmin', Password: 'isolated-core-flow-password' });
  await runtime.users.updatePolicy(user.Id, { ...requireFixture(await runtime.users.getUser(user.Id), 'persisted test user').Policy, IsAdministrator: true });

  return { runtime, database, origin: `http://127.0.0.1:${runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port}`, user };
  } catch (error) {
    try { await dispose(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Session fixture construction and cleanup failed.'); }
    throw error;
  }
}
async function controlledSession(runtime: Pick<import('../helpers/runtime.ts').TestRuntime, 'authentication' | 'sessions'>, deviceId: string) {
  const login = await runtime.authentication.login({ Username: 'CoreFlowAdmin', Pw: 'isolated-core-flow-password' },
    { Client: 'UserViewPlaybackTest', Device: 'Device', DeviceId: deviceId, Version: '1.0' }, { remoteEndPoint: '127.0.0.1' });
  const messages: Array<{ messageType: unknown; messageId: string; data: { ItemIds: unknown; PlayCommand: unknown; } }> = [];
  runtime.sessions.attachController(login.SessionInfo.Id, {
    isActive: () => true,
    supportsMediaControl: true,
    sendMessage: async (messageType: string, messageId: string, data: unknown) => { messages.push({ messageType, messageId, data: data as { ItemIds: unknown; PlayCommand: unknown; } }); }
  });
  return { login, messages };
}
test('remote playback commands and socket lifecycle reproduce the actual native HTTP/WebSocket recording', async () => {
  const { runtime, origin } = await setup();
  try {
    const expected = parseLosslessJson(await readFile(new URL('../sessions/fixtures/remote-control-reference.json', import.meta.url), 'utf8')) as LosslessFixture<typeof import('../sessions/fixtures/remote-control-reference.json'), 'SeekPositionTicks' | 'StartPositionTicks'>;
    const actual = await record(origin);
    assert.equal(actual.records.length, expected!.records.length);
    for (let index = 0; index < expected!.records.length; index++) assert.deepEqual(
      projectSessionControlRecord(actual.records[index], actual.identities),
      projectSessionControlRecord(expected!.records[index], expected!.identities), expected!.records[index].name);
    assert.equal((fixtureValue(actual.records.find(entry => entry.name === 'seek-wire')!.body, "Data") as Record<string, unknown>).SeekPositionTicks, 9007199254740993n);
  } finally { await runtime.close(); }
});

test('a queued cast cannot cross a receiver or sender sign-in or a revoked playback grant', { timeout: 90000 }, async t => {
  const { runtime, origin, user } = await setup();
  t.after(() => runtime.close());
  let sender = await controlledSession(runtime, 'cast-sender');
  let receiver = await controlledSession(runtime, 'cast-receiver');
  const cast = async () => {
    const response = await fetch(origin + '/Sessions/' + receiver.login.SessionInfo.Id +
      '/Playing?playCommand=PlayNow&itemIds=' + movie().Id, { method: 'POST', signal: t.signal, headers: {
      Authorization: 'MediaBrowser Client="UserViewPlaybackTest", Device="Device", DeviceId="cast-sender", Version="1.0", Token="' +
        sender.login.AccessToken + '"',
    } });
    await response.body?.cancel();
    return response.status;
  };
  const duringSelection = async (change: () => Promise<void>) => {
    const filter = runtime.library.filterPlaybackItems.bind(runtime.library);
    const selected = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    runtime.library.filterPlaybackItems = async (db, items, viewer) => {
      const visible = await filter(db, items, viewer);
      runtime.library.filterPlaybackItems = filter;
      selected.resolve();
      await resume.promise;
      return visible;
    };
    const pending = cast();
    try {
      await Promise.race([selected.promise, pending.then(status => assert.fail('Unexpected early response ' + status))]);
      await change();
    } finally {
      runtime.library.filterPlaybackItems = filter;
      resume.resolve();
    }
    return pending;
  };
  const original = receiver;
  assert.equal(await duringSelection(async () => {
    await runtime.sessions.endSession(receiver.login.SessionInfo.Id);
    receiver = await controlledSession(runtime, 'cast-receiver');
    assert.equal(receiver.login.SessionInfo.Id, original.login.SessionInfo.Id);
  }), 404);
  assert.equal(await duringSelection(async () => {
    const previous = sender.login.SessionInfo.Id;
    await runtime.sessions.endSession(previous);
    sender = await controlledSession(runtime, 'cast-sender');
    assert.equal(sender.login.SessionInfo.Id, previous);
  }), 404);
  const { Policy } = requireFixture(await runtime.users.getUser(user.Id), 'persisted test user');
  assert.equal(await duringSelection(async () => {
    await runtime.users.updatePolicy(user.Id, { ...Policy, EnableMediaPlayback: false });
  }), 403);
  assert.equal((await cast()), 400);
  assert.deepEqual(original.messages.filter(message => message.messageType === 'Play'), []);
  assert.deepEqual(receiver.messages.filter(message => message.messageType === 'Play'), []);
  await runtime.users.updatePolicy(user.Id, Policy);
  assert.equal(await cast(), 204);
  assert.deepEqual(receiver.messages.filter(message => message.messageType === 'Play').map(message => message.data.ItemIds),
    [[movie().Id.replaceAll('-', '')]]);

  const viewing = () => runtime.sessions.reportViewing(receiver.login.SessionInfo.Id, movie().Id,
    { controllingSessionId: sender.login.SessionInfo.Id });
  const dto = runtime.library.getItemDto.bind(runtime.library);
  runtime.library.getItemDto = async (...args) => {
    const snapshot = await dto(...args);
    runtime.library.getItemDto = dto;
    await runtime.users.updatePolicy(user.Id, { ...Policy, EnableAllFolders: false, EnabledFolders: [] });
    return snapshot;
  };
  try { await assert.rejects(viewing(), { status: 403 }); }
  finally { runtime.library.getItemDto = dto; }
  assert.equal(runtime.sessions.getSession(receiver.login.SessionInfo.Id).NowViewingItem, null);
  await runtime.users.updatePolicy(user.Id, Policy);
  await viewing();
  assert.equal(fixtureValue(runtime.sessions.getSession(receiver.login.SessionInfo.Id).NowViewingItem, 'Id'), movie().Id.replaceAll('-', ''));
});

test('session viewer reviews bind the login, playback and membership without invalidating on progress', async t => {
  const { runtime, origin, user } = await setup();
  t.after(() => runtime.close());
  const screen = await controlledSession(runtime, 'living-room');
  const id = screen.login.SessionInfo.Id;
  const viewer = await runtime.users.createUser({ Name: 'Guest', Password: 'guest-password' });
  const guest = await runtime.authentication.login({ Username: 'Guest', Pw: 'guest-password' },
    { Client: 'UserViewPlaybackTest', Device: 'Device', DeviceId: 'guest', Version: '1.0' }, { remoteEndPoint: '127.0.0.1' });
  const key = await runtime.apiKeys.create('ViewerManagement');
  const path = '/Sessions/' + id + '/User/' + viewer.Id;
  const request = async (method: string, etag?: string, token = screen.login.AccessToken, device = 'living-room', prefix = '') => {
    const response = await fetch(origin + prefix + path, { method, signal: t.signal, headers: {
      Authorization: 'MediaBrowser Client="UserViewPlaybackTest", Device="Device", DeviceId="' + device + '", Version="1.0", Token="' + token + '"',
      ...(etag && { 'If-Match': etag }),
    } });
    const body = await response.text();
    return { status: response.status, etag: response.headers.get('etag'), body };
  };
  const read = async (token = screen.login.AccessToken, device = 'living-room') => {
    const reply = await request('GET', undefined, token, device);
    assert.equal(reply.status, 200);
    assert.ok(reply.etag);
    assert.match(reply.etag, /^"[0-9a-f]{64}"$/u);
    return { etag: reply.etag, value: parseLosslessJson(reply.body) };
  };
  assert.equal((await request('GET', undefined, guest.AccessToken, 'guest')).status, 403);
  assert.equal((await request('GET', undefined, screen.login.AccessToken, 'living-room', '/emby')).status, 404);
  const initial = await read();
  assert.deepEqual(initial.value, {
    Session: { Id: id, UserId: user.Id, UserName: 'CoreFlowAdmin', DeviceId: 'living-room', DeviceName: 'Device',
      Client: 'UserViewPlaybackTest', AdditionalUsers: [] },
    User: { Id: viewer.Id, Name: 'Guest' },
  });
  assert.equal((await request('POST', initial.etag, key.AccessToken, 'dashboard')).status, 412);
  assert.equal((await request('POST', 'invalid')).status, 400);
  const report = { ItemId: movie().Id, PlaySessionId: 'evening', PositionTicks: 0 };
  await runtime.sessions.playbackStart(id, report);
  assert.equal((await request('POST', initial.etag)).status, 412);
  const playing = await read();
  assert.deepEqual(fixtureValue(playing.value!, 'Session', 'NowPlayingItem'), { Id: movie().Id.replaceAll('-', ''), Name: 'Movie' });
  await runtime.sessions.playbackProgress(id, { ...report, PositionTicks: 65000000 });
  assert.equal((await read()).etag, playing.etag);
  const pair = await Promise.all([request('POST', playing.etag), request('POST', playing.etag)]);
  assert.deepEqual(pair.map(reply => reply.status).toSorted(), [204, 412]);
  const attached = await read(key.AccessToken, 'dashboard');
  assert.deepEqual(fixtureValue(attached.value!, 'Session', 'AdditionalUsers'), [{ UserId: viewer.Id, UserName: 'Guest' }]);
  assert.equal((await request('DELETE', attached.etag, key.AccessToken, 'dashboard')).status, 204);
  const vacant = await read(key.AccessToken, 'dashboard');
  assert.equal((await request('POST', vacant.etag, key.AccessToken, 'dashboard')).status, 204);
  assert.equal((await request('DELETE', attached.etag, key.AccessToken, 'dashboard')).status, 412);
  const playback = await read();
  await runtime.sessions.playbackStopped(id, report);
  await runtime.sessions.playbackStart(id, report);
  assert.equal((await request('DELETE', playback.etag)).status, 412);
  const current = await read();
  const lookup = runtime.users.getUser.bind(runtime.users);
  let rejoined = false;
  runtime.users.getUser = async account => {
    const selected = await lookup(account);
    if (selected?.Username === 'Guest') {
      runtime.users.getUser = lookup;
      await runtime.sessions.removeUser(id, viewer.Id);
      await runtime.sessions.addUser(id, viewer.Id);
      rejoined = true;
    }
    return selected;
  };
  try { assert.equal((await request('DELETE', current.etag)).status, 412); }
  finally { runtime.users.getUser = lookup; }
  assert.equal(rejoined, true);
  assert.equal(runtime.sessions.getSession(id).AdditionalUsers.length, 1);
  const named = await read();
  await runtime.users.updateUser(viewer.Id, { Name: 'New guest' });
  assert.equal((await request('DELETE', named.etag)).status, 412);
  assert.deepEqual(runtime.sessions.getSession(id).AdditionalUsers, [{ UserId: viewer.Id, UserName: 'New guest' }]);
  await runtime.sessions.playbackStopped(id, report);
  assert.equal((await request('DELETE')).status, 204);
  const before = await read(key.AccessToken, 'dashboard');
  await runtime.sessions.endSession(id);
  const replacement = await controlledSession(runtime, 'living-room');
  assert.equal(replacement.login.SessionInfo.Id, id);
  assert.equal((await request('POST', before.etag, key.AccessToken, 'dashboard')).status, 412);
  assert.deepEqual(runtime.sessions.getSession(id).AdditionalUsers, []);
});

test('a remote viewer can review, join and leave only their own membership on an authorized screen', async t => {
  const { runtime, origin, user } = await setup();
  const screen = await runtime.authentication.login({ Username: 'CoreFlowAdmin', Pw: 'isolated-core-flow-password' },
    { Client: 'Jellyfin Web', Device: 'Receiver', DeviceId: 'den', Version: '1.0' }, { remoteEndPoint: '127.0.0.1' });
  const socket = new WebSocket(origin.replace('http', 'ws') + '/socket?ApiKey=' + screen.AccessToken);
  t.after(async () => { socket.terminate(); await runtime.close(); });
  await once(socket, 'message', { signal: AbortSignal.timeout(10000) });
  const capabilities = async (enabled: boolean) => {
    const reply = await fetch(origin + '/Sessions/Capabilities/Full', {
      method: 'POST', headers: { 'X-Emby-Token': screen.AccessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ SupportsMediaControl: enabled, SupportsPersistentIdentifier: true, PlayableMediaTypes: ['Video'] }),
    });
    assert.equal(reply.status, 204);
  };
  await capabilities(true);
  const id = screen.SessionInfo.Id;
  const viewer = await runtime.users.createUser({ Name: 'MyViewer', Password: 'personal-device' });
  const other = await runtime.users.createUser({ Name: 'AnotherPrivateViewer' });
  const grant = { ...viewer.Policy, IsAdministrator: false, EnableRemoteControlOfOtherUsers: true, EnableAllDevices: true };
  const revoked = { ...grant, EnableRemoteControlOfOtherUsers: false };
  await runtime.users.updatePolicy(viewer.Id, revoked);
  const own = await runtime.authentication.login({ Username: viewer.Name, Pw: 'personal-device' },
    { Client: 'Jellyfin Web', Device: 'Handset', DeviceId: 'handset', Version: '1.0' }, { remoteEndPoint: '127.0.0.1' });
  const headers = { 'X-Emby-Token': own.AccessToken };
  const visible = async () => {
    const list = await fetch(origin + '/Sessions?controllableByUserId=' + viewer.Id, { headers });
    assert.equal(list.status, 200);
    return (await list.json() as { Id: string }[]).some(row => row.Id === id);
  };
  const request = async (method: string, etag?: string, target = viewer.Id) => {
    const reply = await fetch(origin + '/Sessions/' + id + '/User/' + target, {
      method, signal: t.signal, headers: { ...headers, ...(etag && { 'If-Match': etag }) },
    });
    const body = await reply.text();
    assert.equal(body.includes(other.Id) || body.includes(other.Name), false);
    assert.equal(body.includes('Z:\\') || body.includes('AccessToken'), false);
    return { status: reply.status, tag: reply.headers.get('etag'), body };
  };
  const review = async (joined: boolean) => {
    const reply = await request('GET');
    assert.equal(reply.status, 200);
    assert.ok(reply.tag);
    const { Session, User } = JSON.parse(reply.body);
    assert.deepEqual(User, { Id: viewer.Id, Name: viewer.Name });
    assert.equal(Session.Id, id);
    assert.equal(Session.UserId, user.Id);
    assert.deepEqual(Session.AdditionalUsers, joined ? [{ UserId: viewer.Id, UserName: viewer.Name }] : []);
    assert.deepEqual(Session.NowPlayingItem, { Id: movie().Id.replaceAll('-', ''), Name: 'Movie' });
    return reply.tag;
  };
  await runtime.sessions.addUser(id, other.Id);
  await runtime.sessions.playbackStart(id, { ItemId: movie().Id, PlaySessionId: 'sharing', PositionTicks: 0 });
  assert.equal(await visible(), false);
  assert.equal((await request('GET')).status, 403);
  await runtime.users.updatePolicy(viewer.Id, { ...grant, EnableAllDevices: false, EnabledDevices: ['handset'] });
  assert.equal(await visible(), false);
  assert.equal((await request('GET')).status, 403);
  await runtime.users.updatePolicy(viewer.Id, grant);
  assert.equal(await visible(), true);
  const before = await review(false);
  for (const method of ['GET', 'POST', 'DELETE']) {
    assert.equal((await request(method, before, other.Id)).status, 403);
    assert.equal((await request(method, before, user.Id)).status, 403);
  }
  await runtime.sessions.removeUser(id, other.Id);
  await runtime.sessions.addUser(id, other.Id);
  assert.equal((await request('POST', before)).status, 412);
  const whileVisible = await review(false);
  await capabilities(false);
  assert.equal(await visible(), false);
  assert.equal((await request('POST', whileVisible)).status, 403);
  await capabilities(true);
  const prior = await review(false);
  const lookup = runtime.users.getUser.bind(runtime.users);
  let changed = false;
  runtime.users.getUser = async account => {
    const selected = await lookup(account);
    if (selected?.Username === user.Name) {
      runtime.users.getUser = lookup;
      await runtime.users.updatePolicy(viewer.Id, revoked);
      changed = true;
    }
    return selected;
  };
  try { assert.equal((await request('POST', prior)).status, 403); }
  finally { runtime.users.getUser = lookup; }
  assert.equal(changed, true);
  assert.deepEqual(runtime.sessions.getSession(id).AdditionalUsers.map(entry => entry.UserId), [other.Id]);
  await runtime.users.updatePolicy(viewer.Id, grant);
  const join = await review(false);
  assert.equal((await request('POST', join)).status, 204);
  assert.equal((await request('POST', join)).status, 412);
  const joined = await review(true);
  assert.deepEqual(runtime.sessions.getSession(id).AdditionalUsers.map(entry => entry.UserId), [other.Id, viewer.Id]);
  await runtime.users.updatePolicy(viewer.Id, revoked);
  // An existing viewer can still leave a screen they belong to.
  assert.equal(await visible(), true);
  assert.equal((await request('DELETE', joined)).status, 412);
  assert.equal((await request('DELETE', await review(true))).status, 204);
  assert.deepEqual(runtime.sessions.getSession(id).AdditionalUsers.map(entry => entry.UserId), [other.Id]);
  assert.equal(await visible(), false);
  assert.equal((await request('GET')).status, 403);
});

test('private general commands follow the original player connection and the current device and account grants', {
  timeout: 90000,
}, async t => {
  const { runtime, origin, user } = await setup();
  const sockets: WebSocket[] = [];
  t.after(async () => { for (const socket of sockets) socket.terminate(); await runtime.close(); });
  type CommandFrame = { MessageType: string; MessageId: string; Data: { Name: string; ControllingUserId: string; Arguments: Record<string, string> } };
  const listen = async (token: string) => {
    const socket = new WebSocket(origin.replace('http', 'ws') + '/socket?ApiKey=' + token);
    sockets.push(socket);
    const messages: CommandFrame[] = [];
    const observed = new Map<string, number>();
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      observed.set(frame.MessageType, (observed.get(frame.MessageType) ?? 0) + 1);
      if (frame.MessageType === 'GeneralCommand') messages.push(frame);
    });
    const next = async (type: string) => {
      const signal = AbortSignal.timeout(10000);
      const previous = observed.get(type);
      while (previous === observed.get(type)) await once(socket, 'message', { signal });
    };
    await next('ForceKeepAlive');
    const barrier = async () => {
      const acknowledged = next('KeepAlive');
      socket.send('{"MessageType":"KeepAlive"}');
      await acknowledged;
    };
    return { socket, messages, barrier };
  };
  const commands = ['MoveUp', 'Select', 'ToggleFullscreen', 'SendString'];
  const loginScreen = async () => {
    const login = await runtime.authentication.login({ Username: user.Name, Pw: 'isolated-core-flow-password' },
      { Client: 'Screen', Device: 'Receiver', DeviceId: 'player', Version: '1' }, { remoteEndPoint: '127.0.0.1' });
    const connection = await listen(login.AccessToken);
    const reply = await fetch(origin + '/Sessions/Capabilities/Full', {
      method: 'POST', headers: { 'X-Emby-Token': login.AccessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ SupportsMediaControl: true, SupportsPersistentIdentifier: true,
        SupportedCommands: commands, PlayableMediaTypes: ['Video'] }),
    });
    assert.equal(reply.status, 204);
    return { ...connection, login };
  };
  const screen = await loginScreen();
  const id = screen.login.SessionInfo.Id;
  const actor = await runtime.users.createUser({ Name: 'Handset', Password: 'personal-device' });
  const grant = { ...actor.Policy, IsAdministrator: false, EnableRemoteControlOfOtherUsers: true, EnableAllDevices: true };
  const denied = { ...grant, EnableRemoteControlOfOtherUsers: false };
  await runtime.users.updatePolicy(actor.Id, denied);
  const loginRemote = () => runtime.authentication.login({ Username: actor.Name, Pw: 'personal-device' },
    { Client: 'Jellyfin Web', Device: 'Handset', DeviceId: 'controller', Version: '1' }, { remoteEndPoint: '127.0.0.1' });
  const remote = await loginRemote();
  const sender = await listen(remote.AccessToken);
  const text = '  汉字 e\u0301 🛜 "hello" & ? +\t\r\n  ';
  const send = async (Name: string, token = remote.AccessToken) => {
    const reply = await fetch(origin + '/Sessions/' + id + '/Command', {
      method: 'POST', signal: t.signal, headers: { 'X-Emby-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ Name, ControllingUserId: user.Id, ...(Name === 'SendString' && { Arguments: { String: text } }) }),
    });
    const response = await reply.text();
    assert.ok(!response.includes('hello'));
    return reply.status;
  };
  assert.equal(await send('SendString'), 403);
  await runtime.users.updatePolicy(actor.Id, grant);
  for (const name of commands) assert.equal(await send(name), 204);
  await Promise.all([screen.barrier(), sender.barrier()]);
  assert.deepEqual(screen.messages.map(frame => frame.Data), commands.map(Name => ({
    Name, ControllingUserId: actor.Id, Arguments: Name === 'SendString' ? { String: text } : {},
  })));
  assert.ok(screen.messages.every(frame => /^[a-f0-9]{32}$/u.test(frame.MessageId)));
  assert.equal(new Set(screen.messages.map(frame => frame.MessageId)).size, commands.length);
  assert.deepEqual(sender.messages, []);
  await runtime.users.updatePolicy(actor.Id, { ...grant, EnableAllDevices: false, EnabledDevices: ['controller'] });
  assert.equal(await send('SendString'), 403);
  await runtime.users.updatePolicy(actor.Id, grant);
  async function duringOwnerLookup(change: () => Promise<unknown>) {
    const lookup = runtime.users.getUser.bind(runtime.users);
    let changed = false;
    runtime.users.getUser = async account => {
      const selected = await lookup(account);
      if (selected?.Username === user.Name) {
        runtime.users.getUser = lookup;
        await change();
        changed = true;
      }
      return selected;
    };
    try {
      const result = await send('SendString');
      assert.equal(changed, true);
      return result;
    } finally { runtime.users.getUser = lookup; }
  }
  assert.equal(await duringOwnerLookup(() => runtime.users.updatePolicy(actor.Id, denied)), 403);
  await runtime.users.updatePolicy(actor.Id, grant);
  assert.equal(await duringOwnerLookup(async () => {
    const signal = AbortSignal.timeout(10000);
    const [[code], [ended]] = await Promise.all([
      once(sender.socket, 'close', { signal }),
      once(runtime.sessions, 'SessionEnded', { signal }),
      runtime.users.updatePolicy(actor.Id, { ...grant, EnableAllDevices: false, EnabledDevices: ['player'] }),
    ]);
    assert.equal(code, 1008);
    assert.equal(ended.SessionInfo.Id, remote.SessionInfo.Id);
  }), 403);
  await screen.barrier();
  assert.equal(screen.messages.length, commands.length);
  await runtime.users.updatePolicy(actor.Id, grant);
  let tab: Awaited<ReturnType<typeof listen>> | undefined;
  assert.equal(await duringOwnerLookup(async () => {
    tab = await listen(screen.login.AccessToken);
    const closed = once(screen.socket, 'close', { signal: t.signal });
    screen.socket.close();
    await closed;
    await tab.barrier();
  }), 404);
  assert.ok(tab);
  await tab.barrier();
  assert.equal(tab.messages.length, 0);
  assert.equal(await send('MoveUp'), 204);
  await tab.barrier();
  assert.deepEqual(tab.messages.map(frame => frame.Data.Name), ['MoveUp']);
  let replacement: Awaited<ReturnType<typeof loginScreen>> | undefined;
  assert.equal(await duringOwnerLookup(async () => { replacement = await loginScreen(); }), 404);
  assert.ok(replacement);
  assert.equal(replacement.login.SessionInfo.Id, id);
  let newRemote: Awaited<ReturnType<typeof loginRemote>> | undefined;
  assert.equal(await duringOwnerLookup(async () => { newRemote = await loginRemote(); }), 404);
  assert.ok(newRemote);
  assert.equal(newRemote.SessionInfo.Id, remote.SessionInfo.Id);
  await replacement.barrier();
  assert.equal(replacement.messages.length, 0);
  assert.equal(await send('SendString', newRemote.AccessToken), 204);
  await replacement.barrier();
  assert.deepEqual(replacement.messages.map(frame => frame.Data), [
    { Name: 'SendString', ControllingUserId: actor.Id, Arguments: { String: text } },
  ]);

  // Hold back the final JSON byte until after a same-ID login replacement.
  // Neither text route may pick the new endpoints while consuming the body.
  const pendingToken = newRemote.AccessToken;
  const delayed = async <Result>(path: string, value: object, change: () => Promise<Result>) => {
    const admission = Promise.withResolvers<void>(), complete = Promise.withResolvers<number>();
    const prepare = runtime.sessions.prepareGeneralCommand.bind(runtime.sessions);
    runtime.sessions.prepareGeneralCommand = (...args) => {
      const delivery = prepare(...args);
      admission.resolve();
      return delivery;
    };
    const request = httpRequest(origin + '/Sessions/' + id + '/' + path, { method: 'POST', signal: t.signal,
      headers: { 'X-Emby-Token': pendingToken, 'Content-Type': 'application/json' } }, response => {
      response.resume();
      complete.resolve(response.statusCode!);
    });
    request.on('error', complete.reject);
    try {
      request.write(JSON.stringify(value).slice(0, -1));
      await Promise.race([admission.promise, complete.promise.then(status => assert.fail('Unexpected early response ' + status))]);
      const fresh = await change();
      request.end('}');
      assert.equal(await complete.promise, 404);
      return fresh;
    } finally {
      runtime.sessions.prepareGeneralCommand = prepare;
      request.destroy();
    }
  };
  const freshScreen = await delayed('Command', { Name: 'SendString', Arguments: { String: text } }, loginScreen);
  const freshRemote = await delayed('Message', { Header: 'Private', Text: text }, loginRemote);
  await freshScreen.barrier();
  assert.equal(freshScreen.messages.length, 0);
  assert.equal(await send('SendString', freshRemote.AccessToken), 204);
  await freshScreen.barrier();
  assert.equal(freshScreen.messages[0]?.Data.Arguments.String, text);
});

test('remote play and browse query binding matches the recorded native required and comma-collection branches', async () => {
  const { runtime, origin } = await setup();
  try {
    const { login } = await controlledSession(runtime, 'query-binding');
    const headers = { Authorization: `MediaBrowser Client="QueryBinding", Device="Device", DeviceId="query-binding", Version="1", Token="${login.AccessToken}"` };
    const call = async (route: string) => {
      const response = await fetch(origin + route, { method: 'POST', headers });
      const text = await response.text();
      return { status: response.status, body: text ? parseLosslessJson(text) : null };
    };
    const id = movie().Id.replaceAll('-', '');
    for (const route of [`/Sessions/${login.SessionInfo.Id}/Playing`, `/Sessions/${login.SessionInfo.Id}/Playing?itemIds=${id}`]) {
      const response = await call(route);
      assert.equal(response.status, 400);
      assert.deepEqual((fixtureValue(response.body!, "errors") as Record<string, unknown>).playCommand, ['The playCommand field is required.']);
    }
    for (const value of ['', '%20', '5', '-1']) {
      const response = await call(`/Sessions/${login.SessionInfo.Id}/Playing?playCommand=${value}&itemIds=${id}`);
      assert.equal(response.status, 400, value);
      assert.deepEqual((fixtureValue(response.body!, "errors") as Record<string, unknown>).playCommand, [`The value '${decodeURIComponent(value)}' is invalid.`], value);
    }
    assert.equal((await call(`/Sessions/${login.SessionInfo.Id}/Playing?playCommand=PlayNow&itemIds=invalid`)).status, 204);
    assert.equal((await call(`/Sessions/${login.SessionInfo.Id}/Playing?playCommand=PlayNow&itemIds=${id},invalid`)).status, 204);

    const missing = await call(`/Sessions/${login.SessionInfo.Id}/Viewing`);
    assert.equal(missing.status, 400);
    assert.deepEqual((missing.body! as Record<string, unknown>).errors, {
      itemId: ['The itemId field is required.'], itemName: ['The itemName field is required.'], itemType: ['The itemType field is required.']
    });
    const missingType = await call(`/Sessions/${login.SessionInfo.Id}/Viewing?itemId=${id}&itemName=Movie`);
    assert.deepEqual((missingType.body! as Record<string, unknown>).errors, { itemType: ['The itemType field is required.'] });
    const emptyType = await call(`/Sessions/${login.SessionInfo.Id}/Viewing?itemType=&itemId=${id}&itemName=Movie`);
    assert.deepEqual((emptyType.body! as Record<string, unknown>).errors, { itemType: ["The value '' is invalid."] });
  } finally { await runtime.close(); }
});

test('general and message command HTTP binding matches the recorded native validation and wire values', async () => {
  const { runtime, origin } = await setup();
  try {
    const target = await controlledSession(runtime, 'command-target');
    const controller = await runtime.authentication.login({ Username: 'CoreFlowAdmin', Pw: 'isolated-core-flow-password' },
      { Client: 'SessionCommandTest', Device: 'Device', DeviceId: 'command-controller', Version: '1.0' }, { remoteEndPoint: '127.0.0.1' });
    const authorization = `MediaBrowser Client="SessionCommandTest", Device="Device", DeviceId="command-controller", Version="1.0", Token="${controller.AccessToken}"`;
    const call = async (endpoint: string, source?: string) => {
      const response = await fetch(`${origin}/Sessions/${target.login.SessionInfo.Id}/${endpoint}`, {
        method: 'POST', headers: { Authorization: authorization, ...(source === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: source
      });
      const text = await response.text();
      return { status: response.status, contentType: response.headers.get('content-type'), body: text ? parseLosslessJson(text) : '' };
    };
    const assertProblem = (actual: { status: number; contentType: string | null; body: LosslessJsonValue; }, status: number, title: string, errors?: unknown) => {
      assert.equal(actual.status, status);
      assert.equal((actual.body! as Record<string, unknown>).type, `https://tools.ietf.org/html/rfc9110#section-15.5.${status === 400 ? 1 : 16}`);
      assert.equal((actual.body! as Record<string, unknown>).title, title);
      assert.equal((actual.body! as Record<string, unknown>).status, status);
      if (errors) assert.deepEqual((actual.body! as Record<string, unknown>).errors, errors);
      else assert.equal((actual.body! as Record<string, unknown>).errors, undefined);
      assert.equal(typeof (actual.body! as Record<string, unknown>).traceId, 'string'); assert.ok((fixtureValue(actual.body!, "traceId", "length") as number) > 0);
    };
    const wire = () => {
      assert.equal(target.messages.length, 1);
      const message = target.messages.shift();
      assert.equal(message!.messageType, 'GeneralCommand');
      assert.match(message!.messageId, /^[0-9a-f]{32}$/);
      return parseLosslessJson(JSON.stringify(message!.data, (_key, value) => value instanceof Map ? Object.fromEntries(value) : typeof value === 'bigint' ? value.toString() : value));
    };
    const userId = controller.User.Id.replaceAll('-', '').toLowerCase();

    assert.equal((await call('Command', '{}')).status, 204);
    assert.deepEqual(wire(), { Name: 'MoveUp', ControllingUserId: userId, Arguments: {} });
    assertProblem(await call('Command', 'null'), 400, 'One or more validation errors occurred.', {
      '': ['A non-empty request body is required.'], command: ['The command field is required.']
    });
    assertProblem(await call('Command'), 415, 'Unsupported Media Type');
    assertProblem(await call('Command', '{"name":"invalid"}'), 400, 'One or more validation errors occurred.', {
      command: ['The command field is required.'],
      '$.name': ['The JSON value could not be converted to MediaBrowser.Model.Session.GeneralCommandType. Path: $.name | LineNumber: 0 | BytePositionInLine: 17.']
    });
    assert.equal((await call('Command', '{"name":999}')).status, 204);
    assert.deepEqual(wire(), { Name: 999, ControllingUserId: userId, Arguments: {} });
    assert.equal((await call('Command', '{"name":"SetVolume","arguments":null}')).status, 204);
    assert.deepEqual(wire(), { Name: 'SetVolume', ControllingUserId: userId, Arguments: {} });
    assert.equal((await call('Command', '{"name":"SetVolume","arguments":{"Number":1,"Boolean":true,"Null":null}}')).status, 204);
    assert.deepEqual(wire(), { Name: 'SetVolume', ControllingUserId: userId, Arguments: { Number: '1', Boolean: 'true', Null: null } });
    for (const [source, path] of [['{"arguments":{"Nested":{}}}', '$.arguments.Nested'], ['{"arguments":{"Nested":[]}}', '$.arguments.Nested']] satisfies [unknown, unknown][]) {
      assertProblem(await call('Command', source), 400, 'One or more validation errors occurred.', {
        command: ['The command field is required.'],
        [path]: [`The converter 'Jellyfin.Extensions.Json.Converters.JsonStringConverter' read too much or not enough. Path: ${path} | LineNumber: 0 | BytePositionInLine: 24.`]
      });
    }
    assertProblem(await call('Command', '{"arguments":[]}'), 400, 'One or more validation errors occurred.', {
      command: ['The command field is required.'],
      '$.arguments': ['The JSON value could not be converted to System.Collections.Generic.Dictionary`2[System.String,System.String]. Path: $.arguments | LineNumber: 0 | BytePositionInLine: 14.']
    });
    assertProblem(await call('Command', '{"controllingUserId":"bad"}'), 400, 'One or more validation errors occurred.', {
      '': ['The supplied value is invalid.'], command: ['The command field is required.']
    });
    assert.equal((await call('Command', '{"name":"SetVolume","controllingUserId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","arguments":{"Volume":"37"}}')).status, 204);
    assert.deepEqual(wire(), { Name: 'SetVolume', ControllingUserId: userId, Arguments: { Volume: '37' } });

    for (const source of ['{}', '{"text":""}', '{"text":" "}', '{"text":null}']) {
      assertProblem(await call('Message', source), 400, 'One or more validation errors occurred.', { Text: ['The Text field is required.'] });
    }
    assertProblem(await call('Message', 'null'), 400, 'One or more validation errors occurred.', {
      '': ['A non-empty request body is required.'], command: ['The command field is required.']
    });
    assertProblem(await call('Message'), 415, 'Unsupported Media Type');
    assertProblem(await call('Message', '{"text":{}}'), 400, 'One or more validation errors occurred.', {
      command: ['The command field is required.'],
      '$.text': ["The converter 'Jellyfin.Extensions.Json.Converters.JsonStringConverter' read too much or not enough. Path: $.text | LineNumber: 0 | BytePositionInLine: 9."]
    });
    assertProblem(await call('Message', '{"text":"ok","timeoutMs":"bad"}'), 400, 'One or more validation errors occurred.', {
      '$': ['The JSON value could not be converted to System.Int64. Path: $ | LineNumber: 0 | BytePositionInLine: 5.'],
      command: ['The command field is required.']
    });
    assertProblem(await call('Message', '{"text":"ok","timeoutMs":9223372036854775808}'), 400, 'One or more validation errors occurred.', {
      '$': ['The JSON value could not be converted to System.Int64. Path: $ | LineNumber: 0 | BytePositionInLine: 19.'],
      command: ['The command field is required.']
    });
    assert.equal((await call('Message', '{"header":true,"text":1,"timeoutMs":"9007199254740993"}')).status, 204);
    assert.deepEqual(wire(), { Name: 'DisplayMessage', ControllingUserId: '00000000000000000000000000000000',
      Arguments: { Header: 'true', Text: '1', TimeoutMs: '9007199254740993' } });
    assert.equal((await call('Message', '{"header":" ","text":"中文 message"}')).status, 204);
    assert.deepEqual(wire(), { Name: 'DisplayMessage', ControllingUserId: '00000000000000000000000000000000',
      Arguments: { Header: 'Message from Server', Text: '中文 message' } });
  } finally { await runtime.close(); }
});

test('legacy playback query binding matches the recorded nullable, aggregate and exact-integer branches', async () => {
  const { runtime, origin } = await setup();
  try {
    const login = await runtime.authentication.login({ Username: 'CoreFlowAdmin', Pw: 'isolated-core-flow-password' },
      { Client: 'LegacyBindingTest', Device: 'Device', DeviceId: 'legacy-binding', Version: '1.0' }, { remoteEndPoint: '127.0.0.1' });
    const authorization = `MediaBrowser Client="LegacyBindingTest", Device="Device", DeviceId="legacy-binding", Version="1.0", Token="${login.AccessToken}"`;
    const id = movie().Id.replaceAll('-', '');
    const call = async (method: string, route: string) => {
      const response = await fetch(origin + route, { method, headers: { Authorization: authorization } });
      const text = await response.text();
      let body: LosslessJsonValue = text;
      try { body = text ? parseLosslessJson(text) : ''; } catch {}
      return { status: response.status, body };
    };
    const errors = async (method: string, route: string, expected: unknown) => {
      const response = await call(method, route);
      assert.equal(response.status, 400, route);
      assert.equal(fixtureValue(response, "body", "type"), 'https://tools.ietf.org/html/rfc9110#section-15.5.1');
      assert.equal(fixtureValue(response, "body", "title"), 'One or more validation errors occurred.');
      assert.equal(fixtureValue(response, "body", "status"), 400);
      assert.deepEqual(fixtureValue(response, "body", "errors"), expected, route);
      assert.equal(typeof fixtureValue(response, "body", "traceId"), 'string'); assert.ok((fixtureValue(response, "body", "traceId", "length") as number) > 0);
    };
    const state = () => runtime.sessions.getSession(login.SessionInfo.Id).PlayState;

    assert.equal((await call('POST', `/PlayingItems/${id}`)).status, 204);
    assert.equal(state().PlayMethod, 'DirectPlay');
    assert.equal(state().CanSeek, false);
    await errors('POST', '/PlayingItems/bad', { itemId: ["The value 'bad' is not valid."] });
    await errors('POST', `/Users/bad/PlayingItems/${id}`, { userId: ["The value 'bad' is not valid."] });

    for (const value of ['', '%20']) {
      assert.equal((await call('POST', `/PlayingItems/${id}?audioStreamIndex=${value}`)).status, 204);
      assert.equal(state().AudioStreamIndex, null);
    }
    for (const value of ['x', '2147483648', '-2147483649']) {
      const decoded = decodeURIComponent(value);
      await errors('POST', `/PlayingItems/${id}?audioStreamIndex=${value}`, { audioStreamIndex: [`The value '${decoded}' is not valid.`] });
    }
    assert.equal((await call('POST', `/PlayingItems/${id}?audioStreamIndex=1&audioStreamIndex=2`)).status, 204);
    assert.equal(state().AudioStreamIndex, 1);

    for (const value of ['', '%20', 'invalid', '2147483648', '-2147483649', '1.5']) {
      assert.equal((await call('POST', `/PlayingItems/${id}?playMethod=${value}`)).status, 204);
      assert.equal(state().PlayMethod, 'DirectPlay');
    }
    for (const [value, expected] of [['0', 'DirectPlay'], ['1', 'DirectStream'], ['2', 'DirectPlay'], ['3', 3], ['-1', -1], ['dIrEcTpLaY', 'DirectPlay']] satisfies [unknown, unknown][]) {
      assert.equal((await call('POST', `/PlayingItems/${id}?playMethod=${value}`)).status, 204);
      assert.equal(state().PlayMethod, expected, value);
    }
    assert.equal((await call('POST', `/PlayingItems/${id}?playMethod=DirectStream%2CDirectPlay`)).status, 204);
    assert.equal(state().PlayMethod, 3);
    assert.equal((await call('POST', `/PlayingItems/${id}?playMethod=1&playMethod=2`)).status, 204);
    assert.equal(state().PlayMethod, 'DirectStream');
    for (const [value, message] of [['', "The value '' is invalid."], ['%20', "The value ' ' is invalid."], ['1', "The value '1' is not valid."], ['0', "The value '0' is not valid."], ['yes', "The value 'yes' is not valid."]] satisfies [unknown, unknown][]) {
      await errors('POST', `/PlayingItems/${id}?canSeek=${value}`, { canSeek: [message] });
    }
    assert.equal((await call('POST', `/PlayingItems/${id}?canSeek=TRUE`)).status, 204);
    assert.equal(state().CanSeek, true);
    assert.equal((await call('POST', `/PlayingItems/${id}?canSeek=true&canSeek=false`)).status, 204);
    assert.equal(state().CanSeek, true);
    assert.equal((await call('POST', `/PlayingItems/${id}?audioStreamIndex=%2B1`)).status, 204);
    assert.equal(state().AudioStreamIndex, 1);
    await errors('POST', '/Users/bad/PlayingItems/worse?audioStreamIndex=x&canSeek=maybe', {
      itemId: ["The value 'worse' is not valid."], userId: ["The value 'bad' is not valid."],
      canSeek: ["The value 'maybe' is not valid."], audioStreamIndex: ["The value 'x' is not valid."]
    });
    await errors('POST', `/PlayingItems/${id}?audioStreamIndex=x&subtitleStreamIndex=y&playMethod=no&canSeek=maybe`, {
      canSeek: ["The value 'maybe' is not valid."], audioStreamIndex: ["The value 'x' is not valid."], subtitleStreamIndex: ["The value 'y' is not valid."]
    });

    for (const value of [undefined, '', '%20']) {
      const suffix = value === undefined ? '' : `?positionTicks=${value}`;
      assert.equal((await call('POST', `/PlayingItems/${id}/Progress${suffix}`)).status, 204);
      assert.equal(state().PositionTicks, null);
    }
    for (const value of ['x', '9223372036854775808', '-9223372036854775809']) {
      await errors('POST', `/PlayingItems/${id}/Progress?positionTicks=${value}`, { positionTicks: [`The value '${value}' is not valid.`] });
    }
    for (const value of ['9223372036854775807', '-9223372036854775808']) {
      assert.equal((await call('POST', `/PlayingItems/${id}/Progress?positionTicks=${value}`)).status, 204);
      assert.equal(state().PositionTicks, BigInt(value));
    }
    assert.equal((await call('POST', `/PlayingItems/${id}/Progress?positionTicks=1&positionTicks=2`)).status, 204);
    assert.equal(state().PositionTicks, 1n);
    for (const value of ['', 'invalid']) {
      assert.equal((await call('POST', `/PlayingItems/${id}/Progress?repeatMode=${value}`)).status, 204);
      assert.equal(state().RepeatMode, 'RepeatNone');
    }
    for (const [value, expected] of [['0', 'RepeatNone'], ['2', 'RepeatOne'], ['3', 3], ['-1', -1]] satisfies [unknown, unknown][]) {
      assert.equal((await call('POST', `/PlayingItems/${id}/Progress?repeatMode=${value}`)).status, 204);
      assert.equal(state().RepeatMode, expected);
    }
    assert.equal((await call('POST', `/PlayingItems/${id}/Progress?repeatMode=2147483648`)).status, 204);
    assert.equal(state().RepeatMode, 'RepeatNone');
    assert.equal((await call('POST', `/PlayingItems/${id}/Progress?repeatMode=RepeatAll%2CRepeatOne`)).status, 204);
    assert.equal(state().RepeatMode, 3);
    assert.equal((await call('POST', `/PlayingItems/${id}/Progress?positionTicks=%2B1`)).status, 204);
    assert.equal(state().PositionTicks, 1n);
    assert.equal((await call('POST', `/PlayingItems/${id}/Progress?isMuted=true&isPaused=TRUE&volumeLevel=37&positionTicks=9007199254740993`)).status, 204);
    assert.equal(state().PositionTicks, 9007199254740993n);
    assert.equal(state().VolumeLevel, 37);
    assert.equal(state().IsPaused, true);
    assert.equal(state().IsMuted, true);
    await errors('POST', `/PlayingItems/${id}/Progress?isMuted=1&isPaused=0`, {
      isMuted: ["The value '1' is not valid."], isPaused: ["The value '0' is not valid."]
    });
    await errors('POST', `/PlayingItems/${id}/Progress?positionTicks=x&audioStreamIndex=y&subtitleStreamIndex=z&volumeLevel=q&playMethod=no&repeatMode=bad&isPaused=1&isMuted=0`, {
      isMuted: ["The value '0' is not valid."], isPaused: ["The value '1' is not valid."], volumeLevel: ["The value 'q' is not valid."],
      positionTicks: ["The value 'x' is not valid."], audioStreamIndex: ["The value 'y' is not valid."], subtitleStreamIndex: ["The value 'z' is not valid."]
    });

    await errors('DELETE', `/PlayingItems/${id}?positionTicks=x`, { positionTicks: ["The value 'x' is not valid."] });
    await errors('DELETE', `/PlayingItems/${id}?positionTicks=9223372036854775808`, { positionTicks: ["The value '9223372036854775808' is not valid."] });
    const negative = await call('DELETE', `/PlayingItems/${id}?positionTicks=-1`);
    assert.equal(negative.status, 400);
    assert.equal(negative.body, 'Error processing request.');
    await errors('DELETE', `/Users/bad/PlayingItems/${id}`, { userId: ["The value 'bad' is not valid."] });
    assert.equal((await call('DELETE', `/Users/${login.User.Id}/PlayingItems/${id}?positionTicks=9007199254740993&nextMediaType=Video`)).status, 204);
    assert.equal(runtime.sessions.getSession(login.SessionInfo.Id).NowPlayingItem, null);
  } finally { await runtime.close(); }
});

test('remote playback keeps BoxSet repository scope separate from physical cache and playlist links', async () => {
  const { runtime, database } = await setup();
  try {
    const alphaId = '11111111-2222-3333-4444-555555555555';
    const playlistId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const boxSetId = 'ffffffff-eeee-dddd-cccc-bbbbbbbbbbbb';
    await database.insert('BaseItems', { ...movie(), Id: alphaId, Name: 'Alpha', CleanName: 'alpha', SortName: 'alpha', Path: 'Z:\\Isolated\\alpha.mkv' });
    await database.insert('BaseItems', { ...movie(), Id: playlistId, Type: 'MediaBrowser.Controller.Playlists.Playlist', Name: 'Playlist', CleanName: 'playlist', SortName: 'playlist', Data: '{}', MediaType: 'Unknown', Path: null, IsFolder: true });
    await database.insert('BaseItems', { ...movie(), Id: boxSetId, Type: 'MediaBrowser.Controller.Entities.Movies.BoxSet', Name: 'Collection', CleanName: 'collection', SortName: 'collection', Data: '{}', MediaType: 'Unknown', Path: null, IsFolder: true });
    for (const parentId of [playlistId, boxSetId]) {
      await database.insert('LinkedChildren', { ParentId: parentId, SortOrder: 0, ChildId: movie().Id, ChildType: 0 });
      await database.insert('LinkedChildren', { ParentId: parentId, SortOrder: 1, ChildId: alphaId, ChildType: parentId === boxSetId ? 2 : 0 });
    }
    const login = await runtime.authentication.login({ Username: 'CoreFlowAdmin', Pw: 'isolated-core-flow-password' },
      { Client: 'ContainerPlaybackTest', Device: 'Device', DeviceId: 'container-playback', Version: '1.0' }, { remoteEndPoint: '127.0.0.1' });
    const messages: Array<{ data: { ItemIds: unknown; };  messageType?: string; messageId?: string; }> = [];
    runtime.sessions.attachController(login.SessionInfo.Id, {
      isActive: () => true,
      supportsMediaControl: true,
      sendMessage: async (messageType: string, messageId: string, data) => { messages.push({ messageType, messageId, data: data as { ItemIds: unknown; } }); }
    });
    for (const itemId of [playlistId, boxSetId]) {
      messages.length = 0;
      await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [itemId], PlayCommand: 'PlayNow' }, { controllingSessionId: login.SessionInfo.Id });
      assert.equal(messages.length, 1);
      assert.equal(messages[0].messageType, 'Play');
      assert.match(messages[0].messageId!, /^[0-9a-f]{32}$/);
      assert.deepEqual(messages[0].data.ItemIds, itemId === boxSetId ? []
        : [alphaId, movie().Id].map(value => value.replaceAll('-', '')));
      assert.equal(fixtureValue(messages, 0, "data", "ControllingUserId"), login.User.Id);
    }
    const physicalId = 'ffffffff-0000-0000-0000-000000000001';
    const libraryId = 'ffffffff-0000-0000-0000-000000000002';
    const userRootPath = 'Z:\\Isolated\\root\\default';
    const userRootId = getNewItemId(userRootPath, 'MediaBrowser.Controller.Entities.UserRootFolder', { programDataPath: 'Z:\\Isolated' });
    await database.insert('BaseItems', { ...movie(), Id: userRootId, Type: 'MediaBrowser.Controller.Entities.UserRootFolder',
      Name: 'default', CleanName: 'default', SortName: 'default', IsFolder: true, MediaType: 'Unknown', Path: userRootPath, Data: '{}' });
    await database.insert('BaseItems', { ...movie(), Id: physicalId, Type: 'MediaBrowser.Controller.Entities.Folder',
      IsFolder: true, MediaType: 'Unknown', Path: 'Z:\\Isolated' });
    await database.insert('BaseItems', { ...movie(), Id: libraryId, Type: 'MediaBrowser.Controller.Entities.CollectionFolder',
      IsFolder: true, MediaType: 'Unknown', Path: null, ParentId: userRootId, Data: JSON.stringify({ CollectionType: 'movies', PhysicalFolderIds: [physicalId] }) });
    for (const id of [alphaId, movie().Id]) await database.update('BaseItems', { Id: id }, { ParentId: physicalId, TopParentId: physicalId });
    messages.length = 0;
    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [boxSetId], PlayCommand: 'PlayNow' }, { controllingSessionId: login.SessionInfo.Id });
    assert.deepEqual(messages[0].data.ItemIds, [alphaId, movie().Id].map(value => value.replaceAll('-', '')));
    const current = requireFixture(await runtime.users.getUser(login.User.Id), 'persisted test user');
    await runtime.users.updatePolicy(current.Id, { ...current.Policy, EnableAllFolders: false, EnabledFolders: [] });
    messages.length = 0;
    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [boxSetId], PlayCommand: 'PlayNow' }, { controllingSessionId: login.SessionInfo.Id });
    assert.deepEqual(messages[0].data.ItemIds, []);
  } finally { await runtime.close(); }
});

test('remote playback expands grouped and parented user views with native type, visibility and ordering rules', async () => {
  const { runtime, database, user } = await setup();
  try {
    const ids = {
      grouped: '30000000-0000-0000-0000-000000000001', display: '30000000-0000-0000-0000-000000000002', latest: '30000000-0000-0000-0000-000000000003',
      direct: '30000000-0000-0000-0000-000000000004',
      collectionA: '30000000-0000-0000-0000-000000000011', physicalA: '30000000-0000-0000-0000-000000000012',
      collectionB: '30000000-0000-0000-0000-000000000013', physicalB: '30000000-0000-0000-0000-000000000014', nested: '30000000-0000-0000-0000-000000000015',
      alpha: '30000000-0000-0000-0000-000000000021', bravo: '30000000-0000-0000-0000-000000000022', charlie: '30000000-0000-0000-0000-000000000023',
      hidden: '30000000-0000-0000-0000-000000000024', virtual: '30000000-0000-0000-0000-000000000025', episode: '30000000-0000-0000-0000-000000000026',
      topOnly: '30000000-0000-0000-0000-000000000027', linked: '30000000-0000-0000-0000-000000000028',
      linkedVirtual: '30000000-0000-0000-0000-000000000029',
      userRoot: '30000000-0000-0000-0000-000000000041', aggregate: '30000000-0000-0000-0000-000000000042'
    };
    const collection = (id: string, physical: string, name: string) => ({ ...movie(), Id: id, Type: 'MediaBrowser.Controller.Entities.CollectionFolder', Name: name,
      CleanName: name.toLowerCase(), SortName: name.toLowerCase(), Data: JSON.stringify({ CollectionType: 'movies', PhysicalFolderIds: [physical] }), ParentId: ids.userRoot,
      MediaType: 'Unknown', Path: null, IsFolder: true });
    const folder = (id: string, name: string, parentId: string | null = null, topParentId: string | null = null) => ({ ...movie(), Id: id, Type: 'MediaBrowser.Controller.Entities.Folder', Name: name,
      CleanName: name.toLowerCase(), SortName: name.toLowerCase(), Data: '{}', MediaType: 'Unknown', Path: `Z:\\Isolated\\${name}`, IsFolder: true, ParentId: parentId, TopParentId: topParentId });
    const leaf = <Value>(id: string, name: string, parentId: Value, topParentId: string | null, options: { DateCreated?: string; Tags?: string; Path?: null; IsVirtualItem?: boolean; Type?: string } = {}) => ({ ...movie(), Id: id, Name: name, CleanName: name.toLowerCase(), SortName: name.toLowerCase(),
      ParentId: parentId, TopParentId: topParentId, PresentationUniqueKey: id.replaceAll('-', ''), Path: `Z:\\Isolated\\${name}.mkv`, ...options });
    await database.insert('BaseItems', { ...movie(), Id: ids.userRoot, Type: 'MediaBrowser.Controller.Entities.UserRootFolder', IsFolder: true, MediaType: 'Unknown', Path: null });
    await database.insert('BaseItems', { ...movie(), Id: ids.aggregate, Type: 'MediaBrowser.Controller.Entities.AggregateFolder', IsFolder: true, MediaType: 'Unknown', Path: null });
    await database.insert('BaseItems', collection(ids.collectionA, ids.physicalA, 'Movies A'));
    await database.insert('BaseItems', collection(ids.collectionB, ids.physicalB, 'Movies B'));
    await database.insert('BaseItems', folder(ids.physicalA, 'Physical A', ids.aggregate));
    await database.insert('BaseItems', folder(ids.physicalB, 'Physical B', ids.aggregate));
    await database.insert('BaseItems', folder(ids.nested, 'Nested', ids.physicalA, ids.physicalA));
    await database.insert('BaseItems', leaf(ids.alpha, 'Alpha', ids.nested, ids.physicalA, { DateCreated: '2024-01-01 00:00:00' }));
    await database.insert('BaseItems', leaf(ids.bravo, 'Bravo', ids.physicalA, ids.physicalA, { DateCreated: '2025-01-01 00:00:00' }));
    await database.insert('BaseItems', leaf(ids.hidden, 'Hidden', ids.physicalA, ids.physicalA, { Tags: 'hidden', DateCreated: '2026-01-01 00:00:00' }));
    await database.insert('BaseItems', leaf(ids.virtual, 'Virtual', ids.physicalA, ids.physicalA, { Path: null, IsVirtualItem: true, DateCreated: '2027-01-01 00:00:00' }));
    await database.insert('BaseItems', leaf(ids.episode, 'Episode', ids.physicalA, ids.physicalA, { Type: 'MediaBrowser.Controller.Entities.TV.Episode' }));
    await database.insert('BaseItems', leaf(ids.topOnly, 'Delta', null, ids.physicalA, { DateCreated: '2023-01-01 00:00:00' }));
    await database.insert('BaseItems', leaf(ids.linked, 'Linked', null, null));
    await database.insert('LinkedChildren', { ParentId: ids.physicalA, SortOrder: 0, ChildId: ids.linked, ChildType: 1 });
    // The menu also visits linked children. A path alone does not make a
    // virtual entry playable, even if it would otherwise sort first.
    await database.insert('BaseItems', leaf(ids.linkedVirtual, 'A Linked Virtual', null, null, { IsVirtualItem: true }));
    await database.insert('LinkedChildren', { ParentId: ids.physicalA, SortOrder: 1, ChildId: ids.linkedVirtual, ChildType: 1 });
    await database.insert('BaseItems', leaf(ids.charlie, 'Charlie', ids.physicalB, ids.physicalB));
    const view = (id: string, viewType: string, data: { DisplayParentId?: string } = {}, parentId: string | null = null) => ({ ...movie(), Id: id, Type: 'MediaBrowser.Controller.Entities.UserView', Name: viewType,
      CleanName: viewType, SortName: viewType, Data: JSON.stringify({ ViewType: viewType, ...data }), MediaType: 'Unknown', Path: null, IsFolder: true, ParentId: parentId });
    await database.insert('BaseItems', view(ids.grouped, 'movies'));
    await database.insert('BaseItems', view(ids.display, 'movies', { DisplayParentId: ids.collectionB }, ids.collectionA));
    await database.insert('BaseItems', view(ids.latest, 'movielatest', { DisplayParentId: ids.collectionA }));
    await database.insert('BaseItems', view(ids.direct, 'unknown'));
    const blockedTag = '30000000-0000-0000-0000-000000000031';
    await database.insert('ItemValues', { ItemValueId: blockedTag, CleanValue: 'hidden', Type: 4, Value: 'hidden' });
    await database.insert('ItemValuesMap', { ItemValueId: blockedTag, ItemId: ids.hidden });
    await runtime.users.updateConfiguration(user.Id, { GroupedFolders: [ids.collectionA] });
    await runtime.users.updatePolicy(user.Id, { ...requireFixture(await runtime.users.getUser(user.Id), 'persisted test user').Policy, BlockedTags: ['hidden'] });
    const { login, messages } = await controlledSession(runtime, 'user-view-playback');

    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.grouped], PlayCommand: 'PlayNow' }, { controllingSessionId: login.SessionInfo.Id });
    assert.deepEqual(messages.pop()!.data.ItemIds, [ids.alpha, ids.bravo, ids.topOnly].map(value => value.replaceAll('-', '')));

    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.display], PlayCommand: 'PlayNow' }, { controllingSessionId: login.SessionInfo.Id });
    assert.deepEqual(messages.pop()!.data.ItemIds, [ids.charlie].map(value => value.replaceAll('-', '')));

    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.latest], PlayCommand: 'PlayNow' }, { controllingSessionId: login.SessionInfo.Id });
    assert.deepEqual(messages.pop()!.data.ItemIds, [ids.bravo, ids.alpha, ids.topOnly].map(value => value.replaceAll('-', '')));

    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.direct], PlayCommand: 'PlayNow' }, { controllingSessionId: login.SessionInfo.Id });
    assert.deepEqual(messages.pop()!.data.ItemIds, [ids.bravo, ids.episode, ids.linked].map(value => value.replaceAll('-', '')));
  } finally { await runtime.close(); }
});

test('remote playback expands movie resume views with version winners and complete DatePlayed ordering', async () => {
  const { runtime, database } = await setup();
  try {
    const ids = {
      collection: '35000000-0000-0000-0000-000000000001', physical: '35000000-0000-0000-0000-000000000002', view: '35000000-0000-0000-0000-000000000003',
      aggregate: '35000000-0000-0000-0000-000000000011', primary: '35000000-0000-0000-0000-000000000012', alternate: '35000000-0000-0000-0000-000000000013',
      owned: '35000000-0000-0000-0000-000000000014', virtual: '35000000-0000-0000-0000-000000000015'
    };
    await database.insert('BaseItems', { ...movie(), Id: ids.collection, Type: 'MediaBrowser.Controller.Entities.CollectionFolder', Name: 'Movies', CleanName: 'movies', SortName: 'movies',
      Data: JSON.stringify({ CollectionType: 'movies', PhysicalFolderIds: [ids.physical] }), MediaType: 'Unknown', Path: null, IsFolder: true });
    await database.insert('BaseItems', { ...movie(), Id: ids.physical, Type: 'MediaBrowser.Controller.Entities.Folder', Name: 'Physical', CleanName: 'physical', SortName: 'physical',
      Data: '{}', MediaType: 'Unknown', Path: 'Z:\\Isolated\\Movies', IsFolder: true });
    const addMovie = (id: string, name: string, options = {} as { PresentationUniqueKey?: unknown; IsVirtualItem?: unknown ; PrimaryVersionId?: string; OwnerId?: string; }) => database.insert('BaseItems', {
      ...movie(), Id: id, Name: name, CleanName: name.toLowerCase(), SortName: name.toLowerCase(), ParentId: ids.physical, TopParentId: ids.physical,
      PresentationUniqueKey: options.PresentationUniqueKey ?? id.replaceAll('-', ''), Path: options.IsVirtualItem ? null : `Z:\\Isolated\\Movies\\${name}.mkv`, ...options
    });
    await addMovie(ids.aggregate, 'Aggregated Date');
    await addMovie(ids.primary, 'Primary Version', { PresentationUniqueKey: 'resume-version-family' });
    await addMovie(ids.alternate, 'Alternate Version', { PresentationUniqueKey: 'resume-version-family', PrimaryVersionId: ids.primary });
    await addMovie(ids.owned, 'Owned', { OwnerId: ids.primary });
    await addMovie(ids.virtual, 'Virtual', { IsVirtualItem: true });
    await database.insert('BaseItems', { ...movie(), Id: ids.view, Type: 'MediaBrowser.Controller.Entities.UserView', Name: 'Resume', CleanName: 'resume', SortName: 'resume',
      Data: JSON.stringify({ ViewType: 'movieresume', DisplayParentId: ids.collection }), MediaType: 'Unknown', Path: null, IsFolder: true });

    const userData = Object.fromEntries(tableDefinition('UserData').columns.map(column => [column.name,
      column.clrType.replace('?', '') === 'DateTime' ? '2026-09-26 00:00:00' : column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : column.clrType === 'long' ? 0n : 0] as const));
    const storedUserId = (await database.rows('Users'))[0].Id;
    const addUserData = (itemId: string, key: string, position: bigint, date: string) => database.insert('UserData', {
      ...userData, UserId: storedUserId, ItemId: itemId, CustomDataKey: key, PlaybackPositionTicks: position, LastPlayedDate: date
    });
    await addUserData(ids.aggregate, 'legacy-aggregate', 1000n, '2026-09-20 12:00:00');
    await addUserData(ids.aggregate, ids.aggregate.replaceAll('-', ''), 0n, '2026-09-30 12:00:00');
    await addUserData(ids.primary, ids.primary.replaceAll('-', ''), 1000n, '2026-09-27 12:00:00');
    await addUserData(ids.alternate, ids.alternate.replaceAll('-', ''), 1000n, '2026-09-29 12:00:00');
    await addUserData(ids.owned, ids.owned.replaceAll('-', ''), 1000n, '2026-10-01 12:00:00');
    await addUserData(ids.virtual, ids.virtual.replaceAll('-', ''), 1000n, '2026-10-02 12:00:00');
    const { login, messages } = await controlledSession(runtime, 'movie-resume-playback');

    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.view], PlayCommand: 'PlayNow' }, { controllingSessionId: login.SessionInfo.Id });
    assert.deepEqual(messages[0].data.ItemIds, [ids.aggregate, ids.alternate].map(value => value.replaceAll('-', '')));
  } finally { await runtime.close(); }
});

test('remote playback uses UserView ParentId only when DisplayParentId is absent and preserves native view failures', async () => {
  const { runtime, database } = await setup();
  try {
    const ids = {
      collection: '31000000-0000-0000-0000-000000000001', physical: '31000000-0000-0000-0000-000000000002', parentView: '31000000-0000-0000-0000-000000000003',
      danglingView: '31000000-0000-0000-0000-000000000004', nextUpView: '31000000-0000-0000-0000-000000000005', missing: '31000000-0000-0000-0000-000000000006',
      alpha: '31000000-0000-0000-0000-000000000011', zulu: '31000000-0000-0000-0000-000000000012', movie: '31000000-0000-0000-0000-000000000013'
    };
    await database.insert('BaseItems', { ...movie(), Id: ids.collection, Type: 'MediaBrowser.Controller.Entities.CollectionFolder', Name: 'Books', CleanName: 'books', SortName: 'books',
      Data: JSON.stringify({ CollectionType: 'books', PhysicalFolderIds: [ids.physical] }), MediaType: 'Unknown', Path: null, IsFolder: true });
    await database.insert('BaseItems', { ...movie(), Id: ids.physical, Type: 'MediaBrowser.Controller.Entities.Folder', Name: 'Physical', CleanName: 'physical', SortName: 'physical',
      Data: '{}', MediaType: 'Unknown', Path: 'Z:\\Isolated\\Books', IsFolder: true });
    for (const [id, name, type] of [[ids.alpha, 'Alpha', 'MediaBrowser.Controller.Entities.AudioBook'], [ids.zulu, 'Zulu', 'MediaBrowser.Controller.Entities.Book'], [ids.movie, 'Movie', 'MediaBrowser.Controller.Entities.Movies.Movie']] satisfies [unknown, unknown, unknown][]) {
      await database.insert('BaseItems', { ...movie(), Id: id, Type: type, Name: name, CleanName: name.toLowerCase(), SortName: name.toLowerCase(), ParentId: ids.physical,
        TopParentId: ids.physical, PresentationUniqueKey: id.replaceAll('-', ''), Data: '{}', MediaType: type.endsWith('AudioBook') ? 'Audio' : 'Unknown', Path: `Z:\\Isolated\\Books\\${name}` });
    }
    const userView = (id: string, viewType: string, data: { DisplayParentId?: string } = {}) => ({ ...movie(), Id: id, Type: 'MediaBrowser.Controller.Entities.UserView', Name: viewType, CleanName: viewType, SortName: viewType,
      ParentId: ids.collection, Data: JSON.stringify({ ViewType: viewType, ...data }), MediaType: 'Unknown', Path: null, IsFolder: true });
    await database.insert('BaseItems', userView(ids.parentView, 'books'));
    await database.insert('BaseItems', userView(ids.danglingView, 'books', { DisplayParentId: ids.missing }));
    await database.insert('BaseItems', userView(ids.nextUpView, 'tvnextup'));
    const { login, messages } = await controlledSession(runtime, 'user-view-parent');

    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.parentView], PlayCommand: 'PlayNow' }, { controllingSessionId: login.SessionInfo.Id });
    assert.deepEqual(messages.pop()!.data.ItemIds, [ids.alpha, ids.zulu].map(value => value.replaceAll('-', '')));

    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.danglingView], PlayCommand: 'PlayNow' }, { controllingSessionId: login.SessionInfo.Id });
    assert.deepEqual(messages.pop()!.data.ItemIds, []);
    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.nextUpView], PlayCommand: 'PlayNow' }, { controllingSessionId: login.SessionInfo.Id });
    assert.deepEqual(messages.pop()!.data.ItemIds, []);
    await assert.rejects(runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.parentView], PlayCommand: 'PlayInstantMix' }, { controllingSessionId: login.SessionInfo.Id }),
      { status: 500, message: 'Error processing request.' });
  } finally { await runtime.close(); }
});

test('remote playback expands the proven primary-episode next-up path in last-watched order', async () => {
  const { runtime, database, user: _user } = await setup();
  try {
    const ids = {
      collection: '33000000-0000-0000-0000-000000000001', physical: '33000000-0000-0000-0000-000000000002', view: '33000000-0000-0000-0000-000000000003',
      a1: '33000000-0000-0000-0000-000000000011', a2: '33000000-0000-0000-0000-000000000012',
      b1: '33000000-0000-0000-0000-000000000021', b2: '33000000-0000-0000-0000-000000000022'
    };
    await database.insert('BaseItems', { ...movie(), Id: ids.collection, Type: 'MediaBrowser.Controller.Entities.CollectionFolder', Name: 'Shows', CleanName: 'shows', SortName: 'shows',
      Data: JSON.stringify({ CollectionType: 'tvshows', PhysicalFolderIds: [ids.physical] }), MediaType: 'Unknown', Path: null, IsFolder: true });
    await database.insert('BaseItems', { ...movie(), Id: ids.physical, Type: 'MediaBrowser.Controller.Entities.Folder', Name: 'Physical', CleanName: 'physical', SortName: 'physical',
      Data: '{}', MediaType: 'Unknown', Path: 'Z:\\Isolated\\Shows', IsFolder: true });
    const episode = (id: string, name: string, key: string, index: number) => ({ ...movie(), Id: id, Type: 'MediaBrowser.Controller.Entities.TV.Episode', Name: name, CleanName: name.toLowerCase(),
      SortName: name.toLowerCase(), ParentId: ids.physical, TopParentId: ids.physical, SeriesPresentationUniqueKey: key, ParentIndexNumber: 1, IndexNumber: index,
      PresentationUniqueKey: id.replaceAll('-', ''), Data: '{}', MediaType: 'Video', Path: `Z:\\Isolated\\Shows\\${name}.mkv`, IsFolder: false, IsVirtualItem: false });
    for (const [id, name, key, index] of [[ids.a1, 'A 1', 'series-a', 1], [ids.a2, 'A 2', 'series-a', 2], [ids.b1, 'B 1', 'series-b', 1], [ids.b2, 'B 2', 'series-b', 2]] as const) {
      await database.insert('BaseItems', episode(id, name, key, index));
    }
    await database.insert('BaseItems', { ...movie(), Id: ids.view, Type: 'MediaBrowser.Controller.Entities.UserView', Name: 'Next up', CleanName: 'next up', SortName: 'next up',
      Data: JSON.stringify({ ViewType: 'tvnextup', DisplayParentId: ids.collection }), MediaType: 'Unknown', Path: null, IsFolder: true });
    const userData = Object.fromEntries(tableDefinition('UserData').columns.map(column => [column.name,
      column.clrType.replace('?', '') === 'DateTime' ? '2026-09-26 00:00:00' : column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : column.clrType === 'long' ? 0n : 0] as const));
    const storedUserId = (await database.rows('Users'))[0].Id;
    for (const [itemId, date] of [[ids.a1, '2026-09-25 12:00:00'], [ids.b1, '2026-09-26 12:00:00']] satisfies [unknown, unknown][]) await database.insert('UserData', {
      ...userData, UserId: storedUserId, ItemId: itemId, CustomDataKey: itemId.replaceAll('-', ''), Played: true, PlayCount: 1, LastPlayedDate: date
    });
    const { login, messages } = await controlledSession(runtime, 'next-up-playback');

    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.view], PlayCommand: 'PlayNow' }, { controllingSessionId: login.SessionInfo.Id });
    assert.deepEqual(messages[0].data.ItemIds, [ids.b2, ids.a2].map(value => value.replaceAll('-', '')));
  } finally { await runtime.close(); }
});

test('remote playback expands movie-genre views through the view clean-name reference', async () => {
  const { runtime, database } = await setup();
  try {
    const ids = {
      collection: '34000000-0000-0000-0000-000000000001', physical: '34000000-0000-0000-0000-000000000002', view: '34000000-0000-0000-0000-000000000003',
      alpha: '34000000-0000-0000-0000-000000000011', zulu: '34000000-0000-0000-0000-000000000012', jazz: '34000000-0000-0000-0000-000000000013',
      action: '34000000-0000-0000-0000-000000000021', jazzValue: '34000000-0000-0000-0000-000000000022'
    };
    await database.insert('BaseItems', { ...movie(), Id: ids.collection, Type: 'MediaBrowser.Controller.Entities.CollectionFolder', Name: 'Movies', CleanName: 'movies', SortName: 'movies',
      Data: JSON.stringify({ CollectionType: 'movies', PhysicalFolderIds: [ids.physical] }), MediaType: 'Unknown', Path: null, IsFolder: true });
    await database.insert('BaseItems', { ...movie(), Id: ids.physical, Type: 'MediaBrowser.Controller.Entities.Folder', Name: 'Physical', CleanName: 'physical', SortName: 'physical',
      Data: '{}', MediaType: 'Unknown', Path: 'Z:\\Isolated\\Movies', IsFolder: true });
    await database.insert('ItemValues', { ItemValueId: ids.action, CleanValue: 'action', Type: 2, Value: 'Action' });
    await database.insert('ItemValues', { ItemValueId: ids.jazzValue, CleanValue: 'jazz', Type: 2, Value: 'Jazz' });
    for (const [id, name, value] of [[ids.alpha, 'Alpha', ids.action], [ids.zulu, 'Zulu', ids.action], [ids.jazz, 'Jazz', ids.jazzValue]] satisfies [unknown, unknown, unknown][]) {
      await database.insert('BaseItems', { ...movie(), Id: id, Name: name, CleanName: name.toLowerCase(), SortName: name.toLowerCase(), ParentId: ids.physical,
        TopParentId: ids.physical, PresentationUniqueKey: id.replaceAll('-', ''), Path: `Z:\\Isolated\\Movies\\${name}.mkv` });
      await database.insert('ItemValuesMap', { ItemValueId: value, ItemId: id });
    }
    await database.insert('BaseItems', { ...movie(), Id: ids.view, Type: 'MediaBrowser.Controller.Entities.UserView', Name: 'Action', CleanName: 'action', SortName: 'action',
      Data: JSON.stringify({ ViewType: 'moviegenre', DisplayParentId: ids.collection }), MediaType: 'Unknown', Path: null, IsFolder: true });
    const { login, messages } = await controlledSession(runtime, 'movie-genre-playback');

    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.view], PlayCommand: 'PlayNow' }, { controllingSessionId: login.SessionInfo.Id });
    assert.deepEqual(messages[0].data.ItemIds, [ids.alpha, ids.zulu].map(value => value.replaceAll('-', '')));
  } finally { await runtime.close(); }
});

test('Jellyfin and Emby casts resolve years, artists and same-name music and film genres against visible media', async t => {
  const { runtime, database, origin, user } = await setup();
  t.after(() => runtime.close());
  const id = (value: number) => 'aa910000-0000-0000-0000-' + String(value).padStart(12, '0');
  const film = movie().Id, track = id(1), clip = id(2), unrelated = id(3), virtual = id(4);
  const genre = id(10), musicGenre = id(11), artist = id(12), year = id(13), invalidYear = id(14);
  const studio = id(15), person = id(16), folder = id(17), videos = id(18);
  const row = (Id: string, type: string, Name: string) => ({
    ...movie(), Id, Type: 'MediaBrowser.Controller.Entities.' + type, Name, CleanName: Name.toLowerCase(), SortName: Name.toLowerCase(),
    Path: null, MediaType: 'Unknown', PresentationUniqueKey: Id.replaceAll('-', ''),
  });
  await database.update('BaseItems', { Id: film }, { ProductionYear: 1998, PresentationUniqueKey: film.replaceAll('-', '') });
  await database.insertBatch('BaseItems', [
    { ...row(folder, 'Folder', 'Physical artist directory'), IsFolder: true },
    { ...row(videos, 'Folder', 'Music videos'), IsFolder: true },
    { ...row(artist, 'Audio.MusicArtist', 'North'), IsFolder: true, ParentId: folder },
    { ...row(genre, 'Genre', 'Journey'), ProductionYear: 1998 },
    row(musicGenre, 'Audio.MusicGenre', 'Journey'),
    row(year, 'Year', '\t+01998 '), row(invalidYear, 'Year', '2147483648'),
    row(studio, 'Studio', 'Beacon'), row(person, 'Person', 'Morgan'),
    { ...row(track, 'Audio.Audio', 'Alpha'), MediaType: 'Audio', ProductionYear: 1998, Path: 'Z:\\Isolated\\alpha.flac' },
    { ...row(clip, 'MusicVideo', 'Bravo'), MediaType: 'Video', ProductionYear: 2001, Path: 'Z:\\Isolated\\bravo.mkv',
      ParentId: videos, TopParentId: videos },
    { ...row(unrelated, 'Audio.Audio', 'Uncredited child'), MediaType: 'Audio', ParentId: artist, Path: 'Z:\\Isolated\\child.flac' },
    { ...row(virtual, 'Movies.Movie', 'Missing'), MediaType: 'Video', ProductionYear: 1998, IsVirtualItem: true },
  ]);
  for (const [ItemValueId, Type, Value, members] of [
    [id(20), 2, 'Journey', [film, track, clip, artist, virtual]],
    [id(21), 0, 'North', [film, track]], [id(22), 1, 'North', [clip]],
    [id(23), 3, 'Beacon', [film, track]], [id(24), 4, 'hidden', [clip]],
    [id(26), 4, 'restricted', [videos]],
  ] as const) {
    await database.insert('ItemValues', { ItemValueId, Type, Value, CleanValue: Value.toLowerCase() });
    for (const ItemId of members) await database.insert('ItemValuesMap', { ItemId, ItemValueId });
  }
  await database.insert('Peoples', postgresTestRow('Peoples', { Id: id(25), Name: 'Morgan', PersonType: 'Actor' }));
  await database.insert('PeopleBaseItemMap', postgresTestRow('PeopleBaseItemMap', { ItemId: film, PeopleId: id(25), ListOrder: 0 }));
  const { login, messages } = await controlledSession(runtime, 'cast-by-name');
  const cast = async (input: string[], expected: string[], emby = false) => {
    messages.length = 0;
    const response = await fetch(origin + (emby ? '/emby' : '') + '/Sessions/' + login.SessionInfo.Id +
      '/Playing?playCommand=PlayNow&itemIds=' + input.join(','), { method: 'POST', signal: t.signal, headers: {
      Authorization: 'MediaBrowser Client="' + (emby ? 'Emby Web' : 'Jellyfin Web') + '", Token="' + login.AccessToken + '"',
    } });
    assert.equal(response.status, 204, await response.text());
    assert.deepEqual(messages.filter(message => message.messageType === 'Play').map(message => message.data.ItemIds),
      [expected.map(value => value.replaceAll('-', ''))]);
  };
  await cast([year], [track, film]);
  await cast([invalidYear], []);
  await cast([artist], [track, clip]);
  await cast([person, studio], [film, track, film]);
  await cast([genre, musicGenre, year, genre], [film, track, clip, track, film, film], true);
  const { Policy } = requireFixture(await runtime.users.getUser(user.Id), 'persisted test user');
  await runtime.users.updatePolicy(user.Id, { ...Policy, BlockedTags: ['hidden'] });
  await cast([genre, musicGenre, artist, year], [film, track, track, track, film]);
  await runtime.users.updatePolicy(user.Id, { ...Policy, BlockedTags: ['restricted'] });
  await cast([artist, videos, musicGenre, artist], [track, track, track], true);
  await runtime.users.updatePolicy(user.Id, Policy);
  await cast([artist, videos, musicGenre], [track, clip, clip, track, clip], true);
});

test('remote playback appends the remaining physical episodes in native aired order', async () => {
  const { runtime, database, origin } = await setup({ DisplaySpecialsWithinSeasons: true });
  try {
    const ids = {
      series: '10000000-0000-0000-0000-000000000001', season0: '10000000-0000-0000-0000-000000000002', season1: '10000000-0000-0000-0000-000000000003', season2: '10000000-0000-0000-0000-000000000004',
      first: '10000000-0000-0000-0000-000000000011', special: '10000000-0000-0000-0000-000000000012', second: '10000000-0000-0000-0000-000000000013', third: '10000000-0000-0000-0000-000000000014', virtual: '10000000-0000-0000-0000-000000000015'
    };
    const seriesKey = 'series-playback-key';
    await database.insert('BaseItems', { ...movie(), Id: ids.series, Type: 'MediaBrowser.Controller.Entities.TV.Series', Name: 'Series', CleanName: 'series', SortName: 'series', PresentationUniqueKey: seriesKey, Data: '{}', MediaType: 'Unknown', Path: null, IsFolder: true });
    for (const [id, index] of [[ids.season0, 0], [ids.season1, 1], [ids.season2, 2]] satisfies [unknown, unknown][]) await database.insert('BaseItems', {
      ...movie(), Id: id, Type: 'MediaBrowser.Controller.Entities.TV.Season', Name: `Season ${index}`, CleanName: `season ${index}`, SortName: String(index).padStart(4, '0'),
      PresentationUniqueKey: `${seriesKey}-${String(index).padStart(3, '0')}`, SeriesPresentationUniqueKey: seriesKey, SeriesId: ids.series, ParentId: ids.series,
      IndexNumber: index, Data: '{}', MediaType: 'Unknown', Path: null, IsFolder: true
    });
    const episodes = [
      [ids.first, ids.season1, 1, 1, 'First', false, {} as { toLowerCase?: never; replaceAll?: never }],
      [ids.special, ids.season0, 0, 1, 'Special', false, { AirsBeforeSeasonNumber: 1, AirsBeforeEpisodeNumber: 2 } as { AirsBeforeSeasonNumber: number; AirsBeforeEpisodeNumber: number } & { toLowerCase?: never; replaceAll?: never }],
      [ids.second, ids.season1, 1, 2, 'Second', false, {}],
      [ids.third, ids.season2, 2, 1, 'Third', false, {}],
      [ids.virtual, ids.season2, 2, 2, 'Missing', true, {}]
    ] satisfies [unknown, unknown, unknown, unknown, unknown, unknown, unknown][];
    for (const [id, seasonId, season, episode, name, virtual, data] of episodes) await database.insert('BaseItems', {
      ...movie(), Id: id, Type: 'MediaBrowser.Controller.Entities.TV.Episode', Name: name, CleanName: name.toLowerCase(),
      SortName: `${String(season).padStart(3, '0')} - ${String(episode).padStart(4, '0')} - ${name}`, PresentationUniqueKey: id.replaceAll('-', ''),
      SeriesPresentationUniqueKey: seriesKey, SeriesId: ids.series, SeasonId: seasonId, ParentId: seasonId, ParentIndexNumber: season, IndexNumber: episode,
      Data: JSON.stringify(data), Path: virtual ? null : `Z:\\Isolated\\${name}.mkv`, IsVirtualItem: virtual, IsFolder: false
    });
    const login = await runtime.authentication.login({ Username: 'CoreFlowAdmin', Pw: 'isolated-core-flow-password' },
      { Client: 'EpisodePlaybackTest', Device: 'Device', DeviceId: 'episode-playback', Version: '1.0' }, { remoteEndPoint: '127.0.0.1' });
    const messages: Array<{ data: { ItemIds: unknown; };  messageType?: string; messageId?: string; }> = [];
    runtime.sessions.attachController(login.SessionInfo.Id, {
      isActive: () => true,
      supportsMediaControl: true,
      sendMessage: async (messageType: string, messageId: string, data) => { messages.push({ messageType, messageId, data: data as { ItemIds: unknown; } }); }
    });
    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.first], PlayCommand: 'PlayNow' }, { controllingSessionId: login.SessionInfo.Id });
    assert.deepEqual(messages[0].data.ItemIds, [ids.first, ids.special, ids.second, ids.third].map(value => value.replaceAll('-', '')));
    // The specials folder expands to a single episode. Its queue projection
    // still carries the series context used to continue in aired order.
    messages.length = 0;
    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.season0], PlayCommand: 'PlayNow' },
      { controllingSessionId: login.SessionInfo.Id });
    assert.deepEqual(messages[0].data.ItemIds, [ids.special, ids.second, ids.third].map(value => value.replaceAll('-', '')));

    // The Shows controller follows a version back to its primary for
    // navigation. SessionManager only extends a queue from an exact match.
    const alternate = '10000000-0000-0000-0000-000000000016';
    const [first] = await database.rows('BaseItems', { where: { Id: ids.first } });
    await database.insert('BaseItems', { ...first, Id: alternate, PrimaryVersionId: ids.first,
      Name: 'First extended', Path: 'Z:\\Isolated\\First extended.mkv' });
    const authorization = (client: string) => ({
      Authorization: `MediaBrowser Client="${client}", Device="Device", DeviceId="episode-playback", Version="1.0", Token="${login.AccessToken}"`,
    });
    const listing = await fetch(origin + '/Shows/' + ids.series + '/Episodes?startItemId=' + alternate + '&isMissing=false',
      { headers: authorization('Jellyfin Web') });
    assert.equal(listing.status, 200);
    const expected = [ids.first, ids.special, ids.second, ids.third].map(value => value.replaceAll('-', ''));
    assert.deepEqual(fixtureArray(await listing.json(), 'Items').map(entry => fixtureValue(entry, 'Id')), expected);
    for (const [prefix, client] of [['', 'Jellyfin Web'], ['/emby', 'Emby Web']] as const) {
      for (const id of [alternate, ids.first]) {
        messages.length = 0;
        const cast = await fetch(origin + prefix + '/Sessions/' + login.SessionInfo.Id +
          '/Playing?playCommand=PlayNow&itemIds=' + id + '&startPositionTicks=125000000', {
          method: 'POST', headers: authorization(client),
        });
        assert.equal(cast.status, 204);
        assert.equal(messages.length, 1);
        assert.equal(messages[0].messageType, 'Play');
        assert.equal(fixtureValue(messages[0].data, 'StartPositionTicks'), 125000000n);
        assert.deepEqual(messages[0].data.ItemIds, id === alternate ? [alternate.replaceAll('-', '')] : expected);
      }
    }
  } finally { await runtime.close(); }
});

test('remote instant mix keeps the source song first and applies native repository exclusions', async () => {
  const { runtime, database } = await setup({}, { metadata: true });
  try {
    const ids = {
      source: '20000000-0000-0000-0000-000000000001', peer: '20000000-0000-0000-0000-000000000002', other: '20000000-0000-0000-0000-000000000003',
      alternate: '20000000-0000-0000-0000-000000000004', owned: '20000000-0000-0000-0000-000000000005', extra: '20000000-0000-0000-0000-000000000006',
      top: '20000000-0000-0000-0000-000000000010'
    };
    for (const [id, name, genre] of [[ids.source, 'Source', 'Rock'], [ids.peer, 'Peer', 'Rock'], [ids.other, 'Other', 'Jazz']] satisfies [unknown, unknown, unknown][]) await database.insert('BaseItems', {
      ...movie(), Id: id, Type: 'MediaBrowser.Controller.Entities.Audio.Audio', Name: name, CleanName: name.toLowerCase(), SortName: name.toLowerCase(),
      Genres: genre, Data: '{}', MediaType: 'Audio', Path: `Z:\\Isolated\\${name}.flac`, IsFolder: false
    });
    const audio = (id: string, name: string, options: { PrimaryVersionId: string; } | { OwnerId: string; ExtraType: null; } | { OwnerId: string; ExtraType: number; }) => ({ ...movie(), Id: id, Type: 'MediaBrowser.Controller.Entities.Audio.Audio', Name: name, CleanName: name.toLowerCase(), SortName: name.toLowerCase(),
      Genres: 'Rock', Data: '{}', MediaType: 'Audio', Path: `Z:\\Isolated\\${name}.flac`, IsFolder: false, TopParentId: ids.top, ...options });
    await database.update('BaseItems', { Id: ids.peer }, { TopParentId: ids.top });
    await database.insert('BaseItems', audio(ids.alternate, 'Alternate', { PrimaryVersionId: ids.peer }));
    await database.insert('BaseItems', audio(ids.owned, 'Owned', { OwnerId: ids.peer, ExtraType: null }));
    await database.insert('BaseItems', audio(ids.extra, 'Extra', { OwnerId: ids.peer, ExtraType: 2 }));
    const values = { Rock: '21000000-0000-0000-0000-000000000001', Jazz: '21000000-0000-0000-0000-000000000002' };
    for (const [genre, itemValueId] of Object.entries(values)) await database.insert('ItemValues', { ItemValueId: itemValueId, CleanValue: genre.toLowerCase(), Type: 2, Value: genre });
    for (const itemId of [ids.source, ids.peer, ids.alternate, ids.owned, ids.extra]) await database.insert('ItemValuesMap', { ItemValueId: values.Rock, ItemId: itemId });
    await database.insert('ItemValuesMap', { ItemValueId: values.Jazz, ItemId: ids.other });
    const login = await runtime.authentication.login({ Username: 'CoreFlowAdmin', Pw: 'isolated-core-flow-password' },
      { Client: 'InstantMixTest', Device: 'Device', DeviceId: 'instant-mix', Version: '1.0' }, { remoteEndPoint: '127.0.0.1' });
    const messages: Array<{ messageType: string; messageId: string; data: { PlayCommand: unknown; ItemIds: unknown[]; } }> = [];
    runtime.sessions.attachController(login.SessionInfo.Id, {
      isActive: () => true,
      supportsMediaControl: true,
      sendMessage: async (messageType: string, messageId: string, data) => { messages.push({ messageType, messageId, data: data as { PlayCommand: unknown; ItemIds: unknown[]; } }); }
    });
    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.source], PlayCommand: 'PlayInstantMix' }, { controllingSessionId: login.SessionInfo.Id });
    assert.equal(messages[0].data.PlayCommand, 'PlayNow');
    assert.equal(messages[0].data.ItemIds[0], ids.source.replaceAll('-', ''));
    assert.deepEqual(messages[0].data.ItemIds.slice(1).toSorted(), [ids.peer, ids.extra].map(value => value.replaceAll('-', '')).toSorted());
  } finally { await runtime.close(); }
});

test('remote instant mix resolves MusicGenre by its stored identity and repository genre links', async () => {
  const { runtime, database } = await setup();
  try {
    const ids = {
      genre: '22000000-0000-0000-0000-000000000001', linked: '22000000-0000-0000-0000-000000000002', rawOnly: '22000000-0000-0000-0000-000000000003',
      rock: '22000000-0000-0000-0000-000000000011', jazz: '22000000-0000-0000-0000-000000000012'
    };
    await database.insert('BaseItems', { ...movie(), Id: ids.genre, Type: 'MediaBrowser.Controller.Entities.Audio.MusicGenre', Name: 'Display name', CleanName: 'rock',
      SortName: 'display name', Data: '{}', MediaType: 'Unknown', Path: null, IsFolder: false });
    for (const [id, name, genres] of [[ids.linked, 'Linked', 'Jazz'], [ids.rawOnly, 'Raw only', 'Rock']] satisfies [unknown, unknown, unknown][]) await database.insert('BaseItems', {
      ...movie(), Id: id, Type: 'MediaBrowser.Controller.Entities.Audio.Audio', Name: name, CleanName: name.toLowerCase(), SortName: name.toLowerCase(),
      Genres: genres, Data: '{}', MediaType: 'Audio', Path: `Z:\\Isolated\\${name}.flac`, IsFolder: false
    });
    await database.insert('ItemValues', { ItemValueId: ids.rock, CleanValue: 'rock', Type: 2, Value: 'Rock' });
    await database.insert('ItemValues', { ItemValueId: ids.jazz, CleanValue: 'jazz', Type: 2, Value: 'Jazz' });
    await database.insert('ItemValuesMap', { ItemValueId: ids.rock, ItemId: ids.linked });
    await database.insert('ItemValuesMap', { ItemValueId: ids.jazz, ItemId: ids.rawOnly });
    const { login, messages } = await controlledSession(runtime, 'music-genre-instant-mix');

    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.genre], PlayCommand: 'PlayInstantMix' }, { controllingSessionId: login.SessionInfo.Id });
    assert.equal(messages[0].data.PlayCommand, 'PlayNow');
    assert.deepEqual(messages[0].data.ItemIds, [ids.linked.replaceAll('-', '')]);
  } finally { await runtime.close(); }
});

test('remote instant mix includes linked children while deriving a regular folder genre set', async () => {
  const { runtime, database } = await setup({}, { metadata: true });
  try {
    const ids = {
      folder: '23000000-0000-0000-0000-000000000001', linked: '23000000-0000-0000-0000-000000000002', peer: '23000000-0000-0000-0000-000000000003',
      jazz: '23000000-0000-0000-0000-000000000004', rockValue: '23000000-0000-0000-0000-000000000011', jazzValue: '23000000-0000-0000-0000-000000000012'
    };
    await database.insert('BaseItems', { ...movie(), Id: ids.folder, Type: 'MediaBrowser.Controller.Entities.Folder', Name: 'Linked folder', CleanName: 'linked folder',
      SortName: 'linked folder', Data: '{}', MediaType: 'Unknown', Path: 'Z:\\Isolated\\Linked', IsFolder: true });
    for (const [id, name, genre] of [[ids.linked, 'Linked', 'Rock'], [ids.peer, 'Peer', 'Rock'], [ids.jazz, 'Jazz', 'Jazz']] satisfies [unknown, unknown, unknown][]) await database.insert('BaseItems', {
      ...movie(), Id: id, Type: 'MediaBrowser.Controller.Entities.Audio.Audio', Name: name, CleanName: name.toLowerCase(), SortName: name.toLowerCase(), Genres: genre,
      Data: '{}', MediaType: 'Audio', Path: `Z:\\Isolated\\${name}.flac`, IsFolder: false
    });
    await database.insert('LinkedChildren', { ParentId: ids.folder, SortOrder: 0, ChildId: ids.linked, ChildType: 1 });
    await database.insert('ItemValues', { ItemValueId: ids.rockValue, CleanValue: 'rock', Type: 2, Value: 'Rock' });
    await database.insert('ItemValues', { ItemValueId: ids.jazzValue, CleanValue: 'jazz', Type: 2, Value: 'Jazz' });
    for (const itemId of [ids.linked, ids.peer]) await database.insert('ItemValuesMap', { ItemValueId: ids.rockValue, ItemId: itemId });
    await database.insert('ItemValuesMap', { ItemValueId: ids.jazzValue, ItemId: ids.jazz });
    const { login, messages } = await controlledSession(runtime, 'linked-folder-instant-mix');

    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.folder], PlayCommand: 'PlayInstantMix' }, { controllingSessionId: login.SessionInfo.Id });
    assert.deepEqual((messages[0].data.ItemIds as { toSorted: () => unknown }).toSorted(), [ids.linked, ids.peer].map(value => value.replaceAll('-', '')).toSorted());
  } finally { await runtime.close(); }
});

test('remote instant mix derives genres from visible audio in a parented music user view', async () => {
  const { runtime, database, user } = await setup({}, { metadata: true });
  try {
    const ids = {
      view: '32000000-0000-0000-0000-000000000001', collectionA: '32000000-0000-0000-0000-000000000002', physicalA: '32000000-0000-0000-0000-000000000003',
      collectionB: '32000000-0000-0000-0000-000000000004', physicalB: '32000000-0000-0000-0000-000000000005', source: '32000000-0000-0000-0000-000000000011',
      peer: '32000000-0000-0000-0000-000000000012', jazz: '32000000-0000-0000-0000-000000000013', hidden: '32000000-0000-0000-0000-000000000014'
    };
    const collection = (id: string, physical: string, name: string) => ({ ...movie(), Id: id, Type: 'MediaBrowser.Controller.Entities.CollectionFolder', Name: name,
      CleanName: name.toLowerCase(), SortName: name.toLowerCase(), Data: JSON.stringify({ CollectionType: 'music', PhysicalFolderIds: [physical] }), MediaType: 'Unknown', Path: null, IsFolder: true });
    const folder = (id: string, name: string) => ({ ...movie(), Id: id, Type: 'MediaBrowser.Controller.Entities.Folder', Name: name, CleanName: name.toLowerCase(), SortName: name.toLowerCase(),
      Data: '{}', MediaType: 'Unknown', Path: `Z:\\Isolated\\${name}`, IsFolder: true });
    await database.insert('BaseItems', collection(ids.collectionA, ids.physicalA, 'Music A'));
    await database.insert('BaseItems', collection(ids.collectionB, ids.physicalB, 'Music B'));
    await database.insert('BaseItems', folder(ids.physicalA, 'Music Physical A'));
    await database.insert('BaseItems', folder(ids.physicalB, 'Music Physical B'));
    for (const [id, name, genre, parent, tags] of [
      [ids.source, 'Source', 'Rock', ids.physicalA, ''], [ids.peer, 'Peer', 'Rock', ids.physicalB, ''],
      [ids.jazz, 'Jazz', 'Jazz', ids.physicalB, ''], [ids.hidden, 'Hidden', 'Rock', ids.physicalA, 'hidden']
    ] satisfies [unknown, unknown, unknown, unknown, unknown][]) await database.insert('BaseItems', {
      ...movie(), Id: id, Type: 'MediaBrowser.Controller.Entities.Audio.Audio', Name: name, CleanName: name.toLowerCase(), SortName: name.toLowerCase(), Genres: genre, Tags: tags,
      ParentId: parent, TopParentId: parent, PresentationUniqueKey: id.replaceAll('-', ''), Data: '{}', MediaType: 'Audio', Path: `Z:\\Isolated\\${name}.flac`, IsFolder: false
    });
    await database.insert('BaseItems', { ...movie(), Id: ids.view, Type: 'MediaBrowser.Controller.Entities.UserView', Name: 'Music', CleanName: 'music', SortName: 'music',
      Data: JSON.stringify({ ViewType: 'music', DisplayParentId: ids.collectionA }), MediaType: 'Unknown', Path: null, IsFolder: true });
    const values = { Rock: '32000000-0000-0000-0000-000000000021', Jazz: '32000000-0000-0000-0000-000000000022', hidden: '32000000-0000-0000-0000-000000000023' };
    for (const [name, itemValueId, type] of [['Rock', values.Rock, 2], ['Jazz', values.Jazz, 2], ['hidden', values.hidden, 4]] satisfies [unknown, unknown, unknown][]) {
      await database.insert('ItemValues', { ItemValueId: itemValueId, CleanValue: name.toLowerCase(), Type: type, Value: name });
    }
    for (const itemId of [ids.source, ids.peer, ids.hidden]) await database.insert('ItemValuesMap', { ItemValueId: values.Rock, ItemId: itemId });
    await database.insert('ItemValuesMap', { ItemValueId: values.Jazz, ItemId: ids.jazz });
    await database.insert('ItemValuesMap', { ItemValueId: values.hidden, ItemId: ids.hidden });
    await runtime.users.updatePolicy(user.Id, { ...requireFixture(await runtime.users.getUser(user.Id), 'persisted test user').Policy, BlockedTags: ['hidden'] });
    const { login, messages } = await controlledSession(runtime, 'user-view-instant-mix');

    await runtime.sessions.sendPlay(login.SessionInfo.Id, { ItemIds: [ids.view], PlayCommand: 'PlayInstantMix' }, { controllingSessionId: login.SessionInfo.Id });
    assert.equal(messages[0].data.PlayCommand, 'PlayNow');
    assert.deepEqual((messages[0].data.ItemIds as { toSorted: () => unknown }).toSorted(), [ids.source, ids.peer].map(value => value.replaceAll('-', '')).toSorted());
  } finally { await runtime.close(); }
});

test('HTTP InstantMix sends source-first audio books over WebSocket and keeps failed views out of the command stream', async () => {
  const { runtime, database, origin } = await setup({}, { metadata: true });
  const ids = {
    book: 'ab220000-0000-0000-0000-000000000001',
    first: 'ab220000-0000-0000-0000-000000000002',
    second: 'ab220000-0000-0000-0000-000000000003',
    genre: 'ab220000-0000-0000-0000-000000000004',
    folder: 'ab220000-0000-0000-0000-000000000005',
    paper: 'ab220000-0000-0000-0000-000000000006',
    view: 'ab220000-0000-0000-0000-000000000007',
  };
  let socket: InstanceType<typeof WebSocket> | undefined;
  const observations: Array<{ itemIds: readonly string[]; status: number; body: string; message?: LosslessJsonValue }> = [];
  try {
    for (const [Id, Type] of [[ids.book, 'AudioBook'], [ids.first, 'Audio.Audio'], [ids.second, 'Audio.Audio']] satisfies [unknown, unknown][]) {
      await database.insert('BaseItems', { ...movie(), Id, Type: `MediaBrowser.Controller.Entities.${Type}`,
        Name: Id, CleanName: Id, SortName: Id, Genres: 'Rock', MediaType: 'Audio',
        Path: `Z:\\Isolated\\${Id}.flac` });
    }
    await database.insert('ItemValues', { ItemValueId: ids.genre, Type: 2, Value: 'Rock', CleanValue: 'rock' });
    for (const ItemId of [ids.book, ids.first, ids.second]) {
      await database.insert('ItemValuesMap', { ItemId, ItemValueId: ids.genre });
    }
    await database.insert('BaseItems', { ...movie(), Id: ids.folder, Type: 'MediaBrowser.Controller.Entities.Folder',
      IsFolder: true, MediaType: 'Unknown', Path: 'Z:\\Isolated\\Books' });
    await database.insert('BaseItems', { ...movie(), Id: ids.paper, Type: 'MediaBrowser.Controller.Entities.Book',
      ParentId: ids.folder, MediaType: 'Book', Path: 'Z:\\Isolated\\Books\\paper.epub' });
    await database.insert('AncestorIds', { ItemId: ids.paper, ParentItemId: ids.folder });
    await database.insert('BaseItems', { ...movie(), Id: ids.view, Type: 'MediaBrowser.Controller.Entities.UserView',
      IsFolder: true, MediaType: 'Unknown', Path: null,
      Data: JSON.stringify({ ViewType: 'books', DisplayParentId: ids.folder }) });
    const login = await runtime.authentication.login({ Username: 'CoreFlowAdmin', Pw: 'isolated-core-flow-password' },
      { Client: 'InstantMixWire', Device: 'Device', DeviceId: 'instant-mix-wire', Version: '1' }, { remoteEndPoint: '127.0.0.1' });
    await runtime.sessions.reportCapabilities(login.SessionInfo.Id, {
      SupportsMediaControl: true, PlayableMediaTypes: ['Audio'], SupportedCommands: [],
    });
    const headers = { Authorization: `MediaBrowser Client="InstantMixWire", Device="Device", DeviceId="instant-mix-wire", Version="1", Token="${login.AccessToken}"` };
    const messages: LosslessJsonValue[] = [];
    socket = new WebSocket(origin.replace('http', 'ws') + `/socket?ApiKey=${login.AccessToken}`);
    socket.on('message', bytes => messages.push(parseLosslessJson(bytes.toString())));
    await new Promise<void>((resolve, reject) => { socket!.once('open', resolve); socket!.once('error', reject); });
    const next = async (type: string) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const index = messages.findIndex(message => (message! as Record<string, unknown>).MessageType === type);
        if (index >= 0) return messages.splice(index, 1)[0];
        await delay(20);
      }
      throw new Error(`Missing ${type} WebSocket message.`);
    };
    await next('ForceKeepAlive');
    socket.send('{"MessageType":"KeepAlive"}');
    await next('KeepAlive');
    const send = async (itemIds: readonly string[]) => {
      const response = await fetch(`${origin}/Sessions/${login.SessionInfo.Id}/Playing?itemIds=${itemIds.join(',')}`
        + '&playCommand=PlayInstantMix&startPositionTicks=9007199254740993&audioStreamIndex=2&startIndex=0',
      { method: 'POST', headers });
      const observation = { itemIds, status: response.status, body: await response.text() };
      observations.push(observation);
      return observation;
    };
    for (const requested of [[ids.book], [ids.book, ids.book]] as const) {
      assert.equal((await send(requested)).status, 204);
      const message = await next('Play');
      assert.match((fixtureValue(message!, "MessageId") as string), /^[0-9a-f]{32}$/u);
      assert.equal((fixtureValue(message!, "Data") as Record<string, unknown>).PlayCommand, 'PlayNow');
      assert.equal((fixtureValue(message!, "Data") as Record<string, unknown>).StartPositionTicks, 9007199254740993n);
      assert.equal((fixtureValue(message!, "Data") as Record<string, unknown>).AudioStreamIndex, 2);
      assert.equal((fixtureValue(message!, "Data") as Record<string, unknown>).StartIndex, 0);
      assert.equal((fixtureValue(message!, "Data") as Record<string, unknown>).ControllingUserId, login.User.Id);
      assert.equal(fixtureValue(message!, "Data", "ItemIds", "length"), requested.length * 3);
      for (let offset = 0; offset < (fixtureValue(message!, "Data", "ItemIds", "length") as number); offset += 3) {
        const mix = (fixtureValue(message!, "Data", "ItemIds") as unknown[]).slice(offset, offset + 3);
        assert.equal(mix[0], ids.book.replaceAll('-', ''));
        assert.deepEqual(mix.slice(1).toSorted(), [ids.first, ids.second].map(value => value.replaceAll('-', '')).toSorted());
      }
      observations.at(-1)!.message = message;
    }
    assert.deepEqual(await send([ids.view]), { itemIds: [ids.view], status: 500, body: 'Error processing request.' });
    await delay(50);
    assert.ok(!messages.some(message => (message! as Record<string, unknown>).MessageType === 'Play'));
    assert.equal((await send([ids.book])).status, 204);
    observations.at(-1)!.message = await next('Play');
    assert.equal(fixtureValue(observations.at(-1), "message", "Data", "ItemIds", "0"), ids.book.replaceAll('-', ''));
    if (process.env.MEDIAMANAGER_INSTANT_MIX_EVIDENCE) {
      const output = path.resolve(process.env.MEDIAMANAGER_INSTANT_MIX_EVIDENCE);
      await mkdir(output, { recursive: true });
      await writeFile(path.join(output, 'wire.json'), stringifyNativeJson({ observations,
        candidateHttpWebSocket: true, nativeHttpVerified: false, genreLifecycleVerified: false, phaseAcceptance: false }) + '\n', { flag: 'wx' });
    }
  } finally { socket?.terminate(); await runtime.close(); }
});

test('Emby Web session events and fallback polling follow only the selected controllable player', async t => {
  const { runtime, origin, database } = await setup();
  runtime.sessions.automaticProgress = false;
  const sockets: WebSocket[] = [];
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    await runtime.close();
  });
  const viewer = await runtime.users.createUser({ Name: 'RemoteViewer', Password: 'personal-device' });
  const policy = { ...viewer.Policy, EnableRemoteControlOfOtherUsers: false };
  await runtime.users.updatePolicy(viewer.Id, policy);
  type Session = { Id: string; NowPlayingItem?: { Id: string; Path?: string; RunTimeTicks?: number }; PlaylistIndex?: number; PlaylistLength?: number; PlaylistItemId?: string;
    SupportedCommands: string[]; PlayState: { IsPaused: boolean; VolumeLevel: number; PlaybackOrder?: string; Shuffle?: boolean } };
  type Update = { EventName: string; SessionInfo?: Session; PositionTicks?: number };
  async function connect(device: string, admin = false, client = 'Emby Web') {
    const prefix = client === 'Emby Web' ? '/emby' : '';
    const login = await runtime.authentication.login(admin
      ? { Username: 'CoreFlowAdmin', Pw: 'isolated-core-flow-password' } : { Username: 'RemoteViewer', Pw: 'personal-device' },
    { Client: client, Device: 'Browser', DeviceId: device, Version: '4.9.5.0' }, { remoteEndPoint: '127.0.0.1' });
    const headers = { Authorization: `MediaBrowser Client="${client}", Device="Browser", DeviceId="${device}", Version="4.9.5.0", Token="${login.AccessToken}"`,
      'Content-Type': 'application/json' };
    const ws = new WebSocket(origin.replace('http', 'ws') + prefix + '/socket?api_key=' + login.AccessToken);
    sockets.push(ws);
    const events: Update[] = [], lists: Session[][] = [];
    const commands: { Name: string; Arguments: Record<string, string>; ControllingUserId: string }[] = [];
    const transports: { Command: string; SeekPositionTicks: number; ControllingUserId: string }[] = [];
    let barriers = 0;
    ws.on('message', raw => {
      const { MessageType, Data } = JSON.parse(raw.toString());
      if (MessageType === 'SessionEvents') events.push(Data);
      if (MessageType === 'GeneralCommand') commands.push(Data);
      if (MessageType === 'Playstate') transports.push(Data);
      if (MessageType === 'Sessions') lists.push(Data);
      if (MessageType === 'KeepAlive') barriers++;
    });
    await once(ws, 'message', { signal: AbortSignal.timeout(10000) });
    const send = (MessageType: string, Data?: string) => ws.send(JSON.stringify({ MessageType, Data }));
    async function barrier() {
      const previous = barriers;
      send('KeepAlive');
      await until(() => barriers > previous);
    }
    async function post(path: string, body: object) {
      const response = await fetch(origin + prefix + '/Sessions/' + path, { method: 'POST', headers, body: JSON.stringify(body) });
      assert.equal(response.status, 204, path);
    }
    async function sessions(query: string) {
      const response = await fetch(origin + prefix + '/Sessions?' + query, { headers });
      assert.equal(response.status, 200);
      return await response.json() as Session[];
    }
    const poll = (id: string) => sessions('Id=' + id + '&IncludeAllSessionsIfAdmin=false');
    async function queue(query: string, status = 200) {
      const response = await fetch(origin + prefix + '/Sessions/PlayQueue?' + query, { headers });
      assert.equal(response.status, status);
      if (response.status !== 200) { await response.arrayBuffer(); return; }
      const page = await response.json() as { Items: { Id: string; Name: string; PlaylistItemId: string; Path?: string }[];
        TotalRecordCount: number };
      assert.deepEqual(Object.keys(page).sort(), ['Items', 'TotalRecordCount']);
      assert.equal(page.TotalRecordCount, page.Items.length);
      assert.ok(page.Items.every(entry => entry.Name === 'Movie' && !entry.Path));
      return page.Items.map(({ Id, PlaylistItemId }) => ({ Id, PlaylistItemId }));
    }
    const next = async (name: string) => {
      await until(() => events.length > 0);
      const event = events.shift()!;
      assert.equal(event.EventName, name);
      return event;
    };
    const capabilities = (enabled: boolean) => post('Capabilities/Full', { SupportsMediaControl: enabled, PlayableMediaTypes: ['Video'],
      SupportedCommands: [prefix ? 'SetShuffle' : 'SetShuffleQueue'] });
    await capabilities(true);
    async function seek(target: string, offset?: string) {
      const query = offset === undefined ? '' : '?SeekPositionTicks=' + offset;
      const response = await fetch(origin + prefix + '/Sessions/' + target + '/Playing/seekrelative' + query, { method: 'POST', headers });
      await response.arrayBuffer();
      return response.status;
    }
    return { id: login.SessionInfo.Id, ws, send, barrier, events, lists, commands, transports, seek, next, post, sessions, poll, capabilities, queue };
  }
  async function until(ready: () => boolean) {
    const deadline = AbortSignal.timeout(10000);
    while (!ready()) await delay(10, undefined, { signal: deadline });
  }
  const remote = await connect('remote'), screen = await connect('theater'), other = await connect('private-screen', true);
  const native = await connect('jellyfin', false, 'Jellyfin Web');
  const grants = 'ControllableByUserId=' + viewer.Id;
  assert.deepEqual((await remote.sessions(grants)).find(row => row.Id === native.id)?.SupportedCommands, ['SetShuffle']);
  assert.deepEqual((await native.sessions(grants)).find(row => row.Id === screen.id)?.SupportedCommands, ['SetShuffleQueue']);
  await remote.post(native.id + '/Command', { Name: 'SetShuffle', Arguments: { Shuffle: true } });
  await native.post(screen.id + '/Command', { Name: 'SetShuffleQueue', Arguments: { ShuffleMode: 'Sorted' } });
  await until(() => native.commands.length === 1 && screen.commands.length === 1);
  const controlling = viewer.Id.replaceAll('-', '');
  assert.deepEqual(native.commands[0], { Name: 'SetShuffleQueue', Arguments: { ShuffleMode: 'Shuffle' }, ControllingUserId: controlling });
  assert.deepEqual(screen.commands[0], { Name: 'SetShuffle', Arguments: { Shuffle: 'false' }, ControllingUserId: controlling });
  const id = movie().Id.replaceAll('-', '');
  const playing = { ItemId: id, MediaSourceId: id, PlaySessionId: 'film', PositionTicks: 15000000, CanSeek: true,
    PlaylistItemId: 'second', NowPlayingQueue: ['first', 'second'].map(PlaylistItemId => ({ Id: id, PlaylistItemId })), Shuffle: false,
    IsPaused: false, VolumeLevel: 42, PlayMethod: 'DirectPlay' };
  const start = (target: string) => remote.send('SessionEventsStart', '100,800,' + target);
  const targetQueue = 'Id=' + screen.id;
  assert.deepEqual(await remote.queue(targetQueue), []);
  assert.deepEqual(await remote.queue(''), []);
  assert.deepEqual(await remote.queue('Id=unknown'), []);
  await native.queue(targetQueue, 404);
  assert.deepEqual(await remote.poll(other.id), []);
  start(other.id);
  assert.deepEqual(await remote.next('RemoteControlDisconnected'), { EventName: 'RemoteControlDisconnected' });
  start(screen.id);
  assert.equal((await remote.next('SessionStarted')).SessionInfo?.Id, screen.id);
  other.send('SessionsStart', '0,1500,0,true,true');
  await other.barrier();
  const indexed = { ...playing, PlaylistItemId: undefined, PlaylistIndex: 1, PlaylistLength: 2 };
  await screen.post('Playing', indexed);
  const started = (await remote.next('PlaybackStart')).SessionInfo;
  assert.equal(started?.Id, screen.id);
  assert.equal(started?.NowPlayingItem?.Id, id);
  assert.equal(started?.NowPlayingItem?.Path, undefined);
  assert.deepEqual([started?.PlayState.Shuffle, started?.PlaylistIndex, started?.PlaylistLength], [false, 1, 2]);
  assert.equal(started?.PlaylistItemId, 'second');
  const initialDuration = started?.NowPlayingItem?.RunTimeTicks;
  assert.ok(!initialDuration);
  const measured = 6600000000;
  await screen.post('Playing/Progress', { ...indexed, NowPlayingQueue: undefined, runTimeTicks: measured });
  const refreshed = (await remote.next('StateChange')).SessionInfo;
  assert.equal(refreshed?.NowPlayingItem?.RunTimeTicks, measured);
  assert.equal(refreshed?.NowPlayingItem?.Path, undefined);
  assert.equal(refreshed?.PlaylistItemId, 'second');
  assert.equal('MeasuredRunTimeTicks' in refreshed!, false);
  assert.ok(!runtime.sessions.getPlaybackItem(screen.id)?.RunTimeTicks);
  await screen.post('Playing/Progress', { ...indexed, RunTimeTicks: 1 });
  await remote.next('TimeUpdate');
  assert.equal((await remote.poll(screen.id))[0].NowPlayingItem?.RunTimeTicks, measured);
  assert.deepEqual(await remote.queue('id=' + screen.id + '&Limit=1&StartIndex=1'), playing.NowPlayingQueue);
  assert.equal((await native.sessions(grants)).find(row => row.Id === screen.id)?.PlaylistItemId, 'second');
  await screen.post('Playing/Progress', { ...indexed, NowPlayingQueue: undefined });
  await remote.next('TimeUpdate');
  assert.equal((await remote.poll(screen.id))[0].NowPlayingItem?.RunTimeTicks, measured);
  assert.equal((await remote.poll(screen.id))[0].PlaylistIndex, 1);
  assert.deepEqual(await remote.queue(targetQueue), playing.NowPlayingQueue);
  assert.deepEqual((await remote.poll(screen.id)).map(row => row.Id), [screen.id]);
  assert.deepEqual((await other.sessions('IncludeAllSessionsIfAdmin=true&IsPlaying=true')).map(row => row.Id), [screen.id]);
  assert.ok(!(await other.sessions('IsPlaying=false')).some(row => row.Id === screen.id));
  await until(() => other.lists.some(rows => rows.some(row => row.Id === screen.id)));
  assert.ok(other.lists.every(rows => rows.every(row => row.Id === screen.id && row.NowPlayingItem)));
  other.send('SessionsStop');
  await other.barrier();
  assert.equal(await remote.seek(other.id, '5000000'), 403);
  assert.equal(await remote.seek(screen.id), 400);
  assert.equal(await native.seek(screen.id, '5000000'), 400);
  assert.equal(await remote.seek(screen.id, '-7500000'), 204);
  await until(() => screen.transports.length === 1);
  assert.deepEqual(screen.transports[0], { Command: 'SeekRelative', SeekPositionTicks: -7500000, ControllingUserId: controlling });
  assert.equal(await remote.seek(native.id, '5000000'), 400);
  const nativePlayback = { ...playing, PlaySessionId: 'native', Item: { Id: id, Name: 'Movie', RunTimeTicks: 90000000 } };
  await native.post('Playing', nativePlayback);
  for (const [offset, position] of [['-5000000', 10000000], ['-9223372036854775808', 0], ['9223372036854775807', 90000000]] as const) {
    assert.equal(await remote.seek(native.id, offset), 204);
    await until(() => native.transports.length === 1);
    assert.deepEqual(native.transports.shift(), { Command: 'Seek', SeekPositionTicks: position, ControllingUserId: controlling });
  }
  await native.post('Playing/Progress', { ...nativePlayback, PositionTicks: 30000000 });
  assert.equal(await remote.seek(native.id, '5000000'), 204);
  await until(() => native.transports.length === 1);
  assert.equal(native.transports.shift()?.SeekPositionTicks, 35000000);
  await native.post('Playing/Stopped', nativePlayback);
  assert.equal(await remote.seek(native.id, '5000000'), 400);
  await native.barrier();
  assert.deepEqual(native.transports, []);
  playing.PositionTicks += 5000000;
  await screen.post('Playing/Progress', playing);
  assert.deepEqual(await remote.next('TimeUpdate'), { EventName: 'TimeUpdate', PositionTicks: playing.PositionTicks });
  playing.Shuffle = true;
  playing.NowPlayingQueue.reverse();
  await screen.post('Playing/Progress', playing);
  const reordered = (await remote.next('ShuffleChange')).SessionInfo;
  assert.deepEqual([reordered?.PlayState.Shuffle, reordered?.PlaylistIndex, reordered?.PlaylistLength], [true, 0, 2]);
  assert.deepEqual(await remote.queue(targetQueue), playing.NowPlayingQueue);
  assert.equal((await remote.poll(screen.id))[0].PlayState.Shuffle, true);
  const canonical = (await native.sessions(grants)).find(row => row.Id === screen.id)!;
  assert.equal(canonical.PlayState.PlaybackOrder, 'Shuffle');
  assert.equal('Shuffle' in canonical.PlayState, false);
  assert.equal('PlaylistIndex' in canonical, false);
  playing.NowPlayingQueue.push({ Id: id, PlaylistItemId: 'third' });
  await screen.post('Playing/Progress', playing);
  assert.equal((await remote.next('PlaylistItemAdd')).SessionInfo?.PlaylistLength, 3);
  playing.NowPlayingQueue.reverse();
  await screen.post('Playing/Progress', playing);
  assert.equal((await remote.next('PlaylistItemMove')).SessionInfo?.PlaylistIndex, 2);
  playing.NowPlayingQueue.shift();
  await screen.post('Playing/Progress', playing);
  assert.equal((await remote.next('PlaylistItemRemove')).SessionInfo?.PlaylistIndex, 1);
  playing.NowPlayingQueue[0].PlaylistItemId = 'replacement';
  await screen.post('Playing/Progress', playing);
  assert.equal((await remote.next('StateChange')).SessionInfo?.PlaylistLength, 2);
  assert.deepEqual(await remote.queue(targetQueue), playing.NowPlayingQueue);
  playing.IsPaused = true;
  await screen.post('Playing/Progress', playing);
  assert.equal((await remote.next('Pause')).SessionInfo?.PlayState.IsPaused, true);
  playing.VolumeLevel = 23;
  await screen.post('Playing/Progress', playing);
  assert.equal((await remote.next('VolumeChange')).SessionInfo?.PlayState.VolumeLevel, 23);
  assert.equal((await remote.poll(screen.id))[0].PlayState.VolumeLevel, 23);
  playing.IsPaused = false;
  await screen.post('Playing/Progress', playing);
  assert.equal((await remote.next('Unpause')).SessionInfo?.PlayState.IsPaused, false);
  await screen.post('Playing/Stopped', playing);
  assert.ok(!(await remote.next('PlaybackStop')).SessionInfo?.NowPlayingItem);
  assert.deepEqual(await remote.queue(targetQueue), playing.NowPlayingQueue);
  await screen.post('Playing', { ...playing, RunTimeTicks: '9223372036854775808' });
  assert.equal((await remote.next('PlaybackStart')).SessionInfo?.NowPlayingItem?.RunTimeTicks, initialDuration);
  await screen.post('Playing', { ...playing, RunTimeTicks: measured });
  assert.equal((await remote.next('StateChange')).SessionInfo?.NowPlayingItem?.RunTimeTicks, measured);
  const unrelated = '33333333333333333333333333333333';
  await screen.post('Playing/Progress', { ...playing, MediaSourceId: unrelated, RunTimeTicks: measured });
  assert.equal((await remote.next('PlaybackStart')).SessionInfo?.NowPlayingItem?.RunTimeTicks, initialDuration);
  await screen.post('Playing/Stopped', playing);
  await remote.next('PlaybackStop');
  await native.post('Playing', { ...playing, RunTimeTicks: measured });
  assert.equal((await remote.poll(native.id))[0].NowPlayingItem?.RunTimeTicks, initialDuration);
  await native.post('Playing/Stopped', playing);
  await database.insert('BaseItems', { ...movie(), Id: '33333333-3333-3333-3333-333333333333',
    Path: 'Z:\\Isolated\\scanned.mkv', RunTimeTicks: 7200000000n });
  const scanned = { ...playing, ItemId: unrelated, MediaSourceId: unrelated, RunTimeTicks: measured };
  await screen.post('Playing', scanned);
  assert.equal((await remote.next('PlaybackStart')).SessionInfo?.NowPlayingItem?.RunTimeTicks, 7200000000);
  await screen.post('Playing/Stopped', scanned);
  await remote.next('PlaybackStop');
  await screen.capabilities(false);
  await remote.next('RemoteControlDisconnected');
  assert.deepEqual(await remote.poll(screen.id), []);
  assert.deepEqual(await remote.queue(targetQueue), []);
  await screen.capabilities(true);
  const many = Array.from({ length: 270 }, (_, index) => ({ Id: id, PlaylistItemId: 'entry-' + index }));
  await other.post('Playing', { ...indexed, PlaylistLength: many.length, PlaylistIndex: 159, NowPlayingQueue: many });
  assert.deepEqual(await remote.queue('Id=' + other.id), []);
  await runtime.users.updatePolicy(viewer.Id, { ...policy, EnableRemoteControlOfOtherUsers: true });
  assert.deepEqual(await remote.queue('Id=' + other.id), many);
  assert.deepEqual((await remote.poll(other.id)).map(row => row.Id), [other.id]);
  // The HTTP fallback was authenticated just before the permission changed.
  // Hold back that account lookup until the new policy is committed.
  const lookup = runtime.users.getUser.bind(runtime.users);
  let revoked = false;
  runtime.users.getUser = async id => {
    const snapshot = await lookup(id);
    if (snapshot?.Id.replaceAll('-', '').toLowerCase() === viewer.Id.replaceAll('-', '').toLowerCase()) {
      runtime.users.getUser = lookup;
      await runtime.users.updatePolicy(viewer.Id, policy);
      revoked = true;
    }
    return snapshot;
  };
  try {
    assert.deepEqual(await remote.poll(other.id), []);
    assert.equal(revoked, true);
  } finally { runtime.users.getUser = lookup; }
  await runtime.users.updatePolicy(viewer.Id, { ...policy, EnableRemoteControlOfOtherUsers: true });
  const read = runtime.sessions.getSessions.bind(runtime.sessions);
  async function whileReading(change: () => Promise<unknown>) {
    let updated = false;
    runtime.sessions.getSessions = async (auth, options) => {
      const result = await read(auth, options);
      if (options?.sessionId === other.id && !updated) { updated = true; await change(); }
      return result;
    };
    try {
      assert.deepEqual(await remote.queue('Id=' + other.id), []);
      assert.ok(updated);
    } finally { runtime.sessions.getSessions = read; }
  }
  await whileReading(() => other.post('Playing/Progress', indexed));
  assert.deepEqual(await remote.queue('Id=' + other.id), indexed.NowPlayingQueue);
  await whileReading(() => runtime.users.updatePolicy(viewer.Id, policy));
  await runtime.users.updatePolicy(viewer.Id, { ...policy, EnableRemoteControlOfOtherUsers: true });
  await other.post('Playing/Progress', { ...indexed, NowPlayingQueue: [many[0], many[0]] });
  assert.deepEqual(await remote.queue('Id=' + other.id), []);
  const withScan = [many[0], { Id: unrelated, PlaylistItemId: 'scanned' }];
  await other.post('Playing/Progress', { ...indexed, NowPlayingQueue: withScan });
  assert.deepEqual(await remote.queue('Id=' + other.id), withScan);
  await other.post('Playing/Progress', { ...indexed, NowPlayingQueue: [many[0], { Id: '4'.repeat(32), PlaylistItemId: 'gone' }] });
  await remote.queue('Id=' + other.id, 500);
  await other.post('Playing/Stopped', playing);
  const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  runtime.sessions.getSessions = async (auth, options) => {
    const result = await read(auth, options);
    if (options?.sessionId === screen.id) { waiting.resolve(); await release.promise; }
    return result;
  };
  try {
    remote.send('SessionEventsStart', '0,800,' + screen.id);
    await Promise.race([waiting.promise, delay(10000, undefined, { ref: false }).then(() => assert.fail('Missing player lookup'))]);
    remote.send('SessionEventsStart', '0,800,' + other.id);
    await remote.barrier();
  } finally {
    runtime.sessions.getSessions = read;
    release.resolve();
  }
  assert.equal((await remote.next('SessionStarted')).SessionInfo?.Id, other.id);
  await runtime.users.updatePolicy(viewer.Id, policy);
  await remote.next('RemoteControlDisconnected');
  assert.deepEqual(await remote.poll(other.id), []);
  assert.deepEqual(await remote.queue('Id=' + other.id), []);
  start(screen.id);
  remote.send('SessionEventsStop');
  await remote.barrier();
  await screen.capabilities(true);
  start(screen.id);
  assert.equal((await remote.next('SessionStarted')).SessionInfo?.Id, screen.id);
  screen.ws.close();
  assert.deepEqual(await remote.next('SessionEnded'), { EventName: 'SessionEnded' });
  assert.deepEqual(remote.events, []);
});

test('WebSocket authorization, cross-user control, subscription visibility and handshake cultures remain isolated', async () => {
  const { runtime, origin, user } = await setup();
  const sockets: Array<WebSocket> = [];
  try {
    const second = await runtime.users.createUser({ Name: 'Second', Password: 'password' });
    const login = async (name: string, password: string, device: string) => runtime.authentication.login({ Username: name, Pw: password }, { Client: 'SocketTest', Device: 'Device', DeviceId: device, Version: '1.0' }, { remoteEndPoint: '127.0.0.1' });
    const first = await login('CoreFlowAdmin', 'isolated-core-flow-password', 'first');
    const other = await login('Second', 'password', 'second');
    const responseCode = (url: string | URL) => new Promise<undefined | number>((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.on('unexpected-response', (_, response) => { response.resume(); socket.terminate(); resolve(response.statusCode); });
      socket.on('error', () => {});
      socket.on('open', () => { socket.terminate(); reject(new Error('Unauthenticated upgrade succeeded.')); });
    });
    assert.equal(await responseCode(origin.replace('http', 'ws') + '/socket'), 403);
    assert.equal(await responseCode(origin.replace('http', 'ws') + '/socket?ApiKey=invalid'), 403);
    assert.equal(await responseCode(origin.replace('http', 'ws') + '/socket?api_key=invalid'), 403);
    const connected = async (token: string, language: string, tokenParameter = 'ApiKey') => {
      const ws = new WebSocket(origin.replace('http', 'ws') + `/socket?${tokenParameter}=${token}`, { headers: { 'Accept-Language': language } });
      sockets.push(ws);
      const messages: LosslessJsonValue[] = [];
      ws.on('message', bytes => messages.push(parseLosslessJson(bytes.toString())));
      const received = (type: string, start = 0) => messages.slice(start).filter(entry => fixtureField(entry, 'MessageType') === type);
      async function next(type: string, start = 0) {
        const signal = AbortSignal.timeout(10000);
        while (!received(type, start).length) await once(ws, 'message', { signal });
        return received(type, start)[0];
      }
      async function barrier() {
        const start = messages.length;
        ws.send('{"MessageType":"KeepAlive"}');
        await next('KeepAlive', start);
      }
      await next('ForceKeepAlive');
      ws.send('{"MessageType":"SessionsStart","Data":"0,10000"}');
      await barrier();
      return { ws, messages, received, next, barrier };
    };
    const english = await connected(first.AccessToken, 'en-US');
    const chinese = await connected(other.AccessToken, 'zh-CN', 'api_key');
    const observed: Array<(string | null | undefined)[]> = [];
    const getSessions = runtime.sessions.getSessions.bind(runtime.sessions);
    runtime.sessions.getSessions = async auth => { observed.push([auth.UserId, runtime.localization.context.uiCulture]); return getSessions(auth); };
    const adminStart = english.messages.length, userStart = chinese.messages.length;
    await runtime.sessions.reportCapabilities(other.SessionInfo.Id, { SupportsMediaControl: true });
    const [adminView, userView] = await Promise.all([english.next('Sessions', adminStart), chinese.next('Sessions', userStart)]);
    assert.deepEqual(new Set(observed.map(([id, language]) => `${id}:${language}`)), new Set([`${user.Id}:en-US`, `${second.Id}:zh-CN`]));
    assert.equal(fixtureArray(userView, 'Data').length, 1);
    assert.equal(fixtureArray(adminView, 'Data').length, 2);
    await assert.rejects(runtime.sessions.sendPlaystate(first.SessionInfo.Id, { Command: 'Pause' }, { controllingSessionId: other.SessionInfo.Id }), { status: 403 });
    await runtime.users.updatePolicy(second.Id, { ...requireFixture(await runtime.users.getUser(second.Id), 'persisted test user').Policy, EnableRemoteControlOfOtherUsers: true });
    await runtime.sessions.sendPlaystate(first.SessionInfo.Id, { Command: 'Pause' }, { controllingSessionId: other.SessionInfo.Id });
    assert.equal(fixtureValue(await english.next('Playstate'), 'Data', 'ControllingUserId'), second.Id);
    const remainingAdmin = await runtime.users.createUser({ Name: 'RemainingAdministrator' });
    await runtime.users.updatePolicy(remainingAdmin.Id, { ...remainingAdmin.Policy, IsAdministrator: true });
    const authenticated = Promise.withResolvers<void>(), resumeUpgrade = Promise.withResolvers<void>();
    const authenticate = runtime.authentication.authenticate.bind(runtime.authentication);
    let pendingUpgrade = true;
    runtime.authentication.authenticate = async request => {
      const auth = await authenticate(request);
      if (pendingUpgrade) {
        pendingUpgrade = false;
        authenticated.resolve();
        await resumeUpgrade.promise;
      }
      return auth;
    };
    const demoteDuringUpgrade = async () => {
      await authenticated.promise;
      try {
        await runtime.users.updatePolicy(user.Id, { ...requireFixture(await runtime.users.getUser(user.Id), 'persisted test user').Policy, IsAdministrator: false });
      } finally { resumeUpgrade.resolve(); }
    };
    let opening: Awaited<ReturnType<typeof connected>>;
    try {
      [opening] = await Promise.all([connected(first.AccessToken, 'en-US'), demoteDuringUpgrade()]);
    } finally {
      resumeUpgrade.resolve();
      runtime.authentication.authenticate = authenticate;
    }
    // A role change narrows visibility on established and in-flight sockets.
    // Both must agree with a new connection using the same still-valid token.
    const viewers = [english, opening, await connected(first.AccessToken, 'en-US')];
    await Promise.all(viewers.map(viewer => viewer.barrier()));
    const starts = viewers.map(viewer => viewer.messages.length);
    await runtime.sessions.reportCapabilities(other.SessionInfo.Id, { SupportsMediaControl: true });
    await Promise.all(viewers.map((viewer, i) => viewer.next('Sessions', starts[i])));
    for (const [i, viewer] of viewers.entries()) {
      for (const snapshot of viewer.received('Sessions', starts[i])) {
        assert.deepEqual(fixtureArray(snapshot, 'Data').map(session => fixtureField(session, 'Id')), [first.SessionInfo.Id]);
      }
    }
    const current = requireFixture(await runtime.users.getUser(user.Id), 'demoted user');
    const signal = AbortSignal.timeout(10000);
    const [closed] = await Promise.all([
      Promise.all(viewers.map(viewer => once(viewer.ws, 'close', { signal }))),
      runtime.users.updatePolicy(user.Id, { ...current.Policy, IsDisabled: true }),
    ]);
    assert.deepEqual(closed.map(([code]) => code), [1008, 1008, 1008]);
    await chinese.barrier();
    const [[code, reason]] = await Promise.all([once(chinese.ws, 'close', { signal: AbortSignal.timeout(10000) }),
      runtime.authentication.logout(other.AccessToken)]);
    assert.equal(code, 1000);
    assert.equal(reason.toString(), 'System Shutdown');
    assert.equal(chinese.ws.readyState, WebSocket.CLOSED);
    assert.throws(() => runtime.sessions.getSession(other.SessionInfo.Id), { status: 404 });
  } finally { for (const socket of sockets) socket.terminate(); await runtime.close(); }
});
