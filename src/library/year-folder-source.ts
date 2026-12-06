import { createMetadataChildren } from './metadata-children.js';
import { requireNativeList } from './item-relations.js';
import { isNativeItemEntity, nativeItemDescriptor, publishNativeItemLinks } from './native-item-entity.js';
import { collectionFoldersForItem } from './collection-membership.js';
import type { CollectionState } from './collection-membership.js';
import { loadPostgresItemGraph } from './postgres-library-query.js';
import { findPostgresLinkedChildByPath } from './postgres-linked-child-resolution.js';
import { makeNativeAbsolutePath } from '../metadata/playlist-items.js';
import { nativeGuid } from '../users/native.js';
import { hasFileProtocol } from './delete-permission.js';
import { NAME_TYPES, idKey, nonemptyId, EMPTY_ID, libraryError } from './records.js';
import { yearsFailure } from './postgres-years-source.js';
import { cachedFolderChildrenSnapshot } from './folder-cache.js';
import { EMPTY_NATIVE_LINKS } from './postgres-linked-children.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemSortConfiguration } from '../database/postgres-item-query-contracts.js';
import type { MetadataChildSequence } from './metadata-child-sequence.js';
import type { MetadataChildrenLibrary, MetadataChildrenLinks, MetadataChildrenOptions } from './metadata-children.js';
import type { MetadataLibraryLoadOptions } from './metadata-context.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { FolderItemCallback, FolderWork } from './postgres-folder-contracts.js';
import type { PostgresLinkedChildrenStore } from './postgres-linked-children.js';
import type { RootNavigationItem } from './user-root-navigation.js';

export type YearFolderState = CollectionState & { dispose(options: { session: PostgresDatabase }): FolderWork<void> };
type YearFolderLinks = MetadataChildrenLinks & Pick<PostgresLinkedChildrenStore, 'load' | 'pages' | 'release'>;
export type YearFolderLibrary<State extends YearFolderState, User> = Omit<MetadataChildrenLibrary, 'load' | 'options'> & {
  options: MetadataChildrenLibrary['options'] & {
    linkedChildren?: YearFolderLinks;
    configuration?: ItemSortConfiguration & { DisplaySpecialsWithinSeasons?: boolean | null };
    libraryOptions?: MetadataChildrenOptions['libraryOptions'];
  };
  load(session: PostgresDatabase, user: User | null, options: MetadataLibraryLoadOptions): FolderWork<State>;
  navigationChildren(state: State, user: User): FolderWork<readonly RootNavigationItem[]>;
  adoptLiveItem(state: State, item: NativeItemEntity): unknown;
  isItemVisible(item: NativeItemEntity, user: User, state: State): FolderWork<boolean>;
};
type YearFolderOptions<State extends YearFolderState, User> = {
  library: YearFolderLibrary<State, User>; database: PostgresDatabase; state: State; user: User;
  virtualChildren(state: State): readonly NativeItemEntity[];
  signal?: AbortSignal;
};
type YearLinkRow = { ItemId: string | null; Ordinal: bigint; Path: string | null; LibraryItemId: string | null };
export type AppendYearItems = (items: readonly NativeItemEntity[], options?: { sourceKinds?: readonly string[] }) => FolderWork<unknown>;

const folder = (item: unknown): item is NativeItemEntity => isNativeItemEntity(item) && nativeItemDescriptor(item.NativeType).family === 'folder';

/** Read actual Folder Children/links before Years evaluates visibility. This
 * deliberately uses the native child owners rather than an Items repository
 * query; CollectionFolder, album tracks and BoxSet links have distinct sources. */
