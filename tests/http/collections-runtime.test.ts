import { requireFixture } from '../helpers/required-fixture.ts';

import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createTestRuntime } from '../helpers/runtime.ts';
import { PostgresDatabase } from '../../src/database/postgres.js';
import type { ScheduledTaskResult } from '../../src/tasks/refresh-library-task.js';
import { idKey } from '../../src/library/records.js';
import { editCollection, observeCollectionEdit } from '../../src/library/collection-edit.js';
import { MetadataItemChangedError } from '../../src/metadata/metadata-baseline.js';
import { readTestLinkIds, captureTestEvent } from '../library/collection-test-consumers.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';

const enabled = { skip: !postgresTestConnectionString };
const movieIds = ['cb100000-0000-0000-0000-000000000001', 'cb100000-0000-0000-0000-000000000002'];
const missingId = 'cb100000-0000-0000-0000-000000000099';

async function setup(t: import('node:test').TestContext, { baseUrl = '', refresh = false }: { baseUrl?: string; refresh?: boolean } = {}) {
  const output = validationOutputRoot(); await fs.mkdir(output, { recursive: true });
  const root = await fs.mkdtemp(path.join(output, 'collections-http-'));
  const programDataPath = path.join(root, 'program'), dataPath = path.join(programDataPath, 'data'), metadataPath = path.join(programDataPath, 'metadata'), configurationDirectoryPath = path.join(root, 'config');
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | Awaited<ReturnType<typeof PostgresDatabase.open>>, runtime: Awaited<ReturnType<typeof createTestRuntime>>;
  t.after(async () => {
    const failures = [];
    for (const cleanup of [() => runtime?.close(), () => dropPostgresTestDatabase(database), async () => {
      assert.equal(path.dirname(root), output); assert.ok(path.basename(root).startsWith('collections-http-'));
      await fs.rm(root, { recursive: true, force: true });
    }]) try { await cleanup(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Collection HTTP cleanup failed.');
  });
  await fs.mkdir(configurationDirectoryPath, { recursive: true });
  await fs.writeFile(path.join(configurationDirectoryPath, 'system.xml'), '<ServerConfiguration><ContentTypes/></ServerConfiguration>');
  database = await createPostgresTestDatabase(null, 'collections_http');
  for (const [index, Id] of movieIds.entries()) await database.insert('BaseItems', postgresTestRow('BaseItems', {
    Id, Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Name: `Movie ${index + 1}`, SortName: `movie ${index + 1}`,
    Path: `Z:\\CollectionHttp\\Movie${index + 1}.mkv`, MediaType: 'Video', IsMovie: true, Data: '{}', OfficialRating: index ? 'R' : 'PG',
    DateCreated: '2026-10-13 00:00:00.0000000', DateModified: '2026-10-13 00:00:00.0000000',
  }));
  const configuration = { UICulture: 'en-US', IsStartupWizardCompleted: true, EnableCaseSensitiveItemIds: true };
  const errors: unknown[] = [], events: { ids: unknown; event?: undefined | string; id?: undefined | string }[] = [], queued: { id: string; options: undefined | import('../../src/metadata/refresh-host.js').InternalRefreshOptions; priority: undefined | number }[] = [], added: string[] = [], pendingEvents: Array<Promise<void>> = [];
  const create = async () => {
    runtime = await createTestRuntime({ database, configuration, networkConfiguration: { BaseUrl: baseUrl }, programDataPath, dataPath, metadataPath, configurationDirectoryPath,
      serverId: 'collections-http', onError: error => errors.push(error) });
    t.mock.method(runtime.libraryConfiguration!, 'sleep', async () => {});
    // Queue execution is covered by its own host tests; record the admission
    // after real Collection manager, XML and repository completion here.
    if (!refresh) runtime.metadata!.queue = async (id, options, priority) => { queued.push({ id: idKey(id), options, priority }); };
    runtime.library.on('ItemAdded', value => { if (value.Item.Type === 'BoxSet') added.push(idKey(value.Item.Id)); });
    for (const event of ['CollectionCreated', 'ItemsAddedToCollection', 'ItemsRemovedFromCollection'] as const) runtime.collections!.on(event,
      value => {
        const entry: { ids: unknown; event?: string; id?: string; } = { event, id: idKey(value.Collection.Id), ids: undefined as string[] | undefined }; events.push(entry);
        if (value.Items) pendingEvents.push(captureTestEvent(value.Items).then(ids => { entry.ids = ids; }));
      });
    return `http://127.0.0.1:${runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port}${baseUrl}`;
  };
  let origin = await create();
  const apiKey = await runtime!.apiKeys.create('Collection HTTP fixture');
  const headers = { Authorization: `MediaBrowser Token="${apiKey.AccessToken}"` };
  const request = async (suffix: string, { method = 'POST', authHeaders = headers, ...options }: { method?: string; authHeaders?: { Authorization?: string } } = {}) => {
    const response = await fetch(origin + suffix, { method, headers: authHeaders, ...options });
    const text = await response.text(); let body = null; try { body = JSON.parse(text); } catch { }
    await Promise.all(pendingEvents);
    return { status: response.status, body, text, etag: response.headers.get('etag') };
  };
  const links = async (value: string) => (await database.rows('LinkedChildren', { where: { ParentId: value }, orderBy: [{ column: 'SortOrder', direction: 'ASC' }] })).map(row => idKey(row.ChildId));
  return { root, programDataPath, dataPath, events, queued, errors, added, request, links, headers,
    get database() { return database; }, get runtime() { return runtime; },
    async reopen() {
      const schema = database.schemaName; await runtime.close();
      database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema }); origin = await create();
    } };
}

