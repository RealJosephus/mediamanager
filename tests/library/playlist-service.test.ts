import { playlistMetadata } from './playlist-metadata.ts';
import type { DtoUser } from '../../src/library/dto-contracts.js';
import { testDouble } from '../helpers/test-double.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { LibraryEvent } from '../../src/library/library-service.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { FileHandle } from 'node:fs/promises';
import { testFileSystem } from '../storage/plugin-files.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { quoteIdentifier } from '../../src/database/model.js';
import { LibraryService } from '../../src/library/library-service.js';
import { PlaylistService, playlistNativeType } from '../../src/library/playlist-service.js';
import { initializeLibraryRoot } from '../../src/library/root-initialization.js';
import { idKey } from '../../src/library/records.js';
import { nativeGuid } from '../../src/users/native.js';
import { acquireNativeItemLinkOwner } from '../../src/library/native-item-entity.js';
import { attachStateDeletion, createStateRelations, closeStateDeletion } from './deletion-fixture.ts';

const ids = {
  owner: nativeGuid('71000000000000000000000000000001'),
  editor: nativeGuid('71000000000000000000000000000002'),
  viewer: nativeGuid('71000000000000000000000000000003'),
  first: nativeGuid('72abcdef000000000000000000000001'),
  second: nativeGuid('72000000000000000000000000000002'),
  folder: nativeGuid('72000000000000000000000000000003')
};
const policy = (admin = false) => ({ IsAdministrator: admin, EnableAllFolders: true, EnabledFolders: [], BlockedMediaFolders: [],
  BlockedTags: [], AllowedTags: [], BlockUnratedItems: [], EnableContentDeletionFromFolders: [] });
const user = (Id: string, admin = false) => testDouble<DtoUser & { MaxParentalRatingScore: null; MaxParentalRatingSubScore: null }>({ Id, Policy: policy(admin), MaxParentalRatingScore: null, MaxParentalRatingSubScore: null });
const normalizedShares = (shares: readonly unknown[]) => shares.map(entry => {
  const share = entry as { UserId: unknown };
  return { ...share, UserId: idKey(share.UserId) };
});
const normalizedPlaylist = <FixtureValue extends { Shares: readonly unknown[]; OpenAccess: boolean; ItemIds: string[]; }>(playlist: FixtureValue) => ({ ...playlist, Shares: normalizedShares(playlist.Shares) });
const normalizedShare = <FixtureValue extends { UserId: unknown; }>(share: FixtureValue) => ({ ...share, UserId: idKey(share.UserId) });
const normalizedPlaylistData = <FixtureValue extends { OwnerUserId: unknown; Shares: Array<{ UserId: unknown; }> }>(data: FixtureValue) => ({ ...data, OwnerUserId: idKey(data.OwnerUserId), Shares: normalizedShares(data.Shares) });
const item = <Value>(Id: Value, Type: string, Path: string, values: { IsFolder?: boolean; IsMovie?: boolean; MediaType?: string; UnratedType?: string; ParentId?: string; PresentationUniqueKey?: string; IsInMixedFolder?: boolean; Tags?: string; Data?: string } = {}) => ({
  Id, Type, Name: path.basename(Path), CleanName: path.basename(Path).toLowerCase(), SortName: path.basename(Path).toLowerCase(),
  Path, IsFolder: false, IsInMixedFolder: false, IsLocked: false, IsMovie: Type.endsWith('.Movie'),
  IsRepeat: false, IsSeries: false, IsVirtualItem: false, MediaType: 'Video', UnratedType: 'Movie', Data: '{}', ...values
});
const queuedFailure = (error: unknown, seen = new Set<object>()): unknown => {
  if (error == null || typeof error !== 'object') return error;
  if (seen.has(error)) return { circular: true };
  seen.add(error);
  const fields = error as Record<string, unknown>;
  return { ...Object.fromEntries(['name', 'message', 'code', 'errno', 'status', 'statusCode', 'syscall', 'path', 'dest',
    'detail', 'where', 'table', 'constraint', 'stack'].filter(key => fields[key] !== undefined).map(key => [key, fields[key]])),
  ...(fields.cause === undefined ? {} : { cause: queuedFailure(fields.cause, seen) }),
  ...(Array.isArray(fields.errors) ? { errors: fields.errors.map(value => queuedFailure(value, seen)) } : {}) };
};

