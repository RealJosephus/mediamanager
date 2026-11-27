import type { LoadedImageRow } from '../../src/images/service.js';
import type { MetadataImages } from '../../src/metadata/images.js';
import { requireFixture } from '../helpers/required-fixture.ts';

import { testDouble } from '../helpers/test-double.ts';

import { listeningPort } from '../helpers/listening-port.ts';
import { testFileSystem } from '../storage/plugin-files.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { fstatSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ImageService } from '../../src/images/service.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { readItemImageRows } from '../../src/library/image-order.js';
import { createPostgresTestDatabase, postgresTestRow } from '../database/postgres-fixture.ts';

const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
const stamp = '2024-01-01T00:00:00Z';
type LoadedImageState = Awaited<ReturnType<ImageService['load']>>;
type MetadataImageStat = Awaited<ReturnType<LoadedImageState['imageAssets']['stat']>>;
type UpdateImages = Parameters<MetadataImages['updateImages']>;
type SaveRemote = Parameters<MetadataImages['saveRemote']>;

test('PostgreSQL image persistence uses two set writes and publishes its committed baseline before releasing the writer', async t => {
  const database = await createPostgresTestDatabase(t, 'image_writes');
  const store = new DomainStore<import('../../src/database/postgres.js').PostgresDatabase>(database);
  const itemId = '11111111-1111-1111-1111-111111111111';
  await database.insert('BaseItems', postgresTestRow('BaseItems', {
    Id: itemId, Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Name: 'Image owner',
  }));
  await database.insertBatch('BaseItemImageInfos', [
    { Id: '21111111-1111-1111-1111-111111111111', ItemId: itemId, ImageType: 0,
      Path: '/old.jpg', DateModified: stamp, Width: 10, Height: 20, Blurhash: null },
    { Id: '31111111-1111-1111-1111-111111111111', ItemId: itemId, ImageType: 4,
      Path: '/removed.png', DateModified: stamp, Width: 30, Height: 40, Blurhash: null },
  ]);
  let rows = await store.run(db => readItemImageRows(db, itemId));
  let writerActive = false, publications = 0;
  const calls: Array<string[] | (string | number)[]> = [], write = store.serializeWrites.bind(store), transact = store.transaction.bind(store);
  store.serializeWrites = (operation, options) => write(async db => {
    writerActive = true;
    try { return await operation(db); }
    finally { writerActive = false; }
  }, options);
  store.transaction = (operation, options) => transact(async db => {
    const remove = db.deleteWhere.bind(db), insert = db.insertBatch.bind(db);
    db.deleteWhere = async (table, where) => { calls.push(['deleteWhere', table]); return remove(table, where); };
    db.insertBatch = async (table, values) => { calls.push(['insertBatch', table, values.length]); return insert(table, values); };
    try { return await operation(db); }
    finally { db.deleteWhere = remove; db.insertBatch = insert; }
  }, options);
  const loaded = {
    item: { Id: itemId },
    images: [
      { Id: rows[0].Id, Type: 'Primary', Path: '/new.jpg', DateModified: stamp, Width: 50, Height: 60 },
      { Type: 'Logo', Path: '/new.png', DateModified: stamp, Width: 70, Height: 80 },
    ],
  };
  Object.defineProperty(loaded, 'rows', {
    get: () => rows,
    set: value => {
      assert.equal(writerActive, true, 'the committed baseline must publish inside the writer boundary');
      publications++;
      rows = value;
    },
  });
  const service = new ImageService(testDouble<NonNullable<ConstructorParameters<typeof ImageService>[0]>>({fileSystem: testFileSystem,  store, processor: testDouble<import('../../src/images/processor.js').ImageProcessor>({}), metadataImages: testDouble<import('../../src/metadata/images.js').MetadataImages>({ async close() {} }), metadataUpdates: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof ImageService>[0]>["metadataUpdates"]>>({}) }));
  t.after(() => service.close());
  await service.persist(testDouble<NonNullable<Parameters<typeof service.persist>[0]>>(loaded));
  assert.deepEqual(calls, [
    ['deleteWhere', 'BaseItemImageInfos'], ['insertBatch', 'BaseItemImageInfos', 2],
  ]);
  assert.equal(publications, 1);
  assert.equal(loaded.images.every(image => typeof image.Id === 'string'), true);
  assert.deepEqual(rows.map(row => row.Path), ['/new.jpg', '/new.png']);
  assert.deepEqual(await store.run(db => readItemImageRows(db, itemId)), rows);
});

