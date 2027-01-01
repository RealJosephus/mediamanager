import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inspectInstanceConfiguration } from '../../src/configuration.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import { defaultServerVersion, isServerIdentity } from '../../src/core/server-identity.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { databaseDigest } from '../../src/migration/database-transfer.js';
import { directory, exists, fileHash, inside } from '../../src/migration/emby/files.js';
import { rebaseSystemConfiguration } from '../../src/migration/instance-system-configuration.js';
import { mediaFoldersUnchanged, reviewMediaDirectory, type ReviewedMediaFolder } from '../../src/migration/library-storage-plan.js';
import { createSqliteExportPathProjector, rewritePathCells } from '../../src/migration/sqlite-export-paths.js';
import { verifyProductionDatabaseContract, type ProductionEnvironment } from '../../src/production-target.js';
import type { StorageConfiguration } from '../../src/storage-bootstrap.js';
import { credentialKeyPath } from '../../src/storage/credentials.js';
import { readPortableMountContract } from '../../src/storage/portable-mount-contract.js';
import { backupFormat, payloadPath, publicManifest, stageBackupArchive, withBackupArchive,
  type BackupArchive, type BackupFile } from '../../src/system/backup-archive.js';
import { recoverBackupDatabase } from '../../src/system/backup-database.js';
import { backupDestination, backupRoots, storageDefinitionKey } from '../../src/system/backup-files.js';
import { BackupRejection } from '../../src/system/backup-rejection.js';
import { checkBackupVersions } from '../../src/system/backups.js';
import { inspectWorkspace, ReviewError } from './migration-plan.ts';
import { checkImportedLogin } from './migration-switch.ts';

const invalid = () => new ReviewError('backup-invalid');
type Roots = ReturnType<typeof backupRoots>;
function inventory(archive: BackupArchive, descriptor: unknown, roots: Roots) {
  const raw = failureProperty(descriptor, 'files');
  if (!Array.isArray(raw) || archive.directory.size !== raw.length + 2) throw invalid();
  const files: BackupFile[] = [], seen = new Set<string>();
  const destinations = new Map<string, string>();
  let bytes = 0;
  for (const row of raw) {
    const key = failureProperty(row, 'key'), size = failureProperty(row, 'size'), sha256 = failureProperty(row, 'sha256');
    if (typeof key !== 'string' || seen.has(key.toLowerCase()) || typeof size !== 'number' || size < 0 ||
      !Number.isSafeInteger(size) || archive.directory.get(key)?.size !== size ||
      typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(sha256)) throw invalid();
    seen.add(key.toLowerCase());
    files.push({ key, size, sha256 });
    bytes += size;
    if (key === storageDefinitionKey || /^Database\/(?:catalog\.json|(?:0|[1-9]\d*)\.ndjson)$/u.test(key)) continue;
    const target = backupDestination(roots, key);
    if (destinations.has(target.filename.toLowerCase())) throw invalid();
    destinations.set(target.filename.toLowerCase(), key);
  }
  if (!Number.isSafeInteger(bytes) || !['Config/system.xml', storageDefinitionKey, 'Database/catalog.json'].every(key =>
    files.some(file => file.key === key))) throw invalid();
  return { files, bytes };
}

async function privateKey(filename: string | undefined) {
  if (!filename || !path.isAbsolute(filename)) throw new ReviewError('backup-key');
  const info = await lstat(filename).catch(() => undefined);
  if (!info?.isFile() || info.size !== 32 || process.platform !== 'win32' && info.mode & 0o077)
    throw new ReviewError('backup-key');
  return { filename, hash: await fileHash(filename) };
}

// Application mounts belong to the old machine. The storage host will add
// fresh defaults for the new instance. Preserve user media identities even
// when the operator supplies a replacement connection for another machine.
function connections(input: unknown) {
  const storage = input as StorageConfiguration;
  if (!Array.isArray(storage?.mounts) || !Array.isArray(storage?.instances) || !Array.isArray(storage?.prefixes)) throw invalid();
  const internal = new Set(storage.prefixes.filter(row => row.purpose === 'application').map(row => row.accessRoot));
  const reserved = new Set(storage.mounts.filter(row => internal.has(row.path)).map(row => row.instanceId));
  storage.instances = storage.instances.filter(row => !reserved.has(row.id));
  storage.mounts = storage.mounts.filter(row => !internal.has(row.path));
  storage.prefixes = storage.prefixes.filter(row => row.purpose !== 'application');
  if (storage.mounts.some(row => reserved.has(row.instanceId))) throw new ReviewError('mounts');
  return storage;
}

type LocalFolder = ReviewedMediaFolder & { identityRoot: string; instanceId: string; editable: boolean };

