import { NAME_TYPES, idKey } from '../library/records.js';
import { emptyGuid, guidN } from './user-data.js';
import { notificationItemType } from './notification-contracts.js';
import type {
  CancelNotification, NotificationErrorHandler, NotificationEventSource, NotificationItem,
  RunNotification, ScheduleNotification
} from './notification-contracts.js';

export const libraryChangedDefaultDelayMs = 30000;
export const libraryChangedMaxBatchSize = 2000;

interface LibraryChangedItem extends NotificationItem {
  Path?: string | null;
  SourceType?: unknown;
}

interface LibraryChangeEvent<Item> {
  Item?: Item | null;
  Parent?: Item | null;
}

export interface LibraryChanges<Item> {
  itemsAdded: Item[];
  itemsUpdated: Item[];
  itemsRemoved: Item[];
  foldersAddedTo: Item[];
  foldersRemovedFrom: Item[];
}

export interface LibraryUpdateInfo {
  ItemsAdded: string[];
  ItemsUpdated: string[];
  ItemsRemoved: string[];
  FoldersAddedTo: string[];
  FoldersRemovedFrom: string[];
  CollectionFolders: string[];
}

type LibraryEvents<Item> = NotificationEventSource<'ItemAdded' | 'ItemUpdated' | 'ItemRemoved',
  LibraryChangeEvent<Item> | null | undefined>;

interface LibraryChangeSessionAccess {
  getPrimaryUserIds(): readonly string[];
  sendMessageToUserSessions(userIds: readonly string[], type: 'LibraryChanged', info: LibraryUpdateInfo): void | PromiseLike<void>;
}

interface LibraryChangeUserAccess<User> {
  getUser(id: string): User | null | undefined | PromiseLike<User | null | undefined>;
}

interface LibraryChangeLibraryAccess<Item, User> {
  getLibraryUpdateInfo(changes: LibraryChanges<Item>, options: { user: User }): LibraryUpdateInfo | PromiseLike<LibraryUpdateInfo>;
}

interface LibraryChangeOptions<Item, User> {
  events: LibraryEvents<Item>;
  sessions: LibraryChangeSessionAccess;
  users: LibraryChangeUserAccess<User>;
  library: LibraryChangeLibraryAccess<Item, User>;
  configuration?: { LibraryUpdateDuration?: number | string | null };
  onError?: NotificationErrorHandler;
  runBackground?: RunNotification;
  delayMs?: number;
  maxBatchSize?: number;
  schedule?: ScheduleNotification;
  cancel?: CancelNotification;
}

const librarySource = (value: unknown) => value == null || value === 0 || value === 'Library';
const hasId = (value: string | null | undefined): value is string => value != null && guidN(value) !== emptyGuid;
const itemByNameTypes = new Set([...NAME_TYPES, 'Year']);

export function isLibraryChangedItem<Item extends LibraryChangedItem>(item: Item | null | undefined): item is Item & { Id: string } {
  if (!item || !hasId(item.Id)) return false;
  if (!item.IsFolder && !item.Path) return false;
  const type = notificationItemType(item);
  if (itemByNameTypes.has(type) && type !== 'MusicArtist') return false;
  return librarySource(item.SourceType);
}

function isEmpty(info: LibraryUpdateInfo) {
  return !info.ItemsAdded.length && !info.ItemsUpdated.length && !info.ItemsRemoved.length
    && !info.FoldersAddedTo.length && !info.FoldersRemovedFrom.length && !info.CollectionFolders.length;
}

export class LibraryChangedNotifier<Item extends LibraryChangedItem, User extends object> {
  #itemsAdded = new Map<string, Item>();
  #itemsUpdated = new Map<string, Item>();
  #itemsRemoved = new Map<string, Item>();
  #foldersAddedTo = new Map<string, Item>();
  #foldersRemovedFrom = new Map<string, Item>();
  #timer: NodeJS.Timeout | null | undefined = null;
  #active = new Set<Promise<void>>();
  #started = false;
  #closed = false;

  options: LibraryChangeOptions<Item, User>;
  events: LibraryEvents<Item>;
  sessions: LibraryChangeSessionAccess;
  users: LibraryChangeUserAccess<User>;
  library: LibraryChangeLibraryAccess<Item, User>;
  onError: NotificationErrorHandler;
  runBackground: RunNotification;
  delayMs: number | undefined;
  maxBatchSize: number;
  schedule: ScheduleNotification;
  cancel: CancelNotification;

