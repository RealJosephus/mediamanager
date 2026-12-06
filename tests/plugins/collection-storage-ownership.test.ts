import type { WritableTestDouble } from '../helpers/test-double.ts';
import { fixtureValue, requireProgramDataPath } from '../helpers/required-fixture.ts';
import type { FolderClaim } from '../../src/library/folder-validation-service.js';


import { observationVariants } from '../helpers/observation-variants.ts';
import type { ObservationVariants } from '../helpers/observation-variants.ts';
import { failureProperty } from '../../src/core/operation-failure.js';

import type { NativeItemEntity } from '../../src/library/native-item-entity-contracts.js';
import { isLinkedChildrenHandle, type NativeLinkSequence } from '../../src/library/postgres-linked-children.js';
import type { StorageFileSystem } from '../../src/storage/files.js';



import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { AsyncLocalStorage } from 'node:async_hooks';
import { waitForLibraryScan } from '../helpers/wait-for-reviewed-scan.ts';
import { setImmediate as immediate } from 'node:timers/promises';
import { nativeDateFromUnixNanoseconds } from '../../src/users/native.js';
import { createVirtualPathReverser } from '../../src/library/options.js';
import { nativeTextBytes } from '../../src/database/native-text.js';
import { quoteIdentifier as q } from '../../src/database/model.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { errorObservation, outcome } from '../helpers/error-observation.ts';
import { MetadataImageAssets } from '../../src/metadata/image-assets.js';
import { RootFolderFileData } from '../../src/library/root-folder-file-data.js';

export const requiredValidationServices = ['postgres'];
const flatten = (error: unknown): unknown[] => error instanceof AggregateError ? error.errors.flatMap(flatten) : [error];
const databaseFailure = (value: unknown): unknown => {
  const fields = value as Record<string, unknown>;
  return value != null && (typeof fields.code === 'string' && /^[0-9A-Z]{5}$/u.test(fields.code)
  || /Client was closed|Connection terminated/u.test(((fields.message ?? '' as string) as string))
  || (fields.errors as readonly unknown[] | null | undefined)?.some(databaseFailure) || databaseFailure(fields.cause));
};
const capabilities = { create: true, replace: true, mkdir: true, delete: true, rename: true };
async function pending(operation: Promise<unknown>) {
  let settled = false;
  void operation.then(() => { settled = true; }, () => { settled = true; });
  await immediate(); assert.equal(settled, false, 'The creating collection still owns its original storage generation.');
}

