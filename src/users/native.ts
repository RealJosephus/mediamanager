import upperMapping from './resources/invariant-upper.json' with { type: 'json' };
import { clrTrim, clrTrimStart, clrWhitespace } from '../metadata/whitespace.js';

const guidWhitespace = new RegExp(`[${clrWhitespace}]`, 'gu');
const invariantUppercase: Readonly<Record<string, string>> = upperMapping;

export const AUTHENTICATION_PROVIDER = 'Jellyfin.Server.Implementations.Users.DefaultAuthenticationProvider';
export const PASSWORD_RESET_PROVIDER = 'Jellyfin.Server.Implementations.Users.DefaultPasswordResetProvider';
export const permissionNames = Object.freeze(['IsAdministrator', 'IsHidden', 'IsDisabled', 'EnableSharedDeviceControl',
  'EnableRemoteAccess', 'EnableLiveTvManagement', 'EnableLiveTvAccess', 'EnableMediaPlayback',
  'EnableAudioPlaybackTranscoding', 'EnableVideoPlaybackTranscoding', 'EnableContentDeletion',
  'EnableContentDownloading', 'EnableSyncTranscoding', 'EnableMediaConversion', 'EnableAllDevices',
  'EnableAllChannels', 'EnableAllFolders', 'EnablePublicSharing', 'EnableRemoteControlOfOtherUsers',
  'EnablePlaybackRemuxing', 'ForceRemoteSourceTranscoding', 'EnableCollectionManagement',
  'EnableSubtitleManagement', 'EnableLyricManagement'] as const);
export const preferenceNames = Object.freeze(['BlockedTags', 'BlockedChannels', 'BlockedMediaFolders', 'EnabledDevices',
  'EnabledChannels', 'EnabledFolders', 'EnableContentDeletionFromFolders', 'LatestItemExcludes',
  'MyMediaExcludes', 'GroupedFolders', 'BlockUnratedItems', 'OrderedViews', 'AllowedTags'] as const);
export const subtitleModes = Object.freeze(['Default', 'Always', 'OnlyForced', 'None', 'Smart']);
export const syncPlayModes = Object.freeze(['CreateAndJoinGroups', 'JoinGroups', 'None']);
export const days = Object.freeze(['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Everyday', 'Weekday', 'Weekend']);
export const unratedItems = Object.freeze(['Movie', 'Trailer', 'Series', 'Music', 'Book', 'LiveTvChannel', 'LiveTvProgram', 'ChannelContent', 'Other']);
export const configurationFields = Object.freeze(['AudioLanguagePreference', 'PlayDefaultAudioTrack', 'SubtitleLanguagePreference',
  'DisplayMissingEpisodes', 'SubtitleMode', 'DisplayCollectionsView', 'EnableLocalPassword', 'HidePlayedInLatest',
  'RememberAudioSelections', 'RememberSubtitleSelections', 'EnableNextEpisodeAutoPlay'] as const);
export const configurationPreferences = Object.freeze({ OrderedViews: 'OrderedViews', GroupedFolders: 'GroupedFolders',
  MyMediaExcludes: 'MyMediaExcludes', LatestItemsExcludes: 'LatestItemExcludes' });
export const policyPreferences = Object.freeze(['BlockedTags', 'AllowedTags', 'EnabledChannels', 'EnabledDevices',
  'EnabledFolders', 'EnableContentDeletionFromFolders', 'BlockUnratedItems'] as const);
export const guidPreferences = new Set(['BlockedChannels', 'BlockedMediaFolders', 'EnabledChannels', 'EnabledFolders',
  'LatestItemExcludes', 'MyMediaExcludes', 'GroupedFolders', 'OrderedViews']);

export type UserPermission = (typeof permissionNames)[number];
export type UserPermissions = Record<UserPermission, boolean>;
export type UserPreference = (typeof preferenceNames)[number];

export interface UserAccessSchedule {
  DayOfWeek: string | number;
  StartHour: number;
  EndHour: number;
}

export interface UserConfiguration {
  AudioLanguagePreference: string | null;
  PlayDefaultAudioTrack: boolean;
  SubtitleLanguagePreference: string | null;
  DisplayMissingEpisodes: boolean;
  GroupedFolders: string[];
  SubtitleMode: string | number;
  DisplayCollectionsView: boolean;
  EnableLocalPassword: boolean;
  OrderedViews: string[];
  LatestItemsExcludes: string[];
  MyMediaExcludes: string[];
  HidePlayedInLatest: boolean;
  RememberAudioSelections: boolean;
  RememberSubtitleSelections: boolean;
  EnableNextEpisodeAutoPlay: boolean;
  CastReceiverId: string | null;
}

