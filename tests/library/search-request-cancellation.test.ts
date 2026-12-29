import { fixtureValue } from '../helpers/required-fixture.ts';
import { fixtureField } from '../helpers/required-fixture.ts';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import type { Client } from 'pg';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { get } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { queryPostgresSearch } from '../../src/library/postgres-search-provider.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';
import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';
import { setupItemLibrary, ids, row } from '../http/library-media-fixture.ts';
import { createTestRuntime } from '../helpers/runtime.ts';

export const requiredValidationServices = ['postgres'];
const search = { searchterm: 'catalogue', limit: 3 };
const providerSql = /^WITH provider_candidates AS MATERIALIZED \(/u;

async function holdCatalogueLock(database: PostgresDatabase) {
  const connection = new pg.Client({ connectionString: postgresTestConnectionString });
  await connection.connect();
  try {
    await connection.query('BEGIN');
    await connection.query(`LOCK TABLE "${database.schemaName}"."BaseItems" IN ACCESS EXCLUSIVE MODE`);
  } catch (error) { await connection.end(); throw error; }
  return connection;
}

async function activity<Value>(observer: Client, pid: Value) {
  await observer.query('SELECT pg_stat_clear_snapshot()');
  return (await observer.query('SELECT state, wait_event_type, query FROM pg_stat_activity WHERE pid=$1', [pid])).rows[0];
}

async function waitForLock(observer: Client, pid: unknown, signal: AbortSignal, statement = providerSql) {
  for (let attempt = 0; attempt < 250; attempt++) {
    const row = await activity(observer, pid);
    if (row?.wait_event_type === 'Lock') {
      assert.match(row.query, statement);
      return;
    }
    await delay(10, undefined, { signal });
  }
  assert.fail('The backend did not report a waiting provider query.');
}

test('the PostgreSQL provider cancels an executing lock wait and preserves the next query on its session', { timeout: 30_000 }, async t => {
  const database = await createPostgresTestDatabase(t, 'search_cancel', { max: 1 });
  await database.withConnection(async db => {
    const pid = (await db.client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const lock = await holdCatalogueLock(database);
    const stop = new AbortController();
    const result = queryPostgresSearch(db, search, { signal: stop.signal }).catch(error => error);
    try {
      await waitForLock(lock, pid, t.signal);
      const next = db.client.query('SELECT pg_backend_pid() AS pid');
      stop.abort();
      assert.equal(await Promise.race([result, delay(3000, 'provider still running', { ref: false })]), stop.signal.reason);
      assert.deepEqual((await next).rows, [{ pid }]);
      assert.notEqual((await activity(lock, pid)).wait_event_type, 'Lock');
      t.diagnostic(JSON.stringify({ blockedBackend: pid, cancelledBeforeUnlock: true, sameBackendReused: true }));
    } finally { await lock.end(); await result; }
  });
});

for (const route of ['/Items', '/Users/{userId}/Items']) {
  test(`disconnecting ${route} cancels its actual PostgreSQL search with the table still locked`, { timeout: 30_000 }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'mm-search-request-'));
    const database = await createPostgresTestDatabase(null, 'search_request', { max: 1 });
    let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined, lock: Awaited<ReturnType<typeof holdCatalogueLock>> | undefined, request: ReturnType<typeof get> | undefined;
    const entered = Promise.withResolvers(), proceed = Promise.withResolvers<void>(), finished = Promise.withResolvers();
    const original = database.client.query;
    try {
      const errors: unknown[] = [];
      runtime = await createTestRuntime({ database, programDataPath: root,
        configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true },
        serverId: '22330000000000000000000000000001', onError: error => errors.push(error) });
      const apiKey = (await runtime.apiKeys.create('Search cancellation fixture')).AccessToken;
      const user = route.startsWith('/Users') ? await runtime.users.createUser({ Name: 'Search cancellation' }) : null;
      const endpoint = user ? route.replace('{userId}', user.Id) : route;
      const queryItems = runtime.library.queryItems.bind(runtime.library);
      runtime.library.queryItems = async (...args) => {
        try { const result = await queryItems(...args); finished.resolve(result); return result; }
        catch (error) { finished.resolve(error); throw error; }
      };
      database.client.query = async (statement: string | import('../../src/database/postgres-contracts.js').PostgresQueryConfig, ...args) => {
        if (providerSql.test((statement as { text: string | null | undefined })?.text ?? '')) {
          const pid = (await original('SELECT pg_backend_pid() AS pid')).rows[0].pid;
          entered.resolve({ signal: fixtureValue(statement, "signal"), pid });
          await proceed.promise;
        }
        return original(statement, ...args);
      };
      const port = runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
      const url = 'http://127.0.0.1:' + port + endpoint + '?searchTerm=catalogue&Recursive=true&Limit=3';
      const headers = { 'X-Emby-Token': apiKey };
      request = get(url, { agent: false, headers });
      request.on('error', () => {});
      const admitted = (await Promise.race([entered.promise, delay(5000, null, { ref: false })]) as { pid: unknown });
      assert.ok(fixtureField(admitted, 'signal'), 'The HTTP action must pass its signal to the provider SQL.');
      assert.equal((fixtureValue(admitted, "signal") as Record<string, unknown>).aborted, false);
      lock = await holdCatalogueLock(database);
      proceed.resolve();
      await waitForLock(lock, admitted.pid, t.signal);
      request.destroy();
      const result = await Promise.race([finished.promise, delay(3000, 'library still running', { ref: false })]);
      assert.equal((fixtureValue(admitted, "signal") as Record<string, unknown>).aborted, true);
      assert.equal(result, (fixtureValue(admitted, "signal") as Record<string, unknown>).reason);
      assert.notEqual((await activity(lock, admitted.pid)).wait_event_type, 'Lock');
      assert.deepEqual(errors, []);
      await lock.end(); lock = undefined;
      database.client.query = original;
      const healthy = await fetch(url, { headers, signal: t.signal });
      assert.equal(healthy.status, 200);
      assert.ok(Array.isArray((await healthy.json()).Items));
      t.diagnostic(JSON.stringify({ endpoint: route, blockedBackend: admitted.pid, cancelledBeforeUnlock: true, retry: healthy.status }));
    } finally {
      request?.destroy(); proceed.resolve();
      database.client.query = original;
      try { await lock?.end(); }
      finally {
        try { await runtime?.close(); }
        finally { try { await dropPostgresTestDatabase(database); } finally { await rm(root, { recursive: true, force: true }); } }
      }
    }
  });
}

