import { requireFixture, fixtureValue } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestRuntime } from '../helpers/runtime.ts';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { nativeGuid, permissionNames } from '../../src/users/native.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';
import { currentQuickConnect, directAuthenticationObservation, quickConnectInput } from './quick-connect-current.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];
const enabled = { skip: !postgresTestConnectionString };
const device = { Client: 'Target TV', Device: 'Living room', DeviceId: 'quick-tv', Version: '2.0' };
const clientHeader = (token: unknown, info = device) => ({ Authorization: 'MediaBrowser ' + Object.entries({ ...info, ...((token && { Token: token }) as object) }).map(([key, value]) => `${key}="${encodeURIComponent((value as string | number | boolean))}"`).join(', ') });
const password = 'Isolated Quick Connect password';

async function setup(t: import('node:test').TestContext) {
  let database = await createPostgresTestDatabase(null, 'quick_connect'), runtime: Awaited<ReturnType<typeof createTestRuntime>>;
  const configuration = { IsStartupWizardCompleted: true, QuickConnectAvailable: true };
  const errors: unknown[] = [], authenticated: unknown[] = [], cleanup: Array<(() => void)> = [];
  const create = async () => {
    runtime = await createTestRuntime({ database, configuration, networkConfiguration: { BaseUrl: '/media' }, serverId: 'quick-connect-runtime', onError: error => errors.push(error) });
    runtime.authentication.on('AuthenticationResult', result => authenticated.push(result));
  };
  t.after(async () => {
    const failures = [];
    for (const release of [...cleanup.reverse(), () => runtime?.close(), () => dropPostgresTestDatabase(database)]) {
      try { await release(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Quick Connect runtime cleanup failed.');
  });
  await create();
  async function request(url: string, { token, method = 'GET', body, headers, ...rest }: { method?: string; body?: { Secret: unknown }; token?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}) {
    const response = await fetch(`http://127.0.0.1:${runtime.networkHost.listeners.find((listener) => listener.scheme === 'http')!.port}/media${url}`, { method,
      headers: { Accept: 'application/json', ...clientHeader(token), ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }), ...rest });
    const text = await response.text(); let result; try { result = JSON.parse(text); } catch { }
    return { status: response.status, body: result, text, language: response.headers.get('content-language'), tag: response.headers.get('etag') };
  }
  async function user(name: string, policy = {}) {
    const created = await runtime.users.createUser({ Name: name, Password: password });
    const current = requireFixture(await runtime.users.getUser(created.Id), 'persisted test user');
    await runtime.users.updatePolicy(created.Id, { ...current.Policy, ...policy });
    return created.Id;
  }
  async function login(name: string, info = device) {
    return runtime.authentication.login({ Username: name, Pw: password }, info, { remoteEndPoint: '127.0.0.1' });
  }
  return { request, user, login, configuration, errors, authenticated, cleanup,
    get runtime() { return runtime; }, get database() { return database; },
    async reopen() { const schema = database.schemaName; await runtime.close(); database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema }); await create(); }
  };
}

