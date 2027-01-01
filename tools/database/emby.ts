import { isCliEntry } from '../cli-entry.ts';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { canonicalPortableMountContract } from '../../src/storage/portable-mount-contract.js';
import { exchange, inspectEmby, postgresInput } from '../../src/migration/emby/exchange.js';
import { directory, exists, fileHash, stateDirectory } from '../../src/migration/emby/files.js';
import { localFolders } from '../../src/migration/library-storage-plan.js';
import { pathApi } from '../../src/migration/mounted-asset.js';
import { companionFiles } from '../../src/migration/intro-skipper.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { readServerIdentity } from '../../src/core/server-identity.js';
import { nativeGuid } from '../../src/users/native.js';
import { clrTrim } from '../../src/metadata/whitespace.js';
import { embyLibraryMounts, savedMounts } from '../../src/migration/emby/mounts.js';
import { readIdentityOverrides } from '../../src/migration/emby/identity-map.js';
import { assetRoots } from '../../src/migration/emby/assets.js';
import { importJellyfinSqlite } from './import-jellyfin.ts';
import { exportJellyfinSqlite } from './export-jellyfin.ts';
import { reconcileSkipperCopies, snapshotJellyfinAndSkipper } from './intro-skipper-data.ts';
import {
  parseNamedOptions,
  inspectStoppedSqlite,
  reserveStoppedSqlite,
  SqliteRecoveryRequired,
  closeResources,
  combineOperationAndCleanupError,
  readStableJsonFile,
  readExplicitPostgresUrl,
  readExplicitPostgresSchema,
  collectConnectionSecrets,
  redactMessage,
} from './cli-common.ts';

const usage = [
  'Usage:',
  'emby:inspect -- --source <stopped-Emby-programdata> [--accounts list [--compare-instance <MediaManager-instance> --schema <pg-schema> --postgres-url-env <variable>]]',
  'Use --accounts list only in a private terminal. It prints names, exchange GUIDs and active administrator markers. Review both lists before writing a users map.',
  'emby:import -- --source <stopped-Emby-programdata> --output <new-MediaManager-instance> --schema <new-pg-schema> --postgres-url-env <variable> [--template <stopped-Jellyfin-instance>] [--mount-contract <json>] [--credits-end preserve|runtime] [--admin-user <Emby-name> [--admin-password-env <variable>]]',
  'emby:export -- --source <MediaManager-instance> --output <new-Emby-programdata> --schema <pg-schema> --postgres-url-env <variable> [--template <stopped-Emby-programdata>]',
  'Both directions accept --identity-map <users/items GUID JSON>, --asset-roots <JSON array of {id,identityRoot,directory}>, --metadata-root <physical source metadata directory> and --template-metadata-root <physical template metadata directory>.',
  'For an empty target choose one unique --admin-user. An active administrator with canKeepPassword can use the original Emby login. To assign a new password, supply --admin-password-env.',
  'On a fresh import, other active local administrators with transferable credentials and policies keep their roles and passwords.',
  'When --accounts list shows restoredServerId, omit the administrator options. The previous MediaManager logins will be restored.',
  'For an offline handoff use --metadata reuse. Keep the original program data and the sole writable metadata directory.',
  'Use --paths <JSON object> to map original media folders to approved local mounts for in-place file checks.',
  'For return to Emby supply --template with the retained original. For re-import supply --previous-schema with the stopped MediaManager schema.',
].join('\n');
type ExchangeHooks = Pick<Parameters<typeof exchange>[0], 'afterDatabaseCommit' | 'adminVerifier' | 'reviewedAdministrators' |
  'reviewedLibraries' | 'reviewedInputs' | 'initialHttpPort'>;
type Inspection = Awaited<ReturnType<typeof inspectEmby>> & { managerAccounts?: { id: string; name: string }[] };

