import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PostgresDatabase } from '../../src/database/postgres.js';
import type {
  PostgresClient,
  PostgresPhysicalClient,
  PostgresPool,
  PostgresQuery,
  PostgresQueryArguments,
  PostgresResult,
  PostgresRow,
} from '../../src/database/postgres-contracts.js';
import type { LiveTvStateDatabase } from '../../src/database/live-tv-recording-retention.js';
import { DomainStore } from '../../src/database/domain-store.js';
import type { DomainConnection, DomainConnectionPool } from '../../src/database/domain-store.js';
import { buildPostgresItemPageQuery, queryPostgresDtoChildCounts } from '../../src/database/postgres-item-query.js';
import { deletePostgresItemRowsFromPlan, loadPostgresScopedUserData } from '../../src/database/postgres-persistence-query.js';
import { dropPostgresTemporaryTables } from '../../src/database/postgres-temporary-tables.js';
import { initializeLiveTvState } from '../../src/database/live-tv-state-import.js';
import { nativeTextFunctionStatements } from '../../src/database/native-text-functions.js';
import { postgresRuntimeFunctions, postgresRuntimeIndexes } from '../../src/database/postgres-runtime-schema.js';
import { testDouble } from '../helpers/test-double.ts';

function fakePhysicalClient(id: string, onQuery: (...args: PostgresQueryArguments) => Promise<{ rows: unknown[]; rowCount: number }>,
  options: { host?: string; port?: number } = {}) {
  const client = {
    id,
    host: options.host,
    port: options.port,
    query: (...args: PostgresQueryArguments) => onQuery(...args),
    release: () => undefined,
    end: async () => undefined,
    on: () => client,
    once: () => client,
    off: () => client,
    removeListener: () => client,
    getTransactionStatus: () => 'I' as const,
  };
  return testDouble<PostgresPhysicalClient>(client);
}

test('hasTransactionControl catches mixed standard + E-escape strings and Unicode dollar-quote tags', async () => {
  const executed: string[] = [];
  const client = fakePhysicalClient('c1', async (query) => {
    const text = typeof query === 'string' ? query : query.text;
    executed.push(text);
    return { rows: [], rowCount: 0 };
  });
  const pool = testDouble<PostgresPool>({
    options: {},
    connect: async () => client,
    end: async () => undefined,
    on: () => pool,
  });
  const db = new PostgresDatabase(pool, 'media');
  // Bypass configureConnection schema setup by allowing SET queries in mock
  await assert.rejects(
    db.client.query(`SELECT '\\', E'\\'' ; COMMIT; -- '`),
    /transaction control requires database\.transaction/i,
  );
  await assert.rejects(
    db.client.query(`SELECT $标签$safe$标签$; COMMIT;`),
    /transaction control requires database\.transaction/i,
  );
  await db.client.query(`SELECT $标签$COMMIT$标签$`);
  assert.ok(executed.some(sql => sql.includes('$标签$COMMIT$标签$')));
});

test('queryHook preserves cross-session target, avoids double queryOverride, and never leaks ended sessions to pooledQuery', async () => {
  const calls: string[] = [];
  let nextClient = 0;
  const c1 = fakePhysicalClient('c1', async (q) => {
    const text = typeof q === 'string' ? q : q.text;
    if (text.startsWith('SELECT')) calls.push(`c1:${text}`);
    return { rows: [], rowCount: 0 };
  });
  const c2 = fakePhysicalClient('c2', async (q) => {
    const text = typeof q === 'string' ? q : q.text;
    if (text.startsWith('SELECT')) calls.push(`c2:${text}`);
    return { rows: [], rowCount: 0 };
  });
  const cPool = fakePhysicalClient('cPool', async (q) => {
    const text = typeof q === 'string' ? q : q.text;
    if (text.startsWith('SELECT')) calls.push(`cPool:${text}`);
    return { rows: [], rowCount: 0 };
  });
  const clients = [c1, c2, cPool];
  const pool = testDouble<PostgresPool>({
    options: {},
    connect: async () => clients[nextClient++] ?? cPool,
    end: async () => undefined,
    on: () => pool,
  });
  const db = new PostgresDatabase(pool, 'media');
  const originalRootQuery = db.client.query;
  db.client.query = function <Row extends object = PostgresRow>(...args: PostgresQueryArguments) {
    return originalRootQuery.call(this, ...args) as Promise<PostgresResult<Row>>;
  };

  let overrideCount = 0;
  let endedSession: PostgresDatabase | undefined;
  let session2Handle!: PostgresDatabase;
  const session2Ready = Promise.withResolvers<void>();
  const releaseSession2 = Promise.withResolvers<void>();
  await db.withConnection(async session1 => {
    const second = db.runDetached(() => db.withConnection(async session2 => {
      session2Handle = session2;
      endedSession = session2;
      const orig2 = session2.client.query;
      session2.client.query = function <Row extends object = PostgresRow>(...args: PostgresQueryArguments) {
        overrideCount += 1;
        return orig2.call(this, ...args) as Promise<PostgresResult<Row>>;
      };
      session2Ready.resolve();
      await releaseSession2.promise;
    }));
    await session2Ready.promise;
    assert.notEqual(session1, session2Handle);
    // Cross-session query while operationContext is session1 must route to c2 and invoke override once
    await session2Handle.client.query('SELECT 2');
    // Direct root query inside session1 reentrantly routes to session1 (c1)
    await db.client.query('SELECT 3');
    releaseSession2.resolve();
    await second;
    // Cross-session query on endedSession from inside active session1 must NOT leak to c1 or cPool
    await endedSession!.client.query('SELECT 4');
  });

  assert.equal(overrideCount, 2, 'session2 queryOverride must be invoked once per direct call, never twice');
  assert.deepEqual(calls, ['c2:SELECT 2', 'c1:SELECT 3', 'c2:SELECT 4']);
});

