import path from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { md5Guid } from '../core/identity.js';
import { dateTicks } from '../library/records.js';
import { XmlTokenCursor } from '../core/xml-stream.js';
import { encodeBlurhash, blurhashComponents } from './blurhash.js';
import { hasDefaultImageOptions, imageMime, imageExtension, newImageSize, roundEven, assertImageDimensions, MAX_IMAGE_PIXELS } from './options.js';
import { renderPixels, resizeNearestPixels, stripCanvasColorProfile } from './renderer.js';
import { decodeJpegScaled } from './jpeg-codec/index.js';

const supported = new Set(['jpeg', 'jpg', 'png', 'dng', 'webp', 'gif', 'bmp', 'ico', 'astc', 'ktx', 'pkm', 'wbmp', 'cr2', 'nef', 'arw', 'svg']);
const extension = value => path.extname(value).slice(1).toLowerCase();
const originalResult = image => ({ path: image.Path, mimeType: imageMime(image.Path), dateModified: image.DateModified, original: true });
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');
// Older cache writers could leave a prefix of the encoder output at its final name.
function completeCacheEntry(bytes, format) {
  if (format === 'Jpg') return bytes.length > 4 && bytes.readUInt16BE(0) === 0xffd8 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9;
  if (format === 'Webp') return bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WEBP' && bytes.readUInt32LE(4) === bytes.length - 8;
  return bytes.subarray(0, 8).equals(pngSignature) && bytes.subarray(-12).equals(pngEnd);
}
function isGzipBytes(bytes) {
  return bytes?.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}
function firstXmlTagOffset(bytes) {
  if (!bytes?.length) return -1;
  let index = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (index < bytes.length) {
    const byte = bytes[index];
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === 0x0c) { index++; continue; }
    if (byte !== 0x3c) return -1;
    // Skip XML declarations (<?...?>) and comments (<!--...-->) across the full buffer.
    if (bytes[index + 1] === 0x3f) {
      const end = bytes.indexOf('?>', index + 2, 'ascii');
      if (end < 0) return index;
      index = end + 2;
      continue;
    }
    if (bytes[index + 1] === 0x21 && bytes[index + 2] === 0x2d && bytes[index + 3] === 0x2d) {
      const end = bytes.indexOf('-->', index + 4, 'ascii');
      if (end < 0) return index;
      index = end + 3;
      continue;
    }
    return index;
  }
  return -1;
}
function looksLikeSvg(bytes, filename) {
  if (extension(filename) === 'svg') return true;
  if (!bytes?.length) return false;
  if (isGzipBytes(bytes)) return true;
  if (firstXmlTagOffset(bytes) >= 0) return true;
  const prefix = bytes.subarray(0, 4).toString('hex');
  return /^(?:fffe|feff|003c|3c00|0000feff|0000003c)/u.test(prefix);
}

const activeSvgElements = new Set(['script', 'foreignobject', 'iframe', 'object', 'embed', 'animate',
  'animatemotion', 'animatetransform', 'animatecolor', 'set', 'discard']);
const invalidSvg = cause => Object.assign(new Error('SVG external or nested resources are not supported.', { cause }),
  { code: 'unsafe-image', status: 400 });
