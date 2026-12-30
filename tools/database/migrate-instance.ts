import { createHash } from 'node:crypto';
import { mkdir, rename, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { bindMetadataVolume, metadataVolumeIdentity, metadataVolumeMarker, verifyMetadataVolume } from '../../src/migration/metadata-volume.js';
import { inspectMetadata } from '../../src/migration/metadata-inventory.js';
import { verifyJellyfinAssets, verifyPostgresAssets } from '../../src/migration/jellyfin-assets.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { inspectInstanceConfiguration } from '../../src/configuration.js';
import { checkJellyfinLayout } from '../../src/database/sqlite-schema.js';
import { cloneDirectory, directory, exists, fileHash, inside, inventory } from '../../src/migration/emby/files.js';
import { discoverInstanceState } from '../../src/migration/instance-state.js';
import { isCliEntry } from '../cli-entry.ts';
import { inspectStoppedSqlite, parseNamedOptions, readExplicitPostgresSchema, readExplicitPostgresUrl, reserveStoppedSqlite,
  runDatabaseCli } from './cli-common.ts';
import { exportJellyfinSqlite } from './export-jellyfin.ts';
import { reconcileSkipperCopies } from './intro-skipper-data.ts';
import { checkUnusedMetadata, jellyfinLayout } from './jellyfin-layout.ts';
import { planStorage } from './plan-storage.ts';
import { importPreparedDatabase } from './prepare-instance.ts';

const usage = `
Usage:
  npm run instance:migrate -- --jellyfin auto|<program-data> [--config <dir>] [--log <dir>] [--cache <dir>] [--metadata-root <dir>] [--mode copy|compact] [--mount-contract <json>]
  npm run instance:migrate -- --return <MediaManager-root> --schema <schema> --postgres-url-env <variable>

Review first. Add --output <new-bundle> to check a local destination.
Write only with --stopped confirmed, --output, --schema and --postgres-url-env.
Use a new schema on import. Stop both services and choose a private location
outside all source, media and installation directories. Use --metadata reuse
only for a durable physical directory under a single service's ownership.
It must survive uninstall. Otherwise a verified independent copy is made.
Compact imports reserve the stopped local SQLite file until verification,
without staging a second main database. PostgreSQL still needs its own space.
Use --paths <json> and --rclone-mounts <json> as for instance:storage.
The result is offline. Neither service is started, uninstalled or replaced.
`;

const local = process.platform === 'win32' ? 'windows' : 'posix';
export class MountedDatabaseError extends Error {}
function hash(input: unknown) {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}
const overlap = (a: string, b: string) => inside(a, b) || inside(b, a);

export async function migrateInstance(argv: readonly string[], environment = process.env, reviewed = new Map<string, string>(),
  beforePublication?: () => Promise<void>) {
  const args = parseNamedOptions(argv, { optional: ['--jellyfin', '--return', '--config', '--cache', '--log',
    '--metadata-root', '--metadata', '--mode', '--schema', '--postgres-url-env', '--output', '--stopped',
    '--mount-contract', '--paths', '--rclone-mounts', '--expect-server-id'] });
  const source = args['--jellyfin'] ?? args['--return'], returning = !!args['--return'];
  const write = args['--stopped'] === 'confirmed', compact = args['--mode'] === 'compact';
  if (!source || !!args['--jellyfin'] === returning || args['--stopped'] && !write
    || args['--mode'] && !['copy', 'compact'].includes(args['--mode'])
    || returning && ['--mode', '--config', '--cache', '--log', '--metadata-root', '--mount-contract'].some(k => args[k])
    || write && !args['--output']) throw new Error(usage);
  const schema = returning || write ? readExplicitPostgresSchema(args) : undefined;
  const variable = args['--postgres-url-env'];
  if (returning || write) readExplicitPostgresUrl(args, environment);
  const pg = schema && variable ? ['--schema', schema, '--postgres-url-env', variable] : [];
  const layout = await jellyfinLayout(source, returning, args, environment);
  const { paths, sqlite, serverId, roots, metadataMode } = layout;
  await verifyMetadataVolume(layout.parent, serverId, paths.metadata, undefined, paths.config);
  const volume = metadataMode === 'reuse' ? await metadataVolumeIdentity(paths.metadata!) : undefined;
  if (args['--expect-server-id'] && args['--expect-server-id'] !== serverId)
    throw new Error('The server identity changed. Review the installation again.');
  const storageArgs = ['--paths', '--rclone-mounts'].flatMap(k => args[k] ? [k, args[k]] : []);
  const storage = await planStorage([...(returning ? ['--instance', source, ...pg] : ['--jellyfin-data', paths.data]),
    ...storageArgs], environment, reviewed, { returningToJellyfin: returning });
  const bundle = args['--output'] && path.resolve(args['--output']);
  // The media can live on rclone while SQLite stays local. Validate the
  // actual database locations, independently of the library paths.
  if (storage.rclone.some(root => !returning && inside(root, sqlite) || bundle && inside(root, bundle)))
    throw new MountedDatabaseError('Keep the stopped SQLite database and migration workspace on local storage outside rclone. Media folders may stay mounted.');
  if (bundle) {
    if (!path.isAbsolute(args['--output']!) || process.platform === 'win32' && bundle.startsWith('\\\\'))
      throw new Error('Use an absolute local output path.');
    await directory(path.dirname(bundle));
    if (await exists(bundle)) throw new Error('The migration output must not already exist.');
    if ([...roots, ...returning ? [layout.parent] : []].some(root => overlap(root, bundle)))
      throw new Error('The output overlaps a source directory.');
  }
  for (const row of storage.folders) {
    const originals = row.style === local && !row.identityRoot.startsWith('\\\\') ? [row.identityRoot] : [];
    for (const media of new Set([...originals, ...row.status === 'readable' || row.status === 'empty' ? [row.root] : []])) {
      if (roots.some(root => overlap(root, media)) || bundle && overlap(bundle, media))
        throw new Error('Program data or output overlaps a media directory. Separate the roots first.');
    }
  }
  const database = returning ? undefined : (await inspectStoppedSqlite(sqlite)).before;
  const free = bundle && await statfs(path.dirname(bundle), { bigint: true });
  const available = free ? free.bavail * free.bsize : undefined;
  const insufficientSpace = !!database && !compact && available !== undefined && available <= database.size;
  const receipt = {
    operation: returning ? 'return-to-jellyfin' : 'import-from-jellyfin', serverId, schema, paths, metadataMode,
    databaseMode: returning ? 'build-at-destination' : compact ? 'reserved-source' : 'independent-copy',
    databaseBytes: database?.size.toString(), availableBytes: available?.toString(),
    ...insufficientSpace && { insufficientSpace: true },
    keepMetadataDirectory: metadataMode === 'reuse' ? paths.metadata : undefined,
    output: bundle, storage, pendingLogins: returning ? storage.pendingLogins : undefined,
  };
  if (!write) return { ...receipt, reviewOnly: true, verified: false } as const;
  if (!bundle || !variable || !schema) throw new Error(usage);
  if (insufficientSpace)
    throw new Error('Insufficient space for the main database copy. Review compact mode or choose another volume.');

  const target = path.join(bundle, 'instance'), stage = path.join(bundle, '.staging');
  // Jellyfin keeps library definitions under the program data root. Both
  // directions must use the final name, never the temporary staging path.
  const relocation = {
    instanceStatePaths: { programData: paths.data, metadata: layout.metadataIdentity },
    targetInstanceStatePaths: { programData: path.join(target, 'data'),
      metadata: metadataMode === 'reuse' ? paths.metadata! : path.join(target, 'data/metadata') },
  };
  const sections = Object.entries(paths).map(([name, root]) => {
    const destination = path.join(stage, name === 'metadata' ? 'data/metadata' : name);
    const exclude = new Set(roots.filter(other => root && other !== root && inside(root, other))
      .map(other => path.relative(root!, other).split(path.sep).join('/')));
    // A verified, independent copy must not depend on the old volume.
    // For reuse the staged configuration receives a fresh binding.
    if (name === 'config' || name === 'data' && layout.parent === root) exclude.add(metadataVolumeMarker);
    if (name === 'data') {
      if (layout.unusedMetadata) exclude.add('metadata');
      for (const suffix of ['', '-wal', '-journal', '-shm'])
        exclude.add('data/jellyfin.db' + suffix);
    }
    return { name, root, destination, exclude };
  });
  // Hash before SQLite acquires its POSIX locks. Recheck the file generation
  // through lstat from acquisition to close, without another ordinary open.
  const sqliteDigest = database && await fileHash(sqlite);
  const generation = async () => {
    const records = [];
    for (const { name, root, exclude } of sections) {
      if (!root) continue;
      if (name === 'metadata' && volume) {
        // No artwork is written or relocated. Pin the mounted directory and
        // its per-entry generations without rereading every image into a
        // separate inventory on each side of the database transaction.
        if (volume !== await metadataVolumeIdentity(root)) throw new Error('The active metadata volume changed.');
        records.push([name, volume, (await inspectMetadata(root)).revision]);
      } else records.push([name, await inventory(root, { exclude })]);
    }
    if (sqliteDigest) records.push(['sqlite', sqliteDigest]);
    if (layout.unusedMetadata) await checkUnusedMetadata(layout.unusedMetadata);
    return hash(records);
  };

  const reserved = !returning ? await reserveStoppedSqlite(sqlite, { expected: database, checkLayout: checkJellyfinLayout }) : undefined;
  const sharedRoots = {
    metadata: paths.metadata!, metadataIdentity: layout.metadataIdentity, folders: storage.folders,
    programData: returning ? path.join(stage, 'data') : paths.data,
    programDataIdentity: returning ? path.join(target, 'data') : paths.data,
  };
  const verifyShared = (filename: string) => verifyJellyfinAssets(filename, sharedRoots);
  const result = await (async () => {
    try {
      const digest = await generation();
      if (volume && returning) {
        const db = await PostgresDatabase.open({ connectionString: readExplicitPostgresUrl(args, environment),
          schema, deferRuntimeSchemaInitialization: true });
        try {
          await verifyPostgresAssets(db, { ...sharedRoots, programData: paths.data, programDataIdentity: paths.data });
        } finally { await db.close(); }
      }
      if (volume && reserved) await verifyShared(sqlite);
      const check = async () => {
        await reserved?.assertUnchanged();
        if (digest !== await generation()) throw new Error('Source files changed. The new instance cannot be published.');
        if (volume && reserved) await verifyShared(sqlite);
      };
      await mkdir(bundle, { mode: 0o700 });
      await mkdir(stage, { mode: 0o700 });
      for (const { name, root, destination, exclude } of sections) {
        if (name === 'metadata' && metadataMode === 'reuse') continue;
        if (root) await cloneDirectory(root, destination, { exclude, metadataRoot: paths.metadata });
        else await mkdir(destination, { mode: 0o700 });
      }
      if (layout.xml) await writeFile(path.join(stage, 'config/system.xml'), layout.xml);
      if (volume) await bindMetadataVolume(stage, serverId, volume);
      const current = await inspectInstanceConfiguration(stage);
      const artwork = metadataMode === 'reuse' ? paths.metadata! : path.join(stage, 'data/metadata');
      if (current.serverId !== serverId || path.relative(current.metadataPath, artwork))
        throw new Error('The staged identity or metadata path does not match the reviewed instance.');
      await check();
      const file = path.join(stage, 'data/data/jellyfin.db');
      if (!returning && reserved) {
        if (!compact) await reserved.copyTo(file);
        const snapshot = compact ? async (_: string, { whileLocked }: { whileLocked(): Promise<void> }) => {
          await whileLocked();
          return { ...reserved, close: () => undefined };
        } : reserveStoppedSqlite;
        return await importPreparedDatabase(stage, compact ? sqlite : file, serverId, digest, variable, schema,
          args['--mount-contract'], environment, snapshot, check, relocation);
      }
      const plugin = path.join(bundle, '.plugin-snapshot');
      const exported = await exportJellyfinSqlite([...pg, '--expect-server-id', serverId,
        '--output', file, '--intro-skipper-output', plugin], { environment, relocation });
      const issues = await reconcileSkipperCopies(path.join(path.dirname(file), 'introskipper'), plugin, {
        files: (exported.introSkipperDatabases ?? []).map(name => ({ name })), baseline: exported.introSkipperCapture,
      });
      if (issues.length) throw new Error('Conflicting Intro Skipper databases. Review the private staging directory.');
      const verified = await discoverInstanceState({ instanceRoot: stage });
      if (verified.identity.serverId !== serverId) throw new Error('Returned server identity changed.');
      if (volume) await verifyShared(file);
      await check();
      return exported;
    } finally { await reserved?.close(); }
  })();
  if (!result.verified) throw new Error('Database verification failed.');
  if (volume) await verifyMetadataVolume(stage, serverId, paths.metadata, volume);
  await beforePublication?.();
  if (await exists(target)) throw new Error('Unexpected directory in private output.');
  await rename(stage, target);
  return { ...receipt, reviewOnly: false, verified: true, instancePath: target, tables: result.tables,
    pendingLogins: 'pendingLogins' in result ? result.pendingLogins : undefined,
    ...(returning ? { jellyfinArguments: ['--datadir', path.join(target, 'data'), '--configdir', path.join(target, 'config'),
      '--cachedir', path.join(target, 'cache'), '--logdir', path.join(target, 'log')] } : {}) } as const;
}
if (isCliEntry(import.meta)) {
  process.exitCode = await runDatabaseCli({ argv: process.argv.slice(2), usage, operation: args => migrateInstance(args) });
}
