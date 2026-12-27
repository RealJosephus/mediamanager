import { requireFixture } from '../helpers/required-fixture.ts';
import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { createTestRuntime } from '../helpers/runtime.ts';
import { createObservationJournal, observePostgresQueries } from '../helpers/query-observations.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { nativeGuid, wireGuid } from '../../src/users/native.js';
import { searchHistoryClient, searchHistoryKey } from '../../src/sessions/search-history.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';

const bytes = await readFile(new URL('./fixtures/emby-search-history/reference.json', import.meta.url));
assert.equal(createHash('sha256').update(bytes).digest('hex'), 'a28c6e8bc97f318ac3042ae04f0113059d46ef2662c759c683088ae1726d642c');
const reference: typeof import('./fixtures/emby-search-history/reference.json') = JSON.parse(bytes.toString('utf8'));
const mediaNames = ['Controlled audio A', 'Controlled audio B', 'Controlled audio C'];
const item = (Id: string, type: string, Name: string, extra: { ParentId?: string; Path?: string; Data?: string; TopParentId?: string; RunTimeTicks?: bigint } = {}) => postgresTestRow('BaseItems', {
  Id, Type: `MediaBrowser.Controller.Entities.${type === 'Audio' ? 'Audio.Audio' : type}`,
  Name, SortName: Name.toLowerCase(), CleanName: Name.toLowerCase(), PresentationUniqueKey: Id,
  IsFolder: type !== 'Audio', MediaType: type === 'Audio' ? 'Audio' : 'Unknown', Data: '{}', ...extra,
});

