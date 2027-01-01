import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readAuthorization } from '../core/authorization.js';
import { ThumbnailTickets } from './thumbnail-tickets.js';
import type { AuthorizationInfo } from '../core/authorization.js';
import { domainError, nativeGuid, wireGuid, nativeDate, wireDate, equalsIgnoreCase, scheduleAllowed,
  normalizeMembers, permissionNames } from './native.js';
import type { UserAccessSchedule, UserPermission, UserPolicy } from './native.js';
import { isDefaultLocalNetwork } from './network.js';
import { isPluginAuthentication } from '../plugins/account-provider.js';
import { operationFailure } from '../core/operation-failure.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { DeviceDatabase, DeviceRow } from './device-contracts.js';
import type { SessionAuthentication, SessionInfo, SessionUser } from '../sessions/session-contracts.js';
import type { SessionCapabilities } from '../sessions/binding.js';

export interface AuthenticatedUser extends SessionUser {
  Username: string;
  Password?: string | null;
  RowVersion?: bigint;
  AccessSchedules?: readonly UserAccessSchedule[] | null;
  Permissions: readonly { Kind: number; Value: boolean }[];
  Policy: UserPolicy;
}

export interface RequestAuthentication<User extends AuthenticatedUser = AuthenticatedUser> extends AuthorizationInfo {
  User: User | null | undefined;
  UserId: string;
  IsApiKey: boolean;
  IsAdministrator: boolean;
}
type AuthorizationSubject<User extends AuthenticatedUser> = RequestAuthentication<User> | (AuthorizationInfo & { IsAuthenticated: false });

interface AuthorizationOptions {
  signal?: AbortSignal;
  remoteEndPoint?: string | null;
  ignoreParentalControl?: boolean;
}

interface PolicyOptions extends AuthorizationOptions {
  policy?: string | readonly string[];
  startupWizardCompleted?: boolean;
  requiredPermission?: number | null;
}

type AuthorizationField = 'Client' | 'DeviceId' | 'Device' | 'Version';
type AuthorizationInput = Readonly<Partial<Record<AuthorizationField, unknown>>>;

export interface AuthenticationResult<Dto> {
  User: Dto;
  SessionInfo: SessionInfo;
  AccessToken: string;
  ServerId: string;
}

interface AuthenticationUsers<Database extends DeviceDatabase, User extends AuthenticatedUser, Dto> {
  authentication?: { revokeUserTokens(userId: unknown, exceptToken?: string | null): Promise<void> };
  getDeviceCapabilities?: (deviceId: string | null) => { SupportsPersistentIdentifier?: boolean };
  loadUser(database: Database, userId: string): Promise<User | null | undefined>;
  canAccessDevice?(user: NoInfer<User>, deviceId: string | null): boolean;
  authenticateUser(
    username: unknown, password: unknown, options: { remoteEndPoint?: string | null; isUserSession: boolean; signal?: AbortSignal }
  ): Promise<User | null | undefined>;
  authenticationValid?(authenticated: NoInfer<User>, current: NoInfer<User>): boolean;
  getUser(userId: string): Promise<User | null | undefined>;
  getUserDto(user: NoInfer<User>, administration?: boolean, includeSubtitlePermissions?: boolean): Dto;
}

interface AuthenticationOptions<Database extends DeviceDatabase, User extends AuthenticatedUser, Dto> {
  store: PostgresStore<Database>;
  users: AuthenticationUsers<Database, User, Dto>;
  sessions?: {
    getDeviceCapabilities(deviceId: string | null): SessionCapabilities;
    countUserSessions(userId: string, options: { excludingDeviceId: string }): number;
    endByDevice(deviceId: string, userId?: string | null): unknown;
    endByToken?(token: string): unknown;
    logActivity(authentication: SessionAuthentication, options: { remoteEndPoint?: string | null }): Promise<SessionInfo>;
  };
  activities?: {
    authenticationFailed(username: unknown, remoteEndPoint?: string | null): unknown;
    authenticationSucceeded(result: AuthenticationResult<Dto>): unknown;
  };
  serverId: string;
  serverName?: string;
  serverVersion?: string;
  enableLegacyAuthorization?: boolean;
  isLocalNetwork?: (address: string | null | undefined) => boolean;
  now?: () => Date;
  logger?: { error?: (error: unknown, message: string) => unknown };
}

