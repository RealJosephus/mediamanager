import { imagePathApi } from './image-assets.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { nativeContainingFolderPath } from '../library/native-path.js';
import { mimeToExtension } from '../http/mime-types.js';

export const imageTypes = ['Primary', 'Art', 'Backdrop', 'Banner', 'Logo', 'Thumb', 'Disc', 'Box', 'Screenshot', 'Menu', 'Chapter', 'BoxRear', 'Profile'];
export const singularArtwork = Object.freeze(['Primary', 'Art', 'Banner', 'Box', 'BoxRear', 'Disc', 'Logo', 'Menu', 'Thumb']);
export const multipleImages = (type: unknown) => type === 'Backdrop' || type === 'Chapter';
const directoryImageTypes: ReadonlySet<unknown> = new Set(['Person', 'Genre', 'MusicGenre', 'Studio', 'Year', 'MusicArtist']);
const discTypes: ReadonlySet<unknown> = new Set(['Dvd', 'BluRay']);
const localPosters: ReadonlySet<unknown> = new Set(['MusicAlbum', 'MusicArtist', 'PhotoAlbum', 'Person']);
const seasonNames: Readonly<Record<string, string | undefined>> = { Primary: 'poster', Backdrop: 'fanart', Thumb: 'landscape', Banner: 'banner', Logo: 'logo' };

export interface ImagePathItem {
  Id: string;
  Type?: string | null;
  SourceType?: string | number | null;
  ChannelId?: string | null;
  Path?: string | null;
  IsFolder?: boolean;
  VideoType?: string | number | null;
  IsPlaceHolder?: boolean;
  IsInMixedFolder?: boolean;
  IndexNumber?: number | null;
}
interface ImagePathInfo { Type?: string | number | null; Path?: string | null }
interface ImageSaveContext<Item extends ImagePathItem> {
  saveLocally?: boolean;
  metadataPath?: string | null;
  series?: { Path?: string | null } | null;
  images?: readonly ImagePathInfo[];
  configuration?: { ImageSavingConvention?: string | number | null };
  extraImagePaths?(options: { item: Item; type: string; index: number; extension: string; folder: string | null | undefined }): readonly string[] | null | undefined;
}
function nativePath(value: string | null | undefined) {
  if (value == null) throw Object.assign(new TypeError(`The "path" argument must be of type string. Received ${value}`), { code: 'ERR_INVALID_ARG_TYPE' });
  return value;
}

export function internalImagePath(item: ImagePathItem, metadataPath: string | null | undefined) {
  if (!metadataPath) throw Object.assign(new Error('Image storage requires the instance metadata path.'), { code: 'metadata-context-required' });
  const api = imagePathApi(metadataPath), id = item.Id.replaceAll('-', '').toLowerCase();
  if (item.Type === 'Channel') return api.join(metadataPath, 'channels', id, 'metadata');
  if (item.Type === 'LiveTvChannel') return api.join(metadataPath, 'livetv', id, 'metadata');
  if (item.Type === 'LiveTvProgram') return api.join(metadataPath, 'livetv', id);
  if (item.SourceType === 'Channel') {
    if (item.ChannelId == null) throw new TypeError(`Cannot read properties of ${item.ChannelId} (reading 'replaceAll')`);
    return api.join(metadataPath, 'channels', item.ChannelId.replaceAll('-', '').toLowerCase(), id);
  }
  return api.join(metadataPath, 'library', id.slice(0, 2), id);
}
export const containingImageFolder = (item: ImagePathItem): string | null | undefined => item.Type === 'Playlist' ? nativeContainingFolderPath(item)
  : item.IsFolder || directoryImageTypes.has(item.Type)
    || discTypes.has(item.VideoType) && !item.IsPlaceHolder ? item.Path : imagePathApi(item.Path).dirname(nativePath(item.Path));
