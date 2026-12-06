import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { EMPTY_ID, MIN_DATE, VIDEO_TYPES, idKey, mapRecord, nonemptyId, repositoryTopParentId } from './records.js';
import { nativeGuid } from '../users/native.js';
import { resolveOrdinaryVideoFile, resolveVideoSourceFields, additionalVideoStackParts, movieNativeType, musicVideoNativeType, videoNativeType } from './video-file-resolver.js';
import { detectUdfDiscType } from '../storage/udf-disc-type.js';
import { episodeNativeType } from './tv-item-resolver.js';
import { ExternalDataManager } from './external-data.js';
import { collectItemDeletionIds, deleteItemsInDatabase } from './item-persistence.js';
import { setFolderChildren } from './folder-cache.js';
import { insertVideoVersions } from '../metadata/persistence.js';
import { DotIgnoreRule } from './dot-ignore-rule.js';
import { shouldIgnoreResolutionCandidate } from './resolution-ignore.js';
import { setResolverInitialValues } from './resolver-initial-values.js';
import { applyNativeItemValues, cloneNativeItemEntity, initializeNativeResolvedRelationships, newNativeItemEntity } from './native-item-entity.js';
import { failureProperty } from '../core/operation-failure.js';
import type { PostgresRuntimeTables } from '../database/postgres-contracts.js';
import type { MetadataLogger } from '../metadata/contracts.js';
import type { MetadataBaseline } from '../metadata/metadata-baseline.js';
import type { MetadataPersistenceContext, MetadataStore } from '../metadata/persistence.js';
import type { LocalVersionIdentity } from '../metadata/video-repository.js';
import type { StorageRequest, StorageStat } from '../storage/contracts.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { NativeItemBorrower } from './postgres-folder-contracts.js';
import type { ResolverInitialOptions } from './resolver-initial-values.js';

type Work<Result> = Result | PromiseLike<Result>;
interface VersionReceiver {
  versionItemCache?: Map<string, NativeItemEntity>;
  adoptVersionItem?(item: NativeItemEntity): unknown;
}
type VersionBaseline = Pick<MetadataBaseline, 'versionLinks'>;
interface VersionSubject {
  Id: string;
  Type?: string | null;
  NativeType?: string;
  IsInMixedFolder?: boolean | null;
  AdditionalParts?: readonly string[] | null;
  LocalAlternateVersions?: readonly (string | null)[] | null;
}
type InvalidationParent = Parameters<typeof setFolderChildren>[0] & { UserData?: unknown };
type VersionParent = InvalidationParent & { Id: string; Name?: string | null };
export interface VersionContext extends VersionReceiver, VersionBaseline, Pick<MetadataPersistenceContext, 'snapshot' | 'reversePath' | 'loadDraftContext'> {
  item: VersionSubject;
  parent?: VersionParent | null;
  parents?: readonly NativeItemEntity[];
  dataPath?: string | null;
  metadataPath?: string | null;
  getMediaSources?(item: NativeItemEntity): Work<readonly { Id?: unknown }[]>;
  libraryRuntimeOptions?: { programDataPath?: string };
  metadataConfiguration?: ResolverInitialOptions['metadataConfiguration'];
  getNewItemId?(path: string, type: string | undefined): string;
  getVideoVersionCollectionType?(): Work<unknown>;
  getLocalAlternateVersionIds?(): Work<readonly LocalVersionIdentity[]>;
  ownedFileExists?(path: string, type: string): Work<boolean>;
}
type OwnedVersionContext = VersionContext & {
  item: NativeItemEntity & VersionSubject;
  parent?: NativeItemEntity | null;
  getOwnedVideoCollectionType?(item: NativeItemEntity): Work<unknown>;
};
type RevisionLinks = PostgresRuntimeTables['LinkedChildren'][];
type VideoCandidate = { identityPath: string; accessPath: string; entry: StorageStat & { name: string; exists?: boolean } };
type ResolvedVideo = { NativeType: string; Type?: string | null; VideoType?: string | number | null; IsoType?: string | number | null;
  IsInMixedFolder?: boolean | null; ExtraType?: string | number | null };
