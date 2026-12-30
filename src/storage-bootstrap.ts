import * as fs from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { Readable } from 'node:stream';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from './storage/index.js';
import { StorageFileSystem } from './storage/files.js';
import { StorageError, waitForStorageRead } from './storage/errors.js';
import { isMountCaseInsensitive } from './storage/vfs.js';
import { assertPortableMountStorageConfiguration } from './storage/portable-mount-contract.js';
import { isWithin, joinPath, normalizePath } from './storage/paths.js';
import { parseSourceUri } from './storage/uri.js';
import { matroskaProxySelection, streamProxyProfiles, type MatroskaProxyInfo, type MatroskaProxySelection, type ProxyProfile } from './playback/stream-proxy.js';
import { openCredentials, type Credentials } from './storage/credentials.js';
import { describeConnection, instanceScope, secretNames } from './storage/instance-settings.js';
import { managedConfiguration, managementView, restoreCredentials } from './storage/management.js';
import { failureProperty, operationFailure, withCleanup } from './core/operation-failure.js';
import { writePrivateJson } from './core/private-json.js';
import type { BigIntStats, Stats } from 'node:fs';
import type {
  MountCapabilityDeclaration, StorageAdapter, StorageFactoryContext, StorageInstanceSettings, StorageReadHandle, StorageReadOptions,
  StorageReadSnapshot, StorageRenameOptions, StorageRequest, StorageResponseHandle, StorageResponseOptions
} from './storage/contracts.js';
import type { IdentityPrefix } from './storage/identity-mapping.js';
import type { StorageMountDefinition } from './storage/vfs.js';

type StoragePurpose = 'library' | 'metadata' | 'application';
type ConfiguredPrefix = IdentityPrefix & { purpose?: StoragePurpose };
type ConfiguredMount = StorageMountDefinition & { returnAccess?: string };
type ConfigurationRecord = Record<string, unknown>;

export interface StorageConfiguration {
  instances: { id: string; type: string; config: ConfigurationRecord; credentials?: Credentials }[];
  mounts: ConfiguredMount[];
  prefixes: ConfiguredPrefix[];
  bindings?: { itemId: string; accessPath: string }[];
  ignorePrefixes?: ConfiguredPrefix[];
  streamProxy?: string;
  streamProxies?: ProxyProfile[];
  matroskaProxy?: MatroskaProxySelection;
}

type PathBinding = Omit<ConfiguredPrefix, 'accessRoot'> & {
  instanceId: string;
  root?: string;
  capabilities: MountCapabilityDeclaration;
};

// Changing permissions must not reset routing, but never carry a redirect across a change of source.
function reboundMount(path: string, value: PathBinding, before?: ConfiguredMount): ConfiguredMount {
  const { instanceId, root = '/', capabilities } = value;
  const same = before?.instanceId === instanceId && normalizePath(before.root ?? '/') === normalizePath(root);
  return { path, instanceId, root, capabilities, ...(same && before.streamDelivery && { streamDelivery: before.streamDelivery }) };
}

export interface StorageExtension {
  type: string;
  instanceSettings?: StorageInstanceSettings;
  create(config: unknown, options: StorageFactoryContext): unknown;
  defaults?: ReadonlyArray<Omit<IdentityPrefix, 'accessRoot' | 'returnAccess'> & {
    id: string;
    config: ConfigurationRecord;
    capabilities: MountCapabilityDeclaration;
    returnAccess?: string;
  }>;
}

interface ExtensionAdmission {
  isAdmitted(): boolean;
}

interface StoragePluginCatalog {
  entries(kind: 'storage'): StorageExtension[];
}

interface StoragePluginHost extends StoragePluginCatalog {
  directory: string;
  onError(error: unknown): unknown;
  bind(kind: 'storage', install: (extension: StorageExtension, id: string, admission?: ExtensionAdmission) =>
    Promise<() => Promise<void>>): unknown;
  subscribe(listener: () => unknown): () => unknown;
}

interface GenerationReaders {
  vfs: VirtualFileSystem;
  reads: Set<Promise<void>>;
  io: Set<Promise<void>>;
}

type PinnedReadMethod = 'openRead' | 'openReadSnapshot' | 'openResponse';
type PinnedReadOptions = StorageReadOptions | StorageResponseOptions | StorageRequest;
type PinnedReadHandle = StorageReadHandle | StorageReadSnapshot | StorageResponseHandle;

interface PinnedRead {
  (owner: GenerationReaders, method: 'openRead', filename: string, options?: StorageReadOptions): Promise<StorageReadHandle>;
  (owner: GenerationReaders, method: 'openReadSnapshot', filename: string, options?: StorageRequest): Promise<StorageReadSnapshot | undefined>;
  (owner: GenerationReaders, method: 'openResponse', filename: string, options?: StorageResponseOptions): Promise<StorageResponseHandle>;
}

interface StorageBuildOptions {
  extensions: ReadonlyMap<string, StorageExtension>;
  extensionAdmissions?: ReadonlyMap<string, ExtensionAdmission>;
  configurationFile?: string;
  portableMountContract?: unknown;
  tolerateUnavailable: boolean;
  strictType?: string;
  spoolRoot?: string | null;
  adapterOptions?: StorageFactoryContext;
  openPinnedRead?: PinnedRead;
  retainLazyStream?: (owner: GenerationReaders, stream: Readable) => void;
}

interface StorageChangeAdmission {
  release?(): unknown;
}

const clone = <Value>(value: Value): Value => structuredClone(value);
const object = (value: unknown): value is ConfigurationRecord => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = (value: unknown, keys: readonly string[]): value is ConfigurationRecord =>
  object(value) && Object.keys(value).every(key => keys.includes(key));
