import type { RefreshProvider } from '../../src/metadata/refresh-host.js';
import type { ImageWriteAssets } from '../../src/metadata/images.js';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import { testFileSystem } from '../storage/plugin-files.ts';
import { PostgresLinkedChildrenStore } from '../../src/library/postgres-linked-children.js';
import { randomUUID } from 'node:crypto';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { tableDefinition } from '../../src/database/model.js';
import { LibraryService } from '../../src/library/library-service.js';
import { ItemCreationService } from '../../src/library/item-creation-service.js';
import { createMetadataContextLoader } from '../../src/library/metadata-context.js';
import { metadataFields } from '../../src/metadata/fields.js';
import { cleanValue, idKey } from '../../src/library/records.js';
import { MetadataRefreshHost } from '../../src/metadata/refresh-host.js';
import { MetadataRegistry } from '../../src/metadata/registry.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

type ContextLoader = ReturnType<typeof createMetadataContextLoader>;
type LoadedContext = Awaited<ReturnType<ContextLoader>>;

export function decorateFixtureContext(load: ContextLoader, decorate: (loaded: LoadedContext, wrapped: ContextLoader) => void): ContextLoader {
  const wrapped: ContextLoader = Object.assign(async (...args: Parameters<ContextLoader>) => {
    const loaded = await load(...args);
    try { decorate(loaded, wrapped); } catch (error) { await loaded.dispose(); throw error; }
    return loaded;
  }, load);
  wrapped.withContext = async (reference, options, operation) => {
    const loaded = await wrapped(reference, options);
    try { return await operation(loaded); } finally { await loaded.dispose(); }
  };
  return wrapped;
}

interface ChildSeed {
  Id: string;
  type: string;
  key?: string;
  parent?: string | null;
  links?: string[];
  ancestors?: string[];
  Name?: string | null;
  Path?: string | null;
  ParentId?: string | null;
  DateLastRefreshed?: string;
  LockedFields?: string[];
  ProviderIds?: Record<string, string>;
  Artists?: string[];
  AlbumArtists?: string[];
  Genres?: string[];
  Studios?: string[];
  Tags?: string[];
  [field: string]: unknown;
}

const now = '2026-10-04T12:00:00.0000000Z';
const lists = ['Genres', 'Studios', 'Artists', 'AlbumArtists', 'Tags', 'ProductionLocations'];
const empty = Object.fromEntries(tableDefinition('BaseItems').columns.filter(column => !column.generated).map(column => [column.name,
  column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : column.clrType === 'long' ? 0n : 0] as const));
const nativeType = (type: string) => type === 'LiveTvProgram' ? 'MediaBrowser.Controller.LiveTv.LiveTvProgram'
  : `MediaBrowser.Controller.Entities.${['Series', 'Season', 'Episode'].includes(type) ? 'TV.'
    : ['Audio', 'MusicArtist', 'MusicAlbum', 'MusicGenre'].includes(type) ? 'Audio.' : ['Movie', 'BoxSet'].includes(type) ? 'Movies.' : ''}${type}`;
const encode = (value: unknown) => JSON.stringify(value, (_, entry) => typeof entry === 'bigint' ? JSON.rawJSON(String(entry)) : entry);
const assertStateRoot = (root: string) => {
  if (!path.isAbsolute(root) || path.dirname(path.resolve(root)) !== path.resolve(os.tmpdir())
    || !path.basename(root).startsWith('metadata-children-state-')) throw new Error('The metadata fixture directory must remain within its owned temporary root.');
};

