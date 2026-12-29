import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';
import { testFileSystem } from '../storage/plugin-files.ts';
import { attachLibraryNavigation, closeLibraryNavigation } from '../library/navigation-fixture.ts';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { decodeNativeTextBytes } from '../../src/database/native-text.js';
import { openMetadataRelations, closeMetadataFixture, removeMetadataTestRoot } from '../metadata/relations-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DomainStore } from '../../src/database/domain-store.js';
import { tableDefinition, quoteIdentifier } from '../../src/database/model.js';
import { LibraryService } from '../../src/library/library-service.js';
import { UserDataService, guidN } from '../../src/sessions/user-data.js';
import { visitPlayedFolder } from '../../src/sessions/played-folder.js';
import { fixtureRow } from '../database/fixtures.ts';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { releaseNativeItemLinks } from '../../src/library/native-item-entity.js';

const USER = '51000000-0000-0000-0000-000000000001';
const itemId = (index: number) => `52000000-0000-0000-0000-${String(index + 1).padStart(12, '0')}`;
const PARENT = '53000000-0000-0000-0000-000000000001';
const CHILD = '53000000-0000-0000-0000-000000000002';
const LATE_OWNER = '53000000-0000-0000-0000-000000000003';
const LINK_TARGET = '53000000-0000-0000-0000-000000000004';
const LINK_SIBLING = '53000000-0000-0000-0000-000000000005';
const LINK_TARGET_CHILD = '53000000-0000-0000-0000-000000000006';
const LINK_SIBLING_CHILD = '53000000-0000-0000-0000-000000000007';

function movie(Id: string, index: string | number) {
  return {
    ...fixtureRow(tableDefinition('BaseItems')),
    Id,
    Type: 'MediaBrowser.Controller.Entities.Movies.Movie',
    Name: `Movie ${index}`,
    CleanName: `movie ${index}`,
    SortName: `movie ${index}`,
    ForcedSortName: null,
    Data: '{}',
    MediaType: 'Video',
    Path: `Z:\\Batch\\movie-${index}.mkv`,
    ParentId: null,
    OwnerId: null,
    ChannelId: null,
    ExternalId: null,
    TopParentId: null,
    PrimaryVersionId: null,
    ExtraType: null,
    IsFolder: false,
    RunTimeTicks: 100000000000n,
  };
}

function folder(Id: string, Name: string) {
  return { ...movie(Id, Name), Type: 'MediaBrowser.Controller.Entities.Folder', Name, CleanName: Name.toLowerCase(),
    SortName: Name.toLowerCase(), MediaType: 'Unknown', Path: `Z:\\Batch\\${Name}`, IsFolder: true, RunTimeTicks: 0n };
}

test('a played folder preserves ordered occurrences and claims only indirect versions across pages', async t => {
  const db = await createPostgresTestDatabase(t, 'played_snapshot');
  const inputs = Array.from({ length: 130 }, (_, index) => ({
    Id: itemId(index), Name: 'Film ' + index, RunTimeTicks: 91000000000n, ProviderIds: new Map([['Tmdb', String(index)]]),
  }));
  const seen: string[] = [], sizes: number[] = [];
  await db.withConnection(async session => {
    const scratch = async () => (await session.client.query(`SELECT relname FROM pg_class WHERE relnamespace = pg_my_temp_schema()
      AND relname LIKE 'mm_played_%'`)).rows;
    await assert.rejects(visitPlayedFolder(session, async visit => {
      await visit(inputs);
      throw new Error('Rejected later page');
    }, async () => { assert.fail('Selection must finish before the first save'); }), /Rejected later page/);
    assert.deepEqual(await scratch(), []);
    await visitPlayedFolder(session, async visit => {
      await visit(inputs.slice(0, 29));
      inputs[0].ProviderIds.clear();
      await visit([...inputs.slice(29), inputs[2]]);
    }, async (items, claim) => {
      sizes.push(items.length);
      seen.push(...items.map(item => item.Id));
      assert.equal(items[0].RunTimeTicks, 91000000000n);
      if (sizes.length === 1) assert.deepEqual(items[0].ProviderIds, { Tmdb: '0' });
      assert.deepEqual([...(await claim([guidN(itemId(129)), guidN(CHILD), guidN(CHILD)]))],
        sizes.length === 1 ? [guidN(CHILD)] : []);
    });
    assert.deepEqual(sizes, [128, 3]);
    assert.deepEqual(seen, [...inputs.map(item => item.Id), inputs[2].Id]);
    await assert.rejects(visitPlayedFolder(session, visit => visit(inputs), async () => { throw Error('Save failed'); }), /Save failed/);
    assert.deepEqual(await scratch(), []);
  });
});

