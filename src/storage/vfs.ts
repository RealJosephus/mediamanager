import { StorageError, checkAbort, requireCapability } from './errors.js';
import { mediaModificationDate } from '@mediamanager/proxy';
import { baseName, isWithin, joinPath, normalizePath, validateName } from './paths.js';
import { singleRange } from './range.js';
import { mountCapabilityNames } from './contracts.js';
import { readProperty } from './property.js';
import type {
  MountCapability, MountCapabilityDeclaration, StorageAdapter, StorageCapabilities, StorageCapacity,
  StorageDeleteOptions, StorageDirectoryEntry, StorageLease, StorageListOptions, StorageMkdirOptions,
  StorageReadHandle, StorageReadOptions, StorageReadSnapshot, StorageRenameOptions, StorageRequest,
  StorageResponseHandle, StorageResponseOptions, StorageWatchOptions, StorageWriteData, StorageWriteOptions, StorageWriteResult
} from './contracts.js';

const mountCapabilitySet = new Set<string>(mountCapabilityNames);
const hostCaseInsensitive = process.platform === 'win32' || process.platform === 'darwin';

export function isMountCaseInsensitive(mount: Pick<StorageMountDefinition, 'caseSensitive'> | undefined): boolean {
  return mount?.caseSensitive === undefined ? hostCaseInsensitive : !mount.caseSensitive;
}

export interface StorageMountDefinition {
  path: string;
  instanceId: string;
  root?: string;
  capabilities: MountCapabilityDeclaration;
  caseSensitive?: boolean;
  streamDelivery?: readonly StorageStreamRule[];
}

const storageStreamModes = ['server', 'proxy-via-server', 'redirect-302', 'redirect-proxy'] as const;
export type StorageStreamMode = typeof storageStreamModes[number];
export interface StorageStreamRule {
  readonly pathPrefix: string;
  readonly mode: StorageStreamMode;
}

export type StorageMount = Readonly<Required<Pick<StorageMountDefinition, 'path' | 'instanceId' | 'root' | 'capabilities'>>
  & Pick<StorageMountDefinition, 'caseSensitive' | 'streamDelivery'>>;
export interface ResolvedStorageMount {
  mount: StorageMount;
  path: string;
  adapter: StorageAdapter;
  capabilities: StorageCapabilities;
}

interface StorageDirectoryListing {
  entries: StorageDirectoryEntry[];
  complete: true;
  consistency: 'snapshot' | 'weak';
  snapshot: string | null;
  directFilesComplete: boolean;
  deletionSafe: boolean;
}

interface StorageInstances {
  hasInstance(id: string): boolean;
  getInstance(id: string): StorageAdapter;
}

function errorCode(error: unknown): unknown {
  return readProperty(error, 'code');
}

function mountCapabilities(value: MountCapabilityDeclaration, adapter: StorageAdapter): StorageCapabilities;
function mountCapabilities(value: MountCapabilityDeclaration): MountCapabilityDeclaration;
function mountCapabilities(value: MountCapabilityDeclaration, adapter?: StorageAdapter) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(name => !mountCapabilitySet.has(name))) {
    throw new TypeError('Storage mounts require a capabilities object containing only supported write capabilities.');
  }
  for (const [name, enabled] of Object.entries(value)) {
    if (typeof enabled !== 'boolean') throw new TypeError(`Storage mount capability ${name} must be boolean.`);
    if (enabled && adapter) {
      const granted: Readonly<Record<string, unknown>> = adapter.capabilities;
      if (granted[name] !== true) throw new TypeError(`Storage mount capability ${name} cannot exceed its storage instance.`);
    }
  }
  const restricted = {
    create: value.create === true,
    replace: value.replace === true,
    mkdir: value.mkdir === true,
    delete: value.delete === true,
    rename: value.rename === true,
    conditionalWrite: value.conditionalWrite === true,
    atomicReplace: value.atomicReplace === true
  };
  if (restricted.atomicReplace && !restricted.replace) {
    throw new TypeError('Storage mount atomicReplace requires replace.');
  }
  return Object.freeze({ ...adapter?.capabilities, ...restricted });
}

