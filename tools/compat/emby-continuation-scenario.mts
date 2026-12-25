import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { EmbyCaptureScenario, SectionItem } from './emby-section-items-scenario.mts';

type Item = SectionItem & { Type: string; AlbumId?: string; SeriesId?: string; SeasonId?: string; IndexNumber?: number };
type Page = { Items: Item[] };
const fields = 'Chapters,ProductionYear,PremiereDate,Container';

export async function captureContinuation({ call, reader, other, token, otherToken, items, instance, report }: EmbyCaptureScenario) {
  const ffmpeg = process.env.MEDIAMANAGER_FFMPEG;
  assert.ok(ffmpeg);
  const generate = promisify(execFile);
  const user = '/Users/' + reader.Id;
  const adds = async (type: string, root: string, kinds: string[]) => {
    const response = await call('add-' + type, '/Library/VirtualFolders?name=Controlled%20' + type +
      '&collectionType=' + type + '&refreshLibrary=true', { method: 'POST', body: { LibraryOptions: {
        PathInfos: [{ Path: root }], EnableRealtimeMonitor: false, EnableInternetProviders: false, SaveLocalMetadata: false,
        ...(type === 'audiobooks' && { EnableAudioResume: true }),
        MetadataSavers: [], TypeOptions: kinds.map(Type => ({ Type, MetadataFetchers: [], ImageFetchers: [] })),
      } } });
    assert.ok(response.status >= 200 && response.status < 300);
    const deadline = Date.now() + 90000;
    let indexed: Item[] = [];
    while (Date.now() < deadline) {
      const inventory = await call<Page>('scan-' + type, user + '/Items?Recursive=true&Fields=Path,AlbumId,SeriesId,IndexNumber&Limit=50', { token });
      indexed = inventory.bodyJson?.Items?.filter(row => row.Path?.startsWith(root + path.sep)) ?? [];
      if (indexed.filter(row => ['Audio', 'AudioBook', 'Episode'].includes(row.Type)).length === 4) break;
      await delay(1000);
    }
    const parts = indexed.filter(row => ['Audio', 'AudioBook', 'Episode'].includes(row.Type))
      .sort((a, b) => a.Path!.localeCompare(b.Path!));
    assert.equal(parts.length, 4, 'Expected all files in ' + type);
    return parts;
  };

  const shows = path.join(instance, 'series'), series = path.join(shows, 'Winter crossings (2025)');
  const browse = path.join(instance, 'Browser check');
  await mkdir(path.join(browse, 'Film #1'), { recursive: true });
  await mkdir(path.join(browse, 'Album'), { recursive: true });
  await writeFile(path.join(browse, 'Movie.txt'), 'Fixture');
  await writeFile(path.join(browse, 'Other.srt'), 'Fixture');
  const directoryFields = { Path: browse, IncludeDirectories: true, IncludeFiles: false };
  for (const [label, body] of Object.entries({
    default: { Path: browse }, folders: directoryFields, files: { ...directoryFields, IncludeFiles: true, IncludeDirectories: false },
    both: { ...directoryFields, IncludeFiles: true }, none: { ...directoryFields, IncludeDirectories: false },
    filter: { ...directoryFields, IncludeFiles: true, FileExtensions: '.txt' },
    lower: { path: browse, includeFiles: true, includeDirectories: false },
    missing: { ...directoryFields, Path: path.join(browse, 'Missing') }, empty: { ...directoryFields, Path: path.join(browse, 'Album') },
  })) await call('environment-' + label, '/Environment/DirectoryContents', { method: 'POST', body });
  await call('environment-reader', '/Environment/DirectoryContents', { method: 'POST', token, body: directoryFields });
  await call('environment-form', '/Environment/DirectoryContents', { method: 'POST', form: true, body: directoryFields });
  for (const [label, body] of Object.entries({
    folder: { Path: browse }, writable: { Path: browse, ValidateWriteable: true }, missing: { Path: path.join(browse, 'Missing') },
    ambiguous: { Path: path.join(browse, 'Movie.txt') }, file: { Path: path.join(browse, 'Movie.txt'), IsFile: true },
    mismatch: { Path: path.join(browse, 'Movie.txt'), IsFile: false },
    probe: { Path: path.join(browse, 'Movie.txt'), ValidateWriteable: true },
    modern: { Path: path.join(browse, 'Movie.txt'), ValidateWritable: true },
  })) await call('environment-check-' + label, '/Environment/ValidatePath', { method: 'POST', body });
  const books = path.join(instance, 'audiobooks'), album = path.join(books, 'Glacier', 'Over the passes');
  await mkdir(album, { recursive: true });
  for (const index of [1, 2, 3, 4]) {
    const season = index <= 2 ? 1 : 2, episode = (index - 1) % 2 + 1;
    const directory = path.join(series, 'Season 0' + season);
    await mkdir(directory, { recursive: true });
    const base = path.join(directory, 'Winter crossings S0' + season + 'E0' + episode);
    await generate(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:size=128x72:rate=1',
      '-t', '1200', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', base + '.mp4']);
    await writeFile(base + '.nfo', '<episodedetails><title>Winter ' + index + '</title><season>' + season +
      '</season><episode>' + episode + '</episode></episodedetails>');
    await generate(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '1200',
      '-metadata', 'title=Pass ' + index, '-metadata', 'album=Over the passes', '-metadata', 'track=' + index,
      '-metadata', 'artist=Glacier', '-metadata', 'album_artist=Glacier', '-c:a', 'flac', path.join(album, '0' + index + ' - Pass.flac')]);
  }
  await writeFile(path.join(series, 'tvshow.nfo'), '<tvshow><title>Winter crossings</title><year>2025</year>' +
    '<mpaa>PG</mpaa><genre>Travel</genre><genre>Documentary</genre><tag>Alpine</tag><tag>Snow</tag>' +
    '<tag>Snow valley</tag><tag>Snow country</tag><tag>Southern snow</tag></tvshow>');
  const episodes = await adds('tvshows', shows, ['Series', 'Season', 'Episode']);
  const seriesId = episodes[0].SeriesId;
  assert.ok(seriesId);
  const schedule = '/LiveTv/Programs?LibrarySeriesId=' + seriesId + '&UserId=' + reader.Id +
    '&HasAired=false&EnableUserData=false&Fields=PrimaryImageAspectRatio,ChannelInfo&SortBy=StartDate&Limit=12';
  await call('series-schedule', schedule, { token });
  await call('series-restrict-guide', user + '/Policy', { method: 'POST', body: { ...reader.Policy, EnableLiveTvAccess: false } });
  await call('series-restricted-schedule', schedule, { token });
  await call('series-restricted-programs', '/LiveTv/Programs?UserId=' + reader.Id, { token });
  await call('series-restore-guide', user + '/Policy', { method: 'POST', body: reader.Policy });
  await call('series-seasons', '/Shows/' + seriesId + '/Seasons?UserId=' + reader.Id + '&Fields=PrimaryImageAspectRatio', { token });
  await call('all-episodes', '/Shows/' + seriesId + '/Episodes?IsVirtualUnaired=false&IsMissing=false&UserId=' +
    reader.Id + '&Fields=' + fields, { token });

  async function observe(kind: string, scope: string, parts: Item[]) {
    const home = async (label: string, second = false) => {
      const path = (second ? '/Users/' + other.Id : user) + '/Items/Resume?';
      const media = 'MediaTypes=' + (kind === 'Shows' ? 'Video' : 'Audio');
      const type = 'IncludeItemTypes=' + (kind === 'Shows' ? 'Episode' : 'Audio');
      for (const [mode, query] of Object.entries({
        default: '', all: 'MediaTypes=Audio,Video', reverse: 'MediaTypes=Video,Audio', media, typed: type, items: type + '&' + media,
        mixed: 'IncludeItemTypes=Episode,Audio', video: 'IncludeItemTypes=Movie,Episode', movies: 'IncludeItemTypes=Movie',
        audio: 'IncludeItemTypes=Audio', episodes: 'IncludeItemTypes=Episode',
        disabled: media + '&IncludeNextUp=false', enabled: media + '&IncludeNextUp=true',
        parent: 'ParentId=' + scope.split('=')[1] + '&' + media,
        untyped: 'ParentId=' + scope.split('=')[1],
        noCount: media + '&EnableTotalRecordCount=false&EnableUserData=false',
        after: media + '&StartIndex=1&Limit=1', none: media + '&Limit=0', exclude: media + '&ExcludeActiveSessions=true',
      })) await call(kind + '-home-' + label + '-' + mode, path + query, { token: second ? otherToken : token });
      if (kind === 'Shows') {
        const viewer = second ? other.Id : reader.Id;
        const active = second ? otherToken : token;
        for (const [mode, query] of Object.entries({
          legacy: '', scoped: '&' + scope, noResume: '&EnableResumable=false', enable: '&EnableResumable=true',
        })) await call(kind + '-legacy-' + label + '-' + mode,
          '/Shows/NextUp?LegacyNextUp=true&UserId=' + viewer + query, { token: active });
      }
    };
    const base = '/' + kind + '/NextUp?';
    const route = base + scope + '&UserId=' + reader.Id;
    const next = async (label: string, suffix = '&EnableTotalRecordCount=false&ExcludeLocationTypes=Virtual&Fields=' + fields) =>
      call(kind + '-' + label, route + suffix, { token });
    const resume = (label: string, query: string, second = false) => call(kind + '-card-' + label,
      (second ? '/Users/' + other.Id : user) + '/Items/Resume?ParentId=' + scope.split('=')[1] +
      '&IncludeItemTypes=' + (kind === 'Shows' ? 'Episode' : 'Audio') + query, { token: second ? otherToken : token });
    const mark = async (index: number, played = true) => {
      const response = await call(kind + '-played-' + index + '-' + played, user + '/PlayedItems/' + parts[index].Id +
        (played ? '' : '/Delete'), { token, method: 'POST' });
      assert.ok(response.status < 300);
    };
    await next('initial');
    await resume('initial', '&Limit=1');
    await next('initial-card', '&Limit=1&Fields=PrimaryImageAspectRatio,CanDelete&ImageTypeLimit=1');
    await next('initial-page', '&StartIndex=1&Limit=2');
    await next('initial-zero', '&Limit=0');
    await call(kind + '-global-initial', base + 'UserId=' + reader.Id, { token });
    await mark(0);
    await home('first');
    await resume('first', '&Limit=1');
    await resume('first-all', '');
    await resume('first-paged', '&StartIndex=1&Limit=2');
    await resume('first-no-count', '&Limit=1&EnableImageTypes=Primary&EnableTotalRecordCount=false&EnableUserData=false');
    await resume('first-exclude', '&Limit=1&IncludeNextUp=false');
    await resume('first-include', '&Limit=1&IncludeNextUp=true');
    await call(kind + '-card-default', user + '/Items/Resume?ParentId=' + scope.split('=')[1] + '&Limit=1', { token });
    await call(kind + '-card-unscoped', user + '/Items/Resume?Limit=20&MediaTypes=' +
      (kind === 'Shows' ? 'Video' : 'Audio'), { token });
    await next('after-first');
    await next('after-first-card', '&Limit=1');
    await next('after-first-page', '&StartIndex=1&Limit=2&EnableTotalRecordCount=true');
    await next('after-first-zero', '&Limit=0');
    await next('after-first-past', '&StartIndex=5');
    await next('after-first-no-userdata', '&EnableUserData=false&Fields=Path,SortName');
    await call(kind + '-after-first-parent', user + '/Items/' + scope.split('=')[1], { token });
    await call(kind + '-global', base + 'UserId=' + reader.Id, { token });
    await call(kind + '-other', base + scope + '&UserId=' + other.Id, { token: otherToken });
    await call(kind + '-reader-over-other', base + scope + '&UserId=' + other.Id, { token });
    await mark(2);
    await home('gap');
    await resume('after-gap', '');
    await next('after-gap');
    await mark(3);
    await next('last-played');
    await mark(1);
    await home('complete');
    await next('all-played');
    await mark(1, false);
    await next('one-cleared');
    const secondUser = '/Users/' + other.Id;
    const queue = (label: string) => call(kind + '-' + label, base + scope + '&UserId=' + other.Id, { token: otherToken });
    const progress = async (index: number) => {
      const body = { ItemId: parts[index].Id, MediaSourceId: parts[index].Id, PlayMethod: 'DirectPlay',
        CanSeek: true, IsPaused: false, PlaySessionId: '0123456789abcdef0123456789abcde' + index };
      for (const step of ['', '/Progress', '/Stopped']) {
        await call(kind + '-play-' + index + step, '/Sessions/Playing' + step,
          { token: otherToken, method: 'POST', body: { ...body, PositionTicks: step ? 4800000000 : 0 } });
      }
      await call(kind + '-resume-item-' + index, secondUser + '/Items/' + parts[index].Id, { token: otherToken });
    };
    const set = (index: number, played = true) => call(kind + '-other-' + index + '-' + played,
      secondUser + '/PlayedItems/' + parts[index].Id + (played ? '' : '/Delete'), { token: otherToken, method: 'POST' });
    await set(2);
    await queue('only-third-played');
    await set(2, false);
    await queue('cleared-all');
    await progress(0);
    await home('partial', true);
    await queue('resume-first');
    await call(kind + '-resume-parent', secondUser + '/Items/' + scope.split('=')[1], { token: otherToken });
    await set(0);
    await progress(2);
    await home('third', true);
    await queue('resume-third-after-first');
    await resume('gap', '&Limit=1', true);
    await resume('gap-all', '', true);
    await resume('gap-exclude', '&IncludeNextUp=false&Limit=1', true);
    await call(kind + '-resume-global', base + 'UserId=' + other.Id, { token: otherToken });
    await call(kind + '-resume-global-scoped', base + 'UserId=' + other.Id + '&ParentId=' + scope.split('=')[1], { token: otherToken });
    await set(2);
    await set(1);
    await queue('all-but-last');
    await set(0, false);
    await queue('first-cleared');
    await set(3);
    await queue('last-played-first-missing');
    await set(1, false);
    await set(3, false);
    await set(0);
    await queue('third-then-first');
    await set(0, false);
    await set(2, false);
    await progress(1);
    await queue('partial-second-only');
    await home('second', true);
    await set(1);
    await queue('played-second-only');
    await set(3);
    await queue('played-second-and-fourth');
    await home('holes', true);
    // Consecutive requests can share a stored last-played second. Observe
    // progress in both orders with distinct times as well as an explicit date.
    for (const [label, order] of [['forward', [0, 2]], ['reverse', [2, 0]], ['adjacent', [1, 0]]] as const) {
      for (const index of [0, 1, 2, 3]) await set(index, false);
      for (const index of order) {
        await delay(1200);
        await set(index);
      }
      await queue('clock-' + label);
      await resume('clock-' + label, '', true);
      await call(kind + '-clock-home-' + label, secondUser + '/Items/Resume?MediaTypes=' +
        (kind === 'Shows' ? 'Video' : 'Audio'), { token: otherToken });
    }
    for (const index of [0, 1, 2, 3]) await set(index, false);
    await set(0);
    await delay(1200);
    await progress(2);
    await queue('clock-partial');
    await resume('clock-partial', '', true);
    for (const index of [0, 2]) {
      await call(kind + '-clock-exact-' + index, secondUser + '/PlayedItems/' + parts[index].Id +
        '?DatePlayed=2026010' + (index + 1) + '010101', { method: 'POST', token: otherToken });
    }
    await queue('clock-exact');
    for (const index of [0, 1, 2, 3]) await set(index, false);
    await set(1);
    await set(3);
  }
  await observe('Shows', 'SeriesId=' + seriesId, episodes);
  const tracks = await adds('audiobooks', books, ['Audio', 'AudioBook', 'MusicArtist', 'MusicAlbum']);
  report.identities.itemNames = Object.fromEntries([...items, ...episodes, ...tracks].map(item => [item.Id, item.Name]));
  const albumId = tracks[0].AlbumId;
  await call('audio-book-views', user + '/Views', { token });
  await call('audio-book-view-tabs', user + '/Views?IncludeHidden=true&Fields=Subviews', { token });
  await call('audio-book-list', user + '/Items?Recursive=true&IncludeItemTypes=MusicAlbum&Fields=Overview,ParentId', { token });
  await call('audio-book-part', user + '/Items/' + tracks[0].Id, { token });
  assert.ok(albumId);
  await call('audio-book-album', user + '/Items/' + albumId, { token });
  await call('audio-book-tracks', user + '/Items?ParentId=' + albumId + '&Fields=' + fields, { token });
  await call('audio-book-missing', '/AudioBooks/NextUp?AlbumId=99999999&UserId=' + reader.Id, { token });
  await call('audio-book-non-album', '/AudioBooks/NextUp?AlbumId=' + items[0].Id + '&UserId=' + reader.Id, { token });
  await call('audio-book-missing-user', '/AudioBooks/NextUp?AlbumId=' + albumId, { token });
  await observe('AudioBooks', 'AlbumId=' + albumId, tracks);

  const specials = path.join(series, 'Season 00');
  const secondShow = path.join(shows, 'Summer roads (2025)', 'Season 01');
  const secondBook = path.join(books, 'Harbour', 'Under the sails');
  const solo = path.join(books, 'Quiet evenings');
  await mkdir(solo, { recursive: true });
  await generate(ffmpeg, ['-v', 'error', '-i', tracks[0].Path!, '-map_metadata', '-1', '-metadata', 'title=Evening read',
    '-c:a', 'aac', '-f', 'mp4', path.join(solo, 'Evening read.m4b')]);
  for (const directory of [secondBook, secondShow]) await mkdir(directory, { recursive: true });
  for (const number of [1, 2, 3]) {
    const base = path.join(secondShow, 'Summer roads S01E0' + number);
    await copyFile(episodes[0].Path!, base + '.mp4');
    await writeFile(base + '.nfo', '<episodedetails><title>Summer ' + number + '</title><season>1</season><episode>' +
      number + '</episode></episodedetails>');
    await generate(ffmpeg, ['-v', 'error', '-i', tracks[0].Path!, '-map_metadata', '-1', '-metadata', 'title=Sail ' + number,
      '-metadata', 'album=Under the sails', '-metadata', 'track=' + number, '-metadata', 'artist=Harbour',
      '-metadata', 'album_artist=Harbour', '-c:a', 'copy', path.join(secondBook, '0' + number + ' - Sail.flac')]);
  }
  await writeFile(path.join(secondShow, '..', 'tvshow.nfo'), '<tvshow><title>Summer roads</title><year>2024</year>' +
    '<mpaa>PG-13</mpaa><genre>Adventure</genre><genre>Travel</genre><tag>Coast</tag>' +
    '<tag>Zebra</tag><tag>Snow</tag><tag>Snow bloom</tag><tag>Alpine snow</tag><tag>Ice-Snow</tag>' +
    '<tag>Country snowfall</tag><tag>North coast</tag><tag>Blue skies</tag><tag>été</tag><tag>2025</tag>' +
    '<tag>林海雪原</tag><tag>白雪</tag><tag>雪山</tag><tag>山</tag><tag>S</tag><tag>A1</tag></tvshow>');
  await mkdir(specials, { recursive: true });
  for (const [index, order] of ['', '<airsbefore_season>1</airsbefore_season><airsbefore_episode>2</airsbefore_episode>',
    '<airsafter_season>1</airsafter_season>'].entries()) {
    const base = path.join(specials, 'Winter crossings S00E0' + (index + 1));
    await copyFile(episodes[0].Path!, base + '.mp4');
    await writeFile(base + '.nfo', '<episodedetails><title>Special ' + (index + 1) + '</title><season>0</season><episode>' +
      (index + 1) + '</episode>' + order + '</episodedetails>');
  }
  await call('special-refresh', '/Library/Refresh', { method: 'POST' });
  const seriesPage = user + '/Items?ParentId=' + seriesId + '&IsFolder=false&Recursive=true&Fields=SpecialEpisodeNumbers';
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const result = await call<Page>('special-scan', seriesPage, { token });
    if (result.bodyJson?.Items?.length === 7 || result.bodyJson?.Items?.filter(row => row.Type === 'Episode').length === 7) break;
    await delay(1500);
  }
  for (const flag of ['IsSpecialEpisode=true', 'IsSpecialEpisode=false', 'IsStandaloneSpecial=true',
    'IsStandaloneSpecial=false', 'IsSpecialEpisode=true&IsStandaloneSpecial=false',
    'StartItemId=' + episodes[1].Id, 'StartItemId=99999999', 'IsStandaloneSpecial=false&StartItemId=' + episodes[2].Id + '&Limit=0']) {
    await call('special-query-' + flag, seriesPage + '&' + flag, { token });
  }
  await call('special-next', '/Shows/NextUp?SeriesId=' + seriesId + '&UserId=' + other.Id, { token: otherToken });
  await call('special-season-items', user + '/Items?Recursive=true&IsFolder=false&ParentId=' + episodes[0].SeasonId +
    '&IsStandaloneSpecial=false&Fields=SpecialEpisodeNumbers', { token });
  await call('special-episodes', '/Shows/' + seriesId + '/Episodes?UserId=' + reader.Id + '&Fields=SpecialEpisodeNumbers', { token });
  let rows: Item[] = [];
  do {
    const multiple = await call<Page>('home-multiple-scan', user + '/Items?Recursive=true&Fields=Path&Limit=100', { token });
    rows = multiple.bodyJson?.Items ?? [];
    if (rows.some(row => row.Type === 'Audio' && row.Path?.startsWith(solo + path.sep)) &&
      [secondShow, secondBook].every(root => rows.filter(row =>
      ['Episode', 'Audio'].includes(row.Type) && row.Path?.startsWith(root + path.sep)).length === 3)) break;
    await delay(1000);
  } while (Date.now() < deadline);
  for (const [label, directory, kind, original] of [
    ['series', secondShow, 'Episode', episodes], ['album', secondBook, 'Audio', tracks],
  ] as const) {
    const additions = rows.filter(row => row.Type === kind && row.Path?.startsWith(directory + path.sep))
      .sort((a, b) => a.Path!.localeCompare(b.Path!));
    assert.equal(additions.length, 3);
    const media = kind === 'Episode' ? 'Video' : 'Audio';
    await call('home-' + label + '-start', user + '/PlayedItems/' + additions[0].Id, { token, method: 'POST' });
    await call('home-' + label + '-reopen', user + '/PlayedItems/' + original[3].Id + '/Delete', { token, method: 'POST' });
    await call('home-' + label + '-previous', user + '/PlayedItems/' + original[2].Id, { token, method: 'POST' });
    for (const suffix of ['', '&Limit=1', '&Limit=1&StartIndex=1', '&IncludeNextUp=false', '&EnableTotalRecordCount=false']) {
      await call('home-' + label + '-multiple' + suffix, user + '/Items/Resume?MediaTypes=' + media + suffix, { token });
    }
  }
  await call('home-multiple-all', user + '/Items/Resume?MediaTypes=Audio,Video', { token });
  await call('home-multiple-default', user + '/Items/Resume', { token });
  const views = await call<Page>('home-multiple-views', user + '/Views', { token });
  for (const [label, filter] of Object.entries({
    default: '', user: '?UserId=' + reader.Id, favorites: '?UserId=' + reader.Id + '&IsFavorite=true',
    remaining: '?UserId=' + reader.Id + '&IsFavorite=false', other: '?UserId=' + other.Id,
  })) {
    await call('library-counts-' + label, '/Items/Counts' + filter, { token });
    await call('library-admin-counts-' + label, '/Items/Counts' + filter);
  }
  const seriesView = views.bodyJson!.Items.find(entry => entry.Name === 'Controlled tvshows');
  assert.ok(seriesView);
  const restricted = await call('restrict-counted-folders', user + '/Policy', { method: 'POST',
    body: { ...reader.Policy, EnableAllFolders: false, EnabledFolders: [seriesView.Id] } });
  assert.equal(restricted.status, 204);
  try {
    await call('restricted-views', user + '/Views', { token });
    await call('restricted-items', user + '/Items?Recursive=true&Limit=100', { token });
    for (const [label, filter] of Object.entries({
      default: '', self: '?UserId=' + reader.Id, favorites: '?UserId=' + reader.Id + '&IsFavorite=true',
      other: '?UserId=' + other.Id, unknown: '?UserId=99999999', invalid: '?UserId=bad',
    })) {
      await call('restricted-counts-' + label, '/Items/Counts' + filter, { token });
      await call('restricted-admin-counts-' + label, '/Items/Counts' + filter);
    }
  } finally {
    const restored = await call('restore-counted-folders', user + '/Policy', { method: 'POST', body: reader.Policy });
    assert.equal(restored.status, 204);
  }
  for (const row of views.bodyJson!.Items) {
    const type = row.Name.replace('Controlled ', '');
    const media = type === 'tvshows' ? 'Video' : 'Audio';
    if (type === 'tvshows') {
      const base = '?UserId=' + reader.Id + '&ParentId=' + row.Id + '&IncludeItemTypes=Series&Recursive=true';
      for (const endpoint of ['Items/Filters', 'Items/Filters2', 'Years', 'Genres', 'Tags', 'OfficialRatings']) {
        await call('choices-' + endpoint.split('/').pop(), '/' + endpoint + base, { token });
      }
      for (const [facet, path] of [['ratings', 'OfficialRatings'], ['years', 'Years'], ['tags', 'Tags']]) {
        for (const [label, filter] of Object.entries({
          first: 'Limit=1', second: 'Limit=1&StartIndex=1', zero: 'Limit=0', empty: 'Limit=1&StartIndex=90',
          totals: 'EnableTotalRecordCount=false', search: 'SearchTerm=13', reverse: 'SortOrder=Descending',
          sorted: 'SortBy=SortName&SortOrder=Descending', title: 'SearchTerm=Winter', genre: 'Genres=Adventure',
          prefix: 'NameStartsWith=P', lower: 'NameStartsWithOrGreater=Z', upper: 'NameLessThan=A',
          played: 'IsPlayed=true', year: 'Years=2024', rating: 'OfficialRatings=PG', snow: 'Tags=Snow',
          asc: 'SortBy=SortName', byName: 'SortBy=Name&SortOrder=Descending', counted: 'EnableTotalRecordCount=true',
          noResult: 'Tags=Never', searchLabel: 'SearchTerm=Snow', contains: 'SearchTerm=now', starts: 'NameStartsWith=S',
          matched: 'NameStartsWith=W', start: 'NameStartsWithOrGreater=S', end: 'NameLessThan=S',
          both: 'OfficialRatings=PG&Years=2024', typed: 'TagIds=0',
        })) await call(facet + '-' + label, '/' + path + base + '&' + filter, { token });
      }
      for (const [label, filter] of Object.entries({
        all: '', tv: 'IncludeItemTypes=Series', sorted: 'IncludeItemTypes=Series&SortBy=SortName',
        present: 'SearchTerm=Snow', containing: 'SearchTerm=now', scoped: 'ParentId=' + row.Id,
        scopeSearch: 'ParentId=' + row.Id + '&SearchTerm=Snow', prefix: 'NameStartsWith=S',
        notFound: 'SearchTerm=Water', totals: 'EnableTotalRecordCount=true',
      })) await call('labels-' + label, '/Tags?' + filter, { token });
      for (const [label, filter] of Object.entries({
        term: 'SearchTerm=Snow', contains: 'SearchTerm=now', word: 'SearchTerm=valley',
        starts: 'SearchTerm=Snow&StartIndex=0', offset: 'SearchTerm=Snow&StartIndex=1',
        limited: 'SearchTerm=Snow&Limit=2', last: 'SearchTerm=Snow&Limit=2&StartIndex=1',
        wordLimit: 'SearchTerm=valley&Limit=2', containsLimit: 'SearchTerm=now&Limit=3',
        asc: 'SearchTerm=Snow&SortBy=SortName', desc: 'SearchTerm=Snow&SortBy=SortName&SortOrder=Descending',
        sorted: 'SearchTerm=Snow&Limit=2&SortBy=SortName&SortOrder=Descending', counted: 'SearchTerm=Snow&EnableTotalRecordCount=true',
        zero: 'SearchTerm=Snow&Limit=0', include: 'SearchTerm=Snow&IncludeItemTypes=Series',
        types: 'SearchTerm=Snow&IncludeItemTypes=Series&Limit=2', name: 'NameStartsWith=S&Limit=2',
        directory: 'SearchTerm=Snow&Limit=2&ParentId=' + row.Id + '&Recursive=true',
        missing: 'SearchTerm=Snow&Years=2024&Limit=2', rating: 'SearchTerm=Snow&OfficialRatings=PG&Limit=2',
        genre: 'SearchTerm=Snow&Genres=Documentary&Limit=2',
      })) await call('labelquery-' + label, '/Tags?UserId=' + reader.Id + '&' + filter, { token });
      const tags = await call<Page>('tagpaging-index', '/Tags' + base, { token });
      const snow = tags.bodyJson?.Items.find(tag => tag.Name === 'Snow');
      assert.ok(snow);
      for (const [label, filter] of Object.entries({
        any: 'SearchTerm=Snow', together: 'SearchTerm=Country%20snow', reversed: 'SearchTerm=snow%20country',
        prefix: 'SearchTerm=sno', initial: 'SearchTerm=s', partial: 'SearchTerm=sn', anywhere: 'SearchTerm=now',
        combined: 'SearchTerm=sno%20cou', second: 'SearchTerm=country', punctuation: 'SearchTerm=Ice%20Sno',
        off: 'SearchTerm=snow&StartIndex=1', large: 'SearchTerm=snow&Limit=100', first: 'Limit=1',
        empty: 'Limit=0', noCount: 'EnableTotalRecordCount=false&Limit=2', sort: 'SortOrder=Descending',
        greater: 'NameStartsWithOrGreater=Snow', less: 'NameLessThan=Snow', equal: 'NameStartsWith=Snow',
        ids: 'Ids=' + snow.Id, tag: 'TagIds=' + snow.Id, include: 'Tags=Snow', no: 'Tags=Missing',
        excluded: 'ExcludeTags=Snow', played: 'IsPlayed=false', favorite: 'IsFavorite=false',
        movies: 'IncludeItemTypes=Movie', never: 'IncludeItemTypes=Audio', noType: 'ExcludeItemTypes=Series',
        isNotRecursive: 'Recursive=false', parent: 'ParentId=' + row.Id,
        nested: 'ParentId=' + row.Id + '&Recursive=true', inSeries: 'ParentId=' + row.Id + '&IncludeItemTypes=Series',
        genre: 'Genres=Travel', genreId: 'GenreIds=0', year: 'Years=2025', byHeader: 'MediaTypes=Video',
        aired: 'IsAiring=false', kind: 'IsFolder=false', missing: 'HasOverview=true',
      })) await call('tagpaging-' + label, '/Tags?UserId=' + reader.Id + '&' + filter, { token });
      for (const [label, filter] of Object.entries({
        short: 'SearchTerm=S', one: 'SearchTerm=a', common: 'SearchTerm=n', starts: 'SearchTerm=snow%20c',
        full: 'SearchTerm=snow%20coun', again: 'SearchTerm=snow%20sno', empty: 'SearchTerm=',
        single: 'SearchTerm=2', digits: 'SearchTerm=20', accent: 'SearchTerm=ete', accented: 'SearchTerm=été',
        cjk: 'SearchTerm=雪', han: 'SearchTerm=山', internal: 'SearchTerm=雪原', first: 'SearchTerm=林海',
        offset: 'StartIndex=1&EnableTotalRecordCount=false', disabled: 'SearchTerm=snow&EnableTotalRecordCount=false',
        disabledZero: 'Limit=0&EnableTotalRecordCount=false', end: 'StartIndex=9999', word: 'SearchTerm=north-coast',
        and: 'SearchTerm=Blue%20ice', exclude: 'ExcludeTags=Coast', hidden: 'IsFavorite=true', missing: 'HasOverview=false',
        group: 'IncludeItemTypes=Series&Tags=Snow', scope: 'IncludeItemTypes=Series&ExcludeItemTypes=Episode',
      })) await call('tagterms-' + label, encodeURI('/Tags?UserId=' + reader.Id + '&' + filter).replaceAll('%2520', '%20'), { token });
      const current = await call<{ Id: string }>('labels-editor', '/Users/Me');
      for (const [label, filter] of Object.entries({
        all: '', tv: 'IncludeItemTypes=Series', sorted: 'IncludeItemTypes=Series&SortBy=SortName',
        present: 'SearchTerm=Snow', contains: 'SearchTerm=now', prefix: 'SearchTerm=Alp',
        page: 'SearchTerm=Alp&StartIndex=0&Limit=1&SortBy=SortName&SortOrder=Ascending',
        search: 'SearchTerm=Snow&StartIndex=0&Limit=1&SortBy=SortName&SortOrder=Ascending',
        limited: 'Limit=1&SortBy=SortName&SortOrder=Descending', counted: 'EnableTotalRecordCount=true',
        excluded: 'EnableTotalRecordCount=false', named: 'NameStartsWith=S', series: 'ParentId=' + row.Id,
        nested: 'ParentId=' + row.Id + '&Recursive=true', year: 'Years=2025', category: 'Genres=Travel',
      })) {
        const path = '/Tags?UserId=' + reader.Id + '&' + filter;
        await call('userlabels-' + label, path, { token });
        await call('adminlabels-' + label, path);
        await call('serverlabels-' + label, '/Tags?' + filter);
        if (current.bodyJson?.Id) await call('ownlabels-' + label, '/Tags?UserId=' + current.bodyJson.Id + '&' + filter);
      }
      for (const [label, filter] of Object.entries({
        all: '', travel: 'Genres=Travel', genre: 'Genres=Documentary', tag: 'Tags=Alpine', year: 'Years=2024',
        rating: 'OfficialRatings=PG', missing: 'OfficialRatings=TV-14', both: 'OfficialRatings=PG%7CPG-13',
        genres: 'Genres=Documentary%7CAdventure', tags: 'Tags=Coast%7CSnow',
        combined: 'Tags=Alpine&Genres=Documentary&OfficialRatings=PG&Years=2025', unknown: 'Tags=Unknown',
      })) await call('filter-' + label, user + '/Items' + base + '&Fields=Genres,Tags,ProductionYear&' + filter, { token });
    }
    if (type === 'audiobooks') {
      const base = user + '/Items?ParentId=' + row.Id + '&Fields=ParentId,Path,ChildCount&SortBy=SortName';
      for (const [label, suffix] of Object.entries({
        children: '', all: '&Recursive=true', folders: '&Recursive=true&IncludeItemTypes=Folder',
        audio: '&Recursive=true&IncludeItemTypes=Audio', albums: '&Recursive=true&IncludeItemTypes=MusicAlbum',
        titles: '&Recursive=true&IncludeItemTypes=MusicAlbum,Audio', excluded: '&Recursive=true&ExcludeItemTypes=MusicAlbum,Audio',
        artist: '&Recursive=true&IncludeItemTypes=MusicArtist', directory: '&Recursive=true&IsFolder=true',
        search: '&Recursive=true&SearchTerm=passes', byName: '&Recursive=true&SearchTerm=passes&IncludeItemTypes=MusicAlbum',
      })) await call('spoken-tree-' + label, base + suffix, { token });
      const parent = rows.find(item => item.Type === 'Folder' && item.Name === 'Over the passes');
      if (parent) for (const selected of [parent.Id, albumId]) {
        await call('spoken-detail-' + selected, user + '/Items/' + selected, { token });
        await call('spoken-members-' + selected, user + '/Items?ParentId=' + selected + '&Fields=ParentId', { token });
        await call('spoken-projection-' + selected, user + '/Items?Ids=' + selected + '&ProjectToMedia=true', { token });
        for (const [label, route] of Object.entries({
          themes: 'ThemeMedia?EnableThemeSongs=true&EnableThemeVideos=true&InheritFromParent=true',
          disabled: 'ThemeMedia?EnableThemeSongs=false&EnableThemeVideos=false&InheritFromParent=false',
          songs: 'ThemeSongs?InheritFromParent=true', videos: 'ThemeVideos?InheritFromParent=true',
          parents: 'Ancestors', related: 'Similar?Limit=12&EnableTotalRecordCount=false',
        })) await call('spoken-' + label + '-' + selected, '/Items/' + selected + '/' + route + (route.includes('?') ? '&' : '?') + 'UserId=' + reader.Id, { token });
        for (const action of ['SpecialFeatures', 'LocalTrailers']) {
          await call('spoken-' + action + '-' + selected, user + '/Items/' + selected + '/' + action, { token });
        }
        await call('spoken-continuation-' + selected, '/AudioBooks/NextUp?AlbumId=' + selected + '&UserId=' + reader.Id, { token });
      }
      if (parent) {
        const ids = albumId + ',' + parent.Id;
        const favorite = user + '/FavoriteItems/' + albumId;
        await call('spoken-favorite', favorite, { method: 'POST', token });
        for (const [label, suffix] of Object.entries({
          pair: '&Ids=' + ids, reverse: '&Ids=' + parent.Id + ',' + albumId,
          folders: '&IncludeItemTypes=Folder,MusicAlbum', favorites: '&Filters=IsFavorite',
          albums: '&IncludeItemTypes=MusicAlbum&Filters=IsFavorite',
          tags: '&AlbumIds=' + albumId, directory: '&AlbumIds=' + parent.Id,
          select: '&Ids=' + parent.Id + '&IncludeItemTypes=MusicAlbum',
          only: '&Ids=' + albumId + '&IncludeItemTypes=Folder',
          ignored: '&ExcludeItemIds=' + albumId + '&IncludeItemTypes=Folder',
          similar: '&Ids=' + albumId + '&IncludeItemTypes=MusicAlbum',
        })) await call('spoken-selection-' + label, base + '&Recursive=true' + suffix, { token });
        await call('spoken-favorite-other', '/Users/' + other.Id + '/Items/' + albumId, { token: otherToken });
        await call('spoken-favorite-delete', favorite + '/Delete', { method: 'POST', token });
        await call('spoken-favorite-cleared', user + '/Items?Ids=' + ids, { token });
      }
    }
    await call('home-view-' + type, user + '/Items/Resume?ParentId=' + row.Id + '&MediaTypes=' + media, { token });
    await call('home-view-legacy-' + type, '/Shows/NextUp?LegacyNextUp=true&UserId=' + reader.Id + '&ParentId=' + row.Id, { token });
  }
  const single = rows.find(row => row.Type === 'Audio' && row.Path?.startsWith(solo + path.sep));
  assert.ok(single);
  for (const [index, recording] of [single, tracks[1], episodes[3], tracks[3]].entries()) {
    const session = { ItemId: recording.Id, MediaSourceId: recording.Id, PlayMethod: 'DirectPlay',
      CanSeek: true, IsPaused: false, PlaySessionId: '0123456789abcdef0123456789abcee' + index };
    for (const step of ['', '/Progress', '/Stopped']) {
      await call('home-play-' + index + step, '/Sessions/Playing' + step,
        { token, method: 'POST', body: { ...session, PositionTicks: step ? 4800000000 : 0 } });
    }
    for (const [mode, query] of Object.entries({ audio: 'MediaTypes=Audio', video: 'MediaTypes=Video',
      all: 'MediaTypes=Audio,Video', both: 'MediaTypes=Video,Audio', mixed: 'IncludeItemTypes=Episode,Audio',
      pure: 'MediaTypes=Video&IncludeNextUp=false', newest: 'MediaTypes=Audio&StartIndex=1&Limit=1',
    })) await call('home-playing-' + index + '-' + mode, user + '/Items/Resume?' + query, { token });
    await call('home-playing-' + index + '-legacy', '/Shows/NextUp?LegacyNextUp=true&UserId=' + reader.Id, { token });
  }
  for (const state of ['played', 'unplayed']) {
    await call('spoken-' + state, user + '/PlayedItems/' + albumId + (state === 'unplayed' ? '/Delete' : ''), { method: 'POST', token });
    await call('spoken-' + state + '-members', user + '/Items?ParentId=' + albumId + '&Fields=ParentId', { token });
    await call('spoken-' + state + '-summary', user + '/Items/' + albumId, { token });
    await call('spoken-' + state + '-next', '/AudioBooks/NextUp?AlbumId=' + albumId + '&UserId=' + reader.Id, { token });
  }
}
