import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { deflateSync } from 'node:zlib';
import { EventEmitter } from 'node:events';
import type dgram from 'node:dgram';
import { parseNfo } from '../../plugins/nfo/parser.js';
import { readNfoSaveXml } from '../../plugins/nfo/partial-xml.js';
import { serializeNfo } from '../../plugins/nfo/saver.js';
import { createBookComicPlugin } from '../../src/metadata/book-comic-provider.js';
import { TmdbClient } from '../../plugins/tmdb/client.js';
import { createTmdbMissingEpisodeProvider } from '../../plugins/tmdb/missing-episodes.js';
import { readPhotoTags } from '../../src/metadata/photo-tags.js';
import { createSchedulesDirectProvider } from '../../plugins/schedules-direct/provider.js';
import { getSchedulePrograms } from '../../plugins/schedules-direct/programs.js';
import { discoverDevices } from '../../plugins/hdhomerun/discovery.js';
import { HdHomerunTuner } from '../../plugins/hdhomerun/tuner.js';
import { testDouble } from '../helpers/test-double.ts';
import { testFileSystem } from '../storage/plugin-files.ts';
import type { TmdbNativeItem, TmdbSeriesState } from '../../plugins/tmdb/missing-item-types.js';

function pngChunk(type: string, data: Buffer): Buffer {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const typeBytes = Buffer.from(type, 'ascii');
  let crc = 0xffffffff;
  for (const byte of typeBytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBytes.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
  return out;
}

test('NFO parser rejects float32 overflow on ratings and criticrating', () => {
  const overflowXml = `<movie>
    <title>Overflow</title>
    <rating>${'9'.repeat(60)}</rating>
    <criticrating>${'9'.repeat(60)}</criticrating>
  </movie>`;
  const parsed = parseNfo(overflowXml, { type: 'Movie' });
  assert.equal(parsed.Item.CommunityRating, undefined);
  assert.equal(parsed.Item.CriticRating, undefined);

  const valid = parseNfo('<movie><rating>8.5</rating><criticrating>92</criticrating></movie>', { type: 'Movie' });
  assert.equal(valid.Item.CommunityRating, Math.fround(8.5));
  assert.equal(valid.Item.CriticRating, 92);
});

test('NFO partial XML reader rejects NUL and surrogate character references', () => {
  for (const bad of ['<movie><title>&#0;</title></movie>', '<movie><title>&#x0;</title></movie>', '<movie><title>&#xD800;</title></movie>', '<movie><title>&#57343;</title></movie>']) {
    const doc = readNfoSaveXml(bad);
    assert.ok(doc.error instanceof Error, `Expected error for ${bad}`);
  }
  const valid = readNfoSaveXml('<movie><title>&#x41;&#66;</title></movie>');
  assert.equal(valid.error, null);
  assert.equal(valid.root?.children[0]?.text, 'AB');
});

test('NFO saver avoids duplicate provider ID elements across differing key casings', async () => {
  const prepared = await serializeNfo({
    Type: 'Movie',
    Name: 'CaseTest',
    ProviderIds: { CustomKey: '111', customkey: '222' },
  }, { fileSystem: testFileSystem, spoolRoot: os.tmpdir() });
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of prepared.stream()) chunks.push(Buffer.from(chunk));
    const xml = Buffer.concat(chunks).toString('utf8');
    const matches = xml.match(/<customkeyid>/g) ?? [];
    assert.equal(matches.length, 1);
  } finally {
    await prepared.close();
  }
});

