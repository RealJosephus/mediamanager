import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { visitPlayedFolder, type ClaimAlternates } from './played-folder.js';
import { mapRecord } from '../library/records.js';
import { nativeGuid, wireDate, domainError } from '../users/native.js';
import { resolveSeries, resolveSeriesAsync } from '../library/series-reference.js';
import { requireNativeList } from '../library/item-relations.js';
import {
  loadPostgresItemVersionFamilyRelations,
  loadPostgresItemVersionRelations,
  loadPostgresUserDataKeyItems,
  loadPostgresUserDataRows,
  upsertPostgresUserDataRows,
} from './postgres-user-data-mutation.js';
import type { NativeProviderIds } from '../library/native-item-entity-contracts.js';
import { resumeDefaults, type ResumeOptions } from '../core/resume-options.js';
import type { UserDataQueryDatabase } from './postgres-user-data-mutation.js';
import { isNotFound } from './user-data-contracts.js';
import type {
  PlayStateItem, UserDataDto, UserDataItem, UserDataReference, UserDataRow, UserDataSavedEvent,
  UserDataState, UserDataValues
} from './user-data-contracts.js';
import diacritics from './resources/diacritics.json' with { type: 'json' };

export type StoredItem = { Id: string };
type NativePosition = bigint | number | string;
type SaveUserDataState = Omit<UserDataState, 'PlaybackPositionTicks'> & { PlaybackPositionTicks: NativePosition };
type StreamSelection = Pick<UserDataValues, 'AudioStreamIndex' | 'SubtitleStreamIndex'>;

export interface UserDataUser {
  Id: string;
  DisplayMissingEpisodes?: boolean;
  RememberAudioSelections?: boolean;
  RememberSubtitleSelections?: boolean;
  Configuration?: { RememberAudioSelections?: boolean; RememberSubtitleSelections?: boolean } | null;
}

export interface UserDataDatabase extends UserDataQueryDatabase {
  rows(table: 'BaseItemProviders', options: { where: { ItemId: string } }): Promise<readonly {
    ProviderId: string;
    ProviderValue: string;
  }[]>;
  rows(table: 'BaseItems', options: {
    where: { Id: string };
    limit: 1;
  } | { whereIn: { Id: string[] } }): Promise<readonly StoredItem[]>;
  rows(table: 'Users', options: { where: { Id: string }; limit: 1 }): Promise<readonly UserDataUser[]>;
  rows(table: 'UserData', options: { where: { ItemId: string; UserId?: string } }): Promise<readonly UserDataRow[]>;
  updateWhere(table: 'UserData', where: { ItemId?: string; UserId: string }, update: Partial<StreamSelection>): Promise<unknown>;
}

interface UserDataStore<Database> {
  run<Result>(operation: (database: Database) => Result | PromiseLike<Result>): Promise<Result>;
  transaction<Result>(operation: (database: Database) => Result | PromiseLike<Result>): Promise<Result>;
  serializeWrites<Result>(operation: () => Result | PromiseLike<Result>): Promise<Result>;
}

type PlayedFolderQuery = {
  ParentId: string;
  Recursive: boolean;
  IncludeItemTypes?: ['AudioBook'];
  Filters: ['IsNotFolder'];
  EnableImages: false;
  EnableUserData: false;
  PlayedFolderScope?: { played: true; displayMissingEpisodes: boolean; now: string };
};

interface UserDataLibrary {
  getItemRecord(id: string, context: { user: UserDataUser }): Promise<UserDataItem | null | undefined>;
  getItemDto(item: UserDataItem, options: { user: UserDataUser | null | undefined; fields: []; enableImages: false })
    : Promise<{ UserData?: UserDataDto | null }>;
  getUserDataList?(references: readonly UserDataReference<UserDataItem>[], context: { user: UserDataUser }): Promise<UserDataDto[]>;
  visitItemList(query: PlayedFolderQuery, context: { user: UserDataUser | null | undefined; embyClient?: boolean },
    visit: (items: readonly UserDataItem[]) => Promise<void>): Promise<void>;
}

interface UserAccess {
  getUser(id: string): Promise<UserDataUser | null | undefined>;
}

interface UserDataOptions<Database> {
  store: UserDataStore<Database>;
  library?: UserDataLibrary;
  users?: UserAccess;
  clock?: () => Date;
  configuration?: PlayStateConfiguration;
  resumeOptions?(item: UserDataItem): Promise<ResumeOptions | undefined>;
}

interface UserDataUpdate {
  IsFavorite?: boolean | null;
  Likes?: boolean | null;
  Played?: boolean | null;
  PlayCount?: number | null;
  PlaybackPositionTicks?: NativePosition | null;
  LastPlayedDate?: Date | string | null;
  Rating?: number | null;
}

type PlaybackPhase = 'start' | 'progress' | 'stop';
type ViewerCheck = () => boolean;
interface PlaybackUserDataInfo extends Partial<StreamSelection> {
  PositionTicks?: NativePosition | null;
  Failed?: boolean;
}

interface VersionUserDataState {
  item: UserDataItem;
  keys: readonly string[];
  data: UserDataState;
  rows: UserDataRow[];
}

interface VersionUserDataOperation extends VersionUserDataState {
  event: UserDataSavedEvent;
}

