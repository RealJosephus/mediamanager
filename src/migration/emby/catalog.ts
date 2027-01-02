import { catalogMap, type CatalogStore } from './catalog-store.js';
import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite';
import { failureProperty } from '../../core/operation-failure.js';
import { linkedFieldName } from '../../metadata/fields.js';
import { nativeGuid } from '../../users/native.js';
import { searchHistoryClient, searchHistoryKey } from '../../sessions/search-history.js';
import { commonLibraryOptions, libraryLocations } from './libraries.js';
import { readMarkers } from './chapter-markers.js';
import type { ExchangeChapter, ExchangeReport, ExchangeRow, ExchangeRows, ExchangeStream, ItemRecord,
  NamedRelation, NativeRow } from './exchange-contracts.js';
import {
  itemTypes,
  scalarFields,
  dateFields,
  stateFields,
  portableValue,
  fromBlob,
  providers,
  imageEntries,
  locks,
  images,
  statement,
  keyFor,
  timeToSeconds,
  toImageTicks,
} from './format.js';
import type { ParsedImage } from './format.js';

type CatalogDatabase = Pick<DatabaseSync, 'prepare' | 'exec'>;
type NativeCell = SQLOutputValue;
export const valueTypes: Readonly<Record<NamedRelation, number>> = { Artists: 0, AlbumArtists: 1, Genres: 2, Studios: 3, Tags: 4 };
const linkTypes = new Map<number, NamedRelation>();
for (const name of ['Artists', 'AlbumArtists', 'Genres', 'Studios', 'Tags'] as const) {
  linkTypes.set(valueTypes[name], name);
}
export const personTypes = [
  'Actor',
  'Director',
  'Writer',
  'Producer',
  'GuestStar',
  'Composer',
  'Conductor',
  'Lyricist',
];
export function nextCreditOrder(retainedOrders: readonly NativeCell[]) {
  const occupied = new Set(retainedOrders.filter(value => value != null).map(Number));
  let order = 0;
  return () => {
    while (occupied.has(order)) order++;
    return order++;
  };
}
export const streamFields = [
  'StreamIndex',
  'StreamType',
  'Codec',
  'Language',
  'ChannelLayout',
  'Profile',
  'AspectRatio',
  'Path',
  'IsInterlaced',
  'BitRate',
  'Channels',
  'SampleRate',
  'IsDefault',
  'IsForced',
  'IsExternal',
  'Height',
  'Width',
  'AverageFrameRate',
  'RealFrameRate',
  'Level',
  'PixelFormat',
  'BitDepth',
  'IsAnamorphic',
  'RefFrames',
  'CodecTag',
  'Comment',
  'Title',
  'TimeBase',
  'ColorPrimaries',
  'ColorSpace',
  'ColorTransfer',
  'IsHearingImpaired',
];
const chapterFields = ['ChapterIndex', 'StartPositionTicks', 'Name', 'ImagePath'];
export const numeric = (name: string, value: NativeCell | undefined) => portableValue(name, value);
export function fields(row: NativeRow, names: readonly string[], result: ExchangeRow = {}, peer?: ExchangeRow) {
  let columns: Map<string, string> | undefined;
  for (const name of names) {
    let column: string | undefined = name;
    if (!Object.hasOwn(row, name)) {
      columns ??= new Map(Object.keys(row).map(key => [key.toLowerCase(), key]));
      column = columns.get(name.toLowerCase());
      if (column === undefined && name === 'IsHearingImpaired') continue;
    }
    const value = numeric(name, row[column ?? 'undefined']);
    result[name] = typeof value === 'string' && peer?.[name] === value ? peer[name] : value;
  }
  return result;
}
function nativeText(value: NativeCell | undefined): string | null | undefined {
  if (value == null || typeof value === 'string') return value;
  throw new TypeError('Expected native SQLite text');
}
function integerField(value: unknown): number {
  if (typeof value !== 'number') throw new TypeError('Expected a projected native integer field');
  return value;
}
function trackIndex(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647 ? value : null;
}

