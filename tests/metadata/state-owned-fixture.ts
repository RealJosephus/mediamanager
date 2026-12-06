
import type { PostgresRow } from '../../src/database/postgres-contracts.js';
import { ExternalDataManager } from '../../src/library/external-data.js';
import { isNativeItemEntity } from '../../src/library/native-item-entity.js';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import type { NativeItemRow } from '../../src/database/postgres-item-query-contracts.js';
import { testFileSystem } from '../storage/plugin-files.ts';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { setupChildrenFixture, useIdentityPathReversalControl } from './children-fixture.ts';
import { projectItem as ordinaryProjectItem } from './owned-extra-fixture.ts';
import { observeBaseItemDeletes } from '../database/postgres-faults.ts';
import { createMetadataContextLoader } from '../../src/library/metadata-context.js';
import { resolveOwnedExtraFile } from '../../src/library/owned-extra-discovery.js';
import { IdentityAccessMap } from '../../src/storage/identity-mapping.js';
import { DotIgnoreRule } from '../../src/library/dot-ignore-rule.js';
import { guid, idKey, MIN_DATE, dateText } from '../../src/library/records.js';
import { nativeDateFromUnixNanoseconds } from '../../src/users/native.js';
import { internalImagePath } from '../../src/metadata/image-paths.js';
import { setFolderChildren } from '../../src/library/folder-cache.js';
import { encodeIgnoreFile } from '../library/dot-ignore-fixture.ts';
import { parseLosslessJson } from '../../src/core/json.js';
import { fixturePathStyle, projectStatePath, expandStatePath } from '../library/fixture-state-path.ts';

export const ownerId = '98c00000-0000-0000-0000-000000000001';
const ordinal = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const integer = (value: null | bigint) => typeof value === 'bigint' && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
const nativeType = (type: string) => 'MediaBrowser.Controller.Entities.' + (type === 'Audio' ? 'Audio.' : '') + type;
const rewrite = (value: unknown, replace: (text: string) => string): unknown => Array.isArray(value) ? value.map(entry => rewrite(entry, replace))
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, rewrite(entry, replace)] as const))
    : typeof value === 'string' ? replace(value) : value;

type StateOwnedInput = typeof import('./fixtures/state-owned-extras/input.json')[number];
type StateOwnedRecording = typeof import('./fixtures/state-owned-extras/native.json')['results'][number];
type InitialState = Pick<StateOwnedRecording, 'initialRows' | 'initialMetadataFields'>;

type InitialRow = PostgresRow & Pick<NativeItemRow, 'Id' | 'Type' | 'Path' | 'Data'>;