type VideoFileResolver = (candidate: VideoCandidate, options: { nativeType: string; parseName: boolean;
  loaded: VersionContext; preview: boolean }) => Work<ResolvedVideo | null | undefined>;
type IsoClassifier = (candidate: VideoCandidate, options: StorageRequest) => ReturnType<typeof detectUdfDiscType>;
type VideoEvent = (item: NativeItemEntity, parent?: NativeItemEntity | null) => unknown;
type VideoDiscoveryLogger = Partial<MetadataLogger> & { warn?(error: unknown, message: string): unknown };
type VersionLibrary = { itemCreation?: NativeItemBorrower & { unregisterItem(id: string): unknown } };
type VersionCleanup = Pick<ExternalDataManager, 'deleteInternalItemFiles' | 'deleteItemFiles'>;
interface DiscoveryOptions {
  store: MetadataStore;
  library: VersionLibrary;
  vfs: VirtualFileSystem;
  identityMap: IdentityAccessMap;
  ignoreRule?: DotIgnoreRule;
  resolveFile?: VideoFileResolver;
  classifyIso?: IsoClassifier;
  externalData?: VersionCleanup;
  logger?: VideoDiscoveryLogger;
}
interface AlternateVersionOptions {
  preview?: boolean;
  reportRemoved?: VideoEvent;
  baseline?: VersionBaseline;
  knownItems?: readonly Pick<NativeItemEntity, 'Id'>[];
}
interface OwnedVersionOptions {
  alternate?: boolean;
  validate?(item: NativeItemEntity): unknown;
  reportAdded?: VideoEvent;
  reportRemoved?: VideoEvent;
}
type OwnedVersion = { item: NativeItemEntity; created: boolean };

export function invalidateVideoParent(parent: InvalidationParent | null | undefined) {
  if (!parent?.IsFolder) return;
  setFolderChildren(parent, null);
  parent.UserData = null;
}

const apiFor = (value: string) => /^[A-Za-z]:[\\/]|^\\\\/u.test(value) ? path.win32 : path.posix;
const conflict = () => Object.assign(new Error('A video version changed before independent type cleanup.'),
  { code: 'metadata-conflict', status: 409 });
const videoType = (value: string | null | undefined) => typeof value === 'string' && VIDEO_TYPES.has(value);
function versionItemId(loaded: VersionContext, identityPath: string, type: string | undefined) {
  if (typeof loaded.getNewItemId !== 'function') throw new TypeError('loaded.getNewItemId is not a function');
  return loaded.getNewItemId(identityPath, type);
}
function versionCache(loaded: VersionReceiver, operation: 'has' | 'get' | 'set' | 'delete') {
  const cache = loaded.versionItemCache;
  if (cache == null) throw new TypeError(`Cannot read properties of ${cache} (reading '${operation}')`);
  return cache;
}
function ownedVideoType(loaded: OwnedVersionContext) {
  if (typeof loaded.getOwnedVideoCollectionType !== 'function') throw new TypeError('loaded.getOwnedVideoCollectionType is not a function');
  return loaded.getOwnedVideoCollectionType(loaded.item);
}

/** Missing versions resolve outside SaveItems, including after cancellation.
 * SaveItems batch creations share its transaction; owned wrapper creations
 * and wrong-type file/database cleanup commit independently.
 * Only ordinary files are supported, matching the existing production resolver.
 */
export class VideoVersionDiscovery {
  #ownedCreations = new WeakMap<VersionContext, Map<string, Promise<OwnedVersion | null>>>();
  declare readonly store: MetadataStore;
  declare readonly library: VersionLibrary;
  declare readonly vfs: VirtualFileSystem;
  declare readonly identityMap: IdentityAccessMap;
  declare readonly ignoreRule: DotIgnoreRule;
  declare readonly resolveFile: VideoFileResolver;
  declare readonly classifyIso: IsoClassifier | undefined;
  declare readonly logger: VideoDiscoveryLogger;
  readonly externalData: VersionCleanup;

