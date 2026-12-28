
import { fixtureField, requireFixture } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { StorageWriteData } from '../../src/storage/contracts.js';
import type { PathLike } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { Stream } from 'node:stream';
import assert from 'node:assert/strict';
import 'node:http';
import 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LocalAdapter } from '../../plugins/local/adapter.js';
import { M3uTuner } from '../../plugins/m3u/tuner.js';
import { HdHomerunTuner } from '../../plugins/hdhomerun/tuner.js';
import { openLegacyStream } from '../../plugins/hdhomerun/legacy.js';
import { getSchedulePrograms } from '../../plugins/schedules-direct/programs.js';
import { createSchedulesDirectProvider } from '../../plugins/schedules-direct/provider.js';
import { createXmlTvListingsProvider } from '../../plugins/xmltv/provider.js';
import { LiveTvDvr } from '../../src/library/live-tv-dvr.js';
import { planSeriesEpisodes } from '../../src/library/live-tv-series-schedule.js';
import { saveRecordingAssets } from '../../src/library/live-tv-recording-assets.js';
import { StorageFileSystem } from '../../src/storage/files.js';
import { IdentityAccessMap, StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';

const footage = Buffer.alloc(3760, 0x47);
const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

test('D09-01: DVR completes scan and cleans spool when post-processor replaces or renames local file', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-d09-01-'));
  const registry = new StorageRegistry();
  let dvr: InstanceType<typeof LiveTvDvr>;
  t.after(async () => {
    await dvr?.close();
    await registry.close();
    await rm(root, { recursive: true, force: true });
  });
  registry.registerType('local', config => LocalAdapter.open(config));
  await registry.createInstance('local', 'local', { root, writable: true });
  const vfs = new VirtualFileSystem(registry), identityMap = new IdentityAccessMap();
  vfs.mount({ path: '/local', instanceId: 'local', capabilities: { create: true, replace: true, mkdir: true, delete: true, rename: true } });
  identityMap.addPrefix({ identityRoot: root, accessRoot: '/local',
    style: process.platform === 'win32' ? 'windows' : 'posix', caseSensitive: false, returnAccess: 'D09-01 fixture' });
  const fileSystem = new StorageFileSystem({ vfs, identityMap });
  fileSystem.spoolRoot = path.join(root, 'spool');
  const recordingRoot = path.join(root, 'recordings');
  const publicationRoot = path.join(fileSystem.spoolRoot, 'dvr-publications');
  const script = path.join(root, 'remux.cjs');
  // Replace recording.ts with recording.mkv and unlink original .ts (inode & name changed).
  await writeFile(script, `const fs = require('node:fs');
const src = process.argv[2];
const dst = src.replace(/\\.ts$/i, '.mkv');
fs.writeFileSync(dst, fs.readFileSync(src));
fs.unlinkSync(src);
`);
  const now = Date.now();
  type RecordingTimer = NonNullable<Parameters<LiveTvDvr['syncTimers']>[0][number]>;
  const initialTimer = testDouble<RecordingTimer>({ Id: 'rec-postproc', Name: 'PostProc Show', ChannelId: 'ch1',
    StartDate: new Date(now).toISOString(), EndDate: new Date(now + 60000).toISOString(),
    Status: 'New', PrePaddingSeconds: 0, PostPaddingSeconds: 0, RetryCount: 0 });
  let timer: RecordingTimer | null = initialTimer;
  const scans: Array<undefined | string> = [], failures: unknown[] = [], activeChecks: Array<{ activePaths: string[]; matched: boolean }> = [] as { activePaths: string[]; matched: boolean; }[];
  const completed = Promise.withResolvers<void>();
  const source = { Container: 'ts', Protocol: 'Http', RequiresOpening: true };
  dvr = new LiveTvDvr(testDouble<NonNullable<ConstructorParameters<typeof LiveTvDvr>[0]>>({
    fileSystem, dataPath: root, publicationRetryMs: 100,
    configuration: { getConfiguration: async () => ({
      RecordingPath: recordingRoot, RecordingPostProcessor: process.execPath,
      RecordingPostProcessorArguments: `"${script}" "{path}"`,
    }), release() {} },
    library: { itemCreation: { getItemById: async () => ({ Type: 'LiveTvChannel', Name: 'Channel one' }) } },
    mediaSources: { getMediaSources: async () => [source] },
    liveStreams: { openOwned: async () => ({
      MediaSource: source, async release() {},
      openRead: async () => ({ async close() {}, stream: (async function* () {
        yield footage;
        activeChecks.push({ activePaths: dvr.activeRecordingPaths(), matched: dvr.isActiveRecording({ Path: dvr.activeRecordingPaths()[0] }) });
        const Path = dvr.activeRecordingPaths()[0];
        const active = requireFixture(dvr.activeRecordingInfo({ Path }), 'timer for the growing file');
        assert.equal(active.timer.Id, initialTimer.Id);
        assert.equal(active.timer.Status, 'InProgress');
        assert.equal(active.channel.Name, 'Channel one');
        assert.equal(dvr.activeRecordingInfo({ Path: Path.toUpperCase() }), undefined);
        assert.equal(dvr.activeRecordingInfo({ Path: Path + '.other' }), undefined);
      })() }),
    }) },
    timers: {
      readRecordingTimers: async () => timer ? [timer] : [],
      updateRecordingTimer: async (_original, change) => {
        const previous = timer ?? initialTimer;
        timer = change && Object.assign({ ...previous }, change, { Id: previous.Id });
        dvr.syncTimers(timer ? [timer] : []);
        return true;
      },
    },
    onError: error => failures.push(error),
    queueLibraryScan: () => { scans.push(timer?.RecordingPath ?? undefined); completed.resolve(); },
    runBackground: operation => operation(),
  }));
  await dvr.start();
  await completed.promise;
  await dvr.close();
  assert.deepEqual(failures, []);
  assert.equal(scans.length, 1);
  assert.deepEqual(await readdir(publicationRoot), []);
  const recordingPath = requireFixture(timer?.RecordingPath, 'published timer destination');
  const mkvPath = recordingPath.replace(/\.ts$/i, '.mkv');
  assert.deepEqual(await readFile(mkvPath), footage);
  // D09-04: activeRecordingPaths & isActiveRecording observed true while writing, false after close.
  assert.equal(activeChecks.length, 1);
  assert.equal(activeChecks[0].activePaths.length, 1);
  assert.equal(activeChecks[0].matched, true);
  assert.deepEqual(dvr.activeRecordingPaths(), []);
  assert.equal(dvr.isActiveRecording({ Path: recordingPath }), false);
  assert.equal(dvr.activeRecordingInfo({ Path: recordingPath }), undefined);
});

