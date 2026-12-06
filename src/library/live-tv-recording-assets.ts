import { EOL } from 'node:os';
import { escapeXml } from '../core/xml.js';
import { formatInvariantDate } from '../core/invariant-date-format.js';
import { nativeGuid } from '../users/native.js';
import { imagePathApi } from '../metadata/image-assets.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { guideProgramId } from './live-tv-guide-program.js';
import { failureProperty } from '../core/operation-failure.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { NativeItemImage } from './native-item-entity-contracts.js';
import type { LiveTvTimer } from './live-tv-state.js';

type Work<Result> = Result | PromiseLike<Result>;
type RecordingFileSystem = Pick<StorageFileSystem, 'writeFile' | 'mkdir' | 'copyFile'>;
type XmlField = readonly [name: string, value: unknown];
type TextArray = readonly (string | null)[] | null;
type ProviderIds = Readonly<Record<string, string | null>> | ReadonlyMap<string, string | null> | null;
type RecordingTimer = Partial<Pick<LiveTvTimer, 'ProgramId' | 'Tags' | 'Genres' | 'Name' | 'OfficialRating' | 'EpisodeTitle'
  | 'OriginalAirDate' | 'EpisodeNumber' | 'SeasonNumber' | 'IsRepeat' | 'IsMovie' | 'IsSeries'>> & {
  ProviderIds?: ProviderIds;
  SeriesProviderIds?: ProviderIds;
};
interface RecordingAssetProgram {
  Name?: string | null;
  Genres?: TextArray;
  PremiereDate?: string | null;
  Overview?: string | null;
  ProviderIds?: ProviderIds;
  IndexNumber?: number | null;
  ParentIndexNumber?: number | null;
  OriginalTitle?: string | null;
  ProductionYear?: number | null;
  OfficialRating?: string | null;
  CommunityRating?: number | null;
  CriticRating?: number | null;
  Tagline?: string | null;
  Studios?: TextArray;
  IsSeries?: boolean;
  ImageInfos?: readonly NativeItemImage[] | null;
}
interface RecordingAssetLibrary {
  options?: { metadataPath?: string | null; dataPath?: string | null };
  itemCreation: { getItemById(id: string): Work<RecordingAssetProgram | null> };
}
interface DownloadedImage { bytes: Uint8Array; mimeType: string }
export interface RecordingAssetOptions {
  timer: RecordingTimer;
  filename: string;
  seriesPath?: string | null;
  configuration: { SaveRecordingNFO?: boolean | null; SaveRecordingImages?: boolean | null };
  releaseDateFormat?: string | null;
  library: RecordingAssetLibrary;
  fileSystem: RecordingFileSystem;
  downloadImage(url: string, signal?: AbortSignal): Work<DownloadedImage>;
  signal?: AbortSignal;
  onError?(error: unknown): unknown;
}

const text = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;
const allowedLocalImageExtensions = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.tbn', '.svg']);
function withinRoot(root: unknown, candidate: string) {
  if (typeof root !== 'string' || !root.trim()) return false;
  const api = imagePathApi(root);
  const relative = api.relative(api.resolve(root), api.resolve(candidate));
  return relative === '' || relative !== '..' && !relative.startsWith(`..${api.sep}`) && !api.isAbsolute(relative);
}
function trustedLocalImagePath(candidate: unknown, library: RecordingAssetLibrary) {
  if (typeof candidate !== 'string' || !candidate.trim() || candidate.includes('\0')) return false;
  const api = imagePathApi(candidate);
  if (!allowedLocalImageExtensions.has(api.extname(candidate).toLowerCase())) return false;
  const roots = [library?.options?.metadataPath, library?.options?.dataPath].filter(value => typeof value === 'string' && value.trim());
  return !roots.length || roots.some(root => withinRoot(root, candidate));
}
const providerId = (program: ProviderIds | undefined, name: string) => {
  const ids = program ?? {}, entries: readonly (readonly [string, string | null])[] = ids instanceof Map ? [...ids] : Object.entries(ids);
  return entries.find(([key]) => ordinalIgnoreCaseEquals(key, name))?.[1];
};
const hasTag = (timer: RecordingTimer, name: string) => timer.Tags?.some(tag => ordinalIgnoreCaseEquals(tag, name));
const fields = (name: string, values: TextArray | undefined) => (values ?? []).map((value): XmlField => [name, value]);

function nfoDocument(element: string, values: readonly XmlField[]) {
  const declaration = '\ufeff<?xml version="1.0" encoding="utf-8" standalone="yes"?>';
  const body = values.filter(([, value]) => value != null).map(([name, value]) => value === '' ? `  <${name} />`
    : `  <${name}>${escapeXml(value).replaceAll(/\r\n|\r|\n/gu, EOL)}</${name}>`);
  return Buffer.from([declaration, `<${element}>`, ...body, `</${element}>`].join(EOL));
}

async function createNfo(fileSystem: RecordingFileSystem, filename: string, element: string, values: readonly XmlField[]) {
  try { await fileSystem.writeFile(filename, nfoDocument(element, values), { flag: 'wx' }); }
  catch (error) { const code = failureProperty(error, 'code'); if (code !== 'EEXIST' && code !== 'already-exists') throw error; }
}