test('postgres: Quick Connect authorizes the initiating device, rotates its token and preserves real sessions across restart', enabled, async t => {
  const state = await setup(t);
  const id = await state.user('Owner');
  const first = await state.login('Owner');
  const approving = await state.login('Owner', { ...device, DeviceId: 'approving-phone', Device: 'Phone' });
  const prior = requireFixture(await state.runtime.users.getUser(id), 'persisted test user');
  const before = state.authenticated.length;
  const initiated = await state.request('/QuickConnect/Initiate', { method: 'POST' });
  assert.equal(initiated.status, 200); assert.equal(initiated.body.Authenticated, false);
  assert.equal((await state.database.rows('Devices')).length, 2);
  assert.equal((await state.request('/Users/AuthenticateWithQuickConnect', { method: 'POST', body: { Secret: initiated.body.Secret } })).status, 404);
  const approved = await state.request('/QuickConnect/Authorize?code=' + initiated.body.Code, { method: 'POST', token: approving.AccessToken });
  assert.equal(approved.status, 200); assert.equal(approved.body, true); assert.equal(approved.language, 'en-US');
  assert.equal(state.authenticated.length, before + 1, 'authentication and persistence happen during approval');
  const status = await state.request('/QuickConnect/Connect?secret=' + initiated.body.Secret);
  assert.equal(status.body.Authenticated, true); assert.ok(Date.parse(status.body.DateAdded) > Date.now() + 50_000);
  const redeemed = await state.request('/Users/AuthenticateWithQuickConnect', { method: 'POST', body: { Secret: initiated.body.Secret } });
  assert.equal(redeemed.status, 200); assert.equal(redeemed.body.User.Id, id);
  assert.notEqual(redeemed.body.AccessToken, first.AccessToken);
  assert.equal(redeemed.body.SessionInfo.DeviceId, device.DeviceId); assert.equal(redeemed.body.SessionInfo.DeviceName, device.Device);
  assert.equal(redeemed.body.SessionInfo.Client, device.Client); assert.equal(redeemed.body.SessionInfo.ApplicationVersion, device.Version);
  assert.equal(redeemed.body.SessionInfo.RemoteEndPoint, undefined, 'approval does not substitute the phone remote address');
  assert.equal(requireFixture(await state.runtime.users.getUser(id), 'persisted test user').LastLoginDate, prior.LastLoginDate, 'direct authentication does not invoke password authentication');
  assert.equal((await state.request('/Users/Me', { token: first.AccessToken })).status, 401);
  assert.equal((await state.request('/Users/Me', { token: redeemed.body.AccessToken })).status, 200);
  const repeated = await state.request('/Users/AuthenticateWithQuickConnect', { method: 'POST', body: { Secret: initiated.body.Secret } });
  assert.deepEqual(repeated.body, redeemed.body); assert.equal(state.authenticated.length, before + 1);
  assert.equal((await state.database.rows('Devices')).length, 2);
  await state.reopen();
  assert.equal((await state.request('/QuickConnect/Connect?secret=' + initiated.body.Secret)).status, 404);
  assert.equal((await state.request('/Users/AuthenticateWithQuickConnect', { method: 'POST', body: { Secret: initiated.body.Secret } })).status, 404);
  assert.equal((await state.request('/Users/Me', { token: redeemed.body.AccessToken })).status, 200);
});

test('postgres: Quick Connect checks caller access and target device limits before token mutation', enabled, async t => {
  const state = await setup(t);
  const first = await state.user('First'), second = await state.user('Second');
  await state.user('Admin', { IsAdministrator: true });
  const normal = await state.login('First', { ...device, DeviceId: 'first-phone' });
  const elevated = await state.login('Admin', { ...device, DeviceId: 'admin-phone' });
  const initiated = (await state.request('/QuickConnect/Initiate', { method: 'POST' })).body;
  const approve = (token: string) => state.request(`/QuickConnect/Authorize?code=${initiated.Code}&userId=${second}`, { method: 'POST', token });
  assert.equal((await approve(normal.AccessToken)).status, 403);
  assert.equal((await state.request('/QuickConnect/Authorize?userId=bad', { method: 'POST' })).status, 401);
  const current = requireFixture(await state.runtime.users.getUser(second), 'persisted test user');
  await state.runtime.users.updatePolicy(second, { ...current.Policy, IsDisabled: true });
  const beforeDisabledApproval = await state.database.rows('Devices');
  assert.equal((await approve(elevated.AccessToken)).status, 401);
  assert.deepEqual(await state.database.rows('Devices'), beforeDisabledApproval);
  assert.equal((await state.request('/QuickConnect/Connect?secret=' + initiated.Secret)).body.Authenticated, false);
  await state.runtime.users.updatePolicy(second, { ...current.Policy, EnableAllDevices: false, EnabledDevices: ['different-device'] });
  const before = await state.database.rows('Devices');
  assert.equal((await approve(elevated.AccessToken)).status, 403);
  assert.deepEqual(await state.database.rows('Devices'), before);
  await state.runtime.users.updatePolicy(second, { ...requireFixture(await state.runtime.users.getUser(second), 'persisted test user').Policy, EnableAllDevices: true, MaxActiveSessions: 1 });
  await state.login('Second', { ...device, DeviceId: 'second-phone' });
  assert.equal((await approve(elevated.AccessToken)).status, 403);
  assert.equal((await state.request('/QuickConnect/Connect?secret=' + initiated.Secret)).body.Authenticated, false);
  const key = await state.runtime.apiKeys.create('Quick Connect fixture');
  const noUser = await state.request('/QuickConnect/Authorize?code=' + initiated.Code, { method: 'POST', token: key.AccessToken });
  assert.equal(noUser.status, 400); assert.equal(noUser.text, 'Error processing request.');
  assert.equal((await state.request(`/QuickConnect/Authorize?code=${initiated.Code}&userId=${first}`, { method: 'POST', token: key.AccessToken })).status, 200);
});

