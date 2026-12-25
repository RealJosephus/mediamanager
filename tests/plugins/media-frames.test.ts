import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import type { PluginCapabilities } from '@mediamanager/plugin-sdk/plugin-context';
import type { PluginFrameRequest, PluginMediaFramesCapability } from '@mediamanager/plugin-sdk/metadata/frames';
import type { MetadataExtension } from '@mediamanager/plugin-sdk/metadata/contract';
import { mediaFrames } from '../../src/plugins/media-frames.js';
import { testDouble } from '../helpers/test-double.ts';
import { pluginFixture } from './fixture.ts';

const id = 'a'.repeat(32);
const url = 'http://127.0.0.1:8000/' + 'b'.repeat(64);

function services(lease: Parameters<typeof mediaFrames>[0]['probe']['bridge']['lease']) {
  return mediaFrames({
    playback: {
      library: { getMediaSources(itemId) { return [
        { Id: 'd'.repeat(32), Protocol: 'File', Path: '/other/version' },
        { Id: itemId, Protocol: itemId === id ? 'File' : 'Http', Path: '/physical/main', Container: 'mkv',
          MediaStreams: [{ Type: 'Audio', Index: 0 }, { Type: 'Video', Index: 1 }, { Type: 'EmbeddedImage', Index: 2 },
            { Type: 'EmbeddedImage', IsExternal: true, Path: '/physical/external.jpg', Index: 3 }],
          MediaAttachments: [{ Index: 4, FileName: 'poster.png', MimeType: 'image/png' }] },
      ]; } },
      accessPath(item) {
        assert.deepEqual(item, { Id: id, Path: '/physical/main' });
        return '/vfs/item';
      },
    },
    probe: { bridge: { lease }, mediaEncoder: testDouble<Parameters<typeof mediaFrames>[0]['probe']['mediaEncoder']>({ ready: false }) },
    getConfiguration: () => ({ ImageExtractionTimeoutMs: 30000 }),
  });
}

test('frame sources only bind their own version and validate every selection before resolving a lease', async () => {
  let opened = 0, released = 0;
  const frames = services(async (file, options) => {
    assert.equal(file, '/vfs/item');
    assert.equal(options?.expiresInMs, 120000);
    opened++;
    return { url, expiresAt: null, consistency: 'unversioned', async release() { released++; } };
  });
  assert.equal(await frames.open('c'.repeat(32)), undefined);
  const input = await frames.open(id);
  assert.ok(input && Object.isFrozen(input) && Object.isFrozen(input.MediaStreams));
  assert.equal('Path' in input, false);
  assert.equal('Path' in input.MediaStreams![3]!, false);
  assert.deepEqual(input.MediaAttachments, [{ ordinal: 0, FileName: 'poster.png', MimeType: 'image/png' }]);
  const invalid: PluginFrameRequest[] = [{ kind: 'video', ordinal: 0, offset: 1n }, { kind: 'video', ordinal: 1, offset: -1n },
    { kind: 'image', ordinal: 1 }, { kind: 'image', ordinal: 3 }, { kind: 'attachment', ordinal: 4 }, { kind: 'attachment', ordinal: 0.5 }];
  for (const request of invalid) await assert.rejects(input.extract(request), /Invalid|Unknown/);
  assert.equal(opened, 0);
  const valid: PluginFrameRequest[] = [{ kind: 'video', ordinal: 1, offset: 0n },
    { kind: 'image', ordinal: 2 }, { kind: 'attachment', ordinal: 0, format: 'png' }];
  for (const request of valid) await assert.rejects(input.extract(request), { code: 'unavailable' });
  assert.equal(opened, 3);
  assert.equal(released, 3);
});

test('disable revokes retained SDK frame handles and drains late lease cleanup before returning', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(), closing = Promise.withResolvers<void>();
  let released = 0, opened = 0;
  const frames = services(async (file, options) => {
    assert.equal(file, '/vfs/item');
    opened++;
    const signal = options?.signal;
    assert.ok(signal);
    started.resolve();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return { url, expiresAt: null, consistency: 'unversioned', async release() {
      closing.resolve();
      await finish.promise;
      released++;
    } };
  });
  const captured: PluginCapabilities[] = [];
  let language = 'ja';
  const { root, host } = await pluginFixture(t, { options: { consumer: {
    observe: (capabilities: PluginCapabilities) => captured.push(capabilities),
  } } });
  const pkg = path.join(root, 'consumer');
  await mkdir(pkg);
  await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@test/consumer', version: '1.0.0', type: 'module',
    mediamanager: { id: 'consumer', name: 'Consumer', entry: 'index.js' } }));
  await writeFile(path.join(pkg, 'index.js'), 'export function activate(context) { context.onReady(value => context.options.observe(value)); }');
  await host.install(pkg);
  await host.connect({ mediaFrames: frames, get configuration() { return { PreferredMetadataLanguage: language }; } });
  const consumer = captured[0];
  const api = consumer.mediaFrames;
  assert.ok(api && Object.isFrozen(api));
  assert.notEqual(api, frames);
  language = 'zh';
  assert.equal(consumer.configuration?.PreferredMetadataLanguage, 'zh');
  const input = await api.open(id);
  assert.ok(input);
  const request = { kind: 'image', ordinal: 2 } as const;
  const aborted = assert.rejects(input.extract(request), { name: 'AbortError' });
  await started.promise;
  let completed = false;
  const disabled = host.setEnabled('consumer', false).then(() => { completed = true; });
  try {
    await closing.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(completed, false);
  } finally { finish.resolve(); }
  await Promise.all([aborted, disabled]);
  assert.equal(released, 1);
  await assert.rejects(input.extract(request), { name: 'AbortError' });
  await assert.rejects(api.open(id), { name: 'AbortError' });
  await host.setEnabled('consumer', true);
  assert.ok(await captured[1].mediaFrames?.open(id));
  await assert.rejects(input.extract(request), { name: 'AbortError' });
  assert.equal(opened, 1);
});

