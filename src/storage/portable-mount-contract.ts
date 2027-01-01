import path from 'node:path';
import { ordinalIgnoreCaseKey } from './ordinal-comparer.js';
import { isWithin, normalizePath } from './paths.js';
import type { IdentityPathStyle } from './uri.js';

export const portableMountContractStateKey = 'portableVfsMountContract';

export type PortablePathStyle = 'windows' | 'posix';
export type PortableMount = Readonly<{
  mountId: string;
  identityRoot: string;
  accessRoot: string;
  pathStyle: PortablePathStyle;
  caseSensitive: boolean;
  returnPolicy: 'required' | 'optional';
}>;
export interface PortableMountContract {
  readonly mounts: readonly PortableMount[];
}

interface PortableMountStateReader {
  dialect: string;
  getState(key: string): unknown;
}

interface PortableMountStateWriter extends PortableMountStateReader {
  setState(key: string, value: string, options: { ifAbsent: true }): unknown;
}

interface StoragePathConfiguration {
  prefixes: readonly {
    identityRoot: string;
    accessRoot: string;
    style?: IdentityPathStyle | null;
    caseSensitive?: boolean | null;
    purpose?: string | null;
  }[];
  mounts: readonly ({ path?: unknown } | null | undefined)[];
  bindings?: readonly ({ accessPath?: unknown } | null | undefined)[];
}

interface PortablePathOptions {
  label?: string;
  protocolPolicy?: 'http' | 'media' | 'none';
  allowInternalPath?: boolean;
  requireMount?: boolean;
}

type ProjectionContracts =
  | { source: null; target: null; retargeted: false }
  | { source: PortableMountContract; target: PortableMountContract; retargeted: boolean };

const mountIdPattern = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/u;
// A scheme token followed immediately by URI data (or an empty opaque value)
// is protocol-shaped.  Requiring the first post-colon character to be
// non-whitespace avoids mistaking legacy diagnostic text such as
// "ImagePath: ..." for a URI while still rejecting custom:opaque identities.
const protocolPattern = /^[A-Za-z][A-Za-z0-9+.-]*:(?=$|\S)/u;
const opaqueStorageProtocolPattern = /^(?:alist|dav|rclone|s3|webdav):/iu;
const windowsDrivePattern = /^[A-Za-z]:[\\/]/u;
const windowsUncPattern = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+(?:[\\/]|$)/u;
// File URLs use the filesystem mount rules.
const permittedNativeMediaProtocols = new Set([
  'ftp:',
  'http:',
  'https:',
  'rtmp:',
  'rtp:',
  'rtsp:',
  'udp:',
]);
const permittedHttpProtocols = new Set(['http:', 'https:']);
const nativeProtocolPolicies = new Map<string, ReadonlySet<string>>([
  ['http', permittedHttpProtocols],
  ['media', permittedNativeMediaProtocols],
  ['none', new Set()],
]);

function exactKeys<Key extends string>(value: unknown, expected: readonly Key[], label: string): asserts value is Record<Key, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== [...expected].sort().join(',')) {
    throw new TypeError(`${label} must contain exactly ${expected.join(', ')}`);
  }
}

function hasRelativeSegment(value: string) {
  return value.split(/[\\/]/u).some(segment => segment === '.' || segment === '..');
}

export function canonicalIdentityRoot(value: unknown, style: PortablePathStyle): string {
  if (typeof value !== 'string' || !value || value.includes('\0') || protocolPattern.test(value) && !windowsDrivePattern.test(value)) {
    throw new TypeError('A portable mount identityRoot must be an absolute filesystem path, not a URL');
  }
  if (hasRelativeSegment(value)) throw new TypeError('A portable mount identityRoot cannot contain relative segments');
  if (style === 'windows') {
    if (!windowsDrivePattern.test(value) && !windowsUncPattern.test(value)) {
      throw new TypeError('A Windows portable mount identityRoot requires a drive or UNC share');
    }
    const normalized = path.win32.normalize(value.replaceAll('/', '\\'));
    if (windowsUncPattern.test(normalized)) {
      const [, server, share] = /^(?:\\\\)([^\\]+)\\([^\\]+)(?:\\|$)/u.exec(normalized) ?? [];
      if (!server || !share) throw new TypeError('A Windows portable mount identityRoot requires a complete UNC share');
      if (server.includes('@')) throw new TypeError('A Windows portable mount UNC server cannot contain user information');
      safeTargetSegments([server, share], 'windows');
    }
    const parsed = path.win32.parse(normalized);
    const segments = normalized.slice(parsed.root.length).split('\\').filter(Boolean);
    safeTargetSegments(segments, 'windows');
    return normalized.length > parsed.root.length ? normalized.replace(/[\\]+$/u, '') : parsed.root;
  }
  if (!value.startsWith('/') || value.includes('\\')) {
    throw new TypeError('A POSIX portable mount identityRoot must be absolute and use forward slashes');
  }
  const normalized = path.posix.normalize(value);
  return normalized.length > 1 ? normalized.replace(/\/+$/u, '') : '/';
}

