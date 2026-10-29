import { readNativeImageRows } from '../database/native-relation-order.js';
import type { NativeRelationDatabase } from '../database/native-relation-order.js';

export function readItemImageRows(db: NativeRelationDatabase, itemId: string) {
  return readNativeImageRows(db, [itemId]);
}
