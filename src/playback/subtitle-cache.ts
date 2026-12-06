import path from 'node:path';
import { createHash } from 'node:crypto';
import { nativeGuid } from '../users/native.js';
import { requireCapability, StorageError } from '../storage/errors.js';
import { decodeNativeTextEncoding } from '../core/native-text.js';
import { failureProperty, operationFailure } from '../core/operation-failure.js';
import { streamInputIndex } from '../media-execution/input.js';
import type { StorageStat } from '../storage/contracts.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { SubtitleStream } from './subtitle-contracts.js';

interface CachedSubtitle {
  bytes: Uint8Array;
  format: 'srt';
  consistency: 'uncached' | 'persistent';
}

interface SubtitleCacheSource {
  Id?: string | null;
  Path?: string | null;
  MediaStreams?: readonly (SubtitleStream | null)[] | null;
}

interface ConversionResult {
  bytes: Uint8Array;
  exists: boolean;
  remove?: boolean;
  failed: boolean;
  error?: unknown;
  execution?: { exitCode?: number | null; diagnostics?: unknown };
}

interface SubtitleConversion {
  virtualPath: string;
  signal?: AbortSignal;
  statSource(): StorageStat | null | undefined | PromiseLike<StorageStat | null | undefined>;
  produce(initial: Buffer | null, info: StorageStat | null): PromiseLike<ConversionResult>;
}

interface SubtitleCacheOptions {
  fileSystem: Pick<StorageFileSystem, 'resolve' | 'readFile' | 'writeFile' | 'stat' | 'mkdir' | 'unlink'>;
  dataPath?: string;
  sourceBinding?(path: string): string | null | undefined;
  initialSourceBinding?(identity?: string | null): string | null | undefined;
  onError?(error: unknown): unknown;
}

const missingCodes = new Set<unknown>(['ENOENT', 'ENOTDIR', 'not-found', 'not-directory']);
const ioCodes = new Set<unknown>(['ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST', 'EBUSY', 'EIO', 'ENOSPC', 'EROFS', 'ETIMEDOUT',
  'ENAMETOOLONG', 'EMFILE', 'ENFILE']);
const missing = (error: unknown) => missingCodes.has(failureProperty(error, 'code'));
const ioError = (error: unknown) => ioCodes.has(failureProperty(failureProperty(error, 'details'), 'nativeCode') ?? failureProperty(error, 'code'));
const combine = (errors: readonly unknown[]) => operationFailure(errors, 'Subtitle conversion failed.');
const abort = (signal?: AbortSignal) => {
  if (signal?.aborted) throw Object.assign(new StorageError('cancelled', 'Subtitle conversion was cancelled.'), { cause: signal.reason });
};
const failed = (message: string) => Object.assign(new Error(message), { status: 500 });
const missingOutput = (result: ConversionResult) => Object.assign(failed('ffmpeg subtitle conversion did not produce a readable subtitle.'), {
  code: 'subtitle-conversion-failure', exitCode: result.execution?.exitCode, diagnostics: result.execution?.diagnostics,
});

export function subtitleSourceFingerprint(info?: StorageStat | null) {
  if (!info || info.kind !== 'file') return null;
  if (info.size == null || typeof info.modified !== 'string') throw new StorageError('not-supported', 'Subtitle cache validation requires source size and modification time.');
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/u.exec(info.modified);
  if (!match) throw new StorageError('invalid-response', 'The subtitle modification time is invalid.');
  const milliseconds = Date.parse(match[1] + match[3]);
  if (!Number.isFinite(milliseconds)) throw new StorageError('invalid-response', 'The subtitle modification time is invalid.');
  const ticks = BigInt(milliseconds) * 10000n + BigInt((match[2] ?? '').padEnd(7, '0').slice(0, 7)) + 621355968000000000n;
  return String(info.size) + ':' + ticks;
}

export function subtitleCacheMetadata(source: SubtitleCacheSource, stream: SubtitleStream, info?: StorageStat | null) {
  const identity = createHash('sha256').update(stream.Path || source.Path || '').digest('hex').toUpperCase();
  const revision = subtitleSourceFingerprint(info) ?? '';
  return `v2:${streamInputIndex(source, stream)}:${revision}:${identity}`;
}

