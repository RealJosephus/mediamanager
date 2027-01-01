import { createHash } from 'node:crypto';
import { isServerIdentity } from '../core/server-identity.js';
import { importedPasswordPrefix } from '../core/password.js';
import { withCleanup } from '../core/operation-failure.js';
import { nativeModel, quoteIdentifier } from '../database/model.js';
import type { NativeTable } from '../database/model.js';
import { nativeInsertionOrderedTables } from '../database/native-relation-order.js';
import { NativeTextCell } from '../database/native-text.js';
import { canonicalExchangeRow, exchangePages } from '../database/native-text-exchange.js';
import type { PostgresDatabase } from '../database/postgres.js';
import { verifyPostgresTransferContract } from '../database/postgres-transfer-contract.js';
import { acquirePostgresWriteLock, releasePostgresWriteLock } from '../database/postgres-write-lock.js';
import { canonicalNativeSqliteSchema } from '../database/sqlite-schema.js';
import { encodeValue } from '../database/values.js';
import { assertPinnedJellyfinEnvelope, buildReceivedSqlite, getNativeEnvelope } from './database-transfer.js';
import type { InstanceRelocation, SqliteReceiptOptions, TableDigest } from './database-transfer.js';
import { createSqliteExportPathProjector } from './sqlite-export-paths.js';

// Private pipe between a trusted sender and receiver (e.g. SSH with no
// terminal). The digest detects a broken transfer. Authenticate the channel
// separately. No cookie, URL token, arbitrary SQL or remote output path.
const format = 'MediaManager Jellyfin SQLite';
const limit = 256 * 1024 * 1024;
type Send = (data: Uint8Array) => Promise<void>;
type Hash = ReturnType<typeof createHash>;

function invalid(): never { throw new Error('Invalid or incomplete Jellyfin database stream.'); }

const marker = Buffer.from(importedPasswordPrefix);

/** Jellyfin can read the entire database before an imported local login
 * has upgraded, but that user will need a password reset on Jellyfin. */
export async function pendingJellyfinLogins(db: Pick<PostgresDatabase, 'client' | 'schemaName'>) {
  const { rows } = await db.client.query<{ n: string }>('SELECT COUNT(*) AS n FROM ' + quoteIdentifier(db.schemaName) +
    '."Users" WHERE substring("Password" from 1 for $1) = $2::bytea', [marker.length, marker]);
  return Number(rows[0].n);
}

/** One PostgreSQL snapshot. Hold the writer barrier only until the snapshot
 * and live sequence positions have been captured. Await every downstream write. */
export async function sendJellyfinDatabase(source: PostgresDatabase, serverId: string, send: Send, options: {
  relocation?: InstanceRelocation; capture?(snapshot: PostgresDatabase): Promise<void>;
} = {}) {
  if (!isServerIdentity(serverId)) throw new Error('The expected server ID is required.');
  const digest = createHash('sha256');
  let pending = '', bytes = 0;
  async function flush() {
    if (!pending) return;
    const block = Buffer.from(pending);
    pending = '';
    bytes = 0;
    digest.update(block);
    await send(block);
  }
  function append(value: unknown) {
    const line = JSON.stringify(value) + '\n';
    const length = Buffer.byteLength(line);
    if (length > limit) throw new RangeError('Database stream record exceeds 256 MiB.');
    pending += line;
    bytes += length;
  }
  await source.withConnection(async db => {
    await acquirePostgresWriteLock(db);
    let held = true;
    const unlock = async () => {
      if (!held) return;
      held = false;
      try { await releasePostgresWriteLock(db); }
      catch (error) { db.discardConnection(error); throw error; }
    };
    return withCleanup(() => db.transaction(async session => {
      const { portableMountContract } = await verifyPostgresTransferContract(session, {
        expectedServerId: serverId, requirePinnedEnvelope: true, requirePortableMountContract: true,
      });
      const envelope = assertPinnedJellyfinEnvelope(await getNativeEnvelope(session));
      await unlock();
      await options.capture?.(session);
      const projector = createSqliteExportPathProjector({ sourceContract: portableMountContract, ...options.relocation });
      const sequences = envelope.sqliteSequence.map(entry => [entry.name, String(entry.seq)]);
      append([format, serverId, envelope.fingerprint, envelope.history, sequences]);
      await flush();
      for (const table of nativeModel.tables) {
        append(table.name);
        let count = 0;
        for await (const rows of exchangePages(session, table)) {
          for (const row of rows) {
            append(canonicalExchangeRow(table, projector.projectRow(table.name, row)));
            count++;
            if (bytes >= 128 * 1024) await flush();
          }
        }
        // Insertion-sensitive scans join a separate ordering relation.
        // An incomplete order must never silently omit a native row.
        if (nativeInsertionOrderedTables.includes(table.name)) {
          const result = await session.client.query<{ n: string }>('SELECT COUNT(*) AS n FROM ' +
            quoteIdentifier(session.schemaName) + '.' + quoteIdentifier(table.name));
          if (BigInt(result.rows[0].n) !== BigInt(count)) throw new Error('Incomplete relation order.');
        }
        append(count);
      }
      await flush();
    }, { readOnly: true, isolation: 'repeatable-read' }), [unlock]);
  });
  // An aborted snapshot or failed writer release can never publish a target.
  const streamSha256 = digest.digest('hex');
  await send(Buffer.from(JSON.stringify(streamSha256) + '\n'));
  return streamSha256;
}