const writeCapabilities = ['create', 'replace', 'mkdir', 'delete', 'rename', 'atomicReplace', 'conditionalWrite'] as const;
function validate(configuration: unknown): asserts configuration is StorageConfiguration {
  if (!fields(configuration, ['instances','mounts','prefixes','bindings','ignorePrefixes','streamProxy','streamProxies','matroskaProxy'])) {
    throw new TypeError('Storage configuration requires instances, mounts and prefixes arrays.');
  }
  if (configuration.matroskaProxy !== undefined) {
    const selection = matroskaProxySelection(configuration.matroskaProxy);
    if (selection.mode === 'external' && (!Array.isArray(configuration.streamProxies) ||
      !configuration.streamProxies.some((entry: unknown) => object(entry) && entry.id === selection.profile))) {
      throw new TypeError('Choose a configured Matroska proxy profile.');
    }
  }
  const { instances, mounts, prefixes, bindings, ignorePrefixes } = configuration;
  if (!Array.isArray(instances) || !Array.isArray(mounts) || !Array.isArray(prefixes)
    || bindings !== undefined && !Array.isArray(bindings) || ignorePrefixes !== undefined && !Array.isArray(ignorePrefixes)) {
    throw new TypeError('Storage configuration requires instances, mounts and prefixes arrays.');
  }
  const ids = new Set<unknown>();
  const instanceDefinitions: unknown[] = instances;
  for (const instance of instanceDefinitions) {
    if (!fields(instance,['id','type','config','credentials']) || typeof instance.id !== 'string' || !instance.id || ids.has(instance.id)
      || instance.credentials !== undefined && (!object(instance.credentials) || !Object.values(instance.credentials).every(value => typeof value === 'string'))
      || typeof instance.type !== 'string' || !instance.type || !object(instance.config)) throw new TypeError('Each storage instance requires a unique id, type and configuration.');
    ids.add(instance.id);
  }
  const allPrefixes: unknown[] = [...prefixes, ...ignorePrefixes ?? []];
  for (const prefix of allPrefixes) {
    if (!fields(prefix,['identityRoot','accessRoot','style','caseSensitive','returnAccess','purpose'])
      || prefix.purpose !== undefined && prefix.purpose !== 'library' && prefix.purpose !== 'metadata' && prefix.purpose !== 'application') {
      throw new TypeError('Invalid storage path binding.');
    }
  }
  const itemBindings: unknown[] = bindings ?? [];
  for (const binding of itemBindings) if (!fields(binding,['itemId','accessPath'])) throw new TypeError('Invalid item access binding.');
  // The VFS and identity map validate paths, capabilities and prefix properties
  // as they publish definitions. This pass only checks the ordered references.
  const mountReferences: { instanceId: unknown; caseSensitive?: unknown }[] = mounts;
  for (const mount of mountReferences) {
    if (!ids.has(mount.instanceId)) throw new TypeError('A storage mount refers to an unknown instance.');
    if ('returnAccess' in mount && (typeof mount.returnAccess !== 'string' || !mount.returnAccess.trim())) throw new TypeError('Invalid mount return access plan.');
    if (mount.caseSensitive !== undefined && typeof mount.caseSensitive !== 'boolean') throw new TypeError('Mount caseSensitive must be a boolean.');
  }
}
function storageNamespace(definition: StorageConfiguration, registry: StorageRegistry,
  portableMountContract?: unknown, isInstanceAdmitted?: (id: string) => boolean) {
  const vfs = new VirtualFileSystem(registry, { isInstanceAdmitted });
  const mediaPrefixes=definition.prefixes.filter(prefix=>prefix.purpose!=='metadata');
  const metadataPrefixes=definition.prefixes.filter(prefix=>prefix.purpose==='metadata');
  // Preserve declared identity/access namespaces while making nested roots
  // discoverable when their parent is enumerated through another mount.
  const mounts = mountIdentityOverlays(vfs,definition.mounts,[mediaPrefixes,metadataPrefixes]);
  const identityMap = new IdentityAccessMap(mounts), metadataOverrides = new IdentityAccessMap(mounts);
  for (const prefix of mediaPrefixes) identityMap.addPrefix(prefix);
  for (const prefix of metadataPrefixes) metadataOverrides.addPrefix(prefix);
  const fallback = <Input, Result>(method: (map: IdentityAccessMap, value: Input) => Result, value: Input): Result => {
    try { return method(metadataOverrides, value); }
    catch (error) {
      if (failureProperty(error, 'code') !== 'not-found') throw error;
      return method(identityMap, value);
    }
  };
  const metadataIdentityMap: Pick<IdentityAccessMap, 'resolve' | 'identityFor' | 'exportState'> = {
    resolve: value => fallback((map, reference) => map.resolve(reference), value),
    identityFor: value => fallback((map, accessPath) => map.identityFor(accessPath), value),
    exportState:()=>({prefixes:[...identityMap.exportState().prefixes,...metadataOverrides.exportState().prefixes],bindings:identityMap.exportState().bindings})};
  for (const binding of definition.bindings ?? []) identityMap.bind(binding.itemId,binding.accessPath);
  let ignoreIdentityMap = identityMap;
  if (definition.ignorePrefixes) {
    ignoreIdentityMap = new IdentityAccessMap(mounts);
    for (const prefix of [...mediaPrefixes,...definition.ignorePrefixes]) ignoreIdentityMap.addPrefix(prefix);
  }
  const contract = portableMountContract === undefined ? undefined : assertPortableMountStorageConfiguration(portableMountContract,definition);
  return { vfs, identityMap, metadataIdentityMap, ignoreIdentityMap, contract };
}

export const defaultStorageConfigurationPath = (pluginDirectory: string) => path.join(pluginDirectory, 'storage.json');

/** Project library paths through the production namespace without starting
 * adapters, opening credentials or contacting any remote storage. */
export function libraryReturnPaths(input: unknown, portableMountContract: unknown) {
  validate(input);
  const { identityMap, vfs } = storageNamespace(input, new StorageRegistry(), portableMountContract);
  const instances = new Map(input.instances.map(instance => [instance.id, instance]));
  const mounts = vfs.mountDefinitions();
  return (identityPath: string): string | null | undefined => {
    let access: string;
    try { access = identityMap.resolve({ identityPath }); }
    catch (error) {
      if (failureProperty(error, 'code') === 'not-found') return undefined;
      throw error;
    }
    // A single directory cannot represent a composed or item-specific mount.
    if (mounts.some(mount => mount.path !== access && isWithin(mount.path, access)) ||
      input.bindings?.some(binding => isWithin(normalizePath(binding.accessPath), access))) return null;
    const resolved = vfs.resolveMount(access);
    const instance = instances.get(resolved.mount.instanceId);
    if (instance?.type !== 'local' || typeof instance.config.root !== 'string' || !path.isAbsolute(instance.config.root)) return null;
    const root = path.join(instance.config.root, resolved.path.slice(1));
    if (root.startsWith('\\\\') || root.startsWith('//') || /[\0\r\n]/u.test(root)) return null;
    return root;
  };
}

const generationIo = new Set<PropertyKey>(['stat', 'lstat', 'list', 'readdir', 'readFile', 'realpath', 'getSpace', 'resolveStreamDelivery', 'watch',
  'write', 'writeFile', 'copyFile', 'mkdir', 'mkdtemp', 'delete', 'unlink', 'rm', 'rmdir', 'rename']);
const closedStorage = () => Object.assign(new StorageError('closed', 'Storage is closed.'), { status: 503 });
function dynamic<T extends object>(resolve: () => T, methods: Partial<T> = {},
  withOwner?: (operation: () => unknown) => Promise<unknown>): T {
  const overrides: object = methods;
  // Capability checks must follow the same generation and overrides as
  // reads, including methods inherited from the active adapter's prototype.
  return new Proxy({}, { has(_object, key) {
    return Object.hasOwn(overrides, key) || Reflect.has(resolve(), key);
  }, get(_object, key) {
    if (Object.hasOwn(overrides, key)) return proxyProperties(overrides)[key];
    const owner = resolve(), value = proxyProperties(owner)[key];
    if (withOwner && typeof value === 'function' && generationIo.has(key)) return (...args: unknown[]) => withOwner(() => {
      const current = resolve(), method = current === owner ? value : proxyProperties(current)[key];
      if (typeof method !== 'function') throw new TypeError('The storage operation is unavailable.');
      return method.apply(current, args);
    });
    return typeof value === 'function' ? value.bind(owner) : value;
  }, set(_object, key, value: unknown) {
    proxyProperties(resolve())[key] = value;
    return true;
  } }) as T;
}

function proxyProperties(owner: object): Record<PropertyKey, unknown> {
  // Property access includes prototype methods even when the owner has no index signature.
  return owner as Record<PropertyKey, unknown>;
}

