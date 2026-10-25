import * as fs from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
import path from 'node:path';

const absentCodes = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EINVAL', 'ENAMETOOLONG', 'ELOOP', 'EIO', 'ENODEV', 'ENXIO']);

interface EncodingFileSystem {
  opendir(filename: string): Promise<AsyncIterable<Pick<Dirent, 'name' | 'isDirectory' | 'isSymbolicLink'>>>;
  stat(filename: string): Promise<Pick<Stats, 'isDirectory' | 'isFile'>>;
  realpath?(filename: string): Promise<string>;
  mkdir(filename: string, options: { recursive: true }): Promise<unknown>;
  open(filename: string, flags: string): Promise<{ close(): Promise<void> }>;
}

interface EncodingPathsOptions {
  applicationPaths: { cachePath?: string | null };
  getEncodingOptions(): { TranscodingTempPath?: string | null };
  fileSystem?: EncodingFileSystem;
}

function isAbsent(error: unknown) {
  return ((typeof error === 'object' && error !== null) || typeof error === 'function')
    && 'code' in error && typeof error.code === 'string' && absentCodes.has(error.code);
}

async function* markerFiles(root: string, fileSystem: EncodingFileSystem, followDirectoryLinks: boolean) {
  const directories = [root];
  const visited = new Set<string>();
  if (followDirectoryLinks && typeof fileSystem.realpath === 'function') {
    try { visited.add(await fileSystem.realpath(root)); } catch { /* ignore root realpath error */ }
  }
  for (let index = 0; index < directories.length; index++) {
    const directory = directories[index];
    for await (const entry of await fileSystem.opendir(directory)) {
      const filename = path.join(directory, entry.name);
      let isDirectory = entry.isDirectory();
      if (followDirectoryLinks && entry.isSymbolicLink()) {
        try { isDirectory = (await fileSystem.stat(filename)).isDirectory(); }
        catch (error) { if (!isAbsent(error)) throw error; }
      }
      if (isDirectory) {
        if (followDirectoryLinks && typeof fileSystem.realpath === 'function') {
          let resolved;
          try { resolved = await fileSystem.realpath(filename); }
          catch (error) { if (isAbsent(error)) continue; throw error; }
          if (visited.has(resolved)) continue;
          visited.add(resolved);
        }
        directories.push(filename);
        continue;
      }
      const name = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
      if (name.startsWith('.jellyfin-')) yield filename;
    }
  }
}

/** Transcoding output is infrastructure state, separate from mapped media. */
export class EncodingPaths {
  declare applicationPaths: EncodingPathsOptions['applicationPaths'];
  declare getEncodingOptions: EncodingPathsOptions['getEncodingOptions'];
  declare fileSystem: EncodingFileSystem;

  constructor({ applicationPaths, getEncodingOptions, fileSystem = fs }: EncodingPathsOptions) {
    if (!applicationPaths || typeof getEncodingOptions !== 'function') {
      throw new TypeError('Encoding paths require application paths and current encoding configuration.');
    }
    Object.assign(this, { applicationPaths, getEncodingOptions, fileSystem });
  }

  async getTranscodePath({ create = true } = {}) {
    const options = this.getEncodingOptions();
    const { cachePath } = this.applicationPaths;
    const directory = options.TranscodingTempPath == null || options.TranscodingTempPath === ''
      ? cachePath && path.join(cachePath, 'transcodes') : options.TranscodingTempPath;
    if (!directory) return null;
    if (create) await this.fileSystem.mkdir(directory, { recursive: true });
    let otherMarker;
    try {
      for await (const filename of markerFiles(directory, this.fileSystem, create)) {
        if (path.basename(filename).toLowerCase() !== '.jellyfin-transcode') { otherMarker = filename; break; }
      }
    } catch { /* Native marker enumeration failures leave marker creation to report its own I/O failure. */ }
    if (otherMarker !== undefined) throw new Error(`Expected to find only .jellyfin-transcode but found marker for ${otherMarker}.`);
    if (!create) return directory;
    const marker = path.join(directory, '.jellyfin-transcode');
    let exists = false;
    try { exists = (await this.fileSystem.stat(marker)).isFile(); }
    catch (error) { if (!isAbsent(error)) throw error; }
    if (!exists) {
      const file = await this.fileSystem.open(marker, 'w+');
      await file.close();
    }
    return directory;
  }
}