async function inspectAccounts(argv: readonly string[], environment: NodeJS.ProcessEnv): Promise<Inspection> {
  const args = parseNamedOptions(argv, { required: ['--source'],
    optional: ['--accounts', '--compare-instance', '--schema', '--postgres-url-env'] });
  if (args['--accounts'] && args['--accounts'] !== 'list') throw new Error('--accounts expects list');
  const root = args['--compare-instance'];
  if (!root) {
    if (args['--schema'] || args['--postgres-url-env']) throw new Error('Database options require --compare-instance');
    return inspectEmby(args['--source'], args['--accounts'] === 'list');
  }
  if (args['--accounts'] !== 'list') throw new Error('--compare-instance requires --accounts list');
  const schema = readExplicitPostgresSchema(args), connectionString = readExplicitPostgresUrl(args, environment);
  const serverId = await readServerIdentity(path.join(root, 'data', 'data'));
  const db = await PostgresDatabase.open({ connectionString, schema, deferRuntimeSchemaInitialization: true });
  let managerAccounts;
  try {
    const binding = await db.readInstanceBinding();
    if (binding?.serverId !== serverId) throw new Error('PostgreSQL is bound to a different MediaManager instance');
    const users = await db.rows('Users', { columns: ['Id', 'Username'], orderBy: [{ column: 'Id' }] });
    managerAccounts = users.map(user => {
      if (!('Id' in user && 'Username' in user && typeof user.Username === 'string')) throw new Error('Invalid MediaManager account');
      return { id: nativeGuid(user.Id), name: user.Username };
    });
  } finally { await db.close(); }
  return { ...await inspectEmby(args['--source'], true), managerAccounts };
}

export function runEmby(command: 'inspect', argv: readonly string[], environment?: NodeJS.ProcessEnv, hooks?: ExchangeHooks): Promise<Inspection>;
export function runEmby(command: 'import' | 'export', argv: readonly string[], environment?: NodeJS.ProcessEnv, hooks?: ExchangeHooks): ReturnType<typeof exchange>;
export function runEmby(command: string | undefined, argv: readonly string[], environment?: NodeJS.ProcessEnv, hooks?: ExchangeHooks):
  Promise<Inspection | Awaited<ReturnType<typeof exchange>>>;
