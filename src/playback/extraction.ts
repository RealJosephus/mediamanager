import { startMediaProcess } from '../media-execution/process.js';
import { mediaInputIndex, subtitleInputIndex } from '../media-execution/input.js';
import { leaseDiscInput, resolveDiscInput } from '../media-execution/disc-input.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ProbeReadBridge } from '../storage/probe-bridge.js';
import { conditionalReadVersion } from '../storage/read-version.js';
import { StorageError } from '../storage/errors.js';
import { createNativeCharsetStreamDetector } from '../core/native-charset.js';
import { failureProperty } from '../core/operation-failure.js';
import { isExternalSubtitleFallback, readVobSubCompanion, subtitleExtensionHint, subtitleExtractionFormat, vobSubSidecar } from './subtitle-source.js';
import { copySubtitleBytes, type GraphicalRead, type GraphicalRepresentation } from './subtitle-ranges.js';
import type { StorageAdapter, StorageReadHandle, StorageStat } from '../storage/contracts.js';
import type { ProbeLease } from '../storage/probe-bridge.js';
import type { ResolvedStorageMount, VirtualFileSystem } from '../storage/vfs.js';
import type { MediaEncoder } from './media-encoder.js';
import type { SubtitleCache } from './subtitle-cache.js';
import type { SubtitleStream } from './subtitle-contracts.js';

interface ExtractionSource {
  Id?: string | null;
  Path?: string | null;
  VideoType?: string | number | null;
  IsInfiniteStream?: boolean;
}

interface SubtitleExtractionSource extends ExtractionSource {
  MediaStreams?: readonly (SubtitleStream | null)[] | null;
}

interface ExtractableSubtitle extends SubtitleStream {
  Index?: number | null;
  SupportsExternalStream?: boolean;
}

interface ExtractableAttachment { Index: number; Codec?: string | null }

interface ExtractionArguments {
  kind: 'subtitle' | 'attachment' | 'text-subtitle';
  index: number;
  muxer?: string;
  subtitleCodec?: string;
  vobSub?: boolean;
  encoding?: string;
  directory?: string;
  output?: string;
}

interface ExtractionOperation extends ExtractionArguments {
  kind: 'subtitle' | 'attachment';
  format?: string;
  discType?: 'Dvd' | 'BluRay';
}

interface ExtractionResult {
  bytes: Uint8Array;
  format?: string;
  representation?: GraphicalRepresentation;
  consistency: 'versioned' | 'unversioned' | 'uncached' | 'persistent';
}

type ReportCleanupFailure = (error: unknown) => void;
type Extract = (signal: AbortSignal, reportCleanupFailure: ReportCleanupFailure) => Promise<ExtractionResult>;
type ExtractionJob = { controller: AbortController; clients: number; settled: boolean; promise: Promise<ExtractionResult> };
type ExtractionStorage = Pick<VirtualFileSystem, 'resolve' | 'stat' | 'list' | 'openRead' | 'openReadSnapshot' | 'capabilities'>;
type ExtractionBridge = Pick<ProbeReadBridge, 'lease' | 'leaseBuffer' | 'close'>;
type ExtractionEncoder = Pick<MediaEncoder, 'ready' | 'encoderPath' | 'environment' | 'probePath' | 'probeThreads'>;
type ExtractionCache = Pick<SubtitleCache, 'available' | 'getOrCreate' | 'close'>;

interface InputRevision {
  disc?: Awaited<ReturnType<typeof resolveDiscInput>>;
  companion?: { path: string; version?: string | null; resolved: ResolvedStorageMount };
  version?: string | null;
  reliable: boolean;
}

