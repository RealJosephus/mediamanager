import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { BookArchiveService } from '../../src/storage/archive-reader.js';
import { StorageFileSystem } from '../../src/storage/files.js';
import type { StorageWriteData, StorageWriteOptions } from '../../src/storage/contracts.js';
import { IdentityAccessMap, StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { LibraryScanLifecycle } from '../../src/library/library-scan-lifecycle.js';
import { negotiateSource } from '../../src/playback/profile.js';
import { LyricService } from '../../src/lyrics/service.js';
import { searchRemoteLyrics } from '../../src/lyrics/providers.js';
import { maximumTotalClientLogBytes, writeClientLog } from '../../src/system/client-log.js';
import { createBookComicPlugin } from '../../plugins/book-metadata/book-comic-provider.js';
import { createBookEpubPlugin } from '../../plugins/book-metadata/book-epub-provider.js';
import { parseOpfDocument, readOpfMetadata } from '../../plugins/book-metadata/opf-reader.js';
import { testDouble } from '../helpers/test-double.ts';

test('ArchiveService enforces worker slot cap, forwards wakeup on aborted waiter, and enforces per-read maxBytes', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mm-archive-slot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const registry = new StorageRegistry();
  registry.registerType('mem', () => new MemoryStorageAdapter());
  const adapter = await registry.createInstance('books', 'mem', {});
  await adapter.write!('/sample.cbz', Buffer.from('PK\x05\x06' + '\x00'.repeat(18)));
  const vfs = new VirtualFileSystem(registry);
  vfs.mount({ path: '/books', instanceId: 'books', capabilities: {} });
  const identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: '/library', accessRoot: '/books', style: 'posix', returnAccess: 'step6 archive fixture' });
  t.after(() => registry.close());

  let active = 0;
  let peak = 0;
  const service = new BookArchiveService({
    vfs,
    identityMap,
    spoolPath: dir,
    maxConcurrentWorkers: 1,
    createWorker: () => {
      active += 1;
      peak = Math.max(peak, active);
      const emitter = new EventEmitter();
      let terminated = false;
      const worker = Object.assign(emitter, {
        postMessage(message: { id: number; ordinal: number; maxBytes?: number }) {
          queueMicrotask(() => emitter.emit('message', { id: message.id, result: Buffer.from('ok') }));
        },
        terminate() {
          if (!terminated) {
            terminated = true;
            active -= 1;
          }
          return Promise.resolve(0);
        },
      });
      queueMicrotask(() => {
        emitter.emit('message', {
          id: 0,
          result: {
            entries: [
              { key: 'small.xml', size: 2, isDirectory: false },
              { key: 'huge.xml', size: 20 * 1024 * 1024, isDirectory: false },
            ],
            comment: Buffer.alloc(0),
          },
        });
      });
      return testDouble<ReturnType<NonNullable<NonNullable<ConstructorParameters<typeof BookArchiveService>[0]>['createWorker']>>>(worker);
    },
  });
  t.after(() => service.close());

  const first = await service.openArchive({ Path: '/library/sample.cbz' });
  await assert.rejects(first.read(first.entries[1], { maxBytes: 1024 }), /exceeds the maximum supported size/u);
  assert.equal((await first.read(first.entries[0], { maxBytes: 1024 })).toString('utf8'), 'ok');

  const abortedController = new AbortController();
  const second = service.openArchive({ Path: '/library/sample.cbz' }, { signal: abortedController.signal });
  const third = service.openArchive({ Path: '/library/sample.cbz' });
  await new Promise(resolve => setTimeout(resolve, 25));

  // Release slot 1 and immediately abort waiter 2 before microtask resumption.
  const closeFirst = first.close();
  abortedController.abort(new Error('waiter-2-aborted'));
  await closeFirst;

  await assert.rejects(second, /waiter-2-aborted|cancelled/u);
  const thirdLease = await third;
  assert.equal(peak, 1);
  await thirdLease.close();
});