test('postgres: shutdown during a library refresh releases the user root loaded before the read transaction commits', enabled, async t => {
  const { runtime, request } = await setup(t);
  const loaded = Promise.withResolvers<AbortSignal>(), resume = Promise.withResolvers<void>(), completed = Promise.withResolvers<ScheduledTaskResult>();
  const deadline = delay(45000, undefined, { ref: false }).then(() => { throw new Error('Library scan shutdown did not reach its checkpoint.'); });
  type Snapshot = { dispose(): unknown; liveUserRoot: unknown };
  function isSnapshot(value: unknown): value is Snapshot {
    return value !== null && typeof value === 'object' && 'dispose' in value && typeof value.dispose === 'function'
      && 'liveUserRoot' in value && Boolean(value.liveUserRoot);
  }
  let snapshot: Snapshot | undefined, disposals = 0;
  runtime.tasks.on('completed', ({ Result }) => { if (Result?.Key === 'RefreshLibrary') completed.resolve(Result); });
  const run = runtime.store.run.bind(runtime.store);
  t.mock.method(runtime.store, 'run', (...[operation, options]: Parameters<typeof run>) => {
    const signal = options?.signal;
    if (!options?.readOnly || !signal) return run(operation, options);
    return run(async (db) => {
      const result = await operation(db);
      if (!snapshot && isSnapshot(result)) {
        snapshot = result;
        const dispose = result.dispose.bind(result);
        result.dispose = async (...args: Parameters<typeof dispose>) => { disposals++; return dispose(...args); };
        loaded.resolve(signal);
        await resume.promise;
      }
      return result;
    }, options);
  });
  let closing: ReturnType<typeof runtime.close> | undefined;
  try {
    assert.equal((await request('/Library/Refresh')).status, 204);
    const signal = await Promise.race([loaded.promise, deadline]);
    assert.equal(snapshot!.liveUserRoot, runtime.libraryScanHost!.userRootFolder);
    closing = runtime.close();
    if (!signal.aborted) await Promise.race([new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })), deadline]);
    resume.resolve();
    assert.equal((await Promise.race([completed.promise, deadline])).Status, 'Aborted');
    assert.equal(disposals, 1, 'The cancelled scan must release the library snapshot that owns the hosted user root.');
    await Promise.race([closing, deadline]);
  } finally {
    resume.resolve();
    // Release a leaked snapshot after the assertion so a regression can still tear down its PostgreSQL schema.
    if (snapshot && !disposals) await snapshot.dispose();
    await closing;
  }
});

