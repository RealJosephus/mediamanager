import { requireFixture } from '../helpers/required-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { createTestRuntime } from '../helpers/runtime.ts';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { nativeGuid, PASSWORD_RESET_PROVIDER } from '../../src/users/native.js';
import { fixturePackage, readPluginEntry } from '../plugins/fixture.ts';
import type { Controls } from '../plugins/fixtures/recovery.mts';
import { PasswordResetService } from '../../src/users/password-reset-service.js';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';

const enabled = { skip: !postgresTestConnectionString };
const password = 'Isolated password reset password';
const clientHeader = (token: unknown, device: undefined | string = 'reset-phone') => ({ Authorization: `MediaBrowser Client="Reset test", Device="Phone", DeviceId="${device}", Version="1.0"${token ? `, Token="${token}"` : ''}` });

async function setup(t: import('node:test').TestContext, options: Record<string, unknown> = {}) {
  const output = path.resolve(validationOutputRoot()); await fs.mkdir(output, { recursive: true });
  const root = await fs.mkdtemp(path.join(output, 'password-reset-runtime-')), program = path.join(root, 'program');
  const configuration = { IsStartupWizardCompleted: true }, events: string[] = [], errors: unknown[] = [], cleanup: Array<(() => void) | (() => Promise<void>)> = [];
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | Awaited<ReturnType<typeof PostgresDatabase.open>>, runtime: Awaited<ReturnType<typeof createTestRuntime>>;
  const create = async () => {
    runtime = await createTestRuntime({ database, configuration, networkConfiguration: { BaseUrl: '/media' }, programDataPath: program, configurationDirectoryPath: path.join(root, 'config'),
      serverId: 'password-reset-runtime', pluginOptions: { options }, onError: error => errors.push(error) });
    runtime.users.on('UserPasswordChanged', user => events.push(user!.Username));
  };
  t.after(async () => {
    const failures: unknown[] = [], attempt = async (operation: () => unknown) => { try { await operation(); } catch (error) { failures.push(error); } };
    for (const release of cleanup.reverse()) await attempt(release);
    await attempt(() => runtime?.close()); await attempt(() => dropPostgresTestDatabase(database));
    await attempt(async () => {
      assert.equal(path.dirname(root), output); assert.ok(path.basename(root).startsWith('password-reset-runtime-'));
      assert.equal(path.relative(path.toNamespacedPath(root), path.toNamespacedPath(await fs.realpath(root))), '');
      await fs.rm(root, { recursive: true, force: true });
    });
    if (failures.length) throw new AggregateError(failures, 'Password reset runtime cleanup failed.');
  });
  database = await createPostgresTestDatabase(null, 'password_reset_runtime'); await create();
  async function request(url: string, { token, method = 'GET', body, device }: { token?: unknown; method?: string; body?: unknown; device?: string } = {}) {
    const response = await fetch(`http://127.0.0.1:${runtime.networkHost.listeners.find((listener) => listener.scheme === 'http')!.port}/media${url}`, { method,
      headers: { Accept: 'application/json', ...clientHeader(token, device), ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    const text = await response.text(); let result; try { result = JSON.parse(text); } catch { }
    return { status: response.status, body: result, text, language: response.headers.get('content-language') };
  }
  async function user(name: string) { return runtime.users.createUser({ Name: name, Password: password }); }
  return { root, program, request, user, errors, events, cleanup,
    get database() { return database; }, get runtime() { return runtime; },
    async reopen() { const schema = database.schemaName; await runtime.close(); database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema }); await create(); }
  };
}

async function customRecovery(t: import('node:test').TestContext) {
  const controls: Controls = { accounts: [], result: { Action: 'PinCode' }, pins: [] };
  const state = await setup(t, { fixture: controls });
  const directory = await fixturePackage(state.root);
  await fs.writeFile(path.join(directory, 'index.js'), await readPluginEntry(new URL('../plugins/fixtures/recovery.mts', import.meta.url)));
  assert.equal((await state.runtime.plugins.install(directory)).status, 'active');
  const owner = await state.user('Owner'), viewer = await state.user('Directory reader');
  state.events.length = 0;
  await state.runtime.users.updatePolicy(owner.Id, { ...owner.Policy, IsAdministrator: true });
  const login = (Username: string, Pw: string) => state.request('/Users/AuthenticateByName', {
    method: 'POST', device: Username, body: { Username, Pw },
  });
  const token = (await login(owner.Name, password)).body.AccessToken;
  const catalog = await state.request('/Auth/PasswordResetProviders', { token, device: owner.Name });
  const providerId = 'MediaManager.PasswordReset.fixture.main';
  assert.equal(catalog.status, 200);
  assert.deepEqual(catalog.body, [
    { Id: PASSWORD_RESET_PROVIDER, Name: 'Default Password Reset Provider' },
    { Id: providerId, Name: 'Private directory' },
    { Id: 'MediaManager.PasswordReset.fixture.other', Name: 'Unrelated' },
  ]);
  const bind = (PasswordResetProviderId: string) =>
    state.runtime.users.updatePolicy(viewer.Id, { ...viewer.Policy, PasswordResetProviderId });
  const start = (EnteredUsername = viewer.Name) => state.request('/Users/ForgotPassword', { method: 'POST', body: { EnteredUsername } });
  const redeem = (Pin: string) => state.request('/Users/ForgotPassword/Pin', { method: 'POST', body: { Pin } });
  return { state, controls, login, owner, viewer, providerId, bind, start, redeem };
}

test('postgres: password reset plugins receive only assigned local accounts and PIN delivery survives a restart', enabled, async t => {
  const { state, controls, login, viewer, providerId, bind, start, redeem } = await customRecovery(t);
  const previous = await login(viewer.Name, password);
  assert.equal(previous.status, 200);
  await bind(providerId);
  assert.equal((await start('Unknown account')).status, 200);
  await state.runtime.passwordResets.start(viewer.Name, false);
  assert.equal(controls.accounts.length, 0);
  const response = await start();
  assert.equal(response.status, 200);
  assert.equal(response.body.Action, 'PinCode');
  assert.deepEqual(controls.accounts, [{ Id: nativeGuid(viewer.Id), Username: viewer.Name }]);
  assert.ok(Object.isFrozen(controls.accounts[0]));
  assert.equal(controls.pins.length, 1);
  assert.ok(Object.isFrozen(controls.pins[0]));
  const code = controls.pins[0];
  assert.equal(response.text.includes(code.Pin), false);
  assert.equal(response.body.PinExpirationDate, code.ExpirationDate);
  const file = JSON.parse(await fs.readFile(response.body.PinFile, 'utf8'));
  assert.equal(file.Pin, code.Pin);
  assert.ok(file.AccountRevision);
  await state.reopen();
  const active = { token: previous.body.AccessToken, device: viewer.Name };
  assert.equal((await state.request('/Users/Me', active)).status, 200);
  const result = await redeem(code.Pin);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { Success: true, UsersReset: [viewer.Name] });
  assert.equal((await state.request('/Users/Me', active)).status, 401);
  assert.equal((await redeem(code.Pin)).status, 404);
  await assert.rejects(fs.stat(response.body.PinFile), { code: 'ENOENT' });
  assert.equal((await login(viewer.Name, password)).status, 401);
  assert.equal((await login(viewer.Name, code.Pin)).status, 200);
  assert.deepEqual(state.events, [viewer.Name]);
});

