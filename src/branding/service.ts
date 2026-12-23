import path from 'node:path';
import { createHash } from 'node:crypto';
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
interface BrandingAssets extends Pick<MetadataImageAssets, 'stat' | 'read' | 'openRead' | 'vfs'> {
  fileSystem?: AssetFileSystem;
  resolve(filename: string): PromiseLike<{ localPath?: string | null; accessPath?: string }>;
  delete(filename: string, options?: { ifMatch?: string; signal?: AbortSignal }): unknown;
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
type BrandingRevision = { options: ReturnType<BrandingService['getOptions']>; imageVersion: string | null };
type BrandingCheck = (state: BrandingRevision) => void;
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
  async #revision(): Promise<BrandingRevision> {
    const options = this.getOptions({ includeLocation: true });
    const filename = options.SplashscreenLocation;
    let imageVersion: string | null = null;
    if (filename && imagePathApi(filename).isAbsolute(filename) && !filename.includes('\0')) {
      const signal = this.#lifetime.signal;
      try {
        const stat = await this.assets.stat(filename, { signal });
        if (stat.kind === 'file') {
          // Replacing an upload of the same type leaves every DTO field
          // unchanged. Some virtual mounts have no reliable file identity.
          imageVersion = stat.versionReliability === 'strong' && stat.version
            ? 'version:' + stat.version
            : 'content:' + createHash('sha256').update(await this.assets.read(filename, { signal })).digest('hex');
        }
      } catch (error) {
        signal.throwIfAborted();
        if (!missingAsset(error) && failureProperty(error, 'code') !== 'ENOTDIR') imageVersion = 'unavailable';
      }
    }
    return { options, imageVersion };
  }
  revision() { return this.#mutate(() => this.#revision()); }
  async #checkImage(check: BrandingCheck) {
    const state = await this.#revision();
    check(state);
    if (state.imageVersion === 'unavailable') throw new HttpResult(409);
    return state.imageVersion;
  }
  updateOptions(options: Partial<BrandingOptions>, check?: BrandingCheck) {
    return this.#mutate(() => this.configurationStore.save(options, {
      check: check && (async () => check(await this.#revision())),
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
  upload(request: UploadRequest, check?: BrandingCheck) {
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
      if (check) await this.#checkImage(check);
      let failedCheck: HttpResult | undefined;
      const beforePublish = check && (() => this.#checkImage(check).catch(error => {
        // A storage adapter may translate errors thrown by a byte producer.
        if (error instanceof HttpResult) failedCheck = error;
        throw error;
      }));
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
        // The atomic writer still owns its temporary file at this point.
        // A replacement while the client was sending data must survive.
        if (beforePublish) await beforePublish();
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
        if (failedCheck) throw failedCheck;
        if (missingAsset(error)) Object.assign(Object(error), { status: 404 });
        throw error;
      }
    }).finally(() => this.#requests.delete(request));
  }
  deleteSplashscreen(check?: BrandingCheck) {
    return this.#mutate(async () => {
      const version = check && await this.#checkImage(check);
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
          if (check) await this.#checkImage(check);
          await fileSystem.unlink(location.localPath);
        } else {
          if (check) await this.#checkImage(check);
          try {
            const conditional = version?.startsWith('version:') && location.accessPath
              && this.assets.vfs?.capabilities(location.accessPath).conditionalWrite;
            await this.assets.delete(filename, { signal: this.#lifetime.signal,
              ...(conditional && version && { ifMatch: version.slice('version:'.length) }) });
          } catch (error) {
            if (failureProperty(error, 'code') === 'version-changed') throw new HttpResult(412);
            throw error;
          }
        }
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
