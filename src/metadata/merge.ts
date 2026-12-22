import {cloneNativeItemValue} from '../library/native-item-value.js';
import { publishNativeItemLinks } from '../library/native-item-entity.js';
import { isValidProviderId } from './provider-ids.js';
import { linkedFieldName } from './fields.js';
import { removeDiacritics } from '../sessions/user-data.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { idKey } from '../library/records.js';
import { nativeContainsSubPath } from '../library/native-path.js';
import type { NativeItemEntity } from '../library/native-item-entity.js';
import type { NativeProviderIds } from '../library/native-item-entity-contracts.js';
import type { MetadataPerson } from './contracts.js';

type Awaitable<Value> = Value | PromiseLike<Value>;
type MetadataNames = readonly (string | null)[];
interface MergeItem extends NativeItemEntity {
  ProductionLocations?: MetadataNames | null;
  RemoteTrailers?: readonly { Url?: string | null }[] | null;
  AlbumArtists?: MetadataNames | null;
  DisplayOrder?: string | null;
  DateCreated?: string | null;
  DateModified?: string | null;
  LockedFields?: readonly (string | number)[] | null;
  Shares?: readonly { UserId?: string | null; CanEdit?: boolean }[] | null;
  AirDays?: readonly (string | number)[] | null;
}
export interface MetadataMergeResult {
  Item?: MergeItem | null;
  People?: MetadataPerson[] | null;
  OrderedPlaylistMembers?: boolean;
}
export interface MetadataMergeLinks {
  count(handle: unknown): Awaitable<bigint>;
  merge(source: unknown, target: unknown, options: { parentId: string; replace?: boolean }):
    Awaitable<Parameters<typeof publishNativeItemLinks>[1]>;
  flushReleases(): unknown;
}
interface MergeOptions {
  lockedFields?: readonly (string | number)[] | null;
  replaceData?: boolean;
  mergeMetadataSettings?: boolean;
  dataPath?: string | null;
  linkedChildren?: MetadataMergeLinks;
}

const empty = (value: unknown) => value == null || value === '';
const missing = (value: unknown) => value == null;
const unique = (values: MetadataNames) => firstBy(values, value => {
  if (value == null) throw new TypeError('value is not iterable');
  return ordinalIgnoreCaseKey(value);
});
const videoTypes = new Set(['Movie', 'Video', 'MusicVideo', 'Episode', 'Trailer']);
const idIsValid = (name: string, value: unknown) => {
  if (!name.trim()) return false;
  if (value != null && typeof value !== 'string') throw new TypeError('value?.trim is not a function');
  return isValidProviderId(name, value);
};
const cleanIds = (person: { ProviderIds?: Record<string, unknown> | null }) => {
  person.ProviderIds ??= {};
  for (const [key, value] of Object.entries(person.ProviderIds)) if (!idIsValid(key, value)) delete person.ProviderIds[key];
};

export function mergeValidProviderIds(source: NativeProviderIds | null | undefined,
  target: { ProviderIds?: NativeProviderIds | null }, replaceData = false) {
  for (const [name, value] of Object.entries(source ?? {})) {
    if (!idIsValid(name, value)) continue;
    const ids = target.ProviderIds ??= {};
    const folded = ordinalIgnoreCaseKey(name);
    const key = Object.keys(ids).find(entry => ordinalIgnoreCaseKey(entry) === folded);
    if (key !== undefined && !replaceData && idIsValid(name, ids[key])) continue;
    Object.defineProperty(ids, key ?? name, { value, enumerable: true, writable: true, configurable: true });
  }
}

