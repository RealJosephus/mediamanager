import { randomInt } from 'node:crypto';
import { nativeTextSql } from '../database/native-text-sql.js';
import { nativeTextBytes, decodeNativeTextBytes } from '../database/native-text.js';
import { quoteIdentifier as q } from '../database/model.js';
import { buildPostgresItemPageQuery, queryPostgresItemPage } from '../database/postgres-item-query.js';
import { loadPostgresNavigationRows, loadPostgresRowsByIds } from './postgres-library-query.js';
import { visibleLibrary } from './permissions.js';
import { sameNativePath } from './native-path.js';
import { idKey, mapRecord, NAME_TYPES, nonemptyId, repositoryCleanName,
  repositoryTopParentId } from './records.js';
import { postgresParentalRatingContext } from './parental-rating.js';
import { postgresFolderMixGenres } from './postgres-mix-sources.js';
import { yearNameSql } from './postgres-named-items-query.js';
import { withMusicGenreSelector, type AppendMusicGenres } from './music-mix-genres.js';
import { failureProperty } from '../core/operation-failure.js';
import { nativeItemDescriptor, nativeItemTypes } from './native-item-schema.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQueryOptions, ItemQuerySql, ItemVisibility, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import type { NativeItemEntity } from './native-item-entity.js';
import type { LibraryState } from './records.js';
import type { LibraryAccessUser } from './permissions.js';
import type { ServerConfigurationValues } from '../core/server-configuration-store.js';

type Work<Result> = Result | PromiseLike<Result>;
type PlaybackViewer = LibraryAccessUser | null | undefined;
export type PlaybackState = Pick<LibraryState<PostgresDatabase>, 'byId' | 'items' | 'dispose'>;
type PlaybackPlanning<State extends PlaybackState> = { navigation?: Promise<State>; visibility?: Promise<ItemVisibility | undefined>; signal?: AbortSignal };
type FolderProjection = NativeItemEntity & { PhysicalLocations?: readonly (string | null)[] | null; PhysicalLocationsList?: readonly (string | null)[] | null };
type PlayItem = Pick<NativeItemEntity, 'Id' | 'Type'>;
type QueueEntry = PlayItem & Partial<Pick<NativeItemEntity, 'ParentId' | 'SeriesId'>>;
type RelationScope = { mode: 'direct' | 'recursive'; roots: readonly (string | null | undefined)[]; links?: 'none' | 'all'; includeTopParent?: boolean };
type ExpansionOptions = {
  collectionRoots: ReadonlyMap<string, readonly string[]>;
  selection: Pick<ItemQueryOptions, 'userId' | 'visibility' | 'memorySortConfiguration'>;
  boxSetTopParentIds: readonly string[] | null;
};
type MixSelectors = { genreIds?: readonly string[]; genreIdsPlan?: ItemQueryOptions['genreIdsPlan'] };
type PlayItemsOptions = { user?: PlaybackViewer; mixing?: boolean; shuffle?: boolean; enableNextEpisodeAutoPlay?: boolean };
export interface PlaybackQueryLibrary<State extends PlaybackState> {
  options: Parameters<typeof postgresParentalRatingContext>[0] & { configuration?: ServerConfigurationValues };
  load(session: PostgresDatabase, user: PlaybackViewer, options: { includeUserData: false; baseRows: readonly object[]; signal?: AbortSignal }): Work<State>;
  rootFolderPlan(state: State): Work<ItemQuerySql>;
  filterPlaybackItems<Item extends PlayItem>(session: PostgresDatabase, items: readonly Item[], user: PlaybackViewer, signal?: AbortSignal): Work<readonly Item[]>;
  visitItemList(query: Readonly<Record<string, unknown>>, options: { user?: PlaybackViewer; checkParentAccess: false; signal?: AbortSignal },
    visit: (items: readonly NativeItemEntity[]) => Promise<void>): Work<void>;
  getMusicGenre(name: string | null, signal?: AbortSignal): Work<NativeItemEntity>;
  querySeriesEpisodes(input: { seriesId: string; startItemId: string },
    options: { user?: PlaybackViewer; forPlayback: true }): Work<{ Items: readonly PlayItem[] }>;
  itemCreation?: { withItem<Result>(id: string, operation: (item: NativeItemEntity | null) => Work<Result>): Promise<Result> };
}
const failure = (status: number, message: string) => Object.assign(new Error(message), { status });
const normalizedId = (database: PostgresDatabase, expression: string) => nativeTextSql(database.schemaName).guidKey(expression);
const hasId = (id: unknown): id is string => typeof id === 'string' && Boolean(nonemptyId(id));
const playbackTypes = new Map(nativeItemTypes.map(name => [name, nativeItemDescriptor(name).type]));
const playbackNameTypes = new Set([...NAME_TYPES, 'Year']);
const musicTypes = nativeItemTypes.filter(name =>
  ['Audio', 'MusicVideo', 'MusicAlbum', 'MusicArtist'].includes(nativeItemDescriptor(name).type)).map(nativeTextBytes);

