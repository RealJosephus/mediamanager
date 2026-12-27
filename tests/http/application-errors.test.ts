import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Duplex } from 'node:stream';
import type { Socket } from 'node:net';
import { setImmediate as turn } from 'node:timers/promises';
import { createApplication } from '../../src/http/application.js';
import { BinaryResult } from '../../src/http/binary-result.js';
import { createTestApplication } from '../helpers/application.ts';

const payload = Buffer.from('Recovered response bytes.\n');
const route = '/Items/f9b10000000000000000000000000001/File';
function failurePayload(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(failurePayload);
  const keys = value instanceof Error ? Object.getOwnPropertyNames(value).filter(key => !['name', 'stack'].includes(key)) : Object.keys(value);
  return Object.fromEntries(keys.map(key => [key, failurePayload((value as Record<string, unknown>)[key])] as const));
}

async function fixture(t: import('node:test').TestContext) {
  let selected: undefined | { phase: string; reason: unknown; };
  const diagnostics: Array<{ url: unknown; phase: unknown; error: unknown }> = [], authentication = {
    read: () => ({ Client: 'Jellyfin' }),
    async authenticate() {
      if (selected?.phase === 'authentication') throw selected.reason;
      return { IsAuthenticated: true, IsApiKey: true, IsAdministrator: true };
    },
    authorize() { if (selected?.phase === 'authorization') throw selected.reason; },
  };
  const application = await createTestApplication({
    configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true }, authentication,
    playback: { async file() {
      if (selected?.phase === 'action') throw selected.reason;
      if (selected?.phase === 'response-stream') return new BinaryResult(async (_request, response) => {
        response.setHeader('Content-Type', 'application/octet-stream');
        response.end(payload);
        throw selected!.reason;
      });
      return BinaryResult.bytes(payload, 'application/octet-stream');
    } },
    runWithContext: (operation: () => unknown) => {
      if (selected?.phase === 'context') return Promise.reject(selected.reason);
      return operation();
    },
    onError: (error, context) => diagnostics.push({ url: context?.request.url, phase: context?.phase ?? 'background', error: failurePayload(error) }),
  });
  t.after(async () => {
    application.beginClose();
    application.server.closeAllConnections();
    await application.drainRequests();
    if (application.server.listening) await new Promise<void>((resolve, reject) => application.server.close(error => error ? reject(error) : resolve()));
  });
  application.server.listen(0, '127.0.0.1');
  await once(application.server, 'listening', { signal: t.signal });
  const origin = `http://127.0.0.1:${listeningPort(application.server)}`;
  let ordinal = 0;
  return { diagnostics, async request(fault?: { phase: string; reason: unknown }) {
    selected = fault;
    const url = route + '?case=' + ordinal++;
    const response = await fetch(origin + url, { signal: AbortSignal.any([t.signal, AbortSignal.timeout(10000)]) });
    const bytes = Buffer.from(await response.arrayBuffer());
    await application.drainRequests();
    return { url, status: response.status, headers: Object.fromEntries(response.headers), bytes };
  } };
}

test('HTTP failures preserve primitive and structured reasons through authentication, authorization and actions', { timeout: 30000 }, async t => {
  const owned = await fixture(t);
  const reasons = [false, 0, '', null, undefined,
    Object.assign(new Error('The actual dependency rejected the request.', { cause: null }), { code: 'dependency-failed', status: 503 }),
    { message: 'The plugin refused the request.', name: 'Business value', stack: 'Business value', statusCode: 409, errors: [false, null] } as { message: string; name: string; stack: string; statusCode: number; errors: Array<null | boolean> } & { status?: never }];
  for (const phase of ['authentication', 'authorization', 'action', 'context']) {
    for (const reason of reasons) {
      const result = await owned.request({ phase, reason });
      assert.equal(result.status, phase === 'context' ? 500 : failureProperty(reason, 'status') ?? failureProperty(reason, 'statusCode') ?? 500);
      assert.equal(result.bytes.toString(), 'Error processing request.');
      if (phase !== 'context') {
        assert.match(result.headers['content-type'], /^text\/plain(?:;|$)/u);
        assert.equal(result.headers['content-language'], 'en-US');
      }
      const observed = owned.diagnostics.find(value => value.url === result.url && value.phase === (phase === 'context' ? 'admission' : phase));
      assert.ok(observed, 'The original request failure must remain observable.');
      assert.deepEqual(observed.error, failurePayload(reason));
      const recovered = await owned.request();
      assert.equal(recovered.status, 200);
      assert.deepEqual(recovered.bytes, payload);
    }
  }
  t.diagnostic(JSON.stringify({ failures: owned.diagnostics }));
});

