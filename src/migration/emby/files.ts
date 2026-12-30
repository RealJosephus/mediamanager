import path from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { Stats } from 'node:fs';
import { setHostFileTimes } from '../../storage/host-file-times.js';
import { failureProperty } from '../../core/operation-failure.js';
import type { ExchangeEndpoint, ExchangeEntry, ExchangeReport, ProviderComparison, ProviderConflictReceipt,
  ProviderEditReceipt, ProviderEndpointReceipt, ProviderReceipts } from './exchange-contracts.js';
import type { ProviderId } from './format.js';
import { readIdentityMap, type IdentityMap } from './identity-map.js';
import type { Handoff } from './handoff.js';
import {
  constants,
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  readFile,
  rm,
  rmdir,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';

export const stateDirectory = '.mediamanager-exchange';
interface ExchangeLineage {
  version: 1;
  owner: ExchangeEndpoint;
  originIdentity: string;
  originHash: string;
  baseHash: string;
  assetHash: string | null;
  handoff?: Handoff;
  embyChapterMarkers: boolean;
}
type BaselineEndpoint = 'source' | 'target';
type InventorySearch = { skipState?: boolean; attributes?: boolean; exclude?: ReadonlySet<string> };
type AssetAttributes = { mode?: number; mtimeUs?: string };
type AssetAttribute = keyof AssetAttributes;
export interface AssetInventory {
  directories: string[];
  members: Record<string, string>;
  attributes?: Record<string, AssetAttributes>;
}
type InventoryWithAttributes = AssetInventory & {
  attributes: Record<string, Required<AssetAttributes>>;
};
type AssetReceipts = Record<BaselineEndpoint, AssetInventory>;
export type ExchangeAssetReceipts = AssetReceipts & {
  libraries: AssetReceipts;
  paths: Record<BaselineEndpoint, Record<string, string>>;
  libraryRoots: Record<BaselineEndpoint, string[]>;
};
export interface ExchangeBaseline {
  aliases: IdentityMap;
  providerState: ProviderReceipts;
  assets: ExchangeAssetReceipts;
}

type AssetTree = Map<string, AssetNode>;
type AssetNode = { attributes?: AssetAttributes } & ({
  kind: 'directory'; children: AssetTree;
} | { kind: 'file'; digest: string });
type IncludeAsset = (name: string) => boolean;

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const isLineage = (value: unknown): value is ExchangeLineage =>
  record(value) && value.version === 1 && (value.owner === 'emby' || value.owner === 'jellyfin')
  && typeof value.originIdentity === 'string' && value.originIdentity.length > 0
  && isDigest(value.originHash) && isDigest(value.baseHash)
  && (value.handoff === undefined || record(value.handoff) &&
    (value.handoff.rows === 'changes' || value.handoff.rows === 'mapped-changes') && value.assetHash === null &&
    isDigest(value.handoff.artwork) && isDigest(value.handoff.catalog) && typeof value.handoff.hasUsers === 'boolean' &&
    (value.owner === 'jellyfin' ? value.handoff.kind === 'emby' :
      value.handoff.kind === 'postgres'))
  && (value.assetHash === null || isDigest(value.assetHash))
  && typeof value.embyChapterMarkers === 'boolean';

async function readLineage(state: string) {
  if (!(await exists(state))) return null;
  await directory(state);
  const manifest: unknown = JSON.parse(await readFile(path.join(state, 'manifest.json'), 'utf8'));
  if (!isLineage(manifest)) throw new Error('Invalid migration lineage');
  const external = path.join(state, 'source-metadata');
  if (manifest.assetHash !== null) await directory(external);
  else if (await exists(external)) throw new Error('Unlisted external metadata in migration lineage');
  return manifest;
}

export async function readEmbyImportManifest(instance: string) {
  const lineage = await readLineage(path.join(instance, stateDirectory));
  return lineage?.owner === 'jellyfin' ? lineage : null;
}
export async function readEmbyExportManifest(instance: string) {
  const lineage = await readLineage(path.join(instance, stateDirectory));
  if (!lineage) return null;
  if (lineage.owner !== 'emby') throw new Error('Invalid Emby export lineage');
  return lineage;
}
export async function exists(file: string) {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (failureProperty(error, 'code') === 'ENOENT') return false;
    throw error;
  }
}
export function inside(parent: string, file: string) {
  const relative = path.relative(parent, file);
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
  );
}
export async function directory(root: string) {
  const resolved = path.resolve(root),
    stat = await lstat(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(await realpath(resolved), resolved) !== '')
    throw new Error('An ordinary directory is required: ' + resolved);
  return resolved;
}
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
export async function fileHash(file: string) {
  const h = createHash('sha256');
  const input: AsyncIterable<Buffer> = createReadStream(file);
  for await (const chunk of input) h.update(chunk);
  return h.digest('hex');
}
async function list(root: string, { skipState = false, exclude }: InventorySearch = {}) {
  const files: string[] = [],
    directories: string[] = [];
  async function walk(relative: string): Promise<void> {
    for (const entry of (await readdir(path.join(root, relative), { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      if (skipState && !relative && entry.name === stateDirectory) continue;
      if (entry.name === '.' || entry.name === '..' || entry.name.includes('\\') || entry.name.includes(':'))
        throw new Error('Non-portable member: ' + entry.name);
      const name = relative ? relative + '/' + entry.name : entry.name;
      if (exclude?.has(name)) continue;
      const info = await lstat(path.join(root, name));
      if (info.isSymbolicLink())
        throw new Error('An explicit physical root is required for linked member: ' + name);
      if (info.isDirectory()) {
        directories.push(name);
        await walk(name);
      } else if (info.isFile()) files.push(name);
      else throw new Error('Unsupported filesystem entry: ' + name);
    }
  }
  await walk('');
  return { files, directories };
}
export function inventory(root: string, options: InventorySearch & { attributes: true }): Promise<InventoryWithAttributes>;
export function inventory(root: string, options?: InventorySearch): Promise<AssetInventory>;
export async function inventory(root: string, options?: InventorySearch): Promise<AssetInventory> {
  const { files, directories } = await list(root, options);
  const members: AssetInventory['members'] = Object.create(null);
  for (const file of files)
    Object.defineProperty(members, file, { value: await fileHash(path.join(root, file)), enumerable: true });
  const result: AssetInventory = { directories, members };
  if (options?.attributes) {
    const attributes: InventoryWithAttributes['attributes'] = Object.create(null);
    result.attributes = attributes;
    for (const name of [...files, ...directories, '']) {
      const stat = await lstat(path.join(root, name), { bigint: true });
      attributes[name] = { mode: Number(stat.mode & 0o7777n), mtimeUs: String(stat.mtimeNs / 1000n) };
    }
  }
  return result;
}
// utimes takes floating-point seconds. Some filesystems truncate the fraction
// to microseconds, so keep a representational round-down from losing a tick on every clone.
function timestampSeconds(micros: string | bigint) {
  const value = Number(micros) / 1e6, whole = Math.floor(value);
  const fraction = Number(BigInt(micros) - BigInt(whole) * 1000000n);
  return (value - whole) * 1e6 < fraction ? (Number(micros) + 0.5) / 1e6 : value;
}
export function setMetadataTimes(target: string, atimeNs: bigint, mtimeUs: string | bigint) {
  if (process.platform === 'win32') return setHostFileTimes(undefined, target, BigInt(mtimeUs) * 1000n, atimeNs);
  return utimes(target, Number(atimeNs) / 1e9, timestampSeconds(mtimeUs));
}
async function restoreAttributes(source: string, target: string, permissionMask = 0o7777n) {
  const stat = await lstat(source, { bigint: true });
  await chmod(target, Number(stat.mode & permissionMask));
  await setMetadataTimes(target, stat.atimeNs, stat.mtimeNs / 1000n);
}
export async function cloneDirectory(source: string, destination: string,
  { skipState = false, metadataRoot, exclude }: InventorySearch & { metadataRoot?: string } = {}) {
  await directory(source);
  if (inside(source, destination) || inside(destination, source))
    throw new Error('Source and destination overlap');
  const before = await inventory(source, { skipState, exclude });
  await mkdir(destination, { recursive: false, mode: 0o700 });
  for (const name of before.directories) await mkdir(path.join(destination, name), { mode: 0o700 });
  for (const [name, sha] of Object.entries(before.members)) {
    const from = path.join(source, name),
      to = path.join(destination, name);
    // Independent files even on a shared volume. Prefer filesystem copy-on-write
    // for large artwork trees. Never alias the source with a hard link.
    await copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    if ((await fileHash(to)) !== sha) throw new Error('Source changed while copying ' + name);
    await restoreAttributes(from, to, metadataRoot && inside(metadataRoot, from) ? 0o7777n : 0o777n);
  }
  const after = await inventory(source, { skipState, exclude });
  if (JSON.stringify(after) !== JSON.stringify(before))
    throw new Error('Source generation changed during migration');
  // Creating children changes their parent's mtime. Restore permissions and
  // times from the leaves up, after all destination entries exist.
  for (const name of ['', ...before.directories].reverse()) {
    await restoreAttributes(path.join(source, name), path.join(destination, name));
  }
  return before;
}
export async function writeJson(file: string, value: unknown) {
  await writeFile(file, JSON.stringify(value) + '\n', { mode: 0o600 });
}
// The manifest authenticates base.json, which in turn binds the order and
// content of each endpoint's chunks. Only the private publication stage writes them.
export async function writeRowChunks(state: string, endpoint: BaselineEndpoint, rows: Iterable<ExchangeEntry>) {
  const hashes: string[] = [], records: string[] = [];
  let bytes = 0;
  async function flush() {
    const chunk = Buffer.from('[' + records.join(',') + ']\n');
    await writeFile(path.join(state, endpoint + '-' + hashes.length + '.json'), chunk, { mode: 0o600, flag: 'wx' });
    hashes.push(hash(chunk));
    bytes = 0;
    records.length = 0;
  }
  for (const row of rows) {
    const record = JSON.stringify(row);
    records.push(record);
    bytes += Buffer.byteLength(record) + 1;
    if (bytes >= 2 * 1024 * 1024) await flush();
  }
  if (records.length) await flush();
  return hashes;
}

const optionalRows = (value: unknown, matches: (entry: unknown) => boolean) =>
  value == null || Array.isArray(value) && value.every(matches);
export function validateEntries(value: unknown): asserts value is ExchangeEntry[] {
  if (!Array.isArray(value)) throw new Error('Invalid migration field baseline');
  const entries: readonly unknown[] = value;
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new Error('Invalid migration field baseline entry');
    const [key, row]: readonly unknown[] = entry;
    if (typeof key !== 'string' || !record(row)
      || !optionalRows(row.Chapters, chapter => record(chapter) && (chapter.ChapterIndex === null || typeof chapter.ChapterIndex === 'number'))
      || !optionalRows(row.Providers, provider => Array.isArray(provider) && provider.length === 2
        && typeof provider[0] === 'string' && (provider[1] === null || typeof provider[1] === 'string'))
      || !optionalRows(row.Streams, stream => record(stream) && (stream.StreamIndex === null || typeof stream.StreamIndex === 'number')
        && (stream.StreamType === null || typeof stream.StreamType === 'number'))) {
      throw new Error('Invalid migration field baseline entry');
    }
  }
}

function chunkDigests(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(isDigest)) throw new Error('Invalid migration row chunk manifest');
  return value;
}

async function* readRowChunks(state: string, endpoint: BaselineEndpoint, checksums: readonly string[]): AsyncGenerator<ExchangeEntry> {
  for (const [index, expected] of checksums.entries()) {
    const chunk = await readFile(path.join(state, endpoint + '-' + index + '.json'));
    if (hash(chunk) !== expected) throw new Error('Migration field baseline has changed');
    const entries: unknown = JSON.parse(chunk.toString('utf8'));
    validateEntries(entries);
    yield* entries;
  }
}

function providerIds(value: unknown): value is ProviderId[] {
  return Array.isArray(value) && value.every(pair => Array.isArray(pair) && pair.length === 2
    && typeof pair[0] === 'string' && (pair[1] === null || typeof pair[1] === 'string'));
}
function providerEndpoint(value: unknown): value is ProviderEndpointReceipt {
  return record(value) && typeof value.instanceId === 'string' && typeof value.itemId === 'string'
    && providerIds(value.values) && providerIds(value.previous);
}
function providerComparison(value: unknown): value is ProviderComparison {
  return record(value) && providerEndpoint(value.source) && providerEndpoint(value.target);
}
function providerEdit(value: unknown): value is ProviderEditReceipt {
  return record(value) && typeof value.id === 'string' && typeof value.provider === 'string';
}
function providerConflict(value: unknown): value is ProviderConflictReceipt {
  return record(value) && providerEdit(value) && providerComparison(value) && providerComparison(value.firstSeen);
}

function baselineRecord(value: unknown): Record<string, unknown> {
  if (!record(value)) throw new Error('Invalid migration field baseline');
  return value;
}
function baselinePaths(value: unknown): Record<string, string> {
  const paths = baselineRecord(value);
  return Object.fromEntries(Object.entries(paths).map(([identity, filename]) => {
    if (typeof filename !== 'string') throw new Error('Invalid migration asset path receipt');
    return [identity, filename];
  }));
}
function baselineLibraryRoots(value: unknown): string[] {
  const isPath = (path: unknown): path is string => typeof path === 'string';
  if (!Array.isArray(value) || !value.every(isPath)) throw new Error('Invalid migration library root receipt');
  return value;
}
function baselinePair<T>(value: unknown, decode: (value: unknown) => T): Record<BaselineEndpoint, T> {
  const pair = baselineRecord(value);
  return { source: decode(pair.source), target: decode(pair.target) };
}
function readBaseline(base: Record<string, unknown>): ExchangeBaseline {
  const assets = baselineRecord(base.assets), aliases = baselineRecord(base.aliases), providerState = baselineRecord(base.providerState);
  if (!Array.isArray(providerState.conflicts) || !providerState.conflicts.every(providerConflict)
    || !Array.isArray(providerState.targetEdits) || !providerState.targetEdits.every(providerEdit)) {
    throw new Error('Invalid migration field baseline');
  }
  const inventory = (value: unknown) => assetInventory(baselineRecord(value));
  return {
    aliases: readIdentityMap(aliases),
    providerState: { conflicts: providerState.conflicts, targetEdits: providerState.targetEdits },
    assets: { ...baselinePair(assets, inventory), libraries: baselinePair(assets.libraries, inventory),
      paths: baselinePair(assets.paths, baselinePaths), libraryRoots: baselinePair(assets.libraryRoots, baselineLibraryRoots) },
  };
}
export async function openExchangeState(root: string, kind: ExchangeEndpoint, retained?: { root: string; fingerprint: string }) {
  const state = path.join(root, stateDirectory);
  const meta = await readLineage(state);
  if (!meta) return null;
  if (meta.owner !== kind) throw new Error('Invalid migration lineage');
  const referenced = meta.handoff && meta.handoff.kind !== 'postgres';
  if (referenced && (!retained || retained.fingerprint !== meta.originHash || await exists(path.join(state, 'origin'))))
    throw new Error('Supply the unchanged, stopped original installation as the handoff template.');
  const origin = referenced ? retained!.root : path.join(state, 'origin');
  await directory(origin);
  if (!referenced && hash(JSON.stringify(await inventory(origin))) !== meta.originHash)
    throw new Error('Migration origin files have changed');
  const external = meta.assetHash ? path.join(state, 'source-metadata') : null;
  if (external && hash(JSON.stringify(await inventory(external))) !== meta.assetHash)
    throw new Error('Captured external metadata has changed');
  const info = { origin, external, originIdentity: meta.originIdentity, handoff: meta.handoff };
  const file = path.join(state, 'base.json');
  const anchor = await readFile(file);
  if (hash(anchor) !== meta.baseHash) throw new Error('Migration field baseline has changed');
  const base: unknown = JSON.parse(anchor.toString('utf8'));
  if (!record(base)) throw new Error('Invalid migration field baseline');
  if (JSON.stringify(base.handoff) !== JSON.stringify(meta.handoff))
    throw new Error('The handoff does not match the sealed baseline');
  const fields = readBaseline(base);
  const endpoints = baselinePair(base, chunkDigests);
  return { ...info, base: fields, rows: (endpoint: BaselineEndpoint) => readRowChunks(state, endpoint, endpoints[endpoint]) };
}

export async function verifyState(root: string, kind: ExchangeEndpoint) {
  const state = await openExchangeState(root, kind);
  if (!state) return null;
  if (state.handoff) throw new Error('Verify the handoff against the stopped original catalog during exchange.');
  const { base, rows, ...lineage } = state;
  const source = await Array.fromAsync(rows('source'));
  const target = await Array.fromAsync(rows('target'));
  return { ...lineage, base: { ...base, source, target } };
}
export async function sealState(
  root: string,
  owner: ExchangeEndpoint,
  source: string,
  originIdentity: string,
  rowChunks: Record<BaselineEndpoint, string[]>,
  assets: ExchangeAssetReceipts,
  aliases: IdentityMap,
  inputAssets: { directory: string; extra: boolean },
  importedMarkerReader: boolean | undefined,
  providerState: ProviderReceipts,
  handoff?: Handoff,
) {
  const state = path.join(root, stateDirectory);
  // Both sources here are disposable verified copies in the same private
  // publication. Rename them into the receipt instead of duplicating a
  // potentially huge Emby library, database and artwork a second time.
  const build = await directory(path.dirname(root));
  if (root !== path.join(build, 'target') || path.basename(build) !== 'build'
    || !/^\.mm-exchange-[0-9a-f]{32}$/u.test(path.basename(path.dirname(build))))
    throw new Error('Expected a private exchange build');
  await directory(state);
  async function retain(input: string, name: string, output: string) {
    const destination = path.join(state, output);
    if (input !== path.join(build, name) || await directory(input) !== input || await exists(destination))
      throw new Error('Refusing to move data outside the private exchange');
    const before = await inventory(input);
    await rename(input, destination);
    const after = await inventory(destination);
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('The retained exchange generation changed');
    return after;
  }
  const originHash = handoff && handoff.kind !== 'postgres'
    ? handoff.catalog : hash(JSON.stringify(await retain(source, 'source', 'origin')));
  const external = inputAssets.extra && inputAssets.directory;
  const assetHash = external
    ? hash(JSON.stringify(await retain(external, 'input-metadata', 'source-metadata')))
    : null;
  const base = { ...rowChunks, assets, aliases, providerState, handoff };
  await writeJson(path.join(state, 'base.json'), base);
  await writeJson(path.join(state, 'manifest.json'), {
    version: 1,
    owner,
    originIdentity,
    embyChapterMarkers: importedMarkerReader === true,
    originHash,
    handoff,
    assetHash,
    baseHash: await fileHash(path.join(state, 'base.json')),
  });
}
function assertFileDigests(value: unknown): asserts value is AssetInventory['members'] {
  if (!record(value) || !Object.values(value).every(isDigest)) {
    throw new Error('Invalid migration file inventory');
  }
}
function assertAssetInventory(value: Record<string, unknown>): asserts value is Record<string, unknown> & AssetInventory {
  if (!Array.isArray(value.directories) || !value.directories.every((name: unknown) => typeof name === 'string')) {
    throw new Error('Invalid migration directory inventory');
  }
  assertFileDigests(value.members);
  if (value.attributes !== undefined && (!record(value.attributes) || Object.values(value.attributes).some(attributes =>
    !record(attributes)
      || attributes.mode !== undefined && typeof attributes.mode !== 'number'
      || attributes.mtimeUs !== undefined && typeof attributes.mtimeUs !== 'string'
  ))) throw new Error('Invalid migration asset attributes');
}
export function assetInventory(saved?: unknown): AssetInventory {
  if (saved === undefined || saved === null) return { members: {}, directories: [] };
  if (!record(saved)) throw new Error('Invalid migration directory inventory');
  assertAssetInventory(saved);
  return saved;
}

function assetTree(snapshot: AssetInventory): AssetTree {
  const root: AssetTree = new Map(), directories = new Map<string, AssetTree>([['.', root]]);
  const parentOf = (name: string) => {
    const parent = directories.get(path.posix.dirname(name));
    if (!parent) throw new Error('Missing migration asset parent: ' + name);
    return parent;
  };
  for (const name of snapshot.directories) {
    const children: AssetTree = new Map();
    parentOf(name).set(path.posix.basename(name), { kind: 'directory', children, attributes: snapshot.attributes?.[name] });
    directories.set(name, children);
  }
  for (const [name, digest] of Object.entries(snapshot.members)) {
    parentOf(name).set(path.posix.basename(name), { kind: 'file', digest, attributes: snapshot.attributes?.[name] });
  }
  return root;
}

function changedAttributes(current: AssetNode | undefined, baseline: AssetNode | undefined) {
  return baseline?.attributes && Object.entries(baseline.attributes).some(([field, value]) =>
    value !== undefined && failureProperty(current?.attributes, field) !== value);
}

function sameAsset(left: AssetNode | undefined, right: AssetNode | undefined, compareAttributes = false): boolean {
  if (left === right) return true;
  if (!left || !right || left.kind !== right.kind) return false;
  if (compareAttributes && changedAttributes(left, right)) return false;
  if (left.kind === 'file') return right.kind === 'file' && left.digest === right.digest;
  if (right.kind !== 'directory') return false;
  return left.children.size === right.children.size && [...left.children]
    .every(([name, asset]) => sameAsset(asset, right.children.get(name), compareAttributes));
}

function sourceOwnsTree(current: AssetNode, previousInput: AssetNode | undefined, name: string, include: IncludeAsset): boolean {
  if (!previousInput || current.kind !== previousInput.kind || !include(name)) return false;
  if (current.kind === 'file') return true;
  if (previousInput.kind !== 'directory') return false;
  return [...current.children].every(([child, asset]) =>
    sourceOwnsTree(asset, previousInput.children.get(child), `${name}/${child}`, include));
}

// A held file, directory, or absent name retains its last acknowledged state.
// A child in conflict can still need its old ancestors after a directory deletion.
function assetReceipt(observed: AssetInventory, previous: AssetInventory, held: ReadonlySet<string>, include: IncludeAsset): AssetInventory {
  if (!held.size) return observed;
  const directories = new Set<string>(), members: AssetInventory['members'] = Object.create(null);
  const attributes: NonNullable<AssetInventory['attributes']> = Object.create(null);
  const isHeld = (name: string) => {
    let included = true;
    for (let part = name; part !== '.'; part = path.posix.dirname(part)) {
      included &&= include(part);
      // Native-only files such as options.xml still document the actual library
      // directory. A retained file at an ancestor cannot also contain children.
      if (held.has(part)) return included || Object.hasOwn(previous.members, part);
    }
    return false;
  };
  for (const [inventory, useHeld] of [[observed, false], [previous, true]] as const) {
    for (const name of inventory.directories) if (isHeld(name) === useHeld) directories.add(name);
    for (const [name, digest] of Object.entries(inventory.members)) if (isHeld(name) === useHeld) members[name] = digest;
    for (const [name, value] of Object.entries(inventory.attributes ?? {})) if (isHeld(name) === useHeld) attributes[name] = value;
  }
  for (const name of [...directories, ...Object.keys(members)]) {
    for (let dir = path.posix.dirname(name); dir !== '.' && !directories.has(dir); dir = path.posix.dirname(dir)) directories.add(dir);
  }
  return { directories: [...directories].sort(), members, ...(observed.attributes || previous.attributes ? { attributes } : {}) };
}

function attributeFields(name: string, held: ReadonlySet<string>, include: IncludeAsset, existingFile: boolean): AssetAttribute[] {
  for (let part = name; part !== '.'; part = path.posix.dirname(part)) {
    if (part && !include(part)) return [];
    // A content edit owns its timestamp. Access permissions can still merge independently.
    if (held.has(part)) return part === name && existingFile ? ['mode'] : [];
  }
  return ['mode', 'mtimeUs'];
}

function rememberAttribute<K extends AssetAttribute>(attributes: AssetAttributes, key: K, value: AssetAttributes[K]) {
  attributes[key] = value;
}
async function reconcileMetadataAttributes(to: string, { source, target, published, baseSource, baseTarget, held, include, report }: {
  source: AssetInventory; target: AssetInventory; published: AssetInventory; baseSource: AssetInventory; baseTarget: AssetInventory;
  held: ReadonlySet<string>; include: IncludeAsset; report: ExchangeReport;
}, receipts: AssetReceipts) {
  const known = new Set([...baseSource.directories, ...Object.keys(baseSource.members)]);
  if (known.size || baseSource.attributes) known.add('');
  const sourceAttributes = receipts.source.attributes, targetAttributes = receipts.target.attributes;
  if (!sourceAttributes || !targetAttributes) return;
  // Apply directory times last. A child copy, rename or deletion changes its parent.
  for (const name of [...Object.keys(source.members), ...source.directories.toReversed(), '']) {
    const input = source.attributes?.[name], output = published.attributes?.[name];
    if (!input || !output || Object.hasOwn(source.members, name) !== Object.hasOwn(published.members, name)) continue;
    const existingFile = [source, target, baseSource, baseTarget].every(tree => Object.hasOwn(tree.members, name));
    const fields = attributeFields(name, held, include, existingFile);
    if (!fields.length) continue;
    const before = Object.hasOwn(source.members, name) === Object.hasOwn(target.members, name) && target.attributes?.[name];
    const oldInput = baseSource.attributes?.[name], oldTarget = baseTarget.attributes?.[name];
    const desired = { ...output };
    const sourceReceipt = { ...sourceAttributes[name] }, targetReceipt = { ...targetAttributes[name] };
    for (const field of fields) {
      rememberAttribute(desired, field, input[field]);
      rememberAttribute(sourceReceipt, field, input[field]);
      rememberAttribute(targetReceipt, field, input[field]);
      if (!before || input[field] === before[field]) continue;
      const a = oldInput?.[field], b = oldTarget?.[field];
      if (a !== undefined && input[field] !== a && before[field] === b) continue;
      // If both endpoints independently wrote the same file, each write has its own time.
      const sameNewBytes = field === 'mtimeUs' && Object.hasOwn(source.members, name) && source.members[name] === target.members[name]
        && source.members[name] !== baseSource.members[name] && target.members[name] !== baseTarget.members[name];
      rememberAttribute(desired, field, before[field]);
      rememberAttribute(targetReceipt, field, before[field]);
      if (sameNewBytes || before[field] === b) continue;
      if (a === undefined && !known.has(name)) continue; // First observation of an existing template member.
      if (input[field] !== a) report('conflict', 'asset', name || '.', field, 'asset attributes differ on both endpoints or lack a shared baseline');
      // Keep target-only edits pending for the reverse trip, and conflicts pending until resolved.
      rememberAttribute(sourceReceipt, field, a);
      rememberAttribute(targetReceipt, field, b);
    }
    const destination = path.join(to, name);
    if (output.mode !== desired.mode && desired.mode !== undefined) await chmod(destination, desired.mode);
    if (output.mtimeUs !== desired.mtimeUs && desired.mtimeUs !== undefined) {
      const stat = await lstat(destination, { bigint: true });
      await setMetadataTimes(destination, stat.atimeNs, desired.mtimeUs);
      // A coarse destination can store a different time. Acknowledge what it
      // published while retaining the old baseline for a pending conflict.
      if (targetReceipt.mtimeUs === desired.mtimeUs) {
        targetReceipt.mtimeUs = String((await lstat(destination, { bigint: true })).mtimeNs / 1000n);
      }
    }
    sourceAttributes[name] = sourceReceipt;
    targetAttributes[name] = targetReceipt;
  }
}

export async function makeWritableTree(target: string) {
  let info: Stats;
  try { info = await lstat(target); } catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return; throw error; }
  if (info.isSymbolicLink()) throw new Error('Refusing to modify permissions on symbolic link: ' + target);
  if (info.isDirectory()) {
    await chmod(target, (info.mode & 0o7777) | 0o700);
    for (const entry of await readdir(target)) await makeWritableTree(path.join(target, entry));
  } else if (info.isFile()) {
    await chmod(target, (info.mode & 0o7777) | 0o600);
  }
}