const fragment = /^#[^\s'"()<>]+$/u;
function safeSvgCss(value) {
  const css = value.replace(/\/\*[\s\S]*?\*\//gu, '');
  return !/[\\\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(css) && !/@import\b/iu.test(css)
    && [...css.matchAll(/\burl\s*\(\s*([^)]*)\)/giu)]
      .every(([, target]) => fragment.test(target.trim().replace(/^(['"])(.*)\1$/u, '$2')));
}

export function checkSvg(bytes, filename) {
  if (isGzipBytes(bytes)) throw Object.assign(new Error('Compressed SVG images are not supported.'), { code: 'unsafe-image', status: 400 });
  if (!looksLikeSvg(bytes, filename)) return;
  if (bytes.length > 2 * 1024 * 1024) throw invalidSvg();
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^<\?xml\s+[^?]*\?>/u, '');
    const cursor = new XmlTokenCursor(text), tags = [];
    let rootSeen = false, embeddedPixels = 0, stylesheet = null;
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
      const local = token.name.split(':').at(-1).toLowerCase();
      if (!tags.length) {
        if (rootSeen || local !== 'svg') throw invalidSvg();
        rootSeen = true;
      }
      if (activeSvgElements.has(local) || stylesheet !== null) throw invalidSvg();
      if (!token.empty) {
        tags.push(token.name);
        if (local === 'style') stylesheet = '';
      }
      for (const [name, value] of Object.entries(token.attributes)) {
        const attribute = name.split(':').at(-1).toLowerCase();
        if (name.toLowerCase() === 'xml:base' || /^on[a-z]/u.test(attribute) || !safeSvgCss(value)) throw invalidSvg();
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
    if (error.code === 'unsafe-image') throw error;
    throw invalidSvg(error);
  }
}

export async function validateImageUpload(bytes, suffix, signal) {
  signal?.throwIfAborted();
  const ext = extension('upload' + suffix);
  const expected = ({ jpg: 'jpeg', tif: 'tiff', avif: 'heif', heic: 'heif', heif: 'heif' })[ext] ?? ext;
  checkSvg(bytes, 'upload' + suffix);
  try {
    const metadata = await sharp(bytes, { failOn: 'warning', limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
    if (metadata.format !== expected) throw new Error('Image format does not match Content-Type.');
    assertImageDimensions(metadata.width, metadata.height);
  } catch (error) {
    throw Object.assign(new Error('Invalid or unsupported image.'), { code: 'invalid-image', status: 400, cause: error });
  }
  signal?.throwIfAborted();
}
async function run(pipeline, signal) {
  signal?.throwIfAborted();
  const abort = () => pipeline.destroy(signal.reason instanceof Error ? signal.reason : new DOMException('Image processing aborted.', 'AbortError'));
  signal?.addEventListener('abort', abort, { once: true });
  try { const result = await pipeline.toBuffer({ resolveWithObject: true }); signal?.throwIfAborted(); return result; }
  finally { signal?.removeEventListener('abort', abort); }
}
export class ImageProcessor {
  #options;
  #pending = new Set();
  #waiting = new Set();
  #lifetime = new AbortController();
  constructor(options = {}) {
    const { fileSystem, logger = { error() {} }, parallelLimit = 1 } = options;
    this.#options = options;
    Object.assign(this, { fileSystem, logger, parallelLimit });
  }
  get cachePath() { return this.#options.cachePath; }
  #runInSlot(signal, operation) {
    return new Promise((resolve, reject) => {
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
  async getImageSize(bytes, filename, { signal } = {}) {
    signal?.throwIfAborted(); if (!bytes.length) return { Width: 0, Height: 0 };
    checkSvg(bytes, filename);
    try { const meta = await sharp(bytes, { failOn: 'none', limitInputPixels: MAX_IMAGE_PIXELS }).metadata(); signal?.throwIfAborted(); return { Width: meta.width ?? 0, Height: meta.height ?? 0 }; }
    catch (error) { if (signal?.aborted) throw error; return { Width: 0, Height: 0 }; }
  }
  async getImageBlurHash(bytes, filename, size, { signal } = {}) {
    if (!(size.Width > 0 && size.Height > 0) || !supported.has(extension(filename)) || extension(filename) === 'svg') return '';
    this.#lifetime.signal.throwIfAborted();
    signal = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
    return this.#runInSlot(signal, () => this.#getImageBlurHash(bytes, filename, size, signal));
  }
  async #getImageBlurHash(bytes, filename, size, signal) {
    const original = await this.getImageSize(bytes, filename, { signal });
    if (!(original.Width > 0 && original.Height > 0)) throw Object.assign(new Error('The image header could not be decoded.'), { code: 'invalid-image' });
    assertImageDimensions(original.Width, original.Height);
    const scale = Math.fround(Math.min(Math.fround(128 / original.Width), Math.fround(128 / original.Height)));
    const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const webp = bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
      && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    let input = jpeg ? null : sharp(bytes, { failOn: 'warning', limitInputPixels: MAX_IMAGE_PIXELS });
    // Skia's WebP codec scales during decoding before BlurHashSharp applies its second scale.
    if (scale < 1 && webp) input = input.resize(Math.max(1, Math.trunc(Math.fround(original.Width * scale))), Math.max(1, Math.trunc(Math.fround(original.Height * scale))), { kernel: 'nearest', fastShrinkOnLoad: true });
    const { data, info } = jpeg ? await decodeJpegScaled(bytes, scale, { signal })
      : await run(input.toColourspace('srgb').ensureAlpha().raw(), signal);
    let pixels = data, width = info.width, height = info.height;
    if (original.Width > 128 || original.Height > 128) {
      const targetWidth = Math.max(1, roundEven(Math.fround(width * scale))), targetHeight = Math.max(1, roundEven(Math.fround(height * scale)));
      pixels = resizeNearestPixels(pixels, width, height, targetWidth, targetHeight); width = targetWidth; height = targetHeight;
    }
    return encodeBlurhash(pixels, width, height, ...blurhashComponents(size.Width, size.Height));
  }
  async process(options) {
    this.#lifetime.signal.throwIfAborted();
    const signal = options.signal ? AbortSignal.any([options.signal, this.#lifetime.signal]) : this.#lifetime.signal;
    const convert = () => this.#process({ ...options, signal }, this.cachePath, this.#options.storageCacheKey);
    return this.#runInSlot(signal, () => this.#options.withStorageGeneration ? this.#options.withStorageGeneration(convert) : convert());
  }
  async #process({ item = {}, image, assets, signal, ...options }, cachePath, storageKey) {
    const original = originalResult(image), size = image.Width > 0 && image.Height > 0 ? { Width: image.Width, Height: image.Height } : undefined;
    signal.throwIfAborted();
    let source;
    try { source = await assets.stat(image.Path, { signal }); } catch (error) { if (error?.code === 'not-found') return original; throw error; }
    if (original.mimeType === 'image/gif') return original;
    const autoOrient = item.Type === 'Photo' && item.Orientation !== 'TopLeft' && item.Orientation !== 1;
    const isSvgPath = extension(image.Path) === 'svg';
    if (hasDefaultImageOptions(options, image.Path, size) && (!autoOrient || options.RequiresAutoOrientation === false)) {
      if (isSvgPath && !options.skipPassthroughRead) {
        const rawBytes = await assets.read(image.Path, { signal });
        checkSvg(rawBytes, image.Path);
      }
      return original;
    }
    const formats = options.SupportedOutputFormats ?? ['Jpg', 'Png'];
    const transparency = ['png', 'webp', 'gif', 'svg'].includes(extension(image.Path));
    const format = formats.includes('Webp') ? 'Webp' : transparency && formats.includes('Png') ? 'Png' : formats.find(value => ['Webp', 'Jpg', 'Png', 'Svg'].includes(value)) ?? 'Jpg';
    const outputFormat = format === 'Svg' ? 'Png' : format;
    if (!supported.has(extension(image.Path))) return original;
    try {
      let bytes, version = source?.version;
      if (cachePath && (!version || source.versionReliability !== 'strong')) {
        bytes = await assets.read(image.Path, { signal });
        version = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
      }
      let cache = cachePath && this.#cacheFile(cachePath, image, options, outputFormat, storageKey, version, autoOrient);
      if (cache) try {
        const bytes = await this.fileSystem.readFile(cache);
        if (completeCacheEntry(bytes, outputFormat)) {
          const info = await this.fileSystem.stat(cache);
          return { bytes, path: cache, mimeType: imageMime(cache), dateModified: info.mtime.toISOString(), original: false };
        }
      } catch (error) { if (error?.code !== 'ENOENT') throw error; }
      bytes ??= await assets.read(image.Path, { signal });
      checkSvg(bytes, image.Path);
      if (format === 'Svg' && extension(image.Path) !== 'svg') throw new Error('SVG output requires SVG input.');
      const metadata = await sharp(bytes, { failOn: 'warning', limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
      signal.throwIfAborted();
      if (metadata.format === 'svg') checkSvg(bytes, 'image.svg');
      const orientedWidth = autoOrient && (metadata.orientation ?? 1) >= 5 ? metadata.height : metadata.width;
      const orientedHeight = autoOrient && (metadata.orientation ?? 1) >= 5 ? metadata.width : metadata.height;
      assertImageDimensions(orientedWidth, orientedHeight);
      if (hasDefaultImageOptions(options, image.Path, { Width: orientedWidth, Height: orientedHeight }) && !autoOrient) return original;
      const target = newImageSize(options, { Width: orientedWidth, Height: orientedHeight });
      assertImageDimensions(target.Width, target.Height);
      let pipeline = sharp(bytes, { failOn: 'warning', limitInputPixels: MAX_IMAGE_PIXELS }); if (autoOrient) pipeline = pipeline.autoOrient();
      const decoded = await run(pipeline.ensureAlpha().raw(), signal);
      assertImageDimensions(decoded.info.width, decoded.info.height);
      if (hasDefaultImageOptions(options, image.Path, { Width: decoded.info.width, Height: decoded.info.height }) && !autoOrient) return original;
      const resolvedTarget = newImageSize(options, { Width: decoded.info.width, Height: decoded.info.height });
      assertImageDimensions(resolvedTarget.Width, resolvedTarget.Height);
      const canvas = renderPixels(decoded, resolvedTarget, options);
      const quality = Math.max(0, Math.min(100, options.Quality ?? 100));
      const output = stripCanvasColorProfile(await canvas.encode(outputFormat === 'Jpg' ? 'jpeg' : outputFormat === 'Webp' ? 'webp' : 'png', quality), outputFormat); signal.throwIfAborted();
      let dateModified = new Date().toISOString();
      if (cache) {
        await this.fileSystem.mkdir(path.dirname(cache), { recursive: true });
        try {
          await this.fileSystem.writeFile(cache, output, { signal, atomic: true });
          dateModified = (await this.fileSystem.stat(cache)).mtime.toISOString();
        } catch (error) {
          if (error?.code !== 'ENOTSUP') throw error;
          // A mount without atomic publication can still serve the resized bytes.
          cache = undefined;
        }
      }
      return { bytes: output, path: cache, mimeType: imageMime('image' + imageExtension(outputFormat)), dateModified, original: false };
    } catch (error) {
      if (signal.aborted || error?.code === 'unsafe-image') throw error;
      this.logger.error(error, 'Error encoding image');
      return original;
    }
  }
  #cacheFile(cachePath, image, options, format, storageKey, version, autoOrient = false) {
    const keyParts = {
      path: image.Path,
      quality: options.Quality ?? 100,
      dateModified: String(dateTicks(image.DateModified)),
      format,
      autoOrient: Boolean(autoOrient),
      width: options.Width ?? null,
      height: options.Height ?? null,
      maxWidth: options.MaxWidth ?? null,
      maxHeight: options.MaxHeight ?? null,
      fillWidth: options.FillWidth ?? null,
      fillHeight: options.FillHeight ?? null,
      percentPlayed: options.PercentPlayed > 0 ? options.PercentPlayed : null,
      unplayedCount: options.UnplayedCount ?? null,
      blur: options.Blur ?? null,
      backgroundColor: options.BackgroundColor || null,
      foregroundLayer: options.ForegroundLayer || null,
    };
    const id = md5Guid(JSON.stringify([keyParts, storageKey, version, 6])), guid = `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
    return path.join(cachePath, 'resized-images', guid[0], guid + imageExtension(format));
  }
  async close() { this.#lifetime.abort(); await Promise.allSettled(this.#pending); }
}
