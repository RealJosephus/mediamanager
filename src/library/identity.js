import path from 'node:path';
import { getNewItemId, md5Guid } from '../core/identity.js';
import { nativeGuid } from '../users/native.js';
import { clrTrim, clrTrimEnd } from '../metadata/whitespace.js';
import { nativePathWithin, sameNativePath } from './native-path.js';

const byNameMetadataFolders = new Map([
  ['Person', 'People'], ['Genre', 'Genre'], ['MusicGenre', 'MusicGenre'],
  ['Studio', 'Studio'], ['Year', 'Year'], ['MusicArtist', 'artists'],
]);

export const byNameMetadataCategory = type => byNameMetadataFolders.get(type);

export function isOwnedByNameMetadataPath(type, metadataPath, target) {
  const category = byNameMetadataCategory(type);
  if (!category || !metadataPath || typeof target !== 'string' || !target) return false;
  const api = /^(?:[A-Za-z]:[\\/]|[\\/]{2})/u.test(metadataPath) ? path.win32 : path.posix;
  if (!api.isAbsolute(target)) return false;
  const root = api.resolve(metadataPath, category);
  if (!nativePathWithin(target, root) || sameNativePath(target, root)) return false;
  if (type !== 'Person') return true;
  // People groups its named directories by first letter or digit. The group
  // itself is shared across entities even though it sits below the category.
  const relative = api.relative(root, target);
  return !/^[\p{L}\p{Nd}]$/u.test(relative);
}

function nativeFolderName(name) {
  let folder = clrTrim(name.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')).replace(/\.+$/, '');
  if (Buffer.byteLength(folder, 'utf8') > 128) {
    const suffix = '-' + md5Guid(folder); const budget = 128 - suffix.length;
    let length = Math.min(folder.length, budget);
    while (length && Buffer.byteLength(folder.slice(0, length), 'utf8') > budget) length--;
    if (length && /[\uD800-\uDBFF]/.test(folder[length - 1])) length--;
    folder = clrTrimEnd(folder.slice(0, length)).replace(/\.+$/, '') + suffix;
  }
  return folder;
}

export function nativeItemByNameFolderName(name) {
  const folder = nativeFolderName(name);
  return clrTrim(folder) ? folder : '_' + md5Guid(name);
}

function namedItemIdentity(name, { programDataPath: root, metadataPath, configuration = {} }, type, category, description) {
  if (!root) throw Object.assign(new Error(`${description} metadata requires the native program data path.`), { code: 'metadata-context-required' });
  const pathApi = /^[A-Za-z]:[\\/]|^\\\\/.test(root) ? path.win32 : path.posix;
  const base = metadataPath ?? pathApi.join(root, 'metadata');
  const itemPath = folder => {
    const prefix = category === 'People' ? folder.split('').find(character => /^[\p{L}\p{Nd}]$/u.test(character)) : null;
    return pathApi.join(category, ...(prefix ? [prefix] : []), folder);
  };
  // Keep the repository identity of an existing named item when its native
  // spelling maps to a shared directory. New writes get a private leaf.
  const relative = itemPath(nativeItemByNameFolderName(name));
  const original = pathApi.join(base, itemPath(nativeFolderName(name)));
  return {
    Id: nativeGuid(getNewItemId(original, type, {
      programDataPath: root,
      enableCaseSensitiveItemIds: configuration.EnableCaseSensitiveItemIds,
      forceCaseInsensitive: configuration.EnableNormalizedItemByNameIds ?? true,
    })),
    Path: pathApi.join(base, relative),
    StoredPath: `%MetadataPath%${pathApi.sep}${relative}`,
  };
}

export function nativePersonIdentity(name, options) {
  const { Id, Path } = namedItemIdentity(name, options, 'MediaBrowser.Controller.Entities.Person', 'People', 'Person');
  return { Id, Path };
}

export function nativeStudioIdentity(name, options) {
  return namedItemIdentity(name, options, 'MediaBrowser.Controller.Entities.Studio', 'Studio', 'Studio');
}

export function nativeArtistIdentity(name, options) {
  return namedItemIdentity(name, options, 'MediaBrowser.Controller.Entities.Audio.MusicArtist', 'artists', 'Artist');
}

export function nativeGenreIdentity(name, options) {
  return namedItemIdentity(name, options, 'MediaBrowser.Controller.Entities.Genre', 'Genre', 'Genre');
}

export function nativeMusicGenreIdentity(name, options) {
  return namedItemIdentity(name, options, 'MediaBrowser.Controller.Entities.Audio.MusicGenre', 'MusicGenre', 'Music genre');
}

function userViewIdentity(key, { programDataPath: root, metadataPath, configuration = {} }) {
  if (!root) throw Object.assign(new Error('UserView metadata requires the native program data path.'), { code: 'metadata-context-required' });
  const pathApi = /^[A-Za-z]:[\\/]|^\\\\/.test(root) ? path.win32 : path.posix;
  const id = nativeGuid(getNewItemId(key, 'MediaBrowser.Controller.Entities.UserView', {
    programDataPath: root,
    enableCaseSensitiveItemIds: configuration.EnableCaseSensitiveItemIds,
  }));
  const relative = pathApi.join('views', id.replaceAll('-', '').toLowerCase());
  return {
    Id: id,
    Path: pathApi.join(metadataPath ?? pathApi.join(root, 'metadata'), relative),
    StoredPath: `%MetadataPath%${pathApi.sep}${relative}`,
  };
}

const viewParentKey = parentId => {
  const value = nativeGuid(parentId).replaceAll('-', '').toLowerCase();
  return value === '00000000000000000000000000000000' ? '' : value;
};

export function nativeUserViewIdentity(userId, parentId, viewType, options) {
  return userViewIdentity(`38_namedview_${nativeGuid(userId).replaceAll('-', '').toLowerCase()}${viewParentKey(parentId)}${viewType ?? ''}`, options);
}

export function nativeUserSubviewIdentity(parentId, viewType, options) {
  const uniqueId = nativeGuid(parentId).toLowerCase() + 'subview' + (viewType ?? '');
  return userViewIdentity(`37_namedview_${viewParentKey(parentId)}${viewType ?? ''}${uniqueId}`, options);
}

export function nativeShadowViewIdentity(parent, viewType, options) {
  const identity = userViewIdentity(`38_namedview_${parent.Name}${nativeGuid(parent.Id).toLowerCase()}${viewType ?? ''}`, options);
  return { ...identity, Path: parent.Path, StoredPath: parent.Path };
}

export function nativeRootUserViewIdentity(viewType, options) {
  const root = options.programDataPath;
  const pathApi = /^[A-Za-z]:[\\/]|^\\\\/.test(root) ? path.win32 : path.posix;
  const relative = pathApi.join('views', nativeItemByNameFolderName(viewType));
  const base = options.metadataPath ?? pathApi.join(root, 'metadata');
  const viewPath = pathApi.join(base, relative);
  const original = pathApi.join(base, 'views', nativeFolderName(viewType));
  const identity = userViewIdentity(`${original}_namedview_${viewType}`, options);
  return { ...identity, Path: viewPath, StoredPath: `%MetadataPath%${pathApi.sep}${relative}` };
}
