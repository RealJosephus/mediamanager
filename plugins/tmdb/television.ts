import { parseTmdbId, providerId, imageLanguages, cleanName, findBestMatch, parentalRating, mapCast, crewType, isTrailer, namedTmdbTrailers, PROVIDER_NAME } from './utils.js';
import { addPerson } from '@mediamanager/plugin-sdk/metadata/people';
import { trySetProviderId } from '@mediamanager/plugin-sdk/metadata/provider-ids';
import { parseSeriesStatus } from '@mediamanager/plugin-sdk/metadata/television';
import { firstTmdbId, optionalTmdbText, requiredTmdbFields, tmdbFields, tmdbItems, tmdbIterable, tmdbNames, tmdbText } from './remote.js';
import type { TmdbFields } from './remote.js';
import type { TmdbClient, TmdbRequestOptions } from './client.js';
import type { ParseTmdbName, TmdbCredit, TmdbLookupInfo } from './provider-types.js';

const year = (value: unknown) => value ? Number(tmdbText(value).slice(0, 4)) : null;
// TMDbLib dates are unspecified DateTimes. The providers explicitly convert selected dates from local time.
const date = (value: unknown, local = false): string | null => {
  if (!value) return null;
  if (!local) return String(value) + 'T00:00:00';
  const parsed = new Date(String(value) + 'T00:00:00');
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
};
const putIds = (item: { ProviderIds: Record<string, string> }, source: unknown = {}) => {
  const ids = requiredTmdbFields(source, 'imdb_id');
  for (const [key, value] of [['Imdb', ids.imdb_id], ['Tvdb', ids.tvdb_id], ['TvRage', ids.tvrage_id]] as const) {
    if (value != null) trySetProviderId(item, key, String(value));
  }
};
const unique = (values: readonly unknown[]) => values.reduce<string[]>((result, value) => {
  const text = optionalTmdbText(value)?.trim();
  if (text && !result.some(entry => entry.toLowerCase() === text.toLowerCase())) result.push(text);
  return result;
}, []);

function addCrew(people: TmdbCredit[], crew: unknown, client: TmdbClient): void {
  const config = client.configuration;
  for (const entry of tmdbItems(crew).map(value => ({ member: requiredTmdbFields(value, 'department'), type: crewType(value) }))
    .filter(({ type, member }) => type !== 'Unknown' && (!config.HideMissingCrewMembers || member.profile_path))
    .slice(0, Math.max(0, config.MaxCrewMembers))) {
    const member = entry.member;
    const name = optionalTmdbText(member.name)?.trim();
    if (!name) continue;
    addPerson(people, { Name: name, Role: optionalTmdbText(member.job)?.trim() ?? '', Type: entry.type,
      ImageUrl: client.imageUrl(member.profile_path, config.ProfileSize), ProviderIds: Number(member.id) > 0 ? { Tmdb: String(member.id) } : {} });
  }
}

function episodePeople(remote: TmdbFields, client: TmdbClient): TmdbCredit[] {
  const people: TmdbCredit[] = []; const config = client.configuration;
  const credits = tmdbFields(remote.credits);
  for (const [key, type] of [['cast', 'Actor'], ['guest_stars', 'GuestStar']] as const) {
    for (const value of tmdbItems(credits[key]).filter(value => !config.HideMissingCastMembers || requiredTmdbFields(value, 'profile_path').profile_path)
      .sort((a, b) => Number(requiredTmdbFields(a, 'order').order ?? -Infinity) - Number(requiredTmdbFields(b, 'order').order ?? -Infinity))
      .slice(0, Math.max(0, config.MaxCastMembers))) {
      const member = requiredTmdbFields(value, 'name');
      const name = optionalTmdbText(member.name)?.trim();
      if (!name) continue;
      addPerson(people, { Name: name, Role: optionalTmdbText(member.character)?.trim() ?? '', Type: type, SortOrder: member.order ?? null,
        ImageUrl: client.imageUrl(member.profile_path, config.ProfileSize), ProviderIds: Number(member.id) > 0 ? { Tmdb: String(member.id) } : {} });
    }
  }
  addCrew(people, credits.crew, client);
  return people;
}

