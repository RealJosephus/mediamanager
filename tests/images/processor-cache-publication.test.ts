import type { StorageWriteResult } from '../../src/storage/contracts.js';
import type { FileWriteOptions } from '../../src/storage/files.js';

import type { PathLike } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { LocalAdapter } from '../../plugins/local/adapter.js';
import { testFileSystem } from '../storage/plugin-files.ts';
import { ImageProcessor, type ProcessImageOptions } from '../../src/images/processor.js';
import { MetadataImageAssets } from '../../src/metadata/image-assets.js';

type CacheWriter = (name: string, bytes: Uint8Array, options?: FileWriteOptions) => Promise<void | StorageWriteResult>;

async function setup(t: import('node:test').TestContext, writeCache: CacheWriter) {
  const cachePath = await mkdtemp(path.join(tmpdir(), 'mm-resize-'));
  let originalReads = 0;
  const fileSystem: NonNullable<NonNullable<ConstructorParameters<typeof ImageProcessor>[0]>['fileSystem']> = {
    mkdir: testFileSystem.mkdir.bind(testFileSystem),
    readFile: testFileSystem.readFile.bind(testFileSystem),
    stat: testFileSystem.stat.bind(testFileSystem),
    async writeFile(name, bytes, options) {
      assert.ok(bytes instanceof Uint8Array && typeof options !== 'string', 'The renderer writes encoded cache bytes.');
      await writeCache(name, bytes, options);
    },
  };
  const processor = new ImageProcessor({ cachePath, fileSystem, parallelLimit: 2 });
  t.after(async () => { await processor.close(); await rm(cachePath, { recursive: true, force: true }); });
  const source = fileURLToPath(new URL('./fixtures/processor/grid.png', import.meta.url));
  const assets = new MetadataImageAssets({ fileSystem: testFileSystem, metadataPath: path.dirname(source) });
  const options: ProcessImageOptions = {
    image: { Path: source, DateModified: '2024-01-01T00:00:00Z', Width: 20, Height: 12 },
    assets: { stat: (...args: Parameters<typeof assets.stat>) => assets.stat(...args), read: (name: PathLike | FileHandle) => { originalReads++; return readFile(name); } }, Width: 8, SupportedOutputFormats: ['Png']
  };
  return { resize: (overrides?: Partial<ProcessImageOptions>) => processor.process({ ...options, ...overrides }), reads: () => originalReads };
}

test('equivalent resize controls use one rendered cache entry', async t => {
  const { resize, reads } = await setup(t, (...args: Parameters<typeof testFileSystem.writeFile>) => testFileSystem.writeFile(...args));
  const first = await resize({ Quality: 100 });
  const duplicate = await resize({ Quality: 150, Height: 0, MaxHeight: 0, FillWidth: 0, Blur: 0 });
  const equivalent = await resize({ Width: undefined, Height: 5 });
  const clamped = await resize({ Width: undefined, MaxWidth: 8 });
  assert.equal(first.original, false);
  assert.equal(duplicate.path, first.path);
  assert.deepEqual(duplicate.bytes, first.bytes);
  assert.equal(equivalent.path, first.path);
  assert.equal(clamped.path, first.path);
  assert.equal(reads(), 1);

  const progress = await resize({ PercentPlayed: 50 });
  assert.notEqual(progress.path, first.path);
  assert.equal((await resize({ PercentPlayed: 51 })).path, progress.path);
  assert.notEqual((await resize({ PercentPlayed: 80 })).path, progress.path);
  assert.equal(reads(), 3);
});

