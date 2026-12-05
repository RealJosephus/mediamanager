import type { PostgresTableReader, PostgresTransactionOptions, RowValueLists } from '../database/query-contracts.js';
import type { PostgresClient } from '../database/postgres-contracts.js';

export interface ApiKeyRow {
  Id: number;
  AccessToken: string;
  DateCreated: string;
  DateLastActivity: string;
  Name: string;
}

export interface DeviceRow {
  Id: number;
  AccessToken: string;
  AppName: string;
  AppVersion: string;
  DateCreated: string;
  DateLastActivity: string;
  DateModified: string;
  DeviceId: string;
  DeviceName: string;
  IsActive: boolean;
  UserId: string;
}

export interface DeviceOptionRow {
  Id: number;
  CustomName: string | null;
  DeviceId: string;
}

export interface DeviceTables {
  ApiKeys: ApiKeyRow;
  Devices: DeviceRow;
  DeviceOptions: DeviceOptionRow;
}

export interface DeviceDatabase extends PostgresTableReader<DeviceTables> {
  readonly client: Pick<PostgresClient, 'query'>;
  transaction<Result>(operation: (database: DeviceDatabase) => Result | PromiseLike<Result>, options?: PostgresTransactionOptions): Promise<Result>;
  insert<Table extends keyof DeviceTables>(table: Table, values: Omit<DeviceTables[Table], 'Id'>): Promise<DeviceTables[Table]>;
  update<Table extends keyof DeviceTables>(table: Table, keys: Partial<DeviceTables[Table]>, values: Partial<DeviceTables[Table]>): Promise<bigint>;
  delete<Table extends keyof DeviceTables>(table: Table, keys: Partial<DeviceTables[Table]>): Promise<bigint>;
  deleteWhere<Table extends keyof DeviceTables>(
    table: Table, where: Partial<DeviceTables[Table]>, options?: { whereIn?: RowValueLists<DeviceTables[Table]> }
  ): Promise<bigint>;
}