test('Emby membership edits rehydrate an unloaded cached collection and retain unrelated members', enabled, async t => {
  const state = await setup(t);
  const create = async () => {
    const response = await state.request('/emby/Collections?Name=Rehydration');
    assert.equal(response.status, 200);
    const cached = await state.runtime.itemCreation!.getItemById(response.body.Id);
    assert.ok(cached);
    assert.equal(cached.LinkedChildrenLoaded, false);
    return cached;
  };
  const first = await create();
  const items = '/emby/Collections/' + idKey(first.Id) + '/Items';
  assert.equal((await state.request(items + '?Ids=' + movieIds[0])).status, 204);
  const second = await create();
  assert.equal(second.Id, first.Id);
  assert.deepEqual(await state.links(first.Id), [idKey(movieIds[0])]);
  assert.equal((await state.request(items + '?Ids=' + movieIds[1])).status, 204);
  assert.deepEqual(await state.links(first.Id), movieIds.map(idKey));
  assert.deepEqual(await readTestLinkIds(second), movieIds.map(idKey));
  const third = await create();
  assert.equal((await state.request(items + '/Delete?Ids=' + movieIds[0])).status, 204);
  assert.deepEqual(await state.links(first.Id), [idKey(movieIds[1])]);
  assert.deepEqual(await readTestLinkIds(third), [idKey(movieIds[1])]);
  assert.deepEqual(state.errors, []);
});

test('a late BoxSet refresh never publishes a temporary empty list or restores removed members', {
  ...enabled, timeout: 60000,
}, async t => {
  const state = await setup(t);
  const manager = state.runtime.collections!;
  const created = await manager.create({ Name: 'Concurrent members', ItemIdList: movieIds });
  const current = await state.runtime.itemCreation!.getItemById(created.Id);
  assert.ok(current?.LinkedChildrenLoaded);
  const first = current.LinkedChildren;
  const read = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const load = manager.linkedChildren.load.bind(manager.linkedChildren);
  let pending = true;
  t.mock.method(manager.linkedChildren, 'load', async (...args: Parameters<typeof load>) => {
    const snapshot = await load(...args);
    if (pending && idKey(args[1]) === idKey(created.Id)) {
      pending = false;
      read.resolve();
      await resume.promise;
    }
    return snapshot;
  });
  const refresh = async () => manager.loadContext.withContext(current.Id, { draft: current, collectionRefresh: true },
    loaded => readTestLinkIds(loaded.item));
  const deadline = delay(30000, undefined, { ref: false }).then(() => { throw new Error('Membership checkpoint not reached'); });
  const stale = refresh();
  try {
    await Promise.race([read.promise, stale, deadline]);
    assert.equal(pending, false);
    assert.equal(current.LinkedChildrenLoaded, true);
    assert.equal(current.LinkedChildren, first);
    const removal = await state.request('/emby/Collections/' + idKey(current.Id) + '/Items/Delete?Ids=' + movieIds[0]);
    assert.equal(removal.status, 204);
    assert.deepEqual(await state.links(current.Id), [idKey(movieIds[1])]);
  } finally { resume.resolve(); }
  await assert.rejects(stale, MetadataItemChangedError);
  assert.deepEqual(await readTestLinkIds(current), [idKey(movieIds[1])]);
  assert.deepEqual(await refresh(), [idKey(movieIds[1])]);

  // The opposite interleaving starts reading after the edit has published
  // its in-memory change but before the repository has committed it.
  const publishing = Promise.withResolvers<void>(), save = Promise.withResolvers<void>();
  const update = manager.updateRepository.bind(manager);
  t.mock.method(manager, 'updateRepository', async (...args: Parameters<typeof update>) => {
    publishing.resolve();
    await save.promise;
    return update(...args);
  });
  const removeLast = manager.remove(current.Id, [movieIds[1]]);
  try {
    await Promise.race([publishing.promise, removeLast, deadline]);
    await assert.rejects(refresh(), MetadataItemChangedError);
    assert.deepEqual(await readTestLinkIds(current), []);
  } finally { save.resolve(); }
  await removeLast;
  assert.deepEqual(await state.links(current.Id), []);
  assert.deepEqual(await refresh(), []);
  assert.deepEqual(state.errors, []);
});

