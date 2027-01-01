import { lowerInvariant } from '../core/identity.js';
import { metadataFieldName } from '../metadata/fields.js';
import { readNativeImageRows, readNativeTrailerRows } from '../database/native-relation-order.js';
import type { NativeImageRow } from '../database/native-relation-order.js';
import type { PostgresDatabase } from '../database/postgres.js';
import unicodeLetterNumberRangeBounds from '../core/resources/unicode-letter-number-ranges.json' with { type: 'json' };
import { removeDiacritics } from '../sessions/user-data.js';
import { clrTrim } from '../metadata/whitespace.js';
import { isLegacyBoxSet } from './boxset-state.js';
import { cachedFolderChildren } from './collection-membership.js';
import { deserializeNativeItemData } from './native-item-data.js';
import { isNativeItemEntity, nativeItemDescriptor, acquireNativeItemLinkOwner } from './native-item-entity.js';
import { imageTypes } from '../metadata/image-paths.js';
import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { loadPostgresScopedUserData } from '../database/postgres-persistence-query.js';
import { failureProperty } from '../core/operation-failure.js';
import type { UserDataRow } from '../sessions/user-data-contracts.js';
import type { NativeItemJsonError } from './native-item-data.js';
import type { NativeItemEntity, NativeItemLinkHandle, NativeLinkSession } from './native-item-entity-contracts.js';
import type { EMPTY_NATIVE_LINKS } from './postgres-linked-children.js';

type ProviderRow = { ItemId: string; ProviderId: string; ProviderValue: string };
export type AncestorRow = { ItemId: string; ParentItemId: string };
type MetadataFieldRow = { ItemId: string; Id: number };
export type LinkedChildRow = { ParentId: string; ChildId: string | null; ChildType: number; SortOrder: number;
  Path: string | null; LibraryItemId: string | null };
interface LibraryReadableTables {
  BaseItemProviders: ProviderRow;
  AncestorIds: AncestorRow;
  BaseItemMetadataFields: MetadataFieldRow;
}
declare module '../database/postgres-contracts.js' {
  interface PostgresRuntimeTables extends LibraryReadableTables {
    LinkedChildren: LinkedChildRow;
  }
}
type LibraryRelation = keyof LibraryReadableTables | 'BaseItemTrailerTypes' | 'BaseItemImageInfos' | 'ItemValuesMap' | 'PeopleBaseItemMap' | 'UserData';
type LibraryRelations = Partial<Record<LibraryRelation, boolean>>;
type ScopedRelations = LibraryRelations & { storedParents: string[]; incomingVersions: boolean };
type LibraryReadDatabase = Pick<PostgresDatabase, 'dialect' | 'schemaName' | 'controlSchema' | 'client' | 'rows' | 'connectionSession' | 'inTransaction'>;
type MappingOptions = {
  skipDeserialization?: boolean;
  onJsonError?: (info: { fullName: unknown; data: unknown; error: NativeItemJsonError }) => void;
  onUnknownType?: (info: { fullName: unknown; itemId: unknown }) => void;
};
type LibraryOptions<Database extends LibraryReadDatabase> = {
  expandPath?: (value: string | null) => string | null | undefined;
  isActiveRecording?(item: NativeItemEntity): boolean;
  userRoot?: object | null;
  programDataPath?: string;
  configuration?: { SkipDeserializationForBasicTypes?: boolean } & Record<string, unknown>;
  logger?: { error?(error: unknown, message: string, data?: unknown): void; warn?(message: string): void };
  linkedChildren?: {
    load(database: Database, id: string): Promise<NativeItemLinkHandle | typeof EMPTY_NATIVE_LINKS>;
    flushReleases(options?: { session?: NativeLinkSession | null }): Promise<void>;
  };
};
export type LibraryScope = { baseRows?: readonly object[]; includeFolderLinks?: boolean; deliveryItem?: string;
  includeLinkGraph?: boolean; includeUserData?: boolean; userId?: string | null; signal?: AbortSignal };
