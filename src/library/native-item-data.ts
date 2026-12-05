import { EMPTY_ID, MIN_DATE, dateText, guid, idKey } from './records.js';
import { nativeItemDescriptor, nativeItemJsonDateState, nativeItemTypes, newNativeItemEntity,
  setNativeItemJsonDateState } from './native-item-entity.js';
import { nativeGuid } from '../users/native.js';
import { tokenizeJson } from '../core/json-tokens.js';
import type { JsonToken } from '../core/json-tokens.js';
import { quoteNativeJsonString as quoteNativeString } from '../core/json.js';
import type { LosslessJsonValue } from '../core/json.js';
import { clrTrim } from '../metadata/whitespace.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import type { NativeDateJsonState, NativeItemEntity } from './native-item-entity-contracts.js';

type JsonValueSpec = { kind: string; nullable?: boolean; readOnly?: boolean; enumValues?: readonly (string | null)[] };
export type NativeJsonField = JsonValueSpec & { name: string };
type NativeJsonIssue = 'syntax' | 'root-type' | 'property-type' | 'enum' | 'null-nonnullable';
type NativeJsonOccurrence = { name: string; value: unknown; source?: string; nameSource?: string };
type NativeJsonOccurrences = WeakMap<object, readonly NativeJsonOccurrence[]>;
type ParsedNativeJson = { value: unknown; occurrences: NativeJsonOccurrences };
type NativeDateParts = { year: number; month: number; day: number; hour: number; minute: number; second: number; fraction: string };
type DeserializeOptions = {
  skip?: boolean;
  onJsonError?: (info: { fullName: unknown; data: unknown; error: NativeItemJsonError }) => void;
  onUnknownType?: (info: { fullName: unknown }) => void;
};

// This contract follows JsonDefaults' actual type metadata. Repository-only
// fields and ignored runtime properties never enter a serialized entity.
const field = (name: string, kind: string, nullable = false, readOnly = false): Readonly<NativeJsonField> =>
  Object.freeze({ name, kind, nullable, readOnly });
const baseFields = [field('Size', 'long', true), field('Container', 'string', true), field('IsHD', 'bool', false, true),
  field('IsShortcut', 'bool'), field('ShortcutPath', 'string', true), field('Width', 'int'), field('Height', 'int'),
  field('DateLastSaved', 'date'), field('RemoteTrailers', 'MediaUrl[]', true)];
const folderFields = [field('IsRoot', 'bool')];
const videoFields = [field('AdditionalParts', 'string[]', true), field('LocalAlternateVersions', 'string[]', true),
  field('LinkedAlternateVersions', 'LinkedChild[]', true), field('Timestamp', 'Timestamp', true),
  field('SubtitleFiles', 'string[]', true), field('AudioFiles', 'string[]', true), field('HasSubtitles', 'bool'),
  field('IsPlaceHolder', 'bool'), field('DefaultVideoStreamIndex', 'int', true), field('VideoType', 'VideoType'),
  field('IsoType', 'IsoType', true), field('Video3DFormat', 'Video3DFormat', true), field('AspectRatio', 'string', true)];
const audioFields = [field('HasLyrics', 'bool', true), field('LyricFiles', 'string[]', true)];
const photoFields = [field('CameraMake', 'string', true), field('CameraModel', 'string', true), field('Software', 'string', true),
  field('ExposureTime', 'double', true), field('FocalLength', 'double', true), field('Orientation', 'Orientation', true),
  ...['Aperture', 'ShutterSpeed', 'Latitude', 'Longitude', 'Altitude'].map(name => field(name, 'double', true)),
  field('IsoSpeedRating', 'int', true)];
