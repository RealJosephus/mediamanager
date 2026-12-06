import { outcome } from '../helpers/error-observation.ts';
import type { NativeFileFlags, StorageFileSystem } from '../../src/storage/files.js';
import type { StorageAdapter } from '../../src/storage/contracts.js';
import type { PostgresClient, PostgresQueryArguments } from '../../src/database/postgres-contracts.js';
import { fixtureValue } from '../helpers/required-fixture.ts';

import { observationVariants } from '../helpers/observation-variants.ts';
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';

import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createConfiguredStorage } from '../../src/storage-bootstrap.js';
import { PlaylistFileWriter, preparePlaylistFile, serializePlaylistFile } from '../../src/library/playlist-file.js';
import { PostgresLinkedChildrenStore } from '../../src/library/postgres-linked-children.js';
import { createNativeItemCohort } from '../../src/library/native-item-cohort.js';
import { newNativeItemEntity } from '../../src/library/native-item-entity.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { WebDavAdapter } from '../../plugins/webdav/adapter.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { startActualWebDav } from '../storage/helpers/actual-webdav.ts';
import { openConfiguredPluginHost } from './configuration-host.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';

export const requiredValidationServices = ['postgres', 'webdav'];
const capabilities = { create: true, replace: true, mkdir: true, delete: true, rename: true };
const falsy = [['false', false], ['zero', 0], ['empty', ''], ['null', null], ['undefined', undefined]] as const;
const cleanupError = () => Object.assign(new Error('The actual file close completed with a failed reply.'), { code: 'EIO', status: 503 });

// Evidence must not execute the hostile diagnostic getters under examination.
function observation(value: unknown): unknown {
  if (value === undefined) return { type: 'undefined' };
  if (value === null || typeof value !== 'object') return value;
  const result: Record<string, unknown> = {};
  for (const key of ['name', 'message', 'code', 'status', 'statusCode', 'cause', 'errors']) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) continue;
    result[key] = !Object.hasOwn(descriptor, 'value') ? { accessor: true }
      : key === 'errors' ? descriptor.value.map(observation)
        : key === 'cause' ? observation(descriptor.value) : descriptor.value;
  }
  return result;
}

type LocalPlaylistFile = Awaited<ReturnType<NonNullable<StorageAdapter['openFile']>>>;
type OpenOptions = Parameters<StorageFileSystem['open']>[2];
type OpenFile = Awaited<ReturnType<StorageFileSystem['open']>>;
type PlaylistPreparation = NonNullable<Awaited<ReturnType<typeof preparePlaylistFile>>>;

interface FailureSample {
  name: string;
  primary: 'sql' | 'falsy' | 'none';
  reason?: unknown;
  property?: string;
  closeFault?: { reason: unknown };
  removeFault?: { blocked?: boolean; reason?: unknown };
  ownerFault?: { reason: unknown };
}

interface FailureRecord {
  sample: FailureSample;
  selected: boolean;
  files: LocalPlaylistFile[];
  owners: { close: () => void | PromiseLike<void>; closed: boolean }[];
  failures: unknown[];
  fileCloses: number;
  removals: number;
  spoolBytes: string[];
  blocker?: string;
  sqlCode?: unknown;
  observations?: { recoveryBytes: string; counts: Awaited<ReturnType<typeof emptyRelations>> };
}

async function emptyRelations(database: PostgresDatabase, links: PostgresLinkedChildrenStore) {
  const counts: Partial<Record<string, number>> = {};
  for (const [name, table] of [['sets', links.sets], ['rows', links.rows], ['pins', links.pins],
    ['states', `"${links.schemaName}".item_states`], ['cohorts', `"${links.schemaName}".item_cohorts`]] satisfies [unknown, unknown][]) {
    counts[name] = Number((await database.client.query(`SELECT count(*) AS count FROM ${table}`)).rows[0].count);
  }
  assert.deepEqual(counts, { sets: 0, rows: 0, pins: 0, states: 0, cohorts: 0 });
  return counts;
}

