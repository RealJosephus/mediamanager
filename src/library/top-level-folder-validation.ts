import path from 'node:path';
import { getNewItemId } from '../core/identity.js';
import { ItemUpdateType } from '../metadata/save-manager.js';
import { validateCollectionLocations } from '../metadata/internal-folder-refresh.js';
import { clrTrim } from '../metadata/whitespace.js';
import { nativeGuid } from '../users/native.js';
import { idKey, nonemptyId, sameId } from './records.js';
import { newNativeItemEntity, publishNativeItemLinks } from './native-item-entity.js';
import { setResolverInitialValues } from './resolver-initial-values.js';
import { nativeFileName, nativeFileNameWithoutExtension, nativePathKey, sameNativePath } from './native-path.js';
import { parseNativeCollectionType } from './scan-context.js';
import { loadPostgresNavigationRows } from './postgres-library-query.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { createNativeItemCohort } from './native-item-cohort.js';
import { metadataChildSequence } from './metadata-child-sequence.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { clearFolderChildIds, releaseCachedFolderChildren, setFolderChildren } from './folder-cache.js';
import { operationFailure } from '../core/operation-failure.js';
import type { ServerConfigurationValues } from '../core/server-configuration-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { MetadataRefreshOptions } from '../metadata/refresh-contracts.js';
import type { MetadataStore } from '../metadata/persistence.js';
import type { ItemCreationService } from './item-creation-service.js';
import type { LibraryMetadataScanService } from './metadata-scan-service.js';
import type { createMetadataContextLoader, MetadataLibraryLoadOptions } from './metadata-context.js';
import type { LibraryOptionsStore } from './library-options-store.js';
import type { NativeItemEntity, NativeLinkSession } from './native-item-entity-contracts.js';
import type { NativeLinkSequence, PostgresLinkedChildrenStore } from './postgres-linked-children.js';
import type { RootFolderFileData } from './root-folder-file-data.js';

type Work<Result> = Result | PromiseLike<Result>;
type FolderFile = Awaited<ReturnType<RootFolderFileData['resolveArgs']>>['files'][number];
type LinkedRow = { Type: number; ItemId: string | null; Path: string | null };
type LinkedWriter = Awaited<ReturnType<PostgresLinkedChildrenStore['createWriter']>>;
type LinkedStore = Pick<PostgresLinkedChildrenStore, 'pages' | 'plan' | 'load' | 'release' | 'flushReleases' | 'withSession' | 'createWriter'>;
type CollectionFolderItem = NativeItemEntity & {
  PhysicalLocationsList?: readonly string[] | null;
  PhysicalFolderIds?: readonly string[] | null;
};
interface CollectionRefreshContext {
  item: CollectionFolderItem;
  linkedChildren?: LinkedStore;
  rootFolderResolveArgs?(setLocations: boolean): unknown;
  physicalFolders?(enableCache: boolean): Work<readonly NativeItemEntity[]>;
}
interface ValidationLibrary {
  store: MetadataStore;
  options: { programDataPath?: string };
  load(session: PostgresDatabase, user: null, options: MetadataLibraryLoadOptions): Work<{
    items: readonly NativeItemEntity[];
    dispose(): unknown;
  }>;
  reportItemAdded(item: NativeItemEntity, parent: NativeItemEntity): void;
  validateChildren(parent: NativeItemEntity, options: TopLevelValidationOptions): unknown;
}
type TopLevelContextLoader = ReturnType<typeof createMetadataContextLoader>;
export interface TopLevelValidationOptions extends MetadataRefreshOptions {
  recursive?: boolean;
  refreshChildMetadata?: boolean;
  allowRemoveRoot?: boolean;
  reportProgress?(percent: number): unknown;
}
interface TopLevelServices {
  library?: ValidationLibrary;
  itemCreation?: Pick<ItemCreationService, 'retainItem' | 'saveItems' | 'registerItem'>;
  loadContext?: TopLevelContextLoader;
  metadataScanner?: Pick<LibraryMetadataScanService, 'refreshAccessibleChildren'>;
  optionsStore?: Pick<LibraryOptionsStore, 'bind'>;
  clock?(): Date;
  configuration?: ServerConfigurationValues;
  metadataConfiguration?: { UseFileCreationTimeForDateAdded?: boolean | null } | null;
}

