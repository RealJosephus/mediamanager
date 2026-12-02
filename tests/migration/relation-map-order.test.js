import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { withoutPostgresRuntimeIndexes } from '../../src/database/postgres-runtime-schema.js';
import { dropMapOrderStatements, nativeMapOrderReceiptKey, nativeMapOrderVersionKey } from '../../src/database/native-relation-order.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { transferDatabase, exportCurrentSqlite } from '../../src/migration/database-transfer.js';
import { jellyfinCatalog } from '../../src/migration/emby/catalog.js';
import { captureBackupDatabase, restoreBackupDatabase } from '../../src/system/backup-database.js';
import { createPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.js';

export const requiredValidationServices = ['postgres'];

const itemId = '00000000-0000-4000-8000-000000000001';
const ids = ['BBBBBBBB-0000-4000-8000-000000000002', 'AAAAAAAA-0000-4000-8000-000000000003'];
const names = ['Lead', 'Guest'];
const binding = { serverId: itemId.replaceAll('-', ''), originIdentityDigest: 'a'.repeat(64) };
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function seed(t) {
  const source = new SqliteDatabase(':memory:', { create: true });
  t.after(() => source.close());
  source.insert('BaseItems', postgresTestRow('BaseItems', { Id: itemId, Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Name: 'Film' }));
  for (const [index, id] of ids.entries()) {
    source.insert('ItemValues', { ItemValueId: id, Type: 0, Value: names[index], CleanValue: names[index] });
    source.insert('ItemValuesMap', { ItemId: itemId, ItemValueId: id });
    source.insert('Peoples', { Id: id, Name: names[index], PersonType: 'Actor' });
    source.insert('PeopleBaseItemMap', { ItemId: itemId, PeopleId: id, Role: '', ListOrder: 1, SortOrder: 1 });
  }
  return source;
}

function verifyCatalog(database) {
  const item = jellyfinCatalog(database.database, () => {}).rows.get('item/' + itemId);
  assert.deepEqual(item.Artists, names);
  assert.deepEqual(item.People.map(person => person.Name), names);
}

test('exchange preserves artist mapping order and tied cast credits across one-row pages', async t => {
  const source = seed(t), target = new SqliteDatabase(':memory:', { create: true });
  t.after(() => target.close());
  verifyCatalog(source);
  await transferDatabase(source, target, { batchSize: 1 });
  verifyCatalog(target);
});

test('published SQLite retry detects a relation-order-only change', async t => {
  const source = seed(t);
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mm-map-order-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'library.db'), options = { testOnlyAllowSyntheticEnvelope: true };
  await exportCurrentSqlite(source, filename, options);
  const target = new SqliteDatabase(filename);
  try {
    target.database.prepare('DELETE FROM ItemValuesMap WHERE ItemValueId=?').run(ids[0]);
    target.insert('ItemValuesMap', { ItemId: itemId, ItemValueId: ids[0] });
  } finally { target.close(); }
  await assert.rejects(exportCurrentSqlite(source, filename, options), error =>
    error.message === 'Migration target already exists and cannot be resumed'
    && error.cause?.message === 'Existing migration target differs from the current source snapshot');
});

test('legacy PostgreSQL imports and backups reopen and recover map order from the original source', { skip: !postgresTestConnectionString }, async t => {
  const source = seed(t), pg = await createPostgresTestDatabase(t, 'legacy_maps');
  await transferDatabase(source, pg, { instanceBinding: binding, batchSize: 1 });
  const receipt = await pg.readTransferReceipt();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mm-old-map-backup-')), payloads = new Map();
  t.after(() => rm(directory, { recursive: true, force: true }));
  // Capture the original layout and fingerprints as an older release did.
  await pg.transaction(async db => {
    await db.client.query(dropMapOrderStatements(db.schemaName, db.controlSchema).join(';\n'));
    await db.client.query(`DELETE FROM "${db.controlSchema}".state WHERE key = ANY($1::text[])`, [[nativeMapOrderVersionKey, nativeMapOrderReceiptKey]]);
    await db.setState('schemaFingerprint', hash(withoutPostgresRuntimeIndexes(await db.inspectSchema())));
    await db.setState('controlSchemaFingerprint', hash(await db.inspectControlSchema()));
  });
  await pg.transaction(db => captureBackupDatabase(db, async (member, chunks) => {
    const destination = path.join(directory, path.basename(member));
    await pipeline(chunks, createWriteStream(destination));
    payloads.set(member, destination);
  }), { readOnly: true });
  const archive = JSON.parse(await readFile(payloads.get('Database/catalog.json'), 'utf8'));
  const reopened = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema: pg.schemaName });
  t.after(() => reopened.close());
  for (const restore of [false, true]) {
    if (restore) await reopened.transaction(db => restoreBackupDatabase(db, payloads, archive));
    await reopened.preflight();
    assert.equal(await reopened.getState(nativeMapOrderReceiptKey), 'legacy');
    const before = await reopened.relationRowsInInsertionOrder('ItemValuesMap', { limit: 2 });
    assert.deepEqual(before.rows.map(row => row.ItemValueId), [...ids].reverse());
    await transferDatabase(source, reopened, { instanceBinding: binding, batchSize: 1 });
    assert.deepEqual(await reopened.readTransferReceipt(), receipt);
    await transferDatabase(source, reopened, { instanceBinding: binding, batchSize: 1 });
    const sqlite = new SqliteDatabase(':memory:', { create: true });
    try { await transferDatabase(reopened, sqlite, { batchSize: 1 }); verifyCatalog(sqlite); }
    finally { sqlite.close(); }
  }
  source.database.prepare('DELETE FROM ItemValuesMap WHERE ItemValueId=?').run(ids[0]);
  source.insert('ItemValuesMap', { ItemId: itemId, ItemValueId: ids[0] });
  await assert.rejects(transferDatabase(source, reopened, { instanceBinding: binding }), /order differs from the committed transfer receipt/);
});
