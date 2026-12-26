import { clrTrim } from '../metadata/whitespace.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { libraryError } from './records.js';
import { validateNativeLiveTvSource } from '../plugins/live-tv-contract.js';
import { md5Guid } from '../core/identity.js';
import { failureProperty } from '../core/operation-failure.js';
import type { LiveTvConfigurationStore } from '../core/live-tv-configuration-store.js';
import type { PluginHost } from '../plugins/host.js';
import type { ListingsDate } from '../plugins/listings-provider-types.js';
import type { LiveTvTunerChannel, LiveTvTunerLease, TunerRequest } from '../plugins/tuner-provider-types.js';
import type { LiveTvSourcesService } from './live-tv-sources-service.js';
import type { LiveTvCandidate, LiveTvConsumer } from './live-tv-media-sources.js';

type Work<Result> = Result | PromiseLike<Result>;
type Text = string | null | undefined;
type TunerLeaseIterator = AsyncIterator<Uint8Array, unknown, unknown>;
type TunerOwnedBytes = AsyncIterable<Uint8Array, unknown, unknown> & TunerLeaseIterator;
interface TunerReader extends LiveTvCandidate {
  profile?: string;
  tunerHostId: string | null;
  stream?: TunerOwnedBytes;
  close(): Promise<void>;
}
type TunerLeaseSharing = NonNullable<LiveTvTunerLease['sharing']>;
type TunerClose = () => Promise<void>;
type LiveLeaseState = { closed: boolean; close?: TunerClose };
type LiveReaderState = { close: TunerClose | null };
type TunerChannelOptions = TunerRequest & { enableCache?: boolean };
type TunerProgramOptions = TunerRequest & { channel?: LiveTvTunerChannel };
type TunerOpenOptions = TunerRequest & { source?: unknown; currentLiveStreams?: readonly LiveTvConsumer[] };
interface TunerGroup {
  originalStreamId: Text;
  issuer?: object;
  tunerHostId: string | null;
  source: LiveTvCandidate['mediaSource'];
  input?: TunerLeaseSharing;
  readLifetime: AbortController;
  leases: Set<LiveLeaseState>;
  readers: Set<LiveReaderState>;
  sharing?: { readonly enabled: boolean; retain(options?: TunerRequest): Promise<LiveTvTunerConsumer> };
}
interface TunerServiceOptions {
  plugins: Pick<PluginHost, 'entries'>;
  sources: Pick<LiveTvSourcesService, 'addProviderMetadata' | 'getPrograms'>;
  liveTv?: Pick<LiveTvConfigurationStore, 'getConfiguration'>;
  isDisabled?(channelId: string, signal: AbortSignal): Promise<boolean>;
  onError?(cause: unknown): unknown;
}
export interface LiveTvTunerConsumer extends LiveTvConsumer {
  profile?: string;
  tunerHostId: string | null;
  originalStreamId: Text;
  stream?: TunerOwnedBytes;
  sharing?: TunerGroup['sharing'];
  forkRead(options?: TunerRequest): Promise<TunerReader>;
  close(): Promise<void>;
}

const unimplemented = () => Object.assign(libraryError(500, 'The method or operation is not implemented.'), { code: 'not-implemented' });
const defaultServiceId = md5Guid('Jellyfin.LiveTv.DefaultLiveTvService');
export const defaultTunerName = 'Emby';

/** Retained default-service readers and owned original-stream consumers. */
export class LiveTvTunerService {
  #lifetime = new AbortController();
  #work = new Set<Promise<unknown>>();
  #closing: Promise<void> | undefined;
  #streams: TunerGroup[] = [];
  #selections = new WeakMap<object, { issuer: object; channelId: string; id: string; mode: LiveTvCandidate['mode'] }>();
  #owned = new WeakMap<LiveTvConsumer, { group: TunerGroup; state: LiveLeaseState }>();
  #streamTail: Promise<unknown> = Promise.resolve();
  #closeFailures: unknown[] = [];