// Keep the original media identity in the database. Only a dedicated
// read-only local connection may be redirected by the first-run wizard.
async function localMedia(definition: StorageConfiguration, replacement: boolean) {
  const media: LocalFolder[] = [];
  for (const prefix of definition.prefixes.filter(row => !row.purpose || row.purpose === 'library')) {
    const mount = definition.mounts.find(row => row.path === prefix.accessRoot);
    const provider = definition.instances.find(row => row.id === mount?.instanceId);
    if (!mount || !provider) throw new ReviewError('mounts');
    if (provider.type !== 'local') continue;
    const folder = provider.config.root;
    if (typeof folder !== 'string' || !folder) throw new ReviewError('mounts');
    const editable = !replacement && (!mount.root || mount.root === '/') && !Object.values(mount.capabilities).some(Boolean)
      && !provider.config.writable && !provider.config.createRoot && definition.mounts.filter(row => row.instanceId === provider.id).length === 1;
    const root = !mount.root || mount.root === '/' ? folder : path.join(folder, mount.root);
    const checked = !path.isAbsolute(folder) || /^(?:\\\\|\/\/)/u.test(folder)
      ? { root, status: 'other-platform' } : await reviewMediaDirectory(root);
    media.push({ ...checked, instanceId: provider.id, identityRoot: prefix.identityRoot, editable });
  }
  return media;
}

const defaultArchive = (workspace: string) => path.join(workspace, 'restore.zip');

// Keep first-run diagnostics independent of the private archive path. Only
// errors reading the ZIP and its headers belong to the archive itself.
async function reviewArchive<T>(source: string, review: (archive: BackupArchive,
  manifest: ReturnType<typeof publicManifest>, descriptor: unknown) => Promise<T>) {
  let opened = false;
  try {
    return await withBackupArchive(source, archive => {
      const manifest = publicManifest(source, archive.json('manifest.json'));
      checkBackupVersions(manifest, defaultServerVersion);
      const descriptor = archive.json('mediamanager.json');
      opened = true;
      return review(archive, manifest, descriptor);
    });
  } catch (error) {
    if (opened) throw error;
    if (error instanceof BackupRejection) {
      if (error.reason === 'newer_server_required') throw new ReviewError('backup-newer');
      if (error.reason === 'unsupported_engine') throw new ReviewError('backup-engine');
    }
    const code = failureProperty(error, 'code');
    if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') throw new ReviewError('backup-missing');
    throw invalid();
  }
}

export function recoveryLocation(env: ProductionEnvironment, workspace: string) {
  // An operator-specified archive may live outside the setup workspace.
  // Do not publish that private path through the first-run API.
  return env.MEDIAMANAGER_RECOVERY_ARCHIVE
    ? { archiveConfigured: true as const }
    : { archive: defaultArchive(workspace) };
}

/** Recovery consumes a file placed by the host operator, never an upload,
 * URL, SQL schema or path selected by an unauthenticated caller. */
