import path from 'node:path';
import * as fs from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { failureProperty, withCleanup } from './operation-failure.js';
import model from './resources/live-tv-configuration-model.json' with { type: 'json' };
import { createConfigurationReader } from './configuration-xml.js';
import { createConfigurationWriter, readConfigurationFile } from './configuration-file.js';
import type { ConfigurationValues } from './configuration-contract.js';
import type { ListingsProviderInfo } from '../plugins/listings-provider-types.js';
import type { TunerHostInfo } from '../plugins/tuner-provider-types.js';

export const liveTvConfigurationReader = createConfigurationReader(model);
export const serializeLiveTvConfiguration = createConfigurationWriter(model);

export interface LiveTvChannelMapping {
  Name?: string | null;
  Value?: string | null;
}

export interface LiveTvListingsConfiguration extends ListingsProviderInfo {
  ZipCode?: string | null;
  Country?: string | null;
  EnabledTuners?: (string | null)[] | null;
  EnableAllTuners?: boolean;
  ChannelMappings?: (LiveTvChannelMapping | null)[] | null;
  MoviePrefix?: string | null;
  UserAgent?: string | null;
}

/** Values produced by the native XML model and held by the live configuration cache. */
export interface LiveTvConfiguration extends ConfigurationValues {
  GuideDays?: number | null;
  RecordingPath?: string | null;
  MovieRecordingPath?: string | null;
  SeriesRecordingPath?: string | null;
  EnableRecordingSubfolders?: boolean;
  EnableOriginalAudioWithEncodedRecordings?: boolean;
  TunerHosts?: (TunerHostInfo | null)[] | null;
  ListingProviders?: (LiveTvListingsConfiguration | null)[] | null;
  PrePaddingSeconds?: number;
  PostPaddingSeconds?: number;
  MediaLocationsCreated?: (string | null)[] | null;
  RecordingPostProcessor?: string | null;
  RecordingPostProcessorArguments?: string | null;
  SaveRecordingNFO?: boolean;
  SaveRecordingImages?: boolean;
}

export type LiveTvConfigurationValue = LiveTvConfiguration | null;
export type LiveTvCheck = (current: LiveTvConfigurationValue) => void;
export type TunerProviderOrigins = (hostType?: string | null) => readonly string[];
export function configuredTunerOrigins(configuration: LiveTvConfigurationValue, hostId?: string | null, providerPrivateOrigins?: TunerProviderOrigins) {
  const origins = new Set<string>();
  for (const host of configuration?.TunerHosts ?? []) {
    if (!host || hostId !== undefined && host.Id?.toLowerCase() !== hostId?.toLowerCase()) continue;
    const url = host.Url && URL.parse(host.Url);
    if (url && (url.protocol === 'http:' || url.protocol === 'https:')) origins.add(url.origin);
    for (const origin of providerPrivateOrigins?.(host.Type) ?? []) origins.add(origin);
  }
  return [...origins];
}
interface LiveTvFileSystem {
  stat(filename: string): Promise<{ isFile(): boolean; mode?: number }>;
  readFile(filename: string): Promise<Uint8Array>;
  mkdir(directory: string, options: { recursive: true }): Promise<unknown>;
  open(filename: string, flags: 'w'): Promise<{ writeFile(data: Uint8Array): Promise<unknown>; close(): Promise<unknown> }>;
}

interface LiveTvConfigurationOptions {
  configurationDirectoryPath?: string | null;
  fileSystem?: LiveTvFileSystem;
  onError?(error: unknown): unknown;
}

interface LiveTvConfigurationEvent {
  key: string;
  configuration: LiveTvConfigurationValue;
}

interface LiveTvConfigurationEvents {
  updating: [event: LiveTvConfigurationEvent];
  updated: [event: LiveTvConfigurationEvent];
}

export interface LiveTvConfigurationAccess {
  getConfiguration(key?: string): Promise<LiveTvConfigurationValue>;
  saveConfiguration(configuration: LiveTvConfigurationValue, key?: string, check?: LiveTvCheck): Promise<void>;
}

export interface LiveTvSaveReservation {
  readonly active?: boolean;
  readonly completion: Promise<void>;
  commit(access: LiveTvConfigurationAccess): void;
  cancel(): void;
}

interface SaveObserver {
  active: boolean;
  reserve(parent?: LiveTvSaveReservation): LiveTvSaveReservation;
}

interface OperationScope {
  active: boolean;
  observer?: SaveObserver | null;
  reservation?: LiveTvSaveReservation;
}

interface ObserverScope extends OperationScope {
  observer: SaveObserver;
  reservation: LiveTvSaveReservation;
  access: LiveTvConfigurationAccess;
}

