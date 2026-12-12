import { normalizeLanguage, adjustImageLanguage, isOriginalImageSize, PROVIDER_NAME } from './utils.js';
import { tmdbConfiguration, validateImagePreferences } from './configuration.js';
import type { TmdbConfiguration, TmdbImageKind } from './configuration.js';
import { defaultTmdbApiKey } from './default-key.js';
import { safeOutboundFetch } from '@mediamanager/plugin-sdk/metadata/outbound-fetch';
import type { OutboundUrlOptions } from '@mediamanager/plugin-sdk/metadata/outbound-fetch';
import { setTimeout as delay } from 'node:timers/promises';
import { requiredTmdbFields, tmdbArray, tmdbFields, tmdbText } from './remote.js';

export interface TmdbRequestOptions {
  signal?: AbortSignal;
  episodeGroupId?: string | null;
}

export interface TmdbClientOptions {
  configuration?: Partial<TmdbConfiguration> | null;
  apiKey?: string | null;
  defaultApiKey?: string;
  fetch?: typeof globalThis.fetch;
  baseUrl?: string;
  now?(): number;
  allowPrivateAddresses?: boolean;
  lookup?: OutboundUrlOptions['lookup'];
}

interface CacheEntry {
  value: unknown;
  weight: number;
  expires: number;
}

export type TmdbIdentifier = string | number | bigint;
export type TmdbLanguage = string | null | undefined;
type TmdbCountry = string | null | undefined;
type TmdbQuery = Readonly<Record<string, unknown>>;

const cacheCapacity = 100_000;
const cacheAge = 3_600_000;
const maxResponseBytes = 16 * 1024 * 1024;