test('BookComicProvider enforces 16 MiB cap on external ComicInfo.xml and forwards abort signal to imageAssets.openRead', async () => {
  let receivedSignal: AbortSignal | undefined;
  const controller = new AbortController();
  const warnings: unknown[] = [];
  const [provider] = createBookComicPlugin({
    fileSystem: testDouble<NonNullable<NonNullable<Parameters<typeof createBookComicPlugin>[0]>['fileSystem']>>({
      async stat() { return { isFile: () => true, modified: '2026-10-01T00:00:00.0000000Z' }; },
      async readFile(_path, options) {
        assert.equal(options.maxBytes, 16 * 1024 * 1024);
        return Buffer.alloc(16 * 1024 * 1024 + 1, 0x20);
      },
    }),
    logger: { warn(error) { warnings.push(error); } },
  }).providers;

  // Path 1: imageAssets.openRead receives signal and enforces 16 MiB stream limit.
  const oversizeStreamResult = await provider.getMetadata({ Path: 'Z:\\Comics\\book.cbr' }, {
    signal: controller.signal,
    fileSystemMetadata: async () => ({ exists: true, kind: 'file' as const }),
    imageAssets: {
      async openRead(_path, options) {
        receivedSignal = options?.signal;
        return {
          stream: (async function* () {
            yield Buffer.alloc(9 * 1024 * 1024, 0x20);
            yield Buffer.alloc(8 * 1024 * 1024, 0x20);
          })(),
          async close() {},
        };
      },
    },
  });
  assert.equal(receivedSignal, controller.signal);
  assert.deepEqual(oversizeStreamResult, { HasMetadata: false });
  assert.ok(warnings.some(err => err instanceof RangeError));

  // Path 2: fileSystem.readFile receives maxBytes and also enforces returned length.
  warnings.length = 0;
  const oversizeFsResult = await provider.getMetadata({ Path: 'Z:\\Comics\\book.cbr' }, {
    signal: controller.signal,
    fileSystemMetadata: async () => ({ exists: true, kind: 'file' as const }),
  });
  assert.deepEqual(oversizeFsResult, { HasMetadata: false });
  assert.ok(warnings.some(err => err instanceof RangeError));
});

test('TMDB client cache keys isolate ExcludeTagsMovies, ExcludeTagsSeries, and IncludeAdult changes', async () => {
  const calls: URL[] = [];
  const client = new TmdbClient({
    apiKey: 'test-key',
    baseUrl: 'https://tmdb.invalid/3/',
    configuration: { ExcludeTagsMovies: false, ExcludeTagsSeries: false, IncludeAdult: false },
    fetch: async (input) => {
      const url = new URL(String(input));
      calls.push(url);
      if (url.pathname.endsWith('/configuration')) return Response.json({ images: { secure_base_url: 'https://img.invalid/' } });
      if (url.pathname.includes('/search/')) return Response.json({ results: [{ id: calls.length }] });
      return Response.json({ id: 42, append: url.searchParams.get('append_to_response') });
    },
  });
  try {
    const firstMovie = await client.movie(42, 'en', null, 'US') as { append: string };
    assert.ok(firstMovie.append.includes('keywords'));
    client.configuration.ExcludeTagsMovies = true;
    const secondMovie = await client.movie(42, 'en', null, 'US') as { append: string };
    assert.ok(!secondMovie.append.includes('keywords'));

    const firstSeries = await client.series(42, 'en', null, 'US') as { append: string };
    assert.ok(firstSeries.append.includes('keywords'));
    client.configuration.ExcludeTagsSeries = true;
    const secondSeries = await client.series(42, 'en', null, 'US') as { append: string };
    assert.ok(!secondSeries.append.includes('keywords'));

    const firstSearch = await client.search('Movie', 'Test', 2020, 'en', 'US') as Array<{ id: number }>;
    client.configuration.IncludeAdult = true;
    const secondSearch = await client.search('Movie', 'Test', 2020, 'en', 'US') as Array<{ id: number }>;
    assert.notEqual(firstSearch[0].id, secondSearch[0].id);
  } finally {
    client.close();
  }
});

