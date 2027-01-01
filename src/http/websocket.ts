import { randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { parseLosslessJson, stringifyNativeJson } from '../core/json.js';
import { enumName } from '../sessions/binding.js';
import { int64, sameGuid } from '../sessions/user-data.js';
import { UserDataChangeNotifier } from '../sessions/user-data-notifier.js';
import { LibraryChangedNotifier } from '../sessions/library-changed-notifier.js';
import { RefreshProgressNotifier } from '../sessions/refresh-progress-notifier.js';
import { isEmbyClient } from './client-protocol.js';
import { canReceiveMatroskaProxy, matroskaProxyMessage, type MatroskaProxySource } from './matroska-proxy.js';
import { embySessionEvents } from './emby-session-events.js';
import { playerCommand, playerSession } from './session-queue-protocol.js';
import { booleanValue, integerValue } from './binding.js';
import { baseUrlRedirect, requestIsLocal, requestNetworkInfo, requestPath, requestUrl } from '../network/http-request.js';
import { failureProperty } from '../core/operation-failure.js';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import type { Duplex } from 'node:stream';
import type { Localization, LocalizationContext } from '../core/i18n.js';
import type { MonitorEventItem } from '../library/library-directory-monitor.js';
import type { NetworkHost } from '../network/host.js';
import type { NetworkConfiguration, NetworkService } from '../network/network-service.js';
import type { SessionController, SessionEvents, SessionInfo } from '../sessions/session-contracts.js';
import type { SessionService } from '../sessions/service.js';
import type { NotificationEventSource, RunNotification } from '../sessions/notification-contracts.js';
import type { UserDataDto, UserDataItem } from '../sessions/user-data-contracts.js';
import type { RequestAuthentication } from '../users/authentication-service.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { RouteAuthentication, RoutePolicy } from './route-contracts.js';

const messageTypes = ['ForceKeepAlive', 'GeneralCommand', 'UserDataChanged', 'Sessions', 'Play', 'SyncPlayCommand', 'SyncPlayGroupUpdate', 'Playstate', 'RestartRequired', 'ServerShuttingDown', 'ServerRestarting', 'LibraryChanged', 'UserDeleted', 'UserUpdated', 'SeriesTimerCreated', 'TimerCreated', 'SeriesTimerCancelled', 'TimerCancelled', 'RefreshProgress', 'ScheduledTaskEnded', 'PackageInstallationCancelled', 'PackageInstallationFailed', 'PackageInstallationCompleted', 'PackageInstalling', 'PackageUninstalled', 'ActivityLogEntry', 'ScheduledTasksInfo', 'ActivityLogEntryStart', 'ActivityLogEntryStop', 'SessionsStart', 'SessionsStop', 'ScheduledTasksInfoStart', 'ScheduledTasksInfoStop', 'KeepAlive'];
const eventForces = [['SessionStarted', true], ['SessionEnded', true], ['SessionControllerConnected', true],
  ['PlaybackStart', true], ['PlaybackStopped', true],
  ['PlaybackProgress', (event: unknown) => !failureProperty(event, 'IsAutomated')], ['CapabilitiesChanged', true], ['SessionActivity', false]] as const;
const field = (value: object, name: string) => {
  const properties: Readonly<Record<string, unknown>> = Object(value);
  return properties[name];
};
const maxSubscriptionsPerType = 32;
const defaultMaxConnections = 512;
const maxBufferedBytes = 64 * 1024 * 1024;
const sendTimeoutMs = 10000;
const clientDisconnectCodes: ReadonlySet<unknown> = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ERR_STREAM_PREMATURE_CLOSE']);
const safeHeaderValue = (value: unknown) => typeof value === 'string' && !/[\r\n\u0000]/u.test(value);
interface Subscription {
  delay: bigint;
  interval: bigint;
  lastSent: number;
  dashboard?: { activeWithinSeconds?: number; includeAll?: boolean; playing?: boolean };
}
const pushSubscription = (list: Subscription[], entry: Subscription) => {
  if (list.length >= maxSubscriptionsPerType) list.shift();
  list.push(entry);
};

type SocketAuthentication = RequestAuthentication<UserSnapshot>;
type LogoutListener = (token: string) => void;
interface WebSocketAuthentication {
  authenticate(request: IncomingMessage, options?: { skipDeviceUpdate?: boolean }): RouteAuthentication | PromiseLike<RouteAuthentication>;
  read?(request: IncomingMessage): { Client?: unknown } | null | undefined;
  authorize?(auth: RouteAuthentication, options: { policy: RoutePolicy; remoteEndPoint: string | null; startupWizardCompleted: boolean }): unknown;
  checkUserAccess?(user: UserSnapshot, options: { remoteEndPoint: string | null }): unknown;
  checkDeviceAccess?(user: UserSnapshot, deviceId: string | null): unknown;
  on?(event: 'TokenRevoked', listener: LogoutListener): unknown;
  off?(event: 'TokenRevoked', listener: LogoutListener): unknown;
}
type SocketUserEvent = 'UserUpdated' | 'UserLockedOut' | 'UserDeleted';
interface SocketUsers {
  getUser(id: string): UserSnapshot | null | undefined | PromiseLike<UserSnapshot | null | undefined>;
  on?(event: SocketUserEvent, listener: (user: UserSnapshot) => void): unknown;
  off?(event: SocketUserEvent, listener: (user: UserSnapshot) => void): unknown;
}
interface TaskEntry { IsHidden?: boolean; Name?: unknown }
type TaskEvent = 'started' | 'progress' | 'completed';
type TaskListener = (event: { Result?: unknown }) => void;
interface SocketTasks {
  list(): readonly TaskEntry[] | PromiseLike<readonly TaskEntry[]>;
  on?(event: TaskEvent, listener: TaskListener): unknown;
  off?(event: TaskEvent, listener: TaskListener): unknown;
}
type UserDataNotifications = ConstructorParameters<typeof UserDataChangeNotifier<UserDataItem, UserDataDto>>[0];
type LibraryNotifications = ConstructorParameters<typeof LibraryChangedNotifier<MonitorEventItem, UserSnapshot>>[0];
type RefreshNotifications = ConstructorParameters<typeof RefreshProgressNotifier<UserDataItem>>[0];
type SessionSnapshotEvent = (typeof eventForces)[number][0];
type SocketSessions = Pick<SessionService, 'logActivity' | 'getSessions' | 'attachController' | 'sendMessageToAdminSessions'>
  & NotificationEventSource<SessionSnapshotEvent, SessionEvents[SessionSnapshotEvent][0]>
  & NotificationEventSource<'SessionEnded', SessionEvents['SessionEnded'][0]>
  & UserDataNotifications['sessions'] & LibraryNotifications['sessions'];

export interface WebSocketOptions {
  authentication: WebSocketAuthentication;
  matroskaProxy?: MatroskaProxySource;
  sessions: SocketSessions;
  activities?: { on(event: 'EntryCreated', listener: () => void): unknown; off(event: 'EntryCreated', listener: () => void): unknown };
  tasks?: SocketTasks;
  userData?: UserDataNotifications['userData'];
  users?: SocketUsers;
  library?: LibraryNotifications['events'] & LibraryNotifications['library'] & RefreshNotifications['library'];
  refreshes?: RefreshNotifications['refreshes'];
  localization: Pick<Localization, 'negotiate' | 'run'>;
  configuration?: { IsStartupWizardCompleted?: boolean; LibraryUpdateDuration?: number | string | null };
  baseUrl?: string;
  onError?: (error: unknown) => unknown;
  runBackground?: RunNotification;
  clock?: () => number;
  getNetworkConfiguration?(): Pick<NetworkConfiguration, 'BaseUrl'>;
  network?: Pick<NetworkService, 'getRequestInfo' | 'shouldAllowServerAccess'>;
  networkHost?: Pick<NetworkHost, 'coreStartupHasCompleted' | 'httpsRedirect'>;
  apiKeys?: { on?(event: 'revoked', listener: LogoutListener): unknown; off?(event: 'revoked', listener: LogoutListener): unknown };
  maxConnections?: number;
}

type SocketTransport = HttpServer | HttpsServer;
type SnapshotField = 'sessionSubscriptions' | 'taskSubscriptions';
interface SocketConnection extends Record<SnapshotField, Subscription[]> {
  socket: WebSocket;
  auth: SocketAuthentication;
  locale: LocalizationContext;
  remoteEndPoint: string | null;
  lastActivity: number;
  lastKeepAlive: number;
  activitySubscriptions: Subscription[];
  matroskaAuthorized?: boolean;
  embyClient?: boolean;
  player?: ReturnType<typeof embySessionEvents>;
  controller?: SocketController;
}
interface SocketController extends SessionController {
  connections: Set<SocketConnection>;
  detach?: ReturnType<SocketSessions['attachController']>;
  detachRequested?: boolean;
  detachInFlight?: Promise<void> | null;
}

export function createWebSocketServer(options: WebSocketOptions) {
  const { authentication, sessions, activities, tasks, userData, users, library, refreshes, localization, configuration = {}, baseUrl = '', onError = () => {}, runBackground = operation => operation(), clock = () => Date.now() } = options;
  const getNetworkConfiguration = options.getNetworkConfiguration ?? (() => ({ BaseUrl: baseUrl }));
  const maxConnections = options.maxConnections ?? defaultMaxConnections;
  if (!Number.isSafeInteger(maxConnections) || maxConnections < 1) throw new RangeError('The WebSocket connection limit must be positive.');
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 });
  const connections = new Set<SocketConnection>();
  let keyRevision = 0;
  const keyRevoked = (token: string) => {
    keyRevision++;
    for (const { socket, auth } of connections) {
      if (auth.IsApiKey && auth.Token === token) socket.close(1008, 'API key revoked');
    }
  };
  options.apiKeys?.on?.('revoked', keyRevoked);
  let userRevision = 0;
  const updateConnectionUser = (connection: SocketConnection, user: UserSnapshot | null) => {
    if (!user || user.Policy.IsDisabled) {
      connection.socket.close(1008, 'User access changed');
      return;
    }
    try {
      authentication.checkUserAccess?.(user, { remoteEndPoint: connection.remoteEndPoint });
      authentication.checkDeviceAccess?.(user, connection.auth.DeviceId);
    } catch {
      connection.socket.close(1008, 'User access changed');
      return;
    }
    // A role change leaves the user signed in. Retire restricted subscriptions
    // before notifying the client. Pending snapshots compare the auth object
    // again after each read, including the user-scoped Sessions projection.
    if (!user.Policy.IsAdministrator) {
      connection.taskSubscriptions.length = 0;
      connection.activitySubscriptions.length = 0;
    }
    connection.auth = { ...connection.auth, User: user, IsAdministrator: user.Policy.IsAdministrator };
    if (connection.matroskaAuthorized !== undefined) publishMatroska(connection, false);
    connection.player?.refresh();
  };
  const userChanged = (id: string, current: UserSnapshot | null) => {
    userRevision++;
    for (const connection of connections) {
      if (!connection.auth.IsApiKey && connection.auth.User && sameGuid(connection.auth.User.Id, id)) {
        updateConnectionUser(connection, current);
      }
    }
  };
  const userUpdated = (user: UserSnapshot) => userChanged(user.Id, user);
  const userDeleted = (user: UserSnapshot) => userChanged(user.Id, null);
  const tokenRevoked = (token: string, reason?: 'logout') => {
    userRevision++;
    for (const { socket, auth } of connections) {
      if (auth.IsApiKey || auth.Token !== token) continue;
      // SessionManager.Logout disposes the controller using normal closure.
      // Forced revocation and account policy changes remain policy failures.
      if (reason === 'logout') socket.close(1000, 'System Shutdown');
      else socket.close(1008, 'User access changed');
    }
  };
  authentication.on?.('TokenRevoked', tokenRevoked);
  users?.on?.('UserUpdated', userUpdated);
  // Automatic lockout persists IsDisabled through a separate event. Apply the
  // same access change to connected clients and upgrades already in flight.
  users?.on?.('UserLockedOut', userUpdated);
  users?.on?.('UserDeleted', userDeleted);
  const transports = new Set<SocketTransport>();
  const connecting = new Set<Promise<void>>();
  const detaching = new Set<Promise<void>>();
  const upgradeRequests = new Set<Promise<void>>();
  const upgradeSockets = new Set<Duplex>();
  const pendingSends = new Set<Promise<void>>();
  const pendingSnapshots = new Set<Promise<void>>();
  const controllers = new Map<string, SocketController>();
  let accepting = true;
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let taskEndedTail: Promise<void> = Promise.resolve();
  let activityTail: Promise<void> = Promise.resolve();
  const report = (error: unknown) => {
    try { void Promise.resolve(onError(error)).catch(() => {}); }
    catch { /* WebSocket error reporting cannot poison the shared send tail. */ }
  };
  const reportSocketError = (error: unknown) => {
    if (!clientDisconnectCodes.has(failureProperty(error, 'code'))) report(error);
  };
  const requestControllerDetach = (controller: SocketController) => {
    controller.detachRequested = true;
    if (controller.detachInFlight) return;
    const completion = Promise.withResolvers<void>();
    const pending = completion.promise;
    controller.detachInFlight = pending;
    detaching.add(pending);
    void (async () => {
      while (controller.detachRequested) {
        controller.detachRequested = false;
        if (controller.connections.size) return;
        try { await controller.detach?.(); }
        catch (error) { report(error); }
      }
    })().then(completion.resolve, completion.reject);
    const settled = (error?: unknown) => {
      detaching.delete(pending);
      controller.detachInFlight = null;
      if (error) report(error);
      if (controller.detachRequested) requestControllerDetach(controller);
    };
    void pending.then(() => settled(), settled);
  };
  const releaseConnection = (connection: SocketConnection) => {
    const controller = connection.controller;
    if (!controller?.connections.delete(connection) || controller.connections.size) return;
    // Native disposes its controllers during server shutdown after removing
    // their disconnect callbacks. SessionService owns the remaining sessions;
    // only an ordinary client disconnect should publish SessionEnded here.
    if (!closed) requestControllerDetach(controller);
  };
  const userDataChanges = userData ? new UserDataChangeNotifier({ userData, sessions, onError, runBackground }) : null;
  userDataChanges?.start();
  const libraryChanges = users && library?.on
    ? new LibraryChangedNotifier({ events: library, sessions, users, library,
      get configuration() { const { configuration: current = configuration } = options; return current; }, onError, runBackground })
    : null;
  libraryChanges?.start();
  const refreshProgress = refreshes?.on && library?.getCollectionFolders && Boolean(sessions.sendMessageToAdminSessions)
    ? new RefreshProgressNotifier({ refreshes, sessions, library, onError, runBackground, clock })
    : null;
  refreshProgress?.start();
  const send = (connection: SocketConnection, messageType: string, data?: unknown, messageId = randomUUID().replaceAll('-', ''),
    { signal }: { signal?: AbortSignal } = {}): Promise<void> => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (connection.socket.readyState !== WebSocket.OPEN) return Promise.resolve();
    if (connection.socket.bufferedAmount > maxBufferedBytes) {
      connection.socket.terminate();
      return Promise.resolve();
    }
    const writing = new Promise<void>((resolve, reject) => {
      const body = stringifyNativeJson({ MessageType: messageType, MessageId: messageId, Data: data });
      if (body === undefined) throw new TypeError('Expected a serialized WebSocket message.');
      connection.socket.send(body, error => error ? reject(error) : resolve());
    });
    const timer = setTimeout(() => connection.socket.terminate(), sendTimeoutMs);
    timer.unref();
    pendingSends.add(writing);
    let cancelled = false;
    const settled = () => {
      clearTimeout(timer);
      pendingSends.delete(writing);
    };
    void writing.then(settled, error => {
      settled();
      // A cancelled HTTP waiter does not own the still-active socket write.
      // Keep its eventual transport failure visible to the transport owner.
      if (cancelled) report(error);
    });
    if (!signal) return writing;
    return new Promise<void>((resolve, reject) => {
      const abort = () => { cancelled = true; reject(signal.reason); };
      signal.addEventListener('abort', abort, { once: true });
      void writing.then(value => {
        signal.removeEventListener('abort', abort); resolve(value);
      }, error => { signal.removeEventListener('abort', abort); reject(error); });
      if (signal.aborted) abort();
    });
  };
  function publishMatroska(connection: SocketConnection, changed: boolean) {
    if (!options.matroskaProxy || connection.socket.readyState !== WebSocket.OPEN) return;
    const authorized = canReceiveMatroskaProxy(connection.auth);
    const previous = connection.matroskaAuthorized;
    connection.matroskaAuthorized = authorized;
    if (authorized ? previous && !changed : !previous) return;
    const data = matroskaProxyMessage(authorized ? options.matroskaProxy.current() : { mode: 'disabled' });
    void send(connection, 'MatroskaProxyChanged', data).catch(report);
  }
  const unsubscribeMatroska = options.matroskaProxy?.subscribe(() => {
    for (const connection of connections) {
      if (connection.matroskaAuthorized !== undefined) publishMatroska(connection, true);
    }
  });
  function snapshotPublisher<T>(subscriptionField: SnapshotField, type: string,
    getData: (auth: SocketAuthentication, locale: LocalizationContext, emby: boolean) => Promise<T>,
    project?: (data: T, filter: Subscription, auth: SocketAuthentication, now: number) => T) {
    const active = new WeakMap<SocketConnection, { force: boolean | null }>();
    return (force: boolean) => {
      for (const connection of connections) {
        const subscriptions = connection[subscriptionField];
        if (!subscriptions.length || connection.socket.readyState !== WebSocket.OPEN) continue;
        const running = active.get(connection);
        if (running) { running.force = Boolean(running.force || force); continue; }
        const queued: { force: boolean | null } = { force: Boolean(force) };
        active.set(connection, queued);
        const pending = Promise.resolve().then(async () => {
          try {
            // Both messages describe current state. One pending refresh per
            // connection is sufficient when a client consumes an older one.
            while (queued.force !== null && connection.socket.readyState === WebSocket.OPEN) {
              const forced = queued.force, now = clock();
              queued.force = null;
              const due = subscriptions.filter(subscription => forced || BigInt(now - subscription.lastSent) >= subscription.interval);
              if (!due.length) continue;
              const auth = connection.auth;
              let data: T;
              try { data = await localization.run(connection.locale, () => getData(auth, connection.locale, !!connection.embyClient)); }
              catch (error) {
                for (const subscription of due) unsubscribe(subscriptions, subscription);
                report(error);
                continue;
              }
              if (auth !== connection.auth) { queued.force = true; continue; }
              await Promise.all(due.filter(subscription => subscriptions.includes(subscription)).map(async subscription => {
                try {
                  await send(connection, type, project ? project(data, subscription, auth, now) : data);
                  subscription.lastSent = clock();
                }
                catch (error) { unsubscribe(subscriptions, subscription); report(error); }
              }));
            }
          } finally { active.delete(connection); }
        }).catch(report);
        pendingSnapshots.add(pending);
        void pending.then(() => pendingSnapshots.delete(pending));
      }
    };
  }
  const unsubscribe = (subscriptions: Subscription[], subscription: Subscription) => {
    const index = subscriptions.indexOf(subscription);
    if (index !== -1) subscriptions.splice(index, 1);
  };
  const publishSessions = snapshotPublisher('sessionSubscriptions', 'Sessions', async (auth, _locale, emby) => {
    const data = await sessions.getSessions(auth);
    const user = auth.User;
    const visible = !user || auth.IsApiKey || user.Policy.IsAdministrator ? data : data.filter(session => sameGuid(session.UserId, user.Id)
      || session.AdditionalUsers.some(member => sameGuid(member.UserId, user.Id)));
    return visible.map(session => playerSession(session, emby));
  }, (rows, { dashboard }, auth, now) => {
    if (!dashboard) return rows;
    const { activeWithinSeconds, includeAll, playing } = dashboard;
    return rows.filter(row => (playing === undefined || Boolean(row.NowPlayingItem) === playing)
      && (!activeWithinSeconds || activeWithinSeconds < 0 || Date.parse(row.LastActivityDate) >= now - activeWithinSeconds * 1000)
      && (includeAll !== false || sameGuid(row.UserId, auth.UserId)
        || row.AdditionalUsers.some(member => sameGuid(member.UserId, auth.UserId))));
  });
  const listeners = eventForces.map(([name, force]) => {
    const listener = (event: unknown) => {
      const immediate = typeof force === 'function' ? force(event) : force;
      publishSessions(immediate);
      if (name === 'SessionActivity') return;
      const session = failureProperty(event, 'Session') ?? failureProperty(event, 'SessionInfo');
      const id = failureProperty(session, 'Id');
      if (typeof id !== 'string' || !id) return;
      const kind = name === 'SessionEnded' ? 'ended' : name !== 'PlaybackProgress' ? 'state' : immediate ? 'progress' : 'automatic';
      for (const connection of connections) connection.player?.refresh(id, kind);
    };
    sessions.on(name, listener);
    return [name, listener] as const;
  });
  const publishTasks = snapshotPublisher('taskSubscriptions', 'ScheduledTasksInfo', async (_auth, locale) => {
    if (!tasks) throw new TypeError('Scheduled tasks are unavailable.');
    return (await tasks.list()).filter(task => task.IsHidden !== true)
      .toSorted((left, right) => String(left.Name).localeCompare(String(right.Name), locale.uiCulture));
  });
  const publishTaskEnded = (result: unknown) => {
    if (typeof sessions.sendMessageToAdminSessions !== 'function') return;
    taskEndedTail = taskEndedTail.then(() => sessions.sendMessageToAdminSessions('ScheduledTaskEnded', result)).catch(report);
  };
  const publishActivityLog = () => {
    activityTail = activityTail.then(async () => {
      const deliveries = [];
      for (const connection of connections) for (const subscription of [...connection.activitySubscriptions]) {
        if (connection.socket.readyState !== WebSocket.OPEN) continue;
        deliveries.push(Promise.resolve().then(() => localization.run(connection.locale, async () => {
          // The designated listener emits an empty array for each actual
          // entry-created event. Its interval/delay are stored, not polled.
          if (!connection.activitySubscriptions.includes(subscription)) return;
          await send(connection, 'ActivityLogEntry', []);
          subscription.lastSent = clock();
        })).catch(error => {
          const index = connection.activitySubscriptions.indexOf(subscription);
          if (index !== -1) connection.activitySubscriptions.splice(index, 1);
          report(error);
        }));
      }
      await Promise.all(deliveries);
    }).catch(report);
  };
  activities?.on('EntryCreated', publishActivityLog);
  const taskListeners: ReadonlyArray<readonly [TaskEvent, TaskListener]> = tasks?.on ? [
    ['started', () => publishTasks(true)],
    ['progress', () => publishTasks(false)],
    ['completed', event => {
      publishTasks(true);
      publishTaskEnded(event.Result);
    }]
  ] : [];
  for (const [name, listener] of taskListeners) tasks?.on?.(name, listener);
  const ended = ({ SessionInfo }: { SessionInfo: SessionInfo }) => {
    userRevision++;
    const controller = controllers.get(SessionInfo.Id);
    controllers.delete(SessionInfo.Id);
    for (const connection of controller?.connections ?? []) connection.socket.close(1000, 'System Shutdown');
  };
  sessions.on('SessionEnded', ended);
  const watch = setInterval(() => {
    for (const connection of connections) {
      const elapsed = clock() - connection.lastKeepAlive;
      if (elapsed >= 60000) connection.socket.terminate();
      else if (elapsed > 45000) send(connection, 'ForceKeepAlive', 60).catch(report);
    }
  }, 12000);
  watch.unref();

  const isOpen = (socket: WebSocket): boolean => socket.readyState === WebSocket.OPEN;
  const receiverFor = (controller: SocketController, embyOnly = false) => [...controller.connections]
    .filter(connection => isOpen(connection.socket) && (!embyOnly || connection.embyClient))
    .sort((a, b) => b.lastActivity - a.lastActivity)[0];
  const writeToPlayer = async (target: SocketConnection, ...args: Parameters<SessionController['sendMessage']>) => {
    const [type, id, data, { embyMessage, signal } = {}] = args;
    const message = target.embyClient && embyMessage ? embyMessage : { type, data };
    const payload = message.type === 'GeneralCommand' ? playerCommand(message.data, !!target.embyClient) : message.data;
    await localization.run(target.locale, () => send(target, message.type, payload, id, { signal }));
  };
  async function connected(connection: SocketConnection, request: IncomingMessage, authenticatedRevision: number, authenticatedUserRevision: number) {
    const { socket, auth, locale, remoteEndPoint } = connection;
    if (!isOpen(socket)) return;
    const prefix = baseUrl;
    const pathname = requestPath(request).slice(prefix.length);
    connection.embyClient = isEmbyClient(authentication, { request, auth, embyPath: /^\/(?:emby|mediabrowser)(?:\/|$)/iu.test(pathname) });
    try {
      if (!accepting) { socket.close(1000, 'System Shutdown'); return; }
      if (auth.IsApiKey && authenticatedRevision !== keyRevision) {
        let current: RouteAuthentication;
        try { current = await authentication.authenticate(request); }
        catch (error) {
          const status = failureProperty(error, 'status');
          if (status !== 401 && status !== 403) throw error;
          socket.close(1008, 'API key revoked');
          return;
        }
        if (!current.IsApiKey || current.Token !== auth.Token) { socket.close(1008, 'API key revoked'); return; }
        if (!isOpen(socket)) return;
      }
      // Recheck on both sides of logActivity. A second policy change during
      // authentication must not be overwritten by the older response.
      const refreshUser = async (id: string) => {
        authenticatedUserRevision = userRevision;
        let current: RouteAuthentication;
        try { current = await authentication.authenticate(request); }
        catch (error) {
          const status = failureProperty(error, 'status');
          if (status !== 401 && status !== 403) throw error;
          socket.close(1008, 'User access changed');
          return false;
        }
        if (!isOpen(socket)) return false;
        if (authenticatedUserRevision !== userRevision) return true;
        updateConnectionUser(connection, current.IsAuthenticated && !current.IsApiKey && current.User
          && sameGuid(current.User.Id, id) ? current.User : null);
        return isOpen(socket);
      };
      while (!auth.IsApiKey && auth.User && authenticatedUserRevision !== userRevision) {
        if (!await refreshUser(auth.User.Id)) return;
      }
      const session = await sessions.logActivity(connection.auth, { remoteEndPoint });
      // Runtime shutdown owns SessionService cleanup. An ordinary disconnect,
      // however, still has to attach/release the activity-created session so
      // the native detach path can end a controller-less session.
      if (closed || !accepting) {
        if (socket.readyState !== WebSocket.CLOSED) socket.close(1000, 'System Shutdown');
        return;
      }
      while (!auth.IsApiKey && auth.User && authenticatedUserRevision !== userRevision) {
        if (!await refreshUser(auth.User.Id)) return;
      }
      let controller = controllers.get(session.Id);
      if (!controller) {
        // A browser can report its capabilities before opening the socket.
        // Publish the connected event with a live receiver already attached.
        controller = { connections: new Set<SocketConnection>([connection]),
          hasConnections() { return this.connections.size > 0; },
          isActive() { return [...this.connections].some(value => value.socket.readyState === WebSocket.OPEN); },
          get supportsMediaControl() { return this.isActive(); },
          captureCommandReceiver() {
            const target = receiverFor(this);
            if (!target) return null;
            return {
              isActive: () => this.connections.has(target) && isOpen(target.socket),
              sendMessage: (...args) => writeToPlayer(target, ...args),
            };
          },
          async sendMessage(...args) {
            const target = receiverFor(this, args[3]?.embyOnly);
            if (target) await writeToPlayer(target, ...args);
          }
        };
        controller.detach = sessions.attachController(session.Id, controller);
        controllers.set(session.Id, controller);
      } else controller.connections.add(connection);
      connection.controller = controller;
      if (socket.readyState !== WebSocket.OPEN) { releaseConnection(connection); return; }
      socket.on('message', bytes => localization.run(locale, async () => {
        connection.lastActivity = clock();
        try {
          if (!('length' in bytes) || !bytes.length) { socket.close(1000); return; }
          const message = parseLosslessJson(Buffer.isBuffer(bytes) ? bytes.toString('utf8') : bytes.toString());
          if (!message || typeof message !== 'object') return;
          const rawType = field(message, 'MessageType');
          if (connection.embyClient && rawType === 'SessionEventsStart') {
            connection.player ??= embySessionEvents(sessions, { clock, report, pending: pendingSnapshots,
              auth: () => connection.auth, send: data => send(connection, 'SessionEvents', data) });
            connection.player.start(field(message, 'Data'));
            return;
          }
          if (connection.embyClient && rawType === 'SessionEventsStop') { connection.player?.stop(); return; }
          const type = enumName(rawType ?? 'ForceKeepAlive', messageTypes);
          if (type === 'KeepAlive') { connection.lastKeepAlive = clock(); await send(connection, 'KeepAlive'); }
          else if (type === 'SessionsStart') {
            const values = String(field(message, 'Data')).split(',');
            const delay = int64(values[0]?.trim()), interval = int64(values[1]?.trim());
            const dashboard = connection.embyClient && values.length > 2 ? {
              activeWithinSeconds: integerValue(values[2], 'ActiveWithinSeconds'),
              includeAll: booleanValue(values[3], 'IncludeAllSessionsIfAdmin'),
              playing: booleanValue(values[4], 'IsPlaying'),
            } : undefined;
            pushSubscription(connection.sessionSubscriptions, { delay, interval, lastSent: 0, dashboard });
          } else if (type === 'SessionsStop') connection.sessionSubscriptions.shift();
          else if (type === 'ScheduledTasksInfoStart') {
            if (!connection.auth.IsApiKey && !connection.auth.IsAdministrator) return;
            const values = String(field(message, 'Data')).split(',');
            const delay = int64(values[0]?.trim()), interval = int64(values[1]?.trim());
            pushSubscription(connection.taskSubscriptions, { delay, interval, lastSent: 0 });
          } else if (type === 'ScheduledTasksInfoStop') connection.taskSubscriptions.shift();
          else if (type === 'ActivityLogEntryStart') {
            if (!connection.auth.IsApiKey && !connection.auth.User?.Policy?.IsAdministrator) {
              throw Object.assign(new Error('Only admin users can retrieve the activity log.'), { status: 403 });
            }
            const values = String(field(message, 'Data')).split(',');
            const delay = int64(values[0]?.trim()), interval = int64(values[1]?.trim());
            pushSubscription(connection.activitySubscriptions, { delay, interval, lastSent: 0 });
          } else if (type === 'ActivityLogEntryStop') connection.activitySubscriptions.shift();
        } catch (error) { report(error); }
      }));
      await send(connection, 'ForceKeepAlive', 60);
      const windows = requestUrl(request).searchParams.getAll('matroskaWindows');
      if (accepting && windows.length === 1 && windows[0] === '1') publishMatroska(connection, true);
    } catch (error) { report(error); socket.close(1000, 'System Shutdown'); }
  }
  const handleUpgradeRequest = async (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    try {
      // Jellyfin's WebSocketHandler precedes ServerStartupMessage. Once
      // attached, upgrades use normal network and session authorization even
      // while ordinary HTTP reads still see the loading page.
      if (closed || !accepting) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return;
      }
      const url = requestUrl(request);
      if (/%00/iu.test(url.pathname)) { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
      const redirect = baseUrlRedirect(request, getNetworkConfiguration().BaseUrl);
      if (redirect !== null) {
        if (!safeHeaderValue(redirect)) { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
        socket.end('HTTP/1.1 302 Found\r\nLocation: ' + redirect + '\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); return;
      }
      const prefix = baseUrl;
      const pathname = requestPath(request);
      if (prefix && pathname.toLowerCase() !== prefix.toLowerCase() && !pathname.toLowerCase().startsWith(`${prefix.toLowerCase()}/`)) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return;
      }
      const requestInfo = options.network?.getRequestInfo(request) ?? requestNetworkInfo(request);
      const httpsRedirect = options.networkHost?.httpsRedirect(request, requestInfo);
      if (httpsRedirect) {
        if (!safeHeaderValue(httpsRedirect)) { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
        socket.end('HTTP/1.1 307 Temporary Redirect\r\nLocation: ' + httpsRedirect + '\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); return;
      }
      if (options.network && !requestIsLocal(requestInfo) && !options.network.shouldAllowServerAccess(requestInfo.remoteEndPoint)) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); return;
      }
      const authenticatedRevision = keyRevision;
      const authenticatedUserRevision = userRevision;
      const auth = await authentication.authenticate(request);
      if (!auth.IsAuthenticated) throw Object.assign(new Error('Token is required'), { status: 403 });
      if (typeof authentication.authorize === 'function') {
        const currentConfiguration = options.configuration ?? configuration;
        authentication.authorize(auth, {
          policy: 'Default',
          remoteEndPoint: requestInfo.remoteEndPoint,
          startupWizardCompleted: Boolean(currentConfiguration?.IsStartupWizardCompleted ?? true),
        });
      }
      if (closed || !accepting) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return;
      }
      const locale = localization.negotiate({ url: request.url, headers: request.headers });
      wss.handleUpgrade(request, socket, head, ws => {
        ws.on('error', reportSocketError);
        socket.off('error', reportSocketError);
        const connection: SocketConnection = { socket: ws, auth, locale, remoteEndPoint: requestInfo.remoteEndPoint,
          lastActivity: clock(), lastKeepAlive: clock(), sessionSubscriptions: [], taskSubscriptions: [], activitySubscriptions: [] };
        connections.add(connection);
        ws.once('close', () => {
          connections.delete(connection);
          connection.player?.stop();
          connection.sessionSubscriptions.length = 0;
          connection.taskSubscriptions.length = 0;
          connection.activitySubscriptions.length = 0;
          releaseConnection(connection);
        });
        if (closed || !accepting) { ws.close(1000, 'System Shutdown'); return; }
        const pending = Promise.resolve().then(() => localization.run(locale,
          () => connected(connection, request, authenticatedRevision, authenticatedUserRevision))).catch(error => {
          report(error);
          ws.close(1000, 'System Shutdown');
        });
        connecting.add(pending);
        void pending.then(() => connecting.delete(pending));
      });
    } catch (error) {
      const code = failureProperty(error, 'status'), status = code === 401 ? 403 : code ?? 500;
      if (Number(status) >= 500) report(error);
      const statuses: Readonly<Record<string, string | undefined>> = STATUS_CODES;
      const reason = statuses[String(status)] ?? 'Internal Server Error';
      socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
  };
  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', reportSocketError);
    if (connections.size + upgradeSockets.size >= maxConnections) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    upgradeSockets.add(socket);
    const pending = handleUpgradeRequest(request, socket, head);
    upgradeRequests.add(pending);
    void pending.then(() => {
      upgradeRequests.delete(pending);
      upgradeSockets.delete(socket);
    });
  };
  return {
    attach(server: SocketTransport) {
      if (!accepting || closed) throw Object.assign(new Error('WebSocket transport admission is closing.'), { code: 'closed', status: 503 });
      if (!transports.has(server)) { transports.add(server); server.on('upgrade', upgrade); }
    },
    detach(server: SocketTransport) { if (transports.delete(server)) server.off('upgrade', upgrade); },
    beginClose() { accepting = false; },
    close() {
      if (closePromise) return closePromise;
      const completion = Promise.withResolvers<void>();
      closePromise = completion.promise;
      // Reserve closePromise before socket/notifier callbacks can
      // synchronously re-enter close(), while closing the admission gate now.
      void (async () => {
        accepting = false;
        closed = true;
        clearInterval(watch);
        unsubscribeMatroska?.();
        options.apiKeys?.off?.('revoked', keyRevoked);
        users?.off?.('UserUpdated', userUpdated);
        users?.off?.('UserLockedOut', userUpdated);
        users?.off?.('UserDeleted', userDeleted);
        authentication.off?.('TokenRevoked', tokenRevoked);
        for (const server of transports) server.off('upgrade', upgrade);
        transports.clear();
        for (const socket of upgradeSockets) socket.destroy();
        for (const [name, listener] of listeners) sessions.off(name, listener);
        for (const connection of connections) connection.player?.stop();
        for (const [name, listener] of taskListeners) tasks?.off?.(name, listener);
        sessions.off('SessionEnded', ended);
        activities?.off('EntryCreated', publishActivityLog);
        const closeNotifier = (notifier: { close(): unknown } | null) => Promise.resolve().then(() => notifier?.close()).catch(report);
        const userDataClosed = closeNotifier(userDataChanges);
        const libraryClosed = closeNotifier(libraryChanges);
        const refreshProgressClosed = closeNotifier(refreshProgress);
        const drainDeadline = Promise.withResolvers<void>();
        const timeout = setTimeout(() => {
          for (const connection of connections) connection.socket.terminate();
          for (const socket of upgradeSockets) socket.destroy();
          drainDeadline.resolve();
        }, 1000);
        timeout.unref();
        // Producers are detached above, so these queues are finite. Drain every
        // accepted session/task notification while controllers still have open
        // sockets; closing connections first would silently discard queued
        // ScheduledTaskEnded messages. The same one-second deadline bounds both
        // a backpressured drain, notifier-owned lookups, and the following close
        // handshake.
        await Promise.race([
          Promise.all([
            ...pendingSnapshots,
            taskEndedTail,
            activityTail,
            ...upgradeRequests,
            ...connecting,
            userDataClosed,
            libraryClosed,
            refreshProgressClosed
          ]),
          drainDeadline.promise
        ]);
        for (const connection of connections) {
          if (connection.socket.readyState !== WebSocket.CLOSED) connection.socket.close(1000, 'System Shutdown');
        }
        await new Promise<void>(resolve => wss.close(() => resolve()));
        await Promise.allSettled([...pendingSends]);
        await Promise.race([Promise.all([...detaching]), drainDeadline.promise]);
        clearTimeout(timeout);
      })().then(completion.resolve, completion.reject);
      return closePromise;
    }
  };
}
