import path from 'node:path';
import { failureProperty } from '../core/operation-failure.js';
import { nativeCacheWriteBytes } from '../core/native-cache-write.js';
import type { TunerFileSystem } from './tuner-provider-types.js';

// Method shapes follow the designated ITunerHost, IListingsProvider, IChannel
// and IRequiresMediaInfoCallback interfaces. These are Node plugin operations,
// not public HTTP DTOs or permission to run recording/transcoding executors.
export const liveTvSignalPositions = Object.freeze({
  tuner: Object.freeze({ getChannels: 1, getChannelListing: 1, getChannelStream: 3, getChannelStreamMediaSources: 1, discoverDevices: 1, validate: 1, deleteHostCache: 1 }),
  listings: Object.freeze({ getPrograms: 4, validate: 3, getLineups: 3, getChannels: 1, getCountries: 0, invalidateCache: 1,
    downloadArtwork: 2, canDownloadImage: 1, reportImageSuccess: 1, reportImageFailure: 2 }),
  channel: Object.freeze({ getChannelFeatures: 0, isEnabledFor: 1, getChannelItems: 1,
    getChannelImage: 1, getSupportedChannelImages: 0, getChannelItemMediaInfo: 1,
    getLatestMedia: 1, getCacheKey: 1, canDelete: 1, deleteItem: 1 }),
});

export type LiveTvExtensionKind = keyof typeof liveTvSignalPositions;

/** Preserve the bytes beyond the serialized prefix as BaseTunerHost's OpenWrite does. */
export async function writeTunerChannelCache(fileSystem: TunerFileSystem, filename: string, channels: string, signal: AbortSignal) {
  signal.throwIfAborted();
  await fileSystem.mkdir(path.dirname(filename), { recursive: true });
  const previous = await fileSystem.readFile(filename, { signal }).catch(error => {
    if (failureProperty(error, 'code') !== 'ENOENT') throw error;
    return undefined;
  });
  signal.throwIfAborted();
  await fileSystem.writeFile(filename, nativeCacheWriteBytes(channels, previous), { signal, atomic: true });
}

export interface LiveTvSource extends Readonly<Record<string, unknown>> {
  mode: 'native' | 'device';
  profile?: string;
  mediaSource: Readonly<Record<string, unknown>>;
}

export interface IdentifiedLiveTvSource extends LiveTvSource {
  mediaSource: Readonly<Record<string, unknown>> & { readonly Id: string; readonly Path: string };
}

export interface OwnedLiveTvStream extends IdentifiedLiveTvSource {
  tunerHostId: string | null;
  close(): unknown;
  stream?: { [Symbol.asyncIterator](): unknown };
  sharing?: { enabled: boolean; retain(options: { signal?: AbortSignal }): unknown };
}

type Work<Result> = Result | PromiseLike<Result>;
type ChannelEnum = string | number;
type ChannelRequest = { signal?: AbortSignal };
type ChannelImage = { bytes: Uint8Array; mimeType: string };
export interface ChannelProviderFeatures {
  ContentTypes?: readonly ChannelEnum[] | null;
  DefaultSortFields?: readonly ChannelEnum[] | null;
  MaxPageSize?: number | null;
  MediaTypes?: readonly ChannelEnum[] | null;
  SupportsSortOrderToggle?: boolean | null;
  SupportsContentDownloading?: boolean | null;
  AutoRefreshLevels?: number | null;
}
interface ChannelProviderItemsQuery {
  UserId: string;
  FolderId?: string | null;
  StartIndex?: number | null;
  Limit?: number | null;
  SortBy?: ChannelEnum | null;
  SortDescending?: boolean;
}
export interface ChannelProvider {
  type: string;
  name: string;
  description?: string | null;
  parentalRating?: ChannelEnum | null;
  dataVersion?: string | null;
  attributes?: readonly string[];
  supportsMediaProbe?: boolean;
  disableMediaSourceDisplay?: boolean;
  getChannelFeatures(options?: ChannelRequest): Work<ChannelProviderFeatures>;
  isEnabledFor(userId: string, options?: ChannelRequest): Work<boolean>;
  getChannelItems(query: ChannelProviderItemsQuery, options?: ChannelRequest): Work<ChannelProviderItemResult | null | undefined>;
  getChannelImage(type: ChannelEnum | undefined, options?: ChannelRequest): Work<ChannelImage | null>;
  getSupportedChannelImages(options?: ChannelRequest): Work<readonly ChannelEnum[]>;
  getChannelItemMediaInfo?(id: string, options?: ChannelRequest): Work<readonly IdentifiedLiveTvSource[]>;
  getLatestMedia?(query: object, options?: ChannelRequest): Work<readonly object[]>;
  getCacheKey?(userId: string | null, options?: ChannelRequest): Work<string | null | undefined>;
  canDelete?(item: NativeItemEntity, options?: ChannelRequest): Work<boolean>;
  deleteItem?(externalId: string | null | undefined, options?: ChannelRequest): Work<unknown>;
}

