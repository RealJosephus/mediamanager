import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { once } from 'node:events';
import { BinaryResult } from '../http/binary-result.js';
import { HttpResult, httpError } from '../http/binding.js';
import { parseInvariantDate } from '../core/invariant-date-parse.js';
import { failureProperty } from '../core/operation-failure.js';
import { dateTicks, dateText, MIN_DATE, nonemptyId, mapRecord } from '../library/records.js';
import { MetadataImageAssets, imagePathApi, isPhotoOriginal, readImageMetadataBytes } from '../metadata/image-assets.js';
import { MetadataImages } from '../metadata/images.js';
import { MetadataUpdateHost } from '../metadata/update-host.js';
import type { MetadataRepositoryContext, MetadataUpdateLibrary } from '../metadata/update-host.js';
import { persistImageMetadata, insertVideoVersions } from '../metadata/persistence.js';
import type { MetadataPersistenceContext } from '../metadata/persistence.js';
import type { NativeItemEntity } from '../library/native-item-entity.js';
import { persistVideoVersionRelations } from '../library/video-version-relations.js';
import { imageTypes, multipleImages } from '../metadata/image-paths.js';
import { md5Guid } from '../core/identity.js';
import { roundEven } from './options.js';
import { validateImageUpload } from './processor.js';
import { ItemUpdateType } from '../metadata/save-manager.js';
import { nativeDate } from '../sessions/user-data.js';
import { readItemImageRows } from '../library/image-order.js';
import { isFileProtocol } from '../library/owned-items.js';
import { clrTrim } from '../metadata/whitespace.js';
import { normalizeProbeFileDate } from '../storage/probe-lifecycle.js';
import { listRemoteImages, remoteImageProviders } from '../metadata/remote-image-catalog.js';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import type { DomainStore } from '../database/domain-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { NativeImageRow } from '../database/native-relation-order.js';
import type { ImageAssetFileSystem, ImageAssetStat } from '../metadata/image-assets.js';
import type { ImageWriteAssets, MetadataImageContext, MetadataImageRow } from '../metadata/images.js';
import type { ImageCatalogContext } from '../metadata/remote-image-catalog.js';
import type { bindImageOptions, registerImageRoutes } from '../http/image-routes.js';
import type { RouteContext } from '../http/route-contracts.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { UserService } from '../users/user-service.js';
import type { ExactInteger } from '../storage/range.js';
import type { StorageReadHandle, StorageTimestamp } from '../storage/contracts.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { createVirtualPathExpander } from '../library/options.js';
import type { RequestedImageFormat } from './options.js';
import type { ImageProcessor, ProcessImageOptions, ProcessImageSource } from './processor.js';

type RouteImageService = NonNullable<Parameters<typeof registerImageRoutes>[1]['images']>;
type ImageRequestOptions = ReturnType<typeof bindImageOptions>;
type ImageMutation = Parameters<RouteImageService['deleteItem']>[0];
type ImageUpload = Parameters<RouteImageService['uploadItem']>[2];
type RemoteDownload = Parameters<RouteImageService['downloadRemoteItem']>[0];
type RemoteImageOptions = Parameters<RouteImageService['remoteImages']>[2];
type ImageUser = UserSnapshot | null | undefined;
type ImageKind = MetadataImageRow['Type'];
type Awaitable<Result> = Result | PromiseLike<Result>;
interface ImageLogger {
  error(error?: unknown, detail?: string): unknown;
  warn?(message: string): unknown;
}
type ImageGlobalOptions = MetadataImageContext['globalOptions'] & ImageCatalogContext['globalOptions'];
type DeliveryItem = NonNullable<ProcessImageOptions['item']> & { Id?: string };
type ImageServiceItem = MetadataImageContext['item'] & ImageCatalogContext['item'] & DeliveryItem & {
  ParentId?: string | null;
  Name?: string | null;
  DateLastSaved?: StorageTimestamp | null;
};
export type LoadedImageRow = MetadataImageRow & { Id?: string };
type DeliveredImage = ProcessImageSource & { Type?: ImageKind };
type ImageDimensionSource = Pick<ProcessImageSource, 'Width' | 'Height'> & { Path?: string | null };
type DeliveryAssets = Pick<MetadataImageAssets, 'read' | 'stat' | 'openRead'>;
type DeliveryState = { item: DeliveryItem; imageAssets: DeliveryAssets };
type EditableImageContext = MetadataRepositoryContext & ImageCatalogContext & Pick<MetadataPersistenceContext, 'loadDraftContext'> & {
  item: ImageServiceItem;
  imageAssets: MetadataImageContext['imageAssets'] & Pick<MetadataImageAssets, 'swap'>;
  globalOptions?: ImageGlobalOptions;
  reversePath?(value: string): string;
  dispose?(): unknown;
};
type LoadedImageState = EditableImageContext & DeliveryState & {
  rows: NativeImageRow[];
  images: LoadedImageRow[];
};
interface ImageLoadContext {
  (itemId: string): Awaitable<EditableImageContext>;
  withContext?<Result>(itemId: string, options: { includeChildren: false },
    operation: (loaded: EditableImageContext) => Awaitable<Result>): Awaitable<Result>;
}
type NamedImageMethod = 'getArtist' | 'getGenre' | 'getMusicGenre' | 'getPerson' | 'getStudio';
type ImageLibrary = Record<NamedImageMethod, (name: string) => Awaitable<{ Id: string } | null | undefined>> & MetadataUpdateLibrary & {
  options: { fileSystem?: ImageAssetFileSystem; configuration?: ImageGlobalOptions; expandPath?: ReturnType<typeof createVirtualPathExpander> };
  getItemRecord(itemId: string, options: { user?: ImageUser; embyClient?: boolean }): Awaitable<ImageServiceItem>;
};
type ImageServiceStore = Pick<DomainStore<PostgresDatabase>, 'run' | 'transaction' | 'serializeWrites'>;
interface ImagePersistOptions {
  dateLastSaved?: StorageTimestamp | null;
  context?: EditableImageContext;
  newVersions?: readonly NativeItemEntity[];
  signal?: AbortSignal;
}
interface ImageUpdateHost extends Pick<MetadataUpdateHost, 'update'> {
  registry?: Parameters<typeof listRemoteImages>[0];
}
interface ImageServiceOptions<Updates extends ImageUpdateHost = ImageUpdateHost> {
  store: ImageServiceStore;
  library: ImageLibrary;
  users: Pick<UserService, 'getUser' | 'setProfileImage' | 'now'>;
  processor: Pick<ImageProcessor, 'process' | 'getImageSize' | 'getImageBlurHash'>;
  fileSystem?: ImageAssetFileSystem;
  vfs?: MetadataImageAssets['vfs'];
  identityMap?: Pick<IdentityAccessMap, 'resolve'>;
  mediaIdentityMap?: Pick<IdentityAccessMap, 'resolve'>;
  metadataImages?: MetadataImages;
  metadataUpdates?: Updates;
  loadContext?: ImageLoadContext;
  metadataPath?: string | null;
  userImagePath?: string | null;
  logger?: ImageLogger;
}
type ImageCaller = { auth: { User?: ImageUser; IsAdministrator?: boolean }; signal?: AbortSignal;
  checkProfileRevision?: (user: UserSnapshot) => void;
  checkImageRevision?: (revision: unknown) => void };
