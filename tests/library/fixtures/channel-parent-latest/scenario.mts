import { fixtureValue, requireFixture } from '../../../helpers/required-fixture.ts';

import { testDouble } from '../../../helpers/test-double.ts';
import type { WritableTestDouble } from '../../../helpers/test-double.ts';
import type { PostgresDatabase } from '../../../../src/database/postgres.js';
import type { BinaryLike } from 'node:crypto';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestRow } from '../../../database/postgres-fixture.ts';
import { testFileSystem } from '../../../storage/plugin-files.ts';
import { DomainStore } from '../../../../src/database/domain-store.js';
import { tableDefinition } from '../../../../src/database/model.js';
import { LibraryService } from '../../../../src/library/library-service.js';
import { ItemCreationService } from '../../../../src/library/item-creation-service.js';
import { ItemDeletionService } from '../../../../src/library/item-deletion-service.js';
import { ExternalDataManager } from '../../../../src/library/external-data.js';
import { LinkedChildReferenceService } from '../../../../src/library/linked-child-reference-service.js';
import { PostgresLinkedChildrenStore } from '../../../../src/library/postgres-linked-children.js';
import { createMetadataContextLoader } from '../../../../src/library/metadata-context.js';
import { MetadataRefreshHost } from '../../../../src/metadata/refresh-host.js';
import { MetadataRegistry } from '../../../../src/metadata/registry.js';
import { ChannelService } from '../../../../src/library/channel-service.js';
import { PluginHost } from '../../../../src/plugins/host.js';
import { nativeGuid } from '../../../../src/users/native.js';
import { idKey } from '../../../../src/library/records.js';
import { stringifyNativeJson, parseLosslessJson } from '../../../../src/core/json.js';
import { fields, userId, type ChannelLatestQuery, type ChannelLatestStep } from './input.mts';
import { createTestApplication, fixtureAuthentication } from '../../../helpers/application.ts';
import { AuthenticationService } from '../../../../src/users/authentication-service.js';
import { defaultUserData, hydrateItem, saveUserData, userDataKeys } from '../../../../src/sessions/user-data.js';

export const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
export const errorRecord = (error: { nativeException: unknown; name: unknown; status: unknown; statusCode: unknown; message: unknown; stack: unknown }) => ({ type: error.nativeException ?? error.name, status: error.status ?? error.statusCode ?? 500, Message: error.message, StackTrace: error.stack });
export async function observe<Result>(operation: () => Result) { try { return { value: await operation() }; } catch (error) { return { failure: errorRecord((error as { nativeException: unknown; name: unknown; status: unknown; statusCode: unknown; message: unknown; stack: unknown; })) }; } }
export const comparable = (value: { failure?: { status: number; Message: unknown } | ReturnType<typeof errorRecord> }) => value?.failure ? { failure: { status: value.failure.status,
  ...(value.failure.status === 400 ? { Message: value.failure.Message } : {}) } } : value;
const projectDto = (item: unknown) => parseLosslessJson(stringifyNativeJson(item)!);
const jsonValue = (value: unknown) => parseLosslessJson(JSON.stringify(value, (_key, entry) => typeof entry === 'bigint' ? JSON.rawJSON(String(entry)) : entry));
const projectItem = (item: import('../../../../src/library/native-item-entity-contracts.js').NativeItemEntity) => jsonValue({ Id: idKey(item.Id), Name: item.Name, Path: item.Path, ExternalId: item.ExternalId ?? null,
  RunTimeTicks: item.RunTimeTicks, Genres: item.Genres, Tags: item.Tags, Overview: item.Overview,
  channelId: idKey(item.ChannelId), parentId: idKey(item.ParentId), type: item.NativeType,
  PresentationUniqueKey: item.PresentationUniqueKey,
  artists: item.Artists ?? null, albumArtists: item.AlbumArtists ?? null });

const packageCode = `
export async function activate(context) {
  for(const spec of context.options.providers) {
    const offsets=new Map();
    const extension={type:spec.type,name:spec.name,dataVersion:spec.dataVersion,description:'Controlled original catalog',supportsMediaProbe:spec.probe===true,
      getChannelFeatures:()=>({}),isEnabledFor:()=>true,getChannelImage:()=>null,getSupportedChannelImages:()=>[],
      getCacheKey(userId){context.options.record({kind:'key',name:spec.name,userId});return spec.cacheKey;},
      async getChannelItems(query,options){
        context.options.record({kind:'items',name:spec.name,...query,canBeCanceled:false});await context.options.fetching?.(spec,query,options);
        const key=query.FolderId??'root',values=spec.responses[key],index=offsets.get(key)??0;offsets.set(key,index+1);
        return structuredClone(values[Math.min(index,values.length-1)]);
      }};
    if(spec.latest)extension.getLatestMedia=()=>{throw new Error('The marker callback must never execute.');};
    await context.register('channel',extension);
  }
}
`;

