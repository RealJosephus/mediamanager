import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { constants } from 'node:fs';
import type { BigIntStats, PathLike } from 'node:fs';
import { access, link, lstat, open, realpath, stat, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { failureProperty, operationFailure, withCleanup } from '../core/operation-failure.js';
import { nativeModel, quoteIdentifier as q } from '../database/model.js';
import type { NativeTable } from '../database/model.js';
import { nativeInsertionOrderedTables } from '../database/native-relation-order.js';
import type { NativeRelationPage, NativeRelationScanOptions } from '../database/native-relation-order.js';
import {
  assertPinnedNativeEnvelope,
  pinnedNativeDataMigrationProductVersion,
  pinnedNativeSqliteMigrationHistory,
  pinnedNativeSqliteSchemaFingerprint,
  serializeNativeEnvelope,
} from '../database/native-envelope.js';
import type { NativeEnvelope } from '../database/native-envelope.js';
import { installNativeEnvelopeSchema, validateNativeEnvelope } from '../database/native-envelope-sqlite.js';
import { canonicalInstanceBinding, canonicalTransferReceipt } from '../database/postgres.js';
import type { InstanceBinding, PostgresDatabase, TransferReceipt } from '../database/postgres.js';
import type { PostgresRowsOptions } from '../database/postgres-contracts.js';
import { verifyPostgresTransferContract } from '../database/postgres-transfer-contract.js';
import { acquirePostgresWriteLock, releasePostgresWriteLock } from '../database/postgres-write-lock.js';
import { SqliteDatabase } from '../database/sqlite.js';
import { readNativeRows } from '../database/native-table-reader.js';
import { canonicalNativeSqliteSchema } from '../database/sqlite-schema.js';
import { canonicalCell, encodeValue } from '../database/values.js';
import { assertPortableMountRetarget, canonicalPortableMountContract, readPortableMountContract,
  serializePortableMountContract, writePortableMountContract } from '../storage/portable-mount-contract.js';
import type { PortableMountContract } from '../storage/portable-mount-contract.js';
import { instancePathApi } from './instance-paths.js';
import { acquireOperationLease } from './operation-lease.js';
import type { OperationLease } from './operation-lease.js';
import { createSqliteExportPathProjector, rewriteSqliteExportPaths } from './sqlite-export-paths.js';
import type { ExchangeRow, InstanceStatePaths, PathProjectionStatistics } from './sqlite-export-paths.js';

export const postgresCommitOutcomeUnknownCode = 'POSTGRES_COMMIT_OUTCOME_UNKNOWN';

type FileIdentity = Readonly<Pick<BigIntStats, 'dev' | 'ino'>>;
type SqliteTransferDatabase = Pick<SqliteDatabase, 'dialect' | 'filename' | 'database' | 'preflight' | 'rows' |
  'relationRowsInInsertionOrder' | 'insertBatch'> & { migrationFileIdentity?: FileIdentity };
type PostgresTransferDatabase = Pick<PostgresDatabase, 'dialect' | 'schemaName' | 'controlSchema' | 'client'
  | 'connectionSession' | 'inTransaction' | 'preflight' | 'databaseIdentity' | 'getState' | 'setState'
  | 'readNativeEnvelope' | 'writeNativeEnvelope' | 'sequenceState' | 'resetSequences'
  | 'readInstanceBinding' | 'writeInstanceBinding' | 'readTransferReceipt' | 'writeTransferReceipt'
  | 'rows' | 'relationRowsInInsertionOrder' | 'insertBatch'>
  & Partial<Pick<PostgresDatabase, 'transaction' | 'withConnection' | 'assertTransferTargetOwnership'>>
  & { discardConnection(error?: unknown): void };
export type TransferDatabase = SqliteTransferDatabase | PostgresTransferDatabase;
export interface ExchangeReader {
  rows(table: string, options: PostgresRowsOptions & { consumer: 'exchange' }): ExchangeRow[] | Promise<ExchangeRow[]>;
  relationRowsInInsertionOrder(table: string, options: NativeRelationScanOptions): Promise<NativeRelationPage<ExchangeRow>>;
}
export type RowProjection = (table: string, row: ExchangeRow) => ExchangeRow;
export type TableDigest = TransferReceipt['sourceTables'][number];
type BatchOptions = { batchSize?: number; signal?: AbortSignal };
type DigestOptions = BatchOptions & { rowTransform?: RowProjection };
type DigestScanOptions = BatchOptions & { batchSize: number; tables?: readonly NativeTable[] };
type TransferCursor = { kind: 'insertion'; position: bigint | undefined } | { kind: 'primary-key'; key: ExchangeRow };
type TransferPage = { rows: ExchangeRow[]; more: boolean; after?: TransferCursor };

type SqliteSchema = ReturnType<SqliteDatabase['preflight']>;
type SqliteEnvelope = ReturnType<typeof canonicalNativeSqliteSchema> & Pick<SqliteSchema, 'history' | 'sqliteSequence'>;
export type TransferEnvelope = NativeEnvelope | SqliteEnvelope;
type TransferIdentity =
  | { dialect: 'postgres'; database: Awaited<ReturnType<PostgresDatabase['databaseIdentity']>>; schema: string }
  | { dialect: 'sqlite'; filename: string };
type ReceiptOptions = {
  tables: TableDigest[];
  envelope: TransferEnvelope;
  instanceBinding: InstanceBinding | null;
  portableMountContract: PortableMountContract | null;
  sourceIdentity: TransferIdentity;
  targetIdentity: TransferIdentity;
};
export interface DatabaseTransferResult {
  tables: TableDigest[];
  nativeSchemaFingerprint: string;
  migrationHistory: TransferEnvelope['history'];
  sqliteSequence: TransferEnvelope['sqliteSequence'];
  verified: true;
}
export interface InstanceRelocation {
  instanceStatePaths: InstanceStatePaths;
  targetInstanceStatePaths: InstanceStatePaths;
}
export interface DatabaseTransferOptions extends BatchOptions {
  instanceBinding?: unknown;
  portableMountContract?: unknown;
  relocation?: InstanceRelocation;
  readSourceSnapshot?(source: TransferDatabase): unknown;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const failureAggregate = (reason: unknown, cleanupErrors: readonly unknown[], message: string) =>
  operationFailure([reason, ...cleanupErrors], message);
const nullCell = Object.freeze(['null']);
const trueCell = Object.freeze(['boolean', true]);
const falseCell = Object.freeze(['boolean', false]);
const canonicalRow = (table: NativeTable, row: ExchangeRow) => JSON.stringify(table.columns.map(column => {
  const value = row[column.name];
  return value === null ? nullCell : value === true ? trueCell : value === false ? falseCell : canonicalCell(value);
}));
const sqliteCompanionSuffixes = ['', '-journal', '-wal', '-shm'];
export {
  pinnedNativeDataMigrationProductVersion,
  pinnedNativeSqliteMigrationHistory,
  pinnedNativeSqliteSchemaFingerprint,
};
const pathIdentity = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
const sameFile = (left: FileIdentity, right: FileIdentity) => left.dev === right.dev && left.ino === right.ino;
const sameFileGeneration = (left: BigIntStats, right: BigIntStats) => sameFile(left, right)
  && left.size === right.size
  && left.mtimeNs === right.mtimeNs
  && left.ctimeNs === right.ctimeNs;

function migrationFilename(filename: PathLike): string {
  if (typeof filename !== 'string') throw new TypeError('A migration SQLite filename must be a string');
  return filename;
}

async function releasePostgresSourceSnapshotLock(database: PostgresTransferDatabase): Promise<void> {
  try { await releasePostgresWriteLock(database); }
  catch (error) {
    if (typeof database.discardConnection === 'function') database.discardConnection(error);
    throw error;
  }
}

async function prospectivePhysicalPath(filename: string): Promise<string> {
  const resolved = path.resolve(filename);
  try { return pathIdentity(await realpath(resolved)); }
  catch (error) {
    if (failureProperty(error, 'code') !== 'ENOENT') throw error;
    return pathIdentity(path.join(await realpath(path.dirname(resolved)), path.basename(resolved)));
  }
}

async function assertNamedFileIdentity(filename: string, expected: FileIdentity, label: string): Promise<BigIntStats> {
  const actual = await optionalRegularFile(filename, label);
  if (!actual || !sameFile(actual, expected)) throw new Error(`${label} changed identity`);
  return actual;
}

async function assertNamedFileGeneration(filename: string, expected: BigIntStats, label: string): Promise<BigIntStats> {
  const actual = await optionalRegularFile(filename, label);
  if (!actual || !sameFileGeneration(actual, expected)) throw new Error(`${label} changed while it was being verified`);
  return actual;
}

async function removeOwnedFile(filename: string, expected: FileIdentity, label: string): Promise<void> {
  const actual = await optionalRegularFile(filename, label);
  if (!actual) return;
  if (!sameFile(actual, expected)) throw new Error(`${label} changed identity before cleanup`);
  await unlink(filename);
}

async function assertSqliteSourceIsolation(source: TransferDatabase, destination: string, staging: string): Promise<void> {
  if (source.dialect !== 'sqlite' || source.filename === ':memory:') return;
  const sourcePath = path.resolve(migrationFilename(source.filename));
  const [physicalSource, sourceMetadata] = await Promise.all([
    realpath(sourcePath).then(pathIdentity),
    stat(sourcePath, { bigint: true })
  ]);
  const candidates = [destination, ...sqliteCompanionSuffixes.map(suffix => `${staging}${suffix}`)];
  for (const candidate of candidates) {
    const physicalCandidate = await prospectivePhysicalPath(candidate);
    if (physicalCandidate === physicalSource) {
      throw new Error('SQLite migration source collides with its export target or private staging');
    }
    let candidateMetadata: BigIntStats | undefined;
    try { candidateMetadata = await stat(candidate, { bigint: true }); }
    catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
    if (candidateMetadata && sameFile(candidateMetadata, sourceMetadata)) {
      throw new Error('SQLite migration source is hard-linked to its export target or private staging');
    }
  }
}

async function optionalRegularFile(filename: string, label: string): Promise<BigIntStats | null> {
  let metadata: BigIntStats;
  try { metadata = await lstat(filename, { bigint: true }); }
  catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return null; throw error; }
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`${label} is not a regular file`);
  return metadata;
}

