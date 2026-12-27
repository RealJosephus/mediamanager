import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { PluginLibraryContext, PluginLibraryNotification, PluginLibraryObserver } from '@mediamanager/plugin-sdk/plugin-context';
import { observeLibrary, type LibraryReader } from '../../src/plugins/library-observer.js';
import { fixturePackage, pluginFixture } from './fixture.ts';

const film = 'a'.repeat(32), folder = 'b'.repeat(32);
const update = () => ({ Item: { Id: film, Path: 'private-path', Type: 'Movie', Name: 'Film', UserData: { Played: true } },
  Parent: { Id: folder, Path: 'private-root' }, UpdateReason: 3 });

async function installable(root: string, id: string) {
  const directory = await fixturePackage(root, { id });
  await writeFile(path.join(directory, 'index.js'), [
    'export async function activate(context) {',
    '  await context.register("libraryObserver", context.options.observer);',
    '  if (context.options.ready) context.onReady(context.options.ready);',
    '}',
  ].join('\n'));
  return directory;
}

const empty: LibraryReader = async () => ({ items: [], nextAfterId: null });

test('an installed observer starts after admission, reads detached pages and receives immutable ordered changes', { timeout: 30000 }, async t => {
  const request = new AsyncLocalStorage<string>();
  const preparing = Promise.withResolvers<void>(), admit = Promise.withResolvers<void>();
  const notifications: PluginLibraryNotification[] = [], diagnostics: unknown[] = [];
  const contexts: (string | undefined)[] = [];
  const pages: PluginLibraryContext[] = [];
  const observer: PluginLibraryObserver = {
    async onLibraryChanged(event, context) {
      notifications.push(event);
      contexts.push(request.getStore());
      pages.push(context);
      const page = context.read({ ids: [film] });
      await assert.rejects(context.read(), /previous library page/);
      assert.deepEqual((await page).items, []);
    },
  };
  const { host, root } = await pluginFixture(t, { options: {
    first: { observer, ready() { preparing.resolve(); return admit.promise; } },
    broken: { observer: {} },
  } });
  await host.connect({});
  const library = new EventEmitter();
  const registry = observeLibrary(library, empty, error => diagnostics.push(error));
  t.after(registry.close);
  await host.bind('libraryObserver', registry.add);
  await assert.rejects(host.install(await installable(root, 'broken')), /onLibraryChanged/);
  const installing = host.install(await installable(root, 'first'));
  try {
    await preparing.promise;
    library.emit('ItemUpdated', update());
    await setImmediate();
    assert.equal(notifications.length, 0);
  } finally { admit.resolve(); }
  assert.equal((await installing).status, 'active');
  await setImmediate();
  assert.deepEqual([...notifications], [{ kind: 'reset', reason: 'activation' }]);
  assert.ok(pages[0]?.signal.aborted);
  await assert.rejects(pages[0].read(), { name: 'AbortError' });
  observer.onLibraryChanged = () => { throw new Error('Handler was replaced'); };
  request.run('transaction', () => {
    const source = update();
    for (const kind of ['ItemAdded', 'ItemUpdated', 'ItemRemoved']) library.emit(kind, source);
    source.Item.Id = folder;
    source.Parent.Id = film;
    assert.equal(notifications.length, 1, 'No observer can run on the write path');
  });
  await setImmediate();
  const batch = notifications.at(-1)!;
  assert.equal(batch.kind, 'changes');
  assert.deepEqual(batch.changes, ['added', 'updated', 'removed'].map(kind => ({
    kind, itemId: film, itemType: 'Movie', parentId: folder, updateReason: kind === 'updated' ? 3 : null,
  })));
  assert.ok(Object.isFrozen(batch) && Object.isFrozen(batch.changes) && batch.changes.every(Object.isFrozen));
  assert.deepEqual(contexts, [undefined, undefined]);
  assert.deepEqual(diagnostics, []);
  registry.close();
  assert.equal(library.listenerCount('ItemUpdated'), 0);
});

test('one slow index rebuilds after overflow without blocking other observers or losing newer changes', { timeout: 30000 }, async t => {
  const waiting = Promise.withResolvers<void>(), restart = Promise.withResolvers<void>();
  const states: string[] = [], sizes: number[] = [];
  const observer: PluginLibraryObserver = {
    async onLibraryChanged(event) {
      states.push(event.kind === 'reset' ? event.reason : event.changes.map(row => row.kind).join(','));
      if (event.kind === 'reset') await (event.reason === 'activation' ? waiting.promise : restart.promise);
    },
  };
  const fast: PluginLibraryObserver = { onLibraryChanged(event) { if (event.kind === 'changes') sizes.push(event.changes.length); } };
  const { host, root } = await pluginFixture(t, { options: { first: { observer }, second: { observer: fast } } });
  const errors: unknown[] = [], library = new EventEmitter();
  const registry = observeLibrary(library, empty, error => errors.push(error));
  t.after(registry.close);
  await host.bind('libraryObserver', registry.add);
  try {
    await host.install(await installable(root, 'first'));
    await host.install(await installable(root, 'second'));
    await setImmediate();
    for (let group = 0; group < 3; group++) {
      for (let i = 0; i < 200; i++) library.emit('ItemUpdated', update());
      await setImmediate();
    }
    assert.deepEqual(sizes, [128, 72, 128, 72, 128, 72]);
    assert.deepEqual(states, ['activation']);
    waiting.resolve();
    await setImmediate();
    assert.deepEqual(states, ['activation', 'overflow']);
    library.emit('ItemRemoved', update());
  } finally { waiting.resolve(); restart.resolve(); }
  await setImmediate();
  assert.deepEqual(states, ['activation', 'overflow', 'removed']);
  assert.deepEqual(errors, []);
});

test('observer failures trigger repair and retirement aborts and drains an in-flight catalog read', { timeout: 30000 }, async t => {
  const started = Promise.withResolvers<void>(), cancelled = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const delivered: string[] = [], diagnostics: unknown[] = [];
  const observer: PluginLibraryObserver = {
    async onLibraryChanged(event, context) {
      delivered.push(event.kind === 'reset' ? event.reason : 'delta');
      if (delivered.length === 2 || delivered.length === 3) throw new Error('Index unavailable');
      if (delivered.length === 4) await context.read();
    },
  };
  const { host, root } = await pluginFixture(t, { options: { first: { observer } } });
  await host.install(await installable(root, 'first'));
  const library = new EventEmitter();
  const registry = observeLibrary(library, async (_, signal) => {
    signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
    started.resolve();
    await release.promise;
    return { items: [], nextAfterId: null };
  }, error => { diagnostics.push(error); throw new Error('Log unavailable'); });
  t.after(registry.close);
  await host.bind('libraryObserver', registry.add);
  await setImmediate();
  library.emit('ItemAdded', update());
  await setImmediate();
  assert.deepEqual(delivered, ['activation', 'delta', 'failure']);
  assert.equal(diagnostics.length, 2);
  library.emit('ItemUpdated', update());
  await started.promise;
  library.emit('ItemRemoved', update());
  let retired = false;
  const retiring = host.setEnabled('first', false).then(() => { retired = true; });
  try {
    await cancelled.promise;
    await setImmediate();
    assert.equal(retired, false);
  } finally { release.resolve(); }
  await retiring;
  assert.deepEqual(delivered, ['activation', 'delta', 'failure', 'failure']);
  await host.setEnabled('first', true);
  await setImmediate();
  assert.deepEqual(delivered.slice(4), ['activation']);
  assert.equal(diagnostics.length, 2);
});
