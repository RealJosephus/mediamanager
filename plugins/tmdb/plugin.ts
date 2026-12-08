import { TMDB_ID, PROVIDER_NAME, parseTmdbId, providerId, imageLanguages, cleanName, findBestMatch, parentalRating, crewType, namedTmdbTrailers } from './utils.js';
import { addPerson } from '@mediamanager/plugin-sdk/metadata/people';
import { createTelevisionProviders } from './television.js';
import { createCollectionProvider } from './collections.js';
import { createImageProviders } from './images.js';
import { createExternalProviders } from './external.js';
import { createTmdbMissingEpisodeProvider } from './missing-episodes.js';
import { parseMetadataName } from '@mediamanager/plugin-sdk/metadata/naming';
import { firstTmdbId, optionalTmdbText, requiredTmdbFields, tmdbFields, tmdbItems, tmdbNames, tmdbRequestId, tmdbText } from './remote.js';
import type { TmdbFields } from './remote.js';
import type { TmdbClient, TmdbRequestOptions } from './client.js';
import type { ParseTmdbName, TmdbCredit, TmdbLookupInfo } from './provider-types.js';

const ids = (tmdb: unknown, imdb?: unknown): Record<string, string> => ({ Tmdb: String(tmdb), ...(imdb ? { Imdb: String(imdb) } : {}) });
const date = (value: unknown) => value ? String(value) + 'T00:00:00.000Z' : null;
const year = (value: unknown) => value ? Number(tmdbText(value).slice(0, 4)) : null;
const unique = (values: readonly unknown[]) => [...new Map(values.flatMap(value => {
  const text = optionalTmdbText(value)?.trim();
  return text ? [[text.toLowerCase(), text] as const] : [];
})).values()];

function credits(remote: TmdbFields, client: TmdbClient): TmdbCredit[] {
  const config = client.configuration; const people: TmdbCredit[] = [];
  // Movie and season limit billing before skipping blank names; shared MapCast has a different order.
  const cast = tmdbItems(remote.cast).filter(entry => !config.HideMissingCastMembers || requiredTmdbFields(entry, 'profile_path').profile_path)
    .sort((a, b) => Number(requiredTmdbFields(a, 'order').order ?? -Infinity) - Number(requiredTmdbFields(b, 'order').order ?? -Infinity))
    .slice(0, Math.max(0, config.MaxCastMembers));
  for (const value of cast) {
    const actor = requiredTmdbFields(value, 'name');
    const name = optionalTmdbText(actor.name);
    if (name?.trim()) addPerson(people, { Name: name, Role: optionalTmdbText(actor.character)?.trim() ?? '', Type: 'Actor',
      SortOrder: actor.order ?? null, ImageUrl: client.imageUrl(actor.profile_path, config.ProfileSize), ProviderIds: Number(actor.id) > 0 ? ids(actor.id) : {} });
  }
  const crew = tmdbItems(remote.crew).map((value) => ({ entry: requiredTmdbFields(value, 'department'), type: crewType(value) })).filter(({ type }) => type !== 'Unknown')
    .filter(({ entry }) => !config.HideMissingCrewMembers || entry.profile_path).slice(0, Math.max(0, config.MaxCrewMembers));
  for (const { entry, type } of crew) {
    const name = optionalTmdbText(entry.name);
    if (name?.trim()) addPerson(people, { Name: name, Role: optionalTmdbText(entry.job)?.trim() ?? '', Type: type,
      ImageUrl: client.imageUrl(entry.profile_path, config.ProfileSize), ProviderIds: Number(entry.id) > 0 ? ids(entry.id) : {} });
  }
  return people;
}

