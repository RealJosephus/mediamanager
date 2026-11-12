export interface MetadataSearchSelection {
  ProviderIds?: Readonly<Record<string, string | null | undefined>> | null;
  Name?: string | null;
  ProductionYear?: number | null;
  SearchProviderName?: string | null;
}

export interface MetadataRefreshOptions {
  MetadataRefreshMode?: string | null;
  ImageRefreshMode?: string | null;
  ForceSave?: boolean;
  RemoveOldMetadata?: boolean;
  ReplaceAllMetadata?: boolean;
  ReplaceAllImages?: boolean;
  ReplaceImages?: (string | number)[] | null;
  RegenerateTrickplay?: boolean;
  IsAutomated?: boolean;
  EnableRemoteContentProbe?: boolean | null;
  SearchResult?: MetadataSearchSelection | null;
  RefreshPaths?: readonly string[] | null;
  signal?: AbortSignal;
}
