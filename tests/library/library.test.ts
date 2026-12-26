import { fixtureValue } from '../helpers/required-fixture.ts';
import { observationVariants } from '../helpers/observation-variants.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import { testFileSystem } from '../storage/plugin-files.ts';
import { attachLibraryNavigation, closeLibraryNavigation } from './navigation-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DomainStore } from '../../src/database/domain-store.js';
import { tableDefinition } from '../../src/database/model.js';
import { LibraryService } from '../../src/library/index.js';
import { nativeArtistIdentity, nativeGenreIdentity, nativePersonIdentity, nativeStudioIdentity } from '../../src/library/identity.js';
import type { LibraryOptionsMap } from '../../src/library/options.js';
import { parseQuery } from '../../src/library/query.js';
import { dateText, dateTicks, cleanValue } from '../../src/library/records.js';
import { stringifyNativeJson } from '../../src/core/json.js';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';

const ids = Object.fromEntries(['root', 'collection', 'physical', 'movie', 'other', 'restricted', 'hidden', 'alternate', 'user'].map((name, index) => [name, `A1111111-1111-1111-1111-${String(index + 1).padStart(12, '0')}`] as const));
const user = { Id: ids.user, Username: 'Reader', MaxParentalRatingScore: null, MaxParentalRatingSubScore: null, Policy: { EnableAllFolders: true, EnabledFolders: [], BlockedMediaFolders: [], BlockedTags: [], AllowedTags: [], BlockUnratedItems: [], EnableMediaPlayback: true, EnableContentDownloading: true, EnablePlaybackRemuxing: false }, Configuration: {} };

function emptyRow(table: string) {
  return Object.fromEntries(tableDefinition(table).columns.filter(column => !column.generated).map(column => [column.name, column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : column.clrType === 'uint' || column.clrType === 'long' ? 0n : 0] as const));
}
function item(id: string, type: string, Name: string | number | null, extra: { ParentId?: string; Data?: string; Path?: string; TopParentId?: string; ProductionYear?: number; RunTimeTicks?: bigint; InheritedParentalRatingValue?: null | number; UnratedType?: string; Tags?: string; Overview?: string; DateCreated?: string; PrimaryVersionId?: string; Type?: string } = {}) {
  return { ...emptyRow('BaseItems'), Id: id, PresentationUniqueKey: id, Type: `MediaBrowser.Controller.Entities.${type === 'Movie' ? 'Movies.Movie' : type}`, Name, CleanName: cleanValue(Name), SortName: cleanValue(Name), IsFolder: type !== 'Movie', MediaType: type === 'Movie' ? 'Video' : 'Unknown', Data: '{}', Tags: '', Genres: '', Studios: '', ProductionLocations: '', ...extra };
}
async function seed(db: PostgresDatabase) {
  await db.insert('Users', { ...emptyRow('Users'), Id: ids.user, Username: 'Reader', NormalizedUsername: 'READER', InternalId: 1 });
  await db.insert('BaseItems', item(ids.root, 'UserRootFolder', 'Media Folders'));
  await db.insert('BaseItems', item(ids.collection, 'CollectionFolder', 'Movies', { ParentId: ids.root, Data: JSON.stringify({ CollectionType: 'movies', PhysicalFolderIds: [ids.physical], PhysicalLocationsList: ['Z:\\Movies'] }) }));
  await db.insert('BaseItems', item(ids.physical, 'Folder', 'Physical', { Path: 'Z:\\Movies', TopParentId: ids.physical }));
  for (const [name, title, year, rating, tags] of [['movie', 'Alpha 中文', 2020, 10, 'Family'], ['other', 'Beta Film', 2024, 13, 'Family'], ['restricted', 'Restricted', 2022, 18, 'Adults'], ['hidden', 'Hidden Film', 2026, null, 'blocked-tag']] satisfies [unknown, unknown, unknown, unknown, unknown][]) {
    await db.insert('BaseItems', item(ids[name], 'Movie', title, { ParentId: ids.physical, TopParentId: ids.physical, Path: `Z:\\Movies\\${title}.mkv`, ProductionYear: year, RunTimeTicks: 9007199254740993n, InheritedParentalRatingValue: rating, UnratedType: 'Movie', Tags: tags, Overview: `${title} overview`, Data: '{"VideoType":"VideoFile"}', DateCreated: '2026-09-20 12:00:00.1234567' }));
    await db.insert('AncestorIds', { ItemId: ids[name], ParentItemId: ids.physical });
    const existingValue = (await db.rows('ItemValues', { where: { Type: 4, Value: tags } }))[0];
    const valueId = existingValue?.ItemValueId ?? `B1111111-1111-1111-1111-${ids[name].slice(-12)}`;
    if (!existingValue) await db.insert('ItemValues', { ItemValueId: valueId, Type: 4, Value: tags, CleanValue: cleanValue(tags) });
    await db.insert('ItemValuesMap', { ItemValueId: valueId, ItemId: ids[name] });
  }
  await db.insert('BaseItems', item(ids.alternate, 'Movie', 'Alpha 4k', { ParentId: ids.physical, TopParentId: ids.physical, PrimaryVersionId: ids.movie, Path: 'Z:\\Movies\\Alpha 4k.mkv' }));
  await db.insert('UserData', { ...emptyRow('UserData'), UserId: ids.user, ItemId: ids.movie, CustomDataKey: ids.movie.toLowerCase(), PlaybackPositionTicks: 9007199254740991n, IsFavorite: true, PlayCount: 2 });
  await db.insert('UserData', { ...emptyRow('UserData'), UserId: ids.user, ItemId: ids.other, CustomDataKey: ids.other.toLowerCase(), Played: true, PlayCount: 1 });
}
async function service(db: PostgresDatabase, libraryOptions: LibraryOptionsMap = {}) {
  const library = new LibraryService({fileSystem: testFileSystem, store: new DomainStore<PostgresDatabase>(db), serverId: 'library-test', programDataPath: 'D:\\native-state', libraryOptions,
    userRoot: item(ids.root, 'UserRootFolder', 'Media Folders') });
  await attachLibraryNavigation(library); return library;
}

