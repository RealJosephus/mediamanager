import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { mediaInputIndex } from '../media-execution/input.js';
import { extractStillImage } from '../media-execution/still-image.js';
import { MetadataImageAssets, imagePathApi } from '../metadata/image-assets.js';
import { internalImagePath } from '../metadata/image-paths.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { nativeGuid } from '../users/native.js';
import { dateTicks, idKey } from './records.js';
import type { DomainStore } from '../database/domain-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresRuntimeTables } from '../database/postgres-contracts.js';
import type { ImageAssetStat } from '../metadata/image-assets.js';
import type { StorageTimestamp } from '../storage/contracts.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { ExactInteger } from '../storage/range.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { LibraryOptions, LibraryOptionsMap } from './options.js';
import type { ProbeService } from './probe-service.js';

type Work<Result> = Result | PromiseLike<Result>;
type StillImageOptions = NonNullable<Parameters<typeof extractStillImage>[2]>;
type ChapterSettings = Pick<LibraryOptions, 'EnableChapterImageExtraction' | 'ExtractChapterImagesDuringLibraryScan'>;
type ChapterRow = PostgresRuntimeTables['Chapters'];
interface ChapterItem extends NativeItemEntity {
  RunTimeTicks?: ExactInteger | null;
  VideoType?: string | number | null;
  IsPlaceHolder?: boolean;
  IsShortcut?: boolean;
  DefaultVideoStreamIndex?: number | null;
}
type ChapterVideoStream = NonNullable<StillImageOptions['stream']> & { Index?: number | null };
interface ChapterMediaSource {
  Id?: string | null;
  Container?: string | null;
  Video3DFormat?: string | number | null;
  MediaStreams?: readonly (ChapterVideoStream | null)[] | null;
}
interface ChapterLibrary {
  store: Pick<DomainStore<PostgresDatabase>, 'run' | 'transaction'>;
  getCollectionFolders(item: ChapterItem): Work<readonly Pick<NativeItemEntity, 'Id' | 'Type'>[]>;
  getMediaSources(id: string): Work<readonly ChapterMediaSource[]>;
  options: { libraryOptions?: LibraryOptionsMap; expandPath?(path: string | null): string | null | undefined;
    isActiveRecording?(item: NativeItemEntity): boolean };
}
interface ChapterImagesOptions {
  playback: { library: ChapterLibrary; accessPath(item: ChapterItem): string };
  probe: Pick<ProbeService, 'bridge' | 'mediaEncoder'>;
  fileSystem?: StorageFileSystem;
  applicationPaths: { metadataPath?: string | null };
  getConfiguration(): NonNullable<StillImageOptions['configuration']>;
  onError?(error: unknown): unknown;
}
interface ChapterRefreshOptions {
  signal?: AbortSignal;
  extract?: boolean | null;
  libraryOptions?: ChapterSettings | null;
}