// Seed from the separately recorded PRE-refresh native frame, never its final
// expected result. Media bindings are per-item and cannot authorize state roots.
export async function setupStateOwned(t: import('node:test').TestContext, sample: StateOwnedInput, recorded: InitialState, { bindMedia = true, ancestors = true }: { bindMedia?: boolean; ancestors?: boolean } = {}) {
  const fixture: Awaited<ReturnType<typeof setupChildrenFixture>> & {
    initialFrame?: InitialState;
    ignoreIdentityMap?: InstanceType<typeof IdentityAccessMap>;
    ignoreRule?: InstanceType<typeof DotIgnoreRule>;
  } = await setupChildrenFixture(t), calls: Array<{ action: string; path?: string; id?: string; ids?: string[]; kind?: string }> = [], fileTimes = new Map<string, { birthtimeNs: bigint; mtimeNs: bigint; createdNs: bigint }>();
  fixture.configuration.EnableCaseSensitiveItemIds = true;
  const expand = (text: string) => {
    const relocated = expandStatePath(text, '$STATE', fixture.stateRoot);
    // Windows can retain the recorded Path.Combine filename spelling exactly.
    // POSIX must relocate its directory separators before accessing real files.
    return fixturePathStyle === 'windows' && relocated !== text
      ? fixture.stateRoot + text.slice('$STATE'.length) : relocated;
  };
  const initialRows: InitialRow[] = recorded.initialRows.map(source => ({
    ...Object.fromEntries(Object.entries(source).map(([field, value]) => [field, typeof value === 'string' ? expand(value) : value])),
    Id: source.Id,
    Type: source.Type,
    Path: source.Path == null ? null : expand(source.Path),
    Data: source.Data == null ? null : JSON.stringify(rewrite(parseLosslessJson(source.Data), expand)),
  }));
  const initialPaths = new Map(recorded.initialRows.flatMap(row => row.Path == null ? [] : [[idKey(row.Id), row.Path] as const]));
  const projectInitialPath = (id: string, value: null | string) => {
    const recordedPath = initialPaths.get(idKey(id));
    if (recordedPath !== undefined) {
      // Keep the exact supplied filename spelling in the initial native row.
      // Only its declared state-root relocation is allowed in the candidate.
      assert.equal(value, expand(recordedPath));
      return recordedPath;
    }
    return projectStatePath(value!, fixture.stateRoot) ?? null;
  };
  const pending = [...initialRows], ordered: InitialRow[] = [];
  while (pending.length) {
    const index = pending.findIndex(row => ['ParentId', 'OwnerId', 'PrimaryVersionId', 'TopParentId', 'SeriesId', 'SeasonId']
      .every(key => !row[key] || ordered.some(parent => parent.Id === row[key]) || !initialRows.some((parent) => parent.Id === row[key])));
    assert.ok(index >= 0, 'The recorded initial item-reference graph must be acyclic.');
    ordered.push(pending.splice(index, 1)[0]);
  }
  for (const row of ordered) {
    const existing = (await fixture.database.rows('BaseItems', { where: { Id: row.Id } }))[0];
    if (existing) await fixture.database.update('BaseItems', { Id: row.Id }, row);
    else await fixture.database.insert('BaseItems', row);
  }
  for (const row of recorded.initialMetadataFields) await fixture.database.insert('BaseItemMetadataFields', row);
  const normalizeRows = (rows: NativeItemRow[]) => rows.map(row => ({
    ...Object.fromEntries(Object.entries(row).map(([key, value]) => [key, key.startsWith('Date') && value != null
      ? dateText(value) : typeof value === 'string' ? projectStatePath(value, fixture.stateRoot) : value])),
    Id: row.Id,
    Path: projectInitialPath(row.Id, row.Path),
    Data: row.Data == null ? null : JSON.stringify(rewrite(parseLosslessJson(row.Data), text => projectStatePath(text, fixture.stateRoot))),
  })).sort((a, b) => ordinal(a.Id, b.Id));
  assert.deepEqual(normalizeRows(await fixture.database.rows('BaseItems')), [...recorded.initialRows].sort((a, b) => ordinal(a.Id, b.Id)));
  assert.deepEqual(await fixture.database.rows('BaseItemMetadataFields'), recorded.initialMetadataFields);
  fixture.initialFrame = { initialRows: recorded.initialRows, initialMetadataFields: recorded.initialMetadataFields };
  const parentPath = initialRows.find(row => row.Type === 'MediaBrowser.Controller.Entities.Folder')?.Path;
  assert.ok(parentPath);
  const write = async (filename: string, bytes: Buffer<ArrayBuffer>, fixedTime = true) => {
    await mkdir(path.dirname(filename), { recursive: true }); await writeFile(filename, bytes);
    if (fixedTime) await utimes(filename, new Date('2025-01-03T04:05:06Z'), new Date('2025-01-03T04:05:06Z'));
    const actual = await stat(filename, { bigint: true });
    const local = await testFileSystem.stat(filename, { bigint: true });
    fileTimes.set(path.resolve(filename), { birthtimeNs: actual.birthtimeNs, mtimeNs: actual.mtimeNs,
      createdNs: local.birthtimeNs });
  };
  for (const filename of sample.files) await write(path.join(parentPath, filename),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('media control')]));
  for (const file of sample.ignoreFiles) await write(path.join(fixture.stateRoot, file.path), encodeIgnoreFile(file.text, file.encoding ?? 'utf8'));
  const ignoreMap = new IdentityAccessMap();
  if (ancestors) {
    await fixture.storage.createInstance('state-ignore-ancestors', 'memory', {});
    fixture.vfs.mount({ path: '/state-ignore-ancestors', instanceId: 'state-ignore-ancestors', capabilities: {} });
    ignoreMap.addPrefix({ identityRoot: path.parse(fixture.stateRoot).root, accessRoot: '/state-ignore-ancestors',
      style: fixturePathStyle, returnAccess: 'Explicit complete empty external .ignore ancestors for this isolated recording.' });
  }
  fixture.ignoreIdentityMap = ignoreMap;
  fixture.ignoreRule = new DotIgnoreRule({ vfs: fixture.vfs, identityMap: ignoreMap });
  const loader = fixture.trackContextLoader(createMetadataContextLoader({fileSystem: testFileSystem,  ...fixture, extraPathResolver: (candidate, options) => {
    if (!options.preview && options.nativeType === nativeType('Audio')) calls.push({ action: 'resolve', path: projectStatePath(candidate.identityPath, fixture.stateRoot) });
    return resolveOwnedExtraFile(candidate, options);
  } }));
  fixture.loadContext = (fixture.host as WritableTestDouble<typeof fixture.host>).loadContext = loader; useIdentityPathReversalControl(fixture);
  const loaded = await fixture.loadContext(ownerId);
  await mkdir(loaded.item.Path!, { recursive: true });
  fixture.vfs.mount({ path: '/state-owned-media', instanceId: 'fixture', capabilities: {} });
  await fixture.adapter.mkdir!('/bound');
  if (bindMedia) for (const [index, filename] of sample.files.entries()) {
    const localPath = path.join(parentPath, filename);
    const accessPath = '/state-owned-media/bound/' + index;
    await fixture.adapter.write!('/bound/' + index, Buffer.from('network media control'),
      { modified: '2025-01-03T04:05:06.0000000Z' });
    for (const type of ['Video', 'Trailer', 'Audio']) fixture.identityMap.bind(
      loaded.getNewItemId(localPath, nativeType(type)), accessPath);
  }
  const oldId = initialRows.find(row => row.ExtraType != null)?.Id ?? null;
  const external = loaded.videoVersionDiscovery!.externalData;
  assert.ok(external instanceof ExternalDataManager);
  const parentChildren = [loaded.item];
  if (oldId) {
    if (bindMedia) fixture.identityMap.bind(oldId, '/state-owned-media/bound/0');
    const old = await loaded.videoVersionDiscovery!.lookup(loaded, oldId);
    assert.ok(isNativeItemEntity(old));
    for (const directory of new Set([internalImagePath(old, loaded.metadataPath), ...external.paths(old, loaded)])) {
      await write(path.join(directory, 'marker.txt'), Buffer.from('owned marker'), false);
    }
    parentChildren.push(old);
  }
  loaded.parent!.UserData = []; setFolderChildren(loaded.parent!, parentChildren);
  if (sample.missing) await unlink(path.join(parentPath, sample.files[0]));
  loaded.item.Name = 'Updated owner'; loaded.item.Genres = ['Owner genre']; loaded.item.Overview = 'Owner overview';
  const deleteFiles = external.deleteItemFiles.bind(external);
  external.deleteItemFiles = (item, options) => { calls.push({ action: 'external-files', id: guid(item.Id) }); return deleteFiles(item, options); };
  observeBaseItemDeletes(fixture.database, (ids) => calls.push({ action: 'delete', ids: ids.map(guid) }));
  for (const [name, kind] of [['ItemAdded', 'added'], ['ItemRemoved', 'removed']] as const) fixture.host.updates.on(name,
    (event: { Item: { Id: unknown } }) => calls.push({ action: 'event', kind, id: guid(event.Item.Id) }));
  return { fixture, loaded, calls, oldId, fileTimes, projectInitialPath, sample,
    parentInputIds: parentChildren.map(item => guid(item!.Id)) };
}

