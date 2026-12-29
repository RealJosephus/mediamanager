import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { lowerInvariant } from '../core/identity.js';
import { failureProperty } from '../core/operation-failure.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { PluginSimilarMovieRanking, SimilarCatalog } from '../plugins/similar-provider.js';

type Work<Result> = Result | PromiseLike<Result>;
type CacheFileSystem = Pick<StorageFileSystem, 'stat' | 'readFile' | 'writeFile' | 'mkdir' | 'rename' | 'rm'>;
type SimilarLogger = { warn?(error: unknown, message: string): unknown; debug?(error: unknown, message: string): unknown };
type SimilarOptions = {
  fileSystem?: CacheFileSystem;
  providers?: readonly unknown[];
  extensions?(): readonly unknown[];
  cachePath?: string | null;
  logger?: SimilarLogger;
  now?(): number;
};
type SimilarProvider = {
  kind: 'local' | 'remote';
  name?: unknown;
  itemTypes?: unknown;
  getItems?: unknown;
  getReferences?: unknown;
  cachePath?: unknown;
  cacheDuration?: unknown;
  recommendations?: { ranking: PluginSimilarMovieRanking; lifetime: AbortSignal };
};
type SimilarTypeOptions = { SimilarItemProviders?: readonly (string | null)[] | null; SimilarItemProviderOrder?: readonly (string | null)[] | null };
export type SimilarItemIdentity = { Id: string | number; Type?: string | null; ProviderIds?: unknown; PresentationUniqueKey?: unknown };
export type SimilarProviderQuery<User = unknown> = {
  user: User | null;
  limit: number;
  fields: readonly (string | number)[];
  excludeItemIds: readonly string[];
  excludeArtistIds: readonly string[];
};
export type SimilarReference = { ProviderName: string; ProviderId: string; Score: number | null };
export type SimilarCursor = { ordinal: number; id: string };
export type SimilarPageOptions = { itemType: string; providerNames: readonly string[]; providerOrderIndex: number;
  referencePositions: readonly number[]; limit: number; after: SimilarCursor | undefined };
type ResolvedReferencePage = { items: readonly SimilarItemIdentity[]; nextCursor?: SimilarCursor | null };
type ResolvedReferences = readonly SimilarItemIdentity[] | ResolvedReferencePage;
type SimilarContext<Key> = {
  idKey(value: string): string;
  presentationKey(item: SimilarItemIdentity): Work<Key>;
  presentationKeyKey(value: Key): string;
  resolveRemote(references: readonly SimilarReference[], options: SimilarPageOptions): Work<ResolvedReferences>;
};
type SimilarRequest<Key, User> = SimilarContext<Key> & {
  item: SimilarItemIdentity;
  itemType: string;
  typeOptions?: SimilarTypeOptions | null;
  catalog?(query: SimilarProviderQuery<User>): SimilarCatalog;
  excludeArtistIds?: readonly string[];
  user?: User | null;
  fields?: readonly (string | number)[];
  limit?: number | null;
  signal?: AbortSignal;
  filterAccess?(items: SimilarItemIdentity[], signal?: AbortSignal): Work<readonly SimilarItemIdentity[]>;
};
type ReferenceBatch = Iterable<unknown, unknown, unknown> | AsyncIterable<unknown, unknown, unknown>;
type CachedSimilarReferences = { References: SimilarReference[]; ExpiresAt: string };
type SimilarCandidate = { item: SimilarItemIdentity; score: number };

const REMOTE_BATCH_SIZE = 20;
const MAX_REMOTE_REFERENCES = 500;
const INVALID_SINGLE = Symbol('invalid-single');
const RAW_SINGLE = Symbol('raw-single');
const SINGLE_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u;
const SINGLE_PARTS = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/u;
const SINGLE_ONE = Math.fround(1);
const POSITION_STEP = Math.fround(0.02);
const PROVIDER_BOOST_STEP = Math.fround(0.005);
const MAX_FINITE_SINGLE_BITS = 0x7f7fffff;
const SINGLE_SCALE = 1n << 149n;
const SINGLE_OVERFLOW_UNITS = 1n << 277n;

const ordinalKey = (value: unknown) => ordinalIgnoreCaseKey(String(value));

function abortError(error: unknown, signal?: AbortSignal) {
  return signal?.aborted || failureProperty(error, 'name') === 'AbortError';
}

function isSimilarProvider(provider: unknown): provider is SimilarProvider {
  const kind = failureProperty(provider, 'kind');
  return kind === 'local' || kind === 'remote';
}

