import { requireFixture, fixtureValue } from '../helpers/required-fixture.ts';

import type { MetadataItemEvent } from '../../src/metadata/update-host.js';
import { MetadataRegistry } from '../../src/metadata/registry.js';

import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fileSystem from 'node:fs/promises';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { tableDefinition } from '../../src/database/model.js';
import { createRuntime } from '../../src/runtime.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { parseLosslessJson } from '../../src/core/json.js';
import { bindItemUpdate } from '../../src/http/item-update-binding.js';
import { readInstanceConfiguration } from '../../src/configuration.js';
import { stringifyNativeJson } from '../../src/core/json.js';
import { knownAncestorIgnoreIdentityMap } from '../library/ignore-namespace-fixture.ts';
import { parseConfigurationXml, readConfigurationDocument } from '../../src/core/configuration-xml.js';

const lifecycleNative: typeof import('../metadata/fixtures/editor-lifecycle/native.json') = JSON.parse(await readFile(new URL('../metadata/fixtures/editor-lifecycle/native.json', import.meta.url), 'utf8'));
const lifecycleInput: typeof import('../metadata/fixtures/editor-lifecycle/input.json') = JSON.parse(await readFile(new URL('../metadata/fixtures/editor-lifecycle/input.json', import.meta.url), 'utf8'));

const ids = Object.fromEntries(['folder', 'collection', 'movie', 'hidden', 'series', 'season', 'episode', 'direct', 'linked', 'userRoot']
  .map((name, index) => [name, `82000000-0000-0000-0000-${String(index + 1).padStart(12, '0')}`] as const));
const blank = (table: string) => Object.fromEntries(tableDefinition(table).columns.filter(column => !column.generated).map(column => [column.name,
  column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : column.clrType === 'long' ? 0n : 0] as const));
const row = <Value extends object = {}>(name: string, Type: string, values: Value = {} as Value) => ({ ...blank('BaseItems'), Id: ids[name], Type: `MediaBrowser.Controller.Entities.${Type}`,
  Name: name, CleanName: name, SortName: name, Data: '{}', ...values });
const read = async (vfs: VirtualFileSystem, pathname: string) => {
  const handle = await vfs.openRead(pathname);
  try { const chunks: Array<Uint8Array<ArrayBuffer | SharedArrayBuffer>> = []; for await (const bytes of handle.stream) chunks.push(bytes); return Buffer.concat(chunks); }
  finally { await handle.close(); }
};
const body = (text: string | null | undefined) => bindItemUpdate(parseLosslessJson(text!), text);

