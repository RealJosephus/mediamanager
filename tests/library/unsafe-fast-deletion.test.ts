import { Readable } from 'node:stream';

import type { LosslessFixture } from '../helpers/lossless-fixture.ts';
import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';
import { failureProperty } from '../../src/core/operation-failure.js';

import { testFileSystem } from '../storage/plugin-files.ts';
import { nativeTextBytes } from '../../src/database/native-text.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, mkdir, writeFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { text } from 'node:stream/consumers';
import { parseLosslessJson } from '../../src/core/json.js';
import { tableDefinition } from '../../src/database/model.js';
import { IdentityAccessMap } from '../../src/storage/index.js';
import { UnsafeItemDeletionService } from '../../src/library/unsafe-item-deletion-service.js';
import { ItemCreationService } from '../../src/library/item-creation-service.js';
import { ExternalDataManager } from '../../src/library/external-data.js';
import { idKey } from '../../src/library/records.js';
import { nativeGuid } from '../../src/users/native.js';
import { setupChildrenFixture } from '../metadata/children-fixture.ts';
import { createMetadataHttpFixture, metadataMovieId } from '../helpers/metadata-http-fixture.ts';

const fixture = new URL('./fixtures/unsafe-fast-deletion/', import.meta.url);
const bytes = await readFile(new URL('native.json', fixture));
const native = parseLosslessJson(bytes.toString('utf8')) as LosslessFixture<typeof import('./fixtures/unsafe-fast-deletion/native.json'), 'PlaybackPositionTicks'>;
const encode = (value: unknown) => JSON.stringify(value, (_, entry) => typeof entry === 'bigint' ? JSON.rawJSON(String(entry)) : entry);

test('D08-03: UnsafeFast removes remote library records without planning source deletion', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const { database, store, library, stateRoot, seed } = await setupChildrenFixture(t);
  const Id = nativeGuid(randomUUID());
  await seed({ target: 'remote', items: [{ key: 'remote', type: 'Movie', Id, Path: 'https://example.invalid/stream.mkv' }] });
  const externalData = new ExternalDataManager({ fileSystem: testFileSystem, store, metadataPath: path.join(stateRoot, 'metadata') });
  const service = new UnsafeItemDeletionService({ store, library, itemCreation: library.itemCreation!, externalData });
  const resolveSource = t.mock.method(service.assets, 'resolve', () => { throw new Error('Remote source is not a storage identity.'); });
  await service.deleteQueryItems({ ids: [Id] }, { deleteSourceFiles: true });
  assert.equal(resolveSource.mock.callCount(), 0);
  assert.deepEqual(await database.rows('BaseItems', { where: { Id } }), []);
});

test('postgres: UnsafeFast preserves shared category paths and deletes an owned studio directory', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const { database, store, library, stateRoot, seed } = await setupChildrenFixture(t);
  const metadataPath = path.join(stateRoot, 'metadata');
  const category = path.join(metadataPath, 'Studio');
  const oldId = nativeGuid(randomUUID()), personId = nativeGuid(randomUUID());
  const peopleBucket = path.join(metadataPath, 'People', 'A');
  await seed({ target: 'studio', items: [
    { key: 'studio', type: 'Studio', Id: oldId, Name: 'Old studio', Path: category },
    { key: 'person', type: 'Person', Id: personId, Name: 'Old person', Path: peopleBucket },
  ] });
  const retained = [path.join(category, 'Neighbor', 'poster.jpg'), path.join(peopleBucket, 'Alice', 'folder.jpg')];
  for (const marker of retained) {
    await mkdir(path.dirname(marker), { recursive: true });
    await writeFile(marker, 'neighbor');
  }
  const shared = await library.getStudio('...');
  assert.equal(shared.Path, category);
  const studio = await library.getStudio('Owned Studio');
  assert.equal(path.dirname(studio.Path!), category);
  const owned = path.join(studio.Path!, 'poster.jpg');
  await writeFile(owned, 'owned');
  const externalData = new ExternalDataManager({ fileSystem: testFileSystem, store, metadataPath });
  const service = new UnsafeItemDeletionService({ store, library, itemCreation: library.itemCreation!, externalData });
  const ids = [oldId, personId, shared.Id, studio.Id];
  await service.deleteQueryItems({ ids }, { deleteSourceFiles: true });
  assert.deepEqual(await database.rows('BaseItems', { whereIn: { Id: ids.map(nativeGuid) } }), []);
  for (const marker of retained) assert.equal(await readFile(marker, 'utf8'), 'neighbor');
  await assert.rejects(stat(owned), { code: 'ENOENT' });
});

