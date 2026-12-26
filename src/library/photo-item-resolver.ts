import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { nativeFileNameWithoutExtension } from './native-path.js';
import { isNativeVideoFileName } from './video-file-resolver.js';
import type { ResolverCandidate, ResolverCandidateContext, ResolverClaim, ResolverCollection } from './directory-resolver-contracts.js';

export const photoNativeType = 'MediaBrowser.Controller.Entities.Photo';
export const photoAlbumNativeType = 'MediaBrowser.Controller.Entities.PhotoAlbum';

const photoExtensions = new Set([
  '.tiff', '.tif', '.jpeg', '.jpg', '.png', '.cr2', '.crw', '.nef', '.orf', '.pef', '.arw', '.webp',
  '.gif', '.bmp', '.erf', '.raf', '.rw2', '.nrw', '.dng', '.ico', '.astc', '.ktx', '.pkm', '.wbmp', '.avif'
]);
const ignoredPhotoPrefixes = Object.freeze([
  'folder', 'thumb', 'landscape', 'fanart', 'backdrop', 'poster', 'cover', 'logo', 'default'
]);
const withheld = Object.freeze({ withhold: true });

function extension(name: string | null | undefined) {
  const index = String(name).lastIndexOf('.');
  return index > 0 ? String(name).slice(index).toLowerCase() : '';
}

function photoContext(collectionContext: ResolverCollection | null | undefined) {
  return collectionContext?.collectionType === 'photos'
    || collectionContext?.collectionType === 'homevideos'
      && collectionContext.libraryOptions?.EnablePhotos !== false;
}

export function isNativePhotoFileName(name: string | null | undefined) {
  const stem = nativeFileNameWithoutExtension(name);
  if (!stem || !photoExtensions.has(extension(name))) return false;
  const key = ordinalIgnoreCaseKey(stem);
  return !ignoredPhotoPrefixes.some(prefix => key.startsWith(ordinalIgnoreCaseKey(prefix)));
}

function isPhoto(candidate: ResolverCandidate | null | undefined): candidate is ResolverCandidate {
  return candidate?.entry?.kind === 'file' && isNativePhotoFileName(candidate.entry.name);
}

function photoOwnedByMedia(imageName: string, candidates: readonly ResolverCandidate[]) {
  const imageKey = ordinalIgnoreCaseKey(imageName);
  return candidates.some(candidate => candidate?.entry?.kind === 'file'
    && isNativeVideoFileName(candidate.entry.name)
    && imageKey.startsWith(ordinalIgnoreCaseKey(nativeFileNameWithoutExtension(candidate.entry.name))));
}

function photoClaim(candidate: ResolverCandidate): ResolverClaim {
  return {
    nativeType: photoNativeType,
    primary: candidate,
    consumedPaths: [candidate],
    draft: {
      Name: nativeFileNameWithoutExtension(candidate.entry.name),
      IsFolder: false,
      MediaType: 'Photo',
      SourceType: 'Library'
    }
  };
}

export function createPhotoItemResolver() {
  return Object.freeze({
    id: 'builtin-photo-items',
    priority: 10,
    productionMediaScope: 'photos-and-homevideos-photo-albums',
    nativeTypes: { [photoNativeType]: { isFolder: false } },
    resolveFile({ collectionContext, candidates, candidate, deletionSafe }: ResolverCandidateContext) {
      if (!photoContext(collectionContext) || !isPhoto(candidate)) return null;
      if (!deletionSafe) return withheld;
      return photoOwnedByMedia(nativeFileNameWithoutExtension(candidate.entry.name), candidates)
        ? null : photoClaim(candidate);
    }
  });
}

export function createPhotoAlbumResolver() {
  return Object.freeze({
    id: 'builtin-photo-albums',
    priority: 20,
    nativeTypes: { [photoAlbumNativeType]: { isFolder: true } },
    async resolveDirectory({ collectionContext, candidate, peekDirectory }: ResolverCandidateContext) {
      if (!photoContext(collectionContext)) return null;
      const snapshot = await peekDirectory?.(candidate);
      if (snapshot?.listing?.deletionSafe !== true || !Array.isArray(snapshot.candidates)) return withheld;
      const hasPhoto = snapshot.candidates.some(file => isPhoto(file)
        && !photoOwnedByMedia(file.entry.name, snapshot.candidates));
      if (!hasPhoto) return null;
      return {
        nativeType: photoAlbumNativeType,
        primary: candidate,
        consumedPaths: [candidate],
        traversal: 'children',
        draft: { Name: candidate.entry.name, IsFolder: true, MediaType: 'Unknown', SourceType: 'Library' }
      };
    }
  });
}
