import type { RecordedFilterFixture } from './item-filter-fixture.ts';
import { nativeFilterType } from './item-filter-fixture.ts';
import { fixtureValue } from '../../tests/helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.ts';
import type { ChildProcess } from 'node:child_process';
import { assertValidationOutputChild, validationExecutable, validationPath } from '../validation/paths.ts';
import { relocateFileContent } from './relocate-paths.ts';
// Isolated frozen-Jellyfin oracle for the UserView tvnextup call chain.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { getNewItemId } from '../../src/core/identity.js';
import { tableDefinition } from '../../src/database/model.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const [outputArgument, portArgument] = process.argv.slice(2);
if (!outputArgument || !portArgument) throw new Error('Usage: node tools/compat/record-next-up.ts <new-evidence-directory> <loopback-port>');
const output = assertValidationOutputChild(validationPath(path.resolve(repo, outputArgument)));
if (existsSync(output)) {
  throw new Error('Evidence must be a new child directory of the configured validation output root.');
}
const port = Number(portArgument);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid loopback port.');
const origin = `http://127.0.0.1:${port}`;
const source = validationPath(path.join(repo, '.test-input/evidence/core-flow-20260926/reference'));
const sourceDatabase = validationPath(path.join(repo, '.test-input/evidence/core-flow-20260926/initial.db'));
const reference = path.join(output, 'reference');
const databasePath = path.join(reference, 'data/data/jellyfin.db');
const fixturePath = validationPath(path.join(repo, 'tests/library/fixtures/next-up/input.json'));
const dotnet = validationExecutable('dotnet');
const dll = validationPath(path.join(repo, '.test-input/baselines/jellyfin-current/source/Jellyfin.Server/bin/Release/net10.0/jellyfin.dll'));
const fixture: RecordedFilterFixture<typeof import('../../tests/library/fixtures/next-up/input.json')> = JSON.parse(await readFile(fixturePath, 'utf8'));
const itemByKey = new Map(fixture.items.map(item => [item.key, item] as const));
const targetKeys = fixture.items.filter(item => item.type !== 'AggregateFolder').map(item => item.key);
const collectionsPath = path.join(reference, 'data/data/collections');
const initialPaths = {
  physicalT: path.join(reference, 'library-content/T'),
  physicalK: path.join(reference, 'library-content/K'),
  physicalM: path.join(reference, 'library-content/M'),
  libraryT: path.join(reference, 'data/root/default/Library T'),
  libraryK: path.join(reference, 'data/root/default/Library K'),
  libraryM: path.join(reference, 'data/root/default/Library M'),
  userRoot: path.join(reference, 'data/root/default'),
  physicalA: path.join(reference, 'library-content/A'),
  physicalB: path.join(reference, 'library-content/B'),
  collections: collectionsPath,
  libraryA: path.join(reference, 'data/root/default/Library A'),
  libraryB: path.join(reference, 'data/root/default/Library B'),
  collectionLibrary: path.join(reference, 'data/root/default/Collection Library'),
};
const paths: typeof initialPaths & Partial<Record<string, string>> = initialPaths;
const dataRoot = path.join(reference, 'data/data');
const itemPath = (item: typeof fixture['items'][number]): string | null => {
  const configuredPath = item.pathKind && paths[item.pathKind];
  if (configuredPath) return configuredPath;
  if (item.pathKind === 'view') return path.join(reference, 'data/metadata/views', item.id.replaceAll('-', ''));
  if (item.pathKind === 'playlists') return path.join(reference, 'data/playlists');
  if (item.pathKind === 'noPath') return null;
  if (item.pathKind === 'dataExact') return dataRoot;
  if (item.pathKind === 'dataTrailing') return dataRoot + path.sep;
  if (item.pathKind === 'dataEscape') return dataRoot + path.sep + '..' + path.sep + item.key;
  if (item.pathKind === 'dataUpper') return dataRoot.toUpperCase() + path.sep + item.key;
  if (item.pathKind === 'dataSibling') return dataRoot + '-sibling' + path.sep + item.key;
  if (item.pathKind === 'boxset') return path.join(collectionsPath, item.key);
  if (item.fileName) return path.join(paths.physicalT, item.fileName);
  if (item.pathKind === 'child') {
    const parent = fixture.items.find((row: { id: unknown }) => row.id === item.parentId);
    return path.join(itemPath(parent!) ?? paths.physicalA, item.key + (item.type === 'Movie' ? '.mkv' : ''));
  }
  return path.join(paths.physicalA, item.key);
};
const itemData = (item: typeof fixture['items'][number]) => {
  const data: Record<string, unknown> = { ...item.data };
  if (item.type === 'CollectionFolder') {
    assert.ok(Array.isArray(data.PhysicalFolderIds), 'A collection folder must identify its physical folders.');
    data.PhysicalLocationsList = data.PhysicalFolderIds.map(id => itemPath(fixture.items.find(child => child.id === id)!));
  }
  return data;
};
const password = 'isolated-core-flow-password';
const sha256 = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const json = (value: unknown) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item, 2) + '\n';
const stable = (value: unknown) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item);
const delay = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds));
const upperId = (value: unknown) => String(value).toUpperCase();