export async function projectStateItem(item: import('../../src/library/native-item-entity-contracts.js').NativeItemEntity, value: Awaited<ReturnType<typeof setupStateOwned>>) {
  const projected = ordinaryProjectItem(item, value.fixture.stateRoot, value.projectInitialPath);
  if (projected.dateCreated !== MIN_DATE) {
    const actual = await stat(item.Path!, { bigint: true });
    const initial = value.fileTimes.get(path.resolve(item.Path!));
    assert.ok(initial, 'A discovered state-owned item must come from an observed fixture file.');
    // Retain the raw timestamps as the input-stability check. Published local
    // creation dates come from the mapped filesystem reader observed above.
    assert.equal(actual.birthtimeNs, initial.birthtimeNs);
    assert.equal(actual.mtimeNs, initial.mtimeNs);
    const local = await testFileSystem.stat(item.Path!, { bigint: true });
    assert.equal(local.birthtimeNs, initial.createdNs);
    assert.equal(projected.dateCreated, dateText(nativeDateFromUnixNanoseconds(local.birthtimeNs)));
    projected.dateCreated = '$FILE_CREATED';
  }
  return projected;
}

export async function projectStateOwned(value: Awaited<ReturnType<typeof setupStateOwned>>, failed: boolean) {
  const { fixture, loaded, calls, oldId } = value;
  const normalize = (text: string) => projectStatePath(text, fixture.stateRoot) ?? null;
  const rows = (await fixture.database.rows('BaseItems')).filter((row) => row.Type !== 'PLACEHOLDER').map((row) => ({
    id: guid(row.Id), type: row.Type, name: row.Name, path: value.projectInitialPath(row.Id, row.Path), parentId: row.ParentId && guid(row.ParentId),
    topParentId: row.TopParentId && guid(row.TopParentId), ownerId: row.OwnerId && guid(row.OwnerId), primaryVersionId: row.PrimaryVersionId && guid(row.PrimaryVersionId),
    presentationUniqueKey: row.PresentationUniqueKey, mixed: row.IsInMixedFolder, locked: row.IsLocked,
    productionYear: row.ProductionYear, size: integer(row.Size), runTimeTicks: row.RunTimeTicks,
    dateCreated: row.DateCreated && dateText(row.DateCreated), dateModified: row.DateModified && dateText(row.DateModified),
    dateLastSavedSet: row.DateLastSaved != null, data: rewrite(parseLosslessJson(row.Data!), normalize)
  })).sort((a, b) => ordinal(a.id, b.id));
  const links = (await fixture.database.rows('LinkedChildren')).map((row) => ({ parentId: guid(row.ParentId), childId: guid(row.ChildId), childType: row.ChildType, sortOrder: row.SortOrder }))
    .sort((a, b) => ordinal(a.parentId, b.parentId) || a.sortOrder - b.sortOrder);
  const files: Array<{ path: string; sha256: string }> = [];
  const visit = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(filename);
      else files.push({ path: normalize(filename), sha256: createHash('sha256').update(await readFile(filename)).digest('hex') });
    }
  };
  await visit(fixture.stateRoot); files.sort((a, b) => ordinal(a.path, b.path));
  const old = oldId ? await loaded.videoVersionDiscovery!.lookup(loaded, oldId) : null;
  return { name: value.sample.name, ...fixture.initialFrame, failed, liveOwner: await projectStateItem(loaded.item, value), calls, rows, links, files, oldLookupName: old?.Name ?? null };
}
