import { ServerConfigurationStore } from '../../src/core/server-configuration-store.js';
import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';


import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createSocket } from 'node:dgram';
import { freshInstance as setup } from '../helpers/fresh-instance.ts';
import { readConfigurationDocument } from '../../src/core/configuration-xml.js';
import { nativeGuid, permissionNames } from '../../src/users/native.js';
import { postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';

const enabled = { skip: !postgresTestConnectionString };

test('postgres: two startup editors cannot publish different configurations from one review', enabled, async t => {
  const state = await setup(t), url = state.origin + '/media/Startup/Configuration';
  const initial = await fetch(url), settings = await initial.json(), tag = initial.headers.get('etag');
  assert.ok(tag);
  assert.match(tag, /^"[a-f0-9]{64}"$/u);
  const cached = await fetch(url, { headers: { 'If-None-Match': tag } });
  assert.equal(cached.status, 304);
  const names = ['First setup', 'Second setup'];
  const results = await Promise.all(names.map(ServerName => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'If-Match': tag },
    body: JSON.stringify({ ...settings, ServerName }),
  })));
  assert.deepEqual(results.map(result => result.status).sort(), [204, 412]);
  const winner = names[results.findIndex(result => result.status === 204)];
  await state.reopen!();
  const saved = await fetch(state.origin + '/media/Startup/Configuration');
  assert.notEqual(saved.headers.get('etag'), tag);
  assert.deepEqual(await saved.json(), { ...settings, ServerName: winner });
});

test('postgres: Emby setup forms preserve absent settings, return the created account and keep port mapping independent', enabled, async t => {
  const state = await setup(t);
  function form(route: string, values: Record<string, string>, client = 'Emby Web') {
    return fetch(state.origin + '/media/emby/Startup/' + route, { method: 'POST', headers: { 'X-Emby-Client': client }, body: new URLSearchParams(values) });
  }
  assert.equal((await form('Configuration', { UICulture: 'en-US' }, 'Jellyfin Web')).status, 415);
  const query = '/Library/VirtualFolders/Query';
  assert.equal((await state.request!(query)).status, 401);
  assert.equal((await state.request!('/emby' + query)).status, 200);
  assert.equal((await form('Configuration', { UICulture: 'en-US', MetadataCountryCode: 'BE' })).status, 204);
  assert.equal((await state.request!('/Startup/User')).status, 200);
  const name = 'Owner + Team', password = 'Test + & = password';
  const edited = await form('User', { Name: name, Password: password });
  assert.equal(edited.status, 200);
  assert.deepEqual(await edited.json(), { Name: name });
  assert.equal((await form('User', { Name: 'Changed', Password: 'another' })).status, 403);
  assert.equal((await form('RemoteAccess', { EnableAutomaticPortMapping: 'yes' })).status, 400);
  assert.equal((await form('RemoteAccess', { EnableAutomaticPortMapping: 'true' })).status, 204);
  assert.equal((await state.request!('/Startup/Complete', { method: 'POST' })).status, 204);
  await state.reopen!();
  assert.equal(state.runtime!.networkConfiguration.EnableRemoteAccess, true);
  assert.equal(state.runtime!.networkConfiguration.EnableUPnP, true);
  const token = await state.login!(name, password);
  assert.deepEqual((await state.request!('/Startup/Configuration', { token })).body, {
    ServerName: 'Initial', UICulture: 'en-US', MetadataCountryCode: 'BE', PreferredMetadataLanguage: 'en',
  });
  assert.equal((await form('Configuration', { UICulture: 'en-GB' })).status, 401);
  assert.equal((await state.request!('/emby' + query)).status, 401);
});