async function available() {
  return new Promise<boolean>(resolve => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

async function walk(directory: string) {
  if (!existsSync(directory)) return [];
  const files: Array<string> = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(target));
    else files.push(target);
  }
  return files;
}

async function filesystemSnapshot() {
  const domains = { userViews: paths.userRoot, metadata: path.join(reference, 'data/metadata'),
    libraries: path.join(reference, 'library-content'), collections: collectionsPath };
  const result: Partial<Record<string, { exists: boolean; entries: { path: string; type: string; sha256?: string; }[]; }>> = {};
  for (const [name, directory] of Object.entries(domains)) {
    const entries: Array<{ path: string; type: string; sha256?: string }> = [] as Array<{ path: string; type: string; } | { path: string; type: string; sha256: string; }>;
    async function visit(current: string) {
      for (const entry of await readdir(current, { withFileTypes: true })) {
        const target = path.join(current, entry.name);
        const relative = path.relative(directory, target).replaceAll('\\', '/');
        if (entry.isDirectory()) { entries.push({ path: relative, type: 'directory' }); await visit(target); }
        else entries.push({ path: relative, type: 'file', sha256: sha256(await readFile(target)) });
      }
    }
    if (existsSync(directory)) await visit(directory);
    result[name] = { exists: existsSync(directory), entries: entries.sort((a, b) => a.path.localeCompare(b.path)) };
  }
  return result;
}

async function prepareReference() {
  await mkdir(output);
  await writeFile(path.join(output, 'input.json'), await readFile(fixturePath), { flag: 'wx' });
  await writeFile(path.join(output, 'record-next-up.ts'), await readFile(fileURLToPath(import.meta.url)), { flag: 'wx' });
  await cp(source, reference, { recursive: true, filter(file) {
    const relative = path.relative(source, file).replaceAll('\\', '/');
    return !relative.startsWith('log/') && !/^data\/data\/jellyfin\.db(?:-wal|-shm)?$/u.test(relative);
  } });
  await mkdir(path.join(reference, 'log'), { recursive: true });
  await cp(sourceDatabase, databasePath, { force: false, errorOnExist: true });
  for (const file of await walk(reference)) {
    if (!/\.(?:json|xml)$/u.test(file)) continue;
    let content = relocateFileContent(file, await readFile(file, 'utf8'), source, reference);
    if (path.basename(file).toLowerCase() === 'network.xml') {
      content = content.replace(/<(InternalHttpPort|PublicHttpPort)>\d+<\/\1>/gu, (_, name) => `<${name}>${port}</${name}>`);
      content = content.replace(/<AutoDiscovery>true<\/AutoDiscovery>/gu, '<AutoDiscovery>false</AutoDiscovery>');
    }
    await writeFile(file, content);
  }
  for (const directory of Object.values(paths)) await mkdir((directory as string | Buffer<ArrayBuffer | SharedArrayBuffer> | URL), { recursive: true });
  assert.equal(getNewItemId(paths.userRoot, 'MediaBrowser.Controller.Entities.UserRootFolder', {
    programDataPath: path.join(reference, 'data'),
  }), (fixtureValue(itemByKey.get('userRoot'), "id") as string).replaceAll('-', ''));
  seedDatabase();
}