type ImageDeliveryContext = Pick<RouteContext, 'query'> & { auth?: { User?: ImageUser }; embyClient?: boolean };
interface ImageResult {
  loaded: DeliveryState;
  image: DeliveredImage;
  options: ImageRequestOptions;
  context: ImageDeliveryContext;
  index?: number;
  dlna?: boolean;
}
interface ImageSummary {
  Path: string;
  ImageIndex?: number;
  ImageType: ImageKind;
  ImageTag: string;
  Size: ExactInteger;
  BlurHash?: string;
  Width?: number;
  Height?: number;
}
const storageStatuses: Readonly<Record<string, number | undefined>> = {
  'not-found': 404, 'permission-denied': 403, 'unmapped-path': 501, 'not-supported': 501, timeout: 504,
};

function isNamedImageMethod(lookup: string): lookup is NamedImageMethod {
  return lookup === 'getArtist' || lookup === 'getGenre' || lookup === 'getMusicGenre' || lookup === 'getPerson' || lookup === 'getStudio';
}
function isLoadedImageState(value: DeliveryState): value is LoadedImageState {
  return 'images' in value && typeof value.item.Id === 'string';
}
function reloadImageState(target: DeliveryState, current: LoadedImageState): LoadedImageState;
function reloadImageState(target: DeliveryState, current: LoadedImageState): DeliveryState {
  return Object.defineProperties(target, Object.getOwnPropertyDescriptors(current));
}
function imageTypeIndex(value: ImageKind): number {
  return typeof value === 'string' ? imageTypes.indexOf(value) : -1;
}

const remote = (image: Pick<ProcessImageSource, 'Path'>) => /^http/i.test(image.Path);
const missing = () => Object.assign(new Error('Image item not found.'), { status: 404, code: 'image-item-missing' });
const asDate = (value: unknown) => new Date(dateText(value ?? MIN_DATE) ?? Number.NaN);
const allQuery = (query: URLSearchParams, name: string) => [...query].filter(([key]) => key.toLowerCase() === name.toLowerCase()).map(([, value]) => value).join(',');
export function imageFormats({ headers, query }: { headers: Pick<IncomingHttpHeaders, 'accept' | 'user-agent'>; query: URLSearchParams },
  format?: RequestedImageFormat | null): RequestedImageFormat[] {
  if (format != null) return [format];
  const accept = (headers.accept ?? '').split(',').map(value => value.split(';')[0].trim());
  const override = allQuery(query, 'Accept').toLowerCase(), agent = (headers['user-agent'] ?? '').toLowerCase();
  return [...(accept.includes('image/webp') || override === 'webp' || agent.includes('crosswalk') && agent.includes('android') ? ['Webp'] as const : []), 'Jpg', 'Png',
    ...(accept.includes('image/gif') || accept.includes('*/*') || override === 'gif' ? ['Gif'] as const : [])];
}
// DateTime.TryParse without styles converts zoned values to local wall-clock ticks.
// DateTime comparison then ignores Kind, which differs from DateTimeOffset comparison.
function invariantLocalTicks(value: unknown) {
  const parsed = parseInvariantDate(value); if (!parsed) return null;
  const offset = new Date(parsed).getTimezoneOffset();
  return dateTicks(parsed) - BigInt(offset) * 600000000n;
}
function httpDate(value: unknown) {
  if (typeof value !== 'string' || !/^(?:[A-Za-z]{3}, |[A-Za-z]+, |[A-Za-z]{3} )/.test(value)) return NaN;
  return Date.parse(value);
}

export class ImageService<Updates extends ImageUpdateHost = MetadataUpdateHost> {
  #options: ImageServiceOptions;
  #lifetime = new AbortController();
  #responses = new Set<ServerResponse>();
  #active = new Set<Promise<unknown>>();
  #itemUpdates = new Map<string, Promise<void>>();
  declare readonly store: ImageServiceStore;
  declare readonly library: ImageLibrary;
  declare readonly users: ImageServiceOptions['users'];
  declare readonly vfs: ImageServiceOptions['vfs'];
  declare readonly identityMap: ImageServiceOptions['identityMap'];
  declare readonly mediaIdentityMap: ImageServiceOptions['mediaIdentityMap'];
  declare readonly processor: ImageServiceOptions['processor'];
  declare readonly metadataImages: MetadataImages;
  declare readonly metadataUpdates: Updates | MetadataUpdateHost;
  declare readonly loadContext: ImageServiceOptions['loadContext'];
  declare readonly logger: ImageLogger;
  declare readonly assets: MetadataImageAssets;
  declare readonly userAssets: MetadataImageAssets;