export function createTmdbPlugin({ client, lifecycle, parseName = parseMetadataName }: {
  client: TmdbClient;
  lifecycle?: Parameters<typeof createTmdbMissingEpisodeProvider>[1];
  parseName?: ParseTmdbName;
}) {
  const movieSearch = async (info: TmdbLookupInfo, options: TmdbRequestOptions = {}) => {
    const language = info.MetadataLanguage; const country = info.MetadataCountryCode; const imageLanguage = imageLanguages(language, country);
    const map = (value: unknown) => {
      const movie = requiredTmdbFields(value, 'title');
      return { Name: movie.title ?? movie.original_title, SearchProviderName: PROVIDER_NAME, ImageUrl: client.imageUrl(movie.poster_path, client.configuration.PosterSize),
        Overview: movie.overview, PremiereDate: date(movie.release_date), ProductionYear: year(movie.release_date), ProviderIds: ids(movie.id) };
    };
    const id = parseTmdbId(providerId(info.ProviderIds, 'Tmdb'));
    if (id) {
      const value = await client.movie(id, language, imageLanguage, country, options);
      if (value) { const movie = tmdbFields(value); return [{ ...map(movie), ProviderIds: ids(movie.id, movie.imdb_id) }]; }
    }
    let movies: unknown;
    // The source search entry point passes its image-language list to Find, unlike GetMetadata.
    const imdb = providerId(info.ProviderIds, 'Imdb'), tvdb = providerId(info.ProviderIds, 'Tvdb');
    if (imdb) movies = tmdbFields(await client.find(imdb, 'imdb_id', imageLanguage, country, options)).movie_results;
    if (movies == null && tvdb) movies = tmdbFields(await client.find(tvdb, 'tvdb_id', imageLanguage, country, options)).movie_results;
    if (movies == null) movies = await client.search('Movie', info.Name, info.Year ?? 0, language, country, options);
    return tmdbItems(movies).map(map);
  };
  const movieMetadata = async (info: TmdbLookupInfo, options: TmdbRequestOptions = {}) => {
    const language = info.MetadataLanguage; const country = info.MetadataCountryCode;
    let id: unknown = parseTmdbId(providerId(info.ProviderIds, 'Tmdb'));
    const imdb = providerId(info.ProviderIds, 'Imdb');
    if (!id && !imdb) {
      if (!parseName) throw new Error('Movie name identification requires the host baseline ParseName implementation.');
      const parsed = parseName(info.Name); const searchYear = info.Year ?? parsed.Year ?? 0;
      const results = tmdbItems(await client.search('Movie', cleanName(parsed.Name), searchYear, language, country, options));
      id = tmdbFields(findBestMatch(results, parsed.Name, searchYear)).id;
    }
    if (!id && imdb) id = firstTmdbId(tmdbFields(await client.find(imdb, 'imdb_id', language, country, options)).movie_results);
    if (!id) return { HasMetadata: false };
    const value = await client.movie(tmdbRequestId(id), language, imageLanguages(language, country), country, options);
    if (!value) return { HasMetadata: false };
    const remote = tmdbFields(value);
    const item: { Type: 'Movie'; ProviderIds: Record<string, string>; [key: string]: unknown } = {
      Type: 'Movie', Name: remote.title ?? remote.original_title, OriginalTitle: remote.original_title,
      Overview: optionalTmdbText(remote.overview)?.replaceAll('\n\n', '\n'), Tagline: remote.tagline, ProductionLocations: tmdbNames(remote.production_countries),
      ProviderIds: ids(id, remote.imdb_id), CommunityRating: Math.fround(Number(remote.vote_average ?? 0)), PremiereDate: date(remote.release_date), ProductionYear: year(remote.release_date),
      Studios: unique(tmdbNames(remote.production_companies)), Genres: unique(tmdbNames(remote.genres)), Tags: unique(tmdbNames(tmdbFields(remote.keywords).keywords)) };
    if (remote.belongs_to_collection) {
      const collection = tmdbFields(remote.belongs_to_collection);
      item.ProviderIds.TmdbCollection = String(collection.id);
      item.TmdbCollectionName = collection.name;
    }
    const releases = tmdbItems(tmdbFields(remote.releases).countries).map(entry => requiredTmdbFields(entry, 'certification'))
      .filter(entry => optionalTmdbText(entry.certification)?.trim());
    const regional = country ? releases.find(entry => optionalTmdbText(entry.iso_3166_1)?.toLowerCase() === country.toLowerCase()) : null;
    const us = releases.find(entry => optionalTmdbText(entry.iso_3166_1)?.toLowerCase() === 'us');
    if (regional) item.OfficialRating = parentalRating(country, optionalTmdbText(regional.certification)); else if (us) item.OfficialRating = us.certification;
    const videos = tmdbFields(remote.videos).results;
    if (videos) item.RemoteTrailers = namedTmdbTrailers(videos);
    if (remote.original_language) item.OriginalLanguage = remote.original_language;
    return { HasMetadata: true, ResultLanguage: language, Item: item, People: credits(tmdbFields(remote.credits), client) };
  };
  const personMetadata = async (info: TmdbLookupInfo, options: TmdbRequestOptions = {}) => {
    let id: unknown = parseTmdbId(providerId(info.ProviderIds, 'Tmdb'));
    if (!id) id = firstTmdbId(await client.search('Person', info.Name, null, null, null, options));
    const result = { HasMetadata: false, ResultLanguage: info.MetadataLanguage };
    if (!id) return result;
    const value = await client.person(tmdbRequestId(id), info.MetadataLanguage, info.MetadataCountryCode, options); if (!value) return result;
    const person = tmdbFields(value);
    return { ...result, HasMetadata: true, Item: { Type: 'Person', Name: info.Name, HomePageUrl: person.homepage, Overview: person.biography, PremiereDate: date(person.birthday), EndDate: date(person.deathday), ...(optionalTmdbText(person.place_of_birth)?.trim() ? { ProductionLocations: [person.place_of_birth] } : {}), ProviderIds: ids(person.id, person.imdb_id) } };
  };
  const personSearch = async (info: TmdbLookupInfo, options: TmdbRequestOptions = {}) => {
    const id = parseTmdbId(providerId(info.ProviderIds, 'Tmdb'));
    if (id) {
      const value = await client.person(id, info.MetadataLanguage, info.MetadataCountryCode, options);
      if (value) {
        const person = tmdbFields(value);
        const profile = tmdbFields(tmdbFields(tmdbFields(person.images).profiles)[0]);
        return [{ Name: person.name, SearchProviderName: PROVIDER_NAME, Overview: person.biography, ImageUrl: client.imageUrl(profile.file_path, client.configuration.ProfileSize), ProviderIds: ids(person.id, tmdbFields(person.external_ids).imdb_id) }];
      }
    }
    return tmdbItems(await client.search('Person', info.Name, null, null, null, options)).map(value => {
      const person = requiredTmdbFields(value, 'name');
      return { Name: person.name, SearchProviderName: PROVIDER_NAME, ImageUrl: client.imageUrl(person.profile_path, client.configuration.ProfileSize), ProviderIds: ids(person.id) };
    });
  };
  const seasonMetadata = async (info: TmdbLookupInfo, options: TmdbRequestOptions = {}) => {
    const result = { HasMetadata: false, ResultLanguage: info.MetadataLanguage }; const id = parseTmdbId(providerId(info.SeriesProviderIds, 'Tmdb'));
    if (id == null || info.IndexNumber == null) return result;
    const value = await client.season(id, info.IndexNumber, info.MetadataLanguage, imageLanguages(info.MetadataLanguage, info.MetadataCountryCode), info.MetadataCountryCode, options);
    if (!value) return result;
    const remote = tmdbFields(value);
    const item: { Type: 'Season'; ProviderIds: Record<string, string>; [key: string]: unknown } = {
      Type: 'Season', IndexNumber: info.IndexNumber, Overview: remote.overview, PremiereDate: date(remote.air_date), ProductionYear: year(remote.air_date), ProviderIds: {} };
    if (client.configuration.ImportSeasonName) item.Name = remote.name;
    if (remote.id != null) item.ProviderIds.Tmdb = String(remote.id);
    const external = tmdbFields(remote.external_ids);
    if (external.tvdb_id != null) item.ProviderIds.Tvdb = String(external.tvdb_id);
    return { ...result, HasMetadata: true, Item: item, People: credits(tmdbFields(remote.credits), client) };
  };
  return { id: TMDB_ID, name: 'TMDb', configurationFile: 'Jellyfin.Plugin.Tmdb.xml', configuration: client.configuration,
    providers: [
      { id: 'TmdbMovieProvider' as const, name: PROVIDER_NAME, kind: 'remote' as const, itemTypes: ['Movie'], order: 1, getMetadata: movieMetadata, search: movieSearch },
      { id: 'TmdbPersonProvider' as const, name: PROVIDER_NAME, kind: 'remote' as const, itemTypes: ['Person'], getMetadata: personMetadata, search: personSearch },
      { id: 'TmdbSeasonProvider' as const, name: PROVIDER_NAME, kind: 'remote' as const, itemTypes: ['Season'], getMetadata: seasonMetadata, search: async () => [] },
      ...createTelevisionProviders({ client, parseName }),
      createTmdbMissingEpisodeProvider(client, lifecycle),
      createCollectionProvider({ client, parseName }),
      ...createImageProviders(client),
      ...createExternalProviders(),
    ].map((provider) => {
      const withDefaults = provider.kind === 'remote' || provider.kind === 'image'
        ? { ...provider, defaultEnabledFor: (type: string, kind: 'metadata' | 'image') => !['Season', 'Episode', 'MusicVideo'].includes(type) && (kind !== 'image' || type !== 'Series') }
        : provider;
      return withDefaults.kind === 'remote'
        ? { ...withDefaults, getImageResponse: (url: string, options: TmdbRequestOptions = {}) => client.imageResponse(url, { signal: options.signal }) }
        : withDefaults;
    }),
  };
}
