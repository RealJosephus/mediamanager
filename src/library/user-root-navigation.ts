import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { failureProperty } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQuerySql } from '../database/postgres-item-query-contracts.js';
import type { PostgresStore } from '../database/query-contracts.js';
import { userRootItem } from './collection-membership.js';
import type { CollectionState } from './collection-membership.js';
import { createNativeItemCohort } from './native-item-cohort.js';
import type { CohortLinkStore, NativeItemCohort } from './native-item-cohort.js';
import { createPostgresLinkedResolutionWorkspace } from './postgres-linked-resolution-workspace.js';
import type { PostgresLinkedResolutionWorkspace } from './postgres-linked-resolution-workspace.js';
import { resolvePostgresLinkedChildren, findPostgresLinkedChildByPath } from './postgres-linked-child-resolution.js';
import type { LinkedResolutionCohort } from './postgres-linked-child-resolution.js';
import { acquireNativeItemLinkOwner, isNativeItemEntity, nativeItemDescriptor, publishNativeItemLinks } from './native-item-entity.js';
import type { NativeItemEntity, NativeItemLease } from './native-item-entity-contracts.js';
import type { FolderHydrationLibrary, FolderItemCallback, FolderPage, FolderPageOptions, FolderWork,
  NativeItemBorrower } from './postgres-folder-contracts.js';
import type { PostgresLinkedChildrenStore } from './postgres-linked-children.js';

type NavigationLinks = Omit<CohortLinkStore, 'admitScope' | 'release'>
  & Pick<PostgresLinkedChildrenStore, 'admitHandleOperation' | 'admitScope' | 'load' | 'plan' | 'recordResolution' | 'release'>;
type NavigationItemManager = NativeItemBorrower & {
  retainItem(item: NativeItemEntity): NativeItemLease;
  getCachedItemById(id: string): NativeItemEntity | null;
  getItemById(id: string): FolderWork<NativeItemEntity | null>;
};
type NavigationLibrary = FolderHydrationLibrary & {
  options: { linkedChildren?: NavigationLinks; reversePath?(value: string): string | null | undefined };
  itemCreation?: NavigationItemManager;
  store: Pick<PostgresStore<PostgresDatabase>, 'run'>;
};
type NavigationState = CollectionState;
type NavigationContext<Library, State, User> = {
  library: Library; root: NativeItemEntity | null; session: PostgresDatabase; state: State; user: User;
};
type OccurrenceSource = 'initial' | 'linked';
type InitialOccurrences = Iterable<NativeItemEntity, unknown, unknown> | AsyncIterable<NativeItemEntity, unknown, unknown>;
type NavigationOptions<Library, State, User> = {
  library: Library; session: PostgresDatabase; state: State; user: User;
  initialItems(context: NavigationContext<Library, State, User>): FolderWork<InitialOccurrences>;
  filterPage(items: readonly NativeItemEntity[], context: NavigationContext<Library, State, User> & {
    source: OccurrenceSource; ordinals: readonly bigint[];
  }): FolderWork<readonly boolean[]>;
};
type NavigationSlot = { Ordinal: bigint; SlotKey: string };
type FolderSlot = { item: NativeItemEntity; owner: NativeItemLease; selected: boolean };
export interface UserRootNavigationFrame {
  readonly items: readonly RootNavigationItem[];
  orderedPlan(): ItemQuerySql;
  withSlot<Result>(slot: string, operation: FolderItemCallback<Result>): Promise<Result>;
  withPage<Result>(options: FolderPageOptions | undefined, operation: (page: FolderPage) => FolderWork<Result>): Promise<Result>;
  close(primary?: unknown): Promise<void>;
}

