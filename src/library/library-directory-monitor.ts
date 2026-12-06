import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { identityPathStyle } from '../storage/uri.js';
import { nativeContainsSubPath, nativeDirectoryName, nativeSubpathParent } from './native-path.js';
import { matchesCoreResolutionIgnorePattern } from './resolution-ignore.js';
import { failureProperty } from '../core/operation-failure.js';
import type { StorageLease, StorageWatchOptions } from '../storage/contracts.js';
import type { DotIgnoreRule } from './dot-ignore-rule.js';

export interface MonitorItem {
  Id: string;
  Path: string | null;
  Name?: string | null;
  NativeType?: string | null;
  Type?: string | null;
}
export type MonitorEventItem = Omit<MonitorItem, 'Path'> & {
  Path?: string | null;
  ParentId?: string | null;
  OwnerId?: string | null;
};

export interface AffectedItem<Item extends MonitorItem> {
  item: Item;
  dispose(): unknown;
}

interface RefresherHost<Item extends MonitorItem> {
  resolveAffectedItem(path: string): AffectedItem<Item> | null | undefined | PromiseLike<AffectedItem<Item> | null | undefined>;
  changedExternally(item: Item): unknown;
}

type MonitorEvent = { Item: MonitorEventItem; Parent?: MonitorEventItem | null };
type MonitorEventName = 'ItemAdded' | 'ItemRemoved';
type MonitorEventListener = (event: MonitorEvent) => void;
export interface DirectoryMonitorHost<Item extends MonitorItem> extends RefresherHost<Item> {
  events?: {
    on(name: MonitorEventName, listener: MonitorEventListener): unknown;
    off(name: MonitorEventName, listener: MonitorEventListener): unknown;
  };
  getWatchPaths(): AsyncIterable<string | null> | Iterable<string | null> | PromiseLike<AsyncIterable<string | null> | Iterable<string | null>>;
  getWatchPath(item: MonitorEventItem): string | null | undefined | PromiseLike<string | null | undefined>;
  watchPath(path: string, options: StorageWatchOptions): StorageLease | null | undefined | PromiseLike<StorageLease | null | undefined>;
  getFileInfo(path: string): { isDirectory: boolean } | PromiseLike<{ isDirectory: boolean }>;
  invalidate(path: string): unknown;
}

type MonitorLogger = { error(error: unknown, detail: string): unknown };
type BackgroundOperation = () => unknown;
interface MonitorTimers {
  setTimeout(callback: () => unknown, delay: number): NodeJS.Timeout;
  clearTimeout(timer: NodeJS.Timeout | undefined): void;
}
interface MonitorOptions {
  logger?: MonitorLogger;
  timers?: MonitorTimers;
  configuration?: { LibraryMonitorDelay?: number | null };
  runBackground?(operation: BackgroundOperation): unknown;
}
interface RefresherOptions<Item extends MonitorItem> extends MonitorOptions {
  host: RefresherHost<Item>;
  onCompleted?(refresher: LibraryFileRefresher<Item>): unknown;
  onProcessing?(processing: Promise<unknown>): unknown;
}
interface DirectoryMonitorOptions<Item extends MonitorItem> extends MonitorOptions {
  host: DirectoryMonitorHost<Item>;
  ignoreRule: Pick<DotIgnoreRule, 'shouldIgnore'>;
  windows?: boolean;
}
interface PendingWatch {
  path: string;
  generation: number;
  active: boolean;
  watcher: StorageLease | null;
}
type ActiveWatch = PendingWatch & { watcher: StorageLease };

const typeOf = (item: MonitorEventItem | null | undefined) => String(item?.NativeType ?? item?.Type ?? '').split('.').at(-1);
const defaultTimers: MonitorTimers = { setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: timer => clearTimeout(timer) };
const identityWindows = (path: string, configured?: boolean) => configured ?? (identityPathStyle(path) === 'windows' ? true
  : path.startsWith('/') ? false : process.platform === 'win32');
