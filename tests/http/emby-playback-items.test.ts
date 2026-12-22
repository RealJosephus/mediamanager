import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { nativeGuid, wireGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';
import { createTestRuntime } from '../helpers/runtime.ts';

test('Emby Web projects authorized albums, series and seasons before paging its playback queue', {
  timeout: 90000, skip: !postgresTestConnectionString,
}, async t => {
  const temp = await realpath(os.tmpdir());
  const home = await mkdtemp(path.join(temp, 'mediamanager-queue-'));
  const ids = Object.fromEntries(['root', 'library', 'folder', 'hidden', 'album', 'one', 'two', 'denied', 'movie',
    'series', 'season', 'pilot', 'next', 'blocked'].map(key => [key, nativeGuid(randomUUID())]));
  const id = (key: string) => wireGuid(ids[key]);
  const item = (key: string, type: string, parent: string | null, media = 'Unknown', extra: Record<string, unknown> = {}) =>
    postgresTestRow('BaseItems', {
      Id: ids[key], Type: 'MediaBrowser.Controller.Entities.' + type, Name: key, SortName: key,
      CleanName: key, PresentationUniqueKey: ids[key], ParentId: parent && ids[parent],
      TopParentId: ids.folder, IsFolder: media === 'Unknown', MediaType: media, Data: '{}', ...extra,
    });
  const root = item('root', 'UserRootFolder', null, 'Unknown', { TopParentId: null });
  const database = await createPostgresTestDatabase(null, 'emby_playback');
  let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  t.after(async () => {
    try { await runtime?.close(); }
    finally {
      try { await dropPostgresTestDatabase(database); }
      finally {
        assert.equal(path.dirname(home), temp);
        assert.ok(path.basename(home).startsWith('mediamanager-queue-'));
        await rm(home, { recursive: true, force: true });
      }
    }
  });
  const programDataPath = path.join(home, 'program');
  runtime = await createTestRuntime({ database, serverId: randomUUID().replaceAll('-', ''),
    configuration: { IsStartupWizardCompleted: true }, programDataPath, configurationDirectoryPath: path.join(home, 'config') });
  runtime.library.options.userRoot = root as typeof runtime.library.options.userRoot;
  const password = randomUUID();
  const user = await runtime.users.createUser({ Name: 'Queue viewer', Password: password });
  const token = (await runtime.authentication.login({ Username: user.Name, Pw: password }, {
    Client: 'Emby Web', Device: 'Controlled browser', DeviceId: 'queue', Version: '1.0',
  })).AccessToken;
  const episode = (key: string, index: number, topParentId = ids.folder) =>
    item(key, 'TV.Episode', 'season', 'Video', { SeriesId: ids.series, SeasonId: ids.season,
      TopParentId: topParentId, SeriesPresentationUniqueKey: ids.series, ParentIndexNumber: 1, IndexNumber: index });
  await database.insertBatch('BaseItems', [root,
    item('library', 'CollectionFolder', 'root', 'Unknown', { TopParentId: null, Path: path.join(programDataPath, 'root', 'default', 'Queue'),
      Data: JSON.stringify({ PhysicalFolderIds: [ids.folder] }) }),
    item('folder', 'Folder', null), item('hidden', 'Folder', null, 'Unknown', { TopParentId: ids.hidden }),
    item('album', 'Audio.MusicAlbum', 'folder'),
    item('two', 'Audio.Audio', 'album', 'Audio', { IndexNumber: 2 }),
    item('one', 'Audio.Audio', 'album', 'Audio', { IndexNumber: 1 }),
    item('denied', 'Audio.Audio', 'album', 'Audio', { IndexNumber: 3, TopParentId: ids.hidden }),
    item('movie', 'Movies.Movie', 'folder', 'Video'),
    item('series', 'TV.Series', 'folder'), item('season', 'TV.Season', 'series', 'Unknown', { IndexNumber: 1, SeriesId: ids.series }),
    episode('next', 2), episode('pilot', 1), episode('blocked', 3, ids.hidden),
  ]);
  await database.insertBatch('AncestorIds', ['album', 'one', 'two', 'movie', 'pilot', 'next', 'season', 'series']
    .map(key => postgresTestRow('AncestorIds', { ItemId: ids[key], ParentItemId: ids.folder })));
  const profile = await runtime.users.getUser(user.Id);
  assert.ok(profile);
  await runtime.users.updatePolicy(user.Id, { ...profile.Policy, IsAdministrator: false,
    EnableAllFolders: false, EnabledFolders: [ids.library] });
  const base = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
  const get = async (parameters: Record<string, string>, jellyfin = false) => {
    const url = new URL((jellyfin ? '' : '/emby') + '/Users/' + user.Id + '/Items', base);
    url.search = new URLSearchParams({ EnableImages: 'false', ProjectToMedia: 'true', ...parameters }).toString();
    const client = jellyfin ? 'MediaBrowser Client="Jellyfin Web"' : 'Emby Client="Emby Web"';
    return fetch(url, { signal: t.signal, headers: { Authorization: client + ', Token="' + token + '"' } });
  };
  const page = async (parameters: Record<string, string>, expected: string[], count = expected.length, jellyfin = false) => {
    const response = await get(parameters, jellyfin);
    const data = await response.text();
    assert.equal(response.status, 200, JSON.stringify({ parameters, data }));
    const result = JSON.parse(data);
    assert.deepEqual(result.Items.map((row: { Id: string }) => row.Id), expected.map(id), JSON.stringify(parameters));
    assert.equal(result.TotalRecordCount, count);
    assert.equal(Object.hasOwn(result, 'StartIndex'), jellyfin);
  };
  await page({ Ids: id('album') }, ['one', 'two']);
  await page({ Ids: id('album'), StartIndex: '1', Limit: '1' }, ['two'], 2);
  await page({ Ids: id('album'), StartIndex: '2', Limit: '1' }, [], 2);
  await page({ Ids: id('library') }, []);
  await page({ Ids: id('denied') }, []);
  await page({ Ids: id('series') }, ['pilot', 'next']);
  await page({ Ids: id('season'), StartIndex: '1', Limit: '1' }, ['next'], 2);
  await page({ Ids: ['two', 'one'].map(id).join(',') }, ['two', 'one']);
  await page({ Ids: ['two', 'album', 'movie'].map(id).join(',') }, ['one', 'two', 'movie']);
  await page({ Ids: ['movie', 'two', 'album'].map(id).join(',') }, ['one', 'movie', 'two']);
  const browse = { ParentId: id('library'), Recursive: 'true', IsFolder: 'false' };
  await page({ ...browse, IncludeItemTypes: 'MusicAlbum', StartIndex: '1', Limit: '1' }, ['two'], 2);
  await page({ ...browse, IncludeItemTypes: 'Audio', SortBy: 'SortName', SortOrder: 'Ascending' }, ['one', 'two']);
  await page({ ...browse, IncludeItemTypes: 'MusicAlbum', ProjectToMedia: 'false' }, []);
  await page({ Ids: id('album'), ProjectToMedia: 'false' }, ['album']);
  await page({ Ids: id('album'), IsFolder: 'false' }, ['album'], 1, true);
  await page({ Ids: id('album'), ProjectToMedia: 'bad', IsFolder: 'bad' }, ['album'], 1, true);
  for (const key of ['ProjectToMedia', 'IsFolder']) {
    const invalid = await get({ Ids: id('album'), [key]: 'bad' });
    await invalid.arrayBuffer();
    assert.equal(invalid.status, 400);
  }
  await page({ Ids: id('series'), EnableTotalRecordCount: 'false' }, ['pilot', 'next'], 0);
});