async function readBoundedText(response: Response): Promise<string> {
  if (!response.body) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  const body: ReadableStream<Uint8Array> = response.body;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > maxResponseBytes) {
      try { await response.body.cancel(); } catch {}
      throw new Error('TMDB response exceeded maximum allowed size.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function redactSecrets(text: unknown, apiKey: string): string {
  let result = String(text).replace(/([?&]api_key=)[^&\s"'`]+/giu, '$1REDACTED');
  if (apiKey) {
    result = result.replaceAll(apiKey, 'REDACTED').replaceAll(encodeURIComponent(apiKey), 'REDACTED');
  }
  return result;
}

function sanitizeTransportError(error: unknown, apiKey: string): unknown {
  const visited = new Map<object, Error>();
  const diagnosticKeys = ['code', 'errno', 'syscall', 'status', 'statusCode'];
  function sanitize(value: unknown): unknown {
    if (typeof value === 'string') return redactSecrets(value, apiKey);
    if (value == null || typeof value !== 'object') return value;
    const previous = visited.get(value);
    if (previous) return previous;
    if (visited.size >= 128) return '[additional transport errors omitted]';

    const details = tmdbFields(value);
    const message = typeof details.message === 'string' ? redactSecrets(details.message, apiKey) : 'TMDB transport failed.';
    const members: unknown[] | undefined = Array.isArray(details.errors) ? details.errors : undefined;
    const copy = members ? new AggregateError([], message) : new Error(message);
    visited.set(value, copy);
    if (typeof details.name === 'string') copy.name = redactSecrets(details.name, apiKey);
    if (typeof details.stack === 'string') copy.stack = redactSecrets(details.stack, apiKey);
    let unchanged = value instanceof Error && message === details.message && copy.name === details.name
      && copy.stack === details.stack && Object.keys(value).every(key => diagnosticKeys.includes(key)
        || ['message', 'name', 'stack', 'cause', 'errors'].includes(key));
    for (const key of diagnosticKeys) {
      const field = details[key];
      if (field === undefined) continue;
      const safe = typeof field === 'string' ? redactSecrets(field, apiKey) : typeof field === 'number' ? field : undefined;
      if (safe !== undefined) Object.assign(copy, { [key]: safe });
      if (safe !== field) unchanged = false;
    }
    if (details.cause !== undefined) {
      const cause = sanitize(details.cause);
      Object.defineProperty(copy, 'cause', { value: cause, writable: true, configurable: true });
      if (cause !== details.cause) unchanged = false;
    }
    if (members && copy instanceof AggregateError) {
      const errors = members.slice(0, 128).map(sanitize);
      if (errors.length < members.length) errors.push('[additional transport errors omitted]');
      copy.errors = errors;
      if (errors.length !== members.length || errors.some((entry, index) => entry !== members[index])) unchanged = false;
    } else if (details.errors !== undefined) unchanged = false;
    if (unchanged && value instanceof Error) {
      visited.set(value, value);
      return value;
    }
    return copy;
  }
  return sanitize(error);
}

function parseTmdbResponse(text: string): unknown {
  if (!text.trim()) return null;
  return JSON.parse(text, (key: string, value: unknown, context?: { source?: string }) => {
    // TMDbLib exposes TvSeasonEpisode.EpisodeNumber as Int64 and the missing
    // episode provider later performs an unchecked cast to Int32. Preserve the
    // raw JSON integer until that cast instead of first rounding it through a
    // JavaScript Number. Other TMDB numeric properties retain their declared
    // client-model behavior.
    if (key === 'episode_number' && typeof value === 'number' && Number.isInteger(value)
      && !Number.isSafeInteger(value) && context?.source && /^-?\d+$/u.test(context.source)) {
      return BigInt(context.source);
    }
    return value;
  });
}

export class TmdbHttpError extends Error {
  declare readonly status: number;
  declare readonly retryAfter: string | null;
  constructor(status: number, retryAfter: string | null, options?: ErrorOptions) {
    super(`TMDB request failed with HTTP ${status}.`, options);
    this.name = 'TmdbHttpError'; this.status = status; this.retryAfter = retryAfter;
  }
}

export class TmdbClient {
  #cache = new Map<string, CacheEntry>();
  #cacheWeight = 0;
  #nextExpiry = Infinity;
  #remoteConfiguration: unknown;
  #lifetime = new AbortController();
  declare configuration: TmdbConfiguration;
  declare apiKey: string;
  declare fetch: typeof globalThis.fetch;
  declare baseUrl: string;
  declare now: () => number;
  declare allowPrivateAddresses: boolean;
  declare lookup: OutboundUrlOptions['lookup'];

  constructor({ configuration, apiKey, defaultApiKey = defaultTmdbApiKey, fetch: fetchImpl = globalThis.fetch, baseUrl = 'https://api.themoviedb.org/3/', now = Date.now, allowPrivateAddresses = false, lookup }: TmdbClientOptions = {}) {
    this.configuration = tmdbConfiguration(configuration);
    this.apiKey = apiKey ?? (this.configuration.TmdbApiKey || defaultApiKey);
    this.fetch = fetchImpl;
    this.baseUrl = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/';
    this.now = now;
    this.allowPrivateAddresses = allowPrivateAddresses === true;
    this.lookup = lookup;
  }

  async #fetchApi(url: URL, base: URL, signal: AbortSignal): Promise<Response> {
    for (let redirects = 0; ; redirects++) {
      signal.throwIfAborted();
      if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== base.origin
        || !url.pathname.startsWith(base.pathname) || url.username || url.password) {
        throw new Error('TMDB request is outside the configured API endpoint.');
      }
      const response = await this.fetch(url, { signal, redirect: 'manual', headers: { Accept: 'application/json' } });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get('location');
      if (!location) return response;
      await response.body?.cancel();
      if (redirects >= 20) throw new Error('TMDB request exceeded the redirect limit.');
      url = new URL(location, url);
    }
  }

  async request(path: string | URL, query: TmdbQuery = {}, { signal }: TmdbRequestOptions = {}): Promise<unknown> {
    signal = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
    signal?.throwIfAborted();
    if (!this.apiKey) throw new Error('A TMDB API key or baseline default API key is required.');
    const base = new URL(this.baseUrl);
    const url = new URL(path, base);
    for (const [key, value] of Object.entries(query)) if (value != null) url.searchParams.set(key, String(value));
    url.searchParams.set('api_key', this.apiKey);
    // TMDbLib 3.0.0 applies its default retry policy to every endpoint. A 429
    // waits even on the final attempt; zero, missing and date headers use 1s.
    for (let attempt = 0; attempt < 2; attempt++) {
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      let response: Response;
      try {
        response = await this.#fetchApi(url, base, requestSignal);
      } catch (error) {
        throw sanitizeTransportError(error, this.apiKey);
      }
      const isJson = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json';
      const header = response.headers.get('retry-after');
      const retryAfter = header === null ? null : redactSecrets(header, this.apiKey);
      try {
        if (isJson) {
          const text = await readBoundedText(response);
          const value = parseTmdbResponse(text);
          if (response.ok && path === 'configuration' && !value) {
            const kind = !text.trim() ? 'empty body' : value === null ? 'JSON null' : 'invalid configuration';
            throw new Error(`TMDB client configuration is unavailable (HTTP ${response.status}, ${kind}).`);
          }
          if (response.ok) return value;
        } else await response.body?.cancel();
      } catch (error) {
        const cause = sanitizeTransportError(error, this.apiKey);
        if (!response.ok && error instanceof SyntaxError) throw new TmdbHttpError(response.status, retryAfter, { cause });
        throw cause;
      }
      if (response.status === 429) {
        const seconds = /^\d+$/u.test(retryAfter?.trim() ?? '') ? Number(retryAfter) : 0;
        const cappedSeconds = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 60) : 1;
        await delay(cappedSeconds * 1000, undefined, { signal });
        if (attempt === 0) continue;
      }
      // Only a missing catalog resource can be treated as an absent lookup result.
      if (response.status === 404 && path !== 'configuration') return null;
      throw new TmdbHttpError(response.status, retryAfter);
    }
  }

  async imageResponse(url: string | URL, { signal }: TmdbRequestOptions = {}): Promise<Response> {
    const baseSignal = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
    baseSignal.throwIfAborted();
    const configuration = tmdbFields(await this.getClientConfiguration({ signal: baseSignal }));
    const images = tmdbFields(configuration.images);
    const allowedOrigins = [images.secure_base_url, images.base_url]
      .filter(Boolean).map(base => { try { return new URL(String(base)).origin; } catch { return null; } }).filter(base => base !== null);
    if (!allowedOrigins.length) {
      throw Object.assign(new Error('TMDB image hosts are not configured.'), { code: 'http-error', status: 400 });
    }
    return safeOutboundFetch(url, {
      fetch: this.fetch,
      signal: AbortSignal.any([baseSignal, AbortSignal.timeout(30_000)]),
      allowedOrigins,
      allowPrivateAddresses: this.allowPrivateAddresses,
      lookup: this.lookup,
    });
  }

  close() { this.#lifetime.abort(); this.dispose(); this.#remoteConfiguration = undefined; }

  async getClientConfiguration(options?: TmdbRequestOptions): Promise<unknown> {
    options?.signal?.throwIfAborted();
    if (this.#remoteConfiguration) return this.#remoteConfiguration;
    const configuration = await this.request('configuration', {}, options);
    options?.signal?.throwIfAborted();
    this.#lifetime.signal.throwIfAborted();
    if (!configuration) throw new Error('TMDB client configuration is unavailable.');
    validateImagePreferences(this.configuration, configuration);
    this.#remoteConfiguration = configuration;
    return configuration;
  }

  #expire(now: number): void {
    if (now < this.#nextExpiry) return;
    this.#nextExpiry = Infinity;
    for (const [key, entry] of this.#cache) {
      if (entry.expires <= now) {
        this.#cache.delete(key);
        this.#cacheWeight -= entry.weight;
      } else this.#nextExpiry = Math.min(this.#nextExpiry, entry.expires);
    }
  }

  async #cached(key: string, options: TmdbRequestOptions | undefined, factory: () => Promise<unknown>, cacheEmpty = true): Promise<unknown> {
    options?.signal?.throwIfAborted();
    this.#expire(this.now());
    const current = this.#cache.get(key);
    if (current) {
      this.#cache.delete(key);
      this.#cache.set(key, current);
      return current.value;
    }
    await this.getClientConfiguration(options);
    const value = await factory();
    options?.signal?.throwIfAborted();
    this.#lifetime.signal.throwIfAborted();
    if (value && (cacheEmpty || tmdbFields(tmdbFields(value).results).length)) {
      const now = this.now(), weight = estimateSize(value);
      this.#expire(now);
      if (weight <= cacheCapacity) {
        const existing = this.#cache.get(key);
        if (existing) {
          this.#cache.delete(key);
          this.#cacheWeight -= existing.weight;
        }
        for (const [oldestKey, oldestEntry] of this.#cache) {
          if (this.#cacheWeight + weight <= cacheCapacity) break;
          this.#cache.delete(oldestKey);
          this.#cacheWeight -= oldestEntry.weight;
        }
        const expires = now + cacheAge;
        this.#cache.set(key, { value, weight, expires });
        this.#cacheWeight += weight;
        this.#nextExpiry = Math.min(this.#nextExpiry, expires);
      }
    }
    return value;
  }

  movie(id: TmdbIdentifier, language: TmdbLanguage, imageLanguages: string | null | undefined, countryCode: TmdbCountry, options?: TmdbRequestOptions) {
    const append = ['credits', 'releases', 'images', 'videos', ...(!this.configuration.ExcludeTagsMovies ? ['keywords'] : [])];
    const key = `movie-${id}-${language ?? ''}-${!this.configuration.ExcludeTagsMovies}`;
    return this.#cached(key, options, () => this.request(`movie/${encodeURIComponent(String(id))}`, { language: normalizeLanguage(language, countryCode), include_image_language: imageLanguages, append_to_response: append.join(',') }, options));
  }

  series(id: TmdbIdentifier, language: TmdbLanguage, imageLanguages: string | null | undefined, countryCode: TmdbCountry, options?: TmdbRequestOptions) {
    const append = ['credits', 'aggregate_credits', 'images', 'external_ids', 'videos', 'content_ratings', 'episode_groups', ...(!this.configuration.ExcludeTagsSeries ? ['keywords'] : [])];
    const key = `series-${id}-${language ?? ''}-${!this.configuration.ExcludeTagsSeries}`;
    return this.#cached(key, options, () => this.request(`tv/${encodeURIComponent(String(id))}`, { language: normalizeLanguage(language, countryCode), include_image_language: imageLanguages, append_to_response: append.join(',') }, options));
  }

  collection(id: TmdbIdentifier, language: TmdbLanguage, imageLanguages: string | null | undefined, countryCode: TmdbCountry, options?: TmdbRequestOptions) {
    return this.#cached(`collection-${id}-${language ?? ''}`, options, () => this.request(`collection/${encodeURIComponent(String(id))}`, { language: normalizeLanguage(language, countryCode), include_image_language: imageLanguages, append_to_response: 'images' }, options));
  }

  person(id: TmdbIdentifier, language: TmdbLanguage, countryCode: TmdbCountry, options?: TmdbRequestOptions) {
    return this.#cached(`person-${id}-${language ?? ''}`, options, () => this.request(`person/${encodeURIComponent(String(id))}`, { language: normalizeLanguage(language, countryCode), append_to_response: 'images,external_ids' }, options));
  }

  season(seriesId: TmdbIdentifier, number: TmdbIdentifier, language: TmdbLanguage, imageLanguages: string | null | undefined, countryCode: TmdbCountry, options?: TmdbRequestOptions) {
    return this.#cached(`season-${seriesId}-s${number}-${language ?? ''}`, options, () => this.request(`tv/${encodeURIComponent(String(seriesId))}/season/${encodeURIComponent(String(number))}`, { language: normalizeLanguage(language, countryCode), include_image_language: imageLanguages, append_to_response: 'credits,images,external_ids,videos' }, options));
  }

  async episodeGroup(seriesId: TmdbIdentifier, displayOrder: string | null | undefined, language: TmdbLanguage, imageLanguages: string | null | undefined,
    countryCode: TmdbCountry, options?: TmdbRequestOptions): Promise<unknown> {
    const selected = options?.episodeGroupId;
    if (selected?.trim()) {
      return this.#cached(`episode-group-${selected}-${language ?? ''}`, options, () =>
        this.request('tv/episode_group/' + encodeURIComponent(selected), { language: normalizeLanguage(language, countryCode) }, options));
    }
    const groupTypes: Readonly<Record<string, number | undefined>> = { originalAirDate: 1, absolute: 2, dvd: 3, digital: 4, storyArc: 5, production: 6, tv: 7 };
    const groupType = groupTypes[displayOrder ?? ''];
    if (!groupType) return null;
    return this.#cached(`group-${seriesId}-${displayOrder}-${language ?? ''}`, options, async () => {
      const series = tmdbFields(await this.series(seriesId, language, imageLanguages, countryCode, options));
      const groups = tmdbFields(series.episode_groups).results;
      const selected = groups == null ? undefined : tmdbArray(groups).find(group => requiredTmdbFields(group, 'type').type === groupType);
      const id = tmdbFields(selected).id;
      return id ? this.request(`tv/episode_group/${encodeURIComponent(String(id))}`, { language: normalizeLanguage(language, countryCode) }, options) : null;
    });
  }

  episode(seriesId: TmdbIdentifier, season: number, number: number, displayOrder: string | null | undefined, language: TmdbLanguage,
    imageLanguages: string | null | undefined, countryCode: TmdbCountry, options?: TmdbRequestOptions) {
    return this.#cached(JSON.stringify(['episode', seriesId, season, number, displayOrder, options?.episodeGroupId, language]), options, async () => {
      const group = tmdbFields(await this.episodeGroup(seriesId, displayOrder, language, imageLanguages, countryCode, options));
      const seasonGroup = group.groups == null ? undefined : tmdbArray(group.groups).find(entry => requiredTmdbFields(entry, 'order').order === season);
      const episodes = tmdbFields(seasonGroup).episodes;
      const episode = tmdbFields(episodes == null ? undefined : tmdbArray(episodes).find(entry => requiredTmdbFields(entry, 'order').order === number - 1));
      return this.request(`tv/${encodeURIComponent(String(seriesId))}/season/${encodeURIComponent(String(episode.season_number ?? season))}/episode/${encodeURIComponent(String(episode.episode_number ?? number))}`, { language: normalizeLanguage(language, countryCode), include_image_language: imageLanguages, append_to_response: 'credits,images,external_ids,videos' }, options);
    });
  }

  find(id: TmdbIdentifier, source: string, language: TmdbLanguage, countryCode: TmdbCountry, options?: TmdbRequestOptions) {
    const sourceNames: Readonly<Record<string, string | undefined>> = { imdb_id: 'Imdb', tvdb_id: 'TvDb' };
    const sourceName = sourceNames[source] ?? source;
    return this.#cached(`find-${sourceName}-${id}-${language ?? ''}`, options, () => this.request(`find/${encodeURIComponent(String(id))}`, { external_source: source, language: normalizeLanguage(language, countryCode) }, options));
  }

  async search(type: string, name: string | null | undefined, year: number | null | undefined, language: TmdbLanguage,
    countryCode: TmdbCountry, options?: TmdbRequestOptions): Promise<unknown> {
    const apiTypes: Readonly<Record<string, string | undefined>> = { Movie: 'movie', Series: 'tv', Person: 'person', BoxSet: 'collection' };
    const apiType = apiTypes[type];
    if (!apiType) throw new TypeError(`Unsupported TMDB search type: ${type}`);
    const includeAdult = type === 'BoxSet' ? '' : `-${Boolean(this.configuration.IncludeAdult)}`;
    const key = type === 'Person' ? `searchperson-${name}${includeAdult}` : type === 'BoxSet' ? `collectionsearch-${name}-${language ?? ''}` : `${type === 'Movie' ? 'moviesearch' : 'searchseries'}-${name}-${year ?? 0}-${language ?? ''}${includeAdult}`;
    const query: Record<string, unknown> = { query: name };
    if (type !== 'Person') query.language = normalizeLanguage(language, countryCode);
    if (type !== 'BoxSet') query.include_adult = this.configuration.IncludeAdult;
    if (type === 'Movie') query.year = year ?? 0;
    if (type === 'Series' && year != null && year > 0) query.first_air_date_year = year;
    const value = await this.#cached(key, options, () => this.request(`search/${apiType}`, query, options), false);
    return tmdbFields(value).results ?? null;
  }

  async recommendations(type: string, id: TmdbIdentifier, page: number, language: TmdbLanguage, options?: TmdbRequestOptions) {
    await this.getClientConfiguration(options);
    const result = tmdbFields(await this.request(`${type === 'Movie' ? 'movie' : 'tv'}/${encodeURIComponent(String(id))}/recommendations`,
      { page, language }, options));
    return tmdbFields(result.results).length ? { Results: result.results, TotalPages: result.total_pages } : { Results: [], TotalPages: 0 };
  }

  imageUrl(path: unknown, size: unknown): string | null {
    if (!path) return null;
    const base = tmdbFields(tmdbFields(this.#remoteConfiguration).images).secure_base_url;
    if (!base) throw new Error('TMDB image configuration has not been loaded.');
    return String(base) + String(size || 'original') + String(path);
  }

  convertImages(images: readonly unknown[], kind: TmdbImageKind, requestLanguage: TmdbLanguage) {
    const type = kind === 'Backdrop' ? 'Backdrop' : kind === 'Logo' ? 'Logo' : 'Primary';
    const size = this.configuration[`${kind}Size`];
    const thumbnail = { Primary: 'w500', Backdrop: 'w780', Thumb: 'w780', Logo: 'w500' }[type];
    return images.map(value => {
      const image = requiredTmdbFields(value, 'iso_639_1');
      const language = adjustImageLanguage(image.iso_639_1 ? tmdbText(image.iso_639_1) : undefined, requestLanguage);
      return {
        Url: this.imageUrl(image.file_path, size), ThumbnailUrl: this.imageUrl(image.file_path, thumbnail),
        CommunityRating: image.vote_average, VoteCount: image.vote_count,
        Width: isOriginalImageSize(size) ? image.width : null, Height: isOriginalImageSize(size) ? image.height : null,
        Language: language, ProviderName: PROVIDER_NAME, Type: type === 'Backdrop' && language ? 'Thumb' : type, RatingType: 'Score',
      };
    });
  }

  dispose() { this.#cache.clear(); this.#cacheWeight = 0; this.#nextExpiry = Infinity; }
}

function estimateSize(value: unknown): number {
  const fields = tmdbFields(value);
  const length = (entry: unknown) => Number(tmdbFields(entry).length ?? 0);
  let count = 1;
  for (const key of ['results', 'parts', 'groups', 'seasons', 'episodes', 'movie_results', 'tv_results', 'person_results', 'tv_episode_results', 'tv_season_results']) count += length(fields[key]);
  const credits = tmdbFields(fields.credits), aggregate = tmdbFields(fields.aggregate_credits);
  for (const key of ['cast', 'crew', 'guest_stars']) count += length(credits[key]);
  for (const key of ['cast', 'crew']) {
    const members = aggregate[key] ?? [];
    for (const member of typeof members === 'string' ? members : tmdbArray(members)) {
      const entry = requiredTmdbFields(member, 'roles');
      count += 1 + Number(tmdbFields(entry.roles).length ?? tmdbFields(entry.jobs).length ?? 0);
    }
  }
  return count;
}