async function ensureParentWritable(directoryPath: string) {
  let info: Stats;
  try { info = await lstat(directoryPath); } catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return; throw error; }
  if (info.isDirectory() && !info.isSymbolicLink() && (info.mode & 0o700) !== 0o700) {
    await chmod(directoryPath, (info.mode & 0o7777) | 0o700);
  }
}

export async function mergeAssets(from: string, to: string, oldA: unknown, oldB: unknown, report: ExchangeReport,
  { include = () => true, attributes = false }: { include?: IncludeAsset; attributes?: boolean } = {}): Promise<AssetReceipts> {
  const read = async (root: string) => (await exists(root)) ? inventory(root, { attributes }) : assetInventory();
  const source = await read(from), target = await read(to);
  const baseSource = assetInventory(oldA), baseTarget = assetInventory(oldB), held = new Set<string>();
  const empty: AssetTree = new Map();
  async function merge(input: AssetTree, current: AssetTree, previousInput: AssetTree, previousTarget: AssetTree, parent = ''): Promise<void> {
    for (const child of new Set([...previousInput.keys(), ...input.keys(), ...current.keys(), ...previousTarget.keys()])) {
      const name = parent ? `${parent}/${child}` : child;
      if (!include(name)) continue;
      const a = input.get(child), b = current.get(child);
      const oldSource = previousInput.get(child), oldTarget = previousTarget.get(child);
      const destination = path.join(to, name);
      if (!a && b?.kind === 'directory' && changedAttributes(b, oldTarget)) {
        held.add(name);
        report('conflict', 'asset', name, 'deletion', 'target directory attributes changed');
        continue;
      }
      if (b?.kind === 'directory' && (a?.kind === 'directory' || !a && oldSource?.kind === 'directory')) {
        await merge(a?.children ?? empty, b.children, oldSource?.kind === 'directory' ? oldSource.children : empty,
          oldTarget?.kind === 'directory' ? oldTarget.children : empty, name);
        if (!a && oldTarget?.kind === 'directory') {
          await ensureParentWritable(path.dirname(destination));
          try { await rmdir(destination); }
          catch (error) {
            const code = failureProperty(error, 'code');
            if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
          }
        }
        continue;
      }
      if (sameAsset(a, b)) continue;
      const changingKind = a?.kind !== b?.kind;
      if (sameAsset(a, oldSource, changingKind)) {
        if (oldB && !sameAsset(b, oldTarget)) held.add(name);
        continue;
      }
      if (!sameAsset(b, oldTarget, changingKind) || b?.kind === 'directory' && !sourceOwnsTree(b, oldSource, name, include)) {
        held.add(name);
        report('conflict', 'asset', name, a && b && a.kind !== b.kind ? 'kind' : 'bytes', 'target asset changed or contains independent members');
        continue;
      }
      if (b && a?.kind !== b.kind) {
        await ensureParentWritable(path.dirname(destination));
        await makeWritableTree(destination);
        if (b.kind === 'directory') await rm(destination, { recursive: true });
        else await unlink(destination);
      }
      if (!a) continue;
      if (a.kind === 'directory') {
        await ensureParentWritable(path.dirname(destination));
        await mkdir(destination, { recursive: true, mode: 0o700 });
        await merge(a.children, empty, empty, empty, name);
        await restoreAttributes(path.join(from, name), destination);
      } else {
        await ensureParentWritable(path.dirname(destination));
        await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        if (b?.kind === 'file') await makeWritableTree(destination);
        const filename = path.join(from, name);
        await copyFile(filename, destination, constants.COPYFILE_FICLONE);
        const stat = await lstat(filename);
        await utimes(destination, stat.atime, stat.mtime);
        if ((await fileHash(destination)) !== a.digest) throw new Error('Asset changed during migration: ' + name);
      }
    }
  }
  if (attributes && source.attributes && !target.attributes) await mkdir(to, { recursive: true, mode: 0o700 });
  await merge(assetTree(source), assetTree(target), assetTree(baseSource), assetTree(baseTarget));
  const published = await read(to);
  const receipts = { source: assetReceipt(source, baseSource, held, include), target: assetReceipt(published, baseTarget, held, include) };
  if (attributes) await reconcileMetadataAttributes(to, { source, target, published, baseSource, baseTarget, held, include, report }, receipts);
  return receipts;
}
