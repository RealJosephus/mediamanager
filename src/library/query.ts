import { cleanValue, guid, idKey, libraryError, repositoryCleanName, repositoryValue, unsupported } from './records.js';
import { BindingError } from '../http/binding.js';
import { embyFormatKeys, type EmbyFormatKey, type EmbyMediaFacet } from '../database/postgres-media-facets.js';
import { clrTrim } from '../metadata/whitespace.js';
import { parseInvariantDate } from '../core/invariant-date-parse.js';
import { getRatingScore } from '../core/localization-data.js';
import type { RatingScore } from '../core/localization-data.js';
import { imageTypes as imageTypeNames } from '../metadata/image-paths.js';
import { compareOrderValues, sortMemoryItems } from './memory-sort.js';
import type { MemorySortContext, MemorySortItem, OrderValue, SortUserData } from './memory-sort.js';
import { randomBytes } from 'node:crypto';
import { parseXGuid } from '../users/native.js';
import { enumValues } from './native-item-schema.js';
import { locationFilter } from './location-filter.js';
import type { PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import { failureProperty } from '../core/operation-failure.js';
import type { SeriesReferenceItem } from './series-reference.js';

export const itemFilterNames = ['', 'IsFolder', 'IsNotFolder', 'IsUnplayed', 'IsPlayed', 'IsFavorite', '',
  'IsResumable', 'Likes', 'Dislikes', 'IsFavoriteOrLikes'];
export function repositoryItemKind(value: string) {
  switch (value.toLowerCase()) {
    case 'tvchannel': return 'LiveTvChannel';
    case 'tvprogram': return 'LiveTvProgram';
    default: return value;
  }
}
const arrays = {
  includeitemtypes: ',', excludeitemtypes: ',', ids: ',', excludeitemids: ',', mediatypes: ',', fields: ',', filters: ',',
  years: ',', locationtypes: ',', excludelocationtypes: ',',
  enableimagetypes: ',',
} as const;
const bools = new Set(['recursive', 'collapseboxsetitems', 'enabletotalrecordcount', 'enableimages', 'enableuserdata', 'isfavorite', 'isplayed', 'ismissing', 'isunaired', 'islocked', 'isplaceholder', 'ismovie', 'isseries', 'issports', 'isnews', 'iskids', 'is3d', 'ishd', 'is4k', 'hassubtitles', 'hasoverview', 'hasofficialrating', 'hasparentalrating', 'hasimdbid', 'hastmdbid', 'hastvdbid', 'hasthemesong', 'hasthemevideo', 'hasspecialfeature', 'hastrailer'] as const);
const integers = new Set(['startindex', 'limit', 'indexnumber', 'parentindexnumber', 'imagetypelimit', 'minwidth', 'minheight', 'maxwidth', 'maxheight'] as const);
const doubles = new Set(['mincommunityrating', 'mincriticrating'] as const);
const strings = new Set(['parentid', 'userid', 'adjacentto', 'searchterm', 'namestartswith', 'namestartswithorgreater', 'namelessthan', 'minpremieredate', 'maxpremieredate', 'mindatelastsaved', 'mindatelastsavedforuser', 'minofficialrating', 'maxofficialrating', 'person'] as const);
type SetMember<Values> = Values extends ReadonlySet<infer Value> ? Value : never;
const formatKeys = new Set(embyFormatKeys);
export type EmbyMediaPage = {
  facet: 'media';
  field: EmbyMediaFacet;
  ids?: readonly string[];
  startIndex: number;
  limit?: number;
  descending: boolean;
  searchTerm?: string;
  startsWith?: string;
  lowerBound?: string;
  upperBound?: string;
  enableTotalRecordCount: boolean;
};
export type EmbyFacetPage = EmbyTagPage | EmbyMediaPage | {
  facet: 'years' | 'ratings';
  startIndex: number;
  limit?: number;
  descending: boolean;
  enableTotalRecordCount: boolean;
};
export interface EmbyTagPage {
  facet: 'tags';
  ids?: readonly string[];
  mediaIds?: readonly string[];
  startIndex: number;
  limit?: number;
  descending: boolean;
  sortBy?: string;
  enableTotalRecordCount: boolean;
  searchTerm?: string;
  startsWith?: string;
  lowerBound?: string;
  upperBound?: string;
}

type QueryFlag = SetMember<typeof bools> | 'wassearched' | 'canedititems' | 'groupprogramsbyseries' | 'isneworpremiere' | 'hasaired' | 'isresumable'
  | 'isfolder' | 'projecttomedia' | 'likes' | 'favoriteorlikes' | 'isspecialepisode' | 'isstandalonespecial' | 'haslyrics' | 'isduplicate';
type QueryList = EmbyFormatKey | Exclude<keyof typeof arrays, 'years'> | 'sortby' | 'sortorder' | 'videotypes' | 'seriesstatuses'
  | 'imagetypes' | 'audiolanguages' | 'subtitlelanguages' | 'artists' | 'albums' | 'genres' | 'studios' | 'tags' | 'officialratings'
  | 'personids' | 'persontypes' | 'albumids' | 'artistids' | 'albumartistids' | 'contributingartistids' | 'excludeartistids'
  | 'genreids' | 'studioids' | 'listitemids' | 'tagids';
export type ParsedItemQuery = Partial<Record<QueryFlag, boolean>> & Partial<Record<QueryList, string[]>>
  & Partial<Record<SetMember<typeof integers> | SetMember<typeof doubles>, number>> & Partial<Record<SetMember<typeof strings>, string>>
  & { years?: number[]; minparentalrating?: RatingScore; maxparentalrating?: RatingScore; startitemid?: string;
    artiststartswithorgreater?: string; albumartiststartswithorgreater?: string };
type QueryEntry = [name: string, value: unknown];
const idLists = ['ids', 'excludeitemids'] as const;
type QueryIdList = (typeof idLists)[number];
type SortQuery = { sortby?: readonly string[] | null; sortorder?: readonly string[] | null; searchterm?: string | null };
type ItemSortOptions<Item extends MemorySortItem> = {
  memory?: boolean;
  sortNameFor?(item: Item): OrderValue;
  memoryContext?: MemorySortContext<Item>;
  repositorySortValue?(item: Item, column: string, query: SortQuery): OrderValue;
};
function hasValue<Value extends string>(values: ReadonlySet<Value>, candidate: string): candidate is Value {
  const allValues: ReadonlySet<string> = values;
  return allValues.has(candidate);
}
const isStringList = (key: string): key is keyof typeof arrays => Object.hasOwn(arrays, key);
const queryValues = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [value];
const stringItems = (values: readonly unknown[]): string[] => values.map(value => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') throw new TypeError('An item query list requires string values.');
  return value;
});
const transport = new Set(['api_key', 'apikey', 'x-emby-token', 'x-mediabrowser-token', 'culture', 'ui-culture',
  'x-emby-client', 'x-emby-device-name', 'x-emby-device-id', 'x-emby-client-version', 'x-emby-language', 'reqformat',
  'enableresumable', 'enablerewatching', 'nextupdatecutoff', 'minindexnumber']);
