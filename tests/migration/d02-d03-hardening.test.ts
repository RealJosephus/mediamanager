
import test from 'node:test';
import { testDouble } from '../helpers/test-double.ts';
import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';
import type { PersistenceDatabase } from '../../src/database/postgres-persistence-query.js';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decodeValue } from '../../src/database/values.js';
import '../../src/database/sqlite-schema.js';
import { buildPostgresItemPageQuery } from '../../src/database/postgres-item-query.js';
import { deletePostgresItemRowsFromPlan, reattachPostgresUserDataRows } from '../../src/database/postgres-persistence-query.js';
import { nativeTextBytes } from '../../src/database/native-text.js';
import { tableDefinition } from '../../src/database/model.js';
import { validateMediaAccessPlan } from '../../src/migration/media-access.js';
import { skipperRows, updateSkipperMarker } from '../../src/migration/intro-skipper.js';
import { embyLibraryMounts } from '../../src/migration/emby/mounts.js';
import { createLockedSqliteSnapshot, redactMessage, runDatabaseCli } from '../../tools/database/cli-common.ts';
import { inspectRemoteAssets } from '../../src/migration/remote-assets.js';
import { StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';

function makeTempDir(t: import('node:test').TestContext, prefix: string) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix)).then(dir => {
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    return dir;
  });
}

test('D02-02 & D02-04: leafVisibility strips BoxSet standalone/lookup flags and date sorts/comparisons normalize timestamps', () => {
  const database = { dialect: 'postgres' as const, schemaName: 'media' };
  const id = (n: unknown) => `e8520000-0000-0000-0000-${String(n).padStart(12, '0')}`;
  const plan = buildPostgresItemPageQuery(database, {
    isplayed: false,
    isunaired: true,
    sortby: ['datecreated', 'premieredate', 'dateplayed'],
    sortorder: ['Descending', 'Ascending', 'Descending'],
  }, {
    userId: id(900),
    resumableMode: 'repository',
    repositoryFolderPlayback: true,
    visibility: {
      itemMode: 'standalone',
      boxSetStandalone: true,
      boxSetRootLookup: 'children',
      boxSetRootFolders: [{ Id: id(10), Path: '/root/A', PhysicalLocations: ['/media/A'] }],
      boxSetPathExpansion: { appDataPath: '/data', metadataPath: '/meta' },
      topParentIds: [id(10)],
      blockedTags: ['nsfw'],
    },
  });
  // Leaf subquery must not inject BoxSet-only gate when checking played leaves.
  assert.doesNotMatch(plan.text, /played_access[\s\S]*boxSetRootLookup/u);
  assert.match(plan.text, /COLLATE "C"/u);
  assert.match(plan.text, /substring\([^)]*PremiereDate/u);
});

test('D02-05: decodeValue rejects mismatched storage classes and invalid integers/blobs/reals', () => {
  const intCol = { name: 'PlayCount', type: 'INTEGER', clrType: 'int', nullable: false };
  const blobCol = { name: 'Data', type: 'BLOB', clrType: 'byte[]', nullable: true };
  const realCol = { name: 'Rating', type: 'REAL', clrType: 'float?', nullable: true };

  assert.equal(decodeValue(intCol, 42n, 'sqlite', 'exchange'), 42);
  assert.throws(() => decodeValue(intCol, '', 'sqlite', 'runtime'), TypeError);
  assert.throws(() => decodeValue(intCol, '  ', 'sqlite', 'runtime'), TypeError);
  assert.throws(() => decodeValue(intCol, '0x10', 'sqlite', 'runtime'), TypeError);
  assert.throws(() => decodeValue(intCol, Buffer.from([1]), 'sqlite', 'runtime'), TypeError);
  assert.throws(() => decodeValue(intCol, '42', 'sqlite', 'exchange'), TypeError);
  assert.equal(decodeValue(intCol, '42', 'postgres', 'runtime'), 42);

  assert.throws(() => decodeValue(blobCol, 'text-not-blob', 'sqlite', 'exchange'), TypeError);
  assert.deepEqual(decodeValue(blobCol, Uint8Array.from([1, 2]), 'sqlite', 'exchange'), Buffer.from([1, 2]));

  assert.throws(() => decodeValue(realCol, '3.14', 'sqlite', 'exchange'), TypeError);
  assert.throws(() => decodeValue(realCol, Number.NaN, 'sqlite', 'exchange'), TypeError);
  assert.equal(decodeValue(realCol, 8.5, 'sqlite', 'exchange'), 8.5);
});