const missingFiles: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM']);
const denied: ReadonlySet<unknown> = new Set(['EACCES', 'EPERM']);

function requiredErrorCode(error: unknown) {
  if (error == null) throw new TypeError(`Cannot read properties of ${error} (reading 'code')`);
  return failureProperty(error, 'code');
}

export class LiveTvConfigurationStore extends EventEmitter<LiveTvConfigurationEvents> {
  #configurations = new Map<string, Promise<LiveTvConfigurationValue>>();
  #tail: Promise<unknown> = Promise.resolve();
  #closed = false;
  #closing: Promise<void> | undefined;
  #saveObserver: SaveObserver | undefined;
  #consumerWork = new Set<Promise<void>>();
  #operationWork = new Set<Promise<void>>();

  declare configurationDirectoryPath: LiveTvConfigurationOptions['configurationDirectoryPath'];
  declare fileSystem: LiveTvFileSystem;
  declare onError: (error: unknown) => unknown;

  constructor({ configurationDirectoryPath, fileSystem = fs, onError = () => {} }: LiveTvConfigurationOptions = {}) {
    super();
    Object.assign(this, { configurationDirectoryPath, fileSystem, onError });
  }

  #filename(key: string) {
    if (typeof key !== 'string' || key.toLowerCase() !== 'livetv') throw new TypeError('Unknown Live TV configuration key.');
    return this.configurationDirectoryPath && path.join(this.configurationDirectoryPath, 'livetv.xml');
  }

  async #readConfiguration(key: string): Promise<LiveTvConfigurationValue> {
    const filename = this.#filename(key);
    const defaults = () => liveTvConfigurationReader.defaultConfiguration('livetv');
    if (!filename) return defaults();
    try {
      if (!(await this.fileSystem.stat(filename)).isFile()) return defaults();
    } catch (error) {
      if (missingFiles.has(requiredErrorCode(error))) return defaults();
      throw error;
    }
    try { return await readConfigurationFile(filename, 'livetv', { fileSystem: this.fileSystem, reader: liveTvConfigurationReader }); }
    catch (error) {
      if (requiredErrorCode(error) && !denied.has(requiredErrorCode(error))) throw error;
      this.onError(error);
      return defaults();
    }
  }

  #unavailable(scope?: OperationScope) {
    return scope ? !scope.active || scope.reservation?.active === false : this.#closed;
  }

  #closedError() {
    return Object.assign(new Error('Live TV configuration is closing.'), { status: 503 });
  }

  #report(error: unknown) {
    try { void Promise.resolve(this.onError(error)).catch(() => {}); }
    catch { /* Observer failures cannot undo a saved configuration. */ }
  }

  // A multi-step reader keeps its admission while waiting for mapped storage,
  // but each configuration lookup still observes the current named cache.
  admitRead() {
    if (this.#closed) throw this.#closedError();
    const completion = Promise.withResolvers<void>(), scope = { active: true };
    this.#operationWork.add(completion.promise);
    return Object.freeze({
      getConfiguration: (key = 'livetv') => this.#getConfiguration(key, scope),
      release: () => {
        if (!scope.active) return;
        scope.active = false;
        this.#operationWork.delete(completion.promise);
        completion.resolve();
      },
    });
  }

  // Source validation can await a provider before it saves. Reserve the save
  // observer's dependencies now, while admitting only actual saves as updates.
  admitMutation() {
    if (this.#closed) throw this.#closedError();
    const observer = this.#saveObserver?.active ? this.#saveObserver : null;
    const reserved = observer ? this.#reserveObserver(observer) : null;
    if (observer && !reserved) throw this.#closedError();
    const scope: OperationScope = reserved ?? { active: true, observer: null };
    const completion = Promise.withResolvers<void>();
    this.#operationWork.add(completion.promise);
    return Object.freeze({
      getConfiguration: (key = 'livetv') => this.#getConfiguration(key, scope),
      saveConfiguration: (configuration: LiveTvConfigurationValue, key = 'livetv', check?: LiveTvCheck) => this.#saveConfiguration(configuration, key, scope, check),
      release: () => {
        if (!scope.active) return;
        scope.active = false;
        if (reserved) this.#completeObserver(reserved, false);
        this.#operationWork.delete(completion.promise);
        completion.resolve();
      },
    });
  }

  // The observer reserves its dependencies in the caller's admission stack,
  // independently of the native updating/updated notification contract.
  bindSaveObserver(reserve: SaveObserver['reserve']) {
    if (this.#closed) throw this.#closedError();
    if (this.#saveObserver || typeof reserve !== 'function') throw new TypeError('A single configuration save observer is required.');
    const binding = { active: true, reserve };
    this.#saveObserver = binding;
    return Object.freeze({
      enqueue: () => {
        if (this.#closed || !binding.active) return Promise.reject(this.#closedError());
        const scope = this.#reserveObserver(binding);
        if (!scope) return Promise.resolve();
        this.#completeObserver(scope, true);
        return scope.reservation.completion;
      },
      close: () => { binding.active = false; },
    });
  }

  #reserveObserver(binding: SaveObserver, parent?: OperationScope): ObserverScope | null {
    let reservation: LiveTvSaveReservation;
    try { reservation = binding.reserve(parent?.reservation); }
    catch (error) { this.#report(error); return null; }
    const scope: ObserverScope = { active: true, observer: binding, reservation, access: Object.freeze({
      getConfiguration: (key = 'livetv') => this.#getConfiguration(key, scope),
      saveConfiguration: (configuration: LiveTvConfigurationValue, key = 'livetv', check?: LiveTvCheck) => this.#saveConfiguration(configuration, key, scope, check),
    }) };
    this.#consumerWork.add(reservation.completion);
    const finished = () => { scope.active = false; this.#consumerWork.delete(reservation.completion); };
    reservation.completion.then(finished, finished);
    return scope;
  }

  #completeObserver(scope: ObserverScope | null, saved: boolean) {
    if (!scope) return;
    try { if (saved) scope.reservation.commit(scope.access); else scope.reservation.cancel(); }
    catch (error) { this.#report(error); scope.reservation.cancel(); }
  }

  getConfiguration(key = 'livetv') { return this.#getConfiguration(key); }

  #getConfiguration(key: string, scope?: OperationScope): Promise<LiveTvConfigurationValue> {
    if (this.#unavailable(scope)) return Promise.reject(this.#closedError());
    const cached = this.#configurations.get(key);
    if (cached) return cached;
    const operation = this.#tail.then(() => this.#readConfiguration(key)).catch(error => {
      if (this.#configurations.get(key) === operation) this.#configurations.delete(key);
      throw error;
    });
    this.#tail = operation.catch(() => {});
    this.#configurations.set(key, operation);
    return operation;
  }

  saveConfiguration(configuration: LiveTvConfigurationValue, key = 'livetv', check?: LiveTvCheck) {
    return this.#saveConfiguration(configuration, key, undefined, check);
  }

  #saveConfiguration(configuration: LiveTvConfigurationValue, key: string, scope?: OperationScope,
    check?: LiveTvCheck): Promise<void> {
    if (this.#unavailable(scope)) return Promise.reject(this.#closedError());
    const binding = scope ? scope.observer : this.#saveObserver?.active ? this.#saveObserver : null;
    const consumer = binding ? this.#reserveObserver(binding, scope) : null;
    // Queue any initial load ahead of this save, then observe earlier queued
    // replacements inside the save. A read queued from inside would deadlock.
    const initial = check && this.#getConfiguration(key, scope);
    const operation = this.#tail.then(async () => {
      let saved = false;
      try {
        if (check) check(await (this.#configurations.get(key) ?? initial!));
        const filename = this.#filename(key);
        this.emit('updating', { key, configuration });
        this.#configurations.set(key, Promise.resolve(configuration));
        if (!filename) throw Object.assign(new Error('Native configuration storage is unavailable.'), { status: 501 });
        await this.fileSystem.mkdir(path.dirname(filename), { recursive: true });
        let info;
        try { info = await this.fileSystem.stat(filename); } catch (error) { if (requiredErrorCode(error) !== 'ENOENT') throw error; }
        if (process.platform === 'win32' && info?.isFile() && typeof info.mode === 'number' && !(info.mode & 0o222)) {
          throw Object.assign(new Error('Native configuration is read-only.'), { code: 'EACCES' });
        }
        // Native FileMode.Create truncates before serialization. A serialization
        // or write failure keeps both the new live object and the file prefix.
        const file = await this.fileSystem.open(filename, 'w');
        await withCleanup(() => file.writeFile(serializeLiveTvConfiguration('livetv', configuration)),
          [() => file.close()], 'Live TV configuration writing and closing failed.');
        saved = true;
        this.emit('updated', { key, configuration });
      } finally { this.#completeObserver(consumer, saved); }
    });
    this.#tail = operation.catch(() => {});
    return operation;
  }

  close() {
    this.#closed = true;
    return this.#closing ??= this.#drain();
  }

  async #drain() {
    while (true) {
      const tail = this.#tail;
      await tail;
      await Promise.allSettled([...this.#consumerWork]);
      await Promise.all([...this.#operationWork]);
      if (tail === this.#tail && this.#consumerWork.size === 0 && this.#operationWork.size === 0) return;
    }
  }
}