test('Playlist failures retain actual PostgreSQL causes and drain Local spool owners before recovery', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 180000,
}, async t => {
  const output = path.resolve(validationOutputRoot()); await fs.mkdir(output, { recursive: true });
  const root = await fs.mkdtemp(path.join(output, 'playlist-file-failure-ownership-'));
  const localRoot = path.join(root, 'local'), spool = path.join(localRoot, 'spool'), identityRoot = path.join(root, 'identity');
  await fs.mkdir(spool, { recursive: true });
  const spoolRoot = path.join(identityRoot, 'spool'), playlist = path.join(identityRoot, 'mix.m3u');
  const backgroundErrors: unknown[] = []; let host: Awaited<ReturnType<typeof openConfiguredPluginHost>>, storage: Awaited<ReturnType<typeof createConfiguredStorage>>, database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, links: InstanceType<typeof PostgresLinkedChildrenStore>;
  t.after(async () => {
    const failures: unknown[] = [], attempt = async (operation: () => unknown) => { try { await operation(); } catch (error) { failures.push(error); } };
    if (database) database.queryHook = null;
    await attempt(() => storage?.close!()); await attempt(() => host?.close()); await attempt(() => links?.close());
    if (database) await attempt(() => dropPostgresTestDatabase(database));
    await fs.writeFile(path.join(root, 'cleanup.json'), JSON.stringify({ failures: failures.map(observation), backgroundErrors }, null, 2) + '\n');
    assert.deepEqual(failures, []); assert.deepEqual(backgroundErrors, []);
  });
  database = await createPostgresTestDatabase(null, 'playlist_failure');
  links = new PostgresLinkedChildrenStore({ database }); await links.initialize();
  host = await openConfiguredPluginHost({ directory: path.join(root, 'host'), onError: (error) => backgroundErrors.push(observation(error)) });
  storage = await createConfiguredStorage(undefined, { plugins: host });
  const definition = storage.configuration();
  definition.instances.push({ id: 'owned-local', type: 'local', config: { root: localRoot, writable: true } });
  definition.mounts.push({ path: '/owned-local', instanceId: 'owned-local', capabilities });
  definition.prefixes.push({ identityRoot, accessRoot: '/owned-local', style: process.platform === 'win32' ? 'windows' : 'posix',
    purpose: 'application', returnAccess: 'The failure regression owns this actual Local spool.' });
  await storage.configure(definition);
  const samples: FailureSample[] = [
    { name: 'actual-sql-and-nonempty-remove', primary: 'sql', removeFault: { blocked: true } },
    { name: 'actual-sql-and-close', primary: 'sql', closeFault: { reason: cleanupError() } },
    ...['message', 'code', 'status', 'statusCode'].map((property): FailureSample =>
      ({ name: 'sql-getter-' + property, primary: 'sql', property, closeFault: { reason: false } })),
    ...falsy.map(([name, reason]): FailureSample =>
      ({ name: 'primary-' + name + '-and-close', primary: 'falsy', reason, closeFault: { reason: cleanupError() } })),
    ...falsy.map(([name, reason]): FailureSample =>
      ({ name: 'sql-and-close-' + name, primary: 'sql', closeFault: { reason } })),
    ...falsy.map(([name, reason]): FailureSample => ({ name: 'single-primary-' + name, primary: 'falsy', reason })),
    ...falsy.map(([name, reason]): FailureSample => ({ name: 'single-remove-' + name, primary: 'none', removeFault: { reason } })),
    { name: 'sql-and-every-release', primary: 'sql', closeFault: { reason: false }, removeFault: { reason: null }, ownerFault: { reason: undefined } },
  ];
  const retain = storage.fileSystem.retainDirectory;
  let current: FailureRecord | undefined;
  let retained = 0;
  storage.fileSystem.retainDirectory = (...args) => {
    const owner = retain(...args); retained++;
    const record = current;
    if (!record) return owner;
    const open = owner.fileSystem.open.bind(owner.fileSystem), remove = owner.fileSystem.rm.bind(owner.fileSystem), closeOwner = owner.close.bind(owner);
    const owned = { close: closeOwner, closed: false };
    record.owners.push(owned);
    const activeRecord = record;
    function instrumentOpen(identity: string, flags?: NativeFileFlags, options?: OpenOptions): Promise<LocalPlaylistFile>;
    function instrumentOpen(identity: string, flags: string, options?: OpenOptions): Promise<OpenFile>;
    async function instrumentOpen(identity: string, flags = 'r', options?: OpenOptions) {
      const file = await open(identity, flags, options), close = file.close.bind(file);
      assert.ok('fd' in file, 'The fixture owns an actual Local file descriptor.');
      activeRecord.files.push(file);
      let closing: Promise<void> | undefined;
      return new Proxy(file, { get(target, key) {
        if (key === 'close') return () => closing ??= Promise.resolve().then(async () => {
          await close(); activeRecord.fileCloses++;
          if (activeRecord.selected && activeRecord.sample.closeFault) {
            const { reason } = activeRecord.sample.closeFault;
            activeRecord.failures.push(reason); throw reason;
          }
        });
        const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
      } });
    }
    owner.fileSystem.open = instrumentOpen;
    owner.fileSystem.rm = async (identity: string, options) => {
      const actual = path.join(spool, path.basename(identity));
      assert.equal(path.dirname(actual), spool);
      record.spoolBytes.push((await fs.readFile(actual)).toString('base64'));
      if (record.selected && record.sample.removeFault?.blocked) {
        // The real Local rmdir must reject a real nonempty directory. Preserve
        // the exact private spool name, then remove this blocker in teardown.
        await fs.unlink(actual); await fs.mkdir(actual); await fs.writeFile(path.join(actual, 'owned-blocker'), 'retain until observed');
        record.blocker = actual;
      }
      try {
        await remove(identity, options); record.removals++;
        if (record.selected && record.sample.removeFault && !record.sample.removeFault.blocked) throw record.sample.removeFault.reason;
      } catch (error) { record.failures.push(error); throw error; }
    };
    let closing: Promise<void> | undefined;
    owner.close = () => closing ??= Promise.resolve().then(async () => {
      await closeOwner(); owned.closed = true;
      if (record.selected && record.sample.ownerFault) {
        const { reason } = record.sample.ownerFault;
        record.failures.push(reason); throw reason;
      }
    });
    return owner;
  };
  for (const sample of samples) await t.test(sample.name, async t => {
    const record: FailureRecord = { sample, selected: true, files: [], owners: [], failures: [], fileCloses: 0, removals: 0, spoolBytes: [] };
    current = record;
    let cohort: Awaited<ReturnType<typeof createNativeItemCohort>> | undefined;
    let prepared: PlaylistPreparation | null | undefined;
    let result: Awaited<ReturnType<typeof outcome<PlaylistPreparation | void | null>>> | undefined;
    let primary: unknown;
    let closedPrepared = false, injected = false, countQueries = 0;
    const cleanupErrors: unknown[] = [];
    t.after(async () => {
      record.selected = false; current = undefined; database.queryHook = null;
      const attempt = async (operation: () => unknown) => { try { await operation(); } catch (error) { cleanupErrors.push(observation(error!)); } };
      if (prepared && !closedPrepared) await attempt(() => prepared!.close());
      for (const file of record.files) await attempt(() => file.close());
      for (const owner of record.owners) if (!owner.closed) await attempt(owner.close);
      await attempt(() => cohort?.release()); await attempt(() => links.flushOwnedReleases()); await attempt(() => links.flushReleases());
      if (record.blocker) { assert.equal(path.dirname(record.blocker), spool); await attempt(() => fs.rm(record.blocker!, { recursive: true, force: true })); }
      await fs.writeFile(path.join(root, sample.name + '.json'), JSON.stringify({ primary: observation(primary!), result: observation(result?.error),
        cleanup: record.failures.map(observation), countQueries, sqlCode: record.sqlCode, filesClosed: record.files.map(file => file.fd), ownersClosed: record.owners.map(owner => owner.closed),
        spoolBytes: record.spoolBytes, observations: record.observations, cleanupErrors }, null, 2) + '\n');
      assert.deepEqual(cleanupErrors, []);
    });
    const item = newNativeItemEntity('MediaBrowser.Controller.Entities.Audio.Audio');
    Object.assign(item, { Id: '53800000-0000-0000-0000-000000000001', Path: path.join(identityRoot, 'song.mp3'), Name: 'Actual duplicate', RunTimeTicks: 30000000n });
    cohort = await createNativeItemCohort({ linkedChildren: links });
    await cohort.capture(item, { ordinal: 1n }); await cohort.capture(item, { ordinal: 2n });
    const expected = serializePlaylistFile(playlist, [item, item]);
    const countSql = `SELECT count(*) AS count FROM ${cohort.entry.rows} WHERE view_id=$1`;
    database.queryHook = async function <Row extends object>(this: PostgresClient, ...parameters: PostgresQueryArguments) {
      const [statement, ...args] = parameters;
      const sql = typeof statement === 'string' ? statement : statement.text;
      if (record.selected && !injected && sql === countSql) {
        injected = true; countQueries++;
        if (sample.primary === 'sql') {
          try { return await this.query<Row>(`SELECT missing_playlist_count FROM ${cohort!.entry.rows} WHERE view_id=$1`, ...args); }
          catch (error) {
            record.sqlCode = failureProperty(error, 'code');
            primary = Object.assign(error!, { status: 409, statusCode: 503 });
            if (sample.property) Object.defineProperty(primary, sample.property, { get() { throw new Error('A diagnostic getter must not replace the SQL failure.'); } });
            throw primary;
          }
        }
        const value = await this.query<Row>(statement, ...args);
        if (sample.primary === 'falsy') { primary = sample.reason; throw primary; }
        return value;
      }
      return this.query<Row>(statement, ...args);
    };
    const preparation = await outcome(preparePlaylistFile(playlist, cohort, { fileSystem: storage.fileSystem, spoolRoot }));
    result = preparation;
    if (Object.hasOwn(preparation, 'value')) prepared = preparation.value;
    if (sample.primary === 'none' && prepared) { result = await outcome(prepared.close()); closedPrepared = true; }
    record.selected = false; database.queryHook = null;
    assert.equal(Object.hasOwn(result, 'error'), true); assert.equal(countQueries, 1);
    if (sample.primary === 'sql') assert.equal(record.sqlCode, '42703');
    assert.equal(record.failures.length, [sample.closeFault, sample.removeFault, sample.ownerFault].filter(Boolean).length);
    const reasons = sample.primary === 'none' ? record.failures : [primary, ...record.failures];
    const delivered = result.error;
    if (reasons.length === 1) assert.equal(delivered, reasons[0]);
    else {
      assert.ok(delivered !== null && typeof delivered === 'object');
      const nested = failureProperty(delivered, 'errors');
      assert.ok(Array.isArray(nested));
      assert.equal(failureProperty(delivered, 'cause'), primary); assert.equal(nested.length, reasons.length);
      for (const [index, reason] of reasons.entries()) assert.equal(nested[index], reason);
      if (sample.primary === 'sql') {
        for (const [key, value] of Object.entries({ code: '42703', status: 409, statusCode: 503 })) {
          if (sample.property === key) assert.equal(Object.hasOwn(delivered, key), false);
          else assert.equal(failureProperty(delivered, key), value);
        }
        if (sample.property === 'message') assert.equal(failureProperty(delivered, 'message'), 'Playlist file resources failed to release.');
      }
    }
    assert.equal(record.files.length, 1); assert.equal(record.fileCloses, 1); assert.equal(record.files[0].fd, -1);
    assert.equal(record.owners.length, 1); assert.equal(record.owners[0].closed, true);
    assert.equal(record.spoolBytes[0], sample.primary === 'none' ? expected!.toString('base64') : '');
    if (record.blocker) {
      assert.equal(fixtureValue(record, "failures", 0, "code"), 'ENOTEMPTY'); assert.equal(fixtureValue(record, "failures", 0, "cause", "code"), 'not-empty');
      assert.equal(fixtureValue(record, "failures", 0, "cause", "cause", "code"), 'ENOTEMPTY');
      assert.deepEqual(await fs.readdir(spool), [path.basename(record.blocker)]);
      assert.equal(path.dirname(record.blocker), spool); await fs.rm(record.blocker, { recursive: true }); record.blocker = undefined;
    }
    assert.deepEqual(await fs.readdir(spool), []);
    const recovery = await preparePlaylistFile(playlist, cohort, { fileSystem: storage.fileSystem, spoolRoot });
    try {
      const bytes: Array<Buffer<ArrayBuffer>> = []; for await (const part of recovery!.stream()) bytes.push(part);
      assert.deepEqual(Buffer.concat(bytes), expected);
    } finally { await recovery!.close(); }
    assert.deepEqual(await fs.readdir(spool), []); assert.ok(record.files.every((file: { fd: number; }) => file.fd === -1)); assert.ok(record.owners.every((owner: { closed: unknown; }) => owner.closed));
    await cohort.release(); cohort = undefined; await links.flushOwnedReleases(); await links.flushReleases();
    record.observations = { recoveryBytes: expected!.toString('base64'), counts: await emptyRelations(database, links) };
  });
  current = undefined;
  await t.test('Local preflight preserves falsy and diagnostic rejections after actual stat', async t => {
    const filename = path.join(localRoot, 'mix.m3u'), original = Buffer.from('Existing local playlist bytes.');
    await fs.writeFile(filename, original);
    const item = { Type: 'Playlist', Path: playlist, Id: '53800000-0000-0000-0000-000000000002' };
    const writer = new PlaylistFileWriter({ vfs: storage.vfs, identityMap: storage.identityMap, fileSystem: storage.fileSystem, spoolRoot });
    const stat = storage.vfs.stat, before = retained, observations: Array<{ name: string; actualStats?: number; rejected: boolean; reason: unknown }> = [];
    t.after(async () => {
      storage.vfs.stat = stat;
      await fs.writeFile(path.join(root, 'local-preflight.json'), JSON.stringify(observations, null, 2) + '\n');
    });
    for (const [name, reason] of falsy) await t.test(name, async () => {
      let actualStats = 0;
      storage.vfs.stat = async (...args) => { const value = await stat(...args); actualStats++; assert.equal(value.kind, 'file'); throw reason; };
      const result = observationVariants(await outcome(writer.prepare(item)));
      observations.push({ name, actualStats, rejected: Object.hasOwn(result, 'error'), reason: observation(result.error) });
      assert.equal(Object.hasOwn(result, 'error'), true); assert.equal(result.error, reason); assert.equal(actualStats, 1);
    });
    for (const variant of ['getter-code', 'getter-errors', 'aggregate-code', 'aggregate-no-code']) await t.test(variant, async () => {
      let primary: unknown, rejection: unknown;
      storage.vfs.stat = async (...args) => {
        try { return await stat(...args); }
        catch (error) {
          assert.equal(failureProperty(error, 'code'), 'not-found'); assert.equal((failureProperty(error, 'cause') as Record<string, unknown>).code, 'ENOENT'); primary = error;
          if (variant.startsWith('getter')) {
            Object.defineProperty(error, variant.slice(7), { get() { throw new Error('The preflight diagnostic getter failed.'); } });
            rejection = error;
          } else {
            const aggregate = new AggregateError([error, cleanupError()], 'Actual absence and failed completion', { cause: error });
            rejection = variant === 'aggregate-code' ? Object.assign(aggregate, { code: 'not-found' }) : aggregate;
          }
          throw rejection;
        }
      };
      const result = observationVariants(await outcome(writer.prepare({ ...item, Path: path.join(identityRoot, variant + '.m3u') })));
      observations.push({ name: variant, rejected: Object.hasOwn(result, 'error'), reason: observation(result.error) });
      assert.ok(primary); assert.equal(Object.hasOwn(result, 'error'), true); assert.equal(result.error, rejection);
    });
    storage.vfs.stat = stat;
    assert.deepEqual(await writer.prepare(item), { accessPath: '/owned-local/mix.m3u', identityPath: playlist });
    const missing = path.join(identityRoot, 'new.m3u');
    assert.deepEqual(await writer.prepare({ ...item, Path: missing }), { accessPath: '/owned-local/new.m3u', identityPath: missing });
    assert.deepEqual(await fs.readFile(filename), original); assert.deepEqual(await fs.readdir(spool), []); assert.equal(retained, before);
  });
});

