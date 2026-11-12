import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import { MetadataImageAssets } from '../../src/metadata/image-assets.js';
import { testFileSystem } from '../storage/plugin-files.ts';

test('buffered image reads check declared and streamed byte counts and release every handle', async () => {
  const assets = new MetadataImageAssets({});
  for (const announced of [2n ** 55n, undefined, 1n]) {
    let pulled = 0, closed = 0;
    assets.openRead = async () => ({ contentLength: announced, stream: (async function* () {
      pulled++; yield Buffer.from('123');
      pulled++; yield Buffer.from('45');
      assert.fail('The reader must stop at the byte limit.');
    })(), close() { closed++; } });
    await assert.rejects(assets.read('cover.png', { maxBytes: 4 }), { code: 'image-input-limit' });
    assert.equal(pulled, announced! > 4n ? 0 : 2);
    assert.equal(closed, 1);
  }
  const block = Buffer.alloc(2);
  assets.openRead = async () => ({ stream: (async function* () {
    yield block.fill(1);
    yield block.fill(2);
  })(), close() {} });
  assert.deepEqual(await assets.read('cover.png', { maxBytes: 4 }), Buffer.from([1, 1, 2, 2]));
});

test('scoped image assets follow the active metadata root while retaining state and media boundaries', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'image-path-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = path.join(root, 'first'), second = path.join(root, 'second'), definitions = path.join(root, 'definitions');
  let metadataPath = first;
  const assets = new MetadataImageAssets({ fileSystem: testFileSystem, get metadataPath() { return metadataPath; }, stateRoots: [definitions] });
  const scoped = assets.forItem({ Type: 'Movie', Path: path.join(root, 'media', 'movie.mkv') }, '/media/movie.mkv');
  const oldImage = path.join(first, 'poster.png'), newImage = path.join(second, 'poster.png');
  await scoped.write(oldImage, Buffer.from('first image'));
  metadataPath = second;
  await scoped.write(newImage, Buffer.from('second image'));
  assert.deepEqual(await scoped.read(newImage), Buffer.from('second image'));
  await assert.rejects(scoped.read(oldImage), { code: 'unmapped-path' });
  assert.deepEqual(await readFile(oldImage), Buffer.from('first image'));
  await scoped.write(path.join(definitions, 'poster.png'), Buffer.from('definition image'));
  await assert.rejects(scoped.write(path.join(root, 'outside.png'), Buffer.from('outside')), { code: 'unmapped-path' });
  await assert.rejects(scoped.deleteDirectory(second), { code: 'permission-denied' });
  assert.equal((await stat(second)).isDirectory(), true);
  const alias = path.join(second, 'alias');
  await symlink(first, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(scoped.write(path.join(alias, 'escape.png'), Buffer.from('escape')), { code: 'permission-denied' });
});

test('an image write keeps one authorized root through directory creation and its final observation', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'image-path-operation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = path.join(root, 'first'), second = path.join(root, 'second');
  await mkdir(first); await mkdir(second);
  let metadataPath = first;
  const fileSystem = {
    realpath: (...args: Parameters<typeof testFileSystem.realpath>) => testFileSystem.realpath(...args), lstat: (...args: Parameters<typeof testFileSystem.lstat>) => testFileSystem.lstat(...args),
    stat: (...args: Parameters<typeof testFileSystem.stat>) => testFileSystem.stat(...args), writeFile: (...args: Parameters<typeof testFileSystem.writeFile>) => testFileSystem.writeFile(...args),
    async mkdir(...args: Parameters<typeof testFileSystem.mkdir>) { await testFileSystem.mkdir(...args); metadataPath = second; },
  };
  const assets = new MetadataImageAssets(testDouble<import('../../src/metadata/image-assets.js').MetadataImageAssetOptions>({ fileSystem, get metadataPath() { return metadataPath; } }));
  const firstImage = path.join(first, 'nested', 'poster.png'), bytes = Buffer.from('complete first write');
  assert.equal((await assets.write(firstImage, bytes)).kind, 'file');
  assert.deepEqual(await readFile(firstImage), bytes);
  await assert.rejects(assets.resolve(firstImage), { code: 'unmapped-path' });
  const secondImage = path.join(second, 'poster.png');
  await assets.write(secondImage, Buffer.from('future write'));
  assert.deepEqual(await readFile(secondImage), Buffer.from('future write'));
});

test('scoped item fallback rejects POSIX backslash traversal consistently across read, write and delete', async () => {
  const ops: Array<unknown[]> = [];
  const vfs = {
    async stat(target: string) { ops.push(['stat', target]); return { kind: 'file' as const, size: 1n }; },
    async openRead(target: unknown) { ops.push(['read', target]); return { stream: (async function* () { yield Buffer.from('ok'); })(), close() {} }; },
    async write(target: string) { ops.push(['write', target]); return { size: 0n, atomic: false }; },
    async delete(target: unknown) { ops.push(['delete', target]); },
  };
  const assets = new MetadataImageAssets({ vfs: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof MetadataImageAssets>[0]>["vfs"]>>(vfs) });
  const posixScoped = assets.forItem({ Type: 'Movie', Path: '/media/movies/Film/film.mkv' }, '/movies/Film/film.mkv');
  assert.deepEqual(await posixScoped.resolve('/media/movies/Film/poster.jpg'), {
    identity: '/media/movies/Film/poster.jpg', accessPath: '/movies/Film/poster.jpg',
  });
  for (const evil of [
    '/media/movies/Film/..\\..\\secret.png',
    '/media/movies/Film/\\..\\..\\secret.png',
    '/media/movies/Film/sub\\file.png',
  ]) {
    await assert.rejects(posixScoped.resolve(evil), { code: 'invalid-path' }, evil);
    await assert.rejects(posixScoped.read(evil), { code: 'invalid-path' }, evil);
    await assert.rejects(posixScoped.write(evil, Buffer.from('x')), { code: 'invalid-path' }, evil);
    await assert.rejects(posixScoped.delete(evil), { code: 'invalid-path' }, evil);
  }
  await assert.rejects(posixScoped.resolve('Z:\\outside\\poster.jpg'), { code: 'unmapped-path' });
  await assert.rejects(posixScoped.resolve('poster.jpg'), { code: 'unmapped-path' });
  const winScoped = assets.forItem({ Type: 'Movie', Path: 'Z:\\Media\\Film\\film.mkv' }, '/movies/Film/film.mkv');
  assert.deepEqual(await winScoped.resolve('Z:\\Media\\Film\\extrafanart\\fanart.jpg'), {
    identity: 'Z:\\Media\\Film\\extrafanart\\fanart.jpg', accessPath: '/movies/Film/extrafanart/fanart.jpg',
  });
  await assert.rejects(winScoped.resolve('Z:\\Media\\Film\\..\\..\\secret.jpg'), { code: 'unmapped-path' });
  assert.deepEqual(ops, []);
});