test('postgres: UnsafeFast retains the containing directory of a video with a persisted linked version', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const { database, store, library, stateRoot, seed, storage, vfs, identityMap } = await setupChildrenFixture(t);
  await storage.createInstance('versions', 'memory', {});
  vfs.mount({ path: '/versions', instanceId: 'versions', capabilities: { mkdir: true, create: true, replace: true, delete: true } });
  identityMap.addPrefix({ identityRoot: '/films', accessRoot: '/versions', style: 'posix', returnAccess: 'Controlled video versions' });
  await vfs.mkdir('/versions/primary');
  await vfs.mkdir('/versions/linked');
  await vfs.write('/versions/primary/Film.mkv', Buffer.from('primary'));
  await vfs.write('/versions/linked/Film.mkv', Buffer.from('linked'));
  const primaryId = nativeGuid(randomUUID()), linkedId = nativeGuid(randomUUID());
  await seed({ target: 'primary', items: [
    { key: 'primary', type: 'Movie', Id: primaryId, Path: '/films/primary/Film.mkv', VideoType: 'VideoFile' },
    { key: 'linked', type: 'Movie', Id: linkedId, Path: '/films/linked/Film.mkv', VideoType: 'VideoFile' },
  ] });
  await database.insert('LinkedChildren', { ParentId: nativeGuid(primaryId), ChildId: nativeGuid(linkedId), ChildType: 3, SortOrder: 0 });
  const externalData = new ExternalDataManager({ fileSystem: testFileSystem, store, vfs, identityMap,
    dataPath: path.join(stateRoot, 'data'), metadataPath: path.join(stateRoot, 'metadata') });
  const service = new UnsafeItemDeletionService({ store, library, itemCreation: library.itemCreation!, externalData, vfs, identityMap });
  await service.deleteQueryItems({ ids: [primaryId] }, { deleteSourceFiles: true });
  assert.equal((await vfs.stat('/versions/primary')).kind, 'directory');
  await assert.rejects(vfs.stat('/versions/primary/Film.mkv'), { code: 'not-found' });
  assert.equal((await vfs.stat('/versions/linked/Film.mkv')).kind, 'file');
});