export function jellyfinPlaybackState(row: NativeRow): ExchangeRow {
  return { ...fields(row, stateFields), LastPlayedDate: timeToSeconds(nativeText(row.LastPlayedDate)) };
}
export function schemaColumns(db: CatalogDatabase, table: string, schema = 'main') {
  return new Set(
    db
      .prepare(`PRAGMA ${schema}.table_info("${table}")`)
      .all()
      .map(({ name }) => {
        if (typeof name !== 'string') throw new TypeError('Expected a native SQLite column name');
        return name;
      }),
  );
}
// The stopped 4.9 and 4.11 catalogs store the display sort title in
// SortName, alongside independent disc/track sort indexes. Other layouts
// can have a separate override or just an opaque ordering key.
export function embyTitleColumn(columns: ReadonlySet<string>) {
  const names = new Map([...columns].map(name => [name.toLowerCase(), name]));
  return names.get('forcedsortname') ?? (names.has('sortindexnumber') && names.has('sortparentindexnumber')
    ? names.get('sortname') : undefined);
}
function guid(value: unknown) {
  return value ? nativeGuid(value) : null;
}
function optionalGuid(value: unknown) {
  if (!value) return null;
  try { return nativeGuid(value); }
  catch { return null; }
}
const scan = (db: CatalogDatabase, sql: string): Iterable<NativeRow> => statement(db, sql).iterate();
const relations = ['Providers', 'LockedFields', 'Images', 'Members', 'People', 'Chapters',
  'Streams', 'Artists', 'AlbumArtists', 'Genres', 'Studios', 'Tags'];
const itemShapes = new Map<ItemRecord['type'], Record<string, null>>();
function baseItem(row: NativeRow, type: ItemRecord['type'], peer: ExchangeRow | undefined, titleColumn = 'ForcedSortName'): ItemRecord {
  // Build each native shape once. Adding all date and relation properties
  // separately to every spread object creates a large property table per item.
  let shape = itemShapes.get(type);
  if (!shape) {
    const names = ['type', ...scalarFields, 'ParentId', 'SeriesId', ...relations.slice(0, 6),
      'IntroSkip', 'CreditsSkip', ...relations.slice(6), 'Container'];
    if (type === itemTypes[8]) names.push('IndexNumberEnd');
    if (type === itemTypes[4]) names.push('CollectionType', 'PhysicalFolders', 'Locations', 'Options');
    names.push(...dateFields, 'Album');
    shape = Object.fromEntries(names.map(name => [name, null]));
    itemShapes.set(type, shape);
  }
  const item: ItemRecord = { ...shape, type, Providers: [], LockedFields: [], Images: [], Members: [], People: [], Chapters: [],
    Streams: [], Artists: [], AlbumArtists: [], Genres: [], Studios: [], Tags: [] };
  fields(row, scalarFields, item, peer);
  // Jellyfin also creates views with an empty override. Like NULL this
  // selects automatic sorting. Preserve the exact spelling of real titles.
  const manual = nativeText(row[titleColumn]);
  // In the single-column layout the ordinary title is also the default
  // sort title. Pinning it as an override would break subsequent renames.
  if (manual && (titleColumn !== 'SortName' || manual !== item.Name)) item.ForcedSortName = manual;
  return item;
}
function register<K, V>(map: Map<K, V>, key: K, value: V) {
  if (map.has(key)) throw new Error('Duplicate mapped identity: ' + key);
  map.set(key, value);
}
function rememberStoredId(spellings: Map<string | null, NativeCell>, id: string | null, stored: NativeCell, canonicalRow: StatementSync) {
  if (id === stored) return;
  if (canonicalRow.get(id)) throw new Error('Duplicate mapped identity: ' + id);
  register(spellings, id, stored);
}
function readChildren(db: CatalogDatabase, sql: string, values: Map<NativeCell, ItemRecord>,
  append: (owner: ItemRecord, row: NativeRow) => void) {
  let id: NativeCell | undefined, owner: ItemRecord | undefined;
  for (const row of scan(db, sql)) {
    if (row.ItemId !== id) {
      if (id !== undefined && owner) values.set(id, owner);
      id = row.ItemId;
      owner = values.get(id);
    }
    if (owner) append(owner, row);
  }
  if (id !== undefined && owner) values.set(id, owner);
}
function jsonUser(value: NativeCell) {
  const user: unknown = JSON.parse(String(value));
  const Name = failureProperty(user, 'Name');
  if (!user || typeof user !== 'object' || typeof Name !== 'string' || !Name)
    throw new Error('Unknown Emby user serialization');
  return Name;
}