test('a provider receives a revocable in-memory image size reader without access to the image processor', async t => {
  const captured: PluginCapabilities[] = [], started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const { root, host } = await pluginFixture(t, { options: { consumer: {
    observe: (capabilities: PluginCapabilities) => captured.push(capabilities),
  } } });
  const pkg = path.join(root, 'consumer');
  await mkdir(pkg);
  await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@test/sizes', version: '1.0.0', type: 'module',
    mediamanager: { id: 'consumer', name: 'Image inspector', entry: 'index.js' } }));
  await writeFile(path.join(pkg, 'index.js'), 'export function activate(context) { context.onReady(value => context.options.observe(value)); }');
  await host.install(pkg);
  let count = 0;
  const cancelled = Promise.withResolvers<void>();
  await host.connect({ imageProcessor: { internal: true }, async imageSize(input: Buffer, hint: string, signal: AbortSignal) {
    assert.equal(hint, 'sample.png');
    assert.equal(input.toString(), 'bytes');
    if (++count === 1) {
      signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
      started.resolve();
      await finish.promise;
    }
    return { Width: 17, Height: 25 };
  } });
  const imageSize = captured[0].imageSize;
  assert.ok(imageSize);
  assert.ok(!('imageProcessor' in captured[0]));
  const rejected = assert.rejects(imageSize(Buffer.from('bytes'), 'sample.png'), { name: 'AbortError' });
  await started.promise;
  let stopped = false;
  const disabled = host.setEnabled('consumer', false).then(() => { stopped = true; });
  try {
    await cancelled.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
  } finally { finish.resolve(); }
  await Promise.all([disabled, rejected]);
  await host.setEnabled('consumer', true);
  await assert.rejects(imageSize(Buffer.alloc(0), 'stale'), { name: 'AbortError' });
  assert.deepEqual(await captured[1].imageSize?.(Buffer.from('bytes'), 'sample.png'), { Width: 17, Height: 25 });
  assert.equal(count, 2);
});

test('disabling an artwork package revokes the album selection and folder operations it retained', async t => {
  const captured: PluginCapabilities[] = [];
  const { root, host } = await pluginFixture(t, { options: { consumer: {
    observe: (capabilities: PluginCapabilities) => captured.push(capabilities),
  } } });
  const pkg = path.join(root, 'consumer');
  await mkdir(pkg);
  await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@test/artwork', version: '1.0.0', type: 'module',
    mediamanager: { id: 'consumer', name: 'Artwork', entry: 'index.js' } }));
  await writeFile(path.join(pkg, 'index.js'), 'export function activate(context) { context.onReady(value => context.options.observe(value)); }');
  let copies = 0, queries = 0;
  await host.install(pkg);
  await host.connect({
    albumArtwork: { async select() { return { path: '/photo.png', async copyToPrimary() { copies++; } }; } },
    folderArtwork: { async hasCandidates() { queries++; return true; } },
  });
  const { albumArtwork, folderArtwork } = captured[0];
  const item = { Id: id, Type: 'PhotoAlbum' }, folder = { Id: id, Type: 'CollectionFolder' };
  assert.ok(albumArtwork && folderArtwork);
  const selected = await albumArtwork.select(item, {});
  assert.ok(selected && Object.isFrozen(selected));
  await selected.copyToPrimary();
  assert.equal(await folderArtwork.hasCandidates(folder), true);
  await host.setEnabled('consumer', false);
  await host.setEnabled('consumer', true);
  await assert.rejects(selected.copyToPrimary(), { name: 'AbortError' });
  await assert.rejects(albumArtwork.select(item, {}), { name: 'AbortError' });
  await assert.rejects(folderArtwork.hasCandidates(folder), { name: 'AbortError' });
  assert.equal(copies, 1);
  assert.equal(queries, 1);
});

test('the media image package installs on an empty host and owns only its extracted audio artwork', async t => {
  const cachePath = path.resolve('controlled-cache');
  const { host } = await pluginFixture(t, { cachePath });
  const removed: string[] = [];
  const mediaFrames: PluginMediaFramesCapability = { async open() { return undefined; } };
  await host.connect({ metadata: {}, mediaFrames, fileSystem: { async rm(target: string, options: unknown) {
    removed.push(target);
    assert.deepEqual(options, { recursive: true, force: true });
  } } });
  const entries = (): readonly MetadataExtension[] => host.entries('metadata');
  assert.equal(entries().length, 0);
  await host.install(path.resolve('plugins/media-images'));
  const [images] = entries();
  assert.equal(images.id, 'media-images');
  assert.deepEqual(images.providers.map(provider => [provider.id, provider.defaultEnabledFor?.(provider.itemTypes[0], 'image')]), [
    ['audio-image-extractor', true], ['embedded-video-image-extractor', false], ['screen-grabber', true],
  ]);
  await host.clearCache(images.id);
  assert.deepEqual(removed, [path.join(cachePath, 'extracted-audio-images')]);
  assert.equal(entries().length, 1);
  await host.uninstall(images.id);
  assert.equal(entries().length, 0);
});
