import path from 'node:path';
import { nativeDirectoryName, nativeFileName, nativeFileNameWithoutExtension } from './native-path.js';
import { isVideoExtraDirectory } from './video-extra-rules.js';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { requireCapability, StorageError } from '../storage/errors.js';
import { failureProperty } from '../core/operation-failure.js';
import { VIDEO_TYPES } from './records.js';
import type { StorageDirectoryEntry } from '../storage/contracts.js';
import type { ResolvedStorageMount, VirtualFileSystem } from '../storage/vfs.js';

type SourceEntry = Pick<StorageDirectoryEntry, 'name' | 'kind'>;
type SourceListing = { entries: readonly SourceEntry[]; deletionSafe?: boolean; directFilesComplete?: boolean };
type SourceStorage = Pick<VirtualFileSystem, 'resolve' | 'stat' | 'list' | 'delete'>;
type SourceMatcher = (name: string, sourceName: string) => boolean;
export interface SidecarScope { listing?: SourceListing | null; sourceName: string }
type SourceKind = 'file' | 'directory';
interface SourceDeletionOptions {
  item: { Type: string; Path?: string | null; IsInMixedFolder?: unknown };
  accessPath?: string | null;
  vfs?: SourceStorage;
  metadataVfs?: SourceStorage | null;
  fileLeaf?: boolean | null;
  mixed?: boolean | null;
  actualSourceKind?: boolean;
  containingDirectory?: { itemAccessPath: string; stackedDisc: boolean; itemBound?: boolean } | null;
  ownedPartAccessPaths?: readonly string[];
}

// BaseItem.GetLocalMetadataFilesToDelete uses this exact extension set and a
// filename-prefix match, without an image/subtitle naming rule or a sort.
const localMetadataExtensions = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.tbn', '.gif', '.svg', '.nfo', '.xml',
  '.srt', '.vtt', '.sub', '.sup', '.idx', '.txt', '.edl', '.bif', '.smi',
  '.ttml', '.lrc', '.elrc'
].map(ordinalIgnoreCaseKey));

const imageMetadataExtensions = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.tbn', '.gif', '.svg'
].map(ordinalIgnoreCaseKey));

const videoArtworkNames = new Set([
  'poster', 'folder', 'cover', 'default', 'movie', 'logo', 'clearlogo', 'clearart',
  'disc', 'cdart', 'discart', 'banner', 'landscape', 'thumb', 'fanart', 'background', 'art', 'backdrop'
].map(ordinalIgnoreCaseKey));

const audioMediaExtensions = new Set([
  '.aac', '.ac3', '.aif', '.aiff', '.alac', '.ape', '.asf', '.dff', '.dsf', '.dts', '.flac',
  '.m4a', '.m4b', '.m4p', '.m4r', '.mka', '.mp2', '.mp3', '.mpa', '.mpc', '.oga', '.ogg',
  '.opus', '.ra', '.shn', '.tta', '.wav', '.wma', '.wv'
].map(ordinalIgnoreCaseKey));

const bookMediaExtensions = new Set([
  '.azw', '.azw3', '.cb7', '.cbr', '.cbt', '.cbz', '.djvu', '.epub', '.fb2', '.lit', '.mobi', '.pdf', '.prc'
].map(ordinalIgnoreCaseKey));

const photoMediaExtensions = new Set([
  '.arw', '.avif', '.bmp', '.cr2', '.dng', '.gif', '.heic', '.heif', '.ico', '.jpeg', '.jpg',
  '.nef', '.orf', '.png', '.raf', '.rw2', '.svg', '.tbn', '.tif', '.tiff', '.webp'
].map(ordinalIgnoreCaseKey));

const companionDirectoryNames = new Set([
  '.actors', 'extrafanart', 'extrathumbs', 'subs', 'subtitles', 'specials',
  'metadata', 'video_ts', 'bdmv', 'certificate'
].map(ordinalIgnoreCaseKey));

