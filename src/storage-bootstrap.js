import * as fs from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from './storage/index.js';
import { StorageFileSystem } from './storage/files.js';
import { assertPortableMountStorageConfiguration } from './storage/portable-mount-contract.js';
import { isWithin, joinPath, normalizePath } from './storage/paths.js';
import { parseSourceUri } from './storage/uri.js';
import { operationFailure, withCleanup } from './core/operation-failure.js';

const clone = value => structuredClone(value);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const fields = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const writeCapabilities = { create:true,replace:true,mkdir:true,delete:true,rename:true,atomicReplace:true,conditionalWrite:false };
function validate(configuration) {
  if (!fields(configuration, ['instances','mounts','prefixes','bindings','ignorePrefixes'])
    || !['instances','mounts','prefixes'].every(key => Array.isArray(configuration[key]))
    || ['bindings','ignorePrefixes'].some(key => configuration[key] !== undefined && !Array.isArray(configuration[key]))) {
    throw new TypeError('Storage configuration requires instances, mounts and prefixes arrays.');
  }
  const ids = new Set();
  for (const instance of configuration.instances) {
    if (!fields(instance,['id','type','config']) || typeof instance.id !== 'string' || !instance.id || ids.has(instance.id)
      || typeof instance.type !== 'string' || !instance.type || !object(instance.config)) throw new TypeError('Each storage instance requires a unique id, type and configuration.');
    ids.add(instance.id);
  }
  for (const prefix of [...configuration.prefixes,...configuration.ignorePrefixes ?? []]) {
    if (!fields(prefix,['identityRoot','accessRoot','style','caseSensitive','returnAccess','purpose'])
      || prefix.purpose !== undefined && !['library','metadata','application'].includes(prefix.purpose)) throw new TypeError('Invalid storage path binding.');
  }
  for (const binding of configuration.bindings ?? []) if (!fields(binding,['itemId','accessPath'])) throw new TypeError('Invalid item access binding.');
  for (const mount of configuration.mounts) {
    if (!ids.has(mount.instanceId)) throw new TypeError('A storage mount refers to an unknown instance.');
    if (mount.caseSensitive !== undefined && typeof mount.caseSensitive !== 'boolean') throw new TypeError('Mount caseSensitive must be a boolean.');
  }
}
function storageNamespace(definition, registry, portableMountContract, isInstanceAdmitted) {
  const vfs = new VirtualFileSystem(registry, { isInstanceAdmitted });
  const mediaPrefixes=definition.prefixes.filter(prefix=>prefix.purpose!=='metadata');
  const metadataPrefixes=definition.prefixes.filter(prefix=>prefix.purpose==='metadata');
  // Preserve declared identity/access namespaces while making nested roots
  // discoverable when their parent is enumerated through another mount.
  const mounts = mountIdentityOverlays(vfs,definition.mounts,[mediaPrefixes,metadataPrefixes]);
  const identityMap = new IdentityAccessMap(mounts), metadataOverrides = new IdentityAccessMap(mounts);
  for (const prefix of mediaPrefixes) identityMap.addPrefix(prefix);
  for (const prefix of metadataPrefixes) metadataOverrides.addPrefix(prefix);
  const fallback=(method,value)=>{try{return metadataOverrides[method](value);}catch(error){if(error.code!=='not-found')throw error;return identityMap[method](value);}};
  const metadataIdentityMap={resolve:value=>fallback('resolve',value),identityFor:value=>fallback('identityFor',value),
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

export const defaultStorageConfigurationPath = pluginDirectory => path.join(pluginDirectory, 'storage.json');

async function persist(filename, value) {
  await fs.mkdir(path.dirname(filename), { recursive: true });
  const temporary = filename + '.' + randomUUID() + '.tmp';
  try {
    const file = await fs.open(temporary,'wx');
    try { await file.writeFile(JSON.stringify(value,null,2)+'\n'); await file.sync(); } finally { await file.close(); }
    for (let attempt = 0; ; attempt++) {
      try { await fs.rename(temporary, filename); break; }
      catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error?.code) || attempt >= 5) throw error;
        await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
      }
    }
  } finally { await fs.rm(temporary,{force:true}); }
}
const dynamic = (resolve, methods = {}) => new Proxy({}, { get(_object,key) {
  if (Object.hasOwn(methods, key)) return methods[key];
  const owner = resolve(), value = owner[key]; return typeof value === 'function' ? value.bind(owner) : value;
}, set(_object,key,value) { resolve()[key] = value; return true; } });

