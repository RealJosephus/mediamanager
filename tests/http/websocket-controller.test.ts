
import { testDouble, type TestDoubleInput } from '../helpers/test-double.ts';
import type { LosslessJsonValue } from '../../src/core/json.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { DeviceService } from '../../src/users/device-service.js';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { createWebSocketServer, type WebSocketOptions } from '../../src/http/websocket.js';
import { NetworkHost } from '../../src/network/host.js';
import { applyCors } from '../../src/http/cors.js';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';

type Auth = Parameters<WebSocketOptions['sessions']['logActivity']>[0];
type Controller = Parameters<WebSocketOptions['sessions']['attachController']>[1];

const runInLocale = <Result>(_locale: unknown, operation: () => Result) => operation();

function testSocketServer(options: TestDoubleInput<WebSocketOptions, true>) {
  return createWebSocketServer(options as WebSocketOptions);
}

interface WireMessage { MessageType: string; MessageId?: string; Data?: LosslessJsonValue }
type MessagePredicate = (message: WireMessage) => boolean;
interface MessageWaiter { matches: MessagePredicate; resolve(message: WireMessage): void; timeout?: NodeJS.Timeout }

class FakeSessions extends EventEmitter {
  declare controller?: Controller;
  declare getSessions?: (auth: Auth) => Promise<unknown[]>;

  attachments = 0;
  detachments = 0;
  async logActivity(_auth: Auth) { return { Id: 'websocket-controller-session' }; }

  attachController(_sessionId: string, controller: Controller): () => void | Promise<void> {
    this.attachments += 1;
    this.controller = controller;
    return () => { this.detachments += 1; };
  }
}

function inbox(socket: WebSocket) {
  const messages: WireMessage[] = [];
  const waiters: MessageWaiter[] = [];
  socket.on('message', bytes => {
    const value = parseLosslessJson(bytes.toString());
    assert.ok(value && typeof value === 'object' && !Array.isArray(value) && typeof value.MessageType === 'string');
    const message = value as typeof value & WireMessage;
    messages.push(message);
    for (const waiter of [...waiters]) {
      if (!waiter.matches(message)) continue;
      clearTimeout(waiter.timeout);
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(message);
    }
  });
  return {
    messages,
    next(matches: MessagePredicate, timeoutMs = 1000) {
      const existing = messages.find(matches);
      if (existing) return Promise.resolve(existing);
      return new Promise<WireMessage>((resolve, reject) => {
        const waiter: MessageWaiter = { matches, resolve };
        waiter.timeout = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error('Missing expected WebSocket message.'));
        }, timeoutMs);
        waiters.push(waiter);
      });
    }
  };
}

async function connect(origin: string, path = '/socket?ApiKey=test-token') {
  const socket = new WebSocket(origin.replace('http', 'ws') + path);
  const received = inbox(socket);
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  await received.next((message) => message.MessageType === 'ForceKeepAlive');
  return { socket, received };
}

function restartHost(baseUrl = '') {
  return new NetworkHost(testDouble<ConstructorParameters<typeof NetworkHost>[0]>({
    network: { getAllBindInterfaces: () => ['127.0.0.1'] },
    getNetworkConfiguration: () => ({ InternalHttpPort: 0, InternalHttpsPort: 8920, EnableIPv4: true, BaseUrl: baseUrl }),
    getSystemConfiguration: () => ({})
  }));
}

for (const reload of [false, true]) test('a reserved restart listener authenticates queued upgrades before the HTTP gate opens' +
  (reload ? ' across a committed restore reload' : ''), { timeout: 10000 }, async t => {
  const host = restartHost(), first = reload ? restartHost() : host;
  const attempts: string[] = [];
  const webSockets = testSocketServer({ networkHost: host, sessions: new FakeSessions(),
    authentication: { async authenticate(request) {
      attempts.push(request.url!);
      return { IsAuthenticated: request.url === '/socket?ApiKey=test-token' };
    } },
    localization: { negotiate: () => testDouble<import('../../src/core/i18n.js').LocalizationContext>({ uiCulture: 'en-US' }), run: runInLocale },
  });
  t.after(async () => { await webSockets.close(); await host.close(); await first.close(); });
  const [reservation] = await first.reserve();
  const origin = 'http://127.0.0.1:' + reservation.port;
  const waiting = once(reservation.server, 'upgrade');
  const pending = connect(origin);
  await waiting;
  if (reload) {
    const [active] = await host.reserve(first);
    assert.equal(active.server, reservation.server);
    assert.equal(first.signal.aborted, true);
    assert.deepEqual(first.listeners, []);
  }
  assert.deepEqual(attempts, []);
  const ping = await fetch(origin + '/System/Ping', { signal: t.signal });
  assert.equal(ping.status, 503);
  await ping.text();
  await host.start({ webSockets, handler: (_req, response) => response.writeHead(503).end() });
  const viewer = await pending;
  assert.equal(host.coreStartupHasCompleted, false);
  await assert.rejects(connect(origin, '/socket?ApiKey=revoked'), /403/);
  assert.deepEqual(attempts, ['/socket?ApiKey=test-token', '/socket?ApiKey=revoked']);
  host.completeStartup();
  viewer.socket.send(JSON.stringify({ MessageType: 'KeepAlive' }));
  await viewer.received.next(message => message.MessageType === 'KeepAlive');
  viewer.socket.close();
  await once(viewer.socket, 'close');
});

