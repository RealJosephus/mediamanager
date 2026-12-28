import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { decodeConfigurationXml } from '../../core/configuration-xml.js';
import { failureProperty } from '../../core/operation-failure.js';
import { readXml } from '../../core/xml.js';
import { protectImportedPassword, supportsImportedPassword, transferablePassword } from '../../core/password.js';
import { days, defaultPermissions, nativeGuid, permissionNames, preferenceNames, unratedItems, type UserPermission } from '../../users/native.js';
import { subtitlePermissions, type SubtitlePermissions } from '../../users/subtitle-permissions.js';
import { fromBlob, statement } from './format.js';
import type { ExchangeReport } from './exchange-contracts.js';

export const configName = (name: unknown): name is string => typeof name === 'string' && name.length > 0 && !/[/\\:*?"<>|\u0000-\u001f]/u.test(name) &&
  !['.', '..'].includes(name) && !/[. ]$/u.test(name);

const flags = [...permissionNames, 'EnableSubtitleDownloading', 'EnableUserPreferenceAccess', 'IsHiddenRemotely',
  'IsHiddenFromUnusedDevices', 'AllowTagOrRating', 'IsTagBlockingModeInclusive'] as const;
const numbers = ['MaxParentalRating', 'InvalidLoginAttemptCount', 'LockedOutDate', 'RemoteClientBitrateLimit', 'SimultaneousStreamLimit'];
const lists = ['EnabledFolders', 'EnabledDevices', 'EnabledChannels', 'BlockedTags', 'IncludeTags', 'BlockUnratedItems',
  'EnableContentDeletionFromFolders', 'ExcludedSubFolders', 'RestrictedFeatures'];
type Policy = Record<string, unknown>;

function policyDirectory(account: unknown, guid: unknown): string {
  const byId = failureProperty(account, 'UsesIdForConfigurationPath');
  if (byId != null && typeof byId !== 'boolean') throw Error('Invalid path mode');
  const directory = byId ? fromBlob(guid).replaceAll('-', '').toLowerCase() : failureProperty(account, 'Name');
  if (!configName(directory)) throw Error('Invalid account path');
  return directory;
}

// A legacy login can also be the compact GUID of another account.
export function ambiguousPolicyDirectories(users: Iterable<unknown>) {
  const seen = new Set<string>(), ambiguous = new Set<string>();
  for (const row of users) {
    try {
      const account: unknown = JSON.parse(String(failureProperty(row, 'data')));
      const name = policyDirectory(account, failureProperty(row, 'guid')).normalize().toUpperCase();
      if (seen.has(name)) ambiguous.add(name);
      seen.add(name);
    } catch { /* Invalid directories are reported on import of the affected account. */ }
  }
  return ambiguous;
}

async function userXml(root: string, directory: string, member: 'policy.xml' | 'config.xml') {
  let file = root;
  const target = path.join(root, 'config', 'users', directory, member);
  for (const name of ['config', 'users', directory, member]) {
    file = path.join(file, name);
    const info = await lstat(file).catch(error => {
      if (failureProperty(error, 'code') !== 'ENOENT') throw error;
    });
    if (!info) return;
    if (info.isSymbolicLink() || (file === target
      ? !info.isFile() || info.size > 4 * 1024 * 1024 : !info.isDirectory())) throw Error('Invalid policy path');
  }
  return readXml(decodeConfigurationXml(await readFile(file)));
}

export async function accountConfiguration(root: string | undefined, account: unknown, guid: unknown, ambiguous: ReadonlySet<string>) {
  const directory = policyDirectory(account, guid);
  if (ambiguous.has(directory.normalize().toUpperCase())) throw Error('Ambiguous account path');
  const xml = root && await userXml(root, directory, 'config.xml');
  if (!xml) return failureProperty(account, 'Configuration');
  if (xml.name !== 'UserConfiguration') throw Error('Invalid user configuration');
  const fields: Record<string, unknown> = Object.create(null);
  for (const node of xml.children) {
    if (Object.hasOwn(fields, node.name)) throw Error('Repeated configuration field');
    fields[node.name] = node.children.length ? node.children.map(child => child.text) : node.text.trim();
  }
  return fields;
}

async function filePolicy(root: string, directory: string): Promise<Policy | undefined> {
  const xml = await userXml(root, directory, 'policy.xml');
  if (!xml) return;
  if (xml.name !== 'UserPolicy') throw Error('Invalid policy document');
  const policy: Policy = {};
  for (const field of [...flags, ...numbers, ...lists, 'AuthenticationProviderId', 'AccessSchedules']) {
    const nodes = xml.children.filter(child => child.name === field);
    if (!nodes.length) continue;
    const node = nodes[0]!, value = node.text.trim();
    if (nodes.length !== 1) throw Error('Repeated policy field');
    if (field === 'AccessSchedules') {
      if (value) throw Error('Invalid policy schedule');
      policy[field] = node.children.map(entry => {
        const parts = entry.children.map(c => [c.name, c.text.trim()]);
        if (new Set(parts.map(([name]) => name)).size !== parts.length) throw Error('Repeated schedule field');
        return Object.fromEntries(parts);
      });
    } else if (lists.includes(field)) {
      if (value || node.children.some(child => child.children.length)) throw Error('Invalid policy list');
      policy[field] = node.children.map(c => c.text);
    } else {
      if (node.children.length) throw Error('Invalid policy field');
      if (field === 'AuthenticationProviderId') policy[field] = value;
      else if (numbers.includes(field)) {
        if (value) policy[field] = Number(value);
      } else {
        if (!/^(?:true|false|1|0)$/.test(value)) throw Error('Invalid policy flag');
        policy[field] = value === 'true' || value === '1';
      }
    }
  }
  return policy;
}

function localCredential(account: unknown, policy: Policy) {
  for (const provider of [policy.AuthenticationProviderId, failureProperty(account, 'AuthenticationProviderId')])
    if (provider && provider !== 'Emby.Server.Implementations.Library.DefaultAuthenticationProvider') return;
  const encoded = failureProperty(account, 'Password');
  if (typeof encoded !== 'string') return;
  if (transferablePassword(encoded)) return { encoded, legacy: false };
  if (!failureProperty(account, 'PasswordSalt') && !failureProperty(account, 'Salt') && supportsImportedPassword(encoded))
    return { encoded, legacy: true };
}

async function localPassword(account: unknown, policy: Policy) {
  const credential = localCredential(account, policy);
  return credential?.legacy ? protectImportedPassword(credential.encoded) : credential?.encoded;
}

interface AccountAccess {
  password?: string;
  permissions: Set<UserPermission>;
  preferences: { Kind: number; Value: string }[];
  schedules: { DayOfWeek: number; StartHour: number; EndHour: number }[];
  settings: Record<string, number>;
  subtitles: SubtitlePermissions;
}

function restricted(): AccountAccess {
  return { permissions: new Set(['IsDisabled', 'IsHidden']), preferences: [], schedules: [], settings: {},
    subtitles: { download: false, remove: false } };
}

async function sourcePolicy(root: string | undefined, account: unknown, guid: unknown, ambiguous: ReadonlySet<string>) {
  const directory = policyDirectory(account, guid);
  if (ambiguous.has(directory.normalize().toUpperCase())) throw Error('Ambiguous account path');
  const raw = (root ? await filePolicy(root, directory) : undefined) ?? failureProperty(account, 'Policy') ?? {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid policy');
  const policy = raw as Policy;
  if (flags.some(key => policy[key] !== undefined && typeof policy[key] !== 'boolean')) throw Error('Invalid policy');
  return policy;
}

// Only suggest a live administrator. A matching display name does not
// establish an administrator role or override a lockout.
function activeAdministrator(policy: Policy) {
  return policy.IsAdministrator === true && policy.IsDisabled === false && !policy.LockedOutDate;
}

// Older catalogs may have no role information. A manually assigned
// password never overrides an explicit non-admin role, disable or lock.
function excludedOwner(policy: Policy) {
  return policy.IsAdministrator === false || policy.IsDisabled === true || !!policy.LockedOutDate;
}

function canKeepLogin(policy: Policy) {
  // The new local owner must be able to sign in on the setup device. A
  // credential with extra restrictions must never bypass those restrictions.
  const unrestricted = (key: string) => policy[key] == null || Array.isArray(policy[key]) && policy[key].length === 0;
  return activeAdministrator(policy) && policy.EnableAllDevices !== false && unrestricted('AccessSchedules')
    && unrestricted('RestrictedFeatures') && unrestricted('ExcludedSubFolders') && policy.EnableAllFolders !== false;
}

export async function administratorOptions(root: string, account: unknown, guid: unknown, ambiguous: ReadonlySet<string>) {
  try {
    const policy = await sourcePolicy(root, account, guid, ambiguous);
    if (activeAdministrator(policy)) return { administrator: true as const,
      ...canKeepLogin(policy) && localCredential(account, policy) && { canKeepPassword: true as const } };
    if (excludedOwner(policy)) return { administrator: false as const };
  } catch { return { administrator: false as const }; }
  return {};
}

export async function ownerPassword(root: string, account: unknown, guid: unknown, ambiguous: ReadonlySet<string>) {
  const policy = await sourcePolicy(root, account, guid, ambiguous);
  if (canKeepLogin(policy)) return localPassword(account, policy);
}

/** Read the stopped source before aliasing its ID or changing its login.
 * The native policy file supersedes the older inline policy. */
export async function importedAccount(root: string | undefined, account: unknown, guid: unknown, id: string,
  report: ExchangeReport, ambiguous: ReadonlySet<string>, folder: (value: string) => string,
  role: 'owner' | 'preserve' | 'member'): Promise<AccountAccess> {
  try {
    const policy = await sourcePolicy(root, account, guid, ambiguous);
    if (role === 'owner' && excludedOwner(policy)) throw Error('Invalid owner');
    const access = restricted();
    const getNumber = (key: string) => {
      const n = policy[key] ?? 0;
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n > 2147483647) throw Error('Invalid account limit');
      return n;
    };
    const list = (key: string): string[] => {
      const values = policy[key] ?? [];
      if (!Array.isArray(values) || values.some(v => typeof v !== 'string' || !v.trim() || v.includes(',')))
        throw Error('Invalid account restriction');
      return values;
    };
    if (list('ExcludedSubFolders').length || list('RestrictedFeatures').length || policy.AllowTagOrRating)
      throw Error('The access restrictions need individual review');
    // Choosing which administrator signs in first must not reset that
    // person's access. A legacy bootstrap with no verified role gets no
    // implicit sharing, deletion, download or remote permissions.
    const bootstrap = role === 'owner' && !activeAdministrator(policy);
    for (const name of permissionNames) {
      if (['IsAdministrator', 'IsDisabled', 'IsHidden', 'EnableSubtitleManagement', 'EnableLyricManagement',
        'EnableCollectionManagement'].includes(name)) continue;
      if (!bootstrap && policy[name] === true) access.permissions.add(name);
    }
    if (policy.IsHidden === false && !policy.IsHiddenRemotely && !policy.IsHiddenFromUnusedDevices)
      access.permissions.delete('IsHidden');
    if (role !== 'owner' && !policy.IsAdministrator) access.subtitles = {
      download: policy.EnableSubtitleDownloading === true, remove: policy.EnableSubtitleManagement === true,
    };
    const preference = (key: typeof preferenceNames[number], values: string[]) => {
      if (values.length) access.preferences.push({ Kind: preferenceNames.indexOf(key), Value: values.join(',') });
    };
    if (!policy.EnableAllFolders) preference('EnabledFolders', list('EnabledFolders').map(folder));
    if (!bootstrap && !policy.EnableContentDeletion)
      preference('EnableContentDeletionFromFolders', list('EnableContentDeletionFromFolders').map(folder));
    if (!policy.EnableAllDevices) preference('EnabledDevices', list('EnabledDevices'));
    if (!policy.EnableAllChannels) preference('EnabledChannels', list('EnabledChannels').map(nativeGuid));
    const tags = list('BlockedTags'), include = list('IncludeTags');
    if (policy.IsTagBlockingModeInclusive && include.length) throw Error('Ambiguous tag restrictions');
    if (!policy.IsTagBlockingModeInclusive) preference('BlockedTags', tags);
    preference('AllowedTags', policy.IsTagBlockingModeInclusive ? tags : include);
    const unrated = list('BlockUnratedItems');
    if (unrated.some(name => !unratedItems.includes(name))) throw Error('Unknown rating restriction');
    preference('BlockUnratedItems', unrated);
    const schedules = policy.AccessSchedules ?? [];
    if (!Array.isArray(schedules)) throw Error('Invalid schedules');
    for (const entry of schedules) {
      const day = days.indexOf(entry.DayOfWeek), start = Number(entry.StartHour), end = Number(entry.EndHour);
      if (day < 0 || !(start >= 0 && end <= 24 && end > start) || entry.StartHour == null || entry.StartHour === '')
        throw Error('Invalid schedule');
      access.schedules.push({ DayOfWeek: day, StartHour: start, EndHour: end });
    }
    access.settings = {
      EnableUserPreferenceAccess: policy.EnableUserPreferenceAccess === true ? 1 : 0,
      InvalidLoginAttemptCount: getNumber('InvalidLoginAttemptCount'),
      MaxActiveSessions: getNumber('SimultaneousStreamLimit'), RemoteClientBitrateLimit: getNumber('RemoteClientBitrateLimit'),
    };
    if (policy.MaxParentalRating != null) access.settings.MaxParentalRatingScore = getNumber('MaxParentalRating');
    if (role !== 'owner') access.password = await localPassword(account, policy);
    if (role === 'owner' || role === 'preserve' && access.password && canKeepLogin(policy)) {
      access.permissions.add('IsAdministrator');
      access.permissions.delete('IsDisabled');
      const defaults = defaultPermissions();
      for (const name of ['EnableMediaPlayback', 'EnablePlaybackRemuxing', 'EnableAudioPlaybackTranscoding',
        'EnableVideoPlaybackTranscoding', 'ForceRemoteSourceTranscoding'] as const) {
        if (policy[name] ?? defaults[name]) access.permissions.add(name);
      }
      if (policy.EnableAllFolders === true || policy.EnableAllFolders == null && !list('EnabledFolders').length)
        access.permissions.add('EnableAllFolders');
      if (policy.EnableUserPreferenceAccess == null) access.settings.EnableUserPreferenceAccess = 1;
    } else if (!policy.IsDisabled && !policy.LockedOutDate) {
      if (access.password && policy.IsDisabled === false && policy.IsAdministrator === false) access.permissions.delete('IsDisabled');
      else report('requires-action', 'user', id, 'login', 'set a local password and review access before enabling this account');
    }
    return access;
  } catch {
    if (role === 'owner') throw Error('Choose an active Emby administrator with transferable access rules.');
    report('requires-action', 'user', id, 'account policy', 'review the original restrictions before enabling this account');
    return restricted();
  }
}

export function exportedSubtitlePolicy(database: Pick<DatabaseSync, 'prepare'>, userId: string): SubtitlePermissions {
  const rows = statement(database, 'SELECT Kind, Value FROM Permissions WHERE UserId=?').all(userId)
    .map(row => ({ Kind: Number(row.Kind), Value: row.Value === 1n }));
  const grants = subtitlePermissions(rows);
  if (rows.some(row => row.Kind === permissionNames.indexOf('EnableSubtitleManagement') && row.Value)) grants.download = true;
  return grants;
}
