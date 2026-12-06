import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { clrTrim } from './whitespace.js';
import { trySetProviderId } from './provider-ids.js';
import { formatUtcTicks } from '../syncplay/time.js';
import { itemHasArtist, itemHasAlbumArtist } from '../library/item-relations.js';
import type { JsonDateTime } from '../http/json-date-time.js';
import type { MetadataPerson, ProviderIdTarget } from './contracts.js';

type BoundDate = Pick<JsonDateTime, 'ticks'>;
type NamePair = { Name?: string | null };
type TextValues = readonly (string | null)[];
type EnumValue = string | number;
export interface ItemMetadataEditRequest {
  Name?: string | null;
  ForcedSortName?: string | null;
  CriticRating?: number | null;
  CommunityRating?: number | null;
  IndexNumber?: number | null;
  ParentIndexNumber?: number | null;
  Overview?: string | null;
  OriginalTitle?: string | null;
  OriginalLanguage?: string | null;
  Genres?: TextValues | null;
  AirsAfterSeasonNumber?: number | null;
  AirsBeforeEpisodeNumber?: number | null;
  AirsBeforeSeasonNumber?: number | null;
  Height?: number | null;
  Taglines?: TextValues | null;
  Studios?: readonly (NamePair | null)[] | null;
  DateCreated?: BoundDate | null;
  SeriesName?: string | null;
  EndDate?: BoundDate | null;
  PremiereDate?: BoundDate | null;
  ProductionYear?: number | null;
  OfficialRating?: string | null;
  CustomRating?: string | null;
  Tags?: TextValues | null;
  ProductionLocations?: TextValues | null;
  PreferredMetadataCountryCode?: string | null;
  PreferredMetadataLanguage?: string | null;
  DisplayOrder?: string | null;
  AspectRatio?: string | null;
  LockData?: boolean | null;
  LockedFields?: readonly EnumValue[] | null;
  RunTimeTicks?: bigint | number | null;
  ProviderIds?: Readonly<Record<string, string | null | undefined>> | ReadonlyMap<string, string | null | undefined> | null;
  Video3DFormat?: EnumValue | null;
  AlbumArtists?: readonly (NamePair | null)[] | null;
  ArtistItems?: readonly (NamePair | null)[] | null;
  Album?: string | null;
  Status?: string | null;
  AirDays?: readonly EnumValue[] | null;
  AirTime?: string | null;
  People?: readonly (MetadataPerson | null)[] | null;
}
interface EditableMetadataItem extends ProviderIdTarget, Record<string, unknown> {
  Type: string;
  Name?: string | null;
  OriginalTitle?: string | null;
  OriginalLanguage?: string | null;
  Genres?: TextValues | null;
  Height?: number | null;
  Tagline?: string | null;
  Studios?: readonly (string | null | undefined)[] | null;
  DateCreated?: string | null;
  SeriesName?: string | null;
  EndDate?: string | null;
  PremiereDate?: string | null;
  ProductionYear?: number | null;
  LockedFields?: readonly EnumValue[] | null;
  OfficialRating?: string | null;
  CustomRating?: string | null;
  Tags?: TextValues | null;
  ProductionLocations?: TextValues | null;
  DisplayOrder?: string | null;
  AspectRatio?: string | null;
  IsLocked?: boolean | null;
  RunTimeTicks?: bigint | number | null;
  Video3DFormat?: EnumValue | null;
  AlbumArtists?: TextValues | null;
  Artists?: TextValues | null;
  Album?: string | null;
  Status?: EnumValue | null;
  AirDays?: readonly EnumValue[];
  AirTime?: string | null;
}
interface ItemMetadataEditOptions<Item extends EditableMetadataItem> {
  children?(item: Item): Iterable<Item> | AsyncIterable<Item>;
  save?(item: Item): unknown;
  findLanguage?(value: string | null): string | null | undefined;
}

const videoTypes = new Set(['Movie', 'Video', 'MusicVideo', 'Trailer', 'Episode']);
export const peopleItemTypes = new Set(['Book', 'Audio', 'AudioBook', 'MusicAlbum', 'BoxSet', 'Season', 'Series', ...videoTypes]);
const distinct = <Value extends string | null | undefined>(values: readonly Value[]) => {
  const seen = new Set<string | null>();
  return values.filter(value => { const key = value == null ? null : ordinalIgnoreCaseKey(value); if (seen.has(key)) return false; seen.add(key); return true; });
};
const nonblank = (value: string | null | undefined) => value == null || !clrTrim(value) ? null : value;
const normalizedDate = (value: BoundDate | null | undefined) => value == null ? null : formatUtcTicks(value.ticks);
const artistNames = (values: readonly (NamePair | null)[]) => distinct(values.map(artist => {
  if (artist?.Name == null) throw Object.assign(new TypeError('Object reference not set to an instance of an object.'),
    { status: 500 });
  return clrTrim(artist.Name);
}));

function seriesStatus(value: string | null | undefined) {
  if (value == null || value === '') return null;
  const source = clrTrim(value);
  const names = ['Continuing', 'Ended', 'Unreleased'];
  let result: number | undefined;
  if (/^[+-]?\d+$/u.test(source)) result = Number(source);
  else {
    const parts = source.split(',').map(part => names.findIndex(name => ordinalIgnoreCaseEquals(name, clrTrim(part))));
    if (parts.every(part => part >= 0)) result = parts.reduce((left, right) => left | right, 0);
  }
  if (result === undefined || !Number.isInteger(result) || result < -2147483648 || result > 2147483647) {
    throw Object.assign(new Error(`Requested value '${value}' was not found.`), { status: 500 });
  }
  return names[result] ?? result;
}

