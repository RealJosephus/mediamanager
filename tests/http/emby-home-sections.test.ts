import { fixtureObject, requireFixture, fixtureValue } from '../helpers/required-fixture.ts';
import { observationVariants } from '../helpers/observation-variants.ts';

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createTestRuntime } from '../helpers/runtime.ts';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { nativeGuid, wireGuid } from '../../src/users/native.js';
import { homeSectionClient, homeSectionItemId } from '../../src/users/emby-home-sections.js';
import { clearFolderChildIds } from '../../src/library/folder-cache.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';

const bytes = await readFile(new URL('./fixtures/emby-home-sections/reference.json', import.meta.url));
assert.equal(createHash('sha256').update(bytes).digest('hex'), '9bed7cf2aa454f937139617c8ad630e8ccff2c6cd43e311840f37dc0c135efbd');
const reference: typeof import('./fixtures/emby-home-sections/reference.json') = JSON.parse(bytes.toString('utf8'));
const modelBytes = await readFile(new URL('./fixtures/emby-home-sections/model.json', import.meta.url));
assert.equal(createHash('sha256').update(modelBytes).digest('hex'), '0b677f39e52eed17a9b5b434478fbd8a286e36a850048b26fe8a625eaa02ef87');
const model: typeof import('./fixtures/emby-home-sections/model.json') = JSON.parse(modelBytes.toString('utf8')), native = (label: string) => [...reference.records, ...model.records].find(record => record.label === label);
const sectionFields = ['Name', 'CustomName', 'Subtitle', 'Id', 'SectionType', 'CollectionType', 'DisplayMode', 'Monitor',
  'ItemTypes', 'ExcludedFolders', 'CardSizeOffset', 'ScrollDirection', 'ViewType', 'ImageType', 'SortBy', 'SortOrder',
  'IncludeNextUpInResume', 'Query', 'PremiumFeature', 'PremiumMessage', 'RefreshInterval', 'ParentId', 'TextInfo'];
const layout = (sections: object[]) => sections.map((section) => ({ ...Object.fromEntries(sectionFields.filter(key => Object.hasOwn(section, key)).map(key => [key, (section as Record<string, unknown>)[key]] as const)),
  ...((fixtureValue(section, "ParentItem") && { ParentItem: Object.fromEntries(['Id', 'Name', 'Type', 'CollectionType'].map(key => [key, (fixtureValue(section, "ParentItem") as Record<string, unknown>)[key]] as const)) }) as object) }));
const bound = (value: string, identities: { get: (arg: string) => unknown }) => identities.get(value) ?? value;
const sectionId = (value: string, identities: { items: { get: (arg: string) => unknown; }; sections: { get: (arg: string) => unknown; }; }) => typeof value === 'string' && value.startsWith('latestmedia_')
  ? 'latestmedia_' + bound(value.slice(12), identities.items) : bound(value, identities.sections);
function rebindSection<Value>(section: Value, identities: { users: Map<string, string>; items: Map<string, string>; sections: Map<string, string> }) {
  const result = structuredClone(section);
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const fields: Record<string, unknown> = fixtureObject(result);
  if (Object.hasOwn(result, 'Id')) fields.Id = sectionId((fixtureValue(result, "Id") as string), identities);
  if (Object.hasOwn(result, 'UserId')) fields.UserId = bound((fixtureValue(result, "UserId") as string), identities.users);
  if (Object.hasOwn(result, 'ParentId')) fields.ParentId = bound((fixtureValue(result, "ParentId") as string), identities.items);
  if (Array.isArray(fixtureValue(result, "ExcludedFolders"))) fields.ExcludedFolders = (fixtureValue(result, "ExcludedFolders") as unknown[]).map((value) => bound((value as string), identities.items));
  if (fixtureValue(result, "ParentItem") && Object.hasOwn((fixtureValue(result, "ParentItem") as Record<string, unknown>), 'Id')) (fixtureValue(result, "ParentItem") as { Id: unknown }).Id = bound((fixtureValue(result, "ParentItem", "Id") as string), identities.items);
  // This fixture binds no Studio/Tag/Genre identities in Query. Filter values,
  // TextInfo, names and unknown content remain literal, even when GUID-shaped.
  return result;
}
const rebindRoute = (route: string, identities: { users: Map<string, string>; items: Map<string, string>; sections: Map<string, string> }) =>
  route.replace(/^\/Users\/([^/?]+)/u, (_, userId) => '/Users/' + bound(userId, identities.users))
    .replace(/^(\/Users\/[^/?]+\/Sections\/)([^/?]+)(?=\/Items(?:\?|$))/u, (_, path, id) => path + sectionId(id, identities));