test('a rejected response cleanup preserves completed bytes and its actual failure reason', { timeout: 30000 }, async t => {
  const owned = await fixture(t);
  for (const reason of [false, 0, '', null, undefined]) {
    const result = await owned.request({ phase: 'response-stream', reason });
    assert.equal(result.status, 200);
    assert.deepEqual(result.bytes, payload);
    const observed = owned.diagnostics.find(value => value.url === result.url && value.phase === 'response-stream');
    assert.ok(observed, 'The completed response cleanup failure must remain observable.');
    assert.deepEqual(observed.error, reason);
    const recovered = await owned.request();
    assert.equal(recovered.status, 200);
    assert.deepEqual(recovered.bytes, payload);
  }
  t.diagnostic(JSON.stringify({ failures: owned.diagnostics }));
});

test('a disconnect during route resolution drains the request without acquiring a stream', { timeout: 10000 }, async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const diagnostics: unknown[] = [];
  let opened = 0;
  const application = await createTestApplication({
    configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true },
    authentication: { read: () => ({ Client: 'Jellyfin' }), authorize() {},
      authenticate: async () => ({ IsAuthenticated: true, IsApiKey: true, IsAdministrator: true }) },
    playback: { async file() {
      entered.resolve();
      await release.promise;
      return BinaryResult.stream(async (_request, response) => {
        opened++;
        response.end(payload);
      });
    } },
    onError: error => diagnostics.push(error),
  });
  const socket = testDouble<Socket>(new Duplex({ read() {}, write(_bytes, _encoding, done) { done(); } }));
  const request = new IncomingMessage(socket);
  request.method = 'GET'; request.url = route;
  request.httpVersionMajor = 1; request.httpVersionMinor = 1;
  request.headers.host = '127.0.0.1';
  const response = new ServerResponse(request);
  response.assignSocket(socket);
  const handling = application.handler(request, response);
  try {
    await entered.promise;
    const closed = once(response, 'close', { signal: t.signal });
    socket.destroy();
    await closed;
    assert.equal(request.aborted, false);
    release.resolve();
    await handling;
    application.beginClose();
    await application.drainRequests();
    assert.equal(opened, 0);
    assert.deepEqual(diagnostics, []);
  } finally { release.resolve(); socket.destroy(); await handling; }
});

