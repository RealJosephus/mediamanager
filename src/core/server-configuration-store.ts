import * as fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { AsyncLocalStorage } from 'node:async_hooks';
import model from './configuration-model.js';
import { defaultConfiguration, readConfigurationDocument } from './configuration-xml.js';
import { writeConfigurationFile, type ConfigurationWriteFileSystem } from './configuration-file.js';
import { ServerConfigurationPaths } from './server-configuration-paths.js';
import { configurationVersionAliases } from './configuration-version.js';
import type { ConfigurationValues } from './configuration-contract.js';
import { failureProperty } from './operation-failure.js';
import type { XmlNode } from './xml.js';

const serverFields = Object.keys(model.definitions.ServerConfiguration.defaults);
const startupFields = new Set(['ServerName', 'UICulture', 'MetadataCountryCode', 'PreferredMetadataLanguage', 'IsStartupWizardCompleted']);
const closed = () => Object.assign(new Error('Server configuration persistence is closing.'), { code: 'closed', status: 503 });

export interface ContentTypeOverride {
  Name?: string | null;
  Value?: string | null;
}

export interface PluginRepositoryConfiguration {
  Name?: string | null;
  Url?: string | null;
  Enabled?: boolean;
}

export interface CastReceiverApplication {
  Id?: string | null;
  Name?: string | null;
}

export interface TrickplayConfiguration {
  Interval: number;
  TileWidth: number;
  TileHeight: number;
  WidthResolutions?: readonly number[] | null;
  JpegQuality?: number;
  Qscale?: number;
  ProcessThreads?: number;
  ProcessPriority?: string | number;
  EnableHwAcceleration?: boolean;
  EnableHwEncoding?: boolean;
  EnableKeyFrameOnlyExtraction?: boolean;
  ScanBehavior?: string | number;
}

export interface ServerConfigurationValues extends ConfigurationValues {
  MetadataPath?: string | null;
  CachePath?: string | null;
  PreviousVersion?: string | null;
  PreviousVersionStr?: string | null;
  ContentTypes?: (ContentTypeOverride | null)[] | null;
  PluginRepositories?: (PluginRepositoryConfiguration | null)[] | null;
  ServerName?: string | null;
  UICulture?: string | null;
  MetadataCountryCode?: string | null;
  DisableLiveTvChannelUserDataName?: boolean;
  ImageSavingConvention?: string | number | null;
  MetadataOptions?: readonly ({ ItemType?: string | null; DisabledMetadataSavers?: readonly (string | null)[] | null;
    LocalMetadataReaderOrder?: readonly (string | null)[] | null; DisabledMetadataFetchers?: readonly (string | null)[] | null;
    MetadataFetcherOrder?: readonly (string | null)[] | null; DisabledImageFetchers?: readonly (string | null)[] | null;
    ImageFetcherOrder?: readonly (string | null)[] | null } | null)[] | null;
  PreferredMetadataLanguage?: string | null;
  IsStartupWizardCompleted?: boolean;
  IsPortAuthorized?: boolean;
  CastReceiverApplications?: readonly (CastReceiverApplication | null)[] | null;
  EnableCaseSensitiveItemIds?: boolean;
  EnableNormalizedItemByNameIds?: boolean | null;
  EnableGroupingMoviesIntoCollections?: boolean;
  EnableGroupingShowsIntoCollections?: boolean;
  InactiveSessionThreshold?: number | null;
  LibraryMonitorDelay?: number | null;
  LibraryScanFanoutConcurrency?: number | null;
  QuickConnectAvailable?: boolean | null;
  MinResumePct?: number;
  ParallelImageEncodingLimit?: number;
  MaxResumePct?: number;
  MinResumeDurationSeconds?: number;
  MinAudiobookResume?: number;
  MaxAudiobookResume?: number;
  RemoteClientBitrateLimit?: number | null;
  ImageExtractionTimeoutMs?: number;
  ChapterImageResolution?: string | number | null;
  DummyChapterDuration?: number;
  TrickplayOptions?: TrickplayConfiguration | null;
  PathSubstitutions?: readonly ({ From?: string | null; To?: string | null } | null)[] | null;
}

