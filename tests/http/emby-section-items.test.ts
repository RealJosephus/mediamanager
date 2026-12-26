import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { clearFolderChildIds } from '../../src/library/folder-cache.js';
import { nativeGuid, wireGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';
import { requireFixture } from '../helpers/required-fixture.ts';
import { initializeCollectionLibrary } from '../helpers/collection-fixture.ts';
import { createTestRuntime } from '../helpers/runtime.ts';

export const requiredValidationServices = ['postgres'];

interface Section {
  Id?: string;
  SectionType?: string;
  SortBy?: string;
  SortOrder?: string;
  ItemTypes?: string[];
  CustomName: string;
  ParentId?: string;
  ExcludedFolders?: string[];
  Query: Record<string, unknown>;
}
type PositionChange = { Ids: string[]; NewIndex: number } | { SectionType: string; CustomName: string; DisplayMode: string };
interface PositionRecord {
  label: string;
  method: 'GET' | 'POST';
  route: string;
  requestBody?: PositionChange;
  status: number;
  contentType: string | null;
  ids?: string[];
  bodyText?: string;
}
interface Item {
  Id: string;
  ServerId: string;
  Name: string;
  Type: string;
  RunTimeTicks?: number;
  IsFolder: boolean;
  MediaType?: string;
  Path?: string;
  UserData: { Played: boolean; IsFavorite: boolean; PlaybackPositionTicks: number; PlayCount: number };
}
interface Observation {
  label: string;
  method: 'GET' | 'POST';
  route: string;
  requestBody?: Section;
  status: number;
  contentType: string | null;
  bodyJson?: { TotalRecordCount: number; Items: Item[] };
  bodyText?: string;
}
const bytes = await readFile(new URL('./fixtures/emby-home-sections/section-items.json', import.meta.url));
assert.equal(createHash('sha256').update(bytes).digest('hex'), '5b190fac5ad3a93aa58853e2dbac65dffdfa75e257e3f97c5b2a7b50c1abd3ab');
const { source, records }: { source: typeof import('./fixtures/emby-home-sections/section-items.json')['source']; records: Observation[] } =
  JSON.parse(bytes.toString('utf8'));
const { identities } = source;
const newId = () => nativeGuid(randomUUID());

async function seed(database: PostgresDatabase, runtime: Awaited<ReturnType<typeof createTestRuntime>>, root: string, withMovieGenres: boolean) {
  const keys = new Map<string, string>();
  const userRoot = await runtime.libraryScanHost!.getUserRootFolder();
  const base = (Id: string, type: string, Name: string, fields: Parameters<typeof postgresTestRow>[1]) => postgresTestRow('BaseItems', {
    Id, Name, Type: 'MediaBrowser.Controller.Entities.' + type, SortName: Name.toLowerCase(), CleanName: Name.toLowerCase(),
    Data: '{}', PresentationUniqueKey: Id, ...fields,
  });
  const rows = (await database.rows('BaseItems', { where: { Id: userRoot.Id } })).length ? []
    : [base(userRoot.Id, 'UserRootFolder', 'Media Folders', { Path: userRoot.Path, IsFolder: true })];
  const ancestors = [];
  for (const [collection, physical, name, category, items] of [
    ['3', '4', 'controlled-music', 'music', ['5', '6', '7']],
    ['8', '9', 'controlled-secondary-music', 'music', ['10']],
    ['15', '16', 'controlled-filter-movies', 'movies', ['17']],
  ] as const) {
    const { guid, name: library } = identities.libraryNames[collection];
    const libraryId = newId(), folderId = newId();
    keys.set(collection, libraryId).set(guid, libraryId).set(physical, folderId);
    rows.push(base(libraryId, 'CollectionFolder', library, { ParentId: userRoot.Id, IsFolder: true,
      Path: path.join(root, 'program', 'root', 'default', library),
      Data: JSON.stringify({ CollectionType: category, PhysicalFolderIds: [folderId] }) }));
    rows.push(base(folderId, 'Folder', name, { TopParentId: folderId, IsFolder: true, Path: path.join(root, name) }));
    for (const key of items) {
      const id = newId(), title = identities.itemNames[key], movie = category === 'movies';
      keys.set(key, id);
      rows.push(base(id, movie ? 'Movies.Movie' : 'Audio.Audio', title, {
        TopParentId: folderId, ParentId: folderId, IsFolder: false, RunTimeTicks: 10000000n, MediaType: movie ? 'Video' : 'Audio',
        Path: path.join(root, name, title + (movie ? '.mkv' : '.wav')),
        ...key === '6' ? { Genres: identities.selectors.Genres.Name, Tags: 'Sports|Repeat|' + identities.selectors.Tags.Name } : {},
        ...movie ? { Studios: identities.selectors.Studios.Name, ...withMovieGenres ? { Genres: 'Travel|Expedition' } : {} } : {},
      }));
      ancestors.push(postgresTestRow('AncestorIds', { ItemId: id, ParentItemId: folderId }));
    }
  }
  const native = (id: string) => requireFixture(keys.get(id), 'reference identifier ' + id);
  const values = [], mappings = [];
  for (const [group, type, entity, item] of [
    ['Genres', 2, 'Audio.MusicGenre', '6'], ['Studios', 3, 'Studio', '17'], ['Tags', 4, null, '6'],
  ] as const) {
    const { Id, Name } = identities.selectors[group];
    const ItemValueId = newId();
    keys.set(Id, entity ? newId() : ItemValueId);
    if (entity) rows.push(base(native(Id), entity, Name, { IsFolder: false }));
    values.push({ ItemValueId, Type: type, Value: Name, CleanValue: Name.toLowerCase() });
    mappings.push({ ItemValueId, ItemId: native(item) });
  }
  if (withMovieGenres) for (const Name of ['Travel', 'Expedition']) {
    const Id = newId(), ItemValueId = newId();
    keys.set(Name, Id);
    rows.push(base(Id, 'Genre', Name, { IsFolder: false }));
    values.push({ ItemValueId, Type: 2, Value: Name, CleanValue: Name.toLowerCase() });
    mappings.push({ ItemValueId, ItemId: native('17') });
  }
  await database.insertBatch('BaseItems', rows);
  await database.insertBatch('AncestorIds', ancestors);
  await database.insertBatch('ItemValues', values);
  await database.insertBatch('ItemValuesMap', mappings);
  clearFolderChildIds(userRoot);
  runtime.libraryScanHost!.invalidateChildren(userRoot);
  return { native, wire: (id: string) => wireGuid(native(id)) };
}

function itemState({ Id, Name, Type, RunTimeTicks, IsFolder, MediaType, UserData }: Item) {
  const { Played, IsFavorite, PlaybackPositionTicks, PlayCount } = UserData;
  return { Id, Name, Type, RunTimeTicks, IsFolder, MediaType, Played, IsFavorite, PlaybackPositionTicks, PlayCount };
}

async function setup(t: TestContext, { withCollections = false, withMovieGenres = false } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mediamanager-section-items-')));
  const options = { serverId: wireGuid(randomUUID()), networkConfiguration: { BaseUrl: '/media' },
    configuration: { IsStartupWizardCompleted: true }, programDataPath: path.join(root, 'program'), configurationDirectoryPath: path.join(root, 'config') };
  let database = await createPostgresTestDatabase(null, 'section_items');
  let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  t.after(async () => {
    try { await runtime?.close(); } finally {
      try { await dropPostgresTestDatabase(database); } finally {
        assert.equal(path.dirname(root), await realpath(os.tmpdir()));
        assert.ok(path.basename(root).startsWith('mediamanager-section-items-'));
        await rm(root, { recursive: true, force: true });
      }
    }
  });
  runtime = await createTestRuntime({ database, ...options });
  // Creating the first managed collection runs a real top-level scan. Join
  // it before inserting the captured library graph, whose paths are synthetic.
  if (withCollections) await initializeCollectionLibrary(runtime);
  const password = randomUUID();
  const reader = await runtime.users.createUser({ Name: 'Section reader', Password: password });
  const other = await runtime.users.createUser({ Name: 'Section target', Password: password });
  const login = async (user: typeof reader) => (await runtime!.authentication.login({ Username: user.Name, Pw: password },
    { Client: 'Emby Web', Device: 'Controlled browser', DeviceId: user.Id, Version: '1.0' })).AccessToken;
  const readerToken = await login(reader), otherToken = await login(other);
  const { native, wire } = await seed(database, runtime, root, withMovieGenres);
  const policy = requireFixture(await runtime.users.getUser(reader.Id), 'persisted reader').Policy;
  const access = (folders: string[]) => runtime!.users.updatePolicy(reader.Id,
    { ...policy, EnableAllFolders: false, EnabledFolders: folders.map(native) });
  await access(Object.keys(identities.libraryNames));
  await runtime.userData.update(reader.Id, native('6'), { Played: true, IsFavorite: true, PlayCount: 0 });
  const request = async (route: string, token: string, body?: Section | PositionChange | { Ids: (string | null)[]; NewIndex?: number },
    method = body ? 'POST' : 'GET', version?: string) => {
    const port = runtime!.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
    const url = new URL('http://127.0.0.1:' + port + '/media/emby' + route);
    if (body) url.searchParams.set('reqformat', 'json');
    const reply = await fetch(url, { method, body: body && JSON.stringify(body), signal: t.signal,
      headers: { Authorization: 'Emby Client="Emby Web", Token="' + token + '"' + (version ? ', Version="' + version + '"' : ''), Accept: 'application/json',
        'Content-Type': body ? 'text/plain' : 'application/json' } });
    return { status: reply.status, type: reply.headers.get('content-type'), text: await reply.text() };
  };
  const restart = async () => {
    const schema = database.schemaName;
    await runtime!.close();
    runtime = undefined;
    database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema });
    runtime = await createTestRuntime({ database, ...options });
  };
  return { request, options, access, reader, other, readerToken, otherToken, wire, native, restart, get runtime() { return runtime!; } };
}

