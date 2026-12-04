import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { createWebSocketServer } from '../../src/http/websocket.js';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';

class FakeSessions extends EventEmitter {
  attachments = 0;
  detachments = 0;
  async logActivity() { return { Id: 'websocket-controller-session' }; }

  attachController(_sessionId, controller) {
    this.attachments += 1;
    this.controller = controller;
    return () => { this.detachments += 1; };
  }
}

function inbox(socket) {
  const messages = [];
  const waiters = [];
  socket.on('message', bytes => {
    const message = parseLosslessJson(bytes.toString());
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
    next(matches, timeoutMs = 1000) {
      const existing = messages.find(matches);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const waiter = { matches, resolve };
        waiter.timeout = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error('Missing expected WebSocket message.'));
        }, timeoutMs);
        waiters.push(waiter);
      });
    }
  };
}

async function connect(origin, path = '/socket?ApiKey=test-token') {
  const socket = new WebSocket(origin.replace('http', 'ws') + path);
  const received = inbox(socket);
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  await received.next(message => message.MessageType === 'ForceKeepAlive');
  return { socket, received };
}

for (const stage of ['localization', 'controller attachment']) {
  test(`a failed WebSocket ${stage} closes the client and allows a new connection`, { timeout: 5000 }, async t => {
    const server = createServer(), sessions = new FakeSessions(), errors = [];
    const failure = new Error(`Controlled ${stage} failure`);
    let remainingFailures = 1;
    const failOnce = expected => { if (stage === expected && remainingFailures-- > 0) throw failure; };
    const attach = sessions.attachController.bind(sessions);
    sessions.attachController = (...args) => { failOnce('controller attachment'); return attach(...args); };
    const webSockets = createWebSocketServer({ sessions,
      authentication: { authenticate: async () => ({ IsAuthenticated: true }) },
      localization: { negotiate: () => ({ uiCulture: 'en-US' }),
        run: (_locale, operation) => { failOnce('localization'); return operation(); } },
      onError: error => errors.push(error),
    });
    webSockets.attach(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { await webSockets.close(); await new Promise(resolve => server.close(resolve)); });
    const origin = `http://127.0.0.1:${server.address().port}`;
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
  const webSockets = createWebSocketServer({
    authentication: { authenticate: async () => ({ IsAuthenticated: true }) },
    sessions: new FakeSessions(),
    localization: { negotiate: () => ({ uiCulture: 'en-US' }), run: (_locale, operation) => operation() }
  });
  webSockets.attach(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await webSockets.close(); await new Promise(resolve => server.close(resolve)); });
  const { socket, received } = await connect(`http://127.0.0.1:${server.address().port}`);
  const message = '{"MessageType":"KeepAlive"}'.padEnd(64 * 1024, ' ');
  socket.send(message);
  await received.next(reply => reply.MessageType === 'KeepAlive');
  const closed = new Promise(resolve => socket.once('close', resolve));
  socket.send(message, { fin: false });
  socket.send(' ', { fin: true });
  assert.equal(await closed, 1009);
  assert.equal(received.messages.filter(reply => reply.MessageType === 'KeepAlive').length, 1);
});

