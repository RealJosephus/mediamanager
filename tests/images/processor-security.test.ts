import { testDouble } from '../helpers/test-double.ts';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import type { UserService } from '../../src/users/user-service.js';
import sharp from 'sharp';
import { MAX_IMAGE_DIMENSION, assertImageDimensions, newImageSize } from '../../src/images/options.js';
import { ImageProcessor, validateImageUpload } from '../../src/images/processor.js';
import { hasXmlImagePrefix, isIsoBmffImageHeader } from '../../src/images/xml-image.js';
import { ImageService } from '../../src/images/service.js';
import { renderPixels, resizeLinearMipmaps } from '../../src/images/renderer.js';
import { composeSplashscreenWall, nextSplashscreenImage } from '../../src/images/splashscreen.js';
import { composeUserViewCollage } from '../../src/images/user-view-collage.js';
import { decodeJpegScaled } from '../../src/images/jpeg-codec/index.js';
import { MetadataImageAssets } from '../../src/metadata/image-assets.js';
import { MetadataImages } from '../../src/metadata/images.js';
import { createPhotoMetadataPlugin } from '../../plugins/photo-metadata/photo-provider.js';
import { testFileSystem } from '../storage/plugin-files.ts';

test('an original image response uses the opened version after a cover replacement', async t => {
  const image = { Path: '/poster.png', DateModified: '2024-01-01T00:00:00Z' };
  const modified = '2024-02-01T00:00:00Z', bytes = Buffer.from('new poster');
  const service = new ImageService(testDouble<NonNullable<ConstructorParameters<typeof ImageService>[0]>>({ fileSystem: testFileSystem, processor: testDouble<ImageProcessor>({
    process: async () => ({ original: true, path: image.Path, mimeType: 'image/png', dateModified: image.DateModified })
  }) }));
  const imageAssets = {
    stat: async () => ({ size: 3n, version: 'old', modified: image.DateModified }),
    openRead: async () => ({ contentLength: BigInt(bytes.length), version: 'new', modified, stream: [bytes], close() {} })
  };
  const result = service.result({ loaded: { item: {}, imageAssets: testDouble<NonNullable<NonNullable<NonNullable<Parameters<typeof service.result>[0]>["loaded"]>["imageAssets"]>>(imageAssets) }, image, options: {}, context: { query: new URLSearchParams(), auth: {} } });
  const server = http.createServer((request, response) => result.send(request, response).catch(() => response.destroy()));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<Error | undefined>(resolve => server.close(resolve)); await service.close(); });
  const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/poster`);
  assert.equal(response.headers.get('content-length'), String(bytes.length));
  assert.equal(response.headers.get('last-modified'), new Date(modified).toUTCString());
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
});

test('a failed profile image write or database update preserves the existing image', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-profile-replacement-'));
  const directory = path.join(root, 'Reader'), original = path.join(directory, 'profile.png');
  const user = { Id: '342bf173-a389-4aa3-93eb-81fe461b4097', Username: 'Reader', ProfileImage: { Path: original } };
  const fixture = new URL('./fixtures/splashscreen/assets/portrait.png', import.meta.url);
  const bytes = await readFile(fixture);
  await mkdir(directory);
  await writeFile(original, bytes);
  const failure = new Error('Controlled database write failure.');
  const users = { getUser: async () => user, now: () => new Date(), setProfileImage: async () => { throw failure; } };
  const images = new ImageService(testDouble<NonNullable<ConstructorParameters<typeof ImageService>[0]>>({ users: testDouble<UserService>(users), userImagePath: root, fileSystem: testFileSystem,
    store: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof ImageService>[0]>['store']>>({ serializeWrites: (operation: () => PromiseLike<unknown>) => operation() }) }));
  t.after(async () => { await images.close(); await rm(root, { recursive: true, force: true }); });
  const context = { auth: { IsAdministrator: true } };
  const upload = (extension: '.jpg' | '.png', data: Buffer<ArrayBuffer>) => () => ({
    extension, mimeType: extension === '.png' ? 'image/png' : 'image/jpeg', read: async () => data,
  });

  await assert.rejects(images.updateProfile(user.Id, context, upload('.jpg', bytes)), { status: 400 });
  const write = images.userAssets.write.bind(images.userAssets);
  const ioFailure = new Error('Controlled asset write failure.');
  images.userAssets.write = async () => { throw ioFailure; };
  await assert.rejects(images.updateProfile(user.Id, context, upload('.png', bytes)), ioFailure);
  images.userAssets.write = write;
  await assert.rejects(images.updateProfile(user.Id, context, upload('.png', bytes)), failure);

  assert.equal(user.ProfileImage.Path, original);
  assert.deepEqual(await readFile(original), bytes);
  assert.deepEqual(await readdir(directory), ['profile.png']);
});

test('a first profile upload preserves an already occupied image filename', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-profile-create-'));
  const directory = path.join(root, 'Reader'), original = path.join(directory, 'profile.png');
  const user: { Id: string; Username: string; ProfileImage: NonNullable<Parameters<UserService['setProfileImage']>[1]> | null } = {
    Id: '342bf173-a389-4aa3-93eb-81fe461b4097', Username: 'Reader', ProfileImage: null,
  };
  const bytes = await readFile(new URL('./fixtures/splashscreen/assets/portrait.png', import.meta.url));
  const previous = Buffer.from('existing profile data');
  await mkdir(directory);
  await writeFile(original, previous);
  const users = { getUser: async () => user, now: () => new Date(),
    setProfileImage: async (_id: unknown, value: Parameters<UserService['setProfileImage']>[1]) => { user.ProfileImage = value ?? null; } };
  const images = new ImageService(testDouble<NonNullable<ConstructorParameters<typeof ImageService>[0]>>({ users: testDouble<UserService>(users), userImagePath: root, fileSystem: testFileSystem,
    store: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof ImageService>[0]>['store']>>({ serializeWrites: (operation: () => PromiseLike<unknown>) => operation() }) }));
  t.after(async () => { await images.close(); await rm(root, { recursive: true, force: true }); });

  await images.updateProfile(user.Id, { auth: { IsAdministrator: true } }, () => ({ extension: '.png', mimeType: 'image/png', read: async () => bytes }));
  assert.ok(user.ProfileImage);
  assert.equal(path.dirname(user.ProfileImage.Path), directory);
  assert.notEqual(user.ProfileImage.Path, original);
  assert.deepEqual(await readFile(user.ProfileImage.Path), bytes);
  assert.deepEqual(await readFile(original), previous);
});

function mappedImageContent(first: Buffer<ArrayBuffer>, modified: import('../../src/metadata/image-assets.js').ImageAssetStat['modified'], size = 1024n ** 3n) {
  const assets = new MetadataImageAssets({}), io = { closed: 0, pulled: 0, overread: 0 };
  assets.stat = async identity => ({ Path: identity, kind: 'file', size, modified });
  assets.openRead = async () => ({ totalSize: size, stream: (async function* () {
    io.pulled++;
    yield first;
    if (BigInt(first.length) < size) { io.overread++; assert.fail('Read past the supplied prefix.'); }
  })(), close() { io.closed++; } });
  return { assets, io };
}

function jpegPrefixWithoutFrame() {
  // Legal comment and APP2 segments end exactly at the read boundary. The
  // frame header and any later metadata are outside this first MiB.
  const first = Buffer.alloc(1024 * 1024), comment = Buffer.from('Header caption');
  first.writeUInt16BE(0xffd8, 0); first.writeUInt16BE(0xfffe, 2);
  first.writeUInt16BE(comment.length + 2, 4); comment.copy(first, 6);
  for (let offset = 6 + comment.length; offset < first.length;) {
    const length = Math.min(65537, first.length - offset);
    first.writeUInt16BE(0xffe2, offset); first.writeUInt16BE(length - 2, offset + 2);
    offset += length;
  }
  return first;
}

test('large mapped JPEGs retain EXIF, dimensions and the original without decoding a partial image', async t => {
  const first = Buffer.alloc(1024 * 1024);
  (await readFile(new URL('../metadata/fixtures/photo-provider/assets/combined.jpg', import.meta.url))).copy(first);
  const { assets, io } = mappedImageContent(first, '2024-01-01T00:00:00Z');
  const processor = new ImageProcessor(), metadata = new MetadataImages({ processor });
  t.after(async () => { await metadata.close(); await processor.close(); });
  const provider = createPhotoMetadataPlugin({ imageProcessor: processor }).providers[0];
  const item = { Type: 'Photo', Path: 'Z:\\Media\\large.jpg', Width: 0, Height: 0 } as { Type: string; Path: string; Width: number; Height: number } & { CameraMake?: string }, images: import('../../src/metadata/images.js').MetadataImageRow[] = [];
  await provider.fetch(item, { imageAssets: assets, images });
  assert.equal(item.CameraMake, 'XMP maker');
  assert.deepEqual([item.Width, item.Height], [8, 6]);
  const blurhash = t.mock.method(processor, 'getImageBlurHash', () => assert.fail('Partial data reached the pixel decoder.'));
  await metadata.updateImages(testDouble<NonNullable<import('../../src/metadata/images.js').MetadataImageContext>>({ item: testDouble<NonNullable<NonNullable<Parameters<typeof metadata.updateImages>[0]>["item"]>>(item), imageAssets: assets }), images);
  assert.deepEqual([images[0].Width, images[0].Height, images[0].Path], [8, 6, item.Path]);
  assert.equal(blurhash.mock.callCount(), 0);
  const resized = await processor.process({ item, image: images[0], assets, Width: 4, SupportedOutputFormats: ['Jpg'] });
  assert.equal(resized.original, true);
  assert.equal(resized.path, item.Path);
  assert.deepEqual(io, { pulled: 2, closed: 5, overread: 0 });
});

test('forced metadata refresh persists dimensions and BlurHash only for the matching oversized original', async t => {
  const known = Buffer.alloc(1024 * 1024), unknown = jpegPrefixWithoutFrame(), corrupt = Buffer.from('unreadable image');
  (await readFile(new URL('../metadata/fixtures/photo-provider/assets/combined.jpg', import.meta.url))).copy(known);
  const hash = 'LKO2?U%2Tw=w]~RBVZRi};RPxuwH', date = '2024-01-01 00:00:00.1234567';
  const observed = '2024-01-01T02:00:00.1234567+02:00', newer = '2024-01-01T00:00:00.1234568Z';
  const absent = '0001-01-01 00:00:00';
  const processor = new ImageProcessor(), metadata = new MetadataImages({ processor });
  t.after(async () => { await metadata.close(); await processor.close(); });
  const decoder = t.mock.method(processor, 'getImageBlurHash');
  for (const sample of [
    { name: 'no frame in prefix', first: unknown, expected: [40, 30, hash] },
    { name: 'same dimensions in prefix', first: known, width: 8, height: 6, expected: [8, 6, hash] },
    { name: 'different dimensions in prefix', first: known, expected: [8, 6, ''] },
    { name: 'one tick newer', first: unknown, observed: newer, expected: [0, 0, ''] },
    { name: 'new version with same dimensions', first: known, width: 8, height: 6, observed: newer, expected: [8, 6, ''] },
    { name: 'unknown modification time', first: unknown, previous: absent, observed: null, expected: [0, 0, ''] },
    { name: 'same instant during local artwork discovery', first: unknown, previous: observed, merge: true, expected: [40, 30, hash] },
    { name: 'local artwork replaced', first: known, width: 8, height: 6, observed: newer, merge: true, expected: [8, 6, ''] },
    { name: 'complete but corrupt', first: corrupt, complete: true, expected: [0, 0, ''] },
  ]) await t.test(sample.name, async () => {
    const stamp = Object.hasOwn(sample, 'observed') ? sample.observed : observed;
    const { assets, io } = mappedImageContent(sample.first, stamp, sample.complete ? BigInt(sample.first.length) : undefined);
    const image = { Type: 'Primary', Path: '/poster.jpg', DateModified: sample.previous ?? date, Width: sample.width ?? 40,
      Height: sample.height ?? 30, BlurHash: hash, Blurhash: Uint8Array.from(Buffer.from(hash)) };
    const loaded = { item: { Type: 'Movie' }, imageAssets: assets }, images = [image];
    if (sample.merge) await metadata.merge(images, [{ Type: image.Type, Path: image.Path, modified: stamp }], testDouble<import('../../src/metadata/images.js').MetadataImageContext>(loaded));
    const before = decoder.mock.callCount(), writes: Array<(string | number)[][]> = [];
    await metadata.updateImages(testDouble<import('../../src/metadata/images.js').MetadataImageContext>(loaded), images, { forceUpdate: true, persistImages(rows) {
      writes.push(rows.map(row => [row.Width, row.Height, Buffer.from(row.Blurhash).toString()]));
    } });
    assert.deepEqual(writes, [[sample.expected]]);
    assert.equal(image.BlurHash, sample.expected[2]);
    assert.equal(decoder.mock.callCount() - before, sample.complete ? 1 : 0);
    assert.deepEqual(io, { pulled: 1, closed: sample.complete ? 1 : 2, overread: 0 });
  });
});

test('photo refresh imports observed prefix tags and retains verified Primary metadata through image persistence', async t => {
  const prefix = jpegPrefixWithoutFrame(), known = Buffer.alloc(1024 * 1024);
  (await readFile(new URL('../metadata/fixtures/photo-provider/assets/combined.jpg', import.meta.url))).copy(known);
  const version = '2024-01-01 00:00:00.1234567', observed = '2024-01-01T02:00:00.1234567+02:00';
  const processor = new ImageProcessor(), metadata = new MetadataImages({ processor });
  t.after(async () => { await metadata.close(); await processor.close(); });
  const provider = createPhotoMetadataPlugin({ imageProcessor: processor }).providers[0];
  const decoder = t.mock.method(processor, 'getImageBlurHash');
  for (const sample of [
    { name: 'later frame', expected: [40, 30, 'stored'] },
    { name: 'photo dimensions missing', itemWidth: 0, itemHeight: 0, expected: [40, 30, 'stored'] },
    { name: 'new Primary for a measured photo', newPrimary: true, expected: [40, 30, ''] },
    { name: 'static fallback format', path: '/photo.gif', expected: [40, 30, 'stored'] },
    { name: 'changed file', previous: '2024-01-01 00:00:00.1234566', expected: [0, 0, ''] },
    { name: 'replaced Primary', previousPath: '/another.jpg', expected: [0, 0, ''] },
    { name: 'different measured dimensions', first: known, expected: [8, 6, ''] },
  ]) await t.test(sample.name, async () => {
    const { assets, io } = mappedImageContent(sample.first ?? prefix, observed);
    const item = { Type: 'Photo', Path: sample.path ?? '/photo.jpg', DateModified: version, Width: sample.itemWidth ?? 40, Height: sample.itemHeight ?? 30,
      Overview: 'Saved overview', CameraMake: 'Saved maker', CommunityRating: 9, Genres: ['Genre'], Tags: ['Tag'],
      Orientation: 'BottomRight', Latitude: 66, IsoSpeedRating: 123 };
    const images = sample.newPrimary ? [] : [{ Type: 'Primary', Path: sample.previousPath ?? item.Path, DateModified: sample.previous ?? version,
      Width: 40, Height: 30, BlurHash: 'stored', Blurhash: Buffer.from('stored') }];
    await provider.fetch(item, { imageAssets: assets, images });
    const [primary] = images;
    assert.deepEqual([item.Width, item.Height], sample.expected.slice(0, 2));
    assert.deepEqual([primary.Width, primary.Height, primary.BlurHash ?? ''], sample.expected);
    if (!sample.first && !sample.path) {
      assert.equal(item.Overview, 'Header caption');
      assert.deepEqual([item.CameraMake, item.CommunityRating, item.Genres, item.Tags, item.Orientation, item.Latitude, item.IsoSpeedRating],
        ['Saved maker', 9, ['Genre'], ['Tag'], 'BottomRight', 66, 123]);
    }
    let persisted;
    await metadata.updateImages(testDouble<NonNullable<import('../../src/metadata/images.js').MetadataImageContext>>({ item: testDouble<NonNullable<NonNullable<Parameters<typeof metadata.updateImages>[0]>["item"]>>(item), imageAssets: assets }), images, { forceUpdate: true, persistImages([row]) {
      persisted = [row.Width, row.Height, Buffer.from(row.Blurhash).toString()];
    } });
    assert.deepEqual(persisted, sample.expected);
    assert.deepEqual(io, { pulled: 2, closed: 4, overread: 0 });
  });
  assert.equal(decoder.mock.callCount(), 0);
});

test('newImageSize prevents zero-axis upscaling bypass on extreme aspect ratios', () => {
  const result = newImageSize({ Width: 2147483647, Height: 1, MaxWidth: 1073741823 }, { Width: 800, Height: 600 });
  assert.ok(result.Width <= 800 && result.Width >= 1, `unexpected width ${result.Width}`);
  assert.ok(result.Height <= 600 && result.Height >= 1, `unexpected height ${result.Height}`);
  const reverse = newImageSize({ Width: 1, Height: 2147483647, MaxHeight: 1073741823 }, { Width: 800, Height: 600 });
  assert.ok(reverse.Width <= 800 && reverse.Width >= 1);
  assert.ok(reverse.Height <= 600 && reverse.Height >= 1);
});

test('renderer and dimension guard reject over-budget target dimensions before allocating pixels', () => {
  assert.throws(() => assertImageDimensions(MAX_IMAGE_DIMENSION + 1, 1), { code: 'image-dimensions-limit' });
  assert.throws(() => assertImageDimensions(10000, 10000), { code: 'image-dimensions-limit' });
  assert.throws(() => renderPixels({ data: Buffer.alloc(16), info: { width: 2, height: 2 } }, { Width: 100000, Height: 1 }, {}), { code: 'image-dimensions-limit' });
  assert.throws(() => resizeLinearMipmaps(Buffer.alloc(16), 2, 2, 100000, 1), { code: 'image-dimensions-limit' });
});

test('SVG security checks catch >512B padded comments, gzipped SVGs, and splashscreen whitespace/gzip bypasses', async t => {
  const processor = new ImageProcessor({ fileSystem: testFileSystem });
  t.after(() => processor.close());
  const paddedSvg = Buffer.from(' '.repeat(1024) + '<!-- ' + 'x'.repeat(1024) + ' --><svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/svg+xml;base64,PHN2Zy8+"/></svg>');
  await assert.rejects(processor.getImageSize(paddedSvg, 'disguised.png'), /SVG external or nested/u);
  const gzippedSvg = gzipSync('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
  await assert.rejects(processor.getImageSize(gzippedSvg, 'disguised.png'), /Compressed SVG/u);

  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-splash-svg-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paddedFile = path.join(root, 'padded.png'), gzFile = path.join(root, 'gz.png');
  await writeFile(paddedFile, Buffer.from(' '.repeat(2048) + '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'));
  await writeFile(gzFile, gzippedSvg);
  const assets = new MetadataImageAssets({ fileSystem: testFileSystem, stateRoots: [root] });
  assert.equal((await nextSplashscreenImage([paddedFile], 0, { assets })).image, null);
  assert.equal((await nextSplashscreenImage([gzFile], 0, { assets })).image, null);
});

test('splashscreen and user-view collage reject extreme aspect ratio upscaling before allocation', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-aspect-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const wide = path.join(root, 'wide.png'), tall = path.join(root, 'tall.png');
  await writeFile(wide, await sharp({ create: { width: 200, height: 1, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } }).png().toBuffer());
  await writeFile(tall, await sharp({ create: { width: 1, height: 200, channels: 4, background: { r: 0, g: 255, b: 0, alpha: 1 } } }).png().toBuffer());
  const assets = new MetadataImageAssets({ fileSystem: testFileSystem, stateRoots: [root] });
  await assert.rejects(composeSplashscreenWall([wide], [wide], { assets, random: () => 0 }), { code: 'image-dimensions-limit' });
  await assert.rejects(composeUserViewCollage([tall], 'Extreme', { assets }), { code: 'image-dimensions-limit' });
});

test('decodeJpegScaled rejects oversized SOF header before spawning a WASM worker', async () => {
  // Minimal SOI + SOF0 header claiming 20000x20000.
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x4e, 0x20, 0x4e, 0x20, 0x03, 0x01, 0x11, 0x00, 0xff, 0xd9]);
  await assert.rejects(decodeJpegScaled(fakeJpeg, 1), { code: 'invalid-image' });
});

test('ImageProcessor parallelLimit wait aborts promptly when caller signal fires', async t => {
  const processor = new ImageProcessor({ fileSystem: testFileSystem, parallelLimit: 1 });
  t.after(() => processor.close());
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const assets = {
    stat: async () => ({ kind: 'file' as const, modified: '2024-01-01T00:00:00Z' }),
    read: async () => { started.resolve(); await release.promise; return Buffer.alloc(0); }
  };
  const first = processor.process({ image: { Path: 'a.png', Width: 10, Height: 10 }, assets: testDouble<NonNullable<NonNullable<Parameters<typeof processor.process>[0]>["assets"]>>(assets), Width: 5, SupportedOutputFormats: ['Png'] });
  await started.promise;
  const controller = new AbortController();
  const second = processor.process({ image: { Path: 'b.png', Width: 10, Height: 10 }, assets: testDouble<NonNullable<NonNullable<Parameters<typeof processor.process>[0]>["assets"]>>(assets), Width: 5, SupportedOutputFormats: ['Png'], signal: controller.signal });
  controller.abort(new Error('caller-cancelled'));
  await assert.rejects(second, /caller-cancelled/u);
  release.resolve();
  await first;
});

test('simultaneous image requests respect the limit both at admission and when a slot is released', async t => {
  const processor = new ImageProcessor({ fileSystem: testFileSystem, parallelLimit: 2 });
  const gates = Array.from({ length: 5 }, () => Promise.withResolvers());
  const started: number[] = [];
  const requests = gates.map((gate, index) => processor.process({
    image: { Path: 'poster.png', Width: 8, Height: 8 },
    assets: testDouble<NonNullable<NonNullable<Parameters<typeof processor.process>[0]>['assets']>>({ async stat() { started.push(index); await gate.promise; return { kind: 'file' }; } }),
    SupportedOutputFormats: ['Png'],
  }));
  t.after(async () => { for (const gate of gates) gate.resolve(undefined); await Promise.allSettled(requests); await processor.close(); });
  const turn = () => new Promise<void>(resolve => setImmediate(resolve));
  await turn();
  assert.deepEqual(started, [0, 1]);
  for (let index = 0; index < 3; index++) {
    gates[index].resolve(undefined); await turn();
    assert.deepEqual(started, [0, 1, 2, 3, 4].slice(0, index + 3));
  }
});

function imageRequest(t: test.TestContext, headers: Record<string, string> = {}) {
  const socket = new Socket();
  t.after(() => { socket.destroy(); });
  const request = new http.IncomingMessage(socket);
  request.method = 'GET';
  for (const [name, value] of Object.entries(headers)) {
    request.headers[name] = value;
    request.headersDistinct[name] = [value];
  }
  return { request, response: new http.ServerResponse(request) };
}

test('ImageService does not leak public immutable cache headers on stat or openRead failures', async t => {
  const processor = { process: async () => ({ original: true as const, path: '/missing.png', mimeType: 'image/png', dateModified: '2024-01-01T00:00:00Z' }) };
  const service = new ImageService(testDouble<NonNullable<ConstructorParameters<typeof ImageService>[0]>>({ fileSystem: testFileSystem, processor: testDouble<ImageProcessor>(processor) }));
  t.after(() => service.close());
  for (const stage of ['stat', 'openRead']) {
    const assets = {
      stat: async () => { if (stage === 'stat') throw Object.assign(new Error('missing'), { code: 'not-found' }); return { size: 10, modified: '2024-01-01T00:00:00Z' }; },
      openRead: async () => { throw Object.assign(new Error('missing'), { code: 'not-found' }); }
    };
    const { request, response } = imageRequest(t);
    const result = service.result({ loaded: { item: {}, imageAssets: testDouble<NonNullable<NonNullable<NonNullable<Parameters<typeof service.result>[0]>["loaded"]>["imageAssets"]>>(assets) }, image: { Path: '/missing.png', DateModified: '2024-01-01T00:00:00Z' },
      options: { tag: 'abc123' }, context: { query: new URLSearchParams(), auth: {} } });
    await assert.rejects(result.send(request, response), { status: 404 });
    assert.equal(response.hasHeader('cache-control'), false, `${stage} must not leak Cache-Control`);
    assert.equal(response.hasHeader('etag'), false, `${stage} must not leak ETag`);
  }
});

test('ImageService skips openRead on no-cache conditional 304 and preserves untagged missing-file headers', async t => {
  const dateModified = '2024-04-03T04:13:14Z';
  const processor = { process: async () => ({ original: true as const, path: '/poster.png', mimeType: 'image/png', dateModified }) };
  const service = new ImageService(testDouble<NonNullable<ConstructorParameters<typeof ImageService>[0]>>({ fileSystem: testFileSystem, processor: testDouble<ImageProcessor>(processor) }));
  t.after(() => service.close());

  let opens = 0;
  const cachedAssets = {
    stat: async () => ({ size: 10n, modified: dateModified }),
    openRead: async () => { opens++; throw new Error('must not open original bytes for 304'); },
  };
  const { request: conditionalRequest, response: conditionalResponse } = imageRequest(t, {
    'cache-control': 'no-cache', 'if-modified-since': 'Wed, 03 Apr 2024 04:13:14 GMT',
  });
  await service.result({
    loaded: { item: {}, imageAssets: testDouble<NonNullable<NonNullable<NonNullable<Parameters<typeof service.result>[0]>["loaded"]>["imageAssets"]>>(cachedAssets) },
    image: { Path: '/poster.png', DateModified: dateModified },
    options: {}, context: { query: new URLSearchParams(), auth: {} },
  }).send(conditionalRequest, conditionalResponse);
  assert.equal(conditionalResponse.statusCode, 304);
  assert.equal(opens, 0);
  assert.equal(conditionalResponse.getHeader('cache-control'), 'no-cache, no-store, must-revalidate');

  const missingAssets = { stat: async () => { throw Object.assign(new Error('missing'), { code: 'not-found' }); } };
  const { request: missingRequest, response: missingResponse } = imageRequest(t);
  await assert.rejects(service.result({
    loaded: { item: {}, imageAssets: testDouble<NonNullable<NonNullable<NonNullable<Parameters<typeof service.result>[0]>["loaded"]>["imageAssets"]>>(missingAssets) },
    image: { Path: '/missing.png', DateModified: dateModified },
    options: {}, context: { query: new URLSearchParams(), auth: {} },
  }).send(missingRequest, missingResponse), { status: 404 });
  assert.equal(missingResponse.getHeader('cache-control'), 'public');
  assert.equal(missingResponse.getHeader('last-modified'), 'Wed, 03 Apr 2024 04:13:14 GMT');
  assert.equal(missingResponse.getHeader('vary'), 'Accept');
  assert.equal(missingResponse.hasHeader('etag'), false);
});

test('ImageService.#updateItem forwards lifetime close into active operations with caller signal and disposes loadContext', async () => {
  const disposed: Array<boolean> = [];
  const loadContext = async () => ({ item: { Id: '1'.repeat(32) }, dispose: async () => { disposed.push(true); } });
  const service = new ImageService(testDouble<NonNullable<ConstructorParameters<typeof ImageService>[0]>>({
    fileSystem: testFileSystem,
    processor: { close: async () => {} },
    loadContext,
    metadataImages: testDouble<NonNullable<MetadataImages>>({
      close: async () => {},
      async saveRemote(_ctx, _imgs, _entry, controls) {
        const signal = controls?.signal;
        assert.ok(signal);
        return await new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
    })
  }));
  const caller = new AbortController();
  const pending = service.localize(
    testDouble<Awaited<ReturnType<typeof service.load>>>({ item: { Id: '1'.repeat(32) }, images: [{ Type: 'Primary', Path: 'http://example.invalid/a.png' }] }),
    { Type: 'Primary', Path: 'http://example.invalid/a.png' },
    0,
    caller.signal
  );
  await new Promise<void>(resolve => setImmediate(resolve));
  await service.close();
  await assert.rejects(pending);
  assert.equal(disposed.length, 1);
});

test('A06: XML prefix check, upload validation, and BlurHash decoding enforce consistent format checks across AVIF, SVG, and spoofed payloads', async t => {
  const processor = new ImageProcessor({ fileSystem: testFileSystem });
  t.after(() => processor.close());

  const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 10, g: 120, b: 220, alpha: 1 } } }).png().toBuffer();
  const avif = await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 10, g: 120, b: 220, alpha: 1 } } }).avif().toBuffer();
  const safeSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="red"/></svg>');
  const spoofedFtypSvg = Buffer.from('<!--ftypavif--><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><script>alert(1)</script></svg>');

  // Valid AVIF is recognized as ISO BMFF and not misclassified as XML; spoofed <!--ftyp...--> SVG is caught as XML.
  assert.equal(isIsoBmffImageHeader(avif), true);
  assert.equal(hasXmlImagePrefix(avif), false);
  assert.equal(isIsoBmffImageHeader(spoofedFtypSvg), false);
  assert.equal(hasXmlImagePrefix(spoofedFtypSvg), true);

  // Upload validation accepts matching formats (PNG, AVIF, safe SVG) and rejects mismatches and spoofed payloads.
  await validateImageUpload(png, '.png');
  await validateImageUpload(avif, '.avif');
  await validateImageUpload(safeSvg, '.svg');
  await assert.rejects(validateImageUpload(png, '.jpg'), { code: 'invalid-image', status: 400 });
  await assert.rejects(validateImageUpload(avif, '.png'), { code: 'invalid-image', status: 400 });
  await assert.rejects(validateImageUpload(safeSvg, '.png'), { code: 'invalid-image', status: 400 });
  await assert.rejects(validateImageUpload(spoofedFtypSvg, '.png'), { code: 'unsafe-image', status: 400 });
  await assert.rejects(validateImageUpload(spoofedFtypSvg, '.avif'), { code: 'unsafe-image', status: 400 });

  // BlurHash rejects disguised SVGs and spoofed payloads before rasterization while encoding valid raster images.
  await assert.rejects(processor.getImageBlurHash(safeSvg, 'disguised.png', { Width: 16, Height: 16 }), { code: 'unsafe-image', status: 400 });
  await assert.rejects(processor.getImageBlurHash(spoofedFtypSvg, 'disguised.png', { Width: 16, Height: 16 }), { code: 'unsafe-image', status: 400 });
  await assert.rejects(processor.getImageSize(spoofedFtypSvg, 'disguised.png'), { code: 'unsafe-image', status: 400 });
  const hash = await processor.getImageBlurHash(png, 'valid.png', { Width: 8, Height: 8 });
  assert.ok(hash.length > 0);
});
