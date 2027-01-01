import { catalogList, catalogMap, catalogSet, select, type CatalogStore } from './catalog-store.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { types } from 'node:util';
import { createPasswordHash, transferablePassword } from '../../core/password.js';
import {
  AUTHENTICATION_PROVIDER,
  PASSWORD_RESET_PROVIDER,
  permissionNames,
  equalsIgnoreCase,
  nativeGuid,
  upperInvariant,
} from '../../users/native.js';
import { cleanValue } from '../../library/records.js';
import { itemTopParentId } from '../../library/item-save-tuple.js';
import { tableDefinition, quoteIdentifier as q } from '../../database/model.js';
import { searchHistoryClient, searchHistoryKey } from '../../sessions/search-history.js';
import { failureProperty } from '../../core/operation-failure.js';
import { subtitlePermissionKinds } from '../../users/subtitle-permissions.js';
import { administratorOptions, ambiguousPolicyDirectories, importedAccount, ownerPassword } from './account-policy.js';
import { importedPreferences } from './account-preferences.js';
import {
  itemTypes,
  musicArtistType,
  withWriteStatements,
  writeStatement,
  jellyfinItemDiscriminators,
  scalarFields,
  dateFields,
  stateFields,
  fromSeconds,
  timeToSeconds,
  fromImageTicks,
  images,
  locks,
  sqliteValue,
  editObjectFields,
  same,
} from './format.js';
import { jellyfinPlaybackState, nextCreditOrder, personTypes, valueTypes } from './catalog.js';
import type { embyCatalog, jellyfinCatalog } from './catalog.js';
import { isMarkerField, writeMarker } from './chapter-markers.js';
import type { MarkerRange } from './chapter-markers.js';
import type { AttachedSkipperLayout, SkipperInterval } from '../intro-skipper.js';
import type { ExchangeChange, ExchangeReport, ExchangeRows, NamedRelation, NativeRow,
  RetainFieldBaseline, RetainRowBaseline } from './exchange-contracts.js';

type WriterDatabase = Pick<DatabaseSync, 'prepare' | 'exec'>;
type JellyfinCatalog = ReturnType<typeof jellyfinCatalog>;
export type EmbySource = Pick<ReturnType<typeof embyCatalog>, 'users'> & { rows: ExchangeRows };
export type ReviewedAdministrator = { id: string; name: string };
type WriteOptions = { store?: CatalogStore; embyRoot?: string; adminUser?: string; adminPassword?: string; creditsEnd?: 'preserve' | 'runtime';
  freshServer?: boolean; reviewedAdministrators?: readonly ReviewedAdministrator[];
  folderId?: (value: string) => string;
  adminVerifier?: string;
  skipperTarget?: AttachedSkipperLayout; previousSource?: ExchangeRows; previousTarget?: ExchangeRows;
  retainRowBaseline?: RetainRowBaseline | null; retainFieldBaseline?: RetainFieldBaseline };
type ResolveItemId = (id: string) => string;
type TickValue = SkipperInterval['StartTicks'];

