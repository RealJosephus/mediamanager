import { PROVIDER_NAME, parseTmdbId, providerId, imageLanguages, cleanName } from './utils.js';
import { firstTmdbId, requiredTmdbFields, tmdbFields, tmdbItems, tmdbRequestId } from './remote.js';
import type { TmdbClient, TmdbRequestOptions } from './client.js';
import type { ParseTmdbName, TmdbLookupInfo } from './provider-types.js';

export function createCollectionProvider({ client, parseName }: { client: TmdbClient; parseName?: ParseTmdbName }) {
  const search = async (info: TmdbLookupInfo, options: TmdbRequestOptions = {}) => {
    const id = parseTmdbId(providerId(info.ProviderIds, 'Tmdb'));
    const map = (value: unknown): { Name: unknown; SearchProviderName: string; ImageUrl?: string | null; ProviderIds: { Tmdb: string } } => {
      const remote = requiredTmdbFields(value, 'name');
      return { Name: remote.name, SearchProviderName: PROVIDER_NAME,
        ImageUrl: client.imageUrl(remote.poster_path, client.configuration.PosterSize), ProviderIds: { Tmdb: String(remote.id) } };
    };
    if (id) {
      const remote = await client.collection(id, info.MetadataLanguage, imageLanguages(info.MetadataLanguage, info.MetadataCountryCode), info.MetadataCountryCode, options);
      if (!remote) return [];
      const result = map(remote); if (tmdbFields(remote).images == null) delete result.ImageUrl;
      return [result];
    }
    return tmdbItems(await client.search('BoxSet', info.Name, null, info.MetadataLanguage, info.MetadataCountryCode, options)).map(map);
  };
  const getMetadata = async (info: TmdbLookupInfo, options: TmdbRequestOptions = {}) => {
    let id: unknown = parseTmdbId(providerId(info.ProviderIds, 'Tmdb'));
    if (!id) {
      if (!parseName) throw new Error('Collection name identification requires the host baseline ParseName implementation.');
      id = firstTmdbId(await client.search('BoxSet', cleanName(parseName(info.Name).Name), null, info.MetadataLanguage, info.MetadataCountryCode, options));
    }
    const result = { HasMetadata: false, ResultLanguage: info.MetadataLanguage };
    if (!(Number(id) > 0)) return result;
    const value = await client.collection(tmdbRequestId(id), info.MetadataLanguage, imageLanguages(info.MetadataLanguage, info.MetadataCountryCode), info.MetadataCountryCode, options);
    if (!value) return result;
    const remote = tmdbFields(value);
    return { ...result, HasMetadata: true, Item: { Type: 'BoxSet', Name: remote.name, Overview: remote.overview, ProviderIds: { Tmdb: String(remote.id) } } };
  };
  return { id: 'TmdbBoxSetProvider' as const, name: PROVIDER_NAME, kind: 'remote' as const, itemTypes: ['BoxSet'], search, getMetadata };
}
