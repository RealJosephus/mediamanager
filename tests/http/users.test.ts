import { requireFixture } from '../helpers/required-fixture.ts';
import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { tableDefinition } from '../../src/database/model.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { AUTHENTICATION_PROVIDER, nativeGuid } from '../../src/users/native.js';
import { fixturePackage, readPluginEntry } from '../plugins/fixture.ts';
import type { Controls } from '../plugins/fixtures/authentication.mts';
import { UserService } from '../../src/users/user-service.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';

interface UserRequestOptions {
  method?: string;
  token?: string;
  device?: string;
  headers?: Record<string, string>;
  contentType?: string;
  body?: string | Record<string, unknown>;
}
type UserResponse<Body> = { status: number; headers: Headers; data: Body };
type TestedUser = Awaited<ReturnType<UserService['createUser']>>;
type Authentication = import('../../src/users/authentication-service.js').AuthenticationResult<TestedUser>;
type BindingProblem = { errors: Record<string, string[]> };

async function setup(t: import('node:test').TestContext, options: Record<string, unknown> = {}) {
  const prefix = path.join(tmpdir(), 'mediamanager-http-users-');
  const root = await mkdtemp(prefix);
  const programDataPath = path.join(root, 'program');
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, runtime: Awaited<ReturnType<typeof createTestRuntime>>;
  t.after(async () => {
    try {
      if (runtime) await runtime.close();
      else await database?.close();
      await dropPostgresTestDatabase(database);
    } finally {
      assert.ok(path.resolve(root).startsWith(path.resolve(prefix)));
      await rm(root, { recursive: true });
    }
  });
  database = await createPostgresTestDatabase(null, 'http_users');
  const logDirectoryPath = path.join(programDataPath, 'log');
  runtime = await createTestRuntime({ database, logDirectoryPath, pluginOptions: { options },
    configuration: { IsStartupWizardCompleted: true, UICulture: 'en-US', CastReceiverApplications: [{ Id: 'F007D354' }] },
    serverId: '123456781234123412341234567890ab', serverName: 'Isolated Test', programDataPath, metadataPath: path.join(programDataPath, 'metadata'),
    imageOptions: { userImagePath: path.join(programDataPath, 'users') } });
  const admin = await runtime.users.createUser({ Name: 'Administrator', Password: 'admin password' });
  await runtime.users.updatePolicy(admin.Id, { ...admin.Policy, IsAdministrator: true, IsHidden: false });
  const base = `http://127.0.0.1:${runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port}`;
  function request(route: '/Users/New' | '/Users/Me', options?: UserRequestOptions): Promise<UserResponse<TestedUser>>;
  function request(route: '/Users/AuthenticateByName', options: UserRequestOptions): Promise<UserResponse<Authentication>>;
  function request(route: '/Users/Public', options?: UserRequestOptions): Promise<UserResponse<TestedUser[]>>;
  function request(route: '/Auth/Keys', options: UserRequestOptions): Promise<UserResponse<{ Items: { AppName: string; AccessToken: string }[] }>>;
  function request<Body = unknown>(route: string, options?: UserRequestOptions): Promise<UserResponse<Body>>;
  async function request(route: string, { method = 'GET', body, token, device = 'http-device', contentType = 'application/json', headers = {} }: UserRequestOptions = {}): Promise<UserResponse<unknown>> {
    if (contentType !== 'application/json' && body !== undefined) assert.equal(typeof body, 'string');
    const response = await fetch(base + route, { method, headers: { Accept: 'application/json',
      Authorization: `MediaBrowser Client="HttpTests", Device="Isolated HTTP test", DeviceId="${device}", Version="1.0"${token ? `, Token="${token}"` : ''}`,
      ...(body === undefined ? {} : { 'Content-Type': contentType }), ...headers },
    body: body === undefined ? undefined : contentType === 'application/json' ? JSON.stringify(body) : body as string });
    const text = await response.text();
    let data: unknown = text;
    try { data = JSON.parse(text); } catch {}
    return { status: response.status, headers: response.headers, data };
  }
  const login = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'Administrator', Pw: 'admin password' }, device: 'admin-device' });
  assert.equal(login.status, 200);
  return { runtime, request, admin, adminToken: login.data.AccessToken, logDirectoryPath, root };
}

async function directoryAccount(t: import('node:test').TestContext) {
  const controls: Controls = { valid: randomUUID(), accounts: [], changes: 0, unavailable: false };
  const { root, runtime, request, adminToken } = await setup(t, { fixture: controls });
  const source = await fixturePackage(root);
  await writeFile(path.join(source, 'index.js'), await readPluginEntry(new URL('../plugins/fixtures/authentication.mts', import.meta.url)));
  assert.equal((await runtime.plugins.install(source)).status, 'active');
  const elevated = { token: adminToken, device: 'admin-device' };
  const providers = () => request<{ Id: string; Name: string }[]>('/Auth/Providers', elevated);
  const catalog = await providers();
  assert.equal(catalog.status, 200);
  const providerId = 'MediaManager.Authentication.fixture.directory';
  assert.deepEqual(catalog.data, [
    { Id: AUTHENTICATION_PROVIDER, Name: 'Default' }, { Id: providerId, Name: 'Directory' },
    { Id: 'MediaManager.Authentication.fixture.other', Name: 'Unrelated' },
  ]);
  const local = randomUUID();
  const viewer = await runtime.users.createUser({ Name: 'Directory reader', Password: local });
  const login = (Pw: string, device = 'first', Username = viewer.Name) =>
    request('/Users/AuthenticateByName', { method: 'POST', device, body: { Username, Pw } });
  assert.equal((await login(local, 'local')).status, 200);
  assert.equal((await login(local, 'unknown', 'Unknown account')).status, 401);
  assert.equal(controls.accounts.length, 0);
  const bind = async (AuthenticationProviderId: string) => {
    const policy = { ...viewer.Policy, AuthenticationProviderId, LoginAttemptsBeforeLockout: 10 };
    const response = await request('/Users/' + viewer.Id + '/Policy', { method: 'POST', body: policy, ...elevated });
    assert.equal(response.status, 204);
  };
  await bind(providerId);
  return { controls, runtime, request, login, viewer, local, providers, bind, providerId };
}

test('native user policy binds only the selected directory and password changes revoke other devices', async t => {
  const { controls, runtime, request, login, viewer, local } = await directoryAccount(t);
  const stored = await runtime.users.getUser(viewer.Id);
  assert.ok(stored?.Password);
  assert.equal((await login(local)).status, 401);
  assert.equal((await runtime.users.getUser(viewer.Id))?.InvalidLoginAttemptCount, 1);
  assert.deepEqual(controls.accounts, [{ Id: nativeGuid(viewer.Id), Username: viewer.Name }]);
  assert.ok(Object.isFrozen(controls.accounts[0]));
  const original = controls.valid;
  const first = await login(original, 'first', viewer.Name.toUpperCase());
  const second = await login(original, 'second');
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const session = { token: first.data.AccessToken, device: 'first' };
  assert.equal((await request('/Auth/Providers', session)).status, 403);
  const update = (CurrentPw: string, NewPw: string) =>
    request('/Users/Password', { ...session, method: 'POST', body: { CurrentPw, NewPw } });
  const next = randomUUID();
  assert.equal((await update(local, next)).status, 403);
  assert.equal(controls.changes, 0);
  assert.equal((await update(original, 'short')).status, 400);
  assert.equal(controls.changes, 1);
  const other = { token: second.data.AccessToken, device: 'second' };
  assert.equal((await request('/Users/Me', other)).status, 200);
  assert.equal((await update(original, next)).status, 204);
  assert.equal(controls.changes, 2);
  assert.equal((await runtime.users.getUser(viewer.Id))?.Password, stored.Password);
  assert.equal((await request('/Users/Me', session)).status, 200);
  assert.equal((await request('/Users/Me', other)).status, 401);
  assert.equal((await login(original, 'third')).status, 401);
  assert.equal((await login(next, 'third')).status, 200);
  controls.unavailable = true;
  const denied = await login(next);
  assert.equal(denied.status, 503);
  assert.equal(JSON.stringify(denied.data).includes(next), false);
  assert.doesNotMatch(JSON.stringify(denied.data), /Private directory/u);
  assert.equal((await runtime.users.getUser(viewer.Id))?.InvalidLoginAttemptCount, 0);
});

test('a late authentication result cannot survive a policy rebind or disabled package', { timeout: 60000 }, async t => {
  const { controls, runtime, login, viewer, local, bind, providerId, providers } = await directoryAccount(t);
  const pause = () => controls.pause = { started: Promise.withResolvers<AbortSignal>(), release: Promise.withResolvers<void>() };
  const previous = pause(), old = login(controls.valid);
  await previous.started.promise;
  await bind(AUTHENTICATION_PROVIDER);
  previous.release.resolve();
  assert.equal((await old).status, 401);
  assert.equal((await login(local)).status, 200);
  await bind(providerId);
  const stopping = pause(), pending = login(controls.valid, 'second');
  const signal = await stopping.started.promise;
  await runtime.plugins.setEnabled('fixture', false);
  assert.ok(signal.aborted);
  assert.equal((await pending).status, 503);
  assert.deepEqual((await providers()).data, [{ Id: AUTHENTICATION_PROVIDER, Name: 'Default' }]);
  assert.equal((await login(local)).status, 401);
  assert.equal((await login(controls.valid)).status, 401);
  assert.equal((await runtime.users.getUser(viewer.Id))?.InvalidLoginAttemptCount, 0);
  delete controls.pause;
  await runtime.plugins.setEnabled('fixture', true);
  assert.equal((await login(controls.valid)).status, 200);
});

