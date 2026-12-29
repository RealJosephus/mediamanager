import path from 'node:path';
import * as fileSystem from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { md5Guid } from '../core/identity.js';
import { stringifyNativeJson } from '../core/json.js';
import { nativeCacheWriteBytes } from '../core/native-cache-write.js';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { normalizeProbe } from '../storage/probe-normalizer.js';
import { localizeMediaStream } from '../library/media-streams.js';
import { probeLiveRaw } from '../storage/ffprobe.js';
import { LiveStreamReadBridge } from './live-stream-bridge.js';
import { liveMediaInfoDefaults, liveMediaStream, readLiveMediaInfoCache } from './live-stream-info.js';
import type { ProbeExecutionOptions, ProbeResult } from '../storage/ffprobe.js';
import type { MediaEncoder } from './media-encoder.js';
import type { OpenLiveRead } from './live-stream-bridge.js';
import type { LiveMediaInfo, LiveStreamValues } from './live-stream-info.js';

export interface LiveProbeSource extends LiveMediaInfo {
  Id?: string | null;
  Path?: string | null;
  Protocol?: string | null;
  IsInfiniteStream?: boolean;
  SupportsProbing?: boolean;
  AnalyzeDurationMs?: number | null;
  DefaultSubtitleStreamIndex?: number | null;
  DefaultAudioStreamIndex?: number | null;
  RequiredHttpHeaders?: Readonly<Record<string, string>> | null;
}

interface LiveProbeOptions {
  tunerHostId?: string | null;
  cacheKey?: string | null;
  openRead?: OpenLiveRead;
  signal?: AbortSignal;
  addProbeDelay?: boolean;
  refreshTracks?: boolean;
}

interface LiveProbeDependencies {
  tunerHttpOrigins?(hostId?: string | null): Promise<string[]>;
  cachePath: string;
  mediaEncoder: Pick<MediaEncoder, 'probePath' | 'environment' | 'probeThreads'>;
  probeOptions?: ProbeExecutionOptions;
  probe?(url: string | null | undefined, options: ProbeExecutionOptions): PromiseLike<Pick<ProbeResult, 'raw'>>;
  probeFile?(source: LiveProbeSource, options: ProbeExecutionOptions): PromiseLike<LiveMediaInfo | null>;
  onError?(error: unknown): unknown;
  fileSystem?: Pick<typeof fileSystem, 'mkdir' | 'readFile' | 'open' | 'rename' | 'unlink'>;
}

const nullReference = () => new TypeError('Live media information requires initialized stream values.');
const requiredStreams = (streams: LiveMediaInfo['MediaStreams']) => {
  if (streams == null) throw new TypeError('Live media streams are required.');
  return streams;
};
const initializedStream = (stream: LiveStreamValues | null) => { if (stream == null) throw nullReference(); return stream; };
const streamType = (stream: LiveStreamValues | null) => initializedStream(stream).Type;

function estimateVideoBitrate(source: LiveProbeSource, clearAvc: boolean) {
  const video = requiredStreams(source.MediaStreams).find(stream => streamType(stream) === 'Video');
  if (video) {
    if (video.BitRate == null) {
      const width = video.Width ?? 1920;
      if (width >= 3000) video.BitRate = 30000000;
      else if (width >= 1900) video.BitRate = 20000000;
      else if (width >= 1200) video.BitRate = 8000000;
      else if (width >= 700) video.BitRate = 2000000;
    }
    if (clearAvc) video.IsAVC = null;
  }
}

function inferBitrate(source: LiveProbeSource, force: boolean) {
  if (!force && source.Bitrate != null) return;
  let bitrate = 0;
  for (const stream of requiredStreams(source.MediaStreams)) { if (stream == null) throw nullReference(); if (!stream.IsExternal) bitrate = (bitrate + (stream.BitRate ?? 0)) | 0; }
  if (bitrate > 0) source.Bitrate = bitrate;
}

/** MediaSourceManager.AddMediaInfo, also used after an actual failed probe. */
export function addLiveMediaInfo<Source extends LiveProbeSource>(source: Source) {
  source.DefaultSubtitleStreamIndex = null;
  if (source.IsInfiniteStream) source.RunTimeTicks = null;
  const streams = requiredStreams(source.MediaStreams);
  const audio = streams.find(stream => streamType(stream) === 'Audio');
  source.DefaultAudioStreamIndex = !audio || audio.Index === -1 ? null : audio.Index;
  estimateVideoBitrate(source, false); inferBitrate(source, false);
  source.MediaStreams = streams.map(stream => liveMediaStream(initializedStream(stream))); return source;
}

