import { fixtureAuthentication } from '../helpers/application.ts';
import { testDouble } from '../helpers/test-double.ts';
import { fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import { fixtureField } from '../helpers/required-fixture.ts';
import type { WritableTestDouble } from '../helpers/test-double.ts';


import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import type { NativeItemEntity } from '../../src/library/native-item-entity-contracts.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { deleteTranscodeFilesTaskId } from '../../src/tasks/maintenance-tasks.js';
import { describeFile } from '../../tools/validation/inventory.ts';
import { verifyNativeBuild } from '../../tools/validation/native-build-inputs.ts';
import { compileOracle } from '../../tools/validation/oracle.ts';
import { assertValidationOutputChild, validationOutputRoot } from '../../tools/validation/paths.ts';
import { createTestRuntime } from '../helpers/runtime.ts';
import { nativeModel } from '../../src/database/model.js';
import { databaseDigest } from '../../src/migration/database-transfer.js';
import { idKey } from '../../src/library/records.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestRow } from '../database/postgres-fixture.ts';
import { readTestLinks } from '../library/collection-test-consumers.ts';
import { projectProblemTrace } from '../helpers/http-body-projection.ts';
import { parseLosslessJson } from '../../src/core/json.js';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];
const fixture = new URL('./fixtures/collections/', import.meta.url);
const inputFile = new URL('current/input.json', fixture);
const inputBytes = await fs.readFile(inputFile);
export const input: typeof import('./fixtures/collections/current/input.json') = JSON.parse(inputBytes.toString('utf8'));
export const id = (index: unknown) => `ca1000000000000000000${String(index).padStart(11, '0')}`;
const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const json = (value: unknown) => JSON.stringify(value, (_key, entry) => typeof entry === 'bigint' ? entry.toString() : entry, 2) + '\n';
export const semantic = (value: import('../../src/database/postgres-contracts.js').PostgresRow[]) => JSON.parse(json(value));
export const projectCollectionHttpBody = (value: object, status: number) => projectProblemTrace(value, status);
export const collectionBindingObservation = (calls: Array<{ phase: string }>) => Object.fromEntries(['create', 'add', 'remove'].map(operation => [operation,
  calls.filter((call) => call.phase === operation).map(({ phase: _phase, ...value }) => value)] as const));
const observable = (row: { name: unknown; }) => ({ name: row.name, status: fixtureValue(row, "status"), contentType: fixtureValue(row, "contentType"), allow: fixtureValue(row, "allow"),
  body: fixtureValue(row, "jsonBody") == null ? fixtureValue(row, "body") : null, jsonBody: projectCollectionHttpBody((fixtureValue(row, "jsonBody") as Record<string, unknown>), (fixtureValue(row, "status") as number)),
  bindings: fixtureValue(row, "managerState") ? undefined : collectionBindingObservation((row as typeof row & { calls: Array<{ phase: string; }> }).calls),
  managerState: fixtureValue(row, "managerState") && Object.fromEntries(Object.entries((fixtureValue(row, "managerState") as ArrayLike<unknown> | { [s: string]: unknown; })).filter(([key]) => key !== 'diagnosticPhases')) });