function canonicalMount(value: unknown, label = 'portable mount'): PortableMount {
  exactKeys(value, ['mountId', 'identityRoot', 'accessRoot', 'pathStyle', 'caseSensitive', 'returnPolicy'], label);
  if (typeof value.mountId !== 'string' || !mountIdPattern.test(value.mountId)) {
    throw new TypeError(`${label} mountId must be a stable lowercase identifier`);
  }
  if (value.pathStyle !== 'windows' && value.pathStyle !== 'posix') throw new TypeError(`${label} pathStyle must be windows or posix`);
  if (typeof value.caseSensitive !== 'boolean') throw new TypeError(`${label} caseSensitive must be a boolean`);
  if (value.returnPolicy !== 'required' && value.returnPolicy !== 'optional') throw new TypeError(`${label} returnPolicy must be required or optional`);
  const accessRoot = normalizePath(value.accessRoot);
  // A root namespace would also match internal POSIX paths. Portable
  // mappings use named namespaces. Runtime mounts may still use '/'.
  if (accessRoot === '/') throw new TypeError(`${label} accessRoot must use a named VFS namespace`);
  return Object.freeze({
    mountId: value.mountId,
    identityRoot: canonicalIdentityRoot(value.identityRoot, value.pathStyle),
    accessRoot,
    pathStyle: value.pathStyle,
    caseSensitive: value.caseSensitive,
    returnPolicy: value.returnPolicy,
  });
}

type MountIdentity = Pick<PortableMount, 'identityRoot' | 'caseSensitive' | 'pathStyle'>;

function identityKey(value: string, mount: MountIdentity) {
  const normalized = mount.pathStyle === 'windows'
    ? path.win32.normalize(value.replaceAll('/', '\\'))
    : path.posix.normalize(value);
  return mount.caseSensitive ? normalized : ordinalIgnoreCaseKey(normalized);
}

function identityWithin(value: string, mount: MountIdentity) {
  const windows = mount.pathStyle === 'windows';
  if (windows ? !windowsDrivePattern.test(value) && !windowsUncPattern.test(value) : !value.startsWith('/') || value.includes('\\')) return false;
  if (hasRelativeSegment(value)) throw new Error('A Jellyfin media path contains relative segments');
  const normalized = windows ? path.win32.normalize(value.replaceAll('/', '\\')) : path.posix.normalize(value);
  const root = identityKey(mount.identityRoot, mount);
  const candidate = identityKey(normalized, mount);
  const separator = windows ? '\\' : '/';
  return candidate === root || candidate.startsWith(root.endsWith(separator) ? root : root + separator);
}

function validateContractRelationships(mounts: readonly PortableMount[]) {
  const ids = new Set<string>();
  for (const mount of mounts) {
    if (ids.has(mount.mountId)) throw new TypeError(`Duplicate portable mountId ${mount.mountId}`);
    ids.add(mount.mountId);
  }
  for (let leftIndex = 0; leftIndex < mounts.length; leftIndex++) {
    for (let rightIndex = leftIndex + 1; rightIndex < mounts.length; rightIndex++) {
      const left = mounts[leftIndex], right = mounts[rightIndex];
      if (isWithin(left.accessRoot, right.accessRoot) || isWithin(right.accessRoot, left.accessRoot)) {
        throw new TypeError(`Portable mount access roots overlap: ${left.mountId}, ${right.mountId}`);
      }
      const sameIdentityRoot = left.caseSensitive && right.caseSensitive
        ? left.identityRoot === right.identityRoot
        : ordinalIgnoreCaseKey(left.identityRoot) === ordinalIgnoreCaseKey(right.identityRoot);
      if (left.pathStyle === right.pathStyle && sameIdentityRoot) {
        throw new TypeError(`Portable mount identity roots are ambiguous: ${left.mountId}, ${right.mountId}`);
      }
    }
  }
}

/**
 * Canonical portable state deliberately contains no adapter type, backend URL,
 * credential reference, secret, or protocol-specific root.
 */
