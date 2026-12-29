import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import type { RecordingTimer } from '../../src/library/live-tv-timers-service.js';
import type { RecordingSeries, RecordingTimerEdit } from '../../src/library/live-tv-series-schedule.js';
import { decodeLiveTvDocument } from '../../src/library/live-tv-state.js';
import { testDouble } from '../helpers/test-double.ts';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { BinaryResult } from '../../src/http/binary-result.js';
import type { StorageBytes, StorageWriteData } from '../../src/storage/contracts.js';
import { listeningPort } from '../helpers/listening-port.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { LocalAdapter } from '../../plugins/local/adapter.js';
import { recordingNfoProvider } from '../../plugins/nfo/recording.js';
import { hostedRecordingNfoProvider } from '../../src/plugins/recording-nfo.js';
import { LiveTvDvr } from '../../src/library/live-tv-dvr.js';
import { saveRecordingAssets } from '../../src/library/live-tv-recording-assets.js';
import { planSeriesEpisodes } from '../../src/library/live-tv-series-schedule.js';
import { postProcessRecording } from '../../src/media-execution/recording.js';
import { createTestPlaybackService } from '../helpers/playback-service.ts';
import { StorageFileSystem } from '../../src/storage/files.js';
import { IdentityAccessMap, StorageError, StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { openStorageFixture } from '../storage/configured-fixture.ts';

function recordingProviders(ReleaseDateFormat = 'yyyy-MM-dd') {
  return [hostedRecordingNfoProvider(recordingNfoProvider(() => ({ ReleaseDateFormat })),
    new AbortController().signal, () => true, pending => pending)];
}

const footage = Buffer.alloc(3760, 0x47), foreign = Buffer.alloc(footage.length, 0x11);

function recordingTimer(fields: RecordingTimerEdit & { Id: string }): RecordingTimer {
  const { entries, issue } = decodeLiveTvDocument('timers', JSON.stringify([fields]));
  assert.equal(issue, null);
  const timer = entries[0];
  assert.ok(timer && typeof timer.Id === 'string');
  return { ...timer, Id: timer.Id };
}

async function recordingFixture(t: import('node:test').TestContext, { stream, endIn = 60000, local = false, beforeClose, subdirectory = '' }: { stream?: (signal: AbortSignal, attempt: number) => StorageBytes; endIn?: number; local?: boolean; beforeClose?: (value: void | PromiseLike<void>) => void; subdirectory?: string } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-dvr-remote-'));
  const registry = new StorageRegistry(), instances: LiveTvDvr[] = [];
  t.after(async () => {
    beforeClose?.();
    for (const dvr of instances) await dvr.close();
    await registry.close();
    await rm(root, { recursive: true, force: true });
  });
  registry.registerType('local', config => LocalAdapter.open(config));
  registry.registerType('remote', () => new MemoryStorageAdapter());
  await registry.createInstance('local', 'local', { root, writable: true });
  const remote = await registry.createInstance('remote', 'remote', {});
  assert.ok(remote instanceof MemoryStorageAdapter);
  const vfs = new VirtualFileSystem(registry), identityMap = new IdentityAccessMap();
  const remoteRoot = path.join(root, 'remote'), spoolRoot = path.join(root, 'spool');
  const recordingRoot = path.join(local ? path.join(root, 'local') : remoteRoot, subdirectory);
  const publicationRoot = path.join(spoolRoot, 'dvr-publications');
  for (const [id, directory, capabilities] of [
    ['local', root, { create: true, replace: true, mkdir: true, delete: true, rename: true }],
    ['remote', remoteRoot, { create: true, mkdir: true }],
  ] satisfies [unknown, unknown, unknown][]) {
    vfs.mount({ path: '/' + id, instanceId: id, capabilities });
    identityMap.addPrefix({ identityRoot: directory, accessRoot: '/' + id,
      style: process.platform === 'win32' ? 'windows' : 'posix', caseSensitive: false, returnAccess: 'Isolated DVR fixture' });
  }
  const fileSystem = new StorageFileSystem({ vfs, identityMap });
  fileSystem.spoolRoot = spoolRoot;
  const assets: string[] = [], failures: unknown[] = [], scans: Array<undefined | string> = [], now = Date.now();
  let tuned = 0;
  let timer: RecordingTimer | null = recordingTimer({ Id: 'recording', Name: 'Remote DVR', ChannelId: 'owned', StartDate: new Date(now).toISOString(),
    EndDate: new Date(now + endIn).toISOString(), Status: 'New', PrePaddingSeconds: 0, PostPaddingSeconds: 0, RetryCount: 0 });
  function newDvr(publicationRetryMs: number) {
    const attempted = Promise.withResolvers<void>(), completed = Promise.withResolvers<void>();
    const source = { Container: 'ts', Protocol: 'Http', RequiresOpening: true };
    const dvr = new LiveTvDvr(testDouble<NonNullable<ConstructorParameters<typeof LiveTvDvr>[0]>>({
      fileSystem, dataPath: root, publicationRetryMs,
      configuration: { getConfiguration: async () => ({ RecordingPath: recordingRoot }), release() {} },
      library: { itemCreation: { getItemById: async () => ({ Type: 'LiveTvChannel' }) } },
      mediaSources: { getMediaSources: async () => { tuned++; return [source]; } },
      liveStreams: { openOwned: async () => ({ MediaSource: source, async release() {},
        openRead: async ({ signal }) => ({ close() {}, stream: stream!(signal!, tuned) }) }) },
      timers: testDouble<ConstructorParameters<typeof LiveTvDvr>[0]['timers']>({
        readRecordingTimers: async () => timer ? [timer] : [],
        updateRecordingTimer: async (original, change) => {
          assert.equal(typeof original.Id, 'string');
          timer = change && recordingTimer({ ...(timer ?? original), ...change, Id: String(original.Id) });
          dvr.syncTimers(timer ? [timer] : []);
          return true;
        },
      }),
      saveAssets: ({ filename }) => assets.push(filename!), onError: error => failures.push(error),
      queueLibraryScan: () => scans.push(timer?.RecordingPath ?? undefined),
      runBackground: operation => operation().finally(() => {
        attempted.resolve();
        if (timer?.Status === 'Completed') completed.resolve();
      }),
    }));
    instances.push(dvr);
    return { dvr, attempted: attempted.promise, completed: completed.promise };
  }
  return { root, remote, remoteRoot, recordingRoot, publicationRoot, vfs, fileSystem, newDvr, assets, failures, scans, get timer() { assert.ok(timer); return timer; },
    get tuned() { return tuned; } };
}

test('DVR admits one live directory refresh after metadata and the first local bytes', { timeout: 20000 }, async t => {
  const active = Promise.withResolvers<string>(), finish = Promise.withResolvers<void>();
  const fixture = await recordingFixture(t, { local: true, endIn: 60000, beforeClose: finish.resolve,
    stream: async function* () {
      yield footage;
      await finish.promise;
      yield footage;
    } });
  const run = fixture.newDvr(100);
  const paths: string[] = [];
  const states: [string, boolean][] = [];
  const ended = Promise.withResolvers<void>();
  const writable = run.dvr as WritableTestDouble<typeof run.dvr>;
  writable.recordingChanged = (id, started) => {
    states.push([id, started]);
    if (!started) ended.resolve();
  };
  let visible!: () => void;
  writable.queueRecordingRefresh = (filename, ready) => {
    visible = ready;
    paths.push(filename);
    active.resolve(filename);
  };
  await run.dvr.start();
  const filename = await active.promise;
  assert.deepEqual(states, []);
  visible();
  visible();
  assert.deepEqual(states, [[fixture.timer.Id, true]]);
  assert.deepEqual(fixture.assets, [filename]);
  assert.equal(fixture.timer.Status, 'InProgress');
  assert.equal(run.dvr.activeRecordingInfo({ Path: filename })?.timer.Id, fixture.timer.Id);
  assert.deepEqual(await fixture.fileSystem.readFile(filename), footage);
  assert.deepEqual(fixture.scans, []);
  const input = run.dvr.recordingInput({ Path: filename });
  assert.ok(input && input.current());
  assert.equal(input.id, fixture.timer.Id);
  assert.equal(run.dvr.recordingInput({ Path: filename }), input);
  const prefix = await input.probeRead({ signal: t.signal });
  assert.ok(prefix.stream);
  assert.deepEqual(await buffer(Readable.from(prefix.stream)), footage);
  await prefix.close();
  const abort = new AbortController();
  const cancelled = await input.openRead({ signal: abort.signal });
  assert.ok(cancelled.stream);
  const stopped = assert.rejects(buffer(Readable.from(cancelled.stream)), { name: 'AbortError' });
  abort.abort();
  await stopped;
  await cancelled.close();
  assert.ok(input.current());
  const live = await input.openRead({ signal: t.signal });
  assert.ok(live.stream);
  const playback = buffer(Readable.from(live.stream));
  finish.resolve();
  assert.deepEqual(await playback, Buffer.concat([footage, footage]));
  await live.close();
  await run.completed;
  assert.equal(input.current(), false);
  assert.equal(input.stream(), null);
  await assert.rejects(async () => input.openRead({ signal: t.signal }), { status: 404 });
  assert.deepEqual(fixture.failures, []);
  assert.deepEqual(paths, [filename]);
  await ended.promise;
  visible();
  assert.deepEqual(states, [[fixture.timer.Id, true], [fixture.timer.Id, false]]);
  assert.deepEqual(fixture.scans, [filename]);
  assert.deepEqual(await fixture.fileSystem.readFile(filename), Buffer.concat([footage, footage]));
});

test('DVR readers reject a different file at an active recording path', { timeout: 20000 }, async t => {
  const active = Promise.withResolvers<string>(), finish = Promise.withResolvers<void>();
  const fixture = await recordingFixture(t, { local: true, endIn: 60000, beforeClose: finish.resolve,
    stream: async function* () { yield footage; await finish.promise; } });
  const run = fixture.newDvr(100);
  const states: boolean[] = [];
  const ended = Promise.withResolvers<void>();
  let visible!: () => void;
  (run.dvr as WritableTestDouble<typeof run.dvr>).queueRecordingRefresh = (filename, ready) => {
    visible = ready;
    active.resolve(filename);
  };
  (run.dvr as WritableTestDouble<typeof run.dvr>).recordingChanged = (_id, started) => {
    states.push(started);
    if (!started) ended.resolve();
  };
  await run.dvr.start();
  const filename = await active.promise;
  const input = run.dvr.recordingInput({ Path: filename });
  assert.ok(input);
  await rename(filename, filename + '.moved');
  try {
    await writeFile(filename, foreign);
    await assert.rejects(async () => input.openRead({ signal: t.signal }), { status: 404 });
    await assert.rejects(async () => input.probeRead({ signal: t.signal }), { status: 404 });
    assert.deepEqual(await readFile(filename), foreign);
  } finally {
    await rm(filename, { force: true });
    await rename(filename + '.moved', filename);
    finish.resolve();
  }
  await run.completed;
  await ended.promise;
  visible();
  assert.deepEqual(states, [false]);
  assert.deepEqual(fixture.failures, []);
  assert.deepEqual(await readFile(filename), footage);
});

test('DVR recreates a remote recording directory removed during capture', { timeout: 20000 }, async t => {
  const fixture = await recordingFixture(t, { endIn: 1500, subdirectory: 'recordings', stream: async function* (signal) {
    yield footage;
    assert.equal(run.dvr.isActive(fixture.timer.Id), true);
    assert.deepEqual(run.dvr.activeRecordingPaths(), []);
    await fixture.remote.delete!('/recordings', { recursive: true });
    if (!signal.aborted) await once(signal, 'abort');
  } });
  const run = fixture.newDvr(100);
  const paths: string[] = [];
  (run.dvr as WritableTestDouble<typeof run.dvr>).queueRecordingRefresh = filename => paths.push(filename);
  await run.dvr.start();
  await run.attempted;
  assert.deepEqual(paths, []);
  assert.deepEqual(fixture.failures, []);
  assert.equal(fixture.timer.Status, 'Completed');
  assert.equal(path.dirname(fixture.timer.RecordingPath!), path.join(fixture.recordingRoot, fixture.timer.Name!));
  assert.deepEqual(await fixture.fileSystem.readFile(fixture.timer.RecordingPath!), footage);
  assert.deepEqual(await readdir(fixture.publicationRoot), []);
});

test('a failed staged file open never advertises a recording publication', { timeout: 20000 }, async t => {
  const fixture = await recordingFixture(t, { stream: async function* () { yield footage; } });
  const open = fixture.fileSystem.open.bind(fixture.fileSystem), observed: Array<string[]> = [];
  t.mock.method(fixture.fileSystem, 'open', testDouble<typeof open>(async (filename: string, flags = 'r', options?: Parameters<typeof open>[2]) => {
    if (path.basename(filename) !== 'recording.ts' || flags !== 'wx') return open(filename, flags, options);
    observed.push(await readdir(path.dirname(filename)));
    throw new StorageError('unavailable', 'The staged file could not be opened.');
  }));
  const run = fixture.newDvr(100);
  await run.dvr.start();
  await run.attempted;
  assert.deepEqual(observed, [[]]);
  assert.equal(fixture.timer.Status, 'New');
  assert.equal(fixture.timer.RetryCount, 1);
  assert.deepEqual(await readdir(fixture.publicationRoot), []);
});

test('DVR writes the configured local release date to movie and episode NFOs', { timeout: 30000 }, async t => {
  for (const series of [false, true]) await t.test(series ? 'episode' : 'movie', async t => {
    const fixture = await recordingFixture(t, { local: true, stream: async function* () { yield footage; } });
    Object.assign(fixture.timer, { IsMovie: !series, IsSeries: series, IsProgramSeries: series,
      OriginalAirDate: new Date(2024, 2, 7, 13, 24).toISOString() });
    const { dvr, completed } = fixture.newDvr(100);
    (dvr.configuration as WritableTestDouble<typeof dvr.configuration>).getConfiguration = async () => ({ RecordingPath: fixture.recordingRoot, SaveRecordingNFO: true });
    (dvr as WritableTestDouble<typeof dvr>).saveAssets = (options) => saveRecordingAssets(testDouble<NonNullable<import('../../src/library/live-tv-recording-assets.js').RecordingAssetOptions>>({ ...options, library: dvr.library, recordingNfo: recordingProviders('dd MMMM yyyy HH:mm') }));
    await dvr.start(); await completed; await dvr.close();
    assert.deepEqual(fixture.failures, []);
    const recorded = path.parse(fixture.timer.RecordingPath!);
    assert.deepEqual(await readFile(fixture.timer.RecordingPath!), footage);
    const nfo = await readFile(path.join(recorded.dir, recorded.name + '.nfo'), 'utf8');
    for (const tag of series ? ['aired'] : ['premiered', 'releasedate']) {
      assert.ok(nfo.includes('<' + tag + '>07 March 2024 13:24</' + tag + '>'), nfo);
    }
  });
});

test('DVR completes movie recordings on mapped UNC paths including titles with Windows device stems', { timeout: 20000 }, async t => {
  const share = '\\\\nas\\Recordings';
  for (const [configured, title, stem] of [
    [share, 'Remote DVR', 'Remote DVR'], ['//nas/Recordings', 'Remote DVR', 'Remote DVR'],
    [share, 'AUX.FM', 'AUX_.FM'], ['//nas/Recordings', 'com0.music', 'com0_.music'],
  ] satisfies [unknown, unknown, unknown][]) {
    const fixture = await recordingFixture(t, { local: true, stream: async function* () { yield footage; } });
    const directory = path.join(fixture.root, 'films');
    await mkdir(directory);
    fixture.fileSystem.vfs.mount({ path: '/unc', instanceId: 'local', root: '/films',
      capabilities: { create: true, replace: true, mkdir: true, delete: true, rename: true } });
    fixture.fileSystem.identityMap.addPrefix({ identityRoot: share, accessRoot: '/unc', style: 'windows',
      caseSensitive: false, returnAccess: 'DVR test volume' });
    Object.assign(fixture.timer, { Name: title, IsMovie: true, ProductionYear: 2020 });
    const { dvr, attempted } = fixture.newDvr(100);
    (dvr.configuration as WritableTestDouble<typeof dvr.configuration>).getConfiguration = async () => ({ RecordingPath: configured });
    await dvr.start(); await attempted; await dvr.close();
    assert.deepEqual(fixture.failures, [], configured);
    assert.equal(fixture.timer.Status, 'Completed', configured);
    const names = [stem + ' (2020)', stem + ' (2020).ts'];
    assert.equal(fixture.timer.RecordingPath, path.win32.join(share, ...names));
    assert.deepEqual(await readFile(path.join(directory, ...names)), footage);
  }
});

test('DVR separates same-name series by the first provider result and uses the plain directory without a year', { timeout: 30000 }, async t => {
  const fixture = await recordingFixture(t, { local: true, stream: async function* () { yield footage; } });
  for (const [i, results] of [[1, [{ ProductionYear: 1980 }, { ProductionYear: 2000 }]],
    [2, [{ ProductionYear: 2022 }]], [3, []]] satisfies [unknown, unknown][]) {
    const timer = fixture.timer;
    Object.assign(timer, { Id: 'version-' + i, Status: 'New', Name: 'Same Show.', IsProgramSeries: true,
      IsSeries: true, ProductionYear: 2026, SeasonNumber: 1, EpisodeNumber: i, SeriesProviderIds: { Tmdb: 'show-' + i } });
    Reflect.deleteProperty(timer, 'RecordingPath');
    const { dvr, completed } = fixture.newDvr(100);
    (dvr as WritableTestDouble<typeof dvr>).searchSeries = async (info, signal) => {
      assert.deepEqual(info, { Name: timer.Name, ProviderIds: { Tmdb: 'show-' + i } });
      signal.throwIfAborted(); return results;
    };
    (dvr.configuration as WritableTestDouble<typeof dvr.configuration>).getConfiguration = async () => ({ RecordingPath: fixture.recordingRoot, SaveRecordingNFO: true });
    (dvr as WritableTestDouble<typeof dvr>).saveAssets = (options) => saveRecordingAssets(testDouble<NonNullable<import('../../src/library/live-tv-recording-assets.js').RecordingAssetOptions>>({ ...options, library: dvr.library, recordingNfo: recordingProviders() }));
    await dvr.start(); await completed; await dvr.close();
    const folder = path.join(fixture.recordingRoot, 'Same Show' + (results.length ? ' (' + results[0].ProductionYear + ')' : ''));
    assert.equal(path.dirname(fixture.timer.RecordingPath!), path.join(folder, 'Season 1'));
    assert.ok((await readFile(path.join(folder, 'tvshow.nfo'), 'utf8')).includes('<tmdbid>show-' + i + '</tmdbid>'));
  }
  assert.deepEqual(fixture.failures, []);
});

test('DVR keeps the original local reservation through shutdowns before and after writing bytes', { timeout: 20000 }, async t => {
  const waiting = [Promise.withResolvers(), Promise.withResolvers()];
  const fixture = await recordingFixture(t, { local: true, stream: async function* (signal, tuned) {
    if (tuned === 2) yield footage;
    if (tuned === 3) { yield foreign; return; }
    waiting[tuned - 1].resolve(undefined);
    if (!signal.aborted) await once(signal, 'abort');
  } });
  const { recordingRoot, publicationRoot, newDvr } = fixture;
  Object.assign(fixture.timer, { IsMovie: true, ProductionYear: 2020 });
  const directory = path.join(recordingRoot, 'Remote DVR (2020)');
  const collision = path.join(directory, 'Remote DVR (2020).ts');
  await mkdir(directory, { recursive: true });
  await writeFile(collision, foreign);

  let target;
  for (const [index, gated] of waiting.entries()) {
    const { dvr } = newDvr(100);
    await dvr.start(); await gated.promise; await dvr.close();
    assert.equal(fixture.timer.Status, 'InProgress');
    const [spool] = await readdir(publicationRoot);
    const state = JSON.parse(await readFile(path.join(publicationRoot, spool, 'publication.json'), 'utf8'));
    assert.equal(state.phase, 'capturing');
    target ??= state.path;
    assert.equal(state.path, target);
    assert.notEqual(target, collision);
    assert.deepEqual(await readFile(target), index === 0 ? Buffer.alloc(0) : footage);
  }

  const { dvr, completed } = newDvr(100);
  await dvr.start(); await completed;
  assert.equal(fixture.timer.RecordingPath, target);
  assert.equal(fixture.tuned, 3);
  const captured = await readFile(target);
  assert.equal(captured.length, footage.length + foreign.length);
  assert.deepEqual(captured, Buffer.concat([footage, foreign]));
  assert.deepEqual(await readFile(collision), foreign);
  assert.deepEqual(await readdir(publicationRoot), []);
  assert.deepEqual(fixture.failures, []);
});

async function postProcessor(root: string) {
  const script = path.join(root, 'post-processor.cjs');
  const started = path.join(root, 'post-started'), finished = path.join(root, 'post-finished');
  const release = () => writeFile(path.join(root, 'post-release'), 'continue');
  await writeFile(script, `const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout } = require('node:timers/promises');
async function run() {
  await fs.appendFile(path.join(__dirname, 'post-started'), process.argv[2] + '\\n');
  while (!await fs.stat(path.join(__dirname, 'post-release'), { throwIfNoEntry: false }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  })) await setTimeout(20);
  await fs.writeFile(path.join(__dirname, 'post-finished'), await fs.readFile(process.argv[2]), { flag: 'wx' });
}
run().catch(error => { console.error(error); process.exitCode = 1; });
`);
  return { started, finished, release, configure(dvr: LiveTvDvr, recordingRoot: string) {
    (dvr.configuration as WritableTestDouble<typeof dvr.configuration>).getConfiguration = async () => ({ RecordingPath: recordingRoot,
      RecordingPostProcessor: process.execPath, RecordingPostProcessorArguments: `"${script}" "{path}"` });
  } };
}

async function waitForPostProcessor(filename: string, signal: AbortSignal) {
  for (;;) {
    try { if ((await readFile(filename)).length) return; }
    catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
    await delay(20, undefined, { signal });
  }
}

test('DVR shutdown drains the actual post-processing program after committing a recording', { timeout: 20000 }, async t => {
  const fixture = await recordingFixture(t, { local: true, stream: async function* () { yield footage; } });
  const processor = await postProcessor(fixture.root);
  const first = fixture.newDvr(60000);
  processor.configure(first.dvr, fixture.recordingRoot);
  try {
    await first.dvr.start(); await waitForPostProcessor(processor.started, t.signal);
    assert.equal(fixture.timer.Status, 'Completed');
    const closing = first.dvr.close();
    assert.equal(await Promise.race([closing.then(() => true), delay(100, false)]), false);
    await processor.release(); await closing;
    assert.deepEqual(await readFile(processor.finished), footage);
    const [spool] = await readdir(fixture.publicationRoot);
    const state = JSON.parse(await readFile(path.join(fixture.publicationRoot, spool, 'publication.json'), 'utf8'));
    assert.equal(state.phase, 'processed');
    assert.deepEqual(fixture.scans, []);

    const next = fixture.newDvr(60000);
    processor.configure(next.dvr, fixture.recordingRoot);
    await next.dvr.start(); await next.completed; await next.dvr.close();
    assert.deepEqual(fixture.scans, [fixture.timer.RecordingPath]);
    assert.deepEqual(await readdir(fixture.publicationRoot), []);
    assert.equal(await readFile(processor.started, 'utf8'), fixture.timer.RecordingPath + '\n');
    assert.equal(fixture.tuned, 1);
    assert.deepEqual(fixture.failures, []);
  } finally { await processor.release(); }
});

test('DVR restart completes post-processing when the committed timer update loses its response', { timeout: 20000 }, async t => {
  const fixture = await recordingFixture(t, { local: true, stream: async function* () { yield footage; } });
  const processor = await postProcessor(fixture.root);
  const first = fixture.newDvr(60000);
  processor.configure(first.dvr, fixture.recordingRoot);
  const update = first.dvr.timers.updateRecordingTimer;
  first.dvr.timers.updateRecordingTimer = async (timer, change, options) => {
    const value = await update(timer, change, options);
    if (change?.Status === 'Completed') throw new Error('The committed timer response was lost.');
    return value;
  };
  await processor.release(); await first.dvr.start(); await first.completed; await first.dvr.close();
  const [spool] = await readdir(fixture.publicationRoot);
  const record = JSON.parse(await readFile(path.join(fixture.publicationRoot, spool, 'publication.json'), 'utf8'));
  assert.equal(record.phase, 'post-processing');
  assert.equal(record.path, fixture.timer.RecordingPath);
  await assert.rejects(readFile(processor.started), { code: 'ENOENT' });

  const next = fixture.newDvr(60000);
  processor.configure(next.dvr, fixture.recordingRoot);
  await next.dvr.start(); await next.completed;
  assert.deepEqual(await readFile(processor.finished), footage);
  assert.deepEqual(await readFile(fixture.timer.RecordingPath!), footage);
  assert.deepEqual(await readdir(fixture.publicationRoot), []);
  assert.equal(fixture.tuned, 1);
});

test('DVR reserves another name if a local capture was replaced while stopped', { timeout: 20000 }, async t => {
  const waiting = Promise.withResolvers<void>();
  const fixture = await recordingFixture(t, { local: true, stream: async function* (signal, tuned) {
    yield footage;
    if (tuned === 1) {
      waiting.resolve();
      if (!signal.aborted) await once(signal, 'abort');
    }
  } });
  const first = fixture.newDvr(100);
  await first.dvr.start(); await waiting.promise; await first.dvr.close();
  const [spool] = await readdir(fixture.publicationRoot);
  const state = JSON.parse(await readFile(path.join(fixture.publicationRoot, spool, 'publication.json'), 'utf8'));
  await rename(state.path, state.path + '.moved');
  await writeFile(state.path, foreign);

  const next = fixture.newDvr(100);
  await next.dvr.start(); await next.completed;
  assert.notEqual(fixture.timer.RecordingPath, state.path);
  assert.deepEqual(await readFile(fixture.timer.RecordingPath!), footage);
  assert.deepEqual(await readFile(state.path), foreign);
  assert.deepEqual(await readFile(state.path + '.moved'), footage);
  assert.deepEqual(fixture.failures, []);
});

test('DVR writes a playable TS and a sidecar through independent configured bindings', { timeout: 20000 }, async t => {
  const active = Promise.withResolvers<string>(), finish = Promise.withResolvers<void>();
  const fixture = await recordingFixture(t, { local: true, beforeClose: finish.resolve,
    stream: async function* () { yield footage; await finish.promise; } });
  const { root, recordingRoot } = fixture;
  const media = path.join(root, 'media-backend'), metadata = path.join(root, 'metadata-backend');
  await mkdir(media); await mkdir(metadata);
  const style = process.platform === 'win32' ? 'windows' : 'posix';
  const capabilities = { create: true, replace: true, mkdir: true, delete: true, rename: true };
  const filename = path.join(root, 'storage.json');
  await writeFile(filename, JSON.stringify({
    instances: ([['app', root], ['media', media], ['metadata', metadata]] satisfies [unknown, unknown][]).map(([id, directory]) =>
      ({ id, type: 'local', config: { root: directory, writable: true } })),
    mounts: ['app', 'media', 'metadata'].map(id => ({ path: '/' + id, instanceId: id, capabilities })),
    prefixes: [
      { identityRoot: root, accessRoot: '/app', style },
      { identityRoot: recordingRoot, accessRoot: '/media', style },
      { identityRoot: recordingRoot, accessRoot: '/metadata', style, purpose: 'metadata' },
    ].map(prefix => ({ ...prefix, caseSensitive: style !== 'windows', returnAccess: 'Isolated DVR fixture' })),
  }));
  const storage = await openStorageFixture(t, filename);
  storage.fileSystem.spoolRoot = path.join(root, 'spool');

  const { dvr, completed } = fixture.newDvr(100);
  Object.assign(dvr, { fileSystem: storage.fileSystem, mediaFileSystem: storage.mediaFileSystem, retainStorage: storage.retainGeneration,
    saveAssets: <Options extends object>(options: Options) => saveRecordingAssets(testDouble<NonNullable<import('../../src/library/live-tv-recording-assets.js').RecordingAssetOptions>>({ ...options, library: dvr.library, recordingNfo: recordingProviders() })) });
  (dvr.configuration as WritableTestDouble<typeof dvr.configuration>).getConfiguration = async () => ({ RecordingPath: recordingRoot, SaveRecordingNFO: true });
  (dvr as WritableTestDouble<typeof dvr>).queueRecordingRefresh = active.resolve;
  await dvr.start();
  const target = await active.promise;
  const input = dvr.recordingInput({ Path: target });
  assert.ok(input && input.current());
  const requestStream = async (result: BinaryResult<Promise<void>>) => {
    const server = http.createServer((request, response) => {
      result.send(request, response).catch(error => response.writeHead(error.status ?? 500).end());
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    t.after(() => new Promise<Error | undefined>(resolve => server.close(resolve)));
    return fetch(`http://127.0.0.1:${listeningPort(server)}/recording.ts`, { signal: t.signal });
  };
  const pending = input.stream();
  assert.ok(pending);
  const admitted = await input.probeRead({ signal: t.signal });
  try {
    const original = storage.configuration(), next = storage.configuration();
    const replacement = path.join(root, 'new-media');
    await mkdir(replacement);
    next.instances.find(entry => entry.id === 'media')!.config.root = replacement;
    await storage.configure(next);
    assert.deepEqual(dvr.activeRecordingPaths(), []);
    assert.equal(dvr.activeRecordingInfo({ Path: target }), undefined);
    assert.equal(dvr.streamFile(fixture.timer.Id), null);
    assert.equal(input.current(), false);
    assert.equal(input.stream(), null);
    const expired = await requestStream(pending);
    assert.equal(expired.status, 404);
    assert.equal((await expired.arrayBuffer()).byteLength, 0);
    await assert.rejects(async () => input.openRead({ signal: t.signal }), { status: 404 });
    await assert.rejects(async () => input.probeRead({ signal: t.signal }), { status: 404 });
    assert.ok(admitted.stream);
    assert.deepEqual(await buffer(Readable.from(admitted.stream)), footage);
    await storage.configure(original);
    assert.equal(input.current(), true);
    assert.deepEqual(dvr.activeRecordingPaths(), [target]);
    await assert.rejects(readFile(path.join(replacement, path.relative(recordingRoot, target))), { code: 'ENOENT' });
  } finally {
    await admitted.close();
    finish.resolve();
  }
  await completed;
  const identity = fixture.timer.RecordingPath;
  const relative = path.relative(recordingRoot, identity!), sidecar = relative.replace(/\.ts$/u, '.nfo');
  assert.deepEqual(await readFile(path.join(media, relative)), footage);
  assert.match(await readFile(path.join(metadata, sidecar), 'utf8'), /<title>Remote DVR<\/title>/u);
  await assert.rejects(readFile(path.join(metadata, relative)), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(media, sidecar)), { code: 'ENOENT' });

  const id = randomUUID();
  const playback = createTestPlaybackService({ vfs: storage.vfs, identityMap: storage.identityMap,
    library: testDouble<NonNullable<NonNullable<Parameters<typeof createTestPlaybackService>[0]>['library']>>({ getItemRecord: async () => ({ Id: id, Path: identity }), getMediaSources: async () => [{ Id: id.replaceAll('-', ''), Protocol: 'File' }] }) });
  const result = await playback.file(id, { playback: true });
  const response = await requestStream(result);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), footage);
  assert.deepEqual(fixture.failures, []);
});

