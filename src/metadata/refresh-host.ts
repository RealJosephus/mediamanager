import {cloneNativeItemValue} from '../library/native-item-value.js';
import { ItemUpdateType, isSaverEnabled, validateMetadataSaves } from './save-manager.js';
import { saveMetadataItem, type SavedPeople } from './save-item.js';
import { mergeMetadata, mergeValidProviderIds } from './merge.js';
import { newNativeItemEntity, acquireNativeItemLinkOwner } from '../library/native-item-entity.js';
import { MetadataUpdateHost } from './update-host.js';
import { isValidProviderId, trySetProviderId } from './provider-ids.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { MetadataImages } from './images.js';
import { scanLocalImages, type HostedLocalImageProvider } from './local-images.js';
import { ExternalDataManager } from '../library/external-data.js';
import { createPresentationUniqueKey } from '../library/presentation-key.js';
import { beforeSaveTvMetadata } from './tv-before-save.js';
import { beforeSaveBoxSetMetadata } from './boxset-before-save.js';
import { requiresMetadataChildren, updateMetadataFromChildren } from './children-metadata.js';
import { onMetadataChanged } from './metadata-changed.js';
import { beforeMetadataRefresh, afterMetadataRefresh } from './before-refresh.js';
import { beforeEpisodeMetadataRefresh } from './episode-before-refresh.js';
import { beforeSaveFileMetadata, updateFileMetadataForSave } from './file-before-save.js';
import { dateTicks } from '../library/records.js';
import { parseLosslessJson } from '../core/json.js';
import { beforeSeriesMetadataRefresh, afterSeriesMetadataRefresh } from './series-lifecycle.js';
import { SeriesMetadataLifecycleHost } from './series-lifecycle-host.js';
import { afterAlbumMetadataRefresh } from './album-after-refresh.js';
import { itemRequiresJson } from '../library/item-data.js';
import { isDeepStrictEqual } from 'node:util';
import { addAbortListener } from 'node:events';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EMPTY_ID, VIDEO_TYPES, nonemptyId, sameId } from '../library/records.js';
import { ownedTitleFields, prepareOwnedItemRefresh } from './owned-item-refresh.js';
import { OwnedItemMetadataLifecycleHost } from './owned-item-lifecycle.js';
import { persistImageMetadata } from './persistence.js';
import { assertMetadataBaseline } from './metadata-baseline.js';
import { supportsOwnedItems } from '../library/owned-items.js';
import { refreshCollectionFolderLocations } from '../library/top-level-folder-validation.js';
import type { RootFolderFileData } from '../library/root-folder-file-data.js';
import type { MetadataImageAssetOptions } from './image-assets.js';
import { validateCollectionLocations } from './internal-folder-refresh.js';
import { isNativeItemEntity } from '../library/native-item-entity.js';
import { failureProperty } from '../core/operation-failure.js';
import type { NativeItemEntity, NativeItemLease, NativeProviderIds } from '../library/native-item-entity-contracts.js';
import type { LibraryOptions } from '../library/options.js';
import type { PostgresLinkedChildrenStore } from '../library/postgres-linked-children.js';
import type { StorageTimestamp } from '../storage/contracts.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { MetadataLogger } from './contracts.js';
import type { MetadataImageRow } from './images.js';
import type { MetadataLoaded, MetadataLoadOptions } from './loaded-context.js';
import type { MetadataMergeResult } from './merge.js';
import type { OwnedMetadataContext, OwnedRefreshContext } from './owned-item-lifecycle.js';
import type { MetadataStore } from './persistence.js';
import type { MetadataRefreshOptions, MetadataSearchSelection } from './refresh-contracts.js';
import type { MetadataRegistry } from './registry.js';
import type { MetadataSaveOutcome, MetadataSaver } from './save-manager.js';
import type { LoadedSeriesMetadata, SeriesContextLoader } from './series-lifecycle-host.js';
import type { SeriesItemSequence } from './series-lifecycle.js';
import type { MetadataUpdateLibrary } from './update-host.js';