test('equivalent foreground controls add only one encoded file to disk', async t => {
  const { resize, reads } = await setup(t, (...args: Parameters<typeof testFileSystem.writeFile>) => testFileSystem.writeFile(...args));
  const original = await resize();
  const foreground = await resize({ ForegroundLayer: '0.4' });
  assert.notDeepEqual(foreground.bytes, original.bytes);
  const directory = path.dirname(path.dirname(original.path!));
  const totalCacheBytes = async () => {
    const files = (await readdir(directory, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
    const sizes = await Promise.all(files.map(entry => stat(path.join(entry.parentPath, entry.name)).then(info => info.size)));
    return { files: sizes.length, bytes: sizes.reduce((total, size) => total + size, 0) };
  };
  const initial = await totalCacheBytes();
  assert.deepEqual(initial, { files: 2, bytes: original.bytes!.length + foreground.bytes!.length });
  for (const opacity of ['0.40', '0.400', ' 0.4 ', '4e-1', '0.399']) {
    const resized = await resize({ ForegroundLayer: opacity });
    assert.equal(resized.path, foreground.path);
    assert.deepEqual(resized.bytes, foreground.bytes);
  }
  assert.equal((await resize({ ForegroundLayer: ' ', BackgroundColor: ' ' })).path, original.path);
  assert.equal(reads(), 2);
  assert.deepEqual(await totalCacheBytes(), initial);
  t.diagnostic(JSON.stringify(initial));
});

test('an interrupted cache writer cannot expose its prefix or remove a concurrent publication', async t => {
  const paused = Promise.withResolvers<string>(), resume = Promise.withResolvers<void>();
  let writes = 0;
  const { resize, reads } = await setup(t, async (name, bytes, options) => {
    if (++writes > 1) {
      // Each local adapter serializes mutations. A second adapter models an
      // independent publisher with access to the same cache directory.
      const publisher = await LocalAdapter.open({ root: path.dirname(name), writable: true });
      try { return await publisher.write('/' + path.basename(name), bytes, options); }
      finally { await publisher.close(); }
    }
    async function* interruptedWrite() {
      yield bytes.subarray(0, 8);
      paused.resolve(name);
      await resume.promise;
      throw Object.assign(new Error('Test cache device ran out of space'), { code: 'ENOSPC' });
    }
    return testFileSystem.writeFile(name, interruptedWrite(), { ...options, size: BigInt(bytes.length) });
  });
  const first = resize();
  let winner: Awaited<ReturnType<typeof resize>>;
  try {
    const cache = await Promise.race([paused.promise, first.then(() => { throw new Error('Writer never paused'); })]);
    await assert.rejects(stat(cache), { code: 'ENOENT' });
    winner = await resize();
    assert.equal(winner.original, false);
  } finally { resume.resolve(); }
  const uncached = await first;
  assert.equal(uncached.original, false);
  assert.equal(uncached.path, undefined);
  assert.deepEqual(uncached.bytes, winner.bytes);
  const next = await resize();
  assert.deepEqual(next.bytes, winner.bytes);
  assert.equal((await sharp(next.bytes).raw().toBuffer({ resolveWithObject: true })).info.width, 8);
  assert.equal(reads(), 2);
  assert.deepEqual(await readdir(path.dirname(next.path!)), [path.basename(next.path!)]);
});

test('a resize skips cache publication when the source changes while being read', async t => {
  const { resize } = await setup(t, (...args: Parameters<typeof testFileSystem.writeFile>) => testFileSystem.writeFile(...args));
  const inputs = await Promise.all(['red', 'blue'].map(background =>
    sharp({ create: { width: 20, height: 12, channels: 3, background } }).png().toBuffer()));
  let observedVersion = 0, actualVersion = 1, reads = 0;
  const assets: ProcessImageOptions['assets'] = {
    stat: async identity => ({ Path: identity, kind: 'file', version: String(observedVersion), versionReliability: 'strong' }),
    read: async () => { reads++; observedVersion = actualVersion; return inputs[actualVersion]; },
  };
  const changed = await resize({ assets });
  assert.equal(changed.original, false);
  assert.equal(changed.path, undefined);

  observedVersion = actualVersion = 0;
  const stable = await resize({ assets });
  assert.ok(stable.path);
  assert.notDeepEqual(stable.bytes, changed.bytes);
  assert.deepEqual((await resize({ assets })).bytes, stable.bytes);
  assert.equal(reads, 2);
});

test('a failed final rename cleans staging and a legacy truncated cache entry is replaced on retry', async t => {
  let destination: string | PathLike | FileHandle | undefined;
  const { resize, reads } = await setup(t, (name, bytes, options) => {
    if (destination) return testFileSystem.writeFile(name, bytes, options);
    destination = name;
    async function* blockRename() {
      yield bytes;
      await mkdir(name);
    }
    return testFileSystem.writeFile(name, blockRename(), { ...options, size: BigInt(bytes.length) });
  });
  assert.equal((await resize()).original, true);
  assert.deepEqual(await readdir(path.dirname((destination as string))), [path.basename((destination as string))]);
  await rmdir((destination as string | Buffer<ArrayBuffer | SharedArrayBuffer> | URL));
  await writeFile(destination!, Buffer.from('89504e470d0a1a0a', 'hex'));
  const recovered = await resize();
  assert.equal(recovered.path, destination);
  assert.equal((await sharp(recovered.bytes).raw().toBuffer({ resolveWithObject: true })).info.width, 8);
  assert.deepEqual((await resize()).bytes, recovered.bytes);
  assert.equal(reads(), 2);
});

test('storage without atomic publication serves a resized image from memory', async t => {
  const { resize } = await setup(t, async () => { throw Object.assign(new Error('No atomic replace'), { code: 'ENOTSUP' }); });
  const result = await resize();
  assert.equal(result.original, false);
  assert.equal(result.path, undefined);
  assert.equal((await sharp(result.bytes).metadata()).width, 8);
});