for (const mode of ['retry', 'restart after a lost response', 'restart after a name collision', 'restart after capture ended early'] as const) {
  test(`DVR retains and publishes staged remote bytes on ${mode}`, { timeout: 20000 }, async (t) => {
    const allowRetry = Promise.withResolvers<void>(), early = mode === 'restart after capture ended early';
    const fixture = await recordingFixture(t, { endIn: early ? 60000 : 1500, beforeClose: allowRetry.resolve,
      stream: async function* (signal) {
        yield footage;
        if (!early && !signal.aborted) await once(signal, 'abort');
      },
    });
    const { remote, publicationRoot, fileSystem, vfs, newDvr, assets, failures } = fixture;
    const uploads: string[] = [];
    const write = remote.write!.bind(remote);
    t.mock.method(remote, 'write', async (name: string, bytes: StorageWriteData, options: undefined | import('../../src/storage/contracts.js').StorageWriteOptions) => {
      assert.equal(options!.overwrite, false);
      assert.equal(options!.size, BigInt(footage.length));
      uploads.push(name);
      if (uploads.length === 1) {
        if (mode === 'restart after a lost response') await write!(name, bytes, options);
        if (mode === 'restart after a name collision') await write!(name, foreign, options);
        throw new StorageError('unavailable', 'The upload response failed.');
      }
      await allowRetry.promise;
      return write!(name, bytes, options);
    });

    let run = newDvr(mode === 'retry' ? 100 : 60000);
    await run.dvr.start(); await run.attempted;
    assert.equal(Date.now() < Date.parse(fixture.timer.EndDate), early);
    assert.equal(fixture.timer.Status, 'InProgress');
    const [spool] = await readdir(publicationRoot);
    assert.deepEqual(await readFile(path.join(publicationRoot, spool, 'recording.ts')), footage);
    assert.deepEqual(assets, []);
    if (mode !== 'retry') {
      await run.dvr.close();
      run = newDvr(100);
      await run.dvr.start();
    }
    allowRetry.resolve();
    await run.completed;
    assert.deepEqual(failures.map(error => failureProperty(error, 'code')), ['unavailable']);
    const { timer, tuned } = fixture;
    assert.equal(tuned, 1);
    assert.equal(timer.RetryCount, 0);
    assert.deepEqual(await fileSystem.readFile(timer.RecordingPath!), footage);
    assert.deepEqual(assets, [timer.RecordingPath]);
    assert.deepEqual(await readdir(publicationRoot), []);
    if (mode === 'restart after a name collision') {
      assert.equal(uploads.length, 2);
      assert.notEqual(uploads[0], uploads[1]);
      const original = await vfs.openRead('/remote' + uploads[0]);
      try { assert.deepEqual(await buffer(Readable.from(original.stream)), foreign); }
      finally { await original.close(); }
    } else if (mode === 'restart after a lost response') assert.equal(uploads.length, 1);
    else assert.equal(uploads.length, 2);
  });
}

