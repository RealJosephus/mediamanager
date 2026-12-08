import path from 'node:path';
import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { md5Guid } from '@mediamanager/plugin-sdk/core/identity';
import { validateNativeLiveTvSource, writeTunerChannelCache } from '@mediamanager/plugin-sdk/live-tv/contract';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '@mediamanager/plugin-sdk/storage/ordinal-comparer';
import { decodeM3u, isEmptyM3u, parseM3uText } from './parser.js';
import type { M3uChannel } from './parser.js';
import { createMediaSource } from './source.js';
import { NativeHttpInput, NativeReservationInput } from '@mediamanager/plugin-sdk/live-tv/raw-input';
import type { NativeHttpLease } from '@mediamanager/plugin-sdk/live-tv/raw-input';
import { safeOutboundFetch } from '@mediamanager/plugin-sdk/metadata/outbound-fetch';
import type { IdentifiedLiveTvSource } from '@mediamanager/plugin-sdk/live-tv/contract';
import type {
  CurrentTunerStream, TunerConfiguration, TunerConfigurationService, TunerFileSystem, TunerHostInfo,
  TunerOptions, TunerRequest, TunerServices, TunerStreamRequest
} from '@mediamanager/plugin-sdk/live-tv/tuner-provider-types';
import type { StorageBytes, StorageLease } from '@mediamanager/plugin-sdk/storage/contracts';
import type { StorageFileSystem } from '@mediamanager/plugin-sdk/storage/files';

// Channel ordering/cache behavior follows the designated Jellyfin
// BaseTunerHost.cs and M3UTunerHost.cs (GPL-2.0-only).

const unavailable = () => Object.assign(new Error('The M3U tuner is unavailable.'), { status: 503 });
const conflict = () => Object.assign(new Error('Unable to find host to play channel.'), { status: 409 });
const ioCodes: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES', 'EPERM', 'EROFS', 'ENOSPC']);
const cacheWriteCodes: ReadonlySet<unknown> = new Set(['EBUSY', 'EEXIST', 'ENOTSUP']);
const equals = (left: unknown, right: unknown) => left == null || right == null ? left == null && right == null : ordinalIgnoreCaseEquals(left, right);

export interface M3uTunerOptions extends TunerOptions {
  allowedPrivateOrigins?: readonly string[];
  isLocalNetwork?(hostname: string): boolean | PromiseLike<boolean>;
  maxPlaylistBytes?: number;
}

export type M3uTunerServices = TunerServices<TunerFileSystem & Pick<StorageFileSystem, 'openRead'>>;

interface PlaylistLease extends StorageLease {
  stream: StorageBytes;
  signal?: AbortSignal;
}

interface M3uSharing {
  readonly enabled: boolean;
  retain(options?: TunerRequest): Promise<M3uStreamLease>;
}

interface M3uStreamLease extends IdentifiedLiveTvSource {
  tunerHostId: string | null;
  close(): Promise<void>;
  stream?: NativeHttpLease['stream'];
  sharing: M3uSharing;
}

type M3uInput = (NativeHttpInput | NativeReservationInput) & { tunerHostId?: string | null; sharing?: M3uSharing };
type CachedM3uChannel = Readonly<Record<string, unknown>> & { ChannelType: unknown };
type ChannelMatch = { info: TunerHostInfo; channel: M3uChannel };

function errorCode(error: unknown): unknown {
  if (error == null) throw new TypeError(`Cannot read properties of ${error} (reading 'code')`);
  const record: Readonly<Record<string, unknown>> = Object(error);
  return record.code;
}

function tunerUrl(info: TunerHostInfo): string {
  if (!info || typeof info.Url !== 'string') throw new TypeError('A tuner URL is required.');
  return info.Url;
}