function chapterFieldsFrom(row: NativeRow, imageDateModified: string | null): ExchangeChapter {
  const projected = fields(row, chapterFields);
  return { ...projected, ChapterIndex: trackIndex(projected.ChapterIndex), ImageDateModified: imageDateModified };
}
function streamFieldsFrom(row: NativeRow): ExchangeStream {
  const projected = fields(row, streamFields);
  return { ...projected, StreamIndex: trackIndex(projected.StreamIndex),
    StreamType: projected.StreamType === null ? null : integerField(projected.StreamType) };
}

export function embyCatalog(db: CatalogDatabase, serverId: string, report: ExchangeReport, peerRows?: ExchangeRows, store?: CatalogStore) {
  const items = catalogMap<NativeCell, ItemRecord>(store),
    users = catalogMap<string, NativeRow>(store),
    idMap = catalogMap<NativeCell, string>(store),
    userMap = catalogMap<NativeCell, string>(store),
    rawItems = catalogMap<string, Pick<NativeRow, 'Id' | 'Name' | 'AlbumId' | 'ParentId' | 'SeriesId'>>(store),
    shared = catalogMap<NativeCell, string[]>(store);
  const rows = catalogMap<string, ExchangeRow>(store);
  const cols = schemaColumns(db, 'MediaItems');
  // SQLite resolves identifiers case-insensitively. SELECT * retains the
  // spelling declared by this particular native catalog.
  const titleColumn = embyTitleColumn(cols);
  const required = [
    'Id',
    'guid',
    'type',
    'UserDataKeyId',
    'ProviderIds',
    'Images',
    'LockedFields',
    ...scalarFields,
    ...dateFields,
  ];
  for (const key of required) if (!cols.has(key)) throw new Error('Unsupported Emby MediaItems column: ' + key);
  for (const r of scan(db, 'SELECT * FROM MediaItems ORDER BY Id')) {
    const id = fromBlob(r.guid, serverId + '/item/' + r.Id);
    register(idMap, r.Id, id);
    // Only these keys are needed by the relation pass and the destination writer.
    register(rawItems, id, { Id: r.Id, Name: r.Name, AlbumId: r.AlbumId, ParentId: r.ParentId, SeriesId: r.SeriesId });
    const type = itemTypes[Number(r.type)];
    if (!type) {
      report('origin-only', 'item', id, 'type', String(r.type));
      continue;
    }
    const key = keyFor('item', id);
    const item = baseItem(r, type, peerRows?.get(key), titleColumn);
    item.Container = r.Container ?? null;
    if (Number(r.type) === 8) item.IndexNumberEnd = numeric('IndexNumberEnd', r.IndexNumberEnd);
    if (Number(r.type) === 4)
      Object.assign(item, { CollectionType: null, PhysicalFolders: [], Locations: [], Options: {} });
    for (const field of dateFields) item[field] = r[field] == null ? null : String(r[field]);
    item.Providers = providers(nativeText(r.ProviderIds)).filter(([key, value]) => {
      if (value != null && key) return true;
      report('origin-only', 'item', id, 'ProviderIds', key);
      return false;
    });
    item.LockedFields = (nativeText(r.LockedFields) || '')
      .split('|')
      .filter(Boolean)
      .filter((name) => {
        if (locks.has(name)) return true;
        report('origin-only', 'item', id, 'LockedFields', name);
        return false;
      })
      .sort();
    item.Images = imageEntries(nativeText(r.Images)).filter((image): image is ParsedImage => {
      if (!('raw' in image)) return true;
      report('origin-only', 'item', id, 'Images', 'unrecognized record');
      return false;
    });
    register(items, r.Id, item);
    register(rows, key, {});
    if (r.UserDataKeyId != null) {
      const group = shared.get(r.UserDataKeyId) ?? [];
      group.push(id);
      shared.set(r.UserDataKeyId, group);
    }
  }
  for (const [id, r] of rawItems) {
    if (r.AlbumId == null && r.ParentId == null && r.SeriesId == null) continue;
    const item = items.get(r.Id);
    if (!item) continue;
    const album = idMap.get(r.AlbumId);
    item.Album = r.AlbumId == null || album === undefined ? null : (rawItems.get(album)?.Name ?? null);
    for (const name of ['ParentId', 'SeriesId'] as const) {
      if (r[name] != null && !items.has(r[name]))
        report('origin-only', 'item', id, name, String(r[name]));
      item[name] = items.has(r[name]) ? idMap.get(r[name]) : null;
    }
    items.set(r.Id, item);
  }
  for (const r of scan(db, 'SELECT * FROM accounts.LocalUsersv2 ORDER BY Id')) {
    const id = fromBlob(r.guid, serverId + '/user/' + r.Id),
      username = jsonUser(r.data);
    register(userMap, r.Id, id);
    register(users, id, r);
    register(rows, keyFor('user', id), { Username: username });
  }
  readChildren(
    db,
    'SELECT ListId AS ItemId,ListItemId FROM ListItems ORDER BY ListId,ListItemOrder,ListItemEntryId',
    items,
    (owner, r) => {
      const child = idMap.get(r.ListItemId);
      if (child !== undefined) owner.Members.push(child);
    },
  );
  const links =
    'SELECT l.ItemId,l.Type,l.LinkedId,r.Name FROM ItemLinks2 l JOIN MediaItems r ON r.Id=l.LinkedId WHERE l.Type IS NOT 6 ORDER BY l.ItemId,l.Type,l.LinkOrder,l.LinkedId';
  for (const r of scan(db, links)) {
    if (Number(r.Type) === 8) {
      const folder = items.get(r.ItemId);
      if (folder?.PhysicalFolders && items.has(r.LinkedId)) {
        folder.PhysicalFolders.push(idMap.get(r.LinkedId));
        items.set(r.ItemId, folder);
      }
      continue;
    }
    const field = linkTypes.get(Number(r.Type)), owner = items.get(r.ItemId);
    if (field && owner && r.Name) { owner[field].push(r.Name); items.set(r.ItemId, owner); }
    else if (!field && ![7].includes(Number(r.Type)))
      report('origin-only', 'item', idMap.get(r.ItemId), 'ItemLinks2.Type', String(r.Type));
  }
  for (const { ItemId, LinkedId } of scan(db,
    'SELECT ItemId,LinkedId FROM ItemLinks2 WHERE Type=6 ORDER BY LinkedId,LinkOrder,ItemId')) {
    const box = items.get(LinkedId);
    if (box && items.has(ItemId)) { box.Members.push(idMap.get(ItemId)); items.set(LinkedId, box); }
  }
  for (const r of scan(
    db,
    "SELECT e.ItemId,e.Value FROM ItemExtradata e JOIN ItemExtradataTypes t ON t.ExtradataTypeId=e.ExtradataTypeId WHERE t.Name='LibraryOptions'",
  )) {
    const folder = items.get(r.ItemId);
    if (!folder?.PhysicalFolders) continue;
    const data: unknown = JSON.parse(String(r.Value));
    if (data === null) throw new TypeError('Emby library options are missing');
    const options: Record<string, unknown> = Object(data);
    folder.CollectionType = options.ContentType ?? null;
    const locations: unknown = libraryLocations(options);
    folder.Locations = locations;
    const common: unknown = commonLibraryOptions(options);
    folder.Options = common;
    items.set(r.ItemId, folder);
  }
  readChildren(
    db,
    'SELECT p.*,m.Name FROM ItemPeople2 p JOIN MediaItems m ON m.Id=p.PersonId ORDER BY p.ItemId,p.ListOrder,p.rowid',
    items,
    (owner, r) => {
      const type = r.PersonType == null ? undefined : personTypes[Number(r.PersonType)];
      if (type === undefined) {
        report('origin-only', 'item', idMap.get(r.ItemId), 'People', `${r.Name} (Emby person type ${r.PersonType})`);
        return;
      }
      owner.People.push({ Id: idMap.get(r.PersonId), Name: r.Name, Role: r.Role ?? '', Type: type });
    },
  );
  readChildren(db, 'SELECT * FROM Chapters3 WHERE MarkerType IS NULL OR MarkerType=0 ORDER BY ItemId,ChapterIndex', items, (owner, r) =>
    owner.Chapters.push(chapterFieldsFrom(r, r.ImageDateModified ? String(r.ImageDateModified) : null)),
  );
  readMarkers(db, 'emby', items, id => idMap.get(id), report);
  readChildren(db, 'SELECT * FROM MediaStreams2 ORDER BY ItemId,StreamIndex', items, (owner, r) =>
    owner.Streams.push(streamFieldsFrom(r)),
  );
  for (const [id, item] of items) rows.set(keyFor('item', idMap.get(id)), item);
  items.clear();
  const states = catalogMap<string, NativeRow>(store);
  const hasDateLastSearched = schemaColumns(db, 'UserDatas').has('DateLastSearchedInt');
  for (const r of scan(db, 'SELECT * FROM UserDatas ORDER BY userId,UserDataKeyId')) {
    const ids = shared.get(r.UserDataKeyId),
      user = userMap.get(r.userId);
    if (!user || !ids) {
      report('origin-only', 'play', String(r.UserDataKeyId), 'user/key', 'unlinked');
      continue;
    }
    for (const id of ids) {
      const key = keyFor('play', id, user);
      register(rows, key, {
        ...fields(r, stateFields),
        LastPlayedDate: r.LastPlayedDateInt == null ? null : String(r.LastPlayedDateInt),
      });
      states.set(key, r);
      if (hasDateLastSearched && r.DateLastSearchedInt != null)
        register(rows, keyFor('search', id, user), { [searchHistoryKey]: String(r.DateLastSearchedInt) });
    }
  }
  return { rows, items: rawItems, users, states, idMap, userMap, shared, hasDateLastSearched };
}

