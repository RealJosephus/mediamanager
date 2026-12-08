import { cloneNativeValue } from '../core/json.js';
import { SyncPlayGroup } from './group.js';
import type { SyncPlayGroupOptions } from './group.js';
import { emptyGuid, guidKey } from './queue.js';
import type {
  SyncPlayBodylessAction, SyncPlayClientRequest, SyncPlayGroupError, SyncPlayItem, SyncPlayMessages,
  SyncPlaySession, SyncPlaySessionIdentity
} from './contracts.js';

const sessionKey = (session: SyncPlaySessionIdentity) => session.Id.toLowerCase();

type OperationKey = string | SyncPlayGroup;
type ErrorHandler = (error: unknown) => void;
type EndListener = (event: { SessionInfo?: SyncPlaySessionIdentity | null }) => void;
type OptionalBodyRequest = {
  [Action in SyncPlayBodylessAction]: [action: Action, request?: Record<string, never>];
}[SyncPlayBodylessAction];
type ClientRequest = SyncPlayClientRequest | OptionalBodyRequest;

interface SessionAccess {
  on(event: 'SessionEnded', listener: EndListener): void;
  off(event: 'SessionEnded', listener: EndListener): void;
  getSession?(id: string): unknown;
  getPlaybackItem(id: string): SyncPlayItem | null | undefined;
  sendCommand<Type extends keyof SyncPlayMessages>(id: string, type: Type, data: SyncPlayMessages[Type]): void | PromiseLike<void>;
}

interface UserAccess<User> {
  getUser(id: string): Promise<User | null | undefined>;
}

interface LibraryAccess<User> {
  getItemRecord(id: string, options?: { user: User }): Promise<SyncPlayItem | null | undefined>;
}

interface SyncPlayOptions<User> {
  sessions: SessionAccess;
  users: UserAccess<User>;
  library: LibraryAccess<User>;
  onError?: ErrorHandler;
  groupOptions?: Partial<SyncPlayGroupOptions>;
}

function isNotFound(error: unknown): boolean {
  return ((typeof error === 'object' && error !== null) || typeof error === 'function')
    && 'status' in error && error.status === 404;
}

export class SyncPlayService<User extends object> {
  #groups = new Map<string, SyncPlayGroup>();
  #sessions = new Map<string, SyncPlayGroup>();
  #activeUsers = new Map<string, number>();
  #tails = new Map<OperationKey, Promise<unknown>>();
  #timeouts = new Map<SyncPlayGroup, Promise<false | void>>();
  #deliveries = new Map<string, Promise<void>>();
  #timer: NodeJS.Timeout | null | undefined;
  #closed = false;
  sessions: SessionAccess;
  users: UserAccess<User>;
  library: LibraryAccess<User>;
  onError: ErrorHandler;
  groupOptions?: Partial<SyncPlayGroupOptions>;
  sessionEnded: EndListener;

