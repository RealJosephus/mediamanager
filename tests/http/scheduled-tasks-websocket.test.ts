import { fixtureField, fixtureValue } from '../helpers/required-fixture.ts';


import { testDouble } from '../helpers/test-double.ts';
import type { LosslessJsonValue } from '../../src/core/json.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { createWebSocketServer } from '../../src/http/websocket.js';
import type { SessionService } from '../../src/sessions/service.js';
import type { SessionController, SessionEvents } from '../../src/sessions/session-contracts.js';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';

type SessionAuth = Parameters<SessionService['logActivity']>[0];

class FakeSessions extends EventEmitter<SessionEvents> {
  #sequence = 0;
  #sessions = new Map<string, { auth: SessionAuth; controllers: SessionController[] }>();

  async logActivity(auth: SessionAuth) {
    const Id = `scheduled-task-ws-${++this.#sequence}`;
    this.#sessions.set(Id, { auth, controllers: [] });
    return testDouble<Awaited<ReturnType<SessionService['logActivity']>>>({ Id });
  }

  attachController(sessionId: string, controller: SessionController) {
    const session = this.#sessions.get(sessionId);
    assert.ok(session, 'The fixture logs in before attaching its WebSocket.');
    session.controllers.push(controller);
    return async () => {};
  }

  async getSessions() { return []; }

  async sendMessageToAdminSessions(type: string, data: unknown) {
    const messageId = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    await Promise.all([...this.#sessions.values()]
      .filter(session => fixtureField(session.auth, 'IsAdministrator'))
      .flatMap(session => session.controllers.map(controller => controller.sendMessage(type, messageId, data))));
  }
}

class FakeTasks extends EventEmitter {
  values: Array<{ CurrentProgressPercentage?: number ; Name?: string; Id?: string; State?: string; IsHidden?: boolean; LastExecutionResult?: { Status: string; }; }> = [];
  listGate: PromiseWithResolvers<void> | null = null;
  async list() {
    await this.listGate?.promise;
    return this.values.map(value => structuredClone(value));
  }
}

function inbox(socket: WebSocket) {
  const messages: LosslessJsonValue[] = [];
  const waiters: Array<{
    matches: (message: LosslessJsonValue) => boolean;
    resolve: (value: LosslessJsonValue) => void;
    timeout?: ReturnType<typeof setTimeout>;
  }> = [];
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
    next(matches: (message: LosslessJsonValue) => boolean, timeoutMs = 1000) {
      const existing = messages.find(matches);
      if (existing) return Promise.resolve(existing);
      return new Promise<LosslessJsonValue>((resolve, reject) => {
        const initialWaiter = { matches, resolve };
        const waiter: typeof initialWaiter & { timeout?: ReturnType<typeof setTimeout> } = initialWaiter;
        waiter.timeout = setTimeout(() => {
          waiters.splice((waiters as readonly unknown[]).indexOf(waiter), 1);
          reject(new Error('Missing expected scheduled task WebSocket message.'));
        }, timeoutMs);
        waiters.push(waiter);
      });
    }
  };
}

async function connect(origin: string, token: string) {
  const socket = new WebSocket(origin.replace('http', 'ws') + `/socket?ApiKey=${token}`);
  const received = inbox(socket);
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  await received.next((message) => (message as Record<string, unknown>).MessageType === 'ForceKeepAlive');
  return { socket, received };
}

function count(client: Awaited<ReturnType<typeof connect>>, type: string) {
  return client.received.messages.filter((message) => (message as Record<string, unknown>).MessageType === type).length;
}

