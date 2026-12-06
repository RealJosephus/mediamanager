import { randomUUID } from 'node:crypto';
import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextBytes, decodeNativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { createNativeItemCohort } from './native-item-cohort.js';
import { nativeItemDescriptor } from './native-item-entity.js';
import { idKey } from './records.js';
import { failureProperty } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresRow } from '../database/postgres-contracts.js';
import type { NativeItemCohort, CohortLinkStore } from './native-item-cohort.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { FolderItemCallback, FolderWork } from './postgres-folder-contracts.js';

export type YearTraversalMode = 'user-recursive' | 'user-direct' | 'user-playlist' | 'user-playlist-direct'
  | 'userless-recursive' | 'userless-direct' | 'leaf' | 'user-view';
type YearSourceOptions = {
  linkedChildren: CohortLinkStore;
  mode: YearTraversalMode;
  includeItemTypes?: readonly string[];
  excludeItemTypes?: readonly string[];
  mediaTypes?: readonly string[];
  signal?: AbortSignal;
  resolveSourceSlot?: Parameters<typeof createNativeItemCohort>[0]['resolveSourceSlot'];
};
type YearOccurrenceOptions = { frame?: string; visible?: boolean; sourceKinds?: readonly string[] };
type YearPath = readonly bigint[];
type YearWorkKind = 'folder' | 'root-links';
type PendingYearWork = { path: YearPath; slot: string; id: string; kind?: YearWorkKind };
type StoredYearPath = readonly (bigint | string | number)[];
type QueuedRow = Omit<PendingYearWork, 'path' | 'kind'> & { path: StoredYearPath; kind: YearWorkKind };
type StoredOccurrence = { ordinal: bigint; slot: string; id: Buffer };
type FrameRow = StoredOccurrence & { runtime_kind: Buffer; folder: boolean };
type FolderRow = StoredOccurrence & { path: StoredYearPath };
type Winner = { position: bigint; slot: string };
type YearRow = { year: number; position: bigint };
export type YearWinnerSource = Pick<NativeItemCohort, 'withSlot' | 'withSlots'> & { page(after?: bigint): Promise<Winner[]> };
type YearConsumer = (year: number, position: bigint) => FolderWork<unknown>;
type WinnerConsumer<Result> = (source: YearWinnerSource) => FolderWork<Result>;
type YearExtractionOptions = {
  withSortedWinners?(source: YearWinnerSource, consume: WinnerConsumer<void>): FolderWork<void>;
  beforeExtract?(): FolderWork<unknown>;
  afterExtract?(): FolderWork<unknown>;
};
type YearIndex = { readonly total: number; page(after?: bigint): Promise<YearRow[]> };

export function yearsFailure(reasons: readonly unknown[]) {
  if (reasons.length === 1) return reasons[0];
  const primary = reasons[0];
  let message = 'Year source cleanup failed.';
  try { if (primary instanceof Error && typeof primary.message === 'string') message = primary.message; } catch { /* Keep the real reason. */ }
  const failure: AggregateError & Partial<Record<'code' | 'status' | 'statusCode', unknown>> =
    new AggregateError(reasons, message, { cause: primary });
  for (const key of ['code', 'status', 'statusCode'] as const) {
    try { if (primary != null && Object.hasOwn(primary, key)) failure[key] = failureProperty(primary, key); } catch { /* Diagnostics do not replace failures. */ }
  }
  return failure;
}

const checkedCount = (value: unknown) => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error('Invalid Year source count.');
  return number;
};

const clientKind = (item: NativeItemEntity) => item.IsFolder && item.SourceType === 'Channel' && !['Channel', 'Season', 'Series'].includes(item.Type)
  ? 'ChannelFolderItem' : item.Type === 'PlaylistsFolder' ? 'ManualPlaylistsFolder' : item.Type;

/** Own YearsController's occurrence source, traversal queue and Guid winners.
 * Typed objects cross the SQL boundary only in bounded pages; the cohort
 * retains their live values until extraction has consumed every winner. */