const nestedFields: Readonly<Record<string, readonly NativeJsonField[]>> = {
  MediaUrl: [field('Url', 'string', true), field('Name', 'string', true)],
  LinkedChild: [field('Path', 'string', true), field('Type', 'LinkedChildType'), field('LibraryItemId', 'string', true),
    field('ItemId', 'guid', true)],
  PlaylistUserPermissions: [field('UserId', 'guid'), field('CanEdit', 'bool')]
};
const enumValues: Readonly<Record<string, readonly (string | null)[]>> = {
  VideoType: ['VideoFile', 'Iso', 'Dvd', 'BluRay'], IsoType: ['Dvd', 'BluRay'],
  Video3DFormat: ['HalfSideBySide', 'FullSideBySide', 'FullTopAndBottom', 'HalfTopAndBottom', 'MVC'],
  Timestamp: ['None', 'Zero', 'Valid'], SeriesStatus: ['Continuing', 'Ended', 'Unreleased'],
  DayOfWeek: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  TrailerType: [null, 'ComingSoonToTheaters', 'ComingSoonToDvd', 'ComingSoonToStreaming', 'Archive', 'LocalTrailer'],
  LinkedChildType: ['Manual', 'Shortcut', 'LocalAlternateVersion', 'LinkedAlternateVersion'],
  MediaType: ['Unknown', 'Video', 'Audio', 'Photo', 'Book'],
  ChannelType: ['TV', 'Radio'],
  Orientation: [null, 'TopLeft', 'TopRight', 'BottomRight', 'BottomLeft', 'LeftTop', 'RightTop', 'RightBottom', 'LeftBottom'],
  CollectionType: Object.assign(['unknown', 'movies', 'tvshows', 'music', 'musicvideos', 'trailers', 'homevideos',
    'boxsets', 'books', 'photos', 'livetv', 'playlists', 'folders'], {
    101: 'tvshowseries', 102: 'tvgenres', 103: 'tvgenre', 104: 'tvlatest', 105: 'tvnextup', 106: 'tvresume',
    107: 'tvfavoriteseries', 108: 'tvfavoriteepisodes', 109: 'movielatest', 110: 'movieresume', 111: 'moviemovies',
    112: 'moviecollection', 113: 'moviefavorites', 114: 'moviegenres', 115: 'moviegenre'
  })
};

export function nativeItemJsonContract(nativeType: unknown) {
  const descriptor = nativeItemDescriptor(nativeType);
  let prefix: readonly NativeJsonField[] = [];
  switch (descriptor.type) {
    case 'AggregateFolder': prefix = [field('VirtualChildren', 'entity[]', false, true), field('PhysicalLocationsList', 'string[]', true), ...folderFields]; break;
    case 'CollectionFolder': prefix = [field('PhysicalLocationsList', 'string[]', true), field('PhysicalFolderIds', 'guid[]', true),
      field('CollectionType', 'CollectionType', true), ...folderFields]; break;
    case 'UserView': prefix = [field('ViewType', 'CollectionType', true), field('DisplayParentId', 'guid'), field('UserId', 'guid', true), ...folderFields]; break;
    case 'Playlist': prefix = [field('OwnerUserId', 'guid'), field('OpenAccess', 'bool'), field('Shares', 'PlaylistUserPermissions[]', true),
      field('PlaylistMediaType', 'MediaType'), ...folderFields]; break;
    case 'Movie': prefix = [field('TmdbCollectionName', 'string', true), ...videoFields]; break;
    case 'Episode': prefix = [...['AirsBeforeSeasonNumber', 'AirsAfterSeasonNumber', 'AirsBeforeEpisodeNumber', 'IndexNumberEnd']
      .map(name => field(name, 'int', true)), ...videoFields]; break;
    case 'Trailer': prefix = [field('TrailerTypes', 'TrailerType[]', true), ...videoFields]; break;
    case 'Series': prefix = [field('AirDays', 'DayOfWeek[]', true), field('AirTime', 'string', true), field('DisplayOrder', 'string', true),
      field('Status', 'SeriesStatus', true), ...folderFields]; break;
    case 'BoxSet': prefix = [field('DisplayOrder', 'string', true), field('LibraryFolderIds', 'guid[]', true), ...folderFields]; break;
    case 'MusicAlbum': prefix = [field('AlbumArtists', 'string[]', true), field('Artists', 'string[]', true), ...folderFields]; break;
    case 'Photo': prefix = photoFields; break;
    case 'LiveTvChannel': prefix = [field('Number', 'string', true), field('ChannelType', 'ChannelType')]; break;
    case 'LiveTvProgram': prefix = [field('SeriesName', 'string', true)]; break;
    case 'Book': prefix = [field('SupportsPlayedStatus', 'bool', false, true), field('SupportsPositionTicksResume', 'bool', false, true)]; break;
    default: prefix = descriptor.family === 'video' ? videoFields : descriptor.family === 'audio' ? audioFields
      : descriptor.family === 'folder' ? folderFields : [];
  }
  return Object.freeze([...prefix, ...baseFields]);
}