export async function reviewRecovery(env: ProductionEnvironment, workspace: string) {
  const root = await directory(workspace);
  const current = env.MEDIAMANAGER_INSTANCE;
  if (!current || root === path.parse(root).root || root.startsWith('\\\\') || inside(current, root)) throw new ReviewError('source');
  const archivePath = env.MEDIAMANAGER_RECOVERY_ARCHIVE || defaultArchive(root);
  if (!path.isAbsolute(archivePath) || !/\.zip$/iu.test(archivePath) ||
      !(await lstat(archivePath).catch(() => undefined))?.isFile()) throw new ReviewError('backup-missing');
  const source = await realpath(archivePath);
  const output = path.join(root, 'restored-' + randomUUID()), schema = 'media_' + randomUUID().replaceAll('-', '');
  const programDataPath = path.join(output, 'data'), dataPath = path.join(programDataPath, 'data');
  const metadataPath = path.join(programDataPath, 'metadata'), configurationDirectoryPath = path.join(output, 'config');
  const network = path.join(current, 'config/network.xml'), listener = await fileHash(network);
  return reviewArchive(source, async (archive, manifest, descriptor) => {
    if (!manifest.Options.Database) throw new ReviewError('backup-database');
    const serverId = failureProperty(descriptor, 'serverId'), metadata = failureProperty(descriptor, 'metadataPath');
    if (failureProperty(descriptor, 'format') !== backupFormat ||
      !isServerIdentity(serverId) || typeof metadata !== 'string' || !metadata) throw invalid();
    const api = /^[A-Za-z]:|^\\/u.test(metadata) ? path.win32 : path.posix;
    const programData = failureProperty(descriptor, 'programDataPath') ??
      (api.basename(metadata) === 'metadata' ? api.dirname(metadata) : undefined);
    if (typeof programData !== 'string' || !programData) throw invalid();
    const roots = backupRoots({ programDataPath, dataPath, metadataPath, defaultMetadataPath: metadataPath,
      configurationDirectoryPath }, manifest.Options);
    // Merge the archive's former fallback directory with the new default.
    // Inventory rejects any two entries that would land on the same file.
    const metadataRoot = roots.find(row => row.prefix === 'Data/metadata');
    if (metadataRoot) roots.push({ ...metadataRoot, prefix: 'Data/metadata-default' });
    const { files, bytes } = inventory(archive, descriptor, roots);
    const { workspaceId } = await inspectWorkspace(root, 2n * BigInt(bytes));
    const replacement = env.MEDIAMANAGER_RECOVERY_STORAGE;
    if (replacement && (!path.isAbsolute(replacement) || !(await lstat(replacement)).isFile())) throw new ReviewError('mounts');
    const archived = connections(archive.json(storageDefinitionKey));
    const definition = replacement ? connections(JSON.parse(await readFile(replacement, 'utf8'))) : archived;
    if (replacement && archived.prefixes.some(old => !definition.prefixes.some(next =>
      (old.purpose ?? 'library') === (next.purpose ?? 'library') && old.identityRoot === next.identityRoot &&
      (old.style ?? 'posix') === (next.style ?? 'posix') && (old.caseSensitive ?? true) === (next.caseSensitive ?? true))))
      throw new ReviewError('mounts');
    const media = await localMedia(definition, !!replacement);
    const encrypted = [...definition.instances, ...definition.streamProxies ?? []].some(row => row.credentials &&
      Object.keys(row.credentials).length);
    const key = encrypted ? await privateKey(env.MEDIAMANAGER_RECOVERY_KEY ||
      (replacement && credentialKeyPath(replacement))) : undefined;
    const revision = archive.revision;
    const summary = { date: String(manifest.DateCreated), version: manifest.ServerVersion, options: manifest.Options,
      serverId, bytes, folders: definition.prefixes.filter(row => !row.purpose || row.purpose === 'library').length,
      replacement: !!replacement };
    if (await archive.currentRevision() !== revision) throw new ReviewError('changed');
    return { source, revision, summary, output, workspaceId, schema, serverId, files, roots, definition, key, network, listener, media,
      original: { programData, metadata }, target: { programData: programDataPath, metadata: metadataPath } };
  });
}

export type RecoveryPlan = Awaited<ReturnType<typeof reviewRecovery>>;

export function recoverySummary(plan: RecoveryPlan) {
  return { ...plan.summary, mappings: plan.media.map(({ identityRoot, root, status, editable }) => ({
    identityRoot, root, status, editable,
  })) };
}

export async function reviewRecoveryFolders(plan: RecoveryPlan, paths: unknown, instance: string) {
  const editable = plan.media.filter(row => row.editable);
  if (!editable.length || !Array.isArray(paths) || paths.length !== editable.length) throw new ReviewError('request');
  const definition = structuredClone(plan.definition);
  const workspace = path.dirname(plan.output);
  for (const [i, row] of editable.entries()) {
    const value = paths[i];
    if (value === row.root) continue;
    if (typeof value !== 'string' || value.length > 4096 || /[\0\r\n]/u.test(value) || /^(?:\\\\|\/\/)/u.test(value) ||
      !path.isAbsolute(value) || path.resolve(value) !== value || value === path.parse(value).root ||
      inside(value, workspace) || inside(workspace, value) || inside(value, instance) || inside(instance, value) ||
      inside(value, plan.source) || plan.key && inside(value, plan.key.filename)) throw new ReviewError('mounts');
    const connection = definition.instances.find(current => current.id === row.instanceId);
    if (!connection) throw new ReviewError('changed');
    connection.config.root = value;
  }
  const media = await localMedia(definition, plan.summary.replacement);
  return { ...plan, media, definition };
}