function table(database: PostgresDatabase, name: string) {
  if (database?.dialect !== 'postgres') throw new TypeError('A PostgreSQL database is required.');
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,39}$/u.test(database.schemaName ?? '')) {
    throw new TypeError('A valid PostgreSQL schema is required for playback item queries.');
  }
  return `${q(database.schemaName)}.${q(name)}`;
}

function uniqueIds(ids: readonly (string | null | undefined)[]) {
  return [...new Map(ids.filter(hasId).map(id => [idKey(id), id])).values()];
}

function playbackFrontierEdges(database: PostgresDatabase, { links = 'none', parentEdges = true }:
  { links?: 'none' | 'manual' | 'all'; parentEdges?: boolean } = {}) {
  const baseItems = table(database, 'BaseItems');
  const ancestors = table(database, 'AncestorIds');
  const linkedChildren = table(database, 'LinkedChildren');
  const branches = [];
  if (parentEdges) branches.push(`SELECT child."Id" AS "ChildId"
          FROM ${baseItems} child
          WHERE ${normalizedId(database, 'child."ParentId"')} = ${normalizedId(database, 'parent."Id"')}`);
  branches.push(`SELECT descendant."Id" AS "ChildId"
          FROM ${ancestors} relation
          JOIN ${baseItems} descendant
            ON ${normalizedId(database, 'descendant."Id"')} = ${normalizedId(database, 'relation."ItemId"')}
          WHERE ${normalizedId(database, 'relation."ParentItemId"')} = ${normalizedId(database, 'parent."Id"')}`);
  if (links !== 'none') branches.push(`SELECT linked_item."Id" AS "ChildId"
          FROM ${linkedChildren} linked
          JOIN ${baseItems} linked_item
            ON ${normalizedId(database, 'linked_item."Id"')} = ${normalizedId(database, 'linked."ChildId"')}
          WHERE ${normalizedId(database, 'linked."ParentId"')} = ${normalizedId(database, 'parent."Id"')}
            ${links === 'manual' ? 'AND linked."ChildType" = 0' : ''}`);
  return branches.join('\n          UNION ALL\n          ');
}

async function mappedRows(database: PostgresDatabase, ids: readonly (string | null | undefined)[]) {
  return (await loadPostgresRowsByIds(database, uniqueIds(ids))).map(row => mapRecord(row)).filter(item => item !== null);
}

/** Resolve every ordinary container/name item in one request-scoped relation.
 * The result keeps membership per requested item while allowing the shared
 * item planner to apply visibility and SortName ordering only once. */
