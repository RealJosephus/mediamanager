import { StorageError } from './errors.js';
import { baseName, isWithin, joinPath, normalizePath, parentPath } from './paths.js';
import { ordinalIgnoreCaseKey } from './ordinal-comparer.js';
import { readProperty } from './property.js';
import { identityPathStyle, parseSourceUri, sourceUriWithin, sourceUriPath, sourceUriFromPath } from './uri.js';
import type { IdentityPathStyle } from './uri.js';

interface MountComparison {
  path: string;
  caseSensitive?: boolean;
}

export interface IdentityPrefix {
  identityRoot: string;
  accessRoot: string;
  style?: IdentityPathStyle;
  caseSensitive?: boolean;
  returnAccess: string;
}

interface CanonicalPrefix extends Required<IdentityPrefix> {
  canonicalRoot: string;
}

interface MountBranch {
  name: string;
  sensitive: boolean;
  children: Map<string, MountBranch>;
  folded: Map<string, MountBranch>;
}

export interface IdentityReference {
  itemId?: string | null;
  identityPath: string | null | undefined;
  style?: IdentityPathStyle;
}

export interface StorageIdentity {
  identityPath: string;
  style: IdentityPathStyle;
  returnAccess: string;
}

function bindingKey(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new TypeError('An item ID is required.');
  return /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu.test(value) ? value.replaceAll('-', '').toLowerCase() : value;
}