export function sqliteParameter(value: unknown): SQLInputValue {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || types.isArrayBufferView(value)) {
    return value;
  }
  throw new TypeError('Expected a native SQLite parameter');
}
export function sqliteText(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Expected native SQLite text');
  return value;
}
export function optionalSqliteText(value: unknown): string | null | undefined {
  return value == null ? value : sqliteText(value);
}
export function relationEntries(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError('Expected native relation rows');
  return value;
}
export function relationRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Expected a native relation row');
  return Object(value);
}
export function sqliteTick(value: unknown): TickValue {
  if (typeof value === 'string' || typeof value === 'bigint' || typeof value === 'number') return value;
  throw new TypeError('Expected native SQLite ticks');
}
export function optionalSqliteTick(value: unknown): TickValue | null | undefined {
  return value == null ? value : sqliteTick(value);
}
export function markerRange(value: unknown): MarkerRange | null | undefined {
  if (value == null) return value;
  const marker = relationRecord(value);
  return { StartTicks: sqliteTick(marker.StartTicks), EndTicks: marker.EndTicks === null ? null : sqliteTick(marker.EndTicks) };
}
export function insert(db: WriterDatabase, table: string, row: Readonly<Record<string, unknown>>,
  { schema, ignore = false }: { schema?: string; ignore?: boolean } = {}) {
  const keys = Object.keys(row);
  const name = (schema ? q(schema) + '.' : '') + q(table);
  const statement = writeStatement(db,
    `INSERT ${ignore ? 'OR IGNORE ' : ''}INTO ${name} (${keys.map(q)}) VALUES (${keys.map(() => '?')})`,
    true,
  );
  return statement.run(...Object.values(row).map(sqliteParameter));
}
export function update(db: WriterDatabase, table: string, row: Readonly<Record<string, unknown>>, where: Readonly<Record<string, unknown>>,
  { schema }: { schema?: string } = {}) {
  if (!Object.keys(row).length) return;
  const name = (schema ? q(schema) + '.' : '') + q(table);
  writeStatement(db,
    `UPDATE ${name} SET ${Object.keys(row).map((k) => q(k) + '=?')} WHERE ${Object.keys(where)
      .map((k) => q(k) + '=?')
      .join(' AND ')}`,
  ).run(...Object.values(row).map(sqliteParameter), ...Object.values(where).map(sqliteParameter));
}
const makeId = () => randomUUID().toUpperCase();
function defaults(table: string): Record<string, string | number> {
  return Object.fromEntries(
    tableDefinition(table)
      .columns.filter((c) => !c.nullable && !c.generated && c.default === undefined)
      .map((c) => [c.name, c.type === 'INTEGER' ? 0 : c.type === 'REAL' ? 0 : '']),
  );
}
function remove(db: WriterDatabase, table: string, id: SQLInputValue, col = 'ItemId') {
  writeStatement(db, `DELETE FROM ${q(table)} WHERE ${q(col)}=?`).run(id);
}
function knownParent(db: WriterDatabase, id: SQLInputValue | undefined) {
  return id != null && writeStatement(db, 'SELECT 1 FROM BaseItems WHERE Id=?').get(id) ? id : null;
}
const isNamedRelation = (name: string): name is NamedRelation => Object.hasOwn(valueTypes, name);
function changeValues(db: WriterDatabase, id: SQLInputValue, field: NamedRelation, values: readonly unknown[]) {
  const type = valueTypes[field];
  writeStatement(db,
    'DELETE FROM ItemValuesMap WHERE ItemId=? AND ItemValueId IN (SELECT ItemValueId FROM ItemValues WHERE Type=?)',
  ).run(id, type);
  for (const value of new Set(values)) {
    let row = writeStatement(db, 'SELECT ItemValueId FROM ItemValues WHERE Type=? AND Value=? LIMIT 1')
      .get(type, sqliteParameter(value));
    if (!row) {
      row = { ItemValueId: makeId() };
      insert(db, 'ItemValues', { ...row, Type: type, Value: value, CleanValue: cleanValue(value) ?? '' });
    }
    insert(db, 'ItemValuesMap', { ItemId: id, ...row });
  }
  update(db, 'BaseItems', { [field]: values.length ? values.join('|') : null }, { Id: id });
}
function changeRelations(db: WriterDatabase, itemId: string, name: string, values: unknown, catalog: JellyfinCatalog, report: ExchangeReport,
  retainFieldBaseline?: RetainFieldBaseline) {
  const id = catalog.storedItemIds?.get(itemId) ?? itemId;
  switch (name) {
    case 'Providers': {
      const next = new Map<SQLInputValue, SQLInputValue>(relationEntries(values ?? []).map(pair => {
        const [provider, value] = relationEntries(pair);
        return [sqliteParameter(provider), sqliteParameter(value)];
      }));
      const existing = writeStatement(db, 'SELECT ProviderId,ProviderValue FROM BaseItemProviders WHERE ItemId=?').all(id);
      const removeProvider = writeStatement(db, 'DELETE FROM BaseItemProviders WHERE ItemId=? AND ProviderId=?');
      for (const { ProviderId, ProviderValue } of existing) {
        if (!next.has(ProviderId)) removeProvider.run(id, ProviderId);
        else if (next.get(ProviderId) !== ProviderValue)
          update(db, 'BaseItemProviders', { ProviderValue: next.get(ProviderId) }, { ItemId: id, ProviderId });
        next.delete(ProviderId);
      }
      for (const [ProviderId, ProviderValue] of next)
        insert(db, 'BaseItemProviders', { ItemId: id, ProviderId, ProviderValue });
      break;
    }
    case 'LockedFields': {
      // Only replace mapped names. Native fields from another server build
      // can occupy any gap between the shared and extended identifiers.
      const mapped = [...locks.values()];
      writeStatement(db, 'DELETE FROM BaseItemMetadataFields WHERE ItemId=? AND Id IN ('
        + mapped.map(() => '?').join(',') + ')').run(id, ...mapped);
      for (const value of new Set(relationEntries(values ?? []))) {
        const fieldId = typeof value === 'string' ? locks.get(value) : undefined;
        if (fieldId !== undefined) insert(db, 'BaseItemMetadataFields', { ItemId: id, Id: fieldId });
      }
      break;
    }
    case 'Images': {
      const old = writeStatement(db, 'SELECT * FROM BaseItemImageInfos WHERE ItemId=? ORDER BY rowid').all(id);
      remove(db, 'BaseItemImageInfos', id);
      for (const value of relationEntries(values)) {
        const image = relationRecord(value);
        const type = typeof image.ImageType === 'string' ? images.indexOf(image.ImageType) : -1;
        if (type < 0) {
          report('origin-only', 'item', itemId, 'Images', String(image.ImageType));
          continue;
        }
        const index = old.findIndex((r) => r.Path === image.Path && Number(r.ImageType) === type);
        const original: Partial<NativeRow> = index < 0 ? {} : old.splice(index, 1)[0];
        const modified = fromImageTicks(image.DateModified);
        if (original.DateModified !== modified || Number(original.Width) !== image.Width || Number(original.Height) !== image.Height)
          delete original.Blurhash;
        insert(db, 'BaseItemImageInfos', {
          ...original,
          Id: original.Id ?? makeId(),
          ItemId: id,
          Path: image.Path,
          ImageType: type,
          DateModified: modified,
          Width: image.Width,
          Height: image.Height,
        });
      }
      break;
    }
    case 'Members':
      if (writeStatement(db, 'SELECT 1 FROM LinkedChildren WHERE ParentId=? AND ChildType<>0 LIMIT 1').get(id)) {
        retainFieldBaseline?.('item/' + itemId, name);
        report('conflict', 'item', itemId, 'Members', 'target folder also has non-manual links');
        break;
      }
      remove(db, 'LinkedChildren', id, 'ParentId');
      relationEntries(values).forEach((child, i) => {
        const canonical = optionalSqliteText(child);
        const childId = knownParent(db, catalog.storedItemIds?.get(canonical ?? null) ?? canonical);
        if (childId)
          insert(db, 'LinkedChildren', { ParentId: id, ChildId: childId, SortOrder: i, ChildType: 0 });
        else report('origin-only', 'item', itemId, 'Members', String(child));
      });
      break;
    case 'People': {
      const binds = personTypes.map(() => '?').join(',');
      const retained = writeStatement(db, `SELECT m.ListOrder, m.SortOrder FROM PeopleBaseItemMap m JOIN Peoples p ON p.Id=m.PeopleId
        WHERE m.ItemId=? AND (p.PersonType IS NULL OR p.PersonType NOT IN (${binds}))`).all(id, ...personTypes);
      const order = nextCreditOrder(retained.flatMap(row => [row.ListOrder, row.SortOrder]));
      writeStatement(db, `DELETE FROM PeopleBaseItemMap WHERE ItemId=? AND PeopleId IN (
        SELECT Id FROM Peoples WHERE PersonType IN (${binds}))`).run(id, ...personTypes);
      relationEntries(values).forEach(value => {
        const p = relationRecord(value);
        if (typeof p.Type !== 'string' || !personTypes.includes(p.Type)) {
          report('origin-only', 'item', itemId, 'People', `${p.Name} (${p.Type})`);
          return;
        }
        const mapped = optionalSqliteText(p.Id);
        const exact = mapped ? writeStatement(db, 'SELECT Id,Name,PersonType FROM Peoples WHERE Id=?').get(catalog.storedPersonIds?.get(mapped) ?? mapped) : undefined;
        const existing =
          (exact?.Name === p.Name && exact?.PersonType === p.Type ? exact : null) ??
          writeStatement(db, 'SELECT Id FROM Peoples WHERE Name=? AND PersonType IS ? LIMIT 1').get(sqliteParameter(p.Name), p.Type);
        const personId = existing?.Id ?? (!exact && mapped ? mapped : makeId());
        if (!existing) insert(db, 'Peoples', { Id: personId, Name: p.Name, PersonType: p.Type });
        if (
          writeStatement(db, 'SELECT 1 FROM PeopleBaseItemMap WHERE ItemId=? AND PeopleId=? AND Role=?')
            .get(id, personId, sqliteParameter(p.Role ?? ''))
        ) {
          report('origin-only', 'item', itemId, 'People', 'duplicate credit ' + p.Name);
          return;
        }
        const index = order();
        insert(db, 'PeopleBaseItemMap', {
          ItemId: id,
          PeopleId: personId,
          Role: p.Role ?? '',
          ListOrder: index,
          SortOrder: index,
        });
      });
      break;
    }
    case 'Chapters':
    case 'Streams': {
      const table = name === 'Streams' ? 'MediaStreamInfos' : 'Chapters',
        key = name === 'Streams' ? 'StreamIndex' : 'ChapterIndex';
      const existing = writeStatement(db, `SELECT * FROM ${table} WHERE ItemId=?`, true);
      const old = new Map(existing.all(id).map((r) => [Number(r[key]), r]));
      remove(db, table, id);
      for (const value of relationEntries(values)) {
        const r = relationRecord(value), index = r[key];
        if (typeof index !== 'number') throw new TypeError('Expected a native chapter or stream index');
        const row: Record<string, unknown> = {
          ...(old.get(index) ?? {}),
          ItemId: id,
          ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, sqliteValue(k, v)])),
        };
        if (name === 'Streams')
          for (const k of ['IsDefault', 'IsExternal', 'IsForced', 'IsOriginal']) row[k] ??= 0;
        else {
          const original = old.get(index)?.ImageDateModified ?? null;
          row.ImageDateModified = timeToSeconds(optionalSqliteText(original)) === r.ImageDateModified ? original : fromSeconds(r.ImageDateModified);
        }
        insert(db, table, row);
      }
      break;
    }
    default:
      if (isNamedRelation(name)) changeValues(db, id, name, relationEntries(values));
  }
}
const resolveOptionalItemId = (id: unknown, resolve: ResolveItemId) => id == null ? id : resolve(sqliteText(id));
function refreshHierarchy(db: WriterDatabase, changes: Iterable<ExchangeChange>, previousRows: ExchangeRows, sourceRows: ExchangeRows,
  storedItemId: ResolveItemId, report: ExchangeReport, store?: CatalogStore) {
  const [seriesType, seasonType, episodeType] = itemTypes.slice(6, 9);
  const get = db.prepare(`SELECT Id,Type,Name,ParentId,SeriesId,SeasonId,ParentIndexNumber,
    CASE WHEN json_valid(Data) THEN (
      SELECT CAST(entry.value AS TEXT) FROM json_each(Data) entry
      WHERE entry.key='CollectionType' ORDER BY entry.id DESC LIMIT 1
    ) END AS CollectionType
    FROM BaseItems WHERE Id=?`);
  const children = db.prepare('SELECT Id FROM BaseItems WHERE ParentId=?');
  const seasons = db.prepare('SELECT Id,Name,SeriesId FROM BaseItems WHERE ParentId=? AND Type=? AND IndexNumber=? LIMIT 2');
  const directEpisodes = db.prepare('SELECT Id FROM BaseItems WHERE ParentId=? AND Type=?');
  const seasonNames = catalogMap<string, unknown>(store);
  const walk = (start: NativeRow): NativeRow[] => {
    const seen = new Set([start.Id]);
    const parents: NativeRow[] = [];
    let item: NativeRow | undefined = start;
    while (item?.ParentId) {
      if (seen.has(item.ParentId)) throw new Error('Jellyfin parent cycle at ' + item.Id);
      item = get.get(item.ParentId);
      if (!item) break;
      seen.add(item.Id);
      parents.push(item);
    }
    return parents;
  };
  const pending = catalogSet<SQLInputValue>(store), physical = catalogSet<SQLInputValue>(store), seasonParents = catalogSet<SQLInputValue>(store);
  for (const { key, value, fields } of changes) {
    if (!key.startsWith('item/')) continue;
    const id = storedItemId(key.slice(5));
    if (!value) for (const child of children.iterate(id)) physical.add(child.Id);
    if (fields.some(field => ['ParentId', 'type', 'CollectionType'].includes(field))) physical.add(id);
    if (value?.type === episodeType && fields.some(field => ['SeriesId', 'ParentIndexNumber'].includes(field)))
      pending.add(id);
    if (value?.type === seasonType && fields.includes('Name')) seasonNames.set(key.slice(5), value.Name);
    const previous = previousRows.get(key);
    if (!value || fields.some(field => ['IndexNumber', 'ParentId', 'type'].includes(field))) {
      if (previous?.type === seasonType && previous.ParentId) seasonParents.add(storedItemId(sqliteText(previous.ParentId)));
      const parentId = value?.type === seasonType && get.get(id)?.ParentId;
      if (parentId) seasonParents.add(parentId);
    }
  }
  if (seasonNames.size) {
    const episodes = db.prepare('SELECT DISTINCT SeasonId FROM BaseItems WHERE Type=? AND SeasonId IS NOT NULL');
    const renameEpisodes = db.prepare('UPDATE BaseItems SET SeasonName=?,SeasonId=? WHERE Type=? AND SeasonId=?');
    const seasonIds = catalogSet<SQLInputValue>(store);
    for (const { SeasonId } of episodes.iterate(episodeType)) seasonIds.add(SeasonId);
    for (const SeasonId of seasonIds) {
      const id = nativeGuid(SeasonId);
      if (seasonNames.has(id)) renameEpisodes.run(sqliteParameter(seasonNames.get(id)), storedItemId(id), episodeType, SeasonId);
    }
  }
  for (const id of seasonParents)
    for (const episode of directEpisodes.iterate(id, episodeType)) pending.add(episode.Id);
  for (const id of physical) {
    const item = get.get(id);
    if (!item) continue;
    const parents = walk(item);
    remove(db, 'AncestorIds', id);
    for (const parent of parents) insert(db, 'AncestorIds', { ItemId: id, ParentItemId: parent.Id });
    update(db, 'BaseItems', { TopParentId: itemTopParentId(item, parents) }, { Id: id });
    if (item.Type === episodeType) pending.add(id);
    for (const child of children.iterate(id)) physical.add(child.Id);
  }
  // Native Jellyfin templates can carry mapped Episode parents whose denormalized SeasonId is NULL.
  const missing = db.prepare('SELECT Id,ParentId,SeriesId,ParentIndexNumber FROM BaseItems WHERE Type=? AND SeasonId IS NULL AND ParentId IS NOT NULL');
  for (const item of missing.iterate(episodeType)) {
    const origin = sourceRows.get('item/' + nativeGuid(item.Id));
    if (origin?.type === episodeType && resolveOptionalItemId(origin.ParentId, storedItemId) === item.ParentId && origin.SeriesId === (item.SeriesId && nativeGuid(item.SeriesId)) &&
        origin.ParentIndexNumber === item.ParentIndexNumber) pending.add(item.Id);
  }
  for (const id of pending) {
    const item = get.get(id);
    if (item?.Type !== episodeType) continue;
    const parents = walk(item);
    const tvParent = parents.find(parent => parent.Type === seriesType || parent.Type === seasonType);
    let season: NativeRow | null = tvParent?.Type === seasonType ? tvParent : null;
    const series = parents.find(parent => parent.Type === seriesType);
    let reason = 'no confirmed season parent';
    if (!season && tvParent?.Type === seriesType && item.ParentIndexNumber != null) {
      const candidates = seasons.all(tvParent.Id, seasonType, item.ParentIndexNumber);
      if (candidates.length === 1) [season] = candidates;
      if (candidates.length > 1) reason = 'multiple seasons under the parent series have the same season number';
    }
    const linkedSeries = get.get(season?.SeriesId ? storedItemId(nativeGuid(season.SeriesId)) : null);
    const seriesId = series?.Id ?? (linkedSeries?.Type === seriesType ? linkedSeries.Id : null);
    if (season && seriesId && [item.SeriesId, season.SeriesId].some(id => id && nativeGuid(id) !== nativeGuid(seriesId))) {
      season = null;
      reason = 'season parent and recorded series disagree';
    }
    if (!season) report('requires-action', 'item', nativeGuid(id), 'SeasonId', reason);
    update(db, 'BaseItems', {
      SeasonId: season?.Id ?? null,
      SeasonName: season?.Name ?? null,
      ...(season && seriesId && item.SeriesId !== seriesId ? { SeriesId: seriesId } : {}),
    }, { Id: id });
  }

}

