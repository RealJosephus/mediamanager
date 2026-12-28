import { nativeTextBytes, decodeNativeTextBytes, nativeTextOrdinalIgnoreCaseKey } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { authenticatePassword, createPasswordHash, deriveUnavailablePassword, pendingPasswordUpgrade } from '../core/password.js';
import { isPluginAuthentication, type HostedAuthenticationProvider } from '../plugins/account-provider.js';
import { nativeShadowViewIdentity, nativeUserViewIdentity } from '../library/identity.js';
import { md5Guid } from '../core/identity.js';
import { quoteIdentifier, tableDefinition } from '../database/model.js';
import { findPostgresCultureCollation } from '../library/postgres-search-provider.js';
import { queryNamePrefixes } from '../database/postgres-name-prefixes.js';
import { AUTHENTICATION_PROVIDER, PASSWORD_RESET_PROVIDER, permissionNames, preferenceNames, configurationFields,
  configurationPreferences, policyPreferences, guidPreferences, subtitleModes, syncPlayModes, days, unratedItems,
  domainError, upperInvariant, nativeGuid, wireGuid, nativeDate, wireDate, enumValue, enumName, equalsIgnoreCase,
  defaultPermissions, defaultConfiguration, defaultPolicy, normalizeMembers, validateUsername, matchesUsernamePattern, scheduleAllowed } from './native.js';
import { isDefaultLocalNetwork } from './network.js';
import { embyUserFields, playbackPreferences, readEmbyPreferenceList, readEmbyPreferences, splitTrackPreferences,
  writeEmbyPreferences, type EmbyPreferences } from './emby-preferences.js';
import { projectSubtitlePermissions, subtitlePermissions, writeSubtitlePermissions, type SubtitlePermissions } from './subtitle-permissions.js';
import { copyPlaybackData } from './user-data-copy.js';
import { copyHomeSections } from './emby-home-sections.js';
import { clrTrim } from '../metadata/whitespace.js';
import { failureProperty } from '../core/operation-failure.js';
import type { CastReceiverApplication } from '../core/server-configuration-store.js';
import type { UserConfiguration, UserPermission, UserPolicy, UserPreference } from './native.js';
import type { UserDatabase, UserImageRow, UserRelations, UserRow, UserSnapshot, UserStore } from './user-contracts.js';

interface UserListOptions {
  emby?: boolean;
  isHidden?: boolean | null;
  isDisabled?: boolean | null;
  publicOnly?: boolean;
  deviceId?: string | null;
  remoteEndPoint?: string | null;
  startupWizardCompleted?: boolean;
}

interface CandidateUserOptions extends Pick<UserListOptions, 'isHidden' | 'isDisabled' | 'publicOnly'> {
  page?: UserPage;
  authorizedDeviceId?: string | null;
  requireRemoteAccess?: boolean;
  culture: string;
}
interface UserPage {
  startIndex: number;
  limit?: number;
  searchTerm?: string;
  lowerBound?: string;
  sortBy?: string;
  descending: boolean;
}

type UserEvent = 'UserCreated' | 'UserUpdated' | 'UserDeleted' | 'UserLockedOut' | 'UserPasswordChanged';
type UserWithRelations = UserRow & UserRelations;
const userColumns = tableDefinition('Users').columns.map(column => column.name);
function persistedUserState(user: UserWithRelations) {
  const rows = <Row extends { Id: number }>(values: readonly Row[]) => values
    .map(row => ({ ...row })).sort((left, right) => left.Id - right.Id);
  const fields: Record<string, unknown> = Object(user);
  return {
    columns: userColumns.map(name => fields[name]), Permissions: rows(user.Permissions),
    Preferences: rows(user.Preferences), AccessSchedules: rows(user.AccessSchedules),
    ProfileImage: user.ProfileImage && { ...user.ProfileImage },
  };
}
type UserImage = Pick<UserImageRow, 'Path' | 'LastModified'>;

interface UserServiceOptions {
  authenticationProviders?: () => readonly HostedAuthenticationProvider[];
  logger?: Pick<Console, 'info'>;
  store?: UserStore;
  serverId?: string;
  activities?: { userEvent(type: UserEvent, user: UserSnapshot | null): unknown };
  isLocalNetwork?: (address: string | null | undefined) => boolean;
  now?: () => Date;
  getDeviceCapabilities?: (deviceId: string | null) => { SupportsPersistentIdentifier?: boolean };
  getImageTag?: (user: UserSnapshot) => string | null;
  castReceiverApplications?: readonly (CastReceiverApplication | null)[];
  getCulture?: () => string;
  deleteExtensionState?: (database: UserDatabase, user: UserSnapshot) => unknown;
}

function castReceiverId(application: CastReceiverApplication | null) {
  if (application === null) throw new TypeError("Cannot read properties of null (reading 'Id')");
  return application.Id;
}

async function userSelection(database: UserDatabase, {
  isHidden,
  isDisabled,
  publicOnly,
  authorizedDeviceId = null,
  requireRemoteAccess = false,
  culture,
  page,
}: CandidateUserOptions) {
  const parameters: (number | Buffer)[] = [];
  const permission = (name: UserPermission, expected: boolean) => {
    parameters.push(permissionNames.indexOf(name));
    const exists = `EXISTS (SELECT 1 FROM "Permissions" p WHERE p."UserId" = u."Id" AND p."Kind" = $${parameters.length} AND p."Value" = TRUE)`;
    return expected ? exists : `NOT ${exists}`;
  };
  const predicates = [];
  if (publicOnly) {
    predicates.push(permission('IsHidden', false), permission('IsDisabled', false));
  } else {
    if (typeof isHidden === 'boolean') predicates.push(permission('IsHidden', isHidden));
    if (typeof isDisabled === 'boolean') predicates.push(permission('IsDisabled', isDisabled));
  }
  if (requireRemoteAccess) predicates.push(permission('EnableRemoteAccess', true));
  if (authorizedDeviceId !== null) {
    parameters.push(preferenceNames.indexOf('EnabledDevices'));
    const preferenceKind = `$${parameters.length}`;
    parameters.push(nativeTextOrdinalIgnoreCaseKey(authorizedDeviceId));
    const deviceKey = `$${parameters.length}`;
    predicates.push(`(${permission('IsAdministrator', true)} OR ${permission('EnableAllDevices', true)} OR EXISTS (
      SELECT 1 FROM "Preferences" device_preference
      CROSS JOIN LATERAL unnest(string_to_array(COALESCE(${nativeTextSql(database.schemaName).projection('device_preference."Value"')}, ''), ',')) enabled("DeviceId")
      WHERE device_preference."UserId" = u."Id" AND device_preference."Kind" = ${preferenceKind}
        AND ${nativeTextSql(database.schemaName).ordinalIgnoreCaseKey(nativeTextSql(database.schemaName).fromProjection('enabled."DeviceId"'))} = ${deviceKey}
    ))`);
  }
  const collation = await findPostgresCultureCollation(database, culture);
  const username = nativeTextSql(database.schemaName).projection('u."Username"');
  const locale = ' COLLATE ' + quoteIdentifier(collation.Schema) + '.' + quoteIdentifier(collation.Name);
  const order = username + locale;
  const text = (value: string) => nativeTextSql(database.schemaName).projection('$' + parameters.push(nativeTextBytes(value)) + '::bytea');
  if (page?.searchTerm) predicates.push(`strpos(lower(${username}), lower(${text(page.searchTerm)})) > 0`);
  if (page?.lowerBound) predicates.push(`lower(${username})${locale} >= lower(${text(page.lowerBound)})`);
  const from = 'FROM "Users" u' + (predicates.length ? ' WHERE ' + predicates.join(' AND ') : '');
  return { username, order, from, parameters };
}

