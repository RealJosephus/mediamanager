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
import { nativeXmlTvProgramEtag } from './program-etag.js';

const age = 3600000, timeoutMilliseconds = 900000;
const indexLimit = 8;
// Installed packages have distinct module URLs but can share an explicit cache root.
const activeTemporaryFiles = globalThis[Symbol.for('mediamanager.xmltv.temporaryFiles')] ??= new Set();
const defaults = { KidsCategories: ['kids', 'family', 'children', 'childrens', 'disney'],
  MovieCategories: ['movie'], NewsCategories: ['news', 'journalism', 'documentary', 'current affairs'],
  SportsCategories: ['sports', 'basketball', 'baseball', 'football'] };
const error = (code, message, cause) => Object.assign(new Error(message, cause ? { cause } : undefined), { code });
const invalidXmlTvDocument = () => Object.assign(new XmlError('The downloaded XMLTV file has no tv root element.'), {
  code: 'invalid-xmltv-document'
});
const aborted = cause => cause?.code === 'ABORT_ERR' || ['AbortError', 'TimeoutError'].includes(cause?.name);
// The designated runtime's array FirstOrDefault returns the default for null
// icon/rating arrays, as observed through its actual listings provider.
const first = value => value?.[0];
const missingCodes = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'not-found', 'not-directory', 'permission-denied', 'unmapped-path', 'invalid-path']);
const fileVersion = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs ?? stat.mtimeMs, stat.ctimeNs ?? stat.ctimeMs].join(':');

function xmlText(bytes, validateEncoding = true) {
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
  } catch (cause) { throw new XmlError('The XML byte encoding is invalid: ' + cause.message); }
}

export function xmlTvProgramInfo(program, supplied = {}) {
  const info = { ...defaults, ...supplied }, episode = program.Episode;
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
  for (const name of ['Kids', 'Movie', 'News', 'Sports']) {
    const categories = info[name + 'Categories'];
    if (categories === null && Genres.length) throw new TypeError("Value cannot be null. (Parameter 'source')");
    result['Is' + name] = Genres.some(genre => categories.some(value => ordinalIgnoreCaseEquals(genre, value)));
  }
  if (!program.ProgramId || !clrTrim(program.ProgramId)) {
    let unique = (program.Title ?? '') + (episode?.Title ?? '');
    if (result.SeasonNumber !== null) unique = '-' + result.SeasonNumber;
    if (result.EpisodeNumber !== null) unique = '-' + result.EpisodeNumber;
    result.ShowId = md5Guid(unique);
    if (result.IsSeries && !result.IsRepeat && (result.EpisodeNumber ?? 0) === 0) result.ShowId += String(dateTicks(result.StartDate));
  } else result.ShowId = program.ProgramId;
  if (result.IsMovie) { result.IsSeries = false; result.EpisodeNumber = null; result.EpisodeTitle = null; }
  const fingerprint = nativeXmlTvProgramEtag(result); if (fingerprint.etag !== null) result.Etag = fingerprint.etag;
  return result;
}

export function xmlTvCacheFile(root, id) {
  const identity = id ?? '';
  if (!path.isAbsolute(root) || typeof identity !== 'string' || /[\\/:\0]/u.test(identity)) {
    throw error('invalid-path', 'The XMLTV cache identity must name an owned child file.');
  }
  return path.join(root, identity + '.xml');
}

