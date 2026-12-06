import { idKey } from './records.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { clrTrim } from '../metadata/whitespace.js';
import type { PersistenceDatabase } from '../database/postgres-persistence-query.js';
import {
  replacePostgresItemAncestors,
  replacePostgresItemProviderIds,
  replacePostgresItemValues,
} from './postgres-item-relation-mutation.js';
import type { DesiredItemValue } from './postgres-item-relation-mutation.js';

type EntityType = { Type?: unknown; NativeType?: unknown };
type ItemList = readonly (string | null | undefined)[] | null;
type RelationSource = { Id?: string | null; Tags?: ItemList };
type RelationItem = EntityType & RelationSource & { SeasonId?: string | null };
export type ItemRelationSources = { parents?: readonly RelationSource[]; collectionFolders?: readonly RelationSource[] };
type SaveRelations = { ancestorIds: string[] | null; inheritedTags: string[] };

const inheritedTagsType = 6;
const itemType = (item: EntityType | null | undefined) => String(item?.Type ?? item?.NativeType ?? '').split('.').at(-1) ?? '';
const noAncestors = new Set(['Person', 'Genre', 'MusicGenre', 'Studio', 'Year', 'LiveTvProgram']);
const artists = new Set(['Audio', 'AudioBook', 'MusicAlbum', 'MusicVideo']);
const albumArtists = new Set(['Audio', 'AudioBook', 'MusicAlbum']);
export const itemSupportsAncestors = (item: EntityType | null | undefined) => !noAncestors.has(itemType(item));
export const itemHasArtist = (item: EntityType | null | undefined) => artists.has(itemType(item));
export const itemHasAlbumArtist = (item: EntityType | null | undefined) => albumArtists.has(itemType(item));

export function requireNativeList<Value>(value: Value | null | undefined, parameterName = 'source'): Value | [] {
  if (value === null) throw Object.assign(new TypeError(`Value cannot be null. (Parameter '${parameterName}')`),
    { status: 500 });
  return value ?? [];
}

export function itemSaveRelations(item: RelationItem, { parents = [], collectionFolders = [] }: ItemRelationSources = {}): SaveRelations {
  // DisplayParentId is a query scope, not an ancestor. The collection folders
  // must come from LibraryManager.GetCollectionFolders' parent/owner/path walk.
  const sources = [...parents, ...collectionFolders];
  const ids = new Map<string, string>();
  for (const source of sources) if (source?.Id != null && !ids.has(idKey(source.Id))) ids.set(idKey(source.Id), source.Id);
  if (itemType(item) === 'Episode' && item.SeasonId && idKey(item.SeasonId) !== '00000000000000000000000000000000'
    && !ids.has(idKey(item.SeasonId))) ids.set(idKey(item.SeasonId), item.SeasonId);
  const tags = new Map<string, string>();
  for (const source of [item, ...sources]) for (const tag of requireNativeList(source.Tags, 'collection')) {
    if (tag == null) continue;
    if (typeof tag !== 'string') throw new TypeError('Native inherited tags must be strings.');
    const key = ordinalIgnoreCaseKey(tag);
    if (!tags.has(key)) tags.set(key, tag);
  }
  return { ancestorIds: itemSupportsAncestors(item) ? [...ids.values()] : null,
    inheritedTags: [...tags.values()].filter(tag => clrTrim(tag) !== '') };
}

export async function persistItemProviderIds(db: PersistenceDatabase,
  item: { Id: string; ProviderIds?: Readonly<Record<string, unknown>> | null }, { knownEmpty = false } = {}) {
  const entries = Object.entries(item.ProviderIds ?? {});
  if (entries.length || !knownEmpty) await replacePostgresItemProviderIds(db, item.Id, entries);
}

// Call within the item's creation/update transaction. Native SaveItems applies
// these relations immediately on CreateItem and recomputes them on every save.
export async function persistItemRelations(db: PersistenceDatabase, item: RelationItem & {
  Id: string; Genres?: ItemList; Studios?: ItemList; Artists?: ItemList; AlbumArtists?: ItemList;
}, {
  parents = [], collectionFolders = [], preparedRelations, knownEmptyValueLinks = false,
}: ItemRelationSources & { preparedRelations?: SaveRelations; knownEmptyValueLinks?: boolean } = {}) {
  const relations = preparedRelations ?? itemSaveRelations(item, { parents, collectionFolders });
  const requestedIds = new Map((relations.ancestorIds ?? []).map(id => [idKey(id), id]));
  const ancestorIds = relations.ancestorIds == null ? null
    : await replacePostgresItemAncestors(db, item.Id, [...requestedIds.values()]);
  const typedValues = (type: number, values: readonly (string | null | undefined)[]) =>
    values.map((value): [type: number, value: string | null | undefined] => [type, value]);
  const candidates = [
    ...(itemHasArtist(item) ? typedValues(0, requireNativeList(item.Artists)) : []),
    ...(itemHasAlbumArtist(item) ? typedValues(1, requireNativeList(item.AlbumArtists)) : []),
    ...typedValues(2, requireNativeList(item.Genres)),
    ...typedValues(3, requireNativeList(item.Studios)),
    ...typedValues(4, requireNativeList(item.Tags)),
    ...typedValues(inheritedTagsType, relations.inheritedTags),
  ];
  const desiredValues = candidates.filter((entry): entry is DesiredItemValue => entry[1] != null && clrTrim(entry[1]) !== '');
  if (desiredValues.length || !knownEmptyValueLinks) await replacePostgresItemValues(db, item.Id, desiredValues);
  return { ancestorIds, inheritedTags: relations.inheritedTags };
}
