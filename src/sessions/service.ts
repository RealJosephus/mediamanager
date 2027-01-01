import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { md5Guid } from '../core/identity.js';
import { operationFailure } from '../core/operation-failure.js';
import { cloneNativeValue } from '../core/json.js';
import { emptyGuid, guidD, guidN, sameGuid, nativeDate, int64, isVideo, itemType } from './user-data.js';
import { equalsIgnoreCase, wireDate } from '../users/native.js';
import { bindCapabilities, bindPlaybackReport, defaultCapabilities } from './binding.js';
import type { SessionCapabilities } from './binding.js';
import { expandPostgresPlayItems } from '../library/playback-items.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { isNotFound } from './user-data-contracts.js';
import type { UserDataItem } from './user-data-contracts.js';
import type { LiveTvMediaSources } from '../library/live-tv-media-sources.js';
import type {
  PlayCommand, PlaybackPhase, PlaystateCommand, SessionActivities, SessionAuthentication, SessionControlOptions,
  SessionController, SessionDatabase, SessionEvents, SessionInfo, SessionLibrary, SessionLiveAccess, SessionLiveStreams,
  SessionMessageOptions, SessionOptions, SessionPlayState, SessionPlaybackEvent, SessionPlaybackJobs,
  SessionPlaybackPosition, SessionPlaybackReport, SessionRecord, SessionStore, SessionUser, SessionUserAccess, SessionUserData
} from './session-contracts.js';

const emptyPlayerState = (): SessionPlayState => ({ PositionTicks: null, CanSeek: false, IsPaused: false, IsMuted: false, VolumeLevel: null, AudioStreamIndex: null, SubtitleStreamIndex: null, MediaSourceId: null, PlayMethod: null, RepeatMode: 'RepeatNone', PlaybackOrder: 'Default', LiveStreamId: null });
const failure = (status: number, message: string) => Object.assign(new Error(message), { status });
const insensitive = equalsIgnoreCase;
const nowPlayingFields = ['AirTime', 'Chapters', 'Trickplay', 'CumulativeRunTimeTicks', 'DateCreated', 'ExternalUrls', 'Genres', 'OriginalTitle', 'Overview', 'ParentId', 'Path', 'ProviderIds', 'PrimaryImageAspectRatio', 'SeriesStudio', 'SpecialEpisodeNumbers', 'Studios', 'Taglines', 'EnableMediaSourceDisplay', 'Width', 'Height', 'LocalTrailerCount', 'IsHD', 'SpecialFeatureCount'];
const parseStoredTimestampMs = (value: string | null | undefined) => {
  if (!value) return NaN;
  const text = String(value).trim().replace(' ', 'T');
  return Date.parse(/(?:[zZ]|[+-]\d{2}:?\d{2})$/u.test(text) ? text : text + 'Z');
};
const HTTP_SESSION_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MAX_CACHED_CAPABILITIES = 4096;
const playbackEventNames = { start: 'PlaybackStart', progress: 'PlaybackProgress', stop: 'PlaybackStopped' } as const;
const supportsRemoteControl = (session: SessionRecord) =>
  session.Capabilities.SupportsMediaControl && session.Controllers.some(controller => controller.supportsMediaControl);
const activityId = ({ Client, DeviceId, User, UserId }: SessionAuthentication) =>
  md5Guid((Client ?? '') + (DeviceId ?? '') + guidN(User?.Id ?? UserId ?? emptyGuid));
const permittedDevice = (session: SessionRecord, user: SessionUser) =>
  !session.DeviceId?.trim() || user.Policy?.EnableAllDevices || user.Policy?.IsAdministrator ||
  user.Policy?.EnabledDevices?.some(id => insensitive(id, session.DeviceId)) || !session.Capabilities.SupportsPersistentIdentifier;
interface PlaybackOptions {
  automated?: boolean;
  expectedGeneration?: number;
  queuePosition?: { index: number; length: number };
  reportedRunTimeTicks?: bigint | null;
}
type SessionViewerEdit = SessionControlOptions & { check?: (revision: unknown) => void };

function playStateFromReport(info: SessionPlaybackReport): SessionPlayState {
  return {
    PositionTicks: info.PositionTicks ?? null,
    CanSeek: info.CanSeek ?? false,
    IsPaused: info.IsPaused ?? false,
    IsMuted: info.IsMuted ?? false,
    VolumeLevel: info.VolumeLevel ?? null,
    AudioStreamIndex: info.AudioStreamIndex ?? null,
    SubtitleStreamIndex: info.SubtitleStreamIndex ?? null,
    MediaSourceId: info.MediaSourceId,
    PlayMethod: info.PlayMethod ?? null,
    RepeatMode: info.RepeatMode ?? 'RepeatNone',
    PlaybackOrder: info.PlaybackOrder ?? 'Default',
    LiveStreamId: info.LiveStreamId ?? null,
  };
}

function mediaProperty(value: unknown, key: 'Id' | 'Name' | 'RunTimeTicks'): unknown {
  if (value == null) return undefined;
  const media: Readonly<Record<string, unknown>> = Object(value);
  return media[key];
}

function redactMediaPath(value: unknown) {
  if (!value) return;
  if (typeof value !== 'object' && typeof value !== 'function') {
    throw new TypeError(`Cannot use 'in' operator to search for 'Path' in ${String(value)}`);
  }
  const item = value as { Path?: unknown; MediaSources?: unknown };
  if ('Path' in item) delete item.Path;
  if (Array.isArray(item.MediaSources)) {
    for (const source of item.MediaSources) {
      if (source && typeof source === 'object' && 'Path' in source) {
        delete (source as { Path?: unknown }).Path;
      }
    }
  }
}

function trimmedPlaySessionId(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === 'string') return Boolean(value.trim());
  const session: { trim?: unknown } = Object(value);
  if (typeof session.trim !== 'function') throw new TypeError('info.PlaySessionId?.trim is not a function');
  return Boolean(session.trim());
}

function streamId(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('value is not iterable');
  return value;
}

function playbackOwner(session: SessionRecord, playSessionId: unknown): SessionLiveAccess {
  return { userId: session.UserId === emptyGuid ? null : session.UserId,
    session: { deviceId: session.DeviceId, playSessionId: typeof playSessionId === 'string' ? playSessionId : null } };
}

type MessageData<Value> = Value | (() => Value | PromiseLike<Value>);

function messageFactory(value: unknown): value is () => unknown {
  return typeof value === 'function';
}

export class SessionService<Database extends SessionDatabase = SessionDatabase> extends EventEmitter<SessionEvents> {
  #sessions = new Map<string, SessionRecord>();
  #reviewIds = new WeakMap<SessionRecord | SessionRecord['AdditionalUsers'] | SessionController, string>();
  #capabilities = new Map<string, SessionCapabilities>();
  #tail: Promise<unknown> = Promise.resolve();
  #timers = new Map<string, NodeJS.Timeout>();
  #reports = new Map<string, SessionPlaybackPosition>();
  #users = new Map<string, SessionUser>();
  #userReads = new Set<{ id: string; deleted: boolean }>();
  #liveStreamSessions = new Map<string, Map<unknown, unknown>>();
  #idleTimer: NodeJS.Timeout | null | undefined;
  #inactiveTimer: NodeJS.Timeout | null | undefined;
  #sessionPruneTimer: NodeJS.Timeout | null | undefined;
  #timersClosing = false;
  options: SessionOptions<Database>;
  store: SessionStore<Database>;
  library: SessionLibrary;
  userData: SessionUserData;
  users?: SessionUserAccess | null;
  activities?: SessionActivities;
  serverId: string;
  clock: () => Date;
  automaticProgress: boolean;
  httpSessionIdleTimeoutMs: number;
  onError: (error: unknown) => void;
  declare playbackJobs?: SessionPlaybackJobs;
  declare liveStreams?: SessionLiveStreams;
  declare recordingSources?: Pick<LiveTvMediaSources, 'getRecordingSource'>;

