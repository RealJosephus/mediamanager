import {randomUUID} from 'node:crypto';
import {quoteIdentifier as q} from '../database/model.js';
import {createMetadataChildren} from './metadata-children.js';
import {createNativeItemCohort} from './native-item-cohort.js';
import {acquireNativeItemLinkOwner} from './native-item-entity.js';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { EMPTY_ID, VIDEO_TYPES, idKey, nonemptyId, sameId, libraryError } from './records.js';
import { dropDeletionTables, ItemDeletionScope } from './item-deletion-scope.js';
import { invalidateVideoParent } from './video-version-discovery.js';
import { loadLiveItemContext, updateLiveItemRepository, setPrimaryVersion as setPrimary } from './live-item-repository.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { ItemUpdateType } from '../metadata/save-manager.js';
import { prepareItemSourceDeletion, siblingMediaParts, sourceFileErrorCode } from './item-source-deletion.js';
import { resolveVideoVersionLinks } from './video-version-relations.js';
import { byNameMetadataCategory, isOwnedByNameMetadataPath } from './identity.js';
import { failureProperty } from '../core/operation-failure.js';
import { normalizePath } from '../storage/paths.js';
import type { MetadataLogger } from '../metadata/contracts.js';
import type { MetadataExistingImageRow } from '../metadata/images.js';
import type { MetadataStore } from '../metadata/persistence.js';
import type { MetadataUpdateHost } from '../metadata/update-host.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { ChannelReadAccess, ChannelService } from './channel-service.js';
import type { ExternalDataManager } from './external-data.js';
import type { ItemCreationService } from './item-creation-service.js';
import type { LinkedChildReferenceService } from './linked-child-reference-service.js';
import type { MetadataChildSequence } from './metadata-child-sequence.js';
import type { MetadataChildrenLibrary } from './metadata-children.js';
import type { createMetadataContextLoader, LibraryMetadataContext } from './metadata-context.js';
import type { NativeItemCohort } from './native-item-cohort.js';
import type { NativeItemEntity, NativeItemLease } from './native-item-entity-contracts.js';

export type ItemDeletionGenerationScope = <Result>(operation: () => Result) => Result | Promise<Awaited<Result>>;
type DeletionPlan = Parameters<ItemDeletionScope['persistPlan']>[0];
type DeletionPublisher = Parameters<ItemDeletionScope['persistPlan']>[1]['publishDeletedPage'];
type DeletionPaths = ReturnType<ItemDeletionServices['loadContext']['capturePathScope']>;
type DeletionAccess = Pick<ChannelReadAccess, 'deleteItem'>;
type DiscItem = NativeItemEntity & { AdditionalParts: readonly unknown[] };
type DiscLayout = { stacked: boolean };
type StoredSnapshot = Readonly<Record<string, unknown>>;
interface DeletionContext extends LibraryMetadataContext {
  sourceSnapshot?: StoredSnapshot;
  internalSourcePath?: string;
  discLayout?: DiscLayout;
}
interface DeletionContextOptions {
  allowDirectoryDisc?: boolean;
  cleanupOnly?: boolean;
  relatedVersion?: boolean;
  parent?: NativeItemEntity | null;
  deleteFileLocation?: boolean;
}
interface ItemDeletionOptions {
  DeleteFileLocation?: boolean;
  DeleteFromExternalProvider?: boolean;
  PreserveContainingDirectory?: boolean;
}
interface ItemDeletionServices {
  store: MetadataStore;
  library: MetadataChildrenLibrary & { reportItemRemoved(item: NativeItemEntity, parent?: NativeItemEntity | null): unknown };
  loadContext: ReturnType<typeof createMetadataContextLoader>;
  itemCreation: Pick<ItemCreationService, 'linkedChildren' | 'getItemById' | 'unregisterItem' | 'retainedRepositorySnapshot'
    | 'recordRepositorySnapshot' | 'retainItem' | 'withItem' | 'registerItem'>;
  updates: Pick<MetadataUpdateHost, 'update'>;
  externalData: Pick<ExternalDataManager, 'deleteInternalItemFiles' | 'deleteItemFiles'>;
  linkedChildReferences: Pick<LinkedChildReferenceService, 'reroute'>;
  vfs?: VirtualFileSystem;
  metadataVfs?: VirtualFileSystem | null;
  identityMap?: Pick<IdentityAccessMap, 'resolve'> & Partial<Pick<IdentityAccessMap, 'boundPath'>>;
  withStorageGeneration?: ItemDeletionGenerationScope;
  channelManager?: Pick<ChannelService, 'admitOperation'>;
  logger?: Partial<MetadataLogger>;
  now?(): string;
}