async function queryPostgresPlaybackExpansion(database: PostgresDatabase, items: readonly NativeItemEntity[], {
  collectionRoots, selection, boxSetTopParentIds,
}: ExpansionOptions) {
  const uniqueItems = [...new Map(items.filter(item => item && nonemptyId(item.Id))
    .map(item => [idKey(item.Id), item])).values()];
  const resultByItem = new Map<string, QueueEntry[]>(uniqueItems.map(item => [idKey(item.Id), []]));
  // SessionManager tests IItemByName before IsFolder, including a music
  // artist that has a physical parent as well as a by-name identity.
  const folders = uniqueItems.filter(item => item.IsFolder && item.Type !== 'UserView' && !playbackNameTypes.has(item.Type));
  const names = uniqueItems.filter(item => playbackNameTypes.has(item.Type));
  if (!folders.length && !names.length) return resultByItem;

  const baseItems = table(database, 'BaseItems');
  const ancestors = table(database, 'AncestorIds');
  const linkedChildren = table(database, 'LinkedChildren');
  const values: unknown[] = [];
  const bind = (value: unknown) => { values.push(value); return `$${values.length}`; };
  const ctes = [];
  const selections = [];
  let boxSetRootsParameter: string | null = null;

  if (folders.length) {
    const requests = folders.map(item => ({
      key: idKey(item.Id),
      links: item.Type === 'BoxSet' ? 'all' : item.Type === 'Playlist' ? 'manual' : 'none',
      boxSet: item.Type === 'BoxSet',
      roots: item.Type === 'CollectionFolder'
        ? [item.Id, ...(collectionRoots.get(idKey(item.Id)) ?? [])] : [item.Id],
    }));
    const roots = requests.flatMap(request => uniqueIds(request.roots)
      .map(root => ({ requestKey: request.key, rootKey: idKey(root) })));
    const requestKeys = `${bind(requests.map(request => request.key))}::text[]`;
    const linkModes = `${bind(requests.map(request => request.links))}::text[]`;
    const boxSets = `${bind(requests.map(request => request.boxSet))}::boolean[]`;
    const rootRequestKeys = `${bind(roots.map(root => root.requestKey))}::text[]`;
    const rootKeys = `${bind(roots.map(root => root.rootKey))}::text[]`;
    if (requests.some(request => request.boxSet) && boxSetTopParentIds !== null) {
      boxSetRootsParameter = `${bind(uniqueIds(boxSetTopParentIds).map(idKey))}::text[]`;
    }
    ctes.push(`folder_request_input AS (
        SELECT * FROM unnest(${requestKeys}, ${linkModes}, ${boxSets})
          AS input("RequestKey", "LinkMode", "BoxSet")
      )`, `folder_requests AS (
        SELECT input.*,
          CASE WHEN input."BoxSet" THEN NOT EXISTS (
            SELECT 1 FROM ${linkedChildren} linked
            WHERE ${normalizedId(database, 'linked."ParentId"')} = input."RequestKey"
          ) ELSE TRUE END AS "ParentEdges"
        FROM folder_request_input input
      )`, `folder_roots AS (
        SELECT roots."RequestKey", roots."RootKey"
        FROM unnest(${rootRequestKeys}, ${rootKeys}) AS roots("RequestKey", "RootKey")
      )`, `folder_closure("RequestKey", "Id") AS (
        SELECT roots."RequestKey", seed."Id"
        FROM folder_roots roots
        JOIN ${baseItems} seed ON ${normalizedId(database, 'seed."Id"')} = roots."RootKey"
        UNION
        SELECT parent."RequestKey", edge."ChildId"
        FROM folder_closure parent
        JOIN folder_requests request ON request."RequestKey" = parent."RequestKey"
        CROSS JOIN LATERAL (
          SELECT child."Id" AS "ChildId"
          FROM ${baseItems} child
          WHERE request."ParentEdges"
            AND ${normalizedId(database, 'child."ParentId"')} = ${normalizedId(database, 'parent."Id"')}
          UNION ALL
          SELECT descendant."Id" AS "ChildId"
          FROM ${ancestors} relation
          JOIN ${baseItems} descendant
            ON ${normalizedId(database, 'descendant."Id"')} = ${normalizedId(database, 'relation."ItemId"')}
          WHERE ${normalizedId(database, 'relation."ParentItemId"')} = ${normalizedId(database, 'parent."Id"')}
          UNION ALL
          SELECT linked_item."Id" AS "ChildId"
          FROM ${linkedChildren} linked
          JOIN ${baseItems} linked_item
            ON ${normalizedId(database, 'linked_item."Id"')} = ${normalizedId(database, 'linked."ChildId"')}
          WHERE request."LinkMode" <> 'none'
            AND ${normalizedId(database, 'linked."ParentId"')} = ${normalizedId(database, 'parent."Id"')}
            AND (request."LinkMode" <> 'manual' OR linked."ChildType" = 0)
        ) edge
      )`);
    selections.push(`SELECT closure."RequestKey", closure."Id"
      FROM folder_closure closure
      WHERE NOT EXISTS (
        SELECT 1 FROM folder_roots root
        WHERE root."RequestKey" = closure."RequestKey"
          AND root."RootKey" = ${normalizedId(database, 'closure."Id"')}
      )`);
  }

  if (names.length) {
    const requestKeys = `${bind(names.map(item => idKey(item.Id)))}::text[]`;
    const itemTypes = `${bind(names.map(item => item.Type))}::text[]`;
    const itemNames = `${bind(names.map(item => item.Name == null ? null : nativeTextBytes(item.Name)))}::bytea[]`;
    const cleanNames = `${bind(names.map(item => {
      const clean = repositoryCleanName(item);
      return clean == null ? null : nativeTextBytes(clean);
    }))}::bytea[]`;
    const music = `related."Type" = ANY(${bind(musicTypes)}::bytea[])`;
    const people = table(database, 'Peoples');
    const peopleMap = table(database, 'PeopleBaseItemMap');
    const itemValues = table(database, 'ItemValues');
    const itemValuesMap = table(database, 'ItemValuesMap');
    ctes.push(`name_requests AS (
        SELECT * FROM unnest(${requestKeys}, ${itemTypes}, ${itemNames}, ${cleanNames})
          AS request("RequestKey", "ItemType", "Name", "CleanName")
      )`);
    selections.push(`SELECT request."RequestKey", related."Id"
      FROM name_requests request
      JOIN ${people} person ON person."Name" = request."Name"
      JOIN ${peopleMap} relation ON ${nativeTextSql(database.schemaName).guidLower("relation.\"PeopleId\"")} = ${nativeTextSql(database.schemaName).guidLower("person.\"Id\"")}
      JOIN ${baseItems} related ON ${nativeTextSql(database.schemaName).guidLower("related.\"Id\"")} = ${nativeTextSql(database.schemaName).guidLower("relation.\"ItemId\"")}
      WHERE request."ItemType" = 'Person'`, `SELECT request."RequestKey", related."Id"
      FROM name_requests request
      JOIN ${itemValues} value ON value."CleanValue" = request."CleanName"
        AND value."Type" = ANY(CASE request."ItemType"
          WHEN 'Genre' THEN ARRAY[2]
          WHEN 'MusicGenre' THEN ARRAY[2]
          WHEN 'MusicArtist' THEN ARRAY[0, 1]
          WHEN 'Studio' THEN ARRAY[3]
          ELSE ARRAY[]::integer[] END)
      JOIN ${itemValuesMap} relation ON ${nativeTextSql(database.schemaName).guidLower("relation.\"ItemValueId\"")} = ${nativeTextSql(database.schemaName).guidLower("value.\"ItemValueId\"")}
      JOIN ${baseItems} related ON ${nativeTextSql(database.schemaName).guidLower("related.\"Id\"")} = ${nativeTextSql(database.schemaName).guidLower("relation.\"ItemId\"")}
      WHERE CASE request."ItemType"
        WHEN 'Genre' THEN NOT (${music})
        WHEN 'MusicGenre' THEN ${music}
        WHEN 'MusicArtist' THEN ${music}
        ELSE TRUE END`);
    if (names.some(item => item.Type === 'Year')) {
      selections.push(`SELECT request."RequestKey", related."Id"
        FROM name_requests request
        JOIN ${baseItems} related ON related."ProductionYear" = ${yearNameSql(nativeTextSql(database.schemaName), 'request."Name"')}
        WHERE request."ItemType" = 'Year'`);
    }
  }

  // Scope the item planner before sorting. The membership relation is also
  // needed after the shared sort to restore overlapping request occurrences.
  ctes.push(`distinct_expansion AS MATERIALIZED (
      SELECT DISTINCT expanded."RequestKey", expanded."Id"
      FROM (${selections.join('\nUNION ALL\n')}) expanded
    )`);
  const selectionPlan = buildPostgresItemPageQuery(database, {
    isfolder: false,
    excludelocationtypes: ['Virtual'],
    excludeitemtypes: [...playbackNameTypes],
    sortby: ['SortName'],
    sortorder: ['Ascending'],
  }, {
    ...selection,
    includeOwnedItems: true,
    includeAlternateVersions: true,
    includeOrdinal: true,
    resumableMode: 'memory',
    visibility: selection.visibility && { ...selection.visibility, itemMode: 'repository' },
    itemIdsPlan: { text: 'SELECT "Id" FROM distinct_expansion', values: [] },
  });
  const playable = selectionPlan.text.replace(/\$(\d+)/gu, (_match, ordinal) => `$${Number(ordinal) + values.length}`);
  values.push(...selectionPlan.values);
  // Only an episode needs parentage for automatic continuation. Never hydrate
  // the complete descendant set with Data, paths, metadata and linked records.
  const resolved = await database.client.query<{
    RequestKey: string; Id: Buffer; Type: Buffer | null; ParentId: Buffer | null; SeriesId: Buffer | null;
  }>({
    text: `WITH RECURSIVE ${ctes.join(',\n')}, playable AS MATERIALIZED (${playable})
      SELECT distinct_expansion."RequestKey", distinct_expansion."Id", expansion_item."Type",
        expansion_item."ParentId", expansion_item."SeriesId"
      FROM distinct_expansion
      JOIN playable ON ${nativeTextSql(database.schemaName).guidLower("playable.\"Id\"")} = ${nativeTextSql(database.schemaName).guidLower("distinct_expansion.\"Id\"")}
      JOIN ${baseItems} expansion_item ON expansion_item."Id" = distinct_expansion."Id"
      ${boxSetRootsParameter ? `LEFT JOIN folder_requests request
        ON request."RequestKey" = distinct_expansion."RequestKey"` : ''}
      WHERE playable."Id" IS NOT NULL
        ${boxSetRootsParameter ? `AND (request."BoxSet" IS NOT TRUE
          OR ${normalizedId(database, 'expansion_item."TopParentId"')} = ANY(${boxSetRootsParameter}))` : ''}
      ORDER BY distinct_expansion."RequestKey" COLLATE "C", playable."__ordinal"`,
    values,
  });
  for (const row of resolved.rows) {
    const selected = resultByItem.get(row.RequestKey);
    const Type = row.Type && playbackTypes.get(decodeNativeTextBytes(row.Type));
    if (!selected || !Type) continue;
    const Id = decodeNativeTextBytes(row.Id);
    if (!nonemptyId(Id)) continue;
    selected.push(Type === 'Episode' ? { Id, Type, SeriesId: row.SeriesId && decodeNativeTextBytes(row.SeriesId),
      ParentId: row.ParentId ? decodeNativeTextBytes(row.ParentId) : undefined } : { Id, Type });
  }
  return resultByItem;
}

