import { md5Guid } from '../core/identity.js';
import { idKey, libraryError } from './records.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { projectLiveStream } from './media-streams.js';
import { failureProperty } from '../core/operation-failure.js';
import type { LiveReadHandle } from '../playback/live-stream-bridge.js';
import type { LiveStreamValues } from '../playback/live-stream-info.js';
import type { LiveProbeSource } from '../playback/live-stream-probe.js';
import type { StorageBytes } from '../storage/contracts.js';
import type { DtoMediaSource } from './dto-contracts.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';

export interface LiveTvMediaSource extends LiveProbeSource {
  Type?: string | null;
  BufferMs?: number | null;
  FallbackMaxStreamingBitrate?: number | null;
  OpenToken?: string | null;
  LiveStreamId?: string | null;
  RequiresOpening?: boolean;
  RequiresClosing?: boolean;
  RequiresLooping?: boolean;
  SupportsDirectStream?: boolean;
  SupportsTranscoding?: boolean;
  TranscodingSubProtocol?: string | null;
  TranscodingUrl?: string | null;
  TranscodingContainer?: string | null;
}
export type LiveTvDiscoveredSource = LiveTvMediaSource | DtoMediaSource;

export interface LiveTvCandidate {
  mode: 'native' | 'device';
  profile?: string;
  mediaSource: LiveTvMediaSource & { Id: string; Path: string; MediaStreams: LiveStreamValues[] };
}

export interface LiveTvConsumer extends LiveTvCandidate {
  tunerHostId?: string | null;
  stream?: StorageBytes;
  sharing?: object;
  forkRead(options: { signal: AbortSignal }): PromiseLike<LiveReadHandle>;
  close(): void | PromiseLike<void>;
}

export interface LiveTvChannelItem {
  Id: string;
  Type: string;
  SourceType?: string | number | null;
  Path?: string | null;
  ServiceName?: string | null;
  ExternalId?: string | null;
  ChannelType?: string | null;
}

export interface LiveTvTunerSources {
  name: string;
  getChannelStreamMediaSources(channelId: string | null | undefined, options: { signal?: AbortSignal }): PromiseLike<readonly LiveTvCandidate[]>;
}

interface LiveTvMediaSourcesOptions {
  tuners: LiveTvTunerSources;
  library: { itemCreation: { getItemById(id: string): PromiseLike<NativeItemEntity | null | undefined> };
    getLiveMediaSources(item: NativeItemEntity | null | undefined): PromiseLike<LiveTvDiscoveredSource[]> };
  getLocalApiUrl(): string;
  onError?(error: unknown): unknown;
}

const prefix = md5Guid('Jellyfin.LiveTv.LiveTvMediaSourceProvider') + '_';
const stream = (Type: 'Audio' | 'Video', IsInterlaced = false) => ({ Type, Index: -1, IsInterlaced, IsDefault: false,
  IsForced: false, IsHearingImpaired: false, IsOriginal: false, IsExternal: false, SupportsExternalStream: false });

export function inferLiveTvBitrate(source: Pick<LiveTvDiscoveredSource, 'Bitrate' | 'MediaStreams'>) {
  if (source.Bitrate != null || source.MediaStreams == null) return;
  const bitrate = source.MediaStreams.reduce((sum, value) => {
    if (!value) throw new TypeError('Live TV media information requires initialized stream values.');
    return value.IsExternal ? sum : (sum + (value.BitRate ?? 0)) | 0;
  }, 0);
  if (bitrate > 0) source.Bitrate = bitrate;
}

export function normalizeLiveTvMediaSource<Source extends LiveTvMediaSource & { MediaStreams: LiveStreamValues[] }>(source: Source, isVideo: boolean) {
  source.IsInfiniteStream = true;
  source.TranscodingSubProtocol ??= 'http';
  if (!source.MediaStreams.length) source.MediaStreams = isVideo ? [stream('Video', true), stream('Audio')] : [stream('Audio')];
  const streams: LiveStreamValues[] = source.MediaStreams;
  for (const stream of streams) for (const name of ['BitRate', 'Channels', 'AverageFrameRate', 'RealFrameRate', 'Width', 'Height', 'SampleRate', 'Level'] as const) {
    const value = stream[name];
    if (value != null && value <= 0) stream[name] = null;
  }
  if (new Set(streams.map(stream => stream.Index)).size !== streams.length) {
    for (const stream of streams) stream.Index = -1;
  }
  source.MediaStreams = streams.map(projectLiveStream);
  inferLiveTvBitrate(source);
  return source;
}

