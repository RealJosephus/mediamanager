import { fixtureValue } from '../helpers/required-fixture.ts';
import type { TmdbIdentifier, TmdbLanguage } from '../../plugins/tmdb/client.js';
import type { PostgresQueryArguments, PostgresRowsOptions } from '../../src/database/postgres-contracts.js';
import { testDouble } from '../helpers/test-double.ts';
import type { TmdbRequestOptions } from '../../plugins/tmdb/client.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { NativeItemRow } from '../../src/database/postgres-item-query-contracts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { tableDefinition, quoteIdentifier as q } from '../../src/database/model.js';
import { buildPostgresMovieSimilarPlan, localSimilarSelection, queryPostgresLocalSimilarRows, queryPostgresMovieSimilarRows } from '../../src/library/postgres-similar-items-query.js';
import { ranking, select as selectLocal } from '../../plugins/local-similarity/index.js';
import { queryPostgresItemPage } from '../../src/database/postgres-item-query.js';
import { createTmdbMovieSimilarProvider } from '../../plugins/tmdb/similar.js';
import { TmdbClient } from '../../plugins/tmdb/client.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { databaseDigest, exportCurrentSqlite, transferDatabase } from '../../src/migration/database-transfer.js';
import { mapRecord } from '../../src/library/records.js';
import { decodeNativeTextBytes, nativeTextBytes } from '../../src/database/native-text.js';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { blank, currentMovieSimilar, id, input, recordCandidate, seedCandidate, typeNames } from './movie-similar-current-fixture.ts';

type QueryOutcome = { failed: boolean; diagnostic?: { name: unknown; message: unknown } };

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];

test('movie Similar records this run’s designated Native providers and concrete repository', async () => {
  const { native, report } = await currentMovieSimilar();
  assert.equal(report.nativeExecutionRecorded, true);
  assert.equal(native.results.length, input.cases.length);
  assert.equal(native.results.length, 14);
  for (const result of native.results) assert.equal(result.failed, result.name === 'userless-candidates-throw-before-access', result.name);
  assert.equal(native.liveTv.length, 4);
  assert.equal(native.tmdbMovie.cases.length, input.tmdb.cases.length);
});

test('relational identifier scopes preserve actual Native IsMovie type results on PostgreSQL', async t => {
  const { native } = await currentMovieSimilar();
  const db = await createPostgresTestDatabase(t, 'movie_scope'); await seedCandidate(db);
  for (const [index, scenario] of input.identifierScopes.entries()) {
    const selected = await queryPostgresItemPage(db, { includeitemtypes: scenario.types, ismovie: scenario.isMovie }, {
      itemIdsPlan: { text: `SELECT "Id" FROM ${q(db.schemaName)}."BaseItems" WHERE "Id" IN (${scenario.ids.map((_, index) => '$' + (index + 1)).join(', ')})`,
        values: scenario.ids.map(value => nativeTextBytes(id(value))) },
    });
    const actual = selected.rows.map(row => ({ id: row.Id, name: row.Name, sortName: mapRecord(row)!.SortName }));
    await recordCandidate(scenario.name, actual);
    assert.deepEqual(actual, native.identifierScopes[index].selected, scenario.name);
  }
  await assert.rejects(queryPostgresItemPage(db, {}, { itemIdsPlan: { text: '', values: [] } }));
});

