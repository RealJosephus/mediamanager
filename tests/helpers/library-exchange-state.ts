import { readNativeRows } from '../../src/database/native-table-reader.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import type { RowProjection } from '../../src/migration/database-transfer.js';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from './listening-port.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { constants } from 'node:fs';
import { copyFile, lstat, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { nativeModel } from '../../src/database/model.js';
import { nativeTextBytes } from '../../src/database/native-text.js';
import { canonicalCell } from '../../src/database/values.js';
import { databaseDigest, getNativeEnvelope } from '../../src/migration/database-transfer.js';
import { nativeGuid } from '../../src/users/native.js';

export type SnapshotDatabase = PostgresDatabase | SqliteDatabase;

export const sha = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
export const idKey = (value: unknown) => String(value).replaceAll('-', '').toLowerCase();
export const databaseFilename = (root: string) => path.join(root, 'data/data/jellyfin.db');
export const unusedPort = () => new Promise<ReturnType<typeof listeningPort>>((resolve, reject) => {
  const server = createServer();
  server.once('error', reject).listen(0, '127.0.0.1', () => {
    const port = listeningPort(server);
    server.close(error => error ? reject(error) : resolve(port));
  });
});
export const portAvailable = (port: number | undefined) => new Promise<boolean>(resolve => {
  const server = createServer();
  server.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
});

export function ownedPath(root: string, filename: string) {
  const resolved = path.resolve(filename), relative = path.relative(path.resolve(root), resolved);
  assert.ok(relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative),
    'Library exchange writes must stay below their private root.');
  return resolved;
}
export async function optionalFile(filename: string | Buffer<ArrayBuffer | SharedArrayBuffer> | URL) {
  try {
    const info = await lstat(filename);
    assert.ok(info.isFile() && !info.isSymbolicLink(), 'Library exchange assets must be ordinary owned files.');
    const bytes = await readFile(filename);
    return { bytes: bytes.length, sha256: sha(bytes) };
  } catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return null; throw error; }
}
export async function stoppedDatabase(filename: string) {
  assert.ok(await optionalFile(filename));
  for (const suffix of ['-wal', '-journal']) {
    const journal = await optionalFile(filename + suffix);
    assert.ok(!journal || journal.bytes === 0, 'A stopped transfer cannot omit pending journal bytes.');
  }
}

// Only the two documented seed rows are removed before the private first boot.
// Every library entity in an exchange is created by an actual scanner.
export function removeSyntheticPreparation(instanceRoot: string, { allowAbsent = false }: { allowAbsent?: boolean } = {}) {
  const database = new SqliteDatabase(databaseFilename(instanceRoot), { requireMigrationHistory: true });
  try {
    const movie = database.rows('BaseItems', { where: { Id: '22222222-2222-2222-2222-222222222222' } });
    const folder = database.rows('BaseItems', { where: { Id: '11111111-1111-1111-1111-111111111111' } });
    if (allowAbsent && !movie.length && !folder.length) return { beforeFirstNativeStartup: true, removed: [] };
    assert.equal(movie.length, 1); assert.equal(folder.length, 1);
    assert.equal(movie[0].Path, 'Z:\\SyntheticMedia\\feature.mkv');
    assert.equal(folder[0].Path, 'Z:\\SyntheticMedia');
    assert.equal(idKey(movie[0].ParentId), idKey(folder[0].Id));
    database.transaction(() => { database.delete('BaseItems', { Id: movie[0].Id }); database.delete('BaseItems', { Id: folder[0].Id }); });
    return { beforeFirstNativeStartup: true, removed: [...movie, ...folder] };
  } finally { database.close(); }
}

const unboundItemRelations = new Set(['CustomItemDisplayPreferences', 'ItemDisplayPreferences', 'MediaSegments', 'TrickplayInfos']);
const itemRelations = nativeModel.tables.flatMap(table => {
  const columns = [...new Set(table.foreignKeys.filter(key => key.table === 'BaseItems').flatMap(key => key.columns))];
  if (table.name === 'BaseItems') columns.unshift('Id');
  if (unboundItemRelations.has(table.name) && !columns.includes('ItemId')) columns.push('ItemId');
  return columns.length ? [{ table, columns }] : [];
});
export async function itemSnapshot(database: SnapshotDatabase, ids: readonly (string | null | undefined)[]) {
  const nativeIds = ids.map(nativeGuid), items: Array<{ id: string; item: Record<string, unknown> | null | import('../../src/database/postgres-item-query-contracts.js').NativeItemRow | import('../../src/database/sqlite.js').SqliteRow; dataHex: null | string }> = [], relations: Record<string, unknown> = {};
  for (const id of nativeIds) {
    const [item] = await readNativeRows(database, 'BaseItems', { where: { Id: id } });
    const [raw] = await readNativeRows(database, 'BaseItems', { where: { Id: id }, columns: ['Data'], consumer: 'exchange' });
    items.push({ id: idKey(id), item: item ?? null, dataHex: raw?.Data == null ? null : nativeTextBytes(raw.Data).toString('hex') });
  }
  for (const { table, columns } of itemRelations) {
    const rows = await readNativeRows(database, table.name, { whereAny: Object.fromEntries(columns.map(column => [column, nativeIds] as const)), consumer: 'exchange' });
    relations[table.name] = rows.map((row) => table.columns.map(column => canonicalCell(row[column.name])));
  }
  return { items, relations };
}
export function assertRemoved(snapshot: Awaited<ReturnType<typeof itemSnapshot>>, id: string) {
  assert.deepEqual(snapshot.items, [{ id: idKey(id), item: null, dataHex: null }]);
  for (const [table, rows] of Object.entries(snapshot.relations)) assert.deepEqual(rows, [], `${table} must not retain a deleted item reference.`);
}
export async function completeSnapshot(database: SnapshotDatabase, { signal, rowTransform }: { signal?: AbortSignal; rowTransform?: RowProjection } = {}) {
  signal?.throwIfAborted();
  const envelope = await getNativeEnvelope(database), tables = await databaseDigest(database, { signal, rowTransform });
  assert.deepEqual(tables.map(table => table.name), nativeModel.tables.map(table => table.name));
  if (database.dialect === 'sqlite') {
    assert.deepEqual(database.schema.tables.map((table) => table.name).sort(),
      [...nativeModel.tables.map(table => table.name), '__EFMigrationsHistory', '__EFMigrationsLock'].sort());
    assert.deepEqual(database.database.prepare('SELECT * FROM "__EFMigrationsLock"').all(), []);
  }
  signal?.throwIfAborted();
  return { tables, migrationHistory: envelope.history.map(row => ({ ...row })),
    sqliteSequence: envelope.sqliteSequence.map(row => ({ ...row })),
    nativeSchemaFingerprint: envelope.fingerprint };
}
export async function installStoppedExport({ root, instanceRoot, exported }: { root: string; instanceRoot: string; exported: string }) {
  const destination = ownedPath(root, databaseFilename(instanceRoot)); ownedPath(root, exported);
  await stoppedDatabase(destination); await stoppedDatabase(exported);
  await rename(destination, ownedPath(root, path.join(root, 'native-before-node-export.db')));
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { await unlink(ownedPath(root, destination + suffix)); } catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
  }
  await copyFile(exported, destination, constants.COPYFILE_EXCL);
  assert.deepEqual(await optionalFile(destination), await optionalFile(exported));
}
