import {cloneNativeItemValue} from './native-item-value.js';
import {nativeTextBytes,decodeNativeTextBytes} from '../database/native-text.js';
import {nativeTextSql} from '../database/native-text-sql.js';
import { idKey, sameId, nonemptyId, libraryError, MIN_DATE, mapRecord,
  VIDEO_TYPES } from './records.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { defaultLibraryOptions, createVirtualPathExpander, createVirtualPathReverser } from './options.js';
import { projectStream } from './media-streams.js';
import { nativeGuid } from '../users/native.js';
import { readUserData } from '../sessions/user-data.js';
import type { mediaSources } from './dto.js';
import path from 'node:path';
import { nativePersonIdentity } from './identity.js';
import { MetadataImageAssets } from '../metadata/image-assets.js';
import { substituteNfoImagePath } from './path-substitution.js';
import { itemParentalRating, comparisonItemRating, preferredMetadataCountryBeforeFolders } from './parental-rating.js';
import { resolveSeries } from './series-reference.js';
import { createMetadataChildren } from './metadata-children.js';
import { nativeContainingFolderPath, nativeFileName, nativeFileNameWithoutExtension, nativeContainsSubPath,
  setNativePlaylistFileState } from './native-path.js';
import { nativeItemDescriptor, acquireNativeItemLinkOwner, copyNativeItemState } from './native-item-entity.js';
import { observeCollectionEdit } from './collection-edit.js';
import { attachMetadataSortCache, metadataSortName } from '../metadata/sort-cache.js';
import { probeFileChanged } from '../storage/probe-lifecycle.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { parentChainForItem } from './collection-membership.js';
import { getNewItemId } from '../core/identity.js';
import { readNativeImageRows } from '../database/native-relation-order.js';
import { itemSupportsAncestors } from './item-relations.js';
import { rebasedMetadataPath } from '../metadata/by-name-path.js';
import { internalFolderTypes, requiresInternalFolderRefresh } from '../metadata/internal-folder-refresh.js';
import { RootFolderFileData, nativeFileSystemPathsEqual } from './root-folder-file-data.js';
import { physicalCollectionFolders } from './collection-physical-folders.js';
import { clrTrim } from '../metadata/whitespace.js';
import { supportsOwnedItems, searchesContainingFolderForExtras } from './owned-items.js';
import { resolveVideoVersionLinks } from './video-version-relations.js';
import { VideoVersionDiscovery } from './video-version-discovery.js';
import { rootCollectionType } from './root-collection-type.js';
import { configuredItemType, overridesFor } from './scan-context.js';
import { OwnedExtraDiscovery } from './owned-extra-discovery.js';
import { detectUdfDiscType } from '../storage/udf-disc-type.js';
import { stateOwnedFiles, stateIgnoreFileAccess } from './state-owned-files.js';
import { DotIgnoreRule } from './dot-ignore-rule.js';
import { loadPostgresMetadataRows, loadPostgresPageGraph,
  loadPostgresRowsByIds, queryPostgresPlaylistLibraryRoots } from './postgres-library-query.js';
import { quoteIdentifier as q } from '../database/model.js';
import { readMetadataRelationships } from '../metadata/metadata-baseline.js';
import { failureProperty } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresRuntimeTables } from '../database/postgres-contracts.js';
import type { NativeItemRow } from '../database/postgres-item-query-contracts.js';
import type { MetadataLogger, MetadataPerson } from '../metadata/contracts.js';
import type { MetadataRelationships } from '../metadata/metadata-baseline.js';
import type { ImageWriteAssets, MetadataImageRow } from '../metadata/images.js';
import type { MetadataLoadOptions, MetadataLibraryRuntimeOptions, MetadataPathScope } from '../metadata/loaded-context.js';
import type { MetadataLookup, MetadataRefreshLoaded, MetadataRefreshLoader } from '../metadata/refresh-host.js';
import type { MetadataStore } from '../metadata/persistence.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { StorageRequest } from '../storage/contracts.js';
import type { PhysicalFolderState } from './collection-physical-folders.js';
import type { LibraryState } from './records.js';
import type { MetadataChildrenLibrary } from './metadata-children.js';
import type { NativeItemEntity, NativeItemLease, NativeLinkSession } from './native-item-entity-contracts.js';
import type { PostgresLinkedChildrenStore } from './postgres-linked-children.js';
import type { LibraryOptions } from './options.js';
import type { ExternalDataManager } from './external-data.js';
import type { SeriesNamingContext } from '../metadata/series-lifecycle.js';
import type { MetadataChildSequence } from './metadata-child-sequence.js';

type Awaitable<Value> = Value | PromiseLike<Value>;
export type MetadataLibraryState = LibraryState<PostgresDatabase> & PhysicalFolderState & { liveUserRoot?: NativeItemEntity | null };
type LoadedState = MetadataLibraryState;
type DisposeOptions = { session?: NativeLinkSession | null };
export interface MetadataLibraryLoadOptions {
  baseRows: readonly object[];
  expandPath?: PathTransform;
  includeUserData?: boolean;
  includeFolderLinks?: boolean;
  includeLinkGraph?: boolean;
}
type ContextLibrary = Omit<MetadataRefreshLoader['library'], 'load' | 'getCollectionFolders'> &
  Omit<MetadataChildrenLibrary, 'load' | 'getCollectionFolders'> & Parameters<typeof rootCollectionType<LoadedState>>[0] & {
    options: MetadataLibraryRuntimeOptions;
    rootHost?: { userRootFolder?: NativeItemEntity | null } | null;
    load(db: PostgresDatabase, user: null, options: MetadataLibraryLoadOptions): Promise<LoadedState>;
    getCollectionFolders(item: NativeItemEntity, state?: LoadedState): Awaitable<ContextItem[]>;
    bindChannelAccess(item: NativeItemEntity, state: LoadedState): unknown;
    getLiveMediaSources(item: NativeItemEntity): ReturnType<typeof mediaSources>;
  };
type ScopeImageAssets = MetadataImageAssets | ImageWriteAssets;
type PathTransform = ReturnType<typeof createVirtualPathExpander>;
type ContextConfiguration = NonNullable<MetadataLibraryRuntimeOptions['configuration']> &
  MetadataRefreshLoaded['globalOptions'] & { DisplaySpecialsWithinSeasons?: boolean | null };
