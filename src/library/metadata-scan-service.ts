import { ItemUpdateType } from '../metadata/save-manager.js';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { removeDiacritics } from '../sessions/user-data.js';
import { dateTicks, idKey, libraryError, nonemptyId, sameId } from './records.js';
import { createMetadataChildren } from './metadata-children.js';
import type { MetadataChildrenLibrary } from './metadata-children.js';
import { releaseCachedFolderChildren, setFolderChildren } from './folder-cache.js';
import { failureProperty } from '../core/operation-failure.js';
import type { MetadataLogger } from '../metadata/contracts.js';
import type { MetadataStore } from '../metadata/persistence.js';
import type { MetadataRefreshHost } from '../metadata/refresh-host.js';
import type { MetadataRefreshOptions } from '../metadata/refresh-contracts.js';
import type { StorageTimestamp } from '../storage/contracts.js';
import type { LibraryTaskScheduler, LibraryWorkSequence } from './library-task-scheduler.js';
import type { NativeItemEntity, NativeItemLease } from './native-item-entity-contracts.js';

type Awaitable<Value> = Value | PromiseLike<Value>;
type ScanReference = string | NativeItemEntity;
type Progress = (percentage: number) => unknown;
export interface ScanItem extends NativeItemEntity {
  AlbumArtists?: readonly (string | null)[] | null;
  Artists?: readonly (string | null)[] | null;
  LocationType?: string | null;
}
export interface OwnedScanSequence extends LibraryWorkSequence<ScanItem> { close(): unknown }
interface ScanState {
  item: ScanItem;
  children: { physical(item: ScanItem): Awaitable<OwnedScanSequence>; recursive(item: ScanItem): Awaitable<OwnedScanSequence> };
}
interface MetadataScanLibrary extends MetadataChildrenLibrary {
  store: MetadataStore;
  getArtist(name: string): Awaitable<NativeItemEntity | null | undefined>;
  itemCreation?: NonNullable<MetadataChildrenLibrary['itemCreation']> & { retainItem(item: NativeItemEntity): NativeItemLease };
}
interface MetadataScanServiceOptions {
  library: MetadataScanLibrary;
  metadata: Pick<MetadataRefreshHost, 'refresh' | 'refreshLiveItem' | 'validateRefresh'> & {
    loadContext: Pick<MetadataRefreshHost['loadContext'], 'withContext' | 'linkedChildren'>;
  };
  now?(): StorageTimestamp;
  logger?: MetadataLogger;
  scheduler: Pick<LibraryTaskScheduler<ScanItem>, 'enqueue'>;
  stateLoader?(reference: ScanReference): Awaitable<ScanState & { close(): unknown }>;
}
interface ScanReceipt {
  attemptedCount: number;
  updatedCount: number;
  providerFailures: number;
  errors: { itemId: string; type: string; name?: string | null; code?: unknown; message?: unknown; reason: unknown }[];
  cancelled: boolean;
}
export interface ScanControls { recursive?: boolean; reportProgress?: Progress }

const dayTicks = 864000000000n;

export function metadataScanOptions(options: MetadataRefreshOptions = {}) {
  return { MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', IsAutomated: true, ReplaceAllMetadata: false,
    ReplaceAllImages: false, ForceSave: false, RemoveOldMetadata: false, ...options,
    RefreshPaths: [...(options.RefreshPaths ?? [])] };
}

const refreshItem = (item: ScanItem, options: MetadataRefreshOptions) => !options.RefreshPaths?.length
  || options.RefreshPaths.some(path => ordinalIgnoreCaseEquals(path, item.Path ?? ''));
const copyRefreshOptions = (options: MetadataRefreshOptions) => ({ ...options, RefreshPaths: options.RefreshPaths?.length ? [...options.RefreshPaths] : undefined });
const metadataContainer = (item: ScanItem) => ['Series', 'MusicAlbum'].includes(String(item?.Type ?? '').split('.').at(-1) ?? '');
const receipt = (): ScanReceipt => ({ attemptedCount: 0, updatedCount: 0, providerFailures: 0, errors: [], cancelled: false });

