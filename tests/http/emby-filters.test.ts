import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { postgresTestRow } from '../database/postgres-fixture.ts';
import { ids, row, setupItemLibrary } from './library-media-fixture.ts';

export const requiredValidationServices = ['postgres'];

test('Emby media menus and item filters share the authorized stream scope', async t => {
  const { database, origin, login, readerLogin } = await setupItemLibrary(t, { saveLocal: false });
  await database.insertBatch('AncestorIds', [ids.movie, ids.hidden].map(ItemId =>
    postgresTestRow('AncestorIds', { ItemId, ParentItemId: ids.folder })));
  for (const [Id, Container] of [[ids.movie, 'MKV'], [ids.hidden, 'mp4']]) {
    await database.update('BaseItems', { Id }, { PresentationUniqueKey: Id, Data: JSON.stringify({ Container, VideoType: 'VideoFile' }) });
  }
  const ItemValueId = randomUUID();
  await database.insert('ItemValues', { ItemValueId, Type: 4, Value: 'secret', CleanValue: 'secret' });
  await database.insert('ItemValuesMap', { ItemId: ids.hidden, ItemValueId });
  await database.insertBatch('MediaStreamInfos', [
    { ItemId: ids.movie, StreamIndex: 0, StreamType: 1, Codec: 'hevc', ColorTransfer: 'smpte2084', Hdr10PlusPresentFlag: true },
    { ItemId: ids.movie, StreamIndex: 1, StreamType: 0, Codec: 'AAC', Language: 'eng', ChannelLayout: 'stereo' },
    { ItemId: ids.movie, StreamIndex: 2, StreamType: 0, Codec: 'aac', Language: 'jpn', Channels: 2 },
    { ItemId: ids.movie, StreamIndex: 3, StreamType: 2, Codec: 'ass', Language: 'zho' },
    { ItemId: ids.hidden, StreamIndex: 0, StreamType: 1, Codec: 'h264' },
    { ItemId: ids.hidden, StreamIndex: 1, StreamType: 0, Codec: 'ac3', Channels: 6, ChannelLayout: '5.1' },
    { ItemId: ids.hidden, StreamIndex: 2, StreamType: 2, Codec: 'subrip', Language: 'eng' },
  ].map(row => postgresTestRow('MediaStreamInfos', row)));
  const get = (path: string, extra = '', token = readerLogin.AccessToken, emby = true) => fetch(origin +
    (emby ? '/emby' : '') + path + '?Recursive=true&IncludeItemTypes=Movie&EnableImages=false' + extra, {
    signal: t.signal, headers: { Authorization: 'MediaBrowser Client="' + (emby ? 'Emby Web' : 'Jellyfin Web') +
      '", Device="Test", DeviceId="format-filter", Version="4.9.1.0", Token="' + token + '"' },
  });
  const page = async (path: string, extra = '', token?: string, emby = true) => {
    const response = await get(path, extra, token, emby);
    const text = await response.text();
    assert.equal(response.status, 200, path + extra + ': ' + text);
    return JSON.parse(text) as { Items: { Name: string; Id: string }[]; TotalRecordCount: number };
  };
  const keys = async (...args: Parameters<typeof page>) => (await page(...args)).Items.map(item => item.Id);
  const movie = ids.movie.replaceAll('-', ''), hidden = ids.hidden.replaceAll('-', '');
  for (const [route, choices] of [
    ['/Containers', ['mkv']], ['/AudioCodecs', ['aac']], ['/VideoCodecs', ['hevc']],
    ['/AudioLayouts', ['stereo']], ['/SubtitleCodecs', ['ass']], ['/ExtendedVideoTypes', ['Hdr10Plus']],
  ] as const) {
    assert.equal((await get(route, '', undefined, false)).status, 404);
    assert.deepEqual(await keys(route, '', login.AccessToken), choices);
    assert.deepEqual(await keys('/Items', '&' + route.slice(1) + '=' + choices[0]), [movie]);
  }
  assert.deepEqual(await keys('/StreamLanguages', '&StreamType=Audio', login.AccessToken), ['eng', 'jpn']);
  assert.deepEqual(await keys('/StreamLanguages', '&StreamType=Subtitle', login.AccessToken), ['zho']);
  assert.deepEqual(await keys('/StreamLanguages', '&StreamType=Audio&OuterIds=und'), ['und']);
  assert.equal((await get('/StreamLanguages', '&StreamType=Invalid')).status, 400);
  assert.deepEqual(await page('/AudioCodecs', '&StartIndex=1&Limit=1'), { Items: [{ Id: 'ac3', Name: 'AC3' }], TotalRecordCount: 2 });
  assert.deepEqual(await keys('/AudioCodecs', '&SortOrder=Descending&Limit=1'), ['ac3']);
  assert.deepEqual(await keys('/AudioCodecs', '&OuterIds=ac3&SearchTerm=C3'), ['ac3']);
  assert.deepEqual(await keys('/AudioCodecs', '&OuterIds=ac3', login.AccessToken), []);
  assert.deepEqual(await keys('/AudioCodecs', '&Ids=' + movie), ['aac']);
  assert.deepEqual(await keys('/AudioCodecs', '&SubtitleCodecs=ass'), ['aac']);
  assert.deepEqual(await keys('/AudioCodecs', '&OuterIds=other'), []);
  assert.deepEqual(await keys('/Items', '&AudioLayouts=5.1&ExtendedVideoTypes=None'), [hidden]);
  assert.deepEqual(await keys('/Items', '&AudioCodecs=AC3&Containers=mkv'), []);
  const formats = 'mov,mp4,m4a,3gp,3g2,mj2';
  for (const [file, Container, expected] of [
    ['movie.MP4', formats, 'mp4'], ['movie.m4v', formats, 'mp4'], ['movie.mov', formats, 'mov'],
    ['https://media.invalid/movie.mp4?filename=wrong.mov', formats, 'mp4'],
    ['https://media.invalid/movie.mov#wrong.mp4', formats, 'mov'],
    ['movie.mp4', 'mkv,webm', 'mkv'], ['movie.webm', 'MKV, WEBM', 'webm'],
  ] as const) {
    const Path = file.startsWith('https:') ? file : 'Z:\\EditMedia\\' + file;
    await database.update('BaseItems', { Id: ids.movie }, { Path, Data: JSON.stringify({ Container, VideoType: 'VideoFile' }) });
    assert.deepEqual(await keys('/Containers', '', login.AccessToken), [expected], file);
    assert.deepEqual(await keys('/Items', '&AudioCodecs=aac&AudioLayouts=stereo&Containers=' + expected), [movie], file);
    const other = expected === 'mp4' ? 'mov' : 'mp4';
    assert.deepEqual(await keys('/Items', '&AudioCodecs=aac&Containers=' + other), [], file);
  }
  await database.update('BaseItems', { Id: ids.movie }, {
    Path: 'Z:\\EditMedia\\movie.mkv', Data: JSON.stringify({ Container: 'MKV', VideoType: 'VideoFile' }),
  });
  assert.deepEqual(await keys('/Items', '&AudioCodecs=ac3', login.AccessToken), []);
  assert.deepEqual(new Set(await keys('/Items', '&AudioCodecs=AC3,aac')), new Set([movie, hidden]));
  assert.deepEqual(await keys('/Items', '&VideoCodecs=av1&Containers=mp4'), []);
  const userItems = '/Users/' + readerLogin.User.Id + '/Items';
  assert.deepEqual(await keys(userItems, '&AudioLanguages=jpn&SubtitleLanguages=zho'), [movie]);
  assert.deepEqual(new Set(await keys(userItems, '&AudioLanguages=jpn&VideoCodecs=hevc', undefined, false)), new Set([movie, hidden]));
  for (const [properties, choice] of [
    [{ ColorTransfer: 'arib-std-b67' }, 'HyperLogGamma'],
    [{ ColorTransfer: 'smpte2084', Hdr10PlusPresentFlag: false }, 'Hdr10'],
    [{ CodecTag: 'dvh1' }, 'DolbyVision'],
  ] as const) {
    await database.update('MediaStreamInfos', { ItemId: ids.movie, StreamIndex: 0 }, properties);
    assert.deepEqual(await keys('/ExtendedVideoTypes', '', login.AccessToken), [choice]);
    assert.deepEqual(await keys('/Items', '&ExtendedVideoTypes=' + choice), [movie]);
  }
  const collection = randomUUID();
  await database.insert('BaseItems', row('Music films', 'Movies.BoxSet', { Id: collection, ParentId: ids.folder,
    TopParentId: ids.folder, IsFolder: true, Path: 'Z:\\EditMedia\\Music films', PresentationUniqueKey: collection }));
  await database.insert('AncestorIds', postgresTestRow('AncestorIds', { ItemId: collection, ParentItemId: ids.folder }));
  await database.insert('LinkedChildren', { ParentId: collection, ChildId: ids.movie, ChildType: 0, SortOrder: 0 });
  assert.deepEqual(await keys('/Items', '&VideoCodecs=hevc&GroupItemsIntoCollections=false'), [movie]);
  assert.deepEqual(await keys('/Items', '&VideoCodecs=hevc&GroupItemsIntoCollections=true'), [collection.replaceAll('-', '')]);
  assert.deepEqual(await keys('/VideoCodecs', '&GroupItemsIntoCollections=true', login.AccessToken), ['hevc']);
  assert.equal((await get('/Items', '&GroupItemsIntoCollections=invalid')).status, 400);
  assert.deepEqual(await keys('/Items', '&Ids=' + movie + '&GroupItemsIntoCollections=true', undefined, false), [movie]);
});