  constructor(options: LibraryChangeOptions<Item, User>) {
    const { events, sessions, users, library, configuration = {}, onError = () => {},
      runBackground = operation => operation(),
      delayMs,
      maxBatchSize = libraryChangedMaxBatchSize,
      schedule = (callback, delay) => setTimeout(callback, delay), cancel = timer => clearTimeout(timer) } = options;
    if (!events || !sessions || !users || !library) throw new TypeError('Library events, sessions, users and library services are required.');
    const initialDelay = delayMs ?? Number(configuration.LibraryUpdateDuration ?? libraryChangedDefaultDelayMs / 1000) * 1000;
    if (!Number.isFinite(initialDelay) || initialDelay < 0) throw new RangeError('The library change delay must be non-negative.');
    if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1) throw new RangeError('The library change batch size must be a positive integer.');
    this.options = options;
    this.events = events;
    this.sessions = sessions;
    this.users = users;
    this.library = library;
    this.onError = onError;
    this.runBackground = runBackground;
    this.delayMs = delayMs;
    this.maxBatchSize = maxBatchSize;
    this.schedule = schedule;
    this.cancel = cancel;
  }

  get configuration() { const { configuration = {} } = this.options; return configuration; }

  start() {
    if (this.#started || this.#closed) return;
    this.#started = true;
    this.events.on('ItemAdded', this.#onItemAdded);
    this.events.on('ItemUpdated', this.#onItemUpdated);
    this.events.on('ItemRemoved', this.#onItemRemoved);
  }

  #schedule() {
    const configured = Number(this.configuration.LibraryUpdateDuration ?? libraryChangedDefaultDelayMs / 1000) * 1000;
    const delay = this.delayMs ?? (Number.isFinite(configured) && configured >= 0 ? Math.min(configured, 2_147_483_647) : libraryChangedDefaultDelayMs);
    this.#timer = this.schedule(this.#onTimer, delay);
    this.#timer?.unref?.();
  }

  #onItemAdded = (event: LibraryChangeEvent<Item> | null | undefined) => this.#onChange(event, this.#itemsAdded, this.#foldersAddedTo);
  #onItemUpdated = (event: LibraryChangeEvent<Item> | null | undefined) => this.#onChange(event, this.#itemsUpdated);
  #onItemRemoved = (event: LibraryChangeEvent<Item> | null | undefined) => this.#onChange(event, this.#itemsRemoved, this.#foldersRemovedFrom);

  #onChange(event: LibraryChangeEvent<Item> | null | undefined, items: Map<string, Item>, folders?: Map<string, Item>) {
    if (this.#closed || !isLibraryChangedItem(event?.Item)) return;
    if (this.#timer == null) this.#schedule();
    if (folders && event.Parent?.IsFolder && hasId(event.Parent.Id)) folders.set(idKey(event.Parent.Id), event.Parent);
    items.set(idKey(event.Item.Id), event.Item);
    if (this.#itemsAdded.size + this.#itemsUpdated.size + this.#itemsRemoved.size >= this.maxBatchSize) {
      if (this.#timer != null) this.cancel(this.#timer);
      this.#timer = null;
      this.#rotate();
    }
  }

  #onTimer = () => {
    this.#timer = null;
    return this.#rotate();
  };

  #rotate() {
    const addedKeys = new Set(this.#itemsAdded.keys());
    const changes = {
      itemsAdded: [...this.#itemsAdded.values()],
      itemsUpdated: [...this.#itemsUpdated].filter(([key]) => !addedKeys.has(key)).map(([, item]) => item),
      itemsRemoved: [...this.#itemsRemoved.values()],
      foldersAddedTo: [...this.#foldersAddedTo.values()],
      foldersRemovedFrom: [...this.#foldersRemovedFrom.values()]
    };
    this.#itemsAdded = new Map();
    this.#itemsUpdated = new Map();
    this.#itemsRemoved = new Map();
    this.#foldersAddedTo = new Map();
    this.#foldersRemovedFrom = new Map();
    if (!Object.values(changes).some(values => values.length)) return Promise.resolve();
    const task = (async () => this.runBackground(() => this.#send(changes)))().catch(error => this.#report(error));
    this.#active.add(task);
    task.finally(() => this.#active.delete(task));
    return task;
  }

  #report(error: unknown) {
    try { this.onError(error); } catch { /* Error reporting must not reject the notifier lifetime. */ }
  }

  async #send(changes: LibraryChanges<Item>) {
    for (const userId of this.sessions.getPrimaryUserIds()) {
      let user;
      try {
        user = await this.users.getUser(userId);
      } catch (error) {
        this.#report(error);
        return;
      }
      if (!user) {
        this.#report(new TypeError(`Library change user ${userId} was not found.`));
        continue;
      }
      let info;
      try {
        info = await this.library.getLibraryUpdateInfo(changes, { user });
      } catch (error) {
        this.#report(error);
        return;
      }
      if (isEmpty(info)) continue;
      try { await this.sessions.sendMessageToUserSessions([userId], 'LibraryChanged', info); }
      catch (error) { this.#report(error); }
    }
  }

  async drain() { while (this.#active.size) await Promise.all(this.#active); }

  async close() {
    if (this.#closed) { await this.drain(); return; }
    this.#closed = true;
    if (this.#started) {
      this.events.off('ItemAdded', this.#onItemAdded);
      this.events.off('ItemUpdated', this.#onItemUpdated);
      this.events.off('ItemRemoved', this.#onItemRemoved);
    }
    this.#started = false;
    if (this.#timer != null) this.cancel(this.#timer);
    this.#timer = null;
    this.#itemsAdded.clear();
    this.#itemsUpdated.clear();
    this.#itemsRemoved.clear();
    this.#foldersAddedTo.clear();
    this.#foldersRemovedFrom.clear();
    await this.drain();
  }
}