test('preflights crossing a restore use the new CORS policy once, before the HTTP gate opens', { timeout: 10000 }, async t => {
  const first = restartHost(), restored = restartHost();
  t.after(async () => { await restored.close(); await first.close(); });
  const [reservation] = await first.reserve();
  const origin = 'http://127.0.0.1:' + reservation.port;
  const allowed = 'https://player.example', removed = 'https://former.example';
  const headers = { origin: allowed, 'Access-Control-Request-Method': 'GET',
    'Access-Control-Request-Headers': 'authorization, content-type' };
  const attempts: string[] = [];
  for (const options of [{ method: 'OPTIONS', headers: { origin: allowed } },
    { method: 'OPTIONS', headers, body: 'not a preflight' }, { method: 'POST', headers, body: 'not a read' }]) {
    const early = await fetch(origin + '/System/Endpoint', { ...options, signal: t.signal });
    assert.equal(early.status, 503);
    assert.equal(early.headers.get('access-control-allow-origin'), null);
    await early.text();
  }
  const endpoint = '/System/Endpoint', bitrate = '/Playback/BitrateTest?Size=500000';
  const firstRequest = once(reservation.server, 'request');
  const endpointCheck = fetch(origin + endpoint, { method: 'OPTIONS', headers, signal: t.signal });
  assert.equal((await firstRequest)[1].writableEnded, false);
  const [active] = await restored.reserve(first);
  assert.equal(active.server, reservation.server);
  const secondRequest = once(active.server, 'request');
  const bitrateCheck = fetch(origin + bitrate, { method: 'OPTIONS', headers: { ...headers, origin: removed }, signal: t.signal });
  assert.equal((await secondRequest)[1].writableEnded, false);
  const controller = new AbortController();
  const disconnected = once(active.server, 'request');
  const cancelled = assert.rejects(fetch(origin + '/cancel', { method: 'OPTIONS', headers, signal: controller.signal }),
    { name: 'AbortError' });
  const closed = once((await disconnected)[1], 'close');
  controller.abort();
  await Promise.all([cancelled, closed]);
  await restored.start({ handler(request, response) {
    attempts.push(request.url!);
    if (!applyCors(request, response, { CorsHosts: [allowed] })) response.writeHead(503).end();
  } });
  const [accepted, denied] = await Promise.all([endpointCheck, bitrateCheck]);
  assert.equal(restored.coreStartupHasCompleted, false);
  assert.deepEqual(attempts, [endpoint, bitrate]);
  assert.equal(accepted.status, 204);
  assert.equal(accepted.headers.get('access-control-allow-origin'), allowed);
  assert.equal(accepted.headers.get('access-control-allow-methods'), 'GET');
  assert.equal(accepted.headers.get('access-control-allow-headers'), 'authorization,content-type');
  assert.equal(denied.status, 204);
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
  assert.equal(denied.headers.get('access-control-allow-headers'), null);
  restored.completeStartup();
});

test('a different restored base path drops queued upgrades and only binds the new transport', { timeout: 10000 }, async t => {
  const first = restartHost(), restored = restartHost('/restored');
  t.after(async () => { await restored.close(); await first.close(); });
  const [old] = await first.reserve();
  const waiting = once(old.server, 'upgrade');
  const denied = assert.rejects(connect('http://127.0.0.1:' + old.port), /socket hang up|ECONNRESET|closed/iu);
  await waiting;
  const preflight = once(old.server, 'request');
  const dropped = assert.rejects(fetch('http://127.0.0.1:' + old.port + '/System/Endpoint', { method: 'OPTIONS',
    headers: { origin: 'https://player.example', 'Access-Control-Request-Method': 'GET' }, signal: t.signal }), /fetch failed/iu);
  assert.equal((await preflight)[1].writableEnded, false);
  const [next] = await restored.reserve(first);
  await Promise.all([denied, dropped]);
  assert.notEqual(old.server, next.server);
  assert.equal(old.server.listening, false);
  assert.equal(next.server.listening, true);
  await restored.start({ handler: (_req, response) => response.writeHead(204).end() });
  const other = restartHost('/restored');
  t.after(() => other.close());
  await assert.rejects(other.reserve(restored), /Only a reserved listener/);
  assert.equal((await fetch('http://127.0.0.1:' + next.port + '/restored/System/Ping', { signal: t.signal })).status, 204);
});