test('image shutdown waits for delayed VFS handle cleanup', { timeout: 30000 }, async t => {
  const opened = Promise.withResolvers<void>(), cleanupStarted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const sent = Promise.withResolvers(), clientFinished = Promise.withResolvers<Error | void>();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'image-shutdown-'));
  const filename = path.join(directory, 'image.png');
  await writeFile(filename, Buffer.from([137]));
  let closeStarted = false, closeFinished = false, serviceFinished = false;
  const service = new ImageService(testDouble<NonNullable<ConstructorParameters<typeof ImageService>[0]>>({fileSystem: testFileSystem,  processor: testDouble<import('../../src/images/processor.js').ImageProcessor>({ async process() { return { original: true, path: filename, mimeType: 'image/png', dateModified: stamp }; } }) }));
  const image = { Path: filename, Type: 'Primary', DateModified: stamp };
  const loaded = { item: {}, imageAssets: {
    async stat() { return { size: 1n, modified: stamp }; },
    async openRead(_path: unknown, { signal }: { signal: AbortSignal }) {
      const file = await testFileSystem.open(filename, 'r'), descriptor = file.fd;
      return {
        stream: (async function* () {
          try {
            const bytes = Buffer.alloc(1);
            assert.equal((await file.read(bytes, 0, 1, 0)).bytesRead, 1);
            assert.deepEqual(bytes, Buffer.from([137]));
          } catch (error) { opened.reject(error); throw error; }
          await new Promise<never>((_resolve, reject) => {
            const abort = () => reject(signal.reason);
            if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
            opened.resolve();
          });
        })(),
        async close() {
          closeStarted = true; cleanupStarted.resolve(); await release.promise;
          await file.close();
          assert.throws(() => fstatSync(descriptor), { code: 'EBADF' });
          closeFinished = true;
        },
      };
    },
  } };
  const server = createServer((incoming, response) => {
    service.result({ loaded: testDouble<NonNullable<NonNullable<Parameters<typeof service.result>[0]>["loaded"]>>(loaded), image, options: {}, context: { query: new URLSearchParams() }, index: 0 }).send(incoming, response)
      .then(sent.resolve, error => { opened.reject(error); cleanupStarted.reject(error); sent.reject(error); response.destroy(); });
  });
  sent.promise.catch(() => {}); cleanupStarted.promise.catch(() => {});
  let client: ReturnType<typeof request>;
  t.after(async () => {
    release.resolve(); client?.destroy();
    await service.close();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  client = request(`http://127.0.0.1:${listeningPort(server)}`, response => {
    response.resume(); response.once('close', () => clientFinished.resolve());
  });
  client.once('error', error => clientFinished.resolve(error)); client.end();
  await opened.promise;
  const stopping = service.close().then(() => { serviceFinished = true; });
  try {
    await cleanupStarted.promise;
    assert.equal(closeStarted, true); assert.equal(closeFinished, false); assert.equal(serviceFinished, false);
  } finally { release.resolve(); await Promise.all([sent.promise, stopping, clientFinished.promise]); }
  assert.equal(closeFinished, true); assert.equal(serviceFinished, true);
});

test('image shutdown waits for image-info persistence before returning', async () => {
  const persisting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let persisted = false, stopped = false;
  const service = new ImageService(testDouble<NonNullable<ConstructorParameters<typeof ImageService>[0]>>({fileSystem: testFileSystem,  processor: testDouble<import('../../src/images/processor.js').ImageProcessor>({}), metadataImages: testDouble<import('../../src/metadata/images.js').MetadataImages>({ async close() {}, async updateImages(_context: import('../../src/metadata/images.js').MetadataImageContext, _images: Parameters<NonNullable<NonNullable<import('../../src/metadata/images.js').MetadataImages>["updateImages"]>>[1], { persistImages }: { persistImages: () => unknown }) { await persistImages(); return true; } }) }));
  const image: LoadedImageRow = { Id: 'image', Path: '/image.png', Type: 'Primary', DateModified: stamp, Width: 1, Height: 1, Blurhash: Buffer.from('hash') };
  service.load = async () => testDouble<LoadedImageState>({
    item: { Id: 'item', Path: '/movie.mkv' }, images: [image],
    imageAssets: { async stat() { return testDouble<NonNullable<MetadataImageStat>>({ size: 12n }); } },
  });
  service.persistImages = async () => { persisting.resolve(); await release.promise; persisted = true; };
  const info = service.info('item'); await persisting.promise;
  const stopping = service.close().then(() => { stopped = true; });
  try { await nextTurn(); assert.equal(stopped, false); assert.equal(persisted, false); }
  finally { release.resolve(); await stopping; }
  assert.equal(persisted, true); assert.equal((await info)[0].Size, 12n);
});

