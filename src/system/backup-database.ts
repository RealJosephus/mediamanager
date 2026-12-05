import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { quoteIdentifier as q } from '../database/model.js';
import { acquirePostgresWriteLock, releasePostgresWriteLock } from '../database/postgres-write-lock.js';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { dropMapOrderStatements, nativeInsertionOrderedTables, nativeMapOrderTables, nativeMapOrderVersionKey,
  nativeRelationOrderDefinition } from '../database/native-relation-order.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { SaveBackupPayload } from './backup-archive.js';

type BackupDatabase = Pick<PostgresDatabase, 'schemaName' | 'controlSchema' | 'client' | 'transaction' | 'getState'
  | 'connectionSession' | 'discardConnection' | 'ensureNativeMapOrder'>;
type RelationName = { schema: string; name: string };
type TableDescription = RelationName & { columns: string[]; types: string[] };
type SequencePosition = { last_value: unknown; is_called: boolean };
type CatalogLayout = { tables: TableDescription[]; sequences: RelationName[] };
type BackupCatalog = { layout: CatalogLayout; positions: SequencePosition[] };
type Payloads = ReadonlyMap<string, string>;

function isSequencePosition(position: unknown): position is SequencePosition {
  return Boolean(position) && /^-?\d+$/u.test(String(failureProperty(position, 'last_value')))
    && typeof failureProperty(position, 'is_called') === 'boolean';
}

// Catalog names always come from the selected PostgreSQL instance. Keep the
// server's row JSON as text so BIGINTs and native bytea values round-trip exactly.
async function catalog(db: BackupDatabase): Promise<CatalogLayout> {
  const schemas = [db.schemaName, db.controlSchema];
  const tables = await db.client.query<TableDescription>(`
    SELECT n.nspname AS schema, c.relname AS name, array_agg(a.attname::text ORDER BY a.attnum) AS columns,
           array_agg(format_type(a.atttypid, a.atttypmod) ORDER BY a.attnum) AS types
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
    WHERE n.nspname = ANY($1::text[]) AND c.relkind = 'r'
    GROUP BY n.nspname, c.relname ORDER BY n.nspname, c.relname`, [schemas]);
  const sequences = await db.client.query<RelationName>(`SELECT schemaname AS schema, sequencename AS name FROM pg_sequences
    WHERE schemaname = ANY($1::text[]) ORDER BY schemaname, sequencename`, [schemas]);
  return { tables: tables.rows, sequences: sequences.rows };
}

const qualified = (row: RelationName) => q(row.schema) + '.' + q(row.name);
const tableFile = (index: number) => 'Database/' + index + '.ndjson';
const localControlState = (db: BackupDatabase) => q(db.controlSchema) + '.state';
const localKeys = "('schemaCreation', 'lastBackupRestore')";
const isControlState = (db: BackupDatabase, table: RelationName) => table.schema === db.controlSchema && table.name === 'state';

export async function captureBackupSnapshot<Inventory>(db: BackupDatabase, save: SaveBackupPayload, snapshotFiles: () => Inventory) {
  // Writers may mutate a file and its database reference in separate steps.
  // Fix both the SQL snapshot and file inventory between complete writes, then
  // release the writer lock before streaming either database rows or file bytes.
  await acquirePostgresWriteLock(db);
  let locked = true;
  const release = async () => {
    if (!locked) return;
    locked = false;
    try { await releasePostgresWriteLock(db); }
    catch (error) { db.discardConnection(error); throw error; }
  };
  return withCleanup(() => db.transaction(async session => {
    await session.client.query('SELECT pg_catalog.pg_current_snapshot()');
    const inventory = await snapshotFiles();
    // Sequence positions are live state outside the transaction snapshot.
    const databaseCatalog = await captureBackupCatalog(session);
    await release();
    await writeBackupDatabase(session, save, databaseCatalog);
    return inventory;
  }, { readOnly: true, isolation: 'repeatable-read' }), [release], 'Backup snapshot and writer lock release failed.');
}

async function captureBackupCatalog(db: BackupDatabase): Promise<BackupCatalog> {
  const layout = await catalog(db);
  const positions: SequencePosition[] = [];
  for (const sequence of layout.sequences) {
    const result = await db.client.query<SequencePosition>('SELECT last_value::text, is_called FROM ' + qualified(sequence));
    positions.push(result.rows[0]);
  }
  return { layout, positions };
}

export async function captureBackupDatabase(db: BackupDatabase, save: SaveBackupPayload) {
  await writeBackupDatabase(db, save, await captureBackupCatalog(db));
}