for (const { description, weakMount, failingMount, mixed = false } of [
  { description: 'complete media and metadata listings' },
  { description: 'a weak media listing', weakMount: '/unsafe-films' },
  { description: 'a weak metadata listing', weakMount: '/unsafe-art' },
  { description: 'a media enumeration failure', failingMount: '/unsafe-films' },
  { description: 'a metadata enumeration failure', failingMount: '/unsafe-art' },
  { description: 'an explicitly mixed video folder', mixed: true },
]) test('postgres: UnsafeFast preserves neighboring movies and their sidecars with ' + description, {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const fixture = await setupChildrenFixture(t);
  const { database, store, library, stateRoot, storage, vfs, identityMap } = fixture;
  const media = '/unsafe-films', metadata = '/unsafe-art', metadataIdentityMap = new IdentityAccessMap();
  const mediaFiles = ['Film.mkv', 'Film.cd2.mkv'];
  const inferred = ['Film.srt', 'Film.en.srt', 'Film.en.forced.srt', 'Film.fr.srt', 'Film.nfo'];
  // The Spanish and German videos each have subtitles stored on the other mount.
  const mediaPeers = ['FILM.MKV', 'FILM.en.srt', 'Filmography.mkv', 'Filmography.en.srt',
    'Film.es.mkv', 'Film.de.srt', 'Film.de.forced.srt'];
  const metadataPeers = ['Film.de.mkv', 'Film.es.srt', 'Film.es.forced.srt', 'FILM-poster.jpg', 'Filmography.nfo'];
  const hiddenVideos = ['Film.en.mkv', 'Film.mp4'];
  const volumes = [
    { mount: media, map: identityMap, owned: mediaFiles, peers: mediaPeers },
    { mount: metadata, map: metadataIdentityMap, owned: ['Film.mkv'], peers: metadataPeers },
  ];
  for (const { mount, map, owned, peers } of volumes) {
    const instanceId = mount.slice(1), adapter = await storage.createInstance(instanceId, 'memory', {});
    vfs.mount({ path: mount, instanceId, capabilities: { mkdir: true, create: true, replace: true, delete: true } });
    map.addPrefix({ identityRoot: '/unsafe-library', accessRoot: mount, style: 'posix',
      caseSensitive: true, returnAccess: 'Separate case-sensitive movie and metadata mounts' });
    await vfs.mkdir(mount + '/films');
    await vfs.mkdir(mount + '/second');
    for (const name of [...owned, ...inferred, ...peers, ...(mount === weakMount ? hiddenVideos : [])]) {
      const target = mount + '/films/' + name;
      await vfs.write(target, Buffer.from(target));
    }
    if (mount === weakMount) {
      const omitted = new Set([...hiddenVideos, 'Film.cd2.mkv', 'FILM.MKV', 'Filmography.mkv']);
      const listPage = adapter.listPage.bind(adapter);
      t.mock.method(adapter, 'listPage', async (directory: Parameters<(typeof adapter)['listPage']>[0], options: Parameters<(typeof adapter)['listPage']>[1]) => {
        const page = await listPage(directory, options);
        if (directory !== '/films') return page;
        return { ...page, entries: page.entries.filter(entry => !omitted.has(entry.name)),
          consistency: 'weak', snapshot: null, deletionSafe: false };
      });
    }
    const listing = await vfs.list(mount + '/films'), listed = new Set(listing.entries.map(entry => entry.name));
    assert.equal(listing.deletionSafe, mount !== weakMount);
    for (const name of ['Film.srt', 'Film.en.forced.srt']) assert.ok(listed.has(name), name);
    if (mount === weakMount) for (const name of hiddenVideos) {
      assert.equal((await vfs.stat(mount + '/films/' + name)).kind, 'file');
      assert.equal(listed.has(name), false, name);
    }
  }
  const secondMedia = media + '/second/Other.mkv', secondMetadata = metadata + '/second/Other.mkv';
  const secondPeers = [media + '/second/Other.es.srt', metadata + '/second/Other.es.mkv'];
  const outsideParts = [media + '/Films/FILM.MKV', media + '/other/FILM.MKV'];
  for (const folder of [media + '/Films', media + '/other']) await vfs.mkdir(folder);
  for (const target of [secondMedia, secondMetadata, ...secondPeers, ...outsideParts]) {
    await vfs.write(target, Buffer.from(target));
  }
  const ids = ['BE850000-0000-0000-0000-000000000001', 'BE850000-0000-0000-0000-000000000002', 'BE850000-0000-0000-0000-000000000003'];
  const secondId = 'BE850000-0000-0000-0000-000000000004';
  const names = ['Film.mkv', 'FILM.MKV', 'Filmography.mkv'];
  const items: Parameters<typeof fixture.seed>[0]['items'] = names.map((name, index) => ({
    key: name, type: 'Movie', Id: ids[index], Name: name, Path: '/unsafe-library/films/' + name,
    IsMovie: true, VideoType: 'VideoFile', IsInMixedFolder: mixed,
    AdditionalParts: index === 0 ? ['/unsafe-library/films/Film.cd2.mkv', '/unsafe-library/Films/FILM.MKV', '/unsafe-library/other/FILM.MKV'] : [],
  }));
  items.push({ key: 'other', type: 'Movie', Id: secondId, Path: '/unsafe-library/second/Other.mkv', IsMovie: true, VideoType: 'VideoFile' });
  await fixture.seed({ target: names[0], items });
  const externalData = new ExternalDataManager({ fileSystem: testFileSystem, store, vfs, identityMap,
    dataPath: path.join(stateRoot, 'data'), metadataPath: path.join(stateRoot, 'metadata') });
  library.unsafeItemDeletion = new UnsafeItemDeletionService({ store, library, itemCreation: library.itemCreation!, externalData, vfs, identityMap, metadataIdentityMap });
  const remove = () => library.deleteQueryItemsUnsafeFast({ ids: [ids[0], secondId] }, { deleteSourceFiles: true });
  if (failingMount) {
    const adapter = storage.getInstance(failingMount.slice(1)), listPage = adapter.listPage.bind(adapter);
    const failure = Object.assign(new Error('Controlled directory enumeration failure.'), { code: 'unavailable' });
    t.mock.method(adapter, 'listPage', async (directory: Parameters<(typeof adapter)['listPage']>[0], options: Parameters<(typeof adapter)['listPage']>[1]) => {
      if (directory === '/films') throw failure;
      return listPage(directory, options);
    });
    await assert.rejects(remove(), error => error === failure);
  } else {
    await remove();
  }
  const removed: Array<string | Error | undefined> = [], retained = [...secondPeers, ...outsideParts];
  const selectedTargets = failingMount ? retained : removed;
  selectedTargets.push(secondMedia, secondMetadata);
  const inferredTargets = weakMount ? retained : selectedTargets;
  for (const { mount, owned, peers } of volumes) {
    const at = (name: unknown) => mount + '/films/' + name;
    selectedTargets.push(...owned.map(at));
    retained.push(...peers.map(at));
    inferredTargets.push(...inferred.map(at));
    if (mount === weakMount) retained.push(...hiddenVideos.map(at));
  }
  for (const target of retained) {
    await assert.doesNotReject(async () => {
      const handle = await vfs.openRead(target);
      try { assert.equal(await text(Readable.from(handle.stream)), target); }
      finally { await handle.close(); }
    }, 'Expected original bytes to survive at ' + target);
  }
  for (const target of removed) await assert.rejects(vfs.stat((target as string)), { code: 'not-found' }, target);
  const remainingIds = failingMount ? [...ids, secondId] : ids.slice(1);
  assert.deepEqual(new Set((await database.rows('BaseItems', { columns: ['Id'] })).map(row => idKey(row.Id))), new Set(remainingIds.map(idKey)));
});

