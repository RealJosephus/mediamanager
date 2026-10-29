import type { PostgresPhysicalClient, PostgresRow } from '../../src/database/postgres-contracts.js';

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PostgresLinkedChildrenStore } from '../../src/library/postgres-linked-children.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString } from './postgres-fixture.ts';

export const requiredValidationServices = ['postgres'];

test('both production pools recover after PostgreSQL expires an idle connection', {
  skip: !postgresTestConnectionString, timeout: 30000,
}, async t => {
  const database = await createPostgresTestDatabase(t, 'pool_idle', { max: 1 });
  const links = new PostgresLinkedChildrenStore({ database });
  t.after(() => links.close());
  await links.initialize();
  for (const owner of [database, links.relationDatabase]) {
    const pool = owner.pool;
    assert.ok(pool instanceof pg.Pool);
    const removed = new Promise<PostgresPhysicalClient>(resolve => pool.once('remove', resolve));
    const pid = await owner.withConnection(async session => {
      await session.client.query("SET idle_session_timeout = '250ms'");
      return (await session.client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    });
    assert.equal((await removed).processID, pid);
    const { pid: next, usable } = (await owner.client.query('SELECT pg_backend_pid() AS pid, 1 AS usable')).rows[0];
    assert.notEqual(next, pid);
    assert.equal(usable, 1);
  }
  await links.close();
});

test('PostgreSQL close retains its actual backend and temporary objects until physical disconnect completes', {
  skip: !postgresTestConnectionString, timeout: 30000,
}, async () => {
  const database = (await createPostgresTestDatabase(null, 'pool_end', { max: 1 }) as (import('../../src/database/postgres.js').PostgresDatabase) & { pool: { once: (arg1: string, arg2: (value: unknown) => void) => unknown } });
  const auditor = new pg.Client({ connectionString: postgresTestConnectionString });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const temporary = 'pool_close_' + randomUUID().replaceAll('-', '');
  let client, closing: ReturnType<typeof database.close> | undefined, completed = false, identity: PostgresRow | undefined;
  try {
    await auditor.connect();
    database.pool.once('acquire', (value: unknown) => { client = value; });
    await database.withConnection(async session => {
      identity = (await session.client.query('SELECT pid,backend_start::text AS started FROM pg_stat_activity WHERE pid=pg_backend_pid()')).rows[0];
      await session.client.query(`CREATE TEMP TABLE "${temporary}"(value integer)`);
    });
    const disconnect = client!.end.bind(client);
    client!.end = async (...args: Parameters<typeof disconnect>) => { entered.resolve(); await release.promise; return disconnect(...args); };
    closing = database.close(); closing.then(() => { completed = true; }, () => {});
    await entered.promise;
    const alive = () => auditor.query('SELECT pid FROM pg_stat_activity WHERE pid=$1 AND backend_start=$2::timestamptz', [identity!.pid, identity!.started]);
    const present = () => auditor.query('SELECT relname FROM pg_class WHERE relname=$1 AND relpersistence=\'t\'', [temporary]);
    assert.deepEqual((await alive()).rows.map(row => row.pid), [identity!.pid]);
    assert.deepEqual((await present()).rows.map(row => row.relname), [temporary]);
    assert.equal(completed, false);
    release.resolve(); await closing;
    assert.equal(completed, true);
    assert.deepEqual((await alive()).rows, []);
    assert.deepEqual((await present()).rows, []);
    assert.equal((await auditor.query('SELECT 1 AS usable')).rows[0].usable, 1);
  } finally {
    release.resolve();
    try { await (closing ?? database.close()); }
    finally { try { await auditor.end(); } finally { await dropPostgresTestDatabase(database); } }
  }
});

test('production linked-child owner close waits for its own physical backend and TEMP objects', {
  skip: !postgresTestConnectionString, timeout: 30000,
}, async t => {
  const auditor = new pg.Client({ connectionString: postgresTestConnectionString });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>();
  const temporary = 'links_pool_close_' + randomUUID().replaceAll('-', '');
  type CloseOutcome = { failed: false } | { failed: true; reason: unknown };
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | undefined;
  let links: PostgresLinkedChildrenStore | undefined;
  const acquired: { client?: PostgresPhysicalClient } = {};
  let disconnect: PostgresPhysicalClient['end'] | undefined;
  let ended: PromiseWithResolvers<void> | undefined;
  let outcome: Promise<CloseOutcome> | undefined;
  let identity: PostgresRow | undefined;
  let completed = false, closeFailureWasPrimary = false, failed = false, failure;
  const onAbort = () => { release.resolve(); aborted.resolve(); };
  t.signal.addEventListener('abort', onAbort, { once: true });
  const beginClose = () => {
    outcome ??= Promise.resolve().then(() => links!.close())
      .then(() => { completed = true; return { failed: false as const }; },
        (reason: unknown) => { completed = true; return { failed: true as const, reason }; });
    return outcome;
  };
  try {
    database = await createPostgresTestDatabase(null, 'links_pool_end', { max: 1 });
    t.signal.throwIfAborted();
    await auditor.connect();
    t.signal.throwIfAborted();
    links = new PostgresLinkedChildrenStore({ database });
    await links.initialize();
    t.signal.throwIfAborted();
    const pool = links.relationDatabase.pool;
    assert.ok(pool instanceof pg.Pool);
    pool.once('acquire', (value: PostgresPhysicalClient) => { acquired.client = value; });
    await links.withSession(async relation => {
      await relation.client.query(`CREATE TEMP TABLE "${temporary}"(value integer)`);
      identity = (await relation.client.query(`SELECT pid,backend_start::text AS started,
        pg_my_temp_schema() AS temporary_schema FROM pg_stat_activity WHERE pid=pg_backend_pid()`)).rows[0];
    });
    assert.notEqual(identity!.pid, (await database.client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    assert.notEqual(identity!.pid, (await auditor.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    const physical = acquired.client;
    assert.ok(physical, 'The relational session acquired a physical client.');
    ended = Promise.withResolvers();
    physical.once('end', ended.resolve);
    const originalEnd = physical.end;
    disconnect = originalEnd;
    physical.end = async (...args: unknown[]) => {
      entered.resolve();
      await release.promise;
      return Reflect.apply(originalEnd, physical, args);
    };

    const arrival = await Promise.race([
      entered.promise.then(() => ({ kind: 'disconnect' as const })),
      beginClose().then(value => ({ kind: 'closed' as const, ...value })),
      aborted.promise.then(() => ({ kind: 'aborted' as const })),
    ]);
    if (arrival.kind === 'closed') {
      if (arrival.failed) { closeFailureWasPrimary = true; throw arrival.reason; }
      throw new Error('The relation owner completed before reaching its physical disconnect.');
    }
    if (arrival.kind === 'aborted') throw t.signal.reason;
    const alive = () => auditor.query('SELECT pid FROM pg_stat_activity WHERE pid=$1 AND backend_start=$2::timestamptz',
      [identity!.pid, identity!.started]);
    const present = () => auditor.query(`SELECT relname FROM pg_class
      WHERE relname=$1 AND relnamespace=$2::oid AND relpersistence='t'`, [temporary, identity!.temporary_schema]);
    assert.deepEqual((await alive()).rows.map(row => row.pid), [identity!.pid]);
    assert.deepEqual((await present()).rows.map(row => row.relname), [temporary]);
    assert.equal((await database.client.query('SELECT 1 AS usable')).rows[0].usable, 1);
    assert.equal((await auditor.query('SELECT 1 AS usable')).rows[0].usable, 1);
    assert.equal(completed, false, 'links.close must still own its gated physical backend.');

    release.resolve();
    const result = await beginClose();
    if (result.failed) { closeFailureWasPrimary = true; throw result.reason; }
    assert.equal(completed, true);
    assert.deepEqual((await alive()).rows, []);
    assert.deepEqual((await present()).rows, []);
    assert.deepEqual((await auditor.query('SELECT oid FROM pg_namespace WHERE nspname=$1', [links.schemaName])).rows, []);
    assert.equal((await database.client.query('SELECT 1 AS usable')).rows[0].usable, 1);
    assert.equal((await auditor.query('SELECT 1 AS usable')).rows[0].usable, 1);
  } catch (reason) { failed = true; failure = reason; }
  finally {
    release.resolve();
    const cleanupErrors: unknown[] = [];
    const attempt = async (operation: () => unknown) => { try { await operation(); } catch (reason) { cleanupErrors.push(reason); } };
    if (links) await attempt(async () => {
      const result = await beginClose();
      if (result.failed && !closeFailureWasPrimary) throw result.reason;
    });
    if (ended) await attempt(() => ended!.promise);
    if (acquired.client && disconnect) acquired.client.end = disconnect;
    if (links && database) await attempt(() => database!.client.query(`DROP SCHEMA IF EXISTS "${links!.schemaName}" CASCADE`));
    await attempt(() => auditor.end());
    if (database) await attempt(() => dropPostgresTestDatabase(database));
    t.signal.removeEventListener('abort', onAbort);
    if (cleanupErrors.length) {
      if (!failed && cleanupErrors.length === 1) throw cleanupErrors[0];
      throw new AggregateError(failed ? [failure, ...cleanupErrors] : cleanupErrors,
        'Relation physical-close observation and cleanup failed.', { cause: failed ? failure : cleanupErrors[0] });
    }
    if (failed) throw failure;
  }
});