/** Persist the SRT and source revision consumed by the Native subtitle reader. */
export class SubtitleCache {
  #tails = new Map<string, Promise<CachedSubtitle>>();
  #readOnlyImports = new Map<string, string>();
  #pending = new Set<Promise<CachedSubtitle>>();
  #closed = false;
  #closing: Promise<void> | undefined;

  declare readonly fileSystem: SubtitleCacheOptions['fileSystem'];
  declare readonly dataPath?: string;
  declare readonly sourceBinding: SubtitleCacheOptions['sourceBinding'];
  declare readonly initialSourceBinding: SubtitleCacheOptions['initialSourceBinding'];
  declare readonly onError: NonNullable<SubtitleCacheOptions['onError']>;

  constructor({ fileSystem, dataPath, sourceBinding, initialSourceBinding, onError = () => {} }: SubtitleCacheOptions) {
    if (!fileSystem?.resolve || !fileSystem?.readFile || !fileSystem?.writeFile || !fileSystem?.stat || !fileSystem?.mkdir || !fileSystem?.unlink) {
      throw new TypeError('Subtitle caching requires its metadata storage filesystem.');
    }
    if (dataPath !== undefined && (typeof dataPath !== 'string' || !path.isAbsolute(dataPath))) throw new TypeError('Subtitle caching requires an absolute instance data path.');
    Object.assign(this, { fileSystem, dataPath, sourceBinding, initialSourceBinding, onError });
  }

  get available() { return this.dataPath !== undefined; }

  paths(sourceId: unknown, index: number | null | undefined) {
    if (this.dataPath === undefined) throw new StorageError('not-supported', 'Subtitle conversion requires the instance data path.');
    let id;
    try { id = nativeGuid(sourceId).toLowerCase(); }
    catch { throw Object.assign(new Error('The media source has no subtitle cache.'), { status: 404 }); }
    if (typeof index !== 'number' || !Number.isInteger(index) || index < -2147483648 || index > 2147483647) throw new TypeError('The subtitle index must be an Int32.');
    const filename = path.join(this.dataPath, 'subtitles', id.slice(0, 2), id, String(index) + '.srt');
    return { filename, metadata: filename + '.meta', directory: path.dirname(filename) };
  }