test('Jellyfin policy replacement preserves both block lists unless an account revision matches', async t => {
  const { runtime, request, adminToken } = await setup(t);
  const viewer = await runtime.users.createUser({ Name: 'Library reader' });
  const base = '/Users/' + viewer.Id;
  const elevated = { token: adminToken, device: 'admin-device' };
  const read = async () => {
    const response = await request<TestedUser>(base, elevated);
    assert.equal(response.status, 200);
    const tag = response.headers.get('etag');
    assert.ok(tag);
    return { policy: response.data.Policy, tag };
  };
  const write = (body: Record<string, unknown>, tag?: string) => request(base + '/Policy',
    { ...elevated, method: 'POST', body, headers: tag ? { 'If-Match': tag } : {} });
  const folder = '11111111111111111111111111111111', channel = '22222222222222222222222222222222';
  const original = await read();
  const lists = { BlockedMediaFolders: [folder], BlockedChannels: [channel] };
  assert.equal((await write({ ...original.policy, ...lists, MaxActiveSessions: 2 })).status, 204);
  const unchanged = await read();
  assert.equal(unchanged.policy.MaxActiveSessions, 2);
  assert.deepEqual(unchanged.policy.BlockedMediaFolders, []);
  assert.deepEqual(unchanged.policy.BlockedChannels, []);
  assert.equal((await write({ ...unchanged.policy, ...lists }, 'W/' + unchanged.tag)).status, 412);
  assert.equal((await write({ ...unchanged.policy, ...lists }, unchanged.tag)).status, 204);
  const restricted = await read();
  assert.deepEqual(restricted.policy.BlockedMediaFolders, [folder]);
  assert.deepEqual(restricted.policy.BlockedChannels, [channel]);
  for (const tag of [undefined, '*']) {
    const limit = tag ? 4 : 3;
    assert.equal((await write({ ...restricted.policy, MaxActiveSessions: limit,
      BlockedMediaFolders: [], BlockedChannels: null }, tag)).status, 204);
    const current = await read();
    assert.equal(current.policy.MaxActiveSessions, limit);
    assert.deepEqual(current.policy.BlockedMediaFolders, [folder]);
    assert.deepEqual(current.policy.BlockedChannels, [channel]);
  }
});

test('administrator edits round trip stored permissions and reject stale account documents', async t => {
  const { runtime, request, adminToken } = await setup(t);
  const created = await runtime.users.createUser({ Name: 'Viewer' });
  const login = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: created.Name, Pw: '' } });
  assert.equal(login.status, 200);
  const base = '/Users/' + created.Id;
  const reader = { token: login.data.AccessToken }, elevated = { token: adminToken, device: 'admin-device' };
  const read = async () => {
    const result = await request<TestedUser>(base, elevated);
    assert.equal(result.status, 200);
    const tag = result.headers.get('etag');
    assert.ok(tag);
    return { ...result.data, tag };
  };
  assert.equal((await request(base)).status, 401);
  const before = await read();
  assert.equal((await request(base, { ...elevated, headers: { 'If-None-Match': before.tag } })).status, 304);
  const folder = '11111111111111111111111111111111', channel = '22222222222222222222222222222222';
  const policy = { ...before.Policy, EnableLyricManagement: true, BlockedMediaFolders: [folder], BlockedChannels: [channel] };
  const save = (part: 'Policy' | 'Configuration', tag: string, body: Record<string, unknown>) =>
    request(base + '/' + part, { ...elevated, method: 'POST', headers: { 'If-Match': tag }, body });
  assert.equal((await save('Policy', 'invalid', policy)).status, 400);
  assert.equal((await save('Policy', before.tag, policy)).status, 204);
  const changed = await read();
  assert.equal(changed.Policy.EnableLyricManagement, true);
  assert.deepEqual(changed.Policy.BlockedMediaFolders, [folder]);
  assert.deepEqual(changed.Policy.BlockedChannels, [channel]);
  assert.notEqual(changed.tag, before.tag);
  const ordinary = await request<TestedUser>(base, reader);
  assert.equal(ordinary.status, 200);
  const personalTag = ordinary.headers.get('etag');
  assert.ok(personalTag);
  assert.notEqual(personalTag, changed.tag);
  assert.equal((await request(base, { ...reader, headers: { 'If-None-Match': personalTag } })).status, 304);
  assert.deepEqual(Object.keys(ordinary.data).sort(), Object.keys(before).filter(key => key !== 'tag').sort());
  assert.equal(ordinary.data.Policy.EnableLyricManagement, false);
  const self = await request('/Users/Me', reader);
  assert.equal(self.status, 200);
  assert.equal(self.data.Id, created.Id);
  assert.equal(self.data.Policy.EnableLyricManagement, true);
  assert.equal(self.data.Policy.IsAdministrator, false);
  assert.equal(self.headers.get('etag'), null);
  assert.equal((await request(base + '/Policy', { ...reader, method: 'POST', headers: { 'If-Match': changed.tag }, body: policy })).status, 403);
  assert.equal((await save('Policy', before.tag, { ...before.Policy })).status, 412);
  const settings = { ...before.Configuration, AudioLanguagePreference: 'fra' };
  assert.equal((await save('Configuration', before.tag, settings)).status, 412);
  assert.equal((await save('Configuration', changed.tag, settings)).status, 204);
  assert.equal((await read()).Configuration.AudioLanguagePreference, 'fra');
  const updated = await read();
  const simultaneous = await Promise.all(['eng', 'ita'].map(language => save('Configuration',
    updated.tag, { ...updated.Configuration, AudioLanguagePreference: language })));
  assert.deepEqual(simultaneous.map(result => result.status).sort(), [204, 412]);
  assert.equal((await read()).Configuration.AudioLanguagePreference, simultaneous[0]!.status === 204 ? 'eng' : 'ita');
  const current = await read();
  const writes = await Promise.all([1, 2].map(limit => save('Policy', current.tag,
    { ...current.Policy, MaxActiveSessions: limit, BlockedMediaFolders: [], BlockedChannels: [] })));
  assert.deepEqual(writes.map(result => result.status).sort(), [204, 412]);
  const latest = await read();
  assert.equal(latest.Policy.EnableLyricManagement, true);
  assert.deepEqual(latest.Policy.BlockedMediaFolders, []);
  assert.deepEqual(latest.Policy.BlockedChannels, []);
  const rename = (snapshot: typeof before, Name: string) =>
    request(base, { ...elevated, method: 'POST', headers: { 'If-Match': snapshot.tag },
      body: { Id: snapshot.Id, Name, Configuration: snapshot.Configuration, Policy: snapshot.Policy } });
  assert.equal((await rename(updated, 'Stale name')).status, 412);
  assert.equal((await read()).Name, created.Name);
  assert.equal((await rename(latest, 'Renamed')).status, 204);
  assert.equal((await rename(latest, 'Other name')).status, 412);
  const renamed = await read();
  assert.equal(renamed.Name, 'Renamed');
  assert.deepEqual(renamed.Configuration, latest.Configuration);
  assert.deepEqual(renamed.Policy, latest.Policy);
  assert.equal((await save('Policy', latest.tag, { ...latest.Policy })).status, 412);
  assert.equal((await save('Policy', renamed.tag, { ...renamed.Policy, EnableLyricManagement: false })).status, 204);
  const revoked = await request('/Users/Me', reader);
  assert.equal(revoked.status, 200);
  assert.equal(revoked.data.Policy.EnableLyricManagement, false);
});

test('a viewer can review their own picture without acquiring a revision for another user', async t => {
  const { runtime, request, admin } = await setup(t);
  const viewer = await runtime.users.createUser({ Name: 'Picture owner' });
  const login = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: viewer.Name, Pw: '' } });
  assert.equal(login.status, 200);
  const reader = { token: login.data.AccessToken };
  const account = '/Users/' + viewer.Id, image = account + '/Images/Primary';
  const review = async () => {
    const response = await request<TestedUser>(account, reader);
    assert.equal(response.status, 200);
    const tag = response.headers.get('etag');
    assert.ok(tag);
    assert.equal(response.headers.get('cache-control'), 'private, no-cache');
    return { tag, image: response.data.PrimaryImageTag };
  };
  const before = await review();
  assert.ok(!before.image);
  assert.equal((await request('/Users/' + admin.Id, reader)).headers.get('etag'), null);
  const body = (await readFile(new URL('../images/fixtures/processor/single.png', import.meta.url))).toString('base64');
  const upload = { ...reader, method: 'POST', contentType: 'image/png', body, headers: { 'If-Match': before.tag } };
  assert.equal((await request(image, upload)).status, 204);
  assert.equal((await request(image, upload)).status, 412);
  const added = await review();
  assert.ok(added.image);
  assert.notEqual(added.tag, before.tag);
  const remove = (tag: string) => request(image, { ...reader, method: 'DELETE', headers: { 'If-Match': tag } });
  assert.equal((await remove(before.tag)).status, 412);
  assert.equal((await remove(added.tag)).status, 204);
  assert.ok(!(await review()).image);
});

