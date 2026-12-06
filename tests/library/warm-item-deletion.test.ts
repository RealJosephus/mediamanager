import type { WritableTestDouble } from '../helpers/test-double.ts';


import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import { internalImagePath } from '../../src/metadata/image-paths.js';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { itemDeletionFixture, directoryDeletionInputs } from './item-deletion-fixture.ts';
import { setupPlaylistDeletion, playlistDeletionId as id } from './playlist-deletion-fixture.ts';
import { discoveryFixture } from './video-discovery-fixture.ts';
import { cloneNativeItemEntity, newNativeItemEntity } from '../../src/library/native-item-entity.js';
import { ItemCreationService } from '../../src/library/item-creation-service.js';
import { idKey } from '../../src/library/records.js';
import { tableDefinition } from '../../src/database/model.js';
import { updateLiveItemRepository } from '../../src/library/live-item-repository.js';
import { persistMetadata } from '../../src/metadata/persistence.js';
import { ItemUpdateType } from '../../src/metadata/save-manager.js';
import { currentWarmFixture } from './warm-fixture.ts';
const { input, current } = await currentWarmFixture<typeof import('./fixtures/warm-item-deletion/input.json'), Omit<typeof import('./fixtures/warm-item-deletion/native.json'), 'candidateVerified'>>(new URL('./fixtures/warm-item-deletion/', import.meta.url), 'warm-item-deletion');
export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];
const enabled = { skip: !process.env.MEDIAMANAGER_JELLYFIN_DLL, timeout: 240000 };
const postgres = { ...enabled, skip: enabled.skip || !process.env.MEDIAMANAGER_TEST_POSTGRES };

test('current Native warm deletion records all hydrated and created entity lifecycles', enabled, async () => {
  const native = await current();
  assert.equal(native.actualWarmItemDeletion, true);
  assert.equal(input.length, 24);
  assert.deepEqual(native.results.map((row) => row.name), input.map((row) => row.name));
  assert.equal(input.filter((row) => row.created).length, 8);
  for (const row of native.results) {
    assert.equal(row.exception, null); assert.equal(row.secondException, null); assert.equal(row.closureLookup, false);
    assert.ok(row.initialRows.every((item: {}) => Object.keys(item).length === 72));
    assert.ok(row.rows.every((item: {}) => Object.keys(item).length === 72));
    assert.equal(row.firstRows.some((item: { Id: string }) => item.Id === id(4)), false);
  }
});
for (const sample of input) test('postgres: warm item deletion matches current Native ' + sample.name, postgres, async t => {
  const native = await current();
  const expected = native.results.find((result) => result.name === sample.name);
  assert.ok(expected, sample.name);
  const value = await setupPlaylistDeletion(t, sample, expected);
  if (sample.created) {
    // The clone contains only recorded initial entity values. Real creation
    // must retain this distinct live draft and publish its frame after COMMIT.
    const existing = await value.creator.getItemById(id(4)); assert.ok(existing);
    const draft = cloneNativeItemEntity(existing);
    value.creator.unregisterItem(draft.Id);
    await value.creator.createItems([draft], await value.creator.getItemById(id(2)));
    const initial = await value.project(null);
    assert.deepEqual(initial.rows, value.normalizeRows(expected.initialRows));
    assert.deepEqual(initial.files, expected.initialFiles); assert.deepEqual(initial.links, expected.initialLinks);
  }
  await value.operation();
  const first = await value.project(null);
  assert.deepEqual(first.rows, value.normalizeRows(expected.firstRows));
  assert.deepEqual(first.links, expected.firstLinks);
  assert.deepEqual(first.files, expected.firstFiles); assert.deepEqual(first.calls, expected.firstCalls);
  const item = await value.creator.getItemById(id(4));
  assert.equal(item !== null, expected.lookupAfterFirst);
  value.calls.length = 0; value.events.length = 0;
  if (item) await value.fixture.library.deleteItem(item, { DeleteFileLocation: sample.secondSource });
  const final = await value.project(null);
  assert.deepEqual(final.rows, value.normalizeRows(expected.rows));
  assert.deepEqual(final.links, expected.links); assert.deepEqual(final.files, expected.files);
  assert.deepEqual(final.calls, expected.calls); assert.equal(final.closureLookup, expected.closureLookup);
  assert.equal(final.targetParentId, expected.targetParentId); assert.equal(final.targetLookup, expected.targetLookup);
});
async function setupWarm(t: test.TestContext) {
  const native = await current();
  const sample = input.find((sample) => sample.name === 'video-warm-source');
  assert.ok(sample);
  const expected = native.results.find((row) => row.name === sample.name);
  assert.ok(expected, sample.name);
  const value = await setupPlaylistDeletion(t, sample, expected);
  const row = (await value.fixture.database.rows('BaseItems', { where: { Id: id(4) } }))[0];
  await value.operation();
  const item = await value.creator.getItemById(id(4)); assert.ok(item);
  return { ...value, item, row };
}