export const physicalFolderNativeType = 'MediaBrowser.Controller.Entities.Folder';
export const collectionFolderNativeType = 'MediaBrowser.Controller.Entities.CollectionFolder';

const itemType = (item: Pick<NativeItemEntity, 'NativeType' | 'Type'> | null | undefined) =>
  String(item?.NativeType ?? item?.Type ?? '').split('.').at(-1) ?? '';
const immutable = <Value extends object>(values: readonly Value[]) => Object.freeze(values.map(value => Object.freeze(value)));
const hostPath = process.platform === 'win32' ? path.win32 : path.posix;
const hostPathSeparator = (value: string | undefined) => process.platform === 'win32' ? value === '\\' || value === '/' : value === '/';

// ManagedFileSystem.AreEqual follows the current host, not the spelling of a
// persisted path. Path.TrimEndingDirectorySeparator removes one non-root
// separator; blank paths are never equal, including two null values.
function managedFileSystemPathsEqual(left: unknown, right: unknown) {
  if (typeof left !== 'string' || typeof right !== 'string' || !clrTrim(left) || !clrTrim(right)) return false;
  const trim = (value: string) => hostPathSeparator(value.at(-1)) && value.length > hostPath.parse(value).root.length
    ? value.slice(0, -1) : value;
  const normalizedLeft = trim(left), normalizedRight = trim(right);
  return process.platform === 'win32'
    ? ordinalIgnoreCaseEquals(normalizedLeft, normalizedRight)
    : normalizedLeft === normalizedRight;
}

function linkedChildEquals(left: LinkedRow, right: LinkedRow) {
  if (left.Type !== right.Type) return false;
  if (left.ItemId != null && right.ItemId != null) return sameId(left.ItemId, right.ItemId);
  return managedFileSystemPathsEqual(left.Path, right.Path);
}

async function* linkedRows(linkedChildren: LinkedStore, handle: unknown, session: NativeLinkSession) {
  // plan(null) preserves Folder.LinkedChildren's native null-sequence failure
  // before pages attempts to retain the relation.
  if (handle === null) linkedChildren.plan(handle);
  for await (const page of linkedChildren.pages(handle, { session })) yield* page;
}

async function linkedChildrenSequenceEqual(linkedChildren: LinkedStore, left: unknown, right: unknown, session: NativeLinkSession) {
  const iterators = [linkedRows(linkedChildren, left, session)[Symbol.asyncIterator](),
    linkedRows(linkedChildren, right, session)[Symbol.asyncIterator]()];
  let equal = false;
  const errors: unknown[] = [];
  try {
    for (;;) {
      const leftRow = await iterators[0].next(), rightRow = await iterators[1].next();
      if (leftRow.done || rightRow.done) { equal = leftRow.done === rightRow.done; break; }
      if (!linkedChildEquals(leftRow.value, rightRow.value)) break;
    }
  } catch (error) { errors.push(error); }
  for (const iterator of iterators) try { await iterator.return?.(); } catch (error) { errors.push(error); }
  if (errors.length) throw operationFailure(errors, 'Linked-child comparison cleanup failed.');
  return equal;
}

async function appendFolderLinkedChildren(linkedChildren: LinkedStore, writer: LinkedWriter, folder: NativeItemEntity, session: PostgresDatabase) {
  let temporary: NativeLinkSequence | undefined;
  const errors: unknown[] = [];
  try {
    const source = folder.LinkedChildrenLoaded ? folder.LinkedChildren
      : temporary = await linkedChildren.load(session, folder.Id);
    if (source === null) linkedChildren.plan(source);
    for await (const page of linkedChildren.pages(source, { session })) {
      for (const row of page) await writer.append(row);
    }
  } catch (error) { errors.push(error); }
  if (temporary) {
    try { await linkedChildren.release(temporary, { session }); }
    catch (error) { errors.push(error); }
  }
  if (errors.length) throw operationFailure(errors, 'Physical-folder linked-child cleanup failed.');
}

