import type { StorageFileSystem } from '../storage/files.js';
import { operations } from './domain-capabilities.js';

const fileOperations = ['accessPath', 'stat', 'lstat', 'getSpace', 'realpath', 'readdir', 'readFile', 'openRead',
  'createReadStream', 'writeFile', 'mkdir', 'mkdtemp', 'unlink', 'rmdir', 'rm', 'rename', 'open'] as const;
export type PluginFileSystem = Pick<StorageFileSystem, typeof fileOperations[number]> & {
  copyFile(source: string, destination: string): Promise<void>;
  retainDirectory?(root: string): { readonly fileSystem: PluginFileSystem; close(): Promise<void> };
};
interface FileScope {
  controller: AbortController;
  directories: Set<() => Promise<void>>;
}

/** Unpinned calls follow the latest mount table. A multi-step spool owns an
 * exact backend until it closes, even across a concurrent configuration edit.
 * The retained view never exposes the underlying directory manager or VFS. */
export function fileAccess(service: PluginFileSystem, scope?: FileScope | null): PluginFileSystem {
  const api: PluginFileSystem = {
    ...operations(service, fileOperations),
    copyFile: (source, destination) => service.copyFile(source, destination),
  };
  if (scope !== null && typeof service.retainDirectory === 'function') {
    api.retainDirectory = (root: string) => {
      scope?.controller.signal.throwIfAborted();
      const owner = service.retainDirectory!(root);
      let closing: Promise<void> | undefined;
      const close = (): Promise<void> => closing ??= Promise.resolve().then(() => owner.close())
        .finally(() => scope?.directories.delete(close));
      scope?.directories.add(close);
      return Object.freeze({ fileSystem: fileAccess(owner.fileSystem, scope), close });
    };
  }
  return Object.freeze(api);
}
