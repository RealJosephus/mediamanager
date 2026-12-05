import path from 'node:path';
import { getNewItemId } from '../core/identity.js';
import { nativeGuid, nativeDateFromUnixNanoseconds } from '../users/native.js';
import { nativeDate } from '../sessions/user-data.js';
import { dateText, EMPTY_ID, mapRecord, sameId } from './records.js';
import { createVirtualPathExpander, createVirtualPathReverser } from './options.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { failureProperty } from '../core/operation-failure.js';
import type { NativeItemRow } from '../database/postgres-item-query-contracts.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { DomainStore } from '../database/domain-store.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { NativeItemEntity } from './native-item-entity.js';

type RootFileSystem = Pick<StorageFileSystem, 'mkdir' | 'stat' | 'realpath'>;
type RootStore = Pick<DomainStore<PostgresDatabase>, 'serializeWrites' | 'transaction'>;
type RootFolderType = typeof aggregateType | typeof playlistType;
export interface LibraryRootInitialization {
  readonly aggregateFolder: NativeItemEntity | null;
  playlistsFolder: NativeItemEntity | null;
  readonly freshAggregateFolder: boolean;
  freshPlaylistsFolder: boolean;
}
interface LibraryRootOptions {
  fileSystem: RootFileSystem;
  store: RootStore;
  programDataPath?: string | null;
  dataPath?: string | null;
  metadataPath?: string;
  configuration?: { EnableCaseSensitiveItemIds?: boolean };
  now?(): string;
  onCommitted?(root: Readonly<LibraryRootInitialization>): void;
}

const aggregateType = 'MediaBrowser.Controller.Entities.AggregateFolder';
const playlistType = 'Emby.Server.Implementations.Playlists.PlaylistsFolder';

const within = (root: string, candidate: string) => {
  const relative = path.relative(root, candidate);
  return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};
async function checkDirectory(root: string, directory: string, fileSystem: RootFileSystem) {
  let existing = directory;
  while (true) {
    try {
      const resolved = await fileSystem.realpath(existing);
      if (!within(root, resolved) || !(await fileSystem.stat(existing)).isDirectory()) {
        throw Object.assign(new Error('Native library root directories must stay inside the isolated instance.'), {
          code: 'UNSAFE_LIBRARY_ROOT_PATH', status: 409, path: directory,
        });
      }
      return;
    } catch (error) {
      if (failureProperty(failureProperty(failureProperty(error, 'cause'), 'details'), 'reason') === 'link') {
        throw Object.assign(new Error('Native library root directories must not traverse links.'), { code: 'UNSAFE_LIBRARY_ROOT_PATH', path: directory });
      }
      if (failureProperty(error, 'code') !== 'ENOENT' || existing === root) throw error;
      existing = path.dirname(existing);
    }
  }
}

const folder = (Id: string, Type: RootFolderType, Name: string, Path: string, values: Partial<NativeItemRow> = {}) => ({
  Id, Type, Name, CleanName: Name.toLowerCase(), SortName: Name.toLowerCase(), Path,
  ChannelId: EMPTY_ID, Genres: '', Studios: '', Tags: '', ProductionLocations: '',
  IsFolder: true, IsInMixedFolder: false, IsLocked: false, IsMovie: false,
  IsRepeat: false, IsSeries: false, IsVirtualItem: false,
  MediaType: 'Unknown', UnratedType: 'Other', Width: 0, Height: 0, ...values,
});

function createdFolder(row: NativeItemRow, runtimePath: string) {
  const item = committedFolder(row, runtimePath);
  // BaseItemMapper intentionally turns a persisted empty Studios column into
  // [""]. A newly constructed BaseItem has not crossed that cold-read boundary.
  item.Studios = [];
  return item;
}

function committedFolder(row: NativeItemRow, runtimePath: string) {
  const item = mapRecord(row);
  if (!item) throw new TypeError("Cannot set properties of null (setting 'Path')");
  item.Path = runtimePath;
  return item;
}

export async function prepareLibraryRootDirectories(fileSystem: RootFileSystem, programDataPath?: string | null, dataPath?: string | null) {
  if (!programDataPath) return;
  programDataPath = path.resolve(programDataPath);
  dataPath = path.resolve(dataPath ?? path.join(programDataPath, 'data'));
  const rootPath = path.join(programDataPath, 'root');
  const playlistPath = path.join(dataPath, 'playlists');
  await fileSystem.mkdir(programDataPath, { recursive: true });
  const stateRoot = await fileSystem.realpath(programDataPath);
  // A default/in-tree data path remains confined by the program-data root.
  // An explicitly separate DataPath is itself an application-path boundary;
  // its playlists child must remain beneath that resolved boundary.
  const inStateRoot = within(programDataPath, dataPath);
  if (inStateRoot) await checkDirectory(stateRoot, dataPath, fileSystem);
  await fileSystem.mkdir(dataPath, { recursive: true });
  if (inStateRoot) await checkDirectory(stateRoot, dataPath, fileSystem);
  const dataRoot = await fileSystem.realpath(dataPath);
  await checkDirectory(stateRoot, rootPath, fileSystem);
  await checkDirectory(dataRoot, playlistPath, fileSystem);
  await fileSystem.mkdir(rootPath, { recursive: true });
  await checkDirectory(stateRoot, rootPath, fileSystem);
  await fileSystem.mkdir(playlistPath, { recursive: true });
  await checkDirectory(dataRoot, playlistPath, fileSystem);
  const directory = await fileSystem.stat(playlistPath, { bigint: true });
  return { programDataPath, dataPath, rootPath, playlistPath, directory };
}