for (const mode of ['graceful shutdown', 'process exit']) {
  test(`DVR appends to a still-airing remote recording after ${mode}`, { timeout: 20000 }, async t => {
    const started = Promise.withResolvers<void>(), graceful = mode === 'graceful shutdown';
    const fixture = await recordingFixture(t, { stream: async function* (signal, tuned) {
      if (graceful && tuned === 1) {
        yield footage;
        started.resolve();
        if (!signal.aborted) await once(signal, 'abort');
      } else yield foreign;
    } });
    const { fileSystem, newDvr, publicationRoot, remoteRoot, failures } = fixture;
    let target: ReturnType<typeof path.join>;
    if (graceful) {
      const run = newDvr(100);
      await run.dvr.start();
      await started.promise;
      await run.dvr.close();
      assert.equal(fixture.timer.Status, 'InProgress');
      const [spool] = await readdir(publicationRoot);
      const state = JSON.parse(await readFile(path.join(publicationRoot, spool, 'publication.json'), 'utf8'));
      assert.equal(state.phase, 'capturing');
      target = state.path;
      await assert.rejects(fileSystem.stat(target), { code: 'ENOENT' });
    } else {
      const spool = path.join(publicationRoot, 'recording-' + randomUUID());
      target = path.join(remoteRoot, 'Remote DVR.ts');
      await fileSystem.mkdir(remoteRoot, { recursive: true });
      await mkdir(spool, { recursive: true });
      const state = { timer: { ...fixture.timer }, path: target, retryCapture: false, phase: 'capturing' };
      fixture.timer.Status = 'InProgress';
      await writeFile(path.join(spool, 'publication.json'), JSON.stringify(state));
      await writeFile(path.join(spool, 'recording.ts'), footage);
    }
    const run = newDvr(100);
    await run.dvr.start();
    await run.completed;
    assert.ok(Date.now() < Date.parse(fixture.timer.EndDate));
    assert.equal(fixture.tuned, graceful ? 2 : 1);
    assert.equal(fixture.timer.RetryCount, 0);
    assert.equal(fixture.timer.RecordingPath, target);
    assert.deepEqual(await fileSystem.readFile(target), Buffer.concat([footage, foreign]));
    assert.deepEqual(await readdir(publicationRoot), []);
    assert.deepEqual(failures, []);
  });
}