let pending;
export const currentCollections = () => pending ??= capture();
async function capture() {
  const profile: typeof import('./fixtures/collections/current-profile.json') = JSON.parse(await fs.readFile(new URL('current-profile.json', fixture), 'utf8'));
  const output = path.join(validationOutputRoot(), 'collections-current-' + randomUUID());
  assertValidationOutputChild(output); await fs.mkdir(output);
  const initialReport = { schemaVersion: 1, scope: profile.scope, inputSha256: sha(inputBytes), inputs: [] as Array<{ available: true; kind: "file"; bytes: number; sha256: string; filename: string; role: string; }>, sourceBindings: [] as Array<{ relativePath: string; source: unknown }>,
    nativeExecutionRecorded: false, independentRepeatMatched: false, phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    build?: { identitySha256: string; runtimeEntriesSha256: unknown; receipt: Awaited<ReturnType<typeof describeFile>> };
    captures?: Array<unknown>;
    error?: { name: unknown; message: unknown; stack: unknown; };
  } = initialReport;
  try {
    for (const expected of profile.inputs) {
      const actual = await describeFile(fileURLToPath(new URL(expected.filename, fixture)));
      assert.equal(actual.available, true, expected.filename); assert.equal(actual.bytes, expected.bytes, expected.filename);
      assert.equal(actual.sha256, expected.sha256, expected.filename); report.inputs.push({ role: expected.role, ...actual });
    }
    const build = await verifyNativeBuild();
    report.build = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256,
      receipt: await describeFile(path.join(build.root, 'receipts/build-receipt.json')) };
    const manifest = JSON.parse(await fs.readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    for (const relativePath of profile.sourcePaths) {
      const expected = manifest.files.find((entry: { path: string }) => entry.path === relativePath); assert.ok(expected, relativePath);
      const source = await describeFile(path.join(build.root, 'source', relativePath));
      assert.equal(source.sha256, expected.sha256, relativePath); report.sourceBindings.push({ relativePath, source });
    }
    const captures: Array<{ actualExecution: boolean; httpServerStopped: boolean; inputSha256: string; assemblies: Array<{ name: string; }>; results: Array<{ name: unknown; }>; }> = [];
    report.captures = [];
    const oracle = await compileOracle({ project: fileURLToPath(new URL('current/Oracle.csproj', fixture)), output: path.join(output, 'build') });
    for (const label of ['first', 'repeat']) {
      const nativeRoot = path.join(output, label);
      const record = await oracle.record({ output: nativeRoot,
        args: [fileURLToPath(inputFile), '{output}/native.json'] });
      const filename = path.join(nativeRoot, 'native.json'), bytes = await fs.readFile(filename), native = parseLosslessJson(bytes.toString('utf8')) as { actualExecution: boolean; httpServerStopped: boolean; inputSha256: string; assemblies: Array<{ name: string; }>; results: Array<{ name: unknown; }> };
      const receipt = { label, record, observation: await describeFile(filename), assemblies: [] as Array<{ loaded: unknown; supplied: unknown }> };
      report.captures.push(receipt);
      assert.equal(record.passed, true); assert.equal(record.build.status, 0); assert.equal(record.process!.status, 0);
      assert.equal(record.outputs.find(entry => entry.filename === filename)?.sha256, sha(bytes));
      assert.equal(native!.actualExecution, true); assert.equal(native!.httpServerStopped, true);
      assert.equal(native!.inputSha256, sha(inputBytes));
      for (const assembly of native!.assemblies.filter((entry) => /^(?:Emby\.|Jellyfin\.|MediaBrowser\.|jellyfin$)/u.test(entry.name))) {
        const supplied = await describeFile(path.join(build.runtime, assembly.name + '.dll'));
        assert.equal(supplied.available, true, assembly.name); assert.equal(supplied.sha256, fixtureField(assembly, "sha256"), assembly.name);
        receipt.assemblies.push({ loaded: assembly, supplied });
      }
      assert.ok(receipt.assemblies.length > 0);
      assert.deepEqual(native!.results.map((entry) => entry.name), input.cases.map(entry => entry.name));
      captures.push(native);
    }
    assert.deepEqual(captures[1]!.results.map(observable), captures[0]!.results.map(observable));
    report.nativeExecutionRecorded = true; report.independentRepeatMatched = true;
    await fs.mkdir(path.join(output, 'candidate'));
    return { native: captures[0], output, report };
  } catch (error) { report.error = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') }; throw error; }
  finally { await fs.writeFile(path.join(output, 'capture-report.json'), json(report), { flag: 'wx' }); }
}

export async function recordCandidate(name: string, observation: { response?: unknown; calls?: readonly unknown[] }) {
  assert.match(name, /^[a-zA-Z0-9_.-]+$/u);
  const { output } = await currentCollections();
  await fs.writeFile(path.join(output, 'candidate', name + '.json'), json(observation), { flag: 'wx' });
}

async function fileTree(root: string, { includeBytes = false }: { includeBytes?: boolean } = {}) {
  const directories: Array<string> = [], files = [] as Array<{ base64?: string | undefined; path: string; bytes: number; sha256: string; }>;
  for (const entry of await fs.readdir(root, { withFileTypes: true, recursive: true })) {
    const filename = path.join(entry.parentPath, entry.name), relative = path.relative(root, filename).split(path.sep).join('/');
    if (entry.isDirectory()) directories.push(relative);
    else if (entry.isFile()) {
      const bytes = await fs.readFile(filename); files.push({ path: relative, bytes: bytes.length, sha256: sha(bytes),
        ...(includeBytes ? { base64: bytes.toString('base64') } : {}) });
    } else assert.fail('The isolated fixture must not create links or special files: ' + relative);
  }
  return { directories: directories.sort(), files: files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0) };
}