type StartupConfigurationValues = Partial<Pick<ServerConfigurationValues,
  'ServerName' | 'UICulture' | 'MetadataCountryCode' | 'PreferredMetadataLanguage' | 'IsStartupWizardCompleted'>>;
type PathOptions = ConstructorParameters<typeof ServerConfigurationPaths>[0];
type ServerFileSystem = NonNullable<PathOptions['fileSystem']> & Pick<typeof fs, 'readFile'> & ConfigurationWriteFileSystem;

interface ServerConfigurationOptions extends PathOptions {
  configuration: ServerConfigurationValues;
  configurationDirectoryPath: string;
  fileSystem?: ServerFileSystem;
  onError?(error: unknown): unknown;
}

interface ServerConfigurationEvents {
  updating: [value: ServerConfigurationValues];
  updated: [];
}

export class ServerConfigurationStore extends EventEmitter<ServerConfigurationEvents> {
  #closed = false;
  #tail: Promise<void> = Promise.resolve();
  #initialization: Promise<void> | undefined;
  #events = new Set<Promise<void>>();
  #operations = new Set<Promise<void>>();
  #activity = new AsyncLocalStorage<{ active: boolean; inline: boolean }>();
  #closing: Promise<void> | undefined;

  declare configuration: ServerConfigurationValues;
  declare applicationPaths: PathOptions['applicationPaths'];
  declare fileSystem: ServerFileSystem;
  declare onError: (error: unknown) => unknown;
  declare directory: string;
  declare filename: string;
  declare paths: ServerConfigurationPaths;

  constructor({ configuration, configurationDirectoryPath, applicationPaths, metadataFileSystem, fileSystem = fs,
    onError = () => {} }: ServerConfigurationOptions) {
    super();
    if (!configuration || !path.isAbsolute(configurationDirectoryPath ?? '') || !applicationPaths
      || !path.isAbsolute(applicationPaths.programDataPath ?? '') || !path.isAbsolute(applicationPaths.defaultMetadataPath ?? '')) {
      throw new TypeError('Server configuration persistence requires configuration, shared application paths and an absolute configuration directory.');
    }
    configurationVersionAliases(configuration);
    const defaults = defaultConfiguration('server');
    for (const name of serverFields) if (!Object.hasOwn(configuration, name)) configuration[name] = defaults[name];
    Object.assign(this, { configuration, applicationPaths, fileSystem, onError, directory: path.resolve(configurationDirectoryPath) });
    this.filename = path.join(this.directory, 'system.xml');
    this.paths = new ServerConfigurationPaths({ applicationPaths, metadataFileSystem, fileSystem });
  }

