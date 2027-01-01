import pg from 'pg';
import path from 'node:path';
import { quoteIdentifier } from '../../src/database/model.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { directory, fileHash, stateDirectory } from '../../src/migration/emby/files.js';
import { metadataVolumeIdentity } from '../../src/migration/metadata-volume.js';
import { readExplicitPostgresSchema } from './cli-common.ts';

// Count each table, its indexes and its TOAST relation once. This measures
// the existing installation, not an estimate for SQLite or the cluster WAL.
export async function retainedPostgresBytes(connectionString: string, schema: string) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const { rows } = await client.query<{ bytes: string | null }>(
      'SELECT sum(pg_catalog.pg_total_relation_size(c.oid))::text AS bytes ' +
      'FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace ' +
      "WHERE n.nspname IN ($1, $2) AND c.relkind IN ('r', 'm', 'S')", [schema, schema + '__mm']);
    return rows[0]?.bytes ?? undefined;
  } finally { await client.end(); }
}

// Keep the binding in the stopped schema's private control namespace.
// Neither the browser nor an imported file can select a PostgreSQL schema.
// The manifest seals the original server ID, field differences, private
// files, artwork identity and normalized PostgreSQL catalog fingerprint.
export async function handoffDigest(root: string) {
  const state = await directory(path.join(root, stateDirectory));
  return fileHash(path.join(state, 'manifest.json'));
}

export function validFolder(value: unknown): value is string {
  return typeof value === 'string' && /^[\p{Letter}\p{Number}](?:[\p{Letter}\p{Number} _-]{0,62}[\p{Letter}\p{Number}_-])?$/u.test(value);
}

// Keep this convenience hint on the installation that actually imported
// the catalog. It grants no access to additional files or database schemas.
export async function rememberEmbySource(connectionString: string, schema: string, instance: string,
  workspace: string, source: string) {
  const folder = path.relative(workspace, source);
  if (!validFolder(folder)) return;
  const digest = await handoffDigest(instance);
  const database = await PostgresDatabase.open({ connectionString, schema, deferRuntimeSchemaInitialization: true });
  try { await database.setState('embySource', JSON.stringify({ folder, digest })); }
  finally { await database.close(); }
}

export async function rememberedEmbySource(connectionString: string, schema: string, instance: string, workspace: string) {
  const digest = await handoffDigest(instance);
  const database = await PostgresDatabase.open({ connectionString, schema, deferRuntimeSchemaInitialization: true });
  try {
    const raw = await database.getState('embySource');
    if (!raw || raw.length > 1024) return;
    const hint = JSON.parse(raw);
    if (!validFolder(hint?.folder) || hint.digest !== digest) return;
    return await directory(path.join(await directory(workspace), hint.folder));
  } finally { await database.close(); }
}

type HandoffKey = 'embyHandoff' | 'jellyfinHandoff';

async function registerHandoff(connectionString: string, schema: string, key: HandoffKey, value: string) {
  // The control schema itself is fingerprinted. Registration is data
  // belonging to this instance, never a new table or a schema change.
  const database = await PostgresDatabase.open({ connectionString, schema: readExplicitPostgresSchema({ '--schema': schema }),
    deferRuntimeSchemaInitialization: true });
  try {
    await database.setState(key, value);
  } finally { await database.close(); }
}

export async function rememberHandoff(connectionString: string, schema: string, root: string) {
  await registerHandoff(connectionString, schema, 'embyHandoff', await handoffDigest(root));
}

// Native Jellyfin changes its catalog after the handoff. Bind the two
// persistent directories and the server identity instead of a database
// checksum. This record authorizes a size measurement only.
async function jellyfinStorage(serverId: string, data: string, artworkId: string) {
  return JSON.stringify([serverId, await metadataVolumeIdentity(data, 'source'), artworkId]);
}

export async function rememberJellyfinHandoff(connectionString: string, schema: string, serverId: string,
  instance: string, artworkId: string) {
  await registerHandoff(connectionString, schema, 'jellyfinHandoff',
    await jellyfinStorage(serverId, path.join(instance, 'data'), artworkId));
}

export async function retainedJellyfinPostgresBytes(connectionString: string, serverId: string, data: string, artworkId: string) {
  const schema = await previousHandoff(connectionString, await jellyfinStorage(serverId, data, artworkId), 'jellyfinHandoff');
  if (schema) return retainedPostgresBytes(connectionString, schema);
}

export async function previousHandoff(connectionString: string, digest: string, key: HandoffKey = 'embyHandoff') {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const tables = await client.query<{ name: string }>(
      "SELECT n.nspname AS name FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace " +
      "WHERE c.relname='state' AND c.relkind='r' AND c.relowner=CURRENT_USER::regrole AND n.nspowner=c.relowner " +
      "AND EXISTS (SELECT 1 FROM pg_catalog.pg_class f WHERE f.relnamespace=n.oid AND f.relname='intro_skipper_format') " +
      "AND n.nspname ~ '^[A-Za-z_][A-Za-z0-9_]{0,39}__mm$'");
    let found: string | undefined;
    for (const { name } of tables.rows) {
      const table = quoteIdentifier(name) + '.state';
      if (!(await client.query("SELECT 1 FROM ONLY " + table + " WHERE key=$1 AND value=$2", [key, digest])).rowCount) continue;
      if (found) return; // Ambiguous restored copies need an explicit operator selection.
      found = name.slice(0, -4);
    }
    return found;
  } finally { await client.end(); }
}