  constructor(options: ImageServiceOptions<Updates>) {
    const { store, library, users, fileSystem = library?.options.fileSystem, vfs, identityMap, mediaIdentityMap = identityMap,
      processor, metadataImages, metadataUpdates, loadContext, logger = { error() {} } } = options;
    this.#options = options;
    Object.assign(this, { store, library, users, vfs, identityMap, mediaIdentityMap, processor, metadataUpdates, loadContext, logger });
    this.metadataImages = metadataImages ?? new MetadataImages({ processor, logger });
    this.metadataUpdates ??= new MetadataUpdateHost({ store, images: this.metadataImages, library, logger, registry: undefined, monitor: undefined });
    this.assets = new MetadataImageAssets({ fileSystem, vfs, identityMap, get metadataPath() { return options.metadataPath; } });
    this.userAssets = new MetadataImageAssets({ fileSystem, vfs, identityMap, get metadataPath() { return options.userImagePath; } });
  }
  get metadataPath() { return this.#options.metadataPath; }
  #track<Result>(operation: () => Promise<Result>): Promise<Result> {
    if (this.#lifetime.signal.aborted) return Promise.reject(this.#lifetime.signal.reason);
    const task = operation(); this.#active.add(task);
    task.then(() => this.#active.delete(task), () => this.#active.delete(task)); return task;
  }
  async #updateItem<Result>(itemId: string | undefined, signal: AbortSignal | undefined,
    operation: (signal: AbortSignal) => Awaitable<Result>): Promise<Result> {
    const key = String(itemId).replaceAll('-', '').toLowerCase();
    const previous = this.#itemUpdates.get(key) ?? Promise.resolve();
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const tail = previous.catch(() => {}).then(() => gate);
    this.#itemUpdates.set(key, tail);
    const combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
    const wait = new Promise<void>((resolve, reject) => {
      const abort = () => { combined.removeEventListener('abort', abort); reject(combined.reason); };
      if (combined.aborted) { reject(combined.reason); return; }
      combined.addEventListener('abort', abort, { once: true });
      previous.then(() => { combined.removeEventListener('abort', abort); resolve(); }, error => { combined.removeEventListener('abort', abort); reject(error); });
    });
    try {
      await wait; combined.throwIfAborted();
      return await operation(combined);
    } finally {
      release();
      void tail.finally(() => { if (this.#itemUpdates.get(key) === tail) this.#itemUpdates.delete(key); });
    }
  }
  async load(itemId: string | undefined, user?: ImageUser, embyClient = false): Promise<LoadedImageState> {
    this.#lifetime.signal.throwIfAborted();
    if (!itemId || /^0+$/.test(itemId.replaceAll('-', ''))) throw Object.assign(new Error('The item ID must not be empty.'), { status: 400 });
    const metadataPath = this.metadataPath;
    const assets = new MetadataImageAssets({ fileSystem: this.assets.fileSystem, vfs: this.vfs, identityMap: this.identityMap, metadataPath });
    let item;
    try { item = await this.library.getItemRecord(itemId, { user, ...(embyClient && { embyClient }) }); }
    catch (error) { if (failureProperty(error, 'status') === 404) throw missing(); throw error; }
    const rows = await this.store.run(db => readItemImageRows(db, item.Id));
    const ordered = rows;
    const parentRow = nonemptyId(item.ParentId) ? await this.store.run(async db => (await db.rows('BaseItems', { where: { Id: item.ParentId } }))[0]) : undefined;
    const expand = this.library.options.expandPath ?? ((value: string) => value);
    let accessPath: string | undefined;
    if (this.mediaIdentityMap && isFileProtocol(item)) try { accessPath = this.mediaIdentityMap.resolve({ itemId: item.Id, identityPath: item.Path, style: /^[A-Za-z]:[\\/]|^\\\\/.test(String(item.Path)) ? 'windows' : 'posix' }); }
    catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; }
    const library = this.library;
    const capturePathScope = ({ imageAssets = assets }: { imageAssets?: ImageWriteAssets } = {}) => {
      const metadataPath = this.metadataPath;
      if (typeof imageAssets.withMetadataPath !== 'function') throw new TypeError('imageAssets.withMetadataPath is not a function');
      return { metadataPath, imageAssets: imageAssets.withMetadataPath(metadataPath) };
    };
    return { item, parent: parentRow && mapRecord(parentRow), images: ordered.map(row => ({ ...row, Type: imageTypes[row.ImageType], Path: expand(row.Path) })), rows,
      imageAssets: assets.forItem(item, accessPath), metadataPath, capturePathScope, get globalOptions() { return library.options.configuration; },
      saveLocalMetadataEnabled: false, extraImagePaths: undefined };
  }
  getImageDimensions(item: ImageServiceItem, image: ImageDimensionSource) { return this.#track(async () => {
    if (image.Width != null && image.Height != null && image.Width > 0 && image.Height > 0) return { Width: image.Width, Height: image.Height };
    let accessPath: string | undefined;
    if (this.mediaIdentityMap && isFileProtocol(item)) try {
      accessPath = this.mediaIdentityMap.resolve({ itemId: item.Id, identityPath: item.Path,
        style: /^[A-Za-z]:[\\/]|^\\\\/.test(String(item.Path)) ? 'windows' : 'posix' });
    } catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; }
    const expandPath = this.library.options.expandPath;
    const filename = expandPath == null ? image.Path : expandPath(image.Path);
    const assets = this.assets.forItem(item, accessPath);
    if (filename == null) {
      throw Object.assign(new TypeError(`The "path" argument must be of type string. Received ${filename}`), { code: 'ERR_INVALID_ARG_TYPE' });
    }
    const { bytes } = await readImageMetadataBytes(assets, filename, { signal: this.#lifetime.signal });
    const size = await this.processor.getImageSize(bytes, filename, { signal: this.#lifetime.signal });
    image.Width = size.Width; image.Height = size.Height;
    return size;
  }); }
  async persist(loaded: LoadedImageState, { dateLastSaved, context, newVersions = [], signal }: ImagePersistOptions = {}) {
    return this.store.serializeWrites(async () => {
      const rows = await this.store.transaction(async db => {
        signal?.throwIfAborted();
        if (!isDeepStrictEqual(await readItemImageRows(db, loaded.item.Id), loaded.rows))
          throw Object.assign(new Error('Image records changed while processing.'), { status: 409, code: 'metadata-conflict' });
        const desired = loaded.images.map(image => {
          image.Id ??= randomUUID().toUpperCase();
          return { Id: image.Id, ItemId: loaded.item.Id, ImageType: imageTypeIndex(image.Type), Path: image.Path, DateModified: image.DateModified ?? MIN_DATE,
            Width: image.Width ?? 0, Height: image.Height ?? 0, Blurhash: image.Blurhash ?? null };
        });
        await db.deleteWhere('BaseItemImageInfos', { ItemId: loaded.item.Id });
        await db.insertBatch('BaseItemImageInfos', desired);
        if (dateLastSaved) await db.update('BaseItems', { Id: loaded.item.Id }, { DateLastSaved: nativeDate(dateLastSaved) });
        if (context) {
          await insertVideoVersions(db, context, newVersions, { signal });
          await persistVideoVersionRelations(db, context.item, { reversePath: context.reversePath });
        }
        return readItemImageRows(db, loaded.item.Id);
      }, { signal });
      // Recursive remote localization can commit more than once during UpdateImagesAsync.
      loaded.rows = rows;
    }, { signal });
  }
  async persistImages(loaded: LoadedImageState, context: EditableImageContext = loaded) {
    await this.store.serializeWrites(async db => {
      if (!isDeepStrictEqual(await readItemImageRows(db, loaded.item.Id), loaded.rows))
        throw Object.assign(new Error('Image records changed while processing.'), { status: 409, code: 'metadata-conflict' });
      await persistImageMetadata(this.store, context, loaded.images, { preserveIndexOrder: true });
      loaded.rows = await readItemImageRows(db, loaded.item.Id);
      const available = [...loaded.rows];
      for (const image of loaded.images) {
        const index = available.findIndex(row => row.ImageType === imageTypeIndex(image.Type) && row.Path === image.Path);
        if (index >= 0) image.Id = available.splice(index, 1)[0].Id;
      }
    });
  }
  imageUpdate(loaded: LoadedImageState, context: EditableImageContext, signal?: AbortSignal) {
    return this.metadataUpdates.update(context, { Item: context.item, Images: loaded.images }, ItemUpdateType.ImageUpdate, {
      signal, persist: (updated, _result, options) => this.persist(loaded, { dateLastSaved: updated.item.DateLastSaved, context, ...options }),
      persistImages: updated => this.persistImages(loaded, updated),
    });
  }
  #editItem<Source>(itemId: string | undefined, { auth, signal, checkImageRevision }: ImageCaller,
    prepare: ((signal: AbortSignal) => Awaitable<Source>) | undefined,
    change: (loaded: LoadedImageState, context: EditableImageContext, signal: AbortSignal, source: Source | undefined) => Awaitable<boolean>) {
    return this.#track(() => this.#updateItem(itemId, signal, async activeSignal => {
      if (prepare) {
        const initial = await this.load(itemId, auth.User);
        if (checkImageRevision) checkImageRevision((await this.#describe(initial, initial.images, activeSignal)).revision);
      }
      const source = prepare && await prepare(activeSignal);
      return this.store.serializeWrites(async () => {
        const loaded = await this.load(itemId, auth.User);
        const edit = async (context: EditableImageContext) => {
          // A download can span an independent library update. Check the
          // ordered image set again here, before touching any asset.
          if (checkImageRevision) checkImageRevision((await this.#describe(loaded, loaded.images, activeSignal)).revision);
          if (!await change(loaded, context, activeSignal, source)) return;
          context.onImageRemoteChange = () => this.imageUpdate(loaded, context, activeSignal);
          await this.imageUpdate(loaded, context, activeSignal);
        };
        if (this.loadContext) await this.#runWithLoadedContext(loaded.item.Id, edit);
        else await edit(loaded);
      }, { signal: activeSignal });
    }));
  }
  uploadItem({ itemId, type }: ImageMutation, context: ImageCaller, upload: ImageUpload) {
    return this.#editItem(itemId, context, async signal => {
      if (type === 'Chapter') throw httpError(400, 'Cannot set chapter images using SetImagePath.');
      const source = upload(signal);
      const bytes = await source.read();
      await validateImageUpload(bytes, source.extension, signal);
      return { mimeType: source.mimeType, bytes, Type: type };
    }, async (loaded, metadata, signal, source) => {
      // Both upload controller aliases append backdrops and ignore the bound index.
      const index = multipleImages(type) ? loaded.images.filter(image => image.Type === type).length : 0;
      if (!source || source.Type === undefined) throw new TypeError('type.toLowerCase is not a function');
      await this.metadataImages.saveImage(metadata, loaded.images, { ...source, Type: source.Type }, { signal, index });
      return true;
    });
  }
  deleteItem({ itemId, type, index }: ImageMutation, context: ImageCaller) {
    return this.#editItem(itemId, context, undefined, async (loaded, metadata, signal) => {
      const image = await this.#findImage(loaded, type, index);
      if (!image) return false;
      if (isPhotoOriginal(loaded.item, image.Path)) throw httpError(409, 'The image is the original photo.');
      if (!remote(image) && clrTrim(image.Path ?? '') !== '') {
        try { await metadata.imageAssets.delete(image.Path, { signal }); }
        catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; }
      }
      const position = loaded.images.findIndex(value => value === image);
      if (position >= 0) loaded.images.splice(position, 1);
      return true;
    });
  }
  reorderItem({ itemId, type, index, newIndex }: ImageMutation, context: ImageCaller) {
    return this.#editItem(itemId, context, undefined, async (loaded, metadata, signal) => {
      if (!multipleImages(type)) {
        throw httpError(400, 'The change index operation is only applicable to backdrops and screen shots');
      }
      const first = await this.#findImage(loaded, type, index), second = await this.#findImage(loaded, type, newIndex);
      if (!first || !second || first.Path === second.Path || remote(first) || remote(second)) return false;
      let swapped;
      try { swapped = await metadata.imageAssets.swap(first.Path, second.Path, { signal }); }
      catch (error) {
        if (failureProperty(error, 'code') !== 'not-found') throw error;
        throw Object.assign(new Error('An image file is missing.', { cause: error }), { status: 404 });
      }
      for (const [image, file] of [[first, swapped[0]], [second, swapped[1]]] as const) {
        image.DateModified = file.modified ? nativeDate(normalizeProbeFileDate(file.modified)) : MIN_DATE;
        image.Width = image.Height = 0;
      }
      return true;
    });
  }
  remoteImages(itemId: string | undefined, { auth, signal }: ImageCaller, query?: RemoteImageOptions) {
    return this.#track(async () => {
      const loaded = await this.load(itemId, auth.User);
      const registry = this.metadataUpdates.registry;
      const read = async (context: EditableImageContext) => {
        const options = { ...query, logger: this.logger, signal };
        if (query) return listRemoteImages(registry, context, options);
        return (await remoteImageProviders(registry, context, options)).map(value => value.info);
      };
      return this.loadContext ? this.#runWithLoadedContext(loaded.item.Id, read) : read(loaded);
    });
  }
  downloadRemoteItem({ itemId, imageUrl, type }: RemoteDownload, context: ImageCaller) {
    return this.#editItem(itemId, context, async signal => {
      if (type === 'Chapter') throw httpError(400, 'Cannot set chapter images using SetImagePath.');
      if (!imageUrl || !clrTrim(imageUrl)) throw httpError(400, 'Image URL is required.');
      try { return { url: imageUrl, downloaded: await this.metadataImages.download(imageUrl, signal) }; }
      catch (error) {
        if (failureProperty(error, 'code') !== 'http-error') throw error;
        throw new Error('The remote image download failed.', { cause: error });
      }
    }, async (loaded, metadata, signal, source) => {
      const index = multipleImages(type) ? loaded.images.filter(image => image.Type === type).length : 0;
      if (!source) throw new TypeError('A remote image download is required.');
      await this.metadataImages.saveRemote(metadata, loaded.images, { Type: type, Url: source.url }, { signal, index, download: async () => source.downloaded });
      return true;
    });
  }
  updateProfile(userId: string, { auth, signal, checkProfileRevision }: ImageCaller, upload?: ImageUpload) {
    return this.#track(() => this.#updateItem(`user:${userId}`, signal, async activeSignal => {
      const selectUser = async () => {
        const user = await this.users.getUser(userId);
        if (!user) throw missing();
        if (!auth.IsAdministrator && !user.EnableUserPreferenceAccess) {
          const action = upload ? 'update' : 'delete';
          throw new HttpResult(403, `User is not allowed to ${action} the image.`, { text: true });
        }
        checkProfileRevision?.(user);
        return user;
      };
      let prepared: { source: ReturnType<ImageUpload>; bytes: Buffer } | undefined;
      if (upload) {
        await selectUser();
        const source = upload(activeSignal), bytes = await source.read();
        await validateImageUpload(bytes, source.extension, activeSignal);
        prepared = { source, bytes };
      }
      await this.store.serializeWrites(async () => {
        const user = await selectUser();
        if (!prepared) {
          if (!user.ProfileImage) return;
          try { await this.userAssets.delete(user.ProfileImage.Path, { signal: activeSignal }); }
          catch (error) {
            const code = failureProperty(error, 'code');
            if (typeof code !== 'string' || !['not-found', 'io', 'EIO', 'unavailable', 'is-directory'].includes(code)) throw error;
            if (code !== 'not-found') this.logger.error(error, 'Error deleting user profile image');
          }
          await this.users.setProfileImage(user.Id, null);
          return;
        }
        const { source, bytes } = prepared;
        const root = this.userAssets.metadataPath;
        if (!root) throw new Error('Profile image storage requires the user configuration directory.');
        if (typeof user.Username !== 'string' || !user.Username || user.Username === '.' || user.Username === '..'
          || /[\\/\0]/u.test(user.Username)) {
          throw new HttpResult(400, 'Invalid user.', { text: true });
        }
        const api = imagePathApi(root);
        const directory = api.resolve(root, user.Username), relative = api.relative(root, directory);
        if (!relative || relative === '..' || relative.startsWith(`..${api.sep}`) || api.isAbsolute(relative)) {
          throw new HttpResult(400, 'Invalid user.', { text: true });
        }
        const previousPath = user.ProfileImage?.Path ?? null;
        const defaultPath = api.join(directory, 'profile' + source.extension);
        const uniquePath = () => api.join(directory, `profile-${randomUUID()}${source.extension}`);
        let filename = previousPath ? uniquePath() : defaultPath;
        const writeImage = () => this.userAssets.write(filename, bytes, { signal: activeSignal, overwrite: false });
        const lastModified = this.users.now();
        let written = false;
        try {
          try { await writeImage(); }
          catch (error) {
            const code = failureProperty(error, 'code');
            if (previousPath || code !== 'EEXIST' && code !== 'already-exists') throw error;
            filename = uniquePath();
            await writeImage();
          }
          written = true;
          await this.users.setProfileImage(user.Id, { Path: filename, LastModified: nativeDate(lastModified) });
        } catch (error) {
          // A write can commit before reporting a connection error. Only
          // delete the candidate after confirming it has no persisted reference.
          if (written) {
            try {
              const current = await this.users.getUser(user.Id);
              if (current && current.ProfileImage?.Path !== filename) await this.userAssets.delete(filename);
            } catch (cleanup) {
              if (failureProperty(cleanup, 'code') !== 'not-found') this.logger.error(cleanup, 'Error cleaning up a failed profile image replacement');
            }
          }
          throw error;
        }
        if (previousPath && api.relative(previousPath, filename) !== '') {
          try { await this.userAssets.delete(previousPath, { signal: activeSignal }); }
          catch (error) { if (failureProperty(error, 'code') !== 'not-found') this.logger.error(error, 'Error deleting replaced user profile image'); }
        }
      }, { signal: activeSignal });
    }));
  }
  #runWithLoadedContext<Result>(itemId: string, operation: (loaded: EditableImageContext) => Awaitable<Result>) {
    const loader = this.loadContext;
    if (!loader?.withContext) throw new TypeError('this.loadContext.withContext is not a function');
    return loader.withContext(itemId, { includeChildren: false }, operation);
  }
  async #withLoadedContext<Result>(itemId: string, fallback: EditableImageContext,
    operation: (loaded: EditableImageContext) => Awaitable<Result>): Promise<Result> {
    if (!this.loadContext) return operation(fallback);
    if (typeof this.loadContext.withContext === 'function') {
      return this.loadContext.withContext(itemId, { includeChildren: false }, operation);
    }
    const context = await this.loadContext(itemId);
    try { return await operation(context); }
    finally { await context?.dispose?.(); }
  }
  async localize(loaded: LoadedImageState, image: DeliveredImage, index?: number, signal?: AbortSignal,
    options?: { reload?: boolean; user?: ImageUser }): Promise<DeliveredImage | undefined>;
  async localize(loaded: DeliveryState, image: DeliveredImage, index: number | undefined, signal: AbortSignal | undefined,
    options: { reload: true; user?: ImageUser }): Promise<DeliveredImage | undefined>;
  async localize(loaded: DeliveryState, image: DeliveredImage, index?: number, signal?: AbortSignal,
    { reload = false, user }: { reload?: boolean; user?: ImageUser } = {}): Promise<DeliveredImage | undefined> {
    if (!remote(image)) return image;
    return this.#updateItem(loaded.item.Id, signal, async combined => {
      let state: LoadedImageState;
      if (reload) {
        const current = await this.load(loaded.item.Id, user);
        const selected = index === undefined ? undefined : current.images.filter(value => value.Type === image.Type)[index];
        if (!selected) throw missing();
        state = reloadImageState(loaded, current);
        image = selected;
        if (!remote(image)) return image;
      } else {
        if (!isLoadedImageState(loaded)) throw missing();
        state = loaded;
      }
      return this.#withLoadedContext(state.item.Id, state, async context => {
        const update = () => this.imageUpdate(state, context, combined);
        context.onImageRemoteChange = update;
        let saved = false;
        for (const url of image.Path.split('|')) {
          try {
            if (image.Type === undefined) throw new TypeError('type.toLowerCase is not a function');
            await this.metadataImages.saveRemote(context, state.images, { Url: url, Type: image.Type }, { signal: combined, index });
            saved = true; break;
          } catch (error) {
            const status = failureProperty(error, 'status');
            if (failureProperty(error, 'code') !== 'http-error' || status !== 403 && status !== 404) throw error;
          }
        }
        if (!saved) {
          const pos = state.images.findIndex(value => value === image);
          if (pos >= 0) state.images.splice(pos, 1);
          await update();
          throw new Error('No remote image could be saved.');
        }
        await update();
        return index === undefined ? undefined : state.images.filter(value => value.Type === image.Type)[index];
      });
    });
  }
  item(options: ImageRequestOptions, context: ImageDeliveryContext) { return this.#track(() => this.#item(options, context)); }
  named(lookup: string, name: string, options: ImageRequestOptions, context: ImageDeliveryContext) {
    return this.#track(async () => {
      if (!isNamedImageMethod(lookup)) throw new TypeError('this.library[lookup] is not a function');
      const item = await this.library[lookup](name);
      if (!item) throw missing();
      return this.#item({ ...options, itemId: item.Id }, { ...context, auth: { ...context.auth, User: null } });
    });
  }
  async #findImage(loaded: LoadedImageState, type: ImageKind | undefined, index: number | undefined): Promise<DeliveredImage | undefined> {
    if (index === undefined) return undefined;
    if (index < 0) return undefined;
    if (type !== 'Chapter') return loaded.images.filter(value => value.Type === type)[index];
    const chapter = await this.store.run(async db => (await db.rows('Chapters', { where: { ItemId: loaded.item.Id, ChapterIndex: index } }))[0]);
    if (!chapter?.ImagePath) return undefined;
    if (typeof chapter.ImagePath !== 'string') throw new TypeError('A chapter image path must be text.');
    const modified = failureProperty(chapter, 'ImageDateModified');
    const dateModified = modified == null || typeof modified === 'string' || typeof modified === 'number' || modified instanceof Date
      ? modified : undefined;
    return { Path: (this.library.options.expandPath ?? ((value: string) => value))(chapter.ImagePath), DateModified: dateModified, Type: type };
  }
  async #item(options: ImageRequestOptions, context: ImageDeliveryContext) {
    const loaded = await this.load(options.itemId, context.auth?.User, context.embyClient), index = options.imageIndex ?? 0;
    const image = await this.#findImage(loaded, options.imageType, index);
    if (!image) return new HttpResult(404, `${loaded.item.Name} does not have an image of type ${options.imageType}`);
    return this.result({ loaded, image, options, context, index });
  }
  user(options: ImageRequestOptions, context: ImageDeliveryContext) { return this.#track(() => this.#user(options, context)); }
  async #user(options: ImageRequestOptions, context: ImageDeliveryContext) {
    const image = await this.store.run(async db => (await db.rows('ImageInfos', { where: { UserId: options.userId } }))[0]);
    if (!image) throw missing();
    return this.result({ loaded: { item: {}, imageAssets: this.userAssets }, image: { Path: image.Path, DateModified: image.LastModified, Type: 'Profile' },
      options: { tag: options.tag, format: options.format, quality: 90 }, context });
  }
  async info(itemId: string | undefined, options: { user?: ImageUser; embyClient?: boolean } = {}) {
    // Refresh image metadata under the physical item's existing lock. Only
    // read routes may accept a virtual album as the artwork selector.
    if (itemId && options.embyClient) {
      try { itemId = (await this.library.getItemRecord(itemId, options)).Id; }
      catch (error) { if (failureProperty(error, 'status') === 404) throw missing(); throw error; }
    }
    return (await this.infoSnapshot(itemId, options)).value;
  }
  infoSnapshot(itemId: string | undefined, options: { user?: ImageUser } = {}) { return this.#track(() => this.#info(itemId, options)); }
  async #info(itemId: string | undefined, { user }: { user?: ImageUser } = {}) {
    return this.#updateItem(itemId, this.#lifetime.signal, async signal => {
      const loaded = await this.load(itemId, user), originalImages = [...loaded.images];
      if (!originalImages.length) return this.#describe(loaded, originalImages, signal);
      const runUpdate = async (context: EditableImageContext) => {
        context.onImageRemoteChange = () => this.imageUpdate(loaded, context, signal);
        await this.metadataImages.updateImages(context, loaded.images, { signal,
          persistImages: () => this.persistImages(loaded, context) });
      };
      if (originalImages.some(remote)) await this.#withLoadedContext(loaded.item.Id, loaded, runUpdate);
      else await runUpdate(loaded);
      // The controller captures the original array before UpdateImagesAsync replaces it.
      return this.#describe(loaded, originalImages, signal);
    });
  }
  async #describe(loaded: LoadedImageState, images: readonly LoadedImageRow[], signal: AbortSignal) {
    const ordered: { image: LoadedImageRow; index?: number }[] = images.filter(image => !multipleImages(image.Type)).map(image => ({ image }));
    for (const type of new Set(images.filter(image => multipleImages(image.Type)).map(image => image.Type)))
      images.filter(image => image.Type === type).forEach((image, index) => ordered.push({ image, index }));
    const rows = await Promise.all(ordered.map(async ({ image, index }) => {
      const result: ImageSummary = { Path: image.Path, ImageIndex: index, ImageType: image.Type,
        ImageTag: md5Guid(`${loaded.item.Path ?? ''}${dateTicks(image.DateModified)}`), Size: 0n };
      let identity;
      if (!remote(image)) try {
        const file = await loaded.imageAssets.stat(image.Path, { signal });
        result.Size = file.size ?? 0n;
        identity = [file.kind, file.version, file.versionReliability, file.modified instanceof Date ? file.modified.getTime() : file.modified];
        if (image.Blurhash != null) {
          const bytes = typeof image.Blurhash === 'string' ? Buffer.from(image.Blurhash, 'utf8') : Buffer.from(image.Blurhash);
          result.BlurHash = bytes.toString('utf8');
        }
        if (image.Width > 0 && image.Height > 0) { result.Width = image.Width; result.Height = image.Height; }
      } catch (error) { signal.throwIfAborted(); this.logger.error(error); }
      return { result, identity: [image.Id, identity] };
    }));
    const value = rows.map(row => row.result);
    // Keep storage versions and database row identifiers private. ImageTag
    // alone may be shared by several backdrops with the same modified time.
    return { value, revision: [loaded.item.Id, loaded.item.Path, loaded.item.DateLastSaved, value, rows.map(row => row.identity)] };
  }
  result({ loaded, image, options, context, index, dlna = true }: ImageResult) {
    return BinaryResult.stream((request, response) => this.#track(async () => {
      this.#lifetime.signal.throwIfAborted();
      const controller = new AbortController(), abort = () => controller.abort();
      this.#lifetime.signal.addEventListener('abort', abort, { once: true }); this.#responses.add(response);
      request.once('aborted', abort); response.once('close', abort);
      const managedHeaders = ['Content-Type', 'transferMode.dlna.org', 'realTimeInfo.dlna.org', 'Age', 'Vary',
        'Content-Disposition', 'Cache-Control', 'Pragma', 'Last-Modified', 'ETag', 'Content-Length'];
      const previousHeaders = new Map(managedHeaders.map(name => [name, response.getHeader(name)]));
      let handle: StorageReadHandle | undefined;
      let publishNativeMissingHeaders: (() => void) | null = null;
      try {
        const localized = await this.localize(loaded, image, index, controller.signal, { reload: true, user: context.auth?.User });
        if (!localized) throw new TypeError("Cannot read properties of undefined (reading 'Path')");
        image = localized;
        let percent = options.percentPlayed, count = options.unplayedCount;
        if (percent != null && (percent <= 0 || percent >= 100)) percent = undefined;
        if (percent != null) count = undefined;
        if (count != null && count <= 0) count = undefined;
        const result = await this.processor.process({ item: loaded.item, image, assets: loaded.imageAssets, signal: controller.signal,
          skipPassthroughRead: request.method === 'HEAD',
          Width: options.width, Height: options.height, MaxWidth: options.maxWidth, MaxHeight: options.maxHeight,
          FillWidth: options.fillWidth, FillHeight: options.fillHeight, Quality: options.quality ?? 100,
          Blur: options.blur, BackgroundColor: options.bg, ForegroundLayer: options.foreground,
          PercentPlayed: percent, UnplayedCount: count, SupportedOutputFormats: imageFormats({ headers: request.headers, query: context.query }, options.format) });
        const date = asDate(result.dateModified);
        const tag = typeof options.tag === 'string' && options.tag && !/[^\x21\x23-\x7e\x80-\xff]/u.test(options.tag) ? options.tag : null;
        const rawCache = request.headersDistinct?.['cache-control'] ?? [request.headers['cache-control']];
        const disabled = rawCache.includes('no-cache');
        const applyHeaders = (lastModified: Date, includeLastModified = true) => {
          response.setHeader('Content-Type', result.mimeType ?? 'text/plain');
          if (dlna) { response.setHeader('transferMode.dlna.org', 'Interactive'); response.setHeader('realTimeInfo.dlna.org', 'DLNA.ORG_TLAG=*'); }
          response.setHeader('Age', String(roundEven((Date.now() - date.getTime()) / 1000)));
          response.appendHeader('Vary', 'Accept'); response.setHeader('Content-Disposition', 'attachment');
          if (disabled) { response.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate'); response.setHeader('Pragma', 'no-cache, no-store, must-revalidate'); }
          else {
            response.setHeader('Cache-Control', tag ? 'public, max-age=31536000, immutable' : 'public');
            if (tag) response.setHeader('ETag', `"${tag}"`);
          }
          if (includeLastModified || !disabled) response.setHeader('Last-Modified', (lastModified ?? date).toUTCString());
        };
        if (!disabled) {
          const none = request.headers['if-none-match'], since = invariantLocalTicks(request.headers['if-modified-since']);
          if (tag && (none === tag || none === `"${tag}"`) || since != null && dateTicks(result.dateModified) <= since) {
            applyHeaders(date, false); response.statusCode = 304; response.end(); return;
          }
        }
        // Native ImageController.GetImageResult writes headers before PhysicalFile
        // stats the file; preserve them for untagged missing-file 404s while never
        // leaking immutable Cache-Control or ETag on tagged failures.
        if (!tag) publishNativeMissingHeaders = () => applyHeaders(date, false);
        let file: Pick<ImageAssetStat, 'size' | 'modified' | 'version'> =
          result.original ? await loaded.imageAssets.stat(result.path, { signal: controller.signal }) : { size: result.bytes.length, modified: result.dateModified };
        const since = httpDate(request.headers['if-modified-since']), unmodified = httpDate(request.headers['if-unmodified-since']);
        const checkConditionals = (targetModified: number) => {
          const unchanged = Number.isFinite(since) && since <= Date.now() && targetModified <= since;
          const changed = Number.isFinite(unmodified) && unmodified <= Date.now() && targetModified > unmodified;
          if (!changed && !unchanged) return false;
          applyHeaders(new Date(targetModified));
          response.statusCode = changed ? 412 : 304;
          if (changed) response.setHeader('Content-Length', '0');
          response.end();
          return true;
        };
        let modified = Math.floor(new Date(file.modified ?? date).getTime() / 1000) * 1000;
        if (checkConditionals(modified)) return;
        if (request.method === 'HEAD') {
          applyHeaders(new Date(modified));
          if (file.size != null) response.setHeader('Content-Length', String(file.size));
          response.end();
          return;
        }
        if (result.bytes) {
          applyHeaders(new Date(modified));
          if (file.size != null) response.setHeader('Content-Length', String(file.size));
          response.end(result.bytes);
        } else {
          handle = await loaded.imageAssets.openRead(result.path, { signal: controller.signal });
          const sameVersion = file.version != null && file.version === handle.version;
          file = { size: handle.contentLength ?? handle.size ?? handle.totalSize ?? (sameVersion ? file.size : null),
            modified: handle.modified ?? (sameVersion ? file.modified : null) };
          modified = Math.floor(new Date(file.modified ?? date).getTime() / 1000) * 1000;
          if (checkConditionals(modified)) return;
          applyHeaders(new Date(modified));
          if (file.size != null) response.setHeader('Content-Length', String(file.size));
          let length = 0n;
          for await (const chunk of handle.stream) { controller.signal.throwIfAborted(); length += BigInt(chunk.length); if (!response.write(chunk)) await once(response, 'drain', { signal: controller.signal }); }
          if (file.size != null && length !== BigInt(file.size)) throw new Error('The image stream length changed.');
          response.end();
        }
      } catch (error) {
        if (response.headersSent || controller.signal.aborted) { response.destroy(); return; }
        // Restore every header published by this handler before the application writes its error body.
        for (const [name, previous] of previousHeaders) {
          if (previous === undefined) response.removeHeader(name); else response.setHeader(name, previous);
        }
        const code = failureProperty(error, 'code');
        if (code === 'not-found' && publishNativeMissingHeaders) publishNativeMissingHeaders();
        const status = typeof code === 'string' ? storageStatuses[code] : undefined;
        if (status != null && failureProperty(error, 'status') == null) Object.assign(Object(error), { status });
        throw error;
      } finally {
        request.removeListener('aborted', abort); response.removeListener('close', abort);
        this.#lifetime.signal.removeEventListener('abort', abort); this.#responses.delete(response); await handle?.close();
      }
    }));
  }
  async close() { this.#lifetime.abort(); for (const response of this.#responses) response.destroy(); await this.metadataImages.close(); await Promise.allSettled(this.#active); }
}