test('databaseIdentity matches between root handle and session under Unix socket connectionString', async () => {
  const client = fakePhysicalClient('sock', async () => ({
    rows: [{ database_name: 'media', database_oid: '16384', server_address: null, server_port: null }],
    rowCount: 1,
  }), { host: '/var/run/postgresql', port: 5432 });
  const pool = testDouble<PostgresPool>({
    options: { connectionString: 'postgresql:///media?host=/var/run/postgresql&port=5432' },
    connect: async () => client,
    end: async () => undefined,
    on: () => pool,
  });
  const db = new PostgresDatabase(pool, 'media');
  const rootIdentity = await db.databaseIdentity();
  const sessionIdentity = await db.withConnection(session => session.databaseIdentity());
  assert.deepEqual(rootIdentity, {
    database: 'media',
    databaseOid: '16384',
    serverAddress: '/var/run/postgresql',
    serverPort: 5432,
  });
  assert.deepEqual(rootIdentity, sessionIdentity);
});

test('DomainStore blocks escaped writeLock continuations, serializes read/write phases, and rejects writes in read-only tx', async () => {
  const events: string[] = [];
  let lockCount = 0;
  const makeConnection = (): DomainConnection<never> => {
    const conn = {
      connectionSession: true,
      inTransaction: false,
      schemaName: 'media',
      client: {
        query: async (input: unknown) => {
          const text = typeof input === 'string' ? input : (input as { text: string }).text;
          if (text.includes('pg_try_advisory_lock') || text.includes('pg_advisory_lock')) {
            lockCount += 1; events.push('lock');
            return { rows: [{ locked: true }], rowCount: 1 };
          }
          if (text.includes('pg_advisory_unlock')) { events.push('unlock'); return { rows: [{ unlocked: true }], rowCount: 1 }; }
          return { rows: [], rowCount: 0 };
        },
      },
      discardConnection: () => undefined,
      transaction: async <R>(op: (db: never) => R | PromiseLike<R>) => {
        conn.inTransaction = true;
        events.push('tx-start');
        try { return await op(conn as never); }
        finally { events.push('tx-end'); conn.inTransaction = false; }
      },
    };
    return conn as unknown as DomainConnection<never>;
  };
  const pool: DomainConnectionPool<DomainConnection<never>> = {
    dialect: 'postgres',
    withConnection: async op => op(makeConnection()),
    withChildConnection: async op => op(makeConnection()),
    withBackgroundConnection: async op => op(makeConnection()),
    runDetached: op => op(),
    close: () => undefined,
  };
  const store = new DomainStore(pool);

  // 1. Escaped continuation must re-acquire write lock instead of inheriting expired scope
  let escapedRun!: () => Promise<void>;
  await store.run(async () => {
    await store.serializeWrites(async () => {
      escapedRun = () => store.ensureSerializedWrites(async () => { events.push('escaped-write'); });
    });
    assert.equal(lockCount, 1);
    await escapedRun();
    assert.equal(lockCount, 2, 'escaped continuation must re-acquire write lock after serializeWrites exited');
  });

  // 2. serializeWrites inside readOnly transaction rejects early
  await store.transaction(async () => {
    await assert.rejects(
      store.serializeWrites(async () => undefined),
      /Cannot serialize writes inside a read-only transaction/,
    );
  }, { readOnly: true });

  // 3. serializeUserAdministration inside an active write lock or transaction rejects early
  await store.serializeWrites(async () => {
    await assert.rejects(
      store.serializeUserAdministration(async () => undefined),
      /User administration must be acquired before/,
    );
  });
  await store.transaction(async () => {
    await assert.rejects(
      store.serializeUserAdministration(async () => undefined),
      /User administration must be acquired before/,
    );
  });

  // 4. Concurrent transaction() and run({ readOnly: true }) inside inherited scope serialize cleanly
  events.length = 0;
  await store.run(async () => {
    const gate = Promise.withResolvers<void>();
    const first = store.transaction(async () => {
      events.push('w-in');
      await gate.promise;
      events.push('w-out');
    });
    const second = store.run(async () => {
      events.push('r-in');
    }, { readOnly: true });
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(!events.includes('r-in'), 'read-only phase must wait for pending write transaction phase');
    gate.resolve();
    await Promise.all([first, second]);
  });
  assert.ok(events.indexOf('w-out') < events.indexOf('r-in'));
});

