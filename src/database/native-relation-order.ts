import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { nativeTextBytes } from './native-text.js';
import type { NativeTextCell, NativeTextConsumer } from './native-text.js';
import { nativeTextSql, sqliteCellProjection } from './native-text-sql.js';
import { quoteIdentifier as q, tableDefinition } from './model.js';
import type { NativeColumn, NativeDatabaseDialect } from './model.js';
import type { PostgresClient } from './postgres-contracts.js';
import { decodeValue } from './values.js';
import type { NativeExchangeValue } from './values.js';

const imageTable = 'BaseItemImageInfos';
const trailerTable = 'BaseItemTrailerTypes';

type RelationKey = readonly [orderColumn: string, nativeColumn: string];
type RelationLayout = {
  table: string;
  keys: readonly (readonly [...RelationKey, sqlType: 'bytea' | 'integer'])[];
  order: readonly string[];
  batchOrder?: boolean;
};
export interface NativeRelationOrderPlan {
  readonly table: string;
  readonly keys: readonly RelationKey[];
}

type PostgresRelationClient = { schemaName: string; controlSchema: string; client: Pick<PostgresClient, 'query'> };
export type PostgresRelationDatabase = { dialect: 'postgres' } & PostgresRelationClient;
export type SqliteRelationDatabase = { dialect: 'sqlite'; database: Pick<DatabaseSync, 'prepare'> };
export type NativeRelationDatabase = PostgresRelationDatabase | SqliteRelationDatabase;
export type NativeRelationRow<Value = unknown> = Record<string, NativeExchangeValue | Value>;
export type NativeRelationPage<Row> = { rows: Row[]; after?: bigint };
export type NativeRelationScanOptions = { after?: bigint; limit: number; consumer?: NativeTextConsumer };

export interface NativeImageRow {
  Id: string;
  Blurhash: Buffer | null;
  DateModified: string | null;
  Height: number;
  ImageType: number;
  ItemId: string;
  Path: string;
  Width: number;
}

export interface NativeTrailerRow {
  Id: number;
  ItemId: string;
}

const layouts = {
  Users: { table: 'user_order', keys: [['user_id', 'Id', 'bytea']], order: [] },
  BaseItems: { table: 'item_order', keys: [['item_id', 'Id', 'bytea']], order: [], batchOrder: true },
  [imageTable]: { table: 'image_order', keys: [['image_id', 'Id', 'bytea']], order: ['ItemId', 'ImageType'] },
  [trailerTable]: { table: 'trailer_order', keys: [['type_id', 'Id', 'integer'], ['item_id', 'ItemId', 'bytea']], order: ['ItemId'] },
  ItemValues: { table: 'item_value_order', keys: [['value_id', 'ItemValueId', 'bytea']], order: ['Type', 'CleanValue'] },
  MediaSegments: { table: 'media_segment_order', keys: [['segment_id', 'Id', 'bytea']], order: ['ItemId'] },
  ItemValuesMap: { table: 'item_value_map_order', keys: [['value_id', 'ItemValueId', 'bytea'], ['item_id', 'ItemId', 'bytea']], order: ['ItemId'] },
  PeopleBaseItemMap: { table: 'people_map_order', keys: [['item_id', 'ItemId', 'bytea'], ['people_id', 'PeopleId', 'bytea'], ['role', 'Role', 'bytea']], order: ['ItemId', 'ListOrder'] },
} satisfies Record<string, RelationLayout>;
export const nativeInsertionOrderedTables = Object.freeze(Object.keys(layouts));
export const nativeMapOrderTables = Object.freeze(['ItemValuesMap', 'PeopleBaseItemMap']);
export const nativeMapOrderVersionKey = 'nativeMapOrderVersion';
export const nativeMapOrderReceiptKey = 'nativeMapOrderReceipt';
export function nativeRelationOrderDefinition(name: string): NativeRelationOrderPlan {
  const definition = layout(name);
  return Object.freeze({ table: definition.table, keys: Object.freeze(definition.keys.map(([key, column]) => Object.freeze([key, column] as const))) });
}
function hasLayout(name: string): name is keyof typeof layouts {
  return Object.hasOwn(layouts, name);
}
function layout(name: string): RelationLayout {
  if (!hasLayout(name)) throw new TypeError('This relation has no native insertion order.');
  return layouts[name];
}
const decode = <Value>(row: Readonly<Record<string, Value>>, dialect: NativeDatabaseDialect, columns: readonly NativeColumn[],
  consumer: NativeTextConsumer = 'runtime'): NativeRelationRow<Value> => {
  const decoded: NativeRelationRow<Value> = {};
  for (const column of columns) decoded[column.name] = decodeValue(column, row[column.name], dialect, consumer);
  return decoded;
};

