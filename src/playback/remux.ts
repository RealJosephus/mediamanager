import { startMediaProcess } from '../media-execution/process.js';
import { once } from 'node:events';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { failureProperty, operationFailure, withCleanup } from '../core/operation-failure.js';
import { ProbeReadBridge } from '../storage/probe-bridge.js';
import { StorageError } from '../storage/errors.js';
import { identityPathStyle } from '../storage/uri.js';
import { readVobSubCompanion, subtitleExtensionHint } from './subtitle-source.js';
import { getEncodingThreadCount } from './media-encoder.js';
import { leaseDiscInput, resolveDiscInput } from '../media-execution/disc-input.js';
import { remuxArguments, remuxPlan } from '../media-execution/streaming.js';
import { stageSubtitleBurn } from '../media-execution/subtitle-burn.js';
import { requireVirtualMediaPath } from '../media-execution/input.js';
import { TranscodeJobs, transcodingInfo } from './transcode-jobs.js';
import { TranscodeCache } from './transcode-cache.js';
import { LiveStreamReadBridge } from './live-stream-bridge.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FileHandle } from 'node:fs/promises';
import type { PlaybackStream, RemuxPlaybackSource, RemuxPlan, RemuxRequest, StreamingEncodingOptions } from '../media-execution/streaming.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { ProbeLease, ProbeLeaseOptions } from '../storage/probe-bridge.js';
import type { StorageStat } from '../storage/contracts.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { OpenLiveRead } from './live-stream-bridge.js';
import type { MediaEncoder, MediaEncodingOptions } from './media-encoder.js';
import type { SubtitleBurnSource } from './subtitle-burn-source.js';
import type { TranscodeJob, TranscodeSession } from './transcode-jobs.js';

export { remuxArguments, remuxPlan };

export interface RemuxSource extends RemuxPlaybackSource {
  Id?: string | null;
  BufferMs?: number | null;
  MediaAttachments?: readonly ({ Index: number; FileName?: string | null } | null)[] | null;
}

export interface RemuxOptions extends RemuxRequest, TranscodeSession {
  CpuCoreLimit?: number | null;
  TranscodeReasons?: string | null;
}

interface RemuxLife { signal?: AbortSignal; userId?: string | null; openRead?: OpenLiveRead }
type RemuxEncoding = MediaEncodingOptions & StreamingEncodingOptions;
type RemuxEncoder = Pick<MediaEncoder<RemuxEncoding>, 'ready' | 'encoderPath' | 'environment' | 'version' | 'capabilities' | 'probePath' | 'probeThreads' | 'getEncodingOptions'>
  & Partial<Pick<MediaEncoder, 'canEncodeAudio'>>;
type RemuxStorage = Pick<VirtualFileSystem, 'openRead' | 'openReadSnapshot' | 'list' | 'stat' | 'capabilities'>;
type RemuxBridge = Pick<ProbeReadBridge, 'lease' | 'leaseBuffer' | 'close'>;
type SubtitleBurn = Pick<SubtitleBurnSource<RemuxSource, PlaybackStream>, 'supports' | 'bitmapInput' | 'load' | 'fonts'>;

interface RemuxServiceOptions {
  vfs: RemuxStorage;
  bridge?: RemuxBridge;
  identityMap?: Pick<IdentityAccessMap, 'resolve'>;
  mediaEncoder: RemuxEncoder;
  subtitleBurn?: SubtitleBurn;
  getCacheDirectory?(): string | PromiseLike<string>;
  jobs?: TranscodeJobs;
  timeoutMs?: number;
  maxConcurrentRemuxes?: number;
  maxLiveBufferBytes?: number;
  onError?(error: unknown): unknown;
  onProcess?(event: { pid: number | undefined; args: string[] }): unknown;
}

interface RemuxSidecar { path: string; version: string | null; reliable: boolean }
interface RemuxInput {
  disc?: Awaited<ReturnType<typeof resolveDiscInput>>;
  before?: StorageStat;
  sidecars: Map<string, RemuxSidecar>;
  cacheable: boolean;
  openRead?: OpenLiveRead;
}

