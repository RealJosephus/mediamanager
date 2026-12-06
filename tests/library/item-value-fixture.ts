import type { PostgresDatabase } from '../../src/database/postgres.js';

interface ItemValueSeed {
  id: string;
  type: number;
  value: string;
  cleanValue: string;
  items: readonly string[];
}

export async function seedItemValues(database: PostgresDatabase, values: readonly ItemValueSeed[]) {
  for (const value of values) {
    await database.insert('ItemValues', { ItemValueId: value.id, Type: value.type, Value: value.value, CleanValue: value.cleanValue });
    for (const ItemId of value.items) await database.insert('ItemValuesMap', { ItemId, ItemValueId: value.id });
  }
}