test('postgres: a reviewed Quick Connect approval checks the chosen account before rotating its existing session', enabled, async t => {
  const state = await setup(t);
  const id = await state.user('Viewer');
  const other = await state.user('Another');
  const previous = await state.login('Viewer');
  const operator = await state.runtime.apiKeys.create('Pairing operator');
  const token = operator.AccessToken;
  const issue = await state.request('/QuickConnect/Initiate', { method: 'POST' });
  assert.equal(issue.status, 200);
  const { Code, Secret } = issue.body;
  const read = async (target: string) => {
    const result = await state.request('/Users/' + target, { token });
    assert.equal(result.status, 200);
    assert.ok(result.tag);
    return result.tag;
  };
  const approve = (tag: string, extended = false) => state.request('/QuickConnect/Authorize?code=' + Code + '&userId=' + id +
    (extended ? '&includeSubtitlePermissions=true' : ''), {
    method: 'POST', token, headers: { 'If-Match': tag },
  });
  const before = await read(id);
  const prior = requireFixture(await state.runtime.users.getUser(id), 'reviewed user');
  await state.runtime.users.updatePolicy(id, { ...prior.Policy, EnableLiveTvAccess: !prior.Policy.EnableLiveTvAccess });
  const current = await read(id);
  assert.notEqual(current, before);
  for (const tag of [before, await read(other), 'W/' + current]) {
    assert.equal((await approve(tag)).status, 412);
    const pending = await state.request('/QuickConnect/Connect?secret=' + Secret);
    assert.equal(pending.body.Authenticated, false);
    assert.equal(pending.body.DateAdded, issue.body.DateAdded);
  }
  assert.equal((await state.request('/Users/Me', { token: previous.AccessToken })).status, 200);
  const viewer = await state.request('/QuickConnect/Authorize?code=' + Code + '&userId=' + other, {
    method: 'POST', token: previous.AccessToken, headers: { 'If-Match': await read(other) },
  });
  assert.equal(viewer.status, 403);
  const projection = id + '?includeSubtitlePermissions=true';
  const stale = await read(projection);
  const latest = requireFixture(await state.runtime.users.getUser(id), 'reviewed user');
  await state.runtime.users.updatePolicy(id, latest.Policy, { storedSubtitlePermissions: { download: true, remove: false } });
  const renewed = await read(projection);
  assert.notEqual(renewed, stale);
  assert.equal((await approve(stale, true)).status, 412);
  assert.equal((await approve(renewed)).status, 412);
  assert.equal((await approve(await read(id), true)).status, 412);
  const stillPending = await state.request('/QuickConnect/Connect?secret=' + Secret);
  assert.equal(stillPending.body.Authenticated, false);
  assert.equal(stillPending.body.DateAdded, issue.body.DateAdded);
  const accepted = await approve(renewed, true);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body, true);
  const result = await state.request('/Users/AuthenticateWithQuickConnect', { method: 'POST', body: { Secret } });
  assert.equal(result.status, 200);
  assert.equal(result.body.User.Id, id);
  assert.equal(result.body.User.Policy.IsAdministrator, false);
  assert.equal(Object.hasOwn(result.body.User.Policy, 'EnableEmbySubtitleDownloading'), false);
  assert.equal((await state.request('/Users/Me', { token: previous.AccessToken })).status, 401);
});