type Awaitable<Value> = Value | PromiseLike<Value>;
export type RefreshReference = string | { Id: string };
type SeriesParent = NonNullable<MetadataLoaded['series']>;
export interface RefreshItem extends NativeItemEntity {
  DateLastRefreshed?: string | null;
  IsLocked?: boolean;
  DateModified?: string | null;
  OfficialRating?: string | null;
  LockedFields?: readonly (string | number)[] | null;
  AlbumArtists?: readonly (string | null)[] | null;
  Artists?: readonly (string | null)[] | null;
}
export interface MetadataLookup extends Record<string, unknown> {
  ProviderIds?: NativeProviderIds | null;
  SeriesProviderIds?: Record<string, unknown> | null;
  SeriesDisplayOrder?: string | null;
  Name?: string | null;
  Year?: number | null;
  MetadataLanguage?: string | null;
  IsAutomated?: boolean;
}
type RefreshContext = MetadataLoaded['context'] & { images: MetadataImageRow[]; signal?: AbortSignal; imageAssets?: MetadataLoaded['imageAssets'] };
type RefreshProviderResult = MetadataMergeResult & Parameters<MetadataImages['importLocalResult']>[1] & {
  ResultLanguage?: string | null;
} & ({ HasMetadata: true; Item: RefreshItem } | { HasMetadata?: false; Item?: RefreshItem | null });
type ImageRefreshProvider = Parameters<MetadataImages['refreshProviders']>[2][number];
export interface RefreshProvider extends MetadataSaver, ImageRefreshProvider {
  hasChanged?(item: RefreshItem, context: RefreshContext): unknown;
  getMetadata?(itemOrLookup: RefreshItem | MetadataLookup, context: Partial<RefreshContext>): Awaitable<RefreshProviderResult>;
  fetch?(item: RefreshItem, context: RefreshContext): Awaitable<number | { UpdateType?: number } | null | undefined>;
  applySideEffects?(result: RefreshProviderResult, services: { userData?: object }): unknown;
}
type MetadataRefreshRegistry = Pick<MetadataRegistry<RefreshProvider>, 'discover'>;
type RefreshLoadBase = OwnedMetadataContext & LoadedSeriesMetadata;
export interface RefreshedTvContext {
  series?: SeriesParent | null;
  season?: NativeItemEntity | null;
  lookup: MetadataLookup;
}
export type MetadataRefreshLoaded = RefreshLoadBase & {
  item: RefreshItem;
  context: RefreshContext;
  imageAssets: MetadataLoaded['imageAssets'] & Parameters<typeof scanLocalImages>[0]['imageAssets'] & MetadataImageAssetOptions;
  reversePath: NonNullable<MetadataLoaded['reversePath']>;
  linkedChildren?: PostgresLinkedChildrenStore;
  dataPath?: string | null;
  parents: NativeItemEntity[];
  libraryOptions: NonNullable<RefreshLoadBase['libraryOptions']> &
    Pick<LibraryOptions, 'EnableTrickplayImageExtraction' | 'SaveTrickplayWithMedia'> & {
    AutomaticRefreshIntervalDays?: number | null;
    EnableEmbeddedEpisodeInfos?: boolean;
    ExtractTrickplayImagesDuringLibraryScan?: boolean;
    PreferredMetadataLanguage?: string | null;
    MetadataCountryCode?: string | null;
  };
  globalOptions: NonNullable<RefreshLoadBase['globalOptions']> & {
    MetadataCountryCode?: string | null;
    TrickplayOptions?: { ScanBehavior?: string | number | null } | null;
  };
  metadataConfiguration?: Parameters<typeof beforeSaveFileMetadata>[1]['metadataConfiguration'];
  fileSystemMetadata?: Parameters<typeof beforeSaveFileMetadata>[1]['fileSystemMetadata'];
  lookup: MetadataLookup;
  lookupFor(item: NativeItemEntity): MetadataLookup;
  refreshTvContext(item: NativeItemEntity): RefreshedTvContext;
  refreshPreferredMetadata?(item: NativeItemEntity, options?: { parents?: readonly NativeItemEntity[] }): unknown;
  refreshMetadataPathContext?(): Awaitable<{ accessPath?: string | null; imageAssets: MetadataRefreshLoaded['imageAssets'] }>;
  rootFolderResolveArgs?(setLocations: boolean): ReturnType<RootFolderFileData['resolveArgs']>;
  physicalFolders?(enableCache: boolean): Awaitable<readonly NativeItemEntity[]>;
  previewOwnedPartContexts?(): Awaitable<readonly MetadataLoaded[]>;
  metadataChildren?(item: NativeItemEntity): Awaitable<SeriesItemSequence>;
  boxSetLibraryFolderIds(item: NativeItemEntity): Awaitable<readonly string[]>;
  requiresRefresh?(): Awaitable<boolean>;
};
type RefreshLoadReference = Parameters<SeriesContextLoader>[0];
export interface MetadataRefreshLoader extends SeriesContextLoader {
  (id: RefreshLoadReference, options?: MetadataLoadOptions): Awaitable<MetadataRefreshLoaded>;
  withContext<Result>(id: RefreshLoadReference, options: MetadataLoadOptions,
    operation: (loaded: MetadataRefreshLoaded) => Awaitable<Result>): Awaitable<Result>;
  library: SeriesContextLoader['library'] & MetadataUpdateLibrary & {
    itemCreation?: NonNullable<MetadataUpdateLibrary['itemCreation']> & {
      getItemById(id: string): Awaitable<NativeItemEntity | null | undefined>;
    };
  };
  withScope?<Result>(operation: () => Result): Promise<Awaited<Result>>;
}
interface RefreshProbe {
  externalData?: ExternalDataManager;
  supportsMetadata(item: { Type: string }): boolean;
  readMediaInfo(loaded: MetadataRefreshLoaded): Awaitable<{ ParentIndexNumber?: number | null; IndexNumber?: number | null; ShowName?: string | null }>;
  hasChanged(loaded: MetadataRefreshLoaded, options: { signal?: AbortSignal }): Awaitable<boolean>;
  refreshMetadata(loaded: MetadataRefreshLoaded, options: MetadataRefreshOptions,
    controls: { externalDataInvalidated: boolean; onCommitted(report: () => void): void }): Awaitable<{ UpdateType?: number; changed?: boolean }>;
}
type RefreshTrickplay = {
  refresh(item: RefreshItem, options: { replace?: boolean; libraryOptions: MetadataRefreshLoaded['libraryOptions']; signal?: AbortSignal }): Promise<unknown>;
};
type SeriesHost = Pick<SeriesMetadataLifecycleHost, 'load' | 'update' | 'remove' | 'createSeason' | 'logger'>;
interface MetadataRefreshHostOptions<Loader extends MetadataRefreshLoader = MetadataRefreshLoader,
  Registry extends MetadataRefreshRegistry = MetadataRefreshRegistry> {
  registry: Registry;
  loadContext: Loader;
  linkedChildren?: PostgresLinkedChildrenStore;
  store: MetadataStore;
  vfs?: VirtualFileSystem;
  userData?: object;
  images?: MetadataImages;
  localImages?: () => readonly HostedLocalImageProvider[];
  probe?: RefreshProbe;
  updates?: MetadataUpdateHost;
  externalData?: ExternalDataManager;
  seriesLifecycle?: SeriesHost;
  trickplay?: RefreshTrickplay;
  supportedItemTypes?: readonly string[];
  logger?: MetadataLogger;
  now?(): StorageTimestamp;
}
export interface MetadataRefreshResult {
  changed: boolean;
  UpdateType: number;
  Failures: number;
  ErrorMessage?: unknown;
  Saves?: MetadataSaveOutcome[];
  Item?: NativeItemEntity;
}
interface RefreshQueueEntry {
  reference: RefreshReference;
  options: InternalRefreshOptions;
  priority: number;
  ready?: PromiseLike<unknown>;
  resolve(result: unknown): void;
  reject(error: unknown): void;
}
interface RefreshOwnership {
  reportProbeCommit: (() => void) | null;
  contexts: Set<MetadataLoaded>;
  temporaryItems: Map<NativeItemEntity, NativeItemLease>;
}
interface DrainScope { active: boolean; completion: Promise<void> }
const modes: Readonly<Record<string, number | undefined>> & { Default: 2 } = { None: 0, ValidationOnly: 1, Default: 2, FullRefresh: 3 };
const supported = ['AggregateFolder', 'UserRootFolder', 'CollectionFolder', 'PlaylistsFolder', 'Folder', 'Channel', 'Movie', 'Video', 'MusicVideo', 'Trailer', 'Series', 'Season', 'Episode', 'BoxSet', 'Playlist', 'Person', 'MusicAlbum', 'MusicArtist', 'UserView', 'Genre', 'MusicGenre', 'Studio', 'Year', 'Book', 'Photo', 'PhotoAlbum', 'LiveTvChannel'];
const validId = isValidProviderId;
const languageMatches = (actual: string | null | undefined, preferred: string | null | undefined) =>
  !actual || !preferred || actual.split('-')[0].toLowerCase() === preferred.split('-')[0].toLowerCase();
const ownerMetadataRefresh = Symbol('owner metadata refresh');
const ownedRefreshAncestors = Symbol('owned refresh ancestors');
const liveSeriesParent = Symbol('live series parent');
const liveMetadataItem = Symbol('live metadata item');
const identifiedSearch = Symbol('apply remote search result');
export type InternalRefreshOptions = MetadataRefreshOptions & {
  [ownerMetadataRefresh]?: OwnedRefreshContext & { ownerId: string; ownerItem?: NativeItemEntity };
  [ownedRefreshAncestors]?: readonly string[];
  [liveSeriesParent]?: SeriesParent;
  [liveMetadataItem]?: NativeItemEntity;
  [identifiedSearch]?: true | (() => Promise<void>);
  [validateCollectionLocations]?: boolean;
};
const snapshotFields = (snapshot: MetadataLoaded['snapshot']): Record<string, unknown> => {
  const data = itemRequiresJson(snapshot)
    ? typeof snapshot?.Data === 'string' ? parseLosslessJson(snapshot.Data) : snapshot?.Data : {};
  const fields: Record<string, unknown> = Object(data);
  return { ...fields, ...snapshot };
};

async function releaseRefreshResources(operations: Iterable<() => unknown>, priorErrors: readonly unknown[] = []) {
  const errors = [...priorErrors];
  for (const operation of operations) {
    try { await operation(); } catch (error) { errors.push(error); }
  }
  if (errors.length === priorErrors.length) return;
  if (errors.length === 1) throw errors[0];
  const primary = errors[0];
  const message = failureProperty(primary, 'message') ?? 'Metadata refresh and resource release failed.';
  throw Object.assign(new AggregateError(errors, String(message), { cause: primary }),
    Object.fromEntries(['code', 'status', 'statusCode'].filter(key => failureProperty(primary, key) !== undefined)
      .map(key => [key, failureProperty(primary, key)])));
}

function applySearchResult(lookup: MetadataLookup, itemType: string, result: MetadataSearchSelection) {
  lookup.ProviderIds = {};
  if (itemType === 'Episode' || itemType === 'Season') {
    lookup.SeriesProviderIds = {};
    for (const [name, value] of Object.entries(result.ProviderIds ?? {})) {
      if (!validId(name, value)) continue;
      const key = Object.keys(lookup.SeriesProviderIds).find(key => ordinalIgnoreCaseEquals(key, name)) ?? name;
      Object.defineProperty(lookup.SeriesProviderIds, key, { value, enumerable: true, writable: true, configurable: true });
    }
  } else {
    for (const [name, value] of Object.entries(result.ProviderIds ?? {})) trySetProviderId(lookup, name, value);
    lookup.Name = result.Name ?? null;
    lookup.Year = result.ProductionYear ?? null;
  }
}

function setIdentifiedProviderIds(item: NativeItemEntity, providerIds: MetadataSearchSelection['ProviderIds']) {
  item.ProviderIds = {};
  for (const [name, value] of Object.entries(providerIds ?? {})) trySetProviderId(item, name, value);
}

