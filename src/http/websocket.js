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
import { baseUrlRedirect, requestIsLocal, requestNetworkInfo, requestPath, requestUrl } from '../network/http-request.js';

const messageTypes = ['ForceKeepAlive', 'GeneralCommand', 'UserDataChanged', 'Sessions', 'Play', 'SyncPlayCommand', 'SyncPlayGroupUpdate', 'Playstate', 'RestartRequired', 'ServerShuttingDown', 'ServerRestarting', 'LibraryChanged', 'UserDeleted', 'UserUpdated', 'SeriesTimerCreated', 'TimerCreated', 'SeriesTimerCancelled', 'TimerCancelled', 'RefreshProgress', 'ScheduledTaskEnded', 'PackageInstallationCancelled', 'PackageInstallationFailed', 'PackageInstallationCompleted', 'PackageInstalling', 'PackageUninstalled', 'ActivityLogEntry', 'ScheduledTasksInfo', 'ActivityLogEntryStart', 'ActivityLogEntryStop', 'SessionsStart', 'SessionsStop', 'ScheduledTasksInfoStart', 'ScheduledTasksInfoStop', 'KeepAlive'];
const eventForces = { SessionStarted: true, SessionEnded: true, PlaybackStart: true, PlaybackStopped: true, PlaybackProgress: event => !event.IsAutomated, CapabilitiesChanged: true, SessionActivity: false };
const field = (value, name) => value[name];
const maxSubscriptionsPerType = 32;
const defaultMaxConnections = 512;
const maxBufferedBytes = 64 * 1024 * 1024;
const sendTimeoutMs = 10000;
const clientDisconnectCodes = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ERR_STREAM_PREMATURE_CLOSE']);
const safeHeaderValue = value => typeof value === 'string' && !/[\r\n\u0000]/u.test(value);
const pushSubscription = (list, entry) => {
  if (list.length >= maxSubscriptionsPerType) list.shift();
  list.push(entry);
};