interface RemuxJob extends TranscodeJob {
  key: string;
  directory: string;
  controller: AbortController;
  options: RemuxOptions;
  cacheable: boolean;
  liveOutput?: LiveRemuxOutput;
  size: number;
  readers: Set<Promise<void>>;
  idle?: NodeJS.Timeout;
  watchdog?: NodeJS.Timeout;
  workspace?: string;
  file?: FileHandle;
  done?: Promise<void>;
  removing?: Promise<void>;
  finished?: boolean;
  error?: unknown;
}

const failure = (code: string, message: string, cause?: unknown) => Object.assign(new StorageError(code, message), cause === undefined ? {} : { cause });
const cleanupFailure = (errors: readonly unknown[]) => operationFailure(errors, 'Remux cleanup failed.');
const timeoutFailure = () => failure('timeout', 'Remuxing timed out.');
const maxRetainedBytes = 256 * 1024 * 1024;
const idleTimeoutMs = 10_000;

// Every progressive response needs the container preamble. A later viewer starts
// another encoder once the original preamble is outside this bounded window.
class LiveRemuxOutput {
  declare readonly buffer: Buffer;
  declare size: number;
  constructor(capacity: number) { this.buffer = Buffer.allocUnsafe(capacity); this.size = 0; }
  get start() { return Math.max(0, this.size - this.buffer.length); }
  append(bytes: Buffer) {
    this.size += bytes.length;
    const retained = bytes.subarray(Math.max(0, bytes.length - this.buffer.length));
    const offset = (this.size - retained.length) % this.buffer.length;
    const first = Math.min(retained.length, this.buffer.length - offset);
    retained.copy(this.buffer, offset, 0, first);
    retained.copy(this.buffer, 0, first);
  }
  read(position: number) {
    if (position < this.start) throw failure('range-not-satisfiable', 'Playback fell behind the retained live output.');
    const offset = position % this.buffer.length;
    const length = Math.min(this.size - position, this.buffer.length - offset, 65536);
    // The socket may still own this chunk when the encoder wraps the ring.
    return Buffer.from(this.buffer.subarray(offset, offset + length));
  }
}

function vobSubPair(stream?: PlaybackStream | null) {
  const identity = stream?.Path;
  if (!identity || stream?.IsTextSubtitleStream || !/\.(idx|sub)$/iu.test(identity) || !/(?:dvd_?sub|vobsub)/iu.test(stream?.Codec ?? '')) return;
  return { index: identity.replace(/\.sub$/iu, '.idx'), data: identity.replace(/\.idx$/iu, '.sub') };
}

export class RemuxService {
  #closing: Promise<void> | undefined;
  #jobs = new Set<RemuxJob>();
  #lifetime = new AbortController();
  #preparing = new Set<Promise<{ directory: string; input: RemuxInput }>>();
  #cache: TranscodeCache;
  #cacheReady: { directory: string; promise: Promise<void> } | undefined;
  #liveBridge: LiveStreamReadBridge | undefined;
  #cleanupErrors: unknown[] = [];

  declare readonly vfs: RemuxStorage;
  declare readonly bridge: RemuxBridge;
  declare readonly ownsBridge: boolean;
  declare readonly identityMap?: RemuxServiceOptions['identityMap'];
  declare readonly mediaEncoder: RemuxEncoder;
  declare readonly subtitleBurn?: SubtitleBurn;
  declare readonly getCacheDirectory: NonNullable<RemuxServiceOptions['getCacheDirectory']>;
  declare readonly jobs: TranscodeJobs;
  declare readonly timeoutMs: number;
  declare readonly maxConcurrentRemuxes: number;
  declare readonly maxLiveBufferBytes: number;
  declare readonly onError: NonNullable<RemuxServiceOptions['onError']>;
  declare readonly onProcess: NonNullable<RemuxServiceOptions['onProcess']>;

