import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { quoteIdentifier as q } from '../database/model.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import { withPostgresNativeQueryJitOff } from '../database/postgres-native-query-jit.js';
import { decodeNativeTextBytes } from '../database/native-text.js';
import { createNativeItemCohort } from './native-item-cohort.js';
import { createPostgresNativeItemQueryProjection } from './postgres-native-item-query-projection.js';
import { buildPostgresUserViewGenrePageQuery } from './postgres-user-view-genre-query.js';
import { withPostgresNextUpPages } from './postgres-next-up-query.js';
import { buildPostgresSeriesEpisodePageQuery } from './postgres-series-episodes-query.js';
import { loadPostgresPageGraph, loadPostgresRowsByIds } from './postgres-library-query.js';
import { nativeUserSubviewIdentity } from './identity.js';
import { collectionType, groupedMediaFolders, userViewQueryPlan } from './user-view-query.js';
import { resolveSeries } from './series-reference.js';
import { createPresentationUniqueKey } from './presentation-key.js';
import { clrTrim } from '../metadata/whitespace.js';
import { isNativeItemEntity, nativeItemDescriptor } from './native-item-entity.js';
import { boxSetCollapsePlan } from './boxset-collapse.js';
import { boxSetDisplayOrder } from './boxset-state.js';
import { createPostgresFolderCollectionCollapse } from './postgres-folder-collection-collapse.js';
import { withYearMemoryOrder } from './year-memory-order.js';
import { idKey, MIN_DATE, nonemptyId } from './records.js';
import { withYearTraversal } from './year-traversal.js';
import { yearsFailure } from './postgres-years-source.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQueryOptions, ItemQueryScope, ItemQuerySql, ItemVisibility, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import type { LibraryIdentityOptions } from './identity.js';
import type { ChannelReadAccess } from './channel-service.js';
import type { ChannelViewer } from './postgres-channel-items-query.js';
import type { NativeItemCohort } from './native-item-cohort.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { LibraryAccessUser } from './permissions.js';
import type { FolderWork } from './postgres-folder-contracts.js';
import type { FolderSlotSource, PrepareFolderVisibility } from './postgres-folder-links-query.js';
import type { LibraryRepositoryRow } from './postgres-library-query.js';
import type { YearWinnerSource } from './postgres-years-source.js';
import type { RootNavigationItem } from './user-root-navigation.js';
import type { AppendYearItems, YearFolderLibrary, YearFolderState } from './year-folder-source.js';
import type { YearSpecialChildren, YearTraversalInput, YearTraversalOptions } from './year-traversal.js';

