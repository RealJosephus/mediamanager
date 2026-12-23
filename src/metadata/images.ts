import { imagePathApi, imageIdentityPath, isPhotoOriginal, readImageMetadataBytes, sameImageModification } from './image-assets.js';
import { isIsoBmffImageHeader } from '../images/xml-image.js';
import { checkSvg } from '../images/processor.js';
import { imageSavePaths, internalImagePath, multipleImages, containingImageFolder } from './image-paths.js';
import type { ListingsArtworkRequest } from '../plugins/listings-provider-types.js';
import { safeOutboundFetch } from './outbound-fetch.js';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { clrTrim } from './whitespace.js';
import { nativeDate } from '../sessions/user-data.js';
import { ImageProcessor } from '../images/processor.js';
import { normalizeProbeFileDate } from '../storage/probe-lifecycle.js';
import { dateTicks, MIN_DATE, nonemptyId } from '../library/records.js';
import { roundEven } from '../images/options.js';
import { nativePathWithin, sameNativePath } from '../library/native-path.js';
import { failureProperty } from '../core/operation-failure.js';
import type { ReadableStreamReadResult } from 'node:stream/web';
import type { StorageTimestamp } from '../storage/contracts.js';
import type { ImageAssetStat, MetadataImageAssets } from './image-assets.js';
import type { ImagePathItem } from './image-paths.js';
import type { MetadataLogger } from './contracts.js';
import type { OutboundFetchOptions } from './outbound-fetch.js';
import type { MetadataImageProvider, RemoteMetadataImage } from './remote-image-catalog.js';

type ImageKind = string | number;
type ImageDate = StorageTimestamp | null | undefined;
export interface MetadataImageItem extends ImagePathItem {
  ImageInfos?: readonly { Type?: ImageKind | null }[] | null;
  MetadataLanguage?: string | null;
  IsFileProtocol?: boolean | null;
  IsVirtualItem?: boolean;
  IsMissingEpisode?: boolean;
  SupportsLocalMetadata?: boolean | null;
  ExtraType?: string | number | null;
}
interface NativeImageInfo {
  Path?: string | null;
  Type?: ImageKind | null;
  DateModified: StorageTimestamp;
  Width: number;
  Height: number;
  BlurHash: string | null;
}
export interface MetadataExistingImageRow {
  Path?: string | null;
  Type?: ImageKind | null;
  DateModified?: ImageDate;
  Width?: number | null;
  Height?: number | null;
  Blurhash?: Uint8Array | string | null;
  BlurHash?: string | null;
}
export interface MetadataImageRow extends MetadataExistingImageRow {
  Path: string;
  Type: ImageKind;
  Width: number;
  Height: number;
}
export interface MetadataImageFile { Path: string; Type: ImageKind; modified?: ImageDate }
type ImageAssetAccess = Pick<MetadataImageAssets, 'stat' | 'read' | 'write' | 'delete' | 'deleteEmptyDirectory'>;
export interface MetadataImageConfig { ImageSavingConvention?: string | number | null }
export interface MetadataImageLibraryOptions {
  TypeOptions?: readonly ({ Type?: string | null; ImageOptions?: readonly (MetadataImageTypeOption | null)[] | null } | null)[] | null;
}
interface MetadataImageTypeOption { Type?: ImageKind | null; Limit?: number | null; MinWidth?: number | null }
export interface ImageWriteAssets extends Pick<MetadataImageAssets, 'write' | 'delete'> {
  withMetadataPath?(metadataPath: string | null | undefined): ImageWriteAssets;
}
export interface ImageSaveContext {
  item: MetadataImageItem;
  series?: { Path?: string | null } | null;
  globalOptions?: MetadataImageConfig;
  metadataPath?: string | null;
  imageAssets: ImageWriteAssets;
  saveLocalMetadataEnabled?: boolean;
  capturePathScope(overrides: { imageAssets: ImageWriteAssets }): { metadataPath?: string | null; imageAssets: ImageWriteAssets };
  extraImagePaths?: Parameters<typeof imageSavePaths>[4]['extraImagePaths'];
}
export interface MetadataImageContext extends ImageSaveContext {
  parent?: ImagePathItem | null;
  context?: object;
  libraryOptions?: MetadataImageLibraryOptions;
  imageAssets: ImageAssetAccess;
  onImageRemoteChange?(): unknown;
}
interface ImageReplacementOptions { ReplaceAllImages?: boolean; ReplaceImages?: ImageKind[] | null }
interface ImageRefreshOptions extends ImageReplacementOptions { signal?: AbortSignal; ImageRefreshMode?: string | null }
interface ImageUpdateOptions<Image extends MetadataExistingImageRow> {
  signal?: AbortSignal;
  forceUpdate?: boolean;
  persistImages?(images: Image[]): unknown;
  markIrreversible?(): void;
}
export interface ImageBytes { bytes: Uint8Array; mimeType: string; contentLength?: number | null }
interface DownloadedImage extends ImageBytes { bytes: Buffer; contentLength: number | null }
export interface ArtworkDownload {
  url: string;
  owner?: object;
  credential?: string;
  read?(request: ListingsArtworkRequest): Promise<DownloadedImage>;
}
interface CachedImage extends DownloadedImage { expires: number }
interface ImageRemoteInput extends RemoteMetadataImage { Url: string }
interface ImageRemoteSource extends ImageRemoteInput { Type: ImageKind }
export interface ImageMemorySource extends ImageBytes { Type: ImageKind }
type ImageProviderResponse = Pick<Response, 'body' | 'arrayBuffer' | 'headers' | 'ok' | 'status'>;
interface RefreshImageProvider extends MetadataImageProvider {
  getImages?(item: MetadataImageItem, context: Record<string, unknown>): readonly ImageRemoteSource[] | null | undefined
    | PromiseLike<readonly ImageRemoteSource[] | null | undefined>;
  getImage?(item: MetadataImageItem, context: Record<string, unknown>): ImageBytes | null | undefined | PromiseLike<ImageBytes | null | undefined>;
  getImageResponse?(url: string, context: { signal?: AbortSignal }): ImageProviderResponse | PromiseLike<ImageProviderResponse>;
}
interface ImageSaveControls {
  signal?: AbortSignal;
  index?: number | null;
  beforeWrite?(): void;
}
interface RemoteImageSaveControls extends ImageSaveControls {
  download?(url: string, signal?: AbortSignal): ImageBytes | PromiseLike<ImageBytes>;
}
interface LocalImageResult {
  RemoteImages?: readonly ImageRemoteSource[] | null;
  Images?: readonly MetadataImageFile[] | null;
  LocalImageCandidates?: readonly ImageRemoteSource[] | null;
}
interface ImageSize { Width: number; Height: number }
interface ImageMetadataProcessor {
  getImageSize(bytes: Buffer, filename: string, options: { signal?: AbortSignal }): ImageSize | PromiseLike<ImageSize>;
  getImageBlurHash(bytes: Buffer, filename: string, size: ImageSize, options: { signal?: AbortSignal }): string | PromiseLike<string>;
  close?(): unknown;
}
interface ImageMetadataLogger extends MetadataLogger { warn?(message: string): unknown }
interface MetadataImagesOptions {
  fetch?: OutboundFetchOptions['fetch'];
  now?: () => number;
  logger?: ImageMetadataLogger;
  processor?: ImageMetadataProcessor;
  monitor?: { reportFileSystemChangeBeginning(filename: string): unknown; reportFileSystemChangeComplete(filename: string, changed: boolean): unknown };
  maxImageBytes?: number;
  maxCacheBytes?: number;
  maxCacheEntries?: number;
  timeoutMs?: number;
  allowPrivateAddresses?: boolean;
  lookup?: OutboundFetchOptions['lookup'];
  validateProviderImageBytes?: boolean;
  resolveArtwork?(url: string): ArtworkDownload | undefined;
}

