import { idKey, repositoryTopParentId, sameId } from '../library/records.js';
import { notificationItemType } from './notification-contracts.js';
import type {
  NotificationErrorHandler, NotificationItem, RunNotification
} from './notification-contracts.js';

export const refreshProgressThrottleMs = 1000;

interface RefreshItem extends NotificationItem {
  IsRoot?: boolean;
  IsTopParent?: boolean;
  CollectionType?: unknown;
  TopParentId?: string | null;
  Parent?: NotificationItem | null;
  ParentType?: unknown;
}

interface CollectionFolder extends NotificationItem {
  PhysicalFolderIds?: readonly string[] | null;
}

type RefreshEvent<Item> = { Item?: Item | null } | null | undefined;
type RefreshProgressEvent<Item> = { Item: Item; Progress: number };
type ActiveProgress = ReadonlyMap<string, number>;

type RefreshStateListener<Item> = (data: RefreshEvent<Item>) => void;
type RefreshProgressListener<Item> = (data: RefreshProgressEvent<Item>) => void;
interface RefreshSource<Item> {
  on(event: 'RefreshStarted' | 'RefreshCompleted', listener: RefreshStateListener<Item>): unknown;
  on(event: 'RefreshProgress', listener: RefreshProgressListener<Item>): unknown;
  off(event: 'RefreshStarted' | 'RefreshCompleted', listener: RefreshStateListener<Item>): unknown;
  off(event: 'RefreshProgress', listener: RefreshProgressListener<Item>): unknown;
  snapshot?(): ActiveProgress | null | undefined;
}

export interface RefreshProgressMessage {
  ItemId: string;
  Progress: string;
}

interface RefreshSessionAccess {
  sendMessageToAdminSessions(type: 'RefreshProgress', data: RefreshProgressMessage): void | PromiseLike<void>;
}

interface RefreshLibraryAccess<Item> {
  getCollectionFolders(item: Item): readonly CollectionFolder[] | PromiseLike<readonly CollectionFolder[]>;
}

interface RefreshProgressOptions<Item> {
  refreshes: RefreshSource<Item>;
  sessions: RefreshSessionAccess;
  library: RefreshLibraryAccess<Item>;
  onError?: NotificationErrorHandler;
  runBackground?: RunNotification;
  clock?: () => number | Date;
  throttleMs?: number;
}

const excludedTypes = new Set(['AggregateFolder', 'UserRootFolder', 'UserView', 'Channel']);

export function isRefreshProgressItem<Item extends RefreshItem>(item: Item | null | undefined): item is Item {
  const type = notificationItemType(item);
  if (!item?.IsFolder || item.IsRoot || excludedTypes.has(type)) return false;
  if (typeof item.IsTopParent === 'boolean') return item.IsTopParent;
  if (type === 'BasePluginFolder' || String(item.CollectionType ?? '').toLowerCase() === 'livetv') return true;
  if (sameId(item.Id, repositoryTopParentId(item))) return true;
  return notificationItemType(item.Parent) === 'AggregateFolder'
    || notificationItemType({ Type: item.ParentType }) === 'AggregateFolder';
}

function invariantDouble(value: number) {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return 'Infinity';
  if (value === -Infinity) return '-Infinity';
  if (Object.is(value, -0)) return '-0';
  const [coefficient, exponentText] = value.toExponential().split('e');
  const exponent = Number(exponentText);
  if (exponent >= -4 && exponent < 17) return String(value);
  return `${coefficient}E${exponent < 0 ? '-' : '+'}${String(Math.abs(exponent)).padStart(2, '0')}`;
}

