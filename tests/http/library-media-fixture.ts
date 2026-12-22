import { requireFixture } from '../helpers/required-fixture.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { tableDefinition } from '../../src/database/model.js';
import { createRuntime } from '../../src/runtime.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { knownAncestorIgnoreIdentityMap } from '../library/ignore-namespace-fixture.ts';
import { parseConfigurationXml } from '../../src/core/configuration-xml.js';

export const ids = Object.fromEntries(['folder', 'collection', 'movie', 'hidden', 'series', 'season', 'episode', 'direct', 'linked', 'userRoot']
  .map((name, index) => [name, `82000000-0000-0000-0000-${String(index + 1).padStart(12, '0')}`] as const));
const blank = (table: string) => Object.fromEntries(tableDefinition(table).columns.filter(column => !column.generated).map(column => [column.name,
  column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : column.clrType === 'long' ? 0n : 0] as const));
export const row = <Value extends object = {}>(name: string, Type: string, values: Value = {} as Value) => ({ ...blank('BaseItems'), Id: ids[name], Type: `MediaBrowser.Controller.Entities.${Type}`,
  Name: name, CleanName: name, SortName: name, Data: '{}', ...values });

export async function setupItemLibrary(t: import('node:test').TestContext, { writable = true, saveLocal = true, max, localOnly = false, localPreviews = false, localImageProvider = false }: {
  writable?: boolean; saveLocal?: boolean; max?: number; localOnly?: boolean; localPreviews?: boolean; localImageProvider?: boolean;
} = {}) {
  const schema = `item_edit_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const connectionString = process.env.MEDIAMANAGER_TEST_POSTGRES;
  const database = await PostgresDatabase.open({ connectionString, schema, create: true, max });
  const instanceRoot = await mkdtemp(path.join(os.tmpdir(), 'item-edit-'));
  const programDataPath = path.join(instanceRoot, 'data'), configurationDirectoryPath = path.join(instanceRoot, 'config');
  await mkdir(path.join(programDataPath, 'data'), { recursive: true }); await mkdir(configurationDirectoryPath);
  await writeFile(path.join(programDataPath, 'data', 'device.txt'), 'a'.repeat(32));
  const systemXml = '<ServerConfiguration><ServerName>ItemEdit</ServerName><ContentTypes/><!-- retained --><Extension key="a&gt;b"><![CDATA[<ContentTypes>leave untouched</ContentTypes>]]></Extension></ServerConfiguration>';
  await writeFile(path.join(configurationDirectoryPath, 'system.xml'), systemXml);
  await writeFile(path.join(configurationDirectoryPath, 'network.xml'), '<NetworkConfiguration><InternalHttpPort>0</InternalHttpPort><LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses><AutoDiscovery>false</AutoDiscovery><EnablePublishedServerUriByRequest>true</EnablePublishedServerUriByRequest></NetworkConfiguration>');
  const storage = new StorageRegistry(); storage.registerType('fixture', () => new MemoryStorageAdapter());
  const adapter = await storage.createInstance('fixture', 'fixture', {});
  const vfs = new VirtualFileSystem(storage);
  vfs.mount({ path: '/media', instanceId: 'fixture', capabilities: writable ? {
    create: true, replace: true, delete: true, conditionalWrite: true, mkdir: localPreviews,
  } : {} });
  const identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: 'Z:\\EditMedia', accessRoot: '/media', style: 'windows', returnAccess: 'isolated metadata edit fixture' });
  const ignoreIdentityMap = await knownAncestorIgnoreIdentityMap({ registry: storage, vfs, identityMap,
    identityRoots: ['Z:\\EditMedia'], adapterType: 'fixture' });
  const libraryOptions = new Map([[ids.collection.replaceAll('-', ''), { SaveLocalMetadata: saveLocal, MetadataSavers: ['Nfo'],
    ...localPreviews && { SaveTrickplayWithMedia: true },
    ...localOnly && { TypeOptions: [{ Type: 'Movie', MetadataFetchers: ['Nfo'] }] } }]] satisfies [unknown, unknown][]);
  const errors: unknown[] = [];
  const configuration = { ...parseConfigurationXml(Buffer.from(systemXml), 'server'), UICulture: 'en-US',
    MetadataCountryCode: 'US', IsStartupWizardCompleted: true, ContentTypes: [] };
  const runtime = await createRuntime({ database, programDataPath, configurationDirectoryPath, configuration,
    imageOptions: { allowPrivateAddresses: localImageProvider },
    serverId: 'item-edit-test', vfs, identityMap, ignoreIdentityMap, libraryOptions, onError: error => errors.push(error) });
  t.after(async () => {
    const failures = [];
    for (const release of [() => runtime.close(), () => storage.close(), () => database.close(), async () => {
      const cleanup = await PostgresDatabase.open({ connectionString, schema });
      try { await cleanup.client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await cleanup.client.query(`DROP SCHEMA IF EXISTS "${schema}__mm" CASCADE`); }
      finally { await cleanup.close(); }
    }, async () => {
      assert.equal(path.dirname(instanceRoot), os.tmpdir());
      await rm(instanceRoot, { recursive: true, force: true });
    }]) {
      try { await release(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Metadata edit fixture cleanup failed.');
  });
  const roots = await database.rows('BaseItems');
  const root = roots.find(item => item.Type === 'MediaBrowser.Controller.Entities.AggregateFolder');
  const userRoot = await database.insert('BaseItems', row('userRoot', 'UserRootFolder', { IsFolder: true }));
  runtime.library.options.userRoot = userRoot;
  await database.insert('BaseItems', row('folder', 'Folder', { IsFolder: true, Path: 'Z:\\EditMedia', ParentId: root!.Id }));
  await database.insert('BaseItems', row('collection', 'CollectionFolder', { IsFolder: true, ParentId: userRoot.Id,
    Data: JSON.stringify({ PhysicalFolderIds: [ids.folder], PhysicalLocationsList: ['Z:\\EditMedia'], CollectionType: 'movies' }) }));
  await database.insert('BaseItems', row('movie', 'Movies.Movie', { Path: 'Z:\\EditMedia\\movie.mkv', ParentId: ids.folder, TopParentId: ids.folder,
    MediaType: 'Video', IsInMixedFolder: true, RunTimeTicks: 9007199254740993n, DateCreated: '2020-01-01 00:00:00',
    ...localOnly && { DateLastRefreshed: '2020-01-02 00:00:00' },
    Data: '{"VideoType":"VideoFile","Extension":{"precision":9007199254740993}}' }));
  await database.insert('BaseItems', row('hidden', 'Movies.Movie', { Path: 'Z:\\EditMedia\\hidden.mkv', ParentId: ids.folder, TopParentId: ids.folder,
    MediaType: 'Video', Tags: 'secret', IsInMixedFolder: true }));
  await adapter.write!('/movie.mkv', Buffer.from('media'));
  await adapter.write!('/hidden.mkv', Buffer.from('hidden'));
  const created = await runtime.users.createUser({ Name: 'EditAdmin', Password: 'admin-password' });
  const originalUser = requireFixture(await runtime.users.getUser(created.Id), 'persisted test user');
  await runtime.users.updatePolicy(created.Id, { ...originalUser.Policy, IsAdministrator: true, EnableAllFolders: true, BlockedTags: ['secret'] });
  const user = await runtime.users.getUser(created.Id);
  const login = await runtime.authentication.login({ Username: 'EditAdmin', Pw: 'admin-password' }, {
    Client: 'ItemEditTest', Device: 'Test', DeviceId: 'item-edit-admin', Version: '1'
  }, { remoteEndPoint: '127.0.0.1' });
  await runtime.users.createUser({ Name: 'Reader', Password: 'reader-password' });
  const readerLogin = await runtime.authentication.login({ Username: 'Reader', Pw: 'reader-password' }, {
    Client: 'ItemEditTest', Device: 'Test', DeviceId: 'item-edit-reader', Version: '1'
  }, { remoteEndPoint: '127.0.0.1' });
  const key = await runtime.apiKeys.create('Item edit test');
  await runtime.start();
  const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port}`;
  const authorization = (token: string | null): Record<string, string> => token
    ? { Authorization: `MediaBrowser Client="ItemEditTest", Device="Test", DeviceId="item-edit-device", Version="1", Token="${token}"` } : {};
  const post = (id: string, json: string, token: string | null = login.AccessToken, prefix = '', tag?: string) =>
    fetch(`${origin}${prefix}/Items/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json',
      ...authorization(token), ...(tag === undefined ? {} : { 'If-Match': tag }) }, body: json });
  const editor = (id: string, headers: Record<string, string> = {}, token = login.AccessToken) =>
    fetch(`${origin}/Items/${id}/MetadataEditor`, { headers: { ...authorization(token), ...headers } });
  return { runtime, database, adapter, vfs, user, post, editor, login, readerLogin, key, errors, instanceRoot, configurationDirectoryPath, systemXml, origin };
}
