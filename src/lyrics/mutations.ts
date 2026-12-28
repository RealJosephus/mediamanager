import { decodeNativeText } from '../core/native-text.js';
import { lowerInvariant } from '../core/identity.js';
import { failureProperty } from '../core/operation-failure.js';
import { nativeContainingFolderPath, nativeFileNameWithoutExtension } from '../library/native-path.js';
import { identityPathStyle, parseSourceUri } from '../storage/uri.js';
import { internalImagePath } from '../metadata/image-paths.js';
import { imagePathApi } from '../metadata/image-assets.js';
import { itemLibraryOptions } from '../library/options.js';
import { libraryError } from '../library/records.js';
import { maximumLyricBytes, parseLyrics } from './parser.js';
import { lyricFailure } from './failure.js';
import type { ImagePathItem } from '../metadata/image-paths.js';
import type { LibraryOptions } from '../library/options.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { ExactInteger } from '../storage/range.js';
import type { VirtualFileSystem } from '../storage/vfs.js';

type Awaitable<Result> = Result | PromiseLike<Result>;
export interface LyricItem extends ImagePathItem {
  Name?: string | null;
  Album?: string | null;
  AlbumArtists?: readonly (string | null)[] | null;
  Artists?: readonly (string | null)[] | null;
  RunTimeTicks?: ExactInteger | null;
}
export interface LyricSignalOptions { signal?: AbortSignal }
export interface LyricWriteOptions extends LyricSignalOptions {
  commit?: (write: () => Promise<void>) => Promise<void>;
}
export interface LyricDownloadOptions extends LyricWriteOptions { onlyIfMissing?: boolean }
export class LyricAlreadyPresent extends Error {}
export interface LyricLogger { error?(error: unknown, message?: string): unknown }
export type LyricLibrary = Parameters<typeof itemLibraryOptions<LyricItem>>[0] & {
  options: { metadataPath?: string | null };
};
export interface LyricMutationService {
  library?: LyricLibrary;
  vfs?: Pick<VirtualFileSystem, 'resolveFileHandle' | 'stat' | 'delete'>;
  fileSystem?: Pick<StorageFileSystem, 'accessPath' | 'mkdir' | 'writeFile'>;
  monitor?: {
    reportFileSystemChangeBeginning(filename: string): unknown;
    reportFileSystemChangeComplete(filename: string, changed: boolean): unknown;
  };
  directoryService?: { invalidate(filename: string): unknown };
}
export interface LyricRefreshService {
  metadata?: {
    queue(itemId: string, options: ReturnType<typeof lyricRefreshOptions>, priority: number): unknown;
    refreshLiveItem(item: LyricItem, options: ReturnType<typeof lyricRefreshOptions>): unknown;
  };
  logger?: LyricLogger;
}
interface LyricRemovalService extends LyricMutationService, LyricRefreshService {
  identityMap?: Pick<IdentityAccessMap, 'resolve'>;
  withStorageGeneration<Result>(operation: () => Result): Result | PromiseLike<Awaited<Result>>;
  streamPaths<Result>(itemId: string, consume: (pages: AsyncIterable<readonly unknown[]>) => Awaitable<Result>,
    options?: LyricSignalOptions): Awaitable<Result>;
}

export const lyricRefreshOptions = () => ({ MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', IsAutomated: true,
  ReplaceAllMetadata: false, ReplaceAllImages: false, ForceSave: false, RemoveOldMetadata: false } as const);

export function lyricLibraryOptions(service: Pick<LyricMutationService, 'library'>, item: LyricItem) {
  if (!service.library) throw new TypeError("Cannot read properties of undefined (reading 'getCollectionFolders')");
  return itemLibraryOptions(service.library, item);
}

function containedPath(root: string | null | undefined, filename: string) {
  if (root == null) throw libraryError(400, "Value cannot be null. (Parameter 'path1')");
  if (root.includes('\0') || filename.includes('\0')) throw libraryError(400, 'Null character in path.');
  const api = imagePathApi(root), fullRoot = api.resolve(root), target = api.resolve(root, filename),
    prefix = fullRoot.endsWith(api.sep) ? fullRoot : fullRoot + api.sep;
  return target !== fullRoot && target.startsWith(prefix) ? target : null;
}

/** Parse a seekable byte value once, but save its original bytes verbatim. */
export async function saveLyricBytes(service: LyricMutationService, item: LyricItem, format: unknown, bytes: Uint8Array,
  { signal, commit }: LyricWriteOptions = {}) {
  signal?.throwIfAborted();
  if (typeof format !== 'string' || !format.length) throw libraryError(400, "The value cannot be an empty string. (Parameter 'format')");
  if (/[\\/\0]/u.test(format)) throw libraryError(400, "Invalid lyric format. (Parameter 'format')");
  if (bytes.byteLength > maximumLyricBytes) throw libraryError(413, 'The lyric file exceeds the maximum supported size.');
  const options = await lyricLibraryOptions(service, item);
  const parsed = parseLyrics('lyric.' + format, decodeNativeText(bytes));
  if (parsed === null) return null;
  const save = () => writeLyricBytes(service, item, format, bytes, options, { signal });
  await (commit ? commit(save) : save());
  return parsed;
}

