import { addCollectionMembers, removeCollectionMembers } from './postgres-collection-mutation.js';
import { CollectionEventScope } from './collection-event-items.js';
import { CollectionReadInterrupted, editCollection } from './collection-edit.js';
import { nativeTextBytes } from '../database/native-text.js';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { getNewItemId } from '../core/identity.js';
import { ItemUpdateType } from '../metadata/save-manager.js';
import { MetadataItemChangedError } from '../metadata/metadata-baseline.js';
import { defaultLibraryOptions } from './options.js';
import { nativeDateFromUnixNanoseconds, nativeGuid } from '../users/native.js';
import { libraryError, mapRecord } from './records.js';
import { newNativeItemEntity, publishNativeItemLinks } from './native-item-entity.js';
import { updateLiveItemRepository } from './live-item-repository.js';
import { queryPostgresItemPage } from '../database/postgres-item-query.js';
import { quoteIdentifier } from '../database/model.js';
import { ownStorageDirectories } from '../storage/ownership.js';
import { failureProperty } from '../core/operation-failure.js';
import type { DomainStore } from '../database/domain-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQuerySql } from '../database/postgres-item-query-contracts.js';
import type { MetadataRefreshHost } from '../metadata/refresh-host.js';
import type { MetadataRefreshOptions } from '../metadata/refresh-contracts.js';
import type { MetadataPathScope } from '../metadata/loaded-context.js';
import type { MetadataUpdateHost } from '../metadata/update-host.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { ItemCreationService } from './item-creation-service.js';
import type { LibraryConfigurationAdmission } from './library-configuration-service.js';
import type { createMetadataContextLoader, LibraryMetadataContext } from './metadata-context.js';
import type { NativeItemEntity, NativeItemLease } from './native-item-entity-contracts.js';
import { isLinkedChildrenHandle, type PostgresLinkedChildrenStore } from './postgres-linked-children.js';

type Work<Result> = Result | PromiseLike<Result>;
type CollectionMutationHost = Parameters<typeof addCollectionMembers>[0];
type CollectionStore = Pick<DomainStore<PostgresDatabase>, 'run' | 'ensureSerializedWrites' | 'currentOperationCompletion'>;
type CollectionContextLoader = ReturnType<typeof createMetadataContextLoader>;
type CollectionLibrary = CollectionMutationHost['library'] & {
  options?: {
    fileSystem?: StorageFileSystem;
    reversePath?(value: string): string | null | undefined;
    expandPath?(value: string | null): string | null | undefined;
    configuration?: { EnableCaseSensitiveItemIds?: boolean; MetadataCountryCode?: string | null };
  };
};
type CollectionItemCreation = CollectionMutationHost['itemCreation'] & Pick<ItemCreationService, 'createItems' | 'linkedChildren'
  | 'retainedRepositorySnapshot' | 'recordRepositorySnapshot' | 'registerItem'>;
interface CollectionsFolderHost {
  getAggregateFolder(): Work<NativeItemEntity>;
  withCachedChildren<Result>(root: NativeItemEntity, operation: (children: {
    firstContainingPath(path: string): Work<NativeItemEntity | null>;
  }) => Work<Result>): Work<Result>;
  invalidateChildren(root: NativeItemEntity): unknown;
}
interface CollectionMonitor {
  reportFileSystemChangeBeginning?(path: string): unknown;
  reportFileSystemChangeComplete?(path: string, refreshPath: boolean): unknown;
}
interface CollectionLocalization {
  serverCulture?: string;
  text(key: string, context: { culture?: string; namespace?: string }): string | null | undefined;
}
interface CollectionCreateOptions {
  Name?: unknown;
  ParentId?: string | null;
  UserIds?: readonly string[] | null;
  IsLocked?: boolean | null;
  ProviderIds?: NativeItemEntity['ProviderIds'];
  ItemIdList?: readonly unknown[] | null;
}
type CollectionConfigurationAdmission = Pick<LibraryConfigurationAdmission, 'addVirtualFolder' | 'release'>;
interface CollectionPostScanLease {
  create(options: CollectionCreateOptions): Promise<NativeItemEntity>;
  addFromQuery(id: string, query: ItemQuerySql): Promise<unknown>;
  release(): void;
}
interface CollectionPostScanOperation {
  released: boolean;
  pending: number;
  completion: Promise<void>;
}
export interface CollectionServiceOptions {
  store: CollectionStore;
  library: CollectionLibrary;
  itemCreation: CollectionItemCreation;
  loadContext: CollectionContextLoader;
  updates: Pick<MetadataUpdateHost, 'update'>;
  metadata: Pick<MetadataRefreshHost, 'queue'>;
  host: CollectionsFolderHost;
  libraryConfiguration: { admitOperation(): CollectionConfigurationAdmission };
  monitor?: CollectionMonitor;
  programDataPath: string;
  dataPath: string;
  localization?: CollectionLocalization;
  fileSystem?: StorageFileSystem;
  linkedChildren: CollectionMutationHost['linkedChildren'] & Pick<PostgresLinkedChildrenStore, 'load' | 'retain' | 'page'>;
  updateRepository?: CollectionMutationHost['updateRepository'];
  findByPath?: CollectionMutationHost['findByPath'];
  onError?(error: unknown): unknown;
}