function rebindRequest(record: { route: string; requestBody?: unknown }, identities: { users: Map<string, string>; items: Map<string, string>; sections: Map<string, string>; }) {
  const route = record.route.split('?')[0], body = structuredClone(record.requestBody);
  if (/\/HomeSections$/u.test(route)) return rebindSection(body, identities);
  if (body && /\/HomeSections\/(?:Move|Delete)$/u.test(route) && Array.isArray(fixtureValue(body, "Ids"))) {
    (body as { Ids: {}[] }).Ids = ((fixtureValue(body, "Ids") as unknown[]) as Array<string>).map((value: string) => sectionId(value, identities));
  }
  if (body && /\/CopyData$/u.test(route) && Array.isArray(fixtureValue(body, "ToUserIds"))) (body as { ToUserIds: {}[] }).ToUserIds = ((fixtureValue(body, "ToUserIds") as unknown[]) as Array<string>).map((value: string) => bound(value, identities.users));
  return body;
}
function compareLayoutResponse(result: { status: number; type: string | null; body: object[]; text?: unknown }, expected: { status?: number; contentType: string | null; bodyJson?: unknown; bodyText?: string }, identities: { users: Map<string, string>; items: Map<string, string>; sections: Map<string, string>; }, label?: string | Error | undefined) {
  assert.equal(result.status, expected.status, label);
  assert.equal(result.type?.trim(), expected.contentType?.trim(), label);
  if (Array.isArray(expected.bodyJson)) assert.deepEqual(layout(result.body), layout((expected.bodyJson.map((section: unknown) => rebindSection(section, identities)) as object[])), label);
  else assert.equal(result.text, expected.bodyText, label);
}

test('Emby home layout identity bindings retain opaque text, request roles and Content-Type parameters', () => {
  const reader = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', currentReader = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const generated = 'dddddddddddddddddddddddddddddddd', currentGenerated = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  const library = 'cccccccccccccccccccccccccccccccc';
  const identities = { users: new Map([[reader, currentReader]] satisfies [unknown, unknown][]), items: new Map([['3', library]] satisfies [unknown, unknown][]), sections: new Map([[generated, currentGenerated]] satisfies [unknown, unknown][]) };
  const initialSection = { Id: generated, UserId: reader, ParentId: '3', ExcludedFolders: ['3', reader],
    ParentItem: { Id: '3', Name: '3', Type: 'CollectionFolder', CollectionType: 'music', Unknown: { Id: reader } },
    Name: reader, CustomName: '3', Subtitle: 'latestmedia_3', Monitor: [generated],
    TextInfo: { Id: generated, Text: '3', Name: reader, Unknown: { ParentId: '3' } },
    Query: { StudioIds: [reader], CollectionTypes: ['3'], Unknown: { Id: generated, UserId: reader } },
    Unknown: { Id: generated, UserId: reader, ParentId: '3' } };
  const section: typeof initialSection & { [key: string]: unknown } = initialSection;
  const original = structuredClone(section), actual = rebindSection(section, identities);
  assert.deepEqual({ Id: actual.Id, UserId: actual.UserId, ParentId: actual.ParentId, ExcludedFolders: actual.ExcludedFolders, ParentItemId: actual.ParentItem!.Id },
    { Id: currentGenerated, UserId: currentReader, ParentId: library, ExcludedFolders: [library, reader], ParentItemId: library });
  for (const key of ['Name', 'CustomName', 'Subtitle', 'Monitor', 'TextInfo', 'Query', 'Unknown']) assert.deepEqual(actual[key], section[key]);
  assert.deepEqual(actual.ParentItem!.Unknown, section.ParentItem.Unknown);
  assert.equal(rebindSection({ Id: 'latestmedia_3' }, identities).Id, 'latestmedia_' + library);
  assert.deepEqual(section, original);
  const expected = { status: 200, contentType: 'application/json; charset=utf-8; profile="urn:Emby:Profile"', bodyJson: [section] };
  const response = { status: 200, type: expected.contentType, body: [actual] };
  compareLayoutResponse(response, expected, identities);
  for (const change of [(value: { CustomName: string; }) => { value.CustomName = library; }, (value: { Name: string }) => { value.Name = currentReader; },
    (value: { TextInfo: { Text: string } }) => { value.TextInfo.Text = library; }, (value: { TextInfo: { Id: string } }) => { value.TextInfo.Id = currentGenerated; },
    (value: { Query: { CollectionTypes: string[] } }) => { value.Query.CollectionTypes = [library]; }, (value: { Query: { Unknown: { Id: string } } }) => { value.Query.Unknown.Id = currentGenerated; }]) {
    const changed = structuredClone(response); change(changed.body[0]);
    assert.throws(() => compareLayoutResponse(changed, expected, identities), assert.AssertionError);
  }
  for (const type of ['application/json', 'application/json; charset=ascii; profile="urn:Emby:Profile"',
    'application/json; charset=utf-8; profile="urn:emby:profile"']) {
    assert.throws(() => compareLayoutResponse({ ...response, type }, expected, identities), assert.AssertionError);
  }
  const record = { route: '/Users/' + reader + '/HomeSections', requestBody: section };
  assert.deepEqual(rebindRequest(record, identities), actual);
  assert.equal(rebindRoute(record.route + '?CustomName=' + reader, identities), '/Users/' + currentReader + '/HomeSections?CustomName=' + reader);
  assert.equal(rebindRoute('/Users/' + reader + '/Sections/' + generated + '/Items?Name=' + generated, identities),
    '/Users/' + currentReader + '/Sections/' + currentGenerated + '/Items?Name=' + generated);
  assert.deepEqual(rebindRequest({ route: record.route + '/Move', requestBody: { Ids: [generated], NewIndex: 3, CustomName: reader } }, identities),
    { Ids: [currentGenerated], NewIndex: 3, CustomName: reader });
  assert.deepEqual(rebindRequest({ route: '/Users/' + reader + '/CopyData', requestBody: { ToUserIds: [reader], CopyOptions: ['3'], Unknown: generated } }, identities),
    { ToUserIds: [currentReader], CopyOptions: ['3'], Unknown: generated });
  assert.deepEqual(record.requestBody, original);
});