export function createWebSocketServer(options) {
  const { authentication, sessions, activities, tasks, userData, users, library, refreshes, localization, configuration = {}, baseUrl = '', onError = () => {}, runBackground = operation => operation(), clock = () => Date.now() } = options;
  const getNetworkConfiguration = options.getNetworkConfiguration ?? (() => ({ BaseUrl: baseUrl }));
  const maxConnections = options.maxConnections ?? defaultMaxConnections;
  if (!Number.isSafeInteger(maxConnections) || maxConnections < 1) throw new RangeError('The WebSocket connection limit must be positive.');
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 });
  const connections = new Set();
  let keyRevision = 0;
  const keyRevoked = token => {
    keyRevision++;
    for (const { socket, auth } of connections) {
      if (auth.IsApiKey && auth.Token === token) socket.close(1008, 'API key revoked');
    }
  };
  options.apiKeys?.on?.('revoked', keyRevoked);
  let userRevision = 0;
  const updateConnectionUser = (connection, user) => {
    if (!user || user.Policy.IsDisabled || Boolean(connection.auth.User.Policy.IsAdministrator) !== Boolean(user.Policy.IsAdministrator)) {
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
    connection.auth = { ...connection.auth, User: user, IsAdministrator: user.Policy.IsAdministrator };
  };
  const userChanged = (id, current) => {
    userRevision++;
    for (const connection of connections) {
      if (!connection.auth.IsApiKey && connection.auth.User && sameGuid(connection.auth.User.Id, id)) {
        updateConnectionUser(connection, current);
      }
    }
  };
  const userUpdated = user => userChanged(user.Id, user);
  const userDeleted = user => userChanged(user.Id, null);
  const tokenRevoked = token => {
    userRevision++;
    for (const { socket, auth } of connections) {
      if (!auth.IsApiKey && auth.Token === token) socket.close(1008, 'User access changed');
    }
  };
  authentication.on?.('TokenRevoked', tokenRevoked);
  users?.on?.('UserUpdated', userUpdated);
  // Automatic lockout persists IsDisabled through a separate event. Apply the
  // same access change to connected clients and upgrades already in flight.
  users?.on?.('UserLockedOut', userUpdated);
  users?.on?.('UserDeleted', userDeleted);
  const transports = new Set();
  const connecting = new Set();
  const detaching = new Set();
  const upgradeRequests = new Set();
  const upgradeSockets = new Set();
  const pendingSends = new Set();
  const pendingSnapshots = new Set();
  const controllers = new Map();
  let accepting = true;
  let closed = false;
  let closePromise;
  let taskEndedTail = Promise.resolve();
  let activityTail = Promise.resolve();
  const report = error => {
    try { void Promise.resolve(onError(error)).catch(() => {}); }
    catch { /* WebSocket error reporting cannot poison the shared send tail. */ }
  };
  const reportSocketError = error => {
    if (!clientDisconnectCodes.has(error?.code)) report(error);
  };
  const requestControllerDetach = controller => {
    controller.detachRequested = true;
    if (controller.detachInFlight) return;
    const completion = Promise.withResolvers();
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
    const settled = error => {
      detaching.delete(pending);
      controller.detachInFlight = null;
      if (error) report(error);
      if (controller.detachRequested) requestControllerDetach(controller);
    };
    void pending.then(() => settled(), settled);
  };
  const releaseConnection = connection => {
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
  const refreshProgress = refreshes?.on && library?.getCollectionFolders && sessions.sendMessageToAdminSessions
    ? new RefreshProgressNotifier({ refreshes, sessions, library, onError, runBackground, clock })
    : null;
  refreshProgress?.start();
  const send = (connection, messageType, data, messageId = randomUUID().replaceAll('-', ''), { signal } = {}) => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (connection.socket.readyState !== WebSocket.OPEN) return Promise.resolve();
    if (connection.socket.bufferedAmount > maxBufferedBytes) {
      connection.socket.terminate();
      return Promise.resolve();
    }
    const writing = new Promise((resolve, reject) => {
      connection.socket.send(stringifyNativeJson({ MessageType: messageType, MessageId: messageId, Data: data }), error => error ? reject(error) : resolve());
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
    return new Promise((resolve, reject) => {
      const abort = () => { cancelled = true; reject(signal.reason); };
      signal.addEventListener('abort', abort, { once: true });
      void writing.then(value => {
        signal.removeEventListener('abort', abort); resolve(value);
      }, error => { signal.removeEventListener('abort', abort); reject(error); });
      if (signal.aborted) abort();
    });
  };
  function snapshotPublisher(subscriptionField, type, getData) {
    const active = new WeakMap();
    return force => {
      for (const connection of connections) {
        const subscriptions = connection[subscriptionField];
        if (!subscriptions.length || connection.socket.readyState !== WebSocket.OPEN) continue;
        const running = active.get(connection);
        if (running) { running.force = Boolean(running.force || force); continue; }
        const queued = { force: Boolean(force) };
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
              let data;
              try { data = await localization.run(connection.locale, () => getData(auth, connection.locale)); }
              catch (error) {
                for (const subscription of due) unsubscribe(subscriptions, subscription);
                report(error);
                continue;
              }
              if (auth !== connection.auth) { queued.force = true; continue; }
              await Promise.all(due.filter(subscription => subscriptions.includes(subscription)).map(async subscription => {
                try { await send(connection, type, data); subscription.lastSent = clock(); }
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
  const unsubscribe = (subscriptions, subscription) => {
    const index = subscriptions.indexOf(subscription);
    if (index !== -1) subscriptions.splice(index, 1);
  };
  const publishSessions = snapshotPublisher('sessionSubscriptions', 'Sessions', async auth => {
    const data = await sessions.getSessions(auth);
    if (!auth.User || auth.IsApiKey || auth.User.Policy.IsAdministrator) return data;
    return data.filter(session => sameGuid(session.UserId, auth.User.Id)
      || session.AdditionalUsers.some(user => sameGuid(user.UserId, auth.User.Id)));
  });
  const listeners = Object.entries(eventForces).map(([name, force]) => {
    const listener = event => publishSessions(typeof force === 'function' ? force(event) : force);
    sessions.on(name, listener);
    return [name, listener];
  });
  const publishTasks = snapshotPublisher('taskSubscriptions', 'ScheduledTasksInfo', async (_auth, locale) =>
    (await tasks.list()).filter(task => task.IsHidden !== true)
      .toSorted((left, right) => String(left.Name).localeCompare(String(right.Name), locale.uiCulture)));
  const publishTaskEnded = result => {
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
  const taskListeners = tasks?.on ? [
    ['started', () => publishTasks(true)],
    ['progress', () => publishTasks(false)],
    ['completed', event => {
      publishTasks(true);
      publishTaskEnded(event.Result);
    }]
  ] : [];
  for (const [name, listener] of taskListeners) tasks.on(name, listener);
  const ended = ({ SessionInfo }) => {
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

  async function connected(connection, request, authenticatedRevision, authenticatedUserRevision) {
    const { socket, auth, locale, remoteEndPoint } = connection;
    if (socket.readyState !== WebSocket.OPEN) return;
    const prefix = baseUrl;
    const pathname = requestPath(request).slice(prefix.length);
    connection.embyClient = isEmbyClient(authentication, { request, auth, embyPath: /^\/(?:emby|mediabrowser)(?:\/|$)/iu.test(pathname) });
    try {
      if (!accepting) { socket.close(1000, 'System Shutdown'); return; }
      if (auth.IsApiKey && authenticatedRevision !== keyRevision) {
        let current;
        try { current = await authentication.authenticate(request); }
        catch (error) {
          if (error.status !== 401 && error.status !== 403) throw error;
          socket.close(1008, 'API key revoked');
          return;
        }
        if (!current.IsApiKey || current.Token !== auth.Token) { socket.close(1008, 'API key revoked'); return; }
        if (socket.readyState !== WebSocket.OPEN) return;
      }
      while (!auth.IsApiKey && auth.User && authenticatedUserRevision !== userRevision) {
        authenticatedUserRevision = userRevision;
        let current;
        try { current = await authentication.authenticate(request); }
        catch (error) {
          if (error.status !== 401 && error.status !== 403) throw error;
          socket.close(1008, 'User access changed');
          return;
        }
        if (socket.readyState !== WebSocket.OPEN) return;
        updateConnectionUser(connection, current.IsAuthenticated && !current.IsApiKey && current.User
          && sameGuid(current.User.Id, auth.User.Id) ? current.User : null);
        if (socket.readyState !== WebSocket.OPEN) return;
      }
      const session = await sessions.logActivity(connection.auth, { remoteEndPoint });
      // Runtime shutdown owns SessionService cleanup. An ordinary disconnect,
      // however, still has to attach/release the activity-created session so
      // the native detach path can end a controller-less session.
      if (closed || !accepting) {
        if (socket.readyState !== WebSocket.CLOSED) socket.close(1000, 'System Shutdown');
        return;
      }
      let controller = controllers.get(session.Id);
      if (!controller) {
        controller = { connections: new Set(),
          hasConnections() { return this.connections.size > 0; },
          isActive() { return [...this.connections].some(value => value.socket.readyState === WebSocket.OPEN); },
          get supportsMediaControl() { return this.isActive(); },
          async sendMessage(type, id, data, { embyMessageType, signal } = {}) {
            const target = [...this.connections].filter(value => value.socket.readyState === WebSocket.OPEN).sort((a, b) => b.lastActivity - a.lastActivity)[0];
            if (target) await localization.run(target.locale, () => send(target, target.embyClient && embyMessageType || type, data, id, { signal }));
          }
        };
        controller.detach = sessions.attachController(session.Id, controller);
        controllers.set(session.Id, controller);
      }
      controller.connections.add(connection);
      connection.controller = controller;
      if (socket.readyState !== WebSocket.OPEN) { releaseConnection(connection); return; }
      socket.on('message', bytes => localization.run(locale, async () => {
        connection.lastActivity = clock();
        try {
          if (!bytes.length) { socket.close(1000); return; }
          const message = parseLosslessJson(bytes.toString('utf8'));
          if (!message || typeof message !== 'object') return;
          const type = enumName(field(message, 'MessageType') ?? 'ForceKeepAlive', messageTypes);
          if (type === 'KeepAlive') { connection.lastKeepAlive = clock(); await send(connection, 'KeepAlive'); }
          else if (type === 'SessionsStart') {
            const values = String(field(message, 'Data')).split(',');
            const delay = int64(values[0]?.trim()), interval = int64(values[1]?.trim());
            pushSubscription(connection.sessionSubscriptions, { delay, interval, lastSent: 0 });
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
    } catch (error) { report(error); socket.close(1000, 'System Shutdown'); }
  }
  const handleUpgradeRequest = async (request, socket, head) => {
    try {
      if (closed || !accepting || (options.networkHost && !options.networkHost.coreStartupHasCompleted)) {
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
      if (closed || !accepting || (options.networkHost && !options.networkHost.coreStartupHasCompleted)) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return;
      }
      const locale = localization.negotiate({ url: request.url, headers: request.headers });
      wss.handleUpgrade(request, socket, head, ws => {
        ws.on('error', reportSocketError);
        socket.off('error', reportSocketError);
        const connection = { socket: ws, auth, locale, remoteEndPoint: requestInfo.remoteEndPoint,
          lastActivity: clock(), lastKeepAlive: clock(), sessionSubscriptions: [], taskSubscriptions: [], activitySubscriptions: [] };
        connections.add(connection);
        ws.once('close', () => {
          connections.delete(connection);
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
      const status = error.status === 401 ? 403 : error.status ?? 500;
      if (status >= 500) report(error);
      const reason = STATUS_CODES[status] ?? 'Internal Server Error';
      socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
  };
  const upgrade = (request, socket, head) => {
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
    attach(server) {
      if (!accepting || closed) throw Object.assign(new Error('WebSocket transport admission is closing.'), { code: 'closed', status: 503 });
      if (!transports.has(server)) { transports.add(server); server.on('upgrade', upgrade); }
    },
    detach(server) { if (transports.delete(server)) server.off('upgrade', upgrade); },
    beginClose() { accepting = false; },
    close() {
      if (closePromise) return closePromise;
      const completion = Promise.withResolvers();
      closePromise = completion.promise;
      // Reserve closePromise before socket/notifier callbacks can
      // synchronously re-enter close(), while closing the admission gate now.
      void (async () => {
        accepting = false;
        closed = true;
        clearInterval(watch);
        options.apiKeys?.off?.('revoked', keyRevoked);
        users?.off?.('UserUpdated', userUpdated);
        users?.off?.('UserLockedOut', userUpdated);
        users?.off?.('UserDeleted', userDeleted);
        authentication.off?.('TokenRevoked', tokenRevoked);
        for (const server of transports) server.off('upgrade', upgrade);
        transports.clear();
        for (const socket of upgradeSockets) socket.destroy();
        for (const [name, listener] of listeners) sessions.off(name, listener);
        for (const [name, listener] of taskListeners) tasks.off?.(name, listener);
        sessions.off('SessionEnded', ended);
        activities?.off('EntryCreated', publishActivityLog);
        const closeNotifier = notifier => Promise.resolve().then(() => notifier?.close()).catch(report);
        const userDataClosed = closeNotifier(userDataChanges);
        const libraryClosed = closeNotifier(libraryChanges);
        const refreshProgressClosed = closeNotifier(refreshProgress);
        const drainDeadline = Promise.withResolvers();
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
        await new Promise(resolve => wss.close(resolve));
        await Promise.allSettled([...pendingSends]);
        await Promise.race([Promise.all([...detaching]), drainDeadline.promise]);
        clearTimeout(timeout);
      })().then(completion.resolve, completion.reject);
      return closePromise;
    }
  };
}
