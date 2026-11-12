import { testDouble } from '../helpers/test-double.ts';
import { fixtureRows, fixtureValue } from '../helpers/required-fixture.ts';


import type { BinaryLike } from 'node:crypto';
import { observationVariants } from '../helpers/observation-variants.ts';
import test from 'node:test';
import { projectStatePath } from '../library/fixture-state-path.ts';
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { parseLosslessJson } from '../../src/core/json.js';
import '../../src/metadata/before-refresh.js';
import { MetadataRefreshHost } from '../../src/metadata/refresh-host.js';
import { dateTicks, idKey, MIN_DATE } from '../../src/library/records.js';
import { createVirtualPathReverser } from '../../src/library/options.js';
import '../../src/library/folder-cache.js';
import { nativeDirectoryFullName } from '../../src/library/root-folder-file-data.js';
import { setupChildrenFixture } from './children-fixture.ts';
const hash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
const compare = (actual: unknown, expected: { Data: string; } | unknown[] | { locations: (string | undefined)[]; physicalIds: string[]; } | { updateType: unknown; calls: unknown; Name: unknown; Path: unknown; storedPath: string | undefined; data: { locations: (string | undefined)[]; physicalIds: string[]; } | null; stampChanged: unknown; }) => assert.deepEqual(actual, expected);
const recent = '2026-10-05T02:00:00.0000000Z', initial = '2026-10-04T12:00:00.0000000Z';
const id = '97810000-0000-0000-0000-000000000001';
const typeName = (type: string) => type === 'PlaylistsFolder' ? 'Emby.Server.Implementations.Playlists.PlaylistsFolder' : 'MediaBrowser.Controller.Entities.' + type;
async function fixtureFor(name: string, count: number, flag: string) {
  const root = new URL('./fixtures/' + name + '/', import.meta.url);
  const [input, native, provenance] = await Promise.all(['input.json', 'native.json', 'provenance.json'].map(async file => parseLosslessJson(await readFile(new URL(file, root), 'utf8'))));
  test(name + ' seals actual native entry points and declared projection controls', async () => {
    for (const file of Object.values(((provenance! as Record<string, unknown>).files as ArrayLike<unknown> | { [s: string]: unknown; }))) assert.equal(hash(await readFile(new URL('../../' + (file as Record<string, unknown>).path, import.meta.url))), (file as Record<string, unknown>).sha256, ((file as Record<string, unknown>).path as undefined | string | Error));
    assert.equal((native! as Record<string, unknown>).inputSha256, fixtureValue(fixtureValue(provenance!, "files"), "input", "sha256")); assert.equal((native! as Record<string, unknown>).sourceFilesSha256, (provenance! as Record<string, unknown>).sourceFilesSha256);
    assert.equal((native! as Record<string, unknown>)[flag], true); assert.equal((native! as Record<string, unknown>).candidateVerified, false); assert.equal((provenance! as Record<string, unknown>).candidateVerified, false);
    assert.equal(fixtureValue(input, "length"), count); assert.equal(fixtureValue(native!, "results", "length"), count);
    assert.equal(fixtureValue(fixtureValue(provenance!, "runtime"), "jellyfinDll", "sha256"), '29c34541350089dc0522c4309ecd617e78fd402774681f32491d089803939c03');
    compare((fixtureValue(native!, "results") as Array<Record<string, unknown>>).map((value) => value.name), (input! as Array<Record<string, unknown>>).map((value) => value.name)); assert.ok((fixtureValue(native!, "results") as Array<Record<string, unknown>>).every((value) => value.exception === null));
  });
  return { input: fixtureRows(input) as typeof import('./fixtures/internal-folder-service/input.json'), native };
}
const identity = (value: string, stateRoot: string) => value?.replaceAll('$STATE', stateRoot);
const project = (value: undefined | null | string | string | null | string, stateRoot: string | RegExp) => value?.replaceAll(stateRoot, '$STATE');
const canonicalLocations = new Map<string, Set<unknown>>();
const projectLocation = (value: string, root: string | RegExp) => canonicalLocations.get((root as string))?.has(value) ? projectStatePath(value, (root as string)) : project(value, root);
async function seedSample(fixture: Awaited<ReturnType<typeof import('./children-fixture.ts').setupChildrenFixture>>, sample: (typeof full.input)[number] & { directories?: string[]; stateDirectories?: string[]; files?: object }) {
  const itemPath = identity(sample.path, fixture.stateRoot);
  await mkdir(itemPath, { recursive: true });
  for (const directory of (sample.directories ?? [])) await mkdir(path.join(itemPath, directory), { recursive: true });
  for (const directory of (sample.stateDirectories ?? [])) await mkdir(path.join(fixture.stateRoot, directory), { recursive: true });
  for (const [relative, value] of Object.entries(sample.files ?? {})) {
    const target = path.join(itemPath, relative); await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, identity((value as string), fixture.stateRoot));
  }
  const lists = sample.useResolvedLocations ? [nativeDirectoryFullName(itemPath)] : ((sample.locations ?? []) as Array<string>).map((value: string) => identity(value, fixture.stateRoot));
  canonicalLocations.set(fixture.stateRoot, new Set(sample.useResolvedLocations ? lists : []));
  const fields = observationVariants(['AggregateFolder', 'CollectionFolder'].includes(sample.type) ? { PhysicalLocationsList: lists } : {} as { PhysicalFolderIds?: unknown });
  if (sample.type === 'CollectionFolder') fields.PhysicalFolderIds = sample.physicalIds ?? [];
  await fixture.seed({ target: 'target', items: [{ key: 'target', type: sample.type, Id: id, Name: (sample.itemName as undefined | null | string), Path: itemPath,
    DateLastRefreshed: sample.first ? MIN_DATE : initial, DateModified: MIN_DATE, ...fields }] });
  await fixture.database.update('BaseItems', { Id: id }, { Type: typeName(sample.type), IsFolder: true,
    Path: createVirtualPathReverser({ programDataPath: fixture.stateRoot })(itemPath), ...(sample.type === 'PlaylistsFolder' ? { Data: null } : {}) });
  return fixture.loadContext(id);
}