const sorts = new Map(Object.entries({ Default: 'SortName', AiredEpisodeOrder: 'SortName', AlbumArtist: 'repository:AlbumArtist', Artist: 'repository:Artist', Random: 'Random', Studio: 'repository:Studio', SeriesDatePlayed: 'repository:SeriesDatePlayed', SortName: 'SortName', Name: 'CleanName', Album: 'Album', DateCreated: 'DateCreated', OfficialRating: 'InheritedParentalRatingValue', PremiereDate: 'PremiereDate', StartDate: 'StartDate', Runtime: 'RunTimeTicks', CommunityRating: 'CommunityRating', ProductionYear: 'ProductionYear', CriticRating: 'CriticRating', IsFolder: 'IsFolder', SeriesSortName: 'SeriesName', VideoBitRate: 'TotalBitrate', AirTime: 'SortName', DateLastContentAdded: 'DateLastMediaAdded', ParentIndexNumber: 'ParentIndexNumber', IndexNumber: 'IndexNumber', DatePlayed: '@LastPlayedDate', PlayCount: '@PlayCount', IsPlayed: '@Played', IsUnplayed: '@Unplayed', IsFavoriteOrLiked: '@IsFavorite' }).map(([key, value]) => [key.toLowerCase(), value]));
const scalarNames: Readonly<Record<string, string>> = {
  recursive: 'recursive', enabletotalrecordcount: 'enableTotalRecordCount', enableimages: 'enableImages', enableuserdata: 'enableUserData',
  collapseboxsetitems: 'collapseBoxSetItems', isfolder: 'isFolder', projecttomedia: 'projectToMedia',
  isspecialepisode: 'isSpecialEpisode', isstandalonespecial: 'isStandaloneSpecial', startitemid: 'startItemId',
  isfavorite: 'isFavorite', isplayed: 'isPlayed', ismissing: 'isMissing', isunaired: 'isUnaired', islocked: 'isLocked', isplaceholder: 'isPlaceHolder',
  ismovie: 'isMovie', isseries: 'isSeries', issports: 'isSports', isnews: 'isNews', iskids: 'isKids', isduplicate: 'isDuplicate',
  is3d: 'is3D', ishd: 'isHd', is4k: 'is4K', hassubtitles: 'hasSubtitles', hasoverview: 'hasOverview',
  hasofficialrating: 'hasOfficialRating', hasparentalrating: 'hasParentalRating', hasimdbid: 'hasImdbId',
  hasthemesong: 'hasThemeSong', hasthemevideo: 'hasThemeVideo', hasspecialfeature: 'hasSpecialFeature', hastrailer: 'hasTrailer',
  hastmdbid: 'hasTmdbId', hastvdbid: 'hasTvdbId', startindex: 'startIndex', limit: 'limit', indexnumber: 'indexNumber',
  parentindexnumber: 'parentIndexNumber', imagetypelimit: 'imageTypeLimit', minwidth: 'minWidth', minheight: 'minHeight',
  maxwidth: 'maxWidth', maxheight: 'maxHeight', mincommunityrating: 'minCommunityRating', mincriticrating: 'minCriticRating',
  parentid: 'parentId', userid: 'userId', adjacentto: 'adjacentTo', searchterm: 'searchTerm', namestartswith: 'nameStartsWith',
  namestartswithorgreater: 'nameStartsWithOrGreater', namelessthan: 'nameLessThan', minpremieredate: 'minPremiereDate',
  maxpremieredate: 'maxPremiereDate', mindatelastsaved: 'minDateLastSaved',
  mindatelastsavedforuser: 'minDateLastSavedForUser',
  minofficialrating: 'minOfficialRating', maxofficialrating: 'maxOfficialRating',
  person: 'person',
};
const videoTypes = new Map(['VideoFile', 'Iso', 'Dvd', 'BluRay'].map(value => [value.toLowerCase(), value]));
const seriesStatuses = new Map(['Continuing', 'Ended', 'Unreleased'].map(value => [value.toLowerCase(), value]));
const imageTypes = new Map(imageTypeNames.map((value, index) => [value.toLowerCase(), { name: value, number: index }]));
// The enum's declared values, rather than OrderMapper's columns, determine
// numeric ASP.NET binding. Undefined signed Int32 values remain valid enums.
const itemSortNames = ['Default', 'AiredEpisodeOrder', 'Album', 'AlbumArtist', 'Artist', 'DateCreated', 'OfficialRating',
  'DatePlayed', 'PremiereDate', 'StartDate', 'SortName', 'Name', 'Random', 'Runtime', 'CommunityRating', 'ProductionYear',
  'PlayCount', 'CriticRating', 'IsFolder', 'IsUnplayed', 'IsPlayed', 'SeriesSortName', 'VideoBitRate', 'AirTime', 'Studio',
  'IsFavoriteOrLiked', 'DateLastContentAdded', 'SeriesDatePlayed', 'ParentIndexNumber', 'IndexNumber'];
