import { registerFixtureNfo } from '../helpers/installed-nfo.ts';

import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { defaultNfoConfiguration } from '../../plugins/nfo/configuration.js';
import { testFileSystem } from '../storage/plugin-files.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { setupChildrenFixture } from './children-fixture.ts';
import { applyNativeItemValues } from '../../src/library/native-item-entity.js';
import { MetadataImages } from '../../src/metadata/images.js';
import { MetadataRefreshHost } from '../../src/metadata/refresh-host.js';
import { MetadataUpdateHost } from '../../src/metadata/update-host.js';
import { ItemUpdateType } from '../../src/metadata/save-manager.js';
import { MetadataRegistry } from '../../src/metadata/registry.js';
import { readNfoSaveXml, writeNfoXmlNode } from '../../plugins/nfo/partial-xml.js';
import { MetadataImageAssets } from '../../src/metadata/image-assets.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';

const id = '22222222-2222-2222-2222-222222222222';
const root = 'Z:\\ImageRefresh';
const signal = new AbortController().signal;
const row = (Type: string, Path: string) => ({ Type, Path, DateModified: '0001-01-01 00:00:00', Width: 0, Height: 0, Blurhash: null });

async function assetsFixture(t: import('node:test').TestContext) {
  const storage = new StorageRegistry();
  storage.registerType('memory', () => new MemoryStorageAdapter());
  await storage.createInstance('images', 'memory', {});
  const vfs = new VirtualFileSystem(storage);
  vfs.mount({ path: '/images', instanceId: 'images', capabilities: { create: true, replace: true, delete: true } });
  const identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: root, accessRoot: '/images', style: 'windows', returnAccess: 'isolated image refresh fixture' });
  const assets = new MetadataImageAssets({fileSystem: testFileSystem,  vfs, identityMap, metadataPath: path.win32.join(root, 'metadata') });
  t.after(() => storage.close());
  return { assets, vfs };
}

test('remote image refresh uses native language order, limits, minimum width and lazy replacement', async () => {
  const service = new MetadataImages();
  const loaded = {
    item: { Id: id, Type: 'Movie', Path: 'https://isolated.invalid/movie', IsFileProtocol: false, SupportsLocalMetadata: false, MetadataLanguage: 'de' },
    libraryOptions: { TypeOptions: [{ Type: 'Movie', ImageOptions: [{ Type: 'Primary', Limit: 1, MinWidth: 10 }, { Type: 'Backdrop', Limit: 2, MinWidth: 100 }] }] },
  };
  const images = [row('Primary', 'https://old.invalid/poster'), row('Backdrop', 'https://old.invalid/backdrop-1'), row('Backdrop', 'https://old.invalid/backdrop-2')];
  const provider = {
    imageSource: 'remote', name: 'Fixture', imageTypes: ['Primary', 'Backdrop'],
    async getImages() {
      return [
        { Type: 'Primary', Url: 'https://new.invalid/en-best', Language: 'en', Width: 2000, CommunityRating: 10, VoteCount: 100 },
        { Type: 'Primary', Url: 'https://new.invalid/de-low', Language: 'de', Width: 2000, CommunityRating: 7, VoteCount: 10 },
        { Type: 'Primary', Url: 'https://new.invalid/de-best', Language: 'de', Width: 2000, CommunityRating: 8, VoteCount: 20 },
        { Type: 'Backdrop', Url: 'https://new.invalid/de-backdrop', Language: 'de', Width: 1920, CommunityRating: 8, VoteCount: 5 },
        { Type: 'Backdrop', Url: 'https://new.invalid/no-language', Language: null, Width: 1920, CommunityRating: 1, VoteCount: 1 },
        { Type: 'Backdrop', Url: 'https://new.invalid/en-backdrop', Language: 'en', Width: 1920, CommunityRating: 10, VoteCount: 100 },
        { Type: 'Backdrop', Url: 'https://new.invalid/too-small', Language: null, Width: 99, CommunityRating: 10, VoteCount: 100 },
      ];
    },
  };
  const result = await service.refreshProviders(testDouble<import('../../src/metadata/images.js').MetadataImageContext>(loaded), images, [testDouble<NonNullable<NonNullable<Parameters<typeof service.refreshProviders>[2]>[0]>>(provider)], { ImageRefreshMode: 'FullRefresh', ReplaceAllImages: true, signal });
  assert.deepEqual(result, { changed: true, failures: 0, errorMessage: undefined });
  assert.deepEqual(images.map(image => [image.Type, image.Path]), [
    ['Primary', 'https://new.invalid/de-best'],
    ['Backdrop', 'https://new.invalid/no-language'],
    ['Backdrop', 'https://new.invalid/de-backdrop'],
  ]);

  const retained = [row('Primary', 'https://old.invalid/retained')];
  const empty = { imageSource: 'remote', name: 'Empty', imageTypes: ['Primary'], getImages: async () => [] };
  assert.deepEqual(await service.refreshProviders(testDouble<import('../../src/metadata/images.js').MetadataImageContext>(loaded), retained, [testDouble<NonNullable<NonNullable<Parameters<typeof service.refreshProviders>[2]>[0]>>(empty)], { ImageRefreshMode: 'FullRefresh', ReplaceAllImages: true, signal }), { changed: false, failures: 0, errorMessage: undefined });
  assert.equal(retained[0].Path, 'https://old.invalid/retained');
});

