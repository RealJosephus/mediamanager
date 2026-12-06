import { fixtureRows, fixtureValue } from '../helpers/required-fixture.ts';



import type { BinaryLike } from 'node:crypto';
import { observationVariants } from '../helpers/observation-variants.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { parseLosslessJson } from '../../src/core/json.js';
import { beforeMetadataRefresh } from '../../src/metadata/before-refresh.js';
import '../../src/metadata/refresh-host.js';
import { MIN_DATE } from '../../src/library/records.js';
import { createVirtualPathReverser } from '../../src/library/options.js';
import { setFolderChildren, releaseCachedFolderChildren } from '../../src/library/folder-cache.js';
import { postgresFolderChildIds } from '../../src/library/postgres-folder-child-ids.js';
import { withPostgresCachedFolderChildren } from '../../src/library/postgres-cached-folder-children.js';
import { markInternalFolderRefresh, internalFolderRefreshFlag } from '../../src/metadata/internal-folder-refresh.js';
import { nativeDirectoryFullName } from '../../src/library/root-folder-file-data.js';
import { setupChildrenFixture } from './children-fixture.ts';
import { fixturePathStyle, projectStatePath } from '../library/fixture-state-path.ts';
const hash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
const compare = (actual: unknown, expected: unknown) => assert.deepEqual(actual, expected);
const initial = '2026-10-04T12:00:00.0000000Z';
const id = '97810000-0000-0000-0000-000000000001';
const typeName = (type: string) => type === 'PlaylistsFolder' ? 'Emby.Server.Implementations.Playlists.PlaylistsFolder' : 'MediaBrowser.Controller.Entities.' + type;
function fixtureFor<Input extends object>(name: string, count: number, flag: string) {
  const root = new URL('./fixtures/' + name + '/', import.meta.url);
  // Register every case before the test runner can run the shared VFS after hook.
  const [input, native, provenance] = ['input.json', 'native.json', 'provenance.json'].map(file =>
    parseLosslessJson(readFileSync(new URL(file, root), 'utf8')));
  test(name + ' seals actual native entry points and declared projection controls', async () => {
    for (const file of Object.values(((provenance! as Record<string, unknown>).files as ArrayLike<unknown> | { [s: string]: unknown; }))) assert.equal(hash(await readFile(new URL('../../' + (file as Record<string, unknown>).path, import.meta.url))), (file as Record<string, unknown>).sha256, ((file as Record<string, unknown>).path as undefined | string | Error));
    assert.equal((native! as Record<string, unknown>).inputSha256, fixtureValue(fixtureValue(provenance!, "files"), "input", "sha256")); assert.equal((native! as Record<string, unknown>).sourceFilesSha256, (provenance! as Record<string, unknown>).sourceFilesSha256);
    assert.equal((native! as Record<string, unknown>)[flag], true); assert.equal((native! as Record<string, unknown>).candidateVerified, false); assert.equal((provenance! as Record<string, unknown>).candidateVerified, false);
    assert.equal(fixtureValue(input, "length"), count); assert.equal(fixtureValue(native!, "results", "length"), count);
    assert.equal(fixtureValue(fixtureValue(provenance!, "runtime"), "jellyfinDll", "sha256"), '29c34541350089dc0522c4309ecd617e78fd402774681f32491d089803939c03');
    compare((fixtureValue(native!, "results") as Array<Record<string, unknown>>).map((value) => value.name), (input! as Array<Record<string, unknown>>).map((value) => value.name));
    compare((fixtureValue(native!, "results") as Array<Record<string, unknown>>).map((value) => value.exception != null), (input! as Array<Record<string, unknown>>).map((value) => value.expectException != null));
  });
  return { input: fixtureRows(input) as Input[], native };
}
const identity = (value: null | string | undefined, stateRoot: string) => value == null ? value : value.replaceAll('$STATE', stateRoot);
const project = (value: string, stateRoot: string | RegExp) => value == null ? value : value.replaceAll(stateRoot, '$STATE');
const virtualLocations = new Map();
// Only the fixture's resolved directory uses the host's path separator.
const projectLocations = (locations: undefined | null | string[], stateRoot: string, resolved = false) => locations?.map((value, index) =>
  resolved && index === 0 ? projectStatePath(value, stateRoot) : virtualLocations.get(stateRoot)?.get(value) ?? project(value, stateRoot)) ?? null;