  declare readonly plugins: TunerServiceOptions['plugins'];
  declare readonly sources: TunerServiceOptions['sources'];
  declare readonly liveTv: TunerServiceOptions['liveTv'];
  declare readonly isDisabled: TunerServiceOptions['isDisabled'];
  declare readonly onError: NonNullable<TunerServiceOptions['onError']>;
  declare readonly name: 'Emby';

  constructor({ plugins, sources, liveTv, isDisabled, onError = () => {} }: Partial<TunerServiceOptions> = {}) {
    if (typeof plugins?.entries !== 'function' || typeof sources?.addProviderMetadata !== 'function'
      || typeof sources?.getPrograms !== 'function') throw new TypeError('Live TV tuners require providers and listings management.');
    Object.assign(this, { plugins, sources, liveTv, isDisabled, onError, name: defaultTunerName });
  }

  #tuners() { return this.plugins.entries('tuner').filter(provider => provider.isSupported !== false); }
  #report(cause: unknown) { try { void Promise.resolve(this.onError(cause)).catch(() => {}); } catch { /* Provider diagnostics do not replace their result. */ } }
  #run<Result>(signal: AbortSignal | undefined, operation: (signal: AbortSignal) => Work<Result>): Promise<Result> {
    if (this.#lifetime.signal.aborted) return Promise.reject(libraryError(503, 'Live TV tuners are closing.'));
    const combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
    const pending = Promise.resolve().then(() => operation(combined));
    return this.#track(pending);
  }
  #track<Result>(pending: Promise<Result>): Promise<Result> {
    this.#work.add(pending);
    const finished = () => this.#work.delete(pending); pending.then(finished, finished);
    return pending;
  }
  #streamOperation<Result>(operation: () => Work<Result>): Promise<Result> {
    const pending = this.#streamTail.then(operation); this.#streamTail = pending.catch(() => {}); return pending;
  }

  async #channels(enableCache: boolean, signal: AbortSignal) {
    const channels: LiveTvTunerChannel[] = [];
    const configured = (await this.liveTv?.getConfiguration())?.TunerHosts ?? [];
    const tuners = this.#tuners();
    // Losing a provider can hide all of its configured channels. Only a
    // listing that covers every configured tuner type can authorize removal.
    let complete = configured.every(host => typeof host?.Type === 'string' &&
      tuners.some(tuner => ordinalIgnoreCaseEquals(tuner.type, host.Type)));
    for (const tuner of tuners) {
      try {
        if (tuner.getChannelListing) {
          const listing = await tuner.getChannelListing(enableCache, { signal });
          channels.push(...listing.channels);
          complete &&= listing.complete;
        } else channels.push(...await tuner.getChannels(enableCache, { signal }));
      } catch (cause) {
        complete = false;
        this.#report(cause);
      }
    }
    await this.sources.addProviderMetadata(channels, { enableCache, signal });
    return { channels, complete };
  }

  getChannelListing({ enableCache = false, signal }: TunerChannelOptions = {}) {
    return this.#run(signal, combined => this.#channels(enableCache, combined));
  }

  getChannels(options?: TunerChannelOptions) {
    return this.getChannelListing(options).then(listing => listing.channels);
  }

  resetTuner(id: string) {
    return this.#run(undefined, () => {
      const separator = id.indexOf('_');
      const serviceId = separator < 0 ? id : id.slice(0, separator);
      if (!ordinalIgnoreCaseEquals(serviceId, defaultServiceId)) throw libraryError(400, 'Error processing request.');
      if (separator < 0) throw libraryError(500, 'Error processing request.');
      // The default native service completes without resetting the host or its streams.
    });
  }

  getPrograms(channelId: Text, startDateUtc: ListingsDate, endDateUtc: ListingsDate,
    { signal, channel: resolved }: TunerProgramOptions = {}) {
    return this.#run(signal, async combined => {
      let channel = resolved;
      if (!channel) {
        const { channels } = await this.#channels(true, combined);
        channel = channels.find(value => value.Id == null || channelId == null
          ? value.Id == null && channelId == null : ordinalIgnoreCaseEquals(value.Id, channelId));
        if (!channel) throw libraryError(500, 'Sequence contains no matching element.');
      }
      return this.sources.getPrograms(channel, startDateUtc, endDateUtc, { signal: combined });
    });
  }

  getChannelStreamMediaSources(channelId: Text, { signal }: TunerRequest = {}) {
    return this.#run(signal, async combined => {
      if (channelId == null || clrTrim(channelId) === '') throw libraryError(400, "Value cannot be null. (Parameter 'channelId')");
      if (this.isDisabled && await this.isDisabled(channelId, combined)) {
        throw Object.assign(libraryError(404, 'The channel is disabled.'), { code: 'channel-disabled' });
      }
      for (const tuner of this.#tuners()) {
        try {
          const sources = await tuner.getChannelStreamMediaSources(channelId, { signal: combined });
          if (sources.length) {
            for (const source of sources) this.#selections.set(source, {
              issuer: tuner, channelId, id: source.mediaSource.Id, mode: source.mode,
            });
            return sources;
          }
        } catch (cause) { if (failureProperty(cause, 'code') !== 'not-implemented') throw cause; }
      }
      throw unimplemented();
    });
  }

  #hasActiveLease(group: TunerGroup) {
    for (const lease of group.leases) if (!lease.closed) return true;
    return false;
  }

  #snapshots(groups: readonly TunerGroup[]) {
    return groups.map(group => {
      const activeCount = [...group.leases].filter(lease => !lease.closed).length;
      return { OriginalStreamId: group.originalStreamId, ConsumerCount: activeCount,
        TunerHostId: group.tunerHostId,
        EnableStreamSharing: !this.#lifetime.signal.aborted && activeCount > 0 && group.input?.enabled === true,
        MediaSource: structuredClone(group.source) };
    });
  }
  getLiveStreams() { return this.#snapshots(this.#streams); }

  #visibleGroups(consumers: readonly LiveTvConsumer[] | undefined) {
    if (!Array.isArray(consumers)) throw new TypeError('Opening a tuner requires the current visible owned live streams.');
    const groups: TunerGroup[] = [], visible: readonly LiveTvConsumer[] = consumers;
    for (const consumer of visible) {
      const owned = consumer != null && this.#owned.get(consumer);
      if (!owned || owned.state.closed) throw new TypeError('A visible live stream must be an active consumer owned by this tuner service.');
      if (!groups.includes(owned.group)) groups.push(owned.group);
    }
    return groups;
  }

  async #rejectLease(lease: LiveTvTunerLease, cause: unknown): Promise<never> {
    try { await lease.close(); } catch (cleanup) {
      this.#closeFailures.push(cleanup); throw new AggregateError([cause, cleanup], 'A rejected original stream failed to close.');
    }
    throw cause;
  }

  #ownLease(lease: LiveTvTunerLease, group: TunerGroup, signal: AbortSignal): LiveTvTunerConsumer {
    if (group.readLifetime.signal.aborted) group.readLifetime = new AbortController();
    const state: LiveLeaseState = { closed: false }; group.leases.add(state);
    const aborted = () => { void close().catch(() => {}); };
    let closing: Promise<void> | undefined;
    const close: TunerClose = () => {
      if (closing) return closing;
      state.closed = true; signal.removeEventListener('abort', aborted);
      // A byte reader is a hold on this input, not another public consumer.
      // Revoke those holds immediately when the last public consumer closes,
      // even when a pending provider retain is ahead of registry cleanup.
      if ([...group.leases].every(consumer => consumer.closed)) group.readLifetime.abort();
      // Start releasing bytes immediately, while serializing registry changes
      // with subsequent opens like the native media-source manager's locker.
      const released = Promise.resolve().then(() => lease.close()); void released.catch(() => {});
      return closing = this.#track(this.#streamOperation(async () => {
        group.leases.delete(state);
        if (!group.leases.size) {
          const index = this.#streams.indexOf(group); if (index >= 0) this.#streams.splice(index, 1);
        }
        const readers = !group.leases.size ? [...group.readers].map(reader => reader.close!()) : [];
        const results = await Promise.allSettled([released, ...readers]);
        const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
        if (failures.length) throw new AggregateError(failures, 'Original stream ownership failed to drain.');
      }).catch(cause => { this.#closeFailures.push(cause); throw cause; }));
    };
    state.close = close;
    let iterator: TunerLeaseIterator | undefined, clonedSource: LiveTvCandidate['mediaSource'];
    try {
      iterator = lease.stream?.[Symbol.asyncIterator]();
      clonedSource = structuredClone(lease.mediaSource);
    } catch (error) {
      void close().catch(() => {});
      throw error;
    }
    const available = () => { if (state.closed || this.#lifetime.signal.aborted) throw libraryError(503, 'The original stream consumer is closed.'); signal.throwIfAborted(); };
    const activeIterator = iterator;
    const stream = activeIterator && { [Symbol.asyncIterator]() { return this; }, next: (...args: [] | [unknown]) => this.#track(Promise.resolve().then(() => {
      available(); return activeIterator.next(...args);
    }).then(async value => { available(); if (value.done) await close(); return value; }).catch(async cause => { await close(); throw cause; })),
    return: (value?: unknown) => close().then(() => ({ done: true as const, value })) };
    signal.addEventListener('abort', aborted, { once: true });
    const consumer: LiveTvTunerConsumer = Object.freeze({ mode: lease.mode, ...(lease.profile === undefined ? {} : { profile: lease.profile }),
      tunerHostId: group.tunerHostId,
      originalStreamId: group.originalStreamId, mediaSource: clonedSource, ...(stream ? { stream } : {}),
      ...(group.sharing ? { sharing: group.sharing } : {}), forkRead: (options?: TunerRequest) => this.#forkRead(group, options), close });
    this.#owned.set(consumer, { group, state }); return consumer;
  }

  async #retain(group: TunerGroup, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.#hasActiveLease(group) || group.input?.enabled !== true) throw libraryError(503, 'The original stream input is unavailable.');
    const lease = await group.input.retain({ signal });
    if (signal.aborted || this.#lifetime.signal.aborted || !this.#hasActiveLease(group)) {
      return this.#rejectLease(lease, signal.reason ?? libraryError(503, 'The original stream input is unavailable.'));
    }
    if (lease.mediaSource.Id !== group.source.Id || lease.tunerHostId !== group.tunerHostId) {
      return this.#rejectLease(lease, new TypeError('A retained original stream changed its source or tuner host.'));
    }
    return this.#ownLease(lease, group, signal);
  }

  #forkRead(group: TunerGroup, { signal }: TunerRequest = {}) {
    return this.#run(signal, request => {
      const combined = AbortSignal.any([request, group.readLifetime.signal]);
      return (async () => {
        combined.throwIfAborted();
        if (![...group.leases].some(lease => !lease.closed) || group.input?.enabled !== true) {
          throw libraryError(503, 'The original stream input is unavailable.');
        }
        const lease = await group.input.retain({ signal: combined });
        if (combined.aborted) return this.#rejectLease(lease, combined.reason);
        if (lease.mediaSource.Id !== group.source.Id || lease.tunerHostId !== group.tunerHostId) {
          return this.#rejectLease(lease, new TypeError('An original stream reader changed its source or tuner host.'));
        }
        const state: LiveReaderState = { close: null };
        let closing: Promise<void> | undefined;
        const aborted = () => { void close().catch(() => {}); };
        const close = () => closing ??= this.#track(Promise.resolve().then(async () => {
          combined.removeEventListener('abort', aborted);
          try { await lease.close(); } finally { group.readers.delete(state); }
        }).catch(error => { this.#closeFailures.push(error); throw error; }));
        state.close = close; group.readers.add(state);
        try {
          const iterator = lease.stream?.[Symbol.asyncIterator]();
          const clonedSource = structuredClone(lease.mediaSource);
          const stream = iterator && { [Symbol.asyncIterator]() { return this; },
            next: (...args: [] | [unknown]) => this.#track(Promise.resolve().then(() => {
              combined.throwIfAborted(); if (closing) throw libraryError(503, 'The original stream reader is closed.');
              return iterator.next(...args);
            }).then(async value => { if (value.done) await close(); return value; }).catch(async error => { await close(); throw error; })),
            return: (value?: unknown) => close().then(() => ({ done: true as const, value })),
          };
          combined.addEventListener('abort', aborted, { once: true });
          if (combined.aborted) { await close(); combined.throwIfAborted(); }
          return Object.freeze({ mode: lease.mode, ...(lease.profile === undefined ? {} : { profile: lease.profile }),
            tunerHostId: group.tunerHostId, mediaSource: clonedSource,
            ...(stream ? { stream } : {}), close });
        } catch (error) {
          await close().catch(() => {});
          throw error;
        }
      })();
    });
  }

  getChannelStream(channelId: string, originalStreamId: Text, { source, currentLiveStreams, signal }: TunerOpenOptions = {}) {
    const visible = currentLiveStreams?.slice();
    return this.#run(signal, combined => this.#streamOperation(async () => {
      combined.throwIfAborted();
      if (this.isDisabled && await this.isDisabled(channelId, combined)) throw libraryError(404, 'The channel is disabled.');
      const tuners = this.#tuners();
      const selection = source && typeof source === 'object' ? this.#selections.get(source) : undefined;
      const issuer = selection && tuners.find(tuner => tuner === selection.issuer);
      if (selection && !issuer) throw libraryError(503, 'The selected tuner is unavailable.');
      const selected = validateNativeLiveTvSource(source, { deviceProfiles: issuer?.deviceProfiles });
      if (selection && (selection.channelId !== channelId || selected.mode !== selection.mode || selected.mediaSource.Id !== selection.id)) {
        throw libraryError(400, 'The selected tuner source changed.');
      }
      const groups = this.#visibleGroups(visible);
      const existing = originalStreamId == null || originalStreamId === '' ? null
        : groups.find(group => group.originalStreamId != null && ordinalIgnoreCaseEquals(group.originalStreamId, originalStreamId));
      // Only the first matching original identity is considered for reuse.
      if (existing?.input?.enabled === true && existing.issuer === issuer) return this.#retain(existing, combined);
      const occupiedTunerHostIds = this.#streams.map(group => group.tunerHostId);
      for (const tuner of issuer ? [issuer] : tuners) {
        let lease: LiveTvTunerLease;
        try { lease = await tuner.getChannelStream(channelId, originalStreamId, this.#snapshots(groups), { source, signal: combined, occupiedTunerHostIds }); }
        catch (cause) {
          combined.throwIfAborted();
          const code = failureProperty(cause, 'code');
          if (code === 'ENOENT' || code === 'ABORT_ERR' || failureProperty(cause, 'name') === 'AbortError') continue;
          throw cause;
        }
        if (combined.aborted || this.#lifetime.signal.aborted) return this.#rejectLease(lease, combined.reason ?? libraryError(503, 'Live TV tuners are closing.'));
        try {
          const group: TunerGroup = { originalStreamId, issuer, tunerHostId: lease.tunerHostId, input: lease.sharing, source: structuredClone(lease.mediaSource),
            leases: new Set(), readers: new Set(), readLifetime: new AbortController() };
          const consumer = this;
          if (group.input) group.sharing = Object.freeze({ get enabled() { return !consumer.#lifetime.signal.aborted && consumer.#hasActiveLease(group) && group.input!.enabled; },
            retain: (options?: TunerRequest) => this.#run(options?.signal, request => this.#streamOperation(() => this.#retain(group, request))) });
          const owned = this.#ownLease(lease, group, combined);
          this.#streams.push(group);
          return owned;
        } catch (error) { return this.#rejectLease(lease, error); }
      }
      throw libraryError(404, 'Tuner not found.');
    }));
  }

  close() {
    this.#lifetime.abort();
    return this.#closing ??= (async () => {
      while (this.#work.size) await Promise.allSettled([...this.#work]);
      if (this.#closeFailures.length) throw new AggregateError(this.#closeFailures, 'Original stream consumers failed to close.');
    })();
  }
}
