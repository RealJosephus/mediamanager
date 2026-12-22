import path from 'node:path';
import { normalizeSortNameFilter } from './sort-name-filter.js';
import { lowerInvariant } from '../core/identity.js';
import { clrTrim } from '../metadata/whitespace.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { idKey, nonemptyId, repositoryValue, NAME_TYPES } from './records.js';
import { nativePathWithin } from './native-path.js';
import { collectionFoldersForItem } from './collection-membership.js';
import type { CollectionState } from './collection-membership.js';
import { visibleItem } from './permissions.js';
import { binaryCompare } from './query.js';
import type { ItemSortConfiguration, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import type { LibraryAccessUser, LibraryVisibilityOptions } from './permissions.js';
import type { NativeItemEntity } from './native-item-entity.js';
import type { ServerConfigurationValues } from '../core/server-configuration-store.js';

export type BoxSetCollapseQuery = Omit<PostgresItemQuery, 'sortby'> & { sortby?: readonly string[] | null };
type BoxSetCollapseOptions = {
  parent?: NativeItemEntity | null;
  user?: LibraryAccessUser | null;
  configuration?: Partial<Pick<ServerConfigurationValues, 'EnableGroupingMoviesIntoCollections' | 'EnableGroupingShowsIntoCollections'>>;
  repository?: boolean;
};
type BoxSetState = Parameters<typeof visibleItem>[2] & {
  children(parent: NativeItemEntity): readonly NativeItemEntity[];
  linkedChildrenByParent?: ReadonlyMap<string, readonly NativeItemEntity[]>;
};
type BoxSetUser = LibraryAccessUser | null | undefined;
type NameCriteria = Pick<BoxSetCollapseQuery, 'namestartswith' | 'namestartswithorgreater' | 'namelessthan'>;
type NameOptions = {
  memory?: boolean;
  sortNameFor?(item: NativeItemEntity): string | null | undefined;
  configuration?: ItemSortConfiguration;
};

const excludedParents = new Set(['BoxSet', 'Season', 'MusicAlbum', 'MusicArtist']);
const nullableCriteria = [
  'isfavorite', 'favoriteorlikes', 'likes', 'isplayed', 'isresumable', 'isfolder',
  'hasimdbid', 'hasofficialrating', 'hasoverview', 'hasparentalrating', 'hasspecialfeature', 'hassubtitles',
  'hasthemesong', 'hasthemevideo', 'hastmdbid', 'hastrailer', 'is3d', 'is4k', 'ishd',
  'islocked', 'isplaceholder', 'minindexnumber',
] as const;
const collectionCriteria = [
  'genres', 'genreids', 'imagetypes', 'personids', 'ids', 'studioids', 'videotypes', 'years', 'tags', 'tagids', 'officialratings',
] as const;
const disallowedSorts = new Set(['communityrating', 'criticrating', 'runtime']);
const allowCollapsing = (query: BoxSetCollapseQuery) => !nullableCriteria.some(key => query[key] != null)
  && !collectionCriteria.some(key => query[key]?.length)
  && !clrTrim(query.person ?? '')
  && !query.sortby?.some(value => disallowedSorts.has(value.toLowerCase()));

export function boxSetCollapsePlan(query: BoxSetCollapseQuery, { parent, user, configuration = {}, repository = true }: BoxSetCollapseOptions = {}) {
  // ItemsController overrides the incoming nullable flag for ids and search.
  if (query.ids?.length || clrTrim(query.searchterm ?? '')) return { active: false, types: [] };
  const movies = configuration.EnableGroupingMoviesIntoCollections === true;
  const series = configuration.EnableGroupingShowsIntoCollections === true;
  const requestedTypes = query.includeitemtypes?.map(value => value.toLowerCase()) ?? [];
  const requests = (type: string) => !requestedTypes.length || requestedTypes.includes(type);
  const automatic = user ? movies && requests('movie') || series && requests('series')
    : requests('movie') || requests('series');
  const folderAllows = !excludedParents.has(parent?.Type ?? '') && allowCollapsing(query)
    && (query.collapseboxsetitems ?? automatic);
  const types = [...(movies ? ['Movie'] : []), ...(series ? ['Series'] : [])];
  if (!repository) return { active: Boolean(user && folderAllows && types.length), types };
  // QueryRecursive sets the flag and the type list only when Folder's helper
  // accepts the query. It never clears an explicitly true repository flag when
  // that helper declines; the untouched type list then means all item types.
  return { active: Boolean(folderAllows || query.collapseboxsetitems === true),
    types: folderAllows && !(movies && series) ? types : [] };
}

function parentsByChild(state: Pick<BoxSetState, 'links'>, collections: ReadonlyMap<string, NativeItemEntity>, manualOnly: boolean) {
  const result = new Map<string, NativeItemEntity[]>();
  for (const link of state.links) {
    if (manualOnly && Number(link.ChildType) !== 0) continue;
    const parent = collections.get(idKey(link.ParentId));
    if (!parent) continue;
    const key = idKey(link.ChildId);
    const parents = result.get(key);
    if (parents) parents.push(parent);
    else result.set(key, [parent]);
  }
  return result;
}

export function collapseRepositoryBoxSets(items: readonly NativeItemEntity[], state: Pick<BoxSetState, 'items' | 'links'>, types: readonly string[] = []) {
  const collections = new Map(state.items.filter(item => item.Type === 'BoxSet').map(item => [idKey(item.Id), item]));
  const parents = parentsByChild(state, collections, true);
  const result = new Map<string, NativeItemEntity>();
  for (const item of items) {
    const key = idKey(item.Id);
    if (types.length && !types.includes(item.Type)) {
      result.set(key, item);
      continue;
    }
    const containing = parents.get(key) ?? [];
    if (!containing.length && item.Type !== 'BoxSet') result.set(key, item);
    // A single projection can introduce a parent outside the original query
    // scope. Do not recursively collapse it or re-run child predicates on it.
    for (const collection of containing) result.set(idKey(collection.Id), collection);
  }
  return [...result.values()];
}

function collectionBoxSets(state: BoxSetState, user: BoxSetUser, options: LibraryVisibilityOptions): Map<string, NativeItemEntity> {
  if (!options.programDataPath) return new Map();
  const api = /^[A-Za-z]:[\\/]|^[\\/]{2}/u.test(options.programDataPath) ? path.win32 : path.posix;
  const collectionPath = api.join(options.programDataPath, 'data', 'collections');
  const folder = state.items.filter(item => item.IsFolder
    && state.byId.get(idKey(item.ParentId))?.Type === 'AggregateFolder'
    && nativePathWithin(collectionPath, item.Path))
    .sort((left, right) => binaryCompare(repositoryValue(left, 'SortName'), repositoryValue(right, 'SortName')))[0];
  if (!folder) return new Map();
  const children = [...state.children(folder), ...(state.linkedChildrenByParent?.get(idKey(folder.Id)) ?? [])];
  return new Map(children.filter(item => item.Type === 'BoxSet' && visibleItem(item, user, state, {
    ...options, query: false, checkStandaloneParents: false,
  })).map(item => [idKey(item.Id), item]));
}

export function collapseMemoryBoxSets(items: readonly NativeItemEntity[], state: BoxSetState, user: BoxSetUser,
  options: LibraryVisibilityOptions, types: readonly string[]) {
  const parents = parentsByChild(state, collectionBoxSets(state, user, options), false);
  const localAlternates = new Map<string, string[]>();
  for (const link of state.links) {
    if (Number(link.ChildType) !== 2) continue;
    const key = idKey(link.ParentId);
    const alternates = localAlternates.get(key);
    const child = idKey(link.ChildId);
    if (alternates) alternates.push(child);
    else localAlternates.set(key, [child]);
  }
  const allTypes = types.length === 2;
  const eligible = allTypes ? items : items.filter(item => types.includes(item.Type));
  const result = new Map<string, NativeItemEntity>();
  for (const item of eligible) {
    const key = idKey(item.Id);
    if (item.Type === 'Movie' || item.Type === 'Series') {
      const containing = parents.get(key) ?? [];
      if (containing.length) {
        for (const collection of containing) result.set(idKey(collection.Id), collection);
        continue;
      }
      if (item.Type === 'Movie' && localAlternates.get(key)?.some(id => result.has(id))) continue;
    }
    result.set(key, item);
  }
  return [...result.values(), ...(allTypes ? [] : items.filter(item => !types.includes(item.Type)))];
}

export function filterCollapsedNames(items: readonly NativeItemEntity[], query: NameCriteria,
  { memory = false, sortNameFor = item => item.SortName, configuration = {} }: NameOptions = {}) {
  const token = memory ? ordinalIgnoreCaseKey : lowerInvariant;
  const start = query.namestartswith ?? '';
  const lowerBound = query.namestartswithorgreater ?? '';
  const upperBound = query.namelessthan ?? '';
  const prefix = clrTrim(start) ? token(start) : null;
  const padded = prefix == null ? '' : token(normalizeSortNameFilter(start, configuration));
  const lower = clrTrim(lowerBound) ? token(normalizeSortNameFilter(lowerBound, configuration)) : null;
  const upper = clrTrim(upperBound) ? token(normalizeSortNameFilter(upperBound, configuration)) : null;
  if (prefix == null && lower == null && upper == null) return items;
  const compare = memory ? (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0 : binaryCompare;
  return items.filter(item => {
    const stored = memory ? sortNameFor(item) : undefined;
    const repository = memory ? undefined : repositoryValue(item, 'SortName');
    const name = stored != null ? ordinalIgnoreCaseKey(stored)
      : repository == null ? null : String(repository).replace(/[A-Z]/gu, character => character.toLowerCase());
    if (name == null) return false;
    return (prefix == null || name.startsWith(padded) || name.replace(/^0+/u, '').startsWith(prefix))
      && (lower == null || compare(name, lower) >= 0)
      && (upper == null || compare(name, upper) < 0);
  });
}

export function boxSetLinkedChildren(parent: NativeItemEntity, state: BoxSetState, user: BoxSetUser,
  libraries: CollectionState['items'] | undefined, options: LibraryVisibilityOptions) {
  const linked = state.linkedChildrenByParent?.get(idKey(parent.Id)) ?? [];
  if (!user) return linked;
  return linked.filter(child => {
    if (NAME_TYPES.has(child.Type)) return true;
    const owner = nonemptyId(child.OwnerId) ? state.byId.get(idKey(child.OwnerId)) ?? child : child;
    if (typeof owner.Path !== 'string' || !owner.Path || /^[a-z][a-z\d+.-]*:\/\//iu.test(owner.Path)) {
      return visibleItem(owner, user, state, { ...options, query: false });
    }
    return collectionFoldersForItem(owner, state, libraries).length > 0;
  });
}

export function boxSetRepositoryDescendants(parent: NativeItemEntity, state: Pick<BoxSetState, 'parents' | 'links' | 'byId' | 'items'>) {
  const closure = (roots: ReadonlySet<string>) => {
    const direct = new Set(state.parents.filter(row => roots.has(idKey(row.ParentItemId))).map(row => idKey(row.ItemId)));
    return new Set([...direct, ...state.parents.filter(row => direct.has(idKey(row.ParentItemId))).map(row => idKey(row.ItemId))]);
  };
  const rootKey = idKey(parent.Id);
  const visited = new Set([rootKey]);
  const closureRoots = new Set(visited);
  let frontier = new Set(visited);
  while (frontier.size) {
    const descendants = closure(frontier);
    const linked = new Set(state.links.filter(row => frontier.has(idKey(row.ParentId))).map(row => idKey(row.ChildId)));
    const linkedFolders = new Set([...linked].filter(key => state.byId.get(key)?.IsFolder));
    const linkOwners = state.links.filter(row => (descendants.has(idKey(row.ParentId)) || linked.has(idKey(row.ParentId)))
      && state.byId.get(idKey(row.ParentId))?.IsFolder).map(row => idKey(row.ParentId));
    frontier = new Set();
    for (const key of [...linkOwners, ...linkedFolders]) {
      if (visited.has(key)) continue;
      visited.add(key);
      frontier.add(key);
      if (linkedFolders.has(key)) closureRoots.add(key);
    }
  }
  const ids = closure(closureRoots);
  for (const row of state.links) if (visited.has(idKey(row.ParentId))) ids.add(idKey(row.ChildId));
  ids.delete(rootKey);
  return state.items.filter(item => ids.has(idKey(item.Id)));
}