const videoTypes = new Set(['Video', 'Movie', 'Episode', 'MusicVideo', 'Trailer']);
const extraTypes = ['Unknown', 'Clip', 'Trailer', 'BehindTheScenes', 'DeletedScene', 'Interview', 'Scene', 'Sample', 'ThemeSong', 'ThemeVideo', 'Featurette', 'Short'];
const diacriticMapping: Readonly<Record<string, string | undefined>> = diacritics;
const minLikeRating = 6.5;
export const emptyGuid = '00000000000000000000000000000000';
export const guidN = (value: unknown) => String(value ?? emptyGuid).replaceAll('-', '').toLowerCase();
export const guidD = (value: unknown) => guidN(value).replace(/^(\w{8})(\w{4})(\w{4})(\w{4})(\w{12})$/, '$1-$2-$3-$4-$5');
export const sameGuid = (left: unknown, right: unknown) => guidN(left) === guidN(right);
export const itemType = (item: Pick<PlayStateItem, 'Type'>) => (item.Type ?? '').split('.').at(-1) ?? '';
export const removeDiacritics = (value: unknown) => [...String(value ?? '').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')].map((character) => diacriticMapping[character] ?? character).join('');
export const isVideo = (item: Pick<PlayStateItem, 'Type'>) => videoTypes.has(itemType(item));
export const nativeDate = (date: unknown) => {
  const [seconds, fraction = ''] = (date instanceof Date ? date.toISOString() : String(date)).replace('T', ' ').replace(/Z$/, '').split('.');
  const significantFraction = fraction.replace(/0+$/, '');
  return significantFraction ? `${seconds}.${significantFraction}` : seconds;
};
export const dtoDate = wireDate;
export function int64(value: unknown): bigint {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw Object.assign(new TypeError('Int64 requires an exact integer.'), { status: 400 });
  if (typeof value !== 'bigint' && typeof value !== 'number' && (typeof value !== 'string' || !/^[+-]?\d+$/.test(value))) {
    throw Object.assign(new TypeError('Invalid Int64.'), { status: 400 });
  }
  const result = BigInt(value);
  if (result < -(2n ** 63n) || result > 2n ** 63n - 1n) throw Object.assign(new RangeError('Int64 out of range.'), { status: 400 });
  return result;
}
export function supportsPlayed(item: PlayStateItem) {
  if (item.SupportsPlayedStatus !== undefined) return item.SupportsPlayedStatus;
  if (['AggregateFolder', 'CollectionFolder', 'UserRootFolder', 'UserView', 'MusicAlbum', 'MusicArtist', 'PhotoAlbum'].includes(itemType(item))) return false;
  return isVideo(item) || ['Audio', 'AudioBook', 'Book'].includes(itemType(item)) || item.IsFolder === true;
}
function extraTypeName(value: PlayStateItem['ExtraType']) {
  if (value == null) return value;
  const names: Readonly<Record<string, unknown>> = Object(extraTypes);
  const name = names[value];
  return typeof name === 'string' ? name : value;
}

export function supportsResume(item: PlayStateItem) {
  if (item.SupportsPositionTicksResume !== undefined) return item.SupportsPositionTicksResume;
  if (['AudioBook', 'Book'].includes(itemType(item))) return true;
  if (!isVideo(item)) return false;
  const extra = extraTypeName(item.ExtraType);
  return !(typeof extra === 'string' && ['Sample', 'ThemeVideo', 'Trailer'].includes(extra));
}
export const defaultPlayStateConfiguration = Object.freeze({ ...resumeDefaults, MinAudiobookResume: 5, MaxAudiobookResume: 5 });
type PlayStateConfiguration = Partial<Record<keyof typeof defaultPlayStateConfiguration, number>>;

export function updatePlayState(item: PlayStateItem, data: Pick<UserDataState, 'Played' | 'PlaybackPositionTicks'>,
  reportedPositionTicks: NativePosition | null | undefined, configuration: PlayStateConfiguration = {}) {
  const config = { ...defaultPlayStateConfiguration, ...configuration };
  const runtime = int64(item.RunTimeTicks ?? 0n);
  let position = int64(reportedPositionTicks ?? runtime);
  let completed = false;
  if (position > 0n && runtime > 0n && !['AudioBook', 'Book'].includes(itemType(item))) {
    // Integer cross products retain the native decimal comparison at Int64 boundaries.
    if (position * 100n < runtime * BigInt(config.MinResumePct)) position = 0n;
    else if (position * 100n > runtime * BigInt(config.MaxResumePct) || position >= runtime - 10000000n) {
      position = 0n; data.Played = completed = true;
    } else if (runtime < BigInt(config.MinResumeDurationSeconds) * 10000000n) {
      position = 0n; data.Played = completed = true;
    }
  } else if (position > 0n && runtime > 0n && itemType(item) === 'AudioBook') {
    if (position < BigInt(config.MinAudiobookResume) * 600000000n) position = 0n;
    else if (runtime - position < BigInt(config.MaxAudiobookResume) * 600000000n || position >= runtime) {
      position = 0n; data.Played = completed = true;
    }
  } else if (runtime <= 0n) {
    data.Played = completed = true; position = 0n;
  }
  if (!supportsPlayed(item)) { position = 0n; data.Played = false; }
  if (!supportsResume(item)) position = 0n;
  data.PlaybackPositionTicks = position;
  return completed;
}

export async function hydrateItem(db: UserDataDatabase, row: StoredItem): Promise<UserDataItem | null> {
  const item: UserDataItem | null = mapRecord(row);
  if (!item) return null;
  item.ProviderIds = Object.fromEntries((await db.rows('BaseItemProviders', { where: { ItemId: row.Id } })).map((entry) => [entry.ProviderId, entry.ProviderValue]));
  return item;
}

function userDataKeysWithContext(item: UserDataItem, providers: Readonly<NativeProviderIds>, seriesKeys: readonly string[] | null) {
  let keys = [guidD(item.Id)];
  if ((item.SourceType === 'Channel' || item.SourceType === 1) && item.ExternalId) keys.unshift(item.ExternalId);
  const type = itemType(item);
  if (isVideo(item) && type !== 'Episode') {
    const extra = extraTypeName(item.ExtraType);
    for (const name of extra != null ? ['Tmdb', 'Imdb'] : ['Imdb', 'Tmdb']) if (providers[name]) {
      if (extra != null && typeof extra !== 'string') throw new TypeError('extra.toLowerCase is not a function');
      keys.unshift(extra == null ? providers[name] : `${providers[name]}-${extra.toLowerCase()}${item.RunTimeTicks == null ? '' : `-${item.RunTimeTicks}`}`);
    }
  } else if (type === 'LiveTvProgram') {
    if (!item.IsSeries) {
      for (const name of ['Imdb', 'Tmdb']) if (providers[name]) keys.unshift(providers[name]);
    } else if (item.EpisodeTitle) keys.unshift(`Program-${item.Name ?? ''}${item.EpisodeTitle}`);
  } else if (type === 'Series') {
    for (const name of ['Imdb', 'Tvdb', 'Custom']) if (providers[name]) keys.unshift(providers[name]);
  } else if ((type === 'Episode' || type === 'Season') && seriesKeys) {
    const suffix = type === 'Season' ? padded(item.IndexNumber ?? 0, 3)
      : item.ParentIndexNumber != null && item.IndexNumber != null ? padded(item.ParentIndexNumber, 3) + padded(item.IndexNumber, 3) : null;
    if (suffix !== null) {
      keys = [...seriesKeys.slice(0, type === 'Episode' && seriesKeys.length > 1 ? -1 : undefined).map((key) => key + suffix), ...keys];
    }
  } else if (type === 'Audio' || type === 'AudioBook') {
    let key = (item.ParentIndexNumber == null ? '' : `${padded(item.ParentIndexNumber, 4)}-`) + (item.IndexNumber == null ? '' : padded(item.IndexNumber, 4)) + (item.Name ?? '');
    if (item.Album) key = `${item.Album}-${key}`;
    const albumArtist = requireNativeList(item.AlbumArtists)[0];
    if (albumArtist) key = `${albumArtist}-${key}`;
    keys.unshift(key);
  } else if (type === 'MusicAlbum') {
    const albumArtist = requireNativeList(item.AlbumArtists)[0];
    if (albumArtist) keys.unshift(`${albumArtist}-${item.Name ?? ''}`);
    if (providers.MusicBrainzAlbum) keys.unshift(`MusicAlbum-Musicbrainz-${providers.MusicBrainzAlbum}`);
    if (providers.MusicBrainzReleaseGroup) keys.unshift(`MusicAlbum-MusicBrainzReleaseGroup-${providers.MusicBrainzReleaseGroup}`);
  } else if (type === 'MusicArtist') {
    keys.unshift(`Artist-${removeDiacritics(item.Name)}`);
    if (providers.MusicBrainzArtist) keys.unshift(`Artist-Musicbrainz-${providers.MusicBrainzArtist}`);
  } else if (['Genre', 'MusicGenre', 'Person', 'Studio'].includes(type)) keys.unshift(`${type}-${removeDiacritics(item.Name)}`);
  else if (type === 'Year') keys.unshift(`Year-${item.Name ?? ''}`);
  return keys;
}

function providerRecord(providers: UserDataItem['ProviderIds']): NativeProviderIds | null | undefined {
  return providers instanceof Map ? Object.fromEntries(providers) : providers;
}

export async function userDataKeys(db: UserDataDatabase, item: UserDataItem): Promise<string[]> {
  const providers = providerRecord(item.ProviderIds) ?? Object.fromEntries((await db.rows('BaseItemProviders', {
      where: { ItemId: item.Id },
    })).map((row) => [row.ProviderId, row.ProviderValue]));
  const type = itemType(item);
  let seriesKeys: string[] | null = null;
  if (type === 'Episode' || type === 'Season') {
    const series: UserDataItem | null = await resolveSeriesAsync(item, async (id: string) => {
      const parent = (await db.rows('BaseItems', { where: { Id: nativeGuid(id) }, limit: 1 }))[0];
      return parent ? hydrateItem(db, parent) : null;
    });
    if (series) seriesKeys = await userDataKeys(db, series);
  }
  return userDataKeysWithContext(item, providers, seriesKeys);
}

export async function postgresUserDataKeyMap(db: UserDataDatabase, items: readonly UserDataItem[]) {
  const roots = [...items];
  for (const item of items) if (Object.hasOwn(item, 'Series') && item.Series) roots.push(item.Series);
  const loaded = await loadPostgresUserDataKeyItems(db, roots.map(item => item.Id));
  const byId = new Map<string, UserDataItem>();
  for (const { record, providerIds } of loaded) {
    const value: UserDataItem | null = mapRecord(record);
    if (value) {
      value.ProviderIds = providerIds;
      byId.set(guidN(record.Id), value);
    }
  }
  const prepared = new Map<string, UserDataItem>();
  for (const item of roots) {
    const stored = byId.get(guidN(item.Id));
    const value = { ...item, ProviderIds: providerRecord(item.ProviderIds) ?? providerRecord(stored?.ProviderIds) ?? {} };
    prepared.set(guidN(value.Id), value);
    byId.set(guidN(value.Id), value);
  }
  const keys = new Map<string, string[]>();
  const visit = (item: UserDataItem): string[] => {
    const key = guidN(item.Id);
    const cached = keys.get(key);
    if (cached) return cached;
    const type = itemType(item);
    const series: UserDataItem | null = type === 'Episode' || type === 'Season' ? resolveSeries(item, byId) : null;
    const value = userDataKeysWithContext(item, providerRecord(item.ProviderIds) ?? {}, series ? visit(series) : null);
    keys.set(key, value);
    return value;
  };
  for (const item of items) visit(prepared.get(guidN(item.Id)) ?? item);
  return keys;
}
function padded(value: number, width: number) { return value < 0 ? `-${String(-value).padStart(width, '0')}` : String(value).padStart(width, '0'); }
export function defaultUserData(key: string | undefined): UserDataState {
  return { Key: key, AudioStreamIndex: null, SubtitleStreamIndex: null, IsFavorite: false, LastPlayedDate: null, Likes: null, PlaybackPositionTicks: 0n, PlayCount: 0, Played: false, Rating: null };
}
function likesFromRating(rating: number | null) { return rating == null ? null : rating >= minLikeRating; }
function assignRating(data: Pick<UserDataValues, 'Rating' | 'Likes'>, rating: number | null) {
  if (rating != null && (rating < 0 || rating > 10)) {
    throw domainError(400, 'A 0 to 10 rating is required for UserItemData.');
  }
  data.Rating = rating;
  data.Likes = likesFromRating(rating);
}
function assignLikes(data: Pick<UserDataValues, 'Rating' | 'Likes'>, likes: boolean | null) {
  assignRating(data, likes == null ? null : likes ? 10 : 1);
}
export async function readUserData(db: UserDataDatabase, userId: string, item: UserDataItem) {
  const rows = await db.rows('UserData', { where: { UserId: userId, ItemId: item.Id } });
  return readUserDataRows(db, item, rows);
}
function stateValues<Position extends NativePosition>(
  value: Omit<UserDataValues, 'PlaybackPositionTicks'> & { PlaybackPositionTicks: Position }) {
  return {
    AudioStreamIndex: value.AudioStreamIndex,
    IsFavorite: value.IsFavorite,
    LastPlayedDate: value.LastPlayedDate,
    Likes: value.Likes,
    PlaybackPositionTicks: value.PlaybackPositionTicks,
    PlayCount: value.PlayCount,
    Played: value.Played,
    Rating: value.Rating,
    SubtitleStreamIndex: value.SubtitleStreamIndex
  };
}
export async function readUserDataRows(db: UserDataDatabase, item: UserDataItem, rows: readonly UserDataRow[],
  suppliedKeys?: readonly string[]): Promise<UserDataState> {
  const keys = suppliedKeys ?? await userDataKeys(db, item);
  const row = keys.map((key) => rows.find((entry) => entry.CustomDataKey === key)).find(Boolean) ?? rows[0];
  if (!row) return defaultUserData(keys[0]);
  const data = { ...stateValues(row), Key: row.CustomDataKey };
  assignRating(data, data.Rating);
  return data;
}
function userDataRowsForSave(userId: string, item: UserDataItem, data: SaveUserDataState, keys: readonly string[],
  existing: readonly UserDataRow[]): UserDataRow[] {
  assignRating(data, data.Rating);
  // A named NaN binds as a rating, but its save fails before UserDataSaved.
  if (Number.isNaN(data.Rating)) throw new Error('Cannot persist NaN as a user rating.');
  const values = stateValues(data);
  const PlaybackPositionTicks = int64(values.PlaybackPositionTicks);
  data.Key = keys.at(-1);
  // A metadata refresh can temporarily hide provider keys. Preserve those rows
  // and their retention dates while updating the user's state on every alias.
  return [
    ...keys.map(key => ({ ItemId: item.Id, UserId: userId, CustomDataKey: key, RetentionDate: null, ...values, PlaybackPositionTicks })),
    ...existing.filter(row => !keys.includes(row.CustomDataKey)).map(row => ({ ...row, ...values, PlaybackPositionTicks })),
  ];
}
export async function saveUserData(db: UserDataDatabase, userId: string, item: UserDataItem, data: SaveUserDataState) {
  const keys = await userDataKeys(db, item);
  const existing = await loadPostgresUserDataRows(db, userId, [item.Id]);
  await upsertPostgresUserDataRows(db, userDataRowsForSave(userId, item, data, keys, existing));
  return keys;
}
export function userDataDto(item: UserDataItem, data: UserDataState): UserDataDto {
  const dto: UserDataDto = { Rating: data.Rating, PlayedPercentage: null, UnplayedItemCount: null, PlaybackPositionTicks: data.PlaybackPositionTicks, PlayCount: data.PlayCount, IsFavorite: data.IsFavorite, Likes: likesFromRating(data.Rating), LastPlayedDate: dtoDate(data.LastPlayedDate), Played: data.Played, Key: data.Key, ItemId: guidN(item.Id) };
  if (item.RunTimeTicks != null && item.RunTimeTicks > 0n && data.PlaybackPositionTicks > 0n) dto.PlayedPercentage = 100 * (Number(data.PlaybackPositionTicks) / Number(item.RunTimeTicks));
  return dto;
}

export async function itemVersions(db: UserDataDatabase, item: UserDataItem): Promise<UserDataItem[]> {
  if (!isVideo(item)) return [item];
  const relations = await loadPostgresItemVersionRelations(db, item.Id, item.PrimaryVersionId,
    [...videoTypes]);
  return relations.map(relation => {
    if (relation.kind === 'root') return item;
    const version: UserDataItem | null = mapRecord(relation.record);
    if (version) version.ProviderIds = relation.providerIds;
    return version;
  }).filter((version): version is UserDataItem => version != null && isVideo(version));
}

async function postgresItemVersionFamilies(db: UserDataDatabase, items: readonly UserDataItem[]) {
  const roots = new Map(items.map(item => [guidN(item.Id), item]));
  const result = new Map(items.map(item => [guidN(item.Id), [item]]));
  const videos = items.filter(isVideo);
  if (!videos.length) return result;
  const relations = await loadPostgresItemVersionFamilyRelations(db, videos.map(item => ({
    itemId: item.Id,
    primaryVersionId: item.PrimaryVersionId ?? null,
  })), [...videoTypes]);
  for (const relation of relations) {
    let version: UserDataItem | null | undefined;
    if (relation.kind === 'root') version = roots.get(relation.rootKey);
    else {
      version = mapRecord(relation.record);
      if (version) version.ProviderIds = relation.providerIds;
    }
    if (!version || !isVideo(version)) continue;
    if (relation.kind === 'root') result.set(relation.rootKey, [version]);
    else {
      const family = result.get(relation.rootKey);
      if (family) family.push(version);
      else result.set(relation.rootKey, [version]);
    }
  }
  return result;
}

const dateOrder = (value: string | null) => {
  const [seconds, fraction = ''] = String(value ?? '0001-01-01 00:00:00').replace('T', ' ').replace(/Z$/, '').split('.');
  return `${seconds}.${fraction.padEnd(7, '0')}`;
};

export async function applyVersionUserData(db: UserDataDatabase, userId: string, item: UserDataItem, dto: UserDataDto) {
  if (!isVideo(item) || item.PrimaryVersionId && guidN(item.PrimaryVersionId) !== emptyGuid) return dto;
  const versions = await itemVersions(db, item);
  if (versions.length < 2) return dto;
  const postgresRows = await loadPostgresUserDataRows(db, userId, versions.map(version => version.Id));
  const postgresKeys = await postgresUserDataKeyMap(db, versions);
  let winner;
  for (const version of versions) {
    const data = await readUserDataRows(db, version,
      postgresRows.filter(row => sameGuid(row.ItemId, version.Id)), postgresKeys.get(guidN(version.Id)));
    if ((data.PlaybackPositionTicks > 0n || data.Played) && (!winner || dateOrder(data.LastPlayedDate) > dateOrder(winner.data.LastPlayedDate))) winner = { version, data };
  }
  if (winner) {
    dto.Played ||= winner.data.Played;
    if (dateOrder(winner.data.LastPlayedDate) > dateOrder(dto.LastPlayedDate)) dto.LastPlayedDate = dtoDate(winner.data.LastPlayedDate);
    if (!sameGuid(winner.version.Id, item.Id) && winner.data.Played && winner.data.PlaybackPositionTicks <= 0n) { dto.PlaybackPositionTicks = 0n; dto.PlayedPercentage = null; }
  }
  return dto;
}

function requiredKeys(keysById: ReadonlyMap<string, readonly string[]>, item: UserDataItem): readonly string[] {
  const keys = keysById.get(guidN(item.Id));
  if (!keys) throw new Error('User data keys were not loaded for the item.');
  return keys;
}

export class UserDataService<Database extends UserDataDatabase = UserDataDatabase>
  extends EventEmitter<{ UserDataSaved: [event: UserDataSavedEvent] }> {
  options: UserDataOptions<Database>;
  store: UserDataStore<Database>;
  library?: UserDataLibrary;
  users?: UserAccess;
  clock: () => Date;

  constructor(options: UserDataOptions<Database>) {
    super();
    const { store, library, users, clock = () => new Date() } = options;
    this.options = options;
    this.store = store;
    this.library = library;
    this.users = users;
    this.clock = clock;
  }
  get configuration() { const { configuration = {} } = this.options; return configuration; }
  async clearTrackSelections(userId: string, type: 'audio' | 'subtitle', verify?: () => Promise<void>) {
    const field = type === 'audio' ? 'AudioStreamIndex' : 'SubtitleStreamIndex';
    await this.store.transaction(async db => {
      await verify?.();
      await db.updateWhere('UserData', { UserId: nativeGuid(userId) }, { [field]: null });
    });
  }
  async get(userId: string, itemId: string): Promise<UserDataDto | null | undefined> {
    userId = nativeGuid(userId);
    const item = await this.requireItem(userId, itemId);
    if (item.IsFolder && this.library && this.users) return (await this.library.getItemDto(item, { user: await this.users.getUser(userId), fields: [], enableImages: false })).UserData;
    return this.store.run(async (db) => applyVersionUserData(db, userId, item, userDataDto(item, await readUserData(db, userId, item))));
  }
  async getMany(userId: string, references: Iterable<UserDataReference<UserDataItem>>): Promise<UserDataDto[]> {
    userId = nativeGuid(userId);
    const values = [...references];
    if (this.library?.getUserDataList && this.users) {
      const user = await this.users.getUser(userId);
      if (!user) throw Object.assign(new Error('User not found.'), { status: 404 });
      return this.library.getUserDataList(values, { user });
    }
    const result = new Map<string, UserDataDto>();
    for (const reference of values) {
      let dto;
      try { dto = await this.get(userId, reference.id); }
      catch (error) {
        const notFound = isNotFound(error);
        if (!notFound || !reference.fallbackId) {
          if (notFound) continue;
          throw error;
        }
        try { dto = await this.get(userId, reference.fallbackId); }
        catch (fallbackError) { if (isNotFound(fallbackError)) continue; throw fallbackError; }
      }
      if (dto) result.set(guidN(dto.ItemId ?? reference.id), dto);
    }
    return [...result.values()];
  }
  async requireItem(userId: string, itemId: string): Promise<UserDataItem> {
    userId = nativeGuid(userId);
    const user = this.users ? await this.users.getUser(userId) : await this.store.run(async (db) => (await db.rows('Users', {
      where: { Id: userId }, limit: 1
    }))[0]);
    if (!user) throw Object.assign(new Error('User not found.'), { status: 404 });
    const item = this.library ? await this.library.getItemRecord(itemId, { user }) : await this.store.run(async (db) => {
      const row = (await db.rows('BaseItems', { where: { Id: nativeGuid(itemId) }, limit: 1 }))[0];
      return row ? hydrateItem(db, row) : null;
    });
    if (!item) throw Object.assign(new Error('Item not found.'), { status: 404 });
    return item;
  }
  async readTransient(userId: string, item: UserDataItem) {
    userId = nativeGuid(userId);
    return this.store.run(db => readUserData(db, userId, item));
  }
  // Session membership can change while PostgreSQL is executing a statement.
  // Roll back only that viewer's unfinished save, leaving earlier commits and
  // their notification order intact. A rollback failure must still propagate.
  async #viewerTransaction<Result>(current: ViewerCheck | undefined, save: (db: Database) => Promise<Result>) {
    if (!current) return this.store.transaction(save);
    let revoked: Error | undefined;
    try {
      return await this.store.transaction(async db => {
        if (!current()) return;
        const result = await save(db);
        if (!current()) {
          revoked = new Error('The additional viewer left the session.');
          throw revoked;
        }
        return result;
      });
    } catch (error) {
      if (!revoked || error !== revoked) throw error;
    }
  }
  async mutate(userId: string, item: UserDataItem,
    mutate: (data: UserDataState, database: Database) => boolean | void | PromiseLike<boolean | void>, reason: string,
    isCurrentViewer?: ViewerCheck) {
    userId = nativeGuid(userId);
    const event = await this.store.serializeWrites(async () => {
      const saved = await this.#viewerTransaction(isCurrentViewer, async (db): Promise<UserDataSavedEvent | undefined> => {
        const keys = requiredKeys(await postgresUserDataKeyMap(db, [item]), item);
        const existing = await loadPostgresUserDataRows(db, userId, [item.Id]);
        const data = await readUserDataRows(db, item, existing, keys);
        if (await mutate(data, db) === false) return;
        await upsertPostgresUserDataRows(db, userDataRowsForSave(userId, item, data, keys, existing));
        const changeReferences = reason === 'PlaybackProgress' ? null : await this.#captureChangeReferences(db, item);
        return { Keys: keys, UserData: { ...data }, SaveReason: reason,
          UserId: userId, Item: item, ChangeReferences: changeReferences };
      });
      if (saved) {
        // UserDataManager publishes its cache and rehydrates BaseItem.UserData
        // only after the SQL transaction commits, and before another writer.
        const attached = await this.store.run(db => db.rows('UserData', { where: { ItemId: item.Id } }));
        item.UserData = attached;
      }
      return saved;
    });
    // Listener work is outside the database writer boundary; subscribers may
    // enqueue independent database work and must not inherit the locked scope.
    if (event) this.emit('UserDataSaved', event);
    return event?.UserData;
  }
  async #captureChangeReferences(db: Database, item: UserDataItem): Promise<UserDataReference<UserDataItem>[]> {
    const result = [{ id: item.Id, item }];
    let related: UserDataItem | null = null;
    for (const id of [item.OwnerId, item.ParentId]) {
      if (id == null || sameGuid(id, emptyGuid)) continue;
      const row = (await db.rows('BaseItems', { where: { Id: nativeGuid(id) }, limit: 1 }))[0];
      if (row) { related = await hydrateItem(db, row); break; }
    }
    if (related) result.push({ id: related.Id, item: related });
    return result;
  }
  async update(userId: string, itemId: string, dto: UserDataUpdate) {
    for (const field of ['IsFavorite', 'Likes', 'Played'] as const) if (dto[field] != null && typeof dto[field] !== 'boolean') throw domainError(400, 'Invalid Boolean.');
    if (dto.PlayCount != null && (!Number.isInteger(dto.PlayCount) || dto.PlayCount < -2147483648 || dto.PlayCount > 2147483647)) throw domainError(400, 'Int32 out of range.');
    const item = await this.requireItem(userId, itemId);
    await this.mutate(userId, item, (data) => {
      if (dto.PlaybackPositionTicks != null) data.PlaybackPositionTicks = int64(dto.PlaybackPositionTicks);
      if (dto.PlayCount != null) data.PlayCount = dto.PlayCount;
      if (dto.IsFavorite != null) data.IsFavorite = dto.IsFavorite;
      if (dto.Likes != null) assignLikes(data, dto.Likes);
      if (dto.Played != null) data.Played = dto.Played;
      if (dto.LastPlayedDate != null) data.LastPlayedDate = nativeDate(dto.LastPlayedDate);
      if (dto.Rating != null) assignRating(data, dto.Rating);
    }, 'UpdateUserData');
    return this.get(userId, itemId);
  }
  async setFavorite(userId: string, itemId: string, value: boolean) {
    const item = await this.requireItem(userId, itemId);
    await this.mutate(userId, item, (data) => { data.IsFavorite = value; }, 'UpdateUserRating');
    return this.get(userId, itemId);
  }
  async setLikes(userId: string, itemId: string, value: boolean | null) {
    const item = await this.requireItem(userId, itemId);
    await this.mutate(userId, item, (data) => { assignLikes(data, value); }, 'UpdateUserRating');
    return this.get(userId, itemId);
  }
  async setPlayed(userId: string, itemId: string, played: boolean,
    { datePlayed, spokenAlbum = false, isCurrentViewer }: {
      datePlayed?: Date | string | null; spokenAlbum?: boolean; isCurrentViewer?: ViewerCheck;
    } = {}) {
    if (isCurrentViewer && !isCurrentViewer()) return;
    const item = await this.requireItem(userId, itemId);
    if (isCurrentViewer && !isCurrentViewer()) return;
    if (item.IsFolder) {
      if (!this.users) throw new TypeError(`Cannot read properties of ${this.users} (reading 'getUser')`);
      const user = await this.users.getUser(userId);
      const library = this.library;
      if (!library) throw new TypeError(`Cannot read properties of ${library} (reading 'visitItemList')`);
      if (played && user == null) throw new TypeError(`Cannot read properties of ${user} (reading 'DisplayMissingEpisodes')`);
      const selection: PlayedFolderQuery = { ParentId: item.Id, Recursive: !spokenAlbum,
        ...(spokenAlbum && { IncludeItemTypes: ['AudioBook'] as ['AudioBook'] }),
        Filters: ['IsNotFolder'], EnableImages: false, EnableUserData: false,
        ...(played ? { PlayedFolderScope: { played: true,
          displayMissingEpisodes: Boolean(user?.DisplayMissingEpisodes),
          now: nativeDate(this.clock()) } } : {}),
      };
      // Listeners can start unrelated work. Do not pass them the writer's
      // connection, or retain an entire folder of events until the last save.
      const publish = AsyncLocalStorage.snapshot();
      await this.store.serializeWrites(() => this.store.run(db => visitPlayedFolder(db,
        visit => library.visitItemList(selection, { user, ...(spokenAlbum && { embyClient: true }) }, visit),
        (children, claim) => this.#setPlayedItemsPostgres(userId, children, played, datePlayed, isCurrentViewer, {
          parent: item, claim, emit: event => publish(() => this.emit('UserDataSaved', event)),
        }), isCurrentViewer)));
    } else await this.#setPlayedItemsPostgres(userId, [item], played, datePlayed, isCurrentViewer);
    if (!isCurrentViewer || isCurrentViewer()) return this.get(userId, itemId);
  }
  async #savePlayedVersions(userId: string, operations: readonly VersionUserDataOperation[],
    committed: UserDataSavedEvent[], isCurrentViewer?: ViewerCheck) {
    for (const operation of operations) {
      const saved = await this.#viewerTransaction(isCurrentViewer, async db => {
        await upsertPostgresUserDataRows(db, userDataRowsForSave(userId, operation.item, operation.data, operation.keys, operation.rows));
        return true;
      });
      if (!saved) break;
      operation.item.UserData = await this.store.run(db => loadPostgresUserDataRows(db, null, [operation.item.Id]));
      committed.push(operation.event);
    }
  }
  async #setPlayedItemsPostgres(userId: string, items: readonly UserDataItem[], played: boolean,
    datePlayed: Date | string | null | undefined, isCurrentViewer?: ViewerCheck,
    folder?: { parent: UserDataItem; claim: ClaimAlternates; emit: (event: UserDataSavedEvent) => void }) {
    if (!items.length) return;
    userId = nativeGuid(userId);
    const committedEvents: UserDataSavedEvent[] = [];
    let failure: unknown;
    const contextItems = folder ? [folder.parent] : [];
    const save = async () => {
      const operations: VersionUserDataOperation[] = [];
      await this.store.run(async db => {
        const families = await postgresItemVersionFamilies(db, items);
        const versionsById = new Map<string, UserDataItem>();
        for (const item of [...contextItems, ...items]) versionsById.set(guidN(item.Id), item);
        for (const versions of families.values()) for (const version of versions) {
          versionsById.set(guidN(version.Id), version);
        }
        const contextIds = new Set(contextItems.map(item => guidN(item.Id)));
        const stateItems = [...versionsById.values()].filter(version => !contextIds.has(guidN(version.Id)));
        const keyMap = await postgresUserDataKeyMap(db, stateItems);
        const existing = await loadPostgresUserDataRows(db, userId,
          [...versionsById.values()].map(version => version.Id));
        const states = new Map<string, VersionUserDataState>();
        for (const version of stateItems) {
          const keys = requiredKeys(keyMap, version);
          const rows = existing.filter(row => sameGuid(row.ItemId, version.Id));
          const data = await readUserDataRows(db, version, rows, keys);
          states.set(guidN(version.Id), { item: version, keys, data, rows });
        }
        const referenceIds = new Set<string>();
        for (const { item } of states.values()) for (const value of [item.OwnerId, item.ParentId]) {
          if (value != null && !sameGuid(value, emptyGuid)) referenceIds.add(nativeGuid(value));
        }
        const references = new Map([...versionsById].map(([key, value]) => [key, value]));
        if (referenceIds.size) for (const row of await db.rows('BaseItems', { whereIn: { Id: [...referenceIds] } })) {
          const reference: UserDataItem | null = mapRecord(row);
          if (reference) references.set(guidN(reference.Id), reference);
        }
        const operationFor = (state: VersionUserDataState) => {
          state.data.Key = state.keys.at(-1);
          const changeReferences = [{ id: state.item.Id, item: state.item }];
          for (const id of [state.item.OwnerId, state.item.ParentId]) {
            const related = references.get(guidN(id));
            if (related) { changeReferences.push({ id: related.Id, item: related }); break; }
          }
          const data = { ...state.data };
          operations.push({ ...state, data, event: { Keys: state.keys, UserData: data, SaveReason: 'TogglePlayed',
            UserId: userId, Item: state.item, ChangeReferences: changeReferences } });
        };
        const directIds = new Set(items.map(item => guidN(item.Id)));
        const allowed = folder && await folder.claim(stateItems.map(item => guidN(item.Id)).filter(key => !directIds.has(key)));
        const propagatedIds = new Set<string>();
        for (const item of items) {
          const itemKey = guidN(item.Id);
          const direct = states.get(itemKey);
          if (!direct) continue;
          if (played) {
            direct.data.PlayCount = Math.max(datePlayed == null ? direct.data.PlayCount
              : (direct.data.PlayCount + 1) | 0, 1);
            direct.data.LastPlayedDate = datePlayed == null ? direct.data.LastPlayedDate
              ?? nativeDate(this.clock()) : nativeDate(datePlayed);
            direct.data.Played = true;
            direct.data.PlaybackPositionTicks = 0n;
          } else resetPlayed(direct.data);
          operationFor(direct);
          for (const version of families.get(itemKey) ?? [item]) {
            const versionKey = guidN(version.Id);
            if (directIds.has(versionKey) || propagatedIds.has(versionKey) || allowed && !allowed.has(versionKey)) continue;
            const alternate = states.get(versionKey);
            if (!alternate) continue;
            propagatedIds.add(versionKey);
            if (played) { alternate.data.Played = true; alternate.data.PlaybackPositionTicks = 0n; }
            else resetPlayed(alternate.data);
            operationFor(alternate);
          }
        }
      });
      // BaseItem.MarkPlayed/MarkUnplayed and Video propagation invoke
      // UserDataManager.SaveUserData separately. Preserve that committed
      // prefix: a later alternate or folder child failure cannot roll back
      // earlier rows, and prevents subsequent saves.
      await this.#savePlayedVersions(userId, operations, committedEvents, isCurrentViewer);
    };
    try {
      if (folder) await save();
      else await this.store.serializeWrites(save);
    } catch (error) { failure = error; }
    for (const event of committedEvents) {
      if (folder) folder.emit(event);
      else this.emit('UserDataSaved', event);
    }
    if (failure) throw failure;
  }
  async versions(item: UserDataItem) {
    return this.store.run((db) => itemVersions(db, item));
  }
  async propagatePlayed(userId: string, item: UserDataItem, played: boolean, isCurrentViewer?: ViewerCheck) {
    userId = nativeGuid(userId);
    const committedEvents: UserDataSavedEvent[] = [];
    let failure: unknown;
    try {
      await this.store.serializeWrites(async () => {
        const operations: VersionUserDataOperation[] = [];
        await this.store.run(async db => {
        const versions = (await itemVersions(db, item)).filter(version => !sameGuid(version.Id, item.Id));
        if (!versions.length) return;
        const keyMap = await postgresUserDataKeyMap(db, versions);
        const existing = await loadPostgresUserDataRows(db, userId, versions.map(version => version.Id));
        const referenceIds = new Set<string>();
        for (const version of versions) for (const value of [version.OwnerId, version.ParentId]) {
          if (value != null && !sameGuid(value, emptyGuid)) referenceIds.add(nativeGuid(value));
        }
        const references = new Map<string, UserDataItem>();
        if (referenceIds.size) for (const row of await db.rows('BaseItems', {
          whereIn: { Id: [...referenceIds] },
        })) {
          const reference: UserDataItem | null = mapRecord(row);
          if (reference) references.set(guidN(reference.Id), reference);
        }
        for (const version of versions) {
          const keys = requiredKeys(keyMap, version);
          const rows = existing.filter(row => sameGuid(row.ItemId, version.Id));
          const data = await readUserDataRows(db, version, rows, keys);
          if (played) { data.Played = true; data.PlaybackPositionTicks = 0n; }
          else resetPlayed(data);
          const changeReferences = [{ id: version.Id, item: version }];
          for (const id of [version.OwnerId, version.ParentId]) {
            const related = references.get(guidN(id));
            if (related) { changeReferences.push({ id: related.Id, item: related }); break; }
          }
          const savedData = { ...data };
          operations.push({ item: version, keys, rows, data: savedData,
            event: { Keys: keys, UserData: savedData, SaveReason: 'TogglePlayed', UserId: userId,
              Item: version, ChangeReferences: changeReferences } });
        }
        });
        await this.#savePlayedVersions(userId, operations, committedEvents, isCurrentViewer);
      });
    } catch (error) { failure = error; }
    for (const event of committedEvents) this.emit('UserDataSaved', event);
    if (failure) throw failure;
  }
  async userExists(userId: string): Promise<boolean> {
    const id = nativeGuid(userId);
    return (await this.store.run(db => db.rows('Users', { where: { Id: id }, limit: 1 }))).length > 0;
  }
  async playback(user: UserDataUser, item: UserDataItem, phase: PlaybackPhase, info: PlaybackUserDataInfo,
    isCurrentViewer: () => boolean = () => true) {
    let completed = false;
    if (phase === 'stop' && info.Failed) return false;
    const overrides = phase !== 'start' && info.PositionTicks != null && isVideo(item)
      ? await this.options.resumeOptions?.(item) : undefined;
    const data = await this.mutate(user.Id, item, async (data) => {
      // The write queue can outlive an additional viewer's membership.
      if (!isCurrentViewer()) return false;
      if (phase === 'start') {
        data.PlayCount = (data.PlayCount + 1) | 0;
        if (!data.Played || !supportsResume(item)) data.LastPlayedDate = nativeDate(this.clock());
        if (supportsPlayed(item) && !supportsResume(item)) data.Played = true;
        return;
      }
      if (info.PositionTicks != null) {
        completed = updatePlayState(item, data, info.PositionTicks, overrides ? { ...this.configuration, ...overrides } : this.configuration);
        if (completed || data.PlaybackPositionTicks > 0n) data.LastPlayedDate = nativeDate(this.clock());
      } else if (phase === 'stop') {
        data.PlayCount = (data.PlayCount + 1) | 0;
        data.Played = supportsPlayed(item);
        data.PlaybackPositionTicks = 0n;
        data.LastPlayedDate = nativeDate(this.clock());
        completed = true;
      }
      if (phase === 'progress') {
        let changed = info.PositionTicks != null;
        for (const [remember, field] of [['RememberAudioSelections', 'AudioStreamIndex'], ['RememberSubtitleSelections', 'SubtitleStreamIndex']] as const) {
          if (user[remember] ?? user.Configuration?.[remember]) { if (info[field] != null && data[field] !== info[field]) { data[field] = info[field]; changed = true; } }
          else if (data[field] != null) { data[field] = null; changed = true; }
        }
        if (!changed) return false;
      }
    }, { start: 'PlaybackStart', progress: 'PlaybackProgress', stop: 'PlaybackFinished' }[phase], isCurrentViewer);
    if (!isCurrentViewer()) return false;
    if (phase !== 'start' && data?.Played) await this.propagatePlayed(user.Id, item, true, isCurrentViewer);
    if (phase === 'progress' && (
      !(user.RememberAudioSelections ?? user.Configuration?.RememberAudioSelections) && info.AudioStreamIndex != null
      || !(user.RememberSubtitleSelections ?? user.Configuration?.RememberSubtitleSelections) && info.SubtitleStreamIndex != null)) {
      // SessionManager resets the pair on this item after publishing progress.
      // The separate account-wide clearTrackSelections action only clears one kind.
      const where = { ItemId: item.Id, UserId: nativeGuid(user.Id) };
      await this.store.serializeWrites(async () => {
        const changed = await this.#viewerTransaction(isCurrentViewer, async db => {
          const rows = await db.rows('UserData', { where });
          if (!isCurrentViewer()) return false;
          if (!rows.some(row => row.AudioStreamIndex != null || row.SubtitleStreamIndex != null)) return false;
          await db.updateWhere('UserData', where, { AudioStreamIndex: null, SubtitleStreamIndex: null });
          return true;
        });
        if (changed) item.UserData = await this.store.run(db => db.rows('UserData', { where: { ItemId: item.Id } }));
      });
    }
    return phase === 'stop' && completed;
  }
}
function resetPlayed(data: UserDataState) { data.PlayCount = 0; data.PlaybackPositionTicks = 0n; data.LastPlayedDate = null; data.Played = false; }
