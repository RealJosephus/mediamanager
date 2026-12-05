import { resolvePostgresLinkedChildren } from './postgres-linked-child-resolution.js';
import { nativeGuid } from '../users/native.js';
import { idKey, nonemptyId, EMPTY_ID, libraryError } from './records.js';
import { EMPTY_NATIVE_LINKS, isLinkedChildrenHandle, emptyLinkedChildrenPlan } from './postgres-linked-children.js';
import { publishNativeItemLinks } from './native-item-entity.js';
import { createPostgresCollectionMembership } from './postgres-collection-membership.js';
import { CollectionEventItems } from './collection-event-items.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import { createNativeItemCohort } from './native-item-cohort.js';
import { operationFailure } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQuerySql } from '../database/postgres-item-query-contracts.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { MetadataRefreshOptions } from '../metadata/refresh-contracts.js';
import type { CollectionEventScope } from './collection-event-items.js';
import type { CohortLinkStore, NativeItemCohort } from './native-item-cohort.js';
import type { NativeItemEntity, NativeItemLease } from './native-item-entity-contracts.js';
import type { PostgresCollectionMembership } from './postgres-collection-membership.js';
import type { FolderHydrationLibrary, FolderWork, NativeItemBorrower } from './postgres-folder-contracts.js';
import type { LinkedChildPathLookup } from './postgres-linked-child-resolution.js';
import type { NativeLinkSequence, PostgresLinkedChildrenStore } from './postgres-linked-children.js';

type CollectionMutationLinks = CohortLinkStore & Pick<PostgresLinkedChildrenStore, 'recordResolution'>
  & Partial<Pick<PostgresLinkedChildrenStore, 'admitHandleOperation'>> & {
    plan(handle: unknown, options?: { session: PostgresDatabase }): ItemQuerySql;
    createFromSession(options: { session: PostgresDatabase; parentId: string; loaded: true; plan: ItemQuerySql }): FolderWork<NativeLinkSequence>;
  };
type CollectionMutationLibrary = FolderHydrationLibrary & {
  options?: { configuration?: { MetadataCountryCode?: string | null }; logger?: { warn?(message: string): unknown } };
};
type CollectionEventName = 'ItemsAddedToCollection' | 'ItemsRemovedFromCollection';
type CollectionMutationHost = {
  linkedChildren: CollectionMutationLinks;
  library: CollectionMutationLibrary;
  itemCreation: NativeItemBorrower & {
    retainItem(item: NativeItemEntity): NativeItemLease;
    getItemById(id: string): FolderWork<NativeItemEntity | null>;
  };
  loadContext: {
    withContext<Result>(id: string, options: { draft: NativeItemEntity; includeChildren: false },
      operation: (loaded: { item: NativeItemEntity }) => FolderWork<Result>): Promise<Result>;
  };
  store: Pick<PostgresStore<PostgresDatabase>, 'run'>;
  findByPath: LinkedChildPathLookup;
  eventScope: CollectionEventScope;
  emit(name: CollectionEventName, event: { Collection: NativeItemEntity; Items: CollectionEventItems }): unknown;
  updateRepository(item: NativeItemEntity): FolderWork<unknown>;
  queueCollection(item: NativeItemEntity, options: MetadataRefreshOptions): unknown;
};
type AddCollectionOptions = { query?: ItemQuerySql | null; ids?: Iterable<unknown>; fireEvent?: boolean; refreshOptions?: MetadataRefreshOptions };

async function withMemberCleanup<Result>(operation: () => FolderWork<Result>, cleanups: readonly ((primary: unknown) => unknown)[]) {
  const errors: unknown[] = [];
  let success: { value: Result } | undefined;
  try { success = { value: await operation() }; } catch (error) { errors.push(error); }
  const primary = errors[0];
  for (const cleanup of cleanups) {
    try { await cleanup(primary); } catch (error) { errors.push(error); }
  }
  if (errors.length || !success) throw operationFailure(errors, 'Collection membership operation failed.');
  return success.value;
}