async function closeStorage(owner, closeRegistry = () => owner.registry.close()) {
  const errors = [];
  // Sequential file owners must finish their pinned upload and spool cleanup
  // while their original adapters are still available.
  for (const fileSystem of [owner.fileSystem, owner.mediaFileSystem]) {
    try { await fileSystem.close(); } catch (error) { errors.push(error); }
  }
  try { await closeRegistry(); } catch (error) { errors.push(error); }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Storage files and adapters failed to close.', { cause: errors[0] });
}

function mountIdentityOverlays(vfs, declarations, groups) {
  const mounts = declarations.map(mount=>({...mount,path:normalizePath(mount.path),root:normalizePath(mount.root??'/')}));
  const publish = ({caseSensitive, ...definition}) => vfs.mount(definition, {deferred:true});
  for (const mount of declarations) publish(mount);
  const occupied = new Map(mounts.map(mount=>[mount.path,mount]));
  const signature = mount=>JSON.stringify([mount.instanceId,mount.root,
    Object.keys(writeCapabilities).map(name=>mount.capabilities[name]===true)]);
  for (const prefixes of groups) for (const parent of prefixes) {
    if (parent.style === 'uri') continue;
    const mapping = new IdentityAccessMap(); mapping.addPrefix(parent);
    for (const child of prefixes) {
      if (child===parent) continue;
      if (child.style === 'uri') continue;
      let target;
      try { target=mapping.resolve({identityPath:child.identityRoot,style:child.style}); }
      catch(error) { if(error.code==='not-found')continue; throw error; }
      const source = normalizePath(child.accessRoot);
      const covering = mounts.filter(mount=>isWithin(source,mount.path)).sort((left,right)=>right.path.length-left.path.length)[0];
      const projected = mounts.filter(mount=>isWithin(mount.path,source)).map(mount=>({...mount,path:joinPath(target,mount.path.slice(source.length)),
        caseSensitive: mount.path === source ? child.caseSensitive ?? true : mount.caseSensitive}));
      if (covering && covering.path!==source) projected.push({...covering,path:target,root:joinPath(covering.root,source.slice(covering.path.length)),
        caseSensitive: child.caseSensitive ?? true});
      for (const mount of projected) {
        const existing=occupied.get(mount.path);
        if (existing) {
          if(signature(existing)!==signature(mount)) throw new TypeError('Nested storage identity prefixes produce conflicting mounts at '+mount.path+'.');
          if (mount.caseSensitive !== undefined && existing.caseSensitive === undefined) existing.caseSensitive = mount.caseSensitive;
          continue;
        }
        publish(mount); occupied.set(mount.path,mount);
      }
    }
  }
  return [...occupied.values()];
}

function binding(owner, resolved) {
  const instance = owner.definition.instances.find(value => value.id === resolved.mount.instanceId);
  return createHash('sha256').update(JSON.stringify([instance.type, instance.config, resolved.path])).digest('hex');
}

function lookupEnvironmentVariable(environment, reference) {
  if (!environment || typeof environment !== 'object') return undefined;
  if (Object.hasOwn(environment, reference)) return environment[reference];
  if (process.platform === 'win32') {
    const folded = reference.toUpperCase();
    if (Object.hasOwn(environment, folded)) return environment[folded];
    for (const [name, value] of Object.entries(environment)) {
      if (name.toUpperCase() === folded) return value;
    }
  }
  return undefined;
}