async function materialize(plan: RecoveryPlan, stage: string) {
  const { output, network, listener, files, roots, serverId, definition, key } = plan;
  const storage = path.join(output, 'storage.json');
  for (const dir of ['data/data', 'data/root/default', 'data/metadata', 'config', 'cache', 'log'])
    await mkdir(path.join(output, dir), { mode: 0o700, recursive: true });
  const exclusive = { flag: 'wx', mode: 0o600 } as const;
  await writeFile(path.join(output, 'data/data/device.txt'), serverId, exclusive);
  const payloads = new Map<string, string>();
  for (const [index, file] of files.entries()) {
    const source = payloadPath(stage, index);
    if (file.key.startsWith('Database/')) { payloads.set(file.key, source); continue; }
    if (file.key === storageDefinitionKey || file.key === 'Config/network.xml') continue;
    const { filename } = backupDestination(roots, file.key);
    if (!inside(output, filename)) throw invalid();
    await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
    await copyFile(source, filename, constants.COPYFILE_EXCL);
  }
  const nextNetwork = path.join(output, 'config/network.xml');
  await copyFile(network, nextNetwork, constants.COPYFILE_EXCL);
  if (await fileHash(nextNetwork) !== listener) throw new ReviewError('changed');
  const { configuration } = await inspectInstanceConfiguration(output);
  const changes = Object.fromEntries(['MetadataPath', 'CachePath'].filter(name =>
    typeof configuration[name] === 'string' && configuration[name].trim()).map(name => [name, '']));
  if (Object.keys(changes).length) {
    const system = path.join(output, 'config/system.xml');
    await writeFile(system, rebaseSystemConfiguration(await readFile(system), changes));
  }
  await writeFile(storage, JSON.stringify(definition), exclusive);
  if (key) {
    const destination = credentialKeyPath(storage);
    await writeFile(destination, await readFile(key.filename), exclusive);
    if (await fileHash(destination) !== key.hash) throw new ReviewError('backup-key');
  }
  return { storage, payloads };
}

async function verifyRecoveryDestination(plan: RecoveryPlan) {
  const { workspaceId } = await inspectWorkspace(path.dirname(plan.output), 2n * BigInt(plan.summary.bytes));
  if (workspaceId !== plan.workspaceId || await exists(plan.output) || await fileHash(plan.network) !== plan.listener)
    throw new ReviewError('changed');
  if (!await mediaFoldersUnchanged(plan.media).catch(() => false)) throw new ReviewError('mounts');
  if (plan.key && (await privateKey(plan.key.filename)).hash !== plan.key.hash) throw new ReviewError('backup-key');
}

export async function verifyRecoveryAdmission(plan: RecoveryPlan) {
  await verifyRecoveryDestination(plan);
  const revision = await withBackupArchive(plan.source, archive => archive.revision).catch(() => undefined);
  if (revision !== plan.revision) throw new ReviewError('changed');
}

export async function executeRecovery(plan: RecoveryPlan, env: ProductionEnvironment) {
  const { source, output, schema, serverId, revision } = plan;
  const connectionString = env.MEDIAMANAGER_POSTGRES;
  if (!connectionString) throw invalid();
  await verifyRecoveryDestination(plan);
  const stage = await mkdtemp(path.join(path.dirname(output), '.restore-'));
  let created = false, verified = false, db: PostgresDatabase | undefined;
  try {
    await withBackupArchive(source, async archive => {
      if (archive.revision !== revision) throw new ReviewError('changed');
      await stageBackupArchive(archive, stage, plan.files);
      if (await archive.currentRevision() !== revision) throw new ReviewError('changed');
    });
    await mkdir(output, { mode: 0o700 });
    created = true;
    const { storage, payloads } = await materialize(plan, stage);
    const catalog = JSON.parse(await readFile(payloads.get('Database/catalog.json')!, 'utf8'));
    db = await PostgresDatabase.open({ connectionString, schema, create: true });
    await db.transaction(async session => {
      const archived = await recoverBackupDatabase(session, payloads, catalog);
      const sourceContract = await readPortableMountContract(session);
      const options = { instanceStatePaths: plan.original, targetInstanceStatePaths: plan.target, sourceContract };
      const projection = createSqliteExportPathProjector(options);
      const expected = await databaseDigest(session, { rowTransform: projection.projectRow });
      await rewritePathCells(session, createSqliteExportPathProjector(options), 128);
      if (!isDeepStrictEqual(await databaseDigest(session), expected)) throw invalid();
      const identity = { dialect: 'postgres', database: await session.databaseIdentity(), schema };
      await session.writeTransferReceipt({ ...archived, sourceTables: expected,
        sourceIdentitySha256: createHash('sha256').update(JSON.stringify({ serverId, inventory: plan.files })).digest('hex'),
        targetIdentitySha256: createHash('sha256').update(JSON.stringify(identity)).digest('hex') });
      await verifyProductionDatabaseContract(session, serverId);
      await session.preflight();
    });
    const receipt = { output, schema, storage, serverId, verified: true, ready: true };
    await checkImportedLogin(env, receipt);
    verified = true;
    return receipt;
  } finally {
    try {
      if (!verified && created) {
        await db?.dropSchemasCreatedByThisOpen();
        await rm(output, { recursive: true, force: true });
      }
    } finally {
      try { await db?.close(); }
      finally { await rm(stage, { recursive: true, force: true }); }
    }
  }
}