export function canonicalPortableMountContract(value: unknown): PortableMountContract {
  exactKeys(value, ['mounts'], 'portable VFS mount contract');
  if (!Array.isArray(value.mounts)) throw new TypeError('Portable VFS mount contract mounts must be an array');
  const input: readonly unknown[] = value.mounts;
  const mounts = input.map((mount, index) => canonicalMount(mount, `portable mount ${index}`))
    .sort((left, right) => left.mountId.localeCompare(right.mountId, 'en'));
  validateContractRelationships(mounts);
  return Object.freeze({ mounts: Object.freeze(mounts) });
}

export function serializePortableMountContract(value: unknown): string {
  return JSON.stringify(canonicalPortableMountContract(value));
}

export function parsePortableMountContract(value: unknown): PortableMountContract {
  if (typeof value !== 'string') throw new TypeError('Stored portable VFS mount contract must be JSON text');
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch (error) { throw new TypeError('Stored portable VFS mount contract is not valid JSON', { cause: error }); }
  return canonicalPortableMountContract(parsed);
}

export async function readPortableMountContract(database: PortableMountStateReader): Promise<PortableMountContract | null> {
  if (database?.dialect !== 'postgres' || typeof database.getState !== 'function') {
    throw new TypeError('Portable VFS mount contracts are persisted in PostgreSQL control state');
  }
  const value = await database.getState(portableMountContractStateKey);
  return value === undefined ? null : parsePortableMountContract(value);
}

export async function writePortableMountContract(database: PortableMountStateWriter, value: unknown): Promise<PortableMountContract> {
  const serialized = serializePortableMountContract(value);
  const current = await readPortableMountContract(database);
  if (current && serializePortableMountContract(current) !== serialized) {
    throw new Error('Stored portable VFS mount contract differs');
  }
  if (!current) await database.setState(portableMountContractStateKey, serialized, { ifAbsent: true });
  const actual = await database.getState(portableMountContractStateKey);
  if (actual !== serialized) throw new Error('Stored portable VFS mount contract differs');
  return parsePortableMountContract(actual);
}

export function assertPortableMountRetarget(sourceValue: unknown, targetValue: unknown): PortableMountContract {
  const source = canonicalPortableMountContract(sourceValue);
  const target = canonicalPortableMountContract(targetValue);
  if (source.mounts.length !== target.mounts.length) throw new TypeError('Target portable mount contract must preserve every mountId');
  const targetById = new Map(target.mounts.map(mount => [mount.mountId, mount]));
  for (const mount of source.mounts) {
    const replacement = targetById.get(mount.mountId);
    if (!replacement || replacement.accessRoot !== mount.accessRoot || replacement.returnPolicy !== mount.returnPolicy) {
      throw new TypeError(`Target portable mount ${mount.mountId} must preserve mountId, accessRoot and returnPolicy`);
    }
  }
  return target;
}

function configuredContract(prefixes: StoragePathConfiguration['prefixes']) {
  return canonicalPortableMountContract({
    mounts: prefixes.filter(prefix => prefix.style !== 'uri' && prefix.purpose !== 'application' && prefix.purpose !== 'metadata').map((prefix, index) => ({
      mountId: `configured-${index}`,
      identityRoot: prefix.identityRoot,
      accessRoot: prefix.accessRoot,
      pathStyle: prefix.style ?? 'posix',
      caseSensitive: prefix.caseSensitive ?? true,
      returnPolicy: 'required',
    })),
  });
}

function sameRuntimeMapping(left: PortableMount, right: PortableMount) {
  if (left.accessRoot !== right.accessRoot || left.pathStyle !== right.pathStyle
    || left.caseSensitive !== right.caseSensitive) return false;
  return left.caseSensitive
    ? left.identityRoot === right.identityRoot
    : ordinalIgnoreCaseKey(left.identityRoot) === ordinalIgnoreCaseKey(right.identityRoot);
}

/** Verify that runtime-only adapter configuration resolves exactly the path
 * namespaces persisted in PostgreSQL. Adapter URLs and credentials deliberately
 * remain outside the portable contract. */