test('profile image writes honor the reviewed user on both Jellyfin routes', async t => {
  const { runtime, request, adminToken } = await setup(t);
  const viewer = await runtime.users.createUser({ Name: 'Profile owner' });
  const account = '/Users/' + viewer.Id, legacy = account + '/Images/Primary';
  const image = '/UserImage?userId=' + viewer.Id;
  const elevated = { token: adminToken, device: 'admin-device' };
  const review = async () => {
    const response = await request<TestedUser>(account, elevated);
    assert.equal(response.status, 200);
    const tag = response.headers.get('etag');
    assert.ok(tag);
    return { tag, image: response.data.PrimaryImageTag, user: response.data };
  };
  const body = (await readFile(new URL('../images/fixtures/processor/single.png', import.meta.url))).toString('base64');
  const upload = (path: string, tag: string) => request(path, { ...elevated, method: 'POST',
    body, contentType: 'image/png', headers: { 'If-Match': tag } });
  const remove = (path: string, tag: string) => request(path, { ...elevated, method: 'DELETE', headers: { 'If-Match': tag } });
  const initial = await review();
  assert.ok(!initial.image);
  const attempts = await Promise.all([upload(legacy, initial.tag), upload(image, initial.tag)]);
  assert.deepEqual(attempts.map(row => row.status).sort(), [204, 412]);
  const added = await review();
  assert.ok(added.image);
  assert.notEqual(added.tag, initial.tag);
  assert.equal((await remove(image, initial.tag)).status, 412);
  assert.equal((await request(legacy, elevated)).status, 200);
  await runtime.users.updatePolicy(viewer.Id, { ...added.user.Policy, MaxActiveSessions: 3 });
  assert.equal((await upload(image, added.tag)).status, 412);
  assert.equal((await remove(legacy, added.tag)).status, 412);
  const changed = await review();
  assert.equal(changed.image, added.image);
  assert.equal((await upload(legacy, changed.tag)).status, 204);
  const replacement = await review();
  assert.ok(replacement.image);
  assert.notEqual(replacement.image, added.image);
  assert.equal((await remove(image, replacement.tag)).status, 204);
  assert.ok(!(await review()).image);
  assert.equal((await request(legacy, elevated)).status, 404);
  assert.equal((await remove(legacy, replacement.tag)).status, 412);
});

test('Emby previews and deletes only authorized playlists, profile images and artwork', async t => {
  const { runtime, request, admin, adminToken } = await setup(t);
  const owner = await runtime.users.createUser({ Name: 'Owner', Password: 'password' });
  const login = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'Owner', Pw: 'password' } });
  assert.equal(login.status, 200);
  const user = { token: login.data.AccessToken }, elevated = { token: adminToken, device: 'admin-device' };
  const administrator = requireFixture(await runtime.users.getUser(admin.Id), 'administrator');
  const movie = nativeGuid('21212121212121212121212121212121');
  await runtime.store.transaction(db => db.insert('BaseItems', postgresTestRow('BaseItems', {
    Id: movie, Name: 'Keep', Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Path: 'Z:\\Media\\Keep.mkv',
    MediaType: 'Video', IsMovie: true, Data: '{}',
  })));
  const playlist = await runtime.playlists!.create({ name: 'Temporary', ids: [movie], user: administrator, isPublic: true });
  assert.equal((await runtime.playlists!.get(playlist.Id, { user: administrator })).ItemIds.length, 1);
  const item = '/emby/Items/' + playlist.Id, remove = '/emby/Items/Delete?Ids=' + playlist.Id;
  assert.equal((await request(item + '/DeleteInfo', user)).status, 401);
  assert.equal((await request(item + '/Delete', { ...user, method: 'POST' })).status, 401);
  assert.equal((await request(remove, { ...user, method: 'POST' })).status, 401);
  const preview = await request(item + '/DeleteInfo', elevated);
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.data, { Paths: [] });
  const picture = (await readFile(new URL('../images/fixtures/processor/single.png', import.meta.url))).toString('base64');
  const profile = '/emby/Users/' + owner.Id + '/Images/Primary';
  const poster = item + '/Images/Primary';
  for (const [url, auth] of [[profile, user], [poster, elevated]] as const) {
    assert.equal((await request(url, { ...auth, method: 'POST', body: picture, contentType: 'image/png' })).status, 204, url);
    assert.equal((await request(url, auth)).status, 200, url);
    assert.equal((await request(url + '/Delete', { ...auth, method: 'POST' })).status, 204, url);
    assert.equal((await request(url, auth)).status, 404, url);
  }
  assert.equal((await request(poster + '/0/Delete', { ...user, method: 'POST' })).status, 403);
  assert.equal((await request('/emby/Users/' + admin.Id + '/Images/Primary/Delete', { ...user, method: 'POST' })).status, 403);
  assert.equal((await request(remove, { ...elevated, method: 'POST' })).status, 204);
  assert.equal((await request(item + '/DeleteInfo', elevated)).status, 404);
  const second = await runtime.playlists!.create({ name: 'Only this list', ids: [movie], user: administrator, isPublic: true });
  const path = '/emby/Items/' + second.Id;
  assert.deepEqual((await request(path + '/DeleteInfo', elevated)).data, { Paths: [] });
  assert.equal((await request(path + '/Delete?Ids=' + movie, { ...elevated, method: 'POST' })).status, 204);
  assert.equal((await request(path + '/Delete', { ...elevated, method: 'POST' })).status, 404);
  await assert.rejects(runtime.playlists!.get(second.Id, { user: administrator }), error => failureProperty(error, 'status') === 404);
  await assert.rejects(runtime.playlists!.get(playlist.Id, { user: administrator }), error => failureProperty(error, 'status') === 404);
  assert.ok(await runtime.library.itemCreation!.getItemById(movie));
});

test('HTTP user deletion revokes tokens, transfers ownership and preserves the removed private Playlist source', async t => {
  const { runtime, request, admin, adminToken } = await setup(t);
  assert.ok(runtime.metadata); assert.ok(runtime.library.itemCreation); assert.ok(runtime.library.itemDeletion);
  assert.equal(typeof runtime.probe?.refresh, 'function', 'The configured storage exposes the probe service.');
  assert.equal(runtime.libraryScanner?.capabilities.completeLibraryScan, true);
  const victim = await runtime.users.createUser({ Name: 'PlaylistOwner', Password: 'owner password' });
  const victimRecord = await runtime.users.getUser(victim.Id);
  const administrator = requireFixture(await runtime.users.getUser(admin.Id), 'persisted test user');
  const login = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'PlaylistOwner', Pw: 'owner password' } });
  assert.equal(login.status, 200);
  const shared = await runtime.playlists!.create({ name: 'Transfer on delete', user: victimRecord, isPublic: false,
    users: [{ UserId: administrator.Id, CanEdit: true }] });
  const privateItem = await runtime.playlists!.create({ name: 'Remove on delete', user: victimRecord, isPublic: false });
  const publicItem = await runtime.playlists!.create({ name: 'Keep on delete', user: victimRecord, isPublic: true });
  const privateEntity = await runtime.library.itemCreation.getItemById(privateItem.Id);
  const privateSource = path.join(privateEntity!.Path!, 'playlist.xml'), privateBytes = await readFile(privateSource);
  assert.equal((await request(`/Users/${victim.Id}`, { method: 'DELETE', token: adminToken })).status, 204);
  assert.equal(await runtime.users.getUser(victim.Id), null);
  assert.equal((await request('/Users/Me', { token: login.data.AccessToken })).status, 401);
  assert.deepEqual(await runtime.playlists!.get(shared.Id, { user: administrator }), { Shares: [], OpenAccess: false, ItemIds: [] });
  await assert.rejects(runtime.playlists!.get(privateItem.Id, { user: administrator }), error => failureProperty(error, 'status') === 404);
  assert.deepEqual(await readFile(privateSource), privateBytes, 'RemovePlaylistsAsync uses DeleteFileLocation=false.');
  assert.equal((await runtime.playlists!.get(publicItem.Id, { user: administrator })).OpenAccess, true);
  assert.equal((await request(`/Users/${victim.Id}`, { method: 'DELETE', token: adminToken })).status, 404);
});

test('HTTP user deletion stops after token revocation if playlist persistence fails', async t => {
  const { runtime, request, adminToken } = await setup(t);
  const victim = await runtime.users.createUser({ Name: 'FailedPlaylistOwner', Password: 'owner password' });
  const login = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'FailedPlaylistOwner', Pw: 'owner password' } });
  const original = runtime.playlists!.removeForDeletedUser.bind(runtime.playlists);
  runtime.playlists!.removeForDeletedUser = async () => { throw new Error('injected playlist failure'); };
  try { assert.equal((await request(`/Users/${victim.Id}`, { method: 'DELETE', token: adminToken })).status, 500); }
  finally { runtime.playlists!.removeForDeletedUser = original; }
  assert.ok(await runtime.users.getUser(victim.Id));
  assert.equal((await request('/Users/Me', { token: login.data.AccessToken })).status, 401,
    'The native controller commits token revocation before playlist cleanup.');
});

test('rejecting deletion of the last user or administrator preserves their tokens and playlists', async t => {
  const { runtime, request, admin, adminToken } = await setup(t);
  const owner = await runtime.users.getUser(admin.Id);
  const privateItem = await runtime.playlists!.create({ name: 'Private', user: owner, isPublic: false });
  const remove = () => request(`/Users/${admin.Id}`, { method: 'DELETE', token: adminToken });
  assert.equal((await remove()).status, 500);
  assert.equal((await request('/Users/Me', { token: adminToken })).status, 200);
  assert.equal((await runtime.playlists!.get(privateItem.Id, { user: owner })).OpenAccess, false);

  const reader = await runtime.users.createUser({ Name: 'Reader' });
  const shared = await runtime.playlists!.create({ name: 'Shared', user: owner, isPublic: false,
    users: [{ UserId: reader.Id, CanEdit: true }] });
  const original = await runtime.playlists!.get(shared.Id, { user: owner });
  assert.equal((await remove()).status, 400);
  assert.equal((await request('/Users/Me', { token: adminToken })).status, 200);
  assert.equal((await runtime.playlists!.get(privateItem.Id, { user: owner })).OpenAccess, false);
  assert.deepEqual(await runtime.playlists!.get(shared.Id, { user: owner }), original);
});

