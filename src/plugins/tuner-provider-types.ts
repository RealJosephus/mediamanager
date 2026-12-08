import type { StorageFileSystem } from '../storage/files.js';
import type { GuideChannelInfo } from '../library/live-tv-guide-channel.js';
import type { LiveTvCandidate } from '../library/live-tv-media-sources.js';

export interface TunerHostInfo {
  Id: string | null;
  Url: string | null;
  Type: string | null;
  DeviceId?: string | null;
  FriendlyName?: string | null;
  ImportFavoritesOnly?: boolean;
  AllowHWTranscoding?: boolean;
  AllowFmp4TranscodingContainer?: boolean;
  AllowStreamSharing?: boolean;
  FallbackMaxStreamingBitrate?: number;
  EnableStreamLooping?: boolean;
  Source?: string | null;
  TunerCount: number;
  UserAgent?: string | null;
  IgnoreDts?: boolean;
  ReadAtNativeFramerate?: boolean;
}

export interface TunerConfiguration {
  TunerHosts: readonly (TunerHostInfo | null)[] | null;
}

export interface TunerConfigurationService {
  admitRead(): {
    getConfiguration(): Promise<TunerConfiguration | null>;
    release(): void;
  };
}

export type TunerFileSystem = Pick<StorageFileSystem, 'mkdir' | 'readFile' | 'writeFile'>;

export interface TunerServices<Files extends TunerFileSystem> {
  liveTv?: TunerConfigurationService;
  fileSystem?: Files;
  users?: { isLocalNetwork(host: string): boolean };
}

export interface TunerRequest {
  signal?: AbortSignal;
}

export interface TunerStreamRequest extends TunerRequest {
  occupiedTunerHostIds?: readonly (string | null)[];
  source?: unknown;
}

type Work<Result> = Result | PromiseLike<Result>;
export interface LiveTvTunerChannel extends GuideChannelInfo {
  TunerHostId?: string | null;
  TunerChannelId?: string | null;
}
export interface LiveTvTunerLease extends LiveTvCandidate {
  profile?: string;
  tunerHostId: string | null;
  stream?: AsyncIterable<Uint8Array, unknown, unknown>;
  sharing?: { enabled: boolean; retain(options: { signal: AbortSignal }): Work<LiveTvTunerLease> };
  close(): Promise<void>;
}
export interface LiveTvTunerProvider {
  type: string;
  name: string;
  isSupported?: boolean;
  readonly allowedPrivateOrigins?: readonly string[];
  readonly deviceProfiles?: readonly string[];
  validate?(info: TunerHostInfo, options?: TunerRequest): Work<unknown>;
  deleteHostCache?(id: string, options?: TunerRequest): Work<unknown>;
  discoverDevices(duration: number, options?: TunerRequest): Work<readonly TunerHostInfo[]>;
  getChannels(enableCache: boolean, options?: TunerRequest): Work<readonly LiveTvTunerChannel[]>;
  getChannelListing?(enableCache: boolean, options?: TunerRequest): Work<{ channels: readonly LiveTvTunerChannel[]; complete: boolean }>;
  getChannelStreamMediaSources(channelId: string, options?: TunerRequest): Work<readonly LiveTvCandidate[]>;
  getChannelStream(channelId: string, originalStreamId: string | null | undefined, currentLiveStreams: readonly CurrentTunerStream[],
    options: TunerStreamRequest): Work<LiveTvTunerLease>;
}

export interface CurrentTunerStream {
  tunerHostId?: string | null;
  TunerHostId?: string | null;
}

interface TunerLogger {
  error(cause: unknown): unknown;
  warn?(cause: unknown): unknown;
}

type TunerLookupAddress = string | { address: string };
type TunerLookupResult = TunerLookupAddress | readonly TunerLookupAddress[];

export interface TunerOptions {
  cachePath?: string | null;
  fetch?: typeof globalThis.fetch;
  logger?: TunerLogger;
  httpTimeoutMs?: number;
  streamOpenTimeoutMs?: number;
  streamPrimeTimeoutMs?: number;
  lookup?(hostname: string): TunerLookupResult | PromiseLike<TunerLookupResult>;
}

export interface TunerActivationContext<Options extends TunerOptions, Tuner> {
  getConfiguration(): object;
  options: Options;
  paths: { cachePath?: string | null };
  cachePath?: string | null;
  logger: TunerLogger;
  own(dispose: () => unknown): unknown;
  onReady?(callback: (capabilities: PluginCapabilities) => unknown): void;
  register(kind: 'tuner', extension: Tuner): unknown;
}
import type { PluginCapabilities } from './plugin-context.js';
