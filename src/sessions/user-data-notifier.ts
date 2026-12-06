import { emptyGuid, guidN } from './user-data.js';
import { isNotFound } from './user-data-contracts.js';
import type { UserDataItemIdentity, UserDataReference } from './user-data-contracts.js';
import type {
  CancelNotification, NotificationErrorHandler, NotificationEventSource, RunNotification, ScheduleNotification
} from './notification-contracts.js';

export const userDataChangeDelayMs = 500;
export const userDataChangeMaxBatchSize = 2000;

interface UserDataSavedEvent<Item extends UserDataItemIdentity> {
  SaveReason?: string | null;
  UserId?: string | null;
  Item?: Item | null;
  ChangeReferences?: readonly UserDataReference<Item>[] | null;
}

type ChangeReferences<Item extends UserDataItemIdentity> = Map<string, UserDataReference<Item>>;
type Changes<Item extends UserDataItemIdentity> = Map<string, ChangeReferences<Item>>;
export type UserDataId = { ItemId?: string | null };

interface UserDataChangeAccess<Item extends UserDataItemIdentity, Data> extends
  NotificationEventSource<'UserDataSaved', UserDataSavedEvent<Item> | null | undefined> {
  get(userId: string, itemId: string): Data | null | undefined | PromiseLike<Data | null | undefined>;
  getMany?(userId: string, references: Iterable<UserDataReference<Item>>): readonly Data[] | PromiseLike<readonly Data[]>;
  getChangeReferences?(item: Item): readonly UserDataReference<Item>[] | null | undefined;
}

interface UserDataChangeSessionAccess<Data> {
  sendMessageToUserSessions(userIds: readonly string[], type: 'UserDataChanged',
    payload: () => Promise<{ UserId: string; UserDataList: readonly Data[] }>): void | PromiseLike<void>;
}

interface UserDataChangeOptions<Item extends UserDataItemIdentity, Data> {
  userData: UserDataChangeAccess<Item, Data>;
  sessions: UserDataChangeSessionAccess<Data>;
  onError?: NotificationErrorHandler;
  runBackground?: RunNotification;
  delayMs?: number;
  maxBatchSize?: number;
  schedule?: ScheduleNotification;
  cancel?: CancelNotification;
}

const hasId = (value: string | null | undefined): value is string => value != null && guidN(value) !== emptyGuid;

export class UserDataChangeNotifier<Item extends UserDataItemIdentity, Data extends UserDataId> {
  #changes: Changes<Item> = new Map();
  #changedItemCount = 0;
  #timer: NodeJS.Timeout | null | undefined = null;
  #active = new Set<Promise<void>>();
  #started = false;
  #closed = false;

  userData: UserDataChangeAccess<Item, Data>;
  sessions: UserDataChangeSessionAccess<Data>;
  onError: NotificationErrorHandler;
  runBackground: RunNotification;
  delayMs: number;
  maxBatchSize: number;
  schedule: ScheduleNotification;
  cancel: CancelNotification;

