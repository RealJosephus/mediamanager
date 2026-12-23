import { requireFixture } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import type { ClientRequest } from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm, stat, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createRuntime } from '../../src/runtime.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { BrandingService } from '../../src/branding/service.js';
import { BrandingConfigurationStore } from '../../src/branding/configuration.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';

const source = new URL('../images/fixtures/splashscreen/assets/portrait.png', import.meta.url);
async function setup(t: import('node:test').TestContext, { network = false, configurationXml = '<BrandingOptions><SplashscreenEnabled>true</SplashscreenEnabled><CustomCss>body { color: red; }</CustomCss></BrandingOptions>' }: { network?: boolean; configurationXml?: string } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branding-runtime-')), programDataPath = path.join(root, 'program'), dataPath = path.join(programDataPath, 'data'), configurationDirectoryPath = path.join(root, 'config');
  await mkdir(dataPath, { recursive: true }); await mkdir(configurationDirectoryPath);
  await writeFile(path.join(configurationDirectoryPath, 'branding.xml'), configurationXml);
  let database = await createPostgresTestDatabase(null, 'branding_runtime'), runtime: Awaited<ReturnType<typeof create>>, registry: InstanceType<typeof StorageRegistry>;
  let vfs: InstanceType<typeof VirtualFileSystem> | undefined, identityMap: InstanceType<typeof IdentityAccessMap>;
  if (network) {
    registry = new StorageRegistry(); registry.registerType('memory', () => new MemoryStorageAdapter());
    await registry.createInstance('branding', 'memory', {});
    vfs = new VirtualFileSystem(registry); vfs.mount({ path: '/branding', instanceId: 'branding', capabilities: { create: true, replace: true, delete: true } });
    identityMap = new IdentityAccessMap(); identityMap.addPrefix({ identityRoot: 'Z:\\Branding', accessRoot: '/branding', style: 'windows', returnAccess: 'Isolated branding image assets.' });
  }
  const create = () => createTestRuntime({ database, programDataPath, dataPath, configurationDirectoryPath, vfs, identityMap,
    configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true }, serverId: 'branding-runtime' });
  t.after(async () => {
    try { await runtime?.close(); } finally {
      try { await dropPostgresTestDatabase(database); } finally {
        await registry?.close(); assert.equal(path.dirname(root), os.tmpdir()); assert.ok(path.basename(root).startsWith('branding-runtime-'));
        await rm(root, { recursive: true, force: true });
      }
    }
  });
  runtime = await create();
  const getOrigin = () => `http://127.0.0.1:${runtime.networkHost.listeners.find((listener) => listener.scheme === 'http')!.port}`;
  const admin = await runtime.users.createUser({ Name: 'Branding admin', Password: 'Isolated password' });
  await runtime.users.updatePolicy(admin.Id, { ...requireFixture(await runtime.users.getUser(admin.Id), 'persisted test user').Policy, IsAdministrator: true });
  const login = await runtime.authentication.login({ Username: 'Branding admin', Pw: 'Isolated password' },
    { Client: 'Branding tests', DeviceId: 'branding-tests', Device: 'Isolated', Version: '1' }, { remoteEndPoint: '127.0.0.1' });
  return { root, programDataPath, dataPath, configurationDirectoryPath, vfs, getOrigin,
    get runtime() { return runtime; }, headers: { Authorization: `MediaBrowser Token="${login.AccessToken}"` },
    async reopen() {
      const schema = database.schemaName; await runtime.close();
      database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema }); runtime = await create();
      return getOrigin();
    } };
}