/**
 * Frozen source-of-truth projection consumed by PostgreSQL's typed Data gate.
 * Read-only properties are ignored by Json.NET before conversion, so they are
 * deliberately absent. The SQL validator must validate every occurrence of
 * every remaining known property, including duplicates and nested entries.
 */
export function nativeItemJsonValidationManifest() {
  const property = ({ kind, nullable }: NativeJsonField) => ({ kind, nullable: Boolean(nullable) });
  return {
    contracts: Object.fromEntries(nativeItemTypes.flatMap(nativeType => {
      if (!nativeItemDescriptor(nativeType).requiresJson) return [];
      return [[nativeType, Object.fromEntries(nativeItemJsonContract(nativeType)
        .filter(entry => !entry.readOnly).map(entry => [entry.name, property(entry)]))]];
    })),
    enums: Object.fromEntries(Object.entries(enumValues).map(([kind, values]) => [kind, [...values]])),
    nested: Object.fromEntries(Object.entries(nestedFields).map(([kind, fields]) =>
      [kind, Object.fromEntries(fields.filter(entry => !entry.readOnly)
        .map(entry => [entry.name, property(entry)]))])),
  };
}

/** Only this error family triggers native JsonException constructor fallback. */
export class NativeItemJsonError extends Error {
  declare readonly code: NativeJsonIssue;
  declare readonly path: string;

  constructor(code: NativeJsonIssue, path: string, message: string, cause?: unknown) {
    super(message, cause ? { cause } : undefined);
    this.name = 'NativeItemJsonError'; this.code = code; this.path = path;
  }
}
function invalid(code: NativeJsonIssue, path: string, message: string): never { throw new NativeItemJsonError(code, path, message); }
const isObject = (value: unknown): value is Record<PropertyKey, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const arrayElement = (kind: string) => field('', kind, kind === 'string' || kind === 'entity' || Object.hasOwn(nestedFields, kind));
const nativeDoubleValue = Symbol('nativeDoubleValue');
const nativeDateValue = Symbol('nativeDateValue');

function parseTypedJson(text: string): ParsedNativeJson {
  // Keep JSON.parse as the strict syntax gate; the shared token tree then
  // retains duplicate properties and lossless scalar values in source order.
  JSON.parse(text);
  const occurrences: NativeJsonOccurrences = new WeakMap();
  const materialize = (node: JsonToken): LosslessJsonValue => {
    if (node.properties) {
      const value: Record<string, LosslessJsonValue> = {}, entries: NativeJsonOccurrence[] = [];
      occurrences.set(value, entries);
      for (const [name, childNode, nameSpan] of node.properties) {
        const child = materialize(childNode);
        entries.push({ name, value: child, source: text.slice(childNode.start, childNode.end),
          nameSource: text.slice(nameSpan.start, nameSpan.end - 1) });
        // Define rather than assign so a JSON "__proto__" key remains data.
        Object.defineProperty(value, name, { value: child, enumerable: true, configurable: true, writable: true });
      }
      return value;
    }
    if (node.items) {
      const value: LosslessJsonValue[] = [], entries: NativeJsonOccurrence[] = [];
      occurrences.set(value, entries);
      for (const [index, childNode] of node.items.entries()) {
        const child = materialize(childNode);
        value.push(child);
        entries.push({ name: String(index), value: child, source: text.slice(childNode.start, childNode.end) });
      }
      return value;
    }
    return node.value;
  };
  return { value: materialize(tokenizeJson(text)), occurrences };
}