test('buildPostgresItemPageQuery fixes searchterm escaping, NameStartsWith empty clean, ids pagination order, null tags/genres, excludedTags in nativeItemsPlan, and AiredEpisodeOrder lateral extraction', () => {
  const db = { dialect: 'postgres' as const, schemaName: 'media' };

  const wildcardSearch = buildPostgresItemPageQuery(db, { searchterm: '%_\\', limit: 10 });
  assert.match(wildcardSearch.text, /ESCAPE|E'\\\\'/u);
  assert.ok(wildcardSearch.values.some(v => Buffer.isBuffer(v) && v.toString('utf8') === '%\\%\\_\\\\%'));
  assert.ok(!wildcardSearch.values.some(v => Buffer.isBuffer(v) && v.toString('utf8') === '%%'),
    'empty CleanValue must not generate a CleanName LIKE %% match-all predicate');

  const dashPrefix = buildPostgresItemPageQuery(db, { namestartswith: '-', limit: 10 });
  assert.doesNotMatch(dashPrefix.text, /starts_with\([^,]+,\s*\$\d+\)\s*OR\s*starts_with/u,
    'empty cleaned prefix must omit starts_with(..., "")');

  const idsPaged = buildPostgresItemPageQuery(db, {
    ids: ['11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222'],
    startindex: 1,
    limit: 1,
  });
  const pageIdx = idsPaged.text.indexOf('page AS');
  const arrayPosIdx = idsPaged.text.indexOf('array_position(');
  assert.ok(arrayPosIdx > pageIdx,
    'requested ID ordering applies to the returned page matching native Jellyfin repository pagination');

  const nullGenresTags = buildPostgresItemPageQuery(db, {
    genres: [null as unknown as string, 'Drama'],
    tags: [null as unknown as string, 'Classic'],
  });
  assert.ok(!nullGenresTags.values.some(v => Array.isArray(v) && v.some(x => Buffer.isBuffer(x) && x.toString('utf8') === 'null')));

  const nativeExcludedTag = buildPostgresItemPageQuery(db, {
    issports: false,
  }, {
    resumableMode: 'memory',
    nativeItemsPlan: { text: 'SELECT * FROM "media"."BaseItems"', values: [] },
  });
  assert.match(nativeExcludedTag.text, /NOT \(EXISTS \(SELECT 1 FROM unnest\(/u,
    'excludedTags must use memoryPipeValues when nativeItemsPlan is active');

  const airedPlan = buildPostgresItemPageQuery(db, {
    sortby: ['AiredEpisodeOrder'],
  }, { resumableMode: 'memory' });
  assert.match(airedPlan.text, /memory_sort_input AS MATERIALIZED/u);
  assert.match(airedPlan.text, /"__AirsAfterSeasonNumber"/u);
  assert.match(airedPlan.text, /CROSS JOIN LATERAL/u);
});

test('queryPostgresDtoChildCounts strips outer limit/startindex, loadPostgresScopedUserData handles null userId, deletePostgresItemRowsFromPlan deduplicates with pg_temp, and dropPostgresTemporaryTables skips empty', async () => {
  const executedSql: string[] = [];
  const query: PostgresQuery = async <Row extends object = PostgresRow>(...args: PostgresQueryArguments) => {
    const input = args[0];
    const text = typeof input === 'string' ? input : input.text;
    executedSql.push(text);
    return { rows: [] as Row[], rowCount: 0, command: 'SELECT', oid: 0, fields: [] };
  };
  const fakeDb = {
    dialect: 'postgres' as const,
    schemaName: 'media',
    inTransaction: false,
    connectionSession: false,
    discardConnection: () => undefined,
    client: testDouble<PostgresClient>({ host: undefined, port: undefined, query }),
    rows: async (_table: string, opts: unknown) => {
      executedSql.push(`ROWS:${JSON.stringify(opts)}`);
      return [];
    },
  };

  await queryPostgresDtoChildCounts(fakeDb, [
    { key: '11111111111111111111111111111111', parentIds: ['22222222-2222-2222-2222-222222222222'], linkEligible: true },
  ], { limit: 1, startindex: 5 }, {});
  assert.doesNotMatch(executedSql[0] ?? '', /\bLIMIT\s+\$\d+/u, 'child count plans must strip outer limit');
  assert.doesNotMatch(executedSql[0] ?? '', /\bOFFSET\s+\$\d+/u, 'child count plans must strip outer startindex');

  executedSql.length = 0;
  await loadPostgresScopedUserData(fakeDb, ['11111111-1111-1111-1111-111111111111'], null);
  assert.ok(executedSql[0]?.startsWith('ROWS:'), 'null userId must load unscoped UserData via database.rows');

  executedSql.length = 0;
  await deletePostgresItemRowsFromPlan(fakeDb, { text: 'SELECT $1::text AS "Key"', values: ['abc'] }, {
    retainedItemId: '00000000-0000-0000-0000-000000000000',
    retentionDate: '2026-01-01 00:00:00',
  });
  assert.match(executedSql[0] ?? '', /SELECT DISTINCT scope_keys\."Key"/u);
  assert.match(executedSql[1] ?? '', /CREATE INDEX ON pg_temp\./u);
  assert.match(executedSql.at(-1) ?? '', /DROP TABLE IF EXISTS pg_temp\./u);

  executedSql.length = 0;
  await dropPostgresTemporaryTables(fakeDb, []);
  assert.equal(executedSql.length, 0);
});

test('SQL runtime schema uses ASCII translate for mm_native_guid_lower, timestamp bounds for BC dates, and aligned expression indexes', () => {
  const sql = nativeTextFunctionStatements('media');
  assert.match(sql, /CREATE FUNCTION[\s\S]*mm_native_guid_lower"\(source bytea\)[\s\S]*translate\(/u);
  assert.doesNotMatch(sql, /mm_native_guid_lower"\(source text\)[\s\S]*SELECT lower\(source\)/u);

  const safeDataFn = postgresRuntimeFunctions.find(fn => fn.name === 'mm_safe_native_item_data');
  assert.ok(safeDataFn);
  assert.match(safeDataFn.body, /date_instant < '0001-01-01 00:00:00'::timestamp/u);

  const sortIdx = postgresRuntimeIndexes.find(idx => idx.name === 'mm_runtime_baseitems_normalized_sort_idx');
  assert.equal(sortIdx?.keys, '(mm_native_ascii_lower("SortName"))');
  assert.ok(postgresRuntimeIndexes.some(idx => idx.name === 'mm_runtime_people_map_item_people_normalized_idx'));
  assert.ok(postgresRuntimeIndexes.some(idx => idx.name === 'mm_runtime_media_segments_item_normalized_idx'));
  assert.ok(postgresRuntimeIndexes.some(idx => idx.name === 'mm_runtime_trickplay_infos_item_normalized_idx'));
});

test('initializeLiveTvState runs import and retention refresh atomically inside a transaction', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-livetv-import-'));
  try {
    let txCalls = 0;
    const queries: string[] = [];
    const query: PostgresQuery = async <Row extends object = PostgresRow>(...args: PostgresQueryArguments) => {
      const input = args[0];
      const text = typeof input === 'string' ? input : input.text;
      queries.push(text);
      if (text.includes('RETURNING key')) return { rows: [{ key: 'liveTvState' } as unknown as Row], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
      return { rows: [] as Row[], rowCount: 0, command: 'SELECT', oid: 0, fields: [] };
    };
    const db: LiveTvStateDatabase = {
      controlSchema: 'media__mm',
      inTransaction: false,
      client: { query },
      transaction: async <R>(op: (tx: LiveTvStateDatabase) => R | PromiseLike<R>) => {
        txCalls += 1;
        return op({ controlSchema: 'media__mm', inTransaction: true, client: { query } });
      },
    };
    const imported = await initializeLiveTvState(db, { dataPath: dir });
    assert.equal(imported, true);
    assert.equal(txCalls, 1);
    assert.ok(queries.some(q => q.includes('RETURNING key')));
    assert.ok(queries.some(q => q.includes('live-tv-recording-retention-refresh')));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
