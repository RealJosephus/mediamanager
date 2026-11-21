import { fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import type { StorageWatchOptions } from '../../src/storage/contracts.js';
import type { NativeName } from '../../plugins/local/watch.js';
import { fixtureField } from '../helpers/required-fixture.ts';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { LocalAdapter } from '../../plugins/local/adapter.js';
import { watchDirectory } from '../../plugins/local/watch.js';
import { StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';

const writes = Object.freeze({ create: true, replace: true, mkdir: true, delete: true, rename: true,
  conditionalWrite: false, atomicReplace: true });

async function local(t: import('node:test').TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mediamanager-watch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const adapter = await LocalAdapter.open({ root, writable: true });
  t.after(() => adapter.close());
  return { root, adapter };
}

function recorder() {
  const events: unknown[] = [], errors: unknown[] = [], errorStates: Array<{ terminal?: boolean; }> = [], waiting = new Set();
  let terminalError: unknown;
  return { events, errors, errorStates,
    onChange(event: unknown) { events.push(event); for (const entry of waiting) if ((entry as { predicate: (arg1: unknown) => unknown }).predicate(event)) { waiting.delete(entry); (entry as { resolve: (arg1: unknown) => unknown }).resolve(event); } },
    onError(error: unknown, state: { terminal?: boolean }) {
      errors.push(error); errorStates.push(state);
      if (state?.terminal === false) return;
      terminalError = error;
      for (const entry of waiting) (entry as { reject: (arg1: unknown) => unknown }).reject(error); waiting.clear();
    },
    next(predicate: unknown) {
      const deferred = Promise.withResolvers();
      // An OS error can arrive while the caller is still awaiting its write.
      // Preserve that rejection for next() without an unhandled-rejection race.
      void deferred.promise.catch(() => {});
      if (terminalError) deferred.reject(terminalError);
      else waiting.add({ predicate, ...deferred });
      return deferred.promise;
    }
  };
}

function trackWatchOperations(t: import('node:test').TestContext, recorded: { events: { slice: (arg: number) => unknown }; errors: unknown[] }) {
  let operation = 'open subscription';
  t.after(() => {
    if (operation !== 'complete') t.diagnostic(JSON.stringify({ operation, events: recorded.events.slice(-30),
      errors: (recorded.errors as Array<{ code: unknown; message: unknown }>).map(({ code, message }: { code: unknown; message: unknown }) => ({ code, message })) }));
  });
  return (label: string) => { operation = label; };
}

async function observeWrite(t: import('node:test').TestContext, root: string, recorded: { next: (arg: (event: { path: string; }) => boolean) => Promise<unknown> }, logicalPath: string) {
  const observed = recorded.next((event) => event.path === logicalPath).then(() => true);
  void observed.catch(() => {});
  const filename = path.join(root, logicalPath.slice(1));
  // The OS may arm the watcher after fs.watch returns. Its own callback on
  // this path proves readiness within the case deadline.
  do {
    t.signal.throwIfAborted();
    t.signal.throwIfAborted();
  await fs.appendFile(filename, 'x');
  } while (!await Promise.race([observed, delay(100, false, { signal: t.signal })]));
}

test('local watches existing and newly created subdirectories and releases subscriptions', { timeout: 10000 }, async t => {
  const { root, adapter } = await local(t);
  await fs.mkdir(path.join(root, 'existing'));
  await fs.writeFile(path.join(root, 'existing', 'delete.flac'), 'delete');
  const recorded = recorder(), operation = trackWatchOperations(t, recorded);
  const subscription = await adapter.watch('/', { ...recorded, signal: t.signal });
  t.after(() => subscription.close());
  const mutate = async (label: string, logicalPath: string, action: () => Promise<void>) => {
    operation(label);
    const observed = recorded.next((event: { path: string }) => event.path === logicalPath);
    await action();
    await observed;
  };
  const existing = path.join(root, 'existing'), created = path.join(root, 'new');
  operation('write existing subdirectory');
  await observeWrite(t, root, recorded, '/existing/电影%2F.mkv');
  await mutate('unlink existing file', '/existing/delete.flac', () => fs.unlink(path.join(existing, 'delete.flac')));
  await mutate('create directory', '/new', () => fs.mkdir(created));
  operation('write new subdirectory');
  await observeWrite(t, root, recorded, '/new/track.flac');
  await fs.unlink(path.join(created, 'track.flac'));
  await mutate('remove directory', '/new', () => fs.rmdir(created));
  await mutate('recreate directory', '/new', () => fs.mkdir(created));
  operation('write recreated subdirectory');
  await observeWrite(t, root, recorded, '/new/recreated.flac');
  operation('close subscription');
  await subscription.close();
  const count = recorded.events.length;
  await fs.writeFile(path.join(root, 'after-close.txt'), 'closed');
  await delay(30);
  assert.equal(recorded.events.length, count);
  assert.deepEqual(recorded.errors, []);
  operation('complete');
});

test('directory churn during event reconciliation keeps the root watch alive', { timeout: 10000 }, async t => {
  const { root, adapter } = await local(t);
  const recorded = recorder(), operation = trackWatchOperations(t, recorded);
  const subscription = await adapter.watch('/', { ...recorded, signal: t.signal });
  t.after(() => subscription.close());
  operation('confirm root watch before directory churn');
  await observeWrite(t, root, recorded, '/ready.txt');
  operation('create and remove transient directories');
  for (let index = 0; index < 20; index++) {
    const directory = path.join(root, 'transient-' + index);
    await fs.mkdir(path.join(directory, 'nested'), { recursive: true });
    await fs.rm(directory, { recursive: true, maxRetries: 5, retryDelay: 20 });
  }
  operation('observe root write after directory churn');
  await observeWrite(t, root, recorded, '/surviving.txt');
  assert.deepEqual(recorded.errors, []);
  operation('complete');
});

test('local watch rejects files and junctions and observes cancellation', { timeout: 10000 }, async t => {
  const { root, adapter } = await local(t);
  await fs.writeFile(path.join(root, 'file.txt'), 'file');
  await assert.rejects(adapter.watch('/file.txt', recorder()), { code: 'not-directory' });
  const controller = new AbortController();
  const recorded = recorder();
  const subscription = await adapter.watch('/', { ...recorded, signal: controller.signal });
  controller.abort();
  await subscription.close();
  await assert.rejects(adapter.watch('/', { ...recorded, signal: controller.signal }), { code: 'cancelled' });
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'mediamanager-watch-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.symlink(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(adapter.watch('/link', recorded), { code: 'permission-denied' });
  assert.deepEqual(recorded.events, []);
});

test('a rejected link subtree preserves the active local watch and its replacement can be watched again', { timeout: 10000 }, async t => {
  const { root, adapter } = await local(t);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'mediamanager-watch-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  const recorded = recorder(), rejected = Promise.withResolvers<{ error: unknown; state: { terminal: boolean; }; }>();
  const operation = trackWatchOperations(t, recorded), blocked = path.join(root, 'blocked');
  const subscription = await adapter.watch('/', { ...recorded, signal: t.signal, onError(error, state) {
    recorded.onError(error, state); rejected.resolve({ error, state });
  } });
  t.after(() => subscription.close());
  operation('confirm root watch before link creation');
  await observeWrite(t, root, recorded, '/ready.txt');
  operation('reject newly created link');
  await fs.symlink(outside, blocked, process.platform === 'win32' ? 'junction' : 'dir');
  const diagnostic = await rejected.promise;
  assert.equal((diagnostic.error as Record<string, unknown>).code, 'permission-denied');
  assert.equal(fixtureField((diagnostic.error as Record<string, unknown>).details, "reason"), 'link');
  assert.deepEqual(diagnostic.state, { terminal: false });
  operation('observe root write while link remains rejected');
  await fs.writeFile(path.join(outside, 'outside.txt'), 'must not be observed');
  await observeWrite(t, root, recorded, '/surviving.txt');
  assert.equal(recorded.events.some(event => (fixtureValue(event, "path") as string).startsWith('/blocked/')), false);
  operation('observe removal of rejected link');
  const removed = recorded.next((event: { path: string }) => event.path === '/blocked');
  await fs.unlink(blocked);
  await removed;
  operation('observe replacement directory');
  const replaced = recorded.next((event: { path: string }) => event.path === '/blocked');
  await fs.mkdir(blocked);
  await replaced;
  operation('observe file in replacement directory');
  await observeWrite(t, root, recorded, '/blocked/restored.txt');
  operation('close subscription');
  await subscription.close();
  assert.equal(recorded.events.some(event => (event as Record<string, unknown>).path === '/blocked/outside.txt'), false);
  assert.ok(recorded.errorStates.every(state => state.terminal === false));
  operation('complete');
});

test('deleting a watched root ends the subscription after accepting a child with the same basename', { timeout: 10000 }, async t => {
  const { root, adapter } = await local(t);
  const recorded = recorder(), operation = trackWatchOperations(t, recorded);
  const terminal = Promise.withResolvers();
  const subscription = await adapter.watch('/', { ...recorded, signal: t.signal, onError(error, state) {
    recorded.onError(error, state);
    if (state.terminal) terminal.resolve(error);
  } });
  t.after(() => subscription.close());

  const basename = path.basename(root), child = `/${basename}`;
  operation('observe child with the root basename');
  await observeWrite(t, root, recorded, child);
  operation('unlink the child');
  const unlinked = recorded.next((event: { path: string }) => event.path === child);
  await fs.unlink(path.join(root, basename));
  await unlinked;
  assert.deepEqual(recorded.errors, []);

  operation('delete the watched root');
  await fs.rmdir(root);
  const failure = await terminal.promise;
  assert.equal(failureProperty(failure, 'code'), 'not-found');
  assert.deepEqual(recorded.errorStates, [{ terminal: true }]);

  operation('write after recreating the root');
  const count = recorded.events.length;
  await fs.mkdir(root);
  const fresh = recorder();
  const replacement = await adapter.watch('/', { ...fresh, signal: t.signal });
  t.after(() => replacement.close());
  await observeWrite(t, root, fresh, '/after-root-deletion.txt');
  await replacement.close();
  assert.equal(recorded.events.length, count);
  await subscription.close();
  t.diagnostic(JSON.stringify({ watchRootDeleted: true, code: failureProperty(failure, 'code'), terminal: true,
    callbackName: fixtureField(failureProperty(failure, 'details'), 'callbackName') ?? null, nativeCode: fixtureField(failureProperty(failure, 'details'), 'nativeCode') ?? null }));
  operation('complete');
});

interface ControlledWatchHandle extends EventEmitter {
  target: string;
  closed: boolean;
  change(type: 'change' | 'rename', name: NativeName): void;
  close(): void;
}

async function controlledWatch(t: test.TestContext, { windows = true }: { windows?: boolean } = {}) {
  const { root, adapter } = await local(t), handles: ControlledWatchHandle[] = [], resolved: string[] = [], recorded = recorder();
  const subscription = await watchDirectory('/', { ...recorded, windows, failure: (error: import('../../src/storage/errors.js').StorageError) => error,
    resolve: async filename => {
      resolved.push(filename);
      try { await adapter.stat(filename); }
      catch (error) { if (!['not-found', 'not-directory'].includes((failureProperty(error, 'code') as string))) throw error; }
      return path.join(root, ...filename.split('/'));
    },
    watch: (target, options, callback) => {
      assert.equal(options.recursive, false);
      const handle = Object.assign(new EventEmitter(), { target, closed: false,
        change(type: 'change' | 'rename', name: NativeName) { callback(type, name); }, close() { this.closed = true; } });
      handles.push(handle); return handle;
    }
  });
  t.after(() => subscription.close());
  return { root, handles, resolved, recorded, subscription };
}

test('new directories respect the depth limit relative to the watch root', { timeout: 15000 }, async t => {
  const { root } = await local(t);
  const segments = Array(256).fill('a');
  const boundary = path.join(root, ...segments), boundaryPath = '/' + segments.join('/');
  await fs.mkdir(boundary, { recursive: true });
  const recorded = recorder(), callbacks = new Map(), rejected = Promise.withResolvers<{ error: unknown; state: { terminal: boolean; }; }>();
  const subscription = await watchDirectory('/', { ...recorded, signal: t.signal, failure: (error: import('../../src/storage/errors.js').StorageError) => error,
    resolve: filename => path.join(root, ...filename.split('/')),
    watch(target, _options, callback) {
      callbacks.set(target, callback);
      return Object.assign(new EventEmitter(), { close() { callbacks.delete(target); } });
    },
    onError(error, state) { recorded.onError(error, state); rejected.resolve({ error, state }); }
  });
  t.after(() => subscription.close());

  const filename = path.join(boundary, 'track.flac'), child = path.join(boundary, 'album');
  await fs.mkdir(child);
  callbacks.get(boundary)('rename', 'album');
  const diagnostic = await rejected.promise;
  assert.equal((diagnostic.error as Record<string, unknown>).code, 'permission-denied');
  assert.deepEqual(diagnostic.state, { terminal: false });
  assert.equal(callbacks.has(child), false);

  const seen = recorded.next((event: { path: string }) => event.path === boundaryPath + '/track.flac');
  await fs.writeFile(filename, 'track');
  callbacks.get(boundary)('rename', 'track.flac');
  await seen;
});

test('a queued root notification cannot retarget a watch after immediate replacement', { timeout: 10000 }, async t => {
  const f = await controlledWatch(t, { windows: false });
  const sameName = path.basename(f.root);
  await fs.writeFile(path.join(f.root, sameName), 'original');
  const changed = f.recorded.next((event: { path: string }) => event.path === `/${sameName}`);
  f.handles[0].change('rename', sameName);
  await changed;

  await fs.unlink(path.join(f.root, sameName));
  await fs.rmdir(f.root);
  await fs.mkdir(f.root);
  await fs.writeFile(path.join(f.root, sameName), 'replacement');
  const count = f.recorded.events.length;
  const next = f.recorded.next(() => true);
  f.handles[0].change('rename', sameName);
  await assert.rejects(next, { code: 'not-found' });
  assert.equal(f.recorded.events.length, count);
  assert.deepEqual(f.recorded.errorStates, [{ terminal: true }]);
  assert.ok(f.handles[0].closed);
});

test('an old child watch only invalidates the directory after replacement', { timeout: 10000 }, async t => {
  const f = await controlledWatch(t, { windows: false });
  const child = path.join(f.root, 'child');
  await fs.mkdir(child);
  const created = f.recorded.next((event: { path: string }) => event.path === '/child');
  f.handles[0].change('rename', 'child');
  await created;
  const original = requireFixture(f.handles.find(handle => handle.target === child), 'original child watch');
  await fs.rename(child, path.join(f.root, 'detached'));
  await fs.mkdir(child);
  await fs.writeFile(path.join(child, 'child'), 'replacement');
  const invalidated = f.recorded.next(() => true);
  original.change('rename', 'child');
  assert.deepEqual(await invalidated, { path: '/child', type: 'rename' });
  assert.ok(fixtureValue(original, "closed"));

  const replacement = requireFixture(f.handles.findLast(handle => handle.target === child), 'replacement child watch');
  assert.notEqual(replacement, original);
  const changed = f.recorded.next(() => true);
  original.change('change', 'stale');
  replacement.change('change', 'child');
  assert.deepEqual(await changed, { path: '/child/child', type: 'change' });
  assert.deepEqual(f.recorded.errors, []);
});

test('Windows descendant and DeletePending callbacks retain sibling watches and reject stale owners', { timeout: 10000 }, async t => {
  const f = await controlledWatch(t), rootWatch = f.handles[0];
  await fs.mkdir(path.join(f.root, 'new', 'nested'), { recursive: true });
  await fs.writeFile(path.join(f.root, 'new', 'nested', 'movie%2F.mkv'), 'one');
  let change = f.recorded.next((event: { path: string }) => event.path === '/new/nested/movie%2F.mkv');
  rootWatch.change('change', 'new\\nested\\movie%2F.mkv'); await change;
  const previous = f.handles.find(handle => handle.target === path.join(f.root, 'new', 'nested'));
  assert.ok(previous);
  await fs.rm(previous.target, { recursive: true });
  change = f.recorded.next((event: { path: string }) => event.path === '/new/nested');
  previous.change('rename', path.win32.toNamespacedPath(previous.target)); await change;
  assert.equal(fixtureValue(previous, "closed"), true); assert.equal(rootWatch.closed, false);
  await fs.mkdir(previous.target);
  change = f.recorded.next((event: { path: string }) => event.path === '/new/nested');
  rootWatch.change('rename', 'new/nested'); await change;
  const replacement = requireFixture(f.handles.findLast(handle => handle.target === previous.target), 'replacement watch');
  assert.notEqual(replacement, previous);
  previous.change('rename', path.win32.toNamespacedPath(previous.target));
  change = f.recorded.next((event: { path: string }) => event.path === '/surviving.txt');
  rootWatch.change('change', 'surviving.txt'); await change;
  assert.equal(replacement.closed, false);
  assert.deepEqual(f.recorded.errors, []);
});

test('ambiguous native callback names rescan only the held directory and retain diagnostics', { timeout: 10000 }, async t => {
  const f = await controlledWatch(t), rootWatch = f.handles[0];
  for (const name of ['../escape', 'child\\..\\escape', 'C:\\outside\\file', 'C:outside',
    '\\\\server\\share\\file', '/outside', 'child//file', 'bad\0name'] as const) {
    const after = f.resolved.length, change = f.recorded.next((event: { path: string }) => event.path === '/');
    rootWatch.change('rename', name); await change;
    assert.deepEqual([...new Set(f.resolved.slice(after))], ['/']);
    assert.equal((fixtureValue(f.recorded.errors.at(-1), "details") as Record<string, unknown>).callbackName, name);
    assert.equal((fixtureValue(f.recorded.errors.at(-1), "details") as Record<string, unknown>).watchPath, '/');
    assert.deepEqual(f.recorded.errorStates.at(-1), { terminal: false });
    assert.equal(rootWatch.closed, false);
  }
  const callbackName = path.win32.toNamespacedPath(rootWatch.target);
  await fs.rmdir(f.root);
  const ended = f.recorded.next(() => true);
  rootWatch.change('rename', callbackName);
  await assert.rejects(ended, error => failureProperty(error, 'code') === 'not-found' && (failureProperty(error, 'details') as Record<string, unknown>).callbackName === callbackName);
  assert.deepEqual(f.recorded.errorStates.at(-1), { terminal: true });
  assert.equal(rootWatch.closed, true);
});

interface FixtureSubscription {
  filename: string;
  callbacks: StorageWatchOptions;
  closed: boolean;
  close(): void;
}

async function fake(t: test.TestContext, options: { open?(entry: FixtureSubscription): void | Promise<void> } = {}) {
  const registry = new StorageRegistry(), subscriptions: FixtureSubscription[] = [];
  registry.registerType('watchable', () => {
    const adapter: MemoryStorageAdapter & { watch?(filename: string, callbacks: StorageWatchOptions): Promise<FixtureSubscription> } = new MemoryStorageAdapter();
    (adapter as WritableTestDouble<typeof adapter>).capabilities = Object.freeze({ ...adapter.capabilities, watch: true });
    adapter.watch = async (filename, callbacks) => {
      const subscription = { filename, callbacks, closed: false, close() { this.closed = true; } };
      subscriptions.push(subscription);
      await options.open?.(subscription);
      return subscription;
    };
    return adapter;
  });
  await registry.createInstance('parent', 'watchable', {});
  await registry.createInstance('child', 'watchable', {});
  t.after(() => registry.close());
  const vfs = new VirtualFileSystem(registry);
  vfs.mount({ path: '/media', instanceId: 'parent', root: '/root', capabilities: writes });
  vfs.mount({ path: '/media/special', instanceId: 'child', root: '/other', capabilities: writes });
  return { registry, vfs, subscriptions };
}

test('VFS watches each backend and suppresses paths shadowed by nested mounts', async t => {
  const { vfs, subscriptions } = await fake(t);
  const recorded = recorder(), subscription = await vfs.watch('/media', recorded);
  assert.deepEqual(subscriptions.map(entry => entry.filename), ['/root', '/other']);
  subscriptions[0].callbacks.onChange!({ type: 'change', path: '/root/title.mkv' });
  subscriptions[0].callbacks.onChange!({ type: 'rename', path: '/root/special/hidden.mkv' });
  subscriptions[1].callbacks.onChange!({ type: 'rename', path: '/other/visible.mkv' });
  assert.deepEqual(recorded.events, [{ type: 'change', path: '/media/title.mkv' }, { type: 'rename', path: '/media/special/visible.mkv' }]);
  subscriptions[1].callbacks.onChange!({ type: 'change', path: '/elsewhere/leak.mkv' });
  assert.equal((recorded.errors[0] as Record<string, unknown>).code, 'invalid-response');
  await subscription.close();
  assert.ok(subscriptions.every(entry => entry.closed));
  subscriptions[0].callbacks.onChange!({ type: 'change', path: '/root/late.mkv' });
  assert.equal(recorded.events.length, 2);
});

test('VFS closes a late subscription after abort and rolls back a failed multi-mount start', async t => {
  const controller = new AbortController();
  const { vfs, subscriptions } = await fake(t, { open: (subscription) => {
    if (subscription.filename === '/other') controller.abort();
  } });
  await assert.rejects(vfs.watch('/media', { ...recorder(), signal: controller.signal }), { code: 'cancelled' });
  assert.ok(subscriptions.every(entry => entry.closed));
  const failed = await fake(t, { open: (subscription) => {
    if (subscription.filename === '/other') throw new Error('Cannot subscribe');
  } });
  await assert.rejects(failed.vfs.watch('/media', recorder()), /Cannot subscribe/u);
  assert.equal(failed.subscriptions[0].closed, true);
});

test('VFS retains recoverable subscriptions and closes every backend when one terminates', async t => {
  const { vfs, subscriptions } = await fake(t), recorded = recorder();
  const subscription = await vfs.watch('/media', recorded);
  const failure = Object.assign(new Error('Access changed'), { code: 'permission-denied' });
  subscriptions[0].callbacks.onError!(failure, { terminal: false });
  assert.ok(subscriptions.every(entry => !entry.closed));
  subscriptions[0].callbacks.onChange!({ type: 'change', path: '/root/continuing.mkv' });
  assert.deepEqual(recorded.events, [{ type: 'change', path: '/media/continuing.mkv' }]);
  subscriptions[1].callbacks.onError!(failure, { terminal: true });
  await subscription.close();
  assert.ok(subscriptions.every(entry => entry.closed));
  assert.deepEqual(recorded.errorStates, [{ terminal: false }, { terminal: true }]);
  subscriptions[0].callbacks.onChange!({ type: 'change', path: '/root/late.mkv' });
  assert.equal(recorded.events.length, 1);
});

test('VFS rejects a plugin error without lifetime state and releases a terminal late creation', async t => {
  const f = await fake(t), recorded = recorder();
  const subscription = await f.vfs.watch('/media', recorded);
  Reflect.apply(requireFixture(f.subscriptions[0].callbacks.onError, 'plugin error callback'), undefined, [new Error('Missing error contract')]);
  await subscription.close();
  assert.equal((recorded.errors[0] as Record<string, unknown>).code, 'invalid-response');
  assert.deepEqual(recorded.errorStates, [{ terminal: true }]);
  assert.ok(f.subscriptions.every(entry => entry.closed));
  const late = await fake(t, { open: (entry) => {
    if (entry.filename === '/other') entry.callbacks.onError!(new Error('Terminated during setup'), { terminal: true });
  } });
  await assert.rejects(late.vfs.watch('/media', recorder()), { code: 'closed' });
  assert.ok(late.subscriptions.every(entry => entry.closed));
});

test('registry rejects watch declarations without watch and VFS requires capability before subscribing', async t => {
  const registry = new StorageRegistry();
  t.after(() => registry.close());
  registry.registerType('invalid', () => {
    const adapter = new MemoryStorageAdapter();
    (adapter as WritableTestDouble<typeof adapter>).capabilities = Object.freeze({ ...adapter.capabilities, watch: true });
    return adapter;
  });
  await assert.rejects(registry.createInstance('invalid', 'invalid', {}), /requires watch/u);
  registry.registerType('plain', () => new MemoryStorageAdapter());
  await registry.createInstance('plain', 'plain', {});
  const vfs = new VirtualFileSystem(registry);
  vfs.mount({ path: '/', instanceId: 'plain', capabilities: writes });
  await assert.rejects(vfs.watch('/', recorder()), { code: 'not-supported' });
});

test('VFS watches synthetic overlay parents and closes other handles when one throws synchronously', async t => {
  const { vfs, subscriptions } = await fake(t);
  vfs.mount({ path: '/media/missing/overlay', instanceId: 'child', root: '/overlay', capabilities: writes });
  const subscription = await vfs.watch('/media/missing', recorder());
  assert.deepEqual(subscriptions.map(value => value.filename), ['/overlay']);
  await subscription.close();
  const next = await vfs.watch('/media', recorder());
  subscriptions[1].close = () => { throw new Error('Close failed'); };
  await assert.rejects(Promise.resolve(next.close()), AggregateError);
  assert.equal(subscriptions[2].closed, true);
  assert.equal(subscriptions[3].closed, true);
});