  constructor({ vfs, bridge, identityMap, mediaEncoder, subtitleBurn, getCacheDirectory = tmpdir,
    jobs = new TranscodeJobs(), timeoutMs = 21600000, maxConcurrentRemuxes = 4, maxLiveBufferBytes = 16 * 1024 * 1024,
    onError = () => {}, onProcess = () => {} }: RemuxServiceOptions) {
    if (!vfs) throw new TypeError('Remuxing requires VFS.');
    if (!mediaEncoder) throw new TypeError('Remuxing requires its startup media encoder.');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isSafeInteger(maxConcurrentRemuxes) || maxConcurrentRemuxes < 1) throw new TypeError('Positive remux limits are required.');
    if (!Number.isSafeInteger(maxLiveBufferBytes) || maxLiveBufferBytes < 1) throw new TypeError('A positive live output buffer size is required.');
    Object.assign(this, { vfs, bridge: bridge ?? new ProbeReadBridge(vfs), ownsBridge: !bridge, identityMap, mediaEncoder, subtitleBurn,
      jobs, timeoutMs, maxConcurrentRemuxes, maxLiveBufferBytes, getCacheDirectory, onError, onProcess });
    this.#cache = new TranscodeCache('progressive', onError);
  }
  get available() { return this.mediaEncoder.ready; }
  get canOpenSidecar() { return Boolean(this.identityMap); }
  plan(source: RemuxSource, options: RemuxOptions, configuration = this.mediaEncoder.getEncodingOptions()) {
    return remuxPlan(source, options, { configuration, capabilities: this.mediaEncoder.capabilities, version: this.mediaEncoder.version,
      subtitleBurn: this.subtitleBurn, canOpenSidecar: this.canOpenSidecar });
  }
  #sidecarPath(identityPath: string) {
    if (!this.identityMap) throw new TypeError('Sidecar input requires an identity path mapping.');
    return this.identityMap.resolve({ identityPath, style: identityPathStyle(identityPath) });
  }
  leaseSidecar(identityPath: string, lifetime: ProbeLeaseOptions) {
    return this.bridge.lease(this.#sidecarPath(identityPath), lifetime);
  }
  async #leaseEmbeddedSubtitle(stream: PlaybackStream, lifetime: ProbeLeaseOptions, sidecars: ReadonlyMap<string, RemuxSidecar>) {
    const identity = stream.Path;
    const pair = vobSubPair(stream);
    if (pair) {
      const { index, data } = pair;
      const indexFile = sidecars.get(index), dataFile = sidecars.get(data);
      try { return await this.bridge.lease(indexFile?.path ?? this.#sidecarPath(index), {
        ...lifetime, version: indexFile?.version, relatedPaths: [dataFile?.path ?? this.#sidecarPath(data)],
      }); }
      catch (error) { if (index === identity || failureProperty(error, 'code') !== 'not-found') throw error; }
    }
    if (!identity) throw failure('not-found', 'The external subtitle has no path.');
    return this.leaseSidecar(identity, { ...lifetime, version: sidecars.get(identity)?.version, extensionHint: subtitleExtensionHint(stream) });
  }
  supports(source: RemuxSource, options: RemuxOptions) {
    if (!this.available || this.#lifetime.signal.aborted) return false;
    try { this.plan(source, options); return true; } catch { return false; }
  }

  async #cacheDirectory(signal: AbortSignal) {
    const directory = path.resolve(await this.getCacheDirectory());
    signal.throwIfAborted();
    if (this.#cacheReady?.directory !== directory) {
      const ready = { directory, promise: this.#cache.prepare(directory) };
      this.#cacheReady = ready;
      ready.promise.catch(() => { if (this.#cacheReady === ready) this.#cacheReady = undefined; });
    }
    await this.#cacheReady.promise;
    return directory;
  }

  async #inputSnapshot(source: RemuxSource, virtualPath: string | undefined, plan: RemuxPlan, signal: AbortSignal, openRead?: OpenLiveRead): Promise<RemuxInput> {
    const disc = plan.discInput ? await resolveDiscInput(this.vfs, source.VideoType, requireVirtualMediaPath(virtualPath), signal) : undefined;
    const before = disc || openRead ? undefined : await this.vfs.stat(requireVirtualMediaPath(virtualPath), { signal });
    const explicit = [plan.externalAudio?.path, plan.externalSubtitle?.Path, plan.burnSubtitle?.Path].filter((value): value is string => Boolean(value));
    const identities = new Set(explicit);
    for (const stream of [plan.externalSubtitle, plan.burnSubtitle]) {
      const pair = vobSubPair(stream);
      if (pair) { identities.add(pair.index); identities.add(pair.data); }
    }
    const sidecars = new Map(await Promise.all([...identities].map(async identity => {
      const path = this.#sidecarPath(identity);
      const stat = async (file: string) => {
        const info = await this.vfs.stat(file, { signal });
        return { path: file, version: info.version ?? null, reliable: this.vfs.capabilities(file).reliableVersion };
      };
      let sidecar: RemuxSidecar;
      try { sidecar = explicit.includes(identity) ? await stat(path) : await readVobSubCompanion(this.vfs, path, signal, stat); }
      catch (error) {
        const pair = vobSubPair(plan.externalSubtitle);
        if (failureProperty(error, 'code') !== 'not-found' || pair?.index !== identity || pair.data !== plan.externalSubtitle?.Path) throw error;
        sidecar = { path, version: null, reliable: this.vfs.capabilities(path).reliableVersion };
      }
      return [identity, sidecar] as const;
    })));
    const cacheable = !plan.live && !source.LiveStreamId && (disc ? disc.version != null : before?.version != null && this.vfs.capabilities(requireVirtualMediaPath(virtualPath)).reliableVersion)
      && [...sidecars.values()].every(value => value.version != null && value.reliable);
    return { disc, before, sidecars, cacheable, openRead };
  }

  async #prepare(source: RemuxSource, virtualPath: string | undefined, plan: RemuxPlan, signal: AbortSignal, openRead?: OpenLiveRead) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(timeoutFailure()), this.timeoutMs); timer.unref();
    const preparing = AbortSignal.any([signal, controller.signal]);
    const pending = (async () => {
      const directory = await this.#cacheDirectory(preparing);
      preparing.throwIfAborted();
      const input = await this.#inputSnapshot(source, virtualPath, plan, preparing, openRead);
      preparing.throwIfAborted();
      return { directory, input };
    })();
    this.#preparing.add(pending);
    try { return await pending; }
    catch (error) { if (preparing.aborted) throw preparing.reason; throw error; }
    finally { clearTimeout(timer); this.#preparing.delete(pending); }
  }

  async stream(source: RemuxSource, virtualPath: string | undefined, options: RemuxOptions, request: Pick<IncomingMessage, 'headers' | 'method'>,
    response: ServerResponse, { signal, userId, openRead }: RemuxLife = {}) {
    const configuration = this.mediaEncoder.getEncodingOptions();
    const plan = this.plan(source, options, configuration), threads = getEncodingThreadCount(configuration, options.CpuCoreLimit);
    if (!this.available) throw failure('unavailable', 'The ffmpeg remux process is unavailable.');
    const lifetime = this.#lifetime.signal;
    signal = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    signal.throwIfAborted();
    response.setHeader('Accept-Ranges', 'none');
    response.setHeader('Content-Type', plan.mime);
    if (request.method === 'HEAD') { response.end(); return; }
    const deadline = performance.now() + this.timeoutMs;
    const { directory, input } = await this.#prepare(source, virtualPath, plan, signal, openRead);
    signal.throwIfAborted();
    const { disc, before, sidecars } = input;
    // As in Native, a seek or a different requested codec in the same session
    // can read the existing output. Its VFS inputs still have to match.
    const key = JSON.stringify([directory, source.LiveStreamId ?? (plan.live ? source.Id : null), source.Path, virtualPath, disc?.version ?? before?.version,
      request.headers['user-agent'], options.DeviceId, options.PlaySessionId, plan.container, userId,
      options.PermitAudioEncoding, options.PermitVideoEncoding, [...sidecars].map(([identity, input]) => [identity, input.path, input.version])]);
    const reusable = () => [...this.#jobs].find(job => job.key === key && !job.liveOutput?.start);
    let job = reusable();
    while (job?.error || job?.controller.signal.aborted) {
      await this.#remove(job);
      signal.throwIfAborted();
      job = reusable();
    }
    if (!job) {
      const remaining = plan.live ? this.timeoutMs : Math.ceil(deadline - performance.now());
      if (remaining < 1) throw timeoutFailure();
      job = this.#start(key, directory, source, virtualPath, plan, threads,
        userId ? { ...options, PlaybackUserId: userId } : options, input, remaining);
    }
    clearTimeout(job.idle); job.idle = undefined;
    const reader = this.#deliver(job, response, signal);
    job.readers.add(reader);
    try { await reader; }
    finally {
      job.readers.delete(reader);
      if (job.readers.size === 0 && !job.removing) {
        if (signal.aborted && !job.size) await this.#remove(job);
        else await this.#idle(job);
      }
    }
  }

  #start(key: string, directory: string, source: RemuxSource, virtualPath: string | undefined, plan: RemuxPlan, threads: number,
    options: RemuxOptions, input: RemuxInput, timeoutMs: number) {
    const active = [...this.#jobs.values()].filter(job => !job.finished || job.readers.size > 0).length;
    if (active >= this.maxConcurrentRemuxes) throw failure('busy', 'The remux concurrency limit has been reached.');
    const controller = new AbortController();
    const job: RemuxJob = { key, directory, controller, options, cacheable: input.cacheable, size: 0, readers: new Set(),
      liveOutput: plan.live ? new LiveRemuxOutput(this.maxLiveBufferBytes) : undefined };
    this.#jobs.add(job);
    this.jobs.register(job, {
      describe: () => transcodingInfo(plan, options, undefined, this.mediaEncoder.getEncodingOptions().HardwareAccelerationType,
        (plan.inputVideo?.BitRate ?? 0) + (plan.audioOutput?.bitrate ?? 0)),
      stop: () => this.#remove(job),
      ping: () => { if (job.idle && !job.finished) this.#armIdle(job); },
    });
    job.watchdog = setTimeout(() => controller.abort(timeoutFailure()), timeoutMs).unref();
    job.done = this.#produce(source, virtualPath, plan, threads, job, input, timeoutMs)
      .catch(error => { job.error = controller.signal.aborted ? controller.signal.reason : error; })
      .finally(() => {
        clearTimeout(job.watchdog);
        job.finished = true;
        if (job.readers.size === 0 && !job.removing) this.#idle(job).catch(this.onError);
      });
    return job;
  }

  #armIdle(job: RemuxJob) {
    clearTimeout(job.idle);
    job.idle = setTimeout(() => { this.#remove(job).catch(this.onError); }, idleTimeoutMs);
    job.idle.unref();
  }

  async #idle(job: RemuxJob) {
    if (job.error || !job.cacheable || job.controller.signal.aborted) return this.#remove(job);
    this.#armIdle(job);
    let bytes = 0, entries = 0;
    for (const candidate of [...this.#jobs.values()].reverse()) {
      if (candidate.removing || !candidate.finished || candidate.readers.size) continue;
      if (entries >= this.maxConcurrentRemuxes || bytes + candidate.size > maxRetainedBytes) this.#remove(candidate).catch(this.onError);
      else { entries++; bytes += candidate.size; }
    }
  }

  async #deliver(job: RemuxJob, response: ServerResponse, signal: AbortSignal) {
    signal = AbortSignal.any([signal, job.controller.signal]);
    try {
      let position = 0;
      while (true) {
        signal.throwIfAborted();
        const available = job.size - position;
        if (available > 0) {
          let buffer;
          if (job.liveOutput) buffer = job.liveOutput.read(position);
          else {
            if (!job.file) throw failure('invalid-response', 'The progressive output file is unavailable.');
            buffer = Buffer.allocUnsafe(Math.min(available, 65536));
            const { bytesRead } = await job.file.read(buffer, 0, buffer.length, position);
            buffer = buffer.subarray(0, bytesRead);
          }
          signal.throwIfAborted();
          if (!buffer.length) throw failure('invalid-response', 'The progressive output ended unexpectedly.');
          position += buffer.length;
          if (!response.write(buffer)) await once(response, 'drain', { signal });
        } else if (job.finished) {
          if (job.error) throw job.error;
          response.end(); return;
        } else await delay(50, undefined, { signal });
      }
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw error;
    }
  }

  async #produce(source: RemuxSource, virtualPath: string | undefined, plan: RemuxPlan, threads: number, job: RemuxJob,
    { disc, before, sidecars, openRead }: RemuxInput, timeoutMs: number) {
    const { signal } = job.controller;
    if (!job.liveOutput) {
      job.workspace = await this.#cache.create(job.directory);
      job.file = await open(path.join(job.workspace, 'output'), 'wx+', 0o600);
    }
    signal.throwIfAborted();
    const lifetime = { signal, expiresInMs: plan.live ? null : timeoutMs };
    if (source.LiveStreamId && source.BufferMs != null && source.BufferMs > 0) await delay(source.BufferMs, undefined, { signal });
    let lease: Pick<ProbeLease, 'url' | 'release'>;
    if (openRead) {
      this.#liveBridge ??= new LiveStreamReadBridge();
      lease = await this.#liveBridge.lease(openRead, { signal });
    } else lease = disc ? await leaseDiscInput(this.bridge, disc, this.mediaEncoder, lifetime)
      : await this.bridge.lease(requireVirtualMediaPath(virtualPath), { ...lifetime, version: before?.version });
    let child: ReturnType<typeof startMediaProcess> | undefined;
    let done: Promise<number | null> | undefined, failed: unknown, primary: unknown, killTimer: NodeJS.Timeout | undefined;
    let subtitles: Awaited<ReturnType<typeof stageSubtitleBurn>>, externalAudio: ProbeLease | undefined, externalSubtitle: ProbeLease | undefined;
    const cleanupErrors: unknown[] = [];
    const kill = () => {
      const current = child;
      if (killTimer || !current || current.exitCode !== null || current.signalCode !== null) return;
      try { current.kill(); } catch (error) { cleanupErrors.push(error); }
      killTimer = setTimeout(() => {
        if (current.exitCode !== null || current.signalCode !== null) return;
        try { current.kill('SIGKILL'); } catch (error) { cleanupErrors.push(error); }
      }, 1000); killTimer.unref();
    };
    const abort = () => { failed ??= signal.reason; kill(); };
    const verifySidecars = () => Promise.all([...sidecars.values()].filter(value => value.version != null).map(async ({ path, version }) => {
      if ((await this.vfs.stat(path, { signal })).version !== version) throw failure('version-changed', 'A sidecar changed during remuxing.');
    }));
    try {
      signal.throwIfAborted();
      subtitles = await stageSubtitleBurn(this.subtitleBurn, source, plan.burnSubtitle, virtualPath, signal);
      if (plan.externalSubtitle) externalSubtitle = await this.#leaseEmbeddedSubtitle(plan.externalSubtitle, lifetime, sidecars);
      if (plan.externalAudio) externalAudio = await this.leaseSidecar(plan.externalAudio.path, { ...lifetime, version: sidecars.get(plan.externalAudio.path)?.version });
      await verifySidecars();
      signal.throwIfAborted();
      const args = remuxArguments(lease.url, plan, threads, this.mediaEncoder.version, subtitles, externalAudio?.url, externalSubtitle?.url);
      const overrides = plan.videoOutput?.hardware?.environment;
      const environment = overrides ? { ...(this.mediaEncoder.environment ?? process.env), ...overrides } : this.mediaEncoder.environment;
      let running;
      try { running = startMediaProcess(this.mediaEncoder.encoderPath, args, { environment, cwd: subtitles?.cwd }); }
      catch (error) { throw failure('unavailable', 'The remux process could not start.', error); }
      child = running;
      const started = Promise.withResolvers<void>();
      done = new Promise<number | null>(resolve => {
        running.once('spawn', started.resolve);
        running.once('error', error => {
          const startup = failure('unavailable', 'The remux process could not start.', error);
          failed = failed === undefined ? startup : cleanupFailure([failed, startup]); started.reject(failed);
        });
        running.once('close', resolve);
      });
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      running.stderr.on('data', () => {});
      try {
        await started.promise;
        signal.throwIfAborted();
        job.active = true;
        this.jobs.activate(job);
        const inputUrls = new Set([lease.url, externalSubtitle?.url, externalAudio?.url]);
        this.onProcess({ pid: running.pid, args: args.map(value => inputUrls.has(value) ? '[private source]' : value) });
        for await (const chunk of running.stdout) {
          signal.throwIfAborted();
          const bytes: unknown = chunk;
          if (!Buffer.isBuffer(bytes)) throw failure('invalid-response', 'The remux process did not return byte output.');
          if (job.liveOutput) {
            job.liveOutput.append(bytes);
            job.size = job.liveOutput.size;
            job.watchdog?.refresh();
            continue;
          }
          const file = job.file;
          if (!file) throw failure('invalid-response', 'The progressive output file is unavailable.');
          for (let offset = 0; offset < bytes.length;) {
            const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, job.size);
            if (!bytesWritten) throw failure('invalid-response', 'The progressive output could not be written.');
            offset += bytesWritten;
            job.size += bytesWritten;
          }
        }
        await done;
        if (failed) throw failed;
        if (running.exitCode !== 0 || !job.size) throw failure('invalid-response', 'The selected streams could not be processed.');
        if (disc) await disc.verify(signal);
        else if (before) {
          const after = await this.vfs.stat(requireVirtualMediaPath(virtualPath), { signal });
          if (before.version != null && before.version !== after.version) throw failure('version-changed', 'The source changed during remuxing.');
        }
        await verifySidecars();
      } finally {
        kill();
        await done;
      }
    } catch (error) { primary = error; }
    finally {
      clearTimeout(killTimer); signal.removeEventListener('abort', abort);
      if (done) await done;
      try { await subtitles?.release(); } catch (error) { cleanupErrors.push(error); }
      try { await externalSubtitle?.release(); } catch (error) { cleanupErrors.push(error); }
      try { await externalAudio?.release(); } catch (error) { cleanupErrors.push(error); }
      try { await lease.release(); } catch (error) { cleanupErrors.push(error); }
      this.#cleanupErrors.push(...cleanupErrors);
    }
    const errors = primary === undefined ? cleanupErrors : [primary, ...cleanupErrors];
    if (errors.length) throw cleanupFailure(errors);
  }

  #remove(job: RemuxJob) {
    if (job.removing) return job.removing;
    job.controller.abort(failure('cancelled', 'Remuxing was stopped.'));
    clearTimeout(job.idle); job.idle = undefined;
    // A concurrent DELETE for this session must join the same cleanup as the disconnected reader.
    job.removing = withCleanup(async () => { await job.done; await Promise.allSettled([...job.readers]); },
      [() => job.file?.close(), () => job.workspace && this.#cache.remove(job.directory, job.workspace),
        () => { this.#jobs.delete(job); this.jobs.unregister(job); }], 'Remux output cleanup failed.');
    job.removing.catch(error => this.#cleanupErrors.push(error));
    return job.removing;
  }

  close() {
    if (this.#closing) return this.#closing;
    const completion = Promise.withResolvers<void>(); this.#closing = completion.promise;
    this.#lifetime.abort(failure('closed', 'Remuxing is closed.'));
    (async () => {
      const jobs = [...this.#jobs.values()];
      await Promise.allSettled(jobs.map(job => this.#remove(job)));
      await Promise.allSettled([...this.#preparing]);
      this.#cache.close();
      const errors = [...this.#cleanupErrors];
      try { await this.#liveBridge?.close(); } catch (error) { errors.push(error); }
      if (this.ownsBridge) try { await this.bridge.close(); } catch (error) { errors.push(error); }
      if (errors.length) throw cleanupFailure(errors);
    })().then(completion.resolve, completion.reject);
    return this.#closing;
  }
}