for (const stage of ['authentication', 'user', 'similar', 'detail', 'provider failure']) {
  test(`item navigation disconnect during ${stage} preserves cancellation ownership`, { timeout: 15000 }, async t => {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<IncomingMessage>();
    const id = 'f9b10000000000000000000000000001';
    const errors: unknown[] = [], calls: string[] = [];
    const providerFailure = new DOMException('The provider aborted its own operation.', 'AbortError');
    let sourceSignal: AbortSignal | undefined;
    async function pause(name: string) {
      calls.push(name);
      if (stage === name) { entered.resolve(); await release.promise; }
    }
    const application = await createTestApplication({
      configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true },
      authentication: { authorize() {}, async authenticate() {
        await pause('authentication');
        return { IsAuthenticated: true, IsAdministrator: true, UserId: id };
      } },
      users: { async getUser() { await pause('user'); return { Id: id }; } },
      library: {
        async querySimilarItems(_input: unknown, { signal }: { signal: AbortSignal }) {
          sourceSignal = signal;
          await pause(stage === 'provider failure' ? stage : 'similar');
          if (stage === 'provider failure') throw providerFailure;
          signal.throwIfAborted();
          return { Items: [], TotalRecordCount: 0 };
        },
        async getItemRecord() {
          await pause('detail');
          return { Id: id, Type: 'Movie' };
        },
        async getItem() { calls.push('projection'); return { Id: id }; },
      },
      onError: error => errors.push(error),
    });
    t.after(async () => {
      release.resolve();
      application.beginClose();
      application.server.closeAllConnections();
      await application.drainRequests();
      if (application.server.listening) await new Promise<void>(resolve => application.server.close(() => resolve()));
    });
    application.server.once('request', (request, response) => response.once('close', () => closed.resolve(request)));
    application.server.listen(0, '127.0.0.1');
    await once(application.server, 'listening', { signal: t.signal });
    const navigation = new AbortController();
    const path = `/Items/${id}${stage === 'detail' ? '' : '/Similar'}`;
    const pending = assert.rejects(fetch(`http://127.0.0.1:${listeningPort(application.server)}${path}`, {
      signal: AbortSignal.any([navigation.signal, t.signal]),
    }), { name: 'AbortError' });
    await entered.promise;
    navigation.abort();
    await pending;
    const request = await closed.promise;
    release.resolve();
    await application.drainRequests();
    assert.equal(request.listenerCount('aborted'), 0);
    if (stage === 'authentication') assert.deepEqual(calls, ['authentication']);
    else if (stage === 'user') assert.deepEqual(calls, ['authentication', 'user']);
    else {
      assert.deepEqual(calls, ['authentication', 'user', stage]);
      if (stage !== 'detail') assert.equal(sourceSignal?.aborted, true);
    }
    assert.equal(errors.length, stage === 'provider failure' ? 1 : 0);
    if (stage === 'provider failure') assert.equal(errors[0], providerFailure);
  });
}

for (const outcome of ['finish', 'disconnect', 'shutdown timeout']) test(`request drain honours ${outcome} under backpressure`, {
  timeout: 10000,
}, async t => {
  const application = await createApplication(testDouble<NonNullable<import('../../src/http/application.js').ApplicationServices>>({ configuration: { IsStartupWizardCompleted: true },
    authentication: testDouble<NonNullable<NonNullable<Parameters<typeof createApplication>[0]>['authentication']>>({ authenticate: async () => ({}) }) }));
  const writing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), bytes: Uint8Array<ArrayBufferLike>[] = [];
  const socket = testDouble<Socket>(new Duplex({ read() {}, write(chunk, _encoding, callback) {
    writing.resolve();
    void release.promise.then(() => { bytes.push(Buffer.from(chunk)); callback(); });
  } }));
  const request = new IncomingMessage(socket);
  request.httpVersionMajor = 1; request.httpVersionMinor = 0;
  request.method = 'GET'; request.url = '/System/Ping';
  const response = new ServerResponse(request);
  response.assignSocket(socket);
  const handling = application.handler(request, response);
  const finished = once(response, outcome === 'finish' ? 'finish' : 'close');
  try {
    await writing.promise;
    if (outcome === 'shutdown timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    application.beginClose();
    let drained = false;
    const drain = application.drainRequests().then(() => { drained = true; });
    await turn();
    assert.equal(response.statusCode, 200);
    assert.equal(response.writableEnded, true);
    assert.equal(response.writableFinished, false);
    assert.equal(drained, false);

    if (outcome === 'shutdown timeout') t.mock.timers.tick(5000);
    else if (outcome === 'disconnect') socket.destroy();
    else release.resolve();
    await finished;
    await drain;
    if (outcome === 'finish') assert.match(Buffer.concat(bytes).toString(), /\r\n\r\n"MediaManager"$/u);
    else assert.equal(socket.destroyed, true);
  } finally {
    release.resolve(); socket.destroy();
    await handling;
  }
});