function seedDatabase() {
  const database = new DatabaseSync(databasePath);
  try {
    const folderTemplate = database.prepare('SELECT * FROM "BaseItems" WHERE "Id" = ?').get('11111111-1111-1111-1111-111111111111');
    const movieTemplate = database.prepare('SELECT * FROM "BaseItems" WHERE "Id" = ?').get('22222222-2222-2222-2222-222222222222');
    assert.ok(folderTemplate && movieTemplate, 'Frozen folder and movie templates are required.');
    const nativeTypes = {
      Folder: 'MediaBrowser.Controller.Entities.Folder', Movie: 'MediaBrowser.Controller.Entities.Movies.Movie',
      BoxSet: 'MediaBrowser.Controller.Entities.Movies.BoxSet', Series: 'MediaBrowser.Controller.Entities.TV.Series',
      Audio: 'MediaBrowser.Controller.Entities.Audio.Audio',
      AudioBook: 'MediaBrowser.Controller.Entities.AudioBook', Book: 'MediaBrowser.Controller.Entities.Book',
      Season: 'MediaBrowser.Controller.Entities.TV.Season', Episode: 'MediaBrowser.Controller.Entities.TV.Episode',
      PlaylistsFolder: 'Emby.Server.Implementations.Playlists.PlaylistsFolder',
      CollectionFolder: 'MediaBrowser.Controller.Entities.CollectionFolder',
      UserRootFolder: 'MediaBrowser.Controller.Entities.UserRootFolder',
      UserView: 'MediaBrowser.Controller.Entities.UserView',
    };
    const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
    database.exec('BEGIN IMMEDIATE');
    try {
      assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM "BaseItems" WHERE "Id" LIKE '80200000-%'`).get()!.count, 0);
      for (const item of fixture.items) {
        if (item.type === 'AggregateFolder') {
          assert.equal(database.prepare('SELECT "Type" FROM "BaseItems" WHERE "Id" = ?').get(upperId(item.id))!.Type,
            'MediaBrowser.Controller.Entities.AggregateFolder');
          continue;
        }
        if (item.existingNative) {
          assert.equal(database.prepare('SELECT "Type" FROM "BaseItems" WHERE "Id" = ?').get(upperId(item.id))?.Type, nativeFilterType(nativeTypes, item.type));
          continue;
        }
        const isFolder = !['Movie', 'Audio', 'AudioBook', 'Book', 'Episode'].includes(item.type);
        const row = {
          ...(isFolder ? folderTemplate : movieTemplate),
          Id: upperId(item.id),
          Type: nativeFilterType(nativeTypes, item.type),
          ParentId: item.parentId == null ? null : upperId(item.parentId),
          TopParentId: item.topParentId == null ? null : upperId(item.topParentId),
          Name: item.name,
          CleanName: (fixtureValue(item, "cleanName") as string | null | undefined) ?? item.name.toLowerCase(),
          SortName: item.sortName,
          Path: itemPath(item),
          IsFolder: isFolder ? 1 : 0,
          IsMovie: item.type === 'Movie' ? 1 : 0,
          IsSeries: item.type === 'Series' ? 1 : 0,
          Overview: fixtureValue(item, "overview") ?? null,
          Genres: fixtureValue(item, "genresText") ?? null,
          PrimaryVersionId: item.primaryVersionId == null ? null : upperId(item.primaryVersionId),
          IsVirtualItem: item.isVirtualItem ? 1 : 0,
          RunTimeTicks: item.runTimeTicks == null ? null : Number(item.runTimeTicks),
          IndexNumber: item.indexNumber ?? null,
          ParentIndexNumber: item.parentIndexNumber ?? null,
          SeriesId: item.seriesId == null ? null : upperId(item.seriesId),
          SeriesPresentationUniqueKey: item.seriesPresentationUniqueKey ?? null,
          OwnerId: item.ownerId == null ? null : upperId(item.ownerId),
          ExtraType: item.extraType ?? null,
          Tags: item.tagsText ?? null,
          OfficialRating: item.officialRating ?? null,
          CustomRating: item.customRating ?? null,
          InheritedParentalRatingValue: item.inheritedParentalRatingValue ?? null,
          InheritedParentalRatingSubValue: fixtureValue(item, "inheritedParentalRatingSubValue") ?? null,
          MediaType: item.mediaType ?? (item.type === 'Movie' ? 'Video' : item.type === 'Audio' ? 'Audio' : 'Unknown'),
          UnratedType: item.type === 'Movie' ? 'Movie' : ['Series','Season','Episode'].includes(item.type) ? 'Series' : ['Audio','AudioBook'].includes(item.type) ? 'Music' : item.type === 'Book' ? 'Book' : 'Other',
          PresentationUniqueKey: item.presentationUniqueKey ?? item.id.replaceAll('-', ''),
          PremiereDate: fixtureValue(item, "premiereDate") ?? null,
          ProductionYear: fixtureValue(item, "productionYear") ?? null,
          DateCreated: (fixtureValue(item, "dateCreated") as string | null | undefined) ?? '2026-09-29 12:00:00',
          DateModified: '2026-09-29 12:00:00',
          DateLastSaved: '2026-09-29 12:00:00',
          Data: JSON.stringify(itemData(item)),
        };
        const columns = Object.keys(row);
        database.prepare(`INSERT INTO "BaseItems" (${columns.map(quote).join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
          .run(...Object.values(row));
      }
      for (const item of fixture.items.filter((item) => !item.existingNative)) for (const ancestorId of item.ancestorIds ?? []) {
        database.prepare('INSERT INTO "AncestorIds" ("ItemId", "ParentItemId") VALUES (?, ?)')
          .run(upperId(item.id), upperId(ancestorId));
      }
      for (const link of fixture.links) {
        database.prepare('INSERT INTO "LinkedChildren" ("ParentId", "SortOrder", "ChildId", "ChildType") VALUES (?, ?, ?, ?)')
          .run(upperId(link.parentId), link.sortOrder, upperId(link.childId), link.childType);
      }
      for (const value of fixture.itemValues) {
        database.prepare('INSERT INTO "ItemValues" ("ItemValueId", "Type", "Value", "CleanValue") VALUES (?, ?, ?, ?)')
          .run(upperId(value.id), value.type, value.value, value.cleanValue!);
      }
      for (const link of fixture.itemValueLinks) {
        database.prepare('INSERT INTO "ItemValuesMap" ("ItemId", "ItemValueId") VALUES (?, ?)')
          .run(upperId(itemByKey.get(link.itemKey)!.id), upperId(fixture.itemValues.find(value => value.key === link.valueKey)!.id));
      }
      for (const stream of fixture.mediaStreams ?? []) {
        const row = Object.fromEntries(tableDefinition('MediaStreamInfos').columns.map(column => [column.name,
          column.clrType === 'bool' ? 0 : null] as const));
        Object.assign(row, { ItemId: upperId(itemByKey.get(stream.itemKey)!.id), StreamIndex: stream.index ?? 0,
          StreamType: ['Audio', 'Video', 'Subtitle'].indexOf(stream.type), Width: stream.width ?? null });
        const columns = Object.keys(row);
        database.prepare(`INSERT INTO "MediaStreamInfos" (${columns.map(quote).join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
          .run(...columns.map(name => row[name]));
      }
      for (const data of fixture.userData) {
        const item = itemByKey.get(data.itemKey);
        database.prepare('INSERT INTO "UserData" ("ItemId","UserId","CustomDataKey","IsFavorite","LastPlayedDate","PlayCount","PlaybackPositionTicks","Played") VALUES (?,?,?,?,?,?,?,?)')
          .run(upperId(item!.id), upperId(fixture.userId), data.customDataKey ?? item!.id, data.isFavorite ? 1 : 0, data.lastPlayedDate,
            data.played ? 1 : 0, Number(data.positionTicks), data.played ? 1 : 0);
      }
      database.exec('COMMIT');
    } catch (error) { database.exec('ROLLBACK'); throw error; }
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { database.close(); }
}

function databaseSnapshot() {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return {
      baseItems: database.prepare(`SELECT * FROM "BaseItems" WHERE "Id" LIKE '80200000-%' OR "Id" = ? OR "Id" = ? ORDER BY "Id"`).all(upperId(itemByKey.get('userRoot')!.id), upperId(itemByKey.get('playlists')!.id)),
      ancestorIds: database.prepare(`SELECT * FROM "AncestorIds" WHERE "ItemId" LIKE '80200000-%' ORDER BY "ItemId", "ParentItemId"`).all(),
      linkedChildren: database.prepare(`SELECT * FROM "LinkedChildren" WHERE "ParentId" LIKE '80200000-%' ORDER BY "ParentId", "SortOrder"`).all(),
      itemValues: database.prepare(`SELECT * FROM "ItemValues" WHERE "ItemValueId" LIKE '80200000-%' ORDER BY "ItemValueId"`).all(),
      itemValueLinks: database.prepare(`SELECT * FROM "ItemValuesMap" WHERE "ItemId" LIKE '80200000-%' ORDER BY "ItemId", "ItemValueId"`).all(),
      userData: database.prepare(`SELECT * FROM "UserData" WHERE "ItemId" LIKE '80200000-%' ORDER BY "ItemId", "UserId", "CustomDataKey"`).all(),
      mediaTables: Object.fromEntries(['BaseItems','AncestorIds','LinkedChildren','ItemValues','ItemValuesMap','BaseItemProviders','BaseItemImageInfos','BaseItemMetadataFields','Chapters','AttachmentStreamInfos','MediaSegments','MediaStreamInfos','Peoples','PeopleBaseItemMap'].map(table => { const rows=database.prepare(`SELECT * FROM "${table}"`).all(); rows.sort((a,b)=>stable(a).localeCompare(stable(b))); return [table, rows] as const; })),
      foreignKeyCheck: database.prepare('PRAGMA foreign_key_check').all(),
    };
  } finally { database.close(); }
}

const authorization = (token: unknown) => `MediaBrowser Client="UserViewQueryOracle", Device="Isolated", DeviceId="user-view-query-oracle", Version="1"${token ? `, Token="${token}"` : ''}`;
async function request(route: string, { method = 'GET', token, body }: { method?: string; token?: unknown; body?: { Username: string; Pw: string; } } = {}) {
  const response = await fetch(origin + route, { method, headers: { Accept: 'application/json', Authorization: authorization(token),
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
  body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  const bodyText = await response.text();
  let bodyJson;
  try { bodyJson = JSON.parse(bodyText); } catch { /* Not JSON. */ }
  return { status: response.status, contentType: response.headers.get('content-type'), bodyText,
    ...(bodyJson === undefined ? {} : { bodyJson }) };
}

function startReference() {
  const stdout = openSync(path.join(output, 'reference-stdout.log'), 'wx');
  const stderr = openSync(path.join(output, 'reference-stderr.log'), 'wx');
  const child = spawn(dotnet, [dll, '--datadir', path.join(reference, 'data'), '--configdir', path.join(reference, 'config'),
    '--cachedir', path.join(reference, 'cache'), '--logdir', path.join(reference, 'log'), '--nowebclient'], {
    cwd: repo, windowsHide: true, stdio: ['ignore', stdout, stderr],
  });
  const completion = new Promise<{ code: null; signal: null; error: { name: string; message: string } } | { code: null | number; signal: null | string }>(resolve => {
    child.once('error', error => resolve({ code: null, signal: null, error: { name: error.name, message: error.message } }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return { child, completion, closeDescriptors() { closeSync(stdout); closeSync(stderr); } };
}

async function waitForReady(instance: { child: ChildProcess; completion: Promise<unknown>; closeDescriptors(): void; }) {
  for (let attempt = 0; attempt < 90; attempt++) {
    if (instance.child.exitCode !== null) throw new Error(`Frozen reference exited before readiness: ${instance.child.exitCode}`);
    try {
      const startupLog = await readFile(path.join(output, 'reference-stdout.log'), 'utf8');
      if (startupLog.includes('Main: Startup complete')
        && (await fetch(origin + '/System/Info/Public', { signal: AbortSignal.timeout(1000) })).ok) return;
    }
    catch { /* Wait for native bind. */ }
    await delay(500);
  }
  throw new Error('Frozen reference did not become ready.');
}

assert.equal(await available(), true, 'Loopback port is occupied.');
const inputHashes = {
  recorderSha256: sha256(await readFile(fileURLToPath(import.meta.url))),
  fixtureSha256: sha256(await readFile(fixturePath)),
  sourceDatabaseSha256: sha256(await readFile(sourceDatabase)),
  dllSha256: sha256(await readFile(dll)),
};
try { await prepareReference(); } catch(error) { await mkdir(path.dirname(output),{recursive:true}); await mkdir(output,{recursive:true}); await writeFile(path.join(output,'preparation-failure.json'),json({passed:false,phaseAcceptance:false,...inputHashes,error:{name:failureProperty(error, 'name'),message:failureProperty(error, 'message'),stack:failureProperty(error, 'stack')}}),{flag:'wx'}); throw error; }
const stages = {} as {
  before?: { database: ReturnType<typeof databaseSnapshot>; filesystem: Awaited<ReturnType<typeof filesystemSnapshot>> };
  afterReads?: { database: ReturnType<typeof databaseSnapshot>; filesystem: Awaited<ReturnType<typeof filesystemSnapshot>> };
  afterShutdown?: { database: ReturnType<typeof databaseSnapshot>; filesystem: Awaited<ReturnType<typeof filesystemSnapshot>> };
};
const records: Array<{ name: unknown; query: unknown; scope: unknown; endpoint: unknown; route: string; response: Awaited<ReturnType<typeof request>> }> = [];
const setupRecords: Array<{ kind: string; status: number; values?: Record<string, unknown>; name?: string; policy?: unknown }> = [];
const caseStages: Array<{ name: unknown; endpoint: unknown; before: unknown; after: { database: ReturnType<typeof databaseSnapshot>; filesystem: Partial<Record<string, { exists: boolean; entries: { path: string; type: string; sha256?: string; }[]; }>> } }> = [];
let instance: ReturnType<typeof startReference> | undefined, token, result: Awaited<ReturnType<typeof Promise.race>>, outcomeError: unknown;
try {
  instance = startReference();
  await waitForReady(instance);
  const login = await request('/Users/AuthenticateByName', { method: 'POST', body: { Username: 'CoreFlowAdmin', Pw: password } });
  assert.equal(login.status, 200, `Frozen admin login failed: ${login.bodyText}`);
  token = login.bodyJson.AccessToken;
  const userId = login.bodyJson.User.Id;
  assert.equal(userId.replaceAll('-', '').toLowerCase(), fixture.userId.replaceAll('-', '').toLowerCase());
  const createKey = await request('/Auth/Keys?app=UserViewQueryOracle', { method: 'POST', token });
  assert.equal(createKey.status, 204);
  const keys = await request('/Auth/Keys', { token });
  assert.equal(keys.status, 200);
  const apiKey = keys.bodyJson.Items.find((item: { AppName: string }) => item.AppName === 'UserViewQueryOracle')?.AccessToken;
  assert.ok(apiKey);
  const configuration = await request('/System/Configuration', { token });
  assert.equal(configuration.status, 200);
  const configUpdate = await request('/System/Configuration', { method: 'POST', token, body: {
    ...configuration.bodyJson, EnableGroupingMoviesIntoCollections: false, EnableGroupingShowsIntoCollections: false, DisplaySpecialsWithinSeasons: true,
  } });
  assert.equal(configUpdate.status, 204);
  setupRecords.push({ kind: 'configuration', status: configUpdate.status, values: {
    EnableGroupingMoviesIntoCollections: false, EnableGroupingShowsIntoCollections: false,
  } });
  stages.before = { database: databaseSnapshot(), filesystem: await filesystemSnapshot() };
  for (const testCase of fixture.cases) {
    if (testCase.serverConfiguration) {
      const update=await request('/System/Configuration', {method:'POST',token,body:{...configuration.bodyJson,EnableGroupingMoviesIntoCollections:false,EnableGroupingShowsIntoCollections:false,...testCase.serverConfiguration}});
      assert.equal(update.status,204,`Server configuration update failed for ${testCase.name}`);
      setupRecords.push({kind:'server-configuration',name:testCase.name,values:testCase.serverConfiguration,status:update.status});
    }
    if (testCase.configuration) {
      const update = await request(`/Users/${userId}/Configuration`, {
        method: 'POST', token, body: { ...login.bodyJson.User.Configuration, ...testCase.configuration },
      });
      assert.equal(update.status, 204, `User configuration update failed for ${testCase.name}: ${update.bodyText}`);
      setupRecords.push({ kind: 'user-configuration', name: testCase.name, values: testCase.configuration, status: update.status });
    }
    if (testCase.policy) {
      const policy = await request(`/Users/${userId}/Policy`, {
        method: 'POST', token, body: { ...login.bodyJson.User.Policy, ...testCase.policy },
      });
      assert.equal(policy.status, 204, `Policy update failed for ${testCase.name}: ${policy.bodyText}`);
      setupRecords.push({ kind: 'policy', name: testCase.name, policy: testCase.policy, status: policy.status });
    }
    for (const endpoint of testCase.endpoints ?? ['items', 'legacy']) {
      const before = { database: databaseSnapshot(), filesystem: await filesystemSnapshot() };
      const common: Array<string> = [];
      if (!fixtureValue(testCase, "omitParentId")) common.push(`ParentId=${fixtureValue(itemByKey.get(testCase.parentKey), "id")}`);
      if (testCase.recursive !== null) common.push(`Recursive=${testCase.recursive ? 'true' : 'false'}`);
      if (!testCase.omitIds) common.push(`Ids=${testCase.scope!.map((key) => itemByKey.get(key)!.id).join(',')}`);
      if (!testCase.omitSortBy) common.push(`SortBy=${(fixtureValue(testCase, "sortBy") as string | null | undefined) ?? 'SortName'}`);
      common.push('Fields=SortName', 'EnableImages=false', `EnableUserData=${testCase.enableUserData === true ? 'true' : 'false'}`, testCase.query);
      const prefix = endpoint === 'items' ? '/Items' : `/Users/${userId}/Items`;
      const route = endpoint === 'detail' ? `/Items/${fixtureValue(itemByKey.get(testCase.detailKey!), "id")}` : `${prefix}?${common.join('&')}`;
      records.push({ name: testCase.name, query: testCase.query, scope: testCase.scope, endpoint, route,
        response: await request(route, { token: testCase.auth === 'apiKey' ? apiKey : token }) });
      caseStages.push({name:testCase.name,endpoint,before,after:{database:databaseSnapshot(),filesystem:await filesystemSnapshot()}});
    }
  }
  stages.afterReads = { database: databaseSnapshot(), filesystem: await filesystemSnapshot() };
} catch (error) { outcomeError = (error as typeof outcomeError); }
finally {
  if (instance) {
    if (token && instance.child.exitCode === null) {
      try { await request('/System/Shutdown', { method: 'POST', token }); }
      catch (error) { outcomeError ??= error; }
    }
    result = await Promise.race([instance.completion, delay(20000).then(() => null)]);
    if (!result && instance.child.exitCode === null) {
      instance.child.kill();
      result = await Promise.race([instance.completion, delay(10000).then(() => null)]);
    }
    instance.closeDescriptors();
  }
  stages.afterShutdown = { database: databaseSnapshot(), filesystem: await filesystemSnapshot() };
  await writeFile(path.join(output, 'native-http.json'), json({ origin, records }), { flag: 'wx' });
  await writeFile(path.join(output, 'setup-http.json'), json({ origin, records: setupRecords }), { flag: 'wx' });
  await writeFile(path.join(output, 'stages.json'), json({ schemaVersion: 1, targetKeys, ...stages }), { flag: 'wx' });
  await writeFile(path.join(output,'case-stages.json'),json(caseStages),{flag:'wx'});
  const summary = {
    candidateVerified: false, phaseAcceptance: false, snapshots: caseStages.length,
    passed: !outcomeError && records.length === fixture.cases.reduce((count, item) => count + (item.endpoints?.length ?? 2), 0)
      && records.every(record => record.response.status === (fixture.cases.find(item => item.name === record.name)!.expectedStatus ?? 200))
      && caseStages.every(stage=>stable(stage.before)===stable(stage.after))
      && (result as { code: unknown })?.code === 0 && await available()
      && Object.values(stages).every(stage => stage.database.foreignKeyCheck.length === 0)
      && stable(stages.before!.database) === stable(stages.afterReads!.database)
      && stable(stages.before!.database) === stable(stages.afterShutdown.database)
      && stable(stages.before!.filesystem) === stable(stages.afterReads!.filesystem)
      && stable(stages.before!.filesystem) === stable(stages.afterShutdown.filesystem),
    cases: records.length,
    processResult: result,
    portAvailable: await available(),
    ...inputHashes,
    error: outcomeError ? { name: failureProperty(outcomeError, 'name'), message: failureProperty(outcomeError, 'message'), stack: failureProperty(outcomeError, 'stack') } : null,
  };
  await writeFile(path.join(output, 'summary.json'), json(summary), { flag: 'wx' });
  if (!summary.passed) throw new Error(`NextUp oracle failed: ${JSON.stringify(summary.error ?? summary.processResult)}`);
  console.log(JSON.stringify({ evidence: path.relative(repo, output), cases: records.length,
    processResult: result, portAvailable: summary.portAvailable }));
}