function mergePeople(source: readonly MetadataPerson[], target: readonly MetadataPerson[]) {
  const nameKey = (person: MetadataPerson) => ordinalIgnoreCaseKey(removeDiacritics(person.Name));
  const groups = new Map<string, { candidates: MetadataPerson[]; index: number }>();
  for (const person of source) {
    const key = nameKey(person);
    const group = groups.get(key) ?? { candidates: [], index: 0 };
    group.candidates.push(person);
    groups.set(key, group);
  }
  for (const person of target) {
    const group = groups.get(nameKey(person));
    if (!group) continue;
    const candidate = group.candidates[group.index++] ?? group.candidates[0];
    const targetIds = person.ProviderIds;
    if (targetIds == null) throw new TypeError('Cannot convert undefined or null to object');
    const ids = new Set(Object.keys(targetIds).map(ordinalIgnoreCaseKey));
    for (const [name, value] of Object.entries(candidate.ProviderIds ?? {})) {
      const key = ordinalIgnoreCaseKey(name);
      if (ids.has(key)) continue;
      Object.defineProperty(targetIds, name, { value, enumerable: true, writable: true, configurable: true });
      ids.add(key);
    }
    if (!person.ImageUrl?.trim()) person.ImageUrl = candidate.ImageUrl;
    if (!person.Role?.trim() && candidate.Role?.trim()) person.Role = candidate.Role;
    if (person.SortOrder == null && candidate.SortOrder != null) person.SortOrder = candidate.SortOrder;
  }
}

function firstBy<Value, Key>(values: readonly Value[], keyFor: (value: Value) => Key) {
  const seen = new Set<Key>();
  return values.filter(value => { const key = keyFor(value); if (seen.has(key)) return false; seen.add(key); return true; });
}

async function mergePlaylistSettings(sourceResult: MetadataMergeResult, targetResult: MetadataMergeResult,
  source: MergeItem, target: MergeItem, { replaceData, dataPath, linkedChildren }: Pick<MergeOptions, 'replaceData' | 'dataPath' | 'linkedChildren'>) {
  target.PlaylistMediaType = source.PlaylistMediaType;
  const targetPath = target.Path;
  const windows = /^[A-Za-z]:[\\/]|^\\\\/u.test(targetPath ?? dataPath ?? '');
  const external = Boolean(targetPath) && (!dataPath || !nativeContainsSubPath(targetPath, dataPath, { windows }));
  if (external) {
    if (!linkedChildren) throw new TypeError('External playlists require the runtime SQL link store.');
    // A successfully parsed M3U supplies the complete ordered membership.
    // Keep that provenance through the intermediate provider result.
    const replace = sourceResult.OrderedPlaylistMembers || replaceData || await linkedChildren.count(target.LinkedChildren) === 0n;
    publishNativeItemLinks(target, await linkedChildren.merge(source.LinkedChildren, target.LinkedChildren, { parentId: target.Id, replace }));
    await linkedChildren.flushReleases();
    if (sourceResult.OrderedPlaylistMembers) targetResult.OrderedPlaylistMembers = true;
  }
  if (replaceData || !target.Shares?.length) target.Shares = cloneNativeItemValue(source.Shares ?? []);
  else target.Shares = firstBy([...source.Shares ?? [], ...target.Shares], share => idKey(share.UserId));
}