export async function saveRecordingAssets({ timer, filename, seriesPath, configuration, releaseDateFormat,
  library, fileSystem, downloadImage, signal, onError }: RecordingAssetOptions) {
  if (!configuration.SaveRecordingNFO && !configuration.SaveRecordingImages) return;
  const guide = timer.ProgramId ? await library.itemCreation.getItemById(nativeGuid(guideProgramId(timer.ProgramId))) : null;
  const program: RecordingAssetProgram = guide ??
    { ...timer, PremiereDate: timer.OriginalAirDate, IndexNumber: timer.EpisodeNumber, ParentIndexNumber: timer.SeasonNumber };
  const api = imagePathApi(filename), destination = api.dirname(filename), stem = api.basename(filename, api.extname(filename));
  await fileSystem.mkdir(destination, { recursive: true, signal });
  const sports = hasTag(timer, 'Sports'), kids = hasTag(timer, 'Kids'), news = hasTag(timer, 'News');
  if (configuration.SaveRecordingNFO) {
    const genres = [...(program.Genres ?? [])];
    for (const genre of [sports && 'Sports', kids && 'Kids', kids && 'Children', news && 'News'].filter(value => typeof value === 'string')) {
      if (!genres.some(value => ordinalIgnoreCaseEquals(value, genre))) genres.push(genre);
    }
    if (seriesPath) {
      await fileSystem.mkdir(seriesPath, { recursive: true, signal });
      await createNfo(fileSystem, api.join(seriesPath, 'tvshow.nfo'), 'tvshow', [
        ['id', providerId(timer.SeriesProviderIds, 'Tvdb')], ['imdb_id', providerId(timer.SeriesProviderIds, 'Imdb')],
        ['tmdbid', providerId(timer.SeriesProviderIds, 'Tmdb')], ['zap2itid', providerId(timer.SeriesProviderIds, 'Zap2It')],
        ['title', text(timer.Name)], ['mpaa', text(timer.OfficialRating)], ...fields('genre', timer.Genres),
      ]);
    }
    const now = new Date();
    const premiereDate = program.PremiereDate ?? (seriesPath && !timer.IsRepeat ? now : undefined);
    const airDate = premiereDate && formatInvariantDate(premiereDate, releaseDateFormat ?? 'yyyy-MM-dd', { localTime: true });
    const overview = (program.Overview ?? '').replace(/<[^>]*>/gu, '').replaceAll('&quot;', "'");
    const imdb = providerId(program.ProviderIds, 'Imdb'), tvdb = providerId(program.ProviderIds, 'Tvdb'), tmdb = providerId(program.ProviderIds, 'Tmdb');
    const lock = !seriesPath && (!timer.IsMovie || sports || news) && !imdb && !tvdb && !tmdb;
    const content: XmlField[] = seriesPath ? [
      ['title', text(timer.EpisodeTitle)], ['aired', airDate], ['episode', program.IndexNumber], ['season', program.ParentIndexNumber],
    ] : [['title', text(program.Name)], ['originaltitle', text(program.OriginalTitle)], ['premiered', airDate], ['releasedate', airDate]];
    await createNfo(fileSystem, api.join(destination, stem + '.nfo'), seriesPath ? 'episodedetails' : 'movie', [
      ...content, ['dateadded', now.toISOString().slice(0, 19).replace('T', ' ')], ['year', program.ProductionYear],
      ['mpaa', text(program.OfficialRating)], ['plot', overview], ['rating', program.CommunityRating], ...fields('genre', genres),
      ['collectionnumber', providerId(program.ProviderIds, 'TmdbCollection')], ['id', seriesPath ? undefined : imdb], ['imdbid', imdb],
      ['tvdbid', tvdb], ['tmdbid', tmdb], ['lockdata', lock ? 'true' : undefined], ['criticrating', program.CriticRating],
      ['tagline', text(program.Tagline)], ...fields('studio', program.Studios),
    ]);
  }
  if (!configuration.SaveRecordingImages) return;
  const names = { Primary: 'poster', Thumb: 'landscape', Backdrop: 'fanart', Logo: 'logo' };
  type RecordingImage = NativeItemImage & { Type: keyof typeof names };
  const image = (type: RecordingImage['Type']) => program.ImageInfos?.find((value): value is RecordingImage => value.Type === type);
  const candidates = program.IsSeries ? [image('Thumb') ?? image('Primary')]
    : [image('Primary') ?? image('Thumb'), image('Backdrop'), image('Thumb'), image('Logo')];
  for (const { Type, Path } of new Set(candidates.filter((value): value is RecordingImage & { Path: string } => Boolean(value?.Path)))) {
    signal?.throwIfAborted();
    const base = program.IsSeries ? stem + '-thumb' : names[Type];
    try {
      if (/^https?:\/\//iu.test(Path.trim())) {
        const urls = Path.split('|').map(part => part.trim()).filter(part => /^https?:\/\//iu.test(part));
        let downloaded: DownloadedImage | undefined, lastError: unknown;
        for (const url of urls) {
          signal?.throwIfAborted();
          try { downloaded = await downloadImage(url, signal); break; }
          catch (error) { if (signal?.aborted) throw error; lastError = error; }
        }
        if (!downloaded) throw lastError;
        const { bytes, mimeType } = downloaded;
        const extensions: Record<string, string | undefined> = { 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
        const extension = extensions[mimeType] ?? '.jpg';
        await fileSystem.writeFile(api.join(destination, base + extension), bytes, { signal });
      } else if (trustedLocalImagePath(Path, library)) {
        await fileSystem.copyFile(Path, api.join(destination, base + (imagePathApi(Path).extname(Path) || '.jpg')));
      } else {
        throw Object.assign(new Error('Refusing to copy untrusted local recording image path.'), { code: 'invalid-path', path: Path });
      }
    } catch (error) { onError?.(error); }
  }
}
