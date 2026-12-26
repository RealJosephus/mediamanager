import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import type { PluginCapabilities } from '@mediamanager/plugin-sdk/plugin-context';
import { pluginFixture } from './fixture.ts';

test('installed segment providers cannot publish or analyze through a retired activation', { timeout: 30000 }, async t => {
  const values: PluginCapabilities[] = [], cleanup: PluginCapabilities[] = [];
  const { host, root } = await pluginFixture(t, { options: { cues: {
    ready: (api: PluginCapabilities) => values.push(api), maintenance: (api: PluginCapabilities) => cleanup.push(api),
  } } });
  const dir = path.join(root, 'cues');
  await mkdir(dir);
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: '@test/cues', version: '1.0.0', type: 'module',
    mediamanager: { id: 'cues', name: 'Audio cues', entry: 'index.js' } }));
  await writeFile(path.join(dir, 'index.js'), [
    'export function activate(context) { context.onReady(async api => {',
    '  await context.register("mediaSegment", { name: "Audio cues" });',
    '  context.options.ready(api);',
    '}); }',
    'export function clearCache(context, api) { context.options.maintenance(api); }',
  ].join('\n'));
  const started = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
  const writes: unknown[] = [];
  let reads = 0;
  await host.connect({
    mediaSegments: {
      async heldTypes(...args: unknown[]) {
        assert.equal(args.length, 2);
        assert.ok(args[1] instanceof AbortSignal);
        reads++;
        return new Set([5]);
      },
      async saveMissing(item: unknown, name: string, rows: unknown[], signal: AbortSignal) {
        signal.throwIfAborted();
        writes.push({ item, name, rows });
      },
    },
    mediaAnalysis: {
      async readFingerprint(_item: unknown, _start: number, _duration: number, signal: AbortSignal) {
        reads++;
        signal.addEventListener('abort', () => aborted.resolve(), { once: true });
        started.resolve();
        await released.promise;
        return [1];
      },
    },
  });
  assert.equal((await host.install(dir)).status, 'active');
  const first = values[0];
  const api = first.mediaSegments!, fingerprint = first.mediaAnalysis!.readFingerprint!;
  assert.ok(Object.isFrozen(api) && Object.isFrozen(first.mediaAnalysis));
  const { saveMissing, heldTypes } = api;
  const item = { Id: 'one', Type: 'Audio', Path: 'one.flac', RunTimeTicks: 10n, DateModified: null };
  const cues = [{ Id: 'cue', Type: 5, StartTicks: 0n, EndTicks: 5n }];
  const expected = structuredClone({ item, name: 'Audio cues', rows: cues });
  const write = saveMissing(item, 'Audio cues', cues);
  item.Path = 'two.flac';
  cues[0].EndTicks = 9n;
  await write;
  assert.deepEqual(writes, [expected]);
  assert.deepEqual(await Reflect.apply(heldTypes, null, ['one', undefined, {}, []]), new Set([5]));
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(heldTypes('one', cancelled.signal), { name: 'AbortError' });
  assert.equal(reads, 1);
  const caller = new AbortController();
  const reading = assert.rejects(fingerprint(item, 0, 1, caller.signal), { name: 'AbortError' });
  await started.promise;
  let cleared = false;
  const clearing = host.clearCache('cues').then(() => { cleared = true; });
  try {
    await aborted.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(cleared, false);
    assert.equal(caller.signal.aborted, false);
    assert.equal(host.entries('mediaSegment').length, 0);
    await assert.rejects(saveMissing(item, 'Audio cues', cues), { name: 'AbortError' });
  } finally { released.resolve(); }
  await Promise.all([clearing, reading]);
  assert.equal(cleanup.length, 1);
  assert.equal('mediaSegments' in cleanup[0], false);
  assert.equal('mediaAnalysis' in cleanup[0], false);
  assert.equal(values.length, 2);
  assert.equal(host.entries('mediaSegment').length, 1);
  await assert.rejects(heldTypes('one'), { name: 'AbortError' });
  await assert.rejects(fingerprint(item, 0, 1), { name: 'AbortError' });
  assert.equal(reads, 2);
  assert.deepEqual(writes, [expected]);
  await values[1].mediaSegments!.saveMissing(item, 'Audio cues', cues);
  assert.equal(writes.length, 2);
  await host.setEnabled('cues', false);
  await assert.rejects(values[1].mediaSegments!.saveMissing(item, 'Audio cues', cues), { name: 'AbortError' });
  assert.equal(writes.length, 2);
});
