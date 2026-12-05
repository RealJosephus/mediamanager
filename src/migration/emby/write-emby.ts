import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { tokenizeJson } from '../../core/json-tokens.js';
import { failureProperty } from '../../core/operation-failure.js';
import { searchHistoryKey } from '../../sessions/search-history.js';
import { int64 } from '../../sessions/user-data.js';
import { exists } from './files.js';
import {
  itemTypes,
  scalarFields,
  dateFields,
  stateFields,
  toBlob,
  same,
  exactInteger,
  sqliteValue,
  statement,
  imageEntries,
  locks,
  editObjectFields,
  jsonProperty,
  keyFor,
} from './format.js';
import { valueTypes, personTypes, nextCreditOrder, schemaColumns } from './catalog.js';
import type { embyCatalog } from './catalog.js';
import { isMarkerField, reserveChapterIndexes, writeMarker } from './chapter-markers.js';
import { insert, update, markerRange, optionalSqliteText, optionalSqliteTick, relationEntries, relationRecord,
  sqliteParameter, sqliteText } from './write-jellyfin.js';
import { editEmbyLibraryOptions } from './libraries.js';
import type { ExchangeChange, ExchangeReport, ExchangeRow, ExchangeRows, NamedRelation,
  RetainFieldBaseline, RetainRowBaseline } from './exchange-contracts.js';

