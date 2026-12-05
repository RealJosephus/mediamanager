import { randomUUID } from 'node:crypto';
import { quoteIdentifier as q, tableDefinition } from '../database/model.js';
import { decodeValue } from '../database/values.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { decodeNativeTextBytes } from '../database/native-text.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQuerySql } from '../database/postgres-item-query-contracts.js';
import type { PostgresStore } from '../database/query-contracts.js';
import { failureProperty } from '../core/operation-failure.js';
import { cachedFolderChildrenSnapshot, readCachedFolderChildren, observeFolderChildrenInvalidation, observeFolderChildIdsInvalidation } from './folder-cache.js';
import { BoundedItemCache } from './bounded-item-cache.js';
import { createNativeItemCohort } from './native-item-cohort.js';
import type { CohortLinkStore, NativeItemCohort } from './native-item-cohort.js';
import { acquireNativeItemLinkOwner, acquireNativeItemLinkBranch, hydrateNativeItemEntity, setNativeItemResource,
  attachNativeItemResourceGraph, withNativeItemResourceAdmission } from './native-item-entity.js';
import type { NativeGraphLease, NativeItemEntity, NativeItemLease } from './native-item-entity-contracts.js';
import { physicalPlan } from './postgres-folder-physical-plan.js';
import { idKey, nonemptyId, libraryError } from './records.js';
import { hasPostgresFolderChildIds, postgresFolderChildIds, capturePostgresFolderChildIds } from './postgres-folder-child-ids.js';
import type { FolderHydrationLibrary, FolderItemCallback, FolderPage, FolderPageOptions, FolderWork,
  NativeItemBorrower } from './postgres-folder-contracts.js';
import type { PostgresLinkedChildrenStore } from './postgres-linked-children.js';

type CachedFolderLinks = CohortLinkStore & Pick<PostgresLinkedChildrenStore, 'count' | 'queueOwnedRelease'>;
export type CachedFolderLibrary = FolderHydrationLibrary & {
  options: { linkedChildren?: CachedFolderLinks; dataPath?: string | null; programDataPath?: string | null };
  itemCreation?: NativeItemBorrower;
  store: Pick<PostgresStore<PostgresDatabase>, 'run'>;
};
type CachedFolderOptions = { session: PostgresDatabase; library: CachedFolderLibrary; item: NativeItemEntity };
type CachedPageOptions = FolderPageOptions & { retainItems?: boolean };
type CachedPageCallback<Result> = (page: FolderPage) => FolderWork<Result>;
type SlotItemsCallback<Result> = (items: readonly NativeItemEntity[]) => FolderWork<Result>;
interface RetainedFolderView {
  readonly cohort: NativeItemCohort;
  retain(): RetainedFolderView;
  run<Result>(operation: (view: NativeItemCohort) => FolderWork<Result>): Promise<Result>;
  release(): Promise<void>;
}
interface CachedFolderSnapshot {
  retain(): RetainedFolderView;
  withSlots<Result>(view: NativeItemCohort, session: PostgresDatabase, slots: readonly string[], retainItems: boolean,
    operation: SlotItemsCallback<Result>): Promise<Result>;
  withRetainedSlot<Result>(view: NativeItemCohort, slot: string, operation: FolderItemCallback<Result>): Promise<Result>;
  withPage<Result>(view: NativeItemCohort, session: PostgresDatabase, options: CachedPageOptions | undefined,
    operation: CachedPageCallback<Result>): Promise<Result>;
}
export interface CachedFolderView {
  retain(): CachedFolderView;
  release(): Promise<void>;
  withPage<Result>(options: CachedPageOptions | undefined, callback: CachedPageCallback<Result>): Promise<Result>;
  withSlots<Result>(slots: readonly string[], callback: SlotItemsCallback<Result>): Promise<Result>;
  pages(): AsyncGenerator<readonly NativeItemEntity[]>;
  withSlot<Result>(slot: string, callback: FolderItemCallback<Result>): Promise<Result>;
  withRetainedSlot<Result>(slot: string, callback: FolderItemCallback<Result>): Promise<Result>;
  pathPlan(): ReturnType<NativeItemCohort['pathPlan']>;
  flush(): Promise<void>;
  orderedPlan(): ItemQuerySql;
}
type ChildrenEntry = { invalidated: boolean; building: boolean; ready?: Promise<CachedFolderSnapshot | null> };
const caches = new WeakMap<NativeItemEntity, ChildrenEntry>(), resourceKey = Symbol('cached Folder children');