function resolvedPhysicalFolderIds(folder: FolderProjection, state: PlaybackState): readonly string[] {
  const stored = folder.PhysicalFolderIds ?? [];
  const locations = [...(folder.PhysicalLocations ?? []), ...(folder.PhysicalLocationsList ?? [])];
  if (!locations.length) return stored;
  const result = new Map<string, string>();
  for (const location of locations) {
    const matches = state.items.filter(candidate => candidate.IsFolder && candidate.Type !== 'CollectionFolder'
      && sameNativePath(candidate.Path, location));
    const physical = matches.find(candidate => state.byId.get(idKey(candidate.ParentId))?.Type === 'AggregateFolder')
      ?? matches.find(candidate => idKey(candidate.Id) === idKey(repositoryTopParentId(candidate)))
      ?? matches[0];
    if (physical) result.set(idKey(physical.Id), physical.Id);
  }
  return result.size ? [...result.values()] : stored;
}

async function playbackNavigation<State extends PlaybackState>(database: PostgresDatabase, library: PlaybackQueryLibrary<State>, user: PlaybackViewer, planning: PlaybackPlanning<State>) {
  planning.navigation ??= (async () => {
    const navigationRows = await loadPostgresNavigationRows(database, undefined, { signal: planning.signal });
    return library.load(database, user, { includeUserData: false, baseRows: navigationRows, signal: planning.signal });
  })();
  return planning.navigation;
}

