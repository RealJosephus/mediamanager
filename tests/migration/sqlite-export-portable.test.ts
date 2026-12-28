import { fixtureValue } from '../helpers/required-fixture.ts';

import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nativeModel } from '../../src/database/model.js';
import type { SqliteRow } from '../../src/database/sqlite.js';
import { NativeTextCell, nativeTextCell, nativeTextBytes } from '../../src/database/native-text.js';
import {
  assertPinnedNativeEnvelope,
  pinnedNativeSqliteSchemaFingerprint,
} from '../../src/database/native-envelope.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { canonicalNativeSqliteSchema } from '../../src/database/sqlite-schema.js';
import {
  assertPinnedJellyfinEnvelope,
  exportCurrentSqlite,
  pinnedNativeDataMigrationProductVersion,
  pinnedNativeSqliteMigrationHistory,
} from '../../src/migration/database-transfer.js';
import { createSqliteExportPathProjector, rewriteSqliteExportPaths } from '../../src/migration/sqlite-export-paths.js';
import { fixtureIds, seedAllTables } from '../database/fixtures.ts';

const exchangeRow = (tableName: string, row: ArrayLike<unknown> | { [s: string]: unknown; }) => {
  const columns = nativeModel.tables.find(table => table.name === tableName)!.columns;
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
    value !== null && columns.find(column => column.name === key)?.type === 'TEXT' ? nativeTextCell(value) : value] as const));
};

const sourceContract = {
  mounts: [{ mountId: 'movies-main', identityRoot: 'Z:\\Media', accessRoot: '/vfs/movies', pathStyle: 'windows',
    caseSensitive: false, returnPolicy: 'required' }]
};
const targetContract = {
  mounts: [{ mountId: 'movies-main', identityRoot: '/srv/jellyfin/media', accessRoot: '/vfs/movies', pathStyle: 'posix',
    caseSensitive: true, returnPolicy: 'required' }]
};
const fixtureContract = {
  mounts: [{ ...sourceContract.mounts[0], identityRoot: 'Z:\\' }]
};
const nativeChannelId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const nativeRemoteImageId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

test('SQLite path rewriting visits every complete row across multiple pages while preserving raw fields and keys', async () => {
  const database = new SqliteDatabase(':memory:', { create: true });
  try {
    seedAllTables(database);
    const template = database.rows('BaseItems', { limit: 1 })[0];
    const rawData = ' { "Counter":9007199254740993, "Path":"unknown root path", "traceId":"保留\\u0000opaque" } ';
    const additions = Array.from({ length: 257 }, (_, index) => {
      const suffix = String(index + 1).padStart(12, '0');
      return { ...template, Id: 'abdf0000-0000-0000-0000-' + suffix,
        Path: 'Z:\\Bulk\\' + suffix + '.mkv', Data: rawData, RunTimeTicks: template.RunTimeTicks! + BigInt(index) };
    }).reverse();
    for (let position = 0; position < additions.length; position += 128) database.insertBatch('BaseItems', additions.slice(position, position + 128));
    const stream = database.rows('MediaStreamInfos', { limit: 1 })[0];
    const streamAdditions = Array.from({ length: 129 }, (_, index) => ({ ...stream, StreamIndex: index + 2,
      Path: 'Z:\\Streams\\' + (index + 2) + '.srt' })).reverse();
    for (let position = 0; position < streamAdditions.length; position += 128) database.insertBatch('MediaStreamInfos', streamAdditions.slice(position, position + 128));
    const before = database.rows('BaseItems', { consumer: 'exchange' });
    const streamsBefore: SqliteRow[] = database.rows('MediaStreamInfos', { consumer: 'exchange' });
    const expectedPaths = new Map([[fixtureIds.BaseItems, '/srv/jellyfin/media/媒体/100% #.mkv'],
      ...additions.map(row => [row.Id, '/srv/jellyfin/media/Bulk/' + row.Id.slice(-12) + '.mkv'] as const)]);
    const fingerprint = database.preflight().fingerprint;
    await rewriteSqliteExportPaths(database, { sourceContract: fixtureContract, targetContract, batchSize: 128 });
    const after: SqliteRow[] = database.rows('BaseItems', { consumer: 'exchange' });
    assert.equal(after.length, before.length);
    const columns = nativeModel.tables.find(table => table.name === 'BaseItems')!.columns;
    for (const [index, row] of after.entries()) for (const column of columns) {
      const original: SqliteRow = before[index];
      const expected = column.name === 'Path' ? nativeTextCell(expectedPaths.get(before[index].Id.string())) : original[column.name];
      if (column.type === 'TEXT' && expected !== null) assert.deepEqual(nativeTextBytes(row[column.name]), nativeTextBytes(expected), column.name);
      else assert.deepEqual(row[column.name], expected, column.name);
    }
    const streamsAfter: SqliteRow[] = database.rows('MediaStreamInfos', { consumer: 'exchange' });
    assert.equal(streamsAfter.length, streamsBefore.length);
    const streamColumns = nativeModel.tables.find(table => table.name === 'MediaStreamInfos')!.columns;
    for (const [index, row] of streamsAfter.entries()) for (const column of streamColumns) {
      const expected = column.name === 'Path' ? nativeTextCell(row.StreamIndex === stream.StreamIndex
        ? '/srv/jellyfin/media/媒体/100% #.mkv' : '/srv/jellyfin/media/Streams/' + row.StreamIndex + '.srt') : streamsBefore[index][column.name];
      if (column.type === 'TEXT' && expected !== null) assert.deepEqual(nativeTextBytes(row[column.name]), nativeTextBytes(expected), column.name);
      else assert.deepEqual(row[column.name], expected, column.name);
    }
    assert.equal(database.preflight().fingerprint, fingerprint);
  } finally { database.close(); }
});

test('observed native media scalar paths preserve HTTP(S) URI bytes and opaque Data through path projection', () => {
  const types = ['MediaBrowser.Controller.Entities.Photo', 'MediaBrowser.Controller.Entities.Book',
    'MediaBrowser.Controller.Entities.Audio.Audio', 'MediaBrowser.Controller.Entities.Movies.Movie',
    'MediaBrowser.Controller.LiveTv.LiveTvChannel'];
  for (const type of types) for (const value of [
    'HtTp://Photos.Example.invalid:80/album/a%2Fb%20c.jpg?part=1&part=2&name=%E4%B8%AD#Preview',
    'HtTpS://Photos.Example.invalid:443/album/a%2fb.jpg?signature=a%2Fb+z&empty=',
  ]) {
    const data = '{ "Path" : ' + JSON.stringify(value) + ', "Counter":9007199254740993, "Path":'
      + JSON.stringify(value) + ',"CameraMake":"中文" }';
    for (const target of [sourceContract, targetContract]) {
      const projector = createSqliteExportPathProjector({ sourceContract, targetContract: target });
      const row = exchangeRow('BaseItems', {
        Type: type, ChannelId: null, Path: value, Data: data,
      });
      const projected = projector.projectRow('BaseItems', row);
      assert.deepEqual(nativeTextBytes(projected.Path), Buffer.from(value));
      assert.deepEqual(nativeTextBytes(projected.Data), Buffer.from(data));
      assert.equal(projected.ChannelId, null);
    }
  }
});