test('postgres: branding uses real admin authentication, instance images, configuration saves and restart recovery', { skip: !postgresTestConnectionString }, async t => {
  const state = await setup(t), origin = state.getOrigin(), bytes = await readFile(source);
  await writeFile(path.join(state.dataPath, 'splashscreen.png'), bytes);
  assert.equal(await (await fetch(origin + '/Branding/Css')).text(), 'body { color: red; }');
  assert.deepEqual(Buffer.from(await (await fetch(origin + '/Branding/Splashscreen')).arrayBuffer()), bytes);
  const anonymous = await fetch(origin + '/Branding/Splashscreen', { method: 'POST', body: bytes.toString('base64'), headers: { 'Content-Type': 'image/png' } });
  assert.equal(anonymous.status, 401);
  const upload = await fetch(origin + '/Branding/Splashscreen', { method: 'POST', body: bytes.toString('base64'), headers: { ...state.headers, 'Content-Type': 'image/png' } });
  assert.equal(upload.status, 204); assert.deepEqual(await readFile(path.join(state.dataPath, 'splashscreen-upload.png')), bytes);
  const custom = state.runtime.branding.getOptions({ includeLocation: true }).SplashscreenLocation;
  const update = await fetch(origin + '/System/Configuration/Branding', { method: 'POST', headers: { ...state.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ LoginDisclaimer: 'A <b>café 中文</b>', CustomCss: '', SplashscreenEnabled: false, SplashscreenLocation: 'Ignored host path' }) });
  assert.equal(update.status, 204); assert.equal(state.runtime.branding.getOptions({ includeLocation: true }).SplashscreenLocation, custom);
  assert.equal((await fetch(origin + '/Branding/Splashscreen')).status, 404);
  const preview = await fetch(origin + '/Branding/Splashscreen', { headers: state.headers }); assert.equal(preview.status, 200);
  const previewBytes = Buffer.from(await preview.arrayBuffer()); assert.deepEqual(previewBytes, bytes);
  assert.equal((await sharp(previewBytes).metadata()).width, 240);
  const restartOrigin = await state.reopen();
  assert.equal(state.runtime.branding.getOptions({ includeLocation: true }).SplashscreenLocation, custom);
  assert.deepEqual(await (await fetch(restartOrigin + '/Branding/Configuration')).json(), { LoginDisclaimer: 'A <b>café 中文</b>', CustomCss: '', SplashscreenEnabled: false });
  const deleted = await fetch(restartOrigin + '/Branding/Splashscreen', { method: 'DELETE', headers: state.headers });
  assert.equal(deleted.status, 204); assert.equal(state.runtime.branding.getOptions({ includeLocation: true }).SplashscreenLocation, null);
  await assert.rejects(readFile(custom!), { code: 'ENOENT' }); assert.deepEqual(await readFile(path.join(state.dataPath, 'splashscreen.png')), bytes);
});

test('postgres: branding revisions cover the stored image and serialize competing admin edits', { skip: !postgresTestConnectionString }, async t => {
  const state = await setup(t), origin = state.getOrigin(), url = origin + '/System/Configuration/Branding';
  const { headers } = state;
  const read = async () => {
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    const tag = response.headers.get('etag');
    assert.ok(tag);
    return { tag, body: await response.json() as { LoginDisclaimer: string | null; SplashscreenLocation: string | null } };
  };
  const write = async (match: string, value: string) => {
    const response = await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'If-Match': match },
      body: JSON.stringify({ LoginDisclaimer: value, SplashscreenLocation: 'ignored.png' }) });
    await response.arrayBuffer();
    return response.status;
  };
  const first = await read();
  assert.equal((await fetch(url, { method: 'HEAD', headers })).headers.get('etag'), first.tag);
  assert.equal((await fetch(url, { headers: { ...headers, 'If-None-Match': first.tag } })).status, 304);
  assert.equal((await fetch(origin + '/Branding/Configuration', { method: 'HEAD', headers })).headers.get('etag'), null);
  const uploaded = await fetch(origin + '/Branding/Splashscreen', { method: 'POST', headers: { ...headers, 'Content-Type': 'image/png' },
    body: (await readFile(source)).toString('base64') });
  assert.equal(uploaded.status, 204);
  const second = await read();
  assert.notEqual(first.tag, second.tag);
  assert.equal(second.body.SplashscreenLocation, path.join(state.dataPath, 'splashscreen-upload.png'));
  const filename = path.join(state.configurationDirectoryPath, 'branding.xml'), before = await readFile(filename);
  assert.equal(await write(first.tag, 'Old image'), 412);
  assert.equal(await write('W/' + second.tag, 'Weak tag'), 412);
  assert.deepEqual(await readFile(filename), before);
  assert.deepEqual(await read(), second);
  const edits = ['First editor', 'Second editor'];
  const statuses = await Promise.all(edits.map(value => write(second.tag, value)));
  assert.deepEqual([...statuses].sort(), [204, 412]);
  const saved = await read();
  assert.equal(saved.body.LoginDisclaimer, edits[statuses.indexOf(204)]);
  assert.equal(saved.body.SplashscreenLocation, second.body.SplashscreenLocation);
  await state.reopen();
  assert.equal(state.runtime.branding.getOptions().LoginDisclaimer, saved.body.LoginDisclaimer);
});

