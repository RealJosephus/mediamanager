import path from 'node:path';
import * as fs from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { md5Guid } from '@mediamanager/plugin-sdk/core/identity';
import { decodeNativeTextEncoding } from '@mediamanager/plugin-sdk/core/native-text';
import { XmlError } from '@mediamanager/plugin-sdk/core/xml';
import { clrTrim } from '@mediamanager/plugin-sdk/metadata/whitespace';
import { safeOutboundFetch } from '@mediamanager/plugin-sdk/metadata/outbound-fetch';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '@mediamanager/plugin-sdk/storage/ordinal-comparer';
import { dateTicks } from '@mediamanager/plugin-sdk/library/records';
import { hasXmlTvRoot, indexXmlTv } from './reader.js';
import type { XmlTvIndex, XmlTvProgram } from './reader.js';
import { nativeXmlTvProgramEtag, xmlTvEtagPrefix } from './program-etag.js';
import type { ListingsProviderInfo, ListingsRequest } from '@mediamanager/plugin-sdk/live-tv/listings-provider-types';
import type { StorageBytes, StorageReadHandle, StorageRequest, StorageStat } from '@mediamanager/plugin-sdk/storage/contracts';
import type { ExactInteger } from '@mediamanager/plugin-sdk/storage/range';

interface XmlTvCacheStat {
  dev?: number | bigint;
  ino?: number | bigint;
  size: ExactInteger;
  mtimeNs?: bigint;
  ctimeNs?: bigint;
  mtimeMs: bigint | number;
  ctimeMs?: bigint | number;
  isFile(): boolean;
}

interface XmlTvCacheFile {
  writeFile(bytes: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

export interface XmlTvFileSystem {
  stat(filename: string, options: { bigint: true }): Promise<XmlTvCacheStat>;
  mkdir(filename: string, options: { recursive: true }): Promise<unknown>;
  realpath(filename: string): Promise<string>;
  open(filename: string, flags: 'w'): Promise<XmlTvCacheFile>;
  unlink(filename: string): Promise<void>;
  rename(source: string, destination: string): Promise<void>;
  readFile(filename: string, options: { signal: AbortSignal }): Promise<Uint8Array>;
}

export interface XmlTvSource {
  stat(path: string, options: StorageRequest): Promise<StorageStat | null>;
  openRead(path: string, options: StorageRequest): Promise<StorageReadHandle>;
}

export interface XmlTvOptions {
  cachePath?: string | null;
  source?: XmlTvSource;
  preferredMetadataLanguage?: string | null | (() => string | null | undefined);
  fetch?: typeof globalThis.fetch;
  fileSystem?: XmlTvFileSystem;
  now?(): number;
  logger?: { error?(cause: unknown): unknown };
  downloadTimeoutMs?: number;
  maxDecompressedBytes?: number;
  maxIndexCacheBytes?: number;
  indexTtlMs?: number;
}

interface CachedIndex {
  version: string;
  controller: AbortController;
  readers: number;
  settled: boolean;
  bytes: number;
  lastUsed: number;
  pending: Promise<XmlTvIndex>;
}

interface CacheWork {
  pending: Set<Promise<unknown>>;
  invalidation?: Promise<unknown>;
}

interface LoadedXmlTvFile {
  filename: string;
  version: string;
  index?: XmlTvIndex;
}

const categoryNames = ['Kids', 'Movie', 'News', 'Sports'] as const;
type XmlTvCategoryOptions = Pick<ListingsProviderInfo, `${typeof categoryNames[number]}Categories`>;

const age = 3600000, timeoutMilliseconds = 900000;
const indexLimit = 8;
// Installed packages have distinct module URLs but can share an explicit cache root.
const temporaryFileRegistry = (globalThis as typeof globalThis & Record<symbol, unknown>)[Symbol.for('mediamanager.xmltv.temporaryFiles')] ??= new Set<string>();
if (!(temporaryFileRegistry instanceof Set)) throw new TypeError('The XMLTV temporary file registry must be a set.');
const activeTemporaryFiles: Set<unknown> = temporaryFileRegistry;
const defaults = { KidsCategories: ['kids', 'family', 'children', 'childrens', 'disney'],
  MovieCategories: ['movie'], NewsCategories: ['news', 'journalism', 'documentary', 'current affairs'],
  SportsCategories: ['sports', 'basketball', 'baseball', 'football'] };
const error = (code: string, message: string, cause?: unknown) => Object.assign(new Error(message, cause ? { cause } : undefined), { code });
const invalidXmlTvDocument = () => Object.assign(new XmlError('The downloaded XMLTV file has no tv root element.'), {
  code: 'invalid-xmltv-document'
});
const aborted = (cause: unknown): boolean => {
  const reason: Readonly<Record<string, unknown>> = Object(cause);
  return reason.code === 'ABORT_ERR' || reason.name === 'AbortError' || reason.name === 'TimeoutError';
};

function errorCode(cause: unknown): unknown {
  if (cause == null) throw new TypeError(`Cannot read properties of ${cause} (reading 'code')`);
  const failure: Readonly<Record<string, unknown>> = Object(cause);
  return failure.code;
}
// The designated runtime's array FirstOrDefault returns the default for null
// icon/rating arrays, as observed through its actual listings provider.
const first = <Value>(value?: readonly Value[] | null): Value | undefined => value?.[0];
const missingCodes: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'not-found', 'not-directory',
  'permission-denied', 'unmapped-path', 'invalid-path']);
