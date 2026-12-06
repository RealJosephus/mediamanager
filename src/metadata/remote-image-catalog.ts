import { orderRemoteImages } from './images.js';
import { clrTrim } from './whitespace.js';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { failureProperty } from '../core/operation-failure.js';
import type { MetadataLogger } from './contracts.js';
import type { MetadataDiscoveryItem, MetadataProvider, MetadataRegistry } from './registry.js';

const imageFields = ['ProviderName', 'Url', 'ThumbnailUrl', 'Height', 'Width', 'CommunityRating', 'VoteCount', 'Language', 'Type', 'RatingType'];
type RemoteImageType = string | number;
export interface RemoteMetadataImage {
  ProviderName?: string | null;
  Url?: string | null;
  ThumbnailUrl?: string | null;
  Height?: number | null;
  Width?: number | null;
  CommunityRating?: number | null;
  VoteCount?: number | null;
  Language?: string | null;
  Type?: RemoteImageType | null;
  RatingType?: string | number | null;
}
interface ImageCatalogItem extends MetadataDiscoveryItem { MetadataLanguage?: string | null }
export interface MetadataImageProvider extends MetadataProvider {
  imageTypes?: readonly RemoteImageType[] | null;
  imageTypesFor?(item: ImageCatalogItem, context: Record<string, unknown>): readonly RemoteImageType[] | PromiseLike<readonly RemoteImageType[]>;
  getImages?(item: ImageCatalogItem, context: Record<string, unknown>): readonly RemoteMetadataImage[] | null | undefined
    | PromiseLike<readonly RemoteMetadataImage[] | null | undefined>;
}
type ImageCatalogRegistry = Pick<MetadataRegistry<MetadataImageProvider>, 'discover'>;
type ImageDiscovery = NonNullable<Parameters<ImageCatalogRegistry['discover']>[0]>;
export interface ImageCatalogContext extends Pick<ImageDiscovery, 'libraryOptions' | 'globalOptions' | 'isImageFetcherEnabled'> {
  item: ImageCatalogItem;
  context?: object;
}
interface ImageProviderOptions { signal?: AbortSignal; logger: MetadataLogger }
interface RemoteImageQuery extends ImageProviderOptions {
  type?: RemoteImageType | null;
  startIndex?: number;
  limit?: number | null;
  providerName?: string | null;
  includeAllLanguages?: boolean;
}

export async function remoteImageProviders(registry: ImageCatalogRegistry | undefined, loaded: ImageCatalogContext,
  { signal, logger }: ImageProviderOptions) {
  const providers = registry?.discover({ ...loaded, kind: 'image', includeDisabled: true,
    onSupportError: (provider, error) => logger.error(error, `Error checking whether ${provider.name} supports the image item`) }) ?? [];
  return Promise.all(providers.filter(provider => provider.imageSource === 'remote').map(async provider => ({ provider,
    info: { Name: provider.name, SupportedImages: [...(provider.imageTypesFor
      ? await provider.imageTypesFor(loaded.item, { ...loaded.context, signal }) : provider.imageTypes ?? [])] },
  })));
}

export async function listRemoteImages(registry: ImageCatalogRegistry | undefined, loaded: ImageCatalogContext,
  { signal, logger, type, startIndex = 0, limit, providerName, includeAllLanguages }: RemoteImageQuery) {
  const entries = (await remoteImageProviders(registry, loaded, { signal, logger }))
    .filter(({ info }) => type == null || info.SupportedImages.includes(type));
  const language = loaded.item.MetadataLanguage;
  const filterLanguage = !includeAllLanguages && language && clrTrim(language);
  const ordered = await Promise.all(entries.filter(({ provider }) => !providerName || ordinalIgnoreCaseEquals(provider.name, providerName))
    .map(async ({ provider }) => {
      try {
        if (!provider.getImages) throw new TypeError('provider.getImages is not a function');
        const result = await provider.getImages(loaded.item, { ...loaded.context, signal }) ?? [];
        const selected = result.filter(image => (type == null || image.Type === type)
          && (!filterLanguage || !image.Language || !clrTrim(image.Language)
            || ordinalIgnoreCaseEquals(language, image.Language) || ordinalIgnoreCaseEquals('en', image.Language)));
        const sorted: RemoteMetadataImage[] = orderRemoteImages(selected, language);
        return sorted;
      } catch (error) {
        signal?.throwIfAborted();
        if (failureProperty(error, 'name') !== 'AbortError') logger.error(error, `${provider.name} failed while listing remote images`);
        return [];
      }
    }));
  const images = ordered.flat(), available = new Map<string, string>();
  for (const { info } of entries) {
    const key = ordinalIgnoreCaseKey(info.Name);
    if (!available.has(key)) available.set(key, info.Name);
  }
  const end = limit == null ? undefined : Math.max(0, startIndex) + Math.max(0, limit);
  return { TotalRecordCount: images.length, Providers: [...available.values()],
    Images: images.slice(Math.max(0, startIndex), end).map(image => {
      const values: Record<string, unknown> = { ...image, RatingType: image.RatingType ?? 'Score', Type: image.Type ?? 'Primary' };
      return Object.fromEntries(imageFields.filter(name => values[name] != null).map(name => [name, values[name]]));
    }) };
}