async function* lines(source: AsyncIterable<Uint8Array>) {
  const fragments: Buffer[] = [];
  let size = 0;
  for await (const input of source) {
    if (!(input instanceof Uint8Array)) invalid();
    const data = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    let offset = 0;
    while (offset < data.length) {
      const end = data.indexOf(10, offset);
      const slice = data.subarray(offset, end < 0 ? data.length : end + 1);
      size += slice.length;
      if (size > limit) invalid();
      fragments.push(slice);
      if (end < 0) break;
      const frame = fragments.length === 1 ? slice : Buffer.concat(fragments, size);
      fragments.length = 0;
      size = 0;
      offset = end + 1;
      yield frame;
    }
  }
  if (size) invalid();
}

function decode(cell: unknown): unknown {
  if (!Array.isArray(cell)) invalid();
  const [kind, value] = cell;
  if (kind === 'null' && cell.length === 1) return null;
  if (cell.length !== 2) invalid();
  if (kind === 'boolean' && typeof value === 'boolean') return value;
  if (typeof value !== 'string') invalid();
  if (kind === 'number' && Number.isFinite(Number(value))) return Number(value);
  if (kind === 'integer' && /^-?\d{1,20}$/.test(value)) return BigInt(value);
  if (kind === 'text-bytes') return new NativeTextCell(Buffer.from(value, 'base64'));
  if (kind === 'blob') return Buffer.from(value, 'base64');
  return invalid();
}

function decodeRow(table: NativeTable, cells: unknown[]) {
  if (cells.length !== table.columns.length) invalid();
  const row: Record<string, unknown> = {};
  for (const [i, column] of table.columns.entries()) {
    const value = decode(cells[i]);
    encodeValue(column, value, 'sqlite');
    row[column.name] = value;
  }
  if (JSON.stringify(canonicalExchangeRow(table, row)) !== JSON.stringify(cells)) invalid();
  return row;
}

/** Assemble the only database copy on the receiving volume. The receiver
 * selects all SQL, table names and column order from its own native model. */
export async function receiveJellyfinDatabase(source: AsyncIterable<Uint8Array>, filename: string, expected: string,
  options?: SqliteReceiptOptions) {
  if (!isServerIdentity(expected)) throw new Error('The expected server ID is required.');
  const input = lines(source);
  const digest = createHash('sha256');
  const next = async (include = true, rows?: Hash): Promise<unknown> => {
    const line = await input.next();
    if (line.done) invalid();
    if (include) digest.update(line.value);
    const raw = line.value.toString('utf8', 0, line.value.length - 1);
    let value: unknown;
    try { value = JSON.parse(raw); } catch { return invalid(); }
    if (JSON.stringify(value) !== raw) invalid();
    if (Array.isArray(value)) rows?.update(line.value);
    return value;
  };
  try {
    const header = await next();
    if (!Array.isArray(header) || header.length !== 5 || header[0] !== format ||
      typeof header[2] !== 'string' || !Array.isArray(header[4])) invalid();
    if (header[1] !== expected) throw new Error('Different server identity in the database stream.');
    const sqliteSequence = header[4].map((pair: unknown) => {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[1] !== 'string' || !/^\d{1,19}$/.test(pair[1])) invalid();
      return { name: pair[0], seq: BigInt(pair[1]) };
    });
    const envelope = assertPinnedJellyfinEnvelope({ ...canonicalNativeSqliteSchema(header[2]), history: header[3], sqliteSequence });
    let streamSha256 = '', pendingLogins = 0;
    const result = await buildReceivedSqlite(filename, envelope, async target => {
      const tables: TableDigest[] = [];
      for (const table of nativeModel.tables) {
        if (await next() !== table.name) invalid();
        let count = 0;
        const hash = createHash('sha256'), batch: Record<string, unknown>[] = [];
        for (;;) {
          const frame = await next(true, hash);
          if (!Array.isArray(frame)) {
            if (frame !== count) invalid();
            break;
          }
          const row = decodeRow(table, frame);
          if (table.name === 'Users' && row.Password instanceof NativeTextCell &&
            row.Password.bytes().subarray(0, marker.length).equals(marker)) pendingLogins++;
          batch.push(row);
          count++;
          if (batch.length === 128) {
            target.insertBatch(table.name, batch);
            batch.length = 0;
          }
        }
        if (batch.length) target.insertBatch(table.name, batch);
        tables.push({ name: table.name, rows: count, sha256: hash.digest('hex') });
      }
      streamSha256 = digest.digest('hex');
      if (await next(false) !== streamSha256 || !(await input.next()).done) invalid();
      return tables;
    }, options);
    return { ...result, streamSha256, pendingLogins };
  } finally { await input.return(undefined); }
}
