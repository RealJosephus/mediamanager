import { imagePathApi, imageIdentityPath, readImageMetadataBytes, sameImageModification } from './image-assets.js';
import { checkSvg } from '../images/processor.js';
import { imageSavePaths, internalImagePath, multipleImages, containingImageFolder } from './image-paths.js';
import { isSchedulesDirectUrl, removeSchedulesDirectArtworkToken, schedulesDirectArtworkUrl } from '../core/live-tv-countries.js';
import { safeOutboundFetch } from './outbound-fetch.js';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { clrTrim } from './whitespace.js';
import { nativeDate } from '../sessions/user-data.js';
import { ImageProcessor } from '../images/processor.js';
import { normalizeProbeFileDate } from '../storage/probe-lifecycle.js';
import { dateTicks, MIN_DATE, nonemptyId } from '../library/records.js';
import { roundEven } from '../images/options.js';
import { nativePathWithin, sameNativePath } from '../library/native-path.js';

const same = (a, b) => ordinalIgnoreCaseKey(a) === ordinalIgnoreCaseKey(b);
const remote = image => /^http/i.test(image.Path);
const belongsToFolder = (filename, folder) => nativePathWithin(filename, folder) && !sameNativePath(filename, folder);
const conversionFailureCodes = new Set(['version-link-conflict', 'invalid-nfo-text', 'http-error', 'io',
  'not-found', 'not-directory', 'is-directory', 'permission-denied',
  'ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'EISDIR', 'EIO', 'ENOSPC', 'EDQUOT', 'EBUSY', 'EROFS',
  'ENOTEMPTY', 'EMFILE', 'ENFILE', 'ENAMETOOLONG', 'ELOOP']);
const conversionFailure = error => conversionFailureCodes.has(error?.code);
const downloadFailure = (reason, code = reason?.code ?? 'http-error') => Object.assign(
  new Error(reason?.message ?? 'The image download failed.', { cause: reason }),
  Object.fromEntries(['status', 'statusCode', 'httpStatus', 'errors', 'details']
    .filter(key => reason?.[key] !== undefined).map(key => [key, reason[key]])), { code });
const extensions = ['.png', '.jpg', '.jpeg', '.webp', '.tbn', '.gif', '.svg'];
const singular = ['Primary', 'Art', 'Banner', 'Box', 'BoxRear', 'Disc', 'Logo', 'Menu', 'Thumb'];
const allImageTypes = [...singular, 'Backdrop', 'Screenshot', 'Chapter', 'Profile'];
export const defaultImageOptions = {
  Movie: { Backdrop: [1, 1280], Art: [0, 0], Disc: [0, 0], Primary: [1, 0], Banner: [0, 0], Thumb: [1, 0], Logo: [1, 0] },
  MusicVideo: { Backdrop: [1, 1280], Art: [0, 0], Disc: [0, 0], Primary: [1, 0], Banner: [0, 0], Thumb: [1, 0], Logo: [1, 0] },
  Series: { Backdrop: [1, 1280], Art: [0, 0], Primary: [1, 0], Banner: [1, 0], Thumb: [1, 0], Logo: [1, 0] },
  MusicAlbum: { Backdrop: [0, 1280], Disc: [0, 0] },
  MusicArtist: { Backdrop: [1, 1280], Banner: [0, 0], Art: [0, 0], Logo: [1, 0] },
  BoxSet: { Backdrop: [1, 1280], Primary: [1, 0], Thumb: [1, 0], Logo: [1, 0], Art: [0, 0], Disc: [0, 0], Banner: [0, 0] },
  Season: { Backdrop: [0, 1280], Primary: [1, 0], Banner: [0, 0], Thumb: [0, 0] },
  Episode: { Backdrop: [0, 1280], Primary: [1, 0] },
};
const mimeTypes = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.tiff': 'image/tiff', '.avif': 'image/avif' };
const modified = file => file.modified ? nativeDate(normalizeProbeFileDate(file.modified)) : '0001-01-01 00:00:00';
const isModified = (previous, current) => {
  const delta = dateTicks(previous ?? '0001-01-01 00:00:00') - dateTicks(modified(current));
  return (delta < 0n ? -delta : delta) > 10000000n;
};
const row = (file, Type) => ({ Path: file.Path, Type, DateModified: modified(file), Width: 0, Height: 0, Blurhash: null });
const remoteRow = (Path, Type) => ({ Path, Type, DateModified: '0001-01-01 00:00:00', Width: 0, Height: 0, Blurhash: null });
const emptyLanguage = value => value == null || value === '';
function imageOption(loaded, type) {
  const configured = loaded.libraryOptions?.TypeOptions?.find(value => value.Type === loaded.item.Type)?.ImageOptions?.find(value => value.Type === type);
  if (configured) return { limit: configured.Limit ?? 1, minWidth: configured.MinWidth ?? 0 };
  const fallback = defaultImageOptions[loaded.item.Type]?.[type] ?? [1, 0];
  return { limit: fallback[0], minWidth: fallback[1] };
}
export function orderRemoteImages(images, requestedLanguage) {
  if (!requestedLanguage || !clrTrim(requestedLanguage)) requestedLanguage = 'en';
  const score = image => ordinalIgnoreCaseEquals(image.Language, requestedLanguage) ? 4
    : ordinalIgnoreCaseEquals(image.Language, 'en') ? 3 : emptyLanguage(image.Language) ? 2 : 0;
  const rating = image => roundEven(Number(image.CommunityRating ?? 0) * 10) / 10;
  return [...images].sort((a, b) => score(b) - score(a) || rating(b) - rating(a) || Number(b.VoteCount ?? 0) - Number(a.VoteCount ?? 0));
}
function waitForDownload(task, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
    const released = () => { signal.removeEventListener('abort', abort); resolve(); };
    signal.addEventListener('abort', abort, { once: true });
    // A URL lock releases after either result. A waiting caller owns its next attempt.
    task.then(released, released);
  });
}

