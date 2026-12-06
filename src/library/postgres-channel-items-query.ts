import { randomUUID } from 'node:crypto';
import { quoteIdentifier as q, tableDefinition } from '../database/model.js';
import { decodeValue } from '../database/values.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { decodeNativeTextBytes } from '../database/native-text.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import { withPostgresNativeQueryJitOff } from '../database/postgres-native-query-jit.js';
import { idKey, nonemptyId } from './records.js';
import { failureProperty } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresRow } from '../database/postgres-contracts.js';
import type { ItemQueryOptions, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { SessionUser } from '../sessions/session-contracts.js';

type SortEntry = readonly [sort: string | number, order: string | number];
export type ChannelViewer = SessionUser & {
  Configuration?: Partial<UserSnapshot['Configuration']> | null;
  Policy?: Partial<UserSnapshot['Policy']> | null;
};
export interface ChannelItemsQuery {
  User?: ChannelViewer | null;
  UserId?: string | null;
  ParentId?: string | null;
  ChannelIds?: readonly string[] | null;
  IncludeItemTypes?: readonly string[] | null;
  ExcludeItemTypes?: readonly string[] | null;
  MediaTypes?: readonly string[] | null;
  OrderBy?: readonly SortEntry[] | null;
  StartIndex?: number | null;
  Limit?: number | null;
  IsFolder?: boolean | null;
  IsPlayed?: boolean | null;
  IsFavorite?: boolean | null;
  IsResumable?: boolean | null;
  IsLiked?: boolean | null;
  IsFavoriteOrLiked?: boolean | null;
  EnableTotalRecordCount?: boolean | null;
  GroupByPresentationUniqueKey?: boolean | null;
  Recursive?: boolean | null;
  Fields?: readonly string[] | null;
}
type ChannelQueryOptions = Pick<ItemQueryOptions, 'userId' | 'visibility' | 'scope'>;
export type ChannelItemRow = PostgresRow & { Id: string };
type StaleChannelRow = { Id: string; Ordinal: number };
type ChannelPageRow = PostgresRow & { Id: Buffer; __ordinal: bigint | number | string };
type PageWindow = { offset?: number; limit?: number };
type ChannelSelection<Row> = Readonly<{
  total: number | null; selectedCount: number; startIndex: number;
  close(primaryError?: unknown): Promise<void>;
  page(window?: PageWindow): Promise<{ rows: Row[]; total: number | null; startIndex: number }>;
}>;

function request(query: ChannelItemsQuery): PostgresItemQuery {
  const names = { IsFolder: 'isfolder', IsPlayed: 'isplayed', IsFavorite: 'isfavorite', IsResumable: 'isresumable',
    IsLiked: 'likes', IsFavoriteOrLiked: 'favoriteorlikes', ChannelIds: 'channelids', IncludeItemTypes: 'includeitemtypes',
    ExcludeItemTypes: 'excludeitemtypes', MediaTypes: 'mediatypes',
    EnableTotalRecordCount: 'enabletotalrecordcount' };
  const fields: Readonly<Record<string, unknown>> = Object(query);
  const input: PostgresItemQuery = Object.fromEntries(Object.entries(names).filter(([name]) => fields[name] != null).map(([name, key]) => [key, fields[name]]));
  input.startindex = Math.max(0, query.StartIndex ?? 0);
  input.limit = query.Limit ?? undefined;
  if (query.OrderBy?.length) {
    input.sortby = query.OrderBy.map(order => order[0]); input.sortorder = query.OrderBy.map(order => order[1]);
  }
  return input;
}

export function buildPostgresChannelItemsQuery(database: PostgresDatabase, query: ChannelItemsQuery,
  { userId, visibility, scope = {} }: ChannelQueryOptions = {}) {
  const presentationGrouping = !query.IncludeItemTypes?.length || query.IncludeItemTypes.some(type =>
    ['Episode', 'Video', 'Movie', 'MusicVideo', 'Series', 'Season'].includes(type));
  return buildPostgresItemPageQuery(database, request(query), { userId, visibility,
    scope: { ...scope, ...(nonemptyId(query.ParentId) ? query.Recursive === true
      ? { ancestorId: query.ParentId } : { parentId: query.ParentId } : {}) },
    groupByPresentationKey: Boolean(userId) && presentationGrouping && query.IsResumable !== true
      && query.GroupByPresentationUniqueKey !== false, includeOrdinal: true });
}

/** Capture the repository selection before the first DTO or deletion effect.
 * The finite producer list is used only by the stale selection's SQL EXCEPT. */
function capture(database: PostgresDatabase, query: ChannelItemsQuery, liveIds: undefined, options?: ChannelQueryOptions): Promise<ChannelSelection<ChannelItemRow>>;
function capture(database: PostgresDatabase, query: ChannelItemsQuery, liveIds: readonly string[], options?: ChannelQueryOptions): Promise<ChannelSelection<StaleChannelRow>>;
async function capture(database: PostgresDatabase, query: ChannelItemsQuery, liveIds: readonly string[] | undefined,
  { userId, visibility, scope = {} }: ChannelQueryOptions = {}): Promise<ChannelSelection<ChannelItemRow | StaleChannelRow>> {
  if (database?.dialect !== 'postgres' || database.connectionSession !== true || database.connectionActive !== true) {
    throw new TypeError('Channel item selections require an active owned PostgreSQL session.');
  }
  if (liveIds !== undefined && (!Array.isArray(liveIds) || liveIds.some(id => typeof id !== 'string'))) {
    throw new TypeError('Stale channel selection requires finite native identities.');
  }
  const source = buildPostgresChannelItemsQuery(database, query, { userId, visibility, scope });
  const name = 'mm_channel_items_' + randomUUID().replaceAll('-', ''), captured = `${q('pg_temp')}.${q(name)}`;
  const table = `${q(database.schemaName)}.${q('BaseItems')}`, values = [...source.values];
  let closing: Promise<void> | undefined, attempted = false;
  const close = (primaryError?: unknown) => closing ??= (async () => {
    if (!attempted) return;
    try { await database.client.query(`DROP TABLE IF EXISTS ${captured}`); }
    catch (error) {
      if (primaryError && database.inTransaction && failureProperty(error, 'code') === '25P02') return;
      database.discardConnection(error);
      if (primaryError) {
        const message = failureProperty(primaryError, 'message');
        throw new AggregateError([primaryError, error], message === undefined ? undefined : String(message), { cause: primaryError });
      }
      throw error;
    }
  })();
  try {
    attempted = true;
    let selected = '';
    if (liveIds !== undefined) {
      values.push(liveIds.map(idKey));
      const sql = nativeTextSql(database.schemaName);
      selected = `WHERE source."Id" IS NOT NULL AND ${sql.guidKey('source."Id"')} IN
        (SELECT ${sql.guidKey('candidate."Id"')} FROM source candidate WHERE candidate."Id" IS NOT NULL
         EXCEPT SELECT unnest($${values.length}::text[]))`;
    }
    await withPostgresNativeQueryJitOff(database, session => session.client.query({ text: `CREATE TEMP TABLE ${q(name)} AS WITH source AS (${source.text})
      SELECT item.*, source."__ordinal", source."TotalRecordCount" AS "__native_count"
      FROM source LEFT JOIN ${table} item ON item."Id" = source."Id" ${selected}`, values }));
    const counts = (await database.client.query<{ selected: bigint | number | string; native: bigint | number | string }>(`SELECT count("Id")::bigint AS selected,
      COALESCE(max("__native_count"), 0)::bigint AS native FROM ${captured}`)).rows[0];
    const selectedCount = Number(counts.selected);
    const total = query.EnableTotalRecordCount === false ? null : Number(liveIds !== undefined ? counts.selected : counts.native);
    if (!Number.isSafeInteger(selectedCount) || selectedCount < 0 || total !== null && (!Number.isSafeInteger(total) || total < 0)) throw new Error('PostgreSQL returned an invalid channel item count.');
    const startIndex = query.StartIndex ?? 0, columns = tableDefinition('BaseItems').columns;
    const projection = liveIds === undefined ? columns.map(column => q(column.name)).join(', ') : '"Id"';
    const selectedSql = `SELECT ${projection}, "__ordinal" FROM ${captured} WHERE "Id" IS NOT NULL ORDER BY "__ordinal"`;
    return Object.freeze({ total, selectedCount, startIndex, close,
      page: async ({ offset = 0, limit = 128 }: PageWindow = {}) => {
        if (closing) throw new Error('Channel item selection is closed.');
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 128) {
          throw new TypeError('Channel item pages require a nonnegative offset and at most 128 rows.');
        }
        const result = await database.client.query<ChannelPageRow>({ text: `${selectedSql} OFFSET $1 LIMIT $2`, values: [offset, limit] });
        const rows = result.rows.map(row => {
          if (liveIds !== undefined) return { Id: decodeNativeTextBytes(row.Id), Ordinal: Number(row.__ordinal) };
          const decoded: PostgresRow = Object.fromEntries(columns.map(column => [column.name, decodeValue(column, row[column.name])]));
          if (typeof decoded.Id !== 'string') throw new TypeError('Expected a decoded channel item identity.');
          return { ...decoded, Id: decoded.Id };
        });
        return { rows, total, startIndex };
      },
    });
  } catch (error) {
    try { await close(error); } catch (cleanup) {
      const message = failureProperty(error, 'message');
      throw new AggregateError([error, cleanup], message === undefined ? undefined : String(message), { cause: error });
    }
    throw error;
  }
}

export function createPostgresChannelItemsQuery(database: PostgresDatabase, query: ChannelItemsQuery, options?: ChannelQueryOptions) {
  return capture(database, query, undefined, options);
}
export function createPostgresStaleChannelItemQuery(database: PostgresDatabase, query: ChannelItemsQuery, liveIds: readonly string[], options?: ChannelQueryOptions) {
  if (!Array.isArray(query?.ChannelIds) || !query.ChannelIds.some(nonemptyId)) {
    throw new TypeError('Stale channel selection requires an explicit channel owner.');
  }
  // LibraryManager.GetItemIds keeps the supplied direct ParentId. Only the
  // later GetItemsResult call expands Recursive into an ancestor scope.
  return capture(database, { ...query, Recursive: false }, liveIds, options);
}