const same = (a: string, b: string) => ordinalIgnoreCaseKey(a) === ordinalIgnoreCaseKey(b);
const remote = (image: Pick<MetadataExistingImageRow, 'Path'>) => /^http/i.test(String(image.Path));
const belongsToFolder = (filename: string | null | undefined, folder: string | false | null | undefined) => nativePathWithin(filename, folder) && !sameNativePath(filename, folder);
const conversionFailureCodes = new Set<unknown>(['version-link-conflict', 'invalid-nfo-text', 'http-error', 'io',
  'not-found', 'not-directory', 'is-directory', 'permission-denied',
  'ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'EISDIR', 'EIO', 'ENOSPC', 'EDQUOT', 'EBUSY', 'EROFS',
  'ENOTEMPTY', 'EMFILE', 'ENFILE', 'ENAMETOOLONG', 'ELOOP']);
const conversionFailure = (error: unknown) => conversionFailureCodes.has(failureProperty(error, 'code'));
const downloadFailure = (reason: unknown, code: unknown = failureProperty(reason, 'code') ?? 'http-error') => Object.assign(
  new Error(String(failureProperty(reason, 'message') ?? 'The image download failed.'), { cause: reason }),
  Object.fromEntries(['status', 'statusCode', 'httpStatus', 'errors', 'details']
    .filter(key => failureProperty(reason, key) !== undefined).map(key => [key, failureProperty(reason, key)])), { code });
const failureIs = (error: unknown, ...codes: string[]) => {
  const code = failureProperty(error, 'code');
  return typeof code === 'string' && codes.includes(code);
};
const unavailableDownload = (error: unknown) => {
  if (!failureIs(error, 'http-error')) return false;
  const status = failureProperty(error, 'status');
  return status === 403 || status === 404;
};
const decodeBlurhash = (value: Uint8Array | string) => (typeof value === 'string' ? Buffer.from(value) : Buffer.from(value)).toString('utf8');
const singular = ['Primary', 'Art', 'Banner', 'Box', 'BoxRear', 'Disc', 'Logo', 'Menu', 'Thumb'];
const allImageTypes = [...singular, 'Backdrop', 'Screenshot', 'Chapter', 'Profile'];
export const defaultImageOptions: Readonly<Record<string, Readonly<Record<string, readonly [number, number]>> | undefined>> = {
  Movie: { Backdrop: [1, 1280], Art: [0, 0], Disc: [0, 0], Primary: [1, 0], Banner: [0, 0], Thumb: [1, 0], Logo: [1, 0] },
  MusicVideo: { Backdrop: [1, 1280], Art: [0, 0], Disc: [0, 0], Primary: [1, 0], Banner: [0, 0], Thumb: [1, 0], Logo: [1, 0] },
  Series: { Backdrop: [1, 1280], Art: [0, 0], Primary: [1, 0], Banner: [1, 0], Thumb: [1, 0], Logo: [1, 0] },
  MusicAlbum: { Backdrop: [0, 1280], Disc: [0, 0] },
  MusicArtist: { Backdrop: [1, 1280], Banner: [0, 0], Art: [0, 0], Logo: [1, 0] },
  BoxSet: { Backdrop: [1, 1280], Primary: [1, 0], Thumb: [1, 0], Logo: [1, 0], Art: [0, 0], Disc: [0, 0], Banner: [0, 0] },
  Season: { Backdrop: [0, 1280], Primary: [1, 0], Banner: [0, 0], Thumb: [0, 0] },
  Episode: { Backdrop: [0, 1280], Primary: [1, 0] },
};
const mimeTypes: Readonly<Record<string, string | undefined>> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.tiff': 'image/tiff', '.avif': 'image/avif' };
const modified = (file: { modified?: ImageDate }): string => file.modified ? nativeDate(normalizeProbeFileDate(file.modified)) : '0001-01-01 00:00:00';
const isModified = (previous: ImageDate, current: { modified?: ImageDate }) => {
  const delta = dateTicks(previous ?? '0001-01-01 00:00:00') - dateTicks(modified(current));
  return (delta < 0n ? -delta : delta) > 10000000n;
};
const row = (file: { Path: string; modified?: ImageDate }, Type: ImageKind): MetadataImageRow => ({ Path: file.Path, Type, DateModified: modified(file), Width: 0, Height: 0, Blurhash: null });
const remoteRow = (Path: string, Type: ImageKind): MetadataImageRow => ({ Path, Type, DateModified: '0001-01-01 00:00:00', Width: 0, Height: 0, Blurhash: null });
const emptyLanguage = (value: unknown) => value == null || value === '';
function imageOption(loaded: MetadataImageContext, type: ImageKind) {
  const configured = loaded.libraryOptions?.TypeOptions?.find(value => {
    if (value === null) throw new TypeError("Cannot read properties of null (reading 'Type')");
    return value.Type === loaded.item.Type;
  })?.ImageOptions?.find(value => {
    if (value === null) throw new TypeError("Cannot read properties of null (reading 'Type')");
    return value.Type === type;
  });
  if (configured) return { limit: configured.Limit ?? 1, minWidth: configured.MinWidth ?? 0 };
  const fallback = defaultImageOptions[loaded.item.Type ?? '']?.[type] ?? [1, 0];
  return { limit: fallback[0], minWidth: fallback[1] };
}
export function orderRemoteImages<Image extends RemoteMetadataImage>(images: readonly Image[], requestedLanguage?: string | null) {
  if (!requestedLanguage || !clrTrim(requestedLanguage)) requestedLanguage = 'en';
  const score = (image: Image) => ordinalIgnoreCaseEquals(image.Language, requestedLanguage) ? 4
    : ordinalIgnoreCaseEquals(image.Language, 'en') ? 3 : emptyLanguage(image.Language) ? 2 : 0;
  const rating = (image: Image) => roundEven(Number(image.CommunityRating ?? 0) * 10) / 10;
  return [...images].sort((a, b) => score(b) - score(a) || rating(b) - rating(a) || Number(b.VoteCount ?? 0) - Number(a.VoteCount ?? 0));
}
function waitForDownload(task: PromiseLike<unknown>, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
    const released = () => { signal.removeEventListener('abort', abort); resolve(); };
    signal.addEventListener('abort', abort, { once: true });
    // A URL lock releases after either result. A waiting caller owns its next attempt.
    task.then(released, released);
  });
}

