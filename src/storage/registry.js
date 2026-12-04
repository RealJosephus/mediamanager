import { StorageError, checkAbort } from './errors.js';

const requiredMethods = ['stat', 'listPage', 'openRead', 'health', 'close'];
const operationCapabilities = Object.freeze({ create: 'write', replace: 'write', mkdir: 'mkdir', delete: 'delete', rename: 'rename', watch: 'watch' });
export const storageCapabilityNames = Object.freeze([
  'randomRead', 'reliableLength', 'reliableVersion', 'directorySnapshot',
  'create', 'replace', 'mkdir', 'delete', 'rename', 'atomicReplace', 'conditionalWrite', 'directLease', 'watch'
]);
const optionalCapabilities = new Set(['writeModified']);

function storageRegistryFailure(errors, fallback) {
  if (errors.length === 1) return errors[0];
  const primary = errors[0];
  let message = fallback;
  try { if (primary instanceof Error) { const value = primary.message; if (typeof value === 'string') message = value; } }
  catch { /* Diagnostic properties must not replace an adapter failure. */ }
  const failure = new AggregateError(errors, message, { cause: primary });
  for (const name of ['code', 'status', 'statusCode']) {
    try { const value = primary?.[name]; if (value !== undefined) failure[name] = value; }
    catch { /* The primary reason remains available even if a getter throws. */ }
  }
  return failure;
}

async function closeAdapters(instances) {
  const results = await Promise.allSettled(instances.map(instance => Promise.resolve().then(() => instance.close())));
  const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
  if (failures.length) throw storageRegistryFailure(failures, 'Storage instances failed to close.');
}

function validateAdapter(instance) {
  if (requiredMethods.some(method => typeof instance?.[method] !== 'function')) {
    throw new TypeError('The storage adapter does not implement the required contract.');
  }
  if (instance.openResponse !== undefined && typeof instance.openResponse !== 'function') {
    throw new TypeError('The storage response reader must be a function.');
  }
  if (instance.getSpace !== undefined && typeof instance.getSpace !== 'function') {
    throw new TypeError('The storage capacity reader must be a function.');
  }
  const capabilities = instance.capabilities;
  const capabilityNames = Object.keys(capabilities ?? {});
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)
    || !Object.isFrozen(capabilities)
    || storageCapabilityNames.some(name => !capabilityNames.includes(name))
    || capabilityNames.some(name => !storageCapabilityNames.includes(name) && !optionalCapabilities.has(name))) {
    throw new TypeError('The storage adapter must expose the complete frozen capability contract.');
  }
  for (const name of storageCapabilityNames) {
    const value = capabilities[name];
    if (name === 'randomRead' ? ![true, false, 'conditional'].includes(value) : typeof value !== 'boolean') {
      throw new TypeError(`The storage adapter capability ${name} is invalid.`);
    }
  }
  if (Object.hasOwn(capabilities, 'writeModified') && typeof capabilities.writeModified !== 'boolean') {
    throw new TypeError('The storage adapter capability writeModified is invalid.');
  }
  for (const [capability, method] of Object.entries(operationCapabilities)) {
    if (capabilities[capability] && typeof instance[method] !== 'function') {
      throw new TypeError(`The storage adapter capability ${capability} requires ${method}().`);
    }
  }
  if (capabilities.atomicReplace && !capabilities.replace) {
    throw new TypeError('The storage adapter cannot declare atomicReplace without replace.');
  }
}

export class StorageRegistry {
  #types = new Map();
  #instances = new Map();
  #instanceRegistrations = new Map();
  #failures = new Map();
  #pending = new Map();
  #closed = false;
  #closing;

  registerType(type, factory) {
    if (this.#closed) throw new StorageError('closed', 'The storage registry is closed.');
    if (typeof type !== 'string' || !type || typeof factory !== 'function') throw new TypeError('A type and factory are required.');
    if (this.#types.has(type)) throw new StorageError('already-exists', 'The storage type is already registered.');
    this.#types.set(type, { factory });
  }

  hasInstance(id) { return this.#instances.has(id); }

  async unregisterType(type) {
    const registration = this.#types.get(type);
    if (!registration) return;
    this.#types.delete(type);
    await Promise.allSettled([...this.#pending.values()]
      .filter(value => value.registration === registration).map(value => value.done.promise));
    const instances = [];
    for (const [id, owner] of this.#instanceRegistrations) if (owner === registration) {
      const instance = this.#instances.get(id); if (instance) instances.push(instance);
      this.#instances.delete(id); this.#instanceRegistrations.delete(id);
      this.#failures.delete(id);
    }
    await closeAdapters(instances);
  }

  async createInstance(id, type, config, context = {}) {
    if (this.#closed) throw new StorageError('closed', 'The storage registry is closed.');
    if (typeof id !== 'string' || !id) throw new TypeError('An instance ID is required.');
    if (this.#instances.has(id) || this.#pending.has(id)) throw new StorageError('already-exists', 'The storage instance already exists.');
    const registration = this.#types.get(type);
    if (!registration) throw new StorageError('not-supported', 'The storage type is not registered.');
    const { factory } = registration;
    checkAbort(context.signal);
    const done = Promise.withResolvers();
    this.#pending.set(id, { registration, done });
    let instance;
    try {
      instance = await factory(config, context);
      validateAdapter(instance);
      checkAbort(context.signal);
      if (this.#closed) throw new StorageError('closed', 'The storage registry closed during initialization.');
      if (this.#types.get(type) !== registration) throw new StorageError('not-supported', 'The storage type was removed during initialization.');
      this.#instances.set(id, instance);
      this.#failures.delete(id);
      this.#instanceRegistrations.set(id, registration);
      return instance;
    } catch (error) {
      const errors = [error];
      try { const close = instance?.close; if (typeof close === 'function') await close.call(instance); }
      catch (cleanup) { errors.push(cleanup); }
      const failure = storageRegistryFailure(errors, 'Storage initialization and cleanup failed.');
      if (!this.#closed && this.#types.get(type) === registration) {
        this.#failures.set(id, failure);
        this.#instanceRegistrations.set(id, registration);
      }
      throw failure;
    } finally {
      this.#pending.delete(id);
      done.resolve();
    }
  }

  getInstance(id) {
    if (this.#closed) throw new StorageError('closed', 'The storage registry is closed.');
    if (this.#failures.has(id)) throw this.#failures.get(id);
    const instance = this.#instances.get(id);
    if (!instance) throw new StorageError('not-supported', 'The storage plugin or instance is unavailable.');
    return instance;
  }

  close() {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    return this.#closing = (async () => {
      await Promise.allSettled([...this.#pending.values()].map(value => value.done.promise));
      const closing = closeAdapters([...this.#instances.values()]);
      this.#instances.clear();
      this.#instanceRegistrations.clear();
      this.#failures.clear();
      await closing;
    })();
  }
}
