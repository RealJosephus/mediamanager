import assert from 'node:assert/strict';
import { testDouble, type TestDoubleInput } from '../helpers/test-double.ts';
import { requireFixture } from '../helpers/required-fixture.ts';
import type { DomainStore } from '../../src/database/domain-store.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { createPluginItemSequence } from '../../src/plugins/metadata-lifecycle.js';
import type { MetadataChildSequence } from '../../src/library/metadata-child-sequence.js';
import type { TmdbChildSequence, TmdbNativeItem, TmdbPruningLifecycle } from '../../plugins/tmdb/missing-item-types.js';
import { testFileSystem } from '../storage/plugin-files.ts';
import { deletePersistedItems } from '../../src/library/item-persistence.js';
import { createMetadataChildren } from '../../src/library/metadata-children.js';
import { PostgresLinkedChildrenStore } from '../../src/library/postgres-linked-children.js';
import { LibraryService } from '../../src/library/library-service.js';
import { ItemCreationService } from '../../src/library/item-creation-service.js';
import { isNativeItemEntity, type NativeItemEntity } from '../../src/library/native-item-entity.js';
import { createMetadataContextLoader } from '../../src/library/metadata-context.js';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

type ContextOptions = Parameters<typeof createMetadataContextLoader>[0];
type LibraryOptions = ConstructorParameters<typeof LibraryService>[0];

interface TmdbTestServicesOptions {
  store: DomainStore<PostgresDatabase>;
  serverId?: string;
  vfs?: TestDoubleInput<NonNullable<ContextOptions['vfs']>>;
  identityMap?: TestDoubleInput<NonNullable<ContextOptions['identityMap']>>;
  configuration?: ContextOptions['configuration'] & LibraryOptions['configuration'];
  userRoot?: LibraryOptions['userRoot'];
}

export async function createTmdbTestServices({
  store, serverId = 'tmdb-cleanup', vfs = {}, identityMap = {}, configuration = {}, userRoot,
}: TmdbTestServicesOptions) {
  assert.ok(store.database instanceof PostgresDatabase);
  const linkedChildren = new PostgresLinkedChildrenStore({ database: store.database });
  await linkedChildren.initialize();
  const programDataPath = await mkdtemp(path.join(os.tmpdir(), 'tmdb-cleanup-state-'));
  const library = new LibraryService(testDouble<NonNullable<ConstructorParameters<typeof LibraryService>[0]>>({fileSystem: testFileSystem,  store, linkedChildren, serverId, configuration, programDataPath, userRoot }));
  const original = createMetadataContextLoader(testDouble<NonNullable<Parameters<typeof createMetadataContextLoader>[0]>>({fileSystem: testFileSystem,  store, library, linkedChildren, vfs, identityMap, configuration }));
  const contexts = new Set<import('../../src/library/metadata-context.js').LibraryMetadataContext>(), hosts = new Set<{ close(): unknown }>();
  const loadContext = Object.assign(async (...args: Parameters<typeof original>) => {
    const loaded = await original(...args); contexts.add(loaded); return loaded;
  }, original);
  const itemCreation = new ItemCreationService(testDouble<NonNullable<ConstructorParameters<typeof ItemCreationService>[0]>>({ store, library, linkedChildren, loadContext }));
  library.itemCreation = itemCreation;
  return { store, library, linkedChildren, itemCreation, loadContext, registerHost(host: { close(): unknown }) { hosts.add(host); },
    async close() {
      for (const host of hosts) await host.close();
      for (const loaded of contexts) await loaded.dispose();
      await itemCreation.close(); await library.close();
      await linkedChildren.flushReleases(); await linkedChildren.close();
      await rm(programDataPath, { recursive: true, force: true });
    }
  };
}

export function tmdbNativeEntity(item: TmdbNativeItem): NativeItemEntity {
  assert.ok(isNativeItemEntity(item), 'The TMDB test must use an owned native entity.');
  return item;
}

export function tmdbEpisodeSequence(sequence: MetadataChildSequence): TmdbChildSequence {
  return {
    pages: () => sequence.pages(),
    withItemAtOrdinal: (ordinal, operation) => sequence.withItemAtOrdinal(ordinal,
      item => operation(requireFixture(item, 'retained series item ' + ordinal))),
  };
}

type TmdbTestServices = Awaited<ReturnType<typeof createTmdbTestServices>>;
type DeletionOptions = NonNullable<Parameters<typeof deletePersistedItems>[2]>;

export function persistedTmdbCleanupLifecycle({
  store, library, linkedChildren, loadContext, now,
}: Pick<TmdbTestServices, 'store' | 'library' | 'linkedChildren' | 'loadContext'> & Pick<DeletionOptions, 'now'>): TmdbPruningLifecycle {
  return {
    async load(series) {
      const loaded = await loadContext(series.Id, { includeChildren: false });
      const factory = createMetadataChildren({ store, library, linkedChildren,
        configuration: loaded.globalOptions, libraryOptions: loaded.libraryOptions });
      let children: MetadataChildSequence | undefined;
      return {
        createItemSequence: () => createPluginItemSequence(linkedChildren),
        presentationUniqueKey: loaded.item.PresentationUniqueKey,
        getNewItemId() { throw new Error('The pruning fixture must not create episodes.'); },
        contextFor() { throw new Error('The pruning fixture must not refresh episodes.'); },
        async recursive() { return tmdbEpisodeSequence(children ??= await factory.recursive(loaded.item)); },
        async close() { try { await children?.close(); } finally { await loaded.dispose(); } },
      };
    },
    remove: item => deletePersistedItems(store, [item.Id], { now }),
  };
}