export type LoaderReference = string | { Id: string } | null;
type ContextFileMetadata = (signal?: AbortSignal) => ReturnType<NonNullable<MetadataRefreshLoaded['fileSystemMetadata']>>;
export type LibraryContextOptions = Omit<MetadataLoadOptions, 'paths'> & { paths?: CapturedPathScope; forItemSave?: boolean };
type ConsumerPathScope = Omit<MetadataPathScope, 'imageAssets'> & { imageAssets: ImageWriteAssets };
type ResolverPath = { Path?: string | null; Id?: string | null };
type ContextStore = MetadataStore;
interface ContextLoaderOptions {
  store: ContextStore;
  library: ContextLibrary;
  fileSystem?: StorageFileSystem;
  linkedChildren?: PostgresLinkedChildrenStore;
  spoolRoot?: string | null;
  vfs?: VirtualFileSystem;
  identityMap?: IdentityAccessMap;
  metadataIdentityMap?: Pick<IdentityAccessMap, 'resolve'>;
  configuration?: ContextConfiguration;
  contextExtensions?(): readonly Readonly<Record<string, unknown>>[];
  metadataConfiguration?: MetadataRefreshLoaded['metadataConfiguration'];
  videoPathResolver?: ConstructorParameters<typeof VideoVersionDiscovery>[0]['resolveFile'];
  extraPathResolver?: ConstructorParameters<typeof OwnedExtraDiscovery>[0]['resolveFile'];
  ignoreRule?: DotIgnoreRule;
  externalData?: ExternalDataManager;
  logger?: MetadataLogger & { warn?(message: string, ...args: unknown[]): unknown };
}
type CapturedPathScope<Assets extends ScopeImageAssets = MetadataImageAssets> = Omit<MetadataPathScope, 'imageAssets'> & { imageAssets: Assets };
interface CaptureOptions<Assets extends ScopeImageAssets> { imageAssets?: Assets; fileSystem?: StorageFileSystem }
interface RelationScope {
  active: boolean;
  contexts: Set<MetadataRefreshLoaded>;
  pending: Set<Promise<unknown>>;
}
interface ContextItem extends NativeItemEntity {
  VideoType?: string | number | null;
  ExtraType?: string | number | null;
  IsInMixedFolder?: boolean;
  IsAccessedByName?: boolean;
  DateModified?: string | null;
  IsFileProtocol?: boolean;
  SupportsLocalMetadata?: boolean;
  SourceType?: string | null;
  MetadataLanguage?: string | null;
  MetadataCountryCode?: string | null;
  PreferredMetadataLanguage?: string | null;
  PreferredMetadataCountryCode?: string | null;
  DisplayOrder?: string | null;
}
export interface LibraryProviderContext {
  fileSystem?: StorageFileSystem;
  linkedChildren?: PostgresLinkedChildrenStore;
  spoolRoot?: string | null;
  expandPath: PathTransform;
  capturePathScope: MetadataRefreshLoaded['capturePathScope'];
  people: MetadataPerson[];
  images: MetadataImageRow[];
  mediaStreams: ReturnType<typeof projectStream>[];
  tracks: [] | (() => Awaitable<MetadataChildSequence>);
  albums: [] | (() => Awaitable<MetadataChildSequence>);
  userData: null;
  getUserData(item: NativeItemEntity, id: string): Promise<Awaited<ReturnType<typeof readUserData>> | null>;
  readonly saveMetadataHidden: boolean;
  substituteImagePath(value: string | null | undefined): unknown;
  collectionFolderIds: string[];
  accessPath?: string | null;
  localPath?: string | null;
  localRoot?: string | null;
  managedCollectionDirectoryRoot?: string | null;
  seriesPath?: string | null;
  imageAssets?: MetadataImageAssets;
  getPeople?(current: NativeItemEntity): Awaitable<MetadataPerson[]>;
  fileSystemMetadata?: ContextFileMetadata;
  findMetadataItemByPath?(path: string | null | undefined, isFolder: boolean | null): Awaitable<NativeItemEntity | null>;
  playlistLibraryRoots?(): Awaitable<readonly string[]>;
  playlistFileExists?(path: string | null | undefined): Awaitable<boolean>;
}
type InitializedProviderContext = LibraryProviderContext & Required<Pick<LibraryProviderContext, 'imageAssets' | 'getPeople'>>;
export interface CaptureLibraryPaths {
  (): CapturedPathScope;
  (options: { imageAssets: ImageWriteAssets }): ConsumerPathScope;
}
export type LibraryMetadataContext = Omit<MetadataRefreshLoaded, 'context' | 'loadDraftContext' | 'capturePathScope'> & Pick<SeriesNamingContext, 'resolveSeries' | 'resolveSeason'> & {
  context: InitializedProviderContext;
  capturePathScope: CaptureLibraryPaths;
  loadDraftContext(item: NativeItemEntity): Promise<LibraryMetadataContext>;
  libraryOptions: MetadataRefreshLoaded['libraryOptions'] & Pick<LibraryOptions, 'AutomaticallyAddToCollection'>;
  linkedChildren?: PostgresLinkedChildrenStore;
  snapshot?: NativeItemRow;
  reversePath: PathTransform;
  dispose(options?: DisposeOptions): Promise<void>;
  reloadMetadataContext(reference: LoaderReference, options?: MetadataLoadOptions): Awaitable<LibraryMetadataContext>;
  fileSystem?: StorageFileSystem;
  fileSystemMetadata: ContextFileMetadata;
  exists(path: string | null | undefined): Promise<boolean>;
  imageAssets: MetadataRefreshLoaded['imageAssets'] & Pick<MetadataImageAssets, 'resolve' | 'deleteDirectory' | 'swap'>;
  versionLinks?: readonly PostgresRuntimeTables['LinkedChildren'][];
  season?: NativeItemEntity;
  libraryRuntimeOptions: MetadataPathScope['libraryRuntimeOptions'];
  personIdentity: MetadataPathScope['personIdentity'];
  findMetadataItemByPath: NonNullable<LibraryProviderContext['findMetadataItemByPath']>;
  getMediaSources: ContextLibrary['getLiveMediaSources'];
  getVideoVersionCollectionType(): Awaitable<unknown>;
  getOwnedVideoCollectionType(item?: NativeItemEntity): Awaitable<unknown>;
  videoVersionDiscovery?: VideoVersionDiscovery;
  rootFolderResolveArgs(setLocations?: boolean): ReturnType<RootFolderFileData['resolveArgs']>;
  physicalFolders(enableCache?: boolean): Awaitable<readonly NativeItemEntity[]>;
  adoptVersionItem<Item extends NativeItemEntity>(item: Item): Item;
};
export interface ContextLoaderProperties {
  library: ContextLibrary;
  linkedChildren?: PostgresLinkedChildrenStore;
  capturePathScope(options?: CaptureOptions<never>): CapturedPathScope;
  getPeople(current: NativeItemEntity): Promise<MetadataPerson[]>;
  withContext<Result>(reference: LoaderReference, options: LibraryContextOptions | undefined,
    operation: (loaded: LibraryMetadataContext) => Awaitable<Result>): Promise<Result>;
  withScope<Result>(operation: () => Result): Promise<Awaited<Result>>;
  withDetachedScope<Result>(operation: () => Result): Promise<Awaited<Result>>;
}
export type ContextLoader = ((reference: LoaderReference, options?: LibraryContextOptions) => Promise<LibraryMetadataContext>) & ContextLoaderProperties;
function isInitializedContext(context: LibraryProviderContext): context is InitializedProviderContext {
  return context.imageAssets !== undefined && context.getPeople !== undefined;
}
const present = <Value>(value: Value | null | undefined): value is Value => value != null && value !== '';
const samePath = <Value>(value: Value) => value;

export const metadataFields = ['Cast', 'Genres', 'ProductionLocations', 'Studios', 'Tags', 'Name', 'Overview', 'Runtime', 'OfficialRating'];
const imageTypes = ['Primary', 'Art', 'Backdrop', 'Banner', 'Logo', 'Thumb', 'Disc', 'Box', 'Screenshot', 'Menu', 'Chapter', 'BoxRear', 'Profile'];
const stateLocalXmlTypes = new Set(['BoxSet', 'Playlist']);
const firstText = (values: readonly (string | null | undefined)[]) => values.find(present);
const enumName = (values: readonly string[], value: string | number | null | undefined) => {
  const name = failureProperty(values, String(value));
  return typeof name === 'string' ? name : undefined;
};
const videoTypes = ['VideoFile', 'Iso', 'Dvd', 'BluRay'];
const extraTypes = ['Unknown', 'Clip', 'Trailer', 'BehindTheScenes', 'DeletedScene', 'Interview', 'Scene', 'Sample', 'ThemeSong', 'ThemeVideo', 'Featurette', 'Short'];

function metadataOperationError(errors: readonly unknown[], message: string) {
  if (errors.length === 1) return errors[0];
  const primary = failureProperty(errors[0], 'message');
  return new AggregateError(errors, primary == null ? message : `${primary}`, { cause: errors[0] });
}

export { nativePersonIdentity } from './identity.js';

export function metadataLookup(item: ContextItem, parents: readonly NativeItemEntity[] = []): MetadataLookup {
  const lookup: MetadataLookup = Object.fromEntries(['Path', 'Name', 'OriginalTitle', 'ProviderIds', 'IndexNumber', 'ParentIndexNumber', 'PremiereDate',
    'MetadataCountryCode', 'MetadataLanguage', 'SeriesProviderIds', 'SeasonProviderIds', 'SeriesDisplayOrder', 'IsMissingEpisode',
    'IndexNumberEnd'].map(key => [key, cloneNativeItemValue(item[key])]).concat([['Year', item.ProductionYear]]));
  if (item.Type === 'Movie' && !item.IsInMixedFolder && item.Path) {
    let name = nativeFileName(nativeContainingFolderPath(item));
    if ((item.VideoType === 'VideoFile' || item.VideoType === 'Iso') && ordinalIgnoreCaseEquals(name, nativeFileName(item.Path))) name = nativeFileNameWithoutExtension(name);
    lookup.Name = name;
  }
  if (item.Type === 'Book') lookup.SeriesName = item.SeriesName == null || item.SeriesName === ''
    ? parents[0]?.Name ?? null : item.SeriesName;
  return lookup;
}