test('SQLite export preserves Windows instance paths with an implicit drive', () => {
  const projector = createSqliteExportPathProjector({ sourceContract, targetContract,
    instanceStatePaths: { programData: 'Z:\\Jellyfin', metadata: 'Z:\\Jellyfin\\metadata' },
    targetInstanceStatePaths: { programData: '/var/lib/jellyfin', metadata: '/var/lib/jellyfin/metadata' } });
  const image = '\\Jellyfin\\metadata\\chapter.jpg';
  const row = exchangeRow('Chapters', { ImagePath: image });
  assert.equal((projector.projectRow('Chapters', row).ImagePath as { string: () => unknown }).string(), image);
});

test('native media HTTP policy retains exact scalar types and nested path restrictions', () => {
  const projector = createSqliteExportPathProjector({ sourceContract, targetContract });
  for (const [type, value, pattern] of [
    ['MediaBrowser.Controller.Entities.Photo', 'https://user:secret@photos.invalid/a.jpg', /storage protocol URL/u],
    ['MediaBrowser.Controller.Entities.Photo', 'webdav://photos.invalid/a.jpg', /storage protocol URL/u],
    ['MediaBrowser.Controller.Entities.Photo', 's3:bucket/a.jpg', /storage protocol URL/u],
    ['MediaBrowser.Controller.Entities.Photo', 'custom:opaque-photo', /storage protocol URL/u],
    ['MediaBrowser.Controller.Entities.Photo', 'ftp://photos.invalid/a.jpg', /storage protocol URL/u],
    ['MediaBrowser.Controller.Entities.Photo', '/vfs/movies/a.jpg', /VFS access path/u],
    ['MediaBrowser.Controller.Entities.Folder', 'https://photos.invalid/a.jpg', /storage protocol URL/u],
    ['ThirdParty.Entities.Photo', 'https://photos.invalid/a.jpg', /storage protocol URL/u],
    ['MediaBrowser.Controller.Entities.PhotoAlbum', 'https://photos.invalid/a.jpg', /storage protocol URL/u],
    ['MediaBrowser.Controller.LiveTv.LiveTvChannel', 'https://user:secret@channels.invalid/live.ts', /storage protocol URL/u],
    ['MediaBrowser.Controller.LiveTv.LiveTvChannel', 'ftp://channels.invalid/live.ts', /storage protocol URL/u],
  ] satisfies [unknown, unknown, unknown][]) {
    const row = exchangeRow('BaseItems', {
      Type: type, ChannelId: null, Path: value, Data: null,
    });
    assert.throws(() => projector.projectRow('BaseItems', row), pattern, `${type} Path: ${value}`);
  }
  for (const data of [
    '{"AdditionalParts":["https://photos.invalid/part.jpg"]}',
    '{"LinkedAlternateVersions":[{"Path":"https://photos.invalid/alternate.jpg"}]}',
    String.raw`{"Additional\u0050arts":["https://photos.invalid/part.jpg"],"AdditionalParts":null}`,
  ]) assert.throws(() => projector.projectRow('BaseItems', exchangeRow('BaseItems', {
    Type: 'MediaBrowser.Controller.Entities.Photo', ChannelId: null,
    Path: 'https://photos.invalid/a.jpg', Data: data,
  })), /storage protocol URL/u);
});

test('unknown root Data.Path values remain raw for Photo, Movie and unknown item types', () => {
  // BaseItem.Path is JsonIgnore and Photo does not override it. A root Data
  // member with that name is opaque, unlike the typed nested media paths.
  const projector = createSqliteExportPathProjector({ sourceContract, targetContract });
  for (const type of ['MediaBrowser.Controller.Entities.Photo', 'MediaBrowser.Controller.Entities.Movies.Movie',
    'ThirdParty.Entities.Unknown']) {
    for (const data of [
      '{ "Path":"https://user:secret@photos.invalid/a.jpg", "Path":"custom:opaque-provider", "Counter":9007199254740993 }',
      '{"Path":{"Path":"/vfs/movies/provider.jpg"},"Provider":"中文"}',
    ]) {
      const row = exchangeRow('BaseItems', { Type: type, ChannelId: null, Path: 'Z:\\Media\\local.jpg', Data: data });
      const projected = (projector.projectRow('BaseItems', row) as { Path: { string: () => unknown } });
      assert.equal(projected.Path.string(), '/srv/jellyfin/media/local.jpg');
      assert.deepEqual(nativeTextBytes(fixtureValue(projected, "Data")), Buffer.from(data));
    }
  }
});

test('new libraries preserve their native physical locations without a pinned mount contract', () => {
  const projector = createSqliteExportPathProjector({ sourceContract: { mounts: [] } });
  const row = exchangeRow('BaseItems', { Type: 'MediaBrowser.Controller.Entities.CollectionFolder',
    Path: '%AppDataPath%/root/default/Archive',
    Data: JSON.stringify({ PhysicalLocationsList: ['%AppDataPath%/root/default/Archive', '/mnt/Archive'] }) });
  assert.strictEqual(projector.projectRow('BaseItems', row), row);
  const leaked = exchangeRow('BaseItems', { Type: 'MediaBrowser.Controller.Entities.Movie', Path: 's3://private/media', Data: null });
  assert.throws(() => projector.projectRow('BaseItems', leaked), /storage protocol/u);
});

for (const type of ['CollectionFolder', 'AggregateFolder']) test(`${type} export retains its configuration location and retargets only its media locations`, () => {
  const programData = path.resolve('export-owner-state', 'data');
  const metadata = path.resolve('export-owner-state', 'metadata');
  const instanceStatePaths = { programData, metadata };
  const projector = createSqliteExportPathProjector({ sourceContract, targetContract, instanceStatePaths });
  for (const [ownerPath, location, expected] of [
    [path.resolve('export-owner-state', 'root', 'default', 'Library'),
      path.resolve('export-owner-state', 'root', 'default', 'Library'),
      path.resolve('export-owner-state', 'root', 'default', 'Library')],
    ['%AppDataPath%' + path.sep + 'collections', path.join(programData, 'data', 'collections'), '%AppDataPath%' + path.sep + 'collections'],
  ] satisfies [unknown, unknown, unknown][]) {
    const data = '{"PhysicalLocationsList":[' + JSON.stringify(location) + ',"Z:\\\\Media\\\\Films"],"Counter":9007199254740993}';
    const row = exchangeRow('BaseItems', { Type: 'MediaBrowser.Controller.Entities.' + type, Path: ownerPath, Data: data });
    const result = (projector.projectRow('BaseItems', row) as { Path: { string: () => unknown }; Data: { string: () => string } });
    assert.equal(result.Path.string(), ownerPath);
    assert.deepEqual(JSON.parse(result.Data.string()).PhysicalLocationsList, [expected, '/srv/jellyfin/media/Films']);
    assert.match(result.Data.string(), /"Counter":9007199254740993/u);
  }
});