async function setupSearchHistoryScenario(t: import('node:test').TestContext, scenario: string) {
  const sources = reference.sources.filter((source) => source.kind === scenario);
  assert.equal(sources.length, 1);
  for (const source of sources) for (const key of (['referenceUnchanged', 'runtimeUnchanged', 'processesStopped', 'instanceRemoved'] as const)) assert.equal(source[key], true);
  const native = (label: string) => reference.records.find((record) => record.scenario === scenario && record.label === label);
  const output = validationOutputRoot(); await mkdir(output, { recursive: true });
  const evidence = await mkdtemp(path.join(output, 'emby-search-history-'));
  const secrets = new Set<string>([postgresTestConnectionString].filter((value): value is NonNullable<typeof value> => Boolean(value))), queryOwners: Array<() => void> = [] as ReturnType<typeof import('../helpers/query-observations.ts').observePostgresQueries>[];
  const journal = await createObservationJournal(path.join(evidence, 'observations.jsonl'), { secrets,
    scope: 'Actual PostgreSQL statements, public HTTP bodies, history rows and resource progress; diagnostic timing and query counts are not acceptance gates.' });
  let generation = 0;
  journal.record({ kind: 'test-start', scenario, source: sources[0], referenceSha256: createHash('sha256').update(bytes).digest('hex') });
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mediamanager-search-history-')));
  const options = { serverId: randomUUID().replaceAll('-', ''), networkConfiguration: { BaseUrl: '/media' }, configuration: { IsStartupWizardCompleted: true },
    programDataPath: path.join(root, 'program'), configurationDirectoryPath: path.join(root, 'config') };
  const ids = Object.fromEntries(['root', 'collection', 'folder', 'a', 'b', 'c', 'targetOnly'].map(name => [name, nativeGuid(randomUUID())] as const));
  const namesById = new Map(['a', 'b', 'c'].map((key, index) => [wireGuid(ids[key]), mediaNames[index]] as const));
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | Awaited<ReturnType<typeof PostgresDatabase.open>>, runtime: Awaited<ReturnType<typeof createTestRuntime>> | null | undefined, socket: InstanceType<typeof WebSocket>;
  const open = async () => {
    t.signal.throwIfAborted(); generation++;
    queryOwners.push(observePostgresQueries(database, journal, () => ({ generation })));
    journal.record({ kind: 'runtime-start', generation, schema: database.schemaName });
    runtime = await createTestRuntime({ database, ...options });
    t.signal.throwIfAborted();
    runtime.library.options.userRoot = (item(ids.root, 'UserRootFolder', 'Media Folders') as typeof runtime.library.options.userRoot);
  };
  const closeSocket = async () => {
    if (socket && socket.readyState !== WebSocket.CLOSED) { const closed = once(socket, 'close'); socket.terminate(); await closed; }
  };
  t.after(async () => {
    const failures: Array<{ name: unknown; code: unknown; message: unknown }> = [];
    for (const operation of [closeSocket, () => runtime?.close(), () => dropPostgresTestDatabase(database), async () => {
      assert.equal(path.dirname(root), await realpath(os.tmpdir()));
      assert.ok(path.basename(root).startsWith('mediamanager-search-history-'));
      await rm(root, { recursive: true, force: true });
    }, async () => {
      for (const stop of queryOwners) stop();
      journal.record({ kind: 'cleanup-settled', failures: failures.map(error => ({ name: error.name, code: error.code, message: error.message })) });
      await journal.close();
    }]) try { await operation(); } catch (error) { failures.push((error as { name: unknown; code: unknown; message: unknown; })); }
    if (failures.length) throw new AggregateError(failures, 'Search history cleanup failed.');
  });
  database = await createPostgresTestDatabase(null, 'emby_search');
  await open();
  const sourcePassword = randomUUID(); secrets.add(sourcePassword);
  const source = await runtime!.users.createUser({ Name: 'Controlled reader', Password: sourcePassword });
  const target = await runtime!.users.createUser({ Name: 'Controlled target', Password: randomUUID() });
  const sourceId = nativeGuid(source.Id), targetId = nativeGuid(target.Id);
  const adminToken = (await runtime!.apiKeys.create('Controlled history')).AccessToken;
  const sourceToken = (await runtime!.authentication.login({ Username: source.Name, Pw: sourcePassword }, {
    Client: 'Emby Web', Device: 'Controlled browser', DeviceId: 'history-reader', Version: '1.0',
  })).AccessToken;
  const request = async (route: string, { method = 'GET', body, token = sourceToken, jellyfin = false, ifMatch }: {
    method?: string; body?: { ToUserIds?: string[]; CopyOptions?: string[]; Ids?: unknown; WasSearched?: string | boolean };
    token?: string; jellyfin?: boolean; ifMatch?: string;
  } = {}) => {
    const url = new URL(`http://127.0.0.1:${runtime!.networkHost.listeners.find((listener) => listener.scheme === 'http')!.port}/media/emby${route}`);
    if (body !== undefined) url.searchParams.set('reqformat', 'json');
    const started = performance.now(), observation = { kind: 'http', generation, route: url.pathname + url.search, method, body, client: jellyfin ? 'Jellyfin Web' : 'Emby Web' };
    journal.record({ ...observation, phase: 'started' });
    try {
      const response = await fetch(url, {
        signal: t.signal,
        method, headers: { Accept: 'application/json', 'Content-Type': 'text/plain', ...(ifMatch && { 'If-Match': ifMatch }),
          Authorization: `${jellyfin ? 'MediaBrowser Client="Jellyfin Web"' : 'Emby Client="Emby Web"'}, Token="${token ?? ''}"` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const bytes = Buffer.from(await response.arrayBuffer()), text = new TextDecoder().decode(bytes), type = response.headers.get('content-type');
      const result = { status: response.status, etag: response.headers.get('etag'), type, text,
        body: type?.includes('json') && text ? JSON.parse(text) : undefined };
      journal.record({ ...observation, phase: 'settled', durationMs: performance.now() - started, ...result,
        bytes: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') });
      return result;
    } catch (error) { journal.record({ ...observation, phase: 'failed', durationMs: performance.now() - started,
      error: { name: failureProperty(error, 'name'), code: failureProperty(error, 'code'), message: failureProperty(error, 'message') } }); throw error; }
  };
  const query = (userId = source.Id, suffix: string | undefined = '&WasSearched=true&SortBy=DateLastSearched&SortOrder=Descending', token = sourceToken) =>
    request(`/Users/${userId}/Items?Recursive=true&IncludeItemTypes=Audio${suffix}`, { token });
  const compare = (actual: { status: unknown; body: { TotalRecordCount: unknown; Items: Array<{ Id: unknown; Name: unknown }> } }, label: string) => {
    const expected = native(label);
    assert.equal(actual.status, expected!.status, label);
    assert.equal(actual.body.TotalRecordCount, expected!.bodyJson!.TotalRecordCount, label);
    assert.deepEqual(Object.keys(actual.body).sort(), Object.keys(expected!.bodyJson!).sort(), label);
    assert.deepEqual(actual.body.Items.map((value) => ({ Id: value.Id, Name: value.Name })),
      requireFixture(expected, "expected").bodyJson!.Items!.map((value) => ({ Id: [...namesById].find(([, name]) => name === value.Name)?.[0], Name: value.Name })), label);
  };
  const mark = <Value>(Ids: Value, WasSearched: boolean | string = true, { userId = source.Id, token = sourceToken }: { userId?: string; token?: unknown } = {}) =>
    request(`/Users/${userId}/SearchedItems`, { method: 'POST', body: { Ids, WasSearched }, token: token as undefined | string });
  const clear = (userId = source.Id, token = sourceToken) => request(`/Users/${userId}/RecentlySearched/Delete`, { method: 'POST', token });
  const historyRows = async (userId: string) => {
    const rows = await database.rows('CustomItemDisplayPreferences', {
      where: { UserId: nativeGuid(userId), Client: searchHistoryClient, Key: searchHistoryKey }, orderBy: [{ column: 'Id', direction: 'ASC' }],
    });
    journal.record({ kind: 'history-rows', generation, userId, rows }); return rows;
  };

  await database.insertBatch('BaseItems', [item(ids.root, 'UserRootFolder', 'Media Folders'),
    item(ids.collection, 'CollectionFolder', 'Audio', { ParentId: ids.root, Path: path.join(options.programDataPath, 'root', 'default', 'Audio'),
      Data: JSON.stringify({ CollectionType: 'music', PhysicalFolderIds: [ids.folder] }) }),
    item(ids.folder, 'Folder', 'Audio files', { TopParentId: ids.folder }),
    ...['a', 'b', 'c'].map((key, index) => item(ids[key], 'Audio', mediaNames[index], {
      ParentId: ids.folder, TopParentId: ids.folder, Path: `Z:\\Controlled\\${mediaNames[index]}.wav`, RunTimeTicks: 10000000n,
    })), item(ids.targetOnly, 'Folder', 'Target only history', { ParentId: ids.folder, TopParentId: ids.folder })]);
  await database.insertBatch('AncestorIds', ['a', 'b', 'c'].map(key => postgresTestRow('AncestorIds', { ItemId: ids[key], ParentItemId: ids.folder })));
  const policy = requireFixture(await runtime!.users.getUser(source.Id), 'persisted test user').Policy;
  await runtime!.users.updatePolicy(source.Id, { ...policy, EnableAllFolders: false, EnabledFolders: [ids.collection] });
  await runtime!.userData.update(source.Id, ids.a, { IsFavorite: true, Played: true, PlayCount: 1, LastPlayedDate: '2026-10-20T17:44:37.0000000Z' });
  const playback = await runtime!.userData.get(source.Id, ids.a);
  const messages: Array<{ MessageType: string ; Data: { UserId: string; UserDataList: Array<{ ItemId: string; }> }; }> = [];
  const waitFor = async (predicate: () => boolean) => {
    const deadline = Date.now() + 10000;
    while (!predicate()) { t.signal.throwIfAborted(); assert.ok(Date.now() < deadline, 'The actual client must receive the history user-data change.'); await delay(20, undefined, { signal: t.signal }); }
  };
  if (scenario === 'history') {
    socket = new WebSocket(`ws://127.0.0.1:${runtime!.networkHost.listeners.find((listener) => listener.scheme === 'http')!.port}/media/emby?api_key=${sourceToken}&deviceId=history-reader`);
    socket.on('message', data => messages.push(JSON.parse(String(data))));
    await once(socket, 'open', { signal: t.signal });
    await waitFor(() => messages.some(message => message.MessageType === 'ForceKeepAlive'));
  }
  const restart = async () => {
    await closeSocket();
    const schema = database.schemaName;
    journal.record({ kind: 'runtime-close-start', generation });
    await runtime!.close(); runtime = null;
    journal.record({ kind: 'runtime-close-settled', generation });
    database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema });
    await open();
    return { database, runtime };
  };
  return { database, runtime, source, target, sourceId, targetId, ids, adminToken, sourceToken,
    request, query, mark, clear, compare, native, historyRows, playback, messages, waitFor, restart };
}

test('Emby search history uses the current user and SQL filters, survives copying and restart, and leaves playback state intact', {
  skip: !postgresTestConnectionString, timeout: 90000,
}, async t => {
  const scenario = await setupSearchHistoryScenario(t, 'history');
  let { database, runtime } = scenario;
  const { source, target, sourceId, targetId, ids, adminToken, sourceToken: _sourceToken,
    request, query, mark, clear, compare, native, historyRows, playback, messages, waitFor, restart } = scenario;
  assert.equal((await clear()).status, native('clear-source-initial')!.status);
  const webQuery = 'Fields=BasicSyncInfo,CanDelete,CanDownload,PrimaryImageAspectRatio,ProductionYear,Status,EndDate'
    + '&StartIndex=0&SortBy=SortName&SortOrder=Ascending&EnableImageTypes=Primary,Backdrop,Thumb&ImageTypeLimit=1'
    + '&Recursive=true&SearchTerm=Controlled%20audio&GroupProgramsBySeries=true&Limit=1';
  const hits = await request(`/Users/${source.Id}/Items?${webQuery}`);
  assert.equal(hits.status, 200);
  assert.equal(hits.body.Items.length, 1);
  assert.equal(hits.body.TotalRecordCount, 3);
  const types = await request(`/ItemTypes?userId=${source.Id}&${webQuery}`);
  assert.equal(types.status, 200);
  assert.deepEqual(types.body, { Items: [{ Name: 'Audio', Count: 3 }], TotalRecordCount: 1 });
  const beyond = await request(`/ItemTypes?userId=${source.Id}&${webQuery.replace('StartIndex=0', 'StartIndex=1')}`);
  assert.deepEqual(beyond.body, { Items: [], TotalRecordCount: 1 });
  const unknown = await request(`/ItemTypes?userId=${source.Id}&Recursive=true&SearchTerm=missing-search-term`);
  assert.deepEqual(unknown.body, { Items: [], TotalRecordCount: 0 });
  assert.equal((await request(`/Users/${source.Id}/Items?Recursive=true&ListItemIds=${ids.a}&IncludeItemTypes=Playlist,BoxSet`)).status, 200);
  compare(await query(), 'initial-history');
  assert.equal((await mark([ids.a])).status, native('mark-first')!.status);
  compare(await query(), 'after-first');
  await delay(1200, undefined, { signal: t.signal });
  assert.equal((await mark([ids.b])).status, native('mark-second')!.status);
  compare(await query(), 'after-second');
  compare(await query(source.Id, '&WasSearched=false&SortBy=SortName'), 'history-negative-filter');
  compare(await query(source.Id, '&WasSearched=true'), 'history-default-order');
  const unknownBoolean = await query(source.Id, '&WasSearched=invalid');
  assert.equal(unknownBoolean.status, native('history-unknown-bool')!.status);
  assert.equal(unknownBoolean.text, native('history-unknown-bool')!.bodyText);
  assert.match(unknownBoolean.type!, /^text\/plain/u);
  assert.deepEqual(await runtime!.userData.get(source.Id, ids.a), playback);
  await waitFor(() => messages.some(message => message.MessageType === 'UserDataChanged'
    && message.Data.UserId === source.Id && message.Data.UserDataList.some((value) => value.ItemId === wireGuid(ids.b))));

  await delay(1200, undefined, { signal: t.signal });
  assert.equal((await mark([ids.a], false)).status, native('mark-false')!.status);
  compare(await query(), 'after-false');
  await delay(1200, undefined, { signal: t.signal });
  assert.equal((await mark([ids.b], 'invalid')).status, native('mark-invalid-flag')!.status);
  compare(await query(), 'after-invalid-flag');
  for (const [values, label] of [[[], 'mark-empty-list'], [null, 'mark-null-list'], [[randomUUID()], 'mark-missing-id'], [['invalid'], 'mark-invalid-id']] satisfies [unknown, unknown][]) {
    const result = await mark(values), expected = native(label);
    assert.equal(result.status, expected!.status, label);
    assert.equal(result.text, expected!.bodyText, label);
  }
  await delay(1200, undefined, { signal: t.signal });
  assert.equal((await mark([ids.c, randomUUID()])).status, native('mark-mixed-ids')!.status);
  compare(await query(), 'after-mixed-ids');
  assert.equal((await mark([ids.c], true, { userId: target.Id })).status, native('mark-other-user')!.status);
  compare(await query(target.Id, undefined, adminToken), 'other-history-after-cross-write');
  compare(await query(target.Id), 'other-history-as-reader');
  assert.equal((await mark([ids.a], true, { token: null })).status, native('anonymous-mark')!.status);
  assert.equal((await clear(source.Id, null!)).status, native('anonymous-clear')!.status);
  const crossClear = await clear(target.Id);
  assert.equal(crossClear.status, native('clear-other-as-reader')!.status);
  assert.equal(crossClear.text, native('clear-other-as-reader')!.bodyText);
  // The explicitly declared Jellyfin client retains its own scope and binding.
  const jellyfinCross = await request(`/Users/${target.Id}/Items?Recursive=true`, { jellyfin: true });
  assert.equal(jellyfinCross.status, 403);
  const jellyfin = await request(`/Users/${source.Id}/Items?Recursive=true&IncludeItemTypes=Audio&WasSearched=invalid`, { jellyfin: true });
  assert.equal(jellyfin.status, 200); assert.ok(Object.hasOwn(jellyfin.body, 'StartIndex'));

  const original = await historyRows(source.Id);
  assert.equal(original.length, 3);
  for (const row of original) assert.match(row.Value!, /^\d{10}$/u);
  await database.insertBatch('CustomItemDisplayPreferences', [
    { UserId: targetId, ItemId: ids.a, Client: searchHistoryClient, Key: searchHistoryKey, Value: '1' },
    { UserId: targetId, ItemId: ids.targetOnly, Client: searchHistoryClient, Key: searchHistoryKey, Value: '2' },
    { UserId: sourceId, ItemId: ids.a, Client: 'another-client', Key: searchHistoryKey, Value: 'untouched' },
  ]);
  const queries: Array<{ sql: string; returned: number; changed: null | number }> = [] as Array<{ sql: string; returned: number; changed: number | null; }>, originalQuery = database.client.query.bind(database.client);
  database.client.query = async <Row extends object>(...args: PostgresQueryArguments) => {
    const sql = typeof args[0] === 'string' ? args[0] : args[0].text, result = await originalQuery<Row>(...args);
    if (/"CustomItemDisplayPreferences"/u.test(sql)) queries.push({ sql, returned: result.rows.length, changed: result.rowCount });
    return result;
  };
  try {
    assert.equal((await request(`/Users/${source.Id}/CopyData`, { method: 'POST', token: adminToken,
      body: { ToUserIds: [target.Id], CopyOptions: ['userdata'] } })).status, native('copy-search-history')!.status);
  } finally { database.client.query = originalQuery; }
  assert.equal(queries.length, 1); assert.ok(queries[0].sql.startsWith('INSERT INTO ') && queries[0].sql.includes('SELECT '));
  assert.equal(queries[0].returned, 0); assert.equal(queries[0].changed, 3);
  const targetRows = await historyRows(target.Id);
  assert.equal(targetRows.length, 4);
  for (const row of original) assert.equal(targetRows.find(value => value.ItemId === row.ItemId)!.Value, row.Value);
  assert.equal(targetRows.find(value => value.ItemId === ids.targetOnly)!.Value, '2');
  assert.deepEqual(await historyRows(source.Id), original);
  // The explicit Audio query covers the three captured media; the target-only
  // folder row independently proves that copy does not delete other history.
  compare(await query(target.Id, undefined, adminToken), 'other-history-after-copy');
  await runtime!.users.updatePolicy(source.Id, { ...requireFixture(await runtime!.users.getUser(source.Id), 'persisted test user').Policy, EnableAllFolders: false, EnabledFolders: [] });
  compare(await query(), 'history-without-library-access');
  assert.equal((await mark([ids.b])).status, native('mark-without-library-access')!.status);
  await runtime!.users.updatePolicy(source.Id, { ...requireFixture(await runtime!.users.getUser(source.Id), 'persisted test user').Policy, EnableAllFolders: false, EnabledFolders: [ids.collection] });
  assert.equal((await query()).body.TotalRecordCount, 3);
  const beforeRestart = await query();
  ({ database, runtime } = await restart());
  assert.deepEqual((await query()).body, beforeRestart.body);
  assert.equal((await clear()).status, native('clear-source')!.status);
  compare(await query(), 'history-after-clear');
  assert.deepEqual(await runtime!.userData.get(source.Id, ids.a), playback);
  assert.equal((await historyRows(target.Id)).length, 4);
  assert.equal((await database.rows('CustomItemDisplayPreferences', { where: { UserId: sourceId, Client: 'another-client' } }))[0].Value, 'untouched');
});

test('conditional history clear rechecks the reviewed account and caller grant inside the writer', {
  skip: !postgresTestConnectionString, timeout: 90000,
}, async t => {
  const { runtime, source, target, ids, adminToken, sourceToken, mark, clear, request, historyRows, playback } =
    await setupSearchHistoryScenario(t, 'order');
  assert.ok(runtime);
  const review = async (token = sourceToken) => {
    const response = await request('/Users/' + source.Id, { token, jellyfin: true });
    assert.equal(response.status, 200);
    assert.ok(response.etag);
    return response.etag;
  };
  const reset = (ifMatch: string, token = sourceToken, userId = source.Id) =>
    request('/Users/' + userId + '/RecentlySearched/Delete', { method: 'POST', token, jellyfin: true, ifMatch });
  const race = async (tag: string, change: () => Promise<unknown>) => {
    const store = runtime.store, transaction = store.transaction.bind(store);
    const admitted = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    // Let authentication and route binding finish, then commit a real competing
    // account edit before the reset obtains the writer.
    store.transaction = (operation, options) => {
      if (options?.readOnly) return transaction(operation, options);
      store.transaction = transaction;
      admitted.resolve();
      return resume.promise.then(() => transaction(operation, options));
    };
    const pending = reset(tag);
    try {
      await Promise.race([admitted.promise, pending.then(result => assert.fail('Unexpected early response ' + result.status))]);
      await change();
    } finally {
      store.transaction = transaction;
      resume.resolve();
    }
    return (await pending).status;
  };
  assert.equal((await mark([ids.a, ids.b])).status, 204);
  assert.equal((await mark([ids.c], true, { userId: target.Id, token: adminToken })).status, 204);
  const original = await historyRows(source.Id), other = await historyRows(target.Id);
  assert.equal(original.length, 2);
  assert.equal(other.length, 1);
  const tag = await review();
  assert.equal((await reset('bad', sourceToken, target.Id)).status, 403);
  assert.equal((await reset('bad')).status, 400);
  assert.equal((await reset('W/' + tag)).status, 412);
  assert.equal(await race(tag, () => runtime.users.updateUser(source.Id, { Name: 'Renamed reader' })), 412);
  assert.deepEqual(await historyRows(source.Id), original);
  const current = await review();
  assert.notEqual(current, tag);
  assert.equal((await reset(current)).status, 204);
  assert.deepEqual(await historyRows(source.Id), []);

  assert.equal((await mark([ids.a, ids.b])).status, 204);
  const retained = await historyRows(source.Id);
  const user = requireFixture(await runtime.users.getUser(source.Id), 'persisted test user');
  assert.equal(await race(await review(), () => runtime.users.updatePolicy(source.Id,
    { ...user.Policy, EnableUserPreferenceAccess: false })), 403);
  assert.deepEqual(await historyRows(source.Id), retained);
  assert.equal((await reset(await review(adminToken), adminToken)).status, 204);
  assert.deepEqual(await historyRows(source.Id), []);
  assert.equal((await mark([ids.a])).status, 204);
  assert.equal((await clear()).status, 204);
  assert.deepEqual(await historyRows(source.Id), []);
  assert.deepEqual(await historyRows(target.Id), other);
  assert.deepEqual(await runtime.userData.get(source.Id, ids.a), playback);
});

test('Emby search history preserves whole-second ties, distinct timestamp ordering and SQL pagination', {
  skip: !postgresTestConnectionString, timeout: 90000,
}, async t => {
  const { database, source, ids, query, mark, clear, compare } = await setupSearchHistoryScenario(t, 'order');
  // A single submitted batch retains its ordering for ties; distinct seconds
  // separately test direction and paging without relying on a query-plan tie.
  assert.equal((await mark([ids.c, ids.b, ids.a])).status, 204);
  compare(await query(source.Id, '&WasSearched=true&SortBy=DateLastSearched&SortOrder=Descending'), 'tie-descending');
  compare(await query(source.Id, '&WasSearched=true&SortBy=DateLastSearched&SortOrder=Ascending'), 'tie-ascending');
  compare(await query(source.Id, '&WasSearched=true&SortBy=DateLastSearched&SortOrder=Descending&EnableTotalRecordCount=false&StartIndex=1&Limit=1'), 'tie-count-off');
  assert.equal((await clear()).status, 204);
  for (const id of [ids.a, ids.b, ids.c]) { assert.equal((await mark([id])).status, 204); await delay(1200, undefined, { signal: t.signal }); }
  const capturedSql: Array<{ sql: string; rows: number }> = [] as { sql: string; rows: number; }[], queryMethod = database.client.query.bind(database.client);
  database.client.query = async <Row extends object>(...args: PostgresQueryArguments) => {
    const sql = typeof args[0] === 'string' ? args[0] : args[0].text;
    const result = await queryMethod<Row>(...args);
    if (/SELECT[\s\S]+FROM[\s\S]+"BaseItems" i/u.test(sql) && sql.includes('history.')) capturedSql.push({ sql, rows: result.rows.length });
    return result;
  };
  try {
    for (const direction of ['Ascending', 'Descending']) for (const count of [true, false]) for (const limited of [true, false]) {
      compare(await query(source.Id, `&WasSearched=true&SortBy=DateLastSearched&SortOrder=${direction}&EnableTotalRecordCount=${count}${limited ? '&Limit=2&StartIndex=1' : ''}`),
        `spaced-${direction}-count-${count}-limited-${limited}`);
    }
  } finally { database.client.query = queryMethod; }
  assert.ok(capturedSql.some(({ sql, rows }) => /LIMIT \$\d+ OFFSET \$\d+/u.test(sql) && rows === 2));
  assert.ok(capturedSql.some(({ sql }) => /count\(\*\)/iu.test(sql)));
  for (const { sql } of capturedSql) assert.ok(sql.includes('history."UserId"') && sql.includes('history."Client"') && sql.includes('history."Key"'));
});