function isSimilarIdentity(item: unknown): item is SimilarItemIdentity {
  const id = failureProperty(item, 'Id');
  return typeof id === 'string' ? id.trim().length > 0 : Number.isSafeInteger(id);
}

function isUnpagedResult(result: ResolvedReferences): result is readonly SimilarItemIdentity[] {
  return Array.isArray(result);
}

function isReferenceBatch(value: unknown): value is ReferenceBatch {
  if (typeof value === 'string') return true;
  if (value === null || typeof value !== 'object' && typeof value !== 'function') return false;
  return Symbol.asyncIterator in value && typeof value[Symbol.asyncIterator] === 'function'
    || Symbol.iterator in value && typeof value[Symbol.iterator] === 'function';
}

function providerOrder(order: readonly (string | null)[] | null | undefined, name: unknown) {
  if (!order?.length) return Number.MAX_SAFE_INTEGER;
  const key = ordinalKey(name);
  const index = order.findIndex(value => ordinalKey(value) === key);
  return index < 0 ? Number.MAX_SAFE_INTEGER : index;
}

function providerSupports(provider: SimilarProvider, itemType: string) {
  if (!provider.itemTypes) return true;
  const some = failureProperty(provider.itemTypes, 'some');
  return typeof some === 'function' && Boolean(some.call(provider.itemTypes, (value: unknown) => ordinalKey(value) === ordinalKey(itemType)));
}

function isRemoteEnabled(provider: SimilarProvider, configured?: readonly (string | null)[] | null) {
  const name = ordinalKey(provider.name);
  return configured?.some(value => ordinalKey(value) === name) ?? false;
}

function singleFromBits(bits: number) {
  const bytes = new ArrayBuffer(4);
  const view = new DataView(bytes);
  view.setUint32(0, bits >>> 0, true);
  return view.getFloat32(0, true);
}

function singleUnits(bits: number) {
  const exponent = bits >>> 23 & 0xff;
  const fraction = bits & 0x7fffff;
  return exponent === 0 ? BigInt(fraction)
    : BigInt(0x800000 + fraction) << BigInt(exponent - 1);
}

