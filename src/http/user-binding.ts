import { BindingError, jsonSource, type ParsedRequestBody } from './binding.js';
import { permissionNames, configurationFields, configurationPreferences, subtitleModes, syncPlayModes,
  days, unratedItems, nativeGuid, equalsIgnoreCase } from '../users/native.js';

type UserScalarType = 'string' | 'boolean' | 'integer' | 'number' | 'guid' | 'date';
interface UserRuleOptions {
  clrType?: string;
  nullable?: boolean;
}
type UserObjectRule = UserRuleOptions & { type: 'object'; fields: Readonly<Record<string, UserRule>> };
type UserRule = UserRuleOptions & ({ type: UserScalarType }
  | { type: 'enum'; values: readonly string[] }
  | { type: 'array'; item: UserRule }
  | UserObjectRule);

type UserBodyValue = string | number | boolean | null | UserBodyValue[] | UserBodyObject;
export interface UserBodyObject {
  [name: string]: UserBodyValue | undefined;
}

const string = { type: 'string', nullable: true } satisfies UserRule;
const bool = { type: 'boolean' } satisfies UserRule;
const integer = { type: 'integer' } satisfies UserRule;
const decimal = { type: 'number' } satisfies UserRule;
const guid = { type: 'guid' } satisfies UserRule;
const array = (item: UserRule): UserRule => ({ type: 'array', item, nullable: true });
const enumeration = (values: readonly string[], clrType: string): UserRule => ({ type: 'enum', values, clrType });
const configuration = {
  ...Object.fromEntries(configurationFields.map(name => [name, name.endsWith('LanguagePreference') ? string : bool])),
  ...Object.fromEntries(Object.keys(configurationPreferences).map(name => [name, array(guid)])),
  SubtitleMode: enumeration(subtitleModes, 'Jellyfin.Database.Implementations.Enums.SubtitlePlaybackMode'), CastReceiverId: string
} satisfies UserObjectRule['fields'];
const schedule = { UserId: guid, DayOfWeek: enumeration(days, 'Jellyfin.Database.Implementations.Enums.DynamicDayOfWeek'), StartHour: decimal, EndHour: decimal } satisfies UserObjectRule['fields'];
const policy = {
  ...Object.fromEntries(permissionNames.map(name => [name, bool])),
  EnableUserPreferenceAccess: bool,
  ...Object.fromEntries(['MaxParentalRating', 'MaxParentalSubRating'].map(name => [name, { ...integer, nullable: true }])),
  ...Object.fromEntries(['InvalidLoginAttemptCount', 'LoginAttemptsBeforeLockout', 'MaxActiveSessions', 'RemoteClientBitrateLimit'].map(name => [name, integer])),
  ...Object.fromEntries(['BlockedTags', 'AllowedTags', 'EnableContentDeletionFromFolders', 'EnabledDevices'].map(name => [name, array(string)])),
  ...Object.fromEntries(['EnabledChannels', 'EnabledFolders', 'BlockedMediaFolders', 'BlockedChannels'].map(name => [name, array(guid)])),
  AccessSchedules: array({ type: 'object', fields: schedule, nullable: true }),
  BlockUnratedItems: array(enumeration(unratedItems, 'Jellyfin.Data.Enums.UnratedItem')),
  AuthenticationProviderId: string, PasswordResetProviderId: string,
  SyncPlayAccess: enumeration(syncPlayModes, 'Jellyfin.Database.Implementations.Enums.SyncPlayUserAccessType')
} satisfies UserObjectRule['fields'];
const user = {
  ...Object.fromEntries(['Name', 'ServerId', 'ServerName', 'PrimaryImageTag'].map(name => [name, string])), Id: guid,
  ...Object.fromEntries(['HasPassword', 'HasConfiguredPassword', 'HasConfiguredEasyPassword', 'EnableAutoLogin'].map(name => [name, { ...bool, nullable: true }])),
  LastLoginDate: { type: 'date', nullable: true }, LastActivityDate: { type: 'date', nullable: true },
  PrimaryImageAspectRatio: { ...decimal, nullable: true },
  Configuration: { type: 'object', fields: configuration, nullable: true }, Policy: { type: 'object', fields: policy, nullable: true }
} satisfies UserObjectRule['fields'];
const schemas = {
  login: { Username: string, Pw: string }, create: { Name: string, Password: string }, configuration, policy,
  password: { CurrentPassword: string, CurrentPw: string, NewPw: string, ResetPassword: bool }, update: user
} satisfies Readonly<Record<string, UserObjectRule['fields']>>;
const embyConfiguration = {
  ...configuration,
  SubtitleMode: enumeration([...subtitleModes, 'HearingImpaired'], 'SubtitlePlaybackMode'),
};
const embySchemas = {
  ...schemas,
  configuration: embyConfiguration,
  update: { ...user, Configuration: { ...user.Configuration, fields: embyConfiguration } },
  policy: { ...policy, IsTagBlockingModeInclusive: bool, AllowTagOrRating: bool, EnableSubtitleDownloading: bool },
} satisfies Readonly<Record<keyof typeof schemas, UserObjectRule['fields']>>;
export type UserRequestKind = keyof typeof schemas;
const clrTypes: Readonly<Partial<Record<UserRule['type'], string>>> = {
  boolean: 'System.Boolean', integer: 'System.Int32', number: 'System.Double', guid: 'System.Guid',
  date: 'System.DateTime', string: 'System.String'
};