test('LibraryScanLifecycle resets isScanRunning when pre-scan ignore clear or monitor.stop throws', async () => {
  const baseHost = {
    capabilities: {},
    clearIgnoreRuleCache: async () => {},
    getAggregateFolder: async () => ({ Id: '11111111-1111-1111-1111-111111111111', Type: 'AggregateFolder', IsFolder: true }),
    getUserRootFolder: async () => ({ Id: '22222222-2222-2222-2222-222222222222', Type: 'UserRootFolder', IsFolder: true }),
    invalidateChildren: async () => {},
    refreshMetadata: async () => {},
    validateChildren: async () => {},
    withChildren: async (_f: unknown, op: (arg: { pages(): AsyncGenerator<never[]>; markForDeletion(): void; deleteMarked(): void }) => unknown) =>
      op({ async *pages() {}, markForDeletion() {}, deleteMarked() {} }),
    collectionDirectoryExists: async () => true,
    updateInheritedValues: async () => {},
  };

  const clearFail = new LibraryScanLifecycle({
    host: { ...baseHost, clearIgnoreRuleCache: async () => { throw new Error('clear failed'); } },
    monitor: { stop: async () => {}, start: async () => {} },
  });
  await assert.rejects(clearFail.run(), /clear failed/u);
  assert.equal(clearFail.isScanRunning, false);

  const stopFail = new LibraryScanLifecycle({
    host: baseHost,
    monitor: { stop: async () => { throw new Error('stop failed'); }, start: async () => {} },
  });
  await assert.rejects(stopFail.run(), /stop failed/u);
  assert.equal(stopFail.isScanRunning, false);
});

test('negotiateSource honors EnableDirectStream=false on ordinary audio and video playback paths', () => {
  const profile = {
    MaxStreamingBitrate: 120_000_000,
    DirectPlayProfiles: [
      { Type: 'Video', Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac' },
      { Type: 'Audio', Container: 'mp3', AudioCodec: 'mp3' },
    ],
    TranscodingProfiles: [
      { Type: 'Video', Context: 'Streaming', Protocol: 'hls', Container: 'ts', VideoCodec: 'h264', AudioCodec: 'aac' },
      { Type: 'Audio', Context: 'Streaming', Protocol: 'http', Container: 'mp3', AudioCodec: 'mp3' },
    ],
  };

  const makeVideo = () => ({
    Id: '11111111111111111111111111111111',
    Container: 'mp4',
    Protocol: 'File',
    Bitrate: 4_000_000,
    SupportsDirectPlay: true,
    SupportsDirectStream: true,
    SupportsTranscoding: true,
    MediaStreams: [
      { Type: 'Video', Index: 0, Codec: 'h264', BitRate: 3_800_000 },
      { Type: 'Audio', Index: 1, Codec: 'aac', BitRate: 128_000 },
    ],
    MediaAttachments: [],
  });
  const makeAudio = () => ({
    Id: '22222222222222222222222222222222',
    Container: 'mp3',
    Protocol: 'File',
    Bitrate: 320_000,
    SupportsDirectPlay: true,
    SupportsDirectStream: true,
    SupportsTranscoding: true,
    MediaStreams: [{ Type: 'Audio', Index: 0, Codec: 'mp3', BitRate: 320_000 }],
    MediaAttachments: [],
  });

  const videoDisabled = negotiateSource(makeVideo(), { Id: '11111111-1111-1111-1111-111111111111', MediaType: 'Video' }, profile, {
    EnableDirectPlay: true, EnableDirectStream: false, CanHls: () => true, CanRemux: () => true,
  });
  assert.equal(videoDisabled.SupportsDirectPlay, true);
  assert.equal(videoDisabled.SupportsDirectStream, false);

  const audioDisabled = negotiateSource(makeAudio(), { Id: '22222222-2222-2222-2222-222222222222', MediaType: 'Audio' }, profile, {
    EnableDirectPlay: true, EnableDirectStream: false, CanHls: () => true, CanRemux: () => true,
  });
  assert.equal(audioDisabled.SupportsDirectPlay, true);
  assert.equal(audioDisabled.SupportsDirectStream, false);

  const videoEnabled = negotiateSource(makeVideo(), { Id: '11111111-1111-1111-1111-111111111111', MediaType: 'Video' }, profile, {
    EnableDirectPlay: true, EnableDirectStream: true, CanHls: () => true, CanRemux: () => true,
  });
  assert.equal(videoEnabled.SupportsDirectStream, true);
});

test('LyricService skips null lyric paths and searchRemoteLyrics ranks fetcher order case-insensitively', async t => {
  const registry = new StorageRegistry();
  registry.registerType('mem', () => new MemoryStorageAdapter());
  const adapter = await registry.createInstance('music', 'mem', {});
  await adapter.write!('/track.lrc', Buffer.from('[00:01.00]Hello line\n'));
  const vfs = new VirtualFileSystem(registry);
  vfs.mount({ path: '/music', instanceId: 'music', capabilities: {} });
  const identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: '/library', accessRoot: '/music', style: 'posix', returnAccess: 'step6 lyrics fixture' });
  t.after(() => registry.close());

  const itemId = '33333333-3333-3333-3333-333333333333';
  const service = new LyricService({
    vfs,
    identityMap,
    library: testDouble<NonNullable<ConstructorParameters<typeof LyricService>[0]['library']>>({
      options: {},
      withItemRecord: async <Result>(_id: string, _opts: unknown, fn: (item: { Id: string; Type: string; Path: string }) => Result) =>
        fn({ Id: itemId, Type: 'Audio', Path: '/library/track.mp3' }),
    }),
    store: {
      run: async fn => fn({
        schemaName: 'public',
        client: {
          query: async () => ({
            rows: [
              { Path: null, StreamIndex: 0 },
              { Path: Buffer.from('/library/track.lrc', 'utf8'), StreamIndex: 1 },
            ],
          }),
        },
      } as never),
    },
  });

  const parsed = await service.read(itemId);
  assert.ok(parsed);
  assert.equal(parsed.Lyrics[0]?.Text, 'Hello line');

  const results = await searchRemoteLyrics({
    providers: () => [
      {
        name: 'AlphaProvider',
        order: 0,
        search: async () => [{ id: 'a', providerName: 'AlphaProvider', metadata: {}, lyrics: { format: 'lrc', bytes: Buffer.from('[00:01.00]A') } }],
        getLyrics: async () => null,
      },
      {
        name: 'BetaProvider',
        order: 1,
        search: async () => [{ id: 'b', providerName: 'BetaProvider', metadata: {}, lyrics: { format: 'lrc', bytes: Buffer.from('[00:01.00]B') } }],
        getLyrics: async () => null,
      },
    ],
  }, { Id: itemId, Path: '/library/track.mp3' }, {
    libraryOptions: { LyricFetcherOrder: ['betaprovider', 'alphaprovider'] },
  });
  assert.deepEqual(results.map(item => item.ProviderName), ['BetaProvider', 'AlphaProvider']);
});

