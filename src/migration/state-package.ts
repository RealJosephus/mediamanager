import { createHash, randomUUID } from 'node:crypto';
import { decodeServerIdentity } from '../core/server-identity.js';
import { failureProperty } from '../core/operation-failure.js';
import fs, { mkdir, readdir, lstat, rename, rm, unlink, lutimes, realpath, open, mkdtemp, rmdir } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import type { BigIntStats, Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseConfigurationXml } from '../core/configuration-xml.js';
import { exportCurrentSqlite, databaseDigest, databaseDigestWithProjection, getNativeEnvelope, mapOrderDigests } from './database-transfer.js';
import type { TableDigest, TransferDatabase, TransferEnvelope } from './database-transfer.js';
import type { InstanceBinding, PostgresDatabase } from '../database/postgres.js';
import { verifyPostgresTransferContract } from '../database/postgres-transfer-contract.js';
import { SqliteDatabase } from '../database/sqlite.js';
import { captureRemoteAssets, inspectRemoteAssets, verifyRemoteGeneration, restoreRemoteAssets, validateRemoteAssetManifest } from './remote-assets.js';
import type { RemoteAssetFile, RemoteAssetPlan } from './remote-assets.js';
import { validateMediaAccessPlan } from './media-access.js';
import { calculateStateGeneration, isStateDirectoryMode, isStateFileMode, stateDirectoryMode, stateFileMode,
  validateInstanceStateSnapshot, validateWriteBarrier, validateWriteBarrierSnapshot } from './instance-state.js';
import { assertCaptureSessionHeld } from './capture-session.js';
import type { CaptureEvidence, CaptureSession } from './capture-session.js';
import type { InstanceState, StateFileMode, StateGeneration, StateGenerationCandidate } from './instance-state-contracts.js';
import { acquireOperationLease } from './operation-lease.js';
import type { OperationLease } from './operation-lease.js';
import { assertPortableMountRetarget, canonicalPortableMountContract,
  projectPortableJellyfinPath } from '../storage/portable-mount-contract.js';
import type { PortableMountContract } from '../storage/portable-mount-contract.js';
import { createSqliteExportPathProjector } from './sqlite-export-paths.js';
import type { InstanceStatePaths, PathProjectionStatistics } from './sqlite-export-paths.js';
import { projectRestoredDatabasePaths } from './state-database-paths.js';
import { captureLiveTvState, validateLiveTvState } from './live-tv-state.js';
import type { LiveTvExchangeState } from './live-tv-state.js';
import { instancePathApi, instancePathKey, instancePathContains } from './instance-paths.js';
import type { InstancePathApi } from './instance-paths.js';
import { rebaseSystemConfiguration } from './instance-system-configuration.js';
import { assertExactStateEntry } from './state-path-name.js';

type DiagnosticField = 'code' | 'status' | 'statusCode';
type FileIdentity = Pick<BigIntStats, 'dev' | 'ino'>;
type OpenedStateFile = { handle: FileHandle; metadata: BigIntStats };
type FileReadOptions = { maxBytes?: number; collect?: boolean; onChunk?(chunk: Buffer): void | PromiseLike<void> };
type FileRead = { bytes: number; buffer?: Buffer; sha256: string };
type FileExpectations = { expectedBytes?: number; expectedSha256?: unknown };
type FileInstallOptions = { accessedAt?: Date; modifiedAt?: Date; mode?: StateFileMode };
type FilesystemInventoryReader = {
  realpath(filename: string): Promise<string>;
  lstat(filename: string): Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean; isFile?(): boolean }>;
  readdir(directory: string, options: { withFileTypes: true }): Promise<{ name: string; isDirectory(): boolean; isFile(): boolean }[]>;
};
type StatePackageSource = Extract<TransferDatabase, { dialect: 'sqlite' }>
  | (Extract<TransferDatabase, { dialect: 'postgres' }> & Pick<PostgresDatabase, 'transaction'>);
type RemoteInspectOptions = NonNullable<Parameters<typeof inspectRemoteAssets>[0]>;
interface CreateStatePackageOptions {
  database: StatePackageSource;
  destination: string;
  instanceState: unknown;
  baseline: unknown;
  captureSession: CaptureSession;
  extensionState?: unknown;
  mediaAccess?: unknown;
  remoteState?: RemoteInspectOptions & { vfs: NonNullable<RemoteInspectOptions['vfs']> };
  signal?: AbortSignal;
  testOnlyAllowSyntheticEnvelope?: boolean;
  targetPortableMountContract?: unknown;
}

type PackageAsset = Omit<RemoteAssetFile, 'remote'>;
type InstanceFile = PackageAsset & { mode: StateFileMode };
type InstanceDirectory = Pick<PackageAsset, 'path' | 'modifiedAt'> & { mode: StateFileMode };
type PackagedDatabase = {
  path: 'jellyfin.db';
  restorePath: string;
  sha256: string;
  tables: TableDigest[];
  nativeSchemaFingerprint: string;
  pathProjection: PathProjectionStatistics;
  portableMountContract: PortableMountContract | null;
};
type NativeEnvelopeIdentity = {
  fingerprint: string; ddlSha256: string; history: TransferEnvelope['history'];
  sqliteSequence: { name: string; seq: unknown }[];
};
type CapturedSourceIdentity = {
  instanceIdentityDigest: string;
  stateGeneration: StateGeneration;
  database: {
    dialect: StatePackageSource['dialect'];
    schema: string | null;
    instanceBinding: InstanceBinding | null;
    portableMountContract: PortableMountContract | null;
    nativeEnvelope: NativeEnvelopeIdentity;
    liveTvState: LiveTvExchangeState | null;
    tables: readonly unknown[];
    projectedTables: readonly unknown[];
    pathProjection: PathProjectionStatistics;
  };
  remoteAssets: readonly (Omit<RemoteAssetPlan['assets'][number], 'size' | 'restorePath'> & { size: unknown; restorePath: unknown })[];
};
export interface StatePackageManifest {
  generation: string;
  captureRequestSha256: string;
  source: CapturedSourceIdentity;
  baseline: unknown;
  instanceState: InstanceState;
  writeBarrier: CaptureEvidence;
  extensionState: Record<string, unknown>;
  mediaAccess: unknown;
  directories: InstanceDirectory[];
  instanceFiles: InstanceFile[];
  remoteAssets: RemoteAssetFile[];
  excludedDatabaseFiles: string[];
  database: PackagedDatabase;
}
type CaptureManifest = Omit<StatePackageManifest, 'database'> & { database: PackagedDatabase | null };
type CaptureRequest = { destination?: string; requestSha256: string; sourceSha256: string };
const captureStages = ['preflight', 'files-captured', 'database-captured', 'verified'] as const;
const captureStageSet: ReadonlySet<unknown> = new Set(captureStages);
type CaptureProgress = Required<CaptureRequest> & {
  kind: 'state-package-capture'; generation: string; stage: (typeof captureStages)[number];
  startedAt: string; updatedAt: string; lastError: string | null;
};
type InstancePathBindingName = keyof InstanceState['pathBindings'];
const configurationBindings = [['metadata', 'MetadataPath'], ['cache', 'CachePath']] as const;
type RestorePreparationBinding = ReturnType<typeof restorePreparationBinding>;
type RestorePreparationRecovery = {
  relativeDirectory: string; requestSha256: string; recovered: boolean; recoveredFiles: string[];
};
export type RestorePreparationProgress = RestorePreparationRecovery & {
  stage: 'binding-committed' | 'database-opened'; generation: string; destination: string;
  staging: string; sourceSha256: string | null;
};
type RestoreProjection = Awaited<ReturnType<typeof projectRestoredDatabasePaths>> & {
  sourceSha256: string | null; targetSha256: string;
};
type RestoreProgress = { path: string; completed: number; total: number; reused: boolean };
type RestoreOptions = {
  signal?: AbortSignal;
  onProgress?(progress: RestoreProgress): unknown;
  onPreparation?(progress: RestorePreparationProgress): unknown;
};
type RestoreFile = Pick<PackageAsset, 'path' | 'bytes' | 'sha256'> & Partial<Pick<InstanceFile, 'modifiedAt' | 'mode'>>
  & { source: string[]; sourceRoot?: string; content?: Buffer };
type RestorePlan = {
  files: RestoreFile[];
  directories: InstanceDirectory[];
  layoutSha256: string;
  systemConfigurationSha256: string;
  databaseProjection: RestoreProjection;
  preparationRecovery: RestorePreparationRecovery;
  preparationStagingFiles: string[];
  dispose(): Promise<void>;
};
type RestoreStage = 'restoring' | 'complete';

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = /^[a-f0-9]{64}$/u;
const isDigest = (value: unknown): value is string => typeof value === 'string' && digest.test(value);
const timestamp = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
const nonnegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const sha256Value = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
function preserveFailureFields<T extends Error>(error: T & Partial<Record<DiagnosticField, unknown>>, reason: unknown): T {
  for (const field of ['code', 'status', 'statusCode'] as const) {
    try {
      const value = failureProperty(reason, field);
      if (value !== undefined) error[field] = value;
    } catch { /* Diagnostic access must not replace the operation's original reason. */ }
  }
  return error;
}

function normalizeThrown(value: unknown, label: string) {
  if (value instanceof Error) return value;
  let description = 'unprintable thrown value';
  try { description = String(value); } catch { /* The original value remains in cause. */ }
  return preserveFailureFields(new Error(`${label}: ${description}`, { cause: value }), value);
}

function failureMessage(error: unknown, fallback: string) {
  try { const message = failureProperty(error, 'message'); if (typeof message === 'string') return message; }
  catch { /* Journaling is diagnostic; a hostile getter must not replace the failure. */ }
  return fallback;
}
const dateFromNanoseconds = (value: bigint) => new Date(Number(value / 1_000_000n));
const inside = (root: string, target: string) => { const relative = path.relative(root, target); return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)); };
const pathIdentity = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const safeRelative = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && !value.includes('\\') && !value.includes(':') && !value.includes('\0') && !path.posix.isAbsolute(value) && !value.split('/').some((part) => part === '..' || part === '.' || part === '');
const restoredStatePath = 'mediamanager-state.json';
const restoredStateTemporaryPath = 'mediamanager-state.json.tmp';
const committedTemporaryPath = 'COMMITTED.tmp';
const manifestTemporaryPath = 'manifest.json.tmp';
const reservedStatePaths = [restoredStatePath, restoredStateTemporaryPath, 'COMMITTED', committedTemporaryPath,
  'manifest.json', manifestTemporaryPath, 'progress.json', 'progress.json.tmp'];
const controlFileLimits = Object.freeze({
  manifest: 64 * 1024 * 1024,
  commit: 64 * 1024,
  progress: 1024 * 1024,
  restoredState: 4 * 1024 * 1024,
  restorePreparation: 64 * 1024,
  systemConfiguration: 8 * 1024 * 1024,
});
const readOnlyNoFollowFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
const createExclusiveNoFollowFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
const atomicTemporaryPattern = /^\.(.+)\.mediamanager-tmp-([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/iu;
const databaseExportStagingName = '.jellyfin.db.tmp.mediamanager-export-staging';
const databaseExportStagingFiles = new Set([databaseExportStagingName,
  `${databaseExportStagingName}-journal`, `${databaseExportStagingName}-wal`, `${databaseExportStagingName}-shm`]);
const pathsCollide = (left: string, right: string) => left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);

function fileGeneration(metadata: BigIntStats) {
  return [metadata.dev, metadata.ino, metadata.size, metadata.mtimeNs, metadata.ctimeNs].join(':');
}

function sameFile(left: FileIdentity, right: FileIdentity) {
  return left.dev === right.dev && left.ino === right.ino;
}

async function assertPhysicalDirectory(root: string, directory: string, label: string, fileSystem: FilesystemInventoryReader = fs) {
  root = path.resolve(root); directory = path.resolve(directory);
  if (!inside(root, directory)) throw new Error(`${label} escapes its trusted root`);
  const rootMetadata = await fileSystem.lstat(root);
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) throw new Error(`${label} root is not a physical directory`);
  const physicalRoot = await fileSystem.realpath(root);
  if (pathIdentity(physicalRoot) !== pathIdentity(root)) throw new Error(`${label} root must not use a symbolic-link or junction path`);
  const parts = path.relative(root, directory).split(path.sep).filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const metadata = await fileSystem.lstat(current);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(`${label} parent is not a physical directory`);
    const expected = path.resolve(physicalRoot, ...path.relative(root, current).split(path.sep).filter(Boolean));
    if (pathIdentity(await fileSystem.realpath(current)) !== pathIdentity(expected)) throw new Error(`${label} parent must not use a symbolic link or junction`);
  }
  return physicalRoot;
}

