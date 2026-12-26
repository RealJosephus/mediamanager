import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { nativeGuid, wireGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';
import { createTestRuntime } from '../helpers/runtime.ts';
import { fixturePackage, readPluginEntry } from '../plugins/fixture.ts';
import type { Controls } from '../plugins/fixtures/catalog-search.mts';

export const requiredValidationServices = ['postgres'];

test('installed indexes rank native items and hints without exposing inaccessible libraries or suppressing fallback', {
  timeout: 90000, skip: !postgresTestConnectionString,
}, async t => {
  const temp = await realpath(os.tmpdir()), home = await mkdtemp(path.join(temp, 'mediamanager-search-'));
  const ids = Object.fromEntries(['root', 'library', 'folder', 'hidden', 'alpha', 'beta', 'denied', 'missing', 'audio']
    .map(key => [key, nativeGuid(randomUUID())]));
  const id = (key: string) => wireGuid(ids[key]);
  const reference = (key: string, Score: number) => ({ ItemId: ids[key], Score });
  const controls: Controls = { opened: Promise.withResolvers(), release: Promise.withResolvers(), seen: [], closed: [],
    candidates: {
      custom: [reference('denied', 1), reference('beta', 0.875), reference('alpha', 0.75)],
      rank: [reference('alpha', 0.125), reference('beta', 0.5)],
      preferred: [{ ItemId: id('alpha'), Score: 0.625 }],
      alpha: [reference('denied', 1), reference('missing', 0.5), reference('audio', 0.25)],
      beta: [reference('alpha', 0.125)],
    } };
  const item = (key: string, type: string, parent: string | null, media = 'Unknown', extra: Record<string, unknown> = {}) =>
    postgresTestRow('BaseItems', {
      Id: ids[key], Type: 'MediaBrowser.Controller.Entities.' + type, Name: key, SortName: key,
      CleanName: key, PresentationUniqueKey: ids[key], ParentId: parent && ids[parent],
      TopParentId: ids.folder, IsFolder: media === 'Unknown', MediaType: media, Data: '{}', ...extra,
    });
  const root = item('root', 'UserRootFolder', null, 'Unknown', { TopParentId: null });
  const database = await createPostgresTestDatabase(null, 'catalog_search');
  let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  t.after(async () => {
    try { await runtime?.close(); }
    finally {
      try { await dropPostgresTestDatabase(database); }
      finally {
        assert.equal(path.dirname(home), temp);
        assert.ok(path.basename(home).startsWith('mediamanager-search-'));
        await rm(home, { recursive: true, force: true });
      }
    }
  });
  const programDataPath = path.join(home, 'program'), errors: unknown[] = [];
  runtime = await createTestRuntime({ database, serverId: randomUUID().replaceAll('-', ''),
    configuration: { IsStartupWizardCompleted: true }, programDataPath, configurationDirectoryPath: path.join(home, 'config'),
    pluginOptions: { options: { fixture: controls } }, onError: error => errors.push(error) });
  runtime.library.options.userRoot = root as typeof runtime.library.options.userRoot;
  const password = randomUUID();
  const user = await runtime.users.createUser({ Name: 'Search viewer', Password: password });
  const token = (await runtime.authentication.login({ Username: user.Name, Pw: password }, {
    Client: 'Jellyfin Web', Device: 'Controlled browser', DeviceId: 'index', Version: '1.0',
  })).AccessToken;
  await database.insertBatch('BaseItems', [root,
    item('library', 'CollectionFolder', 'root', 'Unknown', { TopParentId: null, Path: path.join(programDataPath, 'root', 'default', 'Index'),
      Data: JSON.stringify({ PhysicalFolderIds: [ids.folder] }) }),
    item('folder', 'Folder', null), item('hidden', 'Folder', null, 'Unknown', { TopParentId: ids.hidden }),
    item('alpha', 'Movies.Movie', 'folder', 'Video'), item('beta', 'Movies.Movie', 'folder', 'Video'),
    item('denied', 'Movies.Movie', 'hidden', 'Video', { TopParentId: ids.hidden }),
    item('audio', 'Audio.Audio', 'folder', 'Audio'),
  ]);
  await database.insertBatch('AncestorIds', ['alpha', 'beta', 'audio']
    .map(key => postgresTestRow('AncestorIds', { ItemId: ids[key], ParentItemId: ids.folder })));
  const profile = await runtime.users.getUser(user.Id);
  assert.ok(profile);
  await runtime.users.updatePolicy(user.Id, { ...profile.Policy, IsAdministrator: false,
    EnableAllFolders: false, EnabledFolders: [ids.library] });
  const base = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
  const get = async (route: string, searchTerm: string, expected: string[], extra = {}, count = expected.length) => {
    const url = new URL(route, base);
    url.search = new URLSearchParams({ UserId: user.Id, EnableImages: 'false', Recursive: 'true', SearchTerm: searchTerm,
      IncludeItemTypes: 'Movie', MediaTypes: 'Video', ...extra }).toString();
    const response = await fetch(url, { signal: t.signal, headers: { Authorization: 'MediaBrowser Client="Jellyfin Web", Token="' + token + '"' } });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const data = JSON.parse(text);
    const rows = route === '/Search/Hints' ? data.SearchHints : data.Items;
    assert.deepEqual(errors, []);
    assert.deepEqual(rows.map((row: { Id: string }) => row.Id), expected.map(id), route + ' ' + searchTerm);
    assert.equal(data.TotalRecordCount, count);
    assert.ok(!text.includes(id('denied')));
  };
  const addon = await fixturePackage(home);
  await writeFile(path.join(addon, 'index.js'), await readPluginEntry(new URL('../plugins/fixtures/catalog-search.mts', import.meta.url)));
  assert.equal((await runtime.plugins.install(addon)).status, 'active');
  for (const route of ['/Items', '/Users/' + user.Id + '/Items', '/Search/Hints']) {
    await get(route, 'custom', ['beta', 'alpha'], { Limit: '4' });
    const request = controls.seen.at(-1)!;
    assert.equal(request.limit, route === '/Search/Hints' ? 4 : 12);
    assert.deepEqual(Object.keys(request.user!), ['Id']);
    assert.equal(wireGuid(request.user!.Id), wireGuid(user.Id));
    assert.deepEqual(request.includeItemTypes, ['Movie']);
    assert.deepEqual(request.mediaTypes, ['Video']);
    await get(route, 'rank', ['alpha', 'beta']);
    await get(route, 'beta', ['alpha']);
    await get(route, 'alpha', ['alpha']);
    await get(route, 'custom', ['alpha'], { StartIndex: '1', Limit: route === '/Search/Hints' ? '3' : '1' }, 2);
  }
  await get('/Items', 'custom', ['beta', 'alpha'], { ParentId: id('folder') });
  assert.equal(wireGuid(controls.seen.at(-1)!.parentId!), id('folder'));
  controls.candidates.rank = [reference('beta', 0.625)];
  await get('/Search/Hints', 'rank', ['alpha'], { Limit: '1' });
  controls.candidates.rank = [reference('beta', 0.63)];
  await get('/Search/Hints', 'rank', ['beta'], { Limit: '1' });
  await runtime.plugins.setEnabled('fixture', false);
  const calls = controls.seen.length;
  await get('/Items', 'beta', ['beta']);
  await get('/Search/Hints', 'beta', ['beta']);
  assert.equal(controls.seen.length, calls);
  await runtime.plugins.setEnabled('fixture', true);
  await get('/Items', 'beta', ['alpha']);
  await get('/Search/Hints', 'beta', ['alpha']);
});