async function closeStorage(owner: StorageGeneration, closeRegistry: () => void | Promise<void> = () => owner.registry.close()) {
  const errors: unknown[] = [];
  // Sequential file owners must finish their pinned upload and spool cleanup
  // while their original adapters are still available.
  for (const fileSystem of [owner.fileSystem, owner.mediaFileSystem]) {
    try { await fileSystem.close(); } catch (error) { errors.push(error); }
  }
  try { await closeRegistry(); } catch (error) { errors.push(error); }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Storage files and adapters failed to close.', { cause: errors[0] });
}

function mountIdentityOverlays(vfs: VirtualFileSystem, declarations: readonly ConfiguredMount[],
  groups: readonly (readonly ConfiguredPrefix[])[]) {
  const mounts = declarations.map(mount=>({...mount,path:normalizePath(mount.path),root:normalizePath(mount.root??'/')}));
  const prefixSensitivity = (mountPath: string): boolean | undefined => {
    let best: ConfiguredPrefix | undefined;
    for (const prefixes of groups) for (const prefix of prefixes) {
      if (prefix.style === 'uri' || prefix.caseSensitive === undefined) continue;
      const accessRoot = normalizePath(prefix.accessRoot);
      if (isWithin(mountPath, accessRoot) && (!best || accessRoot.length > normalizePath(best.accessRoot).length)) best = prefix;
    }
    return best?.caseSensitive;
  };
  const publish = (definition: ConfiguredMount) => {
    const { returnAccess: _plan, ...mount } = definition;
    const effective = mount.caseSensitive ?? prefixSensitivity(normalizePath(mount.path));
    return vfs.mount(effective === undefined ? mount : { ...mount, caseSensitive: effective }, { deferred: true });
  };
  for (const mount of declarations) publish(mount);
  const occupied = new Map(mounts.map(mount=>[mount.path,mount]));
  const signature = (mount: ConfiguredMount) => JSON.stringify([mount.instanceId,mount.root,
    writeCapabilities.map(name=>mount.capabilities[name]===true), mount.streamDelivery]);
  for (const prefixes of groups) for (const parent of prefixes) {
    if (parent.style === 'uri') continue;
    const mapping = new IdentityAccessMap(); mapping.addPrefix(parent);
    for (const child of prefixes) {
      if (child===parent) continue;
      if (child.style === 'uri') continue;
      let target;
      try { target=mapping.resolve({identityPath:child.identityRoot,style:child.style}); }
      catch(error) { if(failureProperty(error, 'code')==='not-found')continue; throw error; }
      const source = normalizePath(child.accessRoot);
      const covering = mounts.filter(mount=>isWithin(source,mount.path)).sort((left,right)=>right.path.length-left.path.length)[0];
      const projected = mounts.filter(mount=>isWithin(mount.path,source)).map(mount=>({...mount,path:joinPath(target,mount.path.slice(source.length)),
        caseSensitive: mount.path === source ? child.caseSensitive ?? true : mount.caseSensitive}));
      if (covering && covering.path!==source) {
        const subpath = normalizePath(`/${source.slice(covering.path.length)}`);
        const rules = covering.streamDelivery?.map(rule => ({ ...rule, pathPrefix: normalizePath(rule.pathPrefix) }));
        const inherited = rules?.filter(rule => isWithin(subpath, rule.pathPrefix))
          .sort((left, right) => right.pathPrefix.length - left.pathPrefix.length)[0];
        const descendants = rules?.filter(rule => rule.pathPrefix !== subpath && isWithin(rule.pathPrefix, subpath))
          .map(rule => ({ ...rule, pathPrefix: rule.pathPrefix.slice(subpath.length) }));
        projected.push({ ...covering, path: target, root: joinPath(covering.root, subpath), caseSensitive: child.caseSensitive ?? true,
          ...(rules && { streamDelivery: [...descendants ?? [], ...(inherited ? [{ ...inherited, pathPrefix: '/' }] : [])] }) });
      }
      for (const mount of projected) {
        const existing=occupied.get(mount.path);
        if (existing) {
          if(signature(existing)!==signature(mount)) throw new TypeError('Nested storage identity prefixes produce conflicting mounts at '+mount.path+'.');
          if ('returnAccess' in mount && (typeof mount.returnAccess !== 'string' || !mount.returnAccess.trim())) throw new TypeError('Invalid mount return access plan.');
    if (mount.caseSensitive !== undefined && existing.caseSensitive === undefined) existing.caseSensitive = mount.caseSensitive;
          continue;
        }
        publish(mount); occupied.set(mount.path,mount);
      }
    }
  }
  return [...occupied.values()];
}

function binding(owner: { definition: StorageConfiguration }, resolved: { mount: { instanceId: string }; path: string }) {
  const instance = owner.definition.instances.find(value => value.id === resolved.mount.instanceId);
  if (!instance) throw new TypeError('A storage mount refers to an unknown instance.');
  return createHash('sha256').update(JSON.stringify([instance.type, instance.config, resolved.path])).digest('hex');
}

async function buildStorage(definition: unknown, { extensions, extensionAdmissions, configurationFile, portableMountContract, tolerateUnavailable, strictType,
  spoolRoot, adapterOptions = {}, openPinnedRead, retainLazyStream }: StorageBuildOptions) {
  validate(definition);
  const proxy = await streamProxyProfiles(configurationFile, definition.streamProxies, definition.streamProxy, definition.matroskaProxy);
  const registry = new StorageRegistry(), unavailable: { id: string; type: string; error: unknown }[] = [];
  const instanceAdmissions = new Map(definition.instances.map(instance => [instance.id, extensionAdmissions?.get(instance.type)]));
  const isInstanceAdmitted = (id: string) => instanceAdmissions.get(id)?.isAdmitted() !== false;
  const uriPrefixes = new Map<string, NonNullable<StorageFactoryContext['uriPrefixes']>[number][]>();
  const sourceMounts = definition.mounts.map(mount => ({ path: normalizePath(mount.path), id: mount.instanceId }))
    .sort((a, b) => b.path.length - a.path.length);
  for (const prefix of definition.prefixes) {
    if (prefix.style !== 'uri' || !parseSourceUri(prefix.identityRoot, { prefix: true }).origin) continue;
    const access = normalizePath(prefix.accessRoot), mount = sourceMounts.find(value => isWithin(access, value.path));
    if (!mount) continue;
    const entries = uriPrefixes.get(mount.id) ?? [];
    entries.push({ identityRoot: prefix.identityRoot, caseSensitive: prefix.caseSensitive });
    uriPrefixes.set(mount.id, entries);
  }
  try {
    for (const extension of extensions.values()) registry.registerType(extension.type,
      (config, options) => extension.create(config, options));
    for (const instance of definition.instances) {
      if (!extensions.has(instance.type)) { unavailable.push({id:instance.id,type:instance.type,error:'Storage plugin is unavailable.'}); continue; }
      try {
        const settings = extensions.get(instance.type)?.instanceSettings;
        if (settings) describeConnection(settings, instance);
        else if (instance.credentials) throw new TypeError('Storage credentials require a provider declaration.');
        const credentials = settings && instance.credentials
          ? await openCredentials(configurationFile, instanceScope(settings, instance), secretNames(settings), instance.credentials)
          : undefined;
        await registry.createInstance(instance.id, instance.type, clone(instance.config), { ...adapterOptions, credentials,
          uriPrefixes: uriPrefixes.get(instance.id) });
      } catch (error) {
        const failure = instance.credentials ? new TypeError('Check the storage settings and credentials.') : error;
        if (!tolerateUnavailable || instance.type === strictType) throw failure;
        unavailable.push({id:instance.id,type:instance.type,error:failureProperty(failure, 'message')});
      }
    }
    const { vfs, identityMap, metadataIdentityMap, ignoreIdentityMap, contract } =
      storageNamespace(definition, registry, portableMountContract, isInstanceAdmitted);
    const owner = { registry, vfs, identityMap, metadataIdentityMap, ignoreIdentityMap, unavailable, isInstanceAdmitted, proxy, revision: randomUUID(),
      portableMountContract: contract, definition, configurationHash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'),
      users: new Set<Promise<void>>(), reads: new Set<Promise<void>>(), io: new Set<Promise<void>>() };
    const openReader = openPinnedRead && ((filename: string, options?: StorageReadOptions) => openPinnedRead(owner, 'openRead', filename, options));
    const retainStream = retainLazyStream && ((stream: Readable) => retainLazyStream(owner, stream));
    const fileSystem = new StorageFileSystem({ vfs, identityMap: metadataIdentityMap, openReader, retainStream });
    const mediaFileSystem = new StorageFileSystem({ vfs, identityMap, openReader, retainStream });
    fileSystem.spoolRoot = spoolRoot;
    mediaFileSystem.spoolRoot = spoolRoot;
    return Object.assign(owner, { fileSystem, mediaFileSystem });
  } catch (error) {
    try { await registry.close(); } catch (cleanup) { throw operationFailure([error, cleanup], 'Storage initialization and cleanup failed.'); }
    throw error;
  }
}

