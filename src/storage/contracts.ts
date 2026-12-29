import type { BigIntStats, Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { PluginSetting } from '../plugins/settings.js';
import type { ByteRangeInput, ClosedByteRange, ExactInteger } from './range.js';

export const storageCapabilityNames = Object.freeze([
  'randomRead', 'reliableLength', 'reliableVersion', 'directorySnapshot',
  'create', 'replace', 'mkdir', 'delete', 'rename', 'atomicReplace', 'conditionalWrite', 'directLease', 'watch'
] as const);

export const mountCapabilityNames = Object.freeze([
  'create', 'replace', 'mkdir', 'delete', 'rename', 'conditionalWrite', 'atomicReplace'
] as const);

export type MountCapability = typeof mountCapabilityNames[number];
export type MountCapabilityDeclaration = Readonly<Partial<Record<MountCapability, boolean>>>;
export type StorageCapabilities = Readonly<Record<Exclude<typeof storageCapabilityNames[number], 'randomRead'>, boolean> & {
  randomRead: boolean | 'conditional';
  writeModified?: boolean;
}>;

type Awaitable<Value> = Value | PromiseLike<Value>;
export type StorageBytes = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
export type StorageWriteData = Uint8Array | StorageBytes;
export type StorageHeaders = Readonly<Record<string, string | string[] | undefined>>;
export type StorageTimestamp = string | number | Date;

// Node fetch accepts streamed uploads and requires half duplex for them.
export type StorageFetchRequest = Omit<RequestInit, 'body'> & {
  body?: RequestInit['body'] | AsyncIterable<Uint8Array>;
  duplex?: 'half';
};

export interface StorageRequest {
  signal?: AbortSignal;
  deadline?: number;
}

export interface StorageWriteOptions extends StorageRequest {
  ifMatch?: string;
  overwrite?: boolean;
  atomic?: boolean;
  size?: ExactInteger;
  metadataHidden?: boolean;
  modified?: StorageTimestamp;
  contentType?: string;
}

export interface StorageMkdirOptions extends StorageRequest {
  recursive?: boolean;
}

export interface StorageDeleteOptions extends StorageRequest {
  ifMatch?: string;
  recursive?: boolean;
  force?: boolean;
}

export interface StorageRenameOptions extends StorageRequest {
  ifMatch?: string;
  overwrite?: boolean;
}

export interface StorageStat {
  name?: string;
  kind: 'file' | 'directory';
  size?: ExactInteger | null;
  sizeReliability?: 'reported' | 'strong' | 'unavailable';
  modified?: StorageTimestamp | null;
  created?: StorageTimestamp | null;
  version?: string | null;
  versionReliability?: 'weak' | 'strong' | 'unavailable';
  synthetic?: boolean;
}

export interface StorageDirectoryEntry extends StorageStat {
  name: string;
}

export interface StorageListOptions extends StorageRequest {
  maxPages?: number;
  refresh?: boolean;
  regularEntriesOnly?: boolean;
}

export interface AdapterListOptions extends StorageListOptions {
  cursor?: unknown;
  preferCompletePage?: boolean;
}

export interface StorageDirectoryPage {
  entries: readonly StorageDirectoryEntry[];
  complete: boolean;
  nextCursor?: unknown;
  snapshot?: string | null;
  consistency?: 'snapshot' | 'weak';
  deletionSafe: boolean;
}

export interface StorageReadOptions extends StorageRequest {
  range?: ByteRangeInput | null;
  ifMatch?: string;
  ifRange?: string | string[];
}

export interface StorageResponseOptions extends StorageRequest {
  rangeHeader?: string;
  /** Request the original byte representation for consumers with absolute file offsets. */
  identityEncoding?: boolean;
  ifRange?: string | string[];
  requestHeaders?: Headers | StorageHeaders;
}

export interface StorageLease {
  close(): Awaitable<void>;
}

export interface StorageReadHandle<Bytes extends StorageBytes = StorageBytes> extends StorageLease {
  stream: Bytes;
  version?: string | null;
  size?: ExactInteger | null;
  totalSize?: ExactInteger | null;
  contentLength?: ExactInteger | null;
  contentType?: string | null;
  acceptRanges?: string | null;
  range?: ClosedByteRange | null;
  rangeHonored?: boolean;
  modified?: string | null;
  /** HTTP Date from the same response as modified, before any relay. */
  sourceDate?: string | null;
  status?: number;
}

export interface StorageResponseHandle extends StorageLease {
  statusCode: number;
  headers: StorageHeaders;
  entityTag?: string | null;
  contentLength?: ExactInteger | null;
  stream: StorageBytes;
}

/** A storage plugin may delegate a read without exposing its management credentials. */
export interface StorageStreamSource {
  url: string;
  headers?: Readonly<Record<string, string>>;
  redirectAllowed: boolean;
  expiresAt?: number;
}

export interface StorageReadSnapshot extends StorageLease {
  kind: 'file';
  size: bigint;
  version?: string | null;
  verify?(): Awaitable<void>;
  readAt(position: bigint, buffer: Uint8Array): Awaitable<void>;
}

export interface StorageCapacity {
  freeBytes: ExactInteger;
  usedBytes: ExactInteger;
  deviceId?: string | null;
  storageType?: string | null;
}

export interface StorageWatchEvent {
  path: string;
  type: 'change' | 'rename';
}

export interface StorageWatchOptions extends StorageRequest {
  onChange(event: StorageWatchEvent): unknown;
  onError(error: unknown, state: { terminal: boolean }): unknown;
}

/** Per-instance configuration owned by the storage extension. Secret fields
 * have no defaults and are delivered separately to the admitted factory. */
export interface StorageInstanceSettings {
  readonly label: string;
  readonly fields: readonly PluginSetting[];
  readonly defaults: Readonly<Record<string, unknown>>;
  readonly required: readonly string[];
  readonly scope: readonly string[];
  readonly permissions: readonly MountCapability[];
}

export interface StorageFactoryContext extends StorageRequest {
  uriPrefixes?: readonly { identityRoot: string; caseSensitive?: boolean }[];
  capabilitiesOnly?: boolean;
  existingRootsOnly?: boolean;
  readonly credentials?: Readonly<Record<string, string>>;
}

export interface StorageWriteResult {
  size: ExactInteger;
  atomic: boolean;
  version?: string | null;
}

export interface StorageAdapter extends StorageLease {
  readonly capabilities: StorageCapabilities;
  stat(path: string, options?: StorageRequest): Awaitable<StorageStat>;
  listPage(path: string, options?: AdapterListOptions): Awaitable<StorageDirectoryPage>;
  openRead(path: string, options?: StorageReadOptions): Awaitable<StorageReadHandle>;
  health(options?: StorageRequest): Awaitable<{ state: string; retryAfter?: number | string | null }>;
  openReadSnapshot?(path: string, options?: StorageRequest): Awaitable<StorageReadSnapshot | null | undefined>;
  openResponse?(path: string, options?: StorageResponseOptions): Awaitable<StorageResponseHandle>;
  resolveStreamSource?(path: string, options?: StorageRequest): Awaitable<StorageStreamSource | undefined>;
  getSpace?(path: string, options?: StorageRequest): Awaitable<StorageCapacity | null>;
  watch?(path: string, options: StorageWatchOptions): Awaitable<StorageLease>;
  write?(path: string, data: StorageWriteData, options?: StorageWriteOptions): Awaitable<StorageWriteResult>;
  mkdir?(path: string, options?: StorageMkdirOptions): Awaitable<void>;
  delete?(path: string, options?: StorageDeleteOptions): Awaitable<void>;
  rename?(path: string, destination: string, options?: StorageRenameOptions): Awaitable<void>;
  openFile?(path: string, flags: string, options?: StorageRequest & { metadataHidden?: boolean }): Awaitable<FileHandle & {
    writeSync?(bytes: Uint8Array): number;
  }>;
  fileStat?(path: string, options?: StorageRequest & { bigint?: boolean }): Awaitable<Stats | BigIntStats>;
}
