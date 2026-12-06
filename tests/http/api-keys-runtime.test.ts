import { fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createRuntime } from '../../src/runtime.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { ApiKeyService } from '../../src/users/api-key-service.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';

const enabled = { skip: !postgresTestConnectionString };
const serverId = 'e6100000000000000000000000000001';

async function setup(t: import('node:test').TestContext) {
  const initialState = { database: await createPostgresTestDatabase(null, 'api_key_runtime'), errors: [] as Array<unknown>, releases: [] as Array<(() => void) | (() => Promise<void>)> };
  const state: typeof initialState & {
    runtime?: Awaited<ReturnType<typeof createTestRuntime>>;
    origin?: string;
    request?: (route: string, { token, method, signal }?: { token?: unknown; method?: string; signal?: unknown; }) => Promise<{ status: number; body: string; language: string | null; }>;
    reopen?: () => Promise<void>;
  } = initialState;
  t.after(async () => {
    const failures: unknown[] = [], attempt = async (operation: () => unknown) => { try { await operation(); } catch (error) { failures.push(error); } };
    for (const release of state.releases.reverse()) await attempt(release);
    await attempt(() => state.runtime?.close()); await attempt(() => dropPostgresTestDatabase(state.database));
    if (failures.length) throw new AggregateError(failures, 'API-key runtime cleanup failed.');
  });
  const open = async () => {
    state.runtime = await createTestRuntime({ database: state.database, configuration: { IsStartupWizardCompleted: true, ServerName: 'Key server' },
      serverId, onError: error => state.errors.push(error) });
    state.origin = `http://127.0.0.1:${state.runtime.networkHost.listeners.find((listener) => listener.scheme === 'http')!.port}`;
  };
  state.request = async (route, { token, method = 'GET', signal } = {}) => {
    const response = await fetch(state.origin! + route, { method, signal: signal as undefined | null | AbortSignal, headers: { Accept: 'application/json',
      ...((token && { Authorization: `MediaBrowser Token="${token}"` }) as object) } });
    const text = await response.text(); let body = text; try { body = JSON.parse(text); } catch { }
    return { status: response.status, body, language: response.headers.get('content-language') };
  };
  state.reopen = async () => {
    await state.runtime!.close(); state.database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema: state.database.schemaName });
    await open();
  };
  await open(); return state;
}

