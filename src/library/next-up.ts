import { dateTicks, idKey, nonemptyId, repositoryTopParentId } from './records.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { sortNative } from '../core/native-sort.js';
import { nativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQuerySql } from '../database/postgres-item-query-contracts.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { FolderItemCallback, FolderWork } from './postgres-folder-contracts.js';

type AiredEpisode = Partial<Pick<NativeItemEntity, 'ParentIndexNumber' | 'IndexNumber' | 'PremiereDate'>> & {
  AirsAfterSeasonNumber?: number | null;
  AirsBeforeSeasonNumber?: number | null;
  AirsBeforeEpisodeNumber?: number | null;
};
type NextUpParent = Pick<NativeItemEntity, 'Id' | 'Type' | 'ParentId' | 'PhysicalFolderIds' | 'PhysicalLocations'> & {
  DisplayParentId?: unknown;
  ViewType?: unknown;
  PhysicalLocationsList?: readonly (string | null)[] | null;
};
type NextUpState = { db: PostgresDatabase; byId: ReadonlyMap<string, NativeItemEntity> };
type NextUpUser = { Configuration?: { GroupedFolders?: readonly (string | null)[] | null } | null } | null | undefined;
type NextUpLibrary<State, User> = {
  rootFolderPlan(state: State): FolderWork<ItemQuerySql>;
  withRootFolderSlot<Result>(state: State, slot: string, operation: FolderItemCallback<Result>): FolderWork<Result>;
  isItemVisible(item: NativeItemEntity, user: User, state: State): FolderWork<boolean>;
};
type RootSlotRow = { Ordinal: bigint; SlotKey: string };

const compare = (a: number | bigint, b: number | bigint) => a < b ? -1 : a > b ? 1 : 0;

function specialOrder(item: AiredEpisode) {
  return BigInt.asIntN(64, BigInt(item.AirsAfterSeasonNumber ?? item.AirsBeforeSeasonNumber ?? 0) * 1000000000n
    + (item.AirsAfterSeasonNumber == null ? 0n : 1000000n)
    + BigInt(Math.imul(item.AirsBeforeEpisodeNumber ?? 0, 1000)) + BigInt(item.IndexNumber ?? 0));
}

function regularToSpecial(regular: AiredEpisode, special: AiredEpisode) {
  const seasons = compare(regular.ParentIndexNumber ?? -1, special.AirsAfterSeasonNumber ?? special.AirsBeforeSeasonNumber ?? -1);
  if (seasons) return seasons;
  if (special.AirsAfterSeasonNumber != null) return -1;
  if (special.AirsBeforeEpisodeNumber == null) return 1;
  if (regular.IndexNumber == null) return 0;
  return regular.IndexNumber === special.AirsBeforeEpisodeNumber ? 1 : compare(regular.IndexNumber, special.AirsBeforeEpisodeNumber);
}

export function airedEpisodeOrder(a: AiredEpisode, b: AiredEpisode) {
  const specialA = a.ParentIndexNumber === 0;
  const specialB = b.ParentIndexNumber === 0;
  if (specialA && specialB) return compare(specialOrder(a), specialOrder(b));
  if (specialA) return -regularToSpecial(b, a);
  if (specialB) return regularToSpecial(a, b);
  const result = compare((Math.imul(a.ParentIndexNumber ?? -1, 1000) + (a.IndexNumber ?? -1)) | 0,
    (Math.imul(b.ParentIndexNumber ?? -1, 1000) + (b.IndexNumber ?? -1)) | 0);
  return result || (a.PremiereDate != null && b.PremiereDate != null ? compare(dateTicks(a.PremiereDate), dateTicks(b.PremiereDate)) : 0);
}

export const sortAiredEpisodes = <Episode extends AiredEpisode>(episodes: Episode[]) => sortNative(episodes, airedEpisodeOrder);

export async function nextUpTopParentIds<State extends NextUpState, User extends NextUpUser>(parents: readonly NextUpParent[], state: State,
  physicalIdsFor: (folder: NextUpParent, state: State) => readonly string[] | null | undefined, user: User, library: NextUpLibrary<State, User>) {
  // LibraryManager checks ICollectionFolder, implemented by both
  // CollectionFolder and BasePluginFolder. A PlaylistsFolder alongside
  // physical libraries must not force the entire set into ancestor mode.
  // Ordinary Folder/Series scopes still have no TopParentIds for discovery.
  if (!parents.every(parent => ['CollectionFolder', 'PlaylistsFolder', 'BasePluginFolder', 'UserView'].includes(parent.Type))) {
    return new Set<string>();
  }
  const seen = new Set<string>();
  const visit = async (parent: NextUpParent | undefined): Promise<readonly string[]> => {
    if (!parent || seen.has(idKey(parent.Id))) return [];
    seen.add(idKey(parent.Id));
    if (parent.Type === 'CollectionFolder') return physicalIdsFor(parent, state) ?? [];
    if (parent.Type === 'PlaylistsFolder') return [parent.Id];
    if (parent.Type === 'UserView') {
      if (ordinalIgnoreCaseEquals(parent.ViewType, 'livetv')) return [parent.Id];
      const reference = nonemptyId(parent.DisplayParentId) ? parent.DisplayParentId : parent.ParentId;
      if (nonemptyId(reference)) return visit(state.byId.get(idKey(reference)));
      if (parent.ViewType != null && !['movies', 'tvshows']
        .some(type => ordinalIgnoreCaseEquals(parent.ViewType, type))) return [];
      const source = await library.rootFolderPlan(state), offset = source.values.length;
      const sql = nativeTextSql(state.db.schemaName), result: string[] = [];
      if (!user) throw new TypeError('Next Up grouped folders require a user.');
      for (let after = 0n;;) {
        const rows = (await state.db.client.query<RootSlotRow>({ text: `SELECT folder."Ordinal",folder."SlotKey" FROM (${source.text}) folder
          WHERE folder."Ordinal">$${offset + 1} AND folder."NativeType"=$${offset + 2}::bytea
            AND ${sql.guidKey('folder."Id"')}=ANY($${offset + 3}::text[]) ORDER BY folder."Ordinal" LIMIT 128`,
          values: [...source.values, after, nativeTextBytes('MediaBrowser.Controller.Entities.CollectionFolder'),
            (user.Configuration?.GroupedFolders ?? []).map(idKey)] })).rows;
        if (!rows.length) return result;
        for (const row of rows) await library.withRootFolderSlot(state, row.SlotKey, async item => {
          if ((item.CollectionType == null || ordinalIgnoreCaseEquals(item.CollectionType, parent.ViewType))
            && await library.isItemVisible(item, user, state)) result.push(...await visit(item));
        });
        after = BigInt(rows[rows.length - 1].Ordinal);
      }
    }
    const top = state.byId.get(idKey(repositoryTopParentId(parent)));
    return top ? [top.Id] : [];
  };
  const ids: string[] = [];
  for (const parent of parents) ids.push(...await visit(parent));
  return new Set(ids.map(idKey));
}
