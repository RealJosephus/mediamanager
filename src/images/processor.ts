import path from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { md5Guid } from '../core/identity.js';
import { NativeLruCache } from '../core/native-lru.js';
import { failureProperty } from '../core/operation-failure.js';
import { dateTicks } from '../library/records.js';
import { XmlTokenCursor } from '../core/xml-stream.js';
import { encodeBlurhash, blurhashComponents } from './blurhash.js';
import { hasDefaultImageOptions, imageMime, imageExtension, newImageSize, roundEven, assertImageDimensions, foregroundAlpha,
  MAX_IMAGE_PIXELS } from './options.js';
import { hasXmlImagePrefix, isGzipImage } from './xml-image.js';
import { resizeNearestPixels } from './renderer.js';
import { encodeImagePixels } from './render-worker.js';
import { decodeJpegScaled } from './jpeg-codec/index.js';
import type { Metadata, Sharp } from 'sharp';
import type { StorageTimestamp } from '../storage/contracts.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { MetadataImageAssets } from '../metadata/image-assets.js';
import type { ImageOutputFormat, ImageSize, ImageTransformOptions, RequestedImageFormat } from './options.js';

type CacheFileSystem = Pick<StorageFileSystem, 'mkdir' | 'stat' | 'readFile' | 'writeFile'>;
type ImageReadAssets = Pick<MetadataImageAssets, 'read' | 'stat'>;
interface ImageRequestSignal { signal?: AbortSignal }
interface ImageProcessorOptions {
  fileSystem?: CacheFileSystem;
  logger?: { error(error: unknown, message?: string): unknown };
  parallelLimit?: number;
  cachePath?: string | null;
  storageCacheKey?: unknown;
  withStorageGeneration?<Result>(operation: () => Result): Result | PromiseLike<Awaited<Result>>;
}
export interface ProcessImageSource {
  Path: string;
  DateModified?: StorageTimestamp | null;
  Width?: number | null;
  Height?: number | null;
}
export interface ProcessImageOptions extends ImageTransformOptions, ImageRequestSignal {
  item?: { Type?: string | null; Orientation?: string | number | null };
  image: ProcessImageSource;
  assets: ImageReadAssets;
  RequiresAutoOrientation?: boolean;
  skipPassthroughRead?: boolean;
}
type ImageProcessingResult = { mimeType: string | undefined } & (
  | { original: true; path: string; dateModified: StorageTimestamp | null | undefined; bytes?: undefined }
  | { original: false; path: string | null | undefined; dateModified: string; bytes: Buffer }
);

const supported = new Set(['jpeg', 'jpg', 'png', 'dng', 'webp', 'gif', 'bmp', 'ico', 'astc', 'ktx', 'pkm', 'wbmp', 'cr2', 'nef', 'arw', 'svg']);
const extension = (value: string) => path.extname(value).slice(1).toLowerCase();
const originalResult = (image: ProcessImageSource) =>
  ({ path: image.Path, mimeType: imageMime(image.Path), dateModified: image.DateModified, original: true as const });
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');
// Guard against truncated or corrupted cache files by checking container framing before serving.
function completeCacheEntry(bytes: Buffer, format: ImageOutputFormat) {
  if (format === 'Jpg') return bytes.length > 4 && bytes.readUInt16BE(0) === 0xffd8 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9;
  if (format === 'Webp') return bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WEBP' && bytes.readUInt32LE(4) === bytes.length - 8;
  return bytes.subarray(0, 8).equals(pngSignature) && bytes.subarray(-12).equals(pngEnd);
}
const activeSvgElements = new Set(['script', 'foreignobject', 'iframe', 'object', 'embed', 'animate',
  'animatemotion', 'animatetransform', 'animatecolor', 'set', 'discard']);
const invalidSvg = (cause?: unknown) => Object.assign(new Error('SVG external or nested resources are not supported.', { cause }),
  { code: 'unsafe-image', status: 400 });
const fragment = /^#[^\s'"()<>]+$/u;
const svgCssAttributes = new Set(['style', 'fill', 'stroke', 'filter', 'clip-path', 'mask', 'marker', 'marker-start',
  'marker-mid', 'marker-end', 'cursor', 'color-profile']);
const cssStringResources = new Set(['src', 'image', 'image-set', '-webkit-image-set', 'cross-fade']);