type SpecialYearState = YearFolderState & { byId: Map<string, NativeItemEntity> };
type SpecialYearUser = (ChannelViewer & LibraryAccessUser & { DisplayMissingEpisodes?: boolean | null }) | null | undefined;
type PageOrdinal = '__ordinal' | 'Ordinal';
type SelectedYearRow<Ordinal extends PageOrdinal> = Record<Ordinal, bigint> & { Id: Buffer | null; __SlotKey?: string | null };
type PageReader<Row> = (after?: bigint) => Promise<Row[]>;
type YearRowOwner = Pick<FolderSlotSource, 'withSlot'>;
type YearMemoryQuery = PostgresItemQuery & Parameters<typeof boxSetCollapsePlan>[0];
type ChildPageCallback = (items: readonly RootNavigationItem[]) => FolderWork<unknown>;
type FolderCollapseLibrary = Parameters<typeof createPostgresFolderCollectionCollapse>[0]['library'];
type SpecialYearLibrary<State extends SpecialYearState, User extends SpecialYearUser> = YearFolderLibrary<State, User> & FolderCollapseLibrary & {
  options: LibraryIdentityOptions & {
    configuration: YearFolderLibrary<State, User>['options']['configuration'] & NonNullable<Parameters<typeof boxSetCollapsePlan>[1]>['configuration'];
  };
  userViews: {
    menu(type: 'movies' | 'tvshows', parent: NativeItemEntity, session: PostgresDatabase, state: State): FolderWork<readonly NativeItemEntity[]>;
    genreMenu(type: string, parent: NativeItemEntity, items: readonly Pick<NativeItemEntity, 'Genres'>[],
      session: PostgresDatabase, state: State): AsyncIterable<NativeItemEntity, unknown, unknown>;
  };
  channels?: Pick<ChannelReadAccess, 'withChannelItems'>;
  channelViewsAccess?: Pick<ChannelReadAccess, 'withChannelItems'>;
};
type SpecialYearOptions<State extends SpecialYearState, User extends SpecialYearUser> = Pick<YearTraversalOptions<State, User>,
  'database' | 'state' | 'user' | 'virtualChildren' | 'visiblePage' | 'signal'> & {
    library: SpecialYearLibrary<State, User>;
    navigationRows: readonly LibraryRepositoryRow[];
    visibilityFor(state: State): FolderWork<ItemVisibility | null | undefined>;
    physicalIdsFor(items: readonly RootNavigationItem[]): FolderWork<readonly string[]>;
    nextUpIdsFor(items: readonly RootNavigationItem[]): FolderWork<Iterable<string>>;
    internalPlan(query: PostgresItemQuery, consume: (plan: ItemQuerySql, owner?: YearRowOwner) => FolderWork<void>): FolderWork<unknown>;
    prepareVisibility: PrepareFolderVisibility;
    memoryRatingContext(): FolderWork<ItemQueryOptions['memoryRatingContext']>;
  };

/** Freeze an already scoped source before bounded consumption. Its owner
 * remains admitted until every page callback and TEMP release has completed. */
async function frozen<Row extends object, Result>(database: PostgresDatabase, plan: ItemQuerySql, ordinal: PageOrdinal,
  consume: (page: PageReader<Row>) => FolderWork<Result>, signal?: AbortSignal) {
  const table = q('mm_year_child_' + randomUUID().replaceAll('-', ''));
  let attempted = false, failed = false, primary: unknown;
  try {
    signal?.throwIfAborted(); attempted = true;
    await withPostgresNativeQueryJitOff(database, session => session.client.query({
      text: `CREATE TEMP TABLE ${table} AS SELECT source.* FROM (${plan.text}) source`, values: [...plan.values], signal,
    }));
    return await consume(async (after = 0n) => {
      signal?.throwIfAborted();
      return (await database.client.query<Row>({
        text: `SELECT * FROM ${table} WHERE ${q(ordinal)}>$1 ORDER BY ${q(ordinal)} LIMIT 128`, values: [after], signal,
      })).rows;
    });
  } catch (reason) { failed = true; primary = reason; throw reason; }
  finally {
    if (attempted) try { await database.client.query(`DROP TABLE IF EXISTS ${table}`); }
    catch (cleanup) { database.discardConnection(cleanup); throw yearsFailure(failed ? [primary, cleanup] : [cleanup]); }
  }
}

async function capturePage(source: Pick<YearWinnerSource, 'withSlots'>, slots: readonly string[], capture: AppendYearItems) {
  if (!slots.length) return;
  const items: NativeItemEntity[] = [];
  await source.withSlots(slots, async item => {
    items.push(item);
    // Keep the entire page borrowed while the downstream SQL owner captures it.
    if (items.length === slots.length) await capture(items);
  });
}