type EmbyWriterDatabase = Pick<DatabaseSync, 'prepare' | 'exec'>;
type EmbyInteger = number | bigint;
type EmbyCatalog = ReturnType<typeof embyCatalog>;
type EmbyWriteSource = { rows: ExchangeRows; ambiguous?: ReadonlyMap<string, ReadonlySet<string>> };
type EmbyWriteOptions = { retainRowBaseline?: RetainRowBaseline | null; retainFieldBaseline?: RetainFieldBaseline };
const configName = (name: unknown): name is string => typeof name === 'string' && name.length > 0 && !/[/\\:*?"<>|\u0000-\u001f]/u.test(name) &&
  !['.', '..'].includes(name) && !/[. ]$/u.test(name);
const isNamedRelation = (name: string): name is NamedRelation => Object.hasOwn(valueTypes, name);
const isChange = (value: ExchangeChange | undefined): value is ExchangeChange => value !== undefined;
function embyInteger(value: unknown): EmbyInteger {
  if (typeof value !== 'number' && typeof value !== 'bigint') throw new TypeError('Expected an Emby SQLite integer');
  return value;
}

async function renameExistingUser(db: EmbyWriterDatabase, user: EmbyInteger, id: string, username: string, root: string,
  report: ExchangeReport, retainFieldBaseline?: RetainFieldBaseline) {
  const duplicate = statement(
    db,
    "SELECT Id FROM accounts.LocalUsersv2 WHERE Id<>? AND lower(json_extract(data,'$.Name'))=lower(?)",
  ).get(user, username);
  if (duplicate) throw new Error('Emby username belongs to another identity: ' + username);
  const saved = db.prepare('SELECT data FROM accounts.LocalUsersv2 WHERE Id=?').get(user);
  if (!saved) throw new Error('Emby user no longer exists: ' + id);
  let updated: string, previousName: unknown, legacy: boolean;
  try {
    const data = sqliteText(saved.data);
    const json = tokenizeJson(data);
    previousName = jsonProperty(json, 'Name')?.value;
    const usesId = jsonProperty(json, 'UsesIdForConfigurationPath')?.value;
    if (usesId != null && typeof usesId !== 'boolean') throw new Error('Invalid user configuration path mode');
    legacy = usesId !== true;
    if (legacy && (!configName(previousName) || !configName(username)))
      throw new Error('legacy policy directory name cannot be moved unambiguously');
    updated = editObjectFields(data, { Name: username, ...(legacy ? { UsesIdForConfigurationPath: true } : {}) });
  } catch (error) {
    retainFieldBaseline?.('user/' + id, 'Username');
    report('conflict', 'user', id, 'Username', failureProperty(error, 'message'));
    return;
  }
  if (legacy) {
    const users = path.join(root, 'config', 'users');
    const oldDir = path.join(users, sqliteText(previousName));
    const newDir = path.join(users, id.replaceAll('-', '').toLowerCase());
    if (oldDir !== newDir && await exists(newDir)) {
      retainFieldBaseline?.('user/' + id, 'Username');
      report('conflict', 'user', id, 'Username', 'target policy directory already exists');
      return;
    }
    if (oldDir !== newDir && await exists(oldDir)) await rename(oldDir, newDir);
  }
  update(db, 'LocalUsersv2', { data: updated }, { Id: user }, { schema: 'accounts' });
}

function remove(db: EmbyWriterDatabase, table: string, column: string, id: EmbyInteger) {
  db.prepare('DELETE FROM "' + table + '" WHERE "' + column + '"=?').run(id);
}
function saveUserData(db: EmbyWriterDatabase, where: { UserDataKeyId: EmbyInteger; userId: EmbyInteger },
  values: Record<string, unknown>, fields: readonly string[] = []) {
  const now = Math.floor(Date.now() / 1000);
  if (db.prepare('SELECT 1 FROM UserDatas WHERE UserDataKeyId=? AND userId=?').get(where.UserDataKeyId, where.userId)) {
    if (fields.includes('Rating') || fields.includes('IsFavorite')) values.RatingLastModified = now;
    if (fields.some(f => !['Rating', 'IsFavorite'].includes(f))) values.PlaystateLastModified = now;
    update(db, 'UserDatas', values, where);
  } else {
    insert(db, 'UserDatas', {
      ...where,
      played: 0,
      playCount: 0,
      isFavorite: 0,
      HideFromResume: 0,
      playbackPositionTicks: 0,
      RatingLastModified: now,
      PlaystateLastModified: now,
      ...Object.fromEntries(Object.entries(values).map(([key, value]) => [key[0].toLowerCase() + key.slice(1), value])),
    });
  }
}
function getKey(db: EmbyWriterDatabase, id: string): EmbyInteger {
  const key = id.replaceAll('-', '').toLowerCase();
  db.prepare('INSERT INTO UserDataKeys2(UserDataKey) VALUES (?) ON CONFLICT DO NOTHING').run(key);
  return embyInteger(statement(db, 'SELECT Id FROM UserDataKeys2 WHERE UserDataKey=?').get(key)?.Id);
}
function findOrCreateNamed(db: EmbyWriterDatabase, type: number, name: unknown, existingId?: unknown): EmbyInteger {
  const row = existingId
    ? statement(db, 'SELECT Id FROM MediaItems WHERE guid=? AND type=?').get(toBlob(existingId), type)
    : null;
  if (row) return embyInteger(row.Id);
  const matches = statement(db, 'SELECT Id FROM MediaItems WHERE type=? AND Name=? LIMIT 2').all(type, sqliteParameter(name));
  if (matches.length > 1) throw new Error('Ambiguous Emby named item: ' + name);
  if (matches.length) return embyInteger(matches[0].Id);
  const id = optionalSqliteText(existingId) ?? randomUUID();
  return insert(db, 'MediaItems', { guid: toBlob(id), type, Name: name, UserDataKeyId: getKey(db, id) })
    .lastInsertRowid;
}
function refreshSearch(db: EmbyWriterDatabase, int: EmbyInteger) {
  const table = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='fts_search9'").get();
  if (!table) return;
  db.prepare('DELETE FROM fts_search9 WHERE rowid=?').run(int);
  db.prepare(
    'INSERT INTO fts_search9(rowid,Name,OriginalTitle,SeriesName,Album) SELECT m.Id,m.Name,m.OriginalTitle,m.SeriesName,a.Name FROM MediaItems m LEFT JOIN MediaItems a ON a.Id=m.AlbumId WHERE m.Id=?',
  ).run(int);
}
function removableItems(db: EmbyWriterDatabase, changes: readonly ExchangeChange[], ids: ReadonlyMap<string, EmbyInteger>,
  report: ExchangeReport, retainRowBaseline?: RetainRowBaseline | null) {
  const pending = new Map<EmbyInteger, string>();
  for (const { key, value } of changes) {
    if (value || !key.startsWith('item/')) continue;
    const id = key.slice(5);
    const integer = ids.get(id);
    if (integer !== undefined) pending.set(integer, id);
  }
  if (!pending.size) return pending;
  // Emby stores collection membership in the reverse direction to other ItemLinks2 links.
  const owners = statement(db, `SELECT ListId AS owner FROM ListItems WHERE ListItemId=$target
    UNION ALL SELECT LinkedId FROM ItemLinks2 WHERE ItemId=$target AND Type=6
    UNION ALL SELECT ItemId FROM ItemLinks2 WHERE LinkedId=$target AND Type IS NOT 6
    UNION ALL SELECT ItemId FROM ItemPeople2 WHERE PersonId=$target
    UNION ALL SELECT Id FROM MediaItems WHERE ParentId=$target OR SeriesId=$target OR AlbumId=$target`);
  const dependents = new Map<EmbyInteger, Set<EmbyInteger>>(), retained: EmbyInteger[] = [];
  for (const integer of pending.keys()) {
    for (const row of owners.iterate({ $target: integer })) {
      const owner = row.owner == null ? null : embyInteger(row.owner);
      if (owner === null || !pending.has(owner)) retained.push(integer);
      else {
        const targets = dependents.get(owner);
        if (targets) targets.add(integer);
        else dependents.set(owner, new Set([integer]));
      }
    }
  }
  for (const integer of retained) {
    const id = pending.get(integer);
    if (id === undefined) continue;
    pending.delete(integer);
    retainRowBaseline?.('item/' + id);
    report('conflict', 'item', id, 'deletion', 'preserved because a surviving Emby item still references it');
    for (const target of dependents.get(integer) ?? []) retained.push(target);
  }
  return pending;
}
function removeMedia(db: EmbyWriterDatabase, id: EmbyInteger) {
  // Unknown references must fail the final foreign key check. A deletion only
  // touches rows owned by the item, leaving shared names, accounts and keys intact.
  for (const [t, c] of [
    ['MediaStreams2', 'ItemId'],
    ['Chapters3', 'ItemId'],
    ['ListItems', 'ListId'],
    ['ListItems', 'ListItemId'],
    ['ItemLinks2', 'ItemId'],
    ['ItemLinks2', 'LinkedId'],
    ['ItemPeople2', 'ItemId'],
    ['ItemPeople2', 'PersonId'],
    ['UserItemShares', 'ItemId'],
    ['AncestorIds2', 'ItemId'],
    ['AncestorIds2', 'AncestorId'],
    ['ItemExtradata', 'ItemId'],
    ['ImportedCollections', 'ItemId'],
  ]) {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(t)) remove(db, t, c, id);
  }
  remove(db, 'MediaItems', 'Id', id);
  refreshSearch(db, id);
}
function relation(db: EmbyWriterDatabase, field: string, id: string, integer: EmbyInteger, value: unknown, item: ExchangeRow,
  find: (id: unknown) => EmbyInteger | undefined, report: ExchangeReport, retainFieldBaseline?: RetainFieldBaseline) {
  if (field === 'LockedFields') {
    const raw = optionalSqliteText(db.prepare('SELECT LockedFields FROM MediaItems WHERE Id=?').get(integer)?.LockedFields) ?? '';
    const privateFields = raw.split('|').filter((name) => name && !locks.includes(name));
    update(db, 'MediaItems', { LockedFields: [...relationEntries(value), ...privateFields].join('|') || null }, { Id: integer });
    return;
  }
  if (field === 'Providers') {
    const providers = item.Providers;
    if (!providers) throw new TypeError('Expected native provider entries');
    if (providers.some(([key, v]) => !key || key.includes('=') || key.includes('|') || String(v).includes('|'))) {
      retainFieldBaseline?.('item/' + id, field);
      report('conflict', 'item', id, field, 'value contains the Emby delimiter');
      return;
    }
    const raw = optionalSqliteText(db.prepare('SELECT ProviderIds FROM MediaItems WHERE Id=?').get(integer)?.ProviderIds);
    const next = new Map<string, string[]>();
    for (const [key, id] of providers) {
      const group = next.get(key);
      if (group) group.push(key + '=' + id);
      else next.set(key, [key + '=' + id]);
    }
    const serialized: string[] = [];
    for (const part of raw ? raw.split('|') : []) {
      const separator = part.indexOf('=');
      const replacement = separator < 1 ? part : next.get(part.slice(0, separator))?.shift();
      if (replacement !== undefined) serialized.push(replacement);
    }
    serialized.push(...[...next.values()].flat());
    update(
      db,
      'MediaItems',
      { ProviderIds: serialized.join('|') || null },
      { Id: integer },
    );
    return;
  }
  if (field === 'Images') {
    const originals = (optionalSqliteText(db.prepare('SELECT Images FROM MediaItems WHERE Id=?').get(integer)?.Images) ?? '')
      .split('|')
      .filter(Boolean);
    const imageRows = relationEntries(value).map(relationRecord);
    if (imageRows.some(v => !v.ImageType || typeof v.Path !== 'string' || !v.Path || v.Path.includes('|') || v.Path.includes('*'))) {
      retainFieldBaseline?.('item/' + id, field);
      report('conflict', 'item', id, field, 'unsupported image type or delimiter');
      return;
    }
    const result = imageRows.map(image => {
      const index = originals.findIndex((raw) => {
        const a = imageEntries(raw)[0];
        return a && !('raw' in a) && a.Path === image.Path && a.ImageType === image.ImageType;
      });
      const original = index < 0 ? null : originals.splice(index, 1)[0];
      if (original && same(imageEntries(original)[0], image)) return original;
      const marker = '*' + image.ImageType + '*';
      const markerIndex = original ? original.lastIndexOf(marker) : -1;
      const orientation = original && markerIndex >= 0
        ? original.slice(markerIndex + marker.length).split('*')[2] ?? 'null'
        : 'null';
      return [
        image.Path,
        image.DateModified ?? '0',
        image.ImageType,
        image.Width,
        image.Height,
        orientation,
      ].join('*');
    });
    result.push(...originals.filter(raw => {
      const image = imageEntries(raw)[0];
      return image && 'raw' in image && image.raw;
    }));
    update(db, 'MediaItems', { Images: result.join('|') || null }, { Id: integer });
    return;
  }
  if (field === 'Members') {
    const box = item.type === itemTypes[9];
    const members = relationEntries(value);
    if (box && new Set(members).size !== members.length) {
      retainFieldBaseline?.('item/' + id, field);
      report('conflict', 'item', id, field, 'Emby collections require unique member IDs');
      return;
    }
    if (box) db.prepare('DELETE FROM ItemLinks2 WHERE Type=6 AND LinkedId=?').run(integer);
    else remove(db, 'ListItems', 'ListId', integer);
    members.forEach((child, i) => {
      const int = find(child);
      if (!int) {
        report('origin-only', 'item', id, field, String(child));
        return;
      }
      if (box)
        insert(db, 'ItemLinks2', { ItemId: int, Type: 6, LinkedId: integer, LinkOrder: i }, { ignore: true });
      else insert(db, 'ListItems', { ListId: integer, ListItemId: int, ListItemOrder: i });
    });
    return;
  }
  if (field === 'Chapters' || field === 'Streams') {
    const table = field === 'Streams' ? 'MediaStreams2' : 'Chapters3',
      key = field === 'Streams' ? 'StreamIndex' : 'ChapterIndex';
    const cols = new Set(
      db
        .prepare('PRAGMA table_info(' + table + ')')
        .all()
        .map((r) => r.name),
    );
    const range = ' WHERE ItemId=?' + (field === 'Chapters' ? ' AND (MarkerType=0 OR MarkerType IS NULL)' : '');
    const old = new Map(
      statement(db, 'SELECT * FROM ' + table + range)
        .all(integer)
        .map((r) => [Number(r[key]), r]),
    );
    db.prepare('DELETE FROM ' + table + range).run(integer);
    if (field === 'Chapters') {
      if (!item.Chapters) throw new TypeError('Expected native chapter entries');
      reserveChapterIndexes(db, integer, item.Chapters);
    }
    for (const entry of relationEntries(value)) {
      const r = relationRecord(entry), index = r[key];
      if (typeof index !== 'number') throw new TypeError('Expected a native chapter or stream index');
      const row: Record<string, unknown> = { ...(old.get(index) ?? {}), ItemId: integer };
      for (const [k, v] of Object.entries(r)) if (cols.has(k)) row[k] = sqliteValue(k, v);
      if (field === 'Chapters') {
        row.MarkerType ??= 0;
        if (r.ImageDateModified != null) row.ImageDateModified = exactInteger(r.ImageDateModified);
        else row.ImageDateModified = old.get(index)?.ImageDateModified === 0n ? 0n : null;
      }
      insert(db, table, row);
    }
    return;
  }
  if (field === 'People') {
    const supported = personTypes.map((_, index) => index), binds = supported.map(() => '?').join(',');
    const retained = db.prepare(`SELECT ListOrder FROM ItemPeople2
      WHERE ItemId=? AND (PersonType IS NULL OR PersonType NOT IN (${binds}))`).all(integer, ...supported);
    const order = nextCreditOrder(retained.map(row => row.ListOrder));
    db.prepare(`DELETE FROM ItemPeople2 WHERE ItemId=? AND PersonType IN (${binds})`).run(integer, ...supported);
    relationEntries(value).forEach(entry => {
      const p = relationRecord(entry);
      const type = typeof p.Type === 'string' ? personTypes.indexOf(p.Type) : -1;
      if (type < 0) {
        report('origin-only', 'item', id, field, `${p.Name} (${p.Type})`);
        return;
      }
      insert(db, 'ItemPeople2', {
        ItemId: integer,
        PersonId: findOrCreateNamed(db, 23, p.Name, p.Id),
        Role: p.Role,
        PersonType: type,
        ListOrder: order(),
      });
    });
    return;
  }
  if (isNamedRelation(field)) {
    const type = {
      Artists: 13,
      AlbumArtists: 13,
      Genres: item.type === itemTypes[11] || item.type === itemTypes[12] ? 14 : 21,
      Studios: 29,
      Tags: 34,
    }[field];
    db.prepare('DELETE FROM ItemLinks2 WHERE ItemId=? AND Type=?').run(integer, valueTypes[field]);
    relationEntries(value).forEach((name, i) =>
      insert(
        db,
        'ItemLinks2',
        { ItemId: integer, Type: valueTypes[field], LinkedId: findOrCreateNamed(db, type, name), LinkOrder: i },
        { ignore: true },
      ),
    );
  }
}
export async function writeEmby(db: EmbyWriterDatabase, changes: readonly ExchangeChange[], catalog: EmbyCatalog,
  source: EmbyWriteSource, report: ExchangeReport, root: string, { retainRowBaseline, retainFieldBaseline }: EmbyWriteOptions = {}) {
  const ids = new Map([...catalog.items].map(([id, r]) => [id, embyInteger(r.Id)]));
  const userIds = new Map([...catalog.users].map(([id, r]) => [id, embyInteger(r.Id)]));
  const items = changes.filter((c): c is ExchangeChange & { value: ExchangeRow } => c.key.startsWith('item/') && c.value !== null);
  const renamedAlbums: EmbyInteger[] = [];
  // Match named links against the final catalog names and types, regardless
  // of whether a track sorts before the album it references.
  for (const { key, value, fields } of items) {
    const id = key.slice(5);
    const type = value.type === null || typeof value.type === 'string' ? itemTypes.indexOf(value.type) : -1;
    if (type < 1) {
      report('origin-only', 'item', id, 'type', value.type);
      continue;
    }
    const integer = ids.get(id);
    if (integer !== undefined) {
      const patch: Record<string, unknown> = {};
      if (fields.includes('Name')) {
        patch.Name = value.Name;
        if (type === 12) renamedAlbums.push(integer);
      }
      if (fields.includes('type')) patch.type = type;
      update(db, 'MediaItems', patch, { Id: integer });
      continue;
    }
    const result = insert(db, 'MediaItems', {
      guid: toBlob(id),
      type,
      Name: value.Name,
      UserDataKeyId: getKey(db, id),
    });
    ids.set(id, result.lastInsertRowid);
  }
  // Delete removed users before creating new users so reused usernames do not collide.
  const hasAccounts = db.prepare('PRAGMA database_list').all().some(entry => entry.name === 'accounts');
  const hasUserItemShares = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='UserItemShares'").get());
  const hasUserSettings = hasAccounts && Boolean(db.prepare("SELECT 1 FROM accounts.sqlite_schema WHERE type='table' AND name='UserSettings'").get());
  for (const { key, value } of changes) {
    if (value) continue;
    const [kind, id] = key.split('/');
    const int = userIds.get(id);
    if (kind === 'user' && int !== undefined) {
      remove(db, 'UserDatas', 'userId', int);
      if (hasUserItemShares) remove(db, 'UserItemShares', 'UserId', int);
      if (hasUserSettings) db.prepare('DELETE FROM accounts.UserSettings WHERE UserId=?').run(int);
      db.prepare('DELETE FROM accounts.LocalUsersv2 WHERE Id=?').run(int);
      userIds.delete(id);
    }
  }
  for (const { key, value, fields } of changes) {
    const [kind, id] = key.split('/');
    if (!value || (kind !== 'item' && kind !== 'user')) continue;
    if (kind === 'user') {
      const user = userIds.get(id);
      if (user === undefined) {
        const found = statement(
          db,
          "SELECT Id FROM accounts.LocalUsersv2 WHERE lower(json_extract(data,'$.Name'))=lower(?)",
        ).get(sqliteParameter(value.Username));
        if (found) throw new Error('Emby username belongs to another identity: ' + value.Username);
        // Random unreachable credential. The original authentication material
        // belongs to the originating server and remains in the private snapshot.
        const data = {
          Name: value.Username,
          Password: randomBytes(48).toString('hex'),
          UsesIdForConfigurationPath: true,
        };
        const userDir = path.join(root, 'config', 'users', id.replaceAll('-', '').toLowerCase());
        await mkdir(userDir, { recursive: true, mode: 0o700 });
        await writeFile(
          path.join(userDir, 'policy.xml'),
          '<UserPolicy><IsAdministrator>false</IsAdministrator><IsDisabled>true</IsDisabled><EnableAllFolders>false</EnableAllFolders><EnableMediaPlayback>false</EnableMediaPlayback><EnableRemoteAccess>false</EnableRemoteAccess></UserPolicy>',
          { mode: 0o600, flag: 'wx' },
        );
        const r = insert(
          db,
          'LocalUsersv2',
          { guid: toBlob(id), data: JSON.stringify(data) },
          { schema: 'accounts' },
        );
        userIds.set(id, r.lastInsertRowid);
        report('requires-action', 'user', id, 'login', 'review the account in Emby and set a target password');
      } else if (fields.includes('Username'))
        await renameExistingUser(db, user, id, sqliteText(value.Username), root, report, retainFieldBaseline);
      continue;
    }
    const int = ids.get(id);
    if (!int) continue;
    const patch: Record<string, unknown> = {};
    if (value.type === itemTypes[4]) {
      if (fields.includes('PhysicalFolders')) {
        db.prepare('DELETE FROM ItemLinks2 WHERE ItemId=? AND Type=8').run(int);
        [...new Set(relationEntries(value.PhysicalFolders))].forEach((child, index) => {
          const itemId = typeof child === 'string' ? ids.get(child) : undefined;
          if (itemId === undefined) {
            report('origin-only', 'item', id, 'PhysicalFolders', child);
            return;
          }
          insert(db, 'ItemLinks2', { ItemId: int, Type: 8, LinkedId: itemId, LinkOrder: index }, { ignore: true });
        });
      }
      if (fields.some((f) => ['CollectionType', 'Locations', 'Options'].includes(f))) {
        db.prepare(
          "INSERT INTO ItemExtradataTypes(Name) VALUES('LibraryOptions') ON CONFLICT DO NOTHING",
        ).run();
        const type = embyInteger(statement(
          db,
          "SELECT ExtradataTypeId FROM ItemExtradataTypes WHERE Name='LibraryOptions'",
        ).get()?.ExtradataTypeId);
        const old = db
          .prepare('SELECT Value FROM ItemExtradata WHERE ItemId=? AND ExtradataTypeId=?')
          .get(int, type);
        let options: string | undefined;
        try {
          options = editEmbyLibraryOptions(optionalSqliteText(old?.Value), value, fields);
        } catch (error) {
          for (const field of fields) if (['CollectionType', 'Locations', 'Options'].includes(field)) retainFieldBaseline?.(key, field);
          report('conflict', 'item', id, 'Options', failureProperty(error, 'message'));
        }
        if (options !== undefined && options !== old?.Value)
          db.prepare(
            'INSERT INTO ItemExtradata(ItemId,ExtradataTypeId,Value) VALUES(?,?,?) ON CONFLICT(ItemId,ExtradataTypeId) DO UPDATE SET Value=excluded.Value',
          ).run(int, type, options);
      }
    }
    for (const field of fields) {
      if (field === 'Name' || field === 'type') continue;
      if (scalarFields.includes(field) || field === 'Container' || field === 'IndexNumberEnd')
        patch[field] = sqliteValue(field, value[field]);
      else if (dateFields.includes(field)) patch[field] = value[field] == null ? null : exactInteger(value[field]);
      else if (['ParentId', 'SeriesId'].includes(field)) {
        const parent = value[field], parentId = typeof parent === 'string' ? ids.get(parent) : undefined;
        if (parent && parentId === undefined) {
          report('origin-only', 'item', id, field, parent);
          continue;
        }
        patch[field] = parentId ?? null;
      } else if (isMarkerField(field)) {
        const target = catalog.rows?.get(key);
        writeMarker(db, 'emby', int, id, field, markerRange(value[field]), target,
          optionalSqliteTick(fields.includes('RunTimeTicks') ? value.RunTimeTicks : target?.RunTimeTicks),
          report, undefined, undefined, retainFieldBaseline);
      } else if (field === 'Album') {
        const parent = typeof value.ParentId === 'string' ? ids.get(value.ParentId) : undefined;
        const album = parent
          ? statement(db, 'SELECT Id FROM MediaItems WHERE Id=? AND type=12 AND Name=?').get(parent, sqliteParameter(value.Album))
          : undefined;
        patch.AlbumId = !value.Album ? null : (album?.Id ?? findOrCreateNamed(db, 12, value.Album));
        db.prepare('DELETE FROM ItemLinks2 WHERE ItemId=? AND Type=7').run(int);
        if (patch.AlbumId != null)
          insert(db, 'ItemLinks2', { ItemId: int, Type: 7, LinkedId: patch.AlbumId, LinkOrder: 0 });
      } else relation(db, field, id, int, value[field], value, x => typeof x === 'string' ? ids.get(x) : undefined,
        report, retainFieldBaseline);
    }
    update(db, 'MediaItems', patch, { Id: int });
    if (['Name', 'OriginalTitle', 'SeriesName', 'Album', 'type'].some((f) => fields.includes(f)))
      refreshSearch(db, int);
  }
  if (renamedAlbums.length) {
    const tracks = statement(db, 'SELECT Id FROM MediaItems WHERE AlbumId=?');
    for (const album of renamedAlbums) for (const { Id } of tracks.iterate(album)) refreshSearch(db, embyInteger(Id));
  }
  const processed = new Set<string>();
  const plays = new Map(changes.filter((c) => c.key.startsWith('play/')).map((c) => [c.key, c]));
  const searches = new Map(changes.filter(change => change.key.startsWith('search/')).map(change => [change.key, change]));
  const hasDateLastSearched = catalog.hasDateLastSearched ?? schemaColumns(db, 'UserDatas').has('DateLastSearchedInt');
  const isSearched = hasDateLastSearched && db.prepare('SELECT 1 FROM UserDatas WHERE UserDataKeyId=? AND userId=? AND DateLastSearchedInt IS NOT NULL');
  // A clear can release the last reason to keep a shared UserDatas row.
  for (const { key, value } of [...searches.values(), ...plays.values()]) {
    const [kind, id, user] = key.split('/'),
      int = ids.get(id),
      account = userIds.get(user);
    if (kind === 'search' && !hasDateLastSearched) {
      report('origin-only', kind, key, searchHistoryKey, 'target UserDatas has no DateLastSearchedInt column');
      continue;
    }
    if (!int || !account) {
      report('origin-only', kind, key, 'identity', 'missing mapped account or item');
      continue;
    }
    const nativeKey = statement(db, 'SELECT UserDataKeyId AS k FROM MediaItems WHERE Id=?').get(int);
    if (!nativeKey) throw new Error('Emby media item no longer exists: ' + id);
    let keyId = nativeKey.k == null ? null : embyInteger(nativeKey.k);
    if (keyId == null) {
      if (!value) continue;
      keyId = getKey(db, id);
      update(db, 'MediaItems', { UserDataKeyId: keyId }, { Id: int });
    }
    const groupKey = keyFor(kind, keyId, account);
    if (processed.has(groupKey)) continue;
    processed.add(groupKey);
    const group = (catalog.shared.get(BigInt(keyId)) ?? [id]).toSorted();
    const keys = group.map(item => keyFor(kind, item, user));
    const changesByKey = kind === 'search' ? searches : plays;
    const members = keys.map(member => changesByKey.get(member)).filter(isChange);
    const first = members[0] ?? { key, value };
    const where = { UserDataKeyId: keyId, userId: account };
    if (kind === 'search') {
      if (!keys.every(member => same(source.rows.get(member), first.value ?? undefined))) {
        for (const member of keys) retainRowBaseline?.(member);
        report('conflict', kind, first.key, searchHistoryKey, 'shared search history key: ' + group.join(','));
      } else if (!first.value) {
        update(db, 'UserDatas', { DateLastSearchedInt: null }, where);
      } else {
        let date: bigint;
        try { date = int64(first.value[searchHistoryKey]); }
        catch (error) { report('origin-only', kind, first.key, searchHistoryKey, failureProperty(error, 'message')); continue; }
        saveUserData(db, where, { DateLastSearchedInt: date });
      }
      continue;
    }
    const deletion = members.find(member => member.value === null);
    if (deletion) {
      if (keys.some((k) => source.rows.has(k))) {
        for (const member of keys) retainRowBaseline?.(member);
        report('conflict', 'play', deletion.key, 'deletion', 'shared playback key: ' + group.join(','));
        continue;
      }
      if (isSearched && isSearched.get(keyId, account)) {
        for (const member of keys) retainRowBaseline?.(member);
        report('conflict', 'play', deletion.key, 'deletion', 'native user data row still holds search history');
        continue;
      }
      db.prepare('DELETE FROM UserDatas WHERE UserDataKeyId=? AND userId=?').run(keyId, account);
      continue;
    }
    const input = first.value;
    if (!input) continue;
    const fields = [...new Set(members.flatMap(member => member.fields ?? []))].filter((f) => {
      if (
        keys.every(
          (k) =>
            source.rows.has(k) && same(source.rows.get(k)?.[f], input[f]) && !source.ambiguous?.get(k)?.has(f),
        )
      )
        return true;
      for (const member of keys) retainFieldBaseline?.(member, f);
      report('conflict', 'play', first.key, f, 'ambiguous playback values for ' + group.join(','));
      return false;
    });
    if (!fields.length) continue;
    const cols: Record<string, unknown> = {};
    for (const f of fields) if (stateFields.includes(f)) cols[f] = sqliteValue(f, input[f]);
    if (fields.includes('LastPlayedDate'))
      cols.LastPlayedDateInt = input.LastPlayedDate == null ? null : exactInteger(input.LastPlayedDate);
    saveUserData(db, where, cols, fields);
  }
  const deletedParents: EmbyInteger[] = [];
  for (const int of removableItems(db, changes, ids, report, retainRowBaseline).keys()) {
    for (const child of statement(db, 'SELECT Id FROM MediaItems WHERE ParentId=?').all(int)) deletedParents.push(embyInteger(child.Id));
    removeMedia(db, int);
  }
  if (items.some((c) => c.fields.includes('ParentId')) || deletedParents.length) {
    const queue = [
        ...items
          .filter((c) => c.fields.includes('ParentId'))
          .map((c) => ids.get(c.key.slice(5)))
          .filter((id): id is EmbyInteger => Boolean(id)),
        ...deletedParents,
      ],
      done = new Set();
    for (let i = 0; i < queue.length; i++) {
      const child = queue[i];
      if (done.has(String(child))) continue;
      done.add(String(child));
      remove(db, 'AncestorIds2', 'ItemId', child);
      const seen = new Set([String(child)]);
      let parent = statement(db, 'SELECT ParentId FROM MediaItems WHERE Id=?').get(child)?.ParentId,
        distance = 1;
      if (parent) insert(db, 'AncestorIds2', { ItemId: child, AncestorId: child, Distance: 0 });
      while (parent) {
        if (seen.has(String(parent))) throw new Error('Cycle in Emby ancestry');
        const parentRow = statement(db, 'SELECT ParentId FROM MediaItems WHERE Id=?').get(parent);
        if (!parentRow) break;
        seen.add(String(parent));
        insert(db, 'AncestorIds2', { ItemId: child, AncestorId: parent, Distance: distance++ });
        parent = parentRow.ParentId;
      }
      for (const row of statement(db, 'SELECT Id FROM MediaItems WHERE ParentId=?').all(child))
        queue.push(embyInteger(row.Id));
    }
  }
}