async function withRelease<Value>(operation: () => Awaitable<Value>, cleanups: Iterable<() => unknown>, message: string) {
  const failures = [];
  let result: Value | undefined;
  try { result = await operation(); } catch (error) { failures.push(error); }
  for (const cleanup of cleanups) try { await cleanup(); } catch (error) { failures.push(error); }
  if (failures.length === 1) throw failures[0];
  if (failures.length) {
    const primary = failures[0], failure = new AggregateError(failures, String(failureProperty(primary, 'message') ?? message), { cause: primary });
    for (const key of ['code', 'status', 'statusCode']) if (primary != null && key in Object(primary)) {
      Object.assign(failure, { [key]: failureProperty(primary, key) });
    }
    throw failure;
  }
  return result;
}

export class LibraryMetadataScanService {
  declare readonly library: MetadataScanLibrary;
  declare readonly metadata: MetadataScanServiceOptions['metadata'];
  declare readonly now: () => StorageTimestamp;
  declare readonly logger: MetadataLogger;
  declare readonly scheduler: MetadataScanServiceOptions['scheduler'];
  declare readonly stateLoader: MetadataScanServiceOptions['stateLoader'];
  constructor({ library, metadata, now = () => new Date().toISOString(), logger = { error() {} },
    scheduler, stateLoader }: MetadataScanServiceOptions) {
    if (!library?.store || !metadata?.refreshLiveItem || !metadata?.validateRefresh) {
      throw new TypeError('Library metadata traversal requires authoritative library state and a refresh host.');
    }
    if (!scheduler || typeof scheduler.enqueue !== 'function') throw new TypeError('Library metadata traversal requires the shared library scheduler.');
    Object.assign(this, { library, metadata, now, logger, scheduler, stateLoader });
  }

  validateRefresh(item: Parameters<MetadataRefreshHost['validateRefresh']>[0], options?: MetadataRefreshOptions) {
    this.metadata.validateRefresh(item, metadataScanOptions(options));
  }

  refreshItem(reference: Parameters<MetadataRefreshHost['refresh']>[0], options: MetadataRefreshOptions = {}) {
    return this.metadata.refresh(reference, metadataScanOptions(options));
  }

  refreshLiveItem(item: ScanItem, options: MetadataRefreshOptions = {}) { return this.metadata.refreshLiveItem(item, metadataScanOptions(options)); }

