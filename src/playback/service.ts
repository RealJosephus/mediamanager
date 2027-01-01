import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EOL } from 'node:os';
import { mediaTokenParameter } from '../core/authorization.js';
import { acceptsVobSubPairs, negotiateSource, originalContainers, universalAudioHlsRemux } from './profile.js';
import { decodeSubtitle, convertSubtitle } from './subtitles.js';
import { embyLyricEvents } from '../lyrics/emby-events.js';
import type { ParsedLyrics } from '../lyrics/parser.js';
import { stringifyNativeJson } from '../core/json.js';
import { normalizeSamiDocument, normalizeSubtitleBytes } from './subtitle-charset.js';
import { isExternalSubtitleFallback, isPgsFormat, isSamiSidecar, isVobSubFormat, resolveVobSubIndex, subtitleInputFormat, vobSubSidecar } from './subtitle-source.js';
import { identityPathStyle } from '../storage/uri.js';
import { HttpResult, httpError, notFound } from '../http/binding.js';
import { vfsStreamResult, BinaryResult, contentDisposition } from '../http/binary-result.js';
import { remoteStaticRequestHeaders, remoteStaticStreamResult } from './remote-static.js';
import { negotiateStreamDelivery, originalMediaDownload, type StreamDeliverySelection } from './stream-delivery.js';
import type { MatroskaProxy, ProxyCredentials } from './stream-proxy.js';
import { MatroskaRelay } from './matroska-relay.js';
import { StorageError, checkAbort } from '../storage/errors.js';
import { defaultVttTimestampMapMpegts, masterPlaylist, mainPlaylist, storedKeyframeData, subtitlePlaylist } from './hls.js';
import { probeKeyframes } from '../media-execution/keyframes.js';
import { audioCodecList } from '../media-execution/audio.js';
import { applySubtitleIndexDefaults, hasStreamType, isHlsManifest, liveHttpHlsUrl, mediaStreams, requireSourceValue } from '../media-execution/input.js';
import { MatroskaKeyframeService } from './matroska-keyframes.js';
import { readTrickplayResolutions } from './trickplay.js';
import { guid, idKey, nonemptyId, VIDEO_TYPES } from '../library/records.js';
import { canDownloadItem } from '../library/download-permission.js';
import { substitutePath } from '../library/path-substitution.js';
import { selectDefaultTracks, sourceRecordId, type SourceProjection } from '../library/media-streams.js';
import { getMimeType } from '../http/mime-types.js';
import { failureProperty, operationFailure } from '../core/operation-failure.js';
import type { IncomingMessage } from 'node:http';
import type { ActivityLogManager } from '../activity/manager.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { RouteAuthentication } from '../http/route-contracts.js';
import { recordingReader, type LiveTvDiscoveredSource, type LiveTvMediaSources } from '../library/live-tv-media-sources.js';
import type { PlaybackStream } from '../media-execution/streaming.js';
import type { SessionService } from '../sessions/service.js';
import type { UserDataItem, UserDataState } from '../sessions/user-data-contracts.js';
import type { StorageReadHandle } from '../storage/contracts.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { ProbeReadBridge } from '../storage/probe-bridge.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { ExactInteger } from '../storage/range.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { ExtractionService } from './extraction.js';
import type { HlsOptions, HlsService } from './hls.js';
import type { OpenLiveRead } from './live-stream-bridge.js';
import type { LiveStreamsService } from './live-streams.js';
import type { MediaEncoder } from './media-encoder.js';
import type { DeviceProfile, NegotiationSource } from './profile.js';
import type { RemuxOptions, RemuxService } from './remux.js';

type PlaybackUser = UserSnapshot | null | undefined;
const liveViewer = (user: PlaybackUser) => user ? { userId: user.Id, isAdmin: user.Policy.IsAdministrator } : undefined;
type PlaybackAuth = RouteAuthentication;
type ActivityAuth = Parameters<ActivityLogManager['downloading']>[2];
type ItemId = string | undefined;

interface PlaybackItem extends UserDataItem {
  Type: string;
  MediaType?: string | null;
  Path?: string | null;
  Name?: string | null;
}

type PlaybackSourcePayload = LiveTvDiscoveredSource & NegotiationSource;

type PlaybackStorage = Pick<VirtualFileSystem, 'resolve' | 'openRead' | 'openResponse' | 'stat' | 'capabilities' | 'openReadSnapshot'>
  & Partial<Pick<VirtualFileSystem, 'resolveStreamDelivery' | 'list'>>;
type PlaybackLibrary = {
  store: Pick<PostgresStore<PostgresDatabase>, 'run' | 'transaction'>;
  getItemRecord(id: ItemId, options?: PlaybackAccess): PromiseLike<PlaybackItem>;
  getPlaybackItemSources?(id: ItemId, options: PlaybackAccess & { projection?: SourceProjection }): PromiseLike<{
    item: PlaybackItem; sources?: PlaybackSourcePayload[];
  }>;
  getPlaybackContext(id: ItemId, options: PlaybackAccess): PromiseLike<{
    item: PlaybackItem; data?: UserDataState; originalLanguage: string | null;
  }>;
  getMediaSources(id: ItemId, options: PlaybackAccess & { dynamicSources?: readonly LiveTvDiscoveredSource[] }): PromiseLike<PlaybackSourcePayload[]>;
};
type PlaybackProbe = {
  bridge: Pick<ProbeReadBridge, 'lease'>;
  mediaEncoder: Pick<MediaEncoder, 'probePath' | 'environment'>;
  refresh(id: string, options: { force: boolean; signal?: AbortSignal; enableRemoteContentProbe: boolean; metadataRefreshMode: 'FullRefresh' }): unknown;
};
type PlaybackMetadata = { refresh(id: string, options: { MetadataRefreshMode: string; ImageRefreshMode: string; IsAutomated: boolean; EnableRemoteContentProbe: boolean; signal?: AbortSignal }): unknown };
type PlaybackConfiguration = { RemoteClientBitrateLimit?: number | null; PathSubstitutions?: readonly ({ From?: string | null; To?: string | null } | null)[] | null };
type PlaybackEncoding = { EnableSubtitleExtraction?: boolean };

interface PlaybackDependencies<Library extends PlaybackLibrary = PlaybackLibrary, Storage extends PlaybackStorage = PlaybackStorage> {
  library: Library;
  vfs?: Storage;
  identityMap?: Pick<IdentityAccessMap, 'resolve'>;
  sidecarIdentityMap?: Pick<IdentityAccessMap, 'resolve'>;
  sessions: Pick<SessionService, 'getDeviceCapabilities'>;
  activities: Pick<ActivityLogManager, 'downloading'>;
  configuration?: PlaybackConfiguration;
  getEncodingOptions(): PlaybackEncoding;
  getNetworkConfiguration?(): { BaseUrl?: string | null };
  getSmartApiUrl?(request: IncomingMessage): string;
  serverVersion?: string;
  getStreamProxy?: () => ProxyCredentials | undefined;
  getMatroskaProxy?: () => MatroskaProxy;
  getMatroskaRelayBase?: (host: string) => Promise<string | null>;
  isLocalNetwork?(address: string | null | undefined): boolean;
  probe?: PlaybackProbe;
  extraction?: Pick<ExtractionService, 'supportsSubtitle' | 'subtitle' | 'attachment'>;
  remux?: Pick<RemuxService, 'supports' | 'stream' | 'mediaEncoder' | 'jobs'>;
  hls?: Pick<HlsService, 'supports' | 'initialize' | 'plan' | 'mediaTools' | 'getEncodingOptions' | 'mediaEncoder' | 'eventPlaylist' | 'eventArtifact' | 'segment' | 'onError' | 'stop'>
    & Partial<Pick<HlsService, 'hasEventPlaylist'>>;
  keyframes?: Pick<MatroskaKeyframeService, 'get'>;
  getLiveTvMediaSources?(): Pick<LiveTvMediaSources, 'getMediaSources' | 'getRecording'> | null | undefined;
  getLiveStreams?(): (Pick<LiveStreamsService, 'getLiveStream' | 'getLiveStreamMediaInfo' | 'hasByteReader' | 'openRead' | 'open' | 'closeLiveStream' | 'streamFile'>
    & Partial<Pick<LiveStreamsService, 'getTunerHostId'>>) | null | undefined;
}

export interface PlaybackAccess { user?: PlaybackUser; signal?: AbortSignal }
export interface PlaybackSessionOptions extends PlaybackAccess {
  auth: PlaybackAuth;
  embyClient?: boolean;
  remoteEndPoint?: string | null;
  request?: IncomingMessage;
  onDisconnect?(release: () => Promise<void>): void;
}
export interface PlaybackInfoOptions extends PlaybackSessionOptions, RemuxOptions {
  posted?: boolean;
  EnableDirectPlay?: boolean;
  EnableDirectStream?: boolean;
  EnableTranscoding?: boolean;
  DeviceProfile?: DeviceProfile | null;
  MediaSourceId?: string | null;
  MaxStreamingBitrate?: number | null;
  AutoOpenLiveStream?: boolean;
}
export interface OpenPlaybackStream extends Omit<PlaybackInfoOptions, keyof PlaybackSessionOptions | 'posted'> {
  OpenToken?: string | null;
  UserId?: string | null;
  ItemId?: string | null;
}
export interface UniversalAudioOptions extends PlaybackSessionOptions {
  Containers?: readonly string[];
  MediaSourceId?: string | null;
  MaxStreamingBitrate?: number | null;
  TranscodingProtocol?: string | null;
  TranscodingContainer?: string | null;
  EnableRedirection?: boolean;
  EnableRemoteMedia?: boolean;
  AudioCodec?: string | null;
  MaxAudioSampleRate?: number | null;
  MaxAudioBitDepth?: number | null;
  MaxAudioChannels?: number | null;
  TranscodingAudioChannels?: number | null;
  AudioBitRate?: number | null;
  StartTimeTicks?: ExactInteger | null;
  EnableAudioVbrEncoding?: boolean;
  DeviceId?: string | null;
  PlaySessionId?: string | null;
}
export interface PlaybackFileOptions extends PlaybackAccess {
  authenticated?: boolean;
  mediaSourceId?: string | null;
  filename?: boolean;
  playback?: boolean;
  streamOptions?: PlaybackStreamingOptions;
  delivery?: StreamDeliverySelection;
}
export interface PlaybackStreamingOptions extends HlsOptions, PlaybackAccess {
  authenticated?: boolean;
  remoteEndPoint?: string | null;
  EnableTrickplay?: boolean;
  SegmentIndex?: number;
  QueryString?: string;
}
type HlsRequestKind = 'event' | 'master' | 'main' | 'segment';
export interface SubtitleRequestOptions extends PlaybackAccess {
  readLyrics?(id: string, index: number): Promise<ParsedLyrics | null>;
  readLyricFile?(id: string, index: number, format: string): Promise<{ bytes: Uint8Array; filename: string; attach: boolean } | null>;
  startPositionTicks?: bigint;
  endPositionTicks?: bigint;
  copyTimestamps?: boolean;
  addVttTimeMap?: boolean;
  vttTimestampMapMpegts?: bigint;
}