const activePlaybackPlans = new WeakMap<object, number>();

async function withPlaybackPlanning<State extends PlaybackState, Result>(database: PostgresDatabase,
  planning: PlaybackPlanning<State>, operation: () => Work<Result>): Promise<Result> {
  activePlaybackPlans.set(planning, (activePlaybackPlans.get(planning) ?? 0) + 1);
  let operationFailed = false;
  let operationError: unknown;
  try { return await operation(); }
  catch (error) { operationFailed = true; operationError = error; throw error; }
  finally {
    const remaining = (activePlaybackPlans.get(planning) ?? 1) - 1;
    if (remaining) activePlaybackPlans.set(planning, remaining);
    else {
      activePlaybackPlans.delete(planning);
      const navigation = planning.navigation;
      const visibility = planning.visibility;
      delete planning.navigation;
      delete planning.visibility;
      // Failed construction already propagates through the operation; only a
      // successfully returned state has an owner to dispose.
      try {
        if (visibility) await Promise.resolve(visibility).catch(() => {});
        const state = navigation ? await Promise.resolve(navigation).catch(() => null) : null;
        if (state) await state.dispose({ session: database });
      } catch (cleanupError) {
        if (operationFailed) throw new AggregateError([operationError, cleanupError],
          'Playback planning and navigation cleanup failed.');
        throw cleanupError;
      }
    }
  }
}

async function playbackVisibility<State extends PlaybackState>(database: PostgresDatabase, library: PlaybackQueryLibrary<State>,
  user: PlaybackViewer, planning: PlaybackPlanning<State>): Promise<ItemVisibility | undefined> {
  if (!user) return undefined;
  const state = await playbackNavigation(database, library, user, planning);
  const policy = user.Policy;
  if (!policy) throw new TypeError('Playback requires an authoritative user policy.');
  const libraryFolders = state.items.filter(item => item.Type === 'CollectionFolder');
  const allowedLibraries = libraryFolders.filter(item => visibleLibrary(item, user, library.options.libraryOptions));
  const physicalIds = (folders: readonly NativeItemEntity[]) => [...new Map(folders.flatMap<unknown>(folder => folder.Type === 'CollectionFolder'
    ? resolvedPhysicalFolderIds(folder, state) : [repositoryTopParentId(folder) ?? folder.Id])
    .filter(hasId).map(id => [idKey(id), id])).values()];
  const libraryTopParentIds = [...new Map([...physicalIds(libraryFolders), ...libraryFolders.map(item => item.Id)]
    .map(id => [idKey(id), id])).values()];
  const topParentIds = [...new Map([...physicalIds(allowedLibraries), ...allowedLibraries.map(item => item.Id)]
    .map(id => [idKey(id), id])).values()];
  const maxRating = user.MaxParentalRatingScore ?? policy.MaxParentalRatingScore ?? policy.MaxParentalRating;
  const maxSubRating = user.MaxParentalRatingSubScore ?? policy.MaxParentalRatingSubScore
    ?? policy.MaxParentalSubRating;
  return {
    ...(libraryFolders.length ? { topParentIds, libraryTopParentIds } : {}),
    blockedTags: policy.BlockedTags ?? [],
    allowedTags: policy.AllowedTags ?? [],
    maxRating,
    maxSubRating,
    ratingContext: postgresParentalRatingContext(library.options, await library.rootFolderPlan(state)),
    blockUnratedTypes: policy.BlockUnratedItems ?? [],
  };
}