interface RunExtraction {
  signal?: AbortSignal;
  redacted?: string;
  redact?: (diagnostics: string) => string;
  subtitle?: boolean;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

interface ExtractionProcessResult { bytes: Buffer; exitCode: number | null; diagnostics: string }
export interface ExtractionProcessEvent { pid: number | undefined; args: string[] }
interface ExtractionEncodingOptions { SubtitleExtractionTimeoutMinutes: number }
interface ExtractionOptions {
  vfs: ExtractionStorage;
  bridge?: ExtractionBridge;
  mediaEncoder: ExtractionEncoder;
  subtitleCache: ExtractionCache;
  getEncodingOptions(): ExtractionEncodingOptions;
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxCacheBytes?: number;
  maxConcurrentExtractions?: number;
  onProcess?(event: ExtractionProcessEvent): unknown;
}

const failure = (code: string, message: string, cause?: unknown) => Object.assign(new StorageError(code, message), cause === undefined ? {} : { cause });
const checkAbort = (signal?: AbortSignal) => { if (signal?.aborted) throw failure('cancelled', 'Media extraction was cancelled.', signal.reason); };
const failureMessage = (error: unknown, fallback: string) => String(failureProperty(error, 'message') ?? fallback);
function combinedFailure(errors: readonly unknown[], message: string) {
  const diagnostics = ['code', 'status', 'statusCode'].map(key => [key, failureProperty(errors[0], key)] as const);
  return Object.assign(new AggregateError(errors, message, { cause: errors[0] }),
    Object.fromEntries(diagnostics.filter(([, value]) => value !== undefined)));
}

function subtitleTimeoutMilliseconds(options: ExtractionEncodingOptions) {
  const milliseconds = options.SubtitleExtractionTimeoutMinutes * 60000;
  if (!Number.isFinite(milliseconds) || milliseconds < 0 || milliseconds > 4294967294) {
    throw Object.assign(new RangeError('The subtitle extraction delay exceeds the supported timeout range.'), { code: 'invalid-subtitle-timeout' });
  }
  return milliseconds;
}
function deadline(milliseconds: number, expired: () => void) {
  const end = performance.now() + milliseconds;
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    const remaining = Math.max(0, end - performance.now());
    timer = setTimeout(remaining > 2147483647 ? arm : expired, Math.min(remaining, 2147483647)); timer.unref();
  };
  arm(); return () => clearTimeout(timer);
}
export { subtitleExtractionFormat, subtitleInputIndex };

function privateInput(url: string | URL, vobSub = false) {
  const value = new URL(url);
  const allowed = vobSub ? /^\/[a-f0-9]{64}\/subtitle\.idx$/u : /^\/[a-f0-9]{64}(?:\.(?:smi|sami|srt|subrip|ass|ssa|vtt|webvtt))?$/u;
  if (value.protocol !== 'http:' || value.hostname !== '127.0.0.1' || !allowed.test(value.pathname)
    || value.username || value.password || value.search || value.hash) throw new TypeError('Extraction requires a private VFS bridge lease.');
  return value.href;
}
function streamIndex(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('A nonnegative stream index is required.');
  return value;
}

export function buildExtractionArguments(url: string | URL, { kind, index, muxer, subtitleCodec = 'copy', vobSub, encoding, directory, output }: ExtractionArguments) {
  const concat = kind === 'subtitle' && typeof url === 'string' && url.startsWith('concat:');
  if (vobSub && (concat || kind !== 'subtitle' || muxer !== 'matroska' || subtitleCodec !== 'copy')) {
    throw new TypeError('VobSub pairs require a single private, stream-copy Matroska input.');
  }
  const input = concat ? `concat:${url.slice(7).split('|').map(part => privateInput(part)).join('|')}` : privateInput(url, vobSub);
  index = streamIndex(index);
  const common = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', concat ? 'concat,http,tcp' : 'http,tcp'];
  if (kind === 'attachment') {
    // No output stream is selected. Dumping extradata does not decode media.
    return [...common, `-dump_attachment:${index}`, 'pipe:1', '-i', input];
  }
  if (kind === 'text-subtitle') {
    if (muxer !== 'srt' || typeof directory !== 'string' || path.dirname(directory) !== path.resolve(tmpdir())
      || !path.basename(directory).startsWith('mediamanager-subtitle-') || output !== path.join(directory, 'converted.srt')) {
      throw new TypeError('External text conversion requires its private SRT output.');
    }
    if (typeof encoding !== 'string' || !/^[A-Za-z0-9._-]*$/u.test(encoding)) throw new TypeError('The subtitle input encoding is invalid.');
    return [...common, '-y', ...(encoding ? ['-sub_charenc', encoding] : []), '-i', input, '-map', `0:s:${index}`,
      '-an', '-vn', '-dn', '-c:s', 'srt', '-f', 'srt', output];
  }
  const copy = subtitleCodec === 'copy' && muxer !== undefined && ['ass', 'srt', 'sup', 'matroska'].includes(muxer);
  if (kind !== 'subtitle' || !muxer || (!copy && (subtitleCodec !== 'srt' || muxer !== 'srt'))) {
    throw new TypeError('Subtitle extraction requires a supported copy muxer or the SRT encoder.');
  }
  return [...common, ...(vobSub ? ['-copyts', '-f', 'vobsub'] : []), '-i', input, '-map', `0:${index}`, '-an', '-vn', '-dn', '-c:s', subtitleCodec,
    ...(muxer === 'matroska' ? ['-fflags', '+bitexact'] : []), '-flush_packets', '1', '-f', muxer, 'pipe:1'];
}