test('folder marking saves children in bounded pages and reports only the committed prefix after a later failure', async t => {
  const db = await createPostgresTestDatabase(t, 'played_children');
  const store = new DomainStore<import('../../src/database/postgres.js').PostgresDatabase>(db);
  const spoolRoot = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-played-folder-'));
  const linkedChildren = await openMetadataRelations(db, spoolRoot);
  const library = new LibraryService({ fileSystem: testFileSystem, store, linkedChildren, serverId: 'played-folder' });
  const schema = quoteIdentifier(db.schemaName);
  try {
    const user = { ...fixtureRow(tableDefinition('Users')), Id: USER, InternalId: 1n, Username: 'Viewer', NormalizedUsername: 'VIEWER' };
    await db.insert('Users', user);
    const users = { async getUser() { return { ...user, Policy: {}, Configuration: {} }; } };
    const ids = Array.from({ length: 132 }, (_, index) => itemId(index));
    await db.insert('BaseItems', { ...folder(PARENT, 'Parent'), IsVirtualItem: false, PresentationUniqueKey: PARENT });
    for (const [index, Id] of ids.entries()) {
      await db.insert('BaseItems', { ...movie(Id, index), ParentId: PARENT, TopParentId: PARENT, PresentationUniqueKey: Id, IsVirtualItem: false });
      await db.insert('AncestorIds', { ItemId: Id, ParentItemId: PARENT });
    }
    await attachLibraryNavigation(library);
    const service = new UserDataService({ store, library, users });
    const events: string[] = [];
    service.on('UserDataSaved', event => {
      assert.equal(event.SaveReason, 'TogglePlayed');
      assert.equal(guidN(event.ChangeReferences?.[1]?.id), guidN(PARENT));
      events.push(guidN(event.Item.Id));
    });
    await db.client.query(`CREATE SEQUENCE ${schema}.played_attempt`);
    await db.client.query(`CREATE FUNCTION ${schema}.fail_child() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('${schema}.played_attempt') = 130 THEN RAISE EXCEPTION 'Rejected child 130'; END IF;
        RETURN NEW;
      END $$`);
    await db.client.query(`CREATE TRIGGER fail_child BEFORE INSERT ON ${schema}."UserData"
      FOR EACH ROW EXECUTE FUNCTION ${schema}.fail_child()`);
    const rows = () => db.rows('UserData', { where: { UserId: USER } });
    await assert.rejects(service.setPlayed(USER, PARENT, true), /Rejected child 130/);
    const saved = await rows();
    assert.equal(events.length, 129);
    assert.equal(saved.length, 129);
    assert.ok(saved.every(row => row.Played && row.PlayCount === 1));
    assert.deepEqual(new Set(events), new Set(saved.map(row => guidN(row.ItemId))));
    await db.client.query(`DROP TRIGGER fail_child ON ${schema}."UserData"`);
    events.length = 0;
    await service.setPlayed(USER, PARENT, true);
    assert.deepEqual(events.slice().sort(), ids.map(guidN).sort());
    assert.ok((await rows()).every(row => row.Played && row.PlayCount === 1));
    events.length = 0;
    await service.setPlayed(USER, PARENT, false);
    assert.deepEqual(events.slice().sort(), ids.map(guidN).sort());
    assert.ok((await rows()).every(row => !row.Played && row.PlayCount === 0 && !row.LastPlayedDate));
    events.length = 0;
    await service.setPlayed(USER, PARENT, true, { isCurrentViewer: () => events.length < 128 });
    const snapshot = await rows();
    assert.equal(events.length, 128);
    assert.equal(snapshot.filter(row => !row.Played && row.PlayCount === 0).length, 4);
    assert.deepEqual(new Set(events), new Set(snapshot.filter(row => row.Played).map(row => guidN(row.ItemId))));
  } finally {
    // Reopening a closed fixture verifies the original schema before dropping it.
    // Remove every fault injection object even if the first assertion failed.
    await closeMetadataFixture({ before: [
      () => db.client.query(`DROP TRIGGER IF EXISTS fail_child ON ${schema}."UserData"`),
      () => db.client.query(`DROP FUNCTION IF EXISTS ${schema}.fail_child()`),
      () => db.client.query(`DROP SEQUENCE IF EXISTS ${schema}.played_attempt`),
      () => closeLibraryNavigation(library),
    ], library, linkedChildren,
      after: [() => store.close(), () => removeMetadataTestRoot(spoolRoot, 'mediamanager-played-folder-')] });
  }
});

