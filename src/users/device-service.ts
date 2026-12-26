import { nativeTextBytes, decodeNativeTextBytes, nativeTextOrdinalIgnoreCaseKey } from '../database/native-text.js';
import { domainError, wireDate, wireGuid } from './native.js';
import { operationFailure } from '../core/operation-failure.js';
import type { UserPolicy } from './native.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { DeviceDatabase, DeviceOptionRow, DeviceRow } from './device-contracts.js';
import type { SessionCapabilities } from '../sessions/binding.js';
import { embyDeviceCount, embyDirectory, isEmbyRegistration, resolveEmbyDevices, type EmbyDevicePage } from './emby-device-query.js';

interface DeviceProjection extends Pick<DeviceRow, 'DeviceName' | 'DeviceId' | 'UserId' | 'AppName' | 'AppVersion' | 'DateLastActivity'> {
  LastUserName?: string | null;
  CustomName?: string | null;
}

type EncodedDeviceProjection = {
  [Field in keyof DeviceProjection]: Exclude<DeviceProjection[Field], string> | Buffer
} & { __TotalRecordCount?: bigint | number | string; RegistrationId: number; DateCreated: Buffer; WebId?: number | string };

const registrationFields = `d."Id" AS "RegistrationId", d."DateCreated", d."DeviceName", d."DeviceId", d."UserId",
  d."AppName", d."AppVersion", d."DateLastActivity", u."Username" AS "LastUserName", device_option."CustomName"`;
const registrationJoin = `FROM "Devices" d
  JOIN "Users" u ON u."Id" = d."UserId"
  LEFT JOIN LATERAL (
    SELECT o."CustomName" FROM "DeviceOptions" o
    WHERE o."DeviceId" = d."DeviceId" ORDER BY o."Id" ASC LIMIT 1
  ) device_option ON TRUE`;
const webDirectory = `SELECT DISTINCT ON (d."DeviceId") ${registrationFields},
  min(d."Id") OVER (PARTITION BY d."DeviceId") AS "WebId" ${registrationJoin}`;

function deviceCount(value: unknown) {
  const total = Number(value);
  if (!Number.isSafeInteger(total) || total < 0) throw new Error('PostgreSQL returned an invalid device count.');
  return total;
}

// A new sign-in can reuse the same device, user and client strings. The
// registration changes independently of presence, progress and last activity.
function registration(row: EncodedDeviceProjection, device: DeviceProjection) {
  const { DateLastActivity: _activity, ...identity } = device;
  return { ...identity, registrationId: row.RegistrationId, created: decodeNativeTextBytes(row.DateCreated) };
}
type DeviceCheck = (state: ReturnType<typeof registration>) => void;

async function checkDevice(database: DeviceDatabase, id: string, check: DeviceCheck) {
  const { rows } = await database.client.query<EncodedDeviceProjection>(
    `SELECT ${registrationFields} ${registrationJoin} WHERE d."DeviceId" = $1 LIMIT 2 FOR UPDATE OF d`, [nativeTextBytes(id)]);
  if (rows.length !== 1) throw domainError(412, 'Device registration changed.');
  check(registration(rows[0], decodeDeviceProjection(rows[0])));
}

interface DeviceUser {
  Username: string;
  Policy: Pick<UserPolicy, 'EnableAllDevices' | 'IsAdministrator' | 'EnabledDevices'>;
}

interface DeviceServiceOptions<Database extends DeviceDatabase> {
  store?: PostgresStore<Database>;
  users?: { loadUser(database: Database, id: string): Promise<DeviceUser | null | undefined> };
  sessions?: {
    getDeviceCapabilities(deviceId: string): Partial<Pick<SessionCapabilities, 'IconUrl'>>;
    getDeviceAddresses?(): ReadonlyMap<string, string>;
    getDeviceIdsWithoutPersistentIdentifier?: () => readonly string[];
    updateDeviceOptions(deviceId: string, customName: string | null): unknown;
    endByDevice(deviceId: string): unknown;
    endByToken?(token: string | null | undefined): unknown;
  };
  onTokenRevoked?(token: string): unknown;
}

function decodeDeviceProjection(row: EncodedDeviceProjection): DeviceProjection;
function decodeDeviceProjection(row: EncodedDeviceProjection | undefined): DeviceProjection | undefined;
function decodeDeviceProjection(row: EncodedDeviceProjection | undefined): DeviceProjection | undefined {
  if (!row) return row;
  return {
    DeviceName: decodeNativeTextBytes(row.DeviceName), DeviceId: decodeNativeTextBytes(row.DeviceId),
    UserId: decodeNativeTextBytes(row.UserId), AppName: decodeNativeTextBytes(row.AppName),
    AppVersion: decodeNativeTextBytes(row.AppVersion), DateLastActivity: decodeNativeTextBytes(row.DateLastActivity),
    LastUserName: row.LastUserName == null ? row.LastUserName : decodeNativeTextBytes(row.LastUserName),
    CustomName: row.CustomName == null ? row.CustomName : decodeNativeTextBytes(row.CustomName)
  };
}

