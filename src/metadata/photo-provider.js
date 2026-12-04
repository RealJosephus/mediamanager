import { imagePathApi, maxBufferedImageBytes, readImageMetadataBytes, sameImageModification } from './image-assets.js';
import { readPhotoTags } from './photo-tags.js';
import { clrTrim } from './whitespace.js';
import { ItemUpdateType } from './save-manager.js';
import { dateTicks, MIN_DATE } from '../library/records.js';

const extensions = new Set(['.jpg', '.jpeg', '.png', '.tiff', '.cr2', '.webp', '.avif']);
const orientations = [null, 'TopLeft', 'TopRight', 'BottomRight', 'BottomLeft', 'LeftTop', 'RightTop', 'RightBottom', 'LeftBottom'];
function clearBlurHash(image) {
  image.Blurhash = null;
  if (Object.hasOwn(image, 'BlurHash')) image.BlurHash = null;
}

export function createPhotoMetadataPlugin({ imageProcessor, logger = { error() {} } } = {}) {
  if (typeof imageProcessor?.getImageSize !== 'function') throw new TypeError('Photo metadata requires static image dimensions.');
  const provider = { id: 'embedded-photo-information', name: 'Embedded Information', kind: 'custom', itemTypes: ['Photo'], forced: true,
    async hasChanged(item, { fileSystemMetadata } = {}) {
      if (!item.IsFileProtocol) return false;
      if (typeof fileSystemMetadata !== 'function') throw new TypeError('Photo change monitoring requires the scoped file lookup.');
      const file = await fileSystemMetadata();
      if (!file?.exists || file.kind !== 'file') return false;
      const difference = dateTicks(item.DateModified) - dateTicks(file.modified);
      return (difference < 0n ? -difference : difference) > 10000000n;
    },
    async fetch(item, { images, imageAssets } = {}) {
      if (!Array.isArray(images) || !imageAssets?.read || !imageAssets?.stat) throw new TypeError('Photo metadata requires canonical images and scoped storage assets.');
      // Native FetchAsync ignores its request token. Its original-image
      // registration precedes tag parsing, including parsing failures.
      let file;
      if (!/^http/iu.test(item.Path)) {
        try { file = await imageAssets.stat(item.Path); }
        catch (error) { if (error.code !== 'not-found') throw error; }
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
      let input, measured;
      const read = async () => {
        if (input) return input;
        input = await readImageMetadataBytes(imageAssets, item.Path);
        if (!input.complete) {
          const current = previousPrimary ? previousPrimary.Path === item.Path && sameImageModification(previousPrimary.DateModified, modified)
            : sameImageModification(item.DateModified, modified);
          if (!current) {
            clearBlurHash(primary);
            item.Width = item.Height = 0;
          } else if (previousPrimary?.Width > 0 && previousPrimary.Height > 0) {
            primary.Width = previousPrimary.Width; primary.Height = previousPrimary.Height;
            if (!(item.Width > 0 && item.Height > 0)) { item.Width = primary.Width; item.Height = primary.Height; }
          } else {
            clearBlurHash(primary);
            if (item.Width > 0 && item.Height > 0 && sameImageModification(item.DateModified, modified)) {
              primary.Width = item.Width; primary.Height = item.Height;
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
          const assign = (field, value, present = value != null) => { if (complete || present) item[field] = value; };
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
          for (const name of ['ExposureTime', 'FocalLength', 'Latitude', 'Longitude', 'Altitude']) assign(name, tags[name]);
          if (tags.ISOSpeedRatings > 2147483647) throw Object.assign(new RangeError('Photo ISO exceeds Int32.'), { code: 'photo-iso-overflow' });
          assign('IsoSpeedRating', tags.ISOSpeedRatings);
        } catch (error) { logger.error(error, `Image Provider - Error reading image tag for ${item.Path}`); }
      }
      if (!input && !extensions.has(extension) && file?.size > maxBufferedImageBytes) await read();
      if (item.Width <= 0 || item.Height <= 0 || input?.complete === false && !measured) {
        try {
          const { bytes } = await read();
          const size = await imageProcessor.getImageSize(bytes, item.Path);
          if (size.Width > 0 && size.Height > 0) { measured = size; item.Width = size.Width; item.Height = size.Height; }
        } catch (error) {
          if (error.code !== 'unsupported-image-format') throw error;
        }
      }
      if (input?.complete === false && measured) {
        if (primary.Width !== measured.Width || primary.Height !== measured.Height) clearBlurHash(primary);
        primary.Width = measured.Width; primary.Height = measured.Height;
      }
      return ItemUpdateType.MetadataImport | ItemUpdateType.ImageUpdate;
    } };
  return { id: 'builtin-photo-metadata', name: 'Photo Embedded Information', providers: [provider] };
}
