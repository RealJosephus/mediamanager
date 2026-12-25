import { fixtureArray, fixtureField, fixtureObject, fixtureRows, fixtureString, requireFixture } from '../helpers/required-fixture.ts';

import { failureProperty } from '../../src/core/operation-failure.js';

import type { NativeItemLease } from '../../src/library/native-item-entity-contracts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createUnstartedTestRuntime } from '../helpers/runtime.ts';
import { tableDefinition } from '../../src/database/model.js';
import { parseLosslessJson } from '../../src/core/json.js';
import { dateText, EMPTY_ID, idKey } from '../../src/library/records.js';
import { nativeGuid } from '../../src/users/native.js';
import { createMetadataChildren } from '../../src/library/metadata-children.js';
import { cachedFolderChildrenSnapshot, setFolderChildren } from '../../src/library/folder-cache.js';
import { isSaverEnabled, ItemUpdateType } from '../../src/metadata/save-manager.js';
import { fixturePathStyle } from '../library/fixture-state-path.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';

const inputFile = new URL('../library/fixtures/post-scan-composition/series-cleanup-input.json', import.meta.url);
const hash = (value: NonSharedBuffer | Buffer<ArrayBuffer>) => createHash('sha256').update(value).digest('hex');
const columns = tableDefinition('BaseItems').columns;
const relationNames = ['AncestorIds', 'LinkedChildren', 'ItemValues', 'ItemValuesMap',
  'MediaStreamInfos', 'AttachmentStreamInfos', 'MediaSegments'] as const;
const id = (number: number) => 'ba400000-0000-0000-0000-' + String(number).padStart(12, '0');
const json = (value: unknown) => JSON.stringify(value, (_, entry) => typeof entry === 'bigint' ? JSON.rawJSON(String(entry)) : entry, 2) + '\n';

function project(value: unknown, root: string): unknown {
  if (Array.isArray(value)) return value.map(entry => project(entry, root));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, project(entry, root)]));
  if (typeof value === 'bigint') { assert.ok(Number.isSafeInteger(Number(value))); return Number(value); }
  if (typeof value !== 'string') return value;
  if (/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/iu.test(value)) return idKey(value);
  if (value === root || value.startsWith(root + path.sep)) return '$PROGRAM' + value.slice(root.length).replaceAll('\\', '/');
  return value;
}

function projectRows(rows: readonly object[], initial: readonly object[], root: string, start: number, end: number,
  expandPath = (value: string): string => value) {
  const initialById = new Map(initial.map(row => [idKey(fixtureField(row, 'Id')), row]));
  const results: Record<string, unknown>[] = [];
  for (const row of rows) {
    const before = initialById.get(idKey(fixtureField(row, 'Id')));
    if (!before) continue;
    const saved = dateText(fixtureField(row, 'DateLastSaved'));
    const saveChanged = saved !== dateText(fixtureField(before, 'DateLastSaved'));
    results.push(Object.fromEntries(columns.map(column => {
      let value = fixtureField(row, column.name);
      if (value == null) return [column.name, null];
      if (column.name === 'Data') {
        const data = fixtureObject(parseLosslessJson(fixtureString(row, 'Data')));
        if (saveChanged && data.DateLastSaved != null) {
          assert.equal(dateText(data.DateLastSaved), saved);
          data.DateLastSaved = '$DateLastSaved';
        }
        value = data;
      } else if (column.clrType.includes('DateTime')) {
        const date = dateText(value);
        value = date;
        if (date !== dateText(fixtureField(before, column.name))) {
          assert.ok(['DateLastSaved', 'DateLastRefreshed'].includes(column.name), 'Unexpected changed clock: ' + column.name);
          assert.ok(date);
          const instant = Date.parse(date);
          assert.ok(instant >= start - 1000 && instant <= end + 1000, 'The changed ' + column.name + ' belongs to the actual operation.');
          value = '$' + column.name;
        }
      } else if (column.name === 'Path') value = expandPath(fixtureString(row, 'Path'));
      else if (column.clrType.replace('?', '') === 'bool') value = Boolean(value);
      return [column.name, project(value, root)];
    })));
  }
  return results.sort((left, right) => fixtureString(left, 'Id').localeCompare(fixtureString(right, 'Id')));
}

