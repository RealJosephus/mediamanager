import { requireFixture, fixtureValue } from '../helpers/required-fixture.ts';


import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTestRuntime } from '../helpers/runtime.ts';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { AUTHENTICATION_PROVIDER, PASSWORD_RESET_PROVIDER } from '../../src/users/native.js';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';

test('session listing, provider discovery and additional-user management match the native HTTP contract', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES
}, async t => {
  const temporaryRoot = await realpath(tmpdir());
  const stateRoot = await mkdtemp(path.join(temporaryRoot, 'mediamanager-session-management-'));
  t.after(async () => {
    assert.equal(path.dirname(stateRoot), temporaryRoot);
    assert.ok(path.basename(stateRoot).startsWith('mediamanager-session-management-'));
    await rm(stateRoot, { recursive: true, force: true });
  });
  const database = await createPostgresTestDatabase(t, 'http_sessions');
  const runtime = await createTestRuntime({ database, configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true },
    serverId: 'session-management-test', programDataPath: path.join(stateRoot, 'program'), configurationDirectoryPath: path.join(stateRoot, 'config') });
  runtime.sessions.automaticProgress = false;
  let sessionNow = new Date('2026-09-27T12:00:00.000Z');
  runtime.sessions.clock = () => new Date(sessionNow);
  try {
    const adminUser = await runtime.users.createUser({ Name: 'ManagementAdmin', Password: 'admin-password' });
    const readerUser = await runtime.users.createUser({ Name: 'ManagementReader', Password: 'reader-password' });
    await runtime.users.updatePolicy(adminUser.Id, { ...requireFixture(await runtime.users.getUser(adminUser.Id), 'persisted test user').Policy, IsAdministrator: true });
    const admin = await runtime.authentication.login({ Username: 'ManagementAdmin', Pw: 'admin-password' },
      { Client: 'SessionManagementTest', Device: 'Admin Device', DeviceId: 'management-admin', Version: '1' }, { remoteEndPoint: '127.0.0.1' });
    sessionNow = new Date('2026-09-27T12:00:05.000Z');
    const reader = await runtime.authentication.login({ Username: 'ManagementReader', Pw: 'reader-password' },
      { Client: 'SessionManagementTest', Device: 'Reader Device', DeviceId: 'management-reader', Version: '1' }, { remoteEndPoint: '127.0.0.1' });
    const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port}`;
    const authorization = (token: string, device: string) => `MediaBrowser Client="SessionManagementTest", Device="Device", DeviceId="${device}", Version="1"${token ? `, Token="${token}"` : ''}`;
    async function call(route: string, { token = admin.AccessToken, device = 'management-admin', method = 'GET' }: { token?: string | null; device?: string; method?: string } = {}) {
      const response = await fetch(origin + route, { method, headers: { Authorization: authorization(token!, device) } });
      const text = await response.text();
      return { status: response.status, body: text && response.headers.get('content-type')?.includes('json') ? parseLosslessJson(text) : text };
    }
    const expectSessions = async (route: string, expectedIds: { toSorted: () => unknown }) => {
      const result = await call(route);
      assert.equal(result.status, 200, route);
      assert.deepEqual((result.body! as Array<Record<string, unknown>>).map((session) => session.Id).toSorted(), expectedIds.toSorted(), route);
      return result.body;
    };
    const both = [admin.SessionInfo.Id, reader.SessionInfo.Id];

    await expectSessions('/Sessions', both);
    await expectSessions('/Sessions?Id=unknown&IsPlaying=invalid&IncludeAllSessionsIfAdmin=false', both);
    await expectSessions('/emby/Sessions?Id=' + reader.SessionInfo.Id, [reader.SessionInfo.Id]);
    await expectSessions('/emby/Sessions?Id=unknown', []);
    await expectSessions('/emby/Sessions?IsPlaying=true', []);
    await expectSessions('/emby/Sessions?IsPlaying=false&IncludeAllSessionsIfAdmin=true', both);
    await expectSessions('/emby/Sessions?IncludeAllSessionsIfAdmin=false', [admin.SessionInfo.Id]);
    assert.equal((await call('/emby/Sessions?IsPlaying=invalid')).status, 400);
    await expectSessions('/Sessions?controllableByUserId=', both);
    await expectSessions('/Sessions?controllableByUserId=%20', both);
    await expectSessions('/Sessions?activeWithinSeconds=', both);
    await expectSessions('/Sessions?activeWithinSeconds=%20', both);
    await expectSessions('/Sessions?activeWithinSeconds=2147483647', both);
    await expectSessions('/Sessions?activeWithinSeconds=-1', both);
    await expectSessions('/Sessions?activeWithinSeconds=1&activeWithinSeconds=2147483647', [reader.SessionInfo.Id]);
    await expectSessions('/Sessions?deviceId=', both);
    await expectSessions('/Sessions?deviceId=%20', both);
    await expectSessions('/Sessions?deviceId=management-admin&deviceId=management-reader', [admin.SessionInfo.Id]);
    await expectSessions('/Sessions?controllableByUserId=00000000000000000000000000000000', []);
    await expectSessions(`/Sessions?controllableByUserId=${adminUser.Id}`, []);
    await expectSessions(`/Sessions?controllableByUserId=${readerUser.Id}`, []);

    for (const [route, errors] of [
      ['/Sessions?controllableByUserId=bad', { controllableByUserId: ["The value 'bad' is not valid."] } as { controllableByUserId: string[] } & { includes?: never }],
      ['/Sessions?activeWithinSeconds=x', { activeWithinSeconds: ["The value 'x' is not valid."] } as { activeWithinSeconds: string[] } & { includes?: never }],
      ['/Sessions?activeWithinSeconds=2147483648', { activeWithinSeconds: ["The value '2147483648' is not valid."] }],
      ['/Sessions?controllableByUserId=bad&activeWithinSeconds=x', {
        controllableByUserId: ["The value 'bad' is not valid."], activeWithinSeconds: ["The value 'x' is not valid."]
      } as { controllableByUserId: string[]; activeWithinSeconds: string[] } & { includes?: never }]
    ] satisfies [unknown, unknown][]) {
      const result = await call(route);
      assert.equal(result.status, 400, route);
      assert.deepEqual((result.body! as Record<string, unknown>).errors, errors, route);
      assert.equal((result.body! as Record<string, unknown>).title, 'One or more validation errors occurred.', route);
      if (route.includes!('controllableByUserId=bad&')) assert.deepEqual(Object.keys((result.body! as Record<string, unknown>).errors!), ['activeWithinSeconds', 'controllableByUserId']);
    }
    const forbiddenFilter = await call(`/Sessions?controllableByUserId=${adminUser.Id}`, {
      token: reader.AccessToken, device: 'management-reader'
    });
    assert.deepEqual(forbiddenFilter, { status: 403, body: 'Error processing request.' });

    assert.deepEqual(await call('/Auth/Providers'), { status: 200, body: [{ Name: 'Default', Id: AUTHENTICATION_PROVIDER }] });
    assert.deepEqual(await call('/Auth/PasswordResetProviders'), { status: 200, body: [{ Name: 'Default Password Reset Provider', Id: PASSWORD_RESET_PROVIDER }] });
    assert.deepEqual(await call('/Auth/Providers', { token: reader.AccessToken, device: 'management-reader' }), { status: 403, body: '' });
    assert.deepEqual(await call('/Auth/PasswordResetProviders', { token: reader.AccessToken, device: 'management-reader' }), { status: 403, body: '' });
    assert.deepEqual(await call('/Auth/Providers', { token: null, device: 'management-none' }), { status: 401, body: '' });

    const target = admin.SessionInfo.Id;
    const route = (userId: string) => `/Sessions/${target}/User/${userId}`;
    let result = await call(route('bad'), { method: 'POST' });
    assert.equal(result.status, 400);
    assert.deepEqual((result.body! as Record<string, unknown>).errors, { userId: ["The value 'bad' is not valid."] });
    assert.deepEqual(await call(route('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), { method: 'POST' }), { status: 400, body: 'Error processing request.' });
    assert.deepEqual(await call(route(readerUser.Id), { method: 'POST' }), { status: 204, body: '' });
    let sessions = await expectSessions('/Sessions?deviceId=management-admin', [target]);
    assert.deepEqual(fixtureValue(sessions, "0", "AdditionalUsers"), [{ UserId: readerUser.Id, UserName: 'ManagementReader' }]);
    assert.deepEqual(await call(route(readerUser.Id), { method: 'POST' }), { status: 204, body: '' });
    sessions = await expectSessions('/Sessions?deviceId=management-admin', [target]);
    assert.equal(fixtureValue(sessions, "0", "AdditionalUsers", "length"), 1);
    assert.deepEqual(await call(route(adminUser.Id), { method: 'POST' }), { status: 400, body: 'Error processing request.' });
    result = await call(route('bad'), { method: 'DELETE' });
    assert.equal(result.status, 400);
    assert.deepEqual((result.body! as Record<string, unknown>).errors, { userId: ["The value 'bad' is not valid."] });
    assert.deepEqual(await call(route(readerUser.Id), { method: 'DELETE' }), { status: 204, body: '' });
    sessions = await expectSessions('/Sessions?deviceId=management-admin', [target]);
    assert.deepEqual(fixtureValue(sessions, "0", "AdditionalUsers"), []);
    assert.deepEqual(await call(route(readerUser.Id), { method: 'DELETE' }), { status: 204, body: '' });
    assert.deepEqual(await call(`/Sessions/missing/User/${readerUser.Id}`, { method: 'POST' }), { status: 404, body: 'Error processing request.' });

    // Let the request pass authorization, then revoke the administrator's
    // grant while the additional account is being loaded.
    const backup = await runtime.users.createUser({ Name: 'BackupAdmin', Password: 'backup-password' });
    const lookup = runtime.users.getUser.bind(runtime.users);
    const adminPolicy = requireFixture(await lookup(adminUser.Id), 'original administrator').Policy;
    await runtime.users.updatePolicy(backup.Id, { ...requireFixture(await lookup(backup.Id), 'backup account').Policy, IsAdministrator: true });
    let demoted = false;
    runtime.users.getUser = async id => {
      const user = await lookup(id);
      if (user?.Username === 'ManagementReader') {
        runtime.users.getUser = lookup;
        await runtime.users.updatePolicy(adminUser.Id, { ...adminPolicy, IsAdministrator: false });
        demoted = true;
      }
      return user;
    };
    try {
      assert.equal((await call(route(readerUser.Id), { method: 'POST' })).status, 403);
      assert.equal(demoted, true);
      assert.deepEqual(runtime.sessions.getSession(target).AdditionalUsers, []);
    } finally { runtime.users.getUser = lookup; }
    await runtime.users.updatePolicy(adminUser.Id, adminPolicy);
    assert.equal((await call(route(readerUser.Id), { method: 'POST' })).status, 204);
    assert.equal(runtime.sessions.getSession(target).AdditionalUsers.length, 1);
    const readerPolicy = requireFixture(await lookup(readerUser.Id), 'additional viewer').Policy;
    await runtime.users.updatePolicy(readerUser.Id, { ...readerPolicy, IsDisabled: true });
    assert.deepEqual(runtime.sessions.getSession(target).AdditionalUsers, []);
    assert.equal((await call(route(readerUser.Id), { method: 'POST' })).status, 403);
    await runtime.users.updatePolicy(readerUser.Id, readerPolicy);
    assert.deepEqual(runtime.sessions.getSession(target).AdditionalUsers, []);
    assert.equal((await call(route(readerUser.Id), { method: 'POST' })).status, 204);

    assert.equal(stringifyNativeJson({ providers: [{ Name: null, Id: AUTHENTICATION_PROVIDER }] }),
      `{"providers":[{"Id":"${AUTHENTICATION_PROVIDER}"}]}`);
  } finally { await runtime.close(); }
});