test('Collection creation preserves actual filesystem and PostgreSQL failure prefixes while draining every owner', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 180000,
}, async t => {
  const output = path.resolve(validationOutputRoot()); await fs.mkdir(output, { recursive: true });
  const root = await fs.mkdtemp(path.join(output, 'collection-storage-ownership-'));
  for (const phase of ['directory-failure', 'repository-failure', 'monitor-failure', 'consumer-and-release-failures'] as const) {
    await t.test(phase, async t => {
      const work = path.join(root, phase), programDataPath = path.join(work, 'program');
      const initialReport = { phase, backgroundErrors: [] as Array<ReturnType<typeof errorObservation>>, cleanupErrors: [] as Array<ReturnType<typeof errorObservation>> };
      const report: typeof initialReport & {
        failure?: ReturnType<typeof errorObservation>;
        observations?: { committed: boolean; createdEvents: number; consumeCalls: number; itemReleased: boolean; parentReleased: boolean; pendingRelationsCollected: number; recoveredPath: string | null; };
      } = initialReport;
      let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, runtime: Awaited<ReturnType<typeof createTestRuntime>>, selected = false, primary, observed, consumeCalls = 0, itemReleased = false, parentReleased = false;
      const pendingRelations: Extract<NativeLinkSequence, { readonly entry: unknown }>[] = [];
      t.after(async () => {
        selected = false;
        if (phase === 'repository-failure' && database) {
          try {
            await database.client.query(`DROP TRIGGER IF EXISTS reject_collection_owner ON ${q(database.schemaName)}."BaseItems";
              DROP FUNCTION IF EXISTS ${q(database.schemaName)}.reject_collection_owner()`);
          } catch (error) { report.cleanupErrors.push(errorObservation(error)); }
        }
        for (const relation of pendingRelations) try { await runtime?.collections!.linkedChildren.release(relation); }
        catch (error) { report.cleanupErrors.push(errorObservation(error)); }
        try { await runtime?.close(); } catch (error) { report.cleanupErrors.push(errorObservation(error)); }
        await fs.writeFile(path.join(root, phase + '.json'), JSON.stringify(report, null, 2) + '\n');
        assert.equal(path.dirname(work), root); await fs.rm(work, { recursive: true });
        assert.deepEqual(report.cleanupErrors, []);
        assert.ok(report.backgroundErrors.every(error => !databaseFailure(error)), 'Runtime shutdown must precede database disposal.');
      });
      database = await createPostgresTestDatabase(t, 'collection_owner');
      runtime = await createTestRuntime({ database, programDataPath, serverId: 'collection-storage-ownership',
        configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true },
        onError: error => report.backgroundErrors.push(errorObservation(error)) });
      const parent = await runtime.collections!.getCollectionsFolder(true);
      assert.ok(parent); assert.equal(runtime.plugins.get('local').enabled, true);
      const name = 'Owned Collection', filename = path.join(parent.Path!, name + ' [boxset]');
      const sentinel = Buffer.from('This existing file is not owned by the failed directory creation.');
      if (phase === 'directory-failure') await fs.writeFile(filename, sentinel);
      if (phase === 'repository-failure') {
        // The real CreateItems INSERT is rejected by the actual database, after
        // CollectionService has already created its real directory.
        await database.client.query(`CREATE FUNCTION ${q(database.schemaName)}.reject_collection_owner() RETURNS trigger LANGUAGE plpgsql AS $body$
          BEGIN RAISE EXCEPTION 'The owned collection insert was rejected.' USING ERRCODE='23514'; END $body$;
          CREATE TRIGGER reject_collection_owner BEFORE INSERT ON ${q(database.schemaName)}."BaseItems"
          FOR EACH ROW WHEN (NEW."Name"=decode('${nativeTextBytes(name).toString('hex')}','hex'))
          EXECUTE FUNCTION ${q(database.schemaName)}.reject_collection_owner()`);
      }
      const monitor = runtime.collections!.monitor;
      const complete = monitor.reportFileSystemChangeComplete?.bind(monitor);
      monitor.reportFileSystemChangeComplete = async (...args) => {
        await complete?.(...args);
        if (selected && args[0] === filename && phase !== 'consumer-and-release-failures') {
          throw phase === 'directory-failure' ? false : phase === 'repository-failure' ? 0 : '';
        }
      };
      const links = runtime.linkedChildren;
      assert.equal(runtime.collections!.linkedChildren, links);
      if (phase === 'consumer-and-release-failures') {
        for (let index = 0; index < 2; index++) {
          const relation = await links.withSession(async session => {
            const writer = await links.createWriter({ session, parentId: parent.Id });
            await writer.append({ Path: `owned-release-${index}`, Type: 0 });
            return writer.finish();
          });
          assert.ok(isLinkedChildrenHandle(relation));
          pendingRelations.push(relation);
        }
        const retain = runtime.itemCreation!.retainItem.bind(runtime.itemCreation);
        let parentWrapped = false, itemWrapped = false;
        runtime.itemCreation!.retainItem = item => {
          const owner = retain(item);
          const isParent = selected && !parentWrapped && item.Id === parent.Id;
          const isItem = selected && !itemWrapped && item.Type === 'BoxSet' && item.Path == null;
          if (!isParent && !isItem) return owner;
          if (isParent) parentWrapped = true; else itemWrapped = true;
          return { release() {
            owner.release();
            if (isParent) { parentReleased = true; links.queueRelease(pendingRelations[1]); throw 0; }
            itemReleased = true; links.queueRelease(pendingRelations[0]); throw false;
          } };
        };
      }
      const events = [];
      runtime.collections!.on('CollectionCreated', event => { if (event.Collection.Name === name) events.push(event.Collection.Id); });
      selected = true;
      const result = await runtime.collections!.withCreatedItem({ Name: name, ItemIdList: [] }, async () => {
        consumeCalls++;
        try { await database.client.query('SELECT missing_collection_consumer_column FROM "BaseItems"'); }
        catch (error) { primary = error; throw error; }
      }).then(value => ({ value } as { value: void } & { error?: never }), error => ({ error }));
      selected = false;
      assert.ok(Object.hasOwn(result, 'error')); observed = result.error;
      report.failure = errorObservation(observed);
      const reasons = flatten(observed);
      if (phase === 'directory-failure') {
        assert.equal(reasons.length, 2); assert.equal((reasons[0] as Record<string, unknown>).code, 'EEXIST'); assert.equal(reasons[1], false);
        assert.deepEqual(await fs.readFile(filename), sentinel);
      } else if (phase === 'repository-failure') {
        assert.equal(reasons.length, 2); assert.equal((reasons[0] as Record<string, unknown>).code, '23514'); assert.equal(reasons[1], 0);
        assert.equal((await fs.stat(filename)).isDirectory(), true);
      } else if (phase === 'monitor-failure') assert.equal(observed, '');
      else {
        assert.equal(primary!.code, '42703'); assert.deepEqual(reasons, [primary, false, 0]);
        assert.equal(itemReleased, true); assert.equal(parentReleased, true);
        for (const relation of pendingRelations) {
          const remaining = await database.client.query(`SELECT count(*) AS count FROM ${links.sets} WHERE id=$1`, [relation.entry.id]);
          assert.equal(Number(remaining.rows[0].count), 0, 'Each real queued SQL relation must be collected before the failure is returned.');
        }
      }
      const rows = await database.rows('BaseItems', { where: { Name: name } });
      const committed = ['monitor-failure', 'consumer-and-release-failures'].includes(phase);
      assert.equal(rows.length, committed ? 1 : 0); assert.equal(events.length, committed ? 1 : 0);
      assert.equal(consumeCalls, phase === 'consumer-and-release-failures' ? 1 : 0);
      if (committed) {
        assert.equal(rows[0].Path, createVirtualPathReverser(requireProgramDataPath(runtime.library.options))(filename));
        assert.equal(runtime.library.options.expandPath!(rows[0].Path), filename);
        assert.equal((await fs.stat(filename)).isDirectory(), true);
      }
      const recovered = await runtime.collections!.create({ Name: 'Recovered Collection', ItemIdList: [] });
      assert.equal((await database.rows('BaseItems', { where: { Id: recovered.Id } })).length, 1);
      assert.equal((await fs.stat(recovered.Path!)).isDirectory(), true);
      report.observations = { committed, createdEvents: events.length, consumeCalls, itemReleased, parentReleased,
        pendingRelationsCollected: pendingRelations.length, recoveredPath: recovered.Path };
    });
  }
});

