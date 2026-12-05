import { imageTypes, type ImagePathItem } from './image-paths.js';
import type { ImageAssetFileSystem, MetadataImageAssets, MetadataImageAssetOptions } from './image-assets.js';
import type { ImageSaveContext, ImageWriteAssets, MetadataImageContext, MetadataImageRow } from './images.js';

export type CoverImage = MetadataImageRow & { ImageType?: number | null };
export interface CoverItem extends ImagePathItem { Name?: string | null; UserId?: string | null }
export interface CoverImageContext {
  metadataPath?: string | null;
  images?: CoverImage[];
  imageAssets?: MetadataImageAssets;
  capturePathScope?: MetadataImageContext['capturePathScope'];
  signal?: AbortSignal;
}
export interface CoverImageSelection {
  hasItems(): boolean | PromiseLike<boolean>;
  paths(): AsyncGenerator<string, void, unknown>;
}
export interface CoverLibraryOptions {
  fileSystem?: ImageAssetFileSystem & { identityMap?: MetadataImageAssetOptions['identityMap'] };
  metadataPath?: string | null;
  programDataPath?: string | null;
  configuration?: MetadataImageContext['globalOptions'];
}
export type ComposeCover = (paths: AsyncIterable<string>, name: string | null | undefined,
  options: { assets: MetadataImageAssets }) => Uint8Array | null | undefined | PromiseLike<Uint8Array | null | undefined>;

export function primaryCoverImage(images: readonly CoverImage[]) {
  return images.find(image => (image.Type ?? (image.ImageType == null ? undefined : imageTypes[image.ImageType])) === 'Primary');
}

export function coverSaveScope(context: CoverImageContext, assets: MetadataImageAssets,
  metadataRoot: () => string | null | undefined): ImageSaveContext['capturePathScope'] {
  return context.capturePathScope ?? (({ imageAssets = assets }: { imageAssets?: ImageWriteAssets } = {}) => {
    const metadataPath = metadataRoot();
    if (!imageAssets.withMetadataPath) throw new TypeError('The cover image assets cannot select a metadata path.');
    return { metadataPath, imageAssets: imageAssets.withMetadataPath(metadataPath) };
  });
}