test('postgres: real API-key management enforces elevated authorization, persists across restart and revokes only the exact token without session side effects', enabled, async t => {
  const state = await setup(t), runtime = state.runtime;
  const bootstrap = await runtime!.apiKeys.create('Bootstrap');
  assert.equal((await state.request!('/Auth/Keys')).status, 401);
  const regular = await runtime!.users.createUser({ Name: 'Regular', Password: 'regular password' });
  const login = await runtime!.authentication.login({ Username: 'Regular', Pw: 'regular password' },
    { Client: 'Key test', DeviceId: 'regular-device', Device: 'Regular device', Version: '1.0' }, { remoteEndPoint: '127.0.0.1' });
  assert.equal((await state.request!('/Auth/Keys', { token: login.AccessToken })).status, 403);
  const events: unknown[] = []; runtime!.authentication.on('AuthenticationResult', (value) => events.push(value));
  const sessionCount = runtime!.sessions.countUserSessions(regular.Id);
  for (const name of ['A', 'A', '播放器\0🎬']) assert.equal((await state.request!('/Auth/Keys?app=' + encodeURIComponent(name), { token: bootstrap.AccessToken, method: 'POST' })).status, 200);
  const result = await state.request!('/Auth/Keys', { token: bootstrap.AccessToken });
  assert.equal(result.status, 200); assert.equal(result.language, 'en-US');
  assert.deepEqual((fixtureValue(result, "body", "Items") as Array<Record<string, unknown>>).map((key) => key.AppName), ['Bootstrap', 'A', 'A', '播放器\0🎬']);
  assert.equal(fixtureValue(result, "body", "TotalRecordCount"), 4); assert.equal(fixtureValue(result, "body", "StartIndex"), 0);
  const selected = fixtureValue((fixtureValue(result, "body", "Items") as unknown[]).at(-1)!, "AccessToken");
  assert.match((selected as string), /^[0-9a-f]{32}$/u);
  const keyAuth = await runtime!.authentication.authenticate({ headers: { authorization: `MediaBrowser Token="${selected}", Client="Ignored"` } });
  assert.equal(keyAuth.IsApiKey, true); assert.equal(keyAuth.IsAdministrator, true); assert.equal(keyAuth.User, null);
  assert.equal(keyAuth.Client, '播放器\0🎬'); assert.equal(keyAuth.Device, 'Key server'); assert.equal(keyAuth.DeviceId, serverId);
  assert.equal(runtime!.sessions.countUserSessions(regular.Id), sessionCount); assert.deepEqual(events, []);
  assert.equal((await state.database.rows('ApiKeys', { where: { AccessToken: selected }, limit: 1 }))[0].DateLastActivity, '0001-01-01 00:00:00');
  await state.reopen!();
  assert.deepEqual((await state.request!('/Auth/Keys', { token: bootstrap.AccessToken })).body, result.body);
  assert.equal((await state.request!('/Auth/Keys/' + (selected as string).toUpperCase(), { token: selected, method: 'DELETE' })).status, 204);
  assert.equal((await state.request!('/Auth/Keys', { token: selected })).status, 200);
  assert.equal((await state.request!('/Auth/Keys/' + selected, { token: selected, method: 'DELETE' })).status, 204);
  assert.equal((await state.request!('/Auth/Keys', { token: selected })).status, 401);
  assert.equal((await state.request!('/Auth/Keys', { token: login.AccessToken })).status, 403);
  assert.equal((await state.database.rows('Devices', { where: { AccessToken: login.AccessToken }, limit: 1 })).length, 1);
  assert.equal(fixtureValue(await state.request!('/Auth/Keys', { token: bootstrap.AccessToken }), "body", "TotalRecordCount"), 3);
});

for (const lost of [false, true]) test('revocation closes only the WebSocket authenticated by that key, lost commit response=' + lost, { ...enabled, timeout: 30000 }, async t => {
  const state = await setup(t);
  const connect = async (token: string) => {
    const socket = new WebSocket(state.origin!.replace('http:', 'ws:') + '/socket?ApiKey=' + token);
    state.releases.push(() => socket.terminate());
    await once(socket, 'message');
    return socket;
  };
  const first = await state.runtime!.apiKeys.create('Integration');
  const second = await state.runtime!.apiKeys.create('Integration');
  const socket = await connect(first.AccessToken);
  const independent = await connect(second.AccessToken);
  const closed = once(socket, 'close');
  if (lost) {
    const store = state.runtime!.store, transaction = store.transaction.bind(store);
    t.mock.method(store, 'transaction', async (...args: Parameters<typeof transaction>) => {
      await transaction(...args);
      throw new Error('API key commit response lost');
    }, { times: 1 });
    await assert.rejects(state.runtime!.apiKeys.revoke(first.AccessToken), /commit response lost/u);
  } else {
    assert.equal((await state.request!('/Auth/Keys/' + first.AccessToken, { method: 'DELETE', token: second.AccessToken })).status, 204);
  }
  assert.equal((await closed)[0], 1008);
  assert.equal(independent.readyState, WebSocket.OPEN);
  assert.equal((await state.request!('/Auth/Keys', { token: first.AccessToken })).status, 401);
});