const videoMediaExtensions = new Set([
  '.001', '.3g2', '.3gp', '.amv', '.asf', '.asx', '.avi', '.bin', '.bivx', '.divx', '.dv', '.dvr-ms',
  '.f4v', '.fli', '.flv', '.ifo', '.img', '.iso', '.m2t', '.m2ts', '.m2v', '.m4v', '.mkv', '.mk3d', '.mov', '.mp4',
  '.mpe', '.mpeg', '.mpg', '.mts', '.mxf', '.nrg', '.nsv', '.nuv', '.ogm', '.ogv', '.pva', '.qt', '.rec',
  '.rm', '.rmvb', '.strm', '.svq3', '.tp', '.ts', '.ty', '.viv', '.vob', '.vp3', '.webm', '.wmv', '.wtv', '.xvid',
  '.disc'
].map(ordinalIgnoreCaseKey));

function isVideoArtworkName(stem: string) {
  return videoArtworkNames.has(ordinalIgnoreCaseKey(stem)) || /^(?:(?:fanart|background|art)-|backdrop)\d+$/iu.test(stem);
}

function matchesVideoSidecarName(name: string, filename: string, mixed: boolean | null | undefined) {
  if (!filename || !isLocalMetadataFile(name)) return false;
  const stem = nativeFileNameWithoutExtension(name);
  if (mixed) return ordinalIgnoreCaseEquals(stem.slice(0, filename.length), filename);
  if (!stem.startsWith(filename) || stem.length > filename.length && !'.-'.includes(stem[filename.length])) return false;
  const extension = name.slice(stem.length);
  if (ordinalIgnoreCaseEquals(extension, '.txt')) return false;
  return !imageMetadataExtensions.has(ordinalIgnoreCaseKey(extension)) || stem.length === filename.length
    || stem[filename.length] === '-' && isVideoArtworkName(stem.slice(filename.length + 1));
}

function isDedicatedVideoDirectoryEntry(entry: SourceEntry, ownedNames: ReadonlySet<string>,
  ownedStems: ReadonlySet<string>, sourceKind: SourceKind) {
  const key = ordinalIgnoreCaseKey(entry.name);
  if (ownedNames.has(entry.name)) return entry.kind === sourceKind;
  if (entry.kind === 'directory') {
    if (isVideoExtraDirectory(entry.name) || companionDirectoryNames.has(key)) return true;
    if (entry.name.toLowerCase().endsWith('.trickplay')) {
      const stem = entry.name.slice(0, -'.trickplay'.length);
      return ownedStems.has(stem);
    }
    return false;
  }
  if (entry.kind === 'file') {
    const stem = nativeFileNameWithoutExtension(entry.name);
    const ext = ordinalIgnoreCaseKey(entry.name.slice(stem.length));
    return ordinalIgnoreCaseEquals(entry.name, 'movie.nfo')
      || imageMetadataExtensions.has(ext) && isVideoArtworkName(stem)
      || [...ownedStems].some(stem => matchesVideoSidecarName(entry.name, stem, false));
  }
  return false;
}

export function siblingMediaParts(item: { Path?: string | null; AdditionalParts?: unknown } | null | undefined): string[] {
  const directory = nativeDirectoryName(item?.Path);
  if (!directory || !Array.isArray(item?.AdditionalParts)) return [];
  return item.AdditionalParts.filter((part: unknown): part is string => {
    if (typeof part !== 'string' || nativeDirectoryName(part) !== directory) return false;
    const name = nativeFileName(part);
    return Boolean(name) && name !== '.' && name !== '..';
  });
}

export function isLocalMetadataFile(name: string) {
  const dot = name.lastIndexOf('.');
  return dot >= 0 && localMetadataExtensions.has(ordinalIgnoreCaseKey(name.slice(dot)));
}

