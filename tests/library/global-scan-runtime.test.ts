import { fixtureNumber, fixtureString, requireProgramDataPath } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';

import { fixtureField } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { ScanItem } from './global-scan-observations.ts';
import type { NativeItemRow } from '../../src/database/postgres-item-query-contracts.js';
import type { NativeItemEntity } from '../../src/library/native-item-entity-contracts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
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
import { currentGlobalScanRuntime, globalScanRuntimeInputBytes } from './fixtures/global-scan-runtime-current/capture.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];
const scenarios: typeof import('./fixtures/global-scan-runtime/input.json') = JSON.parse(globalScanRuntimeInputBytes.toString('utf8'));
const nativeType = (name: string) => 'MediaBrowser.Controller.Entities.' + name;
const pg = { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES };
const json = (value: unknown) => JSON.stringify(value, (_, entry) => typeof entry === 'bigint' ? JSON.rawJSON(String(entry)) : entry, 2) + '\n';
const coldCases = ['one-ordinary-directory-tree', 'deep-enumeration-after-baseline'];
const actualNativeRun = currentGlobalScanRuntime;

test('global scan executes all eighteen actual native scenarios and retains independent reader and release evidence', async () => {
  const { cases } = await actualNativeRun();
  assert.equal(cases.length, 18);
  for (const sample of cases) {
    assert.ok(sample.columns.every((row: {}) => Object.keys(row).length === 72));
    assert.equal(sample.trace.filter((event: { action: string }) => event.action === 'injected-fault').length, sample.input.Fault ? 1 : 0);
    const release = JSON.parse(await readFile(path.join(sample.nativeCaseRoot, 'release.json'), 'utf8'));
    assert.deepEqual(release, { completed: true, resources: ['scheduler', 'provider', 'plugins', 'services', 'cache-and-tokens'] });
    if (coldCases.includes(sample.name)) {
      assert.ok(sample.reader, sample.name);
      assert.equal(sample.reader.actualBaseItemRepositoryReader, true); assert.equal(sample.reader.actualSqliteSource, true);
      assert.deepEqual(sample.reader.results.map((value: { Name: unknown; virtualChildren: unknown }) => [value.Name, value.virtualChildren]), [
        ['actual-persisted-aggregate', 0], ['folder-IsRoot-extra', 0], ['readonly-container-invalid-token', 0]]);
      for (const observed of sample.reader.results) assert.deepEqual(JSON.parse(observed.serializedData).VirtualChildren, []);
    }
  }
});

interface ScanRoots {
  programRoot: string;
  mediaRoot: string;
}

type RowProjection = ScanRoots & {
  expandPath?(path: string): string;
  reversePath?(path: string): string;
};

function rewrite(value: unknown, context: ScanRoots): unknown {
  if (Array.isArray(value)) return value.map(entry => rewrite(entry, context));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, rewrite(entry, context)]));
  if (typeof value === 'bigint') {
    assert.ok(value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER),
      'The scalar comparison must preserve every native integer.');
    return Number(value);
  }
  if (typeof value !== 'string') return value;
  let text = value;
  for (const [from, to] of [[context.programRoot, '$PROGRAM'], [context.mediaRoot, '$MEDIA']]) {
    text = text.replaceAll(from, to).replaceAll(from.replaceAll('\\', '/'), to);
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(text)) return idKey(text);
  return text.replaceAll('\\', '/');
}

