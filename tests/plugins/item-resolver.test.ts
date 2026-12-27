import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { liveDirectoryItemResolvers } from '../../src/library/directory-item-resolver.js';
import { hostedItemResolver } from '../../src/plugins/item-resolver.js';
import { fixturePackage, pluginFixture, readPluginEntry } from './fixture.ts';
import type { ResolverControls } from './fixtures/item-resolver.mts';

const collectionContext = { collectionType: 'books' };
function entry(file: string, kind: 'file' | 'directory' = 'file') {
  return { identityPath: path.win32.join('Z:\\Private\\Shelf', file), accessPath: path.posix.join('/private', ...file.split('\\')),
    entry: { name: path.win32.basename(file), kind, version: 'private-storage-version' } };
}

async function setup(t: TestContext) {
  const state: ResolverControls = { opened: Promise.withResolvers(), release: Promise.withResolvers(), observed: [] };
  const { root, host } = await pluginFixture(t, { options: { fixture: state } });
  const pipeline = liveDirectoryItemResolvers({ programDataPath: root }, () => host.entries('itemResolver'));
  const scan = (...files: string[]) => pipeline.resolve({ collectionContext, candidates: files.map(file => entry(file)) });
  assert.ok(!pipeline.nativeTypes.includes('MediaBrowser.Controller.Entities.Book'));
  assert.equal((await scan('Novel.epub')).claims.length, 0);
  await host.install(path.resolve('plugins/book-items'));
  assert.ok(pipeline.nativeTypes.includes('MediaBrowser.Controller.Entities.Book'));
  assert.equal((await scan('Novel.epub')).claims[0].draft.Name, 'Novel');
  const source = await fixturePackage(root);
  await writeFile(path.join(source, 'index.js'), await readPluginEntry(new URL('./fixtures/item-resolver.mts', import.meta.url)));
  await host.install(source);
  return { host, state, scan, pipeline };
}

test('independent packages share the live resolver chain and leave unclaimed siblings to the next provider', async t => {
  const { host, state, scan, pipeline } = await setup(t);
  const active = pipeline.nativeTypes;
  assert.ok(Object.isFrozen(active));
  assert.equal(active.filter(type => type === 'MediaBrowser.Controller.Entities.Book').length, 1);
  const names = ['pair.bin', 'preferred.epub', 'pair.sidecar', 'Novel (Saga, #3) (2024).epub'];
  const mixed = await scan(...names);
  assert.deepEqual(mixed.claims.map(item => item.draft.Name), ['Paired', 'Guest', 'Novel']);
  assert.deepEqual(mixed.claims[0].consumedPaths, [entry(names[0]).identityPath, entry(names[2]).identityPath]);
  assert.deepEqual(mixed.claims[1].draft.columns, { IndexNumber: 8, ProductionYear: 2020 });
  assert.deepEqual(mixed.claims[2].draft.columns, {
    IsInMixedFolder: true, SeriesName: 'Saga', IndexNumber: 3, ProductionYear: 2024
  });
  const [first] = state.observed;
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first.candidate));
  assert.deepEqual(first.candidate, { name: 'preferred.epub', directoryName: 'Shelf', kind: 'file' });
  assert.throws(() => first.entries, /no longer active/);
  const other = await pipeline.resolve({ candidates: [entry('preferred.epub')], collectionContext: { collectionType: 'movies' } });
  assert.equal(other.claims.length, 0);
  assert.equal(state.observed.length, 2);
  await host.setEnabled('fixture', false);
  const fallback = await scan(...names);
  assert.deepEqual(fallback.claims.map(item => item.draft.Name), ['preferred', 'Novel']);
  assert.equal(fallback.claims[0].Id, mixed.claims[1].Id);
  await host.setEnabled('book-items', false);
  assert.ok(!pipeline.nativeTypes.includes('MediaBrowser.Controller.Entities.Book'));
  assert.ok(active.includes('MediaBrowser.Controller.Entities.Book'));
  assert.equal((await scan(...names)).claims.length, 0);
  await host.setEnabled('fixture', true);
  assert.ok(pipeline.nativeTypes.includes('MediaBrowser.Controller.Entities.Book'));
  assert.deepEqual((await scan(...names)).claims.map(item => item.draft.Name), ['Paired', 'Guest']);
  await host.setEnabled('book-items', true);
  assert.deepEqual((await scan(...names)).claims.map(item => item.Id), mixed.claims.map(item => item.Id));
});

test('installed directory resolvers use only direct filtered children and cannot retain access after a call', async t => {
  const { state, pipeline } = await setup(t);
  const primary = entry('Archive', 'directory'), child = entry('Archive\\page.xyz');
  let reads = 0;
  const resolve = (complete: boolean) => pipeline.resolve({ collectionContext, candidates: [primary],
    peekDirectory: candidate => {
      reads++;
      assert.equal(candidate, primary);
      return { listing: { deletionSafe: complete }, candidates: [child] };
    } });
  assert.deepEqual((await resolve(false)).withheldPaths, [primary.identityPath]);
  const { claims } = await resolve(true);
  assert.equal(claims[0].identityPath, child.identityPath);
  assert.deepEqual(claims[0].consumedPaths, [primary.identityPath, child.identityPath]);
  assert.equal(claims[0].draft.Name, 'Installed source');
  assert.equal(claims[0].accessPath, '/private/Archive/page.xyz');
  const previous = state.observed[0];
  await assert.rejects(previous.children(previous.candidate), /no longer active/);
  assert.equal(reads, 2);
  await assert.rejects(pipeline.resolve({ collectionContext, candidates: [primary],
    peekDirectory: () => ({ listing: { deletionSafe: true }, candidates: [{ ...child, accessPath: '/private/Other/page.xyz' }] }),
  }), /invalid item source/);
});

test('invalid claims and revoked providers abort the observation before deletion can be reconciled', async t => {
  const { state, scan, host } = await setup(t);
  await scan('remember');
  for (const file of ['reuse', 'foreign', 'undeclared', 'error']) {
    await assert.rejects(scan(file), /Failed to resolve items with plugin:fixture\/guest/);
  }
  const pending = assert.rejects(scan('wait.epub'), /Failed to resolve items/);
  const signal = await state.opened.promise;
  const aborted = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
  let disabled = false;
  const disabling = host.setEnabled('fixture', false).then(() => { disabled = true; });
  try {
    await aborted;
    assert.equal(disabled, false);
  } finally { state.release.resolve(); }
  await Promise.all([pending, disabling]);
  assert.equal((await scan('wait.epub')).claims[0].draft.Name, 'wait');
});

test('resolver declarations reject unknown, non-library, repeated and non-callable types', () => {
  const options = { id: 'custom', types: ['Book'], resolveFile() {} };
  for (const overrides of [{ types: ['Channel'] }, { types: ['Unknown'] }, { types: ['Book', 'Book'] },
    { priority: Infinity }, { resolveFile: null }, { collections: [] }, { id: '../' }]) {
    assert.throws(() => hostedItemResolver('example', { ...options, ...overrides },
      new AbortController().signal, () => true, value => value), TypeError);
  }
});
