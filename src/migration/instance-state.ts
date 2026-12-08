import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { BigIntStats, Stats } from 'node:fs';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { inspectInstanceConfiguration } from '../configuration.js';
import { failureProperty } from '../core/operation-failure.js';
import { decodeServerIdentity, isServerIdentity } from '../core/server-identity.js';
import { instancePathApi, instancePathKey, instancePathContains } from './instance-paths.js';
import type { CaptureEvidence } from './capture-session.js';
import type {
  ControlEntry, ControlGeneration, CriticalFiles, DatabaseFileEvidence, DatabaseGeneration, InstanceRoots, InstanceState,
  StateGeneration, StateGenerationCandidate, StateGenerationRecord, StatePathBinding
} from './instance-state-contracts.js';

const instanceStateKind = 'jellyfin-instance-state';
const sha256Pattern = /^[a-f0-9]{64}$/u;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const timestampFromNanoseconds = (value: bigint) => new Date(Number(value / 1_000_000n)).toISOString();
export const stateFileMode = (metadata: Pick<BigIntStats, 'mode'>) => process.platform === 'win32' ? null : Number(metadata.mode & 0o777n);
export const isStateFileMode = (mode: unknown): mode is number | null =>
  mode === null || (typeof mode === 'number' && Number.isInteger(mode) && mode >= 0 && mode <= 0o777);
export const stateDirectoryMode = (metadata: Pick<BigIntStats, 'mode'>) => process.platform === 'win32' ? null : Number(metadata.mode & 0o7777n);
export const isStateDirectoryMode = (mode: unknown): mode is number | null =>
  mode === null || (typeof mode === 'number' && Number.isInteger(mode) && mode >= 0 && mode <= 0o7777);