async function buildStorage(definition, { extensions, extensionAdmissions, environment, portableMountContract, tolerateUnavailable, strictType,
  spoolRoot, adapterOptions = {}, openPinnedRead }) {
  const credential = reference => {
    if (typeof reference !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(reference)) throw new TypeError('Storage credentialRef must name an environment variable.');
    const token = lookupEnvironmentVariable(environment, reference);
    if (typeof token !== 'string' || !token || /[\r\n\0]/u.test(token)) throw new Error('The referenced storage credential is missing or invalid.');
    return token;
  };
  validate(definition);
  const registry = new StorageRegistry(), unavailable = [];
  const instanceAdmissions = new Map(definition.instances.map(instance => [instance.id, extensionAdmissions?.get(instance.type)]));
  const isInstanceAdmitted = id => instanceAdmissions.get(id)?.isAdmitted() !== false;
  try {
    for (const extension of extensions.values()) registry.registerType(extension.type,
      (config, options) => extension.create(config,{...options,resolveCredential:credential}));
    for (const instance of definition.instances) {
      if (!extensions.has(instance.type)) { unavailable.push({id:instance.id,type:instance.type,error:'Storage plugin is unavailable.'}); continue; }
      try {
        if (instance.config.credentialRef !== undefined) credential(instance.config.credentialRef);
        await registry.createInstance(instance.id, instance.type, instance.config, adapterOptions);
      } catch (error) {
        if (!tolerateUnavailable || instance.type === strictType) throw error;
        unavailable.push({id:instance.id,type:instance.type,error:error.message});
      }
    }
    const { vfs, identityMap, metadataIdentityMap, ignoreIdentityMap, contract } =
      storageNamespace(definition, registry, portableMountContract, isInstanceAdmitted);
    const owner = { registry, vfs, identityMap, metadataIdentityMap, ignoreIdentityMap, unavailable, isInstanceAdmitted,
      portableMountContract: contract, definition, configurationHash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'),
      users: new Set(), reads: new Set() };
    const openReader = openPinnedRead && ((filename, options) => openPinnedRead(owner, 'openRead', filename, options));
    const fileSystem = new StorageFileSystem({ vfs, identityMap: metadataIdentityMap, openReader });
    const mediaFileSystem = new StorageFileSystem({ vfs, identityMap, openReader });
    fileSystem.spoolRoot = spoolRoot;
    mediaFileSystem.spoolRoot = spoolRoot;
    return Object.assign(owner, { fileSystem, mediaFileSystem });
  } catch (error) {
    try { await registry.close(); } catch (cleanup) { throw operationFailure([error, cleanup], 'Storage initialization and cleanup failed.'); }
    throw error;
  }
}