async function releaseAll(primary: unknown, message: string, operations: readonly (() => unknown)[]) {
  const errors: unknown[] = [];
  for (const operation of operations) try { await operation(); } catch (error) { errors.push(error); }
  if (!errors.length) return;
  if (!primary && errors.length === 1) throw errors[0];
  const detail = failureProperty(primary, 'message');
  throw new AggregateError(primary ? [primary, ...errors] : errors, detail == null ? message : String(detail),
    primary ? { cause: primary } : undefined);
}

function retainView(cohort: NativeItemCohort, retainRoot: () => NativeGraphLease, links: CachedFolderLinks): RetainedFolderView {
  const current = cohort.retain();
  let root: NativeGraphLease;
  try { root = retainRoot(); }
  catch (error) { links.queueOwnedRelease(() => current.release()); throw error; }
  let released = false;
  return Object.freeze({ cohort: current,
    retain: () => {
      if (released) throw new Error('The cached Folder view has been released.');
      return retainView(current, () => root.retain(), links);
    },
    run: <Result>(operation: (view: NativeItemCohort) => FolderWork<Result>) => {
      const borrowed = current.retain();
      try {
        return root.run(async () => {
          let primary: unknown;
          try { return await operation(borrowed); }
          catch (error) { primary = error; throw error; }
          finally { await releaseAll(primary, 'Cached Folder view release failed.', [() => borrowed.release()]); }
        });
      } catch (error) { links.queueOwnedRelease(() => borrowed.release()); throw error; }
    },
    async release() {
      if (released) return;
      released = true;
      try { await current.release(); } finally { root.release(); }
    },
  });
}