function waitFor<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    const abort = () => reject(failure('cancelled', 'Media extraction was cancelled.', signal?.reason));
    signal?.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal?.removeEventListener('abort', abort));
  });
}

export class ExtractionService {
  #jobs = new Map<string, ExtractionJob>();
  #cache = new Map<string, ExtractionResult>();
  #cacheSize = 0;
  #adapters = new WeakMap<StorageAdapter, number>();
  #adapterSequence = 0;
  #closed = false;
  #closing: Promise<void> | undefined;
  #closeFailures: unknown[] = [];
  #processes = new Set<Promise<number | null>>();

  declare readonly vfs: ExtractionStorage;
  declare readonly bridge: ExtractionBridge;
  declare readonly ownsBridge: boolean;
  declare readonly mediaEncoder: ExtractionEncoder;
  declare readonly subtitleCache: ExtractionCache;
  declare readonly getEncodingOptions: ExtractionOptions['getEncodingOptions'];
  declare readonly timeoutMs: number;
  declare readonly maxOutputBytes: number;
  declare readonly maxCacheBytes: number;
  declare readonly maxConcurrentExtractions: number;
  declare readonly onProcess: (event: ExtractionProcessEvent) => unknown;

  constructor({ vfs, bridge, mediaEncoder, subtitleCache, getEncodingOptions, timeoutMs = 300000, maxOutputBytes = 32 * 1024 * 1024,
    maxCacheBytes = 64 * 1024 * 1024, maxConcurrentExtractions = 4, onProcess = () => {} }: ExtractionOptions) {
    if (!vfs) throw new TypeError('Extraction requires VFS.');
    if (!mediaEncoder) throw new TypeError('Extraction requires its startup media encoder.');
    if (!subtitleCache?.getOrCreate || !subtitleCache?.close) throw new TypeError('Extraction requires its metadata subtitle cache.');
    if (typeof getEncodingOptions !== 'function') throw new TypeError('Extraction requires current encoding configuration.');
    for (const [name, value] of Object.entries({ timeoutMs, maxOutputBytes, maxCacheBytes, maxConcurrentExtractions })) {
      if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive safe integer.`);
    }
    Object.assign(this, { vfs, bridge: bridge ?? new ProbeReadBridge(vfs), ownsBridge: !bridge, mediaEncoder, subtitleCache, getEncodingOptions, timeoutMs, maxOutputBytes, maxCacheBytes, maxConcurrentExtractions, onProcess });
  }
  get available() { return this.mediaEncoder.ready; }

  supportsSubtitle(source: ExtractionSource, stream: ExtractableSubtitle, outputFormat?: string | null) {
    const format = isExternalSubtitleFallback(stream) ? 'srt' : subtitleExtractionFormat(stream)?.[0]?.toLowerCase();
    const delivered = outputFormat?.toLowerCase();
    const outputs = format === 'srt' ? ['srt', 'subrip', 'vtt', 'webvtt', 'json']
      : format === 'ass' ? ['ass', 'vtt', 'webvtt']
        : format === 'ssa' ? ['ssa', 'ass', 'vtt', 'webvtt'] : [format];
    return this.available && (!isExternalSubtitleFallback(stream) || this.subtitleCache.available) && Boolean(format) && (!delivered || outputs.includes(delivered)) && !source.IsInfiniteStream
      && (!source.VideoType || source.VideoType === 'VideoFile' || source.VideoType === 'Iso' || source.VideoType === 'Dvd' || source.VideoType === 'BluRay')
      && stream.SupportsExternalStream !== false;
  }

  async subtitle(source: SubtitleExtractionSource, stream: ExtractableSubtitle, virtualPath: string,
    { signal, graphicalRead, companionPath }: { signal?: AbortSignal; graphicalRead?: GraphicalRead; companionPath?: string } = {}) {
    if (!this.available) throw failure('unavailable', 'The ffmpeg extraction process is unavailable.');
    if (!this.supportsSubtitle(source, stream)) throw failure('not-supported', 'This subtitle requires an unsupported extraction or conversion branch.');
    const externalPath = stream.Path;
    if (externalPath != null && isExternalSubtitleFallback(stream)) {
      return this.#requestJob(randomUUID(), (ownerSignal, reportCleanupFailure) => this.subtitleCache.getOrCreate(source, stream, {
        virtualPath, signal: ownerSignal, statSource: /^https?:\/\//iu.test(externalPath) ? () => null : () => this.vfs.stat(virtualPath),
        produce: (initial, info) => this.#convertExternalText(source, stream, externalPath, virtualPath, initial, info, ownerSignal, reportCleanupFailure),
      }), signal);
    }
    const details = subtitleExtractionFormat(stream);
    if (!details) throw failure('not-supported', 'This subtitle requires an unsupported extraction or conversion branch.');
    const [format, muxer, subtitleCodec] = details;
    const discType = !stream.IsExternal && (source.VideoType === 'Dvd' || source.VideoType === 'BluRay') ? source.VideoType : undefined;
    const vobSub = !!vobSubSidecar(stream);
    if (vobSub && (!companionPath || !/\.idx$/iu.test(virtualPath) || !/\.sub$/iu.test(companionPath)
      || virtualPath.slice(0, -3) !== companionPath.slice(0, -3))) {
      throw failure('invalid-path', 'The VobSub index and data file must map to the same storage stem.');
    }
    return this.#extract(source, stream, virtualPath, { kind: 'subtitle', format, muxer, subtitleCodec, discType,
      index: mediaInputIndex(source, stream), signal, vobSub, companionPath: vobSub ? companionPath : undefined }, graphicalRead);
  }

  async attachment(source: ExtractionSource, attachment: ExtractableAttachment, virtualPath: string, { signal }: { signal?: AbortSignal } = {}) {
    if (attachment.Codec?.toLowerCase() === 'mjpeg') throw failure('not-found', `Attachment with stream index ${attachment.Index} can't be extracted for MediaSource ${source.Id}`);
    if (!this.available) throw failure('unavailable', 'The ffmpeg extraction process is unavailable.');
    if (source.IsInfiniteStream || source.VideoType && source.VideoType !== 'VideoFile' && source.VideoType !== 'Iso') {
      throw failure('not-supported', 'Attachment extraction requires a finite media file.');
    }
    return this.#extract(source, attachment, virtualPath, { kind: 'attachment', index: attachment.Index, signal });
  }

  #adapterId(adapter: StorageAdapter) {
    if (!this.#adapters.has(adapter)) this.#adapters.set(adapter, ++this.#adapterSequence);
    return this.#adapters.get(adapter);
  }

  async #extract(source: ExtractionSource, stream: { Index?: number | null; Codec?: string | null }, virtualPath: string,
    { signal, companionPath, ...operation }: ExtractionOperation & { signal?: AbortSignal; companionPath?: string }, graphicalRead?: GraphicalRead) {
    checkAbort(signal);
    if (this.#closed) throw failure('closed', 'Media extraction is closed.');
    const resolved = this.vfs.resolve(virtualPath);
    const disc = operation.discType ? await resolveDiscInput(this.vfs, operation.discType, virtualPath, signal) : undefined;
    const before = disc ? undefined : await this.vfs.stat(virtualPath, { signal });
    if (before && before.kind !== 'file') throw failure('is-directory', 'Extraction requires a media file.');
    const version = disc ? disc.version : before?.version;
    const companion = companionPath ? await readVobSubCompanion(this.vfs, companionPath, signal, async path => {
      const mount = this.vfs.resolve(path);
      const info = await this.vfs.stat(path, { signal });
      if (info.kind !== 'file') throw failure('is-directory', 'VobSub data must be a regular file.');
      return { path, version: info.version, resolved: mount };
    }) : undefined;
    const reliable = version != null && (disc !== undefined || resolved.capabilities.reliableVersion === true)
      && (!companion || companion.version != null && companion.resolved.capabilities.reliableVersion === true);
    const key = reliable ? createHash('sha256').update(JSON.stringify([this.#adapterId(resolved.adapter), resolved.path, virtualPath, version,
      companion && [this.#adapterId(companion.resolved.adapter), companion.resolved.path, companion.path, companion.version],
      source.Id, source.Path, stream.Index, stream.Codec, operation])).digest('hex') : randomUUID();
    const cached = this.#cache.get(key);
    if (cached) {
      this.#cache.delete(key);
      this.#cache.set(key, cached);
      return { ...cached, ...copySubtitleBytes(cached.bytes, cached.format, graphicalRead) };
    }
    return this.#requestJob(key, async (ownerSignal, reportCleanupFailure) => {
      const result = await this.#perform(virtualPath, resolved, { disc, companion, version, reliable }, operation, ownerSignal, reportCleanupFailure);
      if (reliable && !ownerSignal.aborted && !this.#closed && result.bytes.length <= this.maxCacheBytes) {
        while (this.#cacheSize + result.bytes.length > this.maxCacheBytes && this.#cache.size) {
          const oldest = this.#cache.entries().next();
          if (oldest.done) break;
          const [oldestKey, oldestResult] = oldest.value;
          this.#cacheSize -= oldestResult.bytes.length; this.#cache.delete(oldestKey);
        }
        this.#cache.set(key, result); this.#cacheSize += result.bytes.length;
      }
      return result;
    }, signal, graphicalRead);
  }

