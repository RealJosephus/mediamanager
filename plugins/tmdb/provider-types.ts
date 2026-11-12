export interface TmdbLookupInfo {
  Type?: string | null;
  IsMovie?: boolean;
  Name?: string | null;
  Year?: number | null;
  MetadataLanguage?: string | null;
  MetadataCountryCode?: string | null;
  ProviderIds?: Readonly<Record<string, string | null | undefined>> | ReadonlyMap<string, string> | null;
  SeriesProviderIds?: TmdbLookupInfo['ProviderIds'];
  SeriesDisplayOrder?: string | null;
  IndexNumber?: number | null;
  ParentIndexNumber?: number | null;
  SeasonIndexNumber?: number | null;
  IndexNumberEnd?: number | null;
  IsMissingEpisode?: boolean;
}

export type ParseTmdbName = (name: string | null | undefined) => { Name?: string | null; Year?: number | null };

export interface TmdbCredit {
  Name: string;
  Type: string;
  Role?: string;
  SortOrder?: number | null;
  ImageUrl: string | null;
  ProviderIds: Record<string, string>;
}

export interface TmdbLogger {
  error?(error: unknown, message?: string): unknown;
  warn?(error: unknown, message?: string): unknown;
}