const namedSearch = /^WITH media_ids AS \(/u;
const webSearch = 'SearchTerm=Catalogue&Limit=100&Fields=PrimaryImageAspectRatio,CanDelete,MediaSourceCount'
  + '&EnableTotalRecordCount=false&ImageTypeLimit=1';

test('changing the Web search cancels each active category, hint and filter query before releasing the catalogue lock', {
  timeout: 120000,
}, async t => {
  const { database, origin, login, errors } = await setupItemLibrary(t, { saveLocal: false, max: 1 });
  const original = database.client.query;
  const userId = login.User.Id;
  const studio = 'Catalogue Studio', ItemValueId = randomUUID();
  await database.insert('AncestorIds', postgresTestRow('AncestorIds', { ItemId: ids.movie, ParentItemId: ids.folder }));
  await database.insert('BaseItems', row(studio, 'Studio', { Id: randomUUID(), Path: 'Z:\\EditMedia\\Studios\\' + studio,
    CleanName: studio.toLowerCase(), SortName: studio.toLowerCase(), PresentationUniqueKey: ItemValueId }));
  await database.insert('ItemValues', { ItemValueId, Type: 3, Value: studio, CleanValue: studio.toLowerCase() });
  await database.insert('ItemValuesMap', { ItemId: ids.movie, ItemValueId });
  const queries: [string, RegExp][] = [
    ...['Studios', 'Artists', 'Artists/AlbumArtists', 'Genres', 'MusicGenres']
      .map((name): [string, RegExp] => ['/' + name + '?' + webSearch, namedSearch]),
    // The unpaged query holds a cursor while fetching this page's tagged item counts.
    ['/Studios?SearchTerm=Catalogue&IncludeItemTypes=Movie', /^WITH source_ids AS \(/u],
    ['/Persons?' + webSearch, /^WITH (?:accessible|names) AS \(/u],
    ['/Search/Hints?SearchTerm=Catalogue&Limit=100', /^WITH hint_candidates AS MATERIALIZED \(/u],
    ['/Items/Filters?IncludeItemTypes=Movie', /^WITH source_ids AS \(/u],
    ['/Items/Filters2?IncludeItemTypes=Movie', /^WITH source_ids AS \(/u],
    ['/emby/Artists/Prefixes?IncludeItemTypes=Audio', /^WITH selection AS \(/u],
    ['/emby/Tags?SearchTerm=Catalogue&Limit=10', /^WITH labels AS \(/u],
    ['/emby/OfficialRatings?IncludeItemTypes=Movie&Limit=10', /^WITH visible AS \(/u],
    ['/emby/AudioCodecs?IncludeItemTypes=Movie&Limit=10', /^WITH visible AS \(/u],
    ['/emby/StreamLanguages?StreamType=Subtitle&IncludeItemTypes=Movie&Limit=10', /^WITH visible AS \(/u],
    ['/emby/ItemTypes?SearchTerm=movie&Recursive=true&Limit=10', /^WITH matches AS \(/u],
  ];
  for (const [route, pattern] of queries) {
    const url = origin + route + '&UserId=' + userId;
    const client = route.startsWith('/emby/') ? 'Emby Web' : 'Jellyfin Web';
    const headers = { Authorization: `MediaBrowser Client="${client}", Device="Browser", DeviceId="search-web", Version="4.9.1.0", Token="${login.AccessToken}"` };
    const entered = Promise.withResolvers<{ signal: AbortSignal; pid: unknown }>();
    const proceed = Promise.withResolvers<void>(), finished = Promise.withResolvers<unknown>();
    let lock: Client | undefined, intercepted = false;
    database.client.query = async <Row extends object>(...args: PostgresQueryArguments) => {
      const statement = args[0];
      if (intercepted || typeof statement === 'string' || !pattern.test(statement.text)) return original<Row>(...args);
      intercepted = true;
      const pid = (await original('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      if (!statement.signal) throw new Error('Missing PostgreSQL request signal for ' + route);
      entered.resolve({ signal: statement.signal, pid });
      await proceed.promise;
      try {
        const result = await original<Row>(...args);
        finished.resolve(result);
        return result;
      } catch (error) { finished.resolve(error); throw error; }
    };
    const request = get(url, { agent: false, headers });
    request.on('error', () => {});
    try {
      const admitted = await Promise.race([entered.promise, delay(5000, null, { ref: false })]);
      assert.ok(admitted, 'No cancellable SQL reached for ' + route);
      assert.equal(admitted.signal.aborted, false);
      lock = await holdCatalogueLock(database);
      proceed.resolve();
      await waitForLock(lock, admitted.pid, t.signal, pattern);
      request.destroy();
      const outcome = await Promise.race([finished.promise, delay(3000, 'query still blocked', { ref: false })]);
      assert.equal(admitted.signal.aborted, true, route);
      assert.equal(outcome, admitted.signal.reason, route);
      assert.notEqual((await activity(lock, admitted.pid)).wait_event_type, 'Lock');
      t.diagnostic(JSON.stringify({ route, backend: admitted.pid, cancelledBeforeUnlock: true }));
    } finally {
      request.destroy();
      proceed.resolve();
      database.client.query = original;
      await lock?.end();
    }
    const response = await fetch(url, { signal: t.signal, headers });
    assert.equal(response.status, 200, route);
    const body = await response.json();
    if (route.includes('/Prefixes')) assert.ok(Array.isArray(body));
    else if (route.startsWith('/Items/Filters')) assert.ok(Array.isArray(body.Genres));
    else if (route.startsWith('/Search/Hints')) assert.ok(Array.isArray(body.SearchHints));
    else {
      assert.ok(Array.isArray(body.Items));
      if (route.startsWith('/Studios?')) {
        assert.deepEqual(body.Items.map((item: { Name: string }) => item.Name), [studio]);
        if (route.includes('IncludeItemTypes')) assert.equal(body.Items[0].MovieCount, 1);
      }
    }
    const cursors = await original("SELECT name FROM pg_cursors WHERE name LIKE 'mm_item_page_%'");
    assert.deepEqual(cursors.rows, [], route);
    assert.deepEqual(errors, [], route);
  }
});

test('artist searches keep native ordering, item counts and totals across bounded PostgreSQL reads', {
  timeout: 90000,
}, async t => {
  const { database, origin, login, errors } = await setupItemLibrary(t, { saveLocal: false, max: 1 });
  const track = randomUUID();
  await database.insert('BaseItems', row('Track', 'Audio.Audio', { Id: track, ParentId: ids.folder,
    TopParentId: ids.folder, MediaType: 'Audio', PresentationUniqueKey: track, Path: 'Z:\\EditMedia\\track.flac' }));
  await database.insert('AncestorIds', postgresTestRow('AncestorIds', { ItemId: track, ParentItemId: ids.folder }));
  const names = Array.from({ length: 259 }, (_, index) => 'Catalogue ' + String(index).padStart(3, '0'));
  const artists = names.map(name => ({ name, Id: randomUUID(), ItemValueId: randomUUID() }));
  const artistIds = new Set<string>(artists.map(({ Id }) => Id));
  await database.insertBatch('BaseItems', artists.map(({ name, Id, ItemValueId }) => row(name, 'Audio.MusicArtist', {
    Id, IsFolder: true, Path: 'Z:\\EditMedia\\Artists\\' + name, CleanName: name.toLowerCase(), SortName: name.toLowerCase(),
    PresentationUniqueKey: ItemValueId,
  })));
  await database.insertBatch('ItemValues', artists.map(({ name, ItemValueId }) =>
    ({ ItemValueId, Type: 0, Value: name, CleanValue: name.toLowerCase() })));
  await database.insertBatch('ItemValuesMap', artists.map(({ ItemValueId }) => ({ ItemId: track, ItemValueId })));

  const original = database.client.query;
  const statements: string[] = [], batches: number[] = [], counted: number[] = [];
  database.client.query = async <Row extends object>(...args: PostgresQueryArguments) => {
    const statement = args[0];
    const sql = typeof statement === 'string' ? statement : statement.text;
    const bound = (typeof statement === 'string' ? args[1] : statement.values)?.[0];
    const first = Array.isArray(bound) ? bound[0] : undefined;
    if (sql.includes('WITH media_ids AS (')) statements.push(sql);
    if (Array.isArray(bound) && artistIds.has(String(first)) && sql.includes('FROM "BaseItems" WHERE ("Id" = ANY(')) {
      assert.ok(typeof statement !== 'string' && statement.signal);
      batches.push(bound.length);
    }
    if (sql.startsWith('WITH source_ids AS (') && sql.includes(' AS "SongCount"')) {
      assert.ok(typeof statement !== 'string' && statement.signal);
      assert.ok(Array.isArray(bound));
      counted.push(bound.length);
    }
    return original<Row>(...args);
  };
  try {
    const headers = { 'X-Emby-Token': login.AccessToken };
    const endpoint = origin + '/Artists?IncludeItemTypes=Audio&SortBy=SortName&UserId=' + login.User.Id + '&';
    const check = async (tail: string, start: number, expectedNames: string[], expectedBatches: number[], total: number) => {
      const response = await fetch(endpoint + tail, { signal: t.signal, headers });
      assert.equal(response.status, 200, tail);
      const page = await response.json();
      assert.equal(page.TotalRecordCount, total);
      assert.equal(page.StartIndex, start);
      assert.deepEqual(page.Items.map((item: { Name: string }) => item.Name), expectedNames);
      assert.ok(page.Items.every((item: { SongCount: number }) => item.SongCount === 1));
      assert.deepEqual(batches.splice(0), expectedBatches);
      assert.deepEqual(counted.splice(0), expectedBatches);
      assert.equal(statements.length, 1);
      const plan = statements.pop()!;
      assert.equal(plan.includes('count(*) AS "TotalRecordCount" FROM representatives'), total !== 0);
      assert.doesNotMatch(plan, /count\(\*\)::bigint AS "TotalRecordCount" FROM (?:selected|ordered)/u);
      const cursors = await original("SELECT name FROM pg_cursors WHERE name LIKE 'mm_item_page_%'");
      assert.deepEqual(cursors.rows, []);
      assert.deepEqual(errors, []);
    };
    await check('SearchTerm=Catalogue', 0, names, [128, 128, 3], 259);
    await check('SearchTerm=Catalogue&StartIndex=124&Limit=130&EnableTotalRecordCount=false', 124, names.slice(124, 254), [128, 2], 0);
    await check(webSearch, 0, names.slice(0, 100), [100], 0);
    await check('SearchTerm=Catalogue&Limit=0', 0, [], [], 259);
    await check('SearchTerm=Catalogue&StartIndex=300&Limit=50', 300, [], [], 259);
  } finally { database.client.query = original; }
});