const fileVersion = (stat: XmlTvCacheStat) => [stat.dev, stat.ino, stat.size, stat.mtimeNs ?? stat.mtimeMs, stat.ctimeNs ?? stat.ctimeMs].join(':');

function xmlText(bytes: Uint8Array | ArrayBuffer, validateEncoding = true): string {
  const value = Buffer.isBuffer(bytes) ? bytes : bytes instanceof Uint8Array
    ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : Buffer.from(bytes);
  const utf32le = value.length >= 4 && (value[0] === 0xff && value[1] === 0xfe && value[2] === 0 && value[3] === 0
    || value[0] === 60 && value[1] === 0 && value[2] === 0 && value[3] === 0);
  const utf32be = value.length >= 4 && (value[0] === 0 && value[1] === 0 && value[2] === 0xfe && value[3] === 0xff
    || value[0] === 0 && value[1] === 0 && value[2] === 0 && value[3] === 60);
  const bomUtf8 = value.length >= 3 && value[0] === 0xef && value[1] === 0xbb && value[2] === 0xbf;
  const bomUtf16le = !utf32le && value.length >= 2 && value[0] === 0xff && value[1] === 0xfe;
  const bomUtf16be = !utf32be && value.length >= 2 && value[0] === 0xfe && value[1] === 0xff;
  const signature = utf32le ? 'utf-32le' : utf32be ? 'utf-32be'
    : bomUtf16le || value[0] === 60 && value[1] === 0 ? 'utf-16le'
      : bomUtf16be || value[0] === 0 && value[1] === 60 ? 'utf-16be' : 'utf-8';
  const declaration = decodeNativeTextEncoding(value.subarray(0, Math.min(value.length, 1024)), signature).match(/^\uFEFF?<\?xml\s+[^?]*encoding\s*=\s*['"]([^'"]+)['"]/u);
  const declared = declaration?.[1].toLowerCase();
  const encoding = !declared || declared === 'utf-16' && signature.startsWith('utf-16')
    || declared === 'utf-32' && signature.startsWith('utf-32') ? signature : declared;
  if (!validateEncoding) return decodeNativeTextEncoding(value, encoding);
  try {
    if (['utf-32', 'utf-32le', 'utf-32be'].includes(encoding)) {
      const littleEndian = utf32le || !utf32be && encoding !== 'utf-32be';
      const offset = value.length >= 4 && (value[0] === 0xff && value[1] === 0xfe || value[2] === 0xfe && value[3] === 0xff) ? 4 : 0;
      if ((value.length - offset) % 4) throw new Error('An XML UTF-32 code unit is incomplete.');
      for (let index = offset; index < value.length; index += 4) {
        const scalar = littleEndian ? value.readUInt32LE(index) : value.readUInt32BE(index);
        if (scalar > 0x10ffff || scalar >= 0xd800 && scalar <= 0xdfff) throw new Error('An XML UTF-32 scalar is invalid.');
      }
      return decodeNativeTextEncoding(value, encoding);
    }
    if (/^utf-?(?:8|16(?:le|be)?)$/u.test(encoding)) {
      // XmlReader uses throwing decoders. Decode once without duplicating the buffer.
      const resolvedEncoding = bomUtf16be ? 'utf-16be' : bomUtf16le ? 'utf-16le' : bomUtf8 ? 'utf-8' : encoding;
      return new TextDecoder(resolvedEncoding, { fatal: true }).decode(value);
    }
    return decodeNativeTextEncoding(value, encoding);
  } catch (cause) {
    const failure: Readonly<Record<string, unknown>> = Object(cause);
    throw new XmlError('The XML byte encoding is invalid: ' + String(failure.message));
  }
}

