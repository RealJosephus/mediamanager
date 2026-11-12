import { tmdbArray, tmdbFields } from './remote.js';

export type TmdbImageKind = 'Poster' | 'Backdrop' | 'Logo' | 'Profile' | 'Still';

export interface TmdbConfiguration extends Record<`${TmdbImageKind}Size`, unknown> {
  TmdbApiKey: string | null;
  IncludeAdult: boolean;
  ExcludeTagsSeries: boolean;
  ExcludeTagsMovies: boolean;
  ImportSeasonName: boolean;
  ImportUnairedEpisodes: boolean;
  ImportMissingEpisodes: boolean;
  ImportSpecials: boolean;
  EnabledMissingEpisodeLibraries: readonly (string | null)[] | null;
  MissingEpisodeRefreshIntervalDays: number;
  UpcomingEpisodeGracePeriodDays: number;
  MaxCastMembers: number;
  MaxCrewMembers: number;
  HideMissingCastMembers: boolean;
  HideMissingCrewMembers: boolean;
  SimilarItemsCacheDays: number;
}

export function tmdbConfiguration(values: Partial<TmdbConfiguration> | null = {}): TmdbConfiguration {
  return {
    TmdbApiKey: '', IncludeAdult: false, ExcludeTagsSeries: false, ExcludeTagsMovies: false,
    ImportSeasonName: false, ImportUnairedEpisodes: false, ImportMissingEpisodes: false,
    ImportSpecials: false, EnabledMissingEpisodeLibraries: [], MissingEpisodeRefreshIntervalDays: 7,
    UpcomingEpisodeGracePeriodDays: 7, MaxCastMembers: 15, MaxCrewMembers: 15,
    HideMissingCastMembers: false, HideMissingCrewMembers: false, PosterSize: null, BackdropSize: null,
    LogoSize: null, ProfileSize: null, StillSize: null, SimilarItemsCacheDays: 90,
    ...structuredClone(values),
  };
}

// Both native consumers compare each configured string to Guid.ToString("N").
export function enabledMissingEpisodeLibraryKeys(values: TmdbConfiguration['EnabledMissingEpisodeLibraries'] | undefined): string[] {
  return (values ?? []).filter((id): id is string => typeof id === 'string' && /^[0-9A-Fa-f]{32}$/u.test(id))
    .map(id => id.toLowerCase());
}

export function validateImagePreferences(configuration: TmdbConfiguration, remoteConfiguration: unknown): void {
  const images = tmdbFields(tmdbFields(remoteConfiguration).images);
  for (const kind of ['Poster', 'Backdrop', 'Logo', 'Profile', 'Still'] as const) {
    const sizes = images[kind.toLowerCase() + '_sizes'];
    const setting = `${kind}Size` as const;
    const current = configuration[setting];
    if (sizes && current != null) {
      const available = typeof sizes === 'string' ? sizes : tmdbArray(sizes);
      if (typeof available === 'string' ? available.includes(String(current)) : available.includes(current)) continue;
      if (!available.length) throw new RangeError('TMDB returned an empty image size list.');
      configuration[setting] = available[available.length - 1];
    }
  }
}