function applyLiveSeriesParent(loaded: MetadataRefreshLoaded, series?: SeriesParent) {
  if (!series) return loaded;
  if (loaded.item.Type !== 'Season' || series.Type !== 'Series' || !sameId(loaded.item.ParentId, series.Id)) {
    throw Object.assign(new Error('A nested season refresh requires its live Series parent.'), { code: 'metadata-conflict', status: 409 });
  }
  const parents = loaded.parents.map(parent => sameId(parent.Id, series.Id) ? series : parent);
  if (!parents.some(parent => sameId(parent.Id, series.Id))) parents.unshift(series);
  loaded.parents = parents;
  loaded.parent = series;
  loaded.series = series;
  const resolveSeries = loaded.resolveSeries;
  loaded.resolveSeries = value => value.Type === 'Series' && sameId(value.Id, series.Id)
    || ['Season', 'Episode'].includes(value.Type) && (sameId(value.ParentId, series.Id) || sameId(value.SeriesId, series.Id))
    ? series : resolveSeries?.(value);
  const lookupFor = loaded.lookupFor;
  loaded.lookupFor = value => {
    const lookup = lookupFor(value);
    lookup.SeriesProviderIds = cloneNativeItemValue(series.ProviderIds ?? {});
    lookup.SeriesDisplayOrder = series.DisplayOrder;
    return lookup;
  };
  loaded.item.SeriesProviderIds = series.ProviderIds ?? {};
  loaded.item.SeriesDisplayOrder = series.DisplayOrder;
  loaded.refreshPreferredMetadata?.(loaded.item, { parents: loaded.parents });
  loaded.lookup = loaded.lookupFor(loaded.item);
  const refreshTvContext = loaded.refreshTvContext;
  loaded.refreshTvContext = value => {
    const refreshed = refreshTvContext(value);
    refreshed.series = series;
    refreshed.lookup.SeriesProviderIds = cloneNativeItemValue(series.ProviderIds ?? {});
    refreshed.lookup.SeriesDisplayOrder = series.DisplayOrder;
    value.SeriesProviderIds = series.ProviderIds ?? {};
    value.SeriesDisplayOrder = series.DisplayOrder;
    return refreshed;
  };
  return loaded;
}