const propertyOccurrences = (value: Record<PropertyKey, unknown>, occurrences: NativeJsonOccurrences): readonly NativeJsonOccurrence[] => occurrences.get(value)
  ?? Object.entries(value).map(([name, entry]) => ({ name, value: entry, source: undefined }));

/** JsonDefaults array import. Query callers must use the persisted SQL frame. */
interface DecodeArrayOptions<Entry extends object> {
  onDateState?(entry: Entry, field: string, state: NativeDateJsonState | undefined): void;
}
export function decodeNativeJsonArray<Entry extends object>(text: string | Uint8Array, fields: readonly NativeJsonField[],
  create: () => Entry, { onDateState }: DecodeArrayOptions<Entry> = {}): (Entry | null)[] | null {
  // A byte-preserving syntax view lets JsonDefaults skip unknown strings even
  // when their UTF-8 is invalid. Decode only names and consumed field values.
  const byteSource = text instanceof Uint8Array;
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const decodeByteText = (source: string | undefined) => {
    try {
      if (source === undefined) throw new TypeError('Expected native JSON token source.');
      return utf8.decode(Buffer.from(source, 'latin1'));
    }
    catch (error) { throw new NativeItemJsonError('syntax', '$', 'Invalid native JSON UTF-8.', error); }
  };
  const syntax = byteSource ? Buffer.from(text).toString('latin1') : text;
  let parsed: ParsedNativeJson;
  try { parsed = parseTypedJson(syntax); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new NativeItemJsonError('syntax', '$', 'Invalid native JSON array.', error);
  }
  if (parsed.value === null) return null;
  if (!Array.isArray(parsed.value)) invalid('root-type', '$', 'A native document requires a JSON array.');
  const byName = new Map(fields.map(property => [property.name, property]));
  const entries: readonly unknown[] = parsed.value;
  return entries.map((value, index) => {
    if (value === null) return null;
    if (!isObject(value)) invalid('property-type', `$[${index}]`, 'A native array entry requires a JSON object.');
    const result = create();
    for (const occurrence of propertyOccurrences(value, parsed.occurrences)) {
      let name: unknown;
      try { name = byteSource ? JSON.parse(decodeByteText(occurrence.nameSource)) : occurrence.name; }
      catch (error) {
        // An invalid UTF-8 name cannot match a known property. JsonDefaults
        // skips it with its value instead of invalidating the other entries.
        if (byteSource && error instanceof NativeItemJsonError) continue;
        throw error;
      }
      if (typeof name !== 'string' || !name.isWellFormed()) invalid('syntax', `$[${index}]`, 'Invalid native JSON property name.');
      const property = byName.get(name);
      if (!property || property.readOnly) continue;
      const fieldSource = byteSource ? decodeByteText(occurrence.source) : occurrence.source;
      const fieldValue = byteSource && fieldSource !== undefined
        ? parseTypedJson(fieldSource) : { value: occurrence.value, occurrences: parsed.occurrences };
      let dateState: NativeDateJsonState | undefined;
      const converted = readValue(fieldValue.value, property, `$[${index}].${property.name}`, fieldValue.occurrences, fieldSource,
        state => { dateState = state; });
      const validateStrings = (entry: unknown): void => {
        if (typeof entry === 'string' && !entry.isWellFormed()) invalid('syntax', `$[${index}].${property.name}`, 'Invalid native JSON string.');
        if (Array.isArray(entry)) {
          const children: readonly unknown[] = entry;
          for (const child of children) validateStrings(child);
        } else if (isObject(entry)) for (const [key, child] of Object.entries(entry)) {
          validateStrings(key); validateStrings(child);
        }
      };
      validateStrings(converted);
      Object.defineProperty(result, property.name, {
        value: converted,
        enumerable: true, configurable: true, writable: true,
      });
      if (property.kind === 'date') onDateState?.(result, property.name, dateState);
    }
    return result;
  });
}

