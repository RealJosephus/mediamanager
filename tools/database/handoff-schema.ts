import pg from 'pg';
import path from 'node:path';
import { quoteIdentifier } from '../../src/database/model.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { directory, fileHash, stateDirectory } from '../../src/migration/emby/files.js';
import { metadataVolumeIdentity } from '../../src/migration/metadata-volume.js';
import { readExplicitPostgresSchema } from './cli-common.ts';
import { readCatalogReceipts, type CatalogReceipt } from './retained-catalogs.ts';

// Count each table, its indexes and its TOAST relation once. This measures
// the existing installation, not an estimate for SQLite or the cluster WAL.
async function allocated(client: pg.Client, schemas: string[]) {
  const { rows } = await client.query<{ bytes: string | null }>(
    'SELECT sum(pg_catalog.pg_total_relation_size(c.oid))::text AS bytes ' +
    'FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace ' +
    "WHERE n.nspname = ANY($1::name[]) AND c.relkind IN ('r', 'm', 'S')",
    [schemas.flatMap(schema => [schema, schema + '__mm'])]);
  const bytes = rows[0]?.bytes;
  if (!bytes) throw new Error('The retained installation could not be measured.');
  return bytes;
}

async function ownedControls(client: pg.Client) {
  const { rows } = await client.query<{ name: string; application: string; control: string }>(
    'SELECT n.nspname AS name, a.oid::text AS application, n.oid::text AS control ' +
    'FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace ' +
    "JOIN pg_catalog.pg_namespace a ON a.nspname=left(n.nspname, -4) AND a.nspowner=n.nspowner " +
    "WHERE c.relname='state' AND c.relkind='r' AND c.relowner=CURRENT_USER::regrole AND n.nspowner=c.relowner " +
    "AND EXISTS (SELECT 1 FROM pg_catalog.pg_class f WHERE f.relnamespace=n.oid AND f.relname='intro_skipper_format') " +
    "AND n.nspname ~ '^[A-Za-z_][A-Za-z0-9_]{0,39}__mm$' ORDER BY n.oid");
  return rows;
}

// These are local creation receipts, never schema selectors. A restored
// copy, an unrelated installation or a reused name cannot inherit a charge.
type Installations = { catalogs: string[]; setups: string[]; native?: CatalogReceipt[] };
type Usage = { count: number; bytes: string };
type Footprint = { retainedInstallations?: Installations; retainedPostgresBytes?: string;
  earlierPostgres?: Usage; setupPostgres?: Usage };

export async function postgresFootprint(connectionString: string, current?: string, setup?: string): Promise<Footprint> {
  if (!current && !setup) return {};
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const controls = await ownedControls(client);
    const result: Footprint = {};
    const retained: Installations = { catalogs: [], setups: [] };
    const earlier: string[] = [], wizards: string[] = [];
    let parents = new Set<string>(), seeds = new Set<string>();
    async function read(row: typeof controls[number], key: string) {
      const { rows } = await client.query<{ value: string }>(
        'SELECT value FROM ONLY ' + quoteIdentifier(row.name) + '.state WHERE key=$1', [key]);
      return rows[0]?.value;
    }
    async function creation(row: typeof controls[number], direct: boolean) {
      const receipt = await read(row, 'schemaCreation');
      if (!receipt || !direct && !parents.has(receipt) && !seeds.has(receipt)) return;
      const owner = JSON.parse(receipt);
      if (typeof owner?.id === 'string' && owner.applicationOid === row.application && owner.controlOid === row.control)
        return receipt;
    }
    const active = current && controls.find(row => row.name === current + '__mm');
    if (active && current) {
      result.retainedPostgresBytes = await allocated(client, [current]);
      const receipt = await creation(active, true);
      if (receipt) retained.catalogs.push(receipt);
      const saved = receipt && await read(active, 'retainedInstallations');
      if (saved) {
        const history = JSON.parse(saved);
        if (!Array.isArray(history?.catalogs) || !Array.isArray(history?.setups)) throw new Error('Invalid installation history.');
        parents = new Set(history.catalogs);
        seeds = new Set(history.setups);
        if (history.native !== undefined) retained.native = readCatalogReceipts(history.native);
      }
    }
    for (const row of controls) {
      const schema = row.name.slice(0, -4);
      if (schema === current || schema !== setup && !parents.size && !seeds.size) continue;
      const receipt = await creation(row, schema === setup);
      if (!receipt) continue;
      if (schema !== setup && parents.has(receipt)) {
        retained.catalogs.push(receipt);
        earlier.push(schema);
      } else if (schema === setup || seeds.has(receipt)) {
        retained.setups.push(receipt);
        wizards.push(schema);
      }
    }
    if (earlier.length) result.earlierPostgres = { count: earlier.length, bytes: await allocated(client, earlier) };
    if (wizards.length) result.setupPostgres = { count: wizards.length, bytes: await allocated(client, wizards) };
    if (retained.catalogs.length || retained.setups.length) result.retainedInstallations = retained;
    return result;
  } finally { await client.end(); }
}

export async function rememberInstallations(connectionString: string, schema: string, retained: Installations) {
  const database = await PostgresDatabase.open({ connectionString, schema, deferRuntimeSchemaInitialization: true });
  try {
    const value = JSON.stringify(retained);
    await database.setState('retainedInstallations', value, { ifAbsent: true });
    if (await database.getState('retainedInstallations') !== value) throw new Error('The previous installations changed.');
  } finally { await database.close(); }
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

export async function previousJellyfinHandoff(connectionString: string, serverId: string, data: string, artworkId: string) {
  return previousHandoff(connectionString, await jellyfinStorage(serverId, data, artworkId), 'jellyfinHandoff');
}

export async function previousHandoff(connectionString: string, digest: string, key: HandoffKey = 'embyHandoff') {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    let found: string | undefined;
    for (const { name } of await ownedControls(client)) {
      const table = quoteIdentifier(name) + '.state';
      if (!(await client.query("SELECT 1 FROM ONLY " + table + " WHERE key=$1 AND value=$2", [key, digest])).rowCount) continue;
      if (found) return; // Ambiguous restored copies need an explicit operator selection.
      found = name.slice(0, -4);
    }
    return found;
  } finally { await client.end(); }
}