function deviceProfile(value: unknown): DeviceProfile | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
}

function sourceIdKey(value: string) {
  // Only fold GUID separators. Provider and live source IDs can contain significant dashes.
  return /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(value) ? idKey(value) : value.toLowerCase();
}

function sourceKey(source: Pick<PlaybackSourcePayload, 'Id'>) {
  return sourceIdKey(requireSourceValue(source.Id, 'toLowerCase'));
}

function uniqueStaticSource(source: PlaybackSourcePayload | undefined, sources: readonly PlaybackSourcePayload[]) {
  if (!source?.Id || source.IsInfiniteStream || source.RequiresOpening || source.RequiresClosing || source.LiveStreamId
    || source.Type === 'Placeholder' || source.VideoType === 'Dvd' || source.VideoType === 'BluRay'
    || recordingReader(source)) return false;
  const key = sourceKey(source);
  return sources.filter(other => other.Id && sourceKey(other) === key).length === 1;
}

function embyOriginal(source: PlaybackSourcePayload, item: PlaybackItem, auth: PlaybackAuth) {
  if (!source.SupportsDirectStream || source.DirectStreamUrl || !source.Id || !source.Path || source.Type === 'Placeholder'
    || source.LiveStreamId || source.RequiresOpening || source.IsInfiniteStream || item.Type === 'LiveTvChannel'
    || source.VideoType === 'Dvd' || source.VideoType === 'BluRay' || !['File', 'Http'].includes(source.Protocol ?? '')
    || !auth.IsAuthenticated || auth.IsApiKey || !auth.Token) return source;
  const container = originalContainers(source)[0]?.toLowerCase();
  const extension = container === 'm4v' ? 'mp4' : container;
  const parameters = new URLSearchParams({ Static: 'true', mediaSourceId: source.Id });
  if (auth.DeviceId) parameters.set('deviceId', auth.DeviceId);
  parameters.set('api_key', auth.Token);
  if (source.ETag) parameters.set('Tag', source.ETag);
  // Emby Web appends this to its own server base (including /emby). Never
  // modify a provider URL or put a session credential on a library source.
  const prefix = item.MediaType === 'Audio' ? 'Audio' : 'Videos';
  return { ...source, DirectStreamUrl: `/${prefix}/${idKey(item.Id)}/stream${extension ? '.' + extension : ''}?${parameters}` };
}

function fault(error: unknown, fallback: string): { status?: number | null; code?: unknown } & object {
  if (error !== null && (typeof error === 'object' || typeof error === 'function')) return error;
  return new Error(fallback, { cause: error });
}

const streamingStatuses = new Map<unknown, number>([['not-supported', 400], ['invalid-request', 400], ['not-found', 404], ['permission-denied', 403],
  ['authentication-required', 403], ['version-changed', 412], ['busy', 429], ['closed', 503], ['cancelled', 503], ['unavailable', 503], ['timeout', 504]]);
const extractionStatuses = new Map<unknown, number>([['not-found', 404], ['permission-denied', 403], ['authentication-required', 403], ['version-changed', 412],
  ['not-supported', 501], ['unavailable', 503], ['timeout', 504]]);

function universalAudioProfile(containers: readonly string[], options: Pick<UniversalAudioOptions, 'MaxAudioSampleRate' | 'MaxAudioBitDepth' | 'MaxAudioChannels'>) {
  const conditions = [];
  for (const [property, value] of [['AudioSampleRate', options.MaxAudioSampleRate],
    ['AudioBitDepth', options.MaxAudioBitDepth], ['AudioChannels', options.MaxAudioChannels]]) {
    if (value != null) conditions.push({ Condition: 'LessThanEqual', Property: property, Value: String(value), IsRequired: false });
  }
  return {
    DirectPlayProfiles: containers.map(value => {
      const [Container, ...codecs] = value.split('|').filter(Boolean);
      if (!Container) throw httpError(500, 'The audio device profile is invalid.');
      return { Type: 'Audio', Container, AudioCodec: codecs.length ? codecs.join(',') : null };
    }),
    CodecProfiles: conditions.length ? [{ Type: 'Audio', Container: containers.join(','), Conditions: conditions }] : [],
  };
}

function negotiatedMediaSources<Source extends PlaybackSourcePayload>(sources: readonly Source[], itemId: string, bitrate?: number | null, embyClient = false) {
  const preferred = idKey(itemId);
  const order = (source: PlaybackSourcePayload) => [
    embyClient && !source.SupportsDirectStream && !source.SupportsDirectPlay ? 1 : 0,
    sourceKey(source) === preferred ? 0 : 1,
    source.SupportsDirectPlay && source.Protocol === 'File' ? 0 : 1,
    source.SupportsDirectPlay || source.SupportsDirectStream ? 0 : 1, source.Protocol === 'File' ? 0 : 1,
    bitrate != null && source.Bitrate != null ? source.Bitrate <= bitrate ? 0 : 2 : 1];
  return sources.map(source => ({ source, rank: order(source) })).sort((left, right) => {
    for (let index = 0; index < left.rank.length; index++) {
      const difference = left.rank[index] - right.rank[index];
      if (difference) return difference;
    }
    return 0;
  }).map(entry => entry.source);
}

function remoteTranscodingOptions(source: PlaybackSourcePayload, policy: UserSnapshot['Policy']) {
  if (source.IsRemote && policy.ForceRemoteSourceTranscoding) return {
    EnableDirectPlay: false, EnableDirectStream: false, AllowVideoStreamCopy: false, AllowAudioStreamCopy: false,
  };
}

export class PlaybackService<Library extends PlaybackLibrary = PlaybackLibrary, Storage extends PlaybackStorage = PlaybackStorage> {
  #subtitleOwner = new AbortController();
  #subtitlePreparations = new Set<Promise<unknown>>();
  #relay: MatroskaRelay;
  #getMatroskaProxy?: () => MatroskaProxy;

  declare readonly library: Library;
  declare readonly getStreamProxy?: () => ProxyCredentials | undefined;
  declare readonly vfs?: Storage;
  declare readonly identityMap?: PlaybackDependencies['identityMap'];
  declare readonly sidecarIdentityMap?: PlaybackDependencies['sidecarIdentityMap'];
  declare readonly sessions: PlaybackDependencies['sessions'];
  declare readonly activities: PlaybackDependencies['activities'];
  declare readonly configuration: PlaybackConfiguration;
  declare readonly getEncodingOptions: PlaybackDependencies['getEncodingOptions'];
  declare readonly getNetworkConfiguration: NonNullable<PlaybackDependencies['getNetworkConfiguration']>;
  declare readonly getSmartApiUrl: NonNullable<PlaybackDependencies['getSmartApiUrl']>;
  declare readonly serverVersion: string;
  declare readonly isLocalNetwork?: PlaybackDependencies['isLocalNetwork'];
  declare readonly probe?: PlaybackProbe;
  declare readonly extraction?: PlaybackDependencies['extraction'];
  declare readonly remux?: PlaybackDependencies['remux'];
  declare readonly hls?: PlaybackDependencies['hls'];
  declare readonly keyframes?: PlaybackDependencies['keyframes'];
  declare readonly getLiveTvMediaSources?: PlaybackDependencies['getLiveTvMediaSources'];
  declare readonly getLiveStreams?: PlaybackDependencies['getLiveStreams'];
  declare metadata?: PlaybackMetadata;

  beginClose() {
    this.#relay.close();
    this.#subtitleOwner.abort(new StorageError('closed', 'Subtitle delivery is closing.'));
  }