test('overlapping administrator deletion and demotion keep the surviving administrator across database connections', {
  timeout: 60000,
}, async t => {
  const { runtime, request, admin, adminToken } = await setup(t);
  const other = await runtime.users.createUser({ Name: 'OtherAdministrator' });
  await runtime.users.updatePolicy(other.Id, { ...other.Policy, IsAdministrator: true });
  const peer = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema: runtime.store.database.schemaName });
  const peerStore = new DomainStore<PostgresDatabase>(peer);
  const peerUsers = new UserService({ store: peerStore, serverId: runtime.serverId });
  const cleanupEntered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), policyStarted = Promise.withResolvers<void>();
  const cleanup = runtime.playlists!.removeForDeletedUser.bind(runtime.playlists);
  runtime.playlists!.removeForDeletedUser = async user => {
    cleanupEntered.resolve();
    await resume.promise;
    return cleanup(user);
  };
  const query = peer.client.query.bind(peer.client);
  peer.client.query = <Row extends object>(...args: PostgresQueryArguments) => {
    if (typeof args[0] === 'string' && args[0].includes('pg_advisory_xact_lock')) policyStarted.resolve();
    return query<Row>(...args);
  };
  let deleting: ReturnType<typeof request> | undefined, demoting;
  try {
    deleting = request(`/Users/${other.Id}`, { method: 'DELETE', token: adminToken });
    assert.equal(await Promise.race([cleanupEntered.promise.then(() => true), deleting.then(() => false)]), true);
    demoting = peerUsers.updatePolicy(admin.Id, { ...admin.Policy, IsAdministrator: false }).then(() => 204, error => error.status);
    await Promise.race([policyStarted.promise, demoting]);
    resume.resolve();
    assert.equal((await deleting).status, 204);
    assert.equal(await demoting, 403);
    assert.equal((await request('/Users/Me', { token: adminToken })).data.Policy.IsAdministrator, true);
  } finally {
    resume.resolve();
    await Promise.allSettled([deleting, demoting]);
    runtime.playlists!.removeForDeletedUser = cleanup;
    await peerStore.close();
  }
});

test('HTTP user creation, public listing, configuration and rename use persisted native users', async t => {
  const { runtime, request, adminToken } = await setup(t);
  assert.equal((await request('/Users')).status, 401);
  const created = await request('/Users/New', { method: 'POST', token: adminToken, body: { name: 'Reader', password: 'reader password' } });
  assert.equal(created.status, 200);
  assert.equal(created.data.Name, 'Reader');
  assert.equal(created.data.Policy.IsAdministrator, false);
  assert.equal((await request('/Users/Public')).data.length, 1);
  const id = created.data.Id;
  const login = await request('/Users/AuthenticateByName', { method: 'POST', contentType: 'application/x-www-form-urlencoded', body: 'username=Reader&pw=reader+password', device: 'reader-device' });
  assert.equal(login.status, 200);
  const token = login.data.AccessToken;
  assert.equal((await request(`/Users/${id}/Configuration`, { method: 'POST', token, body: { subtitleMode: 'Always', audioLanguagePreference: 'zho' } })).status, 204);
  const current = await request('/Users/Me', { token });
  assert.equal(current.data.Configuration.SubtitleMode, 'Always');
  assert.equal(current.data.Configuration.AudioLanguagePreference, 'zho');
  assert.equal((await request('/Users', { method: 'POST', token, body: { Name: 'Renamed', Policy: null, Configuration: { RememberAudioSelections: false } } })).status, 204);
  const persisted = requireFixture(await runtime.users.getUser(id), 'persisted test user');
  assert.equal(persisted.Username, 'Renamed');
  assert.equal(persisted.NormalizedUsername, 'RENAMED');
  assert.equal(persisted.SubtitleMode, 0);
  assert.equal(persisted.RememberAudioSelections, false);
  assert.equal((await request('/Users?isHidden=invalid', { token })).status, 400);
  assert.equal((await request('/Users/not-a-guid', { token })).status, 400);
});

test('Emby language order and accessible subtitles survive partial edits without extending the Jellyfin enum', async t => {
  const { request, runtime, adminToken } = await setup(t);
  const user = await runtime.users.createUser({ Name: 'Accessibility', Password: 'first + secret' });
  const credentials = { Username: 'Accessibility', Pw: 'first + secret' };
  const token = (await request('/Users/AuthenticateByName', { method: 'POST', body: credentials })).data.AccessToken;
  const path = '/emby/Users/' + user.Id;
  const partial = path + '/Configuration/Partial';
  const native = '/Users/' + user.Id + '/Configuration';
  const post = (route: string, body: Record<string, unknown>) => request(route, { method: 'POST', token, body });
  const get = async (target: string) => {
    const response = await request<{ Configuration: Record<string, unknown> }>(target, { token });
    assert.equal(response.status, 200);
    return response.data.Configuration;
  };
  const config = {
    AudioLanguagePreference: 'fr,pt-br,es', SubtitleLanguagePreference: 'zh-cn,pt,es',
    SubtitleMode: 'HearingImpaired', ShowSubtitlesOnSkipBack: true, PlayDefaultAudioTrack: false,
  };
  const check = async () => {
    for (const route of [path, '/emby/Users/Me']) {
      const current = await get(route);
      for (const [key, value] of Object.entries(config)) assert.equal(current[key], value, key);
    }
    const common = await get('/Users/Me');
    assert.equal(common.AudioLanguagePreference, 'fr');
    assert.equal(common.SubtitleLanguagePreference, 'zh-cn');
    assert.equal(common.SubtitleMode, 'Always');
    assert.ok(!Object.hasOwn(common, 'ShowSubtitlesOnSkipBack'));
    assert.equal((await runtime.users.getUser(user.Id))?.playbackPreferences, undefined);
    assert.deepEqual((await runtime.users.getUser(user.Id, { embyPlayback: true }))?.playbackPreferences, {
      audioLanguages: ['fr', 'pt-br', 'es'], subtitleLanguages: ['zh-cn', 'pt', 'es'], hearingImpaired: true,
      showSubtitlesOnSkipBack: true,
    });
  };
  assert.equal((await post(native, config)).status, 400);
  assert.equal((await post(partial, config)).status, 204);
  await check();
  for (const invalid of [{ ShowSubtitlesOnSkipBack: 'true' }, { SubtitleMode: 'Invalid' }]) {
    assert.equal((await post(partial, { AudioLanguagePreference: 'es', ...invalid })).status, 400);
    await check();
  }
  assert.equal((await post(partial, { ResumeRewindSeconds: 30 })).status, 204);
  assert.equal((await post(native, { ...await get('/Users/Me'), EnableNextEpisodeAutoPlay: true })).status, 204);
  await check();
  const fromAdmin = await request<{ Configuration: Record<string, unknown> }[]>('/emby/Users', { token: adminToken });
  assert.equal(fromAdmin.status, 200);
  const rows = fromAdmin.data.map(row => row.Configuration);
  assert.equal(rows.filter(row => row.ShowSubtitlesOnSkipBack === true).length, 1);
  assert.equal(rows.filter(row => row.SubtitleMode === 'HearingImpaired').length, 1);
  assert.equal((await post(native, { AudioLanguagePreference: 'it', SubtitleLanguagePreference: 'de', SubtitleMode: 'None' })).status, 204);
  assert.equal((await post(native, { AudioLanguagePreference: 'fr', SubtitleLanguagePreference: 'zh-cn', SubtitleMode: 'Always' })).status, 204);
  const reset = await get(path);
  assert.equal(reset.SubtitleMode, 'Always');
  assert.equal(reset.AudioLanguagePreference, 'fr');
  assert.equal(reset.SubtitleLanguagePreference, 'zh-cn');
  assert.equal(reset.ShowSubtitlesOnSkipBack, true);
  assert.equal((await post(path + '/Configuration', config)).status, 204);
  await check();
  assert.equal((await post(partial, { ShowSubtitlesOnSkipBack: false, SubtitleMode: 'Always',
    SubtitleLanguagePreference: 'zh-cn', AudioLanguagePreference: 'fr' })).status, 204);
  const cleared = await get(path);
  assert.equal(cleared.ShowSubtitlesOnSkipBack, false);
  assert.equal((await runtime.users.getUser(user.Id, { embyPlayback: true }))?.playbackPreferences?.showSubtitlesOnSkipBack, false);
  assert.equal((await runtime.users.getUser(user.Id))?.playbackPreferences, undefined);
  assert.equal(cleared.SubtitleMode, 'Always');
  assert.equal(cleared.SubtitleLanguagePreference, 'zh-cn');
  assert.equal(cleared.AudioLanguagePreference, 'fr');
});

