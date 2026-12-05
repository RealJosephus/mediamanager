import { ItemUpdateType, saveMetadata } from './save-manager.js';
import { failureProperty } from '../core/operation-failure.js';
import type { UserDataSavedEvent } from '../sessions/user-data-contracts.js';
import type { MetadataLogger } from './contracts.js';
import type { MetadataExtension } from './registry.js';
import type { MetadataSaveLoaded, MetadataSaveOptions, MetadataSaver } from './save-manager.js';

type Awaitable<Value> = Value | PromiseLike<Value>;
type ItemReference = string | { Id: string };
type SaverSelection = readonly string[] | null;
type SaveReason = string | number;
type SaveCallback = (item: ItemReference, updateType: SaveReason, names?: SaverSelection) => unknown;
interface SaveHostExtension extends MetadataExtension<MetadataSaver> {
  shouldHandleUserDataSaved?(event: UserDataSavedEvent): unknown;
  onUserDataSaved?(event: Omit<UserDataSavedEvent, 'Item'> & { Item: MetadataSaveLoaded['item'] }, save: SaveCallback): unknown;
}
interface MetadataSaveHostOptions extends Pick<MetadataSaveOptions, 'monitor' | 'now'> {
  registry: { plugins(): readonly SaveHostExtension[] };
  loadContext(item: ItemReference): Awaitable<MetadataSaveLoaded | null | undefined>;
  store?: unknown;
  logger?: MetadataLogger;
}
interface UserDataEventSource {
  on(event: 'UserDataSaved', listener: (event: UserDataSavedEvent) => void): unknown;
  off(event: 'UserDataSaved', listener: (event: UserDataSavedEvent) => void): unknown;
}
const updateTypes: Readonly<Record<string, number | undefined>> = ItemUpdateType;

export class MetadataSaveHost {
  #source: UserDataEventSource | undefined;
  #pending = new Set<Promise<unknown>>();
  #eventTail: Promise<unknown> = Promise.resolve();
  #disposed = false;
  declare readonly registry: MetadataSaveHostOptions['registry'];
  declare readonly loadContext: MetadataSaveHostOptions['loadContext'];
  declare readonly store: MetadataSaveHostOptions['store'];
  declare readonly logger: MetadataLogger;
  declare monitor: MetadataSaveHostOptions['monitor'];
  declare readonly now: MetadataSaveHostOptions['now'];
  declare readonly onUserDataSaved: (event: UserDataSavedEvent) => void;

  constructor({ registry, loadContext, store, logger = { error() {} }, monitor, now }: MetadataSaveHostOptions) {
    if (!registry || typeof loadContext !== 'function') throw new TypeError('MetadataSaveHost requires a registry and authoritative context loader.');
    Object.assign(this, { registry, loadContext, store, logger, monitor, now });
    this.onUserDataSaved = (event) => {
      if (this.#disposed) return;
      const operation = this.#eventTail.then(() => this.#disposed ? undefined : this.#dispatch(event)).catch((error) => {
        try { void Promise.resolve(logger.error(error, 'Error dispatching metadata user data event')).catch(() => {}); }
        catch { /* Observer logging cannot break subsequent queued events. */ }
      });
      this.#eventTail = operation;
      this.#pending.add(operation);
      void operation.then(() => this.#pending.delete(operation), () => this.#pending.delete(operation));
    };
  }

  async #withLoaded<Result>(item: ItemReference, operation: (loaded: MetadataSaveLoaded) => Awaitable<Result>) {
    const loaded = await this.loadContext(item);
    let failed = false, primary: unknown;
    try {
      if (!loaded?.item || !loaded.context || !loaded.libraryOptions || typeof loaded.exists !== 'function') {
        throw new TypeError('The metadata context loader must return item, context, libraryOptions, and exists.');
      }
      return await operation(loaded);
    } catch (error) { failed = true; primary = error; throw error; }
    finally {
      try { await loaded?.dispose?.(); }
      catch (cleanup) {
        if (!failed) throw cleanup;
        const message = failureProperty(primary, 'message') ?? 'Metadata saving and context cleanup failed.';
        throw Object.assign(new AggregateError([primary, cleanup], String(message), { cause: primary }),
          Object.fromEntries(['code', 'status', 'statusCode'].filter(key => failureProperty(primary, key) !== undefined)
            .map(key => [key, failureProperty(primary, key)])));
      }
    }
  }

  async #saveLoaded(loaded: MetadataSaveLoaded, updateType: SaveReason, saverNames?: SaverSelection) {
    const value = typeof updateType === 'string' ? updateTypes[updateType] : updateType;
    if (value === undefined || !Number.isInteger(value)) throw new TypeError('A native metadata update reason is required.');
    const providers = this.registry.plugins().filter((plugin) => plugin.enabled !== false).flatMap((plugin) => plugin.providers)
      .filter((provider) => provider.kind === 'saver'
        && (provider.itemTypes.includes('*') || typeof loaded.item.Type === 'string' && provider.itemTypes.includes(loaded.item.Type))
        && provider.supports?.(loaded.item) !== false
        && (saverNames == null || saverNames.some((name) => name.toLowerCase() === provider.name.toLowerCase())));
    return saveMetadata(loaded.item, value, providers, { ...loaded, logger: this.logger, monitor: this.monitor, now: this.now });
  }

  save(item: ItemReference, updateType: SaveReason, saverNames?: SaverSelection) {
    if (this.#disposed) return Promise.reject(Object.assign(new Error('MetadataSaveHost is disposed.'), { status: 503 }));
    const operation = Promise.resolve().then(() => this.#withLoaded(item, loaded => this.#saveLoaded(loaded, updateType, saverNames)));
    this.#pending.add(operation);
    void operation.then(() => this.#pending.delete(operation), () => this.#pending.delete(operation));
    return operation;
  }

  async #dispatch(event: UserDataSavedEvent) {
    const plugins = this.registry.plugins().filter((plugin): plugin is SaveHostExtension & { onUserDataSaved: NonNullable<SaveHostExtension['onUserDataSaved']> } =>
      plugin.enabled !== false && typeof plugin.onUserDataSaved === 'function'
      && (!plugin.shouldHandleUserDataSaved || Boolean(plugin.shouldHandleUserDataSaved(event))));
    if (!plugins.length) return;
    return this.#withLoaded(event.Item, async loaded => {
      for (const plugin of plugins) await plugin.onUserDataSaved({ ...event, Item: loaded.item },
        (_item, updateType, names) => this.#saveLoaded(loaded, updateType, names));
    });
  }

  start(userDataManager: UserDataEventSource) {
    if (this.#source === userDataManager) return;
    if (this.#source) throw new Error('The metadata saver host is already subscribed to another source.');
    if (typeof userDataManager?.on !== 'function' || typeof userDataManager?.off !== 'function') throw new TypeError('A user data event source is required.');
    this.#source = userDataManager;
    userDataManager.on('UserDataSaved', this.onUserDataSaved);
  }

  stop() {
    this.#source?.off('UserDataSaved', this.onUserDataSaved);
    this.#source = undefined;
  }

  async drain() {
    while (this.#pending.size) await Promise.allSettled([...this.#pending]);
  }

  async dispose() { this.#disposed = true; this.stop(); await this.drain(); }
}
