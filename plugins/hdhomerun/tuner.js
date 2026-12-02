import path from 'node:path';
import { validateNativeLiveTvSource } from '@mediamanager/plugin-sdk/live-tv/contract';
import { NativeHttpInput } from '@mediamanager/plugin-sdk/live-tv/raw-input';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '@mediamanager/plugin-sdk/storage/ordinal-comparer';
import { clrTrim } from '@mediamanager/plugin-sdk/metadata/whitespace';
import { safeOutboundFetch } from '@mediamanager/plugin-sdk/metadata/outbound-fetch';
import { parseModel, parseLineup, parseChannelCache, serializeChannelCache } from './json.js';
import { advertisedDeviceProfiles, createMediaSource, getApiUrl, supportsTranscoding } from './source.js';
import { discoverDevices } from './discovery.js';
import { openLegacyStream } from './legacy.js';

const legacy = Symbol('HDHomeRun legacy channel');
const blank = value => value == null || clrTrim(value) === '';
const equals = (left, right) => left == null || right == null ? left == null && right == null : ordinalIgnoreCaseEquals(left, right);
const error = (message, extra = {}) => Object.assign(new Error(message), extra);
const nullReference = () => error('Object reference not set to an instance of an object.');
const unavailable = () => error('The HDHomeRun tuner is unavailable.', { status: 503 });
const forbidden = message => error(message, { code: 'not-supported', status: 400, statusCode: 400 });
const conflict = () => error('Unable to find host to play channel', { status: 409 });
const io = cause => ['ENOENT', 'ENOTDIR', 'EIO', 'ENOSPC', 'EDQUOT', 'EBUSY', 'EROFS', 'ENAMETOOLONG', 'ENOTEMPTY', 'EMFILE', 'ENFILE', 'EEXIST'].includes(cause?.code);
async function readBoundedBytes(response, maxBytes, signal) {
  signal?.throwIfAborted();
  const contentLengthHeader = response.headers?.get?.('content-length');
  if (contentLengthHeader != null && /^\d+$/u.test(contentLengthHeader) && maxBytes > 0 && Number(contentLengthHeader) > maxBytes) {
    throw error('The HDHomeRun JSON response exceeded the maximum allowed size.', { code: 'size-limit-exceeded' });
  }
  if (typeof response.body?.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    let onAbort;
    try {
      for (;;) {
        signal?.throwIfAborted();
        const read = reader.read();
        let next;
        if (signal) {
          void read.catch(() => {});
          next = await Promise.race([read, new Promise((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) onAbort();
          })]);
          signal.removeEventListener('abort', onAbort);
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
  let raw;
  if (signal) {
    void bodyPromise.catch(() => {});
    let onAbort;
    try {
      raw = await Promise.race([bodyPromise, new Promise((_, reject) => {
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
const channelDefaults = { Name: null, Number: null, Id: null, Path: null, TunerChannelId: null, CallSign: null, TunerHostId: null,
  ChannelType: 'TV', ChannelGroup: null, ImagePath: null, ImageUrl: null, HasImage: null, IsFavorite: null, IsHD: null, AudioCodec: null, VideoCodec: null, Tags: null };
function defaultTuner(url, model) {
  if (model === null) throw nullReference();
  return { Id: null, Url: url, Type: 'hdhomerun', DeviceId: model.DeviceID, FriendlyName: model.FriendlyName, ImportFavoritesOnly: false,
    AllowHWTranscoding: true, AllowFmp4TranscodingContainer: false, AllowStreamSharing: true, FallbackMaxStreamingBitrate: 30000000,
    EnableStreamLooping: false, Source: null, TunerCount: model.TunerCount, UserAgent: null, IgnoreDts: true, ReadAtNativeFramerate: false };
}

export class HdHomerunTuner {
  type = 'hdhomerun'; name = 'HD Homerun'; isSupported = true;
  #model = new Map(); #channels = new Map(); #inputs = new Set(); #work = new Set(); #cacheWrites = new Set();
  #lifetime = new AbortController(); #closed = false; #closing; #pathOptions;
  constructor(pathOptions = {}) {
    this.#pathOptions = pathOptions;
    const { fetch = globalThis.fetch, logger = { error() {} }, discoveryAddress = '255.255.255.255', discoveryPort = 65001,
      createSocket, httpTimeoutMs = 100000, streamOpenTimeoutMs = Math.min(httpTimeoutMs, 15000),
      streamPrimeTimeoutMs = Math.min(httpTimeoutMs, 15000), maxJsonBytes = 16 * 1024 * 1024, userAgent } = pathOptions;
    Object.assign(this, { fetch, logger, discoveryAddress, discoveryPort, createSocket, httpTimeoutMs, streamOpenTimeoutMs, streamPrimeTimeoutMs, maxJsonBytes, userAgent });
  }
  get cachePath() { return this.#pathOptions.cachePath; }
  connect({ liveTv, fileSystem } = {}) {
    if (this.#closed) throw unavailable();
    if (typeof liveTv?.admitRead !== 'function' || typeof fileSystem?.open !== 'function' || typeof fileSystem?.readFile !== 'function') throw new TypeError('HDHomeRun requires admitted Live TV configuration and mapped cache storage.');
    Object.assign(this, { liveTv, fileSystem });
  }
  #report(cause) { try { this.logger.error(cause); } catch { /* Diagnostics do not replace native failure prefixes. */ } }
  #run(options, operation, configuration = true) {
    if (this.#closed || !this.liveTv || !this.fileSystem) throw unavailable();
    const signal = options?.signal ? AbortSignal.any([options.signal, this.#lifetime.signal]) : this.#lifetime.signal; signal.throwIfAborted();
    const access = configuration ? this.liveTv.admitRead() : null, completion = Promise.withResolvers(); this.#work.add(completion.promise);
    return (async () => {
      try { return await operation(configuration ? await access.getConfiguration() : null, signal); }
      finally { access?.release(); this.#work.delete(completion.promise); completion.resolve(); }
    })();
  }
  #hosts(configuration) {
    if (configuration.TunerHosts === null) throw error('Value cannot be null. (Parameter source)');
    return configuration.TunerHosts.filter(info => { if (info === null) throw nullReference(); return equals(info.Type, this.type); });
  }
  #cacheFile(info) {
    const cachePath = this.cachePath;
    if (!path.isAbsolute(cachePath ?? '')) throw new TypeError('HDHomeRun channel cache requires an absolute mapped cache root.');
    if (info.Id != null && /[\\/:\0]/u.test(info.Id)) throw new TypeError('A tuner cache identity must be one file-name component.');
    return path.join(cachePath, (info.Id ?? '') + '_channels');
  }
  async #request(url, signal, { timed = true, deviceHost } = {}) {
    let uri;
    try { uri = new URL(url); } catch { throw error('An invalid request URI was provided. The request URI must be absolute.'); }
    if (!['http:', 'https:'].includes(uri.protocol)) throw error('Only HTTP and HTTPS requests are supported.', { code: 'not-supported' });
    const deadline = timed ? new AbortController() : null;
    const timer = timed ? setTimeout(() => deadline.abort(new DOMException('The HTTP client request timed out.', 'TimeoutError')), this.httpTimeoutMs) : null;
    timer?.unref?.();
    const requestSignal = deadline ? AbortSignal.any([signal, deadline.signal]) : signal;
    try {
      const response = await safeOutboundFetch(uri, { fetch: this.fetch, signal: requestSignal,
        allowedPrivateHosts: [deviceHost ?? uri.hostname], lookup: this.#pathOptions.lookup,
        headers: { Accept: 'application/json; q=1.0, application/xml; q=0.9, */*; q=0.8', ...(this.userAgent ? { 'User-Agent': this.userAgent } : {}) } });
      if (requestSignal.aborted) { await response.body?.cancel().catch(() => {}); throw requestSignal.reason; }
      return response;
    } finally { clearTimeout(timer); }
  }
  async #json(url, signal, parse, ensureSuccess, onFailedResponse) {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new DOMException('The HTTP client request timed out.', 'TimeoutError')), this.httpTimeoutMs);
    timer.unref?.();
    const requestSignal = AbortSignal.any([signal, deadline.signal]);
    let response;
    try {
      response = await this.#request(url, requestSignal, { timed: false });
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
  async #modelInfo(info, throwAll, signal) {
    if (info.Id && this.#model.has(info.Id)) return this.#model.get(info.Id);
    try {
      const value = await this.#json(getApiUrl(info) + '/discover.json', signal, parseModel, true);
      if (info.Id) this.#model.set(info.Id, value); return value;
    } catch (cause) {
      if (!throwAll && cause.code === 'http-error' && cause.httpStatus === 404) {
        const fallback = parseModel('{"ModelNumber":"HDHR"}'); if (info.Id) this.#model.set(info.Id, fallback); return fallback;
      }
      throw cause;
    }
  }
  async #hostChannels(info, enableCache, signal, onFailedResponse) {
    if (enableCache && info.Id && this.#channels.has(info.Id)) return this.#channels.get(info.Id);
    const model = await this.#modelInfo(info, false, signal); if (model === null) throw nullReference();
    const lineup = await this.#json(model.LineupURL ?? (model.BaseURL ?? '') + '/lineup.json',
      signal, parseLineup, false, onFailedResponse), channels = [];
    for (const entry of lineup) {
      if (entry === null) throw nullReference();
      if (info.ImportFavoritesOnly && !entry.Favorite || entry.DRM) continue;
      const channel = { ...channelDefaults, Name: entry.GuideName, Number: entry.GuideNumber, Id: 'hdhr_' + (entry.GuideNumber ?? ''),
        IsFavorite: entry.Favorite, TunerHostId: info.Id, IsHD: entry.HD, AudioCodec: entry.AudioCodec, VideoCodec: entry.VideoCodec, Path: entry.URL };
      Object.defineProperty(channel, legacy, { value: /^hdhomerun/iu.test(entry.URL ?? '') }); channels.push(channel);
    }
    if (info.Id && channels.length) this.#channels.set(info.Id, channels); return channels;
  }
  async #writeCache(filename, channels, signal) {
    if (this.#cacheWrites.has(filename)) throw Object.assign(new Error('The tuner cache is in use.'), { code: 'EBUSY' });
    this.#cacheWrites.add(filename);
    try {
      await this.fileSystem.mkdir(path.dirname(filename), { recursive: true }); signal.throwIfAborted();
      await this.fileSystem.writeFile(filename, serializeChannelCache(channels), { signal, atomic: true });
    } finally { this.#cacheWrites.delete(filename); }
  }
  getChannels(enableCache, options) {
    return this.getChannelListing(enableCache, options).then(listing => listing.channels);
  }
  getChannelListing(enableCache, options) {
    return this.#run(options, async (configuration, signal) => {
      const result = [];
      const seenIds = new Set();
      let complete = true;
      for (const info of this.#hosts(configuration)) {
        const filename = this.#cacheFile(info);
        try {
          const channels = await this.#hostChannels(info, enableCache, signal, () => { complete = false; });
          const fresh = channels.filter(channel => !seenIds.has(channel.Id == null ? null : ordinalIgnoreCaseKey(channel.Id)));
          result.push(...fresh);
          for (const channel of fresh) seenIds.add(channel.Id == null ? null : ordinalIgnoreCaseKey(channel.Id));
          if (!enableCache) try { await this.#writeCache(filename, channels, signal); } catch (cause) {
            if (!io(cause) && cause?.code !== 'ENOTSUP') throw cause;
          }
        } catch (cause) {
          complete = false;
          this.#report(cause);
          if (enableCache) try {
            const restored = parseChannelCache(await this.fileSystem.readFile(filename, { encoding: 'utf8', signal }));
            result.push(...restored);
            for (const channel of restored) seenIds.add(channel.Id == null ? null : ordinalIgnoreCaseKey(channel.Id));
          }
          catch (fallback) { if (!io(fallback)) throw fallback; }
        }
      }
      return { channels: result, complete };
    });
  }
  async *#matches(configuration, channelId, signal) {
    if (typeof channelId !== 'string' || !channelId) throw error('The channel identifier cannot be empty.');
    if (!/^hdhr_/iu.test(channelId)) return;
    for (const info of this.#hosts(configuration)) try {
      const channel = (await this.#hostChannels(info, true, signal)).find(value => equals(value.Id, channelId));
      if (channel) yield { info, channel };
    } catch (cause) { this.#report(cause); }
  }
  async #find(configuration, channelId, signal) {
    const matches = []; for await (const match of this.#matches(configuration, channelId, signal)) matches.push(match); return matches;
  }
  getChannelStreamMediaSources(channelId, options) {
    return this.#run(options, async (configuration, signal) => {
      for await (const { info, channel } of this.#matches(configuration, channelId, signal)) try {
        const model = !channel[legacy] && await this.#modelInfo(info, false, signal);
        const source = validateNativeLiveTvSource({ mode: 'native', profile: 'native', mediaSource: createMediaSource(info, channel) });
        if (!channel[legacy] && channel.Path) validateNativeLiveTvSource({ ...source, mediaSource: { ...source.mediaSource, Path: channel.Path } });
        if (!info.AllowHWTranscoding || !supportsTranscoding(model)) return [source];
        return [...advertisedDeviceProfiles.map(profile => validateNativeLiveTvSource({ mode: 'device', profile,
          mediaSource: createMediaSource(info, channel, profile) })), source];
      } catch (cause) { if (cause.code === 'not-supported') throw cause; this.#report(cause); }
      return [];
    });
  }
  async #owned(input, source, signal) {
    if (!input.sharing) {
      const owner = this;
      input.sharing = Object.freeze({ get enabled() { return !owner.#closed && input.enabled; },
        retain(options) { return owner.#run(options, (_configuration, signal) => owner.#owned(input, source, signal), false); } });
    }
    return { ...source, tunerHostId: input.tunerHostId ?? null, ...await input.acquire(signal), sharing: input.sharing };
  }
  getChannelStream(channelId, streamId, currentLiveStreams, options) {
    return this.#run(options, async (configuration, signal) => {
      const selected = validateNativeLiveTvSource(options?.source);
      const requestedProfile = (streamId ?? '').split('_')[0];
      if (typeof channelId !== 'string' || !channelId) throw error('The channel identifier cannot be empty.');
      if (!/^hdhr_/iu.test(channelId)) throw error('The channel was not found.', { code: 'ENOENT', status: 404 });
      for (const { info, channel } of await this.#find(configuration, channelId, signal)) try {
        if (info.TunerCount > 0 && currentLiveStreams.filter(value => equals(value.tunerHostId ?? value.TunerHostId, info.Id)).length >= info.TunerCount) throw conflict();
        const model = await this.#modelInfo(info, false, signal); if (model === null) throw nullReference();
        const profile = selected.profile ?? 'native';
        if (supportsTranscoding(model) && !blank(requestedProfile) && !equals(requestedProfile, 'native')
          && !equals(streamId, selected.mediaSource.Id)) throw forbidden('The requested HDHomeRun profile was not advertised for this input.');
        if (selected.mode === 'device' && (!supportsTranscoding(model) || !info.AllowHWTranscoding || channel[legacy])) continue;
        const mediaSource = createMediaSource(info, channel, profile);
        if (mediaSource.Id !== selected.mediaSource.Id) throw new TypeError('The HDHomeRun source selection changed.');
        if (blank(channel.Path)) throw error('An invalid request URI was provided.');
        const isLegacy = channel[legacy];
        if (!isLegacy) {
          mediaSource.Protocol = 'Http'; mediaSource.Path = selected.mode === 'device' ? channel.Path + '?transcode=' + profile : channel.Path;
        }
        const source = validateNativeLiveTvSource({ mode: selected.mode, profile, mediaSource }); signal.throwIfAborted();
        const input = new NativeHttpInput(upstream => isLegacy ? openLegacyStream(mediaSource.Path, channel.Path, model.TunerCount, upstream)
          : this.#request(mediaSource.Path, upstream, { timed: false, deviceHost: new URL(getApiUrl(info)).hostname }), value => this.#inputs.delete(value), {
          primeFirstBytes: true,
          ...(isLegacy ? {} : { openTimeoutMs: this.streamOpenTimeoutMs, primeTimeoutMs: this.streamPrimeTimeoutMs }),
        });
        input.tunerHostId = info.Id;
        this.#inputs.add(input); return await this.#owned(input, source, signal);
      } catch (cause) { if (cause.code === 'not-supported') throw cause; this.#report(cause); }
      throw conflict();
    });
  }
  validate(info, options) {
    return this.#run(options, async (_configuration, signal) => {
      this.#model.clear();
      try { const model = await this.#modelInfo(info, true, signal); if (model === null) throw nullReference(); info.DeviceId = model.DeviceID; }
      catch (cause) { if (cause.code !== 'http-error' || cause.httpStatus !== 404) throw cause; }
    }, false);
  }
  discoverDevices(duration, options) {
    return this.#run(options, (_configuration, signal) => {
      this.#model.clear();
      return discoverDevices(duration, { signal, getDevice: async (url, signal) => defaultTuner(url, await this.#modelInfo({ Id: null, Url: url }, false, signal)),
        onError: cause => this.#report(cause), createSocket: this.createSocket, address: this.discoveryAddress, port: this.discoveryPort });
    }, false);
  }
  close() {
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
