import { fixtureField } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pluginFixture } from './fixture.ts';
import { validateLiveTvExtension } from '../../src/plugins/live-tv-contract.js';
import { channelImages } from '../../src/plugins/channel-images.js';
import type { createChannelDynamicImagePlugin } from '../../plugins/channel-images/index.js';

test('the installed channel image provider protects the channel inventory and cancels outstanding reads on disable', { timeout: 30000 }, async t => {
  const { host } = await pluginFixture(t);
  const started = Promise.withResolvers<void>();
  const item = { Id: '1'.repeat(32), Name: 'Feed', ChannelId: '2'.repeat(32), ImageInfos: [{ Type: 'Primary' }], Internal: 'not forwarded' };
  let queries = 0;
  const images = channelImages({ async getMetadataProvider(channel) {
    assert.deepEqual(channel, { Id: item.Id, Name: item.Name, ChannelId: item.ChannelId });
    queries++;
    return testDouble<import('../../src/plugins/live-tv-contract.js').ChannelProvider>({
      getSupportedChannelImages: () => ['Primary', 'Backdrop'],
      async getChannelImage(type: string | number | undefined, options?: { signal?: AbortSignal }) {
        const signal = options?.signal;
        assert.ok(signal);
        assert.deepEqual(Object.keys(options!), ['signal']);
        if (type === 'Primary') return { bytes: Uint8Array.of(7, 8), mimeType: 'image/png' };
        started.resolve();
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        return null;
      },
    });
  } });
  await host.connect({ metadata: {}, channelImages: images });
  await host.install(path.resolve('plugins/channel-images'));
  const entry = host.entries('metadata').find(plugin => plugin.id === 'channel-images');
  assert.ok(entry);
  const [provider] = (entry as ReturnType<typeof createChannelDynamicImagePlugin>).providers;
  assert.deepEqual(await provider.imageTypesFor(item), ['Primary', 'Backdrop']);
  assert.equal(await provider.hasChanged(item), true);
  assert.equal(await provider.hasChanged(item, { images: [...item.ImageInfos, { Type: 'Backdrop' }] }), false);
  assert.deepEqual(await provider.getImage(item, { type: 'Primary', internal: 'not forwarded' }),
    { bytes: Uint8Array.of(7, 8), mimeType: 'image/png' });
  const pending = assert.rejects(provider.getImage(item, { type: 'Backdrop' }), { name: 'AbortError' });
  await started.promise;
  await host.setEnabled('channel-images', false);
  await pending;
  assert.equal(host.entries('metadata').length, 0);
  // Already running reads are aborted. A call through a retired extension
  // must be refused synchronously before any new provider work starts.
  assert.throws(() => provider.imageTypesFor(item), { status: 503 });
  assert.equal(queries, 5);
  await host.setEnabled('channel-images', true);
  const replacement = host.entries('metadata').find(plugin => plugin.id === 'channel-images');
  assert.ok(replacement && replacement !== entry);
  const [active] = (replacement as ReturnType<typeof createChannelDynamicImagePlugin>).providers;
  assert.deepEqual(await active.imageTypesFor(item), ['Primary', 'Backdrop']);
  assert.throws(() => provider.imageTypesFor(item), { status: 503 });
  assert.equal(queries, 6);
});

test('channel marker declarations and optional methods cross the actual SDK host with owned cancellation', { timeout: 30000 }, async t => {
  const calls: Array<{ method: string; args: [unknown, { signal: AbortSignal }] }> = [], entered = Promise.withResolvers<void>(), completed = Promise.withResolvers<void>();
  const fixture = await pluginFixture(t, { options: { 'channel-markers': { invoke: async (method: string, args: [unknown, { signal: AbortSignal }]) => {
    calls.push({ method, args });
    if (method === 'getLatestMedia' && fixtureField(args[0], 'held')) {
      entered.resolve(); const signal = args[1].signal;
      await new Promise<void>(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', () => resolve(), { once: true }); });
      completed.resolve(); signal.throwIfAborted();
    }
    return method === 'canDelete' ? true : method === 'getLatestMedia' ? [] : undefined;
  } } } });
  const source = path.join(fixture.root, 'source'); await mkdir(source);
  await writeFile(path.join(source, 'package.json'), JSON.stringify({ name: '@fixture/channel-markers', version: '0.1.0', type: 'module',
    mediamanager: { id: 'channel-markers', name: 'Channel markers', entry: 'index.js' } }));
  await writeFile(path.join(source, 'index.js'), `export async function activate(context){await context.register('channel',{
    type:'markers',name:'Markers',attributes:['rEcOrDiNgS'],disableMediaSourceDisplay:true,
    getChannelFeatures:()=>({}),isEnabledFor:()=>true,getChannelItems:()=>({Items:[]}),getChannelImage:()=>null,getSupportedChannelImages:()=>[],
    getLatestMedia:(...args)=>context.options.invoke('getLatestMedia',args),
    canDelete:(...args)=>context.options.invoke('canDelete',args),deleteItem:(...args)=>context.options.invoke('deleteItem',args)});}`);
  await fixture.host.install(source);
  const extension = fixture.host.entries('channel')[0], caller = new AbortController();
  assert.deepEqual(extension.attributes, ['rEcOrDiNgS']); assert.equal(extension.disableMediaSourceDisplay, true);
  assert.deepEqual(await extension.getLatestMedia!({ userId: 'original' }, { signal: caller.signal }), []);
  assert.equal(await extension.canDelete!(testDouble<import('../../src/library/native-item-entity-contracts.js').NativeItemEntity>({ ExternalId: 'native' }), { signal: caller.signal }), true);
  await extension.deleteItem!('native', { signal: caller.signal });
  assert.deepEqual(calls.map(value => value.method), ['getLatestMedia', 'canDelete', 'deleteItem']);
  assert.ok(calls.every(value => value.args[1].signal instanceof AbortSignal && value.args[1].signal !== caller.signal));
  const pending = extension.getLatestMedia!({ held: true }); const rejected = assert.rejects(pending, { name: 'AbortError' });
  await entered.promise; const closing = fixture.host.close(); await completed.promise; await rejected; await closing;
  assert.equal(fixture.host.entries('channel').length, 0);
  assert.throws(() => extension.canDelete!(testDouble<import('../../src/library/native-item-entity-contracts.js').NativeItemEntity>({})), { status: 503 });
});

test('channel deletion pairs and synchronous marker metadata are validated before registration', () => {
  const baseline = { type: 'baseline', name: 'Baseline', getChannelFeatures() {}, isEnabledFor() {}, getChannelItems() {}, getChannelImage() {}, getSupportedChannelImages() {} };
  for (const extra of [{ canDelete() {} }, { deleteItem() {} }, { attributes: null }, { attributes: [3] }, { disableMediaSourceDisplay: 'true' }]) {
    assert.throws(() => validateLiveTvExtension('channel', { ...baseline, ...extra }), TypeError);
  }
  assert.doesNotThrow(() => validateLiveTvExtension('channel', { ...baseline, disableMediaSourceDisplay: false, attributes: [], canDelete() {}, deleteItem() {} }));
});