test('writeClientLog serializes concurrent uploads so total directory quota cannot be bypassed', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mm-client-log-race-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Pre-seed an existing upload log just 10 bytes below the total directory quota.
  const seed = path.join(dir, 'upload_seed_1.0_20260101000000_00000000000000000000000000000000.log');
  const handle = await open(seed, 'w');
  try { await handle.truncate(maximumTotalClientLogBytes - 10); } finally { await handle.close(); }
  assert.equal((await stat(seed)).size, maximumTotalClientLogBytes - 10);

  const outcomes = await Promise.allSettled([
    writeClientLog({ directory: dir, clientName: 'A', clientVersion: '1', source: [Buffer.alloc(8, 0x61)] }),
    writeClientLog({ directory: dir, clientName: 'B', clientVersion: '1', source: [Buffer.alloc(8, 0x62)] }),
  ]);
  const fulfilled = outcomes.filter(item => item.status === 'fulfilled');
  const rejected = outcomes.filter(item => item.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'Exactly one concurrent upload fits within the remaining 10-byte quota.');
  assert.equal(rejected.length, 1, 'The second concurrent upload must fail with 413 instead of exceeding quota.');
  assert.equal((rejected[0] as PromiseRejectedResult).reason.status, 413);
});

test('StorageFileSystem returns bigint size for non-fileStat adapters and forwards full StorageWriteOptions', async t => {
  const observedWrites: Array<{ path: string; options: StorageWriteOptions }> = [];
  const registry = new StorageRegistry();
  registry.registerType('number-stat', () => {
    const backing = new MemoryStorageAdapter();
    return Object.assign(backing, {
      async stat() {
        return { name: 'file.bin', kind: 'file' as const, size: 123, modified: '2026-01-01T00:00:00Z', version: 'v1', versionReliability: 'strong' as const };
      },
      async write(target: string, _data: StorageWriteData, options: StorageWriteOptions = {}) {
        observedWrites.push({ path: target, options });
        return { size: 3n, atomic: true };
      },
    });
  });
  await registry.createInstance('custom', 'number-stat', {});
  const vfs = new VirtualFileSystem(registry);
  vfs.mount({ path: '/custom', instanceId: 'custom', capabilities: { create: true, replace: true, conditionalWrite: true, atomicReplace: true } });
  const identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: '/root', accessRoot: '/custom', style: 'posix', returnAccess: 'step6 files fixture' });
  const fsApi = new StorageFileSystem({ vfs, identityMap });
  t.after(() => registry.close());

  const big = await fsApi.stat('/root/file.bin', { bigint: true });
  assert.equal(typeof big.size, 'bigint');
  assert.equal(big.size, 123n);

  await fsApi.writeFile('/root/out.bin', Buffer.from('abc'), {
    ifMatch: 'v1', metadataHidden: true, contentType: 'application/octet-stream', atomic: true, overwrite: false,
  });
  assert.equal(observedWrites.length, 1);
  assert.equal(observedWrites[0].options.ifMatch, 'v1');
  assert.equal(observedWrites[0].options.metadataHidden, true);
  assert.equal(observedWrites[0].options.contentType, 'application/octet-stream');
  assert.equal(observedWrites[0].options.overwrite, false);
});