const supportedImage = /\.(?:jpg|jpeg|png|gif|webp|bmp|tiff|tif|avif)$/iu;
const unavailableCodes: ReadonlySet<unknown> = new Set(['ENOENT', 'not-found', 'not-directory', 'permission-denied', 'unmapped-path']);
function unavailable(error: unknown) {
  if (error == null) throw new TypeError(`Cannot read properties of ${error} (reading 'code')`);
  return unavailableCodes.has(failureProperty(error, 'code'));
}
function imageDateModified(value: StorageTimestamp | null | undefined) {
  if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading 'replace')`);
  if (typeof value !== 'string') throw new TypeError('saved.modified.replace is not a function');
  return value.replace('T', ' ').replace(/(?:\.0+)?Z$/u, '');
}
const second = 10000000n;

export class ChapterImages {
  #active = new Map<string, Promise<boolean>>();
  declare readonly assets: MetadataImageAssets;
  declare readonly playback: ChapterImagesOptions['playback'];
  declare readonly probe: ChapterImagesOptions['probe'];
  declare readonly getConfiguration: ChapterImagesOptions['getConfiguration'];
  declare readonly onError: ChapterImagesOptions['onError'];

  constructor({ playback, probe, fileSystem, applicationPaths, getConfiguration, onError }: ChapterImagesOptions) {
    this.assets = new MetadataImageAssets({ fileSystem, get metadataPath() { return applicationPaths.metadataPath; } });
    Object.assign(this, { playback, probe, getConfiguration, onError });
  }

  refresh(item: ChapterItem, options?: ChapterRefreshOptions) {
    const id = nativeGuid(item.Id);
    const previous = this.#active.get(id);
    const operation = (previous?.catch(() => {}) ?? Promise.resolve()).then(() => this.#refresh(item, id, options));
    this.#active.set(id, operation);
    const finish = () => { if (this.#active.get(id) === operation) this.#active.delete(id); };
    operation.then(finish, finish);
    return operation;
  }

  async #refresh(item: ChapterItem, id: string, { signal, extract, libraryOptions }: ChapterRefreshOptions = {}) {
    signal?.throwIfAborted();
    const { library } = this.playback, { store } = library;
    const readChapters = (database: PostgresDatabase) =>
      database.rows('Chapters', { where: { ItemId: id }, orderBy: [{ column: 'ChapterIndex', direction: 'ASC' }] });
    const chapters = await store.run(readChapters, { signal });
    if (!chapters.length || !this.assets.metadataPath) return true;
    const runtime = BigInt(item.RunTimeTicks ?? 0n);
    const timestamp = dateTicks(item.DateModified);
    const root = this.assets.metadataPath;
    const directory = imagePathApi(root).join(internalImagePath(item, root), 'chapters');
    const canExtract = chapters.length === 1 || (chapters.at(-1)!.StartPositionTicks - chapters[0].StartPositionTicks) >= second * BigInt(chapters.length);
    const folders = libraryOptions ? [] : await library.getCollectionFolders(item);
    const folder = folders.find(entry => entry.Type === 'CollectionFolder');
    const configured = library.options.libraryOptions;
    const options = libraryOptions ?? (folder && (configured instanceof Map ? configured.get(idKey(folder.Id)) ?? configured.get(folder.Id) : configured?.[idKey(folder.Id)] ?? configured?.[folder.Id]));
    const enabled = options?.EnableChapterImageExtraction === true;
    if (extract == null) extract = options?.ExtractChapterImagesDuringLibraryScan === true;
    let video: ChapterVideoStream | null | undefined, source: ChapterMediaSource | undefined, virtualPath: string | undefined;
    if (enabled && canExtract && extract && item.Path && !item.IsPlaceHolder && !item.IsShortcut
      && item.IsCompleteMedia !== false && !library.options.isActiveRecording?.(item)
      && (!item.VideoType || item.VideoType === 'VideoFile') && !item.Path.includes('://')) {
      source = (await library.getMediaSources(item.Id)).find(value => idKey(value.Id) === idKey(item.Id));
      video = source?.MediaStreams!.find(stream => stream!.Type === 'Video' && stream!.Index === item.DefaultVideoStreamIndex);
      if (video) virtualPath = this.playback.accessPath(item);
    }
    let entries: Awaited<ReturnType<MetadataImageAssets['list']>>;
    try { entries = await this.assets.list(directory, { signal }); }
    catch (error) { if (!unavailable(error)) throw error; entries = []; }
    const images = new Map(entries.filter(entry => entry.kind === 'file' && supportedImage.test(entry.name))
      .map(entry => [ordinalIgnoreCaseKey(entry.Path), entry]));
    const updates: ({ chapter: ChapterRow } & Pick<ChapterRow, 'ImagePath' | 'ImageDateModified'>)[] = [];
    let success = true;
    for (const chapter of chapters) {
      signal?.throwIfAborted();
      if (chapter.StartPositionTicks >= runtime) break;
      const filename = imagePathApi(directory).join(directory, `${timestamp}_${chapter.StartPositionTicks}.jpg`);
      let saved: ImageAssetStat | undefined = images.get(ordinalIgnoreCaseKey(filename));
      if (!saved && video) {
        const offset = chapter.StartPositionTicks === 0n ? runtime < 15n * second ? runtime : 15n * second : chapter.StartPositionTicks;
        try {
          const lease = await this.probe.bridge.lease(virtualPath!, { signal, expiresInMs: 60000 + 2 * Math.max(this.getConfiguration().ImageExtractionTimeoutMs ?? 0, 20000) });
          const bytes = await withCleanup(() => extractStillImage(this.probe.mediaEncoder, lease.url, { container: source!.Container,
            stream: video, imageIndex: mediaInputIndex(source!, video!), stereo: source!.Video3DFormat, offset, configuration: this.getConfiguration(), signal }), [lease.release], 'Chapter extraction failed.');
          saved = await this.assets.write(filename, bytes, { signal });
        } catch (error) {
          if (signal?.aborted) throw error;
          this.onError?.(error); success = false; break;
        }
      }
      const original = chapter.ImagePath;
      if (enabled && saved && ordinalIgnoreCaseKey(original ?? '') !== ordinalIgnoreCaseKey(filename)) {
        updates.push({ chapter, ImagePath: filename, ImageDateModified: imageDateModified(saved.modified) });
      } else if (original && (!saved || !enabled)) updates.push({ chapter, ImagePath: null, ImageDateModified: chapter.ImageDateModified });
    }
    const retained = new Set(chapters.map(chapter => ordinalIgnoreCaseKey(chapter.ImagePath ?? '')));
    const expand = library.options.expandPath ?? (value => value);
    if (updates.length) {
      const committed = await store.transaction(async database => {
        const [row] = await database.rows('BaseItems', { where: { Id: id }, columns: ['Path', 'DateModified'] });
        if (!row || expand(row.Path) !== expand(item.Path) || dateTicks(row.DateModified) !== timestamp) return false;
        const current = await readChapters(database);
        if (current.length !== chapters.length || current.some((entry, index) => entry.StartPositionTicks !== chapters[index].StartPositionTicks
          || entry.ImagePath !== chapters[index].ImagePath)) return false;
        for (const { chapter, ImagePath, ImageDateModified } of updates) {
          await database.updateWhere('Chapters', { ItemId: id, ChapterIndex: chapter.ChapterIndex }, { ImagePath, ImageDateModified });
          chapter.ImagePath = ImagePath;
        }
        return true;
      }, { signal });
      if (!committed) return success;
      retained.clear();
      for (const chapter of chapters) retained.add(ordinalIgnoreCaseKey(chapter.ImagePath ?? ''));
    }
    for (const [key, entry] of images) if (!retained.has(key)) {
      try { await this.assets.delete(entry.Path, { signal }); }
      catch (error) { if (signal?.aborted) throw error; if (!unavailable(error)) this.onError?.(error); }
    }
    return success;
  }
}
