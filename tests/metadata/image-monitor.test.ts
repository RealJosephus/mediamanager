import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { MetadataImages } from '../../src/metadata/images.js';

const id = '22222222-2222-2222-2222-222222222222';
const internal = '/metadata/library/22/' + id.replaceAll('-', '');
const source = { bytes: Buffer.from('image bytes'), mimeType: 'image/png', Type: 'Primary' };

function fixture(t: import('node:test').TestContext, { writeFailure, deleteFailure }: { writeFailure?: (filename: string, bytes: { length?: number }, options: { signal?: { throwIfAborted(): unknown } }) => void | Promise<void>; deleteFailure?: Error } = {}) {
  const active = new Set(), completed: Array<{ filename: unknown; refresh: unknown }> = [] as { filename: unknown; refresh: unknown; }[], files = new Map<string, Buffer<ArrayBuffer>>(), writes: Array<{ filename: string; length: undefined | number }> = [] as Array<{ filename: string; length: number | undefined; }>, deletes: string[] = [];
  const monitor = {
    reportFileSystemChangeBeginning(filename: unknown) { active.add(filename); },
    reportFileSystemChangeComplete(filename: unknown, refresh: unknown) { active.delete(filename); completed.push({ filename, refresh }); }
  };
  const imageAssets = {
    async write(filename: string, bytes: ArrayLike<number> | { valueOf(): ArrayLike<number>;  length?: never; }, options = {} as { signal?: { throwIfAborted: () => unknown } }) {
      assert.ok(active.has(filename), 'The image must be suppressed before writing.');
      assert.ok(active.has(filename.slice(0, filename.lastIndexOf('/'))), 'Creating the parent directory must be suppressed.');
      writes.push({ filename, length: bytes.length });
      if (writeFailure) await writeFailure(filename, bytes, options);
      options.signal?.throwIfAborted();
      files.set(filename, Buffer.from(bytes));
      return { Path: filename, modified: '2024-01-02T00:00:00Z' };
    },
    async delete(filename: string) {
      assert.ok(active.has(filename), 'The old image must be suppressed before removal.');
      deletes.push(filename);
      if (deleteFailure) throw deleteFailure;
      files.delete(filename);
    }
  };
  const service = new MetadataImages({ monitor });
  t.after(() => service.close());
  const loaded = { item: { Id: id, Type: 'Movie', Path: '/media/movie.mkv', IsFileProtocol: true,
    SupportsLocalMetadata: true }, imageAssets, metadataPath: '/metadata', saveLocalMetadataEnabled: true,
    globalOptions: { ImageSavingConvention: 'Compatible' },
    capturePathScope() { return { metadataPath: this.metadataPath, imageAssets: this.imageAssets }; } };
  return { service, loaded, active, completed, files, writes, deletes };
}

test('image saves suppress both created paths and old image removal, then publish the replacement', async t => {
  const f = fixture(t);
  const images = [{ Type: 'Primary', Path: '/media/old.jpg', Width: 100, Height: 200 }];
  await f.service.saveImage(testDouble<NonNullable<Parameters<typeof f.service.saveImage>[0]>>(f.loaded), images, source);
  assert.deepEqual(f.writes, [{ filename: '/media/poster.png', length: 0 }, { filename: '/media/poster.png', length: source.bytes.length }]);
  assert.deepEqual(f.deletes, ['/media/old.jpg']);
  assert.deepEqual(f.files.get('/media/poster.png'), source.bytes);
  assert.equal(images[0].Path, '/media/poster.png');
  assert.equal(images[0].Width, 0);
  assert.equal(f.active.size, 0);
  assert.ok(f.completed.every(value => value.refresh === false));
});

test('failed local writes release suppression before retrying internal image storage', async t => {
  const f = fixture(t, { writeFailure: (filename) => {
    if (filename.startsWith('/media/')) throw Object.assign(new Error('Read-only mount'), { code: 'permission-denied' });
    assert.ok(!f.active.has('/media/poster.png') && !f.active.has('/media'));
  } });
  const images: import('../../src/metadata/images.js').MetadataImageRow[] = [];
  await f.service.saveImage(testDouble<NonNullable<Parameters<typeof f.service.saveImage>[0]>>(f.loaded), images, source);
  assert.equal(images[0].Path, internal + '/poster.png');
  assert.deepEqual(f.files.get(images[0].Path), source.bytes);
  assert.equal(f.active.size, 0);
});

