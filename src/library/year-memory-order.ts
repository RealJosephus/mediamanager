import { randomUUID } from 'node:crypto';
import { quoteIdentifier as q } from '../database/model.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import { withPostgresNativeQueryJitOff } from '../database/postgres-native-query-jit.js';
import { createPostgresNativeItemQueryProjection } from './postgres-native-item-query-projection.js';
import { yearsFailure } from './postgres-years-source.js';
import { libraryError } from './records.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQueryOptions } from '../database/postgres-item-query-contracts.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { YearWinnerSource } from './postgres-years-source.js';
import type { FolderWork } from './postgres-folder-contracts.js';

type SortTerms = readonly (string | number)[];
type SortUser = { Id: string };
export type YearSorting = { sortBy?: SortTerms; sortOrder?: SortTerms; startIndex?: number | null; limit?: number | null };
type YearMemoryOptions = YearSorting & { database: PostgresDatabase; source: YearWinnerSource; user?: SortUser | null;
  configuration?: ItemQueryOptions['memorySortConfiguration']; signal?: AbortSignal };
type CapturedOccurrence = { item: NativeItemEntity; slot: string; ordinal: bigint };
type SortedYearRow = { position: bigint; slot: string };

// The registered IUserBaseItemComparer implementations fail when Sort obtains
// the comparer, before a lazy sequence is enumerated. A preceding Random has
// already enumerated that sequence and therefore committed its Year prefix.
const userComparers = new Set(['dateplayed', 'playcount', 'isunplayed', 'isfavoriteorliked']);

export function prepareYearOrder(sortBy: SortTerms = [], sortOrder: SortTerms = [], user?: SortUser | null) {
  if (sortBy.length && sortOrder.length > sortBy.length) throw libraryError(500, 'Index was outside the bounds of the array.');
  const directions = sortBy.map((_, index) => sortOrder[index] ?? sortOrder[0] ?? 'Ascending');
  let enumerated = false;
  for (const name of sortBy) {
    const key = String(name).toLowerCase();
    if (key === 'random') enumerated = true;
    if (!user && userComparers.has(key)) return { sortBy, sortOrder: directions,
      failure: libraryError(400, `Sort key '${name}' requires a user, but none was provided.`), createBeforeFailure: enumerated };
  }
  return { sortBy, sortOrder: directions };
}

/** Sort an owned typed source with the existing memory-comparison SQL. The
 * public window is frozen once; only 128 slot identities enter a result page. */
export async function withYearMemoryOrder<Result>({ database, source, sortBy = [], sortOrder = [], user,
  configuration = {}, startIndex = 0, limit, signal }: YearMemoryOptions, consume: (source: YearWinnerSource) => FolderWork<Result>) {
  const order = prepareYearOrder(sortBy, sortOrder, user);
  if (order.failure) throw order.failure;
  const output = q('mm_year_order_' + randomUUID().replaceAll('-', ''));
  let projection: Awaited<ReturnType<typeof createPostgresNativeItemQueryProjection>> | undefined;
  let attempted = false, failed = false, primary: unknown;
  try {
    const projected = projection = await createPostgresNativeItemQueryProjection(database);
    for (let after = 0n;;) {
      signal?.throwIfAborted();
      const rows = await source.page(after);
      if (!rows.length) break;
      const page: CapturedOccurrence[] = [];
      // Keep the borrowed entities alive until their complete page reaches SQL.
      await source.withSlots(rows.map(row => row.slot), async item => {
        const row = rows[page.length];
        page.push({ item, slot: row.slot, ordinal: row.position });
        if (page.length === rows.length) await projected.appendPage(page);
      });
      after = rows[rows.length - 1].position;
    }
    const plan = buildPostgresItemPageQuery(database, { sortby: order.sortBy, sortorder: order.sortOrder }, {
      nativeItemsPlan: projected.plan(), resumableMode: 'memory', memorySourceOrder: 'occurrence', includeOrdinal: true,
      userId: user?.Id, includeOwnedItems: true, includeAlternateVersions: true, groupByPresentationKey: false,
      memorySortConfiguration: configuration,
    });
    attempted = true;
    await withPostgresNativeQueryJitOff(database, session => session.client.query({
      text: `CREATE TEMP TABLE ${output} AS SELECT "__ordinal" AS position,"__SlotKey" AS slot
        FROM (${plan.text}) ordered WHERE "Id" IS NOT NULL`, values: [...plan.values], signal,
    }));
    await database.client.query(`CREATE UNIQUE INDEX ON ${output}(position)`);
    const skip = Math.max(0, startIndex ?? 0), take = limit == null ? null : Math.max(0, limit);
    return await consume(Object.freeze({ withSlot: source.withSlot, withSlots: source.withSlots,
      async page(after = 0n) {
        signal?.throwIfAborted();
        return (await database.client.query<SortedYearRow>({ text: `SELECT position,slot FROM ${output}
          WHERE position>$1 AND position>$2 AND ($3::bigint IS NULL OR position<=$2+$3) ORDER BY position LIMIT 128`,
        values: [after, skip, take], signal })).rows.map(row => ({ position: BigInt(row.position), slot: row.slot }));
      },
    }));
  } catch (reason) { failed = true; primary = reason; throw reason; }
  finally {
    const failures: unknown[] = [];
    for (const release of [() => attempted && database.client.query(`DROP TABLE IF EXISTS ${output}`), () => projection?.close()]) {
      try { await release(); } catch (reason) { failures.push(reason); }
    }
    if (failures.length) {
      database.discardConnection(failures[0]); throw yearsFailure(failed ? [primary, ...failures] : failures);
    }
  }
}