  constructor({ store, library, vfs, identityMap, ignoreRule = new DotIgnoreRule({ vfs, identityMap }), resolveFile = resolveOrdinaryVideoFile,
    classifyIso = vfs && ((candidate, { signal }) => detectUdfDiscType(vfs, candidate.accessPath, { signal, version: candidate.entry.version })),
    externalData, logger = {} }: DiscoveryOptions) {
    Object.assign(this, { store, library, vfs, identityMap, ignoreRule, resolveFile, classifyIso, logger });
    this.externalData = externalData ?? new ExternalDataManager({ store, vfs, identityMap, logger });
  }

  async lookup(loaded: VersionReceiver, id: string) {
    const key = idKey(id);
    if (versionCache(loaded, 'has').has(key)) return versionCache(loaded, 'get').get(key);
    const creator = this.library.itemCreation;
    if (!creator) throw new TypeError('Video lookup requires the authoritative native item cache.');
    return creator.withItem(id, item => {
      // A concurrent creation or refresh may publish this operation's live
      // entity while the repository lookup is awaiting I/O.
      if (versionCache(loaded, 'has').has(key)) return versionCache(loaded, 'get').get(key);
      if (!item) return null;
      // GetItemById hydrates runtime relations such as LockedFields. The
      // metadata operation owns this exact cached entity across later awaits.
      if (typeof loaded.adoptVersionItem !== 'function') throw new TypeError('loaded.adoptVersionItem is not a function');
      loaded.adoptVersionItem(item);
      versionCache(loaded, 'set').set(key, item);
      return item;
    });
  }

  async removeMissingOwnedItem(loaded: VersionContext & { item: NativeItemEntity }, item: NativeItemEntity, { reportRemoved, extra = false }:
    { reportRemoved?: VideoEvent; extra?: boolean } = {}) {
    const ownedIds = new Set([idKey(loaded.item.Id), ...(loaded.versionLinks ?? [])
      .filter(link => Number(failureProperty(link, 'ChildType')) === 2).map(link => idKey(failureProperty(link, 'ChildId')))]);
    const validOwner = (value: NativeItemEntity | null | undefined) => value != null && (extra ? value.ExtraType != null && ownedIds.has(idKey(value.OwnerId))
      : VIDEO_TYPES.has(value.Type) && sameOwnedVideo(value, loaded.item));
    if (!validOwner(item)
      || nonemptyId(item.PrimaryVersionId)) {
      throw conflict();
    }
    const { snapshot, scope } = await this.store.run(async db => {
      const links = await db.rows('LinkedChildren', { where: { ParentId: loaded.item.Id }, orderBy: [{ column: 'SortOrder', direction: 'ASC' }] });
      if (!isDeepStrictEqual((await db.rows('BaseItems', { where: { Id: loaded.item.Id } }))[0], loaded.snapshot)
        || loaded.versionLinks != null && !isDeepStrictEqual(links, loaded.versionLinks)) throw conflict();
      return { snapshot: (await db.rows('BaseItems', { where: { Id: item.Id } }))[0], scope: await collectItemDeletionIds(db, [item.Id]) };
    });
    if (!snapshot) return;
    if (!validOwner(mapRecord(snapshot)) || [...ownedIds].some(key => scope.has(key)) || snapshot.Type !== item.NativeType) throw conflict();
    if (typeof loaded.reversePath !== 'function') throw new TypeError('loaded.reversePath is not a function');
    if (snapshot.Path !== loaded.reversePath(item.Path) || nonemptyId(snapshot.PrimaryVersionId)) throw conflict();
    // The native owned-file branch calls DeleteItem without a request token.
    // Internal/extracted file cleanup precedes its independent DB transaction.
    await this.externalData.deleteInternalItemFiles(item, { loaded });
    await this.externalData.deleteItemFiles(item, { loaded });
    const report = await this.store.serializeWrites(async () => {
      let committedLinks: RevisionLinks | undefined;
      const removed = await this.store.transaction(async db => {
        const current = (await db.rows('BaseItems', { where: { Id: item.Id } }))[0];
        if (current && !isDeepStrictEqual(current, snapshot)
          || !isDeepStrictEqual((await db.rows('BaseItems', { where: { Id: loaded.item.Id } }))[0], loaded.snapshot)) throw conflict();
        const links = await db.rows('LinkedChildren', { where: { ParentId: loaded.item.Id }, orderBy: [{ column: 'SortOrder', direction: 'ASC' }] });
        if (loaded.versionLinks != null && !isDeepStrictEqual(links, loaded.versionLinks)) throw conflict();
        if (!current) { committedLinks = links; return new Set<string>(); }
        const removed = await deleteItemsInDatabase(db, [item.Id]);
        if (!isDeepStrictEqual(removed, new Set(scope.keys()))) throw conflict();
        committedLinks = await db.rows('LinkedChildren', { where: { ParentId: loaded.item.Id }, orderBy: [{ column: 'SortOrder', direction: 'ASC' }] });
        return removed;
      });
      loaded.versionLinks = committedLinks;
      for (const key of removed) {
        versionCache(loaded, 'delete').delete(key);
        this.library.itemCreation?.unregisterItem(key);
      }
      const parent = versionCache(loaded, 'get').get(idKey(item.OwnerId)) ?? loaded.item;
      invalidateVideoParent(parent);
      if (removed.has(idKey(item.Id))) {
        const detached = cloneNativeItemEntity(item); detached.ParentId = EMPTY_ID;
        return { item: detached, parent };
      }
    });
    if (report) reportRemoved?.(report.item, report.parent);
  }