for (const mode of ['dedicated directory', 'shared files', 'relative identity']) test('postgres: UnsafeFast uses the movie ID binding for ' + mode, {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const { runtime, database, programDataPath } = await createMetadataHttpFixture(t);
  const libraryRoot = path.join(programDataPath, 'bound-library'), actualRoot = path.join(programDataPath, 'bound-actual');
  const mounts = ['prefix', 'media', 'art'];
  const volume = (name: string) => path.resolve(programDataPath, '../binding-volumes', name);
  const initialContents = { prefix: ['Film.mkv', 'Film.srt'], media: ['Actual.mkv', 'Actual.en.srt'], art: ['Actual.mkv', 'Actual.fr.srt'] };
  const contents: typeof initialContents & { [key: string]: Array<string> } = initialContents;
  if (mode === 'shared files') {
    contents.prefix.push('Film.cd2.mkv');
    contents.media.push('Film.mkv', 'Film.en.srt', 'Film.cd2.mkv');
    contents.art.push('Film.fr.srt', 'Film.cd2.mkv');
  } else {
    contents.media.push('poster.jpg');
    contents.art.push('poster.jpg');
  }
  for (const mount of mounts) {
    await mkdir(path.join(volume(mount), 'Screening'), { recursive: true });
    for (const name of contents[mount]) await writeFile(path.join(volume(mount), 'Screening', name), mount + '/' + name);
  }
  const base = runtime.storage.configuration();
  const prefix = (identityRoot: string, area: string, purpose: string) => ({ identityRoot, accessRoot: '/bound-' + area, purpose,
    style: process.platform === 'win32' ? 'windows' : 'posix', returnAccess: 'Isolated item binding regression' });
  await runtime.storage.configure({ ...base,
    instances: [...base.instances, ...mounts.map(name => ({ id: 'bound-' + name, type: 'local', config: { root: volume(name), writable: true } }))],
    mounts: [...base.mounts, ...mounts.map(name => ({ instanceId: 'bound-' + name, path: '/bound-' + name, capabilities: { delete: true } }))],
    prefixes: [...base.prefixes, prefix(libraryRoot, 'prefix', 'library'), prefix(actualRoot, 'media', 'library'), prefix(actualRoot, 'art', 'metadata')],
    bindings: [...base.bindings ?? [], { itemId: metadataMovieId, accessPath: '/bound-media/Screening/Actual.mkv' }],
  });
  const identity = mode === 'relative identity' ? 'Film.mkv' : path.join(libraryRoot, 'Screening', 'Film.mkv');
  const [movie] = await database.rows('BaseItems', { where: { Id: metadataMovieId } });
  const parts = mode === 'shared files' ? [path.join(libraryRoot, 'Screening', 'Film.cd2.mkv')] : [];
  await database.update('BaseItems', { Id: metadataMovieId }, { Path: identity, IsInMixedFolder: false,
    Data: JSON.stringify({ ...JSON.parse(movie.Data!), AdditionalParts: parts }) });
  await runtime.library.deleteQueryItemsUnsafeFast({ ids: [metadataMovieId] }, { deleteSourceFiles: true });
  assert.deepEqual(await database.rows('BaseItems', { where: { Id: metadataMovieId } }), []);
  for (const name of contents.prefix) assert.equal(await readFile(path.join(volume('prefix'), 'Screening', name), 'utf8'), 'prefix/' + name);
  for (const mount of ['media', 'art']) {
    const directory = path.join(volume(mount), 'Screening');
    if (mode === 'dedicated directory') { await assert.rejects(stat(directory), { code: 'ENOENT' }); continue; }
    const remaining = contents[mount].filter((name) => mode === 'relative identity' ? name !== 'Actual.mkv' : name.startsWith('Film.'));
    assert.deepEqual((await readdir(directory)).sort(), remaining.sort());
    for (const name of remaining) assert.equal(await readFile(path.join(directory, name), 'utf8'), mount + '/' + name);
  }
});

