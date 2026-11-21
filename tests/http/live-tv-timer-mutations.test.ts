import { fixtureValue } from '../helpers/required-fixture.ts';

import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { RouteRegistrar } from '../../src/http/route-contracts.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { createTestApplication } from '../helpers/application.ts';
import { registerLiveTvTimerRoutes } from '../../src/http/live-tv-timer-routes.js';
import { AuthenticationService } from '../../src/users/authentication-service.js';

const userId = 'a9500000000000000000000000000001';
const user = (access: boolean, management: boolean, administrator = false) => ({ Id: userId, Policy: { EnableLiveTvAccess: access,
  EnableLiveTvManagement: management, IsAdministrator: administrator, EnableRemoteAccess: true, BlockUnratedItems: [] } });

test('timer mutation route inventory statically binds the public methods, policies and DTO bodies', () => {
  const routes: Array<{ method: string; route: string; options: { policy?: unknown; body?: boolean; bodyParameter?: string } }> = [];
  const register: RouteRegistrar = (method: string, paths: string | readonly string[], _run: unknown,
    options: { policy?: unknown; body?: boolean; bodyParameter?: string } = {}) => {
    for (const route of typeof paths === 'string' ? [paths] : paths) routes.push({ method, route, options });
  };
  type TimerActions = NonNullable<Parameters<typeof registerLiveTvTimerRoutes>[1]['liveTvTimers']>;
  registerLiveTvTimerRoutes(register, { liveTvTimers: testDouble<TimerActions>({}) });
  for (const route of ['/LiveTv/Timers/{timerId}', '/LiveTv/SeriesTimers/{timerId}']) {
    const selected = routes.find(value => value.method === 'DELETE' && value.route === route);
    assert.equal(selected!.options.policy, 'LiveTvManagement'); assert.equal(selected!.options.body, undefined);
  }
  for (const [route, parameter] of [
    ['/LiveTv/Timers', 'timerInfo'], ['/LiveTv/Timers/{timerId}', 'timerInfo'],
    ['/LiveTv/SeriesTimers', 'seriesTimerInfo'], ['/LiveTv/SeriesTimers/{timerId}', 'seriesTimerInfo'],
  ] satisfies [unknown, unknown][]) {
    const selected = routes.find(value => value.method === 'POST' && value.route === route);
    assert.equal(selected!.options.policy, 'LiveTvManagement'); assert.equal(selected!.options.body, true);
    assert.equal(selected!.options.bodyParameter, parameter);
  }
});

