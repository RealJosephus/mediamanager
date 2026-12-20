import { requireFixture, requireProgramDataPath } from '../helpers/required-fixture.ts';
import { fixtureValue, fixtureString } from '../helpers/required-fixture.ts';


import { fixtureField } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { NativeItemEntity } from '../../src/library/native-item-entity-contracts.js';
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createTestRuntime } from '../helpers/runtime.ts';
import { tableDefinition } from '../../src/database/model.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { StorageError } from '../../src/storage/errors.js';
import { knownAncestorIgnoreIdentityMap } from './ignore-namespace-fixture.ts';
import { captureUnreadableBranch } from './global-scan-preservation.ts';
import { idKey, dateText } from '../../src/library/records.js';
import { getNewItemId } from '../../src/core/identity.js';
import { deserializeNativeItemData } from '../../src/library/native-item-data.js';
import { createVirtualPathReverser } from '../../src/library/options.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { createSqliteExportPathProjector } from '../../src/migration/sqlite-export-paths.js';
import { nativeDateFromUnixNanoseconds } from '../../src/users/native.js';
import { captureCurrentNative, input, recordCandidate } from './fixtures/global-scan-current/capture.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];
type ScanCapture = Awaited<ReturnType<typeof captureCurrentNative>>;
let native: ScanCapture['native'], reader: ScanCapture['reader'];
before(async () => { ({ native, reader } = await captureCurrentNative()); });
const nativeType = (name: string) => 'MediaBrowser.Controller.Entities.' + name;
const pg = { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES };

test('global scan binds eighteen independent current native scans and actual SQLite cold readers', () => {
  assert.equal(native.cases.length, 18);
  assert.equal(native.actualGlobalScan, true);
  assert.ok(native.cases.every((sample) => sample.columns.every((row) => Object.keys(row).length === 72)));
  assert.ok(native.cases.filter((sample) => sample.input.Fault).every((sample) => sample.trace.filter((e) => (e as Record<string, unknown>).action === 'injected-fault').length === 1));
  assert.equal(reader.actualBaseItemRepositoryReader, true);
  assert.equal(reader.actualSqliteSource, true);
  assert.deepEqual(reader.results.map((value) => [value.Name, value.virtualChildren]), [
    ['actual-persisted-aggregate', 0], ['folder-IsRoot-extra', 0], ['readonly-container-invalid-token', 0]]);
  for (const observed of reader.results) assert.deepEqual(JSON.parse(observed.serializedData).VirtualChildren, []);
});

function rewrite(value: unknown, context: { programRoot?: string; mediaRoot?: string; expandPath?: (arg: unknown) => unknown; reversePath?: (arg: unknown) => unknown }): unknown {
  if (Array.isArray(value)) return value.map(entry => rewrite(entry, context));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, rewrite(entry, context)] as const));
  if (typeof value !== 'string') return typeof value === 'bigint' ? Number(value) : value;
  let text = value;
  for (const [from, to] of [[context.programRoot, '$PROGRAM'], [context.mediaRoot, '$MEDIA']] as const) {
    text = text.replaceAll(from!, to).replaceAll(from!.replaceAll('\\', '/'), to);
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(text)) return idKey(text);
  return text.replaceAll('\\', '/');
}