async function dropPostgresSchemas(database: PostgresDatabase) {
  const client = new pg.Client({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES });
  await client.connect();
  try {
    for (const name of [database.schemaName, database.controlSchema]) {
      await client.query(`DROP SCHEMA ${quoteIdentifier(name)} CASCADE`);
    }
  } finally { await client.end(); }
}

async function waitForFile(filename: string, accept: (contents: string) => boolean = () => true, errors: unknown[] = [], read: (filename: string, encoding: 'utf8') => Promise<string> = readFile) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    if (errors.length) throw new AggregateError([...errors], 'Queued playlist XML save failed.', { cause: errors[0] });
    try {
      const contents = await read(filename, 'utf8');
      if (accept(contents)) return contents;
    }
    catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
    await new Promise<void>(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${filename}`);
}

function observePlaylistFiles() {
  const operations: unknown[] = [];
  let observations: Promise<unknown> = Promise.resolve();
  const observeWithoutOverlap = <Result>(operation: () => Result | PromiseLike<Result>): Promise<Result> => {
    const pending = observations.then(operation); observations = pending.catch(() => {}); return pending;
  };
  const observe = async <Result>(method: string | symbol, filename: string | Buffer<ArrayBuffer | SharedArrayBuffer> | URL | FileHandle, operation: (arg: { startedAt: string; startedMilliseconds: number; ordinal: number; method: string | symbol; filename: unknown; }) => Result | PromiseLike<Result>, details = {}): Promise<Result> => {
    const initialEntry = { ordinal: operations.length + 1, method, filename, ...details,
      startedAt: new Date().toISOString(), startedMilliseconds: performance.now() };
    const entry: typeof initialEntry & { failure?: ReturnType<typeof queuedFailure>; finishedAt?: string; finishedMilliseconds?: number } = initialEntry;
    operations.push(entry);
    try { return await operation(entry); }
    catch (error) { entry.failure = queuedFailure(error!); throw error; }
    finally { entry.finishedAt = new Date().toISOString(); entry.finishedMilliseconds = performance.now(); }
  };
  const observeFiles = (fileSystem: import('../../src/storage/files.js').StorageFileSystem<import('../../src/storage/identity-mapping.js').IdentityAccessMap>) => new Proxy(fileSystem, { get(target, property: string | symbol) {
    const value = Reflect.get(target, property, target);
    if (['retainDirectory', 'retainDirectories'].includes(property as string)) return (...args: unknown[]) => {
      const owner = value.apply(target, args); return { ...owner, fileSystem: observeFiles(owner.fileSystem) };
    };
    if (typeof value !== 'function') return value;
    if (!['open', 'lstat', 'rename', 'copyFile', 'rm'].includes(property as string)) return value.bind(target);
    return async (...args: unknown[]) => {
      const filename = args[0], name = typeof filename === 'string' ? path.basename(filename) : '';
      if (name !== 'playlist.xml' && !name.startsWith('.playlist-')) return value.apply(target, args);
      const invoke = (entry: { startedAt: string; startedMilliseconds: number; ordinal: number; method: string | symbol; filename: unknown ; dispatchedAt?: string; dispatchedMilliseconds?: number; }) => {
        entry.dispatchedAt = new Date().toISOString(); entry.dispatchedMilliseconds = performance.now();
        return value.apply(target, args);
      };
      const result = await observe(property, (filename as string | URL | FileHandle | Buffer<ArrayBuffer | SharedArrayBuffer>), (entry) => property === 'rename'
        ? observeWithoutOverlap(() => invoke(entry)) : invoke(entry),
        property === 'open' ? { flags: args[1] } : ['rename', 'copyFile'].includes(property as string) ? { destination: args[1] } : {});
      if (property !== 'open') return result;
      return new Proxy((result as ConstructorParameters<typeof Proxy>[0]), { get(handle, key) {
        const method = Reflect.get(handle, key, handle);
        return key === 'close' ? () => observe('close', (filename as string | URL | FileHandle | Buffer<ArrayBuffer | SharedArrayBuffer>), () => method.call(handle), { fd: fixtureValue(handle, "fd") })
          : typeof method === 'function' ? method.bind(handle) : method;
      } });
    };
  } });
  // Observation reads share the replacement boundary so this fixture does not
  // hold a Windows target handle across the saver operation it is observing.
  return { files: observeFiles(testFileSystem), operations, read: (filename: string, encoding: 'utf8') => observeWithoutOverlap(() =>
    observe('readFile', filename, () => readFile(filename, encoding))) };
}

function localInvariant(value: unknown) {
  const date = new Date(String(value).replace(' ', 'T') + 'Z');
  const two = (entry: unknown) => String(entry).padStart(2, '0');
  return `${two(date.getMonth() + 1)}/${two(date.getDate())}/${date.getFullYear()} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

for (const dialect of ['postgres']) test(`${dialect}: managed playlists preserve duplicate order, permissions and filesystem/database rollback`, {
  skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const schema = `playlist_${process.pid}_${randomBytes(4).toString('hex')}`;
  const database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
  const store = new DomainStore<PostgresDatabase>(database);
  const directory = await mkdtemp(path.join(tmpdir(), 'mm-playlist-'));
  const programDataPath = path.join(directory, 'program'), dataPath = path.join(directory, 'explicit-data');
  const spoolRoot = path.join(directory, 'metadata-spool');
  const linkedChildren = await createStateRelations(database, spoolRoot);
  const fileObservations = observePlaylistFiles(), fileSystem = fileObservations.files;
  const library = new LibraryService({fileSystem, store, linkedChildren, spoolRoot, serverId: 'playlist-tests', programDataPath, dataPath, configuration: {} });
  const itemCreation = attachStateDeletion({ store, library, linkedChildren, spoolRoot });
  const errors: unknown[] = [];
  const registry = playlistMetadata(linkedChildren);
  const playlists = new PlaylistService({ registry, fileSystem, store, library, linkedChildren, spoolRoot, programDataPath, dataPath, configuration: {},
    clock: () => new Date('2026-10-04T08:09:10.123Z'), onError: error => {
      errors.push(error); t.diagnostic('queued-playlist-xml ' + JSON.stringify({ error: queuedFailure(error!), operations: fileObservations.operations }));
    } });
  let closed = false;
  try {
    await initializeLibraryRoot({fileSystem: testFileSystem,  store, programDataPath, dataPath, configuration: {}, now: () => '2026-10-04T08:00:00.000Z' });
    await store.transaction(async db => {
      await db.insert('BaseItems', item(ids.first, 'MediaBrowser.Controller.Entities.Movies.Movie', path.join(directory, 'first.mkv')));
      await db.insert('BaseItems', item(ids.second, 'MediaBrowser.Controller.Entities.Movies.Movie', path.join(directory, 'second.mkv')));
      await db.insert('BaseItems', item(ids.folder, 'MediaBrowser.Controller.Entities.Folder', path.join(directory, 'folder'), {
        IsFolder: true, IsMovie: false, MediaType: 'Unknown', UnratedType: 'Other'
      }));
    });
    const owner = user(ids.owner), editor = user(ids.editor), added: LibraryEvent [] = [] as LibraryEvent[], updated = [] as LibraryEvent[], removed = [] as LibraryEvent[];
    library.on('ItemAdded', event => added.push(event));
    library.on('ItemUpdated', event => updated.push(event));
    library.on('ItemRemoved', event => removed.push(event));

    for (const unsafe of ['', '.', '..', path.resolve(directory, 'escape')]) {
      await assert.rejects(playlists.create({ name: unsafe, user: owner }), error => failureProperty(error, 'status') === 400);
    }
    const [xml] = registry.plugins();
    registry.unregister(xml.id);
    for (const name of ['../other.xml', 'CON.xml', 'outer/playlist.xml', 'file.xml:stream', 'relative..xml']) {
      assert.throws(() => registry.register({ id: 'outside', name: 'Unsafe', providers: [
        { id: 'export', name: 'Export', itemTypes: ['Playlist'], kind: 'saver', managedFileName: name, async writeManagedFile() {} },
      ] }), /safe filename/);
    }
    await assert.rejects(playlists.create({ name: 'No saver', ids: [ids.first], user: owner }), { status: 503 });
    assert.deepEqual(await database.rows('BaseItems', { where: { Name: 'No saver' }, limit: 1 }), []);
    assert.deepEqual(await database.rows('LinkedChildren', { limit: 1 }), []);
    await assert.rejects(access(path.join(dataPath, 'playlists', 'No saver')), { code: 'ENOENT' });
    registry.register(xml);
    const beforeUnsafe = await readdir(path.join(dataPath, 'playlists'));
    assert.deepEqual(beforeUnsafe, []);

    const first = await playlists.create({ name: 'Road:Trip', ids: [ids.first, ids.second, ids.first], user: owner,
      users: [{ UserId: editor.Id, CanEdit: true }], isPublic: false });
    assert.match(first.Id, /^[0-9a-f]{32}$/u);
    const firstNativeId = nativeGuid(first.Id);
    const row = (await database.rows('BaseItems', { where: { Id: firstNativeId } }))[0];
    assert.equal(row.Type, playlistNativeType);
    assert.equal(row.MediaType, 'Video');
    assert.equal(row.DateLastMediaAdded, '2026-10-04 08:09:10.123');
    assert.equal(path.dirname(row.Path!), path.join(dataPath, 'playlists'));
    assert.equal(path.basename(row.Path!), 'Road Trip');
    assert.deepEqual(normalizedPlaylistData(JSON.parse(row.Data!)), { OwnerUserId: idKey(owner.Id), OpenAccess: false,
      Shares: [{ UserId: idKey(editor.Id), CanEdit: true }], PlaylistMediaType: 'Video' });
    const parentRows = await database.rows('AncestorIds', { where: { ItemId: firstNativeId } });
    assert.equal(parentRows.length, 2);
    assert.deepEqual((await database.rows('LinkedChildren', { where: { ParentId: firstNativeId } }))
      .map(link => idKey(link.ChildId)), [idKey(ids.first), idKey(ids.second), idKey(ids.first)]);
    assert.equal(added.length, 1);
    assert.equal(added[0].Item.Id, firstNativeId);
    const sidecar = await waitForFile(path.join(row.Path!, 'playlist.xml'), (contents) =>
      (contents.match(/<PlaylistItem>/gu) ?? []).length === 3, errors, fileObservations.read);
    t.diagnostic('playlist-initial-replacement ' + JSON.stringify(fileObservations.operations));
    assert.equal(sidecar.charCodeAt(0), 0xfeff);
    assert.match(sidecar, new RegExp(`<Added>${localInvariant(row.DateCreated).replaceAll('/', '\\/')}</Added>`, 'u'));
    assert.doesNotMatch(sidecar, /<Added>[^<]* 24:/u);
    assert.match(sidecar, /<OwnerUserId>71000000000000000000000000000001<\/OwnerUserId>/u);
    assert.match(sidecar, /<PlaylistMediaType>Video<\/PlaylistMediaType>/u);
    assert.equal((sidecar.match(/<PlaylistItem>/gu) ?? []).length, 3);

    const collision = await playlists.create({ name: 'Road:Trip', user: owner });
    const collisionRow = (await database.rows('BaseItems', { where: { Id: nativeGuid(collision.Id) } }))[0];
    assert.equal(path.basename(collisionRow.Path!), 'Road Trip1');
    assert.match(await waitForFile(path.join(collisionRow.Path!, 'playlist.xml')), /<Shares \/>/u);
    const concurrent = await Promise.all([
      playlists.create({ name: 'Concurrent', user: owner }), playlists.create({ name: 'Concurrent', user: owner })
    ]);
    const concurrentPaths: Array<string> = [];
    for (const created of concurrent) concurrentPaths.push(path.basename((await database.rows('BaseItems', {
      where: { Id: nativeGuid(created.Id) }, limit: 1
    }))[0].Path!));
    assert.deepEqual(concurrentPaths.sort(), ['Concurrent', 'Concurrent1']);

    assert.deepEqual(normalizedPlaylist(await playlists.get(first.Id, { user: owner })), {
      Shares: [{ UserId: idKey(editor.Id), CanEdit: true }], OpenAccess: false,
      ItemIds: [idKey(ids.first), idKey(ids.second), idKey(ids.first)]
    });
    assert.deepEqual((await playlists.getAdditionSnapshot(first.Id, [ids.second], { user: editor })).value,
      { ContainsDuplicates: true, ItemCount: 1 });
    assert.equal(await playlists.add(first.Id, [ids.second], { user: editor, skipDuplicates: true }), 0);
    assert.equal(await playlists.add(first.Id, [ids.second], { user: editor, position: 1 }), 1);
    assert.deepEqual((await playlists.get(first.Id, { user: owner })).ItemIds,
      [idKey(ids.first), idKey(ids.second), idKey(ids.second), idKey(ids.first)]);
    await playlists.move(first.Id, idKey(ids.second), 3, { user: editor });
    assert.deepEqual((await playlists.get(first.Id, { user: owner })).ItemIds,
      [idKey(ids.first), idKey(ids.second), idKey(ids.first), idKey(ids.second)]);
    await playlists.remove(first.Id, [idKey(ids.first).toUpperCase()], { user: editor });
    assert.equal((await playlists.get(first.Id, { user: owner })).ItemIds.length, 4, 'Removal is native case-sensitive.');
    // DATA-4: offline/inaccessible playlist links (missing on-disk file and hidden from the editing collaborator) must survive remove().
    const offlineRestrictedId = nativeGuid('72000000000000000000000000000099');
    const ownerOnlyValueId = nativeGuid('72000000000000000000000000000098');
    await database.insert('BaseItems', item(offlineRestrictedId, 'MediaBrowser.Controller.Entities.Movies.Movie',
      path.join(directory, 'offline-missing.mkv'), { Tags: 'OwnerOnly' }));
    await database.insert('ItemValues', { ItemValueId: ownerOnlyValueId, Type: 4, Value: 'OwnerOnly', CleanValue: 'owneronly' });
    await database.insert('ItemValuesMap', { ItemId: offlineRestrictedId, ItemValueId: ownerOnlyValueId });
    await database.insert('LinkedChildren', { ParentId: firstNativeId, ChildId: offlineRestrictedId, SortOrder: 99, ChildType: 0 });
    const restrictedEditor = testDouble<DtoUser & { MaxParentalRatingScore: null; MaxParentalRatingSubScore: null }>({
      Id: ids.editor, Policy: { ...policy(false), BlockedTags: ['OwnerOnly'] }, MaxParentalRatingScore: null, MaxParentalRatingSubScore: null,
    });
    assert.equal((await playlists.getItems(first.Id, { user: restrictedEditor, dtoOptions: { EnableImages: false, EnableUserData: false } })).TotalRecordCount, 4);
    await playlists.remove(first.Id, [idKey(ids.first)], { user: restrictedEditor });
    assert.deepEqual((await playlists.get(first.Id, { user: owner })).ItemIds,
      [idKey(ids.second), idKey(ids.second), idKey(offlineRestrictedId)], 'One entry id removes every duplicate occurrence while preserving inaccessible/offline members.');
    const linksAfterRemove = await database.rows('LinkedChildren', { where: { ParentId: firstNativeId }, orderBy: [{ column: 'SortOrder', direction: 'ASC' }] });
    assert.ok(linksAfterRemove.some(entry => entry.ChildId && idKey(entry.ChildId) === idKey(offlineRestrictedId)),
      'Offline/inaccessible LinkedChildren rows must be preserved when removing another playlist member.');
    // Remove the offline/restricted entry explicitly so subsequent exact-row assertions stay deterministic.
    await playlists.remove(first.Id, [idKey(offlineRestrictedId)], { user: owner });
    const page = await playlists.getItems(first.Id, { user: owner, startIndex: 1, limit: 1,
      dtoOptions: { EnableImages: false, EnableUserData: false } });
    assert.equal(page.TotalRecordCount, 2); assert.equal(page.StartIndex, 1); assert.equal(page.Items.length, 1);
    assert.equal(page.Items[0].PlaylistItemId, idKey(ids.second));
    assert.ok(updated.length >= 4);

    const beforeEmptyFolder = await database.rows('LinkedChildren', { where: { ParentId: firstNativeId } });
    await playlists.add(first.Id, [ids.folder], { user: owner });
    assert.deepEqual(await database.rows('LinkedChildren', { where: { ParentId: firstNativeId } }), beforeEmptyFolder);

    await playlists.update(first.Id, { user: owner, name: 'Edited Mix', ids: [ids.second, ids.first, ids.second],
      users: [{ UserId: editor.Id, CanEdit: false }, { UserId: editor.Id, CanEdit: true },
        { UserId: ids.viewer, CanEdit: false }], isPublic: true });
    let edited = (await database.rows('BaseItems', { where: { Id: firstNativeId }, limit: 1 }))[0];
    assert.equal(edited.Name, 'Edited Mix');
    assert.equal(edited.CleanName, 'edited mix');
    assert.equal(edited.Path, row.Path, 'Renaming a playlist does not rename its managed directory.');
    assert.deepEqual(normalizedPlaylistData(JSON.parse(edited.Data!)), { OwnerUserId: idKey(owner.Id), OpenAccess: true,
      Shares: [{ UserId: idKey(editor.Id), CanEdit: false }, { UserId: idKey(editor.Id), CanEdit: true },
        { UserId: idKey(ids.viewer), CanEdit: false }], PlaylistMediaType: 'Video' });
    assert.deepEqual((await playlists.get(first.Id, { user: owner })).ItemIds,
      [idKey(ids.second), idKey(ids.first), idKey(ids.second)], 'Update preserves duplicate item order.');
    assert.deepEqual(normalizedShares(await playlists.getUsers(first.Id, { user: owner })), [
      { UserId: idKey(editor.Id), CanEdit: false }, { UserId: idKey(editor.Id), CanEdit: true },
      { UserId: idKey(ids.viewer), CanEdit: false }
    ]);
    assert.deepEqual(normalizedShare((await playlists.getUser(first.Id, ids.viewer, { user: owner }) as { UserId: unknown; })),
      { UserId: idKey(owner.Id), CanEdit: true }, 'The owner lookup returns the native calling-owner permission.');
    await assert.rejects(playlists.getUsers(first.Id, { user: editor }), error => failureProperty(error, 'status') === 403);
    assert.deepEqual(normalizedShare((await playlists.getUser(first.Id, editor.Id, { user: editor }) as { UserId: unknown; })),
      { UserId: idKey(editor.Id), CanEdit: false }, 'The first duplicate share is returned.');

    await playlists.updateUser(first.Id, editor.Id, { user: owner, canEdit: null });
    assert.deepEqual(normalizedShares(await playlists.getUsers(first.Id, { user: owner })), [
      { UserId: idKey(editor.Id), CanEdit: true }, { UserId: idKey(ids.viewer), CanEdit: false },
      { UserId: idKey(editor.Id), CanEdit: false }
    ], 'Updating a share removes its first occurrence and appends the replacement.');
    await playlists.removeUser(first.Id, ids.viewer, { user: editor });
    assert.deepEqual(normalizedShares(await playlists.getUsers(first.Id, { user: owner })), [
      { UserId: idKey(editor.Id), CanEdit: true }, { UserId: idKey(editor.Id), CanEdit: false }
    ]);
    await assert.rejects(playlists.removeUser(first.Id, ids.viewer, { user: editor }), error => failureProperty(error, 'status') === 404);

    await playlists.update(first.Id, { user: owner, name: null, ids: null, users: null, isPublic: null });
    assert.equal((await database.rows('BaseItems', { where: { Id: firstNativeId }, limit: 1 }))[0].Name, 'Edited Mix',
      'Null update members retain their current values.');
    await playlists.update(first.Id, { user: owner, ids: [] });
    assert.deepEqual((await playlists.get(first.Id, { user: owner })).ItemIds, [], 'An explicit empty Ids list clears the playlist.');
    let retainedUpdate, retainedUpdateOwner: ReturnType<typeof acquireNativeItemLinkOwner> | undefined;
    const retainUpdate = (event: { Item: object }) => { retainedUpdate = event.Item; retainedUpdateOwner = acquireNativeItemLinkOwner(event.Item); };
    library.once('ItemUpdated', retainUpdate);
    try {
    await playlists.update(first.Id, { user: owner, ids: [ids.second, ids.second] });
    const editedSidecar = await readFile(path.join(row.Path!, 'playlist.xml'), 'utf8');
    assert.match(editedSidecar, /<LocalTitle>Edited Mix<\/LocalTitle>/u);
    assert.equal((editedSidecar.match(/<PlaylistItem>/gu) ?? []).length, 2);
    assert.equal((editedSidecar.match(/<UserId>71000000-0000-0000-0000-000000000002<\/UserId>/gu) ?? []).length, 2);
    assert.equal(retainedUpdate!.Id, firstNativeId);
    assert.equal(await linkedChildren.count(retainedUpdate!.LinkedChildren), 2n, 'An event consumer retains the exact updated member branch after the playlist operation releases.');
    } finally {
      library.off('ItemUpdated', retainUpdate); retainedUpdateOwner?.release(); await linkedChildren.flushReleases();
    }

    const xmlPath = path.join(row.Path!, 'playlist.xml');
    const originalXml = await readFile(xmlPath);
    const originalMembers = (await playlists.get(first.Id, { user: owner })).ItemIds;
    await rm(xmlPath);
    await mkdir(xmlPath);
    await assert.rejects(playlists.update(first.Id, { user: owner, name: 'Must Roll Back' }), error => failureProperty(error, 'status') === 409);
    await assert.rejects(playlists.add(first.Id, [ids.first], { user: owner }), { status: 409 });
    await assert.rejects(playlists.move(first.Id, idKey(ids.second), 1, { user: owner }), { status: 409 });
    await assert.rejects(playlists.remove(first.Id, [idKey(ids.second)], { user: owner }), { status: 409 });
    assert.deepEqual((await playlists.get(first.Id, { user: owner })).ItemIds, originalMembers);
    edited = (await database.rows('BaseItems', { where: { Id: firstNativeId }, limit: 1 }))[0];
    assert.equal(edited.Name, 'Edited Mix', 'A sidecar failure rolls the repository edit back.');
    await rm(xmlPath, { recursive: true });
    await writeFile(xmlPath, originalXml);

    database.queryHook = async (...args) => {
      const text = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
      if (/INSERT INTO\s+[^\n]+\."AncestorIds"/u.test(text)) throw new Error('injected ancestor failure');
      return database.client.query(...args);
    };
    try {
      await assert.rejects(playlists.create({ name: 'Rollback', user: owner }), /injected ancestor failure/);
    } finally {
      database.queryHook = null;
    }
    await assert.rejects(access(path.join(dataPath, 'playlists', 'Rollback')), { code: 'ENOENT' });
    assert.equal((await database.rows('BaseItems')).some(entry => path.basename(entry.Path ?? '') === 'Rollback'), false);
    assert.equal(added.length, 4, 'A rolled-back create emits no event.');

    await database.client.query("CREATE FUNCTION playlist_delete_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected base-item delete failure'; END $$");
    await database.client.query('CREATE TRIGGER playlist_delete_failure BEFORE DELETE ON "BaseItems" FOR EACH ROW EXECUTE FUNCTION playlist_delete_failure()');
    await assert.rejects(playlists.delete(first.Id, { user: owner }), /injected base-item delete failure/);
    await database.client.query('DROP TRIGGER playlist_delete_failure ON "BaseItems"');
    await assert.rejects(access(row.Path!), { code: 'ENOENT' }, 'Native SQL rollback does not restore earlier source deletion.');
    assert.equal((await database.rows('BaseItems', { where: { Id: firstNativeId } })).length, 1);
    assert.equal(removed.length, 0);

    await assert.rejects(playlists.delete(first.Id, { user: editor }), error => failureProperty(error, 'status') === 401);
    await rm(collisionRow.Path!, { recursive: true, force: true });
    await playlists.delete(collision.Id, { user: owner });
    assert.equal((await database.rows('BaseItems', { where: { Id: nativeGuid(collision.Id) } })).length, 0,
      'A missing managed directory does not strand its repository item.');
    await playlists.delete(first.Id, { user: owner });
    assert.equal((await database.rows('BaseItems', { where: { Id: firstNativeId } })).length, 0);
    assert.equal((await database.rows('BaseItems', { where: { Id: ids.first } })).length, 1, 'Deleting a playlist never deletes media.');
    assert.equal((await database.rows('LinkedChildren', { where: { ParentId: firstNativeId } })).length, 0);
    await assert.rejects(access(row.Path!), { code: 'ENOENT' });
    assert.equal(removed.length, 2);
    assert.deepEqual(errors, []);
    await t.test('folder expansion selects audio files and type inference stops at its first usable item', async () => {
      const track = nativeGuid('72000000000000000000000000000004'), m3u = nativeGuid('72000000000000000000000000000005');
      const missing = nativeGuid('72000000000000000000000000000006');
      await store.transaction(async db => {
        for (const [id, type, name, isFolder] of [[track, 'MediaBrowser.Controller.Entities.Audio.Audio', 'song.mp3', false],
          [m3u, playlistNativeType, 'disc.m3u', true]] satisfies [unknown, unknown, unknown, unknown][]) {
          await db.insert('BaseItems', item(id, type, path.join(directory, 'folder', name), {
            ParentId: ids.folder, PresentationUniqueKey: idKey(id), IsFolder: isFolder, IsInMixedFolder: isFolder,
            MediaType: 'Audio', UnratedType: 'Music',
            Data: isFolder ? '{"OpenAccess":true,"PlaylistMediaType":"Audio"}' : '{}',
          }));
          await db.insert('AncestorIds', { ItemId: id, ParentItemId: ids.folder });
        }
      });
      const query = { ParentId: ids.folder, Recursive: true, MediaTypes: ['Audio'], IsFolder: false };
      assert.deepEqual(new Set((await library.getItemList(query, { user: owner })).map(i => i.Id)), new Set([m3u, track]));
      const explicit = await playlists.create({ name: 'Explicit audio', mediaType: 'Audio', ids: [missing, track], user: owner });
      assert.deepEqual((await playlists.get(explicit.Id, { user: owner })).ItemIds, [idKey(track)]);
      await playlists.add(explicit.Id, [ids.folder], { user: owner });
      assert.deepEqual((await playlists.get(explicit.Id, { user: owner })).ItemIds, [idKey(track), idKey(track)]);
      await assert.rejects(playlists.create({ name: 'Missing first', ids: [missing, track], user: owner }), { status: 400 });
      const inferred = await playlists.create({ name: 'Inferred audio', ids: [ids.folder, missing], user: owner });
      assert.equal((await database.rows('BaseItems', { where: { Id: nativeGuid(inferred.Id) } }))[0].MediaType, 'Audio');
      assert.deepEqual((await playlists.get(inferred.Id, { user: owner })).ItemIds, [idKey(track)]);
    });
  } finally {
    try { await closeStateDeletion({ playlists, itemCreation, library, linkedChildren }); await store.close(); closed = true; }
    finally {
      if (!closed) await database.close();
      if (dialect === 'postgres') await dropPostgresSchemas(database);
      await rm(directory, { recursive: true, force: true });
    }
  }
});
