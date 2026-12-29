import { requireFixture } from '../helpers/required-fixture.ts';
import type { BoundListener } from '../../src/network/host.js';

import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { createRuntime } from '../../src/runtime.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { MetadataRegistry } from '../../src/metadata/registry.js';
import type { folderProvider } from '../../plugins/folder-images/index.js';
import type { NativeItemEntity } from '../../src/library/native-item-entity-contracts.js';
import { validationExecutable } from '../../tools/validation/paths.ts';
import { PluginHost } from '../../src/plugins/host.js';
import { fixturePackage } from '../plugins/fixture.ts';
import { ProbeReadBridge } from '../../src/storage/probe-bridge.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { writeConfigurationFile } from '../../src/core/configuration-file.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase,
  postgresTestConnectionString } from '../database/postgres-fixture.ts';

const failureFields = (error: unknown): unknown => error == null || typeof error !== 'object' ? error
  : Array.isArray(error) ? error.map(failureFields)
  : Object.fromEntries([...new Set([...Object.getOwnPropertyNames(error), ...(error instanceof Error
    ? ['message', 'code', 'status', 'statusCode', 'cause', 'errors'].filter(key => key in error) : [])])]
    .filter(key => !(error instanceof Error && ['name', 'stack'].includes(key)))
    .map(key => [key, failureFields((error as Record<string, unknown>)[key])] as const));

