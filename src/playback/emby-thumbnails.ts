import sharp from 'sharp';
import { failureProperty } from '../core/operation-failure.js';
import { MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS } from '../images/options.js';
import { nonemptyId } from '../library/records.js';
import { nativeGuid, wireGuid } from '../users/native.js';
import { missingTrickplayImage, trickplaySheet } from './trickplay.js';
import type { TrickplayInfoRow, TrickplayItem, TrickplayLibrary } from './trickplay.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { UserSnapshot } from '../users/user-contracts.js';

export interface PreviewStore {
  library: TrickplayLibrary;
  store: Pick<PostgresStore<PostgresDatabase>, 'run'>;
  fileSystem: Pick<StorageFileSystem, 'readFile'>;
  previewMediaFiles?: Pick<StorageFileSystem, 'readFile'>;
}
const group = (item: TrickplayItem) => wireGuid(nonemptyId(item.PrimaryVersionId) ? item.PrimaryVersionId : item.Id);

export async function visibleVersion(library: TrickplayLibrary, itemId: string, version: string, user?: UserSnapshot | null) {
  try {
    const item = await library.getItemRecord(itemId, { user });
    if (itemId === version) return item;
    const source = await library.getItemRecord(version, { user });
    if (group(item) === group(source)) return source;
  } catch (error) {
    if (failureProperty(error, 'status') !== 404) throw error;
  }
}

function valid(info: TrickplayInfoRow) {
  const { Width, Height, TileWidth, TileHeight, ThumbnailCount, Interval } = info;
  return [Width, Height, TileWidth, TileHeight, ThumbnailCount, Interval].every(value => Number.isSafeInteger(value) && value > 0)
    && Width * TileWidth <= MAX_IMAGE_DIMENSION && Height * TileHeight <= MAX_IMAGE_DIMENSION
    && Width * TileWidth * Height * TileHeight <= MAX_IMAGE_PIXELS
    && Number.isSafeInteger(ThumbnailCount * Interval * 10000);
}

// Pick the smallest sheet resolution that meets the requested width. The
// signature pins it, even if the player scales maxWidth for a high DPI display.
export async function previewLayout(store: PreviewStore['store'], id: string, width: number, signal: AbortSignal) {
  const rows = await store.run(db => db.rows('TrickplayInfos', { where: { ItemId: nativeGuid(id) },
    orderBy: [{ column: 'Width' }] }), { signal });
  const layouts = rows.filter(valid);
  return layouts.find(row => row.Width >= width) ?? layouts.at(-1);
}

export async function previewImage({ library, fileSystem, previewMediaFiles = fileSystem }: PreviewStore, item: TrickplayItem, info: TrickplayInfoRow,
  ticks: number, width: number, quality: number, signal: AbortSignal) {
  const frame = ticks / (info.Interval * 10000);
  if (!Number.isSafeInteger(frame) || frame < 0 || frame >= info.ThumbnailCount) return;
  const perSheet = info.TileWidth * info.TileHeight, relative = frame % perSheet;
  const sheet = await trickplaySheet(library, item, info, Math.floor(frame / perSheet));
  if (!sheet) return;
  const files = sheet.withMedia ? previewMediaFiles : fileSystem;
  let bytes: Buffer;
  try {
    bytes = await files.readFile(sheet.path, { signal, maxBytes: 64 * 1024 * 1024 });
  } catch (error) {
    if ((error instanceof RangeError || missingTrickplayImage.has(failureProperty(error, 'code')))
      && !failureProperty(error, 'errors')) return;
    throw error;
  }
  signal.throwIfAborted();
  const left = relative % info.TileWidth * info.Width;
  const top = Math.floor(relative / info.TileWidth) * info.Height;
  // Only process a JPEG sheet. Do not feed imported documents or arbitrary
  // image formats to the rasterizer under a misleading file extension.
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return;
  const input = sharp(bytes, { failOn: 'warning', limitInputPixels: MAX_IMAGE_PIXELS });
  const metadata = await input.metadata().catch(() => undefined);
  if (metadata?.format !== 'jpeg' || !metadata.width || !metadata.height || metadata.width > info.Width * info.TileWidth
    || metadata.height > info.Height * info.TileHeight || left + info.Width > metadata.width || top + info.Height > metadata.height) return;
  signal.throwIfAborted();
  const region = input.extract({ left, top, width: info.Width, height: info.Height });
  if (width < info.Width) region.resize({ width, withoutEnlargement: true });
  const image = await region.jpeg({ quality }).toBuffer().catch(() => undefined);
  signal.throwIfAborted();
  return image;
}