interface SourceLocation {
  line: number;
  position: number;
}
type LocationFrame = { path: string | null; depth: number } & (
  { kind: 'value' | 'object' | 'object-after' } | { kind: 'array' | 'array-after'; item: number }
);

function sourceLocations(text: string) {
  const locations = new Map<string, SourceLocation>();
  let index = 0, scanned = 0, line = 0, bytePos = 0;
  const maxRecordedDepth = 32;
  const advancePosition = (target: number) => {
    while (scanned < target) {
      const code = text.charCodeAt(scanned);
      if (code === 0x0a) { line++; bytePos = 0; scanned++; }
      else if (code <= 0x7f) { bytePos += 1; scanned++; }
      else if (code <= 0x7ff) { bytePos += 2; scanned++; }
      else if (code >= 0xd800 && code <= 0xdbff && scanned + 1 < text.length) {
        const low = text.charCodeAt(scanned + 1);
        if (low >= 0xdc00 && low <= 0xdfff) { bytePos += 4; scanned += 2; }
        else { bytePos += 3; scanned++; }
      } else { bytePos += 3; scanned++; }
    }
    return { line, position: bytePos };
  };
  const whitespace = () => {
    while (index < text.length) {
      const code = text.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index++;
      else break;
    }
  };
  function quoted(parse: boolean): string | null {
    const start = index++;
    while (index < text.length) {
      const ch = text[index++];
      if (ch === '"') break;
      if (ch === '\\') index++;
    }
    return parse ? JSON.parse(text.slice(start, index)) : null;
  }
  const stack: LocationFrame[] = [{ kind: 'value', path: '$', depth: 0 }];
  while (stack.length && index < text.length) {
    const frame = stack.pop();
    if (frame === undefined) break;
    whitespace();
    if (frame.kind === 'value') {
      const ch = text[index];
      if (ch === '{') {
        index++;
        whitespace();
        if (text[index] === '}') {
          index++;
          if (frame.path !== null) locations.set(frame.path, advancePosition(index));
        } else {
          stack.push({ kind: 'object', path: frame.path, depth: frame.depth });
        }
      } else if (ch === '[') {
        index++;
        whitespace();
        if (text[index] === ']') {
          index++;
          if (frame.path !== null) locations.set(frame.path, advancePosition(index));
        } else {
          stack.push({ kind: 'array', path: frame.path, depth: frame.depth, item: 0 });
        }
      } else if (ch === '"') {
        quoted(false);
        if (frame.path !== null) locations.set(frame.path, advancePosition(index));
      } else {
        while (index < text.length && !/[\s,}\]]/.test(text[index])) index++;
        if (frame.path !== null) locations.set(frame.path, advancePosition(index));
      }
    } else if (frame.kind === 'object') {
      const recordChild = frame.path !== null && frame.depth < maxRecordedDepth;
      const key = quoted(recordChild);
      whitespace();
      if (text[index] === ':') index++;
      const childPath = recordChild ? `${frame.path}.${key}` : null;
      stack.push({ kind: 'object-after', path: frame.path, depth: frame.depth });
      stack.push({ kind: 'value', path: childPath, depth: frame.depth + 1 });
    } else if (frame.kind === 'object-after') {
      if (text[index] === ',') {
        index++;
        stack.push({ kind: 'object', path: frame.path, depth: frame.depth });
      } else {
        if (text[index] === '}') index++;
        if (frame.path !== null) locations.set(frame.path, advancePosition(index));
      }
    } else if (frame.kind === 'array') {
      const recordChild = frame.path !== null && frame.depth < maxRecordedDepth;
      const childPath = recordChild ? `${frame.path}[${frame.item}]` : null;
      stack.push({ kind: 'array-after', path: frame.path, depth: frame.depth, item: frame.item + 1 });
      stack.push({ kind: 'value', path: childPath, depth: frame.depth + 1 });
    } else if (frame.kind === 'array-after') {
      if (text[index] === ',') {
        index++;
        stack.push({ kind: 'array', path: frame.path, depth: frame.depth, item: frame.item });
      } else {
        if (text[index] === ']') index++;
        if (frame.path !== null) locations.set(frame.path, advancePosition(index));
      }
    }
  }
  return locations;
}

