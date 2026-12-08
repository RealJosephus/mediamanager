import { randomUUID } from 'node:crypto';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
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
      options: { dataPath?: string | null; libraryOptions?: LibraryOptionsMap; expandPath?(path: string | null): string | null | undefined };
      getCollectionFolders(item: TrickplayItem): Work<readonly Pick<NativeItemEntity, 'Id' | 'Type'>[]>;
      getMediaSources(id: string): Work<readonly TrickplaySource[]>;
    };
    accessPath(item: TrickplayItem): string;
  };
  probe: Pick<ProbeService, 'bridge' | 'mediaEncoder'>;
  fileSystem: StorageFileSystem;
  getConfiguration(): Pick<ServerConfigurationValues, 'TrickplayOptions'>;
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
const eligible = (item: TrickplayItem, interval: number | undefined): interval is number =>
  Number.isSafeInteger(interval) && BigInt(item.RunTimeTicks ?? 0) >= BigInt(interval!) * 10000n
  && Boolean(item.Path && !item.Path.includes('://') && !item.IsPlaceHolder && !item.IsShortcut && (!item.VideoType || item.VideoType === 'VideoFile'));
const isTrickplayVideo = (stream: TrickplayStream | null): stream is TrickplayVideo => stream!.Type === 'Video' && !stream!.IsAttachedPic;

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
  declare readonly getConfiguration: TrickplayGenerationOptions['getConfiguration'];
  declare readonly onError: TrickplayGenerationOptions['onError'];

  constructor({ playback, probe, fileSystem, getConfiguration, onError }: TrickplayGenerationOptions) {
    Object.assign(this, { playback, probe, fileSystem, getConfiguration, onError });
  }

  refresh(item: TrickplayItem, { replace = false, libraryOptions, signal }: TrickplayRefreshOptions = {}): Promise<void> {
    if (!VIDEO_TYPES.has(item.Type)) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (this.#lifetime.signal.aborted) return Promise.reject(abortReason(this.#lifetime.signal));
    const id = nativeGuid(item.Id);
    let entry = !replace ? this.#active.get(id) : null;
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

  #entries(directory: string, signal: AbortSignal, withFileTypes: true): Promise<TrickplayFile[]>;
  #entries(directory: string, signal: AbortSignal, withFileTypes?: false): Promise<string[]>;
  async #entries(directory: string, signal: AbortSignal, withFileTypes = false): Promise<TrickplayFile[] | string[]> {
    try { return await this.fileSystem.readdir(directory, { signal, withFileTypes }); }
    catch (error) { if (!missing(error)) throw error; return []; }
  }

  async #tiles(folder: string, signal: AbortSignal) {
    return (await this.#entries(folder, signal, true)).filter(entry => entry.isFile() && /\.jpg$/iu.test(entry.name));
  }

  async #discover(directory: string, alternate: string | undefined, id: string, runtime: bigint, configuredInterval: number,
    known: Map<number, TrickplayInfoRow>, signal: AbortSignal) {
    const api = imagePathApi(directory), store = this.playback.library.store;
    const orphaned: number[] = [];
    for (const [width, info] of known) {
      const layout = layoutName(info);
      if ((await this.#tiles(api.join(directory, layout), signal)).length) continue;
      if (alternate && (await this.#tiles(imagePathApi(alternate).join(alternate, layout), signal)).length) continue;
      orphaned.push(width);
    }
    if (orphaned.length) {
      await store.transaction(async database => {
        for (const Width of orphaned) await database.delete('TrickplayInfos', { ItemId: id, Width });
      }, { signal });
      for (const width of orphaned) known.delete(width);
    }
    for (const name of await this.#entries(directory, signal)) {
      const match = /^(\d+) - (\d+)x(\d+)$/u.exec(name);
      if (!match) continue;
      const [Width, TileWidth, TileHeight] = match.slice(1).map(Number);
      if (!Width || !TileWidth || !TileHeight || known.has(Width) || ![Width, TileWidth, TileHeight].every(value => Number.isSafeInteger(value))) continue;
      const folder = api.join(directory, name);
      const files = (await this.#tiles(folder, signal)).map(entry => entry.name).sort();
      if (!files.length) continue;
      const capacity = TileWidth * TileHeight;
      const maximum = files.length * capacity, minimum = files.length > 1 ? (files.length - 1) * capacity + 1 : 1;
      const milliseconds = Number(runtime / 10000n);
      const lower = Math.max(1000, Math.ceil(milliseconds / maximum));
      const upper = Math.max(lower, Math.floor(milliseconds / minimum));
      const Interval = configuredInterval >= lower && configuredInterval <= upper ? configuredInterval
        : Math.min(upper, Math.max(lower, 1000 * roundEven((lower + upper) / 2000)));
      const ThumbnailCount = Math.max(minimum, Math.min(maximum, roundEven(milliseconds / Interval)));
      const first = await loadImage(await this.fileSystem.readFile(api.join(folder, files[0]), { signal }));
      const info = { ItemId: id, Width, Height: Math.max(1, Math.ceil(first.height / TileHeight)), TileWidth, TileHeight, Interval, ThumbnailCount, Bandwidth: 0 };
      for (const file of files) {
        const size = (await this.fileSystem.stat(api.join(folder, file), { bigint: true })).size;
        info.Bandwidth = Math.max(info.Bandwidth, bandwidth(Number(size), info));
      }
      await store.transaction(async database => {
        const [previous] = await database.rows('TrickplayInfos', { where: { ItemId: id, Width }, limit: 1 });
        if (!previous) await database.insert('TrickplayInfos', info);
      }, { signal });
      known.set(Width, info);
    }
  }

  async #render(directory: string, id: string, item: TrickplayItem, source: TrickplaySource, video: TrickplayVideo,
    accessPath: string, width: number, options: TrickplayConfiguration, signal: AbortSignal) {
    const api = imagePathApi(directory), store = this.playback.library.store;
    const lease = await this.probe.bridge.lease(accessPath, { signal, expiresInMs: 21660000 });
    const staged = api.join(directory, 'trickplay-' + randomUUID());
    const info = { ItemId: id, Width: width, Interval: options.Interval, TileWidth: options.TileWidth,
      TileHeight: options.TileHeight, ThumbnailCount: 0, Height: 0, Bandwidth: 0 };
    let extracted: Awaited<ReturnType<typeof extractTrickplayFrames>> | undefined, staging: boolean | undefined;
    return withCleanup(async () => {
      const selected = { ...video, Index: mediaInputIndex(source, video) };
      extracted = await extractTrickplayFrames(this.probe.mediaEncoder, lease.url, source, selected, width, options, { signal });
      if (!extracted.frameCount) return;
      const capacity = info.TileWidth * info.TileHeight;
      info.ThumbnailCount = extracted.frameCount;
      await this.fileSystem.mkdir(directory, { recursive: true, signal });
      await this.fileSystem.mkdir(staged, { signal });
      staging = true;
      for (let start = 0; start < extracted.frameCount; start += capacity) {
        signal.throwIfAborted();
        let canvas: Canvas | undefined, context: ReturnType<Canvas['getContext']> | undefined;
        const count = Math.min(capacity, extracted.frameCount - start);
        for (let index = 0; index < count; index++) {
          const image = await loadImage(await extracted.readFrame(start + index));
          info.Height ||= image.height;
          if (image.width !== width || image.height !== info.Height) throw new Error('Trickplay frame dimensions changed.');
          if (!canvas) {
            canvas = createCanvas(width * info.TileWidth, info.Height * info.TileHeight);
            context = canvas.getContext('2d');
            context.fillStyle = 'black'; context.fillRect(0, 0, canvas.width, canvas.height);
          }
          context!.drawImage(image, index % info.TileWidth * width, Math.floor(index / info.TileWidth) * info.Height);
        }
        const bytes = stripCanvasColorProfile(await canvas!.encode('jpeg', options.JpegQuality), 'Jpg');
        await this.fileSystem.writeFile(api.join(staged, `${start / capacity}.jpg`), bytes, { signal });
        info.Bandwidth = Math.max(info.Bandwidth, bandwidth(bytes.length, info));
      }
      const target = api.join(directory, layoutName(info));
      const expand = this.playback.library.options.expandPath ?? (value => value);
      return store.serializeWrites(async database => {
        const [row] = await database.rows('BaseItems', { where: { Id: id }, columns: ['DateModified', 'Path'] });
        if (!row || expand(row.Path) !== expand(item.Path) || dateTicks(row.DateModified) !== dateTicks(item.DateModified)) return;
        signal.throwIfAborted();
        const previous = api.join(directory, 'trickplay-previous-' + randomUUID());
        let backedUp = false;
        try { await this.fileSystem.rename(target, previous); backedUp = true; }
        catch (error) { if (!missing(error)) throw error; }
        try {
          await this.fileSystem.rename(staged, target); staging = false;
          await database.transaction(async transaction => {
            await transaction.delete('TrickplayInfos', { ItemId: id, Width: width });
            await transaction.insert('TrickplayInfos', info);
          }, { signal });
        } catch (error) {
          await withCleanup(() => { throw error; }, [
            () => !staging && this.fileSystem.rm(target, { recursive: true, force: true }),
            () => backedUp && this.fileSystem.rename(previous, target),
          ], 'Trickplay publication failed.');
        }
        if (backedUp) await this.fileSystem.rm(previous, { recursive: true, force: true });
        return info;
      }, { signal });
    }, [lease.release, () => extracted?.release(), () => staging && this.fileSystem.rm(staged, { recursive: true, force: true })], 'Trickplay generation failed.');
  }

  async #libraryOptions(item: TrickplayItem) {
    const library = this.playback.library;
    const folder = (await library.getCollectionFolders(item)).find(value => value.Type === 'CollectionFolder');
    const configured = library.options.libraryOptions;
    return folder && (configured instanceof Map ? configured.get(idKey(folder.Id)) : configured?.[idKey(folder.Id)]);
  }

  async #move(item: TrickplayItem, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!eligible(item, this.getConfiguration().TrickplayOptions!.Interval)) return;
    const options = await this.#libraryOptions(item);
    if (!options?.EnableTrickplayImageExtraction) return;
    const { library } = this.playback;
    const source = trickplayDirectory(item, library.options.dataPath, !options.SaveTrickplayWithMedia);
    const target = trickplayDirectory(item, library.options.dataPath, options.SaveTrickplayWithMedia);
    if (!source || !target) return;
    const sourceApi = imagePathApi(source), targetApi = imagePathApi(target);
    const layouts = await library.store.run(database => database.rows('TrickplayInfos', { where: { ItemId: nativeGuid(item.Id) } }), { signal });
    const files = async (directory: string) => {
      try { return (await this.fileSystem.readdir(directory, { withFileTypes: true, signal })).filter(file => file.isFile()); }
      catch (error) { if (!missing(error)) throw error; return null; }
    };
    for (const layout of layouts) {
      signal.throwIfAborted();
      const name = layoutName(layout), from = sourceApi.join(source, name), to = targetApi.join(target, name);
      const sourceFiles = await files(from);
      if (!sourceFiles?.length) continue;
      const destinationFiles = await files(to);
      await this.fileSystem.mkdir(target, { recursive: true, signal });
      if (!destinationFiles) {
        try { await this.fileSystem.rename(from, to); continue; }
        catch (error) { if (!copyFallbackCodes.has(fileErrorCode(error))) throw error; }
      }
      let created = false;
      if (!destinationFiles) {
        try { await this.fileSystem.mkdir(to, { signal }); created = true; }
        catch (error) { if (fileErrorCode(error) !== 'EEXIST') throw error; }
      }
      const existingNames = new Set((destinationFiles ?? []).map(file => file.name));
      const copiedNew: string[] = [];
      try {
        for (const file of sourceFiles) {
          signal.throwIfAborted();
          const destPath = targetApi.join(to, file.name);
          await this.fileSystem.copyFile(sourceApi.join(from, file.name), destPath);
          if (!existingNames.has(file.name)) copiedNew.push(destPath);
        }
      } catch (error) {
        if (created) await withCleanup(() => { throw error; }, [() => this.fileSystem.rm(to, { recursive: true, force: true })], 'Trickplay move failed.');
        if (copiedNew.length) {
          await withCleanup(() => { throw error; }, copiedNew.map(file => () => this.fileSystem.rm(file, { force: true })), 'Trickplay move failed.');
        }
        throw error;
      }
      await this.fileSystem.rm(from, { recursive: true, force: true });
    }
    if ((await this.#entries(source, signal)).length) return;
    try { await this.fileSystem.rmdir(source); } catch (error) { if (!missing(error) && fileErrorCode(error) !== 'ENOTEMPTY') throw error; }
  }

  async #refresh(item: TrickplayItem, id: string, { replace, libraryOptions, signal }: TrickplayRefreshOptions & { signal: AbortSignal }) {
    signal.throwIfAborted();
    const { library } = this.playback, { store } = library;
    const options = { ...this.getConfiguration().TrickplayOptions };
    if (!eligible(item, options.Interval)) return;
    const runtime = BigInt(item.RunTimeTicks ?? 0);
    libraryOptions ??= await this.#libraryOptions(item);
    if (!libraryOptions) return;
    const directory = trickplayDirectory(item, library.options.dataPath, libraryOptions.SaveTrickplayWithMedia);
    if (!directory) return;
    const known = new Map((await store.run(database => database.rows('TrickplayInfos', { where: { ItemId: id } }), { signal })).map(info => [info.Width, info]));
    if (!replace) {
      const alternate = trickplayDirectory(item, library.options.dataPath, !libraryOptions.SaveTrickplayWithMedia);
      await this.#discover(directory, alternate, id, runtime, options.Interval, known, signal);
    }
    if (!libraryOptions.EnableTrickplayImageExtraction && !replace && libraryOptions.SaveTrickplayWithMedia) return;
    if (!libraryOptions.EnableTrickplayImageExtraction) {
      await this.fileSystem.rm(directory, { recursive: true, force: true });
      await store.transaction(database => database.deleteWhere('TrickplayInfos', { ItemId: id }), { signal });
      known.clear();
      return;
    }
    const interval = Math.max(1000, options.Interval), { TileWidth, TileHeight } = options;
    if (TileWidth == null || TileHeight == null || !(TileWidth > 0 && TileHeight > 0)) throw new Error('The trickplay tile dimensions are invalid.');
    const generationOptions = { ...options, Interval: interval, TileWidth, TileHeight };
    const source = (await library.getMediaSources(id)).find(value => idKey(value.Id) === idKey(id));
    const video = source?.MediaStreams!.find(isTrickplayVideo);
    const api = imagePathApi(item.Path!);
    if (!video || api.basename(api.dirname(item.Path!)).toLowerCase() === 'backdrops') return;
    if (replace) {
      await this.fileSystem.rm(directory, { recursive: true, force: true });
      await store.transaction(database => database.deleteWhere('TrickplayInfos', { ItemId: id }), { signal });
      known.clear();
    }
    const accessPath = this.playback.accessPath(item);
    for (const requested of options.WidthResolutions ?? []) {
      signal.throwIfAborted();
      const width = 2 * Math.trunc(Math.min(requested, video.Width ?? requested) / 2);
      if (width < 2) continue;
      const info = known.get(width);
      if (info && (await this.#entries(imagePathApi(directory).join(directory, layoutName(info)), signal)).length) continue;
      try {
        const generated = await this.#render(directory, id, item, source!, video, accessPath, width, generationOptions, signal);
        if (generated) known.set(width, generated);
      } catch (error) { if (signal.aborted) throw error; this.onError?.(error); }
    }
    const expected = new Set([...known.values()].map(layoutName));
    for (const name of await this.#entries(directory, signal)) {
      if (!/^\d+ - \d+x\d+$/u.test(name) || expected.has(name)) continue;
      try { await this.fileSystem.rm(imagePathApi(directory).join(directory, name), { recursive: true, force: true }); }
      catch (error) { this.onError?.(error); }
    }
  }
}