test('Emby user patches preserve omitted fields and password forms keep the original authority checks', async t => {
  const { request, runtime, admin } = await setup(t);
  const user = await runtime.users.createUser({ Name: 'Preferences', Password: 'first + secret' });
  const signIn = (Pw: string) => request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'Preferences', Pw } });
  const token = (await signIn('first + secret')).data.AccessToken;
  const path = `/emby/Users/${user.Id}`;
  const post = (route: string, body: Record<string, unknown>) => request(route, { method: 'POST', token, body });
  const patch = path + '/Configuration/Partial';
  type Preferences = { Configuration: { IntroSkipMode: string; ResumeRewindSeconds: number; EnableNextEpisodeAutoPlay: boolean } };
  const preferences = async () => (await request<Preferences>('/emby/Users/Me', { token })).data.Configuration;
  assert.equal((await preferences()).IntroSkipMode, 'None');
  assert.equal((await preferences()).ResumeRewindSeconds, 0);
  assert.equal((await post(patch, { ResumeRewindSeconds: '15', EnableNextEpisodeAutoPlay: true })).status, 204);
  assert.equal((await post(patch, { IntroSkipMode: 'ShowButton' })).status, 204);
  for (const invalid of [{ ResumeRewindSeconds: -1 }, { IntroSkipMode: 'invalid' }, { Unsupported: true }]) {
    assert.equal((await post(patch, { EnableNextEpisodeAutoPlay: false, ...invalid })).status, 400);
  }
  assert.equal((await preferences()).EnableNextEpisodeAutoPlay, true);
  assert.equal((await post(path + '/Configuration', { AudioLanguagePreference: 'pt-br', SubtitleLanguagePreference: 'zh-cn',
    SubtitleMode: 'Always', OrderedViews: ['1'.repeat(32)] })).status, 204);
  assert.equal((await post(patch, { RememberSubtitleSelections: false })).status, 204);
  assert.equal((await post(patch, { EnableNextEpisodeAutoPlay: false })).status, 204);
  const current = (await request('/Users/Me', { token })).data.Configuration;
  assert.ok(!Object.hasOwn(current, 'IntroSkipMode'));
  const saved = (await request<Preferences>(path, { token })).data.Configuration;
  assert.equal(saved.IntroSkipMode, 'ShowButton');
  assert.equal(saved.ResumeRewindSeconds, 15);
  assert.equal(current.RememberSubtitleSelections, false);
  assert.equal(current.EnableNextEpisodeAutoPlay, false);
  assert.equal(current.AudioLanguagePreference, 'pt-br');
  assert.equal(current.SubtitleLanguagePreference, 'zh-cn');
  assert.equal(current.SubtitleMode, 'Always');
  assert.equal(current.OrderedViews.length, 1);
  assert.equal((await post(patch, { OrderedViews: [], AudioLanguagePreference: null })).status, 204);
  assert.deepEqual((await request('/Users/Me', { token })).data.Configuration.OrderedViews, []);
  assert.equal((await post(patch, { OrderedViews: ['123'] })).status, 400);
  assert.equal((await post(`/emby/Users/${admin.Id}/Configuration/Partial`, { SubtitleMode: 'None' })).status, 403);
  const change = (route: string, CurrentPw: string) => request(route, { method: 'POST', token,
    body: new URLSearchParams({ CurrentPw, NewPw: 'next & secret' }).toString(), contentType: 'application/x-www-form-urlencoded; charset=UTF-8' });
  assert.equal((await change(`/Users/${user.Id}/Password`, 'first + secret')).status, 415);
  assert.equal((await change(path + '/Password', 'incorrect')).status, 403);
  assert.equal((await change(path + '/Password', 'first + secret')).status, 204);
  assert.equal((await signIn('next & secret')).status, 200);
});

test('Emby reports effective subtitle operations without persisting elevation or granting native uploads', async t => {
  const { runtime, request, adminToken } = await setup(t);
  const reader = await runtime.users.createUser({ Name: 'CaptionReader' });
  const path = '/Users/' + reader.Id;
  type Policy = TestedUser['Policy'] & { EnableSubtitleDownloading?: boolean };
  const read = async (prefix = '/emby') => (await request<{ Policy: Policy }>(prefix + path, { token: adminToken })).data.Policy;
  const save = async (body: object, prefix = '/emby') =>
    (await request(prefix + path + '/Policy', { method: 'POST', token: adminToken, body: { ...body } })).status;
  const rights = (policy: Policy) => [policy.EnableSubtitleDownloading, policy.EnableSubtitleManagement];
  assert.deepEqual(rights(await read()), [false, false]);
  assert.equal(await save({ ...await read(), EnableSubtitleDownloading: 'true' }), 400);
  assert.equal(await save({ ...reader.Policy, EnableSubtitleManagement: true }), 400);
  assert.equal(await save({ ...await read(), EnableSubtitleDownloading: true }), 204);
  assert.deepEqual(rights(await read()), [true, false]);
  const login = await request<Authentication>('/emby/Users/AuthenticateByName', {
    method: 'POST', body: { Username: reader.Name, Pw: '' }, device: 'subtitles',
  });
  assert.equal(login.status, 200);
  assert.deepEqual(rights(login.data.User.Policy), [true, false]);
  const session = { token: login.data.AccessToken, device: 'subtitles' };
  const me = async () => (await request<{ Policy: Policy }>('/emby/Users/Me', session)).data.Policy;
  assert.deepEqual(rights(await me()), [true, false]);
  assert.deepEqual(rights((await request('/Users/Me', session)).data.Policy), [undefined, false]);
  // A missing film reaches the catalog only when the operation is allowed.
  const missing = randomUUID().replaceAll('-', '');
  const access = async (prefix: string) => {
    const remote = prefix + '/Items/' + missing + '/RemoteSearch/Subtitles/';
    const subtitle = prefix + '/Videos/' + missing + '/Subtitles';
    const send = async (url: string, method = 'GET', body?: Record<string, unknown>) =>
      (await request(url, { ...session, method, body })).status;
    return [await send(remote + 'en'), await send(remote + 'missing', 'POST'),
      await send(subtitle, 'POST', { Language: 'en', Format: 'srt', Data: 'YQ==' }),
      await send(subtitle + '/1', 'DELETE'), await send(subtitle + '/1/Delete', 'POST')];
  };
  const denied = [403, 403, 403, 403, 403];
  assert.deepEqual(await access('/emby'), [404, 404, 403, 403, 403]);
  assert.deepEqual(await access(''), denied);
  assert.equal((await request('/emby' + path + '/Policy', { ...session, method: 'POST',
    body: { ...await me(), EnableSubtitleManagement: true } })).status, 403);
  assert.equal(await save({ ...await read(), EnableSubtitleDownloading: false, EnableSubtitleManagement: true }), 204);
  assert.deepEqual(rights(await me()), [false, true]);
  assert.deepEqual(await access('/emby'), [403, 403, 403, 404, 404]);
  assert.deepEqual(await access(''), denied);
  assert.equal(await save({ ...await read(), EnableSubtitleManagement: false }), 204);
  assert.deepEqual(await access('/emby'), denied);
  assert.deepEqual(rights(await read('')), [undefined, false]);
  assert.equal(await save({ ...reader.Policy, EnableSubtitleManagement: true }, ''), 204);
  const editor = await read();
  assert.deepEqual(rights(editor), [true, false]);
  const legacy = { ...editor };
  delete legacy.EnableSubtitleDownloading;
  assert.equal(await save(legacy), 204);
  assert.deepEqual(rights(await read('')), [undefined, true]);
  assert.equal(await save({ ...editor, EnableContentDownloading: false }), 204);
  assert.deepEqual(rights(await read('')), [undefined, true]);
  assert.equal(await save({ ...editor, EnableSubtitleDownloading: false }), 204);
  assert.deepEqual(rights(await read('')), [undefined, false]);
  for (const includeDownload of [true, false]) {
    assert.equal(await save({ ...reader.Policy, IsAdministrator: true }, ''), 204);
    const elevated = await read();
    assert.deepEqual(rights(elevated), [true, true]);
    const demote = { ...elevated, IsAdministrator: false };
    if (!includeDownload) delete demote.EnableSubtitleDownloading;
    assert.equal(await save(demote), 204);
    assert.deepEqual(rights(await read('')), [undefined, false]);
    assert.deepEqual(rights(await read()), [false, false]);
  }
});

test('only an elevated review can change the stored Emby grants through native account management', async t => {
  const { runtime, request, adminToken } = await setup(t);
  const user = await runtime.users.createUser({ Name: 'Reviewed delegate' });
  const path = '/Users/' + user.Id, query = '?includeSubtitlePermissions=true';
  const admin = { token: adminToken, device: 'admin-device' };
  type Policy = TestedUser['Policy'] & { EnableEmbySubtitleDownloading?: boolean; EnableEmbySubtitleDeletion?: boolean;
    EnableSubtitleDownloading?: boolean };
  const read = async (target = path + query, credentials = admin) => {
    const result = await request<{ Policy: Policy }>(target, credentials);
    assert.equal(result.status, 200);
    return { policy: result.data.Policy, tag: result.headers.get('etag')! };
  };
  const stored = ({ policy }: { policy: Policy }) =>
    [policy.EnableEmbySubtitleDownloading, policy.EnableEmbySubtitleDeletion, policy.EnableSubtitleManagement];
  const save = async (body: object, tag?: string, target = path + '/Policy' + query) =>
    (await request(target, { ...admin, method: 'POST', headers: tag ? { 'If-Match': tag } : {}, body: { ...body } })).status;
  const login = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: user.Name, Pw: '' } });
  const viewer = { token: login.data.AccessToken, device: 'http-device' };
  const plain = await read(path), before = await read();
  assert.deepEqual(stored(plain), [undefined, undefined, false]);
  assert.deepEqual(stored(before), [false, false, false]);
  assert.notEqual(before.tag, plain.tag);
  const both = { ...before.policy, EnableEmbySubtitleDeletion: true, EnableEmbySubtitleDownloading: true };
  assert.equal(await save(both), 428);
  assert.equal(await save(both, '*'), 428);
  assert.equal(await save(both, plain.tag), 412);
  assert.equal(await save({ ...both, EnableEmbySubtitleDownloading: 'true' }, before.tag), 400);
  assert.equal(await save({ ...both, EnableEmbySubtitleDeletion: undefined }, before.tag), 400);
  assert.equal(await save(both, undefined, path + '/Policy'), 204);
  assert.deepEqual(stored(await read()), [false, false, false]);
  assert.equal(await save(both, (await read()).tag), 204);
  assert.deepEqual(stored(await read()), [true, true, false]);
  assert.deepEqual(stored(await read(path + query, viewer)), [undefined, undefined, false]);
  assert.deepEqual(stored(await read(path)), [undefined, undefined, false]);
  const linked = await read('/emby' + path + query);
  assert.deepEqual(stored(linked), [undefined, undefined, true]);
  assert.equal(linked.policy.EnableSubtitleDownloading, true);
  const stale = await read();
  assert.equal(await save({ ...linked.policy, EnableSubtitleManagement: false }, undefined, '/emby' + path + '/Policy'), 204);
  assert.equal(await save(both, stale.tag), 412);
  assert.deepEqual(stored(await read()), [true, false, false]);
  // An unrelated edit through the linked API must preserve an independent download grant.
  assert.equal(await save({ ...both, EnableSubtitleManagement: true }, (await read()).tag), 204);
  assert.equal(await save((await read('/emby' + path)).policy, undefined, '/emby' + path + '/Policy'), 204);
  assert.deepEqual(stored(await read()), [true, true, true]);
  assert.equal(await save(before.policy, (await read()).tag), 204);
  assert.deepEqual(stored(await read()), [false, false, false]);
});