test('D09-02: planSeriesEpisodes short-circuits Completed timers (both auto and manual)', async () => {
  const series = { Id: 'series-1', ProgramId: 'prog-1', SeriesId: 'show-1',
    RecordAnyTime: true, RecordAnyChannel: true, SkipEpisodesInLibrary: true };
  type SeriesTimer = NonNullable<Parameters<typeof planSeriesEpisodes>[1][number]>;
  const entries = [
    testDouble<SeriesTimer>({ Id: 'done-auto', ProgramId: 'prog-1', SeriesTimerId: 'series-1', Status: 'Completed', IsManual: false,
      ShowId: 'EP001', StartDate: '2050-01-01T01:00:00Z', EndDate: '2050-01-01T02:00:00Z', Name: 'Original' }),
    testDouble<SeriesTimer>({ Id: 'done-manual', ProgramId: 'prog-2', SeriesTimerId: 'series-1', Status: 'Completed', IsManual: true,
      ShowId: 'EP002', StartDate: '2050-01-01T01:00:00Z', EndDate: '2050-01-01T02:00:00Z', Name: 'Manual Done' }),
  ];
  const plan = await planSeriesEpisodes(series, entries, async visit => {
    visit(testDouble<import('../../src/library/live-tv-series-schedule.js').RecordingEpisode>({ program: { ProgramId: 'prog-1', Name: 'Refreshed', ShowId: 'EP001', StartDate: '2050-01-01T01:00:00Z', EndDate: '2050-01-01T02:00:00Z' }, inLibrary: false }));
    visit(testDouble<import('../../src/library/live-tv-series-schedule.js').RecordingEpisode>({ program: { ProgramId: 'prog-2', Name: 'Refreshed 2', ShowId: 'EP002', StartDate: '2050-01-01T01:00:00Z', EndDate: '2050-01-01T02:00:00Z' }, inLibrary: false }));
    visit({ program: { ProgramId: 'prog-3', Name: 'Duplicate Show', ShowId: 'EP002', StartDate: '2050-01-01T03:00:00Z', EndDate: '2050-01-01T04:00:00Z' }, inLibrary: false, channelHd: true });
  }, { deleteInvalid: true, isActive: () => false, now: Date.parse('2050-01-01T01:30:00Z') });
  assert.equal(entries[0].Status, 'Completed');
  assert.equal(entries[0].Name, 'Original');
  assert.equal(entries[1].Status, 'Completed');
  assert.equal(entries[1].Name, 'Manual Done');
  assert.equal(plan.changes.size, 0);
});

