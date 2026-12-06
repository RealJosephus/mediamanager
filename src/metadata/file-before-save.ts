import { dateTicks, MIN_DATE } from '../library/records.js';
import { normalizeProbeFileDate, probeFileChanged, probeIsVideo } from '../storage/probe-lifecycle.js';
import { ItemUpdateType } from './save-manager.js';
import { failureProperty } from '../core/operation-failure.js';
import type { StorageTimestamp } from '../storage/contracts.js';
import type { ExactInteger } from '../storage/range.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { MetadataLogger } from './contracts.js';

type FileMetadataItem = Pick<Parameters<typeof probeIsVideo>[0], 'Type'> & Parameters<typeof probeFileChanged>[0]
  & { Path?: string | null; IsFileProtocol?: boolean | null; DateCreated?: string | null; Size?: ExactInteger | null };
interface FileMetadataInfo {
  exists?: boolean;
  modified?: StorageTimestamp | null;
  created?: StorageTimestamp | null;
  size?: ExactInteger | null;
  kind?: string;
}
interface FileMetadataContext {
  context: { accessPath?: string | null };
  fileSystemMetadata?(): FileMetadataInfo | null | undefined | PromiseLike<FileMetadataInfo | null | undefined>;
  metadataConfiguration?: { UseFileCreationTimeForDateAdded?: boolean | null } | null;
}
type FileMetadataVfs = Pick<VirtualFileSystem, 'stat'>;
interface FileMetadataOptions<Item extends FileMetadataItem> {
  vfs?: FileMetadataVfs;
  invalidateExternalData?(item: Item, options: { previousDateModified?: string | null }): unknown;
}

async function fileInfo(loaded: FileMetadataContext, vfs?: FileMetadataVfs): Promise<FileMetadataInfo | null | undefined> {
  if (loaded.fileSystemMetadata) return loaded.fileSystemMetadata();
  if (!loaded.context.accessPath) return null;
  if (!vfs) throw new TypeError("Cannot read properties of undefined (reading 'stat')");
  try { return await vfs.stat(loaded.context.accessPath); }
  catch (error) { if (failureProperty(error, 'code') === 'not-found') return null; throw error; }
}

export async function beforeSaveFileMetadata<Item extends FileMetadataItem>(item: Item, loaded: FileMetadataContext,
  { vfs, invalidateExternalData }: FileMetadataOptions<Item> = {}) {
  if (!item.Path) return ItemUpdateType.None;
  const info = await fileInfo(loaded, vfs);
  if (!info || info.exists === false || info.modified == null || !probeFileChanged(item, info.modified)) return ItemUpdateType.None;
  const previousDateModified = item.DateModified;
  // The native entity is mutated before cleanup. Cleanup failure keeps these
  // values in memory and prevents the first repository save from running.
  item.DateModified = normalizeProbeFileDate(info.modified);
  if ((loaded.metadataConfiguration?.UseFileCreationTimeForDateAdded ?? true) && info.created != null
    && dateTicks(normalizeProbeFileDate(info.created)) > dateTicks(MIN_DATE)) {
    item.DateCreated = normalizeProbeFileDate(info.created);
  }
  if (probeIsVideo(item)) {
    if (!invalidateExternalData) throw new TypeError('invalidateExternalData is not a function');
    await invalidateExternalData(item, { previousDateModified });
  }
  return ItemUpdateType.MetadataImport;
}

export async function updateFileMetadataForSave(item: FileMetadataItem, loaded: FileMetadataContext,
  { vfs, logger }: { vfs?: FileMetadataVfs; logger?: MetadataLogger } = {}) {
  if (!item.IsFileProtocol) return;
  let info;
  // Native TryGetFileSystemMetadata logs failures and still saves the item.
  // Neither this lookup nor BeforeSave receives the request cancellation token.
  try { info = await fileInfo(loaded, vfs); }
  catch (error) { logger?.error(error, 'Error getting metadata file information'); return; }
  if (!info) return;
  if (info.modified != null) item.DateModified = normalizeProbeFileDate(info.modified);
  if (info.kind !== 'directory') item.Size = info.size ?? 0n;
}