export function createMetadataContextLoader(options: ContextLoaderOptions): ContextLoader {
  let { store, library, fileSystem = library?.options.fileSystem, linkedChildren, spoolRoot, vfs, identityMap, metadataIdentityMap = identityMap, configuration = {}, contextExtensions = () => [], metadataConfiguration = { UseFileCreationTimeForDateAdded: true }, videoPathResolver, extraPathResolver, ignoreRule, externalData, logger } = options;
  const currentConfiguration = () => { const { configuration: current = configuration } = options; return current; };
  const currentMetadataConfiguration = () => { const { metadataConfiguration: current = metadataConfiguration } = options; return current; };
  if (!store || !library) throw new TypeError('Metadata context requires a native store and library.');
  const linksFor = (operation: 'load' | 'flushReleases') => {
    if (linkedChildren == null) throw new TypeError(`Cannot read properties of ${linkedChildren} (reading '${operation}')`);
    return linkedChildren;
  };
  const relationScopes = new AsyncLocalStorage<RelationScope>();
  const activeScope = () => {
    const scope = relationScopes.getStore();
    return scope?.active ? scope : null;
  };
  const scopeWork = <Result>(scope: RelationScope | null, operation: () => Result) => {
    let work: Promise<Awaited<Result>>;
    try { work = Promise.resolve(operation()); }
    catch (error) { work = Promise.reject(error); }
    if (scope) {
      scope.pending.add(work);
      const settled = () => scope.pending.delete(work);
      work.then(settled, settled);
    }
    return work;
  };
  function capturePathScope(options?: CaptureOptions<never>): CapturedPathScope;
  function capturePathScope(options: CaptureOptions<ImageWriteAssets>): CapturedPathScope<ImageWriteAssets>;
  function capturePathScope({ imageAssets: accessAssets, fileSystem: scopedFileSystem = fileSystem }: CaptureOptions<ScopeImageAssets> = {}):
    CapturedPathScope<ScopeImageAssets> {
    const configuration = currentConfiguration();
    const programDataPath = library.options.programDataPath;
    const metadataPath = library.options.metadataPath ?? (programDataPath && imageMetadataPath(programDataPath));
    const dataPath = library.options.dataPath ?? (programDataPath && imagePathApiForRoot(programDataPath).join(programDataPath, 'data'));
    const roots = { programDataPath, metadataPath, dataPath };
    const virtualPaths = { programDataPath: programDataPath ?? '', dataPath, metadataPath };
    const expandPath: PathTransform = metadataPath && dataPath ? createVirtualPathExpander(virtualPaths) : samePath;
    const reversePath: PathTransform = metadataPath && dataPath ? createVirtualPathReverser(virtualPaths) : samePath;
    const identityOptions = { ...roots, configuration: {
      EnableCaseSensitiveItemIds: configuration.EnableCaseSensitiveItemIds,
      EnableNormalizedItemByNameIds: configuration.EnableNormalizedItemByNameIds,
    } };
    if (accessAssets && !accessAssets.withMetadataPath) throw new TypeError('accessAssets.withMetadataPath is not a function');
    return { ...roots, expandPath, reversePath, fileSystem: scopedFileSystem,
      libraryRuntimeOptions: { ...library.options, ...roots, expandPath, fileSystem: scopedFileSystem, get configuration() { return currentConfiguration(); } },
      personIdentity: (name: string) => nativePersonIdentity(name, identityOptions),
      imageAssets: accessAssets?.withMetadataPath ? accessAssets.withMetadataPath(metadataPath)
        : new MetadataImageAssets({ fileSystem: scopedFileSystem, vfs, identityMap: metadataIdentityMap, metadataPath }) };
  }
  ignoreRule ??= vfs && identityMap ? new DotIgnoreRule({ vfs, identityMap }) : undefined;
  const videoVersionDiscovery = vfs && identityMap ? new VideoVersionDiscovery({ store, library, vfs, identityMap, ignoreRule, resolveFile: videoPathResolver, externalData, logger }) : undefined;
  const ownedExtraDiscovery = vfs && identityMap ? new OwnedExtraDiscovery({ vfs, identityMap, ignoreRule, resolveFile: extraPathResolver, logger }) : undefined;
  const media = () => {
    if (!vfs) throw new TypeError('Media metadata requires its virtual filesystem.');
    return vfs;
  };
  const mediaIdentity = () => {
    if (!identityMap) throw new TypeError('Media metadata requires its identity map.');
    return identityMap;
  };
  const access = (item: ResolverPath) => mediaIdentity().resolve({ itemId: item.Id, identityPath: item.Path,
    style: /^[A-Za-z]:[\\/]|^\\\\/.test(String(item.Path)) ? 'windows' : 'posix' });
  const exists = async (path: string | null | undefined) => {
    try { return (await media().stat(path ?? '')).kind === 'file'; }
    catch (error) { if (failureProperty(error, 'code') === 'not-found') return false; throw error; }
  };
  // XML calls LibraryManager.GetPeople after its common frame has already
  // reached the sink. Read at that boundary; refresh's initial credits are
  // a different observation and cannot hide a later repository failure.
  const getPeople = (current: NativeItemEntity): Promise<MetadataPerson[]> => {
    const currentPaths = capturePathScope();
    return store.run(async database => {
      const credits = (await database.rows('PeopleBaseItemMap', { where: { ItemId: current.Id } }))
        .sort((left, right) => (left.ListOrder ?? 0) - (right.ListOrder ?? 0));
      const people = credits.length ? await database.rows('Peoples', {
        whereIn: { Id: [...new Set(credits.map(row => row.PeopleId))] } }) : [];
      const identities = people.map(person => currentPaths.personIdentity(person.Name).Id);
      const providerRows = identities.length ? await database.rows('BaseItemProviders', { whereIn: { ItemId: identities } }) : [];
      const personImages = identities.length ? await readNativeImageRows(database, identities) : [];
      return credits.map(credit => {
        const person = people.find(value => sameId(value.Id, credit.PeopleId));
        if (!person) throw new Error('A metadata person relation is missing its person.');
        const personId = currentPaths.personIdentity(person.Name).Id;
        const image = personImages.find(value => sameId(value.ItemId, personId) && value.ImageType === 0);
        return { Name: person.Name, Type: person.PersonType ?? 'Unknown', Role: credit.Role, SortOrder: credit.SortOrder,
          ProviderIds: Object.fromEntries(providerRows.filter(value => sameId(value.ItemId, personId)).map(value => [value.ProviderId, value.ProviderValue])),
          ImagePath: image ? currentPaths.expandPath(image.Path) : null };
      });
    });
  };

  const load = (reference: LoaderReference, { draft, forItemSave = false, collectionRefresh = false,
    paths = capturePathScope() }: LibraryContextOptions = {}): Promise<LibraryMetadataContext> => {
    const owningScope = activeScope();
    const checkEdit = collectionRefresh && draft?.Type === 'BoxSet' ? observeCollectionEdit(draft) : undefined;
    return scopeWork(owningScope, () => store.run(async db => {
    // Capture before awaiting a database session. An actual child operation can
    // pass its own current scope through lookup, creation and hydration.
    const { programDataPath, metadataPath, dataPath, expandPath, reversePath, personIdentity, imageAssets } = paths;
    const scopedFileSystem = paths.fileSystem ?? fileSystem;
    function captureContextPaths(): CapturedPathScope;
    function captureContextPaths(scopeOptions: { imageAssets: ImageWriteAssets }): ConsumerPathScope;
    function captureContextPaths(scopeOptions?: { imageAssets: ImageWriteAssets }) {
      return scopeOptions
        ? capturePathScope({ fileSystem: scopedFileSystem, ...scopeOptions })
        : capturePathScope({ fileSystem: scopedFileSystem });
    }
    const userViewAssets = new MetadataImageAssets({ fileSystem: scopedFileSystem, metadataPath, stateRoots: programDataPath
      ? [imagePathApiForRoot(programDataPath).join(programDataPath, 'root')] : [] });
    const internalAssets = new MetadataImageAssets({ fileSystem: scopedFileSystem, vfs, identityMap, metadataPath,
      stateRoots: [programDataPath && imagePathApiForRoot(programDataPath).join(programDataPath, 'root'), dataPath].filter(present) });
    // Instance-owned XML keeps its own storage mapping even under media roots.
    const stateLocalXmlAssets = new MetadataImageAssets({ fileSystem: scopedFileSystem, metadataPath, stateRoots: [dataPath].filter(present) });
    const managedCollectionAssets = new MetadataImageAssets({ fileSystem: scopedFileSystem, metadataPath,
      stateRoots: [programDataPath, dataPath].filter(present) });
    const instanceIgnoreAssets = new MetadataImageAssets({ fileSystem: scopedFileSystem, metadataPath,
      stateRoots: [programDataPath, dataPath].filter(present) });
    const rootFileData = new RootFolderFileData({ assets: internalAssets, expandPath });
    const stateExtraDiscovery = (assets: MetadataImageAssets) => new OwnedExtraDiscovery({ files: stateOwnedFiles(assets),
      ignoreRule: new DotIgnoreRule({ fileAccess: stateIgnoreFileAccess(instanceIgnoreAssets, ignoreRule?.fileAccess) }),
      classifyIso: (candidate: { identityPath: string; entry: { version?: string | null } }, { signal }: StorageRequest = {}) => detectUdfDiscType(assets, candidate.identityPath,
        { signal, version: candidate.entry.version }),
      resolveFile: extraPathResolver, logger });
    const stateOwnedExtraDiscovery = stateExtraDiscovery(stateLocalXmlAssets);
    const managedCollectionExtraDiscovery = stateExtraDiscovery(managedCollectionAssets);
    let state: LoadedState | undefined, itemOwner: NativeItemLease | undefined;
    let loaded: LibraryMetadataContext | undefined, disposal: Promise<void> | undefined;
    const activeContext = () => {
      if (!loaded) throw new TypeError('The authoritative metadata context has not been loaded.');
      return loaded;
    };
    const disposeContext = (options?: DisposeOptions) => {
      disposal ??= (async () => {
        const errors = [];
        try {
          try { itemOwner?.release(); } catch (error) { errors.push(error); }
          try { await state?.dispose(options); } catch (error) { errors.push(error); }
          try { await linksFor('flushReleases').flushReleases(options); } catch (error) { errors.push(error); }
          if (errors.length) throw metadataOperationError(errors, 'Metadata context release failed.');
        } finally { if (loaded) owningScope?.contexts.delete(loaded); }
      })();
      return disposal;
    };
    try {
    if (reference === null) throw new TypeError("Cannot read properties of null (reading 'Id')");
    const referenceId = typeof reference === 'string' ? nativeGuid(reference) : reference.Id;
    const targetRows = await loadPostgresRowsByIds(db, [referenceId]), targetRow = targetRows[0];
    const collectionPath = collectionRefresh && targetRow?.Type === 'MediaBrowser.Controller.Entities.Movies.BoxSet' && targetRow.Path
      ? expandPath(targetRow.Path) : undefined;
    const preserveCollectionMembers = Boolean(dataPath && collectionPath && nativeContainsSubPath(collectionPath, dataPath,
      { windows: imagePathApiForRoot(collectionPath) === path.win32 }));
    // A queued scan may retain the BoxSet from before a membership edit. Read the
    // current repository frame and membership before refreshing that live receiver.
    const collectionReceiver = preserveCollectionMembers ? draft : undefined;
    if (collectionReceiver) draft = undefined;
    const targetType = draft?.Type ?? String(targetRow?.Type ?? '').split('.').at(-1);
    const targetName = draft?.Name ?? targetRow?.Name;
    // Discovery, hydration and the conflict baseline share this exact observed
    // row. A later edit must be rejected, not adopted as the stale item's base.
    const loadMetadataRows = (database: PostgresDatabase) => loadPostgresMetadataRows(database, referenceId, { targetRows,
      targetType, targetName, configuration: currentConfiguration(), includeChildren:false });
    const loadState = (baseRows: readonly object[]) => library.load(db, null, { baseRows,
      includeFolderLinks:false, includeLinkGraph:false, expandPath });
    // A newly resolved draft has no BaseItems row yet. Seed its bounded
    // relationship frame from the live references so persistence can still
    // derive the physical top parent and TV relationships without loading
    // the catalogue.
    const references = draft ? [draft.ParentId, draft.TopParentId, draft.NativeTopParentId,
      draft.SeasonId, draft.SeriesId, draft.OwnerId, draft.PrimaryVersionId].filter((id): id is string => typeof id === 'string' && Boolean(nonemptyId(id))) : [];
    // The standalone Year has no upward relationships. Collection membership
    // reads the active user root's actual children, even in an empty frame.
    const hostedRoot = library.rootHost?.userRootFolder;
    if (forItemSave && targetType === 'Year' && !targetRows.length && !references.length
      && hostedRoot && sameId(hostedRoot.Id, library.options.userRoot?.Id)) {
      state = await loadState([]);
    }
    const rootOnly = state !== undefined && state.liveUserRoot === hostedRoot;
    if (!rootOnly) {
      await state?.dispose({ session: db });
      let scopedRows = await loadMetadataRows(db);
      if (references.length) {
        const referenceRows = await loadPostgresRowsByIds(db, references);
        scopedRows = await loadPostgresPageGraph(db, referenceRows, scopedRows,
          { includeManualLinks:false });
      }
      state = await loadState(scopedRows);
    }
    if (!state) throw new TypeError('The metadata context has no hydrated library state.');
    const itemState = state;
    const storedItem = state.byId.get(idKey(referenceId));
    if (collectionReceiver && storedItem) {
      // Fetch the entire relation into the private snapshot first. Publishing
      // the unloaded row and only then awaiting its links could expose a
      // transient empty set or undo a concurrent removal on the live object.
      const owner = acquireNativeItemLinkOwner(storedItem);
      try {
        storedItem.LinkedChildren = await linksFor('load').load(db, storedItem.Id);
        checkEdit?.();
        draft = copyNativeItemState(collectionReceiver, storedItem);
      } finally { owner.release(); }
    }
    const item: ContextItem | undefined = draft ?? storedItem;
    if (!item) throw libraryError(404, 'Metadata item not found.');
    itemOwner = acquireNativeItemLinkOwner(item);
    // A supplied live entity owns its loaded, unknown or null link branch.
    // Repository-query entities can deliberately omit links; refreshing that
    // entity must keep unknown distinct from an authoritative empty set.
    if (!draft && nativeItemDescriptor(item.NativeType).family === 'folder') {
      item.LinkedChildren = await linksFor('load').load(db, item.Id);
    }
    const collectionsPath = dataPath && imagePathApiForRoot(dataPath).join(dataPath, 'collections');
    const declaredStateRoot = (filename: string | null | undefined) => typeof filename === 'string' && imagePathApiForRoot(filename).isAbsolute(filename)
      ? [dataPath, programDataPath].filter(present).find(root =>
        nativeFileSystemPathsEqual(filename, root) || nativeContainsSubPath(filename, root)) : undefined;
    // Native FindFolders also selects a direct AggregateFolder child whose
    // path contains DataPath/collections. Only that declared state ancestor
    // and its direct BoxSet directories acquire instance file access.
    const isCollectionRoot = (value: NativeItemEntity | null | undefined) => value?.Path && collectionsPath && declaredStateRoot(value.Path)
      && itemState.byId.get(idKey(value.ParentId))?.Type === 'AggregateFolder'
      && nativeItemDescriptor(value.NativeType).family === 'folder'
      && (nativeFileSystemPathsEqual(value.Path, collectionsPath) || nativeContainsSubPath(collectionsPath, value.Path));
    const managedCollectionRoot = isCollectionRoot(item) || item.Type === 'Folder' && collectionsPath
      && nativeFileSystemPathsEqual(item.Path, collectionsPath);
    const collectionParent = item.Type === 'BoxSet' ? state.byId.get(idKey(item.ParentId)) : undefined;
    const managedCollectionItem = collectionParent && isCollectionRoot(collectionParent) && declaredStateRoot(item.Path) && item.Path != null
      && nativeFileSystemPathsEqual(imagePathApiForRoot(item.Path).dirname(item.Path), collectionParent.Path);
    const localStateAssets = managedCollectionRoot || managedCollectionItem ? managedCollectionAssets : stateLocalXmlAssets;
    const stateLocalItem = stateLocalXmlTypes.has(item.Type) || managedCollectionRoot;
    const byNameStateItem = ['Person', 'Genre', 'MusicGenre', 'Studio', 'Year', 'Channel'].includes(item.Type)
      || item.Type === 'MusicArtist' && item.IsAccessedByName;
    if (draft) { state.items.push(item); state.byId.set(idKey(item.Id), item); library.bindChannelAccess(item, state); }
    const versionLinks = VIDEO_TYPES.has(item.Type) ? await db.rows('LinkedChildren', { where: { ParentId: item.Id },
      orderBy: [{ column: 'SortOrder', direction: 'ASC' }] }) : undefined;
    if (VIDEO_TYPES.has(item.Type)) {
      if (!Object.hasOwn(item, 'LocalAlternateVersions')) item.LocalAlternateVersions = [];
      // JsonIgnore: the serialized dictionary cannot supply this runtime list.
      if (!draft && versionLinks) item.LinkedAlternateVersions = versionLinks.filter(link => link.ChildType === 3)
        .map(link => ({ ItemId: link.ChildId, Type: 3 }));
    }
    // BaseItemMapper hydrates nullable storage dates into nonnullable entity
    // dates. Keep the raw nullable values only in the repository snapshot.
    for (const field of ['DateCreated', 'DateModified', 'DateLastRefreshed', 'DateLastSaved']) item[field] ??= MIN_DATE;
    if ((!vfs || !identityMap) && item.Type !== 'UserView' && !internalFolderTypes.includes(item.Type)
      && !stateLocalItem && !byNameStateItem) throw libraryError(501, 'Media-side metadata requires VFS and an identity map.');
    const parents: NativeItemEntity[] = []; const visited = new Set([idKey(item.Id)]);
    let parentId = item.ParentId;
    while (nonemptyId(parentId) && !visited.has(idKey(parentId))) {
      visited.add(idKey(parentId)); const parent = state.byId.get(idKey(parentId));
      if (!parent) break;
      parents.push(parent); parentId = parent.ParentId;
    }
    const collectionFolders: ContextItem[] = await library.getCollectionFolders(item, state);
    const optionsByLibrary = library.options.libraryOptions;
    const libraryFolder = item.Type === 'CollectionFolder' ? item : collectionFolders.find(entry => entry.Type === 'CollectionFolder');
    const libraryOptions = libraryFolder && (optionsByLibrary instanceof Map ? optionsByLibrary.get(idKey(libraryFolder.Id)) : optionsByLibrary[idKey(libraryFolder.Id)])
      || defaultLibraryOptions();
    const refreshPreferredMetadata = (value: ContextItem, preferred: { parents?: readonly ContextItem[]; collectionFolders?: readonly ContextItem[];
      libraryOptions?: LibraryOptions } = {}) => {
      const preferredParents: readonly ContextItem[] = preferred.parents ?? loaded?.parents ?? parents;
      const preferredCollectionFolders: readonly ContextItem[] = preferred.collectionFolders ?? loaded?.collectionFolders ?? collectionFolders;
      const preferredLibraryOptions = preferred.libraryOptions ?? loaded?.libraryOptions ?? libraryOptions;
      value.MetadataLanguage = firstText([value.PreferredMetadataLanguage, ...preferredParents.map(entry => entry.PreferredMetadataLanguage),
        ...preferredCollectionFolders.map(entry => entry.PreferredMetadataLanguage), preferredLibraryOptions.PreferredMetadataLanguage]) ?? currentConfiguration().PreferredMetadataLanguage;
      value.MetadataCountryCode = firstText([value.PreferredMetadataCountryCode, ...preferredParents.map(entry => entry.PreferredMetadataCountryCode),
        ...preferredCollectionFolders.map(entry => entry.PreferredMetadataCountryCode), preferredLibraryOptions.MetadataCountryCode]) ?? currentConfiguration().MetadataCountryCode;
      return value;
    };
    if (VIDEO_TYPES.has(item.Type)) item.VideoType = enumName(videoTypes, item.VideoType) ?? item.VideoType ?? 'VideoFile';
    item.ExtraType = enumName(extraTypes, item.ExtraType) ?? item.ExtraType;
    if (!draft && item.Type === 'Series') {
      if (item.Data == null) throw new TypeError('Cannot convert undefined or null to object');
      if (!Object.hasOwn(Object(item.Data), 'AirDays')) item.AirDays = [];
    }
    // BaseItem constructs an empty trailer list even when Data omits it.
    // Refresh persistence must retain that default without an empty-provider merge.
    if (!Object.hasOwn(item, 'RemoteTrailers')) item.RemoteTrailers = [];
    item.HomePageUrl = null;
    item.IsFileProtocol = item.Path != null && item.Path !== '' && !/^(?:http|rtsp|rtmp|rtp|ftp|udp)/i.test(item.Path)
      && (!item.Path.includes('://') || /^file:\/\//i.test(item.Path));
    if (!draft && (item.IsFolder || item.Type === 'MusicArtist')) item.DateLastMediaAdded ??= MIN_DATE;
    item.SupportsLocalMetadata = item.IsFileProtocol && item.SourceType !== 'Channel' && item.Type !== 'Photo';
    // A draft may be an existing repository/cache entity, not a new resolver
    // entity. Preserve supplied live locks, but hydrate absent runtime locks
    // from the authoritative relation instead of assuming an empty list.
    if (!Object.hasOwn(item, 'LockedFields')) item.LockedFields =
      (await db.rows('BaseItemMetadataFields', { where: { ItemId: item.Id } })).map(row => metadataFields[row.Id] ?? row.Id);
    refreshPreferredMetadata(item);
    const resolveItemSeries = (value: NativeItemEntity): ContextItem | undefined => resolveSeries(value, itemState.byId) ?? undefined;
    const resolveItemSeason = (value: NativeItemEntity) => {
      const series = resolveItemSeries(value);
      const candidate = nonemptyId(value.SeasonId) ? itemState.byId.get(idKey(value.SeasonId)) : parents.find(entry => entry.Type === 'Season')
        ?? (series && value.ParentIndexNumber != null ? itemState.children(series).find(entry => entry.Type === 'Season' && entry.IndexNumber === value.ParentIndexNumber) : undefined);
      return candidate?.Type === 'Season' ? candidate : undefined;
    };
    const series = resolveItemSeries(item), season = resolveItemSeason(item);
    if (series) Object.assign(item, { SeriesProviderIds: series.ProviderIds, SeriesDisplayOrder: series.DisplayOrder });
    if (season) Object.assign(item, { SeasonProviderIds: season.ProviderIds, SeasonIndexNumber: season.IndexNumber });
    if (item.Type === 'Episode') item.IsMissingEpisode = item.LocationType === 'Virtual';
    const context: LibraryProviderContext = { fileSystem: scopedFileSystem, linkedChildren, spoolRoot, expandPath, capturePathScope: captureContextPaths, people: [], images: [], mediaStreams: [], tracks: [], albums: [], userData: null,
      getUserData: (current, userId) => {
        const id = nativeGuid(userId);
        return store.run(async database => (await database.rows('Users', { where: { Id: id } })).length
          && !current.IsFolder ? readUserData(database, id, current) : null);
      },
      get saveMetadataHidden() { return currentConfiguration().SaveMetadataHidden === true; },
      substituteImagePath: value => substituteNfoImagePath(value, currentConfiguration().PathSubstitutions),
      collectionFolderIds: collectionFolders.map(entry => entry.Id) };
    const refreshMetadataPathContext = async () => {
      delete context.accessPath;
      delete context.localPath;
      delete context.localRoot;
      delete context.managedCollectionDirectoryRoot;
      const identityPath = item.Path;
      if (item.IsFileProtocol && identityPath == null) throw new TypeError('A file item requires its native path.');
      if (item.IsFileProtocol && identityPath != null && byNameStateItem) {
        const location = await imageAssets.resolve(identityPath);
        if (location.localPath) {
          context.localPath = location.localPath;
          context.localRoot = metadataPath;
        } else context.accessPath = location.accessPath;
      } else if (item.IsFileProtocol && identityPath != null && stateLocalItem) {
        try {
          const location = await localStateAssets.resolve(identityPath);
          context.localPath = location.localPath;
          context.localRoot = managedCollectionRoot || managedCollectionItem ? declaredStateRoot(item.Path) : dataPath;
          if (managedCollectionItem && collectionParent) context.managedCollectionDirectoryRoot = collectionParent.Path;
        } catch (error) {
          if (failureProperty(error, 'code') !== 'unmapped-path' || managedCollectionRoot || managedCollectionItem) throw error;
          context.accessPath = access(item);
        }
      } else if (item.IsFileProtocol && identityPath != null && internalFolderTypes.includes(item.Type)) {
        const location = await internalAssets.resolve(identityPath);
        if (location.accessPath) context.accessPath = location.accessPath;
      } else if (item.IsFileProtocol && identityPath != null && item.Type === 'UserView') {
        const location = await userViewAssets.resolve(identityPath);
        if (!location.localPath) throw libraryError(501, 'UserView metadata must use instance state.');
      } else if (item.IsFileProtocol) {
        context.accessPath = access(item);
      }
      context.imageAssets = stateLocalItem && context.localPath ? localStateAssets
        : internalFolderTypes.includes(item.Type) ? internalAssets : item.Type === 'UserView' ? userViewAssets
          : context.accessPath ? imageAssets.forItem(item, context.accessPath) : imageAssets;
      return { accessPath: context.accessPath, localPath: context.localPath, imageAssets: context.imageAssets };
    };
    await refreshMetadataPathContext();
    if (item.Type === 'Playlist') {
      try {
        const playlistFile = context.localPath
          ? await scopedFileSystem?.stat(context.localPath).then(info => info.isFile())
          : (await media().stat(context.accessPath ?? '')).kind === 'file';
        setNativePlaylistFileState(item, playlistFile ?? true);
      } catch {
        // Directory.Exists returns false for an absent path, so a missing path
        // with an extension remains file-shaped and the provider owns the error.
        setNativePlaylistFileState(item, true);
      }
    }
    if (series?.Path && item.Type === 'Season') context.seriesPath = access(series);
    const refreshTvContext = (value: NativeItemEntity) => {
      const series = resolveItemSeries(value), season = resolveItemSeason(value);
      value.SeriesProviderIds = series?.ProviderIds ?? {};
      value.SeriesDisplayOrder = series?.DisplayOrder;
      value.SeasonProviderIds = season?.ProviderIds ?? {};
      return { series, season, lookup: metadataLookup(value, loaded?.parents ?? parents), context: { ...context,
        seriesPath: value.Type === 'Season' && series?.Path ? access(series) : undefined } };
    };
    const relationshipTables = ['BaseItemProviders', 'BaseItemMetadataFields', 'PeopleBaseItemMap', 'BaseItemImageInfos', 'ItemValuesMap'];
    if (itemSupportsAncestors(item)) relationshipTables.push('AncestorIds');
    // Each relation of a new standalone Year requires its BaseItems owner.
    // The save still checks the row and every relation in its transaction.
    const relationships: MetadataRelationships = rootOnly && !db.inTransaction
      ? Object.fromEntries(relationshipTables.map(table => [table, []]))
      : await readMetadataRelationships(db, item.Id, relationshipTables, { checkEmpty: !targetRow });
    const peopleLinks = (relationships.PeopleBaseItemMap ?? []).toSorted((a, b) => (a.ListOrder ?? 0) - (b.ListOrder ?? 0));
    const peopleRows = peopleLinks.length
      ? await db.rows('Peoples', { whereIn: { Id: [...new Set(peopleLinks.map(row => row.PeopleId))] } })
      : [];
    const personItemIds = [...new Set(peopleRows.map(person => personIdentity(person.Name).Id))];
    const missingPersonItemIds = personItemIds.filter(id => !itemState.byId.has(idKey(id)));
    if (missingPersonItemIds.length) {
      const providers = await db.rows('BaseItemProviders', { whereIn: { ItemId: missingPersonItemIds } });
      for (const row of await db.rows('BaseItems', { whereIn: { Id: missingPersonItemIds } })) {
        const personItem = mapRecord(row);
        if (!personItem) continue;
        for (const provider of providers) if (sameId(provider.ItemId, personItem.Id)) {
          if (personItem.ProviderIds == null) throw new TypeError('Person provider IDs require their native dictionary.');
          personItem.ProviderIds[provider.ProviderId] = provider.ProviderValue;
        }
        personItem.Path = expandPath(personItem.Path);
        state.items.push(personItem);
        state.byId.set(idKey(personItem.Id), personItem);
      }
    }
    const imageItemIds = [item.Id, ...personItemIds];
    const imageRows = relationships.BaseItemImageInfos.length || personItemIds.length
      ? await readNativeImageRows(db, imageItemIds) : [];
    context.images = imageRows.filter(row => row.ItemId === item.Id)
      .map(row => ({ ...row, Type: imageTypes[row.ImageType] ?? row.ImageType, Path: expandPath(row.Path) }));
    for (const row of peopleLinks) {
      const person = peopleRows.find(entry => sameId(entry.Id, row.PeopleId));
      if (!person) throw new Error('A metadata person relation is missing its person.');
      const personItem = state.byId.get(idKey(personIdentity(person.Name).Id));
      const image = personItem && imageRows.find(entry => sameId(entry.ItemId, personItem.Id) && entry.ImageType === 0);
      context.people.push({ Name: person.Name, Type: person.PersonType ?? 'Unknown', Role: row.Role, SortOrder: row.SortOrder,
        ProviderIds: { ...personItem?.ProviderIds }, ImagePath: image ? expandPath(image.Path) : null });
    }
    context.getPeople = getPeople;
    const childrenSource=createMetadataChildren({store,library,linkedChildren,get configuration(){return currentConfiguration();},libraryOptions});
    context.tracks=()=>childrenSource.tracks(item);context.albums=()=>childrenSource.albums(item);

    const saveLocalMetadataEnabled = item.SourceType !== 'Channel' && (libraryOptions.SaveLocalMetadata || ['Person', 'Genre', 'MusicGenre', 'Studio', 'Year', 'BoxSet', 'Playlist', 'UserView'].includes(item.Type)
      || item.Type === 'MusicArtist' && item.IsAccessedByName === true);
    const fileSystemMetadata: ContextFileMetadata = async (signal?: AbortSignal) => {
      if (!item.Path) return null;
      try {
        const info = context.accessPath ? await media().stat(context.accessPath, { signal })
          : item.IsFileProtocol ? await (stateLocalItem ? localStateAssets
            : internalFolderTypes.includes(item.Type) ? internalAssets : item.Type === 'UserView' ? userViewAssets : imageAssets).stat(item.Path, { signal }) : null;
        if (!info) return null;
        // The pinned ManagedFileSystem populates times only for FileInfo.
        return { ...info, exists: true, modified: info.kind === 'directory' ? MIN_DATE : info.modified ?? MIN_DATE,
          created: info.kind === 'directory' ? MIN_DATE : info.created ?? MIN_DATE };
      } catch (error) {
        if (failureProperty(error, 'code') !== 'not-found') throw error;
        // GetFileSystemInfo falls back to the opposite FileSystemInfo type
        // after its first existence guess. The missing entry retains MinValue.
        const filename = nativeFileName(item.Path);
        if (filename == null) throw new TypeError('A missing media file requires its native path.');
        const dot = filename.lastIndexOf('.');
        const hasExtension = dot >= 0 && dot < filename.length - 1;
        return { exists: false, kind: hasExtension ? 'directory' : 'file',
          modified: MIN_DATE, created: MIN_DATE, size: 0n };
      }
    };
    context.fileSystemMetadata = fileSystemMetadata;
    const findMetadataItemByPath = async (identityPath: string | null | undefined, isFolder: boolean | null) => {
      if (identityPath == null || identityPath === '') throw Object.assign(new TypeError("Invalid path. (Parameter 'path')"),
        { status: 500 });
      return store.run(async database => {
        const baseItems = `${q(database.schemaName)}.${q('BaseItems')}`;
        const values: unknown[] = [isFolder];
        const pathPredicate = clrTrim(identityPath) === '' ? '' : `AND candidate."Path" = $${values.push(nativeTextBytes(reversePath(identityPath)))}`;
        const result = await database.client.query({
          text: `/* metadata-item-by-path */
            SELECT candidate."Id"
            FROM ${baseItems} candidate
            WHERE ($1::boolean IS NULL OR candidate."IsFolder" = $1)
              ${pathPredicate}
              AND (candidate."OwnerId" IS NULL OR candidate."ExtraType" IS NOT NULL)
              AND (candidate."PrimaryVersionId" IS NULL OR NOT EXISTS (
                SELECT 1
                FROM ${baseItems} primary_item
                WHERE ${nativeTextSql(database.schemaName).guidKey('primary_item."Id"')}
                    = ${nativeTextSql(database.schemaName).guidKey('candidate."PrimaryVersionId"')}
                  AND ${nativeTextSql(database.schemaName).guidKey('primary_item."TopParentId"')}
                    IS NOT DISTINCT FROM ${nativeTextSql(database.schemaName).guidKey('candidate."TopParentId"')}
              ))
            ORDER BY candidate."DateCreated" DESC NULLS LAST,
              candidate."Id" ASC
            LIMIT 1`,
          values,
        });
        const id = result.rows[0]?.Id==null?null:decodeNativeTextBytes(result.rows[0].Id,'runtime');
        if (!id) return null;
        const row = (await loadPostgresRowsByIds(database, [id]))[0];
        if (!row) return null;
        const found = mapRecord(row);
        if (!found) return null;
        found.Path = expandPath(found.Path);
        return found;
      });
    };
    const playlistLibraryRoots = () => store.run(async database => {
      const roots = await queryPostgresPlaylistLibraryRoots(database);
      return roots.map(expandPath);
    });
    const playlistFileExists = async (identityPath: string | null | undefined) => {
      try {
        const accessPath = mediaIdentity().resolve({ identityPath,
          style: /^[A-Za-z]:[\\/]|^\\\\/u.test(String(identityPath)) ? 'windows' : 'posix' });
        return (await media().stat(accessPath)).kind === 'file';
      } catch { return false; }
    };
    Object.assign(context, { findMetadataItemByPath, playlistLibraryRoots, playlistFileExists });
    const physicalFolders = (enableCache = false) => store.run(session =>
      physicalCollectionFolders(item, itemState, { session, enableCache, findByPath: findMetadataItemByPath }));
    const rootFolderResolveArgs = (setLocations?: boolean) => rootFileData.resolveArgs(item, setLocations);
    const requiresRefresh = async () => {
      const rebased = rebasedMetadataPath(item, { metadataPath });
      if (rebased != null && item.Path !== rebased) return true;
      // BaseItem tests the file without the request token. Folder then checks
      // whether a supported cumulative runtime is still missing.
      if (item.Path && item.DateModified && !item.DateModified.startsWith('0001-01-01')) {
        try {
          const info = await fileSystemMetadata();
          if (info?.exists && probeFileChanged(item, info.modified)) return true;
        } catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; }
      }
      const baseRequiresRefresh = ['MusicAlbum', 'MusicArtist'].includes(item.Type) && item.RunTimeTicks == null;
      return internalFolderTypes.includes(item.Type) ? requiresInternalFolderRefresh(item, { baseRequiresRefresh, resolveArgs: rootFolderResolveArgs, physicalFolders }) : baseRequiresRefresh;
    };
    attachMetadataSortCache(item, library.options);
    const versionItemCache = new Map(state.byId);
    if (!isInitializedContext(context)) throw new TypeError('The metadata provider context is incomplete.');
    const initialized: LibraryMetadataContext = { item, context, linkedChildren, preserveCollectionMembers,
      dispose: disposeContext,
      logger, libraryOptions, get globalOptions() { return currentConfiguration(); }, get metadataConfiguration() { return currentMetadataConfiguration(); }, saveLocalMetadataEnabled, exists, relationships, versionLinks, fileSystemMetadata,
      lookup: metadataLookup(item, parents), lookupFor: value => metadataLookup(value, loaded?.parents ?? parents), parents, parent: parents[0], collectionFolders, series, season,
      resolveSeries: resolveItemSeries, resolveSeason: resolveItemSeason, refreshPreferredMetadata, refreshTvContext, requiresRefresh, reversePath, refreshMetadataPathContext, rootFolderResolveArgs, physicalFolders, findMetadataItemByPath,
      sortName: value => metadataSortName(value, library.options),
      metadataChildren:value=>childrenSource.children(value),
      getMediaSources: value => library.getLiveMediaSources(value),
      boxSetLibraryFolderIds:value=>childrenSource.libraryFolderIds(value),
      loadLibraryState:()=>store.run(async database=>{
        const sql=nativeTextSql(database.schemaName),base=`${q(database.schemaName)}.${q('BaseItems')}`;
        const links=`${q(database.schemaName)}.${q('LinkedChildren')}`;
        const baseRows=(await database.client.query<{ Id: Uint8Array }>(`WITH family AS (SELECT $1::text AS key UNION SELECT ${sql.guidKey('"ChildId"')} FROM ${links} WHERE ${sql.guidKey('"ParentId"')}=$1 AND "ChildType"=2)
          SELECT "Id" FROM ${base} WHERE ${sql.guidKey('"OwnerId"')} IN (SELECT key FROM family) OR ${sql.guidKey('"ParentId"')}=$1 OR ${sql.guidKey('"Id"')} IN (SELECT key FROM family)`,[idKey(item.Id)])).rows;
        const selected=await loadPostgresRowsByIds(database,baseRows.map(row=>decodeNativeTextBytes(row.Id,'runtime')));
        const navigation: readonly { Id: string }[] = rootOnly ? await loadMetadataRows(database)
          : itemState.items.map(value => value.NativeRepositoryColumns)
            .filter((row): row is Readonly<Record<string, unknown>> & { Id: string } => typeof row?.Id === 'string');
        return library.load(database,null,{baseRows:await loadPostgresPageGraph(database,selected,navigation,{includeManualLinks:false}),includeLinkGraph:true,expandPath});
      }),
      getLocalAlternateVersionIds: prospectiveItem => store.run(async database => {
        const ids = (await database.rows('LinkedChildren', { where: { ParentId: item.Id, ChildType: 2 },
          orderBy: [{ column: 'SortOrder', direction: 'ASC' }] })).map(link => link.ChildId);
        if (!prospectiveItem) return ids;
        // Preflight both existing references and newly resolved paths before
        // the parent can write files/images or commit its version transaction.
        const plan = await resolveVideoVersionLinks(database, prospectiveItem, { reversePath });
        const known = new Set(ids.map(idKey));
        for (const link of plan?.links ?? []) if (link.ChildType === 2 && !known.has(idKey(link.ChildId))) {
          ids.push(link.ChildId); known.add(idKey(link.ChildId));
        }
        return ids;
      }),
      supportsOwnedItems: () => supportsOwnedItems(item, itemState),
      searchesContainingFolderForExtras: (value = item) => searchesContainingFolderForExtras(value, itemState),
      getNewItemId: (key, typeName) => getNewItemId(key, typeName, { programDataPath: library.options.programDataPath,
        enableCaseSensitiveItemIds: currentConfiguration().EnableCaseSensitiveItemIds }),
      localizedText: key => library.options.localization?.text(key) ?? ({ NameSeasonUnknown: 'Season Unknown', NameSeasonNumber: 'Season {0}' }[key] ?? key),
      libraryRuntimeOptions: paths.libraryRuntimeOptions,
      parentalRating: async (value, drafts) => {
        // Controller child saves observe the parent entity's edits made so far,
        // including fields that have not reached the parent's repository save.
        let ratingState = itemState;
        if (drafts) {
          const byId = new Map(itemState.byId);
          for (const draft of drafts.values()) byId.set(idKey(draft.Id), draft);
          ratingState = { ...itemState, byId, items: itemState.items.map(entry => byId.get(idKey(entry.Id)) ?? entry) };
        }
        if (comparisonItemRating(value, ratingState) == null) return null;
        const earlier = preferredMetadataCountryBeforeFolders(value, ratingState);
        return itemParentalRating(value, ratingState, library.options,
          earlier.found ? [] : await store.run(session => library.getCollectionFolders(value, { ...ratingState, db: session })));
      },
      personIdentity, capturePathScope: captureContextPaths, reloadMetadataContext: loadContext,
      imageAssets: context.imageAssets,
      dataPath, metadataPath, fileSystem: scopedFileSystem,
      videoVersionDiscovery, versionItemCache, adoptVersionItem:value=>itemState.adoptItem(value), loadDraftContext: value => loadContext(value.Id, { draft: value, paths }),
      findOwnedExtras: (currentState, options) => {
        const discovery = context.localPath && stateLocalXmlTypes.has(item.Type)
          ? managedCollectionItem ? managedCollectionExtraDiscovery : stateOwnedExtraDiscovery : ownedExtraDiscovery;
        if (!discovery) throw new TypeError('Owned extras require their registered discovery service.');
        return discovery.find(activeContext(), currentState, options);
      },
      ownedFileExists: (identityPath, nativeType) => exists(access({ Path: identityPath,
        Id: getNewItemId(identityPath, nativeType, { programDataPath: library.options.programDataPath,
          enableCaseSensitiveItemIds: currentConfiguration().EnableCaseSensitiveItemIds }) })),
      getVideoVersionCollectionType: () => parents[0] ? rootCollectionType(library, parents[0], itemState) : null,
      getOwnedVideoCollectionType: async (value = activeContext().item) => {
        const configured = (current: NativeItemEntity, inherit = false) => configuredItemType(current, overridesFor(currentConfiguration()), inherit);
        const direct = configured(value);
        if (direct !== null) return direct;
        const ancestorOverride = configured(value, true);
        if (ancestorOverride !== null) return ancestorOverride;
        const rootType = await rootCollectionType(library, value, itemState);
        if (rootType !== null) return rootType;
        let inherited: unknown = null;
        for (const parent of parentChainForItem(value, itemState)) {
          const parentType = configured(parent);
          if (parentType !== null) inherited = parentType;
        }
        return inherited;
      },
      snapshot: targetRows.find(row => row.Id === item.Id) };
    loaded = initialized;
    // GetUserRootFolder registers a transient singleton without saving it.
    // Its first actual metadata save can insert the canonical root; merely
    // reading virtual folders or cancelling a refresh must not create a row.
    if (!loaded.snapshot && item.Type === 'UserRootFolder' && library.options.userRoot
      && sameId(item.Id, library.options.userRoot.Id)
      && nativeFileSystemPathsEqual(item.Path, library.options.userRoot.Path)) loaded.creationIntent = 'library-save';
    const previewContexts = async (values: readonly NativeItemEntity[]) => {
      const results = await Promise.allSettled(values.map(async value=>activeContext().loadDraftContext(value)));
      const errors = results.filter(result=>result.status==='rejected').map(result=>result.reason);
      if (errors.length) {
        const releases = await Promise.allSettled(results.filter(result=>result.status==='fulfilled').map(async result=>result.value.dispose()));
        errors.push(...releases.filter(result=>result.status==='rejected').map(result=>result.reason));
        throw metadataOperationError(errors, 'Metadata preview failed.');
      }
      return results.filter(result=>result.status==='fulfilled').map(result=>result.value);
    };
    loaded.previewLocalAlternateContexts = async prospectiveItem => {
      const versions = await videoVersionDiscovery?.preview({ ...activeContext(), item: prospectiveItem }) ?? [];
      return previewContexts(versions);
    };
    loaded.previewOwnedPartContexts = async () => {
      const parts = await videoVersionDiscovery?.previewOwnedParts(activeContext()) ?? [];
      return previewContexts(parts);
    };
    const extensions = contextExtensions();
    // A standalone Year save needs its item and relation baselines. Stream
    // hydration is only consumed by the full metadata context or extensions.
    if (!rootOnly || extensions.length !== 0) {
      context.mediaStreams = (await db.rows('MediaStreamInfos', { where: { ItemId: item.Id } })).map(row => projectStream(row, library.options));
    }
    for (const extension of extensions) {
      if (typeof extension.enrich !== 'function') throw new TypeError('extension.enrich is not a function');
      await extension.enrich(loaded);
    }
    owningScope?.contexts.add(loaded);
    return loaded;
    } catch (error) {
      try { await disposeContext({ session: db }); }
      catch (cleanup) { throw metadataOperationError([error, cleanup], 'Metadata context load failed.'); }
      throw error;
    }
    }));
  };
  const withContext = <Result>(reference: LoaderReference, options: LibraryContextOptions | undefined,
    operation: (loaded: LibraryMetadataContext) => Awaitable<Result>) => scopeWork(activeScope(), async () => {
    const loaded = await loadContext(reference, options);
    const errors = [];
    try { return await operation(loaded); }
    catch (error) { errors.push(error); throw error; }
    finally {
      try { await loaded.dispose(); }
      catch (error) { throw metadataOperationError([...errors, error], 'Metadata context consumer failed.'); }
    }
  });
  const withScope = async <Result>(operation: () => Result): Promise<Awaited<Result>> => {
    const inherited = activeScope();
    if (inherited) return scopeWork(inherited, operation);
    const scope: RelationScope = { active: true, contexts: new Set(), pending: new Set() };
    return relationScopes.run(scope, async (): Promise<Awaited<Result>> => {
      const errors = [];
      try { return await operation(); }
      catch (error) { errors.push(error); throw error; }
      finally {
        // Accepted loads and consumers can still finish after the body. Once
        // they drain, a continuation inheriting this ALS value starts a new
        // owner instead of appending contexts to an already disposed scope.
        while (scope.pending.size) await Promise.allSettled([...scope.pending]);
        scope.active = false;
        const failures = [];
        for (const loaded of scope.contexts) try { await loaded.dispose(); } catch (error) { failures.push(error); }
        try { await linksFor('flushReleases').flushReleases(); } catch (error) { failures.push(error); }
        if (failures.length) throw metadataOperationError([...errors, ...failures], 'Metadata relation scope release failed.');
      }
    });
  };
  const withDetachedScope = <Result>(operation: () => Result) => relationScopes.exit(() => loadContext.withScope(operation));
  const loadContext: ContextLoader = Object.assign(load, { library, linkedChildren, getPeople, capturePathScope, withContext, withScope, withDetachedScope });
  return loadContext;
}

const imagePathApiForRoot = (root: string) => /^[A-Za-z]:[\\/]|^\\\\/.test(root) ? path.win32 : path.posix;
function imageMetadataPath(root: string) { return imagePathApiForRoot(root).join(root, 'metadata'); }