function folderProgress(folder: CollectionFolder, active: ActiveProgress) {
  const ids = notificationItemType(folder) === 'CollectionFolder'
    ? folder.PhysicalFolderIds ?? []
    : [folder.Id];
  const values = ids.map(id => active.get(idKey(id))).filter(value => value !== undefined);
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

export class RefreshProgressNotifier<Item extends RefreshItem> {
  #last = new Map<string, number>();
  #active = new Set<Promise<void>>();
  #started = false;
  #closed = false;

  refreshes: RefreshSource<Item>;
  sessions: RefreshSessionAccess;
  library: RefreshLibraryAccess<Item>;
  onError: NotificationErrorHandler;
  runBackground: RunNotification;
  clock: () => number | Date;
  throttleMs: number;

  constructor({ refreshes, sessions, library, onError = () => {}, runBackground = operation => operation(),
    clock = () => Date.now(), throttleMs = refreshProgressThrottleMs }: RefreshProgressOptions<Item>) {
    if (!refreshes || !sessions?.sendMessageToAdminSessions || !library?.getCollectionFolders) {
      throw new TypeError('Provider refresh, session and library services are required.');
    }
    if (!Number.isFinite(throttleMs) || throttleMs < 0) throw new RangeError('The refresh progress throttle must be non-negative.');
    this.refreshes = refreshes;
    this.sessions = sessions;
    this.library = library;
    this.onError = onError;
    this.runBackground = runBackground;
    this.clock = clock;
    this.throttleMs = throttleMs;
  }

  start() {
    if (this.#started || this.#closed) return;
    this.#started = true;
    this.refreshes.on('RefreshStarted', this.#onStarted);
    this.refreshes.on('RefreshProgress', this.#onProgress);
    this.refreshes.on('RefreshCompleted', this.#onCompleted);
  }

  #report(error: unknown) {
    try { this.onError(error); } catch { /* Error reporting must not reject the notifier lifetime. */ }
  }

  #queue(item: Item, progress: number, active: ActiveProgress) {
    const task = (async () => this.runBackground(() => this.#send(item, progress, active)))().catch(error => this.#report(error));
    this.#active.add(task);
    task.finally(() => this.#active.delete(task));
  }

  #notify(item: Item | null | undefined, progress: number) {
    if (this.#closed || !isRefreshProgressItem(item)) return;
    const key = idKey(item.Id);
    const nowValue = this.clock();
    const now = nowValue instanceof Date ? nowValue.getTime() : Number(nowValue);
    const last = this.#last.get(key);
    if (last !== undefined && progress > 0 && progress < 100 && now - last < this.throttleMs) return;
    if (this.#last.size >= 4096) {
      for (const [entryKey, timestamp] of this.#last) {
        if (now - timestamp >= this.throttleMs) this.#last.delete(entryKey);
      }
      if (this.#last.size >= 4096) {
        const oldest = this.#last.keys().next();
        if (!oldest.done) this.#last.delete(oldest.value);
      }
    }
    this.#last.set(key, now);
    this.#queue(item, progress, this.refreshes.snapshot?.() ?? new Map());
  }

  #onStarted = (event: RefreshEvent<Item>) => this.#notify(event?.Item, 0);
  #onProgress = (event: RefreshProgressEvent<Item>) => this.#notify(event?.Item, event?.Progress);
  #onCompleted = (event: RefreshEvent<Item>) => {
    this.#notify(event?.Item, 100);
    if (event?.Item?.Id != null) this.#last.delete(idKey(event.Item.Id));
  };

  async #sendMessage(data: RefreshProgressMessage) {
    try { await this.sessions.sendMessageToAdminSessions('RefreshProgress', data); }
    catch (error) { this.#report(error); }
  }

  async #send(item: Item, progress: number, active: ActiveProgress) {
    const itemSend = this.#sendMessage({ ItemId: idKey(item.Id), Progress: invariantDouble(progress) });
    let folderLookup;
    try { folderLookup = Promise.resolve(this.library.getCollectionFolders(item)); }
    catch (error) { this.#report(error); await itemSend; return; }
    const collectionSends = (async () => {
      let folders;
      try { folders = await folderLookup; }
      catch (error) { this.#report(error); return; }
      await Promise.all(folders.map(folder => this.#sendMessage({
        ItemId: idKey(folder.Id),
        Progress: invariantDouble(folderProgress(folder, active))
      })));
    })();
    await Promise.all([itemSend, collectionSends]);
  }

  async drain() { while (this.#active.size) await Promise.allSettled(this.#active); }

  async close() {
    if (this.#closed) { await this.drain(); return; }
    this.#closed = true;
    if (this.#started) {
      this.refreshes.off('RefreshStarted', this.#onStarted);
      this.refreshes.off('RefreshProgress', this.#onProgress);
      this.refreshes.off('RefreshCompleted', this.#onCompleted);
    }
    this.#started = false;
    await this.drain();
    this.#last.clear();
  }
}