export function createYearSpecialChildren<State extends SpecialYearState, User extends SpecialYearUser>({ library, database, state, user, navigationRows,
  visibilityFor, physicalIdsFor, nextUpIdsFor, internalPlan, visiblePage, virtualChildren,
  prepareVisibility, memoryRatingContext, signal }: SpecialYearOptions<State, User>): YearSpecialChildren {
  const consumeRows = async (rows: readonly { Id: string }[], append: AppendYearItems) => {
    signal?.throwIfAborted();
    if (!rows.length) return;
    const page = await library.load(database, user, { includeUserData: false,
      baseRows: await loadPostgresPageGraph(database, rows, navigationRows, { signal }) });
    let failed = false, primary: unknown;
    try { await append(rows.map(row => page.byId.get(idKey(row.Id))).filter(item => item !== undefined)); }
    catch (reason) { failed = true; primary = reason; throw reason; }
    finally {
      try { await page.dispose({ session: database }); }
      catch (cleanup) { throw yearsFailure(failed ? [primary, cleanup] : [cleanup]); }
    }
  };
  const consumePlan = <Ordinal extends PageOrdinal>(plan: ItemQuerySql, append: AppendYearItems, ordinal: Ordinal, owner?: YearRowOwner) =>
    frozen<SelectedYearRow<Ordinal>, void>(database, plan, ordinal, async page => {
    for (let after = 0n;;) {
      const rows = await page(after);
      if (!rows.length) break;
      const selected = rows.filter(row => row.Id != null);
      const ids = selected.filter(row => row.__SlotKey == null).map(row => decodeNativeTextBytes(row.Id));
      const stored = await loadPostgresRowsByIds(database, ids, { signal }), byId = new Map(stored.map(row => [idKey(row.Id), row]));
      if (selected.every(row => row.__SlotKey == null)) await consumeRows(ids.map(id => byId.get(idKey(id))).filter(row => row !== undefined), append);
      else for (const row of selected) {
        if (row.__SlotKey != null) {
          if (!owner?.withSlot) throw new TypeError('A live Year child source requires its admitted slot owner.');
          await owner.withSlot(row.__SlotKey, item => append([item]));
        } else await consumeRows([byId.get(idKey(decodeNativeTextBytes(row.Id)))].filter(item => item !== undefined), append);
      }
      after = BigInt(rows[rows.length - 1][ordinal]);
    }
  }, signal);

  const memory = async (query: YearMemoryQuery, produce: (capture: ChildPageCallback) => FolderWork<unknown>,
    append: AppendYearItems, postFilterParent?: NativeItemEntity) => {
    const linkedChildren = library.options.linkedChildren;
    if (!linkedChildren) throw new TypeError('Year view children require the shared relation repository.');
    let cohort: NativeItemCohort | undefined;
    let projection: Awaited<ReturnType<typeof createPostgresNativeItemQueryProjection>> | undefined;
    let collections: Awaited<ReturnType<typeof createPostgresFolderCollectionCollapse>> | undefined;
    let failed = false, primary: unknown, ordinal = 0n;
    try {
      const captured = cohort = await createNativeItemCohort({ linkedChildren });
      const projected = projection = await createPostgresNativeItemQueryProjection(database);
      await produce(async items => {
        if (!items.length) return;
        const slots = await captured.captureSlots(items);
        if (!items.every(isNativeItemEntity)) throw new TypeError('An exact native item is required.');
        await projected.appendPage(items.map((item, index) => ({ item, slot: slots[index], ordinal: ++ordinal })));
      });
      await captured.flush();
      let input: PostgresItemQuery = query, nativeItemsPlan: ItemQuerySql = projected.plan();
      const options: ItemQueryOptions = {
        resumableMode: 'memory', memorySourceOrder: 'occurrence', includeOrdinal: true, memoryUserViewFilter: true,
        includeOwnedItems: true, includeAlternateVersions: true, groupByPresentationKey: false, userId: user?.Id,
        memorySortConfiguration: library.options.configuration,
      };
      const collapse = postFilterParent && boxSetCollapsePlan(query, { parent: postFilterParent, user,
        configuration: library.options.configuration, repository: false });
      if (collapse?.active) {
        const visibility = await visibilityFor(state);
        const programDataPath = library.options.programDataPath;
        if (typeof programDataPath !== 'string') throw new TypeError('Year collection grouping requires the program data path.');
        collections = await createPostgresFolderCollectionCollapse({ session: database, library,
          source: { withSlot: (slot, operation) => captured.withSlot(slot, operation) }, sourcePlan: nativeItemsPlan,
          query, options: { ...options, scope: {}, memoryRatingContext: await memoryRatingContext(),
            collapseTypes: collapse.types, collapseMode: 'memory',
            collapseCollectionPath: path.join(programDataPath, 'data', 'collections'),
            visibility: visibility ? { ...visibility, boxSetStandalone: true, boxSetTopParentExempt: false,
              itemMode: 'standalone', scopeTopParentAccess: false } : undefined }, user, prepareVisibility });
        nativeItemsPlan = collections.plan;
        input = Object.fromEntries((['sortby', 'sortorder', 'startindex', 'limit', 'adjacentto'] as const)
          .filter(key => Object.hasOwn(query, key)).map(key => [key, query[key]] as const));
      }
      const plan = buildPostgresItemPageQuery(database, input, { ...options, nativeItemsPlan });
      await frozen<SelectedYearRow<'__ordinal'>, void>(database, plan, '__ordinal', async page => {
        for (let after = 0n;;) {
          const rows = await page(after);
          if (!rows.length) break;
          const slots = rows.filter(row => row.Id != null).map(row => {
            if (row.__SlotKey == null) throw new TypeError('An owned slot and callback are required.');
            return row.__SlotKey;
          });
          if (collections) {
            for (const slot of slots) await collections.withSlot(slot, item => append([item]));
          } else await capturePage(captured, slots, append);
          after = BigInt(rows[rows.length - 1].__ordinal);
        }
      }, signal);
    } catch (reason) { failed = true; primary = reason; throw reason; }
    finally {
      const failures: unknown[] = [];
      for (const release of [() => collections?.close(failed ? primary : undefined), () => projection?.close(), () => cohort?.release(),
        () => linkedChildren.flushReleases({ session: database })]) {
        try { await release(); } catch (reason) { failures.push(reason); }
      }
      if (failures.length) throw yearsFailure(failed ? [primary, ...failures] : failures);
    }
  };

  const actualChildren = (parent: NativeItemEntity, capture: AppendYearItems) => withYearTraversal({ library, database, parent, state, user, hasUser: true,
    recursive: false, input: {}, virtualChildren, specialChildren: children, visiblePage, signal }, source =>
    source.withWinners(async ordered => {
      const consume = async (selected: YearWinnerSource) => {
        for (let after = 0n;;) {
          const page = await selected.page(after);
          if (!page.length) break;
          await capturePage(selected, page.map(row => row.slot), capture);
          after = page[page.length - 1].position;
        }
      };
      if (user && parent.Type === 'BoxSet') return withYearMemoryOrder({ database, source: ordered,
        sortBy: [boxSetDisplayOrder(parent)], user, configuration: library.options.configuration, signal }, consume);
      return consume(ordered);
    }));

  const dispatchChildren = async (parent: NativeItemEntity, { recursive, input = {} }: { recursive: boolean; input?: YearTraversalInput }, append: AppendYearItems) => {
    signal?.throwIfAborted();
    const visibility = await visibilityFor(state);
    if (parent.Type === 'Series') {
      const key = parent.PresentationUniqueKey ?? createPresentationUniqueKey(parent, { libraryOptions: library.options.libraryOptions });
      const { topParentIds: _top, ...explicit } = visibility ?? {};
      const query = { includeitemtypes: ['Season'], sortby: ['SortName'], sortorder: ['Ascending'],
        ...(user && !(user.DisplayMissingEpisodes ?? user.Configuration?.DisplayMissingEpisodes) ? { ismissing: false } : {}) };
      return consumePlan(buildPostgresItemPageQuery(database, query, { scope: { seriesPresentationKey: key },
        userId: user?.Id, visibility: user ? explicit : undefined, groupByPresentationKey: Boolean(user), includeOrdinal: true }), append, '__ordinal');
    }
    if (parent.Type === 'Season') {
      const series = resolveSeries(parent, state.byId);
      if (!series || series.SourceType === 'Channel') return;
      const rawSeriesKey = series.PresentationUniqueKey;
      const seriesKey = typeof rawSeriesKey === 'string' && clrTrim(rawSeriesKey)
        ? rawSeriesKey
        : createPresentationUniqueKey(series, { libraryOptions: library.options.libraryOptions });
      const plan = buildPostgresSeriesEpisodePageQuery(database, { mode: 'season', seasonId: parent.Id,
        seriesKey, seriesId: series.Id,
        includeMissing: true, includeSpecials: library.options.configuration?.DisplaySpecialsWithinSeasons ?? true,
        groupByPresentationKey: Boolean(user), visibility: visibility && Object.fromEntries(
          (['topParentIds', 'libraryTopParentIds', 'blockedTags', 'allowedTags', 'maxRating', 'maxSubRating', 'blockUnratedTypes'] as const)
            .map(key => [key, visibility[key]] as const)) });
      return consumePlan(plan.relation, append, 'Ordinal');
    }
    const query: YearMemoryQuery = { parentid: parent.Id, recursive, enabletotalrecordcount: false,
      ...(recursive ? { includeitemtypes: input.includeItemTypes ?? [], excludeitemtypes: input.excludeItemTypes ?? [],
        mediatypes: input.mediaTypes ?? [] } : {}) };
    const dispatch = userViewQueryPlan(query, parent, state, user);
    const reference = nonemptyId(parent.DisplayParentId) ? parent.DisplayParentId : parent.ParentId;
    const referenced = state.byId.get(idKey(reference));
    if (!dispatch.parent) throw new TypeError('The Year user view requires a dispatched parent.');
    if (dispatch.parent.Type === 'UserView' && idKey(dispatch.parent.Id) === idKey(parent.Id)
      && referenced?.SourceType === 'Channel' && nativeItemDescriptor(referenced.NativeType).family === 'folder') {
      // Channel folders dispatch through the provider even when a concrete
      // Folder subclass exposes IsFolder=false for its public DTO.
      dispatch.parent = referenced;
      if (dispatch.defaultViewChildren) { dispatch.defaultViewChildren = false; dispatch.memoryView = false; }
    }
    const dispatched = dispatch.parent;
    if (dispatch.nextUpView) {
      if (!user) throw new TypeError('A Year Next Up view requires a user.');
      const roots = groupedMediaFolders(await library.navigationChildren(state, user), user)
        .filter(folder => collectionType(folder) === 'tvshows');
      const { topParentIds: _top, libraryTopParentIds: _library, ...explicit } = visibility ?? {};
      return withPostgresNextUpPages(database, { userId: user.Id, seriesDiscovery: {
        topParentIds: [...await nextUpIdsFor(dispatched.Type === 'UserView' ? roots : [dispatched])], nextUpDateCutoff: MIN_DATE },
        visibility: explicit, displaySpecialsWithinSeasons: library.options.configuration?.DisplaySpecialsWithinSeasons === true,
        enableTotalRecordCount: false }, async ({ pages }) => {
        for await (const page of pages) await consumeRows(page.rows, append);
      });
    }
    if (dispatch.foldersView) return memory(query, async capture => {
      const roots = await library.navigationChildren(state, user);
      for (let offset = 0; offset < roots.length; offset += 128) await capture(roots.slice(offset, offset + 128));
    }, append);
    const { menuType } = dispatch;
    if (menuType === 'movies' || menuType === 'tvshows') return memory(query,
      async capture => capture(await library.userViews.menu(menuType, dispatched, database, state)), append);
    if (menuType === 'moviegenres' || menuType === 'tvgenres') {
      let scope: ItemQueryScope;
      if (dispatched.Type === 'CollectionFolder') scope = { topParentIds: await physicalIdsFor([dispatched]) };
      else if (dispatched.Type === 'UserView' && ['', 'movies', 'tvshows'].includes(collectionType(dispatched))) {
        const roots = groupedMediaFolders(await library.navigationChildren(state, user), user)
          .filter(folder => !collectionType(folder) || collectionType(folder) === collectionType(dispatched));
        scope = { topParentIds: await physicalIdsFor(roots) };
      } else scope = { ancestorId: typeof dispatched.DisplayParentId === 'string' && nonemptyId(dispatched.DisplayParentId) ? dispatched.DisplayParentId
        : nonemptyId(dispatched.ParentId) ? dispatched.ParentId : dispatched.Id };
      const plan = buildPostgresUserViewGenrePageQuery(database, {}, {
        itemType: menuType === 'moviegenres' ? 'Movie' : 'Series', scope, groupByPresentationKey: Boolean(user),
        visibility: visibility && Object.fromEntries((['blockedTags', 'allowedTags', 'maxRating', 'maxSubRating', 'blockUnratedTypes'] as const)
          .map(key => [key, visibility[key]] as const)),
        itemId: nativeUserSubviewIdentity(dispatched.Id, menuType === 'moviegenres' ? 'moviegenre' : 'tvgenre', library.options).Id,
      });
      return memory(query, capture => frozen<{ Name: Buffer | null; __ordinal: bigint }, void>(database, plan, '__ordinal', async page => {
        for (let after = 0n;;) {
          const rows = await page(after);
          if (!rows.length) break;
          for (const row of rows) if (row.Name != null) {
            const name = decodeNativeTextBytes(row.Name);
            for await (const view of library.userViews.genreMenu(menuType, dispatched, [{ Genres: [name] }], database, state)) await capture([view]);
          }
          after = BigInt(rows[rows.length - 1].__ordinal);
        }
      }, signal), append);
    }
    if (dispatch.defaultViewChildren) return memory(query, async capture => {
      const roots = groupedMediaFolders(await library.navigationChildren(state, user), user);
      for (const root of roots) {
        if (!isNativeItemEntity(root)) throw new TypeError('An exact native item is required.');
        await actualChildren(root, capture);
      }
    }, append);
    if (!dispatch.directRepository && (dispatched.Type === 'Channel' || dispatched.SourceType === 'Channel')) {
      let consuming = false;
      try {
        await (library.channelViewsAccess ?? library.channels)?.withChannelItems({ User: user,
          ParentId: dispatched.Id, ChannelIds: [dispatched.Type === 'Channel' ? dispatched.Id : dispatched.ChannelId],
          Recursive: query.recursive === true, EnableTotalRecordCount: false,
          IncludeItemTypes: query.includeitemtypes ?? [], ExcludeItemTypes: query.excludeitemtypes ?? [], MediaTypes: query.mediatypes ?? [],
        }, async selected => {
          // Channel.GetItemsInternal catches failures of its complete provider,
          // cache and repository read. This callback begins only after that
          // source has been frozen and fully validated. Consumer failures and
          // cancellation keep their own cause and unwind the selection owner.
          consuming = true;
          for (let offset = 0;; offset += 128) {
            signal?.throwIfAborted();
            const page = await selected.page({ offset, limit: 128 });
            if (!page.rows.length) break;
            await consumeRows(page.rows, append);
          }
        });
      } catch (reason) { if (consuming) throw reason; }
      return;
    }
    if (!dispatch.directRepository && query.recursive !== true && dispatched.SourceType !== 'Channel') {
      return memory(query, capture => actualChildren(dispatched, capture), append, dispatched);
    }
    return internalPlan(query, (plan, owner) => consumePlan(plan, append, '__ordinal', owner));
  };
  const children: YearSpecialChildren = async (parent, options, append) => {
    const reference = parent.Type === 'UserView'
      ? nonemptyId(parent.DisplayParentId) ? parent.DisplayParentId : parent.ParentId : null;
    if (typeof reference === 'string' && nonemptyId(reference)) {
      if (!library.itemCreation) throw new TypeError('Year user views require the authoritative item manager.');
      return library.itemCreation.withItem(reference, async resolved => {
        // UserView resolves its current relationship through the manager. A
        // metadata consumer can change that Guid after the initial graph read.
        if (resolved) library.adoptLiveItem(state, resolved);
        else state.byId.delete(idKey(reference));
        return dispatchChildren(parent, options, append);
      });
    }
    return dispatchChildren(parent, options, append);
  };
  return children;
}
