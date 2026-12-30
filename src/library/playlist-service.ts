import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {AsyncLocalStorage} from 'node:async_hooks';
import { getNewItemId } from '../core/identity.js';
import { nativeDate, nativeDateFromUnixNanoseconds, nativeGuid, wireGuid } from '../users/native.js';
import { dtoOptions as selectDtoOptions, projectItem, sortName } from './dto.js';
import { parseQuery } from './query.js';
import { cleanValue, idKey, libraryError, mapRecord, nonemptyId, sameId, unsupported } from './records.js';
import { networkXmlSpool, validateXmlSpoolRoot } from '../metadata/local-xml-sinks.js';
import { validManagedFileName, type MetadataRegistry } from '../metadata/registry.js';
import { canEditPlaylist } from './permissions.js';
import { PlaylistAccessError } from './playlist-access.js';
import { resolvePlaylistMove, resolvePlaylistRemoval } from './postgres-emby-playlist-query.js';
import { buildPostgresPlaylistVisibility, queryPostgresDeletedUserPlaylistBatch,
  queryPostgresPlaylistAccess, queryPostgresPlaylistAccessBatch,
  queryPostgresPlaylistPage, queryPostgresPlaylistShellBatch,
  isManagedPlaylistPath, postgresPlaylistItemExists } from './postgres-playlist-query.js';
import { loadPostgresNavigationRows, loadPostgresPageGraph, loadPostgresRowsByIds } from './postgres-library-query.js';
import { replacePostgresItemAncestors } from './postgres-item-relation-mutation.js';
import { PlaylistFileWriter } from './playlist-file.js';
import {createNativeItemCohort} from './native-item-cohort.js';
import {publishNativeItemLinks,acquireNativeItemLinkOwner} from './native-item-entity.js';
import {playlistStoredLinksPlan,insertPlaylistLinks,newPlaylistLinks,emptyPlaylistLinks,movePlaylistLink} from './postgres-playlist-membership.js';
import {quoteIdentifier as q} from '../database/model.js';
import {decodeNativeTextBytes} from '../database/native-text.js';
import {nativeTextSql} from '../database/native-text-sql.js';
import { ownStorageDirectories } from '../storage/ownership.js';
import { failureProperty, operationFailure } from '../core/operation-failure.js';
import type { DomainStore, DomainWriteOptions } from '../database/domain-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { NativeItemRow } from '../database/postgres-item-query-contracts.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { StorageFileSystem, StorageFileStat } from '../storage/files.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { ChannelReadAccess } from './channel-service.js';
import type { DtoItem, DtoOptions, DtoSelection, DtoUser, ScopedDtoState } from './dto-contracts.js';
import type { ItemCreationService } from './item-creation-service.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { NativeLinkSequence, PostgresLinkedChildrenStore } from './postgres-linked-children.js';
import type { LibraryState } from './records.js';

type Text = string | null | undefined;
type Work<Result> = Result | PromiseLike<Result>;
type PlaylistStore = Pick<DomainStore<PostgresDatabase>, 'run' | 'serializeWrites' | 'transaction'>;
type PlaylistUser = DtoUser | null | undefined;
type PlaylistResources = (() => unknown)[] & { fileSystem?: StorageFileSystem };
type PlaylistQuery = URLSearchParams | Readonly<Record<string, unknown>>;
type PlaylistState<State extends PlaylistState<State>> = ScopedDtoState<State> & Pick<LibraryState<PostgresDatabase>, 'dispose'>;
interface PlaylistLibrary<State extends PlaylistState<State>> {
  options: DtoOptions & {
    fileSystem?: StorageFileSystem;
    libraryOptions?: Parameters<typeof buildPostgresPlaylistVisibility>[2];
    metadataPath?: string | null;
  };
  store: Pick<PlaylistStore, 'run'>;
  channels?: { admitOperation(): ChannelReadAccess };
  itemCreation?: Pick<ItemCreationService, 'getItemById' | 'loadContext'>;
  itemDeletion?: object;
  load(db: PostgresDatabase, user: PlaylistUser, options: {
    signal?: AbortSignal;
    includeUserData?: boolean;
    includeLinkGraph?: boolean;
    baseRows: readonly object[];
    channelAccess?: ChannelReadAccess;
  }): Work<State>;
  getItemList(query: PlaylistQuery, options: { user: PlaylistUser }): Work<readonly DtoItem[]>;
  visitItemList(query: PlaylistQuery, options: { user: PlaylistUser },
    visit: (items: readonly DtoItem[]) => Promise<void>): Work<void>;
  isItemVisible(item: DtoItem, user: PlaylistUser, state: State, options?: {
    skipRelatedNameCheck?: boolean;
    playlistVisibilityChecked?: boolean;
  }): Work<boolean>;
  deleteItem(item: NativeItemEntity, options: { DeleteFileLocation: boolean; DeleteFromExternalProvider: boolean;
    verifyDeletion?: PlaylistDeleteOptions['verifyDeletion'] },
    parent: NativeItemEntity | null | undefined, notifyParentItem: boolean, channelAccess?: ChannelReadAccess): Work<unknown>;
  prefetchPostgresDtos?(items: readonly DtoItem[], state: State, user: PlaylistUser, options: DtoSelection): Work<unknown>;
  reportItemAdded(item: DtoItem, parent?: NativeItemEntity | null): void;
  reportItemUpdated(item: DtoItem, parent?: NativeItemEntity | null, reason?: number): void;
}
type PlaylistItem = DtoItem & { OwnerUserId?: Text; OpenAccess?: boolean };
type OwnedPlaylist = PlaylistItem & { Shares: readonly unknown[] };
type CapturedChildren = Awaited<ReturnType<typeof createNativeItemCohort>>;
type SpoolContents = Awaited<ReturnType<Awaited<ReturnType<typeof networkXmlSpool>>['prepare']>>;
type PlaylistFilePlan = Awaited<ReturnType<PlaylistFileWriter['prepare']>>;
type ExternalTarget = { kind: 'external'; plan: PlaylistFilePlan };
type PlaylistTarget = { kind: 'managed' } | ExternalTarget;
type UserOptions = { user?: PlaylistUser; signal?: AbortSignal };
type PlaylistCondition = { check?: (revision: unknown) => void };
type PlaylistEditOptions = UserOptions & PlaylistCondition & { ownerOnly?: boolean; sharing?: boolean; target?: ExternalTarget };
type PlaylistDeleteOptions = UserOptions & { isApiKey?: boolean; channelAccess?: ChannelReadAccess;
  verifyDeletion?: (item: NativeItemEntity) => Promise<void>;
  deleteFileLocation?: boolean; deleteFromExternalProvider?: boolean; physicalParent?: boolean; notifyParentItem?: boolean };
export interface PlaylistChanges {
  name?: string;
  links?: NativeLinkSequence;
  shares?: readonly unknown[];
  openAccess?: boolean;
  ownerUserId?: unknown;
  mediaAdded?: boolean;
}
type MetadataUpdateResult = { playlist: PlaylistItem; children: CapturedChildren; externalChanges?: PlaylistChanges; restore?: () => Promise<void> };
type PlaylistCommit = Pick<MetadataUpdateResult, 'playlist' | 'children' | 'externalChanges'> & { target: PlaylistTarget; parent?: NativeItemEntity | null };
interface PlaylistOptions<State extends PlaylistState<State>> {
  store: PlaylistStore;
  library: PlaylistLibrary<State>;
  registry: Pick<MetadataRegistry, 'discover'>;
  programDataPath: string;
  dataPath: string;
  fileSystem?: StorageFileSystem;
  vfs?: Pick<VirtualFileSystem, 'resolve' | 'stat' | 'write'>;
  identityMap?: Pick<IdentityAccessMap, 'resolve'>;
  configuration?: { EnableCaseSensitiveItemIds?: boolean };
  linkedChildren: PostgresLinkedChildrenStore;
  spoolRoot: string;
  preflightExternalSave?(playlist: PlaylistItem): Work<unknown>;
  updateExternalRepository?(playlist: PlaylistItem, changes: PlaylistChanges): Work<unknown>;
  queueExternalRefresh?(playlist: PlaylistItem): Work<unknown>;
  clock?(): Date;
  onError?(error: unknown): unknown;
}

export const playlistNativeType = 'MediaBrowser.Controller.Playlists.Playlist';
const playlistsFolderNativeType = 'Emby.Server.Implementations.Playlists.PlaylistsFolder';
const writeLockTables = Object.freeze(['BaseItems', 'AncestorIds', 'LinkedChildren']);
const directlyPlayableTypes = new Set(['Audio', 'AudioBook', 'Video', 'Movie', 'Episode', 'MusicVideo', 'Trailer']);
const knownNonPlayableTypes = new Set(['Book', 'Channel', 'Genre', 'LiveTvChannel', 'LiveTvProgram', 'Person', 'Photo', 'Studio', 'Year']);
const mediaTypes = Object.freeze(['Unknown', 'Video', 'Audio', 'Photo', 'Book']);