/** Persist SQLite insertion order wherever a native reader consumes it. */
export function postgresRelationOrderStatements(schema: string, controlSchema: string, names = nativeInsertionOrderedTables) {
  return names.flatMap(name => {
    const { table, keys, batchOrder } = layout(name);
    const relation = `${q(schema)}.${q(name)}`;
    const order = `${q(controlSchema)}.${q(table)}`;
    const record = `${q(controlSchema)}.${q(`record_${table}`)}`;
    const primaryKey = keys.map(([key]) => q(key)).join(', ');
    return [
      `CREATE TABLE ${order} (
        ${keys.map(([key, , type]) => `${q(key)} ${type} NOT NULL`).join(', ')},
        position bigint GENERATED ${batchOrder ? 'BY DEFAULT' : 'ALWAYS'} AS IDENTITY NOT NULL,
        UNIQUE (position)${batchOrder ? ' DEFERRABLE INITIALLY DEFERRED' : ''},
        PRIMARY KEY (${primaryKey}),
        FOREIGN KEY (${primaryKey}) REFERENCES ${relation}(${keys.map(([, key]) => q(key)).join(', ')})
          ON DELETE CASCADE ON UPDATE CASCADE
      )`,
      `CREATE FUNCTION ${record}() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
        BEGIN
          INSERT INTO ${order}(${primaryKey}) VALUES (${keys.map(([, key]) => `NEW.${q(key)}`).join(', ')});
          RETURN NEW;
        END $$`,
      `CREATE TRIGGER ${q(`mm_${table}`)} AFTER INSERT ON ${relation}
        FOR EACH ROW EXECUTE FUNCTION ${record}()`,
    ];
  });
}

// Older imports exported these maps by primary key. Keep that observable order
// until a verified replay of the original source can recover the SQLite rowids.
export function seedLegacyMapOrder(schema: string, controlSchema: string) {
  return nativeMapOrderTables.map(name => {
    const { table, keys } = layout(name);
    const columns = keys.map(([, column]) => q(column)).join(', ');
    return `INSERT INTO ${q(controlSchema)}.${q(table)} (${keys.map(([key]) => q(key)).join(', ')})
      SELECT ${columns} FROM ${q(schema)}.${q(name)} ORDER BY ${columns}`;
  });
}

export function dropMapOrderStatements(schema: string, controlSchema: string) {
  return nativeMapOrderTables.flatMap(name => {
    const { table } = layout(name);
    return [`DROP TRIGGER ${q('mm_' + table)} ON ${q(schema)}.${q(name)}`,
      `DROP FUNCTION ${q(controlSchema)}.${q('record_' + table)}()`, `DROP TABLE ${q(controlSchema)}.${q(table)}`];
  });
}

/** EF inserts a new BaseItems batch in dependency layers, then Guid order.
 * Reassign only this batch's reserved positions without changing save order,
 * relationships or the sequence high-water mark. Updates keep their position. */
export async function orderNativeItemBatch(database: PostgresRelationClient, itemIds: readonly (string | NativeTextCell)[]) {
  // One insert already owns its final position; only a batch can reorder it.
  if (itemIds.length < 2) return;
  return orderNativeItemSelection(database, { text: 'SELECT unnest($1::bytea[]) AS "Id"', values: [itemIds.map(nativeTextBytes)] });
}

/** The complete batch may live in SQL. Its selected identities are never
 * collected in Node or reordered independently in bounded pages. */