  initialize() {
    return this.#initialization ??= this.#enqueue(async () => {
      await this.paths.updateCache(this.configuration);
      await this.paths.updateMetadata(this.configuration);
    }, false).catch(error => { this.#initialization = undefined; throw error; });
  }

  replaceConfiguration(value: ServerConfigurationValues, check?: (current: ServerConfigurationValues) => void) {
    return this.#enqueue(async () => {
      if (!value) throw new TypeError('A server configuration is required.');
      check?.(this.configuration);
      configurationVersionAliases(value);
      await this.paths.validateMetadata(this.configuration, value);
      this.#updating(value);
      await this.paths.validateCache(this.configuration, value);
      this.configuration = value;
      await this.#saveServer();
    });
  }

  saveConfiguration() { return this.#enqueue(() => this.#saveServer()); }

  updateContentTypes(transform: (entries: (ContentTypeOverride | null)[]) => (ContentTypeOverride | null)[],
    check?: () => Promise<void>) {
    return this.#enqueue(async () => {
      if (check) await check();
      this.configuration.ContentTypes = transform(structuredClone(this.configuration.ContentTypes ?? []));
      await this.#saveServer();
    });
  }

  updatePluginRepositories(repositories: (PluginRepositoryConfiguration | null)[] | null,
    check?: (current: ServerConfigurationValues) => void) {
    return this.#enqueue(async () => {
      check?.(this.configuration);
      const PluginRepositories = structuredClone(repositories);
      await this.#save('system.xml', 'server', { ...this.configuration, PluginRepositories });
      this.configuration.PluginRepositories = PluginRepositories;
      this.#updated();
    });
  }

  updateServerValues(values: StartupConfigurationValues, check?: () => void) {
    if (Object.keys(values).some(name => !startupFields.has(name))) throw new TypeError('Unsupported server configuration field.');
    return this.#enqueue(async () => {
      check?.();
      Object.assign(this.configuration, values);
      await this.#saveServer();
    });
  }

  #enqueue(work: () => Promise<void>, initialized = true): Promise<void> {
    const permission = this.#activity.getStore();
    const internal = permission?.active === true, inline = internal && permission.inline;
    if (this.#closed && !internal) return Promise.reject(closed());
    if (initialized && !this.#initialization) return Promise.reject(new Error('Server configuration persistence must be initialized before use.'));
    const initialization = this.#initialization;
    const operation = inline ? this.#run(work) : this.#tail.then(async () => {
      if (initialized) await initialization;
      return this.#run(work);
    });
    if (!inline) this.#tail = operation.catch(() => {});
    this.#operations.add(operation);
    void operation.then(() => this.#operations.delete(operation), () => this.#operations.delete(operation));
    return operation;
  }

  #run<T>(work: () => T, inline = true): Promise<Awaited<T>> {
    const permission = { active: true, inline };
    return this.#activity.run(permission, () => {
      try {
        const value = work();
        if (typeof failureProperty(value, 'then') !== 'function') {
          permission.active = false; return Promise.resolve(value);
        }
        return Promise.resolve(value).finally(() => { permission.active = false; });
      } catch (error) { permission.active = false; return Promise.reject(error); }
    });
  }

  #updating(value: ServerConfigurationValues) {
    for (const handler of this.rawListeners('updating')) {
      const permission = { active: true, inline: true };
      this.#activity.run(permission, () => {
        try { handler.call(this, value); }
        finally { permission.active = false; }
      });
    }
  }

  async #saveServer() {
    await this.#save('system.xml', 'server', this.configuration);
    await this.paths.updateMetadata(this.configuration);
    await this.paths.updateCache(this.configuration);
    this.#updated();
  }

  async #save(name: string, root: string, value: ServerConfigurationValues) {
    const filename = path.join(this.directory, name);
    await this.fileSystem.mkdir(this.directory, { recursive: true });
    let source: XmlNode | undefined;
    try { source = readConfigurationDocument(await this.fileSystem.readFile(filename), root).node; }
    catch { /* A missing, unreadable or invalid old document does not prevent a new save. */ }
    await writeConfigurationFile(filename, root, value, { fileSystem: this.fileSystem, source });
  }

  #updated() {
    const handlers = this.rawListeners('updated');
    if (!handlers.length) return;
    const task = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
      // Queued handlers do not own the serialization tail. Their accepted
      // saves enter it normally, including while external admission is closed.
      for (const handler of handlers) await this.#run(() => handler.call(this), false);
    }).catch(async error => { try { await this.onError(error); } catch { /* Error reporting must not invalidate a completed save. */ } });
    this.#events.add(task);
    void task.finally(() => this.#events.delete(task));
  }

  close() {
    this.#closed = true;
    return this.#closing ??= (async () => {
      for (;;) {
        await this.#tail;
        const pending = [...this.#operations, ...this.#events];
        if (!pending.length) return;
        await Promise.allSettled(pending);
      }
    })();
  }
}
