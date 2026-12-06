import { EventEmitter } from 'node:events';
import { ItemUpdateType, latestDateLastSaved, saveMetadata, validateMetadataSaves } from './save-manager.js';
import { persistMetadata, persistPeopleCredits, persistImageMetadata, reattachUserData } from './persistence.js';
import { peopleItemTypes } from './item-update.js';
import { PeopleMetadataLifecycleHost } from './people-lifecycle.js';
import { assertVideoRepositoryPath, copyLocalAlternateMetadata, localAlternateVersionIds, loadLocalAlternateContext } from './video-repository.js';
import { invalidateVideoParent } from '../library/video-version-discovery.js';
import { publishNativeImageInfos } from './images.js';
import { assertMetadataBaseline } from './metadata-baseline.js';
import { isNativeItemEntity } from '../library/native-item-entity.js';
import type { NativeItemRow } from '../database/postgres-item-query-contracts.js';
import type { NativeItemEntity } from '../library/native-item-entity.js';
import type { UserDataItem } from '../sessions/user-data-contracts.js';
import type { StorageTimestamp } from '../storage/contracts.js';
import type { MetadataLogger } from './contracts.js';
import type { MetadataExistingImageRow, MetadataImageContext, MetadataImages } from './images.js';
import type { MetadataLoaded } from './loaded-context.js';
import type { MetadataBaseline } from './metadata-baseline.js';
import type { MetadataPersistenceContext, MetadataStore } from './persistence.js';
import type { MetadataSaveItemOptions, MetadataSaveResult, SavedPeople } from './save-item.js';
import type { MetadataSaveLoaded, MetadataSaveMonitor, MetadataSaveOutcome, MetadataSaveRegistry, MetadataSaverContext } from './save-manager.js';

const repositoryAncestors = Symbol('video repository ancestors');
type Awaitable<Value> = Value | PromiseLike<Value>;
export type MetadataEventItem = Pick<NativeItemEntity, 'Id' | 'Name'> & { Type?: string | null; DateLastSaved?: StorageTimestamp | null; ParentId?: string | null }
  & Partial<Pick<NativeItemEntity, 'ProviderIds' | 'Path' | 'IndexNumber'
    | 'ParentIndexNumber' | 'IsVirtualItem' | 'PresentationUniqueKey' | 'SeriesId' | 'SeriesName'
    | 'SeriesPresentationUniqueKey' | 'SeasonId' | 'SeasonName' | 'IndexNumberEnd' | 'ProductionYear' | 'PremiereDate'>>;
type RepositoryEvents = 'ItemAdded' | 'ItemUpdated' | 'ItemRemoved';
export interface MetadataItemEvent { Item: MetadataEventItem; Parent: MetadataEventItem | null; UpdateReason?: number }
type MetadataUpdateEvents = Record<RepositoryEvents, [event: MetadataItemEvent]> & {
  UserDataReattached: [event: { Item: MetadataRepositoryItem; UserData: Awaited<ReturnType<typeof reattachUserData>> }];
};
type LibraryReport = (item: MetadataEventItem, parent: MetadataEventItem | null, updateReason?: number) => void;
const reportMethods = { ItemAdded: 'reportItemAdded', ItemUpdated: 'reportItemUpdated', ItemRemoved: 'reportItemRemoved' } as const;
export interface MetadataUpdateLibrary {
  reportItemAdded?: LibraryReport;
  reportItemUpdated?: LibraryReport;
  reportItemRemoved?: LibraryReport;
  itemCreation?: {
    registerItem(item: MetadataEventItem): unknown;
    recordRepositorySnapshot(item: MetadataEventItem, row: NativeItemRow): unknown;
    getCachedItemById(id: string): NativeItemEntity | null | undefined;
    unregisterItem(id: string): unknown;
    retainedRepositorySnapshot?(item: NativeItemEntity): object | null | undefined;
  };
}
interface MetadataUpdateHostOptions {
  registry?: MetadataSaveRegistry;
  store: MetadataStore;
  images: Pick<MetadataImages, 'updateImages'>;
  library?: MetadataUpdateLibrary;
  monitor?: MetadataSaveMonitor;
  logger?: MetadataLogger;
  now?(): StorageTimestamp;
  reattach?: typeof reattachUserData;
}
type MetadataRepositoryItem = MetadataImageContext['item'] & MetadataSaveLoaded['item'] & MetadataEventItem & Pick<UserDataItem, 'ProviderIds'>;
export type MetadataRepositoryContext = Omit<MetadataImageContext, 'context'> &
  Omit<MetadataSaveLoaded, 'context' | 'item' | 'reloadMetadataContext'> & MetadataBaseline & {
    item: MetadataRepositoryItem;
    context?: MetadataSaverContext;
    snapshot?: NativeItemRow;
    relationships?: Record<string, readonly object[]>;
    preserveCollectionMembers?: boolean;
    versionItemCache?: Map<string, NativeItemEntity>;
    newVersionSnapshots?: readonly NativeItemRow[];
    reloadMetadataContext?(id: string | null): Awaitable<MetadataLoaded | null | undefined>;
    videoVersionDiscovery?: {
      prepare(loaded: MetadataRepositoryContext, options: { baseline: MetadataRepositoryContext; reportRemoved(item: NativeItemEntity, parent?: NativeItemEntity | null): void }):
        Awaitable<readonly NativeItemEntity[] | null | undefined>;
    };
  };