export async function orderNativeItemSelection(database: PostgresRelationClient, plan: { text: string; values: unknown[] }) {
  if (typeof plan?.text !== 'string' || !Array.isArray(plan.values)) throw new TypeError('Native insertion order requires a SQL identity relation.');
  const items = `${q(database.schemaName)}.${q('BaseItems')}`;
  const sequence = `${q(database.controlSchema)}.${q('item_order')}`;
  const key = nativeTextSql(database.schemaName).guidKey;
  // item_id is the order relation's primary key. Keep its single-slot bound
  // explicit even when a newly populated relation has no useful statistics.
  const result = await database.client.query<{ Count: bigint; Expected: bigint; Updated: bigint; Cycle: boolean }>({ text: `/* native-item-batch-order */
    WITH RECURSIVE selected AS MATERIALIZED (${plan.text}), fresh AS MATERIALIZED (
      SELECT item."Id", item."ParentId", item."OwnerId", sequence.position
      FROM ${items} item JOIN LATERAL (
        SELECT position FROM ${sequence} WHERE item_id = item."Id" LIMIT 1
      ) sequence ON TRUE
      WHERE EXISTS (SELECT 1 FROM selected WHERE ${key('selected."Id"')}=${key('item."Id"')})
    ), edges AS (
      SELECT child."Id" AS "Child", parent."Id" AS "Parent" FROM fresh child JOIN fresh parent
        ON parent."Id" IN (child."ParentId", child."OwnerId") AND parent."Id" <> child."Id"
    ), reach("Id", "Ancestor") AS (
      SELECT "Child", "Parent" FROM edges
      UNION
      SELECT reach."Id", edges."Parent" FROM reach JOIN edges ON edges."Child" = reach."Ancestor"
    ), summary AS (
      SELECT (SELECT count(*) FROM fresh) AS "Count", (SELECT count(*) FROM selected) AS "Expected", EXISTS (
        SELECT 1 FROM reach WHERE "Id" = "Ancestor") AS "Cycle"
    ), walk("Id", "Ancestor", "Depth") AS (
      SELECT "Id", "Id", 0 FROM fresh CROSS JOIN summary WHERE NOT summary."Cycle"
      UNION
      SELECT walk."Id", edges."Parent", walk."Depth" + 1 FROM walk JOIN edges ON edges."Child" = walk."Ancestor"
    ), ranked AS (
      SELECT "Id", row_number() OVER (ORDER BY max("Depth"), ${key('"Id"')} COLLATE "C") AS "Ordinal"
      FROM walk GROUP BY "Id"
    ), positions AS (
      SELECT position, row_number() OVER (ORDER BY position) AS "Ordinal" FROM fresh
    ), updated AS (
      UPDATE ${sequence} sequence SET position = positions.position
      FROM ranked JOIN positions USING ("Ordinal") CROSS JOIN summary
      WHERE sequence.item_id = ranked."Id" AND NOT summary."Cycle" RETURNING sequence.item_id
    ) SELECT summary.*, (SELECT count(*) FROM updated) AS "Updated" FROM summary`,
    values: plan.values });
  const observed = result.rows[0];
  if (observed.Cycle || BigInt(observed.Count) !== BigInt(observed.Expected) || BigInt(observed.Updated) !== BigInt(observed.Expected)) {
    throw new Error('A native item batch requires complete, acyclic insertion dependencies.');
  }
}

export async function verifyPostgresRelationOrder(database: PostgresRelationClient, { legacyMaps = false } = {}) {
  const relations: Record<string, RelationLayout> = layouts;
  for (const [name, { table, keys }] of Object.entries(relations)) {
    if (legacyMaps && nativeMapOrderTables.includes(name)) continue;
    const storage = `${q(database.controlSchema)}.${q(table)}`;
    const present = await database.client.query<{ present: boolean }>('SELECT to_regclass($1) IS NOT NULL AS present', [storage]);
    if (!present.rows[0].present) {
      throw new Error(`PostgreSQL native relation order storage is missing: ${name}`);
    }
    const result = await database.client.query<{ missing: boolean }>(`SELECT EXISTS (
      SELECT 1 FROM ${q(database.schemaName)}.${q(name)} relation
      WHERE NOT EXISTS (SELECT 1 FROM ${q(database.controlSchema)}.${q(table)} sequence
        WHERE ${keys.map(([key, column]) => `sequence.${q(key)} = relation.${q(column)}`).join(' AND ')})
    ) AS missing`);
    if (result.rows[0].missing) throw new Error(`PostgreSQL native relation order is incomplete: ${name}`);
  }
}

/** Read a bounded item's native image sequence, independent of process state. */
type NativeItemIds = readonly (string | NativeTextCell)[];

export async function readNativeImageRows(database: NativeRelationDatabase, itemIds: NativeItemIds) {
  return readNativeRelationRows(database, imageTable, itemIds);
}

export async function readNativeTrailerRows(database: NativeRelationDatabase, itemIds: NativeItemIds) {
  return readNativeRelationRows(database, trailerTable, itemIds);
}