export interface LibraryState<Database extends LibraryReadDatabase = LibraryReadDatabase> {
  items: NativeItemEntity[];
  byId: Map<string, NativeItemEntity>;
  parents: AncestorRow[];
  links: LinkedChildRow[];
  hasStoredLinks: Map<string, boolean>;
  db: Database;
  transientUserRoot?: NativeItemEntity | null;
  userRootId?: unknown;
  relationPresence: LibraryRelations;
  repositoryUserDataRows: UserDataRow[];
  loadAllRepositoryUserData(): Promise<UserDataRow[]>;
  adoptItem<Item extends NativeItemEntity>(item: Item): Item;
  dispose(options?: { session?: NativeLinkSession | null }): Promise<void>;
  dtoRelations: { imageRowsByItem: Map<string, NativeImageRow[]>; metadataFieldRowsByItem: Map<string, MetadataFieldRow[]> };
  ancestors(item: NativeItemEntity): NativeItemEntity[];
  children(parent: NativeItemEntity): readonly NativeItemEntity[];
  descendants(parent: NativeItemEntity): NativeItemEntity[];
}

export const EMPTY_ID = '00000000-0000-0000-0000-000000000000';
export const VIDEO_TYPES = new Set(['Movie', 'Video', 'Episode', 'MusicVideo', 'Trailer']);
export const NAME_TYPES = new Set(['Person', 'Genre', 'MusicGenre', 'MusicArtist', 'Studio']);
export const MIN_DATE = '0001-01-01T00:00:00.0000000Z';