async function removePrivateSqliteStaging(staging: string, expectedMainIdentity?: FileIdentity): Promise<void> {
  const failures: unknown[] = [];
  if (expectedMainIdentity) {
    try { await assertNamedFileIdentity(staging, expectedMainIdentity, 'Migration staging file'); }
    catch (error) { throw new Error('Migration staging identity changed before cleanup', { cause: error }); }
  }
  for (const suffix of sqliteCompanionSuffixes) {
    const filename = `${staging}${suffix}`;
    try {
      if (await optionalRegularFile(filename, `Migration staging entry ${path.basename(filename)}`)) await unlink(filename);
    } catch (error) { failures.push(error); }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Migration staging cleanup failed');
}

async function recoverPrivateSqliteStaging(staging: string, destination: string): Promise<BigIntStats | null> {
  const [stagingMetadata, destinationMetadata] = await Promise.all([
    optionalRegularFile(staging, 'Migration staging file'),
    optionalRegularFile(destination, 'Migration target')
  ]);
  if (stagingMetadata && destinationMetadata
    && !sameFile(stagingMetadata, destinationMetadata)) {
    throw new Error('Migration staging file conflicts with the existing target');
  }
  if (!destinationMetadata || stagingMetadata) await removePrivateSqliteStaging(staging);
  else {
    // The main staging link was already removed; clean only exact SQLite
    // companions left by the same deterministic private staging name.
    for (const suffix of sqliteCompanionSuffixes.slice(1)) {
      const filename = `${staging}${suffix}`;
      if (await optionalRegularFile(filename, `Migration staging entry ${path.basename(filename)}`)) await unlink(filename);
    }
  }
  return destinationMetadata;
}

export async function databaseDigest(database: ExchangeReader, { batchSize = 128, signal, rowTransform }: DigestOptions = {}): Promise<TableDigest[]> {
  const [tables] = await databaseDigests(database, [rowTransform], { batchSize, signal });
  return tables;
}

/** Read one stable database snapshot for both the raw and projected digests.
 * A projection returns the original row only when its cells are unchanged. */
export async function databaseDigestWithProjection(database: ExchangeReader, projectRow: RowProjection, { signal }: Pick<BatchOptions, 'signal'> = {}) {
  if (typeof projectRow !== 'function') throw new TypeError('A database digest projection is required');
  const [tables, projectedTables] = await databaseDigests(database, [undefined, projectRow], { batchSize: 128, signal });
  return { tables, projectedTables };
}

async function databaseDigests(database: ExchangeReader, transforms: readonly (RowProjection | undefined)[], {
  batchSize, signal, tables = nativeModel.tables
}: DigestScanOptions): Promise<TableDigest[][]> {
  if (transforms.some(transform => transform !== undefined && typeof transform !== 'function')) throw new TypeError('rowTransform must be a function');
  const results: TableDigest[][] = transforms.map(() => []);
  for (const table of tables) {
    signal?.throwIfAborted();
    const hashes = transforms.map(() => createHash('sha256'));
    const line = (row: ExchangeRow) => `${canonicalRow(table, row)}\n`;
    let count = 0;
    let after: TransferCursor | undefined;
    for (;;) {
      signal?.throwIfAborted();
      const page = await transferBatch(database, table, batchSize, after);
      const batch = page.rows;
      for (const original of batch) {
        let unchanged: string | undefined;
        for (let index = 0; index < transforms.length; index++) {
          const transform = transforms[index];
          const row = transform ? transform(table.name, original) : original;
          hashes[index].update(row === original ? (unchanged ??= line(original)) : line(row));
        }
      }
      count += batch.length;
      if (!page.more) break;
      after = page.after;
    }
    for (const [index, hash] of hashes.entries()) {
      results[index].push({ name: table.name, rows: count, sha256: hash.digest('hex') });
    }
  }
  return results;
}

async function transferBatch(database: ExchangeReader, table: NativeTable, batchSize: number,
  after: TransferCursor | undefined): Promise<TransferPage> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new TypeError('Invalid migration batch size');
  batchSize = Math.min(batchSize, 128);
  if (nativeInsertionOrderedTables.includes(table.name)) {
    const page = await database.relationRowsInInsertionOrder(table.name, {
      limit: batchSize, after: after?.kind === 'insertion' ? after.position : undefined, consumer: 'exchange',
    });
    return { rows: page.rows, more: page.rows.length === batchSize, after: { kind: 'insertion', position: page.after } };
  }
  const rows = await database.rows(table.name, {
    limit: batchSize, consumer: 'exchange', ...(after?.kind === 'primary-key' ? { after: after.key } : {}),
  });
  return { rows, more: rows.length === batchSize,
    after: rows.length ? { kind: 'primary-key', key: Object.fromEntries(table.primaryKey.map(key => [key, rows[rows.length - 1][key]])) } : undefined };
}