export async function queryPostgresRelationalPlayPage<State extends PlaybackState>(database: PostgresDatabase, library: PlaybackQueryLibrary<State>,
  query: PostgresItemQuery, relationalScope: RelationScope, user: PlaybackViewer, planning: PlaybackPlanning<State> = {}) {
  return withPlaybackPlanning(database, planning, async () => {
  planning.visibility ??= playbackVisibility(database, library, user, planning);
  const { topParentIds: _topParentIds, libraryTopParentIds: _libraryTopParentIds,
    ...visibility } = await planning.visibility ?? {};
  const relational = relationalScopeQuery(database, relationalScope, 1);
  const plan = buildPostgresItemPageQuery(database, query, {
    userId: user?.Id,
    groupByPresentationKey: Boolean(user),
    resumableMode: 'repository',
    memorySortConfiguration: library.options.configuration,
    visibility,
    itemIdsPlan: relational,
  });
  // Membership is a relational input to the item plan, before grouping,
  // ordering and pagination; it does not depend on SQL display formatting.
  const selected = await database.client.query<{ Id: Buffer | null; TotalRecordCount: bigint | string }>({ text: plan.text, values: [...plan.values] });
  const ids = selected.rows.filter(row => row.Id != null).map(row => decodeNativeTextBytes(row.Id));
  const total = selected.rows.length ? Number(selected.rows[0].TotalRecordCount) : 0;
  if (!Number.isSafeInteger(total) || total < 0) throw new Error('PostgreSQL returned an invalid relational item count.');
  const rows = await mappedRows(database, ids);
  const byId = new Map(rows.map(item => [idKey(item.Id), item]));
  return {
    rows: ids.map(id => byId.get(idKey(id))).filter(item => item !== undefined),
    total,
    startIndex: plan.startIndex,
  };
  });
}

function userViewQuery(view: NativeItemEntity, { audioOnly = false } = {}) {
  // SessionManager resolves the receiver without a standalone user gate;
  // the native view still applies its user-aware selection to every child.
  return {
    parentid: view.Id,
    recursive: true,
    ...(audioOnly ? { includeitemtypes: ['Audio'] } : {
      filters: ['IsNotFolder'],
      // SessionManager sets IsVirtualItem directly. IsMissing only reaches
      // repository queries and is ignored by UserViewBuilder's menu filter.
      excludelocationtypes: ['Virtual'],
      excludeitemtypes: [...playbackNameTypes],
      sortby: ['SortName'],
      sortorder: ['Ascending'],
    }),
    fields: ['SortName'],
    enableimages: false,
    enableuserdata: false,
  };
}

function relationalScopeQuery(database: PostgresDatabase, {
  mode, roots: inputRoots, links = 'none', includeTopParent = false,
}: RelationScope, parameterIndex: number): ItemQuerySql {
  if (!['direct', 'recursive'].includes(mode)) throw new TypeError('Unknown playback relational scope mode.');
  if (!['none', 'all'].includes(links)) throw new TypeError('Unknown playback relational scope link mode.');
  const roots = uniqueIds(inputRoots).map(idKey);
  if (!roots.length) return { text: 'SELECT NULL::bytea AS "Id" WHERE FALSE', values: [] };
  const rootParameter = `$${parameterIndex}::text[]`;
  const baseItems = table(database, 'BaseItems');
  const linkedChildren = table(database, 'LinkedChildren');
  if (mode === 'direct') {
    const linked = links === 'all' ? `
      UNION
      SELECT relation."ChildId" AS "Id"
      FROM ${linkedChildren} relation
      WHERE ${normalizedId(database, 'relation."ParentId"')} = ANY(${rootParameter})` : '';
    return {
      text: `SELECT direct."Id"
        FROM ${baseItems} direct
        WHERE ${normalizedId(database, 'direct."ParentId"')} = ANY(${rootParameter})${linked}`,
      values: [roots],
    };
  }

  const frontierEdges = playbackFrontierEdges(database, { links, parentEdges: true });
  const topParentSeeds = includeTopParent ? `
      UNION
      SELECT scoped."Id"
      FROM ${baseItems} scoped
      WHERE ${normalizedId(database, 'scoped."TopParentId"')} = ANY(${rootParameter})` : '';
  return {
    text: `WITH RECURSIVE closure("Id") AS (
        SELECT seed."Id"
        FROM ${baseItems} seed
        WHERE ${normalizedId(database, 'seed."Id"')} = ANY(${rootParameter})${topParentSeeds}
        UNION
        SELECT edge."ChildId"
        FROM closure parent
        CROSS JOIN LATERAL (
          ${frontierEdges}
        ) edge
      )
      SELECT closure."Id"
      FROM closure
      WHERE NOT (${normalizedId(database, 'closure."Id"')} = ANY(${rootParameter}))`,
    values: [roots],
  };
}

async function mixGenreLists<State extends PlaybackState>(database: PostgresDatabase, library: PlaybackQueryLibrary<State>,
  item: NativeItemEntity, user: PlaybackViewer, planning: PlaybackPlanning<State>, append: AppendMusicGenres) {
  if (['Playlist', 'MusicAlbum', 'MusicArtist', 'Audio', 'AudioBook'].includes(item.Type)) {
    return append(item.Genres ?? []);
  }
  if (!user) throw failure(item.Type === 'UserView' ? 500 : 400, 'Error processing request.');
  if (item.Type === 'UserView') {
    await library.visitItemList(userViewQuery(item, { audioOnly: true }), { user, checkParentAccess: false, signal: planning.signal },
      async children => {
        for (const child of children) {
          if (!['Audio', 'AudioBook'].includes(child.Type)) throw failure(500, 'Error processing request.');
          await append(child.Genres ?? []);
        }
      });
  } else {
    planning.visibility ??= playbackVisibility(database, library, user, planning);
    const navigation = await playbackNavigation(database, library, user, planning);
    const collectionRoots = navigation.items.filter(folder => folder.Type === 'CollectionFolder')
      .map(folder => ({ Id: folder.Id, ids: resolvedPhysicalFolderIds(folder, navigation) }));
    for await (const genres of postgresFolderMixGenres(database, item, {
      user, visibility: await planning.visibility, collectionRoots, configuration: library.options.configuration, signal: planning.signal,
    })) await append(genres);
  }
  await append(item.Genres ?? []);
}

