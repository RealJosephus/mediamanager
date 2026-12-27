import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeNativeText } from '../core/native-text.js';
import { clrTrim } from '../metadata/whitespace.js';
import { getNewItemId } from '../core/identity.js';
import { invalidResumeField, resumeDefaults, resumeFields, resumeOverrides } from '../core/resume-options.js';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { collectionType } from './user-view-query.js';
import { idKey, libraryError } from './records.js';
import { nativeContainsSubPath, nativeFileNameWithoutExtension } from './native-path.js';
import { nativeFileSystemPathsEqual } from './root-folder-file-data.js';
import { imagePathApi } from '../metadata/image-assets.js';
import { activeFolderProgress } from '../metadata/provider-refresh-service.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { StorageError } from '../storage/errors.js';
import { randomUUID } from 'node:crypto';
import { parseCollectionTypeOption } from './collection-type-options.js';
import type { CollectionTypeOption } from './collection-type-options.js';
import type { LibraryOptionsStore } from './library-options-store.js';
import type { LibraryMediaPath, LibraryOptions } from './options.js';
import type { ContentTypeOverride, ServerConfigurationStore, ServerConfigurationValues } from '../core/server-configuration-store.js';
import type { MetadataImageAssets } from '../metadata/image-assets.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { UserService } from '../users/user-service.js';

interface ConfigurationItem {
  Id: string;
  Path: string | null;
  Name?: string | null;
  Type?: string | null;
  NativeType?: string | null;
  PhysicalFolderIds?: readonly string[] | null;
  ImageInfos?: readonly { Type?: string | number | null }[] | null;
}

interface ConfigurationChildren {
  firstByPath(directory: string, type?: string): ConfigurationItem | null | PromiseLike<ConfigurationItem | null>;
}

interface ConfigurationHost {
  getUserRootFolder(): ConfigurationItem | PromiseLike<ConfigurationItem>;
  withCachedChildren<Result>(parent: ConfigurationItem, operation: (children: ConfigurationChildren) => Result | PromiseLike<Result>): Promise<Result>;
  withCollectionFolder<Result>(id: unknown, operation: (item: ConfigurationItem | null) => Result | PromiseLike<Result>): Promise<Result>;
  refreshPhysicalFolders(item: ConfigurationItem): unknown;
  clearIgnoreRuleCache(): unknown;
}

type ConfigurationFileSystem = Pick<StorageFileSystem, 'stat' | 'lstat' | 'realpath' | 'readdir' | 'readFile' | 'mkdir' | 'writeFile' | 'rename' | 'unlink' | 'rm'>;
type ConfigurationOptionStore = Pick<LibraryOptionsStore, 'get' | 'bind' | 'save' | 'clear' | 'expandPath' | 'reversePath'>;
type ConfigurationEntry = { pending: number; released: boolean; completion: Promise<void> };
type ConfigurationOperation<Result> = () => Promise<Result>;
type StructureCheck = (current: readonly VirtualFolder[]) => void;
interface MetadataDrainAdmission {
  run<Result>(operation: () => Result): Result;
  release(): void;
}

export interface LibraryMediaPathRequest {
  Name: string | null;
  Path?: string | null;
  PathInfo?: LibraryMediaPath | null;
}

interface LibraryConfigurationOptions {
  programDataPath: string;
  metadataPath?: string | null;
  fileSystem: ConfigurationFileSystem;
  optionsStore: ConfigurationOptionStore;
  configuration?: ServerConfigurationValues;
  configurationStore?: Pick<ServerConfigurationStore, 'updateContentTypes'> | null;
  users?: Pick<UserService, 'replaceLibraryPreferences'>;
  mediaAssets: MetadataImageAssets;
  lifecycle: {
    readonly isScanRunning: boolean;
    validateTopLibraryFolders(options?: { removeRoot?: boolean }): unknown;
  };
  monitor: { start(): unknown; stop(): unknown };
  host: ConfigurationHost;
  refreshes?: { getRefreshProgress(id: string): number | null | undefined };
  refreshQueue?: () => ReadonlySet<string>;
  queueLibraryScan(): unknown;
  invalidateDirectory?(filename: string): unknown;
  sleep?(milliseconds: number): Promise<unknown>;
  runBackground?(operation: ConfigurationOperation<unknown>): unknown;
  admitMetadataDrain?(): MetadataDrainAdmission;
  onError?(error: unknown): unknown;
}

interface VirtualFolder {
  Name: string;
  Locations: string[];
  CollectionType: CollectionTypeOption | null;
  LibraryOptions: LibraryOptions | null;
  ItemId: string | null;
  PrimaryImageItemId: string | null;
  RefreshProgress: number | null;
  RefreshStatus: 'Active' | 'Queued' | 'Idle' | null;
}

