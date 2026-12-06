import { randomUUID } from 'node:crypto';
import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import { withPostgresNativeQueryJitOff } from '../database/postgres-native-query-jit.js';
import { failureProperty } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQueryOptions, ItemQuerySql, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import { acquireNativeItemLinkOwner, nativeItemDescriptor, publishNativeItemLinks } from './native-item-entity.js';
import type { NativeItemEntity, NativeItemLease } from './native-item-entity-contracts.js';
import { createNativeItemCohort } from './native-item-cohort.js';
import type { CohortLinkStore, NativeItemCohort } from './native-item-cohort.js';
import { cachedFolderChildrenSnapshot } from './folder-cache.js';
import { withPostgresCachedFolderChildren } from './postgres-cached-folder-children.js';
import type { CachedFolderLibrary, CachedFolderView } from './postgres-cached-folder-children.js';
import { libraryError, nonemptyId } from './records.js';
import { createPostgresNativeItemQueryProjection } from './postgres-native-item-query-projection.js';
import { createPostgresLinkedResolutionWorkspace } from './postgres-linked-resolution-workspace.js';
import type { PostgresLinkedResolutionWorkspace } from './postgres-linked-resolution-workspace.js';
import { resolvePostgresLinkedChildren, findPostgresLinkedChildByPath } from './postgres-linked-child-resolution.js';
import { EMPTY_NATIVE_LINKS } from './postgres-linked-children.js';
import type { PostgresLinkedChildrenStore } from './postgres-linked-children.js';
import type { FolderItemCallback, FolderWork, NativeItemBorrower } from './postgres-folder-contracts.js';

type FolderQueryLinks = Pick<PostgresLinkedChildrenStore, 'admitHandleOperation' | 'load' | 'pages' | 'plan'
  | 'recordResolution' | 'release' | 'retain'>;
type FolderQueryItemManager = NativeItemBorrower & {
  retainItem(item: NativeItemEntity): NativeItemLease;
  getCachedItemById(id: string): NativeItemEntity | null;
  getItemById(id: string): FolderWork<NativeItemEntity | null>;
};
export type FolderQueryLibrary = CachedFolderLibrary & {
  options: { linkedChildren?: FolderQueryLinks; reversePath?(value: string): string | null | undefined };
  itemCreation?: FolderQueryItemManager;
};
type FolderQueryOptions = { session: PostgresDatabase; library: FolderQueryLibrary; item: NativeItemEntity; user?: unknown };
type SourceSlot = { source: string; source_slot: string };
type NativeProjection = Awaited<ReturnType<typeof createPostgresNativeItemQueryProjection>>;
export type FolderQueryPlan = ItemQuerySql & { repository: ItemQuerySql };
export type PrepareFolderVisibility = (plan: FolderQueryPlan, options: ItemQueryOptions) => FolderWork<ItemQueryOptions>;
export interface FolderSlotSource {
  withSlot<Result>(slot: string, callback: FolderItemCallback<Result>): Promise<Result>;
  close(primary?: unknown, options?: { failed?: boolean }): Promise<void>;
}
export interface PostgresFolderLinksQuery extends FolderSlotSource {
  prepare(query: PostgresItemQuery, options: ItemQueryOptions, hooks?: { prepareVisibility?: PrepareFolderVisibility }): Promise<FolderQueryPlan>;
}

/** Folder's user branch materializes physical Children and the complete linked
 * batch before visibility/name eligibility. SQL retains the first Guid position
 * and the last eligible exact object; later full filters never try an earlier
 * duplicate. Userless reads retain the exact Children occurrences. Only
 * bounded typed pages cross the SQL boundary. */
