import { makeNativeAbsolutePath } from '../metadata/playlist-items.js';
import { nativeGuid } from '../users/native.js';
import { nonemptyId, EMPTY_ID, idKey, libraryError } from './records.js';
import { buildPostgresItemPageQuery, queryPostgresItemPage } from '../database/postgres-item-query.js';
import { hydrateNativeItemEntity, acquireNativeItemLinkOwner } from './native-item-entity.js';
import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextBytes } from '../database/native-text.js';
import { failureProperty, operationFailure } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { NativeItemEntity, NativeItemLease } from './native-item-entity-contracts.js';
import type { CohortLinkStore } from './native-item-cohort.js';
import type { FolderHydrationLibrary, FolderWork, NativeItemBorrower } from './postgres-folder-contracts.js';
import type { PostgresLinkedChildrenStore } from './postgres-linked-children.js';
import type { PostgresLinkedResolutionWorkspace } from './postgres-linked-resolution-workspace.js';

export type LinkedChildPathLookup = (identity: string, isFolder?: boolean) => FolderWork<NativeItemEntity | null>;
type LinkedChildPathHost = {
  library: { options?: { reversePath?(value: string): string | null | undefined } };
  store: Pick<PostgresStore<PostgresDatabase>, 'run'>;
  itemCreation: { getItemById(id: string): FolderWork<NativeItemEntity | null> };
};
export type LinkedResolutionCohort = {
  captureSlot(item: NativeItemEntity): FolderWork<string>;
  appendSlot(slotKey: string, options: { ordinal: bigint }): FolderWork<string>;
  capture(item: NativeItemEntity, options: { ordinal: bigint; session: PostgresDatabase }): FolderWork<string>;
};
type LinkedResolutionOptions = {
  session: PostgresDatabase;
  item: Pick<NativeItemEntity, 'Path'>;
  links: unknown;
  linkedChildren: Pick<CohortLinkStore, 'flushReleases'> & Pick<PostgresLinkedChildrenStore, 'recordResolution'>;
  library: FolderHydrationLibrary;
  itemCreation: NativeItemBorrower & { retainItem(item: NativeItemEntity): NativeItemLease };
  findByPath: LinkedChildPathLookup;
  resolution: Pick<PostgresLinkedResolutionWorkspace, 'captureInitialBatch' | 'initialIdsPlan' | 'initialSlot' | 'readLinksPage' | 'recordResolution'>;
  cohort: LinkedResolutionCohort;
  ordinalOffset?: bigint;
};

async function releaseResolutionResources(releases: readonly (() => unknown)[], errors: unknown[]) {
  for (const release of releases) try { await release(); } catch (error) { errors.push(error); }
  if (errors.length) throw operationFailure(errors, 'Linked-child resolution and cleanup failed.');
}

/** LibraryManager.FindByPath's default repository query and live final lookup
 * are shared by metadata and UserRoot resolution, independently of the parent. */
export function findPostgresLinkedChildByPath({ library, store, itemCreation }: LinkedChildPathHost, identity: string, isFolder?: boolean) {
  return store.run(async session => {
    const stored = library.options?.reversePath?.(identity) ?? identity;
    const result = await queryPostgresItemPage(session,
      { sortby: ['DateCreated'], sortorder: ['Descending'], limit: 1, enabletotalrecordcount: false },
      { groupByPresentationKey: false, itemIdsPlan: {
        text: `SELECT "Id" FROM ${q(session.schemaName)}."BaseItems" WHERE "Path"=$1${isFolder === undefined ? '' : ' AND "IsFolder"=$2'}`,
        values: isFolder === undefined ? [nativeTextBytes(stored)] : [nativeTextBytes(stored), isFolder],
      } });
    return result.rows.length ? itemCreation.getItemById(result.rows[0].Id) : null;
  }, { readOnly: true });
}

/** Resolve one raw Folder relation in native order. The complete positive-ID
 * repository batch is hydrated before any live fallback. The caller owns the
 * item, resolution workspace, raw handle and typed cohort until completion. */
