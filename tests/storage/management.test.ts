import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openStorageFixture } from './configured-fixture.ts';
import { instanceSettings } from '../../src/storage/instance-settings.js';

test('a provider owns its instance declarations and cannot publish secret defaults, invalid scopes or unsupported permissions', () => {
  const declaration = {
    label: 'External storage', defaults: { origin: '' }, scope: ['origin'], required: ['origin', 'access'], permissions: ['create'],
    fields: [{ id: 'origin', label: 'Origin', kind: 'text' }, { id: 'access', label: 'Access', kind: 'secret' }],
  };
  const detached = instanceSettings(declaration)!;
  assert.deepEqual(detached, declaration);
  for (const edit of [
    { ...declaration, scope: ['access'] }, { ...declaration, required: ['missing'] },
    { ...declaration, defaults: { origin: '', access: 'inline' } }, { ...declaration, permissions: ['replace', 'unsupported'] },
    { ...declaration, permissions: ['atomicReplace'] }, { ...declaration, defaults: {} },
    { ...declaration, fields: [{ id: 'origin', label: 'Account', kind: 'text', editor: 'user' }, declaration.fields[1]] },
    { ...declaration, fields: [{ id: 'password', label: 'Password', kind: 'text' }], defaults: { password: '' }, scope: [], required: [] },
  ]) assert.throws(() => instanceSettings(edit), TypeError);
  declaration.fields[1].kind = 'text';
  assert.equal(detached.fields[1].kind, 'secret');
});

test('storage list editors accept hosts or origins according to the provider declaration', () => {
  const declared = (editor: string, values: unknown[]) => ({ label: 'Network', scope: ['hosts'], permissions: [], required: [],
    fields: [{ id: 'hosts', kind: 'json', label: 'Destinations', shape: 'array', editor }], defaults: { hosts: values } });
  for (const [editor, values] of [['http-hosts', ['Home.local', '[::1]', '127.0.0.1']], ['http-origins', ['https://nas:8080']]] as const) {
    const config = declared(editor, [...values]);
    assert.deepEqual(instanceSettings(config), config);
  }
  for (const invalid of ['', 5, null, 'user@host', 'host:80', 'https://host', 'host/path', 'host?secret', '::1', 'host\n']) {
    assert.throws(() => instanceSettings(declared('http-hosts', [invalid])), TypeError);
  }
  for (const editor of ['media-folders', 'unknown']) assert.throws(() => instanceSettings(declared(editor, [])), TypeError);
});

test('adding a library source publishes the connection and its readable mount together', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'library-source-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const filename = path.join(root, 'storage.json'), media = path.join(root, 'media');
  const options = { portableMountContract: { mounts: [] } };
  const storage = await openStorageFixture(t, filename, options);
  const previous = storage.management();
  const add = { action: 'create-library-source', revision: previous.revision, id: 'media', type: 'local',
    values: { root: media, writable: false, createRoot: false }, permissions: [], secrets: {},
    identityRoot: '/archive', style: 'posix', caseSensitive: true, returnAccess: 'Keep the folder mounted.' };
  await assert.rejects(storage.manage(add), { code: 'not-found' });
  assert.deepEqual(storage.management(), previous);
  await mkdir(media);
  await assert.rejects(storage.manage({ ...add, permissions: ['create'] }));
  await assert.rejects(storage.manage({ ...add, identityRoot: '' }));
  assert.deepEqual(storage.management(), previous);
  const saved = await storage.manage(add);
  assert.deepEqual(saved.mounts.find(row => row.instanceId === add.id)?.writes, []);
  await assert.rejects(storage.manage(add));
  await storage.close();
  const reopened = await openStorageFixture(t, filename, options);
  assert.deepEqual(await reopened.mediaFileSystem.readdir('/archive'), []);
});

test('a fresh production contract accepts a first read-only media root and reopens it without locking it', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'first-root-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const filename = path.join(root, 'storage.json'), media = path.join(root, 'media');
  await mkdir(media);
  await writeFile(path.join(media, 'movie.nfo'), 'untouched');
  const options = { portableMountContract: { mounts: [] } };
  const first = await openStorageFixture(t, filename, options);
  const initial = first.management();
  assert.equal(initial.libraryRoots, null);
  const connection = await first.manage({ action: 'create-instance', revision: initial.revision, id: 'Films',
    type: 'local', values: { root: media, writable: false }, permissions: [], secrets: {} });
  const mounted = await first.manage({ action: 'create-mount', revision: connection.revision, instanceId: 'Films',
    identityRoot: '/archive', style: 'posix', purpose: 'library', returnAccess: 'Keep the archive mounted.',
    root: '/', caseSensitive: true, writes: [] });
  const mount = mounted.mounts.find(row => row.identityRoot === '/archive')!;
  assert.equal(mount.removable, true);
  assert.equal(mount.pinned, false);
  assert.deepEqual(mount.writes, []);
  await first.close();
  const reopened = await openStorageFixture(t, filename, options);
  assert.deepEqual(reopened.portableMountContract, { mounts: [] });
  assert.equal(String(await reopened.mediaFileSystem.readFile('/archive/movie.nfo')), 'untouched');
  const removed = await reopened.manage({ action: 'remove-mount', revision: reopened.management().revision, path: mount.path });
  assert.equal(removed.mounts.some(row => row.identityRoot === '/archive'), false);
  assert.equal(await readFile(path.join(media, 'movie.nfo'), 'utf8'), 'untouched');
});