  async drainSubtitlePreparations() {
    while (this.#subtitlePreparations.size) await Promise.allSettled([...this.#subtitlePreparations]);
  }

  #prepareSubtitle(operation: () => Promise<void>) {
    const work = Promise.resolve().then<void>(() => { this.#subtitleOwner.signal.throwIfAborted(); return operation(); });
    this.#subtitlePreparations.add(work);
    void work.finally(() => this.#subtitlePreparations.delete(work)).catch(() => {});
    return work;
  }

  constructor(options: PlaybackDependencies<Library, Storage>) {
    const { library, vfs, identityMap, sidecarIdentityMap = identityMap, sessions, activities, configuration = {}, getEncodingOptions,
      getNetworkConfiguration = () => ({ BaseUrl: '' }),
      getSmartApiUrl = request => `${request.socket && 'encrypted' in request.socket && request.socket.encrypted ? 'https' : 'http'}://${request.headers.host}`,
      serverVersion = '13.0.0', getStreamProxy, isLocalNetwork, probe, extraction, remux, hls, keyframes, getLiveTvMediaSources, getLiveStreams } = options;
    if (typeof getEncodingOptions !== 'function') throw new TypeError('Playback requires current encoding configuration.');
    this.#getMatroskaProxy = options.getMatroskaProxy;
    this.#relay = new MatroskaRelay(options.getMatroskaRelayBase, options.getMatroskaProxy);
    Object.assign(this, { library, vfs, identityMap, sidecarIdentityMap, sessions, activities, getEncodingOptions, getNetworkConfiguration, getSmartApiUrl, serverVersion, getStreamProxy, isLocalNetwork, probe, extraction, remux, hls, getLiveTvMediaSources, getLiveStreams });
    Object.defineProperty(this, 'configuration', { get() { const { configuration: current = configuration } = options; return current; } });
    this.keyframes = keyframes ?? (library?.store && vfs ? new MatroskaKeyframeService({
      store: library.store, vfs, onError: error => hls?.onError?.(error),
      probe: probe && ((access, source, options) => probeKeyframes(probe.mediaEncoder, probe.bridge, access, source, options)),
    }) : undefined);
  }

  #mediaStorage() {
    if (!this.vfs) throw httpError(503, 'Media storage has not been configured.');
    return this.vfs;
  }

  accessPath(item: { Id?: string | null; Path?: string | null }, identityPath = item.Path, bindItem = true) {
    if (!this.vfs || !this.identityMap) throw httpError(503, 'Media storage has not been configured.');
    return this.identityMap.resolve({ itemId: bindItem ? requireSourceValue(item.Id, 'replaceAll') : undefined,
      identityPath, style: identityPathStyle(identityPath) });
  }

  #sidecarPath(identityPath: string | null | undefined) {
    if (!this.vfs || !this.sidecarIdentityMap) throw httpError(503, 'Media storage has not been configured.');
    return this.sidecarIdentityMap.resolve({ identityPath, style: identityPathStyle(identityPath) });
  }

  async #verifiedVobSubData(source: PlaybackSourcePayload, signal?: AbortSignal) {
    if (!this.extraction || !this.vfs || !this.sidecarIdentityMap) return;
    const checked = new Set<string>(), verified = new Set<string>();
    for (const stream of source.MediaStreams ?? []) {
      if (stream?.Type !== 'Subtitle') continue;
      const pair = vobSubSidecar(stream);
      if (!pair || stream.Path !== pair.data || checked.has(pair.data)
        || !this.extraction.supportsSubtitle(source, stream, 'mks')) continue;
      checked.add(pair.data);
      try {
        const data = this.#sidecarPath(pair.data);
        if ((await this.vfs.stat(data, { signal })).kind !== 'file') continue;
        await resolveVobSubIndex(this.vfs, this.#sidecarPath(pair.index), data, signal);
        verified.add(pair.data);
      } catch (error) {
        checkAbort(signal);
        if (!(error instanceof StorageError) || ['cancelled', 'closed'].includes(error.code)) throw error;
      }
    }
    return verified;
  }

  #canResolveSource(source: PlaybackSourcePayload) {
    if (!this.vfs || !this.identityMap) return false;
    try {
      this.vfs.resolve(this.accessPath({ Id: source.Id, Path: source.Path }));
      return true;
    } catch (error) {
      if (error instanceof StorageError && ['invalid-path', 'not-found'].includes(error.code)) return false;
      throw error;
    }
  }

