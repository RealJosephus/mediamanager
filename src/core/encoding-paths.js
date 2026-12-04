import * as fs from 'node:fs/promises';
import path from 'node:path';

const absentCodes = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EINVAL', 'ENAMETOOLONG', 'ELOOP', 'EIO', 'ENODEV', 'ENXIO']);

async function* markerFiles(root, fileSystem, followDirectoryLinks) {
  const directories = [root];
  const visited = new Set();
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
        catch (error) { if (!absentCodes.has(error.code)) throw error; }
      }
      if (isDirectory) {
        if (followDirectoryLinks && typeof fileSystem.realpath === 'function') {
          let resolved;
          try { resolved = await fileSystem.realpath(filename); }
          catch (error) { if (absentCodes.has(error.code)) continue; throw error; }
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
  constructor({ applicationPaths, getEncodingOptions, fileSystem = fs }) {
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
    catch (error) { if (!absentCodes.has(error.code)) throw error; }
    if (!exists) {
      const file = await this.fileSystem.open(marker, 'w+');
      await file.close();
    }
    return directory;
  }
}