export function assertPortableMountStorageConfiguration(
  contractValue: unknown, { prefixes, mounts, bindings = [] }: StoragePathConfiguration
): PortableMountContract {
  const contract = canonicalPortableMountContract(contractValue);
  if (!Array.isArray(prefixes) || !Array.isArray(mounts) || !Array.isArray(bindings)) {
    throw new TypeError('Storage path configuration requires prefixes, mounts and bindings arrays');
  }
  const configured = configuredContract(prefixes);
  // An empty transfer contract means no paths were remapped. Its local
  // roots remain editable. Validate backing mounts and item bindings against
  // the current roots without turning them into imported identities.
  const roots = contract.mounts.length ? contract.mounts : configured.mounts;
  const remaining = [...roots];
  for (const prefix of configured.mounts) {
    const match = remaining.findIndex(mount => sameRuntimeMapping(prefix, mount));
    if (match < 0) throw new Error('Storage identity prefixes differ from the persisted portable VFS mount contract');
    remaining.splice(match, 1);
  }
  if (remaining.length) {
    throw new Error('Storage identity prefixes differ from the persisted portable VFS mount contract');
  }

  const runtimeMounts = mounts.map((mount, index) => {
    try { return normalizePath(mount?.path); }
    catch (cause) { throw new TypeError(`Storage mount ${index} has an invalid VFS path`, { cause }); }
  });
  for (const mount of roots) if (!runtimeMounts.some(root => isWithin(mount.accessRoot, root))) {
    throw new Error(`Portable mount ${mount.mountId} is not backed by a configured VFS mount`);
  }
  for (const [index, binding] of bindings.entries()) {
    let accessPath;
    try { accessPath = normalizePath(binding?.accessPath); }
    catch (cause) { throw new TypeError(`Storage binding ${index} has an invalid VFS path`, { cause }); }
    if (!roots.some(mount => isWithin(accessPath, mount.accessRoot))) {
      throw new Error(`Storage binding ${index} is outside the persisted portable VFS mount contract`);
    }
  }
  return contract;
}

function safeTargetSegments(segments: readonly string[], style: PortablePathStyle) {
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.includes('\0')) {
      throw new Error('A portable path rewrite contains an invalid path segment');
    }
    if (style === 'windows' && (/[\u0000-\u001F<>:"/\\|?*]/u.test(segment)
      || /[ .]$/u.test(segment) || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(segment))) {
      throw new Error(`A portable path segment cannot be represented on Windows: ${segment}`);
    }
  }
}

function relativeSegments(value: string, mount: MountIdentity) {
  const windows = mount.pathStyle === 'windows';
  const normalized = windows ? path.win32.normalize(value.replaceAll('/', '\\')) : path.posix.normalize(value);
  const root = windows ? path.win32.normalize(mount.identityRoot.replaceAll('/', '\\')) : path.posix.normalize(mount.identityRoot);
  if (!identityWithin(normalized, mount)) throw new Error('A Jellyfin media path escaped its portable mount');
  const separator = windows ? '\\' : '/';
  const rootPrefix = root.endsWith(separator) ? root : root + separator;
  const suffix = identityKey(normalized, mount) === identityKey(root, mount) ? '' : normalized.slice(rootPrefix.length);
  if (suffix === '') return [];
  const segments = suffix.split(windows ? /[\\/]/u : '/').filter(Boolean);
  if (segments.some(segment => segment === '..')) throw new Error('A Jellyfin media path escaped its portable mount');
  return segments;
}

// A child mount owns its entire subtree, even when its storage is offline.
// Resolve ownership before checking whether the caller can use that mount.
export function resolveMountIdentity<T extends MountIdentity>(value: string, mounts: readonly T[]) {
  let owner: T | undefined;
  for (const mount of mounts) {
    if ((!owner || mount.identityRoot.length > owner.identityRoot.length) && identityWithin(value, mount)) owner = mount;
  }
  return owner && { mount: owner, segments: relativeSegments(value, owner) };
}

function joinIdentity(root: string, segments: readonly string[], style: PortablePathStyle) {
  safeTargetSegments(segments, style);
  const api = style === 'windows' ? path.win32 : path.posix;
  return segments.length ? api.join(root, ...segments) : root;
}

function protocolPath(value: string) {
  return (protocolPattern.test(value) || opaqueStorageProtocolPattern.test(value))
    && !windowsDrivePattern.test(value);
}

function permittedNativeUrl(value: string, protocols: ReadonlySet<string>) {
  let parsed;
  try { parsed = new URL(value); }
  catch { return false; }
  return protocols.has(parsed.protocol) && Boolean(parsed.hostname)
    && parsed.username === '' && parsed.password === '';
}