test('Collection CreateItems owns its real Local generation until persistence and releases it before later consumers', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 180000,
}, async t => {
  const output = path.resolve(validationOutputRoot()); await fs.mkdir(output, { recursive: true });
  const root = await fs.mkdtemp(path.join(output, 'collection-storage-generation-'));
  for (const mode of ['replace', 'stop', 'replace-mkdir-only', 'replace-exact-prefix'] as const) await t.test(mode, async t => {
    const work = path.join(root, mode), programDataPath = path.join(work, 'program');
    const oldTarget = path.join(work, 'target-a'), newTarget = path.join(work, 'target-b');
    for (const directory of [oldTarget, newTarget]) await fs.mkdir(directory, { recursive: true });
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), changing = Promise.withResolvers<void>();
    const consuming = Promise.withResolvers<NativeItemEntity>(), releaseConsumer = Promise.withResolvers<void>();
    const report = { mode, backgroundErrors: [] as Array<ReturnType<typeof errorObservation>>, cleanupErrors: [] as Array<ReturnType<typeof errorObservation>> }, queued: Array<{ id: string | { Id: string; }; work: ReturnType<typeof outcome> }> = [], reported = new Map();
    let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, runtime: Awaited<ReturnType<typeof createTestRuntime>>, creating: ReturnType<typeof outcome>, transition: ReturnType<typeof runtime.plugins.setEnabled> | ReturnType<typeof storage.configure>, ownedFiles: ReturnType<StorageFileSystem['retainDirectories']>['fileSystem'] | undefined, ownedClosed = false, selected = false, held = false, oldInfo: Awaited<ReturnType<typeof fs.stat>> | undefined;
    let ownedPathReads = 0, unsubscribe = () => {};
    t.after(async () => {
      selected = false; release.resolve(); releaseConsumer.resolve(); unsubscribe();
      await Promise.allSettled([creating, transition]);
      try { if (runtime?.plugins.get('local').enabled === false) await runtime.plugins.setEnabled('local', true); }
      catch (error) { report.cleanupErrors.push(errorObservation(error)); }
      try { await runtime?.close(); } catch (error) { report.cleanupErrors.push(errorObservation(error)); }
      await fs.writeFile(path.join(root, mode + '.json'), JSON.stringify(report, null, 2) + '\n');
      assert.equal(path.dirname(work), root); await fs.rm(work, { recursive: true });
      assert.deepEqual(report.cleanupErrors, []);
      assert.ok(report.backgroundErrors.every(error => !databaseFailure(error)), 'Runtime shutdown must precede database disposal.');
    });
    database = await createPostgresTestDatabase(t, 'collection_generation');
    runtime = await createTestRuntime({ database, programDataPath, serverId: 'collection-storage-generation',
      configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true },
      onError: error => {
        reported.set(error, report.backgroundErrors.length);
        report.backgroundErrors.push(errorObservation(error));
      } });
    const parent = await runtime.collections!.getCollectionsFolder(true), storage = runtime.storage;
    assert.ok(parent); assert.equal(runtime.plugins.get('local').enabled, true);
    const definition = storage.configuration(), restricted = mode === 'replace-mkdir-only', exactPrefix = mode === 'replace-exact-prefix';
    const name = 'Owned generation', basename = name + ' [boxset]', filename = path.join(parent.Path!, basename);
    const targetSuffix = exactPrefix ? ['missing', 'parents', 'actual-directory'] : [basename];
    definition.instances.push({ id: 'collection-target', type: 'local', config: { root: oldTarget, writable: true } });
    definition.mounts.push({ path: '/owned-collections', instanceId: 'collection-target', capabilities: restricted ? { mkdir: true } : capabilities });
    definition.prefixes.push({ identityRoot: exactPrefix ? filename : parent.Path!,
      accessRoot: exactPrefix ? '/owned-collections/' + targetSuffix.join('/') : '/owned-collections',
      style: process.platform === 'win32' ? 'windows' : 'posix', purpose: 'application', returnAccess: 'Retain the managed Collection identity.' });
    await storage.configure(definition);
    const oldDirectory = path.join(oldTarget, ...targetSuffix), newDirectory = path.join(newTarget, ...targetSuffix);
    const sentinel = Buffer.from('This directory and its content belong to the replacement generation.');
    await fs.mkdir(newDirectory, { recursive: true }); await fs.writeFile(path.join(newDirectory, 'sentinel.txt'), sentinel);
    if (exactPrefix) await assert.rejects(fs.stat(path.dirname(oldDirectory)), { code: 'ENOENT' });
    await fs.utimes(newDirectory, new Date('2023-04-05T06:07:08Z'), new Date('2023-04-05T06:07:08Z'));
    const replacementInfo = await fs.stat(newDirectory, { bigint: true });
    const oldAdapter = storage.vfs.resolve('/owned-collections').adapter;
    const queue = runtime.metadata!.queue.bind(runtime.metadata);
    runtime.metadata!.queue = (...args) => {
      const operation = queue(...args); queued.push({ id: args[0], work: outcome(operation) }); return operation;
    };
    const retain = storage.fileSystem.retainDirectories.bind(storage.fileSystem);
    storage.fileSystem.retainDirectories = (...args) => {
      const owner = retain(...args);
      if (!selected || !args[0].includes(parent.Path!)) return owner;
      ownedFiles = new Proxy(owner.fileSystem, { get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === 'mkdir') return async (...args: unknown[]) => {
          await value.apply(target, args);
          if (args[0] === filename && !held) {
            held = true;
            await fs.utimes(oldDirectory, new Date('2001-02-03T04:05:06Z'), new Date('2001-02-03T04:05:06Z'));
            oldInfo = await fs.stat(oldDirectory, { bigint: true });
            entered.resolve(); await release.promise;
          }
        };
        if (key === 'realpath') return async (...args: unknown[]) => {
          const result = await value.apply(target, args);
          if (held && args[0] === filename) ownedPathReads++;
          return result;
        };
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      return { fileSystem: ownedFiles, async close() { await owner.close(); ownedClosed = true; } };
    };
    selected = true;
    creating = outcome(runtime.collections!.withCreatedItem({ Name: name, ItemIdList: [] }, async item => {
      consuming.resolve(item); await releaseConsumer.promise; return item;
    }));
    await Promise.race([entered.promise, creating.then(result => { throw (result as ObservationVariants<typeof result>).error ?? new Error('Collection mkdir did not reach the real resource barrier.'); })]);
    await pending(creating); assert.equal(ownedClosed, false);
    assert.notEqual(observationVariants(oldInfo)!.mtimeNs, replacementInfo.mtimeNs);
    await assert.rejects(storage.vfs.mkdir('/owned-collections'), { code: 'permission-denied' });
    await assert.rejects(ownedFiles!.vfs.mkdir('/owned-collections'), { code: 'permission-denied' });
    if (restricted) {
      // Default spool-style retention still requires create/delete. Collection
      // only skips that preflight; the retained mount enforces every operation.
      assert.throws(() => storage.fileSystem.retainDirectories([parent.Path!]), { code: 'not-supported' });
      await assert.rejects(ownedFiles!.writeFile(path.join(filename, 'forbidden.txt'), 'forbidden'), { code: 'ENOTSUP' });
      await assert.rejects(ownedFiles!.rm(filename, { recursive: true }), { code: 'ENOTSUP' });
      assert.deepEqual(await fs.readdir(oldDirectory), []);
    }
    unsubscribe = storage.subscribeBeforeChange(() => changing.resolve());
    const next = structuredClone(definition);
    if (mode === 'stop') transition = runtime.plugins.setEnabled('local', false);
    else {
      next.instances.find(instance => instance.id === 'collection-target')!.config.root = newTarget;
      transition = storage.configure(next);
    }
    void transition.catch(() => {}); await changing.promise; await pending(transition); unsubscribe();
    if (mode === 'stop') await assert.rejects(async () => oldAdapter.stat('/'), { status: 503 });
    release.resolve();
    const item = await Promise.race([consuming.promise, creating.then(result => { throw (result as ObservationVariants<typeof result>).error ?? new Error('Collection persistence did not reach its consumer.'); })]);
    assert.equal(ownedClosed, true);
    await assert.rejects(ownedFiles!.stat(filename), { code: 'closed' });
    // Both post-mkdir validation and the real metadata context must use the
    // captured owner. A metadata loader that silently recaptures storage fails.
    assert.ok(ownedPathReads >= 2);
    await transition; await pending(creating);
    const row = (await database.rows('BaseItems', { where: { Id: item.Id } }))[0];
    assert.equal(row.Name, name); assert.equal(row.Path, createVirtualPathReverser(requireProgramDataPath(runtime.library.options))(filename));
    assert.equal(runtime.library.options.expandPath!(row.Path), filename);
    assert.equal(row.DateModified, nativeDateFromUnixNanoseconds(observationVariants(oldInfo)!.mtimeNs!));
    assert.deepEqual(await fs.readdir(oldDirectory), []);
    assert.deepEqual(await fs.readdir(newDirectory), ['sentinel.txt']);
    assert.deepEqual(await fs.readFile(path.join(newDirectory, 'sentinel.txt')), sentinel);
    releaseConsumer.resolve(); const result = await creating; selected = false;
    assert.equal(Object.hasOwn(result, 'error'), false);
    const refresh = queued.find(entry => entry.id === item.Id); assert.ok(refresh);
    const refreshed = observationVariants(await refresh.work);
    if (Object.hasOwn(refreshed, 'error')) {
      (report as typeof report & { initialRefreshFailure: unknown }).initialRefreshFailure = errorObservation(refreshed.error);
      assert.ok((flatten(refreshed.error) as ReadonlyArray<{ code?: string }>).every((error: { code?: string }) => error?.code !== 'closed'), 'Detached metadata refresh must capture current storage.');
    }
    if (mode === 'replace' || exactPrefix) assert.equal(Object.hasOwn(refreshed, 'error'), false);
    if (mode === 'stop') await runtime.plugins.setEnabled('local', true);
    if (restricted) {
      next.mounts.find(mount => mount.path === '/owned-collections')!.capabilities = capabilities;
      await storage.configure(next);
    }
    // A later real metadata context must use current storage, never the closed
    // filesystem retained only for the initial CreateItems boundary.
    await runtime.collections!.loadContext.withContext(item.Id, {}, async loaded => {
      assert.equal(loaded.fileSystem, runtime.fileSystem); assert.notEqual(loaded.fileSystem, ownedFiles);
      assert.equal((await loaded.imageAssets.stat(filename)).kind, 'directory');
    });
    const recovered = await runtime.collections!.create({ Name: 'Recovered generation', ItemIdList: [] });
    const recoveryRoot = mode === 'stop' ? oldTarget : exactPrefix ? parent.Path : newTarget;
    assert.equal((await fs.stat(path.join(recoveryRoot!, path.basename(recovered.Path!)))).isDirectory(), true);
    assert.equal((await database.rows('BaseItems', { where: { Id: recovered.Id } })).length, 1);
    const recoveredRefresh = queued.find(entry => entry.id === recovered.Id); assert.ok(recoveredRefresh);
    const completion = observationVariants(await recoveredRefresh.work);
    const [committed] = await database.rows('BaseItems', { where: { Id: recovered.Id } });
    (report as typeof report & { recoveredRefresh: unknown }).recoveredRefresh = { id: recovered.Id, persistedName: committed?.Name, dateLastRefreshed: committed?.DateLastRefreshed,
      ...(Object.hasOwn(completion, 'error') && { failure: errorObservation(completion.error),
        backgroundErrorIndex: reported.get(completion.error) ?? null }) };
    t.diagnostic(JSON.stringify(fixtureValue(report, "recoveredRefresh")));
    if (Object.hasOwn(completion, 'error')) throw completion.error;
    assert.equal(committed.Name, 'Recovered generation');
    assert.ok(committed.DateLastRefreshed);
    if (mode !== 'stop') await assert.rejects(fs.stat(path.join(oldTarget, path.basename(recovered.Path!))), { code: 'ENOENT' });
    assert.deepEqual(await fs.readFile(path.join(newDirectory, 'sentinel.txt')), sentinel);
    (report as typeof report & { observations: unknown }).observations = { ownedPathReads, releasedBeforeConsumer: ownedClosed, persistedPath: row.Path,
      originalModified: row.DateModified, replacementModified: nativeDateFromUnixNanoseconds(replacementInfo.mtimeNs),
      restrictedOperationsRejected: restricted, exactPrefix, originalMountRootProtected: true, recoveredPath: recovered.Path };
  });
});