const sortOrderNames = ['Ascending', 'Descending'];

function enumCollection(entries: readonly QueryEntry[], key: string, names: readonly string[]) {
  const numbers = new Map(names.map((name, index) => [name.toLowerCase(), BigInt(index)]));
  const occurrences = entries.filter(([name]) => name.toLowerCase() === key)
    .flatMap(([, raw]) => queryValues(raw));
  const candidates = occurrences.length === 1
    ? String(occurrences[0] ?? '').split(',').filter(value => value !== '') : occurrences;
  const result: string[] = [];
  for (const value of candidates) {
    let combined = 0n, valid = true;
    // Repeated query occurrences retain commas. EnumConverter combines their
    // comma-bearing values with bitwise OR, including non-flags enums.
    for (const part of String(value ?? '').split(',')) {
      const token = clrTrim(part), named = numbers.get(token.toLowerCase());
      let number = named;
      if (number === undefined) {
        if (!/^[+-]?\d+$/u.test(token)) { valid = false; break; }
        number = BigInt(token);
        if (number < -2147483648n || number > 2147483647n) { valid = false; break; }
      }
      combined |= BigInt.asUintN(32, number);
    }
    // The native binder logs FormatException and drops only that occurrence.
    if (valid) {
      const number = BigInt.asIntN(32, combined);
      result.push(names[Number(number)] ?? String(number));
    }
  }
  return result;
}