async function fixture(t: import('node:test').TestContext) {
  const subjects: Record<string, ReturnType<typeof user>> = { access: user(true, false), management: user(false, true), denied: user(false, false),
    admin: user(false, false, true) };
  const authorization = new AuthenticationService({ store: testDouble<import('../../src/database/query-contracts.js').PostgresStore<import('../../src/users/device-contracts.js').DeviceDatabase>>({}), users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>["users"]>>({}), serverId: 'timer-mutation-http' });
  const calls: Array<{ operation: string; id: unknown }> = [], errors: unknown[] = [];
  let activeRequest: { errors: unknown[] } | undefined, requestIndex = 0;
  const liveTvTimers = {
    cancelTimer: async <Value>(id: Value) => { calls.push({ operation: 'timer', id }); return id !== 'missing' && id !== 'not-a-guid'; },
    cancelSeriesTimer: async <Value>(id: Value) => { calls.push({ operation: 'series', id }); return id !== 'missing'; },
    getTimers: async () => ({ Items: [], TotalRecordCount: 0, StartIndex: 0 }), getTimer: async () => null,
    getSeriesTimers: async () => ({ Items: [], TotalRecordCount: 0, StartIndex: 0 }), getSeriesTimer: async () => null,
    getNewTimerDefaults: async () => ({}),
  };
  const app = await createTestApplication({ liveTvTimers, configuration: { IsStartupWizardCompleted: true },
    onError: error => (activeRequest?.errors ?? errors).push(error),
    authentication: { authorize: authorization.authorize.bind(authorization), authenticate: async request => {
      const role = request.headers['x-fixture-subject'];
      if (role === 'apiKey') return { IsAuthenticated: true, IsApiKey: true, IsAdministrator: true, UserId: '0'.repeat(32) };
      const selected = typeof role === 'string' ? subjects[role] : undefined;
      return { IsAuthenticated: Boolean(selected), IsApiKey: false, IsAdministrator: selected?.Policy.IsAdministrator ?? false,
        UserId: selected?.Id, User: selected };
    } } });
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.beginClose();
    await new Promise<void>((resolve, reject) => {
      app.server.close(error => error ? reject(error) : resolve()); app.server.closeAllConnections();
    });
    await app.drainRequests();
    assert.deepEqual(errors, [], 'Successful requests, background work and close must have no unclassified error.');
  });
  const request = async (route: string, { method = 'DELETE', role = 'management', body, contentType = 'application/json' }: { method?: string; role?: string; body?: string; contentType?: string } = {}) => {
    const initialReceipt = { name: 'live-tv-timer-request', index: ++requestIndex, method, route, status: null as number | null, errors: [] as unknown[] };
    const receipt: typeof initialReceipt & { response?: unknown; failure?: ReturnType<typeof inspect> } = initialReceipt;
    activeRequest = receipt;
    try {
      const response = await fetch(`http://127.0.0.1:${listeningPort(app.server)}${route}`, { method,
        headers: { Accept: 'application/json', 'X-Fixture-Subject': role, ...(body !== undefined && { 'Content-Type': contentType }) },
        ...(body !== undefined && { body }) });
      const text = await response.text();
      receipt.status = response.status;
      receipt.response = { status: response.status, contentType: response.headers.get('content-type'), allow: response.headers.get('allow'), text,
        ...(/json/u.test(response.headers.get('content-type') ?? '') && text && { json: JSON.parse(text) }) };
      await app.drainRequests();
      for (const error of receipt.errors) {
        const publicFailure = response.status >= 400 && response.status < 500
          && (failureProperty(error, 'status') ?? failureProperty(error, 'statusCode')) === response.status
          && ['code', 'errno', 'path', 'syscall', 'cause', 'errors'].every(key => failureProperty(error, key) == null);
        if (!publicFailure) errors.push(error);
      }
      return receipt.response;
    } catch (error) {
      receipt.failure = inspect(error, { depth: null, maxArrayLength: null });
      errors.push(...receipt.errors); throw error;
    } finally {
      activeRequest = undefined;
      t.diagnostic(JSON.stringify({ ...receipt,
        errors: receipt.errors.map(error => ({ status: failureProperty(error, 'status') ?? failureProperty(error, 'statusCode') ?? null,
          raw: inspect(error, { depth: null, maxArrayLength: null }) })) }));
    }
  };
  return { request, calls, errors };
}

test('LiveTvManagement DELETE routes bind string ids and distinguish 400, 404 and 204', async t => {
  const current = await fixture(t);
  assert.equal(((await current.request('/LiveTv/Timers/existing', { role: 'absent' })) as Record<string, unknown>).status, 401);
  assert.equal(((await current.request('/LiveTv/Timers/existing', { role: 'access' })) as Record<string, unknown>).status, 403);
  assert.equal(((await current.request('/LiveTv/Timers/existing', { role: 'denied' })) as Record<string, unknown>).status, 403);
  assert.equal(((await current.request('/LiveTv/Timers/existing')) as Record<string, unknown>).status, 204);
  assert.equal(((await current.request('/LiveTv/SeriesTimers/Series-Route')) as Record<string, unknown>).status, 204);
  assert.equal(((await current.request('/LiveTv/Timers/api-key-route', { role: 'apiKey' })) as Record<string, unknown>).status, 204);
  assert.equal(((await current.request('/LiveTv/SeriesTimers/admin-route', { role: 'admin' })) as Record<string, unknown>).status, 204);
  for (const route of ['/LiveTv/Timers/missing', '/LiveTv/Timers/not-a-guid', '/LiveTv/SeriesTimers/missing']) {
    const missing = await current.request(route);
    assert.equal((missing as Record<string, unknown>).status, 404); assert.equal((missing as Record<string, unknown>).contentType, 'text/plain');
    assert.equal((missing as Record<string, unknown>).text, 'Error processing request.');
  }
  const missingDetail = await current.request('/LiveTv/SeriesTimers/missing', { method: 'GET', role: 'access' });
  assert.equal((missingDetail as Record<string, unknown>).status, 404); assert.equal((missingDetail as Record<string, unknown>).contentType, 'application/json; charset=utf-8');
  assert.equal((fixtureValue(missingDetail, "json") as Record<string, unknown>).title, 'Not Found');
  const whitespace = await current.request('/LiveTv/SeriesTimers/%20');
  assert.equal((whitespace as Record<string, unknown>).status, 400); assert.deepEqual(fixtureValue(whitespace, "json", "errors", "timerId"), ['The timerId field is required.']);
  assert.deepEqual(current.calls, [
    { operation: 'timer', id: 'existing' }, { operation: 'series', id: 'Series-Route' },
    { operation: 'timer', id: 'api-key-route' }, { operation: 'series', id: 'admin-route' },
    { operation: 'timer', id: 'missing' }, { operation: 'timer', id: 'not-a-guid' },
    { operation: 'series', id: 'missing' },
  ]);
});