function decimalSingle(value: string): number | typeof INVALID_SINGLE {
  if (!SINGLE_NUMBER.test(value)) return INVALID_SINGLE;
  const parts = SINGLE_PARTS.exec(value);
  if (!parts) return INVALID_SINGLE;
  const negative = parts[1] === '-';
  const fraction = parts[3] ?? parts[4] ?? '';
  let digits = `${parts[2] ?? ''}${fraction}`.replace(/^0+/u, '');
  if (!digits) return negative ? singleFromBits(0x80000000) : 0;
  let decimalExponent = Number(parts[5] ?? 0) - fraction.length;
  if (!Number.isSafeInteger(decimalExponent)) return decimalExponent < 0
    ? negative ? singleFromBits(0x80000000) : 0
    : INVALID_SINGLE;
  const trailing = /0+$/u.exec(digits)?.[0].length ?? 0;
  if (trailing) {
    digits = digits.slice(0, -trailing);
    decimalExponent += trailing;
  }
  const adjustedExponent = decimalExponent + digits.length - 1;
  if (adjustedExponent > 39) return INVALID_SINGLE;
  if (adjustedExponent < -46) return negative ? singleFromBits(0x80000000) : 0;
  let numerator = BigInt(digits), denominator = 1n;
  if (decimalExponent >= 0) numerator *= 10n ** BigInt(decimalExponent);
  else denominator = 10n ** BigInt(-decimalExponent);
  const scaledNumerator = numerator * SINGLE_SCALE;
  let low = 0, high = MAX_FINITE_SINGLE_BITS, floor = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (singleUnits(middle) * denominator <= scaledNumerator) {
      floor = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  const floorUnits = singleUnits(floor);
  let rounded = floor;
  if (floorUnits * denominator !== scaledNumerator) {
    const upperUnits = floor === MAX_FINITE_SINGLE_BITS
      ? SINGLE_OVERFLOW_UNITS : singleUnits(floor + 1);
    const midpoint = (floorUnits + upperUnits) * denominator;
    const comparison = scaledNumerator * 2n - midpoint;
    if (comparison > 0n || comparison === 0n && (floor & 1) === 1) rounded = floor + 1;
  }
  if (rounded > MAX_FINITE_SINGLE_BITS) return INVALID_SINGLE;
  return singleFromBits(negative ? rounded | 0x80000000 : rounded);
}

function parseCacheJson(value: string): unknown {
  return JSON.parse(value, (key: string, parsed: unknown, context?: { source: string }) => {
    if (key !== 'Score' || typeof parsed !== 'number') return parsed;
    if (!context) throw new TypeError('Expected source text for a cached similarity score.');
    return { [RAW_SINGLE]: context.source };
  });
}

function single(value: unknown, allowString = false): number | null | typeof INVALID_SINGLE {
  if (value == null) return null;
  if (allowString && typeof value === 'object' && RAW_SINGLE in value && typeof value[RAW_SINGLE] === 'string') {
    return decimalSingle(value[RAW_SINGLE]);
  }
  if (typeof value === 'string') {
    return allowString ? decimalSingle(value) : INVALID_SINGLE;
  } else if (typeof value !== 'number') return INVALID_SINGLE;
  if (!Number.isFinite(value)) return INVALID_SINGLE;
  const rounded = Math.fround(value);
  return Number.isFinite(rounded) ? rounded : INVALID_SINGLE;
}

function similarReference(reference: unknown, allowStringScore = false): SimilarReference | null {
  if (!reference) return null;
  const providerName = failureProperty(reference, 'ProviderName');
  if (typeof providerName !== 'string') return null;
  const providerId = failureProperty(reference, 'ProviderId');
  if (typeof providerId !== 'string') return null;
  const parsedScore = single(failureProperty(reference, 'Score'), allowStringScore);
  if (parsedScore === INVALID_SINGLE) return null;
  return { ProviderName: providerName, ProviderId: providerId, Score: parsedScore };
}

export function calculateSimilarScore(matchScore: unknown, order: number, position: number) {
  const parsedScore = single(matchScore);
  if (parsedScore === INVALID_SINGLE) throw new TypeError('Similar item score must be a finite Single value.');
  const positionProduct = Math.fround(Math.fround(position) * POSITION_STEP);
  const base = parsedScore ?? Math.fround(SINGLE_ONE - positionProduct);
  const boost = Math.fround(Math.fround(Math.max(0, 10 - order)) * PROVIDER_BOOST_STEP);
  const combined = Math.fround(base + boost);
  return combined < 0 ? Math.fround(0) : combined > 1 ? SINGLE_ONE : combined;
}

function referenceKey(name: unknown, id: unknown) {
  // Native uses an OrdinalIgnoreCase tuple comparer. JSON encoding keeps the
  // two arbitrary string components unambiguous even when either contains a
  // delimiter character.
  return JSON.stringify([ordinalKey(name), ordinalKey(id)]);
}

function providerId(item: SimilarItemIdentity, name: string) {
  const key = ordinalKey(name);
  const ids: Readonly<Record<string, unknown>> = Object(item.ProviderIds ?? {});
  const entry = Object.entries(ids).find(([candidate]) => ordinalKey(candidate) === key);
  return entry?.[1];
}

function cacheDocument(value: unknown): CachedSimilarReferences | null {
  if (!value || typeof value !== 'object') return null;
  const raw = failureProperty(value, 'References');
  if (!Array.isArray(raw)) return null;
  const expiresAt = failureProperty(value, 'ExpiresAt');
  if (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))) return null;
  const references: SimilarReference[] = [], rawReferences: readonly unknown[] = raw;
  for (const reference of rawReferences) {
    const parsed = similarReference(reference, true);
    if (!parsed) return null;
    references.push(parsed);
  }
  return { References: references, ExpiresAt: expiresAt };
}

function dotnetUtc(value: number) {
  // Whole-second values use seven fractional digits. Other values keep
  // the millisecond precision of the ISO string.
  const date = new Date(value);
  if (!(date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999)) throw new RangeError('Cache expiry exceeds the DateTime range.');
  const iso = date.toISOString();
  return date.getUTCMilliseconds() === 0 ? iso.replace('.000Z', '.0000000Z') : iso;
}

export function similarCachePath(cachePath: unknown, providerName: unknown, itemType: unknown, itemId: unknown) {
  if (!cachePath) return null;
  if (typeof cachePath !== 'string') throw new TypeError('A similarity cache path must be a string.');
  // Cache directory names use invariant lowercase. Provider IDs use ordinal
  // case-insensitive comparison.
  const directory = `${lowerInvariant(String(providerName))}-similar-${lowerInvariant(String(itemType))}`;
  const filename = `${lowerInvariant(String(itemId).replaceAll('-', ''))}.json`;
  const portable = (part: string) => !/[<>:"/\\|?*\x00-\x1f]|[. ]$/u.test(part)
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part) && Buffer.byteLength(part) <= 200;
  if (portable(directory) && portable(filename)) return path.join(cachePath, directory, filename);
  const digest = createHash('sha256').update(JSON.stringify([directory, filename])).digest('hex');
  return path.join(cachePath, 'encoded', digest + '.json');
}