/** Read-only LiveTvMediaSourceProvider, before the independent open operation. */
export class LiveTvMediaSources {
  #closed = false;
  #closing: Promise<void> | undefined;
  #work = new Set<Promise<LiveTvDiscoveredSource[]>>();

  declare readonly tuners: LiveTvMediaSourcesOptions['tuners'];
  declare readonly library: LiveTvMediaSourcesOptions['library'];
  declare readonly getLocalApiUrl: LiveTvMediaSourcesOptions['getLocalApiUrl'];
  declare readonly onError: NonNullable<LiveTvMediaSourcesOptions['onError']>;

  constructor(options: LiveTvMediaSourcesOptions) {
    const { tuners, library, getLocalApiUrl, onError = () => {} } = options ?? {};
    if (typeof tuners?.getChannelStreamMediaSources !== 'function' || typeof library?.getLiveMediaSources !== 'function'
      || typeof library?.itemCreation?.getItemById !== 'function' || typeof getLocalApiUrl !== 'function' || typeof onError !== 'function') {
      throw new TypeError('Live TV media sources require the default tuner service, typed library and local API address.');
    }
    Object.assign(this, { tuners, library, getLocalApiUrl, onError });
  }

  getMediaSources(item: LiveTvChannelItem, { signal }: { signal?: AbortSignal } = {}) {
    if (this.#closed) return Promise.reject(libraryError(503, 'Live TV media source discovery has closed.'));
    const pending = Promise.resolve().then(async () => {
      if (item.Type !== 'LiveTvChannel' || item.SourceType !== 'LiveTV' || item.Path) return [];
      try {
        let sources: LiveTvDiscoveredSource[], forceOpening = false;
        try {
          if (!ordinalIgnoreCaseEquals(item.ServiceName, this.tuners.name)) throw libraryError(500, 'Sequence contains no matching element.');
          sources = (await this.tuners.getChannelStreamMediaSources(item.ExternalId, { signal })).map(source =>
            normalizeLiveTvMediaSource(structuredClone(source.mediaSource), item.ChannelType === 'TV'));
          if (!sources.length) throw Object.assign(new Error('The method or operation is not implemented.'), { code: 'not-implemented' });
        } catch (error) {
          if (failureProperty(error, 'code') === 'channel-disabled') return [];
          if (failureProperty(error, 'code') !== 'not-implemented') throw error;
          const live = await this.library.itemCreation.getItemById(item.Id);
          sources = await this.library.getLiveMediaSources(live); forceOpening = true;
        }
        for (const source of sources) {
          source.Type = 'Default'; source.BufferMs ??= 1500;
          if (forceOpening) source.RequiresOpening = true;
          if (source.RequiresOpening) source.OpenToken = item.Type + '_' + idKey(item.Id) + '_' + (source.Id ?? '');
          if (!source.Path && source.Protocol === 'Http') source.Path = this.getLocalApiUrl();
          if (source.OpenToken && !source.OpenToken.toLowerCase().startsWith(prefix)) source.OpenToken = prefix + source.OpenToken;
          if (source.LiveStreamId && !source.LiveStreamId.toLowerCase().startsWith(prefix)) source.LiveStreamId = prefix + source.LiveStreamId;
          inferLiveTvBitrate(source);
        }
        return sources;
      } catch (error) {
        try { void Promise.resolve(this.onError(error)).catch(() => {}); } catch { /* Dynamic provider diagnostics do not change the empty fallback. */ }
        return [];
      }
    });
    this.#work.add(pending);
    const finished = () => this.#work.delete(pending); pending.then(finished, finished);
    return pending;
  }

  close() {
    this.#closed = true;
    return this.#closing ??= (async () => { while (this.#work.size) await Promise.allSettled([...this.#work]); })();
  }
}
