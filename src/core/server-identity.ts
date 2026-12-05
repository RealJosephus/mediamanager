import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { renameExclusive } from '../../packages/plugin-sdk/storage/rename-exclusive.js';
import { nativeGuid } from '../users/native.js';
import { decodeNativeText } from './native-text.js';

interface IdentityFileSystem {
  readFile(filename: string): Promise<Uint8Array>;
  mkdir(directory: string, options: { recursive: true }): Promise<unknown>;
  writeFile(filename: string, value: Uint8Array, options: { flag: 'wx' | 'w'; atomic?: true }): Promise<unknown>;
  rename?(source: string, target: string): Promise<unknown>;
  rm?(filename: string, options: { force: true }): Promise<unknown>;
}

interface ServerIdentityOptions {
  dataPath: string;
  fileSystem?: IdentityFileSystem;
  onError?(error: unknown): void;
}

function hasCode(error: unknown, code: string) {
  return ((typeof error === 'object' && error !== null) || typeof error === 'function')
    && 'code' in error && error.code === code;
}

function canRename(fileSystem: IdentityFileSystem): fileSystem is IdentityFileSystem & Required<Pick<IdentityFileSystem, 'rename'>> {
  return typeof fileSystem.rename === 'function';
}

export function isServerIdentity(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try { nativeGuid(value); return true; } catch { return false; }
}

export function decodeServerIdentity(bytes: Uint8Array) {
  const value = decodeNativeText(bytes);
  if (!isServerIdentity(value)) throw new Error('The instance server identity is invalid.');
  return value;
}

export async function readServerIdentity(dataPath: string, { fileSystem = fs }: { fileSystem?: Pick<IdentityFileSystem, 'readFile'> } = {}) {
  const filename = path.join(dataPath, 'device.txt');
  return decodeServerIdentity(await fileSystem.readFile(filename));
}

export class ServerIdentity {
  #value: Promise<string> | undefined;
  declare filename: string;
  declare fileSystem: IdentityFileSystem;
  declare onError: (error: unknown) => void;

  constructor({ dataPath, fileSystem = fs, onError = () => {} }: ServerIdentityOptions) {
    if (!path.isAbsolute(dataPath)) throw new TypeError('Server identity requires an absolute instance data path.');
    this.filename = path.join(dataPath, 'device.txt'); this.fileSystem = fileSystem; this.onError = onError;
  }
  getValue() {
    if (!this.#value) {
      const pending = this.#load();
      this.#value = pending;
      void pending.catch(() => { if (this.#value === pending) this.#value = undefined; });
    }
    return this.#value;
  }
  async #load() {
    const { fileSystem, filename } = this;
    let bytes: Uint8Array | undefined;
    try { bytes = await fileSystem.readFile(filename); }
    catch (error) {
      if (!hasCode(error, 'ENOENT')) {
        this.onError(error);
        return randomUUID().replaceAll('-', '');
      }
    }
    if (bytes !== undefined) {
      try { return decodeServerIdentity(bytes); }
      catch (error) { this.onError(error); }
    }
    const value = randomUUID().replaceAll('-', '');
    const payload = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(value)]);
    try {
      await fileSystem.mkdir(path.dirname(filename), { recursive: true });
      const newLocalFile = bytes === undefined && fileSystem === fs;
      const replaceLocalFile = bytes !== undefined && canRename(fileSystem);
      if (newLocalFile || replaceLocalFile) {
        const temporary = path.join(path.dirname(filename), `.device-${randomUUID()}.tmp`);
        try {
          await fileSystem.writeFile(temporary, payload, { flag: 'wx' });
          if (newLocalFile) await renameExclusive(temporary, filename);
          else if (replaceLocalFile) await fileSystem.rename(temporary, filename);
        } catch (writeError) {
          try { await fileSystem.rm?.(temporary, { force: true }); } catch {}
          throw writeError;
        }
      } else {
        await fileSystem.writeFile(filename, payload, bytes === undefined ? { flag: 'wx', atomic: true } : { flag: 'w' });
      }
    } catch (error) {
      if (bytes === undefined && hasCode(error, 'EEXIST')) return readServerIdentity(path.dirname(filename), { fileSystem });
      this.onError(error);
    }
    return value;
  }
}
