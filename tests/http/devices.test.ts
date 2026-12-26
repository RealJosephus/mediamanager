import { fixtureArray, fixtureObject, fixtureString } from '../helpers/required-fixture.ts';
import { requireFixture } from '../helpers/required-fixture.ts';

import type { WritableTestDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTestRuntime } from '../helpers/runtime.ts';
import { parseLosslessJson } from '../../src/core/json.js';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';

test('device listing, options and deletion match the recorded native controller contract', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES
}, async t => {
  const temporaryRoot = await realpath(tmpdir());
  const stateRoot = await mkdtemp(path.join(temporaryRoot, 'mediamanager-device-http-'));
  t.after(async () => {
    assert.equal(path.dirname(stateRoot), temporaryRoot);
    assert.ok(path.basename(stateRoot).startsWith('mediamanager-device-http-'));
    await rm(stateRoot, { recursive: true, force: true });
  });
  const database = await createPostgresTestDatabase(t, 'http_devices');
  const runtime = await createTestRuntime({ database, configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true },
    serverId: 'device-http-test', programDataPath: path.join(stateRoot, 'program'), configurationDirectoryPath: path.join(stateRoot, 'config') });
  runtime.sessions.automaticProgress = false;
  try {
    const adminUser = await runtime.users.createUser({ Name: 'DeviceAdmin', Password: 'admin-password' });
    const readerUser = await runtime.users.createUser({ Name: 'DeviceReader', Password: 'reader-password' });
    await runtime.users.updatePolicy(adminUser.Id, { ...requireFixture(await runtime.users.getUser(adminUser.Id), 'persisted test user').Policy, IsAdministrator: true });
    let now = new Date('2026-09-27T12:00:00.000Z');
    (runtime.authentication as WritableTestDouble<typeof runtime.authentication>).now = () => new Date(now);
    const admin = await runtime.authentication.login({ Username: 'DeviceAdmin', Pw: 'admin-password' },
      { Client: 'DeviceTest', Device: 'Device', DeviceId: 'management-admin', Version: '1' }, { remoteEndPoint: '127.0.0.1' });
    now = new Date('2026-09-27T12:00:01.000Z');
    const reader = await runtime.authentication.login({ Username: 'DeviceReader', Pw: 'reader-password' },
      { Client: 'DeviceTest', Device: 'Device', DeviceId: 'management-reader', Version: '1' }, { remoteEndPoint: '127.0.0.1' });
    now = new Date('2026-09-27T12:00:02.000Z');
    await runtime.authentication.login({ Username: 'DeviceAdmin', Pw: 'admin-password' },
      { Client: 'DeviceTest', Device: 'Device', DeviceId: 'management-delete', Version: '1' }, { remoteEndPoint: '127.0.0.1' });
    const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port}`;
    const authorization = (token: string, device: string, version: string, client: string) =>
      `MediaBrowser Client="${client}", Device="Device", DeviceId="${device}", Version="${version}"${token ? `, Token="${token}"` : ''}`;
    async function call(route: string, { token = admin.AccessToken, device = 'management-admin', method = 'GET', source, contentType, match,
      version = '1', client = 'DeviceTest' }: { token?: string | null; device?: string; method?: string; source?: string;
        contentType?: null; match?: string; version?: string; client?: string } = {}) {
      const initialHeaders = { Authorization: authorization(token!, device, version, client) };
      const headers: typeof initialHeaders & { [key: string]: string } = initialHeaders;
      if (match) headers['If-Match'] = match;
      if (source !== undefined && contentType !== null) headers['Content-Type'] = contentType ?? 'application/json';
      const response = await fetch(origin + route, { method, headers, body: source });
      const text = await response.text();
      return { status: response.status, contentType: response.headers.get('content-type'),
        body: text && response.headers.get('content-type')?.includes('json') ? parseLosslessJson(text) : text };
    }
    const capabilities = { PlayableMediaTypes: [], SupportedCommands: [], SupportsMediaControl: false, SupportsPersistentIdentifier: true };
    const expected = {
      'management-admin': { Name: 'Device', Id: 'management-admin', LastUserName: 'DeviceAdmin', AppName: 'DeviceTest', AppVersion: '1',
        LastUserId: adminUser.Id, DateLastActivity: '2026-09-27T12:00:00.0000000Z', Capabilities: capabilities },
      'management-reader': { Name: 'Device', Id: 'management-reader', LastUserName: 'DeviceReader', AppName: 'DeviceTest', AppVersion: '1',
        LastUserId: readerUser.Id, DateLastActivity: '2026-09-27T12:00:01.0000000Z', Capabilities: capabilities },
      'management-delete': { Name: 'Device', Id: 'management-delete', LastUserName: 'DeviceAdmin', AppName: 'DeviceTest', AppVersion: '1',
        LastUserId: adminUser.Id, DateLastActivity: '2026-09-27T12:00:02.0000000Z', Capabilities: capabilities }
    };
    const assertList = async (route: string) => {
      const result = await call(route);
      assert.equal(result.status, 200, route);
      assert.deepEqual(result.body, { Items: [expected['management-delete'], expected['management-reader'], expected['management-admin']],
        TotalRecordCount: 3, StartIndex: 0 }, route);
    };
    for (const route of ['/Devices', '/Devices?userId=', '/Devices?userId=%20', '/Devices?userId=00000000000000000000000000000000',
      `/Devices?userId=${adminUser.Id}`, `/Devices?userId=${readerUser.Id}`, `/Devices?userId=${adminUser.Id}&userId=bad`]) await assertList(route);
    assert.deepEqual(await call('/Devices?userId=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), { status: 404, contentType: 'text/plain', body: 'Error processing request.' });
    let result = await call('/Devices?userId=bad');
    assert.equal(result.status, 400);
    assert.deepEqual((result.body! as Record<string, unknown>).errors, { userId: ["The value 'bad' is not valid."] });
    assert.deepEqual(await call('/Devices', { token: reader.AccessToken, device: 'management-reader' }), { status: 403, contentType: null, body: '' });
    assert.deepEqual(await call('/Devices', { token: null, device: 'management-none' }), { status: 401, contentType: null, body: '' });

    assert.deepEqual((await call('/Devices/Info?id=management-admin')).body, expected['management-admin']);
    assert.deepEqual((await call('/Devices/Info?id=management-admin&id=missing')).body, expected['management-admin']);
    for (const route of ['/Devices/Info', '/Devices/Info?id=', '/Devices/Info?id=%20', '/Devices/Options', '/Devices/Options?id=', '/Devices/Options?id=%20']) {
      result = await call(route);
      assert.equal(result.status, 400, route);
      assert.deepEqual((result.body! as Record<string, unknown>).errors, { id: ['The id field is required.'] }, route);
    }
    for (const route of ['/Devices/Info?id=missing', '/Devices/Info?id=MANAGEMENT-ADMIN', '/Devices/Options?id=management-admin']) {
      result = await call(route);
      assert.equal(result.status, 404, route);
      assert.equal((result.body! as Record<string, unknown>).title, 'Not Found', route);
    }

    result = await call('/Devices/Options?id=management-admin', { method: 'POST', source: '{}', contentType: null });
    assert.equal(result.status, 415);
    assert.equal((result.body! as Record<string, unknown>).title, 'Unsupported Media Type');
    for (const source of ['', 'null']) {
      result = await call('/Devices/Options?id=management-admin', { method: 'POST', source });
      assert.equal(result.status, 400, source);
      assert.deepEqual((result.body! as Record<string, unknown>).errors, { '': ['A non-empty request body is required.'], deviceOptions: ['The deviceOptions field is required.'] }, source);
    }
    result = await call('/Devices/Options?id=management-admin', { method: 'POST', source: '{"customName":{}}' });
    assert.equal(result.status, 400);
    assert.deepEqual(Object.keys((result.body! as Record<string, unknown>).errors!), ['deviceOptions', '$.customName']);
    assert.equal((await call('/Devices/Options?id=management-admin', { method: 'POST', source: '{"id":99,"deviceId":"ignored","customName":123}' })).status, 204);
    assert.deepEqual((await call('/Devices/Options?id=management-admin')).body, { Id: 1, DeviceId: 'management-admin', CustomName: '123' });
    assert.deepEqual((await call('/Devices/Info?id=management-admin')).body, { ...expected['management-admin'], CustomName: '123' });
    let session = fixtureObject((await call('/Sessions?deviceId=management-admin')).body, 0);
    assert.equal(session.DeviceName, '123');
    assert.equal(session.HasCustomDeviceName, true);
    assert.equal((await call('/Devices/Options?id=management-admin', { method: 'POST', source: '{"customName":null}' })).status, 204);
    assert.deepEqual((await call('/Devices/Options?id=management-admin')).body, { Id: 1, DeviceId: 'management-admin' });
    session = fixtureObject((await call('/Sessions?deviceId=management-admin')).body, 0);
    assert.equal(session.DeviceName, '123');
    assert.equal(session.HasCustomDeviceName, false);
    assert.equal((await call('/Devices/Options?id=unknown-device', { method: 'POST', source: '{"customName":"Unknown Custom"}' })).status, 204);
    assert.deepEqual((await call('/Devices/Options?id=unknown-device')).body, { Id: 2, DeviceId: 'unknown-device', CustomName: 'Unknown Custom' });
    assert.equal((await call('/Devices/Info?id=unknown-device')).status, 404);

    assert.deepEqual(await call('/Devices', { method: 'DELETE' }), { status: 204, contentType: null, body: '' });
    assert.deepEqual(await call('/Devices?id=', { method: 'DELETE' }), { status: 400, contentType: 'text/plain', body: 'Error processing request.' });
    for (const route of ['/Devices?id=management-delete,missing', '/Devices?id=management-delete&id=missing']) {
      result = await call(route, { method: 'DELETE' });
      assert.equal(result.status, 400, route);
      assert.equal((result.body! as Record<string, unknown>).title, 'Bad Request', route);
    }
    assert.deepEqual((await call('/Devices/Info?id=management-delete')).body, expected['management-delete']);
    assert.deepEqual(await call('/Devices?id=management-delete&id=management-delete', { method: 'DELETE' }), { status: 204, contentType: null, body: '' });
    assert.equal((await call('/Devices/Info?id=management-delete')).status, 404);
    assert.equal((await runtime.store.run(db => db.rows('Devices', { where: { DeviceId: 'management-delete' } }))).length, 0);
    const remove = '/emby/Devices/Delete?Id=management-reader';
    assert.equal((await call(remove, { method: 'POST', token: reader.AccessToken, device: 'management-reader' })).status, 403);
    assert.equal((await call('/Devices/Info?id=management-reader')).status, 200);
    assert.equal((await call(remove, { method: 'POST' })).status, 204);
    assert.equal((await call('/Devices/Info?id=management-reader')).status, 404);
    await t.test('opt-in device revisions bind the exact registration and name inside the writer transaction', async () => {
      const id = 'shared-screen';
      const login = (owner = false) => runtime.authentication.login(owner
        ? { Username: 'DeviceAdmin', Pw: 'admin-password' } : { Username: 'DeviceReader', Pw: 'reader-password' },
      { Client: 'Screen', Device: 'TV', DeviceId: id, Version: '1' });
      const inspect = async (target = id) => {
        const reply = await call('/Devices?includeDeviceRevisions=true');
        assert.equal(reply.status, 200);
        const row = fixtureArray(reply.body, 'Items').find(item => fixtureObject(item).Id === target);
        const tag = fixtureString(row, 'Revision');
        assert.match(tag, /^"[0-9a-f]{64}"$/u);
        assert.doesNotMatch(JSON.stringify(row), /AccessToken|RegistrationId|DateCreated/u);
        return tag;
      };
      const revoke = (match: string, suffix = '') => call('/Devices?id=' + id + suffix, { method: 'DELETE', match });
      const rename = (match: string, CustomName: string | null) =>
        call('/Devices/Options?id=' + id, { method: 'POST', match, source: JSON.stringify({ CustomName }) });
      const info = async () => fixtureObject((await call('/Devices/Info?id=' + id)).body);
      const original = await login();
      assert.equal((await call('/Devices?includeDeviceRevisions=true', { token: original.AccessToken, device: id })).status, 403);
      assert.doesNotMatch(JSON.stringify((await call('/emby/Devices?includeDeviceRevisions=true')).body), /"Revision"/u);
      const tag = await inspect();
      assert.equal((await rename(await inspect('management-admin'), 'Other')).status, 412);
      assert.equal((await rename('W/' + tag, 'Weak')).status, 412);
      assert.equal((await revoke(tag, '&id=management-admin')).status, 412);
      assert.equal((await info()).CustomName, undefined);
      const results = await Promise.all(['Den', 'Lounge'].map(label => rename(tag, label)));
      assert.deepEqual(results.map(result => result.status).sort(), [204, 412]);
      assert.equal((await info()).CustomName, results[0].status === 204 ? 'Den' : 'Lounge');
      assert.equal((await revoke(tag)).status, 412);
      assert.equal((await rename(await inspect(), null)).status, 204);
      assert.equal((await info()).CustomName, undefined);
      const before = await inspect();
      const replacement = await login();
      const fresh = await inspect();
      assert.notEqual(fresh, before);
      assert.equal((await revoke(before)).status, 412);
      assert.equal((await rename(before, 'Retired')).status, 412);
      const asReader = { token: replacement.AccessToken, device: id };
      // Login reported "TV". The HTTP client now reports "Device", so a
      // review of the former name must not authorize the latter.
      assert.equal((await info()).Name, 'TV');
      assert.equal((await call('/Users/Me', asReader)).status, 200);
      assert.equal((await info()).Name, 'Device');
      const current = await inspect();
      assert.notEqual(current, fresh);
      assert.equal((await revoke(fresh)).status, 412);
      // Advance past the native activity write threshold without changing
      // any identity fields. Presence alone must leave the review usable.
      const activity = (await info()).DateLastActivity;
      now = new Date(now.getTime() + 240000);
      assert.equal((await call('/Users/Me', asReader)).status, 200);
      assert.notEqual((await info()).DateLastActivity, activity);
      assert.equal(await inspect(), current);
      assert.equal((await revoke(current)).status, 204);
      assert.equal((await call('/Users/Me', asReader)).status, 401);
      assert.equal((await rename(fresh, 'Gone')).status, 412);
      await login();
      const one = await inspect();
      await login(true);
      assert.equal((await revoke(one)).status, 412);
      assert.equal((await rename(one, 'Ambiguous')).status, 412);
      // The unconditioned native request still revokes all registrations.
      assert.equal((await call('/Devices?id=' + id, { method: 'DELETE' })).status, 204);
      assert.equal((await call('/Devices/Info?id=' + id)).status, 404);
    });
    await t.test('Emby pages one device per reported ID, shares names with Jellyfin and revokes every login', async () => {
      const reported = 'shared tv & mobile';
      const login = async (device: string, owner = false) => {
        now = new Date(now.getTime() + 300000);
        const account = owner ? { Username: 'DeviceAdmin', Pw: 'admin-password' } : { Username: 'DeviceReader', Pw: 'reader-password' };
        const session = await runtime.authentication.login(account,
          { Client: 'DeviceTest', Device: 'Device', DeviceId: device, Version: '1' }, { remoteEndPoint: '127.0.0.1' });
        return { token: session.AccessToken, device };
      };
      const list = async (query = '') => {
        const result = await call('/emby/Devices' + query);
        assert.equal(result.status, 200);
        assert.doesNotMatch(JSON.stringify(result.body), /AccessToken|RegistrationId|DateCreated|Revision|StartIndex|Capabilities/u);
        return fixtureArray(result.body, 'Items').map(row => fixtureObject(row));
      };
      const first = await login(reported);
      const find = async () => {
        const rows = (await list('?Limit=100')).filter(row => row.ReportedDeviceId === reported);
        assert.equal(rows.length, 1);
        return rows[0];
      };
      const key = fixtureString(await find(), 'Id');
      assert.match(key, /^[1-9]\d*$/u);
      const second = await login(reported, true);
      const row = await find();
      assert.equal(row.Id, key);
      assert.equal(row.Name, 'Device');
      assert.equal(row.LastUserId, adminUser.Id);
      assert.equal(row.IpAddress, '127.0.0.1');
      const nativeDevices = fixtureArray((await call('/Devices')).body, 'Items');
      assert.equal(nativeDevices.filter(device => fixtureObject(device).Id === reported).length, 2);
      for (const version of ['4.9.1.0', '4.10.1.0', '4.11.0.28']) {
        const page = await call('/emby/Devices?StartIndex=1&Limit=1&EnableTotalRecordCount=false', { version });
        assert.equal(fixtureObject(page.body).TotalRecordCount, 2);
        assert.equal(fixtureArray(page.body, 'Items').length, 1);
        const full = await call('/emby/Devices?SearchTerm=Nonexistent', { version });
        assert.equal(fixtureArray(full.body, 'Items').length, 2);
        assert.equal(fixtureObject(full.body).TotalRecordCount, version === '4.11.0.28' ? 2 : 0);
        assert.deepEqual((await call('/emby/Devices?Limit=0', { version })).body, { Items: [], TotalRecordCount: 2 });
        assert.deepEqual((await call('/emby/Devices?Limit=0&StartIndex=99', { version })).body, { Items: [], TotalRecordCount: 0 });
      }
      const jellyfin = await call('/emby/Devices?Limit=1', { client: 'Jellyfin Web' });
      assert.equal(fixtureArray(jellyfin.body, 'Items').length, nativeDevices.length);
      assert.equal(fixtureObject(jellyfin.body).StartIndex, 0);
      assert.equal((await call('/emby/Devices/Info?Id=' + key, first)).status, 403);
      assert.equal((await call('/emby/Devices/Options?Id=' + key, first)).status, 403);
      assert.deepEqual((await call('/emby/Devices/Options?Id=' + key)).body, {});
      assert.equal((await call('/Devices/Options?Id=' + encodeURIComponent(reported))).status, 404);
      const rename = (target: string, CustomName: string) => call('/emby/Devices/Options?Id=' + encodeURIComponent(target),
        { method: 'POST', source: JSON.stringify({ CustomName }) });
      assert.equal((await rename(key, 'Alpine')).status, 204);
      assert.equal((await find()).Name, 'Alpine');
      assert.deepEqual((await call('/emby/Devices/Options?Id=' + encodeURIComponent(reported))).body, { CustomName: 'Alpine' });
      assert.equal(fixtureObject((await call('/emby/Devices/Info?Id=' + key)).body).ReportedDeviceId, reported);
      assert.equal(fixtureObject((await call('/Devices/Info?Id=' + encodeURIComponent(reported))).body).CustomName, 'Alpine');
      const page = await call('/emby/Devices?SortBy=Name&SortOrder=Ascending&Limit=1');
      assert.equal(fixtureObject(page.body).TotalRecordCount, 2);
      assert.equal(fixtureObject(page.body, 'Items', 0).Id, key);
      assert.equal((await list('?SortBy=Name&StartIndex=1&Limit=1'))[0].ReportedDeviceId, 'management-admin');
      assert.deepEqual((await call('/emby/Devices?StartIndex=7&Limit=1')).body, { Items: [], TotalRecordCount: 0 });
      assert.equal((await call('/emby/Devices?StartIndex=-1')).status, 400);
      assert.equal((await rename(reported, '')).status, 204);
      assert.equal((await find()).Name, 'Device');
      assert.deepEqual((await call('/emby/Devices/Options?Id=' + key)).body, {});
      const remove = (id: string) => call('/emby/Devices/Delete?Id=' + encodeURIComponent(id), { method: 'POST' });
      assert.equal((await rename(reported, 'Lobby')).status, 204);
      assert.equal((await list('?SortBy=Name&SortOrder=Descending&Limit=1'))[0].Name, 'Lobby');
      const collision = await login(key);
      for (const version of ['4.9.1.0', '4.10.1.0', '4.11.0.28']) {
        const offset = await call('/emby/Devices?StartIndex=1', { version });
        assert.equal(fixtureObject(offset.body).TotalRecordCount, 3);
        assert.equal(fixtureArray(offset.body, 'Items').length, version === '4.11.0.28' ? 2 : 1);
      }
      assert.equal((await rename(key, 'Wrong name')).status, 409);
      assert.equal((await remove(key)).status, 409);
      assert.equal((await call('/Users/Me', collision)).status, 200);
      assert.equal((await call('/Devices?Id=' + key, { method: 'DELETE' })).status, 204);
      assert.equal((await call('/Users/Me', collision)).status, 401);
      for (const login of [first, second]) assert.equal((await call('/Users/Me', login)).status, 200);
      assert.equal((await remove(key)).status, 204);
      for (const login of [first, second]) assert.equal((await call('/Users/Me', login)).status, 401);
      assert.deepEqual((await list()).map(entry => entry.ReportedDeviceId), ['management-admin']);
      assert.equal((await call('/emby/Devices/Info?Id=' + key)).status, 204);
      assert.deepEqual((await call('/emby/Devices/Options?Id=' + key)).body, {});
      for (const action of ['Info', 'Options']) {
        assert.equal((await call('/emby/Devices/' + action + '?Id=' + encodeURIComponent(reported))).status, 404);
      }
      assert.equal((await call('/emby/Devices/Info?Id=981782')).status, 204);
      assert.deepEqual((await call('/emby/Devices/Options?Id=981782')).body, {});
      assert.equal((await call('/emby/Devices/Info?Id=unknown')).status, 404);
      assert.equal((await call('/emby/Devices/Options?Id=unknown')).status, 404);
      const later = await login(key);
      assert.equal((await remove(key)).status, 204);
      assert.equal((await call('/Users/Me', later)).status, 200);
      const next = (await list()).find(entry => entry.ReportedDeviceId === key);
      assert.equal((await remove(fixtureString(next, 'Id'))).status, 204);
      assert.equal((await call('/Users/Me', later)).status, 401);
      const restored = await login(reported);
      const fresh = await find();
      assert.notEqual(fresh.Id, key);
      assert.equal(fresh.Name, 'Device');
      const options = '/Devices/Options?Id=' + encodeURIComponent(reported);
      assert.deepEqual((await call('/emby' + options)).body, {});
      assert.equal((await call(options)).status, 404);
      assert.equal((await rename(reported, 'Native alias')).status, 204);
      assert.equal((await call('/Devices?Id=' + encodeURIComponent(reported), { method: 'DELETE' })).status, 204);
      assert.equal((await call('/Users/Me', restored)).status, 401);
      assert.equal(fixtureObject((await call(options)).body).CustomName, 'Native alias');
    });
  } finally { await runtime.close(); }
});