test('native instance token roots distinguish DataPath from ProgramDataPath and rebind only declared instance roles', () => {
  const source = { programData: path.resolve('original-instance', 'data'), metadata: path.resolve('external-native-metadata') };
  const target = { programData: path.resolve('restored-instance', 'data'), metadata: path.resolve('restored-instance', 'metadata-external') };
  const sourceOwner = path.join(source.programData, 'root', 'default', 'Library');
  const targetOwner = path.join(target.programData, 'root', 'default', 'Library');
  const data = '{ "PhysicalLocationsList" : [' + JSON.stringify(sourceOwner)
    + ',"Z:\\\\Media\\\\Films"], "Unknown" : { "Path" : ' + JSON.stringify(sourceOwner) + ', "Counter":9223372036854775807 } }';
  const row = exchangeRow('BaseItems', { Type: 'MediaBrowser.Controller.Entities.CollectionFolder', Path: sourceOwner, Data: data });
  const exportProjector = createSqliteExportPathProjector({ sourceContract, targetContract: sourceContract, instanceStatePaths: source });
  assert.strictEqual(exportProjector.projectRow('BaseItems', row), row);
  const restoreProjector = createSqliteExportPathProjector({ sourceContract, targetContract: sourceContract,
    instanceStatePaths: source, targetInstanceStatePaths: target });
  const restored = (restoreProjector.projectRow('BaseItems', row) as { Path: { string: () => unknown }; Data: { string: () => unknown; } });
  assert.equal(restored.Path.string(), targetOwner);
  assert.equal(restored.Data.string(), data.replace(JSON.stringify(sourceOwner), JSON.stringify(targetOwner)));
  assert.match((restored.Data.string() as string), /"Counter":9223372036854775807/u);
  for (const [filename, expected] of [
    [path.join(source.programData, 'data', 'collections'), '%AppDataPath%' + path.sep + 'collections'],
    [path.join(source.metadata, 'views', 'one'), '%MetadataPath%' + path.sep + 'views' + path.sep + 'one'],
  ] satisfies [unknown, unknown][]) {
    const typed = exchangeRow('BaseItems', { Type: 'MediaBrowser.Controller.Entities.UserView', Path: filename, Data: null });
    assert.equal((exportProjector.projectRow('BaseItems', typed).Path as { string: () => unknown }).string(), expected);
    assert.equal((restoreProjector.projectRow('BaseItems', typed).Path as { string: () => unknown }).string(), expected);
  }
  const opaque = exchangeRow('BaseItems', { Type: 'Unknown.Provider.Folder', Path: 'Z:\\Media\\unknown', Data: data.replace('PhysicalLocationsList', 'UnknownLocations') });
  assert.strictEqual(restoreProjector.projectRow('BaseItems', opaque), opaque);
  assert.throws(() => restoreProjector.projectRow('BaseItems', { ...opaque, Path: nativeTextCell(sourceOwner) }),
    /outside every portable mount/u, 'Unknown types do not gain instance-owned direct path permission.');
  const invalid = { ...exchangeRow('BaseItems', { Type: 'MediaBrowser.Controller.Entities.CollectionFolder', Path: sourceOwner, Data: null }),
    Data: new NativeTextCell(Buffer.from([0xff, 0x80, 0])) };
  assert.deepEqual(nativeTextBytes(restoreProjector.projectRow('BaseItems', invalid).Data), Buffer.from([0xff, 0x80, 0]));
});

for (const [name, sourceApi, sourceRoot, targetApi, targetRoot] of [
  ['Windows to POSIX', path.win32, 'C:\\source', path.posix, '/restored'],
  ['POSIX to Windows', path.posix, '/source', path.win32, 'D:\\restored'],
  ['UNC to POSIX', path.win32, '\\\\server\\share\\source', path.posix, '/restored'],
  ['POSIX to UNC', path.posix, '/source', path.win32, '\\\\server\\share\\restored'],
] satisfies [unknown, unknown, unknown, unknown, unknown][]) test(`instance restore projects absolute and virtual paths from ${name}`, () => {
  const source = { programData: sourceApi.join(sourceRoot, 'data'), metadata: sourceApi.join(sourceRoot, 'metadata-external') };
  const target = { programData: targetApi.join(targetRoot, 'data'), metadata: targetApi.join(targetRoot, 'metadata-external') };
  const projector = createSqliteExportPathProjector({ instanceStatePaths: source, targetInstanceStatePaths: target });
  const sourceOwner = sourceApi.join(source.programData, 'root', 'default', 'Movies');
  const targetOwner = targetApi.join(target.programData, 'root', 'default', 'Movies');
  const data = (owner: unknown) => '{ "PhysicalLocationsList" : [' + JSON.stringify(owner)
    + '], "Unknown" : {"Path":' + JSON.stringify(sourceOwner) + ',"Counter":9223372036854775807} }';
  const original = (exchangeRow('BaseItems', { Type: 'MediaBrowser.Controller.Entities.CollectionFolder', Path: sourceOwner, Data: data(sourceOwner) }) as (import('../../src/migration/sqlite-export-paths.js').ExchangeRow) & { Path: { string: () => unknown }; Data: { string: () => unknown } });
  const restored = (projector.projectRow('BaseItems', original) as { Path: { string: () => unknown }; Data: { string: () => unknown } });
  assert.equal(restored.Path.string(), targetOwner);
  assert.equal(restored.Data.string(), data(targetOwner));
  assert.equal(original.Path.string(), sourceOwner);
  assert.equal(original.Data.string(), data(sourceOwner));
  for (const [absolute, token, parts] of [
    [sourceApi.join(source.programData, 'data', 'playlists', 'one'), '%AppDataPath%', ['playlists', 'one']],
    [sourceApi.join(source.metadata, 'views', 'one'), '%MetadataPath%', ['views', 'one']],
  ] satisfies [unknown, unknown, unknown][]) {
    const expected = token + targetApi.sep + parts.join(targetApi.sep);
    for (const filename of [absolute, token + sourceApi.sep + parts.join(sourceApi.sep)]) {
      const row = exchangeRow('BaseItems', { Type: 'MediaBrowser.Controller.Entities.UserView', Path: filename, Data: null });
      assert.equal((projector.projectRow('BaseItems', row).Path as { string: () => unknown }).string(), expected);
    }
  }
  const unknown = exchangeRow('BaseItems', { Type: 'Unknown.Provider.Folder', Path: sourceOwner, Data: '{"Path":' + JSON.stringify(sourceOwner) + '}' });
  assert.strictEqual(projector.projectRow('BaseItems', unknown), unknown);
  const opaque = { ...original, Data: new NativeTextCell(Buffer.from([0xff, 0x80, 0])) };
  assert.deepEqual(nativeTextBytes(projector.projectRow('BaseItems', opaque).Data), Buffer.from([0xff, 0x80, 0]));
});

