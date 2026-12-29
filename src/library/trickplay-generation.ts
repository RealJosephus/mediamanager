import { randomUUID } from 'node:crypto';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { jpegHeaderDimensions, MAX_JPEG_INPUT_BYTES } from '../images/jpeg-codec/index.js';
import { assertImageDimensions } from '../images/options.js';
import { stripCanvasColorProfile } from '../images/renderer.js';
import { extractTrickplayFrames } from '../media-execution/trickplay.js';
import { mediaInputIndex } from '../media-execution/input.js';
import { imagePathApi } from '../metadata/image-assets.js';
import { trickplayDirectory } from '../playback/trickplay.js';
import { nativeGuid } from '../users/native.js';
import { dateTicks, idKey, VIDEO_TYPES } from './records.js';
import type { Canvas } from '@napi-rs/canvas';
import type { ServerConfigurationValues, TrickplayConfiguration } from '../core/server-configuration-store.js';
import type { DomainStore } from '../database/domain-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { TrickplayInfoRow } from '../playback/trickplay.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { ExactInteger } from '../storage/range.js';
import type { MediaStreamProjection } from './media-streams.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { LibraryOptions, LibraryOptionsMap } from './options.js';
import type { ProbeService } from './probe-service.js';

type Work<Result> = Result | PromiseLike<Result>;
type TrickplayFolderOptions = Pick<LibraryOptions, 'EnableTrickplayImageExtraction' | 'SaveTrickplayWithMedia'>;
type TrickplayStore = Pick<DomainStore<PostgresDatabase>, 'run' | 'runDetached' | 'transaction' | 'serializeWrites'>;
interface TrickplayItem extends NativeItemEntity {
  RunTimeTicks?: ExactInteger | null;
  VideoType?: string | number | null;
  IsPlaceHolder?: boolean;
  IsShortcut?: boolean;
}
type TrickplayStream = Omit<MediaStreamProjection, 'Index' | 'Type'> & {
  Type?: string | number | null;
  Index?: number | null;
  IsAttachedPic?: boolean | null;
};
type TrickplayVideo = TrickplayStream & { Type: 'Video' };
interface TrickplaySource {
  Id?: string | null;
  VideoType?: string | number | null;
  MediaStreams?: readonly (TrickplayStream | null)[] | null;
}
interface TrickplayGenerationOptions {
  playback: {
    library: {
      store: TrickplayStore;
      options: { dataPath?: string | null; libraryOptions?: LibraryOptionsMap; expandPath?(path: string | null): string | null | undefined;
        isActiveRecording?(item: NativeItemEntity): boolean };
      getCollectionFolders(item: TrickplayItem): Work<readonly Pick<NativeItemEntity, 'Id' | 'Type'>[]>;
      getMediaSources(id: string): Work<readonly TrickplaySource[]>;
    };
    accessPath(item: TrickplayItem): string;
  };
  probe: Pick<ProbeService, 'bridge' | 'mediaEncoder'>;
  fileSystem: StorageFileSystem;
  previewMediaFiles?: StorageFileSystem;
  getConfiguration(): Pick<ServerConfigurationValues, 'TrickplayOptions' | 'ImageExtractionTimeoutMs'>;
  onError?(error: unknown): unknown;
}
interface TrickplayRefreshOptions {
  replace?: boolean;
  libraryOptions?: TrickplayFolderOptions | null;
  signal?: AbortSignal;
}
interface ActiveTrickplay {
  controller: AbortController;
  promise: Promise<void>;
  waiters: number;
  settled: boolean;
}
interface TrickplayFile { name: string; isFile(): boolean }
interface StagedLayout { folder: string; info: TrickplayInfoRow }

const missingCodes: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR', 'not-found', 'not-directory']);
const copyFallbackCodes: ReadonlySet<unknown> = new Set(['EXDEV', 'ENOTSUP', 'EEXIST', 'ENOTEMPTY', 'not-supported']);
function fileErrorCode(error: unknown) {
  if (error == null) throw new TypeError(`Cannot read properties of ${error} (reading 'code')`);
  return failureProperty(error, 'code');
}
const missing = (error: unknown) => missingCodes.has(fileErrorCode(error));
const layoutName = ({ Width, TileWidth, TileHeight }: Pick<TrickplayInfoRow, 'Width' | 'TileWidth' | 'TileHeight'>) => `${Width} - ${TileWidth}x${TileHeight}`;
const bandwidth = (bytes: number, { TileWidth, TileHeight, Interval }: Pick<TrickplayInfoRow, 'TileWidth' | 'TileHeight' | 'Interval'>) =>
  Math.ceil(bytes * 8000 / TileWidth / TileHeight / Interval);
