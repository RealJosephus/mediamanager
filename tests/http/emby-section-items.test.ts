import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { clearFolderChildIds } from '../../src/library/folder-cache.js';
import { nativeGuid, wireGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';
import { requireFixture } from '../helpers/required-fixture.ts';
import { createTestRuntime } from '../helpers/runtime.ts';

export const requiredValidationServices = ['postgres'];

interface Section {
  Id?: string;
  CustomName: string;
  ParentId?: string;
  ExcludedFolders?: string[];
  Query: Record<string, unknown>;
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

async function seed(database: PostgresDatabase, runtime: Awaited<ReturnType<typeof createTestRuntime>>, root: string) {
  const keys = new Map<string, string>();
  const userRoot = await runtime.libraryScanHost!.getUserRootFolder();
  const base = (Id: string, type: string, Name: string, fields: Parameters<typeof postgresTestRow>[1]) => postgresTestRow('BaseItems', {
    Id, Name, Type: 'MediaBrowser.Controller.Entities.' + type, SortName: Name.toLowerCase(), CleanName: Name.toLowerCase(),
    Data: '{}', PresentationUniqueKey: Id, ...fields,
  });
  const rows = [base(userRoot.Id, 'UserRootFolder', 'Media Folders', { Path: userRoot.Path, IsFolder: true })];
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
        ...movie ? { Studios: identities.selectors.Studios.Name } : {},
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

test('Emby custom sections replay the recorded saved queries, account scope, random pages and cold restart', {
  timeout: 120000,
}, async t => {
  for (const key of ['referenceUnchanged', 'runtimeUnchanged', 'processesStopped', 'instanceRemoved'] as const) assert.equal(source[key], true);
  assert.equal(records.filter(row => row.method === 'GET').length, 58);
  assert.equal(records.filter(row => row.method === 'POST').length, 47);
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
  const password = randomUUID();
  const reader = await runtime.users.createUser({ Name: 'Section reader', Password: password });
  const other = await runtime.users.createUser({ Name: 'Section target', Password: password });
  const login = async (user: typeof reader) => (await runtime!.authentication.login({ Username: user.Name, Pw: password },
    { Client: 'Emby Web', Device: 'Controlled browser', DeviceId: user.Id, Version: '1.0' })).AccessToken;
  const readerToken = await login(reader), otherToken = await login(other);
  const { native, wire } = await seed(database, runtime, root);
  const policy = requireFixture(await runtime.users.getUser(reader.Id), 'persisted reader').Policy;
  const access = (folders: string[]) => runtime!.users.updatePolicy(reader.Id,
    { ...policy, EnableAllFolders: false, EnabledFolders: folders.map(native) });
  await access(Object.keys(identities.libraryNames));
  await runtime.userData.update(reader.Id, native('6'), { Played: true, IsFavorite: true, PlayCount: 0 });
  const request = async (route: string, token: string, body?: Section) => {
    const port = runtime!.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
    const url = new URL('http://127.0.0.1:' + port + '/media/emby' + route);
    if (body) url.searchParams.set('reqformat', 'json');
    const reply = await fetch(url, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { Authorization: 'Emby Client="Emby Web", Token="' + token + '"', Accept: 'application/json', 'Content-Type': 'text/plain' } });
    return { status: reply.status, type: reply.headers.get('content-type'), text: await reply.text() };
  };
  // Official run 51897320495 distinguishes the identity of a label from
  // the identity of the media linking it. Parent access is still mandatory.
  for (const [route, group, type] of [
    ['MusicGenres', 'Genres', 'MusicGenre'], ['Studios', 'Studios', 'Studio'], ['Tags', 'Tags', undefined],
  ] as const) {
    const { Id, Name } = identities.selectors[group];
    const find = async (query: string) => {
      const result = await request('/' + route + '?UserId=' + reader.Id +
        '&Recursive=true&EnableImages=false&EnableUserData=false&Limit=1&' + query, readerToken);
      assert.equal(result.status, 200, route + ' ' + result.text);
      return JSON.parse(result.text);
    };
    const match = { Id: wire(Id), Name, ...type ? { Type: type, ServerId: options.serverId } : {} };
    const expected = { Items: [match], TotalRecordCount: 1 }, empty = { Items: [], TotalRecordCount: 0 };
    assert.deepEqual(await find('Ids=' + wire(Id)), expected, route);
    assert.deepEqual(await find('Ids=' + native('6')), empty, route);
    assert.deepEqual(await find('Ids=' + wire('6') + ',' + native(Id) + '&IncludeItemTypes=Audio,Movie'), expected, route);
    assert.deepEqual(await find('Ids=' + wire(Id) + '&StartIndex=1'), empty, route);
    await access([group === 'Studios' ? '3' : '15']);
    assert.deepEqual(await find('Ids=' + wire(Id)), empty, route + ' with library access revoked');
    await access(Object.keys(identities.libraryNames));
    assert.deepEqual(await find('Ids=' + wire(Id)), expected, route + ' with library access restored');
  }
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
    if (label === 'section-items-after-restart') {
      const schema = database.schemaName;
      await runtime.close();
      runtime = undefined;
      database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema });
      runtime = await createTestRuntime({ database, ...options });
    }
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
    assert.equal(actual.TotalRecordCount, record.bodyJson.TotalRecordCount, label);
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