async function allTables(database: PostgresDatabase) {
  const tables: Array<{ name: string; rows: Array<{ Id: unknown; }> }> = [];
  for (const table of nativeModel.tables) tables.push({ name: table.name,
    rows: semantic(await database.rows(table.name, { orderBy: table.primaryKey.map(column => ({ column, direction: 'ASC' })) })) });
  return { digest: await databaseDigest(database), tables };
}

export async function actualManagerCase(t: import('node:test').TestContext, sample: { name: string; method: string; path: string; body?: string; contentType?: string; identity?: string; remote?: boolean; remoteDenied?: boolean; fail?: string; accept?: string; actualManager?: boolean }) {
  const { output } = await currentCollections();
  const root = path.join(output, 'candidate-states', sample.name);
  assertValidationOutputChild(root); await fs.mkdir(root, { recursive: true });
  const programDataPath = path.join(root, 'program'), dataPath = path.join(programDataPath, 'data');
  const configurationDirectoryPath = path.join(root, 'config'), mediaPath = path.join(programDataPath, 'media', 'Member.mkv');
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, runtime: Awaited<ReturnType<typeof createTestRuntime>>, existing;
  const errors: Array<{ name: unknown; message: unknown; status: unknown; statusCode: unknown }> = [] as { name: unknown; message: unknown; status: unknown; statusCode: unknown; }[], events: string[] = [], queued: Array<{ id: string; options: unknown; priority: undefined | number }> = [], added: string[] = [], monitor: string[] = [];
  const initialReport = { sample: sample.name, cleanup: { runtimeClosed: false, postgresDropped: false, stateRemoved: false } as { runtimeClosed: boolean; postgresDropped: boolean; stateRemoved: boolean } & { errors?: Array<{ name: unknown; message: unknown; }> } };
  const report: typeof initialReport & {
    before?: { database: Awaited<ReturnType<typeof allTables>>; files: Awaited<ReturnType<typeof fileTree>> };
    response?: { status: number; contentType: string | null; allow: string; body: string; };
    after?: { database: Awaited<ReturnType<typeof allTables>>; files: Awaited<ReturnType<typeof fileTree>> };
    managerState?: unknown;
    diagnostics?: { queued: unknown; added: string[]; monitor: string[]; errors: Array<{ name: unknown; message: unknown; status: unknown; }> };
  } = initialReport;
  t.after(async () => {
    const failures = [];
    try { await runtime?.close(); report.cleanup.runtimeClosed = true; } catch (error) { failures.push(error); }
    try { await dropPostgresTestDatabase(database); report.cleanup.postgresDropped = true; } catch (error) { failures.push(error); }
    try {
      assert.equal(path.dirname(root), path.join(output, 'candidate-states'));
      await fs.rm(root, { recursive: true, force: true }); report.cleanup.stateRemoved = true;
    } catch (error) { failures.push(error); }
    if (failures.length) report.cleanup.errors = failures.map(error => ({ name: failureProperty(error, 'name'), message: failureProperty(error, 'message') }));
    await recordCandidate(sample.name, report);
    if (failures.length) throw new AggregateError(failures, 'Current collections manager cleanup failed.');
  });
  await fs.mkdir(configurationDirectoryPath, { recursive: true });
  await fs.mkdir(path.dirname(mediaPath), { recursive: true });
  await fs.writeFile(mediaPath, 'unchanged source media\n');
  await fs.writeFile(path.join(configurationDirectoryPath, 'system.xml'), '<ServerConfiguration><ContentTypes/></ServerConfiguration>');
  database = await createPostgresTestDatabase(null, 'current_collect');
  await database.insert('BaseItems', postgresTestRow('BaseItems', {
    Id: 'ca100000-0000-0000-0000-000000000002', Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Name: 'Member',
    SortName: 'member', Path: mediaPath, MediaType: 'Video', IsMovie: true, Data: '{"UnknownCollectionInput":{"preserve":true}}',
    DateCreated: '2026-10-13 00:00:00.0000000', DateModified: '2026-10-13 00:00:00.0000000',
  }));
  runtime = await createTestRuntime({ database, programDataPath, dataPath, metadataPath: path.join(programDataPath, 'metadata'),
    configurationDirectoryPath, configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true, EnableCaseSensitiveItemIds: true },
    serverId: 'collections-current-http', autoDiscoveryOptions: { enabled: false }, onError: (error) => errors.push((error as Parameters<typeof errors.push>[0])) });
  (runtime.libraryConfiguration! as WritableTestDouble<NonNullable<typeof runtime.libraryConfiguration>>).sleep = async () => {};
  (runtime.libraryConfiguration! as WritableTestDouble<NonNullable<typeof runtime.libraryConfiguration>>).queueLibraryScan = async () => {};
  runtime.metadata!.queue = async (itemId, options, priority) => { queued.push({ id: idKey(itemId), options, priority }); };
  existing = await runtime.collections!.create({ Name: 'Existing' });
  await fs.writeFile(path.join(existing.Path!, 'preserve.bin'), 'unchanged collection sidecar\n');
  queued.length = 0;
  runtime.library.on('ItemAdded', value => { if (value.Item.Type === 'BoxSet') added.push(idKey(value.Item.Id)); });
  for (const [name, observed] of [['CollectionCreated', 'created-event'], ['ItemsAddedToCollection', 'added-event'], ['ItemsRemovedFromCollection', 'removed-event']] satisfies [unknown, unknown][]) {
    runtime.collections!.on(name, () => events.push(observed));
  }
  const begin = runtime.collections!.monitor.reportFileSystemChangeBeginning?.bind(runtime.collections!.monitor);
  const complete = runtime.collections!.monitor.reportFileSystemChangeComplete?.bind(runtime.collections!.monitor);
  (runtime.collections! as WritableTestDouble<NonNullable<typeof runtime.collections>>).monitor = { reportFileSystemChangeBeginning: async (...args) => { monitor.push('begin'); return begin?.(...args); },
    reportFileSystemChangeComplete: async (...args) => { monitor.push('complete'); return complete?.(...args); } };
  const user = testDouble<import('../../src/users/user-contracts.js').UserSnapshot>({
    Id: id(9), Policy: { EnableCollectionManagement: true, EnableRemoteAccess: true }, AccessSchedules: [],
  });
  runtime.authentication.authenticate = async request => ({
    ...fixtureAuthentication(runtime.authentication, request, { IsAuthenticated: true, IsApiKey: false, IsAdministrator: false, UserId: user.Id, User: user }),
    User: user,
  });

  const collections = path.join(dataPath, 'collections');
  const project = async (item: NativeItemEntity) => ({ name: item.Name, type: item.Type, isLocked: item.IsLocked,
    parentRole: idKey(item.ParentId) === idKey(existing.ParentId) ? 'collections' : idKey(item.ParentId),
    path: path.relative(collections, item.Path!).split(path.sep).join('/'),
    links: (await readTestLinks(item))!.map(link => ({ itemId: link.ItemId == null ? null : idKey(link.ItemId),
      path: link.Path ?? null, libraryItemId: link.LibraryItemId ?? null, type: link.Type })) });
  // The actual host runs its startup cleanup even when collection management
  // never transcodes. Include its marker and task history in both full trees.
  const deadline = Date.now() + 30_000;
  for (;;) {
    const cleanup = await runtime.tasks.get(deleteTranscodeFilesTaskId);
    assert.ok(cleanup);
    if (cleanup.State === 'Idle' && cleanup.LastExecutionResult) {
      assert.equal(cleanup.LastExecutionResult.Status, 'Completed');
      break;
    }
    assert.ok(Date.now() < deadline, 'Startup transcode cleanup did not settle');
    await delay(50, undefined, { signal: t.signal });
  }
  report.before = { database: await allTables(database), files: await fileTree(root, { includeBytes: true }) };
  const originalIds = new Set(report.before.database.tables.find((table) => table.name === 'BaseItems')!.rows.map((row) => idKey(row.Id)));
  const requestPath = sample.path.replaceAll(id(1), idKey(existing.Id));
  const response = await fetch(`http://127.0.0.1:${runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port}${requestPath}`, {
    method: (sample.method as undefined | string), headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30_000),
  });
  report.response = { status: response.status, contentType: response.headers.get('content-type'), allow: response.headers.get('allow') ?? '', body: await response.text() };
  await runtime.collections!.drainForItem();
  report.after = { database: await allTables(database), files: await fileTree(root, { includeBytes: true }) };
  const createdRows = report.after.database.tables.find((table) => table.name === 'BaseItems')!.rows.filter((row) => !originalIds.has(idKey(row.Id)));
  assert.ok(createdRows.length <= 1, 'a failed creation cannot produce unrequested items');
  const created = createdRows.length ? await runtime.itemCreation!.getItemById(createdRows[0].Id) : null;
  const mediaBytes = await fs.readFile(mediaPath);
  report.managerState = { created: !!created, collection: created ? await project(created) : null, existing: await project(existing), events,
    ...await fileTree(collections), media: { bytes: mediaBytes.length, sha256: sha(mediaBytes) } };
  report.diagnostics = { queued, added, monitor, errors: errors.map(error => ({ name: error.name, message: error.message, status: error.status ?? error.statusCode })) };
  const createdId = created && idKey(created.Id);
  for (const before of report.before.database.tables) {
    const after: Awaited<ReturnType<typeof allTables>>['tables'][number] = requireFixture(report.after.database.tables.find(table => table.name === before.name), 'retained collection table ' + before.name);
    const retained = after.rows.filter(row => !createdId || !(before.name === 'BaseItems' && idKey(row.Id) === createdId)
      && !(before.name === 'AncestorIds' && idKey(fixtureField(row, 'ItemId')) === createdId));
    assert.deepEqual(retained, before.rows, sample.name + ': all existing rows and unrelated tables remain unchanged: ' + before.name);
  }
  if (created) {
    assert.equal(created.Type, 'BoxSet'); assert.equal(idKey(created.ParentId), idKey(existing.ParentId));
    assert.deepEqual(await readTestLinks(created), []);
    assert.ok(added.includes(createdId!), 'the persisted creation prefix was published to the library');
  }
  assert.deepEqual(report.after.files.files, report.before.files.files, sample.name + ': all original file bytes remain unchanged');
  const newDirectories = report.after.files.directories.filter((value) => !report.before!.files.directories.includes(value));
  assert.deepEqual(newDirectories, created ? [path.relative(root, created.Path!).split(path.sep).join('/')] : [],
    sample.name + ': failure retains only its actually created directory');
  return report;
}