for (const [name, type, property, location] of [
  ['unmapped media location', 'CollectionFolder', 'PhysicalLocationsList', 'Y:\\Outside\\Media'],
  ['another configuration directory', 'CollectionFolder', 'PhysicalLocationsList', path.resolve('export-owner-state', 'root', 'default', 'Other')],
  ['media part using the owner directory', 'CollectionFolder', 'AdditionalParts', path.resolve('export-owner-state', 'root', 'default', 'Library')],
  ['ordinary item using a configuration location', 'Folder', 'PhysicalLocationsList', path.resolve('export-owner-state', 'root', 'default', 'Library')],
  ['internal access path', 'CollectionFolder', 'PhysicalLocationsList', '/vfs/movies/Library'],
] satisfies [unknown, unknown, unknown, unknown][]) test(`CollectionFolder owner path handling still rejects ${name}`, () => {
  const projector = createSqliteExportPathProjector({ sourceContract, targetContract });
  const row = exchangeRow('BaseItems', { Type: 'MediaBrowser.Controller.Entities.' + type,
    Path: type === 'Folder' ? 'Z:\\Media\\Library' : path.resolve('export-owner-state', 'root', 'default', 'Library'),
    Data: JSON.stringify({ [property]: [location] }) });
  assert.throws(() => projector.projectRow('BaseItems', row), /outside every portable mount|VFS access path/u);
});

async function absent(filename: string) {
  try { await access(filename); return false; }
  catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return true; throw error; }
}

test('repository-generated canonical SQLite schema matches the pinned fingerprint', () => {
  const canonical = canonicalNativeSqliteSchema();
  assert.equal(canonical.fingerprint, pinnedNativeSqliteSchemaFingerprint);
  assert.ok(canonical.ddl.some(sql => sql.startsWith('CREATE TABLE "__EFMigrationsHistory"')));
  assert.ok(canonical.ddl.some(sql => sql.startsWith('CREATE TABLE "__EFMigrationsLock"')));
});

test('canonical fresh SQLite history contains every pinned migration', () => {
  assert.deepEqual(pinnedNativeSqliteMigrationHistory, [
    ...nativeModel.migrations.map(MigrationId => ({
      MigrationId,
      ProductVersion: '10.0.14',
    })),
    ...nativeModel.dataMigrations.map(MigrationId => ({
      MigrationId,
      ProductVersion: pinnedNativeDataMigrationProductVersion,
    })),
  ].sort((left, right) => left.MigrationId.localeCompare(right.MigrationId, 'en')));
});

test('strict SQLite compatibility requires every pinned data migration', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-data-migration-history-'));
  const filename = path.join(directory, 'jellyfin.db');
  const created = new SqliteDatabase(filename, { create: true });
  created.close();
  const raw = new DatabaseSync(filename);
  try {
    raw.exec(canonicalNativeSqliteSchema().ddl.find(sql => sql.startsWith('CREATE TABLE "__EFMigrationsHistory"'))!);
    const insert = raw.prepare('INSERT INTO "__EFMigrationsHistory" ("MigrationId", "ProductVersion") VALUES (?, ?)');
    for (const row of pinnedNativeSqliteMigrationHistory) insert.run(row.MigrationId, row.ProductVersion);
    raw.prepare('DELETE FROM "__EFMigrationsHistory" WHERE "MigrationId" = ?')
      .run(nativeModel.dataMigrations[0]);
  } finally { raw.close(); }
  try {
    assert.throws(() => new SqliteDatabase(filename, { readOnly: true, requireMigrationHistory: true }),
      /Incomplete native EF migration history/u);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('pinned SQLite compatibility accepts and preserves upgraded migration product versions', () => {
  const history = pinnedNativeSqliteMigrationHistory.map((row, index) => ({
    ...row,
    ProductVersion: index === 0 ? '3.1.3'
      : index === pinnedNativeSqliteMigrationHistory.length - 1 ? '12.0.0.0' : row.ProductVersion,
  }));
  const envelope = {
    ddl: ['CREATE TABLE "EnvelopeShape" ("Id" INTEGER)'],
    fingerprint: pinnedNativeSqliteSchemaFingerprint,
    history,
    sqliteSequence: [],
  };
  assert.deepEqual(assertPinnedNativeEnvelope(envelope).history, history);
  assert.throws(() => assertPinnedNativeEnvelope({
    ...envelope,
    history: history.slice(0, -1),
  }), /complete pinned Jellyfin migration history/u);
  assert.throws(() => assertPinnedNativeEnvelope({
    ...envelope,
    history: history.map((row, index) => index === 0
      ? { ...row, MigrationId: `${row.MigrationId}_unknown` } : row),
  }), /complete pinned Jellyfin migration history/u);
});

test('production SQLite export rejects a synthetic envelope unless the test-only bypass is explicit', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-export-envelope-'));
  const source = new SqliteDatabase(':memory:', { create: true });
  const filename = path.join(directory, 'invalid.db');
  try {
    seedAllTables(source);
    await assert.rejects(exportCurrentSqlite(source, filename), /pinned Jellyfin schema fingerprint|complete pinned Jellyfin migration history/u);
    assert.equal(await absent(filename), true);
    await exportCurrentSqlite(source, filename, { testOnlyAllowSyntheticEnvelope: true });
    const returned = new SqliteDatabase(filename);
    returned.close();
  } finally { source.close(); await rm(directory, { recursive: true, force: true }); }
});

test('SQLite export without a target contract preserves source path spelling byte-for-byte', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-export-source-path-spelling-'));
  const source = new SqliteDatabase(':memory:', { create: true });
  const filename = path.join(directory, 'returned.db');
  let returned: InstanceType<typeof SqliteDatabase> | undefined;
  try {
    seedAllTables(source);
    const sourcePath = 'z:/MEDIA/Films/One.mkv';
    source.update('BaseItems', { Id: fixtureIds.BaseItems }, { Path: sourcePath });
    const result = await exportCurrentSqlite(source, filename, {
      testOnlyAllowSyntheticEnvelope: true,
      portableMountContract: fixtureContract,
    });
    returned = new SqliteDatabase(filename, { readOnly: true });
    assert.equal(returned.rows('BaseItems', { where: { Id: fixtureIds.BaseItems } })[0].Path, sourcePath);
    assert.equal(result.pathProjection.rewrittenPaths, 0);
  } finally { returned?.close(); source.close(); await rm(directory, { recursive: true, force: true }); }
});