async function candidateUserIds(database: UserDatabase, options: CandidateUserOptions) {
  const { page } = options;
  const { order, from, parameters } = await userSelection(database, options);
  if (page) {
    const direction = page.descending ? 'DESC' : 'ASC';
    const sort = page.sortBy === 'lastactivitydate' ? 'u."LastActivityDate"' : page.sortBy === 'lastlogindate' ? 'u."LastLoginDate"' : order;
    parameters.push(page.startIndex);
    const offset = '$' + parameters.length;
    const limit = page.limit === undefined ? 'ALL' : '$' + parameters.push(page.limit);
    const result = await database.client.query<{ Id: Buffer | null; total: number }>(`WITH matched AS (
      SELECT u."Id", row_number() OVER (ORDER BY ${sort} ${direction}, u."Username", u."Id") AS position
      ${from}
    ) SELECT totals.total, page."Id" FROM (SELECT count(*)::int AS total FROM matched) totals
      LEFT JOIN (SELECT * FROM matched ORDER BY position LIMIT ${limit} OFFSET ${offset}) page ON true ORDER BY page.position`, parameters);
    return { ids: result.rows.flatMap(row => row.Id ? [decodeNativeTextBytes(row.Id)] : []), total: result.rows[0].total };
  }
  const result = await database.client.query<{ Id: Buffer }>('SELECT u."Id" ' + from
    + ' ORDER BY ' + order + ', u."Username", u."Id"', parameters);
  return { ids: result.rows.map(row => decodeNativeTextBytes(row.Id)), total: result.rows.length };
}

async function creationState(database: UserDatabase, normalizedUsername: string) {
  const result = await database.client.query<{ duplicate: boolean; maximum: bigint }>(`SELECT
    EXISTS (SELECT 1 FROM "Users" WHERE "NormalizedUsername" = $1) AS duplicate,
    COALESCE(MAX("InternalId"), 0::bigint) AS maximum
    FROM "Users"`, [nativeTextBytes(normalizedUsername)]);
  return { duplicate: result.rows[0].duplicate, maximum: result.rows[0].maximum };
}

interface CreationTemplate { source: string; policy: boolean; configuration: boolean; data: boolean }
const blockedAccessPreferences = ['BlockedChannels', 'BlockedMediaFolders'] as const;
type AccountCheck = (current: UserSnapshot) => void;
interface PolicyUpdateOptions {
  currentToken?: string | null;
  editBlockedAccess?: boolean;
  embySubtitlePolicy?: { download: boolean | undefined; remove: boolean | undefined };
  storedSubtitlePermissions?: SubtitlePermissions;
  check?: AccountCheck;
}

async function insertUser(database: UserDatabase, name: string, permissions = defaultPermissions(), template?: CreationTemplate) {
  const state = await creationState(database, upperInvariant(name));
  if (state.duplicate) throw domainError(400, `A user with the name '${name}' already exists.`);
  const defaults = Object.fromEntries(tableDefinition('Users').columns.map(column => [column.name,
    column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'INTEGER' ? 0 : '']));
  const row = Object.assign(defaults, { Id: nativeGuid(randomUUID()), Username: name, NormalizedUsername: upperInvariant(name),
    Password: null, AuthenticationProviderId: AUTHENTICATION_PROVIDER, PasswordResetProviderId: PASSWORD_RESET_PROVIDER,
    InternalId: state.maximum + 1n,
    EnableUserPreferenceAccess: true, HidePlayedInLatest: true, RememberAudioSelections: true,
    RememberSubtitleSelections: true, EnableNextEpisodeAutoPlay: true, PlayDefaultAudioTrack: true, RowVersion: 0n });
  const preferences = new Map<number, string>();
  let subtitleGrants: SubtitlePermissions | undefined;
  const original = template && await database.rows('Users', { where: { Id: nativeGuid(template.source) }, limit: 1 }).then(rows => rows[0]);
  if (template && !original) throw domainError(404, 'Source user not found.');
  if (template && original) {
    // Only copy selected settings. Credentials, admin status, lockout state and
    // device sessions always belong to the newly created identity.
    const fields: (keyof UserRow)[] = [], kinds = new Set<number>();
    if (template.policy) {
      fields.push('MaxParentalRatingScore', 'MaxParentalRatingSubScore', 'EnableUserPreferenceAccess',
        'RemoteClientBitrateLimit', 'LoginAttemptsBeforeLockout', 'MaxActiveSessions', 'SyncPlayAccess');
      for (const key of [...policyPreferences, ...blockedAccessPreferences]) kinds.add(preferenceNames.indexOf(key));
      const entries = await database.rows('Permissions', { where: { UserId: original.Id } });
      subtitleGrants = subtitlePermissions(entries);
      for (const entry of entries) {
        const key = permissionNames[entry.Kind];
        if (key && key !== 'IsAdministrator') permissions[key] = entry.Value;
      }
    }
    if (template.configuration) {
      fields.push(...configurationFields, 'CastReceiverId');
      for (const key of Object.values(configurationPreferences)) kinds.add(preferenceNames.indexOf(key));
    }
    Object.assign(row, Object.fromEntries(fields.map(key => [key, original[key]])));
    if (kinds.size) for (const entry of await database.rows('Preferences', { where: { UserId: original.Id }, whereIn: { Kind: [...kinds] } })) {
      preferences.set(entry.Kind, entry.Value);
    }
  }
  await database.insert('Users', row);
  await database.insertBatch('Permissions', Object.entries(permissions).map(([name, Value]) => ({
    UserId: row.Id, Kind: permissionNames.findIndex(permission => permission === name), Value, RowVersion: 0n,
  })));
  if (subtitleGrants) await writeSubtitlePermissions(database, row.Id, [], subtitleGrants);
  await database.insertBatch('Preferences', preferenceNames.map((_name, Kind) => ({
    UserId: row.Id, Kind, Value: preferences.get(Kind) ?? '', RowVersion: 0n,
  })));
  if (template && original) {
    if (template.policy) {
      const schedules = await database.rows('AccessSchedules', { where: { UserId: original.Id } });
      await database.insertBatch('AccessSchedules', schedules.map(({ DayOfWeek, StartHour, EndHour }) =>
        ({ DayOfWeek, StartHour, EndHour, UserId: row.Id })));
    }
    if (template.configuration) {
      await database.client.query(`INSERT INTO ${quoteIdentifier(database.schemaName)}."CustomItemDisplayPreferences"
        ("UserId", "ItemId", "Client", "Key", "Value")
        SELECT $2::bytea, "ItemId", "Client", "Key", "Value" FROM ${quoteIdentifier(database.schemaName)}."CustomItemDisplayPreferences"
        WHERE "UserId" = $1::bytea AND "Client" = $3::bytea`,
      [nativeTextBytes(original.Id), nativeTextBytes(row.Id), nativeTextBytes('emby-usersettings')]);
      await copyHomeSections(database, original.Id, row.Id);
      await writeEmbyPreferences(database, row.Id, await readEmbyPreferences(database, original.Id));
    }
    if (template.data) await copyPlaybackData(database, original.Id, row.Id);
  }
  return row.Id;
}

async function enabledUserSample(database: UserDatabase) {
  const disabledKind = permissionNames.indexOf('IsDisabled');
  return (await database.client.query<{ Id: Buffer }>(`SELECT u."Id" FROM "Users" u
    WHERE NOT EXISTS (SELECT 1 FROM "Permissions" p
      WHERE p."UserId" = u."Id" AND p."Kind" = $1 AND p."Value" = TRUE)
    LIMIT 2`, [disabledKind])).rows;
}

