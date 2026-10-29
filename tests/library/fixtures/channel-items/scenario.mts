import { fixtureValue, fixtureField, fixtureObject, fixtureString, requireFixture } from '../../../helpers/required-fixture.ts';
import type { ChannelItemsQuery } from '../../../../src/library/postgres-channel-items-query.js';
import type { WritableTestDouble } from '../../../helpers/test-double.ts';
import { testDouble } from '../../../helpers/test-double.ts';

import { failureProperty } from '../../../../src/core/operation-failure.js';
import type { PostgresDatabase } from '../../../../src/database/postgres.js';
import type { BinaryLike } from 'node:crypto';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile, readFile, readdir, rm, utimes } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestRow } from '../../../database/postgres-fixture.ts';
import { testFileSystem } from '../../../storage/plugin-files.ts';
import { DomainStore } from '../../../../src/database/domain-store.js';
import { tableDefinition, quoteIdentifier as q } from '../../../../src/database/model.js';
import { LibraryService } from '../../../../src/library/library-service.js';
import { ItemCreationService } from '../../../../src/library/item-creation-service.js';
import { ItemDeletionService } from '../../../../src/library/item-deletion-service.js';
import { ExternalDataManager } from '../../../../src/library/external-data.js';
import { LinkedChildReferenceService } from '../../../../src/library/linked-child-reference-service.js';
import { PostgresLinkedChildrenStore } from '../../../../src/library/postgres-linked-children.js';
import { createMetadataContextLoader, type ContextLoader } from '../../../../src/library/metadata-context.js';
import { MetadataRefreshHost } from '../../../../src/metadata/refresh-host.js';
import { MetadataRegistry } from '../../../../src/metadata/registry.js';
import { ChannelService } from '../../../../src/library/channel-service.js';
import { channelDataCachePath } from '../../../../src/library/channel-item-cache.js';
import { PluginHost } from '../../../../src/plugins/host.js';
import { nativeGuid } from '../../../../src/users/native.js';
import { idKey } from '../../../../src/library/records.js';
import { stringifyNativeJson, parseLosslessJson } from '../../../../src/core/json.js';
import { fields, userId } from './input.mts';
import { createTestApplication, fixtureAuthentication } from '../../../helpers/application.ts';
import { AuthenticationService } from '../../../../src/users/authentication-service.js';
export { projectChannelCacheFiles as cacheObservation } from '../../../helpers/channel-observation-projection.ts';

export const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
export const errorRecord = (error: { nativeException: unknown; name: unknown; status: unknown; statusCode: unknown; message: unknown; stack: unknown; }) => ({ type: error.nativeException ?? error.name, status: error.status ?? error.statusCode ?? 500, Message: error.message, StackTrace: error.stack });
export async function observe<Result>(operation: () => Result) { try { return { value: await operation() }; } catch (error) { return { failure: errorRecord((error as { nativeException: unknown; name: unknown; status: unknown; statusCode: unknown; message: unknown; stack: unknown; })) }; } }
export const comparable = <Value extends { failure?: { status: unknown; Message: unknown } }>(value: Value) => value?.failure ? { failure: { status: value.failure.status,
  ...(value.failure.status === 400 ? { Message: value.failure.Message } : {}) } } : value;
