import { availableParallelism } from 'node:os';
import { dateTicks, libraryError } from './records.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { ItemUpdateType } from '../metadata/save-manager.js';
import { publishNativeImageInfos } from '../metadata/images.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { failureProperty } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { MetadataExistingImageRow, MetadataImages } from '../metadata/images.js';
import type { GuideProgramContext } from './live-tv-guide-store.js';
import type { NativeItemEntity, NativeItemImage } from './native-item-entity-contracts.js';
import type { CohortLinkStore, createNativeItemCohort } from './native-item-cohort.js';

type Work<Result> = Result | PromiseLike<Result>;
export type GuideImageView = Awaited<ReturnType<typeof createNativeItemCohort>>;
type GuideImageSlotRow = { Ordinal: bigint | number | string; SlotKey: string };

interface GuideImageOptions {
  store: Pick<PostgresStore<PostgresDatabase>, 'run'>;
  linkedChildren: CohortLinkStore;
  loadContext(id: string, options: { draft: NativeItemEntity }): Work<GuideProgramContext>;
  itemCreation: { registerItem(item: NativeItemEntity): unknown };
  updates: {
    update(loaded: GuideProgramContext, result: { Item: NativeItemEntity; Images: MetadataExistingImageRow[] },
      reason: number, options: { signal?: AbortSignal }): Work<unknown>;
  };
  images: Pick<MetadataImages, 'saveRemote'>;
  canDownloadImage(url: string): Work<boolean>;
  reportImageSuccess?(url: string): unknown;
  reportImageFailure?(url: string, error: unknown): Work<unknown>;
  runWorker(operation: () => Promise<void>): Work<unknown>;
  onError?(error: unknown, url: string, item: NativeItemEntity): unknown;
  parallelism?: number;
}

const failure = (message: string) => libraryError(500, message);
const nullReference = () => Object.assign(new TypeError('Guide images require initialized collections and paths.'), { status: 500 });
function imagePath(image: NativeItemImage) {
  if (typeof image?.Path !== 'string') throw nullReference();
  return ordinalIgnoreCaseKey(image.Path);
}
const local = (image: NativeItemImage) => !imagePath(image).startsWith('HTTP');
export const guideImageRows = (item: NativeItemEntity) => item.ImageInfos!.map(image => ({ ...image,
  Blurhash: image.BlurHash == null ? null : Buffer.from(image.BlurHash, 'utf8') }));
function restoreReferences(item: NativeItemEntity, originals: readonly NativeItemImage[]) {
  const values = item.ImageInfos!;
  // SaveImage/RunMetadataSavers mutate existing ItemImageInfo references. The
  // metadata row bridge publishes plain values, so restore the original refs.
  item.ImageInfos = values.map((value, index) => {
    const original = originals[index];
    if (!original) return value;
    Object.assign(original, value); return original;
  });
}

/** GuideManager.PreCacheImages and LibraryManager.ConvertImageToLocal. The
 * caller owns shared images/updates/storage; close drains this consumer first. */
export class LiveTvGuideImages {
  #closed = false;
  #closing: Promise<void> | undefined;
  #work = new Set<Promise<void>>();
  #lifetime = new AbortController();
  declare readonly store: GuideImageOptions['store'];
  declare readonly linkedChildren: GuideImageOptions['linkedChildren'];
  declare readonly loadContext: GuideImageOptions['loadContext'];
  declare readonly itemCreation: GuideImageOptions['itemCreation'];
  declare readonly updates: GuideImageOptions['updates'];
  declare readonly images: GuideImageOptions['images'];
  declare readonly canDownloadImage: GuideImageOptions['canDownloadImage'];
  declare readonly reportImageSuccess: GuideImageOptions['reportImageSuccess'];
  declare readonly reportImageFailure: GuideImageOptions['reportImageFailure'];
  declare readonly runWorker: GuideImageOptions['runWorker'];
  declare readonly onError: NonNullable<GuideImageOptions['onError']>;
  declare readonly parallelism: number;
  constructor({ store, linkedChildren, loadContext, itemCreation, updates, images, canDownloadImage, reportImageSuccess, reportImageFailure,
    runWorker, onError = () => {}, parallelism = Math.min(availableParallelism(), 10) }: GuideImageOptions) {
    if (typeof store?.run !== 'function' || !linkedChildren || typeof loadContext !== 'function'
      || typeof itemCreation?.registerItem !== 'function' || typeof updates?.update !== 'function'
      || typeof images?.saveRemote !== 'function' || typeof canDownloadImage !== 'function'
      || typeof runWorker !== 'function' || typeof onError !== 'function' || !Number.isInteger(parallelism) || parallelism < 1 || parallelism > 10) {
      throw new TypeError('Guide image caching requires SQL cohorts, actual image and repository services, and owned workers.');
    }
    Object.assign(this, { store, linkedChildren, loadContext, itemCreation, updates, images, canDownloadImage, reportImageSuccess, reportImageFailure, runWorker, onError, parallelism });
  }