test('scheduled task subscriptions force lifecycle snapshots, throttle progress and notify only admins of task results', async () => {
  const server = createServer();
  const sessions = new FakeSessions();
  const tasks = new FakeTasks();
  const refreshes = Object.assign(new EventEmitter(), { snapshot: () => new Map<string, number>() });
  const errors = [];
  let now = 10_000;
  let refreshGate: PromiseWithResolvers<readonly never[]> | undefined;
  const library = {
    getCollectionFolders() { return refreshGate?.promise ?? Promise.resolve([]); }
  };
  const localization = {
    negotiate: (request: { headers: { "accept-language": string } }) => ({ uiCulture: request.headers['accept-language'] ?? 'en-US' }),
    run: <Result>(_locale: unknown, operation: () => Result) => operation()
  };
  const webSockets = createWebSocketServer(testDouble<NonNullable<Parameters<typeof createWebSocketServer>[0]>>({
    authentication: {
      authenticate: async request => ({
        IsAuthenticated: true,
        IsAdministrator: new URL(request.url!, 'http://localhost').searchParams.get('ApiKey') === 'admin'
      })
    },
    sessions,
    tasks: testDouble<NonNullable<NonNullable<Parameters<typeof createWebSocketServer>[0]>["tasks"]>>(tasks),
    refreshes,
    library,
    localization: testDouble<import('../../src/core/i18n.js').Localization>(localization),
    clock: () => now,
    onError: error => errors.push(error)
  }));
  const clients = [];
  let closed = false;
  let listGate: null | PromiseWithResolvers<void> | undefined;
  try {
    webSockets.attach(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${listeningPort(server)}`;
    const admin = await connect(origin, 'admin'); clients.push(admin);
    const reader = await connect(origin, 'reader'); clients.push(reader);
    const subscribe = (client: typeof admin) => client.socket.send(stringifyNativeJson({
      MessageType: 'ScheduledTasksInfoStart', Data: ' 0 , +1000 '
    })!);
    subscribe(admin);
    subscribe(reader);
    reader.socket.send(stringifyNativeJson({ MessageType: 'SessionsStart', Data: ' 0 , +1000 ' })!);
    reader.socket.send(stringifyNativeJson({ MessageType: 'SessionsStop' })!);
    await delay(20);
    assert.equal(count(admin, 'ScheduledTasksInfo'), 0, 'subscription alone does not poll or send immediately');

    tasks.values = [
      { Name: 'Zulu', Id: 'z', State: 'Running', IsHidden: false },
      { Name: 'Hidden', Id: 'h', State: 'Idle', IsHidden: true },
      { Name: 'Alpha', Id: 'a', State: 'Idle', IsHidden: false }
    ];
    tasks.emit('started', { Task: tasks.values[0] });
    const adminStarted = await admin.received.next((message) => (message as Record<string, unknown>).MessageType === 'ScheduledTasksInfo');
    assert.deepEqual((fixtureValue(adminStarted, "Data") as Array<Record<string, unknown>>).map((task) => task.Name), ['Alpha', 'Zulu']);
    assert.match((fixtureValue(adminStarted, "MessageId") as string), /^[0-9a-f]{32}$/u);

    tasks.values[0].CurrentProgressPercentage = 10;
    now += 100;
    tasks.emit('progress', { Task: tasks.values[0], Progress: 10 });
    await delay(20);
    assert.equal(count(admin, 'ScheduledTasksInfo'), 1, 'progress before the requested interval is suppressed');

    now += 900;
    tasks.emit('progress', { Task: tasks.values[0], Progress: 20 });
    await admin.received.next((message) => (message! as Record<string, unknown>).MessageType === 'ScheduledTasksInfo'
      && (fixtureValue(message!, "Data") as Array<Record<string, unknown>>).some((task) => task.CurrentProgressPercentage === 10));
    assert.equal(count(admin, 'ScheduledTasksInfo'), 2);
    assert.equal(count(reader, 'ScheduledTasksInfo'), 0);

    reader.socket.send(stringifyNativeJson({ MessageType: 'SessionsStart', Data: ' 0 , +1000 ' })!);
    reader.socket.send(stringifyNativeJson({ MessageType: 'ScheduledTasksInfoStop' })!);
    await delay(20);
    sessions.emit('SessionStarted', testDouble<SessionEvents['SessionStarted'][0]>({}));
    await reader.received.next((message) => (message as Record<string, unknown>).MessageType === 'Sessions');
    tasks.values[0] = { Name: 'Zulu', Id: 'z', State: 'Idle', IsHidden: false,
      LastExecutionResult: { Status: 'Completed' } };
    const result = {
      StartTimeUtc: '2026-10-04T00:00:00Z', EndTimeUtc: '2026-10-04T00:00:01Z', Status: 'Completed',
      Name: 'Zulu', Key: 'RefreshLibrary', Id: 'z'
    };
    listGate = Promise.withResolvers<void>();
    tasks.listGate = listGate;
    tasks.emit('completed', { Task: tasks.values[0], Result: result });
    const ended = await admin.received.next((message) => (message as Record<string, unknown>).MessageType === 'ScheduledTaskEnded', 200);
    listGate.resolve();
    tasks.listGate = null;
    await admin.received.next((message) => (message! as Record<string, unknown>).MessageType === 'ScheduledTasksInfo'
      && (fixtureValue(message!, "Data") as Array<Record<string, unknown>>).some((task) => (task as { LastExecutionResult: { Status: unknown } }).LastExecutionResult?.Status === 'Completed'));
    assert.deepEqual(ended, {
      MessageType: 'ScheduledTaskEnded', MessageId: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', Data: result
    });
    await delay(20);
    assert.equal(count(reader, 'ScheduledTasksInfo'), 0, 'ordinary authenticated sessions cannot subscribe to task information');
    assert.equal(count(reader, 'ScheduledTaskEnded'), 0, 'ordinary authenticated sessions do not receive task results');

    listGate = Promise.withResolvers<void>();
    tasks.listGate = listGate;
    tasks.emit('started', { Task: tasks.values[0] });
    refreshGate = Promise.withResolvers();
    refreshes.emit('RefreshStarted', { Item: { Id: '1', IsFolder: true, IsTopParent: true } });
    await delay(0);
    const shutdownResult = { ...result, EndTimeUtc: '2026-10-04T00:00:02Z' };
    tasks.emit('completed', { Task: tasks.values[0], Result: shutdownResult });
    const closing = webSockets.close();
    const drained = await admin.received.next((message) => (message as Record<string, unknown>).MessageType === 'ScheduledTaskEnded'
      && (fixtureValue(message, "Data") as Record<string, unknown>).EndTimeUtc === shutdownResult.EndTimeUtc);
    await Promise.race([
      closing,
      delay(1500).then(() => { throw new Error('WebSocket close did not bound a stalled task-info drain.'); })
    ]);
    closed = true;
    assert.deepEqual((drained as Record<string, unknown>).Data, shutdownResult, 'close drains notifications accepted before listener detachment');
    listGate.resolve();
    tasks.listGate = null;
    refreshGate.resolve([]);
    assert.equal(tasks.listenerCount('started'), 0);
    assert.equal(tasks.listenerCount('progress'), 0);
    assert.equal(tasks.listenerCount('completed'), 0);
  } finally {
    listGate?.resolve();
    refreshGate?.resolve([]);
    for (const { socket } of clients) if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
    if (!closed) await webSockets.close();
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
