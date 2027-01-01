import path from 'node:path';
import { metadataFieldName } from '../metadata/fields.js';
import { md5Guid, getNewItemId, lowerInvariant } from '../core/identity.js';
import { readUserData, userDataDto, supportsPlayed } from '../sessions/user-data.js';
import { bindSourceRecord, loadStreams, selectDefaultTracks, type SourceProjection } from './media-streams.js';
import { withNativeNulls, withNativeFloats } from '../core/json.js';
import { failureProperty } from '../core/operation-failure.js';
import type { ItemSortConfiguration } from '../database/postgres-item-query-contracts.js';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { timerDates, timerId } from './live-tv-state.js';
import { clrTrim, clrTrimStart } from '../metadata/whitespace.js';
import { metadataSortName } from '../metadata/sort-cache.js';
import { nativePersonIdentity, nativeItemByNameFolderName } from './identity.js';
import { projectExternalUrls } from './external-urls.js';
import { readItemImageRows } from './image-order.js';
import { readNativeImageRows } from '../database/native-relation-order.js';
import { normalizeSortNameFilter } from './sort-name-filter.js';
import { mediaVersions, mediaSourceCount, versionChildren, commonVersionPrefix, isFileSource, sourceFileName, mediaSourceName, sortMediaSources } from './media-versions.js';
import { dtoId, idKey, mapRecord, sameId, nonemptyId, NAME_TYPES, VIDEO_TYPES, dateText, dateTicks, MIN_DATE, cleanValue, repositoryCleanName, repositoryValue, unsupported } from './records.js';
import { collectionType } from './user-view-query.js';
import { canDeleteItem, hasFileProtocol } from './delete-permission.js';
import { canDownloadItem } from './download-permission.js';
import { substitutePath } from './path-substitution.js';
import { loadPostgresRowsByIds } from './postgres-library-query.js';
import { addInheritedImages, imageTagAndBlurHash } from './dto-inherited-images.js';
import type { ItemImageTags } from './dto-inherited-images.js';
import { readChannelStaticMediaSources } from './channel-static-media-sources.js';
import { nativeGuid } from '../users/native.js';
import { resolveSeries } from './series-reference.js';
import { ownedExtraCountKey, queryPostgresOwnedExtraCounts } from './postgres-owned-media-query.js';
import { parentChainForItem } from './collection-membership.js';
import type { UserDataItem, UserDataState } from '../sessions/user-data-contracts.js';
import type { ActiveRecordingInfo, DtoCacheEntries, DtoImageRow, DtoItem, DtoMediaSource, DtoNamedItem, DtoOptions,
  DtoRowCaches, DtoSelection, DtoState, DtoViewer, ItemDto, PersonDto, ScopedDtoState } from './dto-contracts.js';
type OptionalText = string | null | undefined;
export interface DtoQuery {
  fields?: readonly string[] | null;
  enableimages?: boolean;
  enableuserdata?: boolean;
  imagetypelimit?: number;
  enableimagetypes?: readonly string[] | null;
  addcurrentprogram?: boolean;
}
type MediaVersionType = 'Default' | 'Grouping';
type DtoUserOption = DtoViewer | null | undefined;
function viewerPolicy(user: DtoViewer) {
  if (!user.Policy) throw new TypeError('Item projection requires an authoritative user policy.');
  return user.Policy;
}
type DtoBatchCache = 'streamRowsByItem' | 'attachmentRowsByItem' | 'segmentRowsByItem' | 'chapterRowsByItem'
  | 'trickplayRowsByItem' | 'metadataFieldRowsByItem' | 'peopleLinksByItem';
interface SortNameItem<Name> {
  Type?: string | null;
  Number?: string | null;
  Name?: Name;
  ForcedSortName?: string | null;
  IndexNumber?: number | null;
  ParentIndexNumber?: number | null;
}

export const itemFields = ['CanDelete', 'CanDownload', 'Chapters', 'Trickplay', 'ChildCount', 'CumulativeRunTimeTicks',
  'CustomRating', 'DateCreated', 'DateLastMediaAdded', 'DisplayPreferencesId', 'Etag', 'ExternalUrls', 'Genres', 'ItemCounts',
  'MediaSourceCount', 'MediaSources', 'OriginalTitle', 'Overview', 'ParentId', 'Path', 'People', 'PlayAccess',
  'ProductionLocations', 'ProductionYear', 'ProviderIds', 'PrimaryImageAspectRatio', 'RecursiveItemCount', 'Settings',
  'SortName', 'SpecialEpisodeNumbers', 'Studios', 'Taglines', 'Tags', 'RemoteTrailers', 'MediaStreams',
  'DateLastRefreshed', 'DateLastSaved', 'EnableMediaSourceDisplay', 'Width', 'Height', 'LocalTrailerCount', 'IsHD',
  'SpecialFeatureCount', 'AirTime', 'SeriesStudio', 'ChannelInfo', 'ChannelImage',
  // Declared public fields without a producer in the designated DtoService.
  'SeasonUserData', 'RefreshState', 'ExtraIds'];
const fieldSet = new Set(itemFields.map(field => field.toLowerCase()));
const channelNumberFormat = new Intl.NumberFormat('en-US', { useGrouping: false, minimumIntegerDigits: 10,
  minimumFractionDigits: 5, maximumFractionDigits: 5, roundingMode: 'halfExpand' });
function formatChannelNumber(value: number) {
  const text = Object.is(value, -0) ? '-0' : value.toPrecision(15);
  if (!isDecimalLiteral(text)) throw new TypeError('Expected a finite channel number.');
  return channelNumberFormat.format(text);
}
function isDecimalLiteral(value: string): value is `${number}` {
  return /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/u.test(value);
}
export const itemImageTypes = ['Primary', 'Art', 'Backdrop', 'Banner', 'Logo', 'Thumb', 'Disc', 'Box', 'Screenshot', 'Menu', 'Chapter', 'BoxRear', 'Profile'];
const extraTypes: Readonly<Record<string, string | undefined>> = Object.fromEntries([
  'Unknown', 'Clip', 'Trailer', 'BehindTheScenes', 'DeletedScene', 'Interview', 'Scene', 'Sample', 'ThemeSong',
  'ThemeVideo', 'Featurette', 'Short',
].map((value, index) => [index, value]));
const extraType = (item: Pick<DtoItem, 'ExtraType'>) => extraTypes[String(item.ExtraType)] ?? item.ExtraType;
const personKinds = ['Unknown', 'Actor', 'Director', 'Composer', 'Writer', 'GuestStar', 'Producer', 'Conductor', 'Lyricist', 'Arranger', 'Engineer', 'Mixer', 'Remixer', 'Creator', 'Artist', 'AlbumArtist', 'Author', 'Illustrator', 'Penciller', 'Inker', 'Colorist', 'Letterer', 'CoverArtist', 'Editor', 'Translator', 'Narrator'];

// CLR Path.GetExtension also recognizes an extension-only name such as '.mkv'.
// DtoService deliberately applies it twice before choosing a comma container.
function containerExtension(value: string) {
  for (let index = value.length - 1; index >= 0; index--) {
    if (value[index] === '.') return index < value.length - 1 ? value.slice(index) : '';
    if (value[index] === '/' || process.platform === 'win32' && value[index] === '\\') break;
  }
  return '';
}

function personKind(raw: OptionalText) {
  const text = clrTrim(raw ?? '');
  if (/^[+-]?\d+$/.test(text)) {
    const number = Number(text);
    return number >= -2147483648 && number <= 2147483647 ? personKinds[number] ?? number : 'Unknown';
  }
  let value = 0;
  for (const part of text.split(',')) {
    const index = personKinds.indexOf(clrTrim(part));
    if (index < 0) return 'Unknown';
    value |= index;
  }
  return personKinds[value] ?? value;
}

export function dtoOptions(query: DtoQuery = {}, allFields = false): DtoSelection {
  const requested = query.fields ?? (allFields ? itemFields : []);
  for (const field of requested) if (!fieldSet.has(field.toLowerCase())) unsupported(`Item field '${field}' is not implemented.`);
  return { fields: new Set(requested.map(field => field.toLowerCase())), enableImages: query.enableimages !== false, enableUserData: query.enableuserdata !== false, imageTypeLimit: query.imagetypelimit ?? 2147483647, imageTypes: query.enableimagetypes ?? itemImageTypes, addCurrentProgram: query.addcurrentprogram !== false };
}

