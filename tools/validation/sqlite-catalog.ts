import type { SQLOutputValue } from 'node:sqlite';

/** Columns returned by SQLite's table_info and table_xinfo pragmas. */
export interface SqliteColumn extends Record<string, SQLOutputValue> {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: SQLOutputValue;
  pk: number;
}
