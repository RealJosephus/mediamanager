import { availableParallelism } from 'node:os';
import { idKey, nonemptyId, VIDEO_TYPES } from './records.js';
import { parentChainForItem } from './collection-membership.js';
import { rootCollectionType } from './root-collection-type.js';
import { invalidateVideoParent } from './video-version-discovery.js';
import { saveNativeItems } from '../metadata/persistence.js';
import { itemTopParentId } from './item-save-tuple.js';
import { hydrateNativeItemEntity, isNativeItemEntity, nativeItemDescriptor, acquireNativeItemLinkOwner } from './native-item-entity.js';
import { loadPostgresNavigationRows,
  loadPostgresPageGraph, loadPostgresRowsByIds } from './postgres-library-query.js';
import { BoundedItemCache } from './bounded-item-cache.js';
import { failureProperty } from '../core/operation-failure.js';
import type { MetadataCreationIntent, MetadataStore } from '../metadata/persistence.js';
import type { MetadataLibraryRuntimeOptions, MetadataLoadOptions, MetadataPathScope } from '../metadata/loaded-context.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { LibraryMetadataContext, MetadataLibraryLoadOptions } from './metadata-context.js';
import type { NativeItemEntity, NativeItemLease } from './native-item-entity-contracts.js';
import type { PostgresLinkedChildrenStore } from './postgres-linked-children.js';
import type { LibraryState } from './records.js';

const onItemResolved = Symbol('resolved native item owner');
type Work<Result> = Result | PromiseLike<Result>;
type RepositoryState = LibraryState<PostgresDatabase>;
type ProjectPath = (path: string | null | undefined) => string | null | undefined;
type CreationLibrary = Parameters<typeof rootCollectionType<RepositoryState>>[0] & {
  options: Pick<MetadataLibraryRuntimeOptions, 'configuration' | 'expandPath'>;
  load(db: PostgresDatabase, user: null, options: Omit<MetadataLibraryLoadOptions, 'expandPath'> & { expandPath?: ProjectPath; signal?: AbortSignal }): Work<RepositoryState>;
  reportItemAdded(item: NativeItemEntity, parent?: NativeItemEntity | null): void;
  reportItemRemoved(item: NativeItemEntity, parent?: NativeItemEntity | null): void;
};
type ItemContextLoader = {
  (id: string, options?: MetadataLoadOptions & { forItemSave?: boolean }): Work<LibraryMetadataContext>;
  getPeople?(item: NativeItemEntity): Work<readonly import('../metadata/contracts.js').MetadataPerson[]>;
};
type LookupOptions = { expandPath?: ProjectPath; signal?: AbortSignal; [onItemResolved]?(item: NativeItemEntity): void };
type ItemWriteOptions = { signal?: AbortSignal; creationIntent?: MetadataCreationIntent; paths?: MetadataPathScope };
interface ItemCreationOptions {
  store: MetadataStore;
  library: CreationLibrary;
  loadContext: ItemContextLoader;
  linkedChildren: PostgresLinkedChildrenStore;
  registerItem?(item: NativeItemEntity): unknown;
}

const identityPath = <Value>(value: Value) => value;

function itemScopeFailure(errors: readonly unknown[]) {
  if (errors.length === 1) return errors[0];
  const primary = errors[0];
  let message = 'Item consumer and relation cleanup failed.';
  try { const value = failureProperty(primary, 'message'); if (typeof value === 'string') message = value; }
  catch { /* Diagnostic properties cannot replace an actual failure. */ }
  const failure: AggregateError & Partial<Record<'code' | 'status' | 'statusCode', unknown>> = new AggregateError(errors, message, { cause: primary });
  for (const name of ['code', 'status', 'statusCode'] as const) {
    try { if (primary != null && Object.hasOwn(Object(primary), name)) failure[name] = failureProperty(primary, name); }
    catch { /* The original reason remains available even when its getter throws. */ }
  }
  return failure;
}