export class SimilarItemsManager {
  declare readonly pathOptions: SimilarOptions;
  declare readonly fileSystem?: CacheFileSystem;
  declare providers: unknown[];
  declare readonly extensions: () => readonly unknown[];
  declare readonly logger: SimilarLogger;
  declare readonly now: () => number;

  constructor(options: SimilarOptions = {}) {
    const { fileSystem, providers = [], extensions = () => [], logger = {}, now = () => Date.now() } = options;
    this.pathOptions = options;
    this.fileSystem = fileSystem;
    this.providers = [...providers];
    this.extensions = extensions;
    this.logger = logger;
    this.now = now;
  }
  get cachePath() { return this.pathOptions.cachePath; }

  addParts(providers: readonly unknown[]) { this.providers = [...providers]; }

  discoverProviders(itemType: string) {
    return [...this.providers, ...this.extensions()]
      .filter(isSimilarProvider).filter(provider => {
        try { return providerSupports(provider, itemType); }
        catch (error) {
          this.logger.warn?.(error, `Could not read item types for similar items provider ${provider.name}`);
          return false;
        }
      });
  }

  movieRecommendations() {
    return this.discoverProviders('Movie').find(provider => provider.kind === 'local' &&
      provider.recommendations && !provider.recommendations.lifetime.aborted)?.recommendations;
  }

  matchingProviders(itemType: string, typeOptions?: SimilarTypeOptions | null) {
    const all = this.discoverProviders(itemType);
    const local = all.filter(provider => provider.kind === 'local');
    const enabled = typeOptions?.SimilarItemProviders ?? [];
    const remote = enabled.length ? all.filter(provider => provider.kind === 'remote' && isRemoteEnabled(provider, enabled)) : [];
    const matching = [...local, ...remote];
    const order = typeOptions?.SimilarItemProviderOrder?.length
      ? typeOptions.SimilarItemProviderOrder : typeOptions?.SimilarItemProviders;
    return matching.map((provider, index) => ({ provider, index,
      configured: providerOrder(order, provider.name) }))
      .sort((left, right) => left.configured - right.configured || left.index - right.index)
      .map(entry => entry.provider);
  }