export function publishNativeImageInfos(item, images) {
  item.ImageInfos = images.map(image => ({ Path: image.Path, Type: image.Type,
    DateModified: image.DateModified ?? MIN_DATE, Width: image.Width ?? 0, Height: image.Height ?? 0,
    BlurHash: image.BlurHash ?? (image.Blurhash == null ? null : Buffer.from(image.Blurhash).toString('utf8')) }));
}

const defaultResponseArrayBuffer = new Response().arrayBuffer;
const ftypImageBrands = new Set(['avif', 'avis', 'mif1', 'msf1', 'heic', 'heix', 'hevc', 'hevx']);

function hasValidImageMagic(bytes, mimeType) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return false;
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return false; // reject gzip-disguised payloads
  const isSvgMime = String(mimeType ?? '').toLowerCase() === 'image/svg+xml';
  if (isSvgMime) {
    try { checkSvg(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), 'image.svg'); return true; }
    catch { return false; }
  }
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return true; // PNG
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true; // JPEG
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return true; // GIF
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return true; // WebP
  if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) return true; // BMP
  if (bytes.length >= 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00)
    || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))) return true; // TIFF
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && (bytes[2] === 0x01 || bytes[2] === 0x02) && bytes[3] === 0x00) return true; // ICO/CUR
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = Buffer.from(bytes.buffer, bytes.byteOffset + 8, 4).toString('ascii').toLowerCase();
    if (ftypImageBrands.has(brand)) return true; // AVIF/HEIF
  }
  return false;
}