const boxSetType = 'MediaBrowser.Controller.Entities.Movies.BoxSet';
const defaultRefresh = () => ({ MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', IsAutomated: true });
function* creationItemIds(ids: Iterable<unknown>) {
  for (const value of ids) {
    try { yield nativeGuid(value); }
    catch (error) {
      if (error == null) throw new TypeError(`Cannot read properties of ${error} (reading 'status')`);
      if (failureProperty(error, 'status') !== 400) throw error;
      throw libraryError(500, 'Invalid collection member identifier.');
    }
  }
}
const inside = (root: string, value: string) => {
  const relative = path.relative(path.toNamespacedPath(root), path.toNamespacedPath(value));
  return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};
const classifiedPathFailure = (error: unknown, codes: readonly unknown[]) => {
  try { return !Array.isArray(failureProperty(error, 'errors')) && codes.includes(failureProperty(error, 'code')); }
  catch { return false; }
};

async function withCollectionCleanup<Result>(operation: () => Result, cleanups: readonly (() => unknown)[]): Promise<Awaited<Result>> {
  const errors: unknown[] = [];
  let result: Awaited<Result> | undefined;
  try { result = await operation(); } catch (error) { errors.push(error); }
  for (const cleanup of cleanups) try { await cleanup(); } catch (error) { errors.push(error); }
  if (errors.length === 1) throw errors[0];
  if (errors.length) {
    const primary = errors[0];
    const diagnostics: Readonly<Record<string, unknown>> | undefined = primary == null ? undefined : Object(primary);
    let message = 'Collection operation cleanup failed.';
    try { if (typeof diagnostics?.message === 'string') message = diagnostics.message; } catch { /* Preserve the original reason. */ }
    const failure: AggregateError & Partial<Record<'code' | 'status' | 'statusCode', unknown>> = new AggregateError(errors, message, { cause: primary });
    for (const name of ['code', 'status', 'statusCode'] as const) {
      try { if (diagnostics && Object.hasOwn(diagnostics, name)) failure[name] = diagnostics[name]; }
      catch { /* Diagnostic access cannot replace the original reason. */ }
    }
    throw failure;
  }
  return result!;
}

/** Collection mutations retain their live entity and the native side-effect
 * order. Queries only select the requested IDs or a single physical root. */
export class CollectionService extends EventEmitter {
  #tail: Promise<unknown> = Promise.resolve();
  #closed = false;
  #postScanOperations = new Map<CollectionPostScanLease, CollectionPostScanOperation>();
  #closing: Promise<void> | undefined;
  declare readonly store: CollectionStore;
  declare readonly library: CollectionLibrary;
  declare readonly itemCreation: CollectionItemCreation;
  declare readonly loadContext: CollectionContextLoader;
  declare readonly updates: CollectionServiceOptions['updates'];
  declare readonly metadata: CollectionServiceOptions['metadata'];
  declare readonly host: CollectionsFolderHost;
  declare readonly libraryConfiguration: CollectionServiceOptions['libraryConfiguration'];
  declare readonly monitor: CollectionMonitor;
  declare readonly localization: CollectionServiceOptions['localization'];
  declare readonly fileSystem: StorageFileSystem | undefined;
  declare readonly linkedChildren: CollectionServiceOptions['linkedChildren'];
  declare readonly onError: NonNullable<CollectionServiceOptions['onError']>;
  declare readonly eventScope: CollectionEventScope;
  declare readonly programDataPath: string;
  declare readonly dataPath: string;
  declare readonly collectionsPath: string;
  declare readonly updateRepository: CollectionMutationHost['updateRepository'];
  declare readonly findByPath: CollectionMutationHost['findByPath'];

  constructor({ store, library, itemCreation, loadContext, updates, metadata, host, libraryConfiguration,
    monitor = {}, programDataPath, dataPath, localization, fileSystem = library?.options!.fileSystem,
    linkedChildren, updateRepository, findByPath, onError = () => {} }: Partial<CollectionServiceOptions> = {}) {
    super();
    if (!store || !library || !itemCreation || typeof loadContext !== 'function' || typeof loadContext.withContext !== 'function' || !updates || !metadata || !host
      || typeof host.withCachedChildren !== 'function'
      || typeof libraryConfiguration?.admitOperation !== 'function'
      || typeof itemCreation.retainItem !== 'function' || typeof itemCreation.withItem !== 'function'
      || !linkedChildren || (['load', 'createFromSession', 'plan', 'recordResolution', 'retain', 'page', 'release', 'flushReleases'] as const)
        .some(name => typeof linkedChildren?.[name] !== 'function')
      || !path.isAbsolute(programDataPath ?? '') || !path.isAbsolute(dataPath ?? '')) {
      throw new TypeError('Collection management requires live persistence, metadata, library configuration and absolute instance paths.');
    }
    Object.assign(this, { store, library, itemCreation, loadContext, updates, metadata, host, libraryConfiguration,
      monitor, localization, fileSystem, linkedChildren, onError });
    this.eventScope = new CollectionEventScope();
    this.programDataPath = path.resolve(programDataPath!);
    this.dataPath = path.resolve(dataPath!);
    this.collectionsPath = path.join(this.dataPath, 'collections');
    this.updateRepository = updateRepository ?? (item => store.ensureSerializedWrites(() =>
      updateLiveItemRepository<NativeItemEntity, MetadataPathScope, LibraryMetadataContext, never[]>(item,
        { loadContext, itemCreation, updates, includeChildren: false, updateReason: ItemUpdateType.MetadataEdit })));
    this.findByPath = findByPath ?? (identity => this.store.run(async db => {
      const stored = this.library.options?.reversePath?.(identity) ?? identity;
      const rows = (await queryPostgresItemPage(db,
        { sortby: ['DateCreated'], sortorder: ['Descending'], limit: 1, enabletotalrecordcount: false },
        { groupByPresentationKey: false, itemIdsPlan: {
          text: `SELECT "Id" FROM ${quoteIdentifier(db.schemaName)}."BaseItems" WHERE "Path" = $1`, values: [nativeTextBytes(stored)]
        } })).rows;
      const item = rows.length ? mapRecord(rows[0]) : null;
      if (item) item.Path = this.library.options?.expandPath?.(item.Path) ?? item.Path;
      return item;
    }, { readOnly: true }));
  }

  #enqueue<Result>(operation: () => Work<Result>, lease?: CollectionPostScanLease) {
    if (this.#closed && (!lease || !this.#postScanOperations.has(lease))) return Promise.reject(libraryError(503, 'Collection management is closing.'));
    const result = this.#tail.then(operation);
    this.#tail = result.catch(() => {});
    return result;
  }

  #enqueueWithConfiguration<Result>(operation: (admission: CollectionConfigurationAdmission) => Work<Result>) {
    if (this.#closed) return Promise.reject(libraryError(503, 'Collection management is closing.'));
    let admission: CollectionConfigurationAdmission;
    try { admission = this.libraryConfiguration.admitOperation(); }
    catch (error) { return Promise.reject(error); }
    return this.#enqueue(() => withCollectionCleanup(() => operation(admission), [() => admission.release()]));
  }

  #stateRoot(filename: string) {
    const stateRoot = [this.programDataPath, this.dataPath].find(root => inside(root, filename));
    if (!path.isAbsolute(filename) || !stateRoot) {
      throw libraryError(501, 'Managed collections must remain inside the isolated instance.');
    }
    return stateRoot;
  }

  #ownStatePath(filename: string) {
    const stateRoot = this.#stateRoot(filename), identities = [stateRoot];
    // Identity prefixes can select unrelated access namespaces. Retain every
    // checked path's actual mount, including missing mkdir ancestors, without
    // turning those paths into new protected mount roots.
    for (let ancestor = filename; path.relative(stateRoot, ancestor) !== ''; ancestor = path.dirname(ancestor)) identities.push(ancestor);
    return ownStorageDirectories(this.fileSystem!, identities, { requiredCapabilities: [], preserveMountRoots: true });
  }

  async #statePath(filename: string, fileSystem = this.fileSystem!) {
    const stateRoot = this.#stateRoot(filename);
    let root: string | undefined;
    try { root = await fileSystem.realpath(stateRoot); }
    catch (error) { if (!classifiedPathFailure(error, ['ENOENT'])) throw error; }
    let ancestor = filename;
    while (true) {
      try {
        const actual = await fileSystem.realpath(ancestor);
        if (!root || !inside(root, actual)) throw libraryError(501, 'Managed collections traverse an external link or junction.');
        return filename;
      } catch (error) {
        if (!classifiedPathFailure(error, ['ENOENT', 'ENOTDIR'])) throw error;
        try {
          await fileSystem.lstat(ancestor);
          throw libraryError(501, 'Managed collections traverse an unresolved link or reparse point.');
        } catch (linkError) { if (!classifiedPathFailure(linkError, ['ENOENT', 'ENOTDIR'])) throw linkError; }
        if (ancestor === stateRoot) return filename;
        ancestor = path.dirname(ancestor);
      }
    }
  }

  async #findFolder() {
    const root = await this.host.getAggregateFolder();
    return this.host.withCachedChildren(root, children => children.firstContainingPath(this.collectionsPath));
  }

  async #collectionsFolder(createIfNeeded: boolean, admission?: CollectionConfigurationAdmission) {
    const existing = await this.#findFolder();
    if (existing || !createIfNeeded) return existing;
    const files = this.#ownStatePath(this.collectionsPath);
    await withCollectionCleanup(async () => {
      await files.fileSystem.mkdir(await this.#statePath(this.collectionsPath, files.fileSystem), { recursive: true });
      await this.#statePath(this.collectionsPath, files.fileSystem);
    }, [() => files.close()]);
    const options = { ...defaultLibraryOptions(), PathInfos: [{ Path: this.collectionsPath }],
      EnableRealtimeMonitor: false, SaveLocalMetadata: true };
    const name = this.localization?.text('Collections', { culture: this.localization.serverCulture }) ?? 'Collections';
    await admission!.addVirtualFolder(name, 'boxsets', options, true);
    this.host.invalidateChildren(await this.host.getAggregateFolder());
    return this.#findFolder();
  }

  getCollectionsFolder(createIfNeeded = false) {
    return createIfNeeded ? this.#enqueueWithConfiguration(admission => this.#collectionsFolder(true, admission))
      : this.#enqueue(() => this.#collectionsFolder(false));
  }

  #queue(item: NativeItemEntity, options: MetadataRefreshOptions) {
    // Admit the refresh immediately, but let the enclosing collection mutation
    // finish before its background worker captures a repository baseline.
    const ready = Promise.all([this.#tail, this.store.currentOperationCompletion()]);
    const id = item.Id;
    const interrupted = new WeakSet<Promise<void>>();
    let retriedSave = false;
    const retry = (error: unknown): Promise<unknown> => {
      if (!(error instanceof MetadataItemChangedError) || error.itemId !== id) throw error;
      let next = this.#tail;
      if (error instanceof CollectionReadInterrupted) {
        // The worker never obtained a snapshot. Admit it once per distinct
        // overlapping edit after that edit has released the live receiver.
        if (interrupted.has(error.completed)) throw error;
        interrupted.add(error.completed);
        next = Promise.all([next, error.completed]);
      } else {
        // A conflict after providers ran may cause observable work on retry.
        if (retriedSave) throw error;
        retriedSave = true;
      }
      return this.metadata.queue(id, options, 0, { ready: next }).catch(retry);
    };
    const queued = this.metadata.queue(id, options, 0, { ready });
    queued?.catch?.(retry).catch(error => { try { this.onError(error); } catch { /* Reporting cannot change a completed mutation. */ } });
  }

  create(options: CollectionCreateOptions = {}) { return this.#enqueueWithConfiguration(admission => this.#create(options, admission)); }

  withCreatedItem<Result>(options: CollectionCreateOptions, consume: (item: NativeItemEntity) => Work<Result>) {
    if (typeof consume !== 'function') throw new TypeError('Collection creation requires an item consumer.');
    return this.#enqueueWithConfiguration(admission => this.#create(options, admission, consume));
  }

  #create(options: CollectionCreateOptions, admission: CollectionConfigurationAdmission): Promise<NativeItemEntity>;
  #create<Result>(options: CollectionCreateOptions, admission: CollectionConfigurationAdmission,
    consume: (item: NativeItemEntity) => Work<Result>): Promise<Result>;
  async #create<Result>(options: CollectionCreateOptions, admission: CollectionConfigurationAdmission,
    consume?: (item: NativeItemEntity) => Work<Result>) {
    const name = options.Name;
    if (typeof name !== 'string') throw libraryError(500, 'A collection name is required.');
    const folderName = name.replace(/["<>|\x00-\x1f:*?\\/]/gu, ' ') + ' [boxset]';
    const parent = await this.#collectionsFolder(true, admission);
    if (!parent) throw libraryError(500, 'Unable to resolve the collections library folder, so the collection cannot be created.');
    const parentOwner = this.itemCreation.retainItem(parent);
    return withCollectionCleanup(async () => {
      const filename = path.join(parent.Path!, folderName);
      // Directory checks, creation and CreateItems' metadata context observe
      // one admitted storage generation. Later member/queue stages commit
      // independently and must capture their own current storage access.
      const files = this.#ownStatePath(filename);
      let itemOwner: NativeItemLease | undefined, monitorBegan = false;
      return withCollectionCleanup(async () => {
        const created = await withCollectionCleanup(async () => {
          const item = await withCollectionCleanup(async () => {
            await this.#statePath(filename, files.fileSystem);
            await this.monitor.reportFileSystemChangeBeginning?.(filename);
            monitorBegan = true;
            await files.fileSystem.mkdir(filename, { recursive: true });
            await this.#statePath(filename, files.fileSystem);
            const info = await files.fileSystem.stat(filename, { bigint: true });
            const item = newNativeItemEntity(boxSetType);
            itemOwner = this.itemCreation.retainItem(item);
            item.Name = name; item.Path = filename; item.IsLocked = options.IsLocked === true;
            item.ProviderIds = options.ProviderIds === undefined ? {} : options.ProviderIds;
            item.DateCreated = nativeDateFromUnixNanoseconds(info.birthtimeNs);
            item.DateModified = nativeDateFromUnixNanoseconds(info.mtimeNs);
            item.ParentId = parent.Id;
            item.Id = nativeGuid(getNewItemId(filename, boxSetType, {
              programDataPath: this.programDataPath,
              enableCaseSensitiveItemIds: this.library.options?.configuration?.EnableCaseSensitiveItemIds
            }));
            const paths = this.loadContext.capturePathScope?.({ fileSystem: files.fileSystem });
            await this.itemCreation.createItems([item], parent, { paths });
            return item;
          }, [() => files.close()]);
          const ids = options.ItemIdList === undefined ? [] : options.ItemIdList;
          if (ids!.length) await this.#add(item.Id, creationItemIds(ids!), false,
            { ...defaultRefresh(), MetadataRefreshMode: 'FullRefresh' });
          else this.#queue(item, defaultRefresh());
          this.emit('CollectionCreated', { Collection: item, Options: options });
          return item;
        }, [() => monitorBegan ? this.monitor.reportFileSystemChangeComplete?.(filename, false) : undefined]);
        // The controller projects after the native monitor completion, while
        // the exact created instance still owns its current live relation.
        return consume ? await consume(created) : created;
      }, [() => itemOwner?.release(), () => this.store.run(session => this.linkedChildren.flushReleases({ session }))]);
    }, [() => parentOwner.release(), () => this.store.run(session => this.linkedChildren.flushReleases({ session }))]);
  }

  #withCollection<Result>(id: string | undefined, action: 'add' | 'remove', operation: (item: NativeItemEntity) => Work<Result>) {
    return this.itemCreation.withItem(nativeGuid(id), async collection => {
      if (collection?.Type !== 'BoxSet') throw libraryError(400, action === 'add'
        ? `No collection exists with the supplied collectionId ${id}` : 'No collection exists with the supplied Id');
      return editCollection(collection, async () => {
        // Scans can register a folder whose members have never been requested.
        // Keep explicitly loaded empty, null and duplicate-bearing relations intact.
        if (!collection.LinkedChildrenLoaded) await this.store.run(async session => {
          const loaded = await this.linkedChildren.load(session, collection.Id);
          if (!collection.LinkedChildrenLoaded) publishNativeItemLinks(collection, loaded);
          else if (isLinkedChildrenHandle(loaded)) await this.linkedChildren.release(loaded, { session });
        });
        return operation(collection);
      });
    });
  }

  add(id: string | undefined, ids: Iterable<unknown>) { return this.#enqueue(() => this.#add(id, ids, true, defaultRefresh())); }

  async #add(id: string | undefined, ids: Iterable<unknown>, fireEvent: boolean, options: MetadataRefreshOptions) {
    return this.#withCollection(id, 'add', collection =>
      addCollectionMembers(this, collection, { ids, fireEvent, refreshOptions: options }));
  }

  queueCollection(item: NativeItemEntity, options: MetadataRefreshOptions) { this.#queue(item, options); }

  admitPostScanOperation(): CollectionPostScanLease {
    if (this.#closed) throw libraryError(503, 'Collection management is closing.');
    const configurationAdmission = this.libraryConfiguration.admitOperation();
    const completion = Promise.withResolvers<void>();
    const entry: CollectionPostScanOperation = { released: false, pending: 0, completion: completion.promise };
    const finish = () => {
      if (!entry.released || entry.pending) return;
      this.#postScanOperations.delete(lease);
      configurationAdmission.release(); completion.resolve();
    };
    const enqueue = <Result>(operation: () => Work<Result>) => {
      if (entry.released) return Promise.reject(libraryError(503, 'Collection post-scan admission is released.'));
      entry.pending++;
      return this.#enqueue(operation, lease).finally(() => { entry.pending--; finish(); });
    };
    const lease: CollectionPostScanLease = Object.freeze({
      create: (options: CollectionCreateOptions) => enqueue(() => this.#create(options, configurationAdmission)),
      addFromQuery: (id: string, query: ItemQuerySql) => enqueue(() => this.#withCollection(id, 'add', collection =>
        addCollectionMembers(this, collection, { query, refreshOptions: defaultRefresh() }))),
      release: () => { entry.released = true; finish(); }
    });
    this.#postScanOperations.set(lease, entry);
    return lease;
  }

  remove(id: string | undefined, ids: Iterable<unknown>) { return this.#enqueue(() => this.#withCollection(id, 'remove', collection =>
    removeCollectionMembers(this, collection, ids, defaultRefresh()))); }

  drainForItem() { return this.#tail; }
  close() {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#closing = (async () => {
      while (this.#postScanOperations.size) await Promise.all([...this.#postScanOperations.values()].map(value => value.completion));
      await this.#tail;
      await this.eventScope.drain();
    })();
    return this.#closing;
  }
}