function portablePathAuditTransform(contract: PortableMountContract): RowProjection {
  const projector = createSqliteExportPathProjector({ sourceContract: contract, targetContract: contract });
  return (tableName, row) => {
    projector.projectRow(tableName, row);
    return row;
  };
}

export function assertPinnedJellyfinEnvelope(value: unknown): NativeEnvelope {
  return assertPinnedNativeEnvelope(validateNativeEnvelope(value));
}

async function transferIdentity(database: TransferDatabase): Promise<TransferIdentity> {
  if (database.dialect === 'postgres') {
    return { dialect: 'postgres', database: await database.databaseIdentity(), schema: database.schemaName };
  }
  const filename = database.filename === ':memory:' ? ':memory:' : path.resolve(migrationFilename(database.filename));
  return { dialect: 'sqlite', filename };
}

function transferReceipt({ tables, envelope, instanceBinding, portableMountContract, sourceIdentity, targetIdentity }: ReceiptOptions): TransferReceipt {
  return canonicalTransferReceipt({
    sourceTables: tables,
    nativeEnvelopeSha256: sha256(serializeNativeEnvelope(envelope)),
    portableMountContractSha256: portableMountContract === null
      ? null : sha256(serializePortableMountContract(portableMountContract)),
    instanceBinding,
    sourceIdentitySha256: sha256(JSON.stringify(sourceIdentity)),
    targetIdentitySha256: sha256(JSON.stringify(targetIdentity))
  });
}

function transferResult(tables: TableDigest[], envelope: TransferEnvelope): DatabaseTransferResult {
  return {
    tables,
    nativeSchemaFingerprint: envelope.fingerprint,
    migrationHistory: envelope.history,
    sqliteSequence: envelope.sqliteSequence,
    verified: true
  };
}

export async function getNativeEnvelope(database: Pick<SqliteTransferDatabase, 'dialect' | 'preflight'> |
  Pick<PostgresTransferDatabase, 'dialect' | 'readNativeEnvelope' | 'sequenceState'>): Promise<TransferEnvelope> {
  if (database.dialect === 'sqlite') {
    const schema = database.preflight();
    const canonical = canonicalNativeSqliteSchema(schema.canonicalFingerprint);
    return { ...canonical, history: schema.history, sqliteSequence: schema.sqliteSequence };
  }
  const value = await database.readNativeEnvelope();
  if (!value) throw new Error('PostgreSQL migration source native SQLite envelope is missing');
  // An uncalled PostgreSQL sequence has no live SQLite high-water equivalent,
  // but the imported SQLite envelope can still distinguish an absent
  // sqlite_sequence row from an explicitly persisted seq=0 row. Retain that
  // immutable baseline, overlay every consumed PostgreSQL high-water, and take
  // the maximum defensively so an externally reset sequence cannot regress an
  // export that Jellyfin may later continue.
  const byName = new Map(value.sqliteSequence.map(entry => [entry.name, { ...entry }]));
  for (const entry of await database.sequenceState()) {
    const baseline = byName.get(entry.name);
    if (!baseline || BigInt(entry.seq) > BigInt(baseline.seq)) byName.set(entry.name, { ...entry });
  }
  const sqliteSequence = [...byName.values()].sort((left, right) => left.name < right.name ? -1
    : left.name > right.name ? 1 : 0);
  return { ...value, sqliteSequence };
}

// SQLITE_FULL can roll the transaction back itself. A second ROLLBACK
// would hide the disk failure from both the local operator and SSH sender.
function rollbackSqliteWrite(database: DatabaseSync, failure: unknown): never {
  if (database.isTransaction) {
    try { database.exec('ROLLBACK'); }
    catch (cleanup) { throw failureAggregate(failure, [cleanup], 'SQLite write and rollback failed'); }
  }
  throw failure;
}

export async function createSqliteTarget(filename: string, input: unknown): Promise<SqliteDatabase & { migrationFileIdentity: FileIdentity }> {
  const envelope = validateNativeEnvelope(input);
  let reserved: FileHandle | undefined;
  try { reserved = await open(filename, 'wx+', 0o600); }
  catch (error) { if (failureProperty(error, 'code') === 'EEXIST') throw new Error('Migration target already exists'); throw error; }
  let database: DatabaseSync | undefined, target: SqliteDatabase | undefined, identity: BigIntStats | undefined;
  try {
    identity = await reserved.stat({ bigint: true });
    await assertNamedFileIdentity(filename, identity, 'Reserved migration target');
    database = new DatabaseSync(filename);
    await assertNamedFileIdentity(filename, identity, 'Opened migration target');
    try {
      database.exec('BEGIN');
      installNativeEnvelopeSchema(database, envelope.ddl);
      database.exec('COMMIT');
    } catch (failure) { rollbackSqliteWrite(database, failure); }
    await assertNamedFileIdentity(filename, identity, 'Initialized migration target');
    database.close();
    database = undefined;
    target = new SqliteDatabase(filename);
    await assertNamedFileIdentity(filename, identity, 'Reopened migration target');
    await reserved.close();
    reserved = undefined;
    return Object.assign(target, { migrationFileIdentity: Object.freeze({ dev: identity.dev, ino: identity.ino }) });
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    if (target) { try { target.close(); } catch (cleanupError) { cleanupErrors.push(cleanupError); } }
    if (reserved) { try { await reserved.close(); } catch (cleanupError) { cleanupErrors.push(cleanupError); } }
    if (database) { try { database.close(); } catch (cleanupError) { cleanupErrors.push(cleanupError); } }
    if (identity) {
      try { await removeOwnedFile(filename, identity, 'Migration target'); }
      catch (cleanupError) { cleanupErrors.push(cleanupError); }
    }
    if (cleanupErrors.length) throw failureAggregate(error, cleanupErrors, 'SQLite target creation and cleanup failed');
    throw error;
  }
}

async function writeEnvelope(target: TransferDatabase, envelope: TransferEnvelope): Promise<void> {
  if (target.dialect === 'postgres') {
    const persisted = await target.writeNativeEnvelope(envelope);
    await target.resetSequences(persisted.sqliteSequence);
    return;
  }
  const hasHistory = target.database.prepare("SELECT name FROM sqlite_schema WHERE name = '__EFMigrationsHistory'").get();
  if (envelope.history.length && !hasHistory) throw new Error('Target lacks the original EF migration history table');
  if (hasHistory) for (const row of envelope.history) target.database.prepare('INSERT INTO "__EFMigrationsHistory" ("MigrationId", "ProductVersion") VALUES (?, ?)').run(row.MigrationId, row.ProductVersion);
  target.database.exec('DELETE FROM sqlite_sequence');
  for (const sequence of envelope.sqliteSequence) {
    const value = sequence.seq;
    if (value === null) throw new TypeError('Cannot convert null to a BigInt');
    const seq = BigInt(value instanceof Uint8Array ? String(value) : value);
    target.database.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(sequence.name, seq);
  }
}