export async function writeLyricBytes(service: LyricMutationService, item: LyricItem, format: unknown, bytes: Uint8Array,
  options: Pick<LibraryOptions, 'SaveLyricsWithMedia'>, { signal, onlyIfMissing }: LyricDownloadOptions = {}) {
  if (typeof format !== 'string' || !format.length || /[\\/\0]/u.test(format)) {
    throw libraryError(400, "Invalid lyric format. (Parameter 'format')");
  }
  const uri = identityPathStyle(item.Path) === 'uri';
  const mediaPath = uri && typeof item.Path === 'string' ? parseSourceUri(item.Path).pathname : item.Path;
  if (!service.library) throw new TypeError("Cannot read properties of undefined (reading 'options')");
  const metadataRoot = service.library.options.metadataPath,
    internal = internalImagePath(item, metadataRoot),
    filename = (nativeFileNameWithoutExtension(mediaPath) ?? '') + '.' + lowerInvariant(format.replace(/\r\n|[\r\n\f\u0085\u2028\u2029]/gu, ''));
  const paths: string[] = [];
  // An opaque source URI has no directory namespace for sidecars.
  if (options.SaveLyricsWithMedia && !uri) { const target = containedPath(nativeContainingFolderPath(item), filename); if (target !== null) paths.push(target); }
  const internalTarget = containedPath(internal, filename);
  if (internalTarget !== null) paths.push(internalTarget);
  const errors: unknown[] = [];
  const fileSystem = service.fileSystem;
  for (const target of paths) {
    signal?.throwIfAborted();
    service.monitor?.reportFileSystemChangeBeginning(target);
    let failed = false, primary: unknown;
    try {
      // A declared read-only mount cannot gain directories before its file
      // write is rejected. Runtime I/O failures retain the Native fallback.
      const { vfs } = service;
      if (!vfs) throw new TypeError("Cannot read properties of undefined (reading 'resolveFileHandle')");
      if (!fileSystem) throw new TypeError("Cannot read properties of undefined (reading 'accessPath')");
      vfs.resolveFileHandle(fileSystem.accessPath(target), onlyIfMissing ? 'wx' : 'w');
      await fileSystem.mkdir(imagePathApi(target).dirname(target), { recursive: true, signal });
      try {
        await fileSystem.writeFile(target, bytes, onlyIfMissing ? { signal, flag: 'wx' } : { signal });
      } catch (error) {
        const code = failureProperty(error, 'code');
        if (onlyIfMissing && (code === 'EEXIST' || code === 'already-exists')) {
          // A local file won the race. Do not fork the lyrics into the
          // private metadata directory via the read-only mount fallback.
          throw new LyricAlreadyPresent('Lyrics appeared while downloading.');
        }
        throw error;
      }
      await service.directoryService?.invalidate(target);
      return;
    } catch (error) {
      failed = true; primary = error;
      if (signal?.aborted) throw error;
      if (error instanceof LyricAlreadyPresent) {
        await service.directoryService?.invalidate(target);
        throw error;
      }
      errors.push(error);
    }
    finally {
      try { service.monitor?.reportFileSystemChangeComplete(target, false); }
      catch (error) { if (failed) throw lyricFailure([primary, error], 'Lyric save and monitor completion failed.'); throw error; }
    }
  }
  if (errors.length) throw lyricFailure(errors, 'Lyric files could not be saved.');
  throw libraryError(500, 'An uploaded lyric could not be saved because the resulting paths were invalid.');
}

export function queueLyricRefresh(service: LyricRefreshService, item: Pick<LyricItem, 'Id'>) {
  if (!service.metadata) throw libraryError(501, 'Metadata refresh requires configured storage.');
  const pending = service.metadata.queue(item.Id, lyricRefreshOptions(), 0);
  void Promise.resolve(pending).catch(error => {
    try { void Promise.resolve(service.logger?.error?.(error, 'Error refreshing lyrics.')).catch(() => {}); } catch { }
  });
}

/** File.Delete ignores absent files, rejects directories, and stops the stream
 * sequence at the first actual error; completed deletions are not rolled back. */
export async function deleteLyricFiles(service: LyricRemovalService, item: LyricItem, { signal, commit }: LyricWriteOptions = {},
  select?: () => Promise<string>) {
  const remove = () => removeLyricFiles(service, item, signal, select);
  await (commit ? commit(remove) : remove());
  if (!service.metadata) throw libraryError(501, 'Metadata refresh requires configured storage.');
  await service.metadata.refreshLiveItem(item, lyricRefreshOptions());
}

async function removeLyricFiles(service: LyricRemovalService, item: LyricItem, signal?: AbortSignal, select?: () => Promise<string>) {
  signal?.throwIfAborted();
  const identities: string[] = [];
  if (select) identities.push(await select());
  else await service.streamPaths(item.Id, async pages => {
    for await (const paths of pages) for (const identity of paths) {
      signal?.throwIfAborted();
      if (typeof identity === 'string' && identity) identities.push(identity);
    }
  }, { signal });
  await service.withStorageGeneration(async () => {
    for (const identity of identities) {
      signal?.throwIfAborted();
      service.monitor?.reportFileSystemChangeBeginning(identity);
      let failed = false, primary: unknown;
      try {
        const { identityMap, vfs } = service;
        if (!identityMap) throw new TypeError("Cannot read properties of undefined (reading 'resolve')");
        const access = identityMap.resolve({ identityPath: identity, style: identityPathStyle(identity) });
        if (!vfs) throw new TypeError("Cannot read properties of undefined (reading 'stat')");
        let entry;
        try { entry = await vfs.stat(access, { signal }); }
        catch (error) {
          const code = failureProperty(error, 'code');
          if (code !== 'not-found' && code !== 'not-directory') throw error;
        }
        if (entry?.kind === 'directory') throw libraryError(500, 'A lyric stream path is a directory.');
        if (entry) await vfs.delete(access, { signal });
      } catch (error) { failed = true; primary = error; throw error; }
      finally {
        try { service.monitor?.reportFileSystemChangeComplete(identity, false); }
        catch (error) { if (failed) throw lyricFailure([primary, error], 'Lyric deletion and monitor completion failed.'); throw error; }
      }
      await service.directoryService?.invalidate(identity);
    }
  });
}