  #canUseLiveInput(source: PlaybackSourcePayload): boolean {
    if (recordingReader(source)) return true;
    if (!source.LiveStreamId) return false;
    const readsBytes = this.getLiveStreams?.()?.hasByteReader?.(source.LiveStreamId);
    return isHlsManifest(source.Container) ? !readsBytes && Boolean(liveHttpHlsUrl(source)) : readsBytes || this.#canResolveSource(source);
  }

  // The SQL projection is scoped to one request. A new HEAD, GET, or
  // segment must observe current visibility and version links independently.
  async #lookupItem(itemId: ItemId, user: PlaybackUser, signal: AbortSignal | undefined, projection: 'record' | SourceProjection) {
    signal?.throwIfAborted();
    const result = projection !== 'record' && this.library.getPlaybackItemSources
      ? await this.library.getPlaybackItemSources(itemId, { user, signal, projection })
      : { item: await this.library.getItemRecord(itemId, { user, signal }), sources: undefined };
    signal?.throwIfAborted();
    return result;
  }

  async #streamItem(itemId: ItemId, user: PlaybackUser, liveId: string | undefined, signal: AbortSignal | undefined, deniedMessage: string) {
    const denied = user && (!user.Policy.EnableMediaPlayback || !user.Policy.EnablePlaybackRemuxing
      && !user.Policy.EnableAudioPlaybackTranscoding && !user.Policy.EnableVideoPlaybackTranscoding);
    // Always check item visibility before returning a policy error. Never
    // reuse a previous playlist or segment's visibility or version choice.
    const result = await this.#lookupItem(itemId, user, signal, !liveId && !denied ? 'delivery' : 'record');
    if (denied) throw httpError(403, deniedMessage);
    if ((liveId || result.item.Type === 'LiveTvChannel') && user && !user.Policy.IsAdministrator && user.Policy.EnableLiveTvAccess === false) {
      throw httpError(403, 'Live TV access is not allowed.');
    }
    return result;
  }

  async sources(item: PlaybackItem, user?: PlaybackUser, { signal, initial }: { signal?: AbortSignal; initial?: PlaybackSourcePayload[] } = {}) {
    signal?.throwIfAborted();
    const restricted = item.Path && item.SourceType === 'LiveTV' && user && !user.Policy.IsAdministrator && user.Policy.EnableLiveTvAccess === false;
    const dynamicSources = initial || restricted ? [] : await this.getLiveTvMediaSources?.()?.getMediaSources(item, { signal }) ?? [];
    let sources = initial ?? await this.library.getMediaSources(item.Id, { user, dynamicSources, signal });
    signal?.throwIfAborted();
    const primary = sources[0];
    const shortcut = /\.strm$/iu.test(item.Path ?? '');
    if (primary && primary.Type !== 'Placeholder' && (shortcut || ['Audio', 'Video'].includes(item.MediaType ?? '')
      && !mediaStreams(primary, 'some').some(stream => requireSourceValue(stream, 'Type').Type === item.MediaType))) {
      if (this.metadata) await this.metadata.refresh(item.Id, { MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'Default', IsAutomated: true, EnableRemoteContentProbe: true, signal });
      else if (this.probe) await this.probe.refresh(item.Id, { force: true, signal, enableRemoteContentProbe: true, metadataRefreshMode: 'FullRefresh' });
      else throw httpError(503, 'Media probing has not been configured.');
      signal?.throwIfAborted();
      sources = await this.library.getMediaSources(item.Id, { user, dynamicSources, signal });
      signal?.throwIfAborted();
    }
    for (const source of sources) applySubtitleIndexDefaults(source.MediaStreams);
    return sources;
  }

  async universalAudio(itemId: ItemId, { user, auth, embyClient, remoteEndPoint, signal, ...options }: UniversalAudioOptions) {
    let lookup;
    try { lookup = await this.#lookupItem(itemId, user, signal, 'details'); }
    catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
    const { item, sources: initial } = lookup;
    const profile = universalAudioProfile(options.Containers ?? [], options);
    let sources = await this.sources(item, user, { signal, initial });
    const requestedId = options.MediaSourceId?.trim() ? options.MediaSourceId : null;
    if (requestedId) sources = sources.filter(source => sourceKey(source) === sourceIdKey(requestedId));
    if (!sources.length) throw httpError(500, 'No audio source was selected.');
    if (!user) throw httpError(404, 'User not found.');
    if (!user.Policy.EnableMediaPlayback) throw httpError(403, 'Media playback is not allowed.');

    const userLimit = user.RemoteClientBitrateLimit;
    const limit = userLimit != null && userLimit > 0 ? userLimit : this.configuration.RemoteClientBitrateLimit;
    const maxBitrate = limit != null && limit > 0 && this.isLocalNetwork && !this.isLocalNetwork(remoteEndPoint)
      ? Math.min(options.MaxStreamingBitrate ?? limit, limit) : options.MaxStreamingBitrate;
    const hls = options.TranscodingProtocol === 'hls';
    const requestedContainer = options.TranscodingContainer?.toLowerCase();
    const requestedSegmentContainer = requestedContainer === 'mp4' ? 'mp4' : 'ts';
    const hlsRemuxes = new Map<PlaybackSourcePayload, ReturnType<typeof universalAudioHlsRemux>>();
    for (const source of sources) {
      const forced = remoteTranscodingOptions(source, user.Policy);
      if (!forced && hls && item.MediaType === 'Audio') {
        hlsRemuxes.set(source, universalAudioHlsRemux(source, profile, maxBitrate ?? 8000000, requestedSegmentContainer));
      }
      negotiateSource(source, item, profile, { MaxStreamingBitrate: maxBitrate, MaxAudioChannels: options.MaxAudioChannels,
        EnableTranscoding: false, ...forced });
    }
    const source = negotiatedMediaSources(sources, item.Id, options.MaxStreamingBitrate)[0];
    if (source.SupportsDirectPlay && source.Protocol === 'Http' && source.IsRemote
      && options.EnableRedirection !== false && options.EnableRemoteMedia === true) {
      return new BinaryResult(async (_request, response) => {
        response.writeHead(302, { Location: source.Path ?? undefined });
        response.end();
      });
    }
    if (source.SupportsDirectStream) {
      if (source.Protocol === 'Http') return remoteStaticStreamResult(this.#mediaStorage(), this.accessPath(item, source.Path, false),
        { headers: source.RequiredHttpHeaders, serverVersion: this.serverVersion });
      if (source.Protocol !== 'File') throw httpError(400, `Input protocol ${source.Protocol} cannot be streamed statically`);
      return vfsStreamResult(this.#mediaStorage(), this.accessPath(source, source.Path), { contentType: getMimeType(source.Path) });
    }

    const forced = remoteTranscodingOptions(source, user.Policy);
    const remux = hlsRemuxes.get(source);
    const rejectedCopy = remux?.copy === false;
    const audioCodec = (forced || rejectedCopy) && options.AudioCodec
      ? audioCodecList(options.AudioCodec).filter(codec => codec !== 'copy').join(',') : options.AudioCodec;
    if (!user.Policy.EnableAudioPlaybackTranscoding || forced && audioCodec === '' || rejectedCopy && !audioCodec) {
      throw httpError(400, 'No compatible audio stream is available.');
    }
    const container = hls ? remux?.copy ? remux.container : requestedSegmentContainer : requestedContainer ?? 'mp3';
    const stream: PlaybackStreamingOptions = {
      ...forced, MediaType: 'Audio', MediaSourceId: source.Id, Container: container, SegmentContainer: hls ? container : undefined,
      AudioCodec: remux?.copy ? 'copy' : audioCodec ?? 'mp3', AudioSampleRate: options.MaxAudioSampleRate,
      AudioBitRate: options.AudioBitRate ?? maxBitrate, MaxAudioChannels: options.MaxAudioChannels,
      AudioChannels: hls ? undefined : options.MaxAudioChannels,
      TranscodingMaxAudioChannels: options.TranscodingAudioChannels, MaxAudioBitDepth: options.MaxAudioBitDepth,
      StartTimeTicks: options.StartTimeTicks, CopyTimestamps: !hls, EnableAudioVbrEncoding: options.EnableAudioVbrEncoding,
      TranscodeReasons: rejectedCopy ? 'ContainerNotSupported, AudioCodecNotSupported'
        : remux?.copy ? 'ContainerNotSupported' : source.TranscodeReasons?.join(', '),
      // Web reports the playback identifier from the universal URL. Preserve
      // it across HEAD, GET, variant selection and the encoder lifecycle.
      DeviceId: options.DeviceId ?? auth.DeviceId,
      PlaySessionId: options.PlaySessionId?.trim() ? options.PlaySessionId : randomUUID().replaceAll('-', ''),
    };
    if (hls) await this.hls?.initialize();
    const supported = hls ? this.hls?.supports(source, stream) : this.remux?.supports(source, stream);
    if (!supported || !this.#canResolveSource(source)) {
      throw httpError(400, 'No compatible audio stream is available.');
    }
    if (!hls) return this.#remuxSource(source, stream, user.Id);

    const query = new URLSearchParams(Object.entries({
      MediaSourceId: source.Id, [mediaTokenParameter(embyClient)]: auth.Token, DeviceId: stream.DeviceId, PlaySessionId: stream.PlaySessionId,
      SegmentContainer: container, AudioCodec: stream.AudioCodec, AudioBitRate: stream.AudioBitRate, AudioSampleRate: stream.AudioSampleRate,
      MaxAudioChannels: stream.MaxAudioChannels, TranscodingMaxAudioChannels: stream.TranscodingMaxAudioChannels,
      MaxAudioBitDepth: stream.MaxAudioBitDepth, EnableAudioVbrEncoding: stream.EnableAudioVbrEncoding,
      allowAudioStreamCopy: stream.AllowAudioStreamCopy, allowVideoStreamCopy: stream.AllowVideoStreamCopy,
    }).flatMap(([name, value]): [string, string][] => value == null ? [] : [[name, String(value)]]));
    return this.#hlsPlaylist(source, 'master', { ...stream, embyClient, QueryString: query.toString() });
  }

  // MediaInfoController and LibraryController explicitly return NotFound
  // for both absent and inaccessible items. Keep this boundary around the
  // lookup only. Failures while opening the media have their own semantics.
  async #controllerItem(itemId: ItemId, user: PlaybackUser, signal: AbortSignal | undefined, project: boolean) {
    try { return await this.#lookupItem(itemId, user, signal, project ? 'details' : 'record'); }
    catch (error) {
      if (failureProperty(error, 'status') === 404) throw notFound();
      throw error;
    }
  }

  async info(itemId: ItemId, { user, auth, posted = false, embyClient = false, remoteEndPoint, request, signal, onDisconnect, ...options }: PlaybackInfoOptions) {
    const { item, sources: initial } = await this.#controllerItem(itemId, user, signal, !options.LiveStreamId?.trim());
    const selectedId = options.MediaSourceId?.trim() ? sourceIdKey(options.MediaSourceId) : undefined;
    let sources: PlaybackSourcePayload[];
    if (options.LiveStreamId?.trim()) {
      const source = this.getLiveStreams?.()?.getLiveStream(options.LiveStreamId, item.Id, {
        userId: auth.UserId, isAdmin: Boolean(auth.IsAdministrator || auth.IsApiKey),
      });
      if (!source) throw httpError(500, 'The requested live stream is unavailable.');
      applySubtitleIndexDefaults(source.MediaStreams);
      sources = [source];
    } else {
      sources = await this.sources(item, user, { signal, initial });
      if (selectedId) sources = sources.filter(source => sourceKey(source) === selectedId);
    }
    if (!sources.length) return { MediaSources: [], ErrorCode: 'NoCompatibleStream' };
    const result = { MediaSources: sources, PlaySessionId: randomUUID().replaceAll('-', '') };
    const profile = posted ? options.DeviceProfile ?? deviceProfile(this.sessions.getDeviceCapabilities(auth.DeviceId ?? null)?.DeviceProfile) : null;
    if (profile) {
      if (!user) throw httpError(404, 'User not found.');
      await this.hls?.initialize();
      const userLimit = user.RemoteClientBitrateLimit;
      const limit = userLimit != null && userLimit > 0 ? userLimit : this.configuration.RemoteClientBitrateLimit;
      const requested = options.MaxStreamingBitrate ?? profile.MaxStreamingBitrate;
      const max = limit != null && limit > 0 && this.isLocalNetwork && !this.isLocalNetwork(remoteEndPoint) ? Math.min(requested ?? limit, limit) : requested;
      for (const source of sources) {
        // Jellyfin's MediaInfoHelper only applies stream indexes to an
        // explicitly selected source. Emby also sends them for the default cut.
        const specific = selectedId ? selectedId === sourceKey(source)
          : embyClient && item.Type !== 'LiveTvChannel' && (sources.length === 1 || sourceKey(source) === idKey(item.Id));
        const policy = user.Policy;
        const mediaEncoder = this.hls?.mediaEncoder ?? this.remux?.mediaEncoder;
        negotiateSource(source, item, profile, { ...options, embyClient, ...remoteTranscodingOptions(source, policy),
          MaxStreamingBitrate: max, AccessToken: auth.Token, DeviceId: auth.DeviceId, PlaySessionId: result.PlaySessionId,
          EnableSubtitleExtraction: this.getEncodingOptions().EnableSubtitleExtraction,
          EnableRemuxing: policy.EnableMediaPlayback && (item.MediaType === 'Audio' ? policy.EnablePlaybackRemuxing || policy.EnableAudioPlaybackTranscoding
            : policy.EnablePlaybackRemuxing || policy.EnableAudioPlaybackTranscoding || policy.EnableVideoPlaybackTranscoding),
          PermitAudioEncoding: policy.EnableAudioPlaybackTranscoding === true, PermitVideoEncoding: policy.EnableVideoPlaybackTranscoding === true,
          CanEncodeAudio: mediaEncoder?.canEncodeAudio?.bind(mediaEncoder),
          CanRemux: (source, requested) => (this.#canUseLiveInput(source) || !source.RequiresOpening && this.#canResolveSource(source))
            && this.remux?.supports(source, { ...requested, LiveInput: Boolean(source.LiveStreamId || recordingReader(source)) }) === true,
          CanHls: (source, requested) => (this.#canUseLiveInput(source) || !source.RequiresOpening && this.#canResolveSource(source))
            && this.hls?.supports(source, { ...requested, LiveInput: Boolean(source.LiveStreamId || recordingReader(source)),
              CanDeliverHlsSubtitle: stream => this.canDeliverHlsSubtitle(source, stream) }) === true,
          CanExtractSubtitle: (stream, format) => this.extraction?.supportsSubtitle(source, stream, format) === true,
          VerifiedVobSubData: policy.EnableMediaPlayback && acceptsVobSubPairs(profile)
            ? await this.#verifiedVobSubData(source, signal) : undefined,
          AudioStreamIndex: specific ? options.AudioStreamIndex : undefined,
          SubtitleStreamIndex: specific ? options.SubtitleStreamIndex : undefined });
        if (item.MediaType === 'Audio' && !user.Policy.EnableAudioPlaybackTranscoding) {
          source.SupportsTranscoding = false;
          delete source.TranscodingUrl;
        }
      }
      result.MediaSources = sources = negotiatedMediaSources(sources, item.Id, options.MaxStreamingBitrate, embyClient);
    }
    if (item.Type === 'LiveTvChannel' && item.SourceType === 'LiveTV') for (const source of sources) if (!source.LiveStreamId) {
      source.SupportsTranscoding = false; delete source.TranscodingUrl; delete source.TranscodingContainer;
    }
    // Storage checks and negotiation above use the persistent identity path.
    for (const source of sources) if (source.Protocol === 'File') source.Path = substitutePath(source.Path, this.configuration.PathSubstitutions);
    for (const source of sources) this.#publishedLivePath(source, request);
    if (posted && options.AutoOpenLiveStream === true) {
      // Opening the tuner requires an exact ID match.
      const source = selectedId ? sources.find(value => value.Id === options.MediaSourceId) : sources[0];
      if (source?.RequiresOpening && !source.LiveStreamId?.trim()) {
        const opened = await this.openLiveStream({ ...options, OpenToken: source.OpenToken, ItemId: itemId, PlaySessionId: result.PlaySessionId },
          { user, auth, embyClient, remoteEndPoint, request, signal, onDisconnect });
        result.MediaSources = [opened.MediaSource];
      }
    }
    if (embyClient && item.Type !== 'LiveTvChannel' && !options.LiveStreamId) {
      result.MediaSources = result.MediaSources.map(source => {
        const forced = source.IsRemote && user?.Policy.ForceRemoteSourceTranscoding;
        if (!profile) {
          // Emby callers also use GET or a query-only POST to select a version.
          // Without a profile retain the source capabilities, capped by the request.
          source = { ...source,
            SupportsDirectPlay: !forced && options.EnableDirectPlay !== false && source.SupportsDirectPlay,
            SupportsDirectStream: !forced && options.EnableDirectStream !== false && options.AllowAudioStreamCopy !== false
              && (item.MediaType === 'Audio' || options.AllowVideoStreamCopy !== false) && source.SupportsDirectStream,
            SupportsTranscoding: options.EnableTranscoding !== false && source.SupportsTranscoding };
        }
        return user?.Policy.EnableMediaPlayback && !forced ? embyOriginal(source, item, auth) : source;
      });
    }
    return result;
  }

  #publishedLivePath(source: { LiveStreamId?: string | null; Protocol?: string | null; Path?: string | null }, request?: IncomingMessage) {
    if (!source.LiveStreamId || source.Protocol !== 'Http' || !request) return;
    if (source.Path == null) return;
    let parsed: URL; try { parsed = new URL(source.Path); } catch { return; }
    const base = this.getNetworkConfiguration().BaseUrl;
    let relative = parsed.pathname + parsed.search;
    if (base) {
      if (!relative.toLowerCase().startsWith((base + '/').toLowerCase())) return;
      relative = relative.slice(base.length);
    }
    if (!relative.toLowerCase().startsWith('/livetv/livestreamfiles/')) return;
    let published = this.getSmartApiUrl(request).replace(/\/+$/u, '');
    if (base) {
      let includes = false;
      try { includes = decodeURIComponent(new URL(published).pathname).replace(/\/+$/u, '').toLowerCase().endsWith(base.toLowerCase()); } catch { /* The configured address is validated separately. */ }
      if (!includes) published += base;
    }
    source.Path = published + relative;
  }

  async openLiveStream(options: OpenPlaybackStream, { user, auth, embyClient, remoteEndPoint, request, signal, onDisconnect }: PlaybackSessionOptions) {
    const liveStreams = this.getLiveStreams?.();
    if (!liveStreams) throw httpError(503, 'Live streams have not been configured.');
    const opened = await liveStreams.open(options, { signal, onDisconnect, ownerUserId: auth?.UserId ?? user?.Id ?? null, ownerDeviceId: auth?.DeviceId });
    const source = opened.MediaSource;
    if (!source) throw httpError(500, 'The requested live stream is unavailable.');
    applySubtitleIndexDefaults(source.MediaStreams);
    {
      if (options.UserId && !/^0{32}$/u.test(options.UserId.replaceAll('-', '')) && !user) throw httpError(500, 'Object reference not set to an instance of an object.');
      const itemId = options.ItemId && !/^0{32}$/u.test(options.ItemId.replaceAll('-', '')) ? options.ItemId : null;
      const profile = options.DeviceProfile ?? deviceProfile(this.sessions.getDeviceCapabilities(auth.DeviceId ?? null)?.DeviceProfile);
      const context = itemId ? await this.library.getPlaybackContext(itemId, { user, signal }) : null;
      const item = context?.item ?? null;
      if (user) selectDefaultTracks(source, item ?? { MediaType: 'Video' }, user, context?.data, context?.originalLanguage);
      this.#publishedLivePath(source, request);
      if (profile) {
        if (!item) throw httpError(400, "Guid can't be empty. (Parameter 'id')");
        if (!user) throw httpError(404, 'User not found.');
        const userLimit = user.RemoteClientBitrateLimit;
        const limit = userLimit != null && userLimit > 0 ? userLimit : this.configuration.RemoteClientBitrateLimit;
        const max = limit != null && limit > 0 && this.isLocalNetwork && !this.isLocalNetwork(remoteEndPoint)
          ? Math.min(options.MaxStreamingBitrate ?? limit, limit) : options.MaxStreamingBitrate;
        await this.hls?.initialize();
        const policy = user.Policy;
        negotiateSource(source, item, profile, { ...options, embyClient, ...remoteTranscodingOptions(source, policy), MaxStreamingBitrate: max, AccessToken: auth.Token,
          DeviceId: auth.DeviceId, EnableRemuxing: this.#canUseLiveInput(source) && policy.EnableMediaPlayback && (policy.EnablePlaybackRemuxing
            || policy.EnableAudioPlaybackTranscoding || policy.EnableVideoPlaybackTranscoding),
          PermitAudioEncoding: policy.EnableAudioPlaybackTranscoding === true, PermitVideoEncoding: policy.EnableVideoPlaybackTranscoding === true,
          CanRemux: (source, request) => this.#canUseLiveInput(source) && this.remux?.supports(source, { ...request, LiveInput: true }) === true,
          CanHls: (source, request) => this.#canUseLiveInput(source)
            && this.hls?.supports(source, { ...request, LiveInput: true }) === true, CanExtractSubtitle: () => false });
      }
      if (source.Container) source.Container = source.Container.split(',')[0];
      return { ...opened, MediaSource: source };
    }
  }

  async liveStreamMediaInfo(id: string, { auth, request, signal }: PlaybackSessionOptions) {
    const service = this.getLiveStreams?.();
    if (!service) throw httpError(503, 'Live streams have not been configured.');
    const source = await service.getLiveStreamMediaInfo(id, {
      userId: auth.UserId, isAdmin: Boolean(auth.IsApiKey || auth.IsAdministrator), signal,
      authorize: async channelId => {
        if (auth.IsApiKey) return;
        const user = auth.User;
        if (!user?.Policy.EnableLiveTvAccess || !user.Policy.EnableMediaPlayback) throw httpError(403, 'Forbidden');
        const item = await this.library.getItemRecord(channelId, { user, signal });
        if (item.Type !== 'LiveTvChannel') throw httpError(404, 'Live stream not found.');
      },
    });
    applySubtitleIndexDefaults(source.MediaStreams);
    this.#publishedLivePath(source, request);
    return source;
  }

  closeLiveStream(id: string, access?: { userId?: string | null; isAdmin?: boolean; closeDeviceId?: string | null }) {
    const service = this.getLiveStreams?.(); if (!service) throw httpError(503, 'Live streams have not been configured.');
    return service.closeLiveStream(id, access);
  }
  liveStreamFile(id: string, container: string) {
    const service = this.getLiveStreams?.(); if (!service) return notFound();
    try { return service.streamFile(id, getMimeType('file.' + container)); }
    catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
  }

  matroskaWindow(request: IncomingMessage) {
    return this.#relay.redeem(request);
  }

  async file(itemId: ItemId, { user, authenticated = Boolean(user), mediaSourceId, filename = false, playback: playing = false, streamOptions,
    delivery, signal }: PlaybackFileOptions = {}) {
    const window = delivery?.window;
    const playback = playing || !!window;
    if (window && (!authenticated || !user)) throw httpError(401, 'Authentication is required for Matroska filtering.');
    let item = playback ? await this.library.getItemRecord(itemId, { user, signal })
      : (await this.#controllerItem(itemId, user, signal, false)).item;
    if (playback && user && !user.Policy.EnableMediaPlayback) throw httpError(403, 'Media playback is not allowed.');
    const filtering = () => window ? { matroskaProxy: this.#getMatroskaProxy?.(), relay: this.#relay } : undefined;
    const selected = mediaSourceId ? sourceIdKey(mediaSourceId) : idKey(item.Id);
    const version = selected !== idKey(item.Id);
    const channel = playback && item.SourceType === 'Channel';
    if (playback && version && item.SourceType === 'LiveTV' && item.Path) {
      const active = this.getLiveTvMediaSources?.()?.getRecording?.(item)?.input;
      if (active && sourceIdKey(active.id) === selected) {
        if (user && !user.Policy.IsAdministrator && user.Policy.EnableLiveTvAccess === false) throw httpError(403, 'Live TV access is not allowed.');
        if (window) throw httpError(409, 'Live recordings cannot serve Matroska windows.');
        const stream = active.stream();
        if (!stream) throw notFound();
        return stream;
      }
    }
    let source: PlaybackSourcePayload | undefined;
    if (playback || version) {
      // Resolve the source on the visible parent. A channel can use an opaque
      // provider ID with no corresponding BaseItem, even for its first source.
      const sources = await this.library.getMediaSources(item.Id, { user, signal });
      source = sources.find(value => sourceKey(value) === selected) ?? (channel && !mediaSourceId ? sources[0] : undefined);
      // Recording and channel URLs can outlive the selected source. Never
      // substitute the archived file for a reader using the old identity.
      if (!source && (version || channel)) throw notFound();
      if (window && !uniqueStaticSource(source, sources)) {
        throw httpError(409, 'A unique static media source is required for Matroska windows.');
      }
      if (version && !channel) item = await this.library.getItemRecord(source?.Id ?? undefined, { user, signal });
    }
    if (playback) {
      // Static playback resolves media sources without probing. Native Video
      // shortcuts use their URL; Audio and /Items/{id}/File retain the file.
      if (source?.IsRemote && user?.Policy.ForceRemoteSourceTranscoding) throw httpError(403, 'Remote sources require transcoding.');
      if (source?.Protocol === 'Http') {
        const storage = this.#mediaStorage(), access = this.accessPath(item, source.Path, false);
        if (!delivery) return remoteStaticStreamResult(storage, access,
          { headers: source.RequiredHttpHeaders, serverVersion: this.serverVersion });
        const contentType = getMimeType(source.Path ? new URL(source.Path).pathname : undefined);
        const extraHeaders = source.RequiredHttpHeaders instanceof Map
          ? Object.fromEntries(source.RequiredHttpHeaders) : source.RequiredHttpHeaders;
        return negotiateStreamDelivery(storage, access, contentType, delivery, window ? undefined : this.getStreamProxy?.(),
          { signal, ...filtering(), extraHeaders, requestHeaders: remoteStaticRequestHeaders(source.RequiredHttpHeaders, this.serverVersion) });
      }
      if (source && source.Protocol !== 'File') throw httpError(400, `Input protocol ${source.Protocol} cannot be streamed statically`);
      if (streamOptions?.MediaType === 'Video' && source && (source.VideoType === 'Dvd' || source.VideoType === 'BluRay')) {
        if (!authenticated && !user) throw httpError(401, 'Authentication is required for disc remuxing.');
        return this.remuxStream(item.Id, { ...streamOptions, user, authenticated, MediaSourceId: source.Id, Container: streamOptions.Container || 'ts' });
      }
    }
    const file = channel && source ? source : item;
    const storage = this.#mediaStorage(), access = this.accessPath(file), contentType = getMimeType(file.Path);
    const downloadName = filename && item.Path != null ? path.win32.basename(item.Path).replaceAll('"', '') : undefined;
    return delivery ? negotiateStreamDelivery(storage, access, contentType, delivery, window ? undefined : this.getStreamProxy?.(),
      { signal, ...filtering(), filename: downloadName })
      : vfsStreamResult(storage, access, { contentType, includeEntityTag: !playback, filename: downloadName });
  }

  async download(itemId: ItemId, { user, auth = {}, recordActivity = true, mediaSourceId, signal }:
    PlaybackAccess & { auth?: ActivityAuth; recordActivity?: boolean; mediaSourceId?: string } = {}) {
    if (!nonemptyId(itemId)) throw httpError(400, "Guid can't be empty. (Parameter 'id')");
    let item: PlaybackItem;
    try {
      item = await this.library.getItemRecord(itemId, { user, signal });
      if (!canDownloadItem(item, user)) throw httpError(400, 'Item does not support downloading');
      // An Emby edition selection must resolve through this movie's own library
      // sources. A channel provider ID is never authority to read another item.
      if (mediaSourceId !== undefined) {
        const selected = sourceIdKey(mediaSourceId);
        const alternate = selected !== idKey(item.Id);
        if (!/^[a-f0-9]{32}$/u.test(selected) || alternate && item.SourceType === 'Channel') return notFound();
        if (VIDEO_TYPES.has(item.Type)) {
          // A growing recording also has a file and an item ID. Its static
          // sources remain placeholders until the recorder finishes.
          const sources = await this.library.getMediaSources(item.Id, { user, signal });
          const source = sources.find(entry => entry.Id && sourceKey(entry) === selected);
          if (!source?.Id || !uniqueStaticSource(source, sources)) return notFound();
          if (alternate) {
            item = await this.library.getItemRecord(source.Id, { user, signal });
            if (!VIDEO_TYPES.has(item.Type) || idKey(item.Id) !== selected) return notFound();
            if (!canDownloadItem(item, user)) throw httpError(400, 'Item does not support downloading');
          }
          if (item.SourceType === 'LiveTV' && this.getLiveTvMediaSources?.()?.getRecording?.(item)?.input) return notFound();
        } else if (alternate) return notFound();
      }
    } catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
    if (user && recordActivity) {
      // LibraryController commits this best-effort activity before preparing
      // the file response, including failed and partial media requests.
      await this.activities.downloading(user, item, auth);
    }
    if (item.Path == null || item.Path === '') throw httpError(400, 'A download path is required.');
    const pathApi = identityPathStyle(item.Path) === 'windows' ? path.win32 : path.posix;
    const filename = pathApi.basename(item.Path).replaceAll('"', '');
    const options = { contentType: getMimeType(item.Path), filename, serverVersion: this.serverVersion, includeEntityTag: true };
    const accessPath = this.accessPath(item);
    if (VIDEO_TYPES.has(item.Type) || item.Type === 'Audio' || item.Type === 'AudioBook'
      || item.Type === 'Book' && /\.(?:pdf|epub|cb[rz7t]|mobi|azw3)$/iu.test(filename)) {
      return originalMediaDownload(this.#mediaStorage(), accessPath, options.contentType, filename);
    }
    return /^https?:\/\//iu.test(item.Path)
      ? remoteStaticStreamResult(this.#mediaStorage(), accessPath, options)
      : vfsStreamResult(this.#mediaStorage(), accessPath, options);
  }

  async remuxStream(itemId: ItemId, { user, authenticated = true, signal, ...options }: PlaybackStreamingOptions = {}) {
    const liveId = options.LiveStreamId?.trim();
    const { item, sources: initial } = await this.#streamItem(itemId, user, liveId, signal, 'Media remuxing is not allowed.');
    options.PermitAudioEncoding = user ? user.Policy.EnableAudioPlaybackTranscoding : Boolean(authenticated);
    options.PermitVideoEncoding = user ? user.Policy.EnableVideoPlaybackTranscoding : Boolean(authenticated);
    const liveStreams = liveId ? this.getLiveStreams?.() : undefined;
    let source: PlaybackSourcePayload | null | undefined;
    if (liveId) {
      source = liveStreams?.getLiveStream(liveId, item.Id, liveViewer(user));
      applySubtitleIndexDefaults(source?.MediaStreams);
      options.LiveInput = true;
      options.Container ??= 'ts';
      if (source?.FallbackMaxStreamingBitrate != null && options.VideoBitRate != null) {
        options.VideoBitRate = Math.min(options.VideoBitRate, source.FallbackMaxStreamingBitrate);
      }
    } else {
      const sources = await this.sources(item, user, { signal, initial });
      const selectedId = options.MediaSourceId && sourceIdKey(options.MediaSourceId);
      source = selectedId ? sources.find(value => sourceKey(value) === selectedId) : sources[0];
    }
    if (!source) throw notFound();
    if (!this.remux) throw httpError(503, 'Media remuxing has not been configured.');
    const recording = recordingReader(source);
    if (recording) {
      options.LiveInput = true;
      options.Container ??= 'ts';
    }
    const openRead: OpenLiveRead | undefined = liveId && liveStreams?.hasByteReader?.(liveId) ? input => liveStreams.openRead(liveId, input) : recording;
    return this.#remuxSource(source, options, user?.Id, openRead);
  }

  #remuxSource(source: PlaybackSourcePayload, options: RemuxOptions, userId?: string | null, openRead?: OpenLiveRead) {
    const remux = this.remux;
    if (!remux) throw httpError(503, 'Media remuxing has not been configured.');
    const accessPath = openRead ? undefined : this.accessPath({ Id: source.Id, Path: source.Path });
    return BinaryResult.stream(async (request, response) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      request.once('aborted', abort); response.once('close', abort);
      try { await remux.stream(source, accessPath, options, request, response, { signal: controller.signal, userId, openRead }); }
      catch (error) {
        if (response.headersSent || controller.signal.aborted) { response.destroy(); return; }
        const failure = fault(error, 'Remux delivery failed.');
        failure.status ??= streamingStatuses.get(failure.code) ?? 502;
        throw failure;
      } finally { request.removeListener('aborted', abort); response.removeListener('close', abort); }
    });
  }

  async hlsStream(itemId: ItemId, kind: HlsRequestKind, { user, remoteEndPoint, signal, ...options }: PlaybackStreamingOptions = {}) {
    options.PlaybackUserId = user?.Id;
    const liveId = options.LiveStreamId?.trim();
    const { item, sources: initial } = await this.#streamItem(itemId, user, liveId, signal, 'Media playback is not allowed.');
    const liveStreams = this.getLiveStreams?.();
    const liveSource = liveId ? liveStreams?.getLiveStream(liveId, item.Id, liveViewer(user)) : null;
    applySubtitleIndexDefaults(liveSource?.MediaStreams);
    const sources = liveId ? liveSource ? [liveSource] : [] : await this.sources(item, user, { signal, initial });
    const selectedId = options.MediaSourceId && sourceIdKey(options.MediaSourceId);
    const source = !liveId && selectedId ? sources.find(value => sourceKey(value) === selectedId) : sources[0];
    if (!source) throw notFound();
    const hls = this.hls;
    if (!hls) throw httpError(503, 'HLS has not been configured.');
    options.PermitAudioEncoding = user?.Policy.EnableAudioPlaybackTranscoding;
    options.PermitVideoEncoding = user?.Policy.EnableVideoPlaybackTranscoding;
    options.CanDeliverHlsSubtitle = stream => this.canDeliverHlsSubtitle(source, stream);
    const recording = recordingReader(source);
    options.LiveInput = Boolean(liveId || recording);
    if (liveId && item.MediaType === 'Audio') {
      // The audio master and the native EVENT handler live under sibling
      // routes. Keep the public proxy prefix and the radio's audio-only plan.
      if (kind === 'master' && options.MediaType === 'Audio') options.LivePlaylistPath = `../../Videos/${guid(item.Id)}/live.m3u8`;
      if (kind === 'event') options.MediaType = 'Audio';
    }
    if (options.EnableAdaptiveBitrateStreaming && remoteEndPoint != null) {
      options.RemoteClient = this.isLocalNetwork?.(remoteEndPoint) === false;
    }
    if (liveId && source.FallbackMaxStreamingBitrate != null && options.VideoBitRate != null) {
      options.VideoBitRate = Math.min(options.VideoBitRate, source.FallbackMaxStreamingBitrate);
    }
    // Keyframe and preview rows belong to library GUIDs. A provider ID
    // still identifies the stream, but has no corresponding database row.
    const sourceItemId = !options.LiveInput && source.Id && /^[\da-f]{32}$/u.test(sourceIdKey(source.Id))
      ? sourceRecordId(source) ?? (sourceKey(source) === idKey(item.Id) ? item.Id : guid(source.Id)) : undefined;
    let keyframeRequest: { itemId: string; extract: boolean } | undefined;
    if ((kind === 'main' || kind === 'segment') && sourceItemId && options.MediaSourceId?.trim()
      && mediaStreams<PlaybackStream | null>(source, 'some').some(stream => hasStreamType(stream, 'Video'))) {
      const encoding = hls.getEncodingOptions();
      const allowed = encoding?.AllowOnDemandMetadataBasedKeyframeExtractionForExtensions ?? ['mkv'];
      const extension = path.win32.extname(source.Path ?? '').slice(1).toLowerCase();
      if (extension && allowed.some(value => extension.toLowerCase() === String(value).replace(/^\.+/, '').toLowerCase())) {
        keyframeRequest = { itemId: sourceItemId, extract: kind === 'main' && extension === 'mkv' };
      }
    }
    return BinaryResult.stream(async (request, response) => {
      const controller = new AbortController(), abort = () => { if (!response.writableFinished) controller.abort(); };
      if (request.aborted || response.destroyed || signal?.aborted) { response.destroy(); return; }
      request.once('aborted', abort); response.once('close', abort);
      try {
        if (!await hls.initialize()) throw httpError(503, 'The HLS process is unavailable.');
        if (kind === 'event') {
          const openRead: OpenLiveRead | undefined = liveId && liveStreams?.hasByteReader?.(liveId) ? input => liveStreams.openRead(liveId, input) : recording;
          const accessPath = openRead || liveHttpHlsUrl(source) ? undefined : this.accessPath({ Id: source.Id, Path: source.Path });
          await hls.eventPlaylist(source, accessPath, options, request, response, {
            openRead, itemId: item.Id, tunerHostId: liveId ? liveStreams?.getTunerHostId?.(liveId) : undefined,
          });
          return;
        }
        if (keyframeRequest) {
          const plan = hls.plan(source, options);
          if (plan.videoOutput?.encoder === 'copy') {
            const { itemId, extract } = keyframeRequest;
            const row = await this.library.store.run(async db => (await db.rows('KeyframeData', { where: { ItemId: itemId }, limit: 1 }))[0]);
            options.KeyframeData = storedKeyframeData(row);
            if (!options.KeyframeData && extract && this.keyframes) {
              options.KeyframeData = await this.keyframes.get(itemId,
                this.accessPath({ Id: source.Id, Path: source.Path }), { signal: controller.signal });
            }
          }
        }
        if (kind === 'master' && request.method !== 'HEAD' && options.EnableTrickplay && sourceItemId) {
          options.TrickplayResolutions = await readTrickplayResolutions(this.library.store, sourceItemId, { signal: controller.signal });
        }
        if (kind === 'segment') await hls.segment(source, this.accessPath({ Id: source.Id, Path: source.Path }), options, options.SegmentIndex, request, response, { signal: controller.signal });
        else await this.#hlsPlaylist(source, kind, options).send(request, response);
      } catch (error) {
        if (response.headersSent || controller.signal.aborted) { response.destroy(); return; }
        const failure = fault(error, 'HLS delivery failed.');
        failure.status ??= streamingStatuses.get(failure.code) ?? 502;
        throw failure;
      } finally { request.removeListener('aborted', abort); response.removeListener('close', abort); }
    });
  }

  #hlsPlaylist(source: PlaybackSourcePayload, kind: 'master' | 'main', options: PlaybackStreamingOptions) {
    const hls = this.hls;
    if (!hls) throw httpError(503, 'HLS has not been configured.');
    return new BinaryResult(async (request, response) => {
      const tools = hls.mediaTools();
      const text = kind === 'master' ? masterPlaylist(source, options, options.QueryString, tools) : mainPlaylist(source, options, options.QueryString, tools);
      const bytes = Buffer.from(kind === 'master' && request.method === 'HEAD' ? '' : text);
      response.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      response.setHeader('Content-Length', bytes.length);
      if (kind === 'master') response.setHeader('Expires', '0');
      response.end(request.method === 'HEAD' ? undefined : bytes);
    });
  }

  async stopHls(deviceId?: string | null, playSessionId?: string | null, ownership?: { userId?: string | null; isAdmin?: boolean }) {
    if (this.hls) await this.hls.stop(deviceId, playSessionId, ownership);
    else await this.remux?.jobs.stop(deviceId, playSessionId, ownership);
  }
  hasEventHlsPlaylist(playlistId: string) { return this.hls?.hasEventPlaylist?.(playlistId) ?? false; }
  eventHlsArtifact(playlistId: string, filename: string | undefined, isPlaylist?: boolean, access?: { itemId?: string; userId?: string; isApiKey?: boolean }) {
    return this.hls?.eventArtifact(playlistId, filename ?? '', isPlaylist, access);
  }

  async externalAudio(itemId: ItemId, mediaSourceId: string, index: number | undefined, { user, signal }: PlaybackAccess = {}) {
    if (!nonemptyId(itemId)) throw httpError(400, "Guid can't be empty. (Parameter 'id')");
    let item: PlaybackItem;
    try { item = await this.library.getItemRecord(itemId, { user, signal }); }
    catch (error) {
      if (failureProperty(error, 'status') === 404) return new HttpResult(404, 'Item not found.', { text: true });
      throw error;
    }
    const source = (await this.library.getMediaSources(item.Id, { user, signal })).find(candidate => candidate.Id === mediaSourceId);
    if (!source) return new HttpResult(404, 'Media source not found.', { text: true });
    const stream = mediaStreams(source, 'find').find(entry => hasStreamType(entry, 'Audio') && entry.Index === index);
    if (!stream) return new HttpResult(404, 'Audio stream not found.', { text: true });
    if (!stream.Path) return new HttpResult(404, 'Audio stream file not found.', { text: true });

    const contentType = getMimeType(stream.Path);
    const result = vfsStreamResult(this.#mediaStorage(), this.#sidecarPath(stream.Path), {
      contentType, requestHeaders: { 'User-Agent': `Jellyfin-Server/${this.serverVersion}` },
    });
    return new BinaryResult(async (request, response) => {
      try { await result.send(request, response); }
      catch (error) {
        if (!(error instanceof StorageError) || error.code !== 'not-found' || response.headersSent) throw error;
        response.statusCode = 404;
        response.setHeader('Accept-Ranges', 'none');
        await BinaryResult.bytes(Buffer.alloc(0), contentType).send(request, response);
      }
    });
  }

  canDeliverHlsSubtitle(source: PlaybackSourcePayload, stream: PlaybackStream) {
    if (!stream.IsTextSubtitleStream) return false;
    if (!stream.IsExternal || /\.mks$/i.test(stream.Path ?? '') || isExternalSubtitleFallback(stream)) return this.extraction?.supportsSubtitle(source, stream, 'vtt') === true;
    const format = subtitleInputFormat(stream);
    return ['srt', 'subrip', 'vtt', 'webvtt', 'ass', 'ssa', 'smi'].includes(format ?? '');
  }

  async subtitleHlsPlaylist(itemId: ItemId, mediaSourceId: string, segmentLength: number,
    { user, accessToken, embyClient, vttTimestampMapMpegts, signal }: PlaybackAccess & { accessToken?: string | null; embyClient?: boolean; vttTimestampMapMpegts?: bigint } = {}) {
    const item = await this.library.getItemRecord(itemId, { user, signal });
    if (item.MediaType !== 'Video') throw httpError(404, 'Video item not found.');
    const source = (await this.library.getMediaSources(item.Id, { user, signal })).find(source => sourceKey(source) === sourceIdKey(mediaSourceId));
    if (!source) throw notFound();
    let text: string;
    try { text = subtitlePlaylist(source, segmentLength, accessToken, vttTimestampMapMpegts, embyClient); }
    catch (error) {
      const failure = fault(error, 'Subtitle playlist delivery failed.');
      failure.status ??= failure.code === 'invalid-request' ? 400 : 500;
      throw failure;
    }
    const bytes = Buffer.from(text);
    return BinaryResult.bytes(bytes, 'application/vnd.apple.mpegurl');
  }

  async subtitle(itemId: ItemId, mediaSourceId: string | undefined, index: number | undefined, requestedFormat: string | undefined,
    options: SubtitleRequestOptions = {}) {
    const access = { user: options.user, signal: options.signal };
    const item = await this.library.getItemRecord(itemId, access);
    const source = (await this.library.getMediaSources(item.Id, access)).find(source => sourceKey(source) === (mediaSourceId && sourceIdKey(mediaSourceId)));
    if (!source) throw httpError(404, 'Subtitle stream not found.');
    if (index != null) applySubtitleIndexDefaults(source.MediaStreams);
    const streams = mediaStreams(source, 'find');
    if (options.readLyrics && index != null && (item.Type === 'Audio' || item.Type === 'AudioBook') &&
        sourceKey(source) === idKey(item.Id) &&
        streams.some(entry => hasStreamType(entry, 'Lyric') && entry.Index === index)) {
      if (options.readLyricFile && requestedFormat && /^(?:e?lrc|txt)$/iu.test(requestedFormat)
        && !options.startPositionTicks && !options.endPositionTicks) {
        const file = await options.readLyricFile(item.Id, index, requestedFormat);
        if (!file) throw httpError(404, 'Lyrics not found.');
        return BinaryResult.bytes(file.bytes, 'text/plain', { headers: {
          'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store',
          ...(file.attach && { 'Content-Disposition': contentDisposition(file.filename) }),
        } });
      }
      if (!/^(?:js|json)$/iu.test(requestedFormat ?? '')) throw httpError(404, 'Lyrics not found.');
      const document = await options.readLyrics(item.Id, index);
      if (!document) throw httpError(404, 'Lyrics not found.');
      const events = embyLyricEvents(document, item.RunTimeTicks, options);
      return BinaryResult.bytes(Buffer.from(stringifyNativeJson(events)!), getMimeType('subtitle.json'), { knownLength: false });
    }
    const stream = streams.find(entry => hasStreamType(entry, 'Subtitle') && entry.Index === index);
    if (!stream) throw httpError(404, 'Subtitle stream not found.');
    const samiDocument = requestedFormat?.toLowerCase() === 'smi' && isSamiSidecar(stream);
    const sourceFormat = samiDocument ? 'smi' : subtitleInputFormat(stream);
    const rawPgs = stream.IsExternal && isPgsFormat(stream.Codec) && isPgsFormat(sourceFormat) && isPgsFormat(requestedFormat);
    if (!requestedFormat || rawPgs) {
      if (!stream.Path) throw httpError(404, 'Subtitle stream file not found.');
      const accessPath = this.#sidecarPath(stream.Path), contentType = getMimeType(stream.Path);
      // The raw subtitle proxy forwards ranges but does not publish the
      // origin's validator. Media and download responses keep their dates.
      return /^https?:\/\//iu.test(stream.Path)
        ? remoteStaticStreamResult(this.#mediaStorage(), accessPath, { serverVersion: this.serverVersion, contentType, includeSourceDate: false })
        : vfsStreamResult(this.#mediaStorage(), accessPath, { contentType, includeSourceDate: false });
    }
    const pair = isVobSubFormat(requestedFormat) || requestedFormat.toLowerCase() === 'mks' ? vobSubSidecar(stream) : undefined;
    const embedded = !stream.IsExternal || /\.mks$/i.test(stream.Path ?? '') || !!pair;
    const textFallback = !samiDocument && isExternalSubtitleFallback(stream);
    const extraction = this.extraction;
    if ((embedded || textFallback) && !extraction) throw httpError(503, 'Media extraction has not been configured.');
    const identityPath = pair?.index ?? (embedded ? stream.Path || source.Path : stream.Path);
    const accessPath = embedded && !stream.Path ? this.accessPath(source) : this.#sidecarPath(identityPath);
    const companionPath = pair ? this.#sidecarPath(pair.data) : undefined;
    const requested = requestedFormat.toLowerCase() === 'js' ? 'json' : requestedFormat.toLowerCase();
    return new BinaryResult((request, response) => this.#prepareSubtitle(async () => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      request.once('aborted', abort);
      response.once('close', abort);
      if (request.aborted || response.destroyed) abort();
      const readSignal = AbortSignal.any([controller.signal, this.#subtitleOwner.signal]);
      let handle: StorageReadHandle | undefined, failed = false, primary: unknown, cleanupFailed = false;
      try {
        let bytes: Uint8Array, inputFormat = sourceFormat;
        if (extraction && (embedded || textFallback)) {
          const graphical = isPgsFormat(requested) || isVobSubFormat(requested) || requested === 'mks';
          const input = pair && stream.Path === pair.data && companionPath
            ? await resolveVobSubIndex(this.#mediaStorage(), accessPath, companionPath, readSignal) : accessPath;
          const extracted = await extraction.subtitle(source, stream, input, { signal: this.#subtitleOwner.signal, companionPath,
            graphicalRead: graphical ? { range: request.headers.range, ifRange: request.headers['if-range'] } : undefined });
          if (graphical && extracted.representation) {
            checkAbort(readSignal);
            const { interval, length, tag } = extracted.representation;
            response.setHeader('Accept-Ranges', 'bytes');
            response.setHeader('ETag', tag);
            if (interval === 'unsatisfied') {
              response.statusCode = 416;
              response.setHeader('Content-Range', `bytes */${length}`);
            } else if (interval) {
              response.statusCode = 206;
              response.setHeader('Content-Range', `bytes ${interval.first}-${interval.last}/${length}`);
            }
            await BinaryResult.bytes(extracted.bytes, getMimeType('subtitle.' + extracted.format)).send(request, response);
            return;
          }
          bytes = extracted.bytes;
          inputFormat = extracted.format;
        } else {
          handle = await this.#mediaStorage().openRead(accessPath, { signal: readSignal });
          const chunks: Uint8Array[] = [];
          let length = 0;
          for await (const chunk of handle.stream) {
            checkAbort(readSignal);
            length += chunk.length;
            if (length > 32 * 1024 * 1024) throw httpError(413, 'Subtitle exceeds the supported in-memory size.');
            chunks.push(chunk);
          }
          bytes = Buffer.concat(chunks);
        }
        checkAbort(readSignal);
        const passthrough = inputFormat === 'mks' && isVobSubFormat(requested)
          || isPgsFormat(inputFormat) && isPgsFormat(requested);
        const format = passthrough ? inputFormat ?? requested : requested;
        if (samiDocument) bytes = normalizeSamiDocument(bytes);
        else if (stream.IsTextSubtitleStream) bytes = normalizeSubtitleBytes(bytes);
        const text = stream.IsTextSubtitleStream ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) : null;
        if (textFallback && !['srt', 'subrip', 'vtt', 'webvtt', 'json', 'ass', 'ssa', 'ttml'].includes(format)) throw httpError(400, `Unsupported format: ${format}`);
        if (inputFormat !== format && !(inputFormat === 'ssa' && format === 'ass')) {
          if (inputFormat === undefined) throw new TypeError('The subtitle input format is unavailable.');
          const converted = convertSubtitle(text ?? decodeSubtitle(bytes), inputFormat, format, options);
          if (converted === undefined) throw new TypeError('The subtitle conversion did not produce text.');
          // The Native WebVTT writer uses its host's line endings.
          bytes = Buffer.from(format === 'vtt' || format === 'webvtt' ? converted.replaceAll('\r\n', EOL) : converted);
        }
        if (format === 'vtt' && options.addVttTimeMap) {
          const offset = options.vttTimestampMapMpegts ?? defaultVttTimestampMapMpegts;
          bytes = Buffer.from(Buffer.from(bytes).toString('utf8').replace(/^\uFEFF?WEBVTT/u, `WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:${offset},LOCAL:00:00:00.000`));
        }
        checkAbort(controller.signal);
        await BinaryResult.bytes(bytes, getMimeType(`subtitle.${format}`), { knownLength: format !== 'json' }).send(request, response);
      } catch (error) { failed = true; primary = error; }
      finally {
        request.removeListener('aborted', abort); response.removeListener('close', abort);
        try { await handle?.close(); }
        catch (error) {
          if (!failed) throw fault(error, 'Subtitle source cleanup failed.');
          cleanupFailed = true;
          primary = operationFailure([primary, error], 'Subtitle preparation and source cleanup failed.');
        }
      }
      if (failed) {
        const error = fault(primary, 'Subtitle preparation failed.');
        if (textFallback) {
          error.status ??= error.code === 'invalid-subtitle-timeout' ? 400 : 500;
        }
        else if (/^https?:\/\//iu.test(stream.Path ?? '')) {
          error.status ??= 500;
        }
        else if (!controller.signal.aborted && (error.code === 'subtitle-start-failure' || error.code === 'subtitle-timeout'
          || error.code === 'invalid-subtitle-timeout' || error.code === 'cancelled')) error.status ??= 404;
        if (cleanupFailed && controller.signal.aborted) throw error;
        this.extractionError(error, controller.signal);
      }
    }));
  }

  async attachment(itemId: ItemId, mediaSourceId: string, index: number | undefined, { user, signal }: PlaybackAccess = {}) {
    let item: PlaybackItem;
    try { item = await this.library.getItemRecord(itemId, { user, signal }); }
    catch (error) {
      if (failureProperty(error, 'status') !== 404) throw error;
      return notFound();
    }
    const source = (await this.library.getMediaSources(item.Id, { user, signal })).find(source => sourceKey(source) === sourceIdKey(mediaSourceId));
    if (!source) return new HttpResult(404, `MediaSource ${mediaSourceId} not found`);
    const attachment = requireSourceValue(source.MediaAttachments, 'find').find(value => requireSourceValue(value, 'Index').Index === index);
    if (!attachment) return new HttpResult(404, `MediaSource ${mediaSourceId} has no attachment with stream index ${index}`);
    if (attachment.Codec?.toLowerCase() === 'mjpeg') return new HttpResult(404, `Attachment with stream index ${index} can't be extracted for MediaSource ${mediaSourceId}`);
    const extraction = this.extraction;
    if (!extraction) throw httpError(503, 'Media extraction has not been configured.');
    const accessPath = this.accessPath(source);
    return BinaryResult.stream(async (request, response) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      request.once('aborted', abort);
      response.once('close', abort);
      try {
        const result = await extraction.attachment(source, attachment, accessPath, { signal: controller.signal });
        checkAbort(controller.signal);
        const rawMime = attachment.MimeType?.trim() || 'application/octet-stream';
        const baseMime = rawMime.split(';')[0].trim().toLowerCase();
        const safeInline = baseMime === 'application/octet-stream'
          || baseMime.startsWith('font/')
          || baseMime === 'application/x-truetype-font'
          || baseMime === 'application/vnd.ms-opentype'
          || baseMime.startsWith('application/font-')
          || baseMime.startsWith('application/x-font-')
          || ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(baseMime);
        const activeWebMime = ['text/html', 'application/xhtml+xml', 'image/svg+xml', 'text/javascript',
          'application/javascript', 'application/x-javascript', 'text/ecmascript', 'application/ecmascript'].includes(baseMime);
        const contentType = activeWebMime ? 'application/octet-stream' : rawMime;
        const headers: Record<string, string> = { 'X-Content-Type-Options': 'nosniff' };
        if (!safeInline) headers['Content-Disposition'] = 'attachment';
        await BinaryResult.bytes(result.bytes, contentType, { headers }).send(request, response);
      } catch (error) { this.extractionError(error, controller.signal); }
      finally { request.removeListener('aborted', abort); response.removeListener('close', abort); }
    });
  }

  extractionError(error: unknown, signal: AbortSignal) {
    if (signal.aborted) return;
    const failure = fault(error, 'Media extraction failed.');
    failure.status ??= extractionStatuses.get(failure.code) ?? 500;
    throw failure;
  }
}