async function openRegularForRead(root: string, filename: string, label: string): Promise<OpenedStateFile> {
  root = path.resolve(root); filename = path.resolve(filename);
  if (!inside(root, filename) || filename === root) throw new Error(`${label} escapes its trusted root`);
  await assertPhysicalDirectory(root, path.dirname(filename), label);
  let handle: FileHandle;
  try { handle = await open(filename, readOnlyNoFollowFlags); }
  catch (error) {
    const code = failureProperty(error, 'code');
    if (code === 'ELOOP' || code === 'EMLINK') throw new Error(`${label} must not be a symbolic link`, { cause: error });
    throw error;
  }
  try {
    const [opened, named] = await Promise.all([handle.stat({ bigint: true }), lstat(filename, { bigint: true })]);
    if (!opened.isFile() || !named.isFile() || named.isSymbolicLink() || !sameFile(opened, named)) {
      throw new Error(`${label} changed while it was opened or is not a regular file`);
    }
    await assertPhysicalDirectory(root, path.dirname(filename), label);
    return { handle, metadata: opened };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function consumeOpenedFile(opened: OpenedStateFile, label: string, options: FileReadOptions & { collect: true }): Promise<FileRead & { buffer: Buffer }>;
function consumeOpenedFile(opened: OpenedStateFile, label: string, options?: FileReadOptions): Promise<FileRead>;
async function consumeOpenedFile(opened: OpenedStateFile, label: string,
  { maxBytes = Number.MAX_SAFE_INTEGER, collect = false, onChunk }: FileReadOptions = {}): Promise<FileRead> {
  if (opened.metadata.size > BigInt(maxBytes)) throw new Error(`${label} exceeds its size limit`);
  const hash = createHash('sha256'), chunks: Buffer[] | undefined = collect ? [] : undefined;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let bytes = 0, position = 0;
  for (;;) {
    const { bytesRead } = await opened.handle.read(buffer, 0, buffer.length, position);
    if (!bytesRead) break;
    bytes += bytesRead; position += bytesRead;
    if (bytes > maxBytes) throw new Error(`${label} exceeds its size limit`);
    const chunk = buffer.subarray(0, bytesRead);
    hash.update(chunk);
    if (chunks) chunks.push(Buffer.from(chunk));
    await onChunk?.(chunk);
  }
  const after = await opened.handle.stat({ bigint: true });
  if (fileGeneration(after) !== fileGeneration(opened.metadata)) throw new Error(`${label} changed while it was read`);
  return { bytes, buffer: chunks ? Buffer.concat(chunks, bytes) : undefined, sha256: hash.digest('hex') };
}

async function inspectRegularFile(root: string, filename: string, label: string,
  { expectedBytes, expectedSha256 }: FileExpectations = {}) {
  const opened = await openRegularForRead(root, filename, label);
  try {
    const maximum = expectedBytes ?? Number.MAX_SAFE_INTEGER;
    const result = await consumeOpenedFile(opened, label, { maxBytes: maximum });
    if (expectedBytes != null && result.bytes !== expectedBytes || expectedSha256 != null && result.sha256 !== expectedSha256) {
      throw new Error(`${label} checksum mismatch`);
    }
    return { ...result, metadata: opened.metadata };
  } finally { await opened.handle.close(); }
}

async function readRegularFileBounded(root: string, filename: string, limit: number, label: string) {
  const opened = await openRegularForRead(root, filename, label);
  try { return await consumeOpenedFile(opened, label, { maxBytes: limit, collect: true }); }
  finally { await opened.handle.close(); }
}

async function readVerifiedRegularFile(root: string, filename: string, limit: number, label: string,
  { expectedBytes, expectedSha256 }: FileExpectations = {}) {
  const result = await readRegularFileBounded(root, filename, limit, label);
  if (expectedBytes != null && result.bytes !== expectedBytes || expectedSha256 != null && result.sha256 !== expectedSha256) {
    throw new Error(`${label} checksum mismatch`);
  }
  return result;
}

async function readJsonBounded(root: string, filename: string, limit: number, label: string) {
  const result = await readRegularFileBounded(root, filename, limit, label);
  try {
    const value: unknown = JSON.parse(result.buffer.toString('utf8'));
    return { ...result, value };
  }
  catch (error) { throw new Error(`${label} is not valid JSON`, { cause: error }); }
}

async function writeFully(handle: FileHandle, buffer: Buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, null);
    if (!bytesWritten) throw new Error('Unable to complete an atomic state package write');
    offset += bytesWritten;
  }
}

async function inspectOptionalTarget(filename: string, label: string) {
  try {
    const metadata = await lstat(filename);
    if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`${label} target is not a regular file`);
    await assertExactStateEntry(filename, label);
    return metadata;
  } catch (error) {
    if (failureProperty(error, 'code') === 'ENOENT') return undefined;
    throw error;
  }
}

async function atomicInstall(root: string, filename: string, label: string, writer: (handle: FileHandle) => Promise<void>,
  { accessedAt, modifiedAt, mode }: FileInstallOptions = {}) {
  root = path.resolve(root); filename = path.resolve(filename);
  if (!inside(root, filename) || filename === root) throw new Error(`${label} target escapes its trusted root`);
  const parent = path.dirname(filename);
  await assertPhysicalDirectory(root, parent, label);
  const temporary = path.join(parent, `.${path.basename(filename)}.mediamanager-tmp-${randomUUID()}`);
  let handle: FileHandle | undefined;
  try {
    handle = await open(temporary, createExclusiveNoFollowFlags, 0o600);
    await writer(handle);
    if (modifiedAt) await handle.utimes(accessedAt ?? modifiedAt, modifiedAt);
    if (mode != null && process.platform !== 'win32') await handle.chmod(mode);
    await handle.sync();
    await handle.close(); handle = undefined;
    await assertPhysicalDirectory(root, parent, label);
    await inspectOptionalTarget(filename, label);
    await rename(temporary, filename);
    await assertPhysicalDirectory(root, parent, label);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    try { await unlink(temporary); } catch (cleanupError) { if (failureProperty(cleanupError, 'code') !== 'ENOENT') throw new AggregateError([error, cleanupError], `${label} failed and its temporary file could not be removed`); }
    throw error;
  }
}

async function atomicWriteBuffer(root: string, filename: string, buffer: Buffer, label: string, options?: FileInstallOptions) {
  await atomicInstall(root, filename, label, handle => writeFully(handle, buffer), options);
}

async function atomicCopyVerified(sourceRoot: string, sourceFilename: string, destinationRoot: string, destinationFilename: string, label: string,
  { expectedBytes, expectedSha256, accessedAt, modifiedAt, mode }: FileExpectations & FileInstallOptions = {}) {
  const source = await openRegularForRead(sourceRoot, sourceFilename, `${label} source`);
  try {
    if (expectedBytes != null && source.metadata.size !== BigInt(expectedBytes)) throw new Error(`${label} source checksum mismatch`);
    await atomicInstall(destinationRoot, destinationFilename, label, async target => {
      const copied = await consumeOpenedFile(source, `${label} source`, {
        maxBytes: expectedBytes ?? Number.MAX_SAFE_INTEGER,
        onChunk: chunk => writeFully(target, chunk),
      });
      if (expectedBytes != null && copied.bytes !== expectedBytes || expectedSha256 != null && copied.sha256 !== expectedSha256) {
        throw new Error(`${label} source checksum mismatch`);
      }
    }, { accessedAt, modifiedAt, mode });
  } finally { await source.handle.close(); }
}

async function ensurePhysicalDirectory(root: string, directory: string, label: string, mode?: number) {
  root = path.resolve(root); directory = path.resolve(directory);
  if (!inside(root, directory)) throw new Error(`${label} escapes its trusted root`);
  if (directory === root) return assertPhysicalDirectory(root, root, label);
  await assertPhysicalDirectory(root, path.dirname(directory), label);
  try { await mkdir(directory, { recursive: false, mode }); }
  catch (error) {
    if (failureProperty(error, 'code') !== 'EEXIST') throw error;
    await assertExactStateEntry(directory, label);
  }
  return assertPhysicalDirectory(root, directory, label);
}

async function applyDirectoryMode(filename: string, mode: number, label: string) {
  const handle = await open(filename, readOnlyNoFollowFlags | fsConstants.O_DIRECTORY);
  try {
    const [opened, named] = await Promise.all([handle.stat({ bigint: true }), lstat(filename, { bigint: true })]);
    if (!opened.isDirectory() || !sameFile(opened, named)) throw new Error(`${label} changed while applying permissions`);
    if (stateDirectoryMode(opened) !== mode) await handle.chmod(mode);
  } finally { await handle.close(); }
}

function atomicTemporaryTarget(relative: string) {
  const normalized = relative.split(path.sep).join('/'), basename = path.posix.basename(normalized);
  const match = atomicTemporaryPattern.exec(basename);
  if (!match) return undefined;
  const parent = path.posix.dirname(normalized);
  return parent === '.' ? match[1] : `${parent}/${match[1]}`;
}

async function removeStaleRegularFile(root: string, relative: string, label: string) {
  const filename = path.join(root, ...relative.split('/'));
  await assertPhysicalDirectory(root, path.dirname(filename), label);
  const opened = await openRegularForRead(root, filename, label);
  const generation = fileGeneration(opened.metadata);
  await opened.handle.close();
  const current = await lstat(filename, { bigint: true });
  if (!current.isFile() || current.isSymbolicLink() || fileGeneration(current) !== generation) {
    throw new Error(`${label} changed before cleanup`);
  }
  await unlink(filename);
  await assertPhysicalDirectory(root, path.dirname(filename), label);
}

async function prospectivePhysicalPath(value: string, label: string) {
  const resolved = path.resolve(value), suffix: string[] = [];
  let existing = resolved, metadata: Stats;
  for (;;) {
    try { metadata = await lstat(existing); break; }
    catch (error) {
      if (failureProperty(error, 'code') !== 'ENOENT') throw error;
      const parent = path.dirname(existing);
      if (parent === existing) throw new Error(`${label} has no existing filesystem ancestor`);
      suffix.unshift(path.basename(existing));
      existing = parent;
    }
  }
  if (suffix.length && !metadata.isDirectory()) throw new Error(`${label} parent is not a directory`);
  const physical = path.resolve(await realpath(existing), ...suffix);
  if (pathIdentity(physical) !== pathIdentity(resolved)) throw new Error(`${label} must not use a symbolic-link or junction parent`);
  return physical;
}
function validateAssetRestorePaths(assetPaths: Iterable<string>) {
  for (const value of assetPaths) {
    if (!safeRelative(value)) throw new Error('Invalid state asset restore path');
    const key = value.toLowerCase();
    for (const reserved of reservedStatePaths) if (pathsCollide(key, reserved.toLowerCase()))
      throw new Error(`State asset path collides with reserved state path: ${reserved}`);
  }
}
function databaseRestoreNames(value: string) {
  const key = value.toLowerCase();
  return [key, key + '-wal', key + '-shm', key + '-journal'];
}
function validateDatabaseRestorePath(value: unknown, assetPaths: readonly string[] = []): asserts value is string {
  if (!safeRelative(value)) throw new Error('Invalid database restore path');
  const names = databaseRestoreNames(value);
  const conflict = [...reservedStatePaths, ...assetPaths].find(entry => names.some(key => pathsCollide(key, entry.toLowerCase())));
  if (conflict) throw new Error(`Database restore path collides with state path: ${conflict}`);
}
function relativeParents(value: string) {
  const parts = value.split('/'), result: string[] = [];
  for (let index = 1; index < parts.length; index++) result.push(parts.slice(0, index).join('/'));
  return result;
}
function validateFileManifest(files: unknown, options: { remote: false }): asserts files is InstanceFile[];
function validateFileManifest(files: unknown, options: { remote: true }): void;
function validateFileManifest(files: unknown, { remote }: { remote: boolean }) {
  if (!Array.isArray(files)) throw new Error('State package file manifest is required');
  const seen = new Set<string>();
  const entries: readonly unknown[] = files;
  for (const file of entries) {
    const expectedKeys = remote ? 'bytes,modifiedAt,path,remote,sha256' : 'bytes,mode,modifiedAt,path,sha256';
    if (!record(file) || Object.keys(file).sort().join(',') !== expectedKeys
      || !safeRelative(file.path) || !nonnegativeInteger(file.bytes)
      || (!remote && !isStateFileMode(file.mode))
      || !isDigest(file.sha256)
      || (file.modifiedAt != null && !timestamp(file.modifiedAt))) throw new Error('Invalid state package file declaration');
    const key = file.path;
    if (seen.has(key)) throw new Error('Duplicate state package file path');
    seen.add(key);
  }
}
function validateDirectoryManifest(directories: unknown, files: readonly InstanceFile[], databaseRestorePath: string):
  asserts directories is InstanceDirectory[] {
  if (!Array.isArray(directories)) throw new Error('State package directory manifest is required');
  const seen = new Set<string>(), filePaths = new Set(files.map(file => file.path));
  const databaseNames = databaseRestoreNames(databaseRestorePath);
  const entries: readonly unknown[] = directories, directoryPaths: string[] = [];
  for (const directory of entries) {
    if (!record(directory)
      || Object.keys(directory).sort().join(',') !== 'mode,modifiedAt,path'
      || !isStateDirectoryMode(directory.mode)
      || !safeRelative(directory.path) || filePaths.has(directory.path)
      || (directory.modifiedAt != null && !timestamp(directory.modifiedAt))) {
      throw new Error('Invalid state package directory declaration');
    }
    const key = directory.path;
    const folded = key.toLowerCase();
    if (databaseNames.some(name => folded === name || folded.startsWith(name + '/'))) throw new Error('State package directory collides with database restore path');
    if (seen.has(key)) throw new Error('Duplicate state package directory path');
    seen.add(key);
    directoryPaths.push(key);
  }
  validateAssetRestorePaths(directoryPaths);
  for (const file of files) for (const parent of relativeParents(file.path)) {
    if (!seen.has(parent)) throw new Error(`State package file parent directory is missing: ${parent}`);
  }
  for (const directoryPath of directoryPaths) for (const parent of relativeParents(directoryPath)) {
    if (!seen.has(parent)) throw new Error(`State package parent directory is missing: ${parent}`);
  }
  for (const parent of relativeParents(databaseRestorePath)) {
    if (!seen.has(parent)) throw new Error(`Database restore parent directory is missing: ${parent}`);
  }
}
function expectedDatabaseRestorePath(instanceState: InstanceState) {
  const { label, relative } = sourceDatabaseLocation(instanceState);
  const restorePath = `${label}/${relative}`;
  if (!safeRelative(restorePath)) throw new Error('Discovered SQLite database has an invalid restore path');
  return restorePath;
}

function sourceDatabaseLocation(instanceState: InstanceState) {
  const sourcePath = instancePathApi(instanceState.instanceRoot);
  const containingRoots = Object.entries(instanceState.roots)
    .filter(([, root]) => instancePathContains(root, instanceState.paths.sqlite, sourcePath));
  if (containingRoots.length !== 1) throw new Error('Discovered SQLite database must belong to exactly one state root');
  const [label, root] = containingRoots[0];
  return { label, relative: sourcePath.relative(root, instanceState.paths.sqlite).split(sourcePath.sep).join('/') };
}
const areRestorePaths = (value: unknown[]): value is string[] => value.every(safeRelative);
function validateExcludedDatabaseFiles(excluded: unknown, instanceState: InstanceState): asserts excluded is string[] {
  if (!Array.isArray(excluded) || !areRestorePaths(excluded)) throw new Error('Invalid excluded database file manifest');
  const { label, relative } = sourceDatabaseLocation(instanceState);
  const suffix = { sqlite: '', wal: '-wal', shm: '-shm' };
  const expected = instanceState.identity.databaseGeneration.files.map(file => `${label}/${relative}${suffix[file.role]}`)
    .map(value => value.toLowerCase()).sort();
  const actual = excluded.map(value => value.toLowerCase()).sort();
  if (actual.length !== expected.length || actual.some((value, index) => value !== expected[index])) {
    throw new Error('Excluded database files do not match the discovered SQLite generation');
  }
}

