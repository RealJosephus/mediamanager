import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { StorageError } from '../storage/errors.js';
import { joinPath } from '../storage/paths.js';
import { EMPTY_ID, VIDEO_TYPES, idKey, nonemptyId, repositoryTopParentId } from './records.js';
import { nativeFileName, nativeFileNameWithoutExtension, nativePathKey, sameNativePath } from './native-path.js';
import { filterResolutionCandidates } from './resolution-ignore.js';
import { createResolvedItemEntity } from './resolved-item-entity.js';
import { releaseCachedFolderChildren } from './folder-cache.js';
import { parentChainForItem } from './collection-membership.js';
import { buildScanCollectionContext } from './scan-context.js';
import { itemTopParentId } from './item-save-tuple.js';
import { resolvedItemStructuralSnapshot } from './resolved-item-lifecycle.js';
import { isFileProtocol } from './owned-items.js';
import { setPrimaryVersion } from './live-item-repository.js';
import { reattachUserData } from '../metadata/persistence.js';
import { loadPostgresNavigationRows, loadPostgresPageGraph,
  loadPostgresRowsByIds } from './postgres-library-query.js';
import { createNativeItemCohort } from './native-item-cohort.js';
import { withFolderValidationScope } from './folder-validation-scope.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { quoteIdentifier as q } from '../database/model.js';
import { getNewItemId } from '../core/identity.js';
import { nativeGuid } from '../users/native.js';
import { DotIgnoreRule } from './dot-ignore-rule.js';
import { stateIgnoreFileAccess, stateOwnedFiles } from './state-owned-files.js';
import { episodeNativeType, seasonNativeType, seriesNativeType } from './tv-item-resolver.js';
import { audioNativeType } from './audio-item-resolver.js';
import { failureProperty } from '../core/operation-failure.js';
import type { ServerConfigurationValues } from '../core/server-configuration-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { MetadataRefreshOptions } from '../metadata/refresh-contracts.js';
import type { MetadataStore } from '../metadata/persistence.js';
import type { ProviderRefreshService } from '../metadata/provider-refresh-service.js';
import type { StorageDirectoryEntry } from '../storage/contracts.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { ItemCreationService } from './item-creation-service.js';
import type { LibraryState } from './records.js';
import type { LibraryTaskScheduler } from './library-task-scheduler.js';
import type { LinkedChildReferenceService } from './linked-child-reference-service.js';
import type { MetadataChildSequence } from './metadata-child-sequence.js';
import type { createMetadataContextLoader, MetadataLibraryLoadOptions } from './metadata-context.js';
import type { LibraryMetadataScanService } from './metadata-scan-service.js';
import type { MetadataLibraryRuntimeOptions } from '../metadata/loaded-context.js';
import type { NativeItemCohort } from './native-item-cohort.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { NativeLinkSequence } from './postgres-linked-children.js';
import type { ResolvedItemClaim } from './resolved-item-entity.js';
import type { ResolvedItemLifecycleHost } from './resolved-item-lifecycle.js';
import type { ResolverInitialOptions } from './resolver-initial-values.js';
import type { ScanCollectionContext } from './scan-context.js';

type Work<Result> = Result | PromiseLike<Result>;
type ContextLoader = ReturnType<typeof createMetadataContextLoader>;
type FolderScope = Parameters<Parameters<typeof withFolderValidationScope>[1]>[0];
type OwnershipCleanup = () => unknown;
type Progress = (percent: number) => unknown;
type FolderState = LibraryState<PostgresDatabase>;
type DirectoryCandidate = { identityPath: string; accessPath: string; entry: StorageDirectoryEntry };
type MediaListing = Awaited<ReturnType<VirtualFileSystem['list']>>;
type InstanceListing = Awaited<ReturnType<ReturnType<typeof stateOwnedFiles>['list']>>;
type DirectorySnapshot = { listing: MediaListing | InstanceListing; candidates: DirectoryCandidate[]; observedPaths?: Set<string | null> };
type UnavailableCandidate = (candidate: DirectoryCandidate, error: unknown) => void;
type EnumerationReady = () => void;
type ResolverClaim = ResolvedItemClaim & { resolvedEntity?: undefined; primary?: DirectoryCandidate; resolverId?: string; consumedPaths?: readonly string[] };
type VirtualClaim = Omit<ResolvedItemClaim, 'entry' | 'draft' | 'identityPath'> & {
  identityPath: string | null;
  entry: { kind: 'directory'; name?: string | null };
  draft: Readonly<Record<string, unknown>>;
  resolvedEntity: NativeItemEntity;
  primary?: undefined;
  resolverId?: undefined;
};
export type FolderClaim = ResolverClaim | VirtualClaim;
interface FolderResolution {
  claims: readonly FolderClaim[];
  withheldPaths: readonly string[];
  unreadablePaths?: readonly string[];
  deletionSafe: boolean;
  additionsOnly?: boolean;
}
interface FolderResolverRequest {
  parent: NativeItemEntity;
  root?: NativeItemEntity | null;
  collectionContext: ScanCollectionContext;
  candidates: readonly DirectoryCandidate[];
  peekDirectory(candidate: DirectoryCandidate, options?: { forExtras?: boolean }): Work<DirectorySnapshot>;
  getExtraCandidates(candidate?: DirectoryCandidate | null): Work<DirectorySnapshot>;
  resolveExtra(input: { candidate: DirectoryCandidate; classification: { ruleType?: string; ruleToken?: string } }): Work<boolean>;
  deletionSafe: boolean;
  confirmWeakFile?(candidate: DirectoryCandidate): PromiseLike<boolean>;
  confirmWeakDirectory?(candidate: DirectoryCandidate): Work<boolean>;
  onEnumerationReady: EnumerationReady;
}
interface FolderResolverPipeline {
  capabilities?: { resolvesProductionMediaFiles?: boolean; productionMediaScopes?: readonly string[] };
  resolve(request: FolderResolverRequest): Work<Omit<FolderResolution, 'deletionSafe' | 'additionsOnly'>>;
}
type FolderItemCreation = Pick<ItemCreationService, 'withItem' | 'retainItem' | 'getItemById' | 'registerItem' | 'linkedChildren'
  | 'recordRepositorySnapshot' | 'retainedRepositorySnapshot' | 'getCachedItemById'>;
