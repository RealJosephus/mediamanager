import { lowerInvariant, md5Guid } from '../core/identity.js';
import { loadLocalizationData } from '../core/localization-data.js';
import { withNativeFloats } from '../core/json.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { failureProperty } from '../core/operation-failure.js';
import type { ExactInteger } from '../storage/range.js';

const subtitleTypes: ReadonlySet<unknown> = new Set(['Movie', 'Episode']);
const resultFields = ['ThreeLetterISOLanguageName', 'Name', 'Format', 'Author', 'Comment', 'DateCreated',
  'CommunityRating', 'FrameRate', 'DownloadCount', 'IsHashMatch', 'AiTranslated', 'MachineTranslated', 'Forced', 'HearingImpaired'] as const;
const providerId = (name: string) => md5Guid(lowerInvariant(name));
export const subtitleSignalPositions = Object.freeze({ search: 1, getSubtitles: 1 });

export type SubtitleSearchResult = { id: string } & Partial<Record<typeof resultFields[number], unknown>>;
export interface SubtitleResponse {
  bytes: Uint8Array;
  format: string;
  language: string;
  forced?: boolean;
  hearingImpaired?: boolean;
}

export interface SubtitleSearchItem {
  Type?: string | null;
  VideoType?: string | null;
  Name?: string | null;
  IndexNumber?: number | null;
  IndexNumberEnd?: number | null;
  ParentIndexNumber?: number | null;
  ProductionYear?: number | null;
  Path?: string | null;
  ProviderIds?: ReadonlyMap<string, unknown> | Readonly<Record<string, unknown>> | null;
  RunTimeTicks?: ExactInteger | null;
  SeriesName?: string | null;
}

interface SubtitleSearchInput {
  language?: string | null;
  isPerfectMatch?: boolean;
  isAutomated?: boolean;
}

export interface SubtitleSearchRequest {
  ContentType: string;
  Name?: string | null;
  Language?: string | null;
  TwoLetterISOLanguageName?: string | null;
  IndexNumber?: number | null;
  ParentIndexNumber?: number | null;
  ProductionYear?: number | null;
  MediaPath?: string | null;
  ProviderIds: Record<string, unknown>;
  RuntimeTicks?: ExactInteger | null;
  IsPerfectMatch: boolean;
  IsAutomated: boolean;
  IndexNumberEnd?: number | null;
  SeriesName?: string | null;
}

export interface SubtitleExtension {
  name: string;
  supportedMediaTypes: readonly string[];
  order?: number | null;
  search(input: SubtitleSearchRequest, options: { signal?: AbortSignal }): readonly SubtitleSearchResult[] | PromiseLike<readonly SubtitleSearchResult[]>;
  getSubtitles(id: string, options: { signal?: AbortSignal }): SubtitleResponse | PromiseLike<SubtitleResponse>;
}

export function validateSubtitleExtension(provider: unknown): asserts provider is SubtitleExtension {
  const name = failureProperty(provider, 'name'), order = failureProperty(provider, 'order');
  const mediaTypes = failureProperty(provider, 'supportedMediaTypes');
  if (typeof name !== 'string' || !name.trim() || typeof failureProperty(provider, 'search') !== 'function'
    || typeof failureProperty(provider, 'getSubtitles') !== 'function'
    || !Array.isArray(mediaTypes) || !mediaTypes.every((type: unknown) => subtitleTypes.has(type))
    || order != null && (typeof order !== 'number' || !Number.isInteger(order) || order < -2147483648 || order > 2147483647)) {
    throw new TypeError('A subtitle extension requires a name, supported media types, search and getSubtitles.');
  }
}