export interface UserPolicy extends UserPermissions {
  MaxParentalRating: number | null;
  MaxParentalSubRating: number | null;
  BlockedTags: string[];
  AllowedTags: string[];
  EnableUserPreferenceAccess: boolean;
  AccessSchedules: UserAccessSchedule[];
  BlockUnratedItems: Array<string | number>;
  EnableContentDeletionFromFolders: string[];
  EnabledDevices: string[];
  EnabledChannels: string[];
  EnabledFolders: string[];
  InvalidLoginAttemptCount: number;
  LoginAttemptsBeforeLockout: number;
  MaxActiveSessions: number;
  BlockedMediaFolders: string[] | null;
  BlockedChannels: string[] | null;
  RemoteClientBitrateLimit: number;
  AuthenticationProviderId: string | null;
  PasswordResetProviderId: string | null;
  SyncPlayAccess: string | number;
}

export function domainError(status: number, message: string) { return Object.assign(new Error(message), { status, statusCode: status }); }
export function upperInvariant(value: unknown) { return [...String(value)].map(char => invariantUppercase[char] ?? char).join(''); }
export function equalsIgnoreCase(left: unknown, right: unknown) { return upperInvariant(left ?? '') === upperInvariant(right ?? ''); }

export function parseXGuid(text: string, { collection = false } = {}) {
  if (!text.startsWith('{') || !text.endsWith('}')) return undefined;
  const source = collection ? text : text.replace(guidWhitespace, '');
  const structure = /^\{([^{}]*)\{([^{}]*)\}([^{}]*)\}$/u.exec(source);
  if (!structure || clrTrim(structure[3])) return undefined;
  const header = structure[1].split(',', 5), bytes = structure[2].split(',', 9);
  if (header.length !== 4 || clrTrim(header[3]) || bytes.length !== 8) return undefined;
  const fields = [...header.slice(0, 3), ...bytes];
  const parts = [];
  for (const [index, field] of fields.entries()) {
    const token = collection ? clrTrim(field) : field;
    if (!/^0x/iu.test(token)) return undefined;
    let digits = token.slice(2);
    if (collection) {
      digits = clrTrimStart(digits);
      if (digits.startsWith('+')) digits = clrTrimStart(digits.slice(1));
    }
    if (!/^[0-9a-f]+$/iu.test(digits)) return undefined;
    digits = digits.replace(/^0+/u, '');
    if (digits.length > (index < 3 ? 8 : 2)) return undefined;
    // Both middle fields are read as UInt32 before narrowing to UInt16.
    const width = index === 0 ? 8 : index < 3 ? 4 : 2;
    parts.push(digits.slice(-width).padStart(width, '0'));
  }
  return parts.join('');
}