test('a dashboard receives the control state when the player connects after reporting capabilities', { timeout: 5000 }, async t => {
  const server = createServer(), sessions = new FakeSessions();
  let controllable = false;
  sessions.logActivity = async auth => ({ Id: auth.DeviceId! });
  sessions.getSessions = async () => [{ Id: 'player', SupportsRemoteControl: controllable }];
  const attach = sessions.attachController.bind(sessions);
  sessions.attachController = (id, controller) => {
    const detach = attach(id, controller);
    if (id === 'player') controllable = Boolean(controller.supportsMediaControl);
    sessions.emit('SessionControllerConnected', { SessionInfo: { Id: id } });
    return detach;
  };
  const webSockets = testSocketServer({ sessions,
    authentication: { async authenticate(request) {
      return { IsAuthenticated: true, DeviceId: new URL(request.url!, 'http://localhost').searchParams.get('device') };
    } },
    localization: { negotiate: () => testDouble<import('../../src/core/i18n.js').LocalizationContext>({ uiCulture: 'en-US' }), run: runInLocale },
  });
  webSockets.attach(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await webSockets.close(); await new Promise<Error | undefined>(resolve => server.close(resolve)); });
  const origin = 'http://127.0.0.1:' + listeningPort(server);
  const dashboard = await connect(origin, '/socket?device=dashboard');
  dashboard.socket.send(JSON.stringify({ MessageType: 'SessionsStart', Data: '0,60000' }));
  dashboard.socket.send(JSON.stringify({ MessageType: 'KeepAlive' }));
  await dashboard.received.next(message => message.MessageType === 'KeepAlive');
  sessions.emit('CapabilitiesChanged', { SessionInfo: { Id: 'player' } });
  const sessionsFrame = (enabled: boolean) => (message: WireMessage) => {
    if (message.MessageType !== 'Sessions' || !Array.isArray(message.Data)) return false;
    const row = message.Data[0];
    return !!row && typeof row === 'object' && !Array.isArray(row) && row.Id === 'player' && row.SupportsRemoteControl === enabled;
  };
  await dashboard.received.next(sessionsFrame(false));
  const player = await connect(origin, '/socket?device=player');
  await dashboard.received.next(sessionsFrame(true));
  player.socket.close();
  dashboard.socket.close();
});

for (const stage of ['localization', 'controller attachment']) {
  test(`a failed WebSocket ${stage} closes the client and allows a new connection`, { timeout: 5000 }, async t => {
    const server = createServer(), sessions = new FakeSessions(), errors: unknown[] = [];
    const failure = new Error(`Controlled ${stage} failure`);
    let remainingFailures = 1;
    const failOnce = (expected: string) => { if (stage === expected && remainingFailures-- > 0) throw failure; };
    const attach = sessions.attachController.bind(sessions);
    sessions.attachController = (...args) => { failOnce('controller attachment'); return attach(...args); };
    const webSockets = testSocketServer({ sessions,
      authentication: { authenticate: async () => ({ IsAuthenticated: true }) },
      localization: { negotiate: () => testDouble<import('../../src/core/i18n.js').LocalizationContext>(({ uiCulture: 'en-US' })),
        run: <Result>(_locale: unknown, operation: () => Result) => { failOnce('localization'); return operation(); } },
      onError: error => errors.push(error),
    });
    webSockets.attach(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { await webSockets.close(); await new Promise<Error | undefined>(resolve => server.close(resolve)); });
    const origin = `http://127.0.0.1:${listeningPort(server)}`;
    const first = new WebSocket(origin.replace('http', 'ws') + '/socket');
    assert.deepEqual((await once(first, 'close')).slice(0, 1), [1000]);
    assert.deepEqual(errors, [failure]);
    const { socket } = await connect(origin);
    try { assert.equal(sessions.attachments, 1); }
    finally { socket.close(); await once(socket, 'close'); }
  });
}