export function imageSavePaths<Item extends ImagePathItem>(item: Item, type: string, index: number | null | undefined,
  mimeType: string | null | undefined, { saveLocally, metadataPath, series, images = [], configuration = {}, extraImagePaths }: ImageSaveContext<Item>) {
  const api = imagePathApi(item.Path || metadataPath), extension = mimeToExtension(mimeType);
  if (!extension) throw new TypeError(`Unable to determine image file extension from mime type ${mimeType}`);
  const folder = item.Path && containingImageFolder(item), legacy = configuration.ImageSavingConvention === 'Legacy' || (configuration.ImageSavingConvention ?? 0) === 0;
  const mixed = (name: string) => {
    const file = nativePath(item.Path);
    return api.join(api.dirname(file), api.basename(file, api.extname(file)) + '-' + (type === 'Primary' ? 'poster' : name) + extension);
  };
  const season = (name: string) => {
    const number = item.IndexNumber;
    const suffix = number === 0 ? '-specials' : number != null && number < 0 ? '-' + String(-number).padStart(2, '0') : String(number).padStart(2, '0');
    return api.join(series?.Path ?? api.dirname(nativePath(item.Path)), `season${suffix}-${name}${extension}`);
  };
  const episode = () => {
    const file = nativePath(item.Path);
    return api.join(api.dirname(file), api.basename(file, api.extname(file)) + '-thumb' + extension);
  };
  const backdrop = (zero: string, prefix: string) => {
    if (index === 0) return zero;
    const filenames = images.filter(image => image.Type === 'Backdrop').map(image => {
      const imageApi = imagePathApi(image.Path);
      const file = nativePath(image.Path);
      return ordinalIgnoreCaseKey(imageApi.basename(file, imageApi.extname(file)));
    });
    let value = 1; while (filenames.includes(ordinalIgnoreCaseKey(prefix + value))) value++; return prefix + value;
  };
  if (saveLocally && !legacy) {
    if (type === 'Backdrop') {
      if (index == null) throw new TypeError('Backdrop save requires an image index.');
      if (item.IsInMixedFolder) return [mixed('fanart' + (index === 0 ? '' : index))];
      if (index === 0) return [item.Type === 'Season' && item.IndexNumber != null ? season('fanart') : api.join(nativePath(folder), 'fanart' + extension)];
      const primary = api.join(nativePath(folder), 'extrafanart', backdrop('fanart', 'fanart') + extension);
      const copies = extraImagePaths?.({ item, type, index, extension, folder }) ?? [];
      return [primary, ...copies.filter(copy => api.sep === '\\'
        ? ordinalIgnoreCaseKey(copy) !== ordinalIgnoreCaseKey(primary) : copy !== primary)];
    }
    if (type === 'Primary') {
      if (item.Type === 'Season' && item.IndexNumber != null) return [season('poster')];
      if (item.Type === 'Episode') return [episode()];
      if (item.IsInMixedFolder || item.Type === 'MusicVideo') return [mixed('')];
      return [api.join(nativePath(folder), (item.Type === 'MusicAlbum' || item.Type === 'MusicArtist' ? 'folder' : 'poster') + extension)];
    }
  }
  const seasonName = Object.hasOwn(seasonNames, type) ? seasonNames[type] : undefined;
  if (saveLocally && item.Type === 'Season' && item.IndexNumber != null && seasonName !== undefined && (type !== 'Backdrop' || index == null || index === 0)) {
    return [season(seasonName)];
  }
  const folderName = localPosters.has(item.Type) || saveLocally && legacy ? 'folder' : 'poster';
  const names: Readonly<Record<string, string | undefined>> = { Art: 'clearart', BoxRear: 'back', Thumb: 'landscape',
    Disc: item.Type === 'MusicAlbum' ? 'cdart' : 'disc', Primary: folderName, Backdrop: backdrop('backdrop', 'backdrop') };
  const name = names[type] ?? type.toLowerCase();
  if (saveLocally && type === 'Primary' && item.Type === 'Episode') return [episode()];
  if (saveLocally && item.IsInMixedFolder) return [mixed(name)];
  const directory = saveLocally ? folder : internalImagePath(item, metadataPath);
  // The instance metadata directory can use a different path style from the media identity.
  return [imagePathApi(directory).join(nativePath(directory), name + extension)];
}