export async function runEmby(command: string | undefined, argv: readonly string[], environment = process.env,
  { afterDatabaseCommit, adminVerifier, reviewedAdministrators, reviewedLibraries, reviewedInputs, initialHttpPort }: ExchangeHooks = {}) {
  if (command === 'inspect') return inspectAccounts(argv, environment);
  if (command !== 'import' && command !== 'export') throw new Error(usage);
  const args = parseNamedOptions(argv, {
    required: ['--source', '--output', '--schema'],
    optional: [
      '--postgres-url',
      '--postgres-url-env',
      '--template',
      '--identity-map',
      '--asset-roots',
      '--metadata-root',
      '--metadata',
      '--paths',
      '--template-metadata-root',
      ...(command === 'import' ? ['--mount-contract', '--admin-user', '--admin-password-env', '--credits-end', '--previous-schema'] : []),
    ],
  });
  const creditsEnd = args['--credits-end'] ?? 'preserve';
  if (creditsEnd !== 'preserve' && creditsEnd !== 'runtime') throw new Error('--credits-end expects preserve or runtime');
  const connectionString = readExplicitPostgresUrl(args, environment);
  readExplicitPostgresSchema(args);
  const pgarg = args['--postgres-url-env']
    ? ['--postgres-url-env', args['--postgres-url-env']]
    : ['--postgres-url', connectionString];
  const common = [...pgarg, '--schema', args['--schema']];
  const reuse = args['--metadata'] === 'reuse';
  if (args['--metadata'] !== undefined && !reuse && args['--metadata'] !== 'copy') throw new Error(usage);
  if (args['--paths']) {
    if (!reuse || reviewedLibraries) throw new Error(usage);
    const folders = (await readStableJsonFile(args['--paths'], 'media folders', localFolders)).value;
    reviewedLibraries = await Promise.all([...folders].sort(([a], [b]) => b.length - a.length).map(async ([identityRoot, root]) => {
      const api = pathApi(identityRoot);
      if (!api.isAbsolute(identityRoot) || api.parse(identityRoot).root === api.resolve(identityRoot))
        throw new Error('Use an absolute media folder identity below a filesystem root.');
      return { identityRoot, root: await directory(root) };
    }));
  }
  const previous = args['--previous-schema'];
  if (previous !== undefined && (!reuse || readExplicitPostgresSchema({ '--schema': previous }) === args['--schema']))
    throw new Error('Supply the previous stopped schema separately from the new PostgreSQL destination.');
  // Compare logical contents verified by the exporter. SQLite page numbers,
  // freelists and write counters can differ between exports of the same rows.
  const verifiedState: NonNullable<NonNullable<Parameters<typeof exportJellyfinSqlite>[1]>['verifiedState']> = result => {
    // History counts alone cannot distinguish upgrades. Sequence values
    // also affect the next native insert even when every row is identical.
    exportedFingerprint = createHash('sha256').update(JSON.stringify([result.nativeSchemaFingerprint,
      result.migrationHistory, result.sqliteSequence.map(({ name, seq }) => [name, String(seq)]),
      result.tables, result.portableMountContract])).digest('hex');
  };
  let exportedFingerprint = '';
  const envKey = args['--admin-password-env'];
  if (envKey !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(envKey)) {
    throw new Error('--admin-password-env must name one environment variable.');
  }
  const adminPassword = envKey && environment[envKey];
  if ((envKey || adminVerifier) && !args['--admin-user'] ||
    envKey && (adminVerifier !== undefined || !adminPassword?.isWellFormed() || !clrTrim(adminPassword)))
    throw new Error(
      'To assign a password, supply --admin-user and a nonempty password environment variable',
    );
  const contract = args['--mount-contract']
    ? (
        await readStableJsonFile(
          args['--mount-contract'],
          'portable mount contract',
          canonicalPortableMountContract,
        )
      ).value
    : undefined;
  return exchange({
    reuse,
    postgresFingerprint: () => exportedFingerprint,
    restorePostgres: previous ? async (filename, serverId) => {
      await exportJellyfinSqlite([...pgarg, '--schema', previous, '--expect-server-id', serverId, '--output', filename],
        { environment, verifiedState });
      return exportedFingerprint;
    } : undefined,
    initialHttpPort,
    publicationKey: {
      ...initialHttpPort !== undefined && { initialHttpPort },
      connection: createHash('sha256').update(connectionString).digest('hex'),
      schema: args['--schema'],
      previous,
      contract,
    },
    afterDatabaseCommit,
    reviewedLibraries,
    reviewedInputs,
    direction: command,
    source: args['--source'],
    output: args['--output'],
    template: args['--template'],
    assetRoots: args['--asset-roots']
      ? (await readStableJsonFile(args['--asset-roots'], 'sidecar roots', assetRoots)).value
      : [],
    metadataRoot: args['--metadata-root'] && path.resolve(args['--metadata-root']),
    templateMetadataRoot: args['--template-metadata-root'] && path.resolve(args['--template-metadata-root']),
    identityMap: args['--identity-map']
      ? (await readStableJsonFile(args['--identity-map'], 'source to target GUID map', readIdentityOverrides)).value
      : undefined,
    adminUser: args['--admin-user'],
    adminPassword,
    adminVerifier,
    reviewedAdministrators,
    creditsEnd,
    prepareSource:
      command === 'export'
        ? async (root, filename, work) => {
            await mkdir(path.dirname(filename), { recursive: true });
            const skipper = path.join(path.dirname(filename), 'introskipper');
            const postgresSkipper = path.join(work, 'postgres-skipper');
            const db = await PostgresDatabase.open({
              connectionString: readExplicitPostgresUrl(args, environment),
              schema: args['--schema'],
              deferRuntimeSchemaInitialization: true,
            });
            try {
              const binding = await db.readInstanceBinding();
              const id = (await readFile(path.join(root, 'data/data/device.txt'), 'utf8'))
                .replace(/^\uFEFF/u, '')
                .trim();
              if (binding?.serverId !== id)
                throw new Error('PostgreSQL is bound to a different MediaManager instance');
            } finally {
              await db.close();
            }
            const exported = await exportJellyfinSqlite([...common, '--output', filename,
              '--intro-skipper-output', postgresSkipper], { environment, verifiedState });
            const issues = await reconcileSkipperCopies(skipper, postgresSkipper, {
              files: (exported.introSkipperDatabases ?? []).map(name => ({ name })),
              baseline: exported.introSkipperCapture,
            });
            for (const issue of issues)
              issue.evidence.postgresCopy = path.join(stateDirectory, 'origin', 'data/data/introskipper', issue.evidence.postgresCopy);
            await mkdir(path.join(root, 'config'), { recursive: true });
            await writeFile(savedMounts(root), JSON.stringify(exported.portableMountContract), { mode: 0o600 });
            return issues;
          }
        : undefined,
    prepareTarget:
      command === 'import'
        ? async (root, filename, sourceId, targetId, work, { capturedSource }) => {
            const dir = path.join(root, stateDirectory);
            const binding = path.join(dir, 'binding.json'),
              mounts = path.join(dir, 'mounts.json');
            await writeFile(
              binding,
              JSON.stringify({
                serverId: targetId.slice('jellyfin:'.length),
                originIdentityDigest: createHash('sha256').update(sourceId).digest('hex'),
              }),
              { mode: 0o600 },
            );
            const selected =
              contract ??
              ((await exists(savedMounts(root)))
                ? canonicalPortableMountContract(JSON.parse(await readFile(savedMounts(root), 'utf8')))
                : await embyLibraryMounts(capturedSource));
            await writeFile(savedMounts(root), JSON.stringify(selected), { mode: 0o600 });
            await writeFile(mounts, JSON.stringify(selected), { mode: 0o600 });
            // The converted database is already a private, closed member of the
            // publication. Only a journalled input needs a separate SQLite backup.
            const staged = await inspectStoppedSqlite(filename).catch((error: unknown) => {
              if (!(error instanceof SqliteRecoveryRequired)) throw error;
            });
            const { main: snapshot, companions } = await snapshotJellyfinAndSkipper(filename,
              path.join(path.dirname(filename), 'introskipper'),
              staged ? (file, options) => reserveStoppedSqlite(file, { ...options, expected: staged.before }) : undefined);
            const stable = postgresInput(work);
            const skipper = path.join(work, 'postgres-skipper');
            const hashes: Record<string, string> = {};
            let operationError;
            try {
              if (companions.length) await mkdir(skipper, { mode: 0o700 });
              for (const { name, snapshot: file } of [{ name: '', snapshot }, ...companions]) {
                if (!name && staged) continue;
                const destination = name ? path.join(skipper, name) : stable;
                await file.assertUnchanged();
                await copyFile(file.filename, destination);
                await file.assertUnchanged();
                hashes[name] = await fileHash(destination);
              }
            } catch (error) {
              operationError = error instanceof Error ? error : new Error(String(error), { cause: error });
            } finally {
              const errors = await closeResources([snapshot, ...companions.map(file => file.snapshot)]);
              const combined = combineOperationAndCleanupError(operationError, errors, 'SNAPSHOT_CLEANUP_FAILED');
              if (combined) throw combined;
            }
            if (staged) {
              // Never close a separate file descriptor while SQLite holds a POSIX reservation.
              hashes[''] = await fileHash(filename);
              await inspectStoppedSqlite(filename, staged.before);
              // Keep the conversion through crash recovery. Successful publication
              // removes the private build, leaving PostgreSQL as the only live catalog.
              await rename(filename, stable);
            } else {
              // A template in WAL mode can leave the converted catalog and
              // recovery files in the unpublished target. The snapshot above
              // already includes its committed changes. Retain the entire
              // closed set in the private build until publication succeeds.
              await inspectStoppedSqlite(stable);
              const retained = path.join(work, 'converted-sqlite');
              await mkdir(retained, { mode: 0o700 });
              for (const suffix of ['', '-journal', '-wal', '-shm']) {
                if (!suffix || await exists(filename + suffix)) {
                  await rename(filename + suffix, path.join(retained, 'jellyfin.db' + suffix));
                }
              }
            }
            return hashes;
          }
        : undefined,
    finishTarget:
      command === 'import'
        ? async (root, work, inputHash, resuming, operationId) => {
            // Older pending jobs may have the catalog in the target, a
            // separate snapshot, or both. Preserve their original input.
            const prepared = postgresInput(work), catalog = path.join(root, 'data/data/jellyfin.db');
            const filename = await exists(prepared) ? prepared : catalog;
            const separate = filename === prepared && await exists(catalog);
            const state = path.join(root, stateDirectory);
            const skipper = path.join(work, 'postgres-skipper');
            const hashes = inputHash;
            if (!hashes || typeof hashes[''] !== 'string') throw new Error('The prepared PostgreSQL input lacks its main SQLite digest');
            const companions = await companionFiles(skipper);
            const assertUnchanged = async (includeMain = true) => {
              if ((await companionFiles(skipper)).length !== Object.keys(hashes).length - 1)
                throw new Error('The prepared Intro Skipper database membership changed');
              for (const [name, hash] of Object.entries(hashes))
                if ((name || includeMain) && await fileHash(name ? path.join(skipper, name) : filename) !== hash)
                  throw new Error('The prepared PostgreSQL input changed' + (name ? ': ' + name : ''));
            };
            let reused: PostgresDatabase | undefined;
            await importJellyfinSqlite(
              [
                ...common,
                '--source',
                filename,
                '--instance-binding',
                path.join(state, 'binding.json'),
                '--mount-contract',
                path.join(state, 'mounts.json'),
                ...(companions.length ? ['--intro-skipper-data', skipper] : []),
              ],
              {
                environment,
                createSourceSnapshot: async (file, options) => {
                  if (separate) return { filename, assertUnchanged, async close() {} };
                  const { before } = await inspectStoppedSqlite(file);
                  await assertUnchanged();
                  const reserved = await reserveStoppedSqlite(file, { ...options, expected: before });
                  return {
                    ...reserved,
                    async assertUnchanged() {
                      await reserved.assertUnchanged();
                      await assertUnchanged(false);
                    },
                  };
                },
                openPostgres: async (options) => {
                  try {
                    return await PostgresDatabase.open({ ...options, creationId: operationId });
                  } catch (error) {
                    if (!resuming) throw error;
                    reused = await PostgresDatabase.open({ ...options, create: false, creationId: operationId });
                    return reused;
                  }
                },
                dropTarget: async (db) => {
                  if (db !== reused) await db.dropSchemasCreatedByThisOpen();
                },
              },
            );
          }
        : undefined,
  });
}
if (isCliEntry(import.meta)) {
  if (process.argv.includes('--help')) console.log(usage);
  else {
    const argv = process.argv.slice(3);
    const secrets = collectConnectionSecrets(argv, process.env);
    try {
      const result = await runEmby(process.argv[2], argv);
      if ('loginAccountIds' in result) {
        const { loginAccountIds: _private, loginNames: _names, ...summary } = result;
        console.log(JSON.stringify(summary, null, 2));
      } else console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      console.error(redactMessage(error instanceof Error ? error.message : String(error), secrets));
      process.exitCode = 1;
    }
  }
}