export function createTelevisionProviders({ client, parseName }: { client: TmdbClient; parseName?: ParseTmdbName }) {
  const seriesSearch = async (info: TmdbLookupInfo, options: TmdbRequestOptions = {}) => {
    const language = info.MetadataLanguage; const country = info.MetadataCountryCode;
    const map = (value: unknown, details = false) => {
      const remote = requiredTmdbFields(value, 'name');
      const result = { Name: remote.name ?? remote.original_name, SearchProviderName: PROVIDER_NAME,
        ImageUrl: client.imageUrl(remote.poster_path, client.configuration.PosterSize), Overview: remote.overview,
        PremiereDate: date(remote.first_air_date, true), ProductionYear: year(remote.first_air_date), ProviderIds: { Tmdb: String(remote.id) } };
      if (details) {
        const external = tmdbFields(remote.external_ids);
        putIds(result, { imdb_id: external.imdb_id, tvdb_id: external.tvdb_id });
      }
      return result;
    };
    const id = parseTmdbId(providerId(info.ProviderIds, 'Tmdb'));
    if (id) { const remote = await client.series(id, language, language, country, options); if (remote) return [map(remote, true)]; }
    for (const [key, source] of [['Imdb', 'imdb_id'], ['Tvdb', 'tvdb_id']] as const) {
      const externalId = providerId(info.ProviderIds, key);
      if (!externalId) continue;
      const results = tmdbFields(await client.find(externalId, source, language, country, options)).tv_results;
      if (results != null) return tmdbItems(results).map(remote => { const result = map(remote); trySetProviderId(result, key, externalId); return result; });
    }
    return tmdbItems(await client.search('Series', info.Name, 0, language, country, options)).map(remote => map(remote));
  };
  const seriesMetadata = async (info: TmdbLookupInfo, options: TmdbRequestOptions = {}) => {
    const language = info.MetadataLanguage; const country = info.MetadataCountryCode;
    let id = providerId(info.ProviderIds, 'Tmdb'); let queriedById = true;
    for (const [key, source] of [['Imdb', 'imdb_id'], ['Tvdb', 'tvdb_id']] as const) {
      const externalId = providerId(info.ProviderIds, key);
      if (!id && externalId) {
        const found = firstTmdbId(tmdbFields(await client.find(externalId, source, language, country, options)).tv_results);
        id = found == null ? undefined : String(found);
      }
    }
    if (!id) {
      queriedById = false;
      if (!parseName) throw new Error('Series name identification requires the host baseline ParseName implementation.');
      const parsed = parseName(info.Name); const searchYear = info.Year ?? parsed.Year ?? 0;
      const matches = tmdbItems(await client.search('Series', cleanName(parsed.Name), searchYear, language, country, options));
      const found = tmdbFields(findBestMatch(matches, parsed.Name, searchYear, 'Series')).id;
      id = found == null ? undefined : String(found);
    }
    // Unlike TryParseTmdbId, this source branch uses Int32.TryParse with integer whitespace/sign handling.
    if (!id || !/^\s*[+-]?\d+\s*$/.test(id) || Number(id) < -2147483648 || Number(id) > 2147483647) return { HasMetadata: false, QueriedById: queriedById };
    options.signal?.throwIfAborted();
    const value = await client.series(Number(id), language, imageLanguages(language, country), country, options);
    if (!value) return { HasMetadata: false, QueriedById: queriedById };
    const remote = tmdbFields(value);
    const runtime = tmdbFields(remote.episode_run_time)[0];
    const item: { Type: 'Series'; ProviderIds: Record<string, string>; [key: string]: unknown } = {
      Type: 'Series', Name: remote.name, OriginalTitle: remote.original_name, ProviderIds: { Tmdb: String(remote.id) },
      CommunityRating: Math.fround(Number(remote.vote_average ?? 0)), Overview: remote.overview,
      Studios: unique([...tmdbIterable(remote.networks), ...tmdbIterable(remote.production_companies)].map(entry => requiredTmdbFields(entry, 'name').name)),
      Genres: tmdbNames(remote.genres), Tags: unique(tmdbNames(tmdbFields(remote.keywords).results)),
      HomePageUrl: remote.homepage, RunTimeTicks: remote.episode_run_time == null ? null : BigInt(typeof runtime === 'number' && Number.isFinite(runtime) ? Math.round(runtime) : 0) * 600000000n,
      EndDate: date(remote.last_air_date), PremiereDate: date(remote.first_air_date), ProductionYear: year(remote.first_air_date) };
    const status = parseSeriesStatus(remote.status); if (status != null) item.Status = status;
    putIds(item, remote.external_ids);
    const ratings = tmdbItems(tmdbFields(remote.content_ratings).results);
    const ratingCountry = (value: unknown) => optionalTmdbText(requiredTmdbFields(value, 'iso_3166_1').iso_3166_1)?.toLowerCase();
    const regional = country ? tmdbFields(ratings.find(entry => ratingCountry(entry) === country.toLowerCase())).rating : undefined;
    const us = tmdbFields(ratings.find(entry => ratingCountry(entry) === 'us')).rating;
    const first = tmdbFields(ratings[0]).rating;
    if (regional != null) item.OfficialRating = parentalRating(country, typeof regional === 'number' && Number.isFinite(regional) ? String(regional) : tmdbText(regional));
    else if (us != null) item.OfficialRating = us;
    else if (first != null) item.OfficialRating = first;
    const videos = tmdbFields(remote.videos).results;
    if (videos) item.RemoteTrailers = namedTmdbTrailers(videos);
    if (remote.original_language) item.OriginalLanguage = remote.original_language;
    const people: TmdbCredit[] = [];
    const aggregateCast = tmdbFields(remote.aggregate_credits).cast, credits = tmdbFields(remote.credits);
    const aggregate = Number(tmdbFields(aggregateCast).length) > 0;
    for (const person of mapCast(aggregate ? aggregateCast : credits.cast, client.configuration,
      (path) => client.imageUrl(path, client.configuration.ProfileSize), aggregate)) addPerson(people, person);
    addCrew(people, credits.crew, client);
    for (const creator of tmdbIterable(remote.created_by)) {
      const person = requiredTmdbFields(creator, 'name');
      const name = optionalTmdbText(person.name)?.trim();
      if (name) addPerson(people, { Name: name, Type: 'Creator', ImageUrl: client.imageUrl(person.profile_path, client.configuration.ProfileSize),
        ProviderIds: Number(person.id) > 0 ? { Tmdb: String(person.id) } : {} });
    }
    // The native provider replaces MetadataResult here, resetting QueriedById to its default.
    return { HasMetadata: true, QueriedById: false, ResultLanguage: language ?? remote.original_language, Item: item, People: people.length ? people : null };
  };
  const episodeMetadata = async (info: TmdbLookupInfo, options: TmdbRequestOptions = {}) => {
    const id = parseTmdbId(providerId(info.SeriesProviderIds, 'Tmdb'));
    if (info.IsMissingEpisode || id == null || info.IndexNumber == null) return { HasMetadata: false as const };
    const season = info.ParentIndexNumber ?? 1; const number = info.IndexNumber;
    const episodeOptions = { ...options, episodeGroupId: providerId(info.SeriesProviderIds, 'TmdbEpisodeGroup') };
    const fetch = (index: number) => client.episode(id, season, index, info.SeriesDisplayOrder, info.MetadataLanguage,
      imageLanguages(info.MetadataLanguage, info.MetadataCountryCode), info.MetadataCountryCode, episodeOptions);
    let remote: TmdbFields | undefined;
    if (info.IndexNumberEnd != null) {
      const results: TmdbFields[] = [];
      const maxIndex = Math.min(info.IndexNumberEnd, number + 50);
      for (let index = number; index <= maxIndex; index++) { options.signal?.throwIfAborted(); const value = await fetch(index); if (value) results.push(tmdbFields(value)); }
      if (results.length) remote = results.length === 1 ? { ...results[0] }
        : { ...results[0], name: results.map((entry) => entry.name ?? '').join(' / '), overview: results.map((entry) => entry.overview ?? '').join(' / ') };
    } else { const value = await fetch(number); if (value) remote = tmdbFields(value); }
    if (!remote) return { HasMetadata: false as const };
    const item: { ProviderIds: Record<string, string>; [key: string]: unknown } = {
      Type: 'Episode', IndexNumber: number, ParentIndexNumber: season, IndexNumberEnd: info.IndexNumberEnd ?? null,
      Name: remote.name, PremiereDate: date(remote.air_date, true), ProductionYear: year(remote.air_date), Overview: remote.overview,
      CommunityRating: Math.fround(Number(remote.vote_average ?? 0)), ProviderIds: Number(remote.id) > 0 ? { Tmdb: String(remote.id) } : {} };
    putIds(item, remote.external_ids);
    const videos = tmdbFields(remote.videos).results;
    if (videos) item.RemoteTrailers = unique(tmdbItems(videos).filter(isTrailer).map(video => 'https://www.youtube.com/watch?v=' + String(tmdbFields(video).key))).map(Url => ({ Url }));
    const people = episodePeople(remote, client);
    return { HasMetadata: true as const, QueriedById: true, ...(remote.overview ? { ResultLanguage: info.MetadataLanguage } : {}), Item: item, People: people.length ? people : null };
  };
  const episodeSearch = async (info: TmdbLookupInfo, options: TmdbRequestOptions = {}) => {
    if (info.IndexNumber == null) return [];
    const result = await episodeMetadata(info, options); if (!result.HasMetadata) return [];
    const item = result.Item;
    return [{ IndexNumber: item.IndexNumber, Name: item.Name, ParentIndexNumber: item.ParentIndexNumber, PremiereDate: item.PremiereDate,
      ProductionYear: item.ProductionYear, ProviderIds: item.ProviderIds, SearchProviderName: PROVIDER_NAME, IndexNumberEnd: item.IndexNumberEnd }];
  };
  return [
    { id: 'TmdbSeriesProvider' as const, name: PROVIDER_NAME, kind: 'remote' as const, itemTypes: ['Series'], order: 1, getMetadata: seriesMetadata, search: seriesSearch },
    { id: 'TmdbEpisodeProvider' as const, name: PROVIDER_NAME, kind: 'remote' as const, itemTypes: ['Episode'], order: 1, getMetadata: episodeMetadata, search: episodeSearch },
  ];
}
