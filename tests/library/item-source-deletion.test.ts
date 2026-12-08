
import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { prepareItemSourceDeletion, isSharedVideoContainingDirectory, siblingMediaParts } from '../../src/library/item-source-deletion.js';
import { ExternalDataManager } from '../../src/library/external-data.js';
import { MetadataImageAssets } from '../../src/metadata/image-assets.js';
import { VirtualFileSystem, StorageRegistry, IdentityAccessMap } from '../../src/storage/index.js';
import { createConfiguredStorage } from '../../src/storage-bootstrap.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { StorageError } from '../../src/storage/errors.js';

test('a prepared source operation keeps its original storage target after reconfiguration', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'review-storage-'));
  const filename = path.join(directory, 'storage.json');
  const calls: Array<unknown[]> = [];
  const extension = { type: 'memory', async create(config: Readonly<Record<string, unknown>>) {
    const adapter = new MemoryStorageAdapter();
    await adapter.write('/film.mkv', Buffer.from('fixture'));
    adapter.delete = async name => { calls.push([config.label, name]); };
    return adapter;
  } };
  const plugins: NonNullable<NonNullable<Parameters<typeof createConfiguredStorage>[1]>['plugins']> = {
    directory, entries: () => [], onError: error => { throw error; },
    bind: (_kind, install) => install(extension, 'memory'), subscribe: () => () => {},
  };
  const storage = await createConfiguredStorage(filename, { plugins });
  t.after(async () => { await storage.close(); await rm(filename, { force: true }); await rmdir(directory); });
  const config = (label: string) => ({ instances: [{ id: 'films', type: 'memory', config: { label } }],
    mounts: [{ path: '/movies', instanceId: 'films', root: '/', capabilities: { delete: true } }], prefixes: [] });
  await storage.configure(config('original'));
  const finish = prepareItemSourceDeletion({ item: testDouble<NonNullable<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>["item"]>>({ Path: '/movies/film.mkv' }), accessPath: '/movies/film.mkv',
    vfs: storage.vfs, metadataVfs: storage.metadataVfs, fileLeaf: true });
  await storage.configure(config('replacement'));
  await assert.rejects(finish(), { code: 'version-changed' });
  assert.deepEqual(calls, []);
});

test('a timeout while checking a required media file must reach the caller', async () => {
  const mount = { root: '/' };
  const calls: string[] = [];
  const vfs = {
    resolve: () => ({ mount, path: '/film.mkv', capabilities: { delete: true } }),
    async stat() { calls.push('stat'); throw new StorageError('timeout', 'fixture timeout'); },
    async delete() { calls.push('delete'); }
  };
  const finish = prepareItemSourceDeletion({ item: testDouble<NonNullable<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>["item"]>>({ Path: '/movies/film.mkv' }), accessPath: '/movies/film.mkv', vfs: testDouble<NonNullable<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>["vfs"]>>(vfs), fileLeaf: true });
  await assert.rejects(finish(), { code: 'timeout' });
  assert.deepEqual(calls, ['stat']);
});

for (const sidecar of [false, true]) {
  test(`a mount switch during stat cannot redirect a ${sidecar ? 'sidecar' : 'recursive directory'} deletion`, async () => {
    const mount = { root: '/' }, deleted: unknown[] = [];
    let adapter = {};
    const vfs = {
      resolve: <Value>(path: Value) => ({ adapter, mount, path, capabilities: { delete: true } }),
      list: async () => ({ deletionSafe: true, entries: [{ kind: 'file' as const, name: 'film.srt' }] }),
      async stat(path: string) {
        if (path === (sidecar ? '/movies/film.srt' : '/movies/film')) adapter = {};
        return testDouble<NonNullable<import('../../src/storage/contracts.js').StorageDirectoryEntry>>({ kind: path.endsWith('.mkv') || path.endsWith('.srt') ? 'file' : 'directory' });
      },
      delete: async (path: unknown) => { deleted.push(path); },
    };
    const accessPath = '/movies/film' + (sidecar ? '.mkv' : '');
    const finish = prepareItemSourceDeletion({ item: testDouble<NonNullable<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>["item"]>>({ Path: accessPath }), vfs: testDouble<NonNullable<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>["vfs"]>>(vfs), accessPath, mixed: sidecar, fileLeaf: sidecar });
    await assert.rejects(finish(), { code: 'version-changed' });
    assert.deepEqual(deleted, sidecar ? [accessPath] : []);
  });
}