test('Comic/EPUB plugins cap XML reads, normalize Windows OPF paths, and readOpfMetadata scales linearly', async () => {
  const seenComicLimits: Array<number | undefined> = [];
  const comic = createBookComicPlugin({
    fileSystem: {
      stat: async () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }); },
      readFile: async () => Buffer.alloc(0),
    },
    openArchive: async () => ({
      entries: [{ key: 'ComicInfo.xml', size: 100, isDirectory: false }],
      comment: Buffer.alloc(0),
      findEntry: key => key === 'ComicInfo.xml' ? { key: 'ComicInfo.xml', size: 100, isDirectory: false } : null,
      read: async (_entry, options) => {
        seenComicLimits.push(options?.maxBytes);
        return Buffer.from('<ComicInfo><Title>Bounded Comic</Title></ComicInfo>');
      },
      close: async () => 0,
    }),
  });
  const comicMeta = await comic.providers[0].getMetadata(
    { Id: '44444444-4444-4444-4444-444444444444', Path: '/books/issue.cbz' },
    { fileSystemMetadata: async () => ({ exists: true, kind: 'file', modified: '2026-01-01T00:00:00Z' }) },
  );
  assert.equal(comicMeta.HasMetadata, true);
  assert.equal(comicMeta.Item?.Name, 'Bounded Comic');
  assert.equal(seenComicLimits[0], 16 * 1024 * 1024);

  const epub = createBookEpubPlugin({
    openArchive: async () => {
      const containerXml = Buffer.from(
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
        + '<rootfiles><rootfile full-path="OEBPS\\content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      );
      const opfXml = Buffer.from(
        '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
        + '<dc:title id="t1">Normalized EPUB</dc:title><meta refines="#t1" property="title-type">main</meta></metadata></package>',
      );
      const map = new Map<string, Buffer>([['META-INF/container.xml', containerXml], ['OEBPS/content.opf', opfXml]]);
      return {
        entries: [...map.entries()].map(([key, bytes]) => ({ key, size: bytes.length, isDirectory: false })),
        comment: Buffer.alloc(0),
        findEntry: key => (key && map.has(key) ? { key, size: map.get(key)!.length, isDirectory: false } : null),
        read: async (entry, options) => {
          assert.equal(options?.maxBytes, 16 * 1024 * 1024);
          return map.get(entry.key!)!;
        },
        close: async () => 0,
      };
    },
  });
  const epubMeta = await epub.providers[0].getMetadata(
    { Id: '55555555-5555-5555-5555-555555555555', Path: '/books/book.epub' },
    { fileSystemMetadata: async () => ({ exists: true, kind: 'file', modified: '2026-01-01T00:00:00Z' }) },
  );
  assert.equal(epubMeta.HasMetadata, true);
  assert.equal(epubMeta.Item?.Name, 'Normalized EPUB');

  // Verify single-pass OPF parsing on a large metadata tree with 400 title-type/file-as metas
  const extraMetas = Array.from({ length: 400 }, (_, i) =>
    `<dc:title id="t${i}">Alt ${i}</dc:title><meta refines="#t${i}" property="title-type">subtitle</meta>`).join('');
  const largeOpf = parseOpfDocument(Buffer.from(
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
    + extraMetas
    + '<dc:title id="main">Main Title</dc:title><meta refines="#main" property="title-type">main</meta>'
    + '<meta refines="#main" property="file-as">Title, Main</meta></metadata></package>',
    'utf8',
  ));
  const parsedOpf = readOpfMetadata(largeOpf);
  assert.equal(parsedOpf.Item.Name, 'Main Title');
  assert.equal(parsedOpf.Item.ForcedSortName, 'Title, Main');
});