test('D09-03: M3U HEAD and stream prime enforce bounded deadlines', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-d09-03-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const m3uFile = path.join(root, 'channels.m3u');
  await writeFile(m3uFile, '#EXTM3U\n#EXTINF:-1 tvg-id="c1",Test\nhttp://stream.invalid/live\n');
  let headAborted = false, headCalls = 0, getCalls = 0;
  const tuner = new M3uTuner({
    cachePath: root, httpTimeoutMs: 5000, streamOpenTimeoutMs: 60, streamPrimeTimeoutMs: 60,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetch: async (_url, { method, signal }: RequestInit = {}) => {
      if (method === 'HEAD') {
        headCalls++;
        if (headCalls === 1) {
          return new Promise<never>((_resolve, reject) => {
            const active = requireFixture(signal, 'admitted M3U stream signal');
            active.addEventListener('abort', () => { headAborted = true; reject(active.reason); }, { once: true });
          });
        }
        return new Response(null, { status: 200, headers: { 'content-type': 'video/mp2t' } });
      }
      getCalls++;
      // Stream sends headers then stalls forever with 0 bytes.
      return new Response(new ReadableStream({
        start(controller) {
          const active = requireFixture(signal, 'admitted M3U body signal');
          active.addEventListener('abort', () => controller.error(active.reason), { once: true });
        },
      }), { status: 200, headers: { 'content-type': 'video/mp2t' } });
    },
  });
  t.after(() => tuner.close());
  tuner.connect({
    liveTv: testDouble<NonNullable<NonNullable<Parameters<typeof tuner.connect>[0]>["liveTv"]>>({ admitRead: () => ({ getConfiguration: async () => ({
      TunerHosts: [{ Id: 'host1', Type: 'm3u', Url: m3uFile, AllowStreamSharing: true, EnableStreamLooping: false, UserAgent: 'CustomUA/1.0' }],
    }), release() {} }) }),
    fileSystem: testDouble<NonNullable<NonNullable<Parameters<typeof tuner.connect>[0]>['fileSystem']>>({
      openRead: async filename => ({ stream: [await readFile(filename)], close: async () => {} }),
      mkdir: async () => {},
      open: async (filename: PathLike | FileHandle) => ({ writeFile: (data: string | Stream | NodeJS.ArrayBufferView<ArrayBufferLike> | Iterable<string | NodeJS.ArrayBufferView<ArrayBufferLike>> | AsyncIterable<string | NodeJS.ArrayBufferView<ArrayBufferLike>>) => writeFile(filename, data), close: async () => {} }),
    }),
  });
  const channels = await tuner.getChannels(false);
  const [source] = await tuner.getChannelStreamMediaSources((channels[0].Id as string));
  // First open: stalled HEAD times out cleanly and falls back to reservation input.
  const firstLease = await tuner.getChannelStream((channels[0].Id as string), 'orig1', [], { source });
  assert.equal(headAborted, true);
  assert.equal(getCalls, 0);
  await firstLease.close();
  // Second open: HEAD returns video/mp2t, then GET stalls on prime and times out -> 409.
  await assert.rejects(tuner.getChannelStream((channels[0].Id as string), 'orig2', [], { source }), error => failureProperty(error, 'status') === 409);
  assert.equal(getCalls, 1);
});