  async #requestJob(key: string, perform: Extract, signal?: AbortSignal, graphicalRead?: GraphicalRead): Promise<ExtractionResult> {
    checkAbort(signal);
    if (this.#closed) throw failure('closed', 'Media extraction is closed.');
    let job = this.#jobs.get(key);
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController();
      const owner = { controller, clients: 0, settled: false };
      const promise = perform(controller.signal, error => {
        if (this.#closed || owner.clients === 0) this.#closeFailures.push(error);
      }).finally(() => { owner.settled = true; if (this.#jobs.get(key) === owner) this.#jobs.delete(key); });
      job = Object.assign(owner, { promise });
      this.#jobs.set(key, job);
    }
    job.clients++;
    try {
      const result = await waitFor(job.promise, signal);
      return { ...result, ...copySubtitleBytes(result.bytes, result.format, graphicalRead) };
    } finally {
      job.clients--;
      if (!job.clients && !job.settled) job.controller.abort(signal?.reason);
    }
  }

  async #convertExternalText(source: SubtitleExtractionSource, stream: ExtractableSubtitle, externalPath: string, virtualPath: string,
    initial: Buffer | null, info: StorageStat | null, signal: AbortSignal, reportCleanupFailure: ReportCleanupFailure) {
    let handle: StorageReadHandle | undefined;
    const detector = createNativeCharsetStreamDetector();
    let encoding = '', detectionError: unknown, detectionFailed = false;
    try {
      const ifMatch = info && conditionalReadVersion(this.vfs, virtualPath, info);
      handle = await this.vfs.openRead(virtualPath, { signal, ifMatch: ifMatch ?? undefined });
      if (info?.version != null && handle.version != null && info.version !== handle.version) throw failure('version-changed', 'The subtitle source changed before charset detection.');
      for await (const chunk of handle.stream) { checkAbort(signal); detector.append(chunk); if (detector.done) break; }
      encoding = detector.finish().details?.[0]?.name ?? '';
    } catch (error) { detectionError = error; detectionFailed = true; }
    try { await handle?.close(); } catch (error) {
      const ordered = detectionFailed ? combinedFailure([detectionError, error], failureMessage(detectionError, 'Subtitle charset detection failed.')) : error;
      reportCleanupFailure(ordered); throw ordered;
    }
    if (detectionFailed) throw detectionError;
    if (externalPath.endsWith('.sami') && /^utf-16(?:le|be)$/iu.test(encoding)) encoding = '';
    const temporaryRoot = path.resolve(tmpdir()), directory = await mkdtemp(path.join(temporaryRoot, 'mediamanager-subtitle-'));
    const output = path.join(directory, 'converted.srt');
    const errors: unknown[] = [];
    let lease: ProbeLease | undefined, execution: ExtractionProcessResult | undefined;
    let bytes = Buffer.alloc(0), exists = false, remove = false, cleanupFailed = false;
    try {
      if (initial !== null) await writeFile(output, initial, { flag: 'wx' });
      lease = await this.bridge.lease(virtualPath, { signal, version: info?.version, expiresInMs: null, extensionHint: subtitleExtensionHint(stream) });
      try {
        execution = await this.#run(buildExtractionArguments(lease.url, { kind: 'text-subtitle', muxer: 'srt', index: subtitleInputIndex(source, stream), encoding,
          directory, output }), { signal, redacted: lease.url, subtitle: true });
      } catch (error) {
        errors.push(error);
        const code = failureProperty(error, 'code');
        remove = code === 'cancelled' || code === 'subtitle-timeout';
      }
      try {
        const outputInfo = await stat(output);
        if (outputInfo.size > this.maxOutputBytes) {
          errors.push(failure('limit-exceeded', 'Converted subtitle output exceeded the maximum allowed byte size.'));
        } else {
          bytes = await readFile(output);
          exists = true;
        }
      } catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') errors.push(error); }
    } catch (error) { errors.push(error); }
    finally {
      try { await lease?.release(); } catch (error) { errors.push(error); cleanupFailed = true; }
      try {
        if (path.dirname(directory) !== temporaryRoot || !path.basename(directory).startsWith('mediamanager-subtitle-')) throw new Error('The subtitle temporary directory is not owned.');
        await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
      } catch (error) { errors.push(error); cleanupFailed = true; }
    }
    const failed = errors.length > 0;
    const error = errors.length === 1 ? errors[0] : failed ? combinedFailure(errors, failureMessage(errors[0], 'Subtitle conversion failed.')) : undefined;
    if (cleanupFailed) reportCleanupFailure(error);
    return { bytes, exists, remove, failed, execution, ...(failed ? { error } : {}) };
  }

  async #perform(virtualPath: string, resolved: ResolvedStorageMount, { disc, companion, version, reliable }: InputRevision,
    operation: ExtractionOperation, signal: AbortSignal, reportCleanupFailure: ReportCleanupFailure): Promise<ExtractionResult> {
    // Native subtitle extraction reads the selected disc files as consecutive bytes.
    const lease = disc ? await leaseDiscInput(this.bridge, disc, this.mediaEncoder, { signal, expiresInMs: null, concatProtocol: true })
      : await this.bridge.lease(virtualPath, { signal, version, vobSub: companion && { path: companion.path, version: companion.version },
        expiresInMs: operation.kind === 'subtitle' ? null : this.timeoutMs + 1000 });
    let extracted: ExtractionResult | undefined;
    const errors: unknown[] = [];
    try {
      const result = await this.#run(buildExtractionArguments(lease.url, operation),
        { signal, redacted: lease.url, redact: 'redact' in lease && typeof lease.redact === 'function' ? lease.redact : undefined, subtitle: operation.kind === 'subtitle' });
      checkAbort(signal);
      const attachmentDumpComplete = operation.kind === 'attachment' && result.exitCode === 1 && /(?:At least one output file must be specified|No output files specified)/i.test(result.diagnostics);
      if (result.exitCode !== 0 && !attachmentDumpComplete || result.bytes.length === 0) throw failure('invalid-response', 'ffmpeg could not extract the selected stream.');
      if (disc) await disc.verify(signal);
      if (companion) {
        const info = await this.vfs.stat(companion.path, { signal });
        const active = this.vfs.resolve(companion.path);
        if (active.adapter !== companion.resolved.adapter || active.path !== companion.resolved.path
          || companion.version != null && info.version !== companion.version) throw failure('version-changed', 'VobSub data changed during extraction.');
      }
      const after = disc ? undefined : await this.vfs.stat(virtualPath, { signal });
      const current = this.vfs.resolve(virtualPath);
      if (current.adapter !== resolved.adapter || current.path !== resolved.path || after && version != null && after.version !== version) throw failure('version-changed', 'Media changed during extraction.');
      let bytes = result.bytes;
      if (operation.format?.toLowerCase() === 'ass') {
        const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
        const replaced = text.replaceAll(',Arial,', ',Arial Unicode MS,');
        // The native StreamWriter emits its UTF-8 preamble only when rewriting the font.
        if (replaced !== text) bytes = Buffer.from('\uFEFF' + replaced);
      }
      extracted = { bytes, format: operation.format, consistency: reliable ? 'versioned' : 'unversioned' };
    } catch (error) { errors.push(error); }
    try { await lease.release(); } catch (error) {
      errors.push(error); reportCleanupFailure(errors.length === 1 ? error : combinedFailure(errors, failureMessage(errors[0], 'Media extraction failed.')));
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1 || !extracted) throw combinedFailure(errors, failureMessage(errors[0], 'Media extraction failed.'));
    return extracted;
  }

  async #run(args: readonly string[], { signal, redacted, redact, subtitle = false, timeoutMs = this.timeoutMs,
    maxOutputBytes = this.maxOutputBytes }: RunExtraction = {}): Promise<ExtractionProcessResult> {
    checkAbort(signal);
    while (this.#processes.size >= this.maxConcurrentExtractions) await waitFor(Promise.race([...this.#processes]), signal);
    checkAbort(signal);
    let child;
    try { child = startMediaProcess(this.mediaEncoder.encoderPath, args, { environment: this.mediaEncoder.environment }); }
    catch (error) { throw failure(subtitle ? 'subtitle-start-failure' : 'unavailable', 'The ffmpeg extraction process could not start.', error); }
    let failureReason: unknown, killTimer: NodeJS.Timeout | undefined, cancelDeadline: (() => void) | undefined;
    let outputSize = 0, diagnosticSize = 0;
    const processFailures: unknown[] = [], started = Promise.withResolvers<void>();
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    const terminate = (error: unknown) => {
      failureReason ??= error;
      try { child.kill(); } catch (failure) { processFailures.push(failure); }
      killTimer ??= setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) try { child.kill('SIGKILL'); } catch (failure) { processFailures.push(failure); }
      }, 1000);
      killTimer.unref();
    };
    const abort = () => terminate(failure('cancelled', 'Media extraction was cancelled.', signal?.reason));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on('data', (chunk: Buffer) => {
      outputSize += chunk.length;
      if (outputSize > maxOutputBytes) terminate(failure('invalid-response', 'Extraction output exceeded the configured limit.'));
      else stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => { diagnosticSize += chunk.length; if (diagnosticSize <= 1024 * 1024) stderr.push(chunk); });
    const completion = new Promise<number | null>(resolve => {
      child.once('spawn', () => started.resolve());
      child.once('error', error => {
        const unavailable = Object.assign(failure(subtitle ? 'subtitle-start-failure' : 'unavailable', 'The ffmpeg extraction process could not start.'), { cause: error });
        failureReason ??= unavailable; started.reject(unavailable);
      });
      child.once('close', resolve);
    });
    this.#processes.add(completion);
    try {
      try {
        await started.promise;
        try { this.onProcess({ pid: child.pid, args: args.map(value => value === redacted ? '[private source]' : value) }); }
        catch (cause) { throw Object.assign(failure('invalid-response', 'Extraction process observer failed.'), { cause }); }
        const milliseconds = subtitle ? subtitleTimeoutMilliseconds(this.getEncodingOptions()) : timeoutMs;
        cancelDeadline = deadline(milliseconds, () => terminate(failure(subtitle ? 'subtitle-timeout' : 'timeout', 'Media extraction timed out.')));
        if (signal?.aborted) abort();
      } catch (error) { terminate(error); }
      await completion;
      if (processFailures.length) throw combinedFailure(failureReason ? [failureReason, ...processFailures] : processFailures,
        failureMessage(failureReason, 'Extraction process cleanup failed.'));
      if (failureReason) throw failureReason;
      const diagnostics = Buffer.concat(stderr).toString('utf8');
      return { bytes: Buffer.concat(stdout), diagnostics: redact ? redact(diagnostics) : diagnostics.replaceAll(redacted ?? '\0', '[private source]'), exitCode: child.exitCode };
    } finally { this.#processes.delete(completion); cancelDeadline?.(); clearTimeout(killTimer); signal?.removeEventListener('abort', abort); }
  }

  close() {
    if (this.#closing) return this.#closing;
    const completed = Promise.withResolvers<void>(); this.#closing = completed.promise;
    void (async () => {
      this.#closed = true;
      for (const job of this.#jobs.values()) job.controller.abort();
      await Promise.allSettled([...this.#jobs.values()].map(job => job.promise));
      await Promise.allSettled([...this.#processes]);
      this.#cache.clear();
      this.#cacheSize = 0;
      const errors = [...this.#closeFailures];
      try { await this.subtitleCache.close(); } catch (error) { errors.push(error); }
      try { if (this.ownsBridge) await this.bridge.close(); } catch (error) { errors.push(error); }
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw combinedFailure(errors, 'Media extraction cleanup failed.');
    })().then(completed.resolve, completed.reject);
    return this.#closing;
  }
}
