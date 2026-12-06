import type { RefreshProvider } from '../../src/metadata/refresh-host.js';
import { testFileSystem } from '../storage/plugin-files.ts';
import type { DomainStore } from '../../src/database/domain-store.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import type { LibraryService } from '../../src/library/library-service.js';
import { PostgresLinkedChildrenStore } from '../../src/library/postgres-linked-children.js';
import { ImageProcessor } from '../../src/images/processor.js';
import { ResolvedItemLifecycleHost } from '../../src/library/resolved-item-lifecycle.js';
import { createMetadataContextLoader } from '../../src/library/metadata-context.js';
import { MetadataImages } from '../../src/metadata/images.js';
import { MetadataRegistry } from '../../src/metadata/registry.js';
import { MetadataUpdateHost } from '../../src/metadata/update-host.js';

type ContextOptions = Parameters<typeof createMetadataContextLoader>[0];
type ResolvedFixtureOptions = Pick<ContextOptions, 'spoolRoot' | 'linkedChildren' | 'vfs' | 'identityMap' | 'ignoreRule' | 'configuration'> & {
  library: LibraryService;
  store: DomainStore<PostgresDatabase>;
  now?: () => string;
  logger?: { error(error: unknown): void };
};

export async function createResolvedItemLifecycleFixture({ store, library, linkedChildren, spoolRoot, vfs, identityMap, ignoreRule, configuration = {}, now,
  logger = { error() {} } }: ResolvedFixtureOptions) {
  const ownedLinks=!linkedChildren;
  if (!linkedChildren) {
    const database = store.database;
    if (!(database instanceof PostgresDatabase)) throw new TypeError('Creating owned relations requires the fixture PostgreSQL connection.');
    linkedChildren = new PostgresLinkedChildrenStore({ database });
    await linkedChildren.initialize();
  }
  library.options.linkedChildren=linkedChildren;
  const processor = new ImageProcessor({fileSystem: testFileSystem,  logger });
  const images = new MetadataImages({ processor, logger });
  const registry = new MetadataRegistry<RefreshProvider>();
  const base=createMetadataContextLoader({fileSystem: testFileSystem, store,library,linkedChildren,spoolRoot,vfs,identityMap,ignoreRule,configuration}),contexts=new Set<import('../../src/library/metadata-context.js').LibraryMetadataContext>();
  const loadContext=Object.assign(async(...args: Parameters<typeof base>)=>{const loaded=await base(...args),dispose=loaded.dispose.bind(loaded);contexts.add(loaded);loaded.dispose=async(...options)=>{try{await dispose(...options);}finally{contexts.delete(loaded);}};return loaded;},base);
  loadContext.withContext=async(reference,options,operation)=>{const loaded=await loadContext(reference,options);try{return await operation(loaded);}finally{await loaded.dispose();}};
  const updates = new MetadataUpdateHost({ registry, store, images, library, logger, ...(now ? { now } : {}) });
  return {
    linkedChildren, registry,
    lifecycle: new ResolvedItemLifecycleHost({ store, loadContext, updates, images }),
    loadContext,
    updates,
    images,
    async close() {
      for(const context of contexts)await context.dispose();
      await images.close();
      await processor.close();
      if(ownedLinks){await library.itemCreation?.close();await library.close();await linkedChildren!.flushReleases();await linkedChildren!.close();}
    }
  };
}

export const inertResolvedItemLifecycle = Object.freeze({
  async apply() {
    return Object.freeze({ branch: 'images', changed: false, imagesChanged: false, saves: Object.freeze([]) });
  }
});
