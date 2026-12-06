import { createNativeItemCohort } from './native-item-cohort.js';
import { boxSetDisplayOrder } from './boxset-state.js';
import { withYearTraversal } from './year-traversal.js';
import { prepareYearOrder, withYearMemoryOrder } from './year-memory-order.js';
import { yearsFailure } from './postgres-years-source.js';
import type { NativeItemCohort } from './native-item-cohort.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { FolderWork } from './postgres-folder-contracts.js';
import type { YearWinnerSource } from './postgres-years-source.js';
import type { YearFolderState } from './year-folder-source.js';
import type { YearSorting } from './year-memory-order.js';
import type { YearTraversalInput, YearTraversalOptions } from './year-traversal.js';

export type YearQueryInput = YearTraversalInput & YearSorting & { parentId?: string | null; recursive?: boolean; fields?: readonly string[] };
type YearQueryOptions<State extends YearFolderState, User, Item> = Omit<YearTraversalOptions<State, User>, 'recursive' | 'input' | 'library'> & {
  library: YearTraversalOptions<State, User>['library'] & { getYear(year: number): FolderWork<NativeItemEntity> };
  input: YearQueryInput;
  projectPage(items: readonly NativeItemEntity[]): FolderWork<readonly Item[]>;
};
type NamedYearSlot = { Ordinal: bigint; SlotKey: string };

/** YearsController creates every positive distinct by-name entity before its
 * response window. Source counts, Guid winners and stable memory order remain
 * SQL-owned; DTO hydration is bounded independently of an unbounded Limit. */
export async function queryYears<State extends YearFolderState, User extends { Id: string } | null | undefined, Item>(
  { library, database, input, user, hasUser, parent, state, virtualChildren, specialChildren, visiblePage, projectPage, signal }:
  YearQueryOptions<State, User, Item>) {
  return withYearTraversal({ library, database, input, user, hasUser, parent, state,
    recursive: input.recursive !== false, virtualChildren, specialChildren, visiblePage, signal }, async source => {
    let catalogue: NativeItemCohort | undefined, order: ReturnType<typeof prepareYearOrder> | undefined;
    let failed = false, primary: unknown, emptyNameWindow = false;
    const linkedChildren = library.options.linkedChildren;
    if (!linkedChildren) throw new TypeError('Year queries require the shared relation repository.');
    const activeCatalogue = () => {
      if (!catalogue) throw new Error('The named Year cohort is unavailable.');
      return catalogue;
    };
    try {
      // Year factories commit in source order while response captures use
      // bounded pages before the final SQL sort and window.
      const pending: { item: NativeItemEntity; ordinal: bigint }[] = [];
      const flush = async () => {
        if (!pending.length) return;
        const captured = activeCatalogue();
        const slots = await captured.captureSlots(pending.map(entry => entry.item));
        await captured.appendSlots(slots, { ordinals: pending.map(entry => entry.ordinal) });
        pending.length = 0;
      };
      const extracted = await source.seal(async (year, position) => {
        const item = await library.getYear(year);
        if (!emptyNameWindow) {
          pending.push({ item, ordinal: position });
          if (pending.length === 128) await flush();
        }
      }, {
        ...(hasUser && parent.Type === 'BoxSet' ? {
          withSortedWinners: (raw, consume) => withYearMemoryOrder({ database, source: raw,
            sortBy: [boxSetDisplayOrder(parent)], sortOrder: ['Ascending'], user,
            configuration: library.options.configuration, signal }, consume),
        } : {}),
        beforeExtract: async () => {
          order = prepareYearOrder(input.sortBy, input.sortOrder, user);
          if (order.failure && !order.createBeforeFailure) throw order.failure;
          // A Name comparison cannot affect an empty window. Still resolve
          // every Year in source order, including its writes and failures.
          emptyNameWindow = input.limit === 0 && order.sortBy.length === 1
            && String(order.sortBy[0]).toLowerCase() === 'name';
          if (!emptyNameWindow) catalogue = await createNativeItemCohort({ linkedChildren });
        },
        afterExtract: () => { if (order?.failure) throw order.failure; },
      });
      if (emptyNameWindow) {
        signal?.throwIfAborted();
        return { Items: [], TotalRecordCount: extracted.total, StartIndex: input.startIndex ?? 0 };
      }
      await flush();
      const captured = activeCatalogue();
      await captured.flush();
      const plan = captured.orderedPlan();
      const named = Object.freeze<YearWinnerSource>({ withSlot: (slot, operation) => captured.withSlot(slot, operation),
        withSlots: (slots, operation) => captured.withSlots(slots, operation),
        async page(after = 0n) {
          const offset = plan.values.length;
          return (await database.client.query<NamedYearSlot>({ text: `SELECT source."Ordinal",source."SlotKey" FROM (${plan.text}) source
            WHERE source."Ordinal">$${offset + 1} ORDER BY source."Ordinal" LIMIT 128`, values: [...plan.values, after], signal })).rows
            .map(row => ({ position: BigInt(row.Ordinal), slot: row.SlotKey }));
        },
      });
      if (!order) throw new Error('The Year sort order is unavailable.');
      return await withYearMemoryOrder({ database, source: named, sortBy: order.sortBy, sortOrder: order.sortOrder, user,
        configuration: library.options.configuration, startIndex: input.startIndex ?? 0, limit: input.limit, signal }, async ordered => {
        const Items: Item[] = [];
        for (let after = 0n;;) {
          const page = await ordered.page(after);
          if (!page.length) break;
          const items: NativeItemEntity[] = [];
          await captured.withSlots(page.map(row => row.slot), async item => {
            items.push(item);
            // withSlots keeps every borrowed item alive through the final
            // callback, so one bounded DTO page observes their live values.
            if (items.length === page.length) Items.push(...await projectPage(items));
          });
          after = page[page.length - 1].position;
        }
        return { Items, TotalRecordCount: extracted.total, StartIndex: input.startIndex ?? 0 };
      });
    } catch (reason) { failed = true; primary = reason; throw reason; }
    finally {
      const reasons: unknown[] = [];
      for (const release of [() => catalogue?.release(), () => linkedChildren.flushReleases({ session: database })]) {
        try { await release(); } catch (reason) { reasons.push(reason); }
      }
      if (reasons.length) throw yearsFailure(failed ? [primary, ...reasons] : reasons);
    }
  });
}
