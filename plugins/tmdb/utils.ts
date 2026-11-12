import { lowerInvariant } from '@mediamanager/plugin-sdk/core/identity';
import { ordinalIgnoreCaseEquals } from '@mediamanager/plugin-sdk/storage/ordinal-comparer';
import type { TmdbConfiguration } from './configuration.js';
import { optionalTmdbText, requiredTmdbFields, tmdbFields, tmdbItems, tmdbIterable, tmdbText } from './remote.js';
import type { TmdbCredit } from './provider-types.js';

export function providerId<Value>(ids: ReadonlyMap<string, Value> | Readonly<Record<string, Value>> | null | undefined, name: string): Value | undefined {
  const entries: Iterable<[string, Value]> = ids instanceof Map ? ids : Object.entries(ids ?? {});
  for (const [key, value] of entries) if (ordinalIgnoreCaseEquals(key, name)) return value;
}
export const TMDB_ID = 'b8715ed1-6c47-4528-9ad3-f72deb539cd4';
export const PROVIDER_NAME = 'TheMovieDb';

export function parseTmdbId(value: unknown): number | null {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) return null;
  const id = Number(value);
  return id > 0 && id <= 2147483647 ? id : null;
}

export const cleanName = (name: unknown) => String(name ?? '').replace(/[^\p{L}\p{N}\p{M}·]+/gu, ' ').trim();
export const normalizeTitle = (title: string | null | undefined) => lowerInvariant((title ?? '').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim());

export function findBestMatch<Result>(results: readonly Result[] | null | undefined,
  name: string | null | undefined, year: number | string | null | undefined, kind = 'Movie'): Result | null {
  if (!results?.length) return null;
  const normalized = normalizeTitle(name);
  if (!normalized) return results[0];
  let best = results[0];
  let score = 0;
  const titleScore = (value: unknown) => {
    const title = normalizeTitle(optionalTmdbText(value));
    return title === normalized ? 8 : title.startsWith(normalized + ' ') ? 4 : 0;
  };
  for (const result of results) {
    const entry = requiredTmdbFields(result, kind === 'Series' ? 'name' : 'title');
    const title = kind === 'Series' ? entry.name : entry.title;
    const original = kind === 'Series' ? entry.original_name : entry.original_title;
    const date = kind === 'Series' ? entry.first_air_date : entry.release_date;
    const distance = Number(year) > 0 && date ? Math.abs(Number(tmdbText(date).slice(0, 4)) - Number(year)) : Infinity;
    const candidate = Math.max(titleScore(title), titleScore(original)) + (distance === 0 ? 2 : distance === 1 ? 1 : 0);
    if (candidate > score) { best = result; score = candidate; }
  }
  return best;
}

export function normalizeLanguage(language: string | null | undefined, countryCode?: string | null): string | null | undefined {
  if (!language) return language;
  if (language.toLowerCase() === 'es-419' && countryCode) language = countryCode.toLowerCase() === 'ar' ? 'es-AR' : 'es-MX';
  const parts = language.split('-');
  if (parts.length !== 2) return language;
  return parts[1].toLowerCase() === 'ch' ? parts[0] : parts[0] + '-' + parts[1].toUpperCase();
}

export function imageLanguages(language?: string | null, countryCode?: string | null): string {
  const normalized = normalizeLanguage(language, countryCode);
  return [...(normalized ? [normalized] : []), 'null', ...(normalized?.toLowerCase() === 'en' ? [] : ['en'])].join(',');
}

export function adjustImageLanguage(imageLanguage?: string | null, requestLanguage?: string | null): string {
  if (!imageLanguage) return '';
  if (requestLanguage && requestLanguage.length > 2 && imageLanguage.length === 2 && requestLanguage.toLowerCase().startsWith(imageLanguage.toLowerCase())) return requestLanguage;
  return imageLanguage.toLowerCase() === 'xx' ? '' : imageLanguage;
}

export const isOriginalImageSize = (size?: unknown) => !size || tmdbText(size).toLowerCase() === 'original';
export const parentalRating = (country: string | null | undefined, value: string | null | undefined) =>
  !country ? value : ((country.toLowerCase() === 'us' ? '' : country + '-') + value).replace(/DE-/gi, 'FSK-');
export function isTrailer(value: unknown): boolean {
  const video = requiredTmdbFields(value, 'site');
  return optionalTmdbText(video.site)?.toLowerCase() === 'youtube' && ['trailer', 'teaser'].includes(optionalTmdbText(video.type)?.toLowerCase() ?? '');
}

export function namedTmdbTrailers(value: unknown): { Url: string; Name: unknown }[] {
  const trailerOrder = (video: unknown) => Number(optionalTmdbText(requiredTmdbFields(video, 'type').type)?.toLowerCase() === 'trailer');
  return [...tmdbIterable(value)].sort((a, b) => trailerOrder(b) - trailerOrder(a)).filter(isTrailer).map(entry => {
    const video = tmdbFields(entry);
    return { Url: 'https://www.youtube.com/watch?v=' + String(video.key), Name: video.name };
  });
}

export function crewType(value: unknown) {
  const crew = requiredTmdbFields(value, 'department');
  const department = optionalTmdbText(crew.department)?.toLowerCase();
  const job = optionalTmdbText(crew.job)?.toLowerCase();
  if (department === 'directing' && job === 'director') return 'Director';
  if (department === 'production' && job === 'producer') return 'Producer';
  if (department === 'writing' && ['writer', 'screenplay', 'novel'].includes(job ?? '')) return 'Writer';
  return 'Unknown';
}

export function mapCast(cast: unknown, config: Pick<TmdbConfiguration, 'HideMissingCastMembers' | 'MaxCastMembers'>,
  getProfileUrl: (path: unknown) => string | null, aggregate = false): TmdbCredit[] {
  return tmdbItems(cast).map(entry => requiredTmdbFields(entry, 'name')).filter(entry => optionalTmdbText(entry.name)?.trim())
    .filter((entry) => !config.HideMissingCastMembers || entry.profile_path)
    .sort((a, b) => Number(a.order ?? -Infinity) - Number(b.order ?? -Infinity))
    .slice(0, Math.max(0, config.MaxCastMembers))
    .flatMap((member) => {
      let roles = aggregate ? tmdbItems(member.roles).map(role => requiredTmdbFields(role, 'character'))
        .filter(role => optionalTmdbText(role.character)?.trim()).sort((a, b) => Number(b.episode_count) - Number(a.episode_count))
        .map(role => tmdbText(role.character).trim()) : [optionalTmdbText(member.character)?.trim() ?? ''];
      if (!roles?.length) roles = [''];
      return roles.map((role): TmdbCredit => ({ Name: tmdbText(member.name).trim(), Role: role, Type: 'Actor', SortOrder: member.order ?? null,
        ImageUrl: getProfileUrl(member.profile_path), ProviderIds: Number(member.id) > 0 ? { Tmdb: String(member.id) } : {} }));
    });
}