export interface LibraryConfigurationAdmission {
  initialize(): Promise<void>;
  addVirtualFolder(name: unknown, type: CollectionTypeOption | null, options: LibraryOptions, refreshLibrary?: boolean): Promise<void>;
  removeVirtualFolder(name: unknown, refreshLibrary?: boolean): Promise<void>;
  removeMediaPath(name: unknown, mediaPath: unknown): Promise<void>;
  getVirtualFolders(includeRefreshState?: boolean): Promise<VirtualFolder[]>;
  release(): void;
}

const contained = (root: string, candidate: string) => {
  const relative = path.relative(path.toNamespacedPath(root), path.toNamespacedPath(candidate));
  return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};
const fileCode = (error: unknown) => failureProperty(error, 'code');
const absentCodes = new Set<unknown>(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'not-found', 'not-directory',
  'unmapped-path', 'invalid-path', 'permission-denied', 'authentication-required']);
const deniedCodes = new Set<unknown>(['EACCES', 'EPERM', 'permission-denied']);
const missingComponent = (error: unknown) => fileCode(error) === 'ENOENT' || fileCode(error) === 'ENOTDIR';
const absent = (error: unknown) => absentCodes.has(fileCode(error));
const unsafeLink = (error: unknown) => {
  const reason = (value: unknown) => failureProperty(failureProperty(value, 'details'), 'reason');
  return reason(error) === 'link' || reason(failureProperty(error, 'cause')) === 'link';
};
const linkFailure = (error: unknown) => Object.assign(libraryError(501, 'Library configuration must not traverse symbolic links or junctions.'), { cause: error });
const rejectUnsafeLink = (error: unknown): never => { throw unsafeLink(error) ? linkFailure(error) : error; };
const validLibrarySegment = (name: unknown): name is string => typeof name === 'string' && clrTrim(name) !== ''
  && !name.includes('\0') && path.basename(name) === name && name !== '.' && name !== '..'
  && (path.sep !== '\\' || !/[. ]$/u.test(name));