async function build({ session, library, item, children, links }: CachedFolderOptions & {
  children?: readonly NativeItemEntity[]; links: CachedFolderLinks;
},
  entry: ChildrenEntry): Promise<CachedFolderSnapshot | null> {
  const owners = new WeakMap<NativeItemEntity, NativeItemLease>();
  const warm = new Map<string, WeakRef<NativeItemEntity>>();
  const materialized = new BoundedItemCache<string, NativeItemEntity>(128, { onRemove: child => {
    owners.get(child)?.release(); owners.delete(child);
  } });
  let cohort: NativeItemCohort | undefined, held: NativeItemCohort | undefined;
  let subscription: NativeItemLease | undefined, idSubscription: NativeItemLease | undefined;
  let idLease: NativeItemLease | undefined, construction: NativeGraphLease | undefined;
  let binding: ReturnType<typeof setNativeItemResource> | undefined;
  let primary: unknown;
  try {
    let ids = hasPostgresFolderChildIds(item) ? postgresFolderChildIds(item) : null;
    if (ids) idLease = ids.retain();
    let idsInvalidated = false;
    if (hasPostgresFolderChildIds(item)) idSubscription = observeFolderChildIdsInvalidation(item, () => { idsInvalidated = true; });
    subscription = observeFolderChildrenInvalidation(item, () => {
      entry.invalidated = true;
      if (caches.get(item) === entry) caches.delete(item);
      binding?.unbind();
    });
    const captured = cohort = await createNativeItemCohort({ linkedChildren: links,
      resolveLiveItem: (_id, slot) => materialized.peek(slot) ?? warm.get(slot)?.deref(),
      onMaterialize: (child, slot) => {
        if (warm.get(slot)?.deref() !== child) {
          if (!binding) throw new Error('The cached Folder resource is not bound.');
          binding.link(child, { slot });
        }
        warm.set(slot, new WeakRef(child));
      },
      onRelease: () => {
        const failures: unknown[] = [];
        for (const release of [() => materialized.clear(),
          () => { warm.clear(); subscription?.release(); }]) {
          try { release(); } catch (error) { failures.push(error); }
        }
        if (failures.length) throw new AggregateError(failures, 'Cached Folder child branches failed to release.');
      } });
    if (entry.invalidated) return null;
    const resource = binding = setNativeItemResource(item, resourceKey, { retain() {
      const retained = captured.retain(); held = retained;
      return { release: () => links.queueOwnedRelease(() => retained.release()) };
    }, detached() {
      entry.invalidated = true;
      if (caches.get(item) === entry) caches.delete(item);
      subscription?.release();
    } });
    await resource.ready;
    if (entry.invalidated) { resource.unbind(); return null; }
    construction = resource.retain();
    let ordinal = 0n;
    const capturePage = async (values: Iterable<NativeItemEntity>, { live = children !== undefined } = {}) => {
      const page: NativeItemEntity[] = [], pageOwners: NativeItemLease[] = [];
      let failure: unknown;
      try {
        for (const child of values) {
          pageOwners.push(acquireNativeItemLinkOwner(child));
          page.push(child);
        }
        const slots = await captured.captureSlots(page);
        await captured.appendSlots(slots, { ordinals: page.map(() => ++ordinal) });
        if (live) for (const [index, child] of page.entries()) warm.set(slots[index], new WeakRef(child));
      } catch (error) { failure = error; throw error; }
      finally { await releaseAll(failure, 'Captured Folder child cleanup failed.',
        [...pageOwners.map(owner => () => owner.release()), () => links.flushReleases({ session })]); }
    };
    if (children !== undefined) {
      for (let offset = 0; offset < children.length; offset += 128) await capturePage(children.slice(offset, offset + 128));
    } else {
      if (ids && item.Type === 'AggregateFolder' && await ids.empty()) ids = null;
      if (ids) {
        const itemCreation = library.itemCreation;
        if (typeof itemCreation?.withItem !== 'function') throw new TypeError('Folder child ID replay requires the formal item manager.');
        for (let after = 0n;;) {
          const rows = await ids.page(after);
          if (!rows.length) break;
          const page: NativeItemEntity[] = [], pageOwners: NativeItemLease[] = [];
          let pageFailure: unknown;
          try {
            for (const row of rows) {
              const id = decodeNativeTextBytes(row.Id);
              if (!nonemptyId(id)) throw libraryError(400, "Guid can't be empty (Parameter 'id')");
              await itemCreation.withItem(id, child => {
                if (child) { pageOwners.push(acquireNativeItemLinkOwner(child)); page.push(child); }
              });
            }
            await capturePage(page, { live: true });
          } catch (error) { pageFailure = error; throw error; }
          finally { await releaseAll(pageFailure, 'Folder child ID page cleanup failed.',
            [...pageOwners.map(owner => () => owner.release()), () => links.flushReleases({ session })]); }
          after = BigInt(rows[rows.length - 1].Ordinal);
        }
      } else {
        const source = await physicalPlan(session, item, false, { linkedChildren: links, library });
        const captureRows = async (current: PostgresDatabase) => {
          const sql = nativeTextSql(current.schemaName), cursor = q('mm_cached_folder_' + randomUUID().replaceAll('-', ''));
          // A cursor fixes the complete SELECT snapshot without DDL in a native
          // read-only request. Cohort writes use their independent relation pool.
          await current.client.query({ text: `DECLARE ${cursor} NO SCROLL CURSOR FOR
            SELECT source."Ordinal",item.* FROM (${source.text}) source
            JOIN ${q(current.schemaName)}."BaseItems" item ON ${sql.guidKey('item."Id"')}=${sql.guidKey('source."Id"')}
            ORDER BY source."Ordinal"`, values: [...source.values] });
          let failure: unknown;
          try {
            const columns = tableDefinition('BaseItems').columns;
            for (;;) {
              const rows = (await current.client.query(`FETCH FORWARD 128 FROM ${cursor}`)).rows;
              if (!rows.length) break;
              const baseRows = rows.map(row => Object.fromEntries(columns.map(column => [column.name, decodeValue(column, row[column.name], 'postgres')])));
              const state = await library.load(current, null, { baseRows, includeUserData: true, includeFolderLinks: true, includeManualLinks: false, includeLinkGraph: true });
              let pageFailure: unknown;
              try {
                function* pageItems() {
                  for (const row of rows) {
                    const stored = state.byId.get(idKey(decodeNativeTextBytes(row.Id)));
                    if (stored) yield hydrateNativeItemEntity(stored, stored.Type === 'Trailer' ? { trailerTypes: [] } : {});
                  }
                }
                await capturePage(pageItems(), { live: false });
              } catch (error) { pageFailure = error; throw error; }
              finally { await releaseAll(pageFailure, 'Cold Folder page release failed.', [() => state.dispose({ session: current })]); }
            }
          } catch (error) { failure = error; throw error; }
          finally {
            await releaseAll(failure, 'Cold Folder cursor release failed.', [async () => {
              try { await current.client.query(`CLOSE ${cursor}`); }
              catch (error) { current.discardConnection(error); throw error; }
            }]);
          }
        };
        if (session.inTransaction) await captureRows(session);
        else await session.transaction(captureRows, { readOnly: true, isolation: 'read-committed' });
      }
    }
    await captured.flush();
    if (children === undefined && !ids && hasPostgresFolderChildIds(item) && !entry.invalidated && !idsInvalidated) {
      const capturedIds = await capturePostgresFolderChildIds({ linkedChildren: links, item, plan: captured.orderedPlan(),
        isCurrent: () => !entry.invalidated && !idsInvalidated });
      await capturedIds.release();
    }
    const retainItem = (slot: string, child: NativeItemEntity) => {
      if (!owners.has(child)) owners.set(child, acquireNativeItemLinkBranch(child));
      materialized.set(slot, child);
    };
    const withSlots: CachedFolderSnapshot['withSlots'] = async (view, current, slots, retainItems, operation) => {
      const pageOwners: NativeItemLease[] = [];
      let failure: unknown;
      try {
        const items = await view.withSlots(slots, (child, slot) => {
          pageOwners.push(acquireNativeItemLinkOwner(child));
          if (retainItems) retainItem(slot, child);
          return child;
        });
        return await operation(items);
      } catch (error) { failure = error; throw error; }
      finally { await releaseAll(failure, 'Cached Folder page ownership release failed.',
        [...pageOwners.map(owner => () => owner.release()), () => links.flushReleases({ session: current })]); }
    };
    const snapshot: CachedFolderSnapshot = {
      retain: () => {
        if (!held) throw new Error('The cached Folder cohort is not retained.');
        return retainView(held, () => resource.retain(), links);
      },
      withSlots,
      withRetainedSlot: (view, slot, operation) => view.withSlot(slot, child => {
        retainItem(slot, child); return operation(child);
      }),
      withPage: async (view, current, { after = 0n, limit = 128, retainItems = false } = {}, operation) => {
        if (typeof operation !== 'function') throw new TypeError('Cached Folder pages require a callback.');
        const rows = await view.slotPage({ after, limit });
        return withSlots(view, current, rows.map(row => row.SlotKey), retainItems, items => {
          const entries = rows.map((row, index) => Object.freeze({ ordinal: BigInt(row.Ordinal), slot: row.SlotKey, item: items[index] }));
          return operation(Object.freeze({ entries: Object.freeze(entries), after: entries.at(-1)?.ordinal ?? after }));
        });
      },
    };
    if (entry.invalidated) { resource.unbind(); return null; }
    return snapshot;
  } catch (error) {
    primary = error;
    throw error;
  }
  finally {
    const cleanup: (() => unknown)[] = [];
    if (primary) cleanup.push(() => {
      if (caches.get(item) === entry) caches.delete(item);
    }, () => subscription?.release(), () => binding?.unbind());
    await releaseAll(primary, 'Cached Folder construction cleanup failed.', [...cleanup,
      () => idSubscription?.release(), () => idLease?.release(), () => cohort?.release(), () => construction?.release()]);
  }
}