function requireAuthorization(input: AuthorizationInput, message: (field: AuthorizationField) => string) {
  const required = (field: AuthorizationField): string => {
    const value = input[field];
    if (typeof value !== 'string' || !value) throw domainError(400, message(field));
    return value;
  };
  return { ...input, Client: required('Client'), DeviceId: required('DeviceId'), Device: required('Device'), Version: required('Version') };
}

const empty = (value: string | null) => !value || !value.trim();
const zeroGuid = '00000000000000000000000000000000';
const policyNames = [
  'Default', 'RequiresElevation', 'IgnoreParentalControl', 'FirstTimeSetupOrDefault', 'FirstTimeSetupOrElevated',
  'FirstTimeSetupOrIgnoreParentalControl', 'LiveTvAccess', 'LiveTvManagement', 'CollectionManagement',
  'LyricManagement', 'SubtitleManagement', 'Download', 'SyncPlayHasAccess', 'SyncPlayCreateGroup',
  'SyncPlayJoinGroup', 'SyncPlayIsInGroup',
] as const;
export type AuthorizationPolicy = typeof policyNames[number];
const authorizationPolicies: ReadonlySet<string> = new Set(policyNames);
export function isAuthorizationPolicy(value: unknown): value is AuthorizationPolicy {
  return typeof value === 'string' && authorizationPolicies.has(value);
}