  preCache(view: GuideImageView, maxCacheDate: string | Date) {
    if (this.#closed) return Promise.reject(libraryError(503, 'Guide image caching has closed.'));
    if (typeof view?.guideImagePlan !== 'function' || typeof view?.withSlot !== 'function') return Promise.reject(new TypeError('An owned native program cohort is required.'));
    const cutoff = dateTicks(maxCacheDate instanceof Date ? maxCacheDate.toISOString() : maxCacheDate), retained = view.retain();
    // Publish admission before invoking a potentially reentrant limit callback.
    const pending = Promise.resolve().then(() => this.#preCache(retained, cutoff));
    this.#work.add(pending);
    const finish = () => this.#work.delete(pending); pending.then(finish, finish);
    return pending;
  }

  async #preCache(view: GuideImageView, cutoff: bigint) {
    let selected: GuideImageView | undefined, primary: unknown;
    const stopped = new AbortController(), active = new Set<Promise<unknown>>(); let workerFailure: unknown;
    const signal = AbortSignal.any([this.#lifetime.signal, stopped.signal]);
    try {
      await view.flush();
      selected = await this.store.run(async session => {
        if (session.inTransaction) throw new TypeError('Guide image selection requires a nontransaction session.');
        const source = view.guideImagePlan(), offset = source.values.length;
        const text = nativeTextSql(session.schemaName), id = `lower(replace(${text.projection('candidate."Id"')},'-',''))`;
        return view.view({ session, plan: { text: `WITH candidates AS (SELECT * FROM (${source.text}) programs
            WHERE "EndDateTicks"<$${offset + 1} AND "HasRemoteImage" IS DISTINCT FROM FALSE),
          ranked AS (SELECT candidate.*,row_number() OVER(PARTITION BY ${id} ORDER BY "Ordinal") AS identity_ordinal FROM candidates candidate)
          SELECT "Ordinal","SlotKey" FROM ranked WHERE identity_ordinal=1 OR "HasRemoteImage" IS NULL ORDER BY "Ordinal"`,
          values: [...source.values, cutoff] } });
      });
      // SQL owns filtering and identity winners. Only bounded slot keys, then
      // one live entity per worker, cross into Node.
      const currentSelection = selected;
      for (let after = 0n; !signal.aborted;) {
        const plan = currentSelection.orderedPlan();
        const rows = await this.store.run(async db => (await db.client.query<GuideImageSlotRow>({ text: `SELECT "Ordinal","SlotKey" FROM (${plan.text}) selection
          WHERE "Ordinal">$2 ORDER BY "Ordinal" LIMIT $3 /* guide-image-slot-page */`, values: [...plan.values, after, Math.min(this.parallelism, 128)] })).rows);
        if (!rows.length) break;
        for (const row of rows) {
          if (signal.aborted) break;
          while (active.size >= this.parallelism) await Promise.race(active);
          if (signal.aborted) break;
          after = BigInt(row.Ordinal);
          // The initial predicate is outside the worker body in native LINQ.
          await currentSelection.withSlot(row.SlotKey, item => {
            if (!Array.isArray(item.ImageInfos)) throw nullReference();
            item.ImageInfos.some(image => !local(image));
          });
          const task = Promise.resolve().then(() => this.runWorker(() => currentSelection.withSlot(row.SlotKey, item => this.#program(item, signal))))
            .catch(error => { workerFailure ??= error; stopped.abort(error); });
          active.add(task); task.finally(() => active.delete(task)).catch(() => {});
        }
      }
      await Promise.all(active);
      if (workerFailure) throw workerFailure;
    } catch (error) { primary = error; stopped.abort(error); await Promise.allSettled(active); throw error; }
    finally {
      const errors = [];
      for (const release of [() => selected?.release(), () => view.release()]) try { await release(); } catch (error) { errors.push(error); }
      if (errors.length) throw new AggregateError(primary ? [primary, ...errors] : errors,
        String(failureProperty(primary, 'message') ?? 'Guide image cohort release failed.'), primary ? { cause: primary } : undefined);
    }
  }

  async #program(item: NativeItemEntity, signal: AbortSignal) {
    const rejected = new Set<NativeItemImage>();
    for (let index = 0; index < item.ImageInfos!.length; index++) {
      if (signal.aborted) return;
      const image = item.ImageInfos![index];
      if (local(image)) continue;
      const url = image.Path!;
      const allowed = await this.canDownloadImage(url);
      if (signal.aborted) return;
      if (!allowed) { rejected.add(image); continue; }
      try {
        // Native ConvertImageToLocal completes an admitted image without the
        // foreach cancellation token, including its repository update.
        const converted = await this.#convert(item, image);
        Object.assign(item.ImageInfos!, { [index]: converted });
        await this.reportImageSuccess?.(url);
      } catch (error) {
        const cause = failureProperty(error, 'cause');
        const httpError = failureProperty(error, 'code') === 'http-error' || failureProperty(cause, 'code') !== 'http-error' ? error : cause;
        if (await this.reportImageFailure?.(url, httpError)) rejected.add(image);
        try { void Promise.resolve(this.onError(error, url, item)).catch(() => {}); } catch { /* Continue after logging. */ }
      }
    }
    if (rejected.size) {
      item.ImageInfos = [...new Set(item.ImageInfos!.filter(image => !rejected.has(image)))];
      const retained = [...item.ImageInfos], loaded = await this.loadContext(item.Id, { draft: item });
      try {
        const rows = guideImageRows(item);
        loaded.context.images = rows;
        await this.updates.update(loaded, { Item: item, Images: rows }, ItemUpdateType.ImageUpdate, { signal });
        restoreReferences(item, retained);
      } finally { await loaded.dispose(); }
    }
  }

  async #convert(item: NativeItemEntity, image: NativeItemImage) {
    let lastHttpError: unknown;
    for (const url of image.Path!.split('|')) {
      try {
        const loaded = await this.loadContext(item.Id, { draft: item }); let primary: unknown;
        try {
          const original = [...item.ImageInfos!], rows = guideImageRows(item);
          loaded.context.images = rows;
          await this.images.saveRemote(loaded, rows, { Url: url, Type: image.Type }, { index: 0 });
          publishNativeImageInfos(item, rows); restoreReferences(item, original);
          try { await this.updates.update(loaded, { Item: item, Images: rows }, ItemUpdateType.ImageUpdate, {}); }
          finally { restoreReferences(item, original); }
          const result = item.ImageInfos!.find(value => value.Type === image.Type);
          if (!result) throw failure(`Downloaded ${image.Type} image 0 from ${url} is not attached to ${item.Name} (${item.Id})`);
          return result;
        } catch (error) { primary = error; throw error; }
        finally {
          try { await loaded.dispose(); } catch (error) {
            const message = failureProperty(primary, 'message');
            throw primary ? new AggregateError([primary, error], message === undefined ? undefined : String(message), { cause: primary }) : error;
          }
        }
      } catch (error) {
        if (failureProperty(error, 'name') === 'AbortError' || failureProperty(error, 'code') === 'cancelled') {
          throw error;
        }
        const urls = image.Path!.split('|');
        const code = failureProperty(error, 'code');
        if (urls.length > 1 && (code === 'http-error' || code === 'unavailable' || code === 'timeout' || error instanceof TypeError)) {
          lastHttpError = error;
          continue;
        }
        if (code === 'http-error') {
          const status = failureProperty(error, 'status');
          if (status === 403 || status === 404) {
            lastHttpError = error;
            continue;
          }
        }
        throw error;
      }
    }
    const error = failure(`Unable to convert any ${image.Type} image url in "${image.Path}" to a local file for ${item.Name} (${item.Id})`);
    if (lastHttpError !== undefined) error.cause = lastHttpError;
    throw error;
  }

  close() {
    if (this.#closing) return this.#closing;
    this.#closed = true; this.#lifetime.abort();
    this.#closing = Promise.allSettled([...this.#work]).then(() => {}); return this.#closing;
  }
}