function columns(rows: readonly (ScanItem | NativeItemRow)[], context: RowProjection,
  { window }: { window?: { start: number; end: number } } = {}) {
  return rows.filter(row => row.Type !== 'PLACEHOLDER').map(row => Object.fromEntries(tableDefinition('BaseItems').columns.map(column => {
    let value = fixtureField(row, column.name);
    if (value == null) return [column.name, null];
    if (column.name === 'Data') {
      const data = JSON.parse(fixtureString(value));
      if (data.DateLastSaved != null) {
        if (row.DateLastSaved == null) {
          assert.equal(dateText(data.DateLastSaved), '0001-01-01T00:00:00.0000000Z', 'An unsaved entity preserves its actual minimum Data clock.');
        } else {
          assert.equal(dateText(data.DateLastSaved), dateText(row.DateLastSaved), 'Data and SQL save clocks agree.');
          data.DateLastSaved = '$SAVE_CLOCK';
        }
      }
      if (row.Type === nativeType('AggregateFolder') && Object.hasOwn(data, 'VirtualChildren')) {
        assert.equal(deserializeNativeItemData(row.Type, value)!.VirtualChildren!.length, 0,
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
      const expanded = context.expandPath(fixtureString(value));
      assert.ok(context.reversePath);
      assert.equal(context.reversePath(expanded), value, 'Persistent path is exactly the real reverse-path mapping of its expanded read.');
      value = expanded;
    }
    if (column.clrType.replace('?', '') === 'bool') value = Boolean(value);
    return [column.name, rewrite(value, context)] as const;
  }))).sort((a, b) => (fixtureValue(a, "Id") as string).localeCompare((b.Id as string)));
}

async function setup(t: import('node:test').TestContext, sample: Awaited<ReturnType<typeof actualNativeRun>>['cases'][number]) {
  const programRoot = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-global-scan-'));
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | Awaited<ReturnType<typeof PostgresDatabase.open>>;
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
  database = await createPostgresTestDatabase(null, 'global_scan', { max: 1 });
  const identityStyle = process.platform === 'win32' ? 'windows' : 'posix';
  const identityPath = identityStyle === 'windows' ? path.win32 : path.posix;
  const toIdentity = (relative: string) => identityPath.join(sample.nativeMediaRoot, relative);
  const relativeIdentity = (filename: string | null | undefined) => filename == null ? null : filename.startsWith(sample.nativeMediaRoot)
    ? 'media/' + identityPath.relative(sample.nativeMediaRoot, filename).replaceAll('\\', '/')
    : filename.startsWith(programRoot) ? 'program/' + path.relative(programRoot, filename).replaceAll('\\', '/') : filename;
  storage.registerType('memory', options => new MemoryStorageAdapter(options!));
  const adapter = await storage.createInstance('global-media', 'memory', { pageSize: 32 });
  const vfs = new VirtualFileSystem(storage);
  vfs.mount({ path: '/global-media', instanceId: 'global-media', capabilities: {} });
  const identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: sample.nativeMediaRoot, accessRoot: '/global-media', style: identityStyle, returnAccess: 'Actual global scan differential fixture' });
  const createDirectory = async (relative: string) => {
    let current = '';
    for (const part of relative.replaceAll('\\', '/').split('/').filter(Boolean)) {
      current += '/' + part;
      try { await adapter.mkdir!(current); } catch (error) { if (failureProperty(error, 'code') !== 'already-exists') throw error; }
    }
  };
  for (const directory of fixtureValue(sample, "input", "Warmup") ? sample.input.InitialDirectories : sample.input.Directories) await createDirectory(directory);
  for (const library of sample.input.Libraries) {
    const libraryPath = path.join(programRoot, 'root', 'default', library.Name);
    await mkdir(libraryPath, { recursive: true });
    for (const [index, relative] of library.Locations.entries()) {
      await createDirectory(relative);
      await writeFile(path.join(libraryPath, `location-${String(index).padStart(2, '0')}.mblink`), toIdentity(relative));
    }
    if (library.CollectionType) await writeFile(path.join(libraryPath, library.CollectionType + '.collection'), '');
    await writeFile(path.join(libraryPath, 'options.xml'), '<LibraryOptions><SaveLocalMetadata>false</SaveLocalMetadata><EnablePhotos>true</EnablePhotos></LibraryOptions>');
  }
  const ignoreIdentityMap = await knownAncestorIgnoreIdentityMap({ registry: storage, vfs, identityMap, identityRoots: [sample.nativeMediaRoot] });
  const errors: unknown[] = [], trace: Array<{ action: string; detail?: { name?: string; path?: null | string; progress?: number ; action?: string; detail?: undefined | { kind?: string; path?: null | string; items?: unknown; id?: string; name?: string; progress?: number; }; } }> = [], controller = new AbortController();
  let observing = false, faults = 0;
  const add = (action: string, detail?: { kind?: string; path?: null | string; items?: unknown; id?: string; name?: string; progress?: number }) => { if (observing) trace.push({ action, detail }); };
  const runtimeOptions = { vfs, identityMap, ignoreIdentityMap, programDataPath: programRoot,
    configuration: { UICulture: 'en-US', MetadataCountryCode: 'US', IsStartupWizardCompleted: true, EnableCaseSensitiveItemIds: true, LibraryScanFanoutConcurrency: 1 },
    serverId: 'global-scan-oracle', onError: (error: unknown) => errors.push(error) };
  runtime = await createTestRuntime({ ...runtimeOptions, database });
  // The native host explicitly registers no external metadata providers or
  // savers. Use the actual plugin lifecycle to preserve that test control.
  for (const id of ['nfo', 'tmdb']) await runtime.plugins.setEnabled(id, false);
  const fault = (kind: string, filename: string | null) => {
    const requested = sample.input.Fault;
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
    const batch = [...items];
    for (const item of batch) fault('save-before', item.Path);
    const result = await saveItems(batch, options);
    add('save-committed', { items: batch.map(item => ({ path: relativeIdentity(item.Path), type: item.NativeType })) });
    return result;
  };
  const refresh = runtime.metadata!.refresh.bind(runtime.metadata);
  runtime.metadata!.refresh = async (reference, options) => {
    const id = typeof reference === 'string' ? reference : reference.Id;
    const targetPath = sample.input.Fault?.Kind === 'metadata-after' ? toIdentity(sample.input.Fault.Path) : null;
    const targetId = targetPath && getNewItemId(targetPath, nativeType('Folder'), { programDataPath: programRoot, enableCaseSensitiveItemIds: true });
    add('metadata-begin', { id });
    const result = await refresh(reference, options);
    add('metadata-completed', { id });
    if (targetId && idKey(targetId) === idKey(id)) fault('metadata-after', targetPath); return result;
  };
  runtime.libraryMonitor!.stop = async () => add('monitor-Stop');
  runtime.libraryMonitor!.start = async () => add('monitor-Start');
  const tasks = runtime.libraryScanLifecycle!.postScanTasks;
  tasks.splice(0, tasks.length,
    ...['A', 'B'].map<NonNullable<(typeof tasks)[number]>>(name => ({ name, async run({ signal, reportProgress }) {
      add('post-task-begin', { name }); signal?.throwIfAborted(); reportProgress(25); reportProgress(100); add('post-task-end', { name });
    } })));
  const inherited = runtime.libraryScanHost!.updateInheritedValues.bind(runtime.libraryScanHost);
  runtime.libraryScanHost!.updateInheritedValues = async () => {
    add('inherited-cleanup-begin'); await inherited(); add('inherited-cleanup-committed');
  };
  runtime.refreshes.on('RefreshProgress', ({ Item, Progress }) => {
    const filename = fixtureField(Item, 'Path');
    assert.ok(filename == null || typeof filename === 'string');
    add('provider-OnRefreshProgress', { path: relativeIdentity(filename), progress: Progress });
    const cancel = sample.input.Cancel;
    if (observing && cancel?.Channel === 'provider' && cancel.Progress === Progress
      && (cancel.Path === '@aggregate' ? fixtureValue(Item, "NativeType") === nativeType('AggregateFolder') : filename === toIdentity(cancel.Path))) controller.abort();
  });
  const run = async (active: boolean) => {
    observing = active;
    if (active && sample.input.Cancel?.Channel === 'initial') controller.abort();
    let exception = null;
    try { await runtime.libraryScanLifecycle!.run({ signal: active ? controller.signal : undefined,
      reportProgress: (value) => {
        add('global-progress', { progress: value });
        if (active && sample.input.Cancel?.Channel === 'global' && value === sample.input.Cancel.Progress) controller.abort();
      } }); } catch (error) { exception = error; }
    observing = false; return exception;
  };
  if (sample.input.Warmup) {
    const failure = await run(false); assert.equal(failure, null, 'The real baseline scan must succeed.');
    for (const directory of (sample.input.RemoveDirectories ?? [])) await adapter.delete!('/' + directory, { recursive: true });
    for (const directory of sample.input.Directories) await createDirectory(directory);
  }
  return { runtime, database, run: () => run(true), trace, errors, faults: () => faults, programRoot,
    async restart() {
      const schema = database.schemaName;
      await runtime.close();
      database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, max: 1 });
      runtime = await createTestRuntime({ ...runtimeOptions, database });
      return { runtime, database };
    },
    context: { programRoot, mediaRoot: sample.nativeMediaRoot, expandPath: runtime.library.options.expandPath,
      reversePath: createVirtualPathReverser(requireProgramDataPath(runtime.library.options)) } };
}