export function nativeGuid(value: unknown) {
  const text = clrTrim(String(value ?? ''));
  let raw = parseXGuid(text);
  if (raw === undefined) {
    raw = text;
    if ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('(') && text.endsWith(')'))) raw = text.slice(1, -1);
    if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(raw)) raw = raw.replaceAll('-', '');
    else if (!/^[0-9a-fA-F]{32}$/.test(raw) || raw !== text) throw domainError(400, 'Invalid GUID.');
  }
  return raw.toUpperCase().replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
}
export const wireGuid = (value: unknown) => nativeGuid(value).replaceAll('-', '').toLowerCase();
export function nativeDate(value = new Date()) {
  return value.toISOString().replace('T', ' ').replace(/\.(\d+)Z$/, (_, digits: string) => {
    const fraction = digits.replace(/0+$/, '');
    return fraction ? `.${fraction}` : '';
  });
}
export function nativeDateFromUnixNanoseconds(nanoseconds: bigint) {
  if (typeof nanoseconds !== 'bigint') throw new TypeError('A bigint filesystem timestamp is required.');
  let wholeSeconds = nanoseconds / 1_000_000_000n;
  let subsecondNanoseconds = nanoseconds % 1_000_000_000n;
  if (subsecondNanoseconds < 0n) {
    wholeSeconds--;
    subsecondNanoseconds += 1_000_000_000n;
  }
  const fraction = (subsecondNanoseconds / 100n)
    .toString().padStart(7, '0').replace(/0+$/, '');
  const seconds = new Date(Number(wholeSeconds * 1_000n)).toISOString().slice(0, 19).replace('T', ' ');
  return fraction ? `${seconds}.${fraction}` : seconds;
}
export function wireDate(value: string | null | undefined) {
  if (!value) return null;
  const normalized = value.replace(' ', 'T').replace(/Z$/, '');
  const [date, fraction = ''] = normalized.split('.');
  const digits = fraction.padEnd(7, '0');
  return `${date}.${Number(digits.slice(0, 3)) === 0 ? digits : digits.replace(/0+$/, '')}Z`;
}
export function enumValue(value: unknown, values: readonly string[]) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647) return value;
  const index = values.findIndex(name => equalsIgnoreCase(name, value));
  if (index >= 0) return index;
  throw domainError(400, `Invalid enum value: ${value}`);
}
export const enumName = <Name extends string>(value: number, values: readonly Name[]): Name | number => values[value] ?? value;
export function defaultPermissions(): UserPermissions {
  // Keep the native insertion order when the initial permission rows are saved.
  return {
    IsAdministrator: false, IsDisabled: false, IsHidden: true, EnableAllChannels: true, EnableAllDevices: true,
    EnableAllFolders: true, EnableContentDeletion: false, EnableContentDownloading: true, EnableMediaConversion: true,
    EnableMediaPlayback: true, EnablePlaybackRemuxing: true, EnablePublicSharing: true, EnableRemoteAccess: true,
    EnableSyncTranscoding: true, EnableAudioPlaybackTranscoding: true, EnableLiveTvAccess: true, EnableLiveTvManagement: false,
    EnableSharedDeviceControl: true, EnableVideoPlaybackTranscoding: true, ForceRemoteSourceTranscoding: false,
    EnableRemoteControlOfOtherUsers: false, EnableCollectionManagement: false, EnableSubtitleManagement: false, EnableLyricManagement: false
  };
}
export function defaultConfiguration(): UserConfiguration {
  return { AudioLanguagePreference: null, PlayDefaultAudioTrack: true, SubtitleLanguagePreference: null,
    DisplayMissingEpisodes: false, GroupedFolders: [], SubtitleMode: 'Default', DisplayCollectionsView: false,
    EnableLocalPassword: false, OrderedViews: [], LatestItemsExcludes: [], MyMediaExcludes: [], HidePlayedInLatest: true,
    RememberAudioSelections: true, RememberSubtitleSelections: true, EnableNextEpisodeAutoPlay: true, CastReceiverId: null };
}
export function defaultPolicy(): UserPolicy {
  return { ...defaultPermissions(), EnableLiveTvManagement: true, MaxParentalRating: null, MaxParentalSubRating: null,
    BlockedTags: [], AllowedTags: [], EnableUserPreferenceAccess: true, AccessSchedules: [], BlockUnratedItems: [],
    EnableContentDeletionFromFolders: [], EnabledDevices: [], EnabledChannels: [], EnabledFolders: [],
    InvalidLoginAttemptCount: 0, LoginAttemptsBeforeLockout: -1, MaxActiveSessions: 0, BlockedMediaFolders: null,
    BlockedChannels: null, RemoteClientBitrateLimit: 0, AuthenticationProviderId: null, PasswordResetProviderId: null,
    SyncPlayAccess: 'CreateAndJoinGroups' };
}
export function normalizeMembers(value: unknown, defaults: object) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw domainError(400, 'A request body is required.');
  const result: Record<string, unknown> = { ...defaults };
  const names = Object.keys(defaults);
  for (const [key, entry] of Object.entries(value)) {
    const name = names.find(name => equalsIgnoreCase(name, key));
    if (name) result[name] = entry;
  }
  return result;
}
export function matchesUsernamePattern(name: unknown): name is string {
  // .NET Regex \w includes letters, nonspacing marks, decimal digits and connector punctuation.
  return typeof name === 'string' && name.length > 0 && !name.startsWith(' ') && !name.endsWith(' ')
    && !/[\uD800-\uDFFF]/.test(name) && /^[\p{L}\p{Mn}\p{Nd}\p{Pc} '\-._@+]+$/u.test(name);
}
export function validateUsername(name: unknown): asserts name is string {
  if (!matchesUsernamePattern(name) || ['.', '..'].includes(name)) {
    throw domainError(400, "Usernames can contain unicode symbols, numbers (0-9), dashes (-), underscores (_), apostrophes ('), and periods (.)");
  }
}
export function scheduleAllowed(user: { AccessSchedules?: readonly UserAccessSchedule[] | null }, date = new Date()) {
  const schedules = user.AccessSchedules ?? [];
  const current = date.getDay();
  const hour = date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600 + date.getMilliseconds() / 3600000;
  return !schedules.length || schedules.some(schedule => {
    const day = typeof schedule.DayOfWeek === 'string' ? days.indexOf(schedule.DayOfWeek) : schedule.DayOfWeek;
    return (day === current || day === 7 || (day === 8 && current >= 1 && current <= 5)
      || (day === 9 && (current === 0 || current === 6))) && hour >= schedule.StartHour && hour <= schedule.EndHour;
  });
}
