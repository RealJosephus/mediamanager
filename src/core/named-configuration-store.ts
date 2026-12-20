import * as fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { AsyncLocalStorage } from 'node:async_hooks';
import { lowerInvariant } from './identity.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { clrTrim } from '../metadata/whitespace.js';
import { defaultConfiguration, readConfigurationDocument } from './configuration-xml.js';
import { writeConfigurationFile, type ConfigurationReadFileSystem, type ConfigurationWriteFileSystem } from './configuration-file.js';
import { networkConfigurationBaseUrl } from './network-configuration.js';
import type { NativeNetworkConfiguration } from './network-configuration.js';
import type { ConfigurationValues, NativeEncodingConfiguration, XbmcMetadataConfiguration } from './configuration-contract.js';
import { failureProperty } from './operation-failure.js';
import type { XmlNode } from './xml.js';

export const namedConfigurationRoots = Object.freeze(['encoding', 'metadata', 'xbmcmetadata', 'network'] as const);
export type NamedConfigurationRoot = (typeof namedConfigurationRoots)[number];
export const namedConfigurationRoot = (key: unknown) => namedConfigurationRoots.find(root => ordinalIgnoreCaseEquals(root, key));
const closed = () => Object.assign(new Error('Named configuration persistence is closing.'), { code: 'closed', status: 503 });
const missing = (key: string) => Object.assign(new Error('Configuration with key ' + key + ' not found.'), { code: 'configuration-not-found', status: 404 });
const existenceFailures: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EINVAL', 'ENAMETOOLONG', 'ELOOP', 'EIO', 'ENODEV', 'ENXIO', 'ERR_INVALID_ARG_VALUE']);
const nonempty = (value: string | null | undefined): value is string => value != null && clrTrim(value) !== '';
const publicIoFailure = (error: unknown) => {
  const code = failureProperty(error, 'code');
  if ((code === 'ENOENT' || code === 'ENOTDIR') && failureProperty(error, 'status') == null && failureProperty(error, 'statusCode') == null) {
    Object.assign(Object(error), { status: 404 });
  }
  return error;
};

interface EncodingPathValues extends ConfigurationValues {
  TranscodingTempPath?: string | null;
  EncoderAppPath?: string | null;
}

function currentValue(config: ConfigurationValues | null, name: string) {
  if (config === null) throw new TypeError(`Cannot read properties of null (reading '${name}')`);
  return config[name];
}

interface NamedFileSystem extends ConfigurationReadFileSystem, ConfigurationWriteFileSystem {
  stat(filename: string): Promise<{ isDirectory(): boolean }>;
  mkdir(directory: string, options: { recursive: true }): Promise<unknown>;
}
type NamedConfigurationValue = ConfigurationValues | null;
interface NamedConfigurationDiagnostic {
  key: string;
  filename: string;
  phase: 'configuration-read' | 'configuration-xml';
}

interface NamedConfigurationOptions {
  configurationDirectoryPath?: string | null;
  fileSystem?: NamedFileSystem;
  onError?(error: unknown, context: NamedConfigurationDiagnostic): unknown;
  loadedConfigurations?: Iterable<readonly [key: string, value: NamedConfigurationValue]>;
}

export interface NamedConfigurationEvent {
  key: string;
  configuration: ConfigurationValues;
}

interface NamedConfigurationEvents {
  updating: [event: NamedConfigurationEvent];
  updated: [event: NamedConfigurationEvent];
}

export class NamedConfigurationStore extends EventEmitter<NamedConfigurationEvents> {
  #current = new Map<string, NamedConfigurationValue>();
  #loading = new Map<string, { work: Promise<NamedConfigurationValue>; internal: boolean }>();
  #tail: Promise<unknown> = Promise.resolve();
  #closed = false;
  #closing: Promise<void> | undefined;
  #operations = new Set<Promise<unknown>>();
  #activity = new AsyncLocalStorage<{ active: boolean }>();