/** Copy a stopped, isolated source into an empty target; never mutate the source. */
export async function transferDatabase(source: TransferDatabase, target: TransferDatabase,
  options: DatabaseTransferOptions = {}): Promise<DatabaseTransferResult> {
  if (!options || typeof options !== 'object' || Array.isArray(options)
    || Object.keys(options).some(key => !['batchSize', 'signal', 'instanceBinding', 'portableMountContract', 'readSourceSnapshot', 'relocation'].includes(key))) {
    throw new TypeError('Invalid database transfer options');
  }
  const { batchSize = 128, signal, instanceBinding, portableMountContract, readSourceSnapshot, relocation } = options;
  if (source === target) throw new Error('Source and target must differ');
  if (readSourceSnapshot !== undefined && (typeof readSourceSnapshot !== 'function' ||
      source.dialect !== 'postgres' || target.dialect !== 'sqlite')) throw new TypeError('Invalid PostgreSQL snapshot reader');
  // Transaction control below is intentionally manual so the source snapshot
  // can end before the target commits. Pin every PostgreSQL root first; a
  // PostgreSQL-to-PostgreSQL transfer therefore holds two independent sessions.
  if (source.dialect === 'postgres' && !source.connectionSession
    && typeof source.withConnection === 'function') {
    return source.withConnection(session => transferDatabase(session, target, options));
  }
  if (target.dialect === 'postgres' && !target.connectionSession
    && typeof target.withConnection === 'function') {
    return target.withConnection(session => transferDatabase(source, session, options));
  }
  if ((source.dialect === 'sqlite' ? source.database.isTransaction : source.inTransaction) || (target.dialect === 'sqlite' ? target.database.isTransaction : target.inTransaction)) throw new Error('Migration requires exclusive connections outside transactions');
  if (target.dialect === 'sqlite' && target.migrationFileIdentity) {
    await assertNamedFileIdentity(migrationFilename(target.filename), target.migrationFileIdentity, 'Migration target');
  }
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error('Invalid migration batch size');
  if (source.dialect === 'postgres' && instanceBinding !== undefined) throw new Error('A PostgreSQL source instance binding cannot be overridden');
  const requestedBinding = instanceBinding === undefined ? null : canonicalInstanceBinding(instanceBinding);
  if (requestedBinding && target.dialect !== 'postgres') throw new Error('An instance binding can only be written to a PostgreSQL target');
  const requestedMountContract = portableMountContract === undefined ? null : canonicalPortableMountContract(portableMountContract);
  if (requestedMountContract && target.dialect !== 'postgres') {
    throw new Error('A portable VFS mount contract can only be written to a PostgreSQL target');
  }
  const sqliteSource = source.dialect === 'sqlite';
  if (relocation !== undefined && (!sqliteSource || target.dialect !== 'postgres' || !requestedMountContract ||
    !relocation?.instanceStatePaths || !relocation.targetInstanceStatePaths))
    throw new TypeError('An instance import requires both state roots and an explicit mount contract.');
  // Hash and insert the same projected rows, even in compact mode. The
  // stopped SQLite file is never edited. Keep all media identities intact.
  const relocate = relocation && createSqliteExportPathProjector({
    sourceContract: requestedMountContract, instanceStatePaths: relocation.instanceStatePaths,
    targetInstanceStatePaths: relocation.targetInstanceStatePaths,
  }).projectRow;
  if (!sqliteSource) {
    await source.preflight();
    await target.preflight();
  }
  if (source.dialect === 'postgres' && target.dialect === 'postgres') {
    const sourceDatabase = await source.databaseIdentity();
    const targetDatabase = await target.databaseIdentity();
    if (source.schemaName === target.schemaName && JSON.stringify(sourceDatabase) === JSON.stringify(targetDatabase)) {
      throw new Error('Source and target PostgreSQL connections must not address the same database schema');
    }
  }
  let sourceBinding = requestedBinding;
  let transferMountContract = requestedMountContract;
  let sourceTransaction = false;
  let sourceSnapshotLock = false;
  let targetTransaction = false;
  const commitPostgres = async (target: PostgresTransferDatabase) => {
    // A lost acknowledgement can follow a durable commit. Reconnect and
    // verify its receipt instead of issuing a speculative rollback.
    targetTransaction = false;
    try { await target.client.query('COMMIT'); }
    catch (cause) {
      target.discardConnection?.(cause);
      throw Object.assign(new Error(`PostgreSQL COMMIT outcome is unknown: ${failureProperty(cause, 'message')}`, { cause }), { code: postgresCommitOutcomeUnknownCode });
    } finally { target.inTransaction = false; }
  };
  try {
    if (source.dialect === 'postgres') {
      await acquirePostgresWriteLock(source, { signal });
      sourceSnapshotLock = true;
    }
    sourceTransaction = true;
    if (source.dialect === 'sqlite') source.database.exec('BEGIN');
    else {
      source.inTransaction = true;
      await source.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    }
    if (source.dialect === 'postgres') {
      const postgresSourceContract = await verifyPostgresTransferContract(source, {
        requirePinnedEnvelope: false,
        requirePortableMountContract: false,
      });
      sourceBinding = postgresSourceContract.instanceBinding;
      const sourceMountContract = postgresSourceContract.portableMountContract;
      if (sourceMountContract && requestedMountContract
        && serializePortableMountContract(sourceMountContract) !== serializePortableMountContract(requestedMountContract)) {
        throw new Error('Explicit portable VFS mount contract differs from persisted PostgreSQL source state');
      }
      transferMountContract = sourceMountContract ?? requestedMountContract;
    }
    // The contract envelope is immutable provenance, while sequence high-water
    // is live PostgreSQL state. Capture it only after the repeatable-read
    // snapshot exists and while the runtime writer boundary is still held.
    // The SQLite envelope validates the source inside this read transaction.
    // Validate the target after that check and before starting its writes.
    const envelope = await getNativeEnvelope(source);
    if (sqliteSource) await target.preflight();
    if (sourceSnapshotLock && source.dialect === 'postgres') {
      sourceSnapshotLock = false;
      await releasePostgresSourceSnapshotLock(source);
    }
    if (readSourceSnapshot) await readSourceSnapshot(source);
    let auditedMountContract = target.dialect === 'postgres' ? transferMountContract : null;
    const sourceTables = await databaseDigest(source, {
      batchSize,
      signal,
      rowTransform: relocate ?? (auditedMountContract ? portablePathAuditTransform(auditedMountContract) : undefined),
    });
    const sourceIdentity = await transferIdentity(source);
    if (target.dialect === 'sqlite') {
      targetTransaction = true;
      target.database.exec('BEGIN IMMEDIATE');
      target.database.exec('PRAGMA defer_foreign_keys = ON');
    }
    else {
      targetTransaction = true;
      target.inTransaction = true;
      await target.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await target.client.query("SET LOCAL lock_timeout = '5000ms'");
      await target.client.query('SET CONSTRAINTS ALL DEFERRED');
    }
    let receipt: TransferReceipt | undefined;
    if (target.dialect === 'postgres') {
      await target.client.query(`LOCK TABLE ${nativeModel.tables.map((table) => q(table.name)).join(', ')} IN ACCESS EXCLUSIVE MODE`);
      await target.client.query(`LOCK TABLE ${q(target.controlSchema)}.state IN EXCLUSIVE MODE`);
      // Recheck identity after acquiring all target locks. Source hashing can
      // run for a long time between opening the target and writing its data.
      await target.assertTransferTargetOwnership?.();
      const targetBinding = await target.readInstanceBinding();
      if (targetBinding && !same(targetBinding, sourceBinding)) {
        throw new Error('PostgreSQL migration target has a different instance binding');
      }
      const storedMountContract = await readPortableMountContract(target);
      if (transferMountContract && storedMountContract
        && serializePortableMountContract(storedMountContract) !== serializePortableMountContract(transferMountContract)) {
        throw new Error('PostgreSQL migration target has a different portable VFS mount contract');
      }
      const receiptMountContract = transferMountContract ?? storedMountContract;
      if (receiptMountContract && (!auditedMountContract
        || serializePortableMountContract(auditedMountContract) !== serializePortableMountContract(receiptMountContract))) {
        const auditedTables = await databaseDigest(source, {
          batchSize,
          signal,
          rowTransform: portablePathAuditTransform(receiptMountContract),
        });
        if (!same(auditedTables, sourceTables)) {
          throw new Error('Migration source changed while auditing its portable media paths');
        }
        auditedMountContract = receiptMountContract;
      }
      receipt = transferReceipt({
        tables: sourceTables,
        envelope,
        instanceBinding: sourceBinding,
        portableMountContract: receiptMountContract,
        sourceIdentity,
        targetIdentity: await transferIdentity(target)
      });
      const committed = await target.readTransferReceipt();
      if (committed) {
        if (!same(committed, receipt)) throw new Error('PostgreSQL migration target has a different transfer receipt');
        const actualBinding = await target.readInstanceBinding();
        const actualEnvelope = await getNativeEnvelope(target);
        const actualMountContract = await readPortableMountContract(target);
        const actualTables = await databaseDigest(target, { batchSize, signal });
        if (!same(actualBinding, sourceBinding)
          || serializeNativeEnvelope(actualEnvelope) !== serializeNativeEnvelope(envelope)
          || (actualMountContract === null) !== (receiptMountContract === null)
          || actualMountContract && serializePortableMountContract(actualMountContract)
            !== serializePortableMountContract(receiptMountContract)
          || !same(actualTables, sourceTables)) {
          throw new Error('PostgreSQL migration target no longer matches its committed transfer receipt');
        }
        if (source.dialect === 'sqlite') source.database.exec('ROLLBACK');
        else await source.client.query('ROLLBACK');
        sourceTransaction = false;
        if (source.dialect === 'postgres') source.inTransaction = false;
        await target.client.query('ROLLBACK');
        targetTransaction = false;
        target.inTransaction = false;
        return transferResult(sourceTables, envelope);
      }
    }
    for (const table of nativeModel.tables) {
      if ((await readNativeRows(target, table.name, { limit: 1 })).length) throw new Error(`Migration target is not empty: ${table.name}`);
    }
    const tables: TableDigest[] = [];
    for (const table of nativeModel.tables) {
      signal?.throwIfAborted();
      let count = 0;
      let after: TransferCursor | undefined;
      const hash = createHash('sha256');
      for (;;) {
        signal?.throwIfAborted();
        const page = await transferBatch(source, table, batchSize, after);
        const batch = relocate ? page.rows.map(row => relocate(table.name, row)) : page.rows;
        for (const row of batch) {
          for (const column of table.columns) encodeValue(column, row[column.name], target.dialect);
          hash.update(`${canonicalRow(table, row)}\n`);
        }
        if (batch.length) await target.insertBatch(table.name, batch);
        count += batch.length;
        if (!page.more) break;
        after = page.after;
      }
      tables.push({ name: table.name, rows: count, sha256: hash.digest('hex') });
    }
    if (!same(tables, sourceTables)) throw new Error('Migration source changed within its repeatable-read snapshot');
    await writeEnvelope(target, envelope);
    if (target.dialect === 'postgres' && sourceBinding) await target.writeInstanceBinding(sourceBinding);
    if (target.dialect === 'postgres' && transferMountContract) {
      await writePortableMountContract(target, transferMountContract);
    }
    const actual = await databaseDigest(target, { batchSize, signal });
    if (!same(actual, sourceTables)) {
      throw new Error('Full field-by-field migration digest mismatch');
    }
    if (target.dialect === 'sqlite' && target.database.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Target foreign key violations');
    if (target.dialect === 'sqlite' && target.migrationFileIdentity) {
      await assertNamedFileIdentity(migrationFilename(target.filename), target.migrationFileIdentity, 'Migration target');
    }
    if (target.dialect === 'postgres') {
      await target.writeTransferReceipt(receipt);
    }
    if (source.dialect === 'sqlite') source.database.exec('ROLLBACK');
    else await source.client.query('ROLLBACK');
    sourceTransaction = false;
    if (source.dialect === 'postgres') source.inTransaction = false;
    if (target.dialect === 'sqlite') {
      target.database.exec('COMMIT');
      targetTransaction = false;
      if (target.migrationFileIdentity) await assertNamedFileIdentity(migrationFilename(target.filename), target.migrationFileIdentity, 'Migration target');
    } else await commitPostgres(target);
    if (target.dialect === 'postgres') target.inTransaction = false;
    return transferResult(sourceTables, envelope);
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    if (targetTransaction) {
      try { if (target.dialect === 'sqlite') target.database.exec('ROLLBACK'); else await target.client.query('ROLLBACK'); }
      catch (rollbackError) {
        if (target.dialect === 'postgres') target.discardConnection?.(rollbackError);
        rollbackErrors.push(rollbackError);
      } finally {
        if (target.dialect === 'postgres') target.inTransaction = false;
      }
    }
    if (sourceTransaction) {
      try { if (source.dialect === 'sqlite') source.database.exec('ROLLBACK'); else await source.client.query('ROLLBACK'); }
      catch (rollbackError) {
        if (source.dialect === 'postgres') source.discardConnection?.(rollbackError);
        rollbackErrors.push(rollbackError);
      } finally {
        if (source.dialect === 'postgres') source.inTransaction = false;
      }
    }
    if (sourceSnapshotLock && source.dialect === 'postgres') {
      sourceSnapshotLock = false;
      try { await releasePostgresSourceSnapshotLock(source); }
      catch (releaseError) { rollbackErrors.push(releaseError); }
    }
    if (rollbackErrors.length) throw failureAggregate(error, rollbackErrors, 'Database transfer and rollback failed');
    throw error;
  } finally {
    if (source.dialect === 'postgres') source.inTransaction = false;
    if (target.dialect === 'postgres') target.inTransaction = false;
  }
}

const sqliteExportOptionNames = new Set([
  'batchSize', 'signal', 'instanceBinding', 'testOnlyAllowSyntheticEnvelope',
  'portableMountContract', 'targetPortableMountContract', 'instanceStatePaths', 'targetInstanceStatePaths', 'readSourceSnapshot'
]);

export interface SqliteExportOptions extends Omit<DatabaseTransferOptions, 'relocation'> {
  testOnlyAllowSyntheticEnvelope?: boolean;
  targetPortableMountContract?: unknown;
  instanceStatePaths?: InstanceStatePaths;
  targetInstanceStatePaths?: InstanceStatePaths;
}

type NormalizedSqliteExportOptions = Omit<SqliteExportOptions, 'testOnlyAllowSyntheticEnvelope' | 'portableMountContract' | 'targetPortableMountContract'> & {
  testOnlyAllowSyntheticEnvelope: boolean;
  portableMountContract?: PortableMountContract;
  targetPortableMountContract?: PortableMountContract;
};
export type SqliteExportResult = DatabaseTransferResult & {
  pathProjection: PathProjectionStatistics;
  portableMountContract: PortableMountContract | null;
};

function normalizeSqliteExportOptions(options: SqliteExportOptions): NormalizedSqliteExportOptions {
  if (!options || typeof options !== 'object' || Array.isArray(options)
    || Object.keys(options).some(key => !sqliteExportOptionNames.has(key))) {
    throw new TypeError('Invalid SQLite export options');
  }
  const copy = { ...options };
  const { testOnlyAllowSyntheticEnvelope, portableMountContract, targetPortableMountContract } = copy;
  const allowSynthetic = testOnlyAllowSyntheticEnvelope ?? false;
  if (typeof allowSynthetic !== 'boolean') {
    throw new TypeError('testOnlyAllowSyntheticEnvelope must be a boolean');
  }
  const normalized = {
    ...copy,
    testOnlyAllowSyntheticEnvelope: allowSynthetic,
    portableMountContract: portableMountContract === undefined ? undefined : canonicalPortableMountContract(portableMountContract),
    targetPortableMountContract: targetPortableMountContract === undefined ? undefined : canonicalPortableMountContract(targetPortableMountContract),
  };
  if (normalized.targetInstanceStatePaths !== undefined && normalized.instanceStatePaths === undefined)
    throw new TypeError('Target instance paths require their explicit source instance paths');
  for (const field of ['instanceStatePaths', 'targetInstanceStatePaths'] as const) {
    const value = normalized[field];
    if (value === undefined) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== 'metadata,programData') {
      throw new TypeError('instanceStatePaths must contain exactly programData and metadata');
    }
    const pathApi = instancePathApi(value.programData);
    const resolved: InstanceStatePaths = { programData: '', metadata: '' };
    for (const key of ['programData', 'metadata'] as const) {
      if (typeof value[key] !== 'string' || value[key].includes('\0') || !pathApi.isAbsolute(value[key])
        || instancePathApi(value[key]) !== pathApi) {
        throw new TypeError(`instanceStatePaths.${key} must be an absolute path`);
      }
      resolved[key] = pathApi.resolve(value[key]);
    }
    normalized[field] = Object.freeze(resolved);
  }
  return normalized;
}