test('rapid collection edits retain the last membership after the background queue drains', enabled, async t => {
  const state = await setup(t, { refresh: true });
  // The real refresh checks .ignore above the generated collection. Give it
  // an isolated read-only ancestor tree, separate from media access.
  const ancestors = path.join(state.root, 'empty-ancestors');
  await fs.mkdir(ancestors);
  const config = state.runtime.storage.configuration(), style = process.platform === 'win32' ? 'windows' : 'posix';
  config.instances.push({ id: 'ancestors', type: 'local', config: { root: ancestors, writable: false } });
  config.mounts.push({ path: '/ancestors', instanceId: 'ancestors', capabilities: {} });
  config.ignorePrefixes = [{ identityRoot: path.parse(state.root).root, accessRoot: '/ancestors', style,
    caseSensitive: style === 'posix', returnAccess: 'Known empty ancestors of the isolated collection.' }];
  await state.runtime.storage.configure(config);
  const created = await state.request('/Collections?name=Edits&ids=' + movieIds[0]);
  assert.equal(created.status, 200);
  const id = created.body.Id, items = `/Collections/${id}/Items?ids=`;
  assert.equal((await state.request(items + movieIds[0], { method: 'DELETE' })).status, 204);
  assert.deepEqual(await state.links((await state.runtime.itemCreation!.getItemById(id))!.Id), []);
  assert.equal((await state.request(items + movieIds[1])).status, 204);
  await state.runtime.metadata!.drain();
  const collection = await state.runtime.itemCreation!.getItemById(id);
  assert.deepEqual(await state.links(collection!.Id), [idKey(movieIds[1])]);
  assert.deepEqual(state.errors, []);
});

test('independent edits can interrupt snapshot reads without consuming the one save retry', {
  ...enabled, timeout: 60000,
}, async t => {
  const state = await setup(t);
  const manager = state.runtime.collections!;
  const item = await manager.create({ Name: 'Read admission', ItemIdList: movieIds });
  const waiting = Promise.withResolvers<void>(), finished = Promise.withResolvers<void>();
  const options = { ForceSave: true, MetadataRefreshMode: 'FullRefresh' };
  let admitted = 0, started = 0;
  state.runtime.metadata!.queue = async (id, current, priority, { ready } = {}) => {
    assert.equal(id, item.Id);
    assert.equal(current, options);
    assert.equal(priority, 0);
    if (++admitted === 2) waiting.resolve();
    await ready;
    const check = observeCollectionEdit(item);
    ++started;
    if (started === 2) throw new MetadataItemChangedError(item.Id);
    if (started === 3) await editCollection(item, () => undefined);
    check();
    finished.resolve();
  };
  await editCollection(item, async () => {
    manager.queueCollection(item, options);
    await waiting.promise;
    await delay(0);
    assert.equal(started, 1, 'a retried read must wait for the overlapping edit');
  });
  await finished.promise;
  assert.equal(admitted, 4);
  assert.equal(started, 4);
  assert.deepEqual(state.errors, []);
});

test('background collection refresh only retries its own stale item once and reports a repeated failure', enabled, async t => {
  const state = await setup(t);
  const failures: Error[] = [];
  state.runtime.metadata!.queue = async reference => {
    const failure = new MetadataItemChangedError(typeof reference === 'string' ? reference : reference.Id);
    failures.push(failure);
    throw failure;
  };
  assert.equal((await state.request('/Collections?name=Conflict')).status, 200);
  assert.equal(failures.length, 2);
  assert.deepEqual(state.errors, [failures[1]]);
  state.runtime.metadata!.queue = async () => { throw new MetadataItemChangedError(missingId); };
  assert.equal((await state.request('/Collections?name=Unrelated')).status, 200);
  assert.equal(state.errors.length, 2);
  assert.ok(state.errors[1] instanceof MetadataItemChangedError);
  assert.equal(state.errors[1].itemId, missingId);
});

