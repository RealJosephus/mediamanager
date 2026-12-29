import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { defaultUserData, hydrateItem, saveUserData } from '../../src/sessions/user-data.ts';
import { nativeGuid, wireGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestRow } from '../database/postgres-fixture.ts';
import { createTestRuntime } from '../helpers/runtime.ts';

export const requiredValidationServices = ['postgres'];

// Emby Server 4.10.1.0, captures 51729901712 and 51730658447. Deliberately
// separate the playback times, since rapid calls can share a stored second.
test('Emby continuation keeps the authorized tail across seasons and spoken book tracks', { timeout: 90000 }, async t => {
  const temp = await realpath(os.tmpdir());
  const home = await mkdtemp(path.join(temp, 'mediamanager-queue-'));
  const keys = ['root', 'library', 'folder', 'restricted', 'hidden', 'series', 'season1', 'season2', 'book', 'album', 'film',
    'season0', 'standalone', 'before', 'after', 'literature', 'shelf', 'single', 'paper', 'one',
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
    parents.set(book, ['book', number ? 'shelf' : 'hidden']);
    parents.set(track, ['album', folder]);
    const file = (key: string) => ({ RunTimeTicks: 12000000000n, Path: path.join(home, key + (key === episode ? '.mp4' : '.flac')),
      IndexNumber: number, TopParentId: ids[folder] });
    return [
      item(episode, 'TV.Episode', 'season' + parent, 'Video', { ...file(episode), SeriesId: ids.series,
        SeasonId: ids['season' + parent], SeriesPresentationUniqueKey: ids.series,
        IndexNumber: parent === 1 ? number : number - 2, ParentIndexNumber: parent }),
      item(book, 'AudioBook', 'book', 'Audio', { ...file(book), TopParentId: number ? ids.shelf : ids.hidden,
        Album: 'Mountain roads', AlbumArtists: 'Alpine Library', Artists: number ? 'Glacier' : 'Private reader' }),
      item(track, 'Audio.Audio', 'album', 'Audio', file(track)),
    ];
  });
  parents.set('book', ['shelf']);
  parents.set('one', ['shelf']);
  parents.set('single', ['one', 'shelf']);
  await database.insertBatch('BaseItems', [root,
    item('library', 'CollectionFolder', 'root', 'Unknown', { TopParentId: null, Path: path.join(programDataPath, 'root', 'default', 'Queue'),
      Data: JSON.stringify({ PhysicalFolderIds: [ids.folder] }) }),
    item('restricted', 'CollectionFolder', 'root', 'Unknown', { TopParentId: null, Path: path.join(programDataPath, 'root', 'default', 'Restricted'),
      Data: JSON.stringify({ PhysicalFolderIds: [ids.hidden] }) }),
    item('literature', 'CollectionFolder', 'root', 'Unknown', { TopParentId: null, Path: path.join(programDataPath, 'root', 'default', 'Literature'),
      Data: JSON.stringify({ CollectionType: 'books', PhysicalFolderIds: [ids.shelf] }) }),
    item('shelf', 'Folder', null, 'Unknown', { TopParentId: ids.shelf }),
    item('book', 'Folder', 'shelf', 'Unknown', { TopParentId: ids.shelf }),
    item('one', 'Folder', 'shelf', 'Unknown', { TopParentId: ids.shelf }),
    item('single', 'AudioBook', 'one', 'Audio', { TopParentId: ids.shelf, Path: path.join(home, 'single.m4b') }),
    item('folder', 'Folder', null), item('hidden', 'Folder', null, 'Unknown', { TopParentId: ids.hidden }),
    rootItem('series', 'TV.Series'), season(1), season(2),
    rootItem('album', 'Audio.MusicAlbum'), item('film', 'Movies.Movie', 'folder', 'Video'), ...children,
  ]);
  await database.insertBatch('AncestorIds', [...parents].flatMap(([key, ancestors]) => ancestors.map(parent =>
    postgresTestRow('AncestorIds', { ItemId: ids[key], ParentItemId: ids[parent] }))));
  const cover = await sharp({ create: { background: 'navy', width: 96, height: 96, channels: 3 } }).png().toBuffer();
  const coverPath = path.join(programDataPath, 'metadata', 'cover.png');
  await mkdir(path.dirname(coverPath), { recursive: true });
  await writeFile(coverPath, cover);
  await database.insert('BaseItemImageInfos', postgresTestRow('BaseItemImageInfos', {
    Id: nativeGuid(randomUUID()), ItemId: ids.book, ImageType: 0, Path: coverPath,
    Width: 96, Height: 96, Blurhash: null, DateModified: '2021-01-02 00:00:00',
  }));
  for (const account of [user, other]) {
    const profile = await runtime.users.getUser(account.Id);
    assert.ok(profile);
    await runtime.users.updatePolicy(account.Id, { ...profile.Policy, IsAdministrator: false,
      EnableLiveTvAccess: false, EnableAllFolders: false,
      EnabledFolders: account === user ? [ids.library, ids.literature] : [ids.library, ids.literature, ids.restricted] });
  }
  const base = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
  const request = (url: string, credential = token, emby = true, method = 'GET') => fetch(base + (emby ? '/emby' : '') + url, {
    method, signal: t.signal, headers: { Authorization: (emby ? 'Emby Client="Emby Web"' : 'MediaBrowser Client="Jellyfin Web"')
      + ', Token="' + credential + '"' },
  });
  const get = async (path: string, emby = true) => {
    const response = await request('/Users/' + user.Id + '/' + path, token, emby);
    const body = await response.text();
    assert.equal(response.status, 200, path + ' ' + body);
    return JSON.parse(body);
  };
  const view = async (emby = true) => (await get('Views', emby)).Items.find((row: { Id: string }) => row.Id === id('literature'));
  assert.equal((await view()).CollectionType, 'audiobooks');
  assert.equal((await view(false)).CollectionType, 'books');
  const counts = async (tail = '', credential = token, emby = true) => {
    const response = await request('/Items/Counts' + tail, credential, emby);
    assert.equal(response.status, 200);
    return response.json();
  };
  const visibleCounts = await counts();
  assert.deepEqual(visibleCounts, { MovieCount: 1, SeriesCount: 1, EpisodeCount: 4, ArtistCount: 0,
    TrailerCount: 0, ProgramCount: 0, MusicVideoCount: 0, BoxSetCount: 0, BookCount: 0, GameCount: 0,
    GameSystemCount: 0, SongCount: 9, AlbumCount: 2, ItemCount: 0 });
  assert.deepEqual(await counts('?UserId=' + user.Id + '&IsFavorite=true'), visibleCounts);
  assert.deepEqual(await counts('?UserId=' + other.Id), visibleCounts);
  const otherCounts = await counts('', otherToken);
  assert.equal(otherCounts.EpisodeCount, 5);
  assert.equal(otherCounts.SongCount, 11);
  const nativeCounts = await counts('', token, false);
  assert.equal(nativeCounts.SongCount, 4);
  assert.equal(nativeCounts.AudioBookCount, 5);
  assert.equal(nativeCounts.AlbumCount, 1);
  assert.ok(nativeCounts.ItemCount >= 10);
  assert.equal((await counts('?IsFavorite=true', token, false)).SongCount, 0);
  assert.equal((await request('/Items/Counts?UserId=' + other.Id, token, false)).status, 403);
  const shelf = 'Items?ParentId=' + id('literature') + '&Recursive=true&EnableImages=false';
  const album = await get(shelf + '&IncludeItemTypes=MusicAlbum&Limit=1');
  assert.equal(album.TotalRecordCount, 1);
  const spokenId = album.Items[0].Id;
  assert.match(spokenId, /^[0-9a-f]{32}$/u);
  assert.notEqual(spokenId, id('book'));
  for (const row of [album.Items[0], await get('Items/' + spokenId), (await get('Items?Ids=' + spokenId)).Items[0]]) {
    assert.equal(row.Id, spokenId);
    assert.equal(row.ParentId, undefined);
    if (row.UserData) assert.equal(row.UserData.ItemId, spokenId);
    assert.equal(row.Type, 'MusicAlbum');
    assert.equal(row.Name, 'Mountain roads');
    assert.equal(row.SupportsResume, true);
    assert.equal(row.RunTimeTicks, 48000000000);
    assert.equal(row.AlbumArtist, 'Alpine Library');
    assert.deepEqual(row.Artists, ['Glacier']);
    assert.deepEqual(row.AlbumArtists, []);
    assert.deepEqual(row.ArtistItems, []);
  }
  assert.equal((await get(shelf + '&IncludeItemTypes=MusicAlbum', false)).TotalRecordCount, 0);
  assert.equal((await get('Items/' + id('book'), false)).Type, 'Folder');
  assert.equal((await get('Items/' + id('book'))).Type, 'Folder');
  assert.equal((await request('/Users/' + user.Id + '/Items/' + spokenId, token, false)).status, 404);
  for (const selector of [spokenId, id('book')]) {
    const images = await request('/Items/' + selector + '/Images');
    assert.equal(images.status, 200);
    const listing = await images.json() as { ImageType: string }[];
    assert.deepEqual(listing.map(entry => entry.ImageType), ['Primary']);
    const image = await request('/Items/' + selector + '/Images/Primary');
    assert.equal(image.status, 200);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), cover);
  }
  assert.equal((await request('/Items/' + spokenId + '/Images/Primary', token, false)).status, 404);
  // Capture 51740236105. The virtual album owns its own themes and has no physical ancestors.
  const albumResource = async (tail: string) => {
    const url = '/Items/' + spokenId + '/' + tail;
    const response = await request(url);
    const body = await response.text();
    assert.equal(response.status, 200, tail + ' ' + body);
    assert.equal((await request(url, token, false)).status, 404);
    return JSON.parse(body);
  };
  const noTheme = { OwnerId: 0, Items: [], TotalRecordCount: 0 }, ownTheme = { ...noTheme, OwnerId: spokenId };
  for (const tail of ['Ancestors', 'LocalTrailers', 'SpecialFeatures']) assert.deepEqual(await albumResource(tail), []);
  for (const tail of ['ThemeSongs', 'ThemeVideos']) assert.deepEqual(await albumResource(tail + '?InheritFromParent=true'), ownTheme);
  assert.deepEqual(await albumResource('ThemeMedia?EnableThemeSongs=true&EnableThemeVideos=true&InheritFromParent=true'),
    { ThemeSongsResult: ownTheme, ThemeVideosResult: ownTheme, SoundtrackSongsResult: noTheme });
  assert.deepEqual(await albumResource('ThemeMedia?EnableThemeSongs=false&EnableThemeVideos=false'),
    { ThemeSongsResult: noTheme, ThemeVideosResult: noTheme, SoundtrackSongsResult: noTheme });
  const folders = await get(shelf + '&IncludeItemTypes=Folder');
  const directories = [id('shelf'), id('book'), id('one')].sort();
  assert.deepEqual(folders.Items.map((row: { Id: string }) => row.Id).sort(), directories);
  const types = shelf + '&IncludeItemTypes=Folder,MusicAlbum&SortBy=SortName';
  const paired = await get(types);
  assert.equal(paired.TotalRecordCount, 4);
  assert.deepEqual(paired.Items.map((row: { Id: string }) => row.Id), [id('book'), spokenId, id('one'), id('shelf')]);
  assert.equal((await get(types + '&StartIndex=1&Limit=1')).Items[0].Id, spokenId);
  assert.equal((await get(shelf + '&IncludeItemTypes=MusicAlbum&Ids=' + id('book'))).TotalRecordCount, 0);
  assert.equal((await get(shelf + '&IncludeItemTypes=Folder&Ids=' + spokenId)).TotalRecordCount, 0);
  assert.equal((await get(shelf + '&IncludeItemTypes=MusicAlbum&Ids=' + spokenId)).Items[0].Id, spokenId);
  assert.equal((await get(shelf + '&ExcludeItemIds=' + spokenId + '&IncludeItemTypes=Folder')).TotalRecordCount, 3);
  assert.equal((await get(shelf + '&ExcludeItemIds=' + spokenId + '&IncludeItemTypes=MusicAlbum')).TotalRecordCount, 0);
  assert.equal((await get(shelf + '&AlbumIds=' + spokenId)).TotalRecordCount, 4);
  assert.equal((await get(shelf + '&AlbumIds=' + id('book'))).TotalRecordCount, 0);
  const recordings = await get(shelf + '&IncludeItemTypes=Audio&SortBy=SortName');
  assert.equal(recordings.TotalRecordCount, 5);
  for (const row of [...recordings.Items, await get('Items/' + id('b2'))]) {
    assert.equal(row.Type, 'Audio');
    assert.equal(row.SupportsResume, true);
    assert.equal(row.AlbumId, row.Id === id('single') ? undefined : spokenId);
  }
  for (const parent of [id('book'), spokenId]) {
    const members = await get('Items?ParentId=' + parent + '&Fields=ParentId&SortBy=SortName');
    assert.equal(members.TotalRecordCount, 4);
    for (const member of members.Items) {
      assert.equal(member.ParentId, id('book'));
      assert.equal(member.AlbumId, spokenId);
    }
    const queue = await get('Items?Ids=' + parent + '&ProjectToMedia=true&StartIndex=1&Limit=2');
    assert.equal(queue.TotalRecordCount, 4);
    assert.deepEqual(queue.Items.map((row: { Id: string }) => row.Id), [id('b2'), id('b3')]);
  }
  const mixed = await get(shelf + '&ExcludeItemTypes=MusicAlbum,Audio');
  assert.deepEqual(mixed.Items.map((row: { Id: string }) => row.Id).sort(), directories);
  const change = async (path: string) => {
    const response = await request('/Users/' + user.Id + '/' + path, token, true, 'POST');
    const body = await response.text();
    assert.equal(response.status, 200, path + ' ' + body);
    return JSON.parse(body);
  };
  const favorite = 'FavoriteItems/' + spokenId;
  assert.equal((await change(favorite)).IsFavorite, true);
  const favorites = types + '&Filters=IsFavorite';
  assert.deepEqual((await get(favorites)).Items.map((row: { Id: string }) => row.Id), [spokenId]);
  assert.equal((await get(shelf + '&Filters=IsFavorite')).TotalRecordCount, 0);
  assert.equal((await get('Items/' + spokenId)).UserData.IsFavorite, true);
  assert.equal((await get('Items/' + id('book'))).UserData.IsFavorite, false);
  assert.equal((await get('Items/' + id('book'), false)).UserData.IsFavorite, false);
  const otherAlbum = await request('/Users/' + other.Id + '/Items/' + spokenId, otherToken);
  assert.equal((await otherAlbum.json()).UserData.IsFavorite, false);
  assert.equal((await change('Items/' + spokenId + '/Rating?Likes=true')).Likes, true);
  assert.equal((await get('Items/' + spokenId + '/UserData')).IsFavorite, true);
  assert.equal((await change('Items/' + spokenId + '/Rating/Delete')).Likes ?? null, null);
  assert.equal((await change(favorite + '/Delete')).IsFavorite, false);
  assert.equal((await get(favorites)).TotalRecordCount, 0);
  for (const played of [true, false]) {
    const result = await change('PlayedItems/' + spokenId + (played ? '' : '/Delete'));
    assert.equal(result.Played, played);
    assert.equal(result.PlayCount, Number(played));
    const members = await get('Items?ParentId=' + spokenId);
    assert.deepEqual(members.Items.map((item: { UserData: { Played: boolean } }) => item.UserData.Played),
      [played, played, played, played]);
    assert.deepEqual(await database.rows('UserData', { where: { ItemId: ids.b0 } }), []);
  }
  await database.insertBatch('BaseItems', [item('paper', 'Book', 'shelf', 'Book', {
    TopParentId: ids.shelf, Path: path.join(home, 'paper.epub') })]);
  assert.equal((await view()).CollectionType, 'books');
  let time = Date.UTC(2026, 0, 1);
  const set = async (key: string, played = true, position = 0n, viewer = user.Id) => {
    time += 2000;
    const [row] = await database.rows('BaseItems', { where: { Id: ids[key] } });
    const recording = await hydrateItem(database, row);
    assert.ok(recording, key);
    // Keep the preferred album and episode keys synchronized after a whole-book update.
    await saveUserData(database, nativeGuid(viewer), recording, {
      ...defaultUserData(undefined), Played: played, PlayCount: played ? 1 : 0, PlaybackPositionTicks: position,
      LastPlayedDate: played || position ? new Date(time).toISOString() : null,
    });
  };
  const homeCards = async (query: string, expected: string[], count = expected.length) => {
    const page = await get('Items/Resume?EnableImages=false' + query);
    assert.deepEqual(Object.keys(page).sort(), ['Items', 'TotalRecordCount']);
    assert.equal(page.TotalRecordCount, count, query + ' expected ' + expected.join(',') + ', got ' + JSON.stringify(page));
    assert.deepEqual(page.Items.map((row: { Id: string }) => row.Id), expected.map(id), query);
    for (const row of page.Items) {
      if (row.Type === 'Audio' && row.Id !== id('single')) assert.equal(row.AlbumId, spokenId);
      assert.equal(Object.hasOwn(row, 'UserData'), !query.includes('EnableUserData=false'));
    }
  };
  for (const [prefix, route] of [['e', '/Shows/NextUp?SeriesId=' + id('series')],
    ['b', '/AudioBooks/NextUp?AlbumId=' + spokenId], ['t', '/AudioBooks/NextUp?AlbumId=' + id('album')]]) {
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
          assert.equal(row.AlbumId, spokenId);
        }
        if (prefix === 'e') assert.equal(row.SeriesId, id('series'));
        assert.equal(Object.hasOwn(row, 'UserData'), !query.includes('EnableUserData=false'));
      }
      return result.Items;
    };
    await set(prefix + 0);
    await verify([]);
    await verify([], 0, '&Limit=1', token, resume);
    const media = '&MediaTypes=' + (prefix === 'e' ? 'Video' : 'Audio');
    if (prefix !== 't') await homeCards(media, []);
    await set(prefix + 1);
    if (prefix !== 't') {
      await homeCards('', []);
      await homeCards(media, [prefix + 2]);
      await homeCards(media + '&Limit=0', [], 1);
      await homeCards(media + '&Limit=1&StartIndex=1', []);
      await homeCards(media + '&IncludeNextUp=false', prefix === 'e' ? [] : ['b2']);
      await homeCards(media + '&EnableUserData=false&EnableTotalRecordCount=false', [prefix + 2], 0);
      await homeCards('&IncludeItemTypes=' + (prefix === 'e' ? 'Episode' : 'Audio'), [prefix + 2]);
    }
    await verify([2, 3, 4]);
    await verify([2], 3, '&Limit=1');
    if (prefix === 'e') {
      const legacy = '/Shows/NextUp?LegacyNextUp=true&UserId=' + user.Id;
      await verify([2], 1, '', token, legacy);
      await verify([2], 0, '&EnableTotalRecordCount=false&EnableResumable=false', token, legacy);
      await verify([2], 1, '&ParentId=' + id('library'), token, legacy);
      await verify([], 0, '&ParentId=' + id('literature'), token, legacy);
      await verify([2, 3, 4], 3, '&SeriesId=' + id('series'), token, legacy);
      await homeCards('&IncludeItemTypes=Movie,Episode', ['e2']);
    }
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
    if (prefix !== 't') {
      await homeCards(media, [prefix + 3]);
      await homeCards(media + '&IncludeNextUp=false', [prefix + 3]);
      await homeCards('&MediaTypes=Audio,Video', [prefix + 3]);
    }
    const partial = await verify([3, 4]);
    await verify([3], 2, '&Limit=1', token, resume);
    await verify([3], prefix === 'e' ? 1 : 2, '&IncludeNextUp=false&Limit=1', token, resume);
    assert.equal(partial.find((row: { Id: string }) => row.Id === id(prefix + 3)).UserData.PlaybackPositionTicks, 4800000000);
    await set(prefix + 3);
    await verify([4]);
    await verify([4], 1, '', token, resume);
    if (prefix !== 't') await homeCards(media, [prefix + 4]);
    await set(prefix + 1);
    await verify([2, 3, 4]);
    await verify([2, 4], 2, '', token, resume);
    if (prefix !== 't') await homeCards(media, [prefix + 2]);
    await verify([2, 4], 2, '', token,
      resume.split('&IncludeItemTypes=')[0] + '&MediaTypes=' + (prefix === 'e' ? 'Video' : 'Audio'));
    await set(prefix + 4);
    await verify([]);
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
  await set('single', false, 4800000000n);
  await homeCards('&MediaTypes=Audio&ParentId=' + id('one'), ['single']);
  await homeCards('&MediaTypes=Audio&ParentId=' + id('library'), []);
  await homeCards('&MediaTypes=Video&ParentId=' + id('literature'), []);
  await set('single', true);
  await homeCards('&MediaTypes=Audio&ParentId=' + id('literature'), ['b3']);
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
  for (const album of [id('film'), id('book'), randomUUID()]) {
    const response = await request('/AudioBooks/NextUp?AlbumId=' + album);
    assert.equal(response.status, 500);
    assert.equal(await response.text(), 'The method or operation is not implemented.');
  }
  assert.equal((await request('/AudioBooks/NextUp?AlbumId=' + id('book'), token, false)).status, 404);
  assert.equal((await request('/Shows/NextUp?SeriesId=' + id('series') + '&UserId=' + other.Id, token, false)).status, 403);
  const own = await request('/Users/' + user.Id + '/Items/' + id('b2'), token, false);
  assert.equal(own.status, 200);
  assert.equal((await own.json()).Type, 'AudioBook');
  const similar = async (suffix = '') => {
    const response = await request('/Items/' + spokenId + '/Similar?UserId=' + user.Id + suffix);
    const body = await response.text();
    assert.equal(response.status, 200, body);
    return JSON.parse(body);
  };
  assert.deepEqual(await similar(), { Items: [], TotalRecordCount: 0 });
  const artist = nativeGuid(randomUUID()), value = nativeGuid(randomUUID());
  ids.author = artist;
  await database.insert('BaseItems', item('author', 'Audio.MusicArtist', null, 'Unknown',
    { Name: 'Glacier', CleanName: 'glacier', TopParentId: null }));
  await database.insert('ItemValues', { ItemValueId: value, Type: 0, Value: 'Glacier', CleanValue: 'glacier' });
  for (const [title, name, library] of [['sea', 'A sea voyage', 'shelf'], ['pass', 'Sunlit passes', 'shelf'],
    ['secret', 'Private album', 'hidden']]) {
    ids[title] = nativeGuid(randomUUID());
    await database.insert('BaseItems', item(title, 'Folder', library, 'Unknown', { TopParentId: ids[library] }));
    await database.insert('AncestorIds', postgresTestRow('AncestorIds', { ItemId: ids[title], ParentItemId: ids[library] }));
    for (const number of [1, 2]) {
      const key = title + number;
      ids[key] = nativeGuid(randomUUID());
      await database.insert('BaseItems', item(key, 'AudioBook', title, 'Audio', { TopParentId: ids[library],
        Album: name, Artists: title === 'sea' ? 'Coast' : 'Glacier', Path: path.join(home, key + '.flac') }));
      await database.insertBatch('AncestorIds', [title, library].map(parent =>
        postgresTestRow('AncestorIds', { ItemId: ids[key], ParentItemId: ids[parent] })));
    }
  }
  for (const key of ['b1', 'b2', 'pass1', 'pass2', 'secret1', 'secret2']) {
    await database.insert('ItemValuesMap', { ItemId: ids[key], ItemValueId: value });
  }
  const related = await similar();
  assert.equal(related.TotalRecordCount, 2);
  assert.deepEqual(related.Items.map((item: { Name: string }) => item.Name), ['Sunlit passes', 'A sea voyage']);
  const limited = await similar('&Limit=1&EnableTotalRecordCount=false');
  assert.equal(limited.TotalRecordCount, 0);
  assert.equal(limited.Items[0].Id, related.Items[0].Id);
  const excluded = await similar('&ExcludeArtistIds=' + id('author'));
  assert.equal(excluded.TotalRecordCount, 1);
  assert.equal(excluded.Items[0].Id, related.Items[1].Id);
  const authored = await get(shelf + '&IncludeItemTypes=MusicAlbum&ArtistIds=' + id('author'));
  assert.deepEqual(authored.Items.map((item: { Id: string }) => item.Id).sort(), [spokenId, related.Items[0].Id].sort());
  ids.theme = nativeGuid(randomUUID());
  await database.insert('BaseItems', item('theme', 'Audio.Audio', null, 'Audio', {
    TopParentId: ids.shelf, OwnerId: ids.book, ExtraType: 8, Path: path.join(home, 'theme.flac'),
  }));
  const theme = await albumResource('ThemeMedia?EnableThemeSongs=true&EnableThemeVideos=false');
  assert.equal(theme.ThemeSongsResult.OwnerId, spokenId);
  assert.equal(theme.ThemeSongsResult.TotalRecordCount, 1);
  assert.equal(theme.ThemeSongsResult.Items[0].Id, id('theme'));
  assert.deepEqual(theme.ThemeVideosResult, noTheme);
  const access = await runtime.users.getUser(user.Id);
  assert.ok(access);
  await runtime.users.updatePolicy(user.Id, { ...access.Policy, EnabledFolders: [ids.library] });
  for (const tail of ['Ancestors', 'LocalTrailers', 'SpecialFeatures', 'ThemeMedia', 'ThemeMedia?EnableThemeSongs=false&EnableThemeVideos=false']) {
    assert.equal((await request('/Items/' + spokenId + '/' + tail)).status, 404);
  }

  // The missing-episode dialog is separate from the inline playback queue.
  for (const [key, number, slot, folder, date] of [
    ['missing', 1, 3, 'folder', '2020-04-04'], ['unaired', 1, 4, 'folder', '2099-12-01'],
    ['restrictedGap', 1, 5, 'hidden', '2020-04-05'], ['specialGap', 0, 4, 'folder', '2020-01-01'],
    ['otherGap', 2, 3, 'folder', '2021-04-04'],
  ] as const) {
    const season = 'season' + number;
    ids[key] = nativeGuid(randomUUID());
    await database.insert('BaseItems', item(key, 'TV.Episode', season, 'Video', { SeriesId: ids.series,
      SeasonId: ids[season], SeriesPresentationUniqueKey: ids.series, SeriesName: 'series', TopParentId: ids[folder],
      IndexNumber: slot, ParentIndexNumber: number, Path: null, IsVirtualItem: true, Overview: 'Synopsis ' + key,
      PremiereDate: date + ' 00:00:00' }));
    await database.insertBatch('AncestorIds', [season, 'series', folder].map(parent =>
      postgresTestRow('AncestorIds', { ItemId: ids[key], ParentItemId: ids[parent] })));
  }
  const missingPath = '/Shows/Missing?ImageTypeLimit=1&EnableImageTypes=Primary,Backdrop,Thumb&Fields=Overview';
  const gaps = async (parent: string, extra: string, expected: string[], count = expected.length, credential = token) => {
    const response = await request(missingPath + (parent && '&ParentId=' + id(parent)) + extra, credential);
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const page = JSON.parse(body);
    assert.equal(page.TotalRecordCount, count, body);
    assert.equal(Object.hasOwn(page, 'StartIndex'), false);
    assert.deepEqual(page.Items.map((row: { Id: string; Overview: string }) => [row.Id, row.Overview]),
      expected.map(name => [id(name), 'Synopsis ' + name]), body);
  };
  await gaps('series', '&IncludeSpecials=false&IncludeUnaired=false', ['missing', 'otherGap']);
  await gaps('season1', '&IncludeUnaired=true', ['missing', 'unaired']);
  await gaps('series', '&IncludeSpecials=true', ['specialGap', 'missing', 'otherGap']);
  await gaps('series', '&IncludeSpecials=true&IncludeUnaired=true&StartIndex=1&Limit=2', ['missing', 'unaired'], 4);
  await gaps('series', '&IncludeSpecials=true&IncludeUnaired=true&StartIndex=9&Limit=2', [], 4);
  await gaps('series', '&UserId=' + other.Id + '&IsMissing=false&LocationTypes=FileSystem&Filters=IsResumable',
    ['missing', 'otherGap']);
  await gaps('series', '', ['missing', 'restrictedGap', 'otherGap'], 3, otherToken);
  await gaps('library', '&EnableTotalRecordCount=false', ['missing', 'otherGap'], 0);
  await gaps('', '', ['missing', 'otherGap']);
  await episodes('', ['standalone', 'e1', 'before', 'e2', 'after', 'e3', 'e4']);
  assert.equal((await request(missingPath + '&IncludeUnaired=bad')).status, 400);
  assert.equal((await request(missingPath, randomUUID())).status, 401);
  assert.equal((await request(missingPath, token, false)).status, 404);
});