test('SQLite export retargets media paths without touching remote URLs or instance-state image paths', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-export-paths-'));
  const source = new SqliteDatabase(':memory:', { create: true });
  const filename = path.join(directory, 'returned.db');
  let returned: InstanceType<typeof SqliteDatabase> | undefined;
  try {
    seedAllTables(source);
    source.update('BaseItems', { Id: fixtureIds.BaseItems }, {
      Path: 'Z:\\Media\\Films\\One.mkv',
      Data: '{"AdditionalParts":["Z:\\\\Media\\\\Films\\\\One-part2.mkv"],"LocalAlternateVersions":["Z:\\\\Media\\\\Films\\\\One-4k.mkv"],"SubtitleFiles":["Z:\\\\Media\\\\Films\\\\One.en.srt"],"AudioFiles":["Z:\\\\Media\\\\Films\\\\One.commentary.mka"],"LyricFiles":["Z:\\\\Media\\\\Films\\\\One.lrc"],"PhysicalLocationsList":["Z:\\\\Media\\\\Films"],"LinkedAlternateVersions":[{"Path":"Z:\\\\Media\\\\Films\\\\One-linked.mkv","Type":"LinkedAlternateVersion"}],"ShortcutPath":"https://stream.invalid/One.m3u8","Counter":9007199254740993}'
    });
    const stream = source.rows('MediaStreamInfos')[0];
    source.update('MediaStreamInfos', { ItemId: stream.ItemId, StreamIndex: stream.StreamIndex }, {
      Path: 'Z:\\Media\\Films\\One.en.srt'
    });
    const itemImage = source.rows('BaseItemImageInfos')[0];
    source.update('BaseItemImageInfos', { Id: itemImage.Id }, { Path: 'Z:\\Media\\Films\\folder.jpg' });
    const chapter = source.rows('Chapters')[0];
    source.update('Chapters', { ItemId: chapter.ItemId, ChapterIndex: chapter.ChapterIndex }, {
      ImagePath: 'Z:\\Media\\Films\\chapter.jpg'
    });
    const image = source.rows('ImageInfos')[0];
    source.update('ImageInfos', { Id: image.Id }, { Path: 'Z:\\Media\\Films\\user.jpg' });
    const result = await exportCurrentSqlite(source, filename, {
      testOnlyAllowSyntheticEnvelope: true,
      portableMountContract: sourceContract,
      targetPortableMountContract: targetContract,
    });
    assert.deepEqual(result.portableMountContract, targetContract);
    assert.ok(result.pathProjection.rewrittenPaths >= 8);
    returned = new SqliteDatabase(filename);
    const item = returned.rows('BaseItems', { where: { Id: fixtureIds.BaseItems } })[0];
    assert.equal(item.Path, '/srv/jellyfin/media/Films/One.mkv');
    assert.ok(typeof item.Data === 'string');
    assert.match(item.Data, /9007199254740993/u, 'unrelated lossless JSON number must remain byte-stable');
    const data = JSON.parse(item.Data);
    assert.deepEqual(data.AdditionalParts, ['/srv/jellyfin/media/Films/One-part2.mkv']);
    assert.deepEqual(data.LocalAlternateVersions, ['/srv/jellyfin/media/Films/One-4k.mkv']);
    assert.deepEqual(data.SubtitleFiles, ['/srv/jellyfin/media/Films/One.en.srt']);
    assert.deepEqual(data.AudioFiles, ['/srv/jellyfin/media/Films/One.commentary.mka']);
    assert.deepEqual(data.LyricFiles, ['/srv/jellyfin/media/Films/One.lrc']);
    assert.deepEqual(data.PhysicalLocationsList, ['/srv/jellyfin/media/Films']);
    assert.equal(data.LinkedAlternateVersions[0].Path, '/srv/jellyfin/media/Films/One-linked.mkv');
    assert.equal(data.ShortcutPath, 'https://stream.invalid/One.m3u8');
    assert.equal(returned.rows('MediaStreamInfos', { where: { ItemId: stream.ItemId, StreamIndex: stream.StreamIndex } })[0].Path,
      '/srv/jellyfin/media/Films/One.en.srt');
    assert.equal(returned.rows('BaseItemImageInfos', { where: { Id: itemImage.Id } })[0].Path,
      '/srv/jellyfin/media/Films/folder.jpg');
    assert.equal(returned.rows('Chapters', { where: { ItemId: chapter.ItemId, ChapterIndex: chapter.ChapterIndex } })[0].ImagePath,
      'Z:\\Media\\Films\\chapter.jpg');
    assert.equal(returned.rows('ImageInfos', { where: { Id: image.Id } })[0].Path,
      'Z:\\Media\\Films\\user.jpg');
  } finally { returned?.close(); source.close(); await rm(directory, { recursive: true, force: true }); }
});

test('SQLite export preserves native internal repository paths and HTTP image/channel paths', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-export-native-paths-'));
  const source = new SqliteDatabase(':memory:', { create: true });
  const filename = path.join(directory, 'returned.db');
  let returned: InstanceType<typeof SqliteDatabase> | undefined;
  try {
    seedAllTables(source);
    const channelPath = 'https://channels.example.invalid/live/channel.m3u8';
    const internalImagePath = '%MetadataPath%\\library\\aa\\poster.jpg';
    const remoteImagePath = 'https://image.tmdb.org/t/p/original/poster.jpg';
    const internalStreamPath = '%MetadataPath%\\subtitles\\channel.en.srt';
    source.update('BaseItems', { Id: fixtureIds.BaseItems }, { ChannelId: nativeChannelId, Path: channelPath });
    const itemImage = source.rows('BaseItemImageInfos')[0];
    source.update('BaseItemImageInfos', { Id: itemImage.Id }, { Path: internalImagePath });
    source.insert('BaseItemImageInfos', { ...itemImage, Id: nativeRemoteImageId, Path: remoteImagePath });
    const stream = source.rows('MediaStreamInfos')[0];
    source.update('MediaStreamInfos', { ItemId: stream.ItemId, StreamIndex: stream.StreamIndex }, {
      Path: internalStreamPath
    });
    const chapter = source.rows('Chapters')[0];
    source.update('Chapters', { ItemId: chapter.ItemId, ChapterIndex: chapter.ChapterIndex }, {
      ImagePath: 'Z:\\Media\\chapter.jpg'
    });
    const profileImage = source.rows('ImageInfos')[0];
    source.update('ImageInfos', { Id: profileImage.Id }, { Path: 'Z:\\Media\\user.jpg' });

    await exportCurrentSqlite(source, filename, {
      testOnlyAllowSyntheticEnvelope: true,
      portableMountContract: fixtureContract,
    });
    returned = new SqliteDatabase(filename);
    assert.equal(returned.rows('BaseItems', { where: { Id: fixtureIds.BaseItems } })[0].Path, channelPath);
    assert.equal(returned.rows('BaseItemImageInfos', { where: { Id: itemImage.Id } })[0].Path, internalImagePath);
    assert.equal(returned.rows('BaseItemImageInfos', { where: { Id: nativeRemoteImageId } })[0].Path, remoteImagePath);
    assert.equal(returned.rows('MediaStreamInfos', {
      where: { ItemId: stream.ItemId, StreamIndex: stream.StreamIndex }
    })[0].Path, internalStreamPath);
  } finally { returned?.close(); source.close(); await rm(directory, { recursive: true, force: true }); }
});