function safeSvgCss(css: string) {
  if (/[\\\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(css)) return false;
  const identifier = /[-_a-z0-9\u0080-\uffff]+/iy;
  const readName = (index: number) => { identifier.lastIndex = index; return identifier.exec(css)?.[0] ?? ''; };
  const space = (start: number) => {
    let index = start;
    while (index < css.length && /[ \t\r\n]/u.test(css[index])) index++;
    return index;
  };
  const trivia = (start: number) => {
    let index = space(start);
    while (css.startsWith('/*', index)) {
      const end = css.indexOf('*/', index + 2);
      if (end < 0) return css.length;
      index = space(end + 2);
    }
    return index;
  };
  const quotedEnd = (start: number) => {
    const end = css.indexOf(css[start], start + 1);
    return end >= 0 && !/[\r\n]/u.test(css.slice(start, end)) ? end : -1;
  };
  for (let index = trivia(0); index < css.length; index = trivia(index)) {
    if (css[index] === '"' || css[index] === "'") {
      const end = quotedEnd(index);
      if (end < 0) return false;
      index = end + 1;
      continue;
    }
    const atRule = css[index] === '@';
    if (atRule) index = trivia(index + 1);
    const token = readName(index);
    if (!token) { index++; continue; }
    const name = token.toLowerCase();
    index = trivia(index + token.length);
    if (atRule && name === 'import') return false;
    if (css[index] !== '(') continue;
    if (cssStringResources.has(name)) return false;
    if (name !== 'url') continue;
    const start = space(index + 1), quoted = css[start] === '"' || css[start] === "'";
    let end = quoted ? quotedEnd(start) : start;
    if (!quoted) while (end < css.length && !/[ \t\r\n)]/u.test(css[end])) end++;
    if (end < 0 || !fragment.test(css.slice(start + Number(quoted), end))) return false;
    index = quoted ? trivia(end + 1) : space(end);
    if (css[index] !== ')') return false;
    index++;
  }
  return true;
}

const MAX_SVG_ELEMENTS = 10_000;
const MAX_SVG_DEPTH = 64;
const MAX_SVG_ATTRIBUTES = 128;

export function checkSvg(bytes: Buffer, filename: string) {
  if (isGzipImage(bytes)) throw Object.assign(new Error('Compressed SVG images are not supported.'), { code: 'unsafe-image', status: 400 });
  if (extension(filename) !== 'svg' && !hasXmlImagePrefix(bytes)) return;
  if (bytes.length > 2 * 1024 * 1024) throw invalidSvg();
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^<\?xml\s+[^?]*\?>/u, '');
    const cursor = new XmlTokenCursor(text), tags: string[] = [];
    let rootSeen = false, embeddedPixels = 0, elementCount = 0, stylesheet: string | null = null;
    for (let token; (token = cursor.readToken()).type !== 'eof';) {
      if (token.type === 'processing-instruction') throw invalidSvg();
      if (token.type === 'end') {
        if (tags.pop() !== token.name) throw invalidSvg();
        if (stylesheet !== null) {
          if (!safeSvgCss(stylesheet)) throw invalidSvg();
          stylesheet = null;
        }
      }
      if (token.type === 'text') {
        if (!tags.length && token.value.trim()) throw invalidSvg();
        if (stylesheet !== null) stylesheet += token.value;
      }
      if (token.type !== 'start') continue;
      if (++elementCount > MAX_SVG_ELEMENTS) throw invalidSvg();
      const local = token.name.split(':').at(-1)?.toLowerCase() ?? '';
      if (!tags.length) {
        if (rootSeen || local !== 'svg') throw invalidSvg();
        rootSeen = true;
      }
      if (activeSvgElements.has(local) || stylesheet !== null) throw invalidSvg();
      if (!token.empty) {
        if (tags.length >= MAX_SVG_DEPTH) throw invalidSvg();
        tags.push(token.name);
        if (local === 'style') stylesheet = '';
      }
      const attributes = Object.entries(token.attributes);
      if (attributes.length > MAX_SVG_ATTRIBUTES) throw invalidSvg();
      for (const [name, value] of attributes) {
        if (typeof value !== 'string') throw invalidSvg();
        const attribute = name.split(':').at(-1)?.toLowerCase() ?? '';
        if (name.toLowerCase() === 'xml:base' || /^on[a-z]/u.test(attribute)
          || svgCssAttributes.has(attribute) && !safeSvgCss(value)) throw invalidSvg();
        if (attribute !== 'href' && attribute !== 'src' || fragment.test(value.trim())) continue;
        const payload = /^data:image\/png;base64,([a-z0-9+/=\s]+)$/iu.exec(value.trim())?.[1];
        if (local !== 'image' || !payload) throw invalidSvg();
        const png = Buffer.from(payload, 'base64');
        if (png.length < 33 || !png.subarray(0, 8).equals(pngSignature) || !png.subarray(-12).equals(pngEnd)
          || png.toString('ascii', 12, 16) !== 'IHDR') throw invalidSvg();
        const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
        assertImageDimensions(width, height);
        embeddedPixels += width * height;
        if (embeddedPixels > MAX_IMAGE_PIXELS) throw invalidSvg();
      }
    }
    if (!rootSeen || tags.length) throw invalidSvg();
  } catch (error) {
    if (failureProperty(error, 'code') === 'unsafe-image') throw error;
    throw invalidSvg(error);
  }
}