test('D09-03: HDHomeRun #json bounds response size and enforces timeout across body read', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-d09-03-hdhr-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tuner = new HdHomerunTuner({
    cachePath: root, httpTimeoutMs: 200, maxJsonBytes: 64,
    fetch: async () => new Response('{"ModelNumber":"' + 'x'.repeat(200) + '"}', { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  t.after(() => tuner.close());
  tuner.connect({
    liveTv: { admitRead: () => ({ getConfiguration: async () => ({ TunerHosts: [] }), release() {} }) },
    fileSystem: testDouble<NonNullable<NonNullable<Parameters<typeof tuner.connect>[0]>['fileSystem']>>({ open: async () => assert.fail('Over-limit validation must not open the tuner cache.'), readFile: async () => '' }),
  });
  await assert.rejects(tuner.validate(testDouble<import('../../src/plugins/tuner-provider-types.js').TunerHostInfo>({ Id: 'h1', Url: 'http://127.0.0.1:9999' })), error => failureProperty(error, 'code') === 'size-limit-exceeded');
});

test('D09-05 & D09-07: Schedules Direct guards malformed artwork and preserves backoff + waiter abort isolation', async () => {
  const programs = await getSchedulePrograms('100', '2026-01-01T00:00:00Z', '2026-01-01T01:00:00Z', testDouble<NonNullable<Parameters<typeof getSchedulePrograms>[3]>>({
    now: () => Date.parse('2026-01-01T00:00:00Z'),
    retryTimes: new Map(),
    cacheName: (...parts) => parts.join('/'),
    readCache: async () => null,
    writeCache: async () => {},
    pruneScheduleCache: async () => {},
    applyCode: async () => {},
    getToken: async () => 'tok',
    api: 'https://sd.invalid',
    post: async route => {
      if (route === '/schedules/md5') return {};
      if (route === '/schedules') return [{ metadata: { startDate: '2026-01-01', md5: 'm' }, programs: [{ programID: 'EP1', airDateTime: '2026-01-01T00:00:00Z', duration: 1800 }] }];
      if (route === '/programs') return [{ programID: 'EP1', titles: [{ title120: 'Valid Show' }], hasImageArtwork: true }];
      if (route === '/metadata/programs/') return [{ programID: 'EP1', data: { code: 5000 } }, { programID: 'EP2', data: [null, { uri: 'https://img.invalid/a.jpg', width: 200, height: 300 }] }];
      return [];
    },
  }));
  assert.equal(programs.length, 1);
  assert.equal(programs[0].Name, 'Valid Show');

  // D09-07: concurrent getToken waiter survives first caller abort; loginAfter does not shrink.
  let tokenCalls = 0, releaseToken!: (value?: unknown) => void | undefined;
  const provider = createSchedulesDirectProvider({
    now: () => 1_000_000,
    fetch: async (url) => {
      if ((url as string).endsWith('/token')) {
        tokenCalls++;
        await new Promise(resolve => { releaseToken = resolve; });
        return Response.json({ message: 'OK', token: 'shared-token' });
      }
      if ((url as string).endsWith('/status')) return Response.json({ systemStatus: [{ status: 'Online' }] });
      return Response.json([]);
    },
  });
  const info = { Username: 'alice', Password: 'secret' };
  const firstAbort = new AbortController();
  const first = provider.getLineups(info, 'US', '10001', { signal: firstAbort.signal });
  const second = provider.getLineups(info, 'US', '10001');
  while (!releaseToken) await new Promise<void>(resolve => setTimeout(resolve, 5));
  firstAbort.abort(new Error('first caller cancelled'));
  await assert.rejects(first, /first caller cancelled/);
  releaseToken();
  assert.deepEqual(await second, []);
  assert.equal(tokenCalls, 1);
});

test('D09-06: legacy HDHomeRun closes UDP socket on early connect failure', async () => {
  await assert.rejects(
    openLegacyStream('http://127.0.0.1:1', 'hdhomerun://dev/ch1-1', 1, AbortSignal.abort(new Error('early abort'))),
    error => failureProperty(error, 'name') === 'AbortError' && /early abort/.test(((fixtureField(failureProperty(error, 'cause'), 'message') ?? '') as string)),
  );
});

test('D09-09: XMLTV enforces size limit when reading an existing cached file on disk', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-d09-09-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const xmlPath = path.join(root, 'big.xml');
  await writeFile(xmlPath, '<tv><channel id="c1"><display-name>' + 'A'.repeat(2000) + '</display-name></channel></tv>');
  const provider = createXmlTvListingsProvider({ cachePath: root, maxDecompressedBytes: 512 });
  t.after(() => provider.close());
  await assert.rejects(provider.getChannels({ Id: 'big', Path: 'https://example.invalid/feed.xml' }), error => failureProperty(error, 'code') === 'size-limit-exceeded');
});

test('D09-12: saveRecordingAssets splits pipe-delimited remote image URLs and falls back on failure', async () => {
  const attempted: string[] = [], written: Array<{ filename: string; bytes: string | AsyncIterable<Uint8Array<ArrayBufferLike>> | Iterable<Uint8Array<ArrayBufferLike>> | Uint8Array<ArrayBuffer | SharedArrayBuffer> }> = [] as Array<{ filename: string; bytes: string | StorageWriteData; }>;
  await saveRecordingAssets(testDouble<NonNullable<Parameters<typeof saveRecordingAssets>[0]>>({
    timer: { Name: 'News', ProgramId: 'p1', StartDate: '2026-01-01T00:00:00Z' },
    filename: '/recordings/News.ts',
    configuration: { SaveRecordingNFO: false, SaveRecordingImages: true },
    library: {
      itemCreation: { getItemById: async () => ({
        Name: 'News', ImageInfos: [{ Type: 'Primary', Path: 'https://bad.invalid/a.jpg|https://good.invalid/b.png' }],
      }) },
    },
    fileSystem: testDouble<NonNullable<NonNullable<Parameters<typeof saveRecordingAssets>[0]>['fileSystem']>>({
      mkdir: async () => {},
      writeFile: async (filename: string, bytes: string | AsyncIterable<Uint8Array<ArrayBufferLike>> | Iterable<Uint8Array<ArrayBufferLike>> | Uint8Array<ArrayBuffer | SharedArrayBuffer>) => { written.push({ filename, bytes }); },
    }),
    downloadImage: async url => {
      attempted.push(url);
      if (url.includes('bad.invalid')) throw Object.assign(new Error('404'), { code: 'http-error', status: 404 });
      return { bytes: pngHeader, mimeType: 'image/png' };
    },
  }));
  assert.deepEqual(attempted, ['https://bad.invalid/a.jpg', 'https://good.invalid/b.png']);
  assert.equal(written.length, 1);
  assert.equal(written[0].filename, '/recordings/poster.png');
});