test('SQLite export retains Photo HTTP scalar paths and raw Data when filesystem mounts are retargeted', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-export-photo-http-'));
  const source = new SqliteDatabase(':memory:', { create: true });
  const filename = path.join(directory, 'returned.db');
  let returned: InstanceType<typeof SqliteDatabase> | undefined;
  try {
    seedAllTables(source);
    const photoPath = 'HtTpS://Photos.Example.invalid:443/album/a%2fb.jpg?part=1&part=2&token=a%2Fb+z';
    const data = '{"Path":' + JSON.stringify(photoPath) + ', "Counter":9007199254740993,"CameraMake":"中文"}';
    source.update('BaseItems', { Id: fixtureIds.BaseItems }, {
      Type: 'MediaBrowser.Controller.Entities.Photo', ChannelId: null, Path: photoPath, Data: data,
    });
    const chapter = source.rows('Chapters')[0];
    source.update('Chapters', { ItemId: chapter.ItemId, ChapterIndex: chapter.ChapterIndex }, {
      ImagePath: 'Z:\\Media\\chapter.jpg',
    });
    const image = source.rows('BaseItemImageInfos')[0];
    source.update('BaseItemImageInfos', { Id: image.Id }, { Path: 'Z:\\Media\\poster.jpg' });
    await exportCurrentSqlite(source, filename, {
      testOnlyAllowSyntheticEnvelope: true,
      portableMountContract: sourceContract,
      targetPortableMountContract: targetContract,
    });
    returned = new SqliteDatabase(filename, { readOnly: true });
    for (const database of [source, returned]) {
      const row = database.rows('BaseItems', { where: { Id: fixtureIds.BaseItems } })[0];
      assert.equal(row.Path, photoPath);
      assert.equal(row.Data, data);
      assert.equal(row.ChannelId, null);
    }
    assert.equal(returned.rows('BaseItemImageInfos', { where: { Id: image.Id } })[0].Path,
      '/srv/jellyfin/media/poster.jpg');
  } finally { returned?.close(); source.close(); await rm(directory, { recursive: true, force: true }); }
});

test('SQLite export keeps instance-state paths outside the portable media mount contract', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-export-instance-state-'));
  const source = new SqliteDatabase(':memory:', { create: true });
  const filename = path.join(directory, 'returned.db');
  const instanceRoot = 'C:\\Jellyfin\\data\\root';
  const chapterPath = 'C:\\Jellyfin\\metadata\\chapters\\chapter.jpg';
  const profilePath = 'C:\\Jellyfin\\data\\users\\profile.png';
  let returned: InstanceType<typeof SqliteDatabase> | undefined;
  try {
    seedAllTables(source);
    source.update('BaseItems', { Id: fixtureIds.BaseItems }, {
      Type: 'MediaBrowser.Controller.Entities.AggregateFolder',
      Path: instanceRoot,
      Data: null,
    });
    const chapter = source.rows('Chapters')[0];
    source.update('Chapters', { ItemId: chapter.ItemId, ChapterIndex: chapter.ChapterIndex }, {
      ImagePath: chapterPath,
    });
    const profile = source.rows('ImageInfos')[0];
    source.update('ImageInfos', { Id: profile.Id }, { Path: profilePath });
    const itemImage = source.rows('BaseItemImageInfos')[0];
    source.update('BaseItemImageInfos', { Id: itemImage.Id }, {
      Path: 'C:\\Jellyfin\\metadata\\library\\poster.jpg',
    });
    const stream = source.rows('MediaStreamInfos')[0];
    source.update('MediaStreamInfos', { ItemId: stream.ItemId, StreamIndex: stream.StreamIndex }, {
      Path: 'C:\\Jellyfin\\metadata\\subtitles\\internal.srt',
    });
    const result = await exportCurrentSqlite(source, filename, {
      testOnlyAllowSyntheticEnvelope: true,
      portableMountContract: sourceContract,
      targetPortableMountContract: targetContract,
    });
    assert.deepEqual(result.portableMountContract!.mounts.map(({ mountId }) => mountId), ['movies-main']);
    returned = new SqliteDatabase(filename, { readOnly: true });
    assert.equal(returned.rows('BaseItems', { where: { Id: fixtureIds.BaseItems } })[0].Path, instanceRoot);
    assert.equal(returned.rows('Chapters', {
      where: { ItemId: chapter.ItemId, ChapterIndex: chapter.ChapterIndex }
    })[0].ImagePath, chapterPath);
    assert.equal(returned.rows('ImageInfos', { where: { Id: profile.Id } })[0].Path, profilePath);
    assert.equal(returned.rows('BaseItemImageInfos', { where: { Id: itemImage.Id } })[0].Path,
      'C:\\Jellyfin\\metadata\\library\\poster.jpg');
    assert.equal(returned.rows('MediaStreamInfos', {
      where: { ItemId: stream.ItemId, StreamIndex: stream.StreamIndex }
    })[0].Path, 'C:\\Jellyfin\\metadata\\subtitles\\internal.srt');
  } finally { returned?.close(); source.close(); await rm(directory, { recursive: true, force: true }); }
});

test('SQLite export preserves malformed opaque BaseItems.Data byte-for-byte', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-export-opaque-data-'));
  const source = new SqliteDatabase(':memory:', { create: true });
  const filename = path.join(directory, 'returned.db');
  const opaqueData = '{"Counter":9007199254740993,"legacy":not-json\\u0000';
  let returned: InstanceType<typeof SqliteDatabase> | undefined;
  try {
    seedAllTables(source);
    source.update('BaseItems', { Id: fixtureIds.BaseItems }, { Data: opaqueData });
    await exportCurrentSqlite(source, filename, {
      testOnlyAllowSyntheticEnvelope: true,
      portableMountContract: fixtureContract,
    });
    returned = new SqliteDatabase(filename, { readOnly: true });
    assert.equal(returned.rows('BaseItems', { where: { Id: fixtureIds.BaseItems } })[0].Data, opaqueData);
  } finally { returned?.close(); source.close(); await rm(directory, { recursive: true, force: true }); }
});