export function copySubtitleProviderResult(method: 'search', result: unknown): SubtitleSearchResult[];
export function copySubtitleProviderResult(method: 'getSubtitles', result: unknown): SubtitleResponse;
export function copySubtitleProviderResult(method: keyof typeof subtitleSignalPositions, result: unknown): SubtitleSearchResult[] | SubtitleResponse;
export function copySubtitleProviderResult(method: string, result: unknown): SubtitleSearchResult[] | SubtitleResponse {
  if (method === 'search') {
    if (!Array.isArray(result)) throw new TypeError('Subtitle search must return an array.');
    const seen = new Set<string>();
    return result.map((entry: unknown) => {
      const id = failureProperty(entry, 'id');
      if (typeof id !== 'string' || !id) throw new TypeError('A subtitle search result requires an identifier.');
      if (seen.has(id)) throw new TypeError('Duplicate subtitle search result identifier.');
      seen.add(id);
      return { id, ...structuredClone(Object.fromEntries(resultFields
        .filter(field => failureProperty(entry, field) != null).map(field => [field, failureProperty(entry, field)]))) };
    });
  }
  const bytes = failureProperty(result, 'bytes'), format = failureProperty(result, 'format'), language = failureProperty(result, 'language');
  if (!(bytes instanceof Uint8Array) || typeof format !== 'string' || typeof language !== 'string') {
    throw new TypeError('A subtitle response requires detached bytes, a format and a language.');
  }
  return { bytes: Buffer.from(bytes), format, language,
    forced: failureProperty(result, 'forced') === true, hearingImpaired: failureProperty(result, 'hearingImpaired') === true };
}

export async function searchRemoteSubtitles(providers: readonly SubtitleExtension[], item: SubtitleSearchItem, input: SubtitleSearchInput,
  options: { DisabledSubtitleFetchers?: readonly (string | null)[] | null; SubtitleFetcherOrder?: readonly (string | null)[] | null },
  { signal, onError }: { signal?: AbortSignal; onError(error: unknown): unknown }) {
  signal?.throwIfAborted();
  const contentType = item.Type;
  if (contentType == null || !subtitleTypes.has(contentType) || item.VideoType != null && item.VideoType !== 'VideoFile') return [];
  // Jellyfin's item search starts with an empty fetcher policy. Only the
  // automatic downloader applies library preferences and stops on a match.
  const policy = input.isAutomated ? options : {};
  const disabled = policy.DisabledSubtitleFetchers ?? [], configuredOrder = policy.SubtitleFetcherOrder ?? [];
  const order = (provider: SubtitleExtension) => {
    const index = configuredOrder.indexOf(provider.name);
    return index < 0 ? Infinity : index;
  };
  const eligible = providers.filter(provider => provider.supportedMediaTypes.includes(contentType)
    && !disabled.some(name => ordinalIgnoreCaseEquals(name, provider.name)))
    .sort((left, right) => (order(left) - order(right) || 0) || (left.order ?? 0) - (right.order ?? 0));
  if (!eligible.length) return [];
  const localization = await loadLocalizationData();
  const request: SubtitleSearchRequest = {
    ContentType: contentType, Name: item.Name, Language: input.language,
    TwoLetterISOLanguageName: localization.findLanguage(input.language)?.TwoLetterISOLanguageName,
    IndexNumber: item.IndexNumber, ParentIndexNumber: item.ParentIndexNumber, ProductionYear: item.ProductionYear,
    MediaPath: item.Path, ProviderIds: item.ProviderIds instanceof Map ? Object.fromEntries(item.ProviderIds) : { ...item.ProviderIds },
    RuntimeTicks: item.RunTimeTicks, IsPerfectMatch: input.isPerfectMatch ?? false, IsAutomated: input.isAutomated ?? false,
    ...(item.Type === 'Episode' ? { IndexNumberEnd: item.IndexNumberEnd, SeriesName: item.SeriesName } : {}),
  };
  const search = async (provider: SubtitleExtension) => {
    signal?.throwIfAborted();
    try {
      const found = await provider.search({ ...request, ProviderIds: { ...request.ProviderIds } }, { signal });
      signal?.throwIfAborted();
      return found.map(({ id, ...entry }) => withNativeFloats({
        ...entry, Id: providerId(provider.name) + '_' + id, ProviderName: provider.name,
      }, ['CommunityRating', 'FrameRate']));
    } catch (error) {
      signal?.throwIfAborted();
      onError(error);
      return [];
    }
  };
  if (!input.isAutomated) return (await Promise.all(eligible.map(search))).flat();
  for (const provider of eligible) {
    const results = await search(provider);
    if (results.length) return results;
  }
  return [];
}

export function readRemoteSubtitle(providers: readonly SubtitleExtension[], identifier: string, signal?: AbortSignal) {
  const separator = identifier.indexOf('_');
  const key = separator < 0 ? identifier : identifier.slice(0, separator);
  const provider = providers.find(entry => providerId(entry.name) === key);
  if (!provider) throw new Error('The subtitle provider was not found.');
  return provider.getSubtitles(identifier.slice(separator + 1), { signal });
}