function transferOptionsForExport(options: NormalizedSqliteExportOptions): DatabaseTransferOptions {
  return Object.fromEntries((['batchSize', 'signal', 'instanceBinding', 'readSourceSnapshot'] as const)
    .filter(key => options[key] !== undefined).map(key => [key, options[key]]));
}

async function exportMountContracts(source: TransferDatabase, options: NormalizedSqliteExportOptions) {
  let persisted: PortableMountContract | null = null;
  if (source.dialect === 'postgres') persisted = await readPortableMountContract(source);
  if (persisted && options.portableMountContract
    && serializePortableMountContract(persisted) !== serializePortableMountContract(options.portableMountContract)) {
    throw new Error('Explicit portable VFS mount contract differs from persisted PostgreSQL state');
  }
  if (source.dialect === 'postgres' && !persisted && !options.testOnlyAllowSyntheticEnvelope) {
    throw new Error('PostgreSQL SQLite export requires a persisted portable VFS mount contract');
  }
  const sourceContract = persisted ?? options.portableMountContract ?? null;
  if (options.targetPortableMountContract && !sourceContract) {
    throw new Error('A target portable VFS mount contract requires a source contract');
  }
  const targetContract = sourceContract
    ? options.targetPortableMountContract ? assertPortableMountRetarget(sourceContract, options.targetPortableMountContract) : sourceContract
    : null;
  return { sourceContract, targetContract };
}

