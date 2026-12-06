import { dtoOptions, projectItem } from './dto.js';
import { idKey } from './records.js';
import { loadPostgresNavigationRows, loadPostgresPageGraph, loadPostgresRowsByIds, queryPostgresFolderStats } from './postgres-library-query.js';
import { createPostgresSuggestionsQuery, suggestionFailure } from './postgres-suggestions-query.js';
import type { SuggestionsInput } from './postgres-suggestions-query.js';
import type { DtoItem, DtoOptions, DtoSelection, DtoViewer, ItemDto, ScopedDtoState } from './dto-contracts.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemVisibility } from '../database/postgres-item-query-contracts.js';
import type { LibraryState } from './records.js';

type Work<Result> = Result | PromiseLike<Result>;
type SuggestionState<State extends SuggestionState<State>> = ScopedDtoState<State> & Pick<LibraryState<PostgresDatabase>, 'dispose'>;
type SuggestionLibrary<State extends SuggestionState<State>, User extends DtoViewer> = {
  load(session: PostgresDatabase, user: User | null | undefined,
    options: { baseRows: readonly object[]; includeUserData?: boolean }): Work<State>;
  userViews: { views(state: State, user: User, options: { includeHidden: boolean }): Work<readonly DtoItem[]> };
  options: DtoOptions;
};
type SuggestionAccess<State extends SuggestionState<State>, User extends DtoViewer> = {
  user?: User | null;
  signal?: AbortSignal;
  visibilityFor(state: State): Work<ItemVisibility | undefined>;
  topParentIdsFor(items: readonly DtoItem[], state: State): Work<readonly string[]>;
  filterItems(items: readonly DtoItem[], state: State): Work<readonly DtoItem[]>;
  prefetchDtos(items: readonly DtoItem[], state: State, options: DtoSelection): Work<void>;
};

/** LibraryManager.GetItemsResult plus DtoService.GetBaseItemDtos. The caller
 * owns the admitted library/channel state scope and the private DTO helpers. */
export async function querySuggestions<State extends SuggestionState<State>, User extends DtoViewer>(
  library: SuggestionLibrary<State, User>, database: PostgresDatabase, input: SuggestionsInput, {
  user, signal, visibilityFor, topParentIdsFor, filterItems, prefetchDtos,
}: SuggestionAccess<State, User>) {
  const navigationRows = await loadPostgresNavigationRows(database, undefined, { signal });
  const navigation = await library.load(database, user, { includeUserData: false, baseRows: navigationRows });
  let visibility: ItemVisibility | undefined;
  if (user) {
    // This call also owns Native's lazy creation/refresh of user views, even
    // if the filter or public Take subsequently produces no rows.
    const views = await library.userViews.views(navigation, user, { includeHidden: true });
    const topParentIds = await topParentIdsFor(views, navigation);
    visibility = { ...await visibilityFor(navigation), topParentIds };
  }
  let selected: Awaited<ReturnType<typeof createPostgresSuggestionsQuery>> | undefined;
  let failed = false, primary: unknown;
  try {
    selected = await createPostgresSuggestionsQuery(database, input, { userId: user?.Id, visibility, signal });
    const Items: ItemDto[] = [], options = dtoOptions({}, true);
    for (let offset = 0;; offset += 128) {
      const ids = await selected.page(offset);
      if (!ids.length) break;
      let state: State | undefined;
      let pageFailed = false, pageReason: unknown;
      try {
        const rows = await loadPostgresRowsByIds(database, ids, { signal });
        state = await library.load(database, user, { baseRows: await loadPostgresPageGraph(database, rows, navigationRows, { signal }) });
        const byId = state.byId;
        const items = ids.map(id => byId.get(idKey(id))).filter(item => item !== undefined);
        const accessible = await filterItems(items, state);
        state.folderStats = await queryPostgresFolderStats(database, accessible.filter(item => item.IsFolder).map(item => item.Id), user?.Id, { visibility, signal });
        await prefetchDtos(accessible, state, options);
        for (const item of accessible) {
          signal?.throwIfAborted();
          Items.push(await projectItem(item, state, user, options, library.options));
        }
      } catch (reason) { pageFailed = true; pageReason = reason; throw reason; }
      finally {
        try { await state?.dispose({ session: database }); }
        catch (cleanup) { throw suggestionFailure(pageFailed ? [pageReason, cleanup] : [cleanup]); }
      }
    }
    // GetItemsResult's disabled count is the deserialized repository page
    // length before DtoService's visibility, rather than the number of DTOs.
    return { Items, TotalRecordCount: selected.total, StartIndex: selected.startIndex };
  } catch (reason) { failed = true; primary = reason; throw reason; }
  finally {
    try { await selected?.close({ failed }); }
    catch (cleanup) { throw suggestionFailure(failed ? [primary, cleanup] : [cleanup]); }
  }
}
