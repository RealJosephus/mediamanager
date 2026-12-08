import path from 'node:path';
import type { ReadableStreamReadResult } from 'node:stream/web';
import { validateNativeLiveTvSource, writeTunerChannelCache } from '@mediamanager/plugin-sdk/live-tv/contract';
import type { IdentifiedLiveTvSource } from '@mediamanager/plugin-sdk/live-tv/contract';
import { NativeHttpInput } from '@mediamanager/plugin-sdk/live-tv/raw-input';
import type { NativeHttpLease } from '@mediamanager/plugin-sdk/live-tv/raw-input';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '@mediamanager/plugin-sdk/storage/ordinal-comparer';
import { clrTrim } from '@mediamanager/plugin-sdk/metadata/whitespace';
import { safeOutboundFetch } from '@mediamanager/plugin-sdk/metadata/outbound-fetch';
import { channelDefaults, parseModel, parseLineup, parseChannelCache, serializeChannelCache } from './json.js';
import type { HdHomerunChannel, HdHomerunModel } from './json.js';
import { advertisedDeviceProfiles, createMediaSource, getApiUrl, supportsTranscoding } from './source.js';
import { discoverDevices } from './discovery.js';
import type { DiscoverySocketFactory } from './discovery.js';
import { openLegacyStream } from './legacy.js';
import type {
  CurrentTunerStream, TunerConfiguration, TunerConfigurationService, TunerFileSystem, TunerHostInfo, TunerOptions,
  TunerRequest, TunerServices, TunerStreamRequest
} from '@mediamanager/plugin-sdk/live-tv/tuner-provider-types';
import type { StorageFileSystem } from '@mediamanager/plugin-sdk/storage/files';

const legacy = Symbol('HDHomeRun legacy channel');

export interface HdHomerunTunerOptions extends TunerOptions {
  discoveryAddress?: string;
  discoveryPort?: number;
  createSocket?: DiscoverySocketFactory;
  maxJsonBytes?: number;
  userAgent?: string;
}

export type HdHomerunTunerServices = TunerServices<TunerFileSystem & Pick<StorageFileSystem, 'open'>>;
type LineupChannel = HdHomerunChannel & { Id: string; [legacy]?: boolean };
type ChannelMatch = { info: TunerHostInfo; channel: LineupChannel };

interface HdHomerunSharing {
  readonly enabled: boolean;
  retain(options?: TunerRequest): Promise<HdHomerunStreamLease>;
}

interface HdHomerunStreamLease extends IdentifiedLiveTvSource, NativeHttpLease {
  tunerHostId: string | null;
  sharing: HdHomerunSharing;
}

type HdHomerunInput = NativeHttpInput & { tunerHostId?: string | null; sharing?: HdHomerunSharing };

const blank = (value: string | null | undefined) => value == null || clrTrim(value) === '';
const equals = (left: unknown, right: unknown) => left == null || right == null ? left == null && right == null : ordinalIgnoreCaseEquals(left, right);
const error = (message: string, extra: Readonly<Record<string, unknown>> = {}) => Object.assign(new Error(message), extra);
const nullReference = () => error('Object reference not set to an instance of an object.');
const unavailable = () => error('The HDHomeRun tuner is unavailable.', { status: 503 });
const forbidden = (message: string) => error(message, { code: 'not-supported', status: 400, statusCode: 400 });
const conflict = () => error('Unable to find host to play channel', { status: 409 });
const ioCodes: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR', 'EIO', 'ENOSPC', 'EDQUOT', 'EBUSY', 'EROFS',
  'ENAMETOOLONG', 'ENOTEMPTY', 'EMFILE', 'ENFILE', 'EEXIST']);

function errorFields(cause: unknown): Readonly<Record<string, unknown>> {
  if (cause == null) throw new TypeError(`Cannot read properties of ${cause} (reading 'code')`);
  return Object(cause);
}