export function libraryError(status: number, message: string) { return Object.assign(new Error(message), { status, statusCode: status }); }
export function unsupported(message: string): never { throw libraryError(501, message); }
export function guid(value: unknown) {
  const text = String(value ?? '').replace(/^\{(.*)\}$/, '$1').replaceAll('-', '');
  if (!/^[0-9a-f]{32}$/i.test(text)) throw libraryError(400, `Invalid GUID: ${value}`);
  return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`.toLowerCase();
}
export const idKey = (value: unknown) => value == null ? '' : String(value).replaceAll('-', '').toLowerCase();
export const dtoId = (value: unknown) => idKey(value ?? EMPTY_ID);
export const sameId = (a: unknown, b: unknown) => idKey(a) === idKey(b);
export function nonemptyId(value: string | null | undefined): boolean | '' | null | undefined;
export function nonemptyId(value: unknown): unknown;
export function nonemptyId(value: unknown): unknown { return value && !sameId(value, EMPTY_ID); }

// Repository scopes are stored search values, not live CLR entity properties.
// Raw database records and branded entities have separate representations.
export const repositoryTopParentId = (item: unknown) => isNativeItemEntity(item) ? item.NativeTopParentId : failureProperty(item, 'TopParentId');
export const repositoryCleanName = (item: unknown) => isNativeItemEntity(item) ? item.NativeCleanName : failureProperty(item, 'CleanName');
// SQL reads nullable stored columns, not mapper defaults or virtual getters.
// This immutable frame remains distinct from the entity through branded clones.
export function repositoryValue(item: unknown, key: string): unknown {
  if (!isNativeItemEntity(item) || !Object.hasOwn(item, 'NativeRepositoryColumns')) return failureProperty(item, key);
  const columns = item.NativeRepositoryColumns;
  if (!columns) throw new TypeError('An item repository frame is required.');
  return columns[key];
}
export const repositoryIdPresent = (item: unknown, key: string) => repositoryValue(item, key) != null;
const extraTypeNames = Object.freeze(['Unknown', 'Clip', 'Trailer', 'BehindTheScenes', 'DeletedScene', 'Interview',
  'Scene', 'Sample', 'ThemeSong', 'ThemeVideo', 'Featurette', 'Short']);
export const extraTypeCode = (value: unknown) => value == null || typeof value === 'number' ? value
  : typeof value === 'string' ? extraTypeNames.indexOf(value) : -1;

function isLetterOrNumber(character: string) {
  // The native regular expression classifies UTF-16 characters. A surrogate
  // pair therefore becomes a separator even when its scalar is a letter.
  const codePoint = character.charCodeAt(0);
  let low = 0, high = unicodeLetterNumberRangeBounds.length / 2 - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const start = unicodeLetterNumberRangeBounds[middle * 2];
    const end = unicodeLetterNumberRangeBounds[middle * 2 + 1];
    if (codePoint < start) high = middle - 1;
    else if (codePoint >= end) low = middle + 1;
    else return true;
  }
  return false;
}

export function cleanValue(value: string): string;
export function cleanValue(value: unknown): string | null | undefined;
export function cleanValue(value: unknown) {
  if (value == null) return value;
  if (typeof value !== 'string') throw new TypeError('Expected native text.');
  if (!clrTrim(value)) return value;
  let result = '', pendingSeparator = false;
  for (const character of lowerInvariant(removeDiacritics(value))) {
    if (isLetterOrNumber(character)) {
      if (pendingSeparator && result) result += ' ';
      result += character;
      pendingSeparator = false;
    } else pendingSeparator = true;
  }
  return result;
}

/** BaseItem.IsVisibleViaTags drops CLR whitespace before normalizing the user's preferences. */
export function parentalTagKeys(preferences?: readonly string[] | null): string[] {
  return (preferences ?? []).filter(tag => tag != null && clrTrim(tag)).map(tag => cleanValue(tag));
}

export function dateText(value: string): string;
export function dateText(value: unknown): string | undefined;
export function dateText(value: unknown) {
  if (value == null) return undefined;
  const match = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d{1,7}))?(?:Z|\+00:00)?$/.exec(String(value));
  if (!match) throw libraryError(500, 'Invalid stored native date.');
  return `${match[1]}T${match[2]}.${(match[3] ?? '').padEnd(7, '0')}Z`;
}

export function dateTicks(value: unknown) {
  const text = dateText(value ?? MIN_DATE);
  if (text === undefined) throw libraryError(500, 'Invalid stored native date.');
  const fraction = BigInt(text.slice(20, 27));
  return BigInt(Date.parse(`${text.slice(0, 19)}Z`)) * 10000n + 621355968000000000n + fraction;
}
function storedText(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') throw libraryError(500, 'Invalid stored native text.');
  return value;
}

export function mapRecord(record: object, { skipDeserialization = false, onJsonError, onUnknownType }: MappingOptions = {}) {
  if (!record || typeof record !== 'object') throw new TypeError('Expected a native repository row.');
  const row: Readonly<Record<string, unknown>> = Object(record);
  const item = deserializeNativeItemData(row.Type, row.Data, { skip: skipDeserialization, onJsonError,
    onUnknownType: event => onUnknownType?.({ ...event, itemId: row.Id }) });
  if (!item) return null;
  Object.defineProperty(item, 'NativeRepositoryColumns', {
    value: Object.freeze({ ...record }), enumerable: false, configurable: true,
  });
  const descriptor = nativeItemDescriptor(row.Type);
  // BaseItemMapper maps declared scalar properties, never arbitrary database
  // columns onto a live entity. Search flags remain separate from getters.
  for (const key of ['Id', 'Path', 'EndDate', 'CommunityRating', 'CustomRating', 'IndexNumber', 'IsLocked', 'Name',
    'OfficialRating', 'Overview', 'ParentIndexNumber', 'PremiereDate', 'ProductionYear', 'SortName', 'ForcedSortName',
    'RunTimeTicks', 'PreferredMetadataLanguage', 'PreferredMetadataCountryCode', 'IsInMixedFolder',
    'InheritedParentalRatingValue', 'InheritedParentalRatingSubValue', 'CriticRating', 'PresentationUniqueKey',
    'OriginalTitle', 'OriginalLanguage', 'Album', 'LUFS', 'NormalizationGain', 'IsVirtualItem', 'ExternalSeriesId',
    'Tagline', 'TotalBitrate', 'ExternalId', 'Size']) if (Object.hasOwn(row, key)) item[key] = row[key];
  for (const key of ['ParentId', 'ChannelId', 'OwnerId']) item[key] = row[key] ?? EMPTY_ID;
  for (const key of ['DateCreated', 'DateModified', 'DateLastRefreshed', 'DateLastSaved']) item[key] = row[key] == null ? MIN_DATE : dateText(row[key]);
  for (const key of ['Width', 'Height']) item[key] = row[key] ?? 0;
  const audio = ['Mono', 'Stereo', 'Dolby', 'DolbyDigital', 'Thx', 'Atmos'];
  if (row.ExtraType != null) item.ExtraType = typeof row.ExtraType === 'number' ? extraTypeNames[row.ExtraType] ?? row.ExtraType : row.ExtraType;
  if (row.Audio != null) item.Audio = typeof row.Audio === 'number' ? audio[row.Audio] ?? row.Audio : row.Audio;
  if (descriptor.family === 'video') {
    const primaryVersionId = row.PrimaryVersionId;
    if (primaryVersionId != null && typeof primaryVersionId !== 'string') {
      throw new TypeError('A native primary version ID must be a string.');
    }
    item.PrimaryVersionId = primaryVersionId ?? null;
  }
  if (['LiveTvProgram', 'LiveTvChannel'].includes(descriptor.type)) {
    // BaseItemMapper overwrites IHasProgramAttributes from stored columns,
    // including when serialized Data contains different flag values.
    for (const key of ['IsMovie', 'IsSeries', 'EpisodeTitle', 'IsRepeat']) item[key] = row[key];
    if (descriptor.type === 'LiveTvProgram') {
      item.StartDate = row.StartDate == null ? MIN_DATE : dateText(row.StartDate);
      item.ShowId = row.ShowId ?? null;
    } else item.ServiceName = row.ExternalServiceId ?? null;
  }
  if (descriptor.hasSeries) {
    item.SeriesId = storedText(row.SeriesId) ?? EMPTY_ID;
    item.SeriesName = storedText(row.SeriesName);
    item.SeriesPresentationUniqueKey = row.SeriesPresentationUniqueKey ?? null;
  }
  if (descriptor.type === 'Episode') { item.SeasonId = storedText(row.SeasonId) ?? EMPTY_ID; item.SeasonName = storedText(row.SeasonName); }
  if (descriptor.family === 'folder') item.DateLastMediaAdded = row.DateLastMediaAdded == null ? MIN_DATE : dateText(row.DateLastMediaAdded);
  // Several native repository filters intentionally operate on the serialized
  // JSON text with ordinal substring searches. Keep that exact text without
  // making it part of DTO/object enumeration.
  Object.defineProperty(item, 'NativeData', {
    value: typeof row.Data === 'string' ? row.Data : row.Data == null ? null : JSON.stringify(row.Data),
    enumerable: false, writable: true, configurable: true,
  });
  // SQL search filters the nullable stored MediaType; DTOs use the entity's
  // type-specific getter below. Keep both values available to their callers.
  Object.defineProperty(item, 'NativeMediaType', { value: row.MediaType, enumerable: false, writable: true, configurable: true });
  Object.defineProperty(item, 'NativeTopParentId', { value: row.TopParentId, enumerable: false, writable: true, configurable: true });
  Object.defineProperty(item, 'NativeCleanName', { value: row.CleanName, enumerable: false, writable: true, configurable: true });
  // BaseItemMapper treats a null/empty/whitespace-only Genres column as an
  // empty array, but otherwise uses Split('|') without RemoveEmptyEntries.
  // Empty segments are therefore observable for nonblank persisted values.
  item.Genres = typeof row.Genres === 'string' && clrTrim(row.Genres) ? row.Genres.split('|') : [];
  item.Tags = typeof row.Tags === 'string' && clrTrim(row.Tags) ? row.Tags.split('|') : [];
  item.ProductionLocations = typeof row.ProductionLocations === 'string' ? row.ProductionLocations.split('|').filter(part => part !== '') : [];
  if (descriptor.hasArtist) item.Artists = typeof row.Artists === 'string' ? row.Artists.split('|').filter(part => part !== '') : [];
  if (descriptor.hasAlbumArtist) item.AlbumArtists = typeof row.AlbumArtists === 'string' ? row.AlbumArtists.split('|').filter(part => part !== '') : [];
  // BaseItemMapper.Split('|') retains Studio empty segments for in-memory
  // StudioIds filtering; AttachStudios drops them only when building DTOs.
  item.Studios = typeof row.Studios === 'string' ? row.Studios.split('|') : [];
  return item;
}

function physicalFolderIds(item: NativeItemEntity): readonly unknown[] {
  const ids = item.PhysicalFolderIds ?? [];
  if (!Array.isArray(ids)) throw new TypeError('Native physical folder IDs must be an array.');
  return ids;
}
export function repositorySortKey(value: unknown): Buffer {
  if (typeof value !== 'string' && !(value instanceof Uint8Array)) throw new TypeError('Expected an item repository sort key.');
  return Buffer.from(value);
}
export async function loadLibrary<Database extends LibraryReadDatabase>(db: Database,
  { expandPath = value => value, userRoot, programDataPath, configuration = {}, logger = {}, linkedChildren, isActiveRecording }: LibraryOptions<Database> = {}, {
  baseRows, deliveryItem,
  includeFolderLinks = false,
  includeLinkGraph = true,
  includeUserData = true,
  userId, signal,
}: LibraryScope = {}): Promise<LibraryState<Database>> {
  signal?.throwIfAborted();
  const mappingOptions: MappingOptions = {
    onJsonError: ({ data, error }) => logger.error?.(error, 'Error deserializing item with JSON', data),
    onUnknownType: ({ fullName, itemId }) => logger.warn?.(`Skipping item ${itemId} with unknown type '${fullName}'. This may indicate a removed plugin or database corruption.`) };
  // BaseItemRepository limits this configuration flag to the two basic root
  // types; it is not the mapper's explicit skip option for arbitrary entities.
  const basicTypes: ReadonlySet<unknown> = new Set(['MediaBrowser.Controller.Channels.Channel', 'MediaBrowser.Controller.Entities.UserRootFolder']);
  const mapItem = (row: object) => mapRecord(row, { ...mappingOptions,
    skipDeserialization: configuration.SkipDeserializationForBasicTypes === true
      && basicTypes.has(failureProperty(row, 'Type')) });
  if (!Array.isArray(baseRows)) throw new TypeError('PostgreSQL library loading requires SQL-scoped baseRows.');
  const persistedRows: readonly object[] = baseRows;
  const items = persistedRows.filter(row => failureProperty(row, 'Type') !== 'PLACEHOLDER').map(mapItem).filter(isNativeItemEntity);
  let transientUserRoot: NativeItemEntity | null | undefined;
  const userRootId = failureProperty(userRoot, 'Id');
  // The configured root is an identity singleton. A stray persisted
  // UserRootFolder with another deterministic ID must not suppress it.
  if (userRoot && !items.some(item => sameId(item.Id, userRootId))) {
    transientUserRoot = mapItem(userRoot);
    if (transientUserRoot) items.push(transientUserRoot);
  }
  for (const item of items) item.Path = expandPath(item.Path) ?? null;
  const byId = new Map(items.map(item => [idKey(item.Id), item]));
  const scopedIds = items.filter(item => !sameId(item.Id, transientUserRoot?.Id)).map(item => item.Id);
  // One scoped observation avoids separate empty relation reads. Nonempty
  // relations still use their complete typed readers and native row order.
  // Static HLS and remux requests consume neither artwork nor metadata
  // editing fields. Keep the complete visibility graph, version links and
  // user track choices on every request. Dynamic providers keep full items.
  const delivery = deliveryItem ? byId.get(idKey(deliveryItem)) : undefined;
  const staticMedia = delivery?.SourceType === 'Library' && !delivery.IsFolder &&
    (delivery.MediaType === 'Audio' || delivery.MediaType === 'Video') && !isActiveRecording?.(delivery);
  const relationTables: LibraryRelation[] = ['BaseItemProviders', 'AncestorIds', 'ItemValuesMap', 'PeopleBaseItemMap'];
  if (!staticMedia) relationTables.push('BaseItemMetadataFields', 'BaseItemTrailerTypes', 'BaseItemImageInfos');
  if (includeUserData) relationTables.push('UserData');
  // Every playback fragment gets a fresh scope. Observe links on that same
  // round trip, including incoming versions whose parent is outside the scope.
  // Legacy box sets check normalized parent IDs for every kind of stored link.
  const sql = nativeTextSql(db.schemaName), table = `${q(db.schemaName)}.${q('LinkedChildren')}`;
  const { storedParents, incomingVersions, ...relationPresence }: ScopedRelations = scopedIds.length ? (await db.client.query<ScopedRelations>({
    text: `SELECT ${relationTables.map(name => `EXISTS (SELECT 1 FROM ${q(db.schemaName)}.${q(name)}
      WHERE "ItemId"=ANY($1::bytea[])) AS ${q(name)}`).join(',')},
      ARRAY(SELECT ${sql.guidKey('source.id')} FROM unnest($1::bytea[]) source(id)
        WHERE EXISTS(SELECT 1 FROM ${table} link WHERE ${sql.guidKey('link."ParentId"')}=${sql.guidKey('source.id')})) AS "storedParents",
      ${includeLinkGraph ? `EXISTS(SELECT 1 FROM ${table} link
        WHERE link."ChildId"=ANY($1::bytea[]) AND link."ChildType" IN (2,3))` : 'FALSE'} AS "incomingVersions"`,
    values: [scopedIds.map(nativeTextBytes)], ...(signal && { signal }),
  })).rows[0] : { storedParents: [], incomingVersions: false };
  const parentsWithLinks = new Set(storedParents);
  const hasStoredLinks = new Map<string, boolean>();
  for (const id of scopedIds) {
    const key = idKey(id);
    hasStoredLinks.set(key, parentsWithLinks.has(key));
  }
  const itemScope = { whereIn: { ItemId: scopedIds }, ...(signal && { signal }) };
  const providers = relationPresence.BaseItemProviders ? await db.rows('BaseItemProviders', itemScope) : [];
  for (const row of providers) {
    const item = byId.get(idKey(row.ItemId));
    if (item) Object.defineProperty(item.ProviderIds, row.ProviderId, {
      value: row.ProviderValue, enumerable: true, writable: true, configurable: true
    });
  }
  const parents = relationPresence.AncestorIds ? await db.rows('AncestorIds', itemScope) : [];
  // Folder membership always stays in its SQL relation. The in-memory graph
  // carries only the separate video-version relation consumed by video APIs.
  let links = !includeLinkGraph || !parentsWithLinks.size ? []
    : await db.rows('LinkedChildren', { whereIn: { ParentId: scopedIds, ChildType: [2, 3] }, ...(signal && { signal }) });
  if (incomingVersions) {
    const incoming = await db.rows('LinkedChildren', { whereIn: { ChildId: scopedIds, ChildType: [2, 3] }, ...(signal && { signal }) });
    links = [...new Map([...links, ...incoming].map(row => [`${idKey(row.ParentId)}\0${row.SortOrder}`, row])).values()];
  }
  // A DomainStore operation owns one checked-out PostgreSQL session.  Keep the
  // dependent relation reads ordered on that session so transaction snapshots
  // and cancellation boundaries remain deterministic.
  const lockedFields = relationPresence.BaseItemMetadataFields ? await db.rows('BaseItemMetadataFields', itemScope) : [];
  const trailerTypes = relationPresence.BaseItemTrailerTypes ? await readNativeTrailerRows(db, scopedIds, signal) : [];
  const userData = relationPresence.UserData ? await loadPostgresScopedUserData(db, scopedIds, userId, signal) : [];
  const images = relationPresence.BaseItemImageInfos ? await readNativeImageRows(db, scopedIds, signal) : [];
  const rowsByItem = <Row extends { ItemId: string }>(rows: readonly Row[]) => {
    const grouped = new Map<string, Row[]>(items.map(item => [idKey(item.Id), []]));
    for (const row of rows) {
      const key = idKey(row.ItemId);
      const current = grouped.get(key);
      if (current) current.push(row);
      else grouped.set(key, [row]);
    }
    return grouped;
  };
  const metadataFieldRowsByItem = rowsByItem(lockedFields);
  const imageRowsByItem = rowsByItem(images);
  const trailerRowsByItem = rowsByItem(trailerTypes);
  const userDataRowsByItem = rowsByItem(userData);
  const trailerNames = [null, 'ComingSoonToTheaters', 'ComingSoonToDvd', 'ComingSoonToStreaming', 'Archive', 'LocalTrailer'];
  const linkOwners = items.map(acquireNativeItemLinkOwner);
  try {
  for (const item of items) {
    const itemKey = idKey(item.Id);
    item.LockedFields = (metadataFieldRowsByItem.get(itemKey) ?? []).map(row => metadataFieldName(row.Id));
    item.UserData = userDataRowsByItem.get(itemKey);
    item.ImageInfos = (imageRowsByItem.get(itemKey) ?? []).map(row => ({ Path: expandPath(row.Path),
      Type: imageTypes[row.ImageType] ?? row.ImageType, DateModified: row.DateModified == null ? MIN_DATE : dateText(row.DateModified),
      Width: row.Width, Height: row.Height, BlurHash: row.Blurhash == null ? null : Buffer.from(row.Blurhash).toString('utf8') }));
    if (item.Type === 'Trailer') item.TrailerTypes = (trailerRowsByItem.get(itemKey) ?? []).map(row => trailerNames[row.Id] ?? row.Id);
    const itemLinks = links.filter(row => sameId(row.ParentId, item.Id)).sort((left, right) => left.SortOrder - right.SortOrder)
      .map(row => ({ ItemId: row.ChildId, Type: Number(row.ChildType) }));
    const descriptor = nativeItemDescriptor(item.NativeType);
    if (descriptor.family === 'folder' && includeFolderLinks) {
      if (!linkedChildren) throw new TypeError('Cold Folder hydration requires the runtime SQL link repository.');
      item.LinkedChildren = await linkedChildren.load(db, item.Id);
    }
    if (descriptor.family === 'video') item.LinkedAlternateVersions = itemLinks.filter(row => row.Type === 3);
  }
  let disposed = false;
  const state: LibraryState<Database> = { items, byId, parents, links, hasStoredLinks, db, transientUserRoot, userRootId,
    relationPresence, repositoryUserDataRows: userData,
    loadAllRepositoryUserData: () => loadPostgresScopedUserData(db, scopedIds),
    adoptItem(item) {
      if (disposed) throw new Error('The library state has been disposed.');
      linkOwners.push(acquireNativeItemLinkOwner(item));
      return item;
    },
    async dispose({ session } = {}) {
      if (disposed) return; disposed = true;
      for (const owner of linkOwners) owner.release();
      await linkedChildren?.flushReleases({ session });
    },
    dtoRelations: { imageRowsByItem, metadataFieldRowsByItem },
    ancestors,
    children,
    descendants,
  };
  function ancestors(item: NativeItemEntity): NativeItemEntity[] {
    const found = new Map<string, NativeItemEntity>();
    const add = (id: unknown) => { const parent = byId.get(idKey(id)); if (parent && !sameId(parent.Id, item.Id)) found.set(idKey(id), parent); };
    for (const row of parents) if (sameId(row.ItemId, item.Id)) add(row.ParentItemId);
    let current: NativeItemEntity | undefined = item;
    const visited = new Set([idKey(item.Id)]);
    while (current && nonemptyId(current.ParentId) && !visited.has(idKey(current.ParentId))) {
      visited.add(idKey(current.ParentId));
      add(current.ParentId); current = byId.get(idKey(current.ParentId)); if (!current) break;
    }
    if (nonemptyId(item.NativeTopParentId)) add(item.NativeTopParentId);
    for (const library of items.filter(entry => entry.Type === 'CollectionFolder')) {
      if (physicalFolderIds(library).some(id => sameId(id, item.Id) || sameId(id, repositoryTopParentId(item)) || found.has(idKey(id)))) add(library.Id);
    }
    return [...found.values()];
  }
  function children(parent: NativeItemEntity): readonly NativeItemEntity[] {
    if (parent.Type === 'UserRootFolder') return cachedFolderChildren(parent, state);
    // CollectionFolder.GetActualChildren concatenates each physical Folder's
    // cached children in PhysicalFolderIds order, without a global re-sort.
    if (parent.Type === 'CollectionFolder') return physicalFolderIds(parent)
      .map(id => byId.get(idKey(id))).filter((item): item is NativeItemEntity => item?.IsFolder === true)
      .flatMap(folder => state.children(folder));
    if (parent.Type === 'Playlist') throw new TypeError('Playlist children require the bounded SQL member selection.');
    if (parent.Type === 'BoxSet'
      && !isLegacyBoxSet(parent, hasStoredLinks.get(idKey(parent.Id))===true, programDataPath)) return [];
    const children = items.filter(item => sameId(repositoryValue(item, 'ParentId'), parent.Id));
    // Folder.GetCachedChildren loads its children through a repository query
    // with no explicit OrderBy, so the stored SortName orders the cached array.
    return children.sort((left, right) => {
      const a = repositoryValue(left, 'SortName'), b = repositoryValue(right, 'SortName');
      if (a == null) return b == null ? 0 : -1;
      if (b == null) return 1;
      return Buffer.compare(repositorySortKey(a), repositorySortKey(b));
    });
  }
  function descendants(parent: NativeItemEntity): NativeItemEntity[] {
    const result = new Map<string, NativeItemEntity>();
    const visit = (node: NativeItemEntity, seen = new Set<string>()) => {
      if (seen.has(idKey(node.Id))) return;
      seen.add(idKey(node.Id));
      for (const child of state.children(node)) { result.set(idKey(child.Id), child); if (child.IsFolder) visit(child, seen); }
    };
    visit(parent);
    for (const item of items) if (parents.some(row => sameId(row.ItemId, item.Id) && sameId(row.ParentItemId, parent.Id))) result.set(idKey(item.Id), item);
    return [...result.values()];
  }
  return state;
  } catch(error) { for(const owner of linkOwners)owner.release(); await linkedChildren?.flushReleases({session:db}); throw error; }
}