test('postgres: real startup creates an administrator, configures and authenticates it, persists configuration and locks anonymous setup after completion', enabled, async t => {
  const state = await setup(t, { discovery: true }), events: string[] = [];
  for (const event of ['UserCreated', 'UserUpdated', 'UserPasswordChanged'] as const) state.runtime!.users.on(event, () => events.push(event));
  const first = await state.request!('/Startup/User'); assert.equal(first.status, 200); assert.equal(first.body.Name, os.userInfo().username);
  assert.deepEqual(events, []);
  const user = await state.runtime!.users.getFirstUser();
  assert.equal(user!.Password, null);
  for (const permission of (['IsAdministrator', 'EnableContentDeletion', 'EnableRemoteControlOfOtherUsers'] as const)) assert.equal(user!.Permissions.find((row) => row.Kind === permissionNames.indexOf(permission))!.Value, true);
  assert.equal((await state.request!('/Startup/User', { method: 'POST', body: { Name: 'Setup owner', Password: 'Setup password' } })).status, 204);
  assert.deepEqual(events, ['UserUpdated', 'UserPasswordChanged']);
  const token = await state.login!('Setup owner', 'Setup password');
  assert.equal((await state.request!('/Startup/Configuration', { method: 'POST', body: { ServerName: 'Configured server', UICulture: 'zh-CN', MetadataCountryCode: 'TW', PreferredMetadataLanguage: 'zh-Hant' } })).status, 204);
  assert.equal((await state.request!('/Startup/RemoteAccess', { method: 'POST', body: { EnableRemoteAccess: false } })).status, 204);
  const info = await state.request!('/System/Info/Public'); assert.equal(info.body.ServerName, 'Configured server'); assert.equal(info.body.ProductName, 'MediaManager'); assert.equal(info.language, 'en-US');
  await state.runtime!.startAutoDiscovery();
  const socket = createSocket('udp4');
  try {
    const reply = new Promise((resolve, reject) => { socket.once('message', bytes => resolve(JSON.parse(bytes.toString('utf8')))); socket.once('error', reject); });
    socket.send('who is JellyfinServer?', state.runtime!.autoDiscovery!.address()!.port, '127.0.0.1');
    assert.equal(((await Promise.race([reply, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Discovery reply timed out.')), 2000))])) as Record<string, unknown>).Name, 'Configured server');
  } finally { socket.close(); }
  const key = await state.runtime!.apiKeys.create('Setup key');
  assert.equal((await state.runtime!.authentication.authenticate({ headers: { authorization: `MediaBrowser Token="${key.AccessToken}"` } })).Device, 'Configured server');
  assert.equal((await state.request!('/Startup/Complete', { method: 'POST' })).status, 204);
  assert.equal((await state.request!('/Startup/Configuration')).status, 401);
  assert.equal((await state.request!('/Startup/Configuration', { token })).status, 200);
  assert.equal((await state.request!('/Startup/User', { method: 'POST', token, body: { Password: 'another' } })).status, 403);
  await state.reopen!();
  assert.equal((await state.request!('/System/Info/Public')).body.StartupWizardCompleted, true);
  const result = await state.request!('/Startup/Configuration', { token });
  assert.equal(result.status, 200); assert.deepEqual(result.body, { ServerName: 'Configured server', UICulture: 'zh-CN', MetadataCountryCode: 'TW', PreferredMetadataLanguage: 'zh-Hant' });
  assert.equal(state.runtime!.networkConfiguration.EnableRemoteAccess, false);
  assert.equal((await state.request!('/Startup/Configuration', { token: key.AccessToken })).status, 200);
  assert.equal(((await state.login!('Setup owner', 'Setup password')) as { length: number }).length > 0, true);
  const document = readConfigurationDocument(await fs.readFile(path.join(state.root, 'config/system.xml')), 'server');
  const future = document.node.children.find(node => node.name === 'Future');
  assert.deepEqual(future!.content.map(value => typeof value === 'string' ? value : { name: value.name, namespace: value.namespaces.p, text: value.text }),
    ['keep', { name: 'p:Mixed', namespace: 'urn:future', text: '值' }, '<value>']);
  assert.match(await fs.readFile(path.join(state.root, 'config/network.xml'), 'utf8'), /<FutureNetwork>keep<\/FutureNetwork>/u);
});

test('postgres: first import excludes concurrent setup and never seeds a user from a preview', enabled, async t => {
  const state = await setup(t);
  const { users, startup } = state.runtime!;
  const preview = await state.request!('/Startup/User?preview=true');
  assert.equal(preview.status, 200);
  assert.equal(preview.body.Name, '');
  assert.equal(await users.getFirstUser(), null);
  const release = await startup.reserveImport();
  assert.ok(release);
  try {
    assert.equal(await startup.reserveImport(), undefined);
    await assert.rejects(startup.getUser(), { status: 503 });
    await assert.rejects(startup.complete(), { status: 503 });
    assert.equal(await users.getFirstUser(), null);
  } finally { release(); }
  // An admitted wizard write must be observed before importing.
  const seeded = startup.getUser();
  assert.equal(await startup.reserveImport(), undefined);
  assert.ok((await seeded).Name);
  assert.ok(await users.getFirstUser());
  assert.equal(await startup.reserveImport(), undefined);
});

test('postgres: closing startup rejects new work and drains admitted snapshot, rename and password operations before PostgreSQL closes', enabled, async t => {
  const state = await setup(t); await state.request!('/Startup/User');
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), users = state.runtime!.users, save = users.saveUserSnapshot.bind(users);
  users.saveUserSnapshot = async (...args) => { entered.resolve(); await release.promise; return save(...args); };
  state.releases.push(() => { release.resolve(); users.saveUserSnapshot = save; });
  const pending = state.request!('/Startup/User', { method: 'POST', body: { Name: 'Drained owner', Password: 'Drained password' } }); await entered.promise;
  let closed = false; const closing = state.runtime!.close().then(() => { closed = true; });
  await assert.rejects(state.runtime!.startup.complete(), { status: 503 }); assert.equal(closed, false);
  release.resolve(); assert.equal((await pending).status, 204); await closing;
  assert.equal(state.database.closed, true); assert.equal(state.runtime!.networkHost.listeners.some((listener) => listener.server.listening), false);
  await state.reopen!(); assert.equal((await state.runtime!.users.getFirstUser())!.Username, 'Drained owner');
  assert.ok(await state.login!('Drained owner', 'Drained password'));
});

test('postgres: the first user remains the original insertion after 20000 lower-ID users, with one-row SQL selection and scoped hydration', enabled, async t => {
  const state = await setup(t); await state.request!('/Startup/User'); const first = await state.runtime!.users.getFirstUser();
  await state.database.insertBatch('Users', Array.from({ length: 20000 }, (_, index) => postgresTestRow('Users', {
    Id: nativeGuid(`00000000-0000-0000-0000-${String(index + 1).padStart(12, '0')}`), Username: 'Noise' + index, NormalizedUsername: 'NOISE' + index,
    InternalId: 0n, AuthenticationProviderId: first!.AuthenticationProviderId, PasswordResetProviderId: first!.PasswordResetProviderId
  })));
  const intercepted = state.database, original = intercepted.client.query.bind(intercepted.client), queries: { text: string; parameters: readonly unknown[]; rows: number }[] = [];
  intercepted.client.query = async <Row extends object>(...args: PostgresQueryArguments) => {
    const [statement, values] = args;
    const result = await original<Row>(...args);
    queries.push({ text: typeof statement === 'string' ? statement : statement.text,
      parameters: values ?? (typeof statement === 'string' ? [] : statement.values ?? []), rows: result.rows.length });
    return result;
  };
  try { assert.equal((await state.runtime!.users.getFirstUser())!.Id, first!.Id); }
  finally { intercepted.client.query = original; }
  const selection = queries.filter(query => query.text.includes('user_order'));
  assert.equal(selection[0].rows, 1); assert.equal(selection[0].parameters[0], 1);
  assert.ok(queries.filter(query => /SELECT/u.test(query.text)).every(query => query.rows <= 24));
});

test('postgres: a failed Complete save changes live authorization, while restart uses the unchanged native configuration file', enabled, async t => {
  const state = await setup(t), store = state.runtime!.startup.configurationStore;
  assert.ok(store instanceof ServerConfigurationStore);
  const fileSystem = store.fileSystem;
  const configurationFile = path.join(state.root, 'config/system.xml'), originalBytes = await fs.readFile(configurationFile);
  let writeAttempted = false;
  function open(filename: string, flags: 'w'): ReturnType<typeof fileSystem.open>;
  function open(filename: string, flags: 'w+'): Promise<{ close(): Promise<unknown> }>;
  async function open(filename: string, flags: 'w' | 'w+') {
    if (flags === 'w+') return fileSystem.open(filename, flags);
    if (path.basename(filename) === 'system.xml') {
      writeAttempted = true;
      throw Object.assign(new Error('Controlled configuration write admission failure.'), { code: 'EACCES' });
    }
    return fileSystem.open(filename, flags);
  }
  store.fileSystem = { ...fileSystem, open };
  try {
    const response = await state.request!('/Startup/Complete', { method: 'POST' });
    assert.equal(response.status, 500); assert.equal(response.body, 'Error processing request.');
    assert.equal(writeAttempted, true);
    assert.deepEqual(await fs.readFile(configurationFile), originalBytes);
    assert.equal((await state.request!('/System/Info/Public')).body.StartupWizardCompleted, true);
    assert.equal((await state.request!('/Startup/Configuration')).status, 401);
  } finally { store.fileSystem = fileSystem; }
  await state.reopen!(); assert.equal((await state.request!('/System/Info/Public')).body.StartupWizardCompleted, false);
  assert.equal((await state.request!('/Startup/Configuration')).status, 200);
});