function validateIdentity(path: unknown, style: IdentityPathStyle): string {
  if (style === 'uri') return parseSourceUri(path, { prefix: true }).canonical;
  if (typeof path !== 'string' || !path || path.includes('\0')) throw new StorageError('invalid-path', 'The identity path is invalid.');
  const translated = style === 'windows' ? path.replaceAll('\\', '/')
    .replace(/^\/\/\?\/UNC\//iu, '//').replace(/^\/\/\?\/(?=[A-Za-z]:\/)/u, '') : path;
  const unc = style === 'windows' && translated.startsWith('//');
  const canonical = (unc ? '/' : '') + translated.replace(/\/{2,}/gu, '/');
  if (canonical.split('/').some((part) => part === '.' || part === '..')) throw new StorageError('invalid-path', 'Identity paths cannot contain relative segments.');
  if (style === 'windows' ? !/^(?:[A-Za-z]:\/|\/\/[^/]+\/[^/]+)/u.test(canonical) : !canonical.startsWith('/')) {
    throw new StorageError('invalid-path', 'The identity path must be absolute in its declared path style.');
  }
  return canonical.replace(/\/+$/u, '') || '/';
}

// This maps access only. It never changes the original media ID or identity Path.
export class IdentityAccessMap {
  #bindings = new Map<string, string>();
  #prefixes: CanonicalPrefix[] = [];
  #mounts: MountComparison[];
  #mountTrees = new Map<string, MountBranch>();
  #lookup: (CanonicalPrefix & { comparisonRoot: string })[] = [];

  constructor(mounts: readonly MountComparison[] = []) {
    this.#mounts = mounts.map(({path, caseSensitive}) => ({path: normalizePath(path), caseSensitive}));
  }

  bind(itemId: string, virtualPath: string): void {
    this.#bindings.set(bindingKey(itemId), normalizePath(virtualPath));
  }

  boundPath(itemId: string): string | undefined { return this.#bindings.get(bindingKey(itemId)); }

  projectAccessPath(virtualPath: string, targetMap: Pick<IdentityAccessMap, 'resolve'>): string {
    let identity;
    try { identity = this.identityFor(virtualPath); }
    catch (error) {
      if (readProperty(error, 'code') === 'not-found') return virtualPath;
      throw error;
    }
    return targetMap.resolve(identity);
  }

  addPrefix({ identityRoot, accessRoot, style = 'posix', caseSensitive = true, returnAccess }: IdentityPrefix): void {
    if (!['posix', 'windows', 'uri'].includes(style)) throw new TypeError('An explicit supported path style is required.');
    if (typeof caseSensitive !== 'boolean') throw new TypeError('Identity caseSensitive must be a boolean.');
    const canonicalRoot = validateIdentity(identityRoot, style);
    accessRoot = normalizePath(accessRoot);
    if (typeof returnAccess !== 'string' || !returnAccess.trim()) {
      throw new TypeError('A return-migration access plan must be recorded.');
    }
    if (this.#prefixes.some((mapping) => mapping.style === style && (mapping.caseSensitive && caseSensitive ? mapping.canonicalRoot === canonicalRoot : ordinalIgnoreCaseKey(mapping.canonicalRoot) === ordinalIgnoreCaseKey(canonicalRoot)))) {
      throw new StorageError('already-exists', 'The identity root is already mapped.');
    }
    if (this.#prefixes.some((mapping) => isWithin(accessRoot, mapping.accessRoot) || isWithin(mapping.accessRoot, accessRoot))) {
      throw new StorageError('already-exists', 'Overlapping access roots would make reverse identity mapping ambiguous.');
    }
    if (style !== 'uri') {
      // Old mount declarations inherit the containing identity's comparison.
      // A subvolume can override that rule independently of the parent.
      const directories = new Set<string>(), declared = new Map<string, boolean>();
      for (const mount of this.#mounts) {
        let location = mount.path;
        if (mount.caseSensitive !== undefined) declared.set(location, mount.caseSensitive);
        while (location !== accessRoot && isWithin(location, accessRoot)) {
          directories.add(location);
          location = parentPath(location);
        }
      }
      const branch = (name: string, sensitive: boolean): MountBranch => ({name, sensitive, children: new Map(), folded: new Map()});
      const top = branch('', caseSensitive), nodes = new Map([[accessRoot, top]]);
      for (const location of [...directories].sort((a, b) => a.length - b.length)) {
        const parent = nodes.get(parentPath(location)), name = baseName(location);
        if (!parent) throw new Error('A storage mount tree is missing an ancestor.');
        const node = branch(name, declared.get(location) ?? parent.sensitive), key = ordinalIgnoreCaseKey(name);
        const sibling = parent.folded.get(key);
        if (sibling && (!node.sensitive || !sibling.sensitive)) {
          throw new StorageError('already-exists', 'Nested storage mounts have ambiguous casing at ' + location + '.');
        }
        parent.children.set(name, node);
        parent.folded.set(key, node);
        nodes.set(location, node);
      }
      if (directories.size) this.#mountTrees.set(accessRoot, top);
    }
    this.#prefixes.push(Object.freeze({ identityRoot, accessRoot, style, caseSensitive, canonicalRoot, returnAccess }));
    this.#lookup = this.#prefixes.map(prefix => ({...prefix,
      comparisonRoot: prefix.caseSensitive ? prefix.canonicalRoot : ordinalIgnoreCaseKey(prefix.canonicalRoot)}))
      .sort((a, b) => b.canonicalRoot.length - a.canonicalRoot.length);
  }

  #uriMapping(identityPath: string) {
    parseSourceUri(identityPath);
    return this.#prefixes.filter(item => item.style === 'uri' && sourceUriWithin(identityPath, item.identityRoot, item.caseSensitive))
      .sort((left, right) => right.canonicalRoot.length - left.canonicalRoot.length)[0];
  }

  /** Resolve only administrator-mapped origins or subtrees. Scheme defaults
   * remain public remote sources, with no implied private network access. */
  resolveExplicitUri(identityPath: string): string | undefined {
    const mapping = this.#uriMapping(identityPath);
    if (!mapping || !parseSourceUri(mapping.identityRoot, { prefix: true }).origin) return undefined;
    return joinPath(mapping.accessRoot, sourceUriPath(identityPath));
  }

  resolve({ itemId, identityPath, style = identityPathStyle(identityPath) }: IdentityReference): string {
    const binding = itemId ? this.#bindings.get(bindingKey(itemId)) : undefined;
    if (binding !== undefined) return binding;
    if (style === 'uri') {
      if (identityPath == null) throw new StorageError('invalid-path', 'The identity path is invalid.');
      const mapping = this.#uriMapping(identityPath);
      if (!mapping) throw new StorageError('not-found', 'No access mapping resolves the source URI.');
      return joinPath(mapping.accessRoot, sourceUriPath(identityPath));
    }
    const canonical = validateIdentity(identityPath, style);
    let folded: string | undefined;
    const mapping = this.#lookup.find(item => item.style === style && isWithin(item.caseSensitive ? canonical
      : (folded ??= ordinalIgnoreCaseKey(canonical)), item.comparisonRoot));
    if (!mapping) throw new StorageError('not-found', 'No access mapping resolves the identity path.');
    const suffix = canonical.slice(mapping.canonicalRoot.length);
    const root = this.#mountTrees.get(mapping.accessRoot);
    if (!root) return joinPath(mapping.accessRoot, suffix);
    let node: MountBranch = root;
    const segments = suffix.split('/').filter(Boolean);
    for (let index = 0; index < segments.length; index++) {
      const name = segments[index];
      let child: MountBranch | undefined = node.children.get(name);
      if (!child) {
        child = node.folded.get(ordinalIgnoreCaseKey(name));
        if (!child || child.sensitive) break;
      }
      segments[index] = child.name;
      node = child;
    }
    return joinPath(mapping.accessRoot, segments.join('/'));
  }

  identityFor(virtualPath: string): StorageIdentity {
    virtualPath = normalizePath(virtualPath);
    const mapping = this.#prefixes
      .filter((item) => isWithin(virtualPath, item.accessRoot))
      .sort((left, right) => right.accessRoot.length - left.accessRoot.length)[0];
    if (!mapping) throw new StorageError('not-found', 'No reversible identity mapping resolves the virtual path.');
    const suffix = virtualPath.slice(mapping.accessRoot === '/' ? 1 : mapping.accessRoot.length + 1);
    if (mapping.style === 'uri') {
      const identityPath = sourceUriFromPath('/' + suffix);
      if (!sourceUriWithin(identityPath, mapping.identityRoot, mapping.caseSensitive)) throw new StorageError('not-found', 'The source URI is outside its access mapping.');
      if (this.resolve({ identityPath, style: 'uri' }) !== virtualPath) {
        throw new StorageError('not-found', 'The source URI resolves to a more specific access mapping.');
      }
      return { identityPath, style: 'uri', returnAccess: mapping.returnAccess };
    }
    const separator = mapping.style === 'windows' && mapping.identityRoot.includes('\\') ? '\\' : '/';
    const root = mapping.identityRoot.replace(/[\\/]+$/u, '');
    return { identityPath: suffix ? `${root}${separator}${suffix.replaceAll('/', separator)}` : mapping.identityRoot,
      style: mapping.style, returnAccess: mapping.returnAccess };
  }

  exportState() {
    return { bindings: [...this.#bindings].map(([itemId, accessPath]) => ({ itemId, accessPath })),
      prefixes: this.#prefixes.map(({ canonicalRoot, ...mapping }) => mapping) };
  }
}