export function publishNativeImageInfos(item: Pick<MetadataImageItem, 'ImageInfos'>, images: readonly MetadataExistingImageRow[]) {
  item.ImageInfos = images.map((image): NativeImageInfo => ({ Path: image.Path, Type: image.Type,
    DateModified: image.DateModified ?? MIN_DATE, Width: image.Width ?? 0, Height: image.Height ?? 0,
    BlurHash: image.BlurHash ?? (image.Blurhash == null ? null : decodeBlurhash(image.Blurhash)) }));
}

const defaultResponseArrayBuffer = new Response().arrayBuffer;

function detectImageMagic(bytes: Uint8Array): string | null {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return null;
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return null; // reject gzip-disguised payloads
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'gif';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'webp';
  if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp';
  if (bytes.length >= 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00)
    || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))) return 'tiff';
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && (bytes[2] === 0x01 || bytes[2] === 0x02) && bytes[3] === 0x00) return 'ico';
  if (isIsoBmffImageHeader(bytes)) return 'isobmff';
  return null;
}

const mimeMagicMap: Readonly<Record<string, string | undefined>> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/pjpeg': 'jpeg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/x-ms-bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'image/avif': 'isobmff',
  'image/heif': 'isobmff',
  'image/heic': 'isobmff',
};

function hasValidImageMagic(bytes: Uint8Array, mimeType: unknown) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return false;
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return false; // reject gzip-disguised payloads
  const normalizedMime = String(mimeType ?? '').split(';')[0].trim().toLowerCase();
  if (normalizedMime === 'image/svg+xml') {
    try { checkSvg(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), 'image.svg'); return true; }
    catch { return false; }
  }
  const detected = detectImageMagic(bytes);
  if (!detected) return false;
  const expected = mimeMagicMap[normalizedMime];
  return expected === undefined || detected === expected;
}

async function readStreamWithLimit(response: ImageProviderResponse, limit: number, signal: AbortSignal | undefined, overflowError: () => Error) {
  if (typeof response.body?.getReader === 'function' && response.arrayBuffer === defaultResponseArrayBuffer) {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    let onAbort: (() => void) | undefined;
    try {
      for (;;) {
        signal?.throwIfAborted();
        const read = reader.read();
        let next: ReadableStreamReadResult<Uint8Array>;
        if (signal) {
          void read.catch(() => {});
          next = await Promise.race([read, new Promise<never>((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) onAbort();
          })]);
          if (onAbort) signal.removeEventListener('abort', onAbort);
          onAbort = undefined;
        } else {
          next = await read;
        }
        if (next.done) break;
        const chunk = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
        total += chunk.length;
        if (limit > 0 && total > limit) throw overflowError();
        chunks.push(chunk);
      }
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const pending = response.arrayBuffer();
  let raw: ArrayBuffer;
  if (signal) {
    void pending.catch(() => {});
    let onAbort: (() => void) | undefined;
    try {
      raw = await Promise.race([pending, new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      })]);
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  } else {
    raw = await pending;
  }
  const bytes = Buffer.from(raw);
  if (limit > 0 && bytes.length > limit) throw overflowError();
  return bytes;
}