test('getMany preserves large-batch user data, bounded hydration and captured event references', async t => {
  const database = await createPostgresTestDatabase(t, 'user_data_batch');
  const store = new DomainStore<import('../../src/database/postgres.js').PostgresDatabase>(database);
  const itemCount = 120;
  const userRow = {
    ...fixtureRow(tableDefinition('Users')),
    Id: USER,
    InternalId: 1n,
    Username: 'BatchUser',
    NormalizedUsername: 'BATCHUSER',
  };
  const user = {
    ...userRow,
    Policy: {},
    Configuration: {},
  };
  const users = { async getUser(id: unknown) { return guidN(id) === guidN(USER) ? user : null; } };

  let library: LibraryService | undefined, linkedChildren: Awaited<ReturnType<typeof openMetadataRelations>> | undefined, spoolRoot: string | undefined;
  try {
    spoolRoot = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-user-data-batch-'));
    linkedChildren = await openMetadataRelations(database, spoolRoot);
    await database.insert('Users', userRow);
    for (let index = 0; index < itemCount; index++) await database.insert('BaseItems', movie(itemId(index), index));
    await database.insert('BaseItems', folder(PARENT, 'Parent'));
    await database.insert('BaseItems', { ...movie(CHILD, 'Child'), ParentId: PARENT, OwnerId: null });
    for (const index of [0, itemCount - 1]) await database.insert('UserData', {
      ...fixtureRow(tableDefinition('UserData')),
      ItemId: itemId(index),
      UserId: USER,
      CustomDataKey: itemId(index).toLowerCase(),
      AudioStreamIndex: null,
      SubtitleStreamIndex: null,
      IsFavorite: index === 0,
      LastPlayedDate: null,
      Likes: null,
      PlaybackPositionTicks: BigInt(index),
      PlayCount: index,
      Played: false,
      Rating: null,
      RetentionDate: null,
    });

    const hydratedBatches: Array<string[]> = [];
    const baseItemsTableId = Number((await database.client.query({
      text: 'SELECT $1::regclass::oid AS "oid"',
      values: [`${quoteIdentifier(database.schemaName)}."BaseItems"`],
    })).rows[0].oid);
    const rows = database.rows.bind(database);
    const query = database.client.query.bind(database.client);
    database.client.query = async <Row extends object>(...args: PostgresQueryArguments) => {
      const result = await query<Row>(...args);
      const fields = result.command === 'SELECT'
        ? result.fields.filter(field => field.tableID === baseItemsTableId) : [];
      const idField = fields.find(field => field.name === 'Id');
      if (idField && fields.some(field => field.name === 'Data')) {
        hydratedBatches.push((result.rows as Array<{ [x: string]: unknown; }>).map((row: { [x: string]: unknown; }) => decodeNativeTextBytes(row[idField.name])));
      }
      return result;
    };
    const assertScopedHydration = (ids: string[]) => {
      for (const batch of hydratedBatches) {
        assert.ok(batch.length <= 128, 'Full-row hydration stays within one bounded page.');
        assert.ok(batch.every(id => ids.includes(id)), 'Full-row hydration excludes unrelated items.');
      }
      hydratedBatches.length = 0;
    };
    library = new LibraryService({fileSystem: testFileSystem,  store, linkedChildren, serverId: 'user-data-batch-test' });
    await attachLibraryNavigation(library);
    const userData = new UserDataService({ store, library, users });
    const itemIds = Array.from({ length: itemCount }, (_, index) => itemId(index));
    const result = await userData.getMany(USER, itemIds.map(id => ({ id })));

    assert.equal(result.length, itemCount);
    assert.deepEqual(result.map(({ ItemId, IsFavorite, PlaybackPositionTicks, PlayCount, Played }) =>
      ({ ItemId, IsFavorite, PlaybackPositionTicks, PlayCount, Played })), itemIds.map((id, index) => ({
      ItemId: guidN(id), IsFavorite: index === 0, Played: false,
      PlaybackPositionTicks: index === itemCount - 1 ? BigInt(index) : 0n,
      PlayCount: index === itemCount - 1 ? index : 0,
    })));
    assertScopedHydration(itemIds);

    const pairIds = [itemId(0), itemId(itemCount - 1)];
    const pairData = await userData.getMany(USER, pairIds.map(id => ({ id })));
    assert.deepEqual(pairData, [result[0], result.at(-1)]);
    assertScopedHydration(pairIds);

    const parentRecord = await library.getItemRecord(PARENT);
    try {
      assert.equal(guidN(parentRecord.Id), guidN(PARENT));
      assert.equal(parentRecord.Name, 'Parent');
    } finally { releaseNativeItemLinks(parentRecord); }
    const beforeRejected = { items: await rows('BaseItems'), userData: await rows('UserData') };
    await assert.rejects(library.queryItems({ ParentId: PARENT, Recursive: false, SortBy: ['DatePlayed'] }), {
      status: 400,
      message: "Sort key 'DatePlayed' requires a user, but none was provided.",
    });
    assert.deepEqual({ items: await rows('BaseItems'), userData: await rows('UserData') }, beforeRejected,
      'a rejected userless DatePlayed query preserves the complete persisted state');
    const pair = await library.queryItems({ Ids: [itemId(0), itemId(itemCount - 1)], SortBy: ['DatePlayed'] });
    assert.deepEqual(pair.Items.map(item => guidN(item.Id)).sort(), [guidN(itemId(0)), guidN(itemId(itemCount - 1))].sort());
    const batch = await library.queryItems({ Ids: itemIds, SortBy: ['DatePlayed'] });
    assert.deepEqual(batch.Items.map(item => guidN(item.Id)).sort(), itemIds.map(guidN).sort());

    let firstEvent;
    userData.once('UserDataSaved', event => { firstEvent = event; });
    await userData.setFavorite(USER, CHILD, true);
    assert.deepEqual(firstEvent!.ChangeReferences.map((reference: { id: unknown }) => guidN(reference.id)), [guidN(CHILD), guidN(PARENT)],
      'the parent is selected when the event is raised without an owner');
    await database.insert('BaseItems', folder(LATE_OWNER, 'Late owner'));
    await database.update('BaseItems', { Id: CHILD }, { OwnerId: LATE_OWNER });
    assert.deepEqual(firstEvent!.ChangeReferences.map((reference: { id: unknown }) => guidN(reference.id)), [guidN(CHILD), guidN(PARENT)],
      'a later owner cannot replace the captured event-time parent');
    assert.deepEqual((await userData.getMany(USER, firstEvent!.ChangeReferences)).map(dto => dto.ItemId), [guidN(CHILD), guidN(PARENT)]);

    let secondEvent;
    userData.once('UserDataSaved', event => { secondEvent = event; });
    await userData.setFavorite(USER, CHILD, false);
    assert.deepEqual(secondEvent!.ChangeReferences.map((reference: { id: unknown }) => guidN(reference.id)), [guidN(CHILD), guidN(LATE_OWNER)]);
    await database.update('BaseItems', { Id: CHILD }, { OwnerId: null });
    await database.delete('BaseItems', { Id: LATE_OWNER });
    await database.delete('BaseItems', { Id: CHILD });
    assert.deepEqual((await userData.getMany(USER, secondEvent!.ChangeReferences)).map(dto => dto.ItemId), [guidN(CHILD), guidN(LATE_OWNER)],
      'deleted items still project from the objects captured when the event was raised');

    await database.insert('BaseItems', { ...folder(LINK_TARGET, 'Linked target'), PresentationUniqueKey: 'shared-linked-folder' });
    await database.insert('BaseItems', { ...folder(LINK_SIBLING, 'Linked sibling'), PresentationUniqueKey: 'shared-linked-folder' });
    await database.insert('BaseItems', { ...movie(LINK_TARGET_CHILD, 'Linked target child'), ParentId: LINK_TARGET, TopParentId: LINK_TARGET, IsVirtualItem: false });
    await database.insert('BaseItems', { ...movie(LINK_SIBLING_CHILD, 'Linked sibling child'), ParentId: LINK_SIBLING, TopParentId: LINK_SIBLING, IsVirtualItem: false });
    await database.insert('LinkedChildren', { ...fixtureRow(tableDefinition('LinkedChildren')),
      ParentId: LINK_TARGET, ChildId: LINK_TARGET_CHILD, ChildType: 0, SortOrder: 0 });
    await database.insert('UserData', { ...fixtureRow(tableDefinition('UserData')),
      ItemId: LINK_TARGET_CHILD, UserId: USER, CustomDataKey: LINK_TARGET_CHILD.toLowerCase(),
      AudioStreamIndex: null, SubtitleStreamIndex: null, IsFavorite: false, LastPlayedDate: null,
      Likes: null, PlaybackPositionTicks: 0n, PlayCount: 1, Played: true, Rating: null, RetentionDate: null });
    const [linkedFolder] = await userData.getMany(USER, [{ id: LINK_TARGET }]);
    assert.equal(linkedFolder.Played, true);
    assert.equal(linkedFolder.UnplayedItemCount, 0);
    assert.equal(linkedFolder.PlayedPercentage, 100,
      'a linked folder does not merge user data from presentation-key siblings');
  } finally {
    await closeMetadataFixture({ before: [() => library && closeLibraryNavigation(library)], library, linkedChildren, after: [() => store.close(),
      () => spoolRoot && removeMetadataTestRoot(spoolRoot, 'mediamanager-user-data-batch-')] });
  }
});
