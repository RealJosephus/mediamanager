import { testDouble, type WritableTestDouble } from '../helpers/test-double.ts';
import { fixtureObject, fixtureRows, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, cp, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { startProductionInstance } from '../../src/main.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { transferDatabase, exportCurrentSqlite } from '../../src/migration/database-transfer.js';
import { runNativeCompleteLibraryScan } from '../../src/migration/complete-library-verifier.js';
import { getDvdMediaFiles } from '../../src/storage/dvd-media-files.js';
import { normalizeProbe } from '../../src/storage/probe-normalizer.js';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { createPrivateFilterOutput, filterEvidenceJson } from '../../tools/compat/filter-reference-output.ts';
import { compileOracle } from '../../tools/validation/oracle.ts';
import { describeFile, sha256 } from '../../tools/validation/inventory.ts';
import { validationExecutable, validationOutputRoot } from '../../tools/validation/paths.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { captureDiscPlayback } from '../helpers/disc-playback.ts';
import { databaseFilename, idKey, installStoppedExport, portAvailable, removeSyntheticPreparation,
  stoppedDatabase, unusedPort } from '../helpers/library-exchange-state.ts';
import { observeAuthenticatedExchangeRead, orderedExchangeSnapshot } from '../helpers/ordered-exchange-snapshot.ts';
import { errorObservation } from '../helpers/error-observation.ts';
import { configureStorage, discRows, functionalJson, libraryOptions, materializeDvd,
  probeValues, technicalDto, verifyDvd, type DvdMediaSupply } from './fixtures/real-dvd-current/scenario.mts';
import { startDvdMediaProxy } from './fixtures/real-dvd-current/media-proxy.mts';

type DvdPreparationReport = { original?: unknown; emptyPayloadRejected?: boolean };
type PrepareDvdInput = (input: { root: string; signal: AbortSignal; report: DvdPreparationReport }) => Promise<DvdMediaSupply & {
  receipt: unknown;
  verifyInputs(): PromiseLike<unknown>;
}>;
type DvdNativeCapture = Record<string, unknown> & {
  inputSha256: string;
  proxy: { closed: boolean; requests: Array<{ Method: string; file: unknown }> };
  probes: Array<{ file: unknown; information: ReturnType<typeof import('../../src/storage/probe-normalizer.js').normalizeProbe> }>;
  assemblies: Array<{ filename: string; sha256: unknown }>;
  sourceFiles: unknown;
  selections: Array<{ files: unknown[]; title: number | null }>;
};

export function createDvdScanExchange({ enabled, original = false, movieName, prepareInput }: { enabled: boolean; original?: boolean; movieName: string; prepareInput: PrepareDvdInput }) {
  const mediaLease = declareFileTestResource('native-media-5244', { enabled });
  const discovery = declareFileTestResource('hdhomerun-discovery-65001', { enabled });
  const fixture = original ? 'real-dvd' : 'compact-dvd';
  return (t: import('node:test').TestContext) => mediaLease.run(() => discovery.run(
    () => runDvdScanExchange(t, { fixture, original, movieName, prepareInput }), { signal: t.signal }), { signal: t.signal });
}

async function runDvdScanExchange(t: import('node:test').TestContext, { fixture, original, movieName, prepareInput }: { fixture: string; original: boolean; movieName: string; prepareInput: PrepareDvdInput }) {
  const identity = randomUUID(), destination = path.join(validationOutputRoot(), fixture + '-' + identity);
  const output = await createPrivateFilterOutput(destination); output.addSecret(process.env.MEDIAMANAGER_TEST_POSTGRES);
  await mkdir(output.root);
  const root = await realpath(output.root), instanceRoot = path.join(root, 'instance'), mediaRoot = path.join(root, 'media'),
    disc = path.join(mediaRoot, movieName), componentRoot = path.join(validationOutputRoot(), fixture + '-components-' + identity);
  const port = await unusedPort(), origin = 'http://127.0.0.1:' + port;
  const initialReport = { schemaVersion: 1, phaseAcceptance: false, releaseAcceptance: false,
    scope: { [original ? 'originalInput' : 'input']: original ? 'Complete original NTSC VIDEO_TS, every menu, backup and video object.'
      : 'Small VIDEO_TS tree assembled from MPEG-2 and AC-3 packets in the frozen test input.',
      baseline: 'Actual designated Native server scan and separate MediaEncoder/ffprobe executions.',
      candidate: 'Independent first PostgreSQL scan, Local read-only VFS media and separately writable instance metadata.',
      exchange: 'All native business tables and insertion sequences at each SQLite/PostgreSQL transfer boundary.',
      dto: 'Declared technical Movie/source fields and full stream/chapter values, metadata edits and user favorite state.',
      excluded: ['full Movie DTO parity', 'Blu-ray', 'DVD menu navigation', ...(original ? ['original disc decoding'] : []),
        'production scale', 'full instance packaging'] },
    requests: [] as Array<{ body?: {} | null | undefined; stage: string; route: string; method: string; }>, scans: [] as Array<unknown>, snapshots: {} as {
      empty?: Awaited<ReturnType<typeof orderedExchangeSnapshot>>;
      native?: Awaited<ReturnType<typeof orderedExchangeSnapshot>>;
      node?: Awaited<ReturnType<typeof orderedExchangeSnapshot>>;
      nodeCold?: Awaited<ReturnType<typeof import('../helpers/ordered-exchange-snapshot.ts').orderedExchangeSnapshot>>;
      continued?: Awaited<ReturnType<typeof orderedExchangeSnapshot>>;
      returnedCold?: Awaited<ReturnType<typeof import('../helpers/ordered-exchange-snapshot.ts').orderedExchangeSnapshot>>;
    }, rows: {} as { native?: Awaited<ReturnType<typeof discRows>>; node?: Awaited<ReturnType<typeof discRows>>; continued?: Awaited<ReturnType<typeof discRows>> }, shutdowns: [] as Array<{ label: string; listenersClosed?: unknown; databaseClosed?: unknown; portAvailable: Awaited<ReturnType<typeof portAvailable>> }>, nodeProbes: [] as Array<{ stage: string; virtualPath: unknown; result: { raw: undefined | null | import('../../src/storage/probe-contracts.js').RawProbeData } }>, runtimeErrors: [] as Array<{ stage: string; route: unknown; error: ReturnType<typeof errorObservation> }>, cleanup: {} as { errors?: unknown[] ; runtimeClosed?: boolean;  nativeExited?: boolean; portAvailable?: boolean; mediaPortAvailable?: boolean; proxyClosed?: boolean; databaseOwnersClosed?: boolean; } };
  const report: typeof initialReport & DvdPreparationReport & {
    input?: { receipt: unknown; manifest: unknown };
    nativeInput?: unknown;
    sourceBindings?: Array<{ path: string; sha256: string; }>;
    syntheticPreparation?: ReturnType<typeof removeSyntheticPreparation>;
    mountContract?: { mounts: { mountId: string; identityRoot: string; accessRoot: string; pathStyle: string; caseSensitive: boolean; returnPolicy: string; }[]; };
    emptyConfiguration?: Awaited<ReturnType<typeof describeFile>>;
    binding?: { serverId: unknown; originIdentityDigest: ReturnType<typeof sha256> };
    imported?: Awaited<ReturnType<typeof transferDatabase>>;
    materialized?: Awaited<ReturnType<typeof materializeDvd>>;
    components?: Array<{ label: string; receipt: unknown; sha256: string; capture: DvdNativeCapture }>;
    proxy?: Awaited<ReturnType<typeof startDvdMediaProxy>>['report'];
    native?: Awaited<ReturnType<typeof detail>>;
    playback?: { native: {}; node: {}; };
    nodeSelections?: { title: unknown; files: string[]; }[];
    node?: Awaited<ReturnType<typeof detail>>;
    nodeChanged?: Awaited<ReturnType<typeof detail>>;
    nodeCold?: Awaited<ReturnType<typeof detail>>;
    deviceActivity?: { nodeCold: unknown };
    exported?: Awaited<ReturnType<typeof exportCurrentSqlite>>;
    nativeImported?: Awaited<ReturnType<typeof detail>>;
    nativeContinued?: Awaited<ReturnType<typeof detail>>;
    returned?: Awaited<ReturnType<typeof transferDatabase>>;
    returnedCold?: Awaited<ReturnType<typeof detail>>;
    mediaAfter?: Awaited<ReturnType<typeof verifyDvd>>;
    acceptance?: { originalCompleteVideoTs: typeof original; actualNativeAndNodeProbe: boolean; independentFirstScan: boolean; exactDatabaseExchange: boolean; nativeContinuedEdit: boolean; coldPostgresRead: boolean; fullDtoParity: boolean; phaseAcceptance: boolean };
    failure?: ReturnType<typeof errorObservation>;
    passed?: boolean;
    [key: string]: unknown;
  } = initialReport;
  let current: Awaited<ReturnType<typeof currentNativeReference>>, native: ReturnType<typeof current.start> | undefined, runtime: Awaited<ReturnType<typeof startProductionInstance>> | undefined, database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | Awaited<ReturnType<typeof PostgresDatabase.open>> | undefined, returned: Awaited<ReturnType<typeof createPostgresTestDatabase>> | undefined, sqlite: InstanceType<typeof SqliteDatabase> | undefined, supply: Awaited<ReturnType<typeof prepareInput>>, proxy: Awaited<ReturnType<typeof startDvdMediaProxy>> | undefined, token: string, itemId: unknown, nativePlayback: Awaited<ReturnType<typeof captureDiscPlayback>> | undefined, failed = false, failure, stage = 'prepare';
  const setStage = (value: string) => { stage = value; if (proxy) proxy.report.phase = value; };
  const request = async (route: string, { method = 'GET', body, cleanup = false }: { method?: string; body?: unknown; cleanup?: boolean } = {}) => {
    const initialObserved = { stage, route, method, ...(body === undefined ? {} : { body }) };
    const observed: typeof initialObserved & { response?: { status: number; headers: { [k: string]: string; }; bodyText: string; } } = initialObserved; report.requests.push(observed);
    const response = await fetch(origin + route, { method, redirect: 'error',
      signal: cleanup ? AbortSignal.timeout(30000) : AbortSignal.any([t.signal, AbortSignal.timeout(30000)]),
      headers: { Authorization: `MediaBrowser Token="${token}"`, Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: stringifyNativeJson(body) }) });
    const text = await response.text();
    observed.response = { status: response.status, headers: Object.fromEntries(response.headers), bodyText: text };
    return { status: response.status, value: text ? parseLosslessJson(text) : null, raw: observed.response };
  };
  const idle = async () => {
    const deadline = performance.now() + 120000;
    for (;;) {
      const response = await request('/ScheduledTasks'); assert.equal(response.status, 200);
      if ((response.value! as Array<Record<string, unknown>>).every((task: Record<string, unknown>) => !['Running', 'Cancelling'].includes((task.State as string)))) return response.value;
      assert.ok(performance.now() < deadline, 'The actual scan and metadata owners must settle.');
      await delay(100, undefined, { signal: t.signal });
    }
  };
  const scan = async (label: string) => {
    setStage(label); await idle();
    const result = await runNativeCompleteLibraryScan({ baseUrl: origin, accessToken: token, signal: t.signal,
      scanTimeoutMs: 180000, pollIntervalMs: 100 });
    report.scans.push({ stage, ...result }); assert.equal(result.status, 'Completed'); await idle();
  };
  const startNative = async (label: string) => {
    setStage(label); await current.prepareClone(instanceRoot, port);
    native = current.start({ referenceRoot: instanceRoot, outputRoot: root, label, origin }); await native.ready(); await idle();
  };
  const stopNative = async (label: string) => {
    if (!native) return;
    const result = await native.stop(async () => (await request('/System/Shutdown', { method: 'POST', cleanup: true })).status,
      () => portAvailable(port));
    report.shutdowns.push({ label, ...result }); if (result.pidGone) native = undefined;
    assert.equal(result.cleanShutdown, true); assert.equal(result.pidGone, true); assert.equal(result.portAvailable, true);
  };
  const startNode = async (target: PostgresDatabase, label: string) => {
    setStage(label);
    runtime = await startProductionInstance(testDouble<NonNullable<Parameters<typeof startProductionInstance>[0]>>({ environment: { ...process.env, MEDIAMANAGER_INSTANCE: instanceRoot,
      MEDIAMANAGER_POSTGRES: process.env.MEDIAMANAGER_TEST_POSTGRES, MEDIAMANAGER_POSTGRES_SCHEMA: target.schemaName,
      MEDIAMANAGER_STORAGE: path.join(root, 'storage.json') },
    onError: (error, context: { request: { url: unknown; }; }) => report.runtimeErrors.push({ stage, route: context?.request?.url, error: errorObservation(error) }) }));
    assert.ok(runtime.networkHost.listeners.some((listener) => listener.port === port && listener.scheme === 'http'));
    const probe: WritableTestDouble<NonNullable<typeof runtime.probe>> = requireFixture(runtime.probe, 'probe service');
    const actualProbe = probe.probe;
    probe.probe = async function (bridge, virtualPath, options) {
      const result = await actualProbe.call(this, bridge, virtualPath, options);
      report.nodeProbes.push({ stage, virtualPath, result: structuredClone(result)! }); return result;
    };
    await idle();
  };
  const stopNode = async (label: string) => {
    if (!runtime) return;
    const active = runtime, listeners = active.networkHost.listeners; await active.close(); runtime = undefined;
    const result = { label, listenersClosed: listeners.every((listener) => !listener.server.listening),
      databaseClosed: active.store.database.closed, portAvailable: await portAvailable(port) };
    report.shutdowns.push(result); assert.equal(result.listenersClosed, true); assert.equal(result.databaseClosed, true); assert.equal(result.portAvailable, true);
  };
  const withSqlite = async <Result>(filename: string, operation: (arg: SqliteDatabase) => Result) => {
    await stoppedDatabase(filename); sqlite = new SqliteDatabase(filename, { readOnly: true, requireMigrationHistory: true });
    try { return await operation(sqlite); } finally { sqlite.close(); sqlite = undefined; }
  };
  const detail = async (label: string) => {
    setStage(label);
    const result = await request('/Items/' + idKey(itemId) + '?Fields=MediaSources,MediaStreams,Chapters,Path,Overview,Tags,ProviderIds,OriginalTitle');
    assert.equal(result.status, 200); assert.equal(idKey((result.value! as Record<string, unknown>).Id), idKey(itemId));
    assert.equal(result.raw.headers['content-type']?.split(';')[0], 'application/json');
    assert.equal((result.value! as Record<string, unknown>).Path, disc); assert.equal((result.value! as Record<string, unknown>).VideoType, 'Dvd');
    assert.ok((fixtureValue(result.value!, "RunTimeTicks") as number) > 0); assert.ok((fixtureValue(result.value!, "MediaStreams") as Array<Record<string, unknown>>).some((stream) => stream.Type === 'Video'));
    assert.equal(fixtureValue(result.value!, "MediaSources", "length"), 1);
    return { raw: result.raw, value: result.value, technical: technicalDto((result.value as { MediaStreams: unknown; MediaSources: unknown; })) };
  };
  const edit = async <Value extends object>(fields: Value) => {
    const previous = await detail(stage + '-before-edit');
    assert.equal((await request('/Items/' + idKey(itemId), { method: 'POST', body: { ...(previous.value as Record<string, unknown>), ...fields } })).status, 204);
  };
  try {
    supply = await prepareInput({ root, signal: t.signal, report });
    if (!original) report.input = { receipt: supply.receipt, manifest: supply.manifest };
    current = await currentNativeReference(); token = current.accessToken; output.addSecret(token); report.nativeInput = current.preparation;
    report.sourceBindings = await current.sourceBindings(['MediaBrowser.MediaEncoding/Encoder/MediaEncoder.cs',
      'MediaBrowser.Providers/MediaInfo/FFProbeVideoInfo.cs', 'Emby.Server.Implementations/Library/Resolvers/Movies/MovieResolver.cs',
      'Emby.Server.Implementations/Library/LibraryManager.cs', 'Jellyfin.Api/Controllers/LibraryController.cs',
      'Jellyfin.Api/Controllers/ItemUpdateController.cs', 'MediaBrowser.Controller/Entities/Video.cs', 'MediaBrowser.Controller/IO/LocalMediaProxy.cs',
      'MediaBrowser.Controller/MediaEncoding/EncodingHelper.cs']);
    await cp(current.sourceRoot, instanceRoot, { recursive: true, force: false, errorOnExist: true });
    await current.prepareClone(instanceRoot, port); report.syntheticPreparation = removeSyntheticPreparation(instanceRoot);
    await mkdir(mediaRoot);
    const storage = await configureStorage(root, mediaRoot); report.mountContract = storage.mountContract;
    await startNative('native-dvd-empty');
    for (const task of fixtureRows(await idle())) assert.equal((await request('/ScheduledTasks/' + task.Id + '/Triggers', { method: 'POST', body: [] })).status, 204);
    assert.equal((await request('/Library/VirtualFolders?name=Original%20DVD&collectionType=movies&refreshLibrary=false',
      { method: 'POST', body: { LibraryOptions: libraryOptions(mediaRoot) } })).status, 204);
    await scan('native-empty-scan'); await stopNative('native-empty-stopped');
    const emptyInstance = path.join(root, 'saved-empty-instance');
    await cp(instanceRoot, emptyInstance, { recursive: true, force: false, errorOnExist: true });
    report.emptyConfiguration = await describeFile(path.join(emptyInstance, 'config'));
    const emptyFile = path.join(root, 'native-empty.db'); await copyFile(databaseFilename(instanceRoot), emptyFile);
    report.binding = { serverId: current.preparation.nativeServerId, originIdentityDigest: sha256(await readFile(emptyFile)) };
    database = await createPostgresTestDatabase(null, 'real_dvd');
    await withSqlite(emptyFile, async (source) => {
      report.snapshots.empty = await orderedExchangeSnapshot(source, { signal: t.signal });
      report.imported = await transferDatabase(source, database!, { signal: t.signal,
        instanceBinding: report.binding, portableMountContract: storage.mountContract });
    });
    assert.deepEqual(await orderedExchangeSnapshot(database, { signal: t.signal }), report.snapshots.empty);
    report.materialized = await materializeDvd(supply, disc);
    await mkdir(componentRoot);
    const componentInput = { files: supply.manifest.filter(member => member.type === 'file'), titles: [null, 1, 99],
      ...(original ? { originalIsoSha256: fixtureValue(supply.receipt, "download", "sha256") } : {}), ffprobe: validationExecutable('ffprobe') };
    const bytes = Buffer.from(JSON.stringify(componentInput, null, 2) + '\n'), inputFile = path.join(componentRoot, 'input.json');
    await writeFile(inputFile, bytes, { flag: 'wx' });
    const oracle = await compileOracle({ project: 'tests/library/fixtures/real-dvd-current/Oracle.csproj', output: path.join(componentRoot, 'build') });
    report.components = [];
    for (const label of ['native', 'native-repeat'] as const) {
      const resultRoot = path.join(componentRoot, label);
      const receipt = await oracle.record({ output: resultRoot, args: [inputFile, disc, validationExecutable('ffmpeg'), '{output}'] });
      const captureBytes = await readFile(path.join(resultRoot, 'native.json')), capture = fixtureObject(parseLosslessJson(captureBytes.toString('utf8'))) as DvdNativeCapture;
      assert.equal(receipt.passed, true); assert.equal(capture!.inputSha256, sha256(bytes));
      assert.equal(receipt.outputs.find(value => path.basename(value.filename) === 'native.json')!.sha256, sha256(captureBytes));
      for (const flag of ['actualManagedFileSystem', 'actualMediaEncoder', 'actualFfprobe']) assert.equal(capture![flag], true);
      assert.equal(capture!.proxy.closed, true);
      for (const probe of capture!.probes) assert.ok(capture!.proxy.requests.some((request) => request.Method === 'GET' && request.file === probe.file),
        'The component must read each selected VOB through the designated source media proxy.');
      for (const assembly of capture!.assemblies) assert.equal((await describeFile(assembly.filename)).sha256, assembly.sha256);
      assert.deepEqual(functionalJson(capture!.sourceFiles), componentInput.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })));
      report.components.push({ label, receipt, sha256: sha256(captureBytes), capture });
    }
    const component = report.components[0].capture;
    assert.deepEqual(functionalJson(report.components[1].capture.selections), functionalJson(component.selections));
    assert.deepEqual(report.components[1].capture.probes.map((probe) => probeValues(probe.information)), component.probes.map((probe) => probeValues(probe.information)));
    proxy = await startDvdMediaProxy(disc, supply.manifest); report.proxy = proxy.report;
    await startNative('native-dvd-baseline'); await scan('native-original-dvd-scan');
    await stopNative('native-baseline-scanned');
    await withSqlite(databaseFilename(instanceRoot), async (source) => {
      report.rows.native = await discRows(source, disc); itemId = report.rows.native.row.Id;
      report.snapshots.native = await orderedExchangeSnapshot(source, { signal: t.signal });
      assert.equal(functionalJson(report.rows.native.row.RunTimeTicks), fixtureValue(component, "totalTicks"));
    });
    for (const file of component.selections[0].files) assert.ok(report.proxy!.requests.some((request) =>
      request.phase === 'native-original-dvd-scan' && request.file === file && request.method === 'GET'
      && (request.readBytes ?? 0) > 0 && request.handleClosed === true), 'The Native scan must read every selected VOB.');
    await startNative('native-dvd-public'); report.native = await detail('native-original-dvd-detail');
    if (!original) {
      report.playback = { native: {}, node: {} };
      nativePlayback = await captureDiscPlayback({ origin, token, itemId: idKey(itemId), detail: (report.native.value as { MediaStreams: Array<{ Type: string; Codec: string; Index: unknown; RealFrameRate: unknown; }>; VideoType: unknown; }),
        root, label: 'native-disc', report: report.playback.native, signal: t.signal });
    }
    await stopNative('native-baseline-complete');
    await rename(instanceRoot, path.join(root, 'retained-native-instance'));
    await cp(emptyInstance, instanceRoot, { recursive: true, force: false, errorOnExist: true });
    assert.deepEqual(fixtureValue(await describeFile(path.join(instanceRoot, 'config')), "entries"), fixtureValue(report, "emptyConfiguration", "entries"));
    await withSqlite(databaseFilename(instanceRoot), async (source) => assert.deepEqual(await orderedExchangeSnapshot(source, { signal: t.signal }), report.snapshots.empty));
    await startNode(database, 'node-dvd-first');
    const virtualDisc = '/dvd-instance/media/' + movieName;
    assert.equal(runtime!.probe!.vfs.capabilities(virtualDisc).create, false);
    report.nodeSelections = [];
    for (const selection of component.selections) {
      const files = await getDvdMediaFiles(runtime!.probe!.vfs, virtualDisc, testDouble<NonNullable<Parameters<typeof getDvdMediaFiles>[2]>>({ signal: t.signal,
        ...(selection.title == null ? {} : { titleNumber: selection.title }) }));
      const actual = { title: selection.title, files: files.map(file => file.virtualPath.slice(virtualDisc.length + 1)) };
      assert.deepEqual(actual, selection); report.nodeSelections.push(actual);
    }
    await scan('node-original-dvd-first-scan');
    report.rows.node = await discRows(database, disc); assert.equal(idKey(report.rows.node.row.Id), idKey(itemId));
    assert.deepEqual(report.rows.node.technical, report.rows.native!.technical);
    report.node = await detail('node-original-dvd-detail'); assert.deepEqual(report.node.technical, report.native.technical);
    if (nativePlayback) {
      const nodePlayback = await captureDiscPlayback({ origin, token, itemId: idKey(itemId), detail: (report.node.value as { MediaStreams: Array<{ Type: string; Codec: string; Index: unknown; RealFrameRate: unknown; }>; VideoType: unknown; }),
        root, label: 'node-disc', report: report.playback!.node, signal: t.signal });
      assert.deepEqual(nodePlayback, nativePlayback);
    }
    const actualProbes = report.nodeProbes.filter(probe => probe.stage === 'node-original-dvd-first-scan');
    assert.equal(actualProbes.length, component.probes.length, 'The fresh Node scan must probe every selected VOB.');
    for (const [index, probe] of actualProbes.entries()) {
      const expected = component.probes[index]; assert.equal(probe.virtualPath, virtualDisc + '/' + (fixtureValue(expected, "file") as string));
      assert.deepEqual(probeValues(normalizeProbe(probe.result.raw, { path: path.join(disc, ...(fixtureValue(expected, "file") as string).split('/')), isAudio: false })), probeValues(expected.information));
    }
    await edit({ Overview: 'Node original DVD edit & 保留', ProviderIds: { DiscOpaque: 'opaque:traceId:complete-original' }, Tags: ['Original DVD', '保留'] });
    assert.equal((await request('/UserFavoriteItems/' + idKey(itemId), { method: 'POST' })).status, 200);
    report.nodeChanged = await detail('node-dvd-changed'); assert.equal((fixtureValue(report.nodeChanged.value!, "UserData") as Record<string, unknown>).IsFavorite, true);
    await stopNode('node-before-cold');
    const schema = database.schemaName; await database.close(); database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema });
    report.snapshots.node = await orderedExchangeSnapshot(database, { signal: t.signal });
    const verifyColdRead = await observeAuthenticatedExchangeRead(database, token, { signal: t.signal });
    await startNode(database, 'node-dvd-cold'); report.nodeCold = await detail('node-dvd-cold-detail');
    assert.deepEqual(report.nodeCold.technical, report.nodeChanged.technical); assert.equal((fixtureValue(report.nodeCold.value!, "UserData") as Record<string, unknown>).IsFavorite, true);
    await stopNode('node-cold-stopped');
    const cold = await verifyColdRead(report.snapshots.node);
    report.snapshots.nodeCold = cold.snapshot;
    report.deviceActivity = { nodeCold: cold.activity };
    const exported = path.join(root, 'node-export.db'); report.exported = await exportCurrentSqlite(database, exported, { signal: t.signal });
    assert.equal(report.exported.verified, true);
    await withSqlite(exported, async (source) => assert.deepEqual(await orderedExchangeSnapshot(source, { signal: t.signal }), report.snapshots.nodeCold));
    await installStoppedExport({ root, instanceRoot, exported });
    await startNative('native-dvd-continuation'); report.nativeImported = await detail('native-imported-dvd');
    assert.deepEqual(report.nativeImported.technical, report.nodeCold.technical); assert.equal((fixtureValue(report.nativeImported.value!, "UserData") as Record<string, unknown>).IsFavorite, true);
    await edit({ Overview: 'Native continued original DVD & 保留' });
    report.nativeContinued = await detail('native-continued-dvd');
    assert.equal((report.nativeContinued.value! as Record<string, unknown>).Overview, 'Native continued original DVD & 保留');
    assert.equal((fixtureValue(report.nativeContinued.value!, "ProviderIds") as Record<string, unknown>).DiscOpaque, 'opaque:traceId:complete-original');
    await stopNative('native-continuation-stopped');
    returned = await createPostgresTestDatabase(null, 'real_dvd_return');
    await withSqlite(databaseFilename(instanceRoot), async source => {
      report.snapshots.continued = await orderedExchangeSnapshot(source, { signal: t.signal }); report.rows.continued = await discRows(source, disc);
      report.returned = await transferDatabase(source, returned!, { signal: t.signal,
        instanceBinding: report.binding, portableMountContract: storage.mountContract });
    });
    assert.deepEqual(await orderedExchangeSnapshot(returned, { signal: t.signal }), report.snapshots.continued);
    const verifyReturnedRead = await observeAuthenticatedExchangeRead(returned, token, { signal: t.signal });
    await startNode(returned, 'node-dvd-returned-cold'); report.returnedCold = await detail('node-returned-dvd-detail');
    assert.deepEqual(report.returnedCold.technical, report.nativeContinued.technical); assert.equal((fixtureValue(report.returnedCold.value!, "UserData") as Record<string, unknown>).IsFavorite, true);
    assert.equal((report.returnedCold.value! as Record<string, unknown>).Overview, 'Native continued original DVD & 保留');
    await stopNode('node-returned-stopped');
    const returnedCold = await verifyReturnedRead(report.snapshots.continued);
    report.snapshots.returnedCold = returnedCold.snapshot;
    (report.deviceActivity as typeof report.deviceActivity & { returnedCold: null | { before: string; after: string; } }).returnedCold = returnedCold.activity;
    assert.deepEqual(await orderedExchangeSnapshot(database, { signal: t.signal }), report.snapshots.nodeCold);
    report.mediaAfter = await verifyDvd(supply, disc); assert.deepEqual(report.mediaAfter, report.materialized);
    await supply.verifyInputs();
    report[original ? 'originalInputsUnchanged' : 'inputsUnchanged'] = true;
    t.signal.throwIfAborted();
    report.acceptance = { originalCompleteVideoTs: original, actualNativeAndNodeProbe: true, independentFirstScan: true,
      exactDatabaseExchange: true, nativeContinuedEdit: true, coldPostgresRead: true, fullDtoParity: false, phaseAcceptance: false };
  } catch (error) { failed = true; failure = error; report.failure = errorObservation(error); }
  finally {
    const errors = [];
    for (const operation of [() => stopNode('finally-node'), () => stopNative('finally-native'),
      () => { sqlite?.close(); sqlite = undefined; }, () => proxy?.close(), () => dropPostgresTestDatabase(returned),
      () => dropPostgresTestDatabase(database), () => current?.finish()]) {
      try { await operation(); } catch (error) { errors.push(error); }
    }
    report.cleanup = { runtimeClosed: runtime === undefined, nativeExited: native === undefined,
      portAvailable: await portAvailable(port), mediaPortAvailable: await portAvailable(5244), proxyClosed: !proxy || proxy.report.closed === true,
      databaseOwnersClosed: [database, returned].filter((value): value is NonNullable<typeof value> => Boolean(value)).every(value => value!.closed) };
    try { assert.deepEqual(report.cleanup, { runtimeClosed: true, nativeExited: true, portAvailable: true,
      mediaPortAvailable: true, proxyClosed: true, databaseOwnersClosed: true }); }
    catch (error) { errors.push(error); }
    report.cleanup.errors = errors.map(error => errorObservation(error));
    if (t.signal.aborted && !failed) { failed = true; failure = t.signal.reason; report.failure = errorObservation(failure); }
    report.passed = !failed && errors.length === 0;
    await writeFile(path.join(root, 'report.json'), JSON.stringify(report, (_key, value) => typeof value === 'bigint' ? value.toString() : value, 2) + '\n');
    if (!runtime && !native && (!proxy || proxy.report.closed === true)) await output.publishAndClose();
    else {
      await mkdir(destination);
      await writeFile(path.join(destination, 'report.json'), filterEvidenceJson({ ...report, passed: false, privateRootRetained: true }));
    }
    if (errors.length) { failure = new AggregateError(failed ? [failure, ...errors] : errors, 'DVD validation and cleanup failed.', failed ? { cause: failure } : undefined); failed = true; }
  }
  if (failed) throw output.publicError(failure);
}
