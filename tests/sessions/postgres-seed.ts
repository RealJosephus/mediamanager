import { dependencyOrder } from '../../src/database/model.js';

const idKey = (value: string) => String(value ?? '').replaceAll('-', '').toLowerCase();
const emptyId = (value: string) => !value || /^0+$/u.test(idKey(value));

async function seedBaseItems<Entry>(database: import('../../src/database/postgres.js').PostgresDatabase, rows: Iterable<Entry>) {
  const remaining = [...rows];
  const seedIds = new Set((remaining as Array<{ Id: string; }>).map((row: { Id: string; }) => idKey(row.Id)));
  const inserted = new Set<string>();
  while (remaining.length) {
    let progressed = false;
    for (let index = 0; index < remaining.length;) {
      const row = (remaining[index] as { Id: string; ParentId: unknown; OwnerId: unknown });
      const rowId = idKey(row.Id);
      const ready = [row.ParentId, row.OwnerId].every(reference => {
        const key = idKey((reference as string));
        return emptyId((reference as string)) || key === rowId || !seedIds.has(key) || inserted.has(key);
      });
      if (!ready) { index++; continue; }
      await database.insert('BaseItems', row);
      inserted.add(rowId);
      remaining.splice(index, 1);
      progressed = true;
    }
    if (!progressed) {
      throw new Error(`BaseItems seed contains a ParentId/OwnerId cycle: ${(remaining as Array<{ Id: unknown; }>).map((row: { Id: unknown; }) => row.Id).join(', ')}`);
    }
  }
}

export async function seedPostgresRuntime(database: import('../../src/database/postgres.js').PostgresDatabase, seed: Record<string, unknown>) {
  for (const table of dependencyOrder()) {
    const rows = seed[table.name] ?? [];
    if (table.name === 'BaseItems') await seedBaseItems(database, (rows as Iterable<unknown>));
    else for (const row of (rows as Iterable<unknown>)) await database.insert(table.name, (row as import('../../src/database/postgres-contracts.js').PostgresRow));
  }
  await database.resetSequences();
}