  declare directory: string;
  declare fileSystem: NamedFileSystem;
  declare onError: (error: unknown, context: NamedConfigurationDiagnostic) => unknown;

  constructor({ configurationDirectoryPath, fileSystem = fs, onError = () => {}, loadedConfigurations = [] }: NamedConfigurationOptions = {}) {
    super();
    if (configurationDirectoryPath == null || !path.isAbsolute(configurationDirectoryPath)) throw new TypeError('Named configuration persistence requires an absolute configuration directory.');
    Object.assign(this, { directory: path.resolve(configurationDirectoryPath), fileSystem, onError });
    for (const [key, value] of loadedConfigurations) {
      const root = this.#root(key);
      if (root === 'network') {
        if (value === null) throw new TypeError('Cannot convert undefined or null to object');
        this.#current.set(key, networkConfigurationBaseUrl(value));
      } else {
        this.#current.set(key, value);
      }
    }
  }

  #root(key: string) {
    const root = namedConfigurationRoot(key);
    if (!root) throw missing(key);
    return root;
  }

  #filename(key: string) { return path.join(this.directory, lowerInvariant(key) + '.xml'); }

  #enqueue<T>(operation: () => T): Promise<Awaited<T>> {
    const internal = this.#activity.getStore()?.active === true;
    if (this.#closed && !internal) return Promise.reject(closed());
    const work = internal ? this.#run(operation) : this.#tail.then(() => this.#run(operation));
    if (!internal) this.#tail = work.catch(() => {});
    this.#operations.add(work);
    void work.then(() => this.#operations.delete(work), () => this.#operations.delete(work));
    return work;
  }

  #run<T>(operation: () => T): Promise<Awaited<T>> {
    const permission = { active: true };
    return this.#activity.run(permission, () => {
      try {
        const value = operation();
        if (typeof failureProperty(value, 'then') !== 'function') {
          permission.active = false; return Promise.resolve(value);
        }
        return Promise.resolve(value).finally(() => { permission.active = false; });
      } catch (error) { permission.active = false; return Promise.reject(error); }
    });
  }

  #updating(event: NamedConfigurationEvent) {
    for (const handler of this.rawListeners('updating')) {
      const permission = { active: true };
      this.#activity.run(permission, () => {
        try { handler.call(this, event); }
        finally { permission.active = false; }
      });
    }
  }

  async #diagnose(error: unknown, context: NamedConfigurationDiagnostic) {
    try { await this.onError(error, context); }
    catch (failure) { throw new AggregateError([error, failure], 'Named configuration load diagnostics failed.', { cause: error }); }
  }

  async #read(key: string, root: NamedConfigurationRoot) {
    const filename = this.#filename(key), defaults = () => defaultConfiguration(root);
    try { if ((await this.fileSystem.stat(filename)).isDirectory()) return defaults(); }
    catch (error) { if (existenceFailures.has(failureProperty(error, 'code'))) return defaults(); throw error; }
    let bytes: Uint8Array;
    try { bytes = await this.fileSystem.readFile(filename); }
    catch (error) {
      // A failed read after File.Exists is distinct from an absent file. Native
      // I/O failures propagate; access denial is logged before using defaults.
      const code = failureProperty(error, 'code');
      if (code !== 'EACCES' && code !== 'EPERM') throw publicIoFailure(error);
      await this.#diagnose(error, { key, filename, phase: 'configuration-read' }); return defaults();
    }
    try { return readConfigurationDocument(bytes, root).value; }
    catch (error) { await this.#diagnose(error, { key, filename, phase: 'configuration-xml' }); return defaults(); }
  }

  async #ensureCurrent(key: string, root: NamedConfigurationRoot) {
    const current = this.#current.get(key);
    if (current !== undefined) return current;
    const loaded = await this.#read(key, root);
    this.#current.set(key, loaded);
    return loaded;
  }

  getConfiguration(key: string): Promise<NamedConfigurationValue> {
    const internal = this.#activity.getStore()?.active === true;
    if (this.#closed && !internal) return Promise.reject(closed());
    let root: NamedConfigurationRoot;
    try { root = this.#root(key); } catch (error) { return Promise.reject(error); }
    const current = this.#current.get(key);
    if (current !== undefined) return Promise.resolve(current);
    const loading = this.#loading.get(key);
    // An external cold read can be queued behind this handler's own save.
    // It cannot satisfy a reentrant read until that handler has returned.
    if (loading && (!internal || loading.internal)) return loading.work;
    const work = this.#enqueue(() => this.#ensureCurrent(key, root));
    const entry = { work, internal }; this.#loading.set(key, entry);
    const completed = () => { if (this.#loading.get(key) === entry) this.#loading.delete(key); };
    void work.then(completed, completed);
    return work;
  }

  getCurrentConfiguration(key: 'encoding'): NativeEncodingConfiguration | null;
  getCurrentConfiguration(key: 'network'): NativeNetworkConfiguration | null;
  getCurrentConfiguration(key: 'xbmcmetadata'): XbmcMetadataConfiguration | null;
  getCurrentConfiguration(key: string): NamedConfigurationValue;
  getCurrentConfiguration(key: string): NamedConfigurationValue {
    this.#root(key);
    const current = this.#current.get(key);
    if (current === undefined) throw Object.assign(new Error('Named configuration has not been loaded: ' + key), { code: 'configuration-not-loaded', status: 503 });
    return current;
  }

  saveConfiguration(key: string, configuration: EncodingPathValues, check?: (current: NamedConfigurationValue) => void) {
    return this.#enqueue(async () => {
      const root = namedConfigurationRoot(key);
      if (!root) throw Object.assign(new Error('No configuration factory is registered for ' + key + '.'), { code: 'configuration-factory-not-found' });
      if (configuration == null) throw new TypeError('A named configuration value is required.');
      if (check) check(await this.#ensureCurrent(key, root));
      if (root === 'network') networkConfigurationBaseUrl(configuration);
      if (root === 'encoding') {
        const current = await this.#ensureCurrent(key, root);
        if (nonempty(configuration.TranscodingTempPath) && configuration.TranscodingTempPath !== currentValue(current, 'TranscodingTempPath')) {
          let directory = false, failure;
          try { directory = (await this.fileSystem.stat(configuration.TranscodingTempPath)).isDirectory(); }
          catch (error) { if (!existenceFailures.has(failureProperty(error, 'code'))) throw error; failure = error; }
          if (!directory) throw Object.assign(new Error(configuration.TranscodingTempPath + ' does not exist.', failure ? { cause: failure } : undefined), { code: 'ENOENT', status: 404 });
        }
        if (nonempty(configuration.EncoderAppPath) && configuration.EncoderAppPath !== currentValue(current, 'EncoderAppPath')) {
          throw Object.assign(new Error('Unable to update encoder app path.'), { code: 'encoder-path-change-not-supported' });
        }
      }
      this.#updating({ key, configuration });
      this.#current.set(key, configuration);
      const filename = this.#filename(key);
      try {
        await this.fileSystem.mkdir(this.directory, { recursive: true });
        let source: XmlNode | undefined;
        try { source = readConfigurationDocument(await this.fileSystem.readFile(filename), root).node; }
        catch { /* Native saving does not require an old document to be readable. */ }
        await writeConfigurationFile(filename, root, configuration, { fileSystem: this.fileSystem, source });
      } catch (error) { throw publicIoFailure(error); }
      const event = { key, configuration };
      for (const handler of this.rawListeners('updated')) await this.#run(() => handler.call(this, event));
    });
  }

  close() {
    this.#closed = true;
    return this.#closing ??= (async () => {
      for (;;) {
        await this.#tail;
        const pending = [...this.#operations];
        if (!pending.length) return;
        await Promise.allSettled(pending);
      }
    })();
  }
}