test('postgres: same-path splashscreen replacements invalidate pending uploads and deletes without changing the DTO',
  { skip: !postgresTestConnectionString }, async t => {
    const state = await setup(t), origin = state.getOrigin(), image = origin + '/Branding/Splashscreen';
    const settings = origin + '/System/Configuration/Branding';
    const read = async () => {
      const response = await fetch(settings, { headers: state.headers });
      assert.equal(response.status, 200);
      const tag = response.headers.get('etag');
      assert.ok(tag);
      return { tag, body: await response.json() };
    };
    const change = async (version: string, bytes?: Buffer) => {
      const response = await fetch(image, { method: bytes ? 'POST' : 'DELETE', body: bytes?.toString('base64'),
        headers: { ...state.headers, 'Content-Type': 'image/png', 'If-Match': version } });
      await response.arrayBuffer();
      return response.status;
    };
    const first = await readFile(source);
    const replacement = await sharp(first).resize(16, 16).png().toBuffer();
    const empty = await read();
    assert.equal(await change(empty.tag, first), 204);
    const initial = await read();
    assert.equal(await change(initial.tag, replacement), 204);
    const current = await read();
    assert.deepEqual(current.body, initial.body);
    assert.notEqual(current.tag, initial.tag);
    assert.equal(await change(initial.tag), 412);
    assert.equal(await change(initial.tag, first), 412);
    assert.equal(await change('W/' + current.tag), 412);
    assert.deepEqual(await read(), current);
    assert.deepEqual(Buffer.from(await (await fetch(image)).arrayBuffer()), replacement);
    assert.deepEqual(await Promise.all([change(current.tag, first), change(current.tag, first)]).then(values => values.sort()), [204, 412]);
    const final = await read();
    assert.equal(await change(final.tag), 204);
    assert.equal((await fetch(image)).status, 404);
    assert.equal((await read()).tag, empty.tag);
  });

test('postgres: a concurrent file replacement survives an interrupted conditional upload',
  { skip: !postgresTestConnectionString, timeout: 30000 }, async t => {
    const state = await setup(t), origin = state.getOrigin();
    const filename = path.join(state.dataPath, 'splashscreen-upload.png');
    const initial = await readFile(source), other = await sharp(initial).resize(9, 9).png().toBuffer();
    await writeFile(filename, initial);
    await state.runtime.branding.configurationStore.save({ SplashscreenLocation: filename });
    const version = (await fetch(origin + '/System/Configuration/Branding', { method: 'HEAD', headers: state.headers })).headers.get('etag');
    assert.ok(version);
    const reply = Promise.withResolvers<number | undefined>();
    const upload = request(origin + '/Branding/Splashscreen', { method: 'POST',
      headers: { ...state.headers, 'Content-Type': 'image/png', 'If-Match': version } }, response => {
      response.resume();
      response.on('end', () => reply.resolve(response.statusCode));
    });
    t.after(() => { upload.destroy(); });
    upload.on('error', reply.reject);
    upload.write('YWJj');
    const deadline = performance.now() + 5000;
    while (!(await readdir(state.dataPath)).some(name => name.startsWith('.storage-'))) {
      assert.ok(performance.now() < deadline, 'The upload must reach its atomic staging file.');
      await new Promise<void>(resolve => setTimeout(resolve, 10));
    }
    await writeFile(filename, other);
    upload.end('ZGVm');
    assert.equal(await reply.promise, 412);
    assert.deepEqual(await readFile(filename), other);
    assert.equal((await readdir(state.dataPath)).some(name => name.startsWith('.storage-')), false);
  });

test('postgres: branding reads configured network images through VFS and rejects an unmapped host image', { skip: !postgresTestConnectionString }, async t => {
  const state = await setup(t, { network: true }), origin = state.getOrigin(), bytes = await readFile(source);
  await state.vfs!.write('/branding/custom.png', bytes);
  await state.runtime.branding.configurationStore.save({ SplashscreenLocation: 'Z:\\Branding\\custom.png' });
  assert.deepEqual(Buffer.from(await (await fetch(origin + '/Branding/Splashscreen')).arrayBuffer()), bytes);
  const tag = (await fetch(origin + '/System/Configuration/Branding', { method: 'HEAD', headers: state.headers })).headers.get('etag');
  assert.ok(tag);
  const other = await sharp(bytes).resize(8, 8).png().toBuffer();
  await state.vfs!.write('/branding/custom.png', other);
  const remove = (value: string) => fetch(origin + '/Branding/Splashscreen', { method: 'DELETE', headers: { ...state.headers, 'If-Match': value } });
  assert.equal((await remove(tag)).status, 412);
  assert.deepEqual(Buffer.from(await (await fetch(origin + '/Branding/Splashscreen')).arrayBuffer()), other);
  const current = (await fetch(origin + '/System/Configuration/Branding', { method: 'HEAD', headers: state.headers })).headers.get('etag');
  assert.ok(current);
  assert.equal((await remove(current)).status, 204);
  assert.equal((await fetch(origin + '/Branding/Splashscreen')).status, 404);
  const host = path.join(state.root, 'unmapped.png'); await writeFile(host, bytes);
  await state.runtime.branding.configurationStore.save({ SplashscreenLocation: host });
  await assert.rejects(state.runtime.branding.splashscreen(testDouble<NonNullable<Parameters<typeof state.runtime.branding.splashscreen>[0]>>({}), testDouble<NonNullable<Parameters<typeof state.runtime.branding.splashscreen>[1]>>({ auth: {} })), { code: 'unmapped-path' });
  assert.deepEqual(await readFile(host), bytes);
});

