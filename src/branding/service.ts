import path from 'node:path';
import { HttpResult, noContent, notFound } from '../http/binding.js';
import { MIN_DATE } from '../library/records.js';
import { clrTrim } from '../metadata/whitespace.js';
import { MetadataImageAssets, imagePathApi, type ImageAssetFileSystem } from '../metadata/image-assets.js';
import { decodeBase64Stream, imageUploadExtension } from '../images/upload.js';
import { failureProperty } from '../core/operation-failure.js';
import type { IncomingMessage } from 'node:http';
import type { BrandingConfigurationStore, BrandingOptions } from './configuration.js';
import type { RouteContext } from '../http/route-contracts.js';
import type { bindSplashscreenOptions } from '../http/image-routes.js';
import type { StorageFileSystem } from '../storage/files.js';

type SplashscreenOptions = ReturnType<typeof bindSplashscreenOptions>;
type ImageContext = Pick<RouteContext, 'auth' | 'query'>;
type UploadRequest = Pick<IncomingMessage, 'headers'> & {
  destroy(error?: Error): unknown;
  iterator(options: { destroyOnReturn: false }): AsyncIterable<Uint8Array | string>;
};
type AssetFileSystem = Pick<StorageFileSystem, 'stat' | 'writeFile' | 'unlink'>;
interface BrandingAssets extends Pick<MetadataImageAssets, 'stat' | 'read' | 'openRead'> {
  fileSystem?: AssetFileSystem;
  resolve(filename: string): PromiseLike<{ localPath?: string | null }>;
  delete(filename: string): unknown;
}
interface BrandingImageDelivery {
  result(input: { loaded: { item: object; imageAssets: BrandingAssets }; image: { Path: string; DateModified: string };
    options: SplashscreenOptions & { quality: number }; context: ImageContext; dlna: false }): unknown;
}
interface BrandingServiceOptions {
  configurationStore?: Pick<BrandingConfigurationStore, 'options' | 'save' | 'close'>;
  images?: BrandingImageDelivery;
  dataPath?: string | null;
  assets?: BrandingAssets;
  fileSystem?: ImageAssetFileSystem;
}
const missingAsset = (error: unknown) => {
  const code = failureProperty(error, 'code');
  return code === 'ENOENT' || code === 'not-found';
};

export class BrandingService {
  #lifetime = new AbortController();
  #active = new Set<Promise<unknown>>();
  #requests = new Set<UploadRequest>();
  #tail: Promise<unknown> = Promise.resolve();
  declare configurationStore: NonNullable<BrandingServiceOptions['configurationStore']>;
  declare images: BrandingImageDelivery;
  declare dataPath: string | null | undefined;
  assets: BrandingAssets;