/** The cache stores MediaInfo before LiveStreamHelper mutates its AV tracks. */
export function applyLiveProbeInfo<Source extends LiveProbeSource>(source: Source, information: LiveMediaInfo | null | undefined,
  { cacheKey }: Pick<LiveProbeOptions, 'cacheKey'> = {}) {
  const originalRuntime = source.RunTimeTicks;
  if (information == null) throw nullReference();
  let streams = information.MediaStreams;
  if (cacheKey) {
    const available = requiredStreams(streams);
    const video = available.find((stream): stream is LiveStreamValues => streamType(stream) === 'Video');
    const audio = available.find((stream): stream is LiveStreamValues => streamType(stream) === 'Audio');
    const selected = [video, audio].filter(stream => stream !== undefined);
    for (const stream of selected) { stream.Index = -1; stream.Language = null; }
    streams = selected;
  }
  Object.assign(source, { Bitrate: information.Bitrate ?? null, Container: information.Container ?? null, Formats: information.Formats ?? null,
    RunTimeTicks: information.RunTimeTicks ?? null, Size: information.Size ?? null, Timestamp: information.Timestamp ?? null,
    Video3DFormat: information.Video3DFormat ?? null, VideoType: information.VideoType ?? null });
  source.MediaStreams = streams; source.DefaultSubtitleStreamIndex = null;
  if (originalRuntime == null) source.RunTimeTicks = null;
  const initialized = requiredStreams(streams);
  const audio = initialized.find(stream => streamType(stream) === 'Audio');
  source.DefaultAudioStreamIndex = !audio || audio.Index === -1 ? null : audio.Index;
  estimateVideoBitrate(source, true); source.AnalyzeDurationMs = 3000; inferBitrate(source, true);
  source.MediaStreams = initialized.map(stream => liveMediaStream(initializedStream(stream))); return source;
}

export class LiveStreamProbe {
  #bridge: LiveStreamReadBridge;
  #lifetime = new AbortController();
  #work = new Set<Promise<LiveProbeSource>>();
  #closing: Promise<void> | undefined;

  declare readonly mediaEncoder: LiveProbeDependencies['mediaEncoder'];
  declare readonly inputProbeOptions: ProbeExecutionOptions;
  declare readonly probe: NonNullable<LiveProbeDependencies['probe']>;
  declare readonly probeFile?: LiveProbeDependencies['probeFile'];
  declare readonly onError: NonNullable<LiveProbeDependencies['onError']>;
  declare readonly files: NonNullable<LiveProbeDependencies['fileSystem']>;
  declare readonly pathOptions: LiveProbeDependencies;

  constructor(options: LiveProbeDependencies) {
    const { cachePath, mediaEncoder, probeOptions = {}, probe = probeLiveRaw, probeFile, onError = () => {}, fileSystem: files = fileSystem } = options ?? {};
    if (!path.isAbsolute(cachePath ?? '')) throw new TypeError('Live probing requires the owned cache path.');
    if (!mediaEncoder) throw new TypeError('Live probing requires its startup media encoder.');
    Object.assign(this, { mediaEncoder, inputProbeOptions: probeOptions, probe, probeFile, onError, files, pathOptions: options }); this.#bridge = new LiveStreamReadBridge();
  }
  get cachePath() { return this.pathOptions.cachePath; }
  get probeOptions() { return { ...this.inputProbeOptions, executable: this.mediaEncoder.probePath, environment: this.mediaEncoder.environment, threads: this.mediaEncoder.probeThreads }; }

