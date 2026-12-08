import { fixtureValue } from '../helpers/required-fixture.ts';


import type { WritableTestDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { MetadataChildrenOptions } from '../../src/library/metadata-children.js';
import type { NativeItemEntity } from '../../src/library/native-item-entity-contracts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { ItemCreationService } from '../../src/library/item-creation-service.js';
import { isNativeItemEntity } from '../../src/library/native-item-entity.js';
import { LinkedChildReferenceService } from '../../src/library/linked-child-reference-service.js';
import { setPrimaryVersion, updateLiveItemRepository } from '../../src/library/live-item-repository.js';
import { EMPTY_ID, idKey, sameId } from '../../src/library/records.js';
import { setFolderChildren } from '../../src/library/folder-cache.js';
import { internalImagePath } from '../../src/metadata/image-paths.js';
import { observeComparison } from '../comparison-observations.ts';
import { createMetadataChildren } from '../../src/library/metadata-children.js';

import { directoryDeletionInputs as input, itemDeletionFixture as setup } from './item-deletion-fixture.ts';

type DeletionFixture = Awaited<ReturnType<typeof setup>>;
type ImageUpdateContext = Parameters<DeletionFixture['fixture']['host']['images']['updateImages']>[0];
const deletionTables = ['BaseItems', 'LinkedChildren', 'AncestorIds', 'BaseItemProviders'] as const;
const rows = (fixture: DeletionFixture['fixture']) => Promise.all(deletionTables.map(table => fixture.database.rows(table)));

const fieldValue = (value: unknown): unknown => Array.isArray(value) ? value.map(fieldValue)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, fieldValue(entry)])) : value;
const lookupFields = (item: null | NativeItemEntity) => item == null ? null : Object.fromEntries([
  'Id', 'Type', 'NativeType', 'Name', 'Path', 'ParentId', 'OwnerId', 'ChannelId', 'PrimaryVersionId', 'PresentationUniqueKey',
  'MediaType', 'IsFolder', 'IsVirtualItem', 'IsInMixedFolder', 'VideoType', 'AdditionalParts', 'LocalAlternateVersions', 'LinkedAlternateVersions',
].map(key => [key, fieldValue((item[key] as Parameters<typeof fieldValue>[0]))] as const));

async function physicalChildFields(fixture: MetadataChildrenOptions, parent: NativeItemEntity | undefined | null) {
  assert.ok(parent);
  const children = await createMetadataChildren(fixture).physical(parent), values: Array<ReturnType<typeof lookupFields>> = [];
  try { for await (const page of children.pages()) for (const child of page) values.push(lookupFields(child)); }
  finally { await children.close(); }
  return values;
}

async function lookupFrame({ fixture, loaded, creator, item }: { fixture?: MetadataChildrenOptions; loaded?: { parent: NativeItemEntity } | import('../../src/library/metadata-context.js').LibraryMetadataContext; creator?: ItemCreationService; item?: NativeItemEntity | null }) {
  return { item: lookupFields(await creator!.getItemById(item!.Id)), children: await physicalChildFields(fixture!, loaded!.parent) };
}

async function assertRemainingChildren(fixture: Awaited<ReturnType<typeof setup>>['fixture'], parent: Awaited<ReturnType<typeof setup>>['loaded']['parent'], removedIds: string[]) {
  const warm = await physicalChildFields(fixture, parent!);
  const cold = await fixture.loadContext(parent!.Id);
  try {
    const expected = await physicalChildFields(fixture, cold.item);
    assert.equal(expected.some(child => removedIds.some(id => sameId(child!.Id, id))), false);
    assert.deepEqual(warm, expected);
  } finally { await cold.dispose(); }
}

async function unchanged(value: Awaited<ReturnType<typeof setup>>, before: unknown[], parentId: string, frame: Awaited<ReturnType<typeof lookupFrame>>) {
  const { fixture, item, events, assets, marker } = value;
  assert.deepEqual(await rows(fixture), before);
  assert.equal(item!.ParentId, parentId);
  assert.deepEqual(await lookupFrame(value), frame);
  assert.deepEqual(events, []);
  assert.equal((await assets.stat(marker)).kind, 'file');
  assert.equal((await fixture!.vfs.stat('/discovery-write/discovery/Film/Film (2025).mkv')).kind, 'file');
}

const transactionActive = (database: import('../../src/database/postgres.js').PostgresDatabase) => database.inTransaction;
const databaseFault = (error: unknown) => failureProperty(error, 'code') === 'P0001';

async function addManualReference(value: Awaited<ReturnType<typeof setup>>, child: NativeItemEntity) {
  const { fixture, loaded } = value;
  await fixture.database.insert('LinkedChildren', {
    ParentId: loaded.parent!.Id,
    ChildId: child.Id,
    ChildType: 0,
    SortOrder: 99
  });
  loaded.parent!.LinkedChildren = await fixture.store.run((db)=>fixture.linkedChildren.load((db as Parameters<typeof fixture.linkedChildren.load>[0]),loaded.parent!.Id));
}

const directDiscScenes = [
  ['delete-direct-dvd-preserve-source', 'Movie', 'Dvd'],
  ['delete-direct-bluray-preserve-source', 'MusicVideo', 'BluRay'],
  ['delete-direct-dvd-ifo-preserve-source', 'Video', 'Dvd']
] satisfies [unknown, unknown, unknown][];

const discSourceScenes = [
  ['delete-direct-bluray-source-directory', false, 'BluRay'],
  ['delete-multidisc-dvd-source-directory', true, 'Dvd'],
  ['delete-multidisc-bluray-source-directory', true, 'BluRay']
] satisfies [unknown, unknown, unknown][];

async function assertStackedDiscsRemoved(fixture: Awaited<ReturnType<typeof setup>>['fixture'], item: NativeItemEntity) {
  for (const identityPath of [item.Path, ...(item.AdditionalParts as Iterable<unknown>)]) {
    const disc = fixture.identityMap.resolve({ identityPath: identityPath as undefined | null | string });
    await assert.rejects(fixture.vfs.stat(disc), { code: 'not-found' });
  }
  // DATA-1 safety: multi-disc fixture contains an unowned Film/notes.txt file,
  // so deleting the stacked discs preserves the containing directory and notes.txt.
  assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film/notes.txt')).kind, 'file');
}

const parentIdForDrift = ({ loaded }: DeletionFixture) => {
  assert.ok(loaded.parent);
  return loaded.parent.Id;
};

const discAuthorizationFields = [
  ['IsInMixedFolder', 'mixed-folder', true],
  ['OwnerId', 'owner', parentIdForDrift],
  ['PrimaryVersionId', 'primary-version', parentIdForDrift],
  ['ChannelId', 'channel', parentIdForDrift]
] as const;

async function setPersistedVideoType(fixture: DeletionFixture['fixture'], item: NativeItemEntity, videoType: string) {
  const [row] = await fixture.database.rows('BaseItems', { where: { Id: item.Id } });
  const data = JSON.parse(row.Data!);
  data.VideoType = videoType;
  await fixture.database.update('BaseItems', { Id: item.Id }, { Data: JSON.stringify(data) });
}

async function addIndependentFileVersion(value: Awaited<ReturnType<typeof setup>>) {
  const { fixture, item, loaded, creator } = value;
  const [row] = await fixture.database.rows('BaseItems', { where: { Id: item.Id } });
  const Id = 'DA666666-6666-6666-6666-666666666666';
  await fixture.adapter.mkdir!('/discovery/Other');
  await fixture.adapter.write!('/discovery/Other/Other.mkv', Buffer.from('independent file version'));
  await fixture.database.insert('BaseItems', { ...row, Id, Name: 'Other version',
    Path: path.join(loaded.parent!.Path!, 'Other', 'Other.mkv'), ParentId: loaded.parent!.Id,
    OwnerId: null, PrimaryVersionId: null, PresentationUniqueKey: idKey(Id),
    Data: JSON.stringify({ ...JSON.parse((row.Data as string)), VideoType: 'VideoFile', AdditionalParts: [],
      LocalAlternateVersions: [], LinkedAlternateVersions: [] }) });
  for (const ancestor of await fixture.database.rows('AncestorIds', { where: { ItemId: item.Id } })) {
    await fixture.database.insert('AncestorIds', { ...ancestor, ItemId: Id });
  }
  return creator.getItemById(Id);
}

async function linkIndependentVersion({ fixture, creator }: DeletionFixture, primary: NativeItemEntity, alternate: NativeItemEntity) {
  const update = (item: NativeItemEntity) => updateLiveItemRepository(item, {
    loadContext: fixture.loadContext, itemCreation: creator, updateReason: 16,
    updates: { update: (loaded, result, reason, options) =>
      fixture.host.updates.update(loaded, { Item: result.Item, Images: null }, reason, options) },
  });
  primary.LinkedAlternateVersions = [{ ItemId: alternate.Id, Type: 3 }];
  await update(primary);
  creator.unregisterItem(alternate.Id);
  const reloaded = await creator.getItemById(alternate.Id);
  assert.ok(reloaded);
  alternate = reloaded;
  assert.equal(idKey(alternate.PrimaryVersionId), idKey(primary.Id));
  setPrimaryVersion(alternate, primary.Id);
  alternate.OwnerId = EMPTY_ID;
  await update(alternate);
  assert.deepEqual((await fixture.database.rows('LinkedChildren', {
    where: { ParentId: primary.Id, ChildType: 3 }
  })).map((row) => idKey(row.ChildId)), [idKey(alternate.Id)]);
  return alternate;
}