async function selectInstantMix<State extends PlaybackState>(database: PostgresDatabase, library: PlaybackQueryLibrary<State>,
  user: PlaybackViewer, planning: PlaybackPlanning<State>, selectors: MixSelectors) {
  planning.signal?.throwIfAborted();
  planning.visibility ??= playbackVisibility(database, library, user, planning);
  const page = await queryPostgresItemPage(database, {
    includeitemtypes: ['Audio'], sortby: ['Random'], sortorder: ['Ascending'], limit: 200,
    ...(selectors.genreIds ? { genreids: selectors.genreIds } : {}),
  }, {
    userId: user?.Id, groupByPresentationKey: false, visibility: await planning.visibility, signal: planning.signal,
    ...(selectors.genreIdsPlan ? { genreIdsPlan: selectors.genreIdsPlan } : {}),
  });
  const items = page.rows.map(row => mapRecord(row)).filter(item => item !== null);
  return user ? library.filterPlaybackItems(database, items, user, planning.signal) : items;
}

export async function queryPostgresInstantMixGenres<State extends PlaybackState>(database: PostgresDatabase, library: PlaybackQueryLibrary<State>,
  genres: readonly (string | null)[], user: PlaybackViewer = null, planning: PlaybackPlanning<State> = {}) {
  return withPlaybackPlanning(database, planning, () => withMusicGenreSelector(database, library, append => append(genres),
    (genreIdsPlan: NonNullable<ItemQueryOptions['genreIdsPlan']>) => selectInstantMix(database, library, user, planning, { genreIdsPlan }), planning.signal));
}

export async function queryPostgresInstantMix<State extends PlaybackState>(database: PostgresDatabase, library: PlaybackQueryLibrary<State>,
  item: NativeItemEntity, user: PlaybackViewer = null, planning: PlaybackPlanning<State> = {}) {
  return withPlaybackPlanning(database, planning, async () => {
    planning.signal?.throwIfAborted();
    if (user && !(await library.filterPlaybackItems(database, [item], user, planning.signal)).length) return [];
    if (item.Type === 'MusicGenre') return selectInstantMix(database, library, user, planning, { genreIds: [item.Id] });
    if (!['Playlist', 'MusicAlbum', 'MusicArtist', 'Audio', 'AudioBook'].includes(item.Type) && !item.IsFolder) return [];
    const mixed = await withMusicGenreSelector(database, library, append => mixGenreLists(database, library, item, user, planning, append),
      (genreIdsPlan: NonNullable<ItemQueryOptions['genreIdsPlan']>) => selectInstantMix(database, library, user, planning, { genreIdsPlan }), planning.signal);
    return ['Audio', 'AudioBook'].includes(item.Type)
      ? [item, ...mixed.filter(entry => idKey(entry.Id) !== idKey(item.Id))] : mixed;
  });
}

async function expandContainers<State extends PlaybackState>(database: PostgresDatabase, library: PlaybackQueryLibrary<State>,
  items: readonly NativeItemEntity[], user: PlaybackViewer, planning: PlaybackPlanning<State>) {
  const collections = items.filter(item => item.Type === 'CollectionFolder');
  const collectionRoots = new Map<string, readonly string[]>();
  if (collections.length) {
    const navigation = await playbackNavigation(database, library, user, planning);
    for (const collection of collections) {
      collectionRoots.set(idKey(collection.Id), resolvedPhysicalFolderIds(collection, navigation));
    }
  }
  planning.visibility ??= playbackVisibility(database, library, user, planning);
  const visibility = await planning.visibility;
  return queryPostgresPlaybackExpansion(database, items, {
    collectionRoots,
    selection: { userId: user?.Id, memorySortConfiguration: library.options.configuration, visibility },
    boxSetTopParentIds: user ? visibility?.topParentIds ?? [] : null,
  });
}