test('postgres: Quick Connect token insertion failure preserves logout and request extension, then permits retry', enabled, async t => {
  const state = await setup(t);
  const id = await state.user('Retry');
  const previous = await state.login('Retry');
  const key = await state.runtime.apiKeys.create('Retry approval');
  const initiated = (await state.request('/QuickConnect/Initiate', { method: 'POST' })).body;
  const schema = state.database.schemaName;
  await state.database.client.query(`CREATE FUNCTION "${schema}".fail_quick_token() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Injected quick token failure'; END $$`);
  await state.database.client.query(`CREATE TRIGGER fail_quick_token BEFORE INSERT ON "Devices" FOR EACH ROW EXECUTE FUNCTION "${schema}".fail_quick_token()`);
  const approve = () => state.request(`/QuickConnect/Authorize?code=${initiated.Code}&userId=${id}`, { method: 'POST', token: key.AccessToken });
  assert.equal((await approve()).status, 500);
  assert.deepEqual(await state.database.rows('Devices', { where: { UserId: nativeGuid(id) } }), []);
  assert.equal((await state.request('/Users/Me', { token: previous.AccessToken })).status, 401);
  const status = (await state.request('/QuickConnect/Connect?secret=' + initiated.Secret)).body;
  assert.equal(status.Authenticated, false); assert.ok(Date.parse(status.DateAdded) > Date.parse(initiated.DateAdded) + 50_000);
  await state.database.client.query('DROP TRIGGER fail_quick_token ON "Devices"');
  await state.database.client.query(`DROP FUNCTION "${schema}".fail_quick_token()`);
  assert.equal((await approve()).status, 200);
  const result = await state.request('/Users/AuthenticateWithQuickConnect', { method: 'POST', body: { Secret: initiated.Secret } });
  assert.equal(result.status, 200);
  const redeem = () => state.request('/Users/AuthenticateWithQuickConnect', { method: 'POST', body: { Secret: initiated.Secret } });
  const repeated = await redeem();
  assert.equal(repeated.status, 200);
  assert.deepEqual(repeated.body, result.body, 'stored authentication results are not regenerated or consumed');
  assert.equal((await state.request('/Sessions/Logout', { method: 'POST', token: result.body.AccessToken })).status, 204);
  assert.equal((await state.request('/Sessions/Logout', { method: 'POST', token: result.body.AccessToken })).status, 401);
  const revoked = await redeem();
  assert.equal(revoked.status, 404);
  assert.ok(!revoked.text.includes(result.body.AccessToken));
  assert.equal((await state.request('/QuickConnect/Connect?secret=' + initiated.Secret)).status, 404);
  assert.equal((await approve()).status, 404);
  assert.equal((await state.request('/Users/Me', { token: repeated.body.AccessToken })).status, 401);
  assert.deepEqual(await state.database.rows('Devices', { where: { UserId: nativeGuid(id) } }), []);
});

test('postgres: runtime closure drains admitted Quick Connect authentication before closing its database dependencies', { ...enabled, timeout: 120_000 }, async t => {
  const state = await setup(t);
  const id = await state.user('Closing');
  const initiated = state.runtime.quickConnect.initiate(device);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const abort = () => { release.resolve(); started.reject(t.signal.reason); };
  t.signal.addEventListener('abort', abort, { once: true });
  state.cleanup.push(() => { release.resolve(); t.signal.removeEventListener('abort', abort); });
  const direct = state.runtime.authentication.authenticateDirect.bind(state.runtime.authentication);
  state.runtime.authentication.authenticateDirect = async (...args) => { started.resolve(); await release.promise; return direct(...args); };
  const approval = state.runtime.quickConnect.authorize(id, initiated.Code);
  let closed = false, closing;
  try {
    await Promise.race([started.promise, approval.then(() => { throw new Error('Authentication completed before its controlled pause.'); })]);
    closing = state.runtime.close().then(() => { closed = true; });
    await assert.rejects(state.runtime.quickConnect.authorize(id, initiated.Code), { status: 503 });
    assert.equal(closed, false); release.resolve(); assert.equal(await approval, true); await closing;
    assert.equal(closed, true); assert.equal(state.runtime.networkHost.listeners.some((listener) => listener.server.listening), false);
    const token = fixtureValue(state.authenticated.at(-1), "AccessToken");
    await state.reopen();
    const persisted = await state.request('/Users/Me', { token: token as undefined | string });
    assert.equal(persisted.status, 200); assert.equal(persisted.body.Id, id);
  } finally { release.resolve(); await Promise.allSettled([approval, closing]); }
});