test('discovery yields to a committed collection while an independent member change still conflicts with its refresh', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 90000,
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'collection-scan-race-'));
  const db = await createPostgresTestDatabase(t, 'collection_scan_race');
  const runtime = await createTestRuntime({ database: db, programDataPath: root, serverId: 'collection-scan-race',
    configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true } });
  const resumeScan = Promise.withResolvers<void>(), scanning = Promise.withResolvers<void>();
  let releaseFrame: PromiseWithResolvers<void>, scan: Promise<Readonly<{ created: readonly NativeItemEntity[]; resolved: readonly FolderClaim []; }>>, holdName: null | string | undefined;
  t.after(async () => {
    resumeScan.resolve(); releaseFrame?.resolve();
    try { await scan; } finally { try { await runtime.close(); } finally { await fs.rm(root, { recursive: true, force: true }); } }
  });
  const initial = waitForLibraryScan(runtime.tasks, { signal: t.signal });
  const parent = await runtime.collections!.getCollectionsFolder(true);
  assert.equal((await initial)![0].Result.Status, 'Completed');
  await runtime.metadata!.drain();
  const work = new AsyncLocalStorage();
  const serialize = runtime.store.serializeWrites;
  let readyForBatch = false;
  t.mock.method(runtime.store, 'serializeWrites', async function (this: typeof runtime.store, ...args: Parameters<(typeof runtime.store)['serializeWrites']>) {
    if (work.getStore() === 'scan' && readyForBatch) {
      readyForBatch = false; scanning.resolve(); await resumeScan.promise;
    }
    return serialize.apply(this, args);
  });
  const queue = runtime.metadata!.queue.bind(runtime.metadata), queued: Array<{ id: unknown; work: ReturnType<typeof outcome> }> = [];
  t.mock.method(runtime.metadata!, 'queue', (...args: Parameters<typeof queue>) => {
    const result = queue(...args); queued.push({ id: args[0], work: outcome(result) }); return result;
  });
  const load = runtime.metadata!.loadContext;
  let frame: PromiseWithResolvers<void>;
  (runtime.metadata! as WritableTestDouble<NonNullable<typeof runtime.metadata>>).loadContext = Object.assign(async (...args: Parameters<typeof load>) => {
    const loaded = await load(...args);
    if (holdName && loaded.item.Name === holdName && loaded.snapshot) {
      holdName = null; frame!.resolve(); await releaseFrame!.promise;
    }
    return loaded;
  }, load);
  const holdFirstRefresh = (name: string) => {
    holdName = name; frame = Promise.withResolvers<void>(); releaseFrame = Promise.withResolvers<void>();
  };

  const name = 'During discovery';
  await fs.mkdir(path.join(parent!.Path!, name + ' [boxset]'));
  scan = work.run('scan', () => runtime.folderValidation!.validateChildren(parent, {
    collectionType: 'boxsets', refreshChildMetadata: false, signal: t.signal,
    reportProgress(value) { if (value === 8) readyForBatch = true; },
  }));
  await Promise.race([scanning.promise, scan.then(() => assert.fail('The scan did not reach its creation batch.'))]);
  holdFirstRefresh(name);
  const item = await runtime.collections!.create({ Name: name });
  await frame!.promise;
  const state = () => db.rows('BaseItems', { where: { Id: item.Id } });
  const before = await state();
  resumeScan.resolve();
  assert.deepEqual((await scan).created, []);
  assert.deepEqual(await state(), before);
  releaseFrame!.resolve();
  assert.equal((observationVariants(await queued.find(entry => entry.id === item.Id)!.work)).error, undefined);
  assert.ok((await state())[0].DateLastRefreshed);

  holdFirstRefresh('With concurrent edit');
  const edited = await runtime.collections!.create({ Name: holdName });
  await frame!.promise;
  try { await runtime.collections!.add(edited.Id, [item.Id]); } finally { releaseFrame!.resolve(); }
  const [first, next] = queued.filter(entry => entry.id === edited.Id);
  const { error } = await first.work;
  assert.equal(failureProperty(error, 'code'), 'metadata-conflict');
  assert.equal(failureProperty(error, 'status'), 409);
  assert.equal((observationVariants(await next.work)).error, undefined);
  assert.deepEqual((await db.rows('LinkedChildren', { where: { ParentId: edited.Id } })).map(row => row.ChildId), [item.Id]);
  assert.ok((await db.rows('BaseItems', { where: { Id: edited.Id } }))[0].DateLastRefreshed);
});