const required: Readonly<Record<LiveTvExtensionKind, readonly string[]>> = {
  tuner: ['getChannels', 'getChannelStream', 'getChannelStreamMediaSources', 'discoverDevices'],
  listings: ['getPrograms', 'validate', 'getLineups', 'getChannels'],
  channel: ['getChannelFeatures', 'isEnabledFor', 'getChannelItems', 'getChannelImage', 'getSupportedChannelImages'],
};
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const unsupported = (message: string) => Object.assign(new Error(message), { status: 400, statusCode: 400, code: 'not-supported' });
const encodedProfile = (value: unknown) => /^(?:heavy|mobile|internet\d*)(?:_|$)/iu.test(String(value));
const defaultDeviceProfiles: ReadonlySet<unknown> = new Set(['heavy', 'mobile', 'internet240', 'internet360', 'internet480', 'internet540', 'internet720']);
const validProfileName = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/iu.test(value) && value.toLowerCase() !== 'native';
const executableMembers = new Set(['transcode', 'openTranscoder', 'startTranscoding', 'startRecording', 'record', 'openRecording']);

export function isLiveTvExtensionKind(kind: unknown): kind is LiveTvExtensionKind {
  return kind === 'tuner' || kind === 'listings' || kind === 'channel';
}

export function validateLiveTvExtension<Extension>(kind: unknown, extension: Extension): Extension {
  if (!isLiveTvExtensionKind(kind) || !object(extension) || !text(extension.type) || !text(extension.name)) {
    throw new TypeError('A Live TV extension requires a known kind and nonempty type and name.');
  }
  const methods = liveTvSignalPositions[kind];
  if (kind === 'listings' && extension.setupPage !== undefined && !text(extension.setupPage)) {
    throw new TypeError('A listing setup page must be a nonempty resource name.');
  }
  for (const method of required[kind]) if (typeof extension[method] !== 'function') {
    throw new TypeError(`The ${kind} extension requires ${method}.`);
  }
  for (const method of Object.keys(methods)) if (extension[method] !== undefined && typeof extension[method] !== 'function') {
    throw new TypeError(`The ${kind} extension method ${method} must be callable.`);
  }
  if (extension.supportsRecording === true || extension.supportsTranscoding === true) {
    throw unsupported('Live TV extensions cannot advertise recording or transcoding execution.');
  }
  if (kind === 'tuner') {
    if (extension.isSupported !== undefined && typeof extension.isSupported !== 'boolean') {
      throw new TypeError('A tuner support declaration must be boolean.');
    }
    if (extension.deviceProfiles !== undefined && (!Array.isArray(extension.deviceProfiles)
      || extension.deviceProfiles.some(value => !validProfileName(value)))) {
      throw new TypeError('Tuner device profiles must be valid profile names.');
    }
    if (extension.allowedPrivateOrigins !== undefined && (!Array.isArray(extension.allowedPrivateOrigins)
      || extension.allowedPrivateOrigins.some(value => typeof value !== 'string'))) {
      throw new TypeError('Tuner allowed private origins must be strings.');
    }
  }
  if (kind === 'listings' && extension.programEtagPrefix !== undefined && !text(extension.programEtagPrefix)) {
    throw new TypeError('A listings program ETag prefix must be a nonempty string.');
  }
  if (kind === 'listings') {
    const hosts = extension.artworkHosts;
    if (hosts !== undefined && (!Array.isArray(hosts) || !hosts.length || hosts.some(host =>
      typeof host !== 'string' || host.length > 253 || !host.includes('.') ||
      host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(label))))) {
      throw new TypeError('Listings artwork hosts must be DNS names.');
    }
    if (hosts === undefined && [extension.downloadArtwork, extension.canDownloadImage,
      extension.reportImageSuccess, extension.reportImageFailure].some(method => method !== undefined)) {
      throw new TypeError('A listings artwork handler requires declared hosts.');
    }
    if (extension.artworkCredential !== undefined && (typeof extension.artworkCredential !== 'string'
      || !/^[a-z0-9_.-]{1,128}$/iu.test(extension.artworkCredential) || typeof extension.downloadArtwork !== 'function')) {
      throw new TypeError('A listings artwork credential requires a query parameter name and download handler.');
    }
  }
  if (kind === 'channel') {
    if (extension.supportsMediaProbe !== undefined && typeof extension.supportsMediaProbe !== 'boolean') {
      throw new TypeError('A channel media-probe marker must be boolean.');
    }
    if (extension.disableMediaSourceDisplay !== undefined && typeof extension.disableMediaSourceDisplay !== 'boolean') {
      throw new TypeError('A channel media-source display declaration must be boolean.');
    }
    if (extension.attributes !== undefined && (!Array.isArray(extension.attributes) || extension.attributes.some(value => typeof value !== 'string'))) {
      throw new TypeError('Channel folder attributes must be strings.');
    }
    if ((extension.canDelete === undefined) !== (extension.deleteItem === undefined)) {
      throw new TypeError('Channel deletion requires both canDelete and deleteItem.');
    }
  }
  for (const member of executableMembers) if (member in extension) {
    throw unsupported('Live TV extensions cannot register recording or transcoding executors.');
  }
  return extension;
}