type StorageGeneration = Awaited<ReturnType<typeof buildStorage>>;
export type StorageInspection = Pick<StorageGeneration, 'definition' | 'registry' | 'vfs' | 'identityMap' | 'metadataIdentityMap'
  | 'portableMountContract' | 'isInstanceAdmitted' | 'proxy' | 'revision'>;
type StorageInspectionOptions = Pick<StorageBuildOptions, 'configurationFile'> & {
  openPlugins(): Promise<StoragePluginCatalog & { close(): unknown }>;
};

export async function validateStorageConfiguration(definition: unknown, portableMountContract: unknown,
  { openPlugins, configurationFile }: StorageInspectionOptions) {
  validate(definition);
  storageNamespace(definition, new StorageRegistry(), portableMountContract);
  if (!definition.mounts.length) return;
  const plugins = await openPlugins();
  await withCleanup(async () => {
    const extensions = new Map(plugins.entries('storage').map(extension => [extension.type, extension]));
    const owner = await buildStorage(definition, { extensions, configurationFile, portableMountContract,
      tolerateUnavailable: true, adapterOptions: { existingRootsOnly: true, capabilitiesOnly: true } });
    await withCleanup(async () => {
      for (const mount of definition.mounts) {
        const writable = Object.values(mount.capabilities).includes(true);
        if (!owner.registry.hasInstance(mount.instanceId)) {
          throw new Error(`Cannot publish ${writable ? 'writable' : 'read-only'} mount ${mount.path}: storage instance ${mount.instanceId} is unavailable.`);
        }
        if (!writable) {
          try { await owner.registry.getInstance(mount.instanceId).stat(mount.root ?? '/'); }
          catch (cause) { throw new Error(`Cannot read the root of storage mount ${mount.path}.`, { cause }); }
        }
      }
    }, [() => closeStorage(owner)], 'Storage capability verification and cleanup failed.');
  }, [() => plugins.close()], 'Storage inspection and plugin cleanup failed.');
}

// A restore opens its own adapters without publishing a live generation or initializing missing roots.
export async function withArchivedStorage<Result>(definition: unknown, { plugins, configurationFile, portableMountContract }:
  Pick<StorageBuildOptions, 'configurationFile' | 'portableMountContract'> & { plugins: StoragePluginCatalog },
  operation: (fileSystem: StorageFileSystem, archiveBinding: ArchiveBinding) => Result): Promise<Awaited<Result>> {
  const extensions = new Map(plugins.entries('storage').map(extension => [extension.type, extension]));
  const owner = await buildStorage(definition, { extensions, configurationFile, portableMountContract, tolerateUnavailable: true,
    adapterOptions: { existingRootsOnly: true } });
  try { return await operation(owner.fileSystem, archiveBindings(owner)); }
  finally { await closeStorage(owner); }
}

type ArchiveStat = Stats | BigIntStats | undefined;
export type ArchiveBinding = (filename: string, options?: {
  directoryStats?: Map<StorageAdapter, Map<string, ArchiveStat>>;
}) => Promise<string | null>;

function archiveBindings(owner: StorageGeneration): ArchiveBinding {
  return async (filename, { directoryStats } = {}) => {
    const { mount, path: backendPath, adapter } = owner.fileSystem.resolve(filename);
    const statAt = (location: string) => adapter.fileStat?.(location, { bigint: true });
    let cached = directoryStats?.get(adapter);
    if (directoryStats && !cached) directoryStats.set(adapter, cached = new Map());
    const directoryStat = async (location: string) => {
      if (!cached) return statAt(location);
      if (!cached.has(location)) cached.set(location, await statAt(location));
      return cached.get(location);
    };
    const root = await directoryStat(mount.root);
    if (root?.dev == null || !root.ino) return null;
    // Bind the root device and each crossed mount point, including when a target is missing.
    const identity: (string | [string, string, string])[] = [String(root.dev), String(root.ino)];
    let location = mount.root, device = root.dev;
    const parts = backendPath.slice(mount.root.length).split('/').filter(Boolean);
    for (const [index, segment] of parts.entries()) {
      location = joinPath(location, segment);
      let stat;
      try { stat = await (index === parts.length - 1 ? statAt(location) : directoryStat(location)); }
      catch (error) {
        if (!(error instanceof AggregateError) && failureProperty(error, 'errors') === undefined) {
          const code = failureProperty(error, 'code');
          if (code === 'not-found' || code === 'ENOENT') break;
        }
        throw error;
      }
      if (stat?.dev == null || !stat.ino) return null;
      if (stat.dev !== device) identity.push([location, String(stat.dev), String(stat.ino)]);
      device = stat.dev;
    }
    return createHash('sha256').update(JSON.stringify([mount.instanceId, backendPath, identity])).digest('hex');
  };
}

interface ConfiguredStorageOptions extends Pick<StorageBuildOptions, 'portableMountContract'> {
  plugins?: StoragePluginHost;
  prepareConfiguration?(files: StorageFileSystem): unknown;
}

/** Independent identity prefixes select storage instances. Metadata and each
 * media root can use different plugins; the longest prefix wins. */