  addMediaInfo<Source extends LiveProbeSource>(source: Source, { cacheKey, openRead, signal, tunerHostId,
    addProbeDelay = true, refreshTracks = false }: LiveProbeOptions = {}) {
    if (this.#lifetime.signal.aborted) return Promise.reject(new Error('Live probing is closed.'));
    const combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
    const pending = this.#add(source, { cacheKey: refreshTracks ? null : cacheKey, openRead, signal: combined, tunerHostId,
      addProbeDelay: !refreshTracks && addProbeDelay, refreshTracks });
    this.#work.add(pending); const finished = () => this.#work.delete(pending); pending.then(finished, finished); return pending;
  }

  async #add<Source extends LiveProbeSource>(source: Source, { cacheKey, openRead, signal, tunerHostId, addProbeDelay, refreshTracks }: LiveProbeOptions & { signal: AbortSignal }) {
    signal.throwIfAborted();
    if (refreshTracks && !openRead) throw new TypeError('A live track refresh requires a retained reader.');
    if (!refreshTracks && (requiredStreams(source.MediaStreams).some(stream => {
      if (stream == null) throw nullReference();
      return stream.Index !== -1;
    }) || source.SupportsProbing === false)) return addLiveMediaInfo(source);
    const filename = cacheKey ? path.join(this.cachePath, 'mediainfo', md5Guid(cacheKey) + '.json') : null;
    let information: LiveMediaInfo | null | undefined;
    if (filename) try { information = readLiveMediaInfoCache(await this.files.readFile(filename, { signal })); }
    catch (error) {
      signal.throwIfAborted();
      const code = failureProperty(error, 'code');
      if (code !== 'ENOENT' && code !== 'ENOTDIR') this.#report(error);
    }
    if (information == null) {
      if (addProbeDelay) await delay(Math.max(3000, source.AnalyzeDurationMs ?? 0), undefined, { signal });
      source.AnalyzeDurationMs = 3000;
      let lease: Awaited<ReturnType<LiveStreamReadBridge['lease']>> | undefined;
      try {
        const options = { ...this.probeOptions, signal, analyzeDurationMs: 3000, extractChapters: false, requiredHttpHeaders: source.RequiredHttpHeaders };
        if (openRead) {
          lease = await this.#bridge.lease(openRead, { signal });
          information = this.#normalize((await this.probe(lease.url, options)).raw, source);
        } else if (source.Protocol === 'File') {
          if (!this.probeFile) throw new TypeError('A file tuner source requires mapped probe access.');
          information = await this.probeFile(source, options);
        } else if (source.Protocol === 'Http' && source.Path) {
          const allowedPrivateOrigins = (await this.pathOptions.tunerHttpOrigins?.(tunerHostId)) ?? [];
          lease = await this.#bridge.leaseRemoteHttp(source.Path, { signal, allowedPrivateOrigins, headers: source.RequiredHttpHeaders ?? undefined });
          information = this.#normalize((await this.probe(lease.url, { ...options, requiredHttpHeaders: undefined })).raw, source);
        } else information = this.#normalize((await this.probe(source.Path, options)).raw, source);
      } finally { await lease?.release(); }
      // MediaInfo inherits the complete MediaSourceInfo constructor. Keep those
      // values in the actual JSON cache, before reducing it to the first AV pair.
      if (information !== null) {
        const { AudioTags: _audioTags, ...normalized } = information;
        information = { ...liveMediaInfoDefaults(), ...normalized,
          MediaStreams: normalized.MediaStreams == null ? normalized.MediaStreams : normalized.MediaStreams.map(stream => stream && liveMediaStream(stream)) };
      }
      if (filename) await this.#replaceCache(filename, information, signal);
    }
    signal.throwIfAborted();
    if (refreshTracks) {
      if (information == null) throw nullReference();
      source.MediaStreams = requiredStreams(information.MediaStreams);
      source.Container = information.Container;
      source.Bitrate = information.Bitrate;
      return source;
    }
    return applyLiveProbeInfo(source, information, { cacheKey });
  }
  async #replaceCache(filename: string, information: LiveMediaInfo | null, signal: AbortSignal) {
    const directory = path.dirname(filename);
    const temporary = path.join(directory, '.mediainfo-' + randomUUID() + '.tmp');
    const serialized = stringifyNativeJson(information);
    if (serialized === undefined) throw new TypeError('The live probe cache could not be serialized.');
    await this.files.mkdir(directory, { recursive: true });
    const previous = await this.files.readFile(filename, { signal }).catch(error => {
      if (failureProperty(error, 'code') !== 'ENOENT') throw error;
      return undefined;
    });
    const bytes = nativeCacheWriteBytes(serialized, previous);
    signal.throwIfAborted();
    let created = false;
    await withCleanup(async () => {
      const file = await this.files.open(temporary, 'wx');
      created = true;
      await withCleanup(async () => {
        for (let offset = 0; offset < bytes.length;) {
          const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, offset);
          if (!bytesWritten) throw new Error('Writing the live probe cache made no progress.');
          offset += bytesWritten;
        }
      }, [() => file.close()], 'Live probe cache file failed to close.');
      await this.files.rename(temporary, filename);
      created = false;
    }, [async () => { if (created) await this.files.unlink(temporary); }], 'Live probe cache publication failed.');
  }
  #normalize(raw: ProbeResult['raw'], source: LiveProbeSource) {
    const information = normalizeProbe(raw, { path: source.Path, protocol: source.Protocol, videoType: source.VideoType ?? null, isAudio: false });
    for (const stream of information.MediaStreams) localizeMediaStream(stream, { culture: 'en-US' });
    return information;
  }
  #report(error: unknown) { try { void Promise.resolve(this.onError(error)).catch(() => {}); } catch { /* Probe diagnostics preserve native fallback. */ } }
  close() {
    this.#lifetime.abort();
    return this.#closing ??= (async () => { try { await this.#bridge.close(); } finally { while (this.#work.size) await Promise.allSettled([...this.#work]); } })();
  }
}