test('image shutdown cancels a same-item update waiting behind an active update', async () => {
  const entered = Promise.withResolvers<void>();
  let updates = 0;
  const service = new ImageService(testDouble<NonNullable<ConstructorParameters<typeof ImageService>[0]>>({fileSystem: testFileSystem,  processor: testDouble<import('../../src/images/processor.js').ImageProcessor>({}), metadataImages: testDouble<import('../../src/metadata/images.js').MetadataImages>({
    async close() {},
    async updateImages(_context: UpdateImages[0], _images: UpdateImages[1], options?: UpdateImages[2]) {
      const signal = requireFixture(options?.signal, 'image update signal');
      updates++; entered.resolve();
      return await new Promise<never>((_resolve, reject) => {
        const abort = () => reject(signal.reason);
        if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
      });
    },
  }) }));
  const image = { Id: 'remote', Path: 'https://fixture/image.png', Type: 'Primary' as const, DateModified: stamp };
  service.load = async () => testDouble<LoadedImageState>({ item: { Id: 'item', Path: '/movie.mkv' }, images: [structuredClone(image)] });
  const first = assert.rejects(service.info('item'), { name: 'AbortError' });
  await entered.promise;
  const second = assert.rejects(service.info('item'), { name: 'AbortError' });
  await nextTurn();
  await service.close();
  await Promise.all([first, second]);
  assert.equal(updates, 1);
});

for (const failure of [403, 404, 500]) test(`remote image HTTP ${failure} follows native removal and retry rules`, async () => {
  const calls: string[] = [], saves: Array<LoadedImageRow []> = [];
  const original = { Id: 'remote', Path: 'https://invalid.example/one.png|https://invalid.example/two.png', Type: 'Primary' };
  const retained = { Id: 'retained', Path: '/backdrop.png', Type: 'Backdrop' };
  const loaded = { item: { Id: 'fixture' }, images: [original, retained] };
  const service = new ImageService(testDouble<NonNullable<ConstructorParameters<typeof ImageService>[0]>>({fileSystem: testFileSystem,  processor: testDouble<import('../../src/images/processor.js').ImageProcessor>({}), metadataImages: testDouble<import('../../src/metadata/images.js').MetadataImages>({ async close() {}, async saveRemote(_loaded, _images, image) { calls.push(image.Url!); throw Object.assign(new Error('Synthetic HTTP failure'), { code: 'http-error', status: failure }); }, async updateImages() { return false; } }) }));
  service.persist = async current => { saves.push(structuredClone(current.images)); };
  await assert.rejects(Reflect.apply(service.localize, service, [loaded, original, 0]));
  if (failure === 500) { assert.deepEqual(calls, ['https://invalid.example/one.png']); assert.deepEqual(loaded.images, [original, retained]); assert.deepEqual(saves, []); }
  else { assert.deepEqual(calls, ['https://invalid.example/one.png', 'https://invalid.example/two.png']); assert.deepEqual(loaded.images, [retained]); assert.deepEqual(saves, [[retained]]); }
  await service.close();
});