const conflict = () => Object.assign(new Error('The item changed before deletion.'), { code: 'metadata-conflict', status: 409 });
const genericFileLeafTypes = new Set(['Audio', 'AudioBook', 'Book']);
const generalMediaItemTypes = new Set([
  'Series', 'Season', 'BoxSet', 'Playlist', 'LiveTvProgram', 'LiveTvChannel', 'Channel', 'MusicAlbum', 'Photo', 'PhotoAlbum'
]);
const exactFileSourceTypes = new Set([...genericFileLeafTypes, 'LiveTvProgram', 'Photo']);
const generalItemType = (type: string) => generalMediaItemTypes.has(type) || Boolean(byNameMetadataCategory(type));
const structuralFolderTypes = new Set(['CollectionFolder', 'AggregateFolder', 'UserRootFolder', 'UserView', 'PlaylistsFolder']);
const discTypes: ReadonlySet<unknown> = new Set(['Dvd', 'BluRay']);
const fileVideoTypes: ReadonlySet<unknown> = new Set(['VideoFile', 'Iso']);

function pathApi(value: string) {
  return /^[A-Za-z]:[\\/]|^\\\\/.test(value) ? path.win32 : path.posix;
}

const sameOptionalId = (left: unknown, right: unknown) => !nonemptyId(left) && !nonemptyId(right) || sameId(left, right);

function directoryDiscStateMatches(item: NativeItemEntity, snapshot: StoredSnapshot | undefined, stored: unknown): item is DiscItem {
  if (snapshot?.IsFolder !== item.IsFolder || snapshot?.IsInMixedFolder !== item.IsInMixedFolder
    || !sameOptionalId(snapshot?.OwnerId, item.OwnerId)
    || !sameOptionalId(snapshot?.PrimaryVersionId, item.PrimaryVersionId)
    || !sameOptionalId(snapshot?.ChannelId, item.ChannelId)) return false;
  if ((!discTypes.has(item.VideoType) && !fileVideoTypes.has(item.VideoType))
    || Boolean(failureProperty(stored, 'IsShortcut')) !== Boolean(item.IsShortcut)
    || failureProperty(stored, 'IsPlaceHolder') === true || item.IsPlaceHolder === true
    || !Array.isArray(item.AdditionalParts) || !Array.isArray(item.LocalAlternateVersions)
    || !Array.isArray(item.LinkedAlternateVersions)
    || !Array.isArray(failureProperty(stored, 'AdditionalParts')) || !isDeepStrictEqual(failureProperty(stored, 'AdditionalParts'), item.AdditionalParts)
    || !Array.isArray(failureProperty(stored, 'LocalAlternateVersions')) || !isDeepStrictEqual(failureProperty(stored, 'LocalAlternateVersions'), item.LocalAlternateVersions)
    // This JsonIgnore list is hydrated from LinkedChildren, not Data.
    || Object.hasOwn(Object(stored), 'LinkedAlternateVersions') && !Array.isArray(failureProperty(stored, 'LinkedAlternateVersions'))) return false;
  return true;
}

function directoryDiscLayout(item: DiscItem): DiscLayout | null {
  if (item.IsFolder === true || typeof item.Path !== 'string' || item.Path === ''
    || item.IsFileProtocol !== true || item.IsInMixedFolder === true
    || nonemptyId(item.OwnerId) || nonemptyId(item.ChannelId)) return null;
  if (item.AdditionalParts.length === 0) return { stacked: false };
  if (siblingMediaParts(item).length !== item.AdditionalParts.length) return null;
  const seen: unknown[] = [item.Path];
  for (const part of item.AdditionalParts) {
    if (seen.some(value => ordinalIgnoreCaseEquals(value, part))) return null;
    seen.push(part);
  }
  return { stacked: true };
}

function versionArray<Version>(versions: readonly Version[] | null | undefined): readonly Version[] {
  if (versions == null) throw new TypeError(`Cannot read properties of ${versions} (reading 'filter')`);
  return versions;
}

function withoutLinkedVersion(versions: NativeItemEntity['LinkedAlternateVersions'], id: string) {
  return versionArray(versions).filter(link => {
    if (link == null) throw new TypeError(`Cannot read properties of ${link} (reading 'ItemId')`);
    return !sameId(link.ItemId, id);
  });
}

/** DeleteItem keeps repository promotion, file cleanup and SQL deletion as
 * separate boundaries. Its logical children determine cache/events; the
 * persistence service independently expands its ParentId/OwnerId closure. */
export class ItemDeletionService {
  declare readonly store: ItemDeletionServices['store'];
  declare readonly library: ItemDeletionServices['library'];
  declare readonly loadContext: ItemDeletionServices['loadContext'];
  declare readonly itemCreation: ItemDeletionServices['itemCreation'];
  declare readonly updates: ItemDeletionServices['updates'];
  declare readonly externalData: ItemDeletionServices['externalData'];
  declare readonly linkedChildReferences: ItemDeletionServices['linkedChildReferences'];
  declare readonly vfs: ItemDeletionServices['vfs'];
  declare readonly metadataVfs: ItemDeletionServices['metadataVfs'];
  declare readonly identityMap: ItemDeletionServices['identityMap'];
  declare readonly withStorageGeneration: ItemDeletionGenerationScope;
  declare readonly channelManager: ItemDeletionServices['channelManager'];
  declare readonly logger: NonNullable<ItemDeletionServices['logger']>;
  declare readonly now: NonNullable<ItemDeletionServices['now']>;
  constructor({ store, library, loadContext, itemCreation, updates, externalData, linkedChildReferences,
    vfs, metadataVfs = vfs, identityMap, withStorageGeneration = operation => operation(), channelManager, logger = {},
    now = () => new Date().toISOString() }: ItemDeletionServices) {
    if (!store || !library || !itemCreation || !updates || !externalData || typeof loadContext !== 'function'
      || !linkedChildReferences || typeof linkedChildReferences.reroute !== 'function') {
      throw new TypeError('Item deletion requires mapped persistence, metadata and live entities.');
    }
    Object.assign(this, { store, library, loadContext, itemCreation, updates, externalData,
      linkedChildReferences, vfs, metadataVfs, identityMap, withStorageGeneration, channelManager, logger, now });
  }