/** A source declaration is separate from its untouched native MediaSourceInfo. */
export function validateNativeLiveTvSource<Source>(source: Source, options?: { requireIdentity?: true; deviceProfiles?: readonly string[] }): Source & IdentifiedLiveTvSource;
export function validateNativeLiveTvSource<Source>(source: Source, options: { requireIdentity?: boolean; deviceProfiles?: readonly string[] }): Source & LiveTvSource;
export function validateNativeLiveTvSource(source: unknown, { requireIdentity = true, deviceProfiles: declaredProfiles }: { requireIdentity?: boolean; deviceProfiles?: readonly string[] } = {}): unknown {
  if (!object(source) || (source.mode !== 'native' && source.mode !== 'device') || !object(source.mediaSource)
    || requireIdentity && (!text(source.mediaSource.Id) || !text(source.mediaSource.Path))) {
    throw unsupported('A Live TV source requires an identified upstream media source.');
  }
  const allowedProfiles: ReadonlySet<unknown> = declaredProfiles
    ? new Set(declaredProfiles.map(entry => entry.toLowerCase()))
    : defaultDeviceProfiles;
  const media = source.mediaSource;
  const profile = typeof source.profile === 'string' && source.profile.toLowerCase();
  const id = typeof media.Id === 'string' ? media.Id.toLowerCase() : '';
  const device = source.mode === 'device';
  const matchesDeclaredProfile = (value: unknown) => declaredProfiles
    ? declaredProfiles.some(entry => {
      const lower = entry.toLowerCase();
      return String(value).toLowerCase() === lower || String(value).toLowerCase().startsWith(lower + '_');
    })
    : encodedProfile(value);
  if (device ? !allowedProfiles.has(profile) || !id.startsWith(profile + '_')
    : matchesDeclaredProfile(media.Id) || source.profile !== undefined && profile !== 'native') {
    throw unsupported('The Live TV source profile does not match its upstream identity.');
  }
  if (text(media.EncoderPath) || text(media.TranscodingUrl) || text(media.TranscodingContainer)) {
    throw unsupported('Live TV sources cannot advertise a server encoder or its output.');
  }
  try {
    const url = new URL(String(media.Path));
    for (const [key, value] of url.searchParams) if (key.toLowerCase() === 'transcode' && value && value.toLowerCase() !== (device ? profile : 'native')) {
      throw unsupported('The Live TV source uses a different upstream profile.');
    }
  } catch (cause) {
    const failure: Readonly<Record<string, unknown>> = Object(cause);
    if (failure.code === 'not-supported') throw cause;
  }
  return source;
}

export function validateLiveTvStreamRequest(channelId: unknown, streamId: unknown, currentLiveStreams: unknown,
  options?: { source?: unknown; deviceProfiles?: readonly string[] } | null): void {
  if (!text(channelId) || streamId != null && typeof streamId !== 'string' || !Array.isArray(currentLiveStreams)) {
    throw new TypeError('A tuner stream requires a channel, nullable original stream identity and current live stream leases.');
  }
  validateNativeLiveTvSource(options?.source, { deviceProfiles: options?.deviceProfiles });
}

export function validateLiveTvSources<Sources>(sources: Sources, deviceProfiles?: readonly string[]): Sources {
  if (!Array.isArray(sources)) throw new TypeError('A Live TV media source operation must return an array.');
  const entries: readonly unknown[] = sources;
  for (const source of entries) validateNativeLiveTvSource(source, { deviceProfiles });
  return sources;
}