test('DVR preserves a staged recording with an unspecified publication phase and reports its invalid metadata', async t => {
  const fixture = await recordingFixture(t);
  fixture.timer.StartDate = new Date(Date.now() + 60_000).toISOString();
  const spool = path.join(fixture.publicationRoot, 'recording-' + randomUUID());
  const target = path.join(fixture.remoteRoot, 'unpublished.ts');
  await mkdir(spool, { recursive: true });
  const state = { timer: { ...fixture.timer }, path: target, retryCapture: false };
  await writeFile(path.join(spool, 'publication.json'), JSON.stringify(state));
  await writeFile(path.join(spool, 'recording.ts'), footage);
  const { dvr } = fixture.newDvr(100);
  await dvr.start();
  await dvr.close();
  assert.ok(fixture.failures.some(error => error instanceof Error && /invalid publication metadata/u.test(error.message)));
  assert.deepEqual(await readFile(path.join(spool, 'recording.ts')), footage);
  await assert.rejects(fixture.fileSystem.stat(target), { code: 'ENOENT' });
});

for (const stage of ['timers', 'spool enumeration']) {
  test(`DVR retries startup after a temporary failure reading ${stage} and schedules later timers`, { timeout: 20000 }, async t => {
    const fixture = await recordingFixture(t, { stream: async function* () { yield footage; } });
    const run = (fixture.newDvr(100) as ({ dvr: LiveTvDvr; attempted: Promise<void>; completed: Promise<void>; }) & { dvr: { timers: { readRecordingTimers: { mock: { restore: () => unknown } } }; start: unknown; syncTimers: (arg1: unknown) => unknown } });
    const unavailable = Object.assign(new Error('The recording state is temporarily unavailable.'), { code: 'EIO' });
    let reads = 0, enumerations = 0;
    t.mock.method(run.dvr.timers, 'readRecordingTimers', async () => {
      if (++reads === 1 && stage === 'timers') throw unavailable;
      return [];
    });
    const readdir = fixture.fileSystem.readdir.bind(fixture.fileSystem);
    t.mock.method(fixture.fileSystem, 'readdir', async (filename: Parameters<(typeof fixture.fileSystem)['readdir']>[0], options: Parameters<(typeof fixture.fileSystem)['readdir']>[1]) => {
      if (filename === fixture.publicationRoot && ++enumerations === 1 && stage === 'spool enumeration') throw unavailable;
      return readdir(filename, options);
    });
    const first = run.dvr.start();
    assert.equal(run.dvr.start(), first);
    await assert.rejects(first, error => error === unavailable);
    assert.equal(fixture.tuned, 0);
    await run.dvr.start();
    assert.equal(reads, 2);
    assert.equal(enumerations, stage === 'spool enumeration' ? 2 : 1);
    // Add a timer after startup. Subsequent publication reads should see it.
    run.dvr.timers.readRecordingTimers.mock.restore();
    run.dvr.syncTimers([fixture.timer]);
    await run.completed;
    assert.equal(fixture.tuned, 1);
    assert.deepEqual(await fixture.fileSystem.readFile(fixture.timer.RecordingPath!), footage);
  });
}