test('a missing source and an unavailable optional subtitle still allow the other sidecars to be deleted', async () => {
  const mount = { root: '/' }, deleted: unknown[] = [];
  const vfs = {
    resolve: <Value>(path: Value) => ({ mount, path, capabilities: { delete: true } }),
    list: async () => ({ deletionSafe: true, entries: ['film.srt', 'film.nfo'].map(name => ({ kind: 'file' as const, name })) }),
    async stat(path: string) {
      if (path.endsWith('.mkv')) throw new StorageError('not-found', 'Missing media');
      if (path.endsWith('.srt')) throw new StorageError('timeout', 'Unavailable subtitle');
      return testDouble<NonNullable<import('../../src/storage/contracts.js').StorageDirectoryEntry>>({ kind: path === '/movies' ? 'directory' : 'file' });
    },
    delete: async (path: unknown) => { deleted.push(path); },
  };
  const accessPath = '/movies/film.mkv';
  await prepareItemSourceDeletion({ item: testDouble<NonNullable<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>["item"]>>({ Path: accessPath }), accessPath, vfs: testDouble<NonNullable<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>["vfs"]>>(vfs), mixed: true, fileLeaf: true })();
  assert.deepEqual(deleted, ['/movies/film.nfo']);
});

test('non-mixed video source deletion downgrades to file-scoped cleanup when sibling directories or peer videos share the folder', async () => {
  const storage = new StorageRegistry();
  storage.registerType('memory', () => new MemoryStorageAdapter());
  await storage.createInstance('films', 'memory', {});
  const vfs = new VirtualFileSystem(storage);
  vfs.mount({ path: '/movies', instanceId: 'films', root: '/', capabilities: { create: true, replace: true, mkdir: true, delete: true } });

  // Scenario 1: single Movie (IsInMixedFolder: false) alongside an unrelated sibling subdirectory and unowned files (DATA-1).
  await vfs.mkdir('/movies/Action');
  await vfs.mkdir('/movies/Action/SubFilm');
  await vfs.write('/movies/Action/Solo.mkv', Buffer.from('solo'));
  await vfs.write('/movies/Action/Solo.nfo', Buffer.from('solo-nfo'));
  await vfs.write('/movies/Action/notes.txt', Buffer.from('user-notes'));
  await vfs.write('/movies/Action/Guide.pdf', Buffer.from('user-guide'));
  await vfs.write('/movies/Action/SubFilm/SubFilm.mkv', Buffer.from('subfilm'));
  await prepareItemSourceDeletion(testDouble<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>>({
    item: testDouble<NonNullable<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>["item"]>>({ Type: 'Movie', Path: '/movies/Action/Solo.mkv', IsInMixedFolder: false, AdditionalParts: [] }),
    accessPath: '/movies/Action',
    vfs,
    fileLeaf: false,
    mixed: false,
    containingDirectory: { itemAccessPath: '/movies/Action/Solo.mkv', stackedDisc: false, ownedPaths: [] },
  }))();
  await assert.rejects(vfs.stat('/movies/Action/Solo.mkv'), { code: 'not-found' });
  await assert.rejects(vfs.stat('/movies/Action/Solo.nfo'), { code: 'not-found' });
  assert.equal((await vfs.stat('/movies/Action')).kind, 'directory');
  assert.equal((await vfs.stat('/movies/Action/notes.txt')).kind, 'file');
  assert.equal((await vfs.stat('/movies/Action/Guide.pdf')).kind, 'file');
  assert.equal((await vfs.stat('/movies/Action/SubFilm/SubFilm.mkv')).kind, 'file');

  // Scenario 2: multi-version videos sharing a folder preserve surviving version files (DATA-1).
  await vfs.mkdir('/movies/Dual');
  await vfs.write('/movies/Dual/Film - 1080p.mkv', Buffer.from('1080p'));
  await vfs.write('/movies/Dual/Film - 1080p.srt', Buffer.from('1080p-sub'));
  await vfs.write('/movies/Dual/Film - 2160p.mkv', Buffer.from('2160p'));
  await prepareItemSourceDeletion(testDouble<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>>({
    item: testDouble<NonNullable<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>["item"]>>({ Type: 'Movie', Path: '/movies/Dual/Film - 1080p.mkv', IsInMixedFolder: false, AdditionalParts: [] }),
    accessPath: '/movies/Dual',
    vfs,
    fileLeaf: false,
    mixed: false,
    containingDirectory: { itemAccessPath: '/movies/Dual/Film - 1080p.mkv', stackedDisc: false, ownedPaths: [] },
  }))();
  await assert.rejects(vfs.stat('/movies/Dual/Film - 1080p.mkv'), { code: 'not-found' });
  await assert.rejects(vfs.stat('/movies/Dual/Film - 1080p.srt'), { code: 'not-found' });
  assert.equal((await vfs.stat('/movies/Dual')).kind, 'directory');
  assert.equal((await vfs.stat('/movies/Dual/Film - 2160p.mkv')).kind, 'file');

  // Scenario 3: dedicated movie folder with only its own video, companion extras, and trickplay still deletes the folder.
  await vfs.mkdir('/movies/Dedicated');
  await vfs.mkdir('/movies/Dedicated/extras');
  await vfs.mkdir('/movies/Dedicated/Feature.trickplay');
  await vfs.write('/movies/Dedicated/Feature.mkv', Buffer.from('feature'));
  await vfs.write('/movies/Dedicated/poster.jpg', Buffer.from('poster'));
  await vfs.write('/movies/Dedicated/extras/clip.mkv', Buffer.from('clip'));
  assert.equal(isSharedVideoContainingDirectory(await vfs.list('/movies/Dedicated'), 'Feature.mkv'), false);
  await prepareItemSourceDeletion(testDouble<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>>({
    item: testDouble<NonNullable<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>["item"]>>({ Type: 'Movie', Path: '/movies/Dedicated/Feature.mkv', IsInMixedFolder: false, AdditionalParts: [] }),
    accessPath: '/movies/Dedicated',
    vfs,
    fileLeaf: false,
    mixed: false,
    containingDirectory: { itemAccessPath: '/movies/Dedicated/Feature.mkv', stackedDisc: false, ownedPaths: [] },
  }))();
  await assert.rejects(vfs.stat('/movies/Dedicated'), { code: 'not-found' });
});