async function assertions(library: LibraryService) {
  const page = await library.queryItems({ IncludeItemTypes: 'Movie', SortBy: 'ProductionYear', SortOrder: 'Descending', StartIndex: '1', Limit: '2' }, { user });
  assert.equal(page.TotalRecordCount, 4);
  assert.deepEqual(page.Items.map(item => item.Name), ['Beta Film', 'Restricted']);
  const record = await library.getItemRecord(ids.movie.replaceAll('-', '').toLowerCase(), { user });
  assert.equal(record.Id, ids.movie);
  assert.equal(record.RunTimeTicks, 9007199254740993n);
  const favorites = await library.queryItems({ IsFavorite: 'true' }, { user });
  assert.deepEqual(favorites.Items.map(item => item.Name), ['Alpha 中文']);
  assert.equal(fixtureValue(observationVariants(favorites.Items[0]), "UserData", "PlaybackPositionTicks"), 9007199254740991n);
  const unplayed = await library.queryItems({ IncludeItemTypes: 'Movie', Filters: 'IsUnplayed', SortBy: 'SortName' }, { user });
  assert.equal(unplayed.Items.some(item => item.Name === 'Beta Film'), false);
  const numeric = await library.queryItems({ IncludeItemTypes: 'Movie', Filters: '3', MediaTypes: '1', SortBy: 'SortName' }, { user });
  assert.deepEqual(numeric.Items.map(item => item.Id), unplayed.Items.map(item => item.Id));
  assert.equal(numeric.TotalRecordCount, unplayed.TotalRecordCount);
  const disabled = await library.queryItems({ IncludeItemTypes: 'Movie', EnableUserData: false, EnableImages: false, EnableTotalRecordCount: false }, { user });
  assert.equal(disabled.TotalRecordCount, 4);
  assert.equal('UserData' in disabled.Items[0], false);
  assert.equal('ImageTags' in disabled.Items[0], false);
  const search = await library.queryItems({ SearchTerm: 'Alpha', Fields: 'DateCreated,Path,Overview' }, { user });
  assert.equal(search.Items.length, 1);
  assert.equal(search.Items[0].DateCreated, '2026-09-20T12:00:00.1234567Z');
  const noAccess = { ...user, Policy: { ...user.Policy, EnableAllFolders: false } };
  assert.equal((await library.queryItems({ Recursive: true }, { user: noAccess })).Items.length, 0);
  await assert.rejects(library.getItemRecord(ids.movie, { user: noAccess }), error => failureProperty(error, 'status') === 404);
  const limited = { ...user, MaxParentalRatingScore: 13, Policy: { ...user.Policy, BlockedTags: ['blocked tag'], AllowedTags: ['family'], BlockUnratedItems: ['Movie'] } };
  assert.deepEqual((await library.queryItems({ IncludeItemTypes: 'Movie' }, { user: limited })).Items.map(item => item.Name), ['Alpha 中文', 'Beta Film']);
  await assert.rejects(library.getItemRecord(ids.restricted, { user: limited }), error => failureProperty(error, 'status') === 404);
  assert.equal((await library.queryItems({}, { user })).Items[0].Type, 'CollectionFolder');
  assert.equal((await library.queryItems({ ParentId: ids.collection, IncludeItemTypes: 'Movie' }, { user })).TotalRecordCount, 4);
  assert.equal((await library.queryItems({ ParentId: ids.physical, Recursive: false, IncludeItemTypes: 'Movie' }, { user })).TotalRecordCount, 4);
  const unmatchedPerson = await library.queryItems({ Person: 'A Person' }, { user });
  assert.equal(unmatchedPerson.TotalRecordCount, 0);
  assert.deepEqual(unmatchedPerson.Items, []);
  return JSON.parse(stringifyNativeJson(page)!);
}