test('Emby section moves reproduce final positions, selection order, ignored targets and failed writes after restart', {
  timeout: 120000,
}, async t => {
  const fixture = await readFile(new URL('./fixtures/emby-home-sections/positions.json', import.meta.url));
  assert.equal(createHash('sha256').update(fixture).digest('hex'), '98fb59c387c6755c223014e41641d3b480870826b2eb7eea70c6815b15e25896');
  const capture: { source: typeof import('./fixtures/emby-home-sections/positions.json')['source']; records: PositionRecord[] } =
    JSON.parse(fixture.toString('utf8'));
  for (const key of ['referenceUnchanged', 'runtimeUnchanged', 'processesStopped', 'instanceRemoved'] as const) {
    assert.equal(capture.source[key], true);
  }
  assert.equal(capture.records.length, 69);
  const { request, reader, readerToken, restart, wire } = await setup(t);
  let section = '';
  const bind = (id: string) => id === capture.source.sectionId ? section
    : id === capture.source.sectionId.toUpperCase() ? section.toUpperCase() : id;
  for (const { label, method, route, requestBody, status, contentType, ids, bodyText } of capture.records) {
    if (label === 'position-restart') await restart();
    const body = requestBody && 'Ids' in requestBody ? { ...requestBody, Ids: requestBody.Ids.map(bind) } : requestBody;
    const reply = await request(route.replace(capture.source.reader, reader.Id), readerToken, body, method);
    assert.equal(reply.status, status, label + ' ' + reply.text.slice(0, 180));
    assert.equal(reply.type, contentType, label);
    if (!ids) { assert.equal(reply.text, bodyText, label); continue; }
    const layout: Section[] = JSON.parse(reply.text);
    if (label === 'position-initial') {
      section = requireFixture(layout.find(row => row.CustomName === 'Office listening')?.Id, 'section ID');
      assert.match(section, /^[a-f0-9]{32}$/u);
    }
    assert.deepEqual(layout.map(row => row.Id), ids.map(bind), label);
  }
  // Official run 51900757611 also changes the spelling of an existing
  // section in place and looks it up through the old spelling.
  const home = '/Users/' + reader.Id + '/HomeSections';
  const order = async () => {
    const layout: Section[] = JSON.parse((await request(home + '?IsEditMode=true', readerToken)).text);
    return layout.map(row => row.Id);
  };
  const members = async (selector: string) => {
    const response = await request('/Users/' + reader.Id + '/Sections/' + selector + '/Items?Limit=10', readerToken);
    assert.equal(response.status, 200, selector);
    const result: { Items: { Id: string }[] } = JSON.parse(response.text);
    return result.Items.map(item => item.Id).sort();
  };
  const upper = section.toUpperCase();
  assert.deepEqual(await members(upper), []);
  assert.deepEqual(await members('RESUMEAUDIO'), []);
  assert.deepEqual(await members('LATESTMEDIA_' + wire('3').toUpperCase()), ['5', '6', '7'].map(wire).sort());
  assert.equal((await request(home, readerToken, { Id: upper, SectionType: 'items', CustomName: 'Updated listening',
    ItemTypes: ['Audio'], Query: {} })).status, 204);
  assert.deepEqual(await order(), [upper, 'onnow', 'resume', 'resumeaudio', 'smalllibrarytiles', 'latestmediablock']);
  assert.deepEqual(await members(section), ['5', '6', '7', '10'].map(wire).sort());
  assert.equal((await request(home + '/Delete', readerToken, { Ids: ['RESUMEAUDIO', upper] })).status, 204);
  const survivors = ['onnow', 'resume', 'smalllibrarytiles', 'latestmediablock'];
  assert.deepEqual(await order(), survivors);
  assert.equal((await request(home + '/Move', readerToken, { Ids: [null, 'ONNOW'], NewIndex: 0 })).status, 204);
  assert.deepEqual(await order(), survivors);
  assert.equal((await request(home + '/Move', readerToken, { Ids: ['latestmediablock'] })).status, 204);
  assert.deepEqual(await order(), ['latestmediablock', ...survivors.slice(0, 3)]);
});