export function metadataEditFlags(item: { Type: string; IsLocked?: unknown; DisplayOrder?: unknown },
  request: Pick<ItemMetadataEditRequest, 'LockData' | 'DisplayOrder'>) {
  return {
    lockChanged: item.IsLocked !== (request.LockData ?? false),
    displayOrderChanged: item.Type === 'Series' && !ordinalIgnoreCaseEquals(item.DisplayOrder ?? '', request.DisplayOrder ?? '')
  };
}

export async function applyItemMetadataUpdate<Item extends EditableMetadataItem>(item: Item, request: ItemMetadataEditRequest, {
  children = () => [], save = async () => {}, findLanguage = value => value
}: ItemMetadataEditOptions<Item> = {}) {
  const properties: Record<string, unknown> = item;
  for (const key of ['Name', 'ForcedSortName', 'CriticRating', 'CommunityRating', 'IndexNumber', 'ParentIndexNumber', 'Overview'] as const) {
    properties[key] = request[key] ?? null;
  }
  item.OriginalTitle = nonblank(request.OriginalTitle);
  item.OriginalLanguage = findLanguage(nonblank(request.OriginalLanguage));
  if (request.Genres != null) item.Genres = distinct(request.Genres);
  if (item.Type === 'Episode') for (const key of ['AirsAfterSeasonNumber', 'AirsBeforeEpisodeNumber', 'AirsBeforeSeasonNumber'] as const) properties[key] = request[key] ?? null;
  if (request.Height != null && item.Type === 'LiveTvChannel') item.Height = request.Height;
  if (request.Taglines != null) item.Tagline = request.Taglines[0] ?? null;
  if (request.Studios != null) item.Studios = distinct(request.Studios.map(studio => {
    if (studio === null) throw new TypeError("Cannot read properties of null (reading 'Name')");
    return studio.Name;
  }));
  if (request.DateCreated != null) item.DateCreated = normalizedDate(request.DateCreated);
  if (request.SeriesName != null && ['Episode', 'Season'].includes(item.Type)) item.SeriesName = request.SeriesName;
  item.EndDate = normalizedDate(request.EndDate);
  item.PremiereDate = normalizedDate(request.PremiereDate);
  item.ProductionYear = request.ProductionYear ?? null;
  item.OfficialRating = nonblank(request.OfficialRating);
  item.CustomRating = request.CustomRating ?? null;
  const previousTags = item.Tags ?? [];
  let removed: (string | null)[] = [], added: (string | null)[] = [];
  if (request.Tags != null) {
    item.Tags = distinct(request.Tags.map(tag => {
      if (tag === null) throw new TypeError("Cannot read properties of null (reading 'replace')");
      return clrTrim(tag);
    }));
    const tags: TextValues = item.Tags;
    // Except uses case-sensitive default equality, after case-insensitive Distinct.
    removed = previousTags.filter(tag => !tags.includes(tag));
    added = tags.filter(tag => !previousTags.includes(tag));
  }
  const propagate = async (child: Item, renameSeries = false) => {
    if (renameSeries) child.SeriesName = item.Name;
    if (!(child.LockedFields ?? []).includes('OfficialRating')) child.OfficialRating = item.OfficialRating;
    child.CustomRating = item.CustomRating;
    if (!(child.LockedFields ?? []).includes('Tags')) child.Tags = distinct([...(child.Tags ?? []), ...added].filter(tag => !removed.includes(tag)));
    await save(child);
  };
  if (item.Type === 'Series') {
    for await (const season of children(item)) if(season.Type === 'Season') {
      await propagate(season, true);
      for await (const episode of children(season)) if(episode.Type === 'Episode') await propagate(episode, true);
    }
  } else if (item.Type === 'Season') {
    for await (const episode of children(item)) if(episode.Type === 'Episode') await propagate(episode);
  } else if (item.Type === 'MusicAlbum') {
    for await (const track of children(item)) await propagate(track);
  }
  if (request.ProductionLocations != null) item.ProductionLocations = distinct(request.ProductionLocations);
  for (const key of ['PreferredMetadataCountryCode', 'PreferredMetadataLanguage'] as const) properties[key] = request[key] ?? null;
  if (['Series', 'BoxSet'].includes(item.Type)) item.DisplayOrder = request.DisplayOrder ?? null;
  if (videoTypes.has(item.Type)) item.AspectRatio = request.AspectRatio ?? null;
  item.IsLocked = request.LockData ?? false;
  if (request.LockedFields != null) item.LockedFields = [...request.LockedFields];
  if (item.Type === 'Series') item.RunTimeTicks = request.RunTimeTicks ?? null;
  if (request.ProviderIds != null) {
    item.ProviderIds = {};
    const ids: Iterable<[string, string | null | undefined]> = request.ProviderIds instanceof Map
      ? request.ProviderIds : Object.entries(request.ProviderIds);
    for (const [name, value] of ids) trySetProviderId(item, name, value);
  }
  if (videoTypes.has(item.Type)) item.Video3DFormat = request.Video3DFormat ?? null;
  if (request.AlbumArtists != null && itemHasAlbumArtist(item)) item.AlbumArtists = artistNames(request.AlbumArtists);
  if (request.ArtistItems != null && itemHasArtist(item)) item.Artists = artistNames(request.ArtistItems);
  if (['Audio', 'AudioBook', 'MusicVideo'].includes(item.Type)) item.Album = request.Album ?? null;
  if (item.Type === 'Series') {
    item.Status = seriesStatus(request.Status);
    if (request.AirDays != null) { item.AirDays = [...request.AirDays]; item.AirTime = request.AirTime ?? null; }
  }
  return item;
}