async function refreshCollectionFolderLinkedChildren(loaded: CollectionRefreshContext, physicalFolders: readonly NativeItemEntity[]) {
  const linkedChildren = loaded.linkedChildren, item = loaded.item;
  if (linkedChildren == null) throw new TypeError(`Cannot read properties of ${linkedChildren} (reading 'withSession')`);
  return linkedChildren.withSession(async session => {
    let writer: LinkedWriter | undefined;
    let replacement: NativeLinkSequence | undefined;
    let currentTemporary: NativeLinkSequence | null | undefined;
    let changed: boolean | undefined, published = false, finishing = false;
    const errors: unknown[] = [];
    try {
      writer = await linkedChildren.createWriter({ session, parentId: item.Id });
      for (const folder of physicalFolders) await appendFolderLinkedChildren(linkedChildren, writer, folder, session);
      finishing = true;
      replacement = await writer.finish();
      const current = item.LinkedChildrenLoaded ? item.LinkedChildren
        : currentTemporary = await linkedChildren.load(session, item.Id);
      changed = !await linkedChildrenSequenceEqual(linkedChildren, replacement, current, session);
      if (currentTemporary) {
        const temporary = currentTemporary; currentTemporary = null;
        await linkedChildren.release(temporary, { session });
      }
      // Native CollectionFolder assigns the freshly flattened sequence even
      // when its comparer says that no repository save is required.
      try { publishNativeItemLinks(item, replacement); published = true; }
      catch (error) { published = item.LinkedChildren === replacement; throw error; }
    } catch (error) { errors.push(error); }

    if (!finishing) try { await writer?.abort(); } catch (error) { errors.push(error); }
    if (currentTemporary) try { await linkedChildren.release(currentTemporary, { session }); }
    catch (error) { errors.push(error); }
    if (replacement && !published) try { await linkedChildren.release(replacement, { session }); }
    catch (error) { errors.push(error); }
    try { await linkedChildren.flushReleases({ session }); } catch (error) { errors.push(error); }
    if (errors.length) throw operationFailure(errors, 'CollectionFolder linked-child cleanup failed.');
    return changed;
  });
}

export function collectionTypeFromMarkers(files: readonly Pick<FolderFile, 'IsDirectory' | 'Path'>[]) {
  return files
    .filter(file => !file.IsDirectory && /\.collection$/iu.test(nativeFileName(file.Path)))
    .map(file => parseNativeCollectionType(nativeFileNameWithoutExtension(file.Path), false))
    .find(value => value != null) ?? null;
}

/**
 * Reconciles configured CollectionFolder directories below UserRootFolder.
 * AggregateFolder uses the same independently committed child validation
 * and recursive traversal as ordinary folders.
 */
export class TopLevelFolderValidationService {
  #ownership = new AsyncLocalStorage<(() => unknown)[]>();
  declare readonly options: TopLevelServices;
  declare readonly library: ValidationLibrary;
  declare readonly store: MetadataStore;
  declare readonly itemCreation: NonNullable<TopLevelServices['itemCreation']>;
  declare readonly loadContext: TopLevelContextLoader;
  declare readonly metadataScanner: TopLevelServices['metadataScanner'];
  declare readonly optionsStore: TopLevelServices['optionsStore'];
  declare readonly clock: () => Date;
  readonly capabilities: Readonly<{ reconcilesTopLevelConfiguration: true }>;