// These older C# fixtures explicitly control ApplicationHost.ReverseVirtualPath
// as an identity function. Apply that control to every recursively loaded item.
export function useIdentityPathReversalControl(fixture: Awaited<ReturnType<typeof setupChildrenFixture>>) {
  const original = fixture.loadContext;
  const controlContext = (loaded: LoadedContext): LoadedContext => {
    loaded.reversePath = <Value,>(value: Value) => value;
    const capturePaths = loaded.capturePathScope;
    function captureWithIdentity(): ReturnType<ContextLoader['capturePathScope']>;
    function captureWithIdentity(options: { imageAssets: ImageWriteAssets }): ReturnType<typeof capturePaths>;
    function captureWithIdentity(options?: { imageAssets: ImageWriteAssets }) {
      const paths = options ? capturePaths(options) : capturePaths();
      return { ...paths, reversePath: <Value>(value: Value) => value };
    }
    loaded.capturePathScope = captureWithIdentity;
    const loadDraftContext = loaded.loadDraftContext.bind(loaded);
    loaded.loadDraftContext = async (...args: Parameters<typeof loadDraftContext>) => controlContext(await loadDraftContext(...args));
    loaded.reloadMetadataContext = loadContext;
    return loaded;
  };
  const loadContext = decorateFixtureContext(original, controlContext);
  fixture.loadContext = (fixture.host as WritableTestDouble<typeof fixture.host>).loadContext = loadContext;
}

