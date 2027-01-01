import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DomainStore } from '../../src/database/domain-store.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import { idKey } from '../../src/library/records.js';
import { CrossSourceWatchStore } from '../../src/sessions/cross-source-watch.js';
import { grantPreferences, preferenceStorage, restorePreferences, reviewPreferences,
  sealPreferences } from '../../tools/database/handoff-preferences.ts';
import { createPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';

export const requiredValidationServices = ['postgres'];

test('a local handoff restores only the same users and channels and rejects changed or copied state',
  { skip: !postgresTestConnectionString }, async t => {
  const connection = postgresTestConnectionString!;
  const folder = await mkdtemp(path.join(tmpdir(), 'mm-handoff-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const other = path.join(folder, 'copy');
  await mkdir(other);
  const serverId = randomUUID();
  const installation = async (id: string) => {
    const db = await createPostgresTestDatabase(t, 'preferences');
    await db.writeInstanceBinding({ serverId: id, originIdentityDigest: 'a'.repeat(64) });
    return db;
  };
  const old = await installation(serverId), target = await installation(serverId), wizard = await installation(randomUUID());
  const watch = (db: PostgresDatabase) => new CrossSourceWatchStore(new DomainStore<PostgresDatabase, PostgresDatabase>(db));
  const owner = randomUUID(), removed = randomUUID(), recreated = randomUUID(), station = randomUUID(), replaced = randomUUID();
  const order = 'liveTvChannelOrder:' + idKey(station), disabled = 'liveTvChannelDisabled:' + idKey(station);
  const guide = 'liveTvChannelNoGuide:' + idKey(station), replacedGuide = 'liveTvChannelNoGuide:' + idKey(replaced);
  for (const db of [old, target]) {
    const user = (Id: string, Username: string, InternalId: bigint) => db.insert('Users', postgresTestRow('Users',
      { Id, InternalId, Username, NormalizedUsername: Username.toUpperCase() }));
    await user(owner, db === old ? 'Owner' : 'Renamed', 1n);
    await user(db === old ? removed : recreated, 'Reader', 2n);
    for (const Id of [station, replaced]) {
      await db.insert('BaseItems', postgresTestRow('BaseItems', { Id, Type: 'MediaBrowser.Controller.LiveTv.LiveTvChannel',
        ExternalId: Id === replaced && db === target ? 'new' : Id, Name: 'Channel', Data: '{}' }));
    }
  }
  await old.setState('unrelatedSecret', 'never export');
  await old.setState('liveTvChannelOrder', '1');
  for (const key of [disabled, guide, replacedGuide]) await old.setState(key, 'true');
  await old.setState(order, '7');
  const event = { eventId: 'film', originServerId: 'remote', originProfileId: 'personal', originItemId: 'video',
    domain: 'movie', editionKey: 'director', providerIds: { imdb: 'tt1392190' }, updatedAt: 2000, played: false,
    positionSeconds: 240, durationSeconds: 3600 };
  const favorite = { ...event, eventId: 'like', kind: 'favorite', favorite: true, updatedAt: 3000, providerIds: { tmdb: '76341' } };
  const history = watch(old);
  await history.ingest(owner, [event, favorite], t.signal);
  await history.ingest(removed, [event], t.signal);
  // Cross two cursor pages, including duplicate-event receipts.
  for (let group = 0; group < 3; group++) await history.ingest(owner, Array.from({ length: 95 }, (_, i) =>
    ({ ...event, updatedAt: 100, eventId: 'old-' + group + '-' + i })), t.signal);
  const digest = await sealPreferences(connection, old.schemaName, serverId);
  assert.ok(digest);
  const artwork = 'b'.repeat(64), direction = 'to-emby';
  const seal = { storage: await preferenceStorage(direction, folder, artwork), digest };
  const review = (previous = old.schemaName, data = folder, family = direction) =>
    reviewPreferences(connection, wizard.schemaName, previous, serverId, family, data, artwork);
  assert.equal(await review(), undefined);
  await grantPreferences(wizard, old.schemaName, seal);
  await grantPreferences(wizard, old.schemaName, seal);
  await assert.rejects(review(old.schemaName, other), /changed/);
  await assert.rejects(review(old.schemaName, folder, 'to-jellyfin'), /changed/);
  await assert.rejects(review(target.schemaName), /changed/);
  const plan = await review();
  assert.ok(plan);
  await assert.rejects(restorePreferences(connection, wizard.schemaName, plan), /changed/);
  await assert.rejects(restorePreferences(connection, target.schemaName, { ...plan, serverId: randomUUID() }), /changed/);
  const restore = () => restorePreferences(connection, target.schemaName, plan);
  const restored = watch(target);
  const list = (user: string) => restored.list(user, { offset: 0, limit: 10, providerIds: {} }, t.signal);
  await old.setState(order, '8');
  await assert.rejects(restore(), /changed/);
  assert.deepEqual((await list(owner)).Items, []);
  assert.equal(await target.getState(guide), undefined);
  await old.setState(order, '7');
  await target.setState(order, '13');
  await assert.rejects(restore(), /changed/);
  assert.deepEqual((await list(owner)).Items, []);
  assert.equal(await target.getState(order), '13');
  await target.setState(order, '7');
  await restore();
  await restore();
  assert.equal(await sealPreferences(connection, old.schemaName, serverId), digest);
  for (const key of [order, disabled, guide]) assert.equal(await target.getState(key), await old.getState(key));
  for (const key of [replacedGuide, 'unrelatedSecret', 'liveTvChannelOrder', 'localHandoffPreferences:v1'])
    assert.equal(await target.getState(key), undefined);
  assert.deepEqual((await list(recreated)).Items, []);
  assert.deepEqual((await list(removed)).Items, []);
  const [record] = (await list(owner)).Items;
  assert.equal(record.playback?.positionSeconds, 240);
  assert.equal(record.favorite?.value, true);
  assert.deepEqual(record.providerIds, { imdb: 'tt1392190', tmdb: '76341' });
  assert.deepEqual(await restored.ingest(owner, [event, favorite], t.signal), { Accepted: 2, Inserted: 0 });
  await assert.rejects(restored.ingest(owner, [{ ...event, positionSeconds: 15 }], t.signal), /reused/);
  await old.setState('clientWatch:v1:' + idKey(owner) + ':state:' + '0'.repeat(64), JSON.stringify(record));
  await assert.rejects(sealPreferences(connection, old.schemaName, serverId), /identity mismatch/);
});