function refreshSeriesKeys(db: WriterDatabase, targetRows: ExchangeRows, sourceRows: ExchangeRows,
  previousSource: ExchangeRows | undefined, previousTarget: ExchangeRows | undefined, storedItemId: ResolveItemId, store?: CatalogStore) {
  const [seriesType, seasonType, episodeType] = itemTypes.slice(6, 9);
  const mismatches = db.prepare(`SELECT child.Id,child.Type,child.SeriesId,child.SeriesPresentationUniqueKey,
      series.Id AS matchedSeries, NULLIF(series.PresentationUniqueKey,'') AS seriesKey
    FROM BaseItems child LEFT JOIN BaseItems series ON series.Id=child.SeriesId AND series.Type=?
    WHERE child.Type IN (?,?) AND (NULLIF(child.SeriesPresentationUniqueKey,'') IS NOT NULLIF(series.PresentationUniqueKey,'')
      OR (child.SeriesId IS NOT NULL AND series.Id IS NULL))`);
  const seriesById = db.prepare("SELECT NULLIF(PresentationUniqueKey,'') AS seriesKey FROM BaseItems WHERE Id=? AND Type=?");
  const fillSeriesKey = db.prepare('UPDATE BaseItems SET SeriesPresentationUniqueKey=?,SeriesId=? WHERE Id=?');
  const work = catalogList<NativeRow>(store);
  for (const item of mismatches.iterate(seriesType, seasonType, episodeType)) work.push(item);
  for (const item of work) {
    const key = 'item/' + nativeGuid(item.Id), origin = sourceRows.get(key);
    if (!origin || origin.type !== item.Type || origin.SeriesId !== (item.SeriesId && nativeGuid(item.SeriesId)) || origin.SeriesPresentationUniqueKey) continue;
    const seriesId = resolveOptionalItemId(origin.SeriesId, storedItemId);
    const seriesKey = !item.matchedSeries && seriesId !== item.SeriesId
      ? seriesById.get(sqliteParameter(seriesId), seriesType)?.seriesKey ?? null : item.seriesKey;
    if (seriesId === item.SeriesId && seriesKey === item.SeriesPresentationUniqueKey) continue;
    const saved = previousTarget?.get(key);
    if (saved && targetRows.get(key)?.SeriesPresentationUniqueKey !== saved.SeriesPresentationUniqueKey) continue;
    if (item.SeriesPresentationUniqueKey) {
      // Both sides of the receipt must account for a previously derived key.
      const before = previousSource?.get(key);
      if (!before || before.SeriesPresentationUniqueKey || before.SeriesId !== saved?.SeriesId ||
          saved?.SeriesPresentationUniqueKey !== item.SeriesPresentationUniqueKey ||
          previousTarget?.get('item/' + saved.SeriesId)?.PresentationUniqueKey !== item.SeriesPresentationUniqueKey) continue;
    }
    fillSeriesKey.run(seriesKey, sqliteParameter(seriesId), item.Id);
  }
}
export async function writeJellyfin(database: WriterDatabase, changes: Iterable<ExchangeChange>, catalog: JellyfinCatalog, source: EmbySource,
  report: ExchangeReport, { embyRoot, adminUser, adminPassword, adminVerifier, freshServer, reviewedAdministrators,
    creditsEnd, skipperTarget, previousSource, previousTarget, folderId = nativeGuid,
    retainRowBaseline, retainFieldBaseline, store }: WriteOptions = {}): Promise<string | null> {
  const db = withWriteStatements(database);
  const storedItemId: ResolveItemId = id => sqliteText(catalog.storedItemIds?.get(id) ?? id);
  const storedUserId = (id: string) => catalog.users.get(id)?.Id ?? id;
  const expectedAdmins = reviewedAdministrators && new Map(reviewedAdministrators.map(a => [a.id, a.name]));
  let ambiguousPolicies: ReadonlySet<string> | undefined;
  let adminId: string | undefined, createdAdminId: string | null = null;
  if (adminUser != null) {
    let matches = 0;
    for (const [id, row] of source.users) {
      const account: unknown = JSON.parse(String(row.data));
      if (equalsIgnoreCase(failureProperty(account, 'Name'), adminUser)) { adminId = id; matches++; }
    }
    if (matches !== 1 || adminPassword !== undefined && (!adminPassword || adminVerifier !== undefined) ||
      adminVerifier !== undefined && !transferablePassword(adminVerifier)) {
      throw new Error(`--admin-user must select exactly one Emby account (matched ${matches}). Check the source account names and login choice.`);
    }
  }
  let adminHash = adminPassword ? await createPasswordHash(adminPassword) : adminVerifier;
  if (adminId && adminHash && embyRoot) {
    const selected = source.users.get(adminId)!;
    ambiguousPolicies = ambiguousPolicyDirectories(source.users.values());
    const { administrator } = await administratorOptions(embyRoot, JSON.parse(String(selected.data)), selected.guid, ambiguousPolicies);
    if (administrator === false || adminVerifier && !administrator) throw new Error('Choose an active Emby administrator.');
    // Permit manual bootstrap of a catalog without role information only
    // when it has no known active administrator.
    if (!administrator) for (const row of source.users.values()) {
      if ((await administratorOptions(embyRoot, JSON.parse(String(row.data)), row.guid, ambiguousPolicies)).administrator)
        throw new Error('Choose an active Emby administrator.');
    }
  }
  if (adminId && !adminHash) {
    const row = source.users.get(adminId);
    ambiguousPolicies = ambiguousPolicyDirectories(source.users.values());
    if (row && embyRoot)
      adminHash = await ownerPassword(embyRoot, JSON.parse(String(row.data)), row.guid, ambiguousPolicies);
    if (!adminHash) throw new Error('This Emby administrator login cannot be transferred. Choose an active local administrator or supply --admin-password-env.');
  }
  const inaccessible = await createPasswordHash(randomBytes(48).toString('base64url'));
  const items = select(changes, (c): c is ExchangeChange & { value: NonNullable<ExchangeChange['value']> } =>
    c.key.startsWith('item/') && c.value !== null);
  const storedTypeAndParent = db.prepare('SELECT Type, ParentId FROM BaseItems WHERE Id=?');
  for (const { key, value } of items) {
    const id = storedItemId(key.slice(5));
    const stored = storedTypeAndParent.get(id);
    if (stored && ((stored.Type !== null && typeof stored.Type !== 'string') || !itemTypes.includes(stored.Type))) {
      throw new Error(`Cannot replace unsupported Jellyfin item type ${stored.Type} at ${key}.`);
    }
    if (!stored) {
      insert(db, 'BaseItems', {
        ...defaults('BaseItems'),
        Id: id,
        Type: value.type,
        ...jellyfinItemDiscriminators(optionalSqliteText(value.type), null),
      });
    }
  }
  // Remove deleted users before inserting new accounts so reused usernames do not violate uniqueness.
  for (const { key, value } of changes) {
    if (value) continue;
    const [kind, id] = key.split('/');
    if (kind === 'user') remove(db, 'Users', storedUserId(id), 'Id');
  }
  for (const { key, value, fields } of changes) {
    const [kind, canonicalId] = key.split('/');
    if (!value || (kind !== 'item' && kind !== 'user')) continue;
    if (kind === 'user') {
      const id = canonicalId;
      if (!catalog.users.has(id)) {
        const account = source.users.get(id);
        const original: unknown = account ? JSON.parse(String(account.data)) : {};
        const admin = id === adminId;
        ambiguousPolicies ??= ambiguousPolicyDirectories(source.users.values());
        const role = admin ? 'owner' : freshServer && !catalog.users.size && adminId ? 'preserve' : 'member';
        const access = await importedAccount(embyRoot, original, account?.guid, id, report, ambiguousPolicies, folderId, role);
        const { permissions } = access;
        if (expectedAdmins && permissions.has('IsAdministrator')) {
          if (expectedAdmins.get(id) !== value.Username) throw new Error('Administrator identity changed since review.');
          expectedAdmins.delete(id);
        }
        const profile = await importedPreferences(embyRoot, original, account?.guid, id, report, ambiguousPolicies, folderId);
        const internal = writeStatement(db, 'SELECT COALESCE(MAX(InternalId),0)+1 AS next FROM Users').get()?.next;
        insert(db, 'Users', {
          ...defaults('Users'),
          Id: id,
          InternalId: internal,
          Username: value.Username,
          NormalizedUsername: upperInvariant(value.Username),
          AuthenticationProviderId: AUTHENTICATION_PROVIDER,
          PasswordResetProviderId: PASSWORD_RESET_PROVIDER,
          Password: admin ? adminHash : access.password ?? inaccessible,
          ...profile.settings,
          ...access.settings,
        });
        if (admin) createdAdminId = id;
        for (const [i, name] of permissionNames.entries()) {
          insert(db, 'Permissions', { UserId: id, Kind: i, Value: permissions.has(name) ? 1 : 0, RowVersion: 0 });
        }
        for (const custom of profile.custom) insert(db, 'CustomItemDisplayPreferences', custom);
        for (const pref of [...profile.preferences, ...access.preferences])
          insert(db, 'Preferences', { UserId: id, ...pref, RowVersion: 0 });
        for (const schedule of access.schedules) insert(db, 'AccessSchedules', { UserId: id, ...schedule });
        for (const action of ['download', 'remove'] as const) {
          if (access.subtitles[action]) insert(db, 'Permissions', { UserId: id, Kind: subtitlePermissionKinds[action], Value: 1, RowVersion: 0 });
        }
      } else if (fields.includes('Username'))
        update(
          db,
          'Users',
          { Username: value.Username, NormalizedUsername: upperInvariant(value.Username) },
          { Id: storedUserId(id) },
        );
      continue;
    }
    const id = storedItemId(canonicalId), patch: Record<string, unknown> = {};
    const keys: Readonly<Record<string, string>> = {
      Container: 'Container',
      IndexNumberEnd: 'IndexNumberEnd',
      PhysicalFolders: 'PhysicalFolderIds',
      Locations: 'PhysicalLocationsList',
      CollectionType: 'CollectionType',
    };
    const edits = Object.fromEntries(
      fields.filter((f) => Object.hasOwn(keys, f)).map((f) =>
        [keys[f], f === 'PhysicalFolders' ? relationEntries(value[f]).map(id => resolveOptionalItemId(id, storedItemId)) : value[f]]),
    );
    if (Object.keys(edits).length) {
      const current = writeStatement(db, 'SELECT Data FROM BaseItems WHERE Id=?').get(id)?.Data;
      if (current || Object.values(edits).some((v) => v != null)) {
        try {
          patch.Data = editObjectFields(optionalSqliteText(current), edits);
        } catch (e) {
          for (const f of fields) if (Object.hasOwn(keys, f)) retainFieldBaseline?.(key, f);
          report('conflict', 'item', canonicalId, 'Data', failureProperty(e, 'message'));
        }
      }
    }
    for (const field of fields) {
      if (scalarFields.includes(field) || field === 'Album' || field === 'ForcedSortName') patch[field] = sqliteValue(field, value[field]);
      else if (dateFields.includes(field)) patch[field] = fromSeconds(value[field]);
      else if (['ParentId', 'SeriesId'].includes(field)) patch[field] = knownParent(db, resolveOptionalItemId(value[field], storedItemId));
      else if (field === 'type') patch.Type = value.type;
      else if (isMarkerField(field)) {
        const target = catalog.rows?.get(key);
        writeMarker(db, 'jellyfin', id, canonicalId, field, markerRange(value[field]), target,
          optionalSqliteTick(fields.includes('RunTimeTicks') ? value.RunTimeTicks : target?.RunTimeTicks),
          report, creditsEnd, skipperTarget, retainFieldBaseline);
      } else changeRelations(db, canonicalId, field, value[field], catalog, report, retainFieldBaseline);
    }
    if (Object.hasOwn(patch, 'Type') || Object.hasOwn(patch, 'ParentId')) {
      const stored = storedTypeAndParent.get(id);
      const effectiveType = optionalSqliteText(patch.Type ?? stored?.Type);
      const parent = Object.hasOwn(patch, 'ParentId') ? patch.ParentId : stored?.ParentId;
      const derived = jellyfinItemDiscriminators(effectiveType, parent);
      if (Object.hasOwn(patch, 'Type')) {
        if (effectiveType != null && itemTypes.includes(effectiveType)) patch.IsFolder = derived.IsFolder;
        patch.MediaType = derived.MediaType;
      } else if (effectiveType === musicArtistType) {
        patch.IsFolder = derived.IsFolder;
      }
    }
    if (Object.hasOwn(patch, 'Name')) patch.CleanName = cleanValue(patch.Name);
    update(db, 'BaseItems', patch, { Id: id });
  }
  for (const { key, value, fields } of select(changes, (c) => c.key.startsWith('play/'))) {
    const [, canonicalId, canonicalUser] = key.split('/');
    const id = storedItemId(canonicalId), user = storedUserId(canonicalUser);
    const customDataKey = canonicalId.replaceAll('-', '').toLowerCase();
    const original = catalog.states.get(key);
    if (!value) {
      // Prefer the key written by exchange, then the native item GUID fallback.
      const mapped = original?.find(row => row.CustomDataKey === customDataKey)
        ?? original?.find(row => row.CustomDataKey === canonicalId.toLowerCase());
      if (mapped && same(jellyfinPlaybackState(mapped), catalog.rows.get(key))) {
        writeStatement(db, 'DELETE FROM UserData WHERE ItemId=? AND UserId=? AND CustomDataKey=?')
          .run(mapped.ItemId, mapped.UserId, mapped.CustomDataKey);
      } else if (mapped) {
        retainRowBaseline?.(key);
        report('conflict', 'play', key, 'deletion', 'mapped playback differs from the reconciled target record');
      }
      if (original?.some(row => row !== mapped)) {
        retainRowBaseline?.(key);
        report('conflict', 'play', key, 'deletion', 'preserved playback for other native custom keys');
      }
      continue;
    }
    if (!knownParent(db, id) || !writeStatement(db, 'SELECT 1 FROM Users WHERE Id=?').get(user)) {
      report('origin-only', 'play', key, 'identity', 'missing item or user');
      continue;
    }
    const data: Record<string, unknown> = Object.fromEntries(
      fields.filter((f) => stateFields.includes(f)).map((f) => [f, sqliteValue(f, value[f])]),
    );
    if (fields.includes('LastPlayedDate')) data.LastPlayedDate = fromSeconds(value.LastPlayedDate);
    if (original) {
      for (const name of Object.keys(data)) {
        if (original.some((row) => row[name] !== original[0][name])) {
          retainFieldBaseline?.(key, name);
          report('conflict', 'play', key, name, 'target has differing native custom keys');
          delete data[name];
        }
      }
      update(db, 'UserData', data, { ItemId: id, UserId: user });
    } else
      insert(db, 'UserData', {
        ...defaults('UserData'),
        ItemId: id,
        UserId: user,
        CustomDataKey: customDataKey,
        ...data,
      });
  }
  const clearSearch = db.prepare('DELETE FROM CustomItemDisplayPreferences WHERE ItemId=? AND UserId=? AND Client=? AND Key=?');
  const saveSearch = db.prepare(`INSERT INTO CustomItemDisplayPreferences (ItemId,UserId,Client,Key,Value) VALUES (?,?,?,?,?)
    ON CONFLICT(UserId,ItemId,Client,Key) DO UPDATE SET Value=excluded.Value`);
  for (const { key, value } of select(changes, change => change.key.startsWith('search/'))) {
    const [, canonicalId, canonicalUser] = key.split('/');
    const id = storedItemId(canonicalId), user = storedUserId(canonicalUser);
    const existing = catalog.searchRows?.get(key);
    if (existing != null) {
      if (value) update(db, 'CustomItemDisplayPreferences', { ItemId: id, UserId: user, Value: value[searchHistoryKey] }, { Id: existing });
      else remove(db, 'CustomItemDisplayPreferences', existing, 'Id');
      continue;
    }
    if (!value) clearSearch.run(id, user, searchHistoryClient, searchHistoryKey);
    else if (knownParent(db, id) && writeStatement(db, 'SELECT 1 FROM Users WHERE Id=?').get(user))
      saveSearch.run(id, user, searchHistoryClient, searchHistoryKey, sqliteParameter(value[searchHistoryKey]));
    else report('origin-only', 'search', key, 'identity', 'missing item or user');
  }
  const pendingItemDeletes = catalogSet<SQLInputValue>(store);
  for (const { key, value } of changes) {
    if (value) continue;
    const [kind, id] = key.split('/');
    if (kind === 'item') pendingItemDeletes.add(storedItemId(id));
  }
  if (pendingItemDeletes.size) {
    // Protect conflict-retained descendants from BaseItems.ParentId ON DELETE CASCADE
    // and avoid BaseItems.OwnerId / LinkedChildren.ChildId NO ACTION foreign-key failures
    // by retaining any deletion target still referenced by a surviving row.
    const parentRows = db.prepare('SELECT Id, ParentId, OwnerId FROM BaseItems WHERE ParentId IS NOT NULL OR OwnerId IS NOT NULL');
    const linkRows = db.prepare('SELECT ParentId, ChildId FROM LinkedChildren');
    const protect = (id: SQLInputValue, reason: string) => {
      if (!pendingItemDeletes.delete(id)) return false;
      const canonicalId = nativeGuid(id);
      retainRowBaseline?.('item/' + canonicalId);
      report('conflict', 'item', canonicalId, 'deletion', reason);
      return true;
    };
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of parentRows.iterate()) {
        if (!pendingItemDeletes.has(row.Id) && row.ParentId && pendingItemDeletes.has(row.ParentId)) {
          if (protect(row.ParentId, 'preserved because surviving descendant has target edits')) changed = true;
        }
        if (!pendingItemDeletes.has(row.Id) && row.OwnerId && pendingItemDeletes.has(row.OwnerId)) {
          if (protect(row.OwnerId, 'preserved because surviving owned item still references it')) changed = true;
        }
      }
      for (const link of linkRows.iterate()) {
        if (!pendingItemDeletes.has(link.ParentId) && pendingItemDeletes.has(link.ChildId)) {
          if (protect(link.ChildId, 'preserved because surviving item still references it in LinkedChildren')) changed = true;
        }
      }
    }
    for (const id of pendingItemDeletes) {
      remove(db, 'LinkedChildren', id, 'ParentId');
      remove(db, 'MediaSegments', id);
      remove(db, 'BaseItems', id, 'Id');
    }
  }
  const effectiveChanges = select(changes, change => {
    if (change.value || !change.key.startsWith('item/')) return true;
    return pendingItemDeletes.has(storedItemId(change.key.slice(5)));
  });
  refreshHierarchy(db, effectiveChanges, catalog.rows, source.rows, storedItemId, report, store);
  refreshSeriesKeys(db, catalog.rows, source.rows, previousSource, previousTarget, storedItemId, store);
  if (expectedAdmins?.size) throw new Error('Administrator access changed since review.');
  return createdAdminId;
}