const storedJson = (value: object) => JSON.stringify(value, (_key, entry: unknown) => typeof entry === 'bigint'
  ? JSON.rawJSON(entry.toString()) : entry);

function sanitizeFolderName(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw libraryError(400, 'The Name field is required.');
  if (path.isAbsolute(value) || path.win32.isAbsolute(value) || path.posix.isAbsolute(value)) {
    throw libraryError(400, 'The playlist name cannot be an absolute path.');
  }
  const sanitized = [...value].map(character => character.charCodeAt(0) < 32
    || ['"', '<', '>', '|', ':', '*', '?', '\\', '/'].includes(character) ? ' ' : character).join('');
  if (!sanitized.trim() || ['.', '..'].includes(sanitized)
    || /[. ]$/u.test(sanitized) || sanitized.includes('\0')) {
    throw libraryError(400, 'The playlist name does not produce a safe directory name.');
  }
  return { name: value, folderName: sanitized };
}

function shareField(value: unknown, key: 'UserId' | 'CanEdit') {
  if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading '${key}')`);
  return failureProperty(value, key);
}
function requireShares(item: PlaylistItem): asserts item is OwnedPlaylist {
  if (!Array.isArray(item.Shares)) throw libraryError(500, 'Invalid Playlist.Shares.');
}
function wireShare(entry: unknown) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw libraryError(400, 'Invalid playlist user.');
  return { UserId: wireGuid(shareField(entry, 'UserId')), CanEdit: shareField(entry, 'CanEdit') === true };
}
function normalizeShares(value: unknown = []) {
  if (!Array.isArray(value)) throw libraryError(400, 'Users must be an array.');
  return value.map(wireShare);
}

function normalizeMediaType(value: unknown) {
  if (value == null) return null;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < mediaTypes.length) return mediaTypes[value];
  const found = mediaTypes.find(entry => entry.toLowerCase() === String(value).toLowerCase());
  if (!found) throw libraryError(400, `Invalid playlist media type: ${value}`);
  return found;
}

function directChild(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !path.isAbsolute(relative) && !relative.startsWith(`..${path.sep}`)
    && !relative.includes(path.sep);
}

function transactionOptions(signal?: AbortSignal): DomainWriteOptions {
  return { signal, writeLockTables, isolation: 'repeatable-read', lockTimeoutMs: 250 };
}

export class PlaylistService<State extends PlaylistState<State>> {
  #closed = false;
  #tail: Promise<unknown> = Promise.resolve();
  #resources = new AsyncLocalStorage<PlaylistResources>();
  #fileSystem: StorageFileSystem | undefined;
  readonly store: PlaylistStore;
  readonly library: PlaylistLibrary<State>;
  readonly programDataPath: string;
  readonly dataPath: string;
  readonly playlistsPath: string;
  readonly options: Partial<PlaylistOptions<State>>;
  readonly clock: NonNullable<PlaylistOptions<State>['clock']>;
  readonly onError: NonNullable<PlaylistOptions<State>['onError']>;
  readonly linkedChildren: PostgresLinkedChildrenStore;
  readonly spoolRoot: string;
  readonly fileWriter: PlaylistFileWriter;
  readonly preflightExternalSave: NonNullable<PlaylistOptions<State>['preflightExternalSave']>;
  readonly updateExternalRepository: PlaylistOptions<State>['updateExternalRepository'];
  readonly queueExternalRefresh: NonNullable<PlaylistOptions<State>['queueExternalRefresh']>;

  constructor(options: Partial<PlaylistOptions<State>> = {}) {
    const { store, library, programDataPath, dataPath, fileSystem = library?.options.fileSystem,
      vfs, identityMap, linkedChildren,spoolRoot,preflightExternalSave = async () => {}, updateExternalRepository, queueExternalRefresh = () => {},
      clock = () => new Date(), onError = () => {} } = options;
    if (!store || !library || typeof programDataPath !== 'string' || !path.isAbsolute(programDataPath)
      || typeof dataPath !== 'string' || !path.isAbsolute(dataPath)) {
      throw new TypeError('PlaylistService requires a store, library and absolute program/data paths.');
    }
    this.store = store;
    this.library = library;
    this.programDataPath = path.resolve(programDataPath);
    this.dataPath = path.resolve(dataPath);
    this.playlistsPath = path.join(this.dataPath, 'playlists');
    this.options = options;
    this.fileSystem = fileSystem;
    this.clock = clock;
    this.onError = onError;
    if(!linkedChildren||typeof spoolRoot!=='string'||!path.isAbsolute(spoolRoot))throw new TypeError('PlaylistService requires SQL links and an owned spool root.');
    this.linkedChildren=linkedChildren;this.spoolRoot=spoolRoot;
    this.fileWriter = new PlaylistFileWriter({ fileSystem, vfs, identityMap,spoolRoot });
    this.preflightExternalSave = preflightExternalSave;
    this.updateExternalRepository = updateExternalRepository;
    this.queueExternalRefresh = queueExternalRefresh;
  }

  get configuration() { const { configuration = {} } = this.options; return configuration; }
  get fileSystem(): StorageFileSystem { return (this.#resources.getStore()?.fileSystem ?? this.#fileSystem)!; }
  set fileSystem(value: StorageFileSystem | undefined) { this.#fileSystem = value; }

  #retainManagedFiles() {
    const resources = this.#resources.getStore();
    if (!resources) throw new Error('A playlist operation owner is required.');
    if (!resources.fileSystem) {
      const owner = this.#own(ownStorageDirectories(this.#fileSystem!, [this.playlistsPath, this.spoolRoot]), value => value.close());
      resources.fileSystem = owner.fileSystem;
    }
  }

  #enqueue<Result>(operation: (database: PostgresDatabase) => Work<Result>): Promise<Result> {
    if (this.#closed) return Promise.reject(libraryError(503, 'The playlist service is closed.'));
    const task = this.#tail.then(() => {
      if (this.#closed) throw libraryError(503, 'The playlist service is closed.');
      return this.#using(()=>this.store.serializeWrites(operation, { lockTimeoutMs: 250 }));
    });
    this.#tail = task.catch(() => {});
    return task;
  }

  #own<Value>(value: Value, dispose: (value: Value) => unknown): Value {
    const resources = this.#resources.getStore();
    if (!resources) throw new Error('A playlist operation owner is required.');
    resources.push(() => dispose(value));
    return value;
  }
  async #using<Result>(operation: () => Work<Result>): Promise<Result> {
    const resources: PlaylistResources = [];
    return this.#resources.run(resources, async () => {
      let operationFailed = false, primary: unknown;
      try { return await operation(); }
      catch (error) { operationFailed = true; primary = error; throw error; }
      finally {
        const failures: unknown[] = [];
        for (const dispose of resources.reverse()) try { await dispose(); } catch (error) { failures.push(error); }
        try { await this.linkedChildren.flushReleases(); } catch (error) { failures.push(error); }
        if (failures.length) {
          const errors = operationFailed ? [primary, ...failures] : failures;
          if (errors.length === 1) throw errors[0];
          throw new AggregateError(errors, String(failureProperty(errors[0], 'message') ?? 'Playlist operation release failed.'), { cause: errors[0] });
        }
      }
    });
  }
  #ownLinks(handle: NativeLinkSequence){return this.#own(handle,value=>this.linkedChildren.release(value));}
  async #cohort(){return this.#own(await createNativeItemCohort({linkedChildren:this.linkedChildren}),value=>value.release());}
  async #currentLinks(db: PostgresDatabase, id: string, options?: Parameters<typeof playlistStoredLinksPlan>[2]) {
    return this.#ownLinks(await this.linkedChildren.createFromSnapshot({session:db,parentId:id,plan:playlistStoredLinksPlan(db,id,options)}));
  }

  async #state(db: PostgresDatabase, user: PlaylistUser, { includeUserData = false, ids = [] }: { includeUserData?: boolean; ids?: readonly unknown[] } = {}) {
    const navigationRows=await loadPostgresNavigationRows(db),requested=await loadPostgresRowsByIds(db,ids);
    const baseRows=await loadPostgresPageGraph(db,requested,navigationRows,{includeManualLinks:false});
    return this.#own(await this.library.load(db,user,{includeUserData,baseRows,includeLinkGraph:false}),value=>value.dispose());
  }

  async #expand(itemIds: readonly string[], user: PlaylistUser,
    { deferRelatedNameAccess = false, review = false }: { deferRelatedNameAccess?: boolean; review?: boolean } = {}) {
    const children=await this.#cohort();let ordinal=0n,mediaType: Text = null;
    const expanded = review ? createHash('sha256') : undefined;
    const links=await this.store.run(async session=>{const writer=await this.linkedChildren.createWriter({session});let finishing=false;
    const add = async (item: DtoItem) => {
      await writer.append({ ItemId: item.Id, Type: 0 });
      expanded?.update(wireGuid(item.Id));
      await children.capture(item, { ordinal: ++ordinal });
      if (mediaType == null && item.MediaType && item.MediaType !== 'Unknown') mediaType = item.MediaType;
    };
    try{
    for (const value of itemIds) await this.library.store.run(async db => {
      const localState=await this.library.load(db,user,{includeUserData:false,includeLinkGraph:false,baseRows:await loadPostgresPageGraph(db,await loadPostgresRowsByIds(db,[value]),await loadPostgresNavigationRows(db),{includeManualLinks:false})});
      try{const item = localState.byId.get(idKey(value));
      const deferredNameAccess = deferRelatedNameAccess && ['MusicArtist', 'MusicGenre'].includes(item?.Type!);
      if (!item || user && !await this.library.isItemVisible(item, user, localState, {
        skipRelatedNameCheck: deferredNameAccess,
      })) return;
      let query: Readonly<Record<string, unknown>>;
      if (item.Type === 'MusicArtist' || item.Type === 'MusicGenre') {
        query = { Recursive: true, IncludeItemTypes: ['Audio'],
          [item.Type === 'MusicArtist' ? 'ArtistIds' : 'GenreIds']: [item.Id],
          SortBy: ['AlbumArtist', 'Album', 'SortName'], SortOrder: ['Ascending', 'Ascending', 'Ascending'] };
      } else if (item.IsFolder) {
        query = { ParentId: item.Id, Recursive: true, Filters: ['IsNotFolder'],
          MediaTypes: ['Audio', 'Video'], EnableTotalRecordCount: false };
      } else if (directlyPlayableTypes.has(item.Type)) {
        await add(item);
        return;
      } else if (knownNonPlayableTypes.has(item.Type)) return;
      else unsupported(`Playlist expansion for ${item.NativeType ?? item.Type} is not implemented.`);
      // One ordered selection per input occurrence. Capture its children
      // while their page owns the linked records, even across a rescan.
      await this.library.visitItemList(query, { user }, async page => {
        for (const child of page) {
          if (directlyPlayableTypes.has(child.Type)) await add(child);
          else if (!knownNonPlayableTypes.has(child.Type)) {
            unsupported(`Playlist expansion for ${child.NativeType ?? child.Type} is not implemented.`);
          }
        }
      });
      }finally{await localState.dispose({session:db});}
    });
    finishing=true;return await writer.finish();}catch(error){const errors=[error];
      if(!finishing)try{await writer.abort();}catch(cleanup){errors.push(cleanup);}
      throw operationFailure(errors,'Playlist expansion cleanup failed.');}});
    return {links:this.#ownLinks(links),children,count:ordinal,mediaType, digest: expanded?.digest('hex')};
  }

  async #visible(playlist: PlaylistItem, user: PlaylistUser, state: State) {
    return Boolean(user && await this.library.isItemVisible(playlist, user, state));
  }

  #canEdit(playlist: OwnedPlaylist, user: PlaylistUser) {
    return canEditPlaylist(playlist, user);
  }

  async #playlist(db: PostgresDatabase, id: string, user: PlaylistUser,
    { visible = true, includeUserData = false }: { visible?: boolean; includeUserData?: boolean } = {}) {
    const state = await this.#state(db, user, { includeUserData, ids: [id] });
    const playlist = state.byId.get(idKey(id));
    if (!playlist || playlist.Type !== 'Playlist' || visible && !await this.#visible(playlist, user, state)) {
      throw new PlaylistAccessError('Playlist not found');
    }
    requireShares(playlist);
    return { playlist, state };
  }

  async #postgresPlaylistShell(db: PostgresDatabase, id: string, signal?: AbortSignal) {
    const row = (await loadPostgresRowsByIds(db, [id], { signal }))[0];
    const playlist = row && this.#record(row);
    if (!playlist || playlist.Type !== 'Playlist') throw new PlaylistAccessError('Playlist not found');
    requireShares(playlist);
    const parentRow = nonemptyId(playlist.ParentId)
      ? (await loadPostgresRowsByIds(db, [playlist.ParentId], { signal }))[0] : null;
    return { playlist, parent: parentRow ? this.#record(parentRow) : null };
  }

  #record(row: object): PlaylistItem | null {
    const item = mapRecord(row);
    if (item) item.Path = this.library.options.expandPath?.(item.Path) ?? item.Path;
    return item;
  }

  async #resolvedRoot(targetPath: string) {
    const resolved = path.resolve(targetPath);
    try { return await this.fileSystem.realpath(resolved); }
    catch (error) {
      if (failureProperty(error, 'code') !== 'ENOENT') throw error;
    }
    const pending = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      pending.push(path.basename(current));
      current = parent;
      try {
        const ancestor = await this.fileSystem.realpath(current);
        return path.join(ancestor, ...pending.toReversed());
      } catch (error) {
        if (failureProperty(error, 'code') !== 'ENOENT') throw error;
      }
    }
  }

  async #postgresPlaylistRead(db: PostgresDatabase, id: string, user: PlaylistUser, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const shell = await this.#postgresPlaylistShell(db, id, signal);
    const navigationRows = await loadPostgresNavigationRows(db, undefined, { signal });
    const visibility = buildPostgresPlaylistVisibility(navigationRows, user, this.library.options.libraryOptions);
    const resolvedDataPath = await this.#resolvedRoot(this.dataPath);
    const alternateDataPaths = resolvedDataPath !== this.dataPath ? [resolvedDataPath] : [];
    const paths = { dataPath: this.dataPath, alternateDataPaths, programDataPath: this.programDataPath,
      metadataPath: this.library.options.metadataPath };
    const inManagedData = isManagedPlaylistPath(shell.playlist.Path, paths);
    if (!inManagedData) {
      const graph = await loadPostgresPageGraph(db, await loadPostgresRowsByIds(db, [id], { signal }), navigationRows, { signal });
      const state = await this.library.load(db, user, { baseRows: graph, signal });
      try{if (!await this.library.isItemVisible(shell.playlist, user, state, {
        playlistVisibilityChecked: true,
      })) throw new PlaylistAccessError('Playlist not found');}finally{await state.dispose();}
    }
    if (!await queryPostgresPlaylistAccess(db, shell.playlist, {
      ...paths, user, visibility, signal,
    })) throw new PlaylistAccessError('Playlist not found');
    return { ...shell, navigationRows, visibility };
  }

  async #writeTarget(playlist: PlaylistItem): Promise<PlaylistTarget> {
    const resolvedPlaylistsPath = await this.#resolvedRoot(this.playlistsPath);
    const candidatePath = typeof playlist.Path === 'string' ? path.resolve(playlist.Path) : null;
    if (candidatePath && (directChild(this.playlistsPath, candidatePath) || directChild(resolvedPlaylistsPath, candidatePath))) {
      await this.#managedDirectory(playlist.Path);
      return { kind: 'managed' };
    }
    const plan = await this.fileWriter.prepare(playlist);
    if (typeof this.updateExternalRepository !== 'function') unsupported('The external playlist repository lifecycle is not configured.');
    await this.preflightExternalSave(playlist);
    return { kind: 'external', plan };
  }

  async #finishUpdate(committed: PlaylistCommit, reason: number, refresh = false) {
    const target = committed.target;
    const external = target?.kind === 'external';
    if (committed.externalChanges) {
      // The runtime owns the native saver -> image -> repository -> event
      // phases. Preparation never runs that lifecycle inside a transaction.
      await this.updateExternalRepository!(committed.playlist, committed.externalChanges);
    } else {
      this.library.reportItemUpdated(committed.playlist, committed.parent, external ? 16 : reason);
    }
    // UpdateToRepositoryAsync publishes MetadataEdit before SavePlaylistFile.
    if (external) {
      await this.fileWriter.write(target.plan, committed.children);
      if (refresh) {
        const task = this.queueExternalRefresh(committed.playlist);
        Promise.resolve(task).catch(error => { try { this.onError(error); } catch { /* Observer only. */ } });
      }
    }
  }

  async #managedDirectory(value: Text) {
    if (typeof value !== 'string') throw libraryError(409, 'The playlist path is not a managed directory.');
    this.#retainManagedFiles();
    const root = await this.fileSystem.realpath(this.playlistsPath);
    const candidate = path.resolve(value);
    const info = await this.fileSystem.lstat(candidate);
    const resolved = await this.fileSystem.realpath(candidate);
    if (!info.isDirectory() || info.isSymbolicLink() || !directChild(root, resolved)
      || path.dirname(resolved).toLowerCase() !== root.toLowerCase()) {
      throw libraryError(409, 'The playlist path is not a managed directory.');
    }
    return resolved;
  }

  async #replaceFile(filename: string, contents: SpoolContents) {
    const temporary = path.join(path.dirname(filename), `.playlist-${randomUUID()}.tmp`);
    const errors: unknown[] = [];
    let file: Awaited<ReturnType<StorageFileSystem['open']>> | undefined;
    try {
      file = await this.fileSystem.open(temporary, 'wx');
      for await (const bytes of contents.stream()) for (let offset = 0; offset < bytes.length;) {
        const written = await file.write(bytes, offset, bytes.length - offset);
        if (!written.bytesWritten) throw new Error('The playlist XML write made no progress.');
        offset += written.bytesWritten;
      }
    } catch (error) { errors.push(error); }
    try { await file?.close(); } catch (error) { errors.push(error); }
    if (!errors.length) try { await this.fileSystem.rename(temporary, filename); } catch (error) { errors.push(error); }
    if (errors.length) {
      // An exclusive open failure never gives us ownership of an existing name.
      if (file) try { await this.fileSystem.rm(temporary, { force: true }); } catch (error) { errors.push(error); }
      if (errors.length === 1) throw errors[0];
      throw new AggregateError(errors, String(failureProperty(errors[0], 'message') ?? 'The playlist sidecar failed to close.'), { cause: errors[0] });
    }
  }

  async #writeManagedFile(playlist: PlaylistItem) {
    const saver = this.options.registry?.discover({ item: playlist, kind: 'saver' })
      .find(provider => typeof provider.writeManagedFile === 'function');
    const name = saver?.managedFileName;
    if (!saver?.writeManagedFile || !validManagedFileName(name)) {
      throw libraryError(503, 'No active metadata saver can write this managed playlist.');
    }
    const directory = await this.#managedDirectory(playlist.Path);
    const filename = path.join(directory, name);
    let previous: string | null = null, info: StorageFileStat | undefined;
    try {
      info = await this.fileSystem.lstat(filename);
    }
    catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
    if (info) {
      if (!info.isFile() || info.isSymbolicLink()) throw libraryError(409, 'The playlist metadata path is not a regular file.');
      previous = this.#own(path.join(this.spoolRoot, `playlist-backup-${randomUUID()}.tmp`), value => this.fileSystem.rm(value, { force: true }));
      await this.fileSystem.copyFile(filename, previous);
    }
    const restore = async () => {
      if (previous == null) await this.fileSystem.rm(filename, { force: true });
      else await this.fileSystem.copyFile(previous,filename);
    };
    const owner = acquireNativeItemLinkOwner(playlist);
    let output: Awaited<ReturnType<typeof networkXmlSpool>> | undefined, replacing = false;
    const errors: unknown[] = [];
    try {
      const root = await validateXmlSpoolRoot(this.spoolRoot, this.fileSystem);
      output = await networkXmlSpool(root, this.fileSystem);
      let active = true;
      const { sink } = output;
      const check = () => { if (!active) throw new Error('The managed file operation is closed.'); };
      try {
        await saver.writeManagedFile(playlist, { write(bytes) { check(); return sink.write(bytes); } }, {
          getPeople: () => { check(); return this.library.itemCreation!.loadContext.getPeople!(playlist); },
          expandPath: this.library.options.expandPath,
        });
      } finally { active = false; }
      const contents = await output.prepare();
      replacing = true;
      await this.#replaceFile(filename, contents);
    } catch (error) { errors.push(error); }
    try { await output?.dispose(); } catch (error) { errors.push(error); }
    try { owner.release(); } catch (error) { errors.push(error); }
    // The caller cannot receive its rollback callback until all XML resources
    // have closed. A failure after rename still requires filesystem rollback.
    if (errors.length) {
      if (replacing) try { await restore(); } catch (error) { errors.push(error); }
      if (errors.length === 1) throw errors[0];
      throw new AggregateError(errors, String(failureProperty(errors[0], 'message') ?? 'Playlist metadata could not be written or restored.'), { cause: errors[0] });
    }
    return restore;
  }

  async #childrenSnapshot(db: PostgresDatabase, links: NativeLinkSequence, { manualOnly = false }: { manualOnly?: boolean } = {}) {
    const cohort=await this.#cohort();let ordinal=0n;
    for await(const page of this.linkedChildren.pages(links)){
      const selected=manualOnly?page.filter(row=>row.Type===0):page;
      const rows=await loadPostgresRowsByIds(db,selected.map(row=>row.ItemId).filter(nonemptyId));
      const state=await this.library.load(db,null,{includeUserData:false,baseRows:rows,includeLinkGraph:false});
      try{for(const row of selected){const item=state.byId.get(idKey(row.ItemId));if(item)await cohort.capture(item,{ordinal:++ordinal});}}
      finally{await state.dispose();}
    }
    return cohort;
  }

  async #replaceLinks(db: PostgresDatabase, playlist: PlaylistItem, links: NativeLinkSequence, { mediaAdded = false }: { mediaAdded?: boolean } = {}) {
    publishNativeItemLinks(playlist,this.linkedChildren.retain(links));
    await this.linkedChildren.persist(db,playlist,{reversePath:value=>value});
    const now = nativeDate(this.clock());
    const changes: Partial<NativeItemRow> = { DateLastSaved: now };
    if (mediaAdded) changes.DateLastMediaAdded = now;
    await db.update('BaseItems', { Id: playlist.Id }, changes);
    const updated=this.#record((await db.rows('BaseItems', { where: { Id: playlist.Id }, limit: 1 }))[0])!;
    publishNativeItemLinks(updated,this.linkedChildren.retain(links));this.#own(acquireNativeItemLinkOwner(updated),owner=>owner.release());return updated;
  }

  async #metadataUpdate(db: PostgresDatabase, playlist: PlaylistItem, _state: State,
    { name, links, shares, openAccess, ownerUserId, mediaAdded = false, target }: PlaylistChanges & { target?: PlaylistTarget } = {}): Promise<MetadataUpdateResult> {
    const finalLinks=links??await this.#currentLinks(db,playlist.Id);
    const children=await this.#childrenSnapshot(db,finalLinks);
    if (target?.kind === 'external') {
      return { playlist, children, externalChanges: { name, links, shares, openAccess, ownerUserId, mediaAdded } };
    }
    if (links != null){publishNativeItemLinks(playlist,this.linkedChildren.retain(finalLinks));await this.linkedChildren.persist(db,playlist,{reversePath:value=>value});}
    const data: Record<string, unknown> = { ...Object(playlist.Data) };
    if (shares !== undefined) data.Shares = shares;
    if (openAccess !== undefined) data.OpenAccess = openAccess;
    if (ownerUserId !== undefined) data.OwnerUserId = wireGuid(ownerUserId);
    const saved = nativeDate(this.clock());
    const changes: Partial<NativeItemRow> = { Data: storedJson(data), DateLastSaved: saved };
    if (name !== undefined) Object.assign(changes, {
      Name: name, CleanName: cleanValue(name),
      SortName: sortName({ Type: playlist.NativeType, Name: name }, this.library.options) ?? cleanValue(name)
    });
    if (mediaAdded) changes.DateLastMediaAdded = saved;
    await db.update('BaseItems', { Id: playlist.Id }, changes);
    const updated = this.#record((await db.rows('BaseItems', { where: { Id: playlist.Id }, limit: 1 }))[0])!;
    publishNativeItemLinks(updated,this.linkedChildren.retain(finalLinks));this.#own(acquireNativeItemLinkOwner(updated),owner=>owner.release());
    return { playlist: updated, children, restore: await this.#writeManagedFile(updated) };
  }

  async #edit(id: string, user: PlaylistUser, changes: PlaylistChanges | ((playlist: OwnedPlaylist, state: State) => Work<PlaylistChanges>),
    { signal, ownerOnly = false, sharing = false, target, check }: PlaylistEditOptions = {}) {
    let restore: (() => Promise<void>) | undefined;
    let committed: PlaylistCommit;
    try {
      committed = await this.store.transaction(async db => {
        const { playlist, state } = await this.#playlist(db, nativeGuid(id), user);
        if (ownerOnly ? !sameId(playlist.OwnerUserId, user!.Id) : !this.#canEdit(playlist, user)) throw new PlaylistAccessError('Forbidden');
        if (sharing && !sameId(playlist.OwnerUserId, user!.Id) && !user!.Policy?.IsAdministrator) throw new PlaylistAccessError('Forbidden');
        if (check) check((await this.#playlistSnapshot(db, playlist, false)).revision);
        if (target && playlist.Path !== target.plan.identityPath) throw libraryError(409, 'The playlist path changed before saving.');
        const destination = target ?? await this.#writeTarget(playlist);
        const options = typeof changes === 'function' ? await changes(playlist, state) : changes;
        const result = await this.#metadataUpdate(db, playlist, state, { ...options, target: destination });
        restore = result.restore;
        return { playlist: result.playlist, children: result.children, externalChanges: result.externalChanges, target: destination,
          parent: state.byId.get(idKey(playlist.ParentId)) };
      }, transactionOptions(signal));
    } catch (error) { return this.#restore(restore, error); }
    await this.#finishUpdate(committed, 16);
  }

  async #restore(restore: (() => Promise<void>) | null | undefined, error: unknown): Promise<never> {
    if (!restore) throw error;
    try { await restore(); }
    catch (restoreError) {
      throw new AggregateError([error, restoreError], 'Playlist persistence failed and its filesystem state could not be restored.', { cause: error });
    }
    throw error;
  }

  async #editMembership<Change extends PlaylistCommit | null>(operation: (database: PostgresDatabase) => Work<Change>, signal?: AbortSignal): Promise<Change> {
    let restore: (() => Promise<void>) | undefined;
    try {
      return await this.store.transaction(async db => {
        const change = await operation(db);
        if (change?.target.kind === 'managed') restore = await this.#writeManagedFile(change.playlist);
        return change;
      }, transactionOptions(signal));
    } catch (error) { return this.#restore(restore, error); }
  }

  async create({ name: requestedName, ids = [], user, mediaType: requestedMediaType, users = [], isPublic = true, signal }:
    UserOptions & { name?: unknown; ids?: unknown; mediaType?: unknown; users?: unknown; isPublic?: unknown } = {}) {
    return this.#enqueue(async () => {
      if (!user) throw libraryError(403, 'A playlist owner is required.');
      const { name, folderName } = sanitizeFolderName(requestedName);
      if (!Array.isArray(ids)) throw libraryError(400, 'Ids must be an array.');
      const itemIds = ids.map(nativeGuid);
      const shares = normalizeShares(users);
      let mediaType: Text = normalizeMediaType(requestedMediaType);
      await this.fileSystem.mkdir(this.playlistsPath, { recursive: true });
      this.#retainManagedFiles();
      const root = await this.fileSystem.realpath(this.playlistsPath);
      let candidate = path.join(root, folderName);
      if (!directChild(root, candidate)) throw libraryError(400, 'The playlist path is outside the managed playlist directory.');
      while (true) {
        try { await this.fileSystem.mkdir(candidate); break; }
        catch (error) {
          if (failureProperty(error, 'code') !== 'EEXIST') throw error;
          candidate += '1';
          if (!directChild(root, candidate)) throw libraryError(400, 'The playlist path is outside the managed playlist directory.');
        }
      }
      let restore: (() => Promise<void>) | null = () => this.fileSystem.rm(candidate, { recursive: true, force: true });
      let committed;
      try {
        // Expansion can resolve root navigation and linked children. Keep it
        // outside the commit transaction under this operation's writer lock.
        const { state, parent, playable } = await this.store.run(async db => {
          const parentId = nativeGuid(getNewItemId(this.playlistsPath, playlistsFolderNativeType, {
            programDataPath: this.programDataPath,
            enableCaseSensitiveItemIds: this.configuration.EnableCaseSensitiveItemIds
          }));
          const state = await this.#state(db, user, { ids: [parentId] });
          const parent = state.byId.get(idKey(parentId));
          if (!parent || parent.NativeType !== playlistsFolderNativeType) {
            throw libraryError(500, 'The native playlists folder is unavailable.');
          }
          for (const id of itemIds) {
            if (mediaType != null && mediaType !== 'Unknown') break;
            const selectedState=await this.library.load(db,user,{includeUserData:false,includeLinkGraph:false,baseRows:await loadPostgresPageGraph(db,await loadPostgresRowsByIds(db,[id]),await loadPostgresNavigationRows(db),{includeManualLinks:false})});
            try {
              const item: DtoItem | undefined = selectedState.byId.get(idKey(id));
              if (!item || user && !await this.library.isItemVisible(item, user, selectedState)) {
                throw libraryError(400, 'No item exists with the supplied Id');
              }
              if (item.MediaType && item.MediaType !== 'Unknown') mediaType = item.MediaType;
              else if (['MusicArtist', 'MusicAlbum', 'MusicGenre'].includes(item.Type)) mediaType = 'Audio';
              else if (item.Type === 'Genre') mediaType = 'Video';
              else if (item.IsFolder) {
                const first: DtoItem | undefined = (await this.library.getItemList({ ParentId: item.Id, Recursive: true,
                  Filters: ['IsNotFolder'], MediaTypes: ['Audio', 'Video'], Limit: 1 }, { user }))[0];
                mediaType = first?.MediaType;
              }
            } finally { await selectedState.dispose(); }
          }
          const playable = await this.#expand(itemIds, user,
            { deferRelatedNameAccess: true });
          if ((mediaType == null || mediaType === 'Unknown') && playable.count) {
            mediaType = playable.mediaType ?? mediaType;
          }
          if (mediaType == null || mediaType === 'Unknown') mediaType = 'Audio';
          return { state, parent, playable };
        });
        committed = await this.store.transaction(async db => {
          const link = await this.fileSystem.lstat(candidate, { bigint: true });
          if (!link.isDirectory() || link.isSymbolicLink()) throw libraryError(409, 'The playlist path is not a safe directory.');
          const resolved = await this.fileSystem.realpath(candidate);
          if (!directChild(root, resolved) || path.dirname(resolved).toLowerCase() !== root.toLowerCase()) {
            throw libraryError(409, 'The playlist path left the managed playlist directory.');
          }
          const Id = nativeGuid(getNewItemId(resolved, playlistNativeType, {
            programDataPath: this.programDataPath,
            enableCaseSensitiveItemIds: this.configuration.EnableCaseSensitiveItemIds
          }));
          if (state.byId.has(idKey(Id)) || await postgresPlaylistItemExists(db, Id)) {
            throw libraryError(409, 'The deterministic playlist identity already exists.');
          }
          const saved = nativeDate(this.clock());
          const data = { OwnerUserId: wireGuid(user.Id), OpenAccess: isPublic === true, Shares: shares,
            PlaylistMediaType: mediaType };
          const row = await db.insert('BaseItems', {
            Id, Type: playlistNativeType, Name: name, CleanName: cleanValue(name),
            SortName: sortName({ Type: playlistNativeType, Name: name }, this.library.options) ?? cleanValue(name),
            Path: resolved, ParentId: parent.Id, TopParentId: parent.Id,
            DateCreated: nativeDateFromUnixNanoseconds(link.birthtimeNs),
            DateModified: nativeDateFromUnixNanoseconds(link.mtimeNs), DateLastSaved: saved,
            Genres: '', Studios: '', Tags: '', ProductionLocations: '',
            IsFolder: true, IsInMixedFolder: false, IsLocked: false, IsMovie: false,
            IsRepeat: false, IsSeries: false, IsVirtualItem: false,
            MediaType: mediaType, UnratedType: 'Other', Width: 0, Height: 0, Data: storedJson(data)
          });
          const ancestorIds = [parent.Id, ...(await db.rows('AncestorIds', { where: { ItemId: parent.Id } }))
            .map(entry => entry.ParentItemId)].filter((value, index, values) => values.findIndex(other => sameId(other, value)) === index);
          const desiredAncestors = ancestorIds.filter(ParentItemId => !sameId(ParentItemId, Id));
          await replacePostgresItemAncestors(db, Id, desiredAncestors);
          let playlist = this.#record(row)!;
          publishNativeItemLinks(playlist,this.linkedChildren.retain(playable.links));this.#own(acquireNativeItemLinkOwner(playlist),owner=>owner.release());
          await this.linkedChildren.persist(db,playlist,{reversePath:value=>value});
          if (playable.count) {
            const mediaAdded = nativeDate(this.clock());
            await db.update('BaseItems', { Id }, { DateLastMediaAdded: mediaAdded, DateLastSaved: mediaAdded });
            playlist = this.#record((await db.rows('BaseItems', { where: { Id }, limit: 1 }))[0])!;
            publishNativeItemLinks(playlist,this.linkedChildren.retain(playable.links));this.#own(acquireNativeItemLinkOwner(playlist),owner=>owner.release());
          }
          const restoreFile = await this.#writeManagedFile(playlist);
          const removeDirectory = restore;
          restore = async () => { await restoreFile(); await removeDirectory!(); };
          return { playlist, parent, id: wireGuid(Id) };
        }, transactionOptions(signal));
      } catch (error) { return this.#restore(restore, error); }
      restore = null;
      this.library.reportItemAdded(committed.playlist, committed.parent);
      return { Id: committed.id };
    });
  }

  // The item endpoint supplies the playlist title. Include it in the validator
  // and stream the fixed-width identifiers to bound memory use.
  async #playlistSnapshot(db: PostgresDatabase, playlist: OwnedPlaylist, collect: boolean, signal?: AbortSignal) {
    const plan = playlistStoredLinksPlan(db, playlist.Id, { resolvedOnly: true });
    const cursor = q('playlist_get_' + randomUUID().replaceAll('-', ''));
    const members = createHash('sha256');
    const ItemIds: string[] = [];
    await db.client.query({ text: `DECLARE ${cursor} NO SCROLL CURSOR FOR ${plan.text}`, values: [...plan.values], signal });
    try {
      for (;;) {
        signal?.throwIfAborted();
        const { rows } = await db.client.query({ text: `FETCH FORWARD 128 FROM ${cursor}`, signal });
        signal?.throwIfAborted();
        if (!rows.length) break;
        for (const row of rows) {
          const itemId = wireGuid(decodeNativeTextBytes(row.ItemId, 'runtime'));
          members.update(itemId);
          if (collect) ItemIds.push(itemId);
        }
      }
    } finally {
      // A cancelled FETCH invalidates this transaction. ROLLBACK closes its
      // cursor without masking the original failure with a failed CLOSE.
      if (!signal?.aborted) await db.client.query(`CLOSE ${cursor}`);
    }
    signal?.throwIfAborted();
    const Shares = playlist.Shares.map(wireShare), OpenAccess = playlist.OpenAccess === true;
    const revision = [playlist.Id, playlist.OwnerUserId, playlist.Name, playlist.DateLastSaved,
      Shares, OpenAccess, members.digest('hex')];
    return { value: { Shares, OpenAccess, ItemIds }, revision };
  }

  async getSnapshot(id: string, { user, signal }: UserOptions = {}) {
    return this.store.run(async db => {
      const { playlist } = await this.#postgresPlaylistRead(db, nativeGuid(id), user, signal);
      return this.#playlistSnapshot(db, playlist, true, signal);
    }, { signal, readOnly: true, lockTimeoutMs: 250 });
  }

  async get(id: string, options: UserOptions = {}) {
    return (await this.getSnapshot(id, options)).value;
  }

  async update(id: string, { user, name, ids, users, isPublic, signal, check }:
    UserOptions & PlaylistCondition & { name?: unknown; ids?: unknown; users?: unknown; isPublic?: unknown } = {}) {
    if (name != null && typeof name !== 'string') throw libraryError(400, 'Name must be a string.');
    if (ids != null && !Array.isArray(ids)) throw libraryError(400, 'Ids must be an array.');
    if (isPublic != null && typeof isPublic !== 'boolean') throw libraryError(400, 'IsPublic must be a boolean.');
    const requestedIds = ids == null ? null : ids.map(nativeGuid);
    const shares = users == null ? undefined : normalizeShares(users);
    const sharing = shares !== undefined || isPublic != null;
    return this.#enqueue(async () => {
      const playlist = await this.store.transaction(async db => {
        const { playlist } = await this.#playlist(db, nativeGuid(id), user);
        if (!this.#canEdit(playlist, user)) throw new PlaylistAccessError('Forbidden');
        if (sharing && !sameId(playlist.OwnerUserId, user!.Id) && !user!.Policy?.IsAdministrator) {
          throw new PlaylistAccessError('Forbidden');
        }
        return playlist;
      }, { signal, readOnly: true, isolation: 'read-committed', lockTimeoutMs: 250 });
      const target = await this.#writeTarget(playlist);
      const metadata = { name: name == null ? undefined : name, shares,
        openAccess: isPublic == null ? undefined : isPublic };
      if (target.kind === 'external') {
        // The native endpoint commits and writes the empty list first, then
        // independently adds, queues ForceSave and finally edits metadata.
        if (requestedIds != null) {
          await this.#edit(id, user, { links: this.#ownLinks(await emptyPlaylistLinks(this.linkedChildren)) },
            { target, check, sharing });
          await this.#add(id, requestedIds, { user, target });
        }
        await this.#edit(id, user, metadata, { target, check: requestedIds == null ? check : undefined, sharing });
      } else {
        const expanded = requestedIds == null ? null
          : await this.#expand(requestedIds, user, { deferRelatedNameAccess: true });
        await this.#edit(id, user, expanded
          ? { ...metadata, links:expanded.links,mediaAdded:expanded.count>0n } : metadata,
          { signal, check, sharing });
      }
    });
  }

  async getUsers(id: string, { user, signal }: UserOptions = {}) {
    return this.store.run(async db => {
      const { playlist } = await this.#postgresPlaylistRead(db, nativeGuid(id), user, signal);
      if (!sameId(playlist.OwnerUserId, user!.Id)) throw new PlaylistAccessError('Forbidden');
      return playlist.Shares.map(wireShare);
    }, { signal, readOnly: true, lockTimeoutMs: 250 });
  }

  async getUser(id: string, userId: string, { user, signal }: UserOptions = {}) {
    return this.store.run(async db => {
      const { playlist } = await this.#postgresPlaylistRead(db, nativeGuid(id), user, signal);
      if (sameId(playlist.OwnerUserId, user!.Id)) {
        // The native controller returns the calling owner's permission object,
        // regardless of which target user id was supplied.
        return { UserId: wireGuid(user!.Id), CanEdit: true };
      }
      const target = nativeGuid(userId);
      const share = playlist.Shares.find(entry => sameId(shareField(entry, 'UserId'), target));
      const permitted = playlist.Shares.some(entry => shareField(entry, 'CanEdit') === true && sameId(shareField(entry, 'UserId'), user!.Id))
        || sameId(target, user!.Id);
      if (!permitted) throw new PlaylistAccessError('Forbidden');
      if (!share) throw new PlaylistAccessError('User permissions not found');
      return wireShare(share);
    }, { signal, readOnly: true, lockTimeoutMs: 250 });
  }

  async updateUser(id: string, userId: string, { user, canEdit, signal }: UserOptions & { canEdit?: unknown } = {}) {
    if (canEdit != null && typeof canEdit !== 'boolean') throw libraryError(400, 'CanEdit must be a boolean.');
    const targetUser = nativeGuid(userId);
    return this.#enqueue(async () => {
      await this.#edit(id, user, playlist => {
        const shares = [...playlist.Shares];
        const existing = shares.findIndex(entry => sameId(shareField(entry, 'UserId'), targetUser));
        if (existing >= 0) shares.splice(existing, 1);
        shares.push({ UserId: wireGuid(targetUser), CanEdit: canEdit ?? false });
        return { shares };
      }, { signal, ownerOnly: true });
    });
  }

  async removeUser(id: string, userId: string, { user, signal }: UserOptions = {}) {
    const targetUser = nativeGuid(userId);
    return this.#enqueue(async () => {
      await this.#edit(id, user, playlist => {
        const shares = [...playlist.Shares];
        const existing = shares.findIndex(entry => sameId(shareField(entry, 'UserId'), targetUser));
        if (existing < 0) throw new PlaylistAccessError('User permissions not found');
        shares.splice(existing, 1);
        return { shares };
      }, { signal });
    });
  }

  async getItems(id: string, { user, startIndex, limit, dtoOptions = {}, embyEntries, signal }:
    UserOptions & { startIndex?: number | null; limit?: number | null; dtoOptions?: PlaylistQuery; embyEntries?: boolean } = {}) {
    const selected = selectDtoOptions(parseQuery(dtoOptions), true);
    const channelAccess = selected.fields.has('candelete') ? this.library.channels?.admitOperation() : undefined;
    try { return await this.store.run(async db => {
      const playlistId = nativeGuid(id);
      const { playlist, navigationRows, visibility } = await this.#postgresPlaylistRead(db, playlistId, user, signal);
      if (!(playlist.OpenAccess === true || sameId(playlist.OwnerUserId, user!.Id)
        || playlist.Shares.some(share => sameId(shareField(share, 'UserId'), user!.Id)))) throw new PlaylistAccessError('Forbidden');
      const Items=[];let offset=Math.max(0,startIndex??0),remaining=limit==null?Infinity:Math.max(0,limit),total=0;
      for (;;) {
      const page = await queryPostgresPlaylistPage(db, playlist.Id, { visibility, startIndex: offset, signal,
        limit: Math.min(128, remaining), entryRevision: embyEntries ? playlist.DateLastSaved : undefined });
      total = page.total;
      const pageRows = await loadPostgresRowsByIds(db, page.links.map(link => link.ChildId), { signal });
      const graphRows = await loadPostgresPageGraph(db, pageRows, navigationRows, { includeManualLinks: false, signal });
      const state = await this.library.load(db, user, { includeUserData: true, baseRows: graphRows, includeLinkGraph: true, channelAccess, signal });
      try{
        const pageItems = page.links.map(link => state.byId.get(idKey(link.ChildId))).filter(item => item !== undefined);
        await this.library.prefetchPostgresDtos?.(pageItems, state, user, selected);
        for (const link of page.links) {
          signal?.throwIfAborted();
          const item = state.byId.get(idKey(link.ChildId));
          if (!item) continue;
          const dto = await projectItem(item, state, user, selected, this.library.options);
          if (link.EntryId) dto.PlaylistItemId = dto.ListItemEntryId = link.EntryId;
          else dto.PlaylistItemId = wireGuid(link.ChildId);
          Items.push(dto);
        }
      }finally{await state.dispose();}
      remaining-=page.links.length;if(page.links.length<128||remaining<=0)break;offset+=page.links.length;}
      return { Items, TotalRecordCount: total, StartIndex:Math.max(0,startIndex??0) };
    }, { signal, readOnly: true, lockTimeoutMs: 250 });
    } finally { await channelAccess?.release(); }
  }

  // Bind the review to the ordered selection and the actual children it
  // expands to. Replacing a track in an album need not change its track count.
  async #additionRevision(db: PostgresDatabase, playlist: OwnedPlaylist, user: PlaylistUser,
    ids: readonly string[], digest: string) {
    const { revision } = await this.#playlistSnapshot(db, playlist, false);
    return [revision, wireGuid(user!.Id), ids, digest];
  }

  async getAdditionSnapshot(id: string, itemIds: readonly unknown[], { user }: UserOptions = {}) {
    return this.#enqueue(async db => {
      const { playlist } = await this.#playlist(db, nativeGuid(id), user);
      if (!this.#canEdit(playlist, user)) throw new PlaylistAccessError('Forbidden');
      const ids = itemIds.map(nativeGuid);
      const additions = await this.#expand(ids, user, { deferRelatedNameAccess: true, review: true });
      let containsDuplicates = false;
      if (additions.count) {
        const current = await this.#currentLinks(db, playlist.Id);
        const fresh = this.#ownLinks(await newPlaylistLinks(db, this.linkedChildren, current, additions.links));
        containsDuplicates = await this.linkedChildren.count(fresh) < additions.count;
      }
      const revision = await this.store.run(session => this.#additionRevision(session, playlist, user, ids, additions.digest!),
        { readOnly: true, lockTimeoutMs: 250 });
      return { value: { ContainsDuplicates: containsDuplicates, ItemCount: Number(additions.count) }, revision };
    });
  }

  async add(id: string, itemIds: readonly unknown[], options: UserOptions & PlaylistCondition & { position?: number | null; skipDuplicates?: boolean } = {}) {
    return this.#enqueue(() => this.#add(id, itemIds, options));
  }

  async #add(id: string, itemIds: readonly unknown[], { user, position, signal, target, skipDuplicates, check }:
    PlaylistEditOptions & { position?: number | null; skipDuplicates?: boolean } = {}) {
    const nativeItemIds = itemIds.map(nativeGuid);
    const { playlist, state, additions } = await this.store.run(async db => {
      const { playlist, state } = await this.#playlist(db, nativeGuid(id), user);
      if (!this.#canEdit(playlist, user)) throw new PlaylistAccessError('Forbidden');
      const additions = await this.#expand(nativeItemIds, user, { deferRelatedNameAccess: true, review: !!check });
      return { playlist, state, additions };
    });
    if (!additions.count && !check) return 0;
    let count = additions.count;
    const committed = await this.#editMembership(async db => {
      if (check) {
        const current = await this.#postgresPlaylistRead(db, playlist.Id, user);
        if (!this.#canEdit(current.playlist, user)) throw new PlaylistAccessError('Forbidden');
        check(await this.#additionRevision(db, current.playlist, user, nativeItemIds, additions.digest!));
        if (!count) return null;
      }
      if (target && playlist.Path !== target.plan.identityPath) throw libraryError(409, 'The playlist path changed before saving.');
      const destination = target ?? await this.#writeTarget(playlist);
      const currentLinks=await this.#currentLinks(db,playlist.Id);
      let incoming = additions.links;
      if (skipDuplicates) {
        incoming = this.#ownLinks(await newPlaylistLinks(db, this.linkedChildren, currentLinks, incoming));
        count = await this.linkedChildren.count(incoming);
        if (!count) return null;
      }
      const links=this.#ownLinks(await insertPlaylistLinks(this.linkedChildren,currentLinks,incoming,position));
      const externalChanges = destination.kind === 'external'
        ? { links, mediaAdded: true } : undefined;
      const updated = externalChanges ? playlist : await this.#replaceLinks(db, playlist, links, { mediaAdded: true });
      const children=await this.#childrenSnapshot(db,links,{manualOnly:destination.kind!=='external'});
      return { playlist: updated, parent: state.byId.get(idKey(updated.ParentId)), children, externalChanges, target: destination };
    }, signal);
    if (committed) await this.#finishUpdate(committed, 2, true);
    return Number(count);
  }

  async remove(id: string, entryIds: readonly unknown[], { user, isApiKey = false, embyEntries, signal }:
    UserOptions & { isApiKey?: boolean; embyEntries?: boolean } = {}) {
    return this.#enqueue(async () => {
      let committed;
      try {
        committed = await this.#editMembership(async db => {
          const playlistId = nativeGuid(id);
          const result = isApiKey ? await this.#playlist(db, playlistId, null, { visible: false })
            : await this.#playlist(db, playlistId, user);
          const { playlist, state } = result;
          if ((!isApiKey || embyEntries) && !this.#canEdit(playlist, user)) throw new PlaylistAccessError('Forbidden');
          let exclusion: Parameters<typeof playlistStoredLinksPlan>[2];
          if (embyEntries) {
            const saved = await this.#postgresPlaylistRead(db, playlistId, user);
            if (!canEditPlaylist(saved.playlist, user)) throw new PlaylistAccessError('Forbidden');
            exclusion = { excludeSortOrders: await resolvePlaylistRemoval(db, saved.playlist, saved.visibility, entryIds) };
          } else exclusion = { excludeChildIds: entryIds.map(String) };
          const destination = await this.#writeTarget(playlist);
          const links = await this.#currentLinks(db, playlist.Id, exclusion);
          const externalChanges = destination.kind === 'external' ? { links } : undefined;
          const updated = externalChanges ? playlist : await this.#replaceLinks(db, playlist, links);
          const children=await this.#childrenSnapshot(db,links,{manualOnly:destination.kind!=='external'});
          return { playlist: updated, parent: state.byId.get(idKey(updated.ParentId)), children, externalChanges, target: destination };
        }, signal);
      } catch (error) { throw error; }
      await this.#finishUpdate(committed, 2, true);
    });
  }

  async #mediaMove(db: PostgresDatabase, playlist: PlaylistItem, user: PlaylistUser, currentLinks: NativeLinkSequence,
    entryId: unknown, newIndex: number) {
    const target = idKey(entryId);
    const visibility=buildPostgresPlaylistVisibility(await loadPostgresNavigationRows(db),user,this.library.options.libraryOptions);
    const writer=await this.linkedChildren.createWriter({session:db,parentId:playlist.Id});let accessible,finishing=false;
    try{for(let startIndex=0;;){const page=await queryPostgresPlaylistPage(db,playlist.Id,{visibility,startIndex,limit:128});
      for(const row of page.links)await writer.append({ItemId:row.ChildId,Type:Number(row.ChildType)});
      if(page.links.length<128)break;startIndex+=page.links.length;}finishing=true;accessible=this.#ownLinks(await writer.finish());}
    catch(error){const errors=[error];if(!finishing)try{await writer.abort();}catch(cleanup){errors.push(cleanup);}
      throw operationFailure(errors,'Playlist move cleanup failed.');}
    const current=this.linkedChildren.plan(currentLinks),visible=this.linkedChildren.plan(accessible);
    const rebase=visible.text.replace(/\$(\d+)\b/gu,(_,value)=>'$'+(Number(value)+current.values.length));
    const values=[...current.values,...visible.values,target,Math.max(newIndex-1,0)+1],targetParameter='$'+(values.length-1),priorParameter='$'+values.length;
    type SqlOrdinal = bigint | string | number | null;
    const positions=await this.linkedChildren.withSession(async session=>{const sql=nativeTextSql(session.schemaName);return(await session.client.query<{
      accessible: SqlOrdinal; total: SqlOrdinal; moving: SqlOrdinal; prior: SqlOrdinal;
    }>({text:`WITH current AS (${current.text}),visible AS (${rebase})
      SELECT (SELECT min("Ordinal") FROM visible WHERE ${sql.guidKey('"ItemId"')}=${targetParameter}) AS accessible,
        (SELECT count(*) FROM visible) AS total,(SELECT min("Ordinal") FROM current WHERE ${sql.guidKey('"ItemId"')}=${targetParameter}) AS moving,
        (SELECT min("Ordinal") FROM current WHERE ${sql.guidKey('"ItemId"')}=(SELECT ${sql.guidKey('"ItemId"')} FROM visible WHERE "Ordinal"=${priorParameter}::bigint)) AS prior`,values})).rows[0];});
    if(positions.accessible==null)return null;
    const oldAccessibleIndex=Number(positions.accessible)-1;
    if (newIndex >= Number(positions.total)) throw libraryError(400, 'newIndex is outside the visible playlist.');
    if (oldAccessibleIndex === newIndex) return null;
    const priorAllIndex=Number(positions.prior)-1;
    const adjusted = newIndex === 0 ? Math.max(priorAllIndex - 1, 0) : priorAllIndex + 1;
    const remaining=(await this.linkedChildren.count(currentLinks))-1n;
    return { movingOrdinal: BigInt(positions.moving!),
      insertionIndex: newIndex >= Number(remaining) ? remaining : BigInt(Math.min(adjusted, Number(remaining))) };
  }

  async move(id: string, entryId: unknown, newIndex: number, { user, embyEntries, signal }:
    UserOptions & { embyEntries?: boolean } = {}) {
    return this.#enqueue(async () => {
      if (!Number.isInteger(newIndex) || newIndex < 0) throw libraryError(400, 'newIndex must be a non-negative integer.');
      let committed;
      try {
        committed = await this.#editMembership(async db => {
          const { playlist, state } = await this.#playlist(db, nativeGuid(id), user);
          if (!this.#canEdit(playlist, user)) throw new PlaylistAccessError('Forbidden');
          const currentLinks = await this.#currentLinks(db, playlist.Id);
          let positions;
          if (embyEntries) {
            const saved = await this.#postgresPlaylistRead(db, playlist.Id, user);
            if (!canEditPlaylist(saved.playlist, user)) throw new PlaylistAccessError('Forbidden');
            positions = await resolvePlaylistMove(db, saved.playlist, saved.visibility, entryId, newIndex);
          } else positions = await this.#mediaMove(db, playlist, user, currentLinks, entryId, newIndex);
          if (!positions) return null;
          const destination = await this.#writeTarget(playlist);
          const links = this.#ownLinks(await movePlaylistLink(this.linkedChildren, currentLinks, positions));
          const externalChanges = destination.kind === 'external' ? { links } : undefined;
          const updated = externalChanges ? playlist : await this.#replaceLinks(db, playlist, links);
          const children=await this.#childrenSnapshot(db,links);
          return { playlist: updated, parent: state.byId.get(idKey(updated.ParentId)), children, externalChanges, target: destination };
        }, signal);
      } catch (error) { throw error; }
      if (committed) await this.#finishUpdate(committed, 2);
    });
  }

  async delete(id: string, { user, isApiKey = false, signal, channelAccess, verifyDeletion }: PlaylistDeleteOptions = {}) {
    return this.#enqueue(() => this.#delete(id, { user, isApiKey, signal, channelAccess, verifyDeletion }));
  }

  async #delete(id: string, { user, isApiKey = false, deleteFileLocation = true, deleteFromExternalProvider = true,
    physicalParent = false, notifyParentItem = true, channelAccess, verifyDeletion }: PlaylistDeleteOptions = {}) {
    if (!user && !isApiKey) throw libraryError(404, 'User not found.');
    const playlistId = nativeGuid(id);
    const { playlist } = await this.store.run(db => isApiKey
      ? this.#postgresPlaylistShell(db, playlistId) : this.#postgresPlaylistRead(db, playlistId, user));
    if (user && !(user.Policy?.IsAdministrator === true || sameId(playlist.OwnerUserId, user.Id))) {
      throw libraryError(401, 'Unauthorized');
    }
    if (!this.library.itemCreation || !this.library.itemDeletion) {
      unsupported('Playlist deletion requires the native item deletion lifecycle.');
    }
    const item = await this.library.itemCreation.getItemById(playlistId);
    if (!item || item.Type !== 'Playlist' || item.Path !== playlist.Path) {
      throw libraryError(409, 'The playlist changed before deletion.');
    }
    // LibraryController and user cleanup use different DeleteOptions. Native
    // DeleteItem is non-cancellable and never compensates file/DB prefixes.
    const parent = physicalParent ? nonemptyId(item.ParentId)
      ? await this.library.itemCreation.getItemById(item.ParentId) : null : undefined;
    return this.library.deleteItem(item, { DeleteFileLocation: deleteFileLocation,
      DeleteFromExternalProvider: deleteFromExternalProvider, ...(verifyDeletion && { verifyDeletion }) }, parent, notifyParentItem, channelAccess);
  }

  async removeForDeletedUser(user: DtoUser, { signal }: { signal?: AbortSignal } = {}) {
    return this.#enqueue(async () => {
      const processPlaylist = async (id: string) => this.#using(async()=>{
        signal?.throwIfAborted();
        let restore: (() => Promise<void>) | null | undefined;
        let committed;
        try {
          committed = await this.store.transaction(async db => {
            const { playlist, state } = await this.#playlist(db, id, user);
            const isOwner = sameId(playlist.OwnerUserId, user.Id);
            const remainingShares = playlist.Shares.filter(share => !sameId(shareField(share, 'UserId'), user.Id));
            if (!isOwner) {
              if (remainingShares.length === playlist.Shares.length) return {};
              const result = await this.#metadataUpdate(db, playlist, state, {
                ownerUserId: playlist.OwnerUserId, shares: remainingShares
              });
              restore = result.restore;
              return { playlist: result.playlist, parent: state.byId.get(idKey(result.playlist.ParentId)) };
            }
            const ranked = remainingShares.map((share, index) => ({ share, index }))
              .sort((left, right) => Number(shareField(right.share, 'CanEdit')) - Number(shareField(left.share, 'CanEdit')) || left.index - right.index)
              .map(entry => entry.share);
            if (!ranked.length) return { remove: playlist.OpenAccess !== true };
            const result = await this.#metadataUpdate(db, playlist, state, {
              ownerUserId: shareField(ranked[0], 'UserId'), shares: ranked.slice(1)
            });
            restore = result.restore;
            return { playlist: result.playlist, parent: state.byId.get(idKey(result.playlist.ParentId)) };
          }, transactionOptions(signal));
        } catch (error) { return this.#restore(restore, error); }
        restore = null;
        if (committed.remove) await this.#delete(id, { isApiKey: true, deleteFileLocation: false, deleteFromExternalProvider: false,
          physicalParent: true, notifyParentItem: false });
        else if (committed.playlist) this.library.reportItemUpdated(committed.playlist, committed.parent, 16);
      });
      const playlistFolderId = nativeGuid(getNewItemId(this.playlistsPath, playlistsFolderNativeType, {
        programDataPath: this.programDataPath,
        enableCaseSensitiveItemIds: this.configuration.EnableCaseSensitiveItemIds,
      }));
      let afterId = '';
      while (true) {
        const { candidates, visibleIds } = await this.store.transaction(async db => {
          const candidates = await queryPostgresDeletedUserPlaylistBatch(db, {
            userId: user.Id,
            playlistFolderId,
            afterId,
          });
          const validated = candidates.map(candidate => {
            if (!Array.isArray(candidate.Shares)) throw libraryError(500, 'Invalid Playlist.Shares.');
            const Shares: readonly unknown[] = candidate.Shares;
            return { ...candidate, Shares };
          });
          if (!validated.length) return { candidates: validated, visibleIds: new Set<string>() };
          const rows = await queryPostgresPlaylistShellBatch(db, candidates.map(candidate => candidate.Id));
          const playlists = rows.map(row => mapRecord(row)).filter((item): item is NativeItemEntity => item?.Type === 'Playlist');
          const navigationRows = await loadPostgresNavigationRows(db);
          const visibility = buildPostgresPlaylistVisibility(navigationRows, user,
            this.library.options.libraryOptions);
          const access = await queryPostgresPlaylistAccessBatch(db, playlists, {
            user,
            dataPath: this.dataPath,
            programDataPath: this.programDataPath,
            visibility,
          });
          return {
            candidates: validated,
            visibleIds: new Set(playlists.filter(playlist => access.get(idKey(playlist.Id)) === true)
              .map(playlist => idKey(playlist.Id))),
          };
        }, { signal, readOnly: true, isolation: 'read-committed', lockTimeoutMs: 250 });
        if (!candidates.length) break;
        for (const candidate of candidates) {
          if (!visibleIds.has(idKey(candidate.Id))) continue;
          const isOwner = sameId(candidate.OwnerUserId, user.Id);
          if (!candidate.Shares.length) {
            if (isOwner && !candidate.OpenAccess) await this.#delete(candidate.Id, { isApiKey: true, deleteFileLocation: false, deleteFromExternalProvider: false,
              physicalParent: true, notifyParentItem: false });
            continue;
          }
          if (!isOwner && !candidate.Shares.some(share => sameId(shareField(share, 'UserId'), user.Id))) continue;
          await processPlaylist(candidate.Id);
        }
        afterId = candidates.at(-1)!.Id;
      }
    });
  }

  async close() {
    this.#closed = true;
    await this.#tail;
  }
}
