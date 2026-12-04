import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readAuthorization } from '../core/authorization.js';
import { domainError, nativeGuid, wireGuid, nativeDate, wireDate, equalsIgnoreCase, scheduleAllowed,
  normalizeMembers, permissionNames } from './native.js';
import { isDefaultLocalNetwork } from './network.js';
import { operationFailure } from '../core/operation-failure.js';

const empty = value => !value || !value.trim();
const zeroGuid = '00000000000000000000000000000000';
const authorizationPolicies = new Set([
  'Default', 'RequiresElevation', 'IgnoreParentalControl', 'FirstTimeSetupOrDefault', 'FirstTimeSetupOrElevated',
  'FirstTimeSetupOrIgnoreParentalControl', 'LiveTvAccess', 'LiveTvManagement', 'CollectionManagement',
  'LyricManagement', 'SubtitleManagement', 'Download', 'SyncPlayHasAccess', 'SyncPlayCreateGroup',
  'SyncPlayJoinGroup', 'SyncPlayIsInGroup',
]);

export class AuthenticationService extends EventEmitter {
  #loginTails = new Map();
  constructor({ store, users, sessions, activities, serverId, serverName = 'MediaManager', serverVersion = '13.0.0',
    enableLegacyAuthorization = false, isLocalNetwork = isDefaultLocalNetwork, now = () => new Date(),
    logger = { error() {} } } = {}) {
    super();
    if (!store || !users || !serverId) throw new TypeError('AuthenticationService requires store, users and serverId.');
    Object.assign(this, { store, users, sessions, activities, serverId, serverName, serverVersion, enableLegacyAuthorization, isLocalNetwork, now, logger });
    users.authentication = this;
    if (sessions?.getDeviceCapabilities) users.getDeviceCapabilities = deviceId => sessions.getDeviceCapabilities(deviceId);
  }

  read(request) { return readAuthorization(request, { enableLegacyAuthorization: this.enableLegacyAuthorization }); }

  async authenticate(request) {
    const auth = { ...this.read(request), User: null, UserId: zeroGuid, IsApiKey: false, IsAdministrator: false };
    if (!auth.Token) return auth;
    const selected = await this.store.run(database => this.#authenticateToken(database, auth, false), {
      readOnly: true, isolation: 'repeatable-read'
    });
    // An activity or device change needs the writer boundary. Re-read the
    // token and user there so a concurrent revocation or disable is visible.
    const result = selected ?? await this.store.transaction(database => this.#authenticateToken(database, auth, true));
    if (!result.IsAuthenticated) throw domainError(401, 'Invalid token.');
    if (result.User?.Policy.IsDisabled) throw domainError(401, 'User account has been disabled.');
    if (result.User) this.checkDeviceAccess(result.User, result.DeviceId);
    return result;
  }