test('SQLite import and export path audit preserves native null BaseItems.Data path collections', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-export-null-paths-'));
  const source = new SqliteDatabase(':memory:', { create: true });
  const filename = path.join(directory, 'returned.db');
  const data = '{"AdditionalParts":null,"AudioFiles":null,"LocalAlternateVersions":null,"LyricFiles":null,"PhysicalLocationsList":null,"SubtitleFiles":null,"LinkedAlternateVersions":null,"Counter":9007199254740993}';
  let returned: InstanceType<typeof SqliteDatabase> | undefined;
  try {
    const audit = createSqliteExportPathProjector({ sourceContract: fixtureContract });
    assert.equal((audit.projectRow('BaseItems', exchangeRow('BaseItems', { Path: 'Z:\\Media\\One.mkv', ChannelId: null, Data: data })).Data as { string: () => unknown }).string(), data);
    seedAllTables(source);
    source.update('BaseItems', { Id: fixtureIds.BaseItems }, { Data: data });
    const chapter = source.rows('Chapters')[0];
    source.update('Chapters', { ItemId: chapter.ItemId, ChapterIndex: chapter.ChapterIndex }, {
      ImagePath: 'Z:\\Media\\chapter.jpg',
    });
    await exportCurrentSqlite(source, filename, {
      testOnlyAllowSyntheticEnvelope: true,
      portableMountContract: fixtureContract,
    });
    returned = new SqliteDatabase(filename);
    assert.equal(returned.rows('BaseItems', { where: { Id: fixtureIds.BaseItems } })[0].Data, data);
  } finally { returned?.close(); source.close(); await rm(directory, { recursive: true, force: true }); }
});

test('SQLite export audits and retargets every native compound image path candidate', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-export-compound-image-'));
  const source = new SqliteDatabase(':memory:', { create: true });
  const filename = path.join(directory, 'returned.db');
  let returned: InstanceType<typeof SqliteDatabase> | undefined;
  try {
    seedAllTables(source);
    source.update('BaseItems', { Id: fixtureIds.BaseItems }, { Path: 'Z:\\Media\\Films\\One.mkv' });
    const image = source.rows('BaseItemImageInfos')[0];
    source.update('BaseItemImageInfos', { Id: image.Id }, {
      Path: 'https://images.invalid/poster.jpg|Z:\\Media\\Films\\poster.jpg',
    });
    const chapter = source.rows('Chapters')[0];
    source.update('Chapters', { ItemId: chapter.ItemId, ChapterIndex: chapter.ChapterIndex }, {
      ImagePath: 'Z:\\Media\\Films\\chapter.jpg',
    });
    const profileImage = source.rows('ImageInfos')[0];
    source.update('ImageInfos', { Id: profileImage.Id }, { Path: 'Z:\\Media\\Films\\user.jpg' });
    const stream = source.rows('MediaStreamInfos')[0];
    source.update('MediaStreamInfos', { ItemId: stream.ItemId, StreamIndex: stream.StreamIndex }, {
      Path: 'Z:\\Media\\Films\\One.en.srt',
    });
    await exportCurrentSqlite(source, filename, {
      testOnlyAllowSyntheticEnvelope: true,
      portableMountContract: sourceContract,
      targetPortableMountContract: targetContract,
    });
    returned = new SqliteDatabase(filename);
    assert.equal(returned.rows('BaseItemImageInfos', { where: { Id: image.Id } })[0].Path,
      'https://images.invalid/poster.jpg|/srv/jellyfin/media/Films/poster.jpg');
  } finally { returned?.close(); source.close(); await rm(directory, { recursive: true, force: true }); }
});

for (const [name, compoundPath, message] of [
  ['storage URL', 'https://images.invalid/poster.jpg|webdav://user:secret@storage.invalid/poster.jpg', /storage protocol URL/u],
  ['credentialed HTTP URL', 'https://images.invalid/poster.jpg|https://user:secret@storage.invalid/poster.jpg', /storage protocol URL/u],
  ['VFS path', 'https://images.invalid/poster.jpg|/vfs/movies/poster.jpg', /VFS access path/u],
] satisfies [unknown, unknown, unknown][]) test(`SQLite export rejects a hidden ${name} in a compound image path`, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-export-compound-image-leak-'));
  const source = new SqliteDatabase(':memory:', { create: true });
  const filename = path.join(directory, 'returned.db');
  try {
    seedAllTables(source);
    const image = source.rows('BaseItemImageInfos')[0];
    source.update('BaseItemImageInfos', { Id: image.Id }, { Path: compoundPath });
    await assert.rejects(exportCurrentSqlite(source, filename, {
      testOnlyAllowSyntheticEnvelope: true,
      portableMountContract: fixtureContract,
    }), message);
    assert.equal(await absent(filename), true);
  } finally { source.close(); await rm(directory, { recursive: true, force: true }); }
});

for (const [name, leakedPath, message] of [
  ['storage protocol URL', 'https://alist.invalid/dav/Films/One.mkv', /storage protocol URL/u],
  ['protocol-like path', 'custom:opaque-media-identity', /storage protocol URL/u],
  ['VFS access path', '/vfs/movies/Films/One.mkv', /VFS access path/u],
] satisfies [unknown, unknown, unknown][]) test(`SQLite export rejects a ${name} in Jellyfin media Path`, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-export-leak-'));
  const source = new SqliteDatabase(':memory:', { create: true });
  const filename = path.join(directory, 'returned.db');
  try {
    seedAllTables(source);
    source.update('BaseItems', { Id: fixtureIds.BaseItems }, {
      Type: 'MediaBrowser.Controller.Entities.Folder',
      Path: leakedPath,
      ChannelId: '00000000-0000-0000-0000-000000000000',
    });
    await assert.rejects(exportCurrentSqlite(source, filename, {
      testOnlyAllowSyntheticEnvelope: true,
      portableMountContract: fixtureContract,
    }), message);
    assert.equal(await absent(filename), true);
  } finally { source.close(); await rm(directory, { recursive: true, force: true }); }
});

test('SQLite export rejects storage protocol URLs embedded in native BaseItems.Data paths', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-export-data-leak-'));
  const source = new SqliteDatabase(':memory:', { create: true });
  const filename = path.join(directory, 'returned.db');
  try {
    seedAllTables(source);
    source.update('BaseItems', { Id: fixtureIds.BaseItems }, {
      Data: '{"SubtitleFiles":["webdav://backend.invalid/One.srt"]}'
    });
    await assert.rejects(exportCurrentSqlite(source, filename, {
      testOnlyAllowSyntheticEnvelope: true,
      portableMountContract: fixtureContract,
    }), /storage protocol URL/u);
    assert.equal(await absent(filename), true);
  } finally { source.close(); await rm(directory, { recursive: true, force: true }); }
});

for (const [name, update] of [
  ['direct path', { Path: 'Y:\\Unmapped\\One.mkv' }],
  ['embedded path', { Data: '{"SubtitleFiles":["Y:\\\\Unmapped\\\\One.srt"]}' }],
  ['relative direct path', { Path: 'relative\\One.mkv' }],
  ['relative embedded path', { Data: '{"SubtitleFiles":["relative\\\\One.srt"]}' }],
] satisfies [unknown, unknown][]) test(`SQLite export rejects an unmatched ${name} outside every portable mount`, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-export-unmapped-'));
  const source = new SqliteDatabase(':memory:', { create: true });
  const filename = path.join(directory, 'returned.db');
  try {
    seedAllTables(source);
    source.update('BaseItems', { Id: fixtureIds.BaseItems }, update);
    await assert.rejects(exportCurrentSqlite(source, filename, {
      testOnlyAllowSyntheticEnvelope: true,
      portableMountContract: fixtureContract,
    }), /outside every portable mount/u);
    assert.equal(await absent(filename), true);
  } finally { source.close(); await rm(directory, { recursive: true, force: true }); }
});