  async #stat(filename: string) {
    try { return await this.fileSystem.stat(filename, { bigint: true }); }
    catch (error) { if (missing(error)) return null; throw error; }
  }

  async #source(statSource: SubtitleConversion['statSource']) {
    try {
      const info = await statSource();
      return info?.kind === 'file' ? info : null;
    } catch (error) { if (missing(error)) return null; throw error; }
  }

  async #remove(filename: string) {
    try { await this.fileSystem.unlink(filename); }
    catch (error) {
      if (missing(error)) return;
      if (ioError(error)) { this.onError(error); return; }
      throw error;
    }
  }

  async #load(paths: ReturnType<SubtitleCache['paths']>, expectedMetadata: () => string) {
    const cached = await this.#stat(paths.filename);
    if (!cached?.isFile() || cached.size === 0n) return null;
    const metadata = await this.#stat(paths.metadata);
    if (!metadata?.isFile()) return null;
    const expected = expectedMetadata();
    try { if (decodeNativeTextEncoding(await this.fileSystem.readFile(paths.metadata)) !== expected) return null; }
    catch (error) { if (ioError(error)) { this.onError(error); return null; } throw error; }
    try { return await this.fileSystem.readFile(paths.filename); }
    catch (error) {
      if (error != null && missing(error) && failureProperty(error, 'status') == null) Object.assign(error, { status: 404 });
      throw error;
    }
  }

  getOrCreate(source: SubtitleCacheSource, stream: SubtitleStream & { Index?: number | null },
    { virtualPath, statSource, produce, signal }: SubtitleConversion): Promise<CachedSubtitle> {
    abort(signal);
    if (this.#closed) return Promise.reject(new StorageError('closed', 'Subtitle caching is closed.'));
    const paths = this.paths(source.Id, stream.Index);
    const previous = this.#tails.get(paths.filename) ?? Promise.resolve();
    const operation = previous.catch(() => {}).then<CachedSubtitle>(async () => {
      abort(signal);
      const binding = this.sourceBinding?.(virtualPath);
      const before = await this.#source(statSource);
      if (before && (before.size == null || before.modified == null)) {
        const result = await produce(null, before);
        if (result.failed) throw result.error;
        if (!result.exists || !result.bytes.length) throw missingOutput(result);
        const after = await this.#source(statSource);
        if (binding !== this.sourceBinding?.(virtualPath) || !after
          || (['version', 'size', 'modified'] as const).some(field => before[field] != null && before[field] !== after[field])) {
          throw new StorageError('version-changed', 'The subtitle source changed during conversion.');
        }
        return { bytes: result.bytes, format: 'srt', consistency: 'uncached' };
      }
      const marker = paths.metadata + '.storage';
      let previousBinding;
      if (binding) {
        try { previousBinding = await this.fileSystem.readFile(marker, 'utf8'); }
        catch (error) { if (!missing(error)) throw error; previousBinding = this.#readOnlyImports.get(marker); }
      }
      const sameStorage = previousBinding === undefined && binding && this.initialSourceBinding
        ? this.initialSourceBinding(stream.Path || source.Path) === binding
        : previousBinding === undefined || previousBinding === binding;
      const revision = () => subtitleCacheMetadata(source, stream, before);
      const cached = sameStorage ? await this.#load(paths, revision) : null;
      if (cached !== null) {
        // A native .srt/.meta pair has no MediaManager storage receipt. Adopt
        // it on its first validated hit, keeping the native format readable.
        if (binding && previousBinding === undefined) {
          if (this.fileSystem.resolve(marker).capabilities.create) await this.fileSystem.writeFile(marker, binding);
          else this.#readOnlyImports.set(marker, binding);
        }
        if (binding !== this.sourceBinding?.(virtualPath)) throw new StorageError('version-changed', 'The subtitle storage changed during the read.');
        return { bytes: cached, format: 'srt', consistency: 'persistent' };
      }
      for (const filename of [paths.filename, paths.metadata]) {
        const target = this.fileSystem.resolve(filename);
        requireCapability(target, 'create'); requireCapability(target, 'replace');
      }
      await this.fileSystem.mkdir(paths.directory, { recursive: true });
      const current = await this.#stat(paths.filename);
      const initial = sameStorage && current?.isFile() ? await this.fileSystem.readFile(paths.filename) : null;
      const result = await produce(initial, before);
      if (!result.failed && result.exists && result.bytes.length) {
        const after = await this.#source(statSource);
        if (binding !== this.sourceBinding?.(virtualPath) || before?.version !== after?.version || revision() !== subtitleCacheMetadata(source, stream, after)) {
          throw new StorageError('version-changed', 'The subtitle source changed during conversion.');
        }
      }
      const errors: unknown[] = [];
      const resultCode = failureProperty(result.error, 'code');
      if (binding && binding !== previousBinding && result.exists && resultCode !== 'subtitle-start-failure') {
        // An interrupted replacement cannot authorize its bytes for either volume.
        await this.fileSystem.writeFile(marker, 'pending');
      }
      if (result.exists && resultCode !== 'subtitle-start-failure') {
        try { await this.fileSystem.writeFile(paths.filename, result.bytes); }
        catch (error) { errors.push(error); }
      }
      if (result.failed) {
        errors.unshift(result.error);
        if (result.remove) try { await this.#remove(paths.filename); } catch (error) { errors.push(error); }
        throw combine(errors);
      }
      if (errors.length) throw combine(errors);
      if (!result.exists || result.bytes.length === 0) {
        const primary = missingOutput(result);
        try { await this.#remove(paths.filename); } catch (error) { throw combine([primary, error]); }
        throw primary;
      }
      try {
        await this.fileSystem.writeFile(paths.metadata, revision());
        if (binding && binding !== previousBinding) {
          await this.fileSystem.writeFile(marker, binding);
          this.#readOnlyImports.delete(marker);
        }
      } catch (error) { if (ioError(error)) this.onError(error); else throw error; }
      if (binding !== this.sourceBinding?.(virtualPath)) throw new StorageError('version-changed', 'The subtitle storage changed during publication.');
      return { bytes: result.bytes, format: 'srt', consistency: 'persistent' };
    });
    this.#tails.set(paths.filename, operation); this.#pending.add(operation);
    void operation.finally(() => {
      this.#pending.delete(operation);
      if (this.#tails.get(paths.filename) === operation) this.#tails.delete(paths.filename);
    }).catch(() => {});
    return operation;
  }

  close() {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    return this.#closing = Promise.allSettled([...this.#pending]).then(() => {});
  }
}