const full = await fixtureFor('internal-folder-service', 53, 'actualFrozenInternalFolderService');
function dataProjection(data: string, stateRoot: string) {
  if (data == null) return null;
  const value = parseLosslessJson(data) as { PhysicalLocationsList: string[]; PhysicalFolderIds: unknown[] };
  return { locations: value!.PhysicalLocationsList?.map((location) => projectLocation(location, stateRoot)) ?? null,
    physicalIds: value!.PhysicalFolderIds?.map(idKey) ?? null };
}
test('service projection rejects extra structural location writes or missing first save', () => {
  const expected = ((fixtureValue(full.native!, "results") as Array<Record<string, unknown>>).find((value) => value.name === 'AggregateFolder-empty-FullRefresh-false-true')!.result as { Data: string; calls: unknown[] });
  const wrong = structuredClone(expected); wrong.calls.shift(); assert.throws(() => compare(wrong!, expected!), assert.AssertionError);
  const value = dataProjection(expected.Data, 'irrelevant');
  assert.throws(() => compare({ ...value, locations: ['changed'] }, value!), assert.AssertionError);
});
for (const dialect of ['postgres']) for (const sample of full.input!) {
  test(dialect + ': actual four internal folder MetadataService ' + sample.name,
    async t => {
      const fixture = await setupChildrenFixture(t), calls: Array<{ action: string; Name?: undefined | null | string; Path?: string; reason?: undefined | number }> = [] as Array<{ action: string; Name: string | null | undefined; Path: string | undefined; reason: number | undefined; } | { action: string; }>, loaded = await seedSample(fixture, sample);
      const host = new MetadataRefreshHost(testDouble<NonNullable<ConstructorParameters<typeof MetadataRefreshHost>[0]>>({ registry: fixture.registry, store: fixture.store, vfs: fixture.vfs, loadContext: fixture.loadContext, linkedChildren: fixture.linkedChildren, spoolRoot: fixture.spoolRoot, now: () => recent }));
      const originalClose = fixture.host.close.bind(fixture.host);
      fixture.host.close = async () => {
        const errors = [];
        for (const close of [() => host.close(), originalClose]) try { await close(); } catch (error) { errors.push(error); }
        if (errors.length) throw new AggregateError(errors, 'Metadata host cleanup failed.');
      };
      host.updates.on('ItemUpdated', ({ Item, UpdateReason }) => calls.push({ action: 'save', Name: Item.Name, Path: project(Item.Path, fixture.stateRoot), reason: UpdateReason }));
      host.updates.on('UserDataReattached', () => calls.push({ action: 'reattach' }));
      const result = await host.refresh(id, { MetadataRefreshMode: sample.metadataMode, ImageRefreshMode: 'None', ForceSave: sample.force });
      const row = (await fixture.database.rows('BaseItems', { where: { Id: id } }))[0], current = await fixture.loadContext(id);
      const expected = ((fixtureValue(full.native!, "results") as Array<Record<string, unknown>>).find((value) => value.name === sample.name)!.result as { updateType: unknown; calls: unknown; Name: unknown; Path: unknown; storedPath: null | string; Data: string; stampChanged: unknown });
      // saved.Path is deliberately raw in the oracle. Project only its recorded
      // isolated state root, retaining virtual-path tokens and all separators.
      const nativeStateRoot = path.win32.resolve(path.win32.dirname(((fixtureValue(full.native!, "assemblies") as ArrayLike<unknown>)[0] as { path: string }).path), '..', '..', '..', 'state', sample.name);
      compare({ updateType: result.UpdateType, calls, Name: current.item.Name, Path: project(current.item.Path, fixture.stateRoot),
        storedPath: project(row.Path!, fixture.stateRoot), data: dataProjection(row.Data!, fixture.stateRoot),
        stampChanged: dateTicks(current.item.DateLastRefreshed) !== dateTicks(loaded.item.DateLastRefreshed) },
      { updateType: expected.updateType, calls: expected.calls, Name: expected.Name, Path: expected.Path,
        storedPath: project(expected.storedPath, nativeStateRoot), data: dataProjection(expected.Data, nativeStateRoot), stampChanged: expected.stampChanged });
    });
}