test('Movie/Trailer weighted Similar matches actual native provider on real PostgreSQL', async t => {
  const { native } = await currentMovieSimilar();
  const db = await createPostgresTestDatabase(t, 'movie_similar'), schema = db.schemaName;
  await seedCandidate(db);
  const hydration: number[] = [];
  db.rows = new Proxy(db.rows, {
    apply(target, receiver, args: [name: string, options?: PostgresRowsOptions]) {
      const [name, options] = args;
      if (name === 'BaseItems') {
        const ids = options?.whereIn?.Id;
        assert.ok(ids?.length, 'Only already-selected identifiers may be hydrated');
        hydration.push(ids.length);
      }
      return Reflect.apply(target, receiver, args);
    },
  });
  for (const [index, scenario] of input.cases.entries()) {
    const hydrationStart = hydration.length;
    const expected = native.results[index];
    const options = {
      ranking, sourceId: id(scenario.source), limit: scenario.limit,
      excludeItemIds: [id(scenario.source), ...(scenario.exclude ?? []).map(id)],
      enableExternalContent: scenario.external ?? true,
      userId: scenario.user ? id(scenario.playedUser ? 80 : 81) : undefined,
      visibility: scenario.user && scenario.access !== false ? { topParentIds: [id(90)] } : undefined,
    };
    let rows: Awaited<ReturnType<typeof queryPostgresMovieSimilarRows>> | undefined, failure;
    try { rows = await queryPostgresMovieSimilarRows(db, options); } catch (error) { failure = error; }
    const actual: QueryOutcome & {
      ids?: string[]; items?: Array<string | null>; sortNames?: Array<string | null | undefined>;
    } = { failed: Boolean(failure), ...(rows ? { ids: rows.map(row => row.Id),
      items: rows.map(row => row.Name), sortNames: rows.map(row => mapRecord(row)!.SortName) } : {}),
    ...(failure ? { diagnostic: { name: failureProperty(failure, 'name'), message: failureProperty(failure, 'message') } } : {}) };
    await recordCandidate(scenario.name, actual);
    assert.equal(actual.failed, expected.failed, scenario.name);
    if (!expected.failed) {
      assert.deepEqual(actual.ids, expected.ids, scenario.name);
      assert.deepEqual(actual.items, expected.items, scenario.name);
      assert.deepEqual(actual.sortNames, expected.sortNames, scenario.name);
      assert.ok(hydration.length === hydrationStart || hydration.at(-1)! <= (scenario.limit ?? 50));
    }
  }
  const initialBulkTemplate = { ...blank('BaseItems'), Type: typeNames.Movie, Data: '{}',
    TopParentId: id(90), MediaType: 'Video' };
  const bulkTemplate: typeof initialBulkTemplate & { [key: string]: unknown } = initialBulkTemplate;
  const physicalTemplate = Object.fromEntries(tableDefinition('BaseItems').columns.map(column => [column.name,
    bulkTemplate[column.name] == null || column.type !== 'TEXT' ? bulkTemplate[column.name]
      : '\\x' + nativeTextBytes(bulkTemplate[column.name]).toString('hex')] as const));
  await db.client.query({ text: `INSERT INTO ${q(schema)}."BaseItems"
    SELECT row.* FROM generate_series(1, 20000) entry(number)
    CROSS JOIN LATERAL jsonb_populate_record(NULL::${q(schema)}."BaseItems", $1::jsonb || jsonb_build_object(
      'Id', convert_to('15000000-0000-0000-0000-' || lpad(entry.number::text, 12, '0'), 'UTF8'),
      'Name', convert_to('Bulk movie ' || entry.number, 'UTF8'), 'SortName', convert_to('Bulk movie ' || entry.number, 'UTF8'),
      'PresentationUniqueKey', convert_to('bulk-' || entry.number, 'UTF8'))) row`,
  values: [JSON.stringify(physicalTemplate, (_key, value) => typeof value === 'bigint' ? value.toString() : value)] });
  await db.client.query({ text: `INSERT INTO ${q(schema)}."ItemValuesMap" ("ItemValueId", "ItemId")
    SELECT $1::bytea, convert_to('15000000-0000-0000-0000-' || lpad(number::text, 12, '0'), 'UTF8') FROM generate_series(1, 20000) entry(number)`,
  values: [nativeTextBytes(id(901))] });
  await db.client.query(`ANALYZE ${q(schema)}."BaseItems"`);
  await db.client.query(`ANALYZE ${q(schema)}."ItemValuesMap"`);
  const query = db.client.query.bind(db.client);
  const plans: import('../../src/database/postgres-contracts.js').PostgresQueryConfig[] = [];
  db.client.query = async <Row extends object>(...args: PostgresQueryArguments) => {
    const result = await query<Row>(...args);
    if (typeof args[0] !== 'string' && args[0].text.includes('movie-similar-weighted-page')) {
      plans.push(args[0]);
      assert.ok(result.rows.length <= 3, 'SQL must return only its final page, not catalogue candidates');
    }
    return result;
  };
  const selected = await queryPostgresMovieSimilarRows(db, { ranking, sourceId: id(1), userId: id(81), limit: 3 });
  assert.deepEqual(selected.map(row => row.Id), native.results[0].ids.slice(0, 3));
  assert.equal(hydration.at(-1), 3);
  assert.equal(plans.length, 1);
  const [weightedPlan] = plans;
  const explain = await query<{ 'QUERY PLAN': unknown[] }>({
    ...weightedPlan, text: 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + weightedPlan.text,
  });
  const plan = explain.rows[0]['QUERY PLAN'][0];
  assert.equal(fixtureValue(fixtureValue(plan, "Plan"), "Actual Rows"), 3);
  await recordCandidate('large-catalogue', { candidates: 20000, selected: selected.map(row => ({ id: row.Id,
    name: row.Name, sortName: mapRecord(row)!.SortName })), hydrated: hydration.at(-1), plan });
  t.diagnostic(`20,000-candidate weighted query: ${fixtureValue(plan, "Execution Time")} ms, 3 SQL result rows and 3 hydrated rows.`);
});