  async #resolveFile(loaded: VersionContext, identityPath: string, expectedType: string | undefined, collectionType: unknown, { preview = false } = {}) {
    if (collectionType !== null && typeof collectionType !== 'string') throw new TypeError('Video resolution requires its native content type.');
    const api = apiFor(identityPath);
    const accessPath = this.identityMap.resolve({ itemId: versionItemId(loaded, identityPath, expectedType), identityPath,
      style: api === path.win32 ? 'windows' : 'posix' });
    let entry: StorageStat & { exists?: boolean };
    try { entry = await this.vfs.stat(accessPath); }
    catch (error) {
      if (failureProperty(error, 'code') !== 'not-found') throw error;
      if (preview) return null;
      // ManagedFileSystem.GetFileSystemInfo guesses DirectoryInfo after an
      // absent extension-bearing file. Resolution still dispatches, and its
      // Folder fallback cannot be used as a video alternate.
      const name = api.basename(identityPath), dot = name.lastIndexOf('.');
      entry = { kind: dot >= 0 && dot < name.length - 1 ? 'directory' : 'file', exists: false,
        size: 0n, created: MIN_DATE, modified: MIN_DATE };
    }
    // Native resolution receives FileSystemInfo.FullName; the requested path
    // still supplies the expected ID and the owner's declared path arrays.
    const fullName = api.resolve(identityPath);
    const candidate: VideoCandidate = { identityPath: fullName, accessPath, entry: { ...entry, name: api.basename(fullName) } };
    if (shouldIgnoreResolutionCandidate(candidate, { parent: loaded.parent,
      applicationRootPath: loaded.libraryRuntimeOptions?.programDataPath
        && apiFor(loaded.libraryRuntimeOptions.programDataPath).join(loaded.libraryRuntimeOptions.programDataPath, 'root') })) return null;
    const ignoreRule = preview ? this.ignoreRule.clone() : this.ignoreRule;
    if (await ignoreRule.shouldIgnore(candidate.identityPath, { isDirectory: entry.kind === 'directory' })) return null;
    const tvEpisode = loaded.parent?.IsFolder && (collectionType === 'tvshows'
      || [loaded.parent, ...(loaded.parents ?? [])].some(parent => parent?.Type === 'Season' || parent?.Type === 'Series'));
    const raw = await this.resolveFile(candidate,
      { nativeType: tvEpisode ? episodeNativeType : collectionType === 'movies' ? movieNativeType
        : collectionType === 'musicvideos' ? musicVideoNativeType : videoNativeType,
        parseName: !tvEpisode && collectionType === 'movies', loaded, preview });
    if (entry.exists === false || !raw || !videoType(raw.Type)) return null;
    if (raw.NativeType === episodeNativeType && raw.ExtraType != null) return null;
    const sourceFields = raw.VideoType === 'Iso' && raw.IsoType == null
      ? await resolveVideoSourceFields(candidate, { classifyIso: this.classifyIso, logger: this.logger }) : null;
    const resolved = applyNativeItemValues(newNativeItemEntity(raw.NativeType), sourceFields ? { ...raw, IsoType: sourceFields.IsoType } : raw);
    // Match MovieResolver single-file resolution before extracting path ProviderIds,
    // while keeping GenericVideoResolver fixtures (null collectionType, non-mixed owner) intact.
    if (!tvEpisode && raw.IsInMixedFolder === undefined
      && (collectionType === 'movies' || collectionType === 'musicvideos' || loaded.item?.IsInMixedFolder === true)) {
      resolved.IsInMixedFolder = true;
    }
    if (loaded.parent?.IsFolder) {
      resolved.ParentId = loaded.parent.Id;
      const parentTopParentId = repositoryTopParentId(loaded.parent);
      let topParentId = nonemptyId(parentTopParentId) ? parentTopParentId : null;
      const parents = loaded.parents ?? [];
      const rootIndex = parents.findIndex(parent => parent.Type === 'AggregateFolder');
      if (!topParentId && rootIndex > 0) topParentId = parents[rootIndex - 1].Id;
      Object.defineProperty(resolved, 'NativeTopParentId', { value: topParentId,
        enumerable: false, writable: true, configurable: true });
    }
    setResolverInitialValues(resolved, { identityPath, entry, parent: loaded.parent?.IsFolder ? loaded.parent : null,
      parents: loaded.parents, metadataConfiguration: loaded.metadataConfiguration });
    initializeNativeResolvedRelationships(resolved, { parent: loaded.parent, parents: loaded.parents });
    if (raw.NativeType !== expectedType) {
      // Activator.CreateInstance, not a spread: native coercion intentionally
      // loses resolver ownership, timestamps, size, locks and all other data.
      const coerced = newNativeItemEntity(expectedType);
      for (const key of ['Path', 'Name', 'VideoType', 'ProductionYear', 'ExtraType']) coerced[key] = resolved[key];
      coerced.Id = nativeGuid(versionItemId(loaded, identityPath, expectedType));
      return coerced;
    }
    resolved.Id = nativeGuid(versionItemId(loaded, identityPath, expectedType));
    return resolved;
  }

  async resolveAlternateVersion(loaded: VersionContext, identityPath: string, expectedType: string | undefined, collectionType: unknown,
    { preview = false, reportRemoved, baseline = loaded }: AlternateVersionOptions = {}) {
    if (collectionType !== null && typeof collectionType !== 'string') throw new TypeError('Alternate resolution requires its native content type.');
    if (!preview && expectedType !== videoNativeType) {
      const wrongId = nativeGuid(versionItemId(loaded, identityPath, videoNativeType));
      const wrong = await this.lookup(loaded, wrongId);
      if (wrong && VIDEO_TYPES.has(wrong.Type)) {
        const snapshot = await this.store.run(async db => (await db.rows('BaseItems', { where: { Id: wrong.Id } }))[0]);
        // Native fast deletion deliberately leaves the media source untouched.
        await this.externalData.deleteInternalItemFiles(wrong, { loaded });
        await this.externalData.deleteItemFiles(wrong, { loaded });
        const report = await this.store.serializeWrites(async () => {
          let committedLinks: RevisionLinks | undefined;
          const removed = await this.store.transaction(async db => {
            if (!isDeepStrictEqual((await db.rows('BaseItems', { where: { Id: wrong.Id } }))[0], snapshot)) throw conflict();
            const links = await db.rows('LinkedChildren', { where: { ParentId: loaded.item.Id }, orderBy: [{ column: 'SortOrder', direction: 'ASC' }] });
            if (baseline.versionLinks != null && !isDeepStrictEqual(links, baseline.versionLinks)) throw conflict();
            const removed = await deleteItemsInDatabase(db, [wrong.Id]);
            committedLinks = await db.rows('LinkedChildren', { where: { ParentId: loaded.item.Id }, orderBy: [{ column: 'SortOrder', direction: 'ASC' }] });
            return removed;
          });
          // Internal link cleanup advances only its own committed baseline, not
          // unrelated concurrent edits. Later SaveItems failures keep it.
          baseline.versionLinks = loaded.versionLinks = committedLinks;
          for (const key of removed) {
            versionCache(loaded, 'delete').delete(key);
            this.library.itemCreation?.unregisterItem(key);
          }
          const staleParent = versionCache(loaded, 'get').get(idKey(wrong.ParentId));
          invalidateVideoParent(staleParent);
          return { item: wrong, parent: versionCache(loaded, 'get').get(idKey(wrong.OwnerId)) ?? staleParent };
        });
        reportRemoved?.(report.item, report.parent);
      }
    }
    return this.#resolveFile(loaded, identityPath, expectedType, collectionType, { preview });
  }

  async createOwnedVideo(loaded: OwnedVersionContext, identityPath: string, expectedType: string,
    { alternate = false, validate, reportAdded, reportRemoved }: OwnedVersionOptions = {}) {
    const key = idKey(versionItemId(loaded, identityPath, expectedType));
    let creations = this.#ownedCreations.get(loaded);
    if (!creations) { creations = new Map(); this.#ownedCreations.set(loaded, creations); }
    const existing = creations.get(key);
    if (existing) {
      const resolved = await existing;
      return resolved && { ...resolved, created: false };
    }
    const task = this.#createOwnedVideo(loaded, identityPath, expectedType, { alternate, validate, reportAdded, reportRemoved });
    creations.set(key, task);
    try { return await task; } finally { creations.delete(key); }
  }

  async #createOwnedVideo(loaded: OwnedVersionContext, identityPath: string, expectedType: string,
    { alternate, validate, reportAdded, reportRemoved }: OwnedVersionOptions): Promise<OwnedVersion | null> {
    const id = nativeGuid(versionItemId(loaded, identityPath, expectedType));
    if (idKey(id) === idKey(loaded.item.Id)) throw conflict();
    const existing = await this.lookup(loaded, id);
    if (existing) return { item: existing, created: false };
    const own = (item: NativeItemEntity | null) => {
      if (!item) return null;
      item.OwnerId = loaded.item.Id; item.IsInMixedFolder = loaded.item.IsInMixedFolder;
      if (alternate) { item.PrimaryVersionId = loaded.item.Id; item.PresentationUniqueKey = idKey(loaded.item.Id); }
      return item;
    };
    const collectionType = await ownedVideoType(loaded);
    // Alternate coercion can independently delete a wrong-type item. Validate
    // its prospective network writers before those irreversible file effects.
    if (alternate && validate) {
      const draft = own(await this.#resolveFile(loaded, identityPath, expectedType, collectionType, { preview: true }));
      if (draft) await validate(draft);
    }
    const item = own(alternate ? await this.resolveAlternateVersion(loaded, identityPath, expectedType, collectionType, { reportRemoved })
      : await this.#resolveFile(loaded, identityPath, expectedType, collectionType));
    if (!item) return null;
    if (!alternate) await validate?.(item);
    await this.store.serializeWrites(async () => {
      await this.store.transaction(async db => {
        const owner = (await db.rows('BaseItems', { where: { Id: loaded.item.Id } }))[0];
        const links = await db.rows('LinkedChildren', { where: { ParentId: loaded.item.Id }, orderBy: [{ column: 'SortOrder', direction: 'ASC' }] });
        if (!isDeepStrictEqual(owner, loaded.snapshot) || loaded.versionLinks != null && !isDeepStrictEqual(links, loaded.versionLinks)
          || (await db.rows('BaseItems', { where: { Id: id } })).length) throw conflict();
        // Native CreateItem uses CancellationToken.None. Its new row remains
        // committed when the following child provider observes cancellation.
        await insertVideoVersions(db, loaded, [item]);
      });
      versionCache(loaded, 'set').set(idKey(item.Id), item);
      invalidateVideoParent(loaded.parent);
    });
    reportAdded?.(item, loaded.parent);
    return { item, created: true };
  }

  async previewOwnedParts(loaded: OwnedVersionContext) {
    if (!videoType(loaded.item.Type)) return [];
    const result: NativeItemEntity[] = [], seen = new Set<string>();
    for (const identityPath of loaded.item.AdditionalParts ?? []) {
      if (typeof loaded.ownedFileExists !== 'function') throw new TypeError('loaded.ownedFileExists is not a function');
      if (!await loaded.ownedFileExists(identityPath, videoNativeType)) continue;
      const id = versionItemId(loaded, identityPath, videoNativeType), key = idKey(id);
      if (seen.has(key) || await this.lookup(loaded, id)) continue;
      seen.add(key);
      const item = await this.#resolveFile(loaded, identityPath, videoNativeType,
        await ownedVideoType(loaded), { preview: true });
      if (!item) continue;
      item.OwnerId = loaded.item.Id; item.IsInMixedFolder = loaded.item.IsInMixedFolder;
      result.push(item);
    }
    return result;
  }

  async #missing(loaded: VersionContext, options: AlternateVersionOptions) {
    if (!videoType(loaded.item.Type)) return [];
    if (typeof loaded.getVideoVersionCollectionType !== 'function') throw new TypeError('loaded.getVideoVersionCollectionType is not a function');
    const collectionType = await loaded.getVideoVersionCollectionType();
    const paths = loaded.item.LocalAlternateVersions;
    if (paths === null) throw new TypeError('A native video version array cannot be null.');
    const nativeType = loaded.item.NativeType;
    const seen = new Set([idKey(loaded.item.Id), ...(options.knownItems ?? []).map(item => idKey(item.Id))]), result: NativeItemEntity[] = [];
    for (const identityPath of paths ?? []) {
      if (identityPath == null || identityPath === '') continue;
      const id = nativeGuid(versionItemId(loaded, identityPath, nativeType)), key = idKey(id);
      if (seen.has(key) || await this.lookup(loaded, id)) continue;
      const item = await this.resolveAlternateVersion(loaded, identityPath, nativeType, collectionType, options);
      if (!item) continue;
      seen.add(key);
      item.OwnerId = loaded.item.Id; item.PrimaryVersionId = loaded.item.Id;
      item.PresentationUniqueKey = idKey(loaded.item.Id); item.IsInMixedFolder = loaded.item.IsInMixedFolder;
      if (!failureProperty(item.AdditionalParts, 'length')) {
        try {
          const api = apiFor(identityPath), accessPath = this.identityMap.resolve({ identityPath: api.dirname(identityPath),
            style: api === path.win32 ? 'windows' : 'posix' });
          const siblings = (await this.vfs.list(accessPath)).entries.map(entry => ({ entry, identityPath: api.join(api.dirname(identityPath), entry.name) }));
          item.AdditionalParts = additionalVideoStackParts(identityPath, siblings);
        } catch (error) { this.logger.warn?.(error, `Failed to enumerate siblings to detect stack for ${identityPath}`); }
      }
      result.push(item);
    }
    return result;
  }

  preview(loaded: VersionContext) { return this.#missing(loaded, { preview: true }); }

  prepareCreation(loaded: VersionContext, options: AlternateVersionOptions = {}) { return this.#missing(loaded, options); }

  async prepare(loaded: VersionContext, options: AlternateVersionOptions = {}) {
    if (videoType(loaded.item.Type)) {
      const kept = new Set((loaded.item.LocalAlternateVersions ?? []).filter((value): value is string => Boolean(value))
        .map(value => idKey(versionItemId(loaded, value, loaded.item.NativeType))));
      if (typeof loaded.getLocalAlternateVersionIds !== 'function') throw new TypeError('loaded.getLocalAlternateVersionIds is not a function');
      for (const id of await loaded.getLocalAlternateVersionIds()) if (!kept.has(idKey(id))) versionCache(loaded, 'delete').delete(idKey(id));
    }
    return this.#missing(loaded, options);
  }
}

const sameOwnedVideo = (item: NativeItemEntity, owner: Pick<NativeItemEntity, 'Id'>) => nonemptyId(item.OwnerId) && idKey(item.OwnerId) === idKey(owner.Id);