for (const suffix of ['db', 'source']) test('postgres: warm Folder deletion ignores a drifted stored folder flag ' + suffix, postgres, async t => {
  const native = await current();
  const sample = input.find((row) => row.name === 'folder-warm-' + suffix);
  assert.ok(sample);
  const expected = native.results.find((row) => row.name === sample.name);
  assert.ok(expected, sample.name);
  const value = await setupPlaylistDeletion(t, sample, expected);
  const cached = await value.creator.getItemById(id(4));
  assert.equal(cached!.IsFolder, true);
  assert.equal(await value.fixture.database.update('BaseItems', { Id: id(4) }, { IsFolder: false }), 1n);
  assert.equal((await value.fixture.database.rows('BaseItems', { where: { Id: id(4) } }))[0].IsFolder, false);
  await value.operation();
  const retained = await value.creator.getItemById(id(4));
  assert.ok(retained); assert.equal(retained.IsFolder, true); assert.equal(retained.Path, cached!.Path);
  const first = await value.project(null);
  assert.deepEqual(first.rows, value.normalizeRows(expected.firstRows));
  assert.deepEqual(first.files, expected.firstFiles); assert.deepEqual(first.calls, expected.firstCalls);
  value.calls.length = 0; value.events.length = 0;
  await value.fixture.library.deleteItem(retained, { DeleteFileLocation: suffix === 'source' });
  const final = await value.project(null);
  assert.deepEqual(final.rows, value.normalizeRows(expected.rows));
  assert.deepEqual(final.links, expected.links); assert.deepEqual(final.files, expected.files);
  assert.deepEqual(final.calls, expected.calls);
});
for (const scenario of ['unregistered-clone', 'registered-clone', 'changed-source-path', 'missing-save']) {
  test('postgres: missing-row warm lifecycle rejects ' + scenario, postgres, async t => {
    const value = await setupWarm(t), before = await value.project(null);
    let item = value.item;
    if (scenario.endsWith('clone')) item = cloneNativeItemEntity(item);
    if (scenario === 'registered-clone') value.creator.registerItem(item);
    if (scenario === 'changed-source-path') item.Path = item.Path!.replace('closure.mkv', 'sibling.keep');
    const operation = scenario === 'missing-save'
      ? () => updateLiveItemRepository(item, { loadContext: value.fixture.loadContext, itemCreation: value.creator, updateReason: ItemUpdateType.MetadataImport,
        updates: { update: () => assert.fail('Missing-row save must not reach a saver/provider.') } })
      : () => value.fixture.library.deleteItem(item, { DeleteFileLocation: true });
    await assert.rejects(operation, { code: 'metadata-conflict', status: 409 });
    assert.deepEqual(await value.project(null), before);
  });
}
test('postgres: warm deletion detects a reinserted row before file/provider side effects', postgres, async t => {
  const value = await setupWarm(t), before = await value.project(null);
  const load = value.fixture.loadContext; let inserted = false;
  (value.fixture.library.itemDeletion! as WritableTestDouble<NonNullable<typeof value.fixture.library.itemDeletion>>).loadContext = new Proxy(load, { async apply(target, _receiver, args: Parameters<typeof load>) {
    const loaded = await target(...args);
    if (args[0] === value.item.Id && !inserted) {
      assert.equal(loaded.snapshot, undefined);
      await value.fixture.database.insert('BaseItems', { ...value.row, OwnerId: null }); inserted = true;
    }
    return loaded;
  } });
  await assert.rejects(() => value.fixture.library.deleteItem(value.item, { DeleteFileLocation: true }), { code: 'metadata-conflict', status: 409 });
  assert.equal(inserted, true);
  const after = await value.project(null);
  assert.deepEqual(after.files, before.files); assert.deepEqual(after.calls, before.calls);
  assert.equal(after.rows.filter((row) => row.Id === id(4)).length, 1);
});
test('postgres: bounded accessed-item pressure leaves a deleted row absent after cache eviction', postgres, async t => {
  const value = await setupWarm(t);
  for (let index = 100; index < 4000; index += 1) {
    const item = newNativeItemEntity('MediaBrowser.Controller.Entities.Video'); item.Id = id(index); item.Name = 'cache-pressure-' + index;
    value.creator.registerItem(item);
    const accessed = await value.creator.getItemById(item.Id);
    assert.ok(accessed); assert.equal(idKey(accessed.Id), idKey(item.Id)); assert.equal(accessed.Name, item.Name);
  }
  assert.equal(await value.creator.getItemById(id(4)), null);
  const after = await value.project(null);
  assert.equal(after.rows.some((row) => row.Id === id(4)), false); assert.equal(after.closureLookup, false);
});

