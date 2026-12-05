import type { PostgresDatabase } from '../database/postgres.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';

export type FolderWork<Result> = Result | PromiseLike<Result>;
export type FolderItemCallback<Result> = (item: NativeItemEntity) => FolderWork<Result>;

export interface NativeItemBorrower {
  withItem<Result>(id: string, operation: (item: NativeItemEntity | null) => FolderWork<Result>): Promise<Result>;
}

export interface FolderHydrationLibrary {
  load(session: PostgresDatabase, user: null, options: { baseRows: readonly object[]; includeUserData: true;
    includeFolderLinks: true; includeManualLinks: false; includeLinkGraph: true }): FolderWork<{
      byId: ReadonlyMap<string, NativeItemEntity>;
      dispose(options: { session: PostgresDatabase }): FolderWork<void>;
    }>;
}

export type FolderPageOptions = { after?: bigint; limit?: number };
export interface FolderPage {
  readonly entries: readonly { readonly ordinal: bigint; readonly slot: string; readonly item: NativeItemEntity }[];
  readonly after: bigint;
}