interface FolderValidationLibrary {
  options: MetadataLibraryRuntimeOptions;
  itemCreation?: Pick<FolderItemCreation, 'getCachedItemById'>;
  load(db: PostgresDatabase, user: null, options: MetadataLibraryLoadOptions): Work<FolderState>;
  getCollectionFolders(item: NativeItemEntity, state: FolderState): Work<readonly NativeItemEntity[]>;
  createItems(items: readonly NativeItemEntity[], parent: NativeItemEntity, options: { signal?: AbortSignal }): unknown;
  deleteItem(item: NativeItemEntity, options: { DeleteFileLocation: false }, parent: NativeItemEntity, report: false): unknown;
}
interface FolderValidationServices {
  store: MetadataStore;
  library: FolderValidationLibrary;
  itemCreation: FolderItemCreation;
  resolvedItemLifecycle: Pick<ResolvedItemLifecycleHost, 'apply' | 'updateRepository'>;
  vfs: VirtualFileSystem;
  identityMap: IdentityAccessMap;
  ignoreRule: DotIgnoreRule;
  resolverPipeline: FolderResolverPipeline;
  loadContext: ContextLoader;
  programDataPath: string;
  configurationDirectoryPath?: string;
  refreshes: Pick<ProviderRefreshService<NativeItemEntity>, 'reportStarted' | 'reportProgress' | 'reportCompleted'>;
  linkedChildReferences: Pick<LinkedChildReferenceService, 'reroute'>;
  metadataScanner: Pick<LibraryMetadataScanService, 'refreshAccessibleChildren' | 'refreshContainer'>;
  scheduler: Pick<LibraryTaskScheduler<NativeItemEntity>, 'enqueue'>;
  clock(): Date | string;
  onError(error: unknown): unknown;
  reattach: typeof reattachUserData;
}
type FolderValidationConstruction = Partial<FolderValidationServices> & {
  configuration?: ServerConfigurationValues;
  metadataConfiguration?: ResolverInitialOptions['metadataConfiguration'];
};
export interface FolderValidationOptions extends MetadataRefreshOptions {
  collectionType?: string | null;
  recursive?: boolean;
  refreshChildMetadata?: boolean;
  allowRemoveRoot?: boolean;
  reportProgress?: Progress;
}
type AdmittedValidationOptions = FolderValidationOptions & Required<Pick<FolderValidationOptions,
  'recursive' | 'refreshChildMetadata' | 'allowRemoveRoot' | 'reportProgress'>>;
interface FolderReconcileOptions { signal?: AbortSignal; allowRemoveRoot: boolean; progress: Progress; needsChildren: boolean }
type FolderValidationParent = NativeItemEntity & { Path: string; VirtualChildren?: readonly NativeItemEntity[] | null };
const inaccessibleCodes: ReadonlySet<unknown> = new Set(['not-found', 'not-directory', 'permission-denied', 'authentication-required']);
const changedEntryCodes: ReadonlySet<unknown> = new Set(['not-found', 'not-directory', 'version-changed']);

const pathStyle = (value: string | null) => /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/u.test(String(value)) ? 'windows' : 'posix';
const itemType = (item: NativeItemEntity | null | undefined) => String(item?.NativeType ?? item?.Type ?? '').split('.').at(-1) ?? '';
function isPhysicalFolder(item: NativeItemEntity | null | undefined): item is FolderValidationParent {
  return item != null && item.IsFolder === true && typeof item.Id === 'string'
    && typeof item.Path === 'string' && item.Path !== '';
}

function throwIfAborted(signal?: AbortSignal) {
  signal?.throwIfAborted();
}

/**
 * Native Folder.ValidateChildren boundary. Each folder completes its directory
 * snapshot before mutating persistence, commits independently, and always
 * releases its live cached children.
 */
export class FolderValidationService {
  #ownership = new AsyncLocalStorage<OwnershipCleanup[]>();
  declare readonly options: FolderValidationConstruction;
  declare readonly store: FolderValidationServices['store'];
  declare readonly library: FolderValidationServices['library'];
  declare readonly itemCreation: FolderValidationServices['itemCreation'];
  declare readonly resolvedItemLifecycle: FolderValidationServices['resolvedItemLifecycle'];
  declare readonly vfs: FolderValidationServices['vfs'];
  declare readonly identityMap: FolderValidationServices['identityMap'];
  declare readonly ignoreRule: FolderValidationServices['ignoreRule'];
  declare readonly resolverPipeline: FolderValidationServices['resolverPipeline'];
  declare readonly loadContext: FolderValidationServices['loadContext'];
  declare readonly programDataPath: string;
  declare readonly configurationDirectoryPath?: string;
  declare readonly refreshes: FolderValidationServices['refreshes'];
  declare readonly linkedChildReferences: FolderValidationServices['linkedChildReferences'];
  declare readonly metadataScanner: FolderValidationServices['metadataScanner'];
  declare readonly scheduler: FolderValidationServices['scheduler'];
  declare readonly clock: FolderValidationServices['clock'];
  declare readonly onError: FolderValidationServices['onError'];
  declare readonly reattach: FolderValidationServices['reattach'];
  readonly capabilities;
  readonly applicationRootPath: string;