export async function mergeMetadata<Target extends MetadataMergeResult>(sourceResult: MetadataMergeResult, targetResult: Target, {
  lockedFields = [], replaceData = false, mergeMetadataSettings = false, dataPath, linkedChildren
}: MergeOptions = {}) {
  const source = sourceResult.Item, target = targetResult.Item;
  if (!source || !target) throw new TypeError('Metadata merging requires source and target items.');
  if (lockedFields === null) throw new TypeError("Cannot read properties of null (reading 'includes')");
  const locks = new Set(lockedFields.map(linkedFieldName));
  const put = (key: string, absent = empty, lock = key) => {
    if (!locks.has(lock) && (replaceData || absent(target[key]))) target[key] = cloneNativeItemValue(source[key] ?? null);
  };
  if (!locks.has('Name') && (replaceData || empty(target.Name)) && source.Name?.trim()) target.Name = source.Name;
  for (const key of ['OriginalTitle', 'HomePageUrl', 'OriginalLanguage', 'CustomRating', 'Tagline']) put(key);
  for (const key of ['CommunityRating', 'EndDate', 'IndexNumber', 'ParentIndexNumber', 'PremiereDate', 'ProductionYear', 'CriticRating']) put(key, missing);
  put('OfficialRating'); put('Overview');
  if (!locks.has('Genres') && (replaceData || !target.Genres?.length)) target.Genres = [...source.Genres ?? []];
  if (!locks.has('Cast')) {
    sourceResult.People?.forEach(cleanIds); targetResult.People?.forEach(cleanIds);
    if (replaceData || !targetResult.People?.length) {
      targetResult.People = sourceResult.People == null ? null : cloneNativeItemValue(sourceResult.People);
    }
    else if (sourceResult.People?.length) mergePeople(sourceResult.People, targetResult.People);
  }
  if (!videoTypes.has(target.Type) && !['Audio', 'AudioBook', 'Book'].includes(target.Type)) put('RunTimeTicks', missing, 'Runtime');
  for (const key of ['Studios', 'Tags', 'ProductionLocations'] as const) {
    if (locks.has(key)) continue;
    const previous = target[key];
    target[key] = replaceData || !previous?.length ? [...source[key] ?? []] : unique([...previous, ...source[key] ?? []]);
  }
  mergeValidProviderIds(source.ProviderIds, target, replaceData);
  cleanIds(target);
  const trailers = [...target.RemoteTrailers ?? [], ...source.RemoteTrailers ?? []];
  target.RemoteTrailers = replaceData || !target.RemoteTrailers?.length ? cloneNativeItemValue(source.RemoteTrailers ?? [])
    : trailers.filter((trailer, index) => trailers.findIndex(entry => entry.Url === trailer.Url) === index);
  if (['MusicAlbum', 'Audio', 'AudioBook', 'MusicVideo'].includes(target.Type)) target.AlbumArtists = replaceData || !target.AlbumArtists?.length
    ? [...source.AlbumArtists ?? []] : unique([...target.AlbumArtists, ...source.AlbumArtists ?? []]);
  if (videoTypes.has(target.Type) && source.Video3DFormat != null && (replaceData || target.Video3DFormat == null)) target.Video3DFormat = source.Video3DFormat;
  if (['Series', 'BoxSet'].includes(target.Type) && (replaceData || empty(target.DisplayOrder)) && source.DisplayOrder?.trim()) target.DisplayOrder = source.DisplayOrder;
  if (!locks.has('SortName') && (replaceData || empty(target.ForcedSortName)) && !empty(source.ForcedSortName)) target.ForcedSortName = source.ForcedSortName;
  if (mergeMetadataSettings) {
    target.IsLocked = Boolean(target.IsLocked || source.IsLocked);
    target.LockedFields = [...new Set([...target.LockedFields ?? [], ...source.LockedFields ?? []])];
    if (source.DateCreated && !source.DateCreated.startsWith('0001-01-01')) target.DateCreated = source.DateCreated;
    if (replaceData || source.DateModified && !source.DateModified.startsWith('0001-01-01')) target.DateModified = source.DateModified ?? '0001-01-01T00:00:00';
    for (const key of ['PreferredMetadataCountryCode', 'PreferredMetadataLanguage']) put(key);
    if (target.Type === 'Playlist') await mergePlaylistSettings(sourceResult, targetResult, source, target, { replaceData, dataPath, linkedChildren });
    if (target.Type === 'BoxSet' && target.Path && (!dataPath || !nativeContainsSubPath(target.Path, dataPath,
      { windows: /^[A-Za-z]:[\\/]|^\\\\/u.test(target.Path) }))) {
      // BoxSet always concatenates source first and deduplicates, even for a
      // replacing refresh. Internal collections keep repository ownership.
      if (!linkedChildren) throw new TypeError('External box sets require the runtime SQL link store.');
      publishNativeItemLinks(target, await linkedChildren.merge(source.LinkedChildren, target.LinkedChildren, { parentId: target.Id }));
      await linkedChildren.flushReleases();
    }
  }
  if (target.Type === 'Movie') put('TmdbCollectionName');
  if (target.Type === 'Book') put('SeriesName');
  if (target.Type === 'Series') {
    put('AirTime'); put('Status', missing);
    if (replaceData || !target.AirDays?.length) target.AirDays = source.AirDays === null ? null : cloneNativeItemValue(source.AirDays ?? []);
  }
  if (target.Type === 'Episode') {
    for (const key of ['AirsBeforeSeasonNumber', 'AirsAfterSeasonNumber', 'AirsBeforeEpisodeNumber', 'IndexNumberEnd']) put(key, missing);
    if (mergeMetadataSettings && source.ParentIndexNumber != null) target.ParentIndexNumber = source.ParentIndexNumber;
  }
  return targetResult;
}
