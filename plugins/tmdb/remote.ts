export type TmdbFields = Readonly<Record<string, unknown> & { order?: number | null }>;

export function tmdbFields(value: unknown): TmdbFields {
  return Object(value);
}

export function requiredTmdbFields(value: unknown, property: string): TmdbFields {
  if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading '${property}')`);
  return tmdbFields(value);
}

export function tmdbArray(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError('TMDB returned an invalid array.');
  return value;
}

export function tmdbItems(value: unknown): readonly unknown[] {
  return value == null ? [] : tmdbArray(value);
}

export function tmdbIterable(value: unknown): Iterable<unknown> {
  return typeof value === 'string' ? value : tmdbItems(value);
}

export function firstTmdbId(value: unknown): unknown {
  return tmdbFields(tmdbFields(value)[0]).id;
}

export function tmdbNames(value: unknown): unknown[] {
  return tmdbItems(value).map(item => requiredTmdbFields(item, 'name').name);
}

export function tmdbRequestId(value: unknown): string | number | bigint {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' ? value : String(value);
}

export function tmdbText(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('TMDB returned an invalid string.');
  return value;
}

export function optionalTmdbText(value: unknown): string | undefined {
  return value == null ? undefined : tmdbText(value);
}
