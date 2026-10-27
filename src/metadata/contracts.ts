export interface ProviderIdTarget {
  ProviderIds?: object | null;
}

export interface MetadataPerson extends ProviderIdTarget {
  Name?: string | null;
  Type?: string | number | null;
  Role?: string | null;
  SortOrder?: number | null;
  ImagePath?: string | null;
  ImageUrl?: string | null;
  ProviderIds?: Readonly<Record<string, string | null>> | null;
}

export interface MetadataLogger {
  error(error: unknown, detail: string): unknown;
}

export type ChunkIterator<Value> = Iterator<Value, unknown, unknown> | AsyncIterator<Value, unknown, unknown>;
export interface ChunkSource<Value> {
  [Symbol.iterator]?(): Iterator<Value, unknown, unknown>;
  [Symbol.asyncIterator]?(): AsyncIterator<Value, unknown, unknown>;
}
