import { observationVariants } from '../helpers/observation-variants.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { PostgresWriteLockOptions } from '../../src/database/postgres-write-lock.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import type { UserDataSavedEvent } from '../../src/sessions/user-data-contracts.js';
import { nativeTextBytes } from '../../src/database/native-text.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DomainStore } from '../../src/database/domain-store.js';
import { tableDefinition } from '../../src/database/model.js';
import { fixtureRow } from '../database/fixtures.ts';
import { UserDataService, hydrateItem, guidN, sameGuid, userDataKeys, readUserData, saveUserData, itemVersions, applyVersionUserData, userDataDto } from '../../src/sessions/user-data.js';
import { SessionService } from '../../src/sessions/service.js';
import { buildPluginCapabilities, type PluginCapabilities, type PluginUserDataCapability } from '../../src/plugins/plugin-context.js';
import { fixturePackage, pluginFixture } from '../plugins/fixture.ts';
import { stringifyNativeJson } from '../../src/core/json.js';
import reference from './fixtures/http-reference.json' with { type: 'json' };
import { nativeGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';

const USER = 'AAAAAAAA-1111-1111-1111-111111111111';
const SECOND = 'BBBBBBBB-1111-1111-1111-111111111111';
const ITEM = '22222222-2222-2222-2222-222222222222';
const ALTERNATE = '33333333-3333-3333-3333-333333333333';
const LATER_ALTERNATE = '44444444-4444-4444-4444-444444444444';
const clock = () => new Date('2026-09-26T14:00:00.123Z');
async function seed(db: PostgresDatabase) {
  for (const [Id, InternalId] of [[USER, 1n], [SECOND, 2n]] satisfies [unknown, unknown][]) await db.insert('Users', { ...fixtureRow(tableDefinition('Users')), Id, InternalId, Username: Id, NormalizedUsername: Id, RowVersion: 0n, LastActivityDate: null, RememberAudioSelections: true, RememberSubtitleSelections: true });
  for (const [Id, Name] of [[ITEM, 'Primary'], [ALTERNATE, 'Alternate']] as const) await db.insert('BaseItems', {
    ...fixtureRow(tableDefinition('BaseItems')), Id, Name, CleanName: Name.toLowerCase(), SortName: Name.toLowerCase(),
    ForcedSortName: null, Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Data: '{}', ParentId: null, OwnerId: null,
    ChannelId: null, ExternalId: null, PrimaryVersionId: null, ExtraType: null, IsFolder: false, RunTimeTicks: 72000000000n
  });
}
async function services(db: PostgresDatabase, sessionClock = clock) {
  const store = new DomainStore<PostgresDatabase>(db);
  await store.transaction(seed);
  const administrators = new Map<string, boolean>([[guidN(USER), true], [guidN(SECOND), false]] satisfies [unknown, unknown][]);
  const getUser = (id: unknown) => store.run(async db => {
    const user = (await db.rows('Users')).find(row => sameGuid(row.Id, id));
    return user ? { ...user, Policy: { IsAdministrator: administrators.get(guidN(user.Id)) ?? false,
      EnableAllDevices: true, EnableSharedDeviceControl: true } } : null;
  });
  const users = Object.assign(new EventEmitter(), { getUser, async setAdministrator(id: unknown, value: boolean) {
    administrators.set(guidN(id), value);
    users.emit('UserUpdated', await getUser(id));
  } });
  const library = {
    getItemRecord: (id: string) => store.run(async (db) => { const row = (await db.rows('BaseItems')).find((row) => sameGuid(row.Id, id)); return row ? hydrateItem(db, row) : null; }),
    getItemDto: async (item: import('../../src/sessions/user-data-contracts.js').UserDataItem) => ({ Id: guidN(item.Id), Name: item.Name, RunTimeTicks: item.RunTimeTicks }),
  };
  const userData = new UserDataService({ store, library: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof UserDataService>[0]>["library"]>>(library), users, clock });
  const sessions = new SessionService({ store, library: testDouble<import('../../src/sessions/session-contracts.js').SessionLibrary>(library), users, userData, serverId: 'server', clock: sessionClock, automaticProgress: false });
  return { store, users, library, userData, sessions };
}

test('session lists follow the latest activity and a delayed disconnect preserves a replacement session', async t => {
  const db = await createPostgresTestDatabase(t, 'session_reconnect_order');
  let now = clock();
  const { sessions, users } = await services(db, () => now);
  try {
    const auth = { Client: 'App', DeviceId: 'desktop', Version: '1', User: await users.getUser(USER) };
    const first = await sessions.logActivity(auth);
    const detachOld = sessions.attachController(first.Id, testDouble<import('../../src/sessions/session-contracts.js').SessionController>({ isActive: () => false }));
    now = new Date(now.valueOf() + 1000);
    const second = await sessions.logActivity({ ...auth, DeviceId: 'tablet' });
    const ids = async () => (await sessions.getSessions(auth)).map(session => session.Id);
    assert.deepEqual(await ids(), [second.Id, first.Id]);
    now = new Date(now.valueOf() + 1000);
    await sessions.logActivity(auth);
    assert.deepEqual(await ids(), [first.Id, second.Id]);

    const ended: string[] = [];
    sessions.on('SessionEnded', event => ended.push(event.SessionInfo.Id));
    await sessions.endSession(first.Id);
    const replacement = await sessions.logActivity(auth);
    assert.equal(replacement.Id, first.Id);
    sessions.attachController(replacement.Id, testDouble<import('../../src/sessions/session-contracts.js').SessionController>({ isActive: () => true }));
    await detachOld();
    assert.equal(sessions.getSession(replacement.Id).IsActive, true);
    assert.deepEqual(ended, [first.Id]);
  } finally {
    await sessions.close();
    await db.close();
  }
});

test('idle session pruning finishes the batch when activity logging fails and preserves connected or recently active devices', async t => {
  const db = await createPostgresTestDatabase(t, 'session_idle_prune');
  let now = clock();
  const { sessions, users } = await services(db, () => now);
  t.after(() => sessions.close());
  const auth = { Client: 'App', Version: '1', User: await users.getUser(USER) };
  const connect = (DeviceId: string) => sessions.logActivity({ ...auth, DeviceId });
  const first = await connect('first'), second = await connect('second');
  const keySession = await sessions.logActivity({ Client: 'API', Version: '1', DeviceId: 'service', IsApiKey: true });
  const connected = await connect('connected');
  sessions.attachController(connected.Id, testDouble<import('../../src/sessions/session-contracts.js').SessionController>({ isActive: () => true }));
  const errors = [new Error('first activity write failed'), new Error('second activity write failed')];
  const ended: string[] = [];
  sessions.activities = { async playbackEvent() {}, async sessionEvent(event, session) {
    if (event === 'SessionEnded') {
      ended.push(session.Id);
      if (ended.length <= errors.length) throw errors[ended.length - 1];
    }
  } };
  now = new Date(now.valueOf() + sessions.httpSessionIdleTimeoutMs);
  await sessions.pruneIdleSessions();
  assert.deepEqual(ended, []);
  const recent = await connect('recent');
  now = new Date(now.valueOf() + 1);
  await assert.rejects(sessions.pruneIdleSessions(), failure => {
    assert.deepEqual(failureProperty(failure, 'errors'), errors);
    assert.equal(failureProperty(failure, 'cause'), errors[0]);
    return true;
  });
  assert.deepEqual(ended, [first.Id, second.Id, keySession.Id]);
  assert.equal(sessions.countUserSessions(USER), 2);
  for (const id of ended) assert.throws(() => sessions.getSession(id));
  assert.equal(sessions.getSession(connected.Id).DeviceId, 'connected');
  assert.equal(sessions.getSession(recent.Id).DeviceId, 'recent');
  await sessions.pruneIdleSessions();
  assert.equal(ended.length, 3);
});

test('ending sessions by device, token or user completes every matching session despite an activity error', async t => {
  for (const scope of ['device', 'token', 'user'] as const) await t.test(scope, async t => {
    const db = await createPostgresTestDatabase(t, 'session_batch_' + scope);
    const { sessions, users, store } = await services(db);
    t.after(() => sessions.close());
    await store.transaction(database => database.update('Users', { Id: USER }, { MaxActiveSessions: 2 }));
    const auth = { Client: 'App', Version: '1', DeviceId: 'target', User: await users.getUser(USER), Token: 'target-token' };
    const first = await sessions.logActivity(auth);
    const second = await sessions.logActivity({ ...auth, Client: 'AppTwo' });
    const other = await sessions.logActivity({ ...auth, User: await users.getUser(SECOND), DeviceId: 'other', Token: 'other-token' });
    await sessions.addUser(other.Id, USER);
    const problem = new Error('one activity write failed');
    const ended: string[] = [];
    sessions.activities = { async playbackEvent() {}, async sessionEvent(event, session) {
      if (event === 'SessionEnded') {
        ended.push(session.Id);
        if (session.Id === first.Id) throw problem;
      }
    } };
    const initialActions = { device: () => sessions.endByDevice('TARGET', USER),
      token: () => sessions.endByToken('target-token'), user: () => sessions.endByUser(USER) };
    const actions: typeof initialActions & { [key: string]: () => unknown } = initialActions;
    await assert.rejects(actions[scope](), (error: unknown) => error === problem);
    assert.deepEqual(ended, [first.Id, second.Id]);
    assert.equal(sessions.countUserSessions(USER), 0);
    assert.equal(sessions.getSession(other.Id).AdditionalUsers.length, scope === 'user' ? 0 : 1);
  });
});

test('playback resets both saved indices for a reported disabled selection after the progress event', async t => {
  const db = await createPostgresTestDatabase(t, 'session_selection_reset');
  const { sessions, store, library, userData } = await services(db);
  try {
    const item = await library.getItemRecord(ITEM), other = await library.getItemRecord(ALTERNATE);
    assert.ok(item && other);
    const selected = { AudioStreamIndex: 2, SubtitleStreamIndex: -1 };
    const remembered = { RememberAudioSelections: true, RememberSubtitleSelections: true };
    const read = (userId: string, itemId: string) => store.run(async connection =>
      (await connection.rows('UserData', { where: { UserId: userId, ItemId: itemId } }))
        .map(row => [row.AudioStreamIndex, row.SubtitleStreamIndex, row.PlaybackPositionTicks]));
    await userData.playback({ Id: SECOND, ...remembered }, item, 'progress', selected);
    await userData.playback({ Id: USER, ...remembered }, other, 'progress', selected);
    const events: UserDataSavedEvent[] = [];
    userData.on('UserDataSaved', event => events.push(event));
    for (const disableAudio of [true, false]) {
      const viewer = { Id: USER, Configuration: { RememberAudioSelections: !disableAudio, RememberSubtitleSelections: disableAudio } };
      const expected = disableAudio ? [null, -1] : [2, null];
      await userData.playback(viewer, item, 'progress', disableAudio ? { SubtitleStreamIndex: -1 } : { AudioStreamIndex: 2 });
      assert.deepEqual(await read(USER, ITEM), [[...expected, disableAudio ? 0n : 36000000000n]]);
      events.length = 0;
      await userData.playback(viewer, item, 'progress', { ...selected, PositionTicks: 36000000000n });
      assert.equal(events.length, 1);
      assert.equal(events[0].SaveReason, 'PlaybackProgress');
      assert.deepEqual([events[0].UserData.AudioStreamIndex, events[0].UserData.SubtitleStreamIndex], expected);
      assert.deepEqual(await read(USER, ITEM), [[null, null, 36000000000n]]);
      assert.deepEqual(item.UserData?.filter(row => sameGuid(row.UserId, USER))
        .map(row => [row.AudioStreamIndex, row.SubtitleStreamIndex]), [[null, null]]);
      assert.deepEqual(await read(SECOND, ITEM), [[2, -1, 0n]]);
      assert.deepEqual(await read(USER, ALTERNATE), [[2, -1, 0n]]);
    }
  } finally { await sessions.close(); await db.close(); }
});

test('a replaced importer rolls back pending history before its successor can write', { timeout: 60000 }, async t => {
  const db = await createPostgresTestDatabase(t, 'plugin_history_retirement');
  const { sessions, userData } = await services(db);
  try {
    const active: Array<{ api: PluginUserDataCapability; signal: AbortSignal }> = [], cleanup: PluginCapabilities[] = [];
    const fixture = await pluginFixture(t, { options: { fixture: {
      ready: (api: PluginUserDataCapability, signal: AbortSignal) => active.push({ api, signal }),
      cleanup: (services: PluginCapabilities) => cleanup.push(services),
    } } });
    const directory = await fixturePackage(fixture.root);
    await writeFile(path.join(directory, 'index.js'), [
      'export function activate(context) { context.onReady(api => context.options.ready(api.userData, context.signal)); }',
      'export function clearCache(context, api) { context.options.cleanup(api); }',
    ].join('\n'));
    await fixture.host.connect({ userData });
    await fixture.host.install(directory);
    const movie = { Id: ITEM, Type: 'Movie' };
    const saved: number[] = [];
    userData.on('UserDataSaved', event => saved.push(event.UserData.PlayCount));
    await active[0].api.mutate(USER, movie, draft => { draft.PlayCount = 3; }, 'Import');
    for (const phase of ['callback', 'write']) {
      const { api, signal } = active.at(-1)!;
      const { mutate, userExists, readTransient } = api;
      const pending = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
      const stopped = Promise.withResolvers<void>();
      signal.addEventListener('abort', () => stopped.resolve(), { once: true });
      const hold = () => { pending.resolve(); return finish.promise; };
      const original = userData.mutate.bind(userData);
      // Run the real SQL transaction, including an abort after the plugin's
      // callback has already returned and before the service writes its rows.
      if (phase === 'write') userData.mutate = (id, item, change, reason, current) =>
        original(id, item, async (data, database) => {
          const result = await change(data, database);
          await hold();
          return result;
        }, reason, current);
      const rejected = assert.rejects(mutate(USER, movie, async draft => {
        draft.PlayCount = 20;
        if (phase === 'callback') await hold();
      }, 'Import'), { name: 'AbortError' });
      let replacing: Promise<unknown> | undefined;
      try {
        await pending.promise;
        replacing = fixture.host.clearCache('fixture');
        await stopped.promise;
        assert.equal(active.at(-1)!.api, api);
        await assert.rejects(userExists!(USER), { name: 'AbortError' });
        await assert.rejects(readTransient(USER, movie), { name: 'AbortError' });
        await assert.rejects(mutate(USER, movie, () => assert.fail('Retired importer called'), 'Import'), { name: 'AbortError' });
      } finally {
        finish.resolve();
        await Promise.all([replacing, rejected]);
        userData.mutate = original;
      }
      assert.equal('userData' in cleanup.at(-1)!, false);
      const next = active.at(-1)!.api;
      assert.notEqual(next, api);
      assert.equal(await next.userExists!(USER), true);
      assert.equal((await next.readTransient(USER, movie)).PlayCount, 3);
      assert.deepEqual(saved, [3]);
    }
    const final = active.at(-1)!.api;
    await final.mutate(USER, movie, draft => { draft.PlayCount++; }, 'Import');
    await fixture.host.uninstall('fixture');
    await assert.rejects(final.readTransient(USER, movie), { name: 'AbortError' });
    assert.equal((await userData.get(USER, ITEM))!.PlayCount, 4);
    assert.deepEqual(saved, [3, 4]);
  } finally { await sessions.close(); await db.close(); }
});

test('plugin imports expose only playback history and keep the writer and other accounts private', async t => {
  const db = await createPostgresTestDatabase(t, 'plugin_history');
  const { sessions, library, userData } = await services(db);
  try {
    const item = await library.getItemRecord(ITEM);
    assert.ok(item);
    const api = buildPluginCapabilities({ userData }).userData!;
    const seed = Object.freeze({ Id: ITEM, Type: item.Type });
    await userData.setFavorite(USER, ITEM, true);
    await userData.playback({ Id: SECOND }, item, 'progress', { PositionTicks: 36000000000n });
    const second = await userData.readTransient(SECOND, item);
    const first = await api.readTransient(USER, seed);
    assert.deepEqual(Object.keys(first).sort(), ['LastPlayedDate', 'PlayCount', 'Played']);
    const events: UserDataSavedEvent[] = [];
    userData.on('UserDataSaved', event => events.push(event));
    const result = await api.mutate(USER, seed, async function (draft) {
      assert.equal(arguments.length, 1);
      assert.deepEqual(draft, first);
      await Promise.resolve();
      Object.assign(draft, { PlayCount: 7, Played: true, IsFavorite: false, PlaybackPositionTicks: 200n });
    }, 'Import');
    assert.equal(result, undefined);
    assert.equal(events.length, 1);
    assert.equal(events[0].SaveReason, 'Import');
    assert.equal(events[0].UserData.PlayCount, 7);
    assert.equal(events[0].UserData.IsFavorite, true);
    assert.equal(events[0].UserData.PlaybackPositionTicks, 0n);
    assert.equal(Object.hasOwn(seed, 'UserData'), false);
    assert.deepEqual(await userData.readTransient(SECOND, item), second);
    await assert.rejects(api.mutate(USER, seed, draft => { draft.PlayCount = Number.NaN; }, 'Import'), /Invalid imported/);
    await assert.rejects(api.mutate(USER, seed, () => { throw new Error('Rejected draft'); }, 'Import'), /Rejected draft/);
    assert.equal(events.length, 1);
    assert.deepEqual(await api.readTransient(USER, seed), { ...first, Played: true, PlayCount: 7 });
  } finally { await sessions.close(); await db.close(); }
});

test('postgres: concurrent persisted playback, key preference, alternate propagation and events', async t => {
    const db = await createPostgresTestDatabase(t, 'sessions_playback');
    let sessions;
    try {
      const context = await services(db); ({ sessions } = context);
      const { store, userData, users } = context;
      const events: UserDataSavedEvent[] = [];
      userData.on('UserDataSaved', (event) => events.push(event));
      const auth = { Client: 'CoreFlow', Device: 'IsolatedTest', DeviceId: 'device', Version: '1', User: await users.getUser(USER) };
      const session = await sessions.logActivity(auth, { remoteEndPoint: '127.0.0.1' });
      await sessions.playbackStart(session.Id, { ItemId: ITEM, PositionTicks: 0n, PlayMethod: 'DirectPlay' });
      await Promise.all([userData.setFavorite(USER, ITEM, true), sessions.playbackProgress(session.Id, { ItemId: ITEM, PositionTicks: 36000000000n, AudioStreamIndex: 2, SubtitleStreamIndex: -1 })]);
      let dto = await userData.get(guidN(USER), guidN(ITEM));
      assert.equal(dto!.IsFavorite, true); assert.equal(dto!.PlayCount, 1); assert.equal(dto!.PlaybackPositionTicks, 36000000000n); assert.equal(dto!.PlayedPercentage, 50);
      await sessions.advanceProgress(session.Id);
      assert.equal(sessions.getSession(session.Id).PlayState.PositionTicks, 36010000000n);
      assert.equal((await userData.get(USER, ITEM))!.PlaybackPositionTicks, 36000000000n, 'automated updates must not write progress');
      await sessions.playbackStopped(session.Id, { ItemId: ITEM, PositionTicks: 68400000000n, Failed: true });
      assert.equal((await userData.get(USER, ITEM))!.PlaybackPositionTicks, 36000000000n);
      await sessions.playbackStopped(session.Id, { ItemId: ITEM, PositionTicks: 68400000000n });
      dto = await userData.get(USER, ITEM);
      assert.equal(dto!.Played, true); assert.equal(dto!.PlaybackPositionTicks, 0n); assert.equal(dto!.PlayCount, 1);
      // Native UserDataManager emits after each transaction commits. The two
      // operations launched with Promise.all have no cross-request start order.
      assert.equal(events[0].SaveReason, 'PlaybackStart');
      assert.equal(events.at(-1)!.SaveReason, 'PlaybackFinished');
      assert.deepEqual(events.slice(1, -1).map(event => event.SaveReason).sort(), ['PlaybackProgress', 'UpdateUserRating']);
      assert.equal(events.find(event => event.SaveReason === 'UpdateUserRating')!.UserData.IsFavorite, true);
      assert.equal(events.find(event => event.SaveReason === 'PlaybackProgress')!.UserData.PlaybackPositionTicks, 36000000000n);
      await store.transaction(async (db) => {
        await db.insert('BaseItemProviders', { ItemId: ITEM, ProviderId: 'Tmdb', ProviderValue: '900' });
        await db.insert('LinkedChildren', { ParentId: ITEM, SortOrder: 0, ChildId: ALTERNATE, ChildType: 3 });
        await db.update('BaseItems', { Id: ALTERNATE }, { PrimaryVersionId: ITEM });
      });
      await userData.update(USER, ITEM, { PlaybackPositionTicks: 9007199254740993n });
      assert.equal(events.at(-1)!.SaveReason, 'UpdateUserData');
      assert.equal((await userData.get(USER, ITEM))!.PlaybackPositionTicks, 9007199254740993n);
      assert.equal((await userData.get(USER, ITEM))!.Key, '900');
      dto = await userData.update(USER, ITEM, { Likes: true });
      assert.equal(dto!.Rating, 10); assert.equal(dto!.Likes, true);
      dto = await userData.update(USER, ITEM, { Likes: true, Rating: 2 });
      assert.equal(dto!.Rating, 2); assert.equal(dto!.Likes, false, 'the explicit rating is applied after Likes');
      let ratingRows = await store.run(db => db.rows('UserData', { where: { UserId: USER, ItemId: ITEM } }));
      assert.equal(ratingRows.every(row => row.Rating === 2 && row.Likes === false), true, 'the derived Likes column is normalized on save');
      await store.transaction(async db => {
        for (const row of await db.rows('UserData', { where: { UserId: USER, ItemId: ITEM } })) {
          await db.update('UserData', { UserId: row.UserId, ItemId: row.ItemId, CustomDataKey: row.CustomDataKey }, { Likes: true });
        }
      });
      assert.equal((await userData.get(USER, ITEM))!.Likes, false, 'Rating remains authoritative when a persisted Likes column has drifted');
      dto = await userData.update(USER, ITEM, { Rating: 6.499 });
      assert.equal(dto!.Likes, false);
      dto = await userData.update(USER, ITEM, { Rating: 6.5 });
      assert.equal(dto!.Likes, true);
      await assert.rejects(userData.update(USER, ITEM, { Rating: 10.01 }), { status: 400 });
      dto = await userData.setLikes(USER, ITEM, true);
      assert.equal(dto!.Rating, 10); assert.equal(dto!.Likes, true);
      dto = await userData.setLikes(USER, ITEM, false);
      assert.equal(dto!.Rating, 1); assert.equal(dto!.Likes, false);
      dto = await userData.setLikes(USER, ITEM, null);
      assert.equal(dto!.Rating, null); assert.equal(dto!.Likes, null);
      await store.transaction(async (db) => { const item = await context.library.getItemRecord(ITEM); await saveUserData(db, USER, item!, { ...(await readUserData(db, USER, item!)), AudioStreamIndex: 5 }); });
      await userData.setPlayed(USER, ITEM, false);
      assert.equal((await userData.get(USER, ALTERNATE))!.Played, false);
      await sessions.playbackStart(session.Id, { ItemId: ITEM, MediaSourceId: guidN(ALTERNATE) });
      await sessions.playbackStopped(session.Id, { ItemId: ITEM, MediaSourceId: guidN(ALTERNATE), PositionTicks: 70000000000n });
      assert.equal((await userData.get(USER, ALTERNATE))!.PlayCount, 1);
      assert.equal((await userData.get(USER, ITEM))!.Played, true);
      assert.equal((await userData.get(USER, ITEM))!.PlayCount, 0, 'propagating completed alternate must preserve primary play count');
      await assert.rejects(sessions.playbackStopped(session.Id, { ItemId: ITEM, PositionTicks: -1n }), { status: 400 });
      const persisted = await store.run((db) => db.rows('UserData', { where: { UserId: USER } }));
      assert.equal(persisted.length, 3);
      assert.equal(persisted.filter((row) => row.ItemId === ITEM).every((row) => row.Played), true);
      assert.equal(persisted.every(row => row.Likes === null && row.Rating === null), true);
      assert.equal((await store.run((db) => db.rows('Users', { where: { Id: USER } })))[0].LastActivityDate, '2026-09-26 14:00:00.123');
    } finally {
      await sessions?.close();
      await db.close();
    }
  });

test('postgres: a later version user-data SQL failure preserves the committed save prefix', async t => {
  const db = await createPostgresTestDatabase(t, 'sessions_played_prefix');
  let sessions;
  try {
    const context = await services(db); ({ sessions } = context);
    const { store, userData } = context;
    await store.transaction(async database => {
      await database.insert('BaseItems', {
        ...fixtureRow(tableDefinition('BaseItems')), Id: LATER_ALTERNATE, Name: 'Later alternate',
        CleanName: 'later alternate', SortName: 'later alternate', ForcedSortName: null,
        Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Data: '{}', ParentId: null,
        OwnerId: null, ChannelId: null, ExternalId: null, PrimaryVersionId: ITEM,
        ExtraType: null, IsFolder: false, RunTimeTicks: 72000000000n,
      });
      await database.update('BaseItems', { Id: ALTERNATE }, { PrimaryVersionId: ITEM });
      await database.insert('LinkedChildren', { ParentId: ITEM, SortOrder: 0, ChildId: ALTERNATE, ChildType: 3 });
      await database.insert('LinkedChildren', { ParentId: ITEM, SortOrder: 1, ChildId: LATER_ALTERNATE, ChildType: 3 });
    });
    await db.client.query(`CREATE FUNCTION "${db.schemaName}".test_later_userdata_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."ItemId" = decode('${nativeTextBytes(LATER_ALTERNATE).toString('hex')}', 'hex') THEN
          RAISE EXCEPTION 'Injected later version user-data failure';
        END IF;
        RETURN NEW;
      END $$`);
    await db.client.query(`CREATE TRIGGER test_later_userdata_failure BEFORE INSERT OR UPDATE ON "UserData"
      FOR EACH ROW EXECUTE FUNCTION "${db.schemaName}".test_later_userdata_failure()`);
    const events: string[] = [];
    userData.on('UserDataSaved', event => events.push(event.Item.Id));

    await assert.rejects(userData.setPlayed(USER, ITEM, true), /Injected later version user-data failure/u);

    const rows = await db.rows('UserData', { where: { UserId: USER } });
    assert.deepEqual([...new Set(rows.map(row => row.ItemId))], [ITEM, ALTERNATE]);
    assert.equal(rows.filter(row => row.ItemId === ITEM).every(row => row.Played), true);
    assert.equal(rows.filter(row => row.ItemId === ALTERNATE).every(row => row.Played), true);
    assert.deepEqual(events, [ITEM, ALTERNATE]);
  } finally {
    await sessions?.close();
    await db.client.query('DROP TRIGGER IF EXISTS test_later_userdata_failure ON "UserData"');
    await db.client.query(`DROP FUNCTION IF EXISTS "${db.schemaName}".test_later_userdata_failure()`);
    await db.close();
  }
});

test('user data publishes its committed item cache inside the writer boundary and emits afterward', async t => {
  const db = await createPostgresTestDatabase(t, 'sessions_cache');
  const baseStore = new DomainStore<PostgresDatabase>(db);
  try {
    await baseStore.transaction(seed);
    const item = await baseStore.run(async database => hydrateItem(database,
      (await database.rows('BaseItems', { where: { Id: ITEM }, limit: 1 }))[0]));
    let writerBoundaryActive = false, publications = 0, cached = item!.UserData;
    Object.defineProperty(item, 'UserData', {
      configurable: true,
      enumerable: true,
      get: () => cached,
      set: value => {
        assert.equal(writerBoundaryActive, true, 'the committed item cache must publish before releasing the writer lock');
        publications++;
        cached = value;
      }
    });
    const store = {
      run: baseStore.run.bind(baseStore),
      transaction: baseStore.transaction.bind(baseStore),
      serializeWrites: <Result>(operation: (arg: PostgresDatabase) => Result | PromiseLike<Result>, options?: PostgresWriteLockOptions) => baseStore.serializeWrites<Result>(async database => {
        writerBoundaryActive = true;
        try { return await operation(database); }
        finally { writerBoundaryActive = false; }
      }, options)
    };
    const userData = new UserDataService({ store,
      users: { getUser: async () => ({ Id: USER }) },
      library: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof UserDataService>[0]>["library"]>>({ getItemRecord: async () => item }), clock });
    let emitted = false;
    userData.once('UserDataSaved', event => {
      assert.equal(writerBoundaryActive, false, 'event observers must not inherit the writer connection scope');
      assert.equal(event.Item, item);
      emitted = true;
    });

    await userData.setFavorite(USER, ITEM, true);

    assert.equal(publications, 1);
    assert.equal(emitted, true);
    assert.equal(cached!.some(row => row.IsFavorite), true);
  } finally { db.close(); }
});

test('session ownership, capability permissions, deterministic identity and device logout', async t => {
  const db = await createPostgresTestDatabase(t, 'sessions_ownership');
  const { sessions, users } = await services(db);
  try {
    const firstAuth = { Client: 'App', Device: 'Device', DeviceId: 'same-device', Version: '1', User: await users.getUser(USER) };
    const secondAuth = { ...firstAuth, User: await users.getUser(SECOND) };
    const first = await sessions.logActivity(firstAuth);
    const second = await sessions.logActivity(secondAuth);
    assert.notEqual(first.Id, second.Id);
    assert.equal((await sessions.logActivity({ ...firstAuth, Version: '2' })).Id, first.Id);
    assert.equal((await sessions.getSessions(secondAuth)).length, 1);
    assert.equal((await sessions.getSessions(firstAuth)).length, 2);
    await assert.rejects(sessions.reportCapabilities(first.Id, { SupportsMediaControl: true }, { controllingSessionId: second.Id }), { status: 403 });
    await assert.rejects(sessions.addUser(second.Id, USER, { controllingSessionId: second.Id }), { status: 403 });
    await sessions.reportCapabilities(first.Id, { SupportsMediaControl: true, PlayableMediaTypes: ['Video'] }, { controllingSessionId: first.Id });
    assert.equal(sessions.getSession(first.Id).SupportsRemoteControl, false, 'capabilities alone do not provide a connected controller');
    assert.equal(sessions.getDeviceCapabilities('same-device').SupportsPersistentIdentifier, true);
    assert.equal(sessions.countUserSessions(USER), 1);
    assert.deepEqual(JSON.parse(stringifyNativeJson(first.PlayState)!), { CanSeek: false, IsPaused: false, IsMuted: false, RepeatMode: 'RepeatNone', PlaybackOrder: 'Default' });
    await sessions.endByDevice('SAME-DEVICE');
    assert.equal((await sessions.getSessions(firstAuth)).length, 0);
  } finally { await sessions.close(); db.close(); }
});

test('controllable session lists drop ended instances and recheck delegated access', async t => {
  const db = await createPostgresTestDatabase(t, 'session_directory_grants');
  const { sessions, users } = await services(db);
  try {
    const auth = { Client: 'App', DeviceId: 'cast-screen', Version: '1', User: await users.getUser(USER) };
    const connect = async () => {
      const session = await sessions.logActivity(auth);
      sessions.attachController(session.Id, { isActive: () => true, supportsMediaControl: true, sendMessage() {} });
      await sessions.reportCapabilities(session.Id, { SupportsMediaControl: true });
      return session.Id;
    };
    const original = await connect();
    const list = async (id: string) => (await sessions.getSessions(auth, { controllableByUserId: id })).map(session => session.Id);
    assert.deepEqual(await list(USER), [original]);
    const read = users.getUser;
    users.getUser = async id => {
      users.getUser = read;
      const current = await read(id);
      await sessions.endSession(original);
      assert.equal(await connect(), original);
      return current;
    };
    try { assert.deepEqual(await list(USER), []); }
    finally { users.getUser = read; }
    assert.deepEqual(await list(USER), [original]);
    assert.deepEqual(await list(SECOND), [original]);
    await users.setAdministrator(USER, false);
    assert.deepEqual(await list(SECOND), []);
    assert.deepEqual(await list(USER), [original]);
  } finally { await sessions.close(); db.close(); }
});

test('deleting a previously uncached viewer revokes a pending attachment', async t => {
  const db = await createPostgresTestDatabase(t, 'session_deleted_viewer');
  const { sessions, users } = await services(db);
  try {
    const auth = { Client: 'App', DeviceId: 'living-room', Version: '1', User: await users.getUser(USER) };
    const { Id } = await sessions.logActivity(auth);
    const lookup = users.getUser;
    let removed = false;
    users.getUser = async id => {
      const current = await lookup(id);
      if (sameGuid(id, SECOND)) {
        users.getUser = lookup;
        await db.deleteWhere('Users', { Id: SECOND });
        users.emit('UserDeleted', current);
        removed = true;
      }
      return current;
    };
    try { await assert.rejects(sessions.addUser(Id, SECOND, { controllingSessionId: Id }), { status: 400 }); }
    finally { users.getUser = lookup; }
    assert.equal(removed, true);
    assert.deepEqual(sessions.getSession(Id).AdditionalUsers, []);
    await assert.rejects(sessions.getSessionUserSnapshot(Id, SECOND, { controllingSessionId: Id }), { status: 400 });
  } finally { await sessions.close(); await db.close(); }
});

test('a shared viewer cannot inherit a pending attachment or playback write after rejoining', async t => {
  const db = await createPostgresTestDatabase(t, 'session_shared_playback');
  const { sessions, users, userData } = await services(db);
  try {
    const auth = { Client: 'App', DeviceId: 'living-room', Version: '1', User: await users.getUser(USER) };
    const { Id } = await sessions.logActivity(auth);
    const lookup = users.getUser;
    users.getUser = async id => {
      const current = await lookup(id);
      if (sameGuid(id, SECOND)) {
        users.getUser = lookup;
        await sessions.endSession(Id);
        assert.equal((await sessions.logActivity(auth)).Id, Id);
      }
      return current;
    };
    try { await assert.rejects(sessions.addUser(Id, SECOND, { controllingSessionId: Id }), { status: 404 }); }
    finally { users.getUser = lookup; }
    assert.deepEqual(sessions.getSession(Id).AdditionalUsers, []);
    await sessions.addUser(Id, SECOND, { controllingSessionId: Id });
    const participants: string[][] = [], saved: string[] = [];
    sessions.on('PlaybackStart', event => participants.push(event.Users.map(user => guidN(user.Id))));
    sessions.on('PlaybackProgress', event => participants.push(event.Users.map(user => guidN(user.Id))));
    userData.on('UserDataSaved', event => saved.push(guidN(event.UserId)));
    const mutate = userData.mutate.bind(userData);
    for (const phase of ['start', 'progress'] as const) {
      let replaced = false;
      userData.mutate = (id, item, change, reason, current) => mutate(id, item, async (data, database) => {
        if (!sameGuid(id, SECOND)) return change(data, database);
        // Revoke once before computing a change, then after computing it but
        // before the upsert so the latter must be rolled back.
        const result = phase === 'progress' ? await change(data, database) : undefined;
        await sessions.removeUser(Id, SECOND);
        await sessions.addUser(Id, SECOND);
        replaced = true;
        return phase === 'start' ? change(data, database) : result;
      }, reason, current);
      try {
        if (phase === 'start') await sessions.playbackStart(Id, { ItemId: ITEM, PositionTicks: 0n });
        else await sessions.playbackProgress(Id, { ItemId: ITEM, PositionTicks: 32000000000n });
      } finally { userData.mutate = mutate; }
      assert.equal(replaced, true);
      assert.equal(sessions.getSession(Id).AdditionalUsers.length, 1);
      assert.deepEqual(participants.at(-1), [guidN(USER)]);
      assert.deepEqual(saved, [guidN(USER)]);
      saved.length = 0;
      assert.deepEqual(await db.rows('UserData', { where: { UserId: SECOND } }), []);
    }
    await sessions.playbackProgress(Id, { ItemId: ITEM, PositionTicks: 36000000000n });
    assert.deepEqual(participants[2], [guidN(USER), guidN(SECOND)]);
    assert.equal((await userData.get(SECOND, ITEM))!.PlaybackPositionTicks, 36000000000n);
    users.emit('UserLockedOut', { Id: SECOND, Policy: { IsDisabled: true } });
    assert.deepEqual(sessions.getSession(Id).AdditionalUsers, []);
    await sessions.playbackStopped(Id, { ItemId: ITEM, PositionTicks: 68400000000n });
    assert.equal((await userData.get(USER, ITEM))!.Played, true);
    assert.equal((await userData.get(SECOND, ITEM))!.PlaybackPositionTicks, 36000000000n);
  } finally { await sessions.close(); await db.close(); }
});

test('native provider key order includes named and Unicode entities', async t => {
  const db = await createPostgresTestDatabase(t, 'sessions_keys');
  try {
    assert.deepEqual(await userDataKeys(db, { Id: ITEM, Type: 'Movie', ProviderIds: { Imdb: 'tt1', Tmdb: '2' } }), ['2', 'tt1', ITEM]);
    assert.deepEqual(await userDataKeys(db, { Id: ITEM, Type: 'Movie', ExtraType: 'Trailer', RunTimeTicks: 100n, ProviderIds: { Imdb: 'tt1', Tmdb: '2' } }), ['tt1-trailer-100', '2-trailer-100', ITEM]);
    assert.deepEqual(await userDataKeys(db, { Id: ITEM, Type: 'Person', Name: 'Café', ProviderIds: {} }), ['Person-Cafe', ITEM]);
  } finally { db.close(); }
});

test('user session messages are lazy, include additional-user sessions and share one message id', async t => {
  const db = await createPostgresTestDatabase(t, 'sessions_messages');
  const { sessions, users } = await services(db);
  try {
    const session = async (userId: string, deviceId: string) => sessions.logActivity({ User: await users.getUser(userId), Client: 'Messages', Device: 'Device', DeviceId: deviceId, Version: '1' });
    const primary = await session(USER, 'primary');
    const own = await session(SECOND, 'own');
    const primaryMessages: Array<{ data: unknown;  messageType?: string; messageId?: string; }> = [], ownMessages: Array<{ messageId: string; messageType: string; data: unknown }> = [];
    sessions.attachController(primary.Id, { isActive: () => true, supportsMediaControl: true,
      sendMessage: async (messageType: string, messageId: string, data) => { primaryMessages.push({ messageType, messageId, data }); } });
    sessions.attachController(own.Id, { isActive: () => true, supportsMediaControl: true,
      sendMessage: async (messageType: string, messageId: string, data) => { ownMessages.push({ messageType, messageId, data }); } });

    let payloads = 0;
    await sessions.sendMessageToUserSessions(['CCCCCCCC-1111-1111-1111-111111111111'], 'UserDataChanged', () => { payloads++; return {}; });
    assert.equal(payloads, 0, 'a payload factory is not evaluated without a matching session');

    await sessions.addUser(primary.Id, SECOND);
    await sessions.sendMessageToUserSessions([SECOND], 'UserDataChanged', () => { payloads++; return { UserId: guidN(SECOND) }; });
    assert.equal(payloads, 1);
    assert.equal(primaryMessages.length, 1);
    assert.equal(ownMessages.length, 1);
    assert.equal(primaryMessages[0].messageId, ownMessages[0].messageId);
    assert.match(primaryMessages[0].messageId, /^[0-9a-f]{32}$/);
    assert.deepEqual(primaryMessages[0].data, { UserId: guidN(SECOND) });

    primaryMessages.length = ownMessages.length = 0;
    const later: unknown[] = [];
    const attach = (id: string) => sessions.attachController(id, { isActive: () => true,
      sendMessage: (_type, _id, value) => { later.push(value); } });
    await sessions.sendMessageToUserSessions([SECOND], 'UserDataChanged', async () => {
      await sessions.removeUser(primary.Id, SECOND);
      await sessions.addUser(primary.Id, SECOND);
      attach(own.Id);
      return { UserId: guidN(SECOND) };
    });
    assert.deepEqual(primaryMessages, [], 'a new membership cannot receive a batch for the previous one');
    assert.deepEqual(later, [], 'a controller attached during the read waits for the next update');
    assert.equal(ownMessages.length, 1);
    await sessions.sendMessageToUserSessions([SECOND], 'UserDataChanged', async () => {
      await sessions.endSession(own.Id);
      const replacement = await session(SECOND, 'own');
      assert.equal(replacement.Id, own.Id);
      attach(replacement.Id);
      return { UserId: guidN(SECOND) };
    });
    assert.equal(ownMessages.length, 1, 'a retired session cannot complete an in-flight delivery');
    assert.deepEqual(later, []);
    assert.equal(primaryMessages.length, 1, 'the rejoined user receives subsequent batches');
    await sessions.sendMessageToUserSessions([USER, SECOND], 'UserDataChanged', { UserId: guidN(SECOND) });
    assert.equal(primaryMessages.length, 2, 'overlapping recipients receive one message per session');
    assert.equal(later.length, 1);
  } finally { await sessions.close(); db.close(); }
});

test('admin session messages use current primary or additional-user policy and exclude anonymous sessions', async t => {
  const db = await createPostgresTestDatabase(t, 'sessions_admin_messages');
  const { sessions, users } = await services(db);
  try {
    const connect = async (userId: string | null, deviceId: string) => {
      const session = await sessions.logActivity({ User: userId ? await users.getUser(userId) : null,
        Client: 'AdminMessages', Device: 'Device', DeviceId: deviceId, Version: '1' });
      const messages: Array<{ messageType: string; messageId: string; data: unknown }> = [];
      sessions.attachController(session.Id, { isActive: () => true, supportsMediaControl: true,
        sendMessage: async (messageType: string, messageId: string, data) => { messages.push({ messageType, messageId, data }); } });
      return { session, messages };
    };
    const reader = await connect(SECOND, 'reader');
    const anonymous = await connect(null, 'api-key');

    let payloads = 0;
    await sessions.sendMessageToAdminSessions('RefreshProgress', () => { payloads++; return { ItemId: ITEM }; });
    assert.equal(payloads, 0, 'a payload factory is not evaluated when no connected session contains an administrator');
    assert.equal(reader.messages.length, 0);
    assert.equal(anonymous.messages.length, 0);

    const admin = await connect(USER, 'admin');
    await sessions.addUser(reader.session.Id, USER);
    await sessions.sendMessageToAdminSessions('RefreshProgress', () => {
      payloads++;
      return { ItemId: ITEM, Progress: '25' };
    });

    assert.equal(payloads, 1);
    assert.equal(admin.messages.length, 1);
    assert.equal(reader.messages.length, 1, 'an administrator attached as an additional user targets the session');
    assert.equal(anonymous.messages.length, 0, 'an API-key/anonymous session has no administrator membership');
    assert.equal(admin.messages[0].messageId, reader.messages[0].messageId);
    assert.match(admin.messages[0].messageId, /^[0-9a-f]{32}$/);
    assert.deepEqual(admin.messages[0], {
      messageType: 'RefreshProgress',
      messageId: reader.messages[0].messageId,
      data: { ItemId: ITEM, Progress: '25' }
    });

    admin.messages.length = 0;
    reader.messages.length = 0;
    const stale = await users.getUser(USER);
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const pending = sessions.sendMessageToAdminSessions('RefreshProgress', async () => {
      started.resolve();
      await finish.promise;
      return { ItemId: ITEM, Progress: '45' };
    });
    await started.promise;
    await users.setAdministrator(USER, false);
    await sessions.logActivity({ User: stale, Client: 'AdminMessages', Device: 'Device', DeviceId: 'admin', Version: '1' });
    finish.resolve();
    await pending;
    await sessions.sendMessageToAdminSessions('RefreshProgress', { ItemId: ITEM, Progress: '50' });
    assert.deepEqual(admin.messages, [], 'demotion takes effect without reconnecting the primary session');
    assert.deepEqual(reader.messages, [], 'demotion also removes additional-user administrator targeting');

    await users.setAdministrator(SECOND, true);
    await sessions.sendMessageToAdminSessions('RefreshProgress', { ItemId: ITEM, Progress: '75' });
    assert.deepEqual(admin.messages, [], 'an unrelated demoted session remains excluded');
    assert.equal(reader.messages.length, 1, 'promotion takes effect without reconnecting the primary session');
    assert.deepEqual(fixtureValue(reader, "messages", 0, "data"), { ItemId: ITEM, Progress: '75' });
    await sessions.addUser(admin.session.Id, SECOND);
    await sessions.sendMessageToAdminSessions('RefreshProgress', async () => {
      await sessions.removeUser(admin.session.Id, SECOND);
      await sessions.addUser(admin.session.Id, SECOND);
      return { ItemId: ITEM, Progress: '85' };
    });
    assert.deepEqual(admin.messages, [], 'rejoining cannot recover an administrative payload from the previous membership');
    await sessions.sendMessageToAdminSessions('RefreshProgress', async () => {
      await sessions.removeUser(admin.session.Id, SECOND);
      return { ItemId: ITEM, Progress: '95' };
    });
    assert.deepEqual(admin.messages, [], 'detachment while producing a payload retires the shared grant');
    assert.equal(reader.messages.length, 3);
    await sessions.sendMessageToAdminSessions('RefreshProgress', async () => {
      users.emit('UserLockedOut', { Id: SECOND, Policy: { IsAdministrator: true, IsDisabled: true } });
      return { ItemId: ITEM, Progress: '100' };
    });
    assert.equal(reader.messages.length, 3, 'a lockout withdraws the cached administrator grant before dispatch');
  } finally { await sessions.close(); db.close(); }
});

test('version traversal includes local versions of linked items and preserves native winner ties', async t => {
  const db = await createPostgresTestDatabase(t, 'sessions_versions');
  const { store, sessions, library } = await services(db);
  const local = '44444444-4444-4444-4444-444444444444';
  const linked = '55555555-5555-5555-5555-555555555555';
  try {
    await store.transaction(async db => {
      const template = (await db.rows('BaseItems', { where: { Id: ITEM } }))[0];
      await db.insert('BaseItems', { ...template, Id: local, SortName: 'local', PrimaryVersionId: ALTERNATE });
      await db.insert('BaseItems', { ...template, Id: linked, Name: 'first', CleanName: 'first', SortName: 'first', PrimaryVersionId: ITEM });
      await db.update('BaseItems', { Id: ALTERNATE }, { Name: 'second', CleanName: 'second', SortName: 'second', PrimaryVersionId: ITEM });
      await db.insert('LinkedChildren', { ParentId: ITEM, SortOrder: 0, ChildId: ALTERNATE, ChildType: 3 });
      await db.insert('LinkedChildren', { ParentId: ITEM, SortOrder: 1, ChildId: linked, ChildType: 3 });
      await db.insert('LinkedChildren', { ParentId: ALTERNATE, SortOrder: 0, ChildId: local, ChildType: 2 });
      const primary = await library.getItemRecord(ITEM);
      const alternate = await library.getItemRecord(ALTERNATE);
      assert.deepEqual((await itemVersions(db, primary!)).map(item => item.Id), [ITEM, linked, ALTERNATE, local]);
      assert.deepEqual((await itemVersions(db, alternate!)).map(item => item.Id), [ALTERNATE, ITEM, linked, local]);
      await saveUserData(db, USER, primary!, { ...await readUserData(db, USER, primary!), PlaybackPositionTicks: 40000000000n, LastPlayedDate: '2026-09-26 12:00:00' });
      await saveUserData(db, USER, alternate!, { ...await readUserData(db, USER, alternate!), Played: true, LastPlayedDate: '2026-09-26 12:00:00.0000000' });
      const own = userDataDto(primary!, await readUserData(db, USER, primary!));
      assert.equal((await applyVersionUserData(db, USER, primary!, own)).Played, false, 'equal native times keep the first candidate');
      await saveUserData(db, USER, alternate!, { ...await readUserData(db, USER, alternate!), LastPlayedDate: '2026-09-26 12:00:00.0000001' });
      const completed = await applyVersionUserData(db, USER, primary!, own);
      assert.equal(completed.Played, true);
      assert.equal(completed.PlaybackPositionTicks, 0n);
      assert.equal(completed.LastPlayedDate, '2026-09-26T12:00:00.0000001Z');
    });
  } finally { await sessions.close(); db.close(); }
});

test('actual reference HTTP session and user data response projection', async t => {
  const db = await createPostgresTestDatabase(t, 'sessions_reference');
  const { store, sessions, userData, users } = await services(db);
  try {
    const recorded = (name: string) => structuredClone(reference.cases.find(entry => entry.name === name)!.body);
    const sessionRow = (name: string) => {
      const body = recorded(name);
      assert.ok(Array.isArray(body));
      return body[0];
    };
    const expected = sessionRow('sessions');
    const id = nativeGuid(expected.UserId);
    await store.transaction(db => db.update('Users', { Id: USER }, { Id: id, Username: expected.UserName }));
    sessions.serverId = expected.ServerId;
    const auth = { User: await users.getUser(id), Client: expected.Client, Device: expected.DeviceName, DeviceId: expected.DeviceId, Version: expected.ApplicationVersion };
    const actual = await sessions.logActivity(auth, { remoteEndPoint: expected.RemoteEndPoint });
    expected.LastActivityDate = actual.LastActivityDate;
    assert.deepEqual(JSON.parse(stringifyNativeJson(actual)!), expected, 'only the controlled activity timestamp is normalized');
    const caps = sessionRow('sessions-capabilities');
    await sessions.reportCapabilities(actual.Id, caps.Capabilities, { controllingSessionId: actual.Id });
    caps.LastActivityDate = actual.LastActivityDate;
    assert.deepEqual(JSON.parse(stringifyNativeJson(sessions.getSession(actual.Id))!), caps);
    await userData.setFavorite(id, ITEM, true);
    assert.deepEqual(JSON.parse(stringifyNativeJson(await userData.get(id, ITEM))!), recorded('userdata-favorite'));
    await sessions.playbackStart(actual.Id, { ItemId: ITEM, PositionTicks: 0n });
    await sessions.playbackProgress(actual.Id, { ItemId: ITEM, PositionTicks: 36000000000n });
    const progress = recorded('userdata-progress'); observationVariants(progress).LastPlayedDate = '2026-09-26T14:00:00.123Z';
    assert.deepEqual(JSON.parse(stringifyNativeJson(await userData.get(id, ITEM))!), progress);
    await sessions.playbackStopped(actual.Id, { ItemId: ITEM, PositionTicks: 68400000000n });
    const stopped = recorded('userdata-stopped'); observationVariants(stopped).LastPlayedDate = observationVariants(progress).LastPlayedDate;
    assert.deepEqual(JSON.parse(stringifyNativeJson(await userData.get(id, ITEM))!), stopped);
  } finally { await sessions.close(); db.close(); }
});

test('idle playback persists the actual client check-in instead of automatic progress', async t => {
  const db = await createPostgresTestDatabase(t, 'sessions_idle');
  const { sessions, users, userData } = await services(db);
  try {
    const session = await sessions.logActivity({ User: await users.getUser(USER), Client: 'App', DeviceId: 'idle', Device: 'Device', Version: '1' });
    await sessions.playbackStart(session.Id, { ItemId: ITEM, PositionTicks: 36000000000n });
    await sessions.advanceProgress(session.Id);
    sessions.clock = () => new Date('2026-09-26T14:05:00.124Z');
    await sessions.checkIdlePlayback();
    assert.equal(sessions.getSession(session.Id).NowPlayingItem, null);
    assert.equal((await userData.get(USER, ITEM))!.PlaybackPositionTicks, 36000000000n);
  } finally { await sessions.close(); db.close(); }
});
