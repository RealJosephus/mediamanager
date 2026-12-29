import { fixtureNumber, fixtureObject, fixtureRows, fixtureString, fixtureValue, fixtureField, requireFixture } from '../helpers/required-fixture.ts';

import type { PostgresQueryArguments, PostgresRuntimeTables } from '../../src/database/postgres-contracts.js';

import type { BinaryLike } from 'node:crypto';
import { observationVariants } from '../helpers/observation-variants.ts';
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';


import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { BinaryResult } from '../../src/http/binary-result.js';
import type { RouteContext, RouteHandler } from '../../src/http/route-contracts.js';
import type { SegmentLibrary } from '../../src/library/media-segment-service.js';
import { registerMediaSegmentRoutes } from '../../src/http/media-segment-routes.js';
import { embyItemDetail } from '../../src/http/emby-dto.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { AuthenticationService } from '../../src/users/authentication-service.js';
import { nativeGuid } from '../../src/users/native.js';
import { idKey } from '../../src/library/records.js';
import { defaultLibraryOptions } from '../../src/library/options.js';
import { MediaSegmentService, mediaSegmentProviderId } from '../../src/library/media-segment-service.js';
import { stringifyNativeJson, parseLosslessJson } from '../../src/core/json.js';
import { createSqliteTarget, databaseDigest, getNativeEnvelope, transferDatabase } from '../../src/migration/database-transfer.js';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { compileOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { createTestApplication, fixtureAuthentication } from '../helpers/application.ts';
import { projectProblemTrace } from '../helpers/http-body-projection.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { makeInput, itemId, hiddenId, userId, readerId } from './fixtures/media-segments-current/input.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const enabled = process.env.MEDIAMANAGER_JELLYFIN_DLL && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && process.env.MEDIAMANAGER_TEST_POSTGRES;
const sha = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
const errorRecord = (error: unknown): Record<string, unknown> => {
  const errorFields = error as Record<string, unknown>;
  return ({ name: errorFields?.name, message: errorFields?.message, stack: error instanceof Error ? errorFields.stack : undefined, code: errorFields?.code, status: errorFields?.status,
  cause: errorFields?.cause === undefined ? null : errorRecord(errorFields.cause), errors: error instanceof AggregateError ? error.errors.map(errorRecord) : null });
};
function wire(response: { name: unknown; status: number; contentType: null | string; body: string }) {
  let json: ReturnType<typeof parseLosslessJson> | ReturnType<typeof projectProblemTrace>;
  try { json = parseLosslessJson(response.body); } catch { }
  json = projectProblemTrace(json, response.status);
  return { status: response.status, contentType: response.contentType?.trim() ?? null,
    ...(json === undefined ? { body: response.body } : { json }) };
}

type SegmentRequest = Pick<Partial<ReturnType<typeof makeInput>['cases'][number]>, 'providers' | 'disabled'> &
  { path: string; method?: string; accept?: string; identity?: string; name?: string };
type SegmentFixture = { sample: Omit<SegmentRequest, 'path'> };

async function application(database: PostgresDatabase, capture: SegmentFixture, diagnostics: Record<string, unknown>[]) {
  const store = new DomainStore<PostgresDatabase>(database), admin = { Id: userId, Policy: { IsAdministrator: true }, AccessSchedules: [] },
    reader = { Id: readerId, Policy: { IsAdministrator: false }, AccessSchedules: [] };
  const users = { getUser: async (id: unknown) => idKey(id) === readerId ? reader : admin };
  const authentication = new AuthenticationService({ store, users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>["users"]>>(users), serverId: 'media-segments', isLocalNetwork: () => true });
  authentication.authenticate = async (request) => {
    const identity = fixtureField(request.headers, 'x-identity') ?? 'admin', user = identity === 'regular' ? reader : admin;
    return fixtureAuthentication(authentication, request, { IsAuthenticated: identity !== 'anonymous', IsApiKey: identity === 'apiKey', IsAdministrator: identity !== 'regular' && identity !== 'anonymous',
      UserId: identity === 'apiKey' ? '0'.repeat(32) : user.Id, User: identity === 'apiKey' || identity === 'anonymous' ? null : user });
  };
  const options = defaultLibraryOptions(), libraryOptions = new Map([['folder', options]]);
  // Library lookup/options are controlled on both sides; keep the actual controller identity.
  const library: SegmentLibrary = {
    options: { libraryOptions },
    async getCollectionFolders() { return []; },
    async withItemRecord(id, { user }, operation) {
      if (![itemId, hiddenId].includes(idKey(id)) || idKey(id) === hiddenId && user?.Id === readerId) {
        throw Object.assign(new Error('Item not found.'), { status: 404 });
      }
      const item = { Id: nativeGuid(id), Type: 'CollectionFolder', Path: null };
      const disabled = capture.sample.disabled;
      libraryOptions.set(idKey(id), { ...options, DisabledMediaSegmentProviders: disabled === undefined ? [] : disabled });
      return operation(item);
    }
  };
  const segments = new MediaSegmentService({ store, library,
    providers: () => (capture.sample.providers ?? ['Control Primary', 'Secondary']).map(name => ({ name })) });
  const app = await createTestApplication({ store, library, mediaSegments: segments, configuration: { IsStartupWizardCompleted: true }, authentication, users,
    onError: error => diagnostics.push(errorRecord(error)) });
  await new Promise<void>((resolve, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', () => { app.server.off('error', reject); resolve(); }); });
  return { ...app, store, segments, async request(sample: SegmentRequest) {
    capture.sample = sample;
    const response = await fetch('http://127.0.0.1:' + listeningPort(app.server) + sample.path, { method: sample.method ?? 'GET',
      headers: { Accept: sample.accept ?? 'application/json', 'X-Identity': sample.identity ?? 'admin' }, signal: AbortSignal.timeout(30000) });
    return { name: sample.name, status: response.status, contentType: response.headers.get('content-type'), body: await response.text() };
  }, async close() {
    app.beginClose(); await app.drainRequests(); await app.webSockets?.close();
    await new Promise<void>((resolve, reject) => app.server.close(error => error ? reject(error) : resolve())); await store.close();
  } };
}

test('default segment reader validates the ID and reports a missing item before looking up its collection', async () => {
  let handler: RouteHandler | undefined;
  const library = { options: {}, withItemRecord() { throw Object.assign(new Error('Missing item'), { status: 404 }); } };
  registerMediaSegmentRoutes((_method: string, _route: string | readonly string[], action: unknown) => { handler = action as RouteHandler; },
    { library, store: { run: async operation => operation(testDouble<PostgresDatabase>({})) } });
  for (const [id, status] of [['0'.repeat(32), 400], [itemId, 404]] satisfies [unknown, unknown][]) {
    const request = Object.assign(new PassThrough(), { headers: {} }), response = new PassThrough();
    try {
      const result = requireFixture(handler, 'media segment route')(testDouble<RouteContext>({
        queryInput: { itemId: id }, auth: {}, signal: new AbortController().signal
      }));
      assert.ok(result instanceof BinaryResult);
      await assert.rejects(result.send(testDouble<Parameters<BinaryResult['send']>[0]>(request),
        testDouble<Parameters<BinaryResult['send']>[1]>(response)), error => failureProperty(error, 'status') === status);
    } finally { request.destroy(); response.destroy(); }
  }
});

test('MediaSegments uses actual MVC and Native EF rows with bounded PG HTTP delivery and insertion-order exchange', {
  skip: !enabled, timeout: 600000,
}, async () => {
  const output = path.join(validationOutputRoot(), 'media-segments-' + randomUUID()); await mkdir(output, { recursive: true });
  const input = makeInput(), inputBytes = Buffer.from(JSON.stringify(input)), inputFile = path.join(output, 'input.json'); await writeFile(inputFile, inputBytes);
  const initialReport = { scope: { actualMvcControllerManagerEf: true, actualPostgresHttp: true,
    controlled: ['authentication principal', 'library lookup and visibility boundary', 'library options', 'enabled read-provider names'],
    excluded: ['provider generation/analysis', 'full Native host authentication', 'production media-segment-provider installation', 'release acceptance'] },
    captures: [] as { label: string; receipt: unknown; native: unknown }[], cases: [] as Array<{ label: string; sample: unknown; actual: { body: string; }; expected: unknown }>, differences: [] as Array<{ label: string; sample: string; actual: ReturnType<typeof wire>; expected: ReturnType<typeof wire>; error: ReturnType<typeof errorRecord> }>, diagnostics: [], cleanup: [] as Array<{ label: string | (() => unknown); closed: boolean; } | { label: string | (() => unknown); error: ReturnType<typeof errorRecord> }>, phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    sourceBindings?: Array<{ path: string; sha256: string; }>;
    instanceBinding?: { serverId: unknown; originIdentityDigest: ReturnType<typeof sha> };
    import?: Awaited<ReturnType<typeof transferDatabase>>;
    export?: Awaited<ReturnType<typeof transferDatabase>>;
    reimport?: Awaited<ReturnType<typeof transferDatabase>>;
    completeReadExchangeVerified?: boolean;
    failure?: ReturnType<typeof errorRecord>;
  } = initialReport;
  let current: Awaited<ReturnType<typeof currentNativeReference>>, database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, fresh: Awaited<ReturnType<typeof createPostgresTestDatabase>>, app: Awaited<ReturnType<typeof application>>, source: InstanceType<typeof SqliteDatabase> | undefined, target: Awaited<ReturnType<typeof createSqliteTarget>> | undefined, failed = false, primary;
  const capture = { sample: {} };
  try {
    current = await currentNativeReference();
    report.sourceBindings = await current.sourceBindings(['Jellyfin.Api/Controllers/MediaSegmentsController.cs',
      'Jellyfin.Server.Implementations/MediaSegments/MediaSegmentManager.cs', 'MediaBrowser.Model/MediaSegments/MediaSegmentDto.cs',
      'MediaBrowser.Model/Querying/QueryResult.cs', 'src/Jellyfin.Database/Jellyfin.Database.Implementations/Enums/MediaSegmentType.cs',
      'src/Jellyfin.Extensions/Json/Converters/JsonGuidConverter.cs', 'Emby.Server.Implementations/Library/LibraryManager.cs',
      'Jellyfin.Api/Auth/DefaultAuthorizationPolicy/DefaultAuthorizationHandler.cs', 'Jellyfin.Api/Middleware/ExceptionMiddleware.cs']);
    const oracle = await compileOracle({ project: 'tests/http/fixtures/media-segments-current/Oracle.csproj',
      output: path.join(output, 'build'), environment: current.environment });
    const captureNative = async (label: string, filename: string, mode: string) => {
      const receipt = await oracle.record({ output: path.join(output, label),
        args: [inputFile, '{output}/native.json', path.join(output, label + '-data'), filename, mode] });
      assert.equal(receipt.passed, true);
      const bytes = await readFile(path.join(output, label, 'native.json'));
      const native = fixtureObject(parseLosslessJson(bytes.toString('utf8')));
      assert.equal(native.inputSha256, sha(inputBytes)); assert.equal(native.before, native.after);
      for (const flag of ['actualMvc', 'actualController', 'actualManager', 'actualEfSqlite', 'hostStopped', 'hostDisposed']) assert.equal(native[flag], true, flag);
      assert.equal(native.providerMethodsInvoked, false);
      for (const assembly of fixtureRows(native, 'assemblies')) {
        assert.equal(sha(await readFile(fixtureString(assembly, 'filename'))), assembly.sha256);
      }
      report.captures.push({ label, receipt, native });
      return { databaseFilename: fixtureString(native, 'databaseFilename'), results: fixtureRows(native, 'results').map(result => ({
        name: fixtureString(result, 'name'), status: fixtureNumber(result, 'status'), body: fixtureString(result, 'body'),
        contentType: result.contentType === null ? null : fixtureString(result, 'contentType')
      })) };
    };
    const first = await captureNative('first', current.sourceDatabase, 'seed');
    database = await createPostgresTestDatabase(null, 'media_segments');
    source = new SqliteDatabase(first!.databaseFilename, { readOnly: true, requireMigrationHistory: true });
    report.instanceBinding = { serverId: current.preparation.nativeServerId, originIdentityDigest: sha(await readFile(first!.databaseFilename)) };
    report.import = await transferDatabase(source, database, { instanceBinding: report.instanceBinding });
    assert.deepEqual(await databaseDigest(source), await databaseDigest(database)); source.close(); source = undefined;
    app = await application(database, capture, report.diagnostics);
    const compareCases = async (label: string, native: typeof first) => {
      const before = stringifyNativeJson(await database.rows('MediaSegments'));
      for (const [index, sample] of input.cases.entries()) {
        const expected = native!.results[index]; assert.equal(expected.name, sample.name); assert.equal(expected.status, sample.status ?? 200, sample.name);
        const actual = await app.request(sample); report.cases.push({ label, sample, actual, expected });
        try { assert.deepEqual(wire(actual), wire(expected), label + ': ' + sample.name); }
        catch (error) { report.differences.push({ label, sample: sample.name, actual: wire(actual), expected: wire(expected), error: errorRecord(error) }); }
      }
      assert.equal(stringifyNativeJson(await database.rows('MediaSegments')), before);
    };
    await compareCases('imported', first);
    const baseline = parseLosslessJson(report.cases[0].actual.body) as { Items: Array<{ StartTicks: bigint; EndTicks: bigint; Type: number }>; TotalRecordCount: number };
    assert.equal(baseline!.Items.length, 262); assert.equal(baseline!.TotalRecordCount, 262);
    assert.equal(baseline!.Items[0].StartTicks, -9223372036854775808n);
    assert.equal(baseline!.Items.at(-1)!.EndTicks, 9223372036854775807n);
    assert.equal(baseline!.Items.at(-1)!.Type, 99);
    // Real Node-period writes change the equal-start order, add one segment and
    // remove another before the complete database is consumed again by Native.
    await app.store.transaction(async db => {
      const row = (await db.rows('MediaSegments', { where: { Id: nativeGuid(input.rows[0].id) } }))[0];
      await db.delete('MediaSegments', { Id: row.Id }); await db.insert('MediaSegments', { ...row });
      await db.delete('MediaSegments', { Id: nativeGuid(input.rows[1].id) });
      await db.insert('MediaSegments', { ...row, Id: nativeGuid('cf22' + '0'.repeat(24) + '9999'), EndTicks: 12n });
    });
    const changed = await databaseDigest(database), exported = path.join(output, 'exported.db');
    target = await createSqliteTarget(exported, await getNativeEnvelope(database));
    report.export = await transferDatabase(database, target); assert.deepEqual(await databaseDigest(target), changed); target.close(); target = undefined;
    const continued = await captureNative('native-read-export', exported, 'read'); await compareCases('native-consumed-export', continued);
    fresh = await createPostgresTestDatabase(null, 'segments_fresh'); source = new SqliteDatabase(continued!.databaseFilename, { readOnly: true, requireMigrationHistory: true });
    report.reimport = await transferDatabase(source, fresh, { instanceBinding: report.instanceBinding });
    assert.deepEqual(await databaseDigest(fresh), changed); source.close(); source = undefined;
    const ordered = async (db: PostgresDatabase) => {
      const rows: PostgresRuntimeTables['MediaSegments'][] = [];
      let after: bigint | undefined;
      for (;;) {
        const batch: { rows: PostgresRuntimeTables['MediaSegments'][]; after?: bigint } =
          await db.relationRowsInInsertionOrder('MediaSegments', { after, limit: 128 });
        if (!batch.rows.length) return rows;
        rows.push(...batch.rows);
        after = batch.after;
      }
    };
    assert.deepEqual(await ordered(fresh), await ordered(database));
    assert.deepEqual(report.differences, []); report.completeReadExchangeVerified = true;
  } catch (error) { failed = true; primary = error; report.failure = errorRecord(error); }
  const cleanup = [];
  for (const [label, close] of [['sqlite-source', () => source?.close()], ['sqlite-target', () => target?.close()],
    ['http-store', () => app?.close()], ['postgres', () => dropPostgresTestDatabase(database)],
    ['fresh-postgres', () => dropPostgresTestDatabase(fresh)], ['reference', () => current?.finish()]] satisfies [unknown, unknown][]) {
    try { await close(); report.cleanup.push({ label, closed: true }); }
    catch (error) { cleanup.push(error); report.cleanup.push({ label, error: errorRecord(error) }); }
  }
  await writeFile(path.join(output, 'report.json'), stringifyNativeJson(report)!);
  if (cleanup.length) throw new AggregateError(failed ? [primary, ...cleanup] : cleanup, 'Media segment differential cleanup failed.', failed ? { cause: primary } : undefined);
  if (failed) throw primary;
});

test('Emby chapter markers retain original chapters, provider selection and 64-bit ticks', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const database = await createPostgresTestDatabase(t, 'emby_chapter_markers');
  const control = { sample: { disabled: ['Secondary'] } };
  const app = await application(database, control, []);
  t.after(() => app.close());
  const end = 9007199254740993n;
  for (const [provider, type] of [['Control Primary', 5], ['Secondary', 4]] as const) {
    await database.insert('MediaSegments', { Id: nativeGuid(randomUUID()), ItemId: nativeGuid(itemId),
      SegmentProviderId: mediaSegmentProviderId(provider), Type: type, StartTicks: 1n, EndTicks: end });
  }
  const existing = { Name: 'Opening', StartPositionTicks: 2n };
  const dto = { Id: itemId, MediaSources: [{ HasSegments: true }], Chapters: [existing] };
  const detail = await embyItemDetail(dto, app.segments, null, new AbortController().signal);
  assert.deepEqual(fixtureValue(detail, 'Chapters'), [
    { StartPositionTicks: 1n, MarkerType: 'IntroStart' }, existing, { StartPositionTicks: end, MarkerType: 'IntroEnd' },
  ]);
  assert.deepEqual(dto.Chapters, [existing]);
  // A marker can precede the first imaged chapter. Emby checks the first
  // ImageTag before it removes markers from the carousel.
  const scene = { ...existing, ChapterIndex: 2, ImageTag: 'opening' };
  const finale = { Name: 'Finale', StartPositionTicks: end + 1n, ChapterIndex: 7, ImageTag: 'finale' };
  const imaged = { ...dto, Chapters: [scene, finale] };
  const marked = await embyItemDetail(imaged, app.segments, null, new AbortController().signal);
  assert.deepEqual(fixtureValue(marked, 'Chapters'), [
    scene, { StartPositionTicks: 1n, MarkerType: 'IntroStart' }, { StartPositionTicks: end, MarkerType: 'IntroEnd' }, finale,
  ]);
  assert.deepEqual(imaged.Chapters, [scene, finale]);
});

test('media segment cursor failures release real PG resources and the same HTTP consumer recovers', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 90000,
}, async () => {
  const output = path.join(validationOutputRoot(), 'media-segments-failures-' + randomUUID()); await mkdir(output, { recursive: true });
  const initialReport = { faults: [] as { phase: string; backend?: undefined | number; actualSqlFailure?: Record<string, unknown>; response?: { name: unknown; status: number; contentType: string | null; body: string; }; deliveredReason?: boolean; reasonCaptured?: boolean; label?: string; cleanup?: Record<string, unknown>; publicMetadata?: { code: unknown; status: unknown; statusCode: unknown; }; originalReasonPreserved?: boolean }[], pages: [] as Array<number>, diagnostics: [], cleanup: [] as Array<{ label: string | (() => unknown); closed: boolean; } | { label: string | (() => unknown); error: ReturnType<typeof errorRecord> }>, actualPostgres: true, actualNodeHttp: true, actualNativeFailure: false };
  const report: typeof initialReport & { failure?: ReturnType<typeof errorRecord> } = initialReport;
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, app: Awaited<ReturnType<typeof application>>, failed = false, primary;
  const capture = { sample: {} };
  try {
    database = await createPostgresTestDatabase(null, 'segments_errors');
    for (const source of makeInput().rows) await database.insert('MediaSegments', {
      Id: nativeGuid(source.id), ItemId: nativeGuid(source.itemId), SegmentProviderId: mediaSegmentProviderId(source.provider),
      Type: source.type, StartTicks: BigInt(source.startTicks), EndTicks: BigInt(source.endTicks),
    });
    app = await application(database, capture, report.diagnostics);
    const path = '/MediaSegments/' + itemId, baseline = observationVariants(wire(await app.request({ path })));
    assert.equal(baseline.status, 200); assert.equal((fixtureValue(baseline.json, "Items") as unknown[]).length, 262);
    let inject = false, closeFault = false, backend: number | undefined, actualSqlFailure, actualCloseFailure;
    database.queryHook = async <Row extends object>(...args: PostgresQueryArguments) => {
      const text = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
      if (inject && text === 'FETCH FORWARD 128 FROM media_segment_entries') {
        inject = false; backend = Number((await database.client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
        try { return await database.client.query<Row>('SELECT * FROM pg_catalog.mediamanager_missing_segment_relation'); }
        catch (error) { actualSqlFailure = error; throw error; }
      }
      if (closeFault && text === 'CLOSE media_segment_entries') {
        closeFault = false; backend = Number((await database.client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
        try { return await database.client.query<Row>('SELECT * FROM pg_catalog.mediamanager_missing_segment_close'); }
        catch (error) { actualCloseFailure = error; throw error; }
      }
      const result = await database.client.query<Row>(...args);
      if (text === 'FETCH FORWARD 128 FROM media_segment_entries') report.pages.push(result.rows.length);
      return result;
    };
    inject = true; const response = await app.request({ path }); assert.equal(response.status, 500);
    assert.equal(actualSqlFailure!.code, '42P01');
    assert.equal((await database.client.query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1) AS present', [backend])).rows[0].present, false);
    report.faults.push({ phase: 'initial-fetch', backend, actualSqlFailure: errorRecord(actualSqlFailure), response });
    const recovered = wire(await app.request({ path })); assert.deepEqual(recovered, baseline);
    assert.ok(report.pages.every(count => count <= 128));
    let observed = false;
    try {
      await app.segments.read(itemId, { consume: async (metadata, pages) => {
        assert.equal(metadata.TotalRecordCount, 262);
        for await (const rows of pages) { assert.equal(rows.length, 128); throw false; }
      } });
    } catch (error) { assert.equal(error, false); observed = true; }
    assert.equal(observed, true); report.faults.push({ phase: 'consumer', deliveredReason: false, reasonCaptured: observed });
    assert.deepEqual(wire(await app.request({ path })), baseline);
    const business = Object.assign(new Error('Controlled consumer rejection.'), { code: 'CONSUMER_REJECTED', status: 409, statusCode: 409 });
    const hostile = Object.defineProperties({ status: 409 } as { status: number } & { [key: string]: unknown }, {
      code: { get() { throw new Error('A diagnostic getter cannot replace the consumer rejection.'); } },
      statusCode: { get() { throw new Error('A diagnostic getter cannot replace the consumer rejection.'); } },
    });
    for (const [label, reason] of [['public-business-error', business], ['literal-false', false], ['throwing-diagnostic-getter', hostile]] satisfies [unknown, unknown][]) {
      closeFault = true; let caught = false;
      try {
        await app.segments.read(itemId, { consume: async (_metadata, pages) => {
          for await (const _rows of pages) throw reason;
        } });
      } catch (error) {
        caught = true; assert.equal(error instanceof AggregateError, true); assert.deepEqual(failureProperty(error, 'cause'), reason);
        assert.deepEqual(failureProperty(error, 'errors'), [reason, actualCloseFailure]); assert.equal(actualCloseFailure!.code, '42P01');
        if (reason === business) for (const field of (['code', 'status', 'statusCode'] as const)) assert.equal((error as Record<string, unknown>)[field], reason[field]);
        if (reason === hostile) { assert.equal(failureProperty(error, 'status'), 409); assert.equal(Object.hasOwn((error as Record<string, unknown>), 'code'), false); assert.equal(Object.hasOwn((error as Record<string, unknown>), 'statusCode'), false); }
        if (reason === false) for (const field of ['code', 'status', 'statusCode']) assert.equal(Object.hasOwn((error as Record<string, unknown>), field), false);
        report.faults.push({ phase: 'consumer-and-close', label, cleanup: errorRecord(actualCloseFailure),
          publicMetadata: { code: failureProperty(error, 'code'), status: failureProperty(error, 'status'), statusCode: failureProperty(error, 'statusCode') }, originalReasonPreserved: true });
      }
      assert.equal(caught, true);
      assert.equal((await database.client.query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1) AS present', [backend])).rows[0].present, false);
      assert.deepEqual(wire(await app.request({ path })), baseline);
    }
    database.queryHook = null;
  } catch (error) { failed = true; primary = error; report.failure = errorRecord(error); }
  const cleanup = [];
  for (const [label, close] of [['http-store', () => app?.close()], ['postgres', () => dropPostgresTestDatabase(database)]] satisfies [unknown, unknown][]) {
    try { await close(); report.cleanup.push({ label, closed: true }); }
    catch (error) { cleanup.push(error); report.cleanup.push({ label, error: errorRecord(error) }); }
  }
  await writeFile(path.join(output, 'report.json'), stringifyNativeJson(report)!);
  if (cleanup.length) throw new AggregateError(failed ? [primary, ...cleanup] : cleanup, 'Media segment recovery cleanup failed.', failed ? { cause: primary } : undefined);
  if (failed) throw primary;
});
