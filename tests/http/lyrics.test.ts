import { requireFixture, fixtureField, fixtureRows, fixtureValue } from '../helpers/required-fixture.ts';



import type { BinaryLike } from 'node:crypto';
import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { LyricService } from '../../src/lyrics/service.js';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { nativeGuid } from '../../src/users/native.js';
import { idKey, MIN_DATE } from '../../src/library/records.js';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { filterEvidenceJson } from '../../tools/compat/filter-reference-output.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { acquireTestResource } from '../helpers/test-resource-lease.ts';
import { createTestRuntime } from '../helpers/runtime.ts';
import { projectProblemTrace } from '../helpers/http-body-projection.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';
import { lyricInput } from './fixtures/lyrics-current/input.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const enabled = process.env.MEDIAMANAGER_JELLYFIN_DLL && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && postgresTestConnectionString;
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const errorValue = (value: unknown): unknown => {
  if (value == null || !['object', 'function'].includes(typeof value)) return value;
  const fields = Object.fromEntries(['name', 'message', 'code', 'status', 'statusCode', 'stack'].map(key => [key, fixtureField(value, key)]));
  return { ...fields, ...(Object.hasOwn(Object(value), 'cause') ? { cause: errorValue(fixtureField(value, 'cause')) } : {}),
    ...(value instanceof AggregateError ? { errors: value.errors.map(errorValue) } : {}) };
};
function wire(response: { name: unknown; status: number; contentType: null | string; body: string }) {
  let json: ReturnType<typeof parseLosslessJson> | ReturnType<typeof projectProblemTrace>;
  try { json = parseLosslessJson(response.body); } catch { }
  json = projectProblemTrace(json, response.status);
  return { status: response.status, contentType: response.contentType?.trim() ?? null,
    ...(json === undefined ? { body: response.body } : { json }) };
}

async function lyricSource<Value>(files: Value) {
  // recordOracle owns a synchronous child process. Its real HTTP input must
  // keep serving while this test's JavaScript event loop waits for that child.
  const worker = new Worker(new URL('./fixtures/lyrics-current/source-worker.mts', import.meta.url), { workerData: files });
  const exited = new Promise<void>((resolve, reject) => {
    worker.once('error', reject);
    worker.once('exit', code => code === 0 ? resolve() : reject(new Error('Lyric source worker exited with code ' + code)));
  });
  void exited.catch(() => {});
  const stoppedEarly = () => exited.then(() => { throw new Error('Lyric source exited before returning its response.'); });
  try {
    const [ready] = await Promise.race([once(worker, 'message'), stoppedEarly()]);
    assert.equal(ready.type, 'ready');
  } catch (error) { await worker.terminate(); throw error; }
  const source = { requests: [], async close() {
    const closed = once(worker, 'message'); worker.postMessage('close');
    const [message] = await Promise.race([closed, stoppedEarly()]);
    assert.equal(message.type, 'closed'); source.requests = message.requests;
    await exited;
  } };
  return source;
}