test('Emby parental controls round-trip inclusive tags without reversing native restrictions', async t => {
  const { runtime, request, adminToken } = await setup(t);
  const reader = await runtime.users.createUser({ Name: 'TagReader' });
  const path = `/Users/${reader.Id}`;
  const tagged = nativeGuid('31313131313131313131313131313131');
  const other = nativeGuid('32323232323232323232323232323232');
  const tag = nativeGuid('33333333333333333333333333333333');
  await runtime.store.transaction(async db => {
    for (const Id of [tagged, other]) {
      await db.insert('BaseItems', postgresTestRow('BaseItems', {
        Id, Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Name: Id === tagged ? 'Tagged' : 'Other',
        MediaType: 'Video', IsMovie: true, Path: `Z:\\Media\\${Id}.mkv`, PresentationUniqueKey: Id, Data: '{}',
        Tags: Id === tagged ? 'Family' : '', DateCreated: '2026-09-26 00:00:00', DateModified: '2026-09-26 00:00:00',
      }));
    }
    await db.insert('ItemValues', { ItemValueId: tag, Type: 4, Value: 'Family', CleanValue: 'family' });
    await db.insert('ItemValuesMap', { ItemId: tagged, ItemValueId: tag });
  });
  const visible = async (expected: string) => {
    const login = await request<Authentication>('/emby/Users/AuthenticateByName', {
      method: 'POST', body: { Username: reader.Name, Pw: '' },
    });
    assert.equal(login.status, 200);
    for (const endpoint of ['/Items', '/emby' + path + '/Items']) {
      const page = await request<{ Items: { Name: string }[]; TotalRecordCount: number }>(
        `${endpoint}?UserId=${reader.Id}&Ids=${tagged},${other}&Recursive=true&MediaTypes=1&Filters=3`,
        { token: login.data.AccessToken });
      assert.equal(page.status, 200);
      assert.equal(page.data.TotalRecordCount, 1);
      assert.deepEqual(page.data.Items.map(item => item.Name), [expected]);
    }
  };
  type Policy = TestedUser['Policy'] & { IsTagBlockingModeInclusive?: boolean };
  const read = async (prefix = '') => (await request<{ Policy: Policy }>(prefix + path, { token: adminToken })).data.Policy;
  const save = async (fields: Record<string, unknown>, prefix = '/emby') =>
    (await request(prefix + path + '/Policy', { method: 'POST', token: adminToken, body: { ...reader.Policy, ...fields } })).status;
  const fields = { BlockedTags: ['Family'], IsTagBlockingModeInclusive: true, AllowTagOrRating: false };
  assert.equal(await save(fields), 204);
  await visible('Tagged');
  assert.deepEqual((await read()).AllowedTags, ['Family']);
  assert.deepEqual((await read()).BlockedTags, []);
  const projected = await read('/emby');
  assert.equal(projected.IsTagBlockingModeInclusive, true);
  assert.deepEqual(projected.BlockedTags, ['Family']);
  assert.deepEqual(projected.AllowedTags, []);
  const list = (await request<{ Items: TestedUser[] }>('/emby/Users/Query', { token: adminToken })).data.Items;
  assert.deepEqual(list.find(user => user.Id === reader.Id)?.Policy, projected);
  assert.equal(await save({ ...projected, EnableContentDownloading: false }), 204);
  assert.deepEqual((await read()).AllowedTags, ['Family']);
  assert.equal(await save({ ...fields, IsTagBlockingModeInclusive: 'false' }), 400);
  assert.equal(await save({ ...fields, AllowTagOrRating: true, MaxParentalRating: 10 }), 400);
  assert.deepEqual((await read()).AllowedTags, ['Family']);
  assert.equal(await save({ ...projected, IsTagBlockingModeInclusive: false }), 204);
  await visible('Other');
  assert.deepEqual((await read()).AllowedTags, []);
  assert.deepEqual((await read()).BlockedTags, ['Family']);
  assert.equal(await save({ ...fields, AllowedTags: ['Kids'] }, ''), 204);
  const mixed = await read('/emby');
  assert.deepEqual(mixed.AllowedTags, ['Kids']);
  assert.deepEqual(mixed.BlockedTags, ['Family']);
  assert.equal(await save({ ...mixed }), 204);
  assert.equal(await save({ ...mixed, IsTagBlockingModeInclusive: true }), 400);
  assert.deepEqual((await read()).AllowedTags, ['Kids']);
  assert.deepEqual((await read()).BlockedTags, ['Family']);
});

test('Emby user forms, capability discovery and revocations retain admin authorization', async t => {
  const { request, adminToken } = await setup(t);
  const form = { method: 'POST', contentType: 'application/x-www-form-urlencoded; charset=UTF-8', body: 'Name=Web+Reader' };
  assert.equal((await request('/Users/New', { ...form, token: adminToken })).status, 415);
  const created = await request<TestedUser>('/emby/Users/New', { ...form, token: adminToken });
  assert.equal(created.status, 200);
  assert.equal(created.data.Name, 'Web Reader');
  assert.equal(created.data.Policy.EnableMediaPlayback, true);
  const profile = '/emby/Features?FeatureType=User';
  assert.deepEqual((await request(profile, { token: adminToken })).data, []);
  const login = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: created.data.Name, Pw: '' } });
  const token = login.data.AccessToken;
  assert.equal((await request(profile, { token })).status, 403);
  const remove = `/emby/Users/${created.data.Id}/Delete`;
  assert.equal((await request(remove, { method: 'POST', token })).status, 403);
  assert.equal((await request(remove, { method: 'POST', token: adminToken })).status, 204);
  assert.equal((await request('/Users/Me', { token })).status, 401);
  await request('/Auth/Keys?app=Disposable', { method: 'POST', token: adminToken });
  const key = (await request('/Auth/Keys', { token: adminToken })).data.Items[0].AccessToken;
  assert.equal((await request(`/emby/Auth/Keys/${key}/Delete`, { method: 'POST', token: adminToken })).status, 204);
  assert.equal((await request('/Users', { token: key })).status, 401);
});

test('Emby new-user templates copy selected options without sharing credentials or granting administration', async t => {
  const { request, runtime, admin, adminToken } = await setup(t);
  const source = (await request('/Users/Me', { token: adminToken })).data;
  assert.equal(source.Policy.IsAdministrator, true);
  await runtime.users.updatePolicy(admin.Id, { ...source.Policy, EnableRemoteAccess: false });
  await runtime.users.updateConfiguration(admin.Id, { SubtitleLanguagePreference: 'pt-br' },
    { partial: true, emby: { ResumeRewindSeconds: 15 } });
  const create = (Name: string, UserCopyOptions: string, CopyFromUserId = admin.Id) =>
    request<TestedUser>('/emby/Users/New', { method: 'POST', token: adminToken, contentType: 'application/x-www-form-urlencoded',
      body: new URLSearchParams({ Name, UserCopyOptions, CopyFromUserId }).toString() });
  assert.equal((await create('Copy', 'unknown')).status, 400);
  assert.equal((await create('Copy', 'userconfiguration', '9'.repeat(32))).status, 404);
  const copied = await create('Copy', 'userpolicy,userconfiguration,userdata');
  assert.equal(copied.status, 200);
  assert.equal(copied.data.Policy.IsAdministrator, false);
  assert.equal(copied.data.Policy.EnableRemoteAccess, false);
  assert.equal(copied.data.Configuration.SubtitleLanguagePreference, 'pt-br');
  assert.equal((await runtime.users.embyPreferences(copied.data.Id)).ResumeRewindSeconds, 15);
  assert.equal((await runtime.users.getUser(copied.data.Id))?.Password, null);
  const preferencesOnly = await create('Another copy', 'userconfiguration');
  assert.equal(preferencesOnly.data.Policy.EnableRemoteAccess, true);
  const fromForm = await create('Form copy', 'UserPolicy,UserConfiguration');
  assert.equal(fromForm.status, 200);
  assert.equal(fromForm.data.Configuration.SubtitleLanguagePreference, 'pt-br');
  assert.equal(fromForm.data.Policy.EnableRemoteAccess, false);
  assert.equal(fromForm.data.Policy.IsAdministrator, false);
});

test('a reviewed user template is checked inside the creation transaction and does not change ordinary Jellyfin creation', async t => {
  const { request, runtime, admin, adminToken } = await setup(t);
  const review = async () => {
    const response = await request('/Users/' + admin.Id, { token: adminToken });
    const tag = response.headers.get('etag');
    assert.ok(tag);
    return tag;
  };
  const original = await review();
  const body = { Name: 'New reader', CopyFromUserId: admin.Id, UserCopyOptions: ['UserConfiguration', 'UserPolicy'],
    Password: 'reader password' };
  const create = (tag: string) => request<TestedUser>('/emby/Users/New', { method: 'POST', token: adminToken, body,
    headers: { 'If-Match': tag } });
  await runtime.users.updateConfiguration(admin.Id, { SubtitleLanguagePreference: 'fr' }, { partial: true });
  assert.equal((await create(original)).status, 412);
  for (const invalid of [[1], [null], [['UserData']], ['UserPolicy', 'Other']]) {
    assert.equal((await request('/emby/Users/New', { method: 'POST', token: adminToken,
      body: { ...body, UserCopyOptions: invalid } })).status, 400);
  }
  const created = await create(await review());
  assert.equal(created.status, 200);
  assert.equal(created.data.Policy.IsAdministrator, false);
  assert.equal(created.data.Configuration.SubtitleLanguagePreference, 'fr');
  assert.equal(created.data.HasPassword, true);
  assert.equal((await request('/Users/AuthenticateByName', { method: 'POST',
    body: { Username: body.Name, Pw: body.Password } })).status, 200);
  const ordinary = await request<TestedUser>('/Users/New', { method: 'POST', token: adminToken,
    body: { ...body, Name: 'Ordinary reader' } });
  assert.equal(ordinary.status, 200);
  assert.notEqual(ordinary.data.Configuration.SubtitleLanguagePreference, 'fr');
});

