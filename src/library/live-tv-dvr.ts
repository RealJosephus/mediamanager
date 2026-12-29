import { createHash } from 'node:crypto';
import { once } from 'node:events';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { configuredTunerOrigins } from '../core/live-tv-configuration-store.js';
import { stageLiveTvStateFile } from '../database/live-tv-state-files.js';
import { BinaryResult } from '../http/binary-result.js';
import { postProcessRecording, recordTransportStream } from '../media-execution/recording.js';
import { httpMediaUrl, isHlsManifest, udpMediaUrl } from '../media-execution/input.js';
import { safeOutboundFetch } from '../metadata/outbound-fetch.js';
import { LiveStreamReadBridge } from '../playback/live-stream-bridge.js';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { identityPathStyle } from '../storage/uri.js';
import { guideChannelId } from './live-tv-guide-channel.js';
import { findPostgresLinkedChildByPath } from './postgres-linked-child-resolution.js';
import { libraryError, sameId } from './records.js';
import { timerId } from './live-tv-state.js';
import type { BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { LiveTvConfiguration, LiveTvConfigurationStore } from '../core/live-tv-configuration-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { LiveReadHandle, OpenLiveRead } from '../playback/live-stream-bridge.js';
import type { LiveStreamsService } from '../playback/live-streams.js';
import type { StorageReadHandle } from '../storage/contracts.js';
import type { StorageFileStat, StorageFileSystem } from '../storage/files.js';
import type { LiveRecordingInput, LiveTvDiscoveredSource, LiveTvMediaSources } from './live-tv-media-sources.js';
import type { RecordingAssetOptions } from './live-tv-recording-assets.js';
import type { LiveTvTimersService, RecordingTimer } from './live-tv-timers-service.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';

type Text = string | null | undefined;
type Work<Result> = Result | PromiseLike<Result>;
type DvrTimer = Partial<RecordingTimer> & { Id: string };
type DvrSize = StorageFileStat['size'];
type DvrOutput = Awaited<ReturnType<StorageFileSystem['open']>> & Partial<Pick<FileHandle, 'sync'>>;
type DvrInput = { source: LiveTvDiscoveredSource; openRead?: OpenLiveRead; udp?: string; mappedHls: boolean;
  http?: { url: string; headers: RequestInit['headers']; allowedPrivateOrigins: string[] }; close(): Work<void> };
type DvrFiles = Pick<StorageFileSystem, 'spoolRoot' | 'vfs' | 'accessPath' | 'resolve' | 'open' | 'openRead' | 'readFile' | 'writeFile'
  | 'copyFile' | 'stat' | 'readdir' | 'mkdir' | 'mkdtemp' | 'rename' | 'rm' | 'unlink'>;
type DvrStorage = {
  fileSystem: DvrFiles;
  mediaFileSystem: DvrFiles;
  mediaBinding?(filename: string): string;
  isCurrentMedia?(filename: string): boolean;
  isCurrent?(): boolean;
  close?(): Work<void>;
};
type RetainedDvrStorage = DvrStorage & Required<Pick<DvrStorage, 'close' | 'mediaBinding'>>;
type RecordingLocation = ReturnType<typeof recordingLocation>;
type DirectCapture = { handle: FileHandle; size: bigint; replaced?: undefined } | { handle?: undefined; size?: undefined; replaced: true } | null;
const publicationPhases = ['capturing', 'publishing', 'post-processing', 'processed'] as const;
type PublicationPhase = typeof publicationPhases[number];
const knownPublicationPhases: ReadonlySet<unknown> = new Set(publicationPhases);
const isPublicationPhase = (value: unknown): value is PublicationPhase => knownPublicationPhases.has(value);
interface PublicationMetadata {
  timer: DvrTimer;
  path: string;
  seriesPath?: string;
  phase: PublicationPhase;
  retryCapture: boolean;
  fileIdentity?: unknown;
  mediaBinding?: unknown;
}
interface PendingPublication extends PublicationMetadata {
  spool: string;
  readPath: string;
  due: number;
  readers?: Set<Promise<void>>;
  storage?: DvrStorage;
}
interface PendingJob {
  captured?: boolean;
  announced?: boolean;
  controller: AbortController;
  readers: Set<Promise<void>>;
  finishing: boolean;
  writing: boolean;
  channel?: NativeItemEntity;
  playback?: LiveRecordingInput;
  path?: string;
  readPath?: string;
  spool?: string | null;
  storage?: DvrStorage;
  publication?: PendingPublication;
  position?: bigint;
  deadline?: NodeJS.Timeout;
  done?: Promise<unknown>;
  assets?: Promise<void>;
}
type ActiveJob = PendingJob & { storage: DvrStorage };
interface DvrOptions {
  fileSystem: DvrFiles;
  mediaFileSystem?: DvrFiles;
  publicationRetryMs?: number;
  dataPath: string;
  timers: Pick<LiveTvTimersService, 'readRecordingTimers' | 'updateRecordingTimer' | 'withRecordingRetention' | 'removeCompletedRecordings'>;
  configuration: ReturnType<LiveTvConfigurationStore['admitRead']>;
  tunerPrivateOrigins?(hostType?: string | null): readonly string[];
  library: {
    options?: { reversePath?(value: string): string | null | undefined };
    store: Pick<PostgresStore<PostgresDatabase>, 'run'>;
    itemCreation: { getItemById(id: string): Work<NativeItemEntity | null> };
    deleteItem(item: NativeItemEntity, options: { DeleteFileLocation: true; PreserveContainingDirectory?: boolean }): Work<unknown>;
  };
  mediaSources: Pick<LiveTvMediaSources, 'getMediaSources'>;
  liveStreams: Pick<LiveStreamsService, 'openOwned'>;
  mediaEncoder: Parameters<typeof recordTransportStream>[0];
  retainStorage?(): RetainedDvrStorage;
  folders?: { reconcile(): Work<unknown> };
  monitor?: { reportFileSystemChangeBeginning(filename: string): unknown; reportFileSystemChangeComplete(filename: string, refresh: boolean): unknown };
  searchSeries?(searchInfo: { Name?: Text; ProviderIds: Readonly<Record<string, string | null>> }, signal: AbortSignal): Work<readonly object[]>;
  saveAssets?(options: Omit<RecordingAssetOptions, 'library' | 'downloadImage' | 'recordingNfo' | 'onError'>): Work<unknown>;
  runBackground(operation: () => Promise<void>): Work<unknown>;
  queueRecordingRefresh?(filename: string, ready: () => void): Work<unknown>;
  recordingChanged?(id: string, active: boolean): void;
  queueLibraryScan?(): Work<unknown>;
  onError?(error: unknown): unknown;
}

const terminal = new Set<unknown>(['Cancelled', 'Completed']);
const missingCodes = new Set<unknown>(['ENOENT', 'ENOTDIR', 'not-found', 'not-directory']);
const missing = (error: unknown) => missingCodes.has(failureProperty(error, 'code'));
const key = ordinalIgnoreCaseKey;
const publicationFile = 'publication.json';
const recordingEnd = (timer: DvrTimer) => Date.parse(timer.EndDate!) + timer.PostPaddingSeconds! * 1000;
const fileIdentity = (info: BigIntStats) => info.isFile() && info.ino ? [info.dev, info.ino, info.birthtimeNs].join(':') : null;
const captureUnavailable = () => Object.assign(new Error('The original recording file is unavailable.'), { code: 'recording-unavailable' });
const dateParts = (value: string) => {
  const date = new Date(value), two = (number: number) => String(number).padStart(2, '0');
  return [String(date.getFullYear()).padStart(4, '0'), two(date.getMonth() + 1), two(date.getDate()),
    two(date.getHours()), two(date.getMinutes()), two(date.getSeconds())];
};
const pathApi = (filename: string) => identityPathStyle(filename) === 'windows' ? path.win32 : path.posix;

function recordingLocation(timer: DvrTimer, configuration: LiveTvConfiguration, dataPath: string, seriesYear: unknown) {
  const defaultPath = configuration.RecordingPath?.trim() ? configuration.RecordingPath : path.join(dataPath, 'livetv', 'recordings');
  const programSeries = timer.IsProgramSeries;
  const custom = programSeries ? configuration.SeriesRecordingPath : timer.IsMovie ? configuration.MovieRecordingPath : null;
  const root = custom?.trim() ? custom : defaultPath;
  const api = pathApi(root);
  const sanitize = (value: unknown) => String(value ?? '').replace(api === path.win32 ? /[<>:"/\\|?*\u0000-\u001f]/gu : /[/\\\u0000]/gu, '_').trim();
  const reservedWindowsDevice = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?=\.|$)/iu;
  const safeName = (value: Text) => {
    const cleaned = sanitize(value).replace(/[. ]+$/u, '') || 'Recording';
    return api === path.win32 ? cleaned.replace(reservedWindowsDevice, '$&_') : cleaned;
  };
  const kids = timer.Tags?.some(tag => ordinalIgnoreCaseEquals(tag, 'Kids'));
  const sports = timer.Tags?.some(tag => ordinalIgnoreCaseEquals(tag, 'Sports'));
  const group = programSeries ? 'Series' : timer.IsMovie ? 'Movies' : kids ? 'Kids' : sports ? 'Sports' : 'Other';
  const parts = [root];
  if (configuration.EnableRecordingSubfolders && ordinalIgnoreCaseEquals(root, defaultPath)) parts.push(group);
  const year = timer.ProductionYear != null ? ` (${timer.ProductionYear})` : '';
  const folder = programSeries ? safeName(timer.Name) + (seriesYear == null ? '' : ` (${seriesYear})`)
    : safeName((timer.Name ?? '') + (timer.IsMovie || kids ? year : ''));
  parts.push(folder);
  const seriesPath = programSeries ? api.join(...parts) : undefined;
  const seasonNumber = Number.isInteger(timer.SeasonNumber) && timer.SeasonNumber! >= 0 ? timer.SeasonNumber : null;
  if (programSeries && seasonNumber != null) parts.push(`Season ${seasonNumber}`);

  const stamp = dateParts(timer.StartDate!).join('_');
  let name = timer.Name ?? '';
  if (programSeries) {
    const episodeNumber = Number.isInteger(timer.EpisodeNumber) && timer.EpisodeNumber! >= 0 ? timer.EpisodeNumber : null;
    const numbered = seasonNumber != null && episodeNumber != null;
    if (numbered) name += ` S${String(seasonNumber).padStart(2, '0')}E${String(episodeNumber).padStart(2, '0')}`;
    else name += ' ' + (timer.OriginalAirDate && timer.OriginalAirDate.slice(0, 10) !== timer.StartDate!.slice(0, 10)
      ? dateParts(timer.OriginalAirDate).slice(0, 3).join('-') : stamp);
    const titled = name + (numbered ? ' ' : ' - ') + (timer.EpisodeTitle ?? '');
    if (timer.EpisodeTitle?.trim() && Buffer.byteLength(titled) < 250) name = titled;
  } else name += timer.IsMovie && year ? year : ' ' + stamp;
  return { api, directory: api.join(...parts), basename: safeName(name), seriesPath };
}

/** Each fired timer owns one recording, one input reservation and its growing file. */
export class LiveTvDvr {
  #jobs = new Map<string, PendingJob>();
  #timers = new Map<string, RecordingTimer>();
  #publications = new Map<string, PendingPublication>();
  #bridge = new LiveStreamReadBridge();
  #lifetime = new AbortController();
  #retention: Promise<unknown> = Promise.resolve();
  #wake: NodeJS.Timeout | undefined;
  #starting: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #generation = 0;
  #ready = false;

  declare readonly fileSystem: DvrFiles;
  declare readonly mediaFileSystem: DvrFiles;
  declare readonly publicationRetryMs: number;
  declare readonly dataPath: DvrOptions['dataPath'];
  declare readonly timers: DvrOptions['timers'];
  declare readonly configuration: DvrOptions['configuration'];
  declare readonly tunerPrivateOrigins: DvrOptions['tunerPrivateOrigins'];
  declare readonly library: DvrOptions['library'];
  declare readonly mediaSources: DvrOptions['mediaSources'];
  declare readonly liveStreams: DvrOptions['liveStreams'];
  declare readonly mediaEncoder: DvrOptions['mediaEncoder'];
  declare readonly retainStorage: DvrOptions['retainStorage'];
  declare readonly folders: DvrOptions['folders'];
  declare readonly monitor: DvrOptions['monitor'];
  declare readonly searchSeries: DvrOptions['searchSeries'];
  declare readonly saveAssets: DvrOptions['saveAssets'];
  declare readonly runBackground: DvrOptions['runBackground'];
  declare readonly queueRecordingRefresh: DvrOptions['queueRecordingRefresh'];
  declare readonly recordingChanged: DvrOptions['recordingChanged'];
  declare readonly queueLibraryScan: DvrOptions['queueLibraryScan'];
  declare readonly onError: DvrOptions['onError'];

  constructor({ fileSystem, mediaFileSystem = fileSystem, publicationRetryMs = 60000, ...options }: DvrOptions) {
    Object.assign(this, options, { fileSystem, mediaFileSystem, publicationRetryMs });
  }

  start() {
    if (this.#lifetime.signal.aborted) return Promise.resolve();
    return this.#starting ??= (async () => {
      const generation = this.#generation;
      const timers = await this.timers.readRecordingTimers();
      if (this.#lifetime.signal.aborted) return;
      this.#publications = await this.#recoverPublications();
      if (this.#lifetime.signal.aborted) return;
      this.#ready = true;
      if (generation === this.#generation) this.syncTimers(timers);
      else this.#schedule();
    })().catch(error => {
      this.#ready = false;
      this.#starting = undefined;
      if (this.#lifetime.signal.aborted) return;
      throw error;
    });
  }

  syncTimers(timers: readonly RecordingTimer[]) {
    if (this.#lifetime.signal.aborted) return;
    this.#generation++;
    this.#timers = new Map(timers.filter(timer => !terminal.has(timer.Status)).map(timer => [key(timer.Id), timer]));
    for (const [id, job] of this.#jobs) if (!job.finishing && !this.#timers.has(id)) job.controller.abort();
    this.#schedule();
  }

  #report(error: unknown) { try { void Promise.resolve(this.onError?.(error)).catch(() => {}); } catch { /* Retain the original recording state. */ } }

  #schedule() {
    clearTimeout(this.#wake);
    if (!this.#ready || this.#lifetime.signal.aborted) return;
    let next = Infinity;
    const now = Date.now();
    const admit = (id: string, timer: DvrTimer, due: number, publication?: PendingPublication) => {
      if (this.#jobs.has(id) || !Number.isFinite(due)) return;
      if (due > now) { next = Math.min(next, due); return; }
      const job: PendingJob = { controller: new AbortController(), readers: publication?.readers ?? new Set(),
        finishing: Boolean(publication), writing: false, path: publication?.path };
      this.#jobs.set(id, job);
      job.done = Promise.resolve().then(() => this.runBackground(() => this.#runJob(job, timer, publication))).catch(error => {
        const pending = this.#publications.get(id);
        if (pending) pending.due = Date.now() + this.publicationRetryMs;
        else if (this.#timers.get(id)?.StartDate === timer.StartDate) this.#timers.delete(id);
        if (!this.#lifetime.signal.aborted) this.#report(error);
      }).finally(() => {
        this.#jobs.delete(id);
        if (job.captured && !this.#lifetime.signal.aborted) {
          try { this.recordingChanged?.(timer.Id, false); } catch (error) { this.#report(error); }
        }
        this.#schedule();
      });
    };
    for (const [id, publication] of this.#publications) admit(id, publication.timer, publication.due, publication);
    for (const [id, timer] of this.#timers) {
      if (!this.#publications.has(id)) admit(id, timer, Date.parse(timer.StartDate) - 1000 * timer.PrePaddingSeconds);
    }
    if (Number.isFinite(next)) this.#wake = setTimeout(() => this.#schedule(), Math.min(2147483647, next - now)).unref();
  }

  isActive(id: Text) { return Boolean(id && this.#jobs.get(key(id))?.writing); }

  activeRecordingPaths(activeTimerId?: string) {
    const paths = [];
    for (const [id, job] of this.#jobs) {
      if (!job.path) continue;
      const active = this.#activeCapture(id, job);
      if (active && (activeTimerId === undefined || active.timer.Id && sameId(timerId(active.timer.Id), activeTimerId))) {
        paths.push(job.path);
      }
    }
    return paths;
  }

  #canOpenCapture(job: PendingJob) {
    return job.writing && !job.controller.signal.aborted && !this.#lifetime.signal.aborted
      && !!job.publication && job.storage?.isCurrentMedia?.(job.publication.path) !== false;
  }

  #activeCapture(id: string, job: PendingJob) {
    // A staged writer owns the spool, not a file which may appear at its
    // preferred destination before publication chooses the final name.
    if (!job.publication?.fileIdentity || !job.channel || !this.#canOpenCapture(job)) return;
    const timer = this.#timers.get(id);
    if (timer?.Status === 'InProgress') return { timer, channel: job.channel };
  }

  activeRecordingInfo(item: { Path?: string | null }) {
    if (!item.Path) return;
    for (const [id, job] of this.#jobs) {
      // The recording DTO follows the exact path and live timer. The broader
      // deletion guard below also protects aliases during cancellation.
      if (job.path === item.Path) return this.#activeCapture(id, job);
    }
  }

  recordingInput(item: { Path?: string | null }): LiveRecordingInput | undefined {
    if (!item.Path) return;
    for (const [id, job] of this.#jobs) {
      if (item.Path !== job.path) continue;
      const active = this.#activeCapture(id, job);
      if (!active) continue;
      return job.playback ??= {
        id: active.timer.Id, path: item.Path,
        current: () => this.#jobs.get(id) === job && !!this.#activeCapture(id, job),
        stream: () => this.#jobs.get(id) === job && this.#activeCapture(id, job) ? this.streamFile(active.timer.Id) : null,
        openRead: ({ signal }) => this.#readCapture(job, signal, false),
        probeRead: ({ signal }) => this.#readCapture(job, signal, true),
      };
    }
  }

  isActiveRecording(item: string | { Path?: string | null } | null | undefined) {
    const candidate = typeof item === 'string' ? item : item?.Path;
    if (typeof candidate !== 'string' || !candidate) return false;
    for (const job of this.#jobs.values()) {
      if (job.writing && typeof job.path === 'string' && ordinalIgnoreCaseEquals(job.path, candidate)) return true;
    }
    return false;
  }

  #runJob(pending: PendingJob, timer: DvrTimer, publication?: PendingPublication) {
    const storage: DvrStorage = publication?.storage ?? this.retainStorage?.() ?? { fileSystem: this.fileSystem, mediaFileSystem: this.mediaFileSystem };
    const job: ActiveJob = Object.assign(pending, { storage });
    return withCleanup(() => publication ? this.#resumePublication(job, publication) : this.#record(job, timer),
      [() => Promise.allSettled(job.readers), () => {
        if (this.#publications.get(key(timer.Id))?.storage !== job.storage) return job.storage.close?.();
      }], 'Recording storage release failed.');
  }

  #publicationRoot(fileSystem: DvrFiles) {
    const root = fileSystem.spoolRoot;
    return root ? pathApi(root).join(root, 'dvr-publications')
      : pathApi(this.dataPath).join(this.dataPath, 'livetv', 'dvr-publications');
  }

  async #createSpool(job: ActiveJob, signal: AbortSignal) {
    const { fileSystem } = job.storage, root = this.#publicationRoot(fileSystem);
    await fileSystem.mkdir(root, { recursive: true, signal });
    job.spool = await fileSystem.mkdtemp(pathApi(root).join(root, 'recording-'));
  }

  async #publicationBytes(fileSystem: DvrFiles, readPath: string): Promise<DvrSize> {
    try {
      const file = await fileSystem.stat(readPath, { bigint: true });
      if (!file.isFile()) throw new Error('The staged recording is not a regular file.');
      return file.size;
    } catch (error) { if (missing(error)) return 0n; throw error; }
  }

  async #recoverPublications() {
    const publications = new Map<string, PendingPublication>();
    const { fileSystem } = this, root = this.#publicationRoot(fileSystem);
    let entries;
    try { entries = await fileSystem.readdir(root, { withFileTypes: true }); }
    catch (error) { if (missing(error)) return publications; throw error; }
    const api = pathApi(root);
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^recording-[a-f0-9-]{36}$/u.test(entry.name)) continue;
      const spool = api.join(root, entry.name), stagedPath = api.join(spool, 'recording.ts');
      let metadata;
      try { metadata = await fileSystem.readFile(api.join(spool, publicationFile), 'utf8'); }
      catch (error) {
        if (!missing(error)) throw error;
        if (await this.#publicationBytes(fileSystem, stagedPath)) this.#report(error);
        else await fileSystem.rm(spool, { recursive: true, force: true });
        continue;
      }
      let state: PublicationMetadata;
      try {
        const parsed: unknown = JSON.parse(metadata);
        const fields: Record<string, unknown> = Object(parsed);
        const timer: Record<string, unknown> = Object(fields.timer);
        const phase = fields.phase;
        const { path: target, retryCapture, seriesPath, fileIdentity, mediaBinding } = fields;
        if (typeof timer.Id !== 'string' || !timer.Id.trim() || typeof target !== 'string'
          || !pathApi(target).isAbsolute(target) || !target.endsWith('.ts') || typeof retryCapture !== 'boolean'
          || seriesPath !== undefined && (typeof seriesPath !== 'string' || !pathApi(seriesPath).isAbsolute(seriesPath))
          || fileIdentity !== undefined && !/^\d+:\d+:\d+$/u.test(String(fileIdentity))
          || mediaBinding !== undefined && !/^[a-f0-9]{64}$/u.test(String(mediaBinding))
          || !isPublicationPhase(phase)) {
          throw new Error('The staged recording has invalid publication metadata.');
        }
        const id = key(timer.Id);
        if (publications.has(id)) throw new Error('More than one staged recording exists for this timer.');
        state = { ...fields, timer: { ...timer, Id: timer.Id }, path: target, retryCapture, phase,
          seriesPath, fileIdentity, mediaBinding };
      } catch (error) { this.#report(error); continue; }
      if (!state.fileIdentity && !await this.#publicationBytes(fileSystem, stagedPath)) {
        await fileSystem.rm(spool, { recursive: true, force: true });
        continue;
      }
      publications.set(key(state.timer.Id), { ...state, spool, readPath: state.fileIdentity ? state.path : stagedPath, due: 0 });
    }
    return publications;
  }

  async #savePublication(fileSystem: DvrFiles, { spool, timer, path: filename, seriesPath, phase, retryCapture, fileIdentity, mediaBinding }: PendingPublication) {
    const staged = await stageLiveTvStateFile(spool, publicationFile,
      JSON.stringify({ timer, path: filename, seriesPath, phase, retryCapture, fileIdentity, mediaBinding }), fileSystem);
    await withCleanup(async () => {
      await fileSystem.rename(staged.temporary, staged.filename);
      staged.published = true;
    }, [() => !staged.published && fileSystem.rm(staged.temporary, { force: true })], 'Recording publication metadata failed.');
  }

  async #setPublicationPhase(fileSystem: DvrFiles, publication: PendingPublication, phase: PublicationPhase) {
    await this.#savePublication(fileSystem, { ...publication, phase });
    publication.phase = phase;
  }

  async #openLocalCapture(fileSystem: DvrFiles, publication: PendingPublication, flags: 'r' | 'r+'): Promise<DirectCapture> {
    let handle: FileHandle | undefined, matched = false;
    try {
      handle = await fileSystem.open(publication.path, flags);
      const info = await handle.stat({ bigint: true });
      matched = fileIdentity(info) === publication.fileIdentity;
      return matched ? { handle, size: info.size } : { replaced: true };
    } catch (error) {
      if (!missing(error) && failureProperty(error, 'code') !== 'EISDIR') throw error;
      return null;
    } finally { if (!matched) await handle?.close(); }
  }

  #canReplaceCapture(storage: DvrStorage, publication: PendingPublication, capture: DirectCapture) {
    return capture?.replaced && (!storage.mediaBinding
      || publication.mediaBinding === storage.mediaBinding(publication.path));
  }

  async #reserveLocalCapture(job: ActiveJob, timer: DvrTimer, target: string, seriesPath: string | undefined, signal: AbortSignal) {
    const { fileSystem, mediaFileSystem: media, mediaBinding } = job.storage;
    job.path = target;
    let handle: DvrOutput;
    try { handle = await media.open(target, 'wx'); }
    catch (error) { if (failureProperty(error, 'code') === 'EEXIST') return null; throw error; }
    try {
      if (!('stat' in handle)) throw new TypeError('handle.stat is not a function');
      const identity = fileIdentity(await handle.stat({ bigint: true }));
      if (!identity) throw new Error('The local recording file has no stable identity.');
      await this.#createSpool(job, signal);
      const publication: PendingPublication = { spool: job.spool!, readPath: target, path: target, seriesPath, fileIdentity: identity,
        mediaBinding: mediaBinding?.(target), timer, phase: 'capturing', retryCapture: false, due: 0, readers: job.readers };
      await this.#savePublication(fileSystem, publication);
      job.publication = publication;
      job.readPath = target;
      return handle;
    } catch (error) {
      return withCleanup(() => { throw error; }, [() => handle.close(), () => media.rm(target, { force: true })],
        'The local recording could not be reserved.');
    }
  }

  #pathReserved(target: string, job: PendingJob, publication?: PendingPublication) {
    return [...this.#jobs.values()].some(other => other !== job && ordinalIgnoreCaseEquals(other.path, target))
      || [...this.#publications.values()].some(other => other !== publication && ordinalIgnoreCaseEquals(other.path, target));
  }

  async #openInput(channel: NativeItemEntity, mediaFileSystem: DvrFiles, configuration: LiveTvConfiguration, signal: AbortSignal): Promise<DvrInput> {
    const [candidate] = await this.mediaSources.getMediaSources(channel, { signal });
    if (!candidate) throw libraryError(404, 'The recording channel has no media source.');
    const request = { ItemId: channel.Id, OpenToken: candidate.OpenToken };
    const owner = candidate.RequiresOpening ? await this.liveStreams.openOwned(request, { signal }) : undefined;
    const source = owner?.MediaSource ?? candidate;
    // Owned bytes take precedence. The original URL can provide a manifest's
    // relative origin or allow FFmpeg to receive UDP directly.
    let openRead = owner?.openRead;
    const url = !openRead && source.Protocol === 'Http' ? httpMediaUrl(source.Path) : undefined;
    let http: DvrInput['http'];
    const udp = !openRead && source.Protocol === 'Udp' ? udpMediaUrl(source.Path) : undefined;
    if (!openRead && source.Protocol === 'File') openRead = options => mediaFileSystem.openRead(source.Path!, options);
    if (url) {
      const allowedPrivateOrigins = configuredTunerOrigins(configuration, owner?.tunerHostId, this.tunerPrivateOrigins);
      const sourceHeaders = source.RequiredHttpHeaders;
      const headers = sourceHeaders instanceof Map ? [...sourceHeaders] : sourceHeaders ?? undefined;
      http = { url, headers, allowedPrivateOrigins };
      openRead = async ({ signal: readSignal }) => {
        const controller = new AbortController();
        const combined = AbortSignal.any([readSignal, controller.signal]);
        const result = await safeOutboundFetch(url, { signal: combined, headers, allowedPrivateOrigins });
        if (!result.ok || !result.body) { controller.abort(); throw libraryError(502, 'The tuner did not supply a recording body.'); }
        return { stream: result.body, close: () => controller.abort() };
      };
    }
    if (!openRead && !udp) {
      await owner?.release();
      throw libraryError(422, 'The tuner source protocol has no recording input.');
    }
    const mappedHls = !owner?.openRead && source.Protocol === 'File'
      && (isHlsManifest(source.Container) || /\.m3u8?$/iu.test(source.Path ?? ''));
    return { source, openRead, http, udp, mappedHls, close: () => owner?.release() };
  }

  async #openOutput(job: ActiveJob, timer: DvrTimer, { api, directory, basename, seriesPath }: RecordingLocation, signal: AbortSignal): Promise<DvrOutput> {
    const { fileSystem, mediaFileSystem: media } = job.storage;
    if (job.publication) {
      if (!job.publication.fileIdentity) return fileSystem.open(job.readPath!, 'a');
      const previous = await this.#openLocalCapture(media, job.publication, 'r+');
      if (previous?.handle) {
        job.position = previous.size;
        return previous.handle;
      }
      if (!this.#canReplaceCapture(job.storage, job.publication, previous)) throw captureUnavailable();
      await this.#clearPublication(job, job.publication);
      job.path = job.readPath = job.publication = undefined;
    }
    await media.mkdir(directory, { recursive: true, signal });
    const { adapter, mount } = media.resolve(directory);
    const staged = !adapter.openFile || !mount.capabilities.replace;
    if (staged) {
      if (!fileSystem.spoolRoot) throw new Error('Recording requires writable spool storage for this destination.');
      await this.#createSpool(job, signal);
      job.readPath = pathApi(job.spool!).join(job.spool!, 'recording.ts');
    }
    const base = basename;
    for (let suffix = 1; ; suffix++) {
      signal.throwIfAborted();
      const candidate = suffix === 1 ? base : `${base} - ${suffix - 1}`;
      const target = api.join(directory, candidate + '.ts');
      if (!this.#pathReserved(target, job)) {
        if (staged) {
          let exists = false;
          try { await media.stat(target, { signal }); exists = true; } catch (error) { if (!missing(error)) throw error; }
          if (!exists && !this.#pathReserved(target, job)) {
            job.path = target;
            const publication: PendingPublication = { spool: job.spool!, readPath: job.readPath!, path: target, seriesPath,
              storage: job.storage, mediaBinding: job.storage.mediaBinding?.(target),
              timer, phase: 'capturing', retryCapture: false, due: 0, readers: job.readers };
            const output = await fileSystem.open(job.readPath!, 'wx');
            try {
              await this.#savePublication(fileSystem, publication);
              job.publication = publication;
              return output;
            } catch (error) {
              return withCleanup(() => { throw error; }, [() => output.close()], 'The staged recording could not be reserved.');
            }
          }
        } else {
          const handle = await this.#reserveLocalCapture(job, timer, target, seriesPath, signal);
          if (handle) return handle;
        }
      }
    }
  }

  async #checksum(fileSystem: DvrFiles, filename: string, size: DvrSize, signal: AbortSignal) {
    const handle = await fileSystem.openRead(filename, { signal });
    return withCleanup(async () => {
      if (handle.contentLength != null && handle.contentLength !== size) return null;
      let maximum: bigint | number | undefined;
      if (typeof size === 'string') {
        // A relational bigint comparison treats an invalid integer string as unordered.
        try { maximum = BigInt(size); } catch { /* Continue without a numeric upper bound. */ }
      } else maximum = size;
      let bytes = 0n;
      const hash = createHash('sha256');
      for await (const chunk of handle.stream) {
        signal.throwIfAborted();
        bytes += BigInt(chunk.length);
        if (maximum !== undefined && bytes > maximum) return null;
        hash.update(chunk);
      }
      return bytes === size ? hash.digest('hex') : null;
    }, [() => handle.close()], 'Recording verification failed.');
  }

  async #publishRecording(job: ActiveJob, publication: PendingPublication, size: DvrSize, signal: AbortSignal) {
    const api = pathApi(publication.path), original = api.parse(publication.path);
    const { fileSystem, mediaFileSystem, mediaBinding } = job.storage;
    let suffix = 0, sourceHash: string | null | undefined;
    for (;;) {
      signal.throwIfAborted();
      const target = publication.path;
      let existing;
      try { existing = await mediaFileSystem.stat(target, { signal }); }
      catch (error) { if (!missing(error)) throw error; }
      if (!existing) {
        let handle: StorageReadHandle | undefined;
        this.monitor?.reportFileSystemChangeBeginning(target);
        await withCleanup(async () => {
          await mediaFileSystem.mkdir(original.dir, { recursive: true, signal });
          handle = await fileSystem.openRead(publication.readPath, { signal });
          await mediaFileSystem.writeFile(target, handle.stream, { flag: 'wx', size, signal });
        }, [() => handle?.close(), () => this.monitor?.reportFileSystemChangeComplete(target, false)], 'Recording publication failed.');
        return;
      }
      if (existing.isFile()) {
        const targetHash = await this.#checksum(mediaFileSystem, target, size, signal);
        if (targetHash !== null) {
          sourceHash ??= await this.#checksum(fileSystem, publication.readPath, size, signal);
          if (targetHash === sourceHash) return;
        }
      }
      do { job.path = api.join(original.dir, `${original.name} - ${++suffix}${original.ext}`); }
      while (this.#pathReserved(job.path, job, publication));
      // A restart must resume the last reserved name, including when the
      // remote write completed but its response or the timer update was lost.
      const reservation = { path: job.path, mediaBinding: mediaBinding?.(job.path) };
      await this.#savePublication(fileSystem, { ...publication, ...reservation });
      Object.assign(publication, reservation);
    }
  }

  async #verifyCurrentCapture(publication: PendingPublication, { postProcessed = false }: { postProcessed?: boolean } = {}) {
    // Post-processors and library scans resolve the path in the live namespace.
    if (publication.mediaBinding && this.retainStorage) {
      const current = this.retainStorage();
      try { if (publication.mediaBinding !== current.mediaBinding(publication.path)) throw captureUnavailable(); }
      finally { await current.close(); }
    }
    if (publication.fileIdentity && !postProcessed) {
      const direct = await this.#openLocalCapture(this.mediaFileSystem, publication, 'r');
      if (!direct?.handle) throw captureUnavailable();
      await direct.handle.close();
    }
  }

  async #scanRecording(publication: PendingPublication) {
    if (this.#lifetime.signal.aborted) return false;
    await this.#verifyCurrentCapture(publication, { postProcessed: publication.phase === 'processed' });
    await this.folders?.reconcile();
    if (this.#lifetime.signal.aborted) return false;
    await this.queueLibraryScan?.();
    return true;
  }

  async #finishTimer(timer: DvrTimer, filename: string | null, retryCapture: boolean | undefined, { confirm = false }: { confirm?: boolean } = {}) {
    if (retryCapture) {
      const saved = await this.timers.updateRecordingTimer(timer, { Status: 'New', PrePaddingSeconds: 0,
        StartDate: new Date(Date.now() + 60000).toISOString(), RetryCount: timer.RetryCount! + 1 });
      if (confirm && !saved) throw new Error('The recording timer retry could not be saved.');
    } else if (filename) {
      const saved = await this.timers.updateRecordingTimer(timer, { Status: 'Completed', RecordingPath: filename }, { finish: true });
      if (confirm && !saved) throw new Error('The recording timer completion could not be saved.');
    } else await this.timers.updateRecordingTimer(timer, null);
  }

  async #resumePublication(job: ActiveJob, publication: PendingPublication) {
    const id = key(publication.timer.Id);
    if (!publication.fileIdentity) {
      // A restarted process can reacquire only the configured destination.
      // Keep the spool pending if that identity now points at different bytes.
      if (publication.mediaBinding && publication.mediaBinding !== job.storage.mediaBinding?.(publication.path)) throw captureUnavailable();
      publication.storage = job.storage;
    }
    if (publication.phase === 'capturing') {
      const current = this.#timers.get(id);
      if (current && Date.now() < recordingEnd(current)) {
        if (publication.fileIdentity) {
          const direct = await this.#openLocalCapture(job.storage.mediaFileSystem, publication, 'r');
          if (!direct?.handle && !this.#canReplaceCapture(job.storage, publication, direct)) throw captureUnavailable();
          await direct?.handle?.close();
        }
        job.spool = publication.spool;
        job.readPath = publication.readPath;
        job.publication = publication;
        job.finishing = false;
        return this.#record(job, current);
      }
      await this.#setPublicationPhase(job.storage.fileSystem, publication, 'publishing');
    }
    return this.#finishPublication(job, publication);
  }

  async #finishPublication(job: ActiveJob, publication: PendingPublication) {
    const { timer, readPath, seriesPath } = publication, signal = this.#lifetime.signal;
    const { fileSystem, mediaFileSystem } = job.storage;
    signal.throwIfAborted();
    const current = (await this.timers.readRecordingTimers()).find(candidate => key(candidate.Id) === key(timer.Id));
    let scan = true;
    if (current?.Status === 'Completed') {
      if (current.RecordingPath !== publication.path) throw new Error('The recording timer was completed with a different file.');
    } else if (!(publication.retryCapture && current?.RetryCount! > timer.RetryCount!)) {
      const direct = publication.fileIdentity ? await this.#openLocalCapture(mediaFileSystem, publication, 'r') : null;
      if (publication.fileIdentity && !direct?.handle) throw captureUnavailable();
      const size = direct?.handle ? direct.size : await this.#publicationBytes(fileSystem, readPath);
      await direct?.handle?.close();
      if (size && !publication.fileIdentity) {
        await this.#savePublication(fileSystem, publication);
        await this.#publishRecording(job, publication, size, signal);
        try {
          const configuration = (await this.configuration.getConfiguration())!;
          await this.saveAssets?.({ timer, filename: publication.path, seriesPath, configuration, signal, fileSystem });
        } catch (error) { this.#report(error); }
        try {
          await this.#enforceKeepUpTo(timer.SeriesTimerId, seriesPath, job.storage.isCurrent);
        } catch (error) { this.#report(error); }
      }
      if (direct && !size) {
        await Promise.allSettled([...job.readers]);
        await mediaFileSystem.rm(publication.path, { force: true });
      }
      const retry = publication.retryCapture && current && current.Status !== 'Cancelled' && Date.now() < Date.parse(timer.EndDate!);
      // If the timer commit succeeds but the runtime stops before seeing its
      // result, recovery still owns the recording's pending post-processing.
      if (size && !retry && publication.phase === 'publishing') await this.#setPublicationPhase(fileSystem, publication, 'post-processing');
      await this.#finishTimer(timer, size ? publication.path : null, retry, { confirm: Boolean(size) });
      scan = Boolean(size);
    }
    if (publication.phase === 'post-processing') {
      // As in Native, normal shutdown joins an admitted post-processor.
      // Keep the journal until it records that the attempt has finished.
      await this.#verifyCurrentCapture(publication);
      if (signal.aborted) return;
      try { await postProcessRecording((await this.configuration.getConfiguration())!, publication.path); }
      catch (error) { this.#report(error); }
      await this.#setPublicationPhase(fileSystem, publication, 'processed');
    }
    if (scan && !await this.#scanRecording(publication)) return;
    await Promise.allSettled([...job.readers]);
    await this.#clearPublication(job, publication);
  }

  async #clearPublication(job: ActiveJob, { timer, spool }: PendingPublication) {
    await job.storage.fileSystem.rm(spool, { recursive: true, force: true });
    this.#publications.delete(key(timer.Id));
    job.spool = null;
  }

  #enforceKeepUpTo(seriesId: Text, seriesPath: Text, isCurrent: () => boolean = () => true) {
    if (!seriesId?.trim() || !seriesPath) return;
    const work = this.#retention.then(() => this.#pruneRecordings(seriesId, isCurrent));
    this.#retention = work.catch(error => { if (!this.#lifetime.signal.aborted) this.#report(error); });
    return this.#retention;
  }

  #pruneRecordings(seriesId: string, isCurrent: () => boolean) {
    const signal = this.#lifetime.signal, available = () => !signal.aborted && isCurrent();
    if (!available()) return;
    const { library, mediaFileSystem: fileSystem } = this;
    const findByPath = (identity: string, isFolder: boolean) => findPostgresLinkedChildByPath({ library, store: library.store,
      itemCreation: library.itemCreation }, identity, isFolder);
    const active = (identity: string) => [...this.#jobs.values(), ...this.#publications.values()]
      .some(job => ordinalIgnoreCaseEquals(job.path, identity));
    const eligible = async (identity: string) => {
      if (active(identity)) return false;
      try { return (await fileSystem.stat(identity)).isFile(); }
      catch (error) { if (!missing(error)) this.#report(error); return false; }
    };
    return this.timers.withRecordingRetention(seriesId, { signal }, async ({ keepPrevious, visitTimers }) => {
      // Completed timers establish DVR ownership. A series directory can
      // contain independently imported video even when DVR also writes there.
      let keep = keepPrevious;
      await visitTimers(async timers => {
        const removed = [];
        for (const timer of timers) {
          if (!available()) break;
          if (!await eligible(timer.RecordingPath!) || keep-- > 0) continue;
          try {
            const item = await findByPath(timer.RecordingPath!, false);
            if (!available() || active(timer.RecordingPath!)) continue;
            if (item) await library.deleteItem(item, { DeleteFileLocation: true, PreserveContainingDirectory: true });
            else await fileSystem.unlink(timer.RecordingPath!);
            removed.push(timer);
          } catch (error) { this.#report(error); }
        }
        await this.timers.removeCompletedRecordings(removed);
      });
    });
  }

  async #record(job: ActiveJob, timer: DvrTimer) {
    const { fileSystem, mediaFileSystem, isCurrent } = job.storage;
    const stop = new AbortController();
    const signal = AbortSignal.any([this.#lifetime.signal, job.controller.signal, stop.signal]);
    const end = recordingEnd(timer);
    const deadline = () => {
      const remaining = end - Date.now();
      if (remaining <= 0) stop.abort();
      else job.deadline = setTimeout(deadline, Math.min(2147483647, remaining)).unref();
    };
    let input: DvrInput | undefined, output: DvrOutput | undefined, reader: LiveReadHandle | undefined;
    let bridge: Awaited<ReturnType<LiveStreamReadBridge['lease']>> | undefined, failure: unknown;
    let interrupted = false, monitored: boolean | undefined, written = 0;
    const write = async (bytes: Uint8Array) => {
      if (job.position === undefined) await output!.writeFile(bytes);
      else {
        // Reopen without creating a new file, and append to the verified handle.
        for (let offset = 0; offset < bytes.length;) {
          const position = Number(job.position);
          if (!Number.isSafeInteger(position)) throw new RangeError('The recording append position exceeds the file writer range.');
          const { bytesWritten } = await output!.write(bytes, offset, bytes.length - offset, position);
          if (!bytesWritten) throw new Error('The recording output could not write more bytes.');
          offset += bytesWritten;
          job.position += BigInt(bytesWritten);
        }
      }
      const firstWrite = !written && bytes.length > 0;
      written += bytes.length;
      const publication = job.publication;
      // Direct captures have a live library path. A remote spool does not
      // own its destination until publication succeeds. Never scan the spool.
      if (!firstWrite) return;
      job.captured = true;
      const announce = () => {
        if (job.announced || signal.aborted || !job.writing) return;
        job.announced = true;
        try { this.recordingChanged?.(timer.Id, true); } catch (error) { this.#report(error); }
      };
      if (publication?.fileIdentity && this.queueRecordingRefresh) {
        job.assets = Promise.resolve(job.assets).then(async () => {
          if (signal.aborted || !job.writing) return;
          await this.#verifyCurrentCapture(publication);
          // A player can request the item immediately after notification.
          // Wait for discovery without holding up either the writer or finalization.
          if (!signal.aborted && job.writing) await this.queueRecordingRefresh?.(publication.path, announce);
        }).catch(error => this.#report(error));
      } else announce();
    };
    try {
      deadline();
      if (!signal.aborted) {
        const channel = await this.library.itemCreation.getItemById(guideChannelId('Emby', timer.ChannelId));
        if (channel?.Type !== 'LiveTvChannel') throw libraryError(404, 'The recording channel was not found.');
        const configuration = (await this.configuration.getConfiguration())!;
        const ids = timer.SeriesProviderIds instanceof Map ? Object.fromEntries(timer.SeriesProviderIds) : timer.SeriesProviderIds;
        const matches = timer.IsSeries && ids && Object.keys(ids).length
          ? await this.searchSeries?.({ Name: timer.Name, ProviderIds: ids }, signal) : undefined;
        const location = recordingLocation(timer, configuration, this.dataPath, failureProperty(matches?.[0], 'ProductionYear'));
        input = await this.#openInput(channel, mediaFileSystem, configuration, signal);
        output = await this.#openOutput(job, timer, location, signal);
        if (job.publication!.fileIdentity) {
          this.monitor?.reportFileSystemChangeBeginning(job.path!);
          monitored = true;
        }
        const onStarted = async () => {
          const saved = await this.timers.updateRecordingTimer(timer, { Status: 'InProgress' });
          if (!saved) job.controller.abort();
          signal.throwIfAborted();
          job.channel = channel;
          job.writing = true;
          if (!job.publication!.fileIdentity) return;
          const { seriesPath } = job.publication!;
          job.assets = Promise.resolve().then(async () => {
            try { await this.saveAssets?.({ timer, filename: job.path!, seriesPath, configuration, signal: this.#lifetime.signal, fileSystem }); }
            catch (error) { this.#report(error); }
            try { await this.folders?.reconcile(); }
            catch (error) { this.#report(error); }
            try { await this.#enforceKeepUpTo(timer.SeriesTimerId, seriesPath, isCurrent); }
            catch (error) { this.#report(error); }
          });
        };
        const { source } = input;
        if (input.mappedHls) {
          bridge = await this.#bridge.leaseMappedHls(mediaFileSystem.vfs, mediaFileSystem.accessPath(source.Path!), { signal });
          await recordTransportStream(this.mediaEncoder, source, bridge.url, write, onStarted, { signal, mappedHls: true });
        } else if (!source.RequiresLooping && /ts$/iu.test(source.Container ?? '') && ['File', 'Http'].includes(source.Protocol!)) {
          reader = await input.openRead!({ signal });
          await onStarted();
          for await (const bytes of reader.stream!) {
            signal.throwIfAborted();
            await write(bytes);
          }
        } else if (input.udp) {
          await recordTransportStream(this.mediaEncoder, source, input.udp, write, onStarted, { signal });
        } else if (input.http) {
          bridge = await this.#bridge.leaseRemoteHttp(input.http.url, { ...input.http, signal });
          await recordTransportStream(this.mediaEncoder, source, bridge.url, write, onStarted, { signal, mappedHls: isHlsManifest(source.Container) });
        } else {
          bridge = await this.#bridge.lease(input.openRead!);
          await recordTransportStream(this.mediaEncoder, source, bridge.url, write, onStarted, { signal });
        }
      }
    } catch (error) { if (!signal.aborted) { failure = error; this.#report(error); } }
    finally {
      interrupted = this.#lifetime.signal.aborted && !job.controller.signal.aborted && Date.now() < end;
      clearTimeout(job.deadline);
      job.writing = false;
      job.channel = undefined;
      job.finishing = true;
    }
    for (const release of [() => reader?.close(), () => bridge?.release(), () => input?.close()]) {
      try { await release(); } catch (error) { this.#report(error); }
    }
    await withCleanup(async () => {
      try {
        await withCleanup(async () => { if (written) await output!.sync?.(); },
          [() => output?.close()], 'Recording output failed to close.');
      }
      catch (error) { failure = error; this.#report(error); }
      await job.assets;
      if (interrupted) return;
      if (!output && failureProperty(failure, 'code') === 'recording-unavailable') throw failure;
      const retryCapture = Boolean(failure && !signal.aborted && Date.now() < Date.parse(timer.EndDate!) && timer.RetryCount! < 10);
      if (job.publication) {
        job.publication.timer = timer;
        job.publication.phase = 'publishing';
        job.publication.retryCapture = retryCapture;
        this.#publications.set(key(timer.Id), job.publication);
        if (this.#lifetime.signal.aborted) {
          await this.#savePublication(fileSystem, job.publication);
          return;
        }
        await this.#finishPublication(job, job.publication);
        return;
      }
      await this.#finishTimer(timer, null, retryCapture);
    }, [() => monitored && this.monitor?.reportFileSystemChangeComplete(job.path!, false),
      async () => {
        if (!job.spool || job.publication) return;
        await Promise.allSettled([...job.readers]);
        await fileSystem.rm(job.spool, { recursive: true, force: true });
      }], 'Recording finalization failed.');
  }

  // Keep the opened file and its publication alive together. A probe reads
  // the current prefix, while a viewer follows the writer through final EOF.
  async #readCapture(job: PendingJob, stop: AbortSignal, snapshot: boolean): Promise<StorageReadHandle> {
    const signal = AbortSignal.any([stop, this.#lifetime.signal]);
    signal.throwIfAborted();
    const missing = () => libraryError(404, 'The active recording was not found.');
    if (!job.storage || !job.publication || !this.#canOpenCapture(job)) throw missing();
    const completion = Promise.withResolvers<void>();
    job.readers.add(completion.promise);
    let handle: FileHandle | undefined, closing: Promise<void> | undefined;
    const close = () => closing ??= (async () => {
      try { await handle?.close(); } finally { job.readers.delete(completion.promise); completion.resolve(); }
    })();
    try {
      let end: bigint | undefined;
      if (job.publication.fileIdentity) {
        const capture = await this.#openLocalCapture(job.storage.mediaFileSystem, job.publication, 'r');
        if (!capture?.handle) throw missing();
        handle = capture.handle;
        if (snapshot) end = capture.size;
      } else {
        if (snapshot) throw missing();
        handle = await job.storage.fileSystem.open(job.readPath!, 'r');
      }
      signal.throwIfAborted();
      if (!this.#canOpenCapture(job)) throw missing();
      const file = handle;
      async function* read() {
        const buffer = Buffer.allocUnsafe(65536);
        let position = 0;
        try {
          while (end === undefined || BigInt(position) < end) {
            signal.throwIfAborted();
            const length = end === undefined ? buffer.length : Math.min(buffer.length, Number(end - BigInt(position)));
            const { bytesRead } = await file.read(buffer, 0, length, position);
            if (!bytesRead) {
              if (!job.writing || end !== undefined) break;
              await delay(100, undefined, { signal });
              continue;
            }
            position += bytesRead;
            yield Buffer.from(buffer.subarray(0, bytesRead));
          }
        } finally { await close(); }
      }
      return { stream: read(), contentType: 'video/mp2t', close };
    } catch (error) { await close(); throw error; }
  }

  streamFile(id: string) {
    const job = this.#jobs.get(key(id));
    if (!job || !this.#canOpenCapture(job)) return null;
    return BinaryResult.stream(async (request, response) => {
      const abort = new AbortController(), signal = AbortSignal.any([abort.signal, this.#lifetime.signal]);
      const stop = () => abort.abort();
      request.once('aborted', stop); response.once('close', stop);
      let handle: StorageReadHandle | undefined;
      try {
        handle = await this.#readCapture(job, signal, false);
        response.setHeader('Content-Type', 'video/mp2t');
        if (request.method !== 'HEAD') for await (const bytes of handle.stream) {
          if (!response.write(bytes)) await once(response, 'drain', { signal });
        }
        response.end();
      } catch (error) { if (signal.aborted || response.headersSent) response.destroy(); else throw error; }
      finally {
        request.removeListener('aborted', stop); response.removeListener('close', stop);
        await handle?.close();
      }
    });
  }

  close() {
    if (this.#closing) return this.#closing;
    this.#lifetime.abort(); clearTimeout(this.#wake);
    return this.#closing = withCleanup(async () => {
      await Promise.allSettled([this.#starting, ...[...this.#jobs.values()].map(job => job.done)]);
      for (const publication of this.#publications.values()) await publication.storage?.close?.();
    }, [() => this.#bridge.close(), () => this.configuration.release()], 'Live TV recording shutdown failed.');
  }
}