async function files(root: string) {
  const result: Array<{ path: string; bytes: number; sha256: string; content: string }> = [] as { path: string; bytes: number; sha256: string; content: string; }[];
  const visit = async (directory: string) => {
    let entries: import('node:fs').Dirent<string>[];
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      assert.equal(entry.isSymbolicLink(), false);
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(filename);
      else if (entry.isFile()) {
        const bytes = await readFile(filename);
        result.push({ path: path.relative(root, filename).replaceAll('\\', '/'), bytes: bytes.length,
          sha256: hash(bytes), content: bytes.toString('base64') });
      }
    }
  };
  await visit(path.join(root, 'metadata')); await visit(path.join(root, 'data'));
  return result.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

test('postgres: actual Series cleanup promotes a linked episode and reroutes its Playlist through ordinary deletion', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES || !process.env.MEDIAMANAGER_JELLYFIN_DLL, timeout: 180000
}, async t => {
  const inputBytes = await readFile(inputFile), scenario = (JSON.parse(inputBytes.toString('utf8')) as typeof import('../library/fixtures/post-scan-composition/series-cleanup-input.json'))[0];
  const output = path.join(validationOutputRoot(), 'series-cleanup-runtime-' + randomUUID());
  const receipt = await recordOracle({ project: 'tests/library/fixtures/post-scan-composition/Oracle.csproj', output,
    args: [fileURLToPath(inputFile), '{output}/native.json', '{output}/cases'] });
  const nativeBytes = await readFile(path.join(output, 'native.json'));
  const native = fixtureObject(parseLosslessJson(nativeBytes.toString('utf8')));
  assert.equal(receipt.passed, true);
  assert.equal(native.inputSha256, hash(inputBytes));
  assert.equal(receipt.outputs.find(file => path.basename(file.filename) === 'native.json')?.sha256, hash(nativeBytes));
  assert.ok(fixtureRows(native, 'assemblies').some(assembly => assembly.name === 'jellyfin' && assembly.sha256 === receipt.jellyfinDll?.sha256));
  const results = fixtureRows(native, 'results');
  assert.equal(results.length, 1);
  const expected = fixtureObject(results[0], 'observation');
  const nativeBefore = fixtureObject(expected, 'before'), nativeAfter = fixtureObject(expected, 'after');
  const configuration = fixtureObject(expected, 'configurationControls');
  const recordingControls = fixtureObject(expected, 'recordingControls');
  const episodes = fixtureRows(recordingControls, 'episodes');
  const before = fixtureObject(nativeBefore, 'sql', 'result'), after = fixtureObject(nativeAfter, 'sql', 'result');
  const trace = fixtureRows(nativeAfter, 'trace');
  const removals = fixtureRows(nativeAfter, 'removal');
  const nativeRoot = fixtureString(expected, 'programRoot');
  assert.equal(expected.Name, scenario.Name);
  assert.deepEqual(expected.SeriesCleanup, scenario.SeriesCleanup);
  assert.equal(nativeAfter.exception, null);
  assert.deepEqual(results[0].release, { completed: true, resources: ['scheduler', 'provider', 'recordings', 'media-sources', 'plugins', 'services', 'cache-and-tokens'] });
  assert.deepEqual(expected.providerControls, { metadataProviders: [], imageProviders: [], metadataSavers: [] });
  assert.equal(recordingControls.managerType, 'Jellyfin.LiveTv.Recordings.RecordingsManager');
  assert.deepEqual(episodes.map(episode => ({ ...episode, id: idKey(episode.id) })),
    [3, 4].map(number => ({ id: idKey(id(number)), activeRecording: false, sourceType: 'Library' })));
  assert.deepEqual(expected.mediaServices, {
    sources: 'Emby.Server.Implementations.Library.MediaSourceManager',
    segments: 'Jellyfin.Server.Implementations.MediaSegments.MediaSegmentManager'
  });
  assert.deepEqual(configuration, { preferredMetadataLanguage: 'en' });
  for (const table of ['MediaStreamInfos', 'AttachmentStreamInfos', 'MediaSegments']) assert.deepEqual(before[table], [],
    'The metadata-only fixture has no probed media or extracted segment state.');
  const beforeItems = fixtureRows(before, 'BaseItems'), afterItems = fixtureRows(after, 'BaseItems');
  const initialIds = new Set(fixtureArray(expected, 'fixtureIds').map(idKey));
  assert.equal(initialIds.size, 5);
  const nativeEpisode = requireFixture(beforeItems.find(row => idKey(row.Id) === idKey(id(3))), 'native episode before cleanup');
  assert.equal(nativeEpisode.IndexNumber, null);
  assert.equal(Boolean(nativeEpisode.IsVirtualItem), true);
  const beforeLinks = fixtureRows(before, 'LinkedChildren');
  assert.ok(beforeLinks.some(row => idKey(row.ParentId) === idKey(id(3)) && idKey(row.ChildId) === idKey(id(4)) && row.ChildType === 3));
  assert.ok(beforeLinks.some(row => idKey(row.ParentId) === idKey(id(5)) && idKey(row.ChildId) === idKey(id(3)) && row.ChildType === 0));
  assert.equal(afterItems.some(row => idKey(row.Id) === idKey(id(3))), false);
  const promoted = afterItems.find(row => idKey(row.Id) === idKey(id(4)));
  assert.ok(promoted); assert.ok(promoted.PrimaryVersionId == null || idKey(promoted.PrimaryVersionId) === idKey(EMPTY_ID));
  const nativePlaylist = fixtureArray(nativeAfter, 'playlistLinks').map(idKey);
  assert.equal(nativeAfter.removedLookupAbsent, true);
  assert.deepEqual(nativePlaylist, [idKey(id(4))]);
  assert.equal(nativeBefore.parentUserDataPresent, true);
  const nativeRemovals = removals.map(({ id: removedId, parentId, parentChildrenCleared, parentUserDataCleared }) =>
    ({ id: idKey(removedId), parentId: idKey(parentId), parentChildrenCleared, parentUserDataCleared }));
  assert.deepEqual(nativeRemovals, [{ id: idKey(id(3)), parentId: idKey(id(2)), parentChildrenCleared: true, parentUserDataCleared: true }]);
  const nativeErrors = trace.filter(event => event.action === 'log' && ['Error', 'Critical'].includes(fixtureString(event, 'detail', 'level')));
  assert.deepEqual(nativeErrors, [], 'An internally logged native failure is not a passing cleanup.');
  const nativeDeletion = trace.find(event => event.action === 'delete-begin');
  assert.ok(nativeDeletion);
  assert.ok(fixtureRows(nativeDeletion, 'detail', 'sql', 'result', 'LinkedChildren').some(row => idKey(row.ParentId) === idKey(id(5))
    && idKey(row.ChildId) === idKey(id(4))), 'Playlist rerouting precedes native SQL deletion.');

  const programRoot = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-series-cleanup-'));
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, runtime: Awaited<ReturnType<typeof createUnstartedTestRuntime>>;
  const owners: NativeItemLease[] = [];
  t.after(async () => {
    const errors = [], released: Array<string> = [];
    for (const [name, close] of [['owners', () => { for (const owner of owners) owner.release(); }],
      ['runtime', () => runtime?.close()], ['database', () => dropPostgresTestDatabase(database)], ['program-root', async () => {
        assert.equal(path.dirname(path.resolve(programRoot)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(programRoot).startsWith('mediamanager-series-cleanup-'));
        await rm(programRoot, { recursive: true, force: true });
      }]] satisfies [unknown, unknown][]) try { await close(); released.push(name); } catch (error) { errors.push(error); }
    await writeFile(path.join(output, 'cleanup.json'), json({ completed: errors.length === 0, released,
      databaseClosed: database?.closed ?? null, errors: errors.map(error => failureProperty(error, 'stack') ?? String(error)) }), { flag: 'wx' });
    if (errors.length) throw new AggregateError(errors, 'Series cleanup fixture failed to release resources.');
  });
  const mediaRoot = path.join(programRoot, 'data', 'series-cleanup-media');
  await mkdir(mediaRoot, { recursive: true });
  const storageConfiguration = path.join(programRoot, 'storage.json');
  await writeFile(storageConfiguration, json({
    instances: [{ id: 'series-media', type: 'local', config: { root: mediaRoot, writable: true } }],
    mounts: [{ path: '/series-media', instanceId: 'series-media', capabilities: {} }],
    prefixes: [{ identityRoot: mediaRoot, accessRoot: '/series-media', style: fixturePathStyle,
      returnAccess: 'Actual isolated source bytes retained by metadata-only deletion.', purpose: 'library' }]
  }));
  database = await createPostgresTestDatabase(null, 'series_cleanup', { max: 1 });
  const errors: unknown[] = [];
  runtime = await createUnstartedTestRuntime({ database, programDataPath: programRoot,
    configurationDirectoryPath: path.join(programRoot, 'config'), storageConfiguration, serverId: 'series-cleanup',
    configuration: { UICulture: 'en-US', MetadataCountryCode: 'US', PreferredMetadataLanguage: 'en', IsStartupWizardCompleted: true,
      EnableCaseSensitiveItemIds: true, EnableNormalizedItemByNameIds: true, LibraryScanFanoutConcurrency: 1,
      DisabledMetadataSavers: ['Emby Xml'] },
    onError: error => errors.push(failureProperty(error, 'stack') ?? String(error)) });
  // The native harness admits the library scheduler without starting background maintenance.
  assert.ok(!runtime.tasks.initialized);
  for (const plugin of runtime.plugins.list()) {
    if (plugin.extensions.includes('metadata') && plugin.id !== 'local-xml') await runtime.plugins.setEnabled(plugin.id, false);
  }
  const providers = runtime.metadata!.registry.plugins().flatMap(extension => extension.providers);
  const providerControls = { storageTypes: runtime.plugins.entries('storage').map(extension => extension.type).sort(),
    externalMetadataPlugins: runtime.plugins.entries('metadata').map(extension => extension.id),
    relevantProviders: providers.filter(provider => ['local', 'remote', 'custom', 'image'].includes(provider.kind)
      && provider.itemTypes.some((type) => type === '*' || type === 'Series'))
      .map(({ id, kind, itemTypes }) => ({ id, kind, itemTypes })),
    registeredSavers: providers.filter(provider => provider.kind === 'saver'
      && provider.itemTypes.some((type) => ['*', 'Series', 'Season', 'Episode', 'Playlist'].includes(type)))
      .map(({ id, name, itemTypes }) => ({ id, name, itemTypes })) };
  await writeFile(path.join(output, 'provider-controls.json'), json(providerControls), { flag: 'wx' });
  assert.ok(providerControls.storageTypes.includes('local'));
  assert.deepEqual(providerControls.externalMetadataPlugins, ['local-xml']); assert.deepEqual(providerControls.relevantProviders, []);
  assert.deepEqual(providerControls.registeredSavers, [{ id: 'PlaylistXmlSaver', name: 'Emby Xml', itemTypes: ['Playlist'] }]);
  const rebase = (value: unknown) => typeof value === 'string' ? value.replaceAll(nativeRoot, programRoot)
    .replaceAll(JSON.stringify(nativeRoot).slice(1, -1), JSON.stringify(programRoot).slice(1, -1)) : value;
  const relevant = <Row extends object>(table: string, rows: readonly Row[]) => table === 'AncestorIds'
    ? rows.filter(row => initialIds.has(idKey(fixtureField(row, 'ItemId'))))
    : table === 'LinkedChildren' ? rows.filter(row => initialIds.has(idKey(fixtureField(row, 'ParentId')))
      || initialIds.has(idKey(fixtureField(row, 'ChildId')))) : rows;
  await runtime.store.transaction(async db => {
    for (const row of beforeItems.filter(row => initialIds.has(idKey(row.Id)))) {
      assert.deepEqual(Object.keys(row).sort(), columns.map(column => column.name).sort());
      await db.insert('BaseItems', Object.fromEntries(columns.map(column => {
        let value = rebase(row[column.name]);
        if (value != null && column.clrType.includes('Guid')) value = nativeGuid(value);
        return [column.name, value];
      })));
    }
    for (const table of relationNames) for (const row of relevant(table, fixtureRows(before, table))) await db.insert(table,
      Object.fromEntries(tableDefinition(table).columns.map(column => {
        const value = rebase(row[column.name]);
        return [column.name, value != null && column.clrType.includes('Guid') ? nativeGuid(value) : value];
      })));
  });
  const beforeFiles = fixtureRows(nativeBefore, 'files');
  for (const file of beforeFiles) {
    const relativePath = fixtureString(file, 'path');
    assert.ok(relativePath.startsWith('metadata/') || relativePath.startsWith('data/'));
    const filename = path.resolve(programRoot, relativePath), relative = path.relative(programRoot, filename);
    assert.ok(relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
    const bytes = Buffer.from(fixtureString(file, 'content'), 'base64'); assert.equal(hash(bytes), file.sha256);
    await mkdir(path.dirname(filename), { recursive: true }); await writeFile(filename, bytes, { flag: 'wx' });
  }
  assert.deepEqual(await files(programRoot), beforeFiles);
  // The separately installed XML saver remains registered. Match the native host's empty
  // saver set through actual configuration and selection, not registry removal.
  const saverControls: Array<{ id: string; enabled: Array<{ id: string; reason: string; }> }> = [] as { id: string; enabled: { id: string; reason: string; }[]; }[];
  for (const number of [1, 2, 3, 4, 5]) {
    const loaded = await runtime.metadata!.loadContext(id(number));
    try {
      const enabled: Array<{ id: string; reason: string }> = [] as { id: string; reason: string; }[];
      assert.deepEqual(loaded.globalOptions.DisabledMetadataSavers, ['Emby Xml']);
      assert.equal(loaded.item.MetadataLanguage, configuration.preferredMetadataLanguage,
        'Series grouping uses the same actual inherited metadata language as the native host.');
      for (const saver of runtime.metadata!.registry.discover({ ...loaded, kind: 'saver' })) {
        for (const [reason, value] of Object.entries(ItemUpdateType)) if (await isSaverEnabled(saver, loaded.item, value, loaded)) {
          enabled.push({ id: saver.id, reason });
        }
      }
      saverControls.push({ id: idKey(loaded.item.Id), enabled });
    } finally { await loaded.dispose(); }
  }
  await writeFile(path.join(output, 'saver-controls.json'), json(saverControls), { flag: 'wx' });
  assert.deepEqual(saverControls, [1, 2, 3, 4, 5].map(number => ({ id: idKey(id(number)), enabled: [] })));
  const creator = runtime.itemCreation;
  const season = await creator!.getItemById(id(2)), playlist = await creator!.getItemById(id(5));
  for (const item of [season, playlist]) owners.push(creator!.retainItem(item!));
  const childFactory = createMetadataChildren({ store: runtime.store, library: runtime.library, linkedChildren: runtime.linkedChildren });
  const childSequence = await childFactory.physical(season!), children: Array<import('../../src/library/native-item-entity-contracts.js').NativeItemEntity> = [];
  try { for await (const page of childSequence.pages()) for (const child of page) { children.push(child); owners.push(creator!.retainItem(child)); } }
  finally { await childSequence.close(); }
  setFolderChildren(season!, children); season!.UserData = [];
  assert.deepEqual(children.map(item => idKey(item.Id)), fixtureArray(nativeBefore, 'parentChildren').map(idKey));
  // Folder.Children intentionally omits a linked alternate. Native recording
  // controls inspect both Episode objects independently of that cached view.
  const episodeSources: Array<{ id: string; sourceType: unknown; }> = [] as { id: string; sourceType: unknown; }[];
  for (const number of [3, 4]) episodeSources.push(await creator!.withItem(id(number), item => {
    assert.ok(item); return { id: idKey(item.Id), sourceType: item.SourceType };
  }));
  await writeFile(path.join(output, 'episode-source-controls.json'), json(episodeSources), { flag: 'wx' });
  assert.deepEqual(episodeSources, episodes.map(({ id, sourceType }) => ({ id: idKey(id), sourceType })));
  const removal: Array<{ id: string; parentId: string; parentChildrenCleared: boolean; parentUserDataCleared: boolean }> = [] as { id: string; parentId: string; parentChildrenCleared: boolean; parentUserDataCleared: boolean; }[], events: Array<{ action: string; id: string; parentId: null | string }> = [] as Array<{ action: string; id: string; parentId: string | null; }>;
  for (const [event, action] of [['ItemAdded', 'added'], ['ItemUpdated', 'updated'], ['ItemRemoved', 'removed']] as const) runtime.library.on<typeof event>(event, ({ Item, Parent }) => {
    if (initialIds.has(idKey(Item.Id))) events.push({ action, id: idKey(Item.Id), parentId: Parent ? idKey(Parent.Id) : null });
    if (event === 'ItemRemoved' && idKey(Item.Id) === idKey(id(3))) {
      assert.ok(Parent, 'Removal reports the previous season.');
      removal.push({ id: idKey(Item.Id), parentId: idKey(Parent.Id),
        parentChildrenCleared: cachedFolderChildrenSnapshot(season!) == null, parentUserDataCleared: season!.UserData == null });
    }
  });
  const initialRows = await database.rows('BaseItems');
  const startedAt = Date.now(); let failure, result;
  try { result = await runtime.metadata!.refresh(id(1), { MetadataRefreshMode: 'None', ImageRefreshMode: 'None' }); }
  catch (error) { failure = error; }
  const completedAt = Date.now(), rows = await database.rows('BaseItems'), relations: Record<string, object[]> = {};
  for (const table of relationNames) relations[table] = await database.rows(table);
  const playlistLinks: Array<string> = [];
  for await (const page of runtime.linkedChildren.pages(playlist!.LinkedChildren)) for (const link of page) playlistLinks.push(idKey(link.ItemId));
  const temporaryTables = (await database.client.query('SELECT relname FROM pg_class WHERE relnamespace = pg_my_temp_schema() ORDER BY relname')).rows;
  const candidateFiles = await files(programRoot);
  const removedLookupAbsent = await creator!.getItemById(id(3)) == null;
  await writeFile(path.join(output, 'candidate.json'), json({ programRoot, startedAt, completedAt, providerControls, saverControls, episodeSources,
    failure: failureProperty(failure, 'stack') ?? null, updateType: result?.UpdateType ?? null, errors, events, removal, removedLookupAbsent,
    playlistLinks, temporaryTables, sql: { BaseItems: rows, ...relations }, files: candidateFiles, nativeSha256: hash(nativeBytes) }), { flag: 'wx' });
  assert.equal(failure, undefined, (failureProperty(failure, 'stack') as string | Error | undefined)); assert.deepEqual(errors, []);
  assert.equal(result!.UpdateType, nativeAfter.updateType);
  assert.deepEqual(projectRows(rows, initialRows.filter(row => initialIds.has(idKey(row.Id))), programRoot, startedAt, completedAt, runtime.library.options.expandPath),
    projectRows(afterItems, beforeItems.filter(row => initialIds.has(idKey(row.Id))), nativeRoot,
      Date.parse(fixtureString(expected, 'startedAt')), Date.parse(fixtureString(expected, 'completedAt'))));
  for (const table of relationNames) {
    const normalize = (rows: readonly object[], root: string) => relevant(table, rows).map(row => Object.fromEntries(tableDefinition(table).columns
      .map(column => [column.name, project(fixtureField(row, column.name), root)]))).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    assert.deepEqual(normalize(relations[table], programRoot), normalize(fixtureRows(after, table), nativeRoot), table);
  }
  const nativeEvents = trace
    .filter(event => ['added', 'updated', 'removed'].includes(String(event.action))
      && initialIds.has(idKey(fixtureField(fixtureObject(event, 'detail', 'item'), 'id'))))
    .map(event => {
      const detail = fixtureObject(event, 'detail');
      return { action: event.action, id: idKey(fixtureField(fixtureObject(detail, 'item'), 'id')),
        parentId: detail.parent == null ? null : idKey(detail.parent) };
    });
  assert.deepEqual(events, nativeEvents);
  assert.deepEqual(removal, nativeRemovals);
  assert.equal(removedLookupAbsent, true);
  assert.deepEqual(playlistLinks, nativePlaylist);
  assert.deepEqual(candidateFiles, nativeAfter.files);
  assert.deepEqual(temporaryTables, []);
  const source = 'data/series-cleanup-media/Episode.mkv';
  assert.deepEqual(candidateFiles.find(file => file.path === source), beforeFiles.find(file => file.path === source));
  await writeFile(path.join(output, 'comparison.json'), json({ passed: true, name: scenario.Name,
    columns: columns.length, relations: relationNames, nativeSha256: hash(nativeBytes) }), { flag: 'wx' });
});