export function userImageTag(image: UserImage) {
  const match = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d):(\d\d)(?:\.(\d{1,7}))?Z?$/.exec(image.LastModified);
  if (!match || Number(match[1]) < 1) throw new TypeError('Invalid stored user image date.');
  const [, year, month, day, hour, minute, second, fraction = ''] = match;
  const milliseconds = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
  const parsed = new Date(milliseconds);
  if (!Number.isFinite(milliseconds) || parsed.getUTCFullYear() !== Number(year) || parsed.getUTCMonth() + 1 !== Number(month)
    || parsed.getUTCDate() !== Number(day) || parsed.getUTCHours() !== Number(hour)
    || parsed.getUTCMinutes() !== Number(minute) || parsed.getUTCSeconds() !== Number(second)) {
    throw new TypeError('Invalid stored user image date.');
  }
  const ticks = (BigInt(milliseconds) + 62135596800000n) * 10000n + BigInt(fraction.padEnd(7, '0'));
  return md5Guid(image.Path + ticks);
}

export class UserService extends EventEmitter<Record<UserEvent, [user: UserSnapshot | null]>> {
  #authenticationProofs = new WeakMap<UserSnapshot, HostedAuthenticationProvider>();
  #snapshots = new WeakMap<UserWithRelations, ReturnType<typeof persistedUserState>>();
  declare readonly store: UserStore;
  declare readonly serverId: string;
  declare readonly activities: UserServiceOptions['activities'];
  declare readonly isLocalNetwork: NonNullable<UserServiceOptions['isLocalNetwork']>;
  declare readonly now: () => Date;
  declare getDeviceCapabilities: NonNullable<UserServiceOptions['getDeviceCapabilities']>;
  declare readonly getImageTag: UserServiceOptions['getImageTag'];
  declare readonly configurationOptions: UserServiceOptions;
  declare authentication?: { revokeUserTokens(id: unknown, exceptToken?: string | null): Promise<void> };

  constructor(options: UserServiceOptions = {}) {
    super();
    const { store, serverId, activities, isLocalNetwork = isDefaultLocalNetwork,
      now = () => new Date(), getDeviceCapabilities = () => ({ SupportsPersistentIdentifier: true }), getImageTag } = options;
    if (!store || !serverId) throw new TypeError('UserService requires a store and serverId.');
    Object.assign(this, { store, serverId, activities, isLocalNetwork, now, getDeviceCapabilities, getImageTag, configurationOptions: options });
  }
  get castReceiverApplications() { const { castReceiverApplications = [] } = this.configurationOptions; return castReceiverApplications; }

  authenticationProviders() {
    return (this.configurationOptions.authenticationProviders?.() ?? [])
      .filter(provider => provider.admitted()).map(({ id: Id, name: Name }) => ({ Id, Name }))
      .sort((a, b) => a.Name.localeCompare(b.Name, this.configurationOptions.getCulture?.() || 'en-US') || a.Id.localeCompare(b.Id));
  }

