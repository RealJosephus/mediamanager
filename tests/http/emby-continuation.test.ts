import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { nativeGuid, wireGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestRow } from '../database/postgres-fixture.ts';
import { createTestRuntime } from '../helpers/runtime.ts';

export const requiredValidationServices = ['postgres'];

// Observed against Emby Server 4.10.1.0, capture run 51724234561, with the
// Web editor's EnableAudioResume setting. The two libraries share no state.
test('Emby continuation keeps the authorized tail across seasons and spoken book tracks', { timeout: 90000 }, async t => {
  const temp = await realpath(os.tmpdir());
  const home = await mkdtemp(path.join(temp, 'mediamanager-queue-'));
  const keys = ['root', 'library', 'folder', 'restricted', 'hidden', 'series', 'season1', 'season2', 'book', 'album', 'film',
    'season0', 'standalone', 'before', 'after',
    ...['e', 'b', 't'].flatMap(prefix => [0, 1, 2, 3, 4].map(number => prefix + number))];
  const ids = Object.fromEntries(keys.map(key => [key, nativeGuid(randomUUID())]));
  const id = (key: string) => wireGuid(ids[key]);
  const item = (key: string, type: string, parent: string | null, media = 'Unknown', extra: Record<string, unknown> = {}) =>
    postgresTestRow('BaseItems', {
      Id: ids[key], Type: 'MediaBrowser.Controller.Entities.' + type, Name: key, SortName: key,
      CleanName: key, PresentationUniqueKey: ids[key], ParentId: parent && ids[parent],
      TopParentId: ids.folder, IsFolder: media === 'Unknown', MediaType: media, Data: '{}', ...extra,
    });
  const root = item('root', 'UserRootFolder', null, 'Unknown', { TopParentId: null });
  const database = await createPostgresTestDatabase(null, 'emby_continuation');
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
  const other = await runtime.users.createUser({ Name: 'Second viewer', Password: password });
  const otherToken = (await runtime.authentication.login({ Username: other.Name, Pw: password }, {
    Client: 'Emby Web', Device: 'Controlled browser', DeviceId: 'other-queue', Version: '1.0',
  })).AccessToken;
  const parents = new Map<string, string[]>();
  const rootItem = (key: string, type: string, extra = {}) => {
    parents.set(key, ['folder']);
    return item(key, type, 'folder', 'Unknown', extra);
  };
  const season = (index: number) => {
    parents.set('season' + index, ['series', 'folder']);
    return item('season' + index, 'TV.Season', 'series', 'Unknown', {
      IndexNumber: index, SeriesId: ids.series, SeriesPresentationUniqueKey: ids.series,
    });
  };
  const children = [0, 1, 2, 3, 4].flatMap(number => {
    const parent = number < 3 ? 1 : 2;
    const episode = 'e' + number, book = 'b' + number, track = 't' + number;
    const folder = number ? 'folder' : 'hidden';
    parents.set(episode, ['season' + parent, 'series', folder]);
    parents.set(book, ['book', folder]);
    parents.set(track, ['album', folder]);
    const file = (key: string) => ({ RunTimeTicks: 12000000000n, Path: path.join(home, key + (key === episode ? '.mp4' : '.flac')),
      IndexNumber: number, TopParentId: ids[folder] });
    return [
      item(episode, 'TV.Episode', 'season' + parent, 'Video', { ...file(episode), SeriesId: ids.series,
        SeasonId: ids['season' + parent], SeriesPresentationUniqueKey: ids.series,
        IndexNumber: parent === 1 ? number : number - 2, ParentIndexNumber: parent }),
      item(book, 'AudioBook', 'book', 'Audio', file(book)),
      item(track, 'Audio.Audio', 'album', 'Audio', file(track)),
    ];
  });
  await database.insertBatch('BaseItems', [root,
    item('library', 'CollectionFolder', 'root', 'Unknown', { TopParentId: null, Path: path.join(programDataPath, 'root', 'default', 'Queue'),
      Data: JSON.stringify({ PhysicalFolderIds: [ids.folder] }) }),
    item('restricted', 'CollectionFolder', 'root', 'Unknown', { TopParentId: null, Path: path.join(programDataPath, 'root', 'default', 'Restricted'),
      Data: JSON.stringify({ PhysicalFolderIds: [ids.hidden] }) }),
    item('folder', 'Folder', null), item('hidden', 'Folder', null, 'Unknown', { TopParentId: ids.hidden }),
    rootItem('series', 'TV.Series'), season(1), season(2), rootItem('book', 'Folder'),
    rootItem('album', 'Audio.MusicAlbum'), item('film', 'Movies.Movie', 'folder', 'Video'), ...children,
  ]);
  await database.insertBatch('AncestorIds', [...parents].flatMap(([key, ancestors]) => ancestors.map(parent =>
    postgresTestRow('AncestorIds', { ItemId: ids[key], ParentItemId: ids[parent] }))));
  for (const account of [user, other]) {
    const profile = await runtime.users.getUser(account.Id);
    assert.ok(profile);
    await runtime.users.updatePolicy(account.Id, { ...profile.Policy, IsAdministrator: false,
      EnableLiveTvAccess: false, EnableAllFolders: false, EnabledFolders: account === user ? [ids.library] : [ids.library, ids.restricted] });
  }
  const base = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
  const request = (url: string, credential = token, emby = true) => fetch(base + (emby ? '/emby' : '') + url, {
    signal: t.signal, headers: { Authorization: (emby ? 'Emby Client="Emby Web"' : 'MediaBrowser Client="Jellyfin Web"')
      + ', Token="' + credential + '"' },
  });
  const set = async (key: string, played = true, position = 0n, viewer = user.Id) => {
    await database.upsert('UserData', postgresTestRow('UserData', {
      ItemId: ids[key], UserId: nativeGuid(viewer), CustomDataKey: ids[key], Played: played, PlaybackPositionTicks: position,
    }));
  };
  for (const [prefix, route] of [['e', '/Shows/NextUp?SeriesId=' + id('series')],
    ['b', '/AudioBooks/NextUp?AlbumId=' + id('book')], ['t', '/AudioBooks/NextUp?AlbumId=' + id('album')]]) {
    const resume = '/Users/' + user.Id + '/Items/Resume?ParentId=' + route.split('=')[1] +
      '&IncludeItemTypes=' + (prefix === 'e' ? 'Episode' : 'Audio');
    const verify = async (numbers: number[], count = numbers.length, query = '', credential = token, endpoint = route) => {
      const response = await request(endpoint + '&EnableImages=false' + query, credential);
      const data = await response.text();
      assert.equal(response.status, 200, endpoint + query + ' ' + data);
      const result = JSON.parse(data);
      assert.deepEqual(Object.keys(result).sort(), ['Items', 'TotalRecordCount']);
      assert.equal(result.TotalRecordCount, count, endpoint + query);
      assert.deepEqual(result.Items.map((row: { Id: string }) => row.Id), numbers.map(number => id(prefix + number)), endpoint + query);
      for (const row of result.Items) {
        assert.equal(row.Type, prefix === 'e' ? 'Episode' : 'Audio');
        if (prefix === 'b') {
          assert.equal(row.SupportsResume, true);
          assert.equal(row.AlbumId, id('book'));
        }
        if (prefix === 'e') assert.equal(row.SeriesId, id('series'));
        assert.equal(Object.hasOwn(row, 'UserData'), !query.includes('EnableUserData=false'));
      }
      return result.Items;
    };
    await set(prefix + 0);
    await verify([]);
    await verify([], 0, '&Limit=1', token, resume);
    await set(prefix + 1);
    await verify([2, 3, 4]);
    await verify([2], 3, '&Limit=1');
    await verify([2], 3, '&Limit=1', token, resume);
    await verify([2], 0, '&Limit=1&EnableTotalRecordCount=false&EnableUserData=false', token, resume);
    await verify([3, 4], 3, '&StartIndex=1&Limit=2', token, resume);
    await verify(prefix === 'e' ? [] : [2], prefix === 'e' ? 0 : 3, '&IncludeNextUp=false&Limit=1', token, resume);
    await verify([3, 4], 3, '&StartIndex=1&Limit=2');
    await verify([], 3, '&Limit=0');
    await verify([], 3, '&StartIndex=7');
    await verify([2, 3, 4], 0, '&EnableTotalRecordCount=false&ExcludeLocationTypes=Virtual&Fields=Chapters,ProductionYear,PremiereDate,Container');
    await verify([2, 3, 4], 3, '&EnableUserData=false&Fields=Path,SortName');
    await verify([2, 3, 4], 3, '&UserId=' + other.Id);
    await verify([], 0, '&UserId=' + user.Id, otherToken);
    await set(prefix + 0, false, 4800000000n, other.Id);
    await verify([0, 1, 2, 3, 4], 5, '', otherToken);
    await verify([2, 3, 4], 3, '&UserId=' + other.Id);
    await set(prefix + 3, false, 4800000000n);
    const partial = await verify(prefix === 'e' ? [2, 3, 4] : [3, 4]);
    await verify(prefix === 'e' ? [2] : [3], prefix === 'e' ? 3 : 2, '&Limit=1', token, resume);
    await verify([3], prefix === 'e' ? 1 : 2, '&IncludeNextUp=false&Limit=1', token, resume);
    assert.equal(partial.find((row: { Id: string }) => row.Id === id(prefix + 3)).UserData.PlaybackPositionTicks, 4800000000);
    await set(prefix + 3);
    await verify(prefix === 'e' ? [2, 3, 4] : [4]);
    await set(prefix + 4);
    await verify(prefix === 'e' ? [2, 3, 4] : []);
    await set(prefix + 2);
    await verify([]);
    await set(prefix + 1, false);
    await verify([]);
    await set(prefix + 4, false);
    await verify([4]);
    await set(prefix + 2, false);
    await verify([4]);
    await set(prefix + 3, false);
    await verify([]);
    await set(prefix + 2, false, 4800000000n);
    await verify([2, 3, 4]);
    await set(prefix + 2);
    await verify([3, 4]);
  }
  for (const path of ['/Shows/NextUp', '/AudioBooks/NextUp']) {
    assert.deepEqual(await (await request(path)).json(), { Items: [], TotalRecordCount: 0 });
  }
  const specials = ['standalone', 'before', 'after'];
  await database.insertBatch('BaseItems', [season(0), ...specials.map((key, index) =>
    item(key, 'TV.Episode', 'season0', 'Video', { SeriesId: ids.series, SeasonId: ids.season0, ParentIndexNumber: 0,
      SeriesPresentationUniqueKey: ids.series, IndexNumber: index + 1, Path: path.join(home, key + '.mp4'),
      Data: JSON.stringify(index === 1 ? { AirsBeforeSeasonNumber: 1, AirsBeforeEpisodeNumber: 2 }
        : index === 2 ? { AirsAfterSeasonNumber: 1 } : {}) }))]);
  await database.insertBatch('AncestorIds', ['season0', ...specials].flatMap(key =>
    (key === 'season0' ? ['series', 'folder'] : ['season0', 'series', 'folder']).map(parent =>
      postgresTestRow('AncestorIds', { ItemId: ids[key], ParentItemId: ids[parent] }))));
  const episodes = async (query: string, names: string[], count = names.length, parent = 'series') => {
    const response = await request('/Users/' + user.Id + '/Items?ParentId=' + id(parent) +
      '&IsFolder=false&Recursive=true&Fields=SpecialEpisodeNumbers&EnableImages=false&' + query);
    const body = await response.text();
    assert.equal(response.status, 200, query + ' ' + body);
    const page = JSON.parse(body);
    assert.equal(page.TotalRecordCount, count, query);
    assert.deepEqual(page.Items.map((item: { Id: string }) => item.Id), names.map(id), query);
    assert.equal(Object.hasOwn(page, 'StartIndex'), false);
    return page.Items;
  };
  await episodes('', ['standalone', 'e1', 'before', 'e2', 'after', 'e3', 'e4']);
  await episodes('IsSpecialEpisode=true', specials);
  await episodes('IsSpecialEpisode=false', ['e1', 'e2', 'e3', 'e4']);
  await episodes('IsStandaloneSpecial=true', ['standalone']);
  const inline = await episodes('IsStandaloneSpecial=false', ['e1', 'before', 'e2', 'after', 'e3', 'e4']);
  assert.deepEqual([inline[1].SortParentIndexNumber, inline[1].SortIndexNumber, inline[3].SortParentIndexNumber], [1, 2, 1]);
  await episodes('IsSpecialEpisode=true&IsStandaloneSpecial=false', ['before', 'after']);
  await episodes('IsStandaloneSpecial=false&StartIndex=1&Limit=2', ['before', 'e2'], 6);
  await episodes('IsStandaloneSpecial=false', ['e1', 'before', 'e2', 'after'], 4, 'season1');
  await episodes('StartItemId=' + id('e2'), [], 4);
  await episodes('StartItemId=' + id('e3') + '&IsStandaloneSpecial=false&Limit=0', [], 2);
  await episodes('StartItemId=' + id('e0') + '&Limit=0', []);
  await episodes('StartItemId=' + randomUUID(), []);
  const invalid = await request('/Items?ParentId=' + id('series') + '&IsSpecialEpisode=invalid');
  assert.equal(invalid.status, 400);
  await invalid.arrayBuffer();
  await set('e1');
  const continued = await (await request('/Shows/NextUp?SeriesId=' + id('series'))).json();
  assert.deepEqual(continued.Items.map((item: { Id: string }) => item.Id), ['before', 'e2', 'after', 'e3', 'e4'].map(id));
  const schedule = '/LiveTv/Programs?LibrarySeriesId=' + id('series') + '&UserId=' + user.Id;
  assert.deepEqual(await (await request(schedule)).json(), { Items: [], TotalRecordCount: 0 });
  assert.equal((await request(schedule, token, false)).status, 403);
  assert.equal((await request(schedule, randomUUID())).status, 401);
  for (const album of [id('film'), randomUUID()]) {
    const response = await request('/AudioBooks/NextUp?AlbumId=' + album);
    assert.equal(response.status, 500);
    assert.equal(await response.text(), 'The method or operation is not implemented.');
  }
  assert.equal((await request('/AudioBooks/NextUp?AlbumId=' + id('book'), token, false)).status, 404);
  assert.equal((await request('/Shows/NextUp?SeriesId=' + id('series') + '&UserId=' + other.Id, token, false)).status, 403);
  const own = await request('/Users/' + user.Id + '/Items/' + id('b2'), token, false);
  assert.equal(own.status, 200);
  assert.equal((await own.json()).Type, 'AudioBook');
});