function readNativeRelationRows(database: NativeRelationDatabase, name: typeof imageTable, itemIds: NativeItemIds): Promise<NativeImageRow[]>;
function readNativeRelationRows(database: NativeRelationDatabase, name: typeof trailerTable, itemIds: NativeItemIds): Promise<NativeTrailerRow[]>;
async function readNativeRelationRows(database: NativeRelationDatabase, name: typeof imageTable | typeof trailerTable, itemIds: NativeItemIds): Promise<object[]> {
  const { table, keys, order } = layout(name);
  const columns = tableDefinition(name).columns;
  if (!Array.isArray(itemIds)) throw new TypeError('Relation reads require item IDs.');
  if (!itemIds.length) return [];
  const selected = columns.map(column => database.dialect === 'sqlite' ? sqliteCellProjection(column, 'image') : `image.${q(column.name)}`).join(', ');
  if (database.dialect === 'postgres') {
    const result = await database.client.query({
      text: `SELECT ${selected} FROM ${q(database.schemaName)}.${q(name)} image
        JOIN ${q(database.controlSchema)}.${q(table)} sequence ON ${keys.map(([key, column]) => `sequence.${q(key)} = image.${q(column)}`).join(' AND ')}
        WHERE image."ItemId" = ANY($1::bytea[])
        ORDER BY ${order.map(column => `image.${q(column)}`).join(', ')}, sequence.position`,
      values: [itemIds.map(nativeTextBytes)],
    });
    return result.rows.map(row => decode(row, 'postgres', columns));
  }
  if (database.dialect !== 'sqlite') throw new TypeError('Unsupported relation database.');
  const query = database.database.prepare(`SELECT ${selected} FROM ${q(name)} image
    WHERE image."ItemId" IN (SELECT CAST(unhex(value) AS TEXT) FROM json_each(?))
    ORDER BY ${order.map(column => `image.${q(column)}`).join(', ')}, image.rowid`);
  query.setReadBigInts(true);
  return query.all(JSON.stringify(itemIds.map(value => nativeTextBytes(value).toString('hex')))).map(row => decode(row, 'sqlite', columns));
}

/** Transfer the original insertion sequence, including cross-type order. */
export function scanNativeRelationRows(database: SqliteRelationDatabase, name: string, options: NativeRelationScanOptions):
  Promise<NativeRelationPage<NativeRelationRow<SQLOutputValue>>>;
export function scanNativeRelationRows(database: NativeRelationDatabase, name: string, options: NativeRelationScanOptions):
  Promise<NativeRelationPage<NativeRelationRow>>;
export async function scanNativeRelationRows(database: NativeRelationDatabase, name: string, {
  after, limit, consumer = 'runtime'
}: Partial<NativeRelationScanOptions> = {}): Promise<NativeRelationPage<NativeRelationRow>> {
  const { table, keys } = layout(name);
  const columns = tableDefinition(name).columns;
  if (limit === undefined || !Number.isSafeInteger(limit) || limit < 1) throw new TypeError('A relation scan requires a positive batch size.');
  const selected = columns.map(column => database.dialect === 'sqlite' ? sqliteCellProjection(column, 'image') : `image.${q(column.name)}`).join(', ');
  if (database.dialect === 'postgres') {
    const { rows } = await database.client.query<NativeRelationRow & { __position: bigint }>({
      text: `SELECT ${selected}, sequence.position AS "__position"
        FROM ${q(database.schemaName)}.${q(name)} image
        JOIN ${q(database.controlSchema)}.${q(table)} sequence ON ${keys.map(([key, column]) => `sequence.${q(key)} = image.${q(column)}`).join(' AND ')}
        ${after === undefined ? '' : 'WHERE sequence.position > $2::bigint'}
        ORDER BY sequence.position LIMIT $1`,
      values: after === undefined ? [limit] : [limit, after],
    });
    return { rows: rows.map(row => decode(row, 'postgres', columns, consumer)), after: rows.at(-1)?.__position };
  }
  if (database.dialect !== 'sqlite') throw new TypeError('Unsupported relation database.');
  const query = database.database.prepare(`SELECT ${selected}, image.rowid AS "__position"
    FROM ${q(name)} image ${after === undefined ? '' : 'WHERE image.rowid > ?'}
    ORDER BY image.rowid LIMIT ?`);
  query.setReadBigInts(true);
  query.setReturnArrays(true);
  const rows = query.all(...(after === undefined ? [limit] : [after, limit]));
  const decodedRows = rows.map(row => {
    const decoded: NativeRelationRow<SQLOutputValue> = {};
    for (let index = 0; index < columns.length; index++) {
      const column = columns[index];
      decoded[column.name] = decodeValue(column, row[index], 'sqlite', consumer);
    }
    return decoded;
  });
  const position = rows.at(-1)?.[columns.length];
  if (position !== undefined && typeof position !== 'bigint') throw new TypeError('Invalid native SQLite insertion position');
  return { rows: decodedRows, after: position };
}

/** EF SaveChanges orders new image commands by Guid before inserting them. */
export function insertNativeImageBatch<Row extends { Id: string }, Result>(
  database: { insertBatch(name: typeof imageTable, rows: Row[]): Result }, rows: readonly Row[]
): Result {
  const key = (value: string) => value.replaceAll('-', '').toLowerCase();
  return database.insertBatch(imageTable, rows.toSorted((left, right) =>
    key(left.Id) < key(right.Id) ? -1 : key(left.Id) > key(right.Id) ? 1 : 0));
}
