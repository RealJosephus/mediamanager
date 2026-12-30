import { randomUUID } from 'node:crypto';
import { addAbortListener, once } from 'node:events';
import { md5Guid } from '../core/identity.js';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { guid, idKey, libraryError } from '../library/records.js';
import { normalizeLiveTvMediaSource } from '../library/live-tv-media-sources.js';
import { addLiveMediaInfo } from './live-stream-probe.js';
import { BinaryResult } from '../http/binary-result.js';
import { cloneNativeValue } from '../core/json.js';
import { LiveStreamBuffer } from './live-stream-buffer.js';
import type { LiveTvCandidate, LiveTvChannelItem, LiveTvConsumer, LiveTvMediaSource, LiveTvTunerSources } from '../library/live-tv-media-sources.js';
import type { LiveReadHandle, OpenLiveRead } from './live-stream-bridge.js';
import type { LiveStreamProbe } from './live-stream-probe.js';

const providerId = md5Guid('Jellyfin.LiveTv.LiveTvMediaSourceProvider');
const serviceId = md5Guid('Jellyfin.LiveTv.DefaultLiveTvService');
const key = ordinalIgnoreCaseKey;
function viewerKey(value?: string | null) {
  const id = idKey(value);
  return !id || id === '00000000000000000000000000000000' ? null : id;
}
const defaultIdleLeaseTimeoutMs = 120_000;

interface LiveOpenRequest { OpenToken?: string | null; PlaySessionId?: string | null }
interface LiveOpenSignal {
  signal?: AbortSignal;
  ownerUserId?: string | null;
  ownerDeviceId?: string | null;
  onDisconnect?(release: () => Promise<void>): void;
}
interface LiveAccess {
  userId?: string | null;
  isAdmin?: boolean;
  closeDeviceId?: string | null;
  session?: { deviceId?: string | null; playSessionId?: string | null };
}
interface LiveMediaInfoAccess extends LiveAccess {
  signal?: AbortSignal;
  authorize?(channelId: string): Promise<void>;
}
interface LiveOpenedSource { MediaSource: OpenedLiveSource }
interface OwnedLiveOpen extends LiveOpenedSource { tunerHostId?: string | null; openRead?: OpenLiveRead; release(): Promise<void> }
type OpenedLiveSource = LiveTvMediaSource & { LiveStreamId: string; RequiresClosing: true };
type LiveReader = { close(): Promise<void> };
type LiveOwner = { lease: LiveTvConsumer; lifetime: AbortController; privateOwner: boolean; ownerUserId: string | null;
  ownerDeviceId?: string | null; playSessionId?: string | null };
type TrackRefresh = { source: OpenedLiveSource; controller: AbortController; work: Promise<void>; waiting: number };

interface LiveEntry {
  identity: string;
  itemId: string;
  uniqueId: string;
  source: OpenedLiveSource;
  owners: LiveOwner[];
  readers: Set<LiveReader>;
  probes: Set<Promise<unknown>>;
  refresh?: TrackRefresh;
  lifetime: AbortController;
  buffer?: LiveStreamBuffer;
  idleTimer?: NodeJS.Timeout;
}

interface LiveStreamOptions {
  tuners: LiveTvTunerSources & {
    getChannelStream(channelId: string | null | undefined, originalStreamId: string | null, options: {
      source: LiveTvCandidate; currentLiveStreams: readonly LiveTvConsumer[]; signal: AbortSignal;
    }): PromiseLike<LiveTvConsumer>;
  };
  library: { itemCreation: { getItemById(id: string, options?: { signal?: AbortSignal }): PromiseLike<LiveTvChannelItem | null | undefined> } };
  probe: Pick<LiveStreamProbe, 'addMediaInfo'>;
  getLocalApiUrl(): string;
  getRetainedDirectory?(): string | null | undefined;
  idleLeaseTimeoutMs?: number;
  maxBufferBytes?: number;
  onStreamClosed?(id: string): unknown;
  onError?(error: unknown): unknown;
}

