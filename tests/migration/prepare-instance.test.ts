import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { startProductionInstance } from '../../src/main.js';
import { toBlob } from '../../src/migration/emby/format.js';
import { runEmby } from '../../tools/database/emby.ts';
import { exportJellyfinSqlite } from '../../tools/database/export-jellyfin.ts';
import { prepareInstance } from '../../tools/database/prepare-instance.ts';
import { dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';
import { exchangeFixture, exchangeId, stoppedEmby } from './emby-exchange-fixture.ts';

export const requiredValidationServices = ['postgres'];

test('a stopped Emby import starts with its selected owner and refuses anonymous setup', {
  skip: !postgresTestConnectionString, timeout: 120000,
}, async t => {
  const fixture = await exchangeFixture(t);
  const users = fixture.emby.prepare('INSERT INTO accounts.LocalUsersv2 VALUES(?,?,?)');
  users.run(1, toBlob(exchangeId(1)), JSON.stringify({ Name: 'Viewer', Password: 'never print credentials' }));
  users.run(2, toBlob(exchangeId(2)), JSON.stringify({ Name: 'Alice' }));
  const source = await stoppedEmby(fixture), instance = path.join(fixture.directory, 'Imported');
  const schema = 'emby_setup_' + randomUUID().replaceAll('-', '').slice(0, 20), password = randomUUID();
  const args = ['--postgres-url-env', 'MEDIAMANAGER_TEST_POSTGRES', '--schema', schema];
  const inspect = ['--source', source];
  assert.equal(Object.hasOwn(await runEmby('inspect', inspect), 'embyAccounts'), false);
  const accounts = [{ id: exchangeId(1), name: 'Viewer' }, { id: exchangeId(2), name: 'Alice' }];
  const inventory = await runEmby('inspect', [...inspect, '--accounts', 'list']);
  assert.deepEqual(inventory.embyAccounts, accounts);
  assert.doesNotMatch(JSON.stringify(inventory), /never print credentials/);
  await assert.rejects(runEmby('inspect', [...inspect, '--compare-instance', instance, ...args]), /requires --accounts list/);
  await runEmby('import', ['--source', source, '--output', instance, ...args,
    '--admin-user', 'Alice', '--admin-password-env', 'MM_NEW_PASSWORD'], { ...process.env, MM_NEW_PASSWORD: password });
  t.after(async () => dropPostgresTestDatabase(await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema })));
  const compare = (root: string) => runEmby('inspect', [...inspect, '--accounts', 'list', '--compare-instance', root, ...args]);
  const other = path.join(fixture.directory, 'different-instance');
  await mkdir(path.join(other, 'data/data'), { recursive: true });
  await writeFile(path.join(other, 'data/data/device.txt'), randomUUID().replaceAll('-', ''));
  await assert.rejects(compare(other), /different MediaManager instance/);
  const pairs = await compare(instance);
  assert.deepEqual(pairs.managerAccounts, accounts);
  assert.deepEqual(pairs.embyAccounts, accounts);
  assert.ok(!JSON.stringify(pairs).includes(password));
  const network = path.join(instance, 'config/network.xml'), xml = await readFile(network, 'utf8');
  assert.match(xml, /<EnableRemoteAccess>false<\/EnableRemoteAccess>/);
  await writeFile(network, xml.replace('8096', '0').replace('</NetworkConfiguration>',
    '<LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses><AutoDiscovery>false</AutoDiscovery></NetworkConfiguration>'));
  const runtime = await startProductionInstance({ environment: { ...process.env, MEDIAMANAGER_INSTANCE: instance,
    MEDIAMANAGER_POSTGRES: postgresTestConnectionString, MEDIAMANAGER_POSTGRES_SCHEMA: schema } });
  try {
    const base = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
    const info = await (await fetch(base + '/System/Info/Public')).json();
    assert.equal(info.StartupWizardCompleted, true);
    for (const route of ['/Startup/User', '/Startup/Configuration']) assert.equal((await fetch(base + route)).status, 401);
    const login = await fetch(base + '/Users/AuthenticateByName', { method: 'POST', signal: t.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Setup", Device="Isolated", DeviceId="emby", Version="1"' },
      body: JSON.stringify({ Username: 'Alice', Pw: password }) });
    assert.equal(login.status, 200);
    const { User } = await login.json();
    assert.equal(User.Name, 'Alice');
    assert.equal(User.Policy.IsAdministrator, true);
  } finally { await runtime.close(); }
  const returned = path.join(fixture.directory, 'Returned');
  await runEmby('export', ['--source', instance, '--output', returned, ...args]);
  assert.equal((await runEmby('inspect', ['--source', returned])).counts.users, 2);
});

