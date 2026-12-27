import { idKey, nonemptyId, sameId, libraryError } from './records.js';
import type { PostgresItemQuery } from '../database/postgres-item-query-contracts.js';

interface CollectionView {
  Type?: unknown;
  CollectionType?: unknown;
  ViewType?: unknown;
}
interface ViewFolder extends CollectionView {
  Id: string;
  ParentId?: string | null;
  DisplayParentId?: string | null;
  IsFolder?: boolean;
}
type ViewUser = { Configuration?: { GroupedFolders?: readonly (string | null)[] | null } | null };
type ViewState<Item extends ViewFolder> = { byId: ReadonlyMap<string, Item>; items: readonly Item[] };
type UserViewPlan<Item> = {
  parent: Item | undefined;
  memoryView?: boolean;
  foldersView?: boolean;
  menuType?: 'movies' | 'tvshows' | 'moviegenres' | 'tvgenres';
  directRepository?: boolean;
  pageResult?: boolean;
  nextUpView?: boolean;
  defaultViewChildren?: boolean;
};

const collectionTypes = new Map<number, string>([
  ...['unknown', 'movies', 'tvshows', 'music', 'musicvideos', 'trailers', 'homevideos', 'boxsets', 'books',
    'photos', 'livetv', 'playlists', 'folders'].map((name, index) => [index, name] as const),
  ...['tvshowseries', 'tvgenres', 'tvgenre', 'tvlatest', 'tvnextup', 'tvresume', 'tvfavoriteseries',
    'tvfavoriteepisodes', 'movielatest', 'movieresume', 'moviemovies', 'moviecollection', 'moviefavorites',
    'moviegenres', 'moviegenre'].map((name, index) => [101 + index, name] as const),
]);

export const collectionTypeNames = Array.from({ length: 116 }, (_, value) => collectionTypes.get(value));

export function collectionType(item: CollectionView | null | undefined) {
  if (item?.Type === 'PlaylistsFolder') return 'playlists';
  const value = item?.CollectionType ?? item?.ViewType;
  return (typeof value === 'number' ? collectionTypes.get(value) : undefined) ?? String(value ?? '').toLowerCase();
}

export const eligibleForGrouping = (folder: CollectionView | null | undefined) => folder?.Type === 'CollectionFolder'
  && ['', 'movies', 'tvshows'].includes(collectionType(folder));

export function groupedMediaFolders<Item extends Pick<ViewFolder, 'Id' | 'Type' | 'CollectionType' | 'ViewType'>>(
  folders: readonly Item[], user: ViewUser | null | undefined
) {
  const grouped = user?.Configuration?.GroupedFolders ?? [];
  return folders.filter(folder => eligibleForGrouping(folder) && grouped.some(id => sameId(id, folder.Id)));
}

const userViewItemTypes = new Map([
  ['books', ['Book', 'AudioBook']],
  ['moviemovies', ['Movie']],
  ['moviefavorites', ['Movie']],
  ['movielatest', ['Movie']],
  ['movieresume', ['Movie']],
  ['moviegenre', ['Movie']],
  ['tvshowseries', ['Series']],
  ['tvfavoriteseries', ['Series']],
  ['tvfavoriteepisodes', ['Episode']],
  ['tvlatest', ['Episode']],
  ['tvresume', ['Episode']],
  ['tvgenre', ['Series']],
]);

export function userViewQueryPlan<Item extends ViewFolder>(query: PostgresItemQuery, view: Item, state: ViewState<Item>, user: object | null | undefined): UserViewPlan<Item> {
  const type = collectionType(view);
  // A nonempty, unresolved DisplayParentId does not fall back to ParentId.
  const displayId = nonemptyId(view.DisplayParentId) ? view.DisplayParentId : view.ParentId;
  const display = state.byId.get(idKey(displayId));
  const parent = display?.IsFolder ? display : view;
  if (type === 'folders') {
    if (!user) throw libraryError(400, 'Error processing request.');
    return { parent, memoryView: true, foldersView: true };
  }
  if (type === 'movies' || type === 'tvshows') {
    if (query.recursive !== true) return { parent, memoryView: true, menuType: type };
    if (!user) throw libraryError(500, 'Error processing request.');
    query.includeitemtypes = query.includeitemtypes?.length ? query.includeitemtypes
      : type === 'movies' ? ['Movie'] : ['Series', 'Season', 'Episode'];
    return { parent };
  }
  if (type === 'moviecollection') {
    if (!user) throw libraryError(500, 'Error processing request.');
    query.includeitemtypes = ['BoxSet'];
    query.recursive = true;
    delete query.parentid;
    return { parent: state.items.find(item => item.Type === 'UserRootFolder'), directRepository: true };
  }
  const types = userViewItemTypes.get(type);
  if (types) {
    // These builders call InternalItemsQuery.SetUser even when the caller is
    // an API key without a user, which dereferences null in the frozen server.
    if (!user) throw libraryError(500, 'Error processing request.');
    query.recursive = true;
    query.includeitemtypes = types;
    if (['moviefavorites', 'tvfavoriteseries', 'tvfavoriteepisodes'].includes(type)) query.isfavorite = true;
    if (['moviegenre', 'tvgenre'].includes(type)) query.genreids = [view.Id];
    const special = ['movielatest', 'tvlatest', 'movieresume', 'tvresume'].includes(type);
    if (special) {
      query.sortby = [type.endsWith('resume') ? 'DatePlayed' : 'DateCreated', 'SortName'];
      query.sortorder = ['Descending', 'Descending'];
      query.limit = 50;
      if (type.endsWith('resume')) query.isresumable = true;
      if (type === 'tvlatest') {
        // GetTvLatest always overrides the controller's IsVirtualItem.
        delete query.locationtypes;
        query.ismissing = false;
      }
    }
    return { parent, directRepository: true, pageResult: special };
  }
  if (type === 'moviegenres' || type === 'tvgenres') return { parent, memoryView: true, menuType: type };
  if (type === 'tvnextup') {
    if (!user) throw libraryError(400, 'Error processing request.');
    return { parent, nextUpView: true };
  }
  return { parent, memoryView: parent.Type === 'UserView', defaultViewChildren: parent.Type === 'UserView' };
}