test('all four timer POST routes authenticate and bind bodies before an operation-specific 409 capability rejection', async t => {
  const current = await fixture(t), routes = ['/LiveTv/Timers', '/LiveTv/Timers/route-only-required',
    '/LiveTv/SeriesTimers', '/LiveTv/SeriesTimers/route-only-required'];
  for (const route of routes) {
    assert.equal(((await current.request(route, { method: 'POST', role: 'access', body: '{}' })) as Record<string, unknown>).status, 403);
    assert.equal(((await current.request(route, { method: 'POST', body: '{}', contentType: 'text/plain' })) as Record<string, unknown>).status, 415);
    const empty = await current.request(route, { method: 'POST', body: '' });
    assert.equal((empty as Record<string, unknown>).status, 400); assert.ok((fixtureValue(empty, "json") as Record<string, unknown>).errors);
    for (const invalidRoot of ['null', '[]', '7', '"scalar"']) {
      const invalid = await current.request(route, { method: 'POST', body: invalidRoot });
      assert.equal((invalid as Record<string, unknown>).status, 400, `${route} must reject root ${invalidRoot}`);
    }
    const rejected = await current.request(route, { method: 'POST', body: '{"Id":"body-target"}' });
    assert.equal((rejected as Record<string, unknown>).status, 409); assert.equal((rejected as Record<string, unknown>).text, 'Error processing request.');
    assert.equal((rejected as Record<string, unknown>).contentType, 'text/plain');
  }
  const required = await current.request('/LiveTv/Timers/%20', { method: 'POST', body: '{"Id":"body-target"}' });
  assert.equal((required as Record<string, unknown>).status, 400); assert.ok(fixtureValue(required, "json", "errors", "timerId"));
  assert.deepEqual(current.calls, [], 'rejected create/update operations cannot enter cancellation persistence');
});

test('timer POST DTO binding rejects malformed public members before the recorder capability boundary', async t => {
  const current = await fixture(t);
  for (const [route, body] of [
    ['/LiveTv/Timers', '{"ChannelId":7}'],
    ['/LiveTv/Timers', '{"StartDate":"not-a-date"}'],
    ['/LiveTv/Timers/target-from-body', '{"KeepUntil":"Forever"}'],
    ['/LiveTv/Timers/target-from-body', '{"ProgramInfo":[]}'],
    ['/LiveTv/Timers/target-from-body', '{"ProgramInfo":{"Id":[]}}'],
    ['/LiveTv/SeriesTimers', '{"RecordAnyTime":"true"}'],
    ['/LiveTv/SeriesTimers', '{"Days":"Monday"}'],
    ['/LiveTv/SeriesTimers/target-from-body', '{"Days":["NotADay"]}'],
    ['/LiveTv/SeriesTimers/target-from-body', '{"ImageTags":{"NotAnImageType":"tag"}}'],
  ] satisfies [unknown, unknown][]) {
    const response = await current.request(route, { method: 'POST', body });
    assert.equal((response as Record<string, unknown>).status, 400, `${route} must reject ${body}`);
    assert.equal((fixtureValue(response, "json") as Record<string, unknown>).status, 400);
  }
  assert.deepEqual(current.errors, [], 'binding failures do not reach the unavailable recorder operation');
});

test('timer POST DTO binding is case insensitive, ignores unknown members and accepts native enum arrays', async t => {
  const current = await fixture(t);
  const timer = await current.request('/LiveTv/Timers', { method: 'POST', body: JSON.stringify({
    channelid: '00000000-0000-0000-0000-000000000000', STARTDATE: '2026-10-23T01:02:03Z',
    keepuntil: 'untildeleted', RunTimeTicks: '42',
    ProgramInfo: { Id: 'ffeeddcc-bbaa-9988-7766-554433221100', Name: 'Episode' },
    UnknownFutureMember: { nested: true },
  }) });
  assert.equal((timer as Record<string, unknown>).status, 409);
  assert.equal((timer as Record<string, unknown>).contentType, 'text/plain'); assert.equal((timer as Record<string, unknown>).text, 'Error processing request.');

  const series = await current.request('/LiveTv/SeriesTimers', { method: 'POST', body: JSON.stringify({
    DAYS: ['monday', 6], recordanytime: true, ImageTags: { primary: 'tag' }, UnknownFutureMember: 7,
  }) });
  assert.equal((series as Record<string, unknown>).status, 409);
  assert.equal((series as Record<string, unknown>).contentType, 'text/plain'); assert.equal((series as Record<string, unknown>).text, 'Error processing request.');
});
