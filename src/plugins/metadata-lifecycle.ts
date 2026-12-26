import { failureProperty, withCleanup } from '../core/operation-failure.js';
import type { ItemCreationService } from '../library/item-creation-service.js';
import type { ContextLoaderProperties } from '../library/metadata-context.js';
import { createNativeItemCohort, type CohortLinkStore } from '../library/native-item-cohort.js';
import { isNativeItemEntity } from '../library/native-item-entity.js';
import { sameId } from '../library/records.js';
import { publishNativeImageInfos, type MetadataImages } from '../metadata/images.js';
import { saveMetadataItem } from '../metadata/save-item.js';
import { ItemUpdateType } from '../metadata/save-manager.js';
import type { SeriesMetadataLifecycleHost } from '../metadata/series-lifecycle-host.js';
import type { MetadataUpdateHost } from '../metadata/update-host.js';
import type {
  PluginChildSequence, PluginContextLoaderCapability, PluginItemCreationCapability, PluginItemSequence,
  PluginLifecycleItem, PluginLoadedItemContext, PluginSeriesLifecycleCapability, PluginSeriesState,
} from './plugin-context.js';

type Work<T> = T | PromiseLike<T>;
interface Activation {
  controller: AbortController;
  resources: Set<() => unknown>;
  track<T>(operation: PromiseLike<T>): Promise<Awaited<T>>;
}

function native(item: PluginLifecycleItem) {
  if (!isNativeItemEntity(item)) throw new TypeError('An owned native metadata item is required.');
  return item;
}

/** Inner callbacks may be shorter-lived than an activation. Close admission
 * before draining outstanding calls, then release cursors before their owner. */
function lifetime(signal?: AbortSignal) {
  const pending = new Set<Promise<unknown>>();
  const resources = new Set<() => unknown>();
  let closing: Promise<void> | undefined;
  function check() {
    signal?.throwIfAborted();
    if (closing) throw new Error('The metadata operation has ended.');
  }
  async function run<T>(operation: () => Work<T>): Promise<T> {
    check();
    const promise = Promise.resolve().then(() => { signal?.throwIfAborted(); return operation(); });
    pending.add(promise);
    try { return await promise; } finally { pending.delete(promise); }
  }
  const close = () => closing ??= Promise.resolve().then(async () => {
    await Promise.allSettled([...pending]);
    await withCleanup(() => undefined, [...resources].reverse());
    resources.clear();
  });
  return { check, run, resources, close };
}

/** The SQL-backed sequence never lends its session or page release handle to
 * callers. It retains typed entities, including their member links. */
export async function createPluginItemSequence(linkedChildren: CohortLinkStore, signal?: AbortSignal,
  owner?: Set<() => unknown>): Promise<PluginItemSequence> {
  const cohort = await createNativeItemCohort({ linkedChildren });
  const lease = lifetime(signal);
  lease.resources.add(() => cohort.release());
  const close = () => lease.close().finally(() => owner?.delete(close));
  owner?.add(close);
  const sequence: PluginItemSequence = {
    capture(item, ordinal) {
      return lease.run(async () => { await cohort.capture(native(item), { ordinal }); });
    },
    withItemAtOrdinal(ordinal, operation) {
      return lease.run(async () => {
        if (typeof ordinal !== 'bigint' || ordinal <= 0n) throw new TypeError('A positive bigint ordinal is required.');
        const page = await cohort.page({ after: ordinal - 1n, limit: 1 });
        return withCleanup(() => {
          const entry = page.entries[0];
          if (entry?.Ordinal !== ordinal) throw new RangeError('The metadata item ordinal does not exist.');
          signal?.throwIfAborted();
          return operation(entry.item);
        }, [() => page.release()]);
      });
    },
    close,
  };
  return Object.freeze(sequence);
}

function projectSeries(state: Awaited<ReturnType<SeriesMetadataLifecycleHost['load']>>,
  linkedChildren: CohortLinkStore, scope?: Activation): PluginSeriesState {
  const signal = scope?.controller.signal;
  const lease = lifetime(signal);
  lease.resources.add(() => state.close());
  const close = () => lease.close().finally(() => scope?.resources.delete(close));
  scope?.resources.add(close);
  const api: PluginSeriesState = {
    presentationUniqueKey: state.presentationUniqueKey,
    getNewItemId(path, type) { lease.check(); return state.getNewItemId(path, type); },
    createItemSequence() { return lease.run(() => createPluginItemSequence(linkedChildren, signal, lease.resources)); },
    contextFor(item) {
      return lease.run(async () => {
        const context = await state.contextFor(native(item));
        return Object.freeze({
          parent: context.parent,
          resolveSeries(value: PluginLifecycleItem) {
            lease.check();
            const series = context.resolveSeries(native(value));
            return series && { DisplayOrder: series.DisplayOrder };
          },
          resolveSeason(value: PluginLifecycleItem) {
            lease.check();
            const season = context.resolveSeason(native(value));
            return season && { IndexNumber: season.IndexNumber };
          },
        });
      });
    },
    recursive() {
      return lease.run(async () => {
        const children = await state.recursive();
        const sequence: PluginChildSequence = {
          async *pages() {
            lease.check();
            const cursor = children.pages()[Symbol.asyncIterator]();
            let closing: Promise<unknown> | undefined;
            const stop = () => closing ??= Promise.resolve().then(() => cursor.return?.()).finally(() => lease.resources.delete(stop));
            lease.resources.add(stop);
            try {
              while (true) {
                const page = await lease.run(() => cursor.next());
                if (page.done) return;
                lease.check();
                yield page.value;
              }
            } finally { await stop(); }
          },
          withItemAtOrdinal(ordinal, operation) {
            return lease.run(() => children.withItemAtOrdinal(ordinal, item => {
              if (!item) throw new RangeError('The metadata item ordinal does not exist.');
              signal?.throwIfAborted();
              return operation(item);
            }));
          },
        };
        return Object.freeze(sequence);
      });
    },
    close,
  };
  return Object.freeze(api);
}