async function readStreamWithLimit(response, limit, signal, overflowError) {
  if (typeof response.body?.getReader === 'function' && response.arrayBuffer === defaultResponseArrayBuffer) {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    let onAbort;
    try {
      for (;;) {
        signal?.throwIfAborted();
        const read = reader.read();
        let next;
        if (signal) {
          void read.catch(() => {});
          next = await Promise.race([read, new Promise((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) onAbort();
          })]);
          signal.removeEventListener('abort', onAbort);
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
  let raw;
  if (signal) {
    void pending.catch(() => {});
    let onAbort;
    try {
      raw = await Promise.race([pending, new Promise((_, reject) => {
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
  #cache = new Map();
  #cacheBytes = 0;
  #requests = new Map();
  #operations = new Set();
  #cacheTimer;
  #lifetime = new AbortController();
  constructor({ fetch = globalThis.fetch, now = () => Date.now(), logger = { error() {} }, processor = new ImageProcessor({ logger }), monitor,
    maxImageBytes = 50 * 1024 * 1024, maxCacheBytes = 64 * 1024 * 1024, maxCacheEntries = 256, timeoutMs = 30_000,
    allowPrivateAddresses = false, lookup, validateProviderImageBytes = false, schedulesDirectArtworkToken } = {}) {
    Object.assign(this, { fetch, now, logger, processor, monitor, maxImageBytes, maxCacheBytes, maxCacheEntries, timeoutMs,
      allowPrivateAddresses, lookup, validateProviderImageBytes, schedulesDirectArtworkToken });
  }
  #runOperation(signal, operation) {
    this.#lifetime.signal.throwIfAborted();
    const task = operation(signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal);
    this.#operations.add(task);
    task.then(() => this.#operations.delete(task), () => this.#operations.delete(task));
    return task;
  }
  #deleteCacheEntry(url, entry) {
    this.#cache.delete(url);
    this.#cacheBytes = Math.max(0, this.#cacheBytes - (entry?.bytes?.length ?? 0));
  }
  #storeCacheEntry(url, entry) {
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
  async updateImages(loaded, images, { signal, forceUpdate = false, persistImages, markIrreversible } = {}) {
    // The native method freezes outdated image identities before converting
    // any URL. A nested independent save may refresh another pending image,
    // but that image must still be processed in this outer pass.
    const pending = [];
    for (const image of [...images]) {
      signal?.throwIfAborted();
      if (!image.Path) continue;
      if (forceUpdate || remote(image) || !image.Width || !image.Height || !image.Blurhash?.length) { pending.push(image); continue; }
      try { if (isModified(image.DateModified, await loaded.imageAssets.stat(image.Path, { signal }))) pending.push(image); }
      catch (error) { if (signal?.aborted) throw error; this.logger.error(error, 'Cannot get image file information'); }
    }
    if (!pending.length) return false;
    // LibraryManager skips transient live TV records whose parent is also non-library content.
    const source = item => item.SourceType ?? (nonemptyId(item.ChannelId) ? 'Channel' : 'Library');
    const librarySource = item => source(item) === 'Library' || source(item) === 0;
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
          catch (error) { if (signal?.aborted) throw error; if (error?.code === 'http-error' && [403, 404].includes(error.status)) continue; unavailable = false; this.logger.error(error, 'Cannot fetch image'); break; }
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
      const previousHash = image.Blurhash == null ? image.BlurHash : Buffer.from(image.Blurhash).toString('utf8');
      const old = { Width: image.Width, Height: image.Height, DateModified: image.DateModified };
      let input, fullBytes, size = { Width: 0, Height: 0 };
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
      if (sameSourcePrefix && old.Width > 0 && old.Height > 0 && !sizeChanged) hash = previousHash ?? '';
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
  updateReplaceImages(options, foundTypes) {
    if (!options || !foundTypes.length) return;
    if (options.ReplaceAllImages) {
      options.ReplaceAllImages = false;
      options.ReplaceImages = [...allImageTypes];
    }
    const found = new Set(foundTypes);
    options.ReplaceImages = (options.ReplaceImages ?? []).filter(type => !found.has(type));
  }
  async #cleanupEpisodeMetadataDirectory(loaded, signal) {
    const { item } = loaded;
    if (item.Type !== 'Episode' || item.IsVirtualItem || !item.Path) return;
    const api = imagePathApi(item.Path);
    const directory = api.join(containingImageFolder(item), 'metadata');
    try { await loaded.imageAssets.deleteEmptyDirectory(directory, { signal }); }
    catch (error) { if (error?.code !== 'not-found') throw error; }
  }
  async removeForRefresh(loaded, images, signal) {
    let changed = false;
    const metadata = loaded.metadataPath && internalImagePath(loaded.item, loaded.metadataPath);
    const media = loaded.saveLocalMetadataEnabled && loaded.item?.Path && containingImageFolder(loaded.item);
    for (const image of [...images]) {
      if (![...singular, 'Backdrop'].includes(image.Type)) continue;
      const local = !remote(image);
      const removable = local ? belongsToFolder(image.Path, metadata) || belongsToFolder(image.Path, media)
        : loaded.saveLocalMetadataEnabled;
      if (!removable) continue;
      if (local) try { await loaded.imageAssets.delete(image.Path, { signal }); }
      catch (error) { if (!['not-found', 'invalid-path', 'unmapped-path', 'permission-denied'].includes(error?.code)) throw error; }
      images.splice(images.indexOf(image), 1); changed = true;
    }
    await this.#cleanupEpisodeMetadataDirectory(loaded, signal);
    return changed;
  }
  refreshProviders(loaded, images, providers, options = {}) {
    return this.#runOperation(options.signal, signal => this.#refreshProviders(loaded, images, providers, { ...options, signal }));
  }
  async #refreshProviders(loaded, images, providers, options) {
    const { item } = loaded; const signal = options.signal;
    const replacing = type => options.ImageRefreshMode === 'FullRefresh' && Boolean(options.ReplaceAllImages || options.ReplaceImages?.includes(type));
    const oldBackdrops = replacing('Backdrop') ? images.filter(image => image.Type === 'Backdrop') : [];
    const backdropLimit = imageOption(loaded, 'Backdrop').limit + oldBackdrops.length;
    const downloaded = new Set(); let changed = false, failures = 0, errorMessage;
    const supportsDownload = !(item.Type === 'Episode' && item.IsMissingEpisode);
    const useStub = !item.IsFileProtocol || item.Type === 'Person' || item.Type === 'LiveTvProgram';
    const setStub = (type, url) => {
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
          for (const type of types) {
            if (imageOption(loaded, type).limit <= 0 || images.some(image => image.Type === type) && (!replacing(type) || downloaded.has(type))) continue;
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
        let available = [];
        try { available = await provider.getImages(item, { ...loaded.context, signal }) ?? []; }
        catch (error) {
          if (signal?.aborted || error?.name === 'AbortError') throw error;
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
                if (signal?.aborted || error?.name === 'AbortError') throw error;
                if (error?.code === 'http-error' && [403, 404].includes(error.status)) continue;
                if (error?.code === 'http-error') break;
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
              } catch (error) { if (!['not-found', 'invalid-path', 'unmapped-path'].includes(error?.code)) this.logger.error(error, 'Error examining images'); }
              if (duplicate) continue;
            }
            await this.saveRemote(loaded, images, image, { signal, download: async () => source }); changed = true;
          } catch (error) {
            if (signal?.aborted || error?.name === 'AbortError') throw error;
            if (error?.code === 'http-error' && [403, 404].includes(error.status)) continue;
            if (error?.code === 'http-error') break;
            throw error;
          }
        }
      } catch (error) {
        if (error?.name === 'AbortError' || signal?.aborted && (error === signal.reason || provider.imageSource === 'remote')) throw error;
        failures++; errorMessage = error?.message; this.logger.error(error, `Error in ${provider.name} image provider`);
      }
    }
    if (oldBackdrops.length && oldBackdrops.length < images.filter(image => image.Type === 'Backdrop').length) {
      for (const image of oldBackdrops) {
        if (!remote(image)) try { await loaded.imageAssets.delete(image.Path, { signal }); }
        catch (error) { if (!['not-found', 'invalid-path', 'unmapped-path', 'permission-denied'].includes(error?.code)) this.logger.error(error, 'Unable to delete replaced image'); }
        const index = images.indexOf(image); if (index >= 0) images.splice(index, 1);
      }
      await this.#cleanupEpisodeMetadataDirectory(loaded, signal);
      changed = true;
    }
    return { changed, failures, errorMessage };
  }
  async validate(images, assets, signal) {
    let changed = false;
    for (const image of [...images]) if (!remote(image)) {
      try { if ((await assets.stat(image.Path, { signal })).kind === 'file') continue; }
      catch (error) { if (!['not-found', 'invalid-path'].includes(error?.code)) throw error; }
      images.splice(images.indexOf(image), 1); changed = true;
    }
    return changed;
  }
  async merge(images, candidates, loaded, signal, options) {
    let changed = await this.validate(images, loaded.imageAssets, signal);
    const folder = loaded.item?.Path && containingImageFolder(loaded.item);
    const storedWithMedia = candidate => belongsToFolder(candidate.Path, folder);
    const updateFileDate = (old, file) => {
      const current = modified(file);
      if (old.DateModified !== current && (old.Width > 0 || old.Height > 0) && !sameImageModification(old.DateModified, file.modified)) {
        old.Width = old.Height = 0; changed = true;
      }
      old.DateModified = current;
    };
    const foundTypes = [];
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
  async download(url, signal) {
    url = removeSchedulesDirectArtworkToken(url);
    let parsed;
    try { parsed = new URL(url); } catch { throw Object.assign(new Error('The image URL is invalid.'), { code: 'http-error', status: 400 }); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw Object.assign(new Error(`Unsupported image URL scheme '${parsed.protocol}'.`), { code: 'http-error', status: 400 });
    }
    signal = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
    while (true) {
      signal.throwIfAborted();
      const running = this.#requests.get(url);
      if (!running) break;
      await waitForDownload(running, signal);
    }
    this.#expireCache();
    const cached = this.#cache.get(url); if (cached) return cached;
    const task = (async () => {
      const requestSignal = this.timeoutMs > 0 ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : signal;
      let response;
      const artworkUrl = schedulesDirectArtworkUrl(url);
      try {
        let token;
        if (artworkUrl) {
          const listingId = /^#listing=([a-f0-9]{32})$/iu.exec(artworkUrl.hash)?.[1];
          artworkUrl.hash = '';
          token = await this.schedulesDirectArtworkToken?.(requestSignal, listingId);
          if (token) artworkUrl.searchParams.set('token', token);
        }
        response = await safeOutboundFetch(artworkUrl?.href ?? url, {
          fetch: this.fetch,
          signal: requestSignal,
          allowPrivateAddresses: !artworkUrl && this.allowPrivateAddresses === true,
          ...(token && { redirectUrl: target => {
            for (const [name, value] of [...target.searchParams]) if (value === token) target.searchParams.delete(name, value);
            return target;
          } }),
          lookup: this.lookup,
        });
      }
      catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        if (artworkUrl) throw Object.assign(new Error('Schedules Direct artwork could not be fetched.'),
          { code: 'http-error', status: error.status ?? 502, ...(error.sdCode && { sdCode: error.sdCode }) });
        throw downloadFailure(error, 'http-error');
      }
      const value = await this.#readResponse(response, url, requestSignal, { validateMagic: true });
      const entry = { ...value, expires: this.now() + 10000 }; this.#storeCacheEntry(url, entry); this.#expireCache(); return entry;
    })();
    this.#requests.set(url, task); try { return await task; } finally { this.#requests.delete(url); }
  }
  async close() {
    this.#lifetime.abort(); clearTimeout(this.#cacheTimer); this.#cacheTimer = undefined; this.#cache.clear(); this.#cacheBytes = 0;
    await Promise.allSettled([...this.#requests.values(), ...this.#operations]);
  }
  async #readResponse(response, url, signal, { validateMagic = false } = {}) {
    try {
      const limit = this.maxImageBytes;
      if (isSchedulesDirectUrl(url) && response.headers.get('content-type')?.includes('json')) {
        const errorLimit = limit > 0 ? Math.min(limit, 65536) : 65536;
        let result = null;
        try {
          const errorBytes = await readStreamWithLimit(response, errorLimit, signal,
            () => Object.assign(new Error('Schedules Direct error payload exceeded limit.'), { code: 'http-error', status: 413 }));
          result = errorBytes.length ? JSON.parse(errorBytes.toString('utf8')) : null;
        } catch { result = null; }
        throw Object.assign(new Error('Schedules Direct did not return an image.'), {
          code: 'http-error', status: response.status, sdCode: result?.code,
        });
      }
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
  async #downloadProvider(provider, url, signal) {
    let response;
    try { response = await provider.getImageResponse(url, { signal }); }
    catch (error) { if (signal?.aborted || error?.name === 'AbortError') throw error; throw downloadFailure(error); }
    return this.#readResponse(response, url, signal, { validateMagic: this.validateProviderImageBytes === true });
  }
  async saveRemote(loaded, images, image, { signal, index, download, beforeWrite } = {}) {
    const source = await (download ? download(image.Url, signal) : this.download(image.Url, signal));
    return this.#saveImage(loaded, images, { ...source, Type: image.Type }, { signal, index, beforeWrite, createBeforeCopy: false });
  }
  saveImage(loaded, images, image, { signal, index, beforeWrite } = {}) {
    return this.#runOperation(signal, activeSignal => this.#saveImage(loaded, images, image, { signal: activeSignal, index, beforeWrite, createBeforeCopy: true }));
  }
  async #saveImage(loaded, images, image, { signal, index, beforeWrite, createBeforeCopy }) {
    const { item } = loaded;
    const { metadataPath, imageAssets: assets } = loaded.capturePathScope({ imageAssets: loaded.imageAssets });
    const { bytes, mimeType } = image;
    if (createBeforeCopy && !(bytes instanceof Uint8Array)) throw new TypeError('An image source must contain owned bytes.');
    let saveLocally = item.SupportsLocalMetadata && loaded.saveLocalMetadataEnabled && item.ExtraType == null && item.Type !== 'Audio';
    if (item.Type === 'Episode' && image.Type !== 'Primary') saveLocally = false;
    if (!item.IsFileProtocol) saveLocally = item.Type === 'Season' && loaded.series?.Path && loaded.saveLocalMetadataEnabled;
    index ??= multipleImages(image.Type) ? images.filter(value => value.Type === image.Type).length : 0;
    const options = { saveLocally, metadataPath, series: loaded.series, images, configuration: loaded.globalOptions, extraImagePaths: loaded.extraImagePaths };
    const paths = imageSavePaths(item, image.Type, index, mimeType, options);
    const retries = saveLocally ? imageSavePaths(item, image.Type, index, mimeType, { ...options, saveLocally: false }) : [];
    const old = images.filter(value => value.Type === image.Type)[index], oldPath = old?.Path, oldIsLocal = old && !remote(old), saved = [];
    beforeWrite?.();
    for (const [i, path] of paths.entries()) {
      let file;
      const write = async filename => {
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
        if (!['permission-denied', 'unavailable', 'not-supported'].includes(error?.code) || !retries.length) throw error;
        const fallback = retries[i];
        if (!fallback) {
          if (saved.length > 0) continue;
          throw error;
        }
        if (same(path, fallback)) throw error;
        file = await write(fallback);
      }
      saved.push(file);
    }
    if (old) Object.assign(old, { Path: saved[0].Path, DateModified: modified(saved[0]), Width: 0, Height: 0 }); else images.push(row(saved[0], image.Type));
    const storedInternally = oldIsLocal && metadataPath && belongsToFolder(oldPath, internalImagePath(item, metadataPath));
    const storedWithMedia = oldIsLocal && saveLocally && item.Path && belongsToFolder(oldPath, containingImageFolder(item));
    const removeOld = (storedInternally || storedWithMedia) && !saved.some(file => sameNativePath(file.Path, oldPath));
    if (removeOld) {
      this.monitor?.reportFileSystemChangeBeginning(oldPath);
      try { await assets.delete(oldPath, { signal }); } catch (error) { if (error?.code !== 'not-found') throw error; }
      finally { this.monitor?.reportFileSystemChangeComplete(oldPath, false); }
    }
    return saved;
  }
  async importLocalResult(loaded, result, images, options = {}) {
    let changed = false; const foundTypes = [];
    for (const image of result.RemoteImages ?? []) {
      if (images.some(current => current.Type === image.Type) && !options.ReplaceAllImages && !options.ReplaceImages?.includes(image.Type)) continue;
      try { await this.saveRemote(loaded, images, image, options); changed = true; foundTypes.push(image.Type); }
      catch (error) { if (error?.code !== 'http-error') throw error; this.logger.error(error, 'Could not save NFO remote image'); }
    }
    const files = [...result.Images ?? []];
    for (const image of result.LocalImageCandidates ?? []) {
      // DirectoryService.GetFile receives the literal NFO value; Windows FileInfo rejects file URIs.
      if (/^file:/i.test(image.Url)) continue;
      try { const file = await loaded.imageAssets.stat(imageIdentityPath(image.Url), options); if (file.kind === 'file' && !files.some(value => value.Type === image.Type)) files.push({ ...file, Type: image.Type }); }
      catch (error) {
        if (error?.code === 'not-found') continue;
        if (error?.code === 'unmapped-path' || error?.code === 'invalid-path') {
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