for (const name of quickConnectInput.directCases) test('postgres: current Native direct-authentication outcome and commit prefix: ' + name, { ...enabled, timeout: 600_000 }, async t => {
  const currentNative = await currentQuickConnect(), expected = currentNative.native.directResults.find((value: { name: string }) => value.name === name);
  const state = await setup(t);
  const id = await state.user('Direct', name === 'device-denied' ? { EnableAllDevices: false, EnabledDevices: [] } : {});
  const persistedId = nativeGuid(id), client = { DeviceId: 'target-device', Device: 'Target', Client: 'Target app', Version: '1.2' };
  if (['disabled-user', 'remote-denied-user'].includes(name)) {
    const kind = permissionNames.indexOf(name === 'disabled-user' ? 'IsDisabled' : 'EnableRemoteAccess');
    const permission = (await state.database.rows('Permissions', { where: { UserId: persistedId, Kind: kind }, limit: 1 }))[0];
    await state.database.update('Permissions', { Id: permission.Id }, { Value: name === 'disabled-user' });
  }
  if (name === 'session-limit') {
    await state.database.update('Users', { Id: persistedId }, { MaxActiveSessions: 1 });
    await state.runtime.sessions.logActivity({ ...client, DeviceId: 'phone', User: await state.runtime.users.getUser(id) });
  }
  await state.database.update('Users', { Id: persistedId }, { InvalidLoginAttemptCount: 4, LastLoginDate: '1970-01-01 00:00:00', LastActivityDate: null });
  await state.database.insert('Devices', { UserId: persistedId, DeviceId: client.DeviceId, DeviceName: client.Device, AppName: client.Client,
    AppVersion: client.Version, AccessToken: 'old-token', IsActive: false, DateCreated: '2026-10-14 00:00:00', DateModified: '2026-10-14 00:00:00', DateLastActivity: '2026-10-14 00:00:00' });
  if (name === 'insert-failure' || name === 'delete-failure') {
    const event = name === 'insert-failure' ? 'INSERT' : 'DELETE';
    await state.database.client.query(`CREATE FUNCTION "${state.database.schemaName}".fail_direct_token() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Controlled token failure'; END $$`);
    state.cleanup.push(() => state.database.client.query(`DROP FUNCTION "${state.database.schemaName}".fail_direct_token()`));
    await state.database.client.query(`CREATE TRIGGER fail_direct_token BEFORE ${event} ON "Devices" FOR EACH ROW EXECUTE FUNCTION "${state.database.schemaName}".fail_direct_token()`);
    state.cleanup.push(() => state.database.client.query('DROP TRIGGER fail_direct_token ON "Devices"'));
  }
  let status = 200, session: { DeviceId: string; DeviceName: string | null; Client: string; ApplicationVersion: string; RemoteEndPoint: string | null; } | null = null;
  try {
    const result = await state.runtime.authentication.authenticateDirect(name === 'empty-user' ? '0'.repeat(32)
      : name === 'missing-user' ? 'ce100000000000000000000000000099' : id, client);
    session = { DeviceId: result.SessionInfo.DeviceId, DeviceName: result.SessionInfo.DeviceName, Client: result.SessionInfo.Client,
      ApplicationVersion: result.SessionInfo.ApplicationVersion, RemoteEndPoint: result.SessionInfo.RemoteEndPoint ?? null };
  } catch (error) {
    const failureStatus = failureProperty(error, 'status');
    status = typeof failureStatus === 'number' ? failureStatus : 500;
  }
  const devices = await state.database.rows('Devices'), current = requireFixture(await state.runtime.users.getUser(id), 'persisted test user');
  const actual = { name, status, session, deviceCount: devices.length, oldTokenRetained: devices.some(device => device.AccessToken === 'old-token'),
    loginUnchanged: current.LastLoginDate === '1970-01-01 00:00:00', InvalidLoginAttemptCount: current.InvalidLoginAttemptCount };
  const nativeObservation = directAuthenticationObservation(expected);
  if (name === 'disabled-user') {
    // The Native direct entry point can create credentials that its HTTP token policy rejects.
    // MediaManager applies the disabled-user check before any credential or session mutation.
    assert.equal(nativeObservation.status, 200);
    assert.equal(nativeObservation.oldTokenRetained, false);
    const policyExpected = { name, status: 401, session: null, deviceCount: 1, oldTokenRetained: true,
      loginUnchanged: true, InvalidLoginAttemptCount: 4 };
    await currentNative.recordComparison({ scope: 'postgres-direct-authentication', name, actual, expected, policyExpected });
    assert.deepEqual(actual, policyExpected);
    assert.deepEqual(devices.map(device => device.AccessToken), ['old-token']);
    assert.deepEqual(state.authenticated, []);
  } else {
    await currentNative.recordComparison({ scope: 'postgres-direct-authentication', name, actual, expected });
    assert.deepEqual(actual, nativeObservation);
  }
});