test('one session sends UserDataChanged only to its most recently active open WebSocket', async t => {
  const server = createServer();
  const sessions = new FakeSessions();
  const errors = [];
  let now = 100;
  const localization = {
    negotiate: () => ({ uiCulture: 'en-US' }),
    run: (_locale, operation) => operation()
  };
  const webSockets = createWebSocketServer({
    authentication: { authenticate: async () => ({ IsAuthenticated: true }) },
    sessions,
    localization,
    clock: () => now,
    onError: error => errors.push(error)
  });
  const clients = [];
  let webSocketsClosed = false;
  try {
    webSockets.attach(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const first = await connect(origin); clients.push(first);
    now = 200;
    const second = await connect(origin); clients.push(second);

    assert.ok(sessions.controller, 'the shared session controller is attached');
    const secondMessageId = '22222222222222222222222222222222';
    await sessions.controller.sendMessage('UserDataChanged', secondMessageId, { Target: 'second' });
    await second.received.next(message => message.MessageId === secondMessageId);

    now = 300;
    first.socket.send(stringifyNativeJson({ MessageType: 'KeepAlive' }));
    await first.received.next(message => message.MessageType === 'KeepAlive');
    const firstMessageId = '11111111111111111111111111111111';
    await sessions.controller.sendMessage('UserDataChanged', firstMessageId, { Target: 'first' });
    await first.received.next(message => message.MessageId === firstMessageId);

    const firstClosed = new Promise(resolve => first.socket.once('close', code => resolve(code)));
    const secondClosed = new Promise(resolve => second.socket.once('close', code => resolve(code)));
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
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('locking a user closes established and concurrently authenticated sockets for that user', { timeout: 5000 }, async t => {
  const server = createServer(), users = new EventEmitter(), sessions = new FakeSessions();
  const user = { Id: '11111111111111111111111111111111', Policy: { IsDisabled: false } };
  const other = { Id: '22222222222222222222222222222222', Policy: { IsDisabled: false } };
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const activity = [];
  sessions.logActivity = async auth => { activity.push(auth.User.Id); return { Id: auth.User.Id }; };
  let locked = false;
  const webSockets = createWebSocketServer({
    users, sessions,
    authentication: { async authenticate(request) {
      const query = new URL(request.url, 'http://localhost').searchParams;
      if (query.has('other')) return { IsAuthenticated: true, User: other };
      if (locked) throw Object.assign(new Error('User account has been disabled.'), { status: 401 });
      if (query.has('pending')) { started.resolve(); await release.promise; }
      return { IsAuthenticated: true, User: user };
    } },
    localization: { negotiate: () => ({ uiCulture: 'en-US' }), run: (_locale, operation) => operation() },
  });
  webSockets.attach(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { release.resolve(); await webSockets.close(); await new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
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
  await unaffected.received.next(message => message.MessageType === 'KeepAlive');
});

test('a local WebSocket retains access after a policy update and closes when its device loses access', { timeout: 5000 }, async t => {
  const server = createServer(), users = new EventEmitter();
  const user = { Id: '11111111111111111111111111111111', Policy: { Allowed: true } };
  const remoteEndPoints = [];
  const webSockets = createWebSocketServer({ users, sessions: new FakeSessions(),
    authentication: {
      async authenticate() { return { IsAuthenticated: true, User: user, DeviceId: 'player' }; },
      checkUserAccess(_user, { remoteEndPoint }) { remoteEndPoints.push(remoteEndPoint); },
      checkDeviceAccess(current, deviceId) { if (!current.Policy.Allowed && deviceId === 'player') throw new Error('Device blocked'); }
    },
    localization: { negotiate: () => ({ uiCulture: 'en-US' }), run: (_locale, operation) => operation() }
  });
  webSockets.attach(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await webSockets.close(); await new Promise(resolve => server.close(resolve)); });
  const { socket, received } = await connect(`http://127.0.0.1:${server.address().port}`);
  users.emit('UserUpdated', user);
  socket.send(JSON.stringify({ MessageType: 'KeepAlive' }));
  await received.next(message => message.MessageType === 'KeepAlive');
  const closed = once(socket, 'close');
  users.emit('UserUpdated', { ...user, Policy: { Allowed: false } });
  assert.equal((await closed)[0], 1008);
  assert.deepEqual(remoteEndPoints, ['127.0.0.1', '127.0.0.1']);
});

test('one client can keep receiving session snapshots while another client waits on its lookup', { timeout: 5000 }, async t => {
  const server = createServer(), sessions = new FakeSessions();
  const lookup = Promise.withResolvers(), resume = Promise.withResolvers();
  let generation = 0;
  sessions.getSessions = async auth => {
    if (auth.DeviceId === 'waiting') { lookup.resolve(); await resume.promise; }
    return [{ generation }];
  };
  const webSockets = createWebSocketServer({ sessions,
    authentication: { async authenticate(request) {
      return { IsAuthenticated: true, DeviceId: new URL(request.url, 'http://localhost').searchParams.get('device') };
    } },
    localization: { negotiate: () => ({ uiCulture: 'en-US' }), run: (_locale, operation) => operation() }
  });
  webSockets.attach(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { resume.resolve(); await webSockets.close(); await new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const slow = await connect(origin, '/socket?device=waiting'), ready = await connect(origin, '/socket?device=ready');
  for (const client of [slow, ready]) {
    client.socket.send(JSON.stringify({ MessageType: 'SessionsStart', Data: '0,1000' }));
    client.socket.send(JSON.stringify({ MessageType: 'KeepAlive' }));
    await client.received.next(message => message.MessageType === 'KeepAlive');
  }
  const snapshot = number => message => message.MessageType === 'Sessions' && message.Data[0].generation === number;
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
  const sessions = new EventEmitter();
  const detachGate = Promise.withResolvers();
  const detachStarted = Promise.withResolvers();
  let detachFinished = 0;
  sessions.logActivity = async () => ({ Id: 'slow-detach' });
  sessions.attachController = () => async () => {
    detachStarted.resolve();
    await detachGate.promise;
    detachFinished += 1;
  };
  const webSockets = createWebSocketServer({
    authentication: { authenticate: async () => ({ IsAuthenticated: true }) },
    sessions,
    localization: {
      negotiate: () => ({ uiCulture: 'en-US' }),
      run: (_locale, operation) => operation()
    }
  });
  let client;
  let closed = false;
  try {
    webSockets.attach(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    client = await connect(`http://127.0.0.1:${server.address().port}`);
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
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('close bounds a pending activity handshake and forbids post-close controller attachment', async () => {
  const server = createServer();
  const sessions = new EventEmitter();
  const activity = Promise.withResolvers();
  const entered = Promise.withResolvers();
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
  const webSockets = createWebSocketServer({
    authentication: { authenticate: async () => ({ IsAuthenticated: true }) },
    sessions,
    localization: {
      negotiate: () => ({ uiCulture: 'en-US' }),
      run: (_locale, operation) => operation()
    },
    onError: error => errors.push(error)
  });
  let socket;
  let closed = false;
  try {
    webSockets.attach(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `ws://127.0.0.1:${server.address().port}`;
    socket = new WebSocket(`${origin}/socket?ApiKey=test-token`);
    await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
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
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('a client disconnect during activity logging still releases the created session', async () => {
  const server = createServer();
  const sessions = new EventEmitter();
  const activity = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const detached = Promise.withResolvers();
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
  const webSockets = createWebSocketServer({
    authentication: { authenticate: async () => ({ IsAuthenticated: true }) },
    sessions,
    localization: {
      negotiate: () => ({ uiCulture: 'en-US' }),
      run: (_locale, operation) => operation()
    }
  });
  let socket;
  let closed = false;
  try {
    webSockets.attach(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/socket?ApiKey=test-token`);
    await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    await entered.promise;
    const socketClosed = new Promise(resolve => socket.once('close', resolve));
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
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('close destroys and bounds a raw upgrade waiting on authentication', async () => {
  const server = createServer();
  const sessions = new EventEmitter();
  const authenticationGate = Promise.withResolvers();
  const authenticationStarted = Promise.withResolvers();
  let attached = 0;
  sessions.attachController = () => { attached += 1; return () => {}; };
  const webSockets = createWebSocketServer({
    authentication: {
      authenticate: async () => {
        authenticationStarted.resolve();
        return authenticationGate.promise;
      }
    },
    sessions,
    localization: {
      negotiate: () => ({ uiCulture: 'en-US' }),
      run: (_locale, operation) => operation()
    }
  });
  let socket;
  let closed = false;
  try {
    webSockets.attach(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/socket?ApiKey=test-token`);
    socket.on('error', () => {});
    await authenticationStarted.promise;

    await Promise.race([
      webSockets.close(),
      delay(1500).then(() => { throw new Error('WebSocket close did not bound a pending authentication upgrade.'); })
    ]);
    closed = true;
    const openConnections = await new Promise((resolve, reject) => {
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
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('WebSocket upgrade enforces authentication.authorize policy checks', { timeout: 5000 }, async t => {
  const server = createServer();
  const webSockets = createWebSocketServer({
    authentication: {
      authenticate: async () => ({ IsAuthenticated: true, User: { Id: 'u1', Policy: { EnableRemoteAccess: false } } }),
      authorize() { throw Object.assign(new Error('Forbidden'), { status: 403 }); },
    },
    sessions: new FakeSessions(),
    localization: { negotiate: () => ({ uiCulture: 'en-US' }), run: (_locale, operation) => operation() },
  });
  webSockets.attach(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await webSockets.close(); await new Promise(resolve => server.close(resolve)); });
  const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/socket?ApiKey=test-token`);
  const status = await new Promise((resolve, reject) => {
    socket.once('unexpected-response', (_req, res) => resolve(res.statusCode));
    socket.once('open', () => reject(new Error('Unauthorized WebSocket upgrade should not succeed.')));
    socket.once('error', () => {});
  });
  assert.equal(status, 403);
});