test('Emby saved choices use selector IDs under the current library policy', { timeout: 180000 }, async t => {
  const { request, options, access, reader, readerToken, wire, native } = await setup(t, { withMovieGenres: true });
  // Official run 51897320495 distinguishes the identity of a label from
  // the identity of the media linking it. Parent access is still mandatory.
  for (const [route, { Id, Name }, type, source] of [
    ['MusicGenres', identities.selectors.Genres, 'MusicGenre', '6'],
    ['Studios', identities.selectors.Studios, 'Studio', '17'],
    ['Tags', identities.selectors.Tags, undefined, '6'],
    ['Genres', { Id: 'Travel', Name: 'Travel' }, 'Genre', '17'],
  ] as const) {
    const find = async (query: string, version = '4.10.1.0') => {
      const result = await request('/' + route + '?UserId=' + reader.Id +
        '&Recursive=true&EnableImages=false&EnableUserData=false&Limit=1&' + query, readerToken, undefined, 'GET', version);
      assert.equal(result.status, 200, route + ' ' + result.text);
      return JSON.parse(result.text);
    };
    const match = { Id: wire(Id), Name, ...type ? { Type: type, ServerId: options.serverId } : {} };
    const expected = { Items: [match], TotalRecordCount: 1 }, empty = { Items: [], TotalRecordCount: 0 };
    assert.deepEqual(await find('Ids=' + wire(Id)), expected, route);
    // Official run 51902682154 resolves the ID by label type as well as by
    // the type of media using that label. Both respect library visibility.
    const media = source === '17' ? 'Movie' : 'Audio', entity = type ?? 'Tag';
    const byId = 'Ids=' + wire(Id) + '&SortBy=SortName&SortOrder=Ascending&EnableTotalRecordCount=true';
    for (const types of [media, entity, media + ',' + entity]) {
      assert.deepEqual(await find(byId + '&IncludeItemTypes=' + types), expected, route + ' by ' + types);
    }
    assert.deepEqual(await find(byId + '&IncludeItemTypes=' + (media === 'Movie' ? 'Audio' : 'Movie')), empty, route);
    assert.deepEqual(await find(byId + '&SearchTerm=Nonexistent'), empty, route);
    assert.deepEqual(await find('Ids=' + native('6')), empty, route);
    assert.deepEqual(await find('Ids=' + wire('6') + ',' + native(Id) + '&IncludeItemTypes=Audio,Movie'), expected, route);
    assert.deepEqual(await find('Ids=' + wire(Id) + '&StartIndex=1'), empty, route);
    // Runs 51908164069, 51908161090 and 51908158485 show that only 4.10
    // interprets both selectors as label IDs.
    const outer = 'OuterIds=' + wire(Id) + '&IncludeItemTypes=' + media;
    const linked = outer + '&Ids=' + native(source);
    const modern = (query: string) => find(query, '4.11.0.28');
    for (const version of ['4.9.1.0', '4.10.1.0', '4.11.0.28', '']) {
      assert.deepEqual(await find(linked, version), version === '4.10.1.0' ? empty : expected, route + ' source ' + version);
      assert.deepEqual(await find(byId, version), version === '4.10.1.0' ? expected : empty, route + ' label ' + version);
      assert.deepEqual(await find('OuterIds=0&IncludeItemTypes=' + media, version),
        await find('IncludeItemTypes=' + media, version), route + ' zero ' + version);
      assert.deepEqual(await find('OuterIds=' + wire(Id) + '&IncludeItemTypes=' + entity, version), expected);
      assert.deepEqual(await find(outer, version), expected, route + ' saved ' + version);
      assert.deepEqual(await find('OuterIds=' + native(source), version), empty, route + ' unrelated ' + version);
      assert.deepEqual(await find(outer + '&SearchTerm=Nonexistent', version), empty, route + ' search ' + version);
      assert.deepEqual(await find(outer + '&StartIndex=1', version), empty, route + ' page ' + version);
      if (route === 'Genres') {
        // Runs 51908161090 and 51908158485 show why restoring a selection
        // cannot simply give precedence to one of the two label lists.
        const distinct = outer + '&Ids=' + wire('Expedition');
        const overlapping = distinct + ',' + native(Id);
        assert.deepEqual(await find(distinct, version), empty);
        assert.deepEqual(await find(overlapping, version), version === '4.10.1.0' ? expected : empty);
        assert.deepEqual(await find(outer.replace(wire(Id), wire(Id) + ',' + wire('Expedition')) +
          '&StartIndex=1&SortBy=SortName&SortOrder=Ascending', version), { Items: [match], TotalRecordCount: 2 });
      }
    }
    assert.deepEqual(await find(linked), empty, route + ' legacy Ids');
    assert.deepEqual(await find('OuterIds=' + wire('5') + '&Ids=' + wire(Id)), empty, route + ' disjoint');
    assert.deepEqual(await find(outer + '&Ids=' + wire('5') + ',' + native(Id)), expected, route + ' intersection');
    assert.deepEqual(await find(outer + '&Ids=' + wire(Id)), expected);
    assert.deepEqual(await modern(linked), expected, route + ' source and label');
    assert.deepEqual(await modern(outer + '&Ids=' + wire('5')), empty);
    assert.deepEqual(await modern(outer + '&Ids=' + wire(Id)), empty);
    assert.deepEqual(await modern(byId), empty);
    assert.deepEqual(await modern(linked + '&ParentId=' + wire(source === '17' ? '3' : '15')), empty);
    await access([source === '17' ? '3' : '15']);
    assert.deepEqual(await find('Ids=' + wire(Id)), empty, route + ' with library access revoked');
    assert.deepEqual(await find(byId + '&IncludeItemTypes=' + entity), empty, route + ' type with access revoked');
    assert.deepEqual(await find(outer), empty, route + ' saved with access revoked');
    assert.deepEqual(await modern(linked), empty, route + ' source with access revoked');
    await access(Object.keys(identities.libraryNames));
    assert.deepEqual(await find('Ids=' + wire(Id)), expected, route + ' with library access restored');
    assert.deepEqual(await modern(linked), expected, route + ' source with access restored');
  }
});