test('D02-06: deletePostgresItemRowsFromPlan preserves primary error and discards non-tx connection on DROP failure', async () => {
  const primary = new Error('delete-body-failed');
  const dropFailure = Object.assign(new Error('drop-failed'), { code: '08006' });
  let discarded = null;
  const database = {
    dialect: 'postgres',
    schemaName: 'media',
    connectionSession: true,
    inTransaction: false,
    discardConnection(err: unknown) { discarded = err; },
    client: {
      async query(sql: { text: unknown }) {
        const text = typeof sql === 'string' ? sql : sql.text;
        if ((text as string).startsWith('CREATE TEMP TABLE')) return { rows: [] };
        if ((text as string).startsWith('CREATE INDEX')) throw primary;
        if ((text as string).startsWith('DROP TABLE')) throw dropFailure;
        return { rows: [] };
      },
    },
  };
  await assert.rejects(
    Reflect.apply(deletePostgresItemRowsFromPlan, undefined, [database, { text: 'SELECT $1::text AS "Key"', values: ['abc'] }, {
      retainedItemId: '00000000-0000-0000-0000-000000000001',
      retentionDate: '2026-10-01 00:00:00',
    }]),
    error => error instanceof AggregateError && error.errors[0] === primary && error.errors[1] === dropFailure,
  );
  assert.equal(discarded, dropFailure);
});

test('D03-01: media-access rejects Unicode-mismatched Windows root/file pairs (ß/ẞ, K/K) consistently', async () => {
  const itemId = '00000000-0000-0000-0000-000000000010';
  const basePlan = (root: string, file: string) => ({
    scope: 'explicit-items',
    items: [{
      itemId,
      identityRoot: root,
      identityPath: file,
      enumeration: { kind: 'native-filesystem', root },
      read: { kind: 'native-local-media-proxy' },
      expected: { bytes: '1', sha256: 'a'.repeat(64), range: { start: '0', end: '0', sha256: 'a'.repeat(64) } },
      sidecars: [],
    }],
  });
  const fakeDb = (file: string) => ({
    async rows(table: unknown) {
      if (table === 'BaseItems') return [{ Id: itemId, Path: file, IsFolder: false, IsVirtualItem: false, MediaType: 'Video', Data: '{}' }];
      return [];
    },
  });
  await assert.rejects(validateMediaAccessPlan(basePlan('C:\\ß', 'C:\\ẞ\\movie.mkv'), fakeDb('C:\\ẞ\\movie.mkv')), TypeError);
  await assert.rejects(validateMediaAccessPlan(basePlan('C:\\K', 'C:\\K\\movie.mkv'), fakeDb('C:\\K\\movie.mkv')), TypeError);
  const valid = await validateMediaAccessPlan(basePlan('C:\\Movies', 'C:\\movies\\film.mkv'), fakeDb('C:\\movies\\film.mkv'));
  assert.equal(valid.declarationValid, true);
});

