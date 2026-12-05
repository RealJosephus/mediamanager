import path from 'node:path';
import sharp from 'sharp';
import { createCanvas, loadImage, ImageData } from '@napi-rs/canvas';
import { failureProperty } from '../core/operation-failure.js';
import { imagePathApi } from '../metadata/image-assets.js';
import { MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS, assertImageDimensions } from './options.js';
import { resizeLinearMipmaps } from './renderer.js';
import type { MetadataImageAssets } from '../metadata/image-assets.js';

type SplashscreenReadAssets = Pick<MetadataImageAssets, 'read' | 'stat'>;
type SplashscreenOutputAssets = SplashscreenReadAssets & Pick<MetadataImageAssets, 'fileSystem'>;
interface SplashscreenReadOptions { assets: SplashscreenReadAssets; signal?: AbortSignal }
interface SplashscreenLogger { error?(error: unknown, message?: string): unknown }
interface SplashscreenRenderOptions extends SplashscreenReadOptions {
  logger?: SplashscreenLogger;
  random?(): number;
}
interface SplashscreenGeneratorOptions {
  dataPath: string;
  assets: SplashscreenOutputAssets;
  logger?: SplashscreenLogger;
  random?(): number;
}
interface BitmapMetadata {
  width: number;
  height: number;
  format?: string;
  pages?: number;
  loop?: number;
}

const width = 1920, height = 1080, wallWidth = width * 3, wallHeight = height * 2;
const rows = 6, spacing = 20, tileHeight = wallHeight / rows;
const matrix = [0.324108899, -0.244337708, 42.0407715, 0.0377609022, 0.563934922, -198.104706,
  -9.08959337e-5, 6.85242048e-5, 0.988209724].map(Math.fround);
const [a, b, c, d, e, f, g, h, i] = matrix;
const determinant = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
const inverse = [e * i - f * h, c * h - b * i, b * f - c * e,
  f * g - d * i, a * i - c * g, c * d - a * f,
  d * h - e * g, b * g - a * h, a * e - b * d].map(value => value / determinant);

function surface(pixels: Uint8Array, width: number, height: number) {
  const canvas = createCanvas(width, height);
  canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
  return canvas;
}
function premultipliedSurface(pixels: Uint8Array, width: number, height: number) {
  const straight = Buffer.from(pixels);
  for (let offset = 0; offset < straight.length; offset += 4) for (let channel = 0; channel < 3; channel++) {
    straight[offset + channel] = straight[offset + 3] ? Math.min(255, Math.round(straight[offset + channel] * 255 / straight[offset + 3])) : 0;
  }
  return surface(straight, width, height);
}

/** Transform the bounded image wall into the native splashscreen viewport. */
export function transformSplashscreen(pixels: ArrayLike<number>, sourceWidth = wallWidth, sourceHeight = wallHeight) {
  if (pixels.length !== sourceWidth * sourceHeight * 4) throw new TypeError('A splashscreen wall requires premultiplied RGBA pixels.');
  const result = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const target = (y * width + x) * 4, px = x + 0.5, py = y + 0.5;
    const denominator = inverse[6] * px + inverse[7] * py + inverse[8];
    // Nearest sampling includes the left/top pixel at an integer boundary.
    const sourceX = Math.ceil((inverse[0] * px + inverse[1] * py + inverse[2]) / denominator) - 1;
    const sourceY = Math.ceil((inverse[3] * px + inverse[4] * py + inverse[5]) / denominator) - 1;
    if (sourceX >= 0 && sourceX < sourceWidth && sourceY >= 0 && sourceY < sourceHeight) {
      const source = (sourceY * sourceWidth + sourceX) * 4;
      for (let channel = 0; channel < 3; channel++) result[target + channel] = pixels[source + channel];
    }
    result[target + 3] = 255;
  }
  return result;
}

