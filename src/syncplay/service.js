import { cloneNativeValue } from '../core/json.js';
import { SyncPlayGroup } from './group.js';
import { emptyGuid, guidKey } from './queue.js';

const sessionKey = session => session.Id.toLowerCase();

export class SyncPlayService {
  #groups = new Map();
  #sessions = new Map();
  #activeUsers = new Map();
  #tails = new Map();
  #timeouts = new Map();
  #deliveries = new Map();
  #timer;
  #closed = false;
  constructor({ sessions, users, library, onError = () => {}, groupOptions } = {}) {
    Object.assign(this, { sessions, users, library, onError, groupOptions });
    this.sessionEnded = ({ SessionInfo }) => {
      if (!SessionInfo?.Id) return;
      this.#run(sessionKey(SessionInfo), async () => {
        if (!this.#sessions.has(SessionInfo.Id.toLowerCase())) return;
        await this.#leave(SessionInfo);
      }).catch(onError);
    };
    sessions.on('SessionEnded', this.sessionEnded);
  }
  isUserActive(userId) { return (this.#activeUsers.get(guidKey(userId)) ?? 0) > 0; }
  #enqueue(keys, operation) {
    const task = Promise.all(keys.map(key => this.#tails.get(key))).then(operation);
    const settled = task.catch(() => {});
    for (const key of keys) this.#tails.set(key, settled);
    void settled.then(() => {
      for (const key of keys) if (this.#tails.get(key) === settled) this.#tails.delete(key);
    });
    return task;
  }
  #run(sessionId, operation, targetId) {
    if (this.#closed) return Promise.resolve();
    return this.#enqueue([sessionId], () => {
      // Reserve all affected rooms together when moving a session. No operation
      // holding one room can wait to acquire a second room in the opposite order.
      const groups = new Set([this.#sessions.get(sessionId), this.#groups.get(targetId)]);
      groups.delete(undefined);
      return this.#enqueue([...groups], operation);
    });
  }
  #send = (sessionId, type, value) => {
    const data = cloneNativeValue(value);
    const key = sessionId.toLowerCase();
    const delivery = (this.#deliveries.get(key) ?? Promise.resolve()).then(() => this.sessions.sendCommand(sessionId, type, data)).catch(error => {
      // Native dispatch is fire-and-forget; an ended session cannot prevent the
      // remaining members from receiving their leave/state updates.
      if (error.status !== 404) this.onError(error);
    }).finally(() => {
      if (this.#deliveries.get(key) === delivery) this.#deliveries.delete(key);
    });
    this.#deliveries.set(key, delivery);
  };
  #error(session, type, groupId = emptyGuid) { this.#send(session.Id, 'SyncPlayGroupUpdate', { GroupId: groupId, Data: '', Type: type }); }
  #track(session, group) {
    this.#sessions.set(session.Id.toLowerCase(), group);
    const key = guidKey(session.UserId); this.#activeUsers.set(key, (this.#activeUsers.get(key) ?? 0) + 1);
  }
  async #access(userId, ids) {
    let user;
    try { user = await this.users.getUser(userId); } catch (error) { if (error.status === 404) return false; throw error; }
    if (!user) return false;
    for (const id of ids) {
      if (guidKey(id) === emptyGuid) throw Object.assign(new Error("Guid can't be empty (Parameter 'id')"), { status: 400 });
      try { await this.library.getItemRecord(id, { user }); } catch (error) { if (error.status === 404) return false; throw error; }
    }
    return true;
  }
  #updateTimer() {
    if (this.#closed || !this.#groups.size) { clearInterval(this.#timer); this.#timer = null; }
    else if (!this.#timer) {
      this.#timer = setInterval(() => this.checkTimeouts().catch(this.onError), 1000);
      this.#timer.unref();
    }
  }
  async #leave(session) {
    const key = session.Id.toLowerCase(), group = this.#sessions.get(key);
    if (!group) { this.#error(session, 'NotInGroup'); return; }
    this.#sessions.delete(key);
    const user = guidKey(session.UserId), count = (this.#activeUsers.get(user) ?? 1) - 1;
    if (count > 0) this.#activeUsers.set(user, count); else this.#activeUsers.delete(user);
    await group.leave(session);
    if (!group.members.size) this.#groups.delete(group.id);
    this.#updateTimer();
  }
  #sessionAlive(sessionId) {
    if (typeof this.sessions?.getSession !== 'function') return true;
    try { this.sessions.getSession(sessionId); return true; }
    catch (error) { if (error?.status === 404) return false; throw error; }
  }
  create(session, name) { return this.#run(sessionKey(session), async () => {
    if (!this.#sessionAlive(session.Id)) return null;
    if (this.#sessions.has(session.Id.toLowerCase())) await this.#leave(session);
    const playbackItem = this.sessions.getPlaybackItem(session.Id);
    const group = new SyncPlayGroup({ name, access: (user, ids) => this.#access(user, ids), item: async id => {
      if (guidKey(id) === emptyGuid) throw Object.assign(new Error("Guid can't be empty (Parameter 'id')"), { status: 400 });
      try { return await this.library.getItemRecord(id); } catch (error) { if (error.status === 404) return null; throw error; }
    }, send: this.#send, ...this.groupOptions });
    await group.create(session, playbackItem);
    if (!this.#sessionAlive(session.Id)) {
      await group.leave(session);
      return null;
    }
    this.#groups.set(group.id, group); this.#track(session, group); this.#updateTimer();
    return group.info();
  }); }
  join(session, id) { return this.#run(sessionKey(session), async () => {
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
  leave(session) { return this.#run(sessionKey(session), () => this.#leave(session)); }
  async list(session) {
    if (this.#closed) return [];
    return this.#enqueue([sessionKey(session)], async () => {
      const user = await this.users.getUser(session.UserId);
      if (!user) return [];
      const groups = await Promise.all([...this.#groups.values()].map(group => this.#enqueue([group], async () =>
        this.#groups.has(group.id) && await group.hasAccess(session.UserId) ? group.info() : null)));
      return groups.filter(Boolean);
    });
  }
  get(session, id) { return this.#run(sessionKey(session), async () => {
    const user = await this.users.getUser(session.UserId);
    if (!user) return null;
    const group = this.#groups.get(guidKey(id));
    return group && await group.hasAccess(session.UserId) ? group.info() : null;
  }, guidKey(id)); }
  handle(session, action, request = {}) { return this.#run(sessionKey(session), async () => {
    const group = this.#sessions.get(session.Id.toLowerCase());
    if (!group) { this.#error(session, 'NotInGroup'); return; }
    await group.handle(action, request, session);
  }); }
  async checkTimeouts() {
    if (this.#closed) return;
    for (const group of this.#groups.values()) if (!this.#timeouts.has(group)) {
      const timer = this.#enqueue([group], () => this.#groups.has(group.id) && group.timeout());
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
    this.#closed = true; clearInterval(this.#timer); this.#timer = null;
    this.sessions.off('SessionEnded', this.sessionEnded);
    await this.drain(); this.#groups.clear(); this.#sessions.clear(); this.#activeUsers.clear();
  }
}
