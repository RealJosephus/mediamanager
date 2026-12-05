import { hostFolderCapacity } from '../../packages/plugin-sdk/storage/host-capacity.js';
import { idKey } from '../library/records.js';
import { identityPathStyle } from '../storage/uri.js';
import type { EncodingPaths } from '../core/encoding-paths.js';
import type { StorageCapacity, StorageRequest } from '../storage/contracts.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { VirtualFileSystem } from '../storage/vfs.js';

type LoadCapacity = (path: string, options: StorageRequest) => StorageCapacity | null | PromiseLike<StorageCapacity | null>;

interface LibraryStorageFolder {
  ItemId?: string | null;
  Name?: string | null;
  Locations: readonly string[];
}

export interface SystemStorageServices {
  applicationPaths?: { programDataPath?: string | null; cachePath?: string | null; metadataPath?: string | null; logDirectoryPath?: string | null };
  imageProcessor?: { readonly cachePath?: string | null };
  encodingPaths?: Pick<EncodingPaths, 'getTranscodePath'>;
  libraryConfiguration?: {
    getVirtualFolders(): readonly LibraryStorageFolder[] | PromiseLike<readonly LibraryStorageFolder[]>;
  };
  fileSystem?: Partial<Pick<StorageFileSystem, 'getSpace'>>;
  mediaStorage?: { vfs: Pick<VirtualFileSystem, 'getSpace'>; identityMap?: Pick<IdentityAccessMap, 'resolve'> };
}

const noCapacity = { FreeSpace: -1, UsedSpace: -1 };
const byteCount = (value: unknown) => typeof value === 'bigint' ? value >= 0n
  : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

async function folderStorage(filename?: string | null, load?: LoadCapacity, signal?: AbortSignal) {
  const Path = filename ?? '';
  if (!Path || !load) return { Path, ...noCapacity };
  let capacity;
  try { capacity = await load(Path, { signal }); }
  catch { signal?.throwIfAborted(); }
  if (!capacity || !byteCount(capacity.freeBytes) || !byteCount(capacity.usedBytes)) return { Path, ...noCapacity };
  const { freeBytes: FreeSpace, usedBytes: UsedSpace, storageType: StorageType, deviceId: DeviceId } = capacity;
  return { Path, FreeSpace, UsedSpace, StorageType, DeviceId };
}

export async function getSystemStorage({
  applicationPaths = {}, imageProcessor, encodingPaths, libraryConfiguration, fileSystem, mediaStorage,
}: SystemStorageServices, signal?: AbortSignal) {
  const { programDataPath, cachePath, metadataPath, logDirectoryPath } = applicationPaths;
  const transcodePath = await encodingPaths?.getTranscodePath();
  const folders = await libraryConfiguration?.getVirtualFolders() ?? [];
  const mappedMetadata = fileSystem?.getSpace?.bind(fileSystem);
  const mappedMedia: LoadCapacity | undefined = mediaStorage && ((identityPath, options) => {
    const identityMap = mediaStorage.identityMap;
    if (identityMap == null) throw new TypeError(`Cannot read properties of ${identityMap} (reading 'resolve')`);
    return mediaStorage.vfs.getSpace(identityMap.resolve({ identityPath, style: identityPathStyle(identityPath) }), options);
  });
  const [ProgramDataFolder, CacheFolder, LogFolder, ImageCacheFolder, InternalMetadataFolder, TranscodingTempFolder, Libraries] =
    await Promise.all([
      folderStorage(programDataPath, hostFolderCapacity, signal),
      folderStorage(cachePath, hostFolderCapacity, signal),
      folderStorage(logDirectoryPath, hostFolderCapacity, signal),
      folderStorage(imageProcessor?.cachePath, mappedMetadata, signal),
      folderStorage(metadataPath, mappedMetadata, signal),
      folderStorage(transcodePath, hostFolderCapacity, signal),
      Promise.all(folders.filter(folder => folder.ItemId).map(async folder => ({
        Id: idKey(folder.ItemId), Name: folder.Name,
        Folders: await Promise.all(folder.Locations.map(location => folderStorage(location, mappedMedia, signal))),
      }))),
    ]);
  return { ProgramDataFolder, WebFolder: { Path: '', ...noCapacity }, ImageCacheFolder, CacheFolder,
    LogFolder, InternalMetadataFolder, TranscodingTempFolder, Libraries };
}