function configuredHosts(configuration: TunerConfiguration | null, type: string): readonly TunerHostInfo[] {
  if (configuration == null) throw new TypeError(`Cannot read properties of ${configuration} (reading 'TunerHosts')`);
  const hosts = configuration.TunerHosts;
  if (hosts == null) throw new TypeError(`Cannot read properties of ${hosts} (reading 'filter')`);
  return hosts.filter((host): host is TunerHostInfo => {
    if (host == null) throw new TypeError(`Cannot read properties of ${host} (reading 'Type')`);
    return equals(host.Type, type);
  });
}

function restoreChannels(text: string): CachedM3uChannel[] {
  const payload: unknown = JSON.parse(text);
  if (!Array.isArray(payload)) throw new TypeError('A tuner channel cache must be an array.');
  const entries: readonly unknown[] = payload;
  return entries.map(value => {
    if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading 'ChannelType')`);
    const channel: Readonly<Record<string, unknown>> = Object(value);
    return { ...channel, ChannelType: channel.ChannelType === 0 ? 'TV' : channel.ChannelType === 1 ? 'Radio' : channel.ChannelType };
  });
}

export class M3uTuner {
  type = 'm3u'; name = 'M3U Tuner'; isSupported = true;
  #memory = new Map<string, M3uChannel[]>();
  #operations = new Set<Promise<unknown>>();
  #hubs = new Set<M3uInput>();
  #controller = new AbortController(); #closed = false; #closing?: Promise<void>;
  #cacheWrites = new Set<string>(); #pathOptions: M3uTunerOptions;
  declare fetch: typeof globalThis.fetch;
  declare logger: NonNullable<M3uTunerOptions['logger']>;
  declare networkOverride: M3uTunerOptions['isLocalNetwork'];
  declare httpTimeoutMs: number;
  declare streamOpenTimeoutMs: number;
  declare streamPrimeTimeoutMs: number;
  declare maxPlaylistBytes: number;
  declare liveTv: TunerConfigurationService;
  declare fileSystem: NonNullable<M3uTunerServices['fileSystem']>;
  declare users: M3uTunerServices['users'];

  constructor(pathOptions: M3uTunerOptions = {}) {
    this.#pathOptions = pathOptions;
    const { fetch = globalThis.fetch, logger = { error() {}, warn() {} }, isLocalNetwork,
      httpTimeoutMs = 100000, streamOpenTimeoutMs = Math.min(httpTimeoutMs, 15000),
      streamPrimeTimeoutMs = Math.min(httpTimeoutMs, 15000), maxPlaylistBytes = 64 * 1024 * 1024 } = pathOptions;
    Object.assign(this, { fetch, logger, networkOverride: isLocalNetwork, httpTimeoutMs, streamOpenTimeoutMs, streamPrimeTimeoutMs, maxPlaylistBytes });
  }
  get cachePath() { return this.#pathOptions.cachePath; }
  get allowedPrivateOrigins(): readonly string[] { return this.#pathOptions.allowedPrivateOrigins ?? []; }
  async deleteHostCache(id: string, options?: TunerRequest): Promise<void> {
    if (!id || /[\\/:\0]/u.test(id)) return;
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
  connect({ liveTv, fileSystem, users }: M3uTunerServices = {}): void {
    if (this.#closed) throw unavailable();
    if (typeof liveTv?.admitRead !== 'function' || typeof fileSystem?.openRead !== 'function') throw new TypeError('M3U requires admitted configuration and mapped storage.');
    Object.assign(this, { liveTv, fileSystem, users });
  }
  #run<Result>(options: TunerRequest | undefined,
    operation: (configuration: TunerConfiguration | null, signal: AbortSignal) => Result | PromiseLike<Result>,
    configuration = true): Promise<Result> {
    if (this.#closed || !this.fileSystem || !this.liveTv) throw unavailable();
    const signal = options?.signal ? AbortSignal.any([options.signal, this.#controller.signal]) : this.#controller.signal;
    signal.throwIfAborted();
    const access = configuration ? this.liveTv.admitRead() : null;
    const work = Promise.resolve().then(async () => operation(access ? await access.getConfiguration() : null, signal))
      .finally(() => access?.release());
    this.#operations.add(work); void work.finally(() => this.#operations.delete(work)).catch(() => {}); return work;
  }
  #report(error: unknown): void { try { this.logger.error(error); } catch { /* Diagnostics cannot replace a source result. */ } }
  #cacheFile(info: TunerHostInfo): string {
    const cachePath = this.cachePath ?? '';
    if (!path.isAbsolute(cachePath)) throw new TypeError('M3U channel cache requires an absolute mapped cache root.');
    if (info.Id != null && /[\\/:\0]/u.test(info.Id)) throw new TypeError('A tuner cache identity must be a single file-name component.');
    return path.join(cachePath, (info.Id ?? '') + '_channels');
  }
  async #listing(info: TunerHostInfo, signal: AbortSignal): Promise<PlaylistLease> {
    const url = tunerUrl(info);
    if (/^http/iu.test(url)) {
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(new DOMException('The M3U HTTP request timed out.', 'TimeoutError')), this.httpTimeoutMs);
      timer.unref?.();
      try {
        const response: Response = await safeOutboundFetch(url, { fetch: this.fetch, signal: AbortSignal.any([signal, deadline.signal]),
          headers: info.UserAgent ? { 'User-Agent': info.UserAgent } : {}, allowedPrivateOrigins: [new URL(url).origin, ...(this.#pathOptions.allowedPrivateOrigins ?? [])] });
        if (!response.ok) { await response.body?.cancel(); throw new Error('The M3U source returned HTTP ' + response.status + '.'); }
        const body: ReadableStream<Uint8Array> | null = response.body;
        return {
          stream: body ?? [],
          signal: AbortSignal.any([signal, deadline.signal]),
          close: async () => {
            clearTimeout(timer);
            try { await response.body?.cancel(); } catch (error) { if (errorCode(error) !== 'ERR_INVALID_STATE') throw error; }
          },
        };
      } catch (error) {
        clearTimeout(timer);
        throw error;
      }
    }
    return this.fileSystem.openRead(url, { signal });
  }
  async #channels(info: TunerHostInfo, enableCache: boolean, signal: AbortSignal): Promise<M3uChannel[]> {
    const cached = enableCache && info.Id && this.#memory.get(info.Id);
    if (cached) return cached;
    const source = await this.#listing(info, signal);
    let channels: M3uChannel[];
    try {
      const text = await decodeM3u(source.stream, { signal: source.signal ?? signal, maxBytes: this.maxPlaylistBytes });
      channels = parseM3uText(text, { channelIdPrefix: 'm3u_' + md5Guid(tunerUrl(info)), tunerHostId: info.Id });
      if (!channels.length && !isEmptyM3u(text)) throw new Error('The M3U source did not return a valid channel playlist.');
    } finally { await source.close(); }
    if (info.Id && channels.length) this.#memory.set(info.Id, channels);
    return channels;
  }
  async #writeCache(filename: string, channels: readonly M3uChannel[], signal: AbortSignal): Promise<void> {
    if (this.#cacheWrites.has(filename)) throw Object.assign(new Error('The tuner cache is in use.'), { code: 'EBUSY' });
    this.#cacheWrites.add(filename);
    try {
      await writeTunerChannelCache(this.fileSystem, filename,
        JSON.stringify(channels.map(channel => ({ ...channel, ChannelType: 0 }))), signal);
    } finally { this.#cacheWrites.delete(filename); }
  }
  getChannels(enableCache: boolean, options?: TunerRequest) {
    return this.getChannelListing(enableCache, options).then(listing => listing.channels);
  }
  getChannelListing(enableCache: boolean, options?: TunerRequest) {
    return this.#run(options, async (configuration, signal) => {
      const result: (M3uChannel | CachedM3uChannel)[] = [];
      const seenIds = new Set<string | null>();
      let complete = true;
      for (const info of configuredHosts(configuration, this.type)) {
        const filename = this.#cacheFile(info);
        try {
          const channels = await this.#channels(info, enableCache, signal);
          // Native deduplicates against earlier hosts, not inside this batch.
          const fresh = channels.filter(channel => !seenIds.has(channel.Id == null ? null : ordinalIgnoreCaseKey(channel.Id)));
          result.push(...fresh);
          for (const channel of fresh) seenIds.add(channel.Id == null ? null : ordinalIgnoreCaseKey(channel.Id));
          if (!enableCache) try {
            await this.#writeCache(filename, channels, signal);
          } catch (error) {
            const code = errorCode(error);
            if (!ioCodes.has(code) && !cacheWriteCodes.has(code)) throw error;
          }
        } catch (error) {
          signal.throwIfAborted(); this.#report(error);
          complete = false;
          if (enableCache) try {
            const restored = restoreChannels(await this.fileSystem.readFile(filename, { encoding: 'utf8', signal }));
            result.push(...restored);
            for (const channel of restored) {
              const identity = channel.Id;
              if (identity != null && typeof identity !== 'string') throw new TypeError('A cached tuner channel identity must be a string.');
              seenIds.add(identity == null ? null : ordinalIgnoreCaseKey(identity));
            }
          } catch (fallback) { if (!ioCodes.has(errorCode(fallback))) throw fallback; }
        }
      }
      return { channels: result, complete };
    });
  }
  async #local(hostname: string): Promise<boolean> {
    if (this.networkOverride) return this.networkOverride(hostname);
    if (hostname.toLowerCase() === 'localhost') return true;
    const host = hostname.replace(/^\[|\]$/gu, '');
    if (isIP(host)) return this.users?.isLocalNetwork(host) ?? false;
    try { return (await lookup(host, { all: true })).some(address => this.users?.isLocalNetwork(address.address)); }
    catch { return false; }
  }
  async #find(configuration: TunerConfiguration | null, channelId: string, signal: AbortSignal, first = false): Promise<ChannelMatch[]> {
    if (typeof channelId !== 'string' || !channelId) throw new TypeError('A channel identity is required.');
    if (!/^m3u_/iu.test(channelId)) return [];
    const matches: ChannelMatch[] = [];
    for (const info of configuredHosts(configuration, this.type)) try {
      const channel = (await this.#channels(info, true, signal)).find(channel => equals(channel.Id, channelId));
      if (channel) { matches.push({ info, channel }); if (first) return matches; }
    } catch (error) { signal.throwIfAborted(); this.#report(error); }
    return matches;
  }
  getChannelStreamMediaSources(channelId: string, options?: TunerRequest) {
    return this.#run(options, async (configuration, signal) => {
      const [match] = await this.#find(configuration, channelId, signal, true);
      return match ? [{ mode: 'native' as const, mediaSource: await createMediaSource(match.info, match.channel, { isLocalNetwork: host => this.#local(host) }) }] : [];
    });
  }
  async #ownedInput(input: M3uInput, source: IdentifiedLiveTvSource, signal: AbortSignal): Promise<M3uStreamLease> {
    if (!input.sharing) {
      const tuner = this;
      input.sharing = Object.freeze({
        get enabled() { return !tuner.#closed && input.enabled; },
        retain(options?: TunerRequest) { return tuner.#run(options, (_configuration, combined) => tuner.#ownedInput(input, source, combined), false); },
      });
    }
    return { ...source, tunerHostId: input.tunerHostId ?? null, ...await input.acquire(signal), sharing: input.sharing };
  }
  getChannelStream(channelId: string, _streamId: string | null, currentLiveStreams: readonly CurrentTunerStream[], options?: TunerStreamRequest) {
    return this.#run(options, async (configuration, signal) => {
      if (typeof channelId !== 'string' || !channelId) throw new TypeError('A channel identity is required.');
      if (!/^m3u_/iu.test(channelId)) throw Object.assign(new Error('The M3U channel was not found.'), { code: 'ENOENT', status: 404 });
      for (const { info, channel } of await this.#find(configuration, channelId, signal)) try {
        const mediaSource = await createMediaSource(info, channel, { isLocalNetwork: host => this.#local(host) });
        const source = validateNativeLiveTvSource({ mode: 'native', mediaSource });
        signal.throwIfAborted();
        const selected = validateNativeLiveTvSource(options?.source);
        if (selected.mediaSource.Id !== mediaSource.Id) throw new TypeError('The M3U source selection changed.');
        const checkLimit = () => {
          const suppliedCount = (options?.occupiedTunerHostIds ?? currentLiveStreams.map(value => value.tunerHostId ?? value.TunerHostId))
            .filter(hostId => equals(hostId, info.Id)).length;
          if (info.TunerCount > 0 && suppliedCount >= info.TunerCount) throw conflict();
        };
        checkLimit();
        const requestStream = (signal: AbortSignal, method?: 'HEAD'): Promise<Response> => {
          const configured = typeof info.Url === 'string' && /^https?:\/\//iu.test(info.Url) ? [new URL(info.Url).origin] : [];
          return safeOutboundFetch(mediaSource.Path, { fetch: this.fetch, signal, method,
            headers: mediaSource.RequiredHttpHeaders, allowedPrivateOrigins: [...configured, ...(this.#pathOptions.allowedPrivateOrigins ?? [])], lookup: this.#pathOptions.lookup });
        };
        let nativeSharedHttpStream = false;
        if (mediaSource.Protocol === 'Http' && info.AllowStreamSharing && !info.EnableStreamLooping) {
          const extension = path.extname(new URL(mediaSource.Path).pathname).toLowerCase();
          nativeSharedHttpStream = ['.ts', '.tsv', '.m2t'].includes(extension);
          if (!extension) {
            const headDeadline = new AbortController();
            const headTimer = setTimeout(() => headDeadline.abort(new DOMException('The M3U HEAD request timed out.', 'TimeoutError')), this.streamOpenTimeoutMs);
            headTimer.unref?.();
            try {
              const head = await requestStream(AbortSignal.any([signal, headDeadline.signal]), 'HEAD');
              nativeSharedHttpStream = head.ok && head.headers.get('content-type')?.split(';')[0].toLowerCase() === 'video/mp2t'; await head.body?.cancel();
            } catch (error) { signal.throwIfAborted(); this.#report(error); }
            finally { clearTimeout(headTimer); }
          }
        }
        if (!nativeSharedHttpStream) {
          // Native LiveStream.Open reserves/describes its source. It does not
          // open HTTP, manifest, looped, RTSP, RTP or UDP network bytes.
          const reservation: M3uInput = new NativeReservationInput(input => this.#hubs.delete(input));
          reservation.tunerHostId = info.Id; this.#hubs.add(reservation);
          return await this.#ownedInput(reservation, source, signal);
        }
        signal.throwIfAborted();
        // Fresh provider opens are independent. DefaultLiveTvService decides
        // reuse by its ordered OriginalStreamId registry; retain owns a new
        // consumer of precisely this input without reopening its upstream.
        const input: M3uInput = new NativeHttpInput(requestStream, input => this.#hubs.delete(input),
          { primeFirstBytes: true, openTimeoutMs: this.streamOpenTimeoutMs, primeTimeoutMs: this.streamPrimeTimeoutMs });
        input.tunerHostId = info.Id; this.#hubs.add(input);
        return await this.#ownedInput(input, source, signal);
      } catch (error) { signal.throwIfAborted(); this.#report(error); }
      throw conflict();
    });
  }
  validate(info: TunerHostInfo, options?: TunerRequest) { return this.#run(options, async (_configuration, signal) => { const source = await this.#listing(info, signal); await source.close(); }, false); }
  discoverDevices(_duration: number, options?: TunerRequest) { return this.#run(options, () => [], false); }
  close(): Promise<void> {
    if (this.#closing) return this.#closing; this.#closed = true; this.#controller.abort();
    return this.#closing = (async () => {
      const results = await Promise.allSettled([...this.#hubs].map(hub => hub.close()));
      while (this.#operations.size) await Promise.allSettled([...this.#operations]);
      const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, 'M3U resources failed to close.');
    })();
  }
}
