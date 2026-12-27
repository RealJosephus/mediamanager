import type { Pool, PoolClient, QueryConfig, QueryResult } from 'pg';
import type { NativeTextCell } from './native-text.js';

/**
 * Register runtime row shapes by table. The schema still validates the
 * physical columns and decodes each selected value.
 */
export interface PostgresRuntimeTables {}

export type PostgresRuntimeTable = Extract<keyof PostgresRuntimeTables, string>;
export type PostgresRuntimeColumn<Table extends PostgresRuntimeTable> = Extract<keyof PostgresRuntimeTables[Table], string>;
export type PostgresDynamicTable<Name extends string> =
  Name & ([Name] extends [PostgresRuntimeTable] ? never : unknown);

type ExchangeCell<Cell> = Cell extends string ? NativeTextCell : Cell;
export type PostgresExchangeRow<Runtime> = { [Column in keyof Runtime]: ExchangeCell<Runtime[Column]> };

export type PostgresRow = Record<string, unknown>;
export interface PostgresRowsOptions<Column extends string = string, Field extends Column = Column> {
  signal?: AbortSignal;
  where?: Readonly<Partial<Record<Column, unknown>>>;
  whereIn?: PostgresValueLists<Column>;
  whereAny?: PostgresValueLists<Column>;
  whereNotNull?: readonly Column[];
  columns?: readonly Field[];
  orderBy?: readonly { column: Column; direction?: 'ASC' | 'DESC' }[];
  limit?: number;
  offset?: number;
  after?: Readonly<Partial<Record<Column, unknown>>>;
}

export type PostgresValueLists<Column extends string = string> = Readonly<Partial<Record<Column, readonly unknown[]>>>;
export type PostgresQueryConfig = Omit<QueryConfig<unknown[]>, 'values'> & { values?: readonly unknown[]; signal?: AbortSignal; rowMode?: 'array'; query_timeout?: number };
export type PostgresQueryArguments = [statement: string | PostgresQueryConfig, values?: unknown[]];
export type PostgresResult<Row extends object = PostgresRow> = QueryResult<Row>;
export type PostgresQuery = <Row extends object = PostgresRow>(...args: PostgresQueryArguments) => Promise<PostgresResult<Row>>;
export type PostgresPool = Pick<Pool, 'options' | 'connect' | 'end' | 'on'>;
export type PostgresPhysicalClient = PoolClient & { readonly id?: unknown; processID?: number };

export type PostgresQueryHook = <Row extends object = PostgresRow>(this: PostgresClient,
  ...args: PostgresQueryArguments) => Promise<PostgresResult<Row>>;

export interface PostgresClient {
  query: PostgresQuery;
  readonly physicalClient?: PostgresPhysicalClient;
  readonly host: string | null;
  readonly port: number | null;
  readonly id?: unknown;
  discardedError?: Error | null;
}
