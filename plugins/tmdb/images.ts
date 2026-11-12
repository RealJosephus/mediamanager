import { PROVIDER_NAME, parseTmdbId, providerId } from './utils.js';
import { firstTmdbId, tmdbFields, tmdbItems, tmdbRequestId } from './remote.js';
import type { TmdbClient, TmdbRequestOptions } from './client.js';
import type { TmdbImageKind } from './configuration.js';
import type { TmdbLookupInfo } from './provider-types.js';

export function createImageProviders(client: TmdbClient) {
  const definitions: readonly (readonly [string, string[], number, string[]])[] = [
    ['Movie', ['Movie', 'Trailer'], 0, ['Primary', 'Backdrop', 'Logo', 'Thumb']],
    ['Series', ['Series'], 2, ['Primary', 'Backdrop', 'Logo', 'Thumb']],
    ['Season', ['Season'], 1, ['Primary']], ['Episode', ['Episode'], 1, ['Primary']],
    ['Person', ['Person'], 0, ['Primary']], ['BoxSet', ['BoxSet'], 0, ['Primary', 'Backdrop', 'Thumb']],
  ];
  return definitions.map(([type, itemTypes, order, imageTypes]) => ({
    id: `Tmdb${type}ImageProvider` as const, name: PROVIDER_NAME, kind: 'image' as const, imageSource: 'remote' as const, itemTypes, order, imageTypes,
    async getImages(item: TmdbLookupInfo, options: TmdbRequestOptions = {}) {
      const language = item.MetadataLanguage; const country = item.MetadataCountryCode;
      const id = parseTmdbId(providerId(item.ProviderIds, 'Tmdb'));
      let remote: unknown;
      if (type === 'Movie') {
        const imdb = providerId(item.ProviderIds, 'Imdb');
        const found = !id && imdb ? firstTmdbId(tmdbFields(await client.find(imdb, 'imdb_id', language, country, options)).movie_results) : id;
        if (Number(found) > 0) remote = await client.movie(tmdbRequestId(found), null, null, null, options);
      } else if (type === 'Series') {
        if (id) remote = await client.series(id, null, null, null, options);
      } else if (type === 'BoxSet') {
        if (id) remote = await client.collection(id, null, null, null, options);
      } else if (type === 'Person') {
        if (id) remote = await client.person(id, language, country, options);
      } else {
        const seriesId = parseTmdbId(providerId(item.SeriesProviderIds, 'Tmdb'));
        if (seriesId == null || item.IndexNumber == null) return [];
        remote = type === 'Season' ? await client.season(seriesId, item.IndexNumber, null, null, null, options)
          : await client.episode(seriesId, item.ParentIndexNumber ?? 1, item.IndexNumber, item.SeriesDisplayOrder, null, null, null,
            { ...options, episodeGroupId: providerId(item.SeriesProviderIds, 'TmdbEpisodeGroup') });
      }
      const images = tmdbFields(remote).images;
      if (!images) return [];
      const groups: readonly (readonly [string, TmdbImageKind])[] = type === 'Person' ? [['profiles', 'Profile']] : type === 'Episode' ? [['stills', 'Still']]
        : type === 'Season' ? [['posters', 'Poster']] : [['posters', 'Poster'], ['backdrops', 'Backdrop'], ...(type === 'BoxSet' ? [] : [['logos', 'Logo'] as const])];
      return groups.flatMap(([key, kind]) => client.convertImages(tmdbItems(tmdbFields(images)[key]), kind, language));
    },
    getImageResponse: (url: string, options: TmdbRequestOptions = {}) => client.imageResponse(url, { signal: options.signal }),
  }));
}