export async function resolvePostgresLinkedChildren({ session, item, links, linkedChildren,
  library, itemCreation, findByPath, resolution, cohort, ordinalOffset = 0n }: LinkedResolutionOptions) {
  await resolution.captureInitialBatch(buildPostgresItemPageQuery(session,
    { enabletotalrecordcount: false }, { itemIdsPlan: resolution.initialIdsPlan(), includeOrdinal: true }), {
    capturePage: async (rows, publishSlot) => {
      const state = await library.load(session, null, { baseRows: rows.map(row => row.baseRow),
        includeUserData: true, includeFolderLinks: true, includeManualLinks: false, includeLinkGraph: true });
      const errors: unknown[] = [];
      try {
        for (const row of rows) {
          const stored = state.byId.get(idKey(row.baseRow.Id));
          if (!stored) continue;
          // Default DtoOptions includes every field, images and user data. The
          // empty type filter does not request the TrailerTypes navigation.
          const child = hydrateNativeItemEntity(stored, stored.Type === 'Trailer' ? { trailerTypes: [] } : {});
          const owner = acquireNativeItemLinkOwner(child);
          const failures: unknown[] = [];
          try { await publishSlot(row.ordinal, await cohort.captureSlot(child)); }
          catch (error) { failures.push(error); }
          await releaseResolutionResources([() => owner.release(), () => linkedChildren.flushReleases({ session })], failures);
        }
      } catch (error) { errors.push(error); }
      await releaseResolutionResources([() => state.dispose({ session })], errors);
    }
  });
  for (let after = 0n; ; ) {
    const page = await resolution.readLinksPage({ after });
    if (!page.length) return;
    for (const link of page) {
      if (link.ItemId != null && !nonemptyId(link.ItemId)) continue;
      const batched = link.ItemId != null ? await resolution.initialSlot(link.ItemId) : null;
      if (batched) {
        await cohort.appendSlot(batched.slotKey, { ordinal: ordinalOffset + link.Ordinal });
        await resolution.recordResolution(link.Ordinal, { itemId: link.ItemId,
          resolvedId: batched.id, slotKey: batched.slotKey });
        continue;
      }
      const capture = async (child: NativeItemEntity | null) => {
        const owner = child ? itemCreation.retainItem(child) : null;
        const errors: unknown[] = [];
        try {
          const nextId = child ? child.Id : EMPTY_ID;
          // Commit live cache publication before a later lookup failure or
          // repository save. Repository rollback must not erase this prefix.
          if (nextId !== link.ItemId) await linkedChildren.recordResolution(links,
            link.Ordinal, nextId, { session });
          const slotKey = child ? await cohort.capture(child, { ordinal: ordinalOffset + link.Ordinal, session }) : null;
          await resolution.recordResolution(link.Ordinal, { itemId: nextId,
            resolvedId: child?.Id ?? null, slotKey });
        } catch (error) { errors.push(error); }
        await releaseResolutionResources([() => owner?.release(), () => linkedChildren.flushReleases({ session })], errors);
      };
      const fallback = async () => {
        if (link.Path) return capture(await findByPath(makeNativeAbsolutePath(item.Path, link.Path)));
        if (link.LibraryItemId) {
          let id: string;
          try { id = nativeGuid(link.LibraryItemId); }
          catch (error) {
            if (failureProperty(error, 'status') !== 400) throw error;
            // LibraryManager's string overload constructs Guid before lookup.
            // A malformed legacy ID is a failure, not a missing-item cache hit.
            throw Object.assign(libraryError(500, 'Unrecognized Guid format.'), { cause: error });
          }
          return itemCreation.withItem(id, capture);
        }
        return capture(null);
      };
      const linkedId = link.ItemId;
      if (linkedId != null) await itemCreation.withItem(linkedId, child => child ? capture(child)
        : itemCreation.withItem(linkedId, second => second ? capture(second) : fallback()));
      else await fallback();
    }
    after = page[page.length - 1].Ordinal;
  }
}