test('postgres: Collection HTTP create/add/remove persists actual rows, XML, events and survives restart under BaseUrl', enabled, async t => {
  const state = await setup(t, { baseUrl: '/media' });
  const created = await state.request('/Collections?name=HTTP%20Collection&isLocked=true&parentId=' + missingId);
  assert.equal(created.status, 200); const collectionId = created.body.Id;
  assert.match(collectionId, /^[0-9a-f]{32}$/);
  const collection = await state.runtime.itemCreation!.getItemById(collectionId);
  assert.equal(collection!.Name, 'HTTP Collection'); assert.equal(collection!.IsLocked, true);
  assert.notEqual(idKey(collection!.ParentId), idKey(missingId), 'The native manager ignores ParentId.');
  const add = await state.request(`/Collections/${collectionId}/Items?ids=${movieIds[0]},bad,${movieIds[0]},${movieIds[1]}`);
  assert.equal(add.status, 204); assert.equal(add.text, '');
  assert.deepEqual(await state.links(collection!.Id), movieIds.map(idKey));
  assert.deepEqual(await readTestLinkIds(collection!), [movieIds[0], movieIds[0], movieIds[1]].map(idKey));
  assert.equal(collection!.OfficialRating, 'PG');
  const filename = path.join(collection!.Path!, 'collection.xml');
  assert.match(await fs.readFile(filename, 'utf8'), /Movie1\.mkv/);
  assert.equal((await state.request(`/Collections/${collectionId}/Items?ids=${movieIds[0]}`, { method: 'DELETE' })).status, 204);
  assert.deepEqual(await state.links(collection!.Id), movieIds.map(idKey), 'Only the first matching live linked child is removed.');
  assert.deepEqual(state.events.map(value => value.event), ['CollectionCreated', 'ItemsAddedToCollection', 'ItemsRemovedFromCollection']);
  assert.deepEqual(state.events[1].ids, [movieIds[0], movieIds[0], movieIds[1]].map(idKey));
  assert.equal(state.queued.length, 3); assert.equal(state.queued[1].options!.ForceSave, true);
  const xml = await fs.readFile(filename, 'utf8');
  await state.reopen();
  const cold = await state.runtime.itemCreation!.getItemById(collectionId);
  assert.deepEqual(await readTestLinkIds(cold!), movieIds.map(idKey));
  assert.equal(await fs.readFile(filename, 'utf8'), xml);
  assert.equal((await state.request(`/Collections/${collectionId}/Items`, { method: 'DELETE' })).status, 204);
  assert.deepEqual(await state.links(cold!.Id), movieIds.map(idKey));
});