export interface NativeChannelCase {
  name: string;
  root: string;
  beforeRows: Array<Record<string, unknown>>;
  beforeAncestors: Array<Record<string, unknown>>;
  identities: Array<{ name: string; id: string }>;
  steps: Array<{ action: { value?: unknown; failure?: { status: number; Message: unknown } }; [key: string]: unknown }>;
}

export async function openScenario(sample: { providers: unknown }, expected: NativeChannelCase, root: string, { fetching }: { fetching?: unknown } = {}) {
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, store: DomainStore<PostgresDatabase>, links: InstanceType<typeof PostgresLinkedChildrenStore>, library: InstanceType<typeof LibraryService>, items: ItemCreationService, metadata: MetadataRefreshHost<ReturnType<typeof createMetadataContextLoader>>, channels: ChannelService, plugins: Awaited<ReturnType<typeof PluginHost.open>>, application: Awaited<ReturnType<typeof createTestApplication>>, closing;
  const calls: unknown[] = [], queue: Array<{ id: string; priority: unknown }> = [], diagnostics: unknown[] = [], contexts = new Set<import('../../../../src/library/metadata-context.js').LibraryMetadataContext>(), events: Array<{ name: string; id: string }> = [];
  const requestErrors: ReturnType<typeof errorRecord>[] = [];
  const logger = { error: (error: unknown) => diagnostics.push(error) };
  const close = () => closing ??= (async () => {
    const errors: unknown[] = [], attempt = async (work: () => unknown) => { try { await work(); } catch (error) { errors.push(error); } };
    application?.beginClose(); await attempt(() => application?.drainRequests());
    if (application?.server.listening) await attempt(() => new Promise<void>((resolve, reject) => application.server.close((error) => error ? reject(error) : resolve())));
    const channelClosing = channels?.close(); metadata?.cancel(); await attempt(() => channelClosing);
    for (const operation of [() => metadata?.close(), () => items?.close(), () => library?.close(), () => plugins?.close(),
      () => links?.flushReleases(), () => links?.close(), () => store?.close(), () => dropPostgresTestDatabase(database)]) await attempt(operation);
    if (errors.length) throw new AggregateError(errors, 'Channel Items owners failed to close.');
  })();
  try {
    await mkdir(root, { recursive: true }); database = await createPostgresTestDatabase(null, 'channel_items'); store = new DomainStore<PostgresDatabase>(database);
    links = new PostgresLinkedChildrenStore({ database }); await links.initialize();
    const metadataPath = path.join(root, 'metadata'), cachePath = path.join(root, 'cache');
    const configuration = { CacheSize: 128, EnableCaseSensitiveItemIds: true, MetadataCountryCode: 'US' };
    library = new LibraryService({ store, linkedChildren: links, fileSystem: testFileSystem, programDataPath: root, metadataPath,
      configuration, serverId: 'channel-items', onError: logger.error,
      userRoot: { Id: 'ce100000000000000000000000000099', Type: 'MediaBrowser.Controller.Entities.UserRootFolder', Name: 'User root', IsFolder: true, IsRoot: true, Path: null } });
    const original = createMetadataContextLoader({ store, library, linkedChildren: links, fileSystem: testFileSystem,
      vfs: testFileSystem.vfs, identityMap: testFileSystem.identityMap, configuration, spoolRoot: path.join(root, 'spool'), logger });
    const loadContext = Object.assign(async (...args: Parameters<typeof original>) => {
      const loaded = await original(...args), dispose = loaded.dispose.bind(loaded); contexts.add(loaded);
      loaded.reversePath = <Value,>(value: Value) => value; loaded.reloadMetadataContext = loadContext;
      loaded.dispose = async () => { try { await dispose(); } finally { contexts.delete(loaded); } }; return loaded;
    }, original);
    loadContext.withContext = async (id, options, work) => { const loaded = await loadContext(id, options); try { return await work(loaded); } finally { await loaded.dispose(); } };
    items = library.itemCreation = new ItemCreationService({ store, library, loadContext, linkedChildren: links });
    metadata = new MetadataRefreshHost({ store, linkedChildren: links, loadContext, registry: new MetadataRegistry(), logger, vfs: testFileSystem.vfs });
    // The native provider manager is controlled at exactly these two metadata
    // execution boundaries. Creation/repository update/SQL/source cache stay real.
    metadata.refreshLiveItem = async item => ({ Item: item, changed: true, UpdateType: 1, Failures: 0 });
    metadata.queue = (id, _options, priority) => { queue.push({ id: idKey(id), priority: priority === undefined ? undefined : ['High', 'Normal', 'Low'][priority] }); return Promise.resolve(); };
    const externalData = new ExternalDataManager({ store, fileSystem: testFileSystem, metadataPath, dataPath: path.join(root, 'data'), logger });
    const references = new LinkedChildReferenceService({ store, itemCreation: items, loadContext, updates: metadata.updates });
    const deletion = library.itemDeletion = new ItemDeletionService({ store, library, loadContext, itemCreation: items, updates: metadata.updates,
      externalData, linkedChildReferences: references, vfs: testFileSystem.vfs, metadataVfs: testFileSystem.vfs, logger });
    const transferred = (table: string, rows: Array<ArrayLike<unknown> | { [s: string]: unknown; }>) => {
      const columns = new Map(tableDefinition(table).columns.map(column => [column.name, column] as const));
      return rows.map((row) => postgresTestRow(table, Object.fromEntries(Object.entries(row).filter(([name]) => columns.has(name))
        .map(([name, value]) => [name, value != null && columns.get(name)!.clrType.replace('?', '') === 'Guid' ? nativeGuid(value)
          : name === 'Path' && typeof value === 'string' && value.startsWith(expected.root) ? root + value.slice(expected.root.length) : value] as const))));
    };
    await database.transaction(async db => {
      await db.client.query('SET CONSTRAINTS ALL DEFERRED');
      for (const row of transferred('BaseItems', expected.beforeRows)) await db.insert('BaseItems', row);
      for (const row of transferred('AncestorIds', expected.beforeAncestors)) await db.insert('AncestorIds', row);
    });
    await database.insert('Users', postgresTestRow('Users', { Id: nativeGuid(userId), Username: 'channel-items', NormalizedUsername: 'CHANNEL-ITEMS', InternalId: 1,
      AuthenticationProviderId: 'controlled', PasswordResetProviderId: 'controlled' }));
    const user = { Id: nativeGuid(userId), Policy: { EnableAllFolders: true, EnableAllChannels: true, BlockedTags: [] as string[], AllowedTags: [] as string[], BlockUnratedItems: [],
      BlockedMediaFolders: [], BlockedChannels: [], EnabledFolders: [], EnabledChannels: [] }, Configuration: {
        GroupedFolders: [], MyMediaExcludes: [], OrderedViews: [], LatestItemsExcludes: [], HidePlayedInLatest: false } };
    const source = path.join(root, 'package'); await mkdir(source);
    await writeFile(path.join(source, 'package.json'), JSON.stringify({ name: '@fixture/channel-items', version: '0.1.0', type: 'module',
      mediamanager: { id: 'channel-items', name: 'Controlled original Channel Items', entry: 'index.js' } }));
    await writeFile(path.join(source, 'index.js'), packageCode);
    plugins = await PluginHost.open({ directory: path.join(root, 'host'), preinstalled: false, options: { 'channel-items': {
      providers: sample.providers, record: (value: unknown) => calls.push(value), fetching } }, onError: logger.error }); await plugins.install(source);
    channels = library.channels = new ChannelService(testDouble<NonNullable<ConstructorParameters<typeof ChannelService>[0]>>({ plugins, library, cachePath, users: { getUser: async () => user }, getMetadata: () => metadata, onError: logger.error })); (deletion as WritableTestDouble<typeof deletion>).channelManager = channels;
    for (const name of ['ItemAdded', 'ItemUpdated', 'ItemRemoved'] as const) library.on(name, (event: { Item: { Id: unknown } }) => events.push({ name, id: idKey(event.Item.Id) }));
    const ids = new Map(expected.identities.map(value => [value.name, value.id] as const));
    const http = async (step: { fields?: string[] }, query: ChannelLatestQuery & { ChannelIds: string[] }) => {
      const wireErrors = [];
      if (!application) {
        const authentication = new AuthenticationService({ store, users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>['users']>>({ getUser: async () => user }), serverId: 'channel-items', isLocalNetwork: () => true });
        authentication.authenticate = async request => fixtureAuthentication(authentication, request, { IsAuthenticated: true, IsAdministrator: true, IsApiKey: false, UserId: userId, User: user });
        application = await createTestApplication({ configuration: { IsStartupWizardCompleted: true }, authentication, library, channels,
          users: { getUser: async () => user }, onError: (error: { nativeException: unknown; name: unknown; status: unknown; statusCode: unknown; message: unknown; stack: unknown; }) => requestErrors.push(errorRecord(error)) });
        await new Promise<void>((resolve, reject) => { application.server.once('error', reject); application.server.listen(0, '127.0.0.1', () => { application.server.off('error', reject); resolve(); }); });
      }
      requestErrors.length = 0;
      const values = new URLSearchParams({ fields: (step.fields ?? fields).join(',') });
      values.set('parentId', query.ChannelIds[0]);
      if (query.Limit != null) values.set('limit', String(query.Limit));
      if (query.IsPlayed != null) values.set('isPlayed', String(query.IsPlayed));
      if (query.GroupItems != null) values.set('groupItems', String(query.GroupItems));
      if (query.IncludeItemTypes) values.set('includeItemTypes', query.IncludeItemTypes.join(','));
      const route = '/Items/Latest?' + values;
      const response = await fetch('http://127.0.0.1:' + (fixtureValue(application.server.address(), "port")) + route);
      const body = await response.text(); wireErrors.push(...requestErrors);
      const wire = { route, status: response.status, contentType: response.headers.get('content-type'), body, diagnostics: wireErrors };
      if (!response.ok) {
        for (const error of wireErrors) assert.equal(error.status, response.status, 'Unexpected request error.');
        return { action: { failure: { status: response.status, Message: body } }, wire };
      }
      assert.deepEqual(wireErrors, []); const value = parseLosslessJson(body);
      // This is already the complete actual wire JSON. Re-serializing it as a
      // DTO would lose explicit nulls emitted by native Guid converters.
      return { action: { value }, wire };
    };
    const state = async () => store.run(async db => {
      const raw = (await db.rows('BaseItems')).filter(row => row.Type !== 'PLACEHOLDER'), selected = await library.load(db, null, { baseRows: raw, includeUserData: false });
      try {
        const cold = [...selected.byId.values()].filter(item => raw.some(row => idKey(row.Id) === idKey(item.Id))).sort((left, right) => idKey(left.Id).localeCompare(idKey(right.Id)));
        return { persisted: cold.map(projectItem), userData: await db.rows('UserData'),
          calls: structuredClone(calls), queue: structuredClone(queue) };
      } finally { await selected.dispose({ session: db }); }
    });
    return { root, database, store, library, channels, metadata, items, calls, queue, diagnostics, events, state, close,
      async step(step: ChannelLatestStep) {
        let wire;
        const action = await observe(async () => {
          if (step.kind === 'policy') {
            if (step.hidePlayed !== undefined) user.Configuration.HidePlayedInLatest = step.hidePlayed;
            if (step.blockedTags !== undefined) user.Policy.BlockedTags = [...step.blockedTags];
            if (step.allowedTags !== undefined) user.Policy.AllowedTags = [...step.allowedTags];
            if (step.enableAllChannels !== undefined) user.Policy.EnableAllChannels = step.enableAllChannels;
            return true;
          }
          if (step.kind === 'played') {
            for (const externalId of step.externalIds) {
              const matches = await database.rows('BaseItems', { where: { ExternalId: externalId } });
              assert.equal(matches.length, 1);
              const item = await hydrateItem(database, matches[0]), [key] = await userDataKeys(database, item!);
              await saveUserData(database, user.Id, item!, { ...defaultUserData(key), Played: true, PlayCount: 1 });
            }
            return true;
          }
          const query = { ...step.query, Fields: step.fields ?? fields, UserId: userId, ChannelIds: [requireFixture(ids.get(step.provider), step.provider)] };
          if (step.kind === 'parent-latest') { const observed = await http(step, query); wire = observed.wire; if (observed.action.failure) throw Object.assign(new Error(observed.action.failure.Message), {
            status: observed.action.failure.status }); return observed.action.value; }
          const value = await channels[step.kind === 'channel-latest-types' ? 'getLatestChannelItems' : 'getChannelItems'](query);
          return { ...value, Items: value.Items.map(projectDto) };
        });
        return { kind: step.kind, action, ...(wire ? { wire } : {}), ...await state() };
      } };
  } catch (error) { await close(); throw error; }
}
export async function removeOwned(owner: string, target: string) {
  const owned = path.resolve(owner), absolute = path.resolve(target), relative = path.relative(owned, absolute);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('Channel Items cleanup escaped its owner.');
  await rm(absolute, { recursive: true, force: true });
}