  constructor({ userData, sessions, onError = () => {}, runBackground = operation => operation(),
    delayMs = userDataChangeDelayMs, maxBatchSize = userDataChangeMaxBatchSize,
    schedule = (callback, delay) => setTimeout(callback, delay), cancel = timer => clearTimeout(timer)
  }: UserDataChangeOptions<Item, Data>) {
    if (!userData || !sessions) throw new TypeError('User data and session services are required.');
    if (!Number.isInteger(delayMs) || delayMs < 0) throw new RangeError('The user data change delay must be a non-negative integer.');
    if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1) throw new RangeError('The user data change batch size must be a positive integer.');
    this.userData = userData;
    this.sessions = sessions;
    this.onError = onError;
    this.runBackground = runBackground;
    this.delayMs = delayMs;
    this.maxBatchSize = maxBatchSize;
    this.schedule = schedule;
    this.cancel = cancel;
  }

  start() {
    if (this.#started || this.#closed) return;
    this.#started = true;
    this.userData.on('UserDataSaved', this.#onUserDataSaved);
  }

  #track(items: ChangeReferences<Item>, id: string | null | undefined, fallbackId?: string | null,
    reference: UserDataReference<Item> | null = null) {
    if (!hasId(id)) return;
    const key = guidN(id);
    const existed = items.has(key);
    items.set(key, reference ?? { id, fallbackId: hasId(fallbackId) ? fallbackId : null });
    if (!existed) this.#changedItemCount++;
  }

  #schedule(delay: number) {
    this.#timer = this.schedule(this.#onTimer, delay);
    this.#timer?.unref?.();
  }

  #onUserDataSaved = (event: UserDataSavedEvent<Item> | null | undefined) => {
    if (this.#closed || event?.SaveReason === 'PlaybackProgress') return;
    const userId = guidN(event?.UserId);
    let items = this.#changes.get(userId);
    if (!items) { items = new Map(); this.#changes.set(userId, items); }
    if (this.#timer == null) this.#schedule(this.delayMs);

    const item = event?.Item;
    if (item) {
      const references = event.ChangeReferences ?? this.userData.getChangeReferences?.(item);
      if (references) for (const reference of references) this.#track(items, reference.id, reference.fallbackId, reference);
      else {
        this.#track(items, item.Id);
        if (hasId(item.OwnerId)) this.#track(items, item.OwnerId, item.ParentId);
        else this.#track(items, item.ParentId);
      }
    }

    if (this.#changedItemCount >= this.maxBatchSize && this.#timer != null) {
      this.cancel(this.#timer);
      this.#timer = null;
      this.#onTimer();
    }
  };

  #onTimer = () => {
    this.#timer = null;
    const changes = this.#changes;
    this.#changes = new Map();
    this.#changedItemCount = 0;
    const task = (async () => this.runBackground(() => this.#send(changes)))().catch(error => {
      try { this.onError(error); } catch { /* Error reporting must not reject the notifier lifetime. */ }
    });
    this.#active.add(task);
    task.finally(() => this.#active.delete(task));
    return task;
  };

  async #userDataList(userId: string, changedItems: ChangeReferences<Item>): Promise<readonly Data[]> {
    if (typeof this.userData.getMany === 'function') return this.userData.getMany(userId, changedItems.values());
    const result = new Map<string, Data>();
    for (const changed of changedItems.values()) {
      let dto;
      try { dto = await this.userData.get(userId, changed.id); }
      catch (error) {
        const notFound = isNotFound(error);
        if (!notFound || !changed.fallbackId) {
          if (notFound) continue;
          throw error;
        }
        try { dto = await this.userData.get(userId, changed.fallbackId); }
        catch (fallbackError) { if (isNotFound(fallbackError)) continue; throw fallbackError; }
      }
      if (dto) result.set(guidN(dto.ItemId ?? changed.id), dto);
    }
    return [...result.values()];
  }

  async #send(changes: Changes<Item>) {
    for (const [userId, changedItems] of changes) {
      try {
        await this.sessions.sendMessageToUserSessions([userId], 'UserDataChanged', async () => ({
          UserId: userId,
          UserDataList: await this.#userDataList(userId, changedItems)
        }));
      } catch (error) {
        try { this.onError(error); } catch { /* Error reporting must not reject the notifier lifetime. */ }
      }
    }
  }

  async drain() { while (this.#active.size) await Promise.all(this.#active); }

  async close() {
    if (this.#closed) { await this.drain(); return; }
    this.#closed = true;
    if (this.#started) this.userData.off('UserDataSaved', this.#onUserDataSaved);
    this.#started = false;
    if (this.#timer != null) this.cancel(this.#timer);
    this.#timer = null;
    this.#changes.clear();
    this.#changedItemCount = 0;
    await this.drain();
  }
}