async function writeBackupDatabase(db: BackupDatabase, save: SaveBackupPayload, databaseCatalog: BackupCatalog) {
  const { layout } = databaseCatalog;
  await save('Database/catalog.json', [Buffer.from(JSON.stringify(databaseCatalog))]);
  for (const [index, table] of layout.tables.entries()) {
    const filter = isControlState(db, table) ? ' WHERE key NOT IN ' + localKeys : '';
    await db.client.query('DECLARE mm_backup NO SCROLL CURSOR FOR SELECT row_to_json(t)::text AS data FROM ' + qualified(table) + ' t' + filter);
    async function* pages() {
      for (;;) {
        const { rows } = await db.client.query<{ data: string }>('FETCH FORWARD 128 FROM mm_backup');
        if (!rows.length) break;
        yield Buffer.from('[' + rows.map(row => row.data).join(',') + ']\n');
      }
    }
    await save(tableFile(index), pages());
    await db.client.query('CLOSE mm_backup');
  }
}

async function verifyBackupCatalog(db: BackupDatabase, payloads: Payloads, backup: unknown) {
  const layout = failureProperty(backup, 'layout'), positions = failureProperty(backup, 'positions');
  const current = await catalog(db);
  const mapTables = nativeMapOrderTables.map(name => nativeRelationOrderDefinition(name).table);
  const legacy = { tables: current.tables.filter(t => t.schema !== db.controlSchema || !mapTables.includes(t.name)),
    sequences: current.sequences.filter(s => s.schema !== db.controlSchema || !mapTables.some(t => s.name === t + '_position_seq')) };
  const validatedLayout = isDeepStrictEqual(current, layout) ? current : isDeepStrictEqual(legacy, layout) ? legacy : undefined;
  if (!validatedLayout || !Array.isArray(positions) || positions.length !== validatedLayout.sequences.length
    || !positions.every(isSequencePosition)
    || validatedLayout.tables.some((_, index) => !payloads.has(tableFile(index)))
    || [...payloads.keys()].filter(key => key.startsWith('Database/')).length !== validatedLayout.tables.length + 1) {
    throw new Error('The backup does not match the active PostgreSQL schema.');
  }
  return { current, layout: validatedLayout, positions };
}

export async function validateBackupDatabase(db: BackupDatabase, payloads: Payloads, backup: unknown) {
  return (await verifyBackupCatalog(db, payloads, backup)).current;
}

export async function restoreBackupDatabase(db: BackupDatabase, payloads: Payloads, backup: unknown) {
  const { current, layout, positions } = await verifyBackupCatalog(db, payloads, backup);
  const legacyMaps = current.tables.length !== layout.tables.length;
  // Schema ownership identifies this physical PostgreSQL namespace. A legacy
  // archive may include a different owner's marker or no marker at all.
  const ownership = await db.getState('schemaCreation');
  // The order tables below are themselves archived, including their gaps.
  // Suppress only their insert mirrors while replacing the original rows.
  if (legacyMaps) await db.client.query(dropMapOrderStatements(db.schemaName, db.controlSchema).join(';\n'));
  const mirrors = nativeInsertionOrderedTables.filter(name => !legacyMaps || !nativeMapOrderTables.includes(name)).map(name => ({ table: q(db.schemaName) + '.' + q(name),
    trigger: q('mm_' + nativeRelationOrderDefinition(name).table) }));
  for (const { table, trigger } of mirrors) await db.client.query('ALTER TABLE ' + table + ' DISABLE TRIGGER ' + trigger);
  await db.client.query('SET CONSTRAINTS ALL DEFERRED');
  await db.client.query('TRUNCATE ' + layout.tables.map(qualified).join(', ') + ' RESTART IDENTITY');
  for (const [index, table] of layout.tables.entries()) {
    const relation = qualified(table), columns = table.columns.map(q).join(', ');
    const filter = isControlState(db, table) ? ' WHERE key NOT IN ' + localKeys : '';
    const sql = 'INSERT INTO ' + relation + ' (' + columns + ') OVERRIDING SYSTEM VALUE SELECT ' + columns +
      ' FROM json_populate_recordset(NULL::' + relation + ', $1::json)' + filter;
    const source = payloads.get(tableFile(index));
    if (source === undefined) throw new Error('Backup payload is missing.');
    const stream = createReadStream(source, { encoding: 'utf8' });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try { for await (const page of lines) await db.client.query(sql, [page]); }
    finally { lines.close(); stream.destroy(); }
  }
  if (ownership !== undefined) {
    await db.client.query('INSERT INTO ' + localControlState(db) + " (key, value) VALUES ('schemaCreation', $1)", [ownership]);
  }
  await db.client.query('SET CONSTRAINTS ALL IMMEDIATE');
  for (const { table, trigger } of mirrors) await db.client.query('ALTER TABLE ' + table + ' ENABLE TRIGGER ' + trigger);
  for (const [index, sequence] of layout.sequences.entries()) {
    const { last_value, is_called } = positions[index];
    await db.client.query('SELECT setval($1::regclass, $2::bigint, $3::boolean)', [qualified(sequence), last_value, is_called]);
  }
  if (legacyMaps) {
    if (await db.getState(nativeMapOrderVersionKey) !== undefined) throw new Error('Legacy backup has inconsistent relation order metadata.');
    await db.ensureNativeMapOrder();
  }
}