const projectFilePath = (value: string, stateRoot: string) => projectStatePath(projectStatePath(projectStatePath(value, stateRoot),
  process.cwd(), '$WORKSPACE'), 'D:\\mediamanager', '$WORKSPACE');
const expectedResult = (result: { files: { Path: string; }[]; }) => result.files ? { ...result,
  files: result.files.map((file) => ({ ...file, Path: projectFilePath(file.Path, '$STATE') })) } : result;
function stateProjection(item: Awaited<ReturnType<typeof seedSample>>['item'], stateRoot: string, resolvedLocations = false) {
  return { Name: item.Name, Path: project(item.Path!, stateRoot), refreshFlag: internalFolderRefreshFlag(item),
    cacheCleared: ['AggregateFolder', 'UserRootFolder'].includes(item.Type!) ? postgresFolderChildIds(item) == null : null,
    locations: ['AggregateFolder', 'CollectionFolder'].includes(item.Type!)
      ? projectLocations((item.PhysicalLocationsList as undefined | null | string[]), stateRoot, resolvedLocations) : null,
    physicalIds: item.Type === 'CollectionFolder' ? item.PhysicalFolderIds : null };
}
function encodedText(value: string, encoding: string | null | undefined) {
  if (encoding === 'utf8-bom') return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(value)]);
  if (encoding?.startsWith('utf16')) {
    const bytes = Buffer.from(value, 'utf16le');
    if (encoding === 'utf16-be') bytes.swap16();
    return Buffer.concat([Buffer.from(encoding === 'utf16-be' ? [0xfe, 0xff] : [0xff, 0xfe]), bytes]);
  }
  if (encoding?.startsWith('utf32')) {
    const scalars = Array.from(value, character => character.codePointAt(0)!), bytes = Buffer.alloc(4 + scalars.length * 4);
    const write = encoding === 'utf32-be' ? bytes.writeUInt32BE.bind(bytes) : bytes.writeUInt32LE.bind(bytes);
    write(0xfeff, 0); scalars.forEach((scalar, index) => write(scalar, (index + 1) * 4)); return bytes;
  }
  return Buffer.from(value);
}
interface FolderSeedInput {
  path: string;
  type: string;
  files?: object;
  overridePath?: string | null;
  directories?: string[];
  stateDirectories?: string[];
  encoding?: string | null;
  useResolvedLocations?: boolean;
  locations?: string[] | null;
  physicalIds?: unknown;
  itemName?: string | null;
  first?: boolean;
}
async function seedSample(fixture: Awaited<ReturnType<typeof setupChildrenFixture>>, sample: FolderSeedInput) {
  const itemPath = identity(sample.path, fixture.stateRoot);
  const virtualTargets = new Map();
  for (const value of Object.values(sample.files ?? {})) if (/%(?:AppDataPath|MetadataPath)%/u.test((value as string))) {
    virtualTargets.set((value as string).replaceAll('%AppDataPath%', path.join(fixture.stateRoot, 'data')).replaceAll('%MetadataPath%', path.join(fixture.stateRoot, 'metadata')),
      (value as string).replaceAll('%AppDataPath%', '$STATE\\data').replaceAll('%MetadataPath%', '$STATE\\metadata'));
  }
  virtualLocations.set(fixture.stateRoot, virtualTargets);
  // This oracle's missing-directory control is outside RootFolderPath.
  // Map it to a missing VFS directory instead of granting host-file access.
  if (sample.overridePath === '$STATE/missing-root') fixture.identityMap.addPrefix({
    identityRoot: path.join(fixture.stateRoot, 'missing-root'), accessRoot: '/fixture/missing-root',
    style: fixturePathStyle, caseSensitive: false, returnAccess: 'isolated missing directory control'
  });
  await mkdir(itemPath!, { recursive: true });
  for (const directory of (sample.directories ?? [])) await mkdir(path.join(itemPath!, directory), { recursive: true });
  for (const directory of sample.stateDirectories ?? []) await mkdir(path.join(fixture.stateRoot, directory), { recursive: true });
  if ((sample.stateDirectories ?? []).some((value) => value === 'media' || value.startsWith('media/'))) {
    fixture.identityMap.addPrefix({ identityRoot: path.join(fixture.stateRoot, 'media'), accessRoot: '/fixture/targets',
      style: fixturePathStyle, caseSensitive: false, returnAccess: 'isolated native shortcut target control' });
    const directories = new Set<string>(['/targets']);
    for (const value of (sample.stateDirectories ?? []).filter((value) => value === 'media' || value.startsWith('media/'))) {
      const components = value.split('/').slice(1); let target = '/targets';
      for (const component of components) { target += '/' + component; directories.add(target); }
    }
    for (const directory of directories) await fixture.adapter.mkdir!(directory);
  }
  for (const [relative, value] of Object.entries(sample.files ?? {})) {
    const target = path.join(itemPath!, relative); await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, encodedText(identity((value as null | string), fixture.stateRoot)!, sample.encoding));
  }
  const lists = sample.useResolvedLocations ? [nativeDirectoryFullName(itemPath)] : ((sample.locations ?? []) as Array<string>).map((value: string) => identity(value, fixture.stateRoot));
  const fields = observationVariants(['AggregateFolder', 'CollectionFolder'].includes(sample.type) ? { PhysicalLocationsList: lists } : {} as { PhysicalFolderIds?: unknown });
  if (sample.type === 'CollectionFolder') fields.PhysicalFolderIds = sample.physicalIds ?? [];
  await fixture.seed({ target: 'target', items: [{ key: 'target', type: sample.type, Id: id, Name: (sample.itemName as undefined | null | string), Path: itemPath,
    DateLastRefreshed: sample.first ? MIN_DATE : initial, DateModified: MIN_DATE, ...fields }] });
  await fixture.database.update('BaseItems', { Id: id }, { Type: typeName(sample.type), IsFolder: true,
    Path: createVirtualPathReverser({ programDataPath: fixture.stateRoot })(itemPath), ...(sample.type === 'PlaylistsFolder' ? { Data: null } : {}) });
  // All four native producers explicitly return no collection folders. Keep
  // metadata context setup from warming UserRootFolder.Children before the
  // cache controls insert their first child; the real child getter stays active.
  fixture.library.getCollectionFolders = async () => [];
  return fixture.loadContext(id);
}