  constructor(options: TopLevelServices = {}) {
    const { library, itemCreation, loadContext, metadataScanner, optionsStore, clock = () => new Date() } = options;
    if (!library?.store || !itemCreation || typeof loadContext !== 'function') {
      throw new TypeError('Top-level folder validation requires library persistence, item creation and metadata context.');
    }
    Object.assign(this, { options, library, store: library.store, itemCreation, loadContext, metadataScanner,
      optionsStore, clock });
    this.capabilities = Object.freeze({ reconcilesTopLevelConfiguration: true });
  }

  get configuration() { const { configuration = {} } = this.options; return configuration; }

  get metadataConfiguration() {
    const { metadataConfiguration = { UseFileCreationTimeForDateAdded: true } } = this.options;
    return metadataConfiguration;
  }

  supports(item: NativeItemEntity | null | undefined) { return ['AggregateFolder', 'UserRootFolder'].includes(itemType(item)); }

  #trackRelease(cleanup: () => unknown) {
    const scope = this.#ownership.getStore();
    if (!scope) throw new TypeError("Cannot read properties of undefined (reading 'push')");
    scope.push(cleanup);
  }

  async #state(signal?: AbortSignal) {
    return this.store.run(async db => {
      const state = await this.library.load(db, null, {
        includeUserData: false, baseRows: await loadPostgresNavigationRows(db)
      });
      // A cancelled read transaction can discard its result before COMMIT.
      this.#trackRelease(() => state.dispose());
      return state;
    }, { signal, readOnly: true, lockTimeoutMs: 250 });
  }

  async #directChildren(parent: NativeItemEntity, signal?: AbortSignal) {
    const state = await this.#state(signal);
    return state.items.filter(item => sameId(item.ParentId, parent.Id)
      && !nonemptyId(item.OwnerId) && !nonemptyId(item.PrimaryVersionId));
  }

  #newItem(nativeType: string, file: FolderFile, parent: NativeItemEntity, parents: readonly NativeItemEntity[]) {
    const item = newNativeItemEntity(nativeType);
    const owner=this.itemCreation.retainItem(item);
    this.#trackRelease(() => owner.release());
    item.Id = nativeGuid(getNewItemId(file.Path, nativeType, {
      programDataPath: this.library.options.programDataPath,
      enableCaseSensitiveItemIds: this.configuration.EnableCaseSensitiveItemIds
    }));
    return setResolverInitialValues(item, {
      identityPath: file.Path,
      entry: { kind: 'directory', name: file.Name ?? nativeFileName(file.Path) },
      parent,
      parents,
      metadataConfiguration: this.metadataConfiguration,
      clock: this.clock
    });
  }

  async #refreshChildren(children: readonly NativeItemEntity[], options: TopLevelValidationOptions) {
    if (!options.refreshChildMetadata || !children.length || !this.metadataScanner) return null;
    const { recursive, refreshChildMetadata, allowRemoveRoot, reportProgress, ...metadataOptions } = options;
    const linkedChildren = this.loadContext.linkedChildren;
    if (linkedChildren == null) throw new TypeError(`Cannot read properties of ${linkedChildren} (reading 'admitScope')`);
    const cohort=await createNativeItemCohort({linkedChildren,
      resolveLiveItem:id=>children.find(item=>idKey(item.Id)===idKey(id))});
    try {
      let ordinal=0n;
      for(const item of children){const owner=this.itemCreation.retainItem(item);
        try{await cohort.capture(item,{ordinal:++ordinal});}finally{owner.release();}
      }
      const sequence=metadataChildSequence(cohort,linkedChildren,this.store);
      const refreshOptions: MetadataRefreshOptions & { [validateCollectionLocations]: true } = {
        ...metadataOptions,[validateCollectionLocations]:true
      };
      try {return await this.metadataScanner.refreshAccessibleChildren(sequence, refreshOptions, {recursive:false,reportProgress});}
      finally {await sequence.close();}
    } finally {await cohort.release();await linkedChildren.flushReleases();}
  }

  async #prepareCollection(file: FolderFile, parent: NativeItemEntity, parents: readonly NativeItemEntity[], signal?: AbortSignal) {
    const item = this.#newItem(collectionFolderNativeType, file, parent, parents);
    await this.optionsStore?.bind(item.Id, file.Path);
    const loaded = await this.loadContext(item.Id, { draft: item });
    const resolved = await loaded.rootFolderResolveArgs(true);
    item.CollectionType = collectionTypeFromMarkers(resolved.files);
    signal?.throwIfAborted();
    return item;
  }

  async #validateUserRoot(parent: NativeItemEntity, options: TopLevelValidationOptions) {
    releaseCachedFolderChildren(parent);
    clearFolderChildIds(parent);
    options.signal?.throwIfAborted();
    const loaded = await this.loadContext(parent.Id, { draft: parent });
    const resolution = await loaded.rootFolderResolveArgs(false);
    const candidates = new Map<ReturnType<typeof nativePathKey>, FolderFile>();
    for (const file of resolution.files) if (file.IsDirectory && file.Exists !== false) {
      candidates.set(nativePathKey(file.Path), file);
    }
    const currentChildren = await this.#directChildren(parent, options.signal);
    setFolderChildren(parent, currentChildren);
    const current = currentChildren.filter(item => itemType(item) === 'CollectionFolder');
    const currentById = new Map(current.map(item => [idKey(item.Id), item]));
    const currentByPath = new Map(current.map(item => [nativePathKey(item.Path), item]));
    const created: CollectionFolderItem[] = [], retained: NativeItemEntity[] = [], accessible: NativeItemEntity[] = [];
    for (const file of candidates.values()) {
      options.signal?.throwIfAborted();
      const id = nativeGuid(getNewItemId(file.Path, collectionFolderNativeType, {
        programDataPath: this.library.options.programDataPath,
        enableCaseSensitiveItemIds: this.configuration.EnableCaseSensitiveItemIds
      }));
      const existing = currentById.get(idKey(id)) ?? currentByPath.get(nativePathKey(file.Path));
      if (existing) {
        if (itemType(existing) !== 'CollectionFolder' || !sameNativePath(existing.Path, file.Path)) {
          throw Object.assign(new Error('A configured collection directory has conflicting persisted ownership.'), {
            code: 'metadata-conflict', status: 409
          });
        }
        await this.optionsStore?.bind(existing.Id, file.Path);
        retained.push(existing);
        accessible.push(existing);
        continue;
      }
      const item = await this.#prepareCollection(file, parent, loaded.parents, options.signal);
      created.push(item);
      accessible.push(item);
    }
    if (created.length) {
      await this.itemCreation.saveItems(created, { signal: options.signal, creationIntent: 'library-save' });
      for (const item of created) {
        this.itemCreation.registerItem(item);
        this.library.reportItemAdded(item, parent);
      }
      // Folder validation invalidates Children after creating siblings. A
      // metadata lookup during resolution may already have warmed an empty
      // UserRoot list; child refresh must see the newly committed libraries.
      releaseCachedFolderChildren(parent);
      clearFolderChildIds(parent);
    }
    // Metadata lookups and the later root pass must share the actual matched
    // children, including refreshed location state. Keep stale directories in
    // this snapshot until the existing deletion pass examines them.
    setFolderChildren(parent, [...currentChildren, ...created]);
    const refresh = await this.#refreshChildren(accessible, options);
    clearFolderChildIds(parent);
    for (const item of [...currentChildren, ...created]) this.itemCreation.registerItem(item);
    return Object.freeze({
      created: immutable(created.map(item => {
        if (item.PhysicalFolderIds == null) throw new TypeError('item.PhysicalFolderIds is not iterable');
        return { Id: item.Id, Path: item.Path, Type: item.Type,
          CollectionType: item.CollectionType, PhysicalFolderIds: [...item.PhysicalFolderIds] };
      })),
      retained: immutable(retained.map(item => ({ Id: item.Id, Path: item.Path, Type: item.Type }))),
      refresh
    });
  }

  async validateChildren(parent: NativeItemEntity | null | undefined, options: TopLevelValidationOptions = {}) {
    const cleanups: (() => unknown)[] = [];
    return this.#ownership.run(cleanups, () => this.loadContext.withScope(async () => {
      let failure: unknown;
      const owner=parent?this.itemCreation.retainItem(parent):null;
      try {return await this.#validateChildren(parent,options);}
      catch(error){failure=error;throw error;}
      finally{
        const errors: unknown[] = [];
        for(const cleanup of cleanups.reverse())try{await cleanup();}catch(error){errors.push(error);}
        owner?.release();
        try {
          const linkedChildren = this.loadContext.linkedChildren;
          if (linkedChildren == null) throw new TypeError(`Cannot read properties of ${linkedChildren} (reading 'flushReleases')`);
          await linkedChildren.flushReleases();
        } catch(error) { errors.push(error); }
        if(errors.length)throw new AggregateError(failure?[failure,...errors]:errors,'Top-level validation ownership cleanup failed.',failure?{cause:failure}:undefined);
      }
    }));
  }

  async #validateChildren(parent: NativeItemEntity | null | undefined, options: TopLevelValidationOptions) {
    if (!parent || !this.supports(parent) || parent.IsFolder !== true || typeof parent.Id !== 'string'
      || typeof parent.Path !== 'string' || !parent.Path) {
      throw new TypeError('Top-level validation requires an AggregateFolder or UserRootFolder.');
    }
    if (itemType(parent) === 'AggregateFolder') return this.library.validateChildren(parent, options);
    if (options.recursive === true) throw new TypeError('User root folder validation is nonrecursive.');
    const normalized = {
      ...options,
      recursive: false,
      refreshChildMetadata: options.refreshChildMetadata !== false,
      reportProgress: options.reportProgress ?? (() => {})
    };
    const result = await this.#validateUserRoot(parent, normalized);
    normalized.reportProgress(100);
    return result;
  }
}