  async #context(item: NativeItemEntity, { allowDirectoryDisc = false, cleanupOnly = false, relatedVersion = false,
    parent, deleteFileLocation }: DeletionContextOptions = {}): Promise<DeletionContext> {
    const dbOnly = deleteFileLocation === false;
    if (!['Folder', ...VIDEO_TYPES, ...genericFileLeafTypes].includes(item.Type) && !generalItemType(item.Type)
      && !((dbOnly || cleanupOnly) && structuralFolderTypes.has(item.Type))) {
      throw libraryError(501, 'Deletion of this native item type is not implemented.');
    }
    const loaded: DeletionContext = await loadLiveItemContext(item, this, { allowRetainedItem: true, includeChildren: false });
    try {
    const snapshot = loaded.sourceSnapshot;
    // Folder.ValidateChildren clears ParentId before its DB-only deletion.
    // MusicArtist.IsFolder then becomes false, even for a persisted physical
    // artist. Only the matching captured parent authorizes this transient.
    const removedPhysicalArtist = item.Type === 'MusicArtist' && snapshot?.IsFolder === true
      && item.IsFolder === false && nonemptyId(snapshot.ParentId) && !nonemptyId(item.ParentId)
      && parent?.IsFolder === true && sameId(snapshot.ParentId, parent.Id) && deleteFileLocation === false;
    let stored: unknown;
    try { stored = JSON.parse(String(snapshot?.Data ?? '{}')); } catch { stored = null; }
    if (generalItemType(item.Type)) {
      if ((snapshot?.IsFolder !== item.IsFolder && !removedPhysicalArtist)
        || snapshot?.IsInMixedFolder !== item.IsInMixedFolder
        || snapshot?.IsVirtualItem !== item.IsVirtualItem
        || !sameOptionalId(snapshot?.OwnerId, item.OwnerId)
        || !sameOptionalId(snapshot?.PrimaryVersionId, item.PrimaryVersionId)
        || !sameOptionalId(snapshot?.ChannelId, item.ChannelId)) {
        throw libraryError(501, 'Deletion of this native item with a changed source shape is not implemented.');
      }
    }
    if (byNameMetadataCategory(item.Type)) {
      const accessedByName = item.Type !== 'MusicArtist' || (!nonemptyId(item.ParentId) && !removedPhysicalArtist);
      if (item.IsInMixedFolder || item.IsVirtualItem || (accessedByName && nonemptyId(item.OwnerId))
        || nonemptyId(item.PrimaryVersionId) || nonemptyId(item.ChannelId)) {
        throw libraryError(501, 'Deletion of this native by-name item shape is not implemented.');
      }
      if (accessedByName) {
        if (typeof loaded.metadataPath !== 'string' || loaded.metadataPath === '') {
          throw libraryError(501, 'Deletion of a by-name item requires the isolated metadata root.');
        }
        const api = pathApi(loaded.metadataPath);
        if (!item.IsFileProtocol || typeof item.Path !== 'string' || !isOwnedByNameMetadataPath(item.Type, loaded.metadataPath, item.Path)) {
          throw libraryError(501, 'Deletion of this by-name item requires its isolated instance metadata directory.');
        }
        const location = await loaded.imageAssets.resolve(item.Path);
        if (!location.localPath || api.resolve(location.localPath) !== api.resolve(item.Path)) {
          throw libraryError(501, 'Deletion of this by-name item requires isolated instance state.');
        }
        loaded.internalSourcePath = item.Path;
      } else if ((!item.IsFolder && !removedPhysicalArtist) || (!dbOnly && !cleanupOnly && !loaded.context.accessPath)) {
        throw libraryError(501, 'Deletion of this physical music artist requires mapped folder storage.');
      }
    }
    if (genericFileLeafTypes.has(item.Type)) {
      if (item.IsFolder === true
        || snapshot?.IsInMixedFolder !== item.IsInMixedFolder
        || !sameOptionalId(snapshot?.OwnerId, item.OwnerId)
        || !sameOptionalId(snapshot?.ChannelId, item.ChannelId)
        || Boolean(failureProperty(stored, 'IsShortcut')) !== Boolean(item.IsShortcut)) {
        throw libraryError(501, 'Deletion of this native file item shape is not implemented.');
      }
    }
    if (VIDEO_TYPES.has(item.Type)) {
      if (snapshot?.IsVirtualItem !== item.IsVirtualItem
        || !sameOptionalId(snapshot?.ChannelId, item.ChannelId)
        || Boolean(failureProperty(stored, 'IsPlaceHolder')) !== Boolean(item.IsPlaceHolder)
        || item.IsPlaceHolder && failureProperty(stored, 'VideoType') !== item.VideoType) {
        throw libraryError(501, 'Deletion of this native video with a changed source shape is not implemented.');
      }
      const directoryDisc = !item.IsPlaceHolder && (discTypes.has(item.VideoType)
        || discTypes.has(failureProperty(stored, 'VideoType')));
      if (directoryDisc) {
        if (cleanupOnly) {
          if (snapshot?.IsFolder !== item.IsFolder
            || Boolean(failureProperty(stored, 'IsShortcut')) !== Boolean(item.IsShortcut)
            || !sameOptionalId(snapshot?.OwnerId, item.OwnerId)
            || !sameOptionalId(snapshot?.PrimaryVersionId, item.PrimaryVersionId)) {
            throw libraryError(501, 'Deletion of this native video with a changed source shape is not implemented.');
          }
          // Folder deletion cleans captured descendants' metadata and rows.
          // Only the requested parent contributes source deletion paths.
          return loaded;
        }
        if (!directoryDiscStateMatches(item, snapshot, stored)) {
          throw libraryError(501, 'Deletion of this native video with a changed source shape is not implemented.');
        }
        await this.store.run(async db => {
          const plan = await resolveVideoVersionLinks(db, item, { reversePath: loaded.reversePath });
          const project = (links: readonly { ChildId: string | null; ChildType: number }[]) =>
            links.map(link => [idKey(link.ChildId), link.ChildType]);
          if (loaded.versionLinks == null) throw new TypeError(`Cannot read properties of ${loaded.versionLinks} (reading 'filter')`);
          const links = loaded.versionLinks.filter(link => link.ChildType === 2 || link.ChildType === 3);
          const incoming = await db.rows('LinkedChildren', { where: { ChildId: item.Id }, whereIn: { ChildType: [2, 3] } });
          if (plan == null) throw new TypeError("Cannot read properties of null (reading 'links')");
          if (!isDeepStrictEqual(project(plan.links), project(links))
            || incoming.some(link => !sameId(link.ParentId, item.PrimaryVersionId))) {
            throw libraryError(501, 'Deletion of a disc with inconsistent version relationships is not implemented.');
          }
        });
        // Version promotion and missing-version cleanup only need metadata
        // context; they do not authorize deleting the related source tree.
        // Video.GetDeletePaths uses the live VideoType even if the stored row still names a disc.
        if (relatedVersion || !discTypes.has(item.VideoType)) return loaded;
        // Episodes use their IsFolder value for the source path. Mixed videos
        // inherit BaseItem's file-system lookup and metadata sidecar enumeration.
        if (allowDirectoryDisc && item.IsFolder === false && item.IsFileProtocol && !item.IsShortcut
          && (item.Type === 'Episode' || item.IsInMixedFolder === true && item.AdditionalParts.length === 0
            && !nonemptyId(item.OwnerId) && !nonemptyId(item.ChannelId))) return loaded;
        const discLayout = allowDirectoryDisc && !item.IsShortcut && !item.IsPlaceHolder
          ? directoryDiscLayout(item) : null;
        if (!discLayout) {
          if (dbOnly) return loaded;
          throw libraryError(501, 'Deletion of this native disc source requires its isolated directory lifecycle.');
        }
        return { ...loaded, discLayout };
      }
      // STRM, ISO and placeholder files use the ordinary local Path deletion rules.
      // ShortcutPath is a playback target and never a source deletion path.
      if (!dbOnly && !cleanupOnly && !fileVideoTypes.has(item.VideoType)
        && !(item.IsPlaceHolder && discTypes.has(item.VideoType))) {
        throw libraryError(501, 'Deletion of this native video source requires its resolver lifecycle.');
      }
    }
    return loaded;
    } catch(error) {
      try { await loaded.dispose(); }
      catch(cleanup) {
        if (error == null) throw new TypeError(`Cannot read properties of ${error} (reading 'message')`);
        const message = failureProperty(error, 'message');
        throw new AggregateError([error, cleanup], message === undefined ? undefined : `${message}`, { cause: error });
      }
      throw error;
    }
  }

  async #update(item: NativeItemEntity) {
    await updateLiveItemRepository<NativeItemEntity, DeletionPaths, LibraryMetadataContext, MetadataExistingImageRow[]>(
      item, { ...this, updateReason: ItemUpdateType.MetadataEdit });
  }

  deleteItems(idsPlan: DeletionPlan, scope: ItemDeletionScope, publishDeletedPage: DeletionPublisher) {
    return scope.persistPlan(idsPlan, { now: this.now, publishDeletedPage });
  }

  async #sourceDeletion(item: NativeItemEntity, loaded: DeletionContext, {
    hasSameDirectoryPeerVersion = false,
    preserveContainingDirectory = false,
  } = {}) {
    if (['BoxSet', 'Playlist'].includes(item.Type) && loaded.context.localPath) {
      const localRoot = loaded.context.localRoot;
      if (typeof localRoot !== 'string' || localRoot === '') {
        throw libraryError(501, 'Managed folder source deletion requires isolated instance data.');
      }
      const api = pathApi(localRoot);
      const managedRoot = item.Type === 'BoxSet' && loaded.context.managedCollectionDirectoryRoot;
      const root = managedRoot ? api.resolve(managedRoot)
        : api.resolve(localRoot, item.Type === 'Playlist' ? 'playlists' : 'collections');
      const scopeRelative = api.relative(api.resolve(localRoot), root);
      if (scopeRelative === '..' || scopeRelative.startsWith(`..${api.sep}`) || api.isAbsolute(scopeRelative)) {
        throw libraryError(501, 'Managed collection source root must remain in isolated instance state.');
      }
      const target = api.resolve(loaded.context.localPath), relative = api.relative(root, target);
      if (!relative || relative === '..' || relative.startsWith(`..${api.sep}`) || api.isAbsolute(relative)) {
        throw libraryError(501, 'Managed folder source deletion requires its isolated item directory.');
      }
      // The local path projection comes from this item's native Path.
      const location = await loaded.imageAssets.resolve(item.Path!);
      if (!location.localPath || api.resolve(location.localPath) !== target) {
        throw libraryError(501, 'Managed collection source deletion requires isolated instance state.');
      }
      return this.#stateSourceDeletion(loaded, item.Path!);
    }
    const ownedOrExtra = VIDEO_TYPES.has(item.Type) && (nonemptyId(item.OwnerId) || item.ExtraType != null);
    const mixed = !item.IsFolder && (Boolean(item.IsInMixedFolder) || hasSameDirectoryPeerVersion || ownedOrExtra || preserveContainingDirectory);
    // Episode.GetDeletePaths always names its own Path, including non-mixed
    // episodes. Other Video types name the containing directory when non-mixed.
    // Playlist inherits IsFolder=true even when its Path is a file. Native
    // GetDeletePaths uses the actual file-system entry, not that getter.
    let playlistFile = false;
    if (item.Type === 'Playlist') {
      try {
        if (this.vfs == null) throw new TypeError(`Cannot read properties of ${this.vfs} (reading 'stat')`);
        const accessPath = loaded.context.accessPath;
        playlistFile = (await this.vfs.stat(accessPath ?? normalizePath(accessPath))).kind === 'file';
      } catch (error) { if (sourceFileErrorCode(error) !== 'not-found') throw error; }
    }
    const fileLeaf = exactFileSourceTypes.has(item.Type) || mixed || item.Type === 'Episode' || playlistFile;
    const itemAccessPath = loaded.context.accessPath;
    const targetsContainingDirectory = itemAccessPath && !fileLeaf && !item.IsFolder
      && !(loaded.discLayout && !loaded.discLayout.stacked);
    const accessPath = targetsContainingDirectory ? path.posix.dirname(itemAccessPath) : itemAccessPath;
    const ownedPartAccessPaths: string[] = [];
    if (itemAccessPath && (fileLeaf || targetsContainingDirectory) && this.identityMap) {
      // An item-ID binding moves only its own source. A part's native path
      // must independently map into that same physical directory.
      for (const identityPath of siblingMediaParts(item)) {
        try { ownedPartAccessPaths.push(this.identityMap.resolve({ identityPath })); }
        catch (error) { if (sourceFileErrorCode(error) !== 'not-found') throw error; }
      }
    }
    return prepareItemSourceDeletion({
      item, accessPath, vfs: this.vfs, metadataVfs: this.metadataVfs,
      fileLeaf, mixed, actualSourceKind: genericFileLeafTypes.has(item.Type)
        || VIDEO_TYPES.has(item.Type) && item.Type !== 'Episode' && item.IsInMixedFolder === true,
      containingDirectory: targetsContainingDirectory
        ? { itemAccessPath, stackedDisc: Boolean(loaded.discLayout?.stacked), itemBound: Boolean(this.identityMap?.boundPath?.(item.Id)) }
        : null,
      ownedPartAccessPaths,
    });
  }

  async #stateSourceDeletion(loaded: DeletionContext, sourcePath: string) {
    let info;
    try { info = await loaded.imageAssets.stat(sourcePath); }
    catch (error) { if (sourceFileErrorCode(error) === 'not-found') return async () => {}; throw error; }
    return info.kind === 'directory'
      ? () => loaded.imageAssets.deleteDirectory(sourcePath)
      : () => loaded.imageAssets.delete(sourcePath);
  }

  deleteItem(item: NativeItemEntity | null | undefined, options: ItemDeletionOptions = {}, parent?: NativeItemEntity | null,
    _notifyParentItem = true, channelAccess?: DeletionAccess) {
    // A primary Video reads its alternate identities from SQL. Its live arrays
    // may already be empty, and a missing external alternate is recursively
    // deleted with fresh native options whose provider flag defaults to true.
    const consumesVersions = item != null && VIDEO_TYPES.has(item.Type) && !nonemptyId(item.PrimaryVersionId) && !nonemptyId(item.OwnerId);
    const ownChannels = !channelAccess && (item?.SourceType === 'Channel' && options.DeleteFromExternalProvider !== false || consumesVersions)
      ? this.channelManager?.admitOperation() : undefined;
    let task: Promise<void>;
    try { task = this.withStorageGeneration(() => this.#deleteItem(item, options, parent, true, undefined, channelAccess ?? ownChannels)); }
    catch (error) { task = Promise.reject(error); }
    return Promise.resolve(task).finally(() => ownChannels?.release());
  }

  async #deleteItem(item: NativeItemEntity | null | undefined, options: ItemDeletionOptions,
    parent: NativeItemEntity | null | undefined, allowDirectoryDisc = false,
    validatedVersionContext?: DeletionContext, channelAccess?: DeletionAccess) {
    if (item == null) throw new TypeError('DeleteItem requires a native item.');
    return this.store.serializeWrites(async database => {
      const contexts = new Set<DeletionContext>(), owners: NativeItemLease[] = [];
      const keep = (value: DeletionContext) => { contexts.add(value); return value; };
      let children: MetadataChildSequence | null | undefined, cohort: NativeItemCohort | undefined;
      let scope: ItemDeletionScope | undefined, failure: unknown;
      const logical=q('mm_delete_logical_'+randomUUID().replaceAll('-',''));
      owners.push(acquireNativeItemLinkOwner(item));
      try{
      if (item.SourceType === 'Channel') {
        if (options.DeleteFromExternalProvider !== false) {
          if (!channelAccess?.deleteItem) throw libraryError(501, 'Channel provider deletion requires an admitted channel operation.');
          try { await channelAccess.deleteItem(item); }
          catch (error) {
            if (sourceFileErrorCode(error) !== 'invalid-channel-argument') throw error;
          }
        }
        options.DeleteFileLocation = false;
      }
      const loaded = validatedVersionContext ?? keep(await this.#context(item, {
        allowDirectoryDisc, parent, deleteFileLocation: options.DeleteFileLocation
      }));
      if (parent === undefined) {
        const owner = nonemptyId(item.OwnerId) ? await this.itemCreation.getItemById(item.OwnerId) : null;
        parent = owner ?? (nonemptyId(item.ParentId) ? await this.itemCreation.getItemById(item.ParentId) : null);
      }
      if(parent)owners.push(acquireNativeItemLinkOwner(parent));
      const factory=createMetadataChildren({store:this.store,library:this.library,linkedChildren:this.itemCreation.linkedChildren,
        configuration:loaded.globalOptions,libraryOptions:loaded.libraryOptions});
      if(item.IsFolder)children=await factory.recursive(item,{includeLinkedChildren:false});
      cohort=await createNativeItemCohort({linkedChildren:this.itemCreation.linkedChildren});
      await database.client.query(`CREATE TEMP TABLE ${logical}("Ordinal" bigint PRIMARY KEY,"Key" text NOT NULL)`);
      await database.client.query(`INSERT INTO ${logical} VALUES(0,$1)`,[idKey(item.Id)]);
      let ordinal=0n;
      if(children)for await(const page of children.pages())for(const child of page){
        // Native deletion consumes the captured Children entity directly. A
        // same-ID manager cache entry cannot replace its name, path or data.
        const context=await this.#context(child,{cleanupOnly:true});let childFailure: unknown;
        try {await cohort.capture(child,{ordinal:++ordinal});await database.client.query(`INSERT INTO ${logical} VALUES($1,$2)`,[ordinal,idKey(child.Id)]);}
        catch(error){childFailure=error;throw error;}
        finally {
          try {await context.dispose();}
          catch (cleanup) {
            if (childFailure) {
              const message = failureProperty(childFailure, 'message');
              throw new AggregateError([childFailure, cleanup], message === undefined ? undefined : `${message}`, { cause: childFailure });
            }
            throw cleanup;
          }
        }
      }
      await children?.close();children=null;
      const captured = cohort;
      const eachChild = async (operation: (child: NativeItemEntity) => unknown) => {
        for (let after = 0n; ;) {
          const page = await captured.page({ after, limit: 128 });
          try {
            if (!page.entries.length) return;
            for (const entry of page.entries) await operation(entry.item);
            after = page.entries[page.entries.length - 1].Ordinal;
          } finally { await page.release(); }
        }
      };
      const childFiles = (operation: (child: NativeItemEntity, context: LibraryMetadataContext) => unknown) =>
        eachChild(child => this.loadContext.withContext(child.Id, { draft: child, includeChildren: false }, context => operation(child, context)));
      const idsPlan={text:`SELECT "Key",min("Ordinal") AS "Ordinal" FROM ${logical} GROUP BY "Key"`,values:[]};
      scope = new ItemDeletionScope({ store: this.store, database });
      await scope.capturePlan(idsPlan);
      // Disc extras use the same SQL OwnerId closure as ordinary videos.
      // They are not logical Folder children and receive no separate deletion events.
        const existingPrimary = nonemptyId(item.PrimaryVersionId) ? await this.itemCreation.getItemById(item.PrimaryVersionId) : null;
        let existingPrimaryLoaded = null;
        if (existingPrimary && VIDEO_TYPES.has(existingPrimary.Type)) {
          owners.push(acquireNativeItemLinkOwner(existingPrimary));
          existingPrimaryLoaded = keep(await this.#context(existingPrimary, { relatedVersion: true }));
        }
        const links = VIDEO_TYPES.has(item.Type) ? await database.rows('LinkedChildren', { where: { ParentId: item.Id }, whereIn:{ChildType:[2,3]},
          orderBy: [{ column: 'SortOrder', direction: 'ASC' }] }) : [];
        const alternateIds = new Map(links.filter(link => link.ChildType === 2).map(link => [idKey(link.ChildId), link.ChildId]));
        const localIds = new Set(alternateIds.keys());
        for (const link of links) if (link.ChildType === 3 && !alternateIds.has(idKey(link.ChildId))) alternateIds.set(idKey(link.ChildId), link.ChildId);
        const alternates = [];
        for (const id of alternateIds.values()) {
          const alternate = await this.itemCreation.getItemById(id);
          if (alternate && VIDEO_TYPES.has(alternate.Type)){owners.push(acquireNativeItemLinkOwner(alternate));alternates.push({item:alternate,loaded:keep(await this.#context(alternate,{relatedVersion:true}))});}
        }
        if (!isDeepStrictEqual((await database.rows('BaseItems', { where: { Id: item.Id } }))[0], loaded.snapshot)) throw conflict();
        const isPrimaryVideo = VIDEO_TYPES.has(item.Type) && !nonemptyId(item.PrimaryVersionId) && !nonemptyId(item.OwnerId);
        const surviving = [], missing = [];
        const peerVersions: { item: NativeItemEntity; loaded: DeletionContext }[] = [];
        if (isPrimaryVideo) {
          for (const alternate of alternates) {
            // ManagedFileSystem.FileExists returns false for non-file protocols
            // such as HTTP. Do not feed those identity paths into the VFS: they
            // are missing alternates for DeleteItem's purposes, not mount paths.
            const exists = alternate.item.Path && alternate.item.IsFileProtocol && alternate.loaded.context.accessPath
              ? await alternate.loaded.exists(alternate.loaded.context.accessPath) : false;
            if (alternate.item.Path && !exists) missing.push(alternate);
            else surviving.push(alternate);
          }
        } else if (VIDEO_TYPES.has(item.Type)) {
          peerVersions.push(...alternates);
          if (existingPrimary) {
            const primaryLinks = await database.rows('LinkedChildren', {
              where: { ParentId: existingPrimary.Id },
              whereIn: { ChildType: [2, 3] },
              orderBy: [{ column: 'SortOrder', direction: 'ASC' }],
            });
            const seenPeers = new Set<string>([idKey(item.Id), idKey(existingPrimary.Id), ...alternates.map(entry => idKey(entry.item.Id))]);
            for (const link of primaryLinks) {
              const peerKey = idKey(link.ChildId);
              if (seenPeers.has(peerKey)) continue;
              seenPeers.add(peerKey);
              const peer = await this.itemCreation.getItemById(link.ChildId);
              if (peer && VIDEO_TYPES.has(peer.Type)) {
                peerVersions.push({ item: peer, loaded: keep(await this.#context(peer, { relatedVersion: true })) });
              }
            }
          }
        }
        const itemAccessDir = loaded.context.accessPath ? path.posix.dirname(loaded.context.accessPath) : null;
        const sameContainingDir = (peerItem: NativeItemEntity | null, peerLoaded: DeletionContext | null) => {
          if (itemAccessDir && peerLoaded?.context?.accessPath) {
            return path.posix.dirname(peerLoaded.context.accessPath) === itemAccessDir;
          }
          if (typeof item.Path === 'string' && typeof peerItem?.Path === 'string') {
            const api = pathApi(item.Path);
            return ordinalIgnoreCaseEquals(api.dirname(item.Path), api.dirname(peerItem.Path));
          }
          return false;
        };
        const hasSameDirectoryPeerVersion = VIDEO_TYPES.has(item.Type) && (
          surviving.some(entry => sameContainingDir(entry.item, entry.loaded))
          || peerVersions.some(entry => sameContainingDir(entry.item, entry.loaded))
          || Boolean(existingPrimary && sameContainingDir(existingPrimary, existingPrimaryLoaded))
        );
        const deleteSource = loaded.internalSourcePath ? await this.#stateSourceDeletion(loaded, loaded.internalSourcePath)
          : options.DeleteFileLocation && item.IsFileProtocol && !nonemptyId(item.ChannelId)
            ? await this.#sourceDeletion(item, loaded, {
              hasSameDirectoryPeerVersion,
              preserveContainingDirectory: options.PreserveContainingDirectory === true,
            }) : null;
        if (isPrimaryVideo) {
          for (const {item:alternate,loaded:alternateContext} of missing) {
            setPrimary(alternate, null); alternate.OwnerId = EMPTY_ID;
            alternate.LocalAlternateVersions = []; alternate.LinkedAlternateVersions = [];
            // These native in-memory resets intentionally precede persistence.
            // Reuse a disc's validated context owned by this call, without
            // granting source deletion or rejecting deliberate version changes.
            const discContext = !alternate.IsPlaceHolder && discTypes.has(alternate.VideoType)
              ? alternateContext : undefined;
            await this.#deleteItem(alternate, { DeleteFileLocation: false }, undefined, false, discContext, channelAccess);
          }
          if (surviving.length) {
            const primary = surviving[0].item; setPrimary(primary, null); primary.OwnerId = EMPTY_ID;
            const missingPaths = missing.map(entry => entry.item.Path).filter((value): value is string => typeof value === 'string' && value.length > 0);
            const missingIds = new Set(missing.map(entry => idKey(entry.item.Id)));
            const mergedLocal = [...versionArray(item.LocalAlternateVersions), ...versionArray(primary.LocalAlternateVersions)];
            const seenLocal: string[] = [];
            primary.LocalAlternateVersions = mergedLocal.filter(value => {
              if (value == null || ordinalIgnoreCaseEquals(value, primary.Path) || missingPaths.some(p => ordinalIgnoreCaseEquals(value, p))) return false;
              if (seenLocal.some(existing => ordinalIgnoreCaseEquals(existing, value))) return false;
              seenLocal.push(value);
              return true;
            });
            const mergedLinked = [...withoutLinkedVersion(item.LinkedAlternateVersions, primary.Id), ...withoutLinkedVersion(primary.LinkedAlternateVersions, primary.Id)];
            const seenLinked = new Set<string>([idKey(item.Id), idKey(primary.Id), ...missingIds]);
            primary.LinkedAlternateVersions = mergedLinked.filter(entry => {
              const entryId = entry?.ItemId ? idKey(entry.ItemId) : null;
              if (entryId && seenLinked.has(entryId)) return false;
              if (entryId) seenLinked.add(entryId);
              return true;
            });
            await this.#update(primary);
            await this.linkedChildReferences.reroute(item.Id, primary.Id);
            for (const { item: alternate } of surviving.slice(1)) {
              setPrimary(alternate, primary.Id); alternate.OwnerId = localIds.has(idKey(alternate.Id)) ? primary.Id : EMPTY_ID;
              await this.#update(alternate);
            }
          }
        } else if (VIDEO_TYPES.has(item.Type) && nonemptyId(item.PrimaryVersionId)) {
          await this.linkedChildReferences.reroute(item.Id, item.PrimaryVersionId);
          const primary = existingPrimary;
          if (primary && VIDEO_TYPES.has(primary.Type)) {
            primary.LinkedAlternateVersions = withoutLinkedVersion(primary.LinkedAlternateVersions, item.Id);
            await this.#update(primary);
          }
        }

        await this.externalData.deleteInternalItemFiles(item,{loaded});
        await childFiles((child,context)=>this.externalData.deleteInternalItemFiles(child,{loaded:context}));
        await deleteSource?.();
        item.ParentId = EMPTY_ID;
        await this.externalData.deleteItemFiles(item,{loaded});
        await childFiles((child,context)=>this.externalData.deleteItemFiles(child,{loaded:context}));
        await this.deleteItems(idsPlan,scope,async page=>{
          const logicalIds = new Set((await database.client.query<{ Key: string }>(
            `SELECT "Key" FROM ${logical} WHERE "Key"=ANY($1::text[])`, [page.map(row => row.Key)])).rows.map(row => row.Key));
          for(const {Key:id,WasCacheable:cacheable} of page)if(logicalIds.has(id)||!cacheable)this.itemCreation.unregisterItem(id);
        });
        invalidateVideoParent(parent);
        // Native DeleteItem emits Removed even when notifyParentItem is false.
        await eachChild(child=>this.library.reportItemRemoved(child,item));
        this.library.reportItemRemoved(item, parent);
      } catch(error){failure=error;throw error;} finally {
        const errors: unknown[]=[];for(const loaded of contexts)try{await loaded.dispose();}catch(error){errors.push(error);}
        for(const owner of owners)try{owner.release();}catch(error){errors.push(error);}
        for(const cleanup of [()=>children?.close(),()=>cohort?.release(),()=>scope?.close(),
          ()=>dropDeletionTables(database, logical),()=>this.itemCreation.linkedChildren.flushReleases()]){
          try{await cleanup();}catch(error){errors.push(error);}
        }
        if (errors.length) {
          const message = failureProperty(failure, 'message');
          throw new AggregateError(failure ? [failure, ...errors] : errors,
            message == null ? 'Deletion resources failed to release.' : `${message}`, failure ? { cause: failure } : undefined);
        }
      }
    });
  }
}