function columns(rows: Array<{ Type: string; }>, context: { expandPath?: (arg: unknown) => unknown; reversePath?: (arg: unknown) => unknown ; mediaRoot?: string;  programRoot?: string }, { window }: { window?: { start: number; end: number; } } = {}) {
  return rows.filter((row) => row.Type !== 'PLACEHOLDER').map((row: { Type: string; }) => Object.fromEntries(tableDefinition('BaseItems').columns.map(column => {
    let value: unknown = fixtureField(row, column.name);
    if (value == null) return [column.name, null];
    if (column.name === 'Data') {
      const text = fixtureString(value), data = JSON.parse(text);
      if (data.DateLastSaved != null) {
        if (fixtureValue(row, "DateLastSaved") == null) {
          assert.equal(dateText(data.DateLastSaved), '0001-01-01T00:00:00.0000000Z', 'An unsaved entity preserves its actual minimum Data clock.');
        } else {
          assert.equal(dateText(data.DateLastSaved), dateText(fixtureValue(row, "DateLastSaved")), 'Data and SQL save clocks agree.');
          data.DateLastSaved = '$SAVE_CLOCK';
        }
      }
      if (row.Type === nativeType('AggregateFolder') && Object.hasOwn(data, 'VirtualChildren')) {
        assert.equal(deserializeNativeItemData(row.Type, text)!.VirtualChildren!.length, 0,
          'The actual cold reader ignores the readonly serialized container, as the native reader probe proves.');
        for (const child of Array.isArray(data.VirtualChildren) ? data.VirtualChildren : []) if (child.DateLastSaved) {
          assert.ok(Number.isFinite(Date.parse(child.DateLastSaved)));
          if (window) assert.ok(Date.parse(child.DateLastSaved) >= window.start - 1000 && Date.parse(child.DateLastSaved) <= window.end + 1000,
            'Nested runtime save timestamp belongs to the candidate operation.');
        }
        data.VirtualChildren = [];
      }
      return [column.name, rewrite(data, context)];
    }
    if (column.clrType.includes('DateTime')) {
      const date = dateText(value);
      if (['DateCreated', 'DateLastSaved', 'DateLastRefreshed', 'DateModified'].includes(column.name)) {
        assert.ok(Number.isFinite(Date.parse(date!)), column.name);
        if (window) assert.ok(Date.parse(date!) >= window.start - 1000 && Date.parse(date!) <= window.end + 1000,
          `${column.name} belongs to the actual candidate operation window: ${date}`);
        return [column.name, '$' + column.name.toUpperCase() + '_CLOCK'];
      }
      return [column.name, date];
    }
    if (column.name === 'Path' && context.expandPath) {
      const expanded = context.expandPath(value);
      assert.equal(context.reversePath!(expanded), value, 'Persistent path is exactly the real reverse-path mapping of its expanded read.');
      value = expanded;
    }
    if (column.clrType.replace('?', '') === 'bool') value = Boolean(value);
    return [column.name, rewrite(value, context)] as const;
  }))).sort((a, b) => (fixtureValue(a, "Id") as string).localeCompare((b.Id as string)));
}

