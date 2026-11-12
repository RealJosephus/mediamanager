import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';
import type { NativeProviderIds } from '../../src/library/native-item-entity-contracts.js';
import type { MetadataExistingImageRow } from '../../src/metadata/images.js';
import type { MetadataEventItem } from '../../src/metadata/update-host.js';

export interface PeopleImageFixtureOptions {
  name: string;
  caseSensitive?: boolean;
  normalized?: boolean;
  nfoBlock?: boolean;
  nfoText?: string;
  unsupported?: boolean;
  existing?: { Name: string; ProviderIds?: NativeProviderIds; primary?: string }[];
  directoryFailure?: string;
  cancelled?: boolean;
  dimensionFailure?: boolean;
  dimensions?: { Width: number; Height: number };
  blurFailure?: boolean;
  failureAt?: number;
  imageFailureAt?: number;
  failure?: string;
  cancelOnAdded?: boolean;
  eventThrows?: boolean;
}

export interface PeopleFileObservation {
  name: string;
  exception?: unknown;
  signalAborted?: boolean;
  calls: readonly { action: string; item?: object }[];
  files: readonly { Path: string; text?: string | null }[];
}

/** Observe the native image save boundary. */
export function installPeopleImageSaveProbe<Result>(
  fixture: Awaited<ReturnType<typeof import('./children-fixture.ts').setupChildrenFixture>>,
  sample: Pick<PeopleImageFixtureOptions, 'imageFailureAt'>, calls: { action: string; item?: Result }[],
  projection: (item: MetadataEventItem, images: readonly MetadataExistingImageRow[]) => Result,
) {
  const images = fixture.host.images;
  const updateImages = images.updateImages.bind(images);
  const query = fixture.database.client.query.bind(fixture.database.client);
  let saves = 0, failInsert = false;
  images.updateImages = (loaded, values, options = {}) => updateImages(loaded, values, {
    ...options,
    ...(options.persistImages ? {
      persistImages: async (current) => {
        calls.push({ action: 'images', item: projection(loaded.item, current) });
        failInsert = ++saves === sample.imageFailureAt;
        try { return await options.persistImages!(current); }
        finally { failInsert = false; }
      },
    } : {}),
  });
  fixture.database.client.query = <Row extends object>(...args: PostgresQueryArguments) => {
    const statement = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
    if (failInsert && /\bINSERT INTO\s+(?:"[^"]+"\.)?"BaseItemImageInfos"(?:\s|$)/u.test(statement)) {
      throw Object.assign(new Error('Injected image insert failure'), { code: 'image-insert-failure' });
    }
    return query<Row>(...args);
  };
}