test('Playlist preflight rejects actual WebDAV absence combined with response cleanup failure', {
  skip: !process.env.MEDIAMANAGER_WEBDAV_EXECUTABLE, timeout: 120000,
}, async t => {
  const output = path.resolve(validationOutputRoot()); await fs.mkdir(output, { recursive: true });
  const root = await fs.mkdtemp(path.join(output, 'playlist-preflight-webdav-'));
  const service = await startActualWebDav({ evidenceDirectory: path.join(root, 'service') });
  t.after(() => service.stop());
  for (const [name, reason] of falsy) await t.test(name, async t => {
    const registry = new StorageRegistry(), vfs = new VirtualFileSystem(registry), identityMap = new IdentityAccessMap();
    const requests: Array<{ method: undefined | string; path: string; status: number }> = [] as Array<{ method: string | undefined; path: string; status: number; }>; let selected = true, canceled = 0, drained = 0, statFailure: { errors: unknown[] ; code: string; } | undefined, operation: ReturnType<typeof outcome>, expectedCleanup: { cause: unknown } | undefined;
    const adapter = new WebDavAdapter({ baseUrl: service.baseUrl, credentialRef: 'OWNED_WEBDAV', capabilities }, {
      resolveCredential: () => service.authorization,
      async fetch(url: string | URL | Request, options: undefined | RequestInit) {
        const response = await fetch(url, options);
        requests.push({ method: options!.method, path: new URL((url as string | URL)).pathname, status: response.status });
        if (!selected || options!.method !== 'PROPFIND' || response.status !== 404) return response;
        const body = response.body, cancel = body!.cancel.bind(body);
        const ownedBody = new Proxy(body!, { get(target, key) {
          if (key === 'cancel') return async (...args: Parameters<typeof cancel>) => {
            await cancel(...args); canceled++;
            const reader = body!.getReader();
            try { assert.equal((await reader.read()).done, true); drained++; } finally { reader.releaseLock(); }
            throw reason;
          };
          const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
        } });
        return new Proxy(response, { get(target, key) {
          if (key === 'body') return ownedBody;
          const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
        } });
      },
    });
    const stat = adapter.stat.bind(adapter);
    adapter.stat = async (...args) => { try { return await stat(...args); } catch (error) { if (selected) statFailure = (error as typeof statFailure); throw error; } };
    t.after(async () => {
      selected = false; await operation;
      const closing = observationVariants(await outcome(registry.close()));
      await fs.writeFile(path.join(root, name + '.json'), JSON.stringify({ requests, canceled, drained, statFailure: observation(statFailure!),
        expectedCleanup: observation(expectedCleanup!), close: observation(closing.error) }, null, 2) + '\n');
      if (expectedCleanup) {
        const cleanup = failureProperty(closing.error, 'errors');
        assert.ok(Array.isArray(cleanup));
        assert.equal(cleanup.length, 1); assert.equal(cleanup[0], expectedCleanup);
      }
      else if (Object.hasOwn(closing, 'error')) throw closing.error;
    });
    registry.registerType('actual-webdav', async () => adapter);
    await registry.createInstance('remote', 'actual-webdav', {});
    vfs.mount({ path: '/remote', instanceId: 'remote', capabilities });
    const identityRoot = path.join(root, 'identities');
    identityMap.addPrefix({ identityRoot, accessRoot: '/remote', style: process.platform === 'win32' ? 'windows' : 'posix', returnAccess: 'The isolated actual WebDAV target.' });
    const filename = name + '.m3u', item = { Type: 'Playlist', Path: path.join(identityRoot, filename) };
    const writer = new PlaylistFileWriter({ vfs, identityMap });
    operation = outcome(writer.prepare(testDouble<NonNullable<Parameters<typeof writer.prepare>[0]>>(item))); const result = observationVariants(await operation);
    if (statFailure?.errors) expectedCleanup = (statFailure.errors[1] as typeof expectedCleanup);
    selected = false;
    assert.equal(Object.hasOwn(result, 'error'), true); assert.equal(result.error, statFailure);
    assert.equal(statFailure!.code, 'not-found'); assert.equal(statFailure!.errors.length, 2);
    assert.equal((statFailure!.errors[0] as Record<string, unknown>).code, 'not-found'); assert.equal((fixtureValue(statFailure!.errors[0], "details") as Record<string, unknown>).status, 404);
    assert.equal(expectedCleanup!.cause, reason); assert.equal(canceled, 1); assert.equal(drained, 1);
    assert.deepEqual(requests.map(request => [request.method, request.status]), [['PROPFIND', 404]]);
    await assert.rejects(fs.stat(path.join(service.media!, filename)), { code: 'ENOENT' });
    const plan = await writer.prepare(testDouble<NonNullable<Parameters<typeof writer.prepare>[0]>>(item)), bytes = Buffer.from('Recovered after actual absence and response cancellation.');
    assert.deepEqual(plan, { accessPath: '/remote/' + filename, identityPath: item.Path });
    await vfs.write(plan.accessPath, bytes, { overwrite: true, size: BigInt(bytes.length) });
    assert.deepEqual(await fs.readFile(path.join(service.media!, filename)), bytes);
    assert.deepEqual(await writer.prepare(testDouble<NonNullable<Parameters<typeof writer.prepare>[0]>>(item)), plan);
    await vfs.delete(plan.accessPath); await assert.rejects(fs.stat(path.join(service.media!, filename)), { code: 'ENOENT' });
  });
});