for (const [label, name] of [['media', 'Concert.flac'], ['metadata', 'Film-notes.txt'],
  ['media', 'Guide.pdf'], ['metadata', 'Portrait.jpg']] satisfies [unknown, unknown][]) {
  test(`inferred movie deletion retains an independent ${name} on the ${label} volume`, async () => {
    const storage = new StorageRegistry();
    storage.registerType('memory', () => new MemoryStorageAdapter());
    const directory = '/movies/Film', feature = `${directory}/Film.mkv`, independent = `${directory}/${name}`;
    const volumes = new Map<string, VirtualFileSystem>();
    for (const id of ['media', 'metadata']) {
      await storage.createInstance(id, 'memory', {});
      const volume = new VirtualFileSystem(storage);
      volume.mount({ path: '/movies', instanceId: id, capabilities: { mkdir: true, create: true, replace: true, delete: true } });
      await volume.mkdir(directory);
      volumes.set(id, volume);
    }
    const vfs = volumes.get('media'), metadataVfs = volumes.get('metadata');
    await vfs!.write(feature, Buffer.from('feature'));
    await metadataVfs!.write(`${directory}/Film.srt`, Buffer.from('subtitle'));
    await volumes.get(label)!.write(independent, Buffer.from('independent bytes'));
    await prepareItemSourceDeletion({ item: { Type: 'Movie', Path: feature }, accessPath: directory, vfs, metadataVfs,
      containingDirectory: testDouble<NonNullable<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>["containingDirectory"]>>({ itemAccessPath: feature }) })();
    await assert.rejects(vfs!.stat(feature), { code: 'not-found' });
    await assert.rejects(metadataVfs!.stat(`${directory}/Film.srt`), { code: 'not-found' });
    for (const volume of volumes.values()) assert.equal((await volume.stat(directory)).kind, 'directory');
    const handle = await volumes.get(label)!.openRead(independent);
    try { assert.equal(Buffer.concat(await Array.fromAsync(handle.stream)).toString(), 'independent bytes'); }
    finally { await handle.close(); }
  });
}