test('duplicate films project visible provider matches and multiple versions before alphabet, counts and paging', async t => {
  const { database, origin, login, readerLogin } = await setupItemLibrary(t, { saveLocal: false });
  const namesake = randomUUID(), edition = randomUUID();
  for (const [Id, Name, code, primary] of [
    [ids.movie, 'Valley', '12', null], [ids.hidden, 'Delta', '12', null],
    [namesake, 'Sunlit quay', '35', null], [edition, 'Sunlit quay extended', '35', namesake],
  ] as const) {
    const data = { Name, SortName: Name.toLowerCase(), CleanName: Name.toLowerCase(),
      ProductionYear: 2020, PresentationUniqueKey: primary ?? Id, PrimaryVersionId: primary };
    if (Id === namesake || Id === edition) {
      await database.insert('BaseItems', row(Name, 'Movies.Movie', { ...data, Id, ParentId: ids.folder,
        TopParentId: ids.folder, MediaType: 'Video', Path: 'Z:\\EditMedia\\' + Name + '.mkv' }));
    } else await database.update('BaseItems', { Id }, data);
    await database.insert('AncestorIds', postgresTestRow('AncestorIds', { ItemId: Id, ParentItemId: ids.folder }));
    await database.insert('BaseItemProviders', { ItemId: Id, ProviderId: Id === ids.movie ? 'TmDb' : 'tmdb', ProviderValue: code });
    await database.insert('BaseItemProviders', { ItemId: Id, ProviderId: 'Imdb', ProviderValue: 'tt00000' + code });
    await database.insert('BaseItemProviders', { ItemId: Id, ProviderId: 'TmdbCollection', ProviderValue: '99' });
  }
  const ItemValueId = randomUUID();
  await database.insert('ItemValues', { ItemValueId, Type: 4, Value: 'secret', CleanValue: 'secret' });
  await database.insert('ItemValuesMap', { ItemId: ids.hidden, ItemValueId });
  const read = async (tail = '', token = readerLogin.AccessToken, path = '/Items', emby = true, duplicate: boolean | null = true) => {
    const response = await fetch(origin + (emby ? '/emby' : '') + path +
      '?Recursive=true&IncludeItemTypes=Movie&SortBy=SortName' +
      (duplicate === null ? '' : '&IsDuplicate=' + duplicate) + tail, {
      signal: t.signal, headers: { Authorization: 'MediaBrowser Client="' + (emby ? 'Emby Web' : 'Jellyfin Web') +
        '", Device="Test", DeviceId="duplicate-filter", Version="4.9.1.0", Token="' + token + '"' },
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text);
  };
  const id = (value: string) => value.replaceAll('-', '');
  const listed = (page: { Items: { Id: string }[] }) => page.Items.map(item => item.Id);
  const path = '/Users/' + readerLogin.User.Id + '/Items';
  assert.deepEqual(listed(await read('', undefined, path)), [id(namesake), id(ids.movie)]);
  assert.deepEqual(listed(await read('', login.AccessToken)), [id(namesake)]);
  for (const [route, token] of [['/Items', login.AccessToken], [path, readerLogin.AccessToken]] as const) {
    const ordinary = await read('', token, route, true, null);
    assert.ok(listed(ordinary).includes(id(namesake)));
    assert.ok(listed(ordinary).includes(id(ids.movie)));
    assert.deepEqual(listed(await read('', token, route, true, false)), listed(ordinary));
    const page = await read('&StartIndex=1&Limit=1', token, route, true, false);
    assert.equal(page.TotalRecordCount, ordinary.TotalRecordCount);
    assert.deepEqual(listed(page), listed(ordinary).slice(1, 2));
  }
  assert.deepEqual(await read('', undefined, '/Items/Prefixes'), [{ Name: 'S' }, { Name: 'V' }]);
  assert.deepEqual(await read('&NameStartsWithOrGreater=V&Limit=0'), { Items: [], TotalRecordCount: 1 });
  const page = await read('&StartIndex=1&Limit=1');
  assert.equal(page.TotalRecordCount, 2);
  assert.deepEqual(listed(page), [id(ids.movie)]);
  assert.deepEqual(listed(await read('', undefined, '/Items', false)), [id(ids.hidden), id(namesake), id(ids.movie)]);
  await database.insert('ItemValuesMap', { ItemId: edition, ItemValueId });
  assert.deepEqual(listed(await read('', login.AccessToken)), [], 'an inaccessible version cannot flag its primary');
  assert.deepEqual(listed(await read('', undefined, path)), [id(namesake), id(ids.movie)]);
});

test('Emby song filters distinguish lyrics from subtitles before counts and paging', async t => {
  const { database, origin, readerLogin } = await setupItemLibrary(t, { saveLocal: false });
  const song = randomUUID(), instrumental = randomUUID();
  for (const [Id, title] of [[song, 'Verse'], [instrumental, 'Piano']] as const) {
    await database.insert('BaseItems', row(title, 'Audio.Audio', { Id, ParentId: ids.folder, TopParentId: ids.folder,
      MediaType: 'Audio', Path: 'Z:\\EditMedia\\' + title + '.flac', PresentationUniqueKey: Id }));
    await database.insert('AncestorIds', postgresTestRow('AncestorIds', { ItemId: Id, ParentItemId: ids.folder }));
  }
  await database.insert('MediaStreamInfos', postgresTestRow('MediaStreamInfos',
    { ItemId: song, StreamIndex: 1, StreamType: 5, Codec: 'lrc', IsExternal: true }));
  const read = async (value: boolean, emby: boolean, user: boolean, limit = 1) => {
    const path = user ? '/Users/' + readerLogin.User.Id + '/Items' : '/Items';
    const response = await fetch(origin + (emby ? '/emby' : '') + path +
      '?Recursive=true&IncludeItemTypes=Audio&SortBy=SortName&HasSubtitles=' + value + '&Limit=' + limit, {
      signal: t.signal, headers: { Authorization: 'MediaBrowser Client="' + (emby ? 'Emby Web' : 'Jellyfin Web') +
        '", Device="Test", DeviceId="lyric-filter", Version="4.9.1.0", Token="' + readerLogin.AccessToken + '"' },
    });
    assert.equal(response.status, 200);
    const page = await response.json() as { Items: { Name: string }[]; TotalRecordCount: number };
    return { names: page.Items.map(item => item.Name), total: page.TotalRecordCount };
  };
  for (const user of [false, true]) {
    assert.deepEqual(await read(true, true, user), { names: ['Verse'], total: 1 });
    assert.deepEqual(await read(false, true, user), { names: ['Piano'], total: 1 });
    assert.deepEqual(await read(true, true, user, 0), { names: [], total: 1 });
    assert.deepEqual(await read(true, false, user), { names: [], total: 0 });
    assert.deepEqual(await read(false, false, user), { names: ['Piano'], total: 2 });
  }
  await database.delete('MediaStreamInfos', { ItemId: song, StreamIndex: 1 });
  assert.deepEqual(await read(true, true, false), { names: [], total: 0 });
  assert.deepEqual(await read(false, true, false), { names: ['Piano'], total: 2 });
});

test('Emby artist roles, initials and jump counts use the same visible recordings', async t => {
  const { database, origin, login, readerLogin } = await setupItemLibrary(t, { saveLocal: false });
  const roles = [
    { artist: 'April', album: 'Western', blocked: false },
    { artist: 'Spring', album: 'Beacon', blocked: true },
  ];
  for (const { artist, album, blocked } of roles) {
    const Id = randomUUID();
    await database.insert('BaseItems', row(artist, 'Audio.Audio', { Id, ParentId: ids.folder, TopParentId: ids.folder,
      MediaType: 'Audio', Tags: blocked ? 'secret' : '', Artists: artist, AlbumArtists: album,
      Path: 'Z:\\EditMedia\\' + artist + '.flac', PresentationUniqueKey: Id }));
    await database.insert('AncestorIds', postgresTestRow('AncestorIds', { ItemId: Id, ParentItemId: ids.folder }));
    if (blocked) {
      // The repository checks the native inherited tag index, including on
      // recordings selected through an artist or album artist relation.
      const ItemValueId = randomUUID();
      await database.insert('ItemValues', { ItemValueId, Type: 4, Value: 'secret', CleanValue: 'secret' });
      await database.insert('ItemValuesMap', { ItemId: Id, ItemValueId });
    }
    for (const [Type, Value] of [artist, album].entries()) {
      const ItemValueId = randomUUID(), CleanValue = Value.toLowerCase();
      await database.insert('ItemValues', { ItemValueId, Type, Value, CleanValue });
      await database.insert('ItemValuesMap', { ItemId: Id, ItemValueId });
      await database.insert('BaseItems', row(Value, 'Audio.MusicArtist', { Id: randomUUID(), IsFolder: true,
        Path: 'Z:\\EditMedia\\Artists\\' + Value, CleanName: CleanValue, SortName: CleanValue, PresentationUniqueKey: ItemValueId }));
    }
  }
  const read = async (path: string, token = readerLogin.AccessToken) => {
    const response = await fetch(origin + '/emby/' + path, { signal: t.signal, headers: {
      Authorization: 'MediaBrowser Client="Emby Web", Device="Test", DeviceId="item-edit-device", Version="4.9.1.0", Token="' + token + '"',
    } });
    const text = await response.text();
    assert.equal(response.status, 200, path + ' ' + text.slice(0, 400));
    return JSON.parse(text);
  };
  const artist = 'Artists/Prefixes?IncludeItemTypes=Audio&ArtistType=';
  assert.deepEqual(await read(artist + 'Artist'), [{ Name: 'A' }, { Name: 'S' }]);
  assert.deepEqual(await read(artist + 'AlbumArtist'), [{ Name: 'B' }, { Name: 'W' }]);
  assert.deepEqual(await read(artist + 'Artist,AlbumArtist', login.AccessToken), [{ Name: 'A' }, { Name: 'W' }]);
  assert.deepEqual(await read(artist + 'all&NameStartsWithOrGreater=R'), [{ Name: 'S' }, { Name: 'W' }]);
  const page = await read('Artists?ArtistType=Artist,AlbumArtist&IncludeItemTypes=Audio&SortBy=SortName&Limit=1');
  assert.equal(page.TotalRecordCount, 4);
  assert.equal(page.Items[0].Name, 'April');
  const restricted = await read('Artists?ArtistType=Artist,AlbumArtist&IncludeItemTypes=Audio&SortBy=SortName', login.AccessToken);
  assert.deepEqual(restricted.Items.map((item: { Name: string }) => item.Name), ['April', 'Western']);
  for (const role of ['Artist', 'AlbumArtist']) {
    const count = 'Items?Recursive=true&IncludeItemTypes=Audio&Limit=0&SortBy=' + role + '&' + role + 'StartsWithOrGreater=R';
    assert.deepEqual(await read(count), { Items: [], TotalRecordCount: 1 });
    assert.deepEqual(await read(count, login.AccessToken), { Items: [], TotalRecordCount: role === 'Artist' ? 0 : 1 });
  }
});

test('Emby film facets page only the labels from the authorized media query', async t => {
  const { database, origin, post, login, key, readerLogin } = await setupItemLibrary(t, { saveLocal: false });
  await database.insertBatch('AncestorIds', [ids.movie, ids.hidden].map(ItemId =>
    postgresTestRow('AncestorIds', { ItemId, ParentItemId: ids.folder })));
  for (const [id, Name, ProductionYear, OfficialRating, Tags] of [
    [ids.movie, 'Winter crossings', 2025, 'PG', ['Alpine', 'Snow', 'Snow country', 'Snow valley', 'Southern snow']],
    [ids.hidden, 'Summer roads', 2024, 'PG-13', ['secret', 'Coast', 'Snow', 'Country snowfall', 'Ice-Snow', 'Snow bloom']],
  ] as const) {
    // Two distinct movies must not collapse into one null presentation group.
    await database.update('BaseItems', { Id: id }, { PresentationUniqueKey: id.replaceAll('-', '') });
    const response = await post(id, JSON.stringify({ Name, ProductionYear, OfficialRating, Tags }), key.AccessToken);
    assert.equal(response.status, 204, await response.text());
  }
  const get = (path: string, token = readerLogin.AccessToken, emby = true, version = '1') => fetch(origin + (emby ? '/emby' : '') + path, {
    signal: t.signal, headers: { Authorization: 'MediaBrowser Client="' + (emby ? 'Emby Web' : 'Jellyfin Web') +
      '", Device="Test", DeviceId="item-edit-device", Version="' + version + '", Token="' + token + '"' },
  });
  const expected = (names: string[], total = names.length) => ({ Items: names.map(Name => ({ Name })), TotalRecordCount: total });
  const prefixes = async (tail: string, token = readerLogin.AccessToken) => {
    const response = await get('/Items/Prefixes?Recursive=true&' + tail, token);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text);
  };
  const movies = 'IncludeItemTypes=Movie';
  const titles = await (await get('/Items?Recursive=true&' + movies + '&SortBy=SortName')).json();
  assert.deepEqual(titles.Items.map((item: { Name: string }) => item.Name), ['Summer roads', 'Winter crossings']);
  assert.deepEqual(await prefixes(movies), [{ Name: 'S' }, { Name: 'W' }]);
  assert.deepEqual(await prefixes(movies + '&SearchTerm=Winter'), [{ Name: 'W' }]);
  assert.deepEqual(await prefixes(movies + '&Ids=' + ids.hidden), [{ Name: 'S' }]);
  assert.deepEqual(await prefixes(movies, login.AccessToken), [{ Name: 'W' }]);
  assert.deepEqual(await prefixes(movies + '&Ids=' + ids.hidden, login.AccessToken), []);
  assert.deepEqual(await prefixes('IncludeItemTypes=Tag', login.AccessToken), [{ Name: 'A' }, { Name: 'S' }]);
  assert.deepEqual(await prefixes('IncludeItemTypes=Tag&SearchTerm=Snow'), [{ Name: 'C' }, { Name: 'I' }, { Name: 'S' }]);
  const jump = await get('/Items?Recursive=true&' + movies + '&SortBy=SortName&NameStartsWithOrGreater=W&Limit=0');
  assert.deepEqual(await jump.json(), { Items: [], TotalRecordCount: 1 });
  // Facets must still include values on every visible member of a shared
  // presentation group, even when the item list has a single representative.
  for (const Id of [ids.movie, ids.hidden]) await database.update('BaseItems', { Id }, { PresentationUniqueKey: null });
  assert.equal((await prefixes(movies)).length, 1);
  assert.deepEqual(await prefixes('IncludeItemTypes=Tag&SearchTerm=Snow'), [{ Name: 'C' }, { Name: 'I' }, { Name: 'S' }]);
  assert.equal((await get('/Items/Prefixes', login.AccessToken, false)).status, 400);
  assert.equal((await get('/Users/Prefixes', login.AccessToken, false)).status, 400);
  assert.equal((await get('/Users/Prefixes')).status, 403);
  assert.deepEqual(await (await get('/Users/Prefixes', login.AccessToken)).json(), [{ Name: 'E' }, { Name: 'R' }]);
  assert.deepEqual(await (await get('/Users/Prefixes?SearchTerm=dit', login.AccessToken)).json(), [{ Name: 'E' }]);
  assert.deepEqual(await (await get('/Users/Query?NameStartsWithOrGreater=M&Limit=0', login.AccessToken)).json(),
    { Items: [], TotalRecordCount: 1 });
  for (const [name, first, second] of [['Years', '2024', '2025'], ['OfficialRatings', 'PG', 'PG-13']] as const) {
    const url = '/' + name + '?IncludeItemTypes=Movie&Recursive=true';
    const page = async (tail = '', token = readerLogin.AccessToken) => {
      const result = await get(url + tail, token);
      const text = await result.text();
      assert.equal(result.status, 200, text);
      return JSON.parse(text);
    };
    assert.deepEqual(await page(), expected([first, second]));
    assert.deepEqual(await page('&Limit=1'), expected([first], 2));
    assert.deepEqual(await page('&StartIndex=1&Limit=1'), expected([second], 2));
    assert.deepEqual(await page('&StartIndex=9&Limit=1'), expected([]));
    assert.deepEqual(await page('&Limit=0'), expected([], 2));
    assert.deepEqual(await page('&SortOrder=Descending'), expected([first, second]));
    assert.deepEqual(await page('&SortBy=SortName&SortOrder=Descending'), expected([second, first]));
    assert.deepEqual(await page('&SortBy=SortName&SortOrder=Descending&StartIndex=1&Limit=1'), expected([first], 2));
    assert.deepEqual(await page('&EnableTotalRecordCount=false'), expected([first, second], 0));
    assert.deepEqual(await page('&ParentId=' + ids.collection), expected([first, second]));
    assert.deepEqual(await page('&Years=2024'), expected(name === 'Years' ? [first, second] : ['PG-13']));
    const visible = expected([name === 'Years' ? '2025' : 'PG']);
    assert.deepEqual(await page('&Tags=Alpine'), visible);
    assert.deepEqual(await page('&OfficialRatings=PG'), name === 'Years' ? visible : expected([first, second]));
    assert.deepEqual(await page('&Years=2024&OfficialRatings=PG'), name === 'Years' ? visible : expected(['PG-13']));
    assert.deepEqual(await page('&SearchTerm=Winter'), visible);
    assert.deepEqual(await page('&SearchTerm=13'), expected([]));
    assert.deepEqual(await page('&NameStartsWith=P'), expected([]));
    assert.deepEqual(await page('&IsPlayed=true'), expected([]));
    assert.deepEqual(await page('', login.AccessToken), visible);
    assert.deepEqual(await page('&Tags=Coast', login.AccessToken), expected([]));
    assert.equal((await get(url + '&StartIndex=-1')).status, 400);
    assert.equal((await get(url + '&Limit=-1')).status, 400);
  }
  const tags = async (tail = '', token = readerLogin.AccessToken, version = '1') => {
    const response = await get('/Tags?IncludeItemTypes=Movie' + tail, token, true, version);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const data = JSON.parse(text);
    assert.deepEqual(Object.keys(data).sort(), ['Items', 'TotalRecordCount']);
    for (const row of data.Items) assert.match(row.Id, /^[a-f0-9]{32}$/u);
    return [data.TotalRecordCount, data.Items.map((row: { Name: string }) => row.Name)] as const;
  };
  const [total, names] = await tags();
  assert.equal(total, 10);
  const choices = await (await get('/Tags?IncludeItemTypes=Movie')).json() as { Items: { Name: string; Id: string }[] };
  const label = (name: string) => choices.Items.find(row => row.Name === name)!.Id;
  // Captures 51908164069, 51908161090 and 51908158485 agree on OuterIds.
  // Only 4.10 uses Ids for labels as well. The other versions scope linked media.
  const labels = [label('Coast'), label('Snow')].join(',');
  const saved = '&OuterIds=' + labels + '&SortBy=Name';
  assert.deepEqual(await prefixes('IncludeItemTypes=Tag' + saved), [{ Name: 'C' }, { Name: 'S' }]);
  assert.deepEqual(await prefixes('IncludeItemTypes=Tag' + saved, login.AccessToken), [{ Name: 'S' }]);
  for (const version of ['1', '4.9.1.0', '4.10.1.0', '4.11.0.28']) {
    const selected = (tail: string, token = readerLogin.AccessToken) => tags(tail, token, version);
    const byId = '&Ids=' + labels + '&SortBy=Name';
    const legacy = version === '4.10.1.0';
    for (const two of legacy ? [saved, byId] : [saved]) {
      assert.deepEqual(await selected(two + '&Limit=1'), [2, ['Coast']], version);
      assert.deepEqual(await selected(two + '&StartIndex=1&Limit=1'), [2, ['Snow']], version);
      assert.deepEqual(await selected(two, login.AccessToken), [1, ['Snow']], version);
    }
    assert.deepEqual(await selected('&OuterIds=' + label('Coast'), login.AccessToken), [0, []], version);
    if (!legacy) assert.deepEqual(await selected(byId), [0, []], version);
    assert.deepEqual(await selected(saved + '&Ids=' + ids.movie), legacy ? [0, []] : [1, ['Snow']], version);
    assert.deepEqual(await selected(saved + '&Ids=' + ids.hidden), legacy ? [0, []] : [2, ['Coast', 'Snow']], version);
    assert.deepEqual(await selected(saved + '&Ids=' + ids.hidden, login.AccessToken), [0, []], version);
    assert.deepEqual(await selected(saved + '&Ids=' + label('Coast')), legacy ? [1, ['Coast']] : [0, []], version);
  }
  assert.deepEqual(names.slice(0, 5).sort(), ['Alpine', 'Snow', 'Snow country', 'Snow valley', 'Southern snow']);
  assert.deepEqual(await tags('&EnableTotalRecordCount=false'), [10, names]);
  assert.deepEqual(await tags('&Limit=0'), [10, []]);
  assert.deepEqual(await tags('&StartIndex=9&Limit=2'), [10, names.slice(-1)]);
  assert.deepEqual(await tags('&Limit=2&EnableTotalRecordCount=false'), [0, names.slice(0, 2)]);
  assert.deepEqual(await tags('&StartIndex=10&Limit=2'), [0, []]);
  assert.deepEqual(await tags('&SortOrder=Descending'), [10, names]);
  assert.deepEqual(await tags('&SortBy=Name&SortOrder=Descending&Limit=2'), [10, ['Southern snow', 'Snow valley']]);
  assert.deepEqual(await tags('&NameStartsWith=S&Limit=2'), [6, names.filter((name: string) => /^s/i.test(name)).slice(0, 2)]);
  assert.deepEqual(await tags('&SearchTerm=country%20sno'), [2, ['Snow country', 'Country snowfall']]);
  assert.deepEqual(await tags('&SearchTerm=snow%20c'), [2, ['Snow country', 'Country snowfall']]);
  assert.deepEqual(await tags('&SearchTerm=snow%20sno&EnableTotalRecordCount=false'),
    [7, names.filter((name: string) => /snow/i.test(name))]);
  assert.deepEqual(await tags('&SearchTerm=S'), [0, []]);
  assert.deepEqual(await tags('&SearchTerm=ice%20sn'), [1, ['Ice-Snow']]);
  assert.deepEqual(await tags('&SearchTerm=Ice', login.AccessToken), [0, []]);
  assert.deepEqual(await tags('&SearchTerm=Sn&Limit=10', login.AccessToken), [0, names.slice(0, 5).filter((name: string) => name !== 'Alpine')]);
  assert.deepEqual(await tags('&ParentId=' + ids.collection), [0, []]);
  assert.deepEqual(await tags('&ParentId=' + ids.collection + '&Recursive=true'), [10, names]);
  for (const scope of ['SearchTerm=now', 'Tags=Snow', 'Years=2025', 'OfficialRatings=PG', 'IsPlayed=true', 'Genres=Travel']) {
    assert.deepEqual(await tags('&' + scope), [0, []], scope);
  }
  assert.equal((await get('/OfficialRatings', readerLogin.AccessToken, false)).status, 404);
  const legacy = await get('/Items/Filters?IncludeItemTypes=Movie', login.AccessToken, false);
  assert.equal(legacy.status, 200);
  const filters = await legacy.json();
  assert.deepEqual(filters.OfficialRatings, ['PG']);
  assert.deepEqual(filters.Years, [2025]);
  const updated = await post(ids.movie, JSON.stringify({ Name: 'Winter crossings',
    Tags: ['S', '2025', 'été', '山', '林海雪原', '白雪', '雪山'] }), key.AccessToken);
  assert.equal(updated.status, 204, await updated.text());
  const search = (term: string) => tags('&SearchTerm=' + encodeURIComponent(term), login.AccessToken);
  for (const term of ['S', '2', '雪', '山', '雪原']) assert.deepEqual(await search(term), [0, []]);
  for (const term of ['ete', 'été']) assert.deepEqual(await search(term), [1, ['été']]);
  assert.deepEqual(await search('20'), [1, ['2025']]);
  assert.deepEqual(await search('林海'), [1, ['林海雪原']]);
});