test('Lyrics GET matches actual Native parsing/stream selection through Local and HTTP storage, PostgreSQL and cold HTTP consumers', {
  skip: !enabled, timeout: 600000,
}, async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'mediamanager-lyrics-'))), mediaRoot = path.join(root, 'lyrics');
  const output = path.join(validationOutputRoot(), 'lyrics-' + randomUUID()); await mkdir(output, { recursive: true });
  const initialReport = { scope: { actualNativeMvcManagerParsersMediaStreamRepository: true, actualNodeRuntimeHttp: true,
    actualPostgres: true, actualLocalVfs: true, actualHttpStorage: true,
    controlled: ['Native authentication principal and library visibility lookup', 'Native virtual-path application roots', 'private original source files and proxy response headers'],
    excluded: ['full Native host authentication', 'lyric upload/delete/refresh', 'remote lyric providers', 'media execution', 'release acceptance'] },
    sourceRequests: [], cases: [] as Array<{ phase: string; sample: unknown; expected: unknown; actual: { name: unknown; status: number; contentType: string | null; body: string; } }>, differences: [] as Array<{ phase: string; sample: unknown; expected: ReturnType<typeof wire>; actual: ReturnType<typeof wire>; error: ReturnType<typeof errorValue> }>, diagnostics: [] as Array<{ route: unknown; phase: unknown; error: ReturnType<typeof errorValue> }>, faults: [] as Array<{ scope: string; error: ReturnType<typeof errorValue> } | { scope: string; error: ReturnType<typeof errorValue>; openAbortedTransaction: boolean }>, cleanup: [] as Array<{ label: string | (() => unknown); closed: boolean; } | { label: string | (() => unknown); error: ReturnType<typeof errorValue> }>, releaseAcceptance: false };
  const report: typeof initialReport & {
    sourceBindings?: Array<{ path: string; sha256: string; }>;
    originalSources?: unknown;
    oracle?: unknown;
    native?: unknown;
    failure?: ReturnType<typeof errorValue>;
  } = initialReport;
  const secrets = new Set([postgresTestConnectionString].filter(value => value !== undefined));
  let current: Awaited<ReturnType<typeof currentNativeReference>>, database: PostgresDatabase | undefined, runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined, source: Awaited<ReturnType<typeof lyricSource>>, resource: Awaited<ReturnType<typeof acquireTestResource>>, failed = false, primary;
  const programDataPath = path.join(root, 'program'), configurationDirectoryPath = path.join(root, 'config'), storageConfiguration = path.join(root, 'storage.json'),
    serverId = randomUUID().replaceAll('-', '');
  const start = async () => {
    runtime = await createTestRuntime(testDouble<NonNullable<Parameters<typeof createTestRuntime>[0]>>({ database, programDataPath, configurationDirectoryPath, storageConfiguration, serverId,
      configuration: { IsStartupWizardCompleted: true, UICulture: 'en-US', EnableCaseSensitiveItemIds: true },
      onError: (error: AggregateError, context: { request?: { url?: unknown } }) => report.diagnostics.push({ route: context?.request?.url, phase: fixtureField(context, "phase"), error: errorValue(error) }) }));
  };
  const closeRuntime = async () => {
    const owned = runtime; runtime = undefined; if (!owned) return;
    const listeners = owned.networkHost.listeners; await owned.close(); assert.ok(listeners.every((value) => !value.server.listening));
  };
  try {
    current = await currentNativeReference();
    report.sourceBindings = await current.sourceBindings(['Jellyfin.Api/Controllers/LyricsController.cs', 'MediaBrowser.Providers/Lyric/LyricManager.cs',
      'MediaBrowser.Providers/Lyric/LrcLyricParser.cs', 'MediaBrowser.Providers/Lyric/TxtLyricParser.cs', 'Directory.Packages.props',
      'MediaBrowser.Controller/IO/LocalMediaProxy.cs', 'Jellyfin.Server.Implementations/Item/MediaStreamRepository.cs',
      'Emby.Server.Implementations/ApplicationHost.cs',
      'Emby.Server.Implementations/Library/MediaSourceManager.cs', 'MediaBrowser.Model/Lyrics/LyricLine.cs', 'MediaBrowser.Model/Lyrics/LyricLineCue.cs',
      'Jellyfin.Api/Auth/DefaultAuthorizationPolicy/DefaultAuthorizationHandler.cs', 'Jellyfin.Api/Middleware/ExceptionMiddleware.cs']);
    await mkdir(mediaRoot); const metadataPath = path.join(programDataPath, 'metadata'), input = lyricInput(mediaRoot, { metadataPath });
    for (const file of input.files) {
      await mkdir(path.dirname((file.filename as string)), { recursive: true });
      await writeFile((file.filename as Parameters<typeof writeFile>[0]), Buffer.from(file.base64, 'base64'), { flag: 'wx', mode: 0o600 });
    }
    report.originalSources = input.files.map(file => ({ name: file.name, filename: file.filename, identity: file.identity, sha256: hash(Buffer.from(file.base64, 'base64')),
      proxyContentType: (fixtureValue(file, "contentType") as string | null | undefined) ?? 'text/plain', sourceStatus: (fixtureValue(file, "sourceStatus") as number | null | undefined) ?? 200 }));
    database = await createPostgresTestDatabase(null, 'lyrics_http'); await start();
    const definition = runtime!.storage.configuration();
    definition.instances.push({ id: 'lyrics-local', type: 'local', config: { root: mediaRoot, writable: false } }, { id: 'lyrics-http', type: 'http', config: {} });
    await runtime!.storage.configure(definition);
    await runtime!.storage.bindPath({ identityRoot: mediaRoot, instanceId: 'lyrics-local', purpose: 'library', style: process.platform === 'win32' ? 'windows' : 'posix',
      caseSensitive: process.platform !== 'win32', capabilities: {}, returnAccess: 'Read the private original lyric files without changing their database identities.' });
    await runtime!.storage.bindPath({ identityRoot: 'http://127.0.0.1:5244/lyrics', instanceId: 'lyrics-http', purpose: 'library', style: 'uri',
      caseSensitive: true, capabilities: {}, returnAccess: 'Retain the original HTTP lyric identity and response charset.' });
    const password = randomUUID(); secrets.add(password); const users: Partial<Record<string, import('../../src/users/user-contracts.js').UserSnapshot>> = {}, tokens: Partial<Record<string, string>> = {};
    for (const [identity, administrator] of [['admin', true], ['regular', false]] satisfies [unknown, unknown][]) {
      const created = await runtime!.users.createUser({ Name: 'Lyrics ' + identity, Password: password });
      const user = requireFixture(await runtime!.users.getUser(created.Id), 'persisted test user');
      await runtime!.users.updatePolicy(user.Id, { ...user.Policy, IsAdministrator: administrator, EnableAllFolders: true,
        EnableLyricManagement: false, BlockedTags: administrator ? [] : ['lyrics-hidden'] });
      users[identity] = requireFixture(await runtime!.users.getUser(user.Id), 'persisted test user');
      const login = await runtime!.authentication.login({ Username: users[identity].Username, Pw: password }, {
        Client: 'Lyrics HTTP consumer', Device: 'Private', DeviceId: 'lyrics-' + identity, Version: '1',
      }, { remoteEndPoint: '127.0.0.1' });
      tokens[identity] = login.AccessToken; secrets.add(login.AccessToken);
    }
    tokens.apiKey = (await runtime!.apiKeys.create('Lyrics HTTP consumer')).AccessToken; secrets.add(tokens.apiKey);
    const itemRows = (input.items).map((item) => postgresTestRow('BaseItems', { Id: nativeGuid(item.id),
      Type: fixtureValue(item, "type") === 'Audio' ? 'MediaBrowser.Controller.Entities.Audio.Audio' : 'MediaBrowser.Controller.Entities.' + item.type,
      Name: item.name, CleanName: item.name, SortName: item.name, MediaType: fixtureValue(item, "type") === 'Book' ? 'Book' : 'Audio', IsFolder: false,
      Path: path.join(mediaRoot, 'unused.mp3'), PresentationUniqueKey: item.id, DateCreated: MIN_DATE, DateModified: MIN_DATE,
      DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE, Tags: fixtureValue(item, "hidden") ? 'lyrics-hidden' : null, Data: '{}' }));
    const streamRows = (input.items as Array<{ streams: { index: unknown; type: unknown; path: unknown; isDefault: boolean; language: unknown; }[]; id: unknown; }>).flatMap((item: { streams: { index: unknown; type: unknown; path: unknown; isDefault: boolean; language: unknown; }[]; id: unknown; }) => item.streams.map((stream) => postgresTestRow('MediaStreamInfos', {
      ItemId: nativeGuid(item.id), StreamIndex: stream.index, StreamType: stream.type, Path: stream.path,
      IsExternal: true, IsDefault: stream.isDefault ?? false, Language: stream.language ?? null,
    })));
    // Insert in reverse order so a successful public result depends on the
    // repository's StreamIndex ordering, rather than physical insertion order.
    for (const row of itemRows) await database.insert('BaseItems', row);
    for (const row of [...streamRows].reverse()) await database.insert('MediaStreamInfos', row);
    const tagId = nativeGuid(randomUUID()); await database.insert('ItemValues', { ItemValueId: tagId, Type: 4, Value: 'lyrics-hidden', CleanValue: 'lyrics-hidden' });
    for (const item of (input.items as Array<{ hidden: unknown; }>).filter((item: { hidden: unknown; }) => item.hidden)) await database.insert('ItemValuesMap', { ItemId: nativeGuid(fixtureValue(item, "id")), ItemValueId: tagId });
    Object.assign(input, { userId: idKey(users.admin!.Id), readerId: idKey(users.regular!.Id), mediaRoot, metadataPath, dataPath: path.join(programDataPath, 'data'),
      databaseRows: [{ name: 'BaseItems', rows: itemRows }, { name: 'MediaStreamInfos', rows: [...streamRows].reverse() }] });
    const inputFile = path.join(output, 'input.json'), inputBytes = Buffer.from(requireFixture(stringifyNativeJson(input), 'lyrics comparison input')); await writeFile(inputFile, inputBytes);
    resource = await acquireTestResource('native-media-5244', { signal: t.signal });
    source = await lyricSource(input.files);
    const receipt = await recordOracle({ project: 'tests/http/fixtures/lyrics-current/Oracle.csproj', output: path.join(output, 'native'),
      environment: current.environment, args: [inputFile, '{output}/native.json', path.join(output, 'native-data'), current.sourceDatabase] });
    report.oracle = receipt; assert.equal(receipt.passed, true);
    const native = parseLosslessJson(await readFile(path.join(output, 'native', 'native.json'), 'utf8')); report.native = native;
    assert.equal((native! as Record<string, unknown>).inputSha256, hash(inputBytes)); assert.equal((native! as Record<string, unknown>).before, (native! as Record<string, unknown>).after);
    for (const flag of ['actualMvc', 'actualController', 'actualManager', 'actualParsers', 'actualMediaStreamRepository', 'actualEfSqlite', 'hostStopped', 'hostDisposed']) assert.equal(fixtureValue(native, flag), true);
    for (const assembly of (fixtureValue(native!, "assemblies") as unknown[])) assert.equal(hash(await readFile((fixtureValue(assembly, "filename") as Parameters<typeof readFile>[0]))), fixtureValue(assembly, "sha256"));
    const readRows = () => database!.rows('MediaStreamInfos', { whereIn: { ItemId: itemRows.map(row => row.Id) } });
    const before = stringifyNativeJson(await readRows());
    const request = async (sample: ReturnType<typeof lyricInput>['cases'][number]) => {
      const origin = 'http://127.0.0.1:' + runtime!.networkHost.listeners.find((value) => value.scheme === 'http')!.port,
        identity = sample.identity ?? 'admin', token = identity === 'anonymous' ? null : identity === 'invalid' ? 'invalid-lyrics-token' : tokens[identity];
      const response = await fetch(origin + sample.path + (sample.suffix ?? ''), { method: sample.method ?? 'GET',
        headers: { Accept: sample.accept ?? 'application/json', ...(token ? { Authorization: `MediaBrowser Token="${token}"` } : {}) },
        signal: AbortSignal.any([t.signal, AbortSignal.timeout(30000)]) });
      return { name: sample.name, status: response.status, contentType: response.headers.get('content-type'), body: await response.text() };
    };
    const compare = async (phase: string) => {
      for (const [index, sample] of input.cases.entries()) {
        const expected = (fixtureValue(native!, "results") as ArrayLike<unknown>)[index]; assert.equal(fixtureValue(expected, "name"), fixtureValue(sample, 'name')); assert.equal(fixtureValue(expected, "status"), fixtureValue(sample, 'status'), (((sample)).name as string | Error | undefined));
        const actual = await request(sample); report.cases.push({ phase, sample, expected, actual });
        let control = expected;
        if (sample.name === 'null lyric path fails before fallback') {
          // Native fails at the null descriptor. The server skips that descriptor,
          // so its entire response must match Native reading the same subsequent LRC.
          assert.equal(fixtureValue(expected, 'status'), 500);
          control = fixtureRows(native, 'results').find(row => row.name === 'sorted lines and ignored metadata');
          assert.equal(fixtureValue(control, 'status'), 200);
        }
        const reference = wire(control as Parameters<typeof wire>[0]);
        try { assert.deepEqual(wire(actual), reference, phase + ': ' + sample.name); }
        catch (error) { report.differences.push({ phase, sample: sample.name, expected: reference, actual: wire(actual), error: errorValue((error as AggregateError)) }); }
      }
      assert.equal(stringifyNativeJson(await readRows()), before, 'GET does not change stored lyric streams.');
    };
    await compare('warm');
    const schema = database.schemaName; await closeRuntime();
    database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema }); await start();
    await compare('cold'); assert.deepEqual(report.differences, []);

    const baseline = wire(await request(input.cases[0]));
    for (const reason of [false, Object.assign(new Error('Consumer rejected the actual lyric bytes.'), { code: 'lyric-consumer', status: 409, statusCode: 409 })]) {
      const cleanup = new Error('Injected close failure after the real Local handle closed.');
      const vfs = { openRead: async (...args: Parameters<import('../../src/storage/vfs.js').VirtualFileSystem['openRead']>) => {
        assert.equal(await runtime!.store.run((session) => session.inTransaction), false);
        const handle = await runtime!.storage.vfs.openRead(...args);
        return { ...handle, stream: (async function* () {
          assert.ok(Symbol.asyncIterator in handle.stream, 'The Local lyric reader owns an asynchronous stream.');
          const iterator = handle.stream[Symbol.asyncIterator]();
          try { await iterator.next(); throw reason; } finally { await iterator.return?.(); }
        })(), close: async () => { await handle.close(); throw cleanup; } };
      } };
      const service = new LyricService({ store: runtime!.store, library: runtime!.library, vfs: testDouble<import('../../src/storage/vfs.js').VirtualFileSystem>(vfs), identityMap: runtime!.storage.identityMap });
      let rejected = false;
      try { await service.read((fixtureValue(input, "items", 0, "id") as string), { user: users.admin }); }
      catch (error) {
        rejected = true; assert.ok(error instanceof AggregateError); assert.deepEqual(error.cause, reason); assert.deepEqual(error.errors, [reason, cleanup]);
        if (reason !== false) for (const key of ['code', 'status', 'statusCode']) assert.equal(fixtureValue(error, key), fixtureValue(reason, key));
        report.faults.push({ scope: 'Node-only injected consumer/close failure over actual Local/VFS and PostgreSQL', error: errorValue(error) });
      }
      assert.equal(rejected, true); assert.deepEqual(wire(await request(input.cases[0])), baseline, 'The same HTTP consumer recovers after actual read/close cleanup.');
    }
    let inject = true, backend: number | undefined, sqlError;
    database.queryHook = async function (...args) {
      if (inject && typeof args[0] !== 'string' && args[0]?.text?.startsWith('/* lyric-read-path-page */')) {
        inject = false; backend = Number((await this.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
        try { return await this.query('SELECT * FROM pg_catalog.mediamanager_missing_lyric_relation'); }
        catch (error) { sqlError = error; throw error; }
      }
      return this.query(...args);
    };
    const failedRead = await request(input.cases[0]); database.queryHook = undefined;
    assert.equal(failedRead.status, 500); assert.equal(sqlError!.code, '42P01');
    const active = await database.client.query("SELECT pid FROM pg_catalog.pg_stat_activity WHERE pid=$1 AND state='idle in transaction (aborted)'", [backend]);
    assert.deepEqual(active.rows, []);
    report.faults.push({ scope: 'Node-only actual PostgreSQL page read failure', error: errorValue(sqlError!), openAbortedTransaction: active.rows.length > 0 });
    assert.deepEqual(wire(await request(input.cases[0])), baseline);
    for (const file of input.files) assert.equal(hash(await readFile((file.filename as Parameters<typeof readFile>[0]))), hash(Buffer.from(file.base64, 'base64')));
    assert.equal(stringifyNativeJson(await readRows()), before);
  } catch (error) { failed = true; primary = error; report.failure = errorValue((error as AggregateError)); }
  if (database) database.queryHook = undefined;
  const cleanupErrors = [];
  for (const [label, close] of [['runtime', closeRuntime], ['postgres', () => dropPostgresTestDatabase(database)],
    ['lyric-source', async () => { await source?.close(); report.sourceRequests = source?.requests ?? []; }],
    ['5244-lease', () => resource?.release()], ['reference', () => current?.finish()], ['private-files', async () => {
      assert.equal(path.dirname(root), await realpath(tmpdir())); assert.ok(path.basename(root).startsWith('mediamanager-lyrics-')); await rm(root, { recursive: true, force: true });
    }]] satisfies [unknown, unknown][]) {
    try { await close(); report.cleanup.push({ label, closed: true }); }
    catch (error) { cleanupErrors.push(error); report.cleanup.push({ label, error: errorValue((error as AggregateError)) }); }
  }
  try { await writeFile(path.join(output, 'report.json'), filterEvidenceJson(report, secrets)); }
  catch (error) { cleanupErrors.push(error); }
  if (cleanupErrors.length) throw new AggregateError(failed ? [primary, ...cleanupErrors] : cleanupErrors, 'Lyric differential cleanup failed.', failed ? { cause: primary } : undefined);
  if (failed) throw primary;
});
