import { fixtureArray, fixtureField, fixtureObject, fixtureRows, fixtureString, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';

import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inspect } from 'node:util';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { createPrivateFilterOutput, filterEvidenceJson } from '../../tools/compat/filter-reference-output.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { dateTicks } from '../../src/library/records.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { transferDatabase } from '../../src/migration/database-transfer.js';
import { discoverInstanceState } from '../../src/migration/instance-state.js';
import { startProductionInstance } from '../../src/main.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { databaseFilename, guid, idKey, mediaFiles, portableMountContract, seedRecordings, sha,
  snapshot, sqliteSnapshot, stateFiles, storageDocument } from './fixtures/live-tv-recordings-http/scenario.mts';
import { prepareNativeMediaSeed } from './native-media-seed.ts';
import { errorObservation } from '../helpers/error-observation.ts';
import { projectItemBody } from '../helpers/http-body-projection.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const inputBytes = await readFile(new URL('./fixtures/live-tv-recordings-http/input.json', import.meta.url));
const input: typeof import('./fixtures/live-tv-recordings-http/input.json') = JSON.parse(inputBytes.toString('utf8'));
const enabled = process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && process.env.MEDIAMANAGER_TEST_POSTGRES && process.env.MEDIAMANAGER_JELLYFIN_DLL;
const authorization = (token?: string) => `MediaBrowser Client="Existing Live TV recordings", Device="Isolated", DeviceId="existing-live-tv-recordings", Version="1"${token ? `, Token="${token}"` : ''}`;
const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const unusedPort = () => new Promise<ReturnType<typeof listeningPort>>((resolve, reject) => {
  const server = createServer(); server.once('error', reject).listen(0, '127.0.0.1', () => {
    const port = listeningPort(server); server.close(error => error ? reject(error) : resolve(port));
  });
});
const portAvailable = (port: number | undefined) => new Promise<boolean>(resolve => {
  const server = createServer(); server.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
});
interface CapturedResponse {
  bodyJson?: unknown;
  status: number;
  contentType: string | null;
  bodyText: string;
}

interface RequestObservation {
  name: string;
  mode?: string;
  request: { method: string; route: string };
  response: CapturedResponse;
  runtimeErrors?: readonly unknown[];
}

function recordingFolders(body: unknown) {
  return fixtureRows(body).map(folder => ({
    ...folder,
    ItemId: fixtureString(folder, 'ItemId'),
    Locations: fixtureArray(folder, 'Locations').map(location => fixtureString(location)),
    LibraryOptions: fixtureObject(folder, 'LibraryOptions'),
  }));
}

function responseFor(values: readonly RequestObservation[], name: string, mode: string) {
  return requireFixture(values.find(observation => observation.name === name && observation.mode === mode), name + ' ' + mode).response;
}

function wire(response: CapturedResponse) {
  return { status: response.status, contentType: response.contentType,
    body: Object.hasOwn(response, 'bodyJson') ? projectItemBody(response.bodyJson, { status: response.status,
      date: value => ({ ticks: String(dateTicks(value)), utc: value.endsWith('Z') }) }) : response.bodyText };
}
const delta = (before: { [key: string]: Array<unknown>; }, after: Record<string, unknown[]>) => Object.fromEntries(Object.keys(before).map(table => [table, {
  removed: before[table].filter((row: unknown) => !after[table].includes(row)),
  added: after[table].filter((row: unknown) => !before[table].includes(row)),
}] as const));

