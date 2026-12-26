import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import type { PluginCapabilities } from '@mediamanager/plugin-sdk/plugin-context';
import type { PluginMemberSession } from '@mediamanager/plugin-sdk/metadata/member-links';
import { PostgresLinkedChildrenStore } from '../../src/library/postgres-linked-children.js';
import { memberLinks } from '../../src/plugins/member-links.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { pluginFixture } from './fixture.ts';

export const requiredValidationServices = ['postgres'];
const parentId = '51600000-0000-0000-0000-000000000001';

test('installed metadata packages use bounded indexes and revocable imports without a database handle', { timeout: 90000 }, async t => {
  const values: PluginCapabilities[] = [], cleanup: PluginCapabilities[] = [];
  const stopped = Promise.withResolvers<void>();
  const { host, root } = await pluginFixture(t, { options: { reader: { onOpen: (ctx: PluginCapabilities, signal: AbortSignal) => {
    values.push(ctx);
    signal.addEventListener('abort', () => stopped.resolve(), { once: true });
  },
    onCleanup: (ctx: PluginCapabilities) => cleanup.push(ctx) } } });
  const dir = path.join(root, 'reader');
  await mkdir(dir);
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: '@test/reader', version: '0.1.0', type: 'module',
    mediamanager: { id: 'reader', name: 'Member reader', entry: 'index.js' } }));
  await writeFile(path.join(dir, 'index.js'), [
    'export function activate(context) { context.onReady(value => context.options.onOpen(value, context.signal)); }',
    'export function clearCache(context, capabilities) { context.options.onCleanup(capabilities); }',
  ].join('\n'));
  const database = await createPostgresTestDatabase(null, 'member_capability', { max: 1 });
  const store = new PostgresLinkedChildrenStore({ database });
  await store.initialize();
  t.after(async () => { try { await store.close(); } finally { await dropPostgresTestDatabase(database); } });
  const service = memberLinks(store), opened: PluginMemberSession[] = [];
  let language = 'en', imageReads = 0;
  await host.connect({ memberLinks: service, linkedChildren: store, database, serverVersion: '1.0',
    get configuration() { return { PreferredMetadataLanguage: language }; },
    async imageSize() { imageReads++; return { Width: 1, Height: 2 }; },
  });
  await host.install(dir);
  const api = values[0].memberLinks;
  assert.ok(api && Object.isFrozen(api));
  assert.notEqual(api, service);
  assert.equal('linkedChildren' in values[0], false);
  assert.equal('database' in values[0], false);
  assert.ok(Object.isFrozen(values[0]));
  assert.equal(values[0].configuration?.PreferredMetadataLanguage, 'en');
  const inspect = values[0].imageSize!;
  assert.deepEqual(await inspect(Buffer.from('sample'), 'sample.png'), { Width: 1, Height: 2 });
  const expired: Array<() => Promise<unknown>> = [];
  await api.withSession(async session => {
    opened.push(session);
    assert.ok(Object.isFrozen(session));
    for (const key of ['database', 'store', 'client', 'query', 'discardConnection']) assert.equal(key in session, false);
    await session.withIndex('unique', async index => {
      assert.equal(index.kind, 'unique');
      assert.equal(await index.insert('X'), true);
      assert.equal(await index.insert('x'), true);
      assert.equal(await index.insert('X'), false);
      await index.clear();
      assert.equal(await index.insert('X'), true);
      expired.push(() => index.clear());
    });
    await assert.rejects(expired[0](), /index is closed/);
    const writer = await session.createWriter(parentId);
    await session.withIndex('ordered', async index => {
      assert.equal(index.kind, 'ordered');
      for (let i = 258; i >= 0; i--) await index.put(i, String(i));
      await index.put(10, 'replacement');
      await index.put(10);
      await index.put(259);
      for await (const value of index.values()) await writer.append({ Type: 0, Path: value });
    });
    const relation = await writer.finish();
    try {
      assert.ok(relation && typeof relation === 'object' && !('store' in relation));
      assert.equal(writer.count, 260n);
      const sizes = [], paths = [];
      for await (const page of session.pages(relation)) {
        sizes.push(page.length); paths.push(...page.map(row => row.Path));
      }
      assert.deepEqual(sizes, [128, 128, 4]);
      assert.equal(paths[0], '0');
      assert.equal(paths[10], 'replacement');
      assert.equal(paths[258], '258');
      assert.equal(paths[259], null);
      // The session must take back a reader stopped in the middle of a page.
      await session.pages(relation)[Symbol.asyncIterator]().next();
    } finally { await session.release(relation); }
    const unfinished = await session.createWriter(parentId);
    await unfinished.append({ Type: 'Manual', Path: 'never published' });
    expired.push(() => unfinished.finish());
  });
  await assert.rejects(expired[1](), /session is closed/);
  await assert.rejects(opened[0].createWriter(parentId), /session is closed/);
  await store.withSession(async session => {
    const sets = await session.client.query(`SELECT count(*) AS count FROM ${store.sets}`);
    assert.equal(Number(sets.rows[0].count), 0);
    const left = await session.client.query(`SELECT relname FROM pg_class WHERE relnamespace=pg_my_temp_schema()
      AND (relname LIKE 'mm_link_input_%' OR relname LIKE 'playlist_parse_%')`);
    assert.deepEqual(left.rows, []);
  });
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const pending = api.withSession(async session => {
    const writer = await session.createWriter(parentId);
    started.resolve();
    await finish.promise;
    await writer.append({ Type: 'Manual', Path: 'cancelled' });
  });
  await started.promise;
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  const draining = host.clearCache('reader');
  await stopped.promise;
  finish.resolve();
  await Promise.all([draining, rejected]);
  assert.equal('memberLinks' in cleanup[0], false);
  assert.equal('imageSize' in cleanup[0], false);
  assert.equal('database' in cleanup[0], false);
  assert.equal('linkedChildren' in cleanup[0], false);
  assert.equal(cleanup[0].serverVersion, '1.0');
  assert.ok(Object.isFrozen(cleanup[0]));
  language = 'fr';
  assert.equal(cleanup[0].configuration?.PreferredMetadataLanguage, 'fr');
  assert.equal(values[1].configuration?.PreferredMetadataLanguage, 'fr');
  await assert.rejects(inspect(Buffer.from('expired'), 'sample.png'), { name: 'AbortError' });
  assert.equal(imageReads, 1);
  assert.notEqual(values[1].imageSize, inspect);
  await assert.rejects(api.withSession(() => {}), { name: 'AbortError' });
  await assert.rejects(api.flushReleases(), { name: 'AbortError' });
  assert.notEqual(values[1].memberLinks, api);
  await values[1].memberLinks!.withSession(session => session.flushReleases());
});