async function setup(t: import('node:test').TestContext, sample: ReturnType<typeof native.cases.find>) {
  const programRoot = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-global-scan-'));
  let database = await createPostgresTestDatabase(null, 'global_scan', { max: 1 });
  const storage = new StorageRegistry();
  let runtime: Awaited<ReturnType<typeof createTestRuntime>>;
  t.after(async () => {
    const errors = [];
    for (const close of [() => runtime?.close(), () => storage.close(), () => dropPostgresTestDatabase(database), async () => {
      assert.equal(path.dirname(path.resolve(programRoot)), path.resolve(os.tmpdir()));
      assert.ok(path.basename(programRoot).startsWith('mediamanager-global-scan-'));
      await rm(programRoot, { recursive: true, force: true });
    }]) try { await close(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Global fixture cleanup failed.');
  });
  const toIdentity = (relative: string) => path.join(sample!.nativeMediaRoot, relative);
  const relativeIdentity = (filename: string | null | undefined) => filename == null ? null : filename.startsWith(sample!.nativeMediaRoot)
    ? 'media/' + path.relative(sample!.nativeMediaRoot, filename).replaceAll('\\', '/')
    : filename.startsWith(programRoot) ? 'program/' + path.relative(programRoot, filename).replaceAll('\\', '/') : filename;
  storage.registerType('memory', options => new MemoryStorageAdapter(options!));
  const adapter = await storage.createInstance('global-media', 'memory', { pageSize: 32 });
  const vfs = new VirtualFileSystem(storage);
  vfs.mount({ path: '/global-media', instanceId: 'global-media', capabilities: {} });
  const identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: sample!.nativeMediaRoot, accessRoot: '/global-media', style: process.platform === 'win32' ? 'windows' : 'posix', returnAccess: 'Actual global scan differential fixture' });
  const createDirectory = async (relative: string) => {
    let current = '';
    for (const part of relative.replaceAll('\\', '/').split('/').filter(Boolean)) {
      current += '/' + part;
      try { await adapter.mkdir!(current); } catch (error) { if (failureProperty(error, 'code') !== 'already-exists') throw error; }
    }
  };
  for (const directory of sample!.input.Warmup ? fixtureValue(sample!.input, "InitialDirectories") : fixtureValue(sample!.input, "Directories")) await createDirectory(directory);
  for (const library of fixtureValue(sample!.input, "Libraries")) {
    const libraryPath = path.join(programRoot, 'root', 'default', library.Name);
    await mkdir(libraryPath, { recursive: true });
    for (const [index, relative] of library.Locations.entries()) {
      await createDirectory(relative);
      await writeFile(path.join(libraryPath, `location-${String(index).padStart(2, '0')}.mblink`), toIdentity(relative));
    }
    if ('CollectionType' in library && library.CollectionType) await writeFile(path.join(libraryPath, library.CollectionType + '.collection'), '');
    await writeFile(path.join(libraryPath, 'options.xml'), '<LibraryOptions><SaveLocalMetadata>false</SaveLocalMetadata><EnablePhotos>true</EnablePhotos></LibraryOptions>');
  }
  const ignoreIdentityMap = await knownAncestorIgnoreIdentityMap({ registry: storage, vfs, identityMap, identityRoots: [sample!.nativeMediaRoot] });
  const errors: unknown[] = [], trace: Array<{ action: string; detail?: { name?: string; path?: null | string; progress?: number ; action?: string; detail?: undefined | { kind?: string; path?: null | string; items?: unknown; id?: string; name?: string; progress?: number; }; } }> = [], controller = new AbortController();
  let observing = false, faults = 0;
  const add = (action: string, detail?: { kind?: string; path?: null | string; items?: unknown; id?: string; name?: string; progress?: number }) => { if (observing) trace.push({ action, detail }); };
  const runtimeOptions = { vfs, identityMap, ignoreIdentityMap, programDataPath: programRoot,
    configuration: { UICulture: 'en-US', MetadataCountryCode: 'US', IsStartupWizardCompleted: true, EnableCaseSensitiveItemIds: true, LibraryScanFanoutConcurrency: 1 },
    serverId: 'global-scan-oracle', onError: (error: unknown) => errors.push(error) };
  runtime = await createTestRuntime({ ...runtimeOptions, database });
  const fault = (kind: string, filename: string | null) => {
    const requested = sample!.input.Fault as { Kind?: string; Path: string; AtOccurrence: number };
    if (!observing || requested?.Kind !== kind || filename !== toIdentity(requested.Path)) return;
    if (++faults !== (requested.AtOccurrence ?? 1)) return;
    add('injected-fault', { kind, path: relativeIdentity(filename) });
    throw new StorageError('io', 'Controlled ' + kind + ' failure');
  };
  const listPage = adapter.listPage.bind(adapter);
  adapter.listPage = async (relative, options) => {
    fault('enumeration', toIdentity(relative.replace(/^\//u, '')));
    return listPage(relative, options);
  };
  const saveItems = runtime.itemCreation!.saveItems.bind(runtime.itemCreation);
  runtime.itemCreation!.saveItems = async (items: Iterable<NativeItemEntity>, options) => {
    const admitted = Array.from(items);
    for (const item of admitted) fault('save-before', item.Path);
    const result = await saveItems(admitted, options);
    add('save-committed', { items: admitted.map(item => ({ path: relativeIdentity(item.Path), type: item.NativeType })) });
    return result;
  };
  const refresh = runtime.metadata!.refresh.bind(runtime.metadata);
  runtime.metadata!.refresh = async (reference, options) => {
    const id = typeof reference === 'string' ? reference : reference.Id;
    const targetPath = sample!.input.Fault?.Kind === 'metadata-after' ? toIdentity(sample!.input.Fault.Path) : null;
    const targetId = targetPath && getNewItemId(targetPath, nativeType('Folder'), { programDataPath: programRoot, enableCaseSensitiveItemIds: true });
    add('metadata-begin', { id });
    const result = await refresh(reference, options);
    add('metadata-completed', { id });
    if (targetId && idKey(targetId) === idKey(id)) fault('metadata-after', targetPath); return result;
  };
  runtime.libraryMonitor!.stop = async () => add('monitor-Stop');
  runtime.libraryMonitor!.start = async () => add('monitor-Start');
  const postScanTasks = runtime.libraryScanLifecycle!.postScanTasks;
  type PostScanOptions = Parameters<NonNullable<(typeof postScanTasks)[number]>['run']>[0];
  postScanTasks.splice(0, postScanTasks.length,
    ...['A', 'B'].map(name => ({ name, async run({ signal, reportProgress }: PostScanOptions) {
      add('post-task-begin', { name }); signal?.throwIfAborted(); reportProgress(25); reportProgress(100); add('post-task-end', { name });
    } })));
  const inherited = runtime.libraryScanHost!.updateInheritedValues.bind(runtime.libraryScanHost);
  runtime.libraryScanHost!.updateInheritedValues = async () => {
    add('inherited-cleanup-begin'); await inherited(); add('inherited-cleanup-committed');
  };
  runtime.refreshes.on('RefreshProgress', ({ Item, Progress }) => {
    const observedPath = fixtureField(Item, 'Path');
    const itemPath = typeof observedPath === 'string' ? observedPath : null;
    add('provider-OnRefreshProgress', { path: relativeIdentity(itemPath), progress: Progress });
    const cancel = fixtureValue(sample!.input, "Cancel");
    if (observing && (cancel as { Channel: unknown })?.Channel === 'provider' && fixtureValue(cancel, "Progress") === Progress
      && (fixtureValue(cancel, "Path") === '@aggregate' ? fixtureValue(Item, "NativeType") === nativeType('AggregateFolder') : itemPath === toIdentity((cancel as { Path: string }).Path))) controller.abort();
  });
  const run = async (active: boolean) => {
    observing = active;
    if (active && (sample! as { input: { Cancel: { Channel: unknown } } }).input.Cancel?.Channel === 'initial') controller.abort();
    let exception = null;
    try { await runtime.libraryScanLifecycle!.run({ signal: active ? controller.signal : undefined,
      reportProgress: (value) => {
        add('global-progress', { progress: value });
        if (active && (sample! as { input: { Cancel: { Channel: unknown } } }).input.Cancel?.Channel === 'global' && value === fixtureValue(sample, "input", "Cancel", "Progress")) controller.abort();
      } }); } catch (error) { exception = error; }
    observing = false; return exception;
  };
  if (sample!.input.Warmup) {
    const failure = await run(false); assert.equal(failure, null, 'The real baseline scan must succeed.');
    for (const directory of fixtureValue(sample!.input, "Directories")) await createDirectory(directory);
  }
  return { runtime, database, run: () => run(true), trace, errors, faults: () => faults, programRoot,
    async restart() {
      const schema = database.schemaName;
      await runtime.close();
      database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, max: 1 });
      runtime = await createTestRuntime({ ...runtimeOptions, database });
      return { runtime, database };
    },
    context: { programRoot, mediaRoot: sample!.nativeMediaRoot, expandPath: runtime.library.options.expandPath,
      reversePath: createVirtualPathReverser(requireProgramDataPath(runtime.library.options)) } };
}

for (const scenario of input) test(`postgres: actual global scan ${scenario.Name}`, pg, async t => {
  const sample = native.cases.find((value) => value.name === scenario.Name);
  const start = Date.now();
  const f = await setup(t, sample);
  const retained = await captureUnreadableBranch(scenario.Name, f.database, sample!.nativeMediaRoot);
  const exception = await f.run();
  const end = Date.now();
  assert.equal(exception == null ? null : ['AbortError', 'cancelled'].includes((fixtureValue(exception, "name") as string)) || fixtureValue(exception, "code") === 'cancelled' ? 'cancelled' : 'failed',
    sample!.exception == null ? null : sample!.cancelled ? 'cancelled' : 'failed', (fixtureField(exception, 'stack') as string | Error | undefined));
  assert.equal(f.runtime.libraryScanLifecycle!.isScanRunning, sample!.scanRunning);
  assert.deepEqual(f.trace.filter(e => ['monitor-Stop', 'monitor-Start', 'post-task-begin', 'post-task-end', 'inherited-cleanup-begin', 'inherited-cleanup-committed'].includes(e.action))
    .map(e => [e.action, e.detail?.name ?? null]), sample!.trace.filter((e) => ['monitor-Stop', 'monitor-Start', 'post-task-begin', 'post-task-end', 'inherited-cleanup-begin', 'inherited-cleanup-committed'].includes(((e as { action: string }).action as string)))
    .map((e) => [e.action, e.detail?.name ?? null]));
  assert.equal(f.trace.filter(event => event.action === 'injected-fault').length, sample!.input.Fault ? 1 : 0, 'Named fault actually executes once.');
  const rows = await f.database.rows('BaseItems');
  const playlist = rows.find(row => row.Type.endsWith('.PlaylistsFolder'));
  const sourceDirectory = await stat(path.join(f.programRoot, 'data', 'playlists'), { bigint: true });
  assert.equal(dateText(playlist!.DateCreated), dateText(nativeDateFromUnixNanoseconds(sourceDirectory.birthtimeNs)));
  assert.equal(dateText(playlist!.DateModified), dateText(nativeDateFromUnixNanoseconds(sourceDirectory.mtimeNs)));
  const comparable = retained ? retained.verifyItems(rows, sample!.columns) : rows;
  assert.deepEqual(columns(comparable, f.context, { window: { start, end } }), columns(sample!.columns,
    { programRoot: (sample!.nativeProgramDataPath as undefined | string), mediaRoot: sample!.nativeMediaRoot },
    { window: (sample!.window as undefined | { start: number; end: number; }) }));
  for (const [table, expected] of Object.entries(sample!.relations)) {
    const all = await f.database.rows(table);
    const actual = retained && table === 'AncestorIds' ? retained.verifyAncestors(all) : all;
    const key = (row: ArrayLike<unknown> | { [s: string]: unknown; }) => JSON.stringify(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)));
    const canonical = (entries: import('../../src/database/postgres-contracts.js').PostgresRow[]) => (entries.map((row) => rewrite(row, f.context)) as Array<ArrayLike<unknown> | { [s: string]: unknown; }>).sort((a: ArrayLike<unknown> | { [s: string]: unknown; }, b: ArrayLike<unknown> | { [s: string]: unknown; }) => key(a).localeCompare(key(b)));
    assert.deepEqual(canonical(actual), canonical((expected as import('../../src/database/postgres-contracts.js').PostgresRow[])), table);
  }
  const aggregate = (sample!.trace.filter((e) => fixtureValue(e, "action") === 'provider-OnRefreshProgress' && fixtureValue(e, "detail", "item", "path") === 'program/root') as Array<Record<string, unknown>>).map((e: Record<string, unknown>) => fixtureValue(e.detail, "progress"));
  const actualAggregate = f.trace.filter(e => e.action === 'provider-OnRefreshProgress' && requireFixture(e.detail, "detail").path === 'program/root').map(e => requireFixture(e.detail, "detail").progress);
  assert.deepEqual(actualAggregate.filter(value => (value as number) <= 10), (aggregate as Array<number>).filter((value: number) => value <= 10), 'Raw native early provider phases stay distinct from global observer progress.');
  assert.equal(f.runtime.libraryScanner!.capabilities.completeLibraryScan, true, 'The configured runtime admits the production library scan.');
  await recordCandidate(sample!.name, { window: { start, end }, columns: rows,
    relations: Object.fromEntries(await Promise.all(Object.keys(sample!.relations).map(async table => [table, await f.database.rows(table)]))),
    trace: f.trace, failed: exception != null, scanRunning: f.runtime.libraryScanLifecycle!.isScanRunning });
});