test('D03-04: intro-skipper disabled filtering and AnalyzedItems cleanup match GUIDs case-insensitively', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE Segments (Id TEXT, ItemId TEXT, Type INTEGER, StartTicks INTEGER, EndTicks INTEGER, State INTEGER, Source INTEGER, ConfigHash TEXT, UpdatedAt TEXT);
    CREATE TABLE DisabledItems (ItemId TEXT);
    CREATE TABLE AnalyzedItems (ItemId TEXT, Type INTEGER);
    INSERT INTO Segments VALUES ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 2, 10000000, 20000000, 0, 1, '', '2026-01-01');
    INSERT INTO DisabledItems VALUES ('AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA');
  `);
  const rows = [...skipperRows(db, 'v2')];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].active, false);
  db.close();

  const main = new DatabaseSync(':memory:');
  main.exec(`
    ATTACH DATABASE ':memory:' AS skipper;
    CREATE TABLE skipper.Segments (Id TEXT, ItemId TEXT, Type INTEGER, StartTicks INTEGER, EndTicks INTEGER, State INTEGER, Source INTEGER, ConfigHash TEXT, UpdatedAt TEXT);
    CREATE TABLE skipper.AnalyzedItems (ItemId TEXT, Type INTEGER);
    CREATE TABLE skipper.DirtyItems (ItemId TEXT);
    INSERT INTO skipper.Segments VALUES ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 1, 10000000, 20000000, 0, 5, '', '2026-01-01');
    INSERT INTO skipper.AnalyzedItems VALUES ('AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA', 1);
  `);
  const ok = updateSkipperMarker(main, 'v2', {
    Id: '11111111-1111-1111-1111-111111111111',
    ItemId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    Type: 4,
    StartTicks: 10000000n,
    EndTicks: 20000000n,
  }, null, () => {});
  assert.equal(ok, true);
  assert.equal(main.prepare('SELECT count(*) AS count FROM skipper.AnalyzedItems').get()!.count, 0);
  main.close();
});

test('D03-06 & D03-09: two-phase SQLite snapshot lock ordering and secret-first libpq redaction', async t => {
  const dir = await makeTempDir(t, 'd03-06-09-');
  const dbPath = path.join(dir, 'main.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1)');
  db.close();

  const order: string[] = [];
  const snapshot = await createLockedSqliteSnapshot(dbPath, {
    whileLocked: async () => { order.push('whileLocked'); },
    backupDatabase: async (_reader, dest) => { order.push('backup'); await fs.writeFile(dest, 'snap'); },
  });
  t.after(() => snapshot.close());
  assert.deepEqual(order, ['whileLocked', 'backup']);

  // Secret-first redaction handles quotes, spaces, and libpq password= syntax
  const secretWithQuote = "p'ss word!";
  assert.equal(
    redactMessage(`Failed connecting with postgresql://u:${secretWithQuote}@host/db password='${secretWithQuote}'`, [secretWithQuote]),
    'Failed connecting with postgresql://[REDACTED] password=[REDACTED]',
  );
  assert.equal(
    redactMessage("libpq host=db password='my secret' sslmode=require"),
    'libpq host=db password=[REDACTED] sslmode=require',
  );

  let stderrText = '';
  const exitCode = await runDatabaseCli({
    argv: ['--postgres-url', 'postgresql://user:superSecret99@localhost:5432/app'],
    usage: 'usage',
    operation() { throw new Error('connect failed for superSecret99 on postgresql://user:superSecret99@localhost:5432/app'); },
    stderr: { write(chunk) { stderrText += chunk; } },
  });
  assert.notEqual(exitCode, 0);
  assert.ok(!stderrText.includes('superSecret99'), stderrText);
});

test('D03-08 & D03-12: remote-assets prefix collision detection and UTF-16 BOM options.xml parsing', async t => {
  const registry = new StorageRegistry();
  t.after(() => registry.close());
  registry.registerType('mem', () => new MemoryStorageAdapter());
  const adapter = await registry.createInstance('mem', 'mem', {});
  await adapter.write!('/a.nfo', Buffer.from('<movie/>'));
  await adapter.write!('/b.nfo', Buffer.from('<movie/>'));
  const vfs = new VirtualFileSystem(registry);
  vfs.mount({ path: '/m', instanceId: 'mem', capabilities: {} });

  await assert.rejects(inspectRemoteAssets({
    vfs,
    assets: [
      { assetId: 'a1', virtualPath: '/m/a.nfo', restorePath: 'dir/sub', kind: 'nfo' },
      { assetId: 'a2', virtualPath: '/m/b.nfo', restorePath: 'dir/sub/child.nfo', kind: 'nfo' },
    ],
  }), /Colliding remote asset restore path/u);

  const embyDir = await makeTempDir(t, 'd03-12-emby-');
  await fs.mkdir(path.join(embyDir, 'data'), { recursive: true });
  await fs.mkdir(path.join(embyDir, 'root', 'default', 'Movies'), { recursive: true });
  const embyDb = new DatabaseSync(path.join(embyDir, 'data', 'library.db'));
  embyDb.exec('CREATE TABLE ItemExtradataTypes (ExtradataTypeId INTEGER PRIMARY KEY, Name TEXT); CREATE TABLE ItemExtradata (ItemId INTEGER, ExtradataTypeId INTEGER, Value TEXT);');
  embyDb.close();
  const xml = '<?xml version="1.0" encoding="utf-16"?><LibraryOptions><PathInfos><MediaPathInfo><Path>/media/utf16-movies</Path></MediaPathInfo></PathInfos></LibraryOptions>';
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);
  await fs.writeFile(path.join(embyDir, 'root', 'default', 'Movies', 'options.xml'), utf16);

  const contract = await embyLibraryMounts(embyDir);
  assert.equal(contract.mounts.length, 1);
  assert.equal(contract.mounts[0].identityRoot, '/media/utf16-movies');
});