for (const weak of [true, false]) test('inferred movie folders retain peers with ' + (weak ? 'a stale listing' : 'case-distinct names'), async t => {
  const storage = new StorageRegistry();
  const adapter = new MemoryStorageAdapter();
  storage.registerType('memory', () => adapter);
  await storage.createInstance('media', 'memory', {});
  const vfs = new VirtualFileSystem(storage);
  vfs.mount({ path: '/media', instanceId: 'media', capabilities: { mkdir: true, create: true, replace: true, delete: true } });
  const directory = '/media/films', selected = directory + '/Film.mkv';
  const hidden = weak ? ['Film.en.mkv', 'Film.mp4'] : [];
  const sidecars = ['Film.nfo', 'Film.srt', 'Film.en.forced.srt'];
  await vfs.mkdir(directory);
  for (const name of ['Film.mkv', 'Film.cd2.mkv', 'FILM.MKV', 'FILM.nfo', ...sidecars, ...hidden]) await vfs.write(directory + '/' + name, Buffer.from(name));
  if (weak) {
    const listPage = adapter.listPage.bind(adapter);
    t.mock.method(adapter, 'listPage', async (...args: Parameters<typeof listPage>) => {
      const page = await listPage(...args);
      return { ...page, entries: page.entries.filter(entry => !hidden.includes(entry.name) && entry.name !== 'Film.cd2.mkv'),
        consistency: 'weak', snapshot: null, deletionSafe: false };
    });
  }
  const part = directory + '/Film.cd2.mkv';
  const item = { Type: 'Movie', Path: selected, AdditionalParts: [part, '/media/Films/FILM.MKV', '/media/elsewhere/FILM.MKV'] };
  assert.deepEqual(siblingMediaParts(item), [part]);
  await prepareItemSourceDeletion({ item, accessPath: directory, vfs,
    fileLeaf: false, containingDirectory: testDouble<NonNullable<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>["containingDirectory"]>>({ itemAccessPath: selected }), ownedPartAccessPaths: siblingMediaParts(item) })();
  for (const name of ['Film.mkv', 'Film.cd2.mkv', ...(weak ? [] : sidecars)]) await assert.rejects(vfs.stat(directory + '/' + name), { code: 'not-found' }, name);
  for (const name of ['FILM.MKV', 'FILM.nfo', ...hidden, ...(weak ? sidecars : [])]) assert.equal((await vfs.stat(directory + '/' + name)).kind, 'file', name);
});