test('preparation rejects ambiguous plans before creating a directory or opening PostgreSQL', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'instance-input-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const instance = path.join(root, 'future');
  const environment = { MM_PG: 'postgresql://unused.invalid/unused' };
  const run = (...args: string[]) => prepareInstance(['--postgres-url-env', 'MM_PG', '--schema', 'unused', ...args], environment);
  await assert.rejects(run('--new', instance, '--jellyfin', root), /either --new or --jellyfin/);
  await assert.rejects(run('--new', instance, '--port', '65536'), /HTTP port/);
  await assert.rejects(run('--new', instance, '--paths', 'unchanged'), /no imported media paths/);
  await assert.rejects(run('--jellyfin', root), /paths unchanged/);
  await assert.rejects(run('--jellyfin', root, '--paths', 'unchanged', '--mount-contract', 'source.json'), /paths unchanged/);
  await assert.rejects(run('--new', root), { code: 'EEXIST' });
  await mkdir(instance);
});

test('a new production instance completes startup and keeps its identity and account across SQLite export and import', {
  skip: !postgresTestConnectionString, timeout: 120000,
}, async t => {
  const work = await realpath(await mkdtemp(path.join(tmpdir(), 'mm-new-')));
  const instance = path.join(work, 'New server'), copy = path.join(work, 'Stopped copy');
  t.after(() => rm(work, { recursive: true, force: true }));
  const schema = () => 'prepare_' + randomUUID().replaceAll('-', '').slice(0, 20);
  const pg = (name: string) => ['--postgres-url-env', 'MEDIAMANAGER_TEST_POSTGRES', '--schema', name];
  const release = async (name: string) => {
    const database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema: name });
    await database.close();
    t.after(() => dropPostgresTestDatabase(database));
  };
  const first = schema(), second = schema();
  const prepared = await prepareInstance(['--new', instance, '--port', '8176', ...pg(first)]);
  assert.equal(prepared.verified, true);
  assert.equal(prepared.instancePath, instance);
  await release(first);
  const network = path.join(instance, 'config/network.xml');
  const settings = await readFile(network, 'utf8');
  assert.match(settings, /<InternalHttpPort>8176<\/InternalHttpPort>/);
  assert.match(settings, /<EnableRemoteAccess>false<\/EnableRemoteAccess>/);
  // Reserve a private ephemeral listener for each CI process.
  await writeFile(network, settings.replace('8176', '0').replace('</NetworkConfiguration>',
    '<LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses><AutoDiscovery>false</AutoDiscovery></NetworkConfiguration>'));
  const password = randomUUID();
  async function check(root: string, name: string, setup: boolean) {
    const running = await startProductionInstance({ environment: { ...process.env, MEDIAMANAGER_INSTANCE: root,
      MEDIAMANAGER_POSTGRES: postgresTestConnectionString, MEDIAMANAGER_POSTGRES_SCHEMA: name } });
    try {
      const base = 'http://127.0.0.1:' + running.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
      const get = (route: string) => fetch(base + route, { signal: t.signal });
      const post = (route: string, body?: object) => fetch(base + route, { method: 'POST', signal: t.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Setup", Device="Isolated", DeviceId="first", Version="1"' },
        body: JSON.stringify(body) });
      const info = await (await get('/System/Info/Public')).json();
      assert.equal(info.Id, prepared.serverId);
      assert.equal(info.StartupWizardCompleted, !setup);
      if (setup) {
        const roots = await get('/Environment/Drives?purpose=library');
        assert.equal(roots.status, 200);
        assert.deepEqual(await roots.json(), [], 'Application storage is not a media collection');
        assert.equal((await get('/Startup/User')).status, 200);
        assert.equal((await post('/Startup/User', { Name: 'First Owner', Password: password })).status, 204);
        assert.equal((await post('/Startup/Complete')).status, 204);
      }
      assert.equal((await get('/Startup/Configuration')).status, 401);
      const login = await post('/Users/AuthenticateByName', { Username: 'First Owner', Pw: password });
      assert.equal(login.status, 200);
      assert.equal((await login.json()).User.Policy.IsAdministrator, true);
    } finally { await running.close(); }
  }
  await check(instance, first, true);
  for (const dir of ['data/data', 'data/metadata', 'config', 'cache', 'log']) await mkdir(path.join(copy, dir), { recursive: true });
  for (const file of ['data/data/device.txt', 'config/network.xml', 'config/system.xml']) {
    await copyFile(path.join(instance, file), path.join(copy, file));
  }
  const output = path.join(copy, 'data/data/jellyfin.db');
  assert.equal((await exportJellyfinSqlite(['--output', output, ...pg(first)])).verified, true);
  const imported = await prepareInstance(['--jellyfin', copy, '--paths', 'unchanged', ...pg(second)]);
  await release(second);
  assert.equal(imported.serverId, prepared.serverId);
  assert.equal(imported.verified, true);
  await check(copy, second, false);
});