async function assertStandaloneSqlite(filename: string, label: string): Promise<void> {
  for (const suffix of ['-wal', '-journal']) {
    const sidecar = await optionalRegularFile(filename + suffix, `${label} ${suffix} sidecar`);
    if (sidecar && sidecar.size > 0n) throw new Error(`${label} has a nonempty ${suffix} sidecar`);
  }
}

async function readStableSqliteFile(filename: string, options: BatchOptions, expectedGeneration: BigIntStats | undefined,
  lease: OperationLease, label: string) {
  lease.assertHeld();
  const generation = expectedGeneration
    ? await assertNamedFileGeneration(filename, expectedGeneration, label)
    : await optionalRegularFile(filename, label);
  if (!generation) throw new Error(`${label} disappeared while it was being verified`);
  let target: SqliteDatabase | undefined;
  let transaction = false;
  try {
    await assertStandaloneSqlite(filename, label);
    target = new SqliteDatabase(filename, { readOnly: true });
    await assertNamedFileGeneration(filename, generation, label);
    target.database.exec('BEGIN');
    transaction = true;
    const envelope = await getNativeEnvelope(target);
    const tables = await databaseDigest(target, { batchSize: options.batchSize, signal: options.signal });
    await assertNamedFileGeneration(filename, generation, label);
    target.database.exec('ROLLBACK');
    transaction = false;
    target.close();
    target = undefined;
    await assertStandaloneSqlite(filename, label);
    lease.assertHeld();
    await assertNamedFileGeneration(filename, generation, label);
    return { envelope, tables, generation };
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    if (transaction && target) {
      try { target.database.exec('ROLLBACK'); }
      catch (cleanupError) { cleanupErrors.push(cleanupError); }
    }
    if (target) {
      try { target.close(); }
      catch (cleanupError) { cleanupErrors.push(cleanupError); }
    }
    if (cleanupErrors.length) throw failureAggregate(error, cleanupErrors, 'SQLite export verification and cleanup failed');
    throw error;
  }
}

function assertSqliteExportSnapshot(snapshot: Awaited<ReturnType<typeof readStableSqliteFile>>, expectedEnvelope: TransferEnvelope,
  expectedTables: readonly TableDigest[], label: string): void {
  if (serializeNativeEnvelope(snapshot.envelope) !== serializeNativeEnvelope(expectedEnvelope)
    || !same(snapshot.tables, expectedTables)) {
    throw new Error(`${label} differs from the completed migration snapshot`);
  }
}