function matchesNativeMetadata(name: string, sourceName: string, identityStem?: string | null) {
  if (name === sourceName || !isLocalMetadataFile(name)) return false;
  const prefix = identityStem ?? nativeFileNameWithoutExtension(sourceName);
  return ordinalIgnoreCaseEquals(nativeFileNameWithoutExtension(name).slice(0, prefix.length), prefix);
}

function isAllowedNonVideoSidecar(name: string, itemType?: string) {
  if (!isLocalMetadataFile(name)) return false;
  if (itemType === 'Photo') {
    const dot = name.lastIndexOf('.');
    const ext = dot >= 0 ? ordinalIgnoreCaseKey(name.slice(dot)) : '';
    if (imageMetadataExtensions.has(ext)) return false;
  }
  return true;
}

function isPeerMediaFile(name: string, itemType?: string) {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return false;
  const ext = ordinalIgnoreCaseKey(name.slice(dot));
  if (videoMediaExtensions.has(ext) || audioMediaExtensions.has(ext) || bookMediaExtensions.has(ext)) return true;
  return itemType === 'Photo' && photoMediaExtensions.has(ext);
}

function hasCompleteFileListing(scope: SidecarScope): scope is SidecarScope & { listing: SourceListing } {
  const { listing } = scope;
  return listing?.deletionSafe === true || listing?.directFilesComplete === true;
}

export function ownsTrickplayStem(listing: SourceListing, sourceName: string, itemType: string) {
  if (!hasCompleteFileListing({ listing, sourceName })) return false;
  // PathManager assigns a plain folder its own metadata directory inside that folder.
  if (itemType === 'Folder') return true;
  const stem = nativeFileNameWithoutExtension(sourceName);
  return !listing.entries.some(entry => entry.kind === 'file' && entry.name !== sourceName
    && isPeerMediaFile(entry.name, itemType) && ordinalIgnoreCaseEquals(nativeFileNameWithoutExtension(entry.name), stem));
}

export function nonVideoSidecarMatcher(scopes: readonly SidecarScope[], { itemType, identityFilename }: {
  itemType?: string;
  identityFilename?: string | null;
} = {}): SourceMatcher {
  if (!scopes.every(hasCompleteFileListing)) return () => false;
  if (scopes.length === 1 && scopes[0].listing.deletionSafe === true) {
    return (name, sourceName) => matchesNativeMetadata(name, sourceName, identityFilename);
  }
  const peerStems = new Set<string>(), peerKeys = new Set<string>();
  for (const { listing, sourceName } of scopes) for (const { name, kind } of listing.entries) {
    if (kind !== 'file' || name === sourceName) continue;
    if (!isPeerMediaFile(name, itemType)) continue;
    const peer = nativeFileNameWithoutExtension(name);
    if (!peer) continue;
    peerStems.add(peer);
    peerKeys.add(ordinalIgnoreCaseKey(peer));
  }
  return (name, sourceName) => {
    const filename = identityFilename ?? nativeFileNameWithoutExtension(sourceName);
    if (!filename || name === sourceName || !isAllowedNonVideoSidecar(name, itemType) || peerStems.has(filename)) return false;
    const stem = nativeFileNameWithoutExtension(name);
    if (stem.length < filename.length || !ordinalIgnoreCaseEquals(stem.slice(0, filename.length), filename)) return false;
    if (stem.length > filename.length && !'.-_ '.includes(stem[filename.length])) return false;
    const selectedKey = ordinalIgnoreCaseKey(filename);
    if (peerKeys.has(selectedKey) && !stem.startsWith(filename)) return false;
    const key = ordinalIgnoreCaseKey(stem);
    for (let length = selectedKey.length + 1; length <= key.length; length++) {
      if (peerKeys.has(key.slice(0, length))) return false;
    }
    return true;
  };
}

