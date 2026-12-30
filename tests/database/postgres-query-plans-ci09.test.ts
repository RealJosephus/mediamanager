import test from 'node:test';
import assert from 'node:assert/strict';
import { quoteIdentifier as q, tableDefinition } from '../../src/database/model.js';
import { nativeTextBytes } from '../../src/database/native-text.js';
import { nativeTextSql } from '../../src/database/native-text-sql.js';
import { buildPostgresItemPageQuery, queryPostgresItemPage } from '../../src/database/postgres-item-query.js';
import { postgresRuntimeIndexNames } from '../../src/database/postgres-runtime-schema.js';
import { resolvePostgresSearchCollation } from '../../src/library/postgres-search-provider.js';
import { queryPostgresMovieSimilarRows } from '../../src/library/postgres-similar-items-query.js';
import { ranking } from '../../plugins/local-similarity/index.js';
import { createPostgresTestDatabase, postgresTestConnectionString } from './postgres-fixture.ts';

export const requiredValidationServices = ['postgres'];

interface ExplainNode {
  'Node Type'?: string;
  'Index Name'?: string;
  'Relation Name'?: string;
  'Subplan Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'Temp Read Blocks'?: number;
  'Temp Written Blocks'?: number;
  Plans?: ExplainNode[];
}

function flattenPlan(node: ExplainNode): ExplainNode[] {
  return [node, ...(node.Plans ?? []).flatMap(flattenPlan)];
}

function usedIndexes(root: ExplainNode): string[] {
  return [...new Set(flattenPlan(root).map(node => node['Index Name']).filter((name): name is string => typeof name === 'string'))];
}

function summarizePlan(explain: { Plan: ExplainNode; 'Execution Time'?: number }) {
  const all = flattenPlan(explain.Plan);
  return {
    executionTimeMs: explain['Execution Time'] ?? null,
    indexes: usedIndexes(explain.Plan),
    totalActualRows: all.reduce((sum, node) => sum + (node['Actual Rows'] ?? 0), 0),
    totalActualLoops: all.reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0),
    tempWrittenBlocks: all.reduce((sum, node) => sum + (node['Temp Written Blocks'] ?? 0), 0),
  };
}

const blank = (table: string) => Object.fromEntries(tableDefinition(table).columns
  .filter(column => !column.generated)
  .map(column => {
    const type = column.clrType.replace('?', '');
    return [column.name, type === 'DateTime' ? '2026-10-01 00:00:00'
      : column.nullable ? null : type === 'bool' ? false
        : column.type === 'TEXT' ? '' : type === 'long' || type === 'uint' ? 0n : 0] as const;
  }));

test('CI-09 offline: runtime schema declares normalized preference, search history, channel, and external series indexes', () => {
  for (const name of [
    'mm_runtime_search_history_user_item_normalized_idx',
    'mm_runtime_custom_item_display_prefs_item_normalized_idx',
    'mm_runtime_item_display_prefs_item_normalized_idx',
    'mm_runtime_baseitems_channel_normalized_idx',
    'mm_runtime_baseitems_external_series_idx',
  ]) {
    assert.ok(postgresRuntimeIndexNames.includes(name), `Missing runtime index: ${name}`);
    assert.ok(Buffer.byteLength(name) <= 63, `Index name exceeds 63 bytes: ${name}`);
  }
});

