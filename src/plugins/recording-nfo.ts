import { readXml } from '../core/xml.js';

type Strings = readonly (string | null)[] | null;
type ProviderIds = Readonly<Record<string, string | null>> | null;
export interface PluginRecordingMetadata {
  /** UTC timestamp of the publication attempt. */
  readonly createdAt: string;
  readonly series: boolean;
  readonly timer: Readonly<{
    Name?: string | null; EpisodeTitle?: string | null; OfficialRating?: string | null;
    Tags?: Strings; Genres?: Strings; SeriesProviderIds?: ProviderIds;
    IsMovie?: boolean; IsRepeat?: boolean;
  }>;
  readonly program: Readonly<{
    Name?: string | null; Genres?: Strings; PremiereDate?: string | null; Overview?: string | null;
    ProviderIds?: ProviderIds; IndexNumber?: number | null; ParentIndexNumber?: number | null;
    OriginalTitle?: string | null; ProductionYear?: number | null; OfficialRating?: string | null;
    CommunityRating?: number | null; CriticRating?: number | null; Tagline?: string | null; Studios?: Strings;
  }>;
}

export interface PluginRecordingNfo {
  readonly recording: string;
  readonly series?: string;
}

export interface PluginRecordingNfoProvider {
  /** Lowest priority number first. Equal values retain registration order. */
  readonly priority?: number;
  /** Return undefined to leave this recording to the next provider. */
  render(metadata: PluginRecordingMetadata, options: { signal: AbortSignal }):
    PluginRecordingNfo | undefined | PromiseLike<PluginRecordingNfo | undefined>;
}

export interface HostedRecordingNfoProvider {
  readonly priority: number;
  provide(input: PluginRecordingMetadata, signal: AbortSignal | undefined,
    publish: (result: PluginRecordingNfo, signal: AbortSignal) => Promise<void>): Promise<boolean>;
}

function document(value: unknown, root: string): string {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 4 * 1024 * 1024 ||
      readXml(value).name !== root) throw new TypeError('Expected a ' + root + ' recording document.');
  return value;
}

/** Keep both validation and publication inside the owner's activation.
 * The provider never receives the callback, a file handle or a storage path. */
export function hostedRecordingNfoProvider(extension: object, lifetime: AbortSignal, admitted: () => boolean,
  track: (pending: Promise<boolean>) => Promise<boolean>): HostedRecordingNfoProvider {
  const provider = extension as Partial<PluginRecordingNfoProvider>;
  const { render, priority = 0 } = provider;
  if (typeof render !== 'function' || !Number.isSafeInteger(priority)) {
    throw new TypeError('A recording NFO provider requires render and an optional integer priority.');
  }
  const hosted: HostedRecordingNfoProvider = {
    priority,
    provide(input, caller, publish) {
      const signal = caller ? AbortSignal.any([caller, lifetime]) : lifetime;
      return track(Promise.resolve().then(async () => {
        signal.throwIfAborted();
        if (!admitted()) throw new Error('The recording NFO provider is unavailable.');
        const result = await render.call(extension, input, { signal });
        signal.throwIfAborted();
        if (result === undefined) return false;
        if (!result || typeof result !== 'object' || Array.isArray(result)) throw new TypeError('Invalid recording documents.');
        const recording = document(result.recording, input.series ? 'episodedetails' : 'movie');
        const series = result.series;
        if (series !== undefined && !input.series) throw new TypeError('Unexpected series document for a movie.');
        const checked = { recording, ...series !== undefined && { series: document(series, 'tvshow') } };
        signal.throwIfAborted();
        if (!admitted()) throw new Error('The recording NFO provider is unavailable.');
        await publish(checked, signal);
        return true;
      }));
    },
  };
  return Object.freeze(hosted);
}