const projectDto = (item: unknown) => parseLosslessJson(stringifyNativeJson(item)!);
const jsonValue = (value: unknown) => parseLosslessJson(JSON.stringify(value, (_key, entry) => typeof entry === 'bigint' ? JSON.rawJSON(String(entry)) : entry));
const projectItem = (item: import('../../../../src/library/native-item-entity-contracts.js').NativeItemEntity) => jsonValue({ Id: idKey(item.Id), Name: item.Name, Path: item.Path, ExternalId: item.ExternalId ?? null,
  RunTimeTicks: item.RunTimeTicks, Genres: item.Genres, Tags: item.Tags, Overview: item.Overview,
  channelId: idKey(item.ChannelId), parentId: idKey(item.ParentId), type: item.NativeType,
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

export async function openScenario(sample: { providers: unknown }, expected: { beforeRows: Array<ArrayLike<unknown> | { [s: string]: unknown; }>; root: string; identities: Array<{ name: unknown; id?: unknown; }>;  beforeTables?: unknown }, root: string, { fetching }: { fetching?: unknown } = {}) {
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, store: DomainStore<PostgresDatabase>, links: InstanceType<typeof PostgresLinkedChildrenStore>, library: InstanceType<typeof LibraryService>, items: ItemCreationService, metadata: MetadataRefreshHost<ContextLoader>, channels: ChannelService, plugins: Awaited<ReturnType<typeof PluginHost.open>>, application: Awaited<ReturnType<typeof createTestApplication>>, closing;
  const calls: unknown[] = [], queue: Array<{ id: string; priority: unknown }> = [], diagnostics: unknown[] = [], contexts = new Set<import('../../../../src/library/metadata-context.js').LibraryMetadataContext>(), events: Array<{ name: string; id: string }> = [];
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
      loaded.reversePath = function <Value extends string | null>(value: Value) { return value; }; loaded.reloadMetadataContext = loadContext;
      loaded.dispose = async () => { try { await dispose(); } finally { contexts.delete(loaded); } }; return loaded;
    }, original);
    loadContext.withContext = async (id, options, work) => { const loaded = await loadContext(id, options); try { return await work(loaded); } finally { await loaded.dispose(); } };
    items = library.itemCreation = new ItemCreationService({ store, library, loadContext, linkedChildren: links });
    metadata = new MetadataRefreshHost({ store, linkedChildren: links, loadContext, registry: new MetadataRegistry(), logger, vfs: testFileSystem.vfs });
    // The native provider manager is controlled at exactly these two metadata
    // execution boundaries. Creation/repository update/SQL/source cache stay real.
    metadata.refreshLiveItem = async () => ({ UpdateType: 1, changed: false, Failures: 0 });
    metadata.queue = (id, _options, priority = 0) => { queue.push({ id: idKey(id), priority: ['High', 'Normal', 'Low'][priority] }); return Promise.resolve(); };
    const externalData = new ExternalDataManager({ store, fileSystem: testFileSystem, metadataPath, dataPath: path.join(root, 'data'), logger });
    const references = new LinkedChildReferenceService({ store, itemCreation: items, loadContext, updates: metadata.updates });
    const deletion = library.itemDeletion = new ItemDeletionService({ store, library, loadContext, itemCreation: items, updates: metadata.updates,
      externalData, linkedChildReferences: references, vfs: testFileSystem.vfs, metadataVfs: testFileSystem.vfs, logger });
    const columns = new Map(tableDefinition('BaseItems').columns.map(column => [column.name, column] as const));
    const rows = expected.beforeRows.map((row) => postgresTestRow('BaseItems', Object.fromEntries(Object.entries(row).filter(([name]) => columns.has(name))
      .map(([name, value]) => [name, value != null && columns.get(name)!.clrType.replace('?', '') === 'Guid' ? nativeGuid(value)
        : name === 'Path' && typeof value === 'string' && value.startsWith(expected.root) ? root + value.slice(expected.root!.length) : value] as const))));
    await database.transaction(async db => { await db.client.query('SET CONSTRAINTS ALL DEFERRED'); for (const row of rows) await db.insert('BaseItems', row); });
    await database.insert('Users', postgresTestRow('Users', { Id: nativeGuid(userId), Username: 'channel-items', NormalizedUsername: 'CHANNEL-ITEMS', InternalId: 1,
      AuthenticationProviderId: 'controlled', PasswordResetProviderId: 'controlled' }));
    const user = { Id: nativeGuid(userId), Policy: { EnableAllFolders: true, EnableAllChannels: true, BlockedTags: [], AllowedTags: [], BlockUnratedItems: [],
      BlockedMediaFolders: [], BlockedChannels: [], EnabledFolders: [], EnabledChannels: [] }, Configuration: { GroupedFolders: [], MyMediaExcludes: [], OrderedViews: [] } };
    const source = path.join(root, 'package'); await mkdir(source);
    await writeFile(path.join(source, 'package.json'), JSON.stringify({ name: '@fixture/channel-items', version: '0.1.0', type: 'module',
      mediamanager: { id: 'channel-items', name: 'Controlled original Channel Items', entry: 'index.js' } }));
    await writeFile(path.join(source, 'index.js'), packageCode);
    plugins = await PluginHost.open({ directory: path.join(root, 'host'), preinstalled: false, options: { 'channel-items': {
      providers: sample.providers, record: (value: unknown) => calls.push(value), fetching } }, onError: logger.error }); await plugins.install(source);
    channels = library.channels = new ChannelService(testDouble<NonNullable<ConstructorParameters<typeof ChannelService>[0]>>({ plugins, library, cachePath, users: { getUser: async () => user }, getMetadata: () => metadata, onError: logger.error })); (deletion as WritableTestDouble<NonNullable<typeof deletion>>).channelManager = channels;
    for (const name of ['ItemAdded', 'ItemUpdated', 'ItemRemoved'] as const) library.on(name, (event: { Item: { Id: unknown } }) => events.push({ name, id: idKey(event.Item.Id) }));
    const ids = new Map(expected.identities.map(value => [fixtureString(value, 'name'), fixtureString(value, 'id')] as const));
    const requestErrors: ReturnType<typeof errorRecord>[] = [];
    const http = async (step: { fields?: string[]; kind: string; user?: boolean }, query: ChannelItemsQuery & { ChannelIds: readonly string[] }) => {
      const wireErrors = [];
      if (!application) {
        const authentication = new AuthenticationService({ store, users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>['users']>>({ getUser: async () => user }), serverId: 'channel-items', isLocalNetwork: () => true });
        authentication.authenticate = async request => fixtureAuthentication(authentication, request, { IsAuthenticated: true, IsAdministrator: true, IsApiKey: fixtureField(request.headers, 'x-user') !== 'true',
          UserId: fixtureField(request.headers, 'x-user') === 'true' ? userId : '0'.repeat(32), User: fixtureField(request.headers, 'x-user') === 'true' ? user : null });
        application = await createTestApplication({ configuration: { IsStartupWizardCompleted: true }, authentication, library, channels,
          users: { getUser: async () => user }, onError: (error: { nativeException: unknown; name: unknown; status: unknown; statusCode: unknown; message: unknown; stack: unknown; }) => requestErrors.push(errorRecord(error)) });
        await new Promise<void>((resolve, reject) => { application.server.once('error', reject); application.server.listen(0, '127.0.0.1', () => { application.server.off('error', reject); resolve(); }); });
      }
      requestErrors.length = 0;
      const values = new URLSearchParams({ fields: (step.fields ?? fields).join(',') });
      if (query.StartIndex != null) values.set('startIndex', String(query.StartIndex));
      if (query.Limit != null) values.set('limit', String(query.Limit));
      if (query.IsFolder != null) values.set('filters', query.IsFolder ? 'IsFolder' : 'IsNotFolder');
      if (query.OrderBy?.length) { values.set('sortBy', query.OrderBy.map((value) => value[0]).join(',')); values.set('sortOrder', query.OrderBy.map((value) => value[1]).join(',')); }
      if (step.kind === 'latest') values.set('channelIds', query.ChannelIds.join(','));
      const route = (step.kind === 'latest' ? '/Channels/Items/Latest' : '/Channels/' + query.ChannelIds[0] + '/Items') + '?' + values;
      const response = await fetch('http://127.0.0.1:' + (fixtureValue(application.server.address(), "port")) + route, { headers: { 'X-User': String(step.user === true) } });
      const body = await response.text(); wireErrors.push(...requestErrors);
      const wire = { route, status: response.status, body, diagnostics: wireErrors };
      if (!response.ok) {
        for (const error of wireErrors) assert.equal(error.status, response.status, 'Unexpected request error.');
        return { action: { failure: { status: response.status, Message: body } }, wire };
      }
      assert.deepEqual(wireErrors, []); const value = parseLosslessJson(body);
      // This is already the complete actual wire JSON. Re-serializing it as a
      // DTO would lose explicit nulls emitted by native Guid converters.
      return { action: { value }, wire };
    };
    const files = async (directory: string) => {
      const result: Array<{ path: string; text: string }> = [];
      const walk = async (current: string) => {
        let entries: import('node:fs').Dirent<string>[]; try { entries = await readdir(current, { withFileTypes: true }); } catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return; throw error; }
        for (const entry of entries) { const filename = path.join(current, entry.name); if (entry.isDirectory()) await walk(filename);
          else if (entry.name.endsWith('.json')) result.push({ path: path.relative(root, filename).replaceAll('\\', '/'), text: await readFile(filename, 'utf8') }); }
      }; await walk(directory); return result.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
    };
    const state = async () => store.run(async db => {
      const raw = (await db.rows('BaseItems')).filter(row => row.Type !== 'PLACEHOLDER'), selected = await library.load(db, null, { baseRows: raw, includeUserData: false });
      try {
        const cold = [...selected.byId.values()].filter(item => raw.some(row => idKey(row.Id) === idKey(item.Id))).sort((left, right) => idKey(left.Id).localeCompare(idKey(right.Id)));
        const warm: Array<null | import('../../../../src/library/native-item-entity-contracts.js').NativeItemEntity> = []; for (const item of cold) warm.push(await items.getItemById(item.Id));
        return { persisted: cold.map(projectItem), warm: (warm as Array<import('../../../../src/library/native-item-entity-contracts.js').NativeItemEntity>).map(projectItem), cacheFiles: await files(cachePath), mediaFiles: await files(metadataPath), calls: structuredClone(calls), queue: structuredClone(queue) };
      } finally { await selected.dispose({ session: db }); }
    });
    const released = async () => {
      assert.equal(contexts.size, 0); await links.flushReleases();
      const result = await database.client.query(`SELECT (SELECT count(*) FROM ${q(links.schemaName)}.item_states)::integer AS states,
        (SELECT count(*) FROM ${q(links.schemaName)}.item_cohorts)::integer AS cohorts`);
      assert.deepEqual(result.rows[0], { states: 0, cohorts: 0 }); return result.rows[0];
    };
    return { root, database, store, library, channels, metadata, items, calls, queue, diagnostics, events, state, released, close,
      async step(step: ReturnType<typeof import('./input.mts').makeInput>['cases'][number]['steps'][number]) {
        let wire;
        const action = await observe(async () => {
          if (step.kind === 'expire') { for (const file of await files(cachePath)) await utimes(path.join(root, file.path), new Date(0), new Date(0)); return true; }
          if (step.kind === 'cache') {
            const provider = plugins.entries('channel').find((value) => value.name === fixtureValue(step, "provider"));
            const userCacheKey = typeof provider!.getCacheKey === 'function' ? await provider!.getCacheKey(null) ?? '' : '';
            const filename = channelDataCachePath({ cachePath, channelId: (ids.get(provider!.name) as string), dataVersion: provider!.dataVersion, userCacheKey });
            await mkdir(path.dirname(filename), { recursive: true }); await writeFile(filename, fixtureString(step, 'content')); return true;
          }
          const criteria = fixtureField(step, 'query');
          const query: ChannelItemsQuery & { ChannelIds: readonly string[] } = { ...(criteria == null ? undefined : fixtureObject(criteria)), Fields: fixtureValue(step, "fields") ?? fields, UserId: fixtureValue(step, "user") ? userId : '0'.repeat(32),
            ChannelIds: step.kind === 'latest' ? (fixtureValue(step, 'providers') as string[]).map(name => ids.get(name) ?? 'ce100000000000000000000000000009') : [requireFixture(ids.get(fixtureString(step, 'provider')), 'native channel identity')] };
          if (fixtureValue(step, "http")) { const observed = await http(step, query); wire = observed.wire; if (observed.action.failure) throw Object.assign(new Error(observed.action.failure.Message), {
            status: observed.action.failure.status }); return observed.action.value; }
          const value = await channels[step.kind === 'latest' ? 'getLatestChannelItems' : 'getChannelItems'](query);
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
export async function within<Value>(promise: Value, label: string) {
  let timer: NodeJS.Timeout | undefined; try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out: ' + label)), 30000); })]); }
  finally { clearTimeout(timer); }
}
