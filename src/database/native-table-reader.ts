import type { NativeTextConsumer } from './native-text.js';
import type { PostgresDynamicTable, PostgresExchangeRow, PostgresRowsOptions, PostgresRuntimeColumn,
  PostgresRuntimeTable, PostgresRuntimeTables } from './postgres-contracts.js';

type RowsOptions = PostgresRowsOptions & { consumer?: NativeTextConsumer };
type RowSource = { rows(name: string, options?: RowsOptions): object[] | Promise<object[]> };

/** Read the same selected columns from either native-schema database. */
export function readNativeRows<Table extends PostgresRuntimeTable, Field extends PostgresRuntimeColumn<Table> = PostgresRuntimeColumn<Table>>(
  database: RowSource, name: Table, options?: PostgresRowsOptions<PostgresRuntimeColumn<NoInfer<Table>>, Field> & { consumer?: 'runtime' }
): Promise<Pick<PostgresRuntimeTables[Table], Field>[]>;
export function readNativeRows<Table extends PostgresRuntimeTable, Field extends PostgresRuntimeColumn<Table> = PostgresRuntimeColumn<Table>>(
  database: RowSource, name: Table, options: PostgresRowsOptions<PostgresRuntimeColumn<NoInfer<Table>>, Field> & { consumer: 'exchange' }
): Promise<Pick<PostgresExchangeRow<PostgresRuntimeTables[Table]>, Field>[]>;
export function readNativeRows<const Name extends string>(
  database: RowSource, name: PostgresDynamicTable<Name>, options?: RowsOptions
): Promise<Record<string, unknown>[]>;
export async function readNativeRows(database: RowSource, name: string, options?: RowsOptions): Promise<object[]> {
  return database.rows(name, options);
}
