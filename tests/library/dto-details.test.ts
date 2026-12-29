import { fixtureObject, fixtureRows, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';

import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';

import { testDouble } from '../helpers/test-double.ts';
import type { ObservationVariants } from '../helpers/observation-variants.ts';
import { testFileSystem } from '../storage/plugin-files.ts';
import { attachLibraryNavigation, closeLibraryNavigation } from './navigation-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { md5Guid } from '../../src/core/identity.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { DomainStore } from '../../src/database/domain-store.js';
import { tableDefinition, quoteIdentifier } from '../../src/database/model.js';
import { decodeNativeTextBytes } from '../../src/database/native-text.js';
import { loadLibrary, idKey, guid, MIN_DATE, VIDEO_TYPES } from '../../src/library/records.js';
import { nativePersonIdentity } from '../../src/library/identity.js';
import { dtoOptions, projectItem } from '../../src/library/dto.js';
import { LibraryService } from '../../src/library/library-service.js';
import { stringifyNativeJson } from '../../src/core/json.js';
import { clrTrim } from '../../src/metadata/whitespace.js';

const input: typeof import('./fixtures/dto-details/input.json') = JSON.parse(readFileSync(new URL('./fixtures/dto-details/input.json', import.meta.url), 'utf8'));
const native: typeof import('./fixtures/dto-details/native.json') = JSON.parse(readFileSync(new URL('./fixtures/dto-details/native.json', import.meta.url), 'utf8'));
const options = { programDataPath: input.programDataPath, serverId: 'dto-details' };
const empty = (table: string) => Object.fromEntries(tableDefinition(table).columns.filter(column => !column.generated)
  .map(column => [column.name, column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : ['uint', 'long'].includes(column.clrType) ? 0n : 0] as const));
const syntheticId = (number: unknown) => `10000000-0000-0000-0000-${String(number).padStart(12, '0')}`;
const floatFields = ['CriticRating', 'CommunityRating', 'NormalizationGain', 'AlbumNormalizationGain'];
const nativeType = (type: string) => `MediaBrowser.Controller.Entities.${['Audio', 'MusicAlbum', 'MusicArtist', 'MusicGenre'].includes(type) ? 'Audio.' : type === 'Movie' ? 'Movies.' : ''}${type}`;

interface DetailInput {
  Type: string;
  Name: string;
  Id?: string;
  Path?: string | null;
  OwnerId?: string;
  ParentId?: string;
  ExtraType?: number;
  Genres?: string[];
  Studios?: string[];
  Tags?: string[];
  Canonical?: unknown;
  Image?: { Path: string; DateModified: string; Width: number; Height: number; BlurHash?: string | null };
}
async function insertItem(db: PostgresDatabase, input: DetailInput | undefined, id = syntheticId(1)) {
  const { Image, Canonical: _canonical, ...item } = requireFixture(input, 'DTO input item');
  const row: Record<string, unknown> & { Id: string } = { ...empty('BaseItems'), DateModified: MIN_DATE, Data: '{}', ...item,
    Id: guid(item.Id ?? id).toUpperCase(), Type: nativeType(item.Type),
    MediaType: VIDEO_TYPES.has(item.Type) ? 'Video' : ['Audio', 'AudioBook'].includes(item.Type) ? 'Audio' : 'Unknown',
    IsFolder: ['Folder', 'MusicAlbum', 'MusicArtist'].includes(item.Type), Path: item.Path ?? null };
  for (const key of ['Genres', 'Studios', 'Tags'] as const) row[key] = (item[key] ?? []).join('|');
  for (const key of ['CriticRating', 'CommunityRating', 'NormalizationGain', 'LUFS']) {
    const value = row[key];
    if (value != null) {
      assert.ok(typeof value === 'number', key);
      row[key] = Math.fround(value);
    }
  }
  await db.insert('BaseItems', row);
  if (Image) await db.insert('BaseItemImageInfos', { ...empty('BaseItemImageInfos'), Id: row.Id, ItemId: row.Id, ImageType: 0,
    Path: Image.Path, DateModified: Image.DateModified, Width: Image.Width, Height: Image.Height,
    Blurhash: Image.BlurHash == null ? null : Buffer.from(Image.BlurHash) });
  return row.Id;
}

async function compare(db: PostgresDatabase, library: LibraryService) {
  for (const entry of input.cases) {
    for (const table of ['BaseItemImageInfos', 'PeopleBaseItemMap', 'Peoples', 'BaseItems']) {
      for (const row of await db.rows(table)) await db.delete(table, Object.fromEntries(tableDefinition(table).primaryKey.map(key => [key, row[key]] as const)));
    }
    const expected = native.results.find(row => row.name === entry.name);
    let itemId: string, selected: string[], user: Parameters<LibraryService['load']>[1] = null;
    if (entry.kind === 'people') {
      itemId = await insertItem(db, { Type: 'Movie', Name: 'Synthetic' });
      for (const entity of entry.entities!) {
        const identity = nativePersonIdentity(entity.Name, options);
        await insertItem(db, { ...entity, Id: (entity as ObservationVariants<typeof entity>).Canonical === false ? (entity as ObservationVariants<typeof entity>).Id : identity.Id, Path: identity.Path });
      }
      for (const [index, person] of entry.people!.entries()) {
        const personId = syntheticId(index + 100);
        await db.insert('Peoples', { ...empty('Peoples'), Id: personId, Name: person.Name, PersonType: (fixtureValue(person, "PersistedPersonType") as string | null | undefined) ?? person.Type });
        await db.insert('PeopleBaseItemMap', { ...empty('PeopleBaseItemMap'), ItemId: itemId, PeopleId: personId,
          ListOrder: index, SortOrder: fixtureValue(person, "SortOrder") ?? null, Role: fixtureValue(person, "Role") == null ? '' : clrTrim((fixtureValue(person, "Role") as string)) });
      }
      if (entry.user) user = { Id: syntheticId(99), Policy: entry.user };
      selected = ['People'];
    } else if (entry.kind === 'names') {
      itemId = await insertItem(db, entry.item);
      // Native GetGenreId/GetStudioId must not reuse an arbitrary same-name row.
      for (const [index, type] of ['Genre', 'MusicGenre', 'Studio'].entries())
        await insertItem(db, { Type: type, Name: type === 'Studio' ? 'Studio' : 'Rock' }, syntheticId(index + 10));
      selected = ['Genres', 'Studios'];
    } else {
      for (const item of entry.items!) await insertItem(db, item);
      itemId = requireFixture(entry.query, entry.name + ' DTO query target');
      selected = [];
    }
    const state = await library.load(db, user, { baseRows: await db.rows('BaseItems'), includeUserData: false });
    try {
      const item = state.byId.get(idKey(itemId));
      if (entry.kind === 'float') {
        // The DLL fixture constructs float objects directly. Preserve negative zero
        // here because a persisted numeric zero does not retain that sign bit.
        for (const source of entry.items!) for (const key of ['CriticRating', 'CommunityRating', 'NormalizationGain', 'LUFS']) {
          const value = fixtureValue(source, key);
          if (value != null) {
            assert.ok(typeof value === 'number', key);
            requireFixture(state.byId.get(idKey(source.Id)), 'persisted float item')[key] = Math.fround(value);
          }
        }
      }
      const dto = JSON.parse(stringifyNativeJson(await projectItem(item!, state, user, dtoOptions({ fields: selected, enableuserdata: false }), options))!);
      const withUnusedFields = JSON.parse(stringifyNativeJson(await projectItem(item!, state, user,
        dtoOptions({ fields: [...selected, 'SeasonUserData', 'RefreshState', 'ExtraIds'], enableuserdata: false }), options))!);
      assert.deepEqual(withUnusedFields, dto, entry.name + ': declared fields without producers preserve the complete DTO.');
      const keys = entry.kind === 'people' ? ['People', 'ImageBlurHashes'] : entry.kind === 'names' ? ['GenreItems', 'Studios'] : [...floatFields, 'AlbumId'];
      const pick = (value: { [key: string]: unknown }) => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]] as const));
      assert.deepEqual(pick(dto), pick((entry.kind === 'people' ? { ...expected, People: expected!.persistedPeople } : expected)!), entry.name);
    } finally { await state.dispose({ session: db }); }
  }

  for (const table of ['BaseItemImageInfos', 'PeopleBaseItemMap', 'Peoples', 'BaseItems']) {
    for (const row of await db.rows(table)) await db.delete(table, Object.fromEntries(tableDefinition(table).primaryKey.map(key => [key, row[key]] as const)));
  }
  const ownerId = await insertItem(db, { Type: 'Movie', Name: 'Typed extra owner' }, syntheticId(200));
  await insertItem(db, { Type: 'Video', Name: 'Featurette', OwnerId: ownerId, ExtraType: 10 }, syntheticId(201));
  await insertItem(db, { Type: 'Video', Name: 'Local trailer', OwnerId: ownerId, ExtraType: 2 }, syntheticId(202));
  const state = await library.load(db, null, { baseRows: await db.rows('BaseItems'), includeUserData: false });
  try {
    assert.equal(state.byId.get(idKey(syntheticId(201)))!.ExtraType, 'Featurette');
    const dto = await projectItem(state.byId.get(idKey(ownerId))!, state, null,
      dtoOptions({ fields: ['LocalTrailerCount', 'SpecialFeatureCount'], enableuserdata: false }), options);
    assert.deepEqual({ LocalTrailerCount: dto.LocalTrailerCount, SpecialFeatureCount: dto.SpecialFeatureCount },
      { LocalTrailerCount: 1, SpecialFeatureCount: 1 });
  } finally { await state.dispose({ session: db }); }
}

