import { EventEmitter } from 'node:events';
import { randomUUID, randomInt } from 'node:crypto';
import { md5Guid } from '../core/identity.js';
import { cloneNativeValue } from '../core/json.js';
import { emptyGuid, guidD, guidN, sameGuid, nativeDate, int64, isVideo } from './user-data.js';
import { equalsIgnoreCase, wireDate } from '../users/native.js';
import { bindCapabilities, bindPlaybackReport, defaultCapabilities } from './binding.js';
import { expandPostgresPlayItems } from '../library/playback-items.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';

const emptyPlayerState = () => ({ PositionTicks: null, CanSeek: false, IsPaused: false, IsMuted: false, VolumeLevel: null, AudioStreamIndex: null, SubtitleStreamIndex: null, MediaSourceId: null, PlayMethod: null, RepeatMode: 'RepeatNone', PlaybackOrder: 'Default', LiveStreamId: null });
const failure = (status, message) => Object.assign(new Error(message), { status });
const insensitive = equalsIgnoreCase;
const nowPlayingFields = ['AirTime', 'Chapters', 'Trickplay', 'CumulativeRunTimeTicks', 'DateCreated', 'ExternalUrls', 'Genres', 'OriginalTitle', 'Overview', 'ParentId', 'Path', 'ProviderIds', 'PrimaryImageAspectRatio', 'SeriesStudio', 'SpecialEpisodeNumbers', 'Studios', 'Taglines', 'EnableMediaSourceDisplay', 'Width', 'Height', 'LocalTrailerCount', 'IsHD', 'SpecialFeatureCount', 'MediaStreams'];
const parseStoredTimestampMs = value => {
  if (!value) return NaN;
  const text = String(value).trim().replace(' ', 'T');
  return Date.parse(/(?:[zZ]|[+-]\d{2}:?\d{2})$/u.test(text) ? text : text + 'Z');
};
const HTTP_SESSION_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MAX_CACHED_CAPABILITIES = 4096;

function shuffle(items) {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index--) {
    const other = randomInt(index + 1);
    [result[index], result[other]] = [result[other], result[index]];
  }
  return result;
}