for (const mode of ['inferred', 'mixed', 'weak metadata']) test('video sidecars use both mapped directories before deletion: ' + mode, async t => {
  const storage = new StorageRegistry();
  storage.registerType('memory', () => new MemoryStorageAdapter());
  const directory = '/movies/Shared', mixed = mode === 'mixed', weak = mode === 'weak metadata';
  const primary = directory + '/Film.mkv';
  const volumes: Array<VirtualFileSystem> = [];
  for (const label of ['media', 'metadata']) {
    const adapter = await storage.createInstance(label, 'memory', {});
    const vfs = new VirtualFileSystem(storage);
    vfs.mount({ path: '/movies', instanceId: label, capabilities: { mkdir: true, create: true, replace: true, delete: true } });
    await vfs.mkdir(directory);
    // The media listing alone appears dedicated. Only the metadata store
    // exposes the movies that own subtitles and artwork on the media store.
    const names = label === 'media'
      ? ['Film.mkv', 'Film.srt', 'Film.en.forced.srt', 'Filmography.en.srt', 'FILM-poster.jpg', 'FilmGala.nfo']
      : ['Film.en.mkv', 'Filmography.mkv', 'FILM.MKV', 'Film.fr.srt', ...(weak ? ['Film.mp4'] : [])];
    for (const name of names) await vfs.write(directory + '/' + name, Buffer.from(name));
    if (weak && label === 'metadata') {
      const listPage = adapter.listPage.bind(adapter);
      t.mock.method(adapter, 'listPage', async (...args: Parameters<typeof listPage>) => {
        const page = await listPage(...args);
        return { ...page, entries: page.entries.filter(entry => entry.name.endsWith('.srt')),
          consistency: 'weak', snapshot: null, deletionSafe: false };
      });
    }
    volumes.push(vfs);
  }
  const [vfs, metadataVfs] = volumes;
  await prepareItemSourceDeletion(testDouble<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>>({ item: { Type: 'Movie', Path: primary, IsInMixedFolder: mixed },
    accessPath: mixed ? primary : directory, vfs, metadataVfs, fileLeaf: mixed, mixed,
    containingDirectory: mixed ? null : { itemAccessPath: primary } }))();
  const survivors = [[vfs, ['Film.en.forced.srt', 'Filmography.en.srt', 'FILM-poster.jpg']],
    [metadataVfs, ['Film.en.mkv', 'Filmography.mkv', 'FILM.MKV']]] satisfies [unknown, unknown][];
  const removed = [[vfs, ['Film.mkv']]] satisfies [unknown, unknown][];
  (weak ? survivors : removed).push([vfs, ['Film.srt']], [metadataVfs, ['Film.fr.srt']]);
  (mixed ? removed : survivors).push([vfs, ['FilmGala.nfo']]);
  if (weak) survivors.push([metadataVfs, ['Film.mp4']]);
  for (const [volume, names] of survivors) for (const name of names) assert.equal((await volume.stat(directory + '/' + name)).kind, 'file', name);
  for (const [volume, names] of removed) for (const name of names) await assert.rejects(volume.stat(directory + '/' + name), { code: 'not-found' }, name);
});

test('a mixed video with an empty stem matches every local metadata filename', async () => {
  const storage = new StorageRegistry();
  storage.registerType('memory', () => new MemoryStorageAdapter());
  await storage.createInstance('media', 'memory', {});
  const vfs = new VirtualFileSystem(storage);
  vfs.mount({ path: '/movies', instanceId: 'media', capabilities: { create: true, replace: true, delete: true } });
  for (const name of ['.mkv', 'Other.en.srt', 'Other.bin']) await vfs.write('/movies/' + name, Buffer.from(name));
  await prepareItemSourceDeletion({ item: { Type: 'Movie', Path: '/movies/.mkv', IsInMixedFolder: true },
    accessPath: '/movies/.mkv', vfs, fileLeaf: true, mixed: true })();
  await assert.rejects(vfs.stat('/movies/.mkv'), { code: 'not-found' });
  await assert.rejects(vfs.stat('/movies/Other.en.srt'), { code: 'not-found' });
  assert.equal((await vfs.stat('/movies/Other.bin')).kind, 'file');
});