// initializeLibraryRoot creates this virtual container on the first start,
// even on a server with no playlists. Emby creates its own navigation.
// Only omit the untouched empty root. Its original row stays in the sealed
// source, and real playlists are exchanged as independent media items.
function emptyPlaylistRoot(db: CatalogDatabase, row: NativeRow) {
  if (row.Type !== 'Emby.Server.Implementations.Playlists.PlaylistsFolder' || row.Name !== 'Playlists' ||
    typeof row.Path !== 'string' || !/^%AppDataPath%[\\/]playlists$/u.test(row.Path) ||
    row.Id !== row.TopParentId || !row.ParentId || !row.IsFolder || row.IsLocked || row.Data != null ||
    row.Overview || row.Tags || row.Genres || row.Studios || row.CustomRating) return false;
  return !!db.prepare(`SELECT 1 FROM BaseItems p WHERE p.Id=$parent AND p.Type=$type
    AND NOT EXISTS (SELECT 1 FROM BaseItems WHERE ParentId=$id)
    AND NOT EXISTS (SELECT 1 FROM LinkedChildren WHERE ParentId=$id OR ChildId=$id)
    AND NOT EXISTS (SELECT 1 FROM UserData WHERE ItemId=$id)
    AND NOT EXISTS (SELECT 1 FROM BaseItemProviders WHERE ItemId=$id)
    AND NOT EXISTS (SELECT 1 FROM BaseItemMetadataFields WHERE ItemId=$id)
    AND NOT EXISTS (SELECT 1 FROM BaseItemImageInfos WHERE ItemId=$id)
    AND NOT EXISTS (SELECT 1 FROM ItemValuesMap WHERE ItemId=$id)`).get({
    $parent: row.ParentId, $type: itemTypes[1], $id: row.Id,
  });
}

