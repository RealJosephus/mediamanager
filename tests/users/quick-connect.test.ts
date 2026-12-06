import test from 'node:test';
import assert from 'node:assert/strict';
import { QuickConnectService } from '../../src/users/quick-connect-service.js';

const authorization = { Client: 'TV', Device: 'Living room', DeviceId: 'tv', Version: '1.0' };
const userId = 'ce100000000000000000000000000001';

test('Quick Connect preserves separate inclusive expiry, repeated retrieval and failed authorization prefix', async t => {
  let time = Date.parse('2026-10-14T01:00:00Z'), fail = true, calls = 0;
  const result = { AccessToken: 'token', User: { Id: userId } }, configuration: { QuickConnectAvailable?: boolean } = {};
  const service = new QuickConnectService({ configuration, now: () => new Date(time), authentication: {
    async authenticateDirect(id, auth) { calls++; assert.equal(id, userId); assert.deepEqual(auth, authorization); if (fail) throw new Error('Failed'); return result; }
  } });
  t.after(() => service.close());
  const expired = service.initiate(authorization), first = service.initiate(authorization);
  time += 600_000;
  assert.equal(service.connect(first.Secret).Authenticated, false, 'ten minutes is still valid');
  await assert.rejects(service.authorize(userId, first.Code), /Failed/u);
  const date = service.connect(first.Secret).DateAdded;
  assert.ok(typeof date === 'string');
  assert.equal(Date.parse(date), time + 60_000);
  time++;
  assert.throws(() => service.connect(expired.Secret), { status: 404 });
  fail = false; await service.authorize(userId, first.Code);
  const authorizedAt = time;
  assert.deepEqual(service.authenticate(first.Secret), result);
  assert.deepEqual(service.authenticate(first.Secret), result);
  await assert.rejects(service.authorize(userId, first.Code), { status: 500 });
  assert.equal(calls, 2);
  configuration.QuickConnectAvailable = false;
  assert.throws(() => service.authenticate(first.Secret), { status: 401 });
  configuration.QuickConnectAvailable = true;
  time = authorizedAt + 600_000; assert.deepEqual(service.authenticate(first.Secret), result);
  time++; assert.throws(() => service.authenticate(first.Secret), { status: 404 });
  assert.equal(service.connect(first.Secret).Authenticated, true, 'pending request retains the authorization extension');
  time = authorizedAt + 660_001; assert.throws(() => service.connect(first.Secret), { status: 404 });
});

test('Quick Connect closes admission synchronously and drains admitted direct authentication', async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const service = new QuickConnectService({ configuration: {}, authentication: { async authenticateDirect() { started.resolve(); await release.promise; return { AccessToken: 'token' }; } } });
  const first = service.initiate(authorization), operation = service.authorize(userId, first.Code);
  await started.promise;
  let closed = false; const closing = service.close().then(() => { closed = true; });
  assert.throws(() => service.initiate(authorization), { status: 503 });
  assert.throws(() => service.connect(first.Secret), { status: 503 });
  await assert.rejects(service.authorize(userId, first.Code), { status: 503 });
  assert.equal(closed, false); release.resolve(); assert.equal(await operation, true); await closing;
  assert.equal(closed, true); assert.throws(() => service.authenticate(first.Secret), { status: 503 });
});

test('Quick Connect rejects concurrent authorize races and enforces active request capacity', async t => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let authCalls = 0;
  const service = new QuickConnectService({
    configuration: {},
    maxRequests: 2,
    authentication: {
      async authenticateDirect() {
        authCalls++;
        started.resolve();
        await release.promise;
        return { AccessToken: 'token-' + authCalls };
      },
    },
  });
  t.after(() => service.close());
  const first = service.initiate(authorization);
  const second = service.initiate(authorization);
  assert.notEqual(first.Code, second.Code);
  assert.throws(() => service.initiate(authorization), { status: 503 });
  const pending = service.authorize(userId, first.Code);
  await started.promise;
  await assert.rejects(service.authorize(userId, first.Code), { status: 500 });
  release.resolve();
  assert.equal(await pending, true);
  assert.equal(authCalls, 1);
  assert.deepEqual(service.authenticate(first.Secret), { AccessToken: 'token-1' });
});

test('Quick Connect retains capacity through in-flight authorization and the separate result expiry', async t => {
  let time = Date.parse('2026-10-14T01:00:00Z');
  const release = Promise.withResolvers<void>();
  const result = { AccessToken: 'completed-authorization' };
  const service = new QuickConnectService({ configuration: {}, maxRequests: 1, now: () => new Date(time),
    authentication: { async authenticateDirect() { await release.promise; return result; } } });
  t.after(() => { release.resolve(); return service.close(); });

  const first = service.initiate(authorization);
  const pending = service.authorize(userId, first.Code);
  time += 660_001;
  assert.throws(() => service.connect(first.Secret), { status: 404 });
  assert.throws(() => service.initiate(authorization), { status: 503 });

  release.resolve();
  assert.equal(await pending, true);
  assert.deepEqual(service.authenticate(first.Secret), result);
  time += 600_000;
  assert.throws(() => service.initiate(authorization), { status: 503 });
  assert.deepEqual(service.authenticate(first.Secret), result);
  time++;
  assert.notEqual(service.initiate(authorization).Secret, first.Secret);
  assert.throws(() => service.authenticate(first.Secret), { status: 404 });
});