test('each weighted movie shortlist retains its own candidates and recognizes mixed stored version IDs', async t => {
  const db = await createPostgresTestDatabase(t, 'movie_shortlist');
  const allowed = id(90), blocked = id(91), sources = [id(10), id(11)];
  const hidden = [id(20), id(21), id(22)];
  const shared = 'A4000000000000000000000000000012', alternate = id(13);
  const userId = id(80);
  await db.insert('Users', { ...blank('Users'), Id: userId, Username: 'viewer', NormalizedUsername: 'VIEWER' });
  const movie = (Id: string, TopParentId: string, extra: { PrimaryVersionId?: string } = {}) => ({ ...blank('BaseItems'), Id, TopParentId, Name: Id,
    Type: typeNames.Movie, MediaType: 'Video', PresentationUniqueKey: Id, Data: '{}', ...extra });
  for (const row of [
    ...sources.map(source => movie(source, allowed)),
    ...hidden.map(candidate => movie(candidate, blocked)),
    movie(shared, allowed),
    movie(alternate, allowed.replaceAll('-', ''), { PrimaryVersionId: 'a4000000-0000-0000-0000-000000000012' }),
  ]) await db.insert('BaseItems', row);
  for (const [ItemValueId, Type, Value, items] of [
    [id(901), 2, 'Private category', [sources[0], ...hidden]],
    [id(902), 4, 'Shared category', [...sources, shared, alternate]],
  ] satisfies [unknown, unknown, unknown, unknown][]) {
    await db.insert('ItemValues', { ItemValueId, Type, Value, CleanValue: Value.toLowerCase() });
    for (const ItemId of items) await db.insert('ItemValuesMap', { ItemValueId, ItemId });
  }
  const options = { ranking, excludeItemIds: sources, userId, enableExternalContent: false };
  const plan = buildPostgresMovieSimilarPlan(db, { ...options, sourceIds: sources, limit: 1,
    visibility: { topParentIds: [allowed] } });
  const { rows } = await db.client.query(plan!);
  assert.deepEqual(rows.map(row => [Number(row.SourceOrder), decodeNativeTextBytes(row.Id)]), [[2, shared]]);
  // A different plugin can prioritize the shared tag over the three private genre
  // matches. The same access and version filters still apply to the shortlist.
  const alternatePlan = buildPostgresMovieSimilarPlan(db, { ...options, sourceIds: sources, limit: 1,
    ranking: { ...ranking, tag: ranking.genre + 1 }, visibility: { topParentIds: [allowed] } });
  const reordered = await db.client.query(alternatePlan!);
  assert.deepEqual(reordered.rows.map(row => [Number(row.SourceOrder), decodeNativeTextBytes(row.Id)]), [[1, shared], [2, shared]]);
  const accessible = await queryPostgresMovieSimilarRows(db, { ...options, sourceId: sources[1], limit: 4 });
  assert.deepEqual(accessible.map(row => row.Id), [shared]);
});

test('TMDb Movie Similar retains Int32 gating, pagination, cancellation and empty-page stop', async () => {
  const calls: Array<[type: string, id: TmdbIdentifier , page: number, language: TmdbLanguage , options?: TmdbRequestOptions | undefined]> = [], signal = new AbortController().signal;
  const provider = createTmdbMovieSimilarProvider({ client: { configuration: testDouble<import('../../plugins/tmdb/configuration.js').TmdbConfiguration>({ SimilarItemsCacheDays: 2 }),
    recommendations: async (...args) => {
      calls.push(args);
      return args[2] === 1 ? { Results: [{ id: 31 }, { id: 32 }], TotalPages: 3 } : { Results: [], TotalPages: 3 };
    } } });
  const refs: Array<{ ProviderName: string; ProviderId: string; Score: null; }> = [] as { ProviderName: string; ProviderId: string; Score: null; }[];
  for await (const ref of provider.getReferences({ ProviderIds: { tmdb: ' +17 ' } }, {}, signal)) refs.push(ref);
  assert.deepEqual(refs, [{ ProviderName: 'Tmdb', ProviderId: '31', Score: null }, { ProviderName: 'Tmdb', ProviderId: '32', Score: null }]);
  assert.deepEqual(calls, [['Movie', 17, 1, 'null,en', { signal }], ['Movie', 17, 2, 'null,en', { signal }]]);
  assert.equal(provider.cacheDuration(), 172_800_000);
  for await (const _ref of provider.getReferences({ ProviderIds: { Tmdb: '2147483648' } }, {}, signal)) assert.fail('Invalid id yielded a reference');
  assert.equal(calls.length, 2);
});

