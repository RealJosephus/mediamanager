import assert from 'node:assert/strict';
import { requireFixture } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import type { NativeItemEntity } from '../../src/library/native-item-entity.js';
import test from 'node:test';
import path from 'node:path';
import { nativeGuid } from '../../src/users/native.js';
import { retainedUserDataItemId } from '../../src/library/item-persistence.js';
import { defaultLibraryOptions } from '../../src/library/options.js';
import { loadStreams } from '../../src/library/media-streams.js';
import type { LyricExtension } from '../../src/lyrics/contract.js';
import type { SubtitleExtension } from '../../src/playback/remote-subtitles.js';
import { createLyricService } from '../../src/lyrics/service.js';
import { CleanupUserDataTaskWorker } from '../../src/tasks/maintenance-tasks.js';
import { DownloadMediaTaskWorker } from '../../src/tasks/download-media-tasks.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { StorageFileSystem } from '../../src/storage/files.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { createPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';

export const requiredValidationServices = ['postgres'];
const id = (n: number) => nativeGuid(n.toString().padStart(32, '0'));

test('cleanup deletes only detached rows strictly older than 90 days at native tick precision', {
  skip: !postgresTestConnectionString,
}, async t => {
  const db = await createPostgresTestDatabase(t, 'cleanup');
  const attached = id(30), user = id(31), cutoff = Date.UTC(2026, 1, 1);
  for (const Id of [retainedUserDataItemId, attached]) await db.insert('BaseItems', postgresTestRow('BaseItems', {
    Id, Type: Id === attached ? 'MediaBrowser.Controller.Entities.Movies.Movie' : 'PLACEHOLDER',
  }));
  await db.insert('Users', postgresTestRow('Users', { Id: user, InternalId: 1, Username: 'Player', NormalizedUsername: 'PLAYER' }));
  const expired = '2026-01-31 23:59:59.9999999';
  for (const [key, value] of [['old', expired], ['at', '2026-02-01T00:00:00Z'],
    ['new', '2026-02-01 00:00:00.0000001'], ['unknown', null], ['attached', expired]] satisfies [unknown, unknown][]) {
    await db.insert('UserData', postgresTestRow('UserData', { UserId: user,
      ItemId: key === 'attached' ? attached : retainedUserDataItemId, CustomDataKey: key, RetentionDate: value }));
  }
  const worker = new CleanupUserDataTaskWorker({ databaseStore: { run: async fn => fn(db) }, clock: () => new Date(cutoff + 90 * 86400000) });
  t.after(() => worker.close());
  assert.deepEqual(worker.definition.defaultTriggers, []);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await worker.execute()).Status, 'Completed');
    assert.deepEqual((await db.rows('UserData')).map(row => row.CustomDataKey).sort(), ['at', 'attached', 'new', 'unknown']);
  }
});