test('postgres: an unavailable recovery plugin or a changed account cannot authorize an outstanding code', enabled, async t => {
  const { state, controls, login, viewer, providerId, bind, start, redeem } = await customRecovery(t);
  const local = await start();
  const originalPin = JSON.parse(await fs.readFile(local.body.PinFile, 'utf8')).Pin;
  await bind(providerId);
  assert.equal((await redeem(originalPin)).status, 404);
  assert.equal((await start()).status, 200);
  const pin = controls.pins[0].Pin;
  await state.runtime.plugins.setEnabled('fixture', false);
  assert.equal((await start()).body.Action, 'ContactAdmin');
  assert.equal((await redeem(pin)).status, 404);
  assert.equal(controls.pins.length, 1);
  await state.runtime.plugins.setEnabled('fixture', true);
  await bind(PASSWORD_RESET_PROVIDER);
  assert.equal((await redeem(pin)).status, 404);
  await bind(providerId);
  assert.equal((await redeem(pin)).status, 404);
  assert.equal((await login(viewer.Name, password)).status, 200);
  assert.deepEqual(state.events, []);
});

test('postgres: delegated recovery supports instructions and HTTPS redirects without issuing a password', enabled, async t => {
  const { state, controls, providerId, bind, start } = await customRecovery(t);
  await bind(providerId);
  for (const Action of ['ContactAdmin', 'InNetworkRequired'] as const) {
    controls.result = { Action };
    assert.equal((await start()).body.Action, Action);
  }
  const destination = 'https://accounts.example.test/recovery';
  controls.result = { Action: 'PinCode', PinFile: destination };
  assert.equal((await start()).body.PinFile, destination);
  for (const PinFile of ['https://private:secret@accounts.example.test/', 'http://example.test/', 'file:///local', '/local']) {
    controls.result = { Action: 'PinCode', PinFile };
    const response = await start();
    assert.equal(response.status, 503);
    assert.equal(response.text.includes(PinFile), false);
  }
  controls.result = { Action: 'PinCode' };
  controls.reject = true;
  assert.equal((await start()).status, 503);
  assert.equal(controls.pins.length, 0);
  assert.deepEqual((await fs.readdir(state.program)).filter(name => /^\.?passwordreset/iu.test(name)), []);
});