test('Emby linked sections preserve membership, occurrence IDs and paging across sorting and restart', { timeout: 180000 }, async t => {
  const { runtime, request, restart, reader, readerToken, other, otherToken, wire } = await setup(t, { withCollections: true });
  const user = requireFixture(await runtime.users.getUser(reader.Id), 'reader');
  await runtime.users.updatePolicy(reader.Id, { ...user.Policy, EnableAllFolders: true });
  const administrator = (await runtime.apiKeys.create('Controlled section library')).AccessToken;
  const create = async (path: string, token: string) => {
    const response = await request(path, token, undefined, 'POST');
    assert.equal(response.status, 200, path + ' ' + response.text);
    const id: string = JSON.parse(response.text).Id;
    assert.match(id, /^[a-f0-9]{32}$/u);
    return id;
  };
  const tracks = ['6', '7', '5'].map(wire);
  const playlist = await create('/Playlists?Name=Ordered%20listening&UserId=' + reader.Id + '&Ids=' + tracks.join(','), readerToken);
  const boxset = await create('/Collections?Name=Controlled%20cinema&Ids=' + wire('17'), administrator);
  const saved = await request('/Playlists/' + playlist, readerToken);
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(JSON.parse(saved.text), { Shares: [], OpenAccess: false, ItemIds: tracks });
  const home = '/Users/' + reader.Id + '/HomeSections';
  const title = 'Linked section';
  let section: string | undefined;
  const save = async (SectionType: string, fields: Partial<Section> = {}) => {
    const response = await request(home, readerToken, { Id: section, SectionType, CustomName: title, Query: {}, ...fields });
    assert.equal(response.status, 204, response.text);
    if (!section) {
      const layout: Section[] = JSON.parse((await request(home + '?IsEditMode=true', readerToken)).text);
      section = requireFixture(layout.find(row => row.CustomName === title)?.Id, title);
    }
  };
  type Entry = { Name: string; Id: string; PlaylistItemId?: string; ListItemEntryId?: string };
  const members = async (path: string) => {
    const result = await request(path, readerToken);
    assert.equal(result.status, 200, path + ' ' + result.text);
    const data: { Items: Entry[]; TotalRecordCount: number } = JSON.parse(result.text);
    return data.Items.map(({ Id, PlaylistItemId, ListItemEntryId }) => ({ Id, PlaylistItemId, ListItemEntryId }));
  };
  const read = async (suffix = 'Limit=10') => {
    const result = await request('/Users/' + reader.Id + '/Sections/' + section + '/Items?' + suffix, readerToken);
    assert.equal(result.status, 200, result.text);
    const data: { Items: Entry[]; TotalRecordCount: number } = JSON.parse(result.text);
    assert.deepEqual(Object.keys(data).sort(), ['Items', 'TotalRecordCount']);
    return data;
  };
  // Match the linked and directory pages in reference run 51897320495.
  for (const [kind, directory, parent, ids] of [
    ['playlist', 'playlists', playlist, tracks], ['boxset', 'collections', boxset, [wire('17')]],
  ] as const) {
    await save(kind, { ParentId: parent });
    const whole = await read();
    if (kind === 'playlist') {
      const standard = await members('/Playlists/' + parent + '/Items?UserId=' + reader.Id);
      const direct = await members('/Users/' + reader.Id + '/Items?ParentId=' + parent + '&Recursive=false&CollapseBoxSetItems=false');
      const linked = whole.Items.map(({ Id, PlaylistItemId, ListItemEntryId }) => ({ Id, PlaylistItemId, ListItemEntryId }));
      assert.deepEqual({ standard: standard.map(row => row.Id), direct: direct.map(row => row.Id),
        linked: linked.map(row => row.Id) }, { standard: tracks, direct: tracks, linked: tracks });
      assert.deepEqual(standard, direct);
      assert.deepEqual(linked, direct);
    }
    assert.equal(whole.TotalRecordCount, ids.length, kind);
    assert.deepEqual(whole.Items.map(item => item.Id), ids, kind);
    const handles = new Map(whole.Items.map(item => [item.Id, item.PlaylistItemId]));
    if (kind === 'playlist') {
      assert.equal(new Set(handles.values()).size, 3);
      for (const item of whole.Items) assert.ok(item.PlaylistItemId && item.PlaylistItemId === item.ListItemEntryId);
    }
    for (const SortOrder of ['Ascending', 'Descending']) {
      await save(kind, { ParentId: parent, SortBy: 'SortName', SortOrder });
      const ordered = SortOrder === 'Ascending' ? ids : [...ids].reverse();
      const items = (await read()).Items;
      assert.deepEqual(items.map(item => item.Id), ordered, kind + ' ' + SortOrder);
      for (const item of items) assert.equal(item.PlaylistItemId, handles.get(item.Id));
      const second = await read('StartIndex=1&Limit=1');
      assert.equal(second.TotalRecordCount, ids.length > 1 ? ids.length : 0);
      assert.deepEqual(second.Items, items.slice(1, 2));
    }
    await save(kind);
    const invalid = await request('/Users/' + reader.Id + '/Sections/' + section + '/Items', readerToken);
    assert.deepEqual(invalid, { status: 500, type: 'text/plain', text: 'Unrecognized Guid format.' });
    await save(directory);
    const category = await read();
    assert.equal(category.TotalRecordCount, 1, directory);
    assert.deepEqual(category.Items.map(item => item.Id), [parent], directory);
    assert.deepEqual(await read('StartIndex=1&Limit=1'), { Items: [], TotalRecordCount: 0 });
  }
  // A second user storing the same parent ID does not acquire membership.
  const otherHome = '/Users/' + other.Id + '/HomeSections';
  const copied = await request(otherHome, otherToken, { SectionType: 'playlist', CustomName: title, ParentId: playlist, Query: {} });
  assert.equal(copied.status, 204);
  const layout: Section[] = JSON.parse((await request(otherHome + '?IsEditMode=true', otherToken)).text);
  const privateSection = requireFixture(layout.find(row => row.CustomName === title)?.Id, 'private section');
  const denied = await request('/Users/' + other.Id + '/Sections/' + privateSection + '/Items', otherToken);
  assert.equal(denied.status, 200);
  assert.deepEqual(JSON.parse(denied.text), { Items: [], TotalRecordCount: 0 });
  for (const ParentId of [boxset, wire('3'), wire('6'), wireGuid(randomUUID())]) {
    await save('playlist', { ParentId });
    assert.deepEqual(await read(), { Items: [], TotalRecordCount: 0 });
  }
  await save('playlist', { ParentId: playlist });
  await restart();
  assert.deepEqual((await read()).Items.map(item => item.Id), tracks);
  for (const type of ['MusicArtist', 'MusicAlbum', 'MusicVideo', 'Episode', 'Book', 'Series', 'AudioBook', 'Photo', 'FutureKind']) {
    await save('items', { ItemTypes: ['Movie', type] });
    const expected = ['MusicArtist', 'MusicAlbum', 'AudioBook'].includes(type) ? [] : [wire('17')];
    assert.deepEqual((await read()).Items.map(item => item.Id), expected, type);
  }
});

