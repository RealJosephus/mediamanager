import type { HostedRecordingNfoProvider, PluginRecordingMetadata } from '../plugins/recording-nfo.js';
import { nativeGuid } from '../users/native.js';
import { imagePathApi } from '../metadata/image-assets.js';
import { guideProgramId } from './live-tv-guide-program.js';
import { failureProperty } from '../core/operation-failure.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { NativeItemImage } from './native-item-entity-contracts.js';
import type { LiveTvTimer } from './live-tv-state.js';

type Work<Result> = Result | PromiseLike<Result>;
type RecordingFileSystem = Pick<StorageFileSystem, 'writeFile' | 'mkdir' | 'copyFile'>;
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
  recordingNfo?: readonly HostedRecordingNfoProvider[];
  library: RecordingAssetLibrary;
  fileSystem: RecordingFileSystem;
  downloadImage(url: string, signal?: AbortSignal): Work<DownloadedImage>;
  signal?: AbortSignal;
  onError?(error: unknown): unknown;
}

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
function recordingMetadata(timer: RecordingTimer, program: RecordingAssetProgram, series: boolean): PluginRecordingMetadata {
  // Native guide rows and timers can also hold paths, image URLs and
  // scheduling state. Project only the fields needed for publication.
  const strings = (values: TextArray | undefined) => values && Object.freeze([...values]);
  const ids = (values: ProviderIds | undefined) => values && Object.freeze(
    Object.fromEntries(values instanceof Map ? values : Object.entries(values)));
  return Object.freeze({
    series, createdAt: new Date().toISOString(),
    timer: Object.freeze({
      Name: timer.Name, EpisodeTitle: timer.EpisodeTitle, OfficialRating: timer.OfficialRating,
      IsMovie: timer.IsMovie, IsRepeat: timer.IsRepeat, Tags: strings(timer.Tags), Genres: strings(timer.Genres),
      SeriesProviderIds: ids(timer.SeriesProviderIds),
    }),
    program: Object.freeze({
      Name: program.Name, Genres: strings(program.Genres), PremiereDate: program.PremiereDate, Overview: program.Overview,
      ProviderIds: ids(program.ProviderIds), IndexNumber: program.IndexNumber, ParentIndexNumber: program.ParentIndexNumber,
      OriginalTitle: program.OriginalTitle, ProductionYear: program.ProductionYear, OfficialRating: program.OfficialRating,
      CommunityRating: program.CommunityRating, CriticRating: program.CriticRating, Tagline: program.Tagline, Studios: strings(program.Studios),
    }),
  });
}

async function createSidecar(fileSystem: RecordingFileSystem, filename: string, xml: string, signal: AbortSignal) {
  signal.throwIfAborted();
  try { await fileSystem.writeFile(filename, Buffer.from(xml), { flag: 'wx', signal }); }
  catch (error) { const code = failureProperty(error, 'code'); if (code !== 'EEXIST' && code !== 'already-exists') throw error; }
}

export async function saveRecordingAssets({ timer, filename, seriesPath, configuration, recordingNfo = [],
  library, fileSystem, downloadImage, signal, onError }: RecordingAssetOptions) {
  const publishNfo = configuration.SaveRecordingNFO && recordingNfo.length > 0;
  if (!publishNfo && !configuration.SaveRecordingImages) return;
  signal?.throwIfAborted();
  const guide = timer.ProgramId ? await library.itemCreation.getItemById(nativeGuid(guideProgramId(timer.ProgramId))) : null;
  const program: RecordingAssetProgram = guide ??
    { ...timer, PremiereDate: timer.OriginalAirDate, IndexNumber: timer.EpisodeNumber, ParentIndexNumber: timer.SeasonNumber };
  const api = imagePathApi(filename), destination = api.dirname(filename), stem = api.basename(filename, api.extname(filename));
  await fileSystem.mkdir(destination, { recursive: true, signal });
  if (publishNfo) {
    const input = recordingMetadata(timer, program, !!seriesPath);
    for (const owner of [...recordingNfo].sort((a, b) => a.priority - b.priority)) {
      if (await owner.provide(input, signal, async (documents, active) => {
        if (seriesPath && documents.series) {
          await fileSystem.mkdir(seriesPath, { recursive: true, signal: active });
          await createSidecar(fileSystem, api.join(seriesPath, 'tvshow.nfo'), documents.series, active);
        }
        await createSidecar(fileSystem, api.join(destination, stem + '.nfo'), documents.recording, active);
      })) break;
    }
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