test('postgres: Emby Web recovery accepts form fields through the same required-field and PIN lifecycle as JSON', enabled, async t => {
  const state = await setup(t), name = 'Owner + Friend';
  await state.user(name);
  const listener = state.runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!;
  const endpoint = 'http://127.0.0.1:' + listener.port + '/media/emby/Users/ForgotPassword';
  const post = (suffix: string, fields: Record<string, string>, client = 'Emby Web') => fetch(endpoint + suffix, {
    method: 'POST', headers: { 'X-Emby-Client': client }, body: new URLSearchParams(fields),
  });
  assert.equal((await post('', { EnteredUsername: name }, 'Jellyfin Web')).status, 415);
  assert.equal((await post('', { EnteredUsername: '  ' })).status, 400);
  assert.equal((await post('/Pin', { EnteredUsername: name })).status, 400);
  const start = await post('', { EnteredUsername: name });
  assert.equal(start.status, 200);
  const { Action, PinFile } = await start.json();
  assert.equal(Action, 'PinCode');
  assert.equal(path.dirname(PinFile), state.program);
  const reset = JSON.parse(await fs.readFile(PinFile, 'utf8'));
  assert.equal(reset.UserName, name);
  const complete = await post('/Pin', { Pin: reset.Pin });
  assert.equal(complete.status, 200);
  assert.deepEqual(await complete.json(), { Success: true, UsersReset: [name] });
  await assert.rejects(fs.stat(PinFile), { code: 'ENOENT' });
  assert.equal((await state.request('/Users/AuthenticateByName', {
    method: 'POST', body: { Username: name, Pw: reset.Pin },
  })).status, 200);
  assert.deepEqual(state.errors, []);
});

test('postgres: anonymous password reset persists across runtime restart, preserves user state and authenticates the entered PIN', enabled, async t => {
  const state = await setup(t), owner = await state.user('Owner'), other = await state.user('Other'), id = nativeGuid(owner.Id);
  const token = await state.request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'Owner', Pw: password } });
  assert.equal(token.status, 200);
  await state.database.insert('AccessSchedules', { UserId: id, DayOfWeek: 7, StartHour: 0, EndHour: 24 });
  await state.database.insert('Preferences', { UserId: id, Kind: 42, Value: 'future-中文', RowVersion: 3n });
  await state.database.insert('Permissions', { UserId: id, Kind: 83, Value: false, RowVersion: 4n });
  await state.database.insert('ImageInfos', { UserId: id, Path: '%AppDataPath%/avatar.png', LastModified: '2020-01-01 00:00:00.1234567' });
  state.events.length = 0;
  const before = requireFixture(await state.runtime.users.getUser(owner.Id), 'persisted test user'), otherBefore = await state.runtime.users.getUser(other.Id);
  const reset = await state.request('/Users/ForgotPassword', { method: 'POST', body: { EnteredUsername: 'Owner' } });
  assert.equal(reset.status, 200); assert.equal(reset.language, 'en-US'); assert.equal(reset.body.Action, 'PinCode');
  assert.equal(path.dirname(reset.body.PinFile), state.program);
  const bytes = await fs.readFile(reset.body.PinFile), file = JSON.parse(bytes.toString('utf8'));
  assert.match(file.Pin, /^[0-9A-F]{2}(?:-[0-9A-F]{2}){3}$/u); assert.equal(file.UserName, 'Owner');
  assert.equal(file.PinFile, reset.body.PinFile); assert.equal(file.ExpirationDate, reset.body.PinExpirationDate);
  assert.ok(Date.parse(file.ExpirationDate) > Date.now() + 1_790_000);
  const started = requireFixture(await state.runtime.users.getUser(owner.Id), 'persisted test user');
  assert.notEqual(started.AccessSchedules[0].Id, before.AccessSchedules[0].Id);
  for (const key of (['Permissions', 'Preferences', 'ProfileImage', 'Password', 'RowVersion'] as const)) assert.deepEqual(started[key], before[key]);
  assert.deepEqual(await state.runtime.users.getUser(other.Id), otherBefore);
  await state.reopen(); assert.deepEqual(await fs.readFile(file.PinFile), bytes);
  const pin = file.Pin.replaceAll('-', '');
  const redeemed = await state.request('/Users/ForgotPassword/Pin', { method: 'POST', body: { Pin: pin } });
  assert.equal(redeemed.status, 200); assert.deepEqual(redeemed.body, { Success: true, UsersReset: ['Owner'] });
  assert.deepEqual(state.events, ['Owner']); await assert.rejects(fs.stat(file.PinFile), { code: 'ENOENT' });
  assert.equal((await state.request('/Users/Me', { token: token.body.AccessToken })).status, 200);
  assert.equal((await state.request('/Users/AuthenticateByName', { method: 'POST', device: 'old-password', body: { Username: 'Owner', Pw: password } })).status, 401);
  assert.equal((await state.request('/Users/AuthenticateByName', { method: 'POST', device: 'pin-password', body: { Username: 'Owner', Pw: pin } })).status, 200);
  assert.equal((await state.request('/Users/AuthenticateByName', { method: 'POST', device: 'hyphen-password', body: { Username: 'Owner', Pw: file.Pin } })).status, 401);
  const current = requireFixture(await state.runtime.users.getUser(owner.Id), 'persisted test user');
  for (const key of (['Permissions', 'Preferences', 'ProfileImage', 'AccessSchedules'] as const)) assert.deepEqual(current[key], started[key]);
  assert.deepEqual(await state.runtime.users.getUser(other.Id), otherBefore);
});

