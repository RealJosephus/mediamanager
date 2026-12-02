import { nativeGuid } from '../../users/native.js';
import { searchHistoryClient, searchHistoryKey } from '../../sessions/search-history.js';
import { commonLibraryOptions, libraryLocations } from './libraries.js';
import { readMarkers } from './chapter-markers.js';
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

export const valueTypes = { Artists: 0, AlbumArtists: 1, Genres: 2, Studios: 3, Tags: 4 };
const linkTypes = Object.fromEntries(Object.entries(valueTypes).map(([name, id]) => [id, name]));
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
export function nextCreditOrder(retainedOrders) {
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
export const numeric = (name, value) => portableValue(name, value);
export function fields(row, names, result = {}, peer) {
  let columns;
  for (const name of names) {
    let column = name;
    if (!Object.hasOwn(row, name)) {
      columns ??= new Map(Object.keys(row).map(key => [key.toLowerCase(), key]));
      column = columns.get(name.toLowerCase());
      if (column === undefined && name === 'IsHearingImpaired') continue;
    }
    const value = numeric(name, row[column]);
    result[name] = typeof value === 'string' && peer?.[name] === value ? peer[name] : value;
  }
  return result;
}
export function jellyfinPlaybackState(row) {
  return { ...fields(row, stateFields), LastPlayedDate: timeToSeconds(row.LastPlayedDate) };
}
export function schemaColumns(db, table, schema = 'main') {
  return new Set(
    db
      .prepare(`PRAGMA ${schema}.table_info("${table}")`)
      .all()
      .map((c) => c.name),
  );
}
function guid(value) {
  return value ? nativeGuid(value) : null;
}
const scan = (db, sql) => statement(db, sql).iterate();
const relations = ['Providers', 'LockedFields', 'Images', 'Members', 'People', 'Chapters',
  'Streams', 'Artists', 'AlbumArtists', 'Genres', 'Studios', 'Tags'];
const itemShapes = new Map();
function baseItem(row, type, peer) {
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
  const item = { ...shape, type };
  fields(row, scalarFields, item, peer);
  for (const name of relations) item[name] = [];
  return item;
}
function register(map, key, value) {
  if (map.has(key)) throw new Error('Duplicate mapped identity: ' + key);
  map.set(key, value);
}
function rememberStoredId(spellings, id, stored, canonicalRow) {
  if (id === stored) return;
  if (canonicalRow.get(id)) throw new Error('Duplicate mapped identity: ' + id);
  register(spellings, id, stored);
}
function readChildren(db, sql, values, field, project) {
  for (const row of scan(db, sql)) {
    const owner = values.get(row.ItemId);
    if (!owner) continue;
    const projected = project(row);
    if (projected !== undefined) owner[field].push(projected);
  }
}
function jsonUser(value) {
  const user = JSON.parse(value);
  if (!user || typeof user !== 'object' || typeof user.Name !== 'string' || !user.Name)
    throw new Error('Unknown Emby user serialization');
  return user;
}

export function embyCatalog(db, serverId, report, peerRows) {
  const items = new Map(),
    users = new Map(),
    idMap = new Map(),
    userMap = new Map(),
    rawItems = new Map(),
    shared = new Map();
  const rows = new Map();
  const cols = schemaColumns(db, 'MediaItems');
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
    if (!itemTypes[Number(r.type)]) {
      report('origin-only', 'item', id, 'type', String(r.type));
      continue;
    }
    const key = keyFor('item', id);
    const item = baseItem(r, itemTypes[Number(r.type)], peerRows?.get(key));
    item.Container = r.Container ?? null;
    if (Number(r.type) === 8) item.IndexNumberEnd = numeric('IndexNumberEnd', r.IndexNumberEnd);
    if (Number(r.type) === 4)
      Object.assign(item, { CollectionType: null, PhysicalFolders: [], Locations: [], Options: {} });
    for (const field of dateFields) item[field] = r[field] == null ? null : String(r[field]);
    item.Providers = providers(r.ProviderIds).filter(([key, value]) => {
      if (value != null && key) return true;
      report('origin-only', 'item', id, 'ProviderIds', key);
      return false;
    });
    item.LockedFields = (r.LockedFields || '')
      .split('|')
      .filter(Boolean)
      .filter((name) => {
        if (locks.includes(name)) return true;
        report('origin-only', 'item', id, 'LockedFields', name);
        return false;
      })
      .sort();
    item.Images = imageEntries(r.Images).filter((image) => {
      if (!image.raw) return true;
      report('origin-only', 'item', id, 'Images', 'unrecognized record');
      return false;
    });
    register(items, r.Id, item);
    register(rows, key, item);
    if (r.UserDataKeyId != null) {
      const group = shared.get(r.UserDataKeyId) ?? [];
      group.push(id);
      shared.set(r.UserDataKeyId, group);
    }
  }
  for (const [int, item] of items) {
    const r = rawItems.get(idMap.get(int));
    item.Album = r.AlbumId == null ? null : (rawItems.get(idMap.get(r.AlbumId))?.Name ?? null);
    for (const name of ['ParentId', 'SeriesId']) {
      if (r[name] != null && !items.has(r[name]))
        report('origin-only', 'item', idMap.get(int), name, String(r[name]));
      item[name] = items.has(r[name]) ? idMap.get(r[name]) : null;
    }
  }
  for (const r of scan(db, 'SELECT * FROM accounts.LocalUsersv2 ORDER BY Id')) {
    const id = fromBlob(r.guid, serverId + '/user/' + r.Id),
      u = jsonUser(r.data);
    register(userMap, r.Id, id);
    register(users, id, r);
    register(rows, keyFor('user', id), { Username: u.Name });
  }
  readChildren(
    db,
    'SELECT ListId AS ItemId,ListItemId FROM ListItems ORDER BY ListId,ListItemOrder,ListItemEntryId',
    items,
    'Members',
    (r) => idMap.get(r.ListItemId),
  );
  const links =
    'SELECT l.ItemId,l.Type,l.LinkedId,r.Name FROM ItemLinks2 l JOIN MediaItems r ON r.Id=l.LinkedId WHERE l.Type IS NOT 6 ORDER BY l.ItemId,l.Type,l.LinkOrder,l.LinkedId';
  for (const r of scan(db, links)) {
    if (Number(r.Type) === 8) {
      const folder = items.get(r.ItemId);
      if (folder?.PhysicalFolders && items.has(r.LinkedId)) folder.PhysicalFolders.push(idMap.get(r.LinkedId));
      continue;
    }
    const field = linkTypes[Number(r.Type)];
    if (field && items.has(r.ItemId) && r.Name) items.get(r.ItemId)[field].push(r.Name);
    else if (!field && ![7].includes(Number(r.Type)))
      report('origin-only', 'item', idMap.get(r.ItemId), 'ItemLinks2.Type', String(r.Type));
  }
  for (const { ItemId, LinkedId } of scan(db,
    'SELECT ItemId,LinkedId FROM ItemLinks2 WHERE Type=6 ORDER BY LinkedId,LinkOrder,ItemId')) {
    const box = items.get(LinkedId);
    if (box && items.has(ItemId)) box.Members.push(idMap.get(ItemId));
  }
  for (const r of scan(
    db,
    "SELECT e.ItemId,e.Value FROM ItemExtradata e JOIN ItemExtradataTypes t ON t.ExtradataTypeId=e.ExtradataTypeId WHERE t.Name='LibraryOptions'",
  )) {
    const folder = items.get(r.ItemId);
    if (!folder?.PhysicalFolders) continue;
    const data = JSON.parse(r.Value);
    folder.CollectionType = data.ContentType ?? null;
    folder.Locations = libraryLocations(data);
    folder.Options = commonLibraryOptions(data);
  }
  readChildren(
    db,
    'SELECT p.*,m.Name FROM ItemPeople2 p JOIN MediaItems m ON m.Id=p.PersonId ORDER BY p.ItemId,p.ListOrder,p.rowid',
    items,
    'People',
    r => {
      const type = r.PersonType == null ? undefined : personTypes[Number(r.PersonType)];
      if (type === undefined) {
        report('origin-only', 'item', idMap.get(r.ItemId), 'People', `${r.Name} (Emby person type ${r.PersonType})`);
        return;
      }
      return { Id: idMap.get(r.PersonId), Name: r.Name, Role: r.Role ?? '', Type: type };
    },
  );
  readChildren(db, 'SELECT * FROM Chapters3 WHERE MarkerType IS NULL OR MarkerType=0 ORDER BY ItemId,ChapterIndex', items, 'Chapters', (r) =>
    ({ ...fields(r, chapterFields), ImageDateModified: r.ImageDateModified ? String(r.ImageDateModified) : null }),
  );
  readMarkers(db, 'emby', items, id => idMap.get(id), report);
  readChildren(db, 'SELECT * FROM MediaStreams2 ORDER BY ItemId,StreamIndex', items, 'Streams', (r) =>
    fields(r, streamFields),
  );
  const states = new Map();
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

export function jellyfinCatalog(db, report, peerRows) {
  const rows = new Map(),
    items = new Map(),
    storedItemIds = new Map(),
    storedPersonIds = new Map(),
    users = new Map(),
    states = new Map(),
    searchRows = new Map(),
    ambiguous = new Map();
  const canonicalItem = db.prepare('SELECT 1 FROM BaseItems WHERE Id=? COLLATE BINARY');
  for (const r of scan(db, 'SELECT * FROM BaseItems ORDER BY Id')) {
    const id = guid(r.Id);
    rememberStoredId(storedItemIds, id, r.Id, canonicalItem);
    if (!itemTypes.includes(r.Type)) {
      report('origin-only', 'item', id, 'type', r.Type);
      continue;
    }
    const key = keyFor('item', id);
    const item = baseItem(r, r.Type, peerRows?.get(key));
    let data;
    try {
      data = r.Data ? JSON.parse(r.Data) : {};
    } catch {
      report('origin-only', 'item', id, 'Data', 'invalid native JSON');
    }
    item.Container = typeof data?.Container === 'string' ? data.Container : null;
    if (r.Type === itemTypes[8]) item.IndexNumberEnd = data?.IndexNumberEnd ?? null;
    if (r.Type === itemTypes[4]) {
      data ??= {};
      Object.assign(item, {
        CollectionType: data.CollectionType ?? null,
        PhysicalFolders: [...new Set((data.PhysicalFolderIds ?? []).map(guid))],
        Locations: data.PhysicalLocationsList ?? [],
        Options: {},
      });
    }
    for (const field of dateFields) item[field] = timeToSeconds(r[field]);
    item.ParentId = guid(r.ParentId);
    item.SeriesId = guid(r.SeriesId);
    item.Album = r.Album;
    items.set(r.Id, item);
    register(rows, key, item);
  }
  for (const r of scan(db, 'SELECT * FROM Users ORDER BY Id')) {
    users.set(guid(r.Id), r);
    register(rows, keyFor('user', guid(r.Id)), { Username: r.Username });
  }
  const canonicalPerson = db.prepare('SELECT 1 FROM Peoples WHERE Id=? COLLATE BINARY');
  for (const { Id } of scan(db, 'SELECT Id FROM Peoples WHERE length(Id)<>36 OR Id<>upper(Id) COLLATE BINARY')) {
    let id;
    try { id = guid(Id); }
    catch (error) {
      if (error.status !== 400) throw error;
      continue; // An unrelated non-GUID credit cannot match an incoming GUID.
    }
    rememberStoredId(storedPersonIds, id, Id, canonicalPerson);
  }
  readChildren(
    db,
    'SELECT * FROM BaseItemProviders ORDER BY ItemId,ProviderId COLLATE BINARY',
    items,
    'Providers',
    (r) => [r.ProviderId, r.ProviderValue],
  );
  readChildren(
    db,
    'SELECT * FROM BaseItemMetadataFields ORDER BY ItemId,Id',
    items,
    'LockedFields',
    (r) => locks[Number(r.Id)],
  );
  for (const item of items.values()) item.LockedFields = item.LockedFields.filter(Boolean).sort();
  readChildren(db, 'SELECT * FROM BaseItemImageInfos ORDER BY rowid', items, 'Images', (r) => ({
    Path: r.Path,
    DateModified: toImageTicks(r.DateModified),
    ImageType: images[Number(r.ImageType)],
    Width: Number(r.Width),
    Height: Number(r.Height),
  }));
  readChildren(
    db,
    'SELECT ParentId AS ItemId,ChildId FROM LinkedChildren WHERE ChildType=0 ORDER BY ParentId,SortOrder',
    items,
    'Members',
    (r) => guid(r.ChildId),
  );
  const names =
    'SELECT m.ItemId,v.Type,v.Value FROM ItemValuesMap m JOIN ItemValues v ON v.ItemValueId=m.ItemValueId ORDER BY m.rowid';
  for (const r of scan(db, names)) {
    const field = Object.keys(valueTypes).find((k) => valueTypes[k] === Number(r.Type));
    if (field && items.has(r.ItemId)) items.get(r.ItemId)[field].push(r.Value);
  }
  readChildren(
    db,
    'SELECT p.ItemId,p.PeopleId,p.Role,n.Name,n.PersonType FROM PeopleBaseItemMap p JOIN Peoples n ON n.Id=p.PeopleId ORDER BY p.ItemId,p.ListOrder,p.rowid',
    items,
    'People',
    (r) => ({
      Id: guid(r.PeopleId),
      Name: r.Name,
      Role: r.Role ?? '',
      Type: r.PersonType == null ? null : String(r.PersonType),
    }),
  );
  readChildren(db, 'SELECT * FROM Chapters ORDER BY ItemId,ChapterIndex', items, 'Chapters', (r) =>
    ({ ...fields(r, chapterFields), ImageDateModified: timeToSeconds(r.ImageDateModified) }),
  );
  readMarkers(db, 'jellyfin', items, guid, report);
  readChildren(db, 'SELECT * FROM MediaStreamInfos ORDER BY ItemId,StreamIndex', items, 'Streams', (r) =>
    fields(r, streamFields),
  );
  for (const r of scan(
    db,
    'SELECT * FROM UserData ORDER BY ItemId,UserId,LastPlayedDate DESC,PlayCount DESC,PlaybackPositionTicks DESC,CustomDataKey',
  )) {
    const key = keyFor('play', guid(r.ItemId), guid(r.UserId));
    const record = jellyfinPlaybackState(r);
    if (!rows.has(key)) {
      rows.set(key, record);
      states.set(key, [r]);
    } else {
      states.get(key).push(r);
      for (const name of Object.keys(record)) {
        if (rows.get(key)[name] === record[name]) continue;
        const names = ambiguous.get(key) ?? new Set();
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
    if (rows.has(keyFor('item', item)) && users.has(user)) {
      register(rows, key, { [searchHistoryKey]: row.Value });
      if (row.ItemId !== (storedItemIds.get(item) ?? item) || row.UserId !== users.get(user).Id) searchRows.set(key, row.Id);
    } else report('origin-only', 'search', key, searchHistoryKey, 'missing item or user');
  }
  return { rows, items, storedItemIds, storedPersonIds, users, states, searchRows, ambiguous };
}