const validNewLibraryName = (name: string) => validLibrarySegment(name)
  && !/[<>:"/\\|?*\x00-\x1f]/u.test(name) && !/[. ]$/u.test(name);

function propertyOwner<Value>(value: Value, property: string): NonNullable<Value> {
  if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading '${property}')`);
  return value;
}

/** Native library configuration files are instance state; media existence is
 * observed exclusively through the configured state/VFS asset source. */
export class LibraryConfigurationService {
  #tail: Promise<unknown> = Promise.resolve();
  #closed = false;
  #background = new Set<Promise<unknown>>();
  #operations = new Map<LibraryConfigurationAdmission, ConfigurationEntry>();
  #monitorGeneration = 0;
  #closing?: Promise<void>;
  declare readonly options: LibraryConfigurationOptions;
  declare readonly programDataPath: string;
  declare readonly optionsStore: ConfigurationOptionStore;
  declare readonly configurationStore: LibraryConfigurationOptions['configurationStore'];
  declare readonly mediaAssets: MetadataImageAssets;
  declare readonly lifecycle: LibraryConfigurationOptions['lifecycle'];
  declare readonly monitor: LibraryConfigurationOptions['monitor'];
  declare readonly host: ConfigurationHost;
  declare readonly refreshes: LibraryConfigurationOptions['refreshes'];
  declare readonly refreshQueue: NonNullable<LibraryConfigurationOptions['refreshQueue']>;
  declare readonly queueLibraryScan: LibraryConfigurationOptions['queueLibraryScan'];
  declare readonly invalidateDirectory: NonNullable<LibraryConfigurationOptions['invalidateDirectory']>;
  declare readonly sleep: NonNullable<LibraryConfigurationOptions['sleep']>;
  declare readonly fileSystem: ConfigurationFileSystem;
  declare readonly runBackground: NonNullable<LibraryConfigurationOptions['runBackground']>;
  declare readonly admitMetadataDrain: NonNullable<LibraryConfigurationOptions['admitMetadataDrain']>;
  declare readonly onError: NonNullable<LibraryConfigurationOptions['onError']>;
  declare readonly root: string;
  declare readonly locationComparer: Intl.Collator;

  constructor(options: LibraryConfigurationOptions) {
    if (options === undefined) throw new TypeError('Library configuration requires instance state, VFS access and top-level lifecycle owners.');
    const { programDataPath, optionsStore, configurationStore, mediaAssets,
      lifecycle, monitor, host, refreshes, refreshQueue = () => new Set<string>(), queueLibraryScan,
      invalidateDirectory = () => {}, sleep = delay, fileSystem, runBackground = operation => Promise.resolve().then(operation),
      admitMetadataDrain = () => ({ run: operation => operation(), release() {} }), onError = () => {} } = options;
    if (!path.isAbsolute(programDataPath ?? '') || !optionsStore || !mediaAssets || !lifecycle || !monitor || !host
      || typeof queueLibraryScan !== 'function') throw new TypeError('Library configuration requires instance state, VFS access and top-level lifecycle owners.');
    Object.assign(this, { options, programDataPath: path.resolve(programDataPath), optionsStore, configurationStore,
      mediaAssets, lifecycle, monitor, host, refreshes, refreshQueue, queueLibraryScan, invalidateDirectory, sleep, fileSystem, runBackground, admitMetadataDrain, onError });
    this.root = path.join(this.programDataPath, 'root', 'default');
    this.locationComparer = new Intl.Collator(undefined, { sensitivity: 'variant' });
  }
  get configuration(): ServerConfigurationValues { const { configuration = {} } = this.options; return configuration; }
  #enqueue<Result>(operation: ConfigurationOperation<Result>): Promise<Result> {
    if (this.#closed) return Promise.reject(libraryError(503, 'Library configuration is closing.'));
    let admission;
    try { admission = this.admitMetadataDrain(); }
    catch (error) { return Promise.reject(error); }
    return admission.run(() => this.#append(operation)).finally(() => admission.release());
  }
  #append<Result>(operation: ConfigurationOperation<Result>): Promise<Result> {
    const result = this.#tail.then(operation); this.#tail = result.catch(() => {}); return result;
  }
  #change<Result>(check: StructureCheck | undefined, operation: ConfigurationOperation<Result>) {
    if (!check) return this.#enqueue(operation);
    // Read again inside this operation's queue slot, before stopping the
    // monitor or touching files. Match the complete VirtualFolders response.
    return this.#enqueue(async () => {
      check(await this.#getVirtualFolders(true));
      return operation();
    });
  }
  admitOperation(): LibraryConfigurationAdmission {
    if (this.#closed) throw libraryError(503, 'Library configuration is closing.');
    const metadataAdmission = this.admitMetadataDrain();
    const completion = Promise.withResolvers<void>();
    const entry: ConfigurationEntry = { pending: 0, released: false, completion: completion.promise };
    const finish = () => {
      if (!entry.released || entry.pending) return;
      this.#operations.delete(admission); metadataAdmission.release(); completion.resolve();
    };
    const run = <Result>(operation: ConfigurationOperation<Result>): Promise<Result> => {
      if (entry.released) return Promise.reject(libraryError(503, 'Library configuration admission is released.'));
      entry.pending++;
      return metadataAdmission.run(() => this.#append(operation)).finally(() => { entry.pending--; finish(); });
    };
    const admission: LibraryConfigurationAdmission = {
      initialize: () => run(() => this.#initialize()),
      addVirtualFolder: (name, collectionType, options, refreshLibrary = false) => run(() => this.#addVirtualFolder(name, collectionType, options, refreshLibrary)),
      removeVirtualFolder: (name, refreshLibrary = false) => run(() => this.#removeVirtualFolder(name, refreshLibrary)),
      removeMediaPath: (name, mediaPath) => run(() => this.#removeMediaPath(name, mediaPath)),
      getVirtualFolders: (includeRefreshState = false) => run(() => this.#getVirtualFolders(includeRefreshState)),
      release: () => {
        entry.released = true; finish();
      }
    };
    Object.freeze(admission);
    this.#operations.set(admission, entry);
    return admission;
  }
  #statePath(filename: string) { return this.#resolveStatePath(filename).catch(rejectUnsafeLink); }
  async #resolveStatePath(filename: string) {
    if (!path.isAbsolute(filename) || !contained(this.root, filename)) throw libraryError(501, 'Library configuration must remain in the isolated libraries root.');
    const stateRoot = await this.fileSystem.realpath(this.programDataPath);
    const libraryRoot = await this.fileSystem.realpath(this.root).catch(error => {
      if (fileCode(error) === 'ENOENT') return path.join(stateRoot, 'root', 'default'); throw error;
    });
    if (!contained(stateRoot, libraryRoot)) throw libraryError(501, 'The libraries root escapes the isolated instance.');
    let ancestor = filename;
    while (true) {
      try {
        const actual = await this.fileSystem.realpath(ancestor);
        if (!contained(stateRoot, actual) || contained(this.root, ancestor) && !contained(libraryRoot, actual)) throw libraryError(501, 'Library configuration traverses an external link or junction.');
        return filename;
      } catch (error) {
        if (!missingComponent(error) || ancestor === this.programDataPath) throw error;
        try {
          // realpath reports ENOENT for a dangling link even though the link
          // itself exists.  Do not treat that as a missing path component:
          // the next write would otherwise follow it outside instance state.
          await this.fileSystem.lstat(ancestor);
          throw libraryError(501, 'Library configuration traverses an unresolved link or reparse point.');
        } catch (linkError) {
          if (!missingComponent(linkError)) throw linkError;
        }
        ancestor = path.dirname(ancestor);
      }
    }
  }
  async #initialize() {
    await this.fileSystem.mkdir(await this.#statePath(this.root), { recursive: true });
    await this.#statePath(this.root);
  }
  initialize() { return this.#enqueue(() => this.#initialize()); }
  async #directoryExists(filename: string) {
    try { return (await this.fileSystem.stat(filename)).isDirectory(); }
    catch (error) { if (absent(error)) return false; throw error; }
  }
  async #mediaDirectoryExists(identity: unknown) {
    if (typeof identity !== 'string' || !identity || identity.includes('\0')) return false;
    try { return (await this.mediaAssets.stat(identity)).kind === 'directory'; }
    catch (error) { if (absent(error)) return false; throw error; }
  }
  async #fileExists(filename: string) {
    try { return (await this.fileSystem.stat(await this.#statePath(filename))).isFile(); }
    catch (error) { if (absent(error)) return false; throw error; }
  }
  async #virtualDirectory(name: unknown) {
    if (!validLibrarySegment(name)) {
      throw libraryError(404, 'The media collection does not exist.');
    }
    if (process.platform !== 'win32' && /[\\:]/u.test(name)) {
      throw new StorageError('invalid-path', 'The library name contains a reserved path character.');
    }
    return this.#statePath(path.join(this.root, name));
  }
  async #resolveShortcut(filename: string) {
    const raw = decodeNativeText(await this.fileSystem.readFile(await this.#statePath(filename)));
    const identity = /[\\/]$/u.test(raw) && raw.length > imagePathApi(raw).parse(raw).root.length ? raw.slice(0, -1) : raw;
    return this.optionsStore.expandPath(identity);
  }
  async *#shortcutFiles(directory: string, recursive = false) {
    const pending = [{ directory, ancestors: new Set<string>() }];
    for (let index = 0; index < pending.length; index++) {
      const entry = pending[index]; let current, actual, files;
      try {
        current = await this.#statePath(entry.directory);
        actual = await this.fileSystem.realpath(current);
        files = await this.fileSystem.readdir(current, { withFileTypes: true });
      } catch (error) {
        if (unsafeLink(error)) throw linkFailure(error);
        if (deniedCodes.has(fileCode(error))) continue;
        throw error;
      }
      if (entry.ancestors.has(actual)) throw libraryError(501, 'Library shortcut traversal contains a directory cycle.');
      const ancestors = new Set(entry.ancestors); ancestors.add(actual);
      for (const file of files) {
        const filename = path.join(current, file.name);
        let isDirectory = file.isDirectory();
        if (file.isSymbolicLink()) {
          try { isDirectory = await this.#directoryExists(await this.#statePath(filename)); }
          catch (error) { if (deniedCodes.has(fileCode(error))) continue; throw error; }
        }
        if (isDirectory) { if (recursive) pending.push({ directory: filename, ancestors }); }
        else if (/\.mblink$/iu.test(file.name)) yield filename;
      }
    }
  }
  // Read the configured shortcuts directly. Looking up virtual folders here
  // would re-enter item resolution while a scan is checking ignore rules.
  async getLibraryRootPaths() {
    if (!await this.#directoryExists(this.root)) return [];
    const roots = [];
    const entries = await this.fileSystem.readdir(await this.#statePath(this.root), { withFileTypes: true }).catch(rejectUnsafeLink);
    for (const entry of entries) {
      const directory = path.join(this.root, entry.name);
      if (!await this.#directoryExists(directory)) continue;
      for await (const shortcut of this.#shortcutFiles(directory)) {
        try { roots.push(await this.#resolveShortcut(shortcut)); }
        catch (error) { this.onError(error); }
      }
    }
    return roots;
  }
  async #syncLibraryOptionsToLocations(directory: string, options: LibraryOptions) {
    const root = await this.host.getUserRootFolder();
    return this.host.withCachedChildren(root, async children => {
    const locations = [];
    for await (const filename of this.#shortcutFiles(directory)) {
      try { locations.push(await this.#resolveShortcut(filename)); }
      catch (error) { try { this.onError(error); } catch { /* Reporting cannot change location synchronization. */ } }
    }
    locations.sort(this.locationComparer.compare);
    const item = await children.firstByPath(directory);
    if (item) await this.optionsStore.bind(item.Id, directory);
    if (locations.length > 0) {
      const current = propertyOwner(options.PathInfos, 'length');
      if (locations.length !== current.length) {
        const infos = [...current];
        for (const location of locations) if (!infos.some(info => propertyOwner(info, 'Path').Path === location)) infos.push({ Path: location });
        options.PathInfos = infos;
      }
    }
    });
  }
  async #removeContentTypeOverrides(identity: string) {
    const values = this.configuration.ContentTypes === undefined ? [] : this.configuration.ContentTypes;
    const matches = (entry: ContentTypeOverride | null) => {
      const { Name } = propertyOwner(entry, 'Name');
      return Name == null || clrTrim(Name) === ''
        || nativeFileSystemPathsEqual(identity, Name) || nativeContainsSubPath(Name, identity);
    };
    const remove = propertyOwner(values, 'filter').filter(matches);
    if (!remove.length) return;
    if (!this.configurationStore) throw libraryError(501, 'Native server configuration persistence is unavailable.');
    await this.configurationStore.updateContentTypes(entries => entries.filter(entry => !matches(entry)));
  }
  async #shortcut(directory: string, info: LibraryMediaPath | null) {
    const identity = propertyOwner(propertyOwner(info, 'Path').Path, 'replace');
    let basename = nativeFileNameWithoutExtension(identity).replace(/["<>|\x00-\x1f:*?\\/]/gu, '').trim();
    let filename = path.join(directory, basename + '.mblink');
    while (await this.#fileExists(filename)) { basename += '1'; filename = path.join(directory, basename + '.mblink'); }
    const target = this.optionsStore.reversePath(identity);
    // Exclusive creation also prevents a link introduced after #statePath
    // validation from being followed by the final write.
    await this.fileSystem.writeFile(await this.#statePath(filename), target, { flag: 'wx' });
    await this.invalidateDirectory(filename);
    await this.#removeContentTypeOverrides(identity);
  }
  #runInBackground(operation: ConfigurationOperation<unknown>) {
    const task = Promise.resolve().then(() => this.runBackground(operation)).catch(error => {
      try { this.onError(error); } catch { /* Background reporting cannot undo the configured library. */ }
    }).finally(() => this.#background.delete(task));
    this.#background.add(task);
  }
  async #stopMonitor() {
    const generation = ++this.#monitorGeneration;
    await this.monitor.stop();
    return generation;
  }
  async #restartMonitor(generation: number) {
    if (generation !== this.#monitorGeneration || this.lifecycle.isScanRunning) return;
    await this.monitor.start();
  }
  async #queueScanOrRestart(generation: number) {
    let queued = false;
    await withCleanup(async () => { await this.queueLibraryScan(); queued = true; },
      [() => !queued && this.#restartMonitor(generation)], 'Library scan queueing and monitor recovery failed.');
  }
  #finishPathChange(refreshLibrary: boolean, generation: number) {
    this.#runInBackground(async () => {
      if (refreshLibrary) await this.#queueScanOrRestart(generation);
      else { await this.sleep(1000); await this.#restartMonitor(generation); }
    });
  }
  async #finishFolderChange(generation: number, refreshLibrary: boolean, validate: () => unknown) {
    await validate();
    if (refreshLibrary) {
      if (!this.lifecycle.isScanRunning) this.#runInBackground(() => this.#queueScanOrRestart(generation));
    } else {
      await this.sleep(1000);
      if (generation === this.#monitorGeneration) await this.monitor.start();
    }
  }
  addVirtualFolder(name: unknown, collectionType: CollectionTypeOption | null, options: LibraryOptions, refreshLibrary = false, check?: StructureCheck) {
    return this.#change(check, () => this.#addVirtualFolder(name, collectionType, options, refreshLibrary));
  }
  async #addVirtualFolder(requestedName: unknown, collectionType: CollectionTypeOption | null, options: LibraryOptions, refreshLibrary: boolean) {
    const invalid = invalidResumeField(options, this.configuration);
    if (invalid) throw libraryError(400, `Invalid library option ${invalid}.`);
    if (typeof requestedName !== 'string' || clrTrim(requestedName) === '') throw libraryError(400, 'The library name is required.');
    let name = clrTrim(requestedName).replace(/["<>|\x00-\x1f:*?\\/]/gu, ' ');
    const original = name; let number = 1, directory = path.join(this.root, name);
    while (await this.#directoryExists(directory)) { name = original + ++number; directory = path.join(this.root, name); }
    // Library directory names are part of the transferable instance state.
    // Reject names whose file namespace cannot be reopened by a supported
    // target platform, before publishing options or changing any files.
    if (clrTrim(name) === '' || /[. ]$/u.test(name)) throw libraryError(400, 'The library name must be portable across supported platforms.');
    const pathInfos = options.PathInfos;
    if (pathInfos != null) for (const info of pathInfos) {
      if (!await this.#mediaDirectoryExists(propertyOwner(info, 'Path').Path)) throw libraryError(400, 'The specified media path does not exist.');
    }
    await this.#statePath(directory);
    const generation = await this.#stopMonitor();
    try {
      await this.fileSystem.mkdir(await this.#statePath(directory), { recursive: true });
      if (collectionType != null) await this.fileSystem.writeFile(await this.#statePath(path.join(directory,
        String(collectionType).toLowerCase() + '.collection')), '', { flag: 'wx' });
      await this.optionsStore.save(directory, options);
      if (pathInfos != null) for (const value of pathInfos) {
        const info = propertyOwner(value, 'Path');
        if (typeof info.Path !== 'string' || clrTrim(info.Path) === '') throw libraryError(400, 'A media path is required.');
        if (!await this.#mediaDirectoryExists(info.Path)) throw libraryError(404, 'The media path does not exist.');
        await this.#shortcut(directory, info);
      }
      await this.invalidateDirectory(directory);
    } finally {
      await this.#finishFolderChange(generation, refreshLibrary, () => this.lifecycle.validateTopLibraryFolders());
    }
  }
  addMediaPath(name: unknown, info: LibraryMediaPath | null | undefined) {
    return this.#enqueue(() => this.#addMediaPath(name, info));
  }
  async #addMediaPath(name: unknown, info: LibraryMediaPath | null | undefined) {
    if (info == null || typeof info.Path !== 'string' || clrTrim(info.Path) === '') throw libraryError(400, 'A media path is required.');
    if (!await this.#mediaDirectoryExists(info.Path)) throw libraryError(404, 'The media path does not exist.');
    const directory = await this.#virtualDirectory(name);
    await this.#shortcut(directory, info);
    const options = await this.optionsStore.get(directory);
    if (options.PathInfos == null) throw new TypeError('options.PathInfos is not iterable');
    options.PathInfos = [...options.PathInfos, info];
    await this.#syncLibraryOptionsToLocations(directory, options);
    await this.optionsStore.save(directory, options);
  }
  addMediaPathFromRequest(request: LibraryMediaPathRequest, refreshLibrary = false, check?: StructureCheck) {
    return this.#change(check, async () => {
      const generation = await this.#stopMonitor();
      try {
        const info = request.PathInfo ?? (request.Path != null ? { Path: request.Path } : null);
        if (info == null) throw libraryError(400, "PathInfo and Path can't both be null.");
        await this.#addMediaPath(request.Name, info);
      } finally { this.#finishPathChange(refreshLibrary, generation); }
    });
  }
  updateMediaPath(name: unknown, info: unknown, check?: StructureCheck) {
    return this.#change(check, async () => {
      if (info == null) throw libraryError(400, 'A media path is required.');
      const directory = await this.#virtualDirectory(name), options = await this.optionsStore.get(directory);
      // The native manager only uses the supplied value for its null gate.
      await this.#syncLibraryOptionsToLocations(directory, options);
      await this.optionsStore.save(directory, options);
    });
  }
  removeMediaPath(name: unknown, mediaPath: unknown) {
    return this.#enqueue(() => this.#removeMediaPath(name, mediaPath));
  }
  async #removeMediaPath(name: unknown, mediaPath: unknown) {
    if (typeof mediaPath !== 'string' || mediaPath === '') throw libraryError(400, 'A media path is required.');
    const directory = await this.#virtualDirectory(name);
    if (!await this.#directoryExists(directory)) throw libraryError(404, 'The media collection does not exist.');
    for await (const filename of this.#shortcutFiles(directory, true)) {
      if (ordinalIgnoreCaseKey(await this.#resolveShortcut(filename)) !== ordinalIgnoreCaseKey(mediaPath)) continue;
      await this.fileSystem.unlink(await this.#statePath(filename));
      await this.invalidateDirectory(filename);
      break;
    }
    const options = await this.optionsStore.get(directory);
    options.PathInfos = propertyOwner(options.PathInfos, 'filter').filter(info => propertyOwner(info, 'Path').Path !== mediaPath);
    await this.optionsStore.save(directory, options);
  }
  removeMediaPathAndRefresh(name: unknown, mediaPath: unknown, refreshLibrary = false, check?: StructureCheck) {
    return this.#change(check, async () => {
      if (typeof name !== 'string' || clrTrim(name) === '' || typeof mediaPath !== 'string' || clrTrim(mediaPath) === '') {
        throw libraryError(400, 'The library name and media path are required.');
      }
      const generation = await this.#stopMonitor();
      try { await this.#removeMediaPath(name, mediaPath); }
      finally { this.#finishPathChange(refreshLibrary, generation); }
    });
  }
  renameVirtualFolder(name: unknown, newName: unknown, refreshLibrary = false, check?: StructureCheck) {
    return this.#change(check, async () => {
      if (typeof name !== 'string' || clrTrim(name) === '' || typeof newName !== 'string' || clrTrim(newName) === '') {
        throw libraryError(400, 'The current and new library names are required.');
      }
      if (!validNewLibraryName(newName)) return { status: 400, body: 'The new name is not a valid library name.' };
      const newPath = await this.#statePath(path.join(this.root, newName));
      if (!validLibrarySegment(name)) return { status: 404, body: 'The media collection does not exist.' };
      const currentPath = await this.#statePath(path.join(this.root, name));
      if (!await this.#directoryExists(currentPath)) return { status: 404, body: 'The media collection does not exist.' };
      const sameNameIgnoringCase = ordinalIgnoreCaseKey(currentPath) === ordinalIgnoreCaseKey(newPath);
      if (currentPath !== newPath && await this.#directoryExists(newPath)) {
        // A case-insensitive volume lists one entry for both spellings. A
        // case-sensitive volume can contain two independent libraries.
        const names = sameNameIgnoringCase && await this.fileSystem.readdir(await this.#statePath(this.root)).catch(rejectUnsafeLink);
        if (!sameNameIgnoringCase || names && names.includes(name) && names.includes(newName)) {
          return { status: 409, body: `The media library already exists at ${newPath}.` };
        }
      }
      const root = await this.host.getUserRootFolder();
      const type = 'MediaBrowser.Controller.Entities.CollectionFolder';
      const old = await this.host.withCachedChildren(root, children => children.firstByPath(currentPath, type));
      const folderId = (directory: string) => getNewItemId(directory, type, { programDataPath: this.programDataPath,
        enableCaseSensitiveItemIds: Boolean(this.configuration.EnableCaseSensitiveItemIds) });
      const previous = { Name: old?.Name ?? path.basename(currentPath), Id: old?.Id ?? folderId(currentPath) };
      const next = { Name: path.basename(newPath), Id: folderId(newPath) };
      const generation = await this.#stopMonitor();
      try {
        if (sameNameIgnoringCase) {
          const temporary = await this.#statePath(path.join(this.root, randomUUID().replaceAll('-', '')));
          await this.fileSystem.rename(await this.#statePath(currentPath), temporary);
          try { await this.fileSystem.rename(temporary, await this.#statePath(newPath)); }
          catch (error) {
            try { await this.fileSystem.rename(temporary, await this.#statePath(currentPath)); }
            catch (rollback) { throw new AggregateError([error, rollback], 'The library rename and its rollback failed.'); }
            throw error;
          }
        } else {
          await this.fileSystem.rename(await this.#statePath(currentPath), await this.#statePath(newPath));
        }
        await this.options.users?.replaceLibraryPreferences(previous, next, collectionType(old), this.options);
      } finally {
        try { await this.optionsStore.clear(); }
        finally {
          if (refreshLibrary) this.#runInBackground(async () => {
            let queuedScan = false;
            try {
              await this.lifecycle.validateTopLibraryFolders({ removeRoot: true });
              const root = await this.host.getUserRootFolder();
              const folder = await this.host.withCachedChildren(root, children => children.firstByPath(newPath));
              await this.host.clearIgnoreRuleCache();
              if (folder && String(folder.NativeType ?? folder.Type ?? '').split('.').at(-1) === 'CollectionFolder') {
                await this.host.refreshPhysicalFolders(folder);
              } else { await this.queueLibraryScan(); queuedScan = true; }
              await this.host.clearIgnoreRuleCache();
            } finally {
              if (!queuedScan) await this.#restartMonitor(generation);
            }
          });
          else this.#finishPathChange(false, generation);
        }
      }
      return { status: 204 };
    });
  }
  updateLibraryOptions(id: unknown, requested: LibraryOptions | null, { emby = false, embyWeb = false } = {}, check?: StructureCheck) {
    return this.#change(check, () => this.host.withCollectionFolder(id, async item => {
      if (!item) return false;
      const directory = await this.#statePath(propertyOwner(item.Path, 'Path')), current = await this.optionsStore.bind(item.Id, directory);
      // Keep the initial options during shortcut creation. Duplicate new paths
      // each create their own shortcut; partial failures retain earlier files.
      const options = propertyOwner(requested, 'PathInfos');
      // The Web editor always sends true for this flag, even on dismiss. It has no control for it.
      if (embyWeb) options.EnableInternetProviders = current.EnableInternetProviders;
      if (!Object.hasOwn(options, 'ExcludeFromSearch') && current.ExcludeFromSearch) options.ExcludeFromSearch = true;
      // Emby reads the effective values and echoes them on every save. Only
      // promote a previously inherited field when its value actually changed.
      const inherited = { ...resumeDefaults, ...resumeOverrides(this.configuration) };
      for (const key of resumeFields) {
        if (!Object.hasOwn(options, key) && current[key] != null) options[key] = current[key];
        else if (options[key] == null || (emby && current[key] == null && options[key] === inherited[key])) delete options[key];
      }
      const invalid = invalidResumeField(options, this.configuration);
      if (invalid) throw libraryError(400, `Invalid library option ${invalid}.`);
      if (options.PathInfos == null) throw new TypeError('requested.PathInfos is not iterable');
      for (const info of options.PathInfos) {
        if (propertyOwner(current.PathInfos, 'some').some(existing => propertyOwner(existing, 'Path').Path === info?.Path)) continue;
        await this.#shortcut(directory, info);
      }
      await this.optionsStore.save(directory, options);
      return true;
    }));
  }
  removeVirtualFolder(name: unknown, refreshLibrary = false, check?: StructureCheck) {
    return this.#change(check, () => this.#removeVirtualFolder(name, refreshLibrary));
  }
  async #removeVirtualFolder(name: unknown, refreshLibrary: boolean) {
    if (typeof name !== 'string' || clrTrim(name) === '') throw libraryError(400, 'The library name is required.');
    const directory = await this.#virtualDirectory(name);
    if (!await this.#directoryExists(directory)) throw libraryError(404, 'The media folder does not exist.');
    const generation = await this.#stopMonitor();
    try {
      await this.fileSystem.rm(await this.#statePath(directory), { recursive: true });
      await this.invalidateDirectory(directory);
    } finally {
      await this.#finishFolderChange(generation, refreshLibrary, async () => {
        await this.optionsStore.clear();
        if (refreshLibrary) await this.lifecycle.validateTopLibraryFolders({ removeRoot: true });
      });
    }
  }
  getVirtualFolders(includeRefreshState = false) {
    return this.#enqueue(() => this.#getVirtualFolders(includeRefreshState));
  }
  async #getVirtualFolders(includeRefreshState: boolean) {
    const root = await this.host.getUserRootFolder();
    return this.host.withCachedChildren(root, async children => {
    const refreshQueue = includeRefreshState ? this.refreshQueue() : null;
    const directories = await this.fileSystem.readdir(await this.#statePath(this.root), { withFileTypes: true }).catch(rejectUnsafeLink);
    const result: VirtualFolder[] = [];
    for (const entry of directories) {
      const directory = path.join(this.root, entry.name);
      if (!await this.#directoryExists(directory)) continue;
      await this.#statePath(directory);
      const files = await this.fileSystem.readdir(directory, { withFileTypes: true }).catch(rejectUnsafeLink);
      const locations: string[] = []; let collectionType: VirtualFolder['CollectionType'] = null;
      for (const file of files) if (!file.isDirectory()) {
        const filename = path.join(directory, file.name);
        if (/\.mblink$/iu.test(file.name)) {
          try {
            locations.push(await this.#resolveShortcut(filename));
          } catch (error) { try { this.onError(error); } catch { /* Reporting cannot change the folder listing. */ } }
        }
        if (collectionType == null && /\.collection$/iu.test(file.name)) collectionType = parseCollectionTypeOption(nativeFileNameWithoutExtension(file.name));
      }
      locations.sort(this.locationComparer.compare);
      const item = await children.firstByPath(directory);
      let options: VirtualFolder['LibraryOptions'] = null;
      let itemId = null, primaryImageItemId = null, progress = null, status: VirtualFolder['RefreshStatus'] = null;
      if (item) {
        itemId = idKey(item.Id); options = await this.optionsStore.bind(item.Id, directory);
        if ((item.ImageInfos ?? []).some(image => image.Type === 'Primary' || image.Type === 0)) primaryImageItemId = itemId;
        if (refreshQueue) {
          const roots = item.Type === 'CollectionFolder' ? item.PhysicalFolderIds ?? [] : [item.Id];
          progress = activeFolderProgress(roots, id => this.refreshes?.getRefreshProgress(id));
          status = progress != null ? 'Active' : refreshQueue.has(itemId) ? 'Queued' : 'Idle';
        }
      }
      result.push({ Name: entry.name, Locations: locations, CollectionType: collectionType, LibraryOptions: options,
        ItemId: itemId, PrimaryImageItemId: primaryImageItemId, RefreshProgress: progress, RefreshStatus: status });
    }
    return result;
    });
  }
  close() {
    this.#closed = true;
    return this.#closing ??= this.#drain();
  }
  async #drain() {
    // Admitted operations may enqueue their first configuration write after
    // closure starts, so capture the tail only after their admissions release.
    while (this.#operations.size) await Promise.all([...this.#operations.values()].map(entry => entry.completion));
    await this.#tail;
    while (this.#background.size) await Promise.all(this.#background);
  }
}