test('a renamed movie and recorded part use their physical names on each volume', async () => {
  const storage = new StorageRegistry();
  storage.registerType('memory', () => new MemoryStorageAdapter());
  const directory = '/movies/nested', selected = directory + '/Actual.mkv', part = directory + '/Part.mkv';
  const volumes: Array<VirtualFileSystem> = [];
  for (const [label, names] of [
    ['media', ['Actual.mkv', 'Part.mkv', 'Actual.srt', 'Actual.fr.srt', 'Film.mkv', 'Film.srt']],
    ['metadata', ['MetaFeature.mkv', 'MetaPart.mkv', 'MetaFeature.srt', 'Actual.fr.mkv', 'Film.nfo']],
  ] satisfies [unknown, unknown][]) {
    await storage.createInstance(label, 'memory', {});
    const volume = new VirtualFileSystem(storage);
    volume.mount({ path: '/movies', instanceId: label, capabilities: { mkdir: true, create: true, replace: true, delete: true } });
    await volume.mkdir(directory);
    for (const name of names) await volume.write(directory + '/' + name, Buffer.from(name));
    volumes.push(volume);
  }
  const [vfs, metadata] = volumes, bindings = new Map([[selected, directory + '/MetaFeature.mkv'], [part, directory + '/MetaPart.mkv']] satisfies [unknown, unknown][]);
  // The metadata view accepts the media access path but resolves to its own
  // physical source and part names. Directory entries contain those names.
  const targetPath = (target: string) => bindings.get(target) ?? target;
  const metadataVfs: Pick<VirtualFileSystem, 'resolve' | 'stat' | 'list' | 'delete'> = {
    resolve: target => metadata.resolve(targetPath(target)),
    stat: (target, options) => metadata.stat(targetPath(target), options),
    list: (target, options) => metadata.list(targetPath(target), options),
    delete: (target, options) => metadata.delete(targetPath(target), options),
  };
  await prepareItemSourceDeletion(testDouble<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>>({ item: { Type: 'Movie', Path: '/films/Film.mkv', AdditionalParts: ['/films/Part.mkv'] },
    accessPath: directory, vfs, metadataVfs, fileLeaf: false, containingDirectory: testDouble<NonNullable<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>["containingDirectory"]>>({ itemAccessPath: selected }), ownedPartAccessPaths: [part] }))();
  for (const [volume, names] of [[vfs, ['Film.mkv', 'Film.srt', 'Actual.fr.srt']], [metadata, ['Actual.fr.mkv', 'Film.nfo']]] satisfies [unknown, unknown][]) {
    for (const name of names) assert.equal((await volume.stat(directory + '/' + name)).kind, 'file', name);
  }
  for (const [volume, names] of [[vfs, ['Actual.mkv', 'Part.mkv', 'Actual.srt']], [metadata, ['MetaFeature.mkv', 'MetaPart.mkv', 'MetaFeature.srt']]] satisfies [unknown, unknown][]) {
    for (const name of names) await assert.rejects(volume.stat(directory + '/' + name), { code: 'not-found' }, name);
  }
});

test('ExternalDataManager ignores trailing-slash directory paths and MetadataImageAssets refuses VFS mount-root deletion', async () => {
  const manager = new ExternalDataManager({ store: testDouble<import('../../src/database/domain-store.js').DomainStore<import('../../src/database/postgres.js').PostgresDatabase>>({}) });
  assert.deepEqual(manager.paths(testDouble<NonNullable<Parameters<typeof manager.paths>[0]>>({ Id: '11111111-1111-1111-1111-111111111111', Path: '/movies/Action/' })), []);
  assert.deepEqual(manager.paths(testDouble<NonNullable<Parameters<typeof manager.paths>[0]>>({ Id: '11111111-1111-1111-1111-111111111111', Path: 'Z:\\Movies\\Action\\' })), []);
  assert.deepEqual(manager.paths(testDouble<NonNullable<Parameters<typeof manager.paths>[0]>>({ Id: '11111111-1111-1111-1111-111111111111', Path: '/movies/Action/Film.mkv' })),
    ['/movies/Action/Film.trickplay']);

  const storage = new StorageRegistry();
  storage.registerType('memory', () => new MemoryStorageAdapter());
  await storage.createInstance('films', 'memory', {});
  const vfs = new VirtualFileSystem(storage);
  vfs.mount({ path: '/movies', instanceId: 'films', root: '/', capabilities: { delete: true } });
  const identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: '/library', accessRoot: '/movies', style: 'posix', returnAccess: 'test' });
  const assets = new MetadataImageAssets({ vfs, identityMap });
  await assert.rejects(assets.deleteDirectory('/library'), { code: 'permission-denied' });
});

