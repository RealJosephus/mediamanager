import { userDataKeys } from '../sessions/user-data.js';
import type { UserDataDatabase } from '../sessions/user-data.js';
import type { UserDataItem } from '../sessions/user-data-contracts.js';
import { itemSaveRelations } from './item-relations.js';
import type { ItemRelationSources } from './item-relations.js';
import { parseNativeCollectionType } from './scan-context.js';

type TopParentCandidate<Id> = Record<string, unknown> & { Id?: Id; Type?: unknown; NativeType?: unknown; CollectionType?: unknown };
export function itemTopParentId<Id>(item: TopParentCandidate<Id>, parents: readonly TopParentCandidate<Id>[] = []): Id | null | undefined {
  const hierarchy = [item, ...parents];
  for (let index = 0; index < hierarchy.length; index++) {
    const current = hierarchy[index], type = String(current.NativeType ?? current.Type).split('.').at(-1) ?? '';
    const nextType = String(hierarchy[index + 1]?.NativeType ?? hierarchy[index + 1]?.Type).split('.').at(-1);
    if (['PlaylistsFolder', 'Channel'].includes(type)
      || ['UserView', 'CollectionFolder'].includes(type) && parseNativeCollectionType(current.CollectionType, true) === 'livetv'
      || nextType === 'AggregateFolder') return current.Id;
  }
  return null;
}

export async function prepareItemSaveTuple(db: UserDataDatabase, item: UserDataItem & Parameters<typeof itemSaveRelations>[0],
  { parents = [], collectionFolders = [] }: ItemRelationSources = {}) {
  const keys = await userDataKeys(db, item);
  const relations = itemSaveRelations(item, { parents, collectionFolders });
  return { keys, relations };
}