export function sortName<Name>(item: SortNameItem<Name>, { configuration = {} }: { configuration?: ItemSortConfiguration } = {}) {
  const type = String(item.Type ?? '').split('.').at(-1) ?? '';
  const numbered = (value: number | null | undefined, width: number) => value == null ? ''
    : `${value < 0 ? '-' : ''}${String(Math.abs(value)).padStart(width, '0')}`;
  if (type === 'LiveTvChannel' && !item.ForcedSortName) {
    const text = (item.Number ?? '').replace(/\0+$/u, '').replace(/^[\x09-\x0d ]+|[\x09-\x0d ]+$/gu, '');
    const special = clrTrim(item.Number ?? '');
    const number = /^[+-]?(?:\d[\d,]*(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(text)
      ? Number(text.replaceAll(',', '')) : /^[+-]?(?:NaN|Infinity)$/iu.test(special)
        ? /nan/iu.test(special) ? NaN : special.startsWith('-') ? -Infinity : Infinity : undefined;
    const prefix = number === undefined ? item.Number ?? '' : !Number.isFinite(number) ? String(number)
      : formatChannelNumber(number);
    return prefix + '-' + (item.Name ?? '');
  }
  if (type === 'Season' && !item.ForcedSortName) return item.IndexNumber == null ? item.Name : numbered(item.IndexNumber, 4);
  if (type === 'Episode' && !item.ForcedSortName) return (item.ParentIndexNumber == null ? '' : numbered(item.ParentIndexNumber, 3) + ' - ')
    + (item.IndexNumber == null ? '' : numbered(item.IndexNumber, 4) + ' - ') + (item.Name ?? '');
  if (['Audio', 'AudioBook'].includes(type) && !item.ForcedSortName) {
    // Audio.CreateSortName preserves the title and prepends disc/track numbers.
    // An explicit ForcedSortName still uses BaseItem's common normalization.
    return (item.ParentIndexNumber == null ? '' : numbered(item.ParentIndexNumber, 4) + ' - ')
      + (item.IndexNumber == null ? '' : numbered(item.IndexNumber, 4) + ' - ') + (item.Name ?? '');
  }
  if (String(item.Type ?? '').split('.').at(-1) === 'Person') {
    const name = item.ForcedSortName || item.Name;
    return name == null ? null : clrTrimStart(String(name));
  }
  const source = item.ForcedSortName || item.Name;
  if (source == null || source === '') return source ?? null;
  if (typeof source !== 'string') throw new TypeError('Expected native sort name text.');
  let value = lowerInvariant(clrTrim(source));
  for (const rawWord of configuration.SortRemoveWords ?? ['the', 'a', 'an']) {
    const word = lowerInvariant(rawWord);
    if (!word) continue;
    if (value.startsWith(`${word} `)) value = value.slice(word.length + 1);
    value = value.replaceAll(` ${word} `, ' ');
    if (value.endsWith(` ${word}`)) value = value.slice(0, -(word.length + 1));
  }
  return normalizeSortNameFilter(value, configuration);
}

function byNameId(state: DtoState, options: DtoOptions, kind: string, name: string | null) {
  const existing = kind === 'MusicArtist' && state.items.find(item => item.Type === kind && item.Name === name);
  if (existing) return dtoId(existing.Id);
  if (name === null) throw new TypeError("Cannot read properties of null (reading 'replace')");
  if (kind === 'Person') return dtoId(nativePersonIdentity(name, options).Id);
  const programDataPath = options.programDataPath;
  if (!programDataPath) unsupported(`The native program data path is required to derive ${kind} IDs.`);
  const valid = nativeItemByNameFolderName(name);
  const pathApi = /^[A-Za-z]:[\\/]|^\\\\/.test(programDataPath) ? path.win32 : path.posix;
  const metadataPath = options.metadataPath ?? pathApi.join(programDataPath, 'metadata');
  const folder = pathApi.join(metadataPath, kind === 'MusicArtist' ? 'artists' : kind, valid);
  const namespace = ['MusicGenre', 'MusicArtist'].includes(kind) ? 'Audio.' : '';
  return getNewItemId(folder, `MediaBrowser.Controller.Entities.${namespace}${kind}`, { programDataPath, enableCaseSensitiveItemIds: options.configuration?.EnableCaseSensitiveItemIds, forceCaseInsensitive: options.configuration?.EnableNormalizedItemByNameIds ?? true });
}

function relationMap<Name extends keyof DtoCacheEntries>(state: Pick<DtoState, 'dtoRelations'>, name: Name): Map<string, DtoCacheEntries[Name]> {
  const relations: DtoRowCaches = state.dtoRelations ??= {};
  const current = relations[name];
  if (current) return current;
  const cache = new Map<string, DtoCacheEntries[Name]>();
  Object.assign(relations, { [name]: cache });
  return cache;
}

async function relationRows<Name extends DtoBatchCache>(state: Pick<DtoState, 'dtoRelations'>, item: DtoItem, name: Name,
  readRows: (id: string) => PromiseLike<DtoCacheEntries[Name]>): Promise<DtoCacheEntries[Name]> {
  const rowsByItem = relationMap(state, name), key = idKey(item.Id);
  const cached = rowsByItem.get(key);
  if (cached !== undefined) return cached;
  const rows = await readRows(item.Id);
  rowsByItem.set(key, rows);
  return rows;
}

async function itemImageRows(state: DtoState, item: DtoItem): Promise<DtoImageRow[]> {
  // A page may contain separate live objects with the same Guid. Read each
  // object's current images only when a selected DTO image consumer needs them.
  if (state.dtoRelations?.liveImageItems?.has(item)) {
    const images = item.ImageInfos;
    if (images == null) throw new TypeError(`Cannot read properties of ${images} (reading 'map')`);
    return images.map(image => ({ ItemId: item.Id,
      Path: image.Path, ImageType: typeof image.Type === 'number' ? image.Type : itemImageTypes.indexOf(image.Type ?? ''),
      DateModified: image.DateModified, Width: image.Width, Height: image.Height,
      Blurhash: image.BlurHash == null ? null : Buffer.from(image.BlurHash) }));
  }
  const rowsByItem = relationMap(state, 'imageRowsByItem'), key = idKey(item.Id);
  const cached = rowsByItem.get(key);
  if (cached !== undefined) return cached;
  const rows = await readItemImageRows(state.db, item.Id);
  rowsByItem.set(key, rows);
  return rows;
}

async function itemStreamRows(state: Pick<DtoState, 'db' | 'dtoRelations'>, item: DtoItem) {
  return relationRows(state, item, 'streamRowsByItem', ItemId => state.db.rows('MediaStreamInfos', { where: { ItemId } }));
}

async function projectedStreams(state: Pick<DtoState, 'db' | 'dtoRelations'>, item: DtoItem, options: DtoOptions) {
  return loadStreams(state.db, item, options, await itemStreamRows(state, item));
}

function uniqueItems<Item extends { Id: string }>(items: readonly (Item | null | undefined)[]) {
  return [...new Map(items.filter((item): item is Item => !!item?.Id).map(item => [idKey(item.Id), item])).values()];
}

async function prefetchOwnedExtraCounts(items: Parameters<typeof queryPostgresOwnedExtraCounts>[1], state: DtoState) {
  const counts = relationMap(state, 'dtoOwnedExtraCounts');
  const selected = items.map(item => ({ Id: item.Id, NativeType: item.NativeType, PrimaryVersionId: item.PrimaryVersionId ?? null }));
  const missing = [...new Map(selected.map(item => [ownedExtraCountKey(item), item])).values()]
    .filter(item => !counts.has(ownedExtraCountKey(item)));
  for (let offset = 0; offset < missing.length; offset += 128) {
    for (const [id, value] of await queryPostgresOwnedExtraCounts(state.db, missing.slice(offset, offset + 128))) counts.set(id, value);
  }
  return counts;
}

async function prefetchRelationRows<Name extends DtoBatchCache>(state: DtoState, name: Name, ids: readonly string[],
  readRows: (ids: readonly string[]) => PromiseLike<DtoCacheEntries[Name]>) {
  const rowsByItem = relationMap(state, name);
  const missing = [...new Map(ids.filter(nonemptyId).map(id => [idKey(id), id]))]
    .filter(([key]) => !rowsByItem.has(key));
  if (!missing.length) return rowsByItem;
  for (const [key] of missing) rowsByItem.set(key, []);
  const rows = await readRows(missing.map(([, id]) => id));
  for (const row of rows) {
    const cached: { ItemId: string }[] | undefined = rowsByItem.get(idKey(row.ItemId));
    cached?.push(row);
  }
  return rowsByItem;
}

async function projectedSegmentFlags(state: Pick<DtoState, 'db' | 'projectedSegmentFlags'>, ids: readonly string[], read: NonNullable<DtoOptions['readProjectedSegmentFlags']>) {
  const flags = state.projectedSegmentFlags ??= new Map<string, boolean>();
  const missing = ids.filter(id => !flags.has(idKey(id)));
  if (missing.length) for (const [key, present] of await read(state.db, missing)) flags.set(key, present);
  return flags;
}

async function prefetchImageRows(state: DtoState, items: readonly DtoItem[], signal?: AbortSignal) {
  const unique = uniqueItems(items), rowsByItem = relationMap(state, 'imageRowsByItem');
  const missing = unique.filter(item => !state.dtoRelations?.liveImageItems?.has(item) && !rowsByItem.has(idKey(item.Id)));
  if (!missing.length) return;
  for (const item of missing) rowsByItem.set(idKey(item.Id), []);
  for (const row of await readNativeImageRows(state.db, missing.map(item => item.Id), signal)) {
    rowsByItem.get(idKey(row.ItemId))?.push(row);
  }
}

async function prefetchChannelNames(items: readonly DtoItem[], state: DtoState) {
  const names = state.dtoChannelNames ??= new Map<string, OptionalText>();
  const ids = [...new Map(items.filter(item => item.SourceType === 'Channel' && nonemptyId(item.ChannelId))
    .map(item => [idKey(item.ChannelId), item.ChannelId]))].filter(([key]) => !names.has(key));
  const missing: string[] = [];
  for (const [key, id] of ids) {
    const channel = state.byId.get(key);
    if (channel) names.set(key, channel.Name);
    else { names.set(key, undefined); missing.push(id); }
  }
  for (let offset = 0; offset < missing.length; offset += 128) {
    const rows: readonly object[] = await loadPostgresRowsByIds(state.db, missing.slice(offset, offset + 128));
    for (const row of rows) {
      const channel = mapRecord(row);
      if (channel) names.set(idKey(channel.Id), channel.Name);
    }
  }
}

/** Load every DTO relation for a PostgreSQL result page in bounded batches. */
export async function prefetchPostgresDtoRelations(items: readonly DtoItem[], state: DtoState, _user: DtoUserOption,
  selected: DtoSelection, options: DtoOptions) {
  if (!items.length) return;
  const projected = uniqueItems(items), fields = selected.fields;
  if (fields.has('localtrailercount') || fields.has('specialfeaturecount')) await prefetchOwnedExtraCounts(items, state);
  await prefetchChannelNames(projected, state);
  const mediaOwners = projected.filter(item => VIDEO_TYPES.has(item.Type) || ['Audio', 'AudioBook'].includes(item.Type));
  const sourceItems = uniqueItems(mediaOwners.flatMap(item => mediaVersions(item, state).map(entry => entry.item)));

  const streamItems = uniqueItems([
    ...projected.filter(item => ['Audio', 'AudioBook'].includes(item.Type)),
    ...(fields.has('mediasources') ? sourceItems : fields.has('mediastreams') ? mediaOwners : []),
  ]);
  if (streamItems.length) await prefetchRelationRows(state, 'streamRowsByItem', streamItems.map(item => item.Id),
    ItemId => state.db.rows('MediaStreamInfos', { whereIn: { ItemId }, orderBy: [{ column: 'ItemId' }, { column: 'StreamIndex' }] }));
  if (fields.has('mediasources') && sourceItems.length) {
    const sourceIds = sourceItems.map(item => item.Id);
    await prefetchRelationRows(state, 'attachmentRowsByItem', sourceIds,
      ItemId => state.db.rows('AttachmentStreamInfos', { whereIn: { ItemId }, orderBy: [{ column: 'ItemId' }, { column: 'Index' }] }));
    if (options.readProjectedSegmentFlags) await projectedSegmentFlags(state, sourceIds, options.readProjectedSegmentFlags);
    else await prefetchRelationRows(state, 'segmentRowsByItem', sourceIds,
      ItemId => state.db.rows('MediaSegments', { whereIn: { ItemId }, orderBy: [{ column: 'ItemId' }, { column: 'Id' }] }));
  }
  if (fields.has('trickplay')) await prefetchRelationRows(state, 'trickplayRowsByItem',
    projected.filter(item => VIDEO_TYPES.has(item.Type)).map(item => item.Id),
    ItemId => state.db.rows('TrickplayInfos', { whereIn: { ItemId }, orderBy: [{ column: 'ItemId' }, { column: 'Width' }] }));
  if (fields.has('chapters')) await prefetchRelationRows(state, 'chapterRowsByItem', projected.map(item => item.Id),
    ItemId => state.db.rows('Chapters', { whereIn: { ItemId },
      orderBy: [{ column: 'ItemId' }, { column: 'StartPositionTicks' }, { column: 'ChapterIndex' }] }));
  if (fields.has('settings')) await prefetchRelationRows(state, 'metadataFieldRowsByItem', projected.map(item => item.Id),
    ItemId => state.db.rows('BaseItemMetadataFields', { whereIn: { ItemId }, orderBy: [{ column: 'ItemId' }, { column: 'Id' }] }));

  const imageItems: DtoItem[] = [];
  if (selected.enableImages || fields.has('primaryimageaspectratio')) imageItems.push(...projected);
  if (fields.has('channelimage')) imageItems.push(...projected.filter(item => item.Type === 'LiveTvProgram')
    .map(item => state.byId.get(idKey(item.ChannelId))).filter((item): item is DtoItem => item?.Type === 'LiveTvChannel'));
  for (const item of projected.filter(item => ['Audio', 'AudioBook'].includes(item.Type))) {
    let parent = state.byId.get(idKey(item.ParentId));
    const visited = new Set([idKey(item.Id)]);
    while (parent && parent.Type !== 'MusicAlbum' && !visited.has(idKey(parent.Id))) {
      visited.add(idKey(parent.Id));
      parent = state.byId.get(idKey(parent.ParentId));
    }
    if (parent?.Type === 'MusicAlbum') imageItems.push(parent);
  }

  if (fields.has('people')) {
    const peopleLinksByItem = await prefetchRelationRows(state, 'peopleLinksByItem', projected.map(item => item.Id),
      ItemId => state.db.rows('PeopleBaseItemMap', {
        whereIn: { ItemId }, orderBy: [{ column: 'ItemId' }, { column: 'ListOrder' }, { column: 'PeopleId' }, { column: 'Role' }],
      }));
    const peopleById = relationMap(state, 'peopleById');
    const peopleIds = [...new Map(projected.flatMap(item => peopleLinksByItem.get(idKey(item.Id)) ?? [])
      .map(link => [idKey(link.PeopleId), link.PeopleId])).values()];
    const missingPeopleIds = peopleIds.filter(id => !peopleById.has(idKey(id)));
    if (missingPeopleIds.length) for (const person of await state.db.rows('Peoples', {
      whereIn: { Id: missingPeopleIds }, orderBy: [{ column: 'Id' }],
    })) peopleById.set(idKey(person.Id), person);

    const identityIds = [...new Map(peopleIds.map(id => peopleById.get(idKey(id)))
      .filter(person => person !== undefined).map(person => {
        const identity = byNameId(state, options, 'Person', person.Name);
        return [idKey(identity), identity];
      })).values()];
    const missingIdentityIds = identityIds.filter(id => !state.byId.has(idKey(id)));
    const identityRows: readonly object[] = await loadPostgresRowsByIds(state.db, missingIdentityIds);
    for (const row of identityRows) {
      const entity = mapRecord(row);
      if (!entity) continue;
      entity.Path = options.expandPath?.(entity.Path) ?? entity.Path;
      state.items.push(entity);
      state.byId.set(idKey(entity.Id), entity);
    }
    imageItems.push(...identityIds.map(id => state.byId.get(idKey(id))).filter(item => item !== undefined));
  }
  await prefetchImageRows(state, imageItems);
}

async function imageTagAndHash(dto: ItemImageTags, item: DtoItem, state: DtoState) {
  const primary = (await itemImageRows(state, item)).find(row => row.ImageType === 0);
  if (!primary) return undefined;
  return imageTagAndBlurHash(dto, item, primary);
}

async function projectPeople<State extends ScopedDtoState<State>>(item: DtoItem, state: State, user: DtoUserOption, options: DtoOptions) {
  const rows = await relationRows(state, item, 'peopleLinksByItem', ItemId => state.db.rows('PeopleBaseItemMap', { where: { ItemId } }));
  const people = relationMap(state, 'peopleById');
  const missingPeopleIds = [...new Map(rows.filter(row => !people.has(idKey(row.PeopleId)))
    .map(row => [idKey(row.PeopleId), row.PeopleId])).values()];
  if (missingPeopleIds.length) for (const person of await state.db.rows('Peoples', {
    whereIn: { Id: missingPeopleIds }, orderBy: [{ column: 'Id' }],
  })) people.set(idKey(person.Id), person);
  const ranks = [['Actor', 0], ['GuestStar', 1], ['Director', 2], ['Writer', 3], ['Producer', 4], ['Composer', 4]] as const;
  const rank = (person: Pick<PersonDto, 'Type' | 'Role'>) => ranks.find(([type]) =>
    person.Type === type || person.Role != null && ordinalIgnoreCaseKey(person.Role) === ordinalIgnoreCaseKey(type))?.[1] ?? 10;
  const credits = [...rows].sort((a, b) => (a.ListOrder ?? 0) - (b.ListOrder ?? 0)).map(row => {
    const person = people.get(idKey(row.PeopleId));
    if (!person) throw new Error('Missing person relation.');
    return { Name: person.Name, Role: row.Role, Type: personKind(person.PersonType), SortOrder: row.SortOrder };
  }).sort((a, b) => (a.SortOrder ?? 2147483647) - (b.SortOrder ?? 2147483647) || rank(a) - rank(b));
  const requiredIds = [...new Map(credits.map(credit => {
    const personId = byNameId(state, options, 'Person', credit.Name);
    return [idKey(personId), personId] as const;
  }).filter(([key]) => !state.byId.has(key))).values()];
  const identityRows: readonly object[] = await loadPostgresRowsByIds(state.db, requiredIds);
  for (const row of identityRows) {
    const entity = mapRecord(row);
    if (!entity) continue;
    entity.Path = options.expandPath?.(entity.Path) ?? entity.Path;
    state.items.push(entity);
    state.byId.set(idKey(entity.Id), entity);
  }
  const checked = new Set<string>(), entities = new Map<string, DtoItem>();
  for (const credit of credits) {
    const key = ordinalIgnoreCaseKey(credit.Name);
    if (checked.has(key)) continue;
    checked.add(key);
    // The pinned GetPerson implementation only returns an existing path-derived ID.
    const entity = state.byId.get(byNameId(state, options, 'Person', credit.Name));
    if (entity?.Type !== 'Person' || user && !await state.library.isItemVisible(entity, user, state,
      { checkStandaloneParents: false, skipAllowedTags: true, skipRelatedNameCheck: true })) continue;
    if (typeof entity.Name !== 'string') throw new TypeError('Expected native person name text.');
    const entityKey = ordinalIgnoreCaseKey(entity.Name);
    if (!entities.has(entityKey)) entities.set(entityKey, entity);
  }
  const result: PersonDto[] = [], imageDto: ItemImageTags = {};
  for (const credit of credits) {
    const entity = entities.get(ordinalIgnoreCaseKey(credit.Name));
    if (!entity) continue;
    const person: PersonDto = { Name: credit.Name, Id: dtoId(entity.Id), Role: credit.Role, Type: credit.Type,
      PrimaryImageTag: await imageTagAndHash(imageDto, entity, state) };
    if (imageDto.ImageBlurHashes) person.ImageBlurHashes = new Map([...imageDto.ImageBlurHashes].map(([type, hashes]) =>
      [type, new Map([...hashes].filter(([tag]) => tag === person.PrimaryImageTag))]));
    result.push(person);
  }
  return result;
}

function knownRemoteProtocol(value: unknown) {
  if (typeof value !== 'string') return null;
  if (/^https?:/iu.test(value)) return 'Http';
  if (/^rtsp:/iu.test(value)) return 'Rtsp';
  if (/^rtmp:/iu.test(value)) return 'Rtmp';
  if (/^rtp:/iu.test(value)) return 'Rtp';
  if (/^ftp:/iu.test(value)) return 'Ftp';
  if (/^udp:/iu.test(value)) return 'Udp';
  return null;
}

type MediaSourceReadState = Pick<DtoState, 'db' | 'byId' | 'links' | 'ancestors' | 'dtoRelations' | 'userData' | 'projectedSegmentFlags'>;

// Keep the stored DTO language separate from the language used to select audio.
// Jellyfin resolves an episode's series directly, even when its season has a
// language of its own. A trailer always follows its owner, including a null result.
export function inheritedOriginalLanguage(item: DtoItem, byId: ReadonlyMap<string, DtoItem>): string | null {
  let current: DtoItem | undefined = item;
  const visited = new Set<string>();
  while (current) {
    if (current.Type === 'Episode' || current.Type === 'Season') {
      return current.OriginalLanguage ?? resolveSeries(current, byId)?.OriginalLanguage ?? null;
    }
    if (!VIDEO_TYPES.has(current.Type)) return current.OriginalLanguage ?? null;
    if (extraType(current) !== 'Trailer' && current.OriginalLanguage != null) return current.OriginalLanguage;
    const owner = idKey(current.OwnerId);
    if (!nonemptyId(owner) || visited.has(owner)) return null;
    visited.add(owner);
    current = byId.get(owner);
  }
  return null;
}

const discContainerTypes: ReadonlySet<unknown> = new Set(['Dvd', 'BluRay', 'Iso']);
async function mediaSource(item: DtoItem, queriedItem: DtoItem, type: MediaVersionType, prefix: string | null, state: MediaSourceReadState,
  user: DtoUserOption, options: DtoOptions, enablePathSubstitution: boolean, projection: SourceProjection) {
  const protocol = isFileSource(item) ? 'File' : knownRemoteProtocol(item.Path);
  if (!protocol) unsupported('This media source protocol is not implemented.');
  let shortcutProtocol: NonNullable<ReturnType<typeof knownRemoteProtocol>> | undefined;
  if (VIDEO_TYPES.has(item.Type) && item.IsShortcut && item.ShortcutPath) {
    shortcutProtocol = knownRemoteProtocol(item.ShortcutPath) ?? undefined;
    if (!shortcutProtocol && !isFileSource({ Path: item.ShortcutPath })) unsupported('This shortcut media source protocol is not implemented.');
  }
  const remoteShortcut = shortcutProtocol != null;
  const sourceProtocol = shortcutProtocol ?? protocol;
  const sourcePath = remoteShortcut ? item.ShortcutPath : enablePathSubstitution && protocol === 'File'
    ? substitutePath(item.Path, options.configuration?.PathSubstitutions) : item.Path;
  // Only metadata and playback negotiation expose attachments and media
  // segment flags. The encoder reads the tracks and selected input directly.
  const attachments = projection === 'details' && (await relationRows(state, item, 'attachmentRowsByItem',
    ItemId => state.db.rows('AttachmentStreamInfos', { where: { ItemId } })))
    .map(({ Codec, CodecTag, Comment, Index, Filename, MimeType }) =>
      ({ Codec, CodecTag, Comment, Index, FileName: Filename, MimeType }));
  const container = item.Container || (protocol === 'File' && item.Path ? path.win32.extname(item.Path).slice(1) : undefined);
  const name = mediaSourceName(item, queriedItem, state, prefix);
  const source = {
    Protocol: sourceProtocol, Id: dtoId(item.Id), Path: sourcePath, Type: item.Path ? type : 'Placeholder', Container: container,
    Size: item.Size, Name: name, IsRemote: remoteShortcut, ETag: protocol === 'File' ? md5Guid(String(dateTicks(item.DateModified))) : undefined,
    RunTimeTicks: item.RunTimeTicks, ReadAtNativeFramerate: false, IgnoreDts: false, IgnoreIndex: false, GenPtsInput: false,
    // Static sources declare native user permission, not negotiated encoder
    // capability. PlaybackInfo with a device profile applies the copy-only gates.
    SupportsTranscoding: user && item.MediaType === 'Audio' ? viewerPolicy(user).EnableAudioPlaybackTranscoding === true
      : user && item.MediaType === 'Video' ? viewerPolicy(user).EnableVideoPlaybackTranscoding === true : true,
    SupportsDirectStream: ((!VIDEO_TYPES.has(item.Type) || !discContainerTypes.has(item.VideoType))
      && (sourceProtocol === 'File' || sourceProtocol === 'Http' && !/\.m3u/i.test(sourcePath ?? '')))
      && (!user || !VIDEO_TYPES.has(item.Type) || viewerPolicy(user).EnablePlaybackRemuxing === true),
    SupportsDirectPlay: true, IsInfiniteStream: false, UseMostCompatibleTranscodingProfile: false,
    RequiresOpening: false, RequiresClosing: false, RequiresLooping: false, SupportsProbing: true,
    MediaStreams: await projectedStreams(state, item, options), ...attachments && { MediaAttachments: attachments },
    Formats: [], Bitrate: item.TotalBitrate,
    RequiredHttpHeaders: new Map<string, string>(), TranscodingSubProtocol: 'http',
    ...projection === 'details' && { HasSegments: (VIDEO_TYPES.has(item.Type) || item.Type === 'Audio' || item.Type === 'AudioBook') && protocol === 'File'
      && (options.readProjectedSegmentFlags
        ? (await projectedSegmentFlags(state, [item.Id], options.readProjectedSegmentFlags)).get(idKey(item.Id))
        : (await relationRows(state, item, 'segmentRowsByItem', ItemId => state.db.rows('MediaSegments', { where: { ItemId } }))).length > 0) },
  };
  if (VIDEO_TYPES.has(item.Type)) Object.assign(source, { VideoType: item.VideoType ?? 'VideoFile', IsoType: item.IsoType, Video3DFormat: item.Video3DFormat, Timestamp: item.Timestamp });
  if (source.Bitrate == null) { const bitrate = source.MediaStreams.filter(stream => !stream.IsExternal).reduce((sum, stream) => (sum + (stream.BitRate ?? 0)) | 0, 0); if (bitrate > 0) source.Bitrate = bitrate; }
  if (user) {
    const originalLanguage = inheritedOriginalLanguage(queriedItem, state.byId);
    selectDefaultTracks(source, queriedItem, user, state.userData?.get(idKey(queriedItem.Id)) ?? await readUserData(state.db, user.Id, queriedItem), originalLanguage);
  }
  return bindSourceRecord(source, item.Id);
}

async function visibleChannelSources<Source extends DtoMediaSource>(item: DtoItem, sources: Source[], state: MediaSourceReadState,
  user: DtoViewer, options: DtoOptions) {
  const identities = new Map<DtoMediaSource, string>();
  for (const source of sources) {
    let id: string;
    try { id = nativeGuid(source.Id); } catch { continue; }
    if (!sameId(id, item.Id)) identities.set(source, id);
  }
  const filterSourceIds = options.filterSourceIds;
  if (identities.size && typeof filterSourceIds !== 'function') throw new TypeError('Saved media-source user visibility requires the admitted SQL source selector.');
  const visible = identities.size && filterSourceIds ? await filterSourceIds.call(options, state.db, user, [...identities.values()]) : new Set<string>();
  return sources.filter(source => !identities.has(source) || visible.has(idKey(identities.get(source))));
}

// The session keeps the catalog item's identity and descriptive metadata.
// Only the playing source supplies its duration and stream indexes. Do not
// apply personal track scores or disclose paths from the other editions.
export async function projectSessionSource<State extends ScopedDtoState<State>>(dto: ItemDto, item: DtoItem,
  state: State, user: DtoUserOption, sourceId: string, options: DtoOptions) {
  const key = ordinalIgnoreCaseKey(sourceId);
  if (item.Type === 'LiveTvChannel') {
    if (ordinalIgnoreCaseKey(dtoId(item.Id)) === key) dto.MediaStreams = [];
    return;
  }
  if (!VIDEO_TYPES.has(item.Type) && item.Type !== 'Audio' && item.Type !== 'AudioBook') return;
  if (item.SourceType === 'Channel') {
    const saved = await readChannelStaticMediaSources(item, options);
    if (saved.length) {
      const visible = user ? await visibleChannelSources(item, saved, state, user, options) : saved;
      const source = visible.find(entry => typeof entry.Id === 'string' && ordinalIgnoreCaseKey(entry.Id) === key);
      if (source) {
        if (source.MediaStreams == null) throw Object.assign(new TypeError("Value cannot be null. (Parameter 'source')"), { status: 400, statusCode: 400 });
        dto.MediaStreams = [...source.MediaStreams];
        dto.RunTimeTicks = typeof source.RunTimeTicks === 'string' ? BigInt(source.RunTimeTicks) : source.RunTimeTicks;
      }
      return;
    }
  }
  const version = mediaVersions(item, state).find(entry => ordinalIgnoreCaseKey(dtoId(entry.item.Id)) === key)?.item;
  if (!version || user && !sameId(version.Id, item.Id) && !await state.library.isItemVisible(version, user, state)) return;
  dto.MediaStreams = await projectedStreams(state, version, options);
  dto.RunTimeTicks = version.RunTimeTicks;
}

export function mediaSources(item: DtoItem, state: MediaSourceReadState, user: null | undefined,
  options: DtoOptions, enablePathSubstitution?: boolean, projection?: SourceProjection): Promise<DtoMediaSource[]>;
export function mediaSources<State extends ScopedDtoState<State>>(item: DtoItem, state: State, user: DtoUserOption,
  options: DtoOptions, enablePathSubstitution?: boolean, projection?: SourceProjection): Promise<DtoMediaSource[]>;
export async function mediaSources<State extends MediaSourceReadState>(item: DtoItem, state: State & { library?: {
  isItemVisible(item: DtoItem, user: DtoViewer, state: State): boolean | PromiseLike<boolean>;
} }, user: DtoUserOption, options: DtoOptions, enablePathSubstitution = false, projection: SourceProjection = 'details'): Promise<DtoMediaSource[]> {
  if (item.Type === 'LiveTvChannel') {
    const protocol = ['Rtsp', 'Rtmp', 'Http', 'Rtp', 'Ftp', 'Udp'].find(value =>
      (item.Path ?? '').slice(0, value.length).toLowerCase() === value.toLowerCase())
      ?? (!item.Path || hasFileProtocol(item) ? 'File' : 'Http');
    const source = {
      Protocol: protocol, Id: dtoId(item.Id), Path: item.Path, Type: 'Placeholder', Name: item.Name,
      RunTimeTicks: item.RunTimeTicks, IsRemote: false, ReadAtNativeFramerate: false, IgnoreDts: false, IgnoreIndex: false,
      GenPtsInput: false, SupportsTranscoding: !user || (item.MediaType === 'Audio'
        ? viewerPolicy(user).EnableAudioPlaybackTranscoding : viewerPolicy(user).EnableVideoPlaybackTranscoding) === true,
      SupportsDirectStream: !user || item.MediaType !== 'Video' || viewerPolicy(user).EnablePlaybackRemuxing === true,
      SupportsDirectPlay: true, IsInfiniteStream: item.RunTimeTicks == null, UseMostCompatibleTranscodingProfile: false,
      RequiresOpening: false, RequiresClosing: false, RequiresLooping: false, SupportsProbing: true,
      MediaStreams: [], MediaAttachments: [], Formats: [], RequiredHttpHeaders: new Map<string, string>(), TranscodingSubProtocol: 'http', HasSegments: false,
    };
    if (user) selectDefaultTracks(source, item, user, state.userData?.get(idKey(item.Id))
      ?? await readUserData(state.db, user.Id, item), item.OriginalLanguage);
    return [source];
  }
  if (item.SourceType === 'Channel') {
    let sources: DtoMediaSource[] = await readChannelStaticMediaSources(item, options);
    if (sources.length) {
      if (user) {
        sources = await visibleChannelSources(item, sources, state, user, options);
        if (sources.length) {
          const data = state.userData?.get(idKey(item.Id)) ?? await readUserData(state.db, user.Id, item);
          const originalLanguage = inheritedOriginalLanguage(item, state.byId);
          for (const source of sources) {
            selectDefaultTracks(source, item, user, data, originalLanguage);
            if (item.MediaType === 'Audio') source.SupportsTranscoding = viewerPolicy(user).EnableAudioPlaybackTranscoding === true;
            else if (item.MediaType === 'Video') {
              const policy = viewerPolicy(user);
              source.SupportsTranscoding = policy.EnableVideoPlaybackTranscoding === true;
              source.SupportsDirectStream = policy.EnablePlaybackRemuxing === true;
            }
          }
        }
        sources = await orderResumableMediaSource(item, sources, state, user);
      }
      // Channel's nonempty cache returns before BaseItem's version-source sort.
      return sources;
    }
  }
  const versions = mediaVersions(item, state);
  const names = versions.flatMap(({ item }) => isFileSource(item) && item.Path ? [sourceFileName({ Path: item.Path })] : []);
  const prefix = names.length > 1 ? commonVersionPrefix(names) : null;
  const sources: Awaited<ReturnType<typeof mediaSource>>[] = [];
  for (const version of versions) {
    if (user && !sameId(version.item.Id, item.Id) && !await state.library!.isItemVisible(version.item, user, state)) continue;
    sources.push(await mediaSource(version.item, item, version.type, prefix, state, user, options, enablePathSubstitution, projection));
  }
  // BaseItem.GetMediaSources keeps static versions in the detail DTO, but
  // marks the whole set as placeholders while the queried video is growing.
  // Playback negotiation then retains only the live recording provider.
  if (VIDEO_TYPES.has(item.Type) && options.activeRecordingInfo?.(item)) {
    for (const source of sources) source.Type = 'Placeholder';
  }
  sortMediaSources(sources, dtoId(item.Id));
  return user ? orderResumableMediaSource(item, sources, state, user) : sources;
}

async function orderResumableMediaSource<Source extends DtoMediaSource>(item: DtoItem, sources: Source[], state: Pick<MediaSourceReadState, 'byId' | 'links' | 'db' | 'userData'>, user: DtoViewer) {
  if (VIDEO_TYPES.has(item.Type) && sources.length > 1) {
    const versions = new Map(mediaVersions(item, state).map(entry => [idKey(entry.item.Id), entry.item]));
    if (versions.size < 2) return sources;
    let resume: { source: Source; data: UserDataState } | undefined;
    for (const source of sources) {
      const version = versions.get(String(source.Id ?? '').toLowerCase());
      if (!version) continue;
      const data = state.userData?.get(idKey(version.Id)) ?? await readUserData(state.db, user.Id, version);
      if (data.PlaybackPositionTicks > 0n && (!resume || dateTicks(data.LastPlayedDate) > dateTicks(resume.data.LastPlayedDate))) resume = { source, data };
    }
    if (resume && !nonemptyId(item.PrimaryVersionId) && sources[0] !== resume.source) sources = [resume.source, ...sources.filter(source => source !== resume.source)];
  }
  return sources;
}

type UserDataProjectionItem = UserDataItem & { SupportsUserDataFromChildren?: boolean; IsAccessedByName?: boolean };
type UserDataProjectionState = Pick<DtoState, 'db' | 'links' | 'byId' | 'userData' | 'folderStats' | 'linkedChildrenByParent' | 'visible' | 'isPlayed'> & {
  countableLeaves?(item: UserDataProjectionItem, options: { mergePresentationKey: boolean }): readonly DtoItem[];
  descendants(item: UserDataProjectionItem): readonly DtoItem[];
};
const nonCountingFolders: ReadonlySet<unknown> = new Set(['BasePluginFolder', 'CollectionFolder', 'UserView', 'UserRootFolder', 'Channel']);

const supportsUserDataFromChildren = (item: UserDataProjectionItem) => {
  if (!item.IsFolder) return false;
  if (item.SupportsUserDataFromChildren !== undefined) return item.SupportsUserDataFromChildren === true;
  const type = item.Type;
  if (nonCountingFolders.has(type)) return false;
  if (item.SourceType != null && item.SourceType !== 0 && item.SourceType !== 'Library') return false;
  if (type != null && NAME_TYPES.has(type)) {
    if (type !== 'MusicArtist') return false;
    if (item.IsAccessedByName ?? !nonemptyId(item.ParentId)) return false;
  }
  return true;
};

const userDataLeaves = (item: UserDataProjectionItem, state: UserDataProjectionState) => state.countableLeaves?.(item, {
  mergePresentationKey: !state.linkedChildrenByParent?.has(idKey(item.Id))
})
  ?? state.descendants(item).filter(entry => !entry.IsFolder && !entry.IsVirtualItem && state.visible(entry));

export async function projectUserData(item: UserDataProjectionItem, state: UserDataProjectionState, user: DtoViewer, ownData: UserDataState | null = null) {
  const dto = userDataDto(item, ownData ?? state.userData?.get(idKey(item.Id)) ?? await readUserData(state.db, user.Id, item));
  const type = item.Type;
  if (type != null && VIDEO_TYPES.has(type) && !nonemptyId(item.PrimaryVersionId)) {
    const versions = mediaVersions(item, state).map(entry => entry.item);
    if (versions.length > 1) {
      let winner: { version: UserDataProjectionItem; data: UserDataState } | undefined;
      for (const version of versions) {
        const data = state.userData?.get(idKey(version.Id)) ?? await readUserData(state.db, user.Id, version);
        if ((data.PlaybackPositionTicks > 0n || data.Played)
          && (!winner || dateTicks(data.LastPlayedDate ?? MIN_DATE) > dateTicks(winner.data.LastPlayedDate ?? MIN_DATE))) winner = { version, data };
      }
      if (winner) {
        const winnerDto = userDataDto(winner.version, winner.data);
        dto.Played ||= winner.data.Played;
        if (dateTicks(winner.data.LastPlayedDate ?? MIN_DATE) > dateTicks(dto.LastPlayedDate ?? MIN_DATE)) dto.LastPlayedDate = winnerDto.LastPlayedDate;
        if (!sameId(winner.version.Id, item.Id) && winner.data.Played && winner.data.PlaybackPositionTicks <= 0n) {
          dto.PlaybackPositionTicks = 0n;
          dto.PlayedPercentage = null;
        }
      }
    }
  }
  if (supportsUserDataFromChildren(item) && supportsPlayed(item)) {
    const sqlStats = state.folderStats?.get(idKey(item.Id));
    if (sqlStats) {
      dto.UnplayedItemCount = sqlStats.UnplayedItemCount;
      dto.Played = sqlStats.Played;
      dto.PlayedPercentage = sqlStats.PlayedPercentage;
      return dto;
    }
    const children = userDataLeaves(item, state);
    const played = children.filter(entry => state.isPlayed(entry)).length;
    dto.UnplayedItemCount = children.length - played;
    dto.Played = played === children.length;
    if (children.length) dto.PlayedPercentage = played / children.length * 100;
  }
  return dto;
}

function publicItemKind(item: DtoItem) {
  return item.IsFolder && item.SourceType === 'Channel' && !['Channel', 'Season', 'Series'].includes(item.Type) ? 'ChannelFolderItem'
    : item.Type === 'PlaylistsFolder' ? 'ManualPlaylistsFolder'
      : item.Type === 'LiveTvProgram' ? 'Program' : item.Type === 'LiveTvChannel' ? 'TvChannel' : item.Type;
}

const rotatedPictureOrientations: ReadonlySet<unknown> = new Set(['LeftBottom', 'LeftTop', 'RightBottom', 'RightTop']);
async function primaryImageAspectRatio(item: DtoItem, primary: DtoImageRow | undefined, options: DtoOptions) {
  if (item.Type === 'Photo' && primary) {
    let size: Pick<DtoImageRow, 'Width' | 'Height'> | null | undefined;
    if (!/^http/iu.test(primary.Path ?? '')) try {
      size = options.getImageDimensions ? await options.getImageDimensions(item, primary) : primary;
    } catch (error) { options.logger?.error?.(error, 'Could not read the primary image dimensions.'); }
    if (size?.Width != null && size.Height != null && size.Width > 0 && size.Height > 0) return size.Width / size.Height;
    const rotated = rotatedPictureOrientations.has(item.Orientation);
    const width = item.Width === undefined ? NaN : Number(item.Width);
    const height = item.Height === undefined ? NaN : Number(item.Height);
    return item.Width !== 0 && item.Height !== 0 ? rotated ? height / width : width / height : 0;
  }
  if (primary?.Width != null && primary.Height != null && primary.Width > 0 && primary.Height > 0) return primary.Width / primary.Height;
}

export interface SearchHint {
  ItemId: string;
  Id: string;
  Name?: OptionalText;
  Type: string;
  MediaType?: OptionalText;
  IndexNumber?: number | null;
  ParentIndexNumber?: number | null;
  ProductionYear?: number | null;
  RunTimeTicks?: bigint | number | null;
  EndDate?: string;
  StartDate?: string;
  IsFolder?: boolean;
  Artists?: readonly (string | null)[] | null;
  ChannelId: string | null;
  ChannelName?: OptionalText;
  PrimaryImageTag?: string;
  PrimaryImageAspectRatio?: number;
  ThumbImageTag?: string;
  ThumbImageItemId?: string;
  BackdropImageTag?: string;
  BackdropImageItemId?: string;
  Series?: OptionalText;
  Status?: string | number | null;
  AlbumArtist?: OptionalText;
  Album?: OptionalText;
  AlbumId?: string;
}
export async function projectSearchHints(items: readonly DtoItem[], state: DtoState, options: DtoOptions, signal?: AbortSignal) {
  const entries = items.map(item => {
    const parents: readonly DtoItem[] = parentChainForItem(item, state);
    return { item, parents };
  });
  const images = uniqueItems(entries.flatMap(({ item, parents }) => [item, ...parents]));
  for (let offset = 0; offset < images.length; offset += 128) {
    await prefetchImageRows(state, images.slice(offset, offset + 128), signal);
  }
  const output: SearchHint[] = [];
  for (const { item, parents } of entries) {
    signal?.throwIfAborted();
    const id = dtoId(item.Id);
    const hint: SearchHint = { ItemId: id, Id: id, Name: item.Name, Type: publicItemKind(item), MediaType: item.MediaType,
      IndexNumber: item.IndexNumber, ParentIndexNumber: item.ParentIndexNumber, ProductionYear: item.ProductionYear,
      RunTimeTicks: item.RunTimeTicks, EndDate: dateText(item.EndDate), IsFolder: item.IsFolder ? true : undefined,
      Artists: [], ChannelId: nonemptyId(item.ChannelId) ? dtoId(item.ChannelId) : null };
    if (hint.ChannelId) hint.ChannelName = state.byId.get(idKey(item.ChannelId))?.Name;
    const tag = (owner: DtoItem, image: DtoImageRow) => md5Guid(`${owner.Path ?? ''}${dateTicks(image.DateModified)}`);
    const primary = (await itemImageRows(state, item)).find(row => row.ImageType === 0);
    if (primary) {
      hint.PrimaryImageTag = tag(item, primary);
      hint.PrimaryImageAspectRatio = await primaryImageAspectRatio(item, primary, options);
    }
    for (const [type, candidates] of [
      ['Thumb', item.Type === 'Episode' ? [item, ...parents.filter(parent => parent.Type === 'Series'), ...parents] : [item, ...parents]],
      ['Backdrop', [item, ...parents]],
    ] as const) {
      for (const owner of candidates) {
        const image = (await itemImageRows(state, owner)).find(row => itemImageTypes[row.ImageType] === type);
        if (!image) continue;
        hint[`${type}ImageTag`] = tag(owner, image);
        hint[`${type}ImageItemId`] = dtoId(owner.Id);
        break;
      }
    }
    if (['Episode', 'Season', 'AudioBook', 'Book'].includes(item.Type)) hint.Series = item.SeriesName;
    else if (item.Type === 'Series') hint.Status = item.Status;
    else if (item.Type === 'LiveTvProgram') hint.StartDate = dateText(item.StartDate);
    else if (item.Type === 'MusicAlbum') {
      hint.Artists = item.Artists;
      hint.AlbumArtist = item.AlbumArtist ?? item.AlbumArtists?.[0];
    } else if (item.Type === 'Audio') {
      hint.Artists = item.Artists;
      hint.AlbumArtist = item.AlbumArtists?.[0];
      const album = parents.find(parent => parent.Type === 'MusicAlbum');
      hint.Album = album ? album.Name : item.Album;
      if (album) hint.AlbumId = dtoId(album.Id);
    }
    output.push(withNativeNulls(hint, ['ChannelId']));
  }
  return output;
}

function attachActiveRecording(dto: ItemDto, { timer, channel }: ActiveRecordingInfo) {
  const tagged = (name: string) => timer.Tags?.some(tag => ordinalIgnoreCaseEquals(tag, name)) ?? false;
  dto.Type = 'Recording';
  dto.CanDownload = false;
  dto.RunTimeTicks = null;
  if (dto.SeriesName) dto.Name = dto.SeriesName;
  dto.TimerId = timer.Id ? timerId(timer.Id) : undefined;
  dto.SeriesTimerId = timer.SeriesTimerId ? timerId(timer.SeriesTimerId) : undefined;
  Object.assign(dto, timerDates(timer));
  dto.Status = String(timer.Status);
  dto.EpisodeTitle = timer.EpisodeTitle;
  dto.IsRepeat = timer.IsRepeat;
  dto.IsMovie = timer.IsMovie;
  dto.IsSeries = timer.IsSeries;
  dto.IsSports = tagged('Sports');
  dto.IsLive = tagged('Live');
  dto.IsNews = tagged('News');
  dto.IsKids = tagged('Kids');
  dto.IsPremiere = tagged('Premiere');
  // Match LiveTvManager.AddInfoToRecordingDto, including its integer division
  // by padded end ticks before multiplication. This is not a duration ratio.
  const start = dateTicks(timer.StartDate) - BigInt(timer.PrePaddingSeconds) * 10000000n;
  const end = dateTicks(timer.EndDate) + BigInt(timer.PostPaddingSeconds) * 10000000n;
  dto.CompletionPercentage = Number((dateTicks(new Date().toISOString()) - start) / end * 100n);
  dto.ChannelName = channel.Name;
  const primary = channel.ImageInfos?.find(image => image.Type === 'Primary' || image.Type === 0);
  if (primary) dto.ChannelPrimaryImageTag = imageTagAndBlurHash({}, channel, { ImageType: 0, DateModified: primary.DateModified });
}

const audioTypes: Readonly<Record<string, string | undefined>> = Object.fromEntries(
  ['Mono', 'Stereo', 'Dolby', 'DolbyDigital', 'Thx', 'Atmos'].map((value, index) => [index, value]));
export async function projectItem<State extends ScopedDtoState<State>>(item: DtoItem, state: State, user: DtoUserOption, selected: DtoSelection, options: DtoOptions): Promise<ItemDto> {
  const has = (field: string) => selected.fields.has(field.toLowerCase());
  const dto: ItemDto = { Name: item.Name, ServerId: options.serverId, Id: dtoId(item.Id), Container: item.Container, EndDate: dateText(item.EndDate), IndexNumber: item.IndexNumber, ParentIndexNumber: item.ParentIndexNumber,
    MediaType: item.MediaType, CriticRating: item.CriticRating, OfficialRating: item.OfficialRating, OriginalLanguage: item.OriginalLanguage,
    PremiereDate: dateText(item.PremiereDate), ProductionYear: item.ProductionYear, RunTimeTicks: item.RunTimeTicks,
    Type: publicItemKind(item),
    ImageBlurHashes: new Map(), ChannelId: nonemptyId(item.ChannelId) ? dtoId(item.ChannelId) : null };
  if (item.Type !== 'LiveTvProgram') dto.LocationType = item.LocationType;
  if (item.Type === 'LiveTvProgram') {
    dto.StartDate = dateText(item.StartDate);
    Object.assign(dto, state.dtoProgramRecordingInfo?.get(idKey(item.Id)));
    dto.EpisodeTitle = item.EpisodeTitle;
    for (const field of ['IsRepeat', 'IsMovie', 'IsSeries', 'IsSports', 'IsLive', 'IsNews', 'IsKids', 'IsPremiere'] as const) {
      if (item[field]) dto[field] = true;
    }
    if (has('ChannelInfo') || has('ChannelImage')) {
      const channel = state.byId.get(idKey(item.ChannelId));
      if (channel?.Type === 'LiveTvChannel') {
        dto.ChannelName = channel.Name;
        dto.ChannelNumber = channel.Number;
        dto.MediaType = channel.MediaType;
        if (has('ChannelImage')) {
          const primary = (await itemImageRows(state, channel)).find(row => row.ImageType === 0);
          if (primary) dto.ChannelPrimaryImageTag = md5Guid(`${channel.Path ?? ''}${dateTicks(primary.DateModified)}`);
        }
      }
    }
  }
  if (item.Type === 'LiveTvChannel') {
    dto.Number = item.Number; dto.ChannelNumber = item.Number; dto.ChannelType = item.ChannelType;
    if (selected.addCurrentProgram !== false) dto.CurrentProgram = state.dtoCurrentPrograms?.get(idKey(item.Id));
  }
  if (item.IsFolder || VIDEO_TYPES.has(item.Type) || ['Audio', 'AudioBook', 'LiveTvChannel'].includes(item.Type)) dto.IsFolder = item.IsFolder;
  if (item.SourceType === 'Channel') dto.SourceType = item.SourceType;
  if (item.Audio != null) dto.Audio = audioTypes[String(item.Audio)] ?? item.Audio;
  if (item.CommunityRating != null && item.CommunityRating > 0) dto.CommunityRating = item.CommunityRating;
  if (['Audio', 'AudioBook'].includes(item.Type)) {
    dto.HasLyrics = (await itemStreamRows(state, item)).some(row => row.StreamType === 5);
  }
  if (['Audio', 'AudioBook', 'MusicAlbum', 'MusicVideo'].includes(item.Type)) {
    const artists = item.Artists;
    dto.Artists = artists;
    const albumArtists = item.Type === 'MusicVideo' ? [] : item.AlbumArtists;
    if (artists == null) throw new TypeError('item.Artists is not iterable');
    if (albumArtists == null) throw new TypeError('albumArtists is not iterable');
    const namedArtist = (value: string | null): value is string => value != null && !!clrTrim(value);
    const requestedArtists = [...new Set([...artists, ...albumArtists].filter(namedArtist))];
    const artistsByName = state.getDtoArtists ? await state.getDtoArtists(requestedArtists) : null;
    const names = (values: readonly (string | null)[]): DtoNamedItem[] => [...new Set(values.filter(namedArtist))].flatMap(Name => {
      const artist = artistsByName ? artistsByName.get(Name)?.[0]
        : state.items.find(candidate => candidate.Type === 'MusicArtist' && repositoryCleanName(candidate) === cleanValue(Name));
      return artist ? [{ Name, Id: dtoId(artist.Id) }] : [];
    });
    dto.ArtistItems = names(artists);
    if (item.Type !== 'MusicVideo') {
      dto.AlbumArtist = albumArtists[0];
      dto.AlbumArtists = names(albumArtists);
    }
  }
  if (item.IsPlaceHolder) dto.IsPlaceHolder = true;
  if (item.LUFS != null) dto.NormalizationGain = Math.fround(-18 - Math.fround(item.LUFS));
  else if (item.NormalizationGain != null) dto.NormalizationGain = item.NormalizationGain;
  for (const field of ['Overview', 'OriginalTitle', 'CustomRating', 'ForcedSortName'] as const) if (has(field)) dto[field] = item[field];
  if (has('Path')) dto.Path = hasFileProtocol(item) ? substitutePath(item.Path, options.configuration?.PathSubstitutions) : item.Path;
  if (has('SortName')) dto.SortName = metadataSortName(item, options);
  if (has('DateCreated')) dto.DateCreated = dateText(item.DateCreated ?? MIN_DATE);
  if (has('Tags')) dto.Tags = item.Tags;
  if (has('Taglines')) dto.Taglines = item.Tagline ? [item.Tagline] : [];
  if (has('ProviderIds')) {
    if (item.ProviderIds == null) throw new TypeError('Cannot convert undefined or null to object');
    dto.ProviderIds = new Map(Object.entries(item.ProviderIds));
  }
  if (has('ParentId')) {
    // DtoService reads the virtual BaseItem.DisplayParentId getter. Episode
    // and Season override it; UserView's serialized field hides it instead.
    const parentId = item.Type === 'Episode' ? item.SeasonId
      : item.Type === 'Season' ? item.SeriesId : item.ParentId;
    dto.ParentId = nonemptyId(parentId) ? dtoId(parentId) : null;
  }
  if (has('RemoteTrailers')) dto.RemoteTrailers = item.RemoteTrailers ?? [];
  if (has('Genres')) {
    dto.Genres = item.Genres;
    dto.GenreItems = item.Genres.filter(Name => Name !== '').map(Name => ({
      Name,
      Id: byNameId(state, options, ['Audio', 'AudioBook', 'MusicVideo', 'MusicAlbum', 'MusicArtist'].includes(item.Type) ? 'MusicGenre' : 'Genre', Name),
    }));
  }
  if (has('Studios')) dto.Studios = item.Studios.filter(Name => Name !== '')
    .map(Name => ({ Name, Id: byNameId(state, options, 'Studio', Name) }));
  if (has('Settings')) Object.assign(dto, { LockedFields: (await relationRows(state, item, 'metadataFieldRowsByItem',
    ItemId => state.db.rows('BaseItemMetadataFields', { where: { ItemId } }))).map(entry => metadataFieldName(entry.Id)), LockData: item.IsLocked,
    ForcedSortName: item.ForcedSortName, PreferredMetadataLanguage: item.PreferredMetadataLanguage, PreferredMetadataCountryCode: item.PreferredMetadataCountryCode });
  if (has('DisplayPreferencesId')) dto.DisplayPreferencesId = ['Folder', 'CollectionFolder'].includes(item.Type) ? dtoId(item.Id) : md5Guid(item.NativeType);
  if (has('Etag')) dto.Etag = md5Guid(String(dateTicks(item.DateLastSaved)));
  if (has('ExternalUrls')) dto.ExternalUrls = projectExternalUrls(item, state, options);
  if (has('CanDownload')) dto.CanDownload = canDownloadItem(item, user);
  if (has('EnableMediaSourceDisplay')) dto.EnableMediaSourceDisplay = item.EnableMediaSourceDisplay ?? true;
  if (has('MediaSources') && (VIDEO_TYPES.has(item.Type) || ['Audio', 'AudioBook', 'LiveTvChannel'].includes(item.Type))) {
    dto.MediaSources = await mediaSources(item, state, user, options, true);
    for (const source of dto.MediaSources) {
      if (!source.Container?.includes(',')) continue;
      const containers = source.Container.split(',');
      const extension = source.Path ? containerExtension(containerExtension(source.Path)).replace(/^\.+/u, '') : '';
      source.Container = extension && containers.some(container => ordinalIgnoreCaseKey(container) === ordinalIgnoreCaseKey(extension)) ? extension : containers[0];
    }
  }
  if (has('MediaStreams') && item.Type === 'LiveTvChannel') dto.MediaStreams = [];
  else if (has('MediaStreams') && (VIDEO_TYPES.has(item.Type) || ['Audio', 'AudioBook'].includes(item.Type))) {
    if (item.SourceType === 'Channel') {
      const sources = dto.MediaSources?.length ? dto.MediaSources : await mediaSources(item, state, null, options, true);
      const primary = sources[0];
      if (!primary) dto.MediaStreams = [];
      else {
        const streams = primary.MediaStreams;
        if (streams == null) throw Object.assign(new TypeError("Value cannot be null. (Parameter 'source')"), { status: 400, statusCode: 400 });
        dto.MediaStreams = [...streams];
      }
    } else dto.MediaStreams = dto.MediaSources?.find(source => sameId(source.Id, item.Id))?.MediaStreams ?? await projectedStreams(state, item, options);
  }
  if (VIDEO_TYPES.has(item.Type)) {
    if (item.HasSubtitles) dto.HasSubtitles = true;
    Object.assign(dto, { VideoType: item.VideoType ?? 'VideoFile', Video3DFormat: item.Video3DFormat, IsoType: item.IsoType, ExtraType: extraType(item), AspectRatio: item.AspectRatio });
    if (item.AdditionalParts?.length) dto.PartCount = item.AdditionalParts.length + 1;
    if (has('MediaSourceCount')) {
      let count: number;
      if (!user || !nonemptyId(item.PrimaryVersionId) && !item.LinkedAlternateVersions?.length && !versionChildren(item, state, 2).length) count = mediaSourceCount(item, state);
      else {
        count = 0;
        for (const entry of mediaVersions(item, state)) if (sameId(entry.item.Id, item.Id)
          || await state.library.isItemVisible(entry.item, user, state)) count++;
      }
      if (count !== 1) dto.MediaSourceCount = count;
    }
    if (has('Trickplay')) {
      const rows = await relationRows(state, item, 'trickplayRowsByItem', ItemId => state.db.rows('TrickplayInfos', { where: { ItemId } }));
      dto.Trickplay = new Map(rows.length ? [[dtoId(item.Id), new Map(rows.map(({ ItemId, ...row }) => [String(row.Width), row]))]] : []);
    }
  }
  if (has('Chapters')) {
    // ChapterRepository uses the stored base item path even when Path is omitted or substituted in the DTO.
    const basePath = repositoryValue(item, 'Path') ?? '';
    const chapters = await relationRows(state, item, 'chapterRowsByItem', ItemId => state.db.rows('Chapters', {
      where: { ItemId }, orderBy: [{ column: 'StartPositionTicks' }, { column: 'ChapterIndex' }],
    }));
    dto.Chapters = chapters.map(row => ({
      // Emby inserts timed markers into this array before rendering scene thumbnails.
      ...(selected.includeChapterIndex && { ChapterIndex: row.ChapterIndex }),
      StartPositionTicks: row.StartPositionTicks, Name: row.Name, ImagePath: row.ImagePath,
      ImageDateModified: dateText(row.ImageDateModified ?? MIN_DATE),
      ImageTag: row.ImagePath ? md5Guid(`${basePath}${dateTicks(row.ImageDateModified)}`) : undefined,
    }));
  }
  if (has('LocalTrailerCount') || has('SpecialFeatureCount')) {
    const owner = { Id: item.Id, NativeType: item.NativeType, PrimaryVersionId: item.PrimaryVersionId ?? null };
    const counts = (await prefetchOwnedExtraCounts([owner], state)).get(ownedExtraCountKey(owner));
    if (!counts) throw new Error('Missing PostgreSQL count for the selected item extras.');
    if (has('LocalTrailerCount')) dto.LocalTrailerCount = counts.LocalTrailerCount;
    if (has('SpecialFeatureCount')) dto.SpecialFeatureCount = counts.SpecialFeatureCount;
  }
  if (has('ProductionLocations')) {
    const locations = item.ProductionLocations;
    if (locations == null) throw new TypeError(`Cannot read properties of ${locations} (reading 'length')`);
    if (locations.length > 0 || item.Type === 'Movie') dto.ProductionLocations = locations;
  }
  if (has('Width') && item.Width != null && item.Width > 0) dto.Width = item.Width;
  if (has('Height') && item.Height != null && item.Height > 0) dto.Height = item.Height;
  if (has('IsHD') && item.IsHD) dto.IsHD = true;
  if (item.Type === 'Book') dto.SeriesName = item.SeriesName;
  if (item.Type === 'Photo') {
    for (const key of ['CameraMake', 'CameraModel', 'Software', 'ExposureTime', 'FocalLength', 'Aperture', 'ShutterSpeed', 'Latitude', 'Longitude', 'Altitude', 'IsoSpeedRating'] as const) dto[key] = item[key];
    dto.ImageOrientation = item.Orientation;
    let parent = state.byId.get(idKey(item.ParentId));
    const visited = new Set([idKey(item.Id)]);
    while (parent && parent.Type !== 'PhotoAlbum' && !visited.has(idKey(parent.Id))) {
      visited.add(idKey(parent.Id)); parent = state.byId.get(idKey(parent.ParentId));
    }
    if (parent?.Type === 'PhotoAlbum') { dto.Album = parent.Name; dto.AlbumId = dtoId(parent.Id); }
  }
  if (['Series', 'Season', 'Episode'].includes(item.Type)) {
    if (item.SeriesName != null) dto.SeriesName = item.SeriesName;
    if (item.SeasonName != null) dto.SeasonName = item.SeasonName;
    for (const key of ['IndexNumberEnd', 'AirTime', 'Status'] as const) {
      if (item[key] != null) dto[key] = item[key];
    }
    for (const key of item.Type === 'Episode' ? ['SeriesId', 'SeasonId'] as const : item.Type === 'Season' ? ['SeriesId'] as const : []) {
      dto[key] = nonemptyId(item[key]) ? dtoId(item[key]) : null;
    }
    if (item.Type === 'Series') dto.AirDays = item.AirDays ?? [];
    if (has('SeriesStudio') && ['Episode', 'Season'].includes(item.Type)) {
      const series = resolveSeries(item, state.byId);
      if (series) dto.SeriesStudio = series.Studios[0];
    }
    if (has('SpecialEpisodeNumbers')) for (const key of ['AirsBeforeSeasonNumber', 'AirsAfterSeasonNumber', 'AirsBeforeEpisodeNumber'] as const) dto[key] = item[key];
  }
  const rawCollectionType = item.Type === 'PlaylistsFolder' ? 'playlists' : item.CollectionType ?? (item.Type === 'UserView' ? item.ViewType : null);
  if (rawCollectionType != null) dto.CollectionType = typeof rawCollectionType === 'number' && collectionType(item) === String(rawCollectionType)
    ? rawCollectionType : collectionType({ CollectionType: rawCollectionType });
  if (item.DisplayOrder != null) dto.DisplayOrder = item.DisplayOrder;
  if (has('People')) {
    dto.People = await projectPeople(item, state, user, options);
  }
  const images = selected.enableImages || has('PrimaryImageAspectRatio') ? await itemImageRows(state, item) : [];
  const imageEnabled = (type: string) => selected.enableImages && selected.imageTypeLimit > 0 && selected.imageTypes.some(name => name.toLowerCase() === type.toLowerCase());
  const imageTag = (row: DtoImageRow) => md5Guid(`${item.Path ?? ''}${dateTicks(row.DateModified)}`);
  if (selected.enableImages) dto.ImageTags = new Map();
  if (imageEnabled('Backdrop')) dto.BackdropImageTags = [];
  for (const row of images) {
    const type = itemImageTypes[row.ImageType];
    if (!type || !imageEnabled(type) || type === 'Chapter') continue;
    const tag = imageTag(row);
    if (type === 'Backdrop') {
      const tags = dto.BackdropImageTags ??= [];
      if (tags.length >= selected.imageTypeLimit) continue;
      tags.push(tag);
    } else (dto.ImageTags ??= new Map()).set(type, tag);
    if (row.Blurhash?.length) {
      let hashes = dto.ImageBlurHashes.get(type);
      if (!hashes) dto.ImageBlurHashes.set(type, hashes = new Map());
      hashes.set(tag, Buffer.from(row.Blurhash).toString('utf8'));
    }
  }
  if (has('PrimaryImageAspectRatio')) {
    const ratio = await primaryImageAspectRatio(item, images.find(row => row.ImageType === 0), options);
    if (ratio !== undefined) dto.PrimaryImageAspectRatio = ratio;
  }
  await addInheritedImages(dto, item, state, selected, options, parent => itemImageRows(state, parent));
  if (['Audio', 'AudioBook'].includes(item.Type)) {
    dto.Album = item.Album;
    dto.ExtraType = extraType(item);
    let parent = state.byId.get(idKey(item.ParentId));
    const visited = new Set([idKey(item.Id)]);
    while (parent && parent.Type !== 'MusicAlbum' && !visited.has(idKey(parent.Id))) {
      visited.add(idKey(parent.Id)); parent = state.byId.get(idKey(parent.ParentId));
    }
    if (parent?.Type === 'MusicAlbum') {
      dto.AlbumId = dtoId(parent.Id);
      dto.AlbumPrimaryImageTag = await imageTagAndHash(dto, parent, state);
      if (parent.LUFS != null) dto.AlbumNormalizationGain = Math.fround(-18 - Math.fround(parent.LUFS));
      else if (parent.NormalizationGain != null) dto.AlbumNormalizationGain = parent.NormalizationGain;
    }
  }
  if (user) {
    if (has('PlayAccess')) dto.PlayAccess = viewerPolicy(user).EnableMediaPlayback === true ? 'Full' : 'None';
    if (selected.enableUserData) {
      dto.UserData = await projectUserData(item, state, user);
      if (supportsUserDataFromChildren(item)) {
        const sqlStats = state.folderStats?.get(idKey(item.Id));
        if (has('RecursiveItemCount')) dto.RecursiveItemCount = sqlStats?.RecursiveItemCount ?? userDataLeaves(item, state).length;
      }
    }
    if (item.IsFolder) {
      if ((item.SourceType == null || item.SourceType === 'Library' || item.SourceType === 0)
        && ['MusicAlbum', 'Season', 'Playlist'].includes(item.Type)) {
        if (dto.RecursiveItemCount != null && dto.RecursiveItemCount > 0) dto.ChildCount = dto.RecursiveItemCount;
        const linkedCount = state.dtoLinkedChildCounts?.get(idKey(item.Id)) ?? failureProperty(item.LinkedChildren, 'length');
        if (typeof linkedCount === 'number' && linkedCount > 0) dto.ChildCount ??= linkedCount;
      }
      if ((item.SourceType == null || item.SourceType === 'Library' || item.SourceType === 0)
        && has('ChildCount') && dto.ChildCount === undefined) dto.ChildCount = state.getChildCount
        ? await state.getChildCount(item) : state.children(item).filter(state.visible).length;
      if (has('CumulativeRunTimeTicks')) dto.CumulativeRunTimeTicks = item.RunTimeTicks;
      if (has('DateLastMediaAdded')) {
        const freshFolder = item === state.transientUserRoot || item.Type === 'UserView' && state.newUserView?.(item);
        dto.DateLastMediaAdded = dateText(freshFolder && repositoryValue(item, 'DateLastMediaAdded') == null
          ? undefined : item.DateLastMediaAdded ?? MIN_DATE);
      }
    }
  }
  if (has('ItemCounts')) {
    const counts = state.dtoItemCounts?.get(idKey(item.Id)) ?? await state.getItemCounts?.(item);
    if (counts) Object.assign(dto, counts);
  }
  if (item.SourceType === 'Channel') {
    if (!nonemptyId(item.ChannelId)) throw Object.assign(new TypeError("Guid can't be empty (Parameter 'id')"), { status: 400, statusCode: 400 });
    await prefetchChannelNames([item], state);
    dto.ChannelName = state.dtoChannelNames?.get(idKey(item.ChannelId));
  }
  // Native evaluates AttachBasicFields (including ChannelName) before its
  // virtual CanDelete and user authorization callbacks.
  if (has('CanDelete')) dto.CanDelete = await canDeleteItem(item, user, {
    collectionFolders: options.collectionFolders ?? (() => state.library.getCollectionFolders(item, state)), isActiveRecording: options.isActiveRecording, precomputedFolders: selected.precomputedDeleteFolders !== false,
    channelCanDelete: state.channelCanDelete,
  });
  const recording = options.activeRecordingInfo?.(item);
  if (recording) attachActiveRecording(dto, recording);
  withNativeFloats(dto, ['CriticRating', 'CommunityRating', 'NormalizationGain', 'AlbumNormalizationGain']);
  return withNativeNulls(dto, ['ChannelId', ...(has('ParentId') ? ['ParentId'] : []),
    ...(item.Type === 'Episode' ? ['SeasonId', 'SeriesId'] : item.Type === 'Season' ? ['SeriesId'] : [])]);
}