test('postgres: runtime close cancels an active image upload and every queued request without waiting for another body chunk', { skip: !postgresTestConnectionString }, async t => {
  const state = await setup(t), origin = state.getOrigin();
  const png = path.join(state.dataPath, 'splashscreen-upload.png'), previous = await readFile(source);
  await writeFile(png, previous);
  await state.runtime.branding.configurationStore.save({ SplashscreenLocation: png });
  const requests: ClientRequest[] = [];
  t.after(() => { for (const req of requests) req.destroy(); });
  const secondAdmitted = Promise.withResolvers<void>(), original = state.runtime.branding.upload.bind(state.runtime.branding);
  let admissions = 0;
  state.runtime.branding.upload = (req) => { if (++admissions === 2) secondAdmitted.resolve(); return original(req); };
  const upload = (type: string) => {
    const req = request(origin + '/Branding/Splashscreen', { method: 'POST', headers: { ...state.headers, 'Content-Type': type } }, response => {
      response.on('error', () => {}); response.resume();
    }); req.on('error', () => {}); req.flushHeaders(); req.write('YWJj'); requests.push(req); return req;
  };
  upload('image/png');
  const deadline = performance.now() + 5000;
  async function staged() {
    for (const name of await readdir(state.dataPath)) if (name.startsWith('.storage-')) {
      if (await stat(path.join(state.dataPath, name)).then(info => info.size, () => 0) === 3) return true;
    }
    return false;
  }
  while (!await staged()) {
    assert.ok(performance.now() < deadline, 'The admitted upload did not save its first decoded block.'); await new Promise<void>(resolve => setTimeout(resolve, 10));
  }
  upload('image/jpeg');
  await Promise.race([secondAdmitted.promise, new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error('The second upload was not admitted.')), 3000); timer.unref(); })]);
  await Promise.race([state.runtime.close(), new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error('Runtime shutdown left a branding upload active.')), 5000); timer.unref(); })]);
  for (const req of requests) req.destroy();
  assert.deepEqual(await readFile(png), previous);
  assert.equal((await readdir(state.dataPath)).some(name => name.startsWith('.storage-')), false);
  await assert.rejects(readFile(path.join(state.dataPath, 'splashscreen-upload.jpg')), { code: 'ENOENT' });
  assert.equal(state.runtime.networkHost.listeners.some((listener) => listener.server.listening), false);
});

test('postgres: a late construction failure closes the branding service and leaves its saved assets untouched', { skip: !postgresTestConnectionString }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branding-rollback-')), database = await createPostgresTestDatabase(null, 'branding_rollback');
  const bytes = await readFile(source); await mkdir(path.join(root, 'data')); await writeFile(path.join(root, 'data', 'splashscreen.png'), bytes);
  let closed = 0; const close = BrandingService.prototype.close;
  BrandingService.prototype.close = async function () { closed++; return close.call(this); };
  t.after(async () => {
    BrandingService.prototype.close = close; await dropPostgresTestDatabase(database);
    assert.equal(path.dirname(root), os.tmpdir()); assert.ok(path.basename(root).startsWith('branding-rollback-')); await rm(root, { recursive: true, force: true });
  });
  await assert.rejects(createRuntime({ database, programDataPath: root, configurationDirectoryPath: path.join(root, 'config'),
    configuration: { UICulture: 'en-US' }, serverId: 'branding-rollback', autoDiscoveryOptions: (false as unknown as NonNullable<NonNullable<Parameters<typeof createRuntime>[0]>["autoDiscoveryOptions"]>) }), /autoDiscoveryOptions/);
  assert.equal(closed, 1); assert.equal(database.closed, true); assert.deepEqual(await readFile(path.join(root, 'data', 'splashscreen.png')), bytes);
});

test('branding configuration rejects linked directories before reading or overwriting external state', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branding-config-path-')), config = path.join(root, 'config'), externalDirectory = path.join(root, 'external');
  await mkdir(externalDirectory); const external = path.join(externalDirectory, 'branding.xml'), bytes = Buffer.from('<BrandingOptions><CustomCss>Preserved</CustomCss></BrandingOptions>'); await writeFile(external, bytes);
  const store = new BrandingConfigurationStore({ configurationDirectoryPath: config });
  t.after(async () => { await store.close(); assert.equal(path.dirname(root), os.tmpdir()); assert.ok(path.basename(root).startsWith('branding-config-path-')); await rm(root, { recursive: true, force: true }); });
  await symlink(externalDirectory, config, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(store.initialize(), { code: 'unsafe-configuration-path' });
  await assert.rejects(store.save({ CustomCss: 'Rejected write' }), { code: 'unsafe-configuration-path' });
  assert.deepEqual(await readFile(external), bytes);
});