for (const scenario of ['committed', 'rolled-back']) test('postgres: live repository frames advance only after a ' + scenario + ' batch save', postgres, async t => {
  const native = await current();
  const sample = input.find((sample) => sample.name === 'video-warm-source');
  assert.ok(sample);
  const expected = native.results.find(row => row.name === sample.name);
  assert.ok(expected, sample.name);
  const value = await setupPlaylistDeletion(t, sample, expected);
  const item = await value.creator.getItemById(id(4)); assert.ok(item);
  const before = structuredClone(value.creator.retainedRepositorySnapshot(item));
  assert.ok(before); assert.equal(Object.keys(before).length, 72);
  const rows = await value.fixture.database.rows('BaseItems'); item!.Name = 'saved-warm-frame';
  if (scenario === 'rolled-back') {
    await value.fixture.database.client.query("CREATE FUNCTION warm_frame_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.\"Id\" = '" + value.item!.Id + "' THEN RAISE EXCEPTION 'Controlled second-item save failure'; END IF; RETURN NEW; END $$");
    await value.fixture.database.client.query('CREATE TRIGGER warm_frame_failure BEFORE UPDATE ON "BaseItems" FOR EACH ROW EXECUTE FUNCTION warm_frame_failure()');
    const second = value.item; assert.ok(second);
    await assert.rejects(() => value.creator.saveItems([item, second]), /Controlled second-item save failure/u);
    assert.deepEqual(value.creator.retainedRepositorySnapshot(item!), before);
    assert.deepEqual(await value.fixture.database.rows('BaseItems'), rows);
  } else {
    await value.creator.saveItems([item]);
    const saved = (await value.fixture.database.rows('BaseItems', { where: { Id: item!.Id } }))[0];
    assert.equal(saved.Name, item!.Name); assert.deepEqual(value.creator.retainedRepositorySnapshot(item!), saved);
    await value.fixture.database.delete('BaseItems', { Id: item!.Id });
    const retained = await value.creator.getItemById(item!.Id);
    assert.ok(retained); assert.equal(idKey(retained.Id), idKey(saved.Id)); assert.equal(retained.Name, saved.Name);
    assert.deepEqual(value.creator.retainedRepositorySnapshot(retained), saved);
  }
});

test('postgres: bounded version-frame query publishes actual committed rows before warm row deletion', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES
}, async t => {
  const samples: typeof import('./fixtures/video-version-discovery/input.json') = JSON.parse(await readFile(new URL('./fixtures/video-version-discovery/input.json', import.meta.url), 'utf8'));
  const sample = samples.find(row => row.name === 'update-new-version-inherits-mixed');
  const { fixture, loaded } = await discoveryFixture(t, 'postgres', sample!);
  const creator = new ItemCreationService(fixture); fixture.library.itemCreation = creator;
  await fixture.host.updates.updateRepository(loaded, { Item: loaded.item, Images: null }, ItemUpdateType.MetadataImport, {
    persist: (_updated, result, options) => persistMetadata(fixture.store, loaded, result, options),
  });
  assert.ok(loaded.newVersionSnapshots); assert.equal(loaded.newVersionSnapshots.length, 1);
  const [frame] = loaded.newVersionSnapshots;
  const [persisted] = await fixture.database.rows('BaseItems', { where: { Id: frame.Id } });
  assert.deepEqual(frame, persisted); assert.equal(Object.keys(frame).length, 72);
  const cached = await creator.getItemById(frame.Id);
  assert.equal(idKey(cached!.Id), idKey(frame.Id)); assert.deepEqual(creator.retainedRepositorySnapshot(cached!), persisted);
  for (const link of await fixture.database.rows('LinkedChildren', { where: { ChildId: frame.Id } })) {
    await fixture.database.delete('LinkedChildren', Object.fromEntries(tableDefinition('LinkedChildren').primaryKey.map(key => [key, link[key as keyof typeof link]] as const)));
  }
  await fixture.database.delete('BaseItems', { Id: frame.Id });
  const retained = await creator.getItemById(frame.Id);
  assert.ok(retained); assert.equal(idKey(retained.Id), idKey(persisted.Id)); assert.equal(retained.Name, persisted.Name);
  assert.deepEqual(creator.retainedRepositorySnapshot(retained), persisted);
});

