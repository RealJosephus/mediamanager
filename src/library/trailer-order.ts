import { readNativeTrailerRows } from '../database/native-relation-order.js';
import type { NativeRelationDatabase } from '../database/native-relation-order.js';

export function readItemTrailerRows(db: NativeRelationDatabase, itemId: string) {
  return readNativeTrailerRows(db, [itemId]);
}
