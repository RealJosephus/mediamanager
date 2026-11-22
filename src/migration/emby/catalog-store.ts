import { DatabaseSync } from 'node:sqlite';
import type { SQLOutputValue, StatementSync } from 'node:sqlite';
import { deserialize, serialize } from 'node:v8';

// Each operation owns a temporary SQLite database. Its page cache is bounded,
// and SQLite removes the temporary file when the connection closes.
export class CatalogStore {
  readonly database = new DatabaseSync('');
  private nextTable = 0;
  constructor() {
    this.database.exec('PRAGMA cache_size=-8192; PRAGMA temp_store=FILE; PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; BEGIN');
  }
  map<K, V>() { return new CatalogMap<K, V>(this.database, 'records_' + ++this.nextTable); }
  close() { this.database.close(); }
}

// A type prefix keeps native SQLite integers, JS numbers and identity strings
// distinct, including across reads from a second statement.
function encodeKey(key: unknown): string {
  if (typeof key === 'string') return 's' + key;
  if (typeof key === 'bigint') return 'i' + key;
  if (typeof key === 'number') return 'n' + key;
  if (key === null) return '-';
  if (key === undefined) return 'u';
  if (key instanceof Uint8Array) return 'b' + Buffer.from(key).toString('base64');
  throw new TypeError('Expected a scalar exchange catalog key.');
}
function decodeKey(key: string): unknown {
  switch (key[0]) {
    case 's': return key.slice(1);
    case 'i': return BigInt(key.slice(1));
    case 'n': return Number(key.slice(1));
    case '-': return null;
    case 'u': return undefined;
    case 'b': return Buffer.from(key.slice(1), 'base64');
    default: throw new Error('Invalid exchange catalog key.');
  }
}

// Keep ordinary rows in SQLite as TEXT. Binary serialization of each long
// overview creates native buffers on both writes and reads during every scan.
// Native cells, shared references and non-JSON values retain their binary form.
function jsonTree(value: unknown, seen: Set<object>): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== 'object' || seen.has(value) || 'toJSON' in value) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length) return false;
    for (const member of value) if (!jsonTree(member, seen)) return false;
    return true;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  for (const member of Object.values(value)) if (!jsonTree(member, seen)) return false;
  return true;
}
function encodeValue(value: unknown) {
  return jsonTree(value, new Set()) ? JSON.stringify(value) : serialize(value);
}
function decodeValue<V>(stored: SQLOutputValue): V {
  if (typeof stored === 'string') return JSON.parse(stored) as V;
  if (stored instanceof Uint8Array) return deserialize(stored) as V;
  throw new TypeError('Expected JSON text or native bytes in the exchange catalog.');
}

class CatalogMap<K, V> implements Map<K, V> {
  readonly [Symbol.toStringTag] = 'Map';
  private readonly lookup: StatementSync;
  private readonly contains: StatementSync;
  private readonly put: StatementSync;
  private readonly remove: StatementSync;
  private readonly count: StatementSync;
  private readonly erase: StatementSync;
  private readonly pages: StatementSync;
  private readonly keyPages: StatementSync;
  constructor(db: DatabaseSync, table: string) {
    db.exec('CREATE TABLE ' + table + '(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, value NOT NULL)');
    this.lookup = db.prepare('SELECT value FROM ' + table + ' WHERE id=?');
    this.contains = db.prepare('SELECT 1 FROM ' + table + ' WHERE id=?');
    this.put = db.prepare('INSERT INTO ' + table + '(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value');
    this.remove = db.prepare('DELETE FROM ' + table + ' WHERE id=?');
    this.count = db.prepare('SELECT count(*) AS n FROM ' + table);
    this.erase = db.prepare('DELETE FROM ' + table);
    this.pages = db.prepare('SELECT seq,id,value FROM ' + table + ' WHERE seq>? ORDER BY seq LIMIT 32');
    this.keyPages = db.prepare('SELECT seq,id FROM ' + table + ' WHERE seq>? ORDER BY seq LIMIT 128');
  }
  get size() { return Number(this.count.get()?.n); }
  get(key: K): V | undefined {
    const row = this.lookup.get(encodeKey(key));
    return row && decodeValue<V>(row.value);
  }
  has(key: K) { return Boolean(this.contains.get(encodeKey(key))); }
  set(key: K, value: V) { this.put.run(encodeKey(key), encodeValue(value)); return this; }
  delete(key: K) { return this.remove.run(encodeKey(key)).changes !== 0; }
  clear() { this.erase.run(); }
  private *scan(query: StatementSync) {
    let cursor = 0;
    for (;;) {
      const page = query.all(cursor);
      if (!page.length) return;
      for (const row of page) { cursor = Number(row.seq); yield row; }
    }
  }
  *keys(): Generator<K, undefined> { for (const row of this.scan(this.keyPages)) yield decodeKey(String(row.id)) as K; }
  *values(): Generator<V, undefined> { for (const row of this.scan(this.pages)) yield decodeValue<V>(row.value); }
  *entries(): Generator<[K, V], undefined> {
    for (const row of this.scan(this.pages)) yield [decodeKey(String(row.id)) as K, decodeValue<V>(row.value)];
  }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn: (value: V, key: K, map: Map<K, V>) => void, receiver?: unknown) {
    for (const [key, value] of this) fn.call(receiver, value, key, this);
  }
}

export { CatalogOverlay, catalogList, catalogMap, catalogSet, concatenate, select } from './catalog-collections.js';
