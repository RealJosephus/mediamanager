import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { lowerInvariant } from '../core/identity.js';
import { libraryError } from '../library/records.js';
import { nativeContainingFolderPath, nativeFileNameWithoutExtension } from '../library/native-path.js';
import { itemLibraryOptions } from '../library/options.js';
import { internalImagePath } from '../metadata/image-paths.js';
import { imagePathApi } from '../metadata/image-assets.js';
import { StorageFileSystem } from '../storage/files.js';
import { readRemoteSubtitle } from './remote-subtitles.js';
import type { SubtitleExtension, SubtitleSearchItem } from './remote-subtitles.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { LibraryOptionsMap } from '../library/options.js';

export const subtitleFormats = new Set(['ass', 'mks', 'sami', 'smi', 'srt', 'ssa', 'sub', 'sup', 'vtt']);

interface SubtitleStorageItem extends SubtitleSearchItem {
  Id: string;
  IsFolder?: boolean;
}

export interface SubtitleDestinationLibrary {
  options: { metadataPath?: string | null; libraryOptions?: LibraryOptionsMap | null };
  getCollectionFolders(item: SubtitleStorageItem): readonly { Type?: string | null; Id?: string | null }[]
    | PromiseLike<readonly { Type?: string | null; Id?: string | null }[]>;
}

interface SubtitleMounts {
  vfs?: VirtualFileSystem;
  identityMap?: Pick<IdentityAccessMap, 'resolve'>;
}

export interface SubtitleDestinationOptions {
  library: SubtitleDestinationLibrary;
  storage?: SubtitleMounts & { fileSystem?: StorageFileSystem; mediaFileSystem?: StorageFileSystem };
  playback?: SubtitleMounts;
  fileSystem?: StorageFileSystem;
  libraryMonitor?: {
    reportFileSystemChangeBeginning(path: string): unknown;
    reportFileSystemChangeComplete(path: string, changed: boolean): unknown;
  };
  libraryMonitorHost?: { invalidate(path: string): unknown };
}

interface SubtitleUpload {
  Language: string;
  IsForced?: boolean;
  IsHearingImpaired?: boolean;
}

interface SubtitleDestinations extends Pick<SubtitleDestinationOptions, 'library' | 'libraryMonitor' | 'libraryMonitorHost'> {
  mediaFiles?: StorageFileSystem;
  metadataFiles?: StorageFileSystem;
}

export function subtitleDestinations({ library, storage, playback, fileSystem, libraryMonitor, libraryMonitorHost }: SubtitleDestinationOptions): SubtitleDestinations {
  const vfs = playback?.vfs ?? storage?.vfs, identityMap = playback?.identityMap ?? storage?.identityMap;
  const mediaFiles = vfs && identityMap ? new StorageFileSystem({ vfs, identityMap }) : storage?.mediaFileSystem ?? fileSystem;
  const metadataFiles = storage?.fileSystem ?? fileSystem ?? mediaFiles;
  return { library, mediaFiles, metadataFiles, libraryMonitor, libraryMonitorHost };
}

const occupiedCodes = new Set<unknown>(['EEXIST', 'already-exists']);

export async function saveSubtitle({ library, mediaFiles, metadataFiles, libraryMonitor, libraryMonitorHost }: SubtitleDestinations,
  item: SubtitleStorageItem, subtitle: SubtitleUpload, format: string, bytes: Uint8Array, signal?: AbortSignal) {
  const options: { SaveSubtitlesWithMedia?: boolean } = await itemLibraryOptions(library, item);
  const fileSystem = options.SaveSubtitlesWithMedia ? mediaFiles : metadataFiles;
  if (!fileSystem) throw libraryError(503, 'Subtitle storage is unavailable.');
  const folder = options.SaveSubtitlesWithMedia
    ? nativeContainingFolderPath(item) : internalImagePath(item, library.options.metadataPath);
  if (!folder) throw libraryError(400, 'The subtitle destination is invalid.');
  const api = imagePathApi(folder);
  const language = lowerInvariant(subtitle.Language);
  if (!language || language === '.' || language === '..' || /[\\/\0]/u.test(language)) {
    throw libraryError(400, 'Language contains invalid characters.');
  }
  const base = nativeFileNameWithoutExtension(item.Path, { windows: imagePathApi(item.Path).sep === '\\' }) + '.' + language
    + (subtitle.IsForced ? '.forced' : '') + (subtitle.IsHearingImpaired ? '.sdh' : '');
  let target = api.join(folder, base + '.' + format);
  // Use exclusive creation on the actual mount. The numbered filenames also
  // cover two uploads which select the same initial name concurrently.
  for (let index = 0; ; index++) {
    signal?.throwIfAborted();
    fileSystem.vfs.resolveFileHandle(fileSystem.accessPath(target), 'wx');
    libraryMonitor?.reportFileSystemChangeBeginning(target);
    const written = await withCleanup(async () => {
      await fileSystem.mkdir(folder, { recursive: true });
      try {
        await fileSystem.writeFile(target, bytes, { flag: 'wx', signal });
      } catch (error) {
        if (!(error instanceof AggregateError) && occupiedCodes.has(failureProperty(error, 'code'))) return false;
        throw error;
      }
      await libraryMonitorHost?.invalidate(target);
      return true;
    }, [() => libraryMonitor?.reportFileSystemChangeComplete(target, false)], 'Subtitle save and monitor completion failed.');
    if (written) return target;
    target = api.join(folder, base + '.' + index + '.' + format);
  }
}

export async function downloadSubtitle(destinations: SubtitleDestinations, providers: readonly SubtitleExtension[], item: SubtitleStorageItem,
  id: string, signal?: AbortSignal, commit: (save: () => Promise<void>) => Promise<void> = save => save()) {
  const subtitle = await readRemoteSubtitle(providers, id, signal);
  const format = lowerInvariant(subtitle.format);
  if (!subtitleFormats.has(format)) throw new Error('Invalid subtitle format: ' + format);
  let destination: string | undefined;
  await commit(async () => {
    destination = await saveSubtitle(destinations, item, {
      Language: subtitle.language, IsForced: subtitle.forced, IsHearingImpaired: subtitle.hearingImpaired,
    }, format, subtitle.bytes, signal);
  });
  return destination;
}
