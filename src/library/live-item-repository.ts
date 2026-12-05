import { idKey, libraryError } from './records.js';
import { itemTopParentId } from './item-save-tuple.js';
import { failureProperty } from '../core/operation-failure.js';

type MaybePromise<Result> = Result | PromiseLike<Result>;
type RepositoryPath = string | null | undefined;
type ProjectPath = (value: RepositoryPath) => RepositoryPath;
type RepositoryFrame = Readonly<{ Type?: string | null; Path?: RepositoryPath }>;
interface RepositoryPaths { expandPath?: ProjectPath }
export interface LiveRepositoryItem extends Record<string, unknown> {
  Id: string;
  Type?: string | null;
  NativeType?: string;
  Path?: RepositoryPath;
  NativeTopParentId?: string | null;
}
interface ContextOptions<Paths extends RepositoryPaths = RepositoryPaths> { allowRetainedItem?: boolean; includeChildren?: boolean; paths?: Paths }
interface RepositoryContext<Item extends LiveRepositoryItem, Paths extends RepositoryPaths = RepositoryPaths> {
  snapshot?: RepositoryFrame | null;
  sourceSnapshot?: RepositoryFrame;
  parent?: Item | null;
  parents: readonly LiveRepositoryItem[];
  libraryRuntimeOptions?: { expandPath?: ProjectPath };
  versionItemCache: Map<string, Item>;
  reversePath: ProjectPath;
  dispose(): MaybePromise<void>;
  reloadMetadataContext?(reference: string | Pick<LiveRepositoryItem, 'Id'>, options?: ContextOptions<Paths>): MaybePromise<RepositoryContext<Item, Paths>>;
}
export type LiveRepositoryLoader<Item extends LiveRepositoryItem, Paths extends RepositoryPaths = RepositoryPaths,
  Loaded extends RepositoryContext<Item, Paths> = RepositoryContext<Item, Paths>> =
  (id: string, options: { draft: Item; includeChildren: boolean; paths?: Paths }) => MaybePromise<Loaded>;
export interface LiveRepositoryOwner<Item extends LiveRepositoryItem> {
  linkedChildren: { flushReleases(): MaybePromise<unknown> };
  retainedRepositorySnapshot(item: Item): RepositoryFrame | null | undefined;
  recordRepositorySnapshot(item: Item, snapshot: RepositoryFrame | null | undefined): void;
  retainItem(item: Item): { release(): void };
  withItem<Result>(id: string, operation: (item: Item | null | undefined) => MaybePromise<Result>,
    options?: { expandPath?: ProjectPath }): Promise<Result>;
  registerItem(item: Item): void;
}
export interface LiveRepositoryUpdates<Item extends LiveRepositoryItem, Loaded = RepositoryContext<Item>,
  Images extends readonly unknown[] = readonly unknown[]> {
  update(loaded: Loaded, result: { Item: Item; Images: Images | null },
    updateReason: number, options: { signal?: AbortSignal }): MaybePromise<unknown>;
}
type LiveContextServices<Item extends LiveRepositoryItem, Paths extends RepositoryPaths, Loaded extends RepositoryContext<Item, Paths>> = {
  loadContext: LiveRepositoryLoader<Item, Paths, Loaded>; itemCreation: LiveRepositoryOwner<Item>;
};
type RepositoryUpdateOptions<Item extends LiveRepositoryItem, Paths extends RepositoryPaths, Loaded extends RepositoryContext<Item, Paths>,
  Images extends readonly unknown[]> = LiveContextServices<Item, Paths, Loaded> & {
  updates: LiveRepositoryUpdates<Item, Loaded, Images>; updateReason: number; signal?: AbortSignal; includeChildren?: boolean; images?: Images | null;
};

/** Load authoritative persistence around a specific live entity. Repository
 * recursion reads the manager cache while each save retains its own baseline. */
export async function loadLiveItemContext<Item extends LiveRepositoryItem, Paths extends RepositoryPaths, Loaded extends RepositoryContext<Item, Paths>>(
  item: Item, { loadContext, itemCreation }: LiveContextServices<Item, Paths, Loaded>,
  { allowRetainedItem = false, includeChildren = true, paths }: ContextOptions<Paths> = {}): Promise<Loaded> {
  const loaded = await loadContext(item.Id, { draft: item, includeChildren, paths });
  try {
    // Native SQLite may contain absolute state paths or AppData/Metadata tokens.
    // Compare their configured identity, retaining the exact raw SQL baseline.
    const expandPath = loaded.libraryRuntimeOptions?.expandPath;
    const sourceSnapshot = loaded.snapshot ?? (allowRetainedItem ? itemCreation.retainedRepositorySnapshot(item) : undefined);
    if (!sourceSnapshot || sourceSnapshot.Type !== item.NativeType
      || (expandPath ? expandPath(sourceSnapshot.Path) !== item.Path : sourceSnapshot.Path !== loaded.reversePath(item.Path))) {
      throw Object.assign(new Error('The item changed before its repository lifecycle.'), { code: 'metadata-conflict', status: 409 });
    }
    // Preserve snapshot=undefined for an absent row. Deletion must still
    // detect a row reinserted before its first file or provider side effect.
    loaded.sourceSnapshot = sourceSnapshot;
    if (loaded.snapshot) itemCreation.recordRepositorySnapshot(item, loaded.snapshot);
    if (loaded.parent) await itemCreation.withItem(loaded.parent.Id, parent => {
      if (!parent) return;
      const owner = itemCreation.retainItem(parent), dispose = loaded.dispose.bind(loaded);
      let released = false;
      loaded.dispose = async () => {
        if (released) return; released = true;
        try { owner.release(); await dispose(); }
        finally { await itemCreation.linkedChildren.flushReleases(); }
      };
      loaded.parent = parent;
    });
    loaded.versionItemCache.set(idKey(item.Id), item);
    loaded.reloadMetadataContext = async (reference, options = {}) => {
      return itemCreation.withItem(typeof reference === 'string' ? reference : reference.Id, child => {
        if (!child) throw libraryError(404, 'Metadata item not found.');
        return loadLiveItemContext(child, { loadContext, itemCreation }, options);
      }, { expandPath: options.paths?.expandPath });
    };
    return loaded;
  } catch (error) {
    try { await loaded.dispose(); }
    catch (cleanup) {
      const message = failureProperty(error, 'message');
      throw new AggregateError([error, cleanup], message === undefined ? undefined : String(message), { cause: error });
    }
    throw error;
  }
}

export async function updateLiveItemRepository<Item extends LiveRepositoryItem, Paths extends RepositoryPaths, Loaded extends RepositoryContext<Item, Paths>,
  Images extends readonly unknown[]>(item: Item,
  { loadContext, itemCreation, updates, updateReason, signal, includeChildren = true, images = null }: RepositoryUpdateOptions<Item, Paths, Loaded, Images>) {
  const loaded = await loadLiveItemContext(item, { loadContext, itemCreation }, { includeChildren });
  try {
    item.NativeTopParentId = itemTopParentId(item, loaded.parents);
    await updates.update(loaded, { Item: item, Images: images }, updateReason, { signal });
    itemCreation.recordRepositorySnapshot(item, loaded.snapshot);
    itemCreation.registerItem(item);
  } finally { await loaded.dispose(); }
}

export function setPrimaryVersion(item: { Id: string; PrimaryVersionId?: string | null; PresentationUniqueKey?: string | null }, id: string | null) {
  item.PrimaryVersionId = id;
  item.PresentationUniqueKey = idKey(id ?? item.Id);
}
