import { imagePathApi, maxBufferedImageBytes, readImageMetadataBytes, sameImageModification } from '@mediamanager/plugin-sdk/metadata/image-assets';
import { readPhotoTags } from './photo-tags.js';
import { clrTrim } from '@mediamanager/plugin-sdk/metadata/whitespace';
import { ItemUpdateType } from '@mediamanager/plugin-sdk/metadata/save-manager';
import { dateTicks, MIN_DATE } from '@mediamanager/plugin-sdk/library/records';
import { failureProperty } from '@mediamanager/plugin-sdk/core/operation-failure';
import type { ImageAssetStat, MetadataImageAssets } from '@mediamanager/plugin-sdk/metadata/image-assets';
import type { MetadataImageRow } from '@mediamanager/plugin-sdk/metadata/images';
import type { MetadataLogger } from '@mediamanager/plugin-sdk/metadata/contract';
import type { StorageTimestamp } from '@mediamanager/plugin-sdk/storage/contracts';

const extensions = new Set(['.jpg', '.jpeg', '.png', '.tiff', '.cr2', '.webp', '.avif']);
const orientations = [null, 'TopLeft', 'TopRight', 'BottomRight', 'BottomLeft', 'LeftTop', 'RightTop', 'RightBottom', 'LeftBottom'];
interface PhotoUpdates {
  CameraMake?: string | null;
  CameraModel?: string | null;
  CommunityRating?: number | null;
  Overview?: string | null;
  Genres?: readonly (string | null)[] | null;
  Tags?: readonly (string | null)[] | null;
  Software?: string | null;
  Orientation?: string | null;
  ExposureTime?: number | null;
  FocalLength?: number | null;
  Latitude?: number | null;
  Longitude?: number | null;
  Altitude?: number | null;
  IsoSpeedRating?: number | null;
}
interface PhotoItem extends PhotoUpdates {
  Path: string;
  Name?: string | null;
  Width?: number | null;
  Height?: number | null;
  Aperture?: number | null;
  ShutterSpeed?: number | null;
  DateModified?: StorageTimestamp | null;
  LockedFields?: readonly (string | number)[] | null;
  IsFileProtocol?: boolean | null;
}
interface PhotoImageRow extends Omit<MetadataImageRow, 'Type'> {
  Type?: MetadataImageRow['Type'];
  ImageType?: number;
}
interface PhotoSize { Width: number; Height: number }
interface PhotoMetadataOptions {
  imageProcessor?: { getImageSize(bytes: Buffer, filename: string): PhotoSize | PromiseLike<PhotoSize> };
  logger?: MetadataLogger;
}
interface PhotoFileMetadata {
  fileSystemMetadata?(): (ImageAssetStat & { exists?: boolean }) | null | undefined
    | PromiseLike<(ImageAssetStat & { exists?: boolean }) | null | undefined>;
}
interface PhotoFetchContext {
  images?: PhotoImageRow[];
  imageAssets?: Pick<MetadataImageAssets, 'read' | 'stat'>;
}

const isPositiveDimension = (value: number | null | undefined): value is number => Number(value) > 0;
function clearBlurHash(image: PhotoImageRow) {
  image.Blurhash = null;
  if (Object.hasOwn(image, 'BlurHash')) image.BlurHash = null;
}