test('PostgreSQL library state loaders fail closed without an explicit SQL scope', async () => {
  const db = { dialect: 'postgres' as const, rows: async () => { throw new Error('unbounded read'); } };
  await assert.rejects(loadLibrary(testDouble<NonNullable<Parameters<typeof loadLibrary>[0]>>(db)), /requires SQL-scoped baseRows/u);
  const library = new LibraryService({fileSystem: testFileSystem,  store: testDouble<DomainStore<PostgresDatabase>>({}), serverId: 'scope-guard' });
  await assert.rejects(library.load(testDouble<PostgresDatabase>(db), null), /requires SQL-scoped baseRows/u);
});

test('library hydration skips user data for navigation and reads only the selected account', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const db = await createPostgresTestDatabase(t, 'dto_selected_userdata');
  const itemId = await insertItem(db, { Type: 'Movie', Name: 'Scoped playback data' });
  const selected = '9a52a4fc-aabc-4cb0-a223-14a7c794c974';
  for (const [index, Id] of [selected, syntheticId(42)].entries()) {
    await db.insert('Users', { ...empty('Users'), Id, InternalId: index + 1, Username: `Viewer ${index}`, NormalizedUsername: `VIEWER ${index}` });
    await db.insert('UserData', { ...empty('UserData'), ItemId: itemId, UserId: Id, CustomDataKey: `playback-${index}` });
  }
  const baseRows = await db.rows('BaseItems'), statements: string[] = [];
  db.queryHook = function (query, ...args) {
    statements.push(typeof query === 'string' ? query : query.text);
    return this.query(query, ...args);
  };
  try {
    const navigation = await loadLibrary(db, {}, { baseRows, includeUserData: false });
    await navigation.dispose();
    assert.equal(statements.some(text => text.includes('"UserData"')), false);

    const scoped = await loadLibrary(db, {}, { baseRows, userId: selected.toUpperCase() });
    await scoped.dispose();
    assert.deepEqual(scoped.repositoryUserDataRows.map(row => row.UserId), [selected]);
  } finally { db.queryHook = null; }
});

