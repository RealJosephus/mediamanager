import { testDouble } from '../helpers/test-double.ts';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import type { PostgresStore } from '../../src/database/query-contracts.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { parseSourceUri } from '../../src/storage/uri.js';
import { saveSubtitle } from '../../src/playback/subtitle-storage.js';
import { videoHardware } from '../../src/media-execution/video-hardware.js';
import { decodeBookXml, parseOpfDocument, readOpfMetadata } from '../../plugins/book-metadata/opf-reader.js';
import { MetadataImages } from '../../src/metadata/images.js';
import { planSeriesEpisodes } from '../../src/library/live-tv-series-schedule.js';
import { skipperRows } from '../../src/migration/intro-skipper.js';
import { writeMarker } from '../../src/migration/emby/chapter-markers.js';
import { decodeHttpLyrics, LyricService } from '../../src/lyrics/service.js';
import { writeLyricBytes } from '../../src/lyrics/mutations.js';

test('parseSourceUri lowercases non-special host and rejects encoded traversal segments while preserving opaque %2F', () => {
  const parsed = parseSourceUri('storage://MOUNT-A/movies/sample.mkv');
  assert.equal(parsed.origin, 'storage://mount-a');
  assert.equal(parsed.pathname, '/movies/sample.mkv');
  assert.equal(parseSourceUri('https://example.test/library/a%2Fb.srt').pathname, '/library/a%2Fb.srt');
  assert.throws(() => parseSourceUri('storage://mount-a/movies/%2e%2e/secret.mkv'), /path|segment|invalid/iu);
  assert.throws(() => parseSourceUri('storage://mount-a/movies/%2f..%2fsecret.mkv'), /path|segment|invalid/iu);
  assert.throws(() => parseSourceUri('storage://mount-a/movies/a%5cb.mkv'), /path|segment|invalid/iu);
  assert.throws(() => parseSourceUri('storage://mount-a/movies/a%00b.mkv'), /path|segment|invalid/iu);
});

test('saveSubtitle rejects path traversal in language unconditionally', async () => {
  const library = {
    options: { metadataPath: '/metadata' },
    getCollectionFolders: async () => [],
    getLibraryOptions: async () => ({ SaveSubtitlesWithMedia: false }),
  };
  const item = { Id: '11111111-1111-1111-1111-111111111111', Path: '/media/movie.mkv', Type: 'Movie' };
  const fakeFs = { vfs: { resolveFileHandle() { throw new Error('should not reach vfs'); } }, accessPath: <Value>(p: Value) => p };
  for (const badLanguage of ['../evil', 'en/../../x', 'en\\evil', '..', '.', 'en\0x']) {
    await assert.rejects(
      () => saveSubtitle(testDouble<NonNullable<ReturnType<typeof import('../../src/playback/subtitle-storage.js').subtitleDestinations>>>({ library, mediaFiles: testDouble<import('../../src/storage/files.js').StorageFileSystem<Pick<import('../../src/storage/identity-mapping.js').IdentityAccessMap, string>>>(fakeFs), metadataFiles: testDouble<import('../../src/storage/files.js').StorageFileSystem<Pick<import('../../src/storage/identity-mapping.js').IdentityAccessMap, string>>>(fakeFs) }), item, { Language: badLanguage }, 'srt', Buffer.from('1\n')),
      error => failureProperty(error, 'status') === 400,
    );
  }
});

test('videoHardware ignores VaapiDevice and QsvDevice containing option separators', () => {
  const caps = {
    hwaccels: ['vaapi', 'qsv'],
    encoders: ['h264_vaapi', 'h264_qsv'],
    decoders: ['h264'],
    filters: ['scale_vaapi', 'scale_qsv'],
    version: '7.1.0',
  };
  const video = { Codec: 'h264', BitDepth: 8, PixelFormat: 'yuv420p', Width: 1920, Height: 1080 };
  const host = { platform: 'linux', deviceExists: () => true };

  const vaapi = videoHardware(
    video, 'VideoFile', 'h264', {},
    { HardwareAccelerationType: 'vaapi', VaapiDevice: '/dev/dri/renderD128,extra=1', EnableHardwareEncoding: true },
    caps, host,
  );
  assert.equal(vaapi.inputArgs.some(arg => arg.includes('extra=1')), false);

  const qsv = videoHardware(
    video, 'VideoFile', 'h264', {},
    { HardwareAccelerationType: 'qsv', QsvDevice: '/dev/dri/renderD128:bad', EnableHardwareEncoding: true },
    caps, host,
  );
  assert.equal(qsv.inputArgs.some(arg => arg.includes(':bad')), false);
});

