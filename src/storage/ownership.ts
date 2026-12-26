// Host-owned continuations retain only an already admitted adapter generation.
// Plugins implement the ordinary storage contract; the host supplies this lease.
export const storageOwnership = Symbol('storageOwnership');

interface AdapterLease<Adapter> {
  adapter: Adapter;
  close(): void | Promise<void>;
}

interface DirectoryLease<FileSystem> {
  fileSystem: FileSystem;
  close(): void | Promise<void>;
}

/** A directory consumer only needs the same operations on the retained view.
 * The owner may be a host filesystem or a projected plugin capability. */
export type DirectorySource<Files extends object> = Files & {
  retainDirectory?(root: string): DirectoryLease<Files>;
};

interface RetainDirectoryOptions {
  requiredCapabilities?: string[];
  preserveMountRoots?: boolean;
}

export function ownStorageAdapter<Adapter extends object, OwnedAdapter = Adapter>(
  adapter: Adapter & { [storageOwnership]?(): AdapterLease<OwnedAdapter> | null | undefined }
): AdapterLease<Adapter | OwnedAdapter> {
  return adapter[storageOwnership]?.() ?? { adapter, close() {} };
}

export function ownStorageDirectory<FileSystem extends object, OwnedFileSystem = FileSystem>(
  fileSystem: FileSystem & { retainDirectory?(root: string): DirectoryLease<OwnedFileSystem> | null | undefined },
  root: string
): DirectoryLease<FileSystem | OwnedFileSystem> {
  return fileSystem.retainDirectory?.(root) ?? { fileSystem, close() {} };
}

export function ownStorageDirectories<FileSystem extends object, OwnedFileSystem = FileSystem>(
  fileSystem: FileSystem & {
    retainDirectories?(roots: readonly string[], options?: RetainDirectoryOptions): DirectoryLease<OwnedFileSystem> | null | undefined;
  },
  roots: readonly string[],
  options?: RetainDirectoryOptions
): DirectoryLease<FileSystem | OwnedFileSystem> {
  return fileSystem.retainDirectories?.(roots, options) ?? { fileSystem, close() {} };
}