const emptyGuid = '00000000000000000000000000000000';
const defaultCapabilities = () => ({
  PlayableMediaTypes: [],
  SupportedCommands: [],
  SupportsMediaControl: false,
  SupportsPersistentIdentifier: true
});

export class DeviceService<Database extends DeviceDatabase = DeviceDatabase> {
  declare readonly store: PostgresStore<Database>;
  declare readonly users: NonNullable<DeviceServiceOptions<Database>['users']>;
  declare readonly sessions: NonNullable<DeviceServiceOptions<Database>['sessions']>;
  declare readonly onTokenRevoked?: DeviceServiceOptions<Database>['onTokenRevoked'];

  constructor({ store, users, sessions, onTokenRevoked }: DeviceServiceOptions<Database> = {}) {
    if (!store || !users || !sessions) throw new TypeError('DeviceService requires store, users and sessions.');
    Object.assign(this, { store, users, sessions, onTokenRevoked });
  }

  async #dto(database: Database, device: DeviceProjection,
    options: Pick<DeviceOptionRow, 'CustomName'> | null, userCache: Map<string, DeviceUser | null | undefined>) {
    let username = device.LastUserName;
    if (username === undefined) {
      let user = userCache.get(device.UserId);
      if (user === undefined) {
        user = await this.users.loadUser(database, device.UserId);
        userCache.set(device.UserId, user);
      }
      if (!user) throw domainError(404, `User with UserId ${device.UserId} not found`);
      username = user.Username;
    }
    return {
      Name: device.DeviceName,
      CustomName: options?.CustomName ?? null,
      Id: device.DeviceId,
      LastUserName: username,
      AppName: device.AppName,
      AppVersion: device.AppVersion,
      LastUserId: wireGuid(device.UserId),
      DateLastActivity: wireDate(device.DateLastActivity),
      Capabilities: defaultCapabilities(),
      IconUrl: this.sessions.getDeviceCapabilities(device.DeviceId).IconUrl
    };
  }

  #webDevice(row: EncodedDeviceProjection, addresses?: ReadonlyMap<string, string>) {
    const device = decodeDeviceProjection(row);
    if (row.WebId == null) throw new Error('Missing device registration.');
    return {
      Id: String(row.WebId), ReportedDeviceId: device.DeviceId, Name: device.CustomName || device.DeviceName,
      LastUserName: device.LastUserName, LastUserId: wireGuid(device.UserId),
      AppName: device.AppName, AppVersion: device.AppVersion, DateLastActivity: wireDate(device.DateLastActivity),
      IconUrl: this.sessions.getDeviceCapabilities(device.DeviceId).IconUrl, IpAddress: addresses?.get(device.DeviceId),
    };
  }

  async list(userId?: string | null, revision?: (state: ReturnType<typeof registration>) => string, web?: EmbyDevicePage) {
    return this.store.run(async database => {
      let user = null;
      if (userId && userId !== emptyGuid) {
        user = await this.users.loadUser(database, userId);
        if (!user) throw domainError(404, 'User not found.');
      }
      const parameters: unknown[] = [];
      let predicate = '';
      if (user && !user.Policy.EnableAllDevices && !user.Policy.IsAdministrator) {
        const transientIds = this.sessions.getDeviceIdsWithoutPersistentIdentifier?.() ?? [];
        const allowedKeys = [...new Set([...user.Policy.EnabledDevices, ...transientIds]
          .map(nativeTextOrdinalIgnoreCaseKey))];
        if (allowedKeys.length === 0) return { Items: [], TotalRecordCount: 0, ...(!web && { StartIndex: 0 }) };
        parameters.push(allowedKeys);
        predicate = 'WHERE mm_ordinal_ignore_case_key(d."DeviceId") = ANY($1::bytea[])';
      }
      if (web?.limit === 0) {
        const { rows } = await database.client.query<{ total: string }>(
          `SELECT count(DISTINCT d."DeviceId") AS total FROM "Devices" d JOIN "Users" u ON u."Id" = d."UserId" ${predicate}`, parameters);
        const total = deviceCount(rows[0].total);
        return { Items: [], TotalRecordCount: web.startIndex < total ? total : 0 };
      }
      const statement = web ? embyDirectory(webDirectory + ' ' + predicate, web, parameters)
        : `SELECT ${registrationFields}, count(*) OVER () AS "__TotalRecordCount"
        ${registrationJoin}
        ${predicate}
        ORDER BY d."DateLastActivity" DESC, d."DeviceId" ASC, d."Id" ASC`;
      const rows = (await database.client.query<EncodedDeviceProjection>(statement, parameters)).rows;
      const total = rows.length ? deviceCount(rows[0].__TotalRecordCount) : 0;
      if (web) {
        const addresses = this.sessions.getDeviceAddresses?.();
        return { Items: rows.map(row => this.#webDevice(row, addresses)), TotalRecordCount: embyDeviceCount(web, total) };
      }
      const items = [];
      for (const rawDevice of rows) {
        const device = decodeDeviceProjection(rawDevice);
        const dto = await this.#dto(database, device,
          device.CustomName == null ? null : { CustomName: device.CustomName }, new Map());
        items.push(revision ? { ...dto, Revision: revision(registration(rawDevice, device)) } : dto);
      }
      return { Items: items, TotalRecordCount: total, StartIndex: 0 };
    });
  }

  async info(deviceId: string, web = false) {
    return this.store.run(async database => {
      if (web) {
        const [target] = await resolveEmbyDevices(database, [deviceId]);
        if (!target) return null;
        const row = (await database.client.query<EncodedDeviceProjection>(`${webDirectory}
          WHERE d."DeviceId" = $1 ORDER BY d."DeviceId", d."DateLastActivity" DESC, d."Id" ASC`, [nativeTextBytes(target)])).rows.at(0);
        return row ? this.#webDevice(row, this.sessions.getDeviceAddresses?.()) : null;
      }
      const rawDevice = (await database.client.query<EncodedDeviceProjection>(`SELECT ${registrationFields} ${registrationJoin}
        WHERE d."DeviceId" = $1
        ORDER BY d."DateLastActivity" DESC, d."Id" ASC LIMIT 1`, [nativeTextBytes(deviceId)])).rows.at(0);
      const device = decodeDeviceProjection(rawDevice);
      if (!device) return null;
      return this.#dto(database, device,
        device.CustomName == null ? null : { CustomName: device.CustomName }, new Map());
    });
  }

  async options(deviceId: string, web = false) {
    return this.store.run(async database => {
      const target = web ? (await resolveEmbyDevices(database, [deviceId]))[0] : deviceId;
      if (!target) return web && isEmbyRegistration(deviceId) ? {} : null;
      const option = (await database.rows('DeviceOptions', { where: { DeviceId: target }, limit: 1 }))[0];
      if (web) return option?.CustomName ? { CustomName: option.CustomName } : {};
      return option ? { Id: option.Id, DeviceId: option.DeviceId, CustomName: option.CustomName } : null;
    });
  }

  async updateOptions(deviceId: string, customName: string | null, check?: DeviceCheck, web = false) {
    const changed = await this.store.transaction(async database => {
      const target = web ? (await resolveEmbyDevices(database, [deviceId], true))[0] : deviceId;
      if (!target) throw domainError(404, 'Device not found.');
      if (check) await checkDevice(database, deviceId, check);
      const current = (await database.rows('DeviceOptions', { where: { DeviceId: target }, limit: 1 }))[0];
      if (current) await database.update('DeviceOptions', { Id: current.Id }, { CustomName: customName });
      else await database.insert('DeviceOptions', { DeviceId: target, CustomName: customName });
      return target;
    });
    this.sessions.updateDeviceOptions(changed, customName);
  }

  async delete(ids: readonly string[], check?: DeviceCheck, web = false) {
    const deletion = await this.store.transaction(async database => {
      const selected = web ? await resolveEmbyDevices(database, ids, true) : ids;
      if (web && selected.length > 1 && selected.some(id => !id)) return null;
      const unique = [...new Set(selected.filter((id): id is string => id !== undefined))];
      if (check) {
        if (unique.length !== 1) throw domainError(412, 'A revision requires one device.');
        await checkDevice(database, unique[0], check);
      }
      const rows = unique.length ? await database.rows('Devices', {
        whereIn: { DeviceId: unique }, columns: ['DeviceId', 'AccessToken'],
      }) : [];
      if (unique.some(id => !rows.some(device => device.DeviceId === id))) return null;
      if (unique.length) {
        const selection = { whereIn: { DeviceId: unique } };
        await database.deleteWhere('Devices', {}, selection);
        // Emby removes the named registration. Jellyfin logs out sessions
        // but keeps the device preferences for a subsequent sign-in.
        if (web) await database.deleteWhere('DeviceOptions', {}, selection);
      }
      return { unique, deletedTokens: rows.map(device => device.AccessToken)
        .filter((token): token is string => typeof token === 'string' && token.length > 0) };
    });
    if (deletion === null) return false;
    const { unique, deletedTokens } = deletion;
    const failures: unknown[] = [];
    for (const token of deletedTokens) {
      try { this.onTokenRevoked?.(token); } catch (error) { failures.push(error); }
    }
    for (const id of unique) {
      try { await this.sessions.endByDevice(id); } catch (error) { failures.push(error); }
    }
    for (const token of deletedTokens) {
      try { await this.sessions.endByToken?.(token); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw operationFailure(failures, 'Deleted device session cleanup failed.');
    return true;
  }
}
