export interface PostgresTransactionOptions {
  signal?: AbortSignal;
  readOnly?: boolean;
  isolation?: 'read-committed' | 'repeatable-read';
  lockTimeoutMs?: number;
}

export interface PostgresStore<Database> {
  run<Result>(operation: (database: Database) => Result | PromiseLike<Result>, options?: PostgresTransactionOptions): Promise<Result>;
  transaction<Result>(operation: (database: Database) => Result | PromiseLike<Result>, options?: PostgresTransactionOptions): Promise<Result>;
}

export type RowValueLists<Row> = { readonly [Column in keyof Row]?: readonly Row[Column][] };
export type NativeRowChanges<Row> = Readonly<Partial<Record<keyof Row, unknown>>>;

export interface RowSelection<Row, Column extends keyof Row = keyof Row> {
  where?: Partial<Row>;
  whereIn?: RowValueLists<Row>;
  columns?: readonly Column[];
  limit?: number;
  after?: Partial<Row>;
}

export interface PostgresTableReader<Tables> {
  rows<Table extends keyof Tables, Column extends keyof Tables[Table] = keyof Tables[Table]>(
    table: Table, options?: RowSelection<Tables[Table], Column>
  ): Promise<Pick<Tables[Table], Column>[]>;
}