  constructor({ sessions, users, library, onError = () => {}, groupOptions }: SyncPlayOptions<User>) {
    this.sessions = sessions;
    this.users = users;
    this.library = library;
    this.onError = onError;
    this.groupOptions = groupOptions;
    this.sessionEnded = ({ SessionInfo }) => {
      if (!SessionInfo?.Id) return;
      this.#run(sessionKey(SessionInfo), async () => {
        if (!this.#sessions.has(SessionInfo.Id.toLowerCase())) return;
        await this.#leave(SessionInfo);
      }).catch(onError);
    };
    sessions.on('SessionEnded', this.sessionEnded);
  }
  isUserActive(userId: string) { return (this.#activeUsers.get(guidKey(userId)) ?? 0) > 0; }
  #enqueue<Result>(keys: OperationKey[], operation: () => Result | PromiseLike<Result>): Promise<Result> {
    const task = Promise.all(keys.map(key => this.#tails.get(key))).then(operation);
    const settled = task.catch(() => {});
    for (const key of keys) this.#tails.set(key, settled);
    void settled.then(() => {
      for (const key of keys) if (this.#tails.get(key) === settled) this.#tails.delete(key);
    });
    return task;
  }
  #run<Result>(sessionId: string, operation: () => Result | PromiseLike<Result>, targetId?: string): Promise<Result | undefined> {
    if (this.#closed) return Promise.resolve(undefined);
    return this.#enqueue([sessionId], () => {
      // Reserve all affected rooms together when moving a session. No operation
      // holding one room can wait to acquire a second room in the opposite order.
      const groups = new Set([this.#sessions.get(sessionId), targetId === undefined ? undefined : this.#groups.get(targetId)]);
      return this.#enqueue([...groups].filter(group => group !== undefined), operation);
    });
  }
  #send = <Type extends keyof SyncPlayMessages>(sessionId: string, type: Type, value: SyncPlayMessages[Type]) => {
    const data: SyncPlayMessages[Type] = cloneNativeValue(value);
    const key = sessionId.toLowerCase();
    const delivery = (this.#deliveries.get(key) ?? Promise.resolve()).then(() => this.sessions.sendCommand(sessionId, type, data)).catch(error => {
      // Native dispatch is fire-and-forget; an ended session cannot prevent the
      // remaining members from receiving their leave/state updates.
      if (!isNotFound(error)) this.onError(error);
    }).finally(() => {
      if (this.#deliveries.get(key) === delivery) this.#deliveries.delete(key);
    });
    this.#deliveries.set(key, delivery);
  };
  #error(session: SyncPlaySessionIdentity, type: SyncPlayGroupError, groupId: string = emptyGuid) {
    this.#send(session.Id, 'SyncPlayGroupUpdate', { GroupId: groupId, Data: '', Type: type });
  }
  #track(session: SyncPlaySessionIdentity, group: SyncPlayGroup) {
    this.#sessions.set(session.Id.toLowerCase(), group);
    const key = guidKey(session.UserId); this.#activeUsers.set(key, (this.#activeUsers.get(key) ?? 0) + 1);
  }
  async #access(userId: string, ids: readonly string[]) {
    let user;
    try { user = await this.users.getUser(userId); } catch (error) { if (isNotFound(error)) return false; throw error; }
    if (!user) return false;
    for (const id of ids) {
      if (guidKey(id) === emptyGuid) throw Object.assign(new Error("Guid can't be empty (Parameter 'id')"), { status: 400 });
      try { await this.library.getItemRecord(id, { user }); } catch (error) { if (isNotFound(error)) return false; throw error; }
    }
    return true;
  }
  #updateTimer() {
    if (this.#closed || !this.#groups.size) { clearInterval(this.#timer ?? undefined); this.#timer = null; }
    else if (!this.#timer) {
      this.#timer = setInterval(() => this.checkTimeouts().catch(this.onError), 1000);
      this.#timer.unref();
    }
  }
  async #leave(session: SyncPlaySessionIdentity) {
    const key = session.Id.toLowerCase(), group = this.#sessions.get(key);
    if (!group) { this.#error(session, 'NotInGroup'); return; }
    this.#sessions.delete(key);
    const user = guidKey(session.UserId), count = (this.#activeUsers.get(user) ?? 1) - 1;
    if (count > 0) this.#activeUsers.set(user, count); else this.#activeUsers.delete(user);
    await group.leave(session);
    if (!group.members.size) this.#groups.delete(group.id);
    this.#updateTimer();
  }
  #sessionAlive(sessionId: string) {
    if (typeof this.sessions?.getSession !== 'function') return true;
    try { this.sessions.getSession(sessionId); return true; }
    catch (error) { if (isNotFound(error)) return false; throw error; }
  }
  create(session: SyncPlaySession, name: string) { return this.#run(sessionKey(session), async () => {
    if (!this.#sessionAlive(session.Id)) return null;
    if (this.#sessions.has(session.Id.toLowerCase())) await this.#leave(session);
    const playbackItem = this.sessions.getPlaybackItem(session.Id);
    const group = new SyncPlayGroup({ name, access: (user, ids) => this.#access(user, ids), item: async id => {
      if (guidKey(id) === emptyGuid) throw Object.assign(new Error("Guid can't be empty (Parameter 'id')"), { status: 400 });
      try { return await this.library.getItemRecord(id); } catch (error) { if (isNotFound(error)) return null; throw error; }
    }, send: this.#send, ...this.groupOptions });
    try {
      await group.create(session, playbackItem);
    } catch (error) {
      try { await group.leave(session); } catch { /* Best-effort cleanup of failed group creation. */ }
      throw error;
    }
    if (!this.#sessionAlive(session.Id)) {
      await group.leave(session);
      return null;
    }
    this.#groups.set(group.id, group); this.#track(session, group); this.#updateTimer();
    return group.info();
  }); }
  join(session: SyncPlaySessionIdentity, id: string) { return this.#run(sessionKey(session), async () => {
    if (!this.#sessionAlive(session.Id)) return;
    const user = await this.users.getUser(session.UserId);
    const group = this.#groups.get(guidKey(id));
    if (!group) { this.#error(session, 'GroupDoesNotExist'); return; }
    if (!user || !await group.hasAccess(session.UserId)) { this.#error(session, 'LibraryAccessDenied', group.id); return; }
    if (!this.#sessionAlive(session.Id)) return;
    const existing = this.#sessions.get(session.Id.toLowerCase());
    if (existing !== group) {
      if (existing) await this.#leave(session);
      this.#track(session, group);
    }
    await group.join(session);
  }, guidKey(id)); }
  leave(session: SyncPlaySessionIdentity) { return this.#run(sessionKey(session), () => this.#leave(session)); }
  async list(session: SyncPlaySessionIdentity) {
    if (this.#closed) return [];
    return this.#enqueue([sessionKey(session)], async () => {
      const user = await this.users.getUser(session.UserId);
      if (!user) return [];
      const groups = await Promise.all([...this.#groups.values()].map(group => this.#enqueue([group], async () =>
        this.#groups.has(group.id) && await group.hasAccess(session.UserId) ? group.info() : null)));
      return groups.filter(group => group !== null);
    });
  }
  get(session: SyncPlaySessionIdentity, id: string) { return this.#run(sessionKey(session), async () => {
    const user = await this.users.getUser(session.UserId);
    if (!user) return null;
    const group = this.#groups.get(guidKey(id));
    return group && await group.hasAccess(session.UserId) ? group.info() : null;
  }, guidKey(id)); }
  handle(session: SyncPlaySessionIdentity, ...input: ClientRequest) { return this.#run(sessionKey(session), async () => {
    const group = this.#sessions.get(session.Id.toLowerCase());
    if (!group) { this.#error(session, 'NotInGroup'); return; }
    if (input[0] === 'Pause' || input[0] === 'Unpause' || input[0] === 'Stop') {
      await group.handle(input[0], input[1] ?? {}, session);
    } else await group.handle(...input, session);
  }); }
  async checkTimeouts() {
    if (this.#closed) return;
    for (const group of this.#groups.values()) if (!this.#timeouts.has(group)) {
      const timer = this.#enqueue<false | void>([group], () => this.#groups.has(group.id) && group.timeout());
      this.#timeouts.set(group, timer);
      void timer.then(() => this.#timeouts.delete(group), () => this.#timeouts.delete(group));
    }
    await Promise.all(this.#timeouts.values());
  }
  async drain() {
    while (this.#tails.size) await Promise.all(this.#tails.values());
    await Promise.all(this.#deliveries.values());
  }
  async close() {
    this.#closed = true; clearInterval(this.#timer ?? undefined); this.#timer = null;
    this.sessions.off('SessionEnded', this.sessionEnded);
    await this.drain(); this.#groups.clear(); this.#sessions.clear(); this.#activeUsers.clear();
  }
}