test('CI-09 PERF-3: natural PG 17 plans use normalized preference, search history, channel, and external series indexes with D/N equivalence', {
  skip: !postgresTestConnectionString,
  timeout: 60000,
}, async t => {
  const database = await createPostgresTestDatabase(t, 'ci09_perf3');
  const schema = database.schemaName;
  const { guidLower } = nativeTextSql(schema);
  const id = (n: number, compact = false) => {
    const full = `c9000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    return compact ? full.replaceAll('-', '') : full;
  };
  const userIdD = id(1);
  const userIdN = id(1, true);
  const targetItemN = id(500, true);
  const targetChannelD = id(900);
  const targetChannelN = id(900, true);

  await database.insert('Users', { ...blank('Users'), Id: userIdD, Username: 'planuser', NormalizedUsername: 'PLANUSER' });
  const baseRows = Array.from({ length: 600 }, (_, i) => {
    const n = i + 10;
    const isTarget = n === 500;
    return {
      ...blank('BaseItems'),
      Id: isTarget ? targetItemN : id(n),
      Type: 'MediaBrowser.Controller.Entities.Movies.Movie',
      Name: `Movie ${n}`,
      CleanName: `movie ${n}`,
      SortName: `movie ${String(n).padStart(4, '0')}`,
      ChannelId: isTarget ? targetChannelN : (n % 20 === 0 ? id(901 + (n % 10)) : null),
      ExternalSeriesId: isTarget ? 'ext-series-target' : (n % 15 === 0 ? `ext-series-${n}` : null),
      Data: '{}',
    };
  });
  await database.insertBatch('BaseItems', baseRows);

  const customPrefs = Array.from({ length: 600 }, (_, i) => {
    const n = i + 10;
    return {
      ...blank('CustomItemDisplayPreferences'),
      UserId: n === 500 ? userIdN : userIdD,
      ItemId: n === 500 ? targetItemN : id(n),
      Client: 'emby',
      Key: 'search-history',
      Value: String(1_700_000_000_000 + n),
    };
  });
  await database.insertBatch('CustomItemDisplayPreferences', customPrefs);

  const itemPrefs = Array.from({ length: 600 }, (_, i) => {
    const n = i + 10;
    return {
      ...blank('ItemDisplayPreferences'),
      UserId: userIdD,
      ItemId: n === 500 ? targetItemN : id(n),
      Client: 'emby',
      SortBy: 'SortName',
    };
  });
  await database.insertBatch('ItemDisplayPreferences', itemPrefs);
  await database.client.query(`ANALYZE ${q(schema)}."BaseItems", ${q(schema)}."CustomItemDisplayPreferences", ${q(schema)}."ItemDisplayPreferences"`);

  const explainNatural = async (sql: string, values: readonly unknown[]) => {
    const res = await database.client.query<{ 'QUERY PLAN': Array<{ Plan: ExplainNode; 'Execution Time': number }> }>({
      text: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
      values,
    });
    return res.rows[0]['QUERY PLAN'][0];
  };

  // 1. Search history predicate using normalized UserId + ItemId
  const historySql = `SELECT "Value" FROM ${q(schema)}."CustomItemDisplayPreferences"
    WHERE "Client" = $1 AND "Key" = $2
      AND replace(${guidLower('"UserId"')}, '-', '') = $3
      AND replace(${guidLower('"ItemId"')}, '-', '') = $4 LIMIT 1`;
  const historyPlan = await explainNatural(historySql, [nativeTextBytes('emby'), nativeTextBytes('search-history'), userIdN, targetItemN]);
  const historyIndexes = usedIndexes(historyPlan.Plan);
  assert.ok(
    historyIndexes.includes('mm_runtime_search_history_user_item_normalized_idx')
      || historyIndexes.includes('mm_runtime_custom_item_display_prefs_item_normalized_idx'),
    `Expected normalized index on CustomItemDisplayPreferences search history, got: ${JSON.stringify(historyIndexes)}`,
  );

  // 2. CustomItemDisplayPreferences deletion lookup predicate
  const customDelSql = `SELECT "Id" FROM ${q(schema)}."CustomItemDisplayPreferences" WHERE replace(${guidLower('"ItemId"')}, '-', '') = $1`;
  const customDelPlan = await explainNatural(customDelSql, [targetItemN]);
  assert.ok(
    usedIndexes(customDelPlan.Plan).includes('mm_runtime_custom_item_display_prefs_item_normalized_idx'),
    `Expected mm_runtime_custom_item_display_prefs_item_normalized_idx, got: ${JSON.stringify(usedIndexes(customDelPlan.Plan))}`,
  );

  // 3. ItemDisplayPreferences deletion lookup predicate
  const itemDelSql = `SELECT "Id" FROM ${q(schema)}."ItemDisplayPreferences" WHERE replace(${guidLower('"ItemId"')}, '-', '') = $1`;
  const itemDelPlan = await explainNatural(itemDelSql, [targetItemN]);
  assert.ok(
    usedIndexes(itemDelPlan.Plan).includes('mm_runtime_item_display_prefs_item_normalized_idx'),
    `Expected mm_runtime_item_display_prefs_item_normalized_idx, got: ${JSON.stringify(usedIndexes(itemDelPlan.Plan))}`,
  );

  // 4. ChannelId normalized lookup with D/N equivalence
  const channelQueryD = buildPostgresItemPageQuery(database, { channelids: [targetChannelD] });
  const channelPlan = await explainNatural(channelQueryD.text, channelQueryD.values);
  assert.ok(
    usedIndexes(channelPlan.Plan).includes('mm_runtime_baseitems_channel_normalized_idx'),
    `Expected mm_runtime_baseitems_channel_normalized_idx, got: ${JSON.stringify(usedIndexes(channelPlan.Plan))}`,
  );
  const resD = await queryPostgresItemPage(database, { channelids: [targetChannelD] });
  const resN = await queryPostgresItemPage(database, { channelids: [targetChannelN] });
  assert.equal(resD.total, 1);
  assert.deepEqual(resD.rows.map(r => r.Id), resN.rows.map(r => r.Id));

  // 5. ExternalSeriesId lookup
  const extPlanQuery = buildPostgresItemPageQuery(database, { externalseriesid: 'ext-series-target' });
  const extPlan = await explainNatural(extPlanQuery.text, extPlanQuery.values);
  assert.ok(
    usedIndexes(extPlan.Plan).includes('mm_runtime_baseitems_external_series_idx'),
    `Expected mm_runtime_baseitems_external_series_idx, got: ${JSON.stringify(usedIndexes(extPlan.Plan))}`,
  );

  t.diagnostic(JSON.stringify({
    history: summarizePlan(historyPlan),
    customDel: summarizePlan(customDelPlan),
    itemDel: summarizePlan(itemDelPlan),
    channel: summarizePlan(channelPlan),
    externalSeries: summarizePlan(extPlan),
  }));
});

test('CI-09 PERF-2: memory_sort_state executes on mixed episodes across two scales with deterministic order, pagination, and D/N parity', {
  skip: !postgresTestConnectionString,
  timeout: 60000,
}, async t => {
  const database = await createPostgresTestDatabase(t, 'ci09_perf2');
  const diagnostics: Record<string, unknown> = {};

  for (const scale of [24, 96] as const) {
    const prefix = scale === 24 ? 'a' : 'b';
    const id = (n: number, compact = false) => {
      const full = `c92${prefix}0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
      return compact ? full.replaceAll('-', '') : full;
    };
    const seriesId = id(1);
    const seasonId = id(2);
    const seriesKey = `mixed-series-${scale}`;
    const rows: Record<string, unknown>[] = [
      { ...blank('BaseItems'), Id: seriesId, Type: 'MediaBrowser.Controller.Entities.TV.Series', IsFolder: true, Name: seriesKey, CleanName: seriesKey, SortName: seriesKey, PresentationUniqueKey: seriesKey, Data: '{}' },
      { ...blank('BaseItems'), Id: seasonId, ParentId: seriesId, SeriesId: seriesId, Type: 'MediaBrowser.Controller.Entities.TV.Season', IsFolder: true, IndexNumber: 1, Name: 'Season 1', CleanName: 'season 1', SortName: 'season 1', PresentationUniqueKey: `${seriesKey}-s1`, SeriesPresentationUniqueKey: seriesKey, Data: '{}' },
    ];
    for (let i = 0; i < scale; i++) {
      const isSpecial = i % 6 === 0;
      const isUndatedTie = !isSpecial && i % 4 === 1;
      rows.push({
        ...blank('BaseItems'),
        Id: i % 2 === 0 ? id(100 + i) : id(100 + i, true),
        ParentId: seasonId,
        SeasonId: seasonId,
        SeriesId: seriesId,
        Type: 'MediaBrowser.Controller.Entities.TV.Episode',
        Name: `Ep ${i}`,
        CleanName: `ep ${i}`,
        SortName: `ep-${String(i).padStart(4, '0')}`,
        ParentIndexNumber: isSpecial ? 0 : 1,
        IndexNumber: isSpecial ? i + 1 : Math.floor(i / 2) + 1,
        PremiereDate: isUndatedTie ? null : `2026-01-${String((i % 28) + 1).padStart(2, '0')} 00:00:00`,
        SeriesPresentationUniqueKey: seriesKey,
        Data: isSpecial ? JSON.stringify({ AirsBeforeSeasonNumber: 1, AirsBeforeEpisodeNumber: Math.floor(i / 2) + 1 }) : '{}',
      });
    }
    await database.insertBatch('BaseItems', rows);
    await database.client.query(`ANALYZE ${q(database.schemaName)}."BaseItems"`);

    const fullD = await queryPostgresItemPage(database, { sortby: ['AiredEpisodeOrder'] }, { scope: { parentId: seasonId }, resumableMode: 'memory' });
    const fullN = await queryPostgresItemPage(database, { sortby: ['AiredEpisodeOrder'] }, { scope: { parentId: seasonId.replaceAll('-', '') }, resumableMode: 'memory' });
    const sliced = await queryPostgresItemPage(database, { sortby: ['AiredEpisodeOrder'], startindex: 5, limit: 10 }, { scope: { parentId: seasonId }, resumableMode: 'memory' });

    assert.equal(fullD.total, scale);
    assert.deepEqual(fullD.rows.map(r => r.Id), fullN.rows.map(r => r.Id), 'D and N parentId formats must produce identical order');
    assert.deepEqual(sliced.rows.map(r => r.Id), fullD.rows.slice(5, 15).map(r => r.Id), 'Paginated slice must match full ordered result');

    const [explain] = (await database.client.query<{ 'QUERY PLAN': Array<{ Plan: ExplainNode; 'Execution Time': number }> }>({
      text: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${fullD.plan.text}`,
      values: fullD.plan.values,
    })).rows[0]['QUERY PLAN'];
    const recursiveNode = flattenPlan(explain.Plan).find(node => node['Subplan Name'] === 'CTE memory_sort_state');
    assert.ok(recursiveNode && (recursiveNode['Actual Rows'] ?? 0) > 0, `Expected memory_sort_state to execute at scale=${scale}`);
    diagnostics[`scale_${scale}`] = {
      recursiveRows: recursiveNode['Actual Rows'],
      recursiveLoops: recursiveNode['Actual Loops'],
      ...summarizePlan(explain),
    };
  }
  t.diagnostic(JSON.stringify(diagnostics));
});

test('CI-09 PERF-1 & PERF-4: visibility-constrained queries, similar items, and temporary collations maintain exact isolation and cleanup across two scales', {
  skip: !postgresTestConnectionString,
  timeout: 60000,
}, async t => {
  const database = await createPostgresTestDatabase(t, 'ci09_perf1_4');
  const schema = database.schemaName;
  const id = (n: number) => `c9400000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const userId = id(1);
  const allowedLib = id(2);
  const blockedLib = id(3);
  await database.insert('Users', { ...blank('Users'), Id: userId, Username: 'restricted', NormalizedUsername: 'RESTRICTED' });
  await database.insertBatch('BaseItems', [
    { ...blank('BaseItems'), Id: allowedLib, TopParentId: allowedLib, Type: 'MediaBrowser.Controller.Entities.CollectionFolder', IsFolder: true, Name: 'Allowed Library', CleanName: 'allowed library', SortName: 'allowed library', PresentationUniqueKey: allowedLib, Data: '{}' },
    { ...blank('BaseItems'), Id: blockedLib, TopParentId: blockedLib, Type: 'MediaBrowser.Controller.Entities.CollectionFolder', IsFolder: true, Name: 'Blocked Library', CleanName: 'blocked library', SortName: 'blocked library', PresentationUniqueKey: blockedLib, Data: '{}' },
  ]);
  await database.insertBatch('ItemValues', [
    { ItemValueId: id(900), Type: 2, Value: 'Sci-Fi', CleanValue: 'sci-fi' },
    { ItemValueId: id(901), Type: 4, Value: 'RestrictedTag', CleanValue: 'restrictedtag' },
    { ItemValueId: id(902), Type: 4, Value: 'SafeTag', CleanValue: 'safetag' },
  ]);

  const diagnostics: Record<string, unknown> = {};
  for (const scale of [64, 256] as const) {
    const baseOffset = scale === 64 ? 100 : 1000;
    const movies = Array.from({ length: scale }, (_, i) => {
      const n = baseOffset + i;
      const inAllowed = i % 2 === 0;
      const hasBlockedTag = i % 8 === 0;
      return {
        ...blank('BaseItems'),
        Id: id(n),
        TopParentId: inAllowed ? allowedLib : blockedLib,
        ParentId: inAllowed ? allowedLib : blockedLib,
        Type: 'MediaBrowser.Controller.Entities.Movies.Movie',
        IsMovie: true,
        MediaType: 'Video',
        Name: `Film ${n}`,
        CleanName: `film ${n}`,
        SortName: `film ${String(n).padStart(4, '0')}`,
        Tags: hasBlockedTag ? 'RestrictedTag' : 'SafeTag',
        InheritedParentalRatingValue: 5,
        PresentationUniqueKey: `film-${n}`,
        Data: '{}',
      };
    });
    await database.insertBatch('BaseItems', movies);
    await database.insertBatch('ItemValuesMap', movies.flatMap(movie => [
      { ItemValueId: id(900), ItemId: movie.Id },
      { ItemValueId: movie.Tags === 'RestrictedTag' ? id(901) : id(902), ItemId: movie.Id },
    ]));
    await database.client.query(`ANALYZE ${q(schema)}."BaseItems", ${q(schema)}."ItemValues", ${q(schema)}."ItemValuesMap"`);

    const visibility = { topParentIds: [allowedLib], blockedTags: ['RestrictedTag'], maxRating: 10 };
    const pageD = await queryPostgresItemPage(database, {
      includeitemtypes: ['Movie'],
      sortby: ['SortName'],
      startindex: 0,
      limit: 10,
    }, { userId, visibility });
    const pageN = await queryPostgresItemPage(database, {
      includeitemtypes: ['Movie'],
      sortby: ['SortName'],
      startindex: 0,
      limit: 10,
    }, { userId: userId.replaceAll('-', ''), visibility: { ...visibility, topParentIds: [allowedLib.replaceAll('-', '')] } });

    assert.equal(pageD.total, pageN.total);
    assert.deepEqual(pageD.rows.map(r => r.Id), pageN.rows.map(r => r.Id));
    assert.ok(pageD.rows.every(row => row.TopParentId === allowedLib && row.Tags !== 'RestrictedTag'),
      'Visibility query must never leak blocked library or blocked tag rows');

    const [explain] = (await database.client.query<{ 'QUERY PLAN': Array<{ Plan: ExplainNode; 'Execution Time': number }> }>({
      text: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${pageD.plan.text}`,
      values: pageD.plan.values,
    })).rows[0]['QUERY PLAN'];

    const similar = await queryPostgresMovieSimilarRows(database, {
      ranking,
      sourceId: id(baseOffset + 2),
      userId,
      visibility,
      limit: 5,
      enableExternalContent: false,
    });
    assert.ok(similar.every(row => row.TopParentId === allowedLib && row.Tags !== 'RestrictedTag'),
      'Similar items must enforce user visibility boundaries');

    diagnostics[`scale_${scale}`] = {
      visibleTotal: pageD.total,
      similarCount: similar.length,
      plan: summarizePlan(explain),
    };
  }

  // PERF-1: verify balanced temporary ICU collation DDL count and zero leaked pg_temp collations
  let created = 0, dropped = 0;
  const allocatedNames: string[] = [];
  database.queryHook = async (...args) => {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
    const createMatch = /^CREATE COLLATION "pg_temp"\."(mm_search_[a-f0-9]+)"/u.exec(text);
    if (createMatch) { created++; allocatedNames.push(createMatch[1]); }
    if (/^DROP COLLATION IF EXISTS "pg_temp"\."mm_search_[a-f0-9]+"/u.test(text)) dropped++;
    return database.client.query(...args);
  };
  try {
    await database.withConnection(async session => {
      for (let i = 0; i < 3; i++) {
        const scope = await resolvePostgresSearchCollation(session, 'en-US');
        await scope.release();
      }
    });
  } finally {
    database.queryHook = null;
  }
  assert.equal(created, 3);
  assert.equal(dropped, 3);
  const remaining = await database.client.query(
    'SELECT collname FROM pg_catalog.pg_collation WHERE collname = ANY($1::text[])',
    [allocatedNames],
  );
  assert.deepEqual(remaining.rows, []);
  diagnostics.collationDdl = { created, dropped };
  t.diagnostic(JSON.stringify(diagnostics));
});