/** The exact parent owns one cold Children snapshot in SQL. Only explicitly
 * returned pages enter the bounded materialization cache; query traversal does
 * not evict a directory borrowed earlier by another native consumer. */
export async function withPostgresCachedFolderChildren<Result>({ session, library, item }: CachedFolderOptions,
  operation: (view: CachedFolderView) => FolderWork<Result>): Promise<Result> {
  const links = library.options.linkedChildren;
  return withNativeItemResourceAdmission(item, async () => {
    if (!links?.resourceGraph) throw new TypeError('Cached Folder children require the initialized relation resource graph.');
    attachNativeItemResourceGraph(item, links.resourceGraph);
    const owner = acquireNativeItemLinkOwner(item);
    return withNativeItemResourceAdmission(item, async () => {
      let view: RetainedFolderView | undefined, primary: unknown;
      try {
        const children = cachedFolderChildrenSnapshot(item);
        if (children !== undefined) readCachedFolderChildren(item, null, () => children);
        let entry = caches.get(item);
        if (!entry || children !== undefined && !entry.building) {
          const created: ChildrenEntry = { invalidated: false, building: true };
          entry = created;
          caches.set(item, created);
          created.ready = build({ session, library, item, children, links }, created).finally(() => { created.building = false; });
        }
        const source = await entry.ready;
        if (!source || entry.invalidated) return withPostgresCachedFolderChildren({ session, library, item }, operation);
        const ownedView = view = source.retain();
        const borrowedSession = <Value>(callback: (database: PostgresDatabase) => FolderWork<Value>) => session.connectionActive && !session.connectionReleaseError
          ? callback(session) : library.store.run(callback);
        const frame = (current: RetainedFolderView): CachedFolderView => Object.freeze<CachedFolderView>({
          retain: () => frame(current.retain()), release: () => current.release(),
          withPage: (options, callback) => current.run(borrowed => borrowedSession(db => source.withPage(borrowed, db, options, callback))),
          withSlots: (slots, callback) => current.run(borrowed => borrowedSession(db => source.withSlots(borrowed, db, slots, false, callback))),
          pages: async function* () {
            const held = current.retain();
            try {
              for (let after = 0n;;) {
                const page = await held.run(borrowed => borrowed.page({ after }));
                try {
                  if (!page.entries.length) return;
                  yield Object.freeze(page.entries.map(entry => entry.item));
                  after = page.entries[page.entries.length - 1].Ordinal;
                } finally { await page.release(); }
              }
            } finally { await held.release(); }
          },
          withSlot: (slot, callback) => current.run(borrowed => borrowed.withSlot(slot, callback)),
          withRetainedSlot: (slot, callback) => current.run(borrowed => source.withRetainedSlot(borrowed, slot, callback)),
          pathPlan: () => current.cohort.pathPlan(),
          flush: () => current.run(borrowed => borrowed.flush()),
          orderedPlan: () => current.cohort.orderedPlan(),
        });
        return await ownedView.run(() => operation(frame(ownedView)));
      } catch (error) { primary = error; throw error; }
      finally { await releaseAll(primary, 'Cached Folder operation cleanup failed.',
        [() => view?.release(), () => owner.release(), () => links.flushReleases({ session })]); }
    });
  });
}