test('runtime closes every resource after an actual HLS cache initialization failure and preserves all errors', {
  skip: !postgresTestConnectionString,
}, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-runtime-close-')), cacheDirectory = path.join(directory, 'cache-is-a-file');
  const database = await createPostgresTestDatabase(null, 'runtime_close');
  const registry = new StorageRegistry(); registry.registerType('memory', () => new MemoryStorageAdapter());
  await registry.createInstance('fixture', 'memory', {});
  const vfs = new VirtualFileSystem(registry); vfs.mount({ path: '/fixture', instanceId: 'fixture', capabilities: { create: true, replace: true } });
  await vfs.write('/fixture/probe.bin', Buffer.from('isolated probe bytes'));
  await writeFile(cacheDirectory, 'Preserve this existing file.');
  const configurationDirectoryPath = path.join(directory, 'config');
  await mkdir(configurationDirectoryPath);
  await writeConfigurationFile(path.join(configurationDirectoryPath, 'encoding.xml'), 'encoding',
    { ...defaultConfiguration('encoding'), TranscodingTempPath: cacheDirectory });
  let runtime: Awaited<ReturnType<typeof createTestRuntime>>, expectedCloseError: unknown;
  t.after(async () => {
    try {
      if (runtime) await runtime.close().catch((error: Error) => {
        if (!expectedCloseError) throw error;
        assert.deepEqual(failureFields(error), failureFields(expectedCloseError));
      });
      else await database.close();
    } finally {
      try { await dropPostgresTestDatabase(database); }
      finally {
        await registry.close(); assert.equal(path.dirname(directory), os.tmpdir());
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
  runtime = await createTestRuntime({ database, configuration: { UICulture: 'en-US' }, serverId: 'runtime-close',
    programDataPath: path.join(directory, 'program-data'),
    configurationDirectoryPath, vfs, identityMap: new IdentityAccessMap() });
  const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
  const lease = await runtime.probe!.bridge.lease('/fixture/probe.bin');
  assert.equal(await (await fetch(lease.url)).text(), 'isolated probe bytes');
  // The runtime has to drain named configuration before plugin disposal.
  // Even an installed package that forgets to release a reader must not pin it.
  const source = await fixturePackage(directory, { id: 'tuner-reader' });
  await writeFile(path.join(source, 'index.js'), [
    'export function activate(context) {',
    '  context.onReady(async ({ liveTv }) => {',
    '    const reader = liveTv.admitRead();',
    '    await reader.getConfiguration();',
    '  });',
    '}',
  ].join('\n'));
  assert.equal((await runtime.plugins.install(source)).status, 'active');
  let initializeError;
  await assert.rejects(runtime.hls!.initialize(), error => { initializeError = error; return ['EEXIST', 'ENOTDIR'].includes((failureProperty(error, 'code') as string)); });

  const scanCloseStarted: ArrayLike<PromiseWithResolvers<unknown>> | { [s: string]: PromiseWithResolvers<unknown>; } = {
    tasks: Promise.withResolvers(),
    library: Promise.withResolvers()
  };
  for (const [name, owner, peer] of [
    ['tasks', runtime.tasks, 'library'],
    ['library', runtime.libraryScanner, 'tasks']
  ] satisfies [unknown, unknown, unknown][]) {
    const original = owner!.close.bind(owner);
    owner!.close = async () => {
      scanCloseStarted[name].resolve(undefined);
      await scanCloseStarted[peer].promise;
      return original();
    };
  }

  const closed: string[] = [];
  const resources = [
    ['liveTv', runtime.liveTv, 'close'], ['liveTvTimers', runtime.liveTvTimers, 'close'],
    ['recordingFolders', runtime.liveTvRecordingFolders, 'close'],
    ['splashscreen', runtime.splashscreen, 'close'],
    ['branding', runtime.branding, 'close'],
    ['libraryConfiguration', runtime.libraryConfiguration, 'close'],
    ['saver.stop', runtime.metadata!.saver, 'stop'], ['metadata', runtime.metadata, 'close'],
    ['saver.dispose', runtime.metadata!.saver, 'dispose'], ['libraryOptionsStore', runtime.libraryOptionsStore, 'close'],
    ['webSockets', runtime.webSockets, 'close'], ['hls', runtime.hls, 'close'],
    ['images', runtime.images, 'close'], ['imageProcessor', runtime.imageProcessor, 'close'], ['extraction', runtime.extraction, 'close'],
    ['remux', runtime.remux, 'close'], ['probe', runtime.probe, 'close'], ['sessions', runtime.sessions, 'close'], ['plugins', runtime.plugins, 'close'], ['store', runtime.store, 'close'],
  ] satisfies [unknown, unknown, unknown][];
  const timerError = new Error('Synthetic poisoned Live TV timer persistence owner.');
  const processorError = new Error('Synthetic error after the image processor released its resources.');
  for (const [name, resource, method] of resources) {
    const operations = resource as Record<string, unknown>;
    const original = operations[method];
    assert.ok(typeof original === 'function', name + ' must own its ' + method + ' operation.');
    operations[method] = async (...args: unknown[]) => {
      closed.push(name); await Reflect.apply(original, resource, args);
      if (name === 'recordingFolders') await new Promise<void>(resolve => setImmediate(resolve));
      if (name === 'liveTvTimers') throw timerError;
      if (name === 'imageProcessor') throw processorError;
    };
  }
  const closing = Promise.allSettled([runtime.close(), runtime.close()]);
  await Promise.race([
    Promise.all(Object.values(scanCloseStarted).map(started => started.promise)),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Scan owners were not closed concurrently.')), 1000))
  ]);
  const outcomes = await closing;
  for (const outcome of outcomes) {
    assert.equal(outcome.status, 'rejected');
    const error = outcome.reason;
    expectedCloseError ??= error;
    assert.deepEqual(error.errors.map(failureFields), [timerError, initializeError, processorError].map(failureFields));
    assert.deepEqual(failureFields(error), failureFields(expectedCloseError));
  }
  assert.ok(closed.indexOf('libraryConfiguration') < closed.indexOf('recordingFolders'),
    'Configuration admission closes before admitted recording-folder work drains.');
  assert.ok(closed.indexOf('recordingFolders') < closed.indexOf('saver.stop'),
    'Admitted recording-folder work retains its metadata writer until drained.');
  assert.ok(closed.indexOf('plugins') < closed.indexOf('store'),
    'Plugin shutdown retains its database owner until all plugin cleanup completes.');
  const completed = [...closed];
  assert.ok(runtime.networkHost.listeners.every(entry => !entry.server.listening));
  await assert.rejects(fetch(origin, { signal: AbortSignal.timeout(2000) }));
  await assert.rejects(fetch(lease.url, { signal: AbortSignal.timeout(2000) }));
  const bridge = runtime.probe?.bridge;
  assert.ok(bridge instanceof ProbeReadBridge);
  await assert.rejects(bridge.start(), { code: 'closed' });
  const cancellation = AbortSignal.abort().reason;
  for (const operation of [() => runtime.images.info('unused'), () => runtime.imageProcessor.process(testDouble<import('../../src/images/processor.js').ProcessImageOptions>({}))]) {
    await assert.rejects(operation(), error => {
      t.diagnostic(inspect({ error }, { depth: null }));
      assert.deepEqual(failureFields(error), failureFields(cancellation)); return true;
    });
  }
  await assert.rejects(database.rows('Users'), /not open|closed/i);
  assert.equal(await readFile(cacheDirectory, 'utf8'), 'Preserve this existing file.');
  await assert.rejects(runtime.close(), error => {
    assert.deepEqual(failureFields(error), failureFields(expectedCloseError)); return true;
  });
  t.diagnostic(inspect({ initialCloseCalls: completed, afterRepeatedClose: closed }, { depth: null }));
});

test('runtime construction failure rolls back the database and never starts persisted startup triggers', {
  skip: !postgresTestConnectionString,
}, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-runtime-rollback-'));
  const programDataPath = path.join(directory, 'data');
  const taskDirectory = path.join(directory, 'config', 'ScheduledTasks');
  await mkdir(taskDirectory, { recursive: true });
  const triggerFilename = '7738148f-fcd0-7979-c7ce-b148e06b3aed.js';
  const triggerBytes = Buffer.from('[{"Type":"StartupTrigger"}]');
  await writeFile(path.join(taskDirectory, triggerFilename), triggerBytes);
  const database = await createPostgresTestDatabase(null, 'runtime_rollback');
  const registry = new StorageRegistry();
  registry.registerType('memory', () => new MemoryStorageAdapter());
  await registry.createInstance('fixture', 'memory', {});
  const vfs = new VirtualFileSystem(registry);
  vfs.mount({ path: '/fixture', instanceId: 'fixture', capabilities: {} });
  const errors: unknown[] = [];
  let ownershipTransfers = 0;
  t.after(async () => {
    await registry.close();
    await dropPostgresTestDatabase(database);
    await rm(directory, { recursive: true, force: true });
  });

  await assert.rejects(createRuntime({
    database,
    configuration: { UICulture: 'en-US' },
    serverId: 'runtime-construction-rollback',
    programDataPath,
    vfs,
    identityMap: new IdentityAccessMap(),
    extractionOptions: { timeoutMs: 0 },
    onDatabaseOwnershipTransferred() { ownershipTransfers += 1; },
    onError: error => errors.push(error)
  }), /timeoutMs must be a positive safe integer/u);
  await assert.rejects(database.rows('Users'), /not open|closed/iu);
  await new Promise<void>(resolve => setTimeout(resolve, 3100));
  assert.deepEqual(await readFile(path.join(taskDirectory, triggerFilename)), triggerBytes);
  await assert.rejects(readFile(path.join(programDataPath, 'data', 'ScheduledTasks', triggerFilename)), { code: 'ENOENT' });
  t.diagnostic(inspect({ ownershipTransfers, errors }, { depth: null }));
});

test('startup rollback cancels an admitted metadata provider before draining its scheduler worker', {
  skip: !postgresTestConnectionString, timeout: 60000,
}, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-runtime-provider-rollback-'));
  const database = await createPostgresTestDatabase(null, 'runtime_provider', { max: 1 });
  const entered = Promise.withResolvers<void>(), releaseProvider = Promise.withResolvers<void>(), rollbackDeadline = Promise.withResolvers();
  const startupFailure = new Error('Controlled failure after the final initialization admitted a provider.');
  let services: { tasks: { initialize: unknown }; libraryScanHost: { getAggregateFolder: () => PromiseLike<{ Type: unknown; Id: unknown }> | { Type: unknown; Id: unknown } }; metadata: { registry: { register: (arg: { id: string; name: string; providers: Array<{ id: string; name: string; kind: string; itemTypes: unknown[]; supports: (item: { Id: unknown; }) => boolean; fetch(item: { Id: unknown; }, { signal }: { signal: AbortSignal; }): Promise<void>; }> }) => unknown }; refresh: (arg1: unknown, arg2: { MetadataRefreshMode: string; ImageRefreshMode: string; }) => unknown }; store: { run: (arg1: (db: { rows: (arg1: string, arg2: unknown) => unknown; }) => unknown, arg2: { readOnly: boolean; }) => PromiseLike<{ length: unknown }> | { length: unknown } }; libraryTaskScheduler: { enqueue: (arg1: { count(): Promise<number>; pages(): AsyncGenerator<({ Type: unknown; Id: unknown; })[], void, unknown>; }, arg2: (item: { Id: unknown; }) => Promise<void>, arg3: { onError(): void; }) => unknown } }, worker: ReturnType<typeof services.libraryTaskScheduler.enqueue>, workerSettled: Promise<[PromiseSettledResult<unknown>]> | undefined, workerActive = false, providerCleanup: { cancelled: (AbortSignal)['aborted']; workerActive: boolean; databaseClosed: typeof database.closed; rows: (Awaited<ReturnType<typeof services.store.run>>)['length'] } | undefined, providerSignal, timer: NodeJS.Timeout | undefined;
  const originalConnect = PluginHost.prototype.connect;
  t.mock.method(PluginHost.prototype, 'connect', async function (this: typeof PluginHost.prototype, value: unknown) {
    await originalConnect.call(this, value);
    services = (value as typeof services);
    // Injection occurs at the real startup task boundary, after construction,
    // listeners and the startup encoder have completed their own admission.
    services.tasks.initialize = async () => {
      const root = await services.libraryScanHost.getAggregateFolder();
      services.metadata.registry.register({ id: 'construction-rollback-provider', name: 'Construction rollback provider', providers: [{
        id: 'construction-rollback', name: 'Construction rollback', kind: 'custom', itemTypes: [root.Type],
        supports: (item) => item.Id === root.Id,
        async fetch(item, { signal }) {
          const aborted = Promise.withResolvers<void>();
          const onAbort = () => aborted.resolve();
          signal.addEventListener('abort', onAbort, { once: true });
          if (signal.aborted) onAbort();
          providerSignal = signal;
          entered.resolve();
          try {
            await Promise.race([aborted.promise, releaseProvider.promise]);
            signal.throwIfAborted();
          } finally {
            signal.removeEventListener('abort', onAbort);
            const rows = await services.store.run((db) => db.rows('BaseItems', { where: { Id: item.Id } }), { readOnly: true });
            providerCleanup = { cancelled: signal.aborted, workerActive, databaseClosed: database.closed, rows: rows.length };
          }
        }
      }] });
      const sequence = { async count() { return 1; }, async *pages() { yield [root]; } };
      worker = services.libraryTaskScheduler.enqueue(sequence, async (item) => {
        workerActive = true;
        try { await services.metadata.refresh(item.Id, { MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'None' }); }
        finally { workerActive = false; }
      }, { onError() {} });
      workerSettled = Promise.allSettled([worker]);
      await Promise.race([entered.promise, (worker as { then: (arg1: unknown) => unknown }).then(() => {
        throw new Error('The scheduler worker completed without entering the controlled metadata provider.');
      })]);
      timer = setTimeout(() => rollbackDeadline.reject(new Error('Construction rollback waited for an uncancelled scheduler provider.')), 20000);
      throw startupFailure;
    };
  });
  let constructionSettled: Promise<[PromiseSettledResult<BoundListener []>]> | undefined;
  t.after(async () => {
    releaseProvider.resolve();
    if (constructionSettled) await constructionSettled;
    try { await dropPostgresTestDatabase(database); }
    finally {
      assert.equal(path.dirname(directory), os.tmpdir());
      assert.ok(path.basename(directory).startsWith('mediamanager-runtime-provider-rollback-'));
      await rm(directory, { recursive: true, force: true });
    }
  });
  try {
    const runtime = await createRuntime({ database, programDataPath: path.join(directory, 'data'),
      networkConfiguration: { ...defaultConfiguration('network'), InternalHttpPort: 0, LocalNetworkAddresses: ['127.0.0.1'], AutoDiscovery: false },
      mediaEncoderOptions: { startupFFmpegPath: validationExecutable('ffmpeg') },
      configuration: { UICulture: 'en-US', LibraryScanFanoutConcurrency: 1 }, serverId: 'runtime-provider-rollback' });
    const construction = runtime.start();
    constructionSettled = Promise.allSettled([construction]);
    await assert.rejects(Promise.race([construction, rollbackDeadline.promise]), error => {
      assert.deepEqual(failureFields(error), failureFields(startupFailure)); return true;
    });
    assert.equal(providerSignal!.aborted, true);
    assert.deepEqual(providerCleanup, { cancelled: true, workerActive: true, databaseClosed: false, rows: 1 });
    assert.equal((await workerSettled)![0].status, 'fulfilled', 'The real scheduler finished and released its worker after provider cancellation.');
    assert.equal(workerActive, false);
    assert.equal(database.closed, true);
    await assert.rejects(database.rows('BaseItems'), /not open|closed/iu);
  } finally {
    clearTimeout(timer);
    // Restore progress on the broken ordering too, so a failed assertion does
    // not strand rollback and the fixture's database cleanup.
    releaseProvider.resolve();
    if (constructionSettled) await constructionSettled;
  }
});

test('library root initialization failure closes the database and preserves the original error', {
  skip: !postgresTestConnectionString,
}, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-runtime-root-failure-'));
  const programDataPath = path.join(directory, 'program-data-is-a-file');
  await writeFile(programDataPath, 'not a directory');
  const database = await createPostgresTestDatabase(null, 'runtime_root');
  try {
    await assert.rejects(createRuntime({
      database,
      configuration: { UICulture: 'en-US' },
      serverId: 'runtime-root-failure',
      programDataPath
    }), error => {
      // Windows can reach the explicit ancestor guard after ENOENT; POSIX
      // lstat rejects the child of that same ordinary file with ENOTDIR.
      const rejectedPath = typeof failureProperty(error, 'path') === 'string' ? path.relative(programDataPath, (failureProperty(error, 'path') as string)) : null;
      assert.ok(/physical directories/u.test((failureProperty(error, 'message') as string))
        || failureProperty(error, 'code') === 'ENOTDIR' && rejectedPath !== null && !path.isAbsolute(rejectedPath)
          && rejectedPath !== '..' && !rejectedPath.startsWith('..' + path.sep), (failureProperty(error, 'stack') as string | Error | undefined));
      t.diagnostic(inspect({ error }, { depth: null })); return true;
    });
    assert.equal(await readFile(programDataPath, 'utf8'), 'not a directory');
    await assert.rejects(database.rows('Users'), /not open|closed/iu);
  } finally {
    try { await database.close(); }
    catch { /* Construction rollback already owns the database. */ }
    await dropPostgresTestDatabase(database);
    await rm(directory, { recursive: true, force: true });
  }
});