function startsWithXmlOrGzip(bytes?: Buffer | null) {
  if (!bytes?.length) return true;
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return true;
  let index = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (index < bytes.length && (bytes[index] === 0x20 || bytes[index] === 0x09 || bytes[index] === 0x0a || bytes[index] === 0x0d || bytes[index] === 0x0c)) index++;
  return index >= bytes.length || bytes[index] === 0x3c;
}
function bitmapFallbackDimensions(bytes: Buffer) {
  if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const headerSize = bytes.readUInt32LE(14);
    if (headerSize === 12) return { width: bytes.readUInt16LE(18), height: bytes.readUInt16LE(20) };
    if (headerSize >= 40) return { width: Math.abs(bytes.readInt32LE(18)), height: Math.abs(bytes.readInt32LE(22)) };
    return null;
  }
  if (bytes.length >= 22 && bytes[0] === 0x00 && bytes[1] === 0x00 && (bytes[2] === 0x01 || bytes[2] === 0x02) && bytes[3] === 0x00) {
    const count = bytes.readUInt16LE(4);
    if (!count || bytes.length < 6 + count * 16) return null;
    let maxW = 0, maxH = 0;
    for (let i = 0; i < count; i++) {
      const entry = 6 + i * 16;
      let w = bytes[entry] || 256, h = bytes[entry + 1] || 256;
      const imageSize = bytes.readUInt32LE(entry + 8);
      const imageOffset = bytes.readUInt32LE(entry + 12);
      if (imageSize < 8 || imageOffset + imageSize > bytes.length) return null;
      // Inspect embedded PNG IHDR or BMP DIB dimensions before passing the ICO to loadImage.
      if (imageSize >= 24 && bytes[imageOffset] === 0x89 && bytes[imageOffset + 1] === 0x50
        && bytes[imageOffset + 2] === 0x4e && bytes[imageOffset + 3] === 0x47
        && bytes[imageOffset + 4] === 0x0d && bytes[imageOffset + 5] === 0x0a
        && bytes[imageOffset + 6] === 0x1a && bytes[imageOffset + 7] === 0x0a
        && bytes[imageOffset + 12] === 0x49 && bytes[imageOffset + 13] === 0x48
        && bytes[imageOffset + 14] === 0x44 && bytes[imageOffset + 15] === 0x52) {
        w = Math.max(w, bytes.readUInt32BE(imageOffset + 16));
        h = Math.max(h, bytes.readUInt32BE(imageOffset + 20));
      } else if (imageSize >= 40) {
        const headerSize = bytes.readUInt32LE(imageOffset);
        if (headerSize >= 40 && headerSize <= imageSize) {
          w = Math.max(w, Math.abs(bytes.readInt32LE(imageOffset + 4)));
          h = Math.max(h, Math.ceil(Math.abs(bytes.readInt32LE(imageOffset + 8)) / 2));
        } else if (headerSize === 12) {
          w = Math.max(w, bytes.readUInt16LE(imageOffset + 4));
          h = Math.max(h, Math.ceil(bytes.readUInt16LE(imageOffset + 6) / 2));
        } else return null;
      } else return null;
      if (w > maxW) maxW = w;
      if (h > maxH) maxH = h;
    }
    return { width: maxW, height: maxH };
  }
  return null;
}

async function decodeImage(filename: string, { assets, signal }: SplashscreenReadOptions) {
  let info;
  try { info = await assets.stat(filename, { signal }); }
  catch (error) { if (failureProperty(error, 'code') === 'not-found') return null; throw error; }
  if (info.kind !== 'file') throw Object.assign(new Error('File not found'), { code: 'not-found', path: filename });
  const bytes = await assets.read(filename, { signal });
  // The native bitmap decoder does not rasterize XML/SVG or compressed SVG in this path.
  if (startsWithXmlOrGzip(bytes)) return null;
  let metadata: BitmapMetadata;
  try { metadata = await sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata(); }
  catch {
    const fallback = bitmapFallbackDimensions(bytes);
    if (!fallback || fallback.width <= 0 || fallback.height <= 0
      || fallback.width > MAX_IMAGE_DIMENSION || fallback.height > MAX_IMAGE_DIMENSION
      || fallback.width * fallback.height > MAX_IMAGE_PIXELS) return null;
    metadata = fallback;
  }
  if (metadata?.format === 'svg') return null;
  if (!metadata?.width || !metadata?.height || metadata.width > MAX_IMAGE_DIMENSION || metadata.height > MAX_IMAGE_DIMENSION
    || metadata.width * metadata.height > MAX_IMAGE_PIXELS) return null;
  const extension = imagePathApi(filename).extname(filename).toLowerCase();
  if (['.png', '.gif', '.webp'].includes(extension)
    && (/^GIF8[79]a$/u.test(bytes.subarray(0, 6).toString('ascii')) || (metadata?.pages ?? 1) > 1 || metadata?.loop != null)) {
    throw new Error('Cannot decode images with multiple frames');
  }
  signal?.throwIfAborted();
  let image;
  try { image = await loadImage(bytes); } catch { return null; }
  if (!image.width || !image.height || image.width > MAX_IMAGE_DIMENSION || image.height > MAX_IMAGE_DIMENSION
    || image.width * image.height > MAX_IMAGE_PIXELS) return null;
  const canvas = createCanvas(image.width, image.height);
  canvas.getContext('2d').drawImage(image, 0, 0);
  return canvas;
}

export async function nextSplashscreenImage(paths: readonly string[], index: number, options: SplashscreenReadOptions) {
  for (let tested = 0; tested < paths.length; tested++) {
    if (index >= paths.length) index = 0;
    const image = await decodeImage(paths[index++], options);
    if (image) return { image, index };
  }
  return { image: null, index };
}