test('existing recordings list, folders, detail and retained-file deletion match actual native HTTP and production PostgreSQL', {
  skip: !enabled, timeout: 540000,
}, async () => {
  const output = await createPrivateFilterOutput(path.join(validationOutputRoot(), 'live-tv-recordings-http-' + randomUUID()));
  output.addSecret(process.env.MEDIAMANAGER_TEST_POSTGRES);
  await mkdir(output.root);
  const root = await realpath(output.root), referenceRoot = path.join(root, 'reference'), mediaRoot = path.join(root, 'media');
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
  const initialReport = { inputSha256: sha(inputBytes), cases: [] as Array<unknown>, differences: [] as Array<{ name: string; message: unknown; }>, processes: [] as Array<unknown>, cleanup: [] as Array<{ name: string; closed: boolean; listenerReleased: boolean; listeners: unknown } | { name: string; error: ReturnType<typeof errorObservation>; raw: ReturnType<typeof inspect> } | { name: string; closed: boolean; listenerReleased: boolean; } | { name: string; removed: boolean; } | { name: string; unchanged: boolean; }>, runtimeErrors: [] as Array<{ type: "string" | "number" | "bigint" | "boolean" | "symbol" | "undefined" | "object" | "function"; name: ReturnType<typeof failureProperty>; failure: ReturnType<typeof errorObservation>; message: unknown; status: unknown; nativeException: ReturnType<typeof failureProperty>; parameterName: unknown; stack: ReturnType<typeof failureProperty>; value: ReturnType<typeof inspect>; observedAt: (InstanceType<typeof Error>)['stack'] }> };
  const report: typeof initialReport & {
    nodeLastObservation?: unknown;
    nativeDeletes?: RequestObservation[];
    nativeReads?: RequestObservation[];
    input?: unknown;
    sourceBindings?: Array<{ path: string; sha256: string; }>;
    originalSeedPreparation?: Awaited<ReturnType<typeof prepareNativeMediaSeed>>;
    recordingDirectoryPreparation?: { beforeFirstNativeStartup: boolean; files: {}; };
    userRoot?: unknown;
    registeredFolders?: ReturnType<typeof recordingFolders>;
    registrationTasks?: unknown;
    backgroundControls?: { tasks: unknown; libraries: unknown };
    registrationScan?: { before: unknown; after?: unknown };
    registeredFolderDtos?: Parameters<typeof seedRecordings>[4];
    graph?: typeof graph;
    nativeBeforeReads?: Awaited<ReturnType<typeof captureNative>>;
    nativeAfterReads?: Awaited<ReturnType<typeof captureNative>>;
    nativeAfterReadShutdown?: Awaited<ReturnType<typeof captureNative>>;
    nativeRequestDiagnostics?: { physicalFolderNullUser: string[]; emptySourceChannel: string[]; };
    transfer?: Awaited<ReturnType<typeof transferDatabase>>;
    nativeBeforeDelete?: Awaited<ReturnType<typeof captureNative>>;
    nativeAfterDelete?: Awaited<ReturnType<typeof captureNative>>;
    nativeAfterDeleteShutdown?: Awaited<ReturnType<typeof captureNative>>;
    nodeNetworkInput?: { bytes: number; sha256: string; base64: string; scope: string; };
    nodeBeforeStoreClose?: Awaited<ReturnType<typeof captureNode>>;
    nodePort?: undefined | number;
    nodeBeforeReads?: Awaited<ReturnType<typeof captureNode>>;
    nodeReads?: RequestObservation[];
    nodeAfterReads?: Awaited<ReturnType<typeof captureNode>>;
    nodeDeletes?: RequestObservation[];
    nodeAfterDelete?: Awaited<ReturnType<typeof captureNode>>;
    nativeDeletionChanges?: ReturnType<typeof delta>;
    nodeDeletionChanges?: ReturnType<typeof delta>;
    failure?: ReturnType<typeof errorObservation>;
    failureRaw?: ReturnType<typeof inspect>;
    inputVerificationFailure?: ReturnType<typeof errorObservation>;
    failures?: Array<{ value: unknown; raw: string; }>;
    passed?: boolean;
    phaseAcceptance?: boolean;
    releaseAcceptance?: boolean;
    boundary?: string;
  } = initialReport;
  const failures = [];
  let current: Awaited<ReturnType<typeof currentNativeReference>> | undefined, native: ReturnType<NonNullable<typeof current>["start"]> | undefined, database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | undefined, application: Awaited<ReturnType<typeof startProductionInstance>> | undefined, graph: Awaited<ReturnType<typeof seedRecordings>>;
  const tokens: Record<string, string | undefined> = { anonymous: undefined, invalid: 'invalid-recordings-token' };
  const users: Record<string, { Id: string }> = {};
  const request = async (server: string, route: string | URL,
    { mode, token = mode === undefined ? undefined : tokens[mode], method = 'GET', body }: {
      mode?: string; token?: string; method?: string; body?: unknown;
    } = {}): Promise<CapturedResponse> => {
    const response = await fetch(server + route, { method, signal: AbortSignal.timeout(30000), headers: {
      Authorization: authorization(token), Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const bodyText = await response.text();
    let bodyJson: unknown;
    try { if (bodyText !== '') bodyJson = JSON.parse(bodyText); } catch { /* Preserve empty and non-JSON response bodies. */ }
    return { status: response.status, contentType: response.headers.get('content-type'), bodyText,
      ...(bodyJson === undefined ? {} : { bodyJson }) };
  };
  const stopNative = async (label: string) => {
    if (!native) return;
    const result = await native.stop(async () => (await request(origin, '/System/Shutdown', {
      token: current!.accessToken, method: 'POST' })).status, () => portAvailable(port));
    report.processes.push({ label, ...result }); native = undefined;
    assert.ok(result.cleanShutdown && result.pidGone && result.portAvailable, label);
  };
  const captureNative = async () => ({ database: await sqliteSnapshot(referenceRoot), state: await stateFiles(referenceRoot, graph), media: await mediaFiles(graph) });
  const captureNode = async () => ({ database: await application!.store.run(snapshot), state: await stateFiles(referenceRoot, graph), media: await mediaFiles(graph) });
  const collect = (name: string, action: () => void) => { try { action(); } catch (error) { report.differences.push({ name, message: failureProperty(error, 'message') }); } };
  const readCases = () => {
    const samples: Array<{ name: string; route: string; modes: string[] }> = [] as { name: string; route: string; modes: string[]; }[], add = (name: string, route: string, modes = ['allowed', 'apiKey']) => samples.push({ name, route, modes });
    for (const route of ['/LiveTv/Recordings', '/LiveTv/Recordings/Folders', '/LiveTv/Recordings/Series', '/LiveTv/Recordings/Groups',
      '/LiveTv/Recordings/' + idKey(graph.ids.movie!)]) add('authorization ' + route, route,
      ['anonymous', 'invalid', 'denied', 'allowed', 'restricted', 'admin', 'apiKey']);
    for (const query of ['isMovie=true', 'isMovie=false', 'isSeries=true', 'isSeries=false', 'isMovie=true&isSeries=true',
      'isSports=true', 'isSports=false', 'isKids=true', 'isKids=false', 'isSports=true&isKids=true',
      'isNews=true&isLibraryItem=false&channelId=not-a-guid&seriesTimerId=not-a-guid&status=Error',
      'status=unknown', 'status=999', 'isInProgress=true&limit=1', 'isInProgress=true&startIndex=2&limit=0&enableTotalRecordCount=false',
      'isInProgress=false', 'startIndex=1&limit=2', 'startIndex=-2&limit=2', 'limit=0', 'limit=-1',
      'startIndex=999', 'enableTotalRecordCount=false&limit=2', 'enableTotalRecordCount=false&limit=0',
      'fields=CanDelete,CanDownload,DisplayPreferencesId,Etag,Overview,Path,Tags,Genres,MediaStreams',
      'isInProgress=true&fields=MediaSources,MediaSourceCount,MediaStreams', 'isInProgress=false&fields=MediaSources,MediaSourceCount,MediaStreams',
      'enableImages=false&enableUserData=false', 'imageTypeLimit=0&enableImageTypes=Primary,Thumb,unknown',
      'fields=Path,unknown&fields=Overview', 'isMovie=invalid', 'limit=invalid', 'userId=invalid', 'enableTotalRecordCount=invalid',
      'userId=invalid&startIndex=invalid&limit=2147483648&enableUserData=no&enableTotalRecordCount=invalid&isMovie=invalid']) {
      add('list ' + query, '/LiveTv/Recordings?' + query);
    }
    for (const route of ['/LiveTv/Recordings', '/LiveTv/Recordings/Folders', '/LiveTv/Recordings/' + idKey(graph.ids.restricted!)]) {
      add('self user ' + route, route + '?userId=' + idKey(users.allowed.Id), ['allowed']);
      add('selected user ' + route, route + '?userId=' + idKey(users.restricted.Id), ['admin', 'apiKey', 'allowed']);
      add('empty user ' + route, route + '?userId=' + '0'.repeat(32), ['allowed', 'apiKey']);
      add('missing user ' + route, route + '?userId=' + 'f'.repeat(32), ['admin']);
    }
    for (const [key, id] of Object.entries(graph.ids)) {
      add('detail arbitrary persisted type ' + key, '/LiveTv/Recordings/' + idKey(id), ['allowed', 'restricted', 'apiKey']);
    }
    for (const key of ['live', 'completeChannel']) add('detail saved sources ' + key,
      '/LiveTv/Recordings/' + idKey(graph.ids[key]) + '?fields=MediaSources,MediaStreams,MediaSourceCount,EnableMediaSourceDisplay,Path&enableImages=false', ['allowed', 'apiKey']);
    add('detail Guid D format', '/LiveTv/Recordings/' + guid(graph.ids.movie!), ['allowed']);
    add('detail empty identity is user root', '/LiveTv/Recordings/' + '0'.repeat(32));
    add('detail missing', '/LiveTv/Recordings/' + 'f'.repeat(32));
    add('detail invalid', '/LiveTv/Recordings/not-a-guid');
    add('obsolete series binds unused bool', '/LiveTv/Recordings/Series?isInProgress=invalid&userId=invalid');
    add('obsolete series aggregates all bound failures', '/LiveTv/Recordings/Series?userId=invalid&startIndex=invalid&limit=2147483648&isInProgress=no&enableImages=no&imageTypeLimit=invalid&enableUserData=no&enableTotalRecordCount=invalid');
    add('obsolete series ignores unbound flags and requested user', '/LiveTv/Recordings/Series?isMovie=invalid&userId=' + idKey(users.restricted.Id), ['allowed']);
    add('obsolete groups binds user', '/LiveTv/Recordings/Groups?userId=invalid');
    add('obsolete groups does not select requested user', '/LiveTv/Recordings/Groups?userId=' + idKey(users.restricted.Id), ['allowed']);
    return samples;
  };
  const deletionCases = () => [
    { name: 'anonymous delete', route: '/LiveTv/Recordings/' + idKey(graph.ids.delete!), mode: 'anonymous' },
    { name: 'access without management delete', route: '/LiveTv/Recordings/' + idKey(graph.ids.delete!), mode: 'allowed' },
    { name: 'invalid delete binding', route: '/LiveTv/Recordings/not-a-guid', mode: 'manager' },
    { name: 'empty delete identity is not a root selector', route: '/LiveTv/Recordings/' + '0'.repeat(32), mode: 'manager' },
    { name: 'missing delete', route: '/LiveTv/Recordings/' + 'f'.repeat(32), mode: 'manager' },
    { name: 'API key authorizes userless missing delete', route: '/LiveTv/Recordings/' + 'f'.repeat(32), mode: 'apiKey' },
    { name: 'administrator bypasses disabled management for missing delete', route: '/LiveTv/Recordings/' + 'f'.repeat(32), mode: 'admin' },
    { name: 'management retains media despite disabled content deletion', route: '/LiveTv/Recordings/' + idKey(graph.ids.delete!), mode: 'manager' },
    { name: 'repeated delete', route: '/LiveTv/Recordings/' + idKey(graph.ids.delete!), mode: 'manager' },
  ];
  const observe = async (label: string, server: string, samples: ReturnType<typeof readCases> | ReturnType<typeof deletionCases>, method: string = 'GET') => {
    const values: RequestObservation[] = [];
    for (const sample of samples) for (const mode of 'modes' in sample ? sample.modes : [sample.mode]) {
      const errorIndex = report.runtimeErrors.length, response = await request(server, sample.route, { mode, method });
      const diagnostics = label === 'node' ? report.runtimeErrors.slice(errorIndex) : [];
      const value = { name: sample.name, mode, request: { method, route: sample.route }, response,
        ...(label === 'node' ? { runtimeErrors: diagnostics } : {}) };
      values.push(value);
      if (label === 'node') report.nodeLastObservation = value;
      await writeFile(path.join(root, label + '-' + method.toLowerCase() + '-progress.log'), filterEvidenceJson(value) + '\n', { flag: 'a' });
      if (label === 'node') {
        const route = new URL(sample.route, 'http://fixture.invalid');
        const selectedOtherUser = method === 'GET' && mode === 'allowed' && sample.name === 'selected user ' + route.pathname
          && new Set(['/LiveTv/Recordings', '/LiveTv/Recordings/Folders', '/LiveTv/Recordings/' + idKey(graph.ids.restricted!)]).has(route.pathname)
          && route.searchParams.get('userId') === idKey(users.restricted.Id);
        const userlessFolders = method === 'GET' && ([
          ['authorization /LiveTv/Recordings/Folders', 'apiKey', '/LiveTv/Recordings/Folders'],
          ['empty user /LiveTv/Recordings/Folders', 'apiKey', '/LiveTv/Recordings/Folders?userId=' + '0'.repeat(32)],
          ['missing user /LiveTv/Recordings/Folders', 'admin', '/LiveTv/Recordings/Folders?userId=' + 'f'.repeat(32)],
        ] satisfies [unknown, unknown, unknown][]).some(([name, candidateMode, candidateRoute]) => sample.name === name && mode === candidateMode && sample.route === candidateRoute);
        const emptySourceChannel = method === 'GET' && sample.name === 'detail arbitrary persisted type channel'
          && ['allowed', 'restricted', 'apiKey'].includes(mode!) && sample.route === '/LiveTv/Recordings/' + idKey(graph.ids.channel!);
        const emptyDeleteIdentity = method === 'DELETE' && sample.name === 'empty delete identity is not a root selector'
          && mode === 'manager' && sample.route === '/LiveTv/Recordings/' + '0'.repeat(32);
        if (selectedOtherUser || userlessFolders || emptySourceChannel || emptyDeleteIdentity) {
          const nativeObservations = requireFixture(method === 'DELETE' ? report.nativeDeletes : report.nativeReads, 'native ' + method);
          const expected = nativeObservations.find(item => item.name === sample.name && item.mode === mode
            && item.request.method === method && item.request.route === sample.route);
          assert.ok(expected, sample.name);
          const status = selectedOtherUser ? 403 : 400;
          assert.equal(expected.response.status, status, 'This exact actual native request establishes its public failure status.');
          assert.equal(response.status, status, 'A native 400 must never authorize a Node 500.');
          assert.deepEqual(wire(response), wire(expected.response), 'The complete actual native and Node public error wire must agree.');
        }
      }
    }
    return values;
  };
  const compare = (label: string, candidate: readonly RequestObservation[], expected: readonly RequestObservation[]) => {
    assert.equal(candidate.length, expected.length);
    for (const [index, value] of candidate.entries()) {
      const native = expected[index];
      report.cases.push({ stage: label, ...value, native: native.response });
      collect(label + ': ' + value.name + ':' + value.mode, () => {
        assert.deepEqual(value.request, native.request);
        assert.equal(value.mode, native.mode);
        assert.deepEqual(wire(value.response), wire(native.response));
      });
    }
  };
  try {
    current = await currentNativeReference(); output.addSecret(current.accessToken); report.input = current.preparation;
    report.sourceBindings = await current.sourceBindings(['Jellyfin.Api/Controllers/LiveTvController.cs',
      'src/Jellyfin.LiveTv/LiveTvManager.cs', 'src/Jellyfin.LiveTv/Recordings/RecordingsManager.cs',
      'MediaBrowser.Controller/Entities/BaseItem.cs', 'MediaBrowser.Controller/Entities/Video.cs',
      'MediaBrowser.Controller/Entities/CollectionFolder.cs', 'Emby.Server.Implementations/Library/LibraryManager.cs',
      'MediaBrowser.Controller/Channels/Channel.cs', 'src/Jellyfin.LiveTv/Channels/ChannelManager.cs', 'Jellyfin.Api/Middleware/ExceptionMiddleware.cs',
      'Emby.Server.Implementations/Dto/DtoService.cs', 'MediaBrowser.Controller/Providers/DirectoryService.cs',
      'Emby.Server.Implementations/ScheduledTasks/Tasks/RefreshMediaLibraryTask.cs', 'Jellyfin.Api/Controllers/ScheduledTasksController.cs']);
    await cp(current.sourceRoot, referenceRoot, { recursive: true, filter: filename => !path.relative(current!.sourceRoot, filename).replaceAll('\\', '/').startsWith('log/') });
    await mkdir(path.join(referenceRoot, 'log'), { recursive: true }); await current.prepareClone(referenceRoot, port);
    report.originalSeedPreparation = await prepareNativeMediaSeed(referenceRoot, mediaRoot);
    report.recordingDirectoryPreparation = { beforeFirstNativeStartup: true, files: {} };
    assert.equal(path.basename(input.registration.filename), input.registration.filename);
    for (const name of ['main', 'movies']) {
      const directory = path.join(mediaRoot, name), filename = path.join(directory, input.registration.filename);
      const bytes = Buffer.from(input.registration.text); await mkdir(directory, { recursive: true }); await writeFile(filename, bytes, { flag: 'wx' });
      (report.recordingDirectoryPreparation.files as Record<string, { path: string; bytes: number; sha256: string; }>)[name] = { path: filename, bytes: bytes.length, sha256: sha(bytes) };
    }
    const mainPath = path.join(mediaRoot, 'main'), moviePath = path.join(mediaRoot, 'movies');
    await writeFile(path.join(referenceRoot, 'config/livetv.xml'), '<LiveTvOptions><RecordingPath>' + xml(mainPath)
      + '</RecordingPath><MovieRecordingPath>' + xml(moviePath) + '</MovieRecordingPath><SeriesRecordingPath>' + xml(mainPath)
      + '</SeriesRecordingPath><TunerHosts /></LiveTvOptions>');
    await mkdir(path.join(referenceRoot, 'data/data/livetv'), { recursive: true });
    for (const name of ['timers.json', 'seriestimers.json']) await writeFile(path.join(referenceRoot, 'data/data/livetv', name), '[]\n');
    native = current.start({ referenceRoot, outputRoot: root, label: 'native-registration', origin }); await native.ready();
    const rootResponse = await request(origin, '/Items/Root', { token: current.accessToken }); assert.equal(rootResponse.status, 200);
    const userRootId = fixtureString(rootResponse.bodyJson, 'Id'); report.userRoot = rootResponse.bodyJson;
    const deadline = Date.now() + 45000;
    while (true) {
      const listed = await request(origin, '/Library/VirtualFolders', { token: current.accessToken }); assert.equal(listed.status, 200);
      const folders = recordingFolders(listed.bodyJson);
      const locations = folders.flatMap(folder => folder.Locations);
      const tasks = await request(origin, '/ScheduledTasks', { token: current.accessToken }); assert.equal(tasks.status, 200);
      if (locations.includes(mainPath) && locations.includes(moviePath) && fixtureRows(tasks.bodyJson).every(task => task.State !== 'Running' && task.State !== 'Cancelling')) {
        report.registeredFolders = folders; report.registrationTasks = tasks.bodyJson; break;
      }
      assert.ok(Date.now() < deadline, 'Native startup must register both nonempty recording paths and finish its startup tasks.');
      await new Promise<void>(resolve => setTimeout(resolve, 100));
    }
    for (const folder of report.registeredFolders!.filter((folder) => folder.Locations.some((location) => [mainPath, moviePath].includes(location)))) {
      assert.equal((await request(origin, '/Library/VirtualFolders/LibraryOptions', { token: current.accessToken, method: 'POST',
        body: { Id: folder.ItemId, LibraryOptions: { ...folder.LibraryOptions, EnableRealtimeMonitor: false } } })).status, 204);
    }
    for (const task of fixtureArray(report.registrationTasks)) assert.equal((await request(origin, '/ScheduledTasks/' + fixtureValue(task, "Id") + '/Triggers', {
      token: current.accessToken, method: 'POST', body: [] })).status, 204);
    const disabledTasks = await request(origin, '/ScheduledTasks', { token: current.accessToken }); assert.equal(disabledTasks.status, 200);
    const tasks = fixtureRows(disabledTasks.bodyJson);
    assert.ok(tasks.length > 0 && tasks.every(task => fixtureArray(task, 'Triggers').length === 0));
    const disabledLibraries = await request(origin, '/Library/VirtualFolders', { token: current.accessToken }); assert.equal(disabledLibraries.status, 200);
    const recordingLibraries = recordingFolders(disabledLibraries.bodyJson).filter(folder => folder.Locations.some(location => [mainPath, moviePath].includes(location)));
    assert.equal(recordingLibraries.length, 2); assert.ok(recordingLibraries.every(folder => folder.LibraryOptions.EnableRealtimeMonitor === false));
    report.backgroundControls = { tasks: disabledTasks.bodyJson, libraries: recordingLibraries };
    // Recording-directory registration can request its scan before the host has
    // registered scheduled workers. Invoke the actual now-registered task and
    // require a new completed execution before relying on its physical roots.
    const scanTask = tasks.find(task => task.Key === 'RefreshLibrary');
    assert.ok(scanTask, 'The actual native RefreshLibrary task must be registered.');
    const previousScanStart = fixtureField(scanTask.LastExecutionResult, 'StartTimeUtc');
    report.registrationScan = { before: scanTask };
    assert.equal((await request(origin, '/ScheduledTasks/Running/' + scanTask.Id, { token: current.accessToken, method: 'POST' })).status, 204);
    const scanDeadline = Date.now() + 90000;
    while (true) {
      const taskResponse = await request(origin, '/ScheduledTasks/' + scanTask.Id, { token: current.accessToken }); assert.equal(taskResponse.status, 200);
      const observed = fixtureObject(taskResponse.bodyJson);
      const result = fixtureField(observed, 'LastExecutionResult');
      report.registrationScan.after = observed;
      if (observed.State === 'Idle' && result && fixtureField(result, 'StartTimeUtc') !== previousScanStart) {
        assert.equal(fixtureField(result, 'Status'), 'Completed', 'The real native recording-root scan must finish successfully.'); break;
      }
      assert.ok(Date.now() < scanDeadline, 'The real native recording-root scan must publish a new completed execution.');
      await new Promise<void>(resolve => setTimeout(resolve, 100));
    }
    const registered = await request(origin, '/LiveTv/Recordings/Folders', { token: current.accessToken });
    assert.equal(registered.status, 200);
    report.registeredFolderDtos = fixtureRows(registered.bodyJson, 'Items').map(folder => ({ ...folder, Id: fixtureString(folder, 'Id') }));
    assert.deepEqual(report.registeredFolderDtos.map(folder => idKey(folder.Id)).sort(), recordingLibraries.map(folder => idKey(folder.ItemId)).sort(),
      'The actual native recording reader must resolve both newly scanned collection folders.');
    const policies = {
      allowed: { EnableLiveTvAccess: true, EnableLiveTvManagement: false },
      restricted: { EnableLiveTvAccess: true, EnableLiveTvManagement: false, BlockedTags: ['restricted'] },
      denied: { EnableLiveTvAccess: false, EnableLiveTvManagement: false },
      admin: { IsAdministrator: true, EnableLiveTvAccess: false, EnableLiveTvManagement: false },
      manager: { EnableLiveTvAccess: true, EnableLiveTvManagement: true, EnableContentDeletion: false },
    };
    for (const [mode, policy] of Object.entries(policies)) {
      const name = 'Recordings_' + mode + '_' + randomUUID().slice(0, 8), password = randomUUID(); output.addSecret(password);
      const created = await request(origin, '/Users/New', { token: current.accessToken, method: 'POST', body: { Name: name, Password: password } });
      const createdUser = fixtureObject(created.bodyJson), id = fixtureString(createdUser, 'Id');
      assert.equal(created.status, 200); users[mode] = { ...createdUser, Id: id };
      assert.equal((await request(origin, '/Users/' + id + '/Policy', { token: current.accessToken,
        method: 'POST', body: { ...fixtureObject(createdUser, 'Policy'), ...policy } })).status, 204);
      const login = await request(origin, '/Users/AuthenticateByName', { method: 'POST', body: { Username: name, Pw: password } });
      assert.equal(login.status, 200); tokens[mode] = fixtureString(login.bodyJson, 'AccessToken'); output.addSecret(tokens[mode]);
    }
    const app = 'Recording fixture ' + randomUUID();
    assert.equal((await request(origin, '/Auth/Keys?app=' + encodeURIComponent(app), { token: current.accessToken, method: 'POST' })).status, 200);
    const keys = await request(origin, '/Auth/Keys', { token: current.accessToken }); assert.equal(keys.status, 200);
    tokens.apiKey = fixtureString(fixtureRows(keys.bodyJson, 'Items').find(key => key.AppName === app), 'AccessToken'); output.addSecret(tokens.apiKey);
    await stopNative('native-registration');
    graph = await seedRecordings(referenceRoot, mediaRoot, input, userRootId, report.registeredFolderDtos,
      report.originalSeedPreparation, report.recordingDirectoryPreparation); report.graph = graph;
    native = current.start({ referenceRoot, outputRoot: root, label: 'native-reads', origin }); await native.ready();
    assert.equal((await request(origin, '/UserFavoriteItems/' + idKey(graph.ids.movie!), { mode: 'allowed', method: 'POST' })).status, 200);
    for (const route of ['/LiveTv/Recordings', '/LiveTv/Recordings/Folders', '/LiveTv/Recordings/' + idKey(graph.ids.movie!)]) {
      assert.equal((await request(origin, route, { mode: 'allowed' })).status, 200);
    }
    report.nativeBeforeReads = await captureNative();
    report.nativeReads = await observe('native', origin, readCases());
    for (const key of ['live', 'completeChannel']) for (const mode of ['allowed', 'apiKey']) {
      const response = responseFor(report.nativeReads, 'detail saved sources ' + key, mode);
      assert.equal(response.status, 200); const dto = fixtureObject(response.bodyJson);
      const sources = fixtureRows(dto, 'MediaSources');
      assert.equal(dto.ChannelName, 'External source'); assert.equal(Object.hasOwn(dto, 'MediaSourceCount'), false);
      assert.deepEqual(sources.map(source => source.Id), key === 'live' ? ['saved-opaque', idKey(graph.ids[key]!)] : [idKey(graph.ids[key])]);
      assert.deepEqual(fixtureRows(dto, 'MediaStreams').map(stream => stream.Index), key === 'live' ? [2] : [0, 1]);
      assert.equal(sources[0].Path, key === 'live' ? 'http://saved.invalid/original.WeBm' : graph.files[key]);
      const name = 'list isInProgress=' + (key === 'live') + '&fields=MediaSources,MediaSourceCount,MediaStreams';
      const list = responseFor(report.nativeReads, name, mode);
      assert.equal(list.status, 200);
      const items = fixtureRows(list.bodyJson, 'Items');
      if (mode === 'apiKey') assert.deepEqual(items, []);
      else {
        const listed = items.find(item => item.Id === idKey(graph.ids[key])); assert.ok(listed);
        assert.equal(Object.hasOwn(listed, 'MediaSourceCount'), false, 'Native omits a single-version count even when explicitly selected.');
      }
    }
    report.nativeAfterReads = await captureNative(); assert.deepEqual(report.nativeAfterReads, report.nativeBeforeReads);
    await stopNative('native-reads'); report.nativeAfterReadShutdown = await captureNative();
    assert.deepEqual(report.nativeAfterReadShutdown, report.nativeAfterReads);
    const nativeReadLog = await readFile(path.join(root, 'native-reads-stdout.log'), 'utf8');
    const nativeErrorBlocks = nativeReadLog.split(/\r?\n(?=\[[^\]\r\n]+\] \[(?:ERR|WRN|INF|DBG)\])/u);
    report.nativeRequestDiagnostics = {
      physicalFolderNullUser: nativeErrorBlocks.filter(block => block.includes('URL GET /LiveTv/Recordings/Folders.')
        && block.includes("System.ArgumentNullException: Value cannot be null. (Parameter 'user')")
        && block.includes('LiveTvManager.GetRecordingFoldersAsync')),
      emptySourceChannel: nativeErrorBlocks.filter(block => block.includes('URL GET /LiveTv/Recordings/' + idKey(graph.ids.channel!) + '.')
        && block.includes("System.ArgumentException: Guid can't be empty (Parameter 'id')")
        && (block.includes('Channel.IsChannelVisible') || block.includes('ChannelManager.EnableMediaSourceDisplay'))),
    };
    const source = new SqliteDatabase(databaseFilename(referenceRoot), { readOnly: true, requireMigrationHistory: true });
    try {
      database = await createPostgresTestDatabase(null, 'recording_http');
      const instance = await discoverInstanceState({ instanceRoot: referenceRoot });
      report.transfer = await transferDatabase(source, database, { instanceBinding: {
        serverId: current.preparation.nativeServerId, originIdentityDigest: instance.identity.digest }, portableMountContract: portableMountContract(mediaRoot) });
    } finally { source.close(); }
    await database.close();
    native = current.start({ referenceRoot, outputRoot: root, label: 'native-deletion', origin }); await native.ready();
    report.nativeBeforeDelete = await captureNative();
    report.nativeDeletes = await observe('native', origin, deletionCases(), 'DELETE');
    report.nativeAfterDelete = await captureNative();
    assert.deepEqual(report.nativeAfterDelete.media, report.nativeBeforeDelete.media);
    assert.deepEqual(report.nativeAfterDelete.state, report.nativeBeforeDelete.state);
    await stopNative('native-deletion'); report.nativeAfterDeleteShutdown = await captureNative();
    assert.deepEqual(report.nativeAfterDeleteShutdown, report.nativeAfterDelete);
    const nativeDeleteLog = await readFile(path.join(root, 'native-deletion-stdout.log'), 'utf8');
    (report.nativeRequestDiagnostics as typeof report.nativeRequestDiagnostics & { emptyDeleteIdentity: string[] }).emptyDeleteIdentity = nativeDeleteLog.split(/\r?\n(?=\[[^\]\r\n]+\] \[(?:ERR|WRN|INF|DBG)\])/u)
      .filter(block => block.includes('URL DELETE /LiveTv/Recordings/' + '0'.repeat(32) + '.')
        && block.includes("System.ArgumentException: Guid can't be empty (Parameter 'id')") && block.includes('LibraryManager.GetItemById'));
    const storage = path.join(referenceRoot, 'recording-storage.json');
    await writeFile(storage, JSON.stringify(storageDocument(mediaRoot)));
    const networkFilename = path.join(referenceRoot, 'config/network.xml'), networkBytes = await readFile(networkFilename);
    report.nodeNetworkInput = { bytes: networkBytes.length, sha256: sha(networkBytes), base64: networkBytes.toString('base64'),
      scope: 'Native deletion is stopped; reuse the current private copy network.xml and its reserved port.' };
    application = await startProductionInstance({ environment: { ...process.env, MEDIAMANAGER_INSTANCE: referenceRoot,
      MEDIAMANAGER_POSTGRES: process.env.MEDIAMANAGER_TEST_POSTGRES, MEDIAMANAGER_POSTGRES_SCHEMA: database.schemaName,
      MEDIAMANAGER_STORAGE: storage },
    onError: error => report.runtimeErrors.push({ type: typeof error, name: failureProperty(error, 'name'), failure: errorObservation(error),
      message: typeof error === 'string' ? error : failureProperty(error, 'message') ?? String(error), status: failureProperty(error, 'status') ?? failureProperty(error, 'statusCode'),
      nativeException: failureProperty(error, 'nativeException'), parameterName: fixtureField(error, "parameterName"), stack: failureProperty(error, 'stack'),
      value: inspect(error, { depth: 8, maxArrayLength: 128, getters: false }),
      observedAt: new Error('Production runtime diagnostic observed.').stack }) });
    const closeStore = application.store.close.bind(application.store);
    application.store.close = async () => { report.nodeBeforeStoreClose = await captureNode(); return closeStore(); };
    const listener = application.networkHost.listeners.find((entry) => entry.scheme === 'http');
    assert.equal(listener!.port, port); assert.deepEqual(await readFile(networkFilename), networkBytes);
    const nodeOrigin = `http://127.0.0.1:${listener!.port}`; report.nodePort = listener!.port;
    report.nodeBeforeReads = await captureNode();
    assert.deepEqual(report.nodeBeforeReads, report.nativeBeforeReads, 'Production must start from the same complete migrated media graph, user data and source bytes.');
    report.nodeReads = await observe('node', nodeOrigin, readCases()); compare('reads', report.nodeReads, report.nativeReads);
    report.nodeAfterReads = await captureNode(); assert.deepEqual(report.nodeAfterReads, report.nodeBeforeReads);
    report.nodeDeletes = await observe('node', nodeOrigin, deletionCases(), 'DELETE'); compare('deletion', report.nodeDeletes, report.nativeDeletes);
    report.nodeAfterDelete = await captureNode();
    assert.deepEqual(report.nodeAfterDelete.media, report.nodeBeforeReads.media);
    assert.deepEqual(report.nodeAfterDelete.state, report.nodeBeforeReads.state);
    report.nativeDeletionChanges = delta(report.nativeBeforeDelete.database, report.nativeAfterDelete.database);
    report.nodeDeletionChanges = delta(report.nodeBeforeReads.database, report.nodeAfterDelete.database);
    assert.deepEqual(report.nodeDeletionChanges, report.nativeDeletionChanges, 'Native and Node delete the same item/relation/user-data rows while preserving all media bytes.');
    assert.equal(responseFor(report.nativeDeletes, 'management retains media despite disabled content deletion', 'manager').status, 204);
    assert.equal(responseFor(report.nativeDeletes, 'repeated delete', 'manager').status, 404);
    assert.equal(report.nativeDeletionChanges.BaseItems.removed.length, 1);
    assert.ok(JSON.parse((report.nativeDeletionChanges.BaseItems.removed[0] as string)).Id.replaceAll('-', '').toLowerCase() === idKey(graph.ids.delete!));
    const list = responseFor(report.nativeReads, 'authorization /LiveTv/Recordings', 'allowed').bodyJson;
    const listed = fixtureRows(list, 'Items');
    assert.ok(listed.some(item => item.Id === idKey(graph.ids.movie!)) && listed.some(item => item.Id === idKey(graph.ids.episode!)));
    assert.ok(!listed.some(item => [graph.ids.virtual, graph.ids.outside].some(id => item.Id === idKey(id))));
    const progress = responseFor(report.nativeReads, 'list isInProgress=true&limit=1', 'allowed').bodyJson;
    assert.deepEqual(fixtureRows(progress, 'Items').map(item => item.Id), [idKey(graph.ids.live!)]);
    assert.equal(fixtureField(progress, 'TotalRecordCount'), 1);
    const listeners = application.networkHost.listeners;
    await application.close(); assert.ok(listeners.every((listener) => !listener.server.listening)); application = undefined;
    assert.deepEqual(report.nodeBeforeStoreClose, report.nodeAfterDelete, 'Shutdown must preserve the final recorded database, permissions, preferences and source bytes.');
    for (const listener of listeners.filter((entry) => entry.bound)) assert.equal(await portAvailable(listener.port), true);
    report.cleanup.push({ name: 'production-runtime', closed: true, listenerReleased: true,
      listeners: listeners.map(({ scheme, address, port, server }) => ({ scheme, address, port, listening: server.listening })) });
    assert.deepEqual(report.differences, []);
  } catch (error) { failures.push(error); report.failure = errorObservation(error); report.failureRaw = inspect(error, { depth: null }); }
  finally {
    try { await stopNative('native-finally'); } catch (error) { failures.push(error); report.cleanup.push({ name: 'native', error: errorObservation(error), raw: inspect(error, { depth: null }) }); }
    if (application) try {
      const listeners = application.networkHost.listeners;
      await application.close(); assert.ok(listeners.every((listener) => !listener.server.listening));
      for (const listener of listeners.filter((entry) => entry.bound)) assert.equal(await portAvailable(listener.port), true);
      report.cleanup.push({ name: 'production-runtime-finally', closed: true, listenerReleased: true });
    }
    catch (error) { failures.push(error); report.cleanup.push({ name: 'production-runtime', error: errorObservation(error), raw: inspect(error, { depth: null }) }); }
    try { await dropPostgresTestDatabase(database); report.cleanup.push({ name: 'postgres-schema', removed: true }); }
    catch (error) { failures.push(error); report.cleanup.push({ name: 'postgres-schema', error: errorObservation(error), raw: inspect(error, { depth: null }) }); }
    if (current) try { await current.finish(); report.cleanup.push({ name: 'protected-inputs', unchanged: true }); }
    catch (error) { failures.push(error); report.inputVerificationFailure = errorObservation(error); }
    report.failures = failures.map(error => ({ value: errorObservation(error), raw: inspect(error, { depth: null }) }));
    report.passed = failures.length === 0; report.phaseAcceptance = false; report.releaseAcceptance = false;
    report.boundary = 'Actual designated native HTTP, stopped native registration/SQLite seed, real database transfer and production PostgreSQL entry with mapped local media. No recording execution, tuner/listing execution, plugin channel provider, pixel delivery or complete Live TV release acceptance.';
    await writeFile(path.join(root, 'report.json'), filterEvidenceJson(report)); await output.publishAndClose();
  }
  if (failures.length) throw output.publicError(failures.length === 1 && failures[0] instanceof Error ? failures[0]
    : new AggregateError(failures, 'Recordings HTTP and cleanup failed.', { cause: failures[0] }));
});
