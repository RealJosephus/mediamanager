import { randomInt } from 'node:crypto';
import { idKey, dateText, dateTicks, MIN_DATE } from './records.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { getRatingScore } from '../core/localization-data.js';
import type { RatingScore } from '../core/localization-data.js';
import { sortNative } from '../core/native-sort.js';
import { resolveSeries } from './series-reference.js';
import type { SeriesReferenceItem } from './series-reference.js';
import type { UserDataValues } from '../sessions/user-data-contracts.js';

export type OrderValue = string | number | bigint | boolean | null | undefined;
export interface MemorySortItem extends SeriesReferenceItem {
  Id: string;
  Type: string;
  SortName?: OrderValue;
  Name?: string | null;
  OriginalTitle?: unknown;
  Album?: string | null;
  Artists?: readonly (string | null)[] | null;
  AlbumArtists?: readonly (string | null)[] | null;
  Studios?: readonly (string | null)[] | null;
  IsFolder?: boolean;
  DateCreated?: string | null;
  DateLastMediaAdded?: string | null;
  StartDate?: string | null;
  PremiereDate?: string | null;
  ParentIndexNumber?: number | null;
  IndexNumber?: number | null;
  AirsAfterSeasonNumber?: number | null;
  AirsBeforeSeasonNumber?: number | null;
  AirsBeforeEpisodeNumber?: number | null;
  ProductionYear?: number | null;
  CommunityRating?: number | null;
  CriticRating?: number | null;
  RunTimeTicks?: bigint | number | string | null;
  SeriesName?: string | null;
  OfficialRating?: string | null;
  PreferredMetadataCountryCode?: string | null;
}
export type SortUserData = ReadonlyMap<string, Partial<Pick<UserDataValues, 'LastPlayedDate' | 'PlayCount' | 'IsFavorite' | 'Likes'>>>;
export type MemorySortContext<Item extends MemorySortItem> = {
  seriesFor?(item: Item): Item | null | undefined;
  byId?: ReadonlyMap<string, Item>;
  preferredMetadataCountryFor?(item: Item): string | null | undefined;
  defaultMetadataCountry?: string | null;
};
type SortEntry = Readonly<{ name: string; sign: number }>;

export function compareOrderValues(left: unknown, right: unknown) {
  if (left == null) return right == null ? 0 : -1;
  if (right == null) return 1;
  return left < right ? -1 : left > right ? 1 : 0;
}
const compareText = (left: OrderValue, right: OrderValue) => compareOrderValues(left == null ? left : ordinalIgnoreCaseKey(String(left)),
  right == null ? right : ordinalIgnoreCaseKey(String(right)));
const studioComparer = new Intl.Collator('en', { numeric: true, sensitivity: 'variant' });
const registered = new Set(['airedepisodeorder', 'albumartist', 'album', 'artist', 'communityrating', 'criticrating',
  'datecreated', 'datelastcontentadded', 'dateplayed', 'indexnumber', 'isfavoriteorliked', 'isfolder', 'isunplayed',
  'name', 'officialrating', 'parentindexnumber', 'playcount', 'premieredate', 'productionyear', 'random', 'runtime',
  'seriessortname', 'sortname', 'startdate', 'studio']);
const textKeys = new Set(['album', 'albumartist', 'artist', 'name', 'sortname', 'seriessortname']);
const audioTypes = new Set(['Audio', 'AudioBook']);
const albumArtistTypes = new Set(['Audio', 'AudioBook', 'MusicAlbum']);

function seriesSortName<Item extends MemorySortItem & SeriesReferenceItem<Item>>(item: Item,
  context: MemorySortContext<Item> | undefined, sortNameFor: (item: Item) => OrderValue): OrderValue {
  if (item.Type === 'AudioBook') return item.SeriesName;
  if (!['Episode', 'Season'].includes(item.Type)) return null;
  const series = context?.seriesFor ? context.seriesFor(item) : resolveSeries(item, context?.byId ?? new Map<string, Item>());
  return series ? sortNameFor(series) : item.SeriesName;
}

function airedEpisodeOrder(left: MemorySortItem, right: MemorySortItem) {
  const leftEpisode = left.Type === 'Episode', rightEpisode = right.Type === 'Episode';
  if (!leftEpisode) return rightEpisode ? 1 : 0;
  if (!rightEpisode) return -1;
  const leftSpecial = (left.ParentIndexNumber ?? -1) === 0, rightSpecial = (right.ParentIndexNumber ?? -1) === 0;
  const specialValue = (item: MemorySortItem) => BigInt(item.AirsAfterSeasonNumber ?? item.AirsBeforeSeasonNumber ?? 0) * 1000000000n
    + (item.AirsAfterSeasonNumber == null ? 0n : 1000000n)
    + BigInt(Math.imul(item.AirsBeforeEpisodeNumber ?? 0, 1000)) + BigInt(item.IndexNumber ?? 0);
  if (leftSpecial && rightSpecial) return compareOrderValues(specialValue(left), specialValue(right));
  if (!leftSpecial && !rightSpecial) {
    const result = compareOrderValues((Math.imul(left.ParentIndexNumber ?? -1, 1000) + (left.IndexNumber ?? -1)) | 0,
      (Math.imul(right.ParentIndexNumber ?? -1, 1000) + (right.IndexNumber ?? -1)) | 0);
    return result || (left.PremiereDate != null && right.PremiereDate != null
      ? compareOrderValues(dateTicks(left.PremiereDate), dateTicks(right.PremiereDate)) : 0);
  }
  const episodeToSpecial = (episode: MemorySortItem, special: MemorySortItem) => {
    const result = compareOrderValues(episode.ParentIndexNumber ?? -1, special.AirsAfterSeasonNumber ?? special.AirsBeforeSeasonNumber ?? -1);
    if (result) return result;
    if (special.AirsAfterSeasonNumber != null) return -1;
    if (special.AirsBeforeEpisodeNumber == null) return 1;
    if (episode.IndexNumber == null) return 0;
    return episode.IndexNumber === special.AirsBeforeEpisodeNumber ? 1 : compareOrderValues(episode.IndexNumber, special.AirsBeforeEpisodeNumber);
  };
  return leftSpecial ? -episodeToSpecial(right, left) : episodeToSpecial(left, right);
}