test('aggregate discovery preserves a configured collection root while a collection is being created', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 90000,
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'collection-root-discovery-'));
  const database = await createPostgresTestDatabase(t, 'collection_root');
  const runtime = await createTestRuntime({ database, programDataPath: root, serverId: 'collection-root-discovery',
    configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true } });
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), work = new AsyncLocalStorage();
  let creating: Promise<NativeItemEntity>;
  t.after(async () => {
    resume.resolve(); await Promise.allSettled([creating]);
    try { await runtime.close(); } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  const initialScan = waitForLibraryScan(runtime.tasks, { signal: t.signal });
  const parent = await runtime.collections!.getCollectionsFolder(true);
  assert.equal((await initialScan)![0].Result.Status, 'Completed');
  await runtime.metadata!.drain();
  const aggregate = await runtime.collections!.host.getAggregateFolder();
  const create = runtime.itemCreation!.createItems.bind(runtime.itemCreation);
  t.mock.method(runtime.itemCreation!, 'createItems', async (...args: Parameters<typeof create>) => {
    if (args[0].some(item => item.Name === 'During root scan')) { entered.resolve(); await resume.promise; }
    return create(...args);
  });
  creating = runtime.collections!.create({ Name: 'During root scan' });
  await Promise.race([entered.promise, creating.then(() => assert.fail('Collection persistence did not reach its parent.'))]);
  const scan = () => runtime.folderValidation!.validateChildren(aggregate, { recursive: false, refreshChildMetadata: false, signal: t.signal });
  const read = MetadataImageAssets.prototype.openRead;
  let missed = 0;
  t.mock.method(MetadataImageAssets.prototype, 'openRead', function (this: typeof MetadataImageAssets.prototype, identity: Parameters<(typeof MetadataImageAssets.prototype)['openRead']>[0], ...args: Parameters<typeof read> extends [unknown, ...infer Rest] ? Rest : never) {
    if (work.getStore() === 'unavailable' && identity.endsWith('.mblink')) {
      missed++;
      throw Object.assign(new Error('The configured shortcut is temporarily unavailable.'), { code: 'unavailable' });
    }
    return read.call(this, identity, ...args);
  });
  await work.run('unavailable', scan);
  assert.ok(missed > 0);
  const rows = () => database.rows('BaseItems', { where: { Id: parent!.Id } });
  const surviving = await rows();
  if (!surviving.length) {
    t.diagnostic('Aggregate discovery removed the collections parent before child persistence.');
    resume.resolve();
    await creating;
  }
  assert.equal(surviving.length, 1);

  const resolve = RootFolderFileData.prototype.resolveArgs;
  const hidden = path.join(root, 'recovering.mblink');
  const shortcuts = path.join(root, 'root', 'default', 'Collections');
  const filename = path.join(shortcuts, (await fs.readdir(shortcuts)).find(name => name.endsWith('.mblink'))!);
  let restored = false;
  await fs.rename(filename, hidden);
  t.mock.method(RootFolderFileData.prototype, 'resolveArgs', async function (this: typeof RootFolderFileData.prototype, item: Parameters<(typeof RootFolderFileData.prototype)['resolveArgs']>[0], ...args: Parameters<typeof resolve> extends [unknown, ...infer Rest] ? Rest : never) {
    const snapshot = await resolve.call(this, item, ...args);
    if (work.getStore() === 'restoring' && item.Type === 'AggregateFolder' && !restored) {
      await fs.rename(hidden, filename); restored = true;
    }
    return snapshot;
  });
  await work.run('restoring', scan);
  assert.equal(restored, true); assert.equal((await rows()).length, 1);
  resume.resolve();
  const created = await creating;
  assert.equal((await database.rows('BaseItems', { where: { Id: created.Id } }))[0].ParentId, parent!.Id);
});