test('library queries enforce visibility before counting and preserve native precision',
  { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
  const db = await createPostgresTestDatabase(t, 'library_queries');
  const library = await service(db);
  try { await seed(db); await assertions(library); }
  finally { await closeLibraryNavigation(library); }
});

test('excluding a library removes search hits, hints and category totals without blocking browsing',
  { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
  const db = await createPostgresTestDatabase(t, 'library_search_exclusion');
  const settings = { ExcludeFromSearch: false };
  const library = await service(db, new Map([[ids.collection.replaceAll('-', '').toLowerCase(), settings]]));
  try {
    await seed(db);
    const query = new URLSearchParams({ SearchTerm: 'Alpha', Recursive: 'true', IncludeItemTypes: 'Movie', Limit: '1' });
    const search = () => library.queryItems(query, { user, embyClient: true });
    const hints = () => library.querySearchHints({ searchTerm: 'Alpha', includeItemTypes: ['Movie'], excludeItemTypes: [] }, { user });
    assert.equal((await search()).TotalRecordCount, 1);
    assert.equal((await hints()).TotalRecordCount, 1);
    settings.ExcludeFromSearch = true;
    assert.equal((await search()).TotalRecordCount, 0);
    assert.equal((await hints()).TotalRecordCount, 0);
    assert.equal((await library.queryItemTypes(query, { user }, { startIndex: 0, descending: false })).TotalRecordCount, 0);
    assert.equal((await library.queryItems({ IncludeItemTypes: 'Movie' }, { user })).TotalRecordCount, 4);
    assert.equal((await library.getItemRecord(ids.movie, { user })).Id, ids.movie);
    settings.ExcludeFromSearch = false;
    assert.equal((await search()).TotalRecordCount, 1);
  } finally { await closeLibraryNavigation(library); }
});