test('OPF reader preserves explicit utf-32be encoding and handles comments, CDATA, and entities linearly', () => {
  const xml = '<?xml version="1.0" encoding="utf-32be"?><package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Title &amp; <!-- c --> <![CDATA[Raw]]></dc:title></metadata></package>';
  const be = Buffer.alloc(4 + xml.length * 4);
  be[2] = 0xfe;
  be[3] = 0xff;
  for (let i = 0; i < xml.length; i++) be.writeUInt32BE(xml.codePointAt(i)!, 4 + i * 4);
  const decoded = decodeBookXml(be);
  assert.ok(decoded.includes('Title &amp;'));
  const doc = parseOpfDocument(be);
  const meta = readOpfMetadata(doc);
  assert.equal(meta.Item.Name, 'Title &  Raw');
});

test('OPF reader uses UTF-8 when only a body attribute mentions another encoding', () => {
  const xml = '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/">'
    + '<metadata><dc:title encoding="iso-8859-1">Résumé</dc:title></metadata></package>';
  assert.equal(readOpfMetadata(parseOpfDocument(Buffer.from(xml))).Item.Name, 'Résumé');
});

test('HTTP lyrics use the declared UTF-16BE charset and consume only its first BOM', () => {
  const lyrics = '[00:01.00]First line';
  const encode = (text: string) => Buffer.from(text, 'utf16le').swap16();
  const contentType = 'text/plain; charset=utf-16be';
  assert.equal(decodeHttpLyrics(encode(lyrics), contentType), lyrics);
  assert.equal(decodeHttpLyrics(encode('\ufeff' + lyrics), contentType), lyrics);
  assert.equal(decodeHttpLyrics(encode('\ufeff\ufeff' + lyrics), contentType), '\ufeff' + lyrics);
});

test('lyric cursor operations use the borrowed connection for selection and cleanup', async () => {
  const statements: (string | { text: string; signal?: unknown })[] = [], signal = new AbortController().signal;
  const database: PostgresDatabase = testDouble<PostgresDatabase>({
    schemaName: 'lyrics',
    client: testDouble<PostgresDatabase['client']>({ query: async (statement: string | { text: string; signal?: unknown }) => {
      statements.push(statement);
      return { rows: [] };
    } }),
    async transaction<Result>(operation: (database: PostgresDatabase) => Result | PromiseLike<Result>, options: unknown): Promise<Result> {
      assert.deepEqual(options, { readOnly: true, signal });
      return operation(database);
    },
  });
  const store: Pick<PostgresStore<PostgresDatabase>, 'run'> & { runChild: () => never } = {
    run: async operation => operation(database),
    runChild: () => assert.fail('The lyrics cursor must use the borrowed connection.'),
  };
  const service = new LyricService({ store: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LyricService>[0]>["store"]>>(store), library: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LyricService>[0]>["library"]>>({ options: {} }), fileSystem: testDouble<import('../../src/storage/files.js').StorageFileSystem<Pick<import('../../src/storage/identity-mapping.js').IdentityAccessMap, string>>>({}) });
  await service.streamPaths('7d700000-0000-0000-0000-000000000001', async pages => {
    for await (const page of pages) assert.fail('Unexpected lyric page: ' + page);
  }, { signal });
  assert.ok(typeof statements[0] !== 'string');
  assert.match(statements[0].text, /^DECLARE lyric_mutation_paths/u);
  assert.equal(statements[0].signal, signal);
  assert.deepEqual(statements.slice(1), [
    { text: 'FETCH FORWARD 128 FROM lyric_mutation_paths', signal },
    'CLOSE lyric_mutation_paths',
  ]);
});

