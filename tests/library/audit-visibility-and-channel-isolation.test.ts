import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { getNewItemId } from '../../src/core/identity.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { queryPostgresItemPage } from '../../src/database/postgres-item-query.js';
import { channelMediaSourceCachePath } from '../../src/library/channel-static-media-sources.js';
import { dtoOptions, projectItem } from '../../src/library/dto.js';
import { LibraryService } from '../../src/library/library-service.js';
import { parentalAllowed } from '../../src/library/permissions.js';
import { createPostgresStaleChannelItemQuery } from '../../src/library/postgres-channel-items-query.js';
import { queryPostgresLatestItems } from '../../src/library/postgres-latest-items-query.js';
import { buildPostgresPlaylistVisibility, queryPostgresPlaylistPage } from '../../src/library/postgres-playlist-query.js';
import { queryPostgresSeriesEpisodePage } from '../../src/library/postgres-series-episodes-query.js';
import { expandPostgresPlayItems } from '../../src/library/playback-items.js';
import { idKey } from '../../src/library/records.js';
import { nativeGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';
import { testFileSystem } from '../storage/plugin-files.ts';
import { attachLibraryNavigation, closeLibraryNavigation } from './navigation-fixture.ts';

export const requiredValidationServices = ['postgres'];
const pg = { skip: !postgresTestConnectionString, timeout: 120000 };
const id = (number: unknown) => `a0c60000-0000-0000-0000-${String(number).padStart(12, '0')}`;

const baseRow = <Value extends object = {}>(number: number, type: string, values: Value = {} as Value) => postgresTestRow('BaseItems', {
  Id: id(number),
  Type: /^(?:MediaBrowser|Emby)\./u.test(type) ? type : `MediaBrowser.Controller.Entities.${type}`,
  Name: `${type} ${number}`,
  CleanName: `${type} ${number}`.toLowerCase(),
  SortName: String(number).padStart(6, '0'),
  PresentationUniqueKey: id(number),
  Data: '{}',
  IsFolder: ['UserRootFolder', 'AggregateFolder', 'CollectionFolder', 'Folder', 'PlaylistsFolder', 'Playlist', 'Channel'].includes(type.split('.').at(-1)!),
  MediaType: type.endsWith('Movie') ? 'Video' : 'Unknown',
  ...values,
});

test('postgres: restricted folders, private/shared/null-Shares playlists, and search hints enforce consistent visibility and counts', pg, async t => {
  const database = await createPostgresTestDatabase(null, 'audit_c6');
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-audit-c6-'));
  const dataPath = path.join(root, 'data'), metadataPath = path.join(root, 'metadata');
  const libAPath = path.join(root, 'media', 'allowed'), libBPath = path.join(root, 'media', 'restricted');
  const playlistsPath = path.join(dataPath, 'playlists');
  await mkdir(libAPath, { recursive: true });
  await mkdir(libBPath, { recursive: true });
  await mkdir(playlistsPath, { recursive: true });
  await mkdir(metadataPath, { recursive: true });
  const store = new DomainStore<import('../../src/database/postgres.js').PostgresDatabase>(database);
  const userRootRow = baseRow(1, 'UserRootFolder', { Path: path.join(root, 'root', 'default'), Data: '{"IsRoot":true}' });
  const library = new LibraryService({
    store, serverId: 'audit-c6', fileSystem: testFileSystem,
    programDataPath: root, dataPath, metadataPath, userRoot: (userRootRow as NonNullable<ConstructorParameters<typeof LibraryService>[0]>["userRoot"]),
    configuration: { MetadataCountryCode: 'US', CacheSize: 64 },
  });
  await attachLibraryNavigation(library);
  t.after(async () => {
    await closeLibraryNavigation(library);
    await store.close();
    await dropPostgresTestDatabase(database);
    await rm(root, { recursive: true, force: true });
  });

  const ownerId = id(901), memberId = id(902), outsiderId = id(903);
  const playlistsFolderId = nativeGuid(getNewItemId(playlistsPath, 'Emby.Server.Implementations.Playlists.PlaylistsFolder', {
    programDataPath: root, enableCaseSensitiveItemIds: false,
  }));
  await database.insertBatch('BaseItems', [
    userRootRow,
    baseRow(2, 'AggregateFolder', { Path: path.join(root, 'root'), Data: '{"IsRoot":true}' }),
    baseRow(10, 'CollectionFolder', {
      Name: 'Allowed Library', CleanName: 'allowed library', ParentId: id(1), TopParentId: id(10),
      Path: path.join(root, 'root', 'default', 'Allowed'),
      Data: JSON.stringify({ CollectionType: 'movies', PhysicalFolderIds: [id(11)], PhysicalLocationsList: [libAPath] }),
    }),
    baseRow(11, 'Folder', { Name: 'Allowed Physical', ParentId: id(2), TopParentId: id(11), Path: libAPath }),
    baseRow(12, 'Folder', { Name: 'Allowed Subfolder', ParentId: id(11), TopParentId: id(11), Path: path.join(libAPath, 'sub') }),
    baseRow(13, 'Movies.Movie', { Name: 'Token Allowed Film', CleanName: 'token allowed film', ParentId: id(12), TopParentId: id(11), Path: path.join(libAPath, 'sub', 'a.mkv') }),
    baseRow(20, 'CollectionFolder', {
      Name: 'Restricted Library', CleanName: 'restricted library', ParentId: id(1), TopParentId: id(20),
      Path: path.join(root, 'root', 'default', 'Restricted'),
      Data: JSON.stringify({ CollectionType: 'movies', PhysicalFolderIds: [id(21)], PhysicalLocationsList: [libBPath] }),
    }),
    baseRow(21, 'Folder', { Name: 'Restricted Physical', ParentId: id(2), TopParentId: id(21), Path: libBPath }),
    baseRow(22, 'Folder', { Name: 'Restricted Subfolder', ParentId: id(21), TopParentId: id(21), Path: path.join(libBPath, 'secret') }),
    baseRow(23, 'Movies.Movie', { Name: 'Token Secret Film', CleanName: 'token secret film', ParentId: id(22), TopParentId: id(21), Path: path.join(libBPath, 'secret', 'b.mkv') }),
    baseRow(30, 'Emby.Server.Implementations.Playlists.PlaylistsFolder', {
      Id: playlistsFolderId, Name: 'Playlists', ParentId: id(2), TopParentId: playlistsFolderId,
      Path: playlistsPath, Data: JSON.stringify({ CollectionType: 'playlists' }),
    }),
    baseRow(31, 'MediaBrowser.Controller.Playlists.Playlist', {
      Name: 'Token Private Playlist', CleanName: 'token private playlist', ParentId: playlistsFolderId, TopParentId: playlistsFolderId,
      Path: '%AppDataPath%\\playlists\\private',
      Data: JSON.stringify({ OwnerUserId: ownerId, OpenAccess: false, Shares: [] }),
    }),
    baseRow(32, 'MediaBrowser.Controller.Playlists.Playlist', {
      Name: 'Token Shared Playlist', CleanName: 'token shared playlist', ParentId: playlistsFolderId, TopParentId: playlistsFolderId,
      Path: path.join(playlistsPath, 'shared'),
      Data: JSON.stringify({ OwnerUserId: ownerId, OpenAccess: false, Shares: [{ UserId: memberId, CanEdit: false }] }),
    }),
    baseRow(33, 'MediaBrowser.Controller.Playlists.Playlist', {
      Name: 'Token Null Shares Playlist', CleanName: 'token null shares playlist', ParentId: playlistsFolderId, TopParentId: playlistsFolderId,
      Path: path.join(playlistsPath, 'null-shares'),
      Data: JSON.stringify({ OwnerUserId: ownerId, OpenAccess: false, Shares: null }),
    }),
    baseRow(34, 'MediaBrowser.Controller.Playlists.Playlist', {
      Name: 'Token Open Playlist', CleanName: 'token open playlist', ParentId: playlistsFolderId, TopParentId: playlistsFolderId,
      Path: path.join(playlistsPath, 'open'),
      Data: JSON.stringify({ OwnerUserId: ownerId, OpenAccess: true, Shares: null }),
    }),
  ]);
  await database.insertBatch('AncestorIds', [
    { ItemId: id(12), ParentItemId: id(11) },
    { ItemId: id(13), ParentItemId: id(12) },
    { ItemId: id(13), ParentItemId: id(11) },
    { ItemId: id(22), ParentItemId: id(21) },
    { ItemId: id(23), ParentItemId: id(22) },
    { ItemId: id(23), ParentItemId: id(21) },
    { ItemId: id(31), ParentItemId: playlistsFolderId },
    { ItemId: id(32), ParentItemId: playlistsFolderId },
    { ItemId: id(33), ParentItemId: playlistsFolderId },
    { ItemId: id(34), ParentItemId: playlistsFolderId },
  ]);

  const makeUser = (userId: string, name: string) => ({
    Id: userId, Username: name,
    Configuration: { GroupedFolders: [], MyMediaExcludes: [], OrderedViews: [] },
    Policy: {
      EnableAllFolders: false, EnabledFolders: [id(10), playlistsFolderId], BlockedMediaFolders: [],
      BlockedTags: [], AllowedTags: [], BlockUnratedItems: [],
      EnableAllChannels: false, EnabledChannels: [], BlockedChannels: [],
    },
  });
  const owner = makeUser(ownerId, 'Owner');
  const member = makeUser(memberId, 'Member');
  const outsider = makeUser(outsiderId, 'Outsider');

  // 1. Restricted library CollectionFolder is rejected with 401; standalone lookup of a subfolder
  //    or movie inside the restricted library is rejected with 404 (IsVisibleStandalone).
  //    (Native ItemsController checks IsVisible on explicit Folder ParentIds and skips TopParentIds
  //    when AncestorIds is populated, locked by tests/library/resume-parent-access.test.ts.)
  await assert.rejects(library.queryItems({ parentid: id(20), recursive: true }, { user: outsider }), { status: 401 });
  await assert.rejects(library.getItemRecord(id(22), { user: outsider }), { status: 404 });
  await assert.rejects(library.getItemRecord(id(23), { user: outsider }), { status: 404 });
  assert.deepEqual(await library.queryLatestItems({ parentId: id(22) }, { user: outsider }), []);
  const allowedSub = await library.queryItems({ parentid: id(12), recursive: true }, { user: outsider });
  assert.deepEqual(allowedSub.Items.map(item => item.Id), [idKey(id(13))]);

  // 2. Mixed-type recursive query filters private and Shares:null playlists in SQL before TotalRecordCount and paging.
  const outsiderMixed = await library.queryItems({
    recursive: true, includeitemtypes: ['Movie', 'Playlist'], sortby: ['SortName'], sortorder: ['Ascending'],
  }, { user: outsider });
  assert.deepEqual(outsiderMixed.Items.map(item => item.Id), [idKey(id(13)), idKey(id(34))]);
  assert.equal(outsiderMixed.TotalRecordCount, 2);

  const memberMixed = await library.queryItems({
    recursive: true, includeitemtypes: ['Movie', 'Playlist'], sortby: ['SortName'], sortorder: ['Ascending'],
  }, { user: member });
  assert.deepEqual(memberMixed.Items.map(item => item.Id), [idKey(id(13)), idKey(id(32)), idKey(id(34))]);
  assert.equal(memberMixed.TotalRecordCount, 3);

  const memberPage = await library.queryItems({
    recursive: true, includeitemtypes: ['Movie', 'Playlist'], sortby: ['SortName'], sortorder: ['Ascending'], startindex: 1, limit: 1,
  }, { user: member });
  assert.deepEqual(memberPage.Items.map(item => item.Id), [idKey(id(32))]);
  assert.equal(memberPage.TotalRecordCount, 3);

  const ownerMixed = await library.queryItems({
    recursive: true, includeitemtypes: ['Movie', 'Playlist'], sortby: ['SortName'], sortorder: ['Ascending'],
  }, { user: owner });
  assert.deepEqual(ownerMixed.Items.map(item => item.Id), [idKey(id(13)), idKey(id(31)), idKey(id(32)), idKey(id(33)), idKey(id(34))]);
  assert.equal(ownerMixed.TotalRecordCount, 5);

  // 3. Explicit IDs do not expose another user's private playlist.
  const explicitPrivate = await library.queryItems({ ids: [id(31), id(33), id(34)] }, { user: outsider });
  assert.deepEqual(explicitPrivate.Items.map(item => item.Id), [idKey(id(34))]);
  assert.equal(explicitPrivate.TotalRecordCount, 1);
  await assert.rejects(library.getItemRecord(id(31), { user: outsider }), { status: 404 });
  await assert.rejects(library.getItemRecord(id(33), { user: outsider }), { status: 404 });
  assert.equal((await library.getItemRecord(id(33), { user: owner })).Id, id(33));
  await database.insert('LinkedChildren', { ParentId: id(31), ChildId: id(13), ChildType: 0, SortOrder: 0 });
  assert.deepEqual(await library.queryLatestItems({ parentId: id(31) }, { user: outsider }), []);
  assert.deepEqual(await library.queryResumeItems({ parentid: id(31) }, { user: outsider }), {
    Items: [], TotalRecordCount: 0, StartIndex: 0,
  });
  const queue = await store.run(db => expandPostgresPlayItems(db, library, [id(13), id(23), id(31)], { user: outsider }));
  assert.deepEqual(queue.map(item => idKey(item.Id)), [idKey(id(13))]);

  // 4. Search hints exclude restricted library items and other users' private/null-Shares playlists.
  const outsiderHints = await library.querySearchHints({
    searchTerm: 'token', includeItemTypes: [], excludeItemTypes: [], mediaTypes: [],
  }, { user: outsider });
  assert.deepEqual(outsiderHints.SearchHints.map(hint => hint.Id).sort(), [idKey(id(13)), idKey(id(34))].sort());
  assert.equal(outsiderHints.TotalRecordCount, 2);

  const memberHints = await library.querySearchHints({
    searchTerm: 'token', includeItemTypes: [], excludeItemTypes: [], mediaTypes: [],
  }, { user: member });
  assert.deepEqual(memberHints.SearchHints.map(hint => hint.Id).sort(), [idKey(id(13)), idKey(id(32)), idKey(id(34))].sort());
  assert.equal(memberHints.TotalRecordCount, 3);

  const names = ['Genre', 'Person', 'Studio', 'Audio.MusicArtist'];
  await database.insertBatch('BaseItems', names.map((type, index) => baseRow(70 + index, type, {
    Name: `Keyword ${type}`, CleanName: `keyword ${type.toLowerCase()}`,
  })));
  const namedHints = await library.querySearchHints({ searchTerm: 'keyword', includeMedia: false,
    includeItemTypes: [], excludeItemTypes: [], mediaTypes: [] });
  assert.deepEqual(namedHints.SearchHints.map(hint => hint.Id).sort(), names.map((_, index) => idKey(id(70 + index))));

  await database.insertBatch('BaseItems', [
    baseRow(75, 'Genre', { Name: 'Allowed genre', CleanName: 'allowed genre' }),
    baseRow(76, 'Studio', { Name: 'Restricted studio', CleanName: 'restricted studio' }),
  ]);
  await database.insertBatch('ItemValues', [
    { ItemValueId: id(175), Type: 2, Value: 'Allowed genre', CleanValue: 'allowed genre' },
    { ItemValueId: id(176), Type: 3, Value: 'Restricted studio', CleanValue: 'restricted studio' },
  ]);
  await database.insertBatch('ItemValuesMap', [
    { ItemId: id(13), ItemValueId: id(175) }, { ItemId: id(23), ItemValueId: id(176) },
  ]);
  assert.equal((await library.getItemRecord(id(75), { user: outsider })).Id, id(75));
  await assert.rejects(library.getItemRecord(id(76), { user: outsider }), { status: 404 });
  const genre = (await library.getItem(id(75), { user: outsider, fields: 'ItemCounts' }) as (import('../../src/library/dto-contracts.js').ItemDto) & { MovieCount: unknown });
  assert.equal(genre.MovieCount, 1);

  await database.insertBatch('LinkedChildren', [13, 23].map((number, SortOrder) => ({
    ParentId: id(34), ChildId: id(number), ChildType: 0, SortOrder,
  })));
  const blockedLibrary = { ...outsider, Policy: { ...outsider.Policy,
    EnableAllFolders: true, BlockedMediaFolders: [id(20)] } };
  const playlist = await library.getItem(id(34), { user: blockedLibrary, fields: 'RecursiveItemCount' });
  assert.equal(playlist.RecursiveItemCount, 1);
  assert.equal(playlist.UserData!.UnplayedItemCount, 1);
});

test('postgres: playlist paging applies channel permissions before counting visible members', pg, async t => {
  const database = await createPostgresTestDatabase(t, 'playlist_channels');
  const channelId = id(101), playlistId = id(102);
  await database.insertBatch('BaseItems', [
    baseRow(101, 'MediaBrowser.Controller.Channels.Channel'),
    baseRow(102, 'MediaBrowser.Controller.Playlists.Playlist'),
    baseRow(103, 'Video', { ChannelId: channelId }),
    baseRow(104, 'Movies.Movie'),
  ]);
  await database.insertBatch('LinkedChildren', [103, 104].map((number, SortOrder) => ({
    ParentId: playlistId, ChildId: id(number), ChildType: 0, SortOrder,
  })));
  const pageFor = (Policy: NonNullable<Parameters<typeof buildPostgresPlaylistVisibility>[1]>['Policy']) => queryPostgresPlaylistPage(database, playlistId, {
    limit: 1, visibility: buildPostgresPlaylistVisibility([], { Id: id(901), Policy }),
  });
  const blocked = await pageFor({ EnableAllChannels: true, BlockedChannels: [channelId] });
  assert.equal(blocked.total, 1);
  assert.deepEqual(blocked.links.map(link => idKey(link.ChildId)), [idKey(id(104))]);
  const allowed = await pageFor({ EnableAllChannels: false, EnabledChannels: [channelId] });
  assert.equal(allowed.total, 2);
  assert.deepEqual(allowed.links.map(link => idKey(link.ChildId)), [idKey(id(103))]);
});

test('postgres: collection collapse preserves a visible film when its collection is restricted', pg, async t => {
  const database = await createPostgresTestDatabase(t, 'boxset_visibility');
  const folderId = id(200);
  await database.insertBatch('BaseItems', [
    baseRow(201, 'Movies.Movie', { TopParentId: folderId }),
    baseRow(202, 'Movies.Movie', { TopParentId: folderId }),
    baseRow(203, 'Collections.BoxSet', { IsFolder: true, InheritedParentalRatingValue: 17 }),
    baseRow(204, 'Collections.BoxSet', { IsFolder: true, InheritedParentalRatingValue: 7 }),
  ]);
  await database.insertBatch('LinkedChildren', [201, 202].map((child, index) => ({
    ParentId: id(203 + index), ChildId: id(child), ChildType: 0, SortOrder: 0,
  })));
  const options = { collapseTypes: ['Movie'], visibility: {
    topParentIds: [folderId], boxSetTopParentExempt: true, maxRating: 10,
  } };
  const query = { ids: [id(201), id(202)], sortby: ['SortName'], sortorder: ['Ascending'] };
  const first = await queryPostgresItemPage(database, { ...query, limit: 1 }, options);
  const second = await queryPostgresItemPage(database, { ...query, startindex: 1, limit: 1 }, options);
  assert.equal(first.total, 2);
  assert.deepEqual(first.rows.map(row => row.Id), [id(201)]);
  assert.deepEqual(second.rows.map(row => row.Id), [id(204)]);
  const groupedOptions = { ...options,
    scope: { sourceChildren: [{ key: id(204), parentIds: [id(204), id(203)] }] },
    resumableMode: 'memory' as const, memorySourceOrder: 'stored-sort-name' as const };
  const grouped = await queryPostgresItemPage(database, {}, groupedOptions);
  assert.equal(grouped.total, 2);
  assert.deepEqual(grouped.rows.map(row => row.Id), [id(204), id(201)],
    'the replacement collection keeps the source position of its member before the remaining film');
  const requested = await queryPostgresItemPage(database, { ids: [id(201), id(202)] }, groupedOptions);
  assert.deepEqual(requested.rows.map(row => row.Id), [id(201), id(204)],
    'explicitly requested IDs retain their declared order before collection replacements');
});

test('postgres: inherited tag visibility accepts compact and dashed library and series IDs', pg, async t => {
  const database = await createPostgresTestDatabase(t, 'mixed_guid_tag_visibility');
  const parent = id(401), compact = parent.replaceAll('-', '').toUpperCase(), value = id(405);
  const season = id(406);
  await database.insertBatch('BaseItems', [
    baseRow(401, 'TV.Series'),
    baseRow(406, 'TV.Season', { ParentId: parent, SeriesId: compact, IndexNumber: 1, IsFolder: true }),
    baseRow(402, 'TV.Episode', { SeriesId: compact, SeasonId: season.replaceAll('-', ''), ParentIndexNumber: 2 }),
    baseRow(403, 'Movies.Movie', { TopParentId: compact }), baseRow(404, 'Movies.Movie'),
  ]);
  await database.insert('ItemValues', { ItemValueId: value, Type: 4, Value: 'curated', CleanValue: 'curated' });
  await database.insert('ItemValuesMap', { ItemValueId: value, ItemId: parent });
  const query = { ids: [id(402), id(403), id(404)], sortby: ['SortName'] };
  const allowed = await queryPostgresItemPage(database, query, { visibility: { allowedTags: ['curated'] } });
  const blocked = await queryPostgresItemPage(database, query, { visibility: { blockedTags: ['curated'] } });
  assert.deepEqual(allowed.rows.map(row => row.Id), [id(402), id(403)]);
  assert.deepEqual(blocked.rows.map(row => row.Id), [id(404)]);
  for (const [tags, expected] of [[{ allowedTags: ['curated'] }, allowed], [{ blockedTags: ['curated'] }, blocked]] as const) {
    const queue = await queryPostgresItemPage(database, query, {
      resumableMode: 'memory', visibility: { itemMode: 'repository', ...tags },
    });
    assert.deepEqual(queue.rows.map(row => row.Id).sort(), expected.rows.map(row => row.Id).sort());
    assert.equal(queue.total, expected.total);
  }
  const episodes = (visibility: NonNullable<Parameters<typeof queryPostgresSeriesEpisodePage>[1]>['visibility']) => queryPostgresSeriesEpisodePage(database, { seriesId: parent, visibility });
  assert.deepEqual((await episodes({ allowedTags: ['curated'] })).rows.map(row => row.Id), [id(402)]);
  assert.equal((await episodes({ blockedTags: ['curated'] })).total, 0);
});

test('standalone items and playlist occurrences use CLR tag preferences and root exemptions', pg, async t => {
  const database = await createPostgresTestDatabase(t, 'direct_tag_access');
  const items = [
    { Id: id(501), Type: 'UserView', IsFolder: true, Tags: [] },
    { Id: id(502), Type: 'Movie', ParentId: id(501), Tags: [] },
    { Id: id(503), Type: 'Movie', Tags: ['!'] },
    { Id: id(504), Type: 'Movie', Tags: ['\u0085'] },
  ];
  await database.insertBatch('BaseItems', items.map((item, index) => baseRow(501 + index,
    item.Type === 'Movie' ? 'Movies.Movie' : item.Type, { ParentId: item.ParentId ?? null, Tags: item.Tags.join('|') })));
  const playlist = id(510);
  await database.insert('BaseItems', baseRow(510, 'MediaBrowser.Controller.Playlists.Playlist'));
  await database.insertBatch('LinkedChildren', items.map((item, SortOrder) => ({
    ParentId: playlist, ChildId: item.Id, SortOrder, ChildType: 0,
  })));
  const state = { byId: new Map(items.map(item => [idKey(item.Id), item] as const)), items: [] };
  const ids = items.map(item => item.Id);
  for (const [allowedTags, blockedTags, expected] of [
    [[], [], ids],
    [[' ', '\u0085'], [], ids.slice(0, 2)],
    [['\ufeff'], [], ids.slice(0, 3)],
    [[], ['\u0085'], ids],
    [[], ['\ufeff'], [ids[0], ids[1], ids[3]]],
  ] satisfies [unknown, unknown, unknown][]) {
    const user = { Id: id(599), Policy: { AllowedTags: allowedTags, BlockedTags: blockedTags, EnableAllChannels: true } };
    assert.deepEqual(items.filter(item => parentalAllowed(item, user, testDouble<NonNullable<Parameters<typeof parentalAllowed>[2]>>(state))).map(item => item.Id), expected);
    for (const options of [{ resumableMode: 'memory' as const }, { visibility: { itemMode: 'standalone' as const } }]) {
      const page = await queryPostgresItemPage(database, { ids }, { ...options,
        visibility: { ...options.visibility, allowedTags, blockedTags } });
      assert.deepEqual(page.rows.map(row => row.Id), expected);
      assert.equal(page.total, expected.length);
    }
    const page = await queryPostgresPlaylistPage(database, playlist, {
      visibility: buildPostgresPlaylistVisibility([], user), limit: 1,
    });
    assert.equal(page.total, expected.length);
    assert.deepEqual(page.links.map(row => row.ChildId), expected.slice(0, 1));
  }
});

test('postgres: alternate versions share a library across GUID formats and stay visible in another library', pg, async t => {
  const database = await createPostgresTestDatabase(t, 'mixed_guid_versions');
  const library = id(420), primary = id(421);
  await database.insertBatch('BaseItems', [
    baseRow(421, 'Movies.Movie', { TopParentId: library }),
    baseRow(422, 'Movies.Movie', { TopParentId: library.replaceAll('-', '').toUpperCase(), PrimaryVersionId: primary }),
    baseRow(423, 'Movies.Movie', { TopParentId: id(424), PrimaryVersionId: primary }),
  ]);
  const query = { ids: [primary, id(422), id(423)] };
  const standard = await queryPostgresItemPage(database, query);
  assert.deepEqual(standard.rows.map(row => row.Id), [primary, id(423)]);
  const all = await queryPostgresItemPage(database, query, { includeAlternateVersions: true });
  assert.deepEqual(all.rows.map(row => row.Id), query.ids);
});

test('postgres: latest grouping checks its container and preserves undated episodes and stored season IDs', pg, async t => {
  const database = await createPostgresTestDatabase(t, 'latest_container_visibility');
  const libraryId = id(300), albumLibraryId = id(301), albumId = id(302), seriesId = id(305);
  const season = id(306).replaceAll('-', '').toLowerCase();
  const date = '2026-02-01T00:00:00.0000000Z';
  await database.insertBatch('BaseItems', [
    baseRow(302, 'Audio.MusicAlbum', { TopParentId: albumLibraryId, IsFolder: true }),
    baseRow(303, 'Audio.Audio', { TopParentId: libraryId, ParentId: albumId, DateCreated: date }),
    baseRow(304, 'Audio.Audio', { TopParentId: libraryId, ParentId: albumId, DateCreated: date }),
    baseRow(305, 'TV.Series', { TopParentId: libraryId, IsFolder: true }),
    baseRow(306, 'TV.Season', { Id: season, TopParentId: libraryId, SeriesId: seriesId, IsFolder: true }),
    baseRow(307, 'TV.Season', { TopParentId: libraryId, SeriesId: seriesId, IsFolder: true }),
    baseRow(308, 'TV.Episode', { TopParentId: libraryId, DateCreated: date, SeriesName: 'Recently added',
      SeriesId: seriesId, SeasonId: id(306) }),
    baseRow(309, 'TV.Episode', { TopParentId: libraryId, DateCreated: date, SeriesName: 'Recently added',
      SeriesId: seriesId, SeasonId: season }),
    baseRow(310, 'TV.Episode', { TopParentId: libraryId, SeriesName: 'No creation time', DateCreated: null }),
  ]);
  const context = { scope: { topParentIds: [libraryId] }, collectionType: 'homevideos',
    query: { includeitemtypes: ['Audio'], sortby: ['Name'], sortorder: ['Ascending'] } };
  const hidden = await queryPostgresLatestItems(database, { ...context, containerVisibility: { topParentIds: [libraryId] } });
  assert.deepEqual(hidden.rows.map(row => row.Id), [id(303), id(304)]);
  assert.deepEqual(hidden.childCounts, [0, 0]);

  const allowed = await queryPostgresLatestItems(database, { ...context, containerVisibility: { topParentIds: [libraryId, albumLibraryId] } });
  assert.deepEqual(allowed.rows.map(row => row.Id), [albumId]);
  assert.deepEqual(allowed.childCounts, [2]);

  const tv = await queryPostgresLatestItems(database, { ...context, collectionType: 'tvshows', query: { includeitemtypes: ['Episode'] } });
  assert.deepEqual(tv.rows.map(row => row.Id), [season, id(310)]);
});

test('postgres: stale channel cleanup query enforces explicit channel ownership and never selects ordinary library items', pg, async t => {
  const database = await createPostgresTestDatabase(null, 'audit_c1_sql');
  const store = new DomainStore<import('../../src/database/postgres.js').PostgresDatabase>(database);
  t.after(async () => {
    await store.close();
    await dropPostgresTestDatabase(database);
  });

  const channelA = id(100), channelB = id(200), sharedParent = id(300);
  await database.insertBatch('BaseItems', [
    baseRow(100, 'MediaBrowser.Controller.Channels.Channel', { Name: 'Channel A', ChannelId: channelA }),
    baseRow(200, 'MediaBrowser.Controller.Channels.Channel', { Name: 'Channel B', ChannelId: channelB }),
    baseRow(300, 'Folder', { Name: 'Shared Parent' }),
    baseRow(301, 'Movies.Movie', { Name: 'Library Movie', ParentId: sharedParent, ChannelId: null }),
    baseRow(302, 'Video', { Name: 'Channel A Stale', ParentId: sharedParent, ChannelId: channelA }),
    baseRow(303, 'Video', { Name: 'Channel A Live', ParentId: sharedParent, ChannelId: channelA }),
    baseRow(304, 'Video', { Name: 'Channel B Item', ParentId: sharedParent, ChannelId: channelB }),
  ]);

  await store.run(async db => {
    assert.throws(() => createPostgresStaleChannelItemQuery(db, { ParentId: sharedParent, ChannelIds: [] }, [id(303)]), TypeError);
    const stale = await createPostgresStaleChannelItemQuery(db, { ParentId: sharedParent, ChannelIds: [channelA] }, [id(303)]);
    try {
      const page = await stale.page({ offset: 0, limit: 128 });
      assert.deepEqual(page.rows.map(row => idKey(row.Id)), [idKey(id(302))]);
    } finally { await stale.close(); }
  });
});

test('A05: channel DTO MediaStreams handles streams-only, sources+streams, and empty-source projections safely for restricted users', pg, async t => {
  const database = await createPostgresTestDatabase(null, 'audit_a05_dto');
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-audit-a05-'));
  const metadataPath = path.join(root, 'metadata');
  await mkdir(metadataPath, { recursive: true });
  const store = new DomainStore<import('../../src/database/postgres.js').PostgresDatabase>(database);
  const library = new LibraryService({
    store, serverId: 'audit-a05', fileSystem: testFileSystem, metadataPath, configuration: {},
  });
  t.after(async () => {
    await library.close();
    await store.close();
    await dropPostgresTestDatabase(database);
    await rm(root, { recursive: true, force: true });
  });

  const channelId = id(500), itemId = id(501), blockedSourceId = id(502);
  await database.insertBatch('BaseItems', [
    baseRow(500, 'MediaBrowser.Controller.Channels.Channel', { Name: 'Channel A', ChannelId: channelId }),
    baseRow(501, 'Video', {
      Name: 'Channel Video', ChannelId: channelId, ParentId: channelId, TopParentId: channelId,
      Path: path.join(root, 'video.mkv'), Data: JSON.stringify({ SourceType: 'Channel' }),
    }),
    baseRow(502, 'Video', {
      Name: 'Blocked Source', ChannelId: channelId, ParentId: channelId, TopParentId: channelId,
      Tags: 'BlockedTag', Path: path.join(root, 'blocked.mkv'), Data: JSON.stringify({ SourceType: 'Channel' }),
    }),
  ]);
  const restrictedUser = {
    Id: id(599), Username: 'Restricted',
    Configuration: {},
    Policy: {
      EnableAllFolders: true, EnableAllChannels: true, EnabledChannels: [], BlockedChannels: [],
      EnabledFolders: [], BlockedMediaFolders: [], BlockedTags: ['BlockedTag'], AllowedTags: [], BlockUnratedItems: [],
      EnableMediaPlayback: true, EnablePlaybackRemuxing: true, EnableVideoPlaybackTranscoding: true, EnableAudioPlaybackTranscoding: true,
    },
  };

  await store.run(async db => {
    const state = await library.load(db, restrictedUser, { baseRows: await database.rows('BaseItems') });
    try {
      const item = state.byId.get(idKey(itemId))!;
      const cacheFile = channelMediaSourceCachePath(item, metadataPath)!;
      await mkdir(path.dirname(cacheFile), { recursive: true });
      await writeFile(cacheFile, JSON.stringify([{
        Id: idKey(blockedSourceId), Protocol: 'Http', Path: 'http://saved.invalid/blocked.mkv',
        MediaStreams: [{ Type: 'Audio', Index: 1, Codec: 'aac', Language: 'eng', Channels: 2 }],
      }]));

      // 1. MediaSources + MediaStreams: MediaSources is filtered to [] for the restricted user; MediaStreams preserves native DtoService userless fallback.
      const both = await projectItem(item, state, restrictedUser, dtoOptions({ fields: ['MediaSources', 'MediaStreams'], enableimages: false, enableuserdata: false }), library.options);
      assert.deepEqual(both.MediaSources, []);
      assert.equal(both.MediaStreams?.length, 1);
      assert.equal(both.MediaStreams?.[0]?.Codec, 'aac');

      // 2. MediaStreams only: matches native userless static source projection without throwing.
      const streamsOnly = await projectItem(item, state, restrictedUser, dtoOptions({ fields: ['MediaStreams'], enableimages: false, enableuserdata: false }), library.options);
      assert.equal(streamsOnly.MediaSources, undefined);
      assert.equal(streamsOnly.MediaStreams?.length, 1);

      // 3. No visible or fallback sources (e.g. null-returning/empty source list): safely produces [] instead of throwing TypeError.
      const originalBase = item.Path;
      item.Path = null;
      await writeFile(cacheFile, '[]');
      const emptyDto = await projectItem(item, state, restrictedUser, dtoOptions({ fields: ['MediaSources', 'MediaStreams'], enableimages: false, enableuserdata: false }), library.options);
      item.Path = originalBase;
      assert.ok(Array.isArray(emptyDto.MediaStreams));
    } finally { await state.dispose({ session: db }); }
  });
});