test('cancellation after truncate preserves its file side effect but releases suppression and associations', async t => {
  const controller = new AbortController();
  const f = fixture(t, { writeFailure: (_filename: string, bytes: { length?: number }) => { if (bytes.length) controller.abort(); } });
  const original = { Type: 'Primary', Path: '/media/old.jpg', Width: 100, Height: 200 };
  const images = [{ ...original }];
  await assert.rejects(f.service.saveImage(testDouble<NonNullable<Parameters<typeof f.service.saveImage>[0]>>(f.loaded), images, source, { signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(f.files.get('/media/poster.png'), Buffer.alloc(0));
  assert.deepEqual(images, [original]);
  assert.deepEqual(f.deletes, []);
  assert.equal(f.active.size, 0);
});

test('old image deletion errors keep the saved replacement and release suppression', async t => {
  const error = new Error('Cannot delete old image');
  const f = fixture(t, { deleteFailure: error });
  const images = [testDouble<NonNullable<import('../../src/metadata/images.js').MetadataImageRow>>({ Type: 'Primary', Path: '/media/old.jpg' })];
  await assert.rejects(f.service.saveImage(testDouble<NonNullable<Parameters<typeof f.service.saveImage>[0]>>(f.loaded), images, source), { message: error.message });
  assert.equal(images[0].Path, '/media/poster.png');
  assert.deepEqual(f.files.get(images[0].Path), source.bytes);
  assert.equal(f.active.size, 0);
});

test('replacing a media-side image on a read-only mount falls back to internal storage without deleting the media asset', async t => {
  for (const code of ['permission-denied', 'not-supported', 'read-only']) await t.test(code, async t => {
    const f = fixture(t, {
      writeFailure: (filename) => {
        if (filename.startsWith('/media/')) throw Object.assign(new Error(`Read-only media (${code})`), { code });
      },
    });
    const images = [{ Type: 'Primary', Path: '/media/old.jpg', Width: 100, Height: 200 }];
    await f.service.saveImage(testDouble<NonNullable<Parameters<typeof f.service.saveImage>[0]>>(f.loaded), images, source);
    assert.equal(images[0].Path, internal + '/poster.png');
    assert.deepEqual(f.files.get(images[0].Path), source.bytes);
    assert.deepEqual(f.deletes, []);
    assert.equal(f.active.size, 0);
  });
});

test('media-side cleanup tolerates not-supported delete while propagating permission-denied and internal not-supported errors', async t => {
  const tolerant = fixture(t, { deleteFailure: Object.assign(new Error('Delete unsupported'), { code: 'not-supported' }) });
  const mediaImages = [{ Type: 'Primary', Path: '/media/old.jpg', Width: 100, Height: 200 }];
  await tolerant.service.saveImage(testDouble<NonNullable<Parameters<typeof tolerant.service.saveImage>[0]>>(tolerant.loaded), mediaImages, source);
  assert.equal(mediaImages[0].Path, '/media/poster.png');
  assert.deepEqual(tolerant.deletes, ['/media/old.jpg']);
  assert.equal(tolerant.active.size, 0);

  const denied = fixture(t, { deleteFailure: Object.assign(new Error('Delete forbidden'), { code: 'permission-denied' }) });
  const deniedImages = [{ Type: 'Primary', Path: '/media/old.jpg', Width: 100, Height: 200 }];
  await assert.rejects(
    denied.service.saveImage(testDouble<NonNullable<Parameters<typeof denied.service.saveImage>[0]>>(denied.loaded), deniedImages, source),
    { code: 'permission-denied' },
  );
  assert.equal(deniedImages[0].Path, '/media/poster.png');
  assert.deepEqual(denied.files.get('/media/poster.png'), source.bytes);
  assert.equal(denied.active.size, 0);

  const internalDenied = fixture(t, { deleteFailure: Object.assign(new Error('Internal delete unsupported'), { code: 'not-supported' }) });
  const internalImages = [{ Type: 'Primary', Path: internal + '/old.jpg', Width: 100, Height: 200 }];
  await assert.rejects(
    internalDenied.service.saveImage(testDouble<NonNullable<Parameters<typeof internalDenied.service.saveImage>[0]>>(internalDenied.loaded), internalImages, source),
    { code: 'not-supported' },
  );
  assert.equal(internalImages[0].Path, '/media/poster.png');
  assert.equal(internalDenied.active.size, 0);
});