function installLinkedReferences(value: DeletionFixture, controls: {
  save?(item: NativeItemEntity): Promise<void>;
  validateSave?(item: NativeItemEntity): unknown;
  updateImages?(context: ImageUpdateContext): Promise<void>;
} = {}) {
  const { fixture, creator } = value, phases: Array<string[]> = [], updated: string[] = [];
  const authoritativeLoad = fixture.loadContext;
  const loadContext = async (...args: Parameters<typeof authoritativeLoad>) => {
    const loaded = await authoritativeLoad(...args);
    loaded.libraryOptions = { ...loaded.libraryOptions, MetadataSavers: ['Linked caller'] };
    return loaded;
  };
  fixture.registry.register({ id: 'linked-caller', name: 'Linked caller', providers: [{
    id: 'linked-caller-saver', name: 'Linked caller', kind: 'saver', itemTypes: ['Folder'],
    isEnabledFor: (_item, reason) => reason === 16,
    validateSave: async (current) => {
      assert.ok(isNativeItemEntity(current));
      assert.equal(transactionActive(fixture.database), false);
      phases.push(['validate', idKey(current.Id)]);
      await controls.validateSave?.(current);
    },
    save: async (current) => {
      assert.ok(isNativeItemEntity(current));
      assert.equal(transactionActive(fixture.database), false);
      phases.push(['saver', idKey(current.Id)]);
      await controls.save?.(current);
    }
  }] });
  const updateImages = fixture.host.images.updateImages.bind(fixture.host.images);
  fixture.host.images.updateImages = async (loaded, values, options) => {
    assert.equal(transactionActive(fixture.database), false);
    phases.push(['images', idKey(loaded.item.Id)]);
    await controls.updateImages?.(loaded);
    return updateImages(loaded, values, options!);
  };
  const updateRepository = fixture.host.updates.updateRepository.bind(fixture.host.updates);
  fixture.host.updates.updateRepository = async (context, result, reason, options) => {
    const primaryVersionId = 'PrimaryVersionId' in result.Item ? result.Item.PrimaryVersionId : undefined;
    phases.push(['update', idKey(result.Item.Id), idKey(primaryVersionId)]);
    return updateRepository(context, result, reason, options!);
  };
  fixture.host.updates.on('ItemUpdated', (event) => updated.push(idKey(event.Item.Id)));
  const service = new LinkedChildReferenceService({
    store: fixture.store,
    itemCreation: creator,
    loadContext,
    updates: fixture.host.updates
  });
  (value.fixture.library.itemDeletion! as WritableTestDouble<NonNullable<typeof value.fixture.library.itemDeletion>>).linkedChildReferences = { reroute: async (...ids: Parameters<typeof service.reroute>) => {
    assert.equal(ids.length, 2);
    assert.equal(transactionActive(fixture.database), false);
    phases.push(['reroute', ...ids.map(idKey)]);
    return service.reroute(...ids);
  } };
  const deleteItems = value.fixture.library.itemDeletion!.deleteItems.bind(value.fixture.library.itemDeletion);
  value.fixture.library.itemDeletion!.deleteItems = async (idsPlan, ...args) => {
    const ids=await fixture.store.run(async (db)=>(await db.client.query(idsPlan)).rows.map((row)=>row.Key));
    phases.push(['delete', ...ids.map(idKey)]);
    return deleteItems(idsPlan, ...args);
  };
  return { phases, updated, service };
}

