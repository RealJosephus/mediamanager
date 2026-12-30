import pg from 'pg';
import path from 'node:path';
import { quoteIdentifier } from '../../src/database/model.js';
import { directory, fileHash, stateDirectory } from '../../src/migration/emby/files.js';
import { readExplicitPostgresSchema } from './cli-common.ts';

// Keep the binding in the stopped schema's private control namespace.
// Neither the browser nor an imported file can select a PostgreSQL schema.
// The manifest seals the original server ID, field differences, private
// files, artwork identity and normalized PostgreSQL catalog fingerprint.
export async function handoffDigest(root: string) {
  const state = await directory(path.join(root, stateDirectory));
  return fileHash(path.join(state, 'manifest.json'));
}

export async function rememberHandoff(connectionString: string, schema: string, root: string) {
  const digest = await handoffDigest(root);
  const table = quoteIdentifier(readExplicitPostgresSchema({ '--schema': schema }) + '__mm') + '.emby_handoff';
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('CREATE TABLE IF NOT EXISTS ' + table + ' (manifest text PRIMARY KEY)');
    await client.query('INSERT INTO ' + table + ' (manifest) VALUES ($1) ON CONFLICT DO NOTHING', [digest]);
    await client.query('COMMIT');
  } finally { await client.end(); }
}

export async function previousHandoff(connectionString: string, digest: string) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const tables = await client.query<{ name: string }>(
      "SELECT n.nspname AS name FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace " +
      "WHERE c.relname='emby_handoff' AND c.relkind='r' AND c.relowner=CURRENT_USER::regrole AND n.nspowner=c.relowner " +
      "AND n.nspname ~ '^[A-Za-z_][A-Za-z0-9_]{0,39}__mm$'");
    let found: string | undefined;
    for (const { name } of tables.rows) {
      const table = quoteIdentifier(name) + '.emby_handoff';
      if (!(await client.query('SELECT 1 FROM ONLY ' + table + ' WHERE manifest=$1', [digest])).rowCount) continue;
      if (found) return; // Ambiguous restored copies need an explicit operator selection.
      found = name.slice(0, -4);
    }
    return found;
  } finally { await client.end(); }
}
