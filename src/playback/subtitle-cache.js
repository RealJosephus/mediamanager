import path from 'node:path';
import { createHash } from 'node:crypto';
import { nativeGuid } from '../users/native.js';
import { requireCapability, StorageError } from '../storage/errors.js';
import { decodeNativeTextEncoding } from '../core/native-text.js';
import { streamInputIndex } from '../media-execution/input.js';

const missing = error => ['ENOENT', 'ENOTDIR', 'not-found', 'not-directory'].includes(error?.code);
const ioError = error => ['ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST', 'EBUSY', 'EIO', 'ENOSPC', 'EROFS', 'ETIMEDOUT',
  'ENAMETOOLONG', 'EMFILE', 'ENFILE'].includes(error?.details?.nativeCode ?? error?.code);
const combine = errors => errors.length === 1 ? errors[0] : Object.assign(new AggregateError(errors, errors[0]?.message ?? 'Subtitle conversion failed.', { cause: errors[0] }),
  Object.fromEntries(['code', 'status', 'statusCode'].filter(key => errors[0]?.[key] !== undefined).map(key => [key, errors[0][key]])));
const abort = signal => { if (signal?.aborted) throw Object.assign(new StorageError('cancelled', 'Subtitle conversion was cancelled.'), { cause: signal.reason }); };
const failed = message => Object.assign(new Error(message), { status: 500 });
const missingOutput = result => Object.assign(failed('ffmpeg subtitle conversion did not produce a readable subtitle.'), {
  code: 'subtitle-conversion-failure', exitCode: result.execution?.exitCode, diagnostics: result.execution?.diagnostics,
});

export function subtitleSourceFingerprint(info) {
  if (!info || info.kind !== 'file') return null;
  if (info.size == null || typeof info.modified !== 'string') throw new StorageError('not-supported', 'Subtitle cache validation requires source size and modification time.');
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/u.exec(info.modified);
  if (!match) throw new StorageError('invalid-response', 'The subtitle modification time is invalid.');
  const milliseconds = Date.parse(match[1] + match[3]);
  if (!Number.isFinite(milliseconds)) throw new StorageError('invalid-response', 'The subtitle modification time is invalid.');
  const ticks = BigInt(milliseconds) * 10000n + BigInt((match[2] ?? '').padEnd(7, '0').slice(0, 7)) + 621355968000000000n;
  return String(info.size) + ':' + ticks;
}

export function subtitleCacheMetadata(source, stream, info) {
  const identity = createHash('sha256').update(stream.Path || source.Path || '').digest('hex').toUpperCase();
  const revision = subtitleSourceFingerprint(info) ?? '';
  return `v2:${streamInputIndex(source, stream)}:${revision}:${identity}`;
}

/** Persist the SRT and source revision consumed by the Native subtitle reader. */
export class SubtitleCache {
  #tails = new Map();
  #readOnlyImports = new Map();
  #pending = new Set();
  #closed = false;
  #closing;

  constructor({ fileSystem, dataPath, sourceBinding, initialSourceBinding, onError = () => {} }) {
    if (!fileSystem?.resolve || !fileSystem?.readFile || !fileSystem?.writeFile || !fileSystem?.stat || !fileSystem?.mkdir || !fileSystem?.unlink) {
      throw new TypeError('Subtitle caching requires its metadata storage filesystem.');
    }
    if (dataPath !== undefined && (typeof dataPath !== 'string' || !path.isAbsolute(dataPath))) throw new TypeError('Subtitle caching requires an absolute instance data path.');
    Object.assign(this, { fileSystem, dataPath, sourceBinding, initialSourceBinding, onError });
  }

  get available() { return this.dataPath !== undefined; }

  paths(sourceId, index) {
    if (!this.available) throw new StorageError('not-supported', 'Subtitle conversion requires the instance data path.');
    let id;
    try { id = nativeGuid(sourceId).toLowerCase(); }
    catch { throw Object.assign(new Error('The media source has no subtitle cache.'), { status: 404 }); }
    if (!Number.isInteger(index) || index < -2147483648 || index > 2147483647) throw new TypeError('The subtitle index must be an Int32.');
    const filename = path.join(this.dataPath, 'subtitles', id.slice(0, 2), id, String(index) + '.srt');
    return { filename, metadata: filename + '.meta', directory: path.dirname(filename) };
  }

  async #stat(filename) {
    try { return await this.fileSystem.stat(filename, { bigint: true }); }
    catch (error) { if (missing(error)) return null; throw error; }
  }

  async #source(statSource) {
    try {
      const info = await statSource();
      return info?.kind === 'file' ? info : null;
    } catch (error) { if (missing(error)) return null; throw error; }
  }

  async #remove(filename) {
    try { await this.fileSystem.unlink(filename); }
    catch (error) {
      if (missing(error)) return;
      if (ioError(error)) { this.onError(error); return; }
      throw error;
    }
  }

  async #load(paths, expectedMetadata) {
    const cached = await this.#stat(paths.filename);
    if (!cached?.isFile() || cached.size === 0n) return null;
    const metadata = await this.#stat(paths.metadata);
    if (!metadata?.isFile()) return null;
    const expected = expectedMetadata();
    try { if (decodeNativeTextEncoding(await this.fileSystem.readFile(paths.metadata)) !== expected) return null; }
    catch (error) { if (ioError(error)) { this.onError(error); return null; } throw error; }
    try { return await this.fileSystem.readFile(paths.filename); }
    catch (error) { if (missing(error)) error.status ??= 404; throw error; }
  }

  getOrCreate(source, stream, { virtualPath, statSource, produce, signal }) {
    abort(signal);
    if (this.#closed) return Promise.reject(new StorageError('closed', 'Subtitle caching is closed.'));
    const paths = this.paths(source.Id, stream.Index);
    const previous = this.#tails.get(paths.filename) ?? Promise.resolve();
    const operation = previous.catch(() => {}).then(async () => {
      abort(signal);
      const binding = this.sourceBinding?.(virtualPath);
      const before = await this.#source(statSource);
      if (before && (before.size == null || before.modified == null)) {
        const result = await produce(null, before);
        if (result.failed) throw result.error;
        if (!result.exists || !result.bytes.length) throw missingOutput(result);
        const after = await this.#source(statSource);
        if (binding !== this.sourceBinding?.(virtualPath) || !after
          || ['version', 'size', 'modified'].some(field => before[field] != null && before[field] !== after[field])) {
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
      const errors = [];
      if (binding && binding !== previousBinding && result.exists && result.error?.code !== 'subtitle-start-failure') {
        // An interrupted replacement cannot authorize its bytes for either volume.
        await this.fileSystem.writeFile(marker, 'pending');
      }
      if (result.exists && result.error?.code !== 'subtitle-start-failure') {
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
