import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isCliEntry } from '../cli-entry.ts';
import { inspectInstanceConfiguration } from '../../src/configuration.js';
import { withCleanup } from '../../src/core/operation-failure.js';
import { createInstanceSeed } from '../../src/migration/instance-seed.js';
import { discoverInstanceState } from '../../src/migration/instance-state.js';
import { verifyProductionDatabaseContract } from '../../src/production-target.js';
import { cliError, databaseCliExitCodes, parseNamedOptions, readExplicitPostgresSchema,
  readExplicitPostgresUrl, runDatabaseCli } from './cli-common.ts';
import { importJellyfinSqlite } from './import-jellyfin.ts';

const usage = `
Usage:
  npm run instance:prepare -- --new <new-root> [--port 8096] --postgres-url-env <name> --schema <new-schema>
  npm run instance:prepare -- --jellyfin <stopped-copy> (--paths unchanged | --mount-contract <file>) --postgres-url-env <name> --schema <new-schema>

Use an absolute instance path and a new pair of PostgreSQL schemas. The parent
of a new root must exist. Import only an isolated writable copy including data,
config, cache and log. Keep the original stopped and backed up. No running
target is changed. After verified=true, start the returned instance and schema
with the same database. Finish a new setup on the local network.
`;

function invalid(message: string): never {
  throw cliError('USAGE_INSTANCE', message, databaseCliExitCodes.usage);
}

async function seed(root: string, port: string) {
  if (!/^[1-9]\d{0,4}$/u.test(port) || Number(port) > 65535) invalid('Choose an HTTP port from 1 to 65535.');
  // Never reuse an existing directory, even an apparently empty one. If
  // database creation fails, preserve the offline copy for inspection.
  await mkdir(root, { mode: 0o700 });
  await createInstanceSeed(root, randomUUID().replaceAll('-', ''));
  for (const name of ['data/metadata', 'cache', 'log']) await mkdir(path.join(root, name), { mode: 0o700 });
  const file = (name: string, xml: string) => writeFile(path.join(root, 'config', name),
    '<?xml version="1.0" encoding="utf-8"?>\n' + xml + '\n', { flag: 'wx', mode: 0o600 });
  await file('system.xml', '<ServerConfiguration><IsStartupWizardCompleted>false</IsStartupWizardCompleted>'
    + '<ServerName>MediaManager</ServerName><UICulture>en-US</UICulture><MetadataCountryCode>US</MetadataCountryCode>'
    + '<PreferredMetadataLanguage>en</PreferredMetadataLanguage><ContentTypes/></ServerConfiguration>');
  await file('network.xml', '<NetworkConfiguration><EnableRemoteAccess>false</EnableRemoteAccess>'
    + '<InternalHttpPort>' + port + '</InternalHttpPort><PublicPort>' + port + '</PublicPort></NetworkConfiguration>');
}

export async function prepareInstance(argv: readonly string[], environment = process.env) {
  const args = parseNamedOptions(argv, { required: ['--schema', '--postgres-url-env'],
    optional: ['--new', '--jellyfin', '--paths', '--mount-contract', '--port'] });
  const fresh = args['--new'], source = args['--jellyfin'], contract = args['--mount-contract'];
  if (!!fresh === !!source) invalid('Choose either --new or --jellyfin.');
  const root = fresh ?? source!;
  if (!path.isAbsolute(root)) invalid('The instance root must be an absolute path.');
  if (fresh && (contract || args['--paths'])) invalid('A new instance has no imported media paths.');
  if (source && (args['--port'] || (contract ? args['--paths'] !== undefined : args['--paths'] !== 'unchanged'))) {
    invalid('For Jellyfin choose --paths unchanged or a portable --mount-contract. The existing network configuration is retained.');
  }
  const schema = readExplicitPostgresSchema(args);
  readExplicitPostgresUrl(args, environment);
  if (fresh) await seed(root, args['--port'] ?? '8096');
  const state = await discoverInstanceState({ instanceRoot: root });
  const { serverId, digest } = state.identity;
  const temporary = await mkdtemp(path.join(tmpdir(), 'mm-prepare-'));
  return withCleanup(async () => {
    const binding = path.join(temporary, 'binding.json'), mounts = contract ?? path.join(temporary, 'mounts.json');
    await writeFile(binding, JSON.stringify({ serverId, originIdentityDigest: digest }), { mode: 0o600, flag: 'wx' });
    if (!contract) await writeFile(mounts, '{"mounts":[]}', { mode: 0o600, flag: 'wx' });
    const result = await importJellyfinSqlite(['--source', state.paths.sqlite, '--schema', schema,
      '--postgres-url-env', args['--postgres-url-env'], '--instance-binding', binding, '--mount-contract', mounts], {
      environment,
      async initializeTarget(database) {
        const current = await inspectInstanceConfiguration(state.instanceRoot);
        if (current.serverId !== serverId) throw new Error('The server identity changed during import.');
        await verifyProductionDatabaseContract(database, serverId);
        await database.initializeRuntimeSchema();
      },
    });
    if (!result.verified) throw new Error('The instance transfer could not be verified.');
    return { ...result, operation: fresh ? 'create-instance' : 'import-instance', instancePath: state.instanceRoot, serverId };
  }, [() => rm(temporary, { recursive: true, force: true })]);
}

if (isCliEntry(import.meta)) {
  process.exitCode = await runDatabaseCli({ argv: process.argv.slice(2), usage, operation: args => prepareInstance(args) });
}