/** Actual CreateItems boundary: resolve missing alternates before cancellation,
 * save the complete batch, then publish its live entities and original events. */
export class ItemCreationService {
  #registered: BoundedItemCache<string, NativeItemEntity>;
  #repositoryFrames = new WeakMap<NativeItemEntity, Readonly<Record<string, unknown>>>();
  #cacheLinks = new WeakMap<NativeItemEntity, NativeItemLease>();
  declare readonly store: MetadataStore;
  declare readonly library: CreationLibrary;
  declare readonly loadContext: ItemContextLoader;
  declare readonly linkedChildren: PostgresLinkedChildrenStore;
  declare readonly onRegister: NonNullable<ItemCreationOptions['registerItem']>;

  constructor({ store, library, loadContext, linkedChildren, registerItem = () => {} }: ItemCreationOptions) {
    if (!store || !library || typeof loadContext !== 'function') throw new TypeError('Item creation requires a native store, library and context loader.');
    if (!linkedChildren) throw new TypeError('Item creation requires the runtime SQL link repository.');
    Object.assign(this, { store, library, loadContext, linkedChildren, onRegister: registerItem });
    const requestedSize = library.options?.configuration?.CacheSize;
    const cacheSize = typeof requestedSize === 'number' && Number.isInteger(requestedSize) && requestedSize >= 3
      ? Math.min(requestedSize, 2147483647) : Math.max(3, availableParallelism() * 100);
    this.#registered = new BoundedItemCache<string, NativeItemEntity>(cacheSize,
      { onRemove: item => { this.#cacheLinks.get(item)?.release(); this.#cacheLinks.delete(item); } });
  }

  #cacheItem(item: NativeItemEntity) {
    if (!isNativeItemEntity(item)) throw new TypeError('Item registration requires a branded native entity.');
    if (item.IsFolder || VIDEO_TYPES.has(item.Type) || item.Type === 'MusicArtist' || item.Type === 'LiveTvChannel') {
      if (!this.#cacheLinks.has(item)) this.#cacheLinks.set(item, acquireNativeItemLinkOwner(item));
      this.#registered.set(idKey(item.Id), item);
    }
  }

  registerItem(item: NativeItemEntity) { this.#cacheItem(item); this.onRegister(item); }

  retainItem(item: NativeItemEntity) { return acquireNativeItemLinkOwner(item); }

  async withItem<Result>(id: unknown, operation: (item: NativeItemEntity | null) => Work<Result>, options?: LookupOptions): Promise<Result> {
    let owner: NativeItemLease | undefined;
    const item = await this.getItemById(id, { ...options, [onItemResolved]: item => { owner = this.retainItem(item); } });
    if (!item) return operation(null);
    owner ??= this.retainItem(item);
    const failures: unknown[] = [];
    try { return await operation(item); }
    catch (error) { failures.push(error); throw error; }
    finally {
      try { owner.release(); } catch (error) { failures.push(error); }
      try { await this.linkedChildren.flushReleases(); } catch (error) { failures.push(error); }
      if (failures.length) throw itemScopeFailure(failures);
    }
  }

  /** A captured entity may outlive its row or leave the bounded registry.
   * Only this exact object's observed frame can authorize deletion; clones
   * cannot inherit it, and it never becomes a save baseline. */
  retainedRepositorySnapshot(item: NativeItemEntity) {
    const frame = this.#repositoryFrames.get(item);
    return frame && idKey(frame.Id) === idKey(item.Id) && frame.Type === item.NativeType ? frame : undefined;
  }

  recordRepositorySnapshot(item: NativeItemEntity, snapshot: object | null | undefined) {
    if (!isNativeItemEntity(item) || !snapshot || idKey(failureProperty(snapshot, 'Id')) !== idKey(item.Id)
      || failureProperty(snapshot, 'Type') !== item.NativeType) {
      throw new TypeError('A live repository frame requires the same persisted native entity identity.');
    }
    this.#repositoryFrames.set(item, Object.freeze({ ...snapshot }));
  }

  getCachedItemById(id: unknown) {return this.#registered.get(idKey(id))??null;}

  unregisterItem(id: unknown) { this.#registered.delete(idKey(id)); }

  async getItemById(id: unknown, { expandPath = this.library.options.expandPath ?? identityPath, signal, [onItemResolved]: resolved }: LookupOptions = {}) {
    signal?.throwIfAborted();
    const key = idKey(id);
    const cached = this.#registered.get(key);
    if (cached) { resolved?.(cached); return cached; }
    const item = await this.store.run(async db => {
      const rows = await loadPostgresRowsByIds(db, [id], { signal });
      if (!rows.length) return null;
      const state = await this.library.load(db, null,
        { includeUserData: false, includeFolderLinks: false, includeLinkGraph: false, expandPath, baseRows: rows, signal });
      const stored = state.byId.get(key);
      if (!stored) { await state.dispose({ session: db }); return null; }
      let folderLinks: Awaited<ReturnType<PostgresLinkedChildrenStore['load']>> | undefined;
      // Library loading has already hydrated the complete ordered images,
      // metadata locks, trailer types and user data on this stored entity.
      try { const relations: NonNullable<Parameters<typeof hydrateNativeItemEntity>[1]> = {
        ...(VIDEO_TYPES.has(stored.Type) ? { videoLinks: (await db.rows('LinkedChildren', { signal, where: { ParentId: stored.Id, ChildType: 3 },
          orderBy: [{ column: 'SortOrder', direction: 'ASC' }] })).map(link => ({ ItemId: link.ChildId, Type: Number(link.ChildType) })) } : {})
      };
      signal?.throwIfAborted();
      if (nativeItemDescriptor(stored.NativeType).family === 'folder') relations.linkedChildren = folderLinks = await this.linkedChildren.load(db, stored.Id);
      signal?.throwIfAborted();
      return hydrateNativeItemEntity(stored, relations);
      } catch (error) {
        if (folderLinks) this.linkedChildren.queueRelease(folderLinks);
        await this.linkedChildren.flushReleases({ session: db }); throw error;
      } finally { await state.dispose({ session: db }); }
    });
    if (!item) return null;
    this.recordRepositorySnapshot(item, item.NativeRepositoryColumns);
    this.#cacheItem(item);
    resolved?.(item);
    return item;
  }

  async close() {
    this.#registered.clear();
    this.#repositoryFrames = new WeakMap();
    await this.linkedChildren.flushReleases();
  }

  async saveItems(items: Iterable<NativeItemEntity>, { signal, creationIntent = 'library-save', paths }: ItemWriteOptions = {}) {
    signal?.throwIfAborted();
    const contexts: LibraryMetadataContext[] = [];
    // Native persistence keeps the last entity of each ID, in first ID order.
    const unique = new Map<string, NativeItemEntity>();
    for (const item of items) unique.set(idKey(item.Id), item);
    const failures: unknown[] = [];
    try { for (const item of unique.values()) {
      const loaded = await this.loadContext(item.Id, { draft: item, forItemSave: true, paths });
      contexts.push(loaded);
      Object.defineProperty(item, 'NativeTopParentId', { value: itemTopParentId(item, loaded.parents),
        enumerable: false, writable: true, configurable: true });
    }
    const saved = await saveNativeItems(this.store, contexts, { signal, creationIntent });
    for (const loaded of contexts) this.recordRepositorySnapshot(loaded.item, loaded.snapshot);
    return saved;
    } catch (error) { failures.push(error); throw error; }
    finally {
      for (const loaded of contexts) try { await loaded.dispose(); } catch (error) { failures.push(error); }
      try { await this.linkedChildren.flushReleases(); } catch (error) { failures.push(error); }
      if (failures.length) throw itemScopeFailure(failures);
    }
  }

  async createItems(items: readonly NativeItemEntity[], parent: NativeItemEntity | null = null,
    { signal, creationIntent = 'library-resolve', paths }: ItemWriteOptions = {}) {
    if (!Array.isArray(items)) throw new TypeError('CreateItems requires a native entity array.');
    return this.store.serializeWrites(async db => {
      const itemOwners: NativeItemLease[] = [], contexts: LibraryMetadataContext[] = [];
      const failures: unknown[] = [];
      let state: RepositoryState | undefined;
      try {
      for (const item of items) itemOwners.push(this.retainItem(item));
      const allItems = [...items];
      const requestedIds = [parent?.Id, ...items.flatMap(item => [item.ParentId, item.TopParentId])].filter(Boolean);
      // Standalone non-video items need neither alternate-version navigation
      // nor a parent lookup for ItemAdded. Their save contexts still perform
      // the complete per-item persistence before registration and that event.
      if (parent != null || requestedIds.some(nonemptyId) || items.some(item => VIDEO_TYPES.has(item.Type))) {
        const navigationRows = await loadPostgresNavigationRows(db, parent?.Id);
        const requestedRows = await loadPostgresRowsByIds(db, requestedIds);
        const graphRows = await loadPostgresPageGraph(db, requestedRows, navigationRows);
        state = await this.library.load(db, null, { includeUserData: false, includeLinkGraph: false, baseRows: graphRows });
      }
      const parentFolder = parent?.IsFolder ? parent : null;
      const parentCollectionType = parent && state ? await rootCollectionType(this.library, parent, state) : null;
      for (const item of items) {
        if (!VIDEO_TYPES.has(item.Type)) continue;
        if (item.LocalAlternateVersions === null) throw Object.assign(new TypeError('A native video version array cannot be null.'), { status: 500 });
        if (!failureProperty(item.LocalAlternateVersions, 'length')) continue;
        const loaded = await this.loadContext(item.Id, { draft: item, paths });
        contexts.push(loaded);
        for (const [key, cached] of this.#registered) loaded.versionItemCache.set(key, cached);
        loaded.parent = parentFolder;
        if (parentFolder) loaded.versionItemCache.set(idKey(parentFolder.Id), parentFolder);
        loaded.parents = parentFolder && state ? [parentFolder, ...parentChainForItem(parentFolder, state)] : [];
        loaded.getVideoVersionCollectionType = () => parentCollectionType;
        if (!loaded.videoVersionDiscovery) throw new TypeError("Cannot read properties of undefined (reading 'prepareCreation')");
        const alternates: NativeItemEntity[] = await loaded.videoVersionDiscovery.prepareCreation(loaded, { knownItems: allItems,
          reportRemoved: (removed: NativeItemEntity, owner?: NativeItemEntity | null) => { this.#registered.delete(idKey(removed.Id)); this.library.reportItemRemoved(removed, owner); } });
        for (const alternate of alternates) itemOwners.push(this.retainItem(alternate));
        allItems.push(...alternates);
      }
      await this.saveItems(allItems, { signal, creationIntent, paths });
      for (const item of allItems) this.registerItem(item);
      invalidateVideoParent(parent);
      for (const item of items) if (item.SourceType == null || item.SourceType === 'Library' || item.SourceType === 0) {
        this.library.reportItemAdded(item, parent ?? state?.byId.get(idKey(item.ParentId)) ?? null);
      }
      return allItems;
      } catch (error) { failures.push(error); throw error; }
      finally {
        for (const loaded of contexts) try { await loaded.dispose(); } catch (error) { failures.push(error); }
        try { await state?.dispose({ session: db }); } catch (error) { failures.push(error); }
        for (const owner of itemOwners) try { owner.release(); } catch (error) { failures.push(error); }
        try { await this.linkedChildren.flushReleases({ session: db }); } catch (error) { failures.push(error); }
        if (failures.length) throw itemScopeFailure(failures);
      }
    });
  }
}