test('postgres: Collection HTTP uses real user/device and API-key permissions before model binding and mutation', enabled, async t => {
  const state = await setup(t);
  const tokens: Partial<Record<string, { Authorization: string; }>> = {};
  for (const [name, policy] of [['ordinary', {}], ['manager', { EnableCollectionManagement: true }], ['admin', { IsAdministrator: true }]] satisfies [unknown, unknown][]) {
    const dto = await state.runtime.users.createUser({ Name: name, Password: 'Isolated password' });
    const user = requireFixture(await state.runtime.users.getUser(dto.Id), 'persisted test user');
    await state.runtime.users.updatePolicy(dto.Id, { ...user.Policy, ...policy });
    const login = await state.runtime.authentication.login({ Username: name, Pw: 'Isolated password' },
      { Client: 'Collection HTTP', Device: 'Isolated', DeviceId: 'collection-' + name, Version: '1' }, { remoteEndPoint: '127.0.0.1' });
    tokens[name] = { Authorization: `MediaBrowser Token="${login.AccessToken}"` };
  }
  assert.equal((await state.request('/Collections?parentId=bad', { authHeaders: {} })).status, 401);
  assert.equal((await state.request('/Collections?parentId=bad', { authHeaders: tokens.ordinary })).status, 403);
  assert.equal(state.events.length, 0);
  for (const name of ['manager', 'admin']) assert.equal((await state.request('/Collections?name=' + name, { authHeaders: tokens[name] })).status, 200);
  assert.equal((await state.request('/Collections?name=ApiKey')).status, 200);
  assert.equal(state.events.length, 3);
  for (const name of ['manager', 'admin']) assert.equal((await state.request('/Collections?parentId=bad', { authHeaders: tokens[name] })).status, 400);
  const member = await state.request('/Collections?name=Review&ids=' + movieIds[0], { authHeaders: tokens.manager });
  assert.equal(member.status, 200);
  const path = '/Items/' + member.body.Id;
  const review = () => state.request(path + '/DeleteInfo', { method: 'GET', authHeaders: tokens.manager });
  const first = await review();
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { Paths: [] });
  assert.ok(first.etag);
  const remove = (tag: string) => {
    const authHeaders = { ...tokens.manager, 'If-Match': tag };
    return state.request(path, { method: 'DELETE', authHeaders });
  };
  assert.equal((await state.request('/Collections/' + member.body.Id + '/Items?ids=' + movieIds[1])).status, 204);
  assert.equal((await remove(first.etag)).status, 412);
  const next = await review();
  assert.equal(next.status, 200);
  assert.ok(next.etag && next.etag !== first.etag);
  assert.equal((await remove(next.etag)).status, 204);
  assert.equal((await review()).status, 404);
  for (const id of movieIds) assert.ok(await state.runtime.itemCreation!.getItemById(id));
});

test('postgres: Collection creation retains the persisted prefix when initial members fail after string-array binding', enabled, async t => {
  const state = await setup(t);
  for (const [name, ids, status] of [['MissingMember', movieIds[0] + ',' + missingId, 400], ['MalformedMember', movieIds[0] + ',bad', 500]] satisfies [unknown, unknown, unknown][]) {
    const response = await state.request(`/Collections?name=${name}&ids=${ids}`);
    assert.equal(response.status, status); assert.equal(response.text, 'Error processing request.');
    const [row] = await state.database.rows('BaseItems', { where: { Name: name } }); assert.ok(row);
    assert.equal(state.added.includes(idKey(row.Id)), true);
    assert.deepEqual(await state.links(row.Id), []);
    assert.equal((await fs.stat(path.join(state.dataPath, 'collections', name + ' [boxset]'))).isDirectory(), true);
    assert.equal(state.events.length, 0); assert.equal(state.queued.length, 0);
  }
  assert.equal((await state.request('/Collections?name=%20')).status, 500);
  assert.equal((await state.database.rows('BaseItems', { where: { Type: 'MediaBrowser.Controller.Entities.Movies.BoxSet' } })).length, 2);
});

test('postgres: Collection HTTP missing, wrong-type and empty IDs return native errors without member commits', enabled, async t => {
  const state = await setup(t), created = await state.request('/Collections?name=Errors');
  const collectionId = created.body.Id;
  for (const reference of [missingId, movieIds[0], '00000000000000000000000000000000']) {
    for (const method of ['POST', 'DELETE']) assert.equal((await state.request(`/Collections/${reference}/Items?ids=${movieIds[0]}`, { method })).status, 400);
  }
  assert.equal((await state.request(`/Collections/${collectionId}/Items?ids=${movieIds[0]},${missingId}`)).status, 400);
  assert.deepEqual(await state.links(collectionId), []);
  assert.equal(state.events.length, 1); assert.equal(state.queued.length, 1);
  assert.equal((await state.request(`/Collections/${collectionId}/Items?ids=bad`)).status, 204);
  assert.equal(state.events.length, 1); assert.equal(state.queued.length, 1);
  assert.equal((await state.request(`/Collections/${collectionId}/Items?ids=${missingId}`, { method: 'DELETE' })).status, 204);
  assert.equal(state.events.length, 2); assert.equal(state.queued.length, 2);
  assert.deepEqual(state.events[1].ids, []);
});