  constructor(options: SessionOptions<Database>) {
    super();
    const { store, library, userData, users, activities, serverId, clock = () => new Date(), automaticProgress = true,
      httpSessionIdleTimeoutMs = HTTP_SESSION_IDLE_TIMEOUT_MS, onError = () => {} } = options;
    this.options = options;
    this.store = store;
    this.library = library;
    this.userData = userData;
    this.users = users;
    this.activities = activities;
    this.serverId = serverId;
    this.clock = clock;
    this.automaticProgress = automaticProgress;
    this.httpSessionIdleTimeoutMs = httpSessionIdleTimeoutMs;
    this.onError = onError;
    users?.on?.('UserCreated', this.#cacheUser);
    users?.on?.('UserUpdated', this.#cacheUser);
    users?.on?.('UserLockedOut', this.#cacheUser);
    users?.on?.('UserDeleted', this.#forgetUser);
  }
  get configuration() { const { configuration = {} } = this.options; return configuration; }
  #run<Result>(operation: () => Result | PromiseLike<Result>): Promise<Result> {
    const task = this.#tail.then(operation); this.#tail = task.catch(() => {}); return task;
  }
  #now() {
    const timestamp = wireDate(this.clock().toISOString());
    if (timestamp == null) throw new RangeError('The session clock did not provide a date.');
    return timestamp;
  }
  #session(id: string): SessionRecord;
  #session(id: string, required: boolean): SessionRecord | undefined;
  #session(id: string, required = true) {
    const value = this.#sessions.get(id);
    if (!value && required) throw failure(404, `Session ${id} not found.`);
    return value;
  }
  #contains(session: SessionRecord, userId: string | null | undefined) {
    return sameGuid(session.UserId, userId) || session.AdditionalUsers.some((user) => sameGuid(user.UserId, userId));
  }
  #detachAdditionalUser(userId: string) {
    for (const session of this.#sessions.values()) {
      if (session.AdditionalUsers.some(user => sameGuid(user.UserId, userId))) {
        session.AdditionalUsers = session.AdditionalUsers.filter(user => !sameGuid(user.UserId, userId));
      }
    }
  }
  #cacheUser = (user: SessionUser | null | undefined) => {
    if (!user?.Id) return;
    const id = guidN(user.Id), previous = this.#users.get(id);
    this.#users.set(id, user);
    if (previous && user.Username && user.Username !== previous.Username) {
      for (const session of this.#sessions.values()) {
        if (session.UserId === id) session.UserName = user.Username;
        const member = session.AdditionalUsers.find(entry => entry.UserId === id);
        if (member) member.UserName = user.Username;
      }
    }
    // Revoking a viewer's token ends their own sessions, but a shared
    // screen belongs to another account and survives that revocation.
    if (user.Policy?.IsDisabled) this.#detachAdditionalUser(user.Id);
  };
  #forgetUser = (user: SessionUser | null | undefined) => {
    if (!user?.Id) return;
    const id = guidN(user.Id);
    this.#users.delete(id);
    // The first lookup of a viewer can start and finish with an empty
    // cache even though that account was deleted during the database read.
    for (const read of this.#userReads) if (read.id === id) read.deleted = true;
    // Primary tokens were revoked before deletion. Capture any remaining
    // shared sessions before endByUser removes their additional membership.
    void this.sendMessageToUserSessions([user.Id], 'UserDeleted', guidN(user.Id))
      .catch(error => { try { this.onError(error); } catch {} });
    void this.endByUser(user.Id).catch(error => { try { this.onError(error); } catch {} });
  };
  #primaryImageTag(user: SessionUser | null | undefined) {
    try { return this.users?.primaryImageTag?.(user) ?? null; }
    catch (error) {
      try { this.onError(error); } catch { /* Error reporting cannot break session activity. */ }
      return null;
    }
  }
  async #user(id: string): Promise<SessionUser | null | undefined> {
    const key = guidN(id), previous = this.#users.get(key);
    const read = { id: key, deleted: false };
    this.#userReads.add(read);
    try {
      const user = this.users ? await this.users.getUser(id)
        : previous ?? await this.store.run(async db => (await db.rows('Users', {
          where: { Id: guidD(id) }, limit: 1
        }))[0]);
      if (read.deleted) return null;
      if (previous !== this.#users.get(key)) return this.#users.get(key);
      this.#cacheUser(user);
      return user;
    } finally { this.#userReads.delete(read); }
  }
  #currentAdditionalUser(session: SessionRecord, member: SessionRecord['AdditionalUsers'][number]) {
    return this.#sessions.get(session.Id) === session && this.#users.has(member.UserId) && session.AdditionalUsers.includes(member);
  }
  countUserSessions(userId: string, { excludingDeviceId }: { excludingDeviceId?: string | null } = {}) {
    return [...this.#sessions.values()].filter(session => sameGuid(session.UserId, userId)
      && (excludingDeviceId === undefined || !insensitive(session.DeviceId, excludingDeviceId))).length;
  }
  getPrimaryUserIds() {
    return [...new Set([...this.#sessions.values()].map(session => session.UserId).filter(userId => userId !== emptyGuid))];
  }
  getSession(id: string) { return this.#dto(this.#session(id)); }
  getPlaybackItem(id: string) { return cloneNativeValue(this.#session(id).FullNowPlayingItem ?? null); }
  getDeviceCapabilities(deviceId: string | null) {
    const stored = deviceId === null ? undefined : this.#capabilities.get(deviceId);
    return structuredClone(stored ?? defaultCapabilities());
  }

  getDeviceAddresses() {
    const addresses = new Map<string, string>();
    const activity = new Map<string, string>();
    for (const { DeviceId, RemoteEndPoint, LastActivityDate } of this.#sessions.values()) {
      if (!RemoteEndPoint || LastActivityDate <= (activity.get(DeviceId) ?? '')) continue;
      activity.set(DeviceId, LastActivityDate);
      addresses.set(DeviceId, RemoteEndPoint);
    }
    return addresses;
  }

  getDeviceIdsWithoutPersistentIdentifier() {
    return [...this.#capabilities]
      .filter(([, capabilities]) => capabilities.SupportsPersistentIdentifier === false)
      .map(([deviceId]) => deviceId);
  }
  attachController(sessionId: string, controller: SessionController) {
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
  async #deliver(controllers: readonly SessionController[], messageType: string, messageId: string,
    payload: unknown, options?: SessionMessageOptions) {
    const results = await Promise.allSettled(controllers.map(controller => controller.sendMessage(messageType, messageId, payload, options)));
    const rejections: unknown[] = results.filter(result => result.status === 'rejected').map(result => result.reason);
    for (const error of rejections.slice(1)) {
      try { this.onError(error); } catch { /* Error reporting cannot mask the primary delivery error. */ }
    }
    if (rejections.length) throw rejections[0];
  }
  async sendCommand(sessionId: string, messageType: string, data: unknown, { controllingSessionId, signal }: SessionControlOptions = {}) {
    const session = this.#session(sessionId);
    await this.#assertControl(session, controllingSessionId);
    const messageId = randomUUID().replaceAll('-', '');
    await this.#deliver([...session.Controllers], messageType, messageId, data, { signal });
  }
  #checkCommandSender(target: SessionRecord, controller: SessionRecord) {
    // A policy update can close the sender's last socket during either user lookup.
    // Report revocation even if that close has already retired the pinned session.
    if (controller.UserId !== emptyGuid) {
      const actor = this.#users.get(controller.UserId);
      if (!actor || actor.Policy?.IsDisabled || !permittedDevice(controller, actor) || !permittedDevice(target, actor)) {
        throw failure(403, 'Forbidden');
      }
    }
    this.#checkControl(target, controller);
  }
  prepareGeneralCommand(sessionId: string, auth: SessionAuthentication) {
    // SendString and DisplayMessage can contain private text. Capture both
    // logins and the receiving sockets without effects or validation errors
    // until the transport has finished parsing the command.
    const target = this.#session(sessionId, false);
    const existing = this.#sessions.get(activityId(auth));
    const receivers = target?.Controllers.map(source => ({
      source, receiver: source.captureCommandReceiver ? source.captureCommandReceiver() : source,
    }));
    return async (data: object, { remoteEndPoint = null, signal, attributed = true }: {
      remoteEndPoint?: string | null; signal?: AbortSignal; attributed?: boolean;
    } = {}) => {
      if (!target || !receivers || this.#sessions.get(sessionId) !== target) throw failure(404, `Session ${sessionId} not found.`);
      const controller = await this.#activity(auth, remoteEndPoint, session => session, existing);
      if (controller.UserId !== emptyGuid && !await this.#user(controller.UserId)) throw failure(403, 'Forbidden');
      this.#checkCommandSender(target, controller);
      if (target.UserId !== emptyGuid && target.UserId !== controller.UserId && !await this.#user(target.UserId)) {
        throw failure(403, 'Forbidden');
      }
      // The final authorization check and socket selection must share one turn.
      this.#checkCommandSender(target, controller);
      const owner = this.#users.get(target.UserId);
      if (target.UserId !== emptyGuid && (!owner || owner.Policy?.IsDisabled)) throw failure(403, 'Forbidden');
      const selected: SessionController[] = [];
      for (const { source, receiver } of receivers) {
        if (!target.Controllers.includes(source) || source.captureCommandReceiver && !receiver?.isActive()) {
          throw failure(404, `Session ${sessionId} not found.`);
        }
        if (receiver) selected.push(receiver);
      }
      const command = { ...data, ControllingUserId: attributed ? controller.UserId : emptyGuid };
      await this.#deliver(selected, 'GeneralCommand', randomUUID().replaceAll('-', ''), command, { signal });
    };
  }
  async sendMessageToUserSessions<Value>(userIds: readonly string[], messageType: string, data: MessageData<Value>,
    options?: SessionMessageOptions) {
    const normalized = new Set(userIds.map(guidN));
    const targets = [];
    for (const session of this.#sessions.values()) {
      const primary = normalized.has(session.UserId);
      const additional = primary ? [] : session.AdditionalUsers.filter(member => normalized.has(member.UserId));
      if (primary || additional.length) targets.push({ session, primary, additional, controllers: [...session.Controllers] });
    }
    if (!targets.length) return;
    const payload: unknown = messageFactory(data) ? await data() : data;
    const messageId = randomUUID().replaceAll('-', '');
    // UserDataChanged can load a batch from PostgreSQL while the viewer leaves
    // a shared screen. A later sign-in on the same device reuses its session id.
    const controllers = targets.flatMap(({ session, primary, additional, controllers }) => {
      if (this.#sessions.get(session.Id) !== session ||
          !primary && !additional.some(member => session.AdditionalUsers.includes(member))) return [];
      return controllers.filter(controller => session.Controllers.includes(controller));
    });
    await this.#deliver(controllers, messageType, messageId, payload, options);
  }
  sendMessageToAdminSessions<Value>(messageType: string, data: MessageData<Value>) {
    const candidates = [...this.#sessions.values()].map(session => ({
      session,
      members: [session, ...session.AdditionalUsers].filter(member => member.UserId !== emptyGuid),
      controllers: [...session.Controllers]
    }));
    const ids = new Set(candidates.flatMap(candidate => candidate.members.map(member => guidN(member.UserId))));
    const missing = [...ids].filter(id => !this.#users.has(id));
    const permitted = (session: SessionRecord, member: SessionRecord['AdditionalUsers'][number]) => {
      const policy = this.#users.get(guidN(member.UserId))?.Policy;
      return this.#sessions.get(session.Id) === session && policy?.IsAdministrator && !policy.IsDisabled
        && (session === member || session.AdditionalUsers.includes(member));
    };
    const deliver = () => {
      const targets = candidates.map(target => ({ ...target,
        members: target.members.filter(member => permitted(target.session, member)),
      })).filter(target => target.members.length);
      if (!targets.length) return Promise.resolve();
      let payload: unknown;
      try { payload = messageFactory(data) ? data() : data; }
      catch (error) { return Promise.reject(error); }
      return Promise.resolve(payload).then(value => {
        const messageId = randomUUID().replaceAll('-', '');
        // Building the payload can outlive a role or additional membership.
        const controllers = targets.filter(target => target.members.some(member => permitted(target.session, member))).flatMap(target =>
          target.controllers.filter(controller => target.session.Controllers.includes(controller)));
        return this.#deliver(controllers, messageType, messageId, value);
      });
    };
    if (!missing.length) return deliver();
    return Promise.all(missing.map(id => this.#user(id))).then(deliver);
  }
  async sendPlaystate(sessionId: string, data: PlaystateCommand, { controllingSessionId, signal }: SessionControlOptions = {}) {
    const command = { ...data };
    if (controllingSessionId) {
      const userId = this.#session(controllingSessionId).UserId;
      if (userId !== emptyGuid) command.ControllingUserId = userId;
    }
    if (command.Command === 'SeekRelative') {
      const session = this.#session(sessionId);
      const generation = session.PlaybackGeneration;
      await this.#assertControl(session, controllingSessionId);
      const { PositionTicks: position, CanSeek: seekable } = session.PlayState;
      if (this.#sessions.get(sessionId) !== session || generation !== session.PlaybackGeneration ||
          !session.NowPlayingItem || !seekable || position == null || command.SeekPositionTicks == null) {
        throw failure(400, 'The current playback position is unavailable for seeking.');
      }
      // Emby resolves the delta against its local clock. A Jellyfin player
      // needs an absolute target based on its latest authorized report.
      const requested = position + command.SeekPositionTicks;
      const duration = session.MeasuredRunTimeTicks ?? int64(mediaProperty(session.NowPlayingItem, 'RunTimeTicks') ?? 0n);
      const maximum = duration > 0n ? duration : 2n ** 63n - 1n;
      const absolute = { ...command, Command: 'Seek',
        SeekPositionTicks: requested < 0n ? 0n : requested > maximum ? maximum : requested };
      return this.#deliver([...session.Controllers], 'Playstate', randomUUID().replaceAll('-', ''), absolute,
        { signal, embyMessage: { type: 'Playstate', data: command } });
    }
    return this.sendCommand(sessionId, 'Playstate', command, { controllingSessionId, signal });
  }
  async #withControlledSelection<Result>(sessionId: string, controllingSessionId: string | null | undefined,
    select: (user: SessionUser | null) => Promise<Result>,
    apply: (session: SessionRecord, controller: SessionRecord | undefined, result: Result) => void | PromiseLike<void>) {
    const target = this.#session(sessionId);
    const controller = await this.#assertControl(target, controllingSessionId);
    const user = target.UserId !== emptyGuid ? await this.#user(target.UserId) : null;
    if (target.UserId !== emptyGuid && (!user || user.Policy?.IsDisabled)) throw failure(403, 'Forbidden');
    const result = await select(user ?? null);

    // Both endpoints can sign out and back in with the same stable session id
    // during a library read. Keep the command bound to the original pair.
    const currentController = await this.#assertControl(target, controllingSessionId);
    if (controller && currentController !== controller) throw failure(404, `Session ${controller.Id} not found.`);
    // UserUpdated replaces the cached snapshot synchronously. A queue built
    // with an earlier visibility grant cannot be delivered under a new one.
    if (user) {
      const current = this.#users.get(guidN(user.Id));
      if (!current || current.Policy?.IsDisabled || !isDeepStrictEqual(user.Policy, current.Policy)) throw failure(403, 'Forbidden');
    }
    await apply(target, controller, result);
  }
  async sendPlay(sessionId: string, data: PlayCommand, { controllingSessionId, signal }: SessionControlOptions = {}) {
    return this.#withControlledSelection(sessionId, controllingSessionId, async user => {
      const mixing = data.PlayCommand === 'PlayInstantMix';
      const shuffle = data.PlayCommand === 'PlayShuffle';
      const items: readonly UserDataItem[] = await this.store.run(db => expandPostgresPlayItems(db, this.library, data.ItemIds, {
        user,
        mixing,
        shuffle,
        enableNextEpisodeAutoPlay: Boolean(user?.EnableNextEpisodeAutoPlay),
      }));
      if (user && items.length) {
        if (user.Policy == null) throw new TypeError(`Cannot read properties of ${user.Policy} (reading 'EnableMediaPlayback')`);
        if (!user.Policy.EnableMediaPlayback) throw failure(400, `${user.Username} is not allowed to play media.`);
      }
      const command = cloneNativeValue(data);
      command.ItemIds = items.map(item => guidN(item.Id));
      if (mixing || shuffle) command.PlayCommand = 'PlayNow';
      return command;
    }, (session, controller, command) => {
      if (controller && controller.UserId !== emptyGuid) command.ControllingUserId = controller.UserId;
      return this.#deliver([...session.Controllers], 'Play', randomUUID().replaceAll('-', ''), command, { signal });
    });
  }
  async reportViewing(sessionId: string, itemId: string, { controllingSessionId }: SessionControlOptions = {}) {
    return this.#withControlledSelection(sessionId, controllingSessionId, async user => {
      let item;
      try { item = await this.library.getItemRecord(itemId, { user }); }
      catch (error) { if (!isNotFound(error)) throw error; }
      return item ? this.library.getItemDto(item, { user, fields: nowPlayingFields, enableUserData: false }) : null;
    }, (session, _controller, item) => { session.NowViewingItem = item; });
  }
  logActivity(auth: SessionAuthentication, { remoteEndPoint = null }: { remoteEndPoint?: string | null } = {}) {
    return this.#activity(auth, remoteEndPoint, session => this.#dto(session));
  }
  logPlayedActivity(auth: SessionAuthentication, remoteEndPoint: string | null) {
    return this.#activity(auth, remoteEndPoint, session => session.AdditionalUsers.map(member => ({
      UserId: member.UserId,
      isCurrentViewer: () => this.#currentAdditionalUser(session, member),
    })));
  }
  #activity<Result>(auth: SessionAuthentication, remoteEndPoint: string | null, project: (session: SessionRecord) => Result,
    expected?: SessionRecord) {
    return this.#run(async () => {
      const { Client, DeviceId, Version, User } = auth;
      if (!Client || !DeviceId || !Version) throw failure(400, 'Client, device id and application version are required.');
      const userId = User?.Id ?? auth.UserId ?? emptyGuid;
      // Requests queued before a policy update may still carry the old role.
      if (User && (!this.users?.on || !this.#users.has(guidN(userId)))) this.#cacheUser(User);
      const id = activityId(auth);
      let session = this.#sessions.get(id);
      if (expected && session !== expected) throw failure(404, `Session ${id} not found.`);
      if (!session) {
        if (!auth.IsApiKey && User && auth.Token) {
          if (this.users?.canAccessDevice && !this.users.canAccessDevice(User, DeviceId)) {
            throw failure(403, 'User is not allowed access from this device.');
          }
          if (User.MaxActiveSessions != null && User.MaxActiveSessions >= 1 && this.countUserSessions(User.Id) >= User.MaxActiveSessions) {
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
      if (new Date(session.LastActivityDate).valueOf() - new Date(previous).valueOf() > 10000) {
        this.emit('SessionActivity', { SessionInfo: this.#dto(session) });
      }
      return project(session);
    });
  }
  #reportTimerError(error: unknown) {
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
      return this.#endMatchingSessions(session => {
        if (session.Controllers.length > 0 || session.NowPlayingItem) return false;
        const lastActivity = parseStoredTimestampMs(session.LastActivityDate);
        return Number.isFinite(lastActivity) && lastActivity < cutoff;
      });
    });
  }
  #dto(session: SessionRecord, { admin = true, stopped = false } = {}): SessionInfo {
    const { Controllers, FullNowPlayingItem, Tokens, PlaybackGeneration, LastReportedPositionTicks, ReportedPlaySessionId, MeasuredRunTimeTicks, ...dto } = session;
    const method = session.PlayState.PlayMethod;
    if (!stopped && (method == null || method === 'Transcode' || method === 0)) {
      dto.TranscodingInfo = this.playbackJobs?.getTranscodingInfo(session.DeviceId,
        { userId: session.UserId === emptyGuid ? null : session.UserId }, ReportedPlaySessionId) ?? null;
    } else dto.TranscodingInfo = null;
    const control = supportsRemoteControl(session);
    const projected = cloneNativeValue({ ...dto, PlayableMediaTypes: session.Capabilities.PlayableMediaTypes,
      SupportedCommands: session.Capabilities.SupportedCommands, IsActive: Controllers.length === 0 || Controllers.some(controller => controller.isActive()),
      SupportsMediaControl: control, SupportsRemoteControl: control });
    if (MeasuredRunTimeTicks && projected.NowPlayingItem) {
      Object.assign(projected.NowPlayingItem, { RunTimeTicks: MeasuredRunTimeTicks });
    }
    if (!admin) {
      if (projected.TranscodingInfo && 'HardwareAccelerationType' in projected.TranscodingInfo) {
        projected.TranscodingInfo.HardwareAccelerationType = 'none';
      }
      redactMediaPath(projected.NowPlayingItem);
      redactMediaPath(projected.NowViewingItem);
      if (Array.isArray(projected.NowPlayingQueue)) {
        for (const entry of projected.NowPlayingQueue) redactMediaPath(entry);
      }
    }
    return projected;
  }
  #controllable(session: SessionRecord, controlled: SessionUser, requester: SessionUser | null) {
    if (this.#sessions.get(session.Id) !== session || !supportsRemoteControl(session)) return false;
    if (session.UserId === emptyGuid && !controlled.Policy?.EnableSharedDeviceControl) return false;
    if (!requester) return true;
    if (session.UserId !== emptyGuid && !requester.Policy?.EnableRemoteControlOfOtherUsers && !this.#contains(session, requester.Id)) return false;
    return permittedDevice(session, requester);
  }
  async getSessions(auth: SessionAuthentication, { deviceId, activeWithinSeconds, controllableByUserId, sessionId, isPlaying, includeAllSessionsIfAdmin }:
    { deviceId?: string | null; activeWithinSeconds?: number | null; controllableByUserId?: string | null;
      sessionId?: string | null; isPlaying?: boolean; includeAllSessionsIfAdmin?: boolean } = {}) {
    let user = auth.User;
    const target = sessionId && this.#sessions.get(sessionId);
    let result = sessionId ? target ? [target] : [] : [...this.#sessions.values()];
    if (deviceId) result = result.filter((session) => insensitive(session.DeviceId, deviceId));
    if (isPlaying !== undefined) result = result.filter(session => Boolean(session.NowPlayingItem) === isPlaying);
    // The remote player's polling fallback must see only a target it could
    // select through the controllable directory, even for an administrator.
    if (sessionId && includeAllSessionsIfAdmin === false && !controllableByUserId) controllableByUserId = user?.Id;
    if (controllableByUserId && guidN(controllableByUserId) !== emptyGuid) {
      if (!auth.IsApiKey && !user) return [];
      const delegate = !auth.IsApiKey && user && !sameGuid(user.Id, controllableByUserId) ? user.Id : null;
      if (delegate && !await this.#user(delegate)) return [];
      const controlled = await this.#user(controllableByUserId);
      if (!controlled || controlled.Policy?.IsDisabled) return [];
      // The requester can lose remote control or administrator access during
      // the account lookup. Use that same current grant for path redaction.
      if (!auth.IsApiKey) {
        user = delegate ? this.#users.get(guidN(delegate)) : controlled;
        if (!user || user.Policy?.IsDisabled || delegate && !user.Policy?.IsAdministrator) return [];
      }
      const requester = auth.IsApiKey ? null : user;
      if (requester === undefined) return [];
      result = result.filter(session => this.#controllable(session, controlled, requester));
    } else if (!auth.IsApiKey && !user?.Policy?.IsAdministrator || includeAllSessionsIfAdmin === false) {
      result = result.filter(session => session.UserId === emptyGuid || this.#contains(session, user?.Id));
    }
    if (activeWithinSeconds != null && activeWithinSeconds > 0) result = result.filter((session) => new Date(session.LastActivityDate).valueOf() >= this.clock().valueOf() - activeWithinSeconds * 1000);
    result.sort((left, right) => Date.parse(right.LastActivityDate) - Date.parse(left.LastActivityDate));
    const admin = Boolean(auth.IsApiKey || user?.Policy?.IsAdministrator);
    return result.map(session => this.#dto(session, { admin }));
  }
  #checkControl(target: SessionRecord, controlling: SessionRecord | undefined, attaching?: string) {
    for (const endpoint of [target, controlling]) {
      if (endpoint && this.#sessions.get(endpoint.Id) !== endpoint) throw failure(404, `Session ${endpoint.Id} not found.`);
    }
    if (!controlling || controlling.UserId === emptyGuid) return;
    const user = this.#users.get(guidN(controlling.UserId));
    if (user?.Policy?.IsDisabled) throw failure(403, 'Forbidden');
    if (attaching && !sameGuid(controlling.UserId, attaching) && !user?.Policy?.IsAdministrator) {
      throw failure(403, 'The current user does not have permission to attach another user to a session.');
    }
    if (this.#contains(target, controlling.UserId)) return;
    if (target.UserId === emptyGuid) {
      if (!user?.Policy?.EnableSharedDeviceControl) throw failure(403, 'The current user does not have permission to control shared sessions.');
      return;
    }
    if (!user?.Policy?.EnableRemoteControlOfOtherUsers) throw failure(403, 'The current user does not have permission to remote control other users.');
  }
  async #assertControl(target: SessionRecord, controllingId: string | null | undefined, attaching?: string) {
    const controlling = controllingId ? this.#session(controllingId) : undefined;
    if (controlling && controlling.UserId !== emptyGuid &&
        (!this.#contains(target, controlling.UserId) || attaching && !sameGuid(controlling.UserId, attaching))) {
      if (!await this.#user(controlling.UserId)) throw failure(403, 'Forbidden');
    }
    this.#checkControl(target, controlling, attaching);
    return controlling;
  }
  async reportCapabilities(sessionId: string, capabilities: unknown, { controllingSessionId, embyClient = false }:
    SessionControlOptions & { embyClient?: boolean } = {}) {
    const session = this.#session(sessionId);
    await this.#assertControl(session, controllingSessionId);
    session.Capabilities = bindCapabilities(capabilities, { embyClient });
    this.#capabilities.delete(session.DeviceId);
    this.#capabilities.set(session.DeviceId, structuredClone(session.Capabilities));
    while (this.#capabilities.size > MAX_CACHED_CAPABILITIES) {
      const oldest = this.#capabilities.keys().next();
      if (oldest.done) break;
      this.#capabilities.delete(oldest.value);
    }
    this.emit('CapabilitiesChanged', { SessionInfo: this.#dto(session) });
  }
  // Session ids are deterministic across logins. Additional users can also
  // leave and rejoin in the same order. Neither change may revive a review.
  #reviewId(value: SessionRecord | SessionRecord['AdditionalUsers'] | SessionController) {
    let id = this.#reviewIds.get(value);
    if (!id) {
      id = randomUUID();
      this.#reviewIds.set(value, id);
    }
    return id;
  }
  #reviewActor(controller: SessionRecord, userId: string) {
    if (controller.UserId === emptyGuid) return;
    const actor = this.#users.get(controller.UserId);
    if (!actor || actor.Policy?.IsDisabled || !actor.Policy?.IsAdministrator && !sameGuid(controller.UserId, userId)) {
      throw failure(403, 'Forbidden');
    }
    return actor;
  }
  #viewerSnapshot(session: SessionRecord, controller: SessionRecord, viewer: SessionUser) {
    const actor = this.#reviewActor(controller, viewer.Id), owner = this.#users.get(session.UserId);
    if (!owner || owner.Policy?.IsDisabled) throw failure(403, 'Forbidden');
    const personal = actor && !actor.Policy?.IsAdministrator;
    const active = personal ? session.Controllers.filter(entry => entry.supportsMediaControl && entry.isActive()) : [];
    if (personal && (!active.length || !this.#controllable(session, actor, actor))) throw failure(403, 'Forbidden');
    const { Id, UserId, UserName, DeviceId, DeviceName, Client, AdditionalUsers, NowPlayingItem } = session;
    const itemId = mediaProperty(NowPlayingItem, 'Id'), title = mediaProperty(NowPlayingItem, 'Name');
    const visible = personal ? AdditionalUsers.filter(member => sameGuid(member.UserId, viewer.Id)) : AdditionalUsers;
    const value = {
      Session: { Id, UserId, UserName, DeviceId, DeviceName, Client, AdditionalUsers: structuredClone(visible),
        NowPlayingItem: NowPlayingItem && { Id: typeof itemId === 'string' ? itemId : null, Name: typeof title === 'string' ? title : null } },
      User: { Id: guidN(viewer.Id), Name: viewer.Username },
    };
    // A personal review reveals only the requesting viewer. A hidden guest
    // changing or a remote receiver reconnecting still invalidates consent.
    const revision = [value, this.#reviewId(controller), this.#reviewId(session), this.#reviewId(AdditionalUsers),
      personal && [AdditionalUsers, session.Capabilities.SupportsPersistentIdentifier, active.map(entry => this.#reviewId(entry))],
      session.PlaybackGeneration, session.PlayState.MediaSourceId, session.PlayState.LiveStreamId,
      this.#reports.get(Id)?.PlaySessionId, actor?.Policy, owner.Username, owner.Policy, viewer.Policy];
    return { value, revision };
  }
  async #sessionUser(sessionId: string, userId: string, operation: 'inspect' | 'add' | 'remove',
    { controllingSessionId, check }: SessionViewerEdit) {
    const reviewing = operation === 'inspect' || !!check;
    const attaching = operation === 'add' ? userId : undefined;
    let controller: SessionRecord | undefined;
    if (reviewing) {
      if (!controllingSessionId) throw failure(403, 'Forbidden');
      controller = this.#session(controllingSessionId);
      if (controller.UserId !== emptyGuid && !await this.#user(controller.UserId)) throw failure(403, 'Forbidden');
      this.#reviewActor(controller, userId);
    }
    const session = this.#session(sessionId);
    if (controller) {
      this.#checkControl(session, controller, attaching);
      if (session.UserId === emptyGuid || controller !== session && !await this.#user(session.UserId)) throw failure(403, 'Forbidden');
    } else controller = await this.#assertControl(session, controllingSessionId, attaching);
    if (sameGuid(session.UserId, userId)) throw failure(400, 'The requested user is already the primary user of the session.');
    const loaded = reviewing || operation === 'add' ? await this.#user(userId) : undefined;
    // Account reads can race a replacement session or a revoked grant.
    // Check both endpoints, the revision and the edit in one synchronous turn.
    this.#checkControl(session, controller, attaching);
    const viewer = loaded && this.#users.get(guidN(userId));
    if (reviewing || operation === 'add') {
      if (!viewer) throw failure(400, 'The requested user does not exist.');
      if (viewer.Policy?.IsDisabled) throw failure(403, 'Forbidden');
      if (reviewing && controller) {
        const snapshot = this.#viewerSnapshot(session, controller, viewer);
        if (operation === 'inspect') return snapshot;
        check!(snapshot.revision);
      }
    }
    if (operation === 'add' && viewer && !this.#contains(session, viewer.Id)) {
      session.AdditionalUsers = [...session.AdditionalUsers, { UserId: guidN(viewer.Id), UserName: viewer.Username }];
    } else if (operation === 'remove' && this.#contains(session, userId)) {
      session.AdditionalUsers = session.AdditionalUsers.filter(user => !sameGuid(user.UserId, userId));
    }
  }
  async getSessionUserSnapshot(sessionId: string, userId: string, options: SessionControlOptions) {
    return (await this.#sessionUser(sessionId, userId, 'inspect', options))!;
  }
  async addUser(sessionId: string, userId: string, options: SessionViewerEdit = {}) {
    await this.#sessionUser(sessionId, userId, 'add', options);
  }
  async removeUser(sessionId: string, userId: string, options: SessionViewerEdit = {}) {
    await this.#sessionUser(sessionId, userId, 'remove', options);
  }
  updateDeviceOptions(deviceId: string, customName: unknown) {
    for (const session of this.#sessions.values()) if (session.DeviceId === deviceId) {
      if (typeof customName === 'string' && customName.trim()) {
        session.HasCustomDeviceName = true;
        session.DeviceName = customName;
      } else session.HasCustomDeviceName = false;
    }
  }
  async endByDevice(deviceId: string, userId: string | null = null) {
    return this.#run(() => this.#endMatchingSessions(session =>
      insensitive(session.DeviceId, deviceId) && (userId == null || sameGuid(session.UserId, userId))));
  }
  async endByToken(token: string | null | undefined) {
    if (!token) return;
    return this.#run(() => this.#endMatchingSessions(session => session.Tokens.has(token)));
  }
  async endByUser(userId: string | null | undefined) {
    if (!userId) return;
    return this.#run(async () => {
      this.#detachAdditionalUser(userId);
      return this.#endMatchingSessions(session => sameGuid(session.UserId, userId));
    });
  }
  async #endMatchingSessions(matches: (session: SessionRecord) => boolean) {
    const failures: unknown[] = [];
    for (const session of [...this.#sessions.values()]) {
      if (!matches(session)) continue;
      this.#sessions.delete(session.Id);
      try { await this.#sessionEnded(session); } catch (error) { failures.push(error); }
    }
    if (!this.#sessions.size) { clearInterval(this.#sessionPruneTimer ?? undefined); this.#sessionPruneTimer = null; }
    if (failures.length) throw operationFailure(failures, 'Session cleanup failed.');
  }
  async #sessionEnded(session: SessionRecord, { releaseLiveStream = true } = {}) {
    const owner = playbackOwner(session, this.#reports.get(session.Id)?.PlaySessionId);
    this.#stopTimer(session.Id);
    if (releaseLiveStream && session.PlayState.LiveStreamId) {
      const liveStreamId = session.PlayState.LiveStreamId;
      session.PlayState.LiveStreamId = null;
      await this.closeLiveStreamIfNeeded(liveStreamId, session.Id, owner);
    }
    for (const [identity, mappings] of this.#liveStreamSessions) {
      if (!mappings.has(session.Id)) continue;
      const counterpart = mappings.get(session.Id);
      mappings.delete(session.Id);
      if (counterpart) mappings.delete(counterpart);
      if (!mappings.size) this.#liveStreamSessions.delete(identity);
    }
    const info = this.#dto(session);
    this.emit('SessionEnded', { SessionInfo: info });
    await this.activities?.sessionEvent('SessionEnded', info);
  }
  async endSession(sessionId: string) {
    return this.#run(async () => {
      const session = this.#session(sessionId, false);
      if (session) {
        // ReportSessionEnded disposes the session. A later playback close still owns the live stream.
        this.#sessions.delete(sessionId);
        await this.#sessionEnded(session, { releaseLiveStream: false });
      }
    });
  }
  #stopTimer(id: string) { clearInterval(this.#timers.get(id)); this.#timers.delete(id); this.#reports.delete(id); }
  #startTimer(session: SessionRecord, info: SessionPlaybackReport) {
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
    if ((this.configuration.InactiveSessionThreshold ?? 0) > 0) {
      if (!this.#inactiveTimer) {
        this.#inactiveTimer = setInterval(() => this.checkInactivePlayback().catch(error => this.#reportTimerError(error)), 60000);
        this.#inactiveTimer.unref();
      }
    } else { clearInterval(this.#inactiveTimer ?? undefined); this.#inactiveTimer = null; }
  }
  async checkIdlePlayback() {
    return this.#run(async () => {
      const failures: unknown[] = [];
      for (const session of [...this.#sessions.values()]) if (session.NowPlayingItem && this.clock().valueOf() - new Date(session.LastPlaybackCheckIn).valueOf() > 300000) {
        const position = session.LastReportedPositionTicks ?? this.#reports.get(session.Id)?.LastReportedPositionTicks;
        try {
          await this.#playback(session.Id, { Item: session.NowPlayingItem, ItemId: mediaProperty(session.NowPlayingItem, 'Id'),
            MediaSourceId: session.PlayState.MediaSourceId, PositionTicks: position }, 'stop');
        } catch (error) { failures.push(error); }
      }
      if (![...this.#sessions.values()].some((session) => session.NowPlayingItem)) { clearInterval(this.#idleTimer ?? undefined); this.#idleTimer = null; }
      if (failures.length) throw operationFailure(failures, 'Idle playback cleanup failed.');
    });
  }
  async checkInactivePlayback() {
    const paused = await this.#run(() => {
      const playing = [...this.#sessions.values()].filter(session => session.NowPlayingItem);
      const threshold = this.configuration.InactiveSessionThreshold ?? 0;
      if (!playing.length || !(threshold > 0)) { clearInterval(this.#inactiveTimer ?? undefined); this.#inactiveTimer = null; return []; }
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
  async advanceProgress(sessionId: string, generation?: number) {
    return this.#run(async () => {
      const session = this.#session(sessionId, false);
      const info = this.#reports.get(sessionId);
      if (!session || !session.NowPlayingItem || !info || info.IsPaused) return;
      if (generation !== undefined && (info.PlaybackGeneration !== generation || session.PlaybackGeneration !== generation)) return;
      const position = int64(info.PositionTicks ?? 0n);
      const next = (position < 0n ? 0n : position) + 10000000n;
      const runtime = session.MeasuredRunTimeTicks ?? mediaProperty(session.NowPlayingItem, 'RunTimeTicks');
      if (next > 9223372036854775807n || runtime != null && next >= int64(runtime)) return;
      info.PositionTicks = next;
      return this.#playback(sessionId, info, 'progress', { automated: true, expectedGeneration: info.PlaybackGeneration });
    });
  }
  playbackStart(sessionId: string, info: unknown, options?: Pick<PlaybackOptions, 'queuePosition' | 'reportedRunTimeTicks'>) {
    return this.#run(() => this.#playback(sessionId, info, 'start', options));
  }
  playbackProgress(sessionId: string, info: unknown, options?: PlaybackOptions) {
    return this.#run(() => this.#playback(sessionId, info, 'progress', options));
  }
  playbackStopped(sessionId: string, info: unknown) { return this.#run(() => this.#playback(sessionId, info, 'stop')); }
  async #playback(sessionId: string, report: unknown, phase: PlaybackPhase,
    { automated = false, expectedGeneration, queuePosition, reportedRunTimeTicks }: PlaybackOptions = {}) {
    const session = this.#session(sessionId, phase !== 'progress');
    if (!session) return;
    if (automated && (!session.NowPlayingItem || (expectedGeneration !== undefined && session.PlaybackGeneration !== expectedGeneration))) return;
    const info: SessionPlaybackReport = bindPlaybackReport(report, { stopped: phase === 'stop' });
    info.SessionId = sessionId;
    const previousPlay = phase !== 'start' && info.LiveStreamId === session.PlayState.LiveStreamId
      ? this.#reports.get(sessionId)?.PlaySessionId : null;
    const owner = playbackOwner(session, info.PlaySessionId || previousPlay);
    const channelId = guidN(info.ItemId) !== emptyGuid ? info.ItemId : undefined;
    if (info.LiveStreamId && phase !== 'stop') {
      const liveId = streamId(info.LiveStreamId);
      this.liveStreams?.assertPlaybackOwner(liveId, channelId, owner);
      const mappings = this.#liveStreamSessions.get(ordinalIgnoreCaseKey(liveId));
      if (info.PlaySessionId && mappings?.has(info.PlaySessionId) && mappings.get(info.PlaySessionId) !== session.Id) {
        throw failure(403, 'The live playback session is already in use.');
      }
    }
    if ((info.PlayMethod === 'Transcode' || info.PlayMethod === 0) && !this.playbackJobs?.hasJob(info.PlaySessionId, owner)) info.PlayMethod = 'DirectPlay';
    if (phase === 'stop') {
      session.PlaybackGeneration++;
      this.#stopTimer(sessionId);
      if (info.PositionTicks != null && info.PositionTicks < 0n) {
        if (info.LiveStreamId) await this.closeLiveStreamIfNeeded(info.LiveStreamId, session.Id, owner);
        throw failure(400, "The PlaybackStopInfo's PositionTicks was negative. (Parameter 'info')");
      }
    }
    const viewers: { user: SessionUser; current: () => boolean }[] = [];
    for (const member of session.UserId === emptyGuid ? [] : [session, ...session.AdditionalUsers]) {
      const user = await this.#user(member.UserId);
      if (!user) {
        if (member === session) throw failure(500, 'User not found');
        continue;
      }
      // Rejoining creates a new membership even when the account id is the
      // same. A report that was already queued belongs to the old one.
      viewers.push({ user, current: () => member === session || this.#currentAdditionalUser(session, member) });
    }
    const primaryUser = viewers[0]?.user ?? null;
    const item = info.ItemId && guidN(info.ItemId) !== emptyGuid
      ? session.FullNowPlayingItem && sameGuid(session.FullNowPlayingItem.Id, info.ItemId) ? session.FullNowPlayingItem : await this.library.getItemRecord(info.ItemId, { user: primaryUser })
      : null;
    if (item) session.FullNowPlayingItem = item;
    let progressItem = item;
    if (item && isVideo(item) && info.MediaSourceId && !sameGuid(info.MediaSourceId, item.Id)) progressItem = (await this.userData.versions(item)).find((version) => sameGuid(version.Id, info.MediaSourceId)) ?? item;
    info.MediaSourceId ||= guidN(info.ItemId);
    const measuredReport = reportedRunTimeTicks !== undefined && info.Item == null && !automated && phase !== 'stop';
    const samePlayback = phase === 'progress' && info.MediaSourceId === session.PlayState.MediaSourceId
      && info.LiveStreamId === session.PlayState.LiveStreamId && info.PlaySessionId === this.#reports.get(sessionId)?.PlaySessionId;
    const cachedItem = info.Item == null && (!measuredReport || samePlayback)
      && session.NowPlayingItem && sameGuid(mediaProperty(session.NowPlayingItem, 'Id'), info.ItemId)
      ? session.NowPlayingItem : null;
    if (info.Item == null && cachedItem == null) {
      const loaded = item ? await this.library.getItemDto(item, { user: primaryUser, fields: nowPlayingFields, enableUserData: false },
        !info.LiveStreamId && typeof info.MediaSourceId === 'string' ? info.MediaSourceId : undefined) : null;
      info.Item = loaded;
      let source = loaded && info.LiveStreamId ? this.liveStreams?.getLiveStream(streamId(info.LiveStreamId), channelId, owner) : undefined;
      if (loaded && !info.LiveStreamId && item?.SourceType === 'LiveTV' && item.Type && item.Path && isVideo(item)
        && typeof info.MediaSourceId === 'string' && (primaryUser?.Policy?.IsAdministrator || primaryUser?.Policy?.EnableLiveTvAccess !== false)) {
        source = await this.recordingSources?.getRecordingSource({
          Id: item.Id, Type: item.Type, SourceType: item.SourceType, Path: item.Path,
        }, info.MediaSourceId);
      }
      if (loaded && source) {
        loaded.MediaStreams = source.MediaStreams;
        loaded.RunTimeTicks = source.RunTimeTicks;
      }
    } else {
      info.Item ??= cachedItem;
    }
    // Keep a decoder measurement on this playback only. The library item,
    // progress accounting and the source DTO retain the server's own clock.
    if (!automated) {
      const previous = cachedItem && samePlayback ? session.MeasuredRunTimeTicks : null;
      session.MeasuredRunTimeTicks = null;
      if (measuredReport && info.Item && !info.LiveStreamId && progressItem?.Path
          && (progressItem.SourceType == null || progressItem.SourceType === 0 || progressItem.SourceType === 'Library')
          && (isVideo(progressItem) || ['Audio', 'AudioBook'].includes(itemType(progressItem)))
          && typeof info.MediaSourceId === 'string' && sameGuid(info.MediaSourceId, progressItem.Id)
          && int64(progressItem.RunTimeTicks ?? 0n) <= 0n && int64(mediaProperty(info.Item, 'RunTimeTicks') ?? 0n) <= 0n) {
        const position = info.PositionTicks ?? 0n;
        const duration = reportedRunTimeTicks && reportedRunTimeTicks >= position ? reportedRunTimeTicks : previous;
        if (duration && position >= 0n && position <= duration) session.MeasuredRunTimeTicks = duration;
      }
    }
    // Publish the binding with PlayState. The progress timer is replaced
    // only after persistence and notifications have observed this report.
    session.ReportedPlaySessionId = phase !== 'stop' && typeof info.PlaySessionId === 'string' ? info.PlaySessionId : null;
    if (phase === 'stop') { session.NowPlayingItem = null; session.FullNowPlayingItem = null; session.LastReportedPositionTicks = null; session.PlayState = emptyPlayerState(); }
    else {
      if (phase === 'start') session.PlaybackGeneration++;
      if (!automated) session.LastReportedPositionTicks = info.PositionTicks;
      session.NowPlayingItem = info.Item; session.LastActivityDate = this.#now();
      if (!automated) session.LastPlaybackCheckIn = this.#now();
      if (info.IsPaused && session.LastPausedDate == null) session.LastPausedDate = this.#now(); else if (!info.IsPaused) session.LastPausedDate = null;
      session.PlayState = playStateFromReport(info);
    }
    if (!automated && info.NowPlayingQueue != null) session.NowPlayingQueue = info.NowPlayingQueue;
    if (!automated && queuePosition && info.PlaylistItemId == null && queuePosition.length === session.NowPlayingQueue.length) {
      const entry = session.NowPlayingQueue[queuePosition.index];
      if (entry && entry.Id === info.ItemId && typeof entry.PlaylistItemId === 'string' && entry.PlaylistItemId) {
        info.PlaylistItemId = entry.PlaylistItemId;
      }
    }
    session.PlaylistItemId = info.PlaylistItemId ?? null;
    let completed = false;
    if (progressItem && !automated) for (const { user, current } of viewers) {
      if (!current()) continue;
      const played = await this.userData.playback(user, progressItem, phase, info, current);
      if (current()) completed = played;
    }
    if (info.LiveStreamId) {
      if (phase === 'stop') await this.closeLiveStreamIfNeeded(info.LiveStreamId, session.Id, owner);
      else this.#updateLiveStreamSession(info.LiveStreamId, session.Id, info.PlaySessionId);
    }
    const users = viewers.filter(viewer => viewer.current()).map(viewer => viewer.user);
    const event: SessionPlaybackEvent = { Item: item, Users: users, PlaybackPositionTicks: info.PositionTicks, MediaSourceId: info.MediaSourceId, MediaInfo: info.Item, DeviceName: session.DeviceName, ClientName: session.Client, DeviceId: session.DeviceId, Session: this.#dto(session, { stopped: phase === 'stop' }), PlaySessionId: info.PlaySessionId };
    if (phase === 'progress') Object.assign(event, { IsPaused: info.IsPaused ?? false, IsAutomated: automated });
    if (phase === 'stop') event.PlayedToCompletion = completed;
    if (phase !== 'progress') await this.activities?.playbackEvent(phase, event);
    this.emit(playbackEventNames[phase], event);
    if (phase !== 'stop' && trimmedPlaySessionId(info.PlaySessionId)) this.playbackJobs?.ping(info.PlaySessionId, info.IsPaused ?? false, owner);
    if (phase !== 'stop' && !automated) this.#startTimer(session, info);
  }
  #updateLiveStreamSession(id: unknown, sessionId: string, playSessionId: unknown) {
    const identity = ordinalIgnoreCaseKey(streamId(id));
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
  async closeLiveStreamIfNeeded(id: unknown, sessionOrPlaySessionId: unknown, owner?: SessionLiveAccess) {
    const target = streamId(id);
    const identity = ordinalIgnoreCaseKey(target), mappings = this.#liveStreamSessions.get(identity);
    let close = !mappings;
    if (mappings) {
      if (mappings.has(sessionOrPlaySessionId)) {
        const counterpart = mappings.get(sessionOrPlaySessionId);
        const mapped = this.#sessions.get(String(sessionOrPlaySessionId)) ?? this.#sessions.get(String(counterpart));
        if (owner && mapped && (!sameGuid(owner.userId, mapped.UserId)
          || owner.session.deviceId && owner.session.deviceId !== mapped.DeviceId)) return;
        if (owner && mapped?.Id === sessionOrPlaySessionId && counterpart && owner.session.playSessionId
          && owner.session.playSessionId !== counterpart) return;
        mappings.delete(sessionOrPlaySessionId);
        if (counterpart) mappings.delete(counterpart); close = true;
      }
      if (!mappings.size) this.#liveStreamSessions.delete(identity);
    }
    if (close) try { await this.liveStreams?.closeLiveStream(target, owner); }
    catch (error) { try { this.onError(error); } catch { /* Native session cleanup logs close failures. */ } }
  }
  clearLiveStreamMappings(id: string) { this.#liveStreamSessions.delete(ordinalIgnoreCaseKey(id)); }
  beginClose() {
    this.#timersClosing = true;
    clearInterval(this.#idleTimer ?? undefined); this.#idleTimer = null;
    clearInterval(this.#inactiveTimer ?? undefined); this.#inactiveTimer = null;
    clearInterval(this.#sessionPruneTimer ?? undefined); this.#sessionPruneTimer = null;
    for (const id of this.#reports.keys()) this.#stopTimer(id);
  }
  async close() {
    this.beginClose();
    await this.#tail;
    this.users?.off?.('UserCreated', this.#cacheUser);
    this.users?.off?.('UserUpdated', this.#cacheUser);
    this.users?.off?.('UserLockedOut', this.#cacheUser);
    this.users?.off?.('UserDeleted', this.#forgetUser);
    this.#sessions.clear();
    this.#capabilities.clear();
    this.#users.clear();
    this.#liveStreamSessions.clear();
  }
}