// A runtime without ApplicationPaths has no persistent root to initialize.
export async function initializeLibraryRoot({ fileSystem, store, programDataPath: program, dataPath: data, metadataPath, configuration = {},
  now = () => new Date().toISOString(), onCommitted = () => {} }: LibraryRootOptions): Promise<Readonly<LibraryRootInitialization> | undefined> {
  if (!program) return;
  if (typeof onCommitted !== 'function') throw new TypeError('Root initialization requires a committed-item callback.');
  const paths = await prepareLibraryRootDirectories(fileSystem, program, data);
  if (!paths) return;
  const { programDataPath, dataPath, rootPath, playlistPath, directory } = paths;
  const identityOptions = { programDataPath, enableCaseSensitiveItemIds: configuration.EnableCaseSensitiveItemIds };
  const rootId = nativeGuid(getNewItemId(rootPath, aggregateType, identityOptions));
  const playlistId = nativeGuid(getNewItemId(playlistPath, playlistType, identityOptions));
  const expandPath = createVirtualPathExpander({ programDataPath, dataPath, metadataPath });
  const reversePath = createVirtualPathReverser({ programDataPath, dataPath, metadataPath });
  return store.serializeWrites(async db => {
    const rootRecord = (await db.rows('BaseItems', { where: { Id: rootId } }))[0];
    const createdAggregate = rootRecord?.Type !== aggregateType;
    const root = !createdAggregate ? rootRecord : folder(rootId, aggregateType, path.basename(rootPath), rootPath, {
      DateCreated: nativeDate(now()), Data: JSON.stringify({ VirtualChildren: [], PhysicalLocationsList: [],
        IsRoot: true, IsHD: false, IsShortcut: false, Width: 0, Height: 0,
        DateLastSaved: '0001-01-01T00:00:00.0000000Z', RemoteTrailers: [] }),
    });
    const existing = (await db.rows('BaseItems', { where: { Id: playlistId } }))[0];
    // Native GetItemById must yield a BasePluginFolder with the same path.
    const reuse = existing?.Type === playlistType
      && ordinalIgnoreCaseKey(expandPath(existing.Path) ?? '') === ordinalIgnoreCaseKey(playlistPath);
    const playlists = reuse ? existing : folder(playlistId, playlistType, 'Playlists', reversePath(playlistPath), {
      DateCreated: nativeDateFromUnixNanoseconds(directory.birthtimeNs),
      DateModified: nativeDateFromUnixNanoseconds(directory.mtimeNs), TopParentId: playlistId,
    });
    if (!createdAggregate && reuse && sameId(playlists.ParentId, rootId)) {
      return Object.freeze({ aggregateFolder: null, playlistsFolder: null,
        freshAggregateFolder: false, freshPlaylistsFolder: false });
    }
    // These are two independent native repository saves. An error in the
    // second save must not roll the successful aggregate save back.
    const rootSaved = now();
    const data: unknown = root.Data == null ? {} : JSON.parse(root.Data);
    if (data === null) throw new TypeError("Cannot set properties of null (setting 'DateLastSaved')");
    if (typeof data !== 'object') throw new TypeError(`Cannot create property 'DateLastSaved' on ${typeof data} '${data}'`);
    Object.assign(data, { DateLastSaved: dateText(rootSaved) });
    const rootRow = await store.transaction(transaction => transaction.upsert('BaseItems', { ...root,
      Path: rootPath, DateLastSaved: nativeDate(rootSaved), Data: JSON.stringify(data) }));
    const initialized: LibraryRootInitialization = { aggregateFolder: createdAggregate ? createdFolder(rootRow, rootPath) : committedFolder(rootRow, rootPath),
      playlistsFolder: null, freshAggregateFolder: createdAggregate, freshPlaylistsFolder: false };
    onCommitted(Object.freeze({ aggregateFolder: initialized.aggregateFolder, playlistsFolder: null,
      freshAggregateFolder: initialized.freshAggregateFolder, freshPlaylistsFolder: false }));
    if (reuse && sameId(playlists.ParentId, rootId)) return Object.freeze(initialized);
    const playlistSaved = now();
    const playlistRow = await store.transaction(async transaction => {
      const saved = await transaction.upsert('BaseItems', { ...playlists,
        ParentId: rootId, DateLastSaved: nativeDate(playlistSaved), Data: null });
      const ancestors = await transaction.rows('AncestorIds', { where: { ItemId: playlistId } });
      if (!ancestors.some(row => sameId(row.ParentItemId, rootId))) {
        await transaction.insert('AncestorIds', { ItemId: playlistId, ParentItemId: rootId });
      }
      for (const row of ancestors) if (!sameId(row.ParentItemId, rootId)) {
        await transaction.delete('AncestorIds', { ItemId: playlistId, ParentItemId: row.ParentItemId });
      }
      return saved;
    });
    initialized.playlistsFolder = reuse
      ? committedFolder(playlistRow, playlistPath) : createdFolder(playlistRow, playlistPath);
    initialized.freshPlaylistsFolder = !reuse;
    onCommitted(Object.freeze({ aggregateFolder: null, playlistsFolder: initialized.playlistsFolder,
      freshAggregateFolder: false, freshPlaylistsFolder: initialized.freshPlaylistsFolder }));
    return Object.freeze(initialized);
  });
}