test('Live TV Similar returns actual Native type, metadata, count and bounded membership results', async t => {
  const { native } = await currentMovieSimilar();
  const db = await createPostgresTestDatabase(t, 'movie_live_tv'); await seedCandidate(db);
  const program = mapRecord({ ...blank('BaseItems'), Id: id(999), Type: typeNames.LiveTvProgram,
    Data: '{"IsMovie":false,"IsSeries":true}', IsMovie: true, IsSeries: false,
    EpisodeTitle: 'Stored episode', IsRepeat: true });
  assert.equal(program!.IsMovie, true); assert.equal(program!.IsSeries, false);
  assert.equal(program!.EpisodeTitle, 'Stored episode'); assert.equal(program!.IsRepeat, true);
  const projected = (rows: NativeItemRow[]) => rows.map((row) => {
    const item = mapRecord(row);
    return { id: row.Id, name: item!.Name, type: item!.Type === 'LiveTvProgram' ? 'Program' : item!.Type,
      sortName: item!.SortName, genres: item!.Genres, tags: item!.Tags };
  });
  const byId = <Entry extends { id: string }>(values: Iterable<Entry>) =>
    [...values].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  for (const [index, scenario] of input.liveTv.cases.entries()) {
    const expected = native.liveTv[index];
    const source = { Type: 'LiveTvProgram', Genres: input.liveTv.genres, Tags: input.liveTv.tags,
      IsMovie: scenario.isMovie, IsSeries: scenario.isSeries };
    const selection = selectLocal(source, { enableExternalContent: scenario.external });
    const select = async (limit: number) => selection ? projected(await queryPostgresLocalSimilarRows(db,
      { ...localSimilarSelection(selection, source, { limit, excludeItemIds: [input.liveTv.sourceId, ...input.liveTv.exclude].map(id) }),
        userId: id(80) })) : [];
    let pool: Awaited<ReturnType<typeof select>> | undefined, selected: Awaited<ReturnType<typeof select>> | undefined, failure;
    try { pool = await select(input.liveTv.poolLimit); selected = await select(input.liveTv.limit); } catch (error) { failure = error; }
    const actual: QueryOutcome & { pool?: Awaited<ReturnType<typeof select>>; selected?: Awaited<ReturnType<typeof select>> } = {
      failed: Boolean(failure), pool, selected,
      ...(failure ? { diagnostic: { name: failureProperty(failure, 'name'), message: failureProperty(failure, 'message') } } : {}) };
    await recordCandidate('live-tv-' + scenario.name, actual);
    assert.equal(expected.failed, false, scenario.name + ': the declared Native query must execute.');
    assert.equal(actual.failed, expected.failed, scenario.name);
    if (scenario.isMovie) assert.ok(expected.pool.length > input.liveTv.limit,
      scenario.name + ': the declared catalogue must exercise limited selection.');
    if (!scenario.isMovie && scenario.isSeries) assert.ok(expected.pool.length > 0,
      scenario.name + ': the declared catalogue must exercise Series results.');
    assert.ok(pool && selected, scenario.name);
    assert.deepEqual(byId(pool), byId(expected.pool), scenario.name + ': complete eligible content');
    assert.equal(selected.length, expected.selected.length, scenario.name + ': actual provider limit/count');
    assert.equal(new Set(selected.map(item => item.id)).size, selected.length);
    for (const item of [...selected, ...expected.selected]) {
      assert.deepEqual(item, pool.find(value => value.id === item.id), scenario.name + ': random result membership and metadata');
    }
  }
});

