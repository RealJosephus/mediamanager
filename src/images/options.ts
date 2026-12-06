import path from 'node:path';
export { getMimeType as imageMime } from '../http/mime-types.js';

const imageExtensions = { Jpg: '.jpg', Png: '.png', Webp: '.webp', Gif: '.gif', Bmp: '.bmp', Svg: '.svg' };
export type ImageOutputFormat = keyof typeof imageExtensions;
export type RequestedImageFormat = ImageOutputFormat | number;
const extensionByFormat: Readonly<Record<string | number, string | undefined>> = imageExtensions;
export interface ImageSize {
  Width: number;
  Height: number;
}
export interface ImageSizingOptions {
  Width?: number | null;
  Height?: number | null;
  MaxWidth?: number | null;
  MaxHeight?: number | null;
  FillWidth?: number | null;
  FillHeight?: number | null;
}
export interface ImageRenderOptions {
  BackgroundColor?: string | null;
  ForegroundLayer?: string | null;
  UnplayedCount?: number | null;
  PercentPlayed?: number | null;
  Blur?: number | null;
}
export interface ImageTransformOptions extends ImageSizingOptions, ImageRenderOptions {
  Quality?: number | null;
  SupportedOutputFormats?: readonly RequestedImageFormat[] | null;
}

export function isImageOutputFormat(value: unknown): value is ImageOutputFormat {
  return typeof value === 'string' && Object.hasOwn(imageExtensions, value);
}

export function imageExtension(value: RequestedImageFormat) {
  const extension = extensionByFormat[value];
  if (extension == null) throw Object.assign(new RangeError('Invalid image output format.'), { status: 400 });
  return extension;
}
export function hasDefaultImageOptions(options: ImageTransformOptions, source: string, size?: ImageSize | null) {
  const extension = path.extname(source).toLowerCase().replace('.jpeg', '.jpg');
  if ((options.Quality ?? 100) < 90 || !(options.SupportedOutputFormats ?? ['Jpg', 'Png']).some(format => imageExtension(format) === extension)
    || (options.PercentPlayed ?? 0) !== 0 || options.UnplayedCount != null || options.Blur != null || options.BackgroundColor || options.ForegroundLayer) return false;
  if (!size) return !(['Width', 'Height', 'MaxWidth', 'MaxHeight'] as const).some(key => options[key] != null);
  return !(options.Width != null && options.Width !== size.Width || options.Height != null && options.Height !== size.Height
    || options.MaxWidth != null && size.Width > options.MaxWidth || options.MaxHeight != null && size.Height > options.MaxHeight
    || options.FillWidth != null && size.Width > options.FillWidth || options.FillHeight != null && size.Height > options.FillHeight);
}
export const MAX_IMAGE_DIMENSION = 16384;
export const MAX_IMAGE_PIXELS = 67_108_864;
export function assertImageDimensions(width: number, height: number, { maxDimension = MAX_IMAGE_DIMENSION, maxPixels = MAX_IMAGE_PIXELS } = {}) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0
    || width > maxDimension || height > maxDimension || width * height > maxPixels) {
    throw Object.assign(new RangeError(`Image dimensions ${width}x${height} exceed the supported processing budget.`), {
      code: 'image-dimensions-limit', status: 400
    });
  }
}
export function roundEven(value: number) { const floor = Math.floor(value), remainder = value - floor; return remainder < 0.5 ? floor : remainder > 0.5 ? floor + 1 : floor % 2 ? floor + 1 : floor; }
export function foregroundAlpha(value?: string | null) {
  if (!value?.trim()) return null;
  const parsed = Number(value);
  const opacity = Number.isFinite(parsed) || /^\s*[+-]?nan\s*$/i.test(value) ? parsed : 0.4;
  return Math.trunc((1 - opacity) * 255) & 255;
}
export function newImageSize(options: ImageSizingOptions, size: ImageSize): ImageSize {
  let Width = size.Width, Height = size.Height;
  const { Width: width, Height: height, MaxHeight: maxHeight, MaxWidth: maxWidth } = options;
  if (width != null && width > 0 && height != null && height > 0) { Width = width; Height = height; }
  else if (height != null && height > 0) { Width = roundEven(height / Height * Width); Height = height; }
  else if (width != null && width > 0) { Height = roundEven(width / Width * Height); Width = width; }
  if (maxHeight != null && maxHeight > 0 && maxHeight < Height) { Width = roundEven(maxHeight / Height * Width); Height = maxHeight; }
  if (maxWidth != null && maxWidth > 0 && maxWidth < Width) { Height = roundEven(maxWidth / Width * Height); Width = maxWidth; }
  if (options.FillWidth || options.FillHeight) { const scale = Math.min(Width / (options.FillWidth || 1), Height / (options.FillHeight || 1)); if (scale >= 1) { Width = Math.ceil(Width / scale); Height = Math.ceil(Height / scale); } }
  if (size.Width > 0 && size.Height > 0) {
    Width = Math.max(1, Width);
    Height = Math.max(1, Height);
    const scale = Math.max(Width / size.Width, Height / size.Height);
    if (scale > 1) {
      Width = Math.max(1, Math.min(size.Width, roundEven(Width / scale)));
      Height = Math.max(1, Math.min(size.Height, roundEven(Height / scale)));
    }
  }
  return { Width, Height };
}
