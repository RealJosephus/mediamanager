import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readServerIdentity } from '../../src/core/server-identity.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { directory } from '../../src/migration/emby/files.js';
import { embyLibraryMounts } from '../../src/migration/emby/mounts.js';
import { pendingJellyfinLogins } from '../../src/migration/jellyfin-stream.js';
import { localFolders, planLocalMedia, rcloneMountPoints } from '../../src/migration/library-storage-plan.js';
import { verifyProductionDatabaseContract } from '../../src/production-target.js';
import { isCliEntry } from '../cli-entry.ts';
import { parseNamedOptions, readExplicitPostgresSchema, readExplicitPostgresUrl, readStableJsonFile, runDatabaseCli } from './cli-common.ts';

const usage = `
Usage:
  npm run instance:storage -- --instance <MediaManager-root> --schema <schema> --postgres-url-env <variable>
  npm run instance:storage -- --jellyfin-data <program-data> | --emby <stopped-program-data>

Run on the destination as its service account. Review private paths in the
result. Use --paths <JSON> to map original folder names to absolute local
folders, including mounted rclone directories. Pass --rclone-mounts <JSON>
for optional output from an existing rclone rc mount/listmounts session.
Use --output <new-file> to save a read-only storage definition after review.
An empty directory or a whole drive requires an explicit path mapping.
No server, remote, mount or existing file is changed.
`;

export async function planStorage(argv: readonly string[], environment = process.env, reviewed = new Map<string, string>(),
  { returningToJellyfin = false } = {}) {
  const args = parseNamedOptions(argv, { optional: ['--instance', '--schema', '--postgres-url-env', '--jellyfin-data',
    '--emby', '--paths', '--rclone-mounts', '--output'] });
  const instance = args['--instance'], jellyfin = args['--jellyfin-data'], emby = args['--emby'];
  const source = instance ?? jellyfin ?? emby;
  if (!source || [instance, jellyfin, emby].filter(Boolean).length !== 1 || !path.isAbsolute(source)) throw new Error(usage);
  if (!instance && (args['--schema'] || args['--postgres-url-env'])) throw new Error('Database options require --instance');
  const root = await directory(source);
  const programData = instance ? path.join(root, 'data') : root;
  let contract, pendingLogins = 0;
  if (instance) {
    const id = await readServerIdentity(path.join(programData, 'data'));
    const db = await PostgresDatabase.open({ connectionString: readExplicitPostgresUrl(args, environment),
      schema: readExplicitPostgresSchema(args), deferRuntimeSchemaInitialization: true });
    try {
      contract = await verifyProductionDatabaseContract(db, id);
      if (returningToJellyfin) pendingLogins = await pendingJellyfinLogins(db);
    }
    finally { await db.close(); }
  } else contract = emby ? await embyLibraryMounts(root) : { mounts: [] };
  const paths = args['--paths'] && await readStableJsonFile(args['--paths'], 'media folders', localFolders);
  const mounts = args['--rclone-mounts'] && await readStableJsonFile(args['--rclone-mounts'], 'rclone mount list', rcloneMountPoints);
  const overrides = new Map([...(paths ? paths.value : []), ...reviewed]);
  const { definition, ...review } = await planLocalMedia(programData, contract, overrides, mounts ? mounts.value : undefined);
  const output = args['--output'];
  if (output && !path.isAbsolute(output)) throw new Error('Use an absolute storage configuration filename.');
  if (output && review.ready && review.folders.length) {
    await writeFile(output, JSON.stringify(definition, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    return { ...review, output, ...pendingLogins && { pendingLogins } };
  }
  return { ...review, output: null, ...pendingLogins && { pendingLogins } };
}

if (isCliEntry(import.meta)) {
  process.exitCode = await runDatabaseCli({ argv: process.argv.slice(2), usage, operation: args => planStorage(args) });
}