function nativeDateParts(value: string, path: string) {
  const match = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,16}))?(?:(Z)|([+-])(\d\d):(\d\d))?$/u.exec(value);
  if (!match) invalid('property-type', path, `Expected an ISO DateTime for ${path}.`);
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const offsetHour = match[10] == null ? 0 : Number(match[10]);
  const offsetMinute = match[11] == null ? 0 : Number(match[11]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month]
    || hour > 23 || minute > 59 || second > 59 || offsetHour > 14 || offsetMinute > 59
    || offsetHour === 14 && offsetMinute !== 0) {
    invalid('property-type', path, `Invalid ISO DateTime for ${path}.`);
  }
  return { year, month, day, hour, minute, second,
    fraction: (match[7] ?? '').slice(0, 7).padEnd(7, '0'), utc: match[8] === 'Z',
    offsetSign: match[9] ?? null, offsetHour, offsetMinute };
}

const padDatePart = (value: number) => String(value).padStart(2, '0');

function utcMilliseconds(parts: NativeDateParts) {
  const value = new Date(0);
  value.setUTCFullYear(parts.year, parts.month - 1, parts.day);
  value.setUTCHours(parts.hour, parts.minute, parts.second, Number(parts.fraction.slice(0, 3)));
  return value.getTime();
}

function dateWallText(parts: NativeDateParts) {
  return `${String(parts.year).padStart(4, '0')}-${padDatePart(parts.month)}-${padDatePart(parts.day)}`
    + `T${padDatePart(parts.hour)}:${padDatePart(parts.minute)}:${padDatePart(parts.second)}`;
}

function readNativeDate(value: string, path: string): { value: string; state: NativeDateJsonState } {
  const parts = nativeDateParts(value, path);
  let wall: NativeDateParts = parts;
  let kind: NativeDateJsonState['kind'] = parts.utc ? 'Utc' : 'Unspecified';
  let offsetMinutes: number | null = null;
  if (parts.offsetSign) {
    const parsedOffset = (parts.offsetHour * 60 + parts.offsetMinute) * (parts.offsetSign === '-' ? -1 : 1);
    const instant = new Date(utcMilliseconds(parts) - parsedOffset * 60000);
    if (!Number.isFinite(instant.getTime()) || instant.getFullYear() < 1 || instant.getFullYear() > 9999) {
      invalid('property-type', path, `Invalid ISO DateTime for ${path}.`);
    }
    wall = { year: instant.getFullYear(), month: instant.getMonth() + 1, day: instant.getDate(),
      hour: instant.getHours(), minute: instant.getMinutes(), second: instant.getSeconds(), fraction: parts.fraction };
    kind = 'Local';
    offsetMinutes = -instant.getTimezoneOffset();
  }
  const canonical = `${dateWallText(wall)}.${parts.fraction}Z`;
  return { value: canonical, state: { value: canonical, kind, offsetMinutes } };
}