function stateRecordPath(packagePath: string, rootLabels: readonly string[]) {
  const [label, ...parts] = packagePath.split('/');
  if (!rootLabels.includes(label)) throw new Error(`State package path is outside the discovered roots: ${packagePath}`);
  return { label, path: parts.join('/') };
}

function validatePackagedStateGeneration(
  manifest: Pick<StatePackageManifest, 'directories' | 'instanceFiles'>, instanceState: InstanceState,
) {
  const rootLabels = Object.keys(instanceState.roots);
  const records: StateGenerationCandidate[] = [
    ...manifest.directories.map<StateGenerationCandidate>(directory => ({ ...stateRecordPath(directory.path, rootLabels), kind: 'directory',
      modifiedAt: directory.modifiedAt, mode: directory.mode })),
    ...manifest.instanceFiles.map<StateGenerationCandidate>(file => ({ ...stateRecordPath(file.path, rootLabels), kind: 'file',
      bytes: file.bytes.toString(), mode: file.mode, modifiedAt: file.modifiedAt, sha256: file.sha256 })),
  ];
  const { label: databaseLabel, relative: databaseRelative } = sourceDatabaseLocation(instanceState);
  const suffix = { sqlite: '', wal: '-wal', shm: '-shm' };
  for (const file of instanceState.identity.databaseGeneration.files) records.push({ label: databaseLabel,
    path: `${databaseRelative}${suffix[file.role]}`, kind: 'file', bytes: file.bytes,
    mode: file.mode, modifiedAt: file.modifiedAt, sha256: file.sha256 });
  const actual = calculateStateGeneration(rootLabels, records);
  if (JSON.stringify(actual) !== JSON.stringify(instanceState.identity.stateGeneration)) {
    throw new Error(`State package files do not reconstruct the discovered complete state generation: ${JSON.stringify(actual)} != ${JSON.stringify(instanceState.identity.stateGeneration)}`);
  }
}

async function readVerifiedSystemConfiguration(directory: string, filename: string, file: Pick<PackageAsset, 'bytes' | 'sha256'>, label: string) {
  const { buffer } = await readVerifiedRegularFile(directory, filename, controlFileLimits.systemConfiguration,
    label, { expectedBytes: file.bytes, expectedSha256: file.sha256 });
  try {
    const configuration = parseConfigurationXml(buffer, 'server');
    if (configuration === null) throw new Error('Missing server configuration.');
    return configuration;
  }
  catch (error) { throw new Error(`${label} is invalid XML`, { cause: error }); }
}

async function validatePackagedPathBindings(directory: string, instanceState: InstanceState, systemFile: InstanceFile | undefined) {
  const sourcePath = instancePathApi(instanceState.instanceRoot);
  const filename = path.join(directory, 'files', 'config', 'system.xml');
  if (!systemFile) throw new Error('State package is missing the native system configuration');
  const parsed = await readVerifiedSystemConfiguration(directory, filename, systemFile, 'State package native system configuration');
  for (const [name, field] of configurationBindings) {
    const binding = instanceState.pathBindings[name], value = parsed[field];
    const configured = typeof value === 'string' && value.trim().length > 0;
    if (configured !== binding.configured || configured && instancePathKey(value, sourcePath) !== instancePathKey(instanceState.paths[name], sourcePath)) {
      throw new Error(`State package ${field} does not match its discovered path binding`);
    }
  }
}
export async function inventoryUnder(root: string, fileSystem: FilesystemInventoryReader = fs) {
  const files: string[] = [], directories: string[] = [];
  async function visit(relative: string): Promise<void> {
    const directory = path.join(root, relative);
    await assertPhysicalDirectory(root, directory, 'State inventory', fileSystem);
    const entries = await fileSystem.readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : 1)) {
      const current = path.join(relative, entry.name);
      const metadata = await fileSystem.lstat(path.join(root, current));
      if (metadata.isSymbolicLink()) throw new Error(`State package refuses symbolic links: ${current}`);
      const isDir = typeof metadata.isDirectory === 'function' ? metadata.isDirectory() : entry.isDirectory();
      const isFile = typeof metadata.isFile === 'function' ? metadata.isFile() : entry.isFile();
      if (isDir) {
        directories.push(current);
        await visit(current);
      } else if (isFile) files.push(current);
      else throw new Error(`Unsupported state file: ${current}`);
    }
    await assertPhysicalDirectory(root, directory, 'State inventory', fileSystem);
  }
  await visit('');
  return { files, directories };
}
async function journal(destination: string, value: CaptureProgress) {
  await writeJsonAtomic(destination, 'progress.json', 'progress.json.tmp', value);
}

async function validatePackageControlInventory(directory: string) {
  const expected = new Map([['COMMITTED', 'file'], ['files', 'directory'], ['jellyfin.db', 'file'], ['manifest.json', 'file'], ['progress.json', 'file']]);
  const entries = await readdir(directory, { withFileTypes: true });
  if (entries.length !== expected.size) throw new Error('State package control inventory is incomplete or contains unlisted entries');
  for (const entry of entries) {
    const kind = expected.get(entry.name), metadata = await lstat(path.join(directory, entry.name));
    if (!kind || metadata.isSymbolicLink() || (kind === 'file' ? !metadata.isFile() : !metadata.isDirectory())) {
      throw new Error(`Invalid state package control entry: ${entry.name}`);
    }
  }
}

async function validateCaptureControlInventory(directory: string) {
  await assertPhysicalDirectory(directory, directory, 'State package capture staging');
  const allowed = new Map([['COMMITTED', 'file'], [committedTemporaryPath, 'file'], ['files', 'directory'], ['jellyfin.db', 'file'], ['jellyfin.db.tmp', 'file'],
    ['manifest.json', 'file'], [manifestTemporaryPath, 'file'], ['progress.json', 'file'], ['progress.json.tmp', 'file']]);
  const atomicTargets = new Set(['committed', 'manifest.json', 'progress.json']);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const atomicTarget = atomicTemporaryTarget(entry.name)?.toLowerCase();
    if (atomicTarget && atomicTargets.has(atomicTarget)) {
      await removeStaleRegularFile(directory, entry.name, `State package capture temporary entry ${entry.name}`);
      continue;
    }
    if (databaseExportStagingFiles.has(entry.name)) {
      await removeStaleRegularFile(directory, entry.name, `State package database export temporary entry ${entry.name}`);
      continue;
    }
    const kind = allowed.get(entry.name), metadata = await lstat(path.join(directory, entry.name));
    if (!kind || metadata.isSymbolicLink() || (kind === 'file' ? !metadata.isFile() : !metadata.isDirectory())) {
      throw new Error(`Invalid state package capture staging entry: ${entry.name}`);
    }
  }
}

async function removeOptionalRegularFile(filename: string) {
  let metadata: Stats;
  try { metadata = await lstat(filename); }
  catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return; throw error; }
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`State package capture temporary path is not a regular file: ${filename}`);
  await unlink(filename);
}

async function readOptionalJson(root: string, filename: string, limit: number, label: string) {
  try { return (await readJsonBounded(root, path.join(root, filename), limit, label)).value; }
  catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return undefined; throw error; }
}

type JsonControlFile = 'manifest.json' | 'COMMITTED' | 'progress.json' | typeof restoredStatePath;
async function writeJsonAtomic(directory: string, filename: JsonControlFile, temporaryFilename: string, value: unknown) {
  const limits: Record<JsonControlFile, number> = { 'manifest.json': controlFileLimits.manifest, COMMITTED: controlFileLimits.commit,
    'progress.json': controlFileLimits.progress, [restoredStatePath]: controlFileLimits.restoredState };
  const limit = limits[filename];
  if (limit == null) throw new Error(`Unknown atomic state package JSON control file: ${filename}`);
  const serialized = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
  if (serialized.length > limit) throw new Error(`${filename} exceeds its size limit`);
  // Fixed temporary names from an interrupted write are reserved and removed before using a fresh unpredictable name.
  await assertPhysicalDirectory(directory, directory, filename);
  await removeOptionalRegularFile(path.join(directory, temporaryFilename));
  await atomicWriteBuffer(directory, path.join(directory, filename), serialized, filename);
}

function restoreStagingPath(destination: string, generation: string) {
  const parent = path.dirname(destination), name = path.basename(destination);
  if (!name || parent === destination) throw new Error('Restore destination must not be a filesystem root');
  return path.join(parent, `.${name}.mediamanager-restore-${generation}`);
}

function packageStagingPath(destination: string) {
  const parent = path.dirname(destination), name = path.basename(destination);
  if (!name || parent === destination) throw new Error('State package destination must not be a filesystem root');
  return path.join(parent, `.${name}.mediamanager-package-staging`);
}