function requireLinks(collection: NativeItemEntity) {
  if (collection.LinkedChildren === null) throw libraryError(500, 'A collection linked child relation cannot be null.');
  if (collection.LinkedChildren !== EMPTY_NATIVE_LINKS && !isLinkedChildrenHandle(collection.LinkedChildren))
    throw new TypeError('A live collection requires its current native link value.');
  return collection.LinkedChildren;
}

export async function attachEmptyCollectionLinks(parent: Pick<CollectionMutationHost, 'linkedChildren'>,
  collection: NativeItemEntity, session: PostgresDatabase) {
  publishNativeItemLinks(collection, await parent.linkedChildren.createFromSession({ session,
    parentId: collection.Id, loaded: true, plan: emptyLinkedChildrenPlan() }));
  await parent.linkedChildren.flushReleases({ session });
}


async function publish(parent: CollectionMutationHost, session: PostgresDatabase, collection: NativeItemEntity,
  membership: PostgresCollectionMembership) {
  publishNativeItemLinks(collection, await parent.linkedChildren.createFromSession({ session,
    parentId: collection.Id, loaded: true, plan: membership.resolution.linksPlan() }));
  await parent.linkedChildren.flushReleases({ session });
}

async function event(parent: CollectionMutationHost, session: PostgresDatabase, collection: NativeItemEntity,
  membership: Pick<PostgresCollectionMembership, 'eventPlan'>, cohort: NativeItemCohort, count: number, name: CollectionEventName) {
  // Persisted LinkedChildren deduplicates. The event always owns the separate
  // non-deduplicated request relation, promoted before the TEMP can be dropped.
  await cohort.flush();
  const view = await cohort.view({ session, plan: membership.eventPlan() });
  let items: CollectionEventItems | undefined;
  await withMemberCleanup(() => {
    items = new CollectionEventItems({ linkedChildren: parent.linkedChildren, view,
      itemCreation: parent.itemCreation, store: parent.store, count: BigInt(count),
      scope: parent.eventScope, collection });
    parent.emit(name, { Collection: collection, Items: items });
  }, [() => items ? items.release({ session }) : view.release()]);
}

async function withCollectionOwner<Result>(parent: CollectionMutationHost, collection: NativeItemEntity,
  operation: () => FolderWork<Result>) {
  const owner = parent.itemCreation.retainItem(collection);
  return withMemberCleanup(operation, [() => owner.release(),
    () => parent.store.run(session => parent.linkedChildren.flushReleases({ session }))]);
}

/** The manager serializes this whole operation and supplies an inherited
 * checked-out task session. No member IDs or raw links are materialized whole. */
export function addCollectionMembers(parent: CollectionMutationHost, collection: NativeItemEntity,
  { query, ids, fireEvent = true, refreshOptions }: AddCollectionOptions = {}) {
  return withCollectionOwner(parent, collection, () => addOwnedCollectionMembers(parent, collection,
    { query, ids, fireEvent, refreshOptions }));
}