type PersistUpdatedImages<Loaded> = (loaded: Loaded, images: MetadataExistingImageRow[]) => unknown;
export interface MetadataRepositoryUpdateOptions<Loaded extends MetadataRepositoryContext = MetadataLoaded> extends MetadataSaveItemOptions {
  [repositoryAncestors]?: readonly string[];
  persist?(loaded: Loaded, result: MetadataSaveResult<Loaded['item']>, controls: { signal?: AbortSignal; newVersions: readonly NativeItemEntity[] }): unknown;
  persistImages?: PersistUpdatedImages<Loaded>;
  saverOperation?: typeof saveMetadata;
}
interface RunMetadataSaversOptions<Loaded> {
  saverOperation?: typeof saveMetadata;
  persistImages?: PersistUpdatedImages<Loaded>;
  persistenceContext?: Parameters<typeof persistImageMetadata>[1];
}
export function supportsNativePersistence(context: MetadataRepositoryContext): context is MetadataRepositoryContext & MetadataPersistenceContext {
  return isNativeItemEntity(context.item) && 'sortName' in context && typeof context.sortName === 'function';
}
const successfulSaveDateFloor = (saves: readonly MetadataSaveOutcome[]) => {
  let floor: StorageTimestamp | undefined;
  for (const outcome of saves) {
    const value = outcome.error == null ? outcome.result?.dateLastSavedFloor : null;
    if (value != null) floor = latestDateLastSaved(floor, value);
  }
  return floor;
};

export class MetadataUpdateHost extends EventEmitter<MetadataUpdateEvents> {
  declare readonly registry: MetadataUpdateHostOptions['registry'];
  declare readonly store: MetadataStore;
  declare readonly images: MetadataUpdateHostOptions['images'];
  declare readonly library: MetadataUpdateHostOptions['library'];
  declare readonly logger: MetadataLogger;
  declare monitor: MetadataUpdateHostOptions['monitor'];
  declare readonly now: () => StorageTimestamp;
  declare readonly reattach: typeof reattachUserData;

  constructor({ registry, store, images, library, monitor, logger = { error() {} }, now = () => new Date().toISOString(),
    reattach = reattachUserData }: MetadataUpdateHostOptions) {
    super();
    Object.assign(this, { registry, store, images, library, monitor, logger, now, reattach });
  }