/** Only this adapter sees the metadata registry, the original storage scope,
 * the item repository and the linked-child store. Each activation gets its
 * own admission and cleanup boundary. */
export function metadataLifecycleAccess(services: unknown, scope?: Activation) {
  const series = failureProperty(services, 'seriesLifecycle') as SeriesMetadataLifecycleHost | undefined;
  const creation = failureProperty(services, 'itemCreation') as ItemCreationService | undefined;
  const loader = failureProperty(services, 'loadContext') as ContextLoaderProperties | undefined;
  const updates = failureProperty(services, 'metadataUpdates') as MetadataUpdateHost | undefined;
  const images = failureProperty(services, 'metadataImages') as MetadataImages | undefined;
  const links = loader?.linkedChildren;
  if (!series || !creation || !loader || !links || !updates || !images) return;
  const signal = scope?.controller.signal;
  function run<T>(task: () => Work<T>): Promise<T> {
    const promise = Promise.resolve().then(() => { signal?.throwIfAborted(); return task(); });
    return scope ? scope.track(promise) : promise;
  }
  function cancellation(caller?: AbortSignal) {
    const current = signal && caller ? AbortSignal.any([signal, caller]) : signal ?? caller;
    current?.throwIfAborted();
    return current;
  }
  const seriesLifecycle: PluginSeriesLifecycleCapability = {
    load(item) {
      return run(async () => {
        const state = await series.load(native(item));
        if (signal?.aborted) {
          await withCleanup(() => signal.throwIfAborted(), [() => state.close()]);
        }
        return projectSeries(state, links, scope);
      });
    },
    remove(item) { return run(async () => { await series.remove(native(item)); }); },
  };
  const itemCreation: PluginItemCreationCapability = {
    withItem(item, operation) {
      return run(() => {
        const owner = creation.retainItem(native(item));
        return withCleanup(() => operation(item), [() => owner.release(), () => links.flushReleases()]);
      });
    },
    createItems(items, parent) {
      return run(async () => { await creation.createItems(items.map(native), native(parent)); });
    },
    getItemById(id) { return run(() => creation.getItemById(id)); },
  };
  const loadContext: PluginContextLoaderCapability = {
    withContext(id, { draft, includeChildren }, operation) {
      return run(() => {
        if (includeChildren !== false || !sameId(id, draft.Id)) throw new TypeError('The metadata draft must match the requested ID.');
        return loader.withContext(id, { draft: native(draft), includeChildren: false }, loaded => {
          const lease = lifetime(signal);
          const item = loaded.item;
          let writing = false;
          async function write<T>(task: () => Work<T>): Promise<T> {
            if (writing) throw new Error('A metadata write is already active.');
            writing = true;
            try {
              return await lease.run(() => {
                if (!sameId(id, item.Id)) throw new TypeError('The loaded metadata identity cannot be changed.');
                return task();
              });
            } finally { writing = false; }
          }
          const api: PluginLoadedItemContext = {
            item,
            save(reason, options) {
              return write(async () => {
                await saveMetadataItem(updates, loaded, { Item: item, People: null }, reason,
                  { signal: cancellation(options?.signal) });
              });
            },
            savePrimaryIfMissing(url, options) {
              return write(async () => {
                const rows = loaded.context.images;
                if (rows.some(image => image.Type === 'Primary')) return false;
                const current = cancellation(options?.signal);
                await images.saveRemote(loaded, rows, { Type: 'Primary', Url: url }, { signal: current });
                publishNativeImageInfos(item, rows);
                await saveMetadataItem(updates, loaded, { Item: item, People: null, Images: rows },
                  ItemUpdateType.ImageUpdate, { signal: current });
                return true;
              });
            },
          };
          return withCleanup(() => { lease.check(); return operation(Object.freeze(api)); }, [lease.close]);
        });
      });
    },
  };
  return Object.freeze({
    seriesLifecycle: Object.freeze(seriesLifecycle),
    itemCreation: Object.freeze(itemCreation),
    loadContext: Object.freeze(loadContext),
  });
}
