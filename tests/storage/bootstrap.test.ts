import { errorObservation } from '../helpers/error-observation.ts';
import type { MountCapabilityDeclaration } from '../../src/storage/contracts.js';
import type { RuntimeOwner } from '../../src/system/lifecycle.js';
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openStorageFixture } from './configured-fixture.ts';
import { startProductionInstance } from '../../src/main.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { nativeModel, quoteIdentifier as q, tableDefinition } from '../../src/database/model.js';
import { transferDatabase } from '../../src/migration/database-transfer.js';
import { validationExecutable } from '../../tools/validation/paths.ts';

const mediaId = '33333333-3333-3333-3333-333333333333';
const token = 'isolated-storage-api-secret';
const clientToken = 'isolated-client-api-key';
const networkXml = (port: number) => `<NetworkConfiguration><InternalHttpPort>${port}</InternalHttpPort><LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses><AutoDiscovery>false</AutoDiscovery><EnablePublishedServerUriByRequest>true</EnablePublishedServerUriByRequest></NetworkConfiguration>`;
const portableMountContract = {
  mounts: [{ mountId: 'isolated-media', identityRoot: 'Z:\\Isolated', accessRoot: '/media', pathStyle: 'windows',
    caseSensitive: false, returnPolicy: 'required' }]
};
async function setup(t: import('node:test').TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'storage-bootstrap-'));
  const calls: Array<{ url: undefined | string; headers: { authorization?: string; cookie?: unknown }; body: string }> = [];
  let slow = false, heldRead: PromiseWithResolvers<void> | undefined;
  // This is an HTTP protocol fixture, not an actual AList service.
  const server = http.createServer(async (request, response) => {
    const parts = []; for await (const part of request) parts.push(part);
    calls.push({ url: request.url, headers: request.headers, body: Buffer.concat(parts).toString() });
    if (request.url === '/api/fs/get') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ code: 200, data: { name: 'media.wav', is_dir: false, size: 10, raw_url: `http://127.0.0.1:${listeningPort(server)}/raw` } }));
      return;
    }
    response.setHeader('Content-Type', 'audio/wav'); response.setHeader('Accept-Ranges', 'bytes');
    response.setHeader('Content-Length', '10');
    if (heldRead) {
      const { promise } = heldRead;
      heldRead = undefined;
      response.write('0');
      await promise;
      if (!response.destroyed) response.end('123456789');
      return;
    }
    if (slow) { response.write('0'); return; }
    const range = /^bytes=(\d+)-(\d+)$/u.exec(request.headers.range ?? '');
    if (range) {
      const bytes = Buffer.from('0123456789').subarray(Number(range[1]), Number(range[2]) + 1);
      response.writeHead(206, { 'Content-Range': `bytes ${range[1]}-${range[2]}/10`, 'Content-Length': bytes.length });
      response.end(bytes); return;
    }
    response.end('0123456789');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const configuration = { instances: [{ id: 'source', type: 'alist', config: {
    baseUrl: `http://127.0.0.1:${listeningPort(server)}`, credentialRef: 'ISOLATED_ALIST_TOKEN', directoryPasswordRef: 'ISOLATED_DIRECTORY_PASSWORD',
  } as { baseUrl: string; credentialRef: string; directoryPasswordRef: string; token?: typeof token } }],
    mounts: [{ path: '/media', instanceId: 'source', root: '/library', capabilities: {} }],
    prefixes: [{ identityRoot: 'Z:\\Isolated', accessRoot: '/media', style: 'windows', caseSensitive: false, returnAccess: 'Protocol fixture only; native return access has not been verified.' }],
    bindings: [{ itemId: mediaId, accessPath: '/media/media.wav' }] };
  const filename = path.join(directory, 'storage.json');
  await writeFile(filename, JSON.stringify(configuration));
  t.after(async () => { server.closeAllConnections(); await new Promise<Error | undefined>(resolve => server.close(resolve)); await rm(directory, { recursive: true }); });
  return { directory, filename, configuration, calls, environment: { ISOLATED_ALIST_TOKEN: token, ISOLATED_DIRECTORY_PASSWORD: 'isolated-directory-password' }, slow: () => { slow = true; },
    holdNextRead: () => (heldRead = Promise.withResolvers<void>()).resolve };
}

