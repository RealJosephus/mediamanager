import type { NativeItemEntity } from './native-item-entity-contracts.js';
import { MetadataItemChangedError } from '../metadata/metadata-baseline.js';

// The collection manager serializes membership edits. Metadata reads run
// independently and can hold the very same cached receiver across awaits.
const edits = new WeakMap<NativeItemEntity, { active: boolean; completed: Promise<void> }>();

/** A read was interrupted before providers or savers could run. */
export class CollectionReadInterrupted extends MetadataItemChangedError {
  readonly completed: Promise<void>;
  constructor(id: string, completed: Promise<void>) {
    super(id);
    this.completed = completed;
  }
}

export async function editCollection<Result>(item: NativeItemEntity, operation: () => Result) {
  const completion = Promise.withResolvers<void>();
  const edit = { active: true, completed: completion.promise };
  edits.set(item, edit);
  try { return await operation(); }
  finally { edit.active = false; completion.resolve(); }
}

export function observeCollectionEdit(item: NativeItemEntity) {
  const previous = edits.get(item);
  const startedDuringEdit = previous?.active;
  return () => {
    const current = edits.get(item);
    if (current && (startedDuringEdit || current !== previous)) throw new CollectionReadInterrupted(item.Id, current.completed);
  };
}