for (const restart of [false, true]) {
  test(`a staged recording stays on its original mount through ${restart ? 'restart' : 'retry'} after a lost upload response`, { timeout: 20000 }, async t => {
    const captured = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const fixture = await recordingFixture(t, { beforeClose: release.resolve, stream: async function* () {
      yield footage;
      captured.resolve();
      await release.promise;
    } });
    const { root, recordingRoot } = fixture;
    const first = path.join(root, 'first-storage'), second = path.join(root, 'second-storage');
    await mkdir(first);
    await mkdir(path.join(second, 'Remote DVR'), { recursive: true });
    const filename = path.join(root, 'storage.json');
    const style = process.platform === 'win32' ? 'windows' : 'posix';
    const definition = {
      instances: [{ id: 'app', type: 'local', config: { root, writable: true } },
        { id: 'dest', type: 'local', config: { root: first, writable: true } }],
      mounts: [{ path: '/app', instanceId: 'app', capabilities: { create: true, replace: true, mkdir: true, rename: true, delete: true } },
        { path: '/dest', instanceId: 'dest', capabilities: { create: true, mkdir: true } }],
      prefixes: [{ identityRoot: root, accessRoot: '/app', style, returnAccess: 'Isolated DVR fixture' },
        { identityRoot: recordingRoot, accessRoot: '/dest', style, returnAccess: 'Isolated DVR fixture' }],
    };
    await writeFile(filename, JSON.stringify(definition));
    const storage = await openStorageFixture(t, filename);
    storage.fileSystem.spoolRoot = path.join(root, 'spool');
    const settings = { fileSystem: storage.fileSystem, mediaFileSystem: storage.mediaFileSystem, retainStorage: storage.retainGeneration };
    const scanned = Promise.withResolvers<void>();
    const start = async (retryMs: 60000 | 100 | number) => {
      const run = fixture.newDvr(retryMs);
      const scan = run.dvr.queueLibraryScan;
      (run.dvr as WritableTestDouble<typeof run.dvr>).queueLibraryScan = () => { scan!(); scanned.resolve(); };
      Object.assign(run.dvr, settings);
      await run.dvr.start();
      return run;
    };
    let run: Awaited<ReturnType<typeof start>> | undefined;
    try {
      run = await start(restart ? 60000 : 100);
      await captured.promise;
      const original = storage.retainGeneration();
      try {
        const media = original.mediaFileSystem, write = media.writeFile.bind(media);
        t.mock.method(media, 'writeFile', async (...args: Parameters<typeof write>) => {
          await write(...args);
          throw new Error('Lost recording upload response');
        }, { times: 1 });
      } finally { original.close(); }
      const next = storage.configuration();
      next.instances.find(entry => entry.id === 'dest')!.config.root = second;
      await storage.configure(next);
      release.resolve();
      await run.attempted;
      assert.equal(fixture.timer.Status, 'InProgress');
      if (restart) {
        await run.dvr.close();
        run = await start(100);
        await run.attempted;
        assert.equal(fixture.timer.Status, 'InProgress');
        await storage.configure(definition);
      }
      await run.completed;
      if (restart) assert.ok(fixture.failures.some(error => failureProperty(error, 'code') === 'recording-unavailable'));
      const firstFiles = await readdir(path.join(first, 'Remote DVR'));
      const secondFiles = await readdir(path.join(second, 'Remote DVR'));
      assert.deepEqual(secondFiles, [], 'Earlier recordings must not write bytes to the newly selected backend.');
      assert.equal(fixture.timer.Status, 'Completed');
      assert.deepEqual(firstFiles, [path.basename(fixture.timer.RecordingPath!)]);
      assert.deepEqual(await readFile(path.join(first, 'Remote DVR', firstFiles[0])), footage);
      assert.equal(fixture.tuned, 1);
      if (!restart) {
        assert.deepEqual(fixture.scans, []);
        assert.equal((await readdir(fixture.publicationRoot)).length, 1);
        await storage.configure(definition);
      }
      await scanned.promise;
      await run.dvr.close();
      assert.deepEqual(fixture.scans, [fixture.timer.RecordingPath]);
      assert.deepEqual(await readdir(fixture.publicationRoot), []);
    } finally { release.resolve(); await run?.dvr.close(); }
  });
}