const requiredPath = (value: unknown) => {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('A nonempty library path is required.');
  return value;
};
const logError = (logger: MonitorLogger, error: unknown, message: string) => {
  try { logger.error(error, message); } catch { /* Diagnostics cannot strand a directory watch owner. */ }
};

function scheduleDelay(timers: MonitorTimers, callback: () => unknown, delay: number) {
  // System.Threading.Timer accepts a larger finite interval than Node's
  // individual timers. Splitting that interval avoids Node's 1 ms overflow.
  let remaining = delay, timer: NodeJS.Timeout | undefined, cancelled = false;
  const arm = () => {
    const interval = Math.min(remaining, 2_147_483_647);
    remaining -= interval;
    timer = timers.setTimeout(() => {
      if (cancelled) return;
      if (remaining > 0) arm();
      else return callback();
    }, interval);
    timer?.unref?.();
  };
  arm();
  return { cancel() { cancelled = true; timers.clearTimeout(timer); } };
}

function samePath(left: string | null, right: string | null, windows: boolean) {
  if (!left?.trim() || !right?.trim()) return false;
  left = nativeSubpathParent(left, { windows });
  right = nativeSubpathParent(right, { windows });
  return windows ? ordinalIgnoreCaseKey(left) === ordinalIgnoreCaseKey(right) : left === right;
}

function watchPathKey(value: string, windows: boolean) {
  const spelling = windows ? value.replaceAll('/', '\\') : value;
  const parent = nativeSubpathParent(spelling, { windows });
  return windows ? ordinalIgnoreCaseKey(parent) : parent;
}

function containsWatchParent(paths: readonly string[], value: string, windows: boolean) {
  const path = watchPathKey(requiredPath(value), windows);
  return paths.some(value => {
    const parent = watchPathKey(value, windows);
    return path === parent || nativeContainsSubPath(path, parent, { windows });
  });
}

/** FileRefresher's affected-path batch. Database and storage access belong to
 * the host; all lookups precede the first refresh admission. */
export class LibraryFileRefresher<Item extends MonitorItem = MonitorItem> {
  #paths = new Set<string>();
  #timer?: ReturnType<typeof scheduleDelay>;
  #disposed = false;
  declare readonly options: RefresherOptions<Item>;
  declare readonly host: RefresherHost<Item>;
  declare readonly logger: MonitorLogger;
  declare readonly timers: MonitorTimers;
  declare readonly runBackground: NonNullable<MonitorOptions['runBackground']>;
  declare readonly onCompleted: NonNullable<RefresherOptions<Item>['onCompleted']>;
  declare readonly onProcessing: NonNullable<RefresherOptions<Item>['onProcessing']>;
  path: string;

  constructor(path: string, options: RefresherOptions<Item>) {
    const { host, logger = { error() {} }, timers = defaultTimers,
      onCompleted = () => {}, onProcessing = () => {}, runBackground = operation => operation() } = options;
    if (!host || typeof host.resolveAffectedItem !== 'function' || typeof host.changedExternally !== 'function') {
      throw new TypeError('A file refresher requires affected-item lookup and refresh admission.');
    }
    Object.assign(this, { options, host, logger, timers, onCompleted, onProcessing, runBackground });
    this.path = requiredPath(path);
    this.addPath(path);
  }

  get configuration() { const { configuration = {} } = this.options; return configuration; }