export function validateLiveTvChannelItems<Result>(result: Result): Result;
export function validateLiveTvChannelItems(result: unknown): unknown {
  if (result == null) return result;
  if (!object(result) || result.Items != null && !Array.isArray(result.Items)) throw new TypeError('A channel item operation must return an object with a nullable Items array.');
  const items: readonly unknown[] = result.Items ?? [];
  for (const item of items) {
    if (item == null) continue;
    if (!object(item)) throw new TypeError('A channel item must be an object.');
    if (item.MediaSources != null) {
      if (!Array.isArray(item.MediaSources)) throw new TypeError('Channel media sources must be a nullable finite array.');
      const sources: readonly unknown[] = item.MediaSources;
      for (const source of sources) if (source != null) validateNativeLiveTvSource(source, { requireIdentity: false });
    }
  }
  return result;
}

export function validateLiveTvChannelImage<Image>(image: Image): Image {
  if (image !== null && (!object(image) || !(image.bytes instanceof Uint8Array) || !text(image.mimeType))) {
    throw new TypeError('A channel image must be null or owned bytes and a MIME type.');
  }
  return image;
}

export function validateLiveTvResult<Result>(kind: unknown, method: string, result: Result, options?: { deviceProfiles?: readonly string[] }): Result {
  if (method === 'getChannelStreamMediaSources' || method === 'getChannelItemMediaInfo') return validateLiveTvSources(result, options?.deviceProfiles);
  if (kind === 'channel' && method === 'getChannelItems') return validateLiveTvChannelItems(result);
  if (kind === 'channel' && method === 'getChannelImage') return validateLiveTvChannelImage(result);
  if (kind === 'listings' && method === 'getCountries' && !(result instanceof Uint8Array)) {
    throw new TypeError('A listings country catalogue must return owned bytes.');
  }
  if (kind === 'listings' && (method === 'canDownloadImage' || method === 'reportImageFailure') && typeof result !== 'boolean') {
    throw new TypeError('A listings image policy must return a boolean.');
  }
  if (kind === 'listings' && method === 'downloadArtwork' && (!object(result) || !Buffer.isBuffer(result.bytes)
    || !text(result.mimeType) || result.contentLength !== null && result.contentLength !== result.bytes.length)) {
    throw new TypeError('A listings image requires owned bytes, a MIME type and a matching or absent length.');
  }
  if (method === 'getChannelListing' && (!object(result) || !Array.isArray(result.channels) || typeof result.complete !== 'boolean')) {
    throw new TypeError('A tuner channel listing requires a channels array and a complete flag.');
  }
  if (['getChannels', 'discoverDevices', 'getPrograms', 'getLineups', 'getSupportedChannelImages'].includes(method)
    && !Array.isArray(result)) throw new TypeError('A Live TV list operation must return a finite array.');
  if (method === 'isEnabledFor' && typeof result !== 'boolean') throw new TypeError('Channel enablement must return boolean.');
  if (kind === 'channel' && method === 'canDelete' && typeof result !== 'boolean') throw new TypeError('Channel deletion permission must return boolean.');
  if (kind === 'channel' && method === 'getCacheKey' && result != null && typeof result !== 'string') throw new TypeError('A channel cache key must be a nullable string.');
  if (kind === 'channel' && method === 'getLatestMedia' && !Array.isArray(result)) throw new TypeError('Latest channel media must be a finite array.');
  if (method === 'getChannelFeatures' && !object(result)) throw new TypeError('Channel features must be an object.');
  return result;
}

export function validateOwnedLiveTvStream<Resource>(resource: Resource, options?: { deviceProfiles?: readonly string[] }): Resource & OwnedLiveTvStream;
export function validateOwnedLiveTvStream(value: unknown, options?: { deviceProfiles?: readonly string[] }): unknown {
  const resource = validateNativeLiveTvSource(value, options);
  if (resource.tunerHostId !== null && typeof resource.tunerHostId !== 'string') {
    throw new TypeError('A live stream lease requires its nullable tuner host identity.');
  }
  if (typeof resource.close !== 'function') throw new TypeError('A live stream lease requires close().');
  if (resource.stream !== undefined) {
    const stream: { [Symbol.asyncIterator]?: unknown } = Object(resource.stream);
    if (typeof stream[Symbol.asyncIterator] !== 'function') throw new TypeError('A live stream body must be an asynchronous byte iterable.');
  }
  if (resource.sharing !== undefined && (!object(resource.sharing) || typeof resource.sharing.enabled !== 'boolean'
    || typeof resource.sharing.retain !== 'function')) {
    throw new TypeError('A shared live input requires enabled and retain({signal}).');
  }
  for (const member of executableMembers) if (member in resource) {
    throw unsupported('A live stream lease cannot expose recording or transcoding executors.');
  }
  return resource;
}
import type { ChannelProviderItemResult } from '../library/channel-item-data.js';
import type { NativeItemEntity } from '../library/native-item-entity-contracts.js';