type RawTokens = WeakMap<object, Map<string, string>>;
function convert(value: unknown, rule: UserObjectRule & { nullable?: false }, path: string, raw: RawTokens): UserBodyObject;
function convert(value: unknown, rule: UserRule, path: string, raw: RawTokens, container: object, key: string): UserBodyValue;
function convert(value: unknown, rule: UserRule, path: string, raw: RawTokens, container?: object, key?: string): UserBodyValue {
  const fail = () => { throw new BindingError(path, `The JSON value could not be converted to ${rule.clrType ?? clrTypes[rule.type] ?? rule.type}. Path: ${path}.`); };
  if (value === null || value === '' && rule.nullable && ['boolean', 'integer', 'number', 'date'].includes(rule.type)) {
    if (rule.nullable) return null;
    if (rule.type === 'guid') return '00000000000000000000000000000000';
    return fail();
  }
  const token = container !== undefined && key !== undefined ? raw.get(container)?.get(key) : undefined;
  if (rule.type === 'string') {
    if (!['string', 'number', 'bigint', 'boolean'].includes(typeof value)) return fail();
    return typeof value === 'string' ? value : token ?? String(value);
  }
  if (rule.type === 'boolean') return typeof value === 'boolean' ? value : fail();
  if (rule.type === 'integer') {
    if (typeof value === 'number' && token && !/^-?\d+$/.test(token)) return fail();
    if (typeof value === 'string' && /^[+-]?\d+$/.test(value)) value = Number(value);
    return typeof value === 'number' && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647 ? value : fail();
  }
  if (rule.type === 'number') {
    if (typeof value === 'string' && /^(?:[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|Infinity)|NaN)$/.test(value)) value = Number(value);
    return typeof value === 'number' ? value : fail();
  }
  if (rule.type === 'guid') {
    if (typeof value !== 'string') return fail();
    try { return nativeGuid(value); } catch {
      // The native Guid converter throws a FormatException at the model root.
      if (/^\$\.(OrderedViews|GroupedFolders|MyMediaExcludes|LatestItemsExcludes)\[/i.test(path)) {
        throw new BindingError('', 'Unrecognized Guid format.');
      }
      return fail();
    }
  }
  if (rule.type === 'enum') {
    if (typeof value === 'number' && token && !/^-?\d+$/.test(token)) return fail();
    if (typeof value === 'number' && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647) return value;
    if (typeof value !== 'string') return fail();
    const text = value.trim();
    if (/^[+-]?\d+$/.test(text) && Number(text) >= -2147483648 && Number(text) <= 2147483647) return Number(text);
    const indices = text.split(',').map(part => rule.values.findIndex(name => equalsIgnoreCase(name, part.trim())));
    return indices.every(index => index >= 0) ? indices.reduce((combined, index) => combined | index, 0) : fail();
  }
  if (rule.type === 'date') return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : fail();
  if (rule.type === 'array') return Array.isArray(value) ? value.map((entry: unknown, index) => convert(entry, rule.item, `${path}[${index}]`, raw, value, String(index))) : fail();
  if (rule.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
    const result: UserBodyObject = {};
    for (const [key, entry] of Object.entries(value)) {
      const name = Object.keys(rule.fields).find(name => equalsIgnoreCase(name, key));
      if (name) result[name] = convert(entry, rule.fields[name], `${path}.${key}`, raw, value, key);
    }
    return result;
  }
  throw new TypeError(`Unsupported binding type: ${rule.type}`);
}

function modelObject(value: UserBodyValue | undefined): UserBodyObject | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value;
}