async function addOwnedCollectionMembers(parent: CollectionMutationHost, collection: NativeItemEntity,
  { query, ids, fireEvent, refreshOptions }: AddCollectionOptions) {
  requireLinks(collection);
  return parent.store.run(async session => {
    let membership: PostgresCollectionMembership | undefined, cohort: NativeItemCohort | undefined;
    let linkOp: ReturnType<NonNullable<CollectionMutationLinks['admitHandleOperation']>> | null | undefined;
    return withMemberCleanup(async () => {
      linkOp = typeof parent.linkedChildren.admitHandleOperation === 'function'
        ? parent.linkedChildren.admitHandleOperation(collection.LinkedChildren) : null;
      const captured = cohort = await createNativeItemCohort({ linkedChildren: parent.linkedChildren });
      const members = membership = await createPostgresCollectionMembership(session, { collectionId: collection.Id,
        linksPlan: parent.linkedChildren.plan(collection.LinkedChildren, { session }) });
      await resolvePostgresLinkedChildren({ session, item: collection, links: collection.LinkedChildren,
        linkedChildren: parent.linkedChildren, library: parent.library, itemCreation: parent.itemCreation,
        findByPath: parent.findByPath, resolution: members.resolution, cohort: captured });
      const resolveMember = (id: string, options: { ordinal: bigint }) => parent.itemCreation.withItem(id, async item => item ? {
        resolvedId: item.Id, slotKey: await captured.capture(item, options),
      } : null);
      const count = query ? await members.prepareAddFromQuery(query, { resolveMember })
        : await members.prepareAddFromIterable(ids, { resolveMember });
      if (!count) return;
      await members.appendAdditions();
      await publish(parent, session, collection, members);
      await captured.flush();
      const rating = await parent.loadContext.withContext(collection.Id, { draft: collection, includeChildren: false },
        loaded => members.selectOfficialRating({ ratingsPlan: captured.plan(), metadataCountryCode: loaded.item.MetadataCountryCode,
          defaultCountryCode: parent.library.options?.configuration?.MetadataCountryCode }));
      if (rating !== undefined) collection.OfficialRating = rating;
      await parent.updateRepository(collection);
      parent.queueCollection(collection, { ...refreshOptions, ForceSave: true });
      if (fireEvent) await event(parent, session, collection, members, captured, count, 'ItemsAddedToCollection');
    }, [() => linkOp?.release(), primary => membership?.dispose(primary), () => cohort?.release()]);
  });
}

export function removeCollectionMembers(parent: CollectionMutationHost, collection: NativeItemEntity,
  ids: Iterable<unknown>, refreshOptions?: MetadataRefreshOptions) {
  return withCollectionOwner(parent, collection, () => removeOwnedCollectionMembers(parent, collection, ids, refreshOptions));
}

async function removeOwnedCollectionMembers(parent: CollectionMutationHost, collection: NativeItemEntity,
  ids: Iterable<unknown>, refreshOptions?: MetadataRefreshOptions) {
  // Preserve the null-link failure prefix: each first request is parsed and
  // looked up before native removal touches LinkedChildren. An empty request
  // still reaches the one save/queue/event boundary.
  if (collection.LinkedChildren === null) {
    for (const value of ids) { await parent.itemCreation.getItemById(nativeGuid(value)); requireLinks(collection); }
    await parent.updateRepository(collection);
    parent.queueCollection(collection, { ...refreshOptions, ForceSave: true });
    return parent.store.run(async session => {
      const cohort = await createNativeItemCohort({ linkedChildren: parent.linkedChildren });
      return withMemberCleanup(() => event(parent, session, collection, { eventPlan: () => ({
        text: 'SELECT NULL::bigint AS "Ordinal", NULL::uuid AS "SlotKey" WHERE FALSE', values: [] }) },
      cohort, 0, 'ItemsRemovedFromCollection'), [() => cohort.release()]);
    });
  }
  requireLinks(collection);
  return parent.store.run(async session => {
    let membership: PostgresCollectionMembership | undefined, cohort: NativeItemCohort | undefined;
    return withMemberCleanup(async () => {
      const captured = cohort = await createNativeItemCohort({ linkedChildren: parent.linkedChildren });
      const members = membership = await createPostgresCollectionMembership(session, { collectionId: collection.Id,
        linksPlan: parent.linkedChildren.plan(collection.LinkedChildren, { session }) });
      const { removed, eventCount } = await members.prepareRemoveFromIterable(ids,
        { withMember: (id, operation) => parent.itemCreation.withItem(id, operation),
          captureItem: (item, options) => captured.capture(item, options),
          warnMissing: () => parent.library.options?.logger?.warn?.('No collection title exists with the supplied Id') });
      if (removed) await publish(parent, session, collection, members);
      // Removal always saves, queues and emits, including a zero-match request;
      // it leaves OfficialRating unchanged, matching CollectionManager.
      await parent.updateRepository(collection);
      parent.queueCollection(collection, { ...refreshOptions, ForceSave: true });
      await event(parent, session, collection, members, captured, eventCount, 'ItemsRemovedFromCollection');
    }, [primary => membership?.dispose(primary), () => cohort?.release()]);
  });
}