async function resolveSeriesId(database: PostgresDatabase, episode: QueueEntry) {
  if (nonemptyId(episode.SeriesId)) {
    const [series] = await mappedRows(database, [episode.SeriesId]);
    if (series?.Type === 'Series') return series.Id;
  }
  if (!nonemptyId(episode.ParentId)) return null;
  const baseItems = table(database, 'BaseItems');
  const result = await database.client.query<{ Id: Buffer | null }>({
    text: `WITH RECURSIVE parents("Id", "ParentId", "Type", "Depth", "Seen") AS (
      SELECT parent."Id", parent."ParentId", parent."Type", 1,
        ARRAY[${normalizedId(database, 'parent."Id"')}]
      FROM ${baseItems} parent
      WHERE ${normalizedId(database, 'parent."Id"')} = $1::text
      UNION ALL
      SELECT parent."Id", parent."ParentId", parent."Type", child."Depth" + 1,
        child."Seen" || ${normalizedId(database, 'parent."Id"')}
      FROM parents child
      JOIN ${baseItems} parent ON ${normalizedId(database, 'parent."Id"')} = ${normalizedId(database, 'child."ParentId"')}
      WHERE NOT (${normalizedId(database, 'parent."Id"')} = ANY(child."Seen"))
    )
    SELECT "Id" FROM parents
    WHERE substring(${nativeTextSql(database.schemaName).projection('"Type"')} from '[^.]+$') = 'Series'
    ORDER BY "Depth" LIMIT 1`,
    values: [idKey(episode.ParentId)],
  });
  return result.rows[0]?.Id == null ? null : decodeNativeTextBytes(result.rows[0].Id);
}

async function remainingSeriesEpisodes<State extends PlaybackState>(database: PostgresDatabase,
  library: PlaybackQueryLibrary<State>, current: QueueEntry, user: PlaybackViewer) {
  const seriesId = await resolveSeriesId(database, current);
  if (!seriesId) return null;
  try {
    const page = await library.querySeriesEpisodes({ seriesId, startItemId: current.Id }, { user, forPlayback: true });
    return page.Items.length ? page.Items : null;
  } catch (error) {
    if (failureProperty(error, 'status') === 404) return null;
    throw error;
  }
}

/**
 * Expand a remote-play command without materializing the PostgreSQL library.
 */
export async function expandPostgresPlayItems<State extends PlaybackState>(database: PostgresDatabase,
  library: PlaybackQueryLibrary<State>, itemIds: readonly (string | undefined)[], options: PlayItemsOptions = {}) {
  const { user = null, mixing = false, enableNextEpisodeAutoPlay = false } = options;
  let rows: readonly NativeItemEntity[] = mixing ? [] : await mappedRows(database, itemIds);
  if (user && rows.length) rows = await library.filterPlaybackItems(database, rows, user);
  const byId = new Map(rows.map(item => [idKey(item.Id), item]));
  const result: QueueEntry[] = [];
  const planning: PlaybackPlanning<State> = {};
  return withPlaybackPlanning(database, planning, async () => {
  const expandable = mixing ? [] : [...byId.values()].filter(item => item.Type !== 'UserView'
    && (playbackNameTypes.has(item.Type) || item.IsFolder));
  const expanded = expandable.length
    ? await expandContainers(database, library, expandable, user, planning) : new Map<string, QueueEntry[]>();
  const userViews = new Map<string, QueueEntry[]>();
  for (const requested of itemIds) {
    if (mixing) {
      if (requested === undefined || !nonemptyId(requested)) throw failure(400, "Guid can't be empty. (Parameter 'id')");
      const mix = (item: NativeItemEntity | null | undefined) => item ? queryPostgresInstantMix(database, library, item, user, planning) : [];
      // Each input observes the real manager cache and the previous input's
      // committed genre creation before resolving its own source identity.
      result.push(...await (library.itemCreation
        ? library.itemCreation.withItem(requested, mix)
        : mix((await mappedRows(database, [requested]))[0])));
      continue;
    }
    const item = byId.get(idKey(requested));
    if (!item) continue;
    if (item.Type === 'UserView') {
      const key = idKey(item.Id);
      if (!userViews.has(key)) {
        const entries: QueueEntry[] = [];
        await library.visitItemList(userViewQuery(item), { user, checkParentAccess: false }, async page => {
          for (const { Id, Type, SeriesId, ParentId } of page) {
            entries.push(Type === 'Episode' ? { Id, Type, SeriesId, ParentId } : { Id, Type });
          }
        });
        userViews.set(key, entries);
      }
      for (const entry of userViews.get(key) ?? []) result.push(entry);
    } else if (playbackNameTypes.has(item.Type) || item.IsFolder) {
      for (const entry of expanded.get(idKey(item.Id)) ?? []) result.push(entry);
    }
    else result.push(item);
  }
  // Jellyfin shuffles the translated selection. Episodes appended by
  // automatic continuation must remain in series order, including specials.
  if (options.shuffle) {
    for (let index = result.length - 1; index > 0; index--) {
      const other = randomInt(index + 1);
      [result[index], result[other]] = [result[other], result[index]];
    }
  }
  if (enableNextEpisodeAutoPlay && result.length === 1 && result[0].Type === 'Episode') {
    const remaining = await remainingSeriesEpisodes(database, library, result[0], user);
    if (remaining) return user ? library.filterPlaybackItems(database, remaining, user) : remaining;
  }
  return user && !mixing ? library.filterPlaybackItems(database, result, user) : result;
  });
}
