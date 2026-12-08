import { watch } from 'node:fs';
import type { BigIntStats, Dir } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { StorageError, checkAbort } from '@mediamanager/plugin-sdk/storage/errors';
import { isWithin, joinPath, validateName } from '@mediamanager/plugin-sdk/storage/paths';
import type { StorageWatchEvent, StorageWatchOptions } from '@mediamanager/plugin-sdk/storage/contracts';

export type NativeName = string | Buffer | null;
type NativeCallback = (type: StorageWatchEvent['type'], name: NativeName) => void;

interface NativeWatcher {
  close(): void;
  on(event: 'error', listener: (error: unknown) => void): unknown;
}

interface LocalWatchOptions extends Partial<StorageWatchOptions> {
  resolve(path: string): string | PromiseLike<string>;
  failure(error: unknown): StorageError;
  watch?(path: string, options: { persistent: false; recursive: false }, callback: NativeCallback): NativeWatcher;
  windows?: boolean;
}

const directoryIdentity = (info: BigIntStats) => `${info.dev}:${info.ino}:${info.birthtimeNs}`;
const maxWatchDepth = 256;
const maxWatchers = 16384;
const missingCodes = new Set<unknown>(['ENOENT', 'ENOTDIR', 'not-found', 'not-directory']);
const deniedCodes = new Set<unknown>(['EACCES', 'EPERM', 'permission-denied']);
const errorCode = (error: unknown): unknown => {
  if (error == null) return undefined;
  const record: Readonly<Record<string, unknown>> = Object(error);
  return record.code;
};