test('named searches count only visible searchable credits and keep shared people, artists, studios and genres', async t => {
  const db = await createPostgresTestDatabase(t, 'library_search_names');
  const settings = { ExcludeFromSearch: false };
  const library = await service(db, new Map([[ids.collection.replaceAll('-', '').toLowerCase(), settings]]));
  const nextId = (index: number) => `C2000000-0000-0000-0000-${String(index).padStart(12, '0')}`;
  const collectionId = nextId(1), folderId = nextId(2), movieId = nextId(3);
  const options = { programDataPath: 'D:\\native-state' };
  try {
    await seed(db);
    await db.insert('BaseItems', item(collectionId, 'CollectionFolder', 'More films', { ParentId: ids.root,
      Data: JSON.stringify({ CollectionType: 'movies', PhysicalFolderIds: [folderId], PhysicalLocationsList: ['Z:\\More'] }) }));
    await db.insert('BaseItems', item(folderId, 'Folder', 'More', { Path: 'Z:\\More', TopParentId: folderId }));
    await db.insert('BaseItems', item(movieId, 'Movie', 'Shared work', { ParentId: folderId, TopParentId: folderId,
      Path: 'Z:\\More\\Shared work.mkv', Data: '{"VideoType":"VideoFile"}' }));
    await db.insert('AncestorIds', { ItemId: movieId, ParentItemId: folderId });
    const sources = [[ids.movie], [ids.other, movieId]];
    for (const [index, movies] of sources.entries()) {
      const name = index ? 'Harbor shared' : 'Harbor exclusive';
      const person = nativePersonIdentity(name, options), credit = nextId(10 + index);
      await db.insert('BaseItems', item(person.Id, 'Person', name, { Path: person.Path }));
      await db.insert('Peoples', { ...emptyRow('Peoples'), Id: credit, Name: name, PersonType: 'Actor' });
      for (const ItemId of movies) await db.insert('PeopleBaseItemMap', {
        ...emptyRow('PeopleBaseItemMap'), PeopleId: credit, ItemId, Role: 'Lead', ListOrder: 0,
      });
      for (const [kind, type, identify] of [['Studio', 3, nativeStudioIdentity], ['Genre', 2, nativeGenreIdentity],
        ['Audio.MusicArtist', 0, nativeArtistIdentity]] as const) {
        const identity = identify(name, options), value = nextId(20 + 10 * type + index);
        await db.insert('BaseItems', item(identity.Id, kind, name, { Path: identity.Path }));
        await db.insert('ItemValues', { ItemValueId: value, Type: type, Value: name, CleanValue: cleanValue(name) });
        for (const ItemId of movies) await db.insert('ItemValuesMap', { ItemValueId: value, ItemId });
      }
    }

    const people = (searchTerm?: string, appearsInItemId?: string) => library.queryPeople({
      fields: [], personTypes: [], excludePersonTypes: [], searchTerm, appearsInItemId, limit: 1,
    }, { user });
    const named = (kind: string, searchTerm?: string) => library.queryNamedItems(kind, {
      searchTerm, limit: 1, fields: ['ItemCounts'],
    }, { user });
    assert.equal((await people('Harbor')).TotalRecordCount, 2);
    settings.ExcludeFromSearch = true;
    const result = await people('Harbor');
    assert.equal(result.TotalRecordCount, 1);
    assert.deepEqual(result.Items.map(row => row.Name), ['Harbor shared']);
    assert.equal((await people('Harbor', ids.other)).TotalRecordCount, 0);
    assert.equal((await people('Harbor', movieId)).TotalRecordCount, 1);
    assert.equal((await people()).TotalRecordCount, 2);
    for (const kind of ['Studio', 'MusicArtist', 'Genre']) {
      const page = await named(kind, 'Harbor');
      assert.equal(page.TotalRecordCount, 1, kind);
      assert.deepEqual(page.Items.map(row => [row.Name, fixtureValue(row, 'MovieCount')]), [['Harbor shared', 1]], kind);
      assert.equal((await named(kind)).TotalRecordCount, 2, kind);
    }
    for (const request of [{ user }, { user: null }]) {
      const hints = await library.querySearchHints({ searchTerm: 'Harbor', includeItemTypes: ['Person', 'Studio'],
        excludeItemTypes: [] }, request);
      assert.equal(hints.TotalRecordCount, 2);
      assert.ok(hints.SearchHints.every(hit => hit.Name === 'Harbor shared'));
      const hits = await library.queryItems({ SearchTerm: 'Harbor', Recursive: 'true', IncludeItemTypes: 'Person,Studio' }, request);
      assert.deepEqual(hits.Items.map(row => row.Name), ['Harbor shared', 'Harbor shared']);
    }
    settings.ExcludeFromSearch = false;
    assert.equal((await named('Studio', 'Harbor')).TotalRecordCount, 2);
    assert.equal((await people('Harbor')).TotalRecordCount, 2);
  } finally { await closeLibraryNavigation(library); }
});

