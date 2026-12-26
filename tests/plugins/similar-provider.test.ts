import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { SimilarItemsManager } from '../../src/library/similar-items.js';
import { fixturePackage, pluginFixture, readPluginEntry } from './fixture.ts';
import type { Controls } from './fixtures/similarity.mts';
import { testFileSystem } from '../storage/plugin-files.ts';

async function installed(t: TestContext) {
  const controls: Controls = { opened: Promise.withResolvers(), release: Promise.withResolvers(), closed: [], seen: [] };
  const { host, root } = await pluginFixture(t, { options: { fixture: controls } });
  const directory = await fixturePackage(root);
  await writeFile(path.join(directory, 'index.js'), await readPluginEntry(new URL('./fixtures/similarity.mts', import.meta.url)));
  await host.install(directory);
  const [local, remote] = host.entries('similar');
  assert.equal(local.kind, 'local');
  assert.equal(remote.kind, 'remote');
  assert.equal(remote.cachePath, path.join(host.directory, 'cache', 'fixture'));
  assert.deepEqual(local.itemTypes, ['Movie']);
  const get = local.getItems;
  assert.ok(typeof get === 'function');
  const query = { user: null, limit: 3, fields: [], excludeItemIds: [], excludeArtistIds: [] };
  const cursor = (name: string, signal?: AbortSignal) =>
    get({ Id: name, Name: name }, query, signal) as Promise<AsyncIterableIterator<{ Id: string }>>;
  return { host, cursor, controls };
}

test('independent similar providers receive detached metadata and only the viewer identity', async t => {
  const { host, controls } = await installed(t);
  const manager = new SimilarItemsManager({ fileSystem: testFileSystem, extensions: () => host.entries('similar') });
  const item = { Id: 'seed', Type: 'Movie', Name: 'catalog', Path: '/private/movie.mkv', ProviderIds: { Other: '12' }, Tags: ['first'] };
  const user = { Id: 'viewer', Password: 'private', Policy: { IsAdministrator: true } };
  const result = await manager.getSimilarItems({
    item, user, itemType: 'Movie', limit: 3, typeOptions: { SimilarItemProviders: ['External neighbors'] },
    idKey: id => id, presentationKey: row => String(row.Id), presentationKeyKey: key => key,
    resolveRemote: async references => references.map(ref => ({ Id: 'remote', ProviderIds: { External: ref.ProviderId } })),
  });
  assert.deepEqual(result.map(row => row.Id), ['neighbor', 'remote']);
  assert.equal(controls.seen.length, 2);
  for (const request of controls.seen) {
    assert.deepEqual(request.query.user, { Id: 'viewer' });
    assert.ok(!Object.hasOwn(request.item, 'Path'));
    assert.deepEqual(request.item.ProviderIds, item.ProviderIds);
    assert.notEqual(request.item.ProviderIds, item.ProviderIds);
    assert.notEqual(request.item.Tags, item.Tags);
  }
  assert.deepEqual(controls.seen.map(call => call.query.limit), [3, 2]);
  // The explicitly ordered remote source runs first. The local source sees
  // the resolved remote ID even when its own candidate later scores higher.
  assert.deepEqual(controls.seen[1].query.excludeItemIds, ['seed', 'remote']);
  assert.deepEqual(manager.discoverProviders('Series'), []);
});

test('a late local cursor is returned once and never published after disable', { timeout: 30000 }, async t => {
  const { host, cursor, controls } = await installed(t);
  const late = cursor('late');
  const signal = await controls.opened.promise;
  const aborted = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
  const rejection = assert.rejects(late, { name: 'AbortError' });
  const disabled = host.setEnabled('fixture', false);
  try { await aborted; } finally { controls.release.resolve(); }
  await Promise.all([disabled, rejection]);
  assert.deepEqual(controls.closed, ['late']);
  assert.deepEqual(host.entries('similar'), []);
  assert.throws(() => cursor('revoked'), { status: 503 });
});

test('caller cancellation and plugin shutdown release paused and pending local cursors', { timeout: 30000 }, async t => {
  const { host, cursor, controls } = await installed(t);
  const cancelled = new AbortController();
  const paused = await cursor('paused', cancelled.signal);
  assert.equal((await paused.next()).value.Id, 'neighbor');
  cancelled.abort();
  assert.deepEqual(controls.closed, ['paused']);
  await assert.rejects(paused.next(), { name: 'AbortError' });
  await paused.return!();
  assert.throws(() => cursor('cancelled', cancelled.signal), { name: 'AbortError' });
  const pending = await cursor('pending');
  const rejection = assert.rejects(pending.next(), { name: 'AbortError' });
  await host.setEnabled('fixture', false);
  await rejection;
  assert.deepEqual(controls.closed, ['paused', 'pending']);
});

test('a malformed similarity registration fails activation and rolls back earlier providers', async t => {
  const { host, root } = await pluginFixture(t);
  for (const missing of ["kind:'remote'", "kind:'local'", "kind:'other'", "kind:'local',getItems(){},itemTypes:['']"]) {
    const directory = await fixturePackage(root);
    await writeFile(path.join(directory, 'index.js'), `export async function activate(context) {
      await context.register('similar', { name:'Valid',kind:'local',getItems(){return [];} });
      await context.register('similar', { name:'Invalid',${missing} });
    }`);
    await assert.rejects(host.install(directory), /similar/i);
    assert.deepEqual(host.entries('similar'), []);
  }
});