test('reviewed mount changes preserve data, protect application paths, and reset delivery rules only on a source change', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'storage-management-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const filename = path.join(root, 'storage.json');
  const storage = await openStorageFixture(t, filename);
  const edit = (body: object) => storage.manage({ ...body, revision: storage.deliveryStatus().revision });
  const first = path.join(root, 'first'), second = path.join(root, 'second');
  for (const directory of [first, second]) {
    await mkdir(path.join(directory, 'films'), { recursive: true });
    await writeFile(path.join(directory, 'films', 'movie.nfo'), path.basename(directory));
  }
  const connection = { action: 'create-instance', id: 'Films', type: 'local',
    values: { root: first, writable: true }, permissions: [], secrets: {} };
  const initial = await edit(connection);
  const system = initial.mounts.find(row => row.purpose === 'application')!;
  assert.equal(system.removable, false);
  await assert.rejects(edit({ action: 'remove-mount', path: system.path }), TypeError);
  await assert.rejects(edit({ action: 'remove-instance', id: system.instanceId }), TypeError);
  const mount = { action: 'create-mount', identityRoot: 'E:\\View', style: 'windows', purpose: 'library', returnAccess: 'Keep E:',
    root: '/films', instanceId: connection.id, caseSensitive: false, writes: [] };
  const created = await edit(mount);
  const parent = created.mounts.find(row => row.identityRoot === mount.identityRoot)!;
  assert.equal(parent.removable, true);
  assert.deepEqual(parent.writes, []);
  const file = 'E:\\View\\movie.nfo';
  assert.equal(String(await storage.mediaFileSystem.readFile(file)), 'first');
  await assert.rejects(edit(mount), TypeError);
  await assert.rejects(edit({ action: 'remove-instance', id: connection.id }), TypeError);
  const change = { action: 'update-mount', path: parent.path, instanceId: connection.id,
    root: '/films', caseSensitive: false, writes: ['create'] };
  await assert.rejects(edit({ ...change, writes: ['conditionalWrite', 'replace'] }), TypeError);
  const streamDelivery = [{ pathPrefix: '/', mode: 'redirect-proxy' }];
  await storage.updateDelivery({ revision: created.revision, mounts: [{ path: parent.path, streamDelivery }] });
  await edit(change);
  const rules = () => storage.deliveryStatus().mounts.find(row => row.path === parent.path)!.streamDelivery;
  assert.deepEqual(rules(), streamDelivery);
  const nested = await edit({ ...mount, identityRoot: 'E:\\View\\Children', returnAccess: 'Keep subfolder' });
  const child = nested.mounts.find(row => row.identityRoot === 'E:\\View\\Children')!;
  assert.equal(child.returnAccess, 'Keep subfolder');
  assert.equal(child.removable, true);
  assert.equal(nested.mounts.find(row => row.path === parent.path)?.removable, false);
  await assert.rejects(edit({ action: 'remove-mount', path: parent.path }), TypeError);
  await edit({ ...connection, action: 'update-instance', values: { ...connection.values, root: second } });
  assert.deepEqual(rules(), []);
  assert.equal(String(await storage.mediaFileSystem.readFile(file)), 'second');
  await storage.close();
  const reopened = await openStorageFixture(t, filename);
  const detach = (location: string) => reopened.manage({ revision: reopened.deliveryStatus().revision, action: 'remove-mount', path: location });
  assert.equal(String(await reopened.mediaFileSystem.readFile(file)), 'second');
  assert.equal(reopened.management().mounts.find(row => row.path === child.path)?.returnAccess, 'Keep subfolder');
  await detach(child.path);
  await detach(parent.path);
  const removed = await reopened.manage({ revision: reopened.deliveryStatus().revision, action: 'remove-instance', id: connection.id });
  assert.ok(!removed.instances.some(row => row.id === connection.id));
  assert.equal(await readFile(path.join(second, 'films', 'movie.nfo'), 'utf8'), 'second');
});
