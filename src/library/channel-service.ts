import { getNewItemId } from '../core/identity.js';
import { equalsIgnoreCase, nativeGuid } from '../users/native.js';
import { EMPTY_ID, dtoId, libraryError, nonemptyId, sameId } from './records.js';
import { ChannelItemCache } from './channel-item-cache.js';
import { materializeChannelItem } from './channel-items.js';
import { channelCatalogRange } from './postgres-channel-query.js';
import type { MetadataRefreshHost } from '../metadata/refresh-host.js';
import type { PluginHost } from '../plugins/host.js';
import type { ChannelProvider } from '../plugins/live-tv-contract.js';
import type { UserService } from '../users/user-service.js';
import type { ChannelItemLibrary, ChannelMetadata } from './channel-items.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { ChannelCatalogQuery } from './postgres-channel-query.js';
import type { ChannelItemRow, ChannelItemsQuery, ChannelViewer } from './postgres-channel-items-query.js';

type Text = string | null | undefined;
type Work<Result> = Result | PromiseLike<Result>;
type ActiveChannelUser = ChannelViewer | null | undefined;
export type ChannelMetadataHost = ChannelMetadata & Pick<MetadataRefreshHost, 'admitShutdownDrain' | 'refreshLiveItem'>;
type ChannelReference = { Id: string; Name?: Text; ChannelId?: Text };
export type ChannelList<Item extends object = object> = { Items: readonly Item[]; TotalRecordCount: number; StartIndex: number };
type ChannelFeatures = {
  Name?: Text; Id: string; CanSearch: boolean; CanFilter: boolean;
  ContentTypes: readonly (string | number)[]; DefaultSortFields: readonly (string | number)[];
  MaxPageSize: number | null; MediaTypes: readonly (string | number)[]; SupportsSortOrderToggle: boolean;
  SupportsLatestMedia: boolean; SupportsContentDownloading: boolean; AutoRefreshLevels: number | null;
};
type WindowOptions = { offset?: number; limit?: number };
type ChannelPage<Item> = { rows: readonly Item[]; total: number | null; startIndex: number };
export type ChannelSelection = { readonly total: number; readonly startIndex: number;
  page(window?: WindowOptions): Work<ChannelPage<ChannelItemRow>> };
export type ChannelSelectionConsumer<Result> = (selection: ChannelSelection) => Work<Result>;
export type ChannelFolderSelection = { readonly total: number | null; readonly startIndex: number;
  close(primaryError?: unknown): Work<void>;
  page(window?: WindowOptions): Work<ChannelPage<{ Id: string; IsTypedFolder: boolean }> & { endOfSelection: boolean }> };

interface ChannelRefreshOperation { signal: AbortSignal; reportProgress(value: number): unknown }
interface ChannelOperationAccess extends ChannelReadAccess { refresh(operation: ChannelRefreshOperation): Promise<void> }
export interface ChannelReadAccess {
  getChannels(query?: ChannelCatalogQuery): Promise<ChannelList>;
  getChannelsInternal(query?: ChannelCatalogQuery): Promise<ChannelList<NativeItemEntity>>;
  getAllChannelFeatures(): Promise<readonly ChannelFeatures[]>;
  getChannelFeatures(id: Text): Promise<ChannelFeatures>;
  canDelete(item: NativeItemEntity): Promise<boolean>;
  deleteItem(item: NativeItemEntity): Promise<unknown>;
  getChannelItems(query?: ChannelItemsQuery): Promise<ChannelList>;
  withChannelItems<Result>(query: ChannelItemsQuery, consume: ChannelSelectionConsumer<Result>): Promise<Result>;
  getLatestChannelItems(query?: ChannelItemsQuery): Promise<ChannelList>;
  withLatestChannelItems<Result>(query: ChannelItemsQuery, consume: (query: ChannelItemsQuery | null, user: ChannelViewer | null) => Work<Result>): Promise<Result>;
  release(): Promise<void>;
}
export type ChannelMarker = 'IsRecordingsFolder' | 'SupportsLatestItems' | 'SupportsMediaDeletion';
export interface ChannelCatalogOperation {
  providers: readonly ChannelProvider[];
  user: ActiveChannelUser;
  internal: boolean;
  ensureEntity(provider: ChannelProvider): Work<NativeItemEntity>;
  markers(item: NativeItemEntity, key: ChannelMarker): Work<boolean | null>;
  isEnabledFor(item: NativeItemEntity, user: ChannelViewer): Work<boolean>;
}
export type ChannelItemOperation = { user?: ActiveChannelUser; channelAccess?: ChannelReadAccess };

