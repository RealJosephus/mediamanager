import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import type { ArchiveReader, PluginArchiveCapability } from '@mediamanager/plugin-sdk/storage/archives';
import type { PluginCapabilities } from '@mediamanager/plugin-sdk/plugin-context';
import { pluginFixture } from './fixture.ts';

const id = '1'.repeat(32), item = { Id: id, Path: 'Media/Chapter.epub' };

async function consumer(t: import('node:test').TestContext, archives: PluginArchiveCapability) {
  const values: PluginCapabilities[] = [], cleanup: PluginCapabilities[] = [];
  const { host, root } = await pluginFixture(t, { options: { reader: { onOpen: (ctx: PluginCapabilities) => values.push(ctx),
    onCleanup: (ctx: PluginCapabilities) => cleanup.push(ctx) } } });
  const dir = path.join(root, 'reader');
  await mkdir(dir);
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: '@test/reader', version: '0.1.0', type: 'module',
    mediamanager: { id: 'reader', name: 'Archive reader', entry: 'index.js' } }));
  await writeFile(path.join(dir, 'index.js'), [
    'export function activate(context) { context.onReady(value => context.options.onOpen(value)); }',
    'export function clearCache(context, capabilities) { context.options.onCleanup(capabilities); }',
  ].join('\n'));
  await host.connect({ archives });
  await host.install(dir);
  const api = values[0].archives;
  assert.ok(api && Object.isFrozen(api));
  assert.notEqual(api, archives);
  return { host, api, values, cleanup };
}

function reader(close: ArchiveReader['close'], read?: ArchiveReader['read']): ArchiveReader {
  const file = { key: 'Text/p1.xhtml', size: 3 };
  return {
    entries: [file, { key: null, size: 1 }], comment: Buffer.from('archive'), close,
    findEntry(key) { return this.entries.find(row => row.key === key) ?? null; },
    read: read ?? (async (entry, options) => {
      assert.equal(entry, file);
      assert.equal(options?.maxBytes, 3);
      assert.equal(options?.signal?.aborted, false);
      return Buffer.from('abc');
    }),
  };
}

test('the archive SDK keeps entry identity local and revokes readers on close, cancellation and reload', async t => {
  const closed: number[] = [];
  const sources: ArchiveReader[] = [];
  const { host, api, values, cleanup } = await consumer(t, {
    async open(input, options) {
      assert.deepEqual(input, item);
      assert.equal(options?.signal?.aborted, false);
      const ordinal = sources.length;
      assert.equal(options?.zipOnly, ordinal === 0);
      const raw = reader(async () => { closed.push(ordinal); return 0; });
      sources.push(raw);
      return raw;
    },
  });
  const first = await api.open(item, { zipOnly: true });
  const controller = new AbortController();
  const second = await api.open(item, { signal: controller.signal });
  const third = await api.open(item);
  assert.ok(Object.isFrozen(first.entries) && Object.isFrozen(first.entries[0]));
  first.comment.fill(0);
  assert.equal(sources[0].comment.toString(), 'archive');
  assert.equal(first.findEntry(null), first.entries[1]);
  const entry = first.findEntry('Text/p1.xhtml');
  assert.ok(entry);
  assert.equal((await first.read(entry, { maxBytes: 3 })).toString(), 'abc');
  await assert.rejects(second.read(entry), /different reader/);
  await assert.rejects(first.read({ ...entry }), /different reader/);
  await Promise.all([first.close(), first.close()]);
  await assert.rejects(first.read(entry), /closed/);
  controller.abort();
  await assert.rejects(second.read(second.entries[0]), { name: 'AbortError' });
  await second.close();
  assert.deepEqual(closed, [0, 1]);
  await host.clearCache('reader');
  assert.equal(cleanup.length, 1);
  assert.equal('archives' in cleanup[0], false);
  assert.deepEqual(closed, [0, 1, 2]);
  assert.throws(() => third.findEntry(null), { name: 'AbortError' });
  await assert.rejects(api.open(item), { name: 'AbortError' });
  assert.equal(values.length, 2);
  assert.notEqual(values[1].archives, api);
  await third.close();
  assert.deepEqual(closed, [0, 1, 2]);
});

test('plugin shutdown drains active archive reads and closes a late worker before returning', { timeout: 15000 }, async t => {
  const reading = Promise.withResolvers<void>(), opening = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>(), closing = Promise.withResolvers<void>();
  let count = 0, closed = 0;
  const { host, api } = await consumer(t, {
    async open(_item, options) {
      if (++count === 2) {
        opening.resolve();
        const signal = options?.signal;
        assert.ok(signal);
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      }
      return reader(async () => {
        if (++closed === 2) closing.resolve();
        await release.promise;
        return 0;
      }, async (_entry, options) => {
        const signal = options?.signal;
        assert.ok(signal);
        reading.resolve();
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        return Buffer.from('abc');
      });
    },
  });
  const open = await api.open(item);
  const read = assert.rejects(open.read(open.entries[0]), { name: 'AbortError' });
  const late = assert.rejects(api.open(item), { name: 'AbortError' });
  await Promise.all([opening.promise, reading.promise]);
  let done = false;
  const disabled = host.setEnabled('reader', false).then(() => { done = true; });
  try {
    await closing.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(done, false);
  } finally { release.resolve(); }
  await Promise.all([read, late, disabled]);
  assert.equal(closed, 2);
});