export function xmlTvProgramInfo(program: XmlTvProgram, supplied: XmlTvCategoryOptions = {}) {
  const info: XmlTvCategoryOptions = { ...defaults, ...supplied };
  const episode = program.Episode;
  const Genres = program.Categories.filter(value => clrTrim(value));
  const image = first(program.Icons)?.Source, rating = first(program.Ratings)?.Value;
  const episodeImage = program.Images?.find(value => value.Type === 'Still')?.Path;
  const backdrop = program.Images?.find(value => value.Type === 'Backdrop')?.Path;
  const result = { Id: program.ChannelId + '_' + program.StartDate.offsetDate, ChannelId: program.ChannelId,
    StartDate: program.StartDate.utc, EndDate: program.EndDate.utc, Name: program.Title, Overview: program.Description,
    EpisodeNumber: episode?.Episode ?? null, EpisodeTitle: episode?.Title ?? null, Genres,
    ProductionYear: program.CopyrightDate ? Number(program.CopyrightDate.offsetDate.slice(0, 4)) : null,
    SeasonNumber: episode?.Series ?? null, IsSeries: episode?.Episode != null,
    IsRepeat: program.IsPreviouslyShown && !program.IsNew, IsPremiere: program.Premiere !== null, IsLive: program.IsLive,
    IsKids: false, IsMovie: false, IsNews: false, IsSports: false, IsSubjectToBlackout: false, IsEducational: false,
    ImageUrl: image || null, HasImage: !!image, BackdropImageUrl: backdrop || null, ThumbImageUrl: episodeImage || null,
    OfficialRating: rating || null, CommunityRating: program.StarRatings?.[0]?.StarRating == null ? null : Math.fround(program.StarRatings[0].StarRating),
    SeriesId: episode?.Episode == null || program.Title === null ? null : md5Guid(program.Title),
    ProviderIds: {}, SeriesProviderIds: {} };
  for (const name of categoryNames) {
    const categories = info[`${name}Categories`];
    if (categories === null && Genres.length) throw new TypeError("Value cannot be null. (Parameter 'source')");
    result[`Is${name}`] = Genres.some(genre => {
      if (categories === undefined) throw new TypeError("Cannot read properties of undefined (reading 'some')");
      return categories?.some(value => ordinalIgnoreCaseEquals(genre, value)) ?? false;
    });
  }
  let ShowId: string;
  if (!program.ProgramId || !clrTrim(program.ProgramId)) {
    let unique = (program.Title ?? '') + (episode?.Title ?? '');
    if (result.SeasonNumber !== null) unique = '-' + result.SeasonNumber;
    if (result.EpisodeNumber !== null) unique = '-' + result.EpisodeNumber;
    ShowId = md5Guid(unique);
    if (result.IsSeries && !result.IsRepeat && (result.EpisodeNumber ?? 0) === 0) ShowId += String(dateTicks(result.StartDate));
  } else ShowId = program.ProgramId;
  if (result.IsMovie) { result.IsSeries = false; result.EpisodeNumber = null; result.EpisodeTitle = null; }
  const identified = { ...result, ShowId };
  const fingerprint = nativeXmlTvProgramEtag(identified);
  return fingerprint.etag === null ? identified : { ...identified, Etag: fingerprint.etag };
}

export function xmlTvCacheFile(root: string, id: unknown): string {
  const identity = id ?? '';
  if (!path.isAbsolute(root) || typeof identity !== 'string' || /[\\/:\0]/u.test(identity)) {
    throw error('invalid-path', 'The XMLTV cache identity must name an owned child file.');
  }
  return path.join(root, identity + '.xml');
}