/** Update CollectionFolder-owned location and linked-child state before its repository save. */
export async function refreshCollectionFolderLocations(loaded: CollectionRefreshContext) {
  if (loaded.item.Type !== 'CollectionFolder') {
    return Object.freeze({ updateType: ItemUpdateType.None, requiresSave: false });
  }
  const beforeLocations = [...(loaded.item.PhysicalLocationsList ?? [])];
  const beforeIds = [...(loaded.item.PhysicalFolderIds ?? [])].map(idKey);
  if (typeof loaded.rootFolderResolveArgs !== 'function') throw new TypeError('loaded.rootFolderResolveArgs is not a function');
  await loaded.rootFolderResolveArgs(true);
  // Physical-folder discovery may itself use the max=1 relation repository.
  // Finish it before holding the flattening session to avoid nested admission.
  if (typeof loaded.physicalFolders !== 'function') throw new TypeError('loaded.physicalFolders is not a function');
  const physicalFolders = await loaded.physicalFolders(false);
  const linkedChildrenChanged = await refreshCollectionFolderLinkedChildren(loaded, physicalFolders);
  const physicalIds = physicalFolders.map(folder => folder.Id);
  const locations = loaded.item.PhysicalLocationsList;
  if (locations == null) throw new TypeError(`Cannot read properties of ${locations} (reading 'length')`);
  const locationsChanged = beforeLocations.length !== locations.length
    || beforeLocations.some((value, index) => value !== locations[index]);
  const physicalIdsChanged = beforeIds.length !== physicalIds.length
    || beforeIds.some((value, index) => value !== idKey(physicalIds[index]));
  if (physicalIdsChanged) loaded.item.PhysicalFolderIds = physicalIds;
  return Object.freeze({
    updateType: locationsChanged ? ItemUpdateType.MetadataImport : ItemUpdateType.None,
    // CollectionFolder.RefreshLinkedChildren reports either relation or
    // physical-ID sequence changes through the owned-item ForceSave signal.
    requiresSave: linkedChildrenChanged || physicalIdsChanged
  });
}
