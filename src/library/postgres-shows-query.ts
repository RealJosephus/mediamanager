import { queryPostgresItemPage } from '../database/postgres-item-query.js';
import { idKey, nonemptyId, repositoryTopParentId } from './records.js';
import { collectionType, groupedMediaFolders } from './user-view-query.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQueryScope, ItemVisibility } from '../database/postgres-item-query-contracts.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';

type UpcomingFolder = Pick<NativeItemEntity, 'Id' | 'Type' | 'PhysicalFolderIds'> & {
  ViewType?: unknown;
  CollectionType?: unknown;
  PhysicalLocations?: readonly (string | null)[] | null;
  PhysicalLocationsList?: readonly (string | null)[] | null;
};
type UpcomingScopeOptions = {
  parentId?: string | null;
  parent?: NativeItemEntity | null;
  state: { byId: ReadonlyMap<string, NativeItemEntity> };
  user?: Parameters<typeof groupedMediaFolders>[1];
  rootFolders?: readonly UpcomingFolder[];
  physicalIdsFor(item: UpcomingFolder): readonly string[];
};
type ShowAccessOptions = {
  userId?: string | null;
  visibility?: ItemVisibility | null;
  groupByPresentationKey?: boolean;
  signal?: AbortSignal;
};
type UpcomingPageOptions = ShowAccessOptions & {
  scope?: ItemQueryScope;
  minimumPremiereDate?: string | null;
  startIndex?: number;
  limit?: number;
};
type SeasonPageOptions = ShowAccessOptions & {
  seriesKey?: string | null;
  isSpecialSeason?: boolean;
  isMissing?: boolean;
  adjacentTo?: string | null;
};

/**
 * Translate TvShowsController's recursive ParentId into a repository scope
 * without materialising the media catalogue.
 */
export function postgresUpcomingScope({ parentId, parent, state, user, rootFolders = [], physicalIdsFor }: UpcomingScopeOptions): ItemQueryScope {
  if (parentId == null || !nonemptyId(parentId)) return {};
  if (!parent) return { parentId };
  if (!['CollectionFolder', 'UserView'].includes(parent.Type)) return { ancestorId: parent.Id };
  if (typeof physicalIdsFor !== 'function') throw new TypeError('A physical folder resolver is required.');

  const seen = new Set<string>();
  const topParents = (item: NativeItemEntity | null | undefined): readonly string[] => {
    if (!item || seen.has(idKey(item.Id))) return [];
    seen.add(idKey(item.Id));
    if (item.Type === 'UserView') {
      if (collectionType(item) === 'livetv') return [item.Id];
      if (nonemptyId(item.DisplayParentId)) return topParents(state.byId.get(idKey(item.DisplayParentId)));
      if (nonemptyId(item.ParentId)) return topParents(state.byId.get(idKey(item.ParentId)));
      const type = collectionType(item);
      if (user && ['', 'movies', 'tvshows'].includes(type)) {
        return groupedMediaFolders(rootFolders, user)
          .filter(folder => collectionType(folder) === '' || collectionType(folder) === type)
          .flatMap(physicalIdsFor);
      }
      return [];
    }
    if (item.Type === 'CollectionFolder') return physicalIdsFor(item);
    const top = repositoryTopParentId(item);
    if (typeof top === 'string' && nonemptyId(top)) return [top];
    let current: NativeItemEntity | undefined = item;
    const visited = new Set<string>();
    while (current && !visited.has(idKey(current.Id))) {
      visited.add(idKey(current.Id));
      const storedParent = state.byId.get(idKey(current.ParentId));
      if (!storedParent || ['AggregateFolder', 'UserRootFolder'].includes(storedParent.Type)) {
        return nonemptyId(current.ParentId) ? [current.Id] : [];
      }
      current = storedParent;
    }
    return [];
  };

  const ids = [...new Map(topParents(parent).filter(nonemptyId).map(id => [idKey(id), id])).values()];
  if (ids.length) return { topParentIds: ids };
  const ancestorId = typeof parent.DisplayParentId === 'string' && nonemptyId(parent.DisplayParentId) ? parent.DisplayParentId
    : nonemptyId(parent.ParentId) ? parent.ParentId : parent.Id;
  return { ancestorId };
}

export function queryPostgresUpcomingEpisodePage(database: PostgresDatabase, {
  scope = {}, userId, visibility, minimumPremiereDate, startIndex = 0, limit,
  groupByPresentationKey = false, signal,
}: UpcomingPageOptions = {}) {
  const query = {
    includeitemtypes: ['Episode'],
    minpremieredate: minimumPremiereDate,
    sortby: ['PremiereDate', 'SortName'],
    sortorder: ['Ascending', 'Ascending'],
    startindex: Math.max(startIndex, 0),
    ...(limit === undefined || limit < 0 ? {} : { limit }),
  };
  return queryPostgresItemPage(database, query, {
    signal,
    scope,
    userId,
    visibility,
    groupByPresentationKey,
  });
}

/** Select and page the seasons for one series entirely in PostgreSQL. */
export async function queryPostgresSeriesSeasonPage(database: PostgresDatabase, {
  seriesKey, isSpecialSeason, isMissing, adjacentTo, userId, visibility,
  groupByPresentationKey = false, signal,
}: SeasonPageOptions = {}) {
  return queryPostgresItemPage(database, {
    includeitemtypes: ['Season'],
    ...(isMissing === undefined ? {} : { ismissing: isMissing }),
    ...(nonemptyId(adjacentTo) ? { adjacentto: adjacentTo } : {}),
    sortby: ['SortName'],
    sortorder: ['Ascending'],
  }, {
    signal,
    scope: {
      seriesPresentationKey: seriesKey ?? null,
      ...(isSpecialSeason === undefined ? {} : { specialSeason: isSpecialSeason }),
    },
    userId,
    visibility,
    groupByPresentationKey,
  });
}