export function sortMemoryItems<Item extends MemorySortItem & SeriesReferenceItem<Item>>(items: readonly Item[],
  requested: readonly SortEntry[], userData: SortUserData, isPlayed: (item: Item) => boolean, sortNameFor: (item: Item) => OrderValue,
  context?: MemorySortContext<Item>) {
  const input = [...items];
  let entries: SortEntry[] = [];
  for (const entry of requested) {
    // FirstOrDefault ignores absent registrations: Default, IsPlayed,
    // VideoBitRate, AirTime and SeriesDatePlayed. Both played comparers register
    // IsUnplayed; its first registration sorts played items first.
    if (!registered.has(entry.name)) continue;
    if (entry.name === 'random') {
      // Earlier OrderBy objects are lazy. Native shuffles current input and
      // discards those unenumerated orderings before processing later keys.
      for (let index = 0; index + 1 < input.length; index++) {
        const selected = randomInt(index, input.length);
        [input[index], input[selected]] = [input[selected], input[index]];
      }
      entries = [];
    } else entries.push(entry);
  }
  const rating = (item: Item): RatingScore => {
    if (item.OfficialRating == null || item.OfficialRating === '') return { score: 0, subScore: 0 };
    const country = context?.preferredMetadataCountryFor
      ? context.preferredMetadataCountryFor(item) : item.PreferredMetadataCountryCode;
    return getRatingScore(item.OfficialRating, country, context?.defaultMetadataCountry) ?? { score: 0, subScore: 0 };
  };
  const key = (item: Item, entry: SortEntry): OrderValue => {
    switch (entry.name) {
      case 'album': return audioTypes.has(item.Type) ? item.Album : '';
      case 'albumartist': return albumArtistTypes.has(item.Type) ? item.AlbumArtists?.[0] ?? null : null;
      case 'artist': return audioTypes.has(item.Type) ? item.Artists?.[0] ?? null : '';
      case 'runtime': return item.RunTimeTicks ?? 0n;
      case 'communityrating': return Math.fround(item.CommunityRating ?? 0);
      case 'criticrating': return Math.fround(item.CriticRating ?? 0);
      case 'productionyear': return item.ProductionYear ?? (item.PremiereDate ? Number(dateText(item.PremiereDate).slice(0, 4)) : 0);
      case 'isfolder': return item.IsFolder ? 0 : 1;
      case 'datecreated': return dateTicks(item.DateCreated ?? MIN_DATE);
      case 'dateplayed': return dateTicks(userData.get(idKey(item.Id))?.LastPlayedDate ?? MIN_DATE);
      case 'datelastcontentadded': return dateTicks(item.IsFolder ? item.DateLastMediaAdded ?? MIN_DATE : MIN_DATE);
      case 'startdate': return dateTicks(item.Type === 'LiveTvProgram' ? item.StartDate ?? MIN_DATE : MIN_DATE);
      case 'premieredate': {
        if (item.PremiereDate != null) return dateTicks(item.PremiereDate);
        const year = item.ProductionYear;
        return dateTicks(year != null && Number.isInteger(year) && year >= 1 && year <= 9999
          ? String(year).padStart(4, '0') + '-01-01 00:00:00' : MIN_DATE);
      }
      case 'sortname': return sortNameFor(item);
      case 'name': return item.Name;
      case 'seriessortname': return seriesSortName(item, context, sortNameFor);
      case 'indexnumber': return item.IndexNumber;
      case 'parentindexnumber': return item.ParentIndexNumber;
      case 'isunplayed': return isPlayed(item) ? 0 : 1;
      case 'playcount': return userData.get(idKey(item.Id))?.PlayCount ?? 0;
      case 'isfavoriteorliked': {
        const data = userData.get(idKey(item.Id));
        return data?.IsFavorite || data?.Likes ? 0 : 1;
      }
    }
  };
  return sortNative(input, (left, right) => {
    for (const entry of entries) {
      let comparison: number;
      if (entry.name === 'airedepisodeorder') comparison = airedEpisodeOrder(left, right);
      else if (entry.name === 'officialrating') {
        const leftScore = rating(left), rightScore = rating(right);
        comparison = compareOrderValues(leftScore.score, rightScore.score)
          || compareOrderValues(leftScore.subScore ?? 0, rightScore.subScore ?? 0);
      } else if (entry.name === 'studio') {
        const leftStudio = left.Studios?.[0] ?? null, rightStudio = right.Studios?.[0] ?? null;
        comparison = leftStudio == null || rightStudio == null
          ? compareOrderValues(leftStudio, rightStudio) : studioComparer.compare(leftStudio, rightStudio);
      } else {
        const compare = textKeys.has(entry.name) ? compareText : compareOrderValues;
        comparison = compare(key(left, entry), key(right, entry));
      }
      if (comparison) return comparison * entry.sign;
    }
    return 0;
  });
}