function adapterOperation<Method extends 'watch' | 'write' | 'mkdir' | 'delete' | 'rename'>(
  adapter: StorageAdapter, name: Method
): NonNullable<StorageAdapter[Method]> {
  const operation = adapter[name];
  if (typeof operation !== 'function') throw new TypeError(`Storage adapter ${name} must be a function.`);
  return operation;
}

function syntheticEntry(path: string): StorageDirectoryEntry {
  return { name: baseName(path), kind: 'directory', size: null, version: null, synthetic: true };
}

function streamRules(rules: readonly StorageStreamRule[], insensitive: boolean): readonly StorageStreamRule[] {
  if (!Array.isArray(rules)) throw new TypeError('Mount stream delivery rules must be an array.');
  const prefixes = new Set<string>();
  const parsed = rules.map((rule: StorageStreamRule) => {
    if (!rule || typeof rule !== 'object' || Object.keys(rule).some(key => key !== 'pathPrefix' && key !== 'mode')
      || !storageStreamModes.includes(rule.mode)) throw new TypeError('Invalid mount stream delivery rule.');
    const pathPrefix = normalizePath(rule.pathPrefix);
    const canonical = insensitive ? pathPrefix.toLowerCase() : pathPrefix;
    if (prefixes.has(canonical)) throw new TypeError('Mount stream delivery prefixes must be unique.');
    prefixes.add(canonical);
    return Object.freeze({ pathPrefix, mode: rule.mode });
  });
  return Object.freeze(parsed.sort((left, right) => right.pathPrefix.length - left.pathPrefix.length));
}

export class VirtualFileSystem {
  #registry: StorageInstances;
  #isInstanceAdmitted: ((id: string) => boolean) | undefined;
  #mounts = new Map<string, StorageMount>();
  #mountRevision = 0;

  constructor(registry: StorageInstances, { isInstanceAdmitted }: { isInstanceAdmitted?(id: string): boolean } = {}) {
    this.#registry = registry;
    this.#isInstanceAdmitted = isInstanceAdmitted;
  }

  mountDefinitions(): StorageMount[] { return [...this.#mounts.values()]; }

  mount(definition: StorageMountDefinition, { deferred = false }: { deferred?: boolean } = {}): void {
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)
      || Object.keys(definition).some(name => !['path', 'instanceId', 'root', 'capabilities', 'caseSensitive', 'streamDelivery'].includes(name))) {
      throw new TypeError('Storage mount configuration is invalid.');
    }
    let { path, instanceId, root = '/', capabilities, caseSensitive } = definition;
    if (caseSensitive !== undefined && typeof caseSensitive !== 'boolean') {
      throw new TypeError('Storage mount caseSensitive must be boolean.');
    }
    path = normalizePath(path);
    root = normalizePath(root);
    const adapter = deferred && !this.#registry.hasInstance(instanceId) ? null : this.#registry.getInstance(instanceId);
    const pathLower = path.toLowerCase();
    const enclosing = [...this.#mounts.values()]
      .filter(item => item.path.toLowerCase() !== pathLower && isWithin(pathLower, item.path.toLowerCase()))
      .sort((left, right) => right.path.length - left.path.length)[0];
    const incomingCaseInsensitive = isMountCaseInsensitive(definition);
    const enclosingCaseInsensitive = enclosing ? isMountCaseInsensitive(enclosing) : false;
    if (this.#mounts.has(path) || [...this.#mounts.values()].some(existing =>
      existing.path.toLowerCase() === pathLower
      && (incomingCaseInsensitive || enclosingCaseInsensitive || isMountCaseInsensitive(existing)))) {
      throw new StorageError('already-exists', 'The virtual mount path already exists.');
    }
    if (adapter) mountCapabilities(capabilities, adapter);
    else mountCapabilities(capabilities);
    const stored: StorageMount = Object.freeze({ path, instanceId, root, capabilities: Object.freeze({ ...capabilities }),
      ...(caseSensitive !== undefined && { caseSensitive }),
      ...(definition.streamDelivery !== undefined && { streamDelivery: streamRules(definition.streamDelivery, incomingCaseInsensitive) }) });
    this.#mounts.set(path, stored);
    this.#mountRevision++;
  }