test('mixed photos and audio use the native metadata prefix on complete listings', async t => {
  const storage = new StorageRegistry();
  const adapter = new MemoryStorageAdapter();
  storage.registerType('memory', () => adapter);
  await storage.createInstance('media', 'memory', {});
  const vfs = new VirtualFileSystem(storage);
  vfs.mount({ path: '/media', instanceId: 'media', capabilities: { mkdir: true, create: true, replace: true, delete: true } });

  await vfs.mkdir('/media/photos');
  for (const name of ['IMG_1.jpg', 'IMG_1.nfo', 'IMG_1.png', 'IMG_2.jpg', 'IMG_2.nfo', 'IMG_2-edited.jpg', 'IMG_20.jpg', 'IMG_20.nfo']) {
    await vfs.write('/media/photos/' + name, Buffer.from(name));
  }
  await prepareItemSourceDeletion({ item: { Type: 'Photo', Path: '/media/photos/IMG_1.jpg', IsInMixedFolder: true },
    accessPath: '/media/photos/IMG_1.jpg', vfs, fileLeaf: true, mixed: true })();
  await assert.rejects(vfs.stat('/media/photos/IMG_1.jpg'), { code: 'not-found' });
  for (const name of ['IMG_1.nfo', 'IMG_1.png']) await assert.rejects(vfs.stat('/media/photos/' + name), { code: 'not-found' }, name);
  assert.equal((await vfs.stat('/media/photos/IMG_2.jpg')).kind, 'file');

  await prepareItemSourceDeletion({ item: { Type: 'Photo', Path: '/media/photos/IMG_2.jpg', IsInMixedFolder: true },
    accessPath: '/media/photos/IMG_2.jpg', vfs, fileLeaf: true, mixed: true })();
  for (const name of ['IMG_2.jpg', 'IMG_2.nfo', 'IMG_2-edited.jpg', 'IMG_20.jpg', 'IMG_20.nfo']) {
    await assert.rejects(vfs.stat('/media/photos/' + name), { code: 'not-found' }, name);
  }

  await vfs.mkdir('/media/music');
  for (const name of ['Track 1.mp3', 'Track 1.lrc', 'Track 1-cover.jpg', 'Track 10.mp3', 'Track 10.lrc', 'Track 1 - Remix.mp3', 'Track 1 - Remix.lrc']) {
    await vfs.write('/media/music/' + name, Buffer.from(name));
  }
  await prepareItemSourceDeletion({ item: { Type: 'Audio', Path: '/media/music/Track 1.mp3', IsInMixedFolder: true },
    accessPath: '/media/music/Track 1.mp3', vfs, fileLeaf: true, mixed: true })();
  for (const name of ['Track 1.mp3', 'Track 1.lrc', 'Track 1-cover.jpg', 'Track 10.lrc', 'Track 1 - Remix.lrc']) {
    await assert.rejects(vfs.stat('/media/music/' + name), { code: 'not-found' }, name);
  }
  for (const name of ['Track 10.mp3', 'Track 1 - Remix.mp3']) {
    assert.equal((await vfs.stat('/media/music/' + name)).kind, 'file', name);
  }

  await vfs.mkdir('/media/empty-stem');
  for (const name of ['.mp3', 'Other.lrc', 'Cover.jpg', '.nfo', 'Other.flac']) await vfs.write('/media/empty-stem/' + name, Buffer.from(name));
  await prepareItemSourceDeletion({ item: { Type: 'Audio', Path: '/media/empty-stem/.mp3', IsInMixedFolder: true },
    accessPath: '/media/empty-stem/.mp3', vfs, fileLeaf: true, mixed: true })();
  await assert.rejects(vfs.stat('/media/empty-stem/.mp3'), { code: 'not-found' });
  for (const name of ['Other.lrc', 'Cover.jpg', '.nfo']) await assert.rejects(vfs.stat('/media/empty-stem/' + name), { code: 'not-found' }, name);
  assert.equal((await vfs.stat('/media/empty-stem/Other.flac')).kind, 'file');

  // Weak listing retains all non-video sidecars.
  await vfs.mkdir('/media/weak');
  for (const name of ['Song.flac', 'Song.lrc', 'Song.nfo']) await vfs.write('/media/weak/' + name, Buffer.from(name));
  const listPage = adapter.listPage.bind(adapter);
  t.mock.method(adapter, 'listPage', async (...args: Parameters<typeof listPage>) => ({ ...await listPage(...args), consistency: 'weak', snapshot: null, deletionSafe: false }));
  await prepareItemSourceDeletion({ item: { Type: 'Audio', Path: '/media/weak/Song.flac', IsInMixedFolder: true },
    accessPath: '/media/weak/Song.flac', vfs, fileLeaf: true, mixed: true })();
  await assert.rejects(vfs.stat('/media/weak/Song.flac'), { code: 'not-found' });
  for (const name of ['Song.lrc', 'Song.nfo']) assert.equal((await vfs.stat('/media/weak/' + name)).kind, 'file', name);
});