// Use one non-recursive OS watcher per directory so recursive watching never
// follows a symlink or junction. Events are invalidations, not a file snapshot.
export async function watchDirectory(root: string, { signal, onChange, onError, resolve, failure,
  watch: nativeWatch = watch, windows = process.platform === 'win32' }: LocalWatchOptions): Promise<{ close(): Promise<void> }> {
  if (typeof onChange !== 'function' || typeof onError !== 'function') {
    throw new TypeError('Storage watching requires change and error callbacks.');
  }
  const watchers = new Map<string, { watcher: NativeWatcher; identity: string }>();
  const missing = (error: unknown) => missingCodes.has(errorCode(error));
  const denied = (error: unknown) => deniedCodes.has(errorCode(error));
  const callbackFailure = (error: unknown, filename: string, name: NativeName) => {
    const converted = failure(error), callbackName = name == null ? null : String(name);
    return new StorageError(converted.code,
      `${converted.message} (watchPath=${JSON.stringify(filename)}, callbackName=${JSON.stringify(callbackName)}).`,
      { ...converted.details, watchPath: filename, callbackName });
  };
  const relativeParts = (name: string) => {
    const value = windows ? name.replaceAll('\\', '/') : name;
    if (value.startsWith('/') || /^[A-Za-z]:/u.test(value)) {
      throw new StorageError('invalid-path', 'A watch callback must name a relative descendant.');
    }
    return value.split('/').map(validateName);
  };
  const sameNativePath = (left: string, right: string) => path.win32.toNamespacedPath(left).toLowerCase()
    === path.win32.toNamespacedPath(right).toLowerCase();
  const hasDirectoryIdentity = async (filename: string, identity: string | undefined) => {
    try {
      const info = await fs.lstat(await resolve(filename), { bigint: true });
      return info.isDirectory() && directoryIdentity(info) === identity;
    } catch (error) {
      if (missing(error) || denied(error)) return false;
      throw error;
    }
  };
  const rootDeleted = () => new StorageError('not-found', 'The watched storage directory was deleted.');
  let closed = false, tail = Promise.resolve(), rootIdentity: string | undefined;
  const assertRootIdentity = async () => {
    if (!await hasDirectoryIdentity(root, rootIdentity)) throw rootDeleted();
  };
  const report = (error: unknown, terminal: boolean) => {
    if (closed && !terminal) return;
    try { void Promise.resolve(onError(failure(error), Object.freeze({ terminal }))).catch(() => {}); }
    catch { /* A diagnostic callback cannot escape an OS watcher. */ }
  };
  const stop = () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener('abort', stop);
    for (const { watcher } of watchers.values()) watcher.close();
    watchers.clear();
  };
  const close = async () => { stop(); await tail; };
  const remove = (filename: string) => {
    for (const [name, { watcher }] of watchers) if (isWithin(name, filename)) {
      watchers.delete(name); watcher.close();
    }
  };
  const changed = (event: StorageWatchEvent) => {
    if (closed) return;
    try { void Promise.resolve(onChange(Object.freeze(event))).catch(error => report(error, false)); }
    catch (error) { report(error, false); }
  };
  const rejectSubtree = (filename: string, error: unknown) => {
    if (filename === root || (!denied(error) && errorCode(error) !== 'invalid-path')) return false;
    remove(filename);
    report(error, false);
    return true;
  };
  const enqueue = (operation: () => Promise<void>) => {
    tail = tail.then(async () => {
      if (closed) return;
      checkAbort(signal);
      await operation();
    }).catch(error => { if (!closed) { stop(); report(error, true); } });
  };
  const inspect = async (filename: string, depth: number, initial = false): Promise<boolean> => {
    try { await inspectDirectory(filename, initial, depth); return true; }
    catch (error) { if (rejectSubtree(filename, error)) return false; throw error; }
  };
  const checkWatchedDirectory = async (filename: string, identity: string, depth: number): Promise<boolean> => {
    await assertRootIdentity();
    if (filename === root || await hasDirectoryIdentity(filename, identity)) return true;
    // The parent still owns the path. Reconcile the replacement namespace,
    // but never attribute a descendant event on the old handle to it.
    if (watchers.get(filename)?.identity === identity) {
      remove(filename);
      if (!await inspect(filename, depth)) return false;
    }
    await assertRootIdentity();
    changed({ path: filename, type: 'rename' });
    return false;
  };
  const inspectDirectory = async (filename: string, initial: boolean, depth: number): Promise<void> => {
    checkAbort(signal);
    if (closed) return;
    let target: string, info: BigIntStats;
    try {
      target = await resolve(filename);
      checkAbort(signal);
      if (closed) return;
      info = await fs.lstat(target, { bigint: true });
    }
    catch (error) {
      if (initial || filename === root || !missing(error)) throw error;
      remove(filename); return;
    }
    checkAbort(signal);
    if (closed) return;
    if (info.isSymbolicLink()) {
      throw new StorageError('permission-denied', 'Local storage does not watch symbolic links or junctions.', { reason: 'link' });
    }
    if (!info.isDirectory()) {
      remove(filename);
      if (initial || filename === root) throw new StorageError('not-directory', 'A storage watch requires a directory.');
      return;
    }
    if (depth > maxWatchDepth) {
      throw new StorageError('permission-denied', 'Local storage watch exceeded maximum directory depth.');
    }
    const identity = directoryIdentity(info);
    if (initial) rootIdentity = identity;
    else if (filename === root && rootIdentity !== identity) throw rootDeleted();
    const existing = watchers.get(filename);
    if (existing && existing.identity !== identity) remove(filename);
    if (!watchers.has(filename)) {
      if (watchers.size >= maxWatchers) {
        throw new StorageError('unavailable', 'Local storage watch exceeded maximum watched directory count.');
      }
      let watcher: NativeWatcher;
      try { watcher = nativeWatch(target, { persistent: false, recursive: false }, (type, name) => enqueue(async () => {
        // Closed handles can already have events queued when their path is
        // replaced. They must not remove or reconcile the replacement owner.
        if (watchers.get(filename)?.watcher !== watcher) return;
        try {
          if (!await checkWatchedDirectory(filename, identity, depth)) return;
          if (name == null || name.length === 0) {
            if (await inspect(filename, depth) && await checkWatchedDirectory(filename, identity, depth)) changed({ path: filename, type });
            return;
          }
          const value = String(name);
          // Node 24's Windows libuv reports its absolute watched path when the
          // handle is DeletePending (deps/uv/src/win/fs-event.c). Interpret only
          // that already-owned identity; never resolve an absolute callback.
          if (windows && type === 'rename' && path.win32.isAbsolute(value) && sameNativePath(value, target)) {
            if (filename === root) throw rootDeleted();
            remove(filename); changed({ path: filename, type }); return;
          }
          let parts: string[];
          try { parts = relativeParts(value); }
          catch (error) {
            report(callbackFailure(error, filename, name), false);
            // Unknown native names are invalidations of the held directory,
            // never paths to normalize, follow, or resolve outside that owner.
            if (await inspect(filename, depth) && await checkWatchedDirectory(filename, identity, depth)) changed({ path: filename, type });
            return;
          }
          const child = joinPath(filename, parts.join('/'));
          // A descendant notification can arrive before an intermediate
          // directory's own event. Install that subtree before exposing it.
          if (parts.length > 1 && !await inspect(joinPath(filename, parts[0]), depth + 1)) return;
          // A change can restore access to a previously rejected directory.
          if (await inspect(child, depth + parts.length) && await checkWatchedDirectory(filename, identity, depth)) changed({ path: child, type });
        } catch (error) { throw callbackFailure(error, filename, name); }
      })); }
      catch (error) {
        if (initial || filename === root || !missing(error)) throw error;
        remove(filename); return;
      }
      watcher.on('error', error => enqueue(async () => {
        if (watchers.get(filename)?.watcher !== watcher) return;
        if (!await checkWatchedDirectory(filename, identity, depth)) return;
        if (rejectSubtree(filename, error)) return;
        throw error;
      }));
      watchers.set(filename, { watcher, identity });
    }
    // Open the watcher before walking: events during enumeration are queued and
    // reconciled once the initial tree is installed, including newly made dirs.
    let directory: Dir;
    try { directory = await fs.opendir(target); }
    catch (error) {
      if (initial || filename === root || !missing(error)) throw error;
      remove(filename); return;
    }
    if (closed || signal?.aborted) { await directory.close(); checkAbort(signal); return; }
    const subdirectories: string[] = [];
    try {
      for await (const entry of directory) {
        checkAbort(signal);
        if (closed) return;
        if (entry.isSymbolicLink()) {
          rejectSubtree(joinPath(filename, entry.name),
            new StorageError('permission-denied', 'Local storage does not watch symbolic links or junctions.', { reason: 'link' }));
          continue;
        }
        // Some file systems do not report the entry type. inspect() resolves the child and uses lstat before watching.
        if (entry.isDirectory() || !entry.isFile() && !entry.isSocket() && !entry.isFIFO()
          && !entry.isCharacterDevice() && !entry.isBlockDevice()) subdirectories.push(joinPath(filename, entry.name));
      }
    } finally {
      try { await directory.close(); } catch { /* Already closed by async iterator completion. */ }
    }
    for (const subdir of subdirectories) {
      checkAbort(signal);
      if (closed) return;
      await inspect(subdir, depth + 1);
    }
    // A directory can disappear or become a non-directory without an event on its own watcher.
    for (const name of [...watchers.keys()]) if (name !== filename && path.posix.dirname(name) === filename) {
      try {
        const childInfo = await fs.lstat(await resolve(name));
        if (!childInfo.isDirectory()) remove(name);
      }
      catch (error) { if (missing(error)) remove(name); else if (!rejectSubtree(name, error)) throw error; }
    }
  };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    checkAbort(signal);
    // Reserve the serial tail before OS events can enqueue reconciliation.
    tail = inspect(root, 0, true).then(assertRootIdentity);
    await tail;
    checkAbort(signal);
    return Object.freeze({ close });
  } catch (error) { stop(); await tail.catch(() => {}); throw error; }
}