async function verifyPublishedSqliteExport(source: TransferDatabase, filename: string, options: NormalizedSqliteExportOptions,
  lease: OperationLease): Promise<SqliteExportResult> {
  if (source.dialect === 'postgres' && !source.connectionSession
    && typeof source.withConnection === 'function') {
    return source.withConnection(session => verifyPublishedSqliteExport(session, filename, options, lease));
  }
  const { batchSize = 128, signal, instanceBinding } = options;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error('Invalid migration batch size');
  if (source.dialect === 'postgres' && instanceBinding !== undefined) throw new Error('A PostgreSQL source instance binding cannot be overridden');
  if (instanceBinding !== undefined) {
    canonicalInstanceBinding(instanceBinding);
    throw new Error('An instance binding can only be written to a PostgreSQL target');
  }
  if (source.dialect === 'sqlite' ? source.database.isTransaction : source.inTransaction) {
    throw new Error('Migration requires exclusive connections outside transactions');
  }
  await source.preflight();
  let sourceTransaction = false;
  let sourceSnapshotLock = false;
  let generation: BigIntStats;
  try {
    if (source.dialect === 'postgres') {
      await acquirePostgresWriteLock(source, { signal });
      sourceSnapshotLock = true;
    }
    sourceTransaction = true;
    if (source.dialect === 'sqlite') source.database.exec('BEGIN');
    else {
      source.inTransaction = true;
      await source.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await verifyPostgresTransferContract(source, {
        requirePinnedEnvelope: !options.testOnlyAllowSyntheticEnvelope,
        requirePortableMountContract: !options.testOnlyAllowSyntheticEnvelope,
      });
    }
    const envelope = await getNativeEnvelope(source);
    if (sourceSnapshotLock && source.dialect === 'postgres') {
      sourceSnapshotLock = false;
      await releasePostgresSourceSnapshotLock(source);
    }
    if (options.readSourceSnapshot) await options.readSourceSnapshot(source);
    if (!options.testOnlyAllowSyntheticEnvelope) assertPinnedJellyfinEnvelope(envelope);
    const { sourceContract, targetContract } = await exportMountContracts(source, options);
    const projector = createSqliteExportPathProjector({ sourceContract, targetContract,
      instanceStatePaths: options.instanceStatePaths, targetInstanceStatePaths: options.targetInstanceStatePaths });
    const tables = await databaseDigest(source, { batchSize, signal, rowTransform: projector.projectRow });
    const firstRead = await readStableSqliteFile(filename, { batchSize, signal }, undefined, lease,
      'Published migration target');
    generation = firstRead.generation;
    if (serializeNativeEnvelope(firstRead.envelope) !== serializeNativeEnvelope(envelope)
      || !same(firstRead.tables, tables)) {
      throw new Error('Existing migration target differs from the current source snapshot');
    }
    // Reopen the final named path rather than trusting the first connection's
    // snapshot. This catches same-inode replacement/truncation during the first
    // digest; generation metadata catches writes after either digest completes.
    const finalRead = await readStableSqliteFile(filename, { batchSize, signal }, generation, lease,
      'Published migration target');
    if (serializeNativeEnvelope(finalRead.envelope) !== serializeNativeEnvelope(envelope)
      || !same(finalRead.tables, tables)) {
      throw new Error('Existing migration target differs from the current source snapshot');
    }
    if (source.dialect === 'sqlite') source.database.exec('ROLLBACK');
    else await source.client.query('ROLLBACK');
    sourceTransaction = false;
    if (source.dialect === 'postgres') source.inTransaction = false;
    lease.assertHeld();
    await assertNamedFileGeneration(filename, generation, 'Published migration target');
    return { ...transferResult(tables, envelope), pathProjection: projector.statistics(),
      portableMountContract: targetContract };
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    if (sourceTransaction) {
      try { if (source.dialect === 'sqlite') source.database.exec('ROLLBACK'); else await source.client.query('ROLLBACK'); }
      catch (cleanupError) {
        cleanupErrors.push(cleanupError);
        if (source.dialect === 'postgres') source.discardConnection?.();
      }
    }
    if (sourceSnapshotLock && source.dialect === 'postgres') {
      sourceSnapshotLock = false;
      try { await releasePostgresSourceSnapshotLock(source); }
      catch (cleanupError) { cleanupErrors.push(cleanupError); }
    }
    if (cleanupErrors.length) throw failureAggregate(error, cleanupErrors, 'Published SQLite verification and cleanup failed');
    throw error;
  } finally {
    if (source.dialect === 'postgres') source.inTransaction = false;
  }
}

async function exportCurrentSqliteOwned(source: TransferDatabase, filename: string, staging: string,
  options: NormalizedSqliteExportOptions, lease: OperationLease): Promise<SqliteExportResult> {
  // Keep contract, envelope and transfer reads on one explicit operation
  // session for the lifetime of a PostgreSQL export.
  if (source.dialect === 'postgres' && !source.connectionSession
    && typeof source.withConnection === 'function') {
    return source.withConnection(session => exportCurrentSqliteOwned(session, filename, staging, options, lease));
  }
  const postgresSourceContract = source.dialect === 'postgres'
    ? await verifyPostgresTransferContract(source, {
      requirePinnedEnvelope: !options.testOnlyAllowSyntheticEnvelope,
      requirePortableMountContract: !options.testOnlyAllowSyntheticEnvelope,
    })
    : null;
  const envelope = postgresSourceContract?.nativeEnvelope ?? await getNativeEnvelope(source);
  if (!options.testOnlyAllowSyntheticEnvelope) assertPinnedJellyfinEnvelope(envelope);
  const { sourceContract, targetContract } = await exportMountContracts(source, options);
  await assertSqliteSourceIsolation(source, filename, staging);
  lease.assertHeld();
  const existing = await recoverPrivateSqliteStaging(staging, filename);
  if (existing) {
    try { return await verifyPublishedSqliteExport(source, filename, options, lease); }
    catch (error) { throw new Error('Migration target already exists and cannot be resumed', { cause: error }); }
  }
  return publishSqlite(filename, staging, envelope, options, lease, async target => {
    const transferred = await transferDatabase(source, target, transferOptionsForExport(options));
    const pathProjection = await rewriteSqliteExportPaths(target, {
      sourceContract, targetContract, instanceStatePaths: options.instanceStatePaths,
      targetInstanceStatePaths: options.targetInstanceStatePaths,
      batchSize: options.batchSize, signal: options.signal
    });
    return { ...transferred, tables: await databaseDigest(target, {
      batchSize: options.batchSize, signal: options.signal
    }), pathProjection, portableMountContract: targetContract };
  });
}

/** Only this receiver-generated ID and its SQLite companions belong to the job. */
export function receivedSqliteFiles(stagingId: string) {
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u.test(stagingId))
    throw new TypeError('Invalid private SQLite staging identifier.');
  return sqliteCompanionSuffixes.map(suffix => '.mediamanager-' + stagingId + '.db' + suffix);
}