test('remote image fallback persists the successful replacement after a missing URL', async () => {
  const calls: Array<string> = []; let saved = false, updated = false;
  const controller = new AbortController(), blurhash = Buffer.from('Synthetic blurhash');
  const image = { Id: 'remote', Path: 'https://invalid.example/missing.png|https://invalid.example/found.png', Type: 'Primary' as const };
  const loaded = testDouble<LoadedImageState>({ item: { Id: 'fixture' }, images: [image] });
  const service = new ImageService(testDouble<NonNullable<ConstructorParameters<typeof ImageService>[0]>>({fileSystem: testFileSystem,  processor: testDouble<import('../../src/images/processor.js').ImageProcessor>({}), metadataImages: testDouble<import('../../src/metadata/images.js').MetadataImages>({ async close() {}, async saveRemote(_loaded: SaveRemote[0], images: SaveRemote[1], requested: SaveRemote[2], { index }: NonNullable<SaveRemote[3]> = {}) {
    calls.push(requested.Url!); assert.equal(index, 0);
    if (calls.length === 1) throw Object.assign(new Error('Missing'), { code: 'http-error', status: 404 });
    images[0].Path = '/saved.png';
    return [];
  }, async updateImages(context: UpdateImages[0], images: UpdateImages[1], { signal, forceUpdate }: NonNullable<UpdateImages[2]> = {}) {
    assert.deepEqual(context.item, loaded.item); assert.deepEqual((context.context! as object & Record<string, unknown>).images, loaded.images); assert.deepEqual(images, loaded.images); assert.equal(signal, undefined); assert.equal(forceUpdate, true);
    assert.equal(images[0].Path, '/saved.png'); assert.equal(saved, false);
    Object.assign(images[0], { Width: 8, Height: 6, Blurhash: blurhash }); updated = true;
    return true;
  } }) }));
  service.persist = async current => {
    assert.equal(updated, true); assert.equal(current.images[0].Path, '/saved.png');
    assert.equal(current.images[0].Width, 8); assert.equal(current.images[0].Height, 6); assert.deepEqual(current.images[0].Blurhash, blurhash); saved = true;
  };
  assert.equal((await service.localize(loaded, image, 0, controller.signal))!.Path, '/saved.png'); assert.equal(saved, true); assert.equal(calls.length, 2);
  await service.close();
});

test('remote image localization keeps unrelated item updates concurrent', async () => {
  let active = 0, peak = 0, release;
  const ready = Promise.withResolvers<void>(), blocked = new Promise(resolve => { release = resolve; });
  const metadataImages = {
    async close() {},
    async saveRemote(loaded: SaveRemote[0], images: SaveRemote[1]) {
      active++; peak = Math.max(peak, active); if (active === 2) ready.resolve();
      await blocked; images[0].Path = `/${loaded.item.Id}.png`; active--;
      return [];
    },
    async updateImages() { return false; },
  };
  const service = new ImageService(testDouble<NonNullable<ConstructorParameters<typeof ImageService>[0]>>({fileSystem: testFileSystem,  processor: testDouble<import('../../src/images/processor.js').ImageProcessor>({}), metadataImages: testDouble<import('../../src/metadata/images.js').MetadataImages>(metadataImages) }));
  service.persist = async () => {};
  const make = (Id: string) => {
    const image = { Id: `${Id}-image`, Path: `https://fixture/${Id}.png`, Type: 'Primary' as const };
    return { loaded: testDouble<LoadedImageState>({ item: { Id }, images: [image] }), image };
  };
  const first = make('first'), second = make('second');
  const tasks = [service.localize(first.loaded, first.image, 0), service.localize(second.loaded, second.image, 0)];
  let timeout: NodeJS.Timeout | undefined;
  try { await Promise.race([ready.promise, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Unrelated image updates were serialized.')), 1000); })]); }
  finally { clearTimeout(timeout); }
  release!();
  const localized = await Promise.all(tasks);
  assert.equal(peak, 2); assert.deepEqual(localized.map(image => image!.Path), ['/first.png', '/second.png']);
  await service.close();
});

test('closed image service rejects new profile lookups before touching persistence', async () => {
  let reads = 0;
  const service = new ImageService(testDouble<NonNullable<ConstructorParameters<typeof ImageService>[0]>>({fileSystem: testFileSystem,  processor: testDouble<import('../../src/images/processor.js').ImageProcessor>({}), store: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof ImageService>[0]>['store']>>({ async run() { reads++; return []; } }) }));
  await service.close();
  await assert.rejects(async () => service.user({ userId: '11111111-1111-1111-1111-111111111111' }, (({ auth: {} }) as unknown as NonNullable<Parameters<typeof service.user>[1]>)), { name: 'AbortError' });
  assert.equal(reads, 0);
});