test(`${input.cases.length} actual DLL detail cases match on real PostgreSQL`, { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, async () => {
  const schema = `dto_details_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const db = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
  const library = new LibraryService({ store: new DomainStore<PostgresDatabase>(db), fileSystem: testFileSystem, ...options });
  try {
    await attachLibraryNavigation(library);
    await library.store.run(session => compare(session, library));
  } finally {
    await closeLibraryNavigation(library);
    await db.client.query(`DROP SCHEMA ${quoteIdentifier(schema)} CASCADE`);
    await db.client.query(`DROP SCHEMA ${quoteIdentifier(schema + '__mm')} CASCADE`);
    await db.close();
  }
});

test('real PostgreSQL People projection hydrates only the path-derived person identity', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async () => {
  const schema = `dto_people_bounds_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const db = await PostgresDatabase.open({
    connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true,
  });
  const library = new LibraryService({ store: new DomainStore<PostgresDatabase>(db), fileSystem: testFileSystem, ...options });
  try {
    await attachLibraryNavigation(library);
    const name = 'Bounded Person';
    const movieId = await insertItem(db, { Type: 'Movie', Name: 'Bounded people owner' }, syntheticId(300));
    const identity = nativePersonIdentity(name, options);
    await insertItem(db, { Type: 'Person', Name: name, Id: identity.Id, Path: identity.Path });
    for (let index = 0; index < 128; index++) {
      await insertItem(db, { Type: 'Person', Name: name }, syntheticId(1000 + index));
    }
    const peopleId = syntheticId(400);
    await db.insert('Peoples', { ...empty('Peoples'), Id: peopleId, Name: name, PersonType: 'Actor' });
    await db.insert('PeopleBaseItemMap', { ...empty('PeopleBaseItemMap'),
      ItemId: movieId, PeopleId: peopleId, ListOrder: 0, Role: 'Lead' });

    await library.store.run(async session => {
      const movieRows = await session.rows('BaseItems', { where: { Id: movieId } });
      const state = await library.load(session, null, { baseRows: movieRows, includeUserData: false });
      const hydrated: string[] = [];
      const baseItemsTableId = Number((await session.client.query({
        text: 'SELECT $1::regclass::oid AS "oid"',
        values: [`${quoteIdentifier(schema)}."BaseItems"`],
      })).rows[0].oid);
      const query = session.client.query;
      session.client.query = async <Row extends object>(...args: PostgresQueryArguments) => {
        const result = await query<Row>(...args);
        const fields = result.command === 'SELECT'
          ? result.fields.filter(field => field.tableID === baseItemsTableId) : [];
        const idField = fields.find(field => field.name === 'Id');
        if (idField && fields.some(field => field.name === 'Data')) {
          hydrated.push(...(result.rows as Array<{ [x: string]: unknown; }>).map((row: { [x: string]: unknown; }) => decodeNativeTextBytes(row[idField.name])));
        }
        return result;
      };
      try {
        const dto = await projectItem(state.byId.get(idKey(movieId))!, state, null,
          dtoOptions({ fields: ['People'], enableuserdata: false }), options);
        assert.deepEqual((dto.People as Array<Record<string, unknown>>).map((person) => person.Id), [identity.Id.replaceAll('-', '').toLowerCase()]);
        assert.ok(hydrated.length > 0, 'The actual person row crosses the PostgreSQL driver boundary.');
        assert.deepEqual([...new Set(hydrated)], [identity.Id],
          'Only the path-derived person is hydrated; the other 128 same-name people remain outside the full-row reads.');
      } finally { session.client.query = query; await state.dispose({ session }); }
    });
  } finally {
    await closeLibraryNavigation(library);
    await db.client.query(`DROP SCHEMA ${quoteIdentifier(schema)} CASCADE`);
    await db.client.query(`DROP SCHEMA ${quoteIdentifier(schema + '__mm')} CASCADE`);
    await db.close();
  }
});

test('real PostgreSQL item DTO pages batch every requested relation independently of page size', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const schema = `dto_page_bounds_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const db = await PostgresDatabase.open({
    connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true,
  });
  let library: InstanceType<typeof LibraryService>;
  t.after(async () => {
    db.queryHook = null;
    await closeLibraryNavigation(library);
    await db.client.query(`DROP SCHEMA ${quoteIdentifier(schema)} CASCADE`);
    await db.client.query(`DROP SCHEMA ${quoteIdentifier(schema + '__mm')} CASCADE`);
    await db.close();
  });

  const personName = 'Page Person';
  const personIdentity = nativePersonIdentity(personName, options);
  await insertItem(db, { Type: 'Person', Name: personName, Path: personIdentity.Path }, personIdentity.Id);
  const creditId = syntheticId(850);
  await db.insert('Peoples', { ...empty('Peoples'), Id: creditId, Name: personName, PersonType: 'Actor' });
  const movieIds: Array<string> = [];
  const attachmentName = (index: number) => index % 2 ? `attachment-${index}.bin` : `Résumé-${index}.ttf`;
  for (let index = 0; index < 6; index++) {
    const itemId = await insertItem(db, {
      Type: 'Movie', Name: `Batch movie ${index}`, Path: `C:\\media\\batch-${index}.mkv`,
      Image: { Path: `C:\\metadata\\batch-${index}.jpg`, DateModified: '2026-10-01 00:00:00', Width: 1920, Height: 1080 },
    }, syntheticId(900 + index));
    movieIds.push(itemId);
    await db.insert('PeopleBaseItemMap', { ...empty('PeopleBaseItemMap'), ItemId: itemId,
      PeopleId: creditId, Role: 'Lead', ListOrder: 0 });
    await db.insert('MediaStreamInfos', { ...empty('MediaStreamInfos'), ItemId: itemId,
      StreamIndex: 0, StreamType: 1, Width: 1920, Height: 1080 });
    await db.insert('AttachmentStreamInfos', { ...empty('AttachmentStreamInfos'), ItemId: itemId,
      Index: 0, Filename: attachmentName(index) });
    await db.insert('MediaSegments', { ...empty('MediaSegments'), Id: syntheticId(1000 + index),
      ItemId: itemId });
    await db.insert('TrickplayInfos', { ...empty('TrickplayInfos'), ItemId: itemId, Width: 320 });
    // Imported chapter indices can differ from presentation order.
    await db.insert('Chapters', { ...empty('Chapters'), ItemId: itemId, ChapterIndex: 0,
      Name: 'End', StartPositionTicks: 200000000n, ImagePath: '' });
    await db.insert('Chapters', { ...empty('Chapters'), ItemId: itemId, ChapterIndex: 1,
      Name: 'Start', StartPositionTicks: 0n, ImagePath: 'start.jpg', ImageDateModified: null });
    await db.insert('Chapters', { ...empty('Chapters'), ItemId: itemId, ChapterIndex: 2,
      Name: 'Middle', StartPositionTicks: 100000000n, ImagePath: 'middle.jpg', ImageDateModified: '1970-01-01 00:00:00.1234567' });
    await db.insert('BaseItemMetadataFields', { ...empty('BaseItemMetadataFields'), ItemId: itemId, Id: 0 });
  }
  const folderIds: Array<string> = [];
  for (let index = 0; index < 3; index++) {
    const folderId = await insertItem(db, {
      Type: 'Folder', Name: `Batch folder ${index}`, Path: `C:\\media\\folder-${index}`,
    }, syntheticId(1200 + index));
    folderIds.push(folderId);
    for (let child = 0; child <= index; child++) {
      await insertItem(db, {
        Type: 'Movie', Name: `Folder ${index} child ${child}`, ParentId: folderId,
        Path: `C:\\media\\folder-${index}\\child-${child}.mkv`,
      }, syntheticId(1300 + index * 10 + child));
    }
  }

  const audioIds: string[] = [];
  for (const [index, Type] of ['Audio', 'AudioBook', 'AudioBook'].entries()) {
    const itemId = await insertItem(db, {
      Type, Name: 'Track ' + index, Path: 'C:\\media\\track-' + index + '.m4a',
    }, syntheticId(1400 + index));
    audioIds.push(itemId);
    if (index !== 2) await db.insert('MediaSegments', { ...empty('MediaSegments'), Id: syntheticId(1500 + index),
      ItemId: itemId, Type: 3, StartTicks: 1n, EndTicks: 2n });
  }
  const captured: string[] = [];
  const childCountQueries: Array<string> = [];
  db.queryHook = async <Row extends object>(...args: PostgresQueryArguments) => {
    const result = await db.client.query<Row>(...args);
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
    if (/"(?:BaseItemImageInfos|PeopleBaseItemMap|Peoples|MediaStreamInfos|AttachmentStreamInfos|MediaSegments|TrickplayInfos|Chapters|BaseItemMetadataFields)"/u.test(text)) {
      captured.push(text);
    }
    if (text.includes('/* dto-child-counts */')) childCountQueries.push(text);
    return result;
  };
  library = new LibraryService({fileSystem: testFileSystem,
    store: new DomainStore<PostgresDatabase>(db), serverId: 'dto-page-bounds', programDataPath: options.programDataPath,
    configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true },
  });
  await attachLibraryNavigation(library);
  const result = await library.queryItems({
    Ids: movieIds.join(','), Limit: String(movieIds.length), EnableImages: 'true',
    Fields: 'People,MediaSources,MediaStreams,Chapters,Trickplay,Settings,PrimaryImageAspectRatio',
  });

  assert.equal(result.Items.length, movieIds.length);
  for (const movie of result.Items) {
    const index = movieIds.findIndex(id => idKey(id) === idKey(fixtureValue(movie, 'Id')));
    assert.ok(index >= 0);
    const attachment = fixtureObject(movie, 'MediaSources', 0, 'MediaAttachments', 0);
    assert.equal(attachment.FileName, attachmentName(index));
    assert.equal(Object.hasOwn(attachment, 'Filename'), false);
    assert.equal(Object.hasOwn(attachment, 'ItemId'), false);
    const storedPath = `C:\\media\\batch-${index}.mkv`;
    assert.deepEqual(fixtureRows(movie, 'Chapters').map(row => [row.Name, row.ImageTag]), [
      ['Start', md5Guid(storedPath + '0')], ['Middle', md5Guid(storedPath + '621355968001234567')], ['End', undefined],
    ]);
  }
  assert.equal(captured.filter(text => /FROM "MediaStreamInfos"/u.test(text)).length, 1);
  assert.equal(captured.filter(text => /FROM "AttachmentStreamInfos"/u.test(text)).length, 1);
  assert.equal(captured.filter(text => /FROM "MediaSegments"/u.test(text)).length, 1);
  assert.equal(captured.filter(text => /FROM "TrickplayInfos"/u.test(text)).length, 1);
  assert.equal(captured.filter(text => /FROM "Chapters"/u.test(text)).length, 1);
  assert.equal(captured.filter(text => /FROM "PeopleBaseItemMap"/u.test(text)).length, 1);
  assert.equal(captured.filter(text => /FROM "Peoples"/u.test(text)).length, 1);
  assert.equal(captured.some(text => /"ItemId"\s*=\s*\$\d+/u.test(text)), false,
    'no requested DTO relation may be read once per projected item');

  captured.length = 0;
  const audio = await library.queryItems({ Ids: audioIds.join(','), Fields: 'MediaSources', EnableImages: 'false' });
  assert.equal(audio.Items.length, audioIds.length);
  for (const item of audio.Items) {
    const index = audioIds.findIndex(id => idKey(id) === idKey(fixtureValue(item, 'Id')));
    assert.ok(index >= 0);
    assert.equal(fixtureValue(item, 'MediaSources', 0, 'HasSegments'), index !== 2);
  }
  assert.equal(captured.filter(text => /FROM "MediaSegments"/u.test(text)).length, 1);

  const user = { Id: syntheticId(2000), Configuration: {},
    Policy: { EnableAllFolders: true, BlockedTags: [], AllowedTags: [], BlockUnratedItems: [] } };
  const folders = await library.queryItems({
    Ids: folderIds.join(','), Limit: String(folderIds.length), EnableImages: 'false',
    EnableUserData: 'false', Fields: 'ChildCount', IncludeItemTypes: 'Folder',
  }, { user });
  db.queryHook = null;
  const state = await library.load(db, null, { baseRows: await db.rows('BaseItems', { where: { Id: movieIds[0] } }), includeUserData: false });
  try {
    const entity = state.byId.get(idKey(movieIds[0]))!;
    entity.Path = '/expanded/batch-0.mkv';
    const direct = await projectItem(entity, state, null, dtoOptions({ fields: ['Chapters'], enableimages: false, enableuserdata: false }), options);
    const batched = result.Items.find(row => idKey(fixtureValue(row, 'Id')) === idKey(movieIds[0]));
    assert.deepEqual(direct.Chapters, fixtureValue(batched, 'Chapters'));
    assert.ok(fixtureRows(direct, 'Chapters').every(row => !Object.hasOwn(row, 'ChapterIndex')));
  } finally { await state.dispose({ session: db }); }
  const emby = await library.queryItems({ Ids: movieIds.join(','), Fields: 'Chapters', EnableImages: 'false' }, { embyClient: true });
  assert.equal(emby.Items.length, movieIds.length);
  for (const movie of emby.Items) {
    assert.deepEqual(fixtureRows(movie, 'Chapters').map(row => row.ChapterIndex), [1, 2, 0]);
  }
  assert.deepEqual(folders.Items.map(item => (item as ObservationVariants<typeof item>).ChildCount), [1, 2, 3]);
  assert.equal(childCountQueries.length, 1,
    'one grouped PostgreSQL count must serve every folder on the DTO page');
});