export function validateUserBody(kind: UserRequestKind, body: ParsedRequestBody, emby = false, includeSubtitlePermissions = false) {
  const fields = emby ? embySchemas[kind] : kind === 'policy' && includeSubtitlePermissions
    ? { ...policy, EnableEmbySubtitleDownloading: bool, EnableEmbySubtitleDeletion: bool } : schemas[kind];
  if (!fields) throw new TypeError(`Unsupported user request: ${kind}`);
  const raw: RawTokens = new WeakMap();
  const source = body[jsonSource];
  let input: unknown = body;
  if (source) input = JSON.parse(source, function (this: object, key: string, value: unknown, context?: { source?: string }) {
    if (context?.source !== undefined) {
      let tokens = raw.get(this);
      if (!tokens) raw.set(this, tokens = new Map());
      tokens.set(key, context.source);
    }
    return value;
  });
  let result: UserBodyObject;
  try { result = convert(input, { type: 'object', fields }, '$', raw); }
  catch (error) {
    if (!(error instanceof BindingError)) throw error;
    const parameter = { login: 'request', create: 'request', configuration: 'userConfig', policy: 'newPolicy', password: 'request', update: 'updateUser' }[kind];
    const locations = source ? sourceLocations(source) : null;
    for (const path of Object.keys(error.errors)) {
      const location = locations?.get(path);
      if (location) error.errors[path] = error.errors[path].map(message => message.replace(`Path: ${path}.`, `Path: ${path} | LineNumber: ${location.line} | BytePositionInLine: ${location.position}.`));
    }
    error.errors = { [parameter]: [`The ${parameter} field is required.`], ...error.errors };
    throw error;
  }
  const errors: Record<string, string[]> = {};
  const required = (object: UserBodyObject, field: string, prefix = '') => {
    if (object[field] === undefined || object[field] === null || typeof object[field] === 'string' && !object[field].trim()) errors[prefix + field] = [`The ${field} field is required.`];
  };
  if (kind === 'create') required(result, 'Name');
  if (emby && kind === 'policy') {
    if (result.IsTagBlockingModeInclusive) {
      if (Array.isArray(result.AllowedTags) && result.AllowedTags.length) {
        throw new BindingError('AllowedTags', 'Cannot replace two tag restrictions with one inclusive list.');
      }
      result.AllowedTags = result.BlockedTags ?? [];
      result.BlockedTags = [];
    }
    if (result.AllowTagOrRating && result.MaxParentalRating != null
      && [result.BlockedTags, result.AllowedTags].some(tags => Array.isArray(tags) && tags.length)) {
      throw new BindingError('AllowTagOrRating', 'Combined tag and rating restrictions require both conditions.');
    }
  }
  if (kind === 'policy' || kind === 'update' && result.Policy !== null) {
    const target = kind === 'policy' ? result : modelObject(result.Policy) ?? {};
    for (const field of ['PasswordResetProviderId', 'AuthenticationProviderId']) required(target, field, kind === 'update' ? 'Policy.' : '');
  }
  if (kind === 'configuration' || kind === 'update' && result.Configuration) {
    const target = kind === 'configuration' ? result : modelObject(result.Configuration);
    if (target) for (const field of Object.keys(configurationPreferences)) if (target[field] === null) required(target, field, kind === 'update' ? 'Configuration.' : '');
  }
  if (Object.keys(errors).length) { const error = new BindingError('', 'One or more validation errors occurred.'); error.errors = errors; throw error; }
  return result;
}