test('Default with ReplaceAllImages queries providers without replacing an existing image', async () => {
  const service = new MetadataImages();
  const loaded = { item: { Id: id, Type: 'Movie', IsFileProtocol: false, MetadataLanguage: 'en' }, libraryOptions: {} };
  const images = [row('Primary', 'https://old.invalid/poster')];
  let calls = 0;
  const provider = { imageSource: 'remote', name: 'Fixture', imageTypes: ['Primary'], getImages: async () => { calls++; return [{ Type: 'Primary', Url: 'https://new.invalid/poster' }]; } };
  assert.deepEqual(await service.refreshProviders(testDouble<import('../../src/metadata/images.js').MetadataImageContext>(loaded), images, [testDouble<NonNullable<NonNullable<Parameters<typeof service.refreshProviders>[2]>[0]>>(provider)], { ImageRefreshMode: 'Default', ReplaceAllImages: true, signal }), { changed: false, failures: 0, errorMessage: undefined });
  assert.equal(calls, 1);
  assert.equal(images[0].Path, 'https://old.invalid/poster');
});

test('file-backed providers own image responses and stop one type after a non-retryable status', async t => {
  const { assets } = await assetsFixture(t);
  let globalFetches = 0;
  const service = new MetadataImages({ fetch: async () => { globalFetches++; throw new Error('Global image fetch must not run.'); } });
  const bytes = Buffer.from('fixed provider image');
  const calls: Array<string> = []; let closed = 0;
  const response = (status: number, body?: Buffer<ArrayBuffer>) => ({
    status, ok: status >= 200 && status < 300,
    headers: { get: (name: string) => name.toLowerCase() === 'content-type' ? 'image/png' : name.toLowerCase() === 'content-length' && body ? String(body.length) : null },
    arrayBuffer: async () => Uint8Array.from(body ?? []).buffer,
    body: { cancel: async () => { closed++; } },
  });
  const provider = {
    imageSource: 'remote', name: 'Fixture', imageTypes: ['Primary', 'Logo'],
    async getImages() {
      return [
        { Type: 'Primary', Url: 'https://provider.invalid/missing.png' },
        { Type: 'Primary', Url: 'https://provider.invalid/poster.png' },
        { Type: 'Logo', Url: 'https://provider.invalid/broken.png' },
        { Type: 'Logo', Url: 'https://provider.invalid/must-not-run.png' },
      ];
    },
    async getImageResponse(url: string) {
      calls.push(url);
      if (url.endsWith('missing.png')) return response(403);
      if (url.endsWith('broken.png')) return response(500);
      return response(200, bytes);
    },
  };
  const loaded = {
    item: { Id: id, Type: 'Movie', Path: path.win32.join(root, 'movie.mkv'), IsFileProtocol: true, SupportsLocalMetadata: true, IsInMixedFolder: true },
    imageAssets: assets, metadataPath: path.win32.join(root, 'metadata'), saveLocalMetadataEnabled: true,
    capturePathScope() { return { metadataPath: this.metadataPath, imageAssets: this.imageAssets }; },
    globalOptions: {}, nfoConfiguration: {}, libraryOptions: { TypeOptions: [{ Type: 'Movie', ImageOptions: [{ Type: 'Primary', Limit: 1 }, { Type: 'Logo', Limit: 1 }] }] },
  };
  const images: import('../../src/metadata/images.js').MetadataImageRow[] = [];
  const result = await service.refreshProviders(loaded, images, [testDouble<NonNullable<NonNullable<Parameters<typeof service.refreshProviders>[2]>[number]>>(provider)], { signal });
  assert.deepEqual(result, { changed: true, failures: 0, errorMessage: undefined });
  assert.deepEqual(calls, ['https://provider.invalid/missing.png', 'https://provider.invalid/poster.png', 'https://provider.invalid/broken.png']);
  assert.equal(closed, 3);
  assert.equal(globalFetches, 0);
  assert.deepEqual(images.map(image => image.Type), ['Primary']);
  assert.deepEqual(await assets.read(images[0].Path), bytes);
});