test('D02-01: reattachPostgresUserDataRows rolls back savepoint and reconciles deterministically on 23505 conflict', async () => {
  const itemId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const userId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const placeholderId = '00000000-0000-0000-0000-000000000001';
  const encodeRow = (values: { ItemId: string; UserId: string; CustomDataKey: string; LastPlayedDate: string; PlayCount: number; PlaybackPositionTicks: string; Played: boolean;  [key: string]: unknown; }) => Object.fromEntries(tableDefinition('UserData').columns.map(col => {
    const raw = values[col.name] ?? (col.nullable ? null : col.clrType === 'bool' ? false : col.type === 'TEXT' ? '' : 0);
    return [col.name, col.type === 'TEXT' && raw != null ? nativeTextBytes(raw) : raw] as const;
  }));
  const detachedRow = encodeRow({
    ItemId: placeholderId, UserId: userId, CustomDataKey: 'provider-key',
    LastPlayedDate: '2026-09-01 12:00:00', PlayCount: 5, PlaybackPositionTicks: '1000', Played: true,
  });
  const existingRow = encodeRow({
    ItemId: itemId, UserId: userId, CustomDataKey: 'provider-key',
    LastPlayedDate: '2026-01-01 12:00:00', PlayCount: 1, PlaybackPositionTicks: '100', Played: false,
  });
  const statements: string[] = [];
  let inserted: readonly unknown[] | undefined;
  const database = {
    dialect: 'postgres' as const,
    schemaName: 'media',
    inTransaction: true,
    client: testDouble<PersistenceDatabase['client']>({
      async query(...[statement, parameters]: PostgresQueryArguments) {
        const text = typeof statement === 'string' ? statement : statement.text;
        const values = typeof statement === 'string' ? parameters : statement.values;
        statements.push(text.trim().split(/\s+/u)[0]);
        if (/^\s*UPDATE\b/iu.test(text)) {
          throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
        }
        if (/^\s*SELECT\b/iu.test(text) && values?.[0] === '00000000000000000000000000000001') {
          return { rows: [detachedRow], rowCount: 1 };
        }
        if (/^\s*SELECT\b/iu.test(text) && !inserted) {
          return { rows: [existingRow], rowCount: 1 };
        }
        if (/^\s*INSERT\b/iu.test(text)) {
          inserted = values;
          return { rows: [], rowCount: 1 };
        }
        if (/^\s*SELECT\b/iu.test(text) && inserted) {
          return { rows: [encodeRow({
            ItemId: itemId, UserId: userId, CustomDataKey: 'provider-key',
            LastPlayedDate: '2026-09-01 12:00:00', PlayCount: 5, PlaybackPositionTicks: '1000', Played: true,
          })], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
    }),
  };

  const rows = await reattachPostgresUserDataRows(database, itemId, ['provider-key']);
  assert.ok(statements.includes('SAVEPOINT'));
  assert.ok(statements.includes('ROLLBACK'));
  assert.ok(statements.includes('RELEASE'));
  assert.ok(statements.includes('INSERT'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].PlayCount, 5);
  assert.equal(rows[0].LastPlayedDate, '2026-09-01 12:00:00');
});
