import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { clrTrim } from '../metadata/whitespace.js';
import { identityPathStyle } from '../storage/uri.js';

function nonempty(value: string | null | undefined): value is string { return value != null && clrTrim(value) !== ''; }
function joinIdentityChild(directory: string, name: string) {
  const style = identityPathStyle(directory);
  if (style === 'windows') return path.win32.join(directory, name);
  if (style === 'uri') return directory.replace(/\/+$/u, '') + '/' + name;
  return path.posix.join(directory, name);
}
const absentCodes = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EINVAL', 'ENAMETOOLONG', 'EIO']);
const cacheTag = 'Signature: 8a477f597d28d172789f06886806bc55\n'
  + '# This file is a cache directory tag created by Jellyfin.\n'
  + '# For information about cache directory tags, see:\n'
  + '#\thttps://bford.info/cachedir/\n';

interface ApplicationPaths {
  defaultMetadataPath: string;
  programDataPath: string;
  cachePath?: string | null;
  metadataPath?: string | null;
}

interface ConfiguredPaths {
  MetadataPath?: string | null;
  CachePath?: string | null;
}

interface PathValidationFileSystem {
  stat(filename: string): Promise<{ isDirectory(): boolean }>;
  writeFile(filename: string, content: string): Promise<unknown>;
  unlink(filename: string): Promise<unknown>;
}

interface MetadataFileSystem extends PathValidationFileSystem {
  mkdir(filename: string, options: { recursive: true }): Promise<unknown>;
}

type CacheFileSystem = Pick<typeof fs, 'stat' | 'writeFile' | 'unlink' | 'mkdir' | 'opendir'> & {
  open(filename: string, mode: 'w+'): Promise<{ close(): Promise<unknown> }>;
};

interface ServerConfigurationPathsOptions {
  applicationPaths: ApplicationPaths;
  metadataFileSystem?: Partial<MetadataFileSystem> | null;
  fileSystem?: CacheFileSystem;
}

function isAbsent(error: unknown) {
  return ((typeof error === 'object' && error !== null) || typeof error === 'function')
    && 'code' in error && typeof error.code === 'string' && absentCodes.has(error.code);
}

function requireMetadataOperation<K extends keyof MetadataFileSystem>(
  fileSystem: ServerConfigurationPathsOptions['metadataFileSystem'], operation: K
): asserts fileSystem is Partial<MetadataFileSystem> & Pick<MetadataFileSystem, K> {
  if (typeof fileSystem?.[operation] !== 'function') {
    throw Object.assign(new Error(`Metadata storage does not support ${operation}.`), { code: 'ENOTSUP', status: 501 });
  }
}

async function exists<T>(fileSystem: { stat(filename: string): Promise<T> }, filename: string, matches: (info: T) => boolean) {
  try {
    const info = await fileSystem.stat(filename);
    return { exists: matches(info) };
  } catch (error) {
    if (!isAbsent(error)) throw error;
    return { exists: false, error };
  }
}

export class ServerConfigurationPaths {
  declare applicationPaths: ApplicationPaths;
  declare metadataFileSystem: ServerConfigurationPathsOptions['metadataFileSystem'];
  declare fileSystem: CacheFileSystem;

  constructor({ applicationPaths, metadataFileSystem, fileSystem = fs }: ServerConfigurationPathsOptions) {
    Object.assign(this, { applicationPaths, metadataFileSystem, fileSystem });
  }

  async #validate(currentPath: string | null | undefined, nextPath: string | null | undefined, fileSystem: PathValidationFileSystem) {
    if (!nonempty(nextPath) || (currentPath ?? '') === nextPath) return;
    const directory = await exists(fileSystem, nextPath, info => info.isDirectory());
    if (!directory.exists) throw Object.assign(new Error(`${nextPath} does not exist.`, directory.error ? { cause: directory.error } : undefined), { code: 'ENOENT', status: 404 });
    const probe = joinIdentityChild(nextPath, randomUUID());
    await fileSystem.writeFile(probe, '');
    await fileSystem.unlink(probe);
  }

  async validateMetadata(current: ConfiguredPaths, next: ConfiguredPaths) {
    if (!nonempty(next.MetadataPath) || (current.MetadataPath ?? '') === next.MetadataPath) return;
    const fileSystem = this.metadataFileSystem;
    requireMetadataOperation(fileSystem, 'stat');
    requireMetadataOperation(fileSystem, 'writeFile');
    requireMetadataOperation(fileSystem, 'unlink');
    await this.#validate(current.MetadataPath, next.MetadataPath, fileSystem);
  }

  validateCache(current: ConfiguredPaths, next: ConfiguredPaths) { return this.#validate(current.CachePath, next.CachePath, this.fileSystem); }

  async updateMetadata(configuration: ConfiguredPaths) {
    this.applicationPaths.metadataPath = nonempty(configuration.MetadataPath) ? configuration.MetadataPath : this.applicationPaths.defaultMetadataPath;
    const fileSystem = this.metadataFileSystem;
    requireMetadataOperation(fileSystem, 'mkdir');
    await fileSystem.mkdir(this.applicationPaths.metadataPath, { recursive: true });
  }

  async updateCache(configuration: ConfiguredPaths) {
    const paths = this.applicationPaths;
    paths.cachePath = nonempty(configuration.CachePath) ? configuration.CachePath
      : nonempty(paths.cachePath) ? paths.cachePath : path.join(paths.programDataPath, 'cache');
    await this.fileSystem.mkdir(paths.cachePath, { recursive: true });
    let otherMarker;
    try {
      for await (const entry of await this.fileSystem.opendir(paths.cachePath)) {
        const name = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
        if (!name.startsWith('.jellyfin-') || entry.isDirectory()) continue;
        if (entry.isSymbolicLink()) {
          try { if ((await this.fileSystem.stat(path.join(paths.cachePath, entry.name))).isDirectory()) continue; }
          catch (error) { if (!isAbsent(error)) throw error; }
        }
        if (entry.name.toLowerCase() !== '.jellyfin-cache') { otherMarker = path.join(paths.cachePath, entry.name); break; }
      }
    } catch { otherMarker = undefined; /* Marker enumeration failures are ignored by the native path contract. */ }
    if (otherMarker !== undefined) throw new Error(`Expected to find only .jellyfin-cache but found marker for ${otherMarker}.`);
    const marker = path.join(paths.cachePath, '.jellyfin-cache');
    if (!(await exists(this.fileSystem, marker, info => info.isFile())).exists) {
      const file = await this.fileSystem.open(marker, 'w+');
      await file.close();
    }
    const filename = path.join(paths.cachePath, 'CACHEDIR.TAG');
    if (!(await exists(this.fileSystem, filename, info => info.isFile())).exists) await this.fileSystem.writeFile(filename, cacheTag);
  }
}