  async #readCache(filename: string | null, signal?: AbortSignal) {
    if (!filename) return null;
    signal?.throwIfAborted();
    try {
      const fileSystem = this.fileSystem;
      if (!fileSystem) throw new TypeError('Reading a similarity cache requires a file system.');
      const info = await fileSystem.stat(filename);
      if (!info.isFile() || info.size === 0) return null;
      const document = cacheDocument(parseCacheJson(await fileSystem.readFile(filename, { encoding: 'utf8', signal })));
      return document && this.now() < Date.parse(document.ExpiresAt) ? document.References : null;
    } catch (error) {
      if (abortError(error, signal)) throw error;
      const code = failureProperty(error, 'code');
      if (code !== 'ENOENT' && code !== 'ENOTDIR') this.logger.warn?.(error, `Failed to read similar items cache from ${filename}`);
      return null;
    }
  }

  async #writeCache(filename: string | null, references: readonly SimilarReference[], duration: unknown, signal?: AbortSignal) {
    if (!filename || !references.length || duration == null) return;
    signal?.throwIfAborted();
    let temporary: string | null | undefined;
    const fileSystem = this.fileSystem;
    try {
      if (!fileSystem) throw new TypeError('Writing a similarity cache requires a file system.');
      const milliseconds = typeof duration === 'string' && SINGLE_NUMBER.test(duration.trim()) ? Number(duration) : duration;
      if (typeof milliseconds !== 'number' || !Number.isFinite(milliseconds)) throw new TypeError('Cache duration must be finite milliseconds.');
      const expiry = dotnetUtc(this.now() + milliseconds);
      await fileSystem.mkdir(path.dirname(filename), { recursive: true });
      temporary = `${filename}.${randomUUID().replaceAll('-', '')}.tmp`;
      const document = { References: references.map(reference => ({
        ProviderName: reference.ProviderName,
        ProviderId: reference.ProviderId,
        ...(reference.Score == null ? {} : { Score: reference.Score }),
      })), ExpiresAt: expiry };
      await fileSystem.writeFile(temporary, JSON.stringify(document), { signal });
      for (let attempt = 0; ; attempt++) {
        try { await fileSystem.rename(temporary, filename); break; }
        catch (error) {
          const code = failureProperty(error, 'code');
          if (process.platform !== 'win32' || attempt >= 3 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
          await delay(25 * 2 ** attempt, undefined, { signal });
        }
      }
      temporary = null;
    } catch (error) {
      if (abortError(error, signal)) throw error;
      this.logger.warn?.(error, `Failed to save similar items cache to ${filename}`);
    } finally {
      if (temporary && fileSystem) {
        try { await fileSystem.rm(temporary, { force: true }); }
        catch (error) { this.logger.debug?.(error, `Failed to delete temporary similar items cache file ${temporary}`); }
      }
    }
  }

  async #resolveReferences<Key>(references: readonly SimilarReference[], providerOrderIndex: number, itemType: string,
    context: SimilarContext<Key>, excludeIds: Set<string>, excludeKeys: Set<string>, requestedLimit: number) {
    if (!references.length) return [];
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 0) {
      throw new TypeError('Remote similar-items resolution limit must be a non-negative integer.');
    }
    if (requestedLimit === 0) return [];
    const lookup = new Map<string, { reference: SimilarReference; position: number }>();
    references.forEach((reference, position) => {
      const key = referenceKey(reference.ProviderName, reference.ProviderId);
      const previous = lookup.get(key), candidate = { reference, position };
      if (!previous || reference.Score != null && previous.reference.Score != null
        && (reference.Score > previous.reference.Score
          || reference.Score === previous.reference.Score && position < previous.position)
        || reference.Score == null && previous.reference.Score == null && position < previous.position) {
        lookup.set(key, candidate);
      }
    });
    const providerNames = new Map<string, string>();
    for (const { reference } of lookup.values()) {
      const key = ordinalKey(reference.ProviderName);
      if (!providerNames.has(key)) providerNames.set(key, reference.ProviderName);
    }
    const resolved = new Map<string, SimilarCandidate>();
    const lookupValues = [...lookup.values()];
    const lookupReferences = lookupValues.map(value => value.reference);
    const referencePositions = lookupValues.map(value => value.position);
    const seenCursors = new Set<string>();
    let after: SimilarCursor | undefined;
    while (resolved.size < requestedLimit) {
      const remaining = requestedLimit - resolved.size;
      const response = await context.resolveRemote(lookupReferences,
        { itemType, providerNames: [...providerNames.values()], providerOrderIndex,
          referencePositions, limit: remaining, after });
      const paged = !isUnpagedResult(response);
      const items = paged ? response?.items : response;
      if (!Array.isArray(items)) throw new TypeError('Remote similar-items resolver returned an invalid page.');
      if (paged && items.length > remaining) {
        throw new Error('Remote similar-items resolver exceeded its requested page limit.');
      }
      const pageItems: readonly SimilarItemIdentity[] = items;
      for (const item of pageItems) {
        if (excludeIds.has(context.idKey(String(item.Id)))) continue;
        const presentationKey = await context.presentationKey(item);
        if (excludeKeys.has(context.presentationKeyKey(presentationKey))) continue;
        for (const name of providerNames.values()) {
          const id = providerId(item, name);
          if (id == null) continue;
          const match = lookup.get(referenceKey(name, id));
          if (!match) continue;
          const value = { item, score: calculateSimilarScore(match.reference.Score, providerOrderIndex, match.position) };
          const key = context.presentationKeyKey(presentationKey), previous = resolved.get(key);
          if (!previous || previous.score < value.score) resolved.set(key, value);
          break;
        }
      }
      // Array resolvers are the native in-memory/SQLite contract and retain
      // their original all-at-once scoring behavior. PostgreSQL returns a
      // cursor page, allowing each query and hydration to use exactly the
      // manager's still-unfilled result allowance.
      if (!paged || resolved.size >= requestedLimit || response.nextCursor == null) break;
      const cursorKey = JSON.stringify(response.nextCursor);
      if (seenCursors.has(cursorKey)) throw new Error('Remote similar-items resolver repeated its cursor.');
      seenCursors.add(cursorKey);
      after = response.nextCursor;
    }
    for (const [key, value] of resolved) {
      excludeIds.add(context.idKey(String(value.item.Id)));
      excludeKeys.add(key);
    }
    return [...resolved.values()];
  }

  async getSimilarItems<Key, User>({ item, itemType, typeOptions, catalog, excludeArtistIds = [],
    user = null, fields = [], limit, signal, idKey, presentationKey, presentationKeyKey,
    resolveRemote, filterAccess = value => value }: SimilarRequest<Key, User>) {
    const requestedLimit = limit ?? 50;
    const context = { idKey, presentationKey, presentationKeyKey, resolveRemote };
    const orderedProviders = this.matchingProviders(itemType, typeOptions);
    const allResults: SimilarCandidate[] = [];
    const excludeIds = new Set([idKey(String(item.Id))]);
    const excludeKeys = new Set([presentationKeyKey(await presentationKey(item))]);

    for (const [providerOrderIndex, provider] of orderedProviders.entries()) {
      if (allResults.length >= requestedLimit || signal?.aborted) break;
      try {
        if (provider.kind === 'local') {
          const query: SimilarProviderQuery<User> = { user, limit: requestedLimit - allResults.length, fields,
            excludeItemIds: [...excludeIds], excludeArtistIds };
          if (typeof provider.getItems !== 'function') throw new TypeError('A local similar items provider must supply items.');
          const items: unknown = await provider.getItems(item, catalog ? { ...query, catalog: catalog(query) } : query, signal);
          if (typeof items === 'string' || !isReferenceBatch(items)) throw new TypeError('A local similar items provider must return iterable items.');
          let position = -1;
          for await (const result of items) {
            position++;
            if (signal?.aborted) break;
            if (!isSimilarIdentity(result)) continue;
            const id = idKey(String(result.Id)), key = presentationKeyKey(await presentationKey(result));
            const newId = !excludeIds.has(id), newKey = !excludeKeys.has(key);
            excludeIds.add(id); excludeKeys.add(key);
            if (newId && newKey) allResults.push({ item: result,
              score: calculateSimilarScore(null, providerOrderIndex, position) });
          }
        } else {
          const filename = similarCachePath(provider.cachePath ?? this.cachePath, provider.name, itemType, item.Id);
          const cached = await this.#readCache(filename, signal);
          if (cached !== null) {
            allResults.push(...await this.#resolveReferences(cached, providerOrderIndex, itemType,
              context, excludeIds, excludeKeys, requestedLimit - allResults.length));
            continue;
          }
          const query: SimilarProviderQuery<User> = { user, limit: requestedLimit - allResults.length, fields,
            excludeItemIds: [...excludeIds], excludeArtistIds };
          const collected: SimilarReference[] = [], pending: SimilarReference[] = [];
          let remaining = requestedLimit - allResults.length;
          if (typeof provider.getReferences !== 'function') throw new TypeError('A remote similar items provider must supply references.');
          const references: unknown = await provider.getReferences(item, query, signal);
          if (typeof references === 'string' || !isReferenceBatch(references)) throw new TypeError('A remote similar items provider must return iterable references.');
          for await (const rawReference of references) {
            const reference = similarReference(rawReference);
            if (!reference) throw new TypeError(`Similar items provider ${provider.name} returned an invalid reference.`);
            collected.push(reference); pending.push(reference);
            if (pending.length >= REMOTE_BATCH_SIZE) {
              const resolved = await this.#resolveReferences(pending, providerOrderIndex, itemType,
                context, excludeIds, excludeKeys, remaining);
              allResults.push(...resolved); remaining -= resolved.length; pending.length = 0;
              if (remaining <= 0 || collected.length >= MAX_REMOTE_REFERENCES) break;
            }
          }
          if (pending.length) allResults.push(...await this.#resolveReferences(pending, providerOrderIndex,
            itemType, context, excludeIds, excludeKeys, remaining));
          if (filename && collected.length) {
            const duration = provider.cacheDuration;
            await this.#writeCache(filename, collected, await (typeof duration === 'function' ? duration.call(provider) : duration), signal);
          }
        }
      } catch (error) {
        if (abortError(error, signal)) break;
        this.logger.warn?.(error, `Similar items provider ${provider.name} failed for item ${item.Id}`);
      }
    }

    const ordered = allResults.sort((left, right) => right.score - left.score)
      .slice(0, Math.max(0, requestedLimit)).map(entry => entry.item);
    return await filterAccess(ordered, signal);
  }
}



export const similarItemsLimits = Object.freeze({ remoteBatchSize: REMOTE_BATCH_SIZE,
  maxRemoteReferences: MAX_REMOTE_REFERENCES });
