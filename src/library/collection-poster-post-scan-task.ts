import type { MetadataLogger } from '../metadata/contracts.js';
import type { MetadataChildSequence } from './metadata-child-sequence.js';
import type { NativeItemEntity, NativeItemImage } from './native-item-entity-contracts.js';
import type { LibraryMetadataScanService } from './metadata-scan-service.js';

type Work<Result> = Result | PromiseLike<Result>;
interface CollectionPosterHost {
  getUserRootFolder(): Work<NativeItemEntity>;
  withChildSnapshot(root: NativeItemEntity, operation: (children: Pick<MetadataChildSequence, 'count' | 'withItemAtOrdinal'>) => Promise<void>,
    options: { includeItemTypes: readonly string[] }): Work<unknown>;
}
interface CollectionPosterOptions {
  host: CollectionPosterHost;
  metadataScanner: {
    refreshLiveItem(...args: Parameters<LibraryMetadataScanService['refreshLiveItem']>): PromiseLike<unknown>;
  };
  logger?: Partial<MetadataLogger> & { debug?(message: string): unknown };
}
interface PosterScanControls {
  signal?: AbortSignal;
  reportProgress?(percent: number): unknown;
}

const collectionTypes = Object.freeze(['MediaBrowser.Controller.Entities.CollectionFolder']);
const primaryImage = (image: NativeItemImage & { ImageType?: unknown }) => image.Type === 'Primary' || image.Type === 0 || image.ImageType === 0;

export class CollectionPosterVerifyPostScanTask {
  declare readonly host: CollectionPosterHost;
  declare readonly metadataScanner: CollectionPosterOptions['metadataScanner'];
  declare readonly logger: NonNullable<CollectionPosterOptions['logger']>;
  declare readonly name: 'CollectionPosterVerify';

  constructor({ host, metadataScanner, logger = {} }: CollectionPosterOptions) {
    if (typeof host?.getUserRootFolder !== 'function' || typeof host?.withChildSnapshot !== 'function'
      || typeof metadataScanner?.refreshLiveItem !== 'function') {
      throw new TypeError('Library poster maintenance requires user-root children and live metadata refresh.');
    }
    Object.assign(this, { host, metadataScanner, logger, name: 'CollectionPosterVerify' });
  }

  async run({ signal, reportProgress = () => {} }: PosterScanControls = {}) {
    const root = await this.host.getUserRootFolder();
    // SQL owns the complete captured membership and exact entity slots.
    // Read each captured slot after the preceding refresh: a provider can
    // mutate the next sibling even when both belong to the same capture page.
    await this.host.withChildSnapshot(root, async libraries => {
      const count = await libraries.count();
      for (let ordinal = 1n; ordinal <= count; ordinal++) {
        await libraries.withItemAtOrdinal(ordinal, async item => {
          signal?.throwIfAborted();
          const library = item!;
          // HasImage observes the relationship even for an absent file or path.
          if (!library.ImageInfos!.some(primaryImage)) {
            this.logger.debug?.(`Library ${library.Name ?? ''} is missing a primary image. Refreshing metadata.`);
            await this.metadataScanner.refreshLiveItem(library, { signal });
          }
          reportProgress(Number(ordinal) / Number(count) * 100);
        });
      }
      reportProgress(100);
    }, { includeItemTypes: collectionTypes });
  }
}