// Media and metadata may live on different stores. Either can contain a
// competing media item, even if its sidecars are visible only on the other one.
export function videoSidecarMatcher(scopes: readonly SidecarScope[], { mixed = false }: { mixed?: boolean | null } = {}): SourceMatcher {
  if (!scopes.every(hasCompleteFileListing)) return () => false;
  if (mixed && scopes.length === 1 && scopes[0].listing.deletionSafe === true) return matchesNativeMetadata;
  const peerStems = new Set<string>(), peerKeys = new Set<string>();
  for (const { listing, sourceName } of scopes) for (const { name, kind } of listing.entries) {
    if (kind !== 'file' || name === sourceName || !isPeerMediaFile(name)) continue;
    const peer = nativeFileNameWithoutExtension(name);
    peerStems.add(peer);
    peerKeys.add(ordinalIgnoreCaseKey(peer));
  }
  return (name, sourceName) => {
    const filename = nativeFileNameWithoutExtension(sourceName);
    if (peerStems.has(filename) || !matchesVideoSidecarName(name, filename, mixed)) return false;
    const stem = nativeFileNameWithoutExtension(name);
    // On a case-sensitive store Film.srt can still belong to Film.mkv
    // alongside FILM.MKV. An indeterminate spelling belongs to neither.
    const selectedKey = ordinalIgnoreCaseKey(filename);
    if (peerKeys.has(selectedKey) && !stem.startsWith(filename)) return false;
    const key = ordinalIgnoreCaseKey(stem);
    for (let length = selectedKey.length + 1; length <= key.length; length++) {
      if (peerKeys.has(key.slice(0, length))) return false;
    }
    return true;
  };
}

export function isSharedVideoContainingDirectory(listing: SourceListing | null | undefined, sourceName: string,
  partNames: readonly string[] = [], sourceKind: SourceKind = 'file') {
  if (listing?.deletionSafe !== true) return true;
  const ownedNames = new Set([sourceName, ...partNames]);
  const ownedStems = new Set([...ownedNames].map(name => nativeFileNameWithoutExtension(name)));
  return listing.entries.some(entry => !isDedicatedVideoDirectoryEntry(entry, ownedNames, ownedStems, sourceKind));
}

const optionalFileErrorCodes: readonly unknown[] = ['io', 'not-found', 'permission-denied', 'unavailable', 'timeout', 'ENOENT', 'EIO', 'EACCES', 'EPERM'];
export function sourceFileErrorCode(error: unknown) {
  if (error == null) throw new TypeError(`Cannot read properties of ${error} (reading 'code')`);
  return failureProperty(error, 'code');
}

const optionalFileError = (error: unknown) => optionalFileErrorCodes.includes(sourceFileErrorCode(error));
const missingFile = (error: unknown) => sourceFileErrorCode(error) === 'not-found' || sourceFileErrorCode(error) === 'ENOENT';

/** Preflight the authoritative mount before cleanup. Mixed-folder enumeration
 * stays at GetDeletePaths' native boundary, after internal metadata cleanup
 * and before the required file. Direct file entries share the parent mount;
 * VFS mount overlays are directories and cannot authorize sidecar deletion. */