  #provider(user: UserRow) {
    return this.configurationOptions.authenticationProviders?.().find(provider =>
      provider.admitted() && equalsIgnoreCase(provider.id, user.AuthenticationProviderId));
  }

  authenticationValid(authenticated: UserSnapshot, current: UserSnapshot) {
    if (authenticated.Id !== current.Id || !equalsIgnoreCase(authenticated.AuthenticationProviderId, current.AuthenticationProviderId)) return false;
    const proof = this.#authenticationProofs.get(authenticated);
    if (!proof) return equalsIgnoreCase(authenticated.AuthenticationProviderId, AUTHENTICATION_PROVIDER);
    return proof === this.#provider(current) && current.RowVersion === authenticated.RowVersion &&
      current.Username === authenticated.Username;
  }

  async loadUser(database: UserDatabase, id: unknown): Promise<UserSnapshot | null> {
    const normalized = nativeGuid(id);
    if (normalized === '00000000-0000-0000-0000-000000000000') throw domainError(400, "Guid can't be empty");
    return (await this.loadUsers(database, [normalized])).at(0) ?? null;
  }

  async loadUsers(database: UserDatabase, ids: readonly string[]): Promise<UserSnapshot[]> {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) return [];
    const users = await database.rows('Users', uniqueIds.length === 1
      ? { where: { Id: uniqueIds[0] }, limit: 1 }
      : { whereIn: { Id: uniqueIds } });
    if (users.length === 0) return [];
    const foundIds = users.map(user => user.Id);
    const relationOptions = () => foundIds.length === 1
      ? { where: { UserId: foundIds[0] } }
      : { whereIn: { UserId: foundIds } };
    const permissions = await database.rows('Permissions', relationOptions());
    const preferences = await database.rows('Preferences', relationOptions());
    const schedules = await database.rows('AccessSchedules', relationOptions());
    const images = await database.rows('ImageInfos', relationOptions());
    const group = <Row extends { UserId: string | null }>(rows: readonly Row[]) => {
      const result = new Map<string | null, Row[]>();
      for (const row of rows) {
        const values = result.get(row.UserId);
        if (values) values.push(row);
        else result.set(row.UserId, [row]);
      }
      return result;
    };
    const permissionRows = group(permissions);
    const preferenceRows = group(preferences);
    const scheduleRows = group(schedules);
    const imageRows = group(images);
    const byId = new Map<string, UserSnapshot>(users.map(user => {
      for (const field of ['Username', 'AuthenticationProviderId', 'PasswordResetProviderId'] as const) {
        if (user[field] == null || user[field] === '') throw domainError(400, `${field} cannot be empty.`);
      }
      const hydrated = Object.assign(user, {
        Permissions: permissionRows.get(user.Id) ?? [], Preferences: preferenceRows.get(user.Id) ?? [],
        AccessSchedules: scheduleRows.get(user.Id) ?? [], ProfileImage: imageRows.get(user.Id)?.[0] ?? null
      });
      const withPolicy = Object.assign(hydrated, { Policy: this.getPolicy(hydrated) });
      return [user.Id, Object.assign(withPolicy, { Configuration: this.getConfiguration(withPolicy) })];
    }));
    return uniqueIds.flatMap(id => {
      const user = byId.get(id);
      return user ? [user] : [];
    });
  }

  async #loadEditableUser(database: UserDatabase, id: unknown) {
    const user = await this.loadUser(database, id);
    if (user) this.#snapshots.set(user, persistedUserState(user));
    return user;
  }

  getUser(id: unknown, { embyPlayback = false } = {}) {
    return this.store.run(async database => {
      const user: UserSnapshot | null = await this.#loadEditableUser(database, id);
      if (user && embyPlayback) {
        user.playbackPreferences = playbackPreferences(user.Configuration, await readEmbyPreferences(database, user.Id));
      }
      return user;
    });
  }

  async setProfileImage(id: unknown, image: UserImage | null | undefined) {
    await this.store.transaction(async database => {
      const user = await this.loadUser(database, id);
      if (!user) throw domainError(404, 'User not found');
      if (user.ProfileImage) await database.delete('ImageInfos', { Id: user.ProfileImage.Id });
      if (image) await database.insert('ImageInfos', { UserId: user.Id, Path: image.Path, LastModified: image.LastModified });
    });
  }

  getUserByName(name: unknown) {
    if (typeof name !== 'string' || clrTrim(name) === '') throw domainError(400, 'Invalid username');
    return this.store.run(async database => {
      const row = (await database.rows('Users', { where: { NormalizedUsername: upperInvariant(name) }, columns: ['Id'], limit: 1 }))[0];
      return row ? this.#loadEditableUser(database, row.Id) : null;
    });
  }

  async saveUserSnapshot(source: UserWithRelations | null | undefined) {
    if (!source || userColumns.some(name => !Object.hasOwn(source, name)) || !(['Permissions', 'Preferences', 'AccessSchedules'] as const).every(name => Array.isArray(source[name]))
      || source.ProfileImage === undefined) throw new TypeError('Saving a user requires a complete repository snapshot.');
    const baseline = this.#snapshots.get(source);
    const saved = await this.store.transaction(async database => {
      const current = await this.loadUser(database, source.Id);
      if (!current) throw domainError(404, 'User not found');
      if (current.RowVersion !== source.RowVersion || baseline && !isDeepStrictEqual(baseline, persistedUserState(current))) {
        throw domainError(409, 'The user changed since this snapshot was read.');
      }
      const sourceColumns: Record<string, unknown> = Object(source);
      const currentColumns: Record<string, unknown> = Object(current);
      const changes: Record<string, unknown> = Object.fromEntries(userColumns
        .filter(name => name !== 'Id' && name !== 'RowVersion' && !isDeepStrictEqual(sourceColumns[name], currentColumns[name]))
        .map(name => [name, sourceColumns[name]]));
      if (Object.keys(changes).length) {
        changes.RowVersion = (BigInt(source.RowVersion) + 1n) & 4294967295n;
        if (await database.update('Users', { Id: source.Id, RowVersion: source.RowVersion }, changes) === 0n) throw domainError(409, 'The user changed during the save.');
      }
      for (const table of ['Permissions', 'Preferences'] as const) {
        const incoming = new Map(source[table].map(row => [row.Kind, row.Value]));
        for (const row of current[table]) {
          if (!incoming.has(row.Kind)) await database.delete(table, { Id: row.Id });
          else {
            const value = incoming.get(row.Kind); incoming.delete(row.Kind);
            if (!isDeepStrictEqual(value, row.Value)) await database.update(table, { Id: row.Id }, { Value: value }, { rowVersion: row.RowVersion });
          }
        }
        for (const [Kind, Value] of incoming) await database.insert(table, { UserId: current.Id, Kind, Value, RowVersion: 0n });
      }
      await database.deleteWhere('AccessSchedules', { UserId: current.Id });
      for (const row of source.AccessSchedules) await database.insert('AccessSchedules', {
        UserId: current.Id, DayOfWeek: row.DayOfWeek, StartHour: row.StartHour, EndHour: row.EndHour
      });
      if (source.ProfileImage == null) {
        if (current.ProfileImage) await database.delete('ImageInfos', { Id: current.ProfileImage.Id });
      } else if (!current.ProfileImage) await database.insert('ImageInfos', {
        UserId: current.Id, Path: source.ProfileImage.Path, LastModified: source.ProfileImage.LastModified
      });
      else {
        const { ProfileImage: image } = source;
        const { ProfileImage: before } = current;
        const keys = ['Path', 'LastModified'] as const;
        const imageChanges = Object.fromEntries(keys.filter(name => image[name] !== before[name]).map(name => [name, image[name]]));
        if (Object.keys(imageChanges).length) await database.update('ImageInfos', { Id: current.ProfileImage.Id }, imageChanges);
      }
      return this.loadUser(database, source.Id);
    }, { isolation: 'repeatable-read' });
    if (saved) {
      source.RowVersion = saved.RowVersion;
      this.#snapshots.set(source, persistedUserState(saved));
    }
  }

  getPreference(user: UserRelations, name: 'BlockUnratedItems'): Array<string | number>;
  getPreference(user: UserRelations, name: Exclude<UserPreference, 'BlockUnratedItems'>): string[];
  getPreference(user: UserRelations, name: UserPreference): Array<string | number> {
    const value = user.Preferences.find(preference => preference.Kind === preferenceNames.indexOf(name))?.Value;
    if (!value) return [];
    const entries = value.split(',');
    if (guidPreferences.has(name)) return entries.flatMap(entry => {
      try { return [wireGuid(entry.trim())]; } catch { return []; }
    });
    if (name === 'BlockUnratedItems') return entries.flatMap(entry => {
      try { return [enumName(enumValue(/^[+-]?\d+$/.test(entry.trim()) ? Number(entry.trim()) : entry.trim(), unratedItems), unratedItems)]; }
      catch { return []; }
    });
    return entries;
  }

  getPolicy(user: UserWithRelations, stored = false): UserPolicy {
    const policy = defaultPolicy();
    for (const name of permissionNames) policy[name] = user.Permissions.find(row => row.Kind === permissionNames.indexOf(name))?.Value ?? false;
    // UserManager.GetUserDto leaves this field at its default even when the permission is enabled.
    if (!stored) policy.EnableLyricManagement = false;
    Object.assign(policy, { MaxParentalRating: user.MaxParentalRatingScore, MaxParentalSubRating: user.MaxParentalRatingSubScore,
      EnableUserPreferenceAccess: user.EnableUserPreferenceAccess, RemoteClientBitrateLimit: user.RemoteClientBitrateLimit ?? 0,
      AuthenticationProviderId: user.AuthenticationProviderId, PasswordResetProviderId: user.PasswordResetProviderId,
      InvalidLoginAttemptCount: user.InvalidLoginAttemptCount, LoginAttemptsBeforeLockout: user.LoginAttemptsBeforeLockout ?? -1,
      MaxActiveSessions: user.MaxActiveSessions, SyncPlayAccess: enumName(user.SyncPlayAccess, syncPlayModes),
      AccessSchedules: user.AccessSchedules.map(row => ({ Id: row.Id, UserId: wireGuid(row.UserId),
        DayOfWeek: enumName(row.DayOfWeek, days), StartHour: row.StartHour, EndHour: row.EndHour })) });
    for (const name of [...policyPreferences, ...blockedAccessPreferences] as const) {
      if (name === 'BlockUnratedItems') policy[name] = this.getPreference(user, name);
      else policy[name] = this.getPreference(user, name);
    }
    return projectSubtitlePermissions(policy, user.Permissions);
  }

  getConfiguration(user: UserWithRelations): UserConfiguration {
    const castReceiverApplications = this.castReceiverApplications;
    return {
      AudioLanguagePreference: user.AudioLanguagePreference, PlayDefaultAudioTrack: user.PlayDefaultAudioTrack,
      SubtitleLanguagePreference: user.SubtitleLanguagePreference ?? '', DisplayMissingEpisodes: user.DisplayMissingEpisodes,
      SubtitleMode: enumName(user.SubtitleMode, subtitleModes), DisplayCollectionsView: user.DisplayCollectionsView,
      EnableLocalPassword: user.EnableLocalPassword, HidePlayedInLatest: user.HidePlayedInLatest,
      RememberAudioSelections: user.RememberAudioSelections, RememberSubtitleSelections: user.RememberSubtitleSelections,
      EnableNextEpisodeAutoPlay: user.EnableNextEpisodeAutoPlay,
      OrderedViews: this.getPreference(user, configurationPreferences.OrderedViews),
      GroupedFolders: this.getPreference(user, configurationPreferences.GroupedFolders),
      MyMediaExcludes: this.getPreference(user, configurationPreferences.MyMediaExcludes),
      LatestItemsExcludes: this.getPreference(user, configurationPreferences.LatestItemsExcludes),
      CastReceiverId: castReceiverApplications.find(app => castReceiverId(app) === user.CastReceiverId)?.Id ?? castReceiverApplications[0]?.Id ?? null
    };
  }

  getUserDto(user: UserSnapshot | null | undefined, administration = false, includeSubtitlePermissions = false) {
    if (!user) throw domainError(404, 'User not found');
    const Policy = administration ? this.getPolicy(user, true) : user.Policy;
    if (administration && includeSubtitlePermissions) {
      const { download, remove } = subtitlePermissions(user.Permissions);
      Object.assign(Policy, { EnableEmbySubtitleDownloading: download, EnableEmbySubtitleDeletion: remove });
    }
    const Configuration = this.getConfiguration(user);
    return { Name: user.Username, ServerId: this.serverId, Id: wireGuid(user.Id), PrimaryImageTag: this.primaryImageTag(user), HasPassword: true, HasConfiguredPassword: true, HasConfiguredEasyPassword: false,
    EnableAutoLogin: user.EnableAutoLogin, LastLoginDate: wireDate(user.LastLoginDate), LastActivityDate: wireDate(user.LastActivityDate),
    Configuration, Policy };
  }

  primaryImageTag(user: UserSnapshot | null | undefined) {
    if (!user?.ProfileImage) return null;
    return this.getImageTag ? this.getImageTag(user) : userImageTag(user.ProfileImage);
  }

  canAccessDevice(user: UserSnapshot, deviceId: string | null) {
    return user.Policy.EnableAllDevices || user.Policy.IsAdministrator
      || user.Policy.EnabledDevices.some(id => equalsIgnoreCase(id, deviceId))
      || !this.getDeviceCapabilities(deviceId).SupportsPersistentIdentifier;
  }

  async #userListDtos(database: UserDatabase, users: UserSnapshot[], emby: boolean) {
    const dtos = users.map(user => this.getUserDto(user));
    if (!emby) return dtos;
    const settings = await readEmbyPreferenceList(database, users.map(user => user.Id));
    return dtos.map((dto, i) => embyUserFields(dto, settings[i]!));
  }

  async listUsers({ isHidden, isDisabled, publicOnly = false, deviceId, remoteEndPoint, emby = false,
    startupWizardCompleted = true }: UserListOptions = {}) {
    return this.store.run(async database => {
      const enforcePublicAccess = publicOnly && startupWizardCompleted;
      const authorizedDeviceId = enforcePublicAccess && deviceId
        && this.getDeviceCapabilities(deviceId).SupportsPersistentIdentifier ? deviceId : null;
      const requireRemoteAccess = enforcePublicAccess && !this.isLocalNetwork(remoteEndPoint);
      const { ids } = await candidateUserIds(database, {
        isHidden,
        isDisabled,
        publicOnly,
        authorizedDeviceId,
        requireRemoteAccess,
        culture: this.configurationOptions.getCulture?.() ?? 'en-US',
      });
      const result: UserSnapshot[] = [];
      const candidates = await this.loadUsers(database, ids);
      for (const user of candidates) {
        if (!user) continue;
        if (publicOnly ? user.Policy.IsHidden || user.Policy.IsDisabled
          : ((isHidden !== undefined && isHidden !== null && user.Policy.IsHidden !== isHidden)
            || (isDisabled !== undefined && isDisabled !== null && user.Policy.IsDisabled !== isDisabled))) continue;
        if (publicOnly && startupWizardCompleted && ((deviceId && !this.canAccessDevice(user, deviceId))
            || (!this.isLocalNetwork(remoteEndPoint) && !user.Policy.EnableRemoteAccess))) continue;
        result.push(user);
      }
      return this.#userListDtos(database, result, emby && !publicOnly);
    });
  }

  async queryUsers(page: UserPage, filters: Pick<UserListOptions, 'isHidden' | 'isDisabled' | 'emby'>) {
    return this.store.run(async database => {
      const { ids, total } = await candidateUserIds(database, { ...filters, page, culture: this.configurationOptions.getCulture?.() ?? 'en-US' });
      const users = await this.loadUsers(database, ids);
      return { Items: await this.#userListDtos(database, users, Boolean(filters.emby)), TotalRecordCount: total };
    });
  }

  async queryUserPrefixes(page: UserPage, filters: Pick<UserListOptions, 'isHidden' | 'isDisabled'>) {
    return this.store.run(async database => {
      const { username, from, parameters } = await userSelection(database, {
        ...filters, page, culture: this.configurationOptions.getCulture?.() ?? 'en-US',
      });
      return queryNamePrefixes(database, { text: `SELECT ${username} AS sort_name ${from}`, values: parameters });
    });
  }

  async getLiveTvUserIds() {
    return this.store.run(async database => {
      const result = await database.client.query<{ Id: Buffer }>(`SELECT u."Id" FROM "Users" u
        WHERE EXISTS (SELECT 1 FROM "Permissions" p WHERE p."UserId" = u."Id" AND p."Kind" = $1 AND p."Value" = TRUE)
        ORDER BY u."Id"`, [permissionNames.indexOf('EnableLiveTvAccess')]);
      return result.rows.map(row => wireGuid(decodeNativeTextBytes(row.Id)));
    });
  }

  async createUser(request: unknown, template?: CreationTemplate, checkTemplate?: (source: UserSnapshot) => void) {
    const { Name, Password } = normalizeMembers(request, { Name: null, Password: null });
    validateUsername(Name);
    if (Password !== null && (typeof Password !== 'string' || !Password.isWellFormed())) {
      throw domainError(400, 'Password must be a valid string.');
    }
    const hash = Password ? await createPasswordHash(Password) : null;
    const { created, current } = await this.store.transaction(async database => {
      if (template && checkTemplate) {
        const source = await this.loadUser(database, template.source);
        if (!source) throw domainError(404, 'Source user not found.');
        checkTemplate(source);
      }
      const created = await this.loadUser(database, await insertUser(database, Name, defaultPermissions(), template));
      if (hash === null) return { created, current: created };
      if (!created) throw new Error('Inserted user is missing from its transaction.');
      await database.update('Users', { Id: created.Id }, { Password: hash }, { rowVersion: created.RowVersion });
      return { created, current: await this.loadUser(database, created.Id) };
    });
    this.emit('UserCreated', created);
    await this.activities?.userEvent('UserCreated', created);
    if (Password !== null) {
      await this.#notifyPasswordChanged(current);
      if (!current) throw new Error('Created user is missing after its password update.');
      return this.getUserDto(await this.getUser(current.Id));
    }
    return this.getUserDto(created);
  }

  async initialize() {
    await this.store.transaction(async database => {
      if ((await database.rows('Users', { columns: ['Id'], limit: 1 })).length) return;
      let currentName = '';
      try { currentName = userInfo().username; }
      catch (error) { if (failureProperty(error, 'code') !== 'ERR_SYSTEM_ERROR') throw error; }
      const name = matchesUsernamePattern(currentName) ? currentName : 'MyJellyfinUser';
      await insertUser(database, name, { ...defaultPermissions(), IsAdministrator: true,
        EnableContentDeletion: true, EnableRemoteControlOfOtherUsers: true });
    });
  }

  getFirstUser() {
    return this.store.run(async database => {
      const { rows } = await database.relationRowsInInsertionOrder('Users', { limit: 1 });
      return rows[0] ? this.#loadEditableUser(database, rows[0].Id) : null;
    });
  }

  async renameUser(id: unknown, oldName: string, name: unknown) {
    validateUsername(name);
    if (oldName === name) throw domainError(400, 'The new and old names must be different.');
    const user = await this.store.transaction(async database => {
      const normalized = nativeGuid(id);
      if ((await database.rows('Users', { where: { NormalizedUsername: upperInvariant(name) }, columns: ['Id'], limit: 2 }))
        .some(row => row.Id !== normalized)) throw domainError(400, `A user with the name '${name}' already exists.`);
      const current = await this.loadUser(database, normalized);
      if (!current) throw domainError(404, 'User not found');
      await database.update('Users', { Id: current.Id }, { Username: name, NormalizedUsername: upperInvariant(name) }, { rowVersion: current.RowVersion });
      return this.loadUser(database, current.Id);
    });
    this.emit('UserUpdated', user);
  }

  async setPermission(database: UserDatabase, user: UserWithRelations, name: UserPermission, value: unknown) {
    if (typeof value !== 'boolean') throw domainError(400, `${name} must be a boolean.`);
    const Kind = permissionNames.indexOf(name);
    const row = user.Permissions.find(row => row.Kind === Kind);
    if (row) { if (row.Value !== value) await database.update('Permissions', { Id: row.Id }, { Value: value }, { rowVersion: row.RowVersion }); }
    else await database.insert('Permissions', { UserId: user.Id, Kind, Value: value, RowVersion: 0n });
  }

  async setPreference(database: UserDatabase, user: UserWithRelations, name: UserPreference, values: unknown) {
    if (!Array.isArray(values)) throw domainError(400, `${name} must be an array.`);
    const Kind = preferenceNames.indexOf(name);
    const Value = values.map(value => guidPreferences.has(name) ? nativeGuid(value)
      : name === 'BlockUnratedItems' ? enumName(enumValue(value, unratedItems), unratedItems) : String(value ?? '')).join(',');
    const row = user.Preferences.find(row => row.Kind === Kind);
    if (row) { if (row.Value !== Value) await database.update('Preferences', { Id: row.Id }, { Value }, { rowVersion: row.RowVersion }); }
    else await database.insert('Preferences', { UserId: user.Id, Kind, Value, RowVersion: 0n });
  }

  async replaceLibraryPreferences(
    previous: { Id: string; Name: string; Path?: string }, next: { Id: string; Name: string; Path?: string },
    viewType: string | null | undefined, options: { programDataPath: string; metadataPath?: string | null }
  ) {
    const oldId = nativeGuid(previous.Id), newId = nativeGuid(next.Id);
    const shadow = (folder: typeof previous) => nativeShadowViewIdentity(folder, viewType, options).Id;
    const oldShadow = shadow(previous), newShadow = shadow(next);
    if (oldId === newId && oldShadow === newShadow) return;
    const kinds = (['EnabledFolders', 'BlockedMediaFolders', 'EnableContentDeletionFromFolders',
      'LatestItemExcludes', 'MyMediaExcludes', 'GroupedFolders', 'OrderedViews'] as const).map(name => preferenceNames.indexOf(name));
    const libraryMap = new Map([[oldId, newId]]);
    await this.store.transaction(async database => {
      const rows = await database.rows('Preferences', { whereIn: { Kind: kinds } });
      for (const row of rows) {
        if (!row.Value) continue;
        let map = libraryMap;
        if (['MyMediaExcludes', 'OrderedViews'].includes(preferenceNames[row.Kind])) {
          const named = (id: string) => nativeUserViewIdentity(row.UserId, id, viewType, options).Id;
          map = new Map([...libraryMap, [oldShadow, newShadow], [named(oldId), named(newId)]]);
        }
        const seen = new Set<string>(), rewritten: string[] = [];
        for (const value of row.Value.split(',')) {
          let id;
          try { id = nativeGuid(value); } catch { rewritten.push(value); continue; }
          const replacement = map.get(id) ?? id;
          if (seen.has(replacement)) continue;
          seen.add(replacement);
          rewritten.push(id === replacement ? value : (value.includes('-') ? replacement : replacement.replaceAll('-', '')).toLowerCase());
        }
        const Value = rewritten.join(',');
        if (Value !== row.Value) await database.update('Preferences', { Id: row.Id }, { Value }, { rowVersion: row.RowVersion });
      }
    });
  }

  async #applyConfiguration(database: UserDatabase, user: UserSnapshot | null, request: unknown, partial = false,
    emby?: Partial<EmbyPreferences>) {
    const configuration = normalizeMembers(request, defaultConfiguration());
    const supplied = partial ? new Set(Object.keys(Object(request)).map(key => key.toLowerCase())) : null;
    const includes = (name: string) => !supplied || supplied.has(name.toLowerCase());
    const values: Record<string, unknown> = Object.fromEntries(configurationFields.filter(includes).map(name => [name, configuration[name]]));
    if (includes('SubtitleMode')) values.SubtitleMode = enumValue(configuration.SubtitleMode, subtitleModes);
    if (includes('CastReceiverId') && configuration.CastReceiverId && this.castReceiverApplications.some(app => castReceiverId(app) === configuration.CastReceiverId)) values.CastReceiverId = configuration.CastReceiverId;
    if (!user) throw domainError(404, 'User not found');
    const preferences = splitTrackPreferences(values, user, emby);
    if (Object.keys(values).length) await database.update('Users', { Id: user.Id }, values, { rowVersion: user.RowVersion });
    await writeEmbyPreferences(database, user.Id, preferences);
    for (const [name, preference] of Object.entries(configurationPreferences)) {
      if (includes(name)) await this.setPreference(database, user, preference, configuration[name]);
    }
  }

  embyPreferences(id: string) {
    return this.store.run(database => readEmbyPreferences(database, id));
  }

  async updateConfiguration(id: unknown, request: unknown, { partial = false, emby, check }: {
    partial?: boolean; emby?: Partial<EmbyPreferences>; check?: AccountCheck;
  } = {}) {
    return this.store.transaction(async database => {
      const user = await this.loadUser(database, id);
      if (!user) throw domainError(404, 'User not found');
      check?.(user);
      await this.#applyConfiguration(database, user, request, partial, emby);
      return this.loadUser(database, id);
    });
  }

  async updateUser(id: unknown, request: unknown, check?: AccountCheck, emby?: Partial<EmbyPreferences>) {
    const dto = normalizeMembers(request, { Name: null, Configuration: defaultConfiguration() });
    const name = dto.Name;
    validateUsername(name);
    const change = await this.store.serializeUserAdministration(() => this.store.transaction(async database => {
      let user = await this.loadUser(database, id);
      if (!user) throw domainError(404, 'User not found');
      // The native rename DTO also replaces preferences. Check both the old
      // name and the current settings before changing either in this transaction.
      check?.(user);
      const renamed = name !== user.Username;
      if (renamed) {
        const userId = user.Id;
        if ((await database.rows('Users', {
          where: { NormalizedUsername: upperInvariant(name) }, columns: ['Id'], limit: 2
        })).some(row => row.Id !== userId)) throw domainError(400, `A user with the name '${name}' already exists.`);
        await database.update('Users', { Id: userId }, { Username: name, NormalizedUsername: upperInvariant(name) }, { rowVersion: user.RowVersion });
        user = await this.loadUser(database, id);
      }
      // Jellyfin publishes the rename before replacing the configuration.
      // Capture that snapshot here and deliver it only after the commit.
      const rename = renamed ? user : null;
      await this.#applyConfiguration(database, user, dto.Configuration, false, emby);
      return { rename, updated: await this.loadUser(database, id) };
    }));
    this.emit('UserUpdated', change.updated);
    return change;
  }

  async updatePolicy(id: unknown, request: unknown, options: PolicyUpdateOptions = {}) {
    return this.store.serializeUserAdministration(() => this.#updatePolicy(id, request, options));
  }

  async #updatePolicy(id: unknown, request: unknown, { currentToken = null, editBlockedAccess, embySubtitlePolicy,
    storedSubtitlePermissions, check }: PolicyUpdateOptions) {
    const policy = normalizeMembers(request, defaultPolicy());
    for (const key of ['AuthenticationProviderId', 'PasswordResetProviderId'] as const) {
      const value = policy[key];
      if (typeof value !== 'string' || !value.trim()) throw domainError(400, `The ${key} field is required.`);
    }
    const result = await this.store.transaction(async database => {
      const user = await this.loadUser(database, id);
      if (!user) throw domainError(404, 'User not found');
      check?.(user);
      const grants = storedSubtitlePermissions ?? subtitlePermissions(user.Permissions);
      if (embySubtitlePolicy) {
        const { download, remove } = embySubtitlePolicy;
        const existing = user.Policy.EnableSubtitleManagement;
        policy.EnableSubtitleManagement = existing;
        // A privileged account echoes both effective flags even if it had
        // neither grant before promotion. Preserve its underlying policy.
        if (!policy.IsAdministrator && !user.Policy.IsAdministrator) {
          if (download === undefined && remove && !grants.remove) {
            throw domainError(400, 'An explicit download choice is required when granting subtitle removal.');
          }
          if (download !== undefined) {
            policy.EnableSubtitleManagement = existing && download;
            grants.download = download && (grants.download || !existing);
          }
          if (remove !== undefined) grants.remove = remove;
        }
      }
      const administrators = await database.rows('Permissions', {
        where: { Kind: permissionNames.indexOf('IsAdministrator'), Value: true }, columns: ['Id'], limit: 2
      });
      if (!policy.IsAdministrator && user.Policy.IsAdministrator && administrators.length === 1) throw domainError(403, 'There must be at least one user in the system with administrative access.');
      if (policy.IsDisabled && (user.Policy.IsAdministrator || policy.IsAdministrator)) throw domainError(403, 'Administrators cannot be disabled.');
      if (policy.IsDisabled && !user.Policy.IsDisabled && (await enabledUserSample(database)).length === 1) throw domainError(403, 'There must be at least one enabled user in the system.');
      if (policy.LoginAttemptsBeforeLockout != null && (typeof policy.LoginAttemptsBeforeLockout !== 'number'
        || !Number.isInteger(policy.LoginAttemptsBeforeLockout) || policy.LoginAttemptsBeforeLockout < -1)) {
        throw domainError(400, 'LoginAttemptsBeforeLockout must be -1 or greater.');
      }
      const values = { MaxParentalRatingScore: policy.MaxParentalRating, MaxParentalRatingSubScore: policy.MaxParentalSubRating,
        EnableUserPreferenceAccess: policy.EnableUserPreferenceAccess, RemoteClientBitrateLimit: policy.RemoteClientBitrateLimit,
        AuthenticationProviderId: policy.AuthenticationProviderId, PasswordResetProviderId: policy.PasswordResetProviderId,
        InvalidLoginAttemptCount: policy.InvalidLoginAttemptCount, LoginAttemptsBeforeLockout: policy.LoginAttemptsBeforeLockout === -1 ? null
          : policy.LoginAttemptsBeforeLockout === 0 ? 3 : policy.LoginAttemptsBeforeLockout,
        MaxActiveSessions: policy.MaxActiveSessions, SyncPlayAccess: enumValue(policy.SyncPlayAccess, syncPlayModes) };
      await database.update('Users', { Id: user.Id }, values, { rowVersion: user.RowVersion });
      for (const name of permissionNames) await this.setPermission(database, user, name, policy[name]);
      await writeSubtitlePermissions(database, user.Id, user.Permissions, grants);
      if (!Array.isArray(policy.AccessSchedules)) throw domainError(400, 'AccessSchedules must be an array.');
      const accessSchedules: Array<{ UserId: string; DayOfWeek: number; StartHour: unknown; EndHour: unknown }> = [];
      for (const entry of policy.AccessSchedules) {
        const schedule = normalizeMembers(entry, { DayOfWeek: 'Sunday', StartHour: 0, EndHour: 0 });
        accessSchedules.push({ UserId: user.Id, DayOfWeek: enumValue(schedule.DayOfWeek, days),
          StartHour: schedule.StartHour, EndHour: schedule.EndHour });
      }
      await database.deleteWhere('AccessSchedules', { UserId: user.Id });
      await database.insertBatch('AccessSchedules', accessSchedules);
      for (const name of policyPreferences) await this.setPreference(database, user, name, policy[name] ?? (name === 'BlockUnratedItems' ? [] : null));
      if (editBlockedAccess && request && typeof request === 'object') for (const name of blockedAccessPreferences) {
        if (Object.hasOwn(request, name)) await this.setPreference(database, user, name, policy[name] ?? []);
      }
      return { user: await this.loadUser(database, id), revoke: policy.IsDisabled && !user.Policy.IsDisabled };
    });
    if (result.revoke) await this.authentication?.revokeUserTokens(id, currentToken);
    this.emit('UserUpdated', result.user);
    return result.user;
  }

  async changePassword(id: unknown, password: unknown, { expectedPassword, expectedAccount, verified, signal, check }: {
    expectedPassword?: string | null; expectedAccount?: Pick<UserRow, 'Username' | 'AuthenticationProviderId' | 'RowVersion'>;
    verified?: UserSnapshot; signal?: AbortSignal; check?: AccountCheck;
  } = {}) {
    if (typeof password !== 'string') throw domainError(400, 'Password must be a string.');
    if (!password.isWellFormed()) throw domainError(400, 'Password contains invalid Unicode characters.');
    const existing = await this.store.run(database => this.loadUser(database, id), { readOnly: true });
    if (!existing) throw domainError(404, 'User not found');
    const sameAccount = (user: UserRow, expected = expectedAccount) => !expected || user.Username === expected.Username &&
      equalsIgnoreCase(user.AuthenticationProviderId, expected.AuthenticationProviderId);
    if (!sameAccount(existing)) throw domainError(403, 'The account has changed.');
    check?.(existing);
    if (existing.Policy.IsAdministrator && clrTrim(password) === '') throw domainError(400, 'Admin user passwords must not be empty');
    if (isPluginAuthentication(existing.AuthenticationProviderId)) {
      const provider = this.#provider(existing);
      if (!provider) throw domainError(503, 'The authentication provider is unavailable.');
      const changed = await this.store.serializeUserAdministration(async () => {
        const current = await this.store.run(database => this.loadUser(database, id), { readOnly: true });
        if (!current || !sameAccount(current, existing) || current.RowVersion !== (expectedAccount ?? existing).RowVersion ||
          verified && !this.authenticationValid(verified, current) ||
          expectedPassword !== undefined && expectedPassword !== current.Password || provider !== this.#provider(current)) {
          throw domainError(403, 'The account has changed.');
        }
        check?.(current);
        let accepted: boolean;
        try { accepted = await provider.changePassword(current, password, signal); }
        catch { throw domainError(503, 'The authentication provider is unavailable.'); }
        if (!accepted) throw domainError(400, 'The authentication provider rejected this password change.');
        return this.store.transaction(async database => {
          // Preferences can change independently while the directory is writing.
          // Invalidate prior proofs without writing a provider password to Users.
          const latest = await this.loadUser(database, current.Id);
          if (!latest || !sameAccount(latest, current)) throw domainError(403, 'The account has changed.');
          await database.update('Users', { Id: current.Id }, {}, { rowVersion: latest.RowVersion });
          return this.loadUser(database, current.Id);
        });
      });
      await this.#notifyPasswordChanged(changed);
      return;
    }
    const usesDefaultProvider = (user: UserRow) => !user.AuthenticationProviderId || equalsIgnoreCase(user.AuthenticationProviderId, AUTHENTICATION_PROVIDER);
    const hash = password && usesDefaultProvider(existing) ? await createPasswordHash(password) : null;
    const user = await this.store.transaction(async database => {
      const user = await this.loadUser(database, id);
      if (!user) throw domainError(404, 'User not found');
      if (!sameAccount(user, existing)) throw domainError(403, 'The account has changed.');
      check?.(user);
      if (expectedPassword !== undefined && expectedPassword !== user.Password) throw domainError(403, 'The password has changed.');
      if (user.Policy.IsAdministrator && clrTrim(password) === '') throw domainError(400, 'Admin user passwords must not be empty');
      if (usesDefaultProvider(user)) {
        const nextHash = password ? (hash ?? await createPasswordHash(password)) : null;
        if (nextHash !== user.Password) await database.update('Users', { Id: user.Id }, { Password: nextHash }, { rowVersion: user.RowVersion });
      }
      return this.loadUser(database, id);
    });
    await this.#notifyPasswordChanged(user);
  }

  async #notifyPasswordChanged(user: UserSnapshot | null) {
    this.emit('UserPasswordChanged', user);
    await this.activities?.userEvent('UserPasswordChanged', user);
  }

  async #deletableUser(database: UserDatabase, id: unknown) {
    const user = await this.loadUser(database, id);
    if (!user) return null;
    if ((await database.rows('Users', { columns: ['Id'], limit: 2 })).length === 1) throw domainError(500, `The user '${user.Username}' cannot be deleted because there must be at least one user in the system.`);
    if (user.Policy.IsAdministrator && (await database.rows('Permissions', {
      where: { Kind: permissionNames.indexOf('IsAdministrator'), Value: true }, columns: ['Id'], limit: 2
    })).length === 1) throw domainError(400, `The user '${user.Username}' cannot be deleted because there must be at least one admin user in the system.`);
    return user;
  }

  async deleteUser(id: unknown, { beforeDelete, allowMissing = false }: {
    beforeDelete?: (user: UserSnapshot) => unknown; allowMissing?: boolean
  } = {}) {
    const user = await this.store.serializeUserAdministration(async () => {
      const current = await this.store.run(database => this.#deletableUser(database, id), { readOnly: true });
      if (!current) {
        if (allowMissing) return null;
        throw domainError(404, 'User not found');
      }
      await beforeDelete?.(current);
      await this.store.transaction(async database => {
        await this.configurationOptions.deleteExtensionState?.(database, current);
        await database.delete('Users', { Id: current.Id });
      });
      return current;
    });
    if (!user) return null;
    this.emit('UserDeleted', user);
    await this.activities?.userEvent('UserDeleted', user);
    return user;
  }

  async authenticateUser(username: unknown, password: unknown, {
    remoteEndPoint, isUserSession = true, signal, expectedAccount
  }: { remoteEndPoint?: string | null; isUserSession?: boolean; signal?: AbortSignal;
    expectedAccount?: Pick<UserRow, 'Id' | 'AuthenticationProviderId'> } = {}) {
    if (typeof username !== 'string' || !username.trim()) throw domainError(400, 'Value cannot be null. (Parameter \'username\')');
    const candidate = await this.store.run(async database => {
      const row = (await database.rows('Users', { where: { NormalizedUsername: upperInvariant(username) }, limit: 1 }))[0];
      return row ? this.loadUser(database, row.Id) : null;
    }, { readOnly: true });
    if (expectedAccount && (!candidate || candidate.Id !== expectedAccount.Id ||
        !equalsIgnoreCase(candidate.AuthenticationProviderId, expectedAccount.AuthenticationProviderId))) {
      throw domainError(403, 'The account has changed.');
    }
    const candidatePassword = candidate?.Password;
    const validPassword = password == null || typeof password === 'string' && password.isWellFormed();
    const provider = candidate ? this.#provider(candidate) : undefined;
    let success = false;
    if (candidate && provider && validPassword && !candidate.Policy.IsDisabled &&
        (candidate.Policy.EnableRemoteAccess || this.isLocalNetwork(remoteEndPoint)) && scheduleAllowed(candidate, this.now())) {
      try { success = await provider.authenticate(candidate, password ?? '', signal); }
      catch { throw domainError(503, 'The authentication provider is unavailable.'); }
    } else if (candidate && equalsIgnoreCase(candidate.AuthenticationProviderId, AUTHENTICATION_PROVIDER)
      && validPassword && candidatePassword !== '' && (candidatePassword != null || !password)) {
      try { await authenticatePassword(username, password, candidate); success = true; }
      catch (error) { if (failureProperty(error, 'message') !== 'Invalid username or password') throw error; }
    } else {
      await deriveUnavailablePassword(validPassword ? password : null);
      if (isPluginAuthentication(candidate?.AuthenticationProviderId) && !provider) {
        throw domainError(401, 'Invalid username or password entered.');
      }
    }
    if (!candidate) {
      this.configurationOptions.logger?.info('Authentication request denied for %j (IP: %j).', username, remoteEndPoint ?? null);
      throw domainError(401, 'Invalid username or password entered.');
    }
    const result = await this.store.transaction(async database => {
      const user = await this.loadUser(database, candidate.Id);
      if (!user || !equalsIgnoreCase(user.AuthenticationProviderId, candidate.AuthenticationProviderId)
        || user.Username !== candidate.Username || success && user.Password !== candidatePassword
        || provider && (provider !== this.#provider(user) || user.RowVersion !== candidate.RowVersion)) {
        return { error: domainError(401, 'Invalid username or password entered.') };
      }
      let accessError;
      if (user.Policy.IsDisabled) accessError = `The ${user.Username} account is currently disabled. Please consult with your administrator.`;
      else if (!user.Policy.EnableRemoteAccess && !this.isLocalNetwork(remoteEndPoint)) accessError = 'Forbidden.';
      else if (!scheduleAllowed(user, this.now())) accessError = 'User is not allowed access at this time.';
      if (accessError) return { error: domainError(403, accessError) };
      if (success) {
        const values: Partial<UserRow> = { InvalidLoginAttemptCount: 0 };
        if (isUserSession) values.LastActivityDate = values.LastLoginDate = nativeDate(this.now());
        // Native Jellyfin legacy hashes keep their normal persistence semantics.
        // Replace a migration verifier only after the account, original
        // credential and access policy have been rechecked in this transaction.
        if (!provider && isUserSession && pendingPasswordUpgrade(candidatePassword) &&
          candidate.Password && candidate.Password !== candidatePassword) values.Password = candidate.Password;
        await database.update('Users', { Id: user.Id }, values);
        const authenticated = await this.loadUser(database, user.Id);
        if (!authenticated) throw new Error('Authenticated user is missing from its transaction.');
        authenticated.InvalidLoginAttemptCount = user.InvalidLoginAttemptCount;
        authenticated.Policy.InvalidLoginAttemptCount = user.InvalidLoginAttemptCount;
        if (provider) this.#authenticationProofs.set(authenticated, provider);
        return { user: authenticated };
      }
      const attempts = user.InvalidLoginAttemptCount + 1;
      const locked = !user.Policy.IsAdministrator && user.LoginAttemptsBeforeLockout !== null && attempts >= user.LoginAttemptsBeforeLockout;
      // The pinned lockout branch saves the increment, then performs a second SQL increment.
      await database.update('Users', { Id: user.Id }, { InvalidLoginAttemptCount: attempts + Number(locked) }, locked ? { rowVersion: user.RowVersion } : {});
      if (locked) {
        for (const permission of user.Permissions) await database.update('Permissions', { Id: permission.Id },
          { Value: permission.Kind === 2 ? true : permission.Value }, { rowVersion: permission.RowVersion });
        if (!user.Permissions.some(permission => permission.Kind === 2)) await this.setPermission(database, user, 'IsDisabled', true);
        for (const preference of user.Preferences) await database.update('Preferences', { Id: preference.Id }, {}, { rowVersion: preference.RowVersion });
      }
      return { user: null, locked: locked ? await this.loadUser(database, user.Id) : null };
    });
    if (result.error) throw result.error;
    if (result.locked) {
      await this.authentication?.revokeUserTokens(result.locked.Id);
      this.emit('UserLockedOut', result.locked);
      await this.activities?.userEvent('UserLockedOut', result.locked);
    }
    return result.user;
  }
}