const direct = fixtureFor<typeof import('./fixtures/internal-folder-refresh/input.json')[number]>('internal-folder-refresh', 37, 'actualFrozenInternalFolderRefresh');
const resolved = fixtureFor<typeof import('./fixtures/internal-folder-resolve/input.json')[number]>('internal-folder-resolve', 48, 'actualFrozenInternalFolderResolve');
const cache = fixtureFor<typeof import('./fixtures/internal-folder-cache/input.json')[number]>('internal-folder-cache', 14, 'actualFrozenInternalFolderCache');
const edges = fixtureFor<typeof import('./fixtures/internal-folder-resolve-edges/input.json')[number]>('internal-folder-resolve-edges', 48, 'actualFrozenInternalFolderResolveEdges');
test('internal hook comparison detects lost default name, stale refresh flag and ID cache', () => {
  const expected = (fixtureValue(direct.native!, "results") as Array<Record<string, unknown>>).find((value) => value.name === 'UserRootFolder-before-default-none')!.result;
  for (const change of [(value: { state: { Name: string; }; }) => { value.state.Name = 'default'; }, (value: { state: { cacheCleared: boolean } }) => { value.state.cacheCleared = false; }]) {
    const value = structuredClone(expected); change((value as { state: { Name: string; }; } & { state: { cacheCleared: boolean; }; })); assert.throws(() => compare(value, expected!), assert.AssertionError);
  }
});
test('root resolve comparison rejects canonicalizing shortcut text and dropping duplicate locations', () => {
  const expected = (fixtureValue(resolved.native!, "results") as Array<Record<string, unknown>>).find((value) => value.name === 'AggregateFolder-link-duplicate-target-false')!.result;
  for (const change of [(value: { locations: unknown[] }) => { value.locations.pop(); }, (value: { locations: unknown[]; files: { Path: unknown; }[]; }) => { value.locations[1] = value.files[0].Path; }]) {
    const value = structuredClone(expected); change((value as { locations: unknown[]; files: { Path: unknown; }[]; })); assert.throws(() => compare(value, expected!), assert.AssertionError);
  }
});
for (const dialect of ['postgres']) {
  const options = {};
  const samples = edges.input;
  for (const sample of samples) test(dialect + ': actual internal directory resolve edge ' + sample.name, options, async t => {
    const fixture = await setupChildrenFixture(t), loaded = await seedSample(fixture, sample), item = loaded.item;
    const snapshot = (resolved = sample.useResolvedLocations) => stateProjection(item, fixture.stateRoot, resolved);
    if (item.Type === 'AggregateFolder') await fixture.store.run(session => withPostgresCachedFolderChildren({ session, library: fixture.library, item }, () => {}));
    if (Object.hasOwn(sample, 'flag')) markInternalFolderRefresh(item, sample.flag);
    if (sample.locationsNull) item.PhysicalLocationsList = null;
    if (sample.physicalIdsNull) item.PhysicalFolderIds = null;
    if (Object.hasOwn(sample, 'overridePath')) item.Path = identity(sample.overridePath ?? null, fixture.stateRoot) ?? null;
    const expected = (fixtureValue(edges.native!, "results") as Array<Record<string, unknown>>).find((value) => value.name === sample.name);
    let failed = false, result;
    try {
      if (sample.mode === 'resolve') {
        const resolved = await loaded.rootFolderResolveArgs(sample.setLocations);
        result = { state: snapshot(sample.setLocations || Boolean(fixtureValue(sample, 'useResolvedLocations'))), locations: projectLocations(resolved.locations, fixture.stateRoot, true),
          files: resolved.files.map((value) => ({ ...value, Path: projectFilePath(value.Path, fixture.stateRoot) })) };
      } else if (sample.mode === 'before') result = { changed: beforeMetadataRefresh(item, loaded), state: snapshot() };
      else {
        const requiresRefresh = await loaded.requiresRefresh!(), state = snapshot();
        result = { requiresRefresh, state, changedAfter: beforeMetadataRefresh(item, loaded), after: snapshot() };
      }
    } catch (error) {
      failed = true; result = { state: snapshot() };
      t.diagnostic(JSON.stringify({ nativeError: { name: expected!.exception, parameterName: expected!.parameterName },
        nodeError: { name: failureProperty(error, 'name') ?? null, message: failureProperty(error, 'message') ?? null, code: failureProperty(error, 'code') ?? null, status: failureProperty(error, 'status') ?? null } }));
    }
    compare({ failed, result }, { failed: expected!.exception != null, result: expectedResult((expected!.result as { files: { Path: string; }[]; })) });
  });
  for (const sample of direct.input!) test(dialect + ': actual internal directory hook ' + sample.name, options, async t => {
    const fixture = await setupChildrenFixture(t), loaded = await seedSample(fixture, sample), item = loaded.item;
    const snapshot = () => stateProjection(item, fixture.stateRoot, sample.useResolvedLocations);
    if (Object.hasOwn(sample, 'flag')) markInternalFolderRefresh(item, sample.flag);
    // The native direct controls explicitly warm only the ID list. Read a real
    // empty repository list here; its nonnull ID list is observable without a private-field injection.
    if (['AggregateFolder', 'UserRootFolder'].includes(item.Type)) await fixture.store.run(session => withPostgresCachedFolderChildren({ session, library: fixture.library, item }, () => {}));
    let actual;
    if (sample.mode === 'before') actual = { changed: beforeMetadataRefresh(item, loaded), state: snapshot() };
    else {
      const requiresRefresh = await loaded.requiresRefresh!(), state = snapshot();
      actual = { requiresRefresh, state, changedAfter: beforeMetadataRefresh(item, loaded), after: snapshot() };
    }
    compare(actual, (fixtureValue(direct.native!, "results") as Array<Record<string, unknown>>).find((value) => value.name === sample.name)!.result!);
  });
  for (const sample of resolved.input!) test(dialect + ': actual internal directory resolve args ' + sample.name, options, async t => {
    const fixture = await setupChildrenFixture(t), loaded = await seedSample(fixture, sample), item = loaded.item;
    const result = await loaded.rootFolderResolveArgs(sample.setLocations);
    compare({ state: stateProjection(item, fixture.stateRoot, sample.setLocations || Boolean(fixtureValue(sample, 'useResolvedLocations'))),
      locations: projectLocations(result.locations, fixture.stateRoot, true),
      files: result.files.map((file) => ({ ...file, Path: projectFilePath(file.Path, fixture.stateRoot) })) },
    expectedResult(((fixtureValue(resolved.native!, "results") as Array<Record<string, unknown>>).find((value) => value.name === sample.name)!.result as { files: { Path: string; }[]; })));
  });
  for (const sample of cache.input!) test(dialect + ': actual EF-backed root child cache ' + sample.name, options, async t => {
    const fixture = await setupChildrenFixture(t), loaded = await seedSample(fixture, sample), item = loaded.item;
    const snapshot = () => stateProjection(item, fixture.stateRoot, Boolean(fixtureValue(sample, 'useResolvedLocations')));
    const childId = '97c00000-0000-0000-0000-000000000010', newId = '97c00000-0000-0000-0000-000000000011';
    const base = (await fixture.database.rows('BaseItems', { where: { Id: id } }))[0];
    await fixture.database.insert('BaseItems', { ...base, Id: childId, Type: typeName('Folder'), ParentId: id, Name: 'Old child', SortName: 'first', Data: '{}' });
    const children = () => fixture.store.run(session => withPostgresCachedFolderChildren({ session, library: fixture.library, item }, async source => {
      const result: Array<{ Id: string; Name: string | null | undefined; }> = [];
      for await (const page of source.pages()) result.push(...page.map(value => ({ Id: value.Id, Name: value.Name })));
      return result;
    }));
    const warm = await children();
    await fixture.database.update('BaseItems', { Id: childId }, { Name: 'Changed child' });
    await fixture.database.insert('BaseItems', { ...base, Id: newId, Type: typeName('Folder'), ParentId: id, Name: 'New child', SortName: 'second', Data: '{}' });
    const observations: Array<{ operation: unknown; changed: unknown; state: ReturnType<typeof snapshot> }> = [];
    for (const operation of sample.operations) {
      let changed: boolean | null = null;
      if (operation === 'before') changed = beforeMetadataRefresh(item, loaded);
      else if (operation === 'requires') changed = await loaded.requiresRefresh!();
      else if (operation === 'release') releaseCachedFolderChildren(item);
      else if (operation === 'setter') setFolderChildren(item, null);
      observations.push({ operation, changed, state: snapshot() });
    }
    compare({ warm, observations, children: await children(), state: snapshot() }, (fixtureValue(cache.native!, "results") as Array<Record<string, unknown>>).find((value) => value.name === sample.name)!.result!);
  });
}
