export interface ListingsProviderInfo {
  Id?: string | null;
  Type?: string | null;
  Username?: string | null;
  Password?: string | null;
  ListingsId?: string | null;
  Path?: string | null;
  NewsCategories?: readonly (string | null)[] | null;
  SportsCategories?: readonly (string | null)[] | null;
  KidsCategories?: readonly (string | null)[] | null;
  MovieCategories?: readonly (string | null)[] | null;
  PreferredLanguage?: string | null;
}

export interface ListingsRequest {
  signal?: AbortSignal;
}

export interface ListingsArtwork {
  bytes: Buffer;
  mimeType: string;
  contentLength: number | null;
}

export interface ListingsArtworkRequest extends ListingsRequest {
  /** Read the original address once. An optional credential is sent on the first HTTPS request only. */
  download(credential?: string, signal?: AbortSignal): Promise<ListingsArtwork | { status: number; json: unknown }>;
}

export type ListingsDate = string | number | Date;

type Work<Result> = Result | PromiseLike<Result>;
export interface LiveTvListingsProvider {
  type: string;
  name: string;
  /** Name of this provider's own registered HTML resource for the Emby setup wizard. */
  readonly setupPage?: string;
  readonly programEtagPrefix?: string;
  validate(info: ListingsProviderInfo, validateLogin: boolean, validateListings: boolean, options?: ListingsRequest): Work<unknown>;
  getChannels(info: ListingsProviderInfo, options?: ListingsRequest): Work<readonly GuideChannelInfo[]>;
  getPrograms(info: ListingsProviderInfo, channelId: string, startDate: ListingsDate, endDate: ListingsDate,
    options?: ListingsRequest): Work<readonly GuideProgramInfo[]>;
  getLineups(info: ListingsProviderInfo | null, country: string | null, location: string | null, options?: ListingsRequest): Work<readonly object[]>;
  getCountries?(options?: ListingsRequest): Work<Buffer>;
  invalidateCache?(id: string, options?: ListingsRequest): Work<unknown>;
  /** DNS names, including their subdomains, for this provider's guide artwork. */
  readonly artworkHosts?: readonly string[];
  readonly artworkCredential?: string;
  downloadArtwork?(url: string, accounts: readonly ListingsProviderInfo[], options: ListingsArtworkRequest): Work<ListingsArtwork>;
  canDownloadImage?(url: string, options?: ListingsRequest): Work<boolean>;
  reportImageSuccess?(url: string, options?: ListingsRequest): Work<unknown>;
  reportImageFailure?(url: string, error: unknown, options?: ListingsRequest): Work<boolean>;
}

export interface ListingsActivationContext<Options, Provider> {
  getConfiguration(): object;
  options: Options;
  paths: { cachePath?: string | null };
  cachePath?: string;
  logger: { error(error: unknown): unknown; warn?(error: unknown): unknown };
  own?(dispose: () => unknown): unknown;
  onReady?(callback: (capabilities: PluginCapabilities) => unknown): void;
  register(kind: 'listings', extension: Provider): unknown;
  register(kind: 'configurationPage', extension: PluginConfigurationPage): unknown;
}
import type { GuideChannelInfo } from '../library/live-tv-guide-channel.js';
import type { GuideProgramInfo } from '../library/live-tv-guide-program.js';
import type { PluginCapabilities, PluginConfigurationPage } from './plugin-context.js';