test('cold folder queries ignore unavailable plugin entities before count and paging',
  { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
  const db = await createPostgresTestDatabase(t, 'library_unknown_child');
  const library = await service(db);
  const unknownId = 'A1111111-1111-1111-1111-000000000100';
  try {
    await seed(db);
    await db.insert('BaseItems', item(unknownId, 'Movie', 'Unavailable child', {
      Type: 'Unavailable.Plugin.Entities.Movie', ParentId: ids.physical, TopParentId: ids.physical,
      Path: 'Z:\\Movies\\Unavailable.mkv'
    }));
    const page = await library.queryItems({ ParentId: ids.physical, Recursive: false,
      SortBy: 'SortName', StartIndex: 1, Limit: 1 }, { user });
    assert.equal(page.TotalRecordCount, 4);
    assert.deepEqual(page.Items.map(item => item.Name), ['Beta Film']);
    assert.equal((await db.rows('BaseItems', { where: { Id: unknownId } })).length, 1);
  } finally { await closeLibraryNavigation(library); }
});

test('item request rejects missing entities and projects real populated media streams',
  { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
  const db = await createPostgresTestDatabase(t, 'library_item');
  let library: Awaited<ReturnType<typeof service>> | undefined;
  try {
    await seed(db); library = await service(db);
    await assert.rejects(library.getItemRecord('00000000000000000000000000000099', { user }), error => failureProperty(error, 'status') === 404);
    assert.equal((await library.getItem(ids.movie, { user })).MediaSources!.length, 1);
    await db.insert('MediaStreamInfos', { ...emptyRow('MediaStreamInfos'), ItemId: ids.other, StreamIndex: 0, StreamType: 1 });
    const dto = await library.getItem(ids.other, { user });
    assert.equal(dto.MediaStreams![0]!.Type, 'Video');
    assert.equal(dto.MediaStreams![0]!.VideoRange, 'SDR');
    assert.deepEqual(dto.MediaStreams, dto.MediaSources![0].MediaStreams);
  } finally { await closeLibraryNavigation(library!); }
});