const uploadFormatAliases: Readonly<Record<string, string | undefined>> = { jpg: 'jpeg', tif: 'tiff', avif: 'heif', heic: 'heif', heif: 'heif' };
const allowedRasterFormats = new Set(['jpeg', 'png', 'webp', 'gif', 'tiff', 'heif', 'avif', 'jp2', 'jxl', 'bmp']);
export async function validateImageUpload(bytes: Buffer, suffix: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const ext = extension('upload' + suffix);
  const expected = uploadFormatAliases[ext] ?? ext;
  checkSvg(bytes, 'upload' + suffix);
  try {
    const metadata = await sharp(bytes, { failOn: 'warning', limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
    if (metadata.format === 'svg') checkSvg(bytes, 'image.svg');
    const actual = uploadFormatAliases[metadata.format ?? ''] ?? metadata.format;
    if (!metadata.format || actual !== expected || (actual !== 'svg' && !allowedRasterFormats.has(metadata.format))) {
      throw new Error('Image format does not match Content-Type.');
    }
    assertImageDimensions(metadata.width, metadata.height);
  } catch (error) {
    if (failureProperty(error, 'code') === 'unsafe-image') throw error;
    throw Object.assign(new Error('Invalid or unsupported image.'), { code: 'invalid-image', status: 400, cause: error });
  }
  signal?.throwIfAborted();
}
async function run(pipeline: Sharp, signal?: AbortSignal) {
  signal?.throwIfAborted();
  // Sharp's buffer operation runs independently of its Duplex stream. Wait
  // for the native callback so cancellation cannot release the slot early.
  try { return await pipeline.toBuffer({ resolveWithObject: true }); }
  finally { signal?.throwIfAborted(); }
}
export class ImageProcessor {
  #options: ImageProcessorOptions;
  #pending = new Set<Promise<unknown>>();
  #waiting = new Set<() => void>();
  #lifetime = new AbortController();
  #sourceSizes = new NativeLruCache<string, ImageSize>(512);
  declare readonly fileSystem?: CacheFileSystem;
  declare readonly logger: NonNullable<ImageProcessorOptions['logger']>;
  declare readonly parallelLimit: number;
  constructor(options: ImageProcessorOptions = {}) {
    const { fileSystem, logger = { error() {} }, parallelLimit = 1 } = options;
    this.#options = options;
    Object.assign(this, { fileSystem, logger, parallelLimit });
  }
  get cachePath() { return this.#options.cachePath; }
  #runInSlot<Result>(signal: AbortSignal, operation: () => Result | PromiseLike<Result>): Promise<Result> {
    return new Promise<Result>((resolve, reject) => {
      signal.throwIfAborted();
      const available = () => this.#pending.size < Math.max(1, Number(this.parallelLimit) || 1);
      const cancel = () => { this.#waiting.delete(start); reject(signal.reason); };
      const start = () => {
        this.#waiting.delete(start);
        signal.removeEventListener('abort', cancel);
        const task = Promise.resolve().then(() => { signal.throwIfAborted(); return operation(); });
        this.#pending.add(task);
        void task.then(resolve, reject).finally(() => {
          this.#pending.delete(task);
          if (available()) this.#waiting.values().next().value?.();
        });
      };
      if (available()) start();
      else {
        this.#waiting.add(start);
        signal.addEventListener('abort', cancel, { once: true });
      }
    });
  }
  async getImageSize(bytes: Buffer, filename: string, { signal }: ImageRequestSignal = {}) {
    signal?.throwIfAborted(); if (!bytes.length) return { Width: 0, Height: 0 };
    checkSvg(bytes, filename);
    try {
      const meta = await sharp(bytes, { failOn: 'none', limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
      signal?.throwIfAborted();
      if (meta.format === 'svg') checkSvg(bytes, 'image.svg');
      return { Width: meta.width ?? 0, Height: meta.height ?? 0 };
    } catch (error) {
      if (signal?.aborted || failureProperty(error, 'code') === 'unsafe-image') throw error;
      return { Width: 0, Height: 0 };
    }
  }
  async getImageBlurHash(bytes: Buffer, filename: string, size: ImageSize, { signal }: ImageRequestSignal = {}) {
    if (!(size.Width > 0 && size.Height > 0) || !supported.has(extension(filename)) || extension(filename) === 'svg') return '';
    this.#lifetime.signal.throwIfAborted();
    signal = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
    return this.#runInSlot(signal, () => this.#getImageBlurHash(bytes, filename, size, signal));
  }
  async #getImageBlurHash(bytes: Buffer, filename: string, size: ImageSize, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!bytes.length) throw Object.assign(new Error('The image header could not be decoded.'), { code: 'invalid-image' });
    checkSvg(bytes, filename);
    let metadata: Metadata;
    try {
      metadata = await sharp(bytes, { failOn: 'warning', limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
    } catch (error) {
      if (signal.aborted) throw error;
      throw Object.assign(new Error('The image header could not be decoded.'), { code: 'invalid-image', cause: error });
    }
    signal.throwIfAborted();
    if (metadata.format === 'svg') {
      checkSvg(bytes, 'image.svg');
      throw Object.assign(new Error('SVG images are not supported for BlurHash.'), { code: 'unsafe-image', status: 400 });
    }
    if (!metadata.format || !allowedRasterFormats.has(metadata.format)) {
      throw Object.assign(new Error('Invalid or unsupported image.'), { code: 'invalid-image', status: 400 });
    }
    const original = { Width: metadata.width ?? 0, Height: metadata.height ?? 0 };
    if (!(original.Width > 0 && original.Height > 0)) throw Object.assign(new Error('The image header could not be decoded.'), { code: 'invalid-image' });
    assertImageDimensions(original.Width, original.Height);
    const scale = Math.fround(Math.min(Math.fround(128 / original.Width), Math.fround(128 / original.Height)));
    const jpeg = metadata.format === 'jpeg';
    const webp = metadata.format === 'webp';
    let decoded;
    if (jpeg) decoded = await decodeJpegScaled(bytes, scale, { signal });
    else {
      let input = sharp(bytes, { failOn: 'warning', limitInputPixels: MAX_IMAGE_PIXELS });
      // Skia's WebP codec scales during decoding before BlurHashSharp applies its second scale.
      if (scale < 1 && webp) input = input.resize(Math.max(1, Math.trunc(Math.fround(original.Width * scale))),
        Math.max(1, Math.trunc(Math.fround(original.Height * scale))), { kernel: 'nearest', fastShrinkOnLoad: true });
      decoded = await run(input.toColourspace('srgb').ensureAlpha().raw(), signal);
    }
    const { data, info } = decoded;
    let pixels = data, width = info.width, height = info.height;
    if (original.Width > 128 || original.Height > 128) {
      const targetWidth = Math.max(1, roundEven(Math.fround(width * scale))), targetHeight = Math.max(1, roundEven(Math.fround(height * scale)));
      pixels = resizeNearestPixels(pixels, width, height, targetWidth, targetHeight); width = targetWidth; height = targetHeight;
    }
    return encodeBlurhash(pixels, width, height, ...blurhashComponents(size.Width, size.Height));
  }
  async process(options: ProcessImageOptions) {
    this.#lifetime.signal.throwIfAborted();
    const signal = options.signal ? AbortSignal.any([options.signal, this.#lifetime.signal]) : this.#lifetime.signal;
    const convert = () => this.#process({ ...options, signal }, this.cachePath, this.#options.storageCacheKey);
    return this.#runInSlot(signal, () => this.#options.withStorageGeneration ? this.#options.withStorageGeneration(convert) : convert());
  }
  async #process({ item = {}, image, assets, signal, ...options }: ProcessImageOptions & { signal: AbortSignal },
    cachePath: string | null | undefined, storageKey: unknown): Promise<ImageProcessingResult> {
    const original = originalResult(image);
    const size = image.Width != null && image.Height != null && image.Width > 0 && image.Height > 0
      ? { Width: image.Width, Height: image.Height } : undefined;
    signal.throwIfAborted();
    let source;
    try { source = await assets.stat(image.Path, { signal }); } catch (error) { if (failureProperty(error, 'code') === 'not-found') return original; throw error; }
    if (original.mimeType === 'image/gif') return original;
    const autoOrient = item.Type === 'Photo' && item.Orientation !== 'TopLeft' && item.Orientation !== 1;
    const isSvgPath = extension(image.Path) === 'svg';
    if (hasDefaultImageOptions(options, image.Path, size) && (!autoOrient || options.RequiresAutoOrientation === false)) {
      if (isSvgPath) {
        const rawBytes = await assets.read(image.Path, { signal });
        checkSvg(rawBytes, image.Path);
      }
      return original;
    }
    const formats: readonly RequestedImageFormat[] = options.SupportedOutputFormats ?? ['Jpg', 'Png'];
    const transparency = ['png', 'webp', 'gif', 'svg'].includes(extension(image.Path));
    const format = formats.includes('Webp') ? 'Webp' : transparency && formats.includes('Png') ? 'Png'
      : formats.find((value): value is ImageOutputFormat => typeof value === 'string' && ['Webp', 'Jpg', 'Png', 'Svg'].includes(value)) ?? 'Jpg';
    const outputFormat = format === 'Svg' ? 'Png' : format;
    if (!supported.has(extension(image.Path))) return original;
    try {
      if (format === 'Svg' && !isSvgPath) throw new Error('SVG output requires SVG input.');
      let bytes, version = source?.version;
      const strongVersion = Boolean(version && source?.versionReliability === 'strong');
      if (cachePath && !strongVersion) {
        bytes = await assets.read(image.Path, { signal });
        version = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
      }
      let sourceKey = cachePath && JSON.stringify([image.Path, String(dateTicks(image.DateModified)), storageKey, version, autoOrient]);
      const knownSize = sourceKey && this.#sourceSizes.get(sourceKey);
      let cache: string | null | undefined;
      if (knownSize && cachePath && sourceKey) {
        if (!autoOrient && hasDefaultImageOptions(options, image.Path, knownSize)) return original;
        const target = newImageSize(options, knownSize);
        assertImageDimensions(target.Width, target.Height);
        cache = this.#cacheFile(cachePath, sourceKey, target, options, outputFormat);
        const hit = await this.#readCache(cache, outputFormat, signal);
        if (hit) return hit;
      }
      if (!bytes) {
        bytes = await assets.read(image.Path, { signal });
        if (sourceKey && strongVersion) {
          const current = await assets.stat(image.Path, { signal }).catch(error => {
            signal.throwIfAborted();
            if (failureProperty(error, 'code') !== 'not-found') throw error;
          });
          if (current?.versionReliability !== 'strong' || current.version !== version) sourceKey = undefined;
        }
      }
      checkSvg(bytes, image.Path);
      const metadata = await sharp(bytes, { failOn: 'warning', limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
      signal.throwIfAborted();
      if (metadata.format === 'svg') checkSvg(bytes, 'image.svg');
      else if (!metadata.format || !allowedRasterFormats.has(metadata.format)) {
        throw Object.assign(new Error('Invalid or unsupported image.'), { code: 'invalid-image', status: 400 });
      }
      const orientedWidth = autoOrient && (metadata.orientation ?? 1) >= 5 ? metadata.height : metadata.width;
      const orientedHeight = autoOrient && (metadata.orientation ?? 1) >= 5 ? metadata.width : metadata.height;
      assertImageDimensions(orientedWidth, orientedHeight);
      if (hasDefaultImageOptions(options, image.Path, { Width: orientedWidth, Height: orientedHeight }) && !autoOrient) return original;
      const target = newImageSize(options, { Width: orientedWidth, Height: orientedHeight });
      assertImageDimensions(target.Width, target.Height);
      let pipeline = sharp(bytes, { failOn: 'warning', limitInputPixels: MAX_IMAGE_PIXELS }); if (autoOrient) pipeline = pipeline.autoOrient();
      const decoded = await run(pipeline.ensureAlpha().raw(), signal);
      assertImageDimensions(decoded.info.width, decoded.info.height);
      const decodedSize = { Width: decoded.info.width, Height: decoded.info.height };
      if (sourceKey) this.#sourceSizes.set(sourceKey, decodedSize);
      if (hasDefaultImageOptions(options, image.Path, decodedSize) && !autoOrient) return original;
      const resolvedTarget = newImageSize(options, decodedSize);
      assertImageDimensions(resolvedTarget.Width, resolvedTarget.Height);
      const resolvedCache = cachePath && sourceKey && this.#cacheFile(cachePath, sourceKey, resolvedTarget, options, outputFormat);
      if (resolvedCache && resolvedCache !== cache) {
        const hit = await this.#readCache(resolvedCache, outputFormat, signal);
        if (hit) return hit;
      }
      cache = resolvedCache;
      const quality = encoderQuality(options.Quality);
      const output = await encodeImagePixels(decoded, resolvedTarget, options, outputFormat, quality, signal);
      signal.throwIfAborted();
      let dateModified = new Date().toISOString();
      if (cache) {
        try {
          const files = this.fileSystem;
          if (!files) throw new TypeError("Cannot read properties of undefined (reading 'mkdir')");
          await files.mkdir(path.dirname(cache), { recursive: true, signal });
          await files.writeFile(cache, output, { signal, atomic: true });
          dateModified = (await files.stat(cache)).mtime.toISOString();
        } catch (error) {
          signal.throwIfAborted();
          const code = failureProperty(failureProperty(error, 'details'), 'nativeCode') ?? failureProperty(error, 'code');
          if (code !== 'ENOTSUP' && code !== 'ENOSPC' && code !== 'EDQUOT') throw error;
          // A cache mount can fail to store an otherwise complete response.
          cache = undefined;
        }
      }
      return { bytes: output, path: cache, mimeType: imageMime('image' + imageExtension(outputFormat)), dateModified, original: false };
    } catch (error) {
      const code = failureProperty(error, 'code');
      if (signal.aborted || code === 'unsafe-image' || code === 'invalid-image' || code === 'image-dimensions-limit') throw error;
      this.logger.error(error, 'Error encoding image');
      return original;
    }
  }
  async #readCache(cache: string, format: ImageOutputFormat, signal: AbortSignal): Promise<ImageProcessingResult | undefined> {
    try {
      const files = this.fileSystem;
      if (!files) throw new TypeError("Cannot read properties of undefined (reading 'readFile')");
      const bytes = await files.readFile(cache, { signal });
      if (!completeCacheEntry(bytes, format)) return;
      const info = await files.stat(cache);
      signal.throwIfAborted();
      return { bytes, path: cache, mimeType: imageMime(cache), dateModified: info.mtime.toISOString(), original: false };
    } catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
  }
  #cacheFile(cachePath: string, sourceKey: string, target: ImageSize, options: ImageTransformOptions, format: ImageOutputFormat) {
    const percent = options.PercentPlayed ?? 0, blur = options.Blur ?? 0;
    const keyParts = {
      quality: encoderQuality(options.Quality),
      format,
      width: target.Width,
      height: target.Height,
      progressPixels: percent > 0 ? roundEven((target.Width - 1) * percent / 100) : null,
      inactiveProgressOverlay: !(percent > 0) && percent !== 0,
      unplayedCount: options.UnplayedCount ?? null,
      blur: blur > 0 ? Math.min(blur, 100) : null,
      backgroundColor: options.BackgroundColor?.trim() ? options.BackgroundColor : null,
      foregroundAlpha: foregroundAlpha(options.ForegroundLayer),
    };
    const id = md5Guid(JSON.stringify([1, sourceKey, keyParts])), guid = `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
    return path.join(cachePath, 'resized-images', guid[0], guid + imageExtension(format));
  }
  async close() { this.#lifetime.abort(); await Promise.allSettled(this.#pending); this.#sourceSizes.clear(); }
}

const encoderQuality = (quality?: number | null) => Math.max(0, Math.min(100, quality ?? 100));