  #report(name: RepositoryEvents, event: MetadataItemEvent) {
    try { this.emit(name, event); }
    catch (error) { this.logger.error(error, `Error in ${name} event handler`); }
    try {
      const method = reportMethods[name];
      this.library?.[method]?.(event.Item, event.Parent, event.UpdateReason);
    } catch (error) { this.logger.error(error, `Error forwarding ${name} event`); }
  }

  reportItemAdded(Item: MetadataEventItem, Parent: MetadataEventItem | null = null) { this.#report('ItemAdded', { Item, Parent }); }
  reportItemUpdated(Item: MetadataEventItem, Parent: MetadataEventItem | null = null, UpdateReason: number = ItemUpdateType.None) {
    this.#report('ItemUpdated', { Item, Parent, UpdateReason });
  }
  reportItemRemoved(Item: MetadataEventItem, Parent: MetadataEventItem | null = null) { this.#report('ItemRemoved', { Item, Parent }); }

  async updatePeople(loaded: MetadataLoaded, people: SavedPeople | null | undefined, { signal }: Pick<MetadataSaveItemOptions, 'signal'> = {}) {
    if (!peopleItemTypes.has(loaded.item.Type) || people == null) return;
    const filtered = people.filter(person => person != null);
    // Cancellation is checked by SavePeopleMetadataAsync after credits commit.
    await persistPeopleCredits(this.store, loaded, filtered);
    await new PeopleMetadataLifecycleHost({ store: this.store, loaded, updates: this }).savePeople(filtered, { signal });
    loaded.context.people = await loaded.context.getPeople(loaded.item);
  }

  /** Validate every metadata saver before the owning lifecycle crosses its
   * first side-effect boundary. Callers that split validation from execution
   * must keep the item type, path and saver configuration stable in between. */
  async preflightMetadataSavers(loaded: MetadataSaveLoaded, updateReason: number, ancestors: readonly string[] = []) {
    await validateMetadataSaves(loaded, updateReason, this.registry, ancestors);
  }

  /** Native RunMetadataSavers: run file savers without a request token, then
   * refresh and persist image rows. This deliberately does not save BaseItems
   * or publish ItemUpdated; those are separate repository responsibilities. */
  async runMetadataSavers<Loaded extends MetadataRepositoryContext>(loaded: Loaded, updateReason: number, {
    saverOperation = saveMetadata,
    persistImages,
    persistenceContext = loaded
  }: RunMetadataSaversOptions<Loaded> = {}) {
    const item = loaded.item, images = loaded.context?.images ?? [];
    const savers = this.registry?.discover({ ...loaded, kind: 'saver' }) ?? [];
    const saves = item.IsFileProtocol ? await saverOperation(item, updateReason, savers,
      { ...loaded, now: this.now, logger: this.logger, monitor: this.monitor }) : [];
    await this.images.updateImages(loaded, images, {
      forceUpdate: updateReason >= ItemUpdateType.ImageUpdate,
      persistImages: values => persistImages ? persistImages(loaded, values) : persistImageMetadata(this.store, persistenceContext, values)
    });
    publishNativeImageInfos(item, images);
    this.library?.itemCreation?.registerItem(item);
    return saves;
  }

  async updateRepository<Loaded extends MetadataRepositoryContext>(loaded: Loaded, result: MetadataSaveResult<Loaded['item']>, updateReason: number,
    options: MetadataRepositoryUpdateOptions<Loaded> = {}) {
    if (loaded.preserveCollectionMembers && !this.store?.ensureSerializedWrites) throw new TypeError('Collection metadata requires an authorized writer boundary.');
    if (this.store?.ensureSerializedWrites && (loaded.snapshot || loaded.ownedExtraOwner || loaded.preserveCollectionMembers)) {
      return this.store.ensureSerializedWrites(async db => {
        // Native savers and image updates run before SaveItems observes cancellation.
        // Admit the conflict check on the same writer as those side effects.
        await assertMetadataBaseline(db, loaded);
        return this.#updateRepository(loaded, result, updateReason, options);
      });
    }
    return this.#updateRepository(loaded, result, updateReason, options);
  }

  async #updateRepository<Loaded extends MetadataRepositoryContext>(loaded: Loaded, result: MetadataSaveResult<Loaded['item']>, updateReason: number,
    options: MetadataRepositoryUpdateOptions<Loaded>) {
    const { signal, persist, persistImages, saverOperation = saveMetadata } = options;
    const item = result.Item;
    const context = { ...loaded.context, images: result.Images ?? loaded.context?.images ?? [] };
    const updated = { ...loaded, get globalOptions() { return loaded.globalOptions; }, item, context };
    // ConvertImageToLocal saves each successful conversion/removal with no
    // request token before the outer repository call resumes. Reuse the same
    // committed conflict baseline rather than a stale copied context.
    updated.onImageRemoteChange ??= () => this.update(loaded, { Item: item, Images: context.images }, ItemUpdateType.ImageUpdate,
      { [repositoryAncestors]: options[repositoryAncestors] });
    const ancestors = assertVideoRepositoryPath(item, options[repositoryAncestors]);
    await this.preflightMetadataSavers(updated, updateReason, options[repositoryAncestors]);
    const timestamp: { DateLastSaved?: StorageTimestamp | null } = item;
    timestamp.DateLastSaved = this.now();
    const saves = await this.runMetadataSavers(updated, updateReason, { saverOperation, persistImages, persistenceContext: loaded });
    // The stored timestamp must follow external metadata and image writes, even with no enabled saver.
    timestamp.DateLastSaved = latestDateLastSaved(timestamp.DateLastSaved, this.now(), successfulSaveDateFloor(saves));
    const newVersions = await updated.videoVersionDiscovery?.prepare(updated,
      { baseline: loaded, reportRemoved: (item, parent) => this.reportItemRemoved(item, parent) }) ?? [];
    if (persist) await persist(updated, result, { signal, newVersions });
    else {
      if (!supportsNativePersistence(loaded)) throw new TypeError('Metadata persistence requires the authoritative native item context.');
      await persistMetadata(this.store, loaded, result, { signal, newVersions });
    }
    if (loaded.snapshot) this.library?.itemCreation?.recordRepositorySnapshot(item, loaded.snapshot);
    for (const version of newVersions) {
      if (!updated.versionItemCache) throw new TypeError('New video versions require the loaded entity cache.');
      updated.versionItemCache.set(version.Id.replaceAll('-', '').toLowerCase(), version);
      const snapshot = loaded.newVersionSnapshots?.find(row => row.Id.replaceAll('-', '').toLowerCase() === version.Id.replaceAll('-', '').toLowerCase());
      if (snapshot) this.library?.itemCreation?.recordRepositorySnapshot(version, snapshot);
      this.library?.itemCreation?.registerItem(version);
    }
    invalidateVideoParent(loaded.parent);
    if (item.SourceType == null || item.SourceType === 'Library' || item.SourceType === 0) {
      this.reportItemUpdated(item, loaded.parent, updateReason);
    }
    return { saves, updated, ancestors };
  }

  async update<Loaded extends MetadataRepositoryContext>(loaded: Loaded, result: MetadataSaveResult<Loaded['item']>, updateReason: number,
    options: MetadataRepositoryUpdateOptions<Loaded> = {}): Promise<MetadataSaveOutcome[]> {
    const { signal, reattachUserData: shouldReattach = false } = options;
    const { saves, updated, ancestors } = await this.updateRepository(loaded, result, updateReason, options);
    const item = result.Item, context = updated.context;
    // Native Video.UpdateToRepositoryAsync saves local versions serially after
    // the parent's repository/event boundary but before SaveItem reattachment.
    // Select after that boundary so new/dropped links are observed. Child saves
    // never inherit a parent's persistence closure, reattachment or credits.
    for (const reference of await localAlternateVersionIds(updated)) {
      const child = await loadLocalAlternateContext(updated, reference);
      if (!child) continue;
      try {const childResult = copyLocalAlternateMetadata(updated, child, context.images);
      await this.update(child, childResult, ItemUpdateType.MetadataDownload, {
        // Native RunMetadataSavers has no request token; cancellation reaches
        // the child's repository only after its saver/image effects.
        signal, [repositoryAncestors]: ancestors
      });}finally{await child.dispose();}
    }
    if (shouldReattach) {
      const UserData = await this.reattach(this.store, item, { signal });
      try { this.emit('UserDataReattached', { Item: item, UserData }); }
      catch (error) { this.logger.error(error, 'Error in UserDataReattached event handler'); }
    }
    return saves;
  }
}