/** XMLTV listings with owned cache files and mapped local source access. */
export function createXmlTvListingsProvider(pathOptions = {}) {
  const { source, preferredMetadataLanguage = 'en', fetch: fetchImpl = globalThis.fetch,
    fileSystem = fs, now = Date.now, logger = {}, downloadTimeoutMs = timeoutMilliseconds,
    maxDecompressedBytes = 256 * 1024 * 1024, maxIndexCacheBytes = 128 * 1024 * 1024, indexTtlMs = age } = pathOptions;
  const getCachePath = () => {
    const cachePath = pathOptions.cachePath;
    if (typeof cachePath !== 'string' || !path.isAbsolute(cachePath)) throw new TypeError('XMLTV requires an absolute owned cache directory.');
    return cachePath;
  };
  getCachePath();
  const failures = new Map(), indexes = new Map(), cacheWork = new Map(), lifetime = new AbortController(), work = new Set();
  let closing, cachedIndexBytes = 0;
  const evictIndex = filename => {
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
  const report = cause => { try { void Promise.resolve(logger.error?.(cause)).catch(() => {}); } catch { /* Diagnostics do not replace I/O. */ } };
  const exists = async filename => {
    try { const stat = await fileSystem.stat(filename, { bigint: true }); return stat.isFile() ? stat : null; }
    catch (cause) { if (missingCodes.has(cause.code)) return null; throw cause; }
  };
  const removeTemp = async filename => { try { await fileSystem.unlink(filename); } catch (cause) { if (cause.code !== 'ENOENT') report(cause); } };
  const invoke = operation => {
    if (lifetime.signal.aborted) return Promise.reject(Object.assign(new Error('The XMLTV provider is closing.'), { status: 503 }));
    const pending = Promise.resolve().then(operation); work.add(pending);
    const finished = () => work.delete(pending); pending.then(finished, finished); return pending;
  };
  const optionsSignal = signal => signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  const language = info => info.PreferredLanguage && clrTrim(info.PreferredLanguage) ? info.PreferredLanguage
    : typeof preferredMetadataLanguage === 'function' ? preferredMetadataLanguage() : preferredMetadataLanguage;
  // Reads can overlap. Invalidating waits for earlier readers to finish
  // publishing and makes subsequent reads wait for the removal.
  const withCacheFile = (filename, invalidate, operation) => {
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
  const getXml = async (info, filename, signal, rejectedVersion) => {
    const cacheRoot = path.dirname(filename);
    const existing = await exists(filename), current = now();
    const cached = existing && fileVersion(existing) !== rejectedVersion ? existing : null;
    const loadedFile = (stat, index) => ({ filename, version: fileVersion(stat), index });
    if (cached && Number(cached.mtimeMs) >= current - age) return loadedFile(cached);
    if (info.Path === null || info.Path === undefined) throw new TypeError('The XMLTV path is null.');
    const remote = /^http/iu.test(info.Path);
    for (const [key, ts] of failures) {
      if (current - ts >= age) failures.delete(key);
    }
    const failed = failures.get(info.Path);
    if (remote && failed !== undefined && current - failed < age) {
      if (cached) return loadedFile(cached);
      throw error('download-backoff', 'Skipping the XMLTV download after a recent failure: ' + info.Path);
    }
    await fileSystem.mkdir(cacheRoot, { recursive: true });
    const physicalRoot = await fileSystem.realpath(cacheRoot), temporary = filename + '.tmp';
    const physicalTemporary = path.join(physicalRoot, path.basename(temporary));
    const temporaryIdentity = process.platform === 'win32' ? ordinalIgnoreCaseKey(physicalTemporary) : physicalTemporary;
    const timeout = new AbortController(), timer = setTimeout(() => timeout.abort(), downloadTimeoutMs);
    timer.unref?.();
    const downloadSignal = AbortSignal.any([signal, timeout.signal]);
    let handle, input, sourceHandle, response, ownsTemporary = false;
    try {
      let original = info.Path;
      if (remote) {
        response = await safeOutboundFetch(info.Path, { fetch: fetchImpl, signal: downloadSignal,
          allowedPrivateHosts: [new URL(info.Path).hostname] });
        if (!response.ok) throw Object.assign(error('http-error', 'Response status code does not indicate success: ' + response.status + '.'), { httpStatus: response.status });
        original = response.url || info.Path; input = response.body;
        if (!input) throw error('empty-download', 'Downloaded XMLTV file is empty: ' + info.Path);
      } else {
        if (!source?.openRead) throw Object.assign(new Error('The XMLTV source has no mapped storage access.'), { code: 'unmapped-path' });
        sourceHandle = await source.openRead(info.Path, { signal: downloadSignal }); input = sourceHandle.stream;
      }
      if (activeTemporaryFiles.has(temporaryIdentity)) throw error('EBUSY', 'The XMLTV temporary file is already in use.');
      activeTemporaryFiles.add(temporaryIdentity); ownsTemporary = true;
      handle = await fileSystem.open(temporary, 'w');
      const compressed = ['.gz', '.gzip'].includes(path.extname(original.split('?')[0]).toLowerCase());
      let writtenBytes = 0;
      const writeChunk = async chunk => {
        writtenBytes += chunk.byteLength;
        if (writtenBytes > maxDecompressedBytes) {
          throw error('size-limit-exceeded', `The XMLTV file exceeded the maximum allowed size of ${maxDecompressedBytes} bytes.`);
        }
        await handle.writeFile(chunk);
      };
      if (compressed) {
        await pipeline(Readable.from(input), createGunzip(), async stream => {
          for await (const chunk of stream) await writeChunk(chunk);
        }, { signal: downloadSignal });
      } else for await (const chunk of input) { downloadSignal.throwIfAborted(); await writeChunk(chunk); }
      await handle.close(); handle = undefined;
      const downloaded = await exists(temporary);
      if (!downloaded?.size) throw error('empty-download', 'Downloaded XMLTV file is empty: ' + info.Path);
      const bytes = await fileSystem.readFile(temporary, { signal: downloadSignal });
      let index;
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
      failures.delete(info.Path);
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
      if (remote && cause.code !== 'EBUSY' && (cached || cause.code !== 'invalid-xmltv-document')) failures.set(info.Path, now());
      report(cause);
      const retained = await exists(filename);
      if (retained && fileVersion(retained) !== rejectedVersion) return loadedFile(retained);
      if (timeout.signal.aborted || aborted(cause)) {
        throw error('ETIMEDOUT', 'Timed out downloading the XMLTV file from ' + info.Path, cause);
      }
      throw cause;
    } finally {
      clearTimeout(timer);
      if (ownsTemporary) activeTemporaryFiles.delete(temporaryIdentity);
      try { await sourceHandle?.close(); } finally { try { await response?.body?.cancel(); } catch { /* A consumed body is already released. */ } }
    }
  };
  const loadVersion = async ({ filename, version, index }, signal) => {
    signal.throwIfAborted();
    const current = now();
    pruneIndexes(current);
    let entry = indexes.get(filename);
    if (entry?.version !== version) {
      if (entry) evictIndex(filename);
      const controller = new AbortController();
      const owned = optionsSignal(controller.signal);
      entry = { version, controller, readers: 0, settled: Boolean(index), bytes: index?.estimatedBytes ?? 0, lastUsed: current,
        pending: index ? Promise.resolve(index) : invoke(async () => {
          const stat = await fileSystem.stat(filename, { bigint: true });
          if (maxDecompressedBytes > 0 && stat.size > BigInt(maxDecompressedBytes)) {
            throw error('size-limit-exceeded', `The cached XMLTV file exceeded the maximum allowed size of ${maxDecompressedBytes} bytes.`);
          }
          const bytes = await fileSystem.readFile(filename, { signal: owned });
          owned.throwIfAborted();
          return indexXmlTv(xmlText(bytes), owned);
        }) };
      cachedIndexBytes += entry.bytes;
      entry.pending.then(loaded => {
        entry.settled = true;
        const delta = (loaded?.estimatedBytes ?? 0) - entry.bytes;
        entry.bytes = loaded?.estimatedBytes ?? 0;
        if (indexes.get(filename) === entry) {
          cachedIndexBytes = Math.max(0, cachedIndexBytes + delta);
          pruneIndexes(now());
        }
      }, () => {
        entry.settled = true;
        if (indexes.get(filename) === entry) evictIndex(filename);
      });
    } else {
      entry.lastUsed = current;
    }
    indexes.delete(filename);
    indexes.set(filename, entry);
    pruneIndexes(current);

    let abort;
    entry.readers++;
    try {
      const canceled = new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      });
      return await Promise.race([entry.pending, canceled]);
    } finally {
      signal.removeEventListener('abort', abort);
      entry.lastUsed = now();
      if (--entry.readers === 0 && !entry.settled) {
        if (indexes.get(filename) === entry) evictIndex(filename);
        entry.controller.abort();
      } else if (entry.readers === 0) {
        pruneIndexes(entry.lastUsed);
      }
    }
  };
  const load = async (info, signal) => {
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
  const getChannels = async (info, signal) => {
    const combined = optionsSignal(signal), index = await load(info, combined);
    combined.throwIfAborted();
    return index.channels(language(info), combined);
  };
  return Object.freeze({ type: 'xmltv', name: 'XmlTV', get cachePath() { return getCachePath(); },
    invalidateCache(id, { signal } = {}) {
      return invoke(() => {
        let filename;
        try { filename = xmlTvCacheFile(path.resolve(getCachePath()), id); }
        catch (cause) { if (cause.code === 'invalid-path') return; throw cause; }
        return withCacheFile(filename, true, async () => {
          optionsSignal(signal).throwIfAborted();
          evictIndex(filename);
          try { await fileSystem.unlink(filename); }
          catch (cause) { if (!['ENOENT', 'not-found'].includes(cause.code)) throw cause; }
        });
      });
    },
    getPrograms(info, channelId, startDateUtc, endDateUtc, { signal } = {}) {
      return invoke(async () => {
        if (typeof channelId !== 'string' || !clrTrim(channelId)) throw new TypeError("Value cannot be null. (Parameter 'channelId')");
        const combined = optionsSignal(signal), index = await load(info, combined);
        combined.throwIfAborted();
        return index.programs({ channelId, startDateUtc, endDateUtc, language: language(info), signal: combined }).map(program => xmlTvProgramInfo(program, info));
      });
    },
    getChannels(info, { signal } = {}) {
      return invoke(async () => (await getChannels(info, signal)).map(channel => ({
        Id: channel.Id, Name: channel.DisplayName, ImageUrl: first(channel.Icons)?.Source || null,
        Number: channel.Number && clrTrim(channel.Number) ? channel.Number : channel.Id, ChannelType: 'TV' })));
    },
    getLineups(info, _country, _location, { signal } = {}) {
      return invoke(async () => (await getChannels(info, signal)).map(channel => ({ Id: channel.Id, Name: channel.DisplayName })));
    },
    validate(info, _validateLogin, _validateListings, { signal } = {}) {
      return invoke(async () => {
        optionsSignal(signal).throwIfAborted(); if (info.Path) failures.delete(info.Path);
        if (info.Path === null || info.Path === undefined) throw new TypeError('The XMLTV path is null.');
        if (!/^http/iu.test(info.Path)) {
          let exists = false;
          try { exists = (await source?.stat(info.Path, { signal: optionsSignal(signal) }))?.kind === 'file'; }
          catch (cause) { if (!missingCodes.has(cause.code)) throw cause; }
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