export class SessionService extends EventEmitter {
  #sessions = new Map();
  #capabilities = new Map();
  #tail = Promise.resolve();
  #timers = new Map();
  #reports = new Map();
  #users = new Map();
  #liveStreamSessions = new Map();
  #idleTimer;
  #inactiveTimer;
  #sessionPruneTimer;
  #timersClosing = false;
  constructor(options) {
    super();
    const { store, library, userData, users, activities, serverId, clock = () => new Date(), automaticProgress = true,
      httpSessionIdleTimeoutMs = HTTP_SESSION_IDLE_TIMEOUT_MS, onError = () => {} } = options;
    Object.assign(this, { options, store, library, userData, users, activities, serverId, clock, automaticProgress, httpSessionIdleTimeoutMs, onError });
    users?.on?.('UserCreated', this.#cacheUser);
    users?.on?.('UserUpdated', this.#cacheUser);
    users?.on?.('UserDeleted', this.#forgetUser);
  }
  get configuration() { const { configuration = {} } = this.options; return configuration; }
  #run(operation) { const task = this.#tail.then(operation); this.#tail = task.catch(() => {}); return task; }
  #now() { return wireDate(this.clock().toISOString()); }
  #session(id, required = true) { const value = this.#sessions.get(id); if (!value && required) throw failure(404, `Session ${id} not found.`); return value; }
  #contains(session, userId) { return sameGuid(session.UserId, userId) || session.AdditionalUsers.some((user) => sameGuid(user.UserId, userId)); }
  #cacheUser = user => { if (user?.Id) this.#users.set(guidN(user.Id), user); };
  #forgetUser = user => {
    if (!user?.Id) return;
    this.#users.delete(guidN(user.Id));
    void this.endByUser(user.Id).catch(error => { try { this.onError(error); } catch {} });
  };
  #primaryImageTag(user) {
    try { return this.users?.primaryImageTag?.(user) ?? null; }
    catch (error) {
      try { this.onError(error); } catch { /* Error reporting cannot break session activity. */ }
      return null;
    }
  }
  async #user(id) {
    const user = this.users ? await this.users.getUser(id)
      : this.#users.get(guidN(id)) ?? await this.store.run(async db => (await db.rows('Users', {
        where: { Id: guidD(id) }, limit: 1
      }))[0]);
    this.#cacheUser(user);
    return user;
  }
  countUserSessions(userId, { excludingDeviceId } = {}) {
    return [...this.#sessions.values()].filter(session => sameGuid(session.UserId, userId)
      && (excludingDeviceId === undefined || !insensitive(session.DeviceId, excludingDeviceId))).length;
  }
  getPrimaryUserIds() {
    return [...new Set([...this.#sessions.values()].map(session => session.UserId).filter(userId => userId !== emptyGuid))];
  }
  getSession(id) { return this.#dto(this.#session(id)); }
  getPlaybackItem(id) { return cloneNativeValue(this.#session(id).FullNowPlayingItem ?? null); }
  getDeviceCapabilities(deviceId) { return structuredClone(this.#capabilities.get(deviceId) ?? defaultCapabilities()); }

  getDeviceIdsWithoutPersistentIdentifier() {
    return [...this.#capabilities]
      .filter(([, capabilities]) => capabilities.SupportsPersistentIdentifier === false)
      .map(([deviceId]) => deviceId);
  }
  attachController(sessionId, controller) {
    const session = this.#session(sessionId);
    session.Controllers.push(controller);
    try { this.emit('SessionControllerConnected', { SessionInfo: this.#dto(session) }); }
    catch (error) {
      const index = session.Controllers.indexOf(controller);
      if (index >= 0) session.Controllers.splice(index, 1);
      throw error;
    }
    return () => this.#run(async () => {
      if (controller.hasConnections?.() ?? controller.isActive()) return;
      const index = session.Controllers.indexOf(controller);
      if (index >= 0) session.Controllers.splice(index, 1);
      if (this.#sessions.get(sessionId) !== session) return;
      if (!session.Controllers.some(entry => entry.isActive())) {
        this.#sessions.delete(sessionId);
        await this.#sessionEnded(session);
      }
    });
  }
  async #deliver(controllers, messageType, messageId, payload, options) {
    const results = await Promise.allSettled(controllers.map(controller => controller.sendMessage(messageType, messageId, payload, options)));
    const rejections = results.filter(result => result.status === 'rejected').map(result => result.reason);
    for (const error of rejections.slice(1)) {
      try { this.onError(error); } catch { /* Error reporting cannot mask the primary delivery error. */ }
    }
    if (rejections.length) throw rejections[0];
  }
  async sendCommand(sessionId, messageType, data, { controllingSessionId, signal } = {}) {
    const session = this.#session(sessionId);
    await this.#assertControl(session, controllingSessionId);
    const messageId = randomUUID().replaceAll('-', '');
    await this.#deliver([...session.Controllers], messageType, messageId, data, { signal });
  }
  async sendMessageToUserSessions(userIds, messageType, data, options) {
    const normalized = userIds.map(guidN);
    const targets = [...this.#sessions.values()].filter(session => normalized.some(userId => this.#contains(session, userId)));
    if (!targets.length) return;
    const payload = typeof data === 'function' ? await data() : data;
    const messageId = randomUUID().replaceAll('-', '');
    await this.#deliver(targets.flatMap(session => session.Controllers), messageType, messageId, payload, options);
  }
  sendMessageToAdminSessions(messageType, data) {
    const candidates = [...this.#sessions.values()].map(session => ({
      userIds: [session.UserId, ...session.AdditionalUsers.map(user => user.UserId)]
        .filter(id => id !== emptyGuid).map(guidN),
      controllers: [...session.Controllers]
    }));
    const ids = new Map(candidates.flatMap(candidate => candidate.userIds).map(id => [id, id]));
    const admins = new Set([...ids.keys()].filter(id => this.#users.get(id)?.Policy?.IsAdministrator));
    const missing = [...ids.keys()].filter(id => !this.#users.has(id));
    const deliver = () => {
      const targets = candidates.filter(candidate => candidate.userIds.some(id => admins.has(id)));
      if (!targets.length) return Promise.resolve();
      let payload;
      try { payload = typeof data === 'function' ? data() : data; }
      catch (error) { return Promise.reject(error); }
      return Promise.resolve(payload).then(value => {
        const messageId = randomUUID().replaceAll('-', '');
        return this.#deliver(targets.flatMap(target => target.controllers), messageType, messageId, value);
      });
    };
    if (!missing.length) return deliver();
    return Promise.all(missing.map(id => this.#user(id))).then(users => {
      for (const user of users) if (user?.Policy?.IsAdministrator) admins.add(guidN(user.Id));
      return deliver();
    });
  }
  async sendPlaystate(sessionId, data, { controllingSessionId, signal } = {}) {
    const command = { ...data };
    if (controllingSessionId) {
      const userId = this.#session(controllingSessionId).UserId;
      if (userId !== emptyGuid) command.ControllingUserId = userId;
    }
    return this.sendCommand(sessionId, 'Playstate', command, { controllingSessionId, signal });
  }
  async sendPlay(sessionId, data, { controllingSessionId, signal } = {}) {
    const target = this.#session(sessionId);
    await this.#assertControl(target, controllingSessionId);
    const user = target.UserId !== emptyGuid ? await this.#user(target.UserId) : null;
    const mixing = data.PlayCommand === 'PlayInstantMix';
    const items = await this.store.run(db => expandPostgresPlayItems(db, this.library, data.ItemIds, {
      user,
      mixing,
      enableNextEpisodeAutoPlay: Boolean(user?.EnableNextEpisodeAutoPlay),
    }));
    if (user && items.length && !user.Policy.EnableMediaPlayback) throw failure(400, `${user.Username} is not allowed to play media.`);
    const command = cloneNativeValue(data);
    command.ItemIds = items.map(item => guidN(item.Id));
    if (command.PlayCommand === 'PlayInstantMix') command.PlayCommand = 'PlayNow';
    if (command.PlayCommand === 'PlayShuffle') {
      command.ItemIds = shuffle(command.ItemIds);
      command.PlayCommand = 'PlayNow';
    }
    if (controllingSessionId) {
      const userId = this.#session(controllingSessionId).UserId;
      if (userId !== emptyGuid) command.ControllingUserId = userId;
    }
    return this.sendCommand(sessionId, 'Play', command, { controllingSessionId, signal });
  }
  async reportViewing(sessionId, itemId, { controllingSessionId } = {}) {
    const session = this.#session(sessionId);
    await this.#assertControl(session, controllingSessionId);
    const user = session.UserId !== emptyGuid ? await this.#user(session.UserId) : null;
    let item;
    try { item = await this.library.getItemRecord(itemId, { user }); }
    catch (error) { if (error.status !== 404) throw error; }
    session.NowViewingItem = item ? await this.library.getItemDto(item, { fields: nowPlayingFields, enableUserData: false }) : null;
  }
  async logActivity(auth, { remoteEndPoint = null } = {}) {
    return this.#run(async () => {
      const { Client, DeviceId, Version, User } = auth;
      if (!Client || !DeviceId || !Version) throw failure(400, 'Client, device id and application version are required.');
      const userId = User?.Id ?? auth.UserId ?? emptyGuid;
      if (User) this.#users.set(guidN(userId), User);
      const id = md5Guid(Client + DeviceId + guidN(userId));
      let session = this.#sessions.get(id);
      if (!session) {
        if (!auth.IsApiKey && User && auth.Token) {
          if (this.users?.canAccessDevice && !this.users.canAccessDevice(User, DeviceId)) {
            throw failure(403, 'User is not allowed access from this device.');
          }
          if (User.MaxActiveSessions >= 1 && this.countUserSessions(User.Id) >= User.MaxActiveSessions) {
            throw failure(403, 'User is at their maximum number of sessions.');
          }
        }
        const options = await this.store.run(async (db) => (await db.rows('DeviceOptions', {
          where: { DeviceId }, limit: 1
        }))[0]);
        session = { Id: id, UserId: guidN(userId), UserName: User?.Username ?? null, Client, DeviceId, DeviceName: options?.CustomName || auth.Device || 'Network Device', HasCustomDeviceName: Boolean(options?.CustomName), ApplicationVersion: Version, ServerId: this.serverId, PlayState: emptyPlayerState(), AdditionalUsers: [], Capabilities: this.getDeviceCapabilities(DeviceId), RemoteEndPoint: remoteEndPoint, LastActivityDate: '0001-01-01T00:00:00.0000000Z', LastPlaybackCheckIn: '0001-01-01T00:00:00.0000000Z', LastPausedDate: null, DeviceType: null, NowPlayingItem: null, NowViewingItem: null, TranscodingInfo: null, NowPlayingQueue: [], PlaylistItemId: null, UserPrimaryImageTag: this.#primaryImageTag(User), Controllers: [], Tokens: new Set(), PlaybackGeneration: 0, LastReportedPositionTicks: null };
        this.#sessions.set(id, session);
        this.#ensurePruneTimer();
        await this.activities?.sessionEvent('SessionStarted', this.#dto(session));
        this.emit('SessionStarted', { SessionInfo: this.#dto(session) });
      }
      if (auth.Token) session.Tokens.add(auth.Token);
      const previous = session.LastActivityDate;
      session.UserName = User?.Username ?? null;
      session.UserPrimaryImageTag = this.#primaryImageTag(User);
      session.RemoteEndPoint = remoteEndPoint; session.Client = Client; session.ApplicationVersion = Version;
      if (!User) session.AdditionalUsers = [];
      if (!session.HasCustomDeviceName || !session.DeviceName) session.DeviceName = auth.Device ?? null;
      session.LastActivityDate = this.#now();
      if (User) {
        const currentRead = await this.store.run(async db => (await db.rows('Users', {
          where: { Id: User.Id }, columns: ['Id', 'LastActivityDate'], limit: 1
        }))[0], { readOnly: true });
        const lastMs = parseStoredTimestampMs(currentRead?.LastActivityDate);
        if (currentRead && (!currentRead.LastActivityDate || !Number.isFinite(lastMs) || this.clock().valueOf() - lastMs > 60000)) {
          await this.store.transaction(async (db) => {
            const current = (await db.rows('Users', { where: { Id: User.Id }, limit: 1 }))[0];
            const currentMs = parseStoredTimestampMs(current?.LastActivityDate);
            if (current && (!current.LastActivityDate || !Number.isFinite(currentMs) || this.clock().valueOf() - currentMs > 60000)) {
              await db.update('Users', { Id: User.Id }, { LastActivityDate: nativeDate(this.clock()) }, { rowVersion: current.RowVersion });
            }
          });
        }
      }
      if (new Date(session.LastActivityDate) - new Date(previous) > 10000) this.emit('SessionActivity', { SessionInfo: this.#dto(session) });
      return this.#dto(session);
    });
  }
  #reportTimerError(error) {
    try { this.onError(error); } catch { /* Error reporting cannot break background timers. */ }
    this.emit('SessionError', error);
  }
  #ensurePruneTimer() {
    if (this.#timersClosing || this.#sessionPruneTimer || !(this.httpSessionIdleTimeoutMs > 0)) return;
    this.#sessionPruneTimer = setInterval(() => this.pruneIdleSessions().catch(error => this.#reportTimerError(error)),
      Math.min(this.httpSessionIdleTimeoutMs, 60 * 60 * 1000));
    this.#sessionPruneTimer.unref();
  }
  pruneIdleSessions() {
    return this.#run(async () => {
      if (!(this.httpSessionIdleTimeoutMs > 0)) return;
      const cutoff = this.clock().valueOf() - this.httpSessionIdleTimeoutMs;
      for (const session of [...this.#sessions.values()]) {
        if (session.Controllers.length > 0 || session.NowPlayingItem) continue;
        const lastActivity = parseStoredTimestampMs(session.LastActivityDate);
        if (Number.isFinite(lastActivity) && lastActivity < cutoff) {
          this.#sessions.delete(session.Id);
          await this.#sessionEnded(session);
        }
      }
      if (!this.#sessions.size) { clearInterval(this.#sessionPruneTimer); this.#sessionPruneTimer = null; }
    });
  }
  #dto(session, { admin = true } = {}) {
    const { Controllers, FullNowPlayingItem, Tokens, PlaybackGeneration, LastReportedPositionTicks, ...dto } = session;
    dto.TranscodingInfo = this.playbackJobs?.getTranscodingInfo(session.DeviceId) ?? dto.TranscodingInfo;
    const projected = cloneNativeValue({ ...dto, PlayableMediaTypes: session.Capabilities.PlayableMediaTypes, SupportedCommands: session.Capabilities.SupportedCommands, IsActive: Controllers.length === 0 || Controllers.some((controller) => controller.isActive()), SupportsMediaControl: session.Capabilities.SupportsMediaControl && Controllers.some((controller) => controller.supportsMediaControl), SupportsRemoteControl: session.Capabilities.SupportsMediaControl && Controllers.some((controller) => controller.supportsMediaControl) });
    if (!admin) {
      if (projected.TranscodingInfo && 'HardwareAccelerationType' in projected.TranscodingInfo) {
        projected.TranscodingInfo.HardwareAccelerationType = 'none';
      }
      if (projected.NowPlayingItem && 'Path' in projected.NowPlayingItem) delete projected.NowPlayingItem.Path;
      if (projected.NowViewingItem && 'Path' in projected.NowViewingItem) delete projected.NowViewingItem.Path;
    }
    return projected;
  }
  async getSessions(auth, { deviceId, activeWithinSeconds, controllableByUserId } = {}) {
    const user = auth.User;
    const admin = Boolean(auth.IsApiKey || user?.Policy?.IsAdministrator);
    let result = [...this.#sessions.values()];
    if (deviceId) result = result.filter((session) => insensitive(session.DeviceId, deviceId));
    if (controllableByUserId && guidN(controllableByUserId) !== emptyGuid) {
      const controlled = await this.#user(controllableByUserId);
      if (!controlled) return [];
      result = result.filter((session) => this.#dto(session).SupportsRemoteControl);
      if (!controlled.Policy?.EnableSharedDeviceControl) result = result.filter((session) => session.UserId !== emptyGuid);
      if (!auth.IsApiKey && !user?.Policy?.EnableRemoteControlOfOtherUsers) result = result.filter((session) => session.UserId === emptyGuid || this.#contains(session, user?.Id));
      if (!auth.IsApiKey) result = result.filter((session) => user && (!session.DeviceId?.trim() || user.Policy?.EnableAllDevices || user.Policy?.IsAdministrator || user.Policy?.EnabledDevices?.some((id) => insensitive(id, session.DeviceId)) || !session.Capabilities.SupportsPersistentIdentifier));
    } else if (!admin) result = result.filter((session) => session.UserId === emptyGuid || this.#contains(session, user?.Id));
    if (activeWithinSeconds > 0) result = result.filter((session) => new Date(session.LastActivityDate).valueOf() >= this.clock().valueOf() - activeWithinSeconds * 1000);
    result.sort((left, right) => Date.parse(right.LastActivityDate) - Date.parse(left.LastActivityDate));
    return result.map((session) => this.#dto(session, { admin }));
  }
  async #assertControl(target, controllingId) {
    if (!controllingId) return;
    const controlling = this.#session(controllingId);
    if (controlling.UserId === emptyGuid || this.#contains(target, controlling.UserId)) return;
    const user = await this.#user(controlling.UserId);
    if (target.UserId === emptyGuid) {
      if (!user?.Policy?.EnableSharedDeviceControl) throw failure(403, 'The current user does not have permission to control shared sessions.');
      return;
    }
    if (!user?.Policy?.EnableRemoteControlOfOtherUsers) throw failure(403, 'The current user does not have permission to remote control other users.');
  }
  async reportCapabilities(sessionId, capabilities, { controllingSessionId, embyClient = false } = {}) {
    const session = this.#session(sessionId);
    await this.#assertControl(session, controllingSessionId);
    session.Capabilities = bindCapabilities(capabilities, { embyClient });
    this.#capabilities.delete(session.DeviceId);
    this.#capabilities.set(session.DeviceId, structuredClone(session.Capabilities));
    while (this.#capabilities.size > MAX_CACHED_CAPABILITIES) {
      const oldest = this.#capabilities.keys().next().value;
      this.#capabilities.delete(oldest);
    }
    this.emit('CapabilitiesChanged', { SessionInfo: this.#dto(session) });
  }
  async addUser(sessionId, userId, { controllingSessionId } = {}) {
    const session = this.#session(sessionId);
    await this.#assertControl(session, controllingSessionId);
    if (controllingSessionId) {
      const controlling = this.#session(controllingSessionId);
      if (controlling.UserId !== emptyGuid && !sameGuid(controlling.UserId, userId) && !(await this.#user(controlling.UserId))?.Policy?.IsAdministrator) throw failure(403, 'The current user does not have permission to attach another user to a session.');
    }
    if (sameGuid(session.UserId, userId)) throw failure(400, 'The requested user is already the primary user of the session.');
    const user = await this.#user(userId);
    if (!user) throw failure(400, 'The requested user does not exist.');
    this.#cacheUser(user);
    if (!this.#contains(session, user.Id)) session.AdditionalUsers.push({ UserId: guidN(user.Id), UserName: user.Username });
  }
  async removeUser(sessionId, userId, { controllingSessionId } = {}) {
    const session = this.#session(sessionId); await this.#assertControl(session, controllingSessionId);
    if (sameGuid(session.UserId, userId)) throw failure(400, 'The requested user is already the primary user of the session.');
    session.AdditionalUsers = session.AdditionalUsers.filter((user) => !sameGuid(user.UserId, userId));
  }
  updateDeviceOptions(deviceId, customName) {
    for (const session of this.#sessions.values()) if (session.DeviceId === deviceId) {
      if (typeof customName === 'string' && customName.trim()) {
        session.HasCustomDeviceName = true;
        session.DeviceName = customName;
      } else session.HasCustomDeviceName = false;
    }
  }
  async endByDevice(deviceId, userId = null) {
    return this.#run(async () => {
      for (const session of [...this.#sessions.values()]) {
        if (!insensitive(session.DeviceId, deviceId)) continue;
        if (userId != null && !sameGuid(session.UserId, userId)) continue;
        this.#sessions.delete(session.Id);
        await this.#sessionEnded(session);
      }
    });
  }
  async endByToken(token) {
    if (!token) return;
    return this.#run(async () => {
      for (const session of [...this.#sessions.values()]) {
        if (!session.Tokens?.has(token)) continue;
        this.#sessions.delete(session.Id);
        await this.#sessionEnded(session);
      }
    });
  }
  async endByUser(userId) {
    if (!userId) return;
    return this.#run(async () => {
      for (const session of [...this.#sessions.values()]) {
        if (sameGuid(session.UserId, userId)) {
          this.#sessions.delete(session.Id);
          await this.#sessionEnded(session);
        } else if (session.AdditionalUsers.some(user => sameGuid(user.UserId, userId))) {
          session.AdditionalUsers = session.AdditionalUsers.filter(user => !sameGuid(user.UserId, userId));
        }
      }
    });
  }
  async #sessionEnded(session, { releaseLiveStream = true } = {}) {
    this.#stopTimer(session.Id);
    if (releaseLiveStream && session.PlayState.LiveStreamId) {
      const liveStreamId = session.PlayState.LiveStreamId;
      session.PlayState.LiveStreamId = null;
      await this.closeLiveStreamIfNeeded(liveStreamId, session.Id);
    }
    const info = this.#dto(session);
    this.emit('SessionEnded', { SessionInfo: info });
    await this.activities?.sessionEvent('SessionEnded', info);
  }
  async endSession(sessionId) {
    return this.#run(async () => {
      const session = this.#session(sessionId, false);
      if (session) {
        // ReportSessionEnded disposes the session. A later playback close still owns the live stream.
        this.#sessions.delete(sessionId);
        await this.#sessionEnded(session, { releaseLiveStream: false });
      }
    });
  }
  #stopTimer(id) { clearInterval(this.#timers.get(id)); this.#timers.delete(id); this.#reports.delete(id); }
  #startTimer(session, info) {
    this.#stopTimer(session.Id);
    if (this.#timersClosing) return;
    const generation = session.PlaybackGeneration;
    this.#reports.set(session.Id, { ...info, LastReportedPositionTicks: info.PositionTicks, PlaybackGeneration: generation });
    if (!this.automaticProgress) return;
    const timer = setInterval(() => this.advanceProgress(session.Id, generation).catch((error) => this.#reportTimerError(error)), 1000);
    timer.unref(); this.#timers.set(session.Id, timer);
    if (!this.#idleTimer) {
      this.#idleTimer = setInterval(() => this.checkIdlePlayback().catch((error) => this.#reportTimerError(error)), 300000);
      this.#idleTimer.unref();
    }
    if (this.configuration.InactiveSessionThreshold > 0) {
      if (!this.#inactiveTimer) {
        this.#inactiveTimer = setInterval(() => this.checkInactivePlayback().catch(error => this.#reportTimerError(error)), 60000);
        this.#inactiveTimer.unref();
      }
    } else { clearInterval(this.#inactiveTimer); this.#inactiveTimer = null; }
  }
  async checkIdlePlayback() {
    return this.#run(async () => {
      for (const session of [...this.#sessions.values()]) if (session.NowPlayingItem && this.clock().valueOf() - new Date(session.LastPlaybackCheckIn).valueOf() > 300000) {
        const position = session.LastReportedPositionTicks ?? this.#reports.get(session.Id)?.LastReportedPositionTicks;
        await this.#playback(session.Id, { Item: session.NowPlayingItem, ItemId: session.NowPlayingItem.Id, MediaSourceId: session.PlayState.MediaSourceId,
          PositionTicks: position }, 'stop');
      }
      if (![...this.#sessions.values()].some((session) => session.NowPlayingItem)) { clearInterval(this.#idleTimer); this.#idleTimer = null; }
    });
  }
  async checkInactivePlayback() {
    const paused = await this.#run(() => {
      const playing = [...this.#sessions.values()].filter(session => session.NowPlayingItem);
      const threshold = this.configuration.InactiveSessionThreshold;
      if (!playing.length || !(threshold > 0)) { clearInterval(this.#inactiveTimer); this.#inactiveTimer = null; return []; }
      const now = this.clock().valueOf();
      return playing.filter(session => session.PlayState.IsPaused && session.LastPausedDate != null
        && (now - new Date(session.LastPausedDate).valueOf()) / 60000 > threshold)
        .map(session => ({ session, generation: session.PlaybackGeneration, pausedAt: session.LastPausedDate }));
    });
    for (const { session, generation, pausedAt } of paused) {
      if (this.#timersClosing || this.#sessions.get(session.Id) !== session || session.PlaybackGeneration !== generation
        || !session.PlayState.IsPaused || session.LastPausedDate !== pausedAt) continue;
      try { await this.sendPlaystate(session.Id, { Command: 'Stop', ControllingUserId: guidD(session.UserId), SeekPositionTicks: session.PlayState.PositionTicks }, { controllingSessionId: session.Id }); }
      catch (error) { try { this.onError(error); } catch { /* Native inactive checks log individual command failures. */ } }
    }
  }
  async advanceProgress(sessionId, generation) {
    return this.#run(async () => {
      const session = this.#session(sessionId, false);
      const info = this.#reports.get(sessionId);
      if (!session || !session.NowPlayingItem || !info || info.IsPaused) return;
      if (generation !== undefined && (info.PlaybackGeneration !== generation || session.PlaybackGeneration !== generation)) return;
      const position = int64(info.PositionTicks ?? 0n);
      const next = (position < 0n ? 0n : position) + 10000000n;
      const runtime = session.NowPlayingItem?.RunTimeTicks;
      if (runtime != null && next >= int64(runtime)) return;
      info.PositionTicks = next;
      return this.#playback(sessionId, info, 'progress', true, info.PlaybackGeneration);
    });
  }
  playbackStart(sessionId, info) { return this.#run(() => this.#playback(sessionId, info, 'start')); }
  playbackProgress(sessionId, info, { automated = false } = {}) { return this.#run(() => this.#playback(sessionId, info, 'progress', automated)); }
  playbackStopped(sessionId, info) { return this.#run(() => this.#playback(sessionId, info, 'stop')); }
  async #playback(sessionId, report, phase, automated = false, expectedGeneration) {
    const session = this.#session(sessionId, phase !== 'progress');
    if (!session) return;
    if (automated && (!session.NowPlayingItem || (expectedGeneration !== undefined && session.PlaybackGeneration !== expectedGeneration))) return;
    const info = bindPlaybackReport(report, { stopped: phase === 'stop' });
    info.SessionId = sessionId;
    if ((info.PlayMethod === 'Transcode' || info.PlayMethod === 0) && !this.playbackJobs?.hasJob(info.PlaySessionId)) info.PlayMethod = 'DirectPlay';
    if (phase === 'stop') {
      session.PlaybackGeneration++;
      this.#stopTimer(sessionId);
      if (info.PositionTicks < 0n) {
        if (info.LiveStreamId) await this.closeLiveStreamIfNeeded(info.LiveStreamId, session.Id);
        throw failure(400, "The PlaybackStopInfo's PositionTicks was negative. (Parameter 'info')");
      }
    }
    const users = [];
    for (const id of session.UserId === emptyGuid ? [] : [session.UserId, ...session.AdditionalUsers.map((user) => user.UserId)]) {
      const user = await this.#user(id); if (user) users.push(user); else if (sameGuid(id, session.UserId)) throw failure(500, 'User not found');
    }
    const primaryUser = users[0] ?? null;
    const item = info.ItemId && guidN(info.ItemId) !== emptyGuid
      ? session.FullNowPlayingItem && sameGuid(session.FullNowPlayingItem.Id, info.ItemId) ? session.FullNowPlayingItem : await this.library.getItemRecord(info.ItemId, { user: primaryUser })
      : null;
    if (item) session.FullNowPlayingItem = item;
    let progressItem = item;
    if (item && isVideo(item) && info.MediaSourceId && !sameGuid(info.MediaSourceId, item.Id)) progressItem = (await this.userData.versions(item)).find((version) => sameGuid(version.Id, info.MediaSourceId)) ?? item;
    info.MediaSourceId ||= guidN(info.ItemId);
    const cachedItem = info.Item == null && session.NowPlayingItem && sameGuid(session.NowPlayingItem.Id, info.ItemId) ? session.NowPlayingItem : null;
    const populateItem = info.Item == null && !cachedItem;
    info.Item ??= cachedItem ?? (item ? await this.library.getItemDto(item, { fields: nowPlayingFields, enableUserData: false }) : null);
    if (populateItem && info.Item && info.LiveStreamId && this.liveStreams) {
      const source = this.liveStreams.getLiveStream(info.LiveStreamId);
      if (source) info.Item.MediaStreams = source.MediaStreams;
    }
    if (phase === 'stop') { session.NowPlayingItem = null; session.FullNowPlayingItem = null; session.LastReportedPositionTicks = null; session.PlayState = emptyPlayerState(); }
    else {
      if (phase === 'start') session.PlaybackGeneration++;
      if (!automated) session.LastReportedPositionTicks = info.PositionTicks;
      session.NowPlayingItem = info.Item; session.LastActivityDate = this.#now();
      if (!automated) session.LastPlaybackCheckIn = this.#now();
      if (info.IsPaused && session.LastPausedDate == null) session.LastPausedDate = this.#now(); else if (!info.IsPaused) session.LastPausedDate = null;
      session.PlayState = { ...emptyPlayerState(), ...Object.fromEntries(Object.keys(emptyPlayerState()).filter((key) => info[key] != null).map((key) => [key, info[key]])), MediaSourceId: info.MediaSourceId };
    }
    if (!automated && info.NowPlayingQueue != null) session.NowPlayingQueue = info.NowPlayingQueue;
    session.PlaylistItemId = info.PlaylistItemId ?? null;
    let completed = false;
    if (progressItem && !automated) for (const user of users) completed = await this.userData.playback(user, progressItem, phase, info);
    if (info.LiveStreamId) {
      if (phase === 'stop') await this.closeLiveStreamIfNeeded(info.LiveStreamId, session.Id);
      else this.#updateLiveStreamSession(info.LiveStreamId, session.Id, info.PlaySessionId);
    }
    const event = { Item: item, Users: users, PlaybackPositionTicks: info.PositionTicks, MediaSourceId: info.MediaSourceId, MediaInfo: info.Item, DeviceName: session.DeviceName, ClientName: session.Client, DeviceId: session.DeviceId, Session: this.#dto(session), PlaySessionId: info.PlaySessionId };
    if (phase === 'progress') Object.assign(event, { IsPaused: info.IsPaused ?? false, IsAutomated: automated });
    if (phase === 'stop') event.PlayedToCompletion = completed;
    if (phase !== 'progress') await this.activities?.playbackEvent(phase, event);
    this.emit({ start: 'PlaybackStart', progress: 'PlaybackProgress', stop: 'PlaybackStopped' }[phase], event);
    if (phase !== 'stop' && info.PlaySessionId?.trim()) this.playbackJobs?.ping(info.PlaySessionId, info.IsPaused ?? false);
    if (phase !== 'stop' && !automated) this.#startTimer(session, info);
  }
  #updateLiveStreamSession(id, sessionId, playSessionId) {
    const identity = ordinalIgnoreCaseKey(id);
    let mappings = this.#liveStreamSessions.get(identity);
    if (!mappings) this.#liveStreamSessions.set(identity, mappings = new Map());
    if (playSessionId) {
      const previous = mappings.get(sessionId);
      if (previous !== playSessionId) {
        if (previous) mappings.delete(previous);
        mappings.set(sessionId, playSessionId); mappings.set(playSessionId, sessionId);
      }
    } else if (!mappings.has(sessionId)) mappings.set(sessionId, '');
  }
  async closeLiveStreamIfNeeded(id, sessionOrPlaySessionId) {
    const identity = ordinalIgnoreCaseKey(id), mappings = this.#liveStreamSessions.get(identity);
    let close = !mappings;
    if (mappings) {
      if (mappings.has(sessionOrPlaySessionId)) {
        const counterpart = mappings.get(sessionOrPlaySessionId); mappings.delete(sessionOrPlaySessionId);
        if (counterpart) mappings.delete(counterpart); close = true;
      }
      if (!mappings.size) this.#liveStreamSessions.delete(identity);
    }
    if (close) try { await this.liveStreams?.closeLiveStream(id); }
    catch (error) { try { this.onError(error); } catch { /* Native session cleanup logs close failures. */ } }
  }
  clearLiveStreamMappings(id) { this.#liveStreamSessions.delete(ordinalIgnoreCaseKey(id)); }
  beginClose() {
    this.#timersClosing = true;
    clearInterval(this.#idleTimer); this.#idleTimer = null;
    clearInterval(this.#inactiveTimer); this.#inactiveTimer = null;
    clearInterval(this.#sessionPruneTimer); this.#sessionPruneTimer = null;
    for (const id of this.#reports.keys()) this.#stopTimer(id);
  }
  async close() {
    this.beginClose();
    await this.#tail;
    this.users?.off?.('UserCreated', this.#cacheUser);
    this.users?.off?.('UserUpdated', this.#cacheUser);
    this.users?.off?.('UserDeleted', this.#forgetUser);
    this.#sessions.clear();
    this.#capabilities.clear();
    this.#users.clear();
    this.#liveStreamSessions.clear();
  }
}