/** XMLTV listings with owned cache files and mapped local source access. */
export function createXmlTvListingsProvider(pathOptions: XmlTvOptions = {}) {
  const { source, preferredMetadataLanguage = 'en', fetch: fetchImpl = globalThis.fetch,
    fileSystem = fs, now = Date.now, logger = {}, downloadTimeoutMs = timeoutMilliseconds,
    maxDecompressedBytes = 256 * 1024 * 1024, maxIndexCacheBytes = 128 * 1024 * 1024, indexTtlMs = age } = pathOptions;
  const getCachePath = () => {
    const cachePath = pathOptions.cachePath;
    if (typeof cachePath !== 'string' || !path.isAbsolute(cachePath)) throw new TypeError('XMLTV requires an absolute owned cache directory.');
    return cachePath;
  };
  getCachePath();
  const failures = new Map<string, number>(), indexes = new Map<string, CachedIndex>(), cacheWork = new Map<string, CacheWork>();
  const lifetime = new AbortController(), work = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined, cachedIndexBytes = 0;
  const evictIndex = (filename: string) => {
    const existing = indexes.get(filename);
    if (!existing) return;
    indexes.delete(filename);
    cachedIndexBytes = Math.max(0, cachedIndexBytes - existing.bytes);
  };
  const pruneIndexes = (current = now()) => {
    for (const [key, value] of indexes) {
      if (value.readers === 0 && value.settled && current - value.lastUsed > indexTtlMs) evictIndex(key);
    }
    for (const [key, value] of indexes) {
      if (indexes.size <= indexLimit && cachedIndexBytes <= maxIndexCacheBytes) break;
      if (value.readers === 0 && value.settled) evictIndex(key);
    }
  };
  const report = (cause: unknown) => { try { void Promise.resolve(logger.error?.(cause)).catch(() => {}); } catch { /* Diagnostics do not replace I/O. */ } };
  const exists = async (filename: string): Promise<XmlTvCacheStat | null> => {
    try { const stat = await fileSystem.stat(filename, { bigint: true }); return stat.isFile() ? stat : null; }
    catch (cause) { if (missingCodes.has(errorCode(cause))) return null; throw cause; }
  };
  const removeTemp = async (filename: string) => { try { await fileSystem.unlink(filename); } catch (cause) { if (errorCode(cause) !== 'ENOENT') report(cause); } };
  const invoke = <Result>(operation: () => Result | PromiseLike<Result>): Promise<Result> => {
    if (lifetime.signal.aborted) return Promise.reject(Object.assign(new Error('The XMLTV provider is closing.'), { status: 503 }));
    const pending = Promise.resolve().then(operation); work.add(pending);
    const finished = () => work.delete(pending); pending.then(finished, finished); return pending;
  };
  const optionsSignal = (signal?: AbortSignal) => signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  const language = (info: ListingsProviderInfo) => info.PreferredLanguage && clrTrim(info.PreferredLanguage) ? info.PreferredLanguage
    : typeof preferredMetadataLanguage === 'function' ? preferredMetadataLanguage() : preferredMetadataLanguage;
  // Reads can overlap. Invalidating waits for earlier readers to finish
  // publishing and makes subsequent reads wait for the removal.
  const withCacheFile = <Result>(filename: string, invalidate: boolean, operation: () => Result | PromiseLike<Result>): Promise<Result> => {
    const key = process.platform === 'win32' ? ordinalIgnoreCaseKey(filename) : filename;
    let state = cacheWork.get(key);
    if (!state) { state = { pending: new Set() }; cacheWork.set(key, state); }
    const ready = invalidate ? Promise.allSettled(state.pending) : state.invalidation;
    const pending = Promise.resolve(ready).then(operation);
    state.pending.add(pending);
    if (invalidate) state.invalidation = pending.catch(() => {});
    return pending.finally(() => {
      state.pending.delete(pending);
      if (!state.pending.size) cacheWork.delete(key);
    });
  };
  const getXml = async (info: ListingsProviderInfo, filename: string, signal: AbortSignal, rejectedVersion?: string): Promise<LoadedXmlTvFile> => {
    const cacheRoot = path.dirname(filename);
    const existing = await exists(filename), current = now();
    const cached = existing && fileVersion(existing) !== rejectedVersion ? existing : null;
    const loadedFile = (stat: XmlTvCacheStat, index?: XmlTvIndex) => ({ filename, version: fileVersion(stat), index });
    if (cached && Number(cached.mtimeMs) >= current - age) return loadedFile(cached);
    const sourcePath = info.Path;
    if (sourcePath == null) throw new TypeError('The XMLTV path is null.');
    const remote = /^http/iu.test(sourcePath);
    for (const [key, ts] of failures) {
      if (current - ts >= age) failures.delete(key);
    }
    const failed = failures.get(sourcePath);
    if (remote && failed !== undefined && current - failed < age) {
      if (cached) return loadedFile(cached);
      throw error('download-backoff', 'Skipping the XMLTV download after a recent failure: ' + sourcePath);
    }
    await fileSystem.mkdir(cacheRoot, { recursive: true });
    const physicalRoot = await fileSystem.realpath(cacheRoot), temporary = filename + '.tmp';
    const physicalTemporary = path.join(physicalRoot, path.basename(temporary));
    const temporaryIdentity = process.platform === 'win32' ? ordinalIgnoreCaseKey(physicalTemporary) : physicalTemporary;
    const timeout = new AbortController(), timer = setTimeout(() => timeout.abort(), downloadTimeoutMs);
    timer.unref?.();
    const downloadSignal = AbortSignal.any([signal, timeout.signal]);
    let handle: XmlTvCacheFile | undefined, input: StorageBytes | null;
    let sourceHandle: StorageReadHandle | undefined, response: Response | undefined;
    let ownsTemporary = false;
    try {
      let original = sourcePath;
      if (remote) {
        response = await safeOutboundFetch(sourcePath, { fetch: fetchImpl, signal: downloadSignal,
          allowedPrivateOrigins: [new URL(sourcePath).origin] });
        if (!response.ok) throw Object.assign(error('http-error', 'Response status code does not indicate success: ' + response.status + '.'), { httpStatus: response.status });
        original = response.url || sourcePath; input = response.body;
        if (!input) throw error('empty-download', 'Downloaded XMLTV file is empty: ' + sourcePath);
      } else {
        if (!source?.openRead) throw Object.assign(new Error('The XMLTV source has no mapped storage access.'), { code: 'unmapped-path' });
        sourceHandle = await source.openRead(sourcePath, { signal: downloadSignal }); input = sourceHandle.stream;
      }
      if (activeTemporaryFiles.has(temporaryIdentity)) throw error('EBUSY', 'The XMLTV temporary file is already in use.');
      activeTemporaryFiles.add(temporaryIdentity); ownsTemporary = true;
      const destination = handle = await fileSystem.open(temporary, 'w');
      const compressed = ['.gz', '.gzip'].includes(path.extname(original.split('?')[0]).toLowerCase());
      let writtenBytes = 0;
      const writeChunk = async (chunk: Uint8Array) => {
        writtenBytes += chunk.byteLength;
        if (writtenBytes > maxDecompressedBytes) {
          throw error('size-limit-exceeded', `The XMLTV file exceeded the maximum allowed size of ${maxDecompressedBytes} bytes.`);
        }
        await destination.writeFile(chunk);
      };
      if (compressed) {
        await pipeline(Readable.from(input), createGunzip(), async (stream: AsyncIterable<Uint8Array>) => {
          for await (const chunk of stream) await writeChunk(chunk);
        }, { signal: downloadSignal });
      } else for await (const chunk of input) { downloadSignal.throwIfAborted(); await writeChunk(chunk); }
      await handle.close(); handle = undefined;
      const downloaded = await exists(temporary);
      if (!downloaded?.size) throw error('empty-download', 'Downloaded XMLTV file is empty: ' + sourcePath);
      const bytes = await fileSystem.readFile(temporary, { signal: downloadSignal });
      let index: XmlTvIndex | undefined;
      try { index = indexXmlTv(xmlText(bytes), downloadSignal); }
      catch (cause) {
        if (compressed || cached || !(cause instanceof XmlError)) throw cause;
        // Native can publish an incomplete plain XMLTV document on a cold
        // cache. Keep that behavior when its XMLTV root was actually read.
        if (!hasXmlTvRoot(xmlText(bytes, false))) throw invalidXmlTvDocument();
      }
      if (index && !index.hasTvRoot) throw invalidXmlTvDocument();
      if (sourceHandle) { const closingSource = sourceHandle; sourceHandle = undefined; await closingSource.close(); }
      downloadSignal.throwIfAborted();
      await fileSystem.rename(temporary, filename);
      const published = await exists(filename);
      if (!published) throw error('ENOENT', 'The published XMLTV file is unavailable.');
      failures.delete(sourcePath);
      return loadedFile(published, index);
    } catch (cause) {
      if (handle) { try { await handle.close(); } catch (closeError) { report(closeError); } handle = undefined; }
      // Cleanup owns the path until unlink completes, so a writer admitted
      // during that await cannot lose its newly opened temporary file.
      if (!ownsTemporary && !activeTemporaryFiles.has(temporaryIdentity)) {
        activeTemporaryFiles.add(temporaryIdentity); ownsTemporary = true;
      }
      if (ownsTemporary) await removeTemp(temporary);
      if (signal.aborted) throw signal.reason ?? cause;
      if (remote && errorCode(cause) !== 'EBUSY' && (cached || errorCode(cause) !== 'invalid-xmltv-document')) failures.set(sourcePath, now());
      report(cause);
      const retained = await exists(filename);
      if (retained && fileVersion(retained) !== rejectedVersion) return loadedFile(retained);
      if (timeout.signal.aborted || aborted(cause)) {
        throw error('ETIMEDOUT', 'Timed out downloading the XMLTV file from ' + sourcePath, cause);
      }
      throw cause;
    } finally {
      clearTimeout(timer);
      if (ownsTemporary) activeTemporaryFiles.delete(temporaryIdentity);
      try { await sourceHandle?.close(); } finally { try { await response?.body?.cancel(); } catch { /* A consumed body is already released. */ } }
    }
  };
  const loadVersion = async ({ filename, version, index }: LoadedXmlTvFile, signal: AbortSignal): Promise<XmlTvIndex> => {
    signal.throwIfAborted();
    const current = now();
    pruneIndexes(current);
    let entry = indexes.get(filename);
    if (entry?.version !== version) {
      if (entry) evictIndex(filename);
      const controller = new AbortController();
      const owned = optionsSignal(controller.signal);
      const created: CachedIndex = { version, controller, readers: 0, settled: Boolean(index), bytes: index?.estimatedBytes ?? 0, lastUsed: current,
        pending: index ? Promise.resolve(index) : invoke(async () => {
          const stat = await fileSystem.stat(filename, { bigint: true });
          if (maxDecompressedBytes > 0 && BigInt(stat.size) > BigInt(maxDecompressedBytes)) {
            throw error('size-limit-exceeded', `The cached XMLTV file exceeded the maximum allowed size of ${maxDecompressedBytes} bytes.`);
          }
          const bytes = await fileSystem.readFile(filename, { signal: owned });
          owned.throwIfAborted();
          return indexXmlTv(xmlText(bytes), owned);
        }) };
      entry = created;
      cachedIndexBytes += created.bytes;
      created.pending.then(loaded => {
        created.settled = true;
        const delta = (loaded?.estimatedBytes ?? 0) - created.bytes;
        created.bytes = loaded?.estimatedBytes ?? 0;
        if (indexes.get(filename) === created) {
          cachedIndexBytes = Math.max(0, cachedIndexBytes + delta);
          pruneIndexes(now());
        }
      }, () => {
        created.settled = true;
        if (indexes.get(filename) === created) evictIndex(filename);
      });
    } else {
      entry.lastUsed = current;
    }
    indexes.delete(filename);
    indexes.set(filename, entry);
    pruneIndexes(current);

    let abort: (() => void) | undefined;
    entry.readers++;
    try {
      const canceled = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      });
      return await Promise.race([entry.pending, canceled]);
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
      entry.lastUsed = now();
      if (--entry.readers === 0 && !entry.settled) {
        if (indexes.get(filename) === entry) evictIndex(filename);
        entry.controller.abort();
      } else if (entry.readers === 0) {
        pruneIndexes(entry.lastUsed);
      }
    }
  };
  const load = async (info: ListingsProviderInfo, signal: AbortSignal): Promise<XmlTvIndex> => {
    signal.throwIfAborted();
    const filename = xmlTvCacheFile(path.resolve(getCachePath()), info.Id);
    return withCacheFile(filename, false, async () => {
      const cached = await getXml(info, filename, signal);
      const index = await loadVersion(cached, signal);
      if (index.hasTvRoot) return index;
      // Refill a different document type left fresh by an earlier version.
      const replacement = await loadVersion(await getXml(info, filename, signal, cached.version), signal);
      if (!replacement.hasTvRoot) throw invalidXmlTvDocument();
      return replacement;
    });
  };
  const getChannels = async (info: ListingsProviderInfo, signal?: AbortSignal) => {
    const combined = optionsSignal(signal), index = await load(info, combined);
    combined.throwIfAborted();
    return index.channels(language(info), combined);
  };
  return Object.freeze({ type: 'xmltv', name: 'XmlTV', setupPage: 'xmltv', programEtagPrefix: xmlTvEtagPrefix, get cachePath() { return getCachePath(); },
    invalidateCache(id: string | null | undefined, { signal }: ListingsRequest = {}) {
      return invoke(() => {
        let filename: string;
        try { filename = xmlTvCacheFile(path.resolve(getCachePath()), id); }
        catch (cause) { if (errorCode(cause) === 'invalid-path') return; throw cause; }
        return withCacheFile(filename, true, async () => {
          optionsSignal(signal).throwIfAborted();
          evictIndex(filename);
          try { await fileSystem.unlink(filename); }
          catch (cause) { if (!['ENOENT', 'not-found'].some(code => code === errorCode(cause))) throw cause; }
        });
      });
    },
    getPrograms(info: ListingsProviderInfo, channelId: string, startDateUtc: string, endDateUtc: string, { signal }: ListingsRequest = {}) {
      return invoke(async () => {
        if (typeof channelId !== 'string' || !clrTrim(channelId)) throw new TypeError("Value cannot be null. (Parameter 'channelId')");
        const combined = optionsSignal(signal), index = await load(info, combined);
        combined.throwIfAborted();
        return index.programs({ channelId, startDateUtc, endDateUtc, language: language(info), signal: combined }).map(program => xmlTvProgramInfo(program, info));
      });
    },
    getChannels(info: ListingsProviderInfo, { signal }: ListingsRequest = {}) {
      return invoke(async () => (await getChannels(info, signal)).map(channel => ({
        Id: channel.Id, Name: channel.DisplayName, ImageUrl: first(channel.Icons)?.Source || null,
        Number: channel.Number && clrTrim(channel.Number) ? channel.Number : channel.Id, ChannelType: 'TV' })));
    },
    getLineups(info: ListingsProviderInfo, _country: string | null, _location: string | null, { signal }: ListingsRequest = {}) {
      return invoke(async () => (await getChannels(info, signal)).map(channel => ({ Id: channel.Id, Name: channel.DisplayName })));
    },
    validate(info: ListingsProviderInfo, _validateLogin: boolean, _validateListings: boolean, { signal }: ListingsRequest = {}) {
      return invoke(async () => {
        optionsSignal(signal).throwIfAborted(); if (info.Path) failures.delete(info.Path);
        if (info.Path === null || info.Path === undefined) throw new TypeError('The XMLTV path is null.');
        if (!/^http/iu.test(info.Path)) {
          let exists = false;
          try { exists = (await source?.stat(info.Path, { signal: optionsSignal(signal) }))?.kind === 'file'; }
          catch (cause) { if (!missingCodes.has(errorCode(cause))) throw cause; }
          if (!exists) throw error('ENOENT', 'Could not find the XmlTv file specified:');
        }
      });
    },
    close() {
      lifetime.abort();
      return closing ??= (async () => { while (work.size) await Promise.allSettled([...work]); indexes.clear(); cachedIndexBytes = 0; })();
    },
  });
}
