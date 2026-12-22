import type { NativeItemEntity } from './native-item-entity-contracts.js';
import { MetadataItemChangedError } from '../metadata/metadata-baseline.js';

// The collection manager serializes membership edits. Metadata reads run
// independently and can hold the very same cached receiver across awaits.
const edits = new WeakMap<NativeItemEntity, { active: boolean }>();

export async function editCollection<Result>(item: NativeItemEntity, operation: () => Result) {
  const edit = { active: true };
  edits.set(item, edit);
  try { return await operation(); }
  finally { edit.active = false; }
}

export function observeCollectionEdit(item: NativeItemEntity) {
  const previous = edits.get(item);
  const startedDuringEdit = previous?.active;
  return () => {
    if (startedDuringEdit || edits.get(item) !== previous) throw new MetadataItemChangedError(item.Id);
  };
}
