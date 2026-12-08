import path from 'node:path';
import model from './configuration-model.json' with { type:'json' };
import { nativeConfiguration } from '@mediamanager/plugin-sdk/configuration';
import { TmdbClient } from './client.js';
import { createTmdbPlugin } from './plugin.js';
import { createTmdbSeriesSimilarProvider, createTmdbMovieSimilarProvider } from './similar.js';
import { TmdbMissingEpisodeLifecycleHost } from './missing-episode-lifecycle.js';
import { TmdbUpcomingEpisodesMaintenance } from './upcoming-episodes.js';
import { TmdbUpcomingEpisodesTaskWorker } from './task.js';
import { tmdbFields } from './remote.js';
import type { PluginCapabilities } from '@mediamanager/plugin-sdk/plugin-context';
import type { ScheduledTaskWorkerOptions } from '@mediamanager/plugin-sdk/tasks/refresh-library-task';
import type { TmdbClientOptions } from './client.js';
import type { TmdbMissingEpisodeHostOptions } from './missing-episode-lifecycle.js';
import type { TmdbUpcomingOptions } from './upcoming-episodes.js';
import type { TmdbLogger } from './provider-types.js';

interface TmdbActivationContext {
  paths: { programDataPath?: string | null };
  options?: TmdbClientOptions;
  cachePath?: string | null;
  logger: Pick<TmdbLogger, 'warn'> & { error(error: unknown, detail?: unknown): unknown };
  getConfiguration(): unknown;
  readLegacyPluginConfiguration?(filename: string): string | null;
  own(cleanup: () => unknown): unknown;
  onReady?(callback: (capabilities: PluginCapabilities) => unknown): void;
  register(kind: 'metadata', extension: ReturnType<typeof createTmdbPlugin>): unknown;
  register(kind: 'similar', extension: ReturnType<typeof createTmdbSeriesSimilarProvider> & { cachePath?: string | null }): unknown;
  register(kind: 'route', extension: { method: 'GET'; path: string; handle(request: { signal?: AbortSignal }): unknown }): unknown;
  register(kind: 'task', extension: { create(options: ScheduledTaskWorkerOptions): TmdbUpcomingEpisodesTaskWorker }): unknown;
}

export const configurationCodec = nativeConfiguration(model, 'tmdb');
export const validateConfiguration = (values: unknown) => configurationCodec.validate(values);
export async function activate(context: TmdbActivationContext) {
  const filename = context.readLegacyPluginConfiguration
    ? context.readLegacyPluginConfiguration('Jellyfin.Plugin.Tmdb.xml')
    : (context.paths.programDataPath && path.join(context.paths.programDataPath, 'plugins', 'configurations', 'Jellyfin.Plugin.Tmdb.xml'));
  const loaded = await configurationCodec.load(filename, { rewriteValid: false, onError: context.logger.error });
  const configuration = configurationCodec.validate(context.getConfiguration(), loaded ?? {});
  const client = new TmdbClient({ ...context.options, configuration }); context.own(() => client.close());
  for (const create of [createTmdbSeriesSimilarProvider, createTmdbMovieSimilarProvider]) {
    await context.register('similar', { ...create({ client, logger: context.logger }), cachePath: context.cachePath });
  }
  await context.register('route', { method: 'GET', path: '/Tmdb/ClientConfiguration', async handle({ signal }) {
    try {
      const rawImages = tmdbFields(await client.getClientConfiguration({ signal })).images; if (rawImages == null) return null;
      const images = tmdbFields(rawImages);
      return { BackdropSizes: images.backdrop_sizes, BaseUrl: images.base_url, LogoSizes: images.logo_sizes, PosterSizes: images.poster_sizes,
        ProfileSizes: images.profile_sizes, SecureBaseUrl: images.secure_base_url, StillSizes: images.still_sizes };
    } catch (cause) { throw new Error('TMDB client configuration request failed.', { cause }); }
  } });
  context.onReady?.(async capabilities => {
    const seriesLifecycle = capabilities.seriesLifecycle as TmdbMissingEpisodeHostOptions['seriesLifecycle'] | null | undefined;
    const itemCreation = capabilities.itemCreation as TmdbMissingEpisodeHostOptions['itemCreation'];
    const loadContext = capabilities.loadContext as TmdbMissingEpisodeHostOptions['loadContext'];
    const metadataUpdates = capabilities.metadataUpdates as TmdbMissingEpisodeHostOptions['updates'];
    const metadataImages = capabilities.metadataImages as TmdbMissingEpisodeHostOptions['images'];
    const metadata = capabilities.metadata as { refreshSeasonWithLiveSeries: TmdbMissingEpisodeHostOptions['refreshSeason'] } | null | undefined;
    const library = capabilities.library as TmdbUpcomingOptions['library'];
    const lifecycle = seriesLifecycle && new TmdbMissingEpisodeLifecycleHost({
      seriesLifecycle, itemCreation, loadContext, updates: metadataUpdates,
      images: metadataImages, refreshSeason: (...args) => {
        if (metadata == null) throw new TypeError(`Cannot read properties of ${metadata} (reading 'refreshSeasonWithLiveSeries')`);
        return metadata.refreshSeasonWithLiveSeries(...args);
      }, logger: context.logger,
    });
    if (metadata) await context.register('metadata', createTmdbPlugin({ client, lifecycle }));
    if (lifecycle && capabilities.folderValidationEnabled) {
      const maintenance = new TmdbUpcomingEpisodesMaintenance({ library, lifecycle, configuration, onError: context.logger.error });
      await context.register('task', { create: options => new TmdbUpcomingEpisodesTaskWorker({ ...options, maintenance, configuration }) });
    }
  });
  return { configuration, fields: configurationCodec.fields };
}