  addPath(path: string) { this.#paths.add(requiredPath(path)); this.restartTimer(); }

  restartTimer() {
    if (this.#disposed) return;
    const delay = (this.configuration.LibraryMonitorDelay ?? 60) * 1000;
    if (!Number.isFinite(delay) || delay < 0 || delay > 4_294_967_294) throw new RangeError('The library monitor delay is outside the supported timer range.');
    this.#timer?.cancel();
    this.#timer = scheduleDelay(this.timers, () => this.#fire(), delay);
  }

  resetPath(path: string, affectedFile: string | null) {
    this.path = requiredPath(path);
    this.#paths.add(path);
    if (affectedFile) this.#paths.add(affectedFile);
    this.restartTimer();
  }

  #fire() {
    if (this.#disposed) return;
    const paths = [...this.#paths];
    this.#clearTimer();
    this.onCompleted(this);
    const processing = Promise.resolve().then(() => this.runBackground(() => this.#process(paths)))
      .catch(error => logError(this.logger, error, 'Error processing directory changes.'));
    this.onProcessing(processing);
    return processing;
  }

  async #process(paths: readonly string[]) {
    const owners: AffectedItem<Item>[] = [], items = new Map<string, Item>();
    try {
      for (const path of paths) {
        try {
          const owner = await this.host.resolveAffectedItem(path);
          if (!owner) continue;
          owners.push(owner);
          const item = owner.item;
          const key = String(item.Id).replaceAll('-', '').toLowerCase();
          if (!items.has(key)) items.set(key, item);
        } catch (error) { logError(this.logger, error, `Error finding the item affected by changes to ${path}.`); }
      }
      for (const item of items.values()) {
        if (typeOf(item) === 'AggregateFolder') continue;
        try {
          const admission = this.host.changedExternally(item);
          if (admission && typeof failureProperty(admission, 'then') === 'function') await admission;
        }
        catch (error) { logError(this.logger, error, `Error refreshing ${item.Name ?? item.Path}.`); }
      }
    } finally {
      for (const owner of owners) {
        try { await owner.dispose(); }
        catch (error) { logError(this.logger, error, 'Error releasing an affected library item.'); }
      }
    }
  }

  #clearTimer() {
    this.#timer?.cancel();
    this.#timer = undefined;
  }

  dispose() { this.#disposed = true; this.#clearTimer(); }
}

/** Directory events follow the designated LibraryMonitor policy. The storage
 * plugin owns native watchers; this owner owns timers and event admission. */
export class LibraryDirectoryMonitor<Item extends MonitorItem = MonitorItem> {
  #disposed = false;
  #started = false;
  #generation = 0;
  #lifetime = new AbortController();
  #watchers = new Map<string, ActiveWatch>();
  #pending = new Map<string, PendingWatch>();
  #refreshers = new Set<LibraryFileRefresher<Item>>();
  #ignored = new Map<string, string>();
  #completionTimers = new Set<NodeJS.Timeout>();
  #operations = new Set<Promise<unknown>>();
  #closing?: Promise<void>;
  declare readonly options: DirectoryMonitorOptions<Item>;
  declare readonly host: DirectoryMonitorHost<Item>;
  declare readonly ignoreRule: DirectoryMonitorOptions<Item>['ignoreRule'];
  declare readonly logger: MonitorLogger;
  declare readonly timers: MonitorTimers;
  declare readonly windows?: boolean;
  declare readonly runBackground: NonNullable<MonitorOptions['runBackground']>;
  readonly capabilities;
  readonly onItemAdded: MonitorEventListener;
  readonly onItemRemoved: MonitorEventListener;

  constructor(options: DirectoryMonitorOptions<Item>) {
    const { host, ignoreRule, logger = { error() {} }, timers = defaultTimers,
      windows, runBackground = operation => operation() } = options;
    const methods = ['getWatchPaths', 'getWatchPath', 'watchPath', 'getFileInfo', 'invalidate', 'resolveAffectedItem', 'changedExternally'] as const;
    if (!host || methods.some(method => typeof host[method] !== 'function')) throw new TypeError('A complete library monitor host is required.');
    if (!ignoreRule || typeof ignoreRule.shouldIgnore !== 'function') throw new TypeError('Library monitoring requires the shared ignore rule.');
    Object.assign(this, { options, host, ignoreRule, logger, timers, windows, runBackground });
    this.capabilities = Object.freeze({ watchesLibraryDirectories: true });
    this.onItemAdded = event => {
      if (typeOf(event.Parent) !== 'AggregateFolder') return;
      const generation = this.#generation;
      this.#background(async () => {
        const path = await this.host.getWatchPath(event.Item);
        if (path && this.#started && generation === this.#generation && !this.#disposed) this.#startPath(path, generation);
      }, 'Error watching an added library directory.');
    };
    this.onItemRemoved = event => {
      if (typeOf(event.Parent) !== 'AggregateFolder') return;
      const generation = this.#generation;
      this.#background(() => generation === this.#generation ? this.#stopPath(event.Item.Path) : undefined,
        'Error stopping a removed library directory watcher.');
    };
  }

  get configuration() { const { configuration = {} } = this.options; return configuration; }

  #track<Result>(operation: Result): Promise<Awaited<Result>> {
    const promise = Promise.resolve(operation);
    this.#operations.add(promise);
    void promise.then(() => this.#operations.delete(promise), () => this.#operations.delete(promise));
    return promise;
  }

  #background(operation: BackgroundOperation, message: string) {
    return this.#track(Promise.resolve().then(() => this.runBackground(operation)).catch(error => logError(this.logger, error, message)));
  }

  start() { return this.#track(this.#start()); }

  async #start() {
    if (this.#disposed) return;
    const generation = this.#generation;
    if (!this.#started) {
      this.#started = true;
      this.host.events?.on('ItemAdded', this.onItemAdded);
      this.host.events?.on('ItemRemoved', this.onItemRemoved);
    }
    const paths: string[] = [];
    for await (const path of await this.host.getWatchPaths()) {
      if (this.#disposed || generation !== this.#generation) return;
      if (typeof path !== 'string' || !path) continue;
      if (!containsWatchParent(paths, path, identityWindows(path, this.windows))) paths.push(path);
    }
    for (const path of paths) this.#startPath(path, generation);
  }

  #startPath(path: string, generation: number) {
    const key = watchPathKey(requiredPath(path), identityWindows(path, this.windows));
    const pending = this.#pending.get(key);
    if (this.#watchers.has(key) || pending?.active && pending.generation === generation) return;
    const record: PendingWatch = { path, generation, watcher: null, active: true };
    this.#pending.set(key, record);
    this.#background(async () => {
      try {
        const current = () => record.active && !this.#disposed && this.#started && generation === this.#generation;
        if (!current()) return;
        const watcher = await this.host.watchPath(path, { signal: this.#lifetime.signal,
          onChange: event => {
            if (current()) this.#background(() => current() ? this.reportFileSystemChanged(event.path) : undefined,
              `Exception in directory change for ${event.path}.`);
          },
          onError: (error, state) => {
            if (!current()) return;
            if (typeof state?.terminal !== 'boolean') {
              error = new TypeError('A directory watch error must declare its subscription state.');
              state = { terminal: true };
            }
            logError(this.logger, error, `Error in directory watcher for ${path}.`);
            if (state.terminal) {
              record.active = false;
              if (record.watcher) this.#background(() => this.#stopPath(path, record), `Error closing directory watcher for ${path}.`);
            }
          }
        });
        if (!watcher) return;
        if (!current() || this.#watchers.has(key)) await watcher.close();
        else this.#watchers.set(key, Object.assign(record, { watcher }));
      } finally { if (this.#pending.get(key) === record) this.#pending.delete(key); }
    }, `Error watching path: ${path}.`);
  }

  async #stopPath(path: string | null | undefined, expected?: PendingWatch) {
    if (typeof path !== 'string' || !path) return;
    const key = watchPathKey(path, identityWindows(path, this.windows));
    if (expected && this.#watchers.get(key) !== expected) return;
    const pending = this.#pending.get(key);
    if (pending) pending.active = false;
    const record = this.#watchers.get(key);
    if (!record) return;
    record.active = false;
    this.#watchers.delete(key);
    await record.watcher.close();
  }

  reportFileSystemChangeBeginning(path: string) {
    requiredPath(path);
    if (this.#disposed) return;
    this.#ignored.set(watchPathKey(path, identityWindows(path, this.windows)), path);
  }

  reportFileSystemChangeComplete(path: string, refreshPath?: boolean) {
    requiredPath(path);
    if (this.#disposed) return;
    // Native completion is async-void. Callers must not wait forty-five seconds
    // for a save to return, and a later Begin does not renew this expiry.
    const timer = this.timers.setTimeout(() => {
      this.#completionTimers.delete(timer);
      this.#ignored.delete(watchPathKey(path, identityWindows(path, this.windows)));
      if (refreshPath && !this.#disposed) this.#background(() => this.reportFileSystemChanged(path), `Error in directory change for ${path}.`);
    }, 45_000);
    timer?.unref?.();
    this.#completionTimers.add(timer);
  }

  reportFileSystemChanged(path: string) { return this.#track(this.#reportFileSystemChanged(path)); }

  async #reportFileSystemChanged(path: string) {
    requiredPath(path);
    if (this.#disposed || matchesCoreResolutionIgnorePattern(path)) return;
    const generation = this.#generation;
    const info = await this.host.getFileInfo(path);
    if (await this.ignoreRule.shouldIgnore(path, { isDirectory: info.isDirectory })) return;
    await this.host.invalidate(path);
    if (this.#disposed || generation !== this.#generation) return;
    const windows = identityWindows(path, this.windows);
    for (const ignored of this.#ignored.values()) {
      if (samePath(ignored, path, windows) || nativeContainsSubPath(path, ignored, { windows })) return;
      const parent = nativeDirectoryName(ignored, { windows });
      if (parent && samePath(parent, path, windows)) return;
    }
    this.#createRefresher(path);
  }

  #createRefresher(path: string) {
    const windows = identityWindows(path, this.windows);
    const parent = nativeDirectoryName(path, { windows });
    for (const refresher of this.#refreshers) {
      if (samePath(path, refresher.path, windows)) { refresher.restartTimer(); return; }
      if (nativeContainsSubPath(path, refresher.path, { windows })) { refresher.addPath(path); return; }
      if (nativeContainsSubPath(refresher.path, path, { windows })) { refresher.resetPath(path, null); return; }
      if (parent != null && nativeDirectoryName(refresher.path, { windows }) === parent) {
        refresher.resetPath(parent, path); return;
      }
    }
    const options = this.options;
    const refresher = new LibraryFileRefresher(path, { host: this.host, get configuration() { return options.configuration; },
      logger: this.logger, timers: this.timers, runBackground: this.runBackground,
      onCompleted: owner => { owner.dispose(); this.#refreshers.delete(owner); },
      onProcessing: operation => this.#track(operation) });
    this.#refreshers.add(refresher);
  }

  async stop() {
    this.#generation++;
    this.#started = false;
    this.#lifetime.abort();
    this.#lifetime = new AbortController();
    this.host.events?.off('ItemAdded', this.onItemAdded);
    this.host.events?.off('ItemRemoved', this.onItemRemoved);
    for (const timer of this.#completionTimers) this.timers.clearTimeout(timer);
    this.#completionTimers.clear();
    this.#ignored.clear();
    for (const record of this.#pending.values()) record.active = false;
    for (const refresher of this.#refreshers) refresher.dispose();
    this.#refreshers.clear();
    const watchers = [...this.#watchers.values()];
    this.#watchers.clear();
    const results = await Promise.allSettled(watchers.map(record => {
      record.active = false;
      return Promise.resolve().then(() => record.watcher.close());
    }));
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Library directory watchers failed to stop.');
  }

  close() {
    if (this.#closing) return this.#closing;
    this.#disposed = true;
    this.#closing = (async () => {
      let failure;
      try { await this.stop(); } catch (error) { failure = error; }
      for (const timer of this.#completionTimers) this.timers.clearTimeout(timer);
      this.#completionTimers.clear();
      this.#ignored.clear();
      while (this.#operations.size) await Promise.allSettled([...this.#operations]);
      if (failure) throw failure;
    })();
    return this.#closing;
  }
}