function readValue(value: unknown, spec: JsonValueSpec, path: string, occurrences: NativeJsonOccurrences,
  source?: string, onDateState?: (state: NativeDateJsonState) => void): unknown {
  const kind = spec.kind;
  if (value === null) {
    if (spec.nullable || kind === 'string' || kind.endsWith('[]')) return null;
    if (kind === 'guid') return EMPTY_ID;
    invalid('property-type', path, `A nonnullable ${kind} cannot read null.`);
  }
  // NullableStructConverter consumes an empty string, but nullable GUIDs have
  // their own converter whose Guid.Parse failure is not a JsonException.
  if (spec.nullable && value === '' && !['string', 'guid', 'string-map'].includes(kind) && !kind.endsWith('[]')) return null;
  if (kind.endsWith('[]')) {
    if (!Array.isArray(value)) invalid('property-type', path, `Expected an array for ${path}.`);
    const entries = occurrences.get(value);
    return value.map((entry: unknown, index) => readValue(entry, arrayElement(kind.slice(0, -2)), `${path}[${index}]`, occurrences,
      entries?.[index]?.source));
  }
  if (kind === 'string-map') {
    if (!isObject(value)) invalid('property-type', path, `Expected a string dictionary for ${path}.`);
    const result = {};
    for (const entry of propertyOccurrences(value, occurrences)) Object.defineProperty(result, entry.name, {
      value: readValue(entry.value, { kind: 'string', nullable: true }, `${path}.${entry.name}`, occurrences, entry.source),
      enumerable: true, configurable: true, writable: true,
    });
    return result;
  }
  if (kind === 'string') {
    if (typeof value === 'string') return value;
    if (['number', 'bigint', 'boolean'].includes(typeof value)) return source ?? String(value);
    invalid('property-type', path, `A string converter cannot consume the complete object at ${path}.`);
  }
  if (kind === 'bool') {
    if (typeof value !== 'boolean') invalid('property-type', path, `Expected a Boolean for ${path}.`);
    return value;
  }
  if (['int', 'long', 'double', 'single'].includes(kind)) {
    const text = typeof value === 'string' ? value : source ?? String(value);
    if (kind === 'single' && typeof value === 'string' && ['NaN', 'Infinity', '-Infinity'].includes(value)) return Number(value);
    const numberPattern = typeof value === 'string'
      ? /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u
      : /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;
    if (!['string', 'number', 'bigint'].includes(typeof value) || !numberPattern.test(text)) {
      invalid('property-type', path, `Expected a JSON number for ${path}.`);
    }
    if (kind === 'single') return Math.fround(Number(text));
    if (kind === 'double') {
      const number = Number(text);
      if (!Number.isFinite(number)) invalid('property-type', path, `Out-of-range Double at ${path}.`);
      return number;
    }
    if (!(typeof value === 'string' ? /^[+-]?\d+$/u : /^-?\d+$/u).test(text)) {
      invalid('property-type', path, `Expected an integer for ${path}.`);
    }
    const integer = BigInt(text), limit = kind === 'int' ? 2147483648n : 9223372036854775808n;
    if (integer < -limit || integer >= limit) invalid('property-type', path, `Out-of-range ${kind} at ${path}.`);
    return integer >= BigInt(Number.MIN_SAFE_INTEGER) && integer <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(integer) : integer;
  }
  if (kind === 'guid') {
    if (typeof value !== 'string') invalid('property-type', path, `Expected a GUID string for ${path}.`);
    // Guid.Parse FormatException is intentionally outside the JSON fallback.
    return nativeGuid(value).toLowerCase();
  }
  if (kind === 'date') {
    if (typeof value !== 'string') {
      invalid('property-type', path, `Expected an ISO DateTime for ${path}.`);
    }
    const result = readNativeDate(value, path);
    onDateState?.(result.state);
    return result.value;
  }
  const values = spec.enumValues ?? enumValues[kind];
  if (values) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647
      && (source == null || /^-?(?:0|[1-9]\d*)$/u.test(source))) return values[value] ?? value;
    if (typeof value !== 'string') invalid('property-type', path, `Expected an enum string or integer for ${path}.`);
    const name = clrTrim(value);
    const matching = values.find(entry => entry != null && ordinalIgnoreCaseKey(entry) === ordinalIgnoreCaseKey(name));
    if (matching != null) return matching;
    if (name.includes(',')) {
      let combined = 0;
      for (const part of name.split(',')) {
        const component = clrTrim(part);
        const entry = values.findIndex(candidate => candidate != null && ordinalIgnoreCaseKey(candidate) === ordinalIgnoreCaseKey(component));
        if (entry >= 0) combined |= entry;
        else if (/^[+-]?\d+$/u.test(component) && Number(component) >= -2147483648 && Number(component) <= 2147483647) {
          combined |= Number(component);
        } else {
          invalid('enum', path, `Unknown ${kind} value at ${path}.`);
        }
      }
      return values[combined] ?? combined;
    }
    if (/^[+-]?\d+$/u.test(name)) {
      const integer = Number(name);
      if (integer >= -2147483648 && integer <= 2147483647) return values[integer] ?? integer;
    }
    invalid('enum', path, `Unknown ${kind} value at ${path}.`);
  }
  if (nestedFields[kind]) {
    if (!isObject(value)) invalid('property-type', path, `Expected a typed ${kind} object for ${path}.`);
    const defaults: Record<string, unknown> = kind === 'MediaUrl' ? { Url: null, Name: null } : kind === 'LinkedChild'
      ? { Path: null, Type: 'Manual', LibraryItemId: null, ItemId: null } : { UserId: EMPTY_ID, CanEdit: false };
    const fields = new Map(nestedFields[kind].map(property => [property.name, property]));
    for (const occurrence of propertyOccurrences(value, occurrences)) {
      const property = fields.get(occurrence.name);
      if (!property) continue;
      defaults[property.name] = readValue(occurrence.value, property, `${path}.${property.name}`, occurrences, occurrence.source);
    }
    return defaults;
  }
  throw new TypeError(`Unimplemented native JSON property kind: ${kind}`);
}