test('TMDB missing episodes respects physical multi-episode IndexNumberEnd ranges and rebuilds PresentationUniqueKey on renumber', async () => {
  const removed: string[] = [];
  const created: TmdbNativeItem[] = [];
  const updated: TmdbNativeItem[] = [];

  const series: TmdbNativeItem = {
    Id: '10000000-0000-0000-0000-000000000001',
    Type: 'Series',
    Name: 'MultiShow',
    ProviderIds: { Tmdb: '100' },
  };
  const season1: TmdbNativeItem = {
    Id: '10000000-0000-0000-0000-000000000002',
    Type: 'Season',
    IndexNumber: 1,
    Name: 'Season 1',
    IsVirtualItem: false,
  };
  const physicalMulti: TmdbNativeItem = {
    Id: '10000000-0000-0000-0000-000000000003',
    Type: 'Episode',
    ParentIndexNumber: 1,
    IndexNumber: 1,
    IndexNumberEnd: 2,
    IsVirtualItem: false,
    IsFileProtocol: true,
    Path: '/media/S01E01-E02.mkv',
  };
  const virtualCoveredByMulti: TmdbNativeItem = {
    Id: '10000000-0000-0000-0000-000000000004',
    Type: 'Episode',
    ParentIndexNumber: 1,
    IndexNumber: 2,
    IsVirtualItem: true,
    Path: null,
    ProviderIds: { Tmdb: '202' },
    PresentationUniqueKey: 'old-key-ep2',
  };
  const virtualRenumbered: TmdbNativeItem = {
    Id: '10000000-0000-0000-0000-000000000005',
    Type: 'Episode',
    ParentIndexNumber: 1,
    IndexNumber: 3,
    ParentId: season1.Id,
    SeasonId: season1.Id,
    SeasonName: season1.Name,
    IsVirtualItem: true,
    Path: null,
    Name: 'Episode 3',
    ProviderIds: { Tmdb: '203' },
    PresentationUniqueKey: 'stale-ep3-key',
  };
  const items = [season1, physicalMulti, virtualCoveredByMulti, virtualRenumbered];

  const state: TmdbSeriesState = {
    linkedChildren: testDouble<TmdbSeriesState['linkedChildren']>({
      schemaName: 'test_cohort',
      admitScope: () => ({ release() {}, async run<Result>(op: (session: never) => Result | PromiseLike<Result>) { return op({ client: { query: async () => ({ rows: [] }) } } as never); } }),
      async releaseStateScope() {},
      async flushReleases() {},
      async run<Result>(op: (session: never) => Result | PromiseLike<Result>) { return op({ query: async () => ({ rows: [] }) } as never); },
    }),
    presentationUniqueKey: 'series-key',
    getNewItemId: (p) => `new-${p}`,
    async recursive() {
      return {
        async *pages() { yield items; },
        async withItemAtOrdinal(ordinal, op) { return op(items[Number(ordinal) - 1]); },
      };
    },
    async contextFor() { return { parent: series }; },
    async close() {},
  };

  const libraryId = 'A0000000000000000000000000000001';
  const provider = createTmdbMissingEpisodeProvider({
    configuration: { ImportMissingEpisodes: true, ImportUnairedEpisodes: true, ImportSpecials: false, UpcomingEpisodeGracePeriodDays: 0, EnabledMissingEpisodeLibraries: [libraryId] },
    async series() { return { id: 100, seasons: [{ season_number: 1, name: 'Season 1' }] }; },
    async season() {
      return {
        episodes: [
          { episode_number: 1, id: 201, name: 'Ep 1', air_date: '2020-01-01' },
          { episode_number: 2, id: 202, name: 'Ep 2', air_date: '2020-01-02' },
          { episode_number: 4, id: 203, name: 'Ep 4 (renumbered)', air_date: '2020-01-04' },
        ],
      };
    },
    imageUrl() { return null; },
  }, {
    async load() { return state; },
    async remove(item) { removed.push(item.Id); },
    async createSeason() { throw new Error('Season already exists'); },
    async createEpisode(_series, _season, _remote, episodeNumber) {
      const ep: TmdbNativeItem = { Id: 'created-' + episodeNumber, Type: 'Episode', IndexNumber: episodeNumber };
      created.push(ep);
      return ep;
    },
    async update(episode) { updated.push(episode); },
    async saveStill() { return false; },
    async withItem(item, op) { return op(item); },
    utcToday: () => new Date('2026-01-01T00:00:00Z'),
  });

  await provider.fetch(series, { collectionFolderIds: [libraryId] });

  assert.deepEqual(removed, [virtualCoveredByMulti.Id], 'Virtual episode covered by physical IndexNumberEnd must be pruned.');
  assert.equal(created.length, 0, 'Episode 2 must not be recreated when covered by multi-episode physical file.');
  assert.equal(updated.length, 1);
  assert.equal(updated[0].IndexNumber, 4);
  assert.notEqual(updated[0].PresentationUniqueKey, 'stale-ep3-key', 'PresentationUniqueKey must be rebuilt after episode renumbering.');
});