for (const input of scenarios) test(`postgres: same-platform actual global scan ${input.Name}`, pg, async t => {
  const { cases, output } = await actualNativeRun(), sample = cases.find(entry => entry.name === input.Name);
  assert.ok(sample, input.Name);
  const start = Date.now();
  const f = await setup(t, sample);
  const retained = await captureUnreadableBranch(input.Name, f.database, sample.nativeMediaRoot);
  const exception = (await f.run() as { name: unknown; code: unknown; message: unknown });
  const end = Date.now();
  const rows = await f.database.rows('BaseItems');
  const captured = { name: sample.name, exception: exception && { name: exception.name, code: exception.code, message: exception.message },
    start, end, programRoot: f.programRoot, mediaRoot: sample.nativeMediaRoot, rows, trace: f.trace, relations: {} as Partial<Record<string, import('../../src/database/postgres-contracts.js').PostgresRow[]>> };
  for (const table of Object.keys(sample.relations)) captured.relations[table] = await f.database.rows(table);
  await writeFile(path.join(output, sample.name + '-candidate.json'), json(captured));
  const outcome = exception == null ? 'success' : exception.code === 'cancelled' || exception.name === 'AbortError' ? 'cancelled' : 'failed';
  assert.equal(outcome, sample.exception == null ? 'success' : sample.cancelled ? 'cancelled' : 'failed', (fixtureField(exception, 'stack') as string | Error | undefined));
  assert.equal(f.runtime.libraryScanLifecycle!.isScanRunning, sample.scanRunning);
  assert.deepEqual(f.trace.filter(e => ['monitor-Stop', 'monitor-Start', 'post-task-begin', 'post-task-end', 'inherited-cleanup-begin', 'inherited-cleanup-committed'].includes(e.action))
    .map(e => [e.action, e.detail?.name ?? null]), sample.trace.filter((e: { action: string }) => ['monitor-Stop', 'monitor-Start', 'post-task-begin', 'post-task-end', 'inherited-cleanup-begin', 'inherited-cleanup-committed'].includes(e.action))
    .map((e: { action: unknown; detail: { name?: unknown } }) => [e.action, e.detail?.name ?? null]));
  assert.equal(f.trace.filter(event => event.action === 'injected-fault').length, sample.input.Fault ? 1 : 0, 'Named fault actually executes once.');
  const playlist = rows.find(row => row.Type.endsWith('.PlaylistsFolder'));
  const sourceDirectory = await stat(path.join(f.programRoot, 'data', 'playlists'), { bigint: true });
  assert.equal(dateText(playlist!.DateCreated), dateText(nativeDateFromUnixNanoseconds(sourceDirectory.birthtimeNs)));
  assert.equal(dateText(playlist!.DateModified), dateText(nativeDateFromUnixNanoseconds(sourceDirectory.mtimeNs)));
  const comparable = retained ? retained.verifyItems(rows, sample.columns) : rows;
  assert.deepEqual(columns(comparable, f.context, { window: { start, end } }), columns(sample.columns,
    { programRoot: sample.nativeProgramDataPath, mediaRoot: sample.nativeMediaRoot },
    { window: sample.window }));
  for (const [table, expected] of Object.entries(sample.relations)) {
    const all = await f.database.rows(table);
    const actual = retained && table === 'AncestorIds' ? retained.verifyAncestors(all) : all;
    const key = (row: ArrayLike<unknown> | { [s: string]: unknown; }) => JSON.stringify(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)));
    const canonical = (entries: import('../../src/database/postgres-contracts.js').PostgresRow[]) => (entries.map((row) => rewrite(row, f.context)) as Array<ArrayLike<unknown> | { [s: string]: unknown; }>).sort((a: ArrayLike<unknown> | { [s: string]: unknown; }, b: ArrayLike<unknown> | { [s: string]: unknown; }) => key(a).localeCompare(key(b)));
    assert.deepEqual(canonical(actual), canonical((expected as import('../../src/database/postgres-contracts.js').PostgresRow[])), table);
  }
  const aggregate = sample.trace.filter(event => event.action === 'provider-OnRefreshProgress'
    && fixtureField(event.detail.item, 'path') === 'program/root').map(event => fixtureNumber(event.detail, 'progress'));
  const actualAggregate = f.trace.filter(event => event.action === 'provider-OnRefreshProgress'
    && event.detail?.path === 'program/root').map(event => fixtureNumber(event.detail, 'progress'));
  assert.deepEqual(actualAggregate.filter(value => value <= 10), aggregate.filter(value => value <= 10),
    'Raw native early provider phases stay distinct from global observer progress.');
  assert.equal(f.runtime.libraryScanner!.capabilities.completeLibraryScan, true, 'The configured runtime admits the production library scan.');
  await writeFile(path.join(output, sample.name + '-comparison.json'), json({ passed: true }));
});