export async function createPostgresFolderLinksQuery({ session, library, item, user }: FolderQueryOptions): Promise<PostgresFolderLinksQuery> {
  const { linkedChildren } = library.options, { itemCreation } = library;
  if (!linkedChildren || !itemCreation) throw new TypeError('Folder queries require the runtime entity and relation owners.');
  // CollectionFolder.Children always delegates to its current physical folders;
  // its own logical ParentId rows and physical folders' links are not Children.
  const owner = acquireNativeItemLinkOwner(item), children = item.Type === 'CollectionFolder' ? undefined : cachedFolderChildrenSnapshot(item);
  const liveSources = new Map<string, WeakRef<NativeItemEntity>>(), childSources = new Map<string, CachedFolderView>();
  const winners = q('mm_folder_winners_' + randomUUID().replaceAll('-', ''));
  let scope: ReturnType<CohortLinkStore['admitScope']> | undefined;
  let operation: ReturnType<FolderQueryLinks['admitHandleOperation']> | undefined;
  let resolution: PostgresLinkedResolutionWorkspace | undefined, cohort: NativeItemCohort | undefined;
  let projection: NativeProjection | undefined, sourceTable: string | undefined, winnerTable = false;
  let prepared: FolderQueryPlan | undefined, closing: Promise<void> | undefined;
  const close: FolderSlotSource['close'] = (primary, { failed = primary !== undefined } = {}) => closing ??= (async () => {
    const failures: unknown[] = [];
    let dropFailure: Error | undefined;
    for (const release of [
      () => sourceTable && session.client.query(`DROP TABLE ${sourceTable}`).catch((error: unknown) => { if (error instanceof Error) dropFailure ??= error; throw error; }),
      () => winnerTable && session.client.query(`DROP TABLE ${winners}`).catch((error: unknown) => { if (error instanceof Error) dropFailure ??= error; throw error; }),
      () => projection?.close(),
      () => resolution?.dispose(primary), () => cohort?.release(), ...[...childSources.values()].map(source => () => source.release()), () => operation?.release(),
      () => owner.release(), () => linkedChildren.flushReleases({ session }), () => scope?.release()]) {
      try { await release(); } catch (error) { failures.push(error); }
    }
    if (dropFailure) session.discardConnection?.(dropFailure);
    liveSources.clear(); childSources.clear();
    if (!failures.length) return;
    const reasons = failed ? [primary, ...failures] : failures;
    if (reasons.length === 1) throw reasons[0];
    let message = 'Folder query cleanup failed.';
    try { const detail = failureProperty(reasons[0], 'message'); if (typeof detail === 'string') message = detail; } catch { /* Keep the original reason. */ }
    const failure: AggregateError & Partial<Record<'code' | 'status' | 'statusCode', unknown>> =
      new AggregateError(reasons, message, { cause: reasons[0] });
    for (const key of ['code', 'status', 'statusCode'] as const) {
      try { if (reasons[0] != null && Object.hasOwn(reasons[0], key)) failure[key] = failureProperty(reasons[0], key); } catch { /* Keep the original public failure. */ }
    }
    throw failure;
  })();
  try {
    scope = linkedChildren.admitScope();
    if (user && item.LinkedChildrenLoaded) operation = linkedChildren.admitHandleOperation(item.LinkedChildren);
    const captured = cohort = await createNativeItemCohort({ linkedChildren,
      resolveLiveItem: (id, slot) => liveSources.get(slot)?.deref() ?? itemCreation.getCachedItemById(id),
      resolveSourceSlot: async slot => {
        if (!sourceTable) return null;
        const source = (await session.client.query<SourceSlot>(`SELECT source,source_slot FROM ${sourceTable} WHERE slot=$1`, [slot])).rows[0];
        return source ? <Result>(callback: FolderItemCallback<Result>) => {
          const retained = childSources.get(source.source);
          if (!retained) throw new TypeError('The retained Folder source is unavailable.');
          return retained.withSlot(source.source_slot, callback);
        } : null;
      } });
    let ordinal = 0n;
    if (children !== undefined) {
      // This iterable already belongs to the live Folder. No repository
      // candidate collection is materialized in process memory.
      for (const child of children) {
        const childOwner = acquireNativeItemLinkOwner(child);
        try {
          const slot = await captured.capture(child, { ordinal: ++ordinal });
          liveSources.set(slot, new WeakRef(child));
        } finally { childOwner.release(); await linkedChildren.flushReleases({ session }); }
      }
    } else {
      sourceTable = q('mm_folder_sources_' + randomUUID().replaceAll('-', ''));
      await session.client.query(`CREATE TEMP TABLE ${sourceTable} (slot uuid PRIMARY KEY,source uuid NOT NULL,source_slot uuid NOT NULL)`);
      const captureChildren = (physical: NativeItemEntity) => withPostgresCachedFolderChildren({ session, library, item: physical }, async source => {
        const key = randomUUID(); childSources.set(key, source.retain());
        for (let after = 0n;;) {
          const count = await source.withPage({ after }, async page => {
            for (const entry of page.entries) {
              const slot = await captured.capture(entry.item, { ordinal: ++ordinal });
              await session.client.query(`INSERT INTO ${sourceTable}(slot,source,source_slot) VALUES($1,$2,$3)
                ON CONFLICT(slot) DO UPDATE SET source=EXCLUDED.source,source_slot=EXCLUDED.source_slot`, [slot, key, entry.slot]);
            }
            after = page.after; return page.entries.length;
          });
          if (!count) break;
        }
      });
      const captureActualChildren = async (parent: NativeItemEntity): Promise<void> => {
        if (parent.Type !== 'CollectionFolder') return captureChildren(parent);
        if (parent.PhysicalFolderIds === null) throw libraryError(400, "Value cannot be null. (Parameter 'source')");
        for (const id of parent.PhysicalFolderIds ?? []) {
          if (id == null || !nonemptyId(id)) throw libraryError(400, "Guid can't be empty (Parameter 'id')");
          await itemCreation.withItem(id, physical => physical && nativeItemDescriptor(physical.NativeType).family === 'folder'
            ? captureActualChildren(physical) : undefined);
        }
      };
      await captureActualChildren(item);
    }
    if (user) {
      if (!operation) {
        const loaded = await linkedChildren.load(session, item.Id);
        if (!item.LinkedChildrenLoaded) publishNativeItemLinks(item, loaded);
        else await linkedChildren.release(loaded, { session });
        operation = linkedChildren.admitHandleOperation(item.LinkedChildren);
      }
      if (operation.handle !== EMPTY_NATIVE_LINKS) {
        resolution = await createPostgresLinkedResolutionWorkspace(session,
          { linkedChildren, handle: operation.handle });
        await resolvePostgresLinkedChildren({ session, library, item, links: operation.handle, linkedChildren,
          itemCreation, resolution, cohort: captured, ordinalOffset: ordinal,
          findByPath: identity => findPostgresLinkedChildByPath({ library, store: library.store, itemCreation }, identity) });
      }
    }
    const queryProjection = projection = await createPostgresNativeItemQueryProjection(session);
    for (let after = 0n;;) {
      const rows = await captured.slotPage({ after });
      if (!rows.length) break;
      for (const row of rows) await captured.withSlot(row.SlotKey,
        child => queryProjection.append(child, row.SlotKey, BigInt(row.Ordinal)));
      after = BigInt(rows[rows.length - 1].Ordinal);
    }
    return Object.freeze<PostgresFolderLinksQuery>({ async prepare(query, options, { prepareVisibility } = {}) {
      if (prepared) throw new Error('Folder eligibility has already been evaluated.');
      // The userless native branch filters Children directly. It neither
      // consumes LinkedChildren nor deduplicates separate same-ID occurrences.
      if (!user) return prepared = queryProjection.plan();
      // BoxSet.IsVisible evaluates IsLegacyBoxSet before parental/tag access.
      // A nonempty Path therefore consumes the raw null sentinel even when a
      // later tag predicate or name filter would reject this occurrence.
      const invalidCollection = await session.client.query(`SELECT "__Occurrence" FROM ${queryProjection.table}
        WHERE "Type"=$1 AND "__LinkedChildrenNull" AND "Path" IS NOT NULL AND octet_length("Path")>0
        ORDER BY "__Occurrence" LIMIT 1`, [nativeTextBytes('MediaBrowser.Controller.Entities.Movies.BoxSet')]);
      if (invalidCollection.rows.length) throw libraryError(500, 'Error processing request.');
      if (prepareVisibility) options = await prepareVisibility(queryProjection.plan(), options);
      const childQuery: PostgresItemQuery = Object.fromEntries((['namestartswith', 'namestartswithorgreater', 'namelessthan'] as const)
        .filter(name => Object.hasOwn(query, name)).map(name => [name, query[name]] as const));
      const eligible = buildPostgresItemPageQuery(session, childQuery, { ...options,
        scope: {}, nativeItemsPlan: queryProjection.plan(), itemIdsPlan: null, includeOwnedItems: true,
        includeAlternateVersions: true, groupByPresentationKey: false, collapseTypes: null,
        visibility: options.visibility ? { ...options.visibility, itemMode: 'standalone', scopeTopParentAccess: false } : undefined,
        memorySourceOrder: 'occurrence', memoryUserViewFilter: true });
      const sql = nativeTextSql(session.schemaName);
      await withPostgresNativeQueryJitOff(session, owner => owner.client.query({ text: `CREATE TEMP TABLE ${winners} AS WITH eligible AS (${eligible.text}), ranked AS (
        SELECT source."__Occurrence", min(source."__Occurrence") OVER(PARTITION BY ${sql.guidKey('source."Id"')}) AS "Ordinal",
          row_number() OVER(PARTITION BY ${sql.guidKey('source."Id"')} ORDER BY source."__Occurrence" DESC) AS rank
        FROM ${queryProjection.table} source WHERE EXISTS(SELECT 1 FROM eligible WHERE eligible."__SlotKey"=source."__SlotKey")
      ) SELECT "__Occurrence","Ordinal" FROM ranked WHERE rank=1`, values: [...eligible.values] }));
      winnerTable = true;
      prepared = Object.freeze({ text: `SELECT source.*,winner."Ordinal" AS "__SourceOrdinal" FROM ${queryProjection.table} source
        JOIN ${winners} winner ON source."__Occurrence"=winner."__Occurrence"`, values: Object.freeze([]),
      repository: queryProjection.plan().repository });
      return prepared;
    }, withSlot(slot, callback) { return captured.withSlot(slot, callback); }, close });
  } catch (error) { await close(error, { failed: true }); throw error; }
}