export function prepareItemSourceDeletion(options: SourceDeletionOptions) {
  const { item, accessPath, vfs, metadataVfs, mixed, containingDirectory, ownedPartAccessPaths = [] } = options;
  if (!accessPath || !vfs) throw new StorageError('unmapped-path', 'Source deletion requires mapped media storage.');
  const source = vfs.resolve(accessPath);
  const volumes = [prepareSourceVolume(accessPath, options, vfs, source)];
  const videoListing = containingDirectory || mixed && VIDEO_TYPES.has(item.Type);
  if (metadataVfs && metadataVfs !== vfs) {
    const metadata = metadataVfs.resolve(accessPath);
    requireCapability(metadata, 'delete');
    // A file-specific mapping can differ even when the containing directory
    // resolves identically; the converse is possible for a mixed source.
    const siblingPaths = videoListing || mixed ? [containingDirectory?.itemAccessPath ?? path.posix.dirname(accessPath), ...ownedPartAccessPaths] : [];
    if (metadata.adapter !== source.adapter || metadata.path !== source.path || siblingPaths.some(target => {
      const media = vfs.resolve(target), other = metadataVfs.resolve(target);
      return media.adapter !== other.adapter || media.path !== other.path;
    })) {
      volumes.push(prepareSourceVolume(accessPath, options, metadataVfs, metadata));
    }
  }
  return async () => {
    if (videoListing) {
      const scopes = [];
      for (const volume of volumes) scopes.push({ ...volume, listing: await volume.readListing() });
      // Video.GetDeletePaths owns the containing directory on a single complete mount.
      // Split or incomplete views still require agreement about every affected path.
      const nativeDirectory = !containingDirectory?.itemBound && scopes.length === 1 && scopes[0].listing?.deletionSafe === true
        && VIDEO_TYPES.has(item.Type) && item.IsInMixedFolder === false;
      const deleteDirectory = containingDirectory && (nativeDirectory || scopes.every(({ listing, sourceName, partNames }) =>
        !isSharedVideoContainingDirectory(listing, sourceName, partNames, containingDirectory.stackedDisc ? 'directory' : 'file')));
      const matches = videoSidecarMatcher(scopes, { mixed: mixed && item.IsInMixedFolder !== false });
      for (const scope of scopes) await scope.remove(scope.listing, deleteDirectory, matches);
    } else {
      const scopes = [];
      for (const volume of volumes) scopes.push({ ...volume, listing: await volume.readListing() });
      const matches = nonVideoSidecarMatcher(scopes, {
        itemType: item.Type,
        identityFilename: nativeFileNameWithoutExtension(item.Path),
      });
      for (const scope of scopes) await scope.remove(scope.listing, false, matches);
    }
  };
}