interface ChannelLibrary extends ChannelItemLibrary {
  withChannelEntity<Result>(id: Text, project: (item: NativeItemEntity | null | undefined) => Work<Result>): Work<Result>;
  withChannelItemOperation<Result>(channelAccess: ChannelReadAccess, operation: () => Work<Result>): Promise<Result>;
  readChannelFeatures<Result>(project: (item: NativeItemEntity | null | undefined) => Work<Result>): Work<readonly Result[]>;
  orderChannelProviders(providers: readonly ChannelProvider[]): Work<readonly ChannelProvider[]>;
  ensureChannel(provider: ChannelProvider, id: string, options: { metadata?: ChannelMetadataHost | null }): Work<NativeItemEntity>;
  readChannelCatalog(query: ChannelCatalogQuery, operation: ChannelCatalogOperation & { internal: true }): Work<ChannelList<NativeItemEntity>>;
  readChannelCatalog(query: ChannelCatalogQuery, operation: ChannelCatalogOperation): Work<ChannelList>;
  isChannelParentVisible?(item: NativeItemEntity, user: ChannelViewer): Work<boolean>;
  deleteStaleChannelItems(query: ChannelItemsQuery, ids: readonly string[], options: ChannelItemOperation & { parent: NativeItemEntity; channelId: string }): Work<unknown>;
  queryChannelItems<Result>(query: ChannelItemsQuery, options: ChannelItemOperation & { project: ChannelSelectionConsumer<Result> }): Work<Result>;
  queryChannelItems(query: ChannelItemsQuery, options: ChannelItemOperation & { project: false }): Work<ChannelFolderSelection>;
  queryChannelItems(query: ChannelItemsQuery, options?: ChannelItemOperation & { project?: true }): Work<ChannelList>;
}
interface ChannelServiceOptions {
  plugins: Pick<PluginHost, 'entries'>;
  library: ChannelLibrary;
  users: Pick<UserService, 'getUser'>;
  cachePath?: string | null;
  getMetadata?(): ChannelMetadataHost | null | undefined;
  onError?(error: unknown, message?: string): unknown;
}

const deletionArgument = (message: string) => Object.assign(libraryError(400, message), { code: 'invalid-channel-argument' });
const required = <Value,>(value: Value, name: string): NonNullable<Value> => {
  if (value == null) throw libraryError(400, `Value cannot be null. (Parameter '${name}')`);
  return value;
};

/** Installed external Channel providers are independent of retained Channel
 * rows and of the default Live TV tuner service. */
export class ChannelService {
  #closing = false;
  #closePromise: Promise<void> | undefined;
  #readers = new Set<{ done: Promise<void> }>();
  #itemCache: ChannelItemCache | undefined;
  declare readonly plugins: ChannelServiceOptions['plugins'];
  declare readonly library: ChannelLibrary;
  declare readonly users: ChannelServiceOptions['users'];
  declare readonly getMetadata: NonNullable<ChannelServiceOptions['getMetadata']>;
  declare readonly onError: NonNullable<ChannelServiceOptions['onError']>;
  declare readonly pathOptions: ChannelServiceOptions;

  constructor(options: ChannelServiceOptions) {
    const { plugins, library, users, getMetadata = () => undefined, onError = () => {} } = options;
    if (typeof plugins?.entries !== 'function' || !library || typeof users?.getUser !== 'function') {
      throw new TypeError('Channel providers require the plugin inventory, library and users.');
    }
    Object.assign(this, { plugins, library, users, getMetadata, onError, pathOptions: options });
  }
  get cachePath() { return this.pathOptions.cachePath; }

