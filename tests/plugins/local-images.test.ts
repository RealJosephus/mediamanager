import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { scanLocalImages, hostedLocalImageProvider } from '../../src/metadata/local-images.js';
import { fixturePackage, pluginFixture, readPluginEntry } from './fixture.ts';
import type { ImageControls } from './fixtures/local-images.mts';

const item = { Id: '7c999c3f603c4611aab8f8357b4a75fa', Type: 'Movie', Path: '/films/story.mkv',
  IsFileProtocol: true, SupportsLocalMetadata: true };
const directories: Record<string, string[]> = {
  '/films': ['story.mkv', 'story.nfo', 'custom/', 'story-poster.jpg', 'story-poster.png', 'extrafanart/', 'metadata/', 'story-thumb.jpg', 'story.jpg'],
  '/films/custom': ['front.jpg', 'nested/'],
  '/films/extrafanart': ['snow.jpg', 'sky.webp'],
  '/films/metadata': ['story-thumb.png', 'story.jpg', 'bonus.png'],
  '/series': ['season-specials-poster.jpg', 'season02-poster.jpg', 'season02-banner.jpg'],
  ['/state/library/7c/' + item.Id]: ['folder.png', 'banner.png'],
};
const imageAssets = {
  async list(folder: string) {
    assert.ok(Object.hasOwn(directories, folder), folder);
    return directories[folder].map(label => {
      const name = label.replace(/\/$/u, '');
      const kind = label === name ? 'file' as const : 'directory' as const;
      return { name, kind, size: name === 'story.jpg' ? 0n : 19n, Path: path.posix.join(folder, name), version: 'private' };
    });
  },
};

test('local image discovery is installed, removed and replaced independently of validation and metadata readers', async t => {
  const { host } = await pluginFixture(t);
  const discover = async (input: Partial<typeof item> & { IndexNumber?: number; LocationType?: string }) => {
    const images = await scanLocalImages({ item: { ...item, ...input }, imageAssets,
      series: { Path: '/series' }, metadataPath: '/state', saveLocalMetadataEnabled: true }, host.entries('localImage'));
    return images.map(file => [file.Type, file.name]);
  };
  assert.deepEqual(await discover({}), []);
  await host.install(path.resolve('plugins/local-images'));
  const [original] = host.entries('localImage');
  assert.ok(original);
  assert.deepEqual(await discover({ Type: 'Episode' }), [
    ['Primary', 'story-thumb.jpg'], ['Primary', 'story.jpg'], ['Primary', 'story-thumb.png'], ['Primary', 'story.jpg'],
  ]);
  assert.deepEqual(await discover({ Type: 'Season', IndexNumber: 2, IsFileProtocol: false, LocationType: 'Virtual' }),
    [['Primary', 'season02-poster.jpg'], ['Banner', 'season02-banner.jpg']]);
  assert.deepEqual(await discover({ Type: 'Season', IndexNumber: 0, IsFileProtocol: false, LocationType: 'Virtual' }),
    [['Primary', 'season-specials-poster.jpg']]);
  assert.deepEqual(await discover({ Type: 'Audio' }), [['Primary', 'folder.png']]);
  const movie = await discover({});
  assert.deepEqual(movie, [['Primary', 'story-poster.png'], ['Thumb', 'story-thumb.jpg'], ['Backdrop', 'snow.jpg'], ['Backdrop', 'sky.webp']]);
  await host.setEnabled('local-images', false);
  assert.deepEqual(await discover({}), []);
  await assert.rejects(original.discover({ item, imageAssets }), { name: 'AbortError' });
  await host.setEnabled('local-images', true);
  assert.deepEqual(await discover({}), movie);
  await host.uninstall('local-images');
  assert.deepEqual(await discover({}), []);
});

test('a provider can select only files from this discovery and retirement drains pending work', { timeout: 30000 }, async t => {
  const controls: ImageControls = { opened: Promise.withResolvers(), release: Promise.withResolvers() };
  const { root, host } = await pluginFixture(t, { options: { fixture: controls } });
  t.after(() => controls.release.resolve());
  const source = await fixturePackage(root);
  await writeFile(path.join(source, 'index.js'), await readPluginEntry(new URL('./fixtures/local-images.mts', import.meta.url)));
  await host.install(path.resolve('plugins/local-images'));
  await host.install(source);
  const discover = (Name: string) => scanLocalImages({ item: { ...item, Name }, imageAssets }, host.entries('localImage'));
  const movie = await discover('Ready');
  assert.deepEqual(movie.slice(0, 2).map(candidate => candidate.Path), ['/films/custom/front.jpg', '/films/story-poster.png']);
  const { last, entry } = controls;
  assert.ok(last && entry);
  assert.ok(Object.isFrozen(last) && Object.isFrozen(last.item) && Object.isFrozen(entry));
  assert.ok(!('Path' in last.item) && !('Path' in entry) && !('version' in entry));
  await assert.rejects(last.list('media'), { name: 'AbortError' });
  for (const reason of ['Invented', 'Reused', 'Directory', 'Unknown', 'Chapter']) {
    await assert.rejects(discover(reason), /observed file and a valid image type/u);
  }
  await assert.rejects(discover('Nested'), /observed child directory/u);
  const pending = assert.rejects(discover('Pending'), { name: 'AbortError' });
  const signal = await controls.opened.promise;
  const aborted = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  let closed = false;
  const disable = host.setEnabled('fixture', false).then(() => { closed = true; });
  try { await aborted; assert.equal(closed, false); } finally { controls.release.resolve(); }
  await Promise.all([pending, disable]);
  assert.deepEqual((await discover('Ready')).map(file => file.Path), movie.slice(1).map(file => file.Path));
  const wrap = (extension: object) => hostedLocalImageProvider(extension, new AbortController().signal, () => true, work => work);
  assert.throws(() => wrap({ discover() {}, priority: 1.5 }), /priority/u);
  assert.throws(() => wrap({}), /discover/u);
});