export async function composeSplashscreenWall(posters: readonly string[], backdrops: readonly string[],
  { assets, signal, logger = {}, random = Math.random }: SplashscreenRenderOptions) {
  const wall = createCanvas(wallWidth, wallHeight), context = wall.getContext('2d');
  context.fillStyle = '#000000'; context.fillRect(0, 0, wallWidth, wallHeight);
  let posterIndex = 0, backdropIndex = 0;
  try {
    for (let row = 0; row < rows; row++) {
      let counter = Math.floor(random() * 5), x = row * 75;
      while (x < wallWidth) {
        signal?.throwIfAborted();
        const poster = counter === 0 || counter === 2 || counter === 3;
        const next = await nextSplashscreenImage(poster ? posters : backdrops, poster ? posterIndex : backdropIndex, { assets, signal });
        if (poster) posterIndex = next.index; else backdropIndex = next.index;
        if (!next.image) throw new Error('Not enough valid pictures provided to create a splashscreen!');
        const imageWidth = Math.abs(Math.trunc(tileHeight * next.image.width / next.image.height));
        if (!imageWidth) throw new TypeError('Cannot draw an image with no width.');
        assertImageDimensions(imageWidth, tileHeight);
        let resized;
        if (next.image.width > imageWidth || next.image.height > tileHeight) {
          resized = premultipliedSurface(resizeLinearMipmaps(next.image.data(), next.image.width, next.image.height, imageWidth, tileHeight), imageWidth, tileHeight);
        } else {
          resized = createCanvas(imageWidth, tileHeight); const scaled = resized.getContext('2d');
          scaled.imageSmoothingQuality = 'high'; scaled.drawImage(next.image, 0, 0, imageWidth, tileHeight);
        }
        context.drawImage(resized, x, row * (tileHeight + spacing));
        x += imageWidth + spacing; counter = counter >= 4 ? 0 : counter + 1;
      }
    }
  } catch (error) {
    logger.error?.(error, 'Detected intermediary error creating splashscreen image');
    throw error;
  }
  return wall.data();
}

export class SplashscreenImageGenerator {
  #lifetime = new AbortController();
  #pending = new Set<Promise<void>>();
  #tail = Promise.resolve();
  #closing?: Promise<void>;
  declare readonly dataPath: string;
  declare readonly assets: SplashscreenOutputAssets;
  declare readonly logger: SplashscreenLogger;
  declare readonly random: () => number;

  constructor({ dataPath, assets, logger = {}, random = Math.random }: SplashscreenGeneratorOptions) {
    if (!dataPath || !path.isAbsolute(dataPath) || typeof assets?.read !== 'function' || typeof assets?.stat !== 'function') {
      throw new TypeError('Splashscreen generation requires an absolute instance data path and image assets.');
    }
    Object.assign(this, { dataPath, assets, logger, random });
  }

  async createSplashscreen(posters: readonly string[], backdrops: readonly string[]) {
    this.#lifetime.signal.throwIfAborted();
    if (!Array.isArray(posters) || !Array.isArray(backdrops)) throw new TypeError('Splashscreen inputs must be image path lists.');
    if (!posters.length || !backdrops.length) return;
    const task = this.#tail.catch(() => {}).then(() => {
      this.#lifetime.signal.throwIfAborted();
      return this.#generate(posters, backdrops);
    });
    this.#tail = task; this.#pending.add(task);
    try { await task; } finally { this.#pending.delete(task); }
  }

  async #generate(posters: readonly string[], backdrops: readonly string[]) {
    const wall = await composeSplashscreenWall(posters, backdrops, { ...this, signal: this.#lifetime.signal });
    const transformed = transformSplashscreen(wall);
    const output = await sharp(transformed, { raw: { width, height, channels: 4 } }).png({ adaptiveFiltering: true }).toBuffer();
    const { fileSystem } = this.assets, { signal } = this.#lifetime;
    const filename = path.join(this.dataPath, 'splashscreen.png');
    try {
      if (!fileSystem) throw new TypeError("Cannot read properties of undefined (reading 'stat')");
      const current = await fileSystem.stat(filename, { signal }).catch(error => {
        if (failureProperty(error, 'code') !== 'ENOENT') throw error;
      });
      // Replacing a directory entry can succeed even when its existing file is read-only.
      const mode = failureProperty(current, 'mode');
      if (mode != null && (Number(mode) & 0o222) === 0) return;
      try { await fileSystem.writeFile(filename, output, { signal, atomic: true }); }
      catch (error) {
        if (failureProperty(error, 'code') !== 'ENOTSUP') throw error;
        await fileSystem.writeFile(filename, output, { signal });
      }
    } catch (error) {
      // SKFileWStream reports failed output writes as false; the builder ignores it.
      if (this.#lifetime.signal.aborted || !/^E[A-Z0-9]+$/u.test(String(failureProperty(error, 'code') ?? ''))) throw error;
    }
  }

  close() {
    return this.#closing ??= (async () => {
      this.#lifetime.abort(); await Promise.allSettled(this.#pending);
    })();
  }
}
