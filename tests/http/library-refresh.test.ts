import { requireFixture } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { ScheduledTaskResult } from '../../src/tasks/refresh-library-task.js';
import test from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createTestRuntime } from '../helpers/runtime.ts';
import { IdentityAccessMap, StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { LocalAdapter } from '../../plugins/local/adapter.js';
import { knownAncestorIgnoreIdentityMap } from '../library/ignore-namespace-fixture.ts';
import { refreshLibraryTaskId } from '../../src/tasks/index.js';
import { tmdbUpcomingEpisodesTaskId } from '../../plugins/tmdb/task.js';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';

const physicalPath = 'Z:\\LibraryRefresh';

test('Library Refresh queues and replaces the real task while scheduled refresh shares the configured roots', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES
}, async t => {
  const startedAt = performance.now();
  const progress = (phase: string, details: { message?: unknown; code?: unknown; status?: string; id?: string; state?: string; error?: undefined | string } = {}) => t.diagnostic(JSON.stringify({ phase,
    utc: new Date().toISOString(), elapsedMs: performance.now() - startedAt, ...details }));
  progress('database-entered');
  const database = await createPostgresTestDatabase(t, 'library_refresh');
  progress('database-returned');
  const storage = new StorageRegistry();
  storage.registerType('memory', () => new MemoryStorageAdapter());
  const adapter = await storage.createInstance('library', 'memory', {});
  await adapter.mkdir!('/Initial');
  const vfs = new VirtualFileSystem(storage);
  vfs.mount({ path: '/library', instanceId: 'library', capabilities: {} });
  const identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: physicalPath, accessRoot: '/library', style: 'windows', returnAccess: 'library refresh HTTP test' });

  let enterListing: (value?: unknown) => void, releaseListing;
  const listingEntered = new Promise(resolve => { enterListing = resolve; });
  const listingReleased = new Promise(resolve => { releaseListing = resolve; });
  const listPage = adapter.listPage.bind(adapter);
  let firstListing = true;
  let listingCalls = 0;
  adapter.listPage = async (...args) => {
    listingCalls++;
    if (firstListing) {
      firstListing = false;
      enterListing();
      await listingReleased;
    }
    return listPage(...args);
  };

  const errors = [];
  const programDataPath = await fs.mkdtemp(path.join(os.tmpdir(), 'library-refresh-http-'));
  storage.registerType('state-local', options => LocalAdapter.open(options));
  await storage.createInstance('state', 'state-local', { root: programDataPath, writable: true });
  vfs.mount({ path: '/state', instanceId: 'state', capabilities: {
    create: true, replace: true, mkdir: true, delete: true, rename: true, atomicReplace: true
  } });
  identityMap.addPrefix({ identityRoot: programDataPath, accessRoot: '/state',
    style: process.platform === 'win32' ? 'windows' : 'posix', returnAccess: 'Actual isolated application state.' });
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(programDataPath)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(programDataPath).startsWith('library-refresh-http-'));
    await fs.rm(programDataPath, { recursive: true, force: true });
  });
  progress('runtime-entered');
  const runtime = await createTestRuntime({ database, vfs, identityMap,
    ignoreIdentityMap: await knownAncestorIgnoreIdentityMap({ registry: storage, vfs, identityMap, identityRoots: [physicalPath, programDataPath] }),
    programDataPath,
    configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true },
    serverId: 'library-refresh-http-test', onError: error => {
      errors.push(error); progress('runtime-error', { message: failureProperty(error, 'message'), code: failureProperty(error, 'code'), status: (failureProperty(error, 'status') as undefined | string) });
    } });
  progress('runtime-returned');
  runtime.tasks.on('started', ({ Task }) => progress('task-started', { id: Task.Id, state: Task.State }));
  runtime.tasks.on('completed', ({ Result }) => progress('task-completed', {
    id: Result!.Id, status: Result!.Status, error: Result!.ErrorMessage }));
  try {
    const admin = await runtime.users.createUser({ Name: 'Library scan admin', Password: 'password' });
    await runtime.users.updatePolicy(admin.Id, { ...requireFixture(await runtime.users.getUser(admin.Id), 'persisted test user').Policy, IsAdministrator: true });
    await runtime.users.createUser({ Name: 'Library scan reader', Password: 'password' });
    const login = (Username: string, DeviceId: string) => runtime.authentication.login({ Username, Pw: 'password' }, {
      Client: 'LibraryRefreshTest', Device: 'Device', DeviceId, Version: '1.0'
    }, { remoteEndPoint: '127.0.0.1' });
    const adminLogin = await login('Library scan admin', 'library-refresh-admin');
    const readerLogin = await login('Library scan reader', 'library-refresh-reader');
    progress('users-ready');

    const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port}`;
    const refresh = (token: string) => fetch(`${origin}/Library/Refresh`, {
      method: 'POST', headers: { Authorization: `MediaBrowser Token="${token}"` }
    });
    const taskHeaders = (token: string) => ({ Authorization: `MediaBrowser Token="${token}"` });

    assert.equal((await refresh(readerLogin.AccessToken)).status, 403);
    assert.equal(listingCalls, 0, 'an unauthorized request must not start scanning');

    assert.equal((await fetch(`${origin}/ScheduledTasks`, { headers: taskHeaders(readerLogin.AccessToken) })).status, 403);
    const tasks = await (await fetch(`${origin}/ScheduledTasks`, { headers: taskHeaders(adminLogin.AccessToken) })).json();
    const refreshTask = tasks.find((task: { Id: string }) => task.Id === refreshLibraryTaskId);
    assert.ok(refreshTask);
    assert.ok(tasks.some((task: { Id: string }) => task.Id === tmdbUpcomingEpisodesTaskId));
    assert.equal(refreshTask.Key, 'RefreshLibrary');
    assert.equal(refreshTask.State, 'Idle');
    assert.equal(Object.hasOwn(refreshTask, 'LastExecutionResult'), false);
    const theme = (token: string, id = refreshLibraryTaskId, client = 'Emby Web', resource = 'ThemeMedia') =>
      fetch(origin + '/emby/Items/' + id + '/' + resource, {
        headers: { Authorization: 'MediaBrowser Client="' + client + '", Token="' + token + '"' },
      });
    assert.equal((await theme(adminLogin.AccessToken)).status, 200);
    assert.equal((await theme(readerLogin.AccessToken)).status, 404);
    assert.equal((await theme(adminLogin.AccessToken, '1'.repeat(32))).status, 404);
    assert.equal((await theme(adminLogin.AccessToken, refreshLibraryTaskId, 'Jellyfin Web')).status, 404);
    assert.equal((await theme(adminLogin.AccessToken, refreshLibraryTaskId, 'Emby Web', 'ThemeSongs')).status, 404);
    const collectionPath = path.join(programDataPath, 'root', 'default', 'Movies');
    await fs.mkdir(collectionPath, { recursive: true });
    await fs.writeFile(path.join(collectionPath, 'movies.collection'), '');
    await fs.writeFile(path.join(collectionPath, 'root.mblink'), physicalPath);

    const completions: Array<ScheduledTaskResult | undefined> = [], replaced = Promise.withResolvers<void>();
    runtime.tasks.on('completed', ({ Result }) => {
      if (Result!.Id !== refreshLibraryTaskId) return;
      completions.push(Result);
      if (completions.length === 2) replaced.resolve();
    });
    assert.equal((await refresh(adminLogin.AccessToken)).status, 204);
    progress('initial-refresh-accepted');
    await Promise.race([listingEntered, delay(2000).then(() => { throw new Error('The configured aggregate scan did not start.'); })]);
    assert.equal((await runtime.tasks.get(refreshLibraryTaskId))!.State, 'Running');

    await adapter.mkdir!('/Latest');
    assert.equal((await refresh(adminLogin.AccessToken)).status, 204);
    progress('replacement-refresh-accepted');
    releaseListing!();
    await Promise.race([replaced.promise, delay(30_000, undefined, { ref: false }).then(() => { throw new Error('The replacement task did not finish.'); })]);
    await runtime.metadata!.drain();
    progress('replacement-and-metadata-drained');
    assert.deepEqual(completions.map(result => result!.Status), ['Cancelled', 'Completed']);

    const paths = (await database.rows('BaseItems')).filter(row => row.Type === 'MediaBrowser.Controller.Entities.Folder')
      .map(row => row.Path).toSorted();
    assert.deepEqual(paths, [physicalPath, `${physicalPath}\\Initial`, `${physicalPath}\\Latest`]);
    assert.ok(listingCalls >= 2, 'the replacement generation enumerated the physical root again');
    const scheduled = once(runtime.tasks, 'completed', { signal: AbortSignal.timeout(30_000) });
    assert.equal((await fetch(`${origin}/ScheduledTasks/Running/${refreshLibraryTaskId}`, {
      method: 'POST', headers: taskHeaders(adminLogin.AccessToken)
    })).status, 204);
    progress('scheduled-refresh-accepted');
    const [{ Result }] = await scheduled;
    progress('scheduled-completion-received', { id: Result.Id, status: Result.Status });
    assert.equal(Result.Status, 'Completed', Result.ErrorMessage);
    assert.equal((await runtime.tasks.get(refreshLibraryTaskId))!.LastExecutionResult!.Status, 'Completed');
  } finally {
    releaseListing!();
    progress('runtime-close-entered');
    await runtime.close();
    progress('runtime-close-returned');
    await storage.close();
    progress('storage-close-returned');
  }
});