  resolveMount(path: string): { mount: StorageMount; path: string } {
    path = normalizePath(path);
    const mount = [...this.#mounts.values()].filter((item) => isWithin(path, item.path))
      .sort((left, right) => right.path.length - left.path.length)[0];
    if (!mount) throw new StorageError('not-found', 'No storage mount resolves the virtual path.');
    return { mount, path: joinPath(mount.root, path.slice(mount.path === '/' ? 1 : mount.path.length)) };
  }

  resolve(path: string): ResolvedStorageMount {
    const resolved = this.resolveMount(path);
    const { instanceId } = resolved.mount;
    if (this.#isInstanceAdmitted?.(instanceId) === false) throw new StorageError('not-supported', 'The storage plugin is unavailable.');
    const adapter = this.#registry.getInstance(instanceId);
    return { ...resolved, adapter, capabilities: mountCapabilities(resolved.mount.capabilities, adapter) };
  }

  async resolveStreamDelivery(path: string, options: StorageRequest = {}) {
    checkAbort(options.signal);
    const resolved = this.resolve(path);
    const relative = normalizePath(`/${normalizePath(path).slice(resolved.mount.path.length)}`);
    const key = isMountCaseInsensitive(resolved.mount) ? (value: string) => value.toLowerCase() : (value: string) => value;
    const rule = resolved.mount.streamDelivery?.find(rule => isWithin(key(relative), key(rule.pathPrefix)));
    const mode: StorageStreamMode = rule?.mode ?? 'server';
    const source = mode === 'server' ? undefined : await resolved.adapter.resolveStreamSource?.(resolved.path, options);
    checkAbort(options.signal);
    return { mode, source };
  }

  #overlays(path: string): Map<string, StorageDirectoryEntry> {
    const entries = new Map<string, StorageDirectoryEntry>();
    for (const mount of this.#mounts.values()) {
      if (mount.path !== path && isWithin(mount.path, path)) {
        const name = mount.path.slice(path === '/' ? 1 : path.length + 1).split('/')[0];
        entries.set(name, syntheticEntry(joinPath(path, name)));
      }
    }
    return entries;
  }

  isSyntheticDirectory(path: string): boolean {
    path = normalizePath(path);
    return !this.#mounts.has(path) && [...this.#mounts.keys()].some(mount => isWithin(mount, path));
  }

  async stat(path: string, options: StorageRequest = {}): Promise<StorageDirectoryEntry> {
    checkAbort(options.signal);
    path = normalizePath(path);
    if (this.isSyntheticDirectory(path)) return syntheticEntry(path);
    const resolved = this.resolve(path);
    return { ...await resolved.adapter.stat(resolved.path, options), name: baseName(path) };
  }

  async getSpace(path: string, options: StorageRequest = {}): Promise<StorageCapacity | null> {
    checkAbort(options.signal);
    const resolved = this.resolve(path);
    return await resolved.adapter.getSpace?.(resolved.path, options) ?? null;
  }

  // No partial result escapes this method. Consumers must finish enumeration before deleting old records.
  async list(path: string, options: StorageListOptions = {}): Promise<StorageDirectoryListing> {
    checkAbort(options.signal);
    path = normalizePath(path);
    const mountRevision = this.#mountRevision;
    const overlays = this.#overlays(path);
    let resolved: ResolvedStorageMount | null | undefined;
    try { resolved = this.resolve(path); }
    catch (error) { if (!overlays.size || errorCode(error) !== 'not-found') throw error; }
    if (resolved && overlays.size && !this.#mounts.has(path)) {
      try {
        if ((await resolved.adapter.stat(resolved.path, options)).kind !== 'directory') resolved = null;
      } catch (error) { if (errorCode(error) === 'not-found') resolved = null; else throw error; }
    }
    const entries = new Map<string, StorageDirectoryEntry>();
    let snapshot: string | null | undefined;
    let consistency: 'snapshot' | 'weak' = 'snapshot';
    let directFilesComplete = resolved?.capabilities.directorySnapshot === true;
    if (resolved) {
      const cursors = new Set<string | undefined>();
      let cursor: unknown = null;
      let complete = false;
      for (let pageCount = 0; pageCount < (options.maxPages ?? 100000); pageCount++) {
        checkAbort(options.signal);
        const page = await resolved.adapter.listPage(resolved.path, { ...options, cursor, preferCompletePage: true });
        if (!page || !Array.isArray(page.entries) || typeof page.complete !== 'boolean' || typeof page.deletionSafe !== 'boolean') {
          throw new StorageError('invalid-response', 'The storage directory page is invalid.');
        }
        if (pageCount === 0) snapshot = page.snapshot ?? null;
        else if ((page.snapshot ?? null) !== snapshot) throw new StorageError('version-changed', 'The directory changed during enumeration.');
        if (page.consistency !== 'snapshot' || snapshot === null) consistency = 'weak';
        if (!page.deletionSafe) directFilesComplete = false;
        const pageEntries: readonly StorageDirectoryEntry[] = page.entries;
        for (const entry of pageEntries) {
          validateName(entry.name);
          if (entries.has(entry.name)) throw new StorageError('incomplete-listing', 'The directory enumeration repeated an entry.');
          if (!['file', 'directory'].includes(entry.kind)) throw new StorageError('invalid-response', 'The directory entry has an invalid kind.');
          entries.set(entry.name, entry);
        }
        if (page.complete) {
          if (page.nextCursor != null) throw new StorageError('incomplete-listing', 'A completed directory page has a continuation.');
          complete = true;
          break;
        }
        if (page.nextCursor == null || page.entries.length === 0) throw new StorageError('incomplete-listing', 'The directory enumeration ended prematurely.');
        const cursorKey = JSON.stringify(page.nextCursor);
        if (cursors.has(cursorKey)) throw new StorageError('incomplete-listing', 'The directory enumeration repeated a cursor.');
        cursors.add(cursorKey);
        cursor = page.nextCursor;
      }
      if (!complete) throw new StorageError('incomplete-listing', 'The directory page limit was exceeded.');
    }
    for (const [name, entry] of overlays) {
      // An overlaid directory can hide a file that owns a sibling sidecar.
      if (entries.get(name)?.kind === 'file') directFilesComplete = false;
      entries.set(name, entry);
    }
    checkAbort(options.signal);
    if (mountRevision !== this.#mountRevision) throw new StorageError('version-changed', 'The mount namespace changed during enumeration.');
    directFilesComplete = directFilesComplete && consistency === 'snapshot' && typeof snapshot === 'string' && snapshot.length > 0;
    return { entries: [...entries.values()], complete: true, consistency, snapshot: snapshot ?? null,
      directFilesComplete, deletionSafe: directFilesComplete && overlays.size === 0 };
  }

  async openReadSnapshot(path: string, options: StorageRequest = {}): Promise<StorageReadSnapshot | null | undefined> {
    checkAbort(options.signal);
    path = normalizePath(path);
    if (this.#overlays(path).size) throw new StorageError('is-directory', 'The virtual path is a directory.');
    const resolved = this.resolve(path);
    if (resolved.capabilities.randomRead === true) return resolved.adapter.openReadSnapshot?.(resolved.path, options);
  }

  async openRead(path: string, options: StorageReadOptions = {}): Promise<StorageReadHandle> {
    checkAbort(options.signal);
    path = normalizePath(path);
    if (this.#overlays(path).size) throw new StorageError('is-directory', 'The virtual path is a directory.');
    const resolved = this.resolve(path);
    return resolved.adapter.openRead(resolved.path, options);
  }

  // A response reader preserves source status and selected delivery headers.
  // Ordinary openRead still rejects failed reads; byte-only adapters produce
  // their 200/206 response from the same owned read handle and actual range.
  async openResponse(path: string, options: StorageResponseOptions = {}): Promise<StorageResponseHandle> {
    checkAbort(options.signal);
    path = normalizePath(path);
    if (this.#overlays(path).size) throw new StorageError('is-directory', 'The virtual path is a directory.');
    const resolved = this.resolve(path);
    if (typeof resolved.adapter.openResponse === 'function') return resolved.adapter.openResponse(resolved.path, options);
    const ifRangeHeader = Array.isArray(options.ifRange) ? options.ifRange[0] : options.ifRange;
    const trimmedIfRange = typeof ifRangeHeader === 'string' ? ifRangeHeader.trim() : '';
    const dateCondition = Number.isFinite(Date.parse(trimmedIfRange)) && new Date(trimmedIfRange).toUTCString() === trimmedIfRange;
    let requestedRange = singleRange(options.rangeHeader);
    if (requestedRange && trimmedIfRange) {
      // RFC 9110 §13.1.5: weak validators never satisfy If-Range; fall back to full 200.
      if (!dateCondition && !/^"[\x21\x23-\x7e\x80-\xff]*"$/u.test(trimmedIfRange)) {
        requestedRange = undefined;
      } else if (!dateCondition && typeof resolved.adapter.stat === 'function') {
        const current = await resolved.adapter.stat(resolved.path, { signal: options.signal });
        if (current.version != null && current.version !== trimmedIfRange) requestedRange = undefined;
      }
    }
    let handle = await resolved.adapter.openRead(resolved.path, { ...options, range: requestedRange,
      ifRange: requestedRange && trimmedIfRange ? trimmedIfRange : undefined });
    if (requestedRange && trimmedIfRange && handle.rangeHonored
      && (dateCondition ? handle.modified : handle.version) !== trimmedIfRange) {
      await handle.close();
      handle = await resolved.adapter.openRead(resolved.path, { ...options, range: undefined, ifRange: undefined });
    }
    const headers: Record<string, string> = {
      'accept-ranges': handle.acceptRanges || (handle.rangeHonored || resolved.capabilities.randomRead === true ? 'bytes' : 'none')
    };
    if (handle.contentType) headers['content-type'] = handle.contentType;
    const modified = mediaModificationDate(handle.modified), date = mediaModificationDate(handle.sourceDate);
    if (modified) headers['last-modified'] = modified;
    if (date) headers.date = date;
    if (handle.contentLength != null) headers['content-length'] = String(handle.contentLength);
    if (handle.rangeHonored) {
      const range = handle.range;
      if (!range) throw new TypeError('An honored storage range must have a start and end.');
      headers['content-range'] = `bytes ${range.start}-${range.end}/${handle.totalSize ?? '*'}`;
    }
    return { ...handle, statusCode: handle.rangeHonored ? 206 : 200, headers: Object.freeze(headers),
      entityTag: handle.version, close: handle.close.bind(handle) };
  }

  async watch(path: string, { signal, onChange, onError }: Partial<StorageWatchOptions> = {}): Promise<StorageLease> {
    checkAbort(signal);
    path = normalizePath(path);
    if (typeof onChange !== 'function' || typeof onError !== 'function') {
      throw new TypeError('Storage watching requires change and error callbacks.');
    }
    const revision = this.#mountRevision;
    const plans: (ResolvedStorageMount & { virtualPath: string })[] = [];
    try {
      const resolved = this.resolve(path);
      let include = true;
      if (this.#overlays(path).size && !this.#mounts.has(path)) {
        try { include = (await resolved.adapter.stat(resolved.path, { signal })).kind === 'directory'; }
        catch (error) { if (errorCode(error) === 'not-found') include = false; else throw error; }
      }
      if (include) plans.push({ virtualPath: path, ...resolved });
    }
    catch (error) { if (!this.#overlays(path).size || errorCode(error) !== 'not-found') throw error; }
    for (const mount of this.#mounts.values()) if (mount.path !== path && isWithin(mount.path, path)) {
      plans.push({ virtualPath: mount.path, ...this.resolve(mount.path) });
    }
    for (const plan of plans) requireCapability(plan, 'watch');
    const handles: StorageLease[] = [];
    let closed = false;
    let closing: Promise<void> | undefined;
    const close = () => {
      if (closing) return closing;
      closed = true;
      signal?.removeEventListener('abort', abort);
      return closing = (async () => {
        const results = await Promise.allSettled(handles.map(handle => Promise.resolve().then(() => handle.close())));
        const errors = results.filter(result => result.status === 'rejected').map((result): unknown => result.reason);
        if (errors.length) throw new AggregateError(errors, 'Storage watches failed to close.');
      })();
    };
    const notifyError = (error: unknown, terminal: boolean) => {
      try { void Promise.resolve(onError(error, Object.freeze({ terminal }))).catch(() => {}); }
      catch { /* Error reporting cannot escape a watch callback. */ }
    };
    const report = (error: unknown, state?: { terminal?: boolean } | null) => {
      if (closed) return;
      let terminal = state?.terminal;
      if (typeof terminal !== 'boolean') {
        error = new StorageError('invalid-response', 'A storage watch error must declare whether its subscription terminated.');
        terminal = true;
      }
      if (terminal) {
        // A composed watch cannot remain active after one backend stops.
        // Close the remaining owners before permitting any more events.
        void close().catch(cleanup => notifyError(cleanup, true));
      }
      notifyError(error, terminal);
    };
    const abort = () => { void close().catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      for (const plan of plans) {
        checkAbort(signal);
        const watch = adapterOperation(plan.adapter, 'watch');
        const handle = await watch.call(plan.adapter, plan.path, { signal, onError: report, onChange: event => {
          if (closed) return;
          try {
            if (revision !== this.#mountRevision) throw new StorageError('version-changed', 'The mount namespace changed during watching.');
            if (!event || !['change', 'rename'].includes(event.type)) throw new StorageError('invalid-response', 'The storage watch event is invalid.');
            const source = normalizePath(event.path);
            if (!isWithin(source, plan.path)) throw new StorageError('invalid-response', 'The storage watch event escaped its directory.');
            const target = joinPath(plan.virtualPath, source.slice(plan.path === '/' ? 1 : plan.path.length));
            // Parent backends cannot report changes hidden behind a child mount.
            if (this.resolve(target).mount !== plan.mount) return;
            void Promise.resolve(onChange(Object.freeze({ path: target, type: event.type }))).catch(error => report(error, { terminal: false }));
          } catch (error) { report(error, { terminal: true }); }
        } });
        if (!handle || typeof handle.close !== 'function') throw new StorageError('invalid-response', 'The storage watch handle is invalid.');
        if (closed || signal?.aborted) { await handle.close(); checkAbort(signal); throw new StorageError('closed', 'The storage watch is closed.'); }
        handles.push(handle);
      }
      if (revision !== this.#mountRevision) throw new StorageError('version-changed', 'The mount namespace changed during watching.');
      return Object.freeze({ close });
    } catch (error) { await close().catch(() => {}); throw error; }
  }

  #writable(path: string, capability: MountCapability): ResolvedStorageMount {
    path = normalizePath(path);
    const pathLower = path.toLowerCase();
    const caseAliasesProtectedMount = [...this.#mounts.values()].some(existing => {
      const lower = existing.path.toLowerCase();
      return isMountCaseInsensitive(existing) && (lower === pathLower || isWithin(lower, pathLower));
    });
    if (this.#mounts.has(path) || this.#overlays(path).size || caseAliasesProtectedMount) {
      throw new StorageError('permission-denied', 'Mount directories cannot be changed by file operations.');
    }
    const exact = this.resolve(path);
    const exactCaseInsensitive = isMountCaseInsensitive(exact.mount);
    if (exactCaseInsensitive && [...this.#mounts.values()].some(existing => {
      const lower = existing.path.toLowerCase();
      return lower === pathLower || isWithin(lower, pathLower);
    })) {
      throw new StorageError('permission-denied', 'Mount directories cannot be changed by file operations.');
    }
    const foldedMount = [...this.#mounts.values()]
      .filter(item => isWithin(pathLower, item.path.toLowerCase()))
      .sort((left, right) => right.path.length - left.path.length)[0];
    if (foldedMount && foldedMount !== exact.mount
      && (exactCaseInsensitive || isMountCaseInsensitive(foldedMount))) {
      throw new StorageError('permission-denied', 'Virtual path aliases another storage mount.');
    }
    requireCapability(exact, capability);
    return exact;
  }

  resolveFileHandle(path: string, flags = 'r'): ResolvedStorageMount {
    if (!['r', 'r+', 'rs', 'rs+', 'w', 'wx', 'w+', 'wx+', 'a', 'ax', 'a+', 'ax+', 'as', 'as+'].includes(flags)) {
      throw new TypeError('Unsupported storage file open flags.');
    }
    const capabilities: MountCapability[] = flags.startsWith('r') ? (flags.includes('+') ? ['replace'] : [])
      : flags.includes('x') ? ['create'] : ['create', 'replace'];
    if (!capabilities.length) {
      path = normalizePath(path);
      if (this.#overlays(path).size) throw new StorageError('is-directory', 'The virtual path is a directory.');
      return this.resolve(path);
    }
    const resolved = this.#writable(path, capabilities[0]);
    for (const capability of capabilities.slice(1)) requireCapability(resolved, capability);
    return resolved;
  }

  async write(path: string, data: StorageWriteData, options: StorageWriteOptions = {}): Promise<StorageWriteResult> {
    checkAbort(options.signal);
    const capabilities: MountCapability[] = options.overwrite === false ? ['create']
      : options.ifMatch !== undefined ? ['replace'] : ['create', 'replace'];
    if (options.ifMatch !== undefined) capabilities.push('conditionalWrite');
    if (options.atomic === true) capabilities.push('atomicReplace');
    const resolved = this.#writable(path, capabilities[0]);
    for (const capability of capabilities.slice(1)) requireCapability(resolved, capability);
    return adapterOperation(resolved.adapter, 'write').call(resolved.adapter, resolved.path, data, options);
  }

  async mkdir(path: string, options: StorageMkdirOptions = {}): Promise<void> {
    checkAbort(options.signal);
    const resolved = this.#writable(path, 'mkdir');
    return adapterOperation(resolved.adapter, 'mkdir').call(resolved.adapter, resolved.path, options);
  }

  async delete(path: string, options: StorageDeleteOptions = {}): Promise<void> {
    checkAbort(options.signal);
    const resolved = this.#writable(path, 'delete');
    if (options.ifMatch !== undefined) requireCapability(resolved, 'conditionalWrite');
    return adapterOperation(resolved.adapter, 'delete').call(resolved.adapter, resolved.path, options);
  }

  async rename(path: string, destination: string, options: StorageRenameOptions = {}): Promise<void> {
    checkAbort(options.signal);
    const source = this.#writable(path, 'rename');
    const target = this.#writable(destination, 'rename');
    if (source.mount !== target.mount) throw new StorageError('not-supported', 'Renaming across storage mounts is not supported.');
    if (options.overwrite === true) requireCapability(target, 'replace');
    if (options.ifMatch !== undefined) requireCapability(source, 'conditionalWrite');
    return adapterOperation(source.adapter, 'rename').call(source.adapter, source.path, target.path, options);
  }

  capabilities(path: string): StorageCapabilities { return this.resolve(path).capabilities; }
}