test('NFO saves the remote stub and then rewrites its local path during independent conversion persistence', async t => {
  const { assets, vfs } = await assetsFixture(t);
  const registry = new MetadataRegistry();
  const spoolRoot = await mkdtemp(path.join(os.tmpdir(), 'image-refresh-spool-'));
  t.after(async () => { assert.equal(path.dirname(spoolRoot), path.resolve(os.tmpdir()));
    assert.ok(path.basename(spoolRoot).startsWith('image-refresh-spool-')); await rm(spoolRoot, { recursive: true, force: true }); });
  registerFixtureNfo(registry, {fileSystem: testFileSystem,  vfs, spoolRoot, getConfiguration: () => ({ ...defaultNfoConfiguration(), SaveImagePathsInNfo: true }) });
  const bytes = Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex');
  const images = [row('Primary', 'https://provider.invalid/poster.png')];
  const item = { Id: id, Type: 'Movie', Name: 'Fixture', Path: path.win32.join(root, 'movie.mkv'), IsFileProtocol: true,
    SupportsLocalMetadata: true, IsInMixedFolder: true, ProviderIds: {} };
  const loaded = { item, imageAssets: assets, metadataPath: path.win32.join(root, 'metadata'), saveLocalMetadataEnabled: true,
    capturePathScope() { return { metadataPath: this.metadataPath, imageAssets: this.imageAssets }; },
    getLocalAlternateVersionIds: async () => [],
    globalOptions: {}, nfoConfiguration: {}, libraryOptions: { MetadataSavers: ['Nfo'] },
    context: { accessPath: '/images/movie.mkv', images, people: [], mediaStreams: [] } };
  const manager = new MetadataImages({ lookup: async () => ['93.184.216.34'],
    fetch: async () => new Response(bytes, { headers: { 'content-type': 'image/png' } }) });
  const saverPaths: Array<string> = [], persistedPaths: Array<string | null | undefined> = [];
  class ControlledUpdates extends MetadataUpdateHost {
    override async update(context: import('../../src/metadata/update-host.js').MetadataRepositoryContext, result: { Item: typeof item; Images: Array<{ Type: string; Path: string; DateModified: string; Width: number; Height: number; Blurhash: null; }> }, reason: number, options = {}) {
      saverPaths.push(result.Images[0].Path);
      return super.update(context, result, reason, { ...options,
        persistImages: async (_updated, current) => { assert.equal(current[0].Path, path.win32.join(root, 'movie-poster.png')); },
        persist: async (_updated, actual) => { persistedPaths.push(actual.Images![0].Path); } });
    }
  }
  const updates = new ControlledUpdates({ registry, store: testDouble<NonNullable<import('../../src/metadata/persistence.js').MetadataStore>>({}), images: manager, now: () => '2026-09-27T12:00:00Z' });
  await updates.update(loaded, { Item: item, Images: images }, ItemUpdateType.ImageUpdate);
  const handle = await vfs.openRead('/images/movie.nfo');
  let nfo: string;
  try { const chunks: Array<Uint8Array<ArrayBuffer | SharedArrayBuffer>> = []; for await (const chunk of handle.stream) chunks.push(chunk); nfo = Buffer.concat(chunks).toString(); } finally { await handle.close(); }
  const localPath = path.win32.join(root, 'movie-poster.png');
  assert.deepEqual(saverPaths, ['https://provider.invalid/poster.png', localPath]);
  assert.deepEqual(persistedPaths, [localPath, localPath]);
  assert.ok(nfo.includes(`<poster>${localPath}</poster>`));
  assert.deepEqual(await assets.read(localPath), bytes);
});

