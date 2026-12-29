import type { LyricExtension } from '../lyrics/contract.js';
import type { MetadataExtension } from '../metadata/registry.js';
import type { SubtitleExtension } from '../playback/remote-subtitles.js';
import type { StorageExtension } from '../storage-bootstrap.js';
import type { StorageAdapter, StorageFactoryContext } from '../storage/contracts.js';
import type { SegmentProvider } from '../tasks/provider-tasks.js';
import type { ScheduledTaskWorkerOptions } from '../tasks/refresh-library-task.js';
import type { ScheduledTaskManager } from '../tasks/scheduled-task-manager.js';
import type { AuthorizationPolicy } from '../users/authentication-service.js';
import type { ChannelProvider } from './live-tv-contract.js';
import type { LiveTvListingsProvider } from './listings-provider-types.js';
import type { PluginMetadataContextProvider } from './metadata-context.js';
import type { PluginConfigurationPage } from './plugin-context.js';
import type { PluginSimilarItem, PluginSimilarProvider } from './similar-provider.js';
import type { PluginSearchProvider } from './search-provider.js';
import type { PluginRecordingNfoProvider } from './recording-nfo.js';
import type { PluginLocalImageProvider } from '../metadata/local-images.js';
import type { PluginItemResolver } from './item-resolver.js';
import type { PluginPlaybackObserver } from './playback-observer.js';
import type { PluginLibraryObserver } from './library-observer.js';
import type { PluginAuthenticationProvider, PluginPasswordResetProvider } from './account-provider.js';
import type { LiveTvTunerProvider } from './tuner-provider-types.js';

type Work<T> = T | PromiseLike<T>;
export interface PluginRouteContext {
  readonly auth: {
    readonly IsAuthenticated: boolean;
    readonly UserId?: string;
    readonly IsApiKey?: boolean;
    readonly IsAdministrator?: boolean;
  };
  readonly params: Readonly<Record<string, string | undefined>>;
  readonly query: URLSearchParams;
  readonly body: unknown;
  readonly embyPath: boolean;
  readonly embyClient: boolean;
  readonly remoteEndPoint: string | null;
  readonly signal: AbortSignal;
}

export const pluginRouteMethods = Object.freeze(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const);

export interface PluginRouteReply {
  /** Return a JSON result with an explicit success or error status. */
  json(status: number, body: unknown): unknown;
  noContent(): unknown;
  /** Read an authorized resource. The optional revision includes state omitted from the public projection. */
  snapshot(resource: string, body: unknown, revision?: unknown): unknown;
  /** Call inside the mutation lock, before changing an existing resource. */
  checkRevision(resource: string, current: unknown, options?: { requireMatch?: boolean }): void;
}

export interface PluginRouteExtension {
  method: typeof pluginRouteMethods[number];
  path: string;
  policy?: AuthorizationPolicy | readonly [AuthorizationPolicy, ...AuthorizationPolicy[]];
  body?: boolean;
  handle(context: PluginRouteContext, reply: PluginRouteReply): unknown;
}

export interface PluginIntroReference { ItemId?: string | null; Path?: string | null }
export interface PluginIntroProvider {
  getIntros(item: PluginSimilarItem, options: {
    user: { readonly Id: string; readonly Name?: string | null } | null; signal: AbortSignal;
  }): Work<Iterable<PluginIntroReference>>;
}

export type PluginTaskOptions = Pick<ScheduledTaskWorkerOptions, 'localization' | 'onError' | 'programDataPath'
  | 'configurationDirectoryPath' | 'dataPath' | 'pluginAdmission'>;
export interface PluginTaskExtension {
  create(options: PluginTaskOptions): ReturnType<Parameters<ScheduledTaskManager['register']>[0]['create']>;
}

export interface PluginStorageExtension extends Omit<StorageExtension, 'create'> {
  create(config: unknown, options: StorageFactoryContext): Work<StorageAdapter>;
}

/** Registration inputs. The host can return a different, owned representation
 * to consumers, for instance an asynchronous live TV lease. */
export interface PluginExtensionMap {
  authentication: PluginAuthenticationProvider;
  passwordReset: PluginPasswordResetProvider;
  configurationPage: PluginConfigurationPage;
  context: PluginMetadataContextProvider;
  similar: PluginSimilarProvider;
  search: PluginSearchProvider;
  metadata: MetadataExtension;
  recordingNfo: PluginRecordingNfoProvider;
  localImage: PluginLocalImageProvider;
  itemResolver: PluginItemResolver;
  playbackObserver: PluginPlaybackObserver;
  libraryObserver: PluginLibraryObserver;
  intro: PluginIntroProvider;
  mediaSegment: SegmentProvider;
  route: PluginRouteExtension;
  storage: PluginStorageExtension;
  subtitle: SubtitleExtension;
  lyric: LyricExtension;
  task: PluginTaskExtension;
  listings: LiveTvListingsProvider;
  tuner: LiveTvTunerProvider;
  channel: ChannelProvider;
}