// Only an instance receiver with the original private receipt can identify
// these files after process termination. The pipe-only receiver never adopts them.
export async function recoverReceivedSqlite(filename: string, stagingId: string) {
  const files = receivedSqliteFiles(stagingId).map(name => path.join(path.dirname(filename), name));
  const lease = await acquireOperationLease(await prospectivePhysicalPath(filename), { label: 'SQLite receipt' });
  return withCleanup(async () => {
    const staged = await optionalRegularFile(files[0], 'Migration staging file');
    const target = await optionalRegularFile(filename, 'Migration target');
    const links = staged && target && sameFile(staged, target) ? 2n : 1n;
    if (staged && staged.nlink !== links || target && target.nlink !== links)
      throw new Error('Unexpected link to a private SQLite receipt.');
    for (const file of files.slice(1)) {
      const current = await optionalRegularFile(file, 'Migration staging companion');
      if (current && current.nlink !== 1n) throw new Error('Unexpected link to a private SQLite companion.');
    }
    lease.assertHeld();
    await recoverPrivateSqliteStaging(files[0], filename);
  }, [() => lease.release()], 'SQLite receipt recovery and lease release failed');
}

/** Keep the reviewed receiver bound to the same directory across SSH connections. */
export async function sqliteDestinationIdentity(filename: string) {
  const parent = path.dirname(filename);
  const info = await lstat(parent, { bigint: true });
  if (!info.isDirectory() || !info.ino || path.relative(await realpath(parent), parent) !== '')
    throw new Error('The receiver needs a stable local destination directory.');
  await access(parent, constants.W_OK | constants.X_OK);
  return createHash('sha256').update(JSON.stringify([filename, String(info.dev), String(info.ino)])).digest('hex');
}

export type SqliteReceiptOptions = { stagingId?: string; destination?: string };

/** Create a fresh database. Refuse an existing destination or recovery file. */
export async function buildReceivedSqlite(filename: string, input: NativeEnvelope,
  receive: (target: Pick<SqliteDatabase, 'insertBatch'>) => Promise<TableDigest[]>,
  { stagingId = randomUUID(), destination }: SqliteReceiptOptions = {}) {
  const envelope = assertPinnedJellyfinEnvelope(input);
  if (!path.isAbsolute(filename)) throw new TypeError('An absolute SQLite destination is required.');
  filename = path.resolve(filename);
  const verifyDestination = async () => {
    if (destination !== undefined && await sqliteDestinationIdentity(filename) !== destination)
      throw new Error('The reviewed SQLite destination directory changed.');
  };
  await verifyDestination();
  const staging = path.join(path.dirname(filename), receivedSqliteFiles(stagingId)[0]);
  const lease = await acquireOperationLease(await prospectivePhysicalPath(filename), { label: 'SQLite export' });
  return withCleanup(async () => {
    await assertNewSqliteDestination(filename);
    await assertNewSqliteDestination(staging);
    return publishSqlite(filename, staging, envelope, { verifyDestination }, lease, async target => {
      target.database.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON');
      try {
        const tables = await receive(target);
        await writeEnvelope(target, envelope);
        if (target.database.prepare('PRAGMA foreign_key_check').get()) throw new Error('Target foreign key violations');
        target.database.exec('COMMIT');
        return transferResult(tables, envelope);
      } catch (failure) { return rollbackSqliteWrite(target.database, failure); }
    });
  }, [() => lease.release()], 'SQLite receipt and lease release failed');
}

export async function assertNewSqliteDestination(filename: string) {
  for (const suffix of sqliteCompanionSuffixes) {
    if (await optionalRegularFile(filename + suffix, 'Migration destination'))
      throw new Error('Migration target already exists or has SQLite recovery files');
  }
}

async function publishSqlite<T extends DatabaseTransferResult>(filename: string, staging: string, envelope: TransferEnvelope,
  options: BatchOptions & { verifyDestination?: () => Promise<void> }, lease: OperationLease,
  fill: (target: Awaited<ReturnType<typeof createSqliteTarget>>) => Promise<T>): Promise<T> {
  let target: Awaited<ReturnType<typeof createSqliteTarget>> | undefined;
  let published = false;
  let stagingCleanupAttempted = false;
  let stagingIdentity: FileIdentity | undefined;
  try {
    lease.assertHeld();
    await options.verifyDestination?.();
    target = await createSqliteTarget(staging, envelope);
    stagingIdentity = target.migrationFileIdentity;
    const result = await fill(target);
    target.close();
    target = undefined;
    await assertNamedFileIdentity(staging, stagingIdentity, 'Completed migration staging file');
    const completedEnvelope = {
      ddl: envelope.ddl,
      fingerprint: result.nativeSchemaFingerprint,
      history: result.migrationHistory,
      sqliteSequence: result.sqliteSequence,
    };
    const stagedRead = await readStableSqliteFile(staging, options, undefined, lease,
      'Completed migration staging file');
    assertSqliteExportSnapshot(stagedRead, completedEnvelope, result.tables, 'Completed migration staging file');
    lease.assertHeld();
    await assertNamedFileGeneration(staging, stagedRead.generation, 'Completed migration staging file');
    lease.assertHeld();
    await options.verifyDestination?.();
    await assertNewSqliteDestination(filename);
    try { await link(staging, filename); }
    catch (error) {
      if (failureProperty(error, 'code') === 'EEXIST') throw new Error('Migration target already exists', { cause: error });
      throw error;
    }
    published = true;
    await assertNamedFileIdentity(filename, stagingIdentity, 'Published migration target');
    stagingCleanupAttempted = true;
    await removePrivateSqliteStaging(staging, stagingIdentity);
    const publishedRead = await readStableSqliteFile(filename, options, undefined, lease,
      'Published migration target');
    assertSqliteExportSnapshot(publishedRead, completedEnvelope, result.tables, 'Published migration target');
    options.signal?.throwIfAborted();
    lease.assertHeld();
    await assertNamedFileGeneration(filename, publishedRead.generation, 'Published migration target');
    await options.verifyDestination?.();
    return result;
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    if (target) {
      try { target.close(); }
      catch (cleanupError) { cleanupErrors.push(cleanupError); }
    }
    let held = true;
    try { lease.assertHeld(); }
    catch (leaseError) { held = false; cleanupErrors.push(leaseError); }
    if (held) {
      if (published && stagingIdentity) {
        try { await removeOwnedFile(filename, stagingIdentity, 'Published migration target'); }
        catch (cleanupError) { cleanupErrors.push(cleanupError); }
      }
      if (stagingIdentity && !stagingCleanupAttempted) {
        try { await removePrivateSqliteStaging(staging, stagingIdentity); }
        catch (cleanupError) { cleanupErrors.push(cleanupError); }
      }
    }
    if (cleanupErrors.length) throw failureAggregate(error, cleanupErrors, 'SQLite export and cleanup failed');
    throw error;
  }
}

export async function exportCurrentSqlite(source: TransferDatabase, filename: string, options: SqliteExportOptions = {}): Promise<SqliteExportResult> {
  const normalized = normalizeSqliteExportOptions(options);
  filename = path.resolve(filename);
  const staging = path.join(path.dirname(filename), `.${path.basename(filename)}.mediamanager-export-staging`);
  const lease = await acquireOperationLease(await prospectivePhysicalPath(filename), { label: 'SQLite export' });
  return withCleanup(async () => {
    await assertSqliteSourceIsolation(source, filename, staging);
    lease.assertHeld();
    return exportCurrentSqliteOwned(source, filename, staging, normalized, lease);
  }, [() => lease.release()], 'SQLite export and lease release failed');
}