function permittedJellyfinInternalPath(value: string) {
  const match = /^(?:%AppDataPath%|%MetadataPath%)(?:[\\/](.*))?$/iu.exec(value);
  if (!match) return false;
  const segments = match[1] === undefined ? [] : match[1].split(/[\\/]/u);
  try { safeTargetSegments(segments, 'windows'); }
  catch { return false; }
  return true;
}

function internalAccessMount(value: string, ...contracts: (PortableMountContract | null)[]) {
  if (!value.startsWith('/') || value.includes('\\')) return null;
  let accessPath;
  try { accessPath = normalizePath(value); }
  catch { return null; }
  for (const contract of contracts) {
    const leaked = contract?.mounts.find(mount => isWithin(accessPath, mount.accessRoot));
    if (leaked) return leaked;
  }
  return null;
}

function pathProjectionContracts(sourceValue: unknown, targetValue: unknown): ProjectionContracts {
  const source = sourceValue == null ? null : canonicalPortableMountContract(sourceValue);
  if (!source) return { source, target: null, retargeted: false };
  const target = targetValue == null || targetValue === sourceValue
    ? source : assertPortableMountRetarget(source, targetValue);
  return { source, target, retargeted: source !== target && JSON.stringify(source) !== JSON.stringify(target) };
}

/** Validate each path before applying the already scoped mount projection. */
function projectPortablePath(value: unknown, readContracts: () => ProjectionContracts,
  { label = 'Jellyfin path', protocolPolicy = 'none', allowInternalPath = false, requireMount = false }: PortablePathOptions = {}
): string | null | undefined {
  if (value == null || value === '') return value;
  if (typeof value !== 'string') throw new TypeError(`${label} must be text`);
  const protocols = nativeProtocolPolicies.get(protocolPolicy);
  if (!protocols) throw new TypeError(`${label} has an invalid native protocol policy`);
  if (value.includes('\0')) throw new Error(`${label} contains NUL`);
  if (allowInternalPath && permittedJellyfinInternalPath(value)) return value;
  if (protocolPath(value)) {
    // Preserve remote streams and reject adapter-specific or unknown schemes.
    if (!opaqueStorageProtocolPattern.test(value) && permittedNativeUrl(value, protocols)) return value;
    throw new Error(`${label} contains a storage protocol URL`);
  }
  const { source, target, retargeted } = readContracts();
  if (!source) return value;
  // Check access namespaces first so a broad identity root cannot expose
  // an internal VFS path.
  const leaked = internalAccessMount(value, source, target);
  if (leaked) throw new Error(`${label} contains VFS access path for mount ${leaked.mountId}`);
  const resolved = resolveMountIdentity(value, source.mounts);
  if (resolved) {
    const { mount, segments } = resolved;
    const replacement = target.mounts.find(candidate => candidate.mountId === mount.mountId);
    if (!replacement) throw new TypeError(`Target portable mount ${mount.mountId} must preserve mountId, accessRoot and returnPolicy`);
    const projected = joinIdentity(replacement.identityRoot, segments, replacement.pathStyle);
    if (protocolPath(projected)) throw new Error(`${label} retarget produced a storage protocol URL`);
    const projectedLeak = internalAccessMount(projected, source, target);
    if (projectedLeak) throw new Error(`${label} retarget produced VFS access path for mount ${projectedLeak.mountId}`);
    if (!identityWithin(projected, replacement)) throw new Error(`${label} retarget escaped its portable mount`);
    const projectedOwner = resolveMountIdentity(projected, target.mounts)?.mount;
    if (projectedOwner?.mountId !== replacement.mountId) {
      throw new Error(`${label} retarget changed portable mount identity from ${mount.mountId} to ${projectedOwner?.mountId}`);
    }
    // Preserve the stored drive casing and separators when the export keeps
    // the original targets.
    return retargeted ? projected : value;
  }
  if (requireMount) throw new Error(`${label} is outside every portable mount`);
  return value;
}

/** Project one filesystem-semantic value under the portable mount contract. */
export function projectPortableJellyfinPath(value: unknown, sourceValue: unknown, targetValue = sourceValue, options?: PortablePathOptions) {
  return projectPortablePath(value, () => pathProjectionContracts(sourceValue, targetValue), options);
}

/** Bind the validated mount pair on the first filesystem value in this audit. */
export function createPortableJellyfinPathProjector(sourceValue: unknown, targetValue = sourceValue) {
  let contracts: ProjectionContracts | undefined;
  const readContracts = () => (contracts ??= pathProjectionContracts(sourceValue, targetValue));
  return (value: unknown, options?: PortablePathOptions) => projectPortablePath(value, readContracts, options);
}