for (const dialect of ['postgres']) {
  const databaseTest = (name: string, fn: test.TestFn | undefined) => test(`${dialect}: DeleteItem ${name}`, {
    skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES
  }, fn);

  for (const failSave of [false, true]) databaseTest(`promotes through the real NFO saver${failSave ? ' before a failed promotion SQL update' : ''}`, async t => {
    const { fixture, item, creator, loaded, events } = await setup(t, dialect, 'delete-primary-promotes-alternate', true);
    const [link] = await fixture.database.rows('LinkedChildren', { where: { ParentId: item.Id, ChildType: 2 } });
    const alternate = await creator.getItemById(link.ChildId), before = await rows(fixture);
    assert.equal(alternate!.Name, 'Film - 1080p');
    const update = fixture.database.update.bind(fixture.database), saved: string[] = [];
    fixture.database.update = async (table, where, changes) => {
      if (table === 'BaseItems' && sameId(where.Id, alternate!.Id)) {
        const handle = await fixture.vfs.openRead('/discovery-write/discovery/Film/movie.nfo');
        try { const chunks: Array<Buffer<ArrayBuffer>> = []; for await (const chunk of handle.stream) chunks.push(Buffer.from(chunk)); saved.push(Buffer.concat(chunks).toString('utf8')); }
        finally { await handle.close(); }
        if (failSave) return update(table, where, { ...changes, Type: null });
      }
      return update(table, where, changes);
    };
    const operation = fixture.library.deleteItem(item, { DeleteFileLocation: false }, loaded.parent);
    if (failSave) await assert.rejects(operation, /null|constraint|not-null/iu); else await operation;
    assert.equal(saved.length, 1); assert.match(saved[0], /<title>Film - 1080p<\/title>/u);
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film/movie.nfo')).kind, 'file');
    if (failSave) { assert.deepEqual(await rows(fixture), before); assert.deepEqual(events, []); }
    else {
      assert.equal(await creator.getItemById(item.Id), null);
      assert.deepEqual(lookupFields(await creator.getItemById(alternate!.Id)), lookupFields(alternate));
      const [row] = await fixture.database.rows('BaseItems', { where: { Id: alternate!.Id } });
      assert.equal(alternate!.PrimaryVersionId, null); assert.equal(row.PresentationUniqueKey, idKey(alternate!.Id));
      assert.ok(!row.OwnerId || sameId(row.OwnerId, EMPTY_ID));
      assert.deepEqual(events.at(-1), ['removed', idKey(item.Id)]);
    }
  });

  for (const [name, type, videoType] of directDiscScenes) databaseTest(`runs the DB-only ${videoType} ${type} lifecycle from the production resolver`, async t => {
    const value = await setup(t, dialect, name), { fixture, item, creator, loaded, resolved, events, assets, marker, externalData } = value;
    const sample = input.find(entry => entry.name === name);
    const source = `/discovery-write/discovery/${sample!.files[0]}`;
    const externalMarkers: Array<string> = [];
    for (const directory of externalData.paths(item, loaded)) {
      const externalMarker = path.join(directory, 'disc-delete-control.txt');
      await assets.write(externalMarker, Buffer.from('external disc deletion control'));
      externalMarkers.push(externalMarker);
    }
    assert.equal(item.Type, type);
    assert.equal(item.VideoType, videoType);
    assert.equal(item.IsFolder, false);
    assert.equal(item.Path, path.join(fixture.stateRoot, 'media', 'Film'));
    assert.deepEqual(item.AdditionalParts, []);

    const deleted = await fixture.library.deleteItem(item, { DeleteFileLocation: false }, loaded.parent, false);

    assert.equal(deleted, undefined);
    assert.equal(await creator.getItemById(item.Id), null);
    assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: item.Id } }), []);
    assert.equal((await fixture.vfs.stat(source)).kind, 'file', 'DB-only deletion preserves the disc source tree');
    await assert.rejects(assets.stat(marker), { code: 'not-found' });
    for (const externalMarker of externalMarkers) await assert.rejects(assets.stat(externalMarker), { code: 'not-found' });
    await assertRemainingChildren(fixture, loaded.parent, [item.Id]);
    assert.deepEqual(events, [['removed', idKey(item.Id)]]);
    assert.equal(resolved.length, 1);
  });

  databaseTest('deletes a resolved DVD source directory through the native disc lifecycle', async t => {
    const value = await setup(t, dialect, 'delete-direct-dvd-preserve-source');
    const { fixture, item, loaded, creator, events, assets, marker } = value;

    const deleted = await fixture.library.deleteItem(item, { DeleteFileLocation: true }, loaded.parent);

    assert.equal(deleted, undefined);
    assert.equal(await creator.getItemById(item.Id), null);
    assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: item.Id } }), []);
    await assert.rejects(fixture.vfs.stat('/discovery-write/discovery/Film'), { code: 'not-found' });
    await assert.rejects(assets.stat(marker), { code: 'not-found' });
    await assertRemainingChildren(fixture, loaded.parent, [item.Id]);
    assert.deepEqual(events, [['removed', idKey(item.Id)]]);
  });

  for (const [name, stacked, videoType] of discSourceScenes) databaseTest(`deletes the owned ${stacked ? 'multi-disc' : 'direct'} ${videoType} sources`, async t => {
    const { fixture, item, loaded, creator, events, assets, marker } = await setup(t, dialect, name);
    assert.equal(item.VideoType, videoType);
    assert.equal((fixtureValue(item, "AdditionalParts", "length") as number) > 0, stacked);
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Keep/sentinel.txt')).kind, 'file');

    const deleted = await fixture.library.deleteItem(item, { DeleteFileLocation: true }, loaded.parent);

    assert.equal(deleted, undefined);
    assert.equal(await creator.getItemById(item.Id), null);
    assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: item.Id } }), []);
    if (stacked) await assertStackedDiscsRemoved(fixture, item);
    else await assert.rejects(fixture.vfs.stat('/discovery-write/discovery/Film'), { code: 'not-found' });
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Keep/sentinel.txt')).kind, 'file');
    await assert.rejects(assets.stat(marker), { code: 'not-found' });
    assert.deepEqual(events, [['removed', idKey(item.Id)]]);
  });

  databaseTest('runs the DB-only multi-disc lifecycle without deleting either disc or outer sidecars', async t => {
    const { fixture, item, loaded, creator, events } = await setup(t, dialect, 'delete-multidisc-dvd-preserve-source');
    assert.equal(item.VideoType, 'Dvd');
    assert.equal(fixtureValue(item, "AdditionalParts", "length"), 1);

    await fixture.library.deleteItem(item, { DeleteFileLocation: false }, loaded.parent);

    assert.equal(await creator.getItemById(item.Id), null);
    for (const source of [
      '/discovery-write/discovery/Film/Film Disc 1/video_ts.ifo',
      '/discovery-write/discovery/Film/Film Disc 2/video_ts.ifo',
      '/discovery-write/discovery/Film/notes.txt'
    ]) assert.equal((await fixture.vfs.stat(source)).kind, 'file');
    assert.deepEqual(events, [['removed', idKey(item.Id)]]);
  });

  for (const [label, malformed] of [['explicit null', null], ['a non-array object', {}]] as const) databaseTest(
    `rejects a three-disc persisted LinkedAlternateVersions ${label} before side effects`, async t => {
      const value = await setup(t, dialect, 'delete-multidisc-dvd-source-directory');
      const { fixture, item, loaded, events, assets, marker, creator } = value;
      const [row] = await fixture.database.rows('BaseItems', { where: { Id: item.Id } });
      const data = JSON.parse(row.Data!);
      await fixture.adapter.mkdir!('/discovery/Film/Film Disc 3');
      await fixture.adapter.write!('/discovery/Film/Film Disc 3/video_ts.ifo', Buffer.from('third disc control'));
      const thirdPath = path.join(path.dirname(item.Path!), 'Film Disc 3');
      item.AdditionalParts = [...(item.AdditionalParts as Iterable<unknown>), thirdPath];
      data.AdditionalParts = [...(item.AdditionalParts as Iterable<unknown>)];
      data.LinkedAlternateVersions = malformed;
      await fixture.database.update('BaseItems', { Id: item.Id }, { Data: JSON.stringify(data) });
      const before = await rows(fixture), parentId = item.ParentId, frame = await lookupFrame({ fixture, loaded, creator, item });

      await assert.rejects(
        fixture.library.deleteItem(item, { DeleteFileLocation: true }, loaded.parent),
        { status: 501 }
      );

      assert.deepEqual(await rows(fixture), before);
      assert.equal(item.ParentId, parentId);
      assert.deepEqual(await lookupFrame({ fixture, loaded, creator, item }), frame);
      assert.deepEqual(events, []);
      assert.equal((await assets.stat(marker)).kind, 'file');
      assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film/Film Disc 1/video_ts.ifo')).kind, 'file');
      assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film/Film Disc 2/video_ts.ifo')).kind, 'file');
      assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film/Film Disc 3/video_ts.ifo')).kind, 'file');
    });

  for (const [scene, layout, source] of [
    ['delete-direct-dvd-preserve-source', 'direct disc', '/discovery-write/discovery/Film/VIDEO_TS/VTS_01_1.VOB'],
    ['delete-multidisc-dvd-source-directory', 'multi-disc', '/discovery-write/discovery/Film/Film Disc 1/video_ts.ifo']
  ] satisfies [unknown, unknown, unknown][]) for (const [field, label, maliciousValue] of discAuthorizationFields) {
    for (const side of ['persisted', 'live']) databaseTest(`rejects ${layout} ${side} ${label} authorization drift before side effects`, async t => {
      const value = await setup(t, dialect, scene);
      const { fixture, item, loaded, events, assets, marker, creator } = value;
      const changed = typeof maliciousValue === 'function' ? maliciousValue(value) : maliciousValue;
      if (side === 'persisted') await fixture.database.update('BaseItems', { Id: item.Id }, { [field]: changed });
      else if (field === 'IsInMixedFolder') item.IsInMixedFolder = maliciousValue;
      else item[field] = maliciousValue(value);
      const before = await rows(fixture), parentId = item.ParentId, frame = await lookupFrame({ fixture, loaded, creator, item });

      await assert.rejects(fixture.library.deleteItem(item, { DeleteFileLocation: true }, loaded.parent), { status: 501 });

      assert.deepEqual(await rows(fixture), before);
      assert.equal(item.ParentId, parentId);
      assert.deepEqual(await lookupFrame({ fixture, loaded, creator, item }), frame);
      assert.deepEqual(events, []);
      assert.equal((await assets.stat(marker)).kind, 'file');
      assert.equal((await fixture.vfs.stat(source)).kind, 'file');
    });
  }

  for (const [scene, layout, source] of [
    ['delete-direct-dvd-source-directory', 'direct disc', '/discovery-write/discovery/Film/VIDEO_TS/VTS_01_1.VOB'],
    ['delete-multidisc-dvd-source-directory', 'multi-disc', '/discovery-write/discovery/Film/Film Disc 1/video_ts.ifo']
  ] satisfies [unknown, unknown, unknown][]) for (const [persistedVideoType, liveVideoType] of [
    ['Dvd', 'VideoFile'],
    ['VideoFile', 'Dvd'],
    ['Dvd', 'BluRay']
  ] as const) databaseTest(`uses the live ${liveVideoType} deletion path for ${layout} with stored ${persistedVideoType}`, async t => {
    const value = await setup(t, dialect, scene);
    const { fixture, item, loaded, events, assets, marker, creator, externalData } = value;
    await setPersistedVideoType(fixture, item, persistedVideoType);
    item.VideoType = liveVideoType;
    const externalMarkers: Array<string> = [];
    for (const directory of externalData.paths(item, loaded)) {
      const externalMarker = path.join(directory, 'video-type-drift.txt');
      await assets.write(externalMarker, Buffer.from('external deletion control'));
      externalMarkers.push(externalMarker);
    }
    assert.ok(externalMarkers.length > 0);
    if (liveVideoType === 'VideoFile') {
      // DATA-1 safety divergence from native Jellyfin: when a persisted disc
      // directory drifts to live VideoFile, the parent folder contains unrelated
      // entries (Keep/sentinel.txt, primary.mkv, or Film/notes.txt) and must not
      // be wiped; file-scoped fallback refuses deleting a directory as a file.
      await assert.rejects(fixture.library.deleteItem(item, { DeleteFileLocation: true }, loaded.parent), { code: 'is-directory' });
      assert.equal((await fixture.vfs.stat(source)).kind, 'file');
      for (const other of ['/discovery-write/discovery/Keep/sentinel.txt', '/discovery-write/discovery/primary.mkv']) {
        assert.equal((await fixture.vfs.stat(other)).kind, 'file');
      }
      assert.equal((await fixture.database.rows('BaseItems', { where: { Id: item.Id } })).length, 1);
      return;
    }
    await fixture.library.deleteItem(item, { DeleteFileLocation: true }, loaded.parent);

    assert.equal(await creator.getItemById(item.Id), null);
    assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: item.Id } }), []);
    assert.deepEqual(events, [['removed', idKey(item.Id)]]);
    for (const removed of [marker, ...externalMarkers]) await assert.rejects(assets.stat(removed), { code: 'not-found' });
    await assert.rejects(fixture.vfs.stat(source), { code: 'not-found' });
    for (const other of ['/discovery-write/discovery/Keep/sentinel.txt', '/discovery-write/discovery/primary.mkv']) {
      assert.equal((await fixture.vfs.stat(other)).kind, 'file');
    }
  });

  for (const name of ['delete-direct-dvd-missing-source', 'delete-multidisc-dvd-missing-source']) {
    databaseTest(`deletes ${name.includes('multidisc') ? 'multi-disc' : 'direct-disc'} state when the outer source is already missing`, async t => {
      const { fixture, item, loaded, creator, events } = await setup(t, dialect, name);
      await fixture.vfs.delete('/discovery-write/discovery/Film', { recursive: true });

      await fixture.library.deleteItem(item, { DeleteFileLocation: true }, loaded.parent);

      assert.equal(await creator.getItemById(item.Id), null);
      assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: item.Id } }), []);
      assert.deepEqual(events, [['removed', idKey(item.Id)]]);
    });
  }

  databaseTest('rejects a multi-disc source on an ID-bound read-only mount before cleanup', async t => {
    const value = await setup(t, dialect, 'delete-multidisc-dvd-source-directory'), { fixture, item, loaded, creator, events, assets, marker } = value;
    fixture.vfs.mount({ path: '/readonly-disc', instanceId: 'fixture', root: '/discovery', capabilities: {} });
    fixture.identityMap.bind(item.Id, '/readonly-disc/Film/Film Disc 1');
    const before = await rows(fixture), parentId = item.ParentId, frame = await lookupFrame({ fixture, loaded, creator, item });

    await assert.rejects(fixture.library.deleteItem(item, { DeleteFileLocation: true }), { code: 'not-supported' });

    assert.deepEqual(await rows(fixture), before);
    assert.equal(item.ParentId, parentId);
    assert.deepEqual(await lookupFrame({ fixture, loaded, creator, item }), frame);
    assert.deepEqual(events, []);
    assert.equal((await assets.stat(marker)).kind, 'file');
  });

  databaseTest('rejects deleting a multi-disc outer directory when it is the VFS mount root', async t => {
    const value = await setup(t, dialect, 'delete-multidisc-dvd-source-directory'), { fixture, item, loaded, creator, events, assets, marker } = value;
    fixture.vfs.mount({ path: '/disc-root', instanceId: 'fixture', root: '/discovery/Film', capabilities: { delete: true } });
    fixture.identityMap.bind(item.Id, '/disc-root/Film Disc 1');
    const before = await rows(fixture), parentId = item.ParentId, frame = await lookupFrame({ fixture, loaded, creator, item });

    await assert.rejects(fixture.library.deleteItem(item, { DeleteFileLocation: true }), { code: 'permission-denied' });

    assert.deepEqual(await rows(fixture), before);
    assert.equal(item.ParentId, parentId);
    assert.deepEqual(await lookupFrame({ fixture, loaded, creator, item }), frame);
    assert.deepEqual(events, []);
    assert.equal((await assets.stat(marker)).kind, 'file');
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film/Film Disc 1/video_ts.ifo')).kind, 'file');
  });

  for (const deleteSource of [false, true]) databaseTest(`deletes Folder disc descendants${deleteSource ? ' and the parent source' : ' while preserving media'}`, async t => {
    const value = await setup(t, dialect, 'delete-direct-dvd-preserve-source');
    const { fixture, item, loaded, events, assets, marker, creator, externalData } = value;
    const parent = loaded.parent;
    // An imported Episode disc is a logical child, even though deleting that
    // Episode directly uses file-style GetDeletePaths rather than recursion.
    const [row] = await fixture.database.rows('BaseItems', { where: { Id: item.Id } });
    const episodeId = 'DA555555-5555-5555-5555-555555555555';
    await fixture.database.insert('BaseItems', { ...row, Id: episodeId,
      Type: 'MediaBrowser.Controller.Entities.TV.Episode', Name: 'Disc Episode',
      Path: path.join(parent!.Path!, 'Disc Episode'), ParentId: parent!.Id,
      Data: JSON.stringify({ ...JSON.parse(row.Data!), VideoType: 'BluRay' }) });
    await fixture.database.insert('AncestorIds', { ItemId: episodeId, ParentItemId: parent!.Id });
    await fixture.adapter.mkdir!('/discovery/Disc Episode');
    await fixture.adapter.mkdir!('/discovery/Disc Episode/BDMV');
    await fixture.adapter.write!('/discovery/Disc Episode/BDMV/index.bdmv', Buffer.from('imported disc control'));
    await fixture.adapter.write!('/outside-folder.txt', Buffer.from('outside parent control'));
    const episode = await creator.getItemById(episodeId);
    assert.equal(episode!.Type, 'Episode'); assert.equal(episode!.VideoType, 'BluRay');
    setFolderChildren(parent!, [item, episode!]);
    const metadataMarkers = new Set<string>([marker]);
    for (const target of [parent, item, episode]) {
      for (const directory of new Set([internalImagePath(target!, loaded.metadataPath),
        ...externalData.paths(target!, loaded)])) {
        const filename = path.join(directory, 'folder-disc-delete-control.txt');
        await assets.write(filename, Buffer.from('folder descendant metadata control'));
        metadataMarkers.add(filename);
      }
    }
    const sourceDeletes: Array<{ location: string; recursive: undefined | boolean }> = [] as Array<{ location: string; recursive: boolean | undefined; }>, remove = fixture.adapter.delete!.bind(fixture.adapter);
    fixture.adapter.delete = async (location, options) => {
      if (['/discovery', '/discovery/Film', '/discovery/Disc Episode'].includes(location)) {
        sourceDeletes.push({ location, recursive: options?.recursive });
      }
      return remove!(location, options);
    };

    await fixture.library.deleteItem(parent, { DeleteFileLocation: deleteSource }, null);

    for (const target of [parent, item, episode]) {
      assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: target!.Id } }), []);
      assert.deepEqual(await fixture.database.rows('AncestorIds', { where: { ItemId: target!.Id } }), []);
      assert.equal(await creator.getItemById(target!.Id), null);
    }
    assert.deepEqual(events, [['removed', idKey(item.Id)], ['removed', idKey(episode!.Id)], ['removed', idKey(parent!.Id)]]);
    for (const filename of metadataMarkers) await assert.rejects(assets.stat(filename), { code: 'not-found' });
    assert.deepEqual(sourceDeletes, deleteSource ? [{ location: '/discovery', recursive: true }] : [],
      'only the requested Folder removes media; descendants do not run separate source deletion');
    if (deleteSource) await assert.rejects(fixture.vfs.stat('/discovery-write/discovery'), { code: 'not-found' });
    else for (const filename of ['Film/VIDEO_TS/VTS_01_1.VOB', 'Disc Episode/BDMV/index.bdmv']) {
      assert.equal((await fixture.vfs.stat('/discovery-write/discovery/' + filename)).kind, 'file');
    }
    assert.equal((await fixture.vfs.stat('/discovery-write/outside-folder.txt')).kind, 'file');
  });

  for (const [scene, videoType, sourceFile] of [
    ['delete-direct-dvd-preserve-source', 'Dvd', 'Film/VIDEO_TS/VTS_01_1.VOB'],
    ['delete-direct-bluray-preserve-source', 'BluRay', 'Film/BDMV/index.bdmv']
  ] satisfies [unknown, unknown, unknown][]) for (const deleteSource of [false, true]) databaseTest(
    `${videoType} Episode ${deleteSource ? 'fails its required file delete after internal cleanup' : 'supports DB-only deletion while preserving its directory'}`,
    async t => {
      const { fixture, item, loaded, creator, assets, marker, events, externalData } = await setup(t, dialect, scene);
      // Imported directory episodes retain their persisted identity and source
      // type; only the native entity type differs from the resolver control.
      await fixture.database.update('BaseItems', { Id: item.Id }, { Type: 'MediaBrowser.Controller.Entities.TV.Episode' });
      creator.unregisterItem(item.Id);
      const episode = await creator.getItemById(item.Id);
      assert.equal(episode!.Type, 'Episode'); assert.equal(episode!.VideoType, videoType);
      assert.equal(episode!.IsFolder, false);
      assert.ok(episode);
      setFolderChildren(loaded.parent!, [episode]);
      const externalDirectory = path.join(episode!.Path!, 'Film.trickplay');
      assert.ok(externalData.paths(episode, loaded).includes(externalDirectory));
      const externalMarker = path.join(externalDirectory, 'episode-delete-control.txt');
      await assets.write(externalMarker, Buffer.from('external episode data'));
      await fixture.adapter.write!('/discovery/Film.nfo', Buffer.from('episode sidecar'));
      const before = await rows(fixture), parentId = episode!.ParentId, frame = await lookupFrame({ fixture, loaded, creator, item: episode });

      if (deleteSource) {
        await assert.rejects(fixture.library.deleteItem(episode, { DeleteFileLocation: true }, loaded.parent), {
          name: 'StorageError', code: 'is-directory'
        });
        assert.deepEqual(await rows(fixture), before);
        assert.equal(episode!.ParentId, parentId);
        assert.deepEqual(await lookupFrame({ fixture, loaded, creator, item: episode }), frame);
        assert.deepEqual(events, []);
        assert.equal((await assets.stat(externalMarker)).kind, 'file');
      } else {
        await fixture.library.deleteItem(episode, { DeleteFileLocation: false }, loaded.parent);
        assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: episode!.Id } }), []);
        assert.deepEqual(await fixture.database.rows('AncestorIds', { where: { ItemId: episode!.Id } }), []);
        assert.equal(await creator.getItemById(episode!.Id), null);
        await assertRemainingChildren(fixture, loaded.parent, [episode!.Id]);
        assert.deepEqual(events, [['removed', idKey(episode!.Id)]]);
        await assert.rejects(assets.stat(externalMarker), { code: 'not-found' });
      }
      await assert.rejects(assets.stat(marker), { code: 'not-found' });
      assert.equal((await fixture.vfs.stat('/discovery-write/discovery/' + sourceFile)).kind, 'file');
      assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film.nfo')).kind, 'file');
      assert.equal((await fixture.vfs.stat('/discovery-write/discovery/primary.mkv')).kind, 'file');
    });

  databaseTest('DB-only deletion preserves media-local trickplay used by a same-stem sibling', async t => {
    const { fixture, item, loaded, assets } = await setup(t, dialect, 'delete-direct-dvd-preserve-source');
    const trickplay = path.join(item.Path!, 'Film.trickplay', 'shared.txt');
    await assets.write(trickplay, Buffer.from('shared thumbnail'));
    await fixture.adapter.write!('/discovery/Film/Film.mp4', Buffer.from('sibling media'));
    await fixture.library.deleteItem(item, { DeleteFileLocation: false }, loaded.parent);
    assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: item.Id } }), []);
    assert.equal((await assets.stat(trickplay)).kind, 'file');
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film/Film.mp4')).kind, 'file');
  });

  databaseTest('does not extend direct-disc authorization to a multi-disc representation', async t => {
    const value = await setup(t, dialect, 'delete-direct-dvd-preserve-source');
    const { fixture, item, loaded, events, assets, marker, creator } = value;
    item.AdditionalParts = [path.join(item.Path!, 'Disc 2')];
    const before = await rows(fixture), parentId = item.ParentId, frame = await lookupFrame({ fixture, loaded, creator, item });

    await assert.rejects(
      fixture.library.deleteItem(item, { DeleteFileLocation: false }, loaded.parent),
      { status: 501 }
    );

    assert.deepEqual(await rows(fixture), before);
    assert.equal(item.ParentId, parentId);
    assert.deepEqual(await lookupFrame({ fixture, loaded, creator, item }), frame);
    assert.deepEqual(events, []);
    assert.equal((await assets.stat(marker)).kind, 'file');
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film/VIDEO_TS/VTS_01_1.VOB')).kind, 'file');
  });

  databaseTest('does not extend direct-disc authorization to an outgoing version relation', async t => {
    const value = await setup(t, dialect, 'delete-direct-dvd-preserve-source');
    const { fixture, item, loaded, events, assets, marker, creator } = value;
    const alternate = (await fixture.database.rows('BaseItems')).find(row =>
      !sameId(row.Id, item.Id) && !sameId(row.Id, loaded.parent!.Id) && row.IsFolder === false);
    assert.ok(alternate);
    await fixture.database.insert('LinkedChildren', {
      ParentId: item.Id, SortOrder: 0, ChildId: alternate.Id, ChildType: 2
    });
    const before = await rows(fixture), parentId = item.ParentId, frame = await lookupFrame({ fixture, loaded, creator, item });

    await assert.rejects(
      fixture.library.deleteItem(item, { DeleteFileLocation: false }, loaded.parent),
      { status: 501 }
    );

    assert.deepEqual(await rows(fixture), before);
    assert.equal(item.ParentId, parentId);
    assert.deepEqual(await lookupFrame({ fixture, loaded, creator, item }), frame);
    assert.deepEqual(events, []);
    assert.equal((await assets.stat(marker)).kind, 'file');
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film/VIDEO_TS/VTS_01_1.VOB')).kind, 'file');
  });

  databaseTest('deletes a multi-disc source and its owned persistence closure without extra logical events', async t => {
    const value = await setup(t, dialect, 'delete-multidisc-dvd-source-directory');
    const { fixture, item, loaded, events, assets, marker, creator } = value;
    const [row] = await fixture.database.rows('BaseItems', { where: { Id: item.Id } });
    const ownedId = 'DA444444-4444-4444-4444-444444444444';
    await fixture.database.insert('BaseItems', { ...row, Id: ownedId, OwnerId: item.Id, ParentId: null,
      Type: 'MediaBrowser.Controller.Entities.Video', Path: path.join(item.Path!, 'bonus.mkv'), ExtraType: 1,
      PrimaryVersionId: null, Data: JSON.stringify({ VideoType: 'VideoFile', AdditionalParts: [], LocalAlternateVersions: [] }) });

    await fixture.library.deleteItem(item, { DeleteFileLocation: true }, loaded.parent);

    for (const Id of [item.Id, ownedId]) assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id } }), []);
    assert.equal(await creator.getItemById(item.Id), null);
    await assertRemainingChildren(fixture, loaded.parent, [item.Id, ownedId]);
    assert.deepEqual(events, [['removed', idKey(item.Id)]]);
    await assert.rejects(assets.stat(marker), { code: 'not-found' });
    await assertStackedDiscsRemoved(fixture, item);
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Keep/sentinel.txt')).kind, 'file');
  });

  for (const direction of ['outgoing', 'incoming']) databaseTest(`rejects a persisted multi-disc ${direction} version relation before side effects`, async t => {
    const value = await setup(t, dialect, 'delete-multidisc-dvd-source-directory');
    const { fixture, item, loaded, events, assets, marker, creator } = value;
    const other = (await fixture.database.rows('BaseItems')).find(row =>
      !sameId(row.Id, item.Id) && !sameId(row.Id, loaded.parent!.Id) && row.IsFolder === false);
    assert.ok(other);
    await fixture.database.insert('LinkedChildren', direction === 'outgoing'
      ? { ParentId: item.Id, SortOrder: 0, ChildId: other.Id, ChildType: 2 }
      : { ParentId: other.Id, SortOrder: 0, ChildId: item.Id, ChildType: 3 });
    const before = await rows(fixture), parentId = item.ParentId, frame = await lookupFrame({ fixture, loaded, creator, item });

    await assert.rejects(fixture.library.deleteItem(item, { DeleteFileLocation: true }, loaded.parent), { status: 501 });

    assert.deepEqual(await rows(fixture), before);
    assert.equal(item.ParentId, parentId);
    assert.deepEqual(await lookupFrame({ fixture, loaded, creator, item }), frame);
    assert.deepEqual(events, []);
    assert.equal((await assets.stat(marker)).kind, 'file');
  });

  databaseTest('promotes a stored file alternate when its live video type reports DVD', async t => {
    const value = await setup(t, dialect, 'delete-primary-promotes-alternate');
    const { fixture, item, loaded, events, assets, marker, creator } = value;
    const sample = input.find(entry => entry.name === 'delete-primary-promotes-alternate');
    const [link] = await fixture.database.rows('LinkedChildren', {
      where: { ParentId: item.Id, ChildType: 2 }, orderBy: [{ column: 'SortOrder', direction: 'ASC' }], limit: 1
    });
    const alternate = await creator.getItemById(link.ChildId);
    await fixture.database.update('LinkedChildren', { ParentId: item.Id, SortOrder: link.SortOrder }, { ChildType: 3 });
    await fixture.database.update('BaseItems', { Id: alternate!.Id }, { OwnerId: null });
    alternate!.OwnerId = EMPTY_ID;
    alternate!.VideoType = 'Dvd';
    await fixture.library.deleteItem(item, { DeleteFileLocation: false }, loaded.parent);

    assert.equal(await creator.getItemById(item.Id), null);
    assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: item.Id } }), []);
    const [saved] = await fixture.database.rows('BaseItems', { where: { Id: alternate!.Id } });
    assert.equal(saved.PrimaryVersionId, null);
    assert.equal(saved.PresentationUniqueKey, idKey(alternate!.Id));
    assert.equal((await creator.getItemById(alternate!.Id))!.PrimaryVersionId, null);
    assert.deepEqual(events.at(-1), ['removed', idKey(item.Id)]);
    await assert.rejects(assets.stat(marker), { code: 'not-found' });
    for (const filename of sample!.files) {
      assert.equal((await fixture.vfs.stat('/discovery-write/discovery/' + filename)).kind, 'file');
    }
  });

  databaseTest('promotes an independent file version when deleting its linked disc primary', async t => {
    const value = await setup(t, dialect, 'delete-direct-dvd-source-directory');
    const { fixture, item, loaded, creator, assets, marker } = value;
    const alternate = await linkIndependentVersion(value, item, (await addIndependentFileVersion(value))!);
    await addManualReference(value, item);
    const { phases } = installLinkedReferences(value);

    await fixture.library.deleteItem(item, { DeleteFileLocation: true }, loaded.parent);

    assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: item.Id } }), []);
    assert.equal(await creator.getItemById(item.Id), null);
    const [saved] = await fixture.database.rows('BaseItems', { where: { Id: alternate.Id } });
    assert.equal(saved.PrimaryVersionId, null); assert.ok(!saved.OwnerId || sameId(saved.OwnerId, EMPTY_ID));
    assert.equal(saved.PresentationUniqueKey, idKey(alternate.Id));
    const cold = await fixture.loadContext(alternate.Id);
    try {
      assert.equal(cold.item.PrimaryVersionId, null);
      assert.deepEqual(cold.item.LinkedAlternateVersions, []);
    } finally { await cold.dispose(); }
    const [reference] = await fixture.database.rows('LinkedChildren', { where: { ParentId: loaded.parent!.Id, ChildType: 0 } });
    assert.equal(idKey(reference.ChildId), idKey(alternate.Id));
    assert.equal(idKey((await fixture.linkedChildren.page(loaded.parent!.LinkedChildren, { limit: 1 }))[0].ItemId), idKey(alternate.Id));
    const promotion = phases.findIndex(phase => phase[0] === 'update' && phase[1] === idKey(alternate.Id));
    const reroute = phases.findIndex(phase => phase[0] === 'reroute');
    assert.ok(promotion >= 0 && promotion < reroute);
    assert.ok(phases.some(phase => phase[0] === 'saver' && phase[1] === idKey(loaded.parent!.Id)));
    await assert.rejects(assets.stat(marker), { code: 'not-found' });
    await assert.rejects(fixture.vfs.stat('/discovery-write/discovery/Film'), { code: 'not-found' });
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Other/Other.mkv')).kind, 'file');
  });

  databaseTest('removes a linked disc alternate as a missing file while preserving its directory source', async t => {
    const value = await setup(t, dialect, 'delete-direct-dvd-source-directory');
    const { fixture, loaded, creator, assets, marker, events } = value;
    const primary = await addIndependentFileVersion(value);
    const disc = await linkIndependentVersion(value, primary!, value.item);
    events.length = 0;
    const { phases } = installLinkedReferences(value);

    await fixture.library.deleteItem(primary, { DeleteFileLocation: true }, loaded.parent);

    for (const item of [disc, primary]) {
      assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: (item as NativeItemEntity & Record<string, unknown>).Id } }), []);
      assert.equal(await creator.getItemById((item as NativeItemEntity & Record<string, unknown>).Id), null);
    }
    assert.deepEqual(events.filter(event => event[0] === 'removed'), [
      ['removed', idKey(disc.Id)], ['removed', idKey((primary as NativeItemEntity & Record<string, unknown>).Id)]
    ]);
    assert.deepEqual(phases.filter(phase => phase[0] === 'delete').map(phase => phase[1]), [idKey(disc.Id), idKey((primary as NativeItemEntity & Record<string, unknown>).Id)]);
    assert.equal(phases.some(phase => phase[0] === 'reroute'), false);
    assert.deepEqual(await fixture.database.rows('LinkedChildren', { where: { ParentId: (primary as NativeItemEntity & Record<string, unknown>).Id } }), []);
    await assert.rejects(assets.stat(marker), { code: 'not-found' });
    await assert.rejects(fixture.vfs.stat('/discovery-write/discovery/Other'), { code: 'not-found' });
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film/VIDEO_TS/VTS_01_1.VOB')).kind, 'file');
  });

  databaseTest('deletes an independent linked disc alternate and reroutes its manual references to the primary', async t => {
    const value = await setup(t, dialect, 'delete-direct-dvd-source-directory');
    const { fixture, loaded, creator, assets, marker } = value;
    const primary = await addIndependentFileVersion(value);
    const disc = await linkIndependentVersion(value, primary!, value.item);
    await addManualReference(value, disc);
    const { phases } = installLinkedReferences(value);

    await fixture.library.deleteItem(disc, { DeleteFileLocation: true }, loaded.parent);

    assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: disc.Id } }), []);
    assert.equal(await creator.getItemById(disc.Id), null);
    assert.deepEqual(await fixture.database.rows('LinkedChildren', { where: { ParentId: (primary as NativeItemEntity & Record<string, unknown>).Id, ChildType: 3 } }), []);
    const cold = await fixture.loadContext(primary!.Id);
    try { assert.deepEqual(cold.item.LinkedAlternateVersions, []); }
    finally { await cold.dispose(); }
    const [reference] = await fixture.database.rows('LinkedChildren', { where: { ParentId: loaded.parent!.Id, ChildType: 0 } });
    assert.equal(idKey(reference.ChildId), idKey((primary as NativeItemEntity & Record<string, unknown>).Id));
    assert.equal(idKey((await fixture.linkedChildren.page(loaded.parent!.LinkedChildren, { limit: 1 }))[0].ItemId), idKey((primary as NativeItemEntity & Record<string, unknown>).Id));
    const reroute = phases.findIndex(phase => phase[0] === 'reroute');
    const primaryUpdate = phases.findIndex(phase => phase[0] === 'update' && phase[1] === idKey(primary!.Id));
    assert.ok(reroute >= 0 && reroute < primaryUpdate);
    await assert.rejects(assets.stat(marker), { code: 'not-found' });
    await assert.rejects(fixture.vfs.stat('/discovery-write/discovery/Film'), { code: 'not-found' });
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Other/Other.mkv')).kind, 'file');
  });

  databaseTest('rejects an ID-bound read-only source before cleanup or SQL despite a writable identity prefix', async t => {
    const value = await setup(t, dialect), { fixture, item } = value;
    fixture.vfs.mount({ path: '/readonly', instanceId: 'fixture', root: '/discovery', capabilities: {} });
    fixture.identityMap.bind(item.Id, '/readonly/Film/Film (2025).mkv');
    const before = await rows(fixture), parentId = item.ParentId, frame = await lookupFrame(value);
    await assert.rejects(fixture.library.deleteItem(item, { DeleteFileLocation: true }), { code: 'not-supported' });
    await unchanged(value, before, parentId, frame);
  });

  databaseTest('deletes only the ID-bound source directory', async t => {
    const { fixture, item, creator } = await setup(t, dialect);
    await fixture.adapter.mkdir!('/bound'); await fixture.adapter.write!('/bound/source.mkv', Buffer.from('ID-bound source'));
    fixture.identityMap.bind(item.Id, '/discovery-write/bound/source.mkv');
    await fixture.library.deleteItem(item, { DeleteFileLocation: true });
    await assert.rejects(fixture.vfs.stat('/discovery-write/bound'), { code: 'not-found' });
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film/Film (2025).mkv')).kind, 'file');
    assert.equal(await creator.getItemById(item.Id), null);
  });

  databaseTest('an ID-bound movie retains the original-name movie and unbound copies of its parts', async t => {
    const { fixture, item, creator } = await setup(t, dialect);
    const filename = path.basename(item.Path!), stem = path.basename(item.Path!, path.extname(item.Path!));
    const registeredPart = path.join(path.dirname(item.Path!), 'Disc 2.mkv');
    const [row] = await fixture.database.rows('BaseItems', { where: { Id: item.Id } });
    item.AdditionalParts = [registeredPart];
    await fixture.database.update('BaseItems', { Id: item.Id }, {
      Data: JSON.stringify({ ...JSON.parse(row.Data!), AdditionalParts: [registeredPart] }),
    });
    const bound = '/bound', access = '/discovery-write' + bound;
    await fixture.adapter.mkdir!(bound);
    for (const name of ['Actual.mkv', 'Actual.en.srt', filename, stem + '.srt', 'Disc 2.mkv', 'Disc 2.srt']) {
      await fixture.adapter.write!(bound + '/' + name, Buffer.from(name));
    }
    await fixture.adapter.write!('/discovery/Film/Disc 2.mkv', Buffer.from('registered part in a different directory'));
    fixture.identityMap.bind(item.Id, access + '/Actual.mkv');
    await fixture.library.deleteItem(item, { DeleteFileLocation: true });

    for (const name of [filename, stem + '.srt', 'Disc 2.mkv', 'Disc 2.srt']) {
      assert.equal((await fixture.vfs.stat(access + '/' + name)).kind, 'file', name);
    }
    for (const name of ['Actual.mkv', 'Actual.en.srt']) await assert.rejects(fixture.vfs.stat(access + '/' + name), { code: 'not-found' }, name);
    for (const name of [filename, 'Disc 2.mkv']) assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film/' + name)).kind, 'file', name);
    assert.equal(await creator.getItemById(item.Id), null);
  });

  databaseTest('uses the live mixed-folder flag to delete a movie and its prefixed metadata', async t => {
    const { fixture, item, creator, loaded, events } = await setup(t, dialect);
    await fixture.adapter.write!('/discovery/Film/Film (2025).srt', Buffer.from('subtitle'));
    await fixture.adapter.write!('/discovery/Film/independent.keep', Buffer.from('sibling'));
    item.IsInMixedFolder = true;
    await fixture.library.deleteItem(item, { DeleteFileLocation: true }, loaded.parent);
    assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: item.Id } }), []);
    assert.equal(await creator.getItemById(item.Id), null);
    assert.deepEqual(events, [['removed', idKey(item.Id)]]);
    assert.deepEqual((await fixture.vfs.list('/discovery-write/discovery/Film')).entries.map(entry => entry.name), ['independent.keep']);
  });

  databaseTest('preserves the sibling directory when a non-stacked file reports DVD', async t => {
    const { fixture, item, creator, loaded, events, assets, marker } = await setup(t, dialect);
    item.VideoType = 'Dvd';
    await fixture.adapter.write!('/discovery/outside.keep', Buffer.from('outside'));
    const deleting = fixture.library.deleteItem(item, { DeleteFileLocation: true }, loaded.parent);
    if (process.platform === 'win32') {
      await assert.rejects(deleting, { code: 'not-directory' });
      assert.equal((await creator.getItemById(item.Id))?.Id, item.Id);
      assert.equal((await fixture.database.rows('BaseItems', { where: { Id: item.Id } })).length, 1);
      assert.deepEqual(events, []);
    } else {
      await deleting;
      assert.equal(await creator.getItemById(item.Id), null);
      assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: item.Id } }), []);
      assert.deepEqual(events, [['removed', idKey(item.Id)]]);
    }
    await assert.rejects(assets.stat(marker), { code: 'not-found' });
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film/Film (2025).mkv')).kind, 'file');
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film')).kind, 'directory');
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/outside.keep')).kind, 'file');
  });

  databaseTest('removes an internal owned row through persistence without running its lifecycle', async t => {
    const value = await setup(t, dialect), { fixture, item, creator, loaded, events, assets } = value;
    const ownedId = 'DA333333-3333-3333-3333-333333333333';
    const [row] = await fixture.database.rows('BaseItems', { where: { Id: item.Id } });
    await fixture.database.insert('BaseItems', { ...row, Id: ownedId, OwnerId: item.Id,
      Type: 'MediaBrowser.Controller.Entities.Person' });
    const owned = await creator.getItemById(ownedId);
    creator.registerItem(owned!);
    const ownedMarker = path.join(internalImagePath(owned!, loaded.metadataPath), 'owned-delete-control.txt');
    await assets.write(ownedMarker, Buffer.from('owned persistence-only deletion control'));

    await fixture.library.deleteItem(item, { DeleteFileLocation: false }, loaded.parent);

    assert.equal(await creator.getItemById(item.Id), null);
    assert.equal(await creator.getItemById(ownedId), null);
    assert.deepEqual(events, [['removed', idKey(item.Id)]]);
    assert.equal((await assets.stat(ownedMarker)).kind, 'file');
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film/Film (2025).mkv')).kind, 'file');
  });

  databaseTest('clears a manual reference without replacement and does not invoke linked savers', async t => {
    const value = await setup(t, dialect), { fixture, item, creator, loaded } = value;
    await addManualReference(value, item);
    const { phases, updated } = installLinkedReferences(value);

    await fixture.library.deleteItem(item, { DeleteFileLocation: false }, loaded.parent);

    assert.equal(await creator.getItemById(item.Id), null);
    assert.deepEqual(await fixture.database.rows('LinkedChildren', { where: { ChildId: item.Id, ChildType: 0 } }), []);
    assert.equal(idKey((await fixture.linkedChildren.page(loaded.parent!.LinkedChildren,{limit:1}))[0].ItemId), idKey(item.Id));
    assert.deepEqual(phases, [['delete', idKey(item.Id)]]);
    assert.equal(updated.includes(idKey(loaded.parent!.Id)), false);
  });

  databaseTest('deletes a supported owned descendant with a manual reference instead of rejecting the whole scope', async t => {
    const value = await setup(t, dialect), { fixture, item, creator, loaded } = value;
    const ownedId = 'DA333333-3333-3333-3333-333333333333';
    const [row] = await fixture.database.rows('BaseItems', { where: { Id: item.Id } });
    await fixture.database.insert('BaseItems', { ...row, Id: ownedId, OwnerId: item.Id });
    await fixture.database.insert('LinkedChildren', {
      ParentId: loaded.parent!.Id, ChildId: ownedId, ChildType: 0, SortOrder: 99
    });
    const { phases } = installLinkedReferences(value);

    await fixture.library.deleteItem(item, { DeleteFileLocation: false }, loaded.parent);

    assert.equal(await creator.getItemById(item.Id), null);
    assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: ownedId } }), []);
    assert.deepEqual(await fixture.database.rows('LinkedChildren', { where: { ChildId: ownedId, ChildType: 0 } }), []);
    assert.deepEqual(phases, [['delete', idKey(item.Id)]]);
  });

  for (const failSaver of [false, true]) databaseTest(`reroutes a promoted primary before remaining alternate updates${failSaver ? ' and swallows linked saver failure' : ''}`, async t => {
    const value = await setup(t, dialect, 'delete-primary-promotes-three-versions');
    const { fixture, item, creator, loaded } = value;
    const versionLinks = await fixture.database.rows('LinkedChildren', {
      where: { ParentId: item.Id, ChildType: 2 }, orderBy: [{ column: 'SortOrder', direction: 'ASC' }]
    });
    const alternates = await Promise.all(versionLinks.map(link => creator.getItemById(link.ChildId)));
    const [promoted, remaining] = alternates;
    await addManualReference(value, item);
    const saverFailure = new Error('Controlled linked saver failure');
    const { phases, updated } = installLinkedReferences(value, {
      save: async () => { if (failSaver) throw saverFailure; }
    });

    await fixture.library.deleteItem(item, { DeleteFileLocation: false }, loaded.parent);

    const rerouteIndex = phases.findIndex(phase => phase[0] === 'reroute');
    const promotedUpdate = phases.findIndex(phase => phase[0] === 'update' && phase[1] === idKey(promoted!.Id));
    const remainingTransfer = phases.findIndex((phase, index) => index > rerouteIndex && phase[0] === 'update'
      && phase[1] === idKey(remaining!.Id) && phase[2] === idKey(promoted!.Id));
    const parentSaver = phases.findIndex(phase => phase[0] === 'saver' && phase[1] === idKey(loaded.parent!.Id));
    const parentImages = phases.findIndex(phase => phase[0] === 'images' && phase[1] === idKey(loaded.parent!.Id));
    const deleteIndex = phases.findIndex(phase => phase[0] === 'delete');
    assert.ok(promotedUpdate >= 0 && promotedUpdate < rerouteIndex);
    assert.ok(rerouteIndex < parentSaver && parentSaver < parentImages);
    assert.ok(parentImages < remainingTransfer && remainingTransfer < deleteIndex);
    assert.deepEqual(phases[rerouteIndex], ['reroute', idKey(item.Id), idKey(promoted!.Id)]);
    const [manual] = await fixture.database.rows('LinkedChildren', {
      where: { ParentId: loaded.parent!.Id, ChildType: 0 }
    });
    assert.equal(idKey(manual.ChildId), idKey(promoted!.Id));
    assert.equal(idKey((await fixture.linkedChildren.page(loaded.parent!.LinkedChildren,{limit:1}))[0].ItemId), idKey(promoted!.Id));
    assert.equal(await creator.getItemById(item.Id), null);
    const savedRemaining = await creator.getItemById(remaining!.Id);
    assert.equal(idKey(savedRemaining!.PrimaryVersionId), idKey(promoted!.Id));
    assert.equal(updated.includes(idKey(loaded.parent!.Id)), false);
  });

  databaseTest('rerouting to an existing version keeps one SQL row and both live saver slots', async t => {
    const value = await setup(t, dialect, 'delete-primary-promotes-alternate');
    const { fixture, item, loaded } = value;
    const [version] = await fixture.database.rows('LinkedChildren', { where: { ParentId: item.Id, ChildType: 2 } });
    await fixture.database.insert('LinkedChildren', { ParentId: loaded.parent!.Id, ChildId: version.ChildId, ChildType: 0, SortOrder: 23 });
    await addManualReference(value, item);
    const target = idKey(version.ChildId), saved: Array<string[]> = [];
    installLinkedReferences(value, { save: async (parent) => {
      const links = await fixture.linkedChildren.page(parent.LinkedChildren, { limit: 128 });
      saved.push(links.map(link => idKey(link.ItemId)));
    } });

    await fixture.library.deleteItem(item, { DeleteFileLocation: false }, loaded.parent);

    const links = await fixture.database.rows('LinkedChildren', { where: { ParentId: loaded.parent!.Id, ChildType: 0 } });
    assert.deepEqual(links.map(link => [idKey(link.ChildId), link.SortOrder]), [[target, 23]]);
    assert.deepEqual((await fixture.linkedChildren.page(loaded.parent!.LinkedChildren, { limit: 128 }))
      .map(link => idKey(link.ItemId)), [target, target]);
    assert.deepEqual(saved, [[target, target]]);
  });

  databaseTest('linked preflight failure leaves references untouched but does not compensate primary promotion', async (t) => {
    const value = await setup(t, dialect, 'delete-primary-promotes-three-versions');
    const { fixture, item, creator, loaded, events, assets, marker } = value;
    const versionLinks = await fixture.database.rows('LinkedChildren', {
      where: { ParentId: item.Id, ChildType: 2 }, orderBy: [{ column: 'SortOrder', direction: 'ASC' }]
    });
    const [promoted, remaining] = await Promise.all(versionLinks.map(link => creator.getItemById(link.ChildId)));
    await addManualReference(value, item);
    const failure = Object.assign(new Error('Controlled linked preflight failure'), { code: 'linked-preflight-failure' }), reached: string[] = [];
    const { phases } = installLinkedReferences(value, { validateSave: async (current) => { reached.push(idKey(current.Id)); throw failure; } });

    await assert.rejects(fixture.library.deleteItem(item, { DeleteFileLocation: false }, loaded.parent), error => {
      observeComparison(t, 'linked preflight failure', { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack'), ...(error as object) },
        { name: failure.name, message: failure.message, stack: failure.stack, ...(failure as Partial<typeof failure>) });
      assert.equal(failureProperty(error, 'code'), 'linked-preflight-failure'); assert.equal(failureProperty(error, 'message'), failure.message); return true;
    });
    assert.deepEqual(reached, [idKey(loaded.parent!.Id)]);

    const [manual] = await fixture.database.rows('LinkedChildren', {
      where: { ParentId: loaded.parent!.Id, ChildType: 0 }
    });
    assert.equal(idKey(manual.ChildId), idKey(item.Id));
    assert.equal(idKey((await fixture.linkedChildren.page(loaded.parent!.LinkedChildren,{limit:1}))[0].ItemId), idKey(item.Id));
    const savedPromoted = await creator.getItemById(promoted!.Id);
    const savedRemaining = await creator.getItemById(remaining!.Id);
    assert.equal(savedPromoted!.PrimaryVersionId, null);
    assert.equal(idKey(savedRemaining!.PrimaryVersionId), idKey(item.Id));
    assert.ok(await creator.getItemById(item.Id));
    assert.equal(idKey(item.ParentId), idKey(loaded.parent!.Id));
    assert.equal((await assets.stat(marker)).kind, 'file');
    assert.equal(events.some(event => event[0] === 'removed'), false);
    assert.equal(phases.some(phase => phase[0] === 'saver' || phase[0] === 'delete'), false);
    assert.deepEqual(phases.filter(phase => phase[0] === 'reroute'), [
      ['reroute', idKey(item.Id), idKey(promoted!.Id)]
    ]);
  });

  databaseTest('linked parent image failure retains committed DB/live reroute and stops transfer and deletion', async (t) => {
    const value = await setup(t, dialect, 'delete-primary-promotes-three-versions');
    const { fixture, item, creator, loaded, events, assets, marker } = value;
    const versionLinks = await fixture.database.rows('LinkedChildren', {
      where: { ParentId: item.Id, ChildType: 2 }, orderBy: [{ column: 'SortOrder', direction: 'ASC' }]
    });
    const [promoted, remaining] = await Promise.all(versionLinks.map(link => creator.getItemById(link.ChildId)));
    await addManualReference(value, item);
    const failure = Object.assign(new Error('Controlled linked parent image failure'), { code: 'linked-parent-image-failure' }), reached: string[] = [];
    const { phases, updated } = installLinkedReferences(value, {
      updateImages: async (context) => {
        if (sameId(context.item.Id, loaded.parent!.Id)) { reached.push(idKey(context.item.Id)); throw failure; }
      }
    });

    await assert.rejects(fixture.library.deleteItem(item, { DeleteFileLocation: false }, loaded.parent), error => {
      observeComparison(t, 'linked parent image failure', { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack'), ...(error as object) },
        { name: failure.name, message: failure.message, stack: failure.stack, ...(failure as Partial<typeof failure>) });
      assert.equal(failureProperty(error, 'code'), 'linked-parent-image-failure'); assert.equal(failureProperty(error, 'message'), failure.message); return true;
    });
    assert.deepEqual(reached, [idKey(loaded.parent!.Id)]);

    const [manual] = await fixture.database.rows('LinkedChildren', {
      where: { ParentId: loaded.parent!.Id, ChildType: 0 }
    });
    assert.equal(idKey(manual.ChildId), idKey(promoted!.Id));
    assert.equal(idKey((await fixture.linkedChildren.page(loaded.parent!.LinkedChildren,{limit:1}))[0].ItemId), idKey(promoted!.Id));
    const savedPromoted = await creator.getItemById(promoted!.Id);
    const savedRemaining = await creator.getItemById(remaining!.Id);
    assert.equal(savedPromoted!.PrimaryVersionId, null);
    assert.equal(idKey(savedRemaining!.PrimaryVersionId), idKey(item.Id));
    assert.ok(await creator.getItemById(item.Id));
    assert.equal(idKey(item.ParentId), idKey(loaded.parent!.Id));
    assert.equal((await assets.stat(marker)).kind, 'file');
    assert.equal(events.some(event => event[0] === 'removed'), false);
    assert.equal(phases.some(phase => phase[0] === 'delete'), false);
    assert.equal(phases.some(phase => phase[0] === 'update' && phase[1] === idKey(remaining!.Id)
      && phase[2] === idKey(promoted!.Id)), false);
    assert.equal(updated.includes(idKey(loaded.parent!.Id)), false);
  });

  databaseTest('reroutes an alternate even when its live primary is missing', async t => {
    const value = await setup(t, dialect, 'delete-alternate-three-versions');
    const { fixture, item: primary, creator, loaded } = value;
    const [versionLink] = await fixture.database.rows('LinkedChildren', {
      where: { ParentId: primary.Id, ChildType: 2 }, orderBy: [{ column: 'SortOrder', direction: 'ASC' }], limit: 1
    });
    const alternate = await creator.getItemById(versionLink.ChildId);
    await addManualReference(value, alternate!);
    const { phases, updated } = installLinkedReferences(value);
    (fixture.library.itemDeletion! as WritableTestDouble<NonNullable<typeof fixture.library.itemDeletion>>).itemCreation = {
      linkedChildren: creator.linkedChildren, retainItem: item => creator.retainItem(item),
      withItem: async (id, operation, options) => sameId(id, primary.Id) ? operation(null) : creator.withItem(id, operation, options),
      getItemById: id => sameId(id, primary.Id) ? Promise.resolve(null) : creator.getItemById(id),
      registerItem: (item) => creator.registerItem(item),
      recordRepositorySnapshot: (item, snapshot) => creator.recordRepositorySnapshot(item, snapshot),
      retainedRepositorySnapshot: (item) => creator.retainedRepositorySnapshot(item),
      unregisterItem: id => creator.unregisterItem(id)
    };

    await fixture.library.deleteItem(alternate, { DeleteFileLocation: false }, loaded.parent);

    const [manual] = await fixture.database.rows('LinkedChildren', {
      where: { ParentId: loaded.parent!.Id, ChildType: 0 }
    });
    assert.equal(idKey(manual.ChildId), idKey(primary.Id));
    assert.equal(idKey((await fixture.linkedChildren.page(loaded.parent!.LinkedChildren,{limit:1}))[0].ItemId), idKey(primary.Id));
    assert.deepEqual(phases.filter(phase => phase[0] === 'reroute'), [
      ['reroute', idKey(alternate!.Id), idKey(primary.Id)]
    ]);
    assert.equal(phases.some(phase => phase[0] === 'update' && phase[1] === idKey(primary.Id)), false);
    assert.equal(await creator.getItemById(alternate!.Id), null);
    assert.equal(updated.includes(idKey(loaded.parent!.Id)), false);
  });

  databaseTest('keeps rows and live parent/cache when the required source-directory delete fails after internal cleanup', async t => {
    const { fixture, item, creator, loaded, assets, marker, events } = await setup(t, dialect);
    const before = await rows(fixture), parentId = item.ParentId, frame = await lookupFrame({ fixture, loaded, creator, item }), original = fixture.adapter.delete!.bind(fixture.adapter);
    fixture.adapter.delete = (location, options) => location === '/discovery/Film'
      ? Promise.reject(Object.assign(new Error('Controlled source delete failure'), { code: 'permission-denied' })) : original!(location, options);
    await assert.rejects(fixture.library.deleteItem(item, { DeleteFileLocation: true }), { code: 'permission-denied' });
    assert.deepEqual(await rows(fixture), before); assert.equal(item.ParentId, parentId);
    assert.deepEqual(await lookupFrame({ fixture, loaded, creator, item }), frame); assert.deepEqual(events, []);
    await assert.rejects(assets.stat(marker), { code: 'not-found' });
    assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film/Film (2025).mkv')).kind, 'file');
  });

  for (const [label, code] of [['IOException', 'io'], ['UnauthorizedAccessException', 'permission-denied']] as const) {
    databaseTest(`keeps Folder extracted data when source deletion raises ${label} after internal metadata cleanup`, async t => {
      const value = await setup(t, dialect, 'delete-folder-source-directory');
      const { fixture, item, loaded, creator, events, assets, marker, externalData } = value;
      assert.equal(item.Type, 'Folder');
      const externalMarkers: Array<string> = [];
      const internalDirectory = internalImagePath(item, loaded.metadataPath);
      for (const directory of externalData.paths(item, loaded)) {
        const relative = path.relative(internalDirectory, directory);
        if (relative === '' || !relative.startsWith('..') && !path.isAbsolute(relative)) continue;
        const externalMarker = path.join(directory, 'folder-source-failure.txt');
        await assets.write(externalMarker, Buffer.from('folder external deletion control'));
        externalMarkers.push(externalMarker);
      }
      const source = fixture.vfs.resolve('/discovery-write/discovery/Film');
      const remove = fixture.adapter.delete!.bind(fixture.adapter);
      fixture.adapter.delete = (location, options) => location === source.path
        ? Promise.reject(Object.assign(new Error('Controlled Folder source delete failure'), { code }))
        : remove!(location, options);
      const before = await rows(fixture), parentId = item.ParentId, frame = await lookupFrame({ fixture, loaded, creator, item });

      await assert.rejects(fixture.library.deleteItem(item, { DeleteFileLocation: true }, loaded.parent), { code });

      assert.deepEqual(await rows(fixture), before);
      assert.equal(item.ParentId, parentId);
      assert.deepEqual(await lookupFrame({ fixture, loaded, creator, item }), frame);
      assert.deepEqual(events, []);
      await assert.rejects(assets.stat(marker), { code: 'not-found' });
      for (const externalMarker of externalMarkers) assert.equal((await assets.stat(externalMarker)).kind, 'file');
      assert.equal((await fixture.vfs.stat('/discovery-write/discovery/Film/Film.mkv')).kind, 'file');
    });
  }

  databaseTest('keeps a committed disc source cleanup when the later database delete fails', async t => {
    const { fixture, item, creator, loaded, assets, marker, events } = await setup(t, dialect, 'delete-direct-dvd-source-before-sql-failure');
    const beforeItem = lookupFields(item);
    await fixture.database.client.query("CREATE FUNCTION delete_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Controlled deletion failure'; END $$");
    await fixture.database.client.query('CREATE TRIGGER delete_failure BEFORE DELETE ON "BaseItems" FOR EACH ROW EXECUTE FUNCTION delete_failure()');

    await assert.rejects(fixture.library.deleteItem(item, { DeleteFileLocation: true }, loaded.parent), databaseFault);

    await assert.rejects(fixture.vfs.stat('/discovery-write/discovery/Film'), { code: 'not-found' });
    await assert.rejects(assets.stat(marker), { code: 'not-found' });
    assert.equal((await fixture.database.rows('BaseItems', { where: { Id: item.Id } })).length, 1);
    assert.deepEqual(lookupFields(await creator.getItemById(item.Id)), { ...beforeItem, ParentId: EMPTY_ID });
    assert.equal(idKey(item.ParentId), idKey(EMPTY_ID));
    assert.deepEqual(events, []);
  });

  databaseTest('deleting a same-directory extra, owned part, or DVR retention recording preserves the containing directory, sibling files, and surviving rows', async t => {
    const { fixture, item: primary, creator, loaded } = await setup(t, dialect);
    const filmDir = '/discovery-write/discovery/Film';
    const nativeDir = path.dirname(primary.Path!);
    await fixture.vfs.write(`${filmDir}/poster.jpg`, Buffer.from('poster'));
    await fixture.vfs.write(`${filmDir}/movie.nfo`, Buffer.from('<movie />'));
    await fixture.vfs.write(`${filmDir}/Film (2025)-trailer.mkv`, Buffer.from('trailer'));
    await fixture.vfs.write(`${filmDir}/Film (2025)-trailer.nfo`, Buffer.from('<trailer />'));
    await fixture.vfs.write(`${filmDir}/Film (2025)-cd2.mkv`, Buffer.from('part2'));
    await fixture.vfs.write(`${filmDir}/Film (2025)-cd2.nfo`, Buffer.from('<part2 />'));
    await fixture.vfs.write(`${filmDir}/dvr-completed.mkv`, Buffer.from('old-recording'));
    await fixture.vfs.write(`${filmDir}/dvr-completed.nfo`, Buffer.from('<dvr />'));
    await fixture.vfs.write(`${filmDir}/dvr-active.ts`, Buffer.from('active-recording'));

    const [primaryRow] = await fixture.database.rows('BaseItems', { where: { Id: primary.Id } });
    const insertPeer = async (id: string, name: string, fileName: string, overrides: Record<string, unknown>) => {
      const peerPath = path.join(nativeDir, fileName);
      await fixture.database.insert('BaseItems', {
        ...primaryRow,
        Id: id,
        Name: name,
        Path: peerPath,
        PresentationUniqueKey: idKey(id),
        IsInMixedFolder: false,
        ...overrides,
      });
      const loadedPeer = await creator.getItemById(id);
      assert.ok(loadedPeer, `Expected inserted item ${name}`);
      return loadedPeer;
    };

    const extra = await insertPeer('61000000-0000-0000-0000-000000000001', 'Film Trailer', 'Film (2025)-trailer.mkv', {
      Type: 'MediaBrowser.Controller.Entities.Video',
      OwnerId: primary.Id,
      ExtraType: 2,
      Data: JSON.stringify({ VideoType: 'VideoFile', ExtraType: 'Trailer' }),
    });
    const part = await insertPeer('61000000-0000-0000-0000-000000000002', 'Film Part 2', 'Film (2025)-cd2.mkv', {
      Type: 'MediaBrowser.Controller.Entities.Video',
      OwnerId: primary.Id,
      ExtraType: null,
      Data: JSON.stringify({ VideoType: 'VideoFile' }),
    });
    const recording = await insertPeer('61000000-0000-0000-0000-000000000003', 'Old DVR Recording', 'dvr-completed.mkv', {
      Type: 'MediaBrowser.Controller.Entities.Video',
      OwnerId: null,
      ExtraType: null,
      Data: JSON.stringify({ VideoType: 'VideoFile' }),
    });

    await fixture.library.deleteItem(extra, { DeleteFileLocation: true }, loaded.parent);
    await assert.rejects(fixture.vfs.stat(`${filmDir}/Film (2025)-trailer.mkv`), { code: 'not-found' });
    await assert.rejects(fixture.vfs.stat(`${filmDir}/Film (2025)-trailer.nfo`), { code: 'not-found' });
    assert.equal((await fixture.vfs.stat(`${filmDir}/Film (2025).mkv`)).kind, 'file');
    assert.equal((await fixture.vfs.stat(`${filmDir}/poster.jpg`)).kind, 'file');
    assert.equal((await fixture.vfs.stat(`${filmDir}/movie.nfo`)).kind, 'file');
    assert.equal((await fixture.vfs.stat(`${filmDir}/dvr-active.ts`)).kind, 'file');
    assert.equal(await creator.getItemById(extra.Id), null);
    assert.ok(await creator.getItemById(primary.Id));

    await fixture.library.deleteItem(part, { DeleteFileLocation: true }, loaded.parent);
    await assert.rejects(fixture.vfs.stat(`${filmDir}/Film (2025)-cd2.mkv`), { code: 'not-found' });
    await assert.rejects(fixture.vfs.stat(`${filmDir}/Film (2025)-cd2.nfo`), { code: 'not-found' });
    assert.equal((await fixture.vfs.stat(`${filmDir}/Film (2025).mkv`)).kind, 'file');
    assert.equal((await fixture.vfs.stat(`${filmDir}/poster.jpg`)).kind, 'file');
    assert.equal((await fixture.vfs.stat(`${filmDir}/movie.nfo`)).kind, 'file');
    assert.equal(await creator.getItemById(part.Id), null);
    assert.ok(await creator.getItemById(primary.Id));

    await fixture.library.deleteItem(recording, { DeleteFileLocation: true, PreserveContainingDirectory: true }, loaded.parent);
    await assert.rejects(fixture.vfs.stat(`${filmDir}/dvr-completed.mkv`), { code: 'not-found' });
    await assert.rejects(fixture.vfs.stat(`${filmDir}/dvr-completed.nfo`), { code: 'not-found' });
    assert.equal((await fixture.vfs.stat(`${filmDir}/Film (2025).mkv`)).kind, 'file');
    assert.equal((await fixture.vfs.stat(`${filmDir}/poster.jpg`)).kind, 'file');
    assert.equal((await fixture.vfs.stat(`${filmDir}/movie.nfo`)).kind, 'file');
    assert.equal((await fixture.vfs.stat(`${filmDir}/dvr-active.ts`)).kind, 'file');
    assert.equal(await creator.getItemById(recording.Id), null);
    assert.ok(await creator.getItemById(primary.Id));
  });

  databaseTest('deleting a non-primary alternate preserves a sibling alternate sharing its directory when primary is elsewhere', async t => {
    const { fixture, item: primary, creator, loaded } = await setup(t, dialect);
    const altDir = '/discovery-write/discovery/AltFolder';
    const nativeAltDir = path.join(path.dirname(path.dirname(primary.Path!)), 'AltFolder');
    await fixture.vfs.mkdir(altDir, { recursive: true });
    await fixture.vfs.write(`${altDir}/alt-1.mkv`, Buffer.from('alt1'));
    await fixture.vfs.write(`${altDir}/alt-2.mkv`, Buffer.from('alt2'));
    const [primaryRow] = await fixture.database.rows('BaseItems', { where: { Id: primary.Id } });
    const alt1Id = '62000000-0000-0000-0000-000000000001';
    const alt2Id = '62000000-0000-0000-0000-000000000002';
    for (const [id, name, file] of [[alt1Id, 'Alt 1', 'alt-1.mkv'], [alt2Id, 'Alt 2', 'alt-2.mkv']] as const) {
      await fixture.database.insert('BaseItems', {
        ...primaryRow,
        Id: id,
        Name: name,
        Path: path.join(nativeAltDir, file),
        PresentationUniqueKey: idKey(id),
        IsInMixedFolder: false,
        OwnerId: null,
        Data: JSON.stringify({ VideoType: 'VideoFile', PrimaryVersionId: primary.Id }),
      });
    }
    await fixture.database.insertBatch('LinkedChildren', [
      { ParentId: primary.Id, ChildId: alt1Id, ChildType: 3, SortOrder: 0 },
      { ParentId: primary.Id, ChildId: alt2Id, ChildType: 3, SortOrder: 1 },
    ]);
    const alt1 = await creator.getItemById(alt1Id);
    assert.ok(alt1);
    await fixture.library.deleteItem(alt1, { DeleteFileLocation: true }, loaded.parent);
    await assert.rejects(fixture.vfs.stat(`${altDir}/alt-1.mkv`), { code: 'not-found' });
    assert.equal((await fixture.vfs.stat(`${altDir}/alt-2.mkv`)).kind, 'file');
    assert.ok(await creator.getItemById(alt2Id));
  });

  databaseTest('DATA-1/CI-04: deleting a real scanned non-mixed Movie preserves sibling subdirectories and unowned files on a single mount', async t => {
    const { fixture, item, creator, loaded, events } = await setup(t, dialect, 'delete-movie-source-directory');
    assert.equal(item.Type, 'Movie');
    assert.equal(item.IsInMixedFolder, false);
    const filmDir = '/discovery-write/discovery/Film';
    const notesBytes = Buffer.from('independent user notes');
    const guideBytes = Buffer.from('%PDF-1.7 user guide');
    const subMovieBytes = Buffer.from('nested sibling movie payload');
    await fixture.vfs.write(`${filmDir}/Film (2025).nfo`, Buffer.from('<movie />'));
    await fixture.vfs.write(`${filmDir}/notes.txt`, notesBytes);
    await fixture.vfs.write(`${filmDir}/Guide.pdf`, guideBytes);
    await fixture.vfs.mkdir(`${filmDir}/SubFilm`, { recursive: true });
    await fixture.vfs.write(`${filmDir}/SubFilm/SubFilm.mkv`, subMovieBytes);

    const readBytes = async (target: string) => {
      const handle = await fixture.vfs.openRead(target);
      try { return Buffer.concat(await Array.fromAsync(handle.stream)); }
      finally { await handle.close(); }
    };

    await fixture.library.deleteItem(item, { DeleteFileLocation: true }, loaded.parent);

    assert.equal(await creator.getItemById(item.Id), null);
    assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Id: item.Id } }), []);
    assert.deepEqual(await fixture.database.rows('AncestorIds', { where: { ItemId: item.Id } }), []);
    assert.deepEqual(events, [['removed', idKey(item.Id)]]);

    await assert.rejects(fixture.vfs.stat(`${filmDir}/Film (2025).mkv`), { code: 'not-found' });
    await assert.rejects(fixture.vfs.stat(`${filmDir}/Film (2025).nfo`), { code: 'not-found' });
    assert.deepEqual(await readBytes(`${filmDir}/notes.txt`), notesBytes);
    assert.deepEqual(await readBytes(`${filmDir}/Guide.pdf`), guideBytes);
    assert.deepEqual(await readBytes(`${filmDir}/SubFilm/SubFilm.mkv`), subMovieBytes);

    const remainingEntries = (await fixture.vfs.list(filmDir)).entries.map(entry => `${entry.kind}:${entry.name}`).sort();
    assert.deepEqual(remainingEntries, ['directory:SubFilm', 'file:Guide.pdf', 'file:notes.txt']);
  });
}