test('runtime without application paths serves users without starting a library directory monitor', {
  skip: !postgresTestConnectionString,
}, async () => {
  const database = await createPostgresTestDatabase(null, 'runtime_no_root');
  let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  try {
    runtime = await createTestRuntime({ database, configuration: { UICulture: 'en-US' }, serverId: 'runtime-no-root' });
    assert.equal(runtime.libraryMonitor, undefined);
    assert.equal(runtime.libraryMonitorHost, undefined);
    assert.equal(runtime.storageReadiness.ready, true);
    assert.deepEqual(await database.rows('BaseItems'), [], 'Rootless construction must not synthesize a persistent media root.');
    const user = await runtime.users.createUser({ Name: 'Rootless User' });
    assert.equal(requireFixture(await runtime.users.getUser(user.Id), 'persisted test user').Username, 'Rootless User');
    await runtime.close();
    await assert.rejects(database.rows('Users'), /not open|closed/iu);
  } finally {
    try { if (runtime) await runtime.close(); else await database.close(); }
    finally { await dropPostgresTestDatabase(database); }
  }
});

test('runtime cancels detached view images before a late user lookup can enter closing channel providers', {
  skip: !postgresTestConnectionString, timeout: 60000,
}, async t => {
  const database = await createPostgresTestDatabase(null, 'runtime_view_close');
  const reading = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const events: string[] = [], errors: unknown[] = [];
  let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  try {
    runtime = await createTestRuntime({ database, serverId: 'runtime-view-close', configuration: { UICulture: 'en-US' },
      onError: error => { errors.push(error); } });
    const { users, library, channels } = runtime;
    const user = await users.createUser({ Name: 'View owner' });
    const views = library.userViews, { registry } = views.metadata;
    assert.ok(registry instanceof MetadataRegistry);
    const provider = requireFixture(registry.plugins().find(entry => entry.id === 'folder-images')?.providers.find(provider => provider.id === 'user-view-dynamic-images'),
      'registered dynamic view images') as ReturnType<typeof folderProvider>;
    const id = '89b291e5eb2b4d7da527b766c97a584f';
    const getUser = users.getUser.bind(users);
    t.mock.method(users, 'getUser', async (value: string) => {
      const owner = await getUser(value);
      events.push('reading');
      reading.resolve();
      await resume.promise;
      return owner;
    });
    const closeChannels = channels.close.bind(channels);
    t.mock.method(channels, 'close', () => {
      events.push('channels');
      const closing = closeChannels();
      resume.resolve();
      return closing;
    });
    const query = t.mock.method(library, 'withItemQueryPlan');
    views.metadata.refresh = async (_reference, options) => {
      options?.signal?.addEventListener('abort', () => events.push('cancelled'), { once: true });
      try {
        await provider.hasChanged({ Id: id, Type: 'UserView', ViewType: 'movies', UserId: user.Id },
          { metadataPath: os.tmpdir(), signal: options?.signal });
        return { changed: false, UpdateType: 0, Failures: 0 };
      } finally { events.push('finished'); }
    };
    const item = testDouble<NativeItemEntity>({ Id: id });
    views.queueRefresh(item);
    views.queueRefresh(item);
    await reading.promise;
    await runtime.close();
    assert.deepEqual(events, ['reading', 'cancelled', 'channels', 'finished']);
    assert.equal(query.mock.callCount(), 0);
    assert.deepEqual(errors, []);
  } finally {
    resume.resolve();
    try { if (runtime) await runtime.close(); else await database.close(); }
    finally { await dropPostgresTestDatabase(database); }
  }
});

test('runtime validates application paths before taking ownership of the database', {
  skip: !postgresTestConnectionString,
}, async t => {
  const database = await createPostgresTestDatabase(null, 'runtime_paths');
  let ownershipTransfers = 0;
  try {
    await assert.rejects(createRuntime({
      database,
      configuration: { UICulture: 'en-US' },
      serverId: 'relative-path-rejected',
      programDataPath: 'relative-instance-data',
      onDatabaseOwnershipTransferred() { ownershipTransfers += 1; }
    }), /programDataPath must be an absolute path/u);
    assert.deepEqual(await database.rows('Users'), [], 'preflight rejection leaves the caller-owned database open');
    t.diagnostic(inspect({ ownershipTransfers }, { depth: null }));
  } finally {
    await database.close();
    await dropPostgresTestDatabase(database);
  }
});