  constructor({ configurationStore, images, dataPath, assets, fileSystem }: BrandingServiceOptions = {}) {
    if (!configurationStore || !images) throw new TypeError('Branding requires native configuration and image delivery services.');
    Object.assign(this, { configurationStore, images, dataPath });
    this.assets = assets ?? new MetadataImageAssets({ fileSystem, stateRoots: dataPath ? [dataPath] : [] });
  }
  #options(property: keyof BrandingOptions) {
    const options = this.configurationStore.options;
    if (options === null) throw new TypeError(`Cannot read properties of null (reading '${property}')`);
    return options;
  }
  getOptions({ includeLocation = false } = {}) {
    const { LoginDisclaimer, CustomCss, SplashscreenEnabled, SplashscreenLocation } = this.#options('LoginDisclaimer');
    return { LoginDisclaimer, CustomCss, SplashscreenEnabled, ...(includeLocation && { SplashscreenLocation }) };
  }
  #mutate<Result>(operation: () => Result) {
    if (this.#lifetime.signal.aborted) return Promise.reject(this.#lifetime.signal.reason);
    const task = this.#tail.then(() => { this.#lifetime.signal.throwIfAborted(); return operation(); });
    this.#active.add(task); this.#tail = task.catch(() => {});
    task.then(() => this.#active.delete(task), () => this.#active.delete(task));
    return task;
  }
  updateOptions(options: Partial<BrandingOptions>, check?: (current: ReturnType<BrandingService['getOptions']>) => void) {
    return this.#mutate(() => this.configurationStore.save(options, {
      check: () => check?.(this.getOptions({ includeLocation: true })),
    }));
  }
  async #exists(filename: string) {
    if (!imagePathApi(filename).isAbsolute(filename) || filename.includes('\0')) return false;
    try { return (await this.assets.stat(filename, { signal: this.#lifetime.signal })).kind === 'file'; }
    catch (error) {
      const code = failureProperty(error, 'code');
      if (typeof code === 'string' && ['not-found', 'ENOENT', 'ENOTDIR', 'permission-denied', 'EACCES', 'EPERM'].includes(code)) return false;
      throw error;
    }
  }
  async splashscreen(options: SplashscreenOptions, context: ImageContext) {
    this.#lifetime.signal.throwIfAborted();
    const branding = this.#options('SplashscreenEnabled');
    if (!branding.SplashscreenEnabled && !context.auth.IsAdministrator) return notFound();
    let filename = branding.SplashscreenLocation;
    if (!filename || clrTrim(filename) === '' || !await this.#exists(filename)) {
      if (!this.dataPath) return notFound();
      filename = path.join(this.dataPath, 'splashscreen.png');
      if (!await this.#exists(filename)) return notFound();
    }
    return this.images.result({ loaded: { item: {}, imageAssets: this.assets }, image: { Path: filename, DateModified: MIN_DATE },
      options: { ...options, quality: 90 }, context, dlna: false });
  }
  upload(request: UploadRequest) {
    if (this.#lifetime.signal.aborted) return Promise.reject(this.#lifetime.signal.reason);
    this.#requests.add(request);
    return this.#mutate(async () => {
      const extension = imageUploadExtension(request.headers['content-type']);
      if (!extension) return new HttpResult(400, 'Incorrect ContentType.');
      if (!this.dataPath) throw Object.assign(new Error('Native instance data storage is unavailable.'), { status: 501 });
      const filename = path.join(this.dataPath, 'splashscreen-upload' + extension);
      const maxUploadBytes = 30 * 1024 * 1024;
      const maxRawUploadBytes = 42 * 1024 * 1024;
      const tooLarge = () => Object.assign(new Error('Splashscreen upload too large.'), { status: 413 });
      const contentLength = Number(request.headers['content-length']);
      if (Number.isFinite(contentLength) && contentLength > maxRawUploadBytes) throw tooLarge();
      const signal = this.#lifetime.signal;
      async function* bounded(stream: AsyncIterable<Uint8Array | string>) {
        let rawBytes = 0;
        for await (const chunk of stream) {
          rawBytes += chunk.length;
          if (rawBytes > maxRawUploadBytes) throw tooLarge();
          yield chunk;
        }
      }
      async function* decoded() {
        let totalBytes = 0;
        for await (const bytes of decodeBase64Stream(bounded(request.iterator({ destroyOnReturn: false })), { signal })) {
          totalBytes += bytes.length;
          if (totalBytes > maxUploadBytes) throw tooLarge();
          yield bytes;
        }
      }
      const publishAsset = async () => {
        const { fileSystem } = this.assets;
        await this.assets.resolve(filename);
        if (!fileSystem) throw new TypeError("Cannot read properties of undefined (reading 'stat')");
        const previous = await fileSystem.stat(filename).catch((error: unknown) => {
          if (!missingAsset(error)) throw error;
        });
        if (previous && (!previous.isFile() || (Number(failureProperty(previous, 'mode')) & 0o222) === 0)) {
          throw Object.assign(new Error('The custom splashscreen is not writable.'), { code: 'EACCES' });
        }
        await fileSystem.writeFile(filename, decoded(), { atomic: true, signal });
      };
      try {
        if (this.#options('SplashscreenLocation').SplashscreenLocation === filename) await publishAsset();
        else await this.configurationStore.save({ SplashscreenLocation: filename }, { publishAsset });
        return noContent();
      } catch (error) {
        if (missingAsset(error)) Object.assign(Object(error), { status: 404 });
        throw error;
      }
    }).finally(() => this.#requests.delete(request));
  }
  deleteSplashscreen() {
    return this.#mutate(async () => {
      const filename = this.#options('SplashscreenLocation').SplashscreenLocation;
      if (filename && await this.#exists(filename)) {
        const location = await this.assets.resolve(filename);
        if (location.localPath) {
          const { fileSystem } = this.assets;
          // libuv clears Windows read-only attributes when unlinking a file.
          if (process.platform === 'win32') {
            if (!fileSystem) throw new TypeError("Cannot read properties of undefined (reading 'stat')");
            const info = await fileSystem.stat(location.localPath);
            if ('mode' in info && typeof info.mode === 'number' && (info.mode & 0o222) === 0) {
              throw Object.assign(new Error('The custom splashscreen is read-only.'), { code: 'EPERM' });
            }
          }
          if (!fileSystem) throw new TypeError("Cannot read properties of undefined (reading 'unlink')");
          await fileSystem.unlink(location.localPath);
        } else await this.assets.delete(filename);
        await this.configurationStore.save({ SplashscreenLocation: null });
      }
      return noContent();
    });
  }
  async close() {
    this.#lifetime.abort();
    for (const request of this.#requests) request.destroy(this.#lifetime.signal.reason);
    await Promise.allSettled(this.#active);
    await this.configurationStore.close();
  }
}