test('postgres: an admitted UnsafeFast batch keeps its media and metadata volumes when their mounts change', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 90000,
}, async t => {
  const { runtime, database, programDataPath } = await createMetadataHttpFixture(t);
  const identity = path.join(programDataPath, 'bulk-switch-media'), source = path.join(identity, 'Film.mkv');
  const areas = ['library', 'metadata'], names = ['Film.mkv', 'Film.en.srt'];
  const root = (generation: string, area: string) => path.resolve(programDataPath, '../bulk-volumes', generation, area);
  for (const generation of ['original', 'replacement']) for (const area of areas) {
    await mkdir(root(generation, area), { recursive: true });
    for (const name of names) await writeFile(path.join(root(generation, area), name), generation);
  }
  const base = runtime.storage.configuration();
  const configuration = (generation: string) => ({
    ...base,
    instances: [...base.instances, ...areas.map(area => ({ id: 'bulk-' + area, type: 'local', config: { root: root(generation, area), writable: true } }))],
    mounts: [...base.mounts, ...areas.map(area => ({ instanceId: 'bulk-' + area, path: '/bulk-' + area, capabilities: { delete: true } }))],
    prefixes: [...base.prefixes, ...areas.map(area => ({ identityRoot: identity, accessRoot: '/bulk-' + area, purpose: area,
      style: process.platform === 'win32' ? 'windows' : 'posix', returnAccess: 'Bulk deletion fixture' }))],
  });
  await runtime.storage.configure(configuration('original'));
  await database.update('BaseItems', { Id: metadataMovieId }, { Path: source, IsInMixedFolder: true });
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), assets = runtime.unsafeItemDeletion!.assets;
  const statSource = assets.stat.bind(assets);
  let visits = 0;
  t.mock.method(assets, 'stat', async (filename: Parameters<(typeof assets)['stat']>[0], ...options: Parameters<typeof statSource> extends [unknown, ...infer Rest] ? Rest : never) => {
    if (filename === source && ++visits === 2) { entered.resolve(); await resume.promise; }
    return statSource(filename, ...options);
  });
  const removal = runtime.library.deleteQueryItemsUnsafeFast({ ids: [metadataMovieId] }, { deleteSourceFiles: true });
  let switching: ReturnType<typeof runtime.storage.configure> | undefined;
  try {
    await Promise.race([entered.promise, removal.then(() => assert.fail('Deletion completed before the prepared source was inspected'))]);
    switching = runtime.storage.configure(configuration('replacement'));
    // Publication precedes runtime observers, some of which may need the same
    // database writer as the held deletion.
    const waitForPublication = async () => {
      while (runtime.storage.configuration().instances.find(instance => instance.id === 'bulk-library')!.config.root !== root('replacement', 'library')) {
        await delay(10, undefined, { signal: t.signal, ref: false });
      }
    };
    await Promise.race([switching, waitForPublication()]);
    assert.equal(await runtime.storage.mediaFileSystem.readFile(source, 'utf8'), 'replacement');
  } finally {
    resume.resolve();
    await Promise.all([removal, switching]);
  }
  for (const area of areas) for (const name of names) {
    await assert.rejects(readFile(path.join(root('original', area), name)), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(root('replacement', area), name), 'utf8'), 'replacement');
  }
  assert.deepEqual(await database.rows('BaseItems', { where: { Id: metadataMovieId } }), []);
});