async function setup(t: import('node:test').TestContext, { writable = true, saveLocal = true, max, localOnly = false }: {
  writable?: boolean; saveLocal?: boolean; max?: number; localOnly?: boolean;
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
  vfs.mount({ path: '/media', instanceId: 'fixture', capabilities: writable ? { create: true, replace: true, delete: true, conditionalWrite: true } : {} });
  const identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: 'Z:\\EditMedia', accessRoot: '/media', style: 'windows', returnAccess: 'isolated metadata edit fixture' });
  const ignoreIdentityMap = await knownAncestorIgnoreIdentityMap({ registry: storage, vfs, identityMap,
    identityRoots: ['Z:\\EditMedia'], adapterType: 'fixture' });
  const libraryOptions = new Map([[ids.collection.replaceAll('-', ''), { SaveLocalMetadata: saveLocal, MetadataSavers: ['Nfo'],
    ...localOnly && { TypeOptions: [{ Type: 'Movie', MetadataFetchers: ['Nfo'] }] } }]] satisfies [unknown, unknown][]);
  const errors: unknown[] = [];
  const configuration = { ...parseConfigurationXml(Buffer.from(systemXml), 'server'), UICulture: 'en-US',
    MetadataCountryCode: 'US', IsStartupWizardCompleted: true, ContentTypes: [] };
  const runtime = await createRuntime({ database, programDataPath, configurationDirectoryPath, configuration,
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

{
  const dialect = 'postgres';
  const options = { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES };
  test('Jellyfin and Emby editors can explicitly clear a previously set 3D format', options, async t => {
    const { post, database } = await setup(t);
    for (const prefix of ['', '/emby']) {
      const edit = (Video3DFormat: string) => post(ids.movie,
        JSON.stringify({ Name: 'Film', Overview: 'Saved by the editor', Video3DFormat }), undefined, prefix);
      assert.equal((await edit('MVC')).status, 204);
      assert.equal((await edit('unsupported')).status, 400);
      assert.equal((await edit(' ')).status, 400);
      const [stereo] = await database.rows('BaseItems', { where: { Id: ids.movie } });
      assert.match(stereo.Data!, /"Video3DFormat"/u);
      assert.equal((await edit('')).status, 204);
      const [item] = await database.rows('BaseItems', { where: { Id: ids.movie } });
      assert.equal(item.Overview, 'Saved by the editor');
      assert.doesNotMatch(item.Data!, /"Video3DFormat"/u);
    }
  });
  test('Emby linked names override stale lists and tag lookup pages include only visible media', options, async t => {
    const { origin, post, login, key, readerLogin, user } = await setup(t, { saveLocal: false });
    const data = (path: string, token = login.AccessToken, client = 'Emby Web') => fetch(origin + '/emby' + path,
      { headers: { Authorization: `MediaBrowser Client="${client}", Device="Test", DeviceId="item-edit-device", Version="1", Token="${token}"` } });
    const get = async (path: string, token?: string, client?: string) => {
      const response = await data(path, token, client);
      assert.equal(response.status, 200, path);
      return response.json();
    };
    const detail = '/Items/' + ids.movie;
    const edits = { Name: 'Mountain', Tags: ['Old label'], Genres: ['Adventure'],
      TagItems: [{ Name: 'Dawn hills' }, { Name: 'Dawn country' }], GenreItems: [{ Name: 'Documentary' }] };
    assert.equal((await post(ids.movie, JSON.stringify(edits))).status, 204);
    const jellyfin = await get(detail, undefined, 'Jellyfin Web');
    assert.deepEqual(jellyfin.Tags, edits.Tags);
    assert.deepEqual(jellyfin.Genres, edits.Genres);
    assert.ok(!Object.hasOwn(jellyfin, 'TagItems'));
    const edit = (body: object) => post(ids.movie, JSON.stringify(body), login.AccessToken, '/emby');
    assert.equal((await edit(edits)).status, 204);
    assert.equal((await post(ids.hidden, JSON.stringify({ Name: 'Hidden', Tags: ['secret', 'Dawn private'] }), key.AccessToken)).status, 204);
    const movie = await get(detail);
    assert.deepEqual(movie.Genres, ['Documentary']);
    assert.deepEqual(movie.GenreItems.map((row: { Name: string }) => row.Name), movie.Genres);
    assert.deepEqual(movie.TagItems.map((row: { Name: string }) => row.Name), ['Dawn hills', 'Dawn country']);
    const [hills, country] = movie.TagItems;
    for (const tag of movie.TagItems) assert.match(tag.Id, /^[a-f0-9]{32}$/u);
    const path = '/Tags?SearchTerm=Dawn&IncludeItemTypes=Movie';
    assert.deepEqual(await get(path + '&Limit=1'), { Items: [country], TotalRecordCount: 0 });
    const page = path + '&EnableTotalRecordCount=true&Limit=1';
    assert.deepEqual(await get(page + '&StartIndex=1'), { Items: [hills], TotalRecordCount: 0 });
    assert.deepEqual(await get(page + '&StartIndex=2'), { Items: [], TotalRecordCount: 0 });
    assert.deepEqual(await get(page + '&SortOrder=Descending'), { Items: [hills], TotalRecordCount: 0 });
    const variants = ['/Tags', '/Tags?IncludeItemTypes=Movie', '/Tags?UserId=' + user!.Id];
    const matches: Record<string, string[]> = {}, expected: Record<string, string[]> = {};
    for (const [index, root] of variants.entries()) {
      for (const [term, result] of [['', [country, hills]], ['Dawn', [country, hills]], ['hills', [hills]], ['HILLS', [hills]]] as const) {
        const key = index + '/' + term;
        const url = root + (term ? (root.includes('?') ? '&' : '?') + 'SearchTerm=' + term : '');
        matches[key] = (await get(url)).Items.map((row: { Name: string }) => row.Name);
        expected[key] = result.map(row => row.Name);
      }
    }
    assert.deepEqual(matches, expected);
    const unrestricted = await get(path + '&EnableTotalRecordCount=true', readerLogin.AccessToken);
    assert.equal(unrestricted.TotalRecordCount, 0);
    assert.deepEqual(unrestricted.Items.map((row: { Name: string }) => row.Name), ['Dawn country', 'Dawn hills', 'Dawn private']);
    const hidden = unrestricted.Items.find((entry: { Name: string }) => entry.Name === 'Dawn private');
    assert.ok(hidden);
    const byTag = '/Items?Recursive=true&IncludeItemTypes=Movie&Fields=Tags&TagIds=';
    assert.deepEqual((await get(byTag + hidden.Id)).Items, []);
    const found = await get(byTag + hills.Id + ',' + country.Id);
    assert.equal(found.TotalRecordCount, 1);
    assert.equal(found.Items[0].Id, movie.Id);
    assert.deepEqual(found.Items[0].TagItems, movie.TagItems);
    assert.equal((await edit({ ...edits, TagItems: [{ Id: country.Id }] })).status, 400);
    assert.deepEqual((await get(detail)).TagItems, movie.TagItems);
    assert.equal((await edit({ ...edits, TagItems: [], GenreItems: [] })).status, 204);
    assert.deepEqual((await get(detail)).TagItems, []);
    assert.deepEqual((await get(detail)).Genres, []);
    assert.deepEqual(await get(page), { Items: [], TotalRecordCount: 0 });
  });

  test(`${dialect}: item details serialize field locks by name and retain unknown enum ordinals`, options, async t => {
    const { post, origin, login, database } = await setup(t);
    const names = ['Cast', 'Genres', 'ProductionLocations', 'Studios', 'Tags', 'Name', 'Overview', 'Runtime', 'OfficialRating'];
    const read = async (prefix: string) => {
      const response = await fetch(origin + prefix + '/Items/' + ids.movie, {
        headers: { Authorization: 'MediaBrowser Token="' + login.AccessToken + '"' },
      });
      assert.equal(response.status, 200);
      return (await response.json()).LockedFields;
    };
    assert.equal((await post(ids.movie, JSON.stringify({ Name: 'Locked fields', LockedFields: names }))).status, 204);
    assert.deepEqual((await read('')).sort(), [...names].sort());
    await database.insert('BaseItemMetadataFields', { ItemId: ids.movie, Id: 41 });
    const withUnknown = await read('/emby');
    assert.deepEqual(withUnknown.sort(), [...names, 41].sort());
    assert.equal((await post(ids.movie, JSON.stringify({ Name: 'Locked fields', LockedFields: ['Tags', 'Name'] }))).status, 204);
    assert.deepEqual((await read('')).sort(), ['Name', 'Tags']);
  });

  test('Emby movie locks survive a native edit, local metadata refresh and explicit removal', options, async t => {
    const { origin, post, login, adapter, vfs, runtime } = await setup(t, { localOnly: true });
    const readItem = async (prefix = '/emby') => {
      const response = await fetch(origin + prefix + '/Items/' + ids.movie, {
        headers: { Authorization: 'MediaBrowser Token="' + login.AccessToken + '"' },
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    const locked = ['Name', 'OriginalTitle', 'SortName', 'CommunityRating', 'CriticRating', 'Tagline', 'PremiereDate', 'ProductionYear'];
    const values = { Name: 'In the hills', OriginalTitle: 'The mountain', ForcedSortName: 'Hills first', CommunityRating: 8.5,
      CriticRating: 83, Taglines: ['On the way'], ProductionYear: 2011, PremiereDate: '2011-07-14T00:00:00Z' };
    const save = (fields: (string | number)[], prefix = '/emby') =>
      post(ids.movie, JSON.stringify({ ...values, LockedFields: fields }), login.AccessToken, prefix);
    assert.equal((await save(locked, '')).status, 400);
    assert.equal((await save(['SortName', 'Invented'])).status, 400);
    assert.equal((await save(locked)).status, 204);
    const native = await readItem('');
    assert.equal(native.SortName, 'hills first');
    assert.equal((await readItem()).SortName, 'Hills first');
    const nativeFields = ['Name', 0x454d0001, 0x454d0002, 0x454d0003, 0x454d0004, 0x454d0005, 0x454d0006, 0x454d0007];
    assert.deepEqual(native.LockedFields.sort(), [...nativeFields].sort());
    assert.equal((await save(native.LockedFields, '')).status, 204);
    assert.deepEqual((await readItem()).LockedFields.sort(), [...locked].sort());
    const nfo = (await read(vfs, '/media/movie.nfo')).toString();
    assert.deepEqual(nfo.match(/<lockedfields>([^<]*)<\/lockedfields>/iu)?.[1].split('|').sort(), nativeFields.map(String).sort());

    const refresh = async (text: string) => {
      // Replacing everything intentionally bypasses a local provider when its
      // saver is enabled. A locked NFO makes the provider's metadata authoritative.
      await adapter.write!('/movie.nfo', Buffer.from('<movie><lockdata>true</lockdata><title>New name</title><originaltitle>New original</originaltitle>'
        + '<sorttitle>Sort last</sorttitle><rating>4.5</rating><criticrating>44</criticrating><tagline>New line</tagline>'
        + '<premiered>2002-05-07</premiered><year>2002</year><plot>' + text + '</plot></movie>'));
      await runtime.metadata!.refresh(ids.movie, { MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'None' });
      const result = await readItem();
      assert.equal(result.Overview, text);
      assert.equal(result.LockData, true);
      return result;
    };
    const imported = await refresh('An unlocked plot');
    for (const key of Object.keys(values)) assert.deepEqual(imported[key], native[key], key);
    assert.deepEqual(imported.LockedFields.sort(), [...locked].sort());
    assert.equal((await save([])).status, 204);
    const free = await refresh('Refreshed again');
    assert.deepEqual(free.LockedFields, []);
    assert.equal(free.Name, 'New name');
    assert.equal(free.OriginalTitle, 'New original');
    assert.equal(free.ForcedSortName, 'Sort last');
    assert.deepEqual(free.Taglines, ['New line']);
    assert.equal(free.CommunityRating, 4.5);
    assert.equal(free.CriticRating, 44);
    assert.equal(free.ProductionYear, 2002);
    assert.equal(free.PremiereDate.slice(0, 10), '2002-05-07');
  });

  test(`${dialect}: metadata HTTP edits preserve precision, relations, sidecars and elevation`, options, async t => {
    const { runtime, database, vfs, post, readerLogin, key } = await setup(t);
    const events: MetadataItemEvent [] = []; runtime.metadataUpdates.on('ItemUpdated', event => events.push(event));
    const json = '{"Name":"Edited title","ForcedSortName":"Forced","Genres":["Drama","DRAMA"],"Tags":[" Tag ","tag"],"People":[{"Name":" Actor ","Role":" Lead ","Type":"Actor","SortOrder":4}],"ProviderIds":{"Tmdb":" 42 ","UnknownProvider":" preserved "},"LockedFields":["Name","Tags"],"DateCreated":"2024-01-02T03:04:05.1234567Z","PremiereDate":"2023-03-04T00:00:00Z","AspectRatio":"16:9","RunTimeTicks":10,"LockData":true}';
    assert.equal((await post(ids.movie, json, readerLogin.AccessToken)).status, 403);
    assert.equal((await post(ids.movie, json, null)).status, 401);
    assert.equal((await post(ids.hidden, json)).status, 404);
    assert.equal((await post(ids.movie, '{"IndexNumber":"bad","IndexNumber":1}')).status, 400);
    assert.equal((await post(ids.movie, 'null')).status, 400);
    assert.equal((await post(ids.movie, json)).status, 204);
    const item = (await database.rows('BaseItems', { where: { Id: ids.movie } }))[0];
    assert.equal(item.Name, 'Edited title'); assert.equal(item.SortName, 'forced');
    assert.equal(item.DateCreated, '2024-01-02 03:04:05.1234567');
    assert.equal(item.RunTimeTicks, 9007199254740993n); assert.equal(item.IsLocked, true);
    assert.equal(item.Genres, 'Drama'); assert.equal(item.Tags, 'Tag');
    const itemData = parseLosslessJson(item.Data!) as string | number | bigint | boolean | object | null;
    assert.equal(Object.hasOwn((itemData as object & Record<string, unknown>), 'Extension'), false, 'typed native JSON drops undeclared extension data');
    assert.equal(fixtureValue(itemData, "AspectRatio"), '16:9');
    const people = await database.rows('PeopleBaseItemMap', { where: { ItemId: ids.movie } });
    assert.equal(people.length, 1); assert.equal(people[0].Role, 'Lead'); assert.equal(people[0].SortOrder, null);
    assert.equal((await database.rows('Peoples', { where: { Id: people[0].PeopleId } }))[0].Name, 'Actor');
    assert.deepEqual((await database.rows('BaseItemMetadataFields', { where: { ItemId: ids.movie } })).map(row => row.Id).sort(), [4, 5]);
    assert.deepEqual((await database.rows('BaseItemProviders', { where: { ItemId: ids.movie } })).map(row => [row.ProviderId, row.ProviderValue]).sort(), [['Tmdb', '42'], ['UnknownProvider', 'preserved']]);
    assert.ok((await vfs.list('/media')).entries.some(entry => entry.name === 'movie.nfo'), JSON.stringify((await vfs.list('/media')).entries.map(entry => entry.name)));
    const xml = (await read(vfs, '/media/movie.nfo')).toString();
    assert.match(xml, /<title>Edited title<\/title>/u); assert.match(xml, /<name>Actor<\/name>/u); assert.match(xml, /<role>Lead<\/role>/u);
    assert.equal(events.length, 1); assert.equal(events[0].UpdateReason, 16);
    assert.equal((await post(ids.hidden, '{"Name":"API key edit"}', key.AccessToken)).status, 204);
    assert.equal((await database.rows('BaseItems', { where: { Id: ids.hidden } }))[0].Name, 'API key edit');
  });

  test('a conditional refresh checks the visible editor revision at admission and runs off the writer connection', options, async t => {
    const { editor, runtime, origin, database, adapter, vfs, login, readerLogin } = await setup(t, { localOnly: true, max: 1 });
    const revision = async () => {
      const current = await editor(ids.movie);
      assert.equal(current.status, 200);
      await current.arrayBuffer();
      const tag = current.headers.get('etag');
      assert.ok(tag);
      return tag;
    };
    const refresh = (tag: string, id = ids.movie, token = login.AccessToken) => fetch(
      origin + '/Items/' + id + '/Refresh?MetadataRefreshMode=FullRefresh&ImageRefreshMode=None', {
        method: 'POST', headers: { Authorization: 'MediaBrowser Token="' + token + '"', 'If-Match': tag },
      });
    const queued = t.mock.method(runtime.metadata!, 'queue');
    const initial = await revision();
    assert.equal((await refresh(initial, ids.movie, readerLogin.AccessToken)).status, 403);
    assert.equal((await refresh(initial, ids.hidden)).status, 404);
    assert.equal((await refresh('W/' + initial)).status, 412);
    const nfo = Buffer.from('<movie><title>Local film</title><plot>From the sidecar</plot><lockdata>true</lockdata></movie>');
    await adapter.write!('/movie.nfo', nfo);
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const admit = runtime.metadataEditor.admitRefresh.bind(runtime.metadataEditor);
    t.mock.method(runtime.metadataEditor, 'admitRefresh', async (...args: Parameters<typeof admit>) => {
      entered.resolve();
      await resume.promise;
      return admit(...args);
    });
    const stale = refresh(initial);
    try {
      await Promise.race([entered.promise, stale.then(response => assert.fail('Unexpected response ' + response.status))]);
      await runtime.library.store.transaction(async session => {
        assert.equal(await session.update('BaseItems', { Id: ids.movie }, { Overview: 'Concurrent edit' }), 1n);
      });
    } finally { resume.resolve(); }
    assert.equal((await stale).status, 412);
    assert.equal(queued.mock.callCount(), 0);
    assert.deepEqual(await read(vfs, '/media/movie.nfo'), nfo);
    assert.equal((await refresh(await revision())).status, 204);
    await runtime.metadata!.drain();
    assert.equal(queued.mock.callCount(), 1);
    const [film] = await database.rows('BaseItems', { where: { Id: ids.movie } });
    assert.equal(film.Overview, 'From the sidecar');
    assert.equal(film.Name, 'Local film');
  });

  test(`${dialect}: editor validators cover simultaneous saves, independent credits, access and sidecars`, options, async t => {
    const { editor, post, readerLogin, database, runtime, vfs } = await setup(t, { max: 1 });
    const revision = async () => {
      const response = await editor(ids.movie);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), JSON.parse(stringifyNativeJson(await runtime.metadataEditor.get(ids.movie))!));
      const tag = response.headers.get('etag');
      assert.ok(tag && /^"[0-9a-f]{64}"$/.test(tag));
      return tag;
    };
    const initial = await revision();
    assert.equal((await editor(ids.movie, { 'If-None-Match': 'W/' + initial })).status, 304);
    assert.equal((await editor(ids.movie, { 'If-Match': '"stale"' })).status, 412);
    assert.equal((await editor(ids.movie, { 'If-Match': 'bad' }, readerLogin.AccessToken)).status, 403);
    assert.equal((await editor(ids.hidden, { 'If-Match': initial })).status, 404);
    const edit = (name: string, tag: string, id = ids.movie, token?: string) => post(id, JSON.stringify({
      Name: name, People: [{ Name: name + ' Actor', Role: name + ' Role', Type: 'Actor' }],
      ProviderIds: { Tmdb: '123' }, LockedFields: ['Tags'], Tags: [name],
    }), token, '', tag);
    assert.equal((await edit('Denied', 'bad', ids.movie, readerLogin.AccessToken)).status, 403);
    assert.equal((await edit('Hidden', initial, ids.hidden)).status, 404);
    assert.equal((await edit('Malformed', 'bad')).status, 400);
    assert.equal((await edit('Weak', 'W/' + initial)).status, 412);
    assert.equal(await revision(), initial);
    const outcomes = await Promise.all(['One', 'Two'].map(async name => ({ name, status: (await edit(name, initial)).status })));
    assert.deepEqual(outcomes.map(outcome => outcome.status).sort(), [204, 412]);
    const winner = outcomes.find(outcome => outcome.status === 204)!.name;
    const [item] = await database.rows('BaseItems', { where: { Id: ids.movie } });
    assert.equal(item.Name, winner);
    const after = await revision();
    assert.notEqual(after, initial);
    const xml = await read(vfs, '/media/movie.nfo');
    assert.ok(xml.toString().includes(`<name>${winner} Actor</name>`));
    const credits = await database.rows('PeopleBaseItemMap', { where: { ItemId: ids.movie } });
    assert.deepEqual(credits.map(row => row.Role), [winner + ' Role']);
    const { ItemId, PeopleId, Role } = credits[0];
    await runtime.library.store.transaction(async session => {
      assert.equal(await session.update('PeopleBaseItemMap', { ItemId, PeopleId, Role }, { SortOrder: 17 }), 1n);
    });
    const reordered = await revision();
    assert.notEqual(reordered, after);
    assert.equal((await edit('Outdated', after)).status, 412);
    await runtime.library.store.transaction(async session => {
      assert.equal(await session.update('Peoples', { Id: PeopleId }, { Name: 'Independent update' }), 1n);
    });
    const changed = await revision();
    assert.notEqual(changed, reordered);
    assert.equal((await edit('Outdated', reordered)).status, 412);
    assert.equal((await post(ids.movie, '{"Name":"Stale title"}', undefined, '', initial)).status, 412);
    assert.deepEqual(await database.rows('BaseItems', { where: { Id: ids.movie } }), [item]);
    assert.deepEqual(await database.rows('PeopleBaseItemMap', { where: { ItemId } }), [{ ...credits[0], SortOrder: 17 }]);
    assert.equal((await database.rows('Peoples', { where: { Id: PeopleId } }))[0].Name, 'Independent update');
    assert.deepEqual(await read(vfs, '/media/movie.nfo'), xml);
    assert.equal((await edit('Final', initial + ', ' + changed)).status, 204);
    assert.equal((await database.rows('BaseItems', { where: { Id: ids.movie } }))[0].Name, 'Final');
  });

  test(`${dialect}: a conditional edit rechecks the repository after asynchronous saver validation`, options, async t => {
    const { editor, post, runtime, vfs, database } = await setup(t, { max: 1 });
    const registry = runtime.metadataUpdates.registry;
    assert.ok(registry instanceof MetadataRegistry);
    const initial = await editor(ids.movie);
    assert.equal(initial.status, 200);
    await initial.arrayBuffer();
    const tag = initial.headers.get('etag');
    assert.ok(tag);
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    registry.register({ id: 'editor-revision', name: 'Conditional edit', providers: [{
      id: 'editor-revision-saver', name: 'Nfo', kind: 'saver', itemTypes: ['Movie'],
      isEnabledFor: () => true,
      async validateSave() { entered.resolve(); await resume.promise; },
      async save() { assert.fail('A conflicting edit cannot reach the saver.'); },
    }] });
    const edit = post(ids.movie, '{"Name":"Superseded"}', undefined, '', tag);
    try {
      await Promise.race([entered.promise, edit.then(response => assert.fail('Unexpected preflight response ' + response.status))]);
      await runtime.library.store.transaction(async session => {
        assert.equal(await session.update('BaseItems', { Id: ids.movie }, { Overview: 'New repository value' }), 1n);
      }, { lockTimeoutMs: 4000 });
      resume.resolve();
      assert.equal((await edit).status, 412);
      const [movie] = await database.rows('BaseItems', { where: { Id: ids.movie } });
      assert.equal(movie.Name, 'movie');
      assert.equal(movie.Overview, 'New repository value');
      await assert.rejects(vfs.stat('/media/movie.nfo'), { code: 'not-found' });
    } finally {
      resume.resolve();
      await Promise.allSettled([edit]);
      registry.unregister('editor-revision');
    }
  });

  test(`${dialect}: a held saver preflight leaves the sole request connection free and rejects a superseded edit`, options, async t => {
    const { runtime, database, vfs, user } = await setup(t, { max: 1 });
    const registry = runtime.metadataUpdates.registry;
    assert.ok(registry instanceof MetadataRegistry);
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    registry.register({ id: 'controlled-edit-preflight', name: 'Controlled edit preflight', providers: [{
      id: 'controlled-edit-saver', name: 'Nfo', kind: 'saver', itemTypes: ['Movie'],
      isEnabledFor: () => true,
      async validateSave() { entered.resolve(); await resume.promise; },
      async save() {},
    }] });
    const edit = runtime.itemUpdates.update(ids.movie, body('{"Name":"Superseded title"}'), { user });
    const rejected = assert.rejects(edit, { code: 'metadata-conflict', status: 409 });
    void rejected.catch(() => {});
    try {
      await Promise.race([entered.promise, edit.then(() => assert.fail('The edit never entered saver validation.'))]);
      await runtime.library.store.transaction(async session => {
        assert.equal(await session.update('BaseItems', { Id: ids.hidden }, { Name: 'Independent writer' }), 1n);
        assert.equal(await session.update('BaseItems', { Id: ids.movie }, { Overview: 'New repository value' }), 1n);
      }, { lockTimeoutMs: 4000 });
      resume.resolve();
      await rejected;
      const [movie] = await database.rows('BaseItems', { where: { Id: ids.movie } });
      assert.equal(movie.Name, 'movie');
      assert.equal(movie.Overview, 'New repository value');
      assert.equal((await database.rows('BaseItems', { where: { Id: ids.hidden } }))[0].Name, 'Independent writer');
      await assert.rejects(vfs.stat('/media/movie.nfo'), { code: 'not-found' });
    } finally {
      resume.resolve();
      await Promise.allSettled([edit, rejected]);
      registry.unregister('controlled-edit-preflight');
    }
  });

  test(`${dialect}: read-only NFO rejects edits before database or event changes`, options, async t => {
    const { runtime, database, post } = await setup(t, { writable: false });
    const before = await database.rows('BaseItems');
    const events: MetadataItemEvent [] = []; runtime.metadataUpdates.on('ItemUpdated', event => events.push(event));
    assert.equal((await post(ids.movie, '{"Name":"Rejected","People":[{"Name":"Rejected actor","Type":"Actor"}]}')).status, 500);
    assert.deepEqual(await database.rows('BaseItems'), before); assert.deepEqual(events, []);
    assert.deepEqual(await database.rows('PeopleBaseItemMap', { where: { ItemId: ids.movie } }), []);
  });

  test(`${dialect}: a repeated edit with an existing read-only NFO rejects people before their independent commit`, options, async t => {
    const { runtime, database, vfs, user } = await setup(t);
    await runtime.itemUpdates.update(ids.movie, body('{"Name":"Saved title"}'), { user });
    const capability = vfs.capabilities.bind(vfs);
    vfs.capabilities = pathname => ({ ...capability(pathname), create: false, replace: false, delete: false });
    const before = await database.rows('BaseItems'), people = await database.rows('Peoples'), nfo = await read(vfs, '/media/movie.nfo');
    await assert.rejects(runtime.itemUpdates.update(ids.movie, body('{"Name":"Saved title","People":[{"Name":"Blocked actor","Type":"Actor"}]}'), { user }));
    assert.deepEqual(await database.rows('BaseItems'), before);
    assert.deepEqual(await database.rows('Peoples'), people);
    assert.deepEqual(await database.rows('PeopleBaseItemMap', { where: { ItemId: ids.movie } }), []);
    assert.deepEqual(await read(vfs, '/media/movie.nfo'), nfo);
  });

  test(`${dialect}: failed item persistence retains the native earlier NFO and people commits`, options, async t => {
    const { runtime, database, adapter, vfs, user } = await setup(t);
    const original = Buffer.from('<movie><title>Original</title><custom>retained</custom></movie>');
    const update = database.update.bind(database);
    for (const existing of [true, false]) {
      if (existing) await adapter.write!('/movie.nfo', original);
      else await adapter.delete!('/movie.nfo');
      const before = await database.rows('BaseItems');
      let notified = false; const onUpdate = () => { notified = true; }; runtime.metadataUpdates.on('ItemUpdated', onUpdate);
      database.update = async (table, where, changes) => { if (table === 'BaseItems' && where.Id === ids.movie) throw new Error('Injected item persistence failure'); return update(table, where, changes); };
      await assert.rejects(runtime.itemUpdates.update(ids.movie, body('{"Name":"Failed title","People":[{"Name":"New actor","Type":"Actor"}]}'), { user }), /Injected item persistence failure/u);
      database.update = update;
      assert.deepEqual((await database.rows('BaseItems')).filter(item => item.Type !== 'MediaBrowser.Controller.Entities.Person'), before.filter(item => item.Type !== 'MediaBrowser.Controller.Entities.Person')); assert.equal(notified, false);
      assert.equal((await database.rows('PeopleBaseItemMap', { where: { ItemId: ids.movie } })).length, 1);
      const nfo = (await read(vfs, '/media/movie.nfo')).toString();
      assert.match(nfo, /<title>Failed title<\/title>/u);
      assert.match(nfo, /<name>New actor<\/name>/u);
      if (existing) assert.match(nfo, /<custom>retained<\/custom>/u);
      runtime.metadataUpdates.off('ItemUpdated', onUpdate);
    }
  });

  test(`${dialect}: saver acknowledgement failure continues the native item save and preserves later competing writes`, options, async t => {
    const { runtime, database, adapter, vfs, user } = await setup(t);
    const original = Buffer.from('<movie><title>Original</title></movie>');
    await adapter.write!('/movie.nfo', original);
    const write = adapter.write!.bind(adapter);
    let fail = true;
    adapter.write = async (...args) => { const result = await write!(...args); if (fail && args[0] === '/movie.nfo') { fail = false; throw new Error('Injected lost acknowledgement'); } return result; };
    await runtime.itemUpdates.update(ids.movie, body('{"Name":"Attempted"}'), { user });
    assert.match((await read(vfs, '/media/movie.nfo')).toString(), /<title>Attempted<\/title>/u);
    assert.equal((await database.rows('BaseItems', { where: { Id: ids.movie } }))[0].Name, 'Attempted');
    adapter.write = write;
    const before = await database.rows('BaseItems');
    const update = database.update.bind(database); const competing = Buffer.from('<movie><title>Other writer</title></movie>');
    database.update = async (table, where, changes) => {
      if (table === 'BaseItems' && where.Id === ids.movie) { await write!('/movie.nfo', competing); throw new Error('Injected database failure after competing write'); }
      return update(table, where, changes);
    };
    await assert.rejects(runtime.itemUpdates.update(ids.movie, body('{"Name":"Attempted again"}'), { user }), /Injected database failure after competing write/u);
    database.update = update;
    assert.deepEqual(await read(vfs, '/media/movie.nfo'), competing); assert.deepEqual(await database.rows('BaseItems'), before);
  });

  test(`${dialect}: series edits persist native child propagation and recursive lock order`, options, async t => {
    const { runtime, database, adapter, vfs, user } = await setup(t);
    await adapter.mkdir!('/Show'); await adapter.mkdir!('/Show/Season 1');
    await adapter.write!('/Show/Season 1/episode.mkv', Buffer.from('episode'));
    await adapter.write!('/Show/direct.mkv', Buffer.from('direct'));
    await database.insert('BaseItems', row('series', 'TV.Series', { Path: 'Z:\\EditMedia\\Show', IsFolder: true, ParentId: ids.folder,
      TopParentId: ids.folder, Name: 'Old series', IsLocked: true, Tags: 'Old|keep', Data: '{"DisplayOrder":"Aired"}' }));
    await database.insert('BaseItems', row('season', 'TV.Season', { Path: 'Z:\\EditMedia\\Show\\Season 1', IsFolder: true, ParentId: ids.series,
      TopParentId: ids.folder, SeriesId: ids.series, OfficialRating: 'R', Tags: 'Old|keep|child', IsLocked: true }));
    await database.insert('BaseItems', row('episode', 'TV.Episode', { Path: 'Z:\\EditMedia\\Show\\Season 1\\episode.mkv', ParentId: ids.season,
      TopParentId: ids.folder, SeasonId: ids.season, SeriesId: ids.series, OfficialRating: 'R', Tags: 'Old|keep', IsLocked: true, MediaType: 'Video' }));
    await database.insert('BaseItems', row('direct', 'TV.Episode', { Path: 'Z:\\EditMedia\\Show\\direct.mkv', ParentId: ids.series,
      TopParentId: ids.folder, SeriesId: ids.series, SeriesName: 'Direct stored name', OfficialRating: 'R', Tags: 'Old', IsLocked: true, MediaType: 'Video' }));
    await database.insert('BaseItemMetadataFields', { ItemId: ids.season, Id: 8 });
    await database.insert('BaseItemMetadataFields', { ItemId: ids.episode, Id: 4 });
    const events: string[] = []; runtime.metadataUpdates.on('ItemUpdated', event => events.push(event.Item.Id));
    await runtime.itemUpdates.update(ids.series, body('{"Name":"Renamed","OfficialRating":"PG","CustomRating":"G","Tags":["KEEP","new"],"DisplayOrder":"aired"}'), { user });
    assert.deepEqual(events, [ids.season, ids.episode, ids.series, ids.direct, ids.season, ids.episode]);
    const season = (await database.rows('BaseItems', { where: { Id: ids.season } }))[0];
    const episode = (await database.rows('BaseItems', { where: { Id: ids.episode } }))[0];
    const direct = (await database.rows('BaseItems', { where: { Id: ids.direct } }))[0];
    assert.equal(season.SeriesName, 'Renamed'); assert.equal(episode.SeriesName, 'Renamed');
    assert.equal(season.OfficialRating, 'R'); assert.equal(episode.OfficialRating, 'PG');
    assert.equal(season.Tags, 'child|KEEP|new'); assert.equal(episode.Tags, 'Old|keep');
    assert.equal(direct.SeriesName, 'Direct stored name'); assert.equal(direct.OfficialRating, 'R');
    assert.equal(season.IsLocked, false); assert.equal(episode.IsLocked, false); assert.equal(direct.IsLocked, false);
    assert.match((await read(vfs, '/media/Show/Season 1/episode.nfo')).toString(), /<showtitle>Renamed<\/showtitle>/u);
    assert.match((await read(vfs, '/media/Show/tvshow.nfo')).toString(), /<title>Renamed<\/title>/u);
  });

  test(`${dialect}: conflicting external metadata preserves the external database write and earlier NFO save`, options, async t => {
    const { runtime, database, adapter, vfs, user } = await setup(t);
    const original = Buffer.from('<movie><title>Original</title></movie>');
    await adapter.write!('/movie.nfo', original);
    const write = adapter.write!.bind(adapter); let conflict = true;
    adapter.write = async (...args) => {
      const result = await write!(...args);
      if (conflict && args[0] === '/movie.nfo') { conflict = false; await database.update('BaseItems', { Id: ids.movie }, { Overview: 'External overview' }); }
      return result;
    };
    const events: MetadataItemEvent [] = []; runtime.metadataUpdates.on('ItemUpdated', event => events.push(event));
    await assert.rejects(runtime.itemUpdates.update(ids.movie, body('{"Name":"Rejected concurrent edit"}'), { user }), { code: 'metadata-conflict' });
    const after = (await database.rows('BaseItems', { where: { Id: ids.movie } }))[0];
    assert.equal(after.Name, 'movie'); assert.equal(after.Overview, 'External overview'); assert.deepEqual(events, []);
    assert.match((await read(vfs, '/media/movie.nfo')).toString(), /<title>Rejected concurrent edit<\/title>/u);
  });

  test(`${dialect}: content-type HTTP editing saves native XML, survives reload and retains unrelated state`, options, async t => {
    const { runtime, database, origin, login, readerLogin, key, instanceRoot, configurationDirectoryPath, systemXml } = await setup(t);
    const request = (id: string, query = '', token: null | string = login.AccessToken) => fetch(`${origin}/Items/${id}/ContentType${query}`, { method: 'POST', headers: {
      ...(token ? { Authorization: `MediaBrowser Client="ItemEditTest", Device="Test", DeviceId="content-type", Version="1", Token="${token}"` } : {}) } });
    const before = await database.rows('BaseItems');
    assert.equal((await request(ids.movie, '?contentType=tvshows', null)).status, 401);
    assert.equal((await request(ids.movie, '?contentType=tvshows', readerLogin.AccessToken)).status, 403);
    assert.equal((await request(ids.hidden, '?contentType=tvshows')).status, 404);
    assert.equal((await request('not-a-guid', '?contentType=tvshows')).status, 400);
    assert.equal((await request(ids.movie, '?contentType=tvshows&contentType=movies', key.AccessToken)).status, 204);
    const expected = [{ Name: 'Z:\\EditMedia', Value: 'tvshows' }];
    assert.deepEqual(runtime.configuration.ContentTypes, expected);
    const after = await readFile(path.join(configurationDirectoryPath, 'system.xml'), 'utf8');
    const document = readConfigurationDocument(Buffer.from(after), 'server');
    const original = readConfigurationDocument(Buffer.from(systemXml), 'server');
    const extension = (node: { name: unknown; attributes: unknown; text: unknown }) => ({ name: node.name, attributes: node.attributes, text: node.text });
    assert.deepEqual(document.node.children.filter(node => node.name === 'Extension').map(extension),
      original.node.children.filter(node => node.name === 'Extension').map(extension));
    assert.equal(document.value!.ServerName, runtime.configuration.ServerName);
    assert.equal(document.value!.UICulture, runtime.configuration.UICulture);
    assert.equal(document.value!.IsStartupWizardCompleted, runtime.configuration.IsStartupWizardCompleted);
    assert.deepEqual((await readInstanceConfiguration(instanceRoot)).configuration.ContentTypes, expected);
    assert.deepEqual(await database.rows('BaseItems'), before);
    assert.equal((await runtime.metadataEditor.get(ids.movie)).ContentType, 'tvshows');
    assert.equal((await request(ids.movie, '?contentType=%20%09')).status, 204);
    assert.deepEqual((await readInstanceConfiguration(instanceRoot)).configuration.ContentTypes, []);
    assert.equal((await request(ids.movie, '?contentType=Custom%26Mixed')).status, 204);
    assert.deepEqual((await readInstanceConfiguration(instanceRoot)).configuration.ContentTypes, [{ Name: 'Z:\\EditMedia', Value: 'Custom&Mixed' }]);
  });

  test(`${dialect}: configuration save failure matches native live state while preserving the old XML`, options, async t => {
    const { runtime, configurationDirectoryPath, user } = await setup(t);
    const before = await readFile(path.join(configurationDirectoryPath, 'system.xml'), 'utf8');
    const failure = Object.assign(new Error('Controlled configuration write admission failure.'), { code: 'EACCES' });
    const configurationStore = requireFixture(runtime.configurationStore, 'initialized configuration store');
    configurationStore.fileSystem = { ...fileSystem, open: async (filename, flags, ...args) => {
      if (flags === 'w' && path.basename(filename) === 'system.xml') throw failure;
      return fileSystem.open(filename, flags, ...args);
    } };
    await assert.rejects(runtime.metadataEditor.updateContentType(ids.movie, 'tvshows', { user }), error =>
      failureProperty(error, 'code') === failure.code && failureProperty(error, 'message') === failure.message);
    assert.deepEqual(runtime.configuration.ContentTypes, lifecycleNative.results.find(entry => entry.name === 'save-configuration-failure')!.contentTypes);
    assert.equal(await readFile(path.join(configurationDirectoryPath, 'system.xml'), 'utf8'), before);
  });

  test(`${dialect}: a live content-type edit changes the next queued folder refresh resolver output`, options, async t => {
    const { runtime, database, adapter, user, instanceRoot } = await setup(t);
    await database.delete('BaseItems', { Id: ids.movie }); await database.delete('BaseItems', { Id: ids.hidden });
    await adapter.delete!('/movie.mkv'); await adapter.delete!('/hidden.mkv'); await adapter.write!('/fresh.mkv', Buffer.from('fresh media'));
    await runtime.metadataEditor.updateContentType(ids.folder, 'homevideos', { user });
    // ProviderManager refreshes the requested Folder, then validates children
    // using its current content type. There is no separate retrying scan plan.
    await runtime.metadata!.queue(ids.folder, { MetadataRefreshMode: 'None', ImageRefreshMode: 'None' });
    await runtime.metadata!.drain();
    const saved = (await database.rows('BaseItems')).find(item => item.Path === 'Z:\\EditMedia\\fresh.mkv');
    assert.ok(saved, 'The actual queued Folder validation discovers the new media.');
    assert.equal(saved.Type, 'MediaBrowser.Controller.Entities.Video');
    assert.equal(saved.MediaType, 'Video');
    assert.equal((fixtureValue((await readInstanceConfiguration(instanceRoot)).configuration.ContentTypes, 0) as Record<string, unknown>).Value, 'homevideos');
  });

  for (const scenario of lifecycleInput.filter(entry => entry.mode === 'people')) test(`${dialect}: native people lifecycle ${scenario.name}`, options, async t => {
    const { runtime, database, user } = await setup(t, { saveLocal: false });
    const targetId = scenario.type === 'Folder' ? ids.folder : scenario.type === 'Series' ? ids.series : ids.movie;
    if (scenario.type === 'Series') await database.insert('BaseItems', row('series', 'TV.Series', { Name: 'Original', IsFolder: true, IsVirtualItem: true, ParentId: ids.folder }));
    const update = database.update.bind(database); let attempted = false;
    database.update = async (table, where, changes) => {
      if (table === 'BaseItems' && where.Id === targetId) {
        attempted = true;
        if (scenario.failItem) throw new Error('Injected item save failure');
      }
      return update(table, where, changes);
    };
    const expected = lifecycleNative.results.find(entry => entry.name === scenario.name);
    let error;
    try { await runtime.itemUpdates.update(targetId, body(scenario.json), { user }); }
    catch (failure) { error = failure; }
    database.update = update;
    if (expected!.error) assert.equal(failureProperty(error, 'message'), expected!.error.Message); else assert.equal(error, undefined);
    assert.equal(attempted, (expected!.calls as readonly string[]).includes('Item'));
    const maps = await database.rows('PeopleBaseItemMap', { where: { ItemId: targetId } });
    const people = await database.rows('Peoples');
    const credits = JSON.parse(stringifyNativeJson(maps.sort((left, right) => left.ListOrder! - right.ListOrder!).map(map => ({
      Name: people.find(person => person.Id === map.PeopleId)!.Name, Type: people.find(person => person.Id === map.PeopleId)!.PersonType,
      Role: map.Role, ListOrder: map.ListOrder, SortOrder: map.SortOrder })))!);
    assert.deepEqual(credits, expected!.credits);
    const stored = (await database.rows('BaseItems', { where: { Id: targetId } }))[0];
    assert.equal(stored.Name, expected!.error ? scenario.type === 'Series' ? 'Original' : 'movie' : 'Attempt');
  });
}