test('photo-tags rejects non-finite XMP rationals and guards depleted PNG text budget before inflateSync', () => {
  const xmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/">
    <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
      <rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/">
        <exif:FNumber>Infinity</exif:FNumber>
        <exif:ExposureTime>NaN</exif:ExposureTime>
        <exif:FocalLength>1e400/1</exif:FocalLength>
      </rdf:Description>
    </rdf:RDF>
  </x:xmpmeta>`;
  const iTXtData = Buffer.concat([
    Buffer.from('XML:com.adobe.xmp\0\0\0\0\0', 'latin1'),
    Buffer.from(xmp, 'utf8'),
  ]);
  const pngWithBadXmp = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', Buffer.alloc(13)),
    pngChunk('iTXt', iTXtData),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  const parsed = readPhotoTags(pngWithBadXmp, '.png');
  assert.equal(parsed.ExposureTime, null);
  assert.equal(parsed.FocalLength, null);

  // Deplete the 16 MiB text budget with tEXt, then add a compressed zTXt chunk.
  const hugeText = Buffer.concat([Buffer.from('Comment\0', 'latin1'), Buffer.alloc(16 * 1024 * 1024, 0x61)]);
  const ztxt = Buffer.concat([Buffer.from('Author\0\0', 'latin1'), deflateSync(Buffer.from('ok'))]);
  const pngOverBudget = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', Buffer.alloc(13)),
    pngChunk('tEXt', hugeText),
    pngChunk('zTXt', ztxt),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  assert.throws(() => readPhotoTags(pngOverBudget, '.png'), /metadata size limit|PNG/i);
});

test('Schedules Direct isolates login lockout per account and ignores NaN retryTime on code 7100', async () => {
  let badUserAttempts = 0;
  const provider = createSchedulesDirectProvider({
    fetch: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/token')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { username?: string };
        if (body.username === 'bad-user') {
          badUserAttempts++;
          return Response.json({ code: 4004, message: 'INVALID_USER' });
        }
        return Response.json({ code: 0, message: 'OK', token: 'tok-' + body.username });
      }
      if (url.endsWith('/status')) return Response.json({ code: 0, lineups: [{ lineup: 'USA-TEST' }] });
      if (url.includes('/headends')) return Response.json([{ lineups: [{ lineup: 'USA-TEST', name: 'Test', uri: '/20141201/lineups/USA-TEST' }] }]);
      return Response.json({ code: 0 });
    },
  });

  await assert.rejects(
    () => provider.getLineups({ Username: 'bad-user', Password: 'pw' }, 'US', '10001'),
    /Schedules Direct request failed|Could not authenticate/i,
  );
  // Second attempt for bad-user is locally locked out without hitting /token again.
  await assert.rejects(
    () => provider.getLineups({ Username: 'bad-user', Password: 'pw' }, 'US', '10001'),
    /Could not authenticate/i,
  );
  assert.equal(badUserAttempts, 1);
  // A different account must NOT be locked out by bad-user's 4004 response.
  const lineups = await provider.getLineups({ Username: 'good-user', Password: 'pw' }, 'US', '10001');
  assert.equal(Array.isArray(lineups), true);

  // Unparseable retryTime on code 7100 must not cache NaN in retryTimes.
  const retryTimes = new Map<string, number>();
  await assert.rejects(() => getSchedulePrograms('10001', '2026-10-01T00:00:00Z', '2026-10-01T23:59:59Z', {
    api: 'https://json.schedulesdirect.org/20141201',
    async post(path) {
      if (path === '/schedules/md5') return { '10001': {} };
      if (path === '/schedules') return [{ code: 7100, retryTime: 'not-a-valid-date' }];
      return [];
    },
    cacheName: (...parts) => parts.join('_'),
    readCache: async () => null,
    writeCache: async () => {},
    pruneScheduleCache: async () => {},
    applyCode: async () => {},
    now: () => Date.parse('2026-10-01T00:00:00Z'),
    retryTimes,
  }), /Could not get the schedule/);
  assert.equal(retryTimes.size, 0);
});

test('HDHomeRun discovery bounds queued packets and deleteHostCache clears in-memory caches', async () => {
  let socketRef: (EventEmitter & Partial<dgram.Socket>) | undefined;
  const processed: string[] = [];
  const devices = await discoverDevices(30, {
    createSocket: () => {
      const emitter = new EventEmitter() as EventEmitter & Partial<dgram.Socket>;
      emitter.bind = ((_port?: number, _addr?: string, cb?: () => void) => {
        queueMicrotask(() => { cb?.(); emitter.emit('listening'); });
        return emitter;
      }) as dgram.Socket['bind'];
      emitter.setBroadcast = () => {};
      emitter.send = ((_buf, _port, _addr, cb?: (err: Error | null) => void) => {
        cb?.(null);
        // Flood 400 valid packets synchronously before the async consumer drains them.
        const payload = Buffer.alloc(16);
        payload[1] = 3;
        for (let i = 0; i < 400; i++) {
          emitter.emit('message', payload, { address: `10.0.${Math.floor(i / 256)}.${i % 256}`, family: 'IPv4', port: 65001, size: 16 });
        }
      }) as dgram.Socket['send'];
      emitter.close = ((cb?: () => void) => { cb?.(); return emitter; }) as dgram.Socket['close'];
      socketRef = emitter;
      return emitter as unknown as dgram.Socket;
    },
    async getDevice(url) {
      processed.push(url);
      return { url };
    },
  });
  assert.ok(socketRef);
  assert.ok(devices.length <= 257, `Expected bounded discovery queue (<= 257), got ${devices.length}`);
  assert.ok(processed.length <= 257);

  // Verify deleteHostCache invalidates in-memory #model and #channels caches.
  let discoverCalls = 0, lineupCalls = 0;
  const tuner = new HdHomerunTuner({
    cachePath: '/virtual-cache',
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith('/discover.json')) {
        discoverCalls++;
        return Response.json({ ModelNumber: 'HDHR', FriendlyName: 'Tuner', DeviceID: 'D1', TunerCount: 2, BaseURL: 'http://127.0.0.1:5004', LineupURL: 'http://127.0.0.1:5004/lineup.json' });
      }
      lineupCalls++;
      return Response.json([{ GuideNumber: '1.1', GuideName: 'Chan ' + lineupCalls, URL: 'http://127.0.0.1:5004/auto/v1.1' }]);
    },
  });
  tuner.connect({
    liveTv: {
      admitRead: () => ({
        async getConfiguration() {
          return {
            TunerHosts: [{
              Id: 'tuner-1', Type: 'hdhomerun', Url: 'http://127.0.0.1:5004',
              ImportFavoritesOnly: false, AllowHWTranscoding: false, AllowFmp4TranscodingContainer: false,
              AllowStreamSharing: true, FallbackMaxStreamingBitrate: 30000000, EnableStreamLooping: false,
              Source: null, TunerCount: 2, UserAgent: null, IgnoreDts: true, ReadAtNativeFramerate: false,
            }],
          };
        },
        release() {},
      }),
    },
    fileSystem: testDouble<NonNullable<NonNullable<Parameters<HdHomerunTuner['connect']>[0]>['fileSystem']>>({
      open: async () => { throw Object.assign(new Error('unused'), { code: 'ENOENT' }); },
      readFile: async () => { throw Object.assign(new Error('unused'), { code: 'ENOENT' }); },
      unlink: async () => {},
    }),
  });
  try {
    const first = await tuner.getChannels(true);
    assert.equal(first[0]?.Name, 'Chan 1');
    const cached = await tuner.getChannels(true);
    assert.equal(cached[0]?.Name, 'Chan 1');
    assert.equal(discoverCalls, 1);
    assert.equal(lineupCalls, 1);

    await tuner.deleteHostCache('tuner-1');
    const refreshed = await tuner.getChannels(true);
    assert.equal(refreshed[0]?.Name, 'Chan 2');
    assert.equal(discoverCalls, 2);
    assert.equal(lineupCalls, 2);
  } finally {
    await tuner.close();
  }
});