const pageSize = 128;
// Non-Folder root entries supply navigation identity/scope, not full DTO or
// relationship state. Folder instances remain exact owned typed objects.
type ScalarValue = string | number | boolean | bigint | null | undefined;
const isFolder = (item: unknown) => isNativeItemEntity(item) && nativeItemDescriptor(item.NativeType).family === 'folder';
const isEagerItems = (items: InitialOccurrences): items is readonly NativeItemEntity[] => Array.isArray(items);
function isNavigationScalar(value: unknown): value is ScalarValue {
  return value == null || typeof value === 'string' || typeof value === 'number'
    || typeof value === 'boolean' || typeof value === 'bigint';
}
function navigationScalar<Value>(value: Value): Value & ScalarValue {
  if (isNavigationScalar(value)) return value;
  throw new TypeError('A non-Folder root navigation projection must contain only scalar fields.');
}
function scalarProjection(item: NativeItemEntity) {
  return Object.freeze({
    Id: navigationScalar(item.Id),
    NativeType: navigationScalar(item.NativeType),
    Type: navigationScalar(item.Type),
    IsFolder: navigationScalar(item.IsFolder),
    Name: navigationScalar(item.Name),
    SortName: navigationScalar(item.SortName),
    ForcedSortName: navigationScalar(item.ForcedSortName),
    Path: navigationScalar(item.Path),
    ParentId: navigationScalar(item.ParentId),
    OwnerId: navigationScalar(item.OwnerId),
    ChannelId: navigationScalar(item.ChannelId),
    CollectionType: navigationScalar(item.CollectionType),
    DisplayParentId: navigationScalar(item.DisplayParentId),
    UserId: navigationScalar(item.UserId),
    IsRoot: navigationScalar(item.IsRoot),
    IsHidden: navigationScalar(item.IsHidden),
    PresentationUniqueKey: navigationScalar(item.PresentationUniqueKey),
    SourceType: navigationScalar(item.SourceType),
    LocationType: navigationScalar(item.LocationType),
    MediaType: navigationScalar(item.MediaType),
    OfficialRating: navigationScalar(item.OfficialRating),
    CustomRating: navigationScalar(item.CustomRating),
    PreferredMetadataCountryCode: navigationScalar(item.PreferredMetadataCountryCode),
    DateCreated: navigationScalar(item.DateCreated),
    DateLastMediaAdded: navigationScalar(item.DateLastMediaAdded),
    ViewType: navigationScalar(item.ViewType),
  });
}
export type RootNavigationScalar = ReturnType<typeof scalarProjection>;
export type RootNavigationItem = NativeItemEntity | RootNavigationScalar;

async function cleanup(primary: unknown, operations: readonly (() => unknown)[], message: string) {
  const failures: unknown[] = [];
  for (const operation of operations) {
    try { await operation(); } catch (error) { failures.push(error); }
  }
  if (failures.length) {
    const detail = failureProperty(primary, 'message');
    throw new AggregateError(primary ? [primary, ...failures] : failures,
      detail == null ? message : String(detail), primary ? { cause: primary } : undefined);
  }
}

/** initialItems(context) supplies owned raw+virtual occurrences before
 * links resolve. filterPage(items,context) runs only after complete resolution
 * and returns one Boolean per occurrence; identities cannot decide that mask.
 * The returned frame owns its root branch, exact Folder values and winner SQL
 * view until close. TEMP resolution ends before the supplied session returns;
 * later typed callbacks use an independent admitted relation scope.
 * withPage(options, callback) returns the callback's value. Its page contains
 * {entries:[{ordinal,slot,item}],after}; after remains unchanged for an empty
 * page. Typed values are owned until the callback settles, never by a caller
 * retaining its page array after that boundary. */