test('lyrics for an opaque source URI use the managed directory and the media filename', async () => {
  const item = { Id: '11111111-1111-1111-1111-111111111111', Type: 'Audio',
    Path: 'https://example.invalid/media/Track.mp3?part=album/track' };
  const target = '/metadata/library/11/11111111111111111111111111111111/Track.lrc';
  const bytes = Buffer.from('[00:01.00]First line');
  const service = testDouble<Parameters<typeof writeLyricBytes>[0]>({
    library: { options: { metadataPath: '/metadata' } },
    vfs: { resolveFileHandle(filename, mode) {
      assert.deepEqual([filename, mode], [target, 'w']);
      return {};
    } },
    fileSystem: { accessPath: <Value>(path: Value) => path, mkdir: async () => {},
      writeFile: async <Value>(path: Value, contents: unknown) => assert.deepEqual([path, contents], [target, bytes]) } });
  await writeLyricBytes(service, item, 'LRC', bytes, { SaveLyricsWithMedia: true });
});

test('MetadataImages download rejects dangerous SVG payloads', async () => {
  const payloads = [
    '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>hi</div></foreignObject></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)">x</a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/a.png"/></svg>',
  ];
  for (const [idx, svg] of payloads.entries()) {
    const images = new MetadataImages({
      allowPrivateAddresses: true,
      validateProviderImageBytes: true,
      fetch: async () => new Response(svg, { status: 200, headers: { 'content-type': 'image/svg+xml' } }),
    });
    await assert.rejects(
      () => images.download(`https://images.example/${idx}.svg`),
      /valid image data|SVG|unsupported|rejected|invalid/iu,
    );
  }
});

test('series timers compare the two times of day using the native strict ten-minute window', async () => {
  const series = {
    Id: 'series-1',
    ChannelId: 'chan-1',
    StartDate: '2026-06-01T23:58:00.0000000Z',
    EndDate: '2026-06-02T00:58:00.0000000Z',
    RecordAnyTime: false,
    RecordAnyChannel: true,
    RecordNewOnly: false,
    Days: [],
  };
  const candidate = {
    ProgramId: 'prog-1',
    ChannelId: 'chan-1',
    StartDate: '2026-06-02T00:02:00.0000000Z',
    EndDate: '2026-06-02T01:02:00.0000000Z',
    Name: 'Late Night Show',
  };
  const plan = await planSeriesEpisodes(
    series,
    [],
    async visit => {
      for (const [programId, start] of [['midnight', candidate.StartDate], ['inside', '2026-06-02T23:48:00.0000001Z'],
        ['boundary', '2026-06-02T23:48:00.0000000Z']] satisfies [unknown, unknown][]) {
        visit({ program: { ...candidate, ProgramId: programId, StartDate: start }, channelHd: true, inLibrary: false });
      }
    },
    { now: Date.parse('2026-06-01T20:00:00Z'), isActive: () => false },
  );
  assert.deepEqual(plan.append.map(timer => [timer.ProgramId, timer.Status]), [
    ['midnight', 'Cancelled'], ['inside', 'New'], ['boundary', 'Cancelled'],
  ]);
});

test('intro-skipper skipperRows handles legacy integer Start/End and skips null rows safely', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE DbSegment (ItemId TEXT, Start REAL, End REAL, Type INTEGER);
      INSERT INTO DbSegment VALUES ('11111111-1111-1111-1111-111111111111', 10, 45, 0);
      INSERT INTO DbSegment VALUES ('22222222-2222-2222-2222-222222222222', NULL, 20, 0);
      INSERT INTO DbSegment VALUES ('33333333-3333-3333-3333-333333333333', 5, 15, NULL);
    `);
    const rows = [...skipperRows(db, 'legacy')];
    assert.equal(rows.length, 1);
    assert.equal(rows[0].start, 100000000n);
    assert.equal(rows[0].end, 450000000n);
  } finally {
    db.close();
  }
});

test('writeMarker handles Emby CreditsSkip with null EndTicks safely without BigInt TypeError', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE Chapters3 (ItemId INTEGER, ChapterIndex INTEGER, StartPositionTicks INTEGER, Name TEXT, ImagePath TEXT, ImageDateModified INTEGER, MarkerType INTEGER);
      CREATE TABLE ItemExtradataTypes (ExtradataTypeId INTEGER, Name TEXT);
      CREATE TABLE ItemExtradata (ItemId INTEGER, ExtradataTypeId INTEGER);
    `);
    const reports = [];
    writeMarker(
      db, 'emby', 1, 'item-1', 'CreditsSkip',
      { StartTicks: '800000000', EndTicks: null },
      null, 1000000000n,
      (...args) => reports.push(args),
    );
    const rows = db.prepare('SELECT * FROM Chapters3').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].MarkerType, 3);
    assert.equal(reports.length, 0);
  } finally {
    db.close();
  }
});
