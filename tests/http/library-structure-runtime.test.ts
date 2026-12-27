import type { WritableTestDouble } from '../helpers/test-double.ts';
import { requireFixture, fixtureArray, fixtureObject, fixtureRows, fixtureString, fixtureValue } from '../helpers/required-fixture.ts';
import { parseLosslessJson, type LosslessJsonValue } from '../../src/core/json.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createTestRuntime } from '../helpers/runtime.ts';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { tableDefinition } from '../../src/database/model.js';
import { nativeShadowViewIdentity, nativeUserViewIdentity } from '../../src/library/identity.js';
import { nativeGuid, preferenceNames } from '../../src/users/native.js';
import { idKey } from '../../src/library/records.js';
import { defaultLibraryOptions } from '../../src/library/options.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';

const enabled = { skip: !postgresTestConnectionString };
const collectionType = 'MediaBrowser.Controller.Entities.CollectionFolder';
async function setup(t: import('node:test').TestContext) {
  const output = validationOutputRoot(); await fs.mkdir(output, { recursive: true });
  const root = await fs.mkdtemp(path.join(output, 'library-structure-http-'));
  const programDataPath = path.join(root, 'program'), dataPath = path.join(programDataPath, 'data'), metadataPath = path.join(programDataPath, 'metadata'), configurationDirectoryPath = path.join(root, 'config');
  const registry = new StorageRegistry(); let database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | Awaited<ReturnType<typeof PostgresDatabase.open>>, runtime: Awaited<ReturnType<typeof createTestRuntime>>, origin: string, headers: { Authorization: string };
  t.after(async () => {
    const failures = [];
    for (const close of [() => runtime?.close(), () => registry.close(), () => dropPostgresTestDatabase(database), async () => {
      assert.equal(path.dirname(root), output); assert.ok(path.basename(root).startsWith('library-structure-http-')); await fs.rm(root, { recursive: true, force: true });
    }]) try { await close(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Library structure HTTP cleanup failed.');
  });
  await fs.mkdir(configurationDirectoryPath, { recursive: true });
  await fs.writeFile(path.join(configurationDirectoryPath, 'system.xml'), '<ServerConfiguration><Other>preserved</Other><ContentTypes/></ServerConfiguration>');
  registry.registerType('memory', options => new MemoryStorageAdapter(options!));
  const adapter = await registry.createInstance('media', 'memory', {});
  for (const name of ['Movies','Additional']) { await adapter.mkdir!('/' + name); await adapter.write!('/' + name + '/Present.txt', Buffer.from(name), { overwrite: true }); }
  const vfs = new VirtualFileSystem(registry); vfs.mount({ path: '/remote', instanceId: 'media', capabilities: {} });
  const identityRoot = 'Z:\\LibraryStructureMedia', identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot, accessRoot: '/remote', style: 'windows', returnAccess: 'isolated library structure test' });
  const mediaPath = identityRoot + '\\Movies', additionalPath = identityRoot + '\\Additional';
  const configuration = { UICulture: 'zh-CN', IsStartupWizardCompleted: true, EnableCaseSensitiveItemIds: true, ServerName: 'MediaManager',
    ContentTypes: [{ Name: additionalPath, Value: 'homevideos' }, { Name: identityRoot, Value: 'movies' }] }, errors: unknown[] = [];
  database = await createPostgresTestDatabase(null, 'library_structure');
  const open = async () => {
    runtime = await createTestRuntime({ database, configuration, networkConfiguration: { BaseUrl: '/media' }, programDataPath, dataPath, metadataPath, configurationDirectoryPath, vfs, identityMap, autoDiscoveryOptions: { enabled: false },
      serverId: 'library-structure-http', onError: error => errors.push(error) });
    (runtime.libraryConfiguration! as WritableTestDouble<NonNullable<typeof runtime.libraryConfiguration>>).sleep = async () => {};
    origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port}/media`;
  };
  await open();
  headers = { Authorization: `MediaBrowser Token="${(await runtime!.apiKeys.create('Library structure HTTP')).AccessToken}"` };
  const request = async (suffix: string, { method = 'POST', body, authHeaders = headers, language = 'zh-CN', conditions }: {
    method?: string; body?: unknown; authHeaders?: Record<string, string>; language?: string; conditions?: Record<string, string>;
  } = {}) => {
    const response = await fetch(origin + suffix, { method, headers: { ...authHeaders, ...conditions, 'Accept-Language': language, Accept: 'application/json', ...(body !== undefined && { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    let value: LosslessJsonValue = text;
    try { value = parseLosslessJson(text); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    return { status: response.status, body: value, language: response.headers.get('content-language'), tag: response.headers.get('etag') };
  };
  const list = async () => {
    const response = await request('/Library/VirtualFolders', { method: 'GET' });
    assert.equal(response.status, 200);
    return fixtureRows(response.body);
  };
  const create = async (name: string | number | boolean) => request('/Library/VirtualFolders?name=' + encodeURIComponent(name) + '&collectionType=movies', {
    body: { LibraryOptions: { PreferredMetadataLanguage: 'zh-CN', PathInfos: [{ Path: mediaPath }] } } });
  return { root, programDataPath, dataPath, metadataPath, configurationDirectoryPath, mediaPath, additionalPath, configuration, adapter, errors, request, list, create,
    get database() { return database; }, get runtime() { return runtime; }, async reopen() {
      const schema = database.schemaName; await runtime.close();
      database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema }); await open();
    } };
}

test('postgres: virtual folders expose physical scan progress and invalidate stale administration snapshots', enabled, async t => {
  const state = await setup(t);
  assert.equal((await state.create('Movies')).status, 204);
  const physical = await state.database.rows('BaseItems', { where: { Type: 'MediaBrowser.Controller.Entities.Folder', Path: state.mediaPath } });
  assert.equal(physical.length, 1);
  const root = { Id: physical[0].Id };
  const endpoint = '/Library/VirtualFolders';
  const read = (tag?: string) => state.request(endpoint, { method: 'GET', conditions: tag ? { 'If-None-Match': tag } : undefined });
  const idle = await read();
  assert.ok(idle.tag);
  assert.equal(fixtureValue(idle.body, 0, 'RefreshStatus'), 'Idle');
  state.runtime.refreshes.reportStarted(root);
  try {
    const active = await read(idle.tag);
    assert.equal(active.status, 200);
    assert.ok(active.tag && active.tag !== idle.tag);
    assert.equal(fixtureValue(active.body, 0, 'RefreshStatus'), 'Active');
    assert.equal(fixtureValue(active.body, 0, 'RefreshProgress'), 0);
    state.runtime.refreshes.reportProgress(root, 47.5);
    const progress = await read(active.tag);
    assert.equal(progress.status, 200);
    assert.equal(fixtureValue(progress.body, 0, 'RefreshProgress'), 47.5);
    const emby = await state.request('/emby/Library/VirtualFolders/Query?Limit=1', { method: 'GET' });
    assert.equal(fixtureValue(emby.body, 'Items', 0, 'RefreshProgress'), 47.5);
    const stale = await state.request(endpoint + '/Name?name=Movies&newName=Other', { conditions: { 'If-Match': active.tag } });
    assert.equal(stale.status, 412);
  } finally { state.runtime.refreshes.reportCompleted(root); }
  assert.equal((await read(idle.tag)).status, 304);
});

test('postgres: a library review protects options, paths and folder changes in the same queue', enabled, async t => {
  const state = await setup(t);
  const path = '/Library/VirtualFolders';
  assert.equal((await state.create('Movies')).status, 204);
  const initial = await state.request(path, { method: 'GET' });
  assert.equal(initial.status, 200);
  assert.ok(initial.tag);
  assert.equal((await state.request(path, { method: 'GET', conditions: { 'If-None-Match': initial.tag } })).status, 304);
  const folder = fixtureRows(initial.body)[0]!;
  assert.ok(folder.ItemId);
  assert.ok(folder.RefreshStatus);
  const options = fixtureObject(folder, 'LibraryOptions');
  const conditions = { 'If-Match': initial.tag };
  const languages = ['de', 'fr'];
  const writes = await Promise.all(languages.map(PreferredMetadataLanguage => state.request(path + '/LibraryOptions', {
    conditions, body: { Id: folder.ItemId, LibraryOptions: { ...options, PreferredMetadataLanguage } },
  })));
  assert.deepEqual(writes.map(result => result.status).sort(), [204, 412]);
  const saved = await state.request(path, { method: 'GET' });
  assert.ok(saved.tag && saved.tag !== initial.tag);
  assert.equal(fixtureValue(saved.body, 0, 'LibraryOptions', 'PreferredMetadataLanguage'), languages[writes.findIndex(result => result.status === 204)]);
  const media = { Name: 'Movies', PathInfo: { Path: state.additionalPath } };
  for (const [suffix, method, body] of [
    ['?name=Movies&collectionType=movies', 'POST', { LibraryOptions: options }],
    ['/Name?name=Movies&newName=Other', 'POST', undefined],
    ['/Paths', 'POST', media],
    ['/Paths/Update', 'POST', media],
    ['/Paths?name=Movies&path=' + encodeURIComponent(state.mediaPath), 'DELETE', undefined],
    ['?name=Movies', 'DELETE', undefined],
  ] as const) {
    assert.equal((await state.request(path + suffix, { conditions, method, body })).status, 412, suffix);
  }
  assert.deepEqual((await state.request(path, { method: 'GET' })).body, saved.body);
  assert.equal((await state.request(path + '/Paths', { conditions: { 'If-Match': saved.tag }, body: media })).status, 204);
  assert.deepEqual(fixtureValue((await state.list())[0], 'LibraryOptions', 'PathInfos'), [{ Path: state.mediaPath }, { Path: state.additionalPath }]);
  const updated = await state.request(path, { method: 'GET' });
  assert.ok(updated.tag && updated.tag !== saved.tag);
  assert.equal((await state.request(path + '?name=Movies', { conditions: { 'If-Match': saved.tag }, method: 'DELETE' })).status, 412);
  await state.reopen();
  assert.deepEqual((await state.request(path, { method: 'GET' })).body, updated.body);
});

test('postgres: library structure HTTP preserves options, shortcuts, deferred rename identity, media and restart', enabled, async t => {
  const state = await setup(t);
  assert.equal((await state.create('Movies')).status, 204);
  const page = await state.request('/emby/Library/VirtualFolders/Query?Limit=1&SearchTerm=movies', { method: 'GET' });
  assert.equal(page.status, 200);
  assert.equal(fixtureValue(page.body, 'TotalRecordCount'), 1);
  assert.equal(fixtureValue(page.body, 'Items', 0, 'Name'), 'Movies');
  const original = (await state.list())[0]; assert.ok(fixtureValue(original, "ItemId")); assert.equal(original.CollectionType, 'movies');
  const selectable = await state.request('/emby/Library/SelectableMediaFolders?IsHidden=false', { method: 'GET' });
  assert.equal(selectable.status, 200);
  assert.ok(fixtureRows(selectable.body).some(folder => folder.Name === 'Movies' && folder.Id === original.ItemId));
  assert.equal((await state.request('/Library/VirtualFolders/Paths', { body: { Name: 'Movies', Path: 'ignored', PathInfo: { Path: state.additionalPath } } })).status, 204);
  const options = fixtureObject((await state.list())[0], 'LibraryOptions');
  assert.deepEqual(fixtureValue(options, "PathInfos"), [{ Path: state.mediaPath }, { Path: state.additionalPath }]);
  assert.deepEqual(state.configuration.ContentTypes, [{ Name: 'Z:\\LibraryStructureMedia', Value: 'movies' }]);
  assert.equal((await state.request('/Library/VirtualFolders/Paths/Update', { body: { Name: 'Movies', PathInfo: { Path: 'Z:\\Unmapped\\Ignored' } } })).status, 204);
  assert.deepEqual(fixtureValue(fixtureValue((await state.list())[0], "LibraryOptions"), "PathInfos"), fixtureValue(options, "PathInfos"));
  const requested = { ...options, Enabled: false, PathInfos: [{ Path: state.mediaPath }, { Path: state.additionalPath }, { Path: state.additionalPath }] };
  assert.equal((await state.request('/Library/VirtualFolders/LibraryOptions', { body: { Id: original.ItemId, LibraryOptions: requested } })).status, 204);
  const directory = path.join(state.programDataPath, 'root', 'default', 'Movies');
  // Existing paths are compared against the initial options, so duplicate
  // already-present paths do not create additional shortcuts.
  assert.equal((await fs.readdir(directory)).filter(name => name.endsWith('.mblink')).length, 2);
  assert.equal(fixtureValue(fixtureValue((await state.list())[0], "LibraryOptions"), "Enabled"), false);
  assert.equal((await state.request('/Library/VirtualFolders/Name?name=Movies&newName=Renamed')).status, 204);
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  const renamed = (await state.list())[0]; assert.equal(renamed.Name, 'Renamed'); assert.equal(Object.hasOwn(renamed, 'ItemId'), false);
  const beforeScan = await state.database.rows('BaseItems', { where: { Type: collectionType } });
  assert.deepEqual(beforeScan.map(row => idKey(row.Id)), [fixtureValue(original, "ItemId")]);
  await state.runtime.libraryScanLifecycle!.validateTopLibraryFolders({ removeRoot: true });
  const current = (await state.list())[0]; assert.ok(fixtureValue(current, "ItemId")); assert.notEqual(fixtureValue(current, "ItemId"), fixtureValue(original, "ItemId"));
  assert.deepEqual(fixtureValue(fixtureValue(current, "LibraryOptions"), "PathInfos"), requested.PathInfos); assert.equal(fixtureValue(fixtureValue(current, "LibraryOptions"), "Enabled"), false);
  await state.reopen();
  assert.deepEqual((await state.list())[0], current);
  assert.equal((await state.request('/Library/VirtualFolders/Name?name=Renamed&newName=' + encodeURIComponent('Closed lifecycle. '))).status, 400);
  const finalName = 'Closed lifecycle';
  assert.equal((await state.request('/Library/VirtualFolders/Name?name=Renamed&newName=' + encodeURIComponent(finalName))).status, 204);
  assert.equal((await state.request('/Library/VirtualFolders/Paths/Update', {
    body: { Name: finalName, PathInfo: { Path: 'Z:\\Unmapped\\Ignored' } },
  })).status, 204);
  const deferred = (await state.list())[0];
  assert.equal(fixtureValue(deferred, "Name"), finalName); assert.equal(Object.hasOwn(deferred, 'ItemId'), false);
  await state.runtime.libraryScanLifecycle!.validateTopLibraryFolders({ removeRoot: true });
  assert.deepEqual(fixtureValue((await state.list())[0], "LibraryOptions"), requested);
  assert.equal((await state.request('/Library/VirtualFolders?name=' + encodeURIComponent(finalName), { method: 'DELETE' })).status, 204);
  assert.equal((await state.request('/emby/Library/VirtualFolders?name=Disposable&refreshLibrary=false')).status, 204);
  assert.equal((await state.request('/emby/Library/VirtualFolders/Delete?name=Disposable&refreshLibrary=false')).status, 204);
  assert.ok(!(await state.list()).some(folder => folder.Name === 'Disposable'));
  assert.deepEqual(await state.list(), []);
  assert.equal((await state.adapter.stat('/Movies/Present.txt')).kind, 'file'); assert.equal((await state.adapter.stat('/Additional/Present.txt')).kind, 'file');
  assert.match(await fs.readFile(path.join(state.configurationDirectoryPath, 'system.xml'), 'utf8'), /preserved/);
});

test('Emby Access replaces imported folder exclusions with an explicit selection and limits the actual user views', enabled, async t => {
  const state = await setup(t);
  assert.equal((await state.create('Movies')).status, 204);
  assert.equal((await state.request('/Library/VirtualFolders?name=Other&collectionType=movies',
    { body: { LibraryOptions: { PathInfos: [{ Path: state.additionalPath }] } } })).status, 204);
  const selectable = await state.request('/emby/Library/SelectableMediaFolders?IsHidden=false', { method: 'GET' });
  assert.equal(selectable.status, 200);
  const folders = fixtureRows(selectable.body);
  const movies = fixtureString(folders.find(folder => folder.Name === 'Movies'), 'Id');
  const other = fixtureString(folders.find(folder => folder.Name === 'Other'), 'Id');
  const source = await state.runtime.users.createUser({ Name: 'Restricted' });
  const post = (id: string, body: object) => state.request('/emby/Users/' + id + '/Policy', { body });
  const views = async (id: string) => {
    const response = await state.request('/emby/Users/' + id + '/Views', { method: 'GET' });
    assert.equal(response.status, 200);
    return fixtureRows(response.body, 'Items').map(view => view.Id).filter(id => id === movies || id === other);
  };
  assert.equal((await post(source.Id, { ...source.Policy, BlockedMediaFolders: [movies] })).status, 204);
  assert.deepEqual(await views(source.Id), [other]);
  const copy = await state.request('/emby/Users/New', { body: { Name: 'Restricted Copy',
    CopyFromUserId: source.Id, UserCopyOptions: ['userpolicy'] } });
  assert.equal(copy.status, 200);
  const id = fixtureString(copy.body, 'Id'), policy = fixtureObject(copy.body, 'Policy');
  assert.deepEqual(policy.BlockedMediaFolders, [movies]);
  assert.deepEqual(await views(id), [other]);
  assert.equal((await post(id, { ...policy, EnableAllFolders: false, EnabledFolders: [movies],
    BlockedMediaFolders: null, ExcludedSubFolders: [] })).status, 204);
  await state.reopen();
  const profile = await state.request('/emby/Users/' + id, { method: 'GET' });
  assert.deepEqual(fixtureValue(profile.body, 'Policy', 'EnabledFolders'), [movies]);
  assert.deepEqual(fixtureValue(profile.body, 'Policy', 'BlockedMediaFolders'), []);
  assert.deepEqual(await views(id), [movies]);
  assert.deepEqual(await views(source.Id), [other]);
});

test('Emby Web closing or editing a library keeps inherited resume settings and the provider switch', enabled, async t => {
  const state = await setup(t);
  assert.equal((await state.create('Movies')).status, 204);
  const web = { Authorization: `MediaBrowser Token="${(await state.runtime.apiKeys.create('Emby Web')).AccessToken}"` };
  const path = '/Library/VirtualFolders', [movies] = await state.list();
  const native = () => state.list().then(rows => fixtureObject(rows[0], 'LibraryOptions'));
  const save = async (LibraryOptions: object, emby = true) => {
    const response = await state.request((emby ? '/emby' : '') + path + '/LibraryOptions', {
      body: { Id: movies.ItemId, LibraryOptions }, ...(emby && { authHeaders: web }),
    });
    assert.equal(response.status, 204);
  };
  await save({ ...await native(), EnableInternetProviders: false, MaxResumePct: 90 }, false);
  const read = async () => {
    const page = await state.request('/emby' + path + '/Query', { method: 'GET', authHeaders: web });
    return fixtureObject(fixtureRows(fixtureObject(page.body).Items)[0], 'LibraryOptions');
  };
  const displayed = await read();
  assert.equal(displayed.MinResumePct, 5);
  const echo = { ...displayed, MinResumePct: '5', MaxResumePct: '90', MinResumeDurationSeconds: '300', EnableInternetProviders: true };
  await save(echo);
  await save({ ...echo, EnableEmbeddedTitles: true, ExcludeFromSearch: true });
  const saved = await native();
  assert.equal(saved.ExcludeFromSearch, true);
  assert.equal(saved.EnableInternetProviders, false);
  assert.equal(saved.EnableEmbeddedTitles, true);
  assert.equal(saved.MaxResumePct, 90);
  assert.ok(!Object.hasOwn(saved, 'MinResumePct'));
  assert.ok(!Object.hasOwn(saved, 'MinResumeDurationSeconds'));
  assert.equal((await state.request('/emby/System/Configuration/Partial', { body: { MinResumePct: 8, MaxResumePct: 95 } })).status, 204);
  const updated = await read();
  assert.equal(updated.MinResumePct, 8);
  assert.equal(updated.MaxResumePct, 90);
  await save({ ...updated, MinResumePct: '7', MaxResumePct: null });
  const changed = await native();
  assert.equal(changed.MinResumePct, 7);
  assert.ok(!Object.hasOwn(changed, 'MaxResumePct'));
  const { ExcludeFromSearch, ...olderClient } = changed;
  assert.equal(ExcludeFromSearch, true);
  await save(olderClient, false);
  await state.reopen();
  assert.equal((await read()).ExcludeFromSearch, true);
  await save({ ...await read(), ExcludeFromSearch: false });
  assert.ok(!(await native()).ExcludeFromSearch);
});

test('library resume limits survive restart and affect only play state in the selected library', enabled, async t => {
  const state = await setup(t);
  assert.equal((await state.create('Movies')).status, 204);
  assert.equal((await state.request('/Library/VirtualFolders?name=Other&collectionType=movies',
    { body: { LibraryOptions: { PathInfos: [{ Path: state.additionalPath }] } } })).status, 204);
  const movies = requireFixture((await state.list()).find(folder => folder.Name === 'Movies'), 'Movies');
  const initial = fixtureObject(movies, 'LibraryOptions');
  const save = (patch: Record<string, unknown>) => state.request('/emby/Library/VirtualFolders/LibraryOptions',
    { body: { Id: movies.ItemId, LibraryOptions: { ...initial, ...patch } } });
  assert.equal((await save({ MinResumePct: '7', MaxResumePct: '89', MinResumeDurationSeconds: '87' })).status, 204);
  assert.equal((await save({ MaxResumePct: '6' })).status, 400);
  assert.equal((await save({ MinResumeDurationSeconds: -1 })).status, 400);
  assert.equal((await save({ EnableEmbeddedTitles: true })).status, 204);
  await state.reopen();
  const rows = await state.list();
  const after = fixtureObject(rows.find(folder => folder.Name === 'Movies'), 'LibraryOptions');
  assert.equal(after.MinResumePct, 7);
  assert.equal(after.MaxResumePct, 89);
  assert.equal(after.MinResumeDurationSeconds, 87);
  assert.equal(after.EnableEmbeddedTitles, true);
  assert.ok(!Object.hasOwn(fixtureObject(rows.find(folder => folder.Name === 'Other'), 'LibraryOptions'), 'MinResumePct'));
  const user = await state.runtime.users.createUser({ Name: 'Resume' });
  const base = Object.fromEntries(tableDefinition('BaseItems').columns.map(column => [column.name,
    column.clrType.replace('?', '') === 'DateTime' ? '2026-09-26 00:00:00.0000000' : column.nullable ? null
      : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : column.clrType === 'long' ? 0n : 0] as const));
  const play = async (directory: string, index: number, duration: number, seconds: number) => {
    const Id = nativeGuid(String(index).padStart(32, '1'));
    const [parent] = await state.database.rows('BaseItems', { where: { Path: directory }, limit: 1 });
    const item = { Id, Type: 'Movie', ParentId: parent.Id, Path: directory + '\\' + index + '.mp4', RunTimeTicks: BigInt(duration) * 10000000n };
    await state.database.insert('BaseItems', { ...base, ...item, Name: 'Test ' + index, MediaType: 'Video', Data: '{}',
      Type: 'MediaBrowser.Controller.Entities.Movies.Movie', IsFolder: false });
    await state.runtime.userData.playback(user, item, 'progress', { PositionTicks: BigInt(seconds) * 10000000n });
    const [saved] = await state.database.rows('UserData', { where: { ItemId: Id, UserId: nativeGuid(user.Id) } });
    return saved.PlaybackPositionTicks;
  };
  assert.equal(await play(state.mediaPath, 1, 100, 8), 80000000n);
  assert.equal(await play(state.additionalPath, 2, 100, 8), 0n);
  assert.equal(await play(state.mediaPath, 3, 400, 24), 0n);
  assert.equal(await play(state.additionalPath, 4, 400, 24), 240000000n);
  assert.equal((await save({ MinResumePct: null })).status, 204);
  assert.equal(await play(state.mediaPath, 5, 400, 24), 240000000n);
  const updateMinimum = (MinResumePct: number) => state.request('/emby/System/Configuration/Partial', { body: { MinResumePct } });
  assert.equal((await updateMinimum(1)).status, 204);
  const page = await state.request('/emby/Library/VirtualFolders', { method: 'GET' });
  const effective = fixtureObject(fixtureRows(page.body).find(folder => folder.Name === 'Movies'), 'LibraryOptions');
  assert.equal(effective.MinResumePct, 1);
  assert.equal((await save({ ...effective, MinResumePct: '1' })).status, 204);
  assert.equal(await play(state.mediaPath, 6, 90, 4), 40000000n);
  assert.equal((await updateMinimum(8)).status, 204);
  assert.equal(await play(state.mediaPath, 7, 90, 4), 0n);
  assert.equal(await play(state.mediaPath, 8, 90, 9), 90000000n);
});

test('postgres: top-level scan removes a library whose configuration directory became a regular file', enabled, async t => {
  const state = await setup(t);
  assert.equal((await state.create('Movies')).status, 204);
  const id = fixtureValue((await state.list())[0], "ItemId");
  assert.ok(id);
  const directory = path.join(state.programDataPath, 'root', 'default', 'Movies');
  await fs.rename(directory, path.join(state.root, 'saved-library'));
  await fs.writeFile(directory, 'replacement file');
  await state.runtime.libraryScanLifecycle!.validateTopLibraryFolders({ removeRoot: true });
  assert.deepEqual(await state.database.rows('BaseItems', { where: { Type: collectionType } }), []);
  assert.equal(await fs.readFile(directory, 'utf8'), 'replacement file');
  assert.equal((await state.adapter.stat('/Movies/Present.txt')).kind, 'file');
});

test('postgres: library rename rewrites per-user view and folder preferences across a rescan and restart', enabled, async t => {
  const state = await setup(t);
  const viewer = await state.runtime.users.createUser({ Name: 'Viewer' });
  const imported = await state.runtime.users.createUser({ Name: 'Imported' });
  assert.equal((await state.create('Movies')).status, 204);
  const old = fixtureString((await state.list())[0], 'ItemId');
  const views = async () => {
    const response = await state.request('/UserViews?userId=' + viewer.Id, { method: 'GET' });
    assert.equal(response.status, 200);
    return fixtureRows(response.body, 'Items').map(view => fixtureString(view, 'Id'));
  };
  assert.ok((await views()).includes(old));
  assert.equal((await state.request('/Users/' + viewer.Id + '/Configuration', { body: { OrderedViews: [old], MyMediaExcludes: [old] } })).status, 204);
  assert.ok(!(await views()).includes(old));

  const options = { programDataPath: state.programDataPath, configuration: state.configuration };
  const derived = (Id: string, Name: string) => [nativeShadowViewIdentity({ Id, Name }, 'movies', options).Id,
    nativeUserViewIdentity(imported.Id, Id, 'movies', options).Id].map(idKey);
  const oldDerived = derived(old, 'Movies');
  const kinds = (['EnabledFolders', 'BlockedMediaFolders', 'EnableContentDeletionFromFolders', 'LatestItemExcludes',
    'MyMediaExcludes', 'GroupedFolders', 'OrderedViews'] as const);
  const raw = <Entry>(id: unknown, extra: Iterable<Entry>) => [nativeGuid(id).toLowerCase(), ...extra, 'imported text'].join(',');
  const userId = nativeGuid(imported.Id);
  for (const name of kinds) {
    const Kind = preferenceNames.indexOf(name), Value = raw(old, [old, ...oldDerived]);
    const [row] = await state.database.rows('Preferences', { where: { UserId: userId, Kind } });
    if (row) await state.database.update('Preferences', { Id: row.Id }, { Value });
    else await state.database.insert('Preferences', { UserId: userId, Kind, Value, RowVersion: 0n });
  }
  assert.equal((await state.request('/Library/VirtualFolders/Name?name=Movies&newName=Renamed')).status, 204);
  await state.runtime.libraryScanLifecycle!.validateTopLibraryFolders({ removeRoot: true });
  const current = fixtureString((await state.list())[0], 'ItemId');
  assert.ok(current && current !== old);
  await state.reopen();
  const user = (await state.request('/Users/' + viewer.Id, { method: 'GET' })).body;
  assert.deepEqual(fixtureValue(user, "Configuration", "OrderedViews"), [current]);
  assert.deepEqual(fixtureValue(user, "Configuration", "MyMediaExcludes"), [current]);
  assert.ok(!(await views()).includes(current));
  for (const name of kinds) {
    const [row] = await state.database.rows('Preferences', { where: { UserId: userId, Kind: preferenceNames.indexOf(name) } });
    const viewList = ['MyMediaExcludes', 'OrderedViews'].includes(name);
    assert.equal(row.Value, raw(current, viewList ? derived(current, 'Renamed') : oldDerived), name);
  }
});

test('postgres: library structure authorization, product identity and API messages are independent of request language', enabled, async t => {
  const state = await setup(t);
  const viewer = await state.runtime.users.createUser({ Name: 'Viewer', Password: 'Isolated fixture password' });
  const user = requireFixture(await state.runtime.users.getUser(viewer.Id), 'persisted test user'); await state.runtime.users.updatePolicy(viewer.Id, { ...user.Policy, IsAdministrator: false });
  const login = await state.runtime.authentication.login({ Username: 'Viewer', Pw: 'Isolated fixture password' },
    { Client: 'MediaManager fixture', Device: 'Isolated', DeviceId: 'library-structure-viewer', Version: '1' }, { remoteEndPoint: '127.0.0.1' });
  const viewerHeaders = { Authorization: `MediaBrowser Token="${login.AccessToken}"` };
  assert.equal((await state.request('/Library/VirtualFolders?refreshLibrary=invalid', { authHeaders: {} })).status, 401);
  assert.equal((await state.request('/Library/VirtualFolders?refreshLibrary=invalid', { authHeaders: viewerHeaders })).status, 403);
  state.configuration.IsStartupWizardCompleted = false;
  assert.equal((await state.request('/Library/VirtualFolders', { method: 'GET', authHeaders: {} })).status, 200);
  state.configuration.IsStartupWizardCompleted = true;
  for (const language of ['en-US','zh-CN']) {
    const info = await state.request('/System/Info/Public', { method: 'GET', language });
    assert.equal(info.status, 200); assert.equal(fixtureValue(info, "body", "ProductName"), 'MediaManager'); assert.equal(fixtureValue(info, "body", "ServerName"), 'MediaManager'); assert.equal(info.language, 'en-US');
    assert.equal((await state.request('/System/Ping', { method: 'GET', language })).body, 'MediaManager');
    assert.equal(fixtureArray((await state.request('/Localization/Options', { method: 'GET', language })).body).length, 1);
    assert.equal(state.runtime.localization.text('TaskRefreshLibrary'), 'Scan Media Library');
  }
  assert.equal(state.runtime.authentication.serverName, 'MediaManager'); assert.equal(state.runtime.autoDiscovery!.serverName, 'MediaManager');
});

test('postgres: library path failure retains options and monitor work, while close drains admitted background work', enabled, async t => {
  const state = await setup(t); assert.equal((await state.create('Movies')).status, 204);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(); let monitorStarted = false;
  (state.runtime.libraryConfiguration! as WritableTestDouble<NonNullable<typeof state.runtime.libraryConfiguration>>).sleep = async () => { started.resolve(); await release.promise; };
  state.runtime.libraryMonitor!.start = async () => { monitorStarted = true; };
  const failure = () => { throw new Error('Controlled library options event failure.'); };
  state.runtime.libraryOptionsStore!.on('updated', failure);
  try {
  const response = await state.request('/Library/VirtualFolders/Paths', { body: { Name: 'Movies', Path: state.additionalPath } });
  assert.equal(response.status, 500); assert.equal(response.body, 'Error processing request.'); await started.promise;
  const listing = (await state.list())[0]; assert.deepEqual(fixtureObject(listing, 'LibraryOptions').PathInfos, [{ Path: state.mediaPath }, { Path: state.additionalPath }]);
  assert.equal(await fs.readFile(path.join(state.programDataPath, 'root', 'default', 'Movies', 'Additional.mblink'), 'utf8'), state.additionalPath);
  state.runtime.libraryOptionsStore!.off('updated', failure);
  let closed = false; const closing = state.runtime.close().then(() => { closed = true; });
  await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(closed, false); assert.equal(monitorStarted, false);
  await assert.rejects(state.runtime.libraryConfiguration!.addMediaPath('Movies', { Path: state.additionalPath }), { status: 503 });
  release.resolve(); await closing; assert.equal(monitorStarted, true); assert.equal(closed, true);
  } finally { state.runtime.libraryOptionsStore!.off('updated', failure); release.resolve(); }
});

test('postgres: library options failures preserve shortcut prefixes without publishing new options', enabled, async t => {
  const state = await setup(t); assert.equal((await state.create('Movies')).status, 204);
  const folder = (await state.list())[0], options = { ...defaultLibraryOptions(), PathInfos: [{ Path: state.mediaPath }, { Path: state.additionalPath }, null] };
  const response = await state.request('/Library/VirtualFolders/LibraryOptions', { body: { Id: folder.ItemId, LibraryOptions: options } });
  assert.equal(response.status, 500);
  assert.equal(await fs.readFile(path.join(state.programDataPath, 'root', 'default', 'Movies', 'Additional.mblink'), 'utf8'), state.additionalPath);
  assert.deepEqual(fixtureValue(fixtureValue((await state.list())[0], "LibraryOptions"), "PathInfos"), [{ Path: state.mediaPath }]);
  assert.equal((await state.request('/Library/VirtualFolders/LibraryOptions', { body: { Id: 'ca200000000000000000000000000099', LibraryOptions: {} } })).status, 404);
  assert.equal((await state.request('/Library/VirtualFolders/LibraryOptions', { body: { Id: '00000000000000000000000000000000', LibraryOptions: {} } })).status, 400);
});