async function setupWebDav(t: import('node:test').TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'storage-bootstrap-webdav-'));
  const calls: Array<{ method: undefined | string; url: undefined | string; authorization: undefined | string; destination: undefined | string | string[]; overwrite: undefined | string | string[]; body: Buffer<ArrayBuffer> }> = [];
  const objects = new Map<string, Buffer<ArrayBuffer>>([
    ['/dav-a/library/movie.bin', Buffer.from('film')],
    ['/dav-b/archive/clip.bin', Buffer.from('clip')],
  ] satisfies [unknown, unknown][]);
  const collections = new Set<undefined | string>();
  let pendingPut: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | null;
  const server = http.createServer(async (request, response) => {
    const parts = []; for await (const part of request) parts.push(part);
    calls.push({ method: request.method, url: request.url, authorization: request.headers.authorization,
      destination: (request.headers.destination as undefined | string | string[]), overwrite: request.headers.overwrite, body: Buffer.concat(parts) });
    if (request.method === 'PROPFIND') {
      const bytes = objects.get(request.url!);
      if (!bytes) { response.writeHead(404); response.end(); return; }
      const href = String(request.url).replaceAll('&', '&amp;');
      response.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
      response.end(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"><d:response>`
        + `<d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${bytes.length}</d:getcontentlength>`
        + `<d:getetag>&quot;bootstrap-v1&quot;</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status>`
        + `</d:propstat></d:response></d:multistatus>`);
      return;
    }
    if (request.method === 'MKCOL') {
      if (collections.has(request.url)) { response.writeHead(405); response.end(); return; }
      collections.add(request.url); response.writeHead(201); response.end(); return;
    }
    if (request.method === 'PUT') {
      if (pendingPut) {
        const gate = pendingPut;
        pendingPut = null;
        gate.entered.resolve();
        await gate.release.promise;
      }
      const parent = request.url!.slice(0, request.url!.lastIndexOf('/'));
      if (!collections.has(parent)) { response.writeHead(409); response.end(); return; }
      objects.set(request.url!, Buffer.concat(parts)); response.writeHead(201); response.end(); return;
    }
    if (request.method === 'MOVE') {
      const destination = new URL((request.headers.destination as string | URL));
      if (destination.origin !== `http://127.0.0.1:${listeningPort(server)}`) { response.writeHead(403); response.end(); return; }
      if (!objects.has(request.url!)) { response.writeHead(404); response.end(); return; }
      if (request.headers.overwrite !== 'F' || objects.has(destination.pathname)) { response.writeHead(412); response.end(); return; }
      objects.set(destination.pathname, objects.get(request.url!)!); objects.delete(request.url!);
      response.writeHead(201); response.end(); return;
    }
    if (request.method === 'DELETE') {
      if (!collections.delete(request.url)) { response.writeHead(404); response.end(); return; }
      for (const key of objects.keys()) if (key.startsWith(request.url + '/')) objects.delete(key);
      response.writeHead(204); response.end(); return;
    }
    response.writeHead(405); response.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${listeningPort(server)}`;
  const configuration = {
    instances: [
      { id: 'dav-a', type: 'webdav', config: { baseUrl: `${origin}/dav-a/`, credentialRef: 'DAV_A_AUTH', pageSize: 2,
        capabilities: { create: true, replace: true } } as { baseUrl: string; credentialRef: string; pageSize: number; capabilities: { create: boolean; replace: boolean; } } & { username?: string } },
      { id: 'dav-b', type: 'webdav', config: { baseUrl: `${origin}/dav-b/`, credentialRef: 'DAV_B_AUTH' } as { baseUrl: string; credentialRef: string } & { username?: string ; capabilities?: { write: boolean; } | { create: boolean; replace: boolean; }; } },
    ],
    mounts: [
      { path: '/first', instanceId: 'dav-a', root: '/library', capabilities: { create: true } as MountCapabilityDeclaration },
      { path: '/second', instanceId: 'dav-b', root: '/archive', capabilities: {} as MountCapabilityDeclaration },
    ],
    prefixes: [], bindings: [],
  };
  const filename = path.join(directory, 'storage.json');
  await writeFile(filename, JSON.stringify(configuration));
  t.after(async () => { server.closeAllConnections(); await new Promise<Error | undefined>(resolve => server.close(resolve)); await rm(directory, { recursive: true }); });
  return { calls, objects, collections, origin, configuration, environment: { DAV_A_AUTH: 'Basic alpha-secret', DAV_B_AUTH: 'Basic beta-secret' }, filename,
    holdNextPut() { return pendingPut = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }; } };
}

test('configured VFS performs authenticated AList API requests without passing secrets to object reads', async t => {
  const fixture = await setup(t);
  const storage = await openStorageFixture(t, fixture.filename, { environment: fixture.environment });
  t.after(() => storage.close());
  const accessPath = storage.identityMap.resolve(testDouble<import('../../src/storage/identity-mapping.js').IdentityReference>({ itemId: mediaId.replaceAll('-', '').toUpperCase() }));
  assert.equal(accessPath, '/media/media.wav');
  assert.equal(storage.identityMap.resolve({ identityPath: 'z:\\isolated\\media.wav', style: 'windows' }), accessPath);
  const handle = await storage.vfs.openRead(accessPath, { range: { start: 2, end: 5 } });
  const chunks: Array<Uint8Array<ArrayBuffer | SharedArrayBuffer>> = []; try { for await (const chunk of handle.stream) chunks.push(chunk); } finally { await handle.close(); }
  assert.equal(Buffer.concat(chunks).toString(), '2345');
  assert.equal(fixture.calls[0].headers.authorization, token);
  assert.equal(JSON.parse(fixture.calls[0].body).password, 'isolated-directory-password');
  for (const snapshot of [JSON.stringify(storage.configuration()), await readFile(fixture.filename, 'utf8')]) {
    assert.ok(!snapshot.includes(token) && !snapshot.includes(fixture.environment.ISOLATED_DIRECTORY_PASSWORD));
    assert.ok(snapshot.includes('ISOLATED_DIRECTORY_PASSWORD'));
  }
  const invalid = structuredClone(fixture.configuration);
  invalid.instances[0].config.directoryPasswordRef = 'MISSING_DIRECTORY_PASSWORD';
  await assert.rejects(storage.configure(invalid), /missing or invalid/u);
  Object.assign(invalid.instances[0].config, { password: 'inline' });
  await assert.rejects(storage.configure(invalid), /unsupported fields/u);
  assert.equal(fixture.calls[1].headers.authorization, undefined);
  assert.equal(fixture.calls[1].headers.cookie, undefined);
  assert.equal(JSON.stringify(storage.identityMap.exportState()).includes(token), false);
  await storage.close(); await storage.close();
  await assert.rejects(storage.vfs.stat(accessPath), { code: 'closed' });
});

test('configured storage fails closed when runtime paths drift from PostgreSQL portable state', async t => {
  const fixture = await setup(t);
  const storage = await openStorageFixture(t, fixture.filename, {
    environment: fixture.environment,
    portableMountContract,
  });
  assert.deepEqual(storage.portableMountContract, portableMountContract);
  await storage.close();

  fixture.configuration.prefixes[0].identityRoot = 'Y:\\Drifted';
  await writeFile(fixture.filename, JSON.stringify(fixture.configuration));
  await assert.rejects(openStorageFixture(t, fixture.filename, {
    environment: fixture.environment,
    portableMountContract,
  }), /differ from the persisted portable VFS mount contract/u);
  assert.equal(fixture.calls.length, 0);
});

test('open identity-path file readers retain their original storage generation', async t => {
  const fixture = await setup(t);
  const storage = await openStorageFixture(t, fixture.filename, { environment: fixture.environment });
  const old = storage.vfs.resolve('/media/media.wav');
  const release = fixture.holdNextRead();
  let handle: Awaited<ReturnType<typeof storage.mediaFileSystem.openRead>> | undefined;
  try {
    handle = await storage.mediaFileSystem.openRead('Z:\\Isolated\\media.wav', { signal: t.signal });
    assert.ok(Symbol.asyncIterator in handle.stream);
    const stream = handle.stream[Symbol.asyncIterator]();
    assert.equal(Buffer.from((await stream.next()).value).toString(), '0');
    await storage.configure(fixture.configuration);
    assert.notEqual(storage.vfs.resolve('/media/media.wav').adapter, old.adapter);
    assert.equal((await old.adapter.stat(old.path)).kind, 'file');
    release();
    const remaining = [];
    for (let next = await stream.next(); !next.done; next = await stream.next()) remaining.push(next.value);
    assert.equal(Buffer.concat(remaining).toString(), '123456789');
  } finally { release(); await handle?.close(); }
});

test('lazy identity streams retain their generation until consumed, destroyed or shut down', async t => {
  const fixture = await setup(t);
  const storage = await openStorageFixture(t, fixture.filename, { environment: fixture.environment });
  const identity = 'Z:\\Isolated\\media.wav';
  const stream = storage.mediaFileSystem.createReadStream(identity);
  const abandoned = storage.mediaFileSystem.createReadStream(identity);
  const next = structuredClone(fixture.configuration);
  next.mounts[0].root = '/replacement';
  await storage.configure(next);
  assert.equal(fixture.calls.length, 0);
  try {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), '0123456789');
    assert.ok(fixture.calls.some(call => call.body.includes('/library/media.wav')));
  } finally { stream.destroy(); await storage.close(); }
  assert.equal(abandoned.closed, true);
});

test('storage keeps unavailable instances recoverable and rejects invalid configuration without exposing secrets', async t => {
  const fixture = await setup(t);
  const environment = {};
  const storage = await openStorageFixture(t, fixture.filename, { environment });
  t.after(() => storage.close());
  assert.equal(storage.status().find(instance => instance.id === 'source')!.available, false);
  await assert.rejects(storage.configure(fixture.configuration), (error: { message: string | Array<unknown> }) => /missing or invalid/u.test((failureProperty(error, 'message') as string)) && !(failureProperty(error, 'message') as Array<unknown>).includes(token));
  Object.assign(environment, fixture.environment);
  await storage.configure(fixture.configuration);
  assert.equal(storage.status().find(instance => instance.id === 'source')!.available, true);
  fixture.configuration.instances[0].config.credentialRef = token + '!';
  await assert.rejects(storage.configure(fixture.configuration), (error: { message: string | Array<unknown> }) => /credentialRef/u.test((failureProperty(error, 'message') as string)) && !(failureProperty(error, 'message') as Array<unknown>).includes(token));
  await writeFile(fixture.filename, `{"credentialRef":"${token}", invalid}`);
  await assert.rejects(openStorageFixture(t, fixture.filename), error => failureProperty(error, 'message') === 'Storage configuration contains invalid JSON.');
  fixture.configuration.instances[0].config.credentialRef = 'ISOLATED_ALIST_TOKEN';
  fixture.configuration.instances[0].config.token = token;
  await assert.rejects(storage.configure(fixture.configuration), /unsupported fields/u);
  assert.equal(fixture.calls.length, 0);
});

test('a failed reload restores the previously published storage configuration and permits another change', async t => {
  const fixture = await setup(t), storage = await openStorageFixture(t, fixture.filename, { environment: fixture.environment });
  const previous = storage.configuration(), next = structuredClone(previous);
  next.mounts.find(mount => mount.path === '/media')!.root = '/replacement';
  const observed: string[] = [], failure = new Error('Runtime rejected the replacement.');
  const unsubscribe = storage.subscribe(() => {
    const selected = storage.vfs.resolve('/media/media.wav').path;
    observed.push(selected);
    if (selected === '/replacement/media.wav') throw failure;
  });
  await assert.rejects(storage.configure(next), error => error === failure);
  assert.deepEqual(observed, ['/replacement/media.wav', '/library/media.wav']);
  assert.deepEqual(storage.configuration(), previous);
  assert.deepEqual(JSON.parse(await readFile(fixture.filename, 'utf8')), previous);
  unsubscribe();
  await storage.configure(next);
  assert.equal(storage.vfs.resolve('/media/media.wav').path, '/replacement/media.wav');
});

test('configured WebDAV instances keep credentials, roots and mount capabilities independent', async t => {
  const fixture = await setupWebDav(t);
  const storage = await openStorageFixture(t, fixture.filename, { environment: fixture.environment });
  t.after(() => storage.close());

  assert.equal((await storage.vfs.stat('/first/movie.bin')).size, 4n);
  assert.equal((await storage.vfs.stat('/second/clip.bin')).size, 4n);
  assert.equal(fixture.calls[0].url, '/dav-a/library/movie.bin');
  assert.equal(fixture.calls[0].authorization, fixture.environment.DAV_A_AUTH);
  assert.equal(fixture.calls[1].url, '/dav-b/archive/clip.bin');
  assert.equal(fixture.calls[1].authorization, fixture.environment.DAV_B_AUTH);
  assert.equal(storage.vfs.capabilities('/first/new.bin').create, true);
  assert.equal(storage.vfs.capabilities('/first/new.bin').replace, false);
  assert.equal(storage.vfs.capabilities('/second/new.bin').create, false);

  const writeStart = fixture.calls.length;
  await storage.vfs.write('/first/new.bin', Buffer.from('new'), { overwrite: false });
  const created = fixture.calls.slice(writeStart);
  assert.deepEqual(created.map(call => call.method), ['MKCOL', 'PUT', 'MOVE', 'DELETE']);
  assert.ok(created.every(call => call.authorization === fixture.environment.DAV_A_AUTH));
  assert.equal(created[2].destination, `${fixture.origin}/dav-a/library/new.bin`);
  assert.equal(created[2].overwrite, 'F');
  assert.deepEqual(fixture.objects.get('/dav-a/library/new.bin'), Buffer.from('new'));
  assert.equal(fixture.collections.size, 0);
  await assert.rejects(storage.vfs.write('/first/new.bin', Buffer.from('loser'), { overwrite: false }), { code: 'already-exists' });
  assert.deepEqual(fixture.objects.get('/dav-a/library/new.bin'), Buffer.from('new'));
  assert.equal(fixture.collections.size, 0);
  assert.deepEqual([...fixture.objects.keys()].sort(), ['/dav-a/library/movie.bin', '/dav-a/library/new.bin', '/dav-b/archive/clip.bin']);
  const calls = fixture.calls.length;
  await assert.rejects(storage.vfs.write('/first/new.bin', Buffer.from('replace')), { code: 'not-supported' });
  await assert.rejects(storage.vfs.write('/second/new.bin', Buffer.from('create'), { overwrite: false }), { code: 'not-supported' });
  assert.equal(fixture.calls.length, calls);
});

test('a WebDAV write already in progress publishes to the original mount after reconfiguration', { timeout: 30000 }, async t => {
  const fixture = await setupWebDav(t);
  const storage = await openStorageFixture(t, fixture.filename, { environment: fixture.environment });
  const gate = fixture.holdNextPut(), bytes = Buffer.from('original mount');
  const pending = storage.vfs.write('/first/held.bin', bytes, { overwrite: false });
  try {
    await Promise.race([gate.entered.promise, pending.then(() => assert.fail('Write completed before PUT'))]);
    const next = structuredClone(fixture.configuration);
    next.mounts[0].root = '/replacement';
    await storage.configure(next);
    gate.release.resolve();
    await pending;
    assert.deepEqual(fixture.objects.get('/dav-a/library/held.bin'), bytes);
    assert.equal(fixture.objects.has('/dav-a/replacement/held.bin'), false);
    assert.equal(fixture.collections.size, 0);
  } finally { gate.release.resolve(); await storage.close(); }
});

test('WebDAV configuration rejects unsupported fields, missing credentials and mount capability elevation', async t => {
  const fixture = await setupWebDav(t);
  const environment = { DAV_A_AUTH: fixture.environment.DAV_A_AUTH };
  const storage = await openStorageFixture(t, fixture.filename, { environment });
  t.after(() => storage.close());
  assert.equal(storage.status().find(instance => instance.id === 'dav-b')!.available, false);
  const configure = () => storage.configure(fixture.configuration);

  await assert.rejects(configure(), /missing or invalid/u);
  Object.assign(environment, fixture.environment);
  fixture.configuration.instances[1].config.credentialRef = 'DAV_B_AUTH';
  fixture.configuration.instances[0].config.username = 'legacy-user';
  await assert.rejects(configure(), /unsupported fields/u);
  delete fixture.configuration.instances[0].config.username;
  fixture.configuration.instances[0].config.capabilities = { write: true };
  await assert.rejects(configure(), /capabilities/u);
  fixture.configuration.instances[0].config.capabilities = { create: true, replace: true };
  assert.ok(Reflect.deleteProperty(fixture.configuration.mounts[0], 'capabilities'));
  await assert.rejects(configure(), /capabilities object/u);
  fixture.configuration.mounts[0].capabilities = { delete: true };
  await assert.rejects(configure(), /cannot exceed/u);
  assert.equal(fixture.calls.length, 0);
});

async function isolatedInstance(fixture: Pick<Awaited<ReturnType<typeof setup>>, 'directory' | 'environment' | 'filename'>, t: import('node:test').TestContext) {
  const directory = path.join(fixture.directory, 'instance');
  const databasePath = path.join(directory, 'data/data/jellyfin.db');
  await mkdir(path.dirname(databasePath), { recursive: true });
  await mkdir(path.join(directory, 'config'));
  await writeFile(path.join(directory, 'config/system.xml'), '<ServerConfiguration><IsStartupWizardCompleted>true</IsStartupWizardCompleted><EnableLegacyAuthorization>true</EnableLegacyAuthorization></ServerConfiguration>');
  await writeFile(path.join(directory, 'config/network.xml'), networkXml(0));
  await writeFile(path.join(directory, 'data/data/device.txt'), '0123456789abcdef0123456789abcdef');
  const source = new SqliteDatabase(process.env.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE!, { readOnly: true, requireMigrationHistory: true });
  try { await source.snapshot(databasePath); } finally { source.close(); }
  const database = new SqliteDatabase(databasePath);
  const connectionString = process.env.MEDIAMANAGER_TEST_POSTGRES;
  const schema = `runtime_bootstrap_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  let postgres: Awaited<ReturnType<typeof PostgresDatabase.open>> | undefined;
  try {
    // Keep the pinned native schema/history while making this production fixture
    // contain only paths governed by its one explicit portable mount.
    database.database.exec('PRAGMA foreign_keys = OFF');
    try {
      database.database.exec('BEGIN');
      for (const table of nativeModel.tables) database.database.exec(`DELETE FROM ${q(table.name)}`);
      database.database.exec('COMMIT');
    } catch (error) {
      database.database.exec('ROLLBACK');
      throw error;
    } finally { database.database.exec('PRAGMA foreign_keys = ON'); }
    const item = Object.fromEntries(tableDefinition('BaseItems').columns.map(column => [column.name, column.nullable ? null : column.clrType === 'bool' ? false : ''] as const));
    database.insert('BaseItems', { ...item, Id: mediaId, Path: 'Z:\\Isolated\\media.wav', Name: 'Isolated file', MediaType: 'Audio', Type: 'MediaBrowser.Controller.Entities.Audio.Audio', RunTimeTicks: 1000000n, Data: '{"Container":"wav"}' });
    database.insert('ApiKeys', { AccessToken: clientToken, Name: 'Isolated client', DateCreated: '2026-09-26 00:00:00', DateLastActivity: '2026-09-26 00:00:00' });
    postgres = await PostgresDatabase.open({ connectionString, schema, create: true });
    t.after(async () => {
      const cleanup = await PostgresDatabase.open({ connectionString, schema });
      try { await cleanup.client.query(`DROP SCHEMA ${q(schema)}, ${q(`${schema}__mm`)} CASCADE`); }
      finally { await cleanup.close(); }
    });
    await transferDatabase(database, postgres, { instanceBinding: {
      serverId: '0123456789abcdef0123456789abcdef',
      originIdentityDigest: 'a'.repeat(64)
    }, portableMountContract });
  } finally {
    database.close();
    await postgres?.close();
  }
  return { ...fixture.environment, MEDIAMANAGER_INSTANCE: directory, MEDIAMANAGER_STORAGE: fixture.filename,
    MEDIAMANAGER_POSTGRES: connectionString, MEDIAMANAGER_POSTGRES_SCHEMA: schema,
    JELLYFIN_FFMPEG: validationExecutable('ffmpeg') };
}

test('production entry uses PostgreSQL and configured storage, then closes active raw reads before HTTP shutdown', {
  skip: !process.env.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE || !process.env.MEDIAMANAGER_TEST_POSTGRES,
  timeout: 30000
}, async t => {
  const fixture = await setup(t);
  const environment = await isolatedInstance(fixture, t);
  const errors: string[] = [];
  const started: { owner?: RuntimeOwner } = {};
  const application = await startProductionInstance({ environment, onApplication: value => { started.owner = value; },
    onError: error => errors.push(error instanceof Error ? error.message : String(error)) });
  t.after(() => application.close());
  assert.equal(started.owner, application);
  for (const key of ['configuration', 'networkConfiguration', 'implementedRoutes']) {
    assert.equal(typeof Object.getOwnPropertyDescriptor(application, key)?.get, 'function');
  }
  const origin = `http://127.0.0.1:${application.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
  const headers = { Authorization: `MediaBrowser Token="${clientToken}"` };
  const response = await fetch(`${origin}/Items/${mediaId.replaceAll('-', '')}/File`, { headers });
  assert.equal(response.status, 200); assert.equal(await response.text(), '0123456789');
  fixture.slow();
  const ongoing = await fetch(`${origin}/Items/${mediaId.replaceAll('-', '')}/File`, { headers });
  const reader = ongoing.body!.getReader();
  assert.equal((await reader.read()).value!.length, 1);
  const remainder = reader.read().catch(error => error);
  await application.close(); await application.close();
  const interrupted = await remainder;
  assert.ok(interrupted instanceof Error || interrupted.done);
  assert.ok(application.networkHost.listeners.every(entry => !entry.server.listening));
  assert.equal(errors.some(message => message.includes(token)), false);
  const reopened = await PostgresDatabase.open({ connectionString: environment.MEDIAMANAGER_POSTGRES,
    schema: environment.MEDIAMANAGER_POSTGRES_SCHEMA });
  await reopened.close();
});

test('saving storage configuration keeps active HTTP file reads on their original generation', {
  skip: !process.env.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE || !process.env.MEDIAMANAGER_TEST_POSTGRES,
  timeout: 30000,
}, async t => {
  const fixture = await setup(t);
  const application = await startProductionInstance({ environment: await isolatedInstance(fixture, t) });
  t.after(() => application.close());
  const origin = `http://127.0.0.1:${application.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
  const request = (route: string, options = {} as { headers?: unknown ; method?: string;  body?: string; }) => fetch(origin + route, { ...options,
    headers: { Authorization: `MediaBrowser Token="${clientToken}"`, ...(options.headers as object) }, signal: t.signal });
  const route = `/Items/${mediaId.replaceAll('-', '')}/File`, configRoute = '/Storage/Configuration';
  const vfs = application.mediaStorage.vfs;
  let definition = await (await request(configRoute)).json();
  for (const changeOtherMount of [false, true]) {
    const old = vfs.resolve('/media/media.wav'), release = fixture.holdNextRead();
    try {
      const first = await request(route);
      assert.equal(first.status, 200);
      assert.equal(first.headers.get('content-length'), '10');
      const reader = first.body!.getReader();
      assert.equal(Buffer.from((await reader.read()).value!).toString(), '0');

      if (changeOtherMount) {
        const other = path.join(fixture.directory, 'other');
        await mkdir(other);
        await writeFile(path.join(other, 'marker.txt'), 'unrelated mount');
        definition.instances.push({ id: 'unrelated', type: 'local', config: { root: other, writable: false } });
        definition.mounts.push({ path: '/unrelated', instanceId: 'unrelated', capabilities: {} });
      }
      const save = await request(configRoute, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(definition) });
      assert.equal(save.status, 200);
      definition = await save.json();
      assert.notEqual(vfs.resolve('/media/media.wav').adapter, old.adapter);
      assert.equal((await old.adapter.stat(old.path)).kind, 'file');
      if (changeOtherMount) assert.equal((await vfs.stat('/unrelated/marker.txt')).kind, 'file');
      const fresh = await request(route);
      assert.equal(fresh.status, 200);
      assert.equal(await fresh.text(), '0123456789');

      release();
      const chunks: Array<Buffer<ArrayBuffer>> = [];
      for (let next = await reader.read(); !next.done; next = await reader.read()) chunks.push(Buffer.from(next.value));
      reader.releaseLock();
      assert.equal(Buffer.concat(chunks).toString(), '123456789');
      const deadline = Date.now() + 2000;
      await assert.rejects(async () => {
        while (Date.now() < deadline) { await old.adapter.stat(old.path); await delay(10, undefined, { signal: t.signal }); }
      }, { code: 'closed' });
    } finally { release(); }
  }
});

