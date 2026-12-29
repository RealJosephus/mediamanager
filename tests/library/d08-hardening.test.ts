import { fixtureField } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareItemSourceDeletion } from '../../src/library/item-source-deletion.js';
import { OwnedExtraDiscovery } from '../../src/library/owned-extra-discovery.js';
import { setResolverProviderIdsFromPath } from '../../src/library/resolver-initial-values.js';
import { configuredTypeForPath } from '../../src/library/scan-context.js';
import { TrickplayGeneration } from '../../src/library/trickplay-generation.js';
import { createVirtualPathExpander } from '../../src/library/options.js';
import { StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';

test('D08-01: dual-mount deletion propagates media shared-directory downgrade to metadata mount', async () => {
  const storage = new StorageRegistry();
  storage.registerType('memory', () => new MemoryStorageAdapter());
  await storage.createInstance('media', 'memory', {});
  await storage.createInstance('meta', 'memory', {});
  const mediaVfs = new VirtualFileSystem(storage);
  const metadataVfs = new VirtualFileSystem(storage);
  const capabilities = { create: true, replace: true, mkdir: true, delete: true };
  mediaVfs.mount({ path: '/movies', instanceId: 'media', root: '/', capabilities });
  metadataVfs.mount({ path: '/movies', instanceId: 'meta', root: '/', capabilities });

  // Media mount contains two peer videos (shared directory), while metadata mount only contains sidecars.
  await mediaVfs.mkdir('/movies/Shared');
  await mediaVfs.write('/movies/Shared/FilmA.mkv', Buffer.from('a'));
  await mediaVfs.write('/movies/Shared/FilmB.mkv', Buffer.from('b'));
  await mediaVfs.write('/movies/Shared/FilmA.en.mkv', Buffer.from('distinct film'));
  await metadataVfs.mkdir('/movies/Shared');
  await metadataVfs.write('/movies/Shared/FilmA.nfo', Buffer.from('<movie>A</movie>'));
  await metadataVfs.write('/movies/Shared/FilmA-poster.jpg', Buffer.from('jpg'));
  await metadataVfs.write('/movies/Shared/FilmB.nfo', Buffer.from('<movie>B</movie>'));
  await metadataVfs.write('/movies/Shared/FilmA.en.forced.srt', Buffer.from('sibling subtitle'));
  await metadataVfs.write('/movies/Shared/FilmArchive.nfo', Buffer.from('unrelated title'));
  await metadataVfs.mkdir('/movies/Shared/extras');
  await metadataVfs.write('/movies/Shared/extras/clip.nfo', Buffer.from('clip'));

  await prepareItemSourceDeletion(testDouble<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>>({
    item: testDouble<NonNullable<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>["item"]>>({ Path: '/movies/Shared/FilmA.mkv', AdditionalParts: [] }),
    accessPath: '/movies/Shared',
    vfs: mediaVfs,
    metadataVfs,
    fileLeaf: false,
    mixed: false,
    containingDirectory: { itemAccessPath: '/movies/Shared/FilmA.mkv', stackedDisc: false, ownedPaths: [] },
  }))();

  await assert.rejects(mediaVfs.stat('/movies/Shared/FilmA.mkv'), { code: 'not-found' });
  assert.equal((await mediaVfs.stat('/movies/Shared/FilmB.mkv')).kind, 'file');
  await assert.rejects(metadataVfs.stat('/movies/Shared/FilmA.nfo'), { code: 'not-found' });
  await assert.rejects(metadataVfs.stat('/movies/Shared/FilmA-poster.jpg'), { code: 'not-found' });
  assert.equal((await metadataVfs.stat('/movies/Shared')).kind, 'directory');
  assert.equal((await metadataVfs.stat('/movies/Shared/FilmB.nfo')).kind, 'file');
  assert.equal((await metadataVfs.stat('/movies/Shared/FilmA.en.forced.srt')).kind, 'file');
  assert.equal((await metadataVfs.stat('/movies/Shared/FilmArchive.nfo')).kind, 'file');
  assert.equal((await metadataVfs.stat('/movies/Shared/extras/clip.nfo')).kind, 'file');
});

test('D08-04: OwnedExtraDiscovery preserves custom names and disposes every context without masking primary error', async () => {
  const disposed: Array<string> = [];
  const ownerId = '11111111-1111-1111-1111-111111111111';
  const extraAId = '22222222-2222-2222-2222-222222222222';
  const extraBId = '33333333-3333-3333-3333-333333333333';
  const extraCId = '44444444-4444-4444-4444-444444444444';
  const discovery = new OwnedExtraDiscovery({
    ignoreRule: testDouble<import('../../src/library/dot-ignore-rule.js').DotIgnoreRule>({ shouldIgnore: async () => false, clone() { return this; } }),
    files: {
      async list() {
        return {
          deletionSafe: true,
          entries: [
            { name: 'Film.mkv', kind: 'file' },
            { name: 'Film-clip.mkv', kind: 'file' },
            { name: 'Film-sample.mkv', kind: 'file' },
            { name: 'Film-trailer.mkv', kind: 'file' },
          ],
        };
      },
      async stat(candidate) {
        if (candidate.identityPath.endsWith('Film-trailer.mkv')) throw new Error('primary stat failure');
        return { kind: 'file', size: 10n, modified: '2025-01-01T00:00:00.0000000Z', created: '2025-01-01T00:00:00.0000000Z' };
      },
    },
  });

  const cachedClip = {
    Id: extraAId,
    Type: 'Video',
    NativeType: 'MediaBrowser.Controller.Entities.Video',
    Name: 'My Custom Clip Title',
    Path: '/media/Film/Film-clip.mkv',
    LockedFields: [],
    ExtraType: 'Clip',
    IsInMixedFolder: false,
  };
  const loaded = {
    item: { Id: ownerId, Type: 'Movie', Path: '/media/Film/Film.mkv', IsFolder: false, VideoType: 'VideoFile' },
    metadataConfiguration: { UseFileCreationTimeForDateAdded: false },
    versionItemCache: new Map([[extraAId.replaceAll('-', ''), cachedClip]] satisfies [unknown, unknown][]),
    getNewItemId: (value: string) => value.endsWith('clip.mkv') ? extraAId : value.endsWith('sample.mkv') ? extraBId : extraCId,
    async loadDraftContext(item: { Id: string }) {
      return {
        item,
        async dispose() {
          disposed.push(item.Id);
          if (item.Id === extraAId) throw new Error('dispose failure');
        },
      };
    },
  };
  const state = { links: [], byId: new Map() };

  await assert.rejects(
    discovery.find(testDouble<Parameters<typeof discovery.find>[0]>(loaded), testDouble<NonNullable<Parameters<typeof discovery.find>[1]>>(state)),
    error => {
      assert.ok(error instanceof AggregateError);
      assert.equal(fixtureField(error.cause, 'message'), 'primary stat failure');
      assert.equal(error.errors[0].message, 'primary stat failure');
      assert.equal(error.errors[1].message, 'dispose failure');
      return true;
    }
  );
  assert.deepEqual(disposed, [extraAId, extraBId], 'every allocated context must be disposed even when an earlier dispose fails');
  assert.equal(cachedClip.Name, 'My Custom Clip Title', 'custom extra title must not be overwritten');
});

test('D08-04: OwnedExtraDiscovery preserves an existing title outside the current generated range', async () => {
  const ownerId = '11111111-1111-1111-1111-111111111111';
  const trailerId = '22222222-2222-2222-2222-222222222222';
  const discovery = new OwnedExtraDiscovery({
    ignoreRule: testDouble<import('../../src/library/dot-ignore-rule.js').DotIgnoreRule>({ shouldIgnore: async () => false, clone() { return this; } }),
    files: {
      async list() {
        return {
          deletionSafe: true,
          entries: [
            { name: 'Film.mkv', kind: 'file' },
            { name: 'trailer.mp4', kind: 'file' },
          ],
        };
      },
      async stat() {
        return { kind: 'file', size: 10n, modified: '2025-01-01T00:00:00.0000000Z', created: '2025-01-01T00:00:00.0000000Z' };
      },
    },
  });
  const cachedTrailer = {
    Id: trailerId,
    Type: 'Trailer',
    NativeType: 'MediaBrowser.Controller.Entities.Trailer',
    Name: 'Trailer 2',
    Path: '/media/Film/trailer.mp4',
    LockedFields: [],
    ExtraType: 'Trailer',
    IsInMixedFolder: false,
  };
  const loaded = {
    item: { Id: ownerId, Type: 'Movie', Path: '/media/Film/Film.mkv', IsFolder: false, VideoType: 'VideoFile' },
    metadataConfiguration: { UseFileCreationTimeForDateAdded: false },
    versionItemCache: new Map([[trailerId.replaceAll('-', ''), cachedTrailer]] satisfies [unknown, unknown][]),
    getNewItemId: () => trailerId,
    async loadDraftContext(item: unknown) { return { item: item as NonNullable<import('../../src/metadata/loaded-context.js').MetadataLoaded>["item"], async dispose() {} }; },
  };
  const { extras } = await discovery.find(testDouble<Parameters<typeof discovery.find>[0]>(loaded), testDouble<NonNullable<Parameters<typeof discovery.find>[1]>>({ links: [], byId: new Map() }));
  assert.equal(extras.length, 1);
  assert.equal(extras[0].item.Name, 'Trailer 2', 'one resolved trailer only generates the unnumbered title');
});

test('D08-07: setResolverProviderIdsFromPath handles filesystem-root movies without throwing', () => {
  const posixRoot = setResolverProviderIdsFromPath({
    Type: 'Movie',
    Path: '/Matrix [tmdbid-603].mkv',
    IsInMixedFolder: false,
    IsFolder: false,
  } as { Type: string; Path: string; IsInMixedFolder: boolean; IsFolder: boolean } & { ProviderIds?: { Tmdb: string } });
  assert.equal(posixRoot.ProviderIds!.Tmdb, '603');

  const winRoot = setResolverProviderIdsFromPath({
    Type: 'Movie',
    Path: 'Z:\\Inception [tmdbid-27205].mkv',
    IsInMixedFolder: false,
    IsFolder: false,
  } as { Type: string; Path: string; IsInMixedFolder: boolean; IsFolder: boolean } & { ProviderIds?: { Tmdb: string } });
  assert.equal(winRoot.ProviderIds!.Tmdb, '27205');

  const mixedMovie = setResolverProviderIdsFromPath({
    Type: 'Movie',
    Path: '/Movies [tmdbid-99999]/Alien [tmdbid-348].mkv',
    IsInMixedFolder: true,
    IsFolder: false,
  } as { Type: string; Path: string; IsInMixedFolder: boolean; IsFolder: boolean } & { ProviderIds?: { Tmdb: string } });
  assert.equal(mixedMovie.ProviderIds!.Tmdb, '348');

  const emptyPath = setResolverProviderIdsFromPath({
    Type: 'Movie',
    Path: '',
    IsInMixedFolder: false,
    IsFolder: false,
  });
  assert.deepEqual(fixtureField(emptyPath, 'ProviderIds'), {});
});

test('D08-08: configuredTypeForPath matches portable Windows and POSIX paths across host OS and guards empty paths', () => {
  const winOverrides = [{ path: 'Z:\\Media\\Shows', value: 'tvshows', collectionType: 'tvshows' }];
  assert.equal(configuredTypeForPath(winOverrides, 'z:\\media\\shows\\Season 1', true), 'tvshows');
  assert.equal(configuredTypeForPath(winOverrides, 'Z:\\Media\\ShowsOther\\Season 1', true), null);
  assert.equal(configuredTypeForPath(winOverrides, '', true), null);
  assert.equal(configuredTypeForPath(winOverrides, null, true), null);

  const posixOverrides = [{ path: '/mnt/Library', value: 'movies', collectionType: 'movies' }];
  assert.equal(configuredTypeForPath(posixOverrides, '/mnt/Library/Film', true), 'movies');
  assert.equal(configuredTypeForPath(posixOverrides, '/mnt/library/Film', true), null);
});

test('D08-09: TrickplayGeneration decouples deduplicated refresh signals and aborts queued work immediately', async () => {
  const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  let startedCalls = 0;
  type Options = ConstructorParameters<typeof TrickplayGeneration>[0];
  type WorkStore = Options['playback']['library']['store'];
  const store = testDouble<WorkStore>({
    async runDetached(operation: () => Promise<void>) {
      if (++startedCalls === 1) {
        entered.resolve();
        await gate.promise;
      }
      return operation();
    },
  });
  const gen = new TrickplayGeneration(testDouble<Options>({
    playback: { library: { store, getItem: async () => null } },
    probe: testDouble<Options['probe']>({}),
    fileSystem: testDouble<Options['fileSystem']>({}),
    getConfiguration: () => ({ TrickplayOptions: { Interval: 1000 } }),
  }));

  const itemA = { Id: '11111111-1111-1111-1111-111111111111', Type: 'Movie', RunTimeTicks: 0n };
  const itemB = { Id: '22222222-2222-2222-2222-222222222222', Type: 'Movie', RunTimeTicks: 0n };
  const itemC = { Id: '33333333-3333-3333-3333-333333333333', Type: 'Movie', RunTimeTicks: 0n };

  const c1 = new AbortController();
  const c2 = new AbortController();
  const cQueued = new AbortController();

  const p1 = gen.refresh(testDouble<NonNullable<Parameters<typeof gen.refresh>[0]>>(itemA), { signal: c1.signal });
  const p2 = gen.refresh(testDouble<NonNullable<Parameters<typeof gen.refresh>[0]>>(itemA), { signal: c2.signal });
  const pQueued = gen.move(testDouble<NonNullable<Parameters<typeof gen.move>[0]>>(itemB), { signal: cQueued.signal });

  await entered.promise;

  // Aborting caller 1 rejects caller 1 immediately while keeping shared refresh alive for caller 2.
  c1.abort(new Error('caller-1-abort'));
  await assert.rejects(p1, /caller-1-abort/);

  // Aborting a queued move rejects immediately while itemA is still blocked, and never invokes itemB's operation.
  cQueued.abort(new Error('queued-abort'));
  await assert.rejects(pQueued, /queued-abort/);

  // Unblock itemA: caller 2 resolves cleanly!
  gate.resolve();
  await p2;

  // Verify itemC still runs normally after aborted queued job, and itemB never entered runDetached.
  await gen.refresh(testDouble<NonNullable<Parameters<typeof gen.refresh>[0]>>(itemC));
  assert.equal(startedCalls, 2, 'aborted queued job must never execute its serialized operation');
  await gen.close();
});

test('a preview retry never joins the cancelled operation draining for the same item', async () => {
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let started = 0;
  type Options = ConstructorParameters<typeof TrickplayGeneration>[0];
  const gen = new TrickplayGeneration(testDouble<Options>({
    playback: { library: { store: { async runDetached(operation: () => Promise<void>) {
      if (++started === 1) { entered.resolve(); await finish.promise; }
      return operation();
    } } } },
    getConfiguration: () => ({ TrickplayOptions: { Interval: 1000 } }),
  }));
  const item = testDouble<Parameters<typeof gen.refresh>[0]>({
    Id: '11111111-1111-1111-1111-111111111111', Type: 'Movie', RunTimeTicks: 0n,
  });
  const signal = new AbortController();
  const previous = gen.refresh(item, { signal: signal.signal });
  await entered.promise;
  signal.abort(new Error('old refresh'));
  await assert.rejects(previous, /old refresh/);
  const retry = gen.refresh(item);
  finish.resolve();
  await retry;
  await gen.close();
  assert.equal(started, 2);
});

test('scheduled preview refresh and relocation defer mapped recordings until the writer finishes', async () => {
  type Options = ConstructorParameters<typeof TrickplayGeneration>[0];
  const expand = createVirtualPathExpander({ programDataPath: '/state', dataPath: '/data' });
  let recording = true, folderReads = 0;
  const gen = new TrickplayGeneration(testDouble<Options>({
    playback: { library: {
      store: { runDetached: (fn: () => Promise<void>) => fn() },
      options: { isActiveRecording: (item: { Path: string | null }) => recording && expand(item.Path) === '/data/live/Film.ts' },
      getCollectionFolders: () => { folderReads++; return []; },
    } },
    getConfiguration: () => ({ TrickplayOptions: { Interval: 10000 } }),
  }));
  const row = testDouble<Parameters<typeof gen.refresh>[0]>({
    Id: '11111111-1111-1111-1111-111111111111', Type: 'Movie', Path: '%AppDataPath%/live/Film.ts',
    RunTimeTicks: 600_000_000n, IsFileProtocol: true, IsCompleteMedia: true,
  });
  try {
    await gen.refresh(row, { replace: true });
    await gen.move(row);
    assert.equal(folderReads, 0);
    recording = false;
    await gen.refresh(row, { replace: true });
    await gen.move(row);
    assert.equal(folderReads, 2);
  } finally { await gen.close(); }
});

test('D-5: TrickplayGeneration replace validates stream before clearing existing data and move populates an empty target directory', async () => {
  type Options = ConstructorParameters<typeof TrickplayGeneration>[0];
  let deletedDirs = 0;
  let deletedRows = 0;
  const copied: Array<[string, string]> = [];
  const removed: string[] = [];
  const gen = new TrickplayGeneration(testDouble<Options>({
    playback: {
      library: {
        options: { dataPath: '/data', libraryOptions: new Map([['folder1', { EnableTrickplayImageExtraction: true, SaveTrickplayWithMedia: true }]]) },
        store: {
          run: async () => [{ ItemId: '11111111-1111-1111-1111-111111111111', Width: 320, Height: 180, TileWidth: 2, TileHeight: 2, Interval: 10000, ThumbnailCount: 4, Bandwidth: 1000 }],
          transaction: async <Result>(op: (db: import('../../src/database/postgres.js').PostgresDatabase) => Result | PromiseLike<Result>) => op(testDouble<import('../../src/database/postgres.js').PostgresDatabase>({ deleteWhere: async () => { deletedRows++; return 0n; } })),
          runDetached: async (fn: () => Promise<unknown>) => fn(),
        },
        getCollectionFolders: async () => [{ Id: 'folder1', Type: 'CollectionFolder' }],
        getMediaSources: async () => [{ Id: '11111111-1111-1111-1111-111111111111', MediaStreams: [] }],
      },
      accessPath: () => '/media/movie.mkv',
    },
    probe: {},
    fileSystem: {
      rm: async (p: string) => { deletedDirs++; removed.push(p); },
      mkdir: async () => {},
      readdir: async (dir: string) => dir.startsWith('/data')
        ? [{ name: '0.jpg', isFile: () => true }]
        : [],
      copyFile: async (src: string, dst: string) => { copied.push([src, dst]); },
      rmdir: async () => {},
    },
    getConfiguration: () => ({ TrickplayOptions: { Interval: 10000, TileWidth: 2, TileHeight: 2, WidthResolutions: [320] } }),
  }));
  const item = { Id: '11111111-1111-1111-1111-111111111111', Type: 'Movie', Path: '/media/movie.mkv', RunTimeTicks: 600_000_000n, IsFileProtocol: true };
  // Missing video stream must not wipe existing Trickplay data during replace.
  await gen.refresh(testDouble<NonNullable<Parameters<typeof gen.refresh>[0]>>(item), { replace: true });
  assert.equal(deletedDirs, 0);
  assert.equal(deletedRows, 0);

  // Move must populate an existing empty destination directory instead of skipping it.
  await gen.move(testDouble<NonNullable<Parameters<typeof gen.move>[0]>>(item));
  assert.equal(copied.length, 1);
  assert.ok(copied[0][1].endsWith('0.jpg'));
  assert.equal(removed.length, 1);
  await gen.close();
});
