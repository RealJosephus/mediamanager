import { StorageError, checkAbort } from './errors.js';
import { storageCapabilityNames } from './contracts.js';
import { readProperty } from './property.js';
import type { StorageAdapter, StorageFactoryContext, StorageLease } from './contracts.js';

export { storageCapabilityNames };

const requiredMethods = ['stat', 'listPage', 'openRead', 'health', 'close'];
const operationCapabilities = Object.freeze({ create: 'write', replace: 'write', mkdir: 'mkdir', delete: 'delete', rename: 'rename', watch: 'watch' });
const requiredCapabilities = new Set<string>(storageCapabilityNames);
const optionalCapabilities = new Set(['writeModified']);

interface AdapterRegistration {
  factory(config: unknown, context: StorageFactoryContext): unknown;
}

interface PendingStorageInstance {
  registration: AdapterRegistration;
  done: PromiseWithResolvers<void>;
}

const field = readProperty;

function storageRegistryFailure(errors: readonly unknown[], fallback: string): unknown {
  if (errors.length === 1) return errors[0];
  const primary = errors[0];
  let message = fallback;
  try { if (primary instanceof Error) { const value = primary.message; if (typeof value === 'string') message = value; } }
  catch { /* Diagnostic properties must not replace an adapter failure. */ }
  const keys = ['code', 'status', 'statusCode'] as const;
  const failure: AggregateError & Partial<Record<typeof keys[number], unknown>> = new AggregateError(errors, message, { cause: primary });
  for (const name of keys) {
    try { const value = field(primary, name); if (value !== undefined) failure[name] = value; }
    catch { /* The primary reason remains available even if a getter throws. */ }
  }
  return failure;
}

async function closeAdapters(instances: readonly StorageLease[]): Promise<void> {
  const results = await Promise.allSettled(instances.map(instance => Promise.resolve().then(() => instance.close())));
  const failures = results.filter(result => result.status === 'rejected').map((result): unknown => result.reason);
  if (failures.length) throw storageRegistryFailure(failures, 'Storage instances failed to close.');
}

function validateAdapter(instance: unknown): asserts instance is StorageAdapter {
  if (requiredMethods.some(method => typeof field(instance, method) !== 'function')) {
    throw new TypeError('The storage adapter does not implement the required contract.');
  }
  if (field(instance, 'openResponse') !== undefined && typeof field(instance, 'openResponse') !== 'function') {
    throw new TypeError('The storage response reader must be a function.');
  }
  if (field(instance, 'resolveStreamSource') !== undefined && typeof field(instance, 'resolveStreamSource') !== 'function') {
    throw new TypeError('The storage stream resolver must be a function.');
  }
  if (field(instance, 'getSpace') !== undefined && typeof field(instance, 'getSpace') !== 'function') {
    throw new TypeError('The storage capacity reader must be a function.');
  }
  const capabilities = field(instance, 'capabilities');
  const capabilityNames = Object.keys(capabilities ?? {});
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)
    || !Object.isFrozen(capabilities)
    || storageCapabilityNames.some(name => !capabilityNames.includes(name))
    || capabilityNames.some(name => !requiredCapabilities.has(name) && !optionalCapabilities.has(name))) {
    throw new TypeError('The storage adapter must expose the complete frozen capability contract.');
  }
  for (const name of storageCapabilityNames) {
    const value = field(capabilities, name);
    if (typeof value !== 'boolean' && (name !== 'randomRead' || value !== 'conditional')) {
      throw new TypeError(`The storage adapter capability ${name} is invalid.`);
    }
  }
  if (Object.hasOwn(capabilities, 'writeModified') && typeof field(capabilities, 'writeModified') !== 'boolean') {
    throw new TypeError('The storage adapter capability writeModified is invalid.');
  }
  for (const [capability, method] of Object.entries(operationCapabilities)) {
    if (field(capabilities, capability) && typeof field(instance, method) !== 'function') {
      throw new TypeError(`The storage adapter capability ${capability} requires ${method}().`);
    }
  }
  if (field(capabilities, 'atomicReplace') && !field(capabilities, 'replace')) {
    throw new TypeError('The storage adapter cannot declare atomicReplace without replace.');
  }
}

export class StorageRegistry {
  #types = new Map<string, AdapterRegistration>();
  #instances = new Map<string, StorageAdapter>();
  #instanceRegistrations = new Map<string, AdapterRegistration>();
  #failures = new Map<string, unknown>();
  #pending = new Map<string, PendingStorageInstance>();
  #closed = false;
  #closing: Promise<void> | undefined;

  registerType(type: string, factory: AdapterRegistration['factory']): void {
    if (this.#closed) throw new StorageError('closed', 'The storage registry is closed.');
    if (typeof type !== 'string' || !type || typeof factory !== 'function') throw new TypeError('A type and factory are required.');
    if (this.#types.has(type)) throw new StorageError('already-exists', 'The storage type is already registered.');
    this.#types.set(type, { factory });
  }

  hasInstance(id: string): boolean { return this.#instances.has(id); }

  async unregisterType(type: string): Promise<void> {
    const registration = this.#types.get(type);
    if (!registration) return;
    this.#types.delete(type);
    await Promise.allSettled([...this.#pending.values()]
      .filter(value => value.registration === registration).map(value => value.done.promise));
    const instances: StorageAdapter[] = [];
    for (const [id, owner] of this.#instanceRegistrations) if (owner === registration) {
      const instance = this.#instances.get(id); if (instance) instances.push(instance);
      this.#instances.delete(id); this.#instanceRegistrations.delete(id);
      this.#failures.delete(id);
    }
    await closeAdapters(instances);
  }

  async createInstance(id: string, type: string, config: unknown, context: StorageFactoryContext = {}): Promise<StorageAdapter> {
    if (this.#closed) throw new StorageError('closed', 'The storage registry is closed.');
    if (typeof id !== 'string' || !id) throw new TypeError('An instance ID is required.');
    if (this.#instances.has(id) || this.#pending.has(id)) throw new StorageError('already-exists', 'The storage instance already exists.');
    const registration = this.#types.get(type);
    if (!registration) throw new StorageError('not-supported', 'The storage type is not registered.');
    const { factory } = registration;
    checkAbort(context.signal);
    const done = Promise.withResolvers<void>();
    this.#pending.set(id, { registration, done });
    let instance: unknown;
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
      try { const close = field(instance, 'close'); if (typeof close === 'function') await close.call(instance); }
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

  getInstance(id: string): StorageAdapter {
    if (this.#closed) throw new StorageError('closed', 'The storage registry is closed.');
    if (this.#failures.has(id)) throw this.#failures.get(id);
    const instance = this.#instances.get(id);
    if (!instance) throw new StorageError('not-supported', 'The storage plugin or instance is unavailable.');
    return instance;
  }

  close(): Promise<void> {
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