test('production startup returns port errors and releases PostgreSQL resources for a subsequent start', {
  skip: !process.env.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE || !process.env.MEDIAMANAGER_TEST_POSTGRES,
  timeout: 30000
}, async t => {
  const fixture = await setup(t);
  const environment = await isolatedInstance(fixture, t);
  const filename = path.join(environment.MEDIAMANAGER_INSTANCE, 'config/network.xml');
  const initialNetwork = await readFile(filename);
  const rejectsPort = (port: number, code: string) => assert.rejects(startProductionInstance({ environment }), error => {
    t.diagnostic(JSON.stringify({ operation: 'startup-network-xml', port, error: errorObservation(error) }));
    assert.equal(failureProperty(error, 'code'), code);
    return true;
  });
  await writeFile(filename, networkXml(-1));
  await rejectsPort(-1, 'ERR_SOCKET_BAD_PORT');
  const occupied = http.createServer(); occupied.listen(0, '127.0.0.1'); await once(occupied, 'listening');
  t.after(() => { if (occupied.listening) return new Promise<Error | undefined>(resolve => occupied.close(resolve)); });
  await writeFile(filename, networkXml(listeningPort(occupied)));
  await rejectsPort(listeningPort(occupied), 'EADDRINUSE');
  await new Promise<Error | undefined>(resolve => occupied.close(resolve));
  await writeFile(filename, initialNetwork);
  const retry = await startProductionInstance({ environment });
  await retry.close();
  assert.ok(retry.networkHost.listeners.every(entry => !entry.server.listening));
});