test('file-scoped video deletion for non-mixed extras and DVR recordings removes only own sidecars and preserves sibling media and folder artwork', async () => {
  const storage = new StorageRegistry();
  storage.registerType('memory', () => new MemoryStorageAdapter());
  await storage.createInstance('media', 'memory', {});
  const vfs = new VirtualFileSystem(storage);
  vfs.mount({ path: '/media', instanceId: 'media', capabilities: { mkdir: true, create: true, replace: true, delete: true } });

  await vfs.mkdir('/media/Film');
  for (const name of [
    'Film.mkv', 'Film.nfo', 'poster.jpg', 'movie.nfo',
    'Film-trailer.mkv', 'Film-trailer.nfo', 'Film-trailer.srt',
    'dvr-old.mkv', 'dvr-old.nfo', 'dvr-active.ts',
  ]) {
    await vfs.write('/media/Film/' + name, Buffer.from(name));
  }

  await prepareItemSourceDeletion({
    item: { Type: 'Video', Path: '/media/Film/Film-trailer.mkv', IsInMixedFolder: false },
    accessPath: '/media/Film/Film-trailer.mkv',
    vfs,
    fileLeaf: true,
    mixed: true,
    containingDirectory: null,
  })();
  for (const removed of ['Film-trailer.mkv', 'Film-trailer.nfo', 'Film-trailer.srt']) {
    await assert.rejects(vfs.stat('/media/Film/' + removed), { code: 'not-found' }, removed);
  }
  for (const kept of ['Film.mkv', 'Film.nfo', 'poster.jpg', 'movie.nfo', 'dvr-old.mkv', 'dvr-active.ts']) {
    assert.equal((await vfs.stat('/media/Film/' + kept)).kind, 'file', kept);
  }

  await prepareItemSourceDeletion({
    item: { Type: 'Video', Path: '/media/Film/dvr-old.mkv', IsInMixedFolder: false },
    accessPath: '/media/Film/dvr-old.mkv',
    vfs,
    fileLeaf: true,
    mixed: true,
    containingDirectory: null,
  })();
  for (const removed of ['dvr-old.mkv', 'dvr-old.nfo']) {
    await assert.rejects(vfs.stat('/media/Film/' + removed), { code: 'not-found' }, removed);
  }
  for (const kept of ['Film.mkv', 'Film.nfo', 'poster.jpg', 'movie.nfo', 'dvr-active.ts']) {
    assert.equal((await vfs.stat('/media/Film/' + kept)).kind, 'file', kept);
  }
});