export function jellyfinCatalog(db: CatalogDatabase, report: ExchangeReport, peerRows?: ExchangeRows, store?: CatalogStore) {
  const liveViewTitles = new Set<string>();
  const rows = catalogMap<string, ExchangeRow>(store),
    items = catalogMap<NativeCell, ItemRecord>(store),
    storedItemIds = catalogMap<string | null, NativeCell>(store),
    storedPersonIds = catalogMap<string | null, NativeCell>(store),
    users = catalogMap<string | null, NativeRow>(store),
    states = catalogMap<string, NativeRow[]>(store),
    searchRows = catalogMap<string, NativeCell>(store),
    ambiguous = catalogMap<string, Set<string>>(store);
  const canonicalItem = db.prepare('SELECT 1 FROM BaseItems WHERE Id=? COLLATE BINARY');
  for (const r of scan(db, 'SELECT * FROM BaseItems ORDER BY Id')) {
    const id = guid(r.Id);
    rememberStoredId(storedItemIds, id, r.Id, canonicalItem);
    const type = r.Type;
    if ((type !== null && typeof type !== 'string') || !itemTypes.includes(type)) {
      if (emptyPlaylistRoot(db, r)) continue;
      report('origin-only', 'item', id, 'type', r.Type);
      continue;
    }
    const key = keyFor('item', id);
    const item = baseItem(r, type, peerRows?.get(key));
    let data: unknown;
    try {
      data = r.Data ? JSON.parse(String(r.Data)) : {};
    } catch {
      report('origin-only', 'item', id, 'Data', 'invalid native JSON');
    }
    const container = failureProperty(data, 'Container');
    item.Container = typeof container === 'string' ? container : null;
    // LiveTvManager.GetInternalLiveTvFolder uses the localized label for
    // both the name and the sort title of its synthetic global view. Keep the
    // original title in this catalog (including the handoff delta), but mark
    // the precise case where Name already carries its entire spelling.
    if (r.Type === itemTypes[32] && r.IsFolder && !r.IsLocked && !r.ParentId &&
        typeof r.Path === 'string' && /^%MetadataPath%[\\/]views[\\/]livetv$/iu.test(r.Path) &&
        failureProperty(data, 'ViewType') === 'livetv' && !failureProperty(data, 'UserId') &&
        item.ForcedSortName && item.ForcedSortName === item.Name && item.SortName) liveViewTitles.add(key);
    if (r.Type === itemTypes[8]) item.IndexNumberEnd = failureProperty(data, 'IndexNumberEnd') ?? null;
    if (r.Type === itemTypes[4]) {
      const folders = failureProperty(data, 'PhysicalFolderIds') ?? [];
      if (!Array.isArray(folders)) throw new TypeError('Jellyfin physical folder IDs must be an array');
      Object.assign(item, {
        CollectionType: failureProperty(data, 'CollectionType') ?? null,
        PhysicalFolders: [...new Set(folders.map(guid))],
        Locations: failureProperty(data, 'PhysicalLocationsList') ?? [],
        Options: {},
      });
    }
    for (const field of dateFields) item[field] = timeToSeconds(nativeText(r[field]));
    item.ParentId = guid(r.ParentId);
    item.SeriesId = guid(r.SeriesId);
    item.Album = r.Album;
    items.set(r.Id, item);
    register(rows, key, {});
  }
  for (const r of scan(db, 'SELECT * FROM Users ORDER BY Id')) {
    users.set(guid(r.Id), r);
    register(rows, keyFor('user', guid(r.Id)), { Username: r.Username });
  }
  const canonicalPerson = db.prepare('SELECT 1 FROM Peoples WHERE Id=? COLLATE BINARY');
  for (const { Id } of scan(db, 'SELECT Id FROM Peoples WHERE length(Id)<>36 OR Id<>upper(Id) COLLATE BINARY')) {
    let id: string | null;
    try { id = guid(Id); }
    catch (error) {
      if (failureProperty(error, 'status') !== 400) throw error;
      continue; // An unrelated non-GUID credit cannot match an incoming GUID.
    }
    rememberStoredId(storedPersonIds, id, Id, canonicalPerson);
  }
  readChildren(
    db,
    'SELECT * FROM BaseItemProviders ORDER BY ItemId,ProviderId COLLATE BINARY',
    items,
    (owner, r) => {
      const provider = nativeText(r.ProviderId), value = nativeText(r.ProviderValue);
      if (provider === undefined || provider === null || value === undefined) throw new TypeError('Invalid native provider row');
      owner.Providers.push([provider, value]);
    },
  );
  readChildren(
    db,
    'SELECT * FROM BaseItemMetadataFields ORDER BY ItemId,Id',
    items,
    (owner, r) => {
      const field = linkedFieldName(Number(r.Id));
      if (typeof field === 'string') owner.LockedFields.push(field);
      else report('origin-only', 'item', String(r.ItemId), 'LockedFields', String(r.Id));
    },
  );
  for (const [id, item] of items) {
    if (item.LockedFields.length < 2) continue;
    item.LockedFields.sort();
    items.set(id, item);
  }
  readChildren(db, 'SELECT * FROM BaseItemImageInfos ORDER BY rowid', items, (owner, r) => owner.Images.push({
    Path: r.Path,
    DateModified: toImageTicks(nativeText(r.DateModified)),
    ImageType: images[Number(r.ImageType)],
    Width: Number(r.Width),
    Height: Number(r.Height),
  }));
  readChildren(
    db,
    'SELECT ParentId AS ItemId,ChildId FROM LinkedChildren WHERE ChildType=0 ORDER BY ParentId,SortOrder',
    items,
    (owner, r) => owner.Members.push(guid(r.ChildId)),
  );
  const names =
    'SELECT m.ItemId,v.Type,v.Value FROM ItemValuesMap m JOIN ItemValues v ON v.ItemValueId=m.ItemValueId ORDER BY m.rowid';
  for (const r of scan(db, names)) {
    const field = linkTypes.get(Number(r.Type)), owner = items.get(r.ItemId);
    if (field && owner) { owner[field].push(r.Value); items.set(r.ItemId, owner); }
  }
  readChildren(
    db,
    'SELECT p.ItemId,p.PeopleId,p.Role,n.Name,n.PersonType FROM PeopleBaseItemMap p JOIN Peoples n ON n.Id=p.PeopleId ORDER BY p.ItemId,p.ListOrder,p.rowid',
    items,
    (owner, r) => owner.People.push({
      Id: optionalGuid(r.PeopleId),
      Name: r.Name,
      Role: r.Role ?? '',
      Type: r.PersonType == null ? null : String(r.PersonType),
    }),
  );
  readChildren(db, 'SELECT * FROM Chapters ORDER BY ItemId,ChapterIndex', items, (owner, r) =>
    owner.Chapters.push(chapterFieldsFrom(r, timeToSeconds(nativeText(r.ImageDateModified)))),
  );
  readMarkers(db, 'jellyfin', items, guid, report);
  readChildren(db, 'SELECT * FROM MediaStreamInfos ORDER BY ItemId,StreamIndex', items, (owner, r) =>
    owner.Streams.push(streamFieldsFrom(r)),
  );
  for (const [id, item] of items) rows.set(keyFor('item', guid(id)), item);
  for (const r of scan(
    db,
    'SELECT * FROM UserData ORDER BY ItemId,UserId,LastPlayedDate DESC,PlayCount DESC,PlaybackPositionTicks DESC,CustomDataKey',
  )) {
    const key = keyFor('play', guid(r.ItemId), guid(r.UserId));
    const record = jellyfinPlaybackState(r);
    const current = rows.get(key);
    if (!current) {
      rows.set(key, record);
      states.set(key, [r]);
    } else {
      const saved = states.get(key);
      if (!saved) throw new Error('Native playback state has no matching row group');
      saved.push(r);
      states.set(key, saved);
      for (const name of Object.keys(record)) {
        if (current[name] === record[name]) continue;
        const names = ambiguous.get(key) ?? new Set<string>();
        if (!names.has(name))
          report('conflict', 'play', key, name, 'different values across native custom keys');
        names.add(name);
        ambiguous.set(key, names);
      }
    }
  }
  for (const row of statement(db, `SELECT Id,ItemId,UserId,Value FROM CustomItemDisplayPreferences
    WHERE Client=? AND Key=? AND Value IS NOT NULL ORDER BY ItemId,UserId`).iterate(searchHistoryClient, searchHistoryKey)) {
    const user = guid(row.UserId), item = guid(row.ItemId), key = keyFor('search', item, user);
    const owner = users.get(user);
    if (rows.has(keyFor('item', item)) && owner) {
      register(rows, key, { [searchHistoryKey]: row.Value });
      if (row.ItemId !== (storedItemIds.get(item) ?? item) || row.UserId !== owner.Id) searchRows.set(key, row.Id);
    } else report('origin-only', 'search', key, searchHistoryKey, 'missing item or user');
  }
  return { rows, items, storedItemIds, storedPersonIds, users, states, searchRows, ambiguous, liveViewTitles };
}
