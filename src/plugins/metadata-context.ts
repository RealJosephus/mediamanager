import { win32 } from 'node:path';
import type { NativeItemEntity } from '../library/native-item-entity-contracts.js';
import type { MediaStreamProjection } from '../library/media-streams.js';
import { imagePathApi } from '../metadata/image-assets.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { validateName } from '../storage/paths.js';

export interface PluginMetadataContext {
  readonly item: Readonly<Pick<NativeItemEntity, 'Id' | 'Type' | 'Name' | 'ParentId' | 'IsFolder'>>;
  readonly mediaStreams: readonly Readonly<Pick<MediaStreamProjection,
    'Index' | 'Type' | 'Codec' | 'Language' | 'Width' | 'Height' | 'Channels' | 'IsExternal'>>[];
}

export interface PluginImageRequest {
  readonly type: string;
  readonly index: number;
  readonly extension: string;
}

export interface PluginMetadataContribution {
  /** Relative to the containing image folder. Use forward slashes on every platform. */
  extraImagePaths?(request: PluginImageRequest): readonly string[];
}

export interface PluginMetadataContextProvider {
  enrich(input: PluginMetadataContext, options: { signal: AbortSignal }):
    PluginMetadataContribution | void | PromiseLike<PluginMetadataContribution | void>;
}

function copyPaths(folder: string, request: PluginImageRequest, contributions: readonly PluginMetadataContribution[]) {
  const api = imagePathApi(folder);
  const paths = new Map<string, string>();
  for (const contribution of contributions) {
    const copies = contribution.extraImagePaths?.(request);
    if (!Array.isArray(copies)) throw new TypeError('Expected an array of extra image paths.');
    for (const copy of copies) {
      if (typeof copy !== 'string' || api.extname(copy).toLowerCase() !== request.extension.toLowerCase()) {
        throw new TypeError('An extra image copy must use the original file extension.');
      }
      const segments = copy.split('/').map(validateName);
      if (segments.some(part => /[<>:"|?*\x00-\x1f]|[. ]$/u.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) {
        throw new TypeError('An extra image path must contain portable relative names.');
      }
      const filename = api.join(folder, ...segments);
      const key = api === win32 ? ordinalIgnoreCaseKey(filename) : filename;
      if (!paths.has(key)) paths.set(key, filename);
    }
  }
  return [...paths.values()];
}

/** Project only value fields. Each provider sees the same read-only snapshot. */
export async function collectMetadataContributions(item: NativeItemEntity, streams: readonly MediaStreamProjection[],
  providers: readonly PluginMetadataContextProvider[], signal: AbortSignal = new AbortController().signal) {
  const { Id, Type, Name, ParentId, IsFolder } = item;
  const input: PluginMetadataContext = Object.freeze({
    item: Object.freeze({ Id, Type, Name, ParentId, IsFolder }),
    mediaStreams: Object.freeze(streams.map(({ Index, Type, Codec, Language, Width, Height, Channels, IsExternal }) =>
      Object.freeze({ Index, Type, Codec, Language, Width, Height, Channels, IsExternal }))),
  });
  const contributions: PluginMetadataContribution[] = [];
  for (const provider of providers) {
    signal.throwIfAborted();
    const contribution = await provider.enrich(input, { signal });
    signal.throwIfAborted();
    if (contribution?.extraImagePaths) contributions.push(contribution);
  }
  if (!contributions.length) return;
  return ({ type, index, extension, folder }: PluginImageRequest & { folder?: string | null }) => {
    if (!folder) throw new TypeError('An extra image copy requires a containing folder.');
    return copyPaths(folder, Object.freeze({ type, index, extension }), contributions);
  };
}