test('authenticated control messages accept 64 KiB and close with 1009 one byte over', { timeout: 5000 }, async t => {
  const server = createServer();
  const webSockets = testSocketServer({
    authentication: { authenticate: async () => ({ IsAuthenticated: true }) },
    sessions: new FakeSessions(),
    localization: { negotiate: () => testDouble<import('../../src/core/i18n.js').LocalizationContext>(({ uiCulture: 'en-US' })), run: runInLocale }
  });
  webSockets.attach(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await webSockets.close(); await new Promise<Error | undefined>(resolve => server.close(resolve)); });
  const { socket, received } = await connect(`http://127.0.0.1:${listeningPort(server)}`);
  const message = '{"MessageType":"KeepAlive"}'.padEnd(64 * 1024, ' ');
  socket.send(message);
  await received.next((reply) => reply.MessageType === 'KeepAlive');
  const closed = new Promise<number>(resolve => socket.once('close', code => resolve(code)));
  socket.send(message, { fin: false });
  socket.send(' ', { fin: true });
  assert.equal(await closed, 1009);
  assert.equal(received.messages.filter(reply => reply.MessageType === 'KeepAlive').length, 1);
});

test('one session sends UserDataChanged only to its most recently active open WebSocket', async t => {
  const server = createServer();
  const sessions = new FakeSessions();
  const errors: Array<{ message?: unknown; code?: unknown }> = [];
  let now = 100;
  const localization = {
    negotiate: () => ({ uiCulture: 'en-US' }),
    run: <Result>(_locale: unknown, operation: () => Result) => operation()
  };
  const webSockets = testSocketServer({
    authentication: { authenticate: async () => ({ IsAuthenticated: true }) },
    sessions,
    localization: testDouble<import('../../src/core/i18n.js').Localization>(localization),
    clock: () => now,
    onError: error => errors.push(error!)
  });
  const clients = [];
  let webSocketsClosed = false;
  try {
    webSockets.attach(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${listeningPort(server)}`;
    const first = await connect(origin); clients.push(first);
    now = 200;
    const second = await connect(origin); clients.push(second);

    assert.ok(sessions.controller, 'the shared session controller is attached');
    const secondMessageId = '22222222222222222222222222222222';
    await sessions.controller.sendMessage('UserDataChanged', secondMessageId, { Target: 'second' });
    await second.received.next((message) => message.MessageId === secondMessageId);

    now = 300;
    first.socket.send(stringifyNativeJson({ MessageType: 'KeepAlive' })!);
    await first.received.next((message) => message.MessageType === 'KeepAlive');
    const firstMessageId = '11111111111111111111111111111111';
    await sessions.controller.sendMessage('UserDataChanged', firstMessageId, { Target: 'first' });
    await first.received.next((message) => message.MessageId === firstMessageId);

    const firstClosed = new Promise<number>(resolve => first.socket.once('close', code => resolve(code)));
    const secondClosed = new Promise<number>(resolve => second.socket.once('close', code => resolve(code)));
    await webSockets.close();
    webSocketsClosed = true;
    assert.equal(await firstClosed, 1000);
    assert.equal(await secondClosed, 1000);
    assert.equal(sessions.controller.isActive(), false);
    assert.deepEqual(first.received.messages.filter(message => message.MessageType === 'UserDataChanged'), [{
      MessageType: 'UserDataChanged', MessageId: firstMessageId, Data: { Target: 'first' }
    }]);
    assert.deepEqual(second.received.messages.filter(message => message.MessageType === 'UserDataChanged'), [{
      MessageType: 'UserDataChanged', MessageId: secondMessageId, Data: { Target: 'second' }
    }]);
    t.diagnostic(JSON.stringify({ attachments: sessions.attachments, detachments: sessions.detachments,
      diagnostics: errors.map(error => ({ message: error?.message, code: error?.code })) }));
  } finally {
    for (const { socket } of clients) if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
    if (!webSocketsClosed) await webSockets.close();
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('locking a user closes established and concurrently authenticated sockets for that user', { timeout: 5000 }, async t => {
  const server = createServer(), users = new EventEmitter(), sessions = new FakeSessions();
  const user = { Id: '11111111111111111111111111111111', Policy: { IsDisabled: false } };
  const other = { Id: '22222222222222222222222222222222', Policy: { IsDisabled: false } };
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const activity: unknown[] = [];
  sessions.logActivity = async auth => { assert.ok(auth.User); activity.push(auth.User.Id); return { Id: auth.User.Id }; };
  let locked = false;
  const webSockets = testSocketServer({
    users, sessions,
    authentication: { async authenticate(request) {
      const query = new URL(request.url!, 'http://localhost').searchParams;
      if (query.has('other')) return { IsAuthenticated: true, User: testDouble<NonNullable<import('../../src/users/user-contracts.js').UserSnapshot>>(other) };
      if (locked) throw Object.assign(new Error('User account has been disabled.'), { status: 401 });
      if (query.has('pending')) { started.resolve(); await release.promise; }
      return { IsAuthenticated: true, User: testDouble<NonNullable<import('../../src/users/user-contracts.js').UserSnapshot>>(user) };
    } },
    localization: { negotiate: () => testDouble<import('../../src/core/i18n.js').LocalizationContext>(({ uiCulture: 'en-US' })), run: runInLocale },
  });
  webSockets.attach(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { release.resolve(); await webSockets.close(); await new Promise<Error | undefined>(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${listeningPort(server)}`;
  const current = await connect(origin), unaffected = await connect(origin, '/socket?other');
  const pending = new WebSocket(origin.replace('http', 'ws') + '/socket?pending');
  const closed = Promise.all([once(current.socket, 'close'), once(pending, 'close')]);
  await started.promise;
  locked = true;
  users.emit('UserLockedOut', { ...user, Policy: { IsDisabled: true } });
  release.resolve();
  assert.deepEqual((await closed).map(([code]) => code), [1008, 1008]);
  assert.deepEqual(activity, [user.Id, other.Id]);
  unaffected.socket.send(JSON.stringify({ MessageType: 'KeepAlive' }));
  await unaffected.received.next((message) => message.MessageType === 'KeepAlive');
});

test('a second policy change during the post-activity check cannot restore an older administrator snapshot', { timeout: 5000 }, async t => {
  const server = createServer(), users = new EventEmitter(), sessions = new FakeSessions();
  const account = (IsAdministrator: boolean) => testDouble<import('../../src/users/user-contracts.js').UserSnapshot>({
    Id: '11111111111111111111111111111111', Policy: { IsDisabled: false, IsAdministrator },
  });
  const viewer = account(false), admin = account(true);
  let current = viewer;
  sessions.logActivity = async () => {
    current = admin;
    users.emit('UserUpdated', current);
    return { Id: 'viewer' };
  };
  const roles: (boolean | undefined)[] = [];
  sessions.getSessions = async auth => {
    roles.push(auth.User?.Policy?.IsAdministrator);
    return [{ Id: 'private', UserId: '22222222222222222222222222222222', AdditionalUsers: [] }];
  };
  const webSockets = testSocketServer({ users, sessions,
    authentication: { async authenticate() {
      const snapshot = current;
      if (snapshot === admin) {
        current = viewer;
        users.emit('UserUpdated', current);
      }
      return { IsAuthenticated: true, User: snapshot, IsAdministrator: snapshot.Policy.IsAdministrator };
    } },
    localization: { negotiate: () => testDouble<import('../../src/core/i18n.js').LocalizationContext>({ uiCulture: 'en-US' }), run: runInLocale },
  });
  webSockets.attach(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await webSockets.close(); await new Promise<Error | undefined>(resolve => server.close(resolve)); });
  const { socket, received } = await connect(`http://127.0.0.1:${listeningPort(server)}`);
  socket.send(JSON.stringify({ MessageType: 'SessionsStart', Data: '0,1000' }));
  socket.send(JSON.stringify({ MessageType: 'KeepAlive' }));
  await received.next(message => message.MessageType === 'KeepAlive');
  sessions.emit('CapabilitiesChanged', {});
  assert.deepEqual((await received.next(message => message.MessageType === 'Sessions')).Data, []);
  assert.deepEqual(roles, [false]);
});

test('a local WebSocket retains access after a policy update and closes when its device loses access', { timeout: 5000 }, async t => {
  const server = createServer(), users = new EventEmitter();
  const user = { Id: '11111111111111111111111111111111', Policy: { Allowed: true } };
  const remoteEndPoints: Array<string | null> = [];
  const webSockets = testSocketServer({ users, sessions: new FakeSessions(),
    authentication: {
      async authenticate() { return { IsAuthenticated: true, User: testDouble<NonNullable<import('../../src/users/user-contracts.js').UserSnapshot>>(user), DeviceId: 'player' }; },
      checkUserAccess(_user, { remoteEndPoint }) { remoteEndPoints.push(remoteEndPoint); },
      checkDeviceAccess(current: import('../../src/users/user-contracts.js').UserSnapshot, deviceId: null | string) { if ((!('Allowed' in current.Policy) || !current.Policy.Allowed) && deviceId === 'player') throw new Error('Device blocked'); }
    },
    localization: { negotiate: () => testDouble<import('../../src/core/i18n.js').LocalizationContext>(({ uiCulture: 'en-US' })), run: runInLocale }
  });
  webSockets.attach(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await webSockets.close(); await new Promise<Error | undefined>(resolve => server.close(resolve)); });
  const { socket, received } = await connect(`http://127.0.0.1:${listeningPort(server)}`);
  users.emit('UserUpdated', user);
  socket.send(JSON.stringify({ MessageType: 'KeepAlive' }));
  await received.next((message) => message.MessageType === 'KeepAlive');
  const closed = once(socket, 'close');
  users.emit('UserUpdated', { ...user, Policy: { Allowed: false } });
  assert.equal((await closed)[0], 1008);
  assert.deepEqual(remoteEndPoints, ['127.0.0.1', '127.0.0.1']);
});