  async #withState<Result>(reference: ScanReference, operation: (loaded: ScanState) => Awaitable<Result>) {
    if (this.stateLoader) {
      const loaded = await this.stateLoader(reference);
      return withRelease(() => operation(loaded), [() => loaded.close()], 'Metadata state and cleanup failed.');
    }
    const referenceId = typeof reference === 'string' ? reference : reference.Id;
    return this.metadata.loadContext.withContext(referenceId, { includeChildren: false,
      ...(typeof reference === 'string' ? {} : { draft: reference }) }, loaded => operation({
      item: loaded.item,
      children: createMetadataChildren({ store: this.library.store, library: this.library,
        linkedChildren: this.metadata.loadContext.linkedChildren,
        configuration: loaded.globalOptions, libraryOptions: loaded.libraryOptions })
    }));
  }

  async refreshChildren(reference: ScanReference, options: MetadataRefreshOptions = {}, {
    recursive = true, reportProgress = () => {}
  }: ScanControls = {}) {
    options = metadataScanOptions(options);
    const result = receipt();
    await this.#withState(reference, async loaded => {
      if (!loaded.item.IsFolder) throw libraryError(400, 'Metadata child traversal requires a folder.');
      const children = await loaded.children.physical(loaded.item);
      await withRelease(() => this.#runChildren(children, options, recursive, result,
        new Set([idKey(loaded.item.Id)]), reportProgress, child => !sameId(child.Id, loaded.item.Id)),
      [() => children.close()], 'Metadata child traversal and cleanup failed.');
    });
    result.cancelled = options.signal?.aborted === true;
    return Object.freeze({ ...result, errors: Object.freeze(result.errors) });
  }

  async refreshAccessibleChildren(children: OwnedScanSequence, options: MetadataRefreshOptions = {}, {
    recursive = true, reportProgress = () => {}
  }: ScanControls = {}) {
    if (!children || typeof children.pages !== 'function' || typeof children.close !== 'function') {
      throw new TypeError('Metadata child traversal requires an owned accessible child sequence.');
    }
    options = metadataScanOptions(options);
    const result = receipt();
    await withRelease(() => this.#runChildren(children, options, recursive, result, new Set(), reportProgress),
      [() => children.close()], 'Accessible metadata traversal and cleanup failed.');
    result.cancelled = options.signal?.aborted === true;
    return Object.freeze({ ...result, errors: Object.freeze(result.errors) });
  }

  async refreshContainer(reference: ScanReference, options: MetadataRefreshOptions = {}, { reportProgress = () => {} }: ScanControls = {}) {
    options = metadataScanOptions(options);
    const result = receipt();
    await this.#withState(reference, async loaded => {
      if (!metadataContainer(loaded.item)) throw libraryError(400, 'Metadata container traversal requires a supported container.');
      await this.#child(loaded.item, options, true, result, new Set([idKey(loaded.item.Id)]), reportProgress);
    });
    result.cancelled = options.signal?.aborted === true;
    return Object.freeze({ ...result, errors: Object.freeze(result.errors) });
  }

  async #refresh(item: ScanItem, options: MetadataRefreshOptions, receipt: ScanReceipt) {
    options.signal?.throwIfAborted();
    receipt.attemptedCount++;
    const result = await this.metadata.refreshLiveItem(item, options);
    receipt.updatedCount += Number(result?.changed === true);
    receipt.providerFailures += result?.Failures ?? 0;
    return result?.UpdateType ?? ItemUpdateType.None;
  }

  #report(error: unknown) {
    try { void Promise.resolve(this.logger.error(error, 'Error while performing a library operation')).catch(() => {}); }
    catch { /* Logging cannot interrupt the native per-child continuation. */ }
  }

  #progress(reportProgress: Progress, value: number) {
    try { reportProgress(value); }
    catch { /* A progress observer cannot replace the refresh result. */ }
  }

  async #children(parent: ScanItem, options: MetadataRefreshOptions, recursive: boolean, receipt: ScanReceipt, ancestors: ReadonlySet<string>,
    reportProgress: Progress = () => {}) {
    await this.#withState(parent, async ({ children: factory, item }) => {
      const children = await factory.physical(item);
      await withRelease(() => this.#runChildren(children, options, recursive, receipt, ancestors, reportProgress,
        child => !sameId(child.Id, parent.Id) && !ancestors.has(idKey(child.Id))),
      [() => children.close()], 'Recursive metadata traversal and cleanup failed.');
    });
  }

  async #runChildren(children: OwnedScanSequence, options: MetadataRefreshOptions, recursive: boolean, receipt: ScanReceipt,
    ancestors: ReadonlySet<string>, reportProgress: Progress, predicate: (child: ScanItem) => boolean = () => true) {
    await this.scheduler.enqueue(children, (child, progress) => {
      const branch = new Set(ancestors);
      if (nonemptyId(child.ParentId)) branch.add(idKey(child.ParentId));
      return this.#child(child, options, recursive && child.IsFolder, receipt, branch, progress);
    }, { signal: options.signal, reportProgress: value => this.#progress(reportProgress, value), predicate,
      onError: (error, child) => {
        if (!child) return;
        receipt.errors.push(Object.freeze({ itemId: child.Id, type: child.Type, name: child.Name,
          code: failureProperty(error, 'code'), message: failureProperty(error, 'message'), reason: error }));
        this.#report(error);
      } });
  }

  async #child(child: ScanItem, options: MetadataRefreshOptions, recursive: boolean | undefined, receipt: ScanReceipt,
    ancestors: ReadonlySet<string>, reportProgress: Progress = () => {}) {
    if (child.Type === 'Series') {
      await this.#refresh(child, options, receipt);
      setFolderChildren(child, null);
      await withRelease(async () => {
        await this.#withState(child, async ({ children: factory, item }) => {
          const children = await factory.recursive(item);
          await withRelease(async () => {
            const total = Number(await children.count());
            let completed = 0;
            for await (const page of children.pages()) for (const entry of page) if (entry.Type === 'Season') {
              options.signal?.throwIfAborted();
              if (refreshItem(entry, options)) await this.#refresh(entry, options, receipt);
              this.#progress(reportProgress, ++completed / total * 100);
            }
            for await (const page of children.pages()) for (const entry of page) if (entry.Type !== 'Season') {
              options.signal?.throwIfAborted();
              const missing = entry.Type === 'Episode' && entry.LocationType === 'Virtual';
              const skip = options.MetadataRefreshMode !== 'FullRefresh' && !options.ReplaceAllMetadata && missing && entry.PremiereDate != null
                && dateTicks(this.now()) - dateTicks(entry.PremiereDate) > 30n * dayTicks;
              if (!skip && refreshItem(entry, options)) await this.#refresh(entry, options, receipt);
              this.#progress(reportProgress, ++completed / total * 100);
            }
            await this.#refresh(item, copyRefreshOptions(options), receipt);
          }, [() => children.close()], 'Series metadata traversal and cleanup failed.');
        });
      }, [() => releaseCachedFolderChildren(child)], 'Series metadata cache release failed.');
    } else if (child.Type === 'MusicAlbum') {
      await withRelease(async () => {
        await this.#withState(child, async ({ children: factory, item }) => {
          const children = await factory.recursive(item);
          await withRelease(async () => {
            const total = Number(await children.count());
            let updateType = ItemUpdateType.None, completed = 0;
            for await (const page of children.pages()) for (const entry of page) {
              options.signal?.throwIfAborted();
              updateType |= await this.#refresh(entry, options, receipt);
              this.#progress(reportProgress, ++completed / total * 95);
            }
            const parentOptions = updateType > ItemUpdateType.None ? { ...copyRefreshOptions(options), MetadataRefreshMode: 'FullRefresh' } : options;
            await this.#refresh(item, parentOptions, receipt);
            if (!options.IsAutomated) await this.#withState(item, async ({ item: current }) => {
              const seen = new Set();
              for (const name of [...(current.AlbumArtists ?? []), ...(current.Artists ?? [])]) {
                const key = ordinalIgnoreCaseKey(removeDiacritics(name ?? ''));
                if (seen.has(key)) continue;
                seen.add(key);
                if (name == null || name === '') continue;
                const artist = await this.library.getArtist(name);
                if (!artist) continue;
                const creation = this.library.itemCreation;
                if (creation == null) throw new TypeError(`Cannot read properties of ${creation} (reading 'retainItem')`);
                const owner = creation.retainItem(artist);
                await withRelease(async () => { if (!nonemptyId(artist.ParentId)) await this.#refresh(artist, options, receipt); },
                  [() => owner.release(), () => {
                    const links = this.metadata.loadContext.linkedChildren;
                    if (links == null) throw new TypeError(`Cannot read properties of ${links} (reading 'flushReleases')`);
                    return links.flushReleases();
                  }],
                  'Album artist refresh and cleanup failed.');
              }
            });
          }, [() => children.close()], 'Album metadata traversal and cleanup failed.');
        });
      }, [() => releaseCachedFolderChildren(child)], 'Album metadata cache release failed.');
    } else {
      if (refreshItem(child, options)) await this.#refresh(child, options, receipt);
      if (recursive) {
        const branch = new Set(ancestors).add(idKey(child.Id));
        setFolderChildren(child, null);
        await withRelease(() => this.#children(child, options, true, receipt, branch, reportProgress),
          [() => releaseCachedFolderChildren(child)], 'Folder metadata cache release failed.');
      }
    }
  }
}