const roundEven = (value: number) => { const floor = Math.floor(value); return value - floor === 0.5 ? floor + floor % 2 : Math.round(value); };
const eligible = (item: TrickplayItem, interval: number | undefined, options: TrickplayGenerationOptions['playback']['library']['options']): interval is number =>
  Number.isSafeInteger(interval) && BigInt(item.RunTimeTicks ?? 0) >= BigInt(interval!) * 10000n
  && Boolean(item.Path && !item.Path.includes('://') && !item.IsPlaceHolder && !item.IsShortcut && (!item.VideoType || item.VideoType === 'VideoFile'))
  && item.IsCompleteMedia !== false && !options.isActiveRecording?.(item);
const isTrickplayVideo = (stream: TrickplayStream | null): stream is TrickplayVideo => stream?.Type === 'Video' && !stream.IsAttachedPic;

function abortReason(signal?: AbortSignal): unknown {
  if (signal?.reason !== undefined) return signal.reason;
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

export class TrickplayGeneration {
  #active = new Map<string, ActiveTrickplay>();
  #lifetime = new AbortController();
  #tail: Promise<unknown> = Promise.resolve();
  declare readonly playback: TrickplayGenerationOptions['playback'];
  declare readonly probe: TrickplayGenerationOptions['probe'];
  declare readonly fileSystem: StorageFileSystem;
  declare readonly previewMediaFiles: StorageFileSystem;
  declare readonly getConfiguration: TrickplayGenerationOptions['getConfiguration'];
  declare readonly onError: TrickplayGenerationOptions['onError'];

  constructor({ playback, probe, fileSystem, previewMediaFiles = fileSystem, getConfiguration, onError }: TrickplayGenerationOptions) {
    Object.assign(this, { playback, probe, fileSystem, previewMediaFiles, getConfiguration, onError });
  }

  refresh(item: TrickplayItem, { replace = false, libraryOptions, signal }: TrickplayRefreshOptions = {}): Promise<void> {
    if (!VIDEO_TYPES.has(item.Type)) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (this.#lifetime.signal.aborted) return Promise.reject(abortReason(this.#lifetime.signal));
    const id = nativeGuid(item.Id);
    let entry = !replace ? this.#active.get(id) : null;
    if (entry?.controller.signal.aborted) entry = null;
    if (!entry) {
      const controller = new AbortController();
      const promise = this.#serialize(
        active => this.#refresh(item, id, { replace, libraryOptions, signal: active }),
        controller.signal
      );
      const active: ActiveTrickplay = { controller, promise, waiters: 0, settled: false };
      entry = active;
      this.#active.set(id, active);
      const finish = () => {
        active.settled = true;
        if (this.#active.get(id) === active) this.#active.delete(id);
      };
      promise.then(finish, finish);
    }
    entry.waiters++;
    if (!signal) {
      return entry.promise.finally(() => { entry.waiters = Math.max(0, entry.waiters - 1); });
    }
    return new Promise((resolve, reject) => {
      let detached = false;
      const detach = () => {
        if (detached) return;
        detached = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
      };
      const onAbort = () => {
        if (detached) return;
        detach();
        const reason = abortReason(signal);
        if (!entry.settled && entry.waiters === 0) entry.controller.abort(reason);
        reject(reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        value => {
          if (detached) return;
          detach();
          resolve(value);
        },
        error => {
          if (detached) return;
          detach();
          reject(error);
        }
      );
    });
  }

  move(item: TrickplayItem, { signal }: { signal?: AbortSignal } = {}) {
    if (!VIDEO_TYPES.has(item.Type)) return Promise.resolve();
    return this.#serialize(active => this.#move(item, active), signal);
  }

  #serialize<Result>(operation: (signal: AbortSignal) => Work<Result>, signal?: AbortSignal): Promise<Result> {
    const combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
    if (combined.aborted) return Promise.reject(abortReason(combined));
    const previous = this.#tail;
    let started = false;
    const caller = Promise.withResolvers<Result>();
    const onAbort = () => {
      if (!started) caller.reject(abortReason(combined));
    };
    combined.addEventListener('abort', onAbort, { once: true });
    const work = previous.then(() => {
      combined.removeEventListener('abort', onAbort);
      if (combined.aborted) {
        caller.reject(abortReason(combined));
        return;
      }
      started = true;
      return Promise.resolve()
        .then(() => this.playback.library.store.runDetached(() => operation(combined)))
        .then(
          value => { caller.resolve(value); return value; },
          error => { caller.reject(error); }
        );
    });
    this.#tail = work.catch(() => {});
    return caller.promise;
  }

  close() { this.#lifetime.abort(); return this.#tail; }

  #entries(files: StorageFileSystem, directory: string, signal: AbortSignal, withFileTypes: true): Promise<TrickplayFile[]>;
  #entries(files: StorageFileSystem, directory: string, signal: AbortSignal, withFileTypes?: false): Promise<string[]>;
  async #entries(files: StorageFileSystem, directory: string, signal: AbortSignal, withFileTypes = false): Promise<TrickplayFile[] | string[]> {
    try { return await files.readdir(directory, { signal, withFileTypes }); }
    catch (error) { if (!missing(error)) throw error; return []; }
  }

  async #tiles(files: StorageFileSystem, folder: string, signal: AbortSignal) {
    return (await this.#entries(files, folder, signal, true)).filter(entry => entry.isFile() && /\.jpg$/iu.test(entry.name));
  }

  async #discover(fileSystem: StorageFileSystem, alternateFiles: StorageFileSystem,
    directory: string, alternate: string | undefined, id: string, runtime: bigint, configuredInterval: number,
    known: Map<number, TrickplayInfoRow>, signal: AbortSignal) {
    const api = imagePathApi(directory), store = this.playback.library.store;
    const orphaned: number[] = [];
    for (const [width, info] of known) {
      const layout = layoutName(info);
      if ((await this.#tiles(fileSystem, api.join(directory, layout), signal)).length) continue;
      if (alternate && (await this.#tiles(alternateFiles, imagePathApi(alternate).join(alternate, layout), signal)).length) continue;
      orphaned.push(width);
    }
    if (orphaned.length) {
      await store.transaction(async database => {
        for (const Width of orphaned) await database.delete('TrickplayInfos', { ItemId: id, Width });
      }, { signal });
      for (const width of orphaned) known.delete(width);
    }
    for (const name of await this.#entries(fileSystem, directory, signal)) {
      const match = /^(\d+) - (\d+)x(\d+)$/u.exec(name);
      if (!match) continue;
      const [Width, TileWidth, TileHeight] = match.slice(1).map(Number);
      if (!Width || !TileWidth || !TileHeight || known.has(Width) || ![Width, TileWidth, TileHeight].every(value => Number.isSafeInteger(value))) continue;
      const folder = api.join(directory, name);
      const files = (await this.#tiles(fileSystem, folder, signal)).map(entry => entry.name);
      const names = new Set(files);
      if (!files.length || !files.every((_, index) => names.has(index + '.jpg'))) continue;
      let first;
      try {
        assertImageDimensions(Width * TileWidth, TileHeight);
        const bytes = await fileSystem.readFile(api.join(folder, '0.jpg'), { signal, maxBytes: MAX_JPEG_INPUT_BYTES });
        first = jpegHeaderDimensions(bytes);
        if (!first || first.width < Width || first.width > Width * TileWidth || !first.height) continue;
        assertImageDimensions(first.width, Math.ceil(first.height / TileHeight) * TileHeight);
      } catch (error) {
        if (signal.aborted || !(error instanceof RangeError)) throw error;
        this.onError?.(error);
        continue;
      }
      const capacity = TileWidth * TileHeight;
      const maximum = files.length * capacity, minimum = files.length > 1 ? (files.length - 1) * capacity + 1 : 1;
      const milliseconds = Number(runtime / 10000n);
      const lower = Math.max(1000, Math.ceil(milliseconds / maximum));
      const upper = Math.max(lower, Math.floor(milliseconds / minimum));
      const Interval = configuredInterval >= lower && configuredInterval <= upper ? configuredInterval
        : Math.min(upper, Math.max(lower, 1000 * roundEven((lower + upper) / 2000)));
      const ThumbnailCount = Math.max(minimum, Math.min(maximum, roundEven(milliseconds / Interval)));
      if (Interval > 2147483647 || ThumbnailCount > 2147483647) continue;
      const info = { ItemId: id, Width, Height: Math.max(1, Math.ceil(first.height / TileHeight)), TileWidth, TileHeight, Interval, ThumbnailCount, Bandwidth: 0 };
      for (const file of files) {
        const size = (await fileSystem.stat(api.join(folder, file), { bigint: true })).size;
        info.Bandwidth = Math.max(info.Bandwidth, bandwidth(Number(size), info));
      }
      await store.transaction(async database => {
        const [previous] = await database.rows('TrickplayInfos', { where: { ItemId: id, Width }, limit: 1 });
        if (!previous) await database.insert('TrickplayInfos', info);
      }, { signal });
      known.set(Width, info);
    }
  }

  async #render(fileSystem: StorageFileSystem, directory: string, id: string, source: TrickplaySource, video: TrickplayVideo,
    accessPath: string, width: number, options: TrickplayConfiguration, signal: AbortSignal, cleanups: (() => Promise<void>)[], imageTimeoutMs?: number) {
    const api = imagePathApi(directory);
    assertImageDimensions(width * options.TileWidth, options.TileHeight);
    const lease = await this.probe.bridge.lease(accessPath, { signal, expiresInMs: 21660000 });
    const staged = api.join(directory, 'trickplay-' + randomUUID());
    const info = { ItemId: id, Width: width, Interval: options.Interval, TileWidth: options.TileWidth,
      TileHeight: options.TileHeight, ThumbnailCount: 0, Height: 0, Bandwidth: 0 };
    let extracted: Awaited<ReturnType<typeof extractTrickplayFrames>> | undefined;
    return withCleanup(async () => {
      const selected = { ...video, Index: mediaInputIndex(source, video) };
      extracted = await extractTrickplayFrames(this.probe.mediaEncoder, lease.url, source, selected, width, options, { signal, imageTimeoutMs });
      if (!extracted.frameCount) throw new Error('No trickplay images were extracted.');
      const capacity = info.TileWidth * info.TileHeight;
      info.ThumbnailCount = extracted.frameCount;
      await fileSystem.mkdir(directory, { recursive: true, signal });
      await fileSystem.mkdir(staged, { signal });
      cleanups.push(() => fileSystem.rm(staged, { recursive: true, force: true }));
      for (let start = 0; start < extracted.frameCount; start += capacity) {
        signal.throwIfAborted();
        let canvas: Canvas | undefined, context: ReturnType<Canvas['getContext']> | undefined;
        const count = Math.min(capacity, extracted.frameCount - start);
        for (let index = 0; index < count; index++) {
          signal.throwIfAborted();
          const bytes = await extracted.readFrame(start + index);
          const size = jpegHeaderDimensions(bytes);
          if (!size || size.width !== width || bytes.length > MAX_JPEG_INPUT_BYTES) throw new Error('Invalid trickplay frame.');
          assertImageDimensions(width * info.TileWidth, size.height * info.TileHeight);
          const image = await loadImage(bytes);
          info.Height ||= image.height;
          if (image.width !== width || image.height !== info.Height || image.height !== size.height) throw new Error('Trickplay frame dimensions changed.');
          if (!canvas) {
            canvas = createCanvas(width * info.TileWidth, info.Height * info.TileHeight);
            context = canvas.getContext('2d');
            context.fillStyle = 'black'; context.fillRect(0, 0, canvas.width, canvas.height);
          }
          context!.drawImage(image, index % info.TileWidth * width, Math.floor(index / info.TileWidth) * info.Height);
        }
        const bytes = stripCanvasColorProfile(await canvas!.encode('jpeg', options.JpegQuality), 'Jpg');
        if (bytes.length > MAX_JPEG_INPUT_BYTES) throw new RangeError('The trickplay sheet exceeds the JPEG input limit.');
        await fileSystem.writeFile(api.join(staged, `${start / capacity}.jpg`), bytes, { signal });
        info.Bandwidth = Math.max(info.Bandwidth, bandwidth(bytes.length, info));
      }
      return { folder: staged, info };
    }, [lease.release, () => extracted?.release()], 'Trickplay generation failed.');
  }

  // Encode outside the write queue. A replacement becomes visible only after
  // all its resolutions have been prepared and the source is still current.
  async #publish(fileSystem: StorageFileSystem, directory: string, id: string, item: TrickplayItem,
    layouts: StagedLayout[], replace: boolean, signal: AbortSignal) {
    const api = imagePathApi(directory), { store, options } = this.playback.library;
    const expand = options.expandPath ?? (value => value);
    return store.serializeWrites(async database => {
      const [row] = await database.rows('BaseItems', { where: { Id: id }, columns: ['DateModified', 'Path'] });
      if (!row || expand(row.Path) !== expand(item.Path) || dateTicks(row.DateModified) !== dateTicks(item.DateModified)) return false;
      const restore: (() => Promise<void>)[] = [], backups: string[] = [];
      try {
        for (const { folder, info } of layouts) {
          signal.throwIfAborted();
          const target = api.join(directory, layoutName(info));
          const previous = api.join(directory, 'trickplay-previous-' + randomUUID());
          try {
            await fileSystem.rename(target, previous);
            backups.push(previous);
            restore.unshift(() => fileSystem.rename(previous, target));
          } catch (error) { if (!missing(error)) throw error; }
          await fileSystem.rename(folder, target);
          restore.unshift(() => fileSystem.rename(target, folder));
        }
        signal.throwIfAborted();
        await database.transaction(async transaction => {
          if (replace) await transaction.deleteWhere('TrickplayInfos', { ItemId: id });
          for (const { info } of layouts) {
            if (!replace) await transaction.delete('TrickplayInfos', { ItemId: id, Width: info.Width });
            await transaction.insert('TrickplayInfos', { ...info });
          }
        }, { signal });
      } catch (error) {
        await withCleanup(() => { throw error; }, restore, 'Trickplay publication failed.');
      }
      for (const backup of backups) {
        try { await fileSystem.rm(backup, { recursive: true, force: true }); }
        catch (error) { this.onError?.(error); }
      }
      return true;
    }, { signal });
  }

  async #libraryOptions(item: TrickplayItem) {
    const library = this.playback.library;
    const folder = (await library.getCollectionFolders(item)).find(value => value.Type === 'CollectionFolder');
    const configured = library.options.libraryOptions;
    return folder && (configured instanceof Map ? configured.get(idKey(folder.Id)) : configured?.[idKey(folder.Id)]);
  }

  async #move(item: TrickplayItem, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!eligible(item, this.getConfiguration().TrickplayOptions!.Interval, this.playback.library.options)) return;
    const options = await this.#libraryOptions(item);
    if (!options?.EnableTrickplayImageExtraction) return;
    const { library } = this.playback;
    const source = trickplayDirectory(item, library.options.dataPath, !options.SaveTrickplayWithMedia);
    const target = trickplayDirectory(item, library.options.dataPath, options.SaveTrickplayWithMedia);
    if (!source || !target) return;
    const origin = options.SaveTrickplayWithMedia ? this.fileSystem : this.previewMediaFiles;
    const destination = options.SaveTrickplayWithMedia ? this.previewMediaFiles : this.fileSystem;
    const sourceApi = imagePathApi(source), targetApi = imagePathApi(target);
    const layouts = await library.store.run(database => database.rows('TrickplayInfos', { where: { ItemId: nativeGuid(item.Id) } }), { signal });
    const files = async (owner: StorageFileSystem, directory: string) => {
      try { return (await owner.readdir(directory, { withFileTypes: true, signal })).filter(file => file.isFile()); }
      catch (error) { if (!missing(error)) throw error; return null; }
    };
    for (const layout of layouts) {
      signal.throwIfAborted();
      const name = layoutName(layout), from = sourceApi.join(source, name), to = targetApi.join(target, name);
      const sourceFiles = await files(origin, from);
      if (!sourceFiles?.length) continue;
      const destinationFiles = await files(destination, to);
      await destination.mkdir(target, { recursive: true, signal });
      if (origin === destination && !destinationFiles) {
        try { await destination.rename(from, to); continue; }
        catch (error) { if (!copyFallbackCodes.has(fileErrorCode(error))) throw error; }
      }
      let created = false;
      if (!destinationFiles) {
        try { await destination.mkdir(to, { signal }); created = true; }
        catch (error) { if (fileErrorCode(error) !== 'EEXIST') throw error; }
      }
      const existingNames = new Set((destinationFiles ?? []).map(file => file.name));
      const copiedNew: string[] = [];
      try {
        for (const file of sourceFiles) {
          signal.throwIfAborted();
          const destPath = targetApi.join(to, file.name);
          await origin.copyFile(sourceApi.join(from, file.name), destPath, destination);
          if (!existingNames.has(file.name)) copiedNew.push(destPath);
        }
      } catch (error) {
        if (created) await withCleanup(() => { throw error; }, [() => destination.rm(to, { recursive: true, force: true })], 'Trickplay move failed.');
        if (copiedNew.length) {
          await withCleanup(() => { throw error; }, copiedNew.map(file => () => destination.rm(file, { force: true })), 'Trickplay move failed.');
        }
        throw error;
      }
      await origin.rm(from, { recursive: true, force: true });
    }
    if ((await this.#entries(origin, source, signal)).length) return;
    try { await origin.rmdir(source); } catch (error) { if (!missing(error) && fileErrorCode(error) !== 'ENOTEMPTY') throw error; }
  }

  async #refresh(item: TrickplayItem, id: string, { replace, libraryOptions, signal }: TrickplayRefreshOptions & { signal: AbortSignal }) {
    signal.throwIfAborted();
    const { library } = this.playback, { store } = library;
    const configuration = this.getConfiguration();
    const options = { ...configuration.TrickplayOptions };
    if (!eligible(item, options.Interval, library.options)) return;
    const runtime = BigInt(item.RunTimeTicks ?? 0);
    libraryOptions ??= await this.#libraryOptions(item);
    if (!libraryOptions) return;
    const fileSystem = libraryOptions.SaveTrickplayWithMedia ? this.previewMediaFiles : this.fileSystem;
    const directory = trickplayDirectory(item, library.options.dataPath, libraryOptions.SaveTrickplayWithMedia);
    if (!directory) return;
    const known = new Map((await store.run(database => database.rows('TrickplayInfos', { where: { ItemId: id } }), { signal })).map(info => [info.Width, info]));
    if (!replace) {
      const alternate = trickplayDirectory(item, library.options.dataPath, !libraryOptions.SaveTrickplayWithMedia);
      const alternateFiles = libraryOptions.SaveTrickplayWithMedia ? this.fileSystem : this.previewMediaFiles;
      await this.#discover(fileSystem, alternateFiles, directory, alternate, id, runtime, options.Interval, known, signal);
    }
    if (!libraryOptions.EnableTrickplayImageExtraction && !replace && libraryOptions.SaveTrickplayWithMedia) return;
    if (!libraryOptions.EnableTrickplayImageExtraction && !replace) {
      await fileSystem.rm(directory, { recursive: true, force: true });
      await store.transaction(database => database.deleteWhere('TrickplayInfos', { ItemId: id }), { signal });
      known.clear();
      return;
    }
    const interval = Math.max(1000, options.Interval), { TileWidth, TileHeight } = options;
    if (TileWidth == null || TileHeight == null) throw new Error('The trickplay tile dimensions are invalid.');
    assertImageDimensions(TileWidth, TileHeight);
    const generationOptions = { ...options, Interval: interval, TileWidth, TileHeight };
    const source = (await library.getMediaSources(id)).find(value => idKey(value.Id) === idKey(id));
    const video = source?.MediaStreams?.find(isTrickplayVideo);
    const api = imagePathApi(item.Path!);
    if (!source || !video || api.basename(api.dirname(item.Path!)).toLowerCase() === 'backdrops') return;
    const accessPath = this.playback.accessPath(item);
    const widths = new Set(options.WidthResolutions?.map(value => 2 * Math.trunc(Math.min(value, video.Width ?? value) / 2)));
    const cleanups: (() => Promise<void>)[] = [];
    await withCleanup(async () => {
      const layouts: StagedLayout[] = [];
      for (const width of widths) {
        signal.throwIfAborted();
        if (width < 2) continue;
        const info = known.get(width);
        if (!replace && info && (await this.#tiles(fileSystem, imagePathApi(directory).join(directory, layoutName(info)), signal)).length) continue;
        try {
          layouts.push(await this.#render(fileSystem, directory, id, source, video, accessPath, width, generationOptions, signal,
            cleanups, configuration.ImageExtractionTimeoutMs));
        } catch (error) {
          if (signal.aborted) throw error;
          this.onError?.(error);
          if (replace) return;
        }
      }
      if (!layouts.length) return;
      try {
        if (!await this.#publish(fileSystem, directory, id, item, layouts, !!replace, signal)) return;
      } catch (error) {
        if (signal.aborted) throw error;
        this.onError?.(error);
        return;
      }
      const expected = new Set(layouts.map(({ info }) => layoutName(info)));
      for (const previous of known.values()) {
        const name = layoutName(previous);
        if (expected.has(name) || !replace && !layouts.some(({ info }) => previous.Width === info.Width)) continue;
        try { await fileSystem.rm(imagePathApi(directory).join(directory, name), { recursive: true, force: true }); }
        catch (error) { this.onError?.(error); }
      }
    }, cleanups, 'Trickplay staging cleanup failed.');
  }
}