for (const mode of ['complete', 'late-preparation-failure']) test('postgres: UnsafeFast keeps a multi-page batch relational: ' + mode, {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const value = await setupChildrenFixture(t), { database, store, library, stateRoot, configuration: _configuration } = value;
  const creator = new ItemCreationService({ store, library, linkedChildren:value.linkedChildren,loadContext:value.loadContext });
  t.after(() => creator.close());
  const external = new ExternalDataManager({fileSystem: testFileSystem,  store, dataPath: path.join(stateRoot, 'data'), metadataPath: path.join(stateRoot, 'metadata') });
  const service = new UnsafeItemDeletionService({ store, library, itemCreation: creator, externalData: external });
  const source = native!.observations.find((sample) => sample.sample === 'sources-kept')!.before.rows.find((row) => row.Name === 'First');
  const count = mode === 'complete' ? 1000 : 257;
  await database.client.query({ text: `INSERT INTO "BaseItems" SELECT (jsonb_populate_record(NULL::"BaseItems", $1::jsonb
    || jsonb_build_object('Id', chr(92)||'x'||encode(convert_to('ba370000-0000-0000-0000-'||lpad(position::text,12,'0'),'UTF8'),'hex'),
      'Name', chr(92)||'x'||encode(convert_to('Batch'||lpad(position::text,4,'0'),'UTF8'),'hex'), 'SortName', chr(92)||'x'||encode(convert_to(lpad(position::text,4,'0'),'UTF8'),'hex'),
      'Path', CASE WHEN $3::boolean AND position = $2 THEN NULL ELSE chr(92)||'x'||encode(convert_to($4::text||'/'||position::text,'UTF8'),'hex') END))).*
    FROM generate_series(1, $2) position`, values: [encode(Object.fromEntries(tableDefinition('BaseItems').columns.map(column=>[column.name,column.type==='TEXT'&&(source! as Record<string, unknown>)[column.name]!=null?'\\x'+nativeTextBytes((source! as Record<string, unknown>)[column.name]).toString('hex'):(source! as Record<string, unknown>)[column.name]] as const))), count, mode !== 'complete', path.join(stateRoot, 'metadata', 'Genre')] });
  const marker = path.join(stateRoot, 'metadata/Genre/1/marker.txt');
  await mkdir(path.dirname(marker), { recursive: true }); await writeFile(marker, 'prepared root');
  let maxReturned = 0, maxHydrated = 0, hydrationPages = 0, externalCalls = 0, transactions = 0, events = 0;
  const load = library.load.bind(library), transaction = store.transaction.bind(store), deleteFiles = external.deleteItemFiles.bind(external);
  library.load = (db, user, options) => { maxHydrated = Math.max(maxHydrated, options!.baseRows!.length); hydrationPages++; return load(db, user, options); };
  store.transaction = (...args) => { transactions++; return transaction(...args); };
  external.deleteItemFiles = (...args) => { externalCalls++; return deleteFiles(...args); };
  library.on('ItemRemoved', ({ Item }) => { assert.equal(Item.Name, 'Batch' + String(++events).padStart(4, '0')); });
  await store.serializeWrites(async db => {
    const query = db.client.query.bind(db.client);
    db.client.query = async <Row extends object>(...args: PostgresQueryArguments) => { const result = await query<Row>(...args); maxReturned = Math.max(maxReturned, result.rows?.length ?? 0); return result; };
    try {
      const action = () => service.deleteQueryItems({ includeitemtypes: ['Genre'], sortby: ['SortName'] }, { deleteSourceFiles: mode !== 'complete' });
      if (mode === 'complete') await action(); else await assert.rejects(action, error => {
        t.diagnostic(encode({ failure: { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), code: failureProperty(error, 'code'), status: failureProperty(error, 'status') } }));
        return true;
      });
    } finally { db.client.query = query; }
    assert.deepEqual((await query("SELECT relname FROM pg_class WHERE relnamespace = pg_my_temp_schema() AND relname LIKE 'mm_%'")).rows, []);
  });
  assert.ok(maxReturned <= 128, `Maximum PostgreSQL result size: ${maxReturned}`);
  assert.ok(maxHydrated <= 128); assert.equal(hydrationPages, Math.ceil(count / 128));
  assert.equal(transactions, mode === 'complete' ? 1 : 0); assert.equal(externalCalls, mode === 'complete' ? count : 0);
  assert.equal(events, mode === 'complete' ? count : 0);
  assert.equal(Number((await database.client.query('SELECT count(*) FROM "BaseItems"')).rows[0].count), mode === 'complete' ? 0 : count);
  assert.equal(await readFile(marker, 'utf8'), 'prepared root', 'Kept sources and a failed whole-batch preparation preserve the marker.');
});