export function deserializeNativeItemData(fullName: unknown, data: unknown,
  { skip = false, onJsonError, onUnknownType }: DeserializeOptions = {}): NativeItemEntity | null {
  let descriptor: ReturnType<typeof nativeItemDescriptor>;
  try { descriptor = nativeItemDescriptor(fullName); }
  catch (error) {
    if (!(error instanceof TypeError)) throw error;
    onUnknownType?.({ fullName }); return null;
  }
  let item = newNativeItemEntity(fullName);
  if (skip || !descriptor.requiresJson || data == null) return item;
  try {
    let parsed: ParsedNativeJson;
    try { parsed = typeof data === 'string' ? parseTypedJson(data) : { value: data, occurrences: new WeakMap() }; }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new NativeItemJsonError('syntax', '$', 'Invalid native entity JSON.', error);
    }
    if (parsed.value === null) return item;
    if (!isObject(parsed.value)) invalid('root-type', '$', 'A native entity requires a JSON object.');
    const contract = nativeItemJsonContract(fullName);
    const fields = new Map(contract.map(property => [property.name, property]));
    const values = new Map<string, unknown>();
    for (const occurrence of propertyOccurrences(parsed.value, parsed.occurrences)) {
      const property = fields.get(occurrence.name);
      if (!property || property.readOnly) continue;
      let dateState: NativeDateJsonState | undefined;
      const value = readValue(occurrence.value, property, '$.' + property.name, parsed.occurrences,
        occurrence.source, state => { dateState = state; });
      item[property.name] = value;
      if (dateState) setNativeItemJsonDateState(item, property.name, dateState);
      values.set(property.name, value);
    }
    const accepted: Record<string, unknown> = {};
    for (const property of contract) if (values.has(property.name)) accepted[property.name] = values.get(property.name);
    item.Data = accepted;
    return item;
  } catch (error) {
    if (!(error instanceof NativeItemJsonError)) throw error;
    onJsonError?.({ fullName, data, error });
    item = newNativeItemEntity(fullName);
    return item;
  }
}

function dateOffsetText(minutes: number) {
  const sign = minutes < 0 ? '-' : '+';
  const absolute = Math.abs(minutes);
  return `${sign}${padDatePart(Math.floor(absolute / 60))}:${padDatePart(absolute % 60)}`;
}

export function writeNativeDate(value: unknown, state?: NativeDateJsonState | null) {
  const canonical = dateText(value ?? MIN_DATE);
  if (canonical === undefined) throw new TypeError('Expected native ISO date text.');
  const fraction = canonical.slice(20, 27);
  // JsonDateTimeConverter uses a literal Z whenever the millisecond component
  // is zero, even when the DateTime Kind is Local or Unspecified.
  if (fraction.slice(0, 3) === '000') return canonical;
  const digits = fraction.replace(/0+$/u, '');
  const suffix = state?.value === canonical && state.kind === 'Unspecified' ? ''
    : state?.value === canonical && state.kind === 'Local' ? dateOffsetText(state.offsetMinutes ?? 0) : 'Z';
  return `${canonical.slice(0, 19)}.${digits}${suffix}`;
}