export async function createPostgresYearsSource(database: PostgresDatabase, {
  linkedChildren, mode, includeItemTypes = [], excludeItemTypes = [], mediaTypes = [], signal, resolveSourceSlot,
}: YearSourceOptions) {
  if (database?.dialect !== 'postgres' || !database.connectionSession || database.inTransaction) {
    throw new TypeError('Year traversal requires an admitted nontransaction PostgreSQL session.');
  }
  if (!['user-recursive', 'user-direct', 'user-playlist', 'user-playlist-direct', 'userless-recursive', 'userless-direct', 'leaf', 'user-view'].includes(mode)) {
    throw new TypeError('Unknown Year traversal mode.');
  }
  const suffix = randomUUID().replaceAll('-', '');
  const queue = q('mm_year_queue_' + suffix), visited = q('mm_year_visited_' + suffix);
  const occurrences = q('mm_year_occurrences_' + suffix), winners = q('mm_year_winners_' + suffix), years = q('mm_year_values_' + suffix);
  const sql = nativeTextSql(database.schemaName), tables = [winners, years, occurrences, visited, queue];
  let cohort: NativeItemCohort | undefined, closing: Promise<void> | undefined;
  let ordinal = 0n, attempted = false, sealed = false;
  const active = () => { if (closing) throw new Error('The Year source is closed.'); signal?.throwIfAborted(); };
  const close = ({ failed = false }: { failed?: boolean } = {}) => closing ??= (async () => {
    const failures: unknown[] = [];
    if (attempted) for (const table of tables) try { await database.client.query(`DROP TABLE IF EXISTS ${table}`); }
    catch (reason) {
      if (!(failed && database.inTransaction && failureProperty(reason, 'code') === '25P02')) failures.push(reason);
    }
    try { await cohort?.release(); } catch (reason) { failures.push(reason); }
    try { await linkedChildren.flushReleases({ session: database }); } catch (reason) { failures.push(reason); }
    if (failures.length) {
      database.discardConnection(failures[0]); throw yearsFailure(failures);
    }
  })();
  const query = <Row extends object = PostgresRow>(text: string, values?: unknown[]) => database.client.query<Row>({ text, values, signal });
  try {
    active();
    const captured = cohort = await createNativeItemCohort({ linkedChildren, resolveSourceSlot });
    attempted = true;
    await query(`CREATE TEMP TABLE ${queue}(path bigint[] PRIMARY KEY,slot uuid NOT NULL,id text NOT NULL,kind text NOT NULL,done boolean NOT NULL DEFAULT FALSE);
      CREATE TEMP TABLE ${visited}(id text PRIMARY KEY);
      CREATE TEMP TABLE ${occurrences}(ordinal bigint PRIMARY KEY,frame uuid NOT NULL,path bigint[] NOT NULL,
        slot uuid NOT NULL,id bytea NOT NULL,kind bytea NOT NULL,runtime_kind bytea NOT NULL,media_type bytea,folder boolean NOT NULL,
        visible boolean NOT NULL,eligible boolean NOT NULL DEFAULT TRUE,matched boolean NOT NULL DEFAULT FALSE);
      CREATE TEMP TABLE ${years}(year integer PRIMARY KEY,position bigint NOT NULL)`);
    const append = async (items: readonly NativeItemEntity[], paths: readonly YearPath[], {
      frame = randomUUID(), visible = !mode.startsWith('user-'), sourceKinds,
    }: YearOccurrenceOptions = {}) => {
      active(); if (sealed) throw new Error('The Year source is already sealed.');
      if (!Array.isArray(items) || !items.length || items.length > 128 || paths.length !== items.length) throw new TypeError('Year occurrences require 1..128 typed items and paths.');
      const pageItems: readonly NativeItemEntity[] = items;
      const slots = await captured.captureSlots(pageItems);
      active();
      const rows = pageItems.map((item, index) => ({ ordinal: ++ordinal,
        frame, path: paths[index], slot: slots[index], id: nativeTextBytes(item.Id),
        kind: nativeTextBytes(clientKind(item)), runtimeKind: nativeTextBytes(item.Type), media: item.MediaType == null ? null : nativeTextBytes(String(item.MediaType)),
        folder: Boolean(item.IsFolder && nativeItemDescriptor(item.NativeType).family === 'folder'), visible }));
      await query(`INSERT INTO ${occurrences}(ordinal,frame,path,slot,id,kind,runtime_kind,media_type,folder,visible)
        VALUES ${rows.map((_, index) => '(' + Array.from({ length: 10 }, (_, column) =>
          '$' + (index * 10 + column + 1) + (column === 2 ? '::bigint[]' : '')).join(',') + ')').join(',')}`,
      rows.flatMap(row => [row.ordinal, row.frame, row.path, row.slot, row.id, row.kind, row.runtimeKind, row.media, row.folder, row.visible]));
      if (sourceKinds) await query(`UPDATE ${occurrences} SET eligible=runtime_kind=ANY($2::bytea[])
        WHERE ordinal=ANY($1::bigint[])`, [rows.map(row => row.ordinal), sourceKinds.map(nativeTextBytes)]);
      await query(`UPDATE ${occurrences} SET matched=${mode === 'user-view' ? 'TRUE' : `
        (cardinality($2::bytea[])=0 OR kind=ANY($2)) AND NOT(kind=ANY($3::bytea[]))
        AND (cardinality($4::bytea[])=0 OR media_type=ANY($4))`} WHERE ordinal=ANY($1::bigint[])`,
      mode === 'user-view' ? [rows.map(row => row.ordinal)]
        : [rows.map(row => row.ordinal), includeItemTypes.map(nativeTextBytes), excludeItemTypes.map(nativeTextBytes), mediaTypes.map(nativeTextBytes)]);
      return rows.map(row => ({ ordinal: row.ordinal, slot: row.slot, id: decodeNativeTextBytes(row.id), folder: row.folder }));
    };
    const source = { close, append,
      async capture(item: NativeItemEntity) { active(); return captured.captureSlot(item); },
      async withSlot<Result>(slot: string, operation: FolderItemCallback<Result>) { active(); return captured.withSlot(slot, operation); },
      async withSlots<Result>(slots: readonly string[], operation: (item: NativeItemEntity, slot: string) => FolderWork<Result>) {
        active(); return captured.withSlots(slots, operation);
      },
      async enqueue({ path, slot, id, kind = 'folder' }: PendingYearWork) {
        active(); await query(`INSERT INTO ${queue}(path,slot,id,kind) VALUES($1,$2,$3,$4)`, [path, slot, idKey(id), kind]);
      },
      async next() {
        active();
        for (;;) {
          const row = (await query<QueuedRow>(`UPDATE ${queue} work SET done=TRUE
            WHERE work.path=(SELECT path FROM ${queue} WHERE NOT done ORDER BY path LIMIT 1)
            RETURNING work.path,work.slot,work.id,work.kind`)).rows[0];
          if (!row) return null;
          if (mode === 'user-recursive' && row.kind === 'folder'
            && !(await query(`INSERT INTO ${visited}(id) VALUES($1) ON CONFLICT DO NOTHING`, [row.id])).rowCount) continue;
          return { ...row, path: row.path.map(BigInt) };
        }
      },
      async framePage(frame: string, after = 0n) {
        active(); return (await query<FrameRow>(`SELECT ordinal,slot,id,runtime_kind,folder FROM ${occurrences}
          WHERE frame=$1 AND ordinal>$2 AND eligible ORDER BY ordinal LIMIT 128`, [frame, after])).rows
          .map(row => ({ ordinal: BigInt(row.ordinal), slot: row.slot, id: decodeNativeTextBytes(row.id),
            type: decodeNativeTextBytes(row.runtime_kind), folder: row.folder }));
      },
      async setVisible(rows: readonly { ordinal: bigint }[], mask: readonly boolean[]) {
        active(); if (rows.length > 128 || rows.length !== mask.length || mask.some(value => typeof value !== 'boolean')) throw new TypeError('Year visibility needs one decision per bounded occurrence.');
        if (!rows.length) return;
        await query(`UPDATE ${occurrences} source SET visible=decision.visible FROM
          unnest($1::bigint[],$2::boolean[]) decision(ordinal,visible) WHERE source.ordinal=decision.ordinal`, [rows.map(row => row.ordinal), mask]);
      },
      async folders(frame: string, after = 0n) {
        active(); return (await query<FolderRow>(`SELECT ordinal,slot,id,path FROM ${occurrences}
          WHERE frame=$1 AND ordinal>$2 AND eligible AND visible AND folder ORDER BY ordinal LIMIT 128`, [frame, after])).rows
          .map(row => ({ ordinal: BigInt(row.ordinal), slot: row.slot, id: decodeNativeTextBytes(row.id), path: row.path.map(BigInt) }));
      },
      async withWinners<Result>(consume: WinnerConsumer<Result>) {
        if (typeof consume !== 'function') throw new TypeError('Year child winners require a consumer.');
        return seal(null, { consumeWinners: consume });
      },
      seal,
    };
    function seal(onYear: YearConsumer, options?: YearExtractionOptions): Promise<YearIndex>;
    function seal<Result>(onYear: YearConsumer | null, options: YearExtractionOptions & { consumeWinners: WinnerConsumer<Result> }): Promise<Result>;
    async function seal<Result>(onYear: YearConsumer | null, {
      withSortedWinners, beforeExtract, afterExtract, consumeWinners,
    }: YearExtractionOptions & { consumeWinners?: WinnerConsumer<Result> } = {}): Promise<YearIndex | Result> {
        active(); if (sealed) throw new Error('Year extraction has already started.'); sealed = true;
        if (typeof onYear !== 'function' && !consumeWinners) throw new TypeError('Year extraction requires its by-name consumer.');
        await captured.flush();
        let selection: string;
        if (['userless-direct', 'leaf', 'user-view'].includes(mode)) {
          selection = `SELECT row_number() OVER(ORDER BY ordinal) AS position,slot FROM ${occurrences} WHERE eligible AND matched AND visible`;
        } else {
          const order = mode === 'userless-recursive' ? 'path' : 'ordinal';
          const direct = mode === 'user-direct' || mode === 'user-playlist-direct';
          const predicate = (direct ? 'eligible AND visible' : 'eligible AND visible AND matched')
            + (mode.startsWith('user-playlist') ? ' AND NOT folder' : '');
          selection = `WITH ranked AS (SELECT *, first_value(${order}) OVER(PARTITION BY ${sql.guidKey('id')} ORDER BY ${order}) AS first_position,
            row_number() OVER(PARTITION BY ${sql.guidKey('id')} ORDER BY ${order} DESC) AS rank FROM ${occurrences} WHERE ${predicate})
            SELECT row_number() OVER(ORDER BY first_position) AS position,slot FROM ranked WHERE rank=1${direct ? ' AND matched' : ''}`;
        }
        await query(`CREATE TEMP TABLE ${winners} AS ${selection}`);
        await query(`CREATE UNIQUE INDEX ON ${winners}(position)`);
        const plain = Object.freeze<YearWinnerSource>({ withSlot: (slot, operation) => captured.withSlot(slot, operation),
          withSlots: (slots, operation) => captured.withSlots(slots, operation),
          async page(after = 0n) {
            active(); return (await query<Winner>(`SELECT position,slot FROM ${winners}
              WHERE position>$1 ORDER BY position LIMIT 128`, [after])).rows.map(row => ({ position: BigInt(row.position), slot: row.slot }));
          } });
        if (consumeWinners) return consumeWinners(plain);
        const extract = async (ordered: YearWinnerSource) => {
          await beforeExtract?.();
          for (let after = 0n;;) {
            const rows = await ordered.page(after);
            if (!rows.length) break;
            let index = 0;
            await ordered.withSlots(rows.map(row => row.slot), async item => {
              const row = rows[index++];
              active();
              const year = item.ProductionYear;
              if (year != null && year > 0) {
                const inserted = await query(`INSERT INTO ${years}(year,position) VALUES($1,$2)
                  ON CONFLICT(year) DO NOTHING RETURNING year`, [year, row.position]);
                if (inserted.rows.length) await onYear?.(year, row.position);
              }
            });
            after = rows[rows.length - 1].position;
          }
          await afterExtract?.();
        };
        if (withSortedWinners) await withSortedWinners(plain, extract);
        else await extract(plain);
        const total = checkedCount((await query<{ total: bigint }>(mode === 'user-recursive' || mode === 'user-view'
          ? `SELECT count(*) AS total FROM ${occurrences} WHERE eligible AND visible AND matched`
          : mode === 'user-playlist' ? `SELECT count(*) AS total FROM ${winners}`
          : `SELECT count(*) AS total FROM ${years}`)).rows[0].total);
        return Object.freeze({ total, async page(after = 0n) {
          active(); return (await query<YearRow>(`SELECT year,position FROM ${years} WHERE position>$1 ORDER BY position LIMIT 128`, [after])).rows
            .map(row => ({ year: row.year, position: BigInt(row.position) }));
        } });
    }
    return Object.freeze(source);
  } catch (reason) {
    try { await close({ failed: true }); } catch (cleanup) { throw yearsFailure([reason, cleanup]); }
    throw reason;
  }
}

export type PostgresYearsSource = Awaited<ReturnType<typeof createPostgresYearsSource>>;