  #trackRelease(cleanup: OwnershipCleanup) {
    const scope = this.#ownership.getStore();
    if (!scope) throw new TypeError("Cannot read properties of undefined (reading 'push')");
    scope.push(cleanup);
  }
  #retain<Item extends NativeItemEntity | null | undefined>(item: Item): Item {
    if (!item) return item;
    const owner = this.itemCreation.retainItem(item);
    this.#trackRelease(() => owner.release());
    return item;
  }
  async #context(reference: Parameters<ContextLoader>[0], options?: Parameters<ContextLoader>[1]) {
    const loaded = await this.loadContext(reference, options);
    this.#trackRelease(() => loaded.dispose());
    return loaded;
  }
  async #state(db: PostgresDatabase, user: null, options: MetadataLibraryLoadOptions) {
    const state = await this.library.load(db, user, options);
    this.#trackRelease(() => state.dispose());
    return state;
  }
  constructor(options: FolderValidationConstruction = {}) {
    const { store, library, itemCreation, resolvedItemLifecycle, vfs, identityMap, ignoreRule, resolverPipeline, loadContext,
      programDataPath, configurationDirectoryPath,
      refreshes, linkedChildReferences, metadataScanner, scheduler,
      clock = () => new Date(), onError = () => {}, reattach = reattachUserData } = options;
    if (!store || !library || !itemCreation || !vfs || !identityMap || !ignoreRule
      || !resolverPipeline || typeof resolverPipeline.resolve !== 'function' || typeof loadContext !== 'function') {
      throw new TypeError('Folder validation requires persistence, library, item creation, storage, identity mapping, ignore rules, resolution and metadata context.');
    }
    if (typeof programDataPath !== 'string' || !programDataPath) {
      throw new TypeError('Folder validation requires the native program data path.');
    }
    if (typeof onError !== 'function') throw new TypeError('Folder validation error reporting must be a function.');
    if (typeof reattach !== 'function') throw new TypeError('Folder validation user data reattachment must be a function.');
    if (!refreshes || typeof refreshes.reportStarted !== 'function' || typeof refreshes.reportProgress !== 'function'
      || typeof refreshes.reportCompleted !== 'function') {
      throw new TypeError('Folder validation requires provider refresh lifecycle reporting.');
    }
    if (!linkedChildReferences || typeof linkedChildReferences.reroute !== 'function') {
      throw new TypeError('Folder validation requires linked child reference rerouting.');
    }
    if (!metadataScanner || typeof metadataScanner.refreshAccessibleChildren !== 'function'
      || typeof metadataScanner.refreshContainer !== 'function') {
      throw new TypeError('Folder validation requires child metadata traversal.');
    }
    if (!scheduler || typeof scheduler.enqueue !== 'function') throw new TypeError('Folder validation requires the shared library scheduler.');
    if (!resolvedItemLifecycle || typeof resolvedItemLifecycle.apply !== 'function'
      || typeof resolvedItemLifecycle.updateRepository !== 'function') {
      throw new TypeError('Folder validation requires the existing-item repository lifecycle.');
    }
    Object.assign(this, { options, store, library, itemCreation, resolvedItemLifecycle, vfs, identityMap, ignoreRule, resolverPipeline, loadContext,
      programDataPath, configurationDirectoryPath, refreshes, linkedChildReferences,
      metadataScanner, scheduler, clock, onError, reattach });
    this.capabilities = Object.freeze({
      structuralCompletenessProof: true,
      directStructuralRoots: true,
      typeReclassification: true,
      secondaryOwnershipTransfer: true,
      groupedOwnership: true,
      relationshipRows: true,
      scansMediaFiles: resolverPipeline.capabilities?.resolvesProductionMediaFiles === true
    });
    const nativePath = pathStyle(programDataPath) === 'windows' ? path.win32 : path.posix;
    this.applicationRootPath = nativePath.join(programDataPath, 'root');
  }

  get configuration() {
    const { configuration = this.library?.options?.configuration ?? {} } = this.options;
    return configuration;
  }

  get metadataConfiguration() {
    const { metadataConfiguration = { UseFileCreationTimeForDateAdded: true } } = this.options;
    return metadataConfiguration;
  }

  #accessPath(folder: NativeItemEntity) {
    const style = pathStyle(folder.Path);
    const accessPath = this.identityMap.resolve({ itemId: folder.Id, identityPath: folder.Path, style });
    const reverse = this.identityMap.identityFor(accessPath);
    if (reverse.style !== style || !sameNativePath(reverse.identityPath, folder.Path)
      || this.identityMap.resolve({ identityPath: reverse.identityPath, style: reverse.style }) !== accessPath) {
      throw new StorageError('invalid-response', 'The folder access mapping is not reversibly bound to its identity path.');
    }
    return accessPath;
  }

  #report(error: unknown) {
    try { void Promise.resolve(this.onError(error)).catch(() => {}); }
    catch { /* Folder validation diagnostics cannot replace native no-op recovery. */ }
  }

  #classifyEntries(accessPath: string, entries: readonly StorageDirectoryEntry[]) {
    const paths = new Set<string | null>(), candidates: DirectoryCandidate[] = [];
    for (const entry of entries) {
      const childAccessPath = joinPath(accessPath, entry.name);
      const identity = this.identityMap.identityFor(childAccessPath);
      const forward = this.identityMap.resolve({ identityPath: identity.identityPath, style: identity.style });
      if (forward !== childAccessPath) {
        throw new StorageError('invalid-response', 'A child folder identity mapping is not reversible.');
      }
      const key = nativePathKey(identity.identityPath);
      if (paths.has(key)) throw new StorageError('invalid-response', 'The directory listing contains ambiguous native paths.');
      paths.add(key);
      candidates.push({ identityPath: identity.identityPath, accessPath: childAccessPath, entry });
    }
    // DirectoryService and ResolvePaths consume storage enumeration order.
    // Sorting by identity changes resolver calls and failure prefixes.
    return { candidates, observedPaths: paths };
  }

  async #filterCandidates(snapshot: DirectorySnapshot, parent: NativeItemEntity, root?: NativeItemEntity | null, onUnavailable?: UnavailableCandidate) {
    return {
      ...snapshot,
      candidates: await filterResolutionCandidates(snapshot.candidates, {
        ignoreRule: this.ignoreRule,
        parent,
        root,
        applicationRootPath: this.applicationRootPath,
        onUnavailable,
      })
    };
  }

  async #filterExtraCandidates(snapshot: DirectorySnapshot, onUnavailable?: UnavailableCandidate) {
    return { ...snapshot, candidates: await filterResolutionCandidates(snapshot.candidates, {
      ignoreRule: this.ignoreRule, useCoreRules: false, onUnavailable,
    }) };
  }

  async #collectionContext(parent: FolderValidationParent, collectionType: FolderValidationOptions['collectionType']) {
    return this.store.run(async db => {
      const navigationRows = await loadPostgresNavigationRows(db, parent.Id);
      const targetRows = await loadPostgresRowsByIds(db, [parent.Id]);
      const graphRows = await loadPostgresPageGraph(db, targetRows, navigationRows);
      const state = await this.#state(db, null, { includeUserData: false, baseRows: graphRows });
      const persistedParent = state.byId.get(idKey(parent.Id)) ?? parent;
      const parents = parentChainForItem(persistedParent, state);
      const topParentId = itemTopParentId(persistedParent, parents);
      const root = topParentId == null ? null : [persistedParent, ...parents].find(item => idKey(item.Id) === idKey(topParentId));
      const context = buildScanCollectionContext({
        root: parent,
        state,
        collectionFolders: await this.library.getCollectionFolders(parent, state),
        libraryOptions: this.library.options.libraryOptions,
        configuration: this.library.options.configuration
      });
      // An explicitly supplied null is the oracle's unknown-type control;
      // ordinary production calls inherit the real library configuration.
      return {
        root,
        collectionContext: collectionType === undefined ? context : Object.freeze({ ...context, collectionType })
      };
    }, { readOnly: true, lockTimeoutMs: 250 });
  }

  async #resolve(parent: FolderValidationParent, root: NativeItemEntity | null | undefined, collectionContext: ScanCollectionContext,
    onEnumerationReady: EnumerationReady): Promise<FolderResolution | null> {
    if (itemType(parent) === 'AggregateFolder') return this.#resolveAggregate(parent, onEnumerationReady);
    if (itemType(parent) === 'PlaylistsFolder') return this.#resolveInstanceFolder(parent, root, collectionContext, onEnumerationReady);
    const accessPath = this.#accessPath(parent);
    const listing = await this.vfs.list(accessPath);
    if (root && idKey(root.Id) === idKey(parent.Id) && itemType(parent) !== 'BoxSet'
      && nativeFileNameWithoutExtension(parent.Path)?.toLowerCase() !== 'collections' && listing.entries.length === 0) return null;
    const raw = { listing, ...this.#classifyEntries(accessPath, listing.entries) };
    const unavailable = new Set<DirectoryCandidate>();
    const onUnavailable = (candidate: DirectoryCandidate, error: unknown) => {
      if (!unavailable.has(candidate)) this.#report(error);
      unavailable.add(candidate);
    };
    const filtered = await this.#filterCandidates(raw, parent, root, onUnavailable);
    const confirmed = new WeakSet<DirectoryCandidate>();
    const confirmWeakEntry = !listing.deletionSafe && listing.complete === true && listing.consistency === 'weak'
      ? async (candidate: DirectoryCandidate) => {
        try {
          const entry = await this.vfs.stat(candidate.accessPath);
          if (entry.kind !== candidate.entry.kind || (['size', 'modified', 'version'] as const).some(field =>
            candidate.entry[field] != null && entry[field] !== candidate.entry[field])) return false;
          confirmed.add(candidate);
          return true;
        } catch (error) {
          if (!changedEntryCodes.has(failureProperty(error, 'code'))) this.#report(error);
          return false;
        }
      } : undefined;
    const directorySnapshots = new Map<string | null, { raw: Promise<DirectorySnapshot>; filtered?: Promise<DirectorySnapshot>; extras?: Promise<DirectorySnapshot> }>();
    const branch = new Map(raw.candidates.map(candidate => [candidate.identityPath, candidate.identityPath]));
    const incomplete = new Set<string>();
    const protectedIncomplete = new Set<string>();
    const peekDirectory = (candidate: DirectoryCandidate, { forExtras = false } = {}) => {
      if (candidate?.entry?.kind !== 'directory') throw new TypeError('Only directory candidates can be enumerated.');
      const key = nativePathKey(candidate.identityPath);
      let snapshots = directorySnapshots.get(key);
      if (!snapshots) {
        snapshots = { raw: (async () => {
          const owner = branch.get(candidate.identityPath) ?? candidate.identityPath;
          try {
            const childListing = await this.vfs.list(candidate.accessPath);
            const snapshot = { listing: childListing, ...this.#classifyEntries(candidate.accessPath, childListing.entries) };
            for (const child of snapshot.candidates) branch.set(child.identityPath, owner);
            return snapshot;
          } catch (error) {
            incomplete.add(owner);
            const code = failureProperty(error, 'code');
            if (code !== 'not-found' && code !== 'ENOENT') {
              protectedIncomplete.add(owner);
            }
            throw error;
          }
        })() };
        directorySnapshots.set(key, snapshots);
      }
      if (forExtras) return snapshots.raw;
      snapshots.filtered ??= snapshots.raw.then(snapshot => this.#filterCandidates(snapshot, parent, root))
        .catch(error => {
          const owner = branch.get(candidate.identityPath) ?? candidate.identityPath;
          incomplete.add(owner);
          protectedIncomplete.add(owner);
          throw error;
        });
      return snapshots.filtered;
    };
    let rootExtraSnapshot: Promise<DirectorySnapshot> | undefined;
    const getExtraCandidates = (candidate?: DirectoryCandidate | null) => {
      if (candidate == null) return rootExtraSnapshot ??= this.#filterExtraCandidates({ ...raw,
        candidates: raw.candidates.filter(candidate => !unavailable.has(candidate)),
      }, onUnavailable);
      const snapshot = peekDirectory(candidate, { forExtras: true });
      const snapshots = directorySnapshots.get(nativePathKey(candidate.identityPath));
      if (!snapshots) throw new TypeError("Cannot read properties of undefined (reading 'extras')");
      return snapshots.extras ??= snapshot.then(value => this.#filterExtraCandidates(value))
        .catch(error => {
          const owner = branch.get(candidate.identityPath) ?? candidate.identityPath;
          incomplete.add(owner);
          protectedIncomplete.add(owner);
          throw error;
        });
    };
    let resolution = await this.resolverPipeline.resolve({
      parent,
      root,
      collectionContext,
      candidates: filtered.candidates,
      peekDirectory,
      getExtraCandidates,
      resolveExtra: async ({ candidate, classification }) => (await filterResolutionCandidates([candidate], {
        extraRule: classification,
        ignoreRule: this.ignoreRule,
        applicationRootPath: this.applicationRootPath
      })).length > 0,
      deletionSafe: listing.deletionSafe === true,
      confirmWeakFile: confirmWeakEntry,
      confirmWeakDirectory: confirmWeakEntry,
      onEnumerationReady
    });
    if (incomplete.size) {
      const unreadable = new Set([...(resolution.unreadablePaths ?? []), ...incomplete]);
      const claims = resolution.claims.filter(claim => {
        const paths = claim.primary ? [claim.primary.identityPath, ...(claim.consumedPaths ?? [])] : [];
        if (!paths.some(value => incomplete.has(branch.get(value) ?? value))) return true;
        for (const value of paths) unreadable.add(value);
        if (claim.identityPath) unreadable.add(claim.identityPath);
        return false;
      });
      // ResolveFileList omits a child when its initial directory read fails.
      // A complete parent snapshot reconciles that omission against stored children,
      // while nested probe errors, ignore-budget exhaustion, and mutated snapshots stay protected.
      if (listing.deletionSafe) for (const path of resolution.unreadablePaths ?? []) {
        if (!protectedIncomplete.has(path)) unreadable.delete(path);
      }
      resolution = { ...resolution, claims, unreadablePaths: [...unreadable] };
    }
    if (confirmWeakEntry) {
      const claims = resolution.claims.filter(claim => claim.primary !== undefined && confirmed.has(claim.primary)
        && (claim.resolverId === 'builtin-audio-items' && claim.nativeType === audioNativeType
          || claim.resolverId === 'builtin-tv-items' && [seriesNativeType, seasonNativeType, episodeNativeType].includes(claim.nativeType)));
      if (claims.length || collectionContext?.collectionType === 'tvshows') return Object.freeze({ ...resolution, claims: Object.freeze(claims),
        deletionSafe: false, additionsOnly: true });
    }
    // Rules that could not be evaluated leave existing paths and relationships
    // intact while the readable siblings still enter the scan.
    if (unavailable.size) return Object.freeze({ ...resolution, deletionSafe: false, additionsOnly: true });
    return Object.freeze({ ...resolution, deletionSafe: listing.deletionSafe === true });
  }

  async #resolveAggregate(parent: FolderValidationParent, onEnumerationReady: EnumerationReady): Promise<FolderResolution> {
    const loaded = await this.#context(parent.Id, { draft: parent });
    // AggregateFolder.GetFileSystemChildren updates the live location list.
    // A later metadata save persists that state, including across scans.
    const resolution = await loaded.rootFolderResolveArgs(true);
    onEnumerationReady();
    const claims: FolderClaim[] = [];
    for (const file of resolution.files) if (file.IsDirectory && file.Exists !== false) {
      const nativeType = 'MediaBrowser.Controller.Entities.Folder';
      claims.push(Object.freeze({
        Id: nativeGuid(getNewItemId(file.Path, nativeType, {
          programDataPath: this.programDataPath,
          enableCaseSensitiveItemIds: this.configuration.EnableCaseSensitiveItemIds
        })),
        nativeType, identityPath: file.Path,
        entry: { kind: 'directory' as const, name: file.Name ?? nativeFileName(file.Path) },
        draft: { Name: file.Name ?? nativeFileName(file.Path), IsFolder: true, MediaType: 'Unknown', SourceType: 'Library' }
      }));
    }
    // CreateRootFolder appends its registered plug-in entities after resolving
    // physical locations. They are live entities, not resolver constructions.
    if (parent.VirtualChildren == null) throw new TypeError('parent.VirtualChildren is not iterable');
    for (const item of parent.VirtualChildren) claims.push(Object.freeze({
      Id: item.Id, nativeType: item.NativeType, identityPath: item.Path,
      entry: { kind: 'directory' as const, name: nativeFileName(item.Path) },
      draft: { Name: item.Name, IsFolder: true, MediaType: item.MediaType, SourceType: item.SourceType },
      resolvedEntity: item
    }));
    const complete = resolution.complete !== false;
    return Object.freeze({ claims: Object.freeze(claims), withheldPaths: Object.freeze([]), deletionSafe: complete, additionsOnly: !complete });
  }

  async #resolveInstanceFolder(parent: FolderValidationParent, root: NativeItemEntity | null | undefined,
    collectionContext: ScanCollectionContext, onEnumerationReady: EnumerationReady): Promise<FolderResolution> {
    const loaded = await this.#context(parent.Id, { draft: parent });
    const assets = loaded.context.imageAssets, files = stateOwnedFiles(assets);
    const ignoreRule = new DotIgnoreRule({ fileAccess: stateIgnoreFileAccess(assets, this.ignoreRule.fileAccess) });
    const snapshots = new Map<string | null, Promise<DirectorySnapshot>>();
    const snapshot = (identityPath: string) => {
      const key = nativePathKey(identityPath);
      const existing = snapshots.get(key);
      if (existing) return existing;
      const current = (async () => {
        const listing = await files.list(identityPath);
        // This namespace is used only for direct-child provenance checks;
        // every actual read is through the confined instance asset source.
        const candidates = listing.entries.map(entry => ({ identityPath: entry.Path,
          accessPath: entry.Path.replaceAll('\\', '/'), entry }));
        return { listing, candidates };
      })();
      snapshots.set(key, current);
      return current;
    };
    const filter = async (raw: DirectorySnapshot) => ({ ...raw, candidates: await filterResolutionCandidates(raw.candidates, {
      ignoreRule, parent, root, applicationRootPath: this.applicationRootPath }) });
    const initial = await filter(await snapshot(parent.Path));
    const resolution = await this.resolverPipeline.resolve({ parent, root, collectionContext,
      candidates: initial.candidates, deletionSafe: true, onEnumerationReady,
      peekDirectory: async (candidate, { forExtras = false } = {}) => {
        const raw = await snapshot(candidate.identityPath);
        return forExtras ? raw : filter(raw);
      },
      getExtraCandidates: async candidate => {
        const raw = await snapshot(candidate?.identityPath ?? parent.Path);
        return filter(raw);
      },
      resolveExtra: async ({ candidate, classification }) => (await filterResolutionCandidates([candidate], {
        extraRule: classification,
        ignoreRule, applicationRootPath: this.applicationRootPath })).length > 0 });
    return Object.freeze({ ...resolution, deletionSafe: true });
  }

  async #isAccessibleTopParent(parent: NativeItemEntity, allowRemoveRoot: boolean, resolvedParent?: NativeItemEntity) {
    if (itemType(parent) !== 'PlaylistsFolder' && itemType(resolvedParent) !== 'AggregateFolder'
      && parent.IsTopParent !== true && idKey(repositoryTopParentId(parent)) !== idKey(parent.Id)) return true;
    if (!allowRemoveRoot && (itemType(parent) === 'BoxSet'
      || nativeFileNameWithoutExtension(parent.Path)?.toLowerCase() === 'collections')) return true;
    if (itemType(parent) === 'PlaylistsFolder') {
      const loaded = await this.#context(parent.Id, { draft: parent });
      try { return (await loaded.rootFolderResolveArgs(false)).files.length > 0; }
      catch (error) {
        if (inaccessibleCodes.has(failureProperty(error, 'code'))) return false;
        throw error;
      }
    }
    const accessPath = this.#accessPath(parent);
    try { return (await this.vfs.list(accessPath)).entries.length > 0; }
    catch (error) {
      if (inaccessibleCodes.has(failureProperty(error, 'code'))) return false;
      throw error;
    }
  }

  async #withAlternateVersions(item: NativeItemEntity, operation: (item: NativeItemEntity, local: boolean) => unknown) {
    const linkedChildren = this.loadContext.linkedChildren;
    let links: NativeLinkSequence | undefined;
    let cohort: NativeItemCohort | undefined;
    try {
      const admitted = await this.store.run(async db => {
        const sql = nativeTextSql(db.schemaName), table = `${q(db.schemaName)}.${q('LinkedChildren')}`;
        if (linkedChildren == null) throw new TypeError(`Cannot read properties of ${linkedChildren} (reading 'createFromSnapshot')`);
        const links = await linkedChildren.createFromSnapshot({ session: db, parentId: item.Id, plan: {
          text: `WITH source AS (SELECT *,${sql.guidKey('"ChildId"')} AS key FROM ${table}
            WHERE ${sql.guidKey('"ParentId"')}=$1 AND "ChildType" IN (2,3)), grouped AS (
            SELECT key,bool_or("ChildType"=2) AS local,
              COALESCE(min("SortOrder") FILTER(WHERE "ChildType"=2),min("SortOrder")) AS position FROM source GROUP BY key)
            SELECT row_number() OVER(ORDER BY grouped.local DESC,grouped.position) AS "Ordinal",
              (SELECT "ChildId" FROM source WHERE source.key=grouped.key ORDER BY "SortOrder" LIMIT 1) AS "ItemId",
              CASE WHEN grouped.local THEN 2 ELSE 3 END AS "Type",NULL::bytea AS "Path",NULL::bytea AS "LibraryItemId"
            FROM grouped ORDER BY grouped.local DESC,grouped.position`, values: [idKey(item.Id)] } });
        return { linkedChildren, links };
      }, { readOnly: true });
      links = admitted.links;
      const current = cohort = await createNativeItemCohort({ linkedChildren: admitted.linkedChildren });
      // Complete all original lookups before the first version update.
      for await (const page of admitted.linkedChildren.pages(links)) for (const row of page) {
        await this.itemCreation.withItem(row.ItemId, async alternate => {
          if (alternate && VIDEO_TYPES.has(alternate.Type)) await current.capture(alternate, { ordinal: row.Ordinal });
        });
      }
      for (let after = 0n; ;) {
        const page = await current.page({ after, limit: 128 });
        try {
          if (!page.entries.length) break;
          for (const entry of page.entries) {
            const [raw] = await admitted.linkedChildren.page(links, { after: entry.Ordinal - 1n, limit: 1 });
            await operation(entry.item, raw.Type === 2);
          }
          after = page.entries[page.entries.length - 1].Ordinal;
        } finally { await page.release(); }
      }
    } finally {
      try { await cohort?.release(); } finally { if (links) await linkedChildren?.release(links); }
    }
  }

  #updateVersion(item: NativeItemEntity, signal?: AbortSignal) {
    return this.resolvedItemLifecycle.updateRepository(item, { itemCreation: this.itemCreation, signal });
  }

  async #promoteVersion(item: NativeItemEntity, signal?: AbortSignal) {
    if (item.PrimaryVersionId == null && !nonemptyId(item.OwnerId)) return;
    setPrimaryVersion(item, null); item.OwnerId = EMPTY_ID;
    await this.#updateVersion(item, signal);
  }

  async #transferVersions(oldPrimary: NativeItemEntity, newPrimary: NativeItemEntity, signal?: AbortSignal) {
    await this.#withAlternateVersions(oldPrimary, async (alternate, local) => { if (idKey(alternate.Id) !== idKey(newPrimary.Id)) {
      setPrimaryVersion(alternate, newPrimary.Id);
      alternate.OwnerId = local ? newPrimary.Id : EMPTY_ID;
      await this.#updateVersion(alternate, signal);
    } });
  }

  async #assertAcyclic(parent: NativeItemEntity) {
    await this.store.run(async db => {
      const navigationRows = await loadPostgresNavigationRows(db, parent.Id);
      const targetRows = await loadPostgresRowsByIds(db, [parent.Id]);
      const graphRows = await loadPostgresPageGraph(db, targetRows, navigationRows);
      const state = await this.#state(db, null, { includeUserData: false, baseRows: graphRows });
      const origin = idKey(parent.Id);
      let current: NativeItemEntity | undefined = state.byId.get(origin) ?? parent;
      const visited = new Set<string>();
      while (current && nonemptyId(current.ParentId)) {
        const key = idKey(current.ParentId);
        if (key === origin) {
          throw new StorageError('invalid-operation', 'Recursive datastructure detected abort processing this item.');
        }
        if (visited.has(key)) break;
        visited.add(key);
        current = state.byId.get(key);
        if (!current) break;
      }
    }, { readOnly: true, lockTimeoutMs: 250 });
  }

  #progress(reportProgress: Progress, value: number) {
    try { reportProgress(value); }
    catch { /* A progress observer cannot replace folder validation. */ }
  }

  #claimEntity(claim: FolderClaim, parent: NativeItemEntity, parents: readonly NativeItemEntity[]) {
    return this.#retain(claim.resolvedEntity ?? createResolvedItemEntity(claim, {
      parent, parents, metadataConfiguration: this.metadataConfiguration, clock: this.clock,
    }));
  }

  async #validateConfirmedAdditions(parent: FolderValidationParent, claims: readonly FolderClaim[],
    { signal, progress, needsChildren }: FolderReconcileOptions) {
    return this.store.serializeWrites(session => withFolderValidationScope({
      session, store: this.store, library: this.library, linkedChildren: this.loadContext.linkedChildren, parent,
    }, async scope => {
      progress(7);
      throwIfAborted(signal);
      const loaded = await this.#context(parent.Id, { draft: parent }), created: NativeItemEntity[] = [];
      let ordinal = 0n;
      for (let offset = 0; offset < claims.length; offset += 128) {
        const page = claims.slice(offset, offset + 128);
        const existing = new Set((await loadPostgresRowsByIds(session, page.map(claim => claim.Id))).map(row => idKey(row.Id)));
        for (const claim of page) {
          throwIfAborted(signal);
          const position = ++ordinal;
          // Revisit only the confirmed physical item. An absent or conflicting
          // sibling retains its persisted identity, descendants and owned media.
          const includeExisting = async (item: NativeItemEntity | null) => {
            if (needsChildren && item?.NativeType === claim.nativeType && isFileProtocol(item)
              && sameNativePath(item.Path, claim.identityPath)) await scope.valid(item, position, true);
            return Boolean(item);
          };
          if (existing.has(idKey(claim.Id))) {
            if (needsChildren) await scope.withCurrent(claim.Id, includeExisting);
            continue;
          }
          if (await scope.withPath(claim.identityPath, includeExisting)) continue;
          const entity = this.#claimEntity(claim, parent, loaded.parents);
          created.push(entity);
          if (needsChildren) await scope.valid(entity, position, true);
        }
      }
      progress(8);
      if (created.length) await this.library.createItems(created, parent, { signal });
      progress(9);
      progress(10);
      const children = needsChildren ? await scope.accessible() : null;
      if (children) this.#trackRelease(() => children.close());
      return { created, children };
    }), { signal });
  }

  async #createDiscoveredChildren(additions: ReadonlyMap<NativeItemEntity, bigint>, parent: NativeItemEntity, scope: FolderScope, signal?: AbortSignal) {
    const drafts = [...additions.keys()];
    const collections = drafts.filter(item => item.Type === 'BoxSet');
    if (!collections.length) {
      if (drafts.length) await this.library.createItems(drafts, parent, { signal });
      return drafts;
    }
    // A collection can be committed after this directory captured its children.
    // Recheck under the same writer lock as CreateItems, before it can save a stale draft.
    return this.store.serializeWrites(async db => {
      const rows = await loadPostgresRowsByIds(db, collections.map(item => item.Id), { signal });
      const persisted = new Map(rows.map(row => [idKey(row.Id), row]));
      const created: NativeItemEntity[] = [];
      for (const [item, ordinal] of additions) {
        const row = persisted.get(idKey(item.Id));
        if (!row) { created.push(item); continue; }
        const filename = this.library.options.expandPath?.(row.Path) ?? row.Path;
        if (row.Type !== item.NativeType || !sameNativePath(filename, item.Path)) {
          throw new StorageError('version-changed', 'The discovered collection identity changed before creation.');
        }
        await this.itemCreation.withItem(row.Id, existing => scope.valid(existing, ordinal, true));
      }
      if (created.length) await this.library.createItems(created, parent, { signal });
      return created;
    }, { signal });
  }

  async #reconcileChildren(parent: FolderValidationParent, resolution: FolderResolution,
    { signal, allowRemoveRoot, progress, needsChildren }: FolderReconcileOptions) {
    return this.store.run(session => withFolderValidationScope({
      session, store: this.store, library: this.library,
      linkedChildren: this.loadContext.linkedChildren, parent
    }, async scope => {
      progress(7);
      throwIfAborted(signal);
      const loaded = await this.#context(parent.Id, { draft: parent });
      const entities = new Map(resolution.claims.map(claim => [idKey(claim.Id), this.#claimEntity(claim, parent, loaded.parents)]));
      await scope.excludeUnobservedPaths(resolution.unreadablePaths ?? []);
      await scope.checkClaims(resolution.claims, resolution.deletionSafe, entities);
      const additions = new Map<NativeItemEntity, bigint>();
      let processedChildren = 0;
      const childProcessed = () => {
        processedChildren++;
        if (processedChildren % 25 === 0 || processedChildren === resolution.claims.length) {
          progress(7 + processedChildren / resolution.claims.length);
        }
      };
      // Native lifecycles and same-path type replacement run in resolver order;
      // remaining removals then precede the single new-sibling CreateItems batch.
      for (const claim of resolution.claims) {
        const entity = entities.get(idKey(claim.Id));
        if (!entity) throw new TypeError('Folder validation requires the resolved child entity.');
        const ordinal = BigInt(processedChildren + 1);
        await scope.withCurrent(claim.Id, async item => {
          if (!await this.#isAccessibleTopParent(entity, allowRemoveRoot, parent)) {
            if (item) await scope.valid(item, ordinal, false);
            return;
          }
          if (item) {
            await this.resolvedItemLifecycle.apply(item.Id, {
              resolved: entity,
              expected: resolvedItemStructuralSnapshot(item),
              parent,
              signal
            });
            await this.itemCreation.withItem(item.Id, refreshed => scope.valid(refreshed, ordinal, true));
            return;
          }
          await scope.withPath(claim.identityPath, async replaced => {
            if (replaced && idKey(replaced.Id) !== idKey(claim.Id)) {
              await scope.forget(replaced);
              replaced.ParentId = EMPTY_ID;
              await this.library.deleteItem(replaced, { DeleteFileLocation: false }, parent, false);
              await scope.removed(replaced);
            }
          });
          additions.set(entity, ordinal);
          await scope.valid(entity, ordinal, true);
        });
        childProcessed();
      }
      progress(8);
      await scope.captureAlternatePaths();
      let currentRoots: Awaited<ReturnType<typeof loaded.rootFolderResolveArgs>> | undefined;
      await scope.eachRemoval(async item => {
        if (item.CanDelete === false || item.IsRoot) return;
        if (parent.Type === 'AggregateFolder') {
          // A configuration change can publish a physical root after discovery
          // and before the repository captures its current children.
          currentRoots ??= await loaded.rootFolderResolveArgs(false);
          if (currentRoots.complete === false || currentRoots.files.some(file => file.IsDirectory && sameNativePath(file.Path, item.Path))) return;
        }
        if (VIDEO_TYPES.has(item.Type)) {
          if (item.Path && await scope.hasAlternate(item.Path)) return;
          if (item.PrimaryVersionId == null && !nonemptyId(item.OwnerId)) {
            const deferred = await scope.primaryFor(item.LocalAlternateVersions ?? [], async (_primary, slot) => {
              item.ParentId = EMPTY_ID;
              await scope.defer(item, slot);
              return true;
            });
            if (deferred) return;
          }
        }
        if (isFileProtocol(item)) {
          await scope.removed(item); item.ParentId = EMPTY_ID;
          await this.library.deleteItem(item, { DeleteFileLocation: false }, parent, false);
        }
      });
      const created = await this.#createDiscoveredChildren(additions, parent, scope, signal);
      await scope.eachDeferred(async (oldPrimary, newPrimary) => {
        await this.#promoteVersion(newPrimary, signal);
        await this.linkedChildReferences.reroute(oldPrimary.Id, newPrimary.Id);
        await this.#transferVersions(oldPrimary, newPrimary, signal);
        oldPrimary.LocalAlternateVersions = []; oldPrimary.LinkedAlternateVersions = [];
        await this.library.deleteItem(oldPrimary, { DeleteFileLocation: false }, parent, false);
      });
      await scope.eachDemotion(async oldPrimary => {
        if (!VIDEO_TYPES.has(oldPrimary.Type) || nonemptyId(oldPrimary.OwnerId) || !oldPrimary.Path) return;
        await scope.primaryFor([oldPrimary.Path], async newPrimary => {
          await this.#promoteVersion(newPrimary, signal);
          // Transfer owned versions first so clearing the old arrays cannot
          // orphan-delete their rows from under the new primary.
          await this.#transferVersions(oldPrimary, newPrimary, signal);
          oldPrimary.LocalAlternateVersions = []; oldPrimary.LinkedAlternateVersions = [];
          setPrimaryVersion(oldPrimary, newPrimary.Id); oldPrimary.OwnerId = newPrimary.Id;
          await this.#updateVersion(oldPrimary, signal);
          await this.linkedChildReferences.reroute(oldPrimary.Id, newPrimary.Id);
        });
      });
      await scope.reattach(this.reattach, signal);
      progress(9);
      progress(10);
      throwIfAborted(signal);
      const children = needsChildren ? await scope.accessible() : null;
      if (children) this.#trackRelease(() => children.close());
      return { created, children };
    }));
  }

  async #validateSubFolders(children: MetadataChildSequence | null,
    { collectionType, signal, reportProgress }: Pick<AdmittedValidationOptions, 'collectionType' | 'signal' | 'reportProgress'>) {
    if (!children) throw new TypeError('Library work requires an owned counted sequence, worker and observers.');
    await this.scheduler.enqueue(children, (folder, progress) => this.validateChildren(folder, {
      collectionType, signal, recursive: true, refreshChildMetadata: false, allowRemoveRoot: false,
      reportProgress: progress
    }), { signal, reportProgress: value => this.#progress(reportProgress, value),
      predicate: child => child?.IsFolder === true, onError: error => this.#report(error) });
  }

  async validateChildren(parent: NativeItemEntity | null | undefined, { collectionType, signal, recursive = false,
    refreshChildMetadata = true, allowRemoveRoot = false, reportProgress = () => {}, ...metadataRefreshOptions }: FolderValidationOptions = {}) {
    const cleanups: OwnershipCleanup[] = [];
    let failure: unknown, failed = false;
    return this.#ownership.run(cleanups, () => this.loadContext.withScope(async () => {
      try { if (parent) this.#retain(parent);
        return await this.#validateChildren(parent, { collectionType, signal, recursive,
          refreshChildMetadata, allowRemoveRoot, reportProgress, ...metadataRefreshOptions });
      } catch (error) { failure = error; failed = true; throw error; }
      finally {
        const errors: unknown[] = [];
        for(const cleanup of cleanups.reverse())try{await cleanup();}catch(error){errors.push(error);}
        try {
          const linkedChildren = this.loadContext.linkedChildren;
          if (linkedChildren == null) throw new TypeError(`Cannot read properties of ${linkedChildren} (reading 'flushReleases')`);
          await linkedChildren.flushReleases();
        } catch(error) { errors.push(error); }
        if(errors.length) {
          const error = new AggregateError(failed?[failure,...errors]:errors,'Folder validation ownership cleanup failed.',failed?{cause:failure}:undefined);
          if (failed) for (const key of ['code', 'status', 'statusCode']) {
            const value = failureProperty(failure, key);
            if (value !== undefined) Object.assign(error, { [key]: value });
          }
          throw error;
        }
      }
    }));
  }

  async #validateChildren(parent: NativeItemEntity | null | undefined, { collectionType, signal, recursive,
    refreshChildMetadata, allowRemoveRoot, reportProgress, ...metadataRefreshOptions }: AdmittedValidationOptions) {
    // Playlist and CollectionFolder override validation with a completed task.
    // The outer Folder wrapper still clears children, without touching the
    // filesystem, persistence, refresh lifecycle, progress or cancellation.
    if (['Playlist', 'CollectionFolder'].includes(itemType(parent)) && parent?.IsFolder === true) {
      releaseCachedFolderChildren(parent);
      return Object.freeze({ created: Object.freeze([]), resolved: Object.freeze([]), skipped: false });
    }
    if (!isPhysicalFolder(parent)) {
      throw new TypeError('Folder validation requires a persisted physical folder.');
    }
    if (recursive !== false && recursive !== true) throw new TypeError('Folder validation recursive mode must be a boolean.');
    if (refreshChildMetadata !== false && refreshChildMetadata !== true) {
      throw new TypeError('Folder validation child metadata mode must be a boolean.');
    }
    if (typeof reportProgress !== 'function') throw new TypeError('Folder validation progress reporting must be a function.');
    const refreshOptions: MetadataRefreshOptions = metadataRefreshOptions;
    if (signal !== undefined) refreshOptions.signal = signal;
    const progress = (value: number) => {
      this.#progress(reportProgress, value);
      if (recursive) this.refreshes.reportProgress(parent, value);
    };
    if (recursive) this.refreshes.reportStarted(parent);
    try {
      if (recursive) await this.#assertAcyclic(parent);
      // Native checks an empty or inaccessible top-level root before observing
      // the request token. BoxSet and the collections root are exempt unless
      // the caller explicitly asks to apply the root-removal guard to them.
      if (!await this.#isAccessibleTopParent(parent, allowRemoveRoot)) {
        return Object.freeze({ created: Object.freeze([]), resolved: Object.freeze([]), skipped: true });
      }
      throwIfAborted(signal);
      // Native completes resolution and reads current children without the
      // request token, then observes cancellation after reporting phase 7.
      // Retrieval failures return before that second cancellation boundary.
      let resolution: FolderResolution | null;
      try {
        const { root, collectionContext } = await this.#collectionContext(parent, collectionType);
        resolution = await this.#resolve(parent, root, collectionContext, () => {
          progress(5);
          progress(5.5);
        });
        if (resolution != null) progress(6);
      }
      catch (error) {
        this.#report(error);
        return Object.freeze({ created: Object.freeze([]), resolved: Object.freeze([]), skipped: true });
      }
      if (resolution == null) return Object.freeze({ created: Object.freeze([]), resolved: Object.freeze([]), skipped: true });
      if (!resolution.additionsOnly && resolution.withheldPaths.length > 0) {
        throw new StorageError('not-supported', 'Folder validation cannot persist a partial sibling batch with withheld paths.');
      }
      const container = !resolution.additionsOnly && ['Series', 'MusicAlbum'].includes(itemType(parent));
      const options = { signal, allowRemoveRoot, progress, needsChildren: recursive || refreshChildMetadata && !container };
      const { created, children } = resolution.additionsOnly
        ? await this.#validateConfirmedAdditions(parent, resolution.claims, options)
        : await this.#reconcileChildren(parent, resolution, options);
      if (recursive) await this.#validateSubFolders(children, {
        collectionType,
        signal,
        reportProgress: progress => {
          const value = 10 + progress * 0.4;
          this.#progress(reportProgress, value);
          this.refreshes.reportProgress(parent, value);
        }
      });
      if (refreshChildMetadata) {
        this.#progress(reportProgress, 50);
        if (recursive) this.refreshes.reportProgress(parent, 50);
        const progress = (inner: number) => {
          const value = 50 + inner * 0.5;
          this.#progress(reportProgress, value);
          if (recursive) this.refreshes.reportProgress(parent, value);
        };
        if (container) {
          await this.metadataScanner.refreshContainer(parent.Id, refreshOptions, { reportProgress: progress });
        } else {
          if (!children) throw new TypeError('Metadata child traversal requires an owned accessible child sequence.');
          await this.metadataScanner.refreshAccessibleChildren(children, refreshOptions,
            { recursive, reportProgress: progress });
        }
      }
      return Object.freeze({ created: Object.freeze(created), resolved: resolution.claims });
    } finally {
      if (recursive) this.refreshes.reportCompleted(parent);
      releaseCachedFolderChildren(parent);
    }
  }
}