test('postgres: UnsafeFast preserves containing directory and siblings when deleting a non-mixed extra or owned part', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const { database, store, library, stateRoot, seed, storage, vfs, identityMap } = await setupChildrenFixture(t);
  await storage.createInstance('extra-batch', 'memory', {});
  vfs.mount({ path: '/extra-batch', instanceId: 'extra-batch', capabilities: { mkdir: true, create: true, replace: true, delete: true } });
  identityMap.addPrefix({ identityRoot: '/films-extra', accessRoot: '/extra-batch', style: 'posix', returnAccess: 'Controlled extra deletion' });
  await vfs.mkdir('/extra-batch/Film');
  await vfs.write('/extra-batch/Film/Film.mkv', Buffer.from('primary'));
  await vfs.write('/extra-batch/Film/poster.jpg', Buffer.from('poster'));
  await vfs.write('/extra-batch/Film/Film-trailer.mkv', Buffer.from('trailer'));
  await vfs.write('/extra-batch/Film/Film-trailer.nfo', Buffer.from('<trailer />'));
  const primaryId = nativeGuid(randomUUID()), extraId = nativeGuid(randomUUID());
  await seed({ target: 'primary', items: [
    { key: 'primary', type: 'Movie', Id: primaryId, Path: '/films-extra/Film/Film.mkv' },
    { key: 'extra', type: 'Video', Id: extraId, Path: '/films-extra/Film/Film-trailer.mkv' },
  ] });
  await database.update('BaseItems', { Id: extraId }, { OwnerId: primaryId, ExtraType: 2, IsInMixedFolder: false });
  const externalData = new ExternalDataManager({ fileSystem: testFileSystem, store, vfs, identityMap, metadataPath: path.join(stateRoot, 'metadata') });
  const service = new UnsafeItemDeletionService({ store, library, itemCreation: library.itemCreation!, externalData, vfs, identityMap });
  await service.deleteQueryItems({ ids: [extraId] }, { deleteSourceFiles: true });
  await assert.rejects(vfs.stat('/extra-batch/Film/Film-trailer.mkv'), { code: 'not-found' });
  await assert.rejects(vfs.stat('/extra-batch/Film/Film-trailer.nfo'), { code: 'not-found' });
  assert.equal((await vfs.stat('/extra-batch/Film/Film.mkv')).kind, 'file');
  assert.equal((await vfs.stat('/extra-batch/Film/poster.jpg')).kind, 'file');
});