test('daily workers select missing media streams, honor provider and language settings, and save the downloaded sidecars', {
  skip: !postgresTestConnectionString,
}, async t => {
  const db = await createPostgresTestDatabase(t, 'sidecars'), store = { run: async <Result>(fn: (arg: typeof db) => Result | PromiseLike<Result>) => fn(db) };
  const root = 'A0B0C0D0-0000-0000-0000-000000000050', collection = id(51), otherRoot = id(56);
  const media = path.resolve('task-fixture-media'), items = new Map<string, NativeItemEntity & { Path: string }>();
  for (const Id of [root, otherRoot]) await db.insert('BaseItems', postgresTestRow('BaseItems', { Id, Type: 'MediaBrowser.Controller.Entities.Folder' }));
  async function put(number: number, name: string, kind: string, storage: { TopParentId?: string; ChannelId?: string; ParentId?: string } = {}) {
    const Id = id(number), audio = kind === 'Audio', item = { Id, Type: kind, MediaType: audio ? 'Audio' : 'Video',
      Name: name, Path: path.join(media, name + (audio ? '.mp3' : '.mkv')) };
    await db.insert('BaseItems', postgresTestRow('BaseItems', { ...item, IsVirtualItem: false, ParentId: root, TopParentId: root,
      Type: 'MediaBrowser.Controller.Entities.' + (audio ? 'Audio.Audio' : 'Movies.Movie'), ...storage }));
    items.set(Id, testDouble<NativeItemEntity>(item) as NativeItemEntity & { Path: string }); return item;
  }
  const song = await put(52, 'song', 'Audio', { TopParentId: root.replaceAll('-', '').replaceAll('B', 'b') });
  const existing = await put(53, 'existing', 'Audio');
  const movie = await put(54, 'movie', 'Movie', { ChannelId: '00000000000000000000000000000000' });
  await put(55, 'outside', 'Audio', { ParentId: otherRoot, TopParentId: otherRoot });
  const stream = (item: { Id: unknown }, index: number, type: number, language: string) => db.insert('MediaStreamInfos', postgresTestRow('MediaStreamInfos', {
    ItemId: item.Id, StreamIndex: index, StreamType: type, Language: language, IsDefault: true, Codec: type === 2 ? 'subrip' : 'aac',
  }));
  await stream(existing, 0, 5, 'eng'); await stream(movie, 0, 0, 'deu'); await stream(movie, 1, 2, 'ita');
  const registry = new StorageRegistry(); t.after(() => registry.close());
  registry.registerType('memory', () => new MemoryStorageAdapter()); await registry.createInstance('local', 'memory', {});
  const vfs = new VirtualFileSystem(registry), identityMap = new IdentityAccessMap();
  vfs.mount({ path: '/fixture', instanceId: 'local', capabilities: { create: true, replace: true, mkdir: true, delete: true } });
  identityMap.addPrefix({ identityRoot: media, accessRoot: '/fixture', style: process.platform === 'win32' ? 'windows' : 'posix', returnAccess: 'Private task media' });
  const fileSystem = new StorageFileSystem({ vfs, identityMap });
  await fileSystem.writeFile(song.Path, 'Song');
  await fileSystem.writeFile(movie.Path, 'Movie');
  const library = { options: { metadataPath: path.join(media, 'metadata'), libraryOptions: new Map([[collection, {
    ...defaultLibraryOptions(), SaveLyricsWithMedia: true, DisabledLyricFetchers: ['BAD'], LyricFetcherOrder: ['Preferred'],
    SubtitleDownloadLanguages: ['deu', 'ita', 'eng'], DisabledSubtitleFetchers: ['BAD'],
  }]] satisfies [unknown, unknown][]) }, getPhysicalScanRoots: async () => [testDouble<NativeItemEntity>({ Id: root })], getCollectionFolders: async () => [testDouble<NativeItemEntity>({ Id: collection, Type: 'CollectionFolder' })],
    withItemRecord: <Result>(Id: string, _options: unknown, run: (arg: NativeItemEntity & { Path: string }) => Result) =>
      run(requireFixture(items.get(Id), 'download worker media row')),
    getMediaSources: async (Id: string) => [{ Id, MediaStreams: await loadStreams(db, items.get(Id)!, {}) }] };
  const calls: Array<unknown[]> = [], errors: unknown[] = [], refresh: Array<string[]> = [];
  let whileDownloading: (() => Promise<void>) | undefined;
  const lyric = (name: string): LyricExtension => ({ name, search: async request => {
    calls.push([name, request.songName, request.isAutomated]);
    return [{ id: 'found', providerName: name, lyrics: { format: 'txt', bytes: Buffer.from(name) }, metadata: {} }];
  }, async getLyrics() {
    await whileDownloading?.();
    return { format: 'txt', bytes: Buffer.from(name) };
  } });
  const subtitle = (name: string): SubtitleExtension => ({ name, supportedMediaTypes: ['Movie'], search: async request => {
    calls.push([name, request.Language, request.IsAutomated, request.IsPerfectMatch]); return [{ id: 'result' }];
  }, async getSubtitles() {
    await whileDownloading?.();
    return { format: 'srt', bytes: Buffer.from('Subtitle text'), language: 'eng', forced: false, hearingImpaired: false };
  } });
  function entries(kind: 'lyric'): ReturnType<typeof lyric>[];
  function entries(kind: 'subtitle'): ReturnType<typeof subtitle>[];
  function entries(kind: 'lyric' | 'subtitle') { return kind === 'lyric' ? ['Bad', 'Other', 'Preferred'].map(lyric) : ['Bad', 'Subtitle'].map(subtitle); }
  const initialServices = { store, library, plugins: { entries },
    storage: { vfs, identityMap }, fileSystem, runBackground: <Result>(fn: () => Result) => fn(), onError: (error: unknown) => errors.push(error),
    metadata: { queue() { assert.fail('Downloads must refresh the admitted media item'); }, refreshLiveItem: async (item: { Id: string }) => {
      const isSong = item.Id !== movie.Id;
      const filename = isSong ? items.get(item.Id)!.Path.replace(/\.mp3$/, '.txt') : path.join(media, 'movie.eng.srt');
      refresh.push([item.Id, await fileSystem.readFile(filename, 'utf8')]);
      if (isSong) await stream(item, 0, 5, 'eng');
    } } };
  const services = { ...initialServices, lyrics: createLyricService(initialServices) };
  function createWorker(key: 'DownloadLyrics' | 'DownloadSubtitles') {
    const worker = new DownloadMediaTaskWorker({ key, services, onError: services.onError });
    t.after(() => worker.close());
    return worker;
  }
  for (const key of ['DownloadLyrics', 'DownloadSubtitles'] as const) {
    const worker = createWorker(key);
    assert.deepEqual(worker.definition.defaultTriggers, [{ Type: 'IntervalTrigger', IntervalTicks: 864000000000n }]);
    assert.equal((await worker.execute()).Status, 'Completed');
    if (key === 'DownloadLyrics') assert.equal((await worker.execute()).Status, 'Completed');
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, [['Preferred', 'song', true], ['Other', 'song', true], ['Subtitle', 'eng', true, true]]);
  assert.equal(await fileSystem.readFile(path.join(media, 'song.txt'), 'utf8'), 'Preferred');
  assert.deepEqual(refresh, [[song.Id, 'Preferred'], [movie.Id, 'Subtitle text']]);

  const late = await put(57, 'local', 'Audio');
  await fileSystem.writeFile(late.Path, 'Second song');
  const localLyrics = path.join(media, 'local.txt');
  whileDownloading = () => fileSystem.writeFile(localLyrics, 'Local lyrics', { flag: 'wx' });
  assert.equal((await createWorker('DownloadLyrics').execute()).Status, 'Completed');
  assert.equal(await fileSystem.readFile(localLyrics, 'utf8'), 'Local lyrics');
  assert.deepEqual(refresh[2], [late.Id, 'Local lyrics']);
  assert.deepEqual(errors, []);

  const stale = createWorker('DownloadSubtitles');
  whileDownloading = () => fileSystem.writeFile(movie.Path, 'Replaced film');
  assert.equal((await stale.execute()).Status, 'Completed');
  whileDownloading = async () => { await db.update('BaseItems', { Id: movie.Id }, { Path: path.join(media, 'replaced.mkv') }); };
  assert.equal((await stale.execute()).Status, 'Completed');
  assert.equal(errors.length, 2);
  for (const error of errors) assert.match(String(error), /Media changed during sidecar download/);
  assert.equal(refresh.length, 3);
  await assert.rejects(fileSystem.readFile(path.join(media, 'movie.eng.0.srt')), { code: 'ENOENT' });
});