function writeValue(value: unknown, spec: NativeJsonField, owner?: unknown): unknown {
  if (value == null) return null;
  if (spec.kind.endsWith('[]')) {
    if (!Array.isArray(value)) throw new TypeError(`Native ${spec.name} must be a typed array.`);
    return value.map((entry: unknown) => writeValue(entry, arrayElement(spec.kind.slice(0, -2))));
  }
  if (spec.kind === 'guid') return spec.nullable && idKey(value) === idKey(EMPTY_ID) ? null : idKey(guid(value));
  if (spec.kind === 'date') {
    return { [nativeDateValue]: writeNativeDate(value, nativeItemJsonDateState(owner, spec.name)) };
  }
  if (enumValues[spec.kind]) {
    if (typeof value === 'number') return enumValues[spec.kind][value] ?? value;
    return readValue(value, spec, '$.' + spec.name, new WeakMap());
  }
  if (nestedFields[spec.kind]) return writeObject(value, nestedFields[spec.kind]);
  // System.Text.Json uses the declared BaseItem element type for
  // AggregateFolder.VirtualChildren rather than the runtime subtype.
  if (spec.kind === 'entity') return writeObject(value, baseFields);
  if (spec.kind === 'double') return { [nativeDoubleValue]: value };
  return value;
}

function writeObject(item: unknown, fields: readonly NativeJsonField[]): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  const values: Record<string, unknown> = Object(item);
  for (const property of fields) {
    const value = values[property.name];
    if (value == null) continue;
    output[property.name] = writeValue(value, property, item);
  }
  return output;
}

function encodeNativeDouble(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError('Non-finite native JSON number.');
  if (Object.is(value, -0)) return '-0';
  const negative = value < 0;
  const source = Math.abs(value).toString().toLowerCase();
  if (source === '0') return '0';
  let digits: string;
  let exponent: number;
  if (source.includes('e')) {
    const [coefficient, sourceExponent] = source.split('e');
    digits = coefficient.replace('.', '').replace(/0+$/u, '');
    exponent = Number(sourceExponent);
  } else {
    const [integer, fraction = ''] = source.split('.');
    const combined = integer + fraction;
    const first = combined.search(/[1-9]/u);
    digits = combined.slice(first).replace(/0+$/u, '');
    exponent = integer.length - first - 1;
  }
  let encoded: string;
  if (exponent < -4 || exponent > 16) {
    encoded = digits[0] + (digits.length > 1 ? '.' + digits.slice(1) : '')
      + `E${exponent < 0 ? '-' : '+'}${String(Math.abs(exponent)).padStart(2, '0')}`;
  } else {
    const decimal = exponent + 1;
    encoded = decimal <= 0 ? `0.${'0'.repeat(-decimal)}${digits}`
      : decimal >= digits.length ? digits + '0'.repeat(decimal - digits.length)
        : `${digits.slice(0, decimal)}.${digits.slice(decimal)}`;
  }
  return negative ? '-' + encoded : encoded;
}

function encodeNativeData(value: unknown): string {
  if (value === null) return 'null';
  if (isObject(value) && Object.hasOwn(value, nativeDoubleValue)) return encodeNativeDouble(value[nativeDoubleValue]);
  // Utf8JsonWriter's typed DateTime path preserves the offset '+', unlike its
  // string encoder. Only the validated ISO text from a declared date field
  // takes this path; date-looking string fields still use native escaping.
  if (isObject(value) && Object.hasOwn(value, nativeDateValue)) return JSON.stringify(value[nativeDateValue]);
  if (typeof value === 'string') return quoteNativeString(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Non-finite native JSON number.');
    return Object.is(value, -0) ? '-0' : JSON.stringify(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return '[' + value.map(encodeNativeData).join(',') + ']';
  if (isObject(value)) return '{' + Object.entries(value).map(([key, entry]) => quoteNativeString(key) + ':' + encodeNativeData(entry)).join(',') + '}';
  throw new TypeError('Unsupported native JSON value.');
}

export function serializeNativeItemData(item: { NativeType?: unknown }, { allTypes = false } = {}) {
  const descriptor = nativeItemDescriptor(item.NativeType);
  if (!allTypes && !descriptor.requiresJson) return null;
  return encodeNativeData(writeObject(item, nativeItemJsonContract(item.NativeType)));
}