test('read-only HTTP authentication proceeds while the schema writer lock is held', { ...enabled, timeout: 30000 }, async t => {
  const state = await setup(t);
  const key = await state.runtime!.apiKeys.create('Read while writing');
  const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const write = state.runtime!.store.serializeWrites(async () => { held.resolve(); await release.promise; });
  try {
    await held.promise;
    const result = await state.request!('/Auth/Keys', { token: key.AccessToken, signal: AbortSignal.timeout(5000) });
    assert.equal(result.status, 200);
    assert.deepEqual((fixtureValue(result, "body", "Items") as Array<Record<string, unknown>>).map((value) => value.AppName), ['Read while writing']);
    assert.equal((await state.database.rows('ApiKeys', { where: { AccessToken: key.AccessToken } }))[0].DateLastActivity,
      '0001-01-01 00:00:00');
  } finally { release.resolve(); await write; }
});

test('device authentication rechecks revocation before applying an activity update', { ...enabled, timeout: 30000 }, async t => {
  const state = await setup(t), { authentication, users } = requireFixture(state.runtime, 'running API key fixture');
  const user = await users.createUser({ Name: 'Device owner', Password: 'device password' });
  const login = await authentication.login({ Username: user.Name, Pw: 'device password' },
    { Client: 'Key test', DeviceId: 'revoking-device', Device: 'Original device', Version: '1.0' });
  const token = login.AccessToken;
  const [device] = await state.database.rows('Devices', { where: { AccessToken: token } });
  await state.database.update('Devices', { Id: device.Id }, { DateLastActivity: '2000-01-01 00:00:00' });
  const seen = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let held = false;
  state.database.queryHook = async <Row extends object>(...args: PostgresQueryArguments) => {
    const result = await state.database.client.query<Row>(...args);
    const sql = typeof args[0] === 'string' ? args[0] : args[0].text;
    if (!held && sql.startsWith('SELECT') && sql.includes('"Devices"') && sql.includes('WHERE "AccessToken"')) {
      held = true; seen.resolve(); await release.promise;
    }
    return result;
  };
  const pending = authentication.authenticate({ headers: { authorization: `MediaBrowser Token="${token}"` } });
  const revoked = assert.rejects(pending, { status: 401 });
  void revoked.catch(() => {});
  try {
    await Promise.race([seen.promise, pending]);
    await authentication.logout(token);
    release.resolve();
    await revoked;
    assert.deepEqual(await state.database.rows('Devices', { where: { AccessToken: token } }), []);
  } finally {
    release.resolve();
    await Promise.allSettled([pending, revoked]);
    state.database.queryHook = null;
  }
});

for (const operation of (['create', 'list', 'revoke'] as const)) test('postgres: runtime close drains admitted API-key ' + operation + ' and rejects new operations before releasing PostgreSQL', { ...enabled, timeout: 60000 }, async t => {
  const state = await setup(t); const initial = await state.runtime!.apiKeys.create('Original');
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), connection = state.database.client;
  const original = connection.query.bind(connection);
  let blocked = false;
  connection.query = async <Row extends object>(...args: PostgresQueryArguments) => {
    const sql = typeof args[0] === 'string' ? args[0] : args[0].text;
    if (!blocked && sql.includes('"ApiKeys"') && sql.startsWith({ create: 'INSERT', list: 'SELECT', revoke: 'DELETE' }[operation]!)) {
      blocked = true; entered.resolve(); await release.promise;
    }
    return original<Row>(...args);
  };
  state.releases.push(() => { release.resolve(); connection.query = original; });
  const keys = state.runtime!.apiKeys, pending = keys[operation](operation === 'revoke' ? initial.AccessToken : 'Drained');
  await entered.promise;
  const closed = [false, false];
  const closing = Promise.all([state.runtime!.close(), state.runtime!.close()]
    .map((operation, index) => operation.then(() => { closed[index] = true; })));
  await assert.rejects(keys.create('Late'), { status: 503 }); await assert.rejects(keys.list(), { status: 503 });
  await assert.rejects(keys.revoke(initial.AccessToken), { status: 503 }); assert.deepEqual(closed, [false, false]); assert.equal(state.database.closed, false);
  release.resolve(); await pending; await closing;
  assert.deepEqual(closed, [true, true]); assert.equal(state.database.closed, true); assert.equal(state.runtime!.networkHost.listeners.some((listener) => listener.server.listening), false);
  await state.reopen!(); const result = await state.runtime!.apiKeys.list();
  assert.deepEqual(result.Items.map((key) => key.AppName), operation === 'create' ? ['Original', 'Drained'] : operation === 'list' ? ['Original'] : []);
});