export class AuthenticationService<Database extends DeviceDatabase, User extends AuthenticatedUser, Dto> extends EventEmitter<{
  AuthenticationResult: [result: AuthenticationResult<Dto>];
  TokenRevoked: [token: string, reason?: 'logout'];
}> {
  declare readonly store: PostgresStore<Database>;
  declare readonly users: AuthenticationUsers<Database, User, Dto>;
  declare readonly sessions: AuthenticationOptions<Database, User, Dto>['sessions'];
  declare readonly activities: AuthenticationOptions<Database, User, Dto>['activities'];
  declare readonly serverId: string;
  declare readonly serverName: string;
  declare readonly serverVersion: string;
  declare readonly enableLegacyAuthorization: boolean;
  declare readonly isLocalNetwork: NonNullable<AuthenticationOptions<Database, User, Dto>['isLocalNetwork']>;
  declare readonly now: () => Date;
  declare readonly logger: NonNullable<AuthenticationOptions<Database, User, Dto>['logger']>;
  declare syncPlay?: { isUserActive(userId: string): boolean };
  #loginTails = new Map<string, Promise<unknown>>();
  #thumbnails = new ThumbnailTickets();
  #passwordLogins = new Map<string, { expires: number; stamp: string }>();

  #passwordStamp(user: AuthenticatedUser, remote?: string | null) {
    const provider = user.Policy.AuthenticationProviderId;
    // Local passwords already have a persisted credential stamp. Last-activity
    // updates must not consume the five-minute confirmation window. Delegated
    // password changes leave the local hash untouched and advance RowVersion.
    const revision = isPluginAuthentication(provider) ? user.RowVersion?.toString() : undefined;
    return createHash('sha256').update(JSON.stringify([user.Id, user.Password, provider,
      user.Username, revision, remote])).digest('hex');
  }

  consumePasswordLogin(token: string, user: AuthenticatedUser, remote?: string | null) {
    const login = this.#passwordLogins.get(token);
    this.#passwordLogins.delete(token);
    return Boolean(login && login.expires > this.now().getTime() && login.stamp === this.#passwordStamp(user, remote));
  }
  constructor({ store, users, sessions, activities, serverId, serverName = 'MediaManager', serverVersion = '13.0.0',
    enableLegacyAuthorization = false, isLocalNetwork = isDefaultLocalNetwork, now = () => new Date(),
    logger = { error() {} } }: Partial<AuthenticationOptions<Database, User, Dto>> = {}) {
    super();
    if (!store || !users || !serverId) throw new TypeError('AuthenticationService requires store, users and serverId.');
    Object.assign(this, { store, users, sessions, activities, serverId, serverName, serverVersion, enableLegacyAuthorization, isLocalNetwork, now, logger });
    users.authentication = this;
    if (sessions?.getDeviceCapabilities) users.getDeviceCapabilities = deviceId => sessions.getDeviceCapabilities(deviceId);
  }

  read(request: Parameters<typeof readAuthorization>[0]) {
    return readAuthorization(request, { enableLegacyAuthorization: this.enableLegacyAuthorization });
  }

  async authenticate(request: Parameters<typeof readAuthorization>[0],
    { skipDeviceUpdate = false }: { skipDeviceUpdate?: boolean } = {}): Promise<RequestAuthentication<User>> {
    const auth: RequestAuthentication<User> = { ...this.read(request), User: null, UserId: zeroGuid, IsApiKey: false, IsAdministrator: false };
    const token = auth.Token;
    if (!token) return auth;
    const selected = await this.store.run(database => this.#authenticateToken(database, auth, token, false, skipDeviceUpdate), {
      readOnly: true, isolation: 'repeatable-read'
    });
    // An activity or device change needs the writer boundary. Re-read the
    // token and user there so a concurrent revocation or disable is visible.
    const result = selected ?? await this.store.transaction(database => this.#authenticateToken(database, auth, token, true, skipDeviceUpdate));
    if (!result.IsAuthenticated) throw domainError(401, 'Invalid token.');
    if (result.User?.Policy.IsDisabled) throw domainError(401, 'User account has been disabled.');
    if (result.User) this.checkDeviceAccess(result.User, result.DeviceId);
    return result;
  }

  thumbnailSigner(auth: AuthorizationInfo, scope: string, width: number) {
    return this.#thumbnails.signer(auth, scope, width, this.now());
  }

  async authenticateThumbnail(tag: string, scope: string, ticks: number, current: AuthorizationInfo) {
    const ticket = this.#thumbnails.inspect(tag, scope, ticks, this.now());
    if (!ticket) return;
    // An explicit credential always takes precedence. Do not retry an expired
    // or foreign credential with the original viewer's grant.
    if (current.Token) {
      if (!ticket.matches(current)) return;
      return { width: ticket.width };
    }
    const token = await this.store.run(async database => {
      const where = { Id: ticket.id };
      if (ticket.apiKey) {
        const [key] = await database.rows('ApiKeys', { where, columns: ['AccessToken'], limit: 1 });
        if (key && ticket.verify(key.AccessToken)) return key.AccessToken;
      } else {
        const [device] = await database.rows('Devices', { where, columns: ['AccessToken', 'UserId'], limit: 1 });
        if (device && ticket.verify(device.AccessToken, wireGuid(device.UserId))) return device.AccessToken;
      }
    }, { readOnly: true });
    if (!token) return;
    const auth = await this.authenticate({ query: new URLSearchParams({ ApiKey: token }) }, { skipDeviceUpdate: true });
    if (!ticket.matches(auth)) return;
    return { width: ticket.width, auth };
  }

  #authenticateToken(database: Database, auth: RequestAuthentication<User>, token: string, writeDevice: true, skipDeviceUpdate?: boolean): Promise<RequestAuthentication<User>>;
  #authenticateToken(database: Database, auth: RequestAuthentication<User>, token: string, writeDevice: false, skipDeviceUpdate?: boolean): Promise<RequestAuthentication<User> | null>;
  async #authenticateToken(database: Database, auth: RequestAuthentication<User>, token: string, writeDevice: boolean, skipDeviceUpdate = false) {
    const device = (await database.rows('Devices', { where: { AccessToken: token }, limit: 1 }))[0];
    if (device) {
      const result = { ...auth, IsAuthenticated: true };
      if (!result.Client?.trim()) result.Client = device.AppName;
      result.DeviceId = device.DeviceId;
      const canUpdate = !skipDeviceUpdate && !result.Client.toLowerCase().includes('chromecast');
      const changes: Partial<Pick<DeviceRow, 'DeviceName' | 'AppVersion' | 'DateLastActivity'>> = {};
      if (!result.Device?.trim()) result.Device = device.DeviceName;
      else if (canUpdate && !equalsIgnoreCase(result.Device, device.DeviceName)) changes.DeviceName = result.Device;
      if (!result.Version?.trim()) result.Version = device.AppVersion;
      else if (canUpdate && !equalsIgnoreCase(result.Version, device.AppVersion)) changes.AppVersion = result.Version;
      const now = this.now();
      if (!skipDeviceUpdate && now.getTime() - Date.parse(wireDate(device.DateLastActivity) ?? '') > 180000) changes.DateLastActivity = nativeDate(now);
      if (Object.keys(changes).length) {
        if (!writeDevice) return null;
        await database.update('Devices', { Id: device.Id, AccessToken: token }, changes);
      }
      result.User = await this.users.loadUser(database, device.UserId);
      result.UserId = result.User ? wireGuid(result.User.Id) : zeroGuid;
      result.IsAdministrator = result.User?.Policy.IsAdministrator ?? false;
      if (result.User) this.#thumbnails.attach(result, device.Id, result.UserId);
      return result;
    }
    const key = (await database.rows('ApiKeys', { where: { AccessToken: token }, limit: 1 }))[0];
    if (!key) return auth;
    const result = { ...auth, IsAuthenticated: true, IsApiKey: true, IsAdministrator: true, Client: key.Name,
      Token: key.AccessToken, DeviceId: empty(auth.DeviceId) ? this.serverId : auth.DeviceId,
      Device: empty(auth.Device) ? this.serverName : auth.Device, Version: empty(auth.Version) ? this.serverVersion : auth.Version };
    this.#thumbnails.attach(result, key.Id);
    return result;
  }

  checkUserAccess(user: User | null | undefined, { remoteEndPoint, ignoreParentalControl = false }: AuthorizationOptions = {}) {
    if (!user) throw domainError(403, 'Forbidden');
    if (user.Policy.IsDisabled) throw domainError(403, 'Forbidden');
    if (!this.isLocalNetwork(remoteEndPoint) && !user.Policy.EnableRemoteAccess) throw domainError(403, 'Forbidden');
    if (!user.Policy.IsAdministrator && !ignoreParentalControl && !scheduleAllowed(user, this.now())) throw domainError(403, 'Forbidden');
    return true;
  }

  checkDeviceAccess(user: User, deviceId: string | null) {
    if (this.users.canAccessDevice?.(user, deviceId) === false) {
      throw domainError(403, 'User is not allowed access from this device.');
    }
  }

  authorize(auth: AuthorizationSubject<User> | null | undefined, {
    policy = 'Default', remoteEndPoint, startupWizardCompleted = true, requiredPermission
  }: PolicyOptions = {}) {
    if (Array.isArray(policy)) {
      if (!policy.length) throw domainError(403, '');
      for (const requirement of policy) {
        if (!isAuthorizationPolicy(requirement)) throw domainError(403, '');
        this.authorize(auth, { policy: requirement, remoteEndPoint, startupWizardCompleted, requiredPermission });
      }
      return true;
    }
    if (!isAuthorizationPolicy(policy)) throw domainError(403, '');
    const firstTimeSetup = policy.startsWith('FirstTimeSetup');
    if (firstTimeSetup && !startupWizardCompleted) {
      if (auth?.IsAuthenticated && !auth.IsApiKey && auth.User) this.checkUserAccess(auth.User, { remoteEndPoint, ignoreParentalControl: true });
      return true;
    }
    if (!auth?.IsAuthenticated) throw domainError(401, '');
    if (policy === 'RequiresElevation') {
      if (!auth.IsAdministrator) throw domainError(403, '');
      if (!auth.IsApiKey && (!auth.User || auth.User.Policy.IsDisabled)) throw domainError(403, 'Forbidden');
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
    if (!auth.User) throw domainError(403, 'Forbidden');
    this.checkUserAccess(auth.User, { remoteEndPoint, ignoreParentalControl: firstTimeSetup || policy.includes('IgnoreParentalControl') });
    if (policy === 'LiveTvAccess' && !auth.IsAdministrator && !auth.User.Policy.EnableLiveTvAccess) throw domainError(403, '');
    if (policy === 'LiveTvManagement' && !auth.IsAdministrator && !auth.User.Policy.EnableLiveTvManagement) throw domainError(403, '');
    if (policy === 'CollectionManagement' && !auth.IsAdministrator && !auth.User.Policy.EnableCollectionManagement) throw domainError(403, '');
    // Native's policy projection omits these flags. Use persisted permissions.
    if ((policy === 'LyricManagement' || policy === 'SubtitleManagement') && !auth.IsAdministrator) {
      const permissionName: UserPermission = policy === 'LyricManagement' ? 'EnableLyricManagement' : 'EnableSubtitleManagement';
      if (!auth.User.Permissions.some(permission => permission.Kind === permissionNames.indexOf(permissionName) && permission.Value)) {
        throw domainError(403, '');
      }
    }
    if (policy === 'Download' && !auth.IsAdministrator && !auth.User.Policy.EnableContentDownloading) throw domainError(403, '');
    if (policy === 'FirstTimeSetupOrElevated' && !auth.IsAdministrator) throw domainError(403, '');
    if (requiredPermission != null && !auth.User.Permissions.some(permission => permission.Value && permission.Kind === requiredPermission)) throw domainError(403, '');
    return true;
  }

  #serializeLogin<Result>(key: string, operation: () => Result | PromiseLike<Result>): Promise<Result> {
    const previous = this.#loginTails.get(key) ?? Promise.resolve();
    const task = previous.then(operation);
    const settled = task.catch(() => {});
    this.#loginTails.set(key, settled);
    void settled.finally(() => { if (this.#loginTails.get(key) === settled) this.#loginTails.delete(key); });
    return task;
  }

  async login(request: unknown, authorization: AuthorizationInput, { remoteEndPoint, signal }: AuthorizationOptions = {}) {
    const input = normalizeMembers(request, { Username: null, Pw: null });
    const client = requireAuthorization(authorization, field => `Value cannot be null or empty. (Parameter '${field}')`);
    const user = await this.users.authenticateUser(input.Username, input.Pw, { remoteEndPoint, isUserSession: true, signal });
    if (!user) {
      await this.activities?.authenticationFailed(input.Username, remoteEndPoint);
      throw domainError(401, 'Invalid username or password entered.');
    }
    return this.#serializeLogin(user.Id, async () => {
      const current = typeof this.users.getUser === 'function' ? await this.users.getUser(user.Id) : user;
      if (!current || current.Policy.IsDisabled || current.Password !== user.Password ||
          this.users.authenticationValid?.(user, current) === false) {
        throw domainError(401, 'Invalid username or password entered.');
      }
      const session = await this.#createSession(current, client, { remoteEndPoint, responseUser: user });
      // Emby Web hides its current-password field. Only a recent password login
      // can substitute for it, once, on the same connection identity and credential.
      if (client.Client.toLowerCase() === 'emby web' && input.Pw &&
          (current.Password || isPluginAuthentication(current.Policy.AuthenticationProviderId))) {
        const now = this.now().getTime();
        for (const [token, login] of this.#passwordLogins) {
          if (login.expires > now && this.#passwordLogins.size < 1024) break;
          this.#passwordLogins.delete(token);
        }
        this.#passwordLogins.set(session.AccessToken, { expires: now + 300_000, stamp: this.#passwordStamp(current, remoteEndPoint) });
      }
      return session;
    });
  }

  async authenticateDirect(userId: unknown, authorization: AuthorizationInput, review?: import('./quick-connect-service.js').QuickConnectReview) {
    const client = requireAuthorization(authorization, field => `${field} is required.`);
    const id = nativeGuid(userId);
    return this.#serializeLogin(id, async () => {
      const user = id === '00000000-0000-0000-0000-000000000000' ? null : await this.users.getUser(id);
      if (!user) throw domainError(400, 'Invalid username');
      // Check inside the same per-user login queue that rotates a previous
      // device token. A stale approval must leave that session untouched.
      if (review) review.check(this.users.getUserDto(user, review.administration, review.includeSubtitlePermissions));
      return this.#createSession(user, client, {});
    });
  }

  async #createSession(user: User, authorization: ReturnType<typeof requireAuthorization>, {
    remoteEndPoint, responseUser = user
  }: AuthorizationOptions & { responseUser?: User }): Promise<AuthenticationResult<Dto>> {
    if (!user || user.Policy.IsDisabled) throw domainError(401, 'Invalid username or password entered.');
    this.checkDeviceAccess(user, authorization.DeviceId);
    const count = this.sessions?.countUserSessions(user.Id, { excludingDeviceId: authorization.DeviceId }) ?? 0;
    const maxSessions = user.MaxActiveSessions ?? 0;
    if (maxSessions >= 1 && count >= maxSessions) throw domainError(403, 'User is at their maximum number of sessions.');
    const existing = await this.store.run(database => database.rows('Devices', {
      where: { UserId: user.Id, DeviceId: authorization.DeviceId },
      columns: ['Id', 'UserId', 'DeviceId', 'AccessToken'],
    }));
    for (const previous of existing) {
      try {
        await this.store.transaction(database => database.delete('Devices', { Id: previous.Id }));
        await this.#finishRevocations([previous]);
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
        this.#notifyTokenRevoked(device.AccessToken);
      }
      catch (cleanup) { errors.push(cleanup); }
      try { await this.sessions?.endByToken?.(device.AccessToken); }
      catch (cleanup) { errors.push(cleanup); }
      throw operationFailure(errors, 'Authentication and session cleanup failed.');
    }
  }

  async logout(token: string | null | undefined) {
    if (!token) throw domainError(400, 'Access token is required.');
    const device = await this.store.transaction(async database => {
      const device = (await database.rows('Devices', { where: { AccessToken: token }, limit: 1 }))[0];
      if (!device) return;
      // Both Web sign-out requests can authenticate before either commits.
      // Only the transaction that removes the original token owns revocation.
      const removed = await database.delete('Devices', { Id: device.Id, AccessToken: token });
      return removed === 1n ? device : undefined;
    }, { isolation: 'read-committed' });
    if (device) await this.#finishRevocations([device], 'logout');
    else await this.sessions?.endByToken?.(token);
  }

  async revokeUserTokens(userId: unknown, exceptToken?: string | null) {
    const normalizedUserId = nativeGuid(userId);
    return this.#serializeLogin(normalizedUserId, async () => {
      const devices = await this.store.transaction(async database => {
        const rows = (await database.rows('Devices', {
          where: { UserId: normalizedUserId }, columns: ['Id', 'UserId', 'DeviceId', 'AccessToken'],
        })).filter(device => !equalsIgnoreCase(exceptToken, device.AccessToken));
        for (const device of rows) {
          await database.delete('Devices', { Id: device.Id });
        }
        return rows;
      });
      await this.#finishRevocations(devices);
    });
  }
  notifyTokenRevoked(token: string) {
    this.#notifyTokenRevoked(token);
  }
  #notifyTokenRevoked(token: string, reason?: 'logout') {
    this.#passwordLogins.delete(token);
    const failures: unknown[] = [];
    for (const listener of this.rawListeners('TokenRevoked')) {
      try { listener.call(this, token, reason); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw operationFailure(failures, 'Token revocation notification failed.');
  }
  async #finishRevocations(devices: readonly Pick<DeviceRow, 'UserId' | 'DeviceId' | 'AccessToken'>[], reason?: 'logout') {
    const failures: unknown[] = [];
    for (const device of devices) {
      try { this.#notifyTokenRevoked(device.AccessToken, reason); } catch (error) { failures.push(error); }
    }
    for (const device of devices) {
      // Scope device session termination to the revoked user so other users on a shared device stay active.
      try { await this.sessions?.endByDevice(device.DeviceId, device.UserId ?? null); } catch (error) { failures.push(error); }
      try { await this.sessions?.endByToken?.(device.AccessToken); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw operationFailure(failures, 'Revoked session cleanup failed.');
  }
}