test('Emby custom sections replay the recorded saved queries, account scope, random pages and cold restart', {
  timeout: 120000,
}, async t => {
  for (const key of ['referenceUnchanged', 'runtimeUnchanged', 'processesStopped', 'instanceRemoved'] as const) assert.equal(source[key], true);
  assert.equal(records.filter(row => row.method === 'GET').length, 58);
  assert.equal(records.filter(row => row.method === 'POST').length, 47);
  const { request, options, access, reader, other, readerToken, otherToken, wire, restart } = await setup(t);
  let section = '';
  const bind = (value: Section) => {
    const body = structuredClone(value);
    if (body.Id) { assert.equal(body.Id, identities.sectionId); assert.ok(section); body.Id = section; }
    if (body.ParentId) body.ParentId = wire(body.ParentId);
    if (body.ExcludedFolders) body.ExcludedFolders = body.ExcludedFolders.map(wire);
    for (const key of ['GenreIds', 'TagIds', 'StudioIds']) {
      const field = body.Query[key];
      if (Array.isArray(field)) body.Query[key] = field.map(wire);
    }
    return body;
  };
  const full = requireFixture(records.find(row => row.label === 'section-items-random')?.bodyJson, 'random membership');
  let shuffled: string[] = [];
  for (const record of records) {
    const { label } = record;
    if (label === 'section-items-primary-access-only') await access(['3']);
    if (label === 'section-items-after-restart') await restart();
    const route = record.route.replace(identities.reader, reader.Id).replace(identities.other, other.Id).replace(identities.sectionId, section);
    const result = await request(route, label === 'section-items-target-own' ? otherToken : readerToken,
      record.method === 'POST' ? bind(requireFixture(record.requestBody, label)) : undefined);
    assert.equal(result.status, record.status, label + ' ' + result.text.slice(0, 180));
    assert.equal(result.type, record.contentType, label);
    if (label === 'section-create') {
      const edit = await request(route + '?IsEditMode=true', readerToken);
      assert.equal(edit.status, 200);
      const matching = (JSON.parse(edit.text) as Section[]).filter(row => row.CustomName === record.requestBody?.CustomName);
      assert.equal(matching.length, 1);
      section = requireFixture(matching[0].Id, 'assigned section id');
      assert.match(section, /^[a-f0-9]{32}$/u);
    }
    if (!record.bodyJson) { assert.equal(result.text, record.bodyText, label); continue; }
    const actual: typeof record.bodyJson = JSON.parse(result.text);
    assert.deepEqual(Object.keys(actual).sort(), ['Items', 'TotalRecordCount'], label);
    assert.equal(actual.TotalRecordCount, record.bodyJson.TotalRecordCount,
      label + ' ' + actual.Items.map(item => item.Type + '/' + item.Name).join(', '));
    const order = actual.Items.map(item => item.Id);
    const random = label.startsWith('section-items-random');
    if (random) {
      // The reference uses numeric IDs. Compare membership and the complete
      // page sequence for its seed within each installation.
      if (label === 'section-items-random') shuffled = order;
      if (label.endsWith('-first')) assert.deepEqual(order, shuffled.slice(0, 2), label);
      else if (label.endsWith('-last')) assert.deepEqual(order, shuffled.slice(2), label);
      else if (label.endsWith('-repeat')) assert.deepEqual(order, shuffled, label);
      else assert.deepEqual([...order].sort(), full.Items.map(item => wire(item.Id)).sort(), label);
    }
    const expected = random ? order.map(id => requireFixture(full.Items.find(item => wire(item.Id) === id), label)) : record.bodyJson.Items;
    assert.deepEqual(actual.Items.map(itemState), expected.map(item => itemState({ ...item, Id: wire(item.Id) })), label);
    for (const item of actual.Items) {
      assert.equal(item.ServerId, options.serverId, label);
      assert.equal(item.Path, undefined, label);
    }
    if (label === 'section-items-excluded-with-restricted-access') await access(Object.keys(identities.libraryNames));
  }
});