export function createPhotoMetadataPlugin({ imageProcessor, logger = { error() {} } }: PhotoMetadataOptions = {}) {
  if (typeof imageProcessor?.getImageSize !== 'function') throw new TypeError('Photo metadata requires static image dimensions.');
  const provider = { id: 'embedded-photo-information', name: 'Embedded Information', kind: 'custom', itemTypes: ['Photo'], forced: true,
    async hasChanged(item: PhotoItem, { fileSystemMetadata }: PhotoFileMetadata = {}) {
      if (!item.IsFileProtocol) return false;
      if (typeof fileSystemMetadata !== 'function') throw new TypeError('Photo change monitoring requires the scoped file lookup.');
      const file = await fileSystemMetadata();
      if (!file?.exists || file.kind !== 'file') return false;
      const difference = dateTicks(item.DateModified) - dateTicks(file.modified);
      return (difference < 0n ? -difference : difference) > 10000000n;
    },
    async fetch(item: PhotoItem, { images, imageAssets }: PhotoFetchContext = {}) {
      if (!Array.isArray(images) || !imageAssets?.read || !imageAssets?.stat) throw new TypeError('Photo metadata requires canonical images and scoped storage assets.');
      // Native FetchAsync ignores its request token. Its original-image
      // registration precedes tag parsing, including parsing failures.
      let file: ImageAssetStat | undefined;
      if (!/^http/iu.test(item.Path)) {
        try { file = await imageAssets.stat(item.Path); }
        catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; }
      }
      const modified = file?.modified ?? MIN_DATE;
      let primary = images.find(image => image.Type === 'Primary' || image.ImageType === 0);
      const previousPrimary = primary && { Path: primary.Path, DateModified: primary.DateModified, Width: primary.Width, Height: primary.Height };
      if (primary) {
        Object.assign(primary, { Path: item.Path, DateModified: modified, Width: 0, Height: 0 });
        if (/^http/iu.test(item.Path)) clearBlurHash(primary);
      } else {
        primary = { Type: 'Primary', Path: item.Path, DateModified: modified, Width: 0, Height: 0, Blurhash: null };
        images.push(primary);
      }
      const extension = imagePathApi(item.Path).extname(item.Path).toLowerCase();
      const primaryImage = primary;
      let input: Awaited<ReturnType<typeof readImageMetadataBytes>> | undefined;
      let measured: PhotoSize | undefined;
      const read = async () => {
        if (input) return input;
        input = await readImageMetadataBytes(imageAssets, item.Path);
        if (!input.complete) {
          const current = previousPrimary ? previousPrimary.Path === item.Path && sameImageModification(previousPrimary.DateModified, modified)
            : sameImageModification(item.DateModified, modified);
          if (!current) {
            clearBlurHash(primaryImage);
            item.Width = item.Height = 0;
          } else if (previousPrimary && isPositiveDimension(previousPrimary.Width) && isPositiveDimension(previousPrimary.Height)) {
            primaryImage.Width = previousPrimary.Width; primaryImage.Height = previousPrimary.Height;
            if (!(isPositiveDimension(item.Width) && isPositiveDimension(item.Height))) { item.Width = primaryImage.Width; item.Height = primaryImage.Height; }
          } else {
            clearBlurHash(primaryImage);
            if (isPositiveDimension(item.Width) && isPositiveDimension(item.Height) && sameImageModification(item.DateModified, modified)) {
              primaryImage.Width = item.Width; primaryImage.Height = item.Height;
            }
          }
        }
        return input;
      };
      if (extensions.has(extension)) {
        try {
          const { bytes, complete } = await read();
          const tags = readPhotoTags(bytes, extension);
          // A complete tag read can establish absence. A prefix can supply
          // individual values while leaving later tags outside the buffer.
          const assign = <Key extends keyof PhotoUpdates>(field: Key, value: PhotoItem[Key], present = value != null) => {
            if (complete || present) item[field] = value;
          };
          if (tags.Aperture != null) item.Aperture = tags.Aperture;
          if (tags.ShutterSpeed != null) item.ShutterSpeed = tags.ShutterSpeed;
          assign('CameraMake', tags.Make); assign('CameraModel', tags.Model);
          if (tags.Width > 0 && tags.Height > 0) measured = { Width: tags.Width, Height: tags.Height };
          if (complete || measured) { item.Width = tags.Width; item.Height = tags.Height; }
          assign('CommunityRating', tags.Rating == null ? null : Math.fround(tags.Rating));
          assign('Overview', tags.Comment, Boolean(tags.Comment));
          if (tags.Title != null && clrTrim(tags.Title) !== '' && !item.LockedFields?.includes('Name')) item.Name = tags.Title;
          if (tags.DateTime) Object.assign(item, tags.DateTime);
          assign('Genres', tags.Genres, tags.Genres.length > 0); assign('Tags', tags.Keywords, tags.Keywords.length > 0);
          assign('Software', tags.Software); assign('Orientation', orientations[tags.Orientation]);
          for (const name of ['ExposureTime', 'FocalLength', 'Latitude', 'Longitude', 'Altitude'] as const) assign(name, tags[name]);
          if (Number(tags.ISOSpeedRatings) > 2147483647) throw Object.assign(new RangeError('Photo ISO exceeds Int32.'), { code: 'photo-iso-overflow' });
          assign('IsoSpeedRating', tags.ISOSpeedRatings);
        } catch (error) { logger.error(error, `Image Provider - Error reading image tag for ${item.Path}`); }
      }
      if (!input && !extensions.has(extension) && Number(file?.size) > maxBufferedImageBytes) await read();
      if (Number(item.Width) <= 0 || Number(item.Height) <= 0 || input?.complete === false && !measured) {
        try {
          const { bytes } = await read();
          const size = await imageProcessor.getImageSize(bytes, item.Path);
          if (size.Width > 0 && size.Height > 0) { measured = size; item.Width = size.Width; item.Height = size.Height; }
        } catch (error) {
          if (failureProperty(error, 'code') !== 'unsupported-image-format') throw error;
        }
      }
      if (input?.complete === false && measured) {
        if (primary.Width !== measured.Width || primary.Height !== measured.Height) clearBlurHash(primary);
        primary.Width = measured.Width; primary.Height = measured.Height;
      }
      return ItemUpdateType.MetadataImport | ItemUpdateType.ImageUpdate;
    } };
  return { id: 'photo-metadata', name: 'Photo Embedded Information', providers: [provider] };
}