for (const mode of ['io', 'invalid-nfo-text', 'type-error', 'metadata-conflict']) test(
  `a converted image retains its bytes and save prefix across ${mode}`, async t => {
    const { assets } = await assetsFixture(t);
    const bytes = await readFile(new URL('../images/fixtures/processor/original-http.png', import.meta.url));
    const remotePath = 'https://provider.invalid/original.png', localPath = path.win32.join(root, 'movie-poster.png');
    const images = [row('Primary', remotePath)], calls: string[] = [], logs: Array<{ name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown }> = [] as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }[];
    const service = new MetadataImages({
      lookup: async () => ['93.184.216.34'],
      fetch: async url => {
        assert.equal(url, remotePath); calls.push('fetch');
        return new Response(bytes, { headers: { 'content-type': 'image/png' } });
      },
      logger: { error: error => logs.push({ name: failureProperty(error, 'name'), message: failureProperty(error, 'message'),
        code: failureProperty(error, 'code'), status: failureProperty(error, 'status'), stack: failureProperty(error, 'stack') }) },
    });
    t.after(() => service.close());
    const loaded = {
      item: { Id: id, Type: 'Movie', Path: path.win32.join(root, 'movie.mkv'), IsFileProtocol: true,
        SupportsLocalMetadata: true, IsInMixedFolder: true },
      imageAssets: assets, metadataPath: path.win32.join(root, 'metadata'), saveLocalMetadataEnabled: true,
      capturePathScope() { return { metadataPath: this.metadataPath, imageAssets: this.imageAssets }; },
      onImageRemoteChange: async () => {
        calls.push('independent-save');
        assert.equal(images[0].Path, localPath); assert.deepEqual(await assets.read(localPath), bytes);
        if (mode === 'invalid-nfo-text') {
          const document = readNfoSaveXml('<extension>prefix &#x1; suffix</extension>');
          assert.equal(document.error, null);
          try { writeNfoXmlNode(document.root!); }
          catch (error) { assert.equal(failureProperty(error, 'code'), 'invalid-nfo-text'); throw error; }
          assert.fail('An invalid XML character must fail before the file is replaced.');
        }
        if (mode === 'io') throw Object.assign(new Error('Controlled remote save I/O failure.'), { code: 'io' });
        if (mode === 'metadata-conflict') throw Object.assign(new Error('Image records changed before saving.'),
          { code: 'metadata-conflict', status: 409 });
        throw new TypeError('A callback violated its metadata contract.');
      },
    };
    let persisted = null as Array<{ Type: string; Path: string; DateModified: string; Width: number; Height: number; Blurhash: null; }> | null;
    const update = () => service.updateImages(loaded, images, { signal, persistImages: async current => {
      calls.push('image-commit'); persisted = structuredClone(current);
    } });
    if (mode === 'io' || mode === 'invalid-nfo-text') {
      assert.equal(await update(), true);
      assert.deepEqual(calls, ['fetch', 'independent-save', 'image-commit']);
      assert.deepEqual(persisted, images);
    } else {
      await assert.rejects(update, error => mode === 'metadata-conflict'
        ? failureProperty(error, 'code') === 'metadata-conflict' && failureProperty(error, 'status') === 409
        : failureProperty(error, 'message') === 'A callback violated its metadata contract.');
      assert.deepEqual(calls, ['fetch', 'independent-save']); assert.equal(persisted, null);
    }
    t.diagnostic(JSON.stringify({ mode, logs, images }));
    assert.equal(images.length, 1); assert.equal(images[0].Path, localPath);
    assert.deepEqual(await assets.read(localPath), bytes);
    assert.deepEqual(await service.processor.getImageSize(bytes, localPath, { signal }), { Width: 1, Height: 1 });
  });