export class MetadataImages {
  #cache = new Map<string, CachedImage>();
  #cacheBytes = 0;
  #requests = new Map<string, Promise<CachedImage>>();
  #operations = new Set<Promise<unknown>>();
  #cacheTimer: ReturnType<typeof setTimeout> | undefined;
  #lifetime = new AbortController();
  declare fetch: NonNullable<MetadataImagesOptions['fetch']>;
  declare now: () => number;
  declare logger: ImageMetadataLogger;
  declare processor: ImageMetadataProcessor;
  declare monitor?: MetadataImagesOptions['monitor'];
  declare maxImageBytes: number;
  declare maxCacheBytes: number;
  declare maxCacheEntries: number;
  declare timeoutMs: number;
  declare allowPrivateAddresses: boolean;
  declare lookup?: OutboundFetchOptions['lookup'];
  declare validateProviderImageBytes: boolean;
  #artworkOwners = new WeakMap<object, number>();
  #nextArtworkOwner = 0;
  declare resolveArtwork?: MetadataImagesOptions['resolveArtwork'];
  constructor({ fetch = globalThis.fetch, now = () => Date.now(), logger = { error() {} }, processor = new ImageProcessor({ logger }), monitor,
    maxImageBytes = 50 * 1024 * 1024, maxCacheBytes = 64 * 1024 * 1024, maxCacheEntries = 256, timeoutMs = 30_000,
    allowPrivateAddresses = false, lookup, validateProviderImageBytes = false, resolveArtwork }: MetadataImagesOptions = {}) {
    Object.assign(this, { fetch, now, logger, processor, monitor, maxImageBytes, maxCacheBytes, maxCacheEntries, timeoutMs,
      allowPrivateAddresses, lookup, validateProviderImageBytes, resolveArtwork });
  }
  #runOperation<Result>(signal: AbortSignal | undefined, operation: (signal: AbortSignal) => Promise<Result>) {
    this.#lifetime.signal.throwIfAborted();
    const task = operation(signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal);
    this.#operations.add(task);
    task.then(() => this.#operations.delete(task), () => this.#operations.delete(task));
    return task;
  }
  #deleteCacheEntry(url: string, entry: CachedImage) {
    this.#cache.delete(url);
    this.#cacheBytes = Math.max(0, this.#cacheBytes - (entry?.bytes?.length ?? 0));
  }
  #storeCacheEntry(url: string, entry: CachedImage) {
    const size = entry?.bytes?.length ?? 0;
    if (size > this.maxCacheBytes) return;
    const existing = this.#cache.get(url);
    if (existing) this.#deleteCacheEntry(url, existing);
    for (const [key, oldest] of this.#cache) {
      if (this.#cache.size < this.maxCacheEntries && this.#cacheBytes + size <= this.maxCacheBytes) break;
      this.#deleteCacheEntry(key, oldest);
    }
    this.#cache.set(url, entry);
    this.#cacheBytes += size;
  }
  #expireCache() {
    clearTimeout(this.#cacheTimer); this.#cacheTimer = undefined;
    const now = this.now(); let expires = Infinity;
    for (const [url, entry] of this.#cache) {
      if (entry.expires <= now) this.#deleteCacheEntry(url, entry);
      else expires = Math.min(expires, entry.expires);
    }
    if (expires !== Infinity && !this.#lifetime.signal.aborted) {
      this.#cacheTimer = setTimeout(() => this.#expireCache(), Math.max(1, expires - now));
      this.#cacheTimer.unref?.();
    }
  }
  async updateImages<Image extends MetadataExistingImageRow>(loaded: MetadataImageContext, images: Image[],
    { signal, forceUpdate = false, persistImages, markIrreversible }: ImageUpdateOptions<Image> = {}) {
    // The native method freezes outdated image identities before converting
    // any URL. A nested independent save may refresh another pending image,
    // but that image must still be processed in this outer pass.
    const pending: Image[] = [];
    for (const image of [...images]) {
      signal?.throwIfAborted();
      if (!image.Path) continue;
      if (forceUpdate || remote(image) || !image.Width || !image.Height || !image.Blurhash?.length) { pending.push(image); continue; }
      try { if (isModified(image.DateModified, await loaded.imageAssets.stat(image.Path, { signal }))) pending.push(image); }
      catch (error) { if (signal?.aborted) throw error; this.logger.error(error, 'Cannot get image file information'); }
    }
    if (!pending.length) return false;
    // LibraryManager skips transient live TV records whose parent is also non-library content.
    const source = (item: ImagePathItem) => item.SourceType ?? (nonemptyId(item.ChannelId) ? 'Channel' : 'Library');
    const librarySource = (item: ImagePathItem) => source(item) === 'Library' || source(item) === 0;
    if (!librarySource(loaded.item) && loaded.parent && !librarySource(loaded.parent)) return false;
    let changed = false;
    for (const image of pending) {
      signal?.throwIfAborted(); if (!image.Path || !images.includes(image)) continue;
      let file;
      if (remote(image)) {
        const index = images.filter(value => value.Type === image.Type).indexOf(image); let fetched = false, unavailable = true;
        for (const url of image.Path.split('|')) {
          try {
            await this.saveRemote(loaded, images, { Type: image.Type, Url: url },
              { signal, index, beforeWrite: markIrreversible });
            fetched = true; changed = true; break;
          }
          catch (error) { if (signal?.aborted) throw error; if (unavailableDownload(error)) continue; unavailable = false; this.logger.error(error, 'Cannot fetch image'); break; }
        }
        if (!fetched && unavailable) { images.splice(images.indexOf(image), 1); changed = true; }
        if (fetched || unavailable) {
          try {
            if (loaded.onImageRemoteChange) markIrreversible?.();
            await loaded.onImageRemoteChange?.();
          }
          catch (error) {
            if (signal?.aborted || !conversionFailure(error)) throw error;
            // UpdateImagesAsync tolerates conversion/update I/O failures but
            // does not swallow unrelated database or metadata conflicts.
            this.logger.error(error, 'Cannot fetch image'); continue;
          }
        }
        if (!fetched || !images.includes(image)) continue;
      }
      try { file = await loaded.imageAssets.stat(image.Path, { signal }); }
      catch (error) { if (signal?.aborted) throw error; this.logger.error(error, 'Cannot get image file information'); continue; }
      if (file.kind !== 'file') continue;
      const previousHash = image.Blurhash == null ? image.BlurHash : decodeBlurhash(image.Blurhash);
      const old = { Width: image.Width, Height: image.Height, DateModified: image.DateModified };
      let input: Awaited<ReturnType<typeof readImageMetadataBytes>> | undefined, fullBytes: Buffer | undefined, size: ImageSize = { Width: 0, Height: 0 };
      try {
        input = await readImageMetadataBytes(loaded.imageAssets, image.Path, { signal });
        if (input.complete) fullBytes = input.bytes;
        size = await this.processor.getImageSize(input.bytes, image.Path, { signal });
      }
      catch (error) { if (signal?.aborted) throw error; this.logger.error(error, 'Cannot get image dimensions'); }
      const sameSourcePrefix = input?.complete === false && sameImageModification(old.DateModified, file.modified);
      if (!sameSourcePrefix || size.Width > 0 && size.Height > 0) {
        image.Width = size.Width; image.Height = size.Height;
      }
      const sizeChanged = old.Width !== image.Width || old.Height !== image.Height;
      // Local replacement can leave an old hash on a row with dimensions
      // reset to zero. Retain a hash only when its measured row still matches.
      let hash = '';
      if (sameSourcePrefix && (old.Width ?? 0) > 0 && (old.Height ?? 0) > 0 && !sizeChanged) hash = previousHash ?? '';
      else if (fullBytes) {
        try { hash = await this.processor.getImageBlurHash(fullBytes, image.Path, size, { signal }); }
        catch (error) { if (signal?.aborted) throw error; this.logger.error(error, 'Cannot compute image BlurHash'); }
      }
      image.Blurhash = Buffer.from(hash, 'utf8');
      if (Object.hasOwn(image, 'BlurHash')) image.BlurHash = hash;
      image.DateModified = modified(file);
      changed ||= sizeChanged || previousHash !== hash || old.DateModified !== image.DateModified;
    }
    changed = await this.validate(images, loaded.imageAssets, signal) || changed;
    if (persistImages) {
      markIrreversible?.();
      await persistImages(images);
    }
    return changed;
  }
  updateReplaceImages(options: ImageReplacementOptions | undefined, foundTypes: readonly ImageKind[]) {
    if (!options || !foundTypes.length) return;
    if (options.ReplaceAllImages) {
      options.ReplaceAllImages = false;
      options.ReplaceImages = [...allImageTypes];
    }
    const found = new Set(foundTypes);
    options.ReplaceImages = (options.ReplaceImages ?? []).filter(type => !found.has(type));
  }
  async #cleanupEpisodeMetadataDirectory(loaded: MetadataImageContext, signal?: AbortSignal) {
    const { item } = loaded;
    if (item.Type !== 'Episode' || item.IsVirtualItem || !item.Path) return;
    const api = imagePathApi(item.Path);
    const folder = containingImageFolder(item);
    if (folder == null) throw Object.assign(new TypeError(`The "path" argument must be of type string. Received ${folder}`), { code: 'ERR_INVALID_ARG_TYPE' });
    const directory = api.join(folder, 'metadata');
    try { await loaded.imageAssets.deleteEmptyDirectory(directory, { signal }); }
    catch (error) { if (!failureIs(error, 'not-found', 'not-supported', 'permission-denied')) throw error; }
  }
  async removeForRefresh(loaded: MetadataImageContext, images: MetadataImageRow[], signal?: AbortSignal) {
    let changed = false;
    const metadata = loaded.metadataPath && internalImagePath(loaded.item, loaded.metadataPath);
    const media = loaded.saveLocalMetadataEnabled && loaded.item?.Path && containingImageFolder(loaded.item);
    for (const image of [...images]) {
      if (typeof image.Type !== 'string' || ![...singular, 'Backdrop'].includes(image.Type)) continue;
      if (isPhotoOriginal(loaded.item, image.Path)) continue;
      const local = !remote(image);
      const removable = local ? belongsToFolder(image.Path, metadata) || belongsToFolder(image.Path, media)
        : loaded.saveLocalMetadataEnabled;
      if (!removable) continue;
      if (local) try { await loaded.imageAssets.delete(image.Path, { signal }); }
      catch (error) { if (!failureIs(error, 'not-found', 'invalid-path', 'unmapped-path', 'permission-denied', 'not-supported')) throw error; }
      images.splice(images.indexOf(image), 1); changed = true;
    }
    await this.#cleanupEpisodeMetadataDirectory(loaded, signal);
    return changed;
  }
  refreshProviders(loaded: MetadataImageContext, images: MetadataImageRow[], providers: readonly RefreshImageProvider[], options: ImageRefreshOptions = {}) {
    return this.#runOperation(options.signal, signal => this.#refreshProviders(loaded, images, providers, { ...options, signal }));
  }
  async #refreshProviders(loaded: MetadataImageContext, images: MetadataImageRow[], providers: readonly RefreshImageProvider[], options: ImageRefreshOptions) {
    const { item } = loaded; const signal = options.signal;
    const replacing = (type: ImageKind) => options.ImageRefreshMode === 'FullRefresh' && Boolean(options.ReplaceAllImages || options.ReplaceImages?.includes(type));
    const oldBackdrops = replacing('Backdrop') ? images.filter(image => image.Type === 'Backdrop') : [];
    const backdropLimit = imageOption(loaded, 'Backdrop').limit + oldBackdrops.length;
    const downloaded = new Set<ImageKind>(); let changed = false, failures = 0, errorMessage: unknown;
    const supportsDownload = !(item.Type === 'Episode' && item.IsMissingEpisode);
    const useStub = !item.IsFileProtocol || item.Type === 'Person' || item.Type === 'LiveTvProgram';
    const setStub = (type: ImageKind, url: string) => {
      const value = remoteRow(url, type);
      if (type === 'Backdrop') images.push(value);
      else {
        const old = images.find(image => image.Type === type);
        if (old) images[images.indexOf(old)] = value; else images.push(value);
      }
      changed = true;
    };
    for (const provider of providers) {
      try {
        if (provider.imageSource === 'dynamic') {
          const types = provider.imageTypesFor ? await provider.imageTypesFor(item, { ...loaded.context, signal }) : provider.imageTypes;
          if (!types) throw new TypeError('types is not iterable');
          for (const type of types) {
            if (imageOption(loaded, type).limit <= 0 || images.some(image => image.Type === type) && (!replacing(type) || downloaded.has(type))) continue;
            if (!provider.getImage) throw new TypeError('provider.getImage is not a function');
            const source = await provider.getImage(item, { ...loaded.context, type, signal });
            if (source == null) continue;
            await this.saveImage(loaded, images, { ...source, Type: type }, { signal });
            downloaded.add(type); changed = true;
          }
          continue;
        }
        if (provider.imageSource !== 'remote') throw new TypeError('An image provider must declare its remote or dynamic source.');
        signal?.throwIfAborted();
        if (!supportsDownload) continue;
        const supported = provider.imageTypes ?? [];
        if (!options.ReplaceAllImages && !(options.ReplaceImages?.length)) {
          const missingSingular = singular.some(type => supported.includes(type) && imageOption(loaded, type).limit > 0 && !images.some(image => image.Type === type));
          const missingBackdrops = supported.includes('Backdrop') && images.filter(image => image.Type === 'Backdrop').length < backdropLimit;
          if (!missingSingular && !missingBackdrops) continue;
        }
        let available: readonly ImageRemoteSource[] = [];
        try {
          if (!provider.getImages) throw new TypeError('provider.getImages is not a function');
          available = await provider.getImages(item, { ...loaded.context, signal }) ?? [];
        }
        catch (error) {
          if (signal?.aborted || failureProperty(error, 'name') === 'AbortError') throw error;
          // ProviderManager.GetAvailableRemoteImages logs provider query failures and returns an empty list.
          this.logger.error(error, `${provider.name} failed while listing remote images`);
        }
        const list = orderRemoteImages(available, item.MetadataLanguage);
        for (const type of singular) {
          const setting = imageOption(loaded, type);
          if (!supported.includes(type) || setting.limit <= 0 || images.some(image => image.Type === type) && (!replacing(type) || downloaded.has(type))) continue;
          for (const image of list.filter(value => value.Type === type && (value.Width == null || value.Width >= setting.minWidth))) {
            if (useStub) setStub(type, image.Url);
            else {
              try {
                await this.saveRemote(loaded, images, image, { signal, index: 0, download: (url, activeSignal) => this.#downloadProvider(provider, url, activeSignal) });
                changed = true;
              } catch (error) {
                if (signal?.aborted || failureProperty(error, 'name') === 'AbortError') throw error;
                if (unavailableDownload(error)) continue;
                if (failureIs(error, 'http-error')) break;
                throw error;
              }
            }
            downloaded.add(type); break;
          }
        }
        if (!supported.includes('Backdrop') || imageOption(loaded, 'Backdrop').limit <= 0) continue;
        const backdrops = list.filter(image => image.Type === 'Backdrop')
          .sort((a, b) => Number(emptyLanguage(b.Language)) - Number(emptyLanguage(a.Language)));
        for (const image of backdrops) {
          if (images.filter(value => value.Type === 'Backdrop').length >= backdropLimit) break;
          if (image.Width != null && image.Width < imageOption(loaded, 'Backdrop').minWidth) continue;
          if (useStub) { setStub('Backdrop', image.Url); continue; }
          try {
            const source = await this.#downloadProvider(provider, image.Url, signal);
            if (source.contentLength != null && !replacing('Backdrop')) {
              let duplicate = false;
              for (const current of images.filter(value => value.Type === 'Backdrop' && !remote(value))) try {
                if ((await loaded.imageAssets.stat(current.Path, { signal })).size === BigInt(source.contentLength)) { duplicate = true; break; }
              } catch (error) { if (!failureIs(error, 'not-found', 'invalid-path', 'unmapped-path')) this.logger.error(error, 'Error examining images'); }
              if (duplicate) continue;
            }
            await this.saveRemote(loaded, images, image, { signal, download: async () => source }); changed = true;
          } catch (error) {
            if (signal?.aborted || failureProperty(error, 'name') === 'AbortError') throw error;
            if (unavailableDownload(error)) continue;
            if (failureIs(error, 'http-error')) break;
            throw error;
          }
        }
      } catch (error) {
        if (failureProperty(error, 'name') === 'AbortError' || signal?.aborted && (error === signal.reason || provider.imageSource === 'remote')) throw error;
        failures++; errorMessage = failureProperty(error, 'message'); this.logger.error(error, `Error in ${provider.name} image provider`);
      }
    }
    if (oldBackdrops.length && oldBackdrops.length < images.filter(image => image.Type === 'Backdrop').length) {
      for (const image of oldBackdrops) {
        if (!remote(image) && !isPhotoOriginal(item, image.Path)) try { await loaded.imageAssets.delete(image.Path, { signal }); }
        catch (error) { if (!failureIs(error, 'not-found', 'invalid-path', 'unmapped-path', 'permission-denied')) this.logger.error(error, 'Unable to delete replaced image'); }
        const index = images.indexOf(image); if (index >= 0) images.splice(index, 1);
      }
      await this.#cleanupEpisodeMetadataDirectory(loaded, signal);
      changed = true;
    }
    return { changed, failures, errorMessage };
  }
  async validate(images: MetadataExistingImageRow[], assets: Pick<ImageAssetAccess, 'stat'>, signal?: AbortSignal) {
    let changed = false;
    for (const image of [...images]) if (!remote(image)) {
      try { if ((await assets.stat(image.Path!, { signal })).kind === 'file') continue; }
      catch (error) { if (!failureIs(error, 'not-found', 'invalid-path')) throw error; }
      images.splice(images.indexOf(image), 1); changed = true;
    }
    return changed;
  }
  async merge(images: MetadataImageRow[], candidates: readonly MetadataImageFile[], loaded: MetadataImageContext,
    signal?: AbortSignal, options?: ImageReplacementOptions) {
    let changed = await this.validate(images, loaded.imageAssets, signal);
    const folder = loaded.item?.Path && containingImageFolder(loaded.item);
    const storedWithMedia = (candidate: MetadataImageFile) => belongsToFolder(candidate.Path, folder);
    const updateFileDate = (old: MetadataImageRow, file: MetadataImageFile) => {
      const current = modified(file);
      if (old.DateModified !== current && (old.Width > 0 || old.Height > 0) && !sameImageModification(old.DateModified, file.modified)) {
        old.Width = old.Height = 0; changed = true;
      }
      old.DateModified = current;
    };
    const foundTypes: ImageKind[] = [];
    for (const type of singular) {
      const file = candidates.find(image => image.Type === type); if (!file) continue;
      if (storedWithMedia(file)) foundTypes.push(type);
      const old = images.find(image => image.Type === type);
      if (!old) { images.push(row(file, type)); changed = true; }
      else if (!same(old.Path, file.Path)) { Object.assign(old, { Path: file.Path, DateModified: modified(file), Width: 0, Height: 0 }); changed = true; }
      else updateFileDate(old, file);
    }
    for (const file of candidates.filter(image => image.Type === 'Backdrop')) {
      if (storedWithMedia(file)) foundTypes.push('Backdrop');
      const old = images.find(image => image.Type === 'Backdrop' && same(image.Path, file.Path));
      if (!old) { images.push(row(file, 'Backdrop')); changed = true; }
      else if (!remote(old)) updateFileDate(old, file);
    }
    this.updateReplaceImages(options, foundTypes);
    return changed;
  }
  async download(url: string, signal?: AbortSignal) {
    const source = this.resolveArtwork?.(url);
    url = source?.url ?? url;
    let parsed;
    try { parsed = new URL(url); } catch { throw Object.assign(new Error('The image URL is invalid.'), { code: 'http-error', status: 400 }); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw Object.assign(new Error(`Unsupported image URL scheme '${parsed.protocol}'.`), { code: 'http-error', status: 400 });
    }
    // An extension from a new activation must not inherit an older download or
    // reuse authenticated bytes from a disabled provider.
    let key = url;
    if (source?.owner) {
      let generation = this.#artworkOwners.get(source.owner);
      if (generation === undefined) this.#artworkOwners.set(source.owner, generation = ++this.#nextArtworkOwner);
      key = generation + '\0' + url;
    }
    signal = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
    while (true) {
      signal.throwIfAborted();
      const running = this.#requests.get(key);
      if (!running) break;
      await waitForDownload(running, signal);
    }
    this.#expireCache();
    const cached = this.#cache.get(key); if (cached) return cached;
    const task = (async () => {
      const requestSignal = this.timeoutMs > 0 ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : signal;
      let value;
      if (source?.read) value = await this.#readArtwork(source, requestSignal);
      else {
        let response;
        try {
          response = await safeOutboundFetch(url, { fetch: this.fetch, signal: requestSignal,
            allowPrivateAddresses: this.allowPrivateAddresses === true, lookup: this.lookup });
        } catch (error) {
          if (signal.aborted || failureProperty(error, 'name') === 'AbortError') throw error;
          throw downloadFailure(error, 'http-error');
        }
        value = await this.#readResponse(response, url, requestSignal, { validateMagic: true });
      }
      const entry = { ...value, expires: this.now() + 10000 }; this.#storeCacheEntry(key, entry); this.#expireCache(); return entry;
    })();
    this.#requests.set(key, task); try { return await task; } finally { this.#requests.delete(key); }
  }
  async #readArtwork(source: ArtworkDownload, signal: AbortSignal) {
    const lifetime = new AbortController();
    let transfer: ReturnType<ListingsArtworkRequest['download']> | undefined;
    const download: ListingsArtworkRequest['download'] = (credential, caller) => {
      if (transfer || lifetime.signal.aborted) throw new Error('The artwork request has already been used.');
      const active = AbortSignal.any([signal, lifetime.signal, ...(caller ? [caller] : [])]);
      transfer = this.#fetchArtwork(source, active, credential);
      return transfer;
    };
    try {
      const result = await source.read!({ signal, download });
      // Only a completed host read may enter the cache.
      if (!transfer || result !== await transfer) throw new TypeError('Expected the downloaded artwork.');
      signal.throwIfAborted();
      return result;
    } finally {
      lifetime.abort();
      await transfer?.catch(() => {});
    }
  }
  async #fetchArtwork(source: ArtworkDownload, signal: AbortSignal, credential?: string) {
    const address = new URL(source.url);
    address.hash = '';
    if (credential !== undefined) {
      if (typeof credential !== 'string' || !credential || !source.credential || address.protocol !== 'https:') {
        throw new TypeError('Artwork authorization requires a declared HTTPS query credential.');
      }
      address.searchParams.set(source.credential, credential);
    }
    let response;
    try {
      response = await safeOutboundFetch(address, {
        fetch: this.fetch, signal, lookup: this.lookup,
        redirectUrl: target => {
          if (credential) for (const [name, value] of [...target.searchParams]) {
            if (value === credential || name.toLowerCase() === source.credential!.toLowerCase()) target.searchParams.delete(name);
          }
          return target;
        },
      });
    } catch (error) {
      signal.throwIfAborted();
      throw Object.assign(new Error('Guide artwork could not be fetched.'),
        { code: 'http-error', status: failureProperty(error, 'status') ?? 502 });
    }
    if (!response.headers.get('content-type')?.toLowerCase().includes('json')) {
      return this.#readResponse(response, source.url, signal, { validateMagic: true });
    }
    // Error envelopes are untrusted. Keep them out of the image cache and logs.
    const limit = this.maxImageBytes > 0 ? Math.min(this.maxImageBytes, 65536) : 65536;
    let json: unknown = null;
    try {
      const bytes = await readStreamWithLimit(response, limit, signal, () => new Error('Oversized artwork error.'));
      if (bytes.length) json = JSON.parse(bytes.toString('utf8'));
    } catch { signal.throwIfAborted(); }
    finally { await response.body?.cancel().catch(() => {}); }
    return { status: response.ok ? 404 : response.status, json };
  }
  async close() {
    this.#lifetime.abort(); clearTimeout(this.#cacheTimer); this.#cacheTimer = undefined; this.#cache.clear(); this.#cacheBytes = 0;
    await Promise.allSettled([...this.#requests.values(), ...this.#operations]);
  }
  async #readResponse(response: ImageProviderResponse, url: string, signal?: AbortSignal, { validateMagic = false } = {}): Promise<DownloadedImage> {
    try {
      const limit = this.maxImageBytes;
      if (!response.ok) throw Object.assign(new Error(`Image download returned HTTP ${response.status}.`), { code: 'http-error', status: response.status });
      let mimeType = response.headers.get('content-type')?.split(';')[0];
      if (!mimeType && /\/imagecache\//i.test(url)) mimeType = 'image/png';
      if (!mimeType || mimeType.toLowerCase() === 'application/octet-stream') {
        let pathname = '';
        try { pathname = new URL(url).pathname; } catch { pathname = String(url ?? ''); }
        mimeType = mimeTypes[imagePathApi(url).extname(pathname).toLowerCase()] ?? 'application/octet-stream';
      }
      if (!/^image\//i.test(mimeType)) throw Object.assign(new Error(`Request returned '${mimeType}' instead of an image type`), { code: 'http-error', status: 404 });
      const contentLengthHeader = response.headers.get('content-length');
      const contentLength = contentLengthHeader != null && /^\d+$/.test(contentLengthHeader) ? Number(contentLengthHeader) : null;
      const tooLarge = () => Object.assign(new Error('The remote image exceeds the maximum supported size.'), { code: 'http-error', status: 413 });
      if (contentLength != null && limit > 0 && contentLength > limit) throw tooLarge();
      const bytes = await readStreamWithLimit(response, limit, signal, tooLarge);
      signal?.throwIfAborted();
      if (validateMagic && !hasValidImageMagic(bytes, mimeType)) {
        throw Object.assign(new Error('The remote response did not contain valid image data.'), { code: 'http-error', status: 415 });
      }
      return { mimeType, bytes, contentLength };
    } finally { await response.body?.cancel?.().catch(() => {}); }
  }
  async #downloadProvider(provider: RefreshImageProvider, url: string, signal?: AbortSignal) {
    let response;
    try {
      if (!provider.getImageResponse) throw new TypeError('provider.getImageResponse is not a function');
      response = await provider.getImageResponse(url, { signal });
    }
    catch (error) { if (signal?.aborted || failureProperty(error, 'name') === 'AbortError') throw error; throw downloadFailure(error); }
    return this.#readResponse(response, url, signal, { validateMagic: this.validateProviderImageBytes === true });
  }
  async saveRemote(loaded: ImageSaveContext, images: MetadataExistingImageRow[], image: ImageRemoteInput,
    { signal, index, download, beforeWrite }: RemoteImageSaveControls = {}) {
    const source = await (download ? download(image.Url, signal) : this.download(image.Url, signal));
    return this.#saveImage(loaded, images, { ...source, Type: image.Type }, { signal, index, beforeWrite, createBeforeCopy: false });
  }
  saveImage(loaded: ImageSaveContext, images: MetadataImageRow[], image: ImageMemorySource, { signal, index, beforeWrite }: ImageSaveControls = {}) {
    return this.#runOperation(signal, activeSignal => this.#saveImage(loaded, images, image, { signal: activeSignal, index, beforeWrite, createBeforeCopy: true }));
  }
  async #saveImage(loaded: ImageSaveContext, images: MetadataExistingImageRow[], image: ImageBytes & Pick<MetadataExistingImageRow, 'Type'>,
    { signal, index, beforeWrite, createBeforeCopy }: ImageSaveControls & { createBeforeCopy: boolean }) {
    const { item } = loaded;
    const { metadataPath, imageAssets: assets } = loaded.capturePathScope({ imageAssets: loaded.imageAssets });
    const { bytes, mimeType } = image;
    if (createBeforeCopy && !(bytes instanceof Uint8Array)) throw new TypeError('An image source must contain owned bytes.');
    let saveLocally = item.SupportsLocalMetadata && loaded.saveLocalMetadataEnabled && item.ExtraType == null && item.Type !== 'Audio' && item.Type !== 'Photo';
    if (item.Type === 'Episode' && image.Type !== 'Primary') saveLocally = false;
    if (!item.IsFileProtocol) saveLocally = item.Type === 'Season' && Boolean(loaded.series?.Path) && loaded.saveLocalMetadataEnabled;
    index ??= multipleImages(image.Type) ? images.filter(value => value.Type === image.Type).length : 0;
    const options = { saveLocally: Boolean(saveLocally), metadataPath, series: loaded.series, images, configuration: loaded.globalOptions, extraImagePaths: loaded.extraImagePaths };
    if (typeof image.Type !== 'string') throw new TypeError('type.toLowerCase is not a function');
    const paths = imageSavePaths(item, image.Type, index, mimeType, options);
    const retries = saveLocally ? imageSavePaths(item, image.Type, index, mimeType, { ...options, saveLocally: false }) : [];
    const old = images.filter(value => value.Type === image.Type)[index], oldPath = old?.Path, oldIsLocal = old && !remote(old), saved: ImageAssetStat[] = [];
    let fellBackToInternal = false;
    beforeWrite?.();
    for (const [i, path] of paths.entries()) {
      let file;
      const write = async (filename: string) => {
        const parent = imagePathApi(filename).dirname(filename);
        try {
          this.monitor?.reportFileSystemChangeBeginning(filename);
          this.monitor?.reportFileSystemChangeBeginning(parent);
          // ImageSaver opens FileMode.Create before the cancellation-aware copy.
          if (createBeforeCopy) await assets.write(filename, Buffer.alloc(0));
          return await assets.write(filename, bytes, { signal });
        } finally {
          this.monitor?.reportFileSystemChangeComplete(filename, false);
          this.monitor?.reportFileSystemChangeComplete(parent, false);
        }
      };
      try { file = await write(path); }
      catch (error) {
        if (!failureIs(error, 'permission-denied', 'unavailable', 'not-supported', 'read-only') || !retries.length) throw error;
        const fallback = retries[i];
        if (!fallback) {
          if (saved.length > 0) continue;
          throw error;
        }
        if (same(path, fallback)) throw error;
        file = await write(fallback);
        fellBackToInternal = true;
      }
      saved.push(file);
    }
    if (old) Object.assign(old, { Path: saved[0].Path, DateModified: modified(saved[0]), Width: 0, Height: 0 }); else images.push(row(saved[0], image.Type));
    if (!oldIsLocal || oldPath == null || isPhotoOriginal(item, oldPath) || saved.some(file => sameNativePath(file.Path, oldPath))) return saved;

    // ImageSaver reads the active metadata directory after writing the replacement.
    const cleanup = loaded.capturePathScope({ imageAssets: loaded.imageAssets });
    const storedInternally = cleanup.metadataPath && belongsToFolder(oldPath, internalImagePath(item, cleanup.metadataPath));
    const storedWithMedia = saveLocally && !fellBackToInternal && item.Path && belongsToFolder(oldPath, containingImageFolder(item));
    if (storedInternally || storedWithMedia) {
      this.monitor?.reportFileSystemChangeBeginning(oldPath);
      try { await cleanup.imageAssets.delete(oldPath, { signal }); }
      catch (error) {
        if (!failureIs(error, 'not-found') && !(storedWithMedia && !storedInternally && failureIs(error, 'not-supported'))) throw error;
      }
      finally { this.monitor?.reportFileSystemChangeComplete(oldPath, false); }
    }
    return saved;
  }
  async importLocalResult(loaded: MetadataImageContext, result: LocalImageResult, images: MetadataImageRow[], options: ImageRefreshOptions = {}) {
    let changed = false; const foundTypes: ImageKind[] = [];
    for (const image of result.RemoteImages ?? []) {
      if (images.some(current => current.Type === image.Type) && !options.ReplaceAllImages && !options.ReplaceImages?.includes(image.Type)) continue;
      try { await this.saveRemote(loaded, images, image, options); changed = true; foundTypes.push(image.Type); }
      catch (error) { if (!failureIs(error, 'http-error')) throw error; this.logger.error(error, 'Could not save NFO remote image'); }
    }
    const files = [...result.Images ?? []];
    for (const image of result.LocalImageCandidates ?? []) {
      // DirectoryService.GetFile receives the literal NFO value; Windows FileInfo rejects file URIs.
      if (/^file:/i.test(image.Url)) continue;
      try { const file = await loaded.imageAssets.stat(imageIdentityPath(image.Url), options); if (file.kind === 'file' && !files.some(value => value.Type === image.Type)) files.push({ ...file, Type: image.Type }); }
      catch (error) {
        if (failureIs(error, 'not-found')) continue;
        if (failureIs(error, 'unmapped-path', 'invalid-path')) {
          this.logger.warn?.(`Skipping unmapped or invalid local NFO image path: ${image.Url}`);
          continue;
        }
        throw error;
      }
    }
    this.updateReplaceImages(options, foundTypes);
    return await this.merge(images, files, loaded, options.signal, options) || changed;
  }
}