for (const name of ['one-ordinary-directory-tree', 'deep-enumeration-after-baseline'] as const) test(
  'postgres: actual cold root reload and export retarget ' + name, pg, async t => {
  const sample = native.cases.find((value) => value.name === name);
  const f = await setup(t, sample);
  assert.equal(await f.run(), null);
  const before = await f.database.rows('BaseItems');
  const aggregate = before.find(row => row.Type === nativeType('AggregateFolder'));
  const playlist = before.find(row => row.Type.endsWith('.PlaylistsFolder'));
  const storedVirtual = JSON.parse(aggregate!.Data!).VirtualChildren;
  assert.equal(storedVirtual.length, 1);
  assert.equal(playlist!.Path, createVirtualPathReverser(requireProgramDataPath(f.runtime.library.options))(path.join(f.programRoot, 'data', 'playlists')));
  const next = await f.restart();
  const [coldRow] = await next.database.rows('BaseItems', { where: { Id: aggregate!.Id } });
  const cold = deserializeNativeItemData(coldRow.Type, coldRow.Data);
  assert.equal(cold!.VirtualChildren!.length, reader.results[0].virtualChildren);
  const live = await next.runtime.libraryScanHost!.getAggregateFolder();
  assert.equal(live.VirtualChildren!.length, 1);
  const publicItem = (item: NativeItemEntity | null) => ({ Id: idKey(item!.Id), NativeType: item!.NativeType,
    Name: item!.Name, Path: item!.Path, ParentId: idKey(item!.ParentId) });
  await next.runtime.itemCreation!.withItem(aggregate!.Id, loaded => {
    assert.deepEqual(publicItem(loaded), publicItem(live));
    assert.deepEqual(loaded!.VirtualChildren!.map(publicItem), live.VirtualChildren!.map(publicItem));
  });
  await next.runtime.itemCreation!.withItem(playlist!.Id, loaded => {
    assert.deepEqual(publicItem(live.VirtualChildren![0]), publicItem(loaded));
  });
  assert.equal(live.VirtualChildren![0].Path, path.join(f.programRoot, 'data', 'playlists'));
  assert.equal(live.VirtualChildren![0].NativeType, playlist!.Type);
  const after = await next.database.rows('BaseItems');
  assert.deepEqual(after, before, 'Cold initialization and canonical reattachment do not rewrite persisted rows.');
  const sourceContract = { mounts: [{ mountId: 'global-media', identityRoot: sample!.nativeMediaRoot,
    accessRoot: '/global-media', pathStyle: process.platform === 'win32' ? 'windows' : 'posix', caseSensitive: true, returnPolicy: 'required' }] };
  const targetContract = { mounts: [{ ...sourceContract.mounts[0], identityRoot: '/srv/global-scan-media', pathStyle: 'posix' }] };
  const projector = createSqliteExportPathProjector({ sourceContract, targetContract,
    instanceStatePaths: { programData: path.join(f.programRoot, 'data'), metadata: path.join(f.programRoot, 'metadata') } });
  const selfOwners = new Set<string>(); let mediaLocations = 0;
  for (const row of await next.database.rows('BaseItems', { consumer: 'exchange' })) {
    const projected = (projector.projectRow('BaseItems', row) as { Path: { string: () => unknown }; Data: { string: () => string } });
    const originalPath = row.Path?.string();
    if (originalPath?.startsWith(sample!.nativeMediaRoot + path.sep)) {
      assert.equal(projected.Path.string(), '/srv/global-scan-media/' + path.relative(sample!.nativeMediaRoot, originalPath).replaceAll('\\', '/'));
    } else if (idKey(row.Id) === idKey(playlist!.Id)) {
      assert.equal(projected.Path.string(), playlist!.Path, 'Real export retains the exact runtime instance-state placeholder.');
    }
    const type = row.Type?.string();
    const locations = row.Data == null ? [] : JSON.parse(row.Data.string()).PhysicalLocationsList ?? [];
    const projectedLocations = projected.Data == null ? [] : JSON.parse(projected.Data.string()).PhysicalLocationsList ?? [];
    for (const [index, location] of locations.entries()) {
      if ([nativeType('AggregateFolder'), nativeType('CollectionFolder')].includes(type) && location === originalPath) {
        assert.equal(projectedLocations[index], location, 'A native self-location remains an instance-state path.');
        selfOwners.add(type);
      } else if (location.startsWith(sample!.nativeMediaRoot + path.sep)) {
        assert.equal(projectedLocations[index], '/srv/global-scan-media/' + path.relative(sample!.nativeMediaRoot, location).replaceAll('\\', '/'));
        mediaLocations++;
      }
    }
  }
  assert.ok(selfOwners.has(nativeType('CollectionFolder')));
  assert.equal(selfOwners.has(nativeType('AggregateFolder')), Boolean(sample!.input.Warmup), 'The actual warmup root carries its native self-location.');
  assert.ok(mediaLocations > 0, 'The source Data media locations actually exercise explicit retargeting.');
  assert.deepEqual(await next.database.rows('BaseItems'), after, 'The export projection does not mutate the actual PostgreSQL source.');
});