test('media-side local artwork is registered before remote replacement and protects its image type', async t => {
  const { assets } = await assetsFixture(t);
  const poster = path.win32.join(root, 'movie-poster.png');
  await assets.write(poster, Buffer.from('local poster'));
  const candidate = { ...await assets.stat(poster), Type: 'Primary' };
  const initialOptions = { ReplaceAllImages: true };
  const options: NonNullable<Parameters<MetadataImages['merge']>[4]> = initialOptions;
  const images: import('../../src/metadata/images.js').MetadataImageRow[] = [];
  const loaded = { item: { Id: id, Type: 'Movie', Path: path.win32.join(root, 'movie.mkv'), IsFileProtocol: true }, imageAssets: assets };
  assert.equal(await new MetadataImages().merge(images, [candidate], testDouble<import('../../src/metadata/images.js').MetadataImageContext>(loaded), signal, options), true);
  assert.equal(options.ReplaceAllImages, false);
  assert.equal(options.ReplaceImages!.includes('Primary'), false);
  assert.equal(images[0].Path, poster);
});

test('provider listing failures become empty results, while provider execution failures are counted', async () => {
  const errors: unknown[] = [];
  const service = new MetadataImages({ logger: { error: error => errors.push(failureProperty(error, 'message')) } });
  const loaded = { item: { Id: id, Type: 'Movie', IsFileProtocol: false }, libraryOptions: {} };
  const unavailable = await service.refreshProviders(testDouble<import('../../src/metadata/images.js').MetadataImageContext>(loaded), [], [testDouble<NonNullable<NonNullable<Parameters<typeof service.refreshProviders>[2]>[number]>>({ imageSource: 'remote', name: 'Unavailable', imageTypes: ['Primary'], getImages: async () => { throw new Error('unreachable'); } })], { signal });
  assert.deepEqual(unavailable, { changed: false, failures: 0, errorMessage: undefined });
  const broken = { imageSource: 'remote', name: 'Broken', get imageTypes(): never { throw new Error('broken supported types'); } };
  assert.deepEqual(await service.refreshProviders(testDouble<import('../../src/metadata/images.js').MetadataImageContext>(loaded), [], [testDouble<NonNullable<NonNullable<Parameters<typeof service.refreshProviders>[2]>[0]>>(broken)], { signal }), { changed: false, failures: 1, errorMessage: 'broken supported types' });
  assert.deepEqual(errors, ['unreachable', 'broken supported types']);
  let calls = 0;
  const missing = { item: { Id: id, Type: 'Episode', IsMissingEpisode: true, IsFileProtocol: false }, libraryOptions: {} };
  assert.deepEqual(await service.refreshProviders(testDouble<import('../../src/metadata/images.js').MetadataImageContext>(missing), [], [testDouble<NonNullable<NonNullable<Parameters<typeof service.refreshProviders>[2]>[number]>>({ imageSource: 'remote', name: 'Episode', imageTypes: ['Primary'], getImages: async () => { calls++; return []; } })], { signal }), { changed: false, failures: 0, errorMessage: undefined });
  assert.equal(calls, 0);
});