for (const name of coldCases) test(
  'postgres: same-platform actual cold root reload and export retarget ' + name, pg, async t => {
  const { cases } = await actualNativeRun(), sample = cases.find(value => value.name === name);
  assert.ok(sample, name);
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
  assert.ok(sample.reader, sample.name);
  assert.equal(cold!.VirtualChildren!.length, sample.reader.results[0].virtualChildren,
    'The actual persisted-data reader retains the independently probed Native read contract.');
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
  const identityPath = process.platform === 'win32' ? path.win32 : path.posix;
  const sourceContract = { mounts: [{ mountId: 'global-media', identityRoot: sample.nativeMediaRoot,
    accessRoot: '/global-media', pathStyle: process.platform === 'win32' ? 'windows' : 'posix', caseSensitive: true, returnPolicy: 'required' }] };
  const targetContract = { mounts: [{ ...sourceContract.mounts[0], identityRoot: '/srv/global-scan-media', pathStyle: 'posix' }] };
  const projector = createSqliteExportPathProjector({ sourceContract, targetContract,
    instanceStatePaths: { programData: path.join(f.programRoot, 'data'), metadata: path.join(f.programRoot, 'metadata') } });
  const selfOwners = new Set<string>(); let mediaLocations = 0;
  for (const row of await next.database.rows('BaseItems', { consumer: 'exchange' })) {
    const projected = (projector.projectRow('BaseItems', row) as { Path: { string: () => unknown }; Data: { string: () => string } });
    const originalPath = row.Path?.string();
    if (originalPath?.startsWith(sample.nativeMediaRoot + identityPath.sep)) {
      assert.equal(projected.Path.string(), '/srv/global-scan-media/' + identityPath.relative(sample.nativeMediaRoot, originalPath).replaceAll('\\', '/'));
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
      } else if (location.startsWith(sample.nativeMediaRoot + identityPath.sep)) {
        assert.equal(projectedLocations[index], '/srv/global-scan-media/' + identityPath.relative(sample.nativeMediaRoot, location).replaceAll('\\', '/'));
        mediaLocations++;
      }
    }
  }
  assert.ok(selfOwners.has(nativeType('CollectionFolder')));
  assert.equal(selfOwners.has(nativeType('AggregateFolder')), Boolean(sample.input.Warmup), 'The actual warmup root carries its native self-location.');
  assert.ok(mediaLocations > 0, 'The source Data media locations actually exercise explicit retargeting.');
  assert.deepEqual(await next.database.rows('BaseItems'), after, 'The export projection does not mutate the actual PostgreSQL source.');
});
