import { createHash } from 'node:crypto';
import { nativeGuid, nativeDateFromUnixNanoseconds } from '../../users/native.js';
import { imageTypes } from '../../metadata/image-paths.js';
import { nonemptyId } from '../../library/records.js';
import { linkedFieldIds, metadataFields } from '../../metadata/fields.js';
import { tokenizeJson } from '../../core/json-tokens.js';
import type { JsonToken } from '../../core/json-tokens.js';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

const entities = 'MediaBrowser.Controller.Entities.';
const kinds = [
  null,
  'AggregateFolder',
  'UserRootFolder',
  'Folder',
  'CollectionFolder',
  'Movies.Movie',
  'TV.Series',
  'TV.Season',
  'TV.Episode',
  'Movies.BoxSet',
  'Trailer',
  'Audio.Audio',
  'Audio.MusicAlbum',
  'Audio.MusicArtist',
  'Audio.MusicGenre',
  'MusicVideo',
  'MediaBrowser.Controller.Playlists.Playlist',
  null,
  'Video',
  null,
  'Book',
  'Genre',
  null,
  'Person',
  null,
  'Photo',
  'PhotoAlbum',
  'MediaBrowser.Controller.LiveTv.LiveTvProgram',
  'MediaBrowser.Controller.LiveTv.LiveTvChannel',
  'Studio',
  null,
  'MediaBrowser.Controller.Channels.Channel',
  'UserView',
] as const;
const qualifiedKind = (kind: string) => kind.startsWith('MediaBrowser.') ? kind : entities + kind;
export const itemTypes = kinds.map(
  (kind) => kind && qualifiedKind(kind),
);
const folders = new Set([1, 2, 3, 4, 6, 7, 9, 12, 16, 26, 31, 32]);
export const musicArtistType = qualifiedKind(kinds[13]);
export const systemRootTypes = [qualifiedKind(kinds[1]), qualifiedKind(kinds[2])];
const mediaTypes = new Map([[5, 'Video'], [8, 'Video'], [10, 'Video'], [11, 'Audio'],
  [15, 'Video'], [18, 'Video'], [20, 'Book'], [25, 'Photo']]);

export function jellyfinItemDiscriminators(type: string | null | undefined, parentId: unknown) {
  const kind = type === undefined ? -1 : itemTypes.indexOf(type);
  return { IsFolder: Number(type === musicArtistType ? Boolean(nonemptyId(parentId)) : folders.has(kind)),
    MediaType: mediaTypes.get(kind) ?? null };
}
export const scalarFields = [
  'Name',
  'OriginalTitle',
  'SortName',
  'Overview',
  'OfficialRating',
  'CustomRating',
  'CommunityRating',
  'CriticRating',
  'IndexNumber',
  'ParentIndexNumber',
  'ProductionYear',
  'RunTimeTicks',
  'Path',
  'Tagline',
  'SeriesName',
  'ExternalId',
  'PresentationUniqueKey',
  'SeriesPresentationUniqueKey',
  'PreferredMetadataLanguage',
  'PreferredMetadataCountryCode',
  'ProductionLocations',
  'Width',
  'Height',
  'Size',
  'TotalBitrate',
  'IsLocked',
  'IsMovie',
  'IsSeries',
  'IsRepeat',
  'IsInMixedFolder',
];
export const dateFields = [
  'DateCreated',
  'DateModified',
  'DateLastRefreshed',
  'DateLastSaved',
  'PremiereDate',
  'StartDate',
  'EndDate',
];
export const stateFields = [
  'Played',
  'PlayCount',
  'IsFavorite',
  'PlaybackPositionTicks',
  'Rating',
  'AudioStreamIndex',
  'SubtitleStreamIndex',
];
export const wideFields = new Set(['RunTimeTicks', 'Size', 'PlaybackPositionTicks', 'StartPositionTicks']);
export const booleanFields = new Set([
  'IsLocked',
  'IsMovie',
  'IsSeries',
  'IsRepeat',
  'IsInMixedFolder',
  'IsFavorite',
  'Played',
]);
export const epochTicks = 621355968000000000n;
export const images = imageTypes;
export const locks: ReadonlyMap<string, number> = new Map([
  ...metadataFields.map((name, id) => [name, id] as const),
  ...Object.entries(linkedFieldIds),
]);

export function fromBlob(bytes: unknown, fallback?: string) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 16) {
    if (bytes != null) throw new Error('Invalid Emby GUID representation');
    if (fallback === undefined) throw new TypeError('An Emby GUID fallback is required');
    return nativeGuid(createHash('sha256').update(fallback).digest('hex').slice(0, 32));
  }
  const value = Buffer.from(bytes);
  value.subarray(0, 4).reverse();
  value.subarray(4, 6).reverse();
  value.subarray(6, 8).reverse();
  return nativeGuid(value.toString('hex'));
}
export function toBlob(id: unknown) {
  const value = Buffer.from(nativeGuid(id).replaceAll('-', ''), 'hex');
  value.subarray(0, 4).reverse();
  value.subarray(4, 6).reverse();
  value.subarray(6, 8).reverse();
  return value;
}
export function portableValue<T>(name: string, value: T) {
  if (booleanFields.has(name)) return value ? 1 : 0;
  if (value == null) return null;
  if (wideFields.has(name)) return String(value);
  return typeof value === 'bigint' ? Number(value) : value;
}
export function exactInteger(value: unknown): bigint {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'boolean') {
    throw new TypeError('A native integer value is required');
  }
  return BigInt(value);
}

export function sqliteValue<T>(name: string, value: T) {
  return value != null && wideFields.has(name) ? exactInteger(value) : value;
}