test('direct visibility recomputes inherited country ratings while repository queries use persisted scores',
  { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
  const db = await createPostgresTestDatabase(t, 'library_ratings');
  let library: Awaited<ReturnType<typeof service>> | undefined;
  try {
    await seed(db);
    library = await service(db);
    const limited = { ...user, MaxParentalRatingScore: 13, MaxParentalRatingSubScore: 0,
      Policy: { ...user.Policy, BlockUnratedItems: ['Movie'] } };
    await db.update('BaseItems', { Id: ids.physical }, { CustomRating: 'TV-MA' });
    assert.equal((await library.queryItems({ IncludeItemTypes: 'Movie' }, { user: limited })).Items.some(entry => entry.Name === 'Alpha 中文'), true,
      'repository filtering keeps using the persisted inherited score');
    await assert.rejects(library.getItemRecord(ids.movie, { user: limited }), error => failureProperty(error, 'status') === 404,
      'direct access inherits the display parent rating text');

    await db.update('BaseItems', { Id: ids.movie }, { CustomRating: 'PG', OfficialRating: 'NC-17' });
    await assert.rejects(library.getItemRecord(ids.movie, { user: limited }), error => failureProperty(error, 'status') === 404,
      'a lower child custom rating cannot bypass the standalone parent visibility check');
    await db.update('BaseItems', { Id: ids.physical }, { CustomRating: null });
    assert.equal((await library.getItemRecord(ids.movie, { user: limited })).Name, 'Alpha 中文', 'custom rating wins over official rating');
    await db.update('BaseItems', { Id: ids.movie }, { CustomRating: 'CA-R', PreferredMetadataCountryCode: 'CA' });
    const subLimited = { ...limited, MaxParentalRatingScore: 18, MaxParentalRatingSubScore: 0 };
    await assert.rejects(library.getItemRecord(ids.movie, { user: subLimited }), error => failureProperty(error, 'status') === 404, 'country subscore is enforced');
    const noSubLimit = { ...subLimited, MaxParentalRatingSubScore: null };
    assert.equal((await library.getItemRecord(ids.movie, { user: noSubLimit })).Name, 'Alpha 中文');

    await db.update('BaseItems', { Id: ids.restricted }, { CustomRating: 'PG', OfficialRating: 'NC-17' });
    assert.equal((await library.queryItems({ IncludeItemTypes: 'Movie' }, { user: limited })).Items.some(entry => entry.Name === 'Restricted'), false);
    assert.equal((await library.getItemRecord(ids.restricted, { user: limited })).Name, 'Restricted',
      'direct access does not trust a stale inherited score');
  } finally { await closeLibraryNavigation(library!); }
});

test('query parsing is explicit about unsupported filters and validates values', () => {
  assert.deepEqual(parseQuery({ IsHD: true, Is4K: false, MinWidth: '1200', MinHeight: '720', MaxWidth: '3840', MaxHeight: '2160' }),
    { ishd: true, is4k: false, minwidth: 1200, minheight: 720, maxwidth: 3840, maxheight: 2160 });
  assert.equal(parseQuery({ MinWidth: '-2147483648', MaxHeight: '2147483647' }).minwidth, -2147483648);
  for (const value of ['-2147483649', '2147483648', '1.5']) {
    assert.throws(() => parseQuery({ MinWidth: value }), error => failureProperty(error, 'status') === 400);
  }
  assert.throws(() => parseQuery({ Recursive: 'yes' }), error => failureProperty(error, 'status') === 400);
  assert.throws(() => parseQuery({ ParentId: 'not-an-id' }), error => failureProperty(error, 'status') === 400);
  assert.throws(() => parseQuery({ Limit: '-1' }), error => failureProperty(error, 'status') === 400);
  assert.deepEqual(parseQuery({ SortBy: 'Random' }).sortby, ['Random']);
  assert.equal(dateText('2026-09-26 12:34:56.1234567'), '2026-09-26T12:34:56.1234567Z');
  assert.equal(dateTicks('0001-01-01 00:00:00.0000001'), 1n);
});

test('native presentation grouping includes null keys and runs before pagination',
  { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
  const db = await createPostgresTestDatabase(t, 'library_grouping');
  let library: Awaited<ReturnType<typeof service>> | undefined;
  try {
    await seed(db);
    await db.update('BaseItems', { Id: ids.movie }, { PresentationUniqueKey: null });
    await db.update('BaseItems', { Id: ids.other }, { PresentationUniqueKey: null });
    library = await service(db);
    const grouped = await library.queryItems({ IncludeItemTypes: 'Movie', SortBy: 'ProductionYear', SortOrder: 'Descending', Limit: 1 }, { user });
    assert.equal(grouped.TotalRecordCount, 3);
    const noUser = await library.queryItems({ ParentId: ids.physical, Recursive: true, IncludeItemTypes: 'Movie' });
    assert.equal(noUser.TotalRecordCount, 4);
    const limitedCount = await library.queryItems({ IncludeItemTypes: 'Movie', EnableTotalRecordCount: false, Limit: 1 }, { user });
    assert.equal(limitedCount.TotalRecordCount, 1);
  } finally { await closeLibraryNavigation(library!); }
});
