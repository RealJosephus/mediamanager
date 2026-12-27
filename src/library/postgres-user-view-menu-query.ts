import { buildPostgresItemPageQuery, queryPostgresItemPage } from '../database/postgres-item-query.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemPageOptions, ItemPagePlan, ItemQueryScope, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';

type MenuPageOptions = Pick<ItemPageOptions, 'userId' | 'memorySortConfiguration' | 'memoryRatingContext' | 'signal' | 'visibility'>
  & { childScope?: ItemQueryScope | null };
type PlanObserver<Result> = (plan: ItemPagePlan) => Result;
type MenuPage = ReturnType<typeof queryPostgresItemPage>;

// UserViewBuilder materializes a deliberately smaller filter surface than an
// InternalItemsQuery.  Keep that boundary explicit: repository-only switches
// (including SearchTerm) are ignored by the native in-memory menu builder.
const FILTER_KEYS = Object.freeze([
  'ids', 'excludeitemids', 'includeitemtypes', 'excludeitemtypes', 'mediatypes',
  'years', 'parentindexnumber', 'islocked', 'isfolder', 'mincommunityrating',
  'mincriticrating', 'minpremieredate', 'maxpremieredate', 'hasoverview',
  'hasimdbid', 'hastmdbid', 'hastvdbid', 'genres', 'tags', 'isfavorite',
  'likes', 'favoriteorlikes', 'isresumable', 'namestartswith',
  'namestartswithorgreater', 'namelessthan', 'locationtypes', 'excludelocationtypes', 'hasparentalrating',
  'officialratings', 'imagetypes', 'genreids', 'studioids', 'minindexnumber',
  'isplayed', 'sortby', 'sortorder', 'adjacentto', 'startindex', 'limit',
] as const satisfies readonly (keyof PostgresItemQuery)[]);

export function nativeUserViewFilterQuery(query: PostgresItemQuery, hasUser: boolean) {
  const entries: [keyof PostgresItemQuery, PostgresItemQuery[keyof PostgresItemQuery]][] = [];
  for (const key of FILTER_KEYS) {
    if (Object.hasOwn(query, key) && query[key] !== undefined) entries.push([key, query[key]]);
  }
  const result: PostgresItemQuery = Object.fromEntries(entries);
  // Folder.GetItems does not evaluate IsPlayed without a user context.
  if (!hasUser) delete result.isplayed;
  return result;
}

/**
 * Filter, order, apply adjacency, count, and page a persisted movie/TV menu
 * without returning the rest of the library to Node.js.
 */
export function queryPostgresUserViewMenuPage(database: PostgresDatabase, query: PostgresItemQuery, itemIds: readonly string[],
  options?: MenuPageOptions & { onPlan?: undefined }): MenuPage;
export function queryPostgresUserViewMenuPage<Result>(database: PostgresDatabase, query: PostgresItemQuery, itemIds: readonly string[],
  options: MenuPageOptions & { onPlan: PlanObserver<Result> }): Result;
export function queryPostgresUserViewMenuPage<Result>(database: PostgresDatabase, query: PostgresItemQuery, itemIds: readonly string[],
  options: MenuPageOptions & { onPlan?: PlanObserver<Result> }): MenuPage | Result;
export function queryPostgresUserViewMenuPage<Result>(database: PostgresDatabase, query: PostgresItemQuery, itemIds: readonly string[], {
  userId,
  memorySortConfiguration = {},
  memoryRatingContext = null,
  signal,
  childScope,
  visibility, onPlan,
}: MenuPageOptions & { onPlan?: PlanObserver<Result> } = {}): MenuPage | Result {
  const filtered = nativeUserViewFilterQuery(query, userId != null);
  const options: ItemPageOptions = {
    scope: childScope ?? { ids: itemIds },
    userId,
    includeOwnedItems: childScope == null,
    includeAlternateVersions: childScope == null,
    visibility,
    resumableMode: 'memory',
    memorySortConfiguration,
    memoryRatingContext,
    memorySourceOrder: 'stored-sort-name',
    memoryFolderPlayback: true,
    memoryUserViewFilter: true,
    signal,
  };
  return onPlan ? onPlan(buildPostgresItemPageQuery(database, filtered, { ...options, includeOrdinal: true }))
    : queryPostgresItemPage(database, filtered, options);
}