export async function createConfiguredStorage<Admission extends StorageChangeAdmission = StorageChangeAdmission>(
  filename: string | null | undefined, { portableMountContract, plugins, prepareConfiguration }: ConfiguredStorageOptions = {}
) {
  if (!plugins) throw new TypeError('Configured storage requires a plugin host.');
  const configurationFile = filename ?? defaultStorageConfigurationPath(plugins.directory);
  let configuration: StorageConfiguration;
  let current: StorageGeneration | undefined, closing: Promise<void> | undefined;
  let closed = false, initializing = true, tail: Promise<unknown> = Promise.resolve();
  const operations = new AsyncLocalStorage<{ owner: StorageGeneration | null }>();
  const currentOwner = () => {
    if (!current) throw new Error('Configured storage has no active generation.');
    return current;
  };
  const activeOwner = () => operations.getStore()?.owner ?? currentOwner();
  const extensions = new Map<string, StorageExtension>(), extensionAdmissions = new Map<string, ExtensionAdmission>();
  const admitted = () => new Map([...extensions].filter(([type]) => extensionAdmissions.get(type)?.isAdmitted() !== false));
  type Admissions = (Admission | null | undefined)[];
  type ChangeListener = (context: Admissions | undefined) => unknown;
  const listeners = new Set<ChangeListener>(), beforeListeners = new Set<ChangeListener>();
  const matroskaListeners = new Set<() => void>();
  let publishedMatroska: MatroskaProxyInfo = Object.freeze({ mode: 'disabled' });
  const admissionListeners = new Set<() => Admission | null | undefined>(), retiring = new Set<Promise<void>>();
  const readerShutdown = new AbortController(), readers = new Set<() => Promise<void>>();
  const notify = async (context: Admissions | undefined) => { for (const listener of listeners) await listener(context); };
  const report = async (error: unknown) => { try { await plugins.onError(error); } catch { /* Diagnostics cannot interrupt storage ownership transfer. */ } };
  const notifyBefore = async (context: Admissions | undefined) => {
    // A stopped observer's cleanup failure must not strand the other observers.
    for (const listener of beforeListeners) try { await listener(context); } catch (error) { await report(error); }
  };
  const trackRetirement = (operation: Promise<void>) => {
    const pending = operation.catch(report);
    retiring.add(pending);
    void pending.then(() => retiring.delete(pending));
  };
  const closeRegistry = async (owner: StorageGeneration) => {
    const shutdown = Promise.withResolvers<void>();
    const onShutdown = () => shutdown.resolve();
    readerShutdown.signal.addEventListener('abort', onShutdown, { once: true });
    try {
      while (owner.reads.size) await Promise.all(owner.reads);
      // Replacement lets admitted I/O finish. Shutdown closes adapters to cancel stalled transfers.
      while (owner.io.size && !closed) await Promise.race([Promise.all(owner.io), shutdown.promise]);
      try { await owner.registry.close(); }
      finally { while (owner.io.size) await Promise.all(owner.io); }
    } finally { readerShutdown.signal.removeEventListener('abort', onShutdown); }
  };
  const retire = async (owner: StorageGeneration, { propagateError = false } = {}) => {
    if (!owner.users.size) {
      try {
        await closeStorage(owner, () => {
          if (!owner.reads.size && !owner.io.size) return owner.registry.close();
          trackRetirement(closeRegistry(owner));
        });
      } catch (error) {
        if (propagateError) throw error;
        await report(error);
      }
      return;
    }
    // Admitted operations retain both file systems until their last side effect.
    trackRetirement((async () => {
      while (owner.users.size) await Promise.all(owner.users);
      await closeStorage(owner, () => closeRegistry(owner));
    })());
  };
  const retain = (pending: Set<Promise<void>>) => {
    const released = Promise.withResolvers<void>();
    pending.add(released.promise);
    return () => { pending.delete(released.promise); released.resolve(); };
  };
  const retainLazyStream = (owner: GenerationReaders, stream: Readable) => {
    if (closed) throw closedStorage();
    const release = retain(owner.reads);
    const stop = () => { stream.destroy(); };
    readerShutdown.signal.addEventListener('abort', stop, { once: true });
    stream.once('close', () => {
      readerShutdown.signal.removeEventListener('abort', stop);
      release();
    });
  };
  async function runOnGeneration<Result>(kind: 'users' | 'io', operation: () => Result): Promise<Awaited<Result>> {
    if (closed && !operations.getStore()?.owner) throw closedStorage();
    const owner = activeOwner(), scope: { owner: StorageGeneration | null } = { owner }, release = retain(owner[kind]);
    try { return await operations.run(scope, operation); }
    finally { scope.owner = null; release(); }
  }
  const withGeneration = <Result>(operation: () => Result) => runOnGeneration('users', operation);
  const withIo = <Result>(operation: () => Result) => runOnGeneration('io', operation);
  const requireRevision = (revision: string) => {
    const owner = currentOwner();
    if (owner.revision !== revision) throw new StorageError('version-changed', 'The storage configuration has changed.');
    return owner;
  };
  // Only declared mounts are editable. A projected child is owned by its source mount.
  const deliveryStatus = () => {
    const owner = currentOwner();
    const mounts = owner.definition.mounts.map(declaration => {
      const { mount } = owner.vfs.resolveMount(declaration.path);
      const available = owner.isInstanceAdmitted(mount.instanceId) && owner.registry.hasInstance(mount.instanceId);
      return { path: mount.path, instanceId: mount.instanceId, available, caseSensitive: !isMountCaseInsensitive(mount),
        writes: available ? writeCapabilities.filter(name => mount.capabilities[name]) : [],
        streamDelivery: clone(declaration.streamDelivery ?? []) };
    });
    return { revision: owner.revision, mounts, streamProxy: clone(owner.proxy.status),
      matroskaProxy: clone(owner.definition.matroskaProxy ?? { mode: 'disabled' as const }) };
  };
  const checkProxy = async (id: string, revision: string, signal: AbortSignal) => {
    const owner = requireRevision(revision);
    const result = await owner.proxy.check(id, AbortSignal.any([signal, readerShutdown.signal]));
    requireRevision(revision);
    return { revision, id, result };
  };
  const checkMount = async (path: string, revision: string, signal: AbortSignal) => {
    const owner = requireRevision(revision);
    if (!owner.definition.mounts.some(mount => normalizePath(mount.path) === path))
      throw new TypeError('Choose a configured mount.');
    const deadline = AbortSignal.timeout(10_000);
    const combined = AbortSignal.any([signal, deadline, readerShutdown.signal]);
    // Keep an uncooperative adapter pinned to its own generation until its read settles.
    const operation = operations.exit(() => withIo(() => owner.vfs.stat(path, { signal: combined })));
    let result: string;
    try {
      const entry = await waitForStorageRead(operation, combined, () => new StorageError('cancelled', 'Mount check cancelled.'));
      result = entry.kind === 'directory' || entry.kind === 'file' ? entry.kind : 'invalid-response';
    } catch (error) {
      signal.throwIfAborted();
      readerShutdown.signal.throwIfAborted();
      const code = failureProperty(error, 'code');
      result = deadline.aborted ? 'timeout' : typeof code === 'string' && ['not-found', 'permission-denied',
        'authentication-required', 'not-supported', 'timeout', 'rate-limited', 'invalid-response'].includes(code) ? code : 'unavailable';
    }
    requireRevision(revision);
    return { revision, path, result };
  };
  const retainGeneration = () => {
    if (closed) throw closedStorage();
    const owner = activeOwner(), { fileSystem, mediaFileSystem } = owner;
    return { fileSystem, mediaFileSystem, archiveBinding: archiveBindings(owner), isCurrent: () => current === owner,
      mediaBinding(filename: string) {
        return binding(owner, mediaFileSystem.resolve(filename));
      },
      isCurrentMedia(filename: string) {
        // A retained operation can outlive a reconfiguration. New readers
        // must resolve the same object in the published namespace.
        if (closed || !current) return false;
        if (owner === current) return true;
        try {
          return binding(owner, mediaFileSystem.resolve(filename)) === binding(current, current.mediaFileSystem.resolve(filename));
        } catch { return false; }
      },
      close: retain(owner.users),
    };
  };
  function openPinnedRead(owner: GenerationReaders, method: 'openRead', filename: string, options?: StorageReadOptions): Promise<StorageReadHandle>;
  function openPinnedRead(owner: GenerationReaders, method: 'openReadSnapshot', filename: string, options?: StorageRequest): Promise<StorageReadSnapshot | undefined>;
  function openPinnedRead(owner: GenerationReaders, method: 'openResponse', filename: string, options?: StorageResponseOptions): Promise<StorageResponseHandle>;
  function openPinnedRead(owner: GenerationReaders, method: PinnedReadMethod, filename: string,
    options?: PinnedReadOptions): Promise<PinnedReadHandle | undefined>;
  async function openPinnedRead(owner: GenerationReaders, method: PinnedReadMethod,
    filename: string, options: PinnedReadOptions = {}): Promise<PinnedReadHandle | undefined> {
    if (closed) throw closedStorage();
    const signal = options.signal ? AbortSignal.any([options.signal, readerShutdown.signal]) : readerShutdown.signal;
    const release = retain(owner.reads);
    const opening = Promise.resolve().then<PinnedReadHandle | null | undefined>(() => owner.vfs[method](filename, { ...options, signal }));
    let closingRead: Promise<void> | undefined;
    const close = (): Promise<void> => closingRead ??= (async () => {
      try { await (await opening.catch(() => undefined))?.close(); }
      finally { readers.delete(close); release(); }
    })();
    readers.add(close);
    try {
      const handle = await opening;
      if (!handle) { await close(); return; }
      return { ...handle, close };
    }
    catch (error) { await close(); throw error; }
  }
  const change = async (definition: unknown, save = true, strictType?: string, recover = true,
    { propagateRetireError = false, admissions, verifyFolder }: {
      propagateRetireError?: boolean; admissions?: Admissions; verifyFolder?: string;
    } = {}): Promise<StorageConfiguration> => {
    const candidate = await buildStorage(definition, { extensions, extensionAdmissions, configurationFile, portableMountContract,
      tolerateUnavailable: initializing || !save || !recover, strictType, spoolRoot: current?.fileSystem.spoolRoot, openPinnedRead, retainLazyStream });
    try {
      if (verifyFolder !== undefined) {
        const signal = AbortSignal.timeout(15_000);
        const directory = candidate.mediaFileSystem.resolve(verifyFolder);
        if ((await directory.adapter.stat(directory.path, { signal })).kind !== 'directory')
          throw new TypeError('Expected a readable folder.');
        await candidate.mediaFileSystem.readdir(verifyFolder, { signal });
      }
      if (save && !initializing) await prepareConfiguration?.(candidate.fileSystem);
      if (save) await writePrivateJson(configurationFile, candidate.definition);
    } catch (error) { await retire(candidate); throw error; }
    // A transfer notification admits observers to the published replacement
    // while owners of unfinished uploads can still drain their old generation.
    if (!initializing) await notifyBefore(admissions);
    const previous = current; current = candidate; configuration = clone(candidate.definition);
    if (previous) await retire(previous, { propagateError: propagateRetireError });
    if (save && !initializing) {
      try { await notify(admissions); }
      catch (error) {
        if (!recover || !previous) throw error;
        // A later runtime failure must also leave the last usable mounts active.
        try { await change(previous.definition, true, undefined, false, { admissions }); }
        catch (recovery) { throw operationFailure([error, recovery], 'Storage reconfiguration and recovery failed.'); }
        throw error;
      }
    }
    // Keep the public view independent of pinned I/O generations. No client
    // sees a candidate that failed activation or the recovery that follows.
    const selected = candidate.proxy.matroska();
    if (recover && (!isDeepStrictEqual(previous?.proxy.matroska(), selected) ||
      !isDeepStrictEqual(previous?.definition.matroskaProxy ?? { mode: 'disabled' }, candidate.definition.matroskaProxy ?? { mode: 'disabled' }))) {
      publishedMatroska = Object.freeze(selected.mode === 'external'
        ? { mode: 'external', url: selected.proxy.url } : { mode: selected.mode });
      for (const listener of matroskaListeners) {
        try { listener(); } catch (error) { await report(error); }
      }
    }
    return clone(configuration);
  };
  const enqueue = <Result>(operation: (admissions: Admissions) => Result | PromiseLike<Result>, { admit = false } = {}): Promise<Result> => {
    if (closed) return Promise.reject(closedStorage());
    const admissions: Admissions = [];
    if (admit) {
      try {
        for (const listener of admissionListeners) admissions.push(listener());
      } catch (error) {
        for (const entry of admissions.reverse()) try { entry?.release?.(); } catch {}
        return Promise.reject(error);
      }
    }
    // Configuration and its listeners always operate on the live generation.
    const promise = tail.then(() => operations.exit(() => operation(admissions))).finally(() => {
      for (const entry of admissions.reverse()) try { entry?.release?.(); } catch {}
    });
    tail = promise.catch(()=>{}); return promise;
  };
  try {
    let loaded: unknown;
    let saveDefaults = false;
    try {
      const text = await fs.readFile(configurationFile,'utf8');
      try { loaded = JSON.parse(text); }
      catch { throw new TypeError('Storage configuration contains invalid JSON.'); }
    }
    catch (error) {
      if (failureProperty(error, 'code') !== 'ENOENT') throw error;
      loaded = { instances: [], mounts: [], prefixes: [] };
      saveDefaults = true;
    }
    validate(loaded);
    configuration = loaded;
    // Defaults become ordinary persisted definitions. Removing a plugin never
    // removes identities, path bindings or configuration.
    for (const extension of plugins.entries('storage')) for (const definition of extension.defaults ?? []) {
      const id = `${extension.type}:${definition.id}`, accessRoot = `/__application/${id}`;
      if (configuration.instances.some(instance => instance.id === id)
        || configuration.mounts.some(mount => normalizePath(mount.path) === accessRoot)) continue;
      if (configuration.prefixes.some(prefix => prefix.purpose!=='metadata' && (definition.style === 'uri'
        ? prefix.style === 'uri' && parseSourceUri(prefix.identityRoot, { prefix: true }).canonical === parseSourceUri(definition.identityRoot, { prefix: true }).canonical
        : definition.style === 'windows' ? prefix.identityRoot.toLowerCase() === definition.identityRoot.toLowerCase() : prefix.identityRoot === definition.identityRoot))) continue;
      saveDefaults = true;
      configuration.instances.push({id,type:extension.type,config:definition.config});
      configuration.mounts.push({path:accessRoot,instanceId:id,root:'/',capabilities:{...definition.capabilities}});
      configuration.prefixes.push({identityRoot:definition.identityRoot,accessRoot,style:definition.style,
        caseSensitive:definition.caseSensitive ?? definition.style !== 'windows',returnAccess:definition.returnAccess ?? 'Application storage identity is retained.',purpose:'application'});
    }
    await plugins.bind('storage', async (extension, _id, admission) => {
      if (typeof extension.type !== 'string' || typeof extension.create !== 'function' || extensions.has(extension.type)) throw new TypeError('Storage extension type must be unique and provide create().');
      extensions.set(extension.type,extension);
      if (admission) extensionAdmissions.set(extension.type, admission);
      const unregister = () => { extensions.delete(extension.type); extensionAdmissions.delete(extension.type); };
      try { if (!initializing) await enqueue(()=>change(configuration,false,extension.type)); }
      catch (error) { unregister(); throw error; }
      return async () => {
        unregister();
        if (!initializing && !closed) await enqueue(() => change(configuration, false, undefined, true, { propagateRetireError: true }));
      };
    });
    await change(configuration, saveDefaults); initializing = false;
    const vfs = dynamic(() => activeOwner().vfs, {
      openRead: (filename, options) => openPinnedRead(activeOwner(), 'openRead', filename, options),
      openReadSnapshot: (filename, options) => openPinnedRead(activeOwner(), 'openReadSnapshot', filename, options),
      openResponse: (filename, options) => openPinnedRead(activeOwner(), 'openResponse', filename, options),
    }, withIo);
    const identityMap = dynamic(()=>activeOwner().identityMap), ignoreIdentityMap = dynamic(()=>activeOwner().ignoreIdentityMap);
    const metadataIdentityMap=dynamic(()=>activeOwner().metadataIdentityMap);
    // Consumers also keep references to files.vfs and files.identityMap
    // (for example, when taking a directory snapshot). A raw nested object
    // would bypass I/O retention and stay bound to a retired adapter.
    const fileSystem = dynamic(() => activeOwner().fileSystem, { vfs, identityMap: metadataIdentityMap }, withIo);
    const mediaFileSystem = dynamic(() => activeOwner().mediaFileSystem, { vfs, identityMap }, withIo);
    const metadataPath = (owner: StorageGeneration, access: string) => owner.identityMap.projectAccessPath(access, owner.metadataIdentityMap);
    const projectedMethods = new Set<PropertyKey>(['resolve', 'resolveFileHandle', 'capabilities', 'stat', 'list', 'write', 'mkdir', 'delete']);
    const metadataVfs = new Proxy({}, { has(_target, key) {
      return Reflect.has(activeOwner().vfs, key);
    }, get(_target, key) {
      const vfs = activeOwner().vfs, value = proxyProperties(vfs)[key];
      if (typeof value !== 'function') return value;
      if (key === 'openRead' || key === 'openResponse' || key === 'openReadSnapshot') {
        return (filename: string, options?: PinnedReadOptions) => {
          const owner = activeOwner();
          return openPinnedRead(owner, key, metadataPath(owner, filename), options);
        };
      }
      if (key === 'rename') {
        return (source: string, destination: string, options?: StorageRenameOptions) => {
          return withIo(() => {
            const owner = activeOwner();
            return owner.vfs.rename(metadataPath(owner, source), metadataPath(owner, destination), options);
          });
        };
      }
      if (!projectedMethods.has(key)) return value.bind(vfs);
      return (filename: string, ...options: unknown[]) => {
        const perform = () => {
          const owner = activeOwner(), access = metadataPath(owner, filename);
          const operation = proxyProperties(owner.vfs)[key];
          if (typeof operation !== 'function') throw new TypeError('The metadata storage operation is no longer available.');
          return operation.call(owner.vfs, access, ...options);
        };
        return generationIo.has(key) ? withIo(perform) : perform();
      };
    } }) as VirtualFileSystem;
    const initialOwner = currentOwner();
    const initial = { definition: initialOwner.definition, vfs: initialOwner.vfs, media: initialOwner.identityMap, metadata: initialOwner.metadataIdentityMap };
    const unsubscribe=plugins.subscribe(()=>enqueue(notify));
    return { vfs,identityMap,metadataVfs,metadataIdentityMap,ignoreIdentityMap,fileSystem,mediaFileSystem,retainGeneration,withGeneration,
      // An archived definition on disk must describe the same generation as its files.
      withStableConfiguration: enqueue,
      sourceBinding(accessPath: string) {
        const owner = activeOwner();
        return binding(owner, owner.vfs.resolve(accessPath));
      },
      initialSourceBinding(identityPath: string | null | undefined, metadata?: boolean) {
        try {
          const access = (metadata ? initial.metadata : initial.media).resolve({ identityPath });
          return binding(initial, initial.vfs.resolveMount(access));
        } catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; return null; }
      },
      get configurationHash() { return activeOwner().configurationHash; },
      deliveryStatus, checkMount, checkProxy, getStreamProxy: () => activeOwner().proxy.active(),
      getMatroskaProxy: () => activeOwner().proxy.matroska(),
      matroskaProxy: {
        current: () => publishedMatroska,
        subscribe(listener: () => void) {
          matroskaListeners.add(listener);
          return () => matroskaListeners.delete(listener);
        },
      },
      management: () => managementView(currentOwner(), admitted()),
      manage: (input: unknown) => enqueue(async admissions => {
        if (!object(input) || typeof input.revision !== 'string') throw new TypeError('Expected a storage revision.');
        const owner = requireRevision(input.revision);
        const next = await managedConfiguration(configurationFile, owner, admitted(), input);
        const verifyFolder = input.action === 'create-library-source' && typeof input.identityRoot === 'string'
          ? input.identityRoot : undefined;
        await change(next, true, undefined, true, { admissions, verifyFolder });
        return managementView(currentOwner(), admitted());
      }, { admit: true }),
      updateDelivery: (input: unknown) => enqueue(async admissions => {
        if (!fields(input, ['revision', 'mounts', 'streamProxy', 'matroskaProxy']) || typeof input.revision !== 'string'
          || input.mounts !== undefined && !Array.isArray(input.mounts)
          || (!input.mounts?.length && input.streamProxy === undefined && input.matroskaProxy === undefined))
          throw new TypeError('Expected a storage revision and delivery changes.');
        // Check inside the same queue that publishes replacements, including plugin lifecycle changes.
        const next = clone(requireRevision(input.revision).definition);
        if (input.matroskaProxy !== undefined) next.matroskaProxy = matroskaProxySelection(input.matroskaProxy);
        if (input.streamProxy !== undefined) {
          if (typeof input.streamProxy !== 'string') throw new TypeError('Choose a configured stream proxy.');
          if (input.streamProxy === 'disabled') delete next.streamProxy;
          else next.streamProxy = input.streamProxy;
        }
        const remaining = new Map(next.mounts.map(mount => [normalizePath(mount.path), mount]));
        for (const edit of (input.mounts ?? []) as unknown[]) {
          if (!fields(edit, ['path', 'streamDelivery']) || typeof edit.path !== 'string' || !Array.isArray(edit.streamDelivery))
            throw new TypeError('Expected a mount path and delivery rules.');
          const mount = remaining.get(edit.path);
          if (!mount) throw new TypeError('Each configured mount may be updated once.');
          remaining.delete(edit.path);
          mount.streamDelivery = clone(edit.streamDelivery);
        }
        await change(next, true, undefined, true, { admissions });
        return deliveryStatus();
      }, { admit: true }),
      get portableMountContract() { return currentOwner().portableMountContract; },
      libraryBrowseRoots: () => new Set(activeOwner().definition.prefixes
        .filter(prefix => !prefix.purpose || prefix.purpose === 'library').map(prefix => prefix.identityRoot)),
       configuration:()=>clone(configuration),
       types:()=>[...admitted().keys()],
      status: () => configuration.instances.map(({ id, type }) => {
        const owner = currentOwner();
        return owner.isInstanceAdmitted(id)
          ? { id, type, available: owner.registry.hasInstance(id), error: owner.unavailable.find(entry => entry.id === id)?.error ?? null }
          : { id, type, available: false, error: 'Storage plugin is unavailable.' };
      }),
      subscribe:(listener: ChangeListener)=>{listeners.add(listener);return()=>listeners.delete(listener);},
      subscribeBeforeChange:(listener: ChangeListener)=>{beforeListeners.add(listener);return()=>beforeListeners.delete(listener);},
      subscribeAdmission:(listener: () => Admission | null | undefined)=>{admissionListeners.add(listener);return()=>admissionListeners.delete(listener);},
      configure: (value: unknown, { publicInput = false } = {}) => enqueue(admissions =>
        change(publicInput ? restoreCredentials(value, configuration) : clone(value), true, undefined, true, { admissions }), { admit: true }),
      bindPath:(value: PathBinding)=>enqueue(async admissions=>{
        if (!fields(value,['identityRoot','instanceId','root','style','caseSensitive','returnAccess','capabilities','purpose'])) throw new TypeError('Invalid storage path binding.');
        const next = clone(configuration);
        const normalizedIdentityRoot = value.style === 'uri' ? value.identityRoot.replace(/\/+$/u, '')
          : value.identityRoot.replace(/[\\/]+$/u, '') || value.identityRoot;
        const existing = next.prefixes.find(prefix => {
          const prefixRoot = prefix.style === 'uri' ? prefix.identityRoot.replace(/\/+$/u, '')
            : prefix.identityRoot.replace(/[\\/]+$/u, '') || prefix.identityRoot;
          return prefixRoot === normalizedIdentityRoot && (prefix.purpose==='metadata')===(value.purpose==='metadata');
        });
        if (value.style === 'uri') {
          const accessRoot = existing?.accessRoot ?? '/locations/' + randomUUID();
          next.prefixes = next.prefixes.filter(prefix=>prefix!==existing);
          next.prefixes.push({identityRoot:value.identityRoot,accessRoot,style:'uri',caseSensitive:value.caseSensitive,
            returnAccess:value.returnAccess,purpose:value.purpose});
          const previous = next.mounts.find(mount => normalizePath(mount.path) === normalizePath(accessRoot));
          next.mounts = next.mounts.filter(mount => mount !== previous);
          next.mounts.push(reboundMount(accessRoot, value, previous));
          return change(next, true, undefined, true, { admissions });
        }
        let accessRoot = existing?.accessRoot;
        let inherited = false;
        if (!accessRoot) {
          const mapping = new IdentityAccessMap(next.mounts);
          for (const prefix of next.prefixes.filter(prefix=>(prefix.purpose==='metadata')===(value.purpose==='metadata'))) mapping.addPrefix(prefix);
          try { accessRoot = mapping.resolve({identityPath:value.identityRoot,style:value.style}); inherited = true; }
          catch (error) { if (failureProperty(error, 'code') !== 'not-found' || value.purpose !== 'metadata' && currentOwner().portableMountContract?.mounts.length) throw error; }
        }
        accessRoot ??= '/locations/'+randomUUID();
        if (!inherited && !existing) {
          // A parent can be bound after its children. Keep those storage choices
          // visible in the parent's namespace without changing media identities.
          const parent = new IdentityAccessMap(); parent.addPrefix({...value,accessRoot});
          const moves: { prefix: ConfiguredPrefix; from: string; to: string }[] = [];
          for (const prefix of next.prefixes.filter(prefix=>prefix.purpose!=='application' && (prefix.purpose==='metadata')===(value.purpose==='metadata'))) {
            try { moves.push({prefix,from:prefix.accessRoot,to:parent.resolve({identityPath:prefix.identityRoot,style:prefix.style})}); }
            catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; }
          }
          moves.sort((left, right) => right.from.length - left.from.length);
          const relocate = (location: string) => {
            const move=moves.find(move=>isWithin(location,move.from));
            return move?joinPath(move.to,location.slice(move.from.length)):location;
          };
          next.mounts = next.mounts.map(mount=>{
            const child = moves.find(move => move.from === mount.path);
            return {...mount, ...(child ? {caseSensitive:child.prefix.caseSensitive ?? true} : {}), path:relocate(mount.path)};
          });
          next.prefixes = next.prefixes.filter(prefix=>!moves.some(move=>move.prefix===prefix))
            .map(prefix=>({...prefix,accessRoot:relocate(prefix.accessRoot)}));
          if(next.bindings)next.bindings=next.bindings.map(binding=>({...binding,accessPath:relocate(binding.accessPath)}));
          if(next.ignorePrefixes)next.ignorePrefixes=next.ignorePrefixes.map(prefix=>({...prefix,accessRoot:relocate(prefix.accessRoot)}));
        }
        const normalizedAccessRoot = normalizePath(accessRoot);
        const previousMount = next.mounts.find(mount => normalizePath(mount.path) === normalizedAccessRoot);
        const caseSensitive = value.caseSensitive ?? (inherited ? previousMount?.caseSensitive : existing?.caseSensitive);
        next.prefixes = next.prefixes.filter(prefix=>prefix!==existing);
        next.mounts = next.mounts.filter(mount=>normalizePath(mount.path)!==normalizedAccessRoot);
        if (!inherited) next.prefixes.push({identityRoot:value.identityRoot,accessRoot,style:value.style,caseSensitive,
          returnAccess:value.returnAccess,purpose:value.purpose});
        next.mounts.push({...reboundMount(accessRoot, value, previousMount),
          ...(inherited && caseSensitive !== undefined ? { caseSensitive } : {})});
        return change(next, true, undefined, true, { admissions });
      }, { admit: true }),
      close:()=>{
        if(closing)return closing;
        closed=true;
        readerShutdown.abort();
        return closing=(async()=>{
          unsubscribe(); listeners.clear(); beforeListeners.clear(); matroskaListeners.clear();
          await tail;
          const owner = currentOwner();
          const results = await Promise.allSettled([
            ...[...readers].map(close => close()), ...retiring,
            (async () => {
              while (owner.users.size) await Promise.all(owner.users);
              await closeStorage(owner, () => closeRegistry(owner));
            })(),
          ]);
          const failures: unknown[] = results.filter(result => result.status === 'rejected').map(result => result.reason);
          if (failures.length) throw operationFailure(failures, 'Storage could not close every reader and adapter.');
        })();
      },
    };
  } catch(error) {
    closed=true;
    try { if (current) await closeStorage(current); }
    catch(cleanup) { throw new AggregateError([error,cleanup],'Storage initialization and cleanup failed.',{cause:error}); }
    throw error;
  }
}