test('Emby log viewers page exact UTF-8 lines and download only elevated, selected files', async t => {
  const { request, runtime, adminToken, logDirectoryPath } = await setup(t);
  const reader = await runtime.users.createUser({ Name: 'Reader', Password: 'reader password' });
  const login = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: reader.Name, Pw: 'reader password' } });
  const file = 'Test & server.LOG', route = '/emby/System/Logs/' + encodeURIComponent(file);
  const contents = 'x'.repeat(65535) + '\r\n' + 'y'.repeat(65534) + '測試\n\n' +
    'https://test:private@host/Items?api_key=private\r\n/Auth/Keys/private/Delete\nlast';
  await writeFile(path.join(logDirectoryPath, file), contents);
  await writeFile(path.join(logDirectoryPath, 'sensitive.xml'), 'not a log');
  const options = { token: adminToken };
  for (const suffix of ['', '/Lines']) {
    assert.equal((await request(route + suffix, { token: login.data.AccessToken })).status, 403);
    assert.equal((await request('/emby/System/Logs/sensitive.xml' + suffix, options)).status, 404);
  }
  const raw = await request(route + '?SetFilename=true', options);
  assert.equal(raw.data, contents);
  assert.match(raw.headers.get('content-disposition') ?? '', /attachment/);
  assert.equal((await request('/System/Logs/Log?name=' + encodeURIComponent(file), options)).data, contents);
  const sanitized = await request<string>(route + '?Sanitize=true', options);
  assert.doesNotMatch(sanitized.data, /private/);
  assert.match(sanitized.data, /測試\n\n/);
  const lines = await request(route + '/Lines?StartIndex=2&Limit=2&Sanitize=true', options);
  assert.deepEqual(lines.data, { Items: ['', 'https://[host]/Items?api_key=[redacted]'], TotalRecordCount: 6 });
  const camel = await request(route + '/Lines?StartIndex=5', { ...options, headers: { Accept: 'application/json; profile="CamelCase"' } });
  assert.deepEqual(camel.data, { items: ['last'], totalRecordCount: 6 });
  assert.deepEqual((await request(route + '/Lines?Limit=0', options)).data, { Items: [], TotalRecordCount: 6 });
  assert.equal((await request(route + '/Lines?StartIndex=-1', options)).status, 400);
});

test('Emby dashboard lists require elevation and count matches before paging', async t => {
  const { request, runtime, adminToken } = await setup(t);
  const reader = await runtime.users.createUser({ Name: 'Reader', Password: 'reader password' });
  const login = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: reader.Name, Pw: 'reader password' } });
  for (const list of ['/Users/Query', '/System/Logs/Query', '/Library/VirtualFolders/Query']) {
    assert.equal((await request('/emby' + list, { token: login.data.AccessToken })).status, 403);
  }
  const options = { token: adminToken };
  type Page = { Items: { Name: string }[]; TotalRecordCount: number };
  const first = await request<Page>('/emby/Users/Query?SortBy=SortName&SortOrder=Descending&Limit=1', options);
  assert.equal(first.status, 200);
  assert.equal(first.data.TotalRecordCount, 2);
  assert.deepEqual(first.data.Items.map(user => user.Name), ['Reader']);
  const beyond = await request<Page>('/emby/Users/Query?SearchTerm=ead&StartIndex=1', options);
  assert.deepEqual(beyond.data, { Items: [], TotalRecordCount: 1 });
  const invalid = await request<BindingProblem>('/emby/Users/Query?StartIndex=-1', options);
  assert.equal(invalid.status, 400);
  assert.ok(invalid.data.errors.startIndex);
  const logs = await request<Page>('/emby/System/Logs/Query?Limit=0', options);
  assert.equal(logs.status, 200);
  assert.deepEqual(logs.data.Items, []);
  assert.equal(typeof logs.data.TotalRecordCount, 'number');
});

test('HTTP permissions enforce elevation, own-user updates, last administrator and disabled token revocation', async t => {
  const { request, runtime, admin, adminToken } = await setup(t);
  const created = await request('/Users/New', { method: 'POST', token: adminToken, body: { Name: 'Reader', Password: 'reader password' } });
  assert.equal(created.status, 200);
  const id = created.data.Id;
  const login = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'Reader', Pw: 'reader password' }, device: 'reader-device' });
  const token = login.data.AccessToken;
  assert.equal((await request('/Users/New', { method: 'POST', token, body: { Name: 'Forbidden' } })).status, 403);
  assert.equal((await request(`/Users/${admin.Id}/Configuration`, { method: 'POST', token, body: {} })).status, 403);
  assert.equal((await request(`/Users/${admin.Id}/Policy`, { method: 'POST', token: adminToken, body: { ...admin.Policy, IsAdministrator: false } })).status, 403);
  assert.equal((await request(`/Users/${id}/Policy`, { method: 'POST', token: adminToken, body: { ...created.data.Policy, EnableUserPreferenceAccess: false } })).status, 204);
  assert.equal((await request('/Users/Configuration', { method: 'POST', token, body: {} })).status, 403);
  assert.equal((await request(`/emby/Users/${id}/Configuration/Partial`, { method: 'POST', token, body: { SubtitleMode: 'Always' } })).status, 403);
  assert.equal((await request(`/Users/${id}/Policy`, { method: 'POST', token: adminToken, body: { ...created.data.Policy, IsDisabled: true } })).status, 204);
  assert.equal((await request('/Users/Me', { token })).status, 401);
  assert.equal((await runtime.store.run(db => db.rows('Devices', { where: { UserId: nativeGuid(id) } }))).length, 0);
  assert.equal((await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'Reader', Pw: 'reader password' } })).status, 403);
});

test('Emby password-only forms require a fresh single-use password login on the same session', async t => {
  const { request, runtime } = await setup(t);
  const user = await runtime.users.createUser({ Name: 'Password form', Password: 'first password' });
  const login = (Pw: string, device: string) => request('/Users/AuthenticateByName', {
    method: 'POST', body: { Username: user.Name, Pw }, device,
  });
  const authorization = (token = '') => ({ Authorization:
    `MediaBrowser Client="Emby Web", Device="Browser", DeviceId="web", Version="26"${token ? `, Token="${token}"` : ''}` });
  const other = (await login('first password', 'other')).data.AccessToken;
  const web = await request<Authentication>('/emby/Users/AuthenticateByName', { method: 'POST', headers: authorization(),
    body: { Username: user.Name, Pw: 'first password' } });
  const token = web.data.AccessToken, path = `/emby/Users/${user.Id}/Password`;
  const submit = (value: string, body = 'NewPw=new+password') => request(path, { method: 'POST',
    headers: authorization(value), body, contentType: 'application/x-www-form-urlencoded; charset=UTF-8' });
  assert.equal((await submit(other)).status, 403);
  assert.equal((await submit(token, 'CurrentPw=wrong&NewPw=invalid')).status, 403);
  assert.equal((await submit(token)).status, 204);
  assert.equal((await submit(token, 'NewPw=again')).status, 403);
  assert.equal((await request('/Users/Me', { token: other })).status, 401);
  assert.equal((await request('/Users/Me', { token })).status, 200);
  assert.equal((await login('first password', 'check')).status, 401);
  assert.equal((await login('new password', 'check')).status, 200);
});

test('HTTP password changes preserve only the current token and reject old credentials', async t => {
  const { request, runtime, adminToken } = await setup(t);
  const created = await request('/Users/New', { method: 'POST', token: adminToken, body: { Name: 'Reader', Password: 'old password' } });
  assert.equal(created.status, 200);
  const first = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'Reader', Pw: 'old password' }, device: 'reader-first' });
  const second = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'Reader', Pw: 'old password' }, device: 'reader-second' });
  assert.equal((await request('/Users/Password', { method: 'POST', token: first.data.AccessToken, body: { CurrentPw: 'wrong', NewPw: 'new password' } })).status, 403);
  assert.equal((await request('/Users/Password', { method: 'POST', token: first.data.AccessToken, body: { CurrentPw: 'old password', NewPw: 'new password' } })).status, 204);
  assert.equal((await request('/Users/Me', { token: first.data.AccessToken })).status, 200);
  assert.equal((await request('/Users/Me', { token: second.data.AccessToken })).status, 401);
  assert.equal((await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'Reader', Pw: 'old password' }, device: 'reader-third' })).status, 401);
  assert.equal((await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'Reader', Pw: 'new password' }, device: 'reader-third' })).status, 200);
  assert.equal((await runtime.store.run(db => db.rows('Devices', { where: { UserId: nativeGuid(created.data.Id) } }))).length, 2);
});

test('HTTP API keys authorize administration without a user and deletion revokes existing sessions', async t => {
  const { request, runtime, adminToken } = await setup(t);
  assert.equal((await request('/Auth/Keys?app=Integration', { method: 'POST', token: adminToken })).status, 200);
  const keys = await request('/Auth/Keys', { token: adminToken });
  assert.equal(keys.status, 200);
  assert.equal(keys.data.Items[0].AppName, 'Integration');
  const token = keys.data.Items[0].AccessToken;
  assert.equal((await request('/Users/Me', { token })).status, 400);
  const created = await request('/Users/New', { method: 'POST', token, body: { Name: 'Disposable', Password: 'password' } });
  assert.equal(created.status, 200);
  const login = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'Disposable', Pw: 'password' } });
  assert.equal(login.status, 200);
  assert.equal((await request(`/Users/${created.data.Id}`, { method: 'DELETE', token })).status, 204);
  assert.equal((await request('/Users/Me', { token: login.data.AccessToken })).status, 401);
  assert.equal(await runtime.users.getUser(created.data.Id), null);
  assert.equal((await request(`/Auth/Keys/${token}`, { method: 'DELETE', token: adminToken })).status, 204);
  assert.equal((await request('/Users', { token })).status, 401);
});