function prepareSourceVolume(accessPath: string,
  { fileLeaf, mixed, actualSourceKind, containingDirectory, ownedPartAccessPaths = [] }: SourceDeletionOptions,
  vfs: SourceStorage, source: ResolvedStorageMount) {
  requireCapability(source, 'delete');
  if (source.path === source.mount.root) {
    throw new StorageError('permission-denied', 'A media mount root cannot be deleted as an item source.');
  }
  const directory = containingDirectory ? accessPath : path.posix.dirname(accessPath);
  const parent = mixed ? vfs.resolve(directory) : null;
  if (parent) {
    requireCapability(parent, 'delete');
    if (parent.mount !== source.mount || parent.adapter !== source.adapter || parent.path !== path.posix.dirname(source.path)) {
      throw new StorageError('permission-denied', 'Mixed-folder files require the authoritative parent mount.');
    }
  }
  const fallbackItemPath = containingDirectory?.itemAccessPath ?? null;
  const fallbackItemResolved = fallbackItemPath ? vfs.resolve(fallbackItemPath) : null;
  if (fallbackItemResolved) {
    requireCapability(fallbackItemResolved, 'delete');
    if (fallbackItemResolved.path === fallbackItemResolved.mount.root) {
      throw new StorageError('permission-denied', 'A media mount root cannot be deleted as an item source.');
    }
  }
  const resolvedParts: { path: string; backendPath: string }[] = [];
  const partOwner = fallbackItemResolved ?? source;
  const sourceName = path.posix.basename(partOwner.path);
  for (const partPath of ownedPartAccessPaths) {
    if (!partPath || partPath === accessPath || partPath === fallbackItemPath) continue;
    const partResolved = vfs.resolve(partPath);
    if (partResolved.mount !== partOwner.mount || partResolved.adapter !== partOwner.adapter || partResolved.path === partResolved.mount.root
      || partResolved.path === partOwner.path || path.posix.dirname(partResolved.path) !== path.posix.dirname(partOwner.path)) continue;
    requireCapability(partResolved, 'delete');
    resolvedParts.push({ path: partPath, backendPath: partResolved.path });
  }

  // A configured VFS can switch generations at any await. Its operations
  // resolve synchronously on entry, so check the original binding at dispatch.
  function confirmBinding(target: string, backendPath: string, expected = source) {
    const resolved = vfs.resolve(target);
    if (resolved.mount !== expected.mount || resolved.adapter !== expected.adapter || resolved.path !== backendPath) {
      throw new StorageError('version-changed', 'The storage binding changed before source deletion.');
    }
  }

  async function readListing() {
    if (!mixed && !containingDirectory) return null;
    if (containingDirectory && (!fallbackItemResolved || fallbackItemResolved.mount !== source.mount || fallbackItemResolved.adapter !== source.adapter
      || source.path !== path.posix.dirname(fallbackItemResolved.path) || typeof vfs.list !== 'function')) return null;
    const dir = parent || source;
    let info;
    confirmBinding(directory, dir.path, dir);
    try { info = await vfs.stat(directory); }
    catch (error) {
      if (mixed ? optionalFileError(error) : missingFile(error)) return null;
      throw error;
    }
    if (info?.kind !== 'directory') return null;
    confirmBinding(directory, dir.path, dir);
    return vfs.list(directory);
  }

  async function remove(listing: SourceListing | null, deleteContainingDirectory: boolean | null | undefined, matches: SourceMatcher) {
    // BaseItem.GetDeletePaths selects its own Path's actual file-system kind.
    // A Book may resolve to an extension-named directory while IsFolder=false.
    const fallback = fallbackItemResolved && fallbackItemPath && !deleteContainingDirectory;
    const resolved = fallback ? fallbackItemResolved : source;
    const kind = fallback ? (containingDirectory?.stackedDisc ? 'directory' : 'file') : actualSourceKind ? 'actual' : fileLeaf ? 'file' : 'directory';
    const targets = [{ path: fallback ? fallbackItemPath : accessPath, backendPath: resolved.path, required: true, kind, resolved }];
    if (!deleteContainingDirectory) {
      for (const part of resolvedParts) {
        targets.push({ path: part.path, backendPath: part.backendPath, required: false, kind, resolved });
      }
      for (const entry of listing?.entries ?? []) {
        if (entry.kind !== 'file' || !matches(entry.name, sourceName)) continue;
        const target = path.posix.join(directory, entry.name), backendPath = path.posix.join((parent || source).path, entry.name);
        confirmBinding(target, backendPath);
        targets.push({ path: target, backendPath, required: false, kind: 'file', resolved: source });
      }
    }
    for (const target of targets) {
      let info;
      confirmBinding(target.path, target.backendPath, target.resolved);
      try { info = await vfs.stat(target.path); } catch (error) {
        if (missingFile(error) || !target.required && optionalFileError(error)) continue;
        throw error;
      }
      const kind = target.kind === 'actual' ? info.kind : target.kind;
      if (info.kind !== kind) {
        // On Windows Directory.Delete on an ordinary file raises IOException.
        // On Unix the native DirectoryNotFoundException is caught by LibraryManager.
        if (target.required && kind === 'directory' && info.kind === 'file' && process.platform === 'win32') {
          throw new StorageError('not-directory', 'The required directory deletion target is a file.');
        }
        if (target.required && kind === 'file' && info.kind === 'directory') {
          throw new StorageError('is-directory', 'The required file deletion target is a directory.');
        }
        continue;
      }
      confirmBinding(target.path, target.backendPath, target.resolved);
      try { await vfs.delete(target.path, { recursive: kind === 'directory' }); }
      catch (error) {
        if (missingFile(error) || !target.required && optionalFileError(error)) continue;
        throw error;
      }
    }
  }
  return { readListing, remove, sourceName, partNames: resolvedParts.map(part => path.posix.basename(part.backendPath)) };
}