async function withOperationLease<T>(identity: string, label: string, operation: (lease: OperationLease) => Promise<T>): Promise<T> {
  const lease = await acquireOperationLease(identity, { label });
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try { outcome = { ok: true, value: await operation(lease) }; }
  catch (error) { outcome = { ok: false, error }; }
  try { await lease.release(); }
  catch (releaseError) {
    if (!outcome.ok) {
      throw preserveFailureFields(new AggregateError([outcome.error, releaseError],
        `${label} failed and its lease could not be released`, { cause: outcome.error }), outcome.error);
    }
    throw releaseError;
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

function canonicalJson(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('State package capture inputs must contain finite JSON numbers');
    return JSON.stringify(value);
  }
  if (!value || typeof value !== 'object' || seen.has(value)) throw new TypeError('State package capture inputs must be acyclic JSON values');
  seen.add(value);
  let result: string;
  if (Array.isArray(value)) result = `[${value.map((entry: unknown) => canonicalJson(entry, seen)).join(',')}]`;
  else {
    const fields: Record<string, unknown> = Object(value);
    result = `{${Object.keys(fields).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(fields[key], seen)}`).join(',')}}`;
  }
  seen.delete(value);
  return result;
}

function assertCaptureProgress(progress: unknown, expected: CaptureRequest, sourcePath: InstancePathApi = path): asserts progress is CaptureProgress {
  if (!record(progress)
    || Object.keys(progress).sort().join(',') !== 'destination,generation,kind,lastError,requestSha256,sourceSha256,stage,startedAt,updatedAt'
    || progress.kind !== 'state-package-capture'
    || typeof progress.generation !== 'string' || !/^[a-f0-9-]{36}$/iu.test(progress.generation)
    || typeof progress.destination !== 'string' || !sourcePath.isAbsolute(progress.destination) || sourcePath.resolve(progress.destination) !== progress.destination
    || !isDigest(progress.requestSha256) || !isDigest(progress.sourceSha256)
    || expected.destination !== undefined && instancePathKey(progress.destination, sourcePath) !== instancePathKey(expected.destination, sourcePath)
    || progress.requestSha256 !== expected.requestSha256
    || progress.sourceSha256 !== expected.sourceSha256 || !captureStageSet.has(progress.stage)
    || !timestamp(progress.startedAt) || !timestamp(progress.updatedAt)
    || (progress.lastError !== null && typeof progress.lastError !== 'string')) {
    throw new Error('State package capture staging does not match the current request and source generation');
  }
}

function restoredBindingPath(manifest: StatePackageManifest, destination: string, name: InstancePathBindingName) {
  const binding = manifest.instanceState.pathBindings[name];
  return path.join(destination, binding.root, ...binding.relativePath.split('/').filter(Boolean));
}

function restorePreparationBinding(manifest: StatePackageManifest, manifestSha256: string, destination: string) {
  return { kind: 'state-package-database-preparation', generation: manifest.generation, manifestSha256, destination,
    sourceSha256: manifest.database.sha256,
    sourceInstanceStatePaths: { programData: manifest.instanceState.paths.programData, metadata: manifest.instanceState.paths.metadata },
    targetInstanceStatePaths: { programData: path.join(destination, 'data'), metadata: restoredBindingPath(manifest, destination, 'metadata') } };
}

async function inspectRestorePreparation(staging: string, relative: string, expected: RestorePreparationBinding,
  { requireBinding = false } = {}): Promise<{ exists: boolean; files: string[] }> {
  const directory = path.join(staging, relative);
  let metadata: Stats;
  try { metadata = await lstat(directory); }
  catch (error) {
    if (failureProperty(error, 'code') !== 'ENOENT') throw error;
    if (requireBinding) throw new Error('Restore database preparation has no committed directory');
    return { exists: false, files: [] };
  }
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error('Restore preparation must be a physical directory');
  await assertPhysicalDirectory(staging, directory, 'Restore preparation');
  const inventory = await inventoryUnder(directory);
  if (inventory.directories.length) throw new Error('Unexpected directory in restore database preparation');
  const binding = await readOptionalJson(directory, 'binding.json', controlFileLimits.restorePreparation, 'Restore database preparation binding');
  if (requireBinding && binding === undefined) throw new Error('Restore database preparation has no committed binding');
  if (binding !== undefined && canonicalJson(binding) !== canonicalJson(expected)) {
    throw new Error('Restore database preparation binding differs from this package and destination');
  }
  const companions = new Set(['jellyfin.db', 'jellyfin.db-journal', 'jellyfin.db-wal', 'jellyfin.db-shm']);
  for (const filename of inventory.files) {
    const target = atomicTemporaryTarget(filename);
    // The request digest is part of this directory's name. An interrupted
    // atomic binding write owns only its control temporary; no database bytes
    // may exist until the complete binding has been committed and reread.
    const permitted = filename === 'binding.json' || target === 'binding.json'
      || binding !== undefined && (companions.has(filename) || target === 'jellyfin.db');
    if (!permitted) throw new Error(`Unbound or unexpected file in restore database preparation: ${filename}`);
    const info = await lstat(path.join(directory, filename), { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) {
      throw new Error(`Restore database preparation entry is not a private regular file: ${filename}`);
    }
  }
  return { exists: true, files: inventory.files };
}

async function clearRestorePreparation(staging: string, relative: string, expected: RestorePreparationBinding, lease: OperationLease) {
  const owned = await inspectRestorePreparation(staging, relative, expected);
  if (!owned.exists) return [];
  // Validate every member before unlinking any one of them. The durable
  // binding is removed last, so another interruption retains ownership of all
  // remaining payload and SQLite journal files.
  const files = [...owned.files].sort((left, right) => left === 'binding.json' ? 1 : right === 'binding.json' ? -1 : left.localeCompare(right, 'en'));
  for (const filename of files) {
    lease.assertHeld();
    await removeStaleRegularFile(path.join(staging, relative), filename, `Owned restore preparation ${filename}`);
  }
  lease.assertHeld();
  await rmdir(path.join(staging, relative));
  return files;
}

async function prepareRestoreDatabase(packageDirectory: string, manifest: StatePackageManifest, manifestSha256: string,
  destination: string, staging: string, { signal, onPreparation, lease }: RestoreOptions & { lease: OperationLease }) {
  const binding = restorePreparationBinding(manifest, manifestSha256, destination);
  const requestSha256 = sha256Value(canonicalJson(binding));
  // Preserve every digest bit without pushing the SQLite journal beyond the
  // Windows path boundary inside the already generation-bound staging tree.
  const relative = `.db-${Buffer.from(requestSha256, 'hex').toString('base64url')}`;
  const temporaryDirectory = path.join(staging, relative);
  const filename = path.join(temporaryDirectory, 'jellyfin.db');
  const prior = await inspectRestorePreparation(staging, relative, binding);
  await assertRestoreInventory(staging, [...manifest.instanceFiles.map(file => file.path), manifest.database.restorePath,
    restoredStatePath, restoredStateTemporaryPath, ...prior.files.map(file => `${relative}/${file}`)],
  [...manifest.directories.map(directory => directory.path), relative],
  { atomicTargets: [...manifest.instanceFiles.map(file => file.path), manifest.database.restorePath, restoredStatePath] });
  lease.assertHeld();
  const recoveredFiles = await clearRestorePreparation(staging, relative, binding, lease);
  await ensurePhysicalDirectory(staging, temporaryDirectory, 'Restore database preparation');
  let database: SqliteDatabase | undefined, disposed = false;
  const dispose = async () => {
    if (disposed) return;
    const errors: unknown[] = [];
    try { database?.close(); } catch (error) { errors.push(error); }
    database = undefined;
    try { lease.assertHeld(); await clearRestorePreparation(staging, relative, binding, lease); } catch (error) { errors.push(error); }
    try {
      if (!(await readdir(staging)).length) { lease.assertHeld(); await rmdir(staging); }
    } catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Restore database preparation cleanup failed');
    disposed = true;
  };
  const observe = (stage: RestorePreparationProgress['stage']) => onPreparation?.({ stage, generation: manifest.generation, destination, staging,
    relativeDirectory: relative, requestSha256, sourceSha256: manifest.database.sha256,
    recovered: prior.exists, recoveredFiles });
  try {
    signal?.throwIfAborted();
    lease.assertHeld();
    await atomicWriteBuffer(temporaryDirectory, path.join(temporaryDirectory, 'binding.json'),
      Buffer.from(`${JSON.stringify(binding, null, 2)}\n`), 'Restore database preparation binding');
    await inspectRestorePreparation(staging, relative, binding, { requireBinding: true });
    await observe('binding-committed');
    await inspectRestorePreparation(staging, relative, binding, { requireBinding: true });
    lease.assertHeld();
    await atomicCopyVerified(packageDirectory, path.join(packageDirectory, manifest.database.path), temporaryDirectory, filename,
      'State package database for restore projection', { expectedSha256: manifest.database.sha256 });
    await inspectRestorePreparation(staging, relative, binding, { requireBinding: true });
    database = new SqliteDatabase(filename);
    await observe('database-opened');
    await inspectRestorePreparation(staging, relative, binding, { requireBinding: true });
    database.database.exec('PRAGMA journal_mode = DELETE');
    const projection = await projectRestoredDatabasePaths(database, {
      portableMountContract: manifest.database.portableMountContract,
      sourceInstanceStatePaths: binding.sourceInstanceStatePaths,
      targetInstanceStatePaths: binding.targetInstanceStatePaths,
      signal,
    });
    database.close(); database = undefined;
    const file = await inspectRegularFile(temporaryDirectory, filename, 'Projected restore database');
    return { sourceRoot: temporaryDirectory, source: ['jellyfin.db'], bytes: file.bytes, sha256: file.sha256,
      projection: { sourceSha256: manifest.database.sha256, targetSha256: file.sha256, ...projection },
      recovery: { relativeDirectory: relative, requestSha256, recovered: prior.exists, recoveredFiles },
      stagingFiles: [`${relative}/binding.json`, `${relative}/jellyfin.db`], dispose };
  } catch (error) {
    try { await dispose(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Restore database preparation and cleanup failed', { cause: error }); }
    throw error;
  }
}

async function withPreparedRestorePlan<T>(plan: RestorePlan, operation: () => Promise<T>): Promise<T> {
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try { outcome = { ok: true, value: await operation() }; }
  catch (error) { outcome = { ok: false, error }; }
  try { await plan.dispose(); }
  catch (cleanupError) {
    if (!outcome.ok) throw new AggregateError([outcome.error, cleanupError], 'State package restore and database preparation cleanup failed', { cause: outcome.error });
    throw cleanupError;
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

async function createRestorePlan(packageDirectory: string, manifest: StatePackageManifest, manifestSha256: string,
  destination: string, staging: string, options: RestoreOptions & { lease: OperationLease }): Promise<RestorePlan> {
  if (manifest.database.restorePath !== expectedDatabaseRestorePath(manifest.instanceState)) {
    throw new Error('State package database restore path differs from the discovered native database path');
  }
  const files: RestoreFile[] = [
    ...manifest.instanceFiles.map(file => ({ path: file.path, bytes: file.bytes, sha256: file.sha256, modifiedAt: file.modifiedAt, mode: file.mode,
      source: ['files', ...file.path.split('/')] })),
  ];
  const system = files.find(file => file.path === 'config/system.xml');
  if (!system) throw new Error('State package is missing the native system configuration');
  const rebasedPaths: Record<string, string> = {};
  for (const [name, field] of configurationBindings) {
    if (manifest.instanceState.pathBindings[name].configured) {
      rebasedPaths[field] = restoredBindingPath(manifest, destination, name);
    }
  }
  if (Object.keys(rebasedPaths).length) {
    const { buffer } = await readVerifiedRegularFile(packageDirectory, path.join(packageDirectory, ...system.source),
      controlFileLimits.systemConfiguration, 'State package native system configuration',
      { expectedBytes: system.bytes, expectedSha256: system.sha256 });
    system.content = rebaseSystemConfiguration(buffer, rebasedPaths);
    system.bytes = system.content.length;
    system.sha256 = sha256Value(system.content);
  }
  const preparedDatabase = await prepareRestoreDatabase(packageDirectory, manifest, manifestSha256, destination, staging, options);
  files.unshift({ path: manifest.database.restorePath, sourceRoot: preparedDatabase.sourceRoot,
    source: preparedDatabase.source, bytes: preparedDatabase.bytes, sha256: preparedDatabase.sha256 });
  const systemConfigurationSha256 = system.sha256;
  const layoutSha256 = sha256Value(JSON.stringify({ destination, pathBindings: manifest.instanceState.pathBindings,
    systemConfigurationSha256, databaseProjection: preparedDatabase.projection }));
  return { files, directories: manifest.directories, systemConfigurationSha256, layoutSha256,
    databaseProjection: preparedDatabase.projection, preparationRecovery: preparedDatabase.recovery,
    preparationStagingFiles: preparedDatabase.stagingFiles, dispose: preparedDatabase.dispose };
}

function restoredState(manifest: StatePackageManifest, destination: string, stage: RestoreStage, manifestSha256: string, plan: RestorePlan) {
  return {
    generation: manifest.generation,
    manifestSha256,
    layoutSha256: plan.layoutSha256,
    systemConfigurationSha256: plan.systemConfigurationSha256,
    destination,
    stage,
    database: { restorePath: manifest.database.restorePath, sha256: plan.databaseProjection.targetSha256 },
    extensionStateSha256: sha256Value(canonicalJson(manifest.extensionState)),
    mediaAccessSha256: sha256Value(canonicalJson(manifest.mediaAccess)),
  };
}

function validateRestoredState(value: unknown, manifest: StatePackageManifest, destination: string, expectedStage: unknown,
  manifestSha256: string, plan: RestorePlan): asserts value is Omit<ReturnType<typeof restoredState>, 'stage'> & { stage: unknown } {
  if (!record(value)
    || Object.keys(value).sort().join(',') !== 'database,destination,extensionStateSha256,generation,layoutSha256,manifestSha256,mediaAccessSha256,stage,systemConfigurationSha256'
    || !record(value.database) || Object.keys(value.database).sort().join(',') !== 'restorePath,sha256'
    || !isDigest(value.manifestSha256) || !isDigest(value.layoutSha256)
    || !isDigest(value.systemConfigurationSha256)
    || !isDigest(value.extensionStateSha256) || !isDigest(value.mediaAccessSha256)
    || value.generation !== manifest.generation
    || value.manifestSha256 !== manifestSha256 || value.destination !== destination || value.stage !== expectedStage
    || value.layoutSha256 !== plan.layoutSha256 || value.systemConfigurationSha256 !== plan.systemConfigurationSha256
    || value.database.restorePath !== manifest.database.restorePath || value.database.sha256 !== plan.databaseProjection.targetSha256
    || value.extensionStateSha256 !== sha256Value(canonicalJson(manifest.extensionState))
    || value.mediaAccessSha256 !== sha256Value(canonicalJson(manifest.mediaAccess))) {
    throw new Error('Restore state does not match the requested package generation and destination');
  }
}

async function assertRestoreInventory(directory: string, allowedPaths: readonly string[], allowedDirectories: readonly string[],
  { atomicTargets = [] }: { atomicTargets?: readonly string[] } = {}) {
  let inventory = await inventoryUnder(directory);
  const cleanupTargets = new Set(atomicTargets);
  const stale = inventory.files.filter(relative => {
    const target = atomicTemporaryTarget(relative);
    return target && cleanupTargets.has(target);
  });
  for (const relative of stale) await removeStaleRegularFile(directory, relative.split(path.sep).join('/'),
    `Restore temporary entry ${relative.split(path.sep).join('/')}`);
  if (stale.length) inventory = await inventoryUnder(directory);
  const actual = inventory.files;
  const allowed = new Set(allowedPaths);
  for (const relative of actual) {
    const normalized = relative.split(path.sep).join('/');
    if (!allowed.has(normalized)) throw new Error(`Unexpected file in restore staging directory: ${normalized}`);
  }
  const directories = inventory.directories.map(value => value.split(path.sep).join('/'));
  const allowedDirectorySet = new Set(allowedDirectories);
  for (const relative of directories) if (!allowedDirectorySet.has(relative)) {
    throw new Error(`Unexpected directory in restore staging directory: ${relative}`);
  }
  return { files: actual.map(value => value.split(path.sep).join('/')), directories };
}

async function validateRestoredPathConfiguration(directory: string, manifest: StatePackageManifest, destination: string, plan: RestorePlan) {
  const systemFile = plan.files.find(file => file.path === 'config/system.xml');
  const identityFile = plan.files.find(file => file.path === 'data/data/device.txt');
  if (!systemFile || !identityFile) throw new Error('Restored Jellyfin identity controls are incomplete');
  const configuration = await readVerifiedSystemConfiguration(directory, path.join(directory, 'config', 'system.xml'),
    systemFile, 'Restored Jellyfin system configuration');
  const serverId = decodeServerIdentity((await readVerifiedRegularFile(directory, path.join(directory, 'data', 'data', 'device.txt'), 1024,
    'Restored Jellyfin server identity', { expectedBytes: identityFile.bytes, expectedSha256: identityFile.sha256 })).buffer);
  if (serverId !== manifest.instanceState.identity.serverId) throw new Error('Restored Jellyfin server identity differs from the package');
  for (const [name, field] of configurationBindings) {
    const binding = manifest.instanceState.pathBindings[name];
    const configured = configuration[field];
    if (binding.configured) {
      if (configured !== restoredBindingPath(manifest, destination, name)) throw new Error(`Restored Jellyfin ${field} does not point at the restored state root`);
    } else if (configured != null && (typeof configured !== 'string' || configured.trim())) {
      throw new Error(`Restored Jellyfin ${field} unexpectedly became configured`);
    }
  }
}

function restoredFileModeMatches(file: RestoreFile, metadata: BigIntStats) {
  return file.mode == null || process.platform === 'win32' || file.mode === stateFileMode(metadata);
}

function restoredFileTimeMatches(file: RestoreFile, metadata: BigIntStats) {
  if (file.modifiedAt == null) return true;
  const milliseconds = BigInt(Date.parse(file.modifiedAt));
  const delta = metadata.mtimeNs - milliseconds * 1_000_000n;
  // A Date passed to utimes can round just below a millisecond boundary.
  return metadata.mtimeNs / 1_000_000n === milliseconds || (delta >= -1000n && delta <= 1000n);
}

function verifyRestoredFileMetadata(file: RestoreFile, metadata: BigIntStats) {
  if (!restoredFileModeMatches(file, metadata)) throw new Error(`Restored asset permissions differ: ${file.path}`);
  if (!restoredFileTimeMatches(file, metadata)) throw new Error(`Restored asset modification time differs: ${file.path}`);
}

async function verifyRestoredTree(directory: string, manifest: StatePackageManifest, destination: string, expectedStage: RestoreStage,
  manifestSha256: string, plan: RestorePlan,
  { requireCompleteInventory = true } = {}) {
  const state = await readOptionalJson(directory, restoredStatePath, controlFileLimits.restoredState, 'Restored state marker');
  validateRestoredState(state, manifest, destination, expectedStage, manifestSha256, plan);
  const expected = plan.files;
  const allowed = [...expected.map(file => file.path), restoredStatePath, restoredStateTemporaryPath];
  const allowedDirectories = manifest.directories.map(entry => entry.path);
  const actual = await assertRestoreInventory(directory, allowed, allowedDirectories);
  for (const file of expected) {
    const filename = path.join(directory, ...file.path.split('/'));
    const inspected = await inspectRegularFile(directory, filename, `Restored asset ${file.path}`,
      { expectedBytes: file.bytes, expectedSha256: file.sha256 });
    verifyRestoredFileMetadata(file, inspected.metadata);
  }
  if (process.platform !== 'win32') for (const entry of manifest.directories) {
    if (entry.mode == null) continue;
    const filename = path.join(directory, ...entry.path.split('/'));
    await assertPhysicalDirectory(directory, filename, `Restored directory ${entry.path}`);
    if (stateDirectoryMode(await lstat(filename, { bigint: true })) !== entry.mode) {
      throw new Error(`Restored directory permissions differ: ${entry.path}`);
    }
  }
  if (requireCompleteInventory) {
    const expectedPaths = new Set([...expected.map(file => file.path), restoredStatePath]);
    const expectedDirectories = new Set(allowedDirectories);
    if (actual.files.length !== expectedPaths.size || actual.files.some(value => !expectedPaths.has(value))
      || actual.directories.length !== expectedDirectories.size || actual.directories.some(value => !expectedDirectories.has(value))) {
      throw new Error('Restored state inventory is incomplete');
    }
  }
  await validateRestoredPathConfiguration(directory, manifest, destination, plan);
  return state;
}

function mediaAccessItems(mediaAccess: unknown): readonly unknown[] {
  const items = failureProperty(mediaAccess, 'items');
  if (!Array.isArray(items)) throw new TypeError('mediaAccess.items is not iterable');
  return items;
}

function mediaSidecars(item: unknown): readonly unknown[] {
  const sidecars = failureProperty(item, 'sidecars');
  if (!Array.isArray(sidecars)) throw new TypeError('item.sidecars is not iterable');
  return sidecars;
}

function validateMediaAccessStateAssets(mediaAccess: unknown, files: unknown) {
  const remoteFiles = validateRemoteAssetManifest(files);
  const byId = new Map<unknown, RemoteAssetFile>(remoteFiles.map(file => [file.remote.assetId, file]));
  const linked = new Set<unknown>();
  for (const item of mediaAccessItems(mediaAccess)) {
    for (const sidecar of mediaSidecars(item)) {
      if (!record(sidecar)) throw new TypeError('Invalid media access sidecar');
      const { stateAssetId } = sidecar;
      if (sidecar.kind !== 'nfo' || stateAssetId == null) continue;
      if (linked.has(stateAssetId)) throw new Error(`NFO state asset is linked by more than one media access sidecar: ${stateAssetId}`);
      linked.add(stateAssetId);
      const file = byId.get(stateAssetId);
      if (!file) throw new Error(`Declared NFO state asset is missing: ${stateAssetId}`);
      if (file.remote.kind !== 'nfo') throw new Error(`Declared NFO state asset has the wrong kind: ${stateAssetId}`);
      const expected = sidecar.expected;
      if (!record(expected) || BigInt(file.bytes) !== BigInt(String(expected.bytes)) || file.sha256 !== expected.sha256) {
        throw new Error(`Declared NFO state asset content differs from its media access expectation: ${stateAssetId}`);
      }
    }
  }
}

function nativeEnvelopeIdentity(envelope: TransferEnvelope) {
  return {
    fingerprint: envelope.fingerprint,
    ddlSha256: sha256Value(canonicalJson(envelope.ddl)),
    history: envelope.history.map(row => ({ MigrationId: row.MigrationId, ProductVersion: row.ProductVersion })),
    sqliteSequence: sequenceIdentity(envelope.sqliteSequence),
  };
}

function sequenceIdentity(sequence: TransferEnvelope['sqliteSequence']): { name: string; seq: string }[] {
  return sequence.map(({ name, seq }) => {
    if (typeof name !== 'string' || (typeof seq !== 'bigint' && typeof seq !== 'number' && typeof seq !== 'string')) {
      throw new TypeError('SQLite sequence identity requires a name and an integer high-water mark');
    }
    return { name, seq: BigInt(seq).toString() };
  });
}

type SourceCaptureOptions = {
  requirePinnedEnvelope?: boolean;
  targetPortableMountContract?: PortableMountContract | null;
  instanceStatePaths?: InstanceStatePaths | null;
  signal?: AbortSignal;
};
async function captureSourceIdentity(database: StatePackageSource, instanceState: InstanceState, remotePlan: RemoteAssetPlan | undefined,
  { requirePinnedEnvelope = true, targetPortableMountContract, instanceStatePaths = null, signal }: SourceCaptureOptions = {}) {
  const capture = async (current: StatePackageSource) => {
    const postgresContract = current.dialect === 'postgres'
      ? await verifyPostgresTransferContract(current, {
        expectedServerId: instanceState.identity.serverId,
        requirePinnedEnvelope,
        requirePortableMountContract: true,
      })
      : null;
    const sourcePortableMountContract = postgresContract?.portableMountContract ?? null;
    const projectedPortableMountContract = targetPortableMountContract ?? sourcePortableMountContract;
    const projector = createSqliteExportPathProjector({
      sourceContract: sourcePortableMountContract,
      targetContract: projectedPortableMountContract,
      instanceStatePaths,
    });
    const { tables, projectedTables } = await databaseDigestWithProjection(current, projector.projectRow, { signal });
    return {
      tables,
      projectedTables,
      mapOrder: await mapOrderDigests(current, { signal }),
      pathProjection: projector.statistics(),
      instanceBinding: postgresContract?.instanceBinding ?? null,
      portableMountContract: sourcePortableMountContract,
      // The persisted envelope proves provenance, while PostgreSQL sequence
      // high-water is live source state and must be captured with the rows.
      nativeEnvelope: nativeEnvelopeIdentity(await getNativeEnvelope(current)),
      liveTvState: await captureLiveTvState(current),
    };
  };
  let databaseState: Awaited<ReturnType<typeof capture>>;
  if (database.dialect === 'postgres') databaseState = await database.transaction(capture, { readOnly: true, signal });
  else {
    if (database.database.isTransaction) throw new Error('State package source database must not already be in a transaction');
    database.database.exec('BEGIN');
    try { databaseState = await capture(database); database.database.exec('COMMIT'); }
    catch (error) { database.database.exec('ROLLBACK'); throw error; }
  }
  const identity = {
    instanceIdentityDigest: instanceState.identity.digest,
    stateGeneration: instanceState.identity.stateGeneration,
    database: {
      dialect: database.dialect,
      schema: database.dialect === 'postgres' ? database.schemaName : null,
      instanceBinding: databaseState.instanceBinding,
      portableMountContract: databaseState.portableMountContract,
      nativeEnvelope: databaseState.nativeEnvelope,
      liveTvState: databaseState.liveTvState,
      tables: databaseState.tables,
      projectedTables: databaseState.projectedTables,
      pathProjection: databaseState.pathProjection,
    },
    remoteAssets: remotePlan?.assets ?? [],
  };
  return { identity, mapOrder: databaseState.mapOrder };
}

function captureRequestDigest({ sourceSha256, baseline, extensionState, mediaAccess, portableMountContract }: {
  sourceSha256: string;
  baseline: unknown;
  extensionState: unknown;
  mediaAccess: unknown;
  portableMountContract: PortableMountContract | null;
}) {
  return sha256Value(canonicalJson({ sourceSha256, baseline, extensionState, mediaAccess,
    portableMountContract }));
}

function projectMediaAccessPlan(plan: unknown, sourceContract: PortableMountContract | null, targetContract: PortableMountContract | null) {
  if (!sourceContract) return plan;
  if (!record(plan)) throw new TypeError('Invalid media access plan');
  const project = (value: unknown, label: string) => projectPortableJellyfinPath(value, sourceContract, targetContract, {
    label,
    requireMount: true,
  });
  return {
    ...plan,
    items: mediaAccessItems(plan).map((item, itemIndex) => {
      if (!record(item) || !record(item.enumeration)) throw new TypeError('Invalid media access item');
      const identityRoot = project(item.identityRoot, `mediaAccess.items[${itemIndex}].identityRoot`);
      return {
        ...item,
        identityPath: project(item.identityPath, `mediaAccess.items[${itemIndex}].identityPath`),
        identityRoot,
        enumeration: { ...item.enumeration, root: identityRoot },
        sidecars: mediaSidecars(item).map((sidecar, sidecarIndex) => {
          if (!record(sidecar)) throw new TypeError('Invalid media access sidecar');
          return {
            ...sidecar,
            identityPath: project(sidecar.identityPath,
              `mediaAccess.items[${itemIndex}].sidecars[${sidecarIndex}].identityPath`),
          };
        }),
      };
    }),
  };
}

function assertPathProjection(value: unknown): asserts value is PathProjectionStatistics {
  if (!record(value)
    || Object.keys(value).sort().join(',') !== 'auditedPaths,rewrittenPaths'
    || !nonnegativeInteger(value.auditedPaths) || !nonnegativeInteger(value.rewrittenPaths)
    || value.rewrittenPaths > value.auditedPaths) {
    throw new Error('State package database path projection is invalid');
  }
}

function assertManifestPortableMountContract(value: unknown): asserts value is PortableMountContract | null {
  if (value === null) return;
  const canonical = canonicalPortableMountContract(value);
  if (canonicalJson(canonical) !== canonicalJson(value)) {
    throw new Error('State package portable VFS mount contract is not canonical');
  }
}

function assertNativeEnvelopeIdentity(value: unknown): asserts value is NativeEnvelopeIdentity {
  if (!record(value)
    || Object.keys(value).sort().join(',') !== 'ddlSha256,fingerprint,history,sqliteSequence'
    || !isDigest(value.fingerprint)
    || !isDigest(value.ddlSha256) || !Array.isArray(value.history) || !Array.isArray(value.sqliteSequence)) {
    throw new Error('State package source native database envelope is invalid');
  }
  const history: readonly unknown[] = value.history;
  for (const row of history) if (!record(row)
    || Object.keys(row).sort().join(',') !== 'MigrationId,ProductVersion'
    || typeof row.MigrationId !== 'string' || !row.MigrationId || typeof row.ProductVersion !== 'string' || !row.ProductVersion) {
    throw new Error('State package source native database envelope is invalid');
  }
  const names = new Set<string>();
  const sequence: readonly unknown[] = value.sqliteSequence;
  for (const entry of sequence) {
    if (!record(entry) || Object.keys(entry).sort().join(',') !== 'name,seq'
      || typeof entry.name !== 'string' || !entry.name || names.has(entry.name) || !/^(?:0|[1-9]\d*)$/u.test(String(entry.seq))) {
      throw new Error('State package source native database envelope is invalid');
    }
    names.add(entry.name);
  }
}

type SourceValidationManifest = Pick<StatePackageManifest, 'instanceFiles' | 'remoteAssets'> & {
  database: Pick<PackagedDatabase, 'nativeSchemaFingerprint' | 'pathProjection' | 'portableMountContract'> & { tables: unknown };
};
function validateCapturedSource(source: unknown, instanceState: InstanceState, manifest: SourceValidationManifest):
  asserts source is CapturedSourceIdentity {
  if (!record(source)
    || Object.keys(source).sort().join(',') !== 'database,instanceIdentityDigest,remoteAssets,stateGeneration'
    || source.instanceIdentityDigest !== instanceState.identity.digest
    || canonicalJson(source.stateGeneration) !== canonicalJson(instanceState.identity.stateGeneration)
    || !record(source.database)
    || Object.keys(source.database).sort().join(',') !== 'dialect,instanceBinding,liveTvState,nativeEnvelope,pathProjection,portableMountContract,projectedTables,schema,tables'
    || (source.database.dialect !== 'sqlite' && source.database.dialect !== 'postgres')
    || (source.database.dialect === 'sqlite' && (source.database.schema !== null || source.database.instanceBinding !== null
      || source.database.portableMountContract !== null))
    || (source.database.dialect === 'postgres' && (typeof source.database.schema !== 'string' || !source.database.schema
      || source.database.portableMountContract === null))) {
    throw new Error('State package captured source identity is invalid');
  }
  const nativeEnvelope = source.database.nativeEnvelope;
  assertNativeEnvelopeIdentity(nativeEnvelope);
  validateLiveTvState(source.database.liveTvState, manifest.instanceFiles, source.database.dialect);
  if (nativeEnvelope.fingerprint !== manifest.database.nativeSchemaFingerprint) {
    throw new Error('State package source native database envelope differs from its exported database');
  }
  let sourcePortableMountContract: PortableMountContract | null = null;
  if (source.database.dialect === 'postgres') {
    const binding = source.database.instanceBinding;
    if (!record(binding)
      || Object.keys(binding).sort().join(',') !== 'originIdentityDigest,serverId'
      || binding.serverId !== instanceState.identity.serverId
      || !isDigest(binding.originIdentityDigest)) {
      throw new Error('State package PostgreSQL source binding is invalid');
    }
    assertManifestPortableMountContract(source.database.portableMountContract);
    sourcePortableMountContract = source.database.portableMountContract;
  }
  const projection = manifest.database.pathProjection;
  const packagedPortableMountContract = manifest.database.portableMountContract;
  if (source.database.dialect === 'sqlite' && packagedPortableMountContract !== null) {
    throw new Error('A SQLite state package cannot declare a portable VFS mount retarget');
  }
  if (sourcePortableMountContract) {
    try { assertPortableMountRetarget(sourcePortableMountContract, packagedPortableMountContract); }
    catch (cause) {
      throw new Error('State package target portable VFS mount contract is incompatible with its source', { cause });
    }
  }
  const sourceProjection = source.database.pathProjection;
  assertPathProjection(sourceProjection);
  if (!Array.isArray(source.database.tables) || !Array.isArray(source.database.projectedTables)
    || canonicalJson(source.database.projectedTables) !== canonicalJson(manifest.database.tables)
    || canonicalJson(sourceProjection) !== canonicalJson(projection)) {
    throw new Error('State package source database generation differs from its exported database');
  }
  if (!Array.isArray(source.remoteAssets) || source.remoteAssets.length !== manifest.remoteAssets.length) {
    throw new Error('State package remote source identity is invalid');
  }
  const byId = new Map<unknown, RemoteAssetFile>(manifest.remoteAssets.map(file => [file.remote.assetId, file]));
  const sourceIds = new Set<unknown>();
  const assets: readonly unknown[] = source.remoteAssets;
  for (const asset of assets) {
    if (!record(asset)
      || Object.keys(asset).sort().join(',') !== 'assetId,kind,modifiedAt,restorePath,sha256,size,version,virtualPath'
      || !isDigest(asset.sha256)) {
      throw new Error('State package remote source identity is invalid');
    }
    if (sourceIds.has(asset.assetId)) throw new Error('State package remote source identity contains a duplicate asset');
    sourceIds.add(asset.assetId);
    const file = byId.get(asset.assetId);
    if (!file || file.path !== `remote-assets/${asset.restorePath}` || file.remote.virtualPath !== asset.virtualPath
      || file.remote.kind !== asset.kind || file.remote.version !== asset.version
      || !/^(?:0|[1-9]\d*)$/u.test(String(asset.size)) || BigInt(String(asset.size)) !== BigInt(file.bytes)
      || asset.sha256 !== file.sha256
      || asset.modifiedAt !== file.modifiedAt) throw new Error('State package remote source identity differs from its captured assets');
  }
  if ([...byId.keys()].some(assetId => !sourceIds.has(assetId))) throw new Error('State package remote source identity is incomplete');
}

/** A caller must discover the complete instance and establish a bound write barrier before packaging files. */
export async function createStatePackage(options: CreateStatePackageOptions): Promise<StatePackageManifest> {
  const allowedOptions = ['database', 'destination', 'instanceState', 'baseline', 'captureSession', 'extensionState', 'mediaAccess', 'remoteState', 'signal', 'testOnlyAllowSyntheticEnvelope', 'targetPortableMountContract'];
  if (!options || typeof options !== 'object' || Array.isArray(options)
    || Object.keys(options).some(key => !allowedOptions.includes(key))) throw new TypeError('Invalid state package creation options');
  if (typeof options.destination !== 'string' || !options.destination) throw new TypeError('State package destination is required');
  // Capture the routing fields before the first await so caller mutation cannot
  // separate the operation lease from the destination actually written.
  const capturedOptions = { ...options, destination: path.resolve(options.destination) };
  const destination = await prospectivePhysicalPath(capturedOptions.destination, 'State package destination');
  return withOperationLease(pathIdentity(destination), 'State package capture', lease => createStatePackageOwned(capturedOptions, lease));
}

async function createStatePackageOwned(options: CreateStatePackageOptions, lease: OperationLease): Promise<StatePackageManifest> {
  lease.assertHeld();
  const { database, captureSession, remoteState, signal, testOnlyAllowSyntheticEnvelope = false } = options;
  let { destination } = options;
  if (typeof testOnlyAllowSyntheticEnvelope !== 'boolean') throw new TypeError('testOnlyAllowSyntheticEnvelope must be a boolean');
  const instanceState = validateInstanceStateSnapshot(options.instanceState);
  destination = await prospectivePhysicalPath(path.resolve(destination), 'State package destination');
  const staging = await prospectivePhysicalPath(packageStagingPath(destination), 'State package capture staging path');
  for (const source of [instanceState.instanceRoot, ...Object.values(instanceState.roots)]) {
    const root = path.resolve(source);
    if ([destination, staging].some(target => inside(root, target) || inside(target, root))) {
      throw new Error('State package source and destination must not overlap');
    }
  }
  const writeBarrier = await assertCaptureSessionHeld(captureSession, instanceState, 'pre');
  await validateWriteBarrier(writeBarrier, instanceState);
  const { roots } = instanceState;
  const sourceDatabasePaths = [instanceState.paths.sqlite];
  const databaseRestorePath = expectedDatabaseRestorePath(instanceState);
  if (!options.baseline) throw new Error('Baseline identity is required');
  const baseline = structuredClone(options.baseline);
  const extensionState = structuredClone(options.extensionState === undefined ? {} : options.extensionState);
  if (!record(extensionState)) {
    throw new TypeError('Extension state must be a plain object');
  }
  if (new Set(Object.keys(roots).map(label => label.toLowerCase())).size !== Object.keys(roots).length) throw new Error('State root labels must be distinct under destination path comparison');
  for (const label of Object.keys(roots)) if (!/^[A-Za-z0-9_-]+$/.test(label) || label.toLowerCase() === 'remote-assets') throw new Error('Invalid or reserved state root label');
  if (!database || !['sqlite', 'postgres'].includes(database.dialect)) throw new Error('A supported package database is required');
  let sqliteFilename: string | undefined;
  if (database.dialect === 'sqlite') {
    if (typeof database.filename !== 'string' || pathIdentity(database.filename) !== pathIdentity(instanceState.paths.sqlite)) {
      throw new Error('SQLite package database must be the discovered instance database');
    }
    sqliteFilename = database.filename;
  }
  await database.preflight();
  let sourcePortableMountContract: PortableMountContract | null = null;
  if (database.dialect === 'postgres') {
    const postgresContract = await verifyPostgresTransferContract(database, {
      expectedServerId: instanceState.identity.serverId,
      requirePinnedEnvelope: !testOnlyAllowSyntheticEnvelope,
      requirePortableMountContract: true,
    });
    sourcePortableMountContract = postgresContract.portableMountContract;
  }
  let targetPortableMountContract: PortableMountContract | undefined;
  if (options.targetPortableMountContract !== undefined) {
    if (!sourcePortableMountContract) {
      throw new Error('A target portable VFS mount contract requires a PostgreSQL package database');
    }
    targetPortableMountContract = assertPortableMountRetarget(sourcePortableMountContract,
      canonicalPortableMountContract(options.targetPortableMountContract));
  }
  const exportPortableMountContract = targetPortableMountContract ?? sourcePortableMountContract;
  validateDatabaseRestorePath(databaseRestorePath);
  const sourceMediaAccess = structuredClone(options.mediaAccess === undefined ? { scope: 'explicit-items', items: [] } : options.mediaAccess);
  await validateMediaAccessPlan(sourceMediaAccess, database);
  const mediaAccess = projectMediaAccessPlan(sourceMediaAccess, sourcePortableMountContract, exportPortableMountContract);
  const remotePlan = remoteState ? await inspectRemoteAssets({ ...remoteState, signal }) : undefined;
  const { identity: sourceIdentity, mapOrder } = await captureSourceIdentity(database, instanceState, remotePlan, {
    requirePinnedEnvelope: !testOnlyAllowSyntheticEnvelope,
    targetPortableMountContract: exportPortableMountContract,
    instanceStatePaths: { programData: instanceState.paths.programData, metadata: instanceState.paths.metadata },
    signal,
  });
  if (canonicalJson(sourceIdentity.database.portableMountContract) !== canonicalJson(sourcePortableMountContract)) {
    throw new Error('PostgreSQL portable VFS mount contract changed during state package preflight');
  }
  const sourceSha256 = sha256Value(canonicalJson(sourceIdentity));
  const databaseFiles = new Set([...sourceDatabasePaths, ...(sqliteFilename === undefined ? [] : [sqliteFilename])]
    .flatMap(filename => [filename, `${filename}-wal`, `${filename}-shm`]).map(pathIdentity));
  const requestSha256 = captureRequestDigest({ sourceSha256, baseline, extensionState, mediaAccess,
    portableMountContract: exportPortableMountContract });
  const expectedProgress = { destination, requestSha256, sourceSha256 };
  let destinationMetadata: Stats | undefined;
  try { destinationMetadata = await lstat(destination); }
  catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
  if (destinationMetadata) {
    if (!destinationMetadata.isDirectory() || destinationMetadata.isSymbolicLink()) throw new Error('State package destination already exists and is not a complete package directory');
    const { manifest: existing } = await verifyStatePackageDetailed(destination, mapOrder);
    if (existing.captureRequestSha256 !== requestSha256 || canonicalJson(existing.source) !== canonicalJson(sourceIdentity)) {
      throw new Error('Existing state package was created from a different request or source generation');
    }
    if (remoteState) await verifyRemoteGeneration(remoteState.vfs, existing.remoteAssets, signal);
    const finalWriteBarrier = await assertCaptureSessionHeld(captureSession, instanceState, 'post');
    if (JSON.stringify(finalWriteBarrier) !== JSON.stringify(writeBarrier)) throw new Error('Capture session evidence changed during state packaging');
    await validateWriteBarrier(writeBarrier, instanceState);
    lease.assertHeld();
    return existing;
  }

  let stagingMetadata: Stats | undefined, progress: CaptureProgress;
  try { stagingMetadata = await lstat(staging); }
  catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
  if (stagingMetadata) {
    if (!stagingMetadata.isDirectory() || stagingMetadata.isSymbolicLink()) throw new Error('State package capture staging path is not a directory');
    lease.assertHeld();
    await validateCaptureControlInventory(staging);
    const persistedProgress = await readOptionalJson(staging, 'progress.json', controlFileLimits.progress, 'State package capture progress');
    if (persistedProgress === undefined) {
      const entries = new Set((await readdir(staging)).map(entry => entry));
      if ([...entries].some(entry => !['files', 'progress.json.tmp'].includes(entry))) {
        throw new Error('State package capture staging is missing its progress record');
      }
      if (entries.has('files')) {
        const inventory = await inventoryUnder(path.join(staging, 'files'));
        if (inventory.files.length || inventory.directories.length) throw new Error('State package capture staging is missing its progress record');
      } else await mkdir(path.join(staging, 'files'));
      const startedAt = new Date().toISOString();
      progress = { kind: 'state-package-capture', generation: randomUUID(), destination,
        requestSha256, sourceSha256, stage: 'preflight', startedAt, updatedAt: startedAt, lastError: null };
      lease.assertHeld();
      await journal(staging, progress);
    } else {
      assertCaptureProgress(persistedProgress, expectedProgress);
      progress = persistedProgress;
      destination = progress.destination;
    }
    let hasCommitted = false;
    try {
      await lstat(path.join(staging, 'COMMITTED'));
      hasCommitted = true;
    } catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
    if (hasCommitted) {
      const { manifest: committed } = await verifyStatePackageDetailed(staging, mapOrder);
      if (committed.captureRequestSha256 !== requestSha256 || canonicalJson(committed.source) !== canonicalJson(sourceIdentity)) {
        throw new Error('Committed state package staging was created from a different request or source generation');
      }
      if (remoteState) await verifyRemoteGeneration(remoteState.vfs, committed.remoteAssets, signal);
      const finalWriteBarrier = await assertCaptureSessionHeld(captureSession, instanceState, 'post');
      if (JSON.stringify(finalWriteBarrier) !== JSON.stringify(writeBarrier)) throw new Error('Capture session evidence changed during state packaging');
      await validateWriteBarrier(writeBarrier, instanceState);
      signal?.throwIfAborted();
      lease.assertHeld();
      await rename(staging, destination);
      return committed;
    }
  } else {
    lease.assertHeld();
    await mkdir(staging, { recursive: false });
    await mkdir(path.join(staging, 'files'));
    const startedAt = new Date().toISOString();
    progress = { kind: 'state-package-capture', generation: randomUUID(), destination,
      requestSha256, sourceSha256, stage: 'preflight', startedAt, updatedAt: startedAt, lastError: null };
    lease.assertHeld();
    await journal(staging, progress);
  }
  try {
    signal?.throwIfAborted();
    const manifest: CaptureManifest = { generation: progress.generation, captureRequestSha256: requestSha256,
      source: sourceIdentity, baseline, instanceState, writeBarrier, extensionState, mediaAccess, directories: [], instanceFiles: [],
      remoteAssets: [], excludedDatabaseFiles: [], database: null };
    const fileInventory: { sourceRoot: string; original: string; path: string; hash: string; bytes: number; atime: Date; mtime: Date }[] = [];
    const directoryInventory: (InstanceDirectory & { original: string })[] = [];
    for (const [label, source] of Object.entries(roots)) {
      const resolved = path.resolve(source);
      if ((await lstat(resolved)).isSymbolicLink()) throw new Error('State root must not be a symbolic link');
      const sourceInventory = await inventoryUnder(resolved);
      for (const relative of ['', ...sourceInventory.directories]) {
        const original = path.join(resolved, relative), metadata = await lstat(original, { bigint: true });
        const destinationRelative = [label, relative.split(path.sep).join('/')].filter(Boolean).join('/');
        const entry = { path: destinationRelative, modifiedAt: dateFromNanoseconds(metadata.mtimeNs).toISOString(), mode: stateDirectoryMode(metadata) };
        manifest.directories.push(entry);
        directoryInventory.push({ original, ...entry });
      }
      for (const relative of sourceInventory.files) {
        signal?.throwIfAborted();
        const original = path.join(resolved, relative);
        if (databaseFiles.has(pathIdentity(original))) { manifest.excludedDatabaseFiles.push(`${label}/${relative.split(path.sep).join('/')}`); continue; }
        const destinationRelative = `${label}/${relative.split(path.sep).join('/')}`;
        const inspected = await inspectRegularFile(resolved, original, `State package source ${destinationRelative}`);
        const metadata = inspected.metadata;
        if (metadata.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`State file is too large to package safely: ${destinationRelative}`);
        manifest.instanceFiles.push({ path: destinationRelative, bytes: Number(metadata.size), sha256: inspected.sha256,
          mode: stateFileMode(metadata),
          modifiedAt: dateFromNanoseconds(metadata.mtimeNs).toISOString() });
        fileInventory.push({ sourceRoot: resolved, original, path: destinationRelative, hash: inspected.sha256, bytes: Number(metadata.size),
          atime: dateFromNanoseconds(metadata.atimeNs), mtime: dateFromNanoseconds(metadata.mtimeNs) });
      }
    }
    validateLiveTvState(sourceIdentity.database.liveTvState, manifest.instanceFiles, database.dialect);
    manifest.directories.sort((left, right) => left.path.localeCompare(right.path, 'en'));
    const plannedRemotePaths = remotePlan?.assets.map(asset => `remote-assets/${asset.restorePath}`) ?? [];
    const allowedCaptureDirectories = new Set(manifest.directories.map(entry => entry.path));
    for (const value of plannedRemotePaths) for (const parent of relativeParents(value)) allowedCaptureDirectories.add(parent);
    const capturedFilesRoot = path.join(staging, 'files');
    lease.assertHeld();
    await assertRestoreInventory(capturedFilesRoot, [...manifest.instanceFiles.map(file => file.path), ...plannedRemotePaths],
      [...allowedCaptureDirectories], { atomicTargets: [...manifest.instanceFiles.map(file => file.path), ...plannedRemotePaths] });
    for (const directory of [...manifest.directories].sort((left, right) => left.path.split('/').length - right.path.split('/').length)) {
      await ensurePhysicalDirectory(capturedFilesRoot, path.join(capturedFilesRoot, ...directory.path.split('/')),
        `State package capture directory ${directory.path}`);
    }
    for (const file of fileInventory) {
      signal?.throwIfAborted();
      lease.assertHeld();
      const output = path.join(capturedFilesRoot, ...file.path.split('/'));
      await assertPhysicalDirectory(capturedFilesRoot, path.dirname(output), `State package capture asset ${file.path}`);
      let outputMetadata: Stats | undefined, reused = false;
      try { outputMetadata = await lstat(output); }
      catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
      if (outputMetadata) {
        if (!outputMetadata.isFile() || outputMetadata.isSymbolicLink()) throw new Error(`State package capture target is not a regular file: ${file.path}`);
        await assertExactStateEntry(output, `State package capture asset ${file.path}`);
        try {
          await inspectRegularFile(capturedFilesRoot, output, `State package capture target ${file.path}`,
            { expectedBytes: file.bytes, expectedSha256: file.hash });
          reused = true;
        } catch (error) {
          if (!/checksum mismatch|exceeds its size limit/u.test(String(failureProperty(error, 'message')))) throw error;
        }
      }
      if (!reused) await atomicCopyVerified(file.sourceRoot, file.original, capturedFilesRoot, output,
        `State package capture asset ${file.path}`, { expectedBytes: file.bytes, expectedSha256: file.hash,
          accessedAt: file.atime, modifiedAt: file.mtime });
      await inspectRegularFile(capturedFilesRoot, output, `Captured state asset ${file.path}`,
        { expectedBytes: file.bytes, expectedSha256: file.hash });
    }
    lease.assertHeld();
    manifest.remoteAssets = remotePlan ? await captureRemoteAssets({ plan: remotePlan, destination: staging, signal }) : [];
    validateMediaAccessStateAssets(mediaAccess, manifest.remoteAssets);
    const allFiles = [...manifest.instanceFiles, ...manifest.remoteAssets];
    if (new Set(allFiles.map(file => file.path)).size !== allFiles.length) throw new Error('Duplicate state package file path');
    validateFileManifest(manifest.instanceFiles, { remote: false });
    validateFileManifest(manifest.remoteAssets, { remote: true });
    const assetPaths = manifest.instanceFiles.map(file => file.path);
    validateAssetRestorePaths(assetPaths);
    validateDatabaseRestorePath(databaseRestorePath, assetPaths);
    validateDirectoryManifest(manifest.directories, manifest.instanceFiles, databaseRestorePath);
    validateExcludedDatabaseFiles(manifest.excludedDatabaseFiles, instanceState);
    validatePackagedStateGeneration(manifest, instanceState);
    progress.stage = 'files-captured'; progress.updatedAt = new Date().toISOString(); progress.lastError = null;
    lease.assertHeld(); await journal(staging, progress);
    const temporaryDatabase = path.join(staging, 'jellyfin.db.tmp'), packagedDatabase = path.join(staging, 'jellyfin.db');
    lease.assertHeld();
    await removeOptionalRegularFile(temporaryDatabase);
    const migration = await exportCurrentSqlite(database, temporaryDatabase, {
      signal,
      testOnlyAllowSyntheticEnvelope,
      instanceStatePaths: { programData: instanceState.paths.programData, metadata: instanceState.paths.metadata },
      ...(targetPortableMountContract ? { targetPortableMountContract } : {}),
    });
    const snapshot = new SqliteDatabase(temporaryDatabase, { readOnly: true });
    try { await validateMediaAccessPlan(mediaAccess, snapshot); } finally { snapshot.close(); }
    if (canonicalJson(migration.tables) !== canonicalJson(sourceIdentity.database.projectedTables)
      || canonicalJson(migration.pathProjection) !== canonicalJson(sourceIdentity.database.pathProjection)) {
      throw new Error('Packaged database differs from the captured source database generation');
    }
    if (canonicalJson(migration.portableMountContract) !== canonicalJson(exportPortableMountContract)) {
      throw new Error('Packaged database portable VFS mount contract differs from the requested target');
    }
    if (migration.nativeSchemaFingerprint !== sourceIdentity.database.nativeEnvelope.fingerprint
      || canonicalJson(migration.migrationHistory) !== canonicalJson(sourceIdentity.database.nativeEnvelope.history)
      || canonicalJson(sequenceIdentity(migration.sqliteSequence))
        !== canonicalJson(sourceIdentity.database.nativeEnvelope.sqliteSequence)) {
      throw new Error('Packaged database native envelope differs from the captured source database generation');
    }
    const packagedDatabaseSha256 = (await inspectRegularFile(staging, temporaryDatabase,
      'State package captured database')).sha256;
    if (!isDigest(packagedDatabaseSha256)) throw new Error('State package captured database has no checksum');
    lease.assertHeld();
    await removeOptionalRegularFile(packagedDatabase);
    await rename(temporaryDatabase, packagedDatabase);
    manifest.database = { path: 'jellyfin.db', restorePath: databaseRestorePath, sha256: packagedDatabaseSha256,
      tables: migration.tables, nativeSchemaFingerprint: migration.nativeSchemaFingerprint,
      pathProjection: migration.pathProjection, portableMountContract: migration.portableMountContract };
    progress.stage = 'database-captured'; progress.updatedAt = new Date().toISOString();
    lease.assertHeld(); await journal(staging, progress);
    for (const file of fileInventory) {
      try {
        await inspectRegularFile(file.sourceRoot, file.original, `State package source ${file.path}`,
          { expectedBytes: file.bytes, expectedSha256: file.hash });
      } catch (cause) { throw new Error(`State file changed during database capture: ${file.path}`, { cause }); }
    }
    for (const directory of directoryInventory) {
      const metadata = await lstat(directory.original, { bigint: true });
      if (!metadata.isDirectory() || stateDirectoryMode(metadata) !== directory.mode
        || dateFromNanoseconds(metadata.mtimeNs).toISOString() !== directory.modifiedAt) {
        throw new Error(`State directory changed during database capture: ${directory.path}`);
      }
    }
    // Detect additions/deletions after the initial copy, including unknown plugin assets.
    for (const [label, source] of Object.entries(roots)) {
      const currentInventory = await inventoryUnder(source);
      const current = currentInventory.files.map(relative => path.resolve(source, relative)).filter(filename => !databaseFiles.has(pathIdentity(filename)));
      const captured = fileInventory.filter((entry) => inside(path.resolve(source), entry.original)).map((entry) => path.resolve(entry.original));
      if (JSON.stringify(current.sort()) !== JSON.stringify(captured.sort())) throw new Error(`State file inventory changed: ${label}`);
      const currentDirectories = ['', ...currentInventory.directories].map(relative => [label, relative.split(path.sep).join('/')].filter(Boolean).join('/')).sort();
      const capturedDirectories = directoryInventory.filter(entry => inside(path.resolve(source), entry.original)).map(entry => entry.path).sort();
      if (JSON.stringify(currentDirectories) !== JSON.stringify(capturedDirectories)) throw new Error(`State directory inventory changed: ${label}`);
    }
    if (remoteState) await verifyRemoteGeneration(remoteState.vfs, manifest.remoteAssets, signal);
    const finalSource = await captureSourceIdentity(database, instanceState, remotePlan, {
      requirePinnedEnvelope: !testOnlyAllowSyntheticEnvelope,
      targetPortableMountContract: exportPortableMountContract,
      instanceStatePaths: { programData: instanceState.paths.programData, metadata: instanceState.paths.metadata },
      signal,
    });
    if (canonicalJson(finalSource.identity) !== canonicalJson(sourceIdentity) || canonicalJson(finalSource.mapOrder) !== canonicalJson(mapOrder)) {
      throw new Error('Package source database or remote generation changed during capture');
    }
    const finalWriteBarrier = await assertCaptureSessionHeld(captureSession, instanceState, 'post');
    if (JSON.stringify(finalWriteBarrier) !== JSON.stringify(writeBarrier)) throw new Error('Capture session evidence changed during state packaging');
    await validateWriteBarrier(writeBarrier, instanceState);
    const manifestFilename = path.join(staging, 'manifest.json');
    lease.assertHeld();
    await writeJsonAtomic(staging, 'manifest.json', manifestTemporaryPath, manifest);
    progress.stage = 'verified'; progress.updatedAt = new Date().toISOString(); progress.lastError = null;
    lease.assertHeld(); await journal(staging, progress);
    const commit = { generation: progress.generation,
      manifestSha256: (await readRegularFileBounded(staging, manifestFilename, controlFileLimits.manifest, 'State package manifest')).sha256 };
    lease.assertHeld(); await writeJsonAtomic(staging, 'COMMITTED', committedTemporaryPath, commit);
    const { manifest: verified } = await verifyStatePackageDetailed(staging, mapOrder);
    signal?.throwIfAborted();
    lease.assertHeld();
    await rename(staging, destination);
    return verified;
  } catch (thrown) {
    const error = normalizeThrown(thrown, 'State package capture failed');
    progress.updatedAt = new Date().toISOString(); progress.lastError = failureMessage(error, 'State package capture failed');
    try { lease.assertHeld(); await journal(staging, progress); } catch {}
    throw error;
  }
}

function verifyTableDigests(expected: unknown, actual: TableDigest[]): asserts expected is TableDigest[] {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Database content digest mismatch');
}

async function verifyStatePackageDetailed(directory: string, expectedMapOrder?: readonly TableDigest[]):
  Promise<{ manifest: StatePackageManifest; manifestSha256: string }> {
  directory = path.resolve(directory);
  await assertPhysicalDirectory(directory, directory, 'State package');
  await validatePackageControlInventory(directory);
  const manifestFilename = path.join(directory, 'manifest.json');
  const manifestControl = await readJsonBounded(directory, manifestFilename, controlFileLimits.manifest, 'State package manifest');
  const commitControl = await readJsonBounded(directory, path.join(directory, 'COMMITTED'), controlFileLimits.commit, 'State package commit');
  const manifest = manifestControl.value, commit = commitControl.value;
  if (!record(manifest) || !record(commit)
    || Object.keys(commit).sort().join(',') !== 'generation,manifestSha256'
    || commit.generation !== manifest.generation || commit.manifestSha256 !== manifestControl.sha256) {
    throw new Error('State package is incomplete, modified, or has an unknown format');
  }
  const manifestKeys = ['baseline', 'captureRequestSha256', 'database', 'directories', 'excludedDatabaseFiles', 'extensionState',
    'generation', 'instanceFiles', 'instanceState', 'mediaAccess', 'remoteAssets', 'source', 'writeBarrier'];
  const packagedDatabase = manifest.database;
  if (Object.keys(manifest).sort().join(',') !== manifestKeys.sort().join(',')
    || typeof manifest.generation !== 'string' || !/^[a-f0-9-]{36}$/iu.test(manifest.generation)
    || !isDigest(manifest.captureRequestSha256)
    || !record(packagedDatabase) || Object.keys(packagedDatabase).sort().join(',') !== 'nativeSchemaFingerprint,path,pathProjection,portableMountContract,restorePath,sha256,tables'
    || !isDigest(packagedDatabase.nativeSchemaFingerprint)) {
    throw new Error('State package manifest has an invalid schema');
  }
  if (!isDigest(packagedDatabase.sha256)) throw new Error('Database package checksum mismatch');
  const instanceState = validateInstanceStateSnapshot(manifest.instanceState);
  if (packagedDatabase.restorePath !== expectedDatabaseRestorePath(instanceState)) {
    throw new Error('State package database restore path differs from the discovered native database path');
  }
  if (!record(manifest.extensionState)) {
    throw new Error('State package extension state is invalid');
  }
  const writeBarrier = validateWriteBarrierSnapshot(manifest.writeBarrier, instanceState);
  assertPathProjection(packagedDatabase.pathProjection);
  assertManifestPortableMountContract(packagedDatabase.portableMountContract);
  validateExcludedDatabaseFiles(manifest.excludedDatabaseFiles, instanceState);
  const progress = (await readJsonBounded(directory, path.join(directory, 'progress.json'), controlFileLimits.progress,
    'State package capture progress')).value;
  const sourceSha256 = sha256Value(canonicalJson(manifest.source));
  assertCaptureProgress(progress, { requestSha256: manifest.captureRequestSha256, sourceSha256 }, instancePathApi(instanceState.instanceRoot));
  if (progress.stage !== 'verified' || progress.generation !== manifest.generation) {
    throw new Error('State package generation does not match its commit or capture request');
  }
  validateFileManifest(manifest.instanceFiles, { remote: false });
  validateFileManifest(manifest.remoteAssets, { remote: true });
  const remoteAssets = validateRemoteAssetManifest(manifest.remoteAssets);
  validateAssetRestorePaths(manifest.instanceFiles.map(file => file.path));
  validateDatabaseRestorePath(packagedDatabase.restorePath, manifest.instanceFiles.map(file => file.path));
  validateDirectoryManifest(manifest.directories, manifest.instanceFiles, packagedDatabase.restorePath);
  validatePackagedStateGeneration({ directories: manifest.directories, instanceFiles: manifest.instanceFiles }, instanceState);
  validateCapturedSource(manifest.source, instanceState, { instanceFiles: manifest.instanceFiles, remoteAssets,
    database: { nativeSchemaFingerprint: packagedDatabase.nativeSchemaFingerprint, pathProjection: packagedDatabase.pathProjection,
      portableMountContract: packagedDatabase.portableMountContract, tables: packagedDatabase.tables } });
  const actual = await inventoryUnder(path.join(directory, 'files'));
  const actualFiles = actual.files.map(value => value.split(path.sep).join('/'));
  const actualDirectories = actual.directories.map(value => value.split(path.sep).join('/'));
  const allFiles = [...manifest.instanceFiles, ...remoteAssets];
  const expectedPaths = new Set(allFiles.map(file => file.path));
  if (expectedPaths.size !== allFiles.length) throw new Error('Duplicate state package file path');
  if (actualFiles.length !== expectedPaths.size || actualFiles.some(value => !expectedPaths.has(value))) {
    throw new Error('Unlisted files in state package');
  }
  const expectedDirectories = new Set(manifest.directories.map(entry => entry.path));
  for (const file of allFiles) for (const parent of relativeParents(file.path)) expectedDirectories.add(parent);
  if (actualDirectories.length !== expectedDirectories.size || actualDirectories.some(value => !expectedDirectories.has(value))) {
    throw new Error('Unlisted directories in state package');
  }
  for (const file of allFiles) {
    const filename = path.join(directory, 'files', file.path);
    await inspectRegularFile(directory, filename, `State asset ${file.path}`,
      { expectedBytes: file.bytes, expectedSha256: file.sha256 });
  }
  await validatePackagedPathBindings(directory, instanceState,
    manifest.instanceFiles.find(file => file.path === 'config/system.xml'));
  validateAssetRestorePaths(expectedPaths);
  validateDatabaseRestorePath(packagedDatabase.restorePath, [...expectedPaths]);
  validateMediaAccessStateAssets(manifest.mediaAccess, manifest.remoteAssets);
  if (captureRequestDigest({ sourceSha256, baseline: manifest.baseline,
    extensionState: manifest.extensionState, mediaAccess: manifest.mediaAccess,
    portableMountContract: packagedDatabase.portableMountContract }) !== manifest.captureRequestSha256) {
    throw new Error('State package capture request digest does not match its manifest');
  }
  if (packagedDatabase.path !== 'jellyfin.db') throw new Error('Database package checksum mismatch');
  const temporaryDirectory = await realpath(await mkdtemp(path.join(tmpdir(), 'mediamanager-state-verify-')));
  const temporaryDatabase = path.join(temporaryDirectory, 'jellyfin.db');
  let database: SqliteDatabase | undefined, failure: unknown;
  try {
    await atomicCopyVerified(directory, path.join(directory, 'jellyfin.db'), temporaryDirectory, temporaryDatabase,
      'Database package verification', { expectedSha256: packagedDatabase.sha256 });
    database = new SqliteDatabase(temporaryDatabase, { readOnly: true });
    const pathProjector = createSqliteExportPathProjector({
      sourceContract: packagedDatabase.portableMountContract,
      targetContract: packagedDatabase.portableMountContract,
      instanceStatePaths: { programData: instanceState.paths.programData, metadata: instanceState.paths.metadata },
    });
    verifyTableDigests(packagedDatabase.tables, await databaseDigest(database, { rowTransform: pathProjector.projectRow }));
    // Historical manifests seal the complete SQLite file but hash map rows by
    // primary key. Compare the sealed file's order directly on capture/reuse.
    if (expectedMapOrder && canonicalJson(await mapOrderDigests(database)) !== canonicalJson(expectedMapOrder)) {
      throw new Error('Packaged database relation order differs from the current source snapshot');
    }
    if (pathProjector.statistics().auditedPaths !== packagedDatabase.pathProjection.auditedPaths) {
      throw new Error('Database portable path audit differs from its manifest');
    }
    if (canonicalJson(nativeEnvelopeIdentity(await getNativeEnvelope(database))) !== canonicalJson(manifest.source.database.nativeEnvelope)) {
      throw new Error('Database native envelope mismatch');
    }
    await validateMediaAccessPlan(manifest.mediaAccess, database);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];
    if (database) {
      try { database.close(); } catch (error) { cleanupErrors.push(error); }
    }
    try { await rm(temporaryDirectory, { recursive: true, force: true }); }
    catch (error) { cleanupErrors.push(error); }
    if (cleanupErrors.length) {
      const message = failure ? failureProperty(failure, 'message') : undefined;
      throw failure ? new AggregateError([failure, ...cleanupErrors], message === undefined ? undefined : String(message), { cause: failure })
        : cleanupErrors.length === 1 ? cleanupErrors[0]
          : new AggregateError(cleanupErrors, 'State package verification cleanup failed');
    }
  }
  return {
    manifest: {
      ...manifest,
      generation: manifest.generation, captureRequestSha256: manifest.captureRequestSha256,
      instanceState, writeBarrier, extensionState: manifest.extensionState, source: manifest.source,
      baseline: manifest.baseline, mediaAccess: manifest.mediaAccess, instanceFiles: manifest.instanceFiles,
      directories: manifest.directories, remoteAssets, excludedDatabaseFiles: manifest.excludedDatabaseFiles,
      database: { ...packagedDatabase, path: packagedDatabase.path, restorePath: packagedDatabase.restorePath,
        sha256: packagedDatabase.sha256, tables: packagedDatabase.tables, nativeSchemaFingerprint: packagedDatabase.nativeSchemaFingerprint,
        pathProjection: packagedDatabase.pathProjection, portableMountContract: packagedDatabase.portableMountContract },
    },
    manifestSha256: manifestControl.sha256,
  };
}

export async function verifyStatePackage(directory: string): Promise<StatePackageManifest> {
  return (await verifyStatePackageDetailed(directory)).manifest;
}

export async function restoreStatePackage(directory: string, destination: string, options: RestoreOptions = {}) {
  if (typeof destination !== 'string' || !destination) throw new TypeError('Restore destination is required');
  const physicalDestination = await prospectivePhysicalPath(path.resolve(destination), 'Restore destination');
  return withOperationLease(pathIdentity(physicalDestination), 'State package restore',
    lease => restoreStatePackageOwned(directory, destination, options, lease));
}

async function restoreStatePackageOwned(directory: string, destination: string, { signal, onProgress, onPreparation }: RestoreOptions, lease: OperationLease) {
  lease.assertHeld();
  if (onProgress != null && typeof onProgress !== 'function') throw new TypeError('Restore progress callback must be a function');
  if (onPreparation != null && typeof onPreparation !== 'function') throw new TypeError('Restore preparation callback must be a function');
  signal?.throwIfAborted();
  directory = path.resolve(directory);
  const { manifest, manifestSha256 } = await verifyStatePackageDetailed(directory);
  const physicalPackage = await realpath(directory);
  destination = await prospectivePhysicalPath(path.resolve(destination), 'Restore destination');
  let staging = restoreStagingPath(destination, manifest.generation);
  const physicalStaging = await prospectivePhysicalPath(staging, 'Restore staging path');
  staging = physicalStaging;
  const suffix = `.mediamanager-restore-${manifest.generation}`;
  const stagingName = path.basename(staging);
  if (stagingName.startsWith('.') && stagingName.toLowerCase().endsWith(suffix.toLowerCase())) {
    const resumedName = stagingName.slice(1, -suffix.length);
    const resumedDestination = path.join(path.dirname(staging), resumedName);
    if (pathIdentity(resumedDestination) === pathIdentity(destination)) destination = resumedDestination;
  }
  const physicalDestination = destination;
  if (inside(physicalPackage, physicalDestination) || inside(physicalDestination, physicalPackage)) throw new Error('Restore destination overlaps package');
  if (inside(physicalPackage, physicalStaging) || inside(physicalStaging, physicalPackage)) throw new Error('Restore staging directory overlaps package');
  let stagingMetadata: Stats | undefined;
  try { stagingMetadata = await lstat(staging); }
  catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
  const resumed = Boolean(stagingMetadata);
  if (stagingMetadata) await assertPhysicalDirectory(staging, staging, 'Restore staging');
  else { lease.assertHeld(); await mkdir(staging, { recursive: false }); }
  const plan = await createRestorePlan(directory, manifest, manifestSha256, destination, staging, { signal, onPreparation, lease });
  return withPreparedRestorePlan(plan, () => restorePreparedStatePackage({ directory, manifest, manifestSha256, destination,
    physicalPackage, physicalStaging, staging, signal, onProgress, plan, lease, resumed }));
}

async function restorePreparedStatePackage({ directory, manifest, manifestSha256, destination,
  physicalPackage, physicalStaging, staging, signal, onProgress, plan, lease, resumed }: RestoreOptions & {
  directory: string; manifest: StatePackageManifest; manifestSha256: string; destination: string;
  physicalPackage: string; physicalStaging: string; staging: string; plan: RestorePlan; lease: OperationLease; resumed: boolean;
}) {
  if (inside(physicalPackage, physicalStaging) || inside(physicalStaging, physicalPackage)) throw new Error('Restore staging directory overlaps package');
  let destinationMetadata: Stats | undefined;
  try { destinationMetadata = await lstat(destination); }
  catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
  if (destinationMetadata) {
    if (!destinationMetadata.isDirectory() || destinationMetadata.isSymbolicLink()) throw new Error('Restore destination already exists and is not a restored directory');
    await verifyRestoredTree(destination, manifest, destination, 'complete', manifestSha256, plan);
    lease.assertHeld();
    return { destination, manifest, databaseProjection: plan.databaseProjection, preparationRecovery: plan.preparationRecovery,
      mediaAccessVerified: false, resumed: true, alreadyRestored: true, reusedFiles: plan.files.length };
  }
  const expectedFiles = plan.files;
  const allowedPaths = [...expectedFiles.map(file => file.path), restoredStatePath, restoredStateTemporaryPath, ...plan.preparationStagingFiles];
  const allowedDirectories = [...manifest.directories.map(entry => entry.path), plan.preparationRecovery.relativeDirectory];
  lease.assertHeld();
  await assertRestoreInventory(staging, allowedPaths, allowedDirectories,
    { atomicTargets: [...expectedFiles.map(file => file.path), restoredStatePath] });
  const retainedState = await readOptionalJson(staging, restoredStatePath, controlFileLimits.restoredState, 'Restore staging state');
  let stage: unknown;
  if (retainedState) {
    validateRestoredState(retainedState, manifest, destination, failureProperty(retainedState, 'stage'), manifestSha256, plan);
    stage = retainedState.stage;
  } else {
    const state = restoredState(manifest, destination, 'restoring', manifestSha256, plan);
    stage = state.stage;
    lease.assertHeld();
    await writeJsonAtomic(staging, restoredStatePath, restoredStateTemporaryPath, state);
  }
  if (stage !== 'restoring' && stage !== 'complete') throw new Error('Restore staging state has an unknown stage');
  if (stage === 'complete') {
    await plan.dispose();
    await verifyRestoredTree(staging, manifest, destination, 'complete', manifestSha256, plan);
    if (pathIdentity(await prospectivePhysicalPath(destination, 'Restore destination')) !== pathIdentity(destination)) {
      throw new Error('Restore destination parent changed before publication');
    }
    lease.assertHeld();
    await rename(staging, destination);
    return { destination, manifest, databaseProjection: plan.databaseProjection, preparationRecovery: plan.preparationRecovery,
      mediaAccessVerified: false, resumed: true, alreadyRestored: false, reusedFiles: expectedFiles.length };
  }

  const directories = [...manifest.directories].sort((left, right) => left.path.split('/').length - right.path.split('/').length);
  for (const directory of directories) {
    signal?.throwIfAborted();
    lease.assertHeld();
    const filename = path.join(staging, ...directory.path.split('/')), label = `Restore directory ${directory.path}`;
    const workingMode = directory.mode != null && process.platform !== 'win32' ? 0o700 : undefined;
    await ensurePhysicalDirectory(staging, filename, label, workingMode);
    if (workingMode !== undefined) await applyDirectoryMode(filename, workingMode, label);
  }

  let completed = 0, reusedFiles = 0;
  for (const file of expectedFiles) {
    signal?.throwIfAborted();
    lease.assertHeld();
    const filename = path.join(staging, ...file.path.split('/'));
    await assertPhysicalDirectory(staging, path.dirname(filename), `Restore asset ${file.path}`);
    let reused = false, metadata: Stats | undefined;
    try { metadata = await lstat(filename); }
    catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
    if (metadata) {
      if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`Restore target is not a regular file: ${file.path}`);
      await assertExactStateEntry(filename, `Restore asset ${file.path}`);
      try {
        const inspected = await inspectRegularFile(staging, filename, `Restore target ${file.path}`,
          { expectedBytes: file.bytes, expectedSha256: file.sha256 });
        reused = restoredFileModeMatches(file, inspected.metadata) && restoredFileTimeMatches(file, inspected.metadata);
      } catch (error) {
        if (!/checksum mismatch|exceeds its size limit/u.test(String(failureProperty(error, 'message')))) throw error;
      }
    }
    if (!reused) {
      const modifiedAt = file.modifiedAt ? new Date(file.modifiedAt) : undefined;
      if (file.content) await atomicWriteBuffer(staging, filename, file.content, `Restore asset ${file.path}`, { modifiedAt, mode: file.mode });
      else await atomicCopyVerified(file.sourceRoot ?? directory, path.join(file.sourceRoot ?? directory, ...file.source), staging, filename,
        `Restore asset ${file.path}`, { expectedBytes: file.bytes, expectedSha256: file.sha256, modifiedAt, mode: file.mode });
      const inspected = await inspectRegularFile(staging, filename, `Restored asset ${file.path}`,
        { expectedBytes: file.bytes, expectedSha256: file.sha256 });
      verifyRestoredFileMetadata(file, inspected.metadata);
    } else reusedFiles++;
    if (file.path === manifest.database.restorePath) await plan.dispose();
    completed++;
    await onProgress?.({ path: file.path, completed, total: expectedFiles.length, reused });
  }
  signal?.throwIfAborted();
  for (const directory of directories.reverse()) {
    signal?.throwIfAborted();
    lease.assertHeld();
    const restoredDirectory = path.join(staging, ...directory.path.split('/')), label = `Restored directory ${directory.path}`;
    await assertPhysicalDirectory(staging, restoredDirectory, label);
    if (directory.modifiedAt) {
      const modified = new Date(directory.modifiedAt);
      await lutimes(restoredDirectory, modified, modified);
    }
    if (directory.mode != null && process.platform !== 'win32') await applyDirectoryMode(restoredDirectory, directory.mode, label);
    await assertPhysicalDirectory(staging, restoredDirectory, label);
  }
  lease.assertHeld();
  await writeJsonAtomic(staging, restoredStatePath, restoredStateTemporaryPath, restoredState(manifest, destination, 'complete', manifestSha256, plan));
  await verifyRestoredTree(staging, manifest, destination, 'complete', manifestSha256, plan);
  signal?.throwIfAborted();
  if (pathIdentity(await prospectivePhysicalPath(destination, 'Restore destination')) !== pathIdentity(destination)) {
    throw new Error('Restore destination parent changed before publication');
  }
  lease.assertHeld();
  await rename(staging, destination);
  return { destination, manifest, databaseProjection: plan.databaseProjection, preparationRecovery: plan.preparationRecovery,
    mediaAccessVerified: false, resumed, alreadyRestored: false, reusedFiles };
}

export async function restoreRemoteStatePackage(directory: string,
  options: Omit<Parameters<typeof restoreRemoteAssets>[0], 'directory' | 'manifest'>) {
  const manifest = await verifyStatePackage(directory);
  return restoreRemoteAssets({ ...options, directory: path.resolve(directory), manifest });
}