test('SQLite export preserves a Jellyfin-native FTP shortcut URL', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-export-shortcut-'));
  const source = new SqliteDatabase(':memory:', { create: true });
  const filename = path.join(directory, 'returned.db');
  let returned: InstanceType<typeof SqliteDatabase> | undefined;
  try {
    seedAllTables(source);
    source.update('BaseItems', { Id: fixtureIds.BaseItems }, {
      Data: '{"ShortcutPath":"ftp://stream.invalid/One.m3u8"}'
    });
    const chapter = source.rows('Chapters')[0];
    source.update('Chapters', { ItemId: chapter.ItemId, ChapterIndex: chapter.ChapterIndex }, {
      ImagePath: 'Z:\\Media\\Films\\chapter.jpg'
    });
    await exportCurrentSqlite(source, filename, {
      testOnlyAllowSyntheticEnvelope: true,
      portableMountContract: fixtureContract,
    });
    returned = new SqliteDatabase(filename, { readOnly: true });
    const item = returned.rows('BaseItems', { where: { Id: fixtureIds.BaseItems } })[0];
    assert.ok(typeof item.Data === 'string');
    assert.equal(JSON.parse(item.Data).ShortcutPath, 'ftp://stream.invalid/One.m3u8');
  } finally { returned?.close(); source.close(); await rm(directory, { recursive: true, force: true }); }
});

test('SQLite exchange accepts every Jellyfin-native remote playback protocol', () => {
  const projector = createSqliteExportPathProjector({ sourceContract: fixtureContract });
  for (const value of [
    'ftp://stream.invalid/media.ts',
    'http://stream.invalid/media.m3u8',
    'https://stream.invalid/media.m3u8',
    'rtmp://stream.invalid/live',
    'rtp://239.0.0.1:5004',
    'rtsp://stream.invalid:554/media',
    'udp://239.0.0.1:1234',
  ]) {
    const data = JSON.stringify({ ShortcutPath: value });
    const row = exchangeRow('BaseItems', { Path: value, ChannelId: nativeChannelId, Data: data });
    const projected = projector.projectRow('BaseItems', row);
    assert.deepEqual(nativeTextBytes(projected.Path), Buffer.from(value));
    assert.deepEqual(nativeTextBytes(projected.ChannelId), Buffer.from(nativeChannelId));
    assert.deepEqual(nativeTextBytes(projected.Data), Buffer.from(data));
  }
  const remoteImage = exchangeRow('BaseItemImageInfos', { Path: 'https://images.invalid/poster.jpg' });
  assert.deepEqual(nativeTextBytes(projector.projectRow('BaseItemImageInfos', remoteImage).Path), Buffer.from('https://images.invalid/poster.jpg'));
  assert.throws(() => projector.projectRow('BaseItemImageInfos', exchangeRow('BaseItemImageInfos', {
    Path: 'ftp://images.invalid/poster.jpg',
  })), /storage protocol URL/u);
  assert.throws(() => projector.projectRow('BaseItemImageInfos', exchangeRow('BaseItemImageInfos', {
    Path: 'custom:opaque-image-identity',
  })), /storage protocol URL/u);
  assert.throws(() => projector.projectRow('MediaStreamInfos', exchangeRow('MediaStreamInfos', {
    Path: 'smb:server/share/subtitle.srt',
  })), /storage protocol URL/u);
  assert.throws(() => projector.projectRow('Chapters', exchangeRow('Chapters', {
    ImagePath: 'custom:opaque-chapter-image',
  })), /storage protocol URL/u);
  assert.strictEqual((projector.projectRow('Chapters', exchangeRow('Chapters', {
    ImagePath: 'ImagePath: \u4e2d\u6587 / caf\u00e9',
  })).ImagePath as { string: () => unknown }).string(), 'ImagePath: \u4e2d\u6587 / caf\u00e9');
  assert.throws(() => projector.projectRow('BaseItems', exchangeRow('BaseItems', {
    Path: 'rtsp://stream.invalid/media',
    ChannelId: null,
    Data: null,
  })), /storage protocol URL/u);
});

test('SQLite export rejects credentials in a native remote shortcut URL', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-export-shortcut-userinfo-'));
  const source = new SqliteDatabase(':memory:', { create: true });
  const filename = path.join(directory, 'returned.db');
  try {
    seedAllTables(source);
    source.update('BaseItems', { Id: fixtureIds.BaseItems }, {
      Data: '{"ShortcutPath":"https://user:secret@stream.invalid/One.m3u8"}'
    });
    await assert.rejects(exportCurrentSqlite(source, filename, {
      testOnlyAllowSyntheticEnvelope: true,
      portableMountContract: fixtureContract,
    }), /storage protocol URL/u);
    assert.equal(await absent(filename), true);
  } finally { source.close(); await rm(directory, { recursive: true, force: true }); }
});

test('real pinned Jellyfin fixture exports as a strict directly-readable instance database', {
  skip: !process.env.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE
}, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-export-native-'));
  const source = new SqliteDatabase(process.env.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE!, { readOnly: true, requireMigrationHistory: true });
  let returned: InstanceType<typeof SqliteDatabase> | undefined;
  try {
    await exportCurrentSqlite(source, path.join(directory, 'jellyfin.db'));
    returned = new SqliteDatabase(path.join(directory, 'jellyfin.db'), { readOnly: true, requireMigrationHistory: true });
    const canonical = canonicalNativeSqliteSchema();
    assert.equal(returned.schema.fingerprint, pinnedNativeSqliteSchemaFingerprint);
    assert.deepEqual(returned.schema.ddl, canonical.ddl);
    assert.deepEqual(returned.schema.history, source.schema.history);
    const integrity = returned.database.prepare('PRAGMA integrity_check').all();
    assert.equal(integrity.length, 1);
    assert.equal(integrity[0].integrity_check, 'ok');
    assert.deepEqual(returned.database.prepare('PRAGMA foreign_key_check').all(), []);
    for (const [changedIndex, historicalVersion] of [[0, '3.1.3'], [source.schema.history.length - 1, '12.0.0.0']] satisfies [unknown, unknown][]) {
      const upgradedHistory = source.schema.history.map((row, index) => ({
        ...row,
        ...(index === changedIndex ? { ProductVersion: historicalVersion } : {}),
      }));
      assert.deepEqual(assertPinnedJellyfinEnvelope({
        ...canonical,
        sqliteSequence: source.schema.sqliteSequence,
        history: upgradedHistory,
      }).history, upgradedHistory);
    }
    assert.throws(() => assertPinnedJellyfinEnvelope({
      ...canonical,
      sqliteSequence: source.schema.sqliteSequence,
      history: source.schema.history.slice(0, -1),
    }), /complete pinned Jellyfin migration history/u);
  } finally { returned?.close(); source.close(); await rm(directory, { recursive: true, force: true }); }
});