export async function prepareUserRootNavigation<Library extends NavigationLibrary, State extends NavigationState, User>(
  { library, session, state, user, initialItems, filterPage }: NavigationOptions<Library, State, User>): Promise<UserRootNavigationFrame> {
  if (session?.dialect !== 'postgres' || !session.connectionSession || session.inTransaction
    || !library?.options?.linkedChildren || !library.itemCreation || !library.store
    || typeof initialItems !== 'function' || typeof filterPage !== 'function') {
    throw new TypeError('User-root navigation requires a nontransaction PostgreSQL operation, live library and occurrence callbacks.');
  }
  const { linkedChildren } = library.options, { itemCreation } = library, storedRoot = userRootItem(state);
  const root = storedRoot ? itemCreation.getCachedItemById(storedRoot.Id) ?? storedRoot : null;
  const rootOwner = root ? acquireNativeItemLinkOwner(root) : null;
  const initialOwners = new Map<NativeItemEntity, NativeItemLease>(), folderSlots = new Map<string, FolderSlot>();
  const restoringSlot = new AsyncLocalStorage<string>();
  const selected: RootNavigationItem[] = [], winnerTable = q('mm_user_root_winners_' + randomUUID().replaceAll('-', ''));
  let rootOperation: ReturnType<NavigationLinks['admitHandleOperation']> | undefined;
  let resolution: PostgresLinkedResolutionWorkspace | null | undefined;
  let cohort: NativeItemCohort | null | undefined, initialView: NativeItemCohort | null | undefined;
  let visible: NativeItemCohort | null | undefined, winners: NativeItemCohort | undefined;
  let frameScope: ReturnType<NavigationLinks['admitScope']> | undefined;
  let tableAttempted = false, ordinal = 0n;
  const context = { library, root, session, state, user };
  const dropTable = async (primary?: unknown) => {
    if (!tableAttempted) return;
    tableAttempted = false;
    try { await session.client.query(`DROP TABLE IF EXISTS ${winnerTable}`); }
    catch (error) {
      if (primary && session.inTransaction && failureProperty(error, 'code') === '25P02') return;
      session.discardConnection(error); throw error;
    }
  };
  const releaseFolders = async (all: boolean) => {
    for (const [slot, entry] of folderSlots) if (all || !entry.selected) {
      entry.owner.release(); folderSlots.delete(slot);
    }
    for (const owner of initialOwners.values()) owner.release();
    initialOwners.clear();
  };
  const capture = async (item: NativeItemEntity, operation: () => FolderWork<string>) => {
    let owner = isFolder(item) ? initialOwners.get(item) ?? acquireNativeItemLinkOwner(item) : null;
    if (owner) initialOwners.delete(item);
    try {
      const slot = await operation();
      if (owner) {
        const previous = folderSlots.get(slot);
        if (previous?.item !== item) {
          previous?.owner.release();
          folderSlots.set(slot, { item, owner, selected: false });
          owner = null;
        }
      }
      return slot;
    } finally { owner?.release(); }
  };
  let failure: unknown;
  try {
    const scope = frameScope = linkedChildren.admitScope();
    // UserRoot.GetEligibleChildren eagerly materializes Children+Virtual before
    // GetLinkedChildren, but none of its visibility callbacks run yet.
    const initial = await initialItems(context);
    if (isEagerItems(initial)) {
      for (const item of initial) if (isFolder(item) && !initialOwners.has(item)) {
        initialOwners.set(item, acquireNativeItemLinkOwner(item));
      }
    }
    const captured = cohort = await createNativeItemCohort({ linkedChildren, resolveLiveItem: id => {
      const slot = restoringSlot.getStore();
      const folder = slot === undefined ? undefined : folderSlots.get(slot)?.item;
      return folder ?? itemCreation.getCachedItemById(id);
    } });
    const initialSlots = initialView = await captured.view({ session, plan: {
      text: 'SELECT NULL::bigint AS "Ordinal", NULL::uuid AS "SlotKey" WHERE FALSE', values: [],
    } });
    let initialOrdinal = 0n;
    for await (const item of initial) await capture(item, () => initialSlots.capture(item, { ordinal: ++initialOrdinal }));
    if (root && !root.LinkedChildrenLoaded) {
      const loaded = await linkedChildren.load(session, root.Id);
      // A warm assignment made while cold I/O was pending is authoritative.
      if (!root.LinkedChildrenLoaded) publishNativeItemLinks(root, loaded);
      else await linkedChildren.release(loaded, { session });
    }
    if (root) {
      rootOperation = linkedChildren.admitHandleOperation(root.LinkedChildren);
      const links = rootOperation.handle;
      const workspace = resolution = await createPostgresLinkedResolutionWorkspace(session, { linksPlan: linkedChildren.plan(links) });
      await resolvePostgresLinkedChildren({ session, item: root, links, linkedChildren, library,
        itemCreation,
        findByPath: identity => findPostgresLinkedChildByPath({ library, store: library.store, itemCreation }, identity),
        resolution: workspace, cohort: Object.freeze<LinkedResolutionCohort>({
          // Folder references survive even if the real bounded registry evicts
          // them during complete link resolution. Media slots stay SQL-owned.
          captureSlot: item => capture(item, () => captured.captureSlot(item)),
          capture: (item, options) => capture(item, () => captured.capture(item, options)),
          appendSlot: (slot, options) => captured.appendSlot(slot, options),
        }) });
      await workspace.dispose(); resolution = null;
    }
    // A second occurrence view shares the slots, without overwriting the raw
    // linked order. Its Id projection observes live mutations before grouping.
    const visibleSlots = visible = await captured.view({ session, plan: {
      text: 'SELECT NULL::bigint AS "Ordinal", NULL::uuid AS "SlotKey" WHERE FALSE', values: [],
    } });
    const appendPage = async (items: readonly NativeItemEntity[], source: OccurrenceSource) => {
      if (!items.length || items.length > pageSize) throw new TypeError('Root occurrence pages require 1..128 items.');
      const ordinals = items.map(() => ++ordinal);
      const mask = await filterPage(items, { ...context, source, ordinals: Object.freeze(ordinals) });
      if (!Array.isArray(mask) || mask.length !== items.length || mask.some((value: unknown) => typeof value !== 'boolean')) {
        throw new TypeError('Root visibility must return one Boolean for every occurrence.');
      }
      for (let index = 0; index < items.length; index++) if (mask[index]) {
        const item = items[index];
        if (!isNativeItemEntity(item)) throw new TypeError('Root visibility requires exact typed item occurrences.');
        await capture(item, () => visibleSlots.capture(item, { ordinal: ordinals[index] }));
      }
    };
    const restoreSlot = <Result>(view: NativeItemCohort, slot: string, operation: FolderItemCallback<Result>) =>
      restoringSlot.run(slot, () => view.withSlot(slot, operation));
    const appendView = async (view: NativeItemCohort, source: OccurrenceSource) => {
      const sourcePlan = view.orderedPlan();
      for (let after = 0n; ;) {
        const offset = sourcePlan.values.length;
        const rows = (await session.client.query<NavigationSlot>({ text: `SELECT source."Ordinal",source."SlotKey"
          FROM (${sourcePlan.text}) source WHERE source."Ordinal">$${offset + 1}
          ORDER BY source."Ordinal" LIMIT ${pageSize}`, values: [...sourcePlan.values, after] })).rows;
        if (!rows.length) break;
        const pageItems = new Map<string, NativeItemEntity>(), pageOwners: NativeItemLease[] = [];
        let pageFailure: unknown;
        try {
          // A same-ID repository object never replaces an exact captured slot.
          const items: NativeItemEntity[] = [];
          for (const row of rows) {
            const item = pageItems.get(row.SlotKey) ?? await restoreSlot(view, row.SlotKey, restored => {
              pageOwners.push(acquireNativeItemLinkOwner(restored));
              pageItems.set(row.SlotKey, restored);
              return restored;
            });
            items.push(item);
          }
          await appendPage(items, source);
          after = BigInt(rows[rows.length - 1].Ordinal);
        } catch (error) { pageFailure = error; throw error; }
        finally { await cleanup(pageFailure, [
          ...pageOwners.map(owner => () => owner.release()), () => linkedChildren.flushReleases({ session }),
        ], 'Root occurrence page cleanup failed.'); }
      }
    };
    await appendView(initialSlots, 'initial');
    await appendView(captured, 'linked');
    await visibleSlots.flush();
    const source = visibleSlots.orderedPlan(), sql = nativeTextSql(session.schemaName);
    tableAttempted = true;
    await session.client.query({ text: `CREATE TEMP TABLE ${winnerTable} AS
      WITH occurrences AS (${source.text}), ranked AS (
        SELECT DISTINCT ON (${sql.guidKey('occurrence."Id"')})
          min(occurrence."Ordinal") OVER (PARTITION BY ${sql.guidKey('occurrence."Id"')}) AS "Ordinal", occurrence."SlotKey"
        FROM occurrences occurrence ORDER BY ${sql.guidKey('occurrence."Id"')},occurrence."Ordinal" DESC
      ) SELECT "Ordinal","SlotKey" FROM ranked ORDER BY "Ordinal"`, values: [...source.values] });
    const winnerView = winners = await visibleSlots.view({ session, plan: {
      text: `SELECT "Ordinal","SlotKey" FROM ${winnerTable} ORDER BY "Ordinal"`, values: [],
    } });
    for (let after = 0n; ;) {
      const rows = (await session.client.query<NavigationSlot>(`SELECT "Ordinal","SlotKey" FROM ${winnerTable}
        WHERE "Ordinal">$1 ORDER BY "Ordinal" LIMIT ${pageSize}`, [after])).rows;
      if (!rows.length) break;
      for (const row of rows) {
        const exact = folderSlots.get(row.SlotKey);
        if (exact) { exact.selected = true; selected.push(exact.item); }
        else selected.push(await restoreSlot(winnerView, row.SlotKey, scalarProjection));
      }
      after = BigInt(rows[rows.length - 1].Ordinal);
    }
    await cleanup(undefined, [() => dropTable(), () => visibleSlots.release(), () => initialSlots.release(), () => captured.release(),
      () => releaseFolders(false), () => linkedChildren.flushReleases({ session })], 'Root preparation cleanup failed.');
    visible = null; initialView = null; cohort = null;
    const items = Object.freeze(selected);
    const pending = new Set<Promise<unknown>>();
    let closed = false, closing: Promise<void> | undefined;
    const active = () => {
      if (closed) throw new Error('The user-root navigation frame has been closed.');
    };
    // Admission happens in the caller's stack. Accepted callbacks keep every
    // SQL/entity owner even when close withdraws subsequent admissions.
    const admit = <Result>(operation: () => FolderWork<Result>): Promise<Result> => {
      active();
      const result = Promise.resolve().then(operation);
      pending.add(result);
      result.then(() => pending.delete(result), () => pending.delete(result));
      return result;
    };
    const winnerRows = async ({ after, limit, slot }: FolderPageOptions & { slot?: string } = {}) => {
      await winnerView.flush();
      const plan = winnerView.orderedPlan(), offset = plan.values.length;
      const selection = slot === undefined
        ? `source."Ordinal">$${offset + 1} ORDER BY source."Ordinal" LIMIT $${offset + 2}`
        : `source."SlotKey"=$${offset + 1}`;
      return scope.run(async current => (await current.client.query<NavigationSlot>({
        text: `SELECT source."Ordinal",source."SlotKey" FROM (${plan.text}) source
          WHERE ${selection}`,
        values: [...plan.values, ...(slot === undefined ? [after, limit] : [slot])],
      })).rows);
    };
    const withWinnerSlot = <Result>(slot: string, operation: FolderItemCallback<Result>) => restoreSlot(winnerView, slot, operation);
    return Object.freeze<UserRootNavigationFrame>({ get items() {
      active();
      return items;
    }, orderedPlan() {
      active(); return winnerView.orderedPlan();
    }, withSlot(slot, operation) {
      if (typeof slot !== 'string' || typeof operation !== 'function') throw new TypeError('A winner slot and callback are required.');
      return admit(async () => {
        const rows = await winnerRows({ slot });
        if (rows.length !== 1) throw new TypeError('The slot is not a winner in this user-root frame.');
        return withWinnerSlot(rows[0].SlotKey, operation);
      });
    }, withPage({ after = 0n, limit = pageSize } = {}, operation) {
      if (typeof after !== 'bigint' || after < 0n || !Number.isInteger(limit) || limit < 1 || limit > pageSize
        || typeof operation !== 'function') throw new TypeError('Root typed pages require a bigint cursor, a limit from 1 to 128 and a callback.');
      return admit(async () => {
        const rows = await winnerRows({ after, limit });
        const pageItems = new Map<string, NativeItemEntity>(), owners: NativeItemLease[] = [];
        let pageFailure: unknown;
        try {
          const pageEntries: FolderPage['entries'][number][] = [];
          for (const row of rows) {
            const item = pageItems.get(row.SlotKey) ?? await withWinnerSlot(row.SlotKey, restored => {
              owners.push(acquireNativeItemLinkOwner(restored));
              pageItems.set(row.SlotKey, restored);
              return restored;
            });
            pageEntries.push(Object.freeze({ ordinal: BigInt(row.Ordinal), slot: row.SlotKey, item }));
          }
          const entries = Object.freeze(pageEntries);
          return await operation(Object.freeze({ entries, after: entries.at(-1)?.ordinal ?? after }));
        } catch (error) { pageFailure = error; throw error; }
        finally { await cleanup(pageFailure, [...owners.map(owner => () => owner.release()),
          () => linkedChildren.flushReleases()], 'Root typed page ownership cleanup failed.'); }
      });
    }, close(primary) {
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        while (pending.size) await Promise.allSettled([...pending]);
        await cleanup(primary, [() => winnerView.release(), () => releaseFolders(true),
          () => rootOperation?.release(), () => rootOwner?.release(), () => linkedChildren.flushReleases(),
          () => scope.release()], 'Root navigation ownership cleanup failed.');
      })();
      return closing;
    } });
  } catch (error) { failure = error; throw error; }
  finally {
    if (failure) await cleanup(failure, [() => dropTable(failure), () => resolution?.dispose(failure),
      () => winners?.release(), () => visible?.release(), () => initialView?.release(), () => cohort?.release(), () => releaseFolders(true),
      () => rootOperation?.release(), () => rootOwner?.release(), () => linkedChildren.flushReleases({ session }),
      () => frameScope?.release()],
    'Root navigation preparation failed to release its owners.');
  }
}