test('full image refresh runs independently, prioritizes the identified provider and preserves URL stubs', async t => {
  const fixture = await setupChildrenFixture(t);
  const item = { Id: id, Type: 'Movie', Path: 'https://isolated.invalid/movie', IsFileProtocol: false, SupportsLocalMetadata: false, IsLocked: false,
    DateLastRefreshed: '2024-01-01 00:00:00', MetadataLanguage: 'en', ProviderIds: {} };
  const calls: string[] = [];
  const providers = [
    { imageSource: 'remote', name: 'Other', imageTypes: ['Primary'], getImages: async () => { calls.push('Other'); return [{ Type: 'Primary', Url: 'https://other.invalid/poster' }]; } },
    { imageSource: 'remote', name: 'Chosen', imageTypes: ['Primary'], getImages: async () => { calls.push('Chosen'); return [{ Type: 'Primary', Url: 'https://chosen.invalid/poster' }]; } },
  ];
  const registry = { discover({ kind }: { kind: string }) { return kind === 'image' ? [...providers] : []; } };
  const loaded = { item, lookup: { ProviderIds: {} }, context: { images: [] }, libraryOptions: {}, globalOptions: {}, saveLocalMetadataEnabled: false,
    getLocalAlternateVersionIds: async () => [] };
  let persisted: { result: { Images?: { Type?: string | number; Path?: string; }[];  updateType?: number; options?: undefined | import('../../src/metadata/update-host.js').MetadataRepositoryUpdateOptions<import('../../src/metadata/update-host.js').MetadataRepositoryContext>; }; updateType: number; options: unknown };
  await fixture.seed({ target: 'target', items: [{ ...item, key: 'target', type: 'Movie' }] });
  const loadContext: typeof fixture.loadContext = Object.assign(async (...args: Parameters<typeof fixture.loadContext>) => {
    const actual = await fixture.loadContext(...args);
    applyNativeItemValues(actual.item, item);
    const frame = { ...actual, ...loaded, item: actual.item, lookup: { ProviderIds: {} }, context: { ...actual.context, images: [] } };
    frame.loadDraftContext = (draft) => loadContext(draft.Id, { draft });
    frame.reloadMetadataContext = loadContext;
    return frame;
  }, fixture.loadContext);
  loadContext.withContext = async (reference, options, operation) => {
    const frame = await loadContext(reference, options);
    try { return await operation(frame); } finally { await frame.dispose(); }
  };
  const host = new MetadataRefreshHost(testDouble<NonNullable<ConstructorParameters<typeof MetadataRefreshHost>[0]>>({
    registry: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof MetadataRefreshHost>[0]>["registry"]>>(registry), store: fixture.store, vfs: fixture.vfs, linkedChildren: fixture.linkedChildren, spoolRoot: fixture.spoolRoot, loadContext, now: () => '2026-09-27T12:00:00Z',
    updates: testDouble<MetadataUpdateHost>({ async update(_loaded: Parameters<MetadataUpdateHost['update']>[0], result: unknown, updateType: number, options: Parameters<MetadataUpdateHost['update']>[3]) { persisted = { result: result as NonNullable<typeof persisted>["result"], updateType, options }; return []; } }),
  }));
  try {
    const result = await host.refresh(id, { MetadataRefreshMode: 'None', ImageRefreshMode: 'FullRefresh', SearchResult: { SearchProviderName: 'Chosen' } });
    assert.deepEqual(calls, ['Chosen']);
    assert.equal(result.Failures, 0);
    assert.equal(result.Item!.DateLastRefreshed, '2026-09-27T12:00:00Z');
    assert.equal(Boolean(result.UpdateType & ItemUpdateType.ImageUpdate), true);
    assert.deepEqual(persisted!.result.Images!.map((image) => [image.Type, image.Path]), [['Primary', 'https://chosen.invalid/poster']]);
    assert.equal(Object.hasOwn((persisted!.options as Record<string, unknown>), 'localizeRemoteImages'), false);
  } finally { await host.close(); }
});