test('postProcessRecording substitutes {path} per parsed argument without argument injection', { timeout: 10000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-postproc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = path.join(root, 'argv.json');
  const script = path.join(root, 'capture.mjs');
  await writeFile(script, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(output)}, JSON.stringify(process.argv.slice(2)));\n`);
  const injectedFilename = path.join(root, 'Show "Injected" --flag \\\\end.ts');
  const result = await postProcessRecording({
    RecordingPostProcessor: process.execPath,
    RecordingPostProcessorArguments: `"${script}" --input "{path}" --suffix="{path}"`,
  }, injectedFilename);
  assert.equal(result!.exitCode, 0);
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), ['--input', injectedFilename, `--suffix=${injectedFilename}`]);
});

test('recording post-processing terminates a program that exceeds its allotted time', { timeout: 5000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-postproc-timeout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = path.join(root, 'wait.mjs');
  await writeFile(script, 'setInterval(() => {}, 1000);\n');
  await assert.rejects(postProcessRecording({ RecordingPostProcessor: process.execPath,
    RecordingPostProcessorArguments: `"${script}"` }, path.join(root, 'recording.ts'), { timeoutMs: 100 }), { code: 'timeout' });
});

test('saveRecordingAssets refuses untrusted local image paths outside metadata/data roots', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-rec-assets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const metadataPath = path.join(root, 'metadata'), recordingDir = path.join(root, 'recordings');
  const secretFile = path.join(root, 'secret.txt');
  await mkdir(metadataPath, { recursive: true });
  await mkdir(recordingDir, { recursive: true });
  await writeFile(secretFile, 'top-secret');
  const copied: Array<unknown[]> = [], errors: Array<{ code: unknown }> = [] as { code: unknown; }[];
  const fileSystem = {
    mkdir: async () => {},
    writeFile: async () => {},
    copyFile: async <Value>(src: Value, dst: unknown) => { copied.push([src, dst]); },
  };
  await saveRecordingAssets(testDouble<import('../../src/library/live-tv-recording-assets.js').RecordingAssetOptions>({
    timer: { Name: 'News', ProgramId: 'p1', StartDate: '2026-01-01T00:00:00Z' },
    filename: path.join(recordingDir, 'News.ts'),
    configuration: { SaveRecordingNFO: false, SaveRecordingImages: true },
    library: {
      options: { metadataPath },
      itemCreation: { getItemById: async () => ({ Name: 'News', ImageInfos: [{ Type: 'Primary', Path: secretFile }] }) },
    },
    fileSystem,
    onError: (error: { code: unknown; }) => errors.push(error),
  }));
  assert.deepEqual(copied, []);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'invalid-path');
});

test('planSeriesEpisodes retains program-matched adopted manual timers when deleteInvalid is enabled', async () => {
  const series = { Id: 'series-1', ProgramId: 'prog-1', SeriesId: 'show-1', RecordAnyTime: true, RecordAnyChannel: true };
  const entries = [
    recordingTimer({ Id: 'manual-uuid', ProgramId: 'prog-1', SeriesTimerId: 'series-1', Status: 'New', IsManual: true, StartDate: '2050-01-01T01:00:00Z' }),
    recordingTimer({ Id: 'stale-auto', ProgramId: 'prog-removed', SeriesTimerId: 'series-1', Status: 'New', IsManual: false, StartDate: '2050-01-01T02:00:00Z' }),
  ];
  const plan = await planSeriesEpisodes(series, entries, async visit => {
    visit(testDouble<import('../../src/library/live-tv-series-schedule.js').RecordingEpisode>({ program: { ProgramId: 'prog-1', Name: 'Pilot', StartDate: '2050-01-01T01:00:00Z', EndDate: '2050-01-01T02:00:00Z' } }));
  }, { deleteInvalid: true, isActive: () => false, now: Date.parse('2026-01-01T00:00:00Z') });
  assert.equal(entries[0].Status, 'New');
  assert.equal(entries[0].IsManual, true);
  assert.equal(entries[1].Status, 'Cancelled');
  assert.deepEqual(plan.events.filter(event => event.type === 'TimerCancelled').map(event => event.data.Id), ['stale-auto']);
});

test('automatic series timers honor selected days and preserve manual timers', async () => {
  const series: RecordingSeries = { Id: 'series-days', Days: ['Monday'], RecordAnyTime: true, RecordAnyChannel: true };
  const manual = recordingTimer({ Id: 'manual', ProgramId: 'manual-program', Status: 'New', IsManual: true });
  const plan = await planSeriesEpisodes(series, [manual], async visit => {
    for (const [ProgramId, StartDate] of [['monday', '2026-07-06T12:00:00Z'],
      ['tuesday', '2026-07-07T12:00:00Z'], ['manual-program', '2026-07-07T13:00:00Z']] satisfies [unknown, unknown][]) {
      visit(testDouble<import('../../src/library/live-tv-series-schedule.js').RecordingEpisode>({ program: { ProgramId, StartDate } }));
    }
  }, { isActive: () => false, now: Date.parse('2026-07-01T00:00:00Z') });
  assert.deepEqual(plan.append.map(timer => [timer.ProgramId, timer.Status]), [['monday', 'New'], ['tuesday', 'Cancelled']]);
  assert.equal(manual.Status, 'New');
});
