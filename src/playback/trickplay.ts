import { EOL } from 'node:os';
import { mediaTokenParameter } from '../core/authorization.js';
import { BinaryResult, vfsStreamResult } from '../http/binary-result.js';
import { notFound } from '../http/binding.js';
import { imagePathApi } from '../metadata/image-assets.js';
import { nativeContainingFolderPath, nativeFileName, nativeFileNameWithoutExtension } from '../library/native-path.js';
import { nativeGuid, wireGuid } from '../users/native.js';
import { failureProperty } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { UserSnapshot } from '../users/user-contracts.js';

export interface TrickplayItem { Id: string; Type: string; Path?: string | null; PrimaryVersionId?: string | null }
interface TrickplayFolderOptions { SaveTrickplayWithMedia?: boolean }
export interface TrickplayInfoRow {
  ItemId: string;
  Width: number;
  Height: number;
  Bandwidth: number;
  Interval: number;
  ThumbnailCount: number;
  TileHeight: number;
  TileWidth: number;
}
declare module '../database/postgres-contracts.js' {
  interface PostgresRuntimeTables {
    TrickplayInfos: TrickplayInfoRow;
  }
}
export interface TrickplayLibrary {
  getItemRecord(id: string | undefined, options: { user?: UserSnapshot | null }): PromiseLike<TrickplayItem>;
  getCollectionFolders(item: TrickplayItem): readonly TrickplayItem[] | PromiseLike<readonly TrickplayItem[]>;
  options: { libraryOptions?: Map<string, TrickplayFolderOptions> | Readonly<Record<string, TrickplayFolderOptions | undefined>> | null; dataPath?: string | null };
}
type TrickplayStore = Pick<PostgresStore<PostgresDatabase>, 'run'>;
type TrickplayFileSystem = Pick<StorageFileSystem, 'accessPath' | 'vfs'>;
interface TrickplayRequest { user?: UserSnapshot | null; signal?: AbortSignal; token?: string | null; embyClient?: boolean }

// Tile streams read the VFS directly, while individual frames use the
// filesystem facade, which translates storage errors to native error codes.
export const missingTrickplayImage: ReadonlySet<unknown> = new Set([
  'not-found', 'not-directory', 'is-directory', 'permission-denied', 'ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES',
]);
const readInfo = (store: TrickplayStore, itemId: string, width: number | undefined, signal?: AbortSignal) => store.run(async db =>
  (await db.rows('TrickplayInfos', { where: { ItemId: nativeGuid(itemId), Width: width }, limit: 1 }))[0], { signal });

export function readTrickplayResolutions(store: TrickplayStore, itemId: string | null | undefined, { signal }: Pick<TrickplayRequest, 'signal'> = {}) {
  return store.run(db => db.rows('TrickplayInfos', { where: { ItemId: nativeGuid(itemId) }, columns: ['Width', 'Height', 'Bandwidth'] }), { signal });
}

export function trickplayDirectory(item: TrickplayItem, dataPath?: string | null, saveWithMedia?: boolean) {
  if (saveWithMedia) {
    const folder = nativeContainingFolderPath(item), name = nativeFileName(item.Path);
    if (!folder || !name) return;
    return imagePathApi(folder).join(folder, nativeFileNameWithoutExtension(name) + '.trickplay');
  }
  if (!dataPath) return;
  const id = nativeGuid(item.Id).toLowerCase();
  return imagePathApi(dataPath).join(dataPath, 'trickplay', id.slice(0, 2), id);
}

export async function trickplayPlaylist({ library, store }: { library: TrickplayLibrary; store: TrickplayStore }, itemId: string | undefined,
  width: number | undefined, { user, token, embyClient, signal }: TrickplayRequest = {}) {
  let item: TrickplayItem;
  try { item = await library.getItemRecord(itemId, { user }); }
  catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
  const info = await readInfo(store, item.Id, width, signal);
  if (!info || info.ThumbnailCount <= 0) return notFound();
  const perTile = info.TileWidth * info.TileHeight;
  if (perTile <= 0) throw new Error('The saved trickplay tile layout is invalid.');
  const count = Math.ceil(info.ThumbnailCount / perTile);
  const duration = (thumbnails: number) => (info.Interval * thumbnails / 1000).toFixed(3).replace(/\.?0+$/u, '');
  const tile = `#EXT-X-TILES:RESOLUTION=${info.Width}x${info.Height},LAYOUT=${info.TileWidth}x${info.TileHeight},DURATION=${duration(1)}`;
  const suffix = `.jpg?MediaSourceId=${wireGuid(itemId)}&${mediaTokenParameter(embyClient)}=${encodeURIComponent(token ?? '')}`;
  const lines = ['#EXTM3U', `#EXT-X-TARGETDURATION:${count}`, '#EXT-X-VERSION:7',
    '#EXT-X-MEDIA-SEQUENCE:1', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-IMAGES-ONLY'];
  for (let index = 0; index < count; index++) {
    lines.push(`#EXTINF:${duration(Math.min(perTile, info.ThumbnailCount - index * perTile))},`, tile, index + suffix);
  }
  lines.push('#EXT-X-ENDLIST', '');
  return BinaryResult.bytes(Buffer.from(lines.join(EOL)), 'application/vnd.apple.mpegurl; charset=utf-8');
}

export async function trickplayTile({ library, store, fileSystem, previewMediaFiles = fileSystem }: {
  library: TrickplayLibrary; store: TrickplayStore; fileSystem: TrickplayFileSystem; previewMediaFiles?: TrickplayFileSystem },
  itemId: string | undefined, width: number | undefined, index: number | undefined, { user, signal }: TrickplayRequest) {
  let item: TrickplayItem;
  try { item = await library.getItemRecord(itemId, { user }); }
  catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
  const info = await readInfo(store, item.Id, width, signal);
  if (!info) return notFound();

  const sheet = await trickplaySheet(library, item, info, index);
  if (!sheet) return notFound();
  const files = sheet.withMedia ? previewMediaFiles : fileSystem, { vfs } = files;
  let accessPath: string;
  try {
    accessPath = files.accessPath(sheet.path);
    if ((await vfs.stat(accessPath, { signal })).kind !== 'file') return notFound();
  }
  catch (error) {
    if (missingTrickplayImage.has(failureProperty(error, 'code')) && !failureProperty(error, 'errors')) return notFound();
    throw error;
  }
  return vfsStreamResult(vfs, accessPath, { contentType: 'image/jpeg', physicalFile: true, ranges: false, attachment: true });
}

export async function trickplaySheet(library: TrickplayLibrary, item: TrickplayItem, info: TrickplayInfoRow, index: number | undefined) {
  const folders = item.Type === 'CollectionFolder' ? [item] : await library.getCollectionFolders(item);
  const folderId = folders.find(folder => folder.Type === 'CollectionFolder')?.Id;
  const options = library.options.libraryOptions;
  const libraryOptions = !folderId ? undefined : options instanceof Map ? options.get(wireGuid(folderId)) ?? options.get(folderId)
    : options?.[folderId] ?? options?.[wireGuid(folderId)];
  const withMedia = !!libraryOptions?.SaveTrickplayWithMedia;
  const directory = trickplayDirectory(item, library.options.dataPath, withMedia);
  if (directory) return { withMedia, path: imagePathApi(directory).join(directory, `${info.Width} - ${info.TileWidth}x${info.TileHeight}`, `${index}.jpg`) };
}