test('one client can keep receiving session snapshots while another client waits on its lookup', { timeout: 5000 }, async t => {
  const server = createServer(), sessions = new FakeSessions();
  const lookup = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let generation = 0;
  sessions.getSessions = async auth => {
    if (auth.DeviceId === 'waiting') { lookup.resolve(); await resume.promise; }
    return [{ generation }];
  };
  const webSockets = testSocketServer({ sessions,
    authentication: { async authenticate(request) {
      return { IsAuthenticated: true, DeviceId: new URL(request.url!, 'http://localhost').searchParams.get('device') };
    } },
    localization: { negotiate: () => testDouble<import('../../src/core/i18n.js').LocalizationContext>(({ uiCulture: 'en-US' })), run: runInLocale }
  });
  webSockets.attach(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { resume.resolve(); await webSockets.close(); await new Promise<Error | undefined>(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${listeningPort(server)}`;
  const slow = await connect(origin, '/socket?device=waiting'), ready = await connect(origin, '/socket?device=ready');
  for (const client of [slow, ready]) {
    client.socket.send(JSON.stringify({ MessageType: 'SessionsStart', Data: '0,1000' }));
    client.socket.send(JSON.stringify({ MessageType: 'KeepAlive' }));
    await client.received.next((message) => message.MessageType === 'KeepAlive');
  }
  const snapshot = (number: number) => (message: WireMessage) => {
    if (message.MessageType !== 'Sessions' || !Array.isArray(message.Data)) return false;
    const row = message.Data[0];
    return !!row && typeof row === 'object' && !Array.isArray(row) && row.generation === number;
  };
  generation = 1;
  sessions.emit('PlaybackProgress', { IsAutomated: false });
  await Promise.all([lookup.promise, ready.received.next(snapshot(1))]);
  generation = 2;
  sessions.emit('PlaybackProgress', { IsAutomated: false });
  await ready.received.next(snapshot(2));
  resume.resolve();
  await slow.received.next(snapshot(2));
});

test('close waits for an established controller detach within the shutdown deadline', async () => {
  const server = createServer();
  const sessions: EventEmitter & Partial<Pick<FakeSessions, 'logActivity' | 'attachController'>> = new EventEmitter();
  const detachGate = Promise.withResolvers<void>();
  const detachStarted = Promise.withResolvers<void>();
  let detachFinished = 0;
  sessions.logActivity = async () => ({ Id: 'slow-detach' });
  sessions.attachController = () => async () => {
    detachStarted.resolve();
    await detachGate.promise;
    detachFinished += 1;
  };
  const webSockets = testSocketServer({
    authentication: { authenticate: async () => ({ IsAuthenticated: true }) },
    sessions,
    localization: {
      negotiate: () => testDouble<import('../../src/core/i18n.js').LocalizationContext>(({ uiCulture: 'en-US' })),
      run: runInLocale
    }
  });
  let client: Awaited<ReturnType<typeof connect>> | undefined;
  let closed = false;
  try {
    webSockets.attach(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    client = await connect(`http://127.0.0.1:${listeningPort(server)}`);
    client.socket.close(1000);
    await detachStarted.promise;
    const closing = webSockets.close();
    assert.equal(await Promise.race([closing.then(() => 'closed'), delay(20, 'waiting')]), 'waiting');
    detachGate.resolve();
    await closing;
    closed = true;
    assert.equal(detachFinished, 1);
  } finally {
    detachGate.resolve();
    if (client?.socket.readyState !== WebSocket.CLOSED) client?.socket.terminate();
    if (!closed) await webSockets.close();
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('close bounds a pending activity handshake and forbids post-close controller attachment', async () => {
  const server = createServer();
  const sessions: EventEmitter & Partial<Pick<FakeSessions, 'logActivity' | 'attachController'>> = new EventEmitter();
  const activity = Promise.withResolvers<{ Id: string; }>();
  const entered = Promise.withResolvers<void>();
  let attached = 0;
  sessions.logActivity = async () => {
    entered.resolve();
    return activity.promise;
  };
  sessions.attachController = () => {
    attached += 1;
    return () => {};
  };
  const errors = [];
  const webSockets = testSocketServer({
    authentication: { authenticate: async () => ({ IsAuthenticated: true }) },
    sessions,
    localization: {
      negotiate: () => testDouble<import('../../src/core/i18n.js').LocalizationContext>(({ uiCulture: 'en-US' })),
      run: runInLocale
    },
    onError: error => errors.push(error)
  });
  let socket: InstanceType<typeof WebSocket> | undefined;
  let closed = false;
  try {
    webSockets.attach(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `ws://127.0.0.1:${listeningPort(server)}`;
    socket = new WebSocket(`${origin}/socket?ApiKey=test-token`);
    await new Promise<void>((resolve, reject) => { socket!.once('open', resolve); socket!.once('error', reject); });
    await entered.promise;

    await Promise.race([
      webSockets.close(),
      delay(1500).then(() => { throw new Error('WebSocket close did not bound a pending activity handshake.'); })
    ]);
    closed = true;
    activity.resolve({ Id: 'too-late' });
    await delay(20);

    assert.equal(attached, 0, 'a handshake completing after close must not attach a session controller');
    await webSockets.close();
  } finally {
    activity.resolve({ Id: 'cleanup' });
    if (socket?.readyState !== WebSocket.CLOSED) socket?.terminate();
    if (!closed) await webSockets.close();
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('a client disconnect during activity logging still releases the created session', async () => {
  const server = createServer();
  const sessions: EventEmitter & Partial<Pick<FakeSessions, 'logActivity' | 'attachController'>> = new EventEmitter();
  const activity = Promise.withResolvers<{ Id: string; }>();
  const entered = Promise.withResolvers<void>();
  const detached = Promise.withResolvers<void>();
  let attached = 0;
  let detachments = 0;
  sessions.logActivity = async () => {
    entered.resolve();
    return activity.promise;
  };
  sessions.attachController = () => {
    attached += 1;
    return () => {
      detachments += 1;
      detached.resolve();
    };
  };
  const webSockets = testSocketServer({
    authentication: { authenticate: async () => ({ IsAuthenticated: true }) },
    sessions,
    localization: {
      negotiate: () => testDouble<import('../../src/core/i18n.js').LocalizationContext>(({ uiCulture: 'en-US' })),
      run: runInLocale
    }
  });
  let socket: InstanceType<typeof WebSocket> | undefined;
  let closed = false;
  try {
    webSockets.attach(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    socket = new WebSocket(`ws://127.0.0.1:${listeningPort(server)}/socket?ApiKey=test-token`);
    await new Promise<void>((resolve, reject) => { socket!.once('open', resolve); socket!.once('error', reject); });
    await entered.promise;
    const socketClosed = new Promise<void>(resolve => socket!.once('close', resolve));
    socket.terminate();
    await socketClosed;

    activity.resolve({ Id: 'disconnected-activity' });
    await detached.promise;
    assert.equal(attached, 1);
    assert.equal(detachments, 1);

    await webSockets.close();
    closed = true;
  } finally {
    activity.resolve({ Id: 'cleanup' });
    if (socket?.readyState !== WebSocket.CLOSED) socket?.terminate();
    if (!closed) await webSockets.close();
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('close destroys and bounds a raw upgrade waiting on authentication', async () => {
  const server = createServer();
  const sessions: EventEmitter & Partial<Pick<FakeSessions, 'logActivity' | 'attachController'>> = new EventEmitter();
  const authenticationGate = Promise.withResolvers<{ IsAuthenticated: boolean; }>();
  const authenticationStarted = Promise.withResolvers<void>();
  let attached = 0;
  sessions.attachController = () => { attached += 1; return () => {}; };
  const webSockets = testSocketServer({
    authentication: {
      authenticate: async () => {
        authenticationStarted.resolve();
        return authenticationGate.promise;
      }
    },
    sessions,
    localization: {
      negotiate: () => testDouble<import('../../src/core/i18n.js').LocalizationContext>(({ uiCulture: 'en-US' })),
      run: runInLocale
    }
  });
  let socket: InstanceType<typeof WebSocket> | undefined;
  let closed = false;
  try {
    webSockets.attach(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    socket = new WebSocket(`ws://127.0.0.1:${listeningPort(server)}/socket?ApiKey=test-token`);
    socket.on('error', () => {});
    await authenticationStarted.promise;

    await Promise.race([
      webSockets.close(),
      delay(1500).then(() => { throw new Error('WebSocket close did not bound a pending authentication upgrade.'); })
    ]);
    closed = true;
    const openConnections = await new Promise<number>((resolve, reject) => {
      server.getConnections((error, count) => error ? reject(error) : resolve(count));
    });
    assert.equal(openConnections, 0, 'shutdown destroys the pre-WebSocket TCP connection');
    authenticationGate.resolve({ IsAuthenticated: true });
    await delay(20);
    assert.equal(attached, 0, 'late authentication cannot attach a session controller');
  } finally {
    authenticationGate.resolve({ IsAuthenticated: true });
    if (socket?.readyState !== WebSocket.CLOSED) socket?.terminate();
    if (!closed) await webSockets.close();
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('WebSocket upgrade enforces authentication.authorize policy checks', { timeout: 5000 }, async t => {
  const server = createServer();
  const webSockets = testSocketServer({
    authentication: {
      authenticate: async () => ({ IsAuthenticated: true, User: testDouble<NonNullable<import('../../src/users/user-contracts.js').UserSnapshot>>({ Id: 'u1', Policy: { EnableRemoteAccess: false } }) }),
      authorize() { throw Object.assign(new Error('Forbidden'), { status: 403 }); },
    },
    sessions: new FakeSessions(),
    localization: { negotiate: () => testDouble<import('../../src/core/i18n.js').LocalizationContext>(({ uiCulture: 'en-US' })), run: runInLocale },
  });
  webSockets.attach(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await webSockets.close(); await new Promise<Error | undefined>(resolve => server.close(resolve)); });
  const socket = new WebSocket(`ws://127.0.0.1:${listeningPort(server)}/socket?ApiKey=test-token`);
  const status = await new Promise<undefined | number>((resolve, reject) => {
    socket.once('unexpected-response', (_req, res) => resolve(res.statusCode));
    socket.once('open', () => reject(new Error('Unauthorized WebSocket upgrade should not succeed.')));
    socket.once('error', () => {});
  });
  assert.equal(status, 403);
});

test('DeviceService.delete revokes deleted device tokens and WebSocket closes mid-logActivity revoked connections with 1008', { timeout: 5000 }, async t => {
  const revoked: string[] = [];
  const endedDevices: string[] = [];
  const endedTokens: string[] = [];
  const deviceDb = testDouble<import('../../src/users/device-contracts.js').DeviceDatabase>({
    rows: async () => [{ DeviceId: 'dev-1', AccessToken: 'tok-1' }] as never,
    deleteWhere: async () => 1n,
  });
  const deviceService = new DeviceService(testDouble<NonNullable<ConstructorParameters<typeof DeviceService>[0]>>({
    store: {
      transaction: async <Result>(operation: (database: import('../../src/users/device-contracts.js').DeviceDatabase) => Promise<Result>) => operation(deviceDb),
    },
    users: { loadUser: async () => null },
    sessions: {
      getDeviceCapabilities: () => ({}),
      updateDeviceOptions: () => {},
      endByDevice: async id => { endedDevices.push(id); },
      endByToken: async token => { if (token) endedTokens.push(token); },
    },
    onTokenRevoked: token => { revoked.push(token); },
  }));
  assert.equal(await deviceService.delete(['dev-1']), true);
  assert.deepEqual(revoked, ['tok-1']);
  assert.deepEqual(endedDevices, ['dev-1']);
  assert.deepEqual(endedTokens, ['tok-1']);

  const server = createServer();
  const authEvents = new EventEmitter();
  const logActivityStarted = Promise.withResolvers<void>();
  const logActivityRelease = Promise.withResolvers<void>();
  let authCalls = 0, attached = 0;
  const user = testDouble<NonNullable<import('../../src/users/user-contracts.js').UserSnapshot>>({
    Id: '11111111-1111-1111-1111-111111111111', Policy: { IsDisabled: false, IsAdministrator: false },
  });
  const sessions = new FakeSessions();
  sessions.logActivity = async () => {
    logActivityStarted.resolve();
    await logActivityRelease.promise;
    return { Id: 'session-revoked' };
  };
  sessions.attachController = () => { attached++; return () => {}; };
  const authentication = Object.assign(authEvents, {
    authenticate: async () => {
      if (++authCalls === 1) return { IsAuthenticated: true, IsApiKey: false, Token: 'tok-1', DeviceId: 'dev-1', User: user };
      throw Object.assign(new Error('Unauthorized'), { status: 401 });
    },
  });
  const webSockets = testSocketServer({
    authentication: testDouble<NonNullable<Parameters<typeof testSocketServer>[0]['authentication']>>(authentication),
    sessions,
    localization: { negotiate: () => testDouble<import('../../src/core/i18n.js').LocalizationContext>(({ uiCulture: 'en-US' })), run: runInLocale },
  });
  webSockets.attach(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    logActivityRelease.resolve();
    await webSockets.close();
    await new Promise<Error | undefined>(resolve => server.close(resolve));
  });
  const socket = new WebSocket(`ws://127.0.0.1:${listeningPort(server)}/socket?ApiKey=tok-1`);
  const closed = new Promise<number>(resolve => socket.once('close', code => resolve(code)));
  await logActivityStarted.promise;
  authEvents.emit('TokenRevoked', 'tok-1');
  logActivityRelease.resolve();
  assert.equal(await closed, 1008);
  assert.equal(attached, 0);
});