function timestampSeconds(value: string) {
  const text = value.replace(' ', 'T');
  const millis = Date.parse(/(?:Z|[+-]\d{2}:\d{2})$/iu.test(text) ? text : text + 'Z');
  if (!Number.isFinite(millis)) throw new Error('Unsupported native timestamp: ' + value);
  return String(Math.floor(millis / 1000));
}
export const timeToSeconds = (value: string | null | undefined) => value ? timestampSeconds(value) : null;
export const fromSeconds = (value: unknown) =>
  value == null ? null : nativeDateFromUnixNanoseconds(exactInteger(value) * 1000000000n);
export const fromImageTicks = (value: unknown) =>
  value == null ? null : nativeDateFromUnixNanoseconds((exactInteger(value) - epochTicks) * 100n);
export function toImageTicks(value: string | null | undefined) {
  if (!value) return null;
  const fraction = (value.match(/\.(\d+)/u)?.[1] ?? '').padEnd(7, '0').slice(0, 7);
  return String(epochTicks + BigInt(timestampSeconds(value)) * 10000000n + BigInt(fraction));
}
export function statement(db: Pick<DatabaseSync, 'prepare'>, sql: string) {
  const query = db.prepare(sql);
  query.setReadBigInts(true);
  return query;
}

type ImmediateStatement = Pick<StatementSync, 'get' | 'all' | 'run'>;
type WriteDatabase = Pick<DatabaseSync, 'prepare' | 'exec'> & {
  writeStatement?(sql: string, bigInts: boolean): ImmediateStatement;
};

// Each writer owns its statements for one exchange. Active iterators use
// independent statements so nested scans cannot reset an open cursor.
export function withWriteStatements(database: Pick<DatabaseSync, 'prepare' | 'exec'>): WriteDatabase {
  const cache = new Map<string, StatementSync>();
  return {
    prepare: sql => database.prepare(sql),
    exec: sql => database.exec(sql),
    writeStatement(sql, bigInts) {
      const key = (bigInts ? 'i' : 'n') + sql;
      const existing = cache.get(key);
      if (existing) return existing;
      const query = bigInts ? statement(database, sql) : database.prepare(sql);
      // Edited field combinations can produce many distinct UPDATE shapes.
      if (cache.size >= 128) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
      }
      cache.set(key, query);
      return query;
    },
  };
}
export function writeStatement(db: WriteDatabase, sql: string, bigInts = false): ImmediateStatement {
  return db.writeStatement?.(sql, bigInts) ?? (bigInts ? statement(db, sql) : db.prepare(sql));
}
export type ParsedImage = { Path: string; DateModified: string; ImageType: string; Width: number; Height: number };
export function decodeEmbyImage(value: string) {
  const match = /^([^*]+)\*(-?\d+)\*([^*]+)\*(\d+)\*(\d+)(\*.*)?$/su.exec(value);
  if (!match || !images.includes(match[3])) return null;
  const image: ParsedImage = {
    Path: match[1], DateModified: match[2], ImageType: match[3], Width: Number(match[4]), Height: Number(match[5]),
  };
  if (!Number.isSafeInteger(image.Width) || !Number.isSafeInteger(image.Height)) return null;
  // Orientation and any later Emby fields belong to this particular image.
  return { image, suffix: match[6] ?? '' };
}
export function imageEntries(raw: string | null | undefined): ({ raw: string } | ParsedImage)[] {
  return (raw || '')
    .split('|')
    .filter(Boolean)
    .map(value => decodeEmbyImage(value)?.image ?? { raw: value });
}
export type ProviderId = [name: string, value: string | null];
export function providers(raw: string | null | undefined): ProviderId[] {
  return (raw || '')
    .split('|')
    .filter(Boolean)
    .map<ProviderId>((pair) => {
      const i = pair.indexOf('=');
      return i < 1 ? [pair, null] : [pair.slice(0, i), pair.slice(i + 1)];
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}
export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export const keyFor = (type: string, ...ids: readonly (string | number | bigint | null | undefined)[]) => [type, ...ids].join('/');
export function jsonProperty(node: JsonToken, name: string) {
  const matches = node.properties?.filter(([key]) => key === name) ?? [];
  if (matches.length > 1) throw new Error('Ambiguous JSON property ' + name);
  return matches[0]?.[1];
}
// Edit only the selected JSON value spans. Other numeric tokens may exceed
// JavaScript's integer precision and other fields may occur more than once.
type JsonReplacement = (original: string, property: JsonToken | undefined) => string;
const isJsonReplacement = (value: unknown): value is JsonReplacement => typeof value === 'function';
export function editObjectFields(original: string | null | undefined, fields: Readonly<Record<string, unknown>>) {
  original ||= '{}';
  const parsed: unknown = JSON.parse(original);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected JSON object');
  const node = tokenizeJson(original),
    edits: [start: number, end: number, json: string | undefined][] = [],
    added: string[] = [];
  for (const [name, value] of Object.entries(fields)) {
    const token = jsonProperty(node, name);
    const json = isJsonReplacement(value) ? value(original, token) : JSON.stringify(value);
    if (token) edits.push([token.start, token.end, json]);
    else added.push(JSON.stringify(name) + ':' + json);
  }
  if (added.length)
    edits.push([node.end - 1, node.end - 1, (node.properties?.length ? ',' : '') + added.join(',')]);
  let result = original;
  for (const [start, end, json] of edits.sort((a, b) => b[0] - a[0]))
    result = result.slice(0, start) + json + result.slice(end);
  return result;
}
