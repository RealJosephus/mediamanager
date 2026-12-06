import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { fillMissingEpisodeNumbersFromPath, type EpisodeNamingContext, type NumberedEpisode } from './episode-naming.js';
import type { MetadataLogger } from './contracts.js';

const episodeSourceTypes: ReadonlySet<unknown> = new Set(['Library', 'LiveTV', 0, 2, undefined, null]);
interface EmbeddedEpisode extends NumberedEpisode {
  IsLocked?: boolean;
  SourceType?: string | number | null;
  Container?: string | null;
  SeriesName?: string | null;
}
interface EmbeddedEpisodeInfo { ParentIndexNumber?: number | null; IndexNumber?: number | null; ShowName?: string | null }
type EpisodeRefreshContext<Item extends EmbeddedEpisode> = EpisodeNamingContext<Item> & { libraryOptions: { EnableEmbeddedEpisodeInfos?: boolean } };
interface EpisodeRefreshOptions<Context> {
  replaceAllMetadata?: boolean;
  probe?: { readMediaInfo(loaded: Context): EmbeddedEpisodeInfo | PromiseLike<EmbeddedEpisodeInfo> };
  logger?: MetadataLogger;
}

export async function beforeEpisodeMetadataRefresh<Item extends EmbeddedEpisode, Context extends EpisodeRefreshContext<Item>>(item: Item, loaded: Context,
  { replaceAllMetadata = false, probe, logger = { error() {} } }: EpisodeRefreshOptions<Context> = {}) {
  if (item.IsLocked || !episodeSourceTypes.has(item.SourceType)) return false;
  if (loaded.libraryOptions.EnableEmbeddedEpisodeInfos && ordinalIgnoreCaseEquals(item.Container, 'mp4')) {
    try {
      if (!probe) throw new Error('Embedded episode information requires a configured probe service.');
      // The native hook ignores the request token and does not persist media
      // streams, timestamps or technical fields while reading these tags.
      const info = await probe.readMediaInfo(loaded);
      if (info.ParentIndexNumber != null && info.ParentIndexNumber > 0) item.ParentIndexNumber = info.ParentIndexNumber;
      if (info.IndexNumber != null && info.IndexNumber > 0) item.IndexNumber = info.IndexNumber;
      if (info.ShowName != null && info.ShowName !== '') item.SeriesName = info.ShowName;
    } catch (error) { logger.error(error, 'Error reading the episode information with ffprobe'); }
  }
  try { return fillMissingEpisodeNumbersFromPath(item, loaded, replaceAllMetadata); }
  catch (error) { logger.error(error, 'Error in FillMissingEpisodeNumbersFromPath'); return false; }
}