test('postgres: a large API-key list uses bounded SQL projection and a single snapshot despite concurrent delete and insert', enabled, async t => {
  const state = await setup(t);
  await state.database.insertBatch('ApiKeys', Array.from({ length: 20000 }, (_, index) => ({ Id: index + 1,
    Name: 'Key ' + index, AccessToken: 'token-' + index, DateCreated: '2026-01-01 01:02:03.1234567', DateLastActivity: '2026-02-01 00:00:00' })));
  const peer = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema: state.database.schemaName });
  state.releases.push(() => peer.close());
  const connection = state.database.client, original = connection.query.bind(connection), selections: Array<{ sql: string; rows: number }> = [] as { sql: string; rows: number; }[];
  let changed = false;
  connection.query = async <Row extends object>(...args: PostgresQueryArguments) => {
    const result = await original<Row>(...args), sql = typeof args[0] === 'string' ? args[0] : args[0].text;
    if (sql.startsWith('SELECT') && sql.includes('"ApiKeys"')) {
      selections.push({ sql, rows: result.rows.length });
      if (!changed) {
        changed = true;
        await peer.delete('ApiKeys', { Id: 200 });
        await peer.insert('ApiKeys', { Id: 30000, Name: 'Concurrent', AccessToken: 'concurrent-key', DateCreated: '2026-03-01 00:00:00', DateLastActivity: '0001-01-01 00:00:00' });
      }
    }
    return result;
  };
  let before: Awaited<ReturnType<ApiKeyService['list']>>;
  try { before = await state.runtime!.apiKeys.list(); } finally { connection.query = original; }
  assert.equal(before.TotalRecordCount, 20000);
  assert.deepEqual(before.Items.map((key) => key.AccessToken), Array.from({ length: 20000 }, (_, index) => 'token-' + index));
  assert.ok(selections.length > 1); assert.ok(selections.every(query => query.rows <= 128 && /LIMIT/u.test(query.sql) && !/DateLastActivity/u.test(query.sql)));
  assert.ok(before.Items.every((key) => key.Id === 0 && key.DateLastActivity === '0001-01-01T00:00:00.0000000Z'));
  const after = await state.runtime!.apiKeys.list(); assert.equal(after.TotalRecordCount, 20000);
  assert.equal(after.Items.some((key) => key.AccessToken === 'token-199'), false);
  assert.equal(after.Items.at(-1)!.AccessToken, 'concurrent-key');
});

test('postgres: late runtime construction failure closes the API-key owner before its PostgreSQL store', enabled, async t => {
  const database = await createPostgresTestDatabase(t, 'key_rollback');
  const original = ApiKeyService.prototype.close, closed: Array<{ owner: ApiKeyService; databaseClosed: undefined | boolean }> = [] as Array<{ owner: ApiKeyService; databaseClosed: boolean | undefined; }>;
  ApiKeyService.prototype.close = function () { closed.push({ owner: this, databaseClosed: database.closed }); return original.call(this); };
  try {
    await assert.rejects(createRuntime({ database, configuration: {}, serverId, autoDiscoveryOptions: (false as unknown as NonNullable<NonNullable<Parameters<typeof createRuntime>[0]>["autoDiscoveryOptions"]>) }), /autoDiscoveryOptions must be an object/u);
  } finally { ApiKeyService.prototype.close = original; }
  assert.equal(closed[0].databaseClosed, false); assert.equal(database.closed, true);
  await assert.rejects(closed[0].owner.create('Late'), { status: 503 });
});