test('TMDb Movie Similar references and transport requests match actual native TMDbLib provider', async t => {
  const { native } = await currentMovieSimilar();
  let mode = 'success'; const requests: string[] = [];
  const client = new TmdbClient({ baseUrl: 'http://tmdb.invalid/3/', apiKey: 'oracle-key',
    configuration: { SimilarItemsCacheDays: input.tmdb.cacheDays }, fetch: async (request: string | URL | Request) => {
      const url = new URL(request instanceof Request ? request.url : request);
      requests.push(url.href);
      if (url.pathname.endsWith('/configuration')) return Response.json(input.tmdb.configuration);
      if (mode === 'failure') throw new Error('Controlled movie transport failure');
      return Response.json(mode === 'empty' ? input.tmdb.emptyPage
        : url.searchParams.get('page') === '2' ? input.tmdb.secondPage : input.tmdb.firstPage);
    } });
  t.after(() => client.close());
  const provider = createTmdbMovieSimilarProvider({ client });
  assert.equal(provider.cacheDuration(), native.tmdbMovie.cacheMilliseconds);
  const requestShape = (text: string | URL) => {
    const url = new URL(text);
    return { origin: url.origin, path: url.pathname, query: [...url.searchParams].sort(([left], [right]) => left.localeCompare(right)) };
  };
  for (const [index, scenario] of input.tmdb.cases.entries()) {
    const expected = native.tmdbMovie.cases[index];
    mode = scenario.mode; requests.length = 0;
    const references: Array<{ ProviderName: string; ProviderId: string; Score: null; }> = [] as { ProviderName: string; ProviderId: string; Score: null; }[];
    const cancellation = new AbortController(); if (scenario.cancelled) cancellation.abort();
    for await (const reference of provider.getReferences({ ProviderIds: scenario.value ? { Tmdb: scenario.value } : {} }, {}, cancellation.signal)) {
      references.push(reference);
    }
    await recordCandidate('tmdb-' + scenario.name, { references, requests });
    assert.deepEqual(references, expected.references, expected.name);
    assert.deepEqual(requests.map(requestShape), expected.requests.map(requestShape), expected.name);
  }
});

test('ItemValues native insertion order survives SQLite/PostgreSQL exchange and runtime reinsertion', async t => {
  const db = await createPostgresTestDatabase(t, 'movie_value');
  const sqlite = new SqliteDatabase(':memory:', { create: true });
  const directory = await mkdtemp(path.join(tmpdir(), 'mediamanager-movie-value-order-'));
  t.after(async () => {
    sqlite.close();
    await rm(directory, { recursive: true, force: true });
  });
  const value = (number: number) => ({ ItemValueId: id(number), Type: 2, Value: `Value ${number}`, CleanValue: 'same-clean-value' });
  sqlite.insert('ItemValues', value(990)); sqlite.insert('ItemValues', value(989));
  const instanceBinding = { serverId: id(80).replaceAll('-', ''), originIdentityDigest: 'f'.repeat(64) };
  await transferDatabase(sqlite, db, { instanceBinding, batchSize: 1 });
  let first = await db.relationRowsInInsertionOrder('ItemValues', { limit: 1 });
  const second = await db.relationRowsInInsertionOrder('ItemValues', { limit: 1, after: first.after });
  assert.equal(first.rows[0].ItemValueId, id(990)); assert.equal(second.rows[0].ItemValueId, id(989));
  await db.insert('ItemValues', value(991));
  await db.delete('ItemValues', { ItemValueId: id(989) });
  await db.insert('ItemValues', value(989));
  const before = await db.relationRowsInInsertionOrder('ItemValues', { limit: 10 });
  assert.deepEqual(before.rows.map(row => row.ItemValueId), [990, 991, 989].map(id));
  await db.preflight();
  const completeBefore = await databaseDigest(db);
  const output = path.join(directory, 'current.sqlite');
  await exportCurrentSqlite(db, output, { batchSize: 1, testOnlyAllowSyntheticEnvelope: true });
  const exported = new SqliteDatabase(output);
  try {
    const after = await exported.relationRowsInInsertionOrder('ItemValues', { limit: 10 });
    assert.deepEqual(after.rows, before.rows);
    const completeExport = await databaseDigest(exported);
    assert.deepEqual(completeExport, completeBefore);
    const returned = await createPostgresTestDatabase(t, 'movie_returned');
    await transferDatabase(exported, returned, { instanceBinding, batchSize: 1 });
    const completeReturned = await databaseDigest(returned);
    const returnedValues = await returned.relationRowsInInsertionOrder('ItemValues', { limit: 10 });
    assert.deepEqual(completeReturned, completeBefore); assert.deepEqual(returnedValues.rows, before.rows);
    await recordCandidate('item-values-exchange', { before: before.rows, after: after.rows, returned: returnedValues.rows,
      completeBefore, completeExport, completeReturned });
  } finally { exported.close(); }
});