for (const operation of ['start', 'redeem']) test(`postgres: runtime closure drains admitted password reset ${operation} before releasing PostgreSQL`, { ...enabled, timeout: 120_000 }, async t => {
  const state = await setup(t); await state.user('Closing');
  const generated = await state.runtime.passwordResets.start('Closing', true), pin = JSON.parse(await fs.readFile(generated.PinFile!, 'utf8')).Pin;
  state.events.length = 0;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const abort = () => { release.resolve(); entered.reject(t.signal.reason); };
  t.signal.addEventListener('abort', abort, { once: true });
  const pause = async () => { entered.resolve(); await release.promise; };
  if (operation === 'start') {
    const save = state.runtime.users.saveUserSnapshot.bind(state.runtime.users);
    state.runtime.users.saveUserSnapshot = async source => { await pause(); return save(source); };
  } else {
    const change = state.runtime.users.changePassword.bind(state.runtime.users);
    state.runtime.users.changePassword = async (id, password) => { await pause(); return change(id, password); };
  }
  state.cleanup.push(() => { release.resolve(); t.signal.removeEventListener('abort', abort); });
  const pending = operation === 'start' ? state.runtime.passwordResets.start('Closing', true) : state.runtime.passwordResets.redeem(pin);
  let closed = false, closing;
  try {
    await Promise.race([entered.promise, pending.then(() => { throw new Error('Password reset completed before its controlled pause.'); })]);
    closing = state.runtime.close().then(() => { closed = true; });
    await assert.rejects(state.runtime.passwordResets.start('Closing', true), { status: 503 });
    await assert.rejects(state.runtime.passwordResets.redeem(pin), { status: 503 });
    assert.equal(closed, false); release.resolve(); await pending; await closing;
    assert.equal(closed, true); assert.equal(state.runtime.networkHost.listeners.some((listener) => listener.server.listening), false);
    let persistedPin = pin;
    if (operation === 'start') {
      const file = JSON.parse(await fs.readFile(generated.PinFile!, 'utf8'));
      assert.equal(file.UserName, 'Closing'); persistedPin = file.Pin;
    } else { await assert.rejects(fs.stat(generated.PinFile!), { code: 'ENOENT' }); assert.deepEqual(state.events, ['Closing']); }
    await state.reopen();
    if (operation === 'start') {
      const redeemed = await state.request('/Users/ForgotPassword/Pin', { method: 'POST', body: { Pin: persistedPin } });
      assert.equal(redeemed.status, 200); assert.deepEqual(redeemed.body, { Success: true, UsersReset: ['Closing'] });
    }
    const authenticated = await state.request('/Users/AuthenticateByName', { method: 'POST',
      body: { Username: 'Closing', Pw: persistedPin } });
    assert.equal(authenticated.status, 200); assert.equal(authenticated.body.User.Name, 'Closing');
  } finally { release.resolve(); await Promise.allSettled([pending, closing]); }
});

test('postgres: password reset rejects a junction into another state directory without changing its files or users', enabled, async t => {
  const state = await setup(t); const user = await state.user('Linked');
  const outside = path.join(state.root, 'outside'); await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'passwordreset-pin.json'), 'outside state');
  const junction = path.join(state.root, 'linked-program'); await fs.symlink(outside, junction, 'junction');
  const service = new PasswordResetService({ users: state.runtime.users, programDataPath: junction });
  state.cleanup.push(() => service.close());
  const before = await state.runtime.users.getUser(user.Id);
  await assert.rejects(service.start('Linked', true), { status: 409 });
  await assert.rejects(service.redeem('PIN'), { status: 409 });
  assert.equal(await fs.readFile(path.join(outside, 'passwordreset-pin.json'), 'utf8'), 'outside state');
  assert.deepEqual(await fs.readdir(outside), ['passwordreset-pin.json']);
  assert.deepEqual(await state.runtime.users.getUser(user.Id), before);
  await fs.unlink(junction);
});
