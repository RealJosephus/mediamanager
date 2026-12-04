export async function dropPostgresTemporaryTables(database, quotedNames) {
  if (database.connectionReleaseError) return;
  try {
    await database.client.query(`DROP TABLE IF EXISTS ${quotedNames.map(name => `pg_temp.${name}`).join(', ')}`);
  } catch (error) {
    // The failed transaction already owns rollback of its temporary objects.
    if (database.inTransaction && error?.code === '25P02') return;
    database.discardConnection?.(error);
    throw error;
  }
}