/** Public MediaSourceManager registry. Public opens own tuner leases; byte
 * readers only retain those inputs, and do not change the public close count. */
export class LiveStreamsService {
  #entries = new Map<string, LiveEntry>();
  #unique = new Map<string, LiveEntry>();
  #retired = new Set<LiveEntry>();
  #lifetime = new AbortController();
  #work = new Set<Promise<unknown>>();
  #tail: Promise<unknown> = Promise.resolve();
  #closing: Promise<void> | undefined;

  declare readonly tuners: LiveStreamOptions['tuners'];
  declare readonly library: LiveStreamOptions['library'];
  declare readonly probe: LiveStreamOptions['probe'];
  declare readonly getLocalApiUrl: LiveStreamOptions['getLocalApiUrl'];
  declare readonly getRetainedDirectory?: LiveStreamOptions['getRetainedDirectory'];
  declare readonly idleLeaseTimeoutMs: number;
  declare readonly maxBufferBytes?: number;
  declare readonly onStreamClosed?: LiveStreamOptions['onStreamClosed'];
  declare readonly onError: NonNullable<LiveStreamOptions['onError']>;

  constructor(options: LiveStreamOptions) {
    const { tuners, library, probe, getLocalApiUrl, getRetainedDirectory, idleLeaseTimeoutMs = defaultIdleLeaseTimeoutMs,
      maxBufferBytes, onStreamClosed, onError = () => {} } = options ?? {};
    if (typeof tuners?.getChannelStream !== 'function' || typeof library?.itemCreation?.getItemById !== 'function'
      || typeof probe?.addMediaInfo !== 'function' || typeof getLocalApiUrl !== 'function') throw new TypeError('Public live streams require typed library, original tuners and probing.');
    if (idleLeaseTimeoutMs !== Infinity && idleLeaseTimeoutMs !== 0 && (!Number.isSafeInteger(idleLeaseTimeoutMs) || idleLeaseTimeoutMs < 1)) {
      throw new TypeError('Idle lease timeout must be a positive integer, 0, or Infinity.');
    }
    Object.assign(this, { tuners, library, probe, getLocalApiUrl, getRetainedDirectory, idleLeaseTimeoutMs, maxBufferBytes, onStreamClosed, onError });
  }
  #track<Result>(work: Promise<Result>) { this.#work.add(work); const done = () => this.#work.delete(work); work.then(done, done); return work; }
  #serial<Result>(operation: () => Promise<Result>) { const pending = this.#tail.then<Result>(operation); this.#tail = pending.catch(() => {}); return pending; }
  #admit<Result>(operation: () => Promise<Result>) {
    if (this.#lifetime.signal.aborted) return Promise.reject(libraryError(503, 'Live streams are closing.'));
    return this.#track(Promise.resolve().then<Result>(operation));
  }
  #report(error: unknown) { try { void Promise.resolve(this.onError(error)).catch(() => {}); } catch { /* Diagnostics preserve native fallback. */ } }
  #clearIdleTimer(entry: LiveEntry | undefined) {
    if (!entry?.idleTimer) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  #scheduleIdleReap(entry: LiveEntry | undefined) {
    this.#clearIdleTimer(entry);
    if (!entry || this.#lifetime.signal.aborted || entry.lifetime.signal.aborted) return;
    if (!Number.isFinite(this.idleLeaseTimeoutMs) || this.idleLeaseTimeoutMs <= 0) return;
    if (entry.readers.size > 0 || entry.probes.size > 0) return;
    if (!entry.owners.some(owner => !owner.privateOwner)) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      void this.#reapIdle(entry);
    }, this.idleLeaseTimeoutMs);
    entry.idleTimer.unref?.();
  }
  async #reapIdle(entry: LiveEntry) {
    if (this.#lifetime.signal.aborted || entry.lifetime.signal.aborted) return;
    try {
      await this.#track(this.#serial(async () => {
        if (this.#lifetime.signal.aborted || entry.lifetime.signal.aborted) return;
        if (entry.readers.size > 0 || entry.probes.size > 0) return;
        const publicOwners = entry.owners.filter(owner => !owner.privateOwner);
        for (const owner of publicOwners) {
          try { await this.#release(entry, owner); }
          catch (error) { this.#report(error); }
        }
      }));
    } catch (error) { this.#report(error); }
  }
  snapshot() { return [...this.#entries.values()].map(entry => ({ LiveStreamId: entry.source.LiveStreamId, UniqueId: entry.uniqueId,
    ConsumerCount: entry.owners.length, TunerHostId: entry.owners.at(-1)?.lease.tunerHostId ?? null, ReaderCount: entry.readers.size })); }
  #publicOwner(entry: LiveEntry, access?: LiveAccess) {
    const owners = entry.owners.filter(owner => !owner.privateOwner);
    if (!owners.length || !access) return owners.at(-1);
    const viewer = viewerKey(access.userId);
    if (access.session) {
      const { deviceId, playSessionId } = access.session;
      // Playback notifications and delayed encoder teardown only own the
      // reservation that originated this playback, even for an administrator.
      const matching = owners.filter(candidate => candidate.ownerUserId === viewer
        && (!candidate.ownerDeviceId || !deviceId || candidate.ownerDeviceId === deviceId));
      if (!playSessionId) return matching.at(-1);
      return matching.findLast(candidate => candidate.playSessionId === playSessionId)
        ?? matching.findLast(candidate => !candidate.playSessionId);
    }
    const owner = owners.findLast(candidate => candidate.ownerUserId === viewer);
    if (!access.isAdmin && (!viewer || !owner)) throw libraryError(403, 'User is not permitted to access this live stream.');
    // Close has no PlaySessionId. A device abandoning an unopened player
    // must not release a newer reservation on another device of this user.
    if (access.closeDeviceId) return owners.findLast(candidate => candidate.ownerUserId === viewer
      && (!candidate.ownerDeviceId || candidate.ownerDeviceId === access.closeDeviceId));
    return owner ?? owners.at(-1);
  }
  assertPlaybackOwner(id: string, itemId: string | undefined, access: LiveAccess) {
    const entry = this.#entries.get(key(id));
    if (!entry) return;
    if (!this.#publicOwner(entry, access) || itemId && entry.itemId !== idKey(itemId)) {
      throw libraryError(403, 'The live stream does not belong to this playback.');
    }
    this.#scheduleIdleReap(entry);
  }
  getLiveStream(id: string, itemId?: string | null, access?: LiveAccess) {
    if (typeof id !== 'string' || !id) throw libraryError(400, 'Live stream id cannot be empty.');
    const entry = this.#entries.get(key(id));
    if (!entry || itemId !== undefined && entry.itemId !== idKey(itemId)) return null;
    if ((itemId !== undefined || access) && !this.#publicOwner(entry, access)) return null;
    this.#scheduleIdleReap(entry);
    return cloneNativeValue(entry.source);
  }
  getLiveStreamMediaInfo(id: string, { userId, isAdmin, authorize, signal }: LiveMediaInfoAccess) {
    return this.#admit(async () => {
      if (typeof id !== 'string' || !id) throw libraryError(400, 'Live stream id cannot be empty.');
      const entry = this.#entries.get(key(id));
      const owner = entry && this.#publicOwner(entry, { userId, isAdmin });
      if (!entry || !owner) throw libraryError(404, 'Live stream not found.');
      const active = AbortSignal.any([this.#lifetime.signal, entry.lifetime.signal, owner.lifetime.signal, ...(signal ? [signal] : [])]);
      const check = () => {
        if (this.#entries.get(entry.identity) !== entry || !entry.owners.includes(owner)) {
          throw libraryError(404, 'Live stream not found.');
        }
        active.throwIfAborted();
      };
      check();
      await authorize?.(entry.itemId);
      check();
      // Only a retained tuner input corresponds to an IDirectStreamProvider.
      // A direct URL already has the source information from Open.
      if (owner.lease.stream) await this.#refreshTracks(entry, active);
      check();
      this.#scheduleIdleReap(entry);
      return cloneNativeValue(entry.source);
    });
  }
  async #refreshTracks(entry: LiveEntry, signal: AbortSignal) {
    const source = entry.source;
    if (!entry.refresh || entry.refresh.source !== source || entry.refresh.controller.signal.aborted) {
      const controller = new AbortController();
      const probeSignal = AbortSignal.any([this.#lifetime.signal, entry.lifetime.signal, controller.signal]);
      const work = Promise.resolve().then(async () => {
        probeSignal.throwIfAborted();
        const info = await this.probe.addMediaInfo(cloneNativeValue(source), {
          signal: probeSignal, refreshTracks: true, openRead: options => this.#read(entry, options),
        });
        probeSignal.throwIfAborted();
        // Reopening the same channel may replace the source while ffprobe runs.
        if (this.#entries.get(entry.identity) !== entry || entry.source !== source) return;
        source.MediaStreams = info.MediaStreams;
        source.Container = info.Container;
        source.Bitrate = info.Bitrate;
      });
      entry.refresh = { source, controller, work, waiting: 0 };
      entry.probes.add(work);
      this.#clearIdleTimer(entry);
      const finished = () => {
        if (entry.refresh?.work === work) delete entry.refresh;
        entry.probes.delete(work);
        this.#scheduleIdleReap(entry);
      };
      work.then(finished, finished);
    }
    // Viewers sharing a tuner may poll simultaneously. Detaching one viewer
    // must keep the probe alive until the final waiter leaves.
    const refresh = entry.refresh;
    refresh.waiting++;
    const detached = Promise.withResolvers<never>();
    const leave = addAbortListener(signal, () => detached.reject(signal.reason));
    try { await Promise.race([refresh.work, detached.promise]); }
    finally {
      leave[Symbol.dispose]();
      refresh.waiting--;
      if (refresh.waiting === 0 && entry.probes.has(refresh.work)) {
        refresh.controller.abort();
        await Promise.allSettled([refresh.work]);
      }
    }
  }
  hasByteReader(id?: string | null) { return Boolean(id && this.#entries.get(key(id))?.owners.at(-1)?.lease.stream); }
  getTunerHostId(id?: string | null) { return id ? this.#entries.get(key(id))?.owners.at(-1)?.lease.tunerHostId ?? null : null; }
  openRead(id: string, options?: LiveOpenSignal) {
    const entry = this.#entries.get(key(id));
    if (!entry) return Promise.reject(libraryError(404, 'Live stream not found.'));
    return this.#read(entry, options);
  }

  open(request: LiveOpenRequest, { signal, ownerUserId, ownerDeviceId, onDisconnect }: LiveOpenSignal = {}) {
    return this.#open(request, { signal, ownerUserId, ownerDeviceId, onDisconnect, privateOwner: false });
  }

  openOwned(request: LiveOpenRequest, { signal }: LiveOpenSignal = {}) {
    return this.#open(request, { signal, privateOwner: true });
  }

  #open(request: LiveOpenRequest, options: LiveOpenSignal & { privateOwner: true }): Promise<OwnedLiveOpen>;
  #open(request: LiveOpenRequest, options: LiveOpenSignal & { privateOwner: false }): Promise<LiveOpenedSource>;
  #open(request: LiveOpenRequest, { signal, ownerUserId, ownerDeviceId, onDisconnect, privateOwner }: LiveOpenSignal & { privateOwner: boolean }): Promise<LiveOpenedSource | OwnedLiveOpen> {
    return this.#admit(async () => {
      signal?.throwIfAborted();
      const lifetime = new AbortController(), combined = AbortSignal.any([lifetime.signal, this.#lifetime.signal]);
      let registered = false, ready = false, entry: LiveEntry | undefined, owner: LiveOwner | undefined;
      const cancel = () => { if (!registered) lifetime.abort(signal?.reason); }; signal?.addEventListener('abort', cancel, { once: true });
      try {
        const opened = await this.#serial(async () => {
          combined.throwIfAborted();
          if (typeof request.OpenToken !== 'string' || !request.OpenToken) throw libraryError(400, 'Open token cannot be empty.');
          const prefixEnd = request.OpenToken.indexOf('_');
          if (prefixEnd < 0 || !ordinalIgnoreCaseEquals(request.OpenToken.slice(0, prefixEnd), providerId)) throw libraryError(500, 'The media source provider is unavailable.');
          const token = request.OpenToken.slice(prefixEnd + 1), first = token.indexOf('_'), second = token.indexOf('_', first + 1);
          if (first < 0) throw libraryError(500, 'The live stream opening token has no channel.');
          const channelId = second < 0 ? token.slice(first + 1) : token.slice(first + 1, second);
          let originalStreamId = second < 0 ? null : token.slice(second + 1);
          if (ordinalIgnoreCaseEquals(channelId, originalStreamId ?? '')) originalStreamId = null;
          const channel = await this.library.itemCreation.getItemById(guid(channelId), { signal: combined });
          combined.throwIfAborted();
          if (channel?.Type !== 'LiveTvChannel') throw libraryError(500, 'The requested item is not a live TV channel.');
          if (!ordinalIgnoreCaseEquals(channel.ServiceName, this.tuners.name)) throw libraryError(500, 'Sequence contains no matching element.');
          const candidates = await this.tuners.getChannelStreamMediaSources(channel.ExternalId, { signal: combined });
          const selected = candidates.find(source => ordinalIgnoreCaseEquals(source.mediaSource.Id, originalStreamId ?? ''))
            ?? candidates.find(source => source.mode === 'native') ?? candidates[0];
          if (!selected) throw libraryError(500, 'The channel has no original media source.');
          const lease = await this.tuners.getChannelStream(channel.ExternalId, originalStreamId, { source: selected,
            currentLiveStreams: [...this.#entries.values()].map(value => value.owners[value.owners.length - 1].lease), signal: combined });
          if (combined.aborted) { await lease.close(); combined.throwIfAborted(); }
          let selectedSource: LiveTvCandidate['mediaSource'];
          try { selectedSource = normalizeLiveTvMediaSource(structuredClone(lease.mediaSource), channel.ChannelType === 'TV'); }
          catch (error) { await lease.close(); throw error; }
          const source: OpenedLiveSource = Object.assign(selectedSource, { RequiresClosing: true as const,
            LiveStreamId: providerId + '_' + serviceId + '_' + selectedSource.Id });
          if (source.SupportsDirectStream) source.SupportsDirectStream = source.Protocol === 'File'
            || source.Protocol === 'Http' && source.Path != null && !source.Path.toLowerCase().includes('.m3u');
          // Device profiles supply upstream bytes. PlaybackInfo negotiates
          // a server processing URL independently after retaining the input.
          if (lease.mode !== 'device' || !lease.stream) source.SupportsTranscoding = false;
          delete source.TranscodingUrl; delete source.TranscodingContainer;
          const identity = key(source.LiveStreamId);
          let current = this.#entries.get(identity);
          if (current && (!lease.sharing || current.owners.at(-1)?.lease.sharing !== lease.sharing)) {
            // Native replaces the dictionary value for a fresh input with the
            // same source Id. Keep its invisible ownership solely for shutdown.
            this.#retired.add(current); this.#unique.delete(key(current.uniqueId)); current = undefined;
          }
          if (!current) {
            current = { identity, itemId: idKey(channel.Id), uniqueId: randomUUID().replaceAll('-', ''), source,
              owners: [], readers: new Set(), probes: new Set(), lifetime: new AbortController() };
            this.#entries.set(identity, current); this.#unique.set(key(current.uniqueId), current);
          }
          if (lease.stream) { source.Protocol = 'Http'; source.Path = this.getLocalApiUrl().replace(/\/$/u, '') + '/LiveTv/LiveStreamFiles/' + current.uniqueId + '/stream.ts'; }
          current.source = source;
          const opened = { lease, lifetime, privateOwner, ownerUserId: viewerKey(ownerUserId),
            ownerDeviceId, playSessionId: request.PlaySessionId };
          current.owners.push(opened);
          const directory = lease.stream && this.getRetainedDirectory?.();
          if (directory && !current.buffer) current.buffer = new LiveStreamBuffer(directory,
            options => lease.forkRead(options), error => this.#report(error),
            this.maxBufferBytes !== undefined ? { maxBufferBytes: this.maxBufferBytes } : undefined);
          this.#clearIdleTimer(current);
          registered = true; signal?.removeEventListener('abort', cancel);
          return { entry: current, owner: opened };
        });
        const { entry: current, owner: consumer } = opened;
        entry = current; owner = consumer;
        const ownedLifetime = AbortSignal.any([combined, current.lifetime.signal]);
        const combinedProbe = signal ? AbortSignal.any([ownedLifetime, signal]) : ownedLifetime;
        await current.buffer?.waitUntilReady(combinedProbe);
        // A shared tuner can have several opens for the same device. Never
        // resolve a dropped response by looking up the latest owner by ID.
        onDisconnect?.(() => this.#serial(() => this.#release(current, consumer)));
        ready = true;
        const probing = Promise.resolve().then(() => this.probe.addMediaInfo(current.source, { cacheKey: request.OpenToken, signal: combinedProbe, tunerHostId: consumer.lease.tunerHostId,
          ...(consumer.lease.stream ? { openRead: (options: LiveOpenSignal) => this.#read(current, options) } : {}) }));
        current.probes.add(probing); const finished = () => { current.probes.delete(probing); this.#scheduleIdleReap(current); }; probing.then(finished, finished);
        try { await probing; }
        catch (error) {
          if (ownedLifetime.aborted || (privateOwner || onDisconnect) && signal?.aborted) throw error;
          this.#report(error); addLiveMediaInfo(current.source);
        }
        ownedLifetime.throwIfAborted();
        if (onDisconnect) signal?.throwIfAborted();
        if (privateOwner) {
          signal?.throwIfAborted();
          return Object.freeze({ MediaSource: cloneNativeValue(current.source), tunerHostId: consumer.lease.tunerHostId,
            ...(consumer.lease.stream ? { openRead: (options: LiveOpenSignal) => this.#read(current, options, consumer) } : {}),
            release: () => this.#serial(() => this.#release(current, consumer)) });
        }
        this.#scheduleIdleReap(current);
        return { MediaSource: cloneNativeValue(current.source) };
      } catch (error) {
        // MediaSourceManager registers before probing/cloning. A later native
        // failure leaves that public ownership registered for explicit Close.
        // Shutdown and a revoked last public owner still drain immediately.
        if (privateOwner || !ready || combined.aborted || entry?.lifetime.signal.aborted) {
          if (entry && owner) {
            const failedEntry = entry, failedOwner = owner;
            await this.#serial(() => this.#release(failedEntry, failedOwner));
          } else lifetime.abort();
        } else if (entry) {
          this.#scheduleIdleReap(entry);
        }
        throw error;
      } finally { signal?.removeEventListener('abort', cancel); }
    });
  }

  #read(entry: LiveEntry, { signal }: LiveOpenSignal = {}, preferredOwner?: LiveOwner): Promise<LiveReadHandle> {
    return this.#admit(async () => {
      const combined = AbortSignal.any([this.#lifetime.signal, entry.lifetime.signal, ...(signal ? [signal] : [])]);
      combined.throwIfAborted();
      const owner = preferredOwner ?? entry.owners.at(-1);
      if (!owner || !entry.owners.includes(owner)) throw libraryError(404, 'Live stream not found.');
      const lease = entry.buffer ? await entry.buffer.openRead({ signal: combined }) : await owner.lease.forkRead({ signal: combined });
      if (combined.aborted) { await lease.close(); combined.throwIfAborted(); }
      let closing: Promise<void> | undefined;
      const close = (): Promise<void> => closing ??= this.#track(Promise.resolve().then(async () => {
        try { await lease.close(); } finally { entry.readers.delete(state); this.#scheduleIdleReap(entry); }
      }));
      const state = { close }; entry.readers.add(state); this.#clearIdleTimer(entry);
      return Object.freeze({ ...(lease.stream ? { stream: lease.stream } : {}), close });
    });
  }

  async #release(entry: LiveEntry, owner: LiveOwner) {
    const index = entry.owners.indexOf(owner); if (index < 0) return;
    entry.owners.splice(index, 1);
    const last = entry.owners.length === 0;
    if (last) {
      this.#clearIdleTimer(entry);
      if (this.#entries.get(entry.identity) === entry) {
        this.#entries.delete(entry.identity);
        try { this.onStreamClosed?.(entry.source.LiveStreamId); } catch (error) { this.#report(error); }
      }
      this.#unique.delete(key(entry.uniqueId)); this.#retired.delete(entry); entry.lifetime.abort();
    } else {
      this.#scheduleIdleReap(entry);
    }
    const tasks = [owner.lease.close(), ...(last ? [entry.buffer?.close(), ...[...entry.readers].map(reader => reader.close())] : [])];
    const results = await Promise.allSettled(tasks);
    if (last) await Promise.allSettled([...entry.probes]);
    owner.lifetime.abort();
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Live stream ownership failed to close.');
  }
  closeLiveStream(id: string, access?: LiveAccess) {
    if (typeof id !== 'string' || !id) return Promise.reject(libraryError(400, 'Live stream id cannot be empty.'));
    // Session controllers can detach after runtime shutdown has revoked the
    // public owners. Their cleanup joins the same drain, without admitting work.
    if (this.#closing) return this.#closing;
    return this.#admit(() => this.#serial(async () => {
      const entry = this.#entries.get(key(id));
      if (!entry) return;
      const owner = this.#publicOwner(entry, access);
      if (owner) await this.#release(entry, owner);
    }));
  }

  streamFile(uniqueId: string, contentType: string) {
    const entry = this.#unique.get(key(uniqueId)); if (!entry) throw libraryError(404, 'Live stream not found.');
    return BinaryResult.stream(async (request, response) => {
      const lifetime = new AbortController(), signal = AbortSignal.any([lifetime.signal, entry.lifetime.signal]);
      let reader: LiveReadHandle | undefined;
      const aborted = () => { lifetime.abort(); void Promise.resolve(reader?.close()).catch(() => {}); };
      request.once('aborted', aborted); response.once('close', aborted);
      try {
        reader = await this.#read(entry, { signal }); signal.throwIfAborted();
        if (!reader.stream) throw libraryError(404, 'The original tuner reservation has no retained byte stream.');
        response.setHeader('Content-Type', contentType);
        if (request.method === 'HEAD') { response.end(); return; }
        for await (const bytes of reader.stream) {
          signal.throwIfAborted(); if (!response.write(bytes)) await once(response, 'drain', { signal });
        }
        response.end();
      } catch (error) { if (response.headersSent || signal.aborted) response.destroy(); else throw error; }
      finally { request.removeListener('aborted', aborted); response.removeListener('close', aborted); await reader?.close(); }
    });
  }

  close() {
    this.#lifetime.abort();
    return this.#closing ??= (async () => {
      const failures: unknown[] = [];
      await this.#serial(async () => {
        for (const entry of [...this.#entries.values(), ...this.#retired]) for (const owner of [...entry.owners]) {
          try { await this.#release(entry, owner); } catch (error) { failures.push(error); }
        }
      });
      while (this.#work.size) await Promise.allSettled([...this.#work]);
      if (failures.length) throw new AggregateError(failures, 'Live streams failed to drain.');
    })();
  }
}