  async #authenticateToken(database, auth, writeDevice) {
    const device = (await database.rows('Devices', { where: { AccessToken: auth.Token }, limit: 1 }))[0];
    if (device) {
      const result = { ...auth, IsAuthenticated: true };
      if (empty(result.Client)) result.Client = device.AppName;
      result.DeviceId = device.DeviceId;
      const canUpdate = !result.Client.toLowerCase().includes('chromecast'), changes = {};
      if (empty(result.Device)) result.Device = device.DeviceName;
      else if (canUpdate && !equalsIgnoreCase(result.Device, device.DeviceName)) changes.DeviceName = result.Device;
      if (empty(result.Version)) result.Version = device.AppVersion;
      else if (canUpdate && !equalsIgnoreCase(result.Version, device.AppVersion)) changes.AppVersion = result.Version;
      const now = this.now();
      if (now.getTime() - Date.parse(wireDate(device.DateLastActivity)) > 180000) changes.DateLastActivity = nativeDate(now);
      if (Object.keys(changes).length) {
        if (!writeDevice) return null;
        await database.update('Devices', { Id: device.Id, AccessToken: auth.Token }, changes);
      }
      result.User = await this.users.loadUser(database, device.UserId);
      result.UserId = result.User ? wireGuid(result.User.Id) : zeroGuid;
      result.IsAdministrator = result.User?.Policy.IsAdministrator ?? false;
      return result;
    }
    const key = (await database.rows('ApiKeys', { where: { AccessToken: auth.Token }, limit: 1 }))[0];
    if (!key) return auth;
    return { ...auth, IsAuthenticated: true, IsApiKey: true, IsAdministrator: true, Client: key.Name,
      Token: key.AccessToken, DeviceId: empty(auth.DeviceId) ? this.serverId : auth.DeviceId,
      Device: empty(auth.Device) ? this.serverName : auth.Device, Version: empty(auth.Version) ? this.serverVersion : auth.Version };
  }

  checkUserAccess(user, { remoteEndPoint, ignoreParentalControl = false } = {}) {
    if (!user) throw domainError(403, 'Forbidden');
    if (!this.isLocalNetwork(remoteEndPoint) && !user.Policy.EnableRemoteAccess) throw domainError(403, 'Forbidden');
    if (!user.Policy.IsAdministrator && !ignoreParentalControl && !scheduleAllowed(user, this.now())) throw domainError(403, 'Forbidden');
    return true;
  }

  checkDeviceAccess(user, deviceId) {
    if (this.users.canAccessDevice?.(user, deviceId) === false) {
      throw domainError(403, 'User is not allowed access from this device.');
    }
  }

  authorize(auth, { policy = 'Default', remoteEndPoint, startupWizardCompleted = true, requiredPermission } = {}) {
    if (Array.isArray(policy)) {
      for (const requirement of policy) this.authorize(auth, { policy: requirement, remoteEndPoint, startupWizardCompleted, requiredPermission });
      return true;
    }
    if (!authorizationPolicies.has(policy)) throw domainError(403, '');
    const firstTimeSetup = policy.startsWith('FirstTimeSetup');
    if (firstTimeSetup && !startupWizardCompleted) {
      if (auth?.IsAuthenticated && !auth.IsApiKey && auth.User) this.checkUserAccess(auth.User, { remoteEndPoint, ignoreParentalControl: true });
      return true;
    }
    if (!auth?.IsAuthenticated) throw domainError(401, '');
    if (policy === 'RequiresElevation') {
      if (!auth.IsAdministrator) throw domainError(403, '');
      return true;
    }
    // DefaultAuthorizationHandler also handles derived requirements: API keys
    // and administrators succeed there before SyncPlayAccessHandler is applied.
    if (policy.startsWith('SyncPlay') && !auth.IsApiKey && !auth.IsAdministrator) {
      const access = auth.User?.Policy.SyncPlayAccess;
      const active = this.syncPlay?.isUserActive(auth.UserId) ?? false;
      const canJoin = access === 'CreateAndJoinGroups' || access === 'JoinGroups';
      if (!auth.User || !canJoin && !active
        || policy === 'SyncPlayCreateGroup' && access !== 'CreateAndJoinGroups'
        || policy === 'SyncPlayJoinGroup' && !canJoin
        || policy === 'SyncPlayIsInGroup' && !active) throw domainError(403, '');
    }
    if (auth.IsApiKey) return true;
    this.checkUserAccess(auth.User, { remoteEndPoint, ignoreParentalControl: firstTimeSetup || policy.includes('IgnoreParentalControl') });
    if (policy === 'LiveTvAccess' && !auth.IsAdministrator && !auth.User.Policy.EnableLiveTvAccess) throw domainError(403, '');
    if (policy === 'LiveTvManagement' && !auth.IsAdministrator && !auth.User.Policy.EnableLiveTvManagement) throw domainError(403, '');
    if (policy === 'CollectionManagement' && !auth.IsAdministrator && !auth.User.Policy.EnableCollectionManagement) throw domainError(403, '');
    // Native's policy projection omits these flags. Use persisted permissions.
    if (['LyricManagement', 'SubtitleManagement'].includes(policy) && !auth.IsAdministrator
      && !auth.User.Permissions.some(permission => permission.Kind === permissionNames.indexOf('Enable' + policy) && permission.Value)) throw domainError(403, '');
    if (policy === 'Download' && !auth.IsAdministrator && !auth.User.Policy.EnableContentDownloading) throw domainError(403, '');
    if (policy === 'FirstTimeSetupOrElevated' && !auth.IsAdministrator) throw domainError(403, '');
    if (requiredPermission != null && !auth.User.Permissions.some(permission => permission.Value && permission.Kind === requiredPermission)) throw domainError(403, '');
    return true;
  }

  #serializeLogin(key, operation) {
    const previous = this.#loginTails.get(key) ?? Promise.resolve();
    const task = previous.then(operation);
    const settled = task.catch(() => {});
    this.#loginTails.set(key, settled);
    void settled.finally(() => { if (this.#loginTails.get(key) === settled) this.#loginTails.delete(key); });
    return task;
  }

  async login(request, authorization, { remoteEndPoint } = {}) {
    const input = normalizeMembers(request, { Username: null, Pw: null });
    for (const field of ['Client', 'DeviceId', 'Device', 'Version']) if (typeof authorization[field] !== 'string' || !authorization[field]) throw domainError(400, `Value cannot be null or empty. (Parameter '${field}')`);
    let user;
    try { user = await this.users.authenticateUser(input.Username, input.Pw, { remoteEndPoint, isUserSession: true }); }
    catch (error) {
      if (error?.status === 401) await this.activities?.authenticationFailed(input.Username, remoteEndPoint);
      throw error;
    }
    if (!user) await this.activities?.authenticationFailed(input.Username, remoteEndPoint);
    if (!user) throw domainError(401, 'Invalid username or password entered.');
    return this.#serializeLogin(user.Id, async () => {
      const current = typeof this.users.getUser === 'function' ? await this.users.getUser(user.Id) : user;
      if (!current || current.Policy.IsDisabled || current.Password !== user.Password) {
        throw domainError(401, 'Invalid username or password entered.');
      }
      return this.#createSession(current, authorization, { remoteEndPoint, responseUser: user });
    });
  }

  async authenticateDirect(userId, authorization) {
    for (const field of ['Client', 'DeviceId', 'Device', 'Version']) {
      if (typeof authorization[field] !== 'string' || !authorization[field]) throw domainError(400, `${field} is required.`);
    }
    const id = nativeGuid(userId);
    return this.#serializeLogin(id, async () => {
      const user = id === '00000000-0000-0000-0000-000000000000' ? null : await this.users.getUser(id);
      if (!user) throw domainError(400, 'Invalid username');
      return this.#createSession(user, authorization, {});
    });
  }

  async #createSession(user, authorization, { remoteEndPoint, responseUser = user }) {
    if (!user || user.Policy.IsDisabled) throw domainError(401, 'Invalid username or password entered.');
    this.checkDeviceAccess(user, authorization.DeviceId);
    const count = this.sessions?.countUserSessions(user.Id, { excludingDeviceId: authorization.DeviceId }) ?? 0;
    if (user.MaxActiveSessions >= 1 && count >= user.MaxActiveSessions) throw domainError(403, 'User is at their maximum number of sessions.');
    const existing = await this.store.run(database => database.rows('Devices', {
      where: { UserId: user.Id, DeviceId: authorization.DeviceId },
      columns: ['Id', 'DeviceId', 'AccessToken'],
    }));
    for (const previous of existing) {
      try {
        await this.store.transaction(database => database.delete('Devices', { Id: previous.Id }));
        this.emit('TokenRevoked', previous.AccessToken);
        await this.sessions?.endByDevice(previous.DeviceId, user.Id);
        await this.sessions?.endByToken?.(previous.AccessToken);
      } catch (error) {
        this.logger.error?.(error, 'Error while logging out existing session.');
      }
    }
    const date = nativeDate(this.now());
    const device = await this.store.transaction(database => database.insert('Devices', {
      UserId: user.Id, AppName: authorization.Client, AppVersion: authorization.Version,
      DeviceName: authorization.Device, DeviceId: authorization.DeviceId,
      AccessToken: randomUUID().replaceAll('-', ''), DateCreated: date, DateModified: date,
      DateLastActivity: date, IsActive: false,
    }));
    const auth = { ...authorization, Token: device.AccessToken, User: user, UserId: wireGuid(user.Id),
      IsAuthenticated: true, IsApiKey: false, IsAdministrator: user.Policy.IsAdministrator };
    try {
      if (!this.sessions) throw new Error('A SessionService is required for authentication.');
      const session = await this.sessions.logActivity(auth, { remoteEndPoint });
      const result = { User: this.users.getUserDto(responseUser), SessionInfo: session, AccessToken: device.AccessToken, ServerId: this.serverId };
      this.emit('AuthenticationResult', result);
      await this.activities?.authenticationSucceeded(result);
      return result;
    } catch (error) {
      const errors = [error];
      try {
        await this.store.transaction(database => database.delete('Devices', { Id: device.Id }));
        this.emit('TokenRevoked', device.AccessToken);
      }
      catch (cleanup) { errors.push(cleanup); }
      try { await this.sessions?.endByToken?.(device.AccessToken); }
      catch (cleanup) { errors.push(cleanup); }
      throw operationFailure(errors, 'Authentication and session cleanup failed.');
    }
  }

  async logout(token) {
    if (!token) throw domainError(400, 'Access token is required.');
    const device = await this.store.transaction(async database => {
      const device = (await database.rows('Devices', { where: { AccessToken: token }, limit: 1 }))[0];
      if (device) await database.delete('Devices', { Id: device.Id });
      return device;
    });
    if (device) {
      this.emit('TokenRevoked', device.AccessToken);
      await this.sessions?.endByDevice(device.DeviceId, device.UserId);
    }
    await this.sessions?.endByToken?.(token);
  }

  async revokeUserTokens(userId, exceptToken) {
    const normalizedUserId = nativeGuid(userId);
    return this.#serializeLogin(normalizedUserId, async () => {
      const devices = await this.store.transaction(async database => {
        const rows = (await database.rows('Devices', {
          where: { UserId: normalizedUserId }, columns: ['Id', 'DeviceId', 'AccessToken'],
        })).filter(device => !equalsIgnoreCase(exceptToken, device.AccessToken));
        for (const device of rows) {
          await database.delete('Devices', { Id: device.Id });
        }
        return rows;
      });
      for (const device of devices) this.emit('TokenRevoked', device.AccessToken);
      for (const device of devices) {
        await this.sessions?.endByDevice(device.DeviceId, normalizedUserId);
        await this.sessions?.endByToken?.(device.AccessToken);
      }
    });
  }

}