  admitOperation(): ChannelReadAccess { return this.#admit(); }
  #admit() {
    if (this.#closing) throw libraryError(503, 'Channel providers are closing.');
    const metadata = this.getMetadata(), metadataAccess = metadata?.admitShutdownDrain();
    const done = Promise.withResolvers<void>(), pending = new Set<Promise<unknown>>();
    let active = true, closing: Promise<void> | undefined;
    const reader = { done: done.promise }; this.#readers.add(reader);
    const track = <Result,>(task: Promise<Result>): Promise<Result> => {
      pending.add(task); void task.finally(() => pending.delete(task)).catch(() => {}); return task;
    };
    const call = <Result,>(operation: () => Work<Result>): Promise<Result> => {
      if (!active) return Promise.reject(libraryError(503, 'The channel read scope is released.'));
      return track(Promise.resolve().then(() => metadataAccess ? metadataAccess.run(operation) : operation()));
    };
    const itemCall = <Result,>(work: () => Work<Result>): Promise<Result> => {
      if (!active) return Promise.reject(libraryError(503, 'The channel read scope is released.'));
      // Library admission is synchronous, before any provider/cache await.
      // Release waits this entire frame even if it is still acquiring SQL.
      try { return track(this.library.withChannelItemOperation(access, () => metadataAccess ? metadataAccess.run(work) : work())); }
      catch (error) { return Promise.reject(error); }
    };
    const access: ChannelOperationAccess = Object.freeze<ChannelOperationAccess>({
      refresh: operation => call(() => this.#refresh(operation, metadata)),
      getChannels: query => call(() => this.#getChannels(query, metadata)),
      getChannelsInternal: query => call(() => this.#getChannelsInternal(query, metadata)),
      getAllChannelFeatures: () => call(() => this.library.readChannelFeatures(channel => this.#features(channel))),
      getChannelFeatures: id => call(() => this.#getChannelFeatures(id)),
      canDelete: item => call(() => this.#canDelete(item)),
      deleteItem: item => call(() => this.#deleteItem(item)),
      getChannelItems: query => itemCall(() => this.#getChannelItems(query, metadata, access)),
      withChannelItems: (query, consume) => {
        if (typeof consume !== 'function') return Promise.reject(new TypeError('Channel items require a selection consumer.'));
        return itemCall(() => this.#getChannelItems(query, metadata, access, consume));
      },
      getLatestChannelItems: query => itemCall(() => this.#getLatestChannelItems(query, metadata, access)),
      withLatestChannelItems: (query, consume) => itemCall(async () => {
        const prepared = await this.#prepareLatestChannelItems(query, metadata, access);
        return consume(prepared?.query ?? null, prepared?.user ?? null);
      }),
      release: () => closing ??= (async () => {
        active = false;
        try { while (pending.size) await Promise.allSettled([...pending]); }
        finally { try { metadataAccess?.release(); } finally { this.#readers.delete(reader); done.resolve(); } }
      })(),
    });
    return access;
  }

  async #read<Result>(operation: (reader: ChannelReadAccess) => Work<Result>): Promise<Result> {
    const reader = this.admitOperation();
    try { return await operation(reader); }
    finally { await reader.release(); }
  }
  getChannels(query: ChannelCatalogQuery = {}) { return this.#read(reader => reader.getChannels(query)); }
  getChannelsInternal(query: ChannelCatalogQuery = {}) { return this.#read(reader => reader.getChannelsInternal(query)); }
  getAllChannelFeatures() { return this.#read(reader => reader.getAllChannelFeatures()); }
  getChannelFeatures(id: Text) { return this.#read(reader => reader.getChannelFeatures(id)); }
  canDelete(item: NativeItemEntity) { return this.#read(reader => reader.canDelete(item)); }
  deleteItem(item: NativeItemEntity) { return this.#read(reader => reader.deleteItem(item)); }
  getChannelItems(query: ChannelItemsQuery = {}) { return this.#read(reader => reader.getChannelItems(query)); }
  withChannelItems<Result>(query: ChannelItemsQuery, consume: ChannelSelectionConsumer<Result>) { return this.#read(reader => reader.withChannelItems(query, consume)); }
  getLatestChannelItems(query: ChannelItemsQuery = {}) { return this.#read(reader => reader.getLatestChannelItems(query)); }

  #providers() { return this.plugins.entries('channel'); }
  hasProviders() { return this.#providers().length > 0; }
  async refreshChannels(operation: ChannelRefreshOperation) {
    const access = this.#admit();
    try { await access.refresh(operation); }
    finally { await access.release(); }
  }
  async #refresh({ signal, reportProgress }: ChannelRefreshOperation, metadata?: ChannelMetadataHost | null) {
    signal.throwIfAborted();
    const providers = this.#providers();
    if (providers.length) {
      const ordered = await this.library.orderChannelProviders(providers);
      for (const [index, provider] of ordered.entries()) {
        signal.throwIfAborted();
        try { await this.library.ensureChannel(provider, this.#identity(provider), { metadata }); }
        catch (error) {
          signal.throwIfAborted();
          this.onError(error, 'Error getting information for channel ' + provider.name);
        }
        reportProgress(100 * (index + 1) / ordered.length);
      }
    }
    // Missing Node providers may belong to a library awaiting a native handoff.
    // An absent provider alone does not establish that its persisted items were uninstalled.
    signal.throwIfAborted();
    reportProgress(100);
  }
  #identity(provider: Pick<ChannelProvider, 'name'>) {
    return getNewItemId('Channel ' + provider.name, 'MediaBrowser.Controller.Channels.Channel', {
      programDataPath: this.library.options.programDataPath,
      enableCaseSensitiveItemIds: this.library.options.configuration.EnableCaseSensitiveItemIds,
    });
  }
  async #provider(input: ChannelReference | null | undefined, providers?: readonly ChannelProvider[]) {
    const channel = required(input, 'channel');
    providers ??= await this.library.orderChannelProviders(this.#providers());
    const provider = providers.find(value => sameId(this.#identity(value), channel.ChannelId) || equalsIgnoreCase(value.name, channel.Name));
    if (!provider) throw libraryError(404, 'No channel provider found for channel ' + (channel.Name ?? ''));
    return provider;
  }
  enableMediaSourceDisplay(_item: unknown, channel: ChannelReference | null | undefined) {
    // Unlike GetChannelProvider, this native predicate retains registration
    // order, uses the referent's own Id, and has no name fallback.
    const providers = this.#providers();
    if (providers.length && !channel) throw libraryError(500, 'Object reference not set to an instance of an object.');
    const provider = providers.find(value => sameId(this.#identity(value), channel!.Id));
    return provider?.disableMediaSourceDisplay !== true;
  }
  #canDelete(item: NativeItemEntity) {
    return this.library.withChannelEntity(item.ChannelId, reference => {
      const providers = this.#providers();
      if (providers.length && !reference) throw libraryError(500, 'Object reference not set to an instance of an object.');
      const provider = providers.find(value => sameId(this.#identity(value), reference!.Id));
      return typeof provider?.canDelete === 'function' ? provider.canDelete(item) : false;
    });
  }
  #deleteItem(item: NativeItemEntity) {
    const channelId = nativeGuid(item.ChannelId);
    if (!nonemptyId(channelId)) throw deletionArgument("Guid can't be empty (Parameter 'id')");
    return this.library.withChannelEntity(channelId, reference => {
      if (!reference) throw deletionArgument('ChannelId');
      const provider = this.#providers().find(value => sameId(this.#identity(value), reference.Id));
      if (typeof provider?.deleteItem !== 'function') throw deletionArgument('channel');
      // LibraryManager passes CancellationToken.None. Public request abort is
      // not forwarded; the admitted operation drains before plugin shutdown.
      return provider.deleteItem(item.ExternalId);
    });
  }
  /** MetadataRefreshHost already owns this operation and drains before the
   * inventory's library/plugin dependencies close. Do not admit a second
   * public reader during an existing refresh's shutdown drain. */
  getMetadataProvider(item: ChannelReference) { return this.#provider(item); }
  async #features(channel: NativeItemEntity | null | undefined): Promise<ChannelFeatures> {
    const provider = await this.#provider(channel), features = await provider.getChannelFeatures();
    const list = <Value,>(value: readonly Value[] | null | undefined): readonly Value[] => {
      if (value === null) throw libraryError(500, 'Object reference not set to an instance of an object.');
      return value ?? [];
    };
    return { Name: channel!.Name, Id: dtoId(channel!.Id), CanSearch: false,
      CanFilter: features.MaxPageSize == null,
      ContentTypes: [...list(features.ContentTypes)],
      DefaultSortFields: [...list(features.DefaultSortFields)],
      MaxPageSize: features.MaxPageSize ?? null,
      MediaTypes: [...list(features.MediaTypes)],
      SupportsSortOrderToggle: features.SupportsSortOrderToggle ?? false,
      SupportsLatestMedia: typeof provider.getLatestMedia === 'function',
      SupportsContentDownloading: features.SupportsContentDownloading ?? false,
      AutoRefreshLevels: features.AutoRefreshLevels ?? null };
  }
  #getChannelFeatures(id: Text) {
    required(id, 'id');
    return this.library.withChannelEntity(id, item => this.#features(item?.Type === 'Channel' ? item : null));
  }
  async #user(query: Pick<ChannelCatalogQuery, 'User' | 'UserId'>): Promise<ActiveChannelUser> {
    return Object.hasOwn(query, 'User') ? query.User : nonemptyId(query.UserId ?? EMPTY_ID) ? this.users.getUser(query.UserId) : null;
  }
  async #getChannels(query: ChannelCatalogQuery = {}, metadata?: ChannelMetadataHost | null) {
    const user = await this.#user(query);
    return this.#catalog(query, user, metadata, false);
  }
  async #getChannelsInternal(query: ChannelCatalogQuery = {}, metadata?: ChannelMetadataHost | null) {
    return this.#catalog(query, await this.#user(query), metadata, true);
  }
  #catalog(query: ChannelCatalogQuery, user: ActiveChannelUser, metadata: ChannelMetadataHost | null | undefined, internal: true): Promise<ChannelList<NativeItemEntity>>;
  #catalog(query: ChannelCatalogQuery, user: ActiveChannelUser, metadata: ChannelMetadataHost | null | undefined, internal: false): Promise<ChannelList>;
  async #catalog(query: ChannelCatalogQuery, user: ActiveChannelUser, metadata: ChannelMetadataHost | null | undefined, internal: boolean): Promise<ChannelList> {
    const installed = this.#providers();
    // No installed provider can yield an entity. Native list filters never
    // evaluate a user/root predicate for this empty source, while GetRange
    // still validates its public paging boundary.
    if (!installed.length) {
      const { startIndex } = channelCatalogRange(query, 0);
      return { Items: [], TotalRecordCount: 0, StartIndex: startIndex };
    }
    const providers = await this.library.orderChannelProviders(installed);
    const operation: ChannelCatalogOperation = { providers, user, internal,
      ensureEntity: provider => {
        const id = this.#identity(provider);
        // GetAllChannelEntitiesAsync keeps an existing typed Channel intact;
        // only a missing/wrongly typed root enters GetChannel(provider).
        return this.library.withChannelEntity(id, item => item?.Type === 'Channel'
          ? item : this.library.ensureChannel(provider, id, { metadata }));
      },
      markers: async (item, key) => {
        try {
          const provider = await this.#provider(item, providers);
          if (key === 'IsRecordingsFolder') return provider.attributes?.some(value => equalsIgnoreCase(value, 'Recordings')) ?? false;
          if (key === 'SupportsLatestItems') return typeof provider.getLatestMedia === 'function';
          return typeof provider.deleteItem === 'function';
        } catch { return null; }
      },
      isEnabledFor: async (item, current) => {
        try { return await (await this.#provider(item, providers)).isEnabledFor(dtoId(current.Id)); }
        catch { return false; }
      } };
    return internal ? this.library.readChannelCatalog(query, { ...operation, internal: true }) : this.library.readChannelCatalog(query, operation);
  }
  #cache() {
    const service = this;
    return this.#itemCache ??= new ChannelItemCache({ get cachePath() { return service.cachePath!; }, fileSystem: this.library.options.fileSystem!,
      getChannelId: provider => this.#identity(provider), onError: this.onError });
  }
  #getChannelItems<Result>(query: ChannelItemsQuery | undefined, metadata: ChannelMetadataHost | null | undefined, channelAccess: ChannelReadAccess,
    consume: ChannelSelectionConsumer<Result>): Promise<Result>;
  #getChannelItems(query: ChannelItemsQuery | undefined, metadata: ChannelMetadataHost | null | undefined, channelAccess: ChannelReadAccess): Promise<ChannelList>;
  async #getChannelItems<Result>(query: ChannelItemsQuery = {}, metadata: ChannelMetadataHost | null | undefined, channelAccess: ChannelReadAccess,
    consume?: ChannelSelectionConsumer<Result>): Promise<Result | ChannelList> {
    const input = { ...query, ChannelIds: [...(query.ChannelIds ?? [])] }, user = await this.#user(query);
    return consume ? this.#items(input, user, metadata, channelAccess, { project: consume }) : this.#items(input, user, metadata, channelAccess);
  }
  #isChannelAllowedForUser(channel: Pick<NativeItemEntity, 'Id'>, user: ActiveChannelUser) {
    if (!user?.Policy) return true;
    const policy = user.Policy;
    const blocked = policy.BlockedChannels ?? [];
    if (blocked.length) return !blocked.some(id => sameId(id, channel.Id));
    return policy.EnableAllChannels === true || (policy.EnabledChannels ?? []).some(id => sameId(id, channel.Id));
  }
  #items<Result>(query: ChannelItemsQuery & { ChannelIds: readonly string[] }, user: ActiveChannelUser,
    metadata: ChannelMetadataHost | null | undefined, channelAccess: ChannelReadAccess, options: { project: ChannelSelectionConsumer<Result> }): Promise<Result>;
  #items(query: ChannelItemsQuery & { ChannelIds: readonly string[] }, user: ActiveChannelUser,
    metadata: ChannelMetadataHost | null | undefined, channelAccess: ChannelReadAccess, options: { project: false }): Promise<ChannelFolderSelection>;
  #items(query: ChannelItemsQuery & { ChannelIds: readonly string[] }, user: ActiveChannelUser,
    metadata: ChannelMetadataHost | null | undefined, channelAccess: ChannelReadAccess): Promise<ChannelList>;
  async #items<Result>(query: ChannelItemsQuery & { ChannelIds: readonly string[] }, user: ActiveChannelUser,
    metadata: ChannelMetadataHost | null | undefined, channelAccess: ChannelReadAccess,
    { project = true }: { project?: boolean | ChannelSelectionConsumer<Result> } = {}): Promise<Result | ChannelList | ChannelFolderSelection> {
    return this.library.withChannelEntity(query.ChannelIds[0], async channel => {
      const provider = await this.#provider(channel?.Type === 'Channel' ? channel : null);
      if (user) {
        if (!this.#isChannelAllowedForUser(channel!, user)) {
          throw libraryError(403, 'User is not permitted to access this channel.');
        }
        if (typeof provider.isEnabledFor === 'function') {
          let enabled = false;
          try { enabled = Boolean(await provider.isEnabledFor(dtoId(user.Id))); } catch { enabled = false; }
          if (!enabled) throw libraryError(403, 'User is not permitted to access this channel.');
        }
      }
      const owner = channel!;
      const consume = async (parent: NativeItemEntity | null | undefined) => {
        if (parent == null) throw libraryError(500, 'Object reference not set to an instance of an object.');
        if (!sameId(parent.Id, owner.Id) && (!sameId(parent.ChannelId, owner.Id)
          || parent.SourceType != null && parent.SourceType !== 'Channel')) {
          throw libraryError(404, 'Channel folder not found.');
        }
        if (user && !sameId(parent.Id, owner.Id) && typeof this.library.isChannelParentVisible === 'function') {
          if (!await this.library.isChannelParentVisible(parent, user)) {
            throw libraryError(403, 'User is not permitted to access this channel folder.');
          }
        }
        const externalFolderId = parent.Type === 'Channel' ? null : parent.ExternalId;
        const result = await this.#cache().get(provider, user, externalFolderId);
        if (!nonemptyId(query.ParentId)) query.ParentId = owner.Id;
        // Keep the channel ownership boundary on both stale cleanup and item
        // queries so non-channel library records can never enter the selection.
        query.ChannelIds = [owner.Id]; query.GroupByPresentationUniqueKey = false;
        if (result !== null) {
          try {
            if (result.Items == null) throw libraryError(500, 'Object reference not set to an instance of an object.');
            const ids = [];
            for (const info of result.Items) ids.push((await materializeChannelItem(info, { provider, channel: owner, parent,
              library: this.library, metadata, onError: this.onError })).Id);
            const staleQuery: ChannelItemsQuery = {
              ParentId: query.ParentId,
              ChannelIds: [owner.Id],
              GroupByPresentationUniqueKey: false,
            };
            await this.library.deleteStaleChannelItems(staleQuery, ids, { user, parent, channelId: owner.Id, channelAccess });
          } catch (error) {
            try { await this.#cache().invalidate(provider, user, externalFolderId); }
            catch (cleanupError) { try { void Promise.resolve(this.onError(cleanupError, 'Error invalidating channel cache file')).catch(() => {}); } catch { /* Best effort. */ } }
            throw error;
          }
        }
        if (project === false) return this.library.queryChannelItems(query, { user, channelAccess, project });
        if (typeof project === 'function') return this.library.queryChannelItems(query, { user, channelAccess, project });
        return this.library.queryChannelItems(query, { user, channelAccess, project: true });
      };
      return nonemptyId(query.ParentId) ? this.library.withChannelEntity(query.ParentId, consume) : consume(channel);
    });
  }
  async #getLatestChannelItems(input: ChannelItemsQuery = {}, metadata: ChannelMetadataHost | null | undefined, channelAccess: ChannelReadAccess) {
    const prepared = await this.#prepareLatestChannelItems(input, metadata, channelAccess);
    if (!prepared) return { Items: [], TotalRecordCount: 0, StartIndex: input.StartIndex ?? 0 };
    return this.library.queryChannelItems(prepared.query, { user: prepared.user, channelAccess });
  }
  async #prepareLatestChannelItems(input: ChannelItemsQuery = {}, metadata: ChannelMetadataHost | null | undefined, channelAccess: ChannelReadAccess) {
    const query: ChannelItemsQuery & { ChannelIds: string[] } = { ...input, ChannelIds: [...(input.ChannelIds ?? [])] };
    const user = await this.#user(query);
    let providers = (await this.library.orderChannelProviders(this.#providers())).filter(provider => typeof provider.getLatestMedia === 'function');
    if (query.ChannelIds.length) providers = providers.filter(provider => query.ChannelIds.some(id => sameId(id, this.#identity(provider))));
    if (user) {
      const allowed: ChannelProvider[] = [];
      for (const provider of providers) {
        const channelId = this.#identity(provider);
        if (!this.#isChannelAllowedForUser({ Id: channelId }, user)) continue;
        if (typeof provider.isEnabledFor === 'function') {
          let enabled = false;
          try { enabled = Boolean(await provider.isEnabledFor(dtoId(user.Id))); } catch { enabled = false; }
          if (!enabled) continue;
        }
        allowed.push(provider);
      }
      providers = allowed;
    }
    if (!providers.length) return null;
    if (user) query.ChannelIds = providers.map(provider => this.#identity(provider));
    for (const provider of providers) {
      const channel = await this.library.ensureChannel(provider, this.#identity(provider), { metadata });
      const selected = await this.#items({ ParentId: channel.Id, ChannelIds: [channel.Id], EnableTotalRecordCount: false }, null, metadata, channelAccess, { project: false });
      let failure: unknown;
      try {
        // The root selection is immutable before refreshing any folder. A
        // folder refresh cannot alter the next page's identities or offsets.
        for (let offset = 0;; offset += 128) {
          const page = await selected.page({ offset, limit: 128 });
          if (page.endOfSelection) break;
          for (const folder of page.rows) if (folder.IsTypedFolder) {
            const child = await this.#items({ ParentId: folder.Id, ChannelIds: [channel.Id], EnableTotalRecordCount: false }, null,
              metadata, channelAccess, { project: false });
            await child.close();
          }
        }
      } catch (error) { failure = error; throw error; }
      finally { await selected.close(failure); }
    }
    query.IsFolder = false;
    query.OrderBy = providers.length === 1 && providers[0].type.split('.').at(-1)!.includes('Trailer')
      ? [['PremiereDate', 'Descending'], ['ProductionYear', 'Descending'], ['DateCreated', 'Descending']]
      : [['DateCreated', 'Descending']];
    return { query, user };
  }
  close() {
    this.#closing = true;
    return this.#closePromise ??= (async () => {
      while (this.#readers.size) await Promise.all([...this.#readers].map(reader => reader.done));
      await this.#itemCache?.close();
    })();
  }
}