export class MetadataRefreshHost<Loader extends MetadataRefreshLoader = MetadataRefreshLoader,
  Registry extends MetadataRefreshRegistry = MetadataRefreshRegistry> {
  #active = new Map<string, Promise<MetadataRefreshResult>>();
  #ownedWaits = new Map<string, Map<string, number>>();
  #queue: RefreshQueueEntry[] = [];
  #processing: Promise<unknown> | undefined;
  #lifetime = new AbortController();
  #shutdownDrain = new AsyncLocalStorage<DrainScope | undefined>();
  #drainingOperations = new Set<DrainScope>();
  declare readonly registry: Registry;
  declare readonly loadContext: Loader;
  declare readonly linkedChildren: PostgresLinkedChildrenStore | undefined;
  declare readonly store: MetadataStore;
  declare readonly vfs: MetadataRefreshHostOptions['vfs'];
  declare readonly userData: MetadataRefreshHostOptions['userData'];
  declare readonly images: MetadataImages;
  declare readonly localImages: () => readonly HostedLocalImageProvider[];
  declare readonly probe: MetadataRefreshHostOptions['probe'];
  declare readonly updates: MetadataUpdateHost;
  declare readonly externalData: ExternalDataManager;
  declare readonly seriesLifecycle: SeriesHost;
  declare readonly trickplay: RefreshTrickplay | undefined;
  declare readonly supportedItemTypes: readonly string[];
  declare readonly logger: MetadataLogger;
  declare readonly now: () => StorageTimestamp;
  declare readonly ownedLifecycle: OwnedItemMetadataLifecycleHost;
  declare queuedRefresh?: (reference: RefreshReference, options: MetadataRefreshOptions) => unknown;
  declare runQueuedBatch?: (operation: () => Promise<void>, options: { signal: AbortSignal }) => unknown;

  constructor({ registry, loadContext, linkedChildren, store, vfs, userData, images, localImages = () => [], probe, updates, externalData, seriesLifecycle, trickplay,
    supportedItemTypes = supported, logger = { error() {} }, now = () => new Date().toISOString() }: MetadataRefreshHostOptions<Loader, Registry>) {
    if (!registry || !loadContext || !store) throw new TypeError('Metadata refresh requires registry, authoritative context and persistence.');
    this.linkedChildren = linkedChildren;
    Object.assign(this, { registry, loadContext, store, vfs, userData, probe, trickplay, logger, now, supportedItemTypes, localImages,
      images: images ?? new MetadataImages({ logger }) });
    this.updates = updates ?? new MetadataUpdateHost({ registry, store, library: loadContext.library, images: this.images, logger, now });
    this.externalData = externalData ?? probe?.externalData ?? new ExternalDataManager({ store, vfs, logger });
    this.seriesLifecycle = seriesLifecycle ?? new SeriesMetadataLifecycleHost({ store, loadContext, updates: this.updates,
      externalData: this.externalData, itemCreation: loadContext.library?.itemCreation, refresh: (reference, options) => this.refresh(reference, options), logger, now });
    this.ownedLifecycle = new OwnedItemMetadataLifecycleHost({ store, loadContext: reference => this.loadContext(reference), updates: this.updates, registry,
      refreshOwnedItem: (owner, reference, options, inheritance) => this.refreshOwnedItem(owner, reference, options, inheritance) });
  }
  supports(item: string | { Type: string }) {
    const type = (typeof item === 'string' ? item : item.Type).split('.').at(-1);
    return type !== undefined && this.supportedItemTypes.includes(type) || Boolean(this.probe?.supportsMetadata(typeof item === 'string' ? { Type: item } : item));
  }
  admitShutdownDrain() {
    this.#lifetime.signal.throwIfAborted();
    const completion = Promise.withResolvers<void>(), scope = { active: true, completion: completion.promise };
    this.#drainingOperations.add(scope);
    return Object.freeze({
      run: <Result>(operation: () => Result) => this.#shutdownDrain.run(scope, operation),
      release: () => {
        if (!scope.active) return;
        scope.active = false;
        this.#drainingOperations.delete(scope);
        completion.resolve();
      }
    });
  }
  bindShutdownDrain<Args extends unknown[], Result>(operation: (...args: Args) => Result) {
    const scope = this.#shutdownDrain.getStore();
    // Capture only this admission, never a caller's database transaction.
    return (...args: Args) => this.#shutdownDrain.run(scope, () => operation(...args));
  }
  validateRefresh(item: string | { Type: string }, options: MetadataRefreshOptions = {}) {
    if (!this.supports(item)) throw Object.assign(new Error(`Metadata refresh persistence is not implemented for ${typeof item === 'string' ? item : item.Type ?? item}.`), { status: 501 });
    if (modes[options.MetadataRefreshMode ?? 'FullRefresh'] == null) throw Object.assign(new TypeError('Unknown metadata refresh mode.'), { status: 400 });
    if (modes[options.ImageRefreshMode ?? 'None'] == null) throw Object.assign(new TypeError('Unknown image refresh mode.'), { status: 400 });
    if (options.RegenerateTrickplay && !this.trickplay) throw Object.assign(new Error('Trickplay generation requires configured media storage.'), { status: 501 });
  }
  queue(reference: RefreshReference, options: InternalRefreshOptions = {}, priority = 0, { ready }: { ready?: PromiseLike<unknown> } = {}) {
    if (!Number.isInteger(priority) || priority < 0 || priority > 2) throw new TypeError('A native refresh priority is required.');
    if (this.#lifetime.signal.aborted) return Promise.resolve();
    const task = new Promise<unknown>((resolve, reject) => {
      const entry = { reference, options, priority, ready, resolve, reject };
      // System.Collections.Generic.PriorityQueue uses a quaternary min heap.
      // Equal priorities retain the replacement node rather than sorting by age.
      let index = this.#queue.length;
      this.#queue.push(entry);
      while (index > 0) {
        const parent = (index - 1) >>> 2;
        if (entry.priority >= this.#queue[parent].priority) break;
        this.#queue[index] = this.#queue[parent];
        index = parent;
      }
      this.#queue[index] = entry;
    });
    this.#startQueue();
    return task;
  }
  getRefreshQueue() {
    return new Set(this.#queue.map(entry => String(typeof entry.reference === 'string' ? entry.reference : entry.reference.Id)
      .replaceAll('-', '').toLowerCase()));
  }
  #dequeue() {
    const entry = this.#queue[0], replacement = this.#queue[this.#queue.length - 1];
    this.#queue.pop();
    if (this.#queue.length) {
      let index = 0;
      while ((index * 4 + 1) < this.#queue.length) {
        let child = index * 4 + 1;
        const end = Math.min(child + 4, this.#queue.length);
        for (let next = child + 1; next < end; next++) {
          if (this.#queue[next].priority < this.#queue[child].priority) child = next;
        }
        if (replacement.priority <= this.#queue[child].priority) break;
        this.#queue[index] = this.#queue[child];
        index = child;
      }
      this.#queue[index] = replacement;
    }
    return entry;
  }
  #startQueue() {
    if (this.#processing || !this.#queue.length) return;
    const processEntries = async () => {
      while (this.#queue.length) {
        const entry = this.#dequeue();
        try {
          const signal = entry.options.signal
            ? AbortSignal.any([entry.options.signal, this.#lifetime.signal]) : this.#lifetime.signal;
          // Per-item cancellation belongs to the domain refresh boundary.
          // Artist refresh still validates physical items and owns its final
          // metadata catch; only host shutdown prevents admission here.
          this.#lifetime.signal.throwIfAborted();
          if (entry.ready) {
            const cancelled = Promise.withResolvers<void>();
            const listener = addAbortListener(signal, () => cancelled.reject(signal.reason));
            try { await Promise.race([entry.ready, cancelled.promise]); }
            finally { listener[Symbol.dispose](); }
            signal.throwIfAborted();
          }
          entry.resolve(await (this.queuedRefresh
            ? this.queuedRefresh(entry.reference, { ...entry.options, signal })
            : this.refresh(entry.reference, { ...entry.options, signal })));
        } catch (error) { entry.reject(error); }
      }
    };
    this.#processing = Promise.resolve().then(() => {
      // A batch owns ignore-cache boundaries; each admitted item still has
      // independent failure and cancellation, and can admit more queued work.
      return this.runQueuedBatch && !this.#lifetime.signal.aborted
        ? this.runQueuedBatch(processEntries, { signal: this.#lifetime.signal }) : processEntries();
    }).catch(error => {
      // A host boundary failure must neither strand callers nor spin through
      // repeated empty batches. Already completed entries remain completed.
      while (this.#queue.length) this.#dequeue().reject(error);
      try { void Promise.resolve(this.logger.error(error, 'Error processing metadata refresh queue')).catch(() => {}); }
      catch { /* Logging must not prevent the queue from standing down. */ }
    }).finally(() => {
      this.#processing = undefined;
      this.#startQueue();
    });
  }
  refreshLiveItem(item: NativeItemEntity, options: InternalRefreshOptions = {}) {
    if (!isNativeItemEntity(item)) throw new TypeError('Live metadata refresh requires a branded native entity.');
    return this.refresh(item, { ...options, [liveMetadataItem]: item });
  }
  applySearchResult(itemId: string, result: MetadataSearchSelection, { replaceAllImages = true, signal, verify }: {
    replaceAllImages?: boolean; signal?: AbortSignal; verify?: () => Promise<void>;
  } = {}) {
    return this.refresh(itemId, { [identifiedSearch]: verify ?? true, SearchResult: result, signal,
      MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'FullRefresh', ReplaceAllMetadata: true,
      ReplaceAllImages: replaceAllImages, RemoveOldMetadata: true });
  }
  async refresh(reference: RefreshReference, options: InternalRefreshOptions = {}): Promise<MetadataRefreshResult> {
    options = { ...options };
    // Admitted configuration writes finish their CancellationToken.None root
    // validation during shutdown. Explicit request cancellation still applies.
    if (!this.#shutdownDrain.getStore()?.active) {
      this.#lifetime.signal.throwIfAborted();
      options.signal = options.signal ? AbortSignal.any([options.signal, this.#lifetime.signal]) : this.#lifetime.signal;
    }
    // BaseItem's owned-file wrapper runs before its provider observes the
    // caller token. Lifetime cancellation still rejects new work above; the
    // queue has its own admission check before dispatching any refresh.
    const key = String(typeof reference === 'string' ? reference : reference.Id).replaceAll('-', '').toLowerCase();
    const ancestors = options[ownedRefreshAncestors] ?? [];
    if (ancestors.includes(key)) {
      throw Object.assign(new Error('An owned metadata refresh cannot revisit an active ancestor.'), { code: 'metadata-conflict', status: 409 });
    }
    options[ownedRefreshAncestors] = [...ancestors, key];
    const releaseWait = this.#trackOwnedWait(ancestors.at(-1), key);
    const previous = this.#active.get(key);
    const task = Promise.resolve(previous).catch(() => {}).then(() => this.#refresh(reference, options));
    this.#active.set(key, task);
    try { return await task; } finally {
      releaseWait?.();
      if (this.#active.get(key) === task) this.#active.delete(key);
    }
  }
  #trackOwnedWait(owner: string | undefined, child: string) {
    if (owner === undefined) return null;
    const pending = [child], visited = new Set<string>();
    while (pending.length) {
      const key = pending[pending.length - 1];
      pending.pop();
      if (key === owner) {
        throw Object.assign(new Error('Owned metadata refreshes cannot wait on each other.'), { code: 'metadata-conflict', status: 409 });
      }
      if (visited.has(key)) continue;
      visited.add(key);
      for (const dependency of this.#ownedWaits.get(key)?.keys() ?? []) pending.push(dependency);
    }
    const waits = this.#ownedWaits.get(owner) ?? new Map<string, number>();
    waits.set(child, (waits.get(child) ?? 0) + 1);
    this.#ownedWaits.set(owner, waits);
    return () => {
      const remaining = (waits.get(child) ?? 1) - 1;
      if (remaining) waits.set(child, remaining);
      else waits.delete(child);
      if (!waits.size) this.#ownedWaits.delete(owner);
    };
  }
  async refreshOwnedItem(ownerReference: string | NativeItemEntity, reference: string | NativeItemEntity,
    options: InternalRefreshOptions = {}, { copyTitleMetadata = true, extraContext, videoContext }: OwnedRefreshContext = {}) {
    const ownerId = typeof ownerReference === 'string' ? ownerReference : ownerReference.Id;
    const ownedId = typeof reference === 'string' ? reference : reference.Id;
    if (!nonemptyId(ownerId) || !nonemptyId(ownedId) || sameId(ownerId, ownedId)) {
      throw Object.assign(new Error('An owned metadata refresh requires distinct owner and child identities.'), { status: 409 });
    }
    if (videoContext && (extraContext || !isNativeItemEntity(reference) || reference !== videoContext.item)) {
      throw new TypeError('An owned video requires its branded live context.');
    }
    // Validate before joining the per-item queue: an invalid back-reference
    // must not wait on the owner's active refresh and deadlock it.
    const preflight=await this.#loadOwnedContext(ownerId,ownedId,extraContext,videoContext);
    await releaseRefreshResources([() => preflight.owned?.dispose?.(), () => preflight.owner?.dispose?.()]);
    return this.refresh(reference, { ...options, [ownerMetadataRefresh]: { ownerId, copyTitleMetadata,
      extraContext, videoContext, ownerItem: typeof ownerReference === 'object' ? ownerReference : undefined } });
  }
  refreshSeasonWithLiveSeries(season: RefreshReference, series: SeriesParent, options: InternalRefreshOptions = {}) {
    return this.refresh(season, { ...options, [liveSeriesParent]: series });
  }
  async #loadOwnedContext(ownerId: string, ownedId: string, extraContext?: MetadataLoaded, videoContext?: MetadataLoaded) {
    let owner: MetadataRefreshLoaded | undefined, owned: MetadataRefreshLoaded | undefined;
    try {
    owner=await this.loadContext(ownerId);
    owned=await this.loadContext(ownedId,extraContext?{draft:extraContext.item}:videoContext?{draft:videoContext.item}:undefined);
    if (videoContext && (!VIDEO_TYPES.has(owned.item.Type) || owned.item.ExtraType != null
      || (owned.snapshot
        ? owned.snapshot.Type !== owned.item.NativeType || owned.snapshot.Path !== owned.reversePath(owned.item.Path)
          || !sameId(owned.snapshot.ParentId ?? EMPTY_ID, owned.item.ParentId ?? EMPTY_ID)
          || nonemptyId(owned.snapshot.OwnerId) && !sameId(owned.snapshot.OwnerId, ownerId)
          || nonemptyId(owned.snapshot.PrimaryVersionId) && !sameId(owned.snapshot.PrimaryVersionId, ownerId)
        : !sameId(owned.item.Id, owned.getNewItemId(owned.item.Path, owned.item.NativeType))
          || nonemptyId(owned.item.PrimaryVersionId) && !sameId(owned.item.PrimaryVersionId, ownerId))
      || !isDeepStrictEqual(owned.snapshot, videoContext.snapshot)
      || !isDeepStrictEqual(owned.relationships, videoContext.relationships)
      || !isDeepStrictEqual(owned.versionLinks, videoContext.versionLinks))) {
      throw Object.assign(new Error('The owned video changed before its provider refresh.'), { code: 'metadata-conflict', status: 409 });
    }
    if (videoContext && !owned.snapshot) owned.creationIntent = 'video-version';
    if (extraContext) {
      if (owned.item.ExtraType == null || !['Video', 'Trailer', 'Audio'].includes(owned.item.Type)
        || !sameId(owned.item.Id, owned.getNewItemId(owned.item.Path, owned.item.NativeType))
        || !isDeepStrictEqual(owned.snapshot, extraContext.snapshot)
        || !isDeepStrictEqual(owned.relationships, extraContext.relationships)
        || !isDeepStrictEqual(owned.versionLinks, extraContext.versionLinks)) {
        throw Object.assign(new Error('The resolved extra changed before its provider refresh.'), { code: 'metadata-conflict', status: 409 });
      }
      if (!owned.snapshot) owned.creationIntent = 'owned-extra';
      owned.ownedExtraOwner = extraContext.ownedExtraOwner;
      if (!owned.ownedExtraOwner || !isDeepStrictEqual(owner.snapshot, owned.ownedExtraOwner.snapshot) || !isDeepStrictEqual(owner.versionLinks, owned.ownedExtraOwner.versionLinks)) {
        throw Object.assign(new Error('The extra owner changed before its provider refresh.'), { code: 'metadata-conflict', status: 409 });
      }
    }
    let validOwner = sameId(owned.item.OwnerId, owner.item.Id);
    if (!validOwner && owned.item.ExtraType != null && nonemptyId(owned.item.OwnerId)) {
      const version = await this.loadContext(owned.item.OwnerId);
      const errors = [];
      try {
        if (!owner.getLocalAlternateVersionIds) throw new TypeError('An owned extra requires its authoritative version context.');
        validOwner = (await owner.getLocalAlternateVersionIds()).some(id => sameId(id, version.item.Id));
      }
      catch (error) { errors.push(error); throw error; }
      finally { await releaseRefreshResources([() => version?.dispose?.()], errors); }
    }
    if (!validOwner) throw Object.assign(new Error('The owned metadata relationship changed before refresh.'), { code: 'metadata-conflict', status: 409 });
    return { owner, owned };
    } catch (error) {
      await releaseRefreshResources([() => owned?.dispose?.(), () => owner?.dispose?.()], [error]);
      throw error;
    }
  }
  async #refresh(reference: RefreshReference, options: InternalRefreshOptions) {
    const ownership: RefreshOwnership = { reportProbeCommit: null, contexts: new Set(), temporaryItems: new Map() };
    const errors = [];
    try {
      if(!options[liveMetadataItem]&&!options[ownerMetadataRefresh]){const id=typeof reference==='string'?reference:reference.Id;
        const cached=this.updates.library?.itemCreation?.getCachedItemById(id);if(cached){ownership.temporaryItems.set(cached,acquireNativeItemLinkOwner(cached));options={...options,[liveMetadataItem]:cached};}}
      return await this.#runRefresh(reference,options,ownership);
    } catch(error) {
      errors.push(error);
      const seen = new Set<object>(); let primary: unknown = error;
      while(primary && typeof primary==='object' && !seen.has(primary)) {
        seen.add(primary);
        if(failureProperty(primary, 'code') === 'metadata-conflict') {
          const creator=this.updates.library?.itemCreation;
          const id=typeof reference==='string'?reference:reference.Id;
          const cached=creator?.getCachedItemById(id);
          // The rejected live entity may have changed during providers/savers.
          // A newer entity registered by another writer has its own authority.
          if(creator && cached && (cached===options[liveMetadataItem]
            || [...ownership.contexts].some(loaded=>loaded.item===cached)))creator.unregisterItem(id);
          break;
        }
        primary = failureProperty(primary, 'cause');
      }
      throw error;
    }
    finally {
      const report = ownership.reportProbeCommit;
      ownership.reportProbeCommit = null;
      if (report) try { report(); }
      catch (error) { try { this.logger.error(error, 'Error reporting committed probe update'); } catch { /* A reporting failure cannot replace the refresh outcome. */ } }
      await releaseRefreshResources([
        ...[...ownership.temporaryItems.values()].map(owner => () => owner.release()),
        ...[...ownership.contexts].map(loaded => () => loaded?.dispose?.()),
        () => {
          if (this.linkedChildren == null) throw new TypeError(`Cannot read properties of ${this.linkedChildren} (reading 'flushReleases')`);
          return this.linkedChildren.flushReleases();
        },
      ], errors);
    }
  }
  async #runRefresh(reference: RefreshReference, options: InternalRefreshOptions, ownership: RefreshOwnership): Promise<MetadataRefreshResult> {
    const loadContext = async (...args: Parameters<MetadataRefreshLoader>) => {
      const loaded = await this.loadContext(...args);
      ownership.contexts.add(loaded);
      return loaded;
    };
    const { signal } = options;
    const mode = modes[options.MetadataRefreshMode ?? 'FullRefresh'];
    const imageMode = modes[options.ImageRefreshMode ?? 'None'];
    if (mode == null) throw new TypeError('Unknown metadata refresh mode.');
    let loaded: MetadataRefreshLoaded;
    if (options[ownerMetadataRefresh]) {
      const inheritance = options[ownerMetadataRefresh];
      const contexts = await this.#loadOwnedContext(inheritance.ownerId, typeof reference === 'string' ? reference : reference.Id,
        inheritance.extraContext, inheritance.videoContext);
      ownership.contexts.add(contexts.owner); ownership.contexts.add(contexts.owned);
      loaded = contexts.owned;
      options = prepareOwnedItemRefresh(inheritance.ownerItem ?? contexts.owner.item, loaded.item, options, inheritance);
    } else loaded = applyLiveSeriesParent(await loadContext(reference,
      { draft: options[liveMetadataItem], collectionRefresh: true }), options[liveSeriesParent]);
    this.validateRefresh(loaded.item, options);
    // The item queue may have applied a different identity while this request
    // waited. Check after loading the persistence baseline and before mutating
    // the live entity, running owned refreshes or invoking remote providers.
    const verify = options[identifiedSearch];
    if (typeof verify === 'function') {
      await verify();
      options[identifiedSearch] = true;
    }
    if (imageMode === undefined) throw new TypeError('Unknown image refresh mode.');
    const liveSeries = loaded.item.Type === 'Series' && loaded.item === reference && loaded.item === options[liveMetadataItem];
    if (liveSeries) {
      const observed = this.updates.library?.itemCreation?.retainedRepositorySnapshot?.(loaded.item) ?? loaded.item.NativeRepositoryColumns;
      if (observed && !isDeepStrictEqual(loaded.snapshot, observed)) {
        throw Object.assign(new Error('The live series changed before metadata refresh.'), { code: 'metadata-conflict', status: 409 });
      }
    }
    let collectionFolderRefresh: { updateType: number; requiresSave: boolean } = { updateType: ItemUpdateType.None, requiresSave: false };
    // D3: configured external writers must be available before image/probe or
    // first-refresh persistence can commit state that requires a sidecar save.
    const possibleWrite = mode > 0 || imageMode > 0 || options.ForceSave || options.ReplaceAllMetadata
      || options[validateCollectionLocations] && loaded.item.Type === 'CollectionFolder'
      ? ItemUpdateType.MetadataDownload : ItemUpdateType.MetadataImport;
    await validateMetadataSaves(loaded, possibleWrite, this.registry);
    if (options[identifiedSearch] && options.SearchResult) setIdentifiedProviderIds(loaded.item, options.SearchResult.ProviderIds);
    if (loaded.supportsOwnedItems?.() ?? supportsOwnedItems(loaded.item)) {
      await this.ownedLifecycle.validateBeforeRefresh(loaded, options);
      // A new part commits independently before its first provider save. D3
      // must validate its external writers before any owned-wrapper effects.
      const parts = await loaded.previewOwnedPartContexts?.() ?? [];
      for (const part of parts) ownership.contexts.add(part);
      for (const part of parts) {
        await validateMetadataSaves(part, ItemUpdateType.MetadataDownload, this.registry);
      }
      let requiresOwnedSave = false;
      try {
        requiresOwnedSave = await this.ownedLifecycle.beforeRefresh(loaded, options);
        // Top-level directory validation owns CollectionFolder location,
        // linked-child flattening and physical-folder ID reconciliation. A
        // relation or ID change is the native owned-item signal that upgrades
        // this refresh to ForceSave. Like every owned-item failure, resolution
        // is logged and the independent provider lifecycle still proceeds.
        if (options[validateCollectionLocations] && loaded.item.Type === 'CollectionFolder') {
          collectionFolderRefresh = await refreshCollectionFolderLocations(loaded);
          requiresOwnedSave ||= collectionFolderRefresh.requiresSave;
        }
        const Images = loaded.context.images;
        loaded.onImageRemoteChange = () => saveMetadataItem(this.updates, loaded, { Item: loaded.item, Images },
          ItemUpdateType.ImageUpdate);
        // This BaseItem wrapper has no request token. Image conversion can
        // independently save the owner and advance its conflict baseline.
        await this.images.updateImages(loaded, Images, {
          persistImages: value => persistImageMetadata(this.store, loaded, value)
        });
      } catch (error) {
        // BaseItem.RefreshMetadata logs the whole owned-items failure and still
        // runs the owner's independent single-item provider lifecycle.
        this.logger.error(error, 'Error refreshing owned items');
      } finally {
        delete loaded.onImageRemoteChange;
      }
      if (requiresOwnedSave) options = { ...options, ForceSave: true };
    }
    // BaseItem.RefreshMetadata performs its owned-file maintenance before the
    // single-item provider sees cancellation. Completed cleanup is retained.
    signal?.throwIfAborted();
    if (loaded.item.Type === 'Series') {
      await beforeSeriesMetadataRefresh(loaded.item, options, this.seriesLifecycle);
      if (liveSeries) {
        // Child sequences read the completed season writes when opened. Keep
        // the live receiver and check that its own baseline is still current.
        await this.store.run(db => assertMetadataBaseline(db, loaded), { readOnly: true, signal });
      } else {
        loaded = applyLiveSeriesParent(await loadContext(reference), options[liveSeriesParent]);
        if (options[identifiedSearch] && options.SearchResult) setIdentifiedProviderIds(loaded.item, options.SearchResult.ProviderIds);
      }
    }
    const initialItem = loaded.item;
    const firstRefresh = dateTicks(initialItem.DateLastRefreshed) === 0n;
    const interval = loaded.libraryOptions.AutomaticRefreshIntervalDays ?? 0;
    const lastRefresh = initialItem.DateLastRefreshed ? new Date(initialItem.DateLastRefreshed.replace(' ', 'T').replace(/Z?$/, 'Z')).getTime() : -Infinity;
    let requiresRefresh = interval > 0 && new Date(this.now()).getTime() - lastRefresh >= interval * 86400000;
    if (!requiresRefresh && mode !== 0) requiresRefresh = await loaded.requiresRefresh?.() ?? false;
    // Native MetadataResult starts with null People: null leaves stored credits.
    const metadata: MetadataMergeResult & { Item: RefreshItem; Images: MetadataImageRow[] } = {
      Item: initialItem, People: null, Images: loaded.context.images
    };
    let imageChanged = false, imagesFailed = false;
    try {
      if (options.RemoveOldMetadata && options.ReplaceAllImages) imageChanged = await this.images.removeForRefresh(loaded, metadata.Images, signal);
      if (loaded.saveLocalMetadataEnabled && options.ReplaceAllImages) imageChanged = await this.images.validate(metadata.Images, loaded.imageAssets, signal) || imageChanged;
      else imageChanged = await this.images.merge(metadata.Images, await scanLocalImages(loaded, this.localImages(), signal), loaded, signal, options) || imageChanged;
    }
    catch (error) { if (signal?.aborted) throw error; imagesFailed = true; this.logger.error(error, 'Error validating images'); }
    let beforeSaveUpdate = collectionFolderRefresh.updateType;
    const fullBeforeSave = Boolean(firstRefresh || options.ReplaceAllMetadata || mode === 3 || requiresRefresh || options.ForceSave);
    const imageUpdate = imageChanged ? ItemUpdateType.ImageUpdate | ItemUpdateType.None : ItemUpdateType.None;
    if (loaded.metadataChildren && requiresMetadataChildren(initialItem, fullBeforeSave, imageUpdate)) {
      const children=await loaded.metadataChildren(initialItem);
      try{beforeSaveUpdate|=await updateMetadataFromChildren(initialItem,children,fullBeforeSave,imageUpdate,{defaultCountry:loaded.globalOptions.MetadataCountryCode});}
      finally{await children.close();}
    }
    const presentationUniqueKey = createPresentationUniqueKey(initialItem, loaded);
    if (initialItem.PresentationUniqueKey !== presentationUniqueKey) {
      initialItem.PresentationUniqueKey = presentationUniqueKey;
      beforeSaveUpdate |= ItemUpdateType.MetadataImport;
    }
    let externalDataInvalidated = false;
    beforeSaveUpdate |= await beforeSaveFileMetadata(initialItem, loaded, {
      vfs: this.vfs,
      invalidateExternalData: async (current, { previousDateModified }) => {
        externalDataInvalidated = await this.externalData.invalidateChangedVideo(
          { ...current, DateModified: previousDateModified }, current.DateModified, { expectedSnapshot: loaded.snapshot, loaded });
      }
    });
    // BeforeSaveInternal precedes provider lookup and the first repository
    // save. Provider-supplied fields are retained until the next refresh.
    beforeSaveUpdate |= beforeSaveTvMetadata(initialItem, loaded);
    beforeSaveUpdate |= await beforeSaveBoxSetMetadata(initialItem, loaded);
    beforeSaveUpdate |= onMetadataChanged(initialItem, await loaded.parentalRating?.(initialItem));
    if (['Episode', 'Season'].includes(initialItem.Type) && loaded.refreshTvContext) Object.assign(loaded, loaded.refreshTvContext(initialItem));
    if (loaded.lookupFor) loaded.lookup = loaded.lookupFor(initialItem);
    // Native image validation and BeforeSave precede the first repository save
    // and provider selection. Provider cancellation leaves this committed save.
    let item = metadata.Item = initialItem;
    if (firstRefresh) {
      await saveMetadataItem(this.updates, loaded, metadata, ItemUpdateType.MetadataImport, { signal });
      initialItem.DateLastSaved = item.DateLastSaved;
    }
    let selected = this.registry.discover({ ...loaded, kind: 'local' });
    let remote = this.registry.discover({ ...loaded, kind: 'remote' });
    let custom = this.registry.discover({ ...loaded, kind: 'custom' });
    let imageProviders = this.registry.discover({ ...loaded, kind: 'image', imageRefreshMode: options.ImageRefreshMode ?? 'None' });
    const allProviders = options.ReplaceAllMetadata || mode === 3 || mode >= 2 && (firstRefresh || requiresRefresh);
    const probe = this.probe;
    const probeAvailable = mode !== 0 && probe?.supportsMetadata(initialItem);
    let probeChanged = false, remoteChanged = false, probeUpdate: number = ItemUpdateType.None, probeFailures = 0, probeError: unknown;
    if (!allProviders && mode !== 0) {
      const changed: RefreshProvider[] = [];
      if (probeAvailable && probe) try { probeChanged = await probe.hasChanged(loaded, { signal }); }
      catch (error) { if (signal?.aborted) throw error; this.logger.error(error, 'Error checking probe changes'); }
      for (const provider of [...selected, ...remote, ...custom]) if (provider.hasChanged) {
        try { if (await provider.hasChanged(initialItem, { ...loaded.context, signal })) changed.push(provider); }
        catch (error) { if (signal?.aborted) throw error; this.logger.error(error, 'Error checking metadata provider changes'); }
      }
      remoteChanged = changed.some(provider => provider.kind === 'remote');
      const localChanged = changed.some(provider => provider.kind === 'local');
      if (!changed.length && !probeChanged) selected = remote = custom = [];
      else {
        if (!remoteChanged && !localChanged && !probeChanged) selected = [];
        if (!remoteChanged || mode === 1) remote = [];
        custom = custom.filter(provider => remoteChanged || changed.includes(provider));
      }
    }
    if (mode !== 0 && (selected.length || remote.length || custom.length || probeAvailable && (allProviders || probeChanged || remoteChanged) || firstRefresh || requiresRefresh)) {
      const previousPath = item.Path;
      if (beforeMetadataRefresh(item, loaded)) beforeSaveUpdate |= ItemUpdateType.MetadataImport;
      if (item.Path !== previousPath && loaded.refreshMetadataPathContext) {
        const { accessPath, imageAssets } = await loaded.refreshMetadataPathContext();
        loaded.context = { ...loaded.context, accessPath }; loaded.imageAssets = imageAssets;
      }
      if (item.Type === 'Episode' && await beforeEpisodeMetadataRefresh(item, loaded, {
        replaceAllMetadata: options.ReplaceAllMetadata ?? false, probe: this.probe, logger: this.logger
      })) beforeSaveUpdate |= ItemUpdateType.MetadataImport;
      if (loaded.lookupFor) loaded.lookup = loaded.lookupFor(item);
    }
    const imageProviderName = options.SearchResult?.SearchProviderName;
    if (imageProviderName) imageProviders.sort((a, b) => Number(b.name.toLowerCase() === imageProviderName.toLowerCase()) - Number(a.name.toLowerCase() === imageProviderName.toLowerCase()));
    if (imageMode <= 1) imageProviders = [];
    else if (imageMode !== 3 && !firstRefresh) {
      const changed: RefreshProvider[] = [];
      for (const provider of imageProviders) if (provider.hasChanged) {
        try { if (await provider.hasChanged(initialItem, { ...loaded.context, signal })) changed.push(provider); }
        catch (error) { if (signal?.aborted) throw error; this.logger.error(error, 'Error checking image provider changes'); }
      }
      imageProviders = changed;
    }
    // ProbeProvider is forced and pre-refresh: a lock does not prevent a selected probe from running.
    if (probeAvailable && probe && (allProviders || probeChanged || remoteChanged)) {
      try {
        const result = await probe.refreshMetadata(loaded, options, {
          externalDataInvalidated,
          onCommitted: report => { ownership.reportProbeCommit = report; }
        }); probeUpdate = result.UpdateType ?? ItemUpdateType.None;
        if (result.changed) {
          const previousLoaded = loaded;
          loaded = applyLiveSeriesParent(await loadContext(reference), options[liveSeriesParent]);
          if (options[ownerMetadataRefresh] && previousLoaded.ownedExtraOwner !== undefined) {
            loaded.ownedExtraOwner = previousLoaded.ownedExtraOwner;
          }
          loaded.context = { ...loaded.context, images: metadata.Images };
          item = metadata.Item = loaded.item;
          if (options[identifiedSearch] && options.SearchResult) setIdentifiedProviderIds(item, options.SearchResult.ProviderIds);
          const previousSnapshot = snapshotFields(previousLoaded.snapshot), currentSnapshot = snapshotFields(loaded.snapshot);
          // Keep hook mutations when the probe did not write those columns.
          // Probe metadata that actually replaced a value takes precedence.
          for (const field of ['Name', 'ProductionYear', 'IndexNumber', 'IndexNumberEnd', 'ParentIndexNumber',
            'PremiereDate', 'SeriesName', 'DateCreated', 'PresentationUniqueKey',
            'InheritedParentalRatingValue', 'InheritedParentalRatingSubValue']) {
            const unchanged = ['DateCreated', 'PremiereDate'].includes(field)
              ? field === 'PremiereDate' && (currentSnapshot[field] == null || previousSnapshot[field] == null)
                ? (currentSnapshot[field] ?? null) === (previousSnapshot[field] ?? null)
                : dateTicks(currentSnapshot[field]) === dateTicks(previousSnapshot[field])
              : currentSnapshot[field] === previousSnapshot[field];
            if (unchanged && Object.hasOwn(initialItem, field)) item[field] = initialItem[field];
          }
          if (options[ownerMetadataRefresh]) for (const field of ownedTitleFields) {
            if (isDeepStrictEqual(currentSnapshot[field], previousSnapshot[field]) && Object.hasOwn(initialItem, field)) {
              item[field] = initialItem[field];
            }
          }
          if (loaded.lookupFor) loaded.lookup = loaded.lookupFor(item);
        }
      } catch (error) {
        if (signal?.aborted || failureProperty(error, 'name') === 'AbortError') throw error;
        probeFailures++; probeError = failureProperty(error, 'message'); this.logger.error(error, 'Error in pre-refresh probe provider');
      }
    }
    const runProviders = mode !== 0 && !item.IsLocked;
    if (runProviders && this.trickplay && loaded.libraryOptions.ExtractTrickplayImagesDuringLibraryScan) {
      const work = this.trickplay.refresh(item, { replace: options.RegenerateTrickplay && mode > modes.Default, libraryOptions: loaded.libraryOptions, signal });
      const observed = work.catch(error => {
        if (signal?.aborted && loaded.globalOptions.TrickplayOptions?.ScanBehavior === 'Blocking') throw error;
        if (!signal?.aborted) this.logger.error(error, 'Error generating trickplay images');
      });
      if (loaded.globalOptions.TrickplayOptions?.ScanBehavior === 'Blocking') await observed;
    }
    const runImageProviders = imageMode > 1 && !imagesFailed && imageProviders.length > 0;
    if (!runProviders && !runImageProviders && !options.ForceSave && !options.ReplaceAllMetadata && !firstRefresh && !requiresRefresh && !imageChanged && probeUpdate === ItemUpdateType.None && beforeSaveUpdate === ItemUpdateType.None && !(mode > 1 || imageMode > 1)) {
      await this.#afterRefresh(item, options);
      return { changed: false, UpdateType: ItemUpdateType.None, Failures: probeFailures, ErrorMessage: probeError };
    }
    let isSaving = false;
    if (runProviders) for (const saver of this.registry.discover({ ...loaded, kind: 'saver' })) if (await isSaverEnabled(saver, item, ItemUpdateType.MetadataDownload, loaded)) isSaving = true;
    const temporaryItem = newNativeItemEntity(item.NativeType);
    Object.assign(temporaryItem, { Path: item.Path, Id: item.Id, ParentIndexNumber: item.ParentIndexNumber,
      PreferredMetadataLanguage: item.PreferredMetadataLanguage, PreferredMetadataCountryCode: item.PreferredMetadataCountryCode });
    ownership.temporaryItems.set(temporaryItem, acquireNativeItemLinkOwner(temporaryItem));
    const temp: MetadataMergeResult & { Item: NativeItemEntity } = { Item: temporaryItem, People: null };
    let updateType = beforeSaveUpdate | probeUpdate | (imageChanged ? ItemUpdateType.ImageUpdate : 0), failures = probeFailures, errorMessage = probeError;
    // RefreshWithProviders owns its merge reason. BeforeSave and earlier image
    // validation cannot trigger a merge through a fresh empty provider result.
    let providerUpdateType = probeUpdate;
    if (runProviders && !options.SearchResult && !(isSaving && options.ReplaceAllMetadata)) for (const provider of selected) {
      try {
        signal?.throwIfAborted();
        if (!provider.getMetadata) throw new TypeError('provider.getMetadata is not a function');
        const result = await provider.getMetadata(item, { ...loaded.context, imageAssets: loaded.imageAssets, signal });
        if (result.Item && !ownership.temporaryItems.has(result.Item)) ownership.temporaryItems.set(result.Item, acquireNativeItemLinkOwner(result.Item));
        if (!result.HasMetadata) continue;
        if (provider.applySideEffects) await provider.applySideEffects(result, { userData: this.userData });
        if (await this.images.importLocalResult(loaded, result, metadata.Images, options)) { updateType |= ItemUpdateType.ImageUpdate; providerUpdateType |= ItemUpdateType.ImageUpdate; }
        await mergeMetadata(result, temp, { mergeMetadataSettings: true, dataPath: loaded.dataPath, linkedChildren: this.linkedChildren }); updateType |= ItemUpdateType.MetadataImport; providerUpdateType |= ItemUpdateType.MetadataImport;
        break;
      } catch (error) {
        if (signal?.aborted || failureProperty(error, 'name') === 'AbortError') throw error;
        errorMessage = failureProperty(error, 'message'); this.logger.error(error, 'Error in local metadata provider');
      }
    }
    const localLocked = temp.Item.IsLocked;
    const lookup: MetadataLookup = cloneNativeItemValue(loaded.lookup);
    if (options.SearchResult) applySearchResult(lookup, item.Type, options.SearchResult);
    lookup.IsAutomated = options.IsAutomated ?? false;
    let hasRemote = false, overviewFallback = false, taglineFallback = false;
    if (runProviders && !localLocked && (options.ReplaceAllMetadata || mode > 1)) {
      mergeValidProviderIds(temp.Item.ProviderIds, lookup);
      const remoteProviderName = options.SearchResult?.SearchProviderName;
      if (remoteProviderName) remote.sort((a, b) => Number(b.name.toLowerCase() === remoteProviderName.toLowerCase()) - Number(a.name.toLowerCase() === remoteProviderName.toLowerCase()));
      for (const provider of remote) {
        try {
          signal?.throwIfAborted();
          if (!provider.getMetadata) throw new TypeError('provider.getMetadata is not a function');
          const result = await provider.getMetadata(lookup, { signal });
          if (result.Item && !ownership.temporaryItems.has(result.Item)) ownership.temporaryItems.set(result.Item, acquireNativeItemLinkOwner(result.Item));
          if (!result.HasMetadata) continue;
          if (languageMatches(result.ResultLanguage, lookup.MetadataLanguage)) {
            if (overviewFallback && result.Item.Overview) { temp.Item.Overview = null; overviewFallback = false; }
            if (taglineFallback && result.Item.Tagline) { temp.Item.Tagline = null; taglineFallback = false; }
          } else {
            overviewFallback ||= !temp.Item.Overview && Boolean(result.Item.Overview);
            taglineFallback ||= !temp.Item.Tagline && Boolean(result.Item.Tagline);
          }
          await mergeMetadata(result, temp, { linkedChildren: this.linkedChildren });
          mergeValidProviderIds(temp.Item.ProviderIds, lookup);
          hasRemote = true; updateType |= ItemUpdateType.MetadataDownload; providerUpdateType |= ItemUpdateType.MetadataDownload;
        } catch (error) {
          if (signal?.aborted || failureProperty(error, 'name') === 'AbortError') throw error;
          failures++; errorMessage = failureProperty(error, 'message'); this.logger.error(error, 'Error in remote metadata provider');
        }
      }
    }
    if (runProviders && (selected.length > 0 || remote.length > 0) && providerUpdateType > ItemUpdateType.None) {
      if (!options.RemoveOldMetadata || failures > 0 && !hasRemote) await mergeMetadata(metadata, temp, { linkedChildren: this.linkedChildren });
      const replaceData = Boolean(localLocked || mode > 1 && options.ReplaceAllMetadata || mode === 2 && !options.ReplaceAllMetadata);
      await mergeMetadata(temp, metadata, { lockedFields: item.LockedFields, replaceData, mergeMetadataSettings: true, dataPath: loaded.dataPath, linkedChildren: this.linkedChildren });
    }
    loaded.refreshPreferredMetadata?.(item);
    if (runProviders) for (const provider of custom) {
      try {
        signal?.throwIfAborted();
        if (!provider.fetch) throw new TypeError('provider.fetch is not a function');
        const result = await provider.fetch(item, { ...loaded.context, signal });
        updateType |= typeof result === 'number' ? result : result?.UpdateType ?? ItemUpdateType.None;
      } catch (error) {
        if (signal?.aborted || failureProperty(error, 'name') === 'AbortError') throw error;
        failures++; errorMessage = failureProperty(error, 'message'); this.logger.error(error, `Error in ${provider.name} custom metadata provider`);
      }
    }
    if (runImageProviders) {
      const result = await this.images.refreshProviders({ ...loaded, item }, metadata.Images, imageProviders, options);
      if (result.changed) updateType |= ItemUpdateType.ImageUpdate;
      failures += result.failures;
      errorMessage = result.errorMessage ?? errorMessage;
    }
    const refreshStamp = (mode > 1 || imageMode > 1) && !failures && !imagesFailed;
    if (refreshStamp) {
      const timestamp: { DateLastRefreshed?: StorageTimestamp | null } = item;
      timestamp.DateLastRefreshed = this.now();
      updateType |= onMetadataChanged(item, await loaded.parentalRating?.(item));
    }
    const shouldSave = updateType > ItemUpdateType.None || options.ForceSave || options.ReplaceAllMetadata || firstRefresh || requiresRefresh || refreshStamp && (mode === 3 || imageMode === 3);
    if (!shouldSave) {
      await this.#afterRefresh(item, options);
      return { changed: false, UpdateType: updateType, Failures: failures, ErrorMessage: errorMessage };
    }
    if (options.ForceSave || options.ReplaceAllMetadata) updateType |= ItemUpdateType.MetadataDownload;
    await updateFileMetadataForSave(item, loaded, { vfs: this.vfs, logger: this.logger });
    signal?.throwIfAborted();
    const saves = await saveMetadataItem(this.updates, loaded, metadata, updateType, { signal, reattachUserData: firstRefresh });
    ownership.reportProbeCommit = null;
    await this.#afterRefresh(item, options);
    return { changed: true, UpdateType: updateType, Failures: failures, ErrorMessage: errorMessage, Saves: saves, Item: item };
  }
  async #afterRefresh(item: RefreshItem, options: MetadataRefreshOptions) {
    afterMetadataRefresh(item);
    if (item.Type === 'Series') await afterSeriesMetadataRefresh(item, options, this.seriesLifecycle);
    if (item.Type === 'MusicAlbum') await afterAlbumMetadataRefresh(item, (value, people) => this.updatePeople(value, people));
  }
  async updatePeople(item: NativeItemEntity, people: SavedPeople) {
    // Album's synchronous native UpdatePeople uses CancellationToken.None.
    // Credits commit before each subsequent person's independent metadata save.
    await this.loadContext.withContext(item.Id,{includeChildren:false},loaded=>this.updates.updatePeople(loaded,people));
  }
  async drain() {
    while (this.#processing || this.#active.size) await Promise.allSettled([this.#processing, ...this.#active.values()]);
  }
  cancel() { this.#lifetime.abort(); }
  async close() {
    this.cancel();
    while (this.#drainingOperations.size) await Promise.all([...this.#drainingOperations].map(scope => scope.completion));
    await this.drain();
  }
}
