import { lowerInvariant, md5Guid } from '../core/identity.js';
import { decodeNativeText } from '../core/native-text.js';
import { failureProperty } from '../core/operation-failure.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { libraryError } from '../library/records.js';
import { lyricLibraryOptions, writeLyricBytes } from './mutations.js';
import { maximumLyricBytes, parseLyrics } from './parser.js';
import type { LyricExtension, LyricProviderRequest, LyricResponse } from './contract.js';
import type { LyricItem, LyricLogger, LyricMutationService, LyricSignalOptions, LyricDownloadOptions } from './mutations.js';
import type { ParsedLyrics } from './parser.js';

export interface LyricProviderService {
  providers(): readonly LyricExtension[];
  logger?: LyricLogger;
}
export interface LyricSearchOptions extends LyricSignalOptions {
  isAutomated?: boolean;
  libraryOptions?: { DisabledLyricFetchers?: readonly (string | null)[] | null; LyricFetcherOrder?: readonly (string | null)[] | null };
}
export interface RemoteLyricResult { Id: string; ProviderName: string; Lyrics: ParsedLyrics }

export const lyricProviderId = (name: string) => md5Guid(lowerInvariant(name));
const enabledProviders = (service: LyricProviderService) => service.providers().toSorted((a, b) => (a.order ?? 0) - (b.order ?? 0));
const parse = (response: LyricResponse | null) => {
  if (response === null) return null;
  if (response.bytes.byteLength > maximumLyricBytes) {
    throw libraryError(413, 'The lyric file exceeds the maximum supported size.');
  }
  return parseLyrics('lyric.' + response.format, decodeNativeText(response.bytes));
};
const copiedNames = (value: readonly (string | null)[] | null | undefined) => value == null ? value : [...value];

export async function searchRemoteLyrics(service: LyricProviderService, item: LyricItem,
  { signal, isAutomated = false, libraryOptions = {} }: LyricSearchOptions = {}) {
  signal?.throwIfAborted();
  const disabled = libraryOptions.DisabledLyricFetchers ?? [], order = libraryOptions.LyricFetcherOrder ?? [];
  const rank = (provider: LyricExtension) => {
    const position = order.findIndex(name => ordinalIgnoreCaseEquals(name, provider.name));
    return position >= 0 ? position : Infinity;
  };
  const providers = enabledProviders(service).filter(provider => !disabled.some(name => ordinalIgnoreCaseEquals(name, provider.name)))
    .sort((a, b) => rank(a) - rank(b));
  const results = await Promise.all(providers.map(async provider => {
    try {
      const request: LyricProviderRequest = { mediaPath: item.Path, songName: item.Name, albumName: item.Album,
        albumArtistsNames: copiedNames(item.AlbumArtists), artistNames: copiedNames(item.Artists),
        duration: item.RunTimeTicks, isAutomated, providerIds: new Map() };
      const id = lyricProviderId(provider.name), results = await provider.search(request, { signal }), parsed: RemoteLyricResult[] = [];
      for (const entry of results) {
        const lyrics = parse(entry.lyrics);
        if (lyrics === null) continue;
        lyrics.Metadata = entry.metadata;
        parsed.push({ Id: id + '_' + entry.id, ProviderName: entry.providerName, Lyrics: lyrics });
      }
      return parsed;
    } catch (error) {
      if (signal?.aborted || failureProperty(error, 'name') === 'AbortError') throw error;
      try { void Promise.resolve(service.logger?.error?.(error, 'Error downloading lyrics from ' + provider.name)).catch(() => {}); } catch { }
      return [];
    }
  }));
  return results.flat();
}

function selectedProvider(service: LyricProviderService, id: string) {
  const split = id.indexOf('_'), prefix = split < 0 ? id : id.slice(0, split);
  const lowerPrefix = lowerInvariant(prefix);
  return { provider: enabledProviders(service).find(provider => lowerInvariant(lyricProviderId(provider.name)) === lowerPrefix),
    id: split < 0 ? id : id.slice(split + 1) };
}

export async function readRemoteLyrics(service: LyricProviderService, lyricId: string, { signal }: LyricSignalOptions = {}) {
  signal?.throwIfAborted();
  const { provider, id } = selectedProvider(service, lyricId);
  if (!provider) return null;
  return parse(await provider.getLyrics(id, { signal }));
}

export async function downloadRemoteLyrics(service: LyricProviderService & LyricMutationService, item: LyricItem, lyricId: string,
  { signal, commit, onlyIfMissing }: LyricDownloadOptions = {}) {
  signal?.throwIfAborted();
  const options = await lyricLibraryOptions(service, item), { provider, id } = selectedProvider(service, lyricId);
  if (!provider) return null;
  const response = await provider.getLyrics(id, { signal });
  if (response === null) return null;
  const parsed = parse(response);
  if (parsed === null) return null;
  const save = () => writeLyricBytes(service, item, response.format, response.bytes, options, { signal, onlyIfMissing });
  await (commit ? commit(save) : save());
  return parsed;
}