function videoTypeValue(value: unknown) {
  const text = String(value ?? '').trim();
  if (!text) return undefined;
  let numeric = 0n;
  for (const part of text.split(',')) {
    const token = part.trim();
    const named = videoTypes.get(token.toLowerCase());
    let current: bigint;
    if (named) current = BigInt([...videoTypes.values()].indexOf(named));
    else {
      const hexadecimal = /^\+?(?:0x|#)([0-9a-f]+)$/iu.exec(token);
      if (hexadecimal) {
        current = BigInt(`0x${hexadecimal[1]}`);
        if (current > 0xffffffffn) return undefined;
      } else {
        if (!/^[+-]?\d+$/u.test(token)) return undefined;
        current = BigInt(token);
        if (current < -2147483648n || current > 2147483647n) return undefined;
        current = BigInt.asUintN(32, current);
      }
    }
    numeric |= current;
  }
  const signed = BigInt.asIntN(32, numeric);
  return [...videoTypes.values()][Number(signed)] ?? String(signed);
}

function seriesStatusValue(value: unknown) {
  const text = String(value ?? '').trim();
  if (!text) return undefined;
  const named = seriesStatuses.get(text.toLowerCase());
  if (named) return named;
  if (!/^[+-]?\d+$/u.test(text)) return undefined;
  const numeric = BigInt(text);
  if (numeric < -2147483648n || numeric > 2147483647n) return undefined;
  return [...seriesStatuses.values()][Number(numeric)] ?? String(numeric);
}

function imageTypeValue(value: unknown) {
  const text = String(value ?? '').trim();
  if (!text) return undefined;
  let numeric = 0n;
  for (const part of text.split(',')) {
    const token = part.trim();
    const named = imageTypes.get(token.toLowerCase());
    let current: bigint;
    if (named) current = BigInt(named.number);
    else {
      if (!/^[+-]?\d+$/u.test(token)) return undefined;
      current = BigInt(token);
      if (current < -2147483648n || current > 2147483647n) return undefined;
      current = BigInt.asUintN(32, current);
    }
    // EnumConverter delegates comma-bearing repeated values to Enum.Parse,
    // which bitwise-combines the values even though ImageType is not a flags enum.
    numeric |= current;
  }
  const signed = BigInt.asIntN(32, numeric);
  return imageTypeNames[Number(signed)] ?? String(signed);
}

function delimitedStrings(entries: readonly QueryEntry[], key: string, separator: string) {
  const occurrences = entries
    .filter(([name]) => name.toLowerCase() === key)
    .flatMap(([, raw]) => queryValues(raw));
  if (!occurrences.length) return [];
  // Split delimiters only in single-valued parameters. Repeated parameters
  // preserve each value, including any delimiters it contains.
  const values = occurrences.length === 1
    ? String(occurrences[0] ?? '').split(separator).filter(value => value !== '')
    : occurrences;
  return values.map(value => clrTrim(String(value ?? '')));
}

const commaDelimitedStrings = (entries: readonly QueryEntry[], key: string) => delimitedStrings(entries, key, ',');
const pipeDelimitedStrings = (entries: readonly QueryEntry[], key: string) => delimitedStrings(entries, key, '|');

function collectionGuidValue(value: unknown) {
  const text = String(value ?? '');
  const dashed = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
  const d = new RegExp(`^${dashed}$`, 'iu').exec(text)
    ?? new RegExp(`^\\{${dashed}\\}$`, 'iu').exec(text)
    ?? new RegExp(`^\\(${dashed}\\)$`, 'iu').exec(text);
  if (d) return d[1].toLowerCase();
  const n = /^([0-9a-f]{32})$/iu.exec(text);
  if (n) return guid(n[1]);
  const x = parseXGuid(text, { collection: true });
  return x && guid(x);
}

function int32Value(value: unknown) {
  if (typeof value === 'number') return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647 ? value : undefined;
  const text = String(value).trim();
  const hexadecimal = /^(?:0x|#)([0-9a-f]+)$/iu.exec(text);
  if (hexadecimal) {
    let number = BigInt(`0x${hexadecimal[1]}`);
    if (number > 0xffffffffn) return undefined;
    if (number > 0x7fffffffn) number -= 0x100000000n;
    return Number(number);
  }
  if (!/^[+-]?\d+$/u.test(text)) return undefined;
  const number = BigInt(text);
  return number >= -2147483648n && number <= 2147483647n ? Number(number) : undefined;
}

export function parseQuery(input: URLSearchParams | Readonly<Record<string, unknown>> = {},
  { allowNegativePaging = false, embyClient = false } = {}): ParsedItemQuery {
  const query: ParsedItemQuery = {};
  const entries: QueryEntry[] = [...(input instanceof URLSearchParams ? input.entries() : Object.entries(input))];
  // Emby Web uses this spelling for the same per-request box set override.
  // Rename before binding so the first value, validation and explicit false
  // all follow the normal repository and folder dispatch paths.
  if (embyClient) for (const pair of entries) {
    if (pair[0].toLowerCase() === 'groupitemsintocollections') pair[0] = 'collapseboxsetitems';
  }
  const boolNames: ReadonlySet<QueryFlag> = embyClient ? new Set([...bools, 'wassearched', 'canedititems', 'isduplicate',
    'groupprogramsbyseries', 'isneworpremiere', 'hasaired', 'isfolder', 'projecttomedia', 'isspecialepisode', 'isstandalonespecial']) : bools;
  for (const [key, names] of [['sortby', embyClient ? [...itemSortNames, 'DateLastSearched', 'ListItemOrder'] : itemSortNames], ['sortorder', sortOrderNames]] as const) {
    const values = enumCollection(entries, key, names);
    if (values.length) query[key] = values;
  }
  const videoTypeOccurrences = entries
    .filter(([name]) => name.toLowerCase() === 'videotypes')
    .flatMap(([, raw]) => queryValues(raw));
  if (videoTypeOccurrences.length) {
    // CommaDelimitedCollectionModelBinder only splits a single query occurrence. With
    // repeated occurrences each value is converted independently and commas are retained.
    const candidates = videoTypeOccurrences.length === 1
      ? String(videoTypeOccurrences[0] ?? '').split(',').filter(value => value !== '')
      : videoTypeOccurrences;
    const parsed = candidates.map(videoTypeValue).filter(value => value !== undefined);
    // The native binder logs and drops conversion failures instead of adding model-state errors.
    if (parsed.length) query.videotypes = parsed;
  }
  const seriesStatusOccurrences = entries
    .filter(([name]) => name.toLowerCase() === 'seriesstatus')
    .flatMap(([, raw]) => queryValues(raw));
  if (seriesStatusOccurrences.length) {
    const candidates = seriesStatusOccurrences.length === 1
      ? String(seriesStatusOccurrences[0] ?? '').split(',').filter(value => value !== '')
      : seriesStatusOccurrences;
    const parsed = candidates.map(seriesStatusValue).filter(value => value !== undefined);
    if (parsed.length) query.seriesstatuses = parsed;
  }
  const imageTypeOccurrences = entries
    .filter(([name]) => name.toLowerCase() === 'imagetypes')
    .flatMap(([, raw]) => queryValues(raw));
  if (imageTypeOccurrences.length) {
    const candidates = imageTypeOccurrences.length === 1
      ? String(imageTypeOccurrences[0] ?? '').split(',').filter(value => value !== '')
      : imageTypeOccurrences;
    const parsed = candidates.map(imageTypeValue).filter(value => value !== undefined);
    if (parsed.length) query.imagetypes = parsed;
  }
  for (const key of ['audiolanguages', 'subtitlelanguages'] as const) {
    const parsed = commaDelimitedStrings(entries, key);
    if (parsed.length) query[key] = parsed;
  }
  const artists = pipeDelimitedStrings(entries, 'artists');
  if (artists.length) query.artists = artists;
  const albums = pipeDelimitedStrings(entries, 'albums');
  if (albums.length) query.albums = albums;
  const genres = pipeDelimitedStrings(entries, 'genres');
  if (genres.length) query.genres = genres;
  const studios = pipeDelimitedStrings(entries, 'studios');
  if (studios.length) query.studios = studios;
  for (const key of ['tags', 'officialratings'] as const) {
    const parsed = pipeDelimitedStrings(entries, key);
    if (parsed.length) query[key] = parsed;
  }
  const personIds = commaDelimitedStrings(entries, 'personids')
    .map(collectionGuidValue).filter(value => value !== undefined);
  if (personIds.length) query.personids = personIds;
  const personTypes = commaDelimitedStrings(entries, 'persontypes');
  if (personTypes.length) query.persontypes = personTypes;
  for (const key of ['albumids', 'artistids', 'albumartistids', 'contributingartistids', 'excludeartistids', 'genreids', 'studioids'] as const) {
    const parsed = commaDelimitedStrings(entries, key)
      .map(collectionGuidValue).filter(value => value !== undefined);
    if (parsed.length) query[key] = parsed;
  }
  const scalarValues = new Map<string, unknown[]>();
  for (const [name, raw] of entries) {
    const key = name.toLowerCase();
    if (![boolNames, integers, doubles, strings].some(values => hasValue(values, key))) continue;
    const values = scalarValues.get(key);
    if (values) values.push(...queryValues(raw));
    else scalarValues.set(key, [...queryValues(raw)]);
  }
  const bindingErrors: Record<string, string[]> = {};
  const invalid = (key: string) => {
    const attempted = (scalarValues.get(key) ?? []).map(value => String(value ?? '')).join(',');
    bindingErrors[Object.hasOwn(scalarNames, key) ? scalarNames[key] : key] = [`The value '${attempted}' is not valid.`];
  };
  const seenScalars = new Set<string>();
  const rawIds: Partial<Record<QueryIdList, unknown[]>> = {};
  for (const [name, raw] of entries) {
    const key = name.toLowerCase();
    // Only Emby binds IsFolder directly. Jellyfin binds Filters=IsFolder.
    if (transport.has(key) || !embyClient && key === 'isfolder') continue;
    if (embyClient && hasValue(formatKeys, key)) {
      const formats = queryValues(raw).flatMap(value => String(value ?? '').split(',')).map(value => value.trim()).filter(Boolean);
      if (formats.length) (query[key] ??= []).push(...formats);
      continue;
    }
    if (embyClient && (key === 'listitemids' || key === 'tagids')) {
      const ids = queryValues(raw).flatMap(value => String(value ?? '').split(',')).map(value => value.trim()).filter(Boolean);
      if (ids.length) (query[key] ??= []).push(...ids.map(guid));
      continue;
    }
    if (['sortby', 'sortorder', 'videotypes', 'seriesstatus', 'imagetypes', 'audiolanguages', 'subtitlelanguages', 'albums', 'albumids', 'artists', 'artistids', 'albumartistids',
      'contributingartistids', 'excludeartistids', 'genreids', 'studioids', 'personids', 'persontypes',
      'genres', 'studios', 'tags', 'officialratings'].includes(key)) continue;
    if (isStringList(key)) {
      if (raw == null || raw === '') continue;
      const supplied: readonly unknown[] = Array.isArray(raw) ? raw : String(raw).split(arrays[key]);
      const items = supplied.filter(value => value !== '');
      if (key === 'years') {
        const parsedYears = items.map(int32Value).filter(value => value !== undefined);
        if (parsedYears.length) query.years = [...query.years ?? [], ...parsedYears];
      } else if (key === 'ids' || key === 'excludeitemids') {
        query[key] ??= [];
        (rawIds[key] ??= []).push(...items);
      } else if (key === 'filters' || key === 'mediatypes') {
        const names = key === 'filters' ? itemFilterNames : enumValues.MediaType;
        const normalized = stringItems(items).map(value => {
          const token = clrTrim(value), index = int32Value(token);
          return index === undefined ? token : names[index] || token;
        });
        query[key] = [...query[key] ?? [], ...normalized];
      } else if (key === 'includeitemtypes' || key === 'excludeitemtypes') {
        // Jellyfin's ItemTypeLookup resolves the public TV aliases on both
        // sides of a filter. Emby also feeds its ItemTypes categories back in.
        const kinds = stringItems(items).flatMap(name => {
          if (!embyClient) return repositoryItemKind(name);
          switch (name.toLowerCase()) {
            case 'audio': return ['Audio', 'AudioBook'];
            case 'boxset': return 'BoxSet';
            case 'program': return 'LiveTvProgram';
            case 'manualplaylistsfolder': return 'PlaylistsFolder';
            default: return repositoryItemKind(name);
          }
        });
        query[key] = [...query[key] ?? [], ...kinds];
      } else {
        query[key] = [...query[key] ?? [], ...stringItems(items)];
      }
    } else if (hasValue(boolNames, key)) {
      if (seenScalars.has(key)) continue;
      seenScalars.add(key);
      const value = queryValues(raw)[0];
      if (value == null || typeof value === 'string' && value.trim() === '') continue;
      const normalized = typeof value === 'string' ? value.trim().toLowerCase() : value;
      if (normalized !== true && normalized !== false && normalized !== 'true' && normalized !== 'false') { invalid(key); continue; }
      const enabled = normalized === true || normalized === 'true';
      // Emby Web clears the duplicate filter by sending false. An explicit
      // false returns the ordinary grid, including multi-version movies.
      if (key !== 'isduplicate' || enabled) query[key] = enabled;
    } else if (hasValue(integers, key)) {
      if (seenScalars.has(key)) continue;
      seenScalars.add(key);
      const value = queryValues(raw)[0];
      if (value == null || typeof value === 'string' && value.trim() === '') continue;
      const number = int32Value(value);
      if (number === undefined) { invalid(key); continue; }
      query[key] = number;
    } else if (hasValue(doubles, key)) {
      if (seenScalars.has(key)) continue;
      seenScalars.add(key);
      const value = queryValues(raw)[0];
      if (value == null || typeof value === 'string' && value.trim() === '') continue;
      const number = Number(typeof value === 'string' ? value.trim() : value);
      if (!Number.isFinite(number)) { invalid(key); continue; }
      query[key] = number;
    } else if (hasValue(strings, key) || embyClient && (key === 'startitemid' || key === 'artiststartswithorgreater'
      || key === 'albumartiststartswithorgreater')) {
      if (seenScalars.has(key)) continue;
      seenScalars.add(key);
      const value = queryValues(raw)[0];
      if (value == null || String(value).trim() === '') continue;
      query[key] = String(value);
    }
    else if (raw != null && raw !== '') unsupported(`Item query parameter '${name}' is not implemented.`);
  }
  for (const key of ['parentid', 'userid', 'adjacentto', 'startitemid'] as const) if (query[key]) {
    try { query[key] = guid(query[key].trim()); }
    catch { delete query[key]; invalid(key); }
  }
  for (const key of idLists) {
    const values = rawIds[key];
    if (values) query[key] = values.map(guid);
  }
  for (const key of ['minpremieredate', 'maxpremieredate', 'mindatelastsaved', 'mindatelastsavedforuser'] as const) if (query[key]) {
    const parsed = parseInvariantDate(query[key]);
    if (parsed === null) { delete query[key]; invalid(key); }
    else query[key] = parsed;
  }
  if (Object.keys(bindingErrors).length) {
    const error = new BindingError('', 'One or more validation errors occurred.');
    error.errors = bindingErrors;
    throw error;
  }
  // Emby Web submits the song list's lyric switch as HasSubtitles. Its
  // audio DTO exposes native lyric streams through the subtitle selector.
  if (embyClient && query.hassubtitles !== undefined && query.includeitemtypes?.length &&
      query.includeitemtypes.every(type => type === 'Audio' || type === 'AudioBook')) {
    query.haslyrics = query.hassubtitles;
    delete query.hassubtitles;
  }
  // ItemsController removes the redundant half of this combination before
  // constructing InternalItemsQuery.
  if (query.subtitlelanguages?.length && query.hassubtitles !== undefined) {
    if (query.hassubtitles) delete query.hassubtitles;
    else delete query.subtitlelanguages;
  }
  for (const key of allowNegativePaging ? ['imagetypelimit'] as const : ['startindex', 'limit', 'imagetypelimit'] as const) {
    if ((query[key] ?? 0) < 0) throw libraryError(400, `${key} must not be negative.`);
  }
  // GetOrderBy returns early for an empty key collection. Otherwise its first
  // loop indexes each requested direction, and an excess direction throws.
  if (query.sortby?.length && (query.sortorder?.length ?? 0) > query.sortby.length) {
    throw libraryError(400,
      "Index was out of range. Must be non-negative and less than the size of the collection. (Parameter 'index')");
  }
  for (const filter of query.filters ?? []) {
    switch (filter.toLowerCase()) {
      case 'isfavorite': query.isfavorite = true; break;
      case 'isplayed': query.isplayed = true; break;
      case 'isunplayed': query.isplayed = false; break;
      case 'isresumable': query.isresumable = true; break;
      case 'isfolder': query.isfolder = true; break;
      case 'isnotfolder': query.isfolder = false; break;
      case 'likes': query.likes = true; break;
      case 'dislikes': query.likes = false; break;
      case 'isfavoriteorlikes': query.favoriteorlikes = true; break;
      default: unsupported(`Item filter '${filter}' is not implemented.`);
    }
  }
  const filterNames = (query.filters ?? []).map(filter => filter.toLowerCase());
  for (const pair of [['isplayed', 'isunplayed'], ['isfolder', 'isnotfolder'], ['likes', 'dislikes']]) if (pair.every(name => filterNames.includes(name))) throw libraryError(400, 'Conflicting filters.');
  return query;
}

export function hasFilters(query: PostgresItemQuery) {
  if (locationFilter(query) !== undefined) return true;
  const entries: QueryEntry[] = Object.entries(query);
  return entries.some(([key, value]) =>
    !['userid', 'parentid', 'startindex', 'limit', 'recursive', 'collapseboxsetitems', 'sortby', 'sortorder', 'fields',
      'enabletotalrecordcount', 'enableimages', 'enableuserdata', 'enableimagetypes', 'imagetypelimit', 'maxparentalrating',
      'locationtypes', 'excludelocationtypes'].includes(key)
    && value != null && value !== '' && !(Array.isArray(value) && value.length === 0));
}

export function resolveOfficialRatingRanges(query: ParsedItemQuery, configuration: { MetadataCountryCode?: string | null } = {}) {
  for (const [parameter, target] of [['minofficialrating', 'minparentalrating'], ['maxofficialrating', 'maxparentalrating']] as const) {
    if (!Object.hasOwn(query, parameter)) continue;
    const value = query[parameter];
    delete query[parameter];
    const score = getRatingScore(value, undefined, configuration.MetadataCountryCode);
    if (score !== null) query[target] = score;
  }
  return query;
}

const asciiLower = (value: unknown) => String(value ?? '').replace(/[A-Z]/g, character => character.toLowerCase());

export function binaryCompare(a: unknown, b: unknown) {
  if (a == null) return b == null ? 0 : -1;
  if (b == null) return 1;
  if (typeof a === 'string' && typeof b === 'string') return Buffer.compare(Buffer.from(a), Buffer.from(b));
  return compareOrderValues(a, b);
}

export function sortItems<Item extends MemorySortItem & SeriesReferenceItem<Item>>(items: readonly Item[], query: SortQuery, userData: SortUserData,
  isPlayed: (item: Item) => boolean, {
  memory = false,
  sortNameFor = item => item.SortName,
  memoryContext,
  repositorySortValue,
}: ItemSortOptions<Item> = {}) {
  // Directions belong to original request positions. Removing Default before
  // pairing it with its direction would reverse a later Name ordering.
  const entries = (query.sortby ?? []).map((name, index) => {
    const direction = (query.sortorder?.[index] ?? query.sortorder?.[0] ?? 'Ascending').toLowerCase();
    // LibraryManager tests Descending; repository ApplyOrder tests Ascending.
    // Undefined numeric directions therefore differ between these two paths.
    return { name: name.toLowerCase(), column: sorts.get(name.toLowerCase()) ?? 'SortName',
      sign: memory ? (direction === 'descending' ? -1 : 1) : (direction === 'ascending' ? 1 : -1) };
  })
    .filter(entry => entry.name !== 'default');
  if (memory) return sortMemoryItems(items, entries, userData, isPlayed, sortNameFor, memoryContext);
  // Repository OrderMapper evaluates EF.Functions.Random once per row; this
  // is a separate path from LibraryManager's in-memory Shuffle branch.
  const randomKeys = entries.some(entry => entry.name === 'random')
    ? new Map(items.map(item => [item, randomBytes(8).readBigUInt64BE()])) : null;
  const key = (item: Item, column: string) => {
    if (column === 'Random') return randomKeys?.get(item);
    if (column.startsWith('repository:')) {
      if (!repositorySortValue) unsupported(`Repository sort '${column.slice(11)}' requires its query context.`);
      return repositorySortValue(item, column.slice(11), query);
    }
    if (column === '@Played') return isPlayed(item);
    if (column === '@Unplayed') return !isPlayed(item);
    if (column.startsWith('@')) return failureProperty(userData.get(idKey(item.Id)), column.slice(1)) ?? (column === '@IsFavorite' ? false : null);
    if (column === 'PremiereDate') return item.PremiereDate ?? (item.ProductionYear != null ? `${String(item.ProductionYear).padStart(4, '0')}-01-01 00:00:00` : null);
    if (column === 'CleanName') return repositoryCleanName(item);
    return repositoryValue(item, column);
  };
  const search = query.searchterm != null && query.searchterm !== '' ? query.searchterm : null;
  const relevance = (item: Item) => {
    const clean = cleanValue(search ?? ''), original = asciiLower(search), name = repositoryCleanName(item) ?? '', title = asciiLower(item.OriginalTitle);
    if (typeof name !== 'string') throw new TypeError('Expected a stored native name.');
    return name === clean || title === original ? 0 : name.startsWith(`${clean} `) || title.startsWith(`${original} `) ? 1 : name.startsWith(clean) || title.startsWith(original) ? 2 : 3;
  };
  return [...items].sort((a, b) => {
    if (search) { const score = relevance(a) - relevance(b); if (score) return score; }
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const value = binaryCompare(key(a, entry.column), key(b, entry.column)) * entry.sign;
      if (value) return value;
      if (i === 0 && entry.name === 'sortname') { const name = binaryCompare(a.Name, b.Name) * entry.sign; if (name) return name; }
    }
    if (!search && (!entries.length || !entries.some(entry => ['sortname', 'name'].includes(entry.name)))) return binaryCompare(repositoryValue(a, 'SortName'), repositoryValue(b, 'SortName'));
    return 0;
  });
}