export function createYearFolderSource<State extends YearFolderState, User>(
  { library, database, state, user, virtualChildren, signal }: YearFolderOptions<State, User>) {
  const links = library.options.linkedChildren, manager = library.itemCreation;
  if (!links) throw new TypeError('Year folders require the shared relation repository.');
  const linkedChildren = links;
  const metadata = createMetadataChildren({ store: library.store, library, linkedChildren,
    configuration: library.options.configuration, libraryOptions: library.options.libraryOptions });
  const itemCreation = () => {
    if (!manager) throw new TypeError('Year folder relationships require the authoritative item manager.');
    return manager;
  };
  const findByPath = (identity: string) => findPostgresLinkedChildByPath({ library, store: library.store, itemCreation: itemCreation() }, identity);

  async function consume(sequence: MetadataChildSequence, append: AppendYearItems) {
    let failed = false, primary: unknown;
    try { for await (const page of sequence.pages()) await append(page); }
    catch (reason) { failed = true; primary = reason; throw reason; }
    finally {
      try { await sequence.close(); }
      catch (cleanup) { throw yearsFailure(failed ? [primary, cleanup] : [cleanup]); }
    }
  }

  async function physical(item: NativeItemEntity, append: AppendYearItems) {
    if (item.Type === 'CollectionFolder') {
      for (const id of requireNativeList(item.PhysicalFolderIds === undefined ? [] : item.PhysicalFolderIds, 'source')) {
        if (!nonemptyId(id)) throw libraryError(500, "Guid can't be empty (Parameter 'id')");
        await itemCreation().withItem(id, async physicalFolder => {
          if (folder(physicalFolder)) await consume(await metadata.physical(physicalFolder, { preserveDuplicates: true }), append);
        });
      }
    } else {
      if (item.Type === 'BoxSet' && item.Path && cachedFolderChildrenSnapshot(item) === undefined) await ensureLinks(item);
      await consume(await metadata.physical(item, { preserveDuplicates: true }), append);
    }
  }

  async function eligible(item: NativeItemEntity, append: AppendYearItems) {
    if (item.Type === 'MusicAlbum') await consume(await metadata.tracks(item), append);
    else if (item.Type === 'PlaylistsFolder') await physical(item, page => append(page, { sourceKinds: ['Playlist'] }));
    else await physical(item, append);
    if (item.Type === 'UserRootFolder') {
      const extra = virtualChildren(state);
      for (let offset = 0; offset < extra.length; offset += 128) await append(extra.slice(offset, offset + 128));
    }
  }

  async function ensureLinks(item: NativeItemEntity) {
    if (item.LinkedChildrenLoaded) return;
    const loaded = await linkedChildren.load(database, item.Id);
    if (!item.LinkedChildrenLoaded) publishNativeItemLinks(item, loaded);
    else await linkedChildren.release(loaded, { session: database });
  }

  async function boxSetLinkAllowed(child: NativeItemEntity, roots: readonly NativeItemEntity[], rootIds: ReadonlySet<string>) {
    const examine = async (owner: NativeItemEntity | null) => {
      const target = owner ?? child;
      if (NAME_TYPES.has(child.Type) || child.Type === 'Year') return true;
      const graph = await library.load(database, user, { includeUserData: false,
        baseRows: await loadPostgresItemGraph(database, [child.Id, target.Id], { signal }) });
      let failed = false, primary: unknown;
      try {
        library.adoptLiveItem(graph, child); library.adoptLiveItem(graph, target);
        if (!hasFileProtocol(target)) return await library.isItemVisible(target, user, graph);
        // Native passes the already-filtered root Folder values into this
        // path comparison. Unrelated disabled roots must not be consumed.
        return collectionFoldersForItem(target, graph, roots).some(item => rootIds.has(idKey(item.Id)));
      } catch (reason) { failed = true; primary = reason; throw reason; }
      finally {
        try { await graph.dispose({ session: database }); }
        catch (cleanup) { throw yearsFailure(failed ? [primary, cleanup] : [cleanup]); }
      }
    };
    return nonemptyId(child.OwnerId) ? itemCreation().withItem(child.OwnerId, examine) : examine(null);
  }

  async function resolveBoxSetLink(item: NativeItemEntity, handle: unknown, link: YearLinkRow, operation: FolderItemCallback<unknown>) {
    if (link.ItemId != null && !nonemptyId(link.ItemId)) return;
    const captured = async (child: NativeItemEntity | null) => {
      const owner = child ? itemCreation().retainItem(child) : null;
      let failed = false, primary: unknown;
      try {
        const next = child?.Id ?? EMPTY_ID;
        if (next !== link.ItemId) await linkedChildren.recordResolution(handle, link.Ordinal, next, { session: database });
        if (child) await operation(child);
      } catch (reason) { failed = true; primary = reason; throw reason; }
      finally {
        const reasons: unknown[] = [];
        for (const release of [() => owner?.release(), () => linkedChildren.flushReleases({ session: database })]) {
          try { await release(); } catch (reason) { reasons.push(reason); }
        }
        if (reasons.length) throw yearsFailure(failed ? [primary, ...reasons] : reasons);
      }
    };
    const fallback = async () => {
      if (link.Path) return captured(await findByPath(makeNativeAbsolutePath(item.Path, link.Path)));
      if (link.LibraryItemId) {
        let id: string;
        try { id = nativeGuid(link.LibraryItemId); }
        catch (reason) { throw Object.assign(libraryError(500, 'Unrecognized Guid format.'), { cause: reason }); }
        return itemCreation().withItem(id, captured);
      }
      return captured(null);
    };
    const linkedId = link.ItemId;
    if (linkedId != null) return itemCreation().withItem(linkedId, first => first ? operation(first)
      : itemCreation().withItem(linkedId, second => second ? captured(second) : fallback()));
    return fallback();
  }

  async function linked(item: NativeItemEntity, append: AppendYearItems) {
    await ensureLinks(item);
    if (item.LinkedChildren !== EMPTY_NATIVE_LINKS && (!user || !['BoxSet', 'Playlist'].includes(item.Type))) {
      return consume(await metadata.linked(item), append);
    }
    const operation = linkedChildren.admitHandleOperation(item.LinkedChildren);
    let failed = false, primary: unknown;
    try {
      if (operation.handle === EMPTY_NATIVE_LINKS) return;
      // BoxSet.GetLinkedChildren(User) uses per-link manager lookups, not
      // ResolveLinkedChildren's eager positive-ID repository batch.
      if (await linkedChildren.count(operation.handle, { session: database }) === 0n) return;
      const roots = (await library.navigationChildren(state, user)).filter(folder), rootIds = new Set(roots.map(item => idKey(item.Id)));
      for await (const page of linkedChildren.pages(operation.handle, { session: database })) for (const link of page) {
        await resolveBoxSetLink(item, operation.handle, link, async child => {
          if (await boxSetLinkAllowed(child, roots, rootIds)) await append([child]);
        });
      }
    } catch (reason) { failed = true; primary = reason; throw reason; }
    finally {
      const reasons: unknown[] = [];
      for (const release of [() => operation.release(), () => linkedChildren.flushReleases({ session: database })]) {
        try { await release(); } catch (reason) { reasons.push(reason); }
      }
      if (reasons.length) throw yearsFailure(failed ? [primary, ...reasons] : reasons);
    }
  }

  return Object.freeze({ physical, eligible, linked });
}