test('HTTP native user binding rejects malformed types before changing users, permissions or credentials', async t => {
  const { request, runtime, adminToken } = await setup(t);
  const created = await request('/Users/New', { method: 'POST', token: adminToken, body: { Name: 'Reader', Password: 'password' } });
  const id = created.data.Id;
  const initial = requireFixture(await runtime.users.getUser(id), 'persisted test user');
  const badConfig = await request<BindingProblem>(`/Users/${id}/Configuration`, { method: 'POST', token: adminToken, body: { RememberAudioSelections: 0 } });
  assert.equal(badConfig.status, 400);
  assert.deepEqual(badConfig.data.errors, {
    userConfig: ['The userConfig field is required.'],
    '$.RememberAudioSelections': ['The JSON value could not be converted to System.Boolean. Path: $.RememberAudioSelections | LineNumber: 0 | BytePositionInLine: 28.']
  });
  const badUser = await request<BindingProblem>(`/Users/${id}`, { method: 'POST', token: adminToken, body: { Name: 'ShouldNotPersist', Configuration: {} } });
  assert.equal(badUser.status, 400);
  assert.deepEqual(Object.keys(badUser.data.errors).sort(), ['Policy.AuthenticationProviderId', 'Policy.PasswordResetProviderId']);
  assert.equal((await request(`/Users/${id}/Policy`, { method: 'POST', token: adminToken, body: { ...created.data.Policy, MaxActiveSessions: 2147483648 } })).status, 400);
  assert.equal((await request(`/Users/${id}/Password`, { method: 'POST', token: adminToken, body: { ResetPassword: 'true', NewPw: 'changed' } })).status, 400);
  const unchanged = requireFixture(await runtime.users.getUser(id), 'persisted test user');
  assert.equal(unchanged.Username, initial.Username);
  assert.equal(unchanged.Password, initial.Password);
  assert.equal(unchanged.RowVersion, initial.RowVersion);
  assert.deepEqual(unchanged.Policy, initial.Policy);
  assert.equal((await request(`/Users/${id}/Configuration`, { method: 'POST', token: adminToken, body: { SubtitleMode: 'Always, OnlyForced' } })).status, 204);
  assert.equal(requireFixture(await runtime.users.getUser(id), 'persisted test user').SubtitleMode, 3);
  const numericName = await request('/Users/New', { method: 'POST', token: adminToken, body: { Name: 123, Password: true } });
  assert.equal(numericName.status, 200);
  assert.equal(numericName.data.Name, '123');
});

test('HTTP token-only login reuses persisted device metadata and rotates the existing token', async t => {
  const { request, adminToken } = await setup(t);
  const result = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'Administrator', Pw: 'admin password' },
    headers: { Authorization: `MediaBrowser Token="${adminToken}"` } });
  assert.equal(result.status, 200);
  assert.equal(result.data.SessionInfo.DeviceId, 'admin-device');
  assert.equal(result.data.SessionInfo.Client, 'HttpTests');
  assert.equal((await request('/Users/Me', { token: adminToken })).status, 401);
  assert.equal((await request('/Users/Me', { token: result.data.AccessToken })).status, 200);
});

test('HTTP user data honors preference policy and session queries reject another user identity', async t => {
  const { request, runtime, admin, adminToken } = await setup(t);
  const itemId = '22222222-2222-2222-2222-222222222222';
  const row = Object.fromEntries(tableDefinition('BaseItems').columns.map(column => [column.name,
    column.clrType.replace('?', '') === 'DateTime' ? '2026-09-26 00:00:00' : column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : column.clrType === 'long' ? 0n : 0] as const));
  await runtime.store.transaction(db => db.insert('BaseItems', { ...row, Id: itemId, Type: 'MediaBrowser.Controller.Entities.Movies.Movie',
    Name: 'Policy Movie', CleanName: 'policy movie', SortName: 'policy movie', Data: '{}', MediaType: 'Video', RunTimeTicks: 600000000n,
    Path: 'Z:\\Isolated\\movie.mkv', IsFolder: false }));
  const created = await request('/Users/New', { method: 'POST', token: adminToken, body: { Name: 'Reader', Password: 'password' } });
  const login = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'Reader', Pw: 'password' }, device: 'reader-device' });
  const token = login.data.AccessToken;
  assert.equal((await request(`/UserItems/${itemId}/UserData`, { token })).status, 200);
  assert.equal((await request(`/Users/${created.data.Id}/Policy`, { method: 'POST', token: adminToken,
    body: { ...created.data.Policy, EnableUserPreferenceAccess: false, EnableRemoteControlOfOtherUsers: true } })).status, 204);
  for (const [method, verb] of [['GET', 'view'], ['POST', 'update']] satisfies [unknown, unknown][]) {
    const denied = await request(`/UserItems/${itemId}/UserData`, { method, token, ...(method === 'POST' ? { body: { IsFavorite: true, PlayCount: 7 } } : {}) });
    assert.equal(denied.status, 403);
    assert.equal(denied.data, `User is not allowed to ${verb} this item user data.`);
  }
  const records = await runtime.store.run(db => db.rows('UserData', { where: { UserId: nativeGuid(created.data.Id) } }));
  assert.equal(records.some(record => record.IsFavorite || record.PlayCount === 7), false);
  assert.equal((await request(`/UserItems/${itemId}/UserData?userId=${created.data.Id}`, { token: adminToken })).status, 200);
  assert.equal((await request(`/Sessions?controllableByUserId=${admin.Id}`, { token })).status, 403);
  assert.equal((await request(`/Sessions?controllableByUserId=${created.data.Id}`, { token })).status, 200);
  assert.equal((await request('/Sessions?controllableByUserId=00000000000000000000000000000000', { token })).status, 200);
});

test('Jellyfin public item lists bind repeated values, ignore unbound filters and keep Emby queries separate', async t => {
  const { runtime, request, admin, adminToken } = await setup(t);
  const movie = nativeGuid('34343434343434343434343434343434');
  await runtime.store.transaction(db => db.insert('BaseItems', postgresTestRow('BaseItems', {
    Id: movie, Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Name: 'Query Movie', ProductionYear: 2026,
    MediaType: 'Video', IsMovie: true, Path: 'Z:\\Media\\Query.mkv', PresentationUniqueKey: movie, Data: '{}',
    CriticRating: 50, CommunityRating: 5, DateCreated: '2026-09-26 00:00:00', DateModified: '2026-09-26 00:00:00',
  })));
  const get = (url: string) => request<{ Items: { Name: string }[]; TotalRecordCount: number }>(url, { token: adminToken });
  for (const route of ['/Items', '/Users/' + admin.Id + '/Items']) {
    const base = route + '?Recursive=true&Ids=bad,' + movie + '&ExcludeItemIds=bad&';
    for (const [parameters, match] of [
      ['Filters=0,6,IsNotFavorite&MediaTypes=1&IncludeItemTypes=13', true],
      ['Filters=IsPlayed,Unknown', false],
      ['Filters=IsPlayed,IsUnplayed&FILTERS=IsFavorite', false],
      ['IncludeItemTypes=Movie,Series&includeItemTypes=Audio', false],
      ['Years=2025&YEARS=2026&LocationTypes=0', true],
      ['Years=%26h7ea', true],
      ['MinCriticRating=60', true],
      ['MinCommunityRating=6', false],
    ] as const) {
      const { status, data } = await get(base + parameters);
      assert.equal(status, 200, parameters);
      assert.equal(data.TotalRecordCount, Number(match), parameters);
      assert.deepEqual(data.Items.map(item => item.Name), match ? ['Query Movie'] : [], parameters);
    }
    for (const invalid of ['Years=2026,bad', 'Years=2026,2025&years=2024', 'Years=2147483648', 'Filters=IsPlayed,IsUnplayed']) {
      assert.equal((await get(base + invalid)).status, 400, invalid);
    }
  }
  const emby = await get('/emby/Items?Recursive=true&Ids=' + movie + '&MinCriticRating=60');
  assert.equal(emby.status, 200);
  assert.equal(emby.data.TotalRecordCount, 0);
});

test('HTTP item queries reject an explicit nonexistent user instead of dropping its permission context', async t => {
  const { request, adminToken } = await setup(t);
  const result = await request('/Items?userId=11111111111111111111111111111111&Recursive=true', { token: adminToken });
  assert.equal(result.status, 404);
});

test('HTTP first-setup authorization policies ignore parental schedules after setup completes', async t => {
  const { request, adminToken } = await setup(t);
  const created = await request('/Users/New', { method: 'POST', token: adminToken, body: { Name: 'Reader', Password: 'password' } });
  const login = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'Reader', Pw: 'password' }, device: 'reader-device' });
  const token = login.data.AccessToken;
  assert.equal((await request(`/Users/${created.data.Id}/Policy`, { method: 'POST', token: adminToken,
    body: { ...created.data.Policy, AccessSchedules: [{ DayOfWeek: 'Everyday', StartHour: 25, EndHour: 26 }] } })).status, 204);
  assert.equal((await request('/Users', { token })).status, 403);
  assert.equal((await request('/Localization/Countries', { token })).status, 200);
  assert.equal((await request(`/Users/${created.data.Id}`, { token })).status, 200);
});