export async function setupChildrenFixture(t: import('node:test').TestContext, { max, connectionTimeoutMillis, localImages }: {
  max?: number; connectionTimeoutMillis?: number; localImages?: MetadataRefreshHost['localImages'];
} = {}) {
  const schema = 'metadata_children_' + randomUUID().replaceAll('-', '').slice(0, 16);
  const database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true,
    max, connectionTimeoutMillis });
  let stateRoot: string, linkedChildren: InstanceType<typeof PostgresLinkedChildrenStore>, store: DomainStore<PostgresDatabase, PostgresDatabase>, library: InstanceType<typeof LibraryService>, storage: InstanceType<typeof StorageRegistry>, itemCreation: InstanceType<typeof ItemCreationService>, host: InstanceType<typeof MetadataRefreshHost>;
  const contexts = new Set<LoadedContext>(), states = new Set<import('../../src/library/library-service.js').LibraryQueryState>();
  t.after(async () => {
    const errors: unknown[] = [];
    const attempt = async (operation: () => unknown) => { try { await operation(); } catch (error) { errors.push(error); } };
    await attempt(() => host?.close());
    for (const loaded of [...contexts]) await attempt(() => loaded.dispose());
    for (const state of [...states]) await attempt(() => state.dispose());
    contexts.clear(); states.clear();
    // Library owns its lazy UserView refresh host. Drain that producer before
    // clearing the item cache: its admitted saver can still register an entity.
    await attempt(() => library?.close());
    await attempt(() => itemCreation?.close());
    if (library?.itemCreation !== itemCreation) await attempt(() => library.itemCreation?.close());
    await attempt(() => linkedChildren?.flushReleases());
    await attempt(() => linkedChildren?.close()); await attempt(() => storage?.close());
    await attempt(() => database.client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`));
    await attempt(() => database.client.query(`DROP SCHEMA IF EXISTS "${schema}__mm" CASCADE`));
    await attempt(() => store ? store.close() : database.close());
    if (stateRoot) await attempt(async () => {
      assertStateRoot(stateRoot);
      await rm(stateRoot, { recursive: true, force: true });
    });
    if (errors.length) throw new AggregateError(errors, 'Children fixture resources failed to close.', { cause: errors[0] });
  });
  const initialConfiguration = { MetadataCountryCode: 'US', DisplaySpecialsWithinSeasons: true };
  const configuration: typeof initialConfiguration & {
    EnableCaseSensitiveItemIds?: boolean;
    EnableNormalizedItemByNameIds?: boolean;
    EnableGroupingMoviesIntoCollections?: boolean;
    EnableGroupingShowsIntoCollections?: boolean;
    LibraryScanFanoutConcurrency?: number;
    ContentTypes?: undefined | null | Array<null | import('../../src/core/server-configuration-store.js').ContentTypeOverride>;
    CacheSize?: number;
    PreferredMetadataLanguage?: string;
    MetadataPath?: string;
    CachePath?: string;
  } = initialConfiguration;
  const configurationSource = { configuration };
  const metadataConfigurationSource = { configuration: { UseFileCreationTimeForDateAdded: true } };
  stateRoot = await mkdtemp(path.join(os.tmpdir(), 'metadata-children-state-'));
  const spoolRoot = path.join(stateRoot, 'metadata-spool');
  await mkdir(spoolRoot);
  linkedChildren = new PostgresLinkedChildrenStore({ database });
  await linkedChildren.initialize();
  store = new DomainStore<PostgresDatabase, PostgresDatabase>(database); library = new LibraryService({fileSystem: testFileSystem,  store, linkedChildren, serverId: 'metadata-children', get configuration() { return configurationSource.configuration; },
    programDataPath: stateRoot });
  storage = new StorageRegistry(); storage.registerType('memory', () => new MemoryStorageAdapter());
  const adapter = await storage.createInstance('fixture', 'memory', {});
  const vfs = new VirtualFileSystem(storage); vfs.mount({ path: '/fixture', instanceId: 'fixture', capabilities: {} });
  const identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: 'Z:\\ChildSelection', accessRoot: '/fixture/selection', style: 'windows', returnAccess: 'isolated child-selection controls' });
  identityMap.addPrefix({ identityRoot: 'Z:\\ChildrenMetadata', accessRoot: '/fixture/aggregate', style: 'windows', returnAccess: 'isolated child-aggregation controls' });
  // This isolated Z: namespace has no ancestor .ignore files. Declare that
  // through a separate fixture adapter, leaving D: instance state unmapped.
  await storage.createInstance('ignore-ancestors', 'memory', {});
  vfs.mount({ path: '/ignore-ancestors', instanceId: 'ignore-ancestors', capabilities: {} });
  identityMap.addPrefix({ identityRoot: 'Z:\\', accessRoot: '/ignore-ancestors', style: 'windows',
    returnAccess: 'Known empty ancestors of the controlled metadata namespace.' });
  const contextLoader = createMetadataContextLoader({fileSystem: testFileSystem,  store, library, linkedChildren, vfs, identityMap,
    get configuration() { return configurationSource.configuration; },
    get metadataConfiguration() { return metadataConfigurationSource.configuration; }, spoolRoot });
  const trackContextLoader = (loader: ContextLoader): ContextLoader => {
    const trackLoadedContext = (loaded: LoadedContext): LoadedContext => {
      if (!contexts.has(loaded)) {
        const dispose = loaded.dispose.bind(loaded); contexts.add(loaded);
        loaded.dispose = async (...options: Parameters<typeof dispose>) => {
          try { await dispose(...options); } finally { contexts.delete(loaded); }
        };
        const loadDraftContext = loaded.loadDraftContext.bind(loaded);
        loaded.loadDraftContext = async (...args: Parameters<typeof loadDraftContext>) => trackLoadedContext(await loadDraftContext(...args));
        loaded.reloadMetadataContext = tracked;
        const loadState = loaded.loadLibraryState?.bind(loaded);
        if (loadState) loaded.loadLibraryState = async (...options: Parameters<typeof loadState>) => trackState((await loadState(...options) as import('../../src/library/library-service.js').LibraryQueryState));
      }
      return loaded;
    };
    const tracked: ContextLoader = Object.assign(async (...args: Parameters<ContextLoader>) => trackLoadedContext(await loader(...args)), loader);
    tracked.withContext = async (reference, options, operation) => {
      const loaded = await tracked(reference, options);
      try { return await operation(loaded); } finally { await loaded.dispose(); }
    };
    return tracked;
  };
  const trackState = (value: import('../../src/library/library-service.js').LibraryQueryState) => {
    if (!states.has(value)) {
      const dispose = value.dispose.bind(value); states.add(value);
      value.dispose = async (...options) => { try { await dispose(...options); } finally { states.delete(value); } };
    }
    return value;
  };
  const loadContext = trackContextLoader(contextLoader);
  itemCreation = new ItemCreationService({ store, library, linkedChildren, loadContext });
  library.itemCreation = itemCreation;
  const registry = new MetadataRegistry<RefreshProvider>();
  host = new MetadataRefreshHost({ registry, store, linkedChildren, vfs, loadContext, localImages, now: () => now });
  const seed = async (scenario: { displaySpecials?: boolean; items: ChildSeed[]; target?: string }) => {
    await itemCreation.close();
    for (const table of ['LinkedChildren', 'AncestorIds', 'BaseItemMetadataFields', 'BaseItemProviders', 'ItemValuesMap', 'ItemValues', 'BaseItems']) {
      const primaryKey = tableDefinition(table).primaryKey;
      for (const row of await database.rows(table)) await database.delete(table, Object.fromEntries(primaryKey.map(key => [key, row[key]] as const)));
    }
    configurationSource.configuration.DisplaySpecialsWithinSeasons = scenario.displaySpecials ?? true;
    const definitions = scenario.items;
    for (const [index, definition] of definitions.entries()) {
      const { key, type, parent, links, ancestors, LockedFields, ProviderIds, ...fields } = definition;
      const initialRow = { ...empty, ...fields, Id: definition.Id, Name: Object.hasOwn(definition, 'Name') ? definition.Name : key ?? type, Path: definition.Path ?? null,
        ParentId: parent ? definitions.find((item) => item.key === parent)!.Id : definition.ParentId ?? null,
        Type: nativeType(type!), IsFolder: ['Folder', 'Series', 'Season', 'MusicAlbum', 'BoxSet', 'PhotoAlbum', 'AggregateFolder', 'UserRootFolder', 'CollectionFolder'].includes(type!)
          || type === 'MusicArtist' && Boolean(parent ?? definition.ParentId),
        DateLastRefreshed: definition.DateLastRefreshed ?? now, SortName: definition.SortName ?? String(index).padStart(3, '0'), CleanName: cleanValue(definition.Name ?? key ?? type), Data: '{}'
      };
      const row: Record<string, unknown> & Pick<typeof initialRow, 'Data'> = initialRow;
      const data: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(row)) if (!Object.hasOwn(empty, key)) { data[key] = value; delete row[key]; }
      for (const list of lists) {
        const values = row[list];
        if (Array.isArray(values)) row[list] = values.join('|');
      }
      row.Data = encode(data);
      await database.insert('BaseItems', row);
      for (const [ProviderId, ProviderValue] of Object.entries(ProviderIds ?? {})) await database.insert('BaseItemProviders', { ItemId: definition.Id, ProviderId, ProviderValue });
      for (const field of LockedFields ?? []) await database.insert('BaseItemMetadataFields', { ItemId: definition.Id, Id: metadataFields.indexOf(field) });
      for (const [type, list] of (['Artists', 'AlbumArtists', 'Genres', 'Studios', 'Tags'] as const).entries()) for (const value of new Set(definition[list] ?? [])) {
        let record = (await database.rows('ItemValues', { where: { Type: type, Value: value } }))[0];
        if (!record) record = await database.insert('ItemValues', { ItemValueId: randomUUID(), Type: type, Value: value, CleanValue: cleanValue(value) });
        const { ItemValueId } = record;
        await database.insert('ItemValuesMap', { ItemValueId, ItemId: definition.Id });
      }
    }
    for (const definition of definitions) {
      for (const [SortOrder, child] of (definition.links ?? []).entries()) await database.insert('LinkedChildren', { ParentId: definition.Id, SortOrder, ChildType: 0, ChildId: definitions.find((item) => item.key === child)!.Id });
      for (const ancestor of definition.ancestors ?? []) await database.insert('AncestorIds', { ItemId: definition.Id, ParentItemId: definitions.find((item) => item.key === ancestor)!.Id });
    }
    // The native controls explicitly assign their declared UserRoot to the
    // library manager. Do not retain a generated or previous scenario's root.
    const declaredRoot = definitions.find((definition) => definition.type === 'UserRootFolder');
    library.options.userRoot = declaredRoot ? { Id: declaredRoot.Id } : undefined;
    return definitions.find((item) => item.key === scenario.target)!.Id;
  };
  const state = () => store.run(async (db) => {
    const value = await library.load(db, null, { baseRows: await db.rows('BaseItems') });
    return trackState(value);
  });
  return { database, store, library, linkedChildren, loadContext, trackContextLoader, registry, host, seed, state, get configuration() { return configurationSource.configuration; }, configurationSource, metadataConfigurationSource, storage, adapter, vfs, identityMap, now, idKey, stateRoot, spoolRoot };
}