test('Emby home section layouts preserve scoped edits, generated identities, display modes, copies and restart', {
  skip: !postgresTestConnectionString, timeout: 60000,
}, async t => {
  for (const source of [reference.source, model.source]) for (const key of (['referenceUnchanged', 'runtimeUnchanged', 'processesStopped', 'instanceRemoved'] as const)) assert.equal(source[key], true);
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mediamanager-home-sections-')));
  const options = { serverId: randomUUID().replaceAll('-', ''), networkConfiguration: { BaseUrl: '/media' }, configuration: { IsStartupWizardCompleted: true },
    programDataPath: path.join(root, 'program'), configurationDirectoryPath: path.join(root, 'config') };
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | Awaited<ReturnType<typeof PostgresDatabase.open>>, runtime: Awaited<ReturnType<typeof createTestRuntime>> | null;
  const open = async () => { runtime = await createTestRuntime({ database, ...options }); };
  t.after(async () => {
    const failures = [];
    for (const operation of [() => runtime?.close(), () => dropPostgresTestDatabase(database), async () => {
      assert.equal(path.dirname(root), await realpath(os.tmpdir()));
      assert.ok(path.basename(root).startsWith('mediamanager-home-sections-'));
      await rm(root, { recursive: true, force: true });
    }]) try { await operation(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Home section cleanup failed.');
  });
  database = await createPostgresTestDatabase(null, 'emby_home'); await open();
  const password = randomUUID(), source = await runtime!.users.createUser({ Name: 'Controlled reader', Password: password });
  const target = await runtime!.users.createUser({ Name: 'Controlled target', Password: password });
  const login = async (user: { Name: unknown; Id: unknown }) => (await runtime!.authentication.login({ Username: user.Name, Pw: password }, {
    Client: 'Emby Web', Device: 'Controlled browser', DeviceId: user.Id, Version: '1.0',
  })).AccessToken;
  const sourceToken = await login(source), targetToken = await login(target), adminToken = (await runtime!.apiKeys.create('Home layouts')).AccessToken;
  const userRoot = await runtime!.libraryScanHost!.getUserRootFolder();
  const initialIds = { root: userRoot.Id,
    ...Object.fromEntries(['collection', 'folder'].map(key => [key, nativeGuid(randomUUID())] as const)) };
  const ids: typeof initialIds & { collection?: unknown; folder?: unknown } = initialIds;
  const tracks = ['A', 'B', 'C'].map(letter => ({ Id: nativeGuid(randomUUID()), Name: 'Controlled audio ' + letter }));
  await database.insertBatch('BaseItems', [
    postgresTestRow('BaseItems', { Id: ids.root, Type: 'MediaBrowser.Controller.Entities.UserRootFolder', Name: 'Media Folders', Path: userRoot.Path, IsFolder: true, Data: '{}', PresentationUniqueKey: ids.root }),
    postgresTestRow('BaseItems', { Id: ids.collection, Type: 'MediaBrowser.Controller.Entities.CollectionFolder', Name: 'Controlled music', IsFolder: true,
      ParentId: ids.root, Path: path.join(options.programDataPath, 'root', 'default', 'Controlled music'), PresentationUniqueKey: ids.collection,
      Data: JSON.stringify({ CollectionType: 'music', PhysicalFolderIds: [ids.folder] }) }),
    postgresTestRow('BaseItems', { Id: ids.folder, Type: 'MediaBrowser.Controller.Entities.Folder', Name: 'Audio files', IsFolder: true,
      TopParentId: ids.folder, Data: '{}', PresentationUniqueKey: ids.folder }),
    ...tracks.map(({ Id, Name }, index) => postgresTestRow('BaseItems', { Id, Name, Type: 'MediaBrowser.Controller.Entities.Audio.Audio',
      ParentId: ids.folder, TopParentId: ids.folder, SortName: Name.toLowerCase(), CleanName: Name.toLowerCase(),
      Path: path.join(root, Name + '.wav'), MediaType: 'Audio', IsFolder: false, RunTimeTicks: 10000000n, Data: '{}',
      DateCreated: '2026-03-0' + (3 - index) + ' 00:00:00.0000000', PresentationUniqueKey: Id })),
  ]);
  await database.insertBatch('AncestorIds', tracks.map(({ Id }) => postgresTestRow('AncestorIds', { ItemId: Id, ParentItemId: ids.folder })));
  clearFolderChildIds(userRoot);
  runtime!.libraryScanHost!.invalidateChildren(userRoot);
  const policy = requireFixture(await runtime!.users.getUser(source.Id), 'persisted test user').Policy;
  await runtime!.users.updatePolicy(source.Id, { ...policy, EnableContentDownloading: true, EnableAllFolders: false, EnabledFolders: [ids.collection] });
  const identities = { users: new Map([[reference.source.identities.reader, source.Id], [reference.source.identities.other, target.Id],
    [model.source.identities.reader, source.Id]] satisfies [unknown, unknown][]), items: new Map([[reference.source.identities.homeLibraryId, wireGuid(ids.collection)]] satisfies [unknown, unknown][]), sections: new Map() };
  const route = (value: string) => rebindRoute(value, identities);
  const persistedLayout = async (userId: string, label: string) => {
    const rows = await database.rows('CustomItemDisplayPreferences', { where: {
      UserId: nativeGuid(userId), ItemId: homeSectionItemId, Client: homeSectionClient, Key: 'layout',
    } });
    assert.equal(rows.length, 1, label);
    const value = JSON.parse(rows[0].Value!);
    assert.ok(Array.isArray(value), label);
    for (const section of value) assert.equal(Object.hasOwn(section, 'UserId'), false, label + ': contextual UserId must not persist on root sections.');
    return rows[0];
  };
  const request = async (route: string, { method = 'GET', body, token = sourceToken }: { method?: string; body?: unknown; token?: null | string } = {}) => {
    const url = new URL(`http://127.0.0.1:${runtime!.networkHost.listeners.find((listener) => listener.scheme === 'http')!.port}/media/emby${route}`);
    if (body !== undefined) url.searchParams.set('reqformat', 'json');
    const response = await fetch(url, { method, headers: { Authorization: `Emby Client="Emby Web", Token="${token ?? ''}"`,
      Accept: 'application/json', 'Content-Type': 'text/plain' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text(), type = response.headers.get('content-type');
    return { status: response.status, text, type, body: text && type?.includes('json') ? JSON.parse(text) : undefined };
  };
  const compare = (result: Awaited<ReturnType<typeof request>>, label: string) => compareLayoutResponse(result, requireFixture(native(label), "Emby response " + label), identities, label);
  const consumed = new Set<string>();
  const sectionPage = async (label: string) => {
    const record = requireFixture(reference.records.find(row => row.label === label), label);
    const result = await request(route(record.route));
    assert.equal(result.status, record.status, label + ': ' + result.text.slice(0, 130));
    assert.equal(result.type?.trim(), record.contentType?.trim(), label);
    consumed.add(label);
    if (record.status !== 200) { assert.equal(result.text, record.bodyText, label); return; }
    const fields = (value: unknown) => {
      const { Items, TotalRecordCount } = fixtureObject(value);
      assert.ok(Array.isArray(Items), label);
      return { TotalRecordCount, Items: Items.map(item => {
        const { Name, Type, MediaType, RunTimeTicks, IsFolder, CollectionType, CanDownload, UserData } = fixtureObject(item);
        const { Played, IsFavorite, PlaybackPositionTicks } = fixtureObject(UserData);
        return { Name, Type, MediaType, RunTimeTicks, IsFolder, CollectionType, CanDownload, Played, IsFavorite, PlaybackPositionTicks };
      }) };
    };
    assert.deepEqual(Object.keys(result.body).sort(), ['Items', 'TotalRecordCount'], label);
    assert.deepEqual(fields(result.body), fields(record.bodyJson), label);
    for (const item of result.body.Items) {
      const expected = item.IsFolder ? ids.collection : requireFixture(tracks.find(track => track.Name === item.Name), label).Id;
      assert.equal(item.Id, wireGuid(expected), label);
      assert.equal(item.ServerId, options.serverId, label);
      assert.equal(item.Path, undefined, label);
      if (item.IsFolder) assert.equal(item.Guid, item.Id, label);
    }
  };
  const get = async (label: string, token: null | string = sourceToken) => {
    const record = native(label), result = await request(route(record!.route), { token });
    compare(result, label); return result;
  };
  const mutate = async (label: string, token: null | string = sourceToken) => {
    const record = native(label), result = await request(route(record!.route), { method: record!.method, body: rebindRequest(requireFixture(record, "Emby request " + label), identities), token });
    compare(result, label); return result;
  };
  const bindGenerated = async (label: string, customName: string) => {
    const result = await request(`/Users/${source.Id}/HomeSections?IsEditMode=true`);
    assert.equal(result.status, 200);
    const actual = result.body.find((section: { CustomName: string }) => section.CustomName === customName), expected = observationVariants(native(label)!.bodyJson)!.find!((section) => section.CustomName === customName);
    assert.match(actual.Id, /^[a-f0-9]{32}$/u);
    assert.equal(result.body.filter((section: { Id: unknown }) => section.Id === actual.Id).length, 1);
    assert.ok(!Object.values(identities).some(values => [...values.values()].includes(actual.Id)));
    identities.sections.set(expected!.Id, actual.Id);
    compare(result, label);
  };
  for (const label of ['home-default-edit', 'home-default-expanded', 'home-default-desktop', 'home-default-tv', 'home-invalid-edit', 'home-unknown-mode', 'home-cross-read']) await get(label);
  await get('home-anonymous-read', null);
  await mutate('home-anonymous-save', null);
  for (const record of reference.records.filter(row => row.label.startsWith('home-items-'))) await sectionPage(record.label);
  await mutate('home-save-custom-default');
  await persistedLayout(source.Id, 'saved default section');
  for (const label of ['home-after-custom-default', 'home-custom-default-mobile', 'home-custom-default-desktop', 'home-custom-default-tv']) await get(label);
  await mutate('home-update-unknown-id');
  await mutate('home-add-audio-query');
  await bindGenerated('home-after-audio-query', 'Controlled audio query');
  for (const label of ['home-audio-query-items', 'home-audio-query-page', 'home-audio-query-no-count']) await sectionPage(label);
  const audioId = identities.sections.get(reference.source.identities.controlledSectionId);
  assert.ok(audioId);
  const itemsPath = '/Users/' + source.Id + '/Sections/' + audioId + '/Items';
  const restricted = await request(itemsPath + '?IsFavorite=true&SortBy=SortName&SortOrder=Ascending&IncludeItemTypes=Movie');
  assert.deepEqual(restricted.body.Items.map((item: { Name: string }) => item.Name), tracks.map(track => track.Name).reverse());
  assert.equal((await request(itemsPath, { token: null })).status, 401);
  assert.equal((await request(itemsPath, { token: targetToken })).status, 500);
  const redirected = await request(itemsPath.replace(source.Id, target.Id));
  assert.deepEqual(redirected.body, restricted.body);
  assert.equal((await request('/Users/' + source.Id + '/FavoriteItems/' + wireGuid(tracks[0].Id), { method: 'POST' })).status, 200);
  await mutate('home-update-audio-favorites');
  await get('home-after-query-filter');
  await sectionPage('home-audio-query-favorites');
  await mutate('home-update-audio-exclude-library');
  const excluded = (await request(`/Users/${source.Id}/HomeSections?IsEditMode=true`)).body.find((section: { CustomName: string }) => section.CustomName === 'Controlled audio query');
  assert.deepEqual(excluded.ExcludedFolders, [wireGuid(ids.collection)]);
  await sectionPage('home-audio-query-excluded');
  await mutate('home-restore-audio-query');
  await mutate('home-add-generated-id');
  await bindGenerated('home-after-generated-id', 'Generated section');
  await mutate('home-cross-save');
  await get('home-source-after-cross-save');
  await get('home-target-after-cross-save', targetToken);
  for (const label of ['home-move-sections', 'home-move-unknown', 'home-move-negative', 'home-delete-unknown', 'home-delete-empty', 'home-delete-null']) {
    await mutate(label);
    if (label === 'home-move-sections') await get('home-after-move');
    if (label === 'home-move-unknown') await get('home-after-unknown-move');
    if (label === 'home-move-negative') await get('home-after-negative-move');
  }
  const beforeCopy = await get('home-before-copy');
  const original = await persistedLayout(source.Id, 'edited source before copy');
  assert.equal(JSON.parse(original.Value!).length, beforeCopy.body.length);
  await mutate('home-copy-configuration', adminToken);
  await get('home-target-after-copy', targetToken);
  const copied = await persistedLayout(target.Id, 'copied target');
  assert.equal(copied.Value, original.Value);
  await runtime!.users.updatePolicy(source.Id, { ...requireFixture(await runtime!.users.getUser(source.Id), 'persisted test user').Policy, EnableAllFolders: false, EnabledFolders: [] });
  await get('home-without-library-access');
  await sectionPage('home-latest-without-library-access');
  assert.deepEqual((await request(itemsPath)).body, { Items: [], TotalRecordCount: 0 });
  await runtime!.users.updatePolicy(source.Id, { ...requireFixture(await runtime!.users.getUser(source.Id), 'persisted test user').Policy, EnableAllFolders: false, EnabledFolders: [ids.collection] });
  const schema = database.schemaName;
  await runtime!.close(); runtime = null;
  database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema }); await open();
  await persistedLayout(source.Id, 'source after cold restart');
  assert.equal((await persistedLayout(target.Id, 'copied target after cold restart')).Value, copied.Value);
  await get('home-after-restart');
  await sectionPage('home-audio-query-after-restart');
  assert.deepEqual([...consumed].sort(), reference.records.filter(row => row.route.includes('/Sections/')).map(row => row.label).sort());
  const shuffle = await request('/Users/' + source.Id + '/HomeSections?IsEditMode=true');
  const current = shuffle.body.find((row: { Id: string }) => row.Id === audioId);
  assert.equal((await request('/Users/' + source.Id + '/HomeSections', { method: 'POST', body: { ...current, SortBy: 'Random' } })).status, 204);
  const ordered = async (offset: number, limit: number) => {
    const response = await request(itemsPath + '?RandomSeed=847&StartIndex=' + offset + '&Limit=' + limit);
    assert.equal(response.status, 200);
    return response.body.Items.map((item: { Id: string }) => item.Id);
  };
  const whole = await ordered(0, 3);
  assert.deepEqual([...whole].sort(), tracks.map(track => wireGuid(track.Id)).sort());
  assert.deepEqual([...await ordered(0, 1), ...await ordered(1, 2)], whole);
  await mutate('home-delete-all');
  await get('home-after-delete-all');
  await get('home-expanded-after-delete-all');
  assert.equal((await persistedLayout(target.Id, 'target after source deletion')).Value, copied.Value);
  await get('model-default');
  await mutate('model-create');
  await persistedLayout(source.Id, 'saved model section');
  await bindGenerated('model-after-create', 'Controlled model');
  for (const label of ['model-string-sort-order', 'model-number-sort-order', 'model-string-boolean']) {
    await mutate(label); await get(label + '-readback');
  }
  await mutate('model-reset-valid');
  await get('model-before-restart');
  await persistedLayout(source.Id, 'model before cold restart');
  await runtime!.close(); runtime = null;
  database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema }); await open();
  await persistedLayout(source.Id, 'model after cold restart');
  await get('model-after-restart');
});