export async function validateStorageConfiguration(definition, portableMountContract, { openPlugins, environment }) {
  validate(definition);
  storageNamespace(definition, new StorageRegistry(), portableMountContract);
  if (!definition.mounts.length) return;
  const plugins = await openPlugins();
  await withCleanup(async () => {
    const extensions = new Map(plugins.entries('storage').map(extension => [extension.type, extension]));
    const owner = await buildStorage(definition, { extensions, environment, portableMountContract,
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
export async function withArchivedStorage(definition, { plugins, environment = process.env, portableMountContract }, operation) {
  const extensions = new Map(plugins.entries('storage').map(extension => [extension.type, extension]));
  const owner = await buildStorage(definition, { extensions, environment, portableMountContract, tolerateUnavailable: true,
    adapterOptions: { existingRootsOnly: true } });
  try { return await operation(owner.fileSystem, archiveBindings(owner)); }
  finally { await closeStorage(owner); }
}

function archiveBindings(owner) {
  return async (filename, { directoryStats } = {}) => {
    const { mount, path: backendPath, adapter } = owner.fileSystem.resolve(filename);
    const statAt = location => adapter.fileStat?.(location, { bigint: true });
    let cached = directoryStats?.get(adapter);
    if (directoryStats && !cached) directoryStats.set(adapter, cached = new Map());
    const directoryStat = async location => {
      if (!cached) return statAt(location);
      if (!cached.has(location)) cached.set(location, await statAt(location));
      return cached.get(location);
    };
    const root = await directoryStat(mount.root);
    if (root?.dev == null || !root.ino) return null;
    // Keep the original digest on the root filesystem. A nested filesystem
    // contributes its mountpoint identity even when the target is missing.
    const identity = [String(root.dev), String(root.ino)];
    let location = mount.root, device = root.dev;
    const parts = backendPath.slice(mount.root.length).split('/').filter(Boolean);
    for (const [index, segment] of parts.entries()) {
      location = joinPath(location, segment);
      let stat;
      try { stat = await (index === parts.length - 1 ? statAt(location) : directoryStat(location)); }
      catch (error) {
        if (!(error instanceof AggregateError) && error.errors === undefined
          && (error.code === 'not-found' || error.code === 'ENOENT')) break;
        throw error;
      }
      if (stat?.dev == null || !stat.ino) return null;
      if (stat.dev !== device) identity.push([location, String(stat.dev), String(stat.ino)]);
      device = stat.dev;
    }
    return createHash('sha256').update(JSON.stringify([mount.instanceId, backendPath, identity])).digest('hex');
  };
}

/** Independent identity prefixes select storage instances. Metadata and each
 * media root can use different plugins; the longest prefix wins. */
export async function createConfiguredStorage(filename, { environment = process.env, portableMountContract, plugins, prepareConfiguration } = {}) {
  if (!plugins) throw new TypeError('Configured storage requires a plugin host.');
  filename ??= defaultStorageConfigurationPath(plugins.directory);
  let configuration, current, closing, closed = false, initializing = true, tail = Promise.resolve();
  const operations = new AsyncLocalStorage();
  const activeOwner = () => operations.getStore()?.owner ?? current;
  const extensions = new Map(), extensionAdmissions = new Map();
  const listeners = new Set(), beforeListeners = new Set(), admissionListeners = new Set(), retiring = new Set();
  const readerShutdown = new AbortController(), readers = new Set();
  const notify = async context => { for (const listener of listeners) await listener(context); };
  const report = async error => { try { await plugins.onError(error); } catch { /* Diagnostics cannot interrupt storage ownership transfer. */ } };
  const notifyBefore = async context => {
    // A stopped observer's cleanup failure must not strand the other observers.
    for (const listener of beforeListeners) try { await listener(context); } catch (error) { await report(error); }
  };
  const trackRetirement = operation => {
    const pending = operation.catch(report);
    retiring.add(pending);
    void pending.then(() => retiring.delete(pending));
  };
  const retire = async (owner, { propagateError = false } = {}) => {
    if (!owner.users.size) {
      try {
        await closeStorage(owner, () => {
          if (!owner.reads.size) return owner.registry.close();
          // Keep the response adapters available after joining file-system spools.
          trackRetirement(Promise.all(owner.reads).then(() => owner.registry.close()));
        });
      } catch (error) {
        if (propagateError) throw error;
        await report(error);
      }
      return;
    }
    // Admitted operations retain both file systems until their last side effect.
    trackRetirement((async () => {
      while (owner.users.size || owner.reads.size) await Promise.all([...owner.users, ...owner.reads]);
      await closeStorage(owner);
    })());
  };
  const retain = pending => {
    const released = Promise.withResolvers();
    pending.add(released.promise);
    return () => { pending.delete(released.promise); released.resolve(); };
  };
  async function withGeneration(operation) {
    if (closed) throw Object.assign(new Error('Storage is closed.'), { status: 503 });
    const owner = activeOwner(), scope = { owner }, release = retain(owner.users);
    try { return await operations.run(scope, operation); }
    finally { scope.owner = null; release(); }
  }
  const retainGeneration = () => {
    if (closed) throw Object.assign(new Error('Storage is closed.'), { status: 503 });
    const owner = activeOwner(), { fileSystem, mediaFileSystem } = owner;
    return { fileSystem, mediaFileSystem, archiveBinding: archiveBindings(owner), isCurrent: () => current === owner,
      mediaBinding(filename) {
        return binding(owner, mediaFileSystem.resolve(filename));
      },
      close: retain(owner.users),
    };
  };
  const openPinnedRead = async (owner, method, filename, options = {}) => {
    if (closed) throw Object.assign(new Error('Storage is closed.'), { status: 503 });
    const signal = options.signal ? AbortSignal.any([options.signal, readerShutdown.signal]) : readerShutdown.signal;
    const release = retain(owner.reads);
    const opening = Promise.resolve().then(() => owner.vfs[method](filename, { ...options, signal }));
    let closingRead;
    const close = () => closingRead ??= (async () => {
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
  };
  const change = async (definition, save = true, strictType, recover = true, { propagateRetireError = false, admissions } = {}) => {
    const candidate = await buildStorage(definition, { extensions, extensionAdmissions, environment, portableMountContract,
      tolerateUnavailable: initializing || !save || !recover, strictType, spoolRoot: current?.fileSystem.spoolRoot, openPinnedRead });
    try {
      if (save && !initializing) await prepareConfiguration?.(candidate.fileSystem);
      if (save) await persist(filename,definition);
    } catch (error) { await retire(candidate); throw error; }
    // A transfer notification admits observers to the published replacement
    // while owners of unfinished uploads can still drain their old generation.
    if (!initializing) await notifyBefore(admissions);
    const previous = current; current = candidate; configuration = clone(definition);
    if (previous) await retire(previous, { propagateError: propagateRetireError });
    if (save && !initializing) {
      try { await notify(admissions); }
      catch (error) {
        if (!recover) throw error;
        // A later runtime failure must also leave the last usable mounts active.
        try { await change(previous.definition, true, undefined, false, { admissions }); }
        catch (recovery) { throw operationFailure([error, recovery], 'Storage reconfiguration and recovery failed.'); }
        throw error;
      }
    }
    return clone(configuration);
  };
  const enqueue = (operation, { admit = false } = {}) => {
    if (closed) return Promise.reject(Object.assign(new Error('Storage is closed.'),{status:503}));
    const admissions = [];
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
    let saveDefaults = false;
    try {
      const text = await fs.readFile(filename,'utf8');
      try { configuration = JSON.parse(text); }
      catch { throw new TypeError('Storage configuration contains invalid JSON.'); }
    }
    catch (error) { if (error.code !== 'ENOENT') throw error; configuration = {instances:[],mounts:[],prefixes:[]}; saveDefaults = true; }
    validate(configuration);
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
    });
    const identityMap = dynamic(()=>activeOwner().identityMap), ignoreIdentityMap = dynamic(()=>activeOwner().ignoreIdentityMap);
    const metadataIdentityMap=dynamic(()=>activeOwner().metadataIdentityMap);
    const fileSystem = dynamic(()=>activeOwner().fileSystem);
    const mediaFileSystem = dynamic(()=>activeOwner().mediaFileSystem);
    const metadataPath = (owner, access) => owner.identityMap.projectAccessPath(access, owner.metadataIdentityMap);
    const metadataVfs=new Proxy({}, {get(_target,key){
      const vfs = activeOwner().vfs, value=vfs[key];if(typeof value!=='function')return value;
      if (key === 'openRead' || key === 'openResponse' || key === 'openReadSnapshot')
        return (filename, options) => { const owner = activeOwner(); return openPinnedRead(owner, key, metadataPath(owner, filename), options); };
      if(!['resolve','resolveFileHandle','capabilities','stat','list','write','mkdir','delete','rename'].includes(key))return value.bind(vfs);
      return (...args)=>{const owner=activeOwner();args[0]=metadataPath(owner,args[0]);if(key==='rename')args[1]=metadataPath(owner,args[1]);return owner.vfs[key](...args);};
    }});
    const initial = { definition: current.definition, vfs: current.vfs, media: current.identityMap, metadata: current.metadataIdentityMap };
    const unsubscribe=plugins.subscribe(()=>enqueue(notify));
    return { vfs,identityMap,metadataVfs,metadataIdentityMap,ignoreIdentityMap,fileSystem,mediaFileSystem,retainGeneration,withGeneration,
      // An archived definition on disk must describe the same generation as its files.
      withStableConfiguration: enqueue,
      sourceBinding(accessPath) {
        const owner = activeOwner();
        return binding(owner, owner.vfs.resolve(accessPath));
      },
      initialSourceBinding(identityPath, metadata) {
        try {
          const access = (metadata ? initial.metadata : initial.media).resolve({ identityPath });
          return binding(initial, initial.vfs.resolveMount(access));
        } catch (error) { if (error.code !== 'not-found') throw error; return null; }
      },
      get configurationHash() { return activeOwner().configurationHash; },
      get portableMountContract() { return current.portableMountContract; },
       configuration:()=>clone(configuration),
       types:()=>[...extensions.keys()].filter(type => extensionAdmissions.get(type)?.isAdmitted() !== false),
       status:()=>configuration.instances.map(({ id, type }) => current.isInstanceAdmitted(id)
         ? { id, type, available: current.registry.hasInstance(id), error: current.unavailable.find(entry => entry.id === id)?.error ?? null }
         : { id, type, available: false, error: 'Storage plugin is unavailable.' }),
      subscribe:listener=>{listeners.add(listener);return()=>listeners.delete(listener);},
      subscribeBeforeChange:listener=>{beforeListeners.add(listener);return()=>beforeListeners.delete(listener);},
      subscribeAdmission:listener=>{admissionListeners.add(listener);return()=>admissionListeners.delete(listener);},
      configure:value=>enqueue(admissions=>change(clone(value), true, undefined, true, { admissions }), { admit: true }),
      bindPath:value=>enqueue(async admissions=>{
        if (!fields(value,['identityRoot','instanceId','root','style','caseSensitive','returnAccess','capabilities','purpose'])) throw new TypeError('Invalid storage path binding.');
        const next = clone(configuration), existing = next.prefixes.find(prefix=>prefix.identityRoot===value.identityRoot && (prefix.purpose==='metadata')===(value.purpose==='metadata'));
        if (value.style === 'uri') {
          const accessRoot = existing?.accessRoot ?? '/locations/' + randomUUID();
          next.prefixes = next.prefixes.filter(prefix=>prefix!==existing);
          next.prefixes.push({identityRoot:value.identityRoot,accessRoot,style:'uri',caseSensitive:value.caseSensitive,
            returnAccess:value.returnAccess,purpose:value.purpose});
          next.mounts = next.mounts.filter(mount=>mount.path!==accessRoot);
          next.mounts.push({path:accessRoot,instanceId:value.instanceId,root:value.root??'/',capabilities:value.capabilities});
          return change(next, true, undefined, true, { admissions });
        }
        let accessRoot = existing?.accessRoot;
        let inherited = false;
        if (!accessRoot) {
          const mapping = new IdentityAccessMap(next.mounts);
          for (const prefix of next.prefixes.filter(prefix=>(prefix.purpose==='metadata')===(value.purpose==='metadata'))) mapping.addPrefix(prefix);
          try { accessRoot = mapping.resolve({identityPath:value.identityRoot,style:value.style}); inherited = true; }
          catch (error) { if (error.code !== 'not-found' || value.purpose !== 'metadata' && current.portableMountContract) throw error; }
        }
        accessRoot ??= '/locations/'+randomUUID();
        if (!inherited && !existing) {
          // A parent can be bound after its children. Keep those storage choices
          // visible in the parent's namespace without changing media identities.
          const parent = new IdentityAccessMap(); parent.addPrefix({...value,accessRoot});
          const moves = [];
          for (const prefix of next.prefixes.filter(prefix=>prefix.purpose!=='application' && (prefix.purpose==='metadata')===(value.purpose==='metadata'))) {
            try { moves.push({prefix,from:prefix.accessRoot,to:parent.resolve({identityPath:prefix.identityRoot,style:prefix.style})}); }
            catch (error) { if (error.code !== 'not-found') throw error; }
          }
          moves.sort((left, right) => right.from.length - left.from.length);
          const relocate = location => {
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
        const previousMount = next.mounts.find(mount => mount.path === accessRoot);
        const caseSensitive = value.caseSensitive ?? (inherited ? previousMount?.caseSensitive : existing?.caseSensitive);
        next.prefixes = next.prefixes.filter(prefix=>prefix!==existing);
        next.mounts = next.mounts.filter(mount=>mount.path!==accessRoot);
        if (!inherited) next.prefixes.push({identityRoot:value.identityRoot,accessRoot,style:value.style,caseSensitive,
          returnAccess:value.returnAccess,purpose:value.purpose});
        next.mounts.push({path:accessRoot,instanceId:value.instanceId,root:value.root??'/',capabilities:value.capabilities,
          ...(inherited && caseSensitive !== undefined ? { caseSensitive } : {})});
        return change(next, true, undefined, true, { admissions });
      }, { admit: true }),
      close:()=>{
        if(closing)return closing;
        closed=true;
        readerShutdown.abort();
        return closing=(async()=>{
          unsubscribe(); listeners.clear(); beforeListeners.clear();
          await tail;
          const results = await Promise.allSettled([
            ...[...readers].map(close => close()), ...retiring,
            Promise.all([...current.users, ...current.reads]).then(() => closeStorage(current)),
          ]);
          const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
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