test('replacing an existing media-volume poster falls back to internal metadata without failing on read-only media delete', async t => {
  const storage = new StorageRegistry();
  storage.registerType('memory', () => new MemoryStorageAdapter());
  const mediaAdapter = await storage.createInstance('ro-media', 'memory', {});
  const vfs = new VirtualFileSystem(storage);
  vfs.mount({ path: '/media', instanceId: 'ro-media', capabilities: {} });
  const metaRoot = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-ro-poster-meta-'));
  t.after(async () => {
    await storage.close();
    await rm(metaRoot, { recursive: true, force: true });
  });

  const mediaRoot = 'Z:\\ReadOnlyMedia';
  const identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: mediaRoot, accessRoot: '/media', style: 'windows', returnAccess: 'read-only media fixture' });
  const oldBytes = Buffer.from('original-ro-poster-bytes');
  const firstReplacement = await readFile(new URL('../images/fixtures/processor/original-http.png', import.meta.url));
  const secondReplacement = Buffer.from([...firstReplacement, 0x00]);
  await mediaAdapter.write!('/movie.mkv', Buffer.from('video'));
  await mediaAdapter.write!('/poster.jpg', oldBytes);

  const assets = new MetadataImageAssets({ fileSystem: testFileSystem, vfs, identityMap, metadataPath: metaRoot });
  const service = new MetadataImages();
  t.after(() => service.close());

  const oldPath = path.win32.join(mediaRoot, 'poster.jpg');
  const images = [row('Primary', oldPath)];
  const loaded = testDouble<import('../../src/metadata/images.js').ImageSaveContext>({
    item: { Id: id, Type: 'Movie', Path: path.win32.join(mediaRoot, 'movie.mkv'), IsFileProtocol: true, SupportsLocalMetadata: true },
    metadataPath: metaRoot,
    imageAssets: assets,
    saveLocalMetadataEnabled: true,
    globalOptions: { ImageSavingConvention: 'Compatible' },
    capturePathScope: () => ({ metadataPath: metaRoot, imageAssets: assets }),
  });

  // Replacing a poster on a read-only media mount saves into internal metadata and preserves the read-only source file.
  const savedFirst = await service.saveImage(loaded, images, { Type: 'Primary', bytes: firstReplacement, mimeType: 'image/png' }, { signal });
  assert.equal(savedFirst.length, 1);
  assert.ok(savedFirst[0].Path.startsWith(metaRoot));
  assert.equal(images[0].Path, savedFirst[0].Path);
  assert.deepEqual(await assets.read(savedFirst[0].Path), firstReplacement);
  assert.deepEqual(await assets.read(oldPath), oldBytes);

  // A subsequent replacement with a different extension still cleans up the prior internal metadata image.
  const savedSecond = await service.saveImage(loaded, images, { Type: 'Primary', bytes: secondReplacement, mimeType: 'image/jpeg' }, { signal });
  assert.equal(savedSecond.length, 1);
  assert.notEqual(savedSecond[0].Path, savedFirst[0].Path);
  assert.equal(images[0].Path, savedSecond[0].Path);
  assert.deepEqual(await assets.read(savedSecond[0].Path), secondReplacement);
  await assert.rejects(assets.stat(savedFirst[0].Path), { code: 'not-found' });
  assert.deepEqual(await assets.read(oldPath), oldBytes);
});