async function readBoundedBytes(response: Response, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  const contentLengthHeader = response.headers?.get?.('content-length');
  if (contentLengthHeader != null && /^\d+$/u.test(contentLengthHeader) && maxBytes > 0 && Number(contentLengthHeader) > maxBytes) {
    throw error('The HDHomeRun JSON response exceeded the maximum allowed size.', { code: 'size-limit-exceeded' });
  }
  const body: ReadableStream<Uint8Array> | null = response.body;
  if (typeof body?.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    let onAbort: (() => void) | undefined;
    try {
      for (;;) {
        signal?.throwIfAborted();
        const read = reader.read();
        let next: ReadableStreamReadResult<Uint8Array>;
        if (signal) {
          void read.catch(() => {});
          next = await Promise.race([read, new Promise<never>((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) onAbort();
          })]);
          if (onAbort) signal.removeEventListener('abort', onAbort);
          onAbort = undefined;
        } else {
          next = await read;
        }
        if (next.done) break;
        const chunk = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
        total += chunk.length;
        if (maxBytes > 0 && total > maxBytes) {
          throw error('The HDHomeRun JSON response exceeded the maximum allowed size.', { code: 'size-limit-exceeded' });
        }
        chunks.push(chunk);
      }
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const bodyPromise = response.arrayBuffer();
  let raw: ArrayBuffer;
  if (signal) {
    void bodyPromise.catch(() => {});
    let onAbort: (() => void) | undefined;
    try {
      raw = await Promise.race([bodyPromise, new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      })]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  } else {
    raw = await bodyPromise;
  }
  const bytes = Buffer.from(raw);
  if (maxBytes > 0 && bytes.length > maxBytes) {
    throw error('The HDHomeRun JSON response exceeded the maximum allowed size.', { code: 'size-limit-exceeded' });
  }
  return bytes;
}
function defaultTuner(url: string, model: HdHomerunModel | null): TunerHostInfo {
  if (model === null) throw nullReference();
  return { Id: null, Url: url, Type: 'hdhomerun', DeviceId: model.DeviceID, FriendlyName: model.FriendlyName, ImportFavoritesOnly: false,
    AllowHWTranscoding: true, AllowFmp4TranscodingContainer: false, AllowStreamSharing: true, FallbackMaxStreamingBitrate: 30000000,
    EnableStreamLooping: false, Source: null, TunerCount: model.TunerCount, UserAgent: null, IgnoreDts: true, ReadAtNativeFramerate: false };
}

export class HdHomerunTuner {
  type = 'hdhomerun'; name = 'HD Homerun'; isSupported = true;
  readonly deviceProfiles = Object.freeze(['heavy', 'mobile', 'internet240', 'internet360', 'internet480', 'internet540', 'internet720']);
  #model = new Map<string, HdHomerunModel | null>();
  #channels = new Map<string, LineupChannel[]>();
  #inputs = new Set<HdHomerunInput>();
  #work = new Set<Promise<void>>();
  #cacheWrites = new Set<string>();
  #lifetime = new AbortController(); #closed = false; #closing?: Promise<void>; #pathOptions: HdHomerunTunerOptions;
  declare fetch: typeof globalThis.fetch;
  declare logger: NonNullable<HdHomerunTunerOptions['logger']>;
  declare discoveryAddress: string;
  declare discoveryPort: number;
  declare createSocket: DiscoverySocketFactory | undefined;
  declare httpTimeoutMs: number;
  declare streamOpenTimeoutMs: number;
  declare streamPrimeTimeoutMs: number;
  declare maxJsonBytes: number;
  declare userAgent: string | undefined;
  declare liveTv: TunerConfigurationService;
  declare fileSystem: NonNullable<HdHomerunTunerServices['fileSystem']>;

  constructor(pathOptions: HdHomerunTunerOptions = {}) {
    this.#pathOptions = pathOptions;
    const { fetch = globalThis.fetch, logger = { error() {} }, discoveryAddress = '255.255.255.255', discoveryPort = 65001,
      createSocket, httpTimeoutMs = 100000, streamOpenTimeoutMs = Math.min(httpTimeoutMs, 15000),
      streamPrimeTimeoutMs = Math.min(httpTimeoutMs, 15000), maxJsonBytes = 16 * 1024 * 1024, userAgent } = pathOptions;
    Object.assign(this, { fetch, logger, discoveryAddress, discoveryPort, createSocket, httpTimeoutMs, streamOpenTimeoutMs, streamPrimeTimeoutMs, maxJsonBytes, userAgent });
  }
  get cachePath() { return this.#pathOptions.cachePath; }
  async deleteHostCache(id: string, options?: TunerRequest): Promise<void> {
    if (!id || /[\\/:\0]/u.test(id)) return;
    this.#model.delete(id);
    this.#channels.delete(id);
    const cachePath = this.cachePath;
    if (!cachePath || !path.isAbsolute(cachePath)) return;
    await this.#run(options, async (_configuration, signal) => {
      signal.throwIfAborted();
      const unlink = (this.fileSystem as Partial<Pick<StorageFileSystem, 'unlink'>>).unlink;
      if (typeof unlink !== 'function') return;
      try { await unlink.call(this.fileSystem, path.join(cachePath, id + '_channels')); }
      catch (cause) {
        const code = typeof cause === 'object' && cause !== null && 'code' in cause ? (cause as { code?: unknown }).code : undefined;
        if (code !== 'ENOENT' && code !== 'not-found') throw cause;
      }
    }, false);
  }
  connect({ liveTv, fileSystem }: HdHomerunTunerServices = {}): void {
    if (this.#closed) throw unavailable();
    if (typeof liveTv?.admitRead !== 'function' || typeof fileSystem?.open !== 'function' || typeof fileSystem?.readFile !== 'function') throw new TypeError('HDHomeRun requires admitted Live TV configuration and mapped cache storage.');
    Object.assign(this, { liveTv, fileSystem });
  }
  #report(cause: unknown): void { try { this.logger.error(cause); } catch { /* Diagnostics do not replace native failure prefixes. */ } }
  #run<Result>(options: TunerRequest | undefined,
    operation: (configuration: TunerConfiguration | null, signal: AbortSignal) => Result | PromiseLike<Result>,
    configuration = true): Promise<Result> {
    if (this.#closed || !this.liveTv || !this.fileSystem) throw unavailable();
    const signal = options?.signal ? AbortSignal.any([options.signal, this.#lifetime.signal]) : this.#lifetime.signal; signal.throwIfAborted();
    const access = configuration ? this.liveTv.admitRead() : null, completion = Promise.withResolvers<void>(); this.#work.add(completion.promise);
    return (async () => {
      try { return await operation(access ? await access.getConfiguration() : null, signal); }
      finally { access?.release(); this.#work.delete(completion.promise); completion.resolve(); }
    })();
  }
  #hosts(configuration: TunerConfiguration | null): readonly TunerHostInfo[] {
    if (configuration == null) throw new TypeError(`Cannot read properties of ${configuration} (reading 'TunerHosts')`);
    if (configuration.TunerHosts === null) throw error('Value cannot be null. (Parameter source)');
    return configuration.TunerHosts.filter((info): info is TunerHostInfo => {
      if (info === null) throw nullReference();
      return equals(info.Type, this.type);
    });
  }
  #cacheFile(info: TunerHostInfo): string {
    const cachePath = this.cachePath ?? '';
    if (!path.isAbsolute(cachePath)) throw new TypeError('HDHomeRun channel cache requires an absolute mapped cache root.');
    if (info.Id != null && /[\\/:\0]/u.test(info.Id)) throw new TypeError('A tuner cache identity must be one file-name component.');
    return path.join(cachePath, (info.Id ?? '') + '_channels');
  }
  async #request(url: string | URL, signal: AbortSignal, { timed = true, deviceHost }: { timed?: boolean; deviceHost?: string } = {}): Promise<Response> {
    let uri: URL;
    try { uri = new URL(url); } catch { throw error('An invalid request URI was provided. The request URI must be absolute.'); }
    if (!['http:', 'https:'].includes(uri.protocol)) throw error('Only HTTP and HTTPS requests are supported.', { code: 'not-supported' });
    const deadline = timed ? new AbortController() : null;
    const timer = deadline ? setTimeout(() => deadline.abort(new DOMException('The HTTP client request timed out.', 'TimeoutError')), this.httpTimeoutMs) : undefined;
    timer?.unref?.();
    const requestSignal = deadline ? AbortSignal.any([signal, deadline.signal]) : signal;
    try {
      const allowedPrivateOrigins = deviceHost && uri.hostname.toLowerCase() === deviceHost.toLowerCase() ? [uri.origin] : [];
      const response = await safeOutboundFetch(uri, { fetch: this.fetch, signal: requestSignal,
        allowedPrivateOrigins, lookup: this.#pathOptions.lookup,
        headers: { Accept: 'application/json; q=1.0, application/xml; q=0.9, */*; q=0.8', ...(this.userAgent ? { 'User-Agent': this.userAgent } : {}) } });
      if (requestSignal.aborted) { await response.body?.cancel().catch(() => {}); throw requestSignal.reason; }
      return response;
    } finally { clearTimeout(timer); }
  }
  async #json<Result>(url: string, signal: AbortSignal, parse: (text: string) => Result,
    ensureSuccess: boolean, deviceHost: string, onFailedResponse?: () => unknown): Promise<Result> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new DOMException('The HTTP client request timed out.', 'TimeoutError')), this.httpTimeoutMs);
    timer.unref?.();
    const requestSignal = AbortSignal.any([signal, deadline.signal]);
    let response: Response | undefined;
    try {
      response = await this.#request(url, requestSignal, { timed: false, deviceHost });
      if (ensureSuccess && !response.ok) throw error(`Response status code ${response.status}.`, { code: 'http-error', httpStatus: response.status });
      if (!response.ok) onFailedResponse?.();
      const bytes = await readBoundedBytes(response, this.maxJsonBytes, requestSignal);
      requestSignal.throwIfAborted();
      const charset = /\bcharset\s*=\s*["']?([^;"'\s]+)/iu.exec(response.headers.get('content-type') ?? '')?.[1] ?? 'utf-8';
      const decoder = new TextDecoder(charset, { fatal: /^utf-?8$/iu.test(charset) });
      const text = decoder.decode(bytes);
      return parse(text);
    } finally {
      clearTimeout(timer);
      await response?.body?.cancel().catch(() => {});
    }
  }
  async #modelInfo(info: Pick<TunerHostInfo, 'Id' | 'Url'>, throwAll: boolean, signal: AbortSignal): Promise<HdHomerunModel | null> {
    const cached = info.Id ? this.#model.get(info.Id) : undefined;
    if (cached !== undefined) return cached;
    try {
      const base = getApiUrl(info);
      const value = await this.#json(base + '/discover.json', signal, parseModel, true, new URL(base).hostname);
      if (info.Id) this.#model.set(info.Id, value); return value;
    } catch (cause) {
      if (!throwAll) {
        const failure = errorFields(cause);
        if (failure.code === 'http-error' && failure.httpStatus === 404) {
          const fallback = parseModel('{"ModelNumber":"HDHR"}'); if (info.Id) this.#model.set(info.Id, fallback); return fallback;
        }
      }
      throw cause;
    }
  }
  async #hostChannels(info: TunerHostInfo, enableCache: boolean, signal: AbortSignal, onFailedResponse?: () => unknown): Promise<LineupChannel[]> {
    const cached = enableCache && info.Id && this.#channels.get(info.Id);
    if (cached) return cached;
    const model = await this.#modelInfo(info, false, signal); if (model === null) throw nullReference();
    const lineup = await this.#json(model.LineupURL ?? (model.BaseURL ?? '') + '/lineup.json',
      signal, parseLineup, false, new URL(getApiUrl(info)).hostname, onFailedResponse), channels: LineupChannel[] = [];
    for (const entry of lineup) {
      if (entry === null) throw nullReference();
      if (info.ImportFavoritesOnly && !entry.Favorite || entry.DRM) continue;
      const channel: LineupChannel = { ...channelDefaults, Name: entry.GuideName, Number: entry.GuideNumber, Id: 'hdhr_' + (entry.GuideNumber ?? ''),
        IsFavorite: entry.Favorite, TunerHostId: info.Id, IsHD: entry.HD, AudioCodec: entry.AudioCodec, VideoCodec: entry.VideoCodec, Path: entry.URL };
      Object.defineProperty(channel, legacy, { value: /^hdhomerun/iu.test(entry.URL ?? '') }); channels.push(channel);
    }
    if (info.Id && channels.length) this.#channels.set(info.Id, channels); return channels;
  }
  async #writeCache(filename: string, channels: readonly LineupChannel[], signal: AbortSignal): Promise<void> {
    if (this.#cacheWrites.has(filename)) throw Object.assign(new Error('The tuner cache is in use.'), { code: 'EBUSY' });
    this.#cacheWrites.add(filename);
    try {
      await writeTunerChannelCache(this.fileSystem, filename, serializeChannelCache(channels), signal);
    } finally { this.#cacheWrites.delete(filename); }
  }
  getChannels(enableCache: boolean, options?: TunerRequest) {
    return this.getChannelListing(enableCache, options).then(listing => listing.channels);
  }
  getChannelListing(enableCache: boolean, options?: TunerRequest) {
    return this.#run(options, async (configuration, signal) => {
      const result: (HdHomerunChannel | null)[] = [];
      const seenIds = new Set<string | null>();
      let complete = true;
      for (const info of this.#hosts(configuration)) {
        const filename = this.#cacheFile(info);
        try {
          const channels = await this.#hostChannels(info, enableCache, signal, () => { complete = false; });
          const fresh = channels.filter(channel => !seenIds.has(channel.Id == null ? null : ordinalIgnoreCaseKey(channel.Id)));
          result.push(...fresh);
          for (const channel of fresh) seenIds.add(channel.Id == null ? null : ordinalIgnoreCaseKey(channel.Id));
          if (!enableCache) try { await this.#writeCache(filename, channels, signal); } catch (cause) {
            const failure: Readonly<Record<string, unknown>> = Object(cause);
            if (!ioCodes.has(failure.code) && failure.code !== 'ENOTSUP') throw cause;
          }
        } catch (cause) {
          complete = false;
          this.#report(cause);
          if (enableCache) try {
            const restored = parseChannelCache(await this.fileSystem.readFile(filename, { encoding: 'utf8', signal }));
            result.push(...restored);
            for (const channel of restored) {
              if (channel === null) throw new TypeError("Cannot read properties of null (reading 'Id')");
              seenIds.add(channel.Id == null ? null : ordinalIgnoreCaseKey(channel.Id));
            }
          }
          catch (fallback) {
            const failure: Readonly<Record<string, unknown>> = Object(fallback);
            if (!ioCodes.has(failure.code)) throw fallback;
          }
        }
      }
      return { channels: result, complete };
    });
  }
  async *#matches(configuration: TunerConfiguration | null, channelId: string, signal: AbortSignal): AsyncGenerator<ChannelMatch> {
    if (typeof channelId !== 'string' || !channelId) throw error('The channel identifier cannot be empty.');
    if (!/^hdhr_/iu.test(channelId)) return;
    for (const info of this.#hosts(configuration)) try {
      const channel = (await this.#hostChannels(info, true, signal)).find(value => equals(value.Id, channelId));
      if (channel) yield { info, channel };
    } catch (cause) { this.#report(cause); }
  }
  async #find(configuration: TunerConfiguration | null, channelId: string, signal: AbortSignal): Promise<ChannelMatch[]> {
    const matches: ChannelMatch[] = []; for await (const match of this.#matches(configuration, channelId, signal)) matches.push(match); return matches;
  }
  getChannelStreamMediaSources(channelId: string, options?: TunerRequest) {
    return this.#run(options, async (configuration, signal) => {
      for await (const { info, channel } of this.#matches(configuration, channelId, signal)) try {
        const model = !channel[legacy] && await this.#modelInfo(info, false, signal);
        const source = validateNativeLiveTvSource({ mode: 'native', profile: 'native', mediaSource: createMediaSource(info, channel) });
        if (!channel[legacy] && channel.Path) validateNativeLiveTvSource({ ...source, mediaSource: { ...source.mediaSource, Path: channel.Path } });
        if (!info.AllowHWTranscoding || !supportsTranscoding(model)) return [source];
        return [...advertisedDeviceProfiles.map(profile => validateNativeLiveTvSource({ mode: 'device', profile,
          mediaSource: createMediaSource(info, channel, profile) })), source];
      } catch (cause) { if (errorFields(cause).code === 'not-supported') throw cause; this.#report(cause); }
      return [];
    });
  }
  async #owned(input: HdHomerunInput, source: IdentifiedLiveTvSource, signal: AbortSignal): Promise<HdHomerunStreamLease> {
    if (!input.sharing) {
      const owner = this;
      input.sharing = Object.freeze({ get enabled() { return !owner.#closed && input.enabled; },
        retain(options?: TunerRequest) { return owner.#run(options, (_configuration, signal) => owner.#owned(input, source, signal), false); } });
    }
    return { ...source, tunerHostId: input.tunerHostId ?? null, ...await input.acquire(signal), sharing: input.sharing };
  }
  getChannelStream(channelId: string, streamId: string | null | undefined, currentLiveStreams: readonly CurrentTunerStream[], options?: TunerStreamRequest) {
    return this.#run(options, async (configuration, signal) => {
      const selected = validateNativeLiveTvSource(options?.source);
      const requestedProfile = (streamId ?? '').split('_')[0];
      if (typeof channelId !== 'string' || !channelId) throw error('The channel identifier cannot be empty.');
      if (!/^hdhr_/iu.test(channelId)) throw error('The channel was not found.', { code: 'ENOENT', status: 404 });
      for (const { info, channel } of await this.#find(configuration, channelId, signal)) try {
        const occupied = options?.occupiedTunerHostIds ?? currentLiveStreams.map(value => value.tunerHostId ?? value.TunerHostId);
        if (info.TunerCount > 0 && occupied.filter(hostId => equals(hostId, info.Id)).length >= info.TunerCount) throw conflict();
        const model = await this.#modelInfo(info, false, signal); if (model === null) throw nullReference();
        const profile = selected.profile ?? 'native';
        if (supportsTranscoding(model) && !blank(requestedProfile) && !equals(requestedProfile, 'native')
          && !equals(streamId, selected.mediaSource.Id)) throw forbidden('The requested HDHomeRun profile was not advertised for this input.');
        if (selected.mode === 'device' && (!supportsTranscoding(model) || !info.AllowHWTranscoding || channel[legacy])) continue;
        const mediaSource = createMediaSource(info, channel, profile);
        if (mediaSource.Id !== selected.mediaSource.Id) throw new TypeError('The HDHomeRun source selection changed.');
        const channelPath = channel.Path;
        if (channelPath == null || blank(channelPath)) throw error('An invalid request URI was provided.');
        const isLegacy = channel[legacy];
        if (!isLegacy) {
          mediaSource.Protocol = 'Http'; mediaSource.Path = selected.mode === 'device' ? channelPath + '?transcode=' + profile : channelPath;
        }
        const source = validateNativeLiveTvSource({ mode: selected.mode, profile, mediaSource }); signal.throwIfAborted();
        const input: HdHomerunInput = new NativeHttpInput(upstream => isLegacy ? openLegacyStream(mediaSource.Path, channelPath, model.TunerCount, upstream)
          : this.#request(mediaSource.Path, upstream, { timed: false, deviceHost: new URL(getApiUrl(info)).hostname }), value => this.#inputs.delete(value), {
          primeFirstBytes: true,
          ...(isLegacy ? {} : { openTimeoutMs: this.streamOpenTimeoutMs, primeTimeoutMs: this.streamPrimeTimeoutMs }),
        });
        input.tunerHostId = info.Id;
        this.#inputs.add(input); return await this.#owned(input, source, signal);
      } catch (cause) { if (errorFields(cause).code === 'not-supported') throw cause; this.#report(cause); }
      throw conflict();
    });
  }
  validate(info: TunerHostInfo, options?: TunerRequest) {
    return this.#run(options, async (_configuration, signal) => {
      this.#model.clear();
      try { const model = await this.#modelInfo(info, true, signal); if (model === null) throw nullReference(); info.DeviceId = model.DeviceID; }
      catch (cause) {
        const failure = errorFields(cause);
        if (failure.code !== 'http-error' || failure.httpStatus !== 404) throw cause;
      }
    }, false);
  }
  discoverDevices(duration: number, options?: TunerRequest) {
    return this.#run(options, (_configuration, signal) => {
      this.#model.clear();
      return discoverDevices(duration, { signal, getDevice: async (url, signal) => defaultTuner(url, await this.#modelInfo({ Id: null, Url: url }, false, signal)),
        onError: cause => this.#report(cause), createSocket: this.createSocket, address: this.discoveryAddress, port: this.discoveryPort });
    }, false);
  }
  close(): Promise<void> {
    if (this.#closing) return this.#closing; this.#closed = true; this.#lifetime.abort();
    return this.#closing = (async () => {
      const resources = await Promise.allSettled([...this.#inputs].map(input => input.close()));
      while (this.#work.size) await Promise.allSettled([...this.#work]);
      this.#model.clear(); this.#channels.clear();
      const failures = resources.filter(value => value.status === 'rejected').map(value => value.reason);
      if (failures.length) throw new AggregateError(failures, 'HDHomeRun inputs failed to close.');
    })();
  }
}