const fileSha256 = async (filename: string) => {
  const hash = createHash('sha256');
  const contents: AsyncIterable<Buffer> = createReadStream(filename);
  for await (const chunk of contents) hash.update(chunk);
  return hash.digest('hex');
};
const compareText = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
const isDigest = (value: unknown): value is string => typeof value === 'string' && sha256Pattern.test(value);
const isDecimal = (value: unknown): value is string => typeof value === 'string' && /^(?:0|[1-9]\d*)$/u.test(value);
const isSafeInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record: Record<string, unknown> = Object(value);
  return `{${Object.keys(record).sort(compareText).map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}
const pathKey = (value: string) => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);
const pathsOverlap = (left: string, right: string) => {
  const relative = path.relative(left, right);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function plainRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`Invalid ${label}`);
  return value;
}

function exactKeys(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  const record = plainRecord(value, label);
  const actual = Object.keys(record).sort(), expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) throw new Error(`Invalid ${label}`);
  return record;
}

function canonicalTimestamp(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !value || Number.isNaN(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new Error(`Invalid ${label}`);
  }
}

function configuredPath(value: unknown, fallback: string, label: string): string {
  if (value == null || (typeof value === 'string' && !value.trim())) return fallback;
  if (typeof value !== 'string' || value.includes('\0') || !path.isAbsolute(value)) throw new Error(`${label} must be an absolute path`);
  if (process.platform === 'win32' && path.parse(value).root.length <= 1) throw new Error(`${label} must be a fully qualified path`);
  if (/^(?:\\\\|\/\/)/u.test(value) && !/^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/u.test(value)) {
    throw new Error(`${label} must be a complete UNC path`);
  }
  const relative = value.slice(path.parse(value).root.length);
  if (relative.split(/[\\/]+/u).some(part => part === '.' || part === '..')) throw new Error(`${label} contains a path alias`);
  return value;
}

async function directoryIdentity(value: string, label: string): Promise<string> {
  const resolved = path.resolve(value);
  let metadata: Stats;
  try { metadata = await lstat(resolved); }
  catch (error) { if (failureProperty(error, 'code') === 'ENOENT') throw new Error(`Missing required Jellyfin ${label}: ${resolved}`); throw error; }
  if (metadata.isSymbolicLink()) throw new Error(`Jellyfin ${label} must not be a symbolic link: ${resolved}`);
  if (!metadata.isDirectory()) throw new Error(`Jellyfin ${label} must be a directory: ${resolved}`);
  const physical = await realpath(resolved);
  if (pathKey(physical) !== pathKey(resolved)) throw new Error(`Jellyfin ${label} uses a path alias: ${resolved}`);
  return physical;
}

function regularFileIdentity(value: string, label: string, options?: { required?: true }): Promise<string>;
function regularFileIdentity(value: string, label: string, options: { required: boolean }): Promise<string | undefined>;
async function regularFileIdentity(value: string, label: string, { required = true }: { required?: boolean } = {}): Promise<string | undefined> {
  const resolved = path.resolve(value);
  let metadata: Stats;
  try { metadata = await lstat(resolved); }
  catch (error) {
    const code = failureProperty(error, 'code');
    if (code === 'ENOENT' && !required) return undefined;
    if (code === 'ENOENT') throw new Error(`Missing required Jellyfin ${label}: ${resolved}`);
    throw error;
  }
  if (metadata.isSymbolicLink()) throw new Error(`Jellyfin ${label} must not be a symbolic link: ${resolved}`);
  if (!metadata.isFile()) throw new Error(`Jellyfin ${label} must be a regular file: ${resolved}`);
  const physical = await realpath(resolved);
  if (pathKey(physical) !== pathKey(resolved)) throw new Error(`Jellyfin ${label} uses a path alias: ${resolved}`);
  return physical;
}

async function databaseGeneration(sqlitePath: string): Promise<DatabaseGeneration> {
  const databaseDirectory = path.dirname(sqlitePath), databaseName = path.basename(sqlitePath);
  const unsafeCompanions = (await readdir(databaseDirectory)).filter(name => {
    const candidate = process.platform === 'win32' ? name.toLowerCase() : name;
    const base = process.platform === 'win32' ? databaseName.toLowerCase() : databaseName;
    return candidate === `${base}-journal` || candidate === `${base}-stmtjrnl` || candidate.startsWith(`${base}-mj`);
  });
  if (unsafeCompanions.length) {
    throw new Error(`Stopped Jellyfin SQLite has an unsafe rollback or super-journal companion: ${unsafeCompanions.sort(compareText).join(', ')}`);
  }
  const files: DatabaseFileEvidence[] = [];
  for (const [role, suffix, required] of [['sqlite', '', true], ['wal', '-wal', false], ['shm', '-shm', false]] as const) {
    const filename = await regularFileIdentity(`${sqlitePath}${suffix}`, `SQLite ${role} file`, { required });
    if (!filename) continue;
    const before = await lstat(filename, { bigint: true }), digest = await fileSha256(filename), after = await lstat(filename, { bigint: true });
    const generation = (metadata: BigIntStats) => [metadata.dev, metadata.ino, metadata.size, metadata.mtimeNs, metadata.ctimeNs].join(':');
    if (generation(before) !== generation(after)) throw new Error(`Jellyfin SQLite ${role} file changed while its generation was hashed`);
    files.push({ role, bytes: before.size.toString(), mode: stateFileMode(before),
      modifiedAt: timestampFromNanoseconds(before.mtimeNs), sha256: digest });
  }
  return { algorithm: 'sha256', digest: sha256(canonicalJson(files)), files };
}

function generationPathParts(value: string): string[] {
  if (typeof value !== 'string' || value.includes('\\') || value.startsWith('/')
    || value.split('/').some(part => part === '.' || part === '..' || !part)) throw new Error('Invalid Jellyfin state generation path');
  return value ? value.split('/') : [];
}

/** Calculate the canonical digest for a complete set of state records. */
export function calculateStateGeneration(rootLabels: readonly string[], records: readonly StateGenerationCandidate[]): StateGeneration {
  if (!Array.isArray(rootLabels) || rootLabels.length === 0 || new Set(rootLabels).size !== rootLabels.length
    || rootLabels.some((label: unknown) => typeof label !== 'string' || !label)) throw new Error('Invalid Jellyfin state generation roots');
  if (!Array.isArray(records)) throw new Error('Invalid Jellyfin state generation records');
  const roots: string[] = [...rootLabels].sort(compareText);
  const rootSet = new Set(roots), seen = new Set<string>(), directories = new Set<string>();
  const normalized: (StateGenerationRecord & { parts: string[] })[] = [];
  const candidates: readonly StateGenerationCandidate[] = records;
  for (const value of candidates) {
    plainRecord(value, 'Jellyfin state generation record');
    if (!rootSet.has(value.label) || !['directory', 'file'].includes(value.kind)) throw new Error('Invalid Jellyfin state generation record');
    const parts = value.path === '' ? [] : generationPathParts(value.path);
    canonicalTimestamp(value.modifiedAt, 'Jellyfin state generation modifiedAt');
    const key = `${value.label}\0${value.path}`;
    if (seen.has(key)) throw new Error('Duplicate Jellyfin state generation record');
    seen.add(key);
    if (value.kind === 'directory') {
      exactKeys(value, ['label', 'path', 'kind', 'modifiedAt', 'mode'], 'Jellyfin state generation directory');
      if (!isStateDirectoryMode(value.mode)) throw new Error('Invalid Jellyfin state generation directory permissions');
      directories.add(key);
      normalized.push({ label: value.label, path: value.path, kind: 'directory', modifiedAt: value.modifiedAt,
        mode: value.mode, parts });
    } else {
      exactKeys(value, ['label', 'path', 'kind', 'bytes', 'mode', 'modifiedAt', 'sha256'], 'Jellyfin state generation file');
      if (!/^(?:0|[1-9]\d*)$/u.test(value.bytes) || !sha256Pattern.test(value.sha256) || !isStateFileMode(value.mode)) {
        throw new Error('Invalid Jellyfin state generation file');
      }
      normalized.push({ label: value.label, path: value.path, kind: 'file', bytes: value.bytes,
        mode: value.mode, modifiedAt: value.modifiedAt, sha256: value.sha256, parts });
    }
  }
  for (const label of roots) if (!directories.has(`${label}\0`)) throw new Error(`Missing Jellyfin state generation root: ${label}`);
  for (const record of normalized) {
    if (record.path === '') {
      if (record.kind !== 'directory') throw new Error('Jellyfin state generation root must be a directory');
      continue;
    }
    const parent = record.parts.slice(0, -1).join('/');
    if (!directories.has(`${record.label}\0${parent}`)) throw new Error(`Missing Jellyfin state generation parent directory: ${record.path}`);
  }
  normalized.sort((left, right) => {
    const rootOrder = roots.indexOf(left.label) - roots.indexOf(right.label);
    if (rootOrder) return rootOrder;
    const count = Math.min(left.parts.length, right.parts.length);
    for (let index = 0; index < count; index++) {
      if (left.parts[index] < right.parts[index]) return -1;
      if (left.parts[index] > right.parts[index]) return 1;
    }
    return left.parts.length - right.parts.length;
  });
  const hash = createHash('sha256');
  hash.update(`${JSON.stringify({ roots })}\n`);
  let directoryCount = 0, fileCount = 0, bytes = 0n;
  for (const record of normalized) {
    const { parts: _parts, ...serialized } = record;
    hash.update(`${JSON.stringify(serialized)}\n`);
    if (record.kind === 'directory') directoryCount++;
    else { fileCount++; bytes += BigInt(record.bytes); }
  }
  return { algorithm: 'sha256', digest: hash.digest('hex'), rootCount: roots.length,
    directoryCount, fileCount, bytes: bytes.toString() };
}

async function stateGeneration(roots: InstanceRoots): Promise<StateGeneration> {
  const records: StateGenerationRecord[] = [];
  const generation = (metadata: BigIntStats) => [metadata.dev, metadata.ino, metadata.size, metadata.mtimeNs, metadata.ctimeNs].join(':');
  const visit = async (label: string, root: string, relative = ''): Promise<void> => {
    const directory = path.join(root, relative), before = await lstat(directory, { bigint: true });
    if (before.isSymbolicLink() || !before.isDirectory()) throw new Error(`Jellyfin state directory changed during generation capture: ${directory}`);
    records.push({ label, path: relative.split(path.sep).join('/'), kind: 'directory',
      modifiedAt: timestampFromNanoseconds(before.mtimeNs), mode: stateDirectoryMode(before) });
    const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of entries) {
      const childRelative = path.join(relative, entry.name), filename = path.join(root, childRelative);
      const metadata = await lstat(filename, { bigint: true });
      if (metadata.isSymbolicLink()) throw new Error(`Jellyfin state contains a symbolic link: ${filename}`);
      if (metadata.isDirectory()) await visit(label, root, childRelative);
      else if (metadata.isFile()) {
        const digest = await fileSha256(filename), after = await lstat(filename, { bigint: true });
        if (generation(metadata) !== generation(after)) throw new Error(`Jellyfin state file changed during generation capture: ${filename}`);
        records.push({ label, path: childRelative.split(path.sep).join('/'), kind: 'file', bytes: metadata.size.toString(), mode: stateFileMode(metadata),
          modifiedAt: timestampFromNanoseconds(metadata.mtimeNs), sha256: digest });
      } else throw new Error(`Jellyfin state contains an unsupported filesystem entry: ${filename}`);
    }
    const after = await lstat(directory, { bigint: true });
    if (generation(before) !== generation(after)) throw new Error(`Jellyfin state directory changed during generation capture: ${directory}`);
  };
  const ordered = Object.entries(roots).sort(([left], [right]) => compareText(left, right));
  for (const [label, root] of ordered) await visit(label, root);
  return calculateStateGeneration(ordered.map(([label]) => label), records);
}

async function assertCaptureTree(root: string, relative = ''): Promise<void> {
  const directory = path.join(root, relative);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const childRelative = path.join(relative, entry.name), filename = path.join(root, childRelative);
    const metadata = await lstat(filename);
    if (metadata.isSymbolicLink()) throw new Error(`Jellyfin state contains a symbolic link: ${filename}`);
    if (metadata.isDirectory()) await assertCaptureTree(root, childRelative);
    else if (!metadata.isFile()) throw new Error(`Jellyfin state contains an unsupported filesystem entry: ${filename}`);
  }
}

async function assertRestoredStateMarker(filename: string, instanceRoot: string): Promise<void> {
  await regularFileIdentity(filename, 'MediaManager restored-state marker');
  let value: unknown;
  try { value = JSON.parse(await readFile(filename, 'utf8')); }
  catch { throw new Error('Invalid MediaManager restored-state marker'); }
  const marker = exactKeys(value, ['generation', 'manifestSha256', 'layoutSha256', 'systemConfigurationSha256',
    'destination', 'stage', 'database', 'extensionStateSha256', 'mediaAccessSha256'], 'MediaManager restored-state marker');
  const database = exactKeys(marker.database, ['restorePath', 'sha256'], 'MediaManager restored-state database marker');
  if (marker.stage !== 'complete' || typeof marker.destination !== 'string' || pathKey(marker.destination) !== pathKey(instanceRoot)
    || typeof marker.generation !== 'string' || !/^[a-f0-9-]{36}$/iu.test(marker.generation)
    || !isDigest(marker.manifestSha256) || !isDigest(marker.layoutSha256)
    || !isDigest(marker.systemConfigurationSha256) || !isDigest(marker.extensionStateSha256)
    || !isDigest(marker.mediaAccessSha256) || database.restorePath !== 'data/data/jellyfin.db'
    || !isDigest(database.sha256)) throw new Error('Invalid MediaManager restored-state marker');
}

async function controlGeneration(instanceRoot: string, roots: InstanceRoots): Promise<ControlGeneration> {
  const filesystemGeneration = (metadata: BigIntStats) => [metadata.dev, metadata.ino, metadata.size, metadata.mtimeNs, metadata.ctimeNs].join(':');
  const rootBefore = await lstat(instanceRoot, { bigint: true });
  if (rootBefore.isSymbolicLink() || !rootBefore.isDirectory()) {
    throw new Error(`Jellyfin instance root changed during control generation capture: ${instanceRoot}`);
  }
  const modeled = new Map(Object.entries(roots)
    .filter(([, value]) => pathKey(path.dirname(value)) === pathKey(instanceRoot))
    .map(([label, value]) => [pathKey(value), label]));
  const seenRoots = new Set<string>(), inventory: ControlEntry[] = [];
  let restoredState: ControlGeneration['restoredState'] = null;
  const entries = (await readdir(instanceRoot, { withFileTypes: true }))
    .sort((left, right) => compareText(left.name, right.name));
  for (const entry of entries) {
    const filename = path.join(instanceRoot, entry.name), rootLabel = modeled.get(pathKey(filename));
    if (rootLabel) {
      const metadata = await lstat(filename);
      if (metadata.isSymbolicLink() || !metadata.isDirectory() || pathKey(await realpath(filename)) !== pathKey(filename)) {
        throw new Error(`Jellyfin state root changed during control generation capture: ${filename}`);
      }
      seenRoots.add(rootLabel);
      inventory.push({ name: entry.name, kind: 'state-root', root: rootLabel });
      continue;
    }
    if (entry.name === 'mediamanager-state.json') {
      const before = await lstat(filename, { bigint: true });
      await assertRestoredStateMarker(filename, instanceRoot);
      const digest = await fileSha256(filename), after = await lstat(filename, { bigint: true });
      if (filesystemGeneration(before) !== filesystemGeneration(after)) {
        throw new Error('MediaManager restored-state marker changed during generation capture');
      }
      restoredState = { bytes: before.size.toString(), modifiedAt: timestampFromNanoseconds(before.mtimeNs), sha256: digest };
      inventory.push({ name: entry.name, kind: 'restored-state' });
      continue;
    }
    throw new Error(`Unmodeled Jellyfin instance top-level entry: ${filename}`);
  }
  if (seenRoots.size !== modeled.size) throw new Error('Jellyfin instance top-level state changed during control generation capture');
  const rootAfter = await lstat(instanceRoot, { bigint: true });
  if (filesystemGeneration(rootBefore) !== filesystemGeneration(rootAfter)) {
    throw new Error('Jellyfin instance top-level state changed during control generation capture');
  }
  const payload = { inventory, restoredState };
  return { algorithm: 'sha256', digest: sha256(canonicalJson(payload)), inventory, restoredState };
}

function orderedRoots(roots: InstanceRoots) {
  return Object.entries(roots).sort(([left], [right]) => compareText(left, right)).map(([label, value]) => ({ label, path: value }));
}

function pathBinding(roots: InstanceRoots, effectivePath: string, configured: boolean, label: string): StatePathBinding {
  const containing = Object.entries(roots).filter(([, root]) => pathsOverlap(root, effectivePath));
  if (containing.length !== 1) throw new Error(`Jellyfin ${label} path must belong to exactly one discovered state root`);
  const [rootLabel, root] = containing[0];
  return { configured, root: rootLabel, relativePath: path.relative(root, effectivePath).split(path.sep).join('/') };
}

function identityPayload(state: InstanceState) {
  return {
    kind: state.kind,
    instanceRoot: state.instanceRoot,
    serverId: state.identity.serverId,
    criticalFiles: {
      systemConfiguration: state.identity.criticalFiles.systemConfiguration,
      networkConfiguration: state.identity.criticalFiles.networkConfiguration,
      serverIdentity: state.identity.criticalFiles.serverIdentity,
    },
    databaseGeneration: {
      algorithm: state.identity.databaseGeneration.algorithm,
      digest: state.identity.databaseGeneration.digest,
      files: state.identity.databaseGeneration.files.map(file => ({ role: file.role, bytes: file.bytes,
        mode: file.mode, modifiedAt: file.modifiedAt, sha256: file.sha256 })),
    },
    controlGeneration: {
      algorithm: state.identity.controlGeneration.algorithm,
      digest: state.identity.controlGeneration.digest,
      restoredState: state.identity.controlGeneration.restoredState === null ? null : {
        bytes: state.identity.controlGeneration.restoredState.bytes,
        modifiedAt: state.identity.controlGeneration.restoredState.modifiedAt,
        sha256: state.identity.controlGeneration.restoredState.sha256,
      },
    },
    stateGeneration: {
      algorithm: state.identity.stateGeneration.algorithm,
      digest: state.identity.stateGeneration.digest,
      rootCount: state.identity.stateGeneration.rootCount,
      directoryCount: state.identity.stateGeneration.directoryCount,
      fileCount: state.identity.stateGeneration.fileCount,
      bytes: state.identity.stateGeneration.bytes,
    },
    paths: {
      programData: state.paths.programData,
      configuration: state.paths.configuration,
      defaultMetadata: state.paths.defaultMetadata,
      metadata: state.paths.metadata,
      defaultCache: state.paths.defaultCache,
      cache: state.paths.cache,
      log: state.paths.log,
      sqlite: state.paths.sqlite,
    },
    pathBindings: {
      metadata: { configured: state.pathBindings.metadata.configured, root: state.pathBindings.metadata.root,
        relativePath: state.pathBindings.metadata.relativePath },
      cache: { configured: state.pathBindings.cache.configured, root: state.pathBindings.cache.root,
        relativePath: state.pathBindings.cache.relativePath },
    },
    roots: orderedRoots(state.roots),
  };
}

function calculateIdentityDigest(state: InstanceState) {
  return sha256(JSON.stringify(identityPayload(state)));
}

function assertDiscoveredStateShape(input: unknown): asserts input is InstanceState {
  const state = exactKeys(input, ['kind', 'instanceRoot', 'identity', 'paths', 'pathBindings', 'roots'], 'discovered Jellyfin instance state');
  if (state.kind !== instanceStateKind) throw new Error('Invalid discovered Jellyfin instance state');
  const instanceRoot = state.instanceRoot;
  if (typeof instanceRoot !== 'string') throw new TypeError('An instance path must be an absolute path.');
  const sourcePath = instancePathApi(instanceRoot);
  const sourceKey = (value: string) => instancePathKey(value, sourcePath);
  const sourceContains = (root: string, value: string) => instancePathContains(root, value, sourcePath);
  const identity = exactKeys(state.identity, ['algorithm', 'digest', 'serverId', 'criticalFiles', 'databaseGeneration', 'controlGeneration', 'stateGeneration'], 'discovered Jellyfin instance identity');
  const critical = exactKeys(identity.criticalFiles, ['systemConfiguration', 'networkConfiguration', 'serverIdentity'], 'discovered Jellyfin critical identity');
  if (!isServerIdentity(identity.serverId) || identity.algorithm !== 'sha256' || !isDigest(identity.digest)) {
    throw new Error('Invalid discovered Jellyfin instance identity');
  }
  if (Object.values(critical).some(value => !isDigest(value))) throw new Error('Invalid discovered Jellyfin critical identity');
  const fullGeneration = exactKeys(identity.stateGeneration, ['algorithm', 'digest', 'rootCount', 'directoryCount', 'fileCount', 'bytes'], 'discovered Jellyfin state generation');
  if (fullGeneration.algorithm !== 'sha256' || !isDigest(fullGeneration.digest)
    || !isSafeInteger(fullGeneration.rootCount) || fullGeneration.rootCount !== Object.keys(state.roots ?? {}).length
    || !isSafeInteger(fullGeneration.directoryCount) || fullGeneration.directoryCount < fullGeneration.rootCount
    || !isSafeInteger(fullGeneration.fileCount) || fullGeneration.fileCount < 4
    || !isDecimal(fullGeneration.bytes)) throw new Error('Invalid discovered Jellyfin state generation');
  const generation = exactKeys(identity.databaseGeneration, ['algorithm', 'digest', 'files'], 'discovered Jellyfin database generation');
  const files: readonly unknown[] | null = Array.isArray(generation.files) ? generation.files : null;
  const generationRoles = files?.map(file => failureProperty(file, 'role')) ?? [];
  const roles: readonly unknown[] = ['sqlite', 'wal', 'shm'];
  const roleOrder = generationRoles.map(role => roles.indexOf(role));
  if (generation.algorithm !== 'sha256' || !isDigest(generation.digest) || !files
    || files.length < 1 || generationRoles[0] !== 'sqlite'
    || new Set(generationRoles).size !== generationRoles.length || roleOrder.some((order, index) => order < 0 || (index && order <= roleOrder[index - 1]))
    || files.some(file => !isRecord(file) || Object.keys(file).sort().join(',') !== 'bytes,mode,modifiedAt,role,sha256'
      || !isDecimal(file.bytes) || !isDigest(file.sha256) || !isStateFileMode(file.mode)
      || typeof file.modifiedAt !== 'string' || Number.isNaN(Date.parse(file.modifiedAt))
      || new Date(file.modifiedAt).toISOString() !== file.modifiedAt)
    || generation.digest !== sha256(canonicalJson(files))) throw new Error('Invalid discovered Jellyfin database generation');
  const control = exactKeys(identity.controlGeneration, ['algorithm', 'digest', 'inventory', 'restoredState'], 'discovered Jellyfin control generation');
  if (control.algorithm !== 'sha256' || !isDigest(control.digest)
    || !Array.isArray(control.inventory)) {
    throw new Error('Invalid discovered Jellyfin control generation');
  }
  const inventoryNames = new Set<string>(), inventoryRoots = new Set<string>();
  const entries: readonly unknown[] = control.inventory;
  for (const value of entries) {
    const entry = plainRecord(value, 'discovered Jellyfin top-level inventory entry');
    if (typeof entry.name !== 'string' || !entry.name || sourcePath.basename(entry.name) !== entry.name || entry.name === '.' || entry.name === '..'
      || inventoryNames.has(sourceKey(entry.name))) throw new Error('Invalid discovered Jellyfin top-level inventory');
    inventoryNames.add(sourceKey(entry.name));
    if (entry.kind === 'state-root') {
      exactKeys(entry, ['name', 'kind', 'root'], 'discovered Jellyfin top-level state root');
      if (typeof entry.root !== 'string' || !entry.root || inventoryRoots.has(entry.root)) {
        throw new Error('Invalid discovered Jellyfin top-level inventory');
      }
      inventoryRoots.add(entry.root);
    } else if (entry.kind === 'restored-state') {
      exactKeys(entry, ['name', 'kind'], 'discovered Jellyfin restored-state inventory entry');
      if (entry.name !== 'mediamanager-state.json') throw new Error('Invalid discovered Jellyfin top-level inventory');
    } else throw new Error('Invalid discovered Jellyfin top-level inventory');
  }
  if (control.restoredState !== null) {
    const marker = exactKeys(control.restoredState, ['bytes', 'modifiedAt', 'sha256'], 'discovered Jellyfin restored-state generation');
    if (!isDecimal(marker.bytes) || !isDigest(marker.sha256)) {
      throw new Error('Invalid discovered Jellyfin restored-state generation');
    }
    canonicalTimestamp(marker.modifiedAt, 'discovered Jellyfin restored-state generation modifiedAt');
  }
  if (control.digest !== sha256(canonicalJson({ inventory: control.inventory, restoredState: control.restoredState }))) {
    throw new Error('Invalid discovered Jellyfin control generation');
  }
  const paths = exactKeys(state.paths, ['programData', 'configuration', 'defaultMetadata', 'metadata', 'defaultCache', 'cache', 'log', 'sqlite'], 'discovered Jellyfin paths');
  const roots = plainRecord(state.roots, 'discovered Jellyfin state roots');
  const rootLabels = Object.keys(roots), requiredRoots = ['data', 'config', 'cache', 'log'];
  const absolutePaths = (record: Readonly<Record<string, unknown>>): record is Readonly<Record<string, string>> =>
    Object.values(record).every(value => {
      if (typeof value !== 'string') return false;
      try { return instancePathApi(value) === sourcePath && sourcePath.isAbsolute(value) && sourcePath.resolve(value) === value; }
      catch { return false; }
    });
  if (requiredRoots.some(label => !rootLabels.includes(label))
    || rootLabels.some(label => ![...requiredRoots, 'metadata-external', 'cache-external'].includes(label))
    || !sourcePath.isAbsolute(instanceRoot) || sourcePath.resolve(instanceRoot) !== instanceRoot
    || !absolutePaths(paths) || !absolutePaths(roots)
    || sourceKey(roots.data) !== sourceKey(sourcePath.join(instanceRoot, 'data'))
    || sourceKey(roots.config) !== sourceKey(sourcePath.join(instanceRoot, 'config'))
    || sourceKey(roots.cache) !== sourceKey(sourcePath.join(instanceRoot, 'cache'))
    || sourceKey(roots.log) !== sourceKey(sourcePath.join(instanceRoot, 'log'))
    || sourceKey(paths.programData) !== sourceKey(roots.data)
    || sourceKey(paths.configuration) !== sourceKey(roots.config)
    || sourceKey(paths.defaultCache) !== sourceKey(roots.cache)
    || sourceKey(paths.cache) !== sourceKey(roots['cache-external'] ?? paths.cache)
    || (roots['cache-external'] == null && !Object.values(roots).some(root => sourceContains(root, paths.cache)))
    || sourceKey(paths.log) !== sourceKey(roots.log)
    || sourceKey(paths.defaultMetadata) !== sourceKey(sourcePath.join(paths.programData, 'metadata'))
    || sourceKey(paths.sqlite) !== sourceKey(sourcePath.join(paths.programData, 'data', 'jellyfin.db'))
    || (roots['metadata-external'] != null && sourceKey(paths.metadata) !== sourceKey(roots['metadata-external']))
    || (roots['metadata-external'] == null && !Object.values(roots).some(root => sourceContains(root, paths.metadata)))) {
    throw new Error('Invalid discovered Jellyfin path model');
  }
  const rootEntries = Object.entries(roots);
  for (let index = 0; index < rootEntries.length; index++) for (let other = index + 1; other < rootEntries.length; other++) {
    if (sourceContains(rootEntries[index][1], rootEntries[other][1]) || sourceContains(rootEntries[other][1], rootEntries[index][1])) {
      throw new Error('Invalid overlapping discovered Jellyfin state roots');
    }
  }
  const expectedInventoryRoots = rootEntries.filter(([, value]) => sourceKey(sourcePath.dirname(value)) === sourceKey(instanceRoot))
    .map(([root, value]) => ({ name: sourcePath.basename(value), kind: 'state-root', root }))
    .sort((left, right) => compareText(left.name, right.name));
  const expectedInventory = control.restoredState === null ? expectedInventoryRoots
    : [...expectedInventoryRoots, { name: 'mediamanager-state.json', kind: 'restored-state' }]
      .sort((left, right) => compareText(left.name, right.name));
  if (canonicalJson(control.inventory) !== canonicalJson(expectedInventory)) {
    throw new Error('Invalid discovered Jellyfin top-level inventory');
  }
  const bindings = exactKeys(state.pathBindings, ['metadata', 'cache'], 'discovered Jellyfin path bindings');
  for (const [name, effectivePath] of [['metadata', paths.metadata], ['cache', paths.cache]]) {
    const binding = exactKeys(bindings[name], ['configured', 'root', 'relativePath'], `discovered Jellyfin ${name} path binding`);
    const validRelative = typeof binding.relativePath === 'string' && !binding.relativePath.includes('\\')
      && !binding.relativePath.includes(':') && !binding.relativePath.includes('\0') && !path.posix.isAbsolute(binding.relativePath)
      && (binding.relativePath === '' || !binding.relativePath.split('/').some(part => !part || part === '.' || part === '..'));
    const bindingRoot = typeof binding.root === 'string' ? roots[binding.root] : undefined;
    const reconstructed = bindingRoot && typeof binding.relativePath === 'string'
      ? sourcePath.resolve(bindingRoot, ...binding.relativePath.split('/').filter(Boolean)) : undefined;
    const defaultPath = name === 'metadata' ? paths.defaultMetadata : paths.defaultCache;
    if (typeof binding.configured !== 'boolean' || !bindingRoot || !validRelative || reconstructed === undefined || sourceKey(reconstructed) !== sourceKey(effectivePath)
      || (!binding.configured && sourceKey(effectivePath) !== sourceKey(defaultPath))) {
      throw new Error(`Invalid discovered Jellyfin ${name} path binding`);
    }
  }
}

function assertDiscoveredState(state: unknown): InstanceState {
  assertDiscoveredStateShape(state);
  if (calculateIdentityDigest(state) !== state.identity.digest) throw new Error('Discovered Jellyfin instance identity digest does not match its state');
  return state;
}

/** Validate a persisted discovery record without consulting its source paths. */
export function validateInstanceStateSnapshot(discoveredState: unknown): InstanceState {
  return structuredClone(assertDiscoveredState(discoveredState));
}

async function digestCriticalFiles(paths: CriticalFiles, verifyIdentity = false): Promise<CriticalFiles> {
  const digest = async (label: keyof CriticalFiles) => {
    if (verifyIdentity) await regularFileIdentity(paths[label], label);
    return fileSha256(paths[label]);
  };
  const [systemConfiguration, networkConfiguration, serverIdentity] = await Promise.all([
    digest('systemConfiguration'), digest('networkConfiguration'), digest('serverIdentity'),
  ]);
  return { systemConfiguration, networkConfiguration, serverIdentity };
}

async function assertCurrentDiscoveredState(input: unknown): Promise<InstanceState> {
  const state = assertDiscoveredState(input);
  await directoryIdentity(state.instanceRoot, 'instance root');
  for (const [label, stateRoot] of Object.entries(state.roots)) await directoryIdentity(stateRoot, `${label} state root`);
  for (const stateRoot of Object.values(state.roots)) await assertCaptureTree(stateRoot);
  const criticalPaths = {
    systemConfiguration: path.join(state.paths.configuration, 'system.xml'),
    networkConfiguration: path.join(state.paths.configuration, 'network.xml'),
    serverIdentity: path.join(state.paths.programData, 'data', 'device.txt'),
  };
  const criticalFiles = await digestCriticalFiles(criticalPaths, true);
  if (canonicalJson(criticalFiles) !== canonicalJson(state.identity.criticalFiles)) {
    throw new Error('Discovered Jellyfin critical identity is no longer current');
  }
  const currentDatabaseGeneration = await databaseGeneration(state.paths.sqlite);
  if (canonicalJson(currentDatabaseGeneration) !== canonicalJson(state.identity.databaseGeneration)) {
    throw new Error('Discovered Jellyfin SQLite generation is no longer current');
  }
  const currentStateGeneration = await stateGeneration(state.roots);
  if (canonicalJson(currentStateGeneration) !== canonicalJson(state.identity.stateGeneration)) {
    throw new Error('Discovered Jellyfin complete state generation is no longer current');
  }
  const currentControlGeneration = await controlGeneration(state.instanceRoot, state.roots);
  if (canonicalJson(currentControlGeneration) !== canonicalJson(state.identity.controlGeneration)) {
    throw new Error('Discovered MediaManager control generation is no longer current');
  }
  return state;
}

/**
 * Discover every local root needed to capture an isolated Jellyfin instance.
 * The returned discovery record is the sole filesystem input to createStatePackage.
 */
export async function discoverInstanceState({ instanceRoot }: { instanceRoot?: string } = {}): Promise<InstanceState> {
  if (typeof instanceRoot !== 'string' || !instanceRoot) throw new Error('An isolated Jellyfin instance root is required');
  const root = await directoryIdentity(instanceRoot, 'instance root');
  const defaultPaths = {
    programData: await directoryIdentity(path.join(root, 'data'), 'program data directory'),
    configuration: await directoryIdentity(path.join(root, 'config'), 'configuration directory'),
    cache: await directoryIdentity(path.join(root, 'cache'), 'cache directory'),
    log: await directoryIdentity(path.join(root, 'log'), 'log directory'),
  };
  const criticalPaths = {
    systemConfiguration: await regularFileIdentity(path.join(defaultPaths.configuration, 'system.xml'), 'system configuration'),
    networkConfiguration: await regularFileIdentity(path.join(defaultPaths.configuration, 'network.xml'), 'network configuration'),
    serverIdentity: await regularFileIdentity(path.join(defaultPaths.programData, 'data', 'device.txt'), 'server identity'),
    sqlite: await regularFileIdentity(path.join(defaultPaths.programData, 'data', 'jellyfin.db'), 'SQLite database'),
  };
  const before = await digestCriticalFiles(criticalPaths);
  const databaseBefore = await databaseGeneration(criticalPaths.sqlite);
  const settings = await inspectInstanceConfiguration(root);
  if (!isServerIdentity(settings.serverId)) throw new Error('The instance server identity is invalid');
  const defaultMetadata = path.join(defaultPaths.programData, 'metadata');
  const metadataConfigured = typeof settings.configuration.MetadataPath === 'string' && Boolean(settings.configuration.MetadataPath.trim());
  const cacheConfigured = typeof settings.configuration.CachePath === 'string' && Boolean(settings.configuration.CachePath.trim());
  const effectiveMetadata = await directoryIdentity(configuredPath(settings.configuration.MetadataPath, defaultMetadata, 'Jellyfin MetadataPath'), 'metadata directory');
  const effectiveCache = await directoryIdentity(configuredPath(settings.configuration.CachePath, defaultPaths.cache, 'Jellyfin CachePath'), 'effective cache directory');
  const roots: InstanceRoots = { data: defaultPaths.programData, config: defaultPaths.configuration, cache: defaultPaths.cache, log: defaultPaths.log };
  const coreRoots = Object.values(roots);
  const covered = (candidate: string) => coreRoots.some(stateRoot => pathsOverlap(stateRoot, candidate));
  if (!covered(effectiveMetadata)) roots['metadata-external'] = effectiveMetadata;
  if (!covered(effectiveCache)) roots['cache-external'] = effectiveCache;
  const rootEntries = Object.entries(roots);
  for (let index = 0; index < rootEntries.length; index++) for (let other = index + 1; other < rootEntries.length; other++) {
    const [leftLabel, left] = rootEntries[index], [rightLabel, right] = rootEntries[other];
    if (pathsOverlap(left, right) || pathsOverlap(right, left)) throw new Error(`Jellyfin state roots overlap: ${leftLabel} and ${rightLabel}`);
  }
  const controlBefore = await controlGeneration(root, roots);
  for (const stateRoot of Object.values(roots)) await assertCaptureTree(stateRoot);
  const fullStateBefore = await stateGeneration(roots);
  const after = await digestCriticalFiles(criticalPaths);
  const databaseAfter = await databaseGeneration(criticalPaths.sqlite);
  if (canonicalJson(before) !== canonicalJson(after)) throw new Error('Jellyfin critical identity changed during state discovery');
  if (canonicalJson(databaseBefore) !== canonicalJson(databaseAfter)) throw new Error('Jellyfin SQLite generation changed during state discovery');
  const fullStateAfter = await stateGeneration(roots);
  if (canonicalJson(fullStateBefore) !== canonicalJson(fullStateAfter)) throw new Error('Jellyfin complete state changed during state discovery');
  const rawServerId = decodeServerIdentity(await readFile(criticalPaths.serverIdentity));
  if (rawServerId !== settings.serverId) throw new Error('Jellyfin server identity changed during state discovery');
  const controlAfter = await controlGeneration(root, roots);
  if (canonicalJson(controlBefore) !== canonicalJson(controlAfter)) throw new Error('MediaManager control generation changed during state discovery');
  const serverId = settings.serverId;
  const state: InstanceState = {
    kind: instanceStateKind,
    instanceRoot: root,
    identity: { algorithm: 'sha256', digest: '', serverId, criticalFiles: before,
      databaseGeneration: databaseBefore, controlGeneration: controlBefore, stateGeneration: fullStateBefore },
    paths: { programData: defaultPaths.programData, configuration: defaultPaths.configuration,
      defaultMetadata: path.resolve(defaultMetadata), metadata: effectiveMetadata, defaultCache: defaultPaths.cache,
      cache: effectiveCache, log: defaultPaths.log, sqlite: criticalPaths.sqlite },
    pathBindings: {
      metadata: pathBinding(roots, effectiveMetadata, metadataConfigured, 'metadata'),
      cache: pathBinding(roots, effectiveCache, cacheConfigured, 'cache'),
    },
    roots,
  };
  state.identity.digest = calculateIdentityDigest(state);
  return state;
}

function assertWriteBarrierShape(input: unknown, state: InstanceState): asserts input is CaptureEvidence {
  const writeBarrier = plainRecord(input, 'write barrier');
  const commonKeys = ['kind', 'identityDigest', 'recordedAt'];
  if ((writeBarrier.kind !== 'stopped-service' && writeBarrier.kind !== 'isolated-offline-copy')
    || writeBarrier.identityDigest !== state.identity.digest) throw new Error('Invalid or unbound write barrier');
  canonicalTimestamp(writeBarrier.recordedAt, 'write barrier recordedAt');
  if (writeBarrier.kind === 'stopped-service') {
    exactKeys(writeBarrier, [...commonKeys, 'ownedProcess'], 'stopped-service write barrier');
    const process = exactKeys(writeBarrier.ownedProcess, ['pid', 'shutdown', 'forced', 'exitCode', 'signalCode', 'stopped'], 'owned stopped process proof');
    const shutdown = exactKeys(process.shutdown, ['kind', 'statusCode'], 'owned process shutdown proof');
    if (!isSafeInteger(process.pid) || process.pid < 1 || shutdown.kind !== 'http' || shutdown.statusCode !== 204
      || process.forced !== false || process.exitCode !== 0 || process.signalCode !== null || process.stopped !== true) {
      throw new Error('Stopped-service barrier requires a clean HTTP 204 shutdown of the owned process');
    }
  } else {
    exactKeys(writeBarrier, [...commonKeys, 'isolatedCopy'], 'isolated-offline-copy write barrier');
    const copy = exactKeys(writeBarrier.isolatedCopy, ['owner', 'source'], 'isolated offline copy proof');
    const owner = exactKeys(copy.owner, ['kind', 'id'], 'isolated offline copy owner');
    const source = exactKeys(copy.source, ['identityDigest', 'serverId'], 'isolated offline copy source identity');
    if (owner.kind !== 'test-fixture' || typeof owner.id !== 'string' || !owner.id.trim()
      || source.identityDigest !== state.identity.digest || source.serverId !== state.identity.serverId) {
      throw new Error('Isolated offline copy barrier requires test ownership and a source identity');
    }
  }
}

/** Validate persisted barrier structure without consulting its source paths. */
export function validateWriteBarrierSnapshot(writeBarrier: unknown, discoveredState: unknown): CaptureEvidence {
  const state = assertDiscoveredState(discoveredState);
  assertWriteBarrierShape(writeBarrier, state);
  return structuredClone(writeBarrier);
}

/** Validate a write barrier and prove its discovered source state is still current. */
export async function validateWriteBarrier(writeBarrier: unknown, discoveredState: unknown): Promise<CaptureEvidence> {
  const state = await assertCurrentDiscoveredState(discoveredState);
  return validateWriteBarrierSnapshot(writeBarrier, state);
}