test('a live DVD type on a regular file reproduces the designated platform file and database outcome', postgres, async t => {
  const ordinary = directoryDeletionInputs.find(sample => sample.name === 'delete-movie-source-directory');
  assert.ok(ordinary);
  const scene = { ...ordinary, name: 'live-dvd-on-file', persistedVideoType: 'VideoFile', liveVideoType: 'Dvd', recordDeletePhases: true };
  const root = validationOutputRoot();
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(path.join(root, 'live-dvd-on-file-'));
  const bytes = Buffer.from(JSON.stringify([scene]));
  const inputPath = path.join(directory, 'input.json'), output = path.join(directory, 'native');
  await writeFile(inputPath, bytes, { flag: 'wx' });
  await recordOracle({ project: fileURLToPath(new URL('./fixtures/warm-item-deletion/current/Oracle.csproj', import.meta.url)),
    output, args: [inputPath, '{output}/native.json', '{output}/state'] });
  const native: { inputSha256: string; results: Array<{
    name: string; deletePaths: Array<{ path: string; directory: boolean }>; failure: string | null;
    source: boolean; internalMarker: boolean; row: boolean; lookup: boolean; removed: boolean;
  }> } = JSON.parse(await readFile(path.join(output, 'native.json'), 'utf8'));
  assert.equal(native.inputSha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(native.results.length, 1);
  const [expected] = native.results;
  assert.equal(expected.name, scene.name);
  const source = '$STATE/media/' + ordinary.files[0];
  assert.deepEqual(expected.deletePaths.map(entry => ({ ...entry, path: entry.path.replaceAll('\\', '/') })), [{ path: source, directory: true }]);

  const { fixture, item, creator, loaded, events, assets, marker } = await itemDeletionFixture(t, 'postgres', ordinary.name);
  item.VideoType = 'Dvd';
  const [result] = await Promise.allSettled([fixture.library.deleteItem(item, { DeleteFileLocation: true }, loaded.parent)]);
  const filename = '/discovery-write/discovery/' + ordinary.files[0];
  const [file, internal] = await Promise.allSettled([fixture.vfs.stat(filename), assets.stat(marker)]);
  for (const observation of [file, internal]) {
    if (observation.status === 'rejected') assert.equal(observation.reason?.code, 'not-found');
  }
  const actual = { failed: result.status === 'rejected', source: file.status === 'fulfilled', internalMarker: internal.status === 'fulfilled',
    row: (await fixture.database.rows('BaseItems', { where: { Id: item.Id } })).length === 1,
    lookup: (await creator.getItemById(item.Id)) != null, removed: events.some(([event]) => event === 'removed') };
  const reference = { failed: expected.failure !== null, source: expected.source, internalMarker: expected.internalMarker, row: expected.row,
    lookup: expected.lookup, removed: expected.removed };
  await writeFile(path.join(directory, 'comparison.json'), JSON.stringify({ platform: process.platform, nativeException: expected.failure, actual, reference }), { flag: 'wx' });
  assert.deepEqual(actual, reference);
});

test('Trailer and Episode disc directories use the source targets chosen by the actual Native item', postgres, async t => {
  const cases = (['Trailer', 'Episode'] as const).flatMap(type =>
    (['Dvd', 'BluRay'] as const).flatMap(disc => [false, true].map(mixed => {
      const name = [type.toLowerCase(), disc.toLowerCase(), mixed ? 'mixed' : 'dedicated'].join('-');
      return { name, videoEntityType: type, persistedVideoType: disc, liveVideoType: disc, files: [name],
        directory: true, deleteSource: true, mixed, recordDiscSidecar: true };
    })));
  const destination = await mkdtemp(path.join(validationOutputRoot(), 'native-disc-targets-'));
  const inputPath = path.join(destination, 'input.json'), output = path.join(destination, 'native');
  const bytes = Buffer.from(JSON.stringify(cases));
  await writeFile(inputPath, bytes, { flag: 'wx' });
  await recordOracle({ project: fileURLToPath(new URL('./fixtures/warm-item-deletion/current/Oracle.csproj', import.meta.url)),
    output, args: [inputPath, '{output}/native.json', '{output}/state'] });
  const native: { inputSha256: string; results: Array<{
    name: string; deletePaths: Array<{ path: string; directory: boolean }>; failure: string | null;
    source: boolean; childRetained: boolean; siblingRetained: boolean; sidecarRetained: boolean; internalMarker: boolean;
    row: boolean; lookup: boolean; removed: boolean;
  }> } = JSON.parse(await readFile(path.join(output, 'native.json'), 'utf8'));
  assert.equal(native.inputSha256, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(native.results.map(value => value.name), cases.map(sample => sample.name));
  const { fixture, creator, loaded, assets, events } = await itemDeletionFixture(t, 'postgres');
  const parent = loaded.parent;
  assert.ok(parent?.Path);
  const mount = '/discovery-write/discovery';
  await fixture.vfs.write(mount + '/sibling.keep', Buffer.from('sibling'));
  for (const [index, sample] of cases.entries()) {
    const expected = native.results[index], nativePath = '$STATE/media/' + sample.files[0];
    const episode = sample.videoEntityType === 'Episode';
    const nativeTargets = [{ path: nativePath, directory: !episode }];
    if (sample.mixed) nativeTargets.push({ path: nativePath + '.xml', directory: false });
    assert.deepEqual(expected.deletePaths.map(entry => ({ ...entry, path: entry.path.replaceAll('\\', '/') })),
      nativeTargets, sample.name);
    const item = newNativeItemEntity(episode ? 'MediaBrowser.Controller.Entities.TV.Episode' : 'MediaBrowser.Controller.Entities.Trailer');
    const source = mount + '/' + sample.files[0];
    Object.assign(item, { Id: id(20 + index), Name: sample.name, Path: path.join(parent.Path, sample.files[0]),
      VideoType: sample.liveVideoType, ParentId: parent.Id, IsInMixedFolder: sample.mixed });
    await fixture.vfs.mkdir(source);
    await fixture.vfs.write(source + '/source.txt', Buffer.from('source'));
    await fixture.vfs.write(source + '.xml', Buffer.from('video-sidecar'));
    await fixture.library.createItems([item], parent);
    const marker = path.join(internalImagePath(item, loaded.metadataPath), 'disc-marker.txt');
    await assets.write(marker, Buffer.from('internal'));
    const settled: [PromiseSettledResult<unknown>] = await Promise.allSettled([
      fixture.library.deleteItem(item, { DeleteFileLocation: true }, parent),
    ]);
    const [result] = settled;
    const present = async (probe: PromiseLike<unknown>) => {
      try { await probe; return true; }
      catch (error) {
        assert.equal(failureProperty(error, 'code'), 'not-found', sample.name);
        return false;
      }
    };
    const actual = {
      failed: result.status === 'rejected',
      source: await present(fixture.vfs.stat(source)),
      childRetained: await present(fixture.vfs.stat(source + '/source.txt')),
      siblingRetained: await present(fixture.vfs.stat(mount + '/sibling.keep')),
      sidecarRetained: await present(fixture.vfs.stat(source + '.xml')),
      internalMarker: await present(assets.stat(marker)),
      row: (await fixture.database.rows('BaseItems', { where: { Id: item.Id } })).length === 1,
      lookup: (await creator.getItemById(item.Id)) != null,
      removed: events.some(([event, itemId]) => event === 'removed' && itemId === idKey(item.Id)),
    };
    const reference = { failed: expected.failure !== null, source: expected.source, childRetained: expected.childRetained,
      siblingRetained: expected.siblingRetained, sidecarRetained: expected.sidecarRetained, internalMarker: expected.internalMarker,
      row: expected.row, lookup: expected.lookup, removed: expected.removed };
    t.diagnostic(JSON.stringify({ scene: sample.name, platform: process.platform, nativeException: expected.failure, actual, reference }));
    assert.deepEqual(actual, reference, sample.name);
  }
});
