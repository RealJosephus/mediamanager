import path from 'node:path';
import { tableDefinition } from '../database/model.js';
import { parseLosslessJson } from '../core/json.js';
import { NativeLruCache } from '../core/native-lru.js';
import { nativeGuid } from '../users/native.js';
import { nativeDate } from '../sessions/user-data.js';
import { ProbeReadBridge } from '../storage/probe-bridge.js';
import type { BookArchiveService } from '../storage/archive-reader.js';
import { identityPathStyle } from '../storage/uri.js';
import { bookRuntimeTicks } from './book-runtime.js';
import { probeRaw, probeRemoteRaw } from '../storage/ffprobe.js';
import { decodeNativeText } from '../core/native-text.js';
import { clrTrim } from '../metadata/whitespace.js';
import { normalizeProbe } from '../storage/probe-normalizer.js';
import { getDvdMediaFiles, verifyDvdMediaFiles } from '../storage/dvd-media-files.js';
import { readBlurayDiscInfo, verifyBlurayDiscInfo } from '../storage/bluray-disc-info.js';
import { mergeBlurayProbe } from '../storage/bluray-probe-info.js';
import { StorageError, checkAbort } from '../storage/errors.js';
import { externalCandidates, discoverExternalStreams } from '../storage/external-streams.js';
import { applyProbeMetadata, normalizeProbeChapters } from '../storage/probe-metadata.js';
import { persistMetadataInDatabase, insertVideoVersions } from '../metadata/persistence.js';
import { invalidateVideoParent } from './video-version-discovery.js';
import { defaultLibraryOptions } from './options.js';
import { internalImagePath } from '../metadata/image-paths.js';
import { supportsProbeMetadata, probeItemType, probeIsVideo, probeFileProtocol, probeFileChanged, probeCompleteMedia, missingProbeInfo, probeExternalFilesChanged, probeFetchDecision, normalizeProbeFileDate } from '../storage/probe-lifecycle.js';
import { ExternalDataManager } from './external-data.js';
import { mapRecord, nonemptyId } from './records.js';
import { ItemUpdateType } from '../metadata/save-manager.js';
import { MetadataUpdateHost } from '../metadata/update-host.js';
import { MetadataImages } from '../metadata/images.js';
import { itemRequiresJson } from './item-data.js';
import { cloneNativeItemEntity } from './native-item-entity.js';
import { loadPostgresRowsByIds } from './postgres-library-query.js';
import { failureProperty } from '../core/operation-failure.js';
import type { Localization } from '../core/i18n.js';
import type { NativeItemRow } from '../database/postgres-item-query-contracts.js';
import type { MetadataLogger } from '../metadata/contracts.js';
import type { MetadataStore } from '../metadata/persistence.js';
import type { MetadataRefreshOptions } from '../metadata/refresh-contracts.js';
import type { MetadataSaveResult } from '../metadata/save-item.js';
import type { MetadataUpdateLibrary } from '../metadata/update-host.js';
import type { MediaEncoder } from '../playback/media-encoder.js';
import type { AutomaticSubtitleOptions, ProbeSubtitleDownload } from '../playback/automatic-subtitles.js';
import type { StorageDirectoryEntry, StorageReadHandle } from '../storage/contracts.js';
import type { ProbeReadOptions, ProbeResult } from '../storage/ffprobe.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { ExactInteger } from '../storage/range.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { LibraryMetadataContext } from './metadata-context.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { LibraryOptions } from './options.js';

type TransportTimestamp = 'None' | 'Zero' | 'Valid' | null;
type NormalizedProbe = Omit<ReturnType<typeof normalizeProbe>, 'Timestamp'> & { Timestamp: TransportTimestamp };
type ProbeInfo = NormalizedProbe | ReturnType<typeof mergeBlurayProbe<NormalizedProbe>>;
type ProbeStream = { Index: number; Type?: string; IsTextSubtitleStream?: boolean; SupportsExternalStream?: boolean; IsAVC?: boolean | null; IsExternal?: boolean; Codec?: string | null; Path?: string | null; Language?: string | null };
type ProbeSettings = AutomaticSubtitleOptions & Pick<LibraryOptions, 'AllowEmbeddedSubtitles' | 'EnableChapterImageExtraction' | 'ExtractChapterImagesDuringLibraryScan'
  | 'DelimiterWhitelist' | 'CustomTagDelimiters' | 'UseCustomTagDelimiters' | 'PreferNonstandardArtistsTag' | 'EnableEmbeddedTitles' | 'EnableEmbeddedExtrasTitles'>;
type ProbeContext = LibraryMetadataContext & {
  libraryOptions: LibraryMetadataContext['libraryOptions'] & ProbeSettings;
  globalOptions: LibraryMetadataContext['globalOptions'] & { DummyChapterDuration?: number };
};
type ProbeItem = Pick<NativeItemEntity, 'Id' | 'Path' | 'Type'> & Partial<Pick<NativeItemEntity, 'Tags'>> & {
  SourceType?: string | number | null;
  IsFileProtocol?: boolean | null;
  IsCompleteMedia?: boolean | null;
  DateModified?: string | null;
  RunTimeTicks?: bigint | number | null;
  TotalBitrate?: bigint | number | null;
  IsVirtualItem?: boolean;
  IsShortcut?: boolean;
  ShortcutPath?: string | null;
  IsPlaceHolder?: boolean;
  VideoType?: string | number | null;
  SupportsLocalMetadata?: boolean | null;
  AdditionalParts?: readonly unknown[] | null;
  AudioFiles?: readonly (string | null)[] | null;
  SubtitleFiles?: readonly (string | null)[] | null;
  LyricFiles?: readonly (string | null)[] | null;
};
type ShortcutItem = Pick<ProbeItem, 'Id' | 'Path' | 'ShortcutPath'>;
type ExternalProbeItem = Pick<ProbeItem, 'Path' | 'Type' | 'IsFileProtocol' | 'SupportsLocalMetadata' | 'VideoType' | 'IsPlaceHolder' | 'AdditionalParts'>;
interface ProbeInput {
  item: ProbeItem;
  context?: {
    accessPath?: string | null;
    externalStreamDirectories?: readonly { identityPath: string; virtualPath: string }[];
  } | null;
  metadataPath?: string | null;
}
interface ProbeCommit {
  Item: NativeItemEntity | null | undefined;
  Parent: NativeItemEntity | null | undefined;
}
type ProbeReportCommit = (report: () => void) => unknown;
interface ProbeRefreshOptions {
  force?: boolean;
  signal?: AbortSignal;
  virtualPath?: string | null;
  replaceAllMetadata?: boolean;
  metadataRefreshMode?: string;
  notify?: boolean;
  onCommitted?: ProbeReportCommit;
  externalDataInvalidated?: boolean;
  enableRemoteContentProbe?: boolean;
  onShortcutRead?(path: string | null | undefined): void;
}
type ProbeMetadataOptions = Pick<MetadataRefreshOptions, 'MetadataRefreshMode' | 'ReplaceAllMetadata' | 'EnableRemoteContentProbe' | 'signal'>;
interface ProbeRefreshResult {
  changed: boolean;
  reason: string;
  UpdateType?: number;
  mediaInfo?: ProbeInfo | null;
  externalStreamFailures?: readonly { path: string; code: unknown }[];
  sourceConsistency?: 'versioned' | 'unversioned';
}
interface ShortcutOptions {
  signal?: AbortSignal;
  virtualPath?: string | null;
  before?: StorageDirectoryEntry;
}
type UpdateReport = Parameters<NonNullable<MetadataUpdateLibrary['reportItemUpdated']>>;
interface ProbeLibrary extends MetadataUpdateLibrary {
  reportItemUpdated?(item: UpdateReport[0], parent?: UpdateReport[1], reason?: UpdateReport[2]): void;
}
type ProbePayload = Pick<ProbeResult, 'raw'>;
type LocalProbe = (...args: Parameters<typeof probeRaw>) => Promise<ProbePayload | undefined>;
type RemoteProbe = (...args: Parameters<typeof probeRemoteRaw>) => Promise<ProbePayload>;

interface ProbeServiceOptions {
  store: MetadataStore;
  vfs: VirtualFileSystem;
  identityMap: Pick<IdentityAccessMap, 'resolve'> & Partial<Pick<IdentityAccessMap, 'resolveExplicitUri'>>;
  openBookArchive?: BookArchiveService['openArchive'];
  bridge?: Pick<ProbeReadBridge, 'lease' | 'leaseBuffer' | 'close'>;
  mediaEncoder: MediaEncoder;
  probeOptions?: ProbeReadOptions;
  localization?: Pick<Localization, 'format'>;
  library?: ProbeLibrary;
  externalData?: ExternalDataManager;
  logger?: MetadataLogger & { warn?(detail: string): unknown };
  probe?: LocalProbe;
  probeRemote?: RemoteProbe;
  loadContext?(id: string): ProbeContext | PromiseLike<ProbeContext>;
  updates?: Pick<MetadataUpdateHost, 'updatePeople' | 'reportItemRemoved'>;
}

const streamTypes = ['Audio', 'Video', 'Subtitle', 'EmbeddedImage', 'Data', 'Lyric'];
const values = (table: string, source: Readonly<Record<string, unknown>>) =>
  Object.fromEntries<unknown>(tableDefinition(table).columns.map(column =>
    [column.name, source[column.name] ?? (column.nullable ? null : column.clrType === 'bool' ? false : 0)]));
export function probeStreamRow(itemId: string, stream: ProbeStream) {
  const type = stream.Type;
  return values('MediaStreamInfos', { ...stream, ItemId: itemId, StreamIndex: stream.Index, StreamType: streamTypes.findIndex(value => value === type), IsAvc: stream.IsAVC });
}
function dataOf(item: Pick<NativeItemRow, 'Type' | 'Data'>): Record<string, unknown> | null | undefined {
  const data = itemRequiresJson(item) && item.Data ? parseLosslessJson(item.Data) : {};
  if (data == null) return data;
  const fields: Record<string, unknown> = Object(data);
  return fields;
}
const persistData = (value: object) => JSON.stringify(value, (_, entry: unknown) => typeof entry === 'bigint' ? JSON.rawJSON(entry.toString()) : entry);
const audioShortcut = (item: Pick<ProbeItem, 'IsShortcut' | 'Type'>) => item.IsShortcut && ['Audio', 'AudioBook'].includes(String(item.Type).split('.').at(-1)!);
const timestampContainers: ReadonlySet<string | undefined> = new Set(['ts', 'm2ts', 'mpeg2ts']);
const unavailableDiscErrors: ReadonlySet<unknown> = new Set(['cancelled', 'version-changed', 'incomplete-listing', 'not-supported']);
const mediaVideoTypes: ReadonlySet<unknown> = new Set(['VideoFile', 'Iso', 'Dvd', 'BluRay', 0, 1, 2, 3]);
const ordinaryVideoTypes: ReadonlySet<unknown> = new Set([undefined, null, 'VideoFile', 0]);
function probeFailureCode(error: unknown) {
  if (error == null) throw new TypeError(`Cannot read properties of ${error} (reading 'code')`);
  return failureProperty(error, 'code');
}
function rawProbeResult(result: ProbePayload | null | undefined) {
  if (result == null) throw new TypeError(`Cannot read properties of ${result} (reading 'raw')`);
  return result.raw;
}

function waitForActiveProbe(task: Promise<ProbeRefreshResult>, signal?: AbortSignal) {
  checkAbort(signal);
  if (!signal) return task.catch(() => {});
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(new StorageError('cancelled', 'Media probing was cancelled.'));
    const settled = () => { signal.removeEventListener('abort', abort); resolve(); };
    signal.addEventListener('abort', abort, { once: true });
    task.then(settled, settled);
  });
}

async function transportTimestamp(vfs: VirtualFileSystem, path: string,
  { signal, version }: { signal?: AbortSignal; version?: string | null } = {}): Promise<TransportTimestamp> {
  let handle: StorageReadHandle | undefined;
  try {
    handle = await vfs.openRead(path, { signal, range: { start: 0n, end: 196n }, ifMatch: version ?? undefined });
    const chunks = []; let size = 0;
    for await (const chunk of handle.stream) { checkAbort(signal); const bytes = Buffer.from(chunk).subarray(0, 197 - size); chunks.push(bytes); size += bytes.length; if (size === 197) break; }
    if (size !== 197) return null;
    const bytes = Buffer.concat(chunks);
    return bytes[0] === 71 || bytes[4] !== 71 || bytes[196] !== 71 ? 'None' : bytes.subarray(0, 4).every(value => value === 0) ? 'Zero' : 'Valid';
  } catch (error) { checkAbort(signal); if (probeFailureCode(error) === 'version-changed') throw error; return null; }
  finally { await handle?.close(); }
}

const maxShortcutFileBytes = 1024 * 1024;
function exceedsShortcutFileLimit(size: ExactInteger) {
  const limit = BigInt(maxShortcutFileBytes);
  if (typeof size !== 'string') return size > limit;
  try { return BigInt(size) > limit; }
  catch { return false; }
}

export class ProbeService {
  #cache = new NativeLruCache<string, { key: string; info: ProbeInfo | null | undefined }>(4096);
  #active = new Map<string, Promise<ProbeRefreshResult>>();
  #reads = new Set<Promise<unknown>>();
  #lifetime = new AbortController();
  declare readonly store: MetadataStore;
  declare readonly vfs: VirtualFileSystem;
  declare readonly identityMap: ProbeServiceOptions['identityMap'];
  readonly openBookArchive: ProbeServiceOptions['openBookArchive'];
  declare readonly bridge: NonNullable<ProbeServiceOptions['bridge']>;
  declare readonly ownsBridge: boolean;
  declare readonly mediaEncoder: MediaEncoder;
  declare readonly inputProbeOptions: ProbeReadOptions;
  declare readonly localization: ProbeServiceOptions['localization'];
  declare readonly library: ProbeServiceOptions['library'];
  declare readonly logger: NonNullable<ProbeServiceOptions['logger']>;
  declare readonly probe: LocalProbe;
  declare readonly probeRemote: RemoteProbe;
  declare loadContext: ProbeServiceOptions['loadContext'];
  declare readonly ownedMetadataImages: MetadataImages | null;
  declare updates: NonNullable<ProbeServiceOptions['updates']>;
  declare readonly externalData: ExternalDataManager;
  declare downloadSubtitles?: ProbeSubtitleDownload;
  declare chapterImages?: { refresh(item: NativeItemEntity, options: { libraryOptions: ProbeSettings; signal?: AbortSignal }): unknown };

  constructor({ store, vfs, identityMap, openBookArchive, bridge, mediaEncoder, probeOptions = {}, localization, library, externalData, logger = { error() {} },
    probe = probeRaw, probeRemote = probeRemoteRaw, loadContext, updates }: ProbeServiceOptions) {
    if (!store || !vfs || !identityMap) throw new TypeError('Probe service requires native persistence, VFS and identity mappings.');
    if (!mediaEncoder) throw new TypeError('Probing requires its startup media encoder.');
    this.store = store;
    this.vfs = vfs;
    this.identityMap = identityMap;
    this.openBookArchive = openBookArchive;
    this.bridge = bridge ?? new ProbeReadBridge(vfs);
    this.ownsBridge = !bridge;
    this.mediaEncoder = mediaEncoder;
    this.inputProbeOptions = probeOptions;
    this.localization = localization;
    this.library = library;
    this.logger = logger;
    this.probe = probe;
    this.probeRemote = probeRemote;
    this.loadContext = loadContext;
    this.ownedMetadataImages = updates ? null : new MetadataImages({ logger });
    this.updates = updates ?? new MetadataUpdateHost({ store, images: this.ownedMetadataImages!, library, logger });
    this.externalData = externalData ?? new ExternalDataManager({ store, vfs, identityMap, logger });
  }
  get probeOptions() { return { ...this.inputProbeOptions, executable: this.mediaEncoder.probePath, environment: this.mediaEncoder.environment, threads: this.mediaEncoder.probeThreads }; }

  supportsMetadata(item: Pick<ProbeItem, 'Type'>) { return supportsProbeMetadata(item); }

  async #probeShortcut(target: string, options: ProbeReadOptions) {
    const access = /^https?:/iu.test(target) ? this.identityMap.resolveExplicitUri?.(target) : undefined;
    if (!access) return this.probeRemote(target, options);
    // Keep adapter authorization, redirect checks and byte reads on the same
    // mapped source as playback. A mapped failure must not retry the raw URL.
    const result = await this.probe(this.bridge, access, options);
    if (!result) throw new StorageError('io', 'The mapped shortcut returned no probe result.');
    return result;
  }

  async readMediaInfo(loaded: ProbeInput) {
    this.#lifetime.signal.throwIfAborted();
    const work = (async () => {
      const item = loaded.item;
      const options = { ...this.probeOptions, extractChapters: false, signal: this.#lifetime.signal };
      // Episode.BeforeMetadataRefresh reads its current static media source;
      // FetchShortcutInfo runs later in the ordinary probe provider.
      if (probeIsVideo(item) && item.IsShortcut && /^(?:https?|rtsp|rtp):/iu.test(item.ShortcutPath ?? '')) {
        const result = await this.#probeShortcut(item.ShortcutPath!, options);
        return normalizeProbe(result.raw, { path: item.ShortcutPath, isAudio: false });
      }
      const virtualPath = loaded.context?.accessPath ?? this.identityMap.resolve({ itemId: item.Id, identityPath: item.Path,
        style: /^[A-Za-z]:[\\/]|^\\\\/u.test(item.Path!) ? 'windows' : 'posix' });
      const result = await this.probe(this.bridge, virtualPath, options);
      return normalizeProbe(rawProbeResult(result), { path: item.Path, isAudio: false });
    })();
    this.#reads.add(work);
    try { return await work; } finally { this.#reads.delete(work); }
  }

  async hasChanged(loaded: ProbeInput, { signal }: { signal?: AbortSignal } = {}) {
    checkAbort(signal);
    const item = loaded.item;
    if (!this.supportsMetadata(item)) return false;
    const file = probeFileProtocol(item), video = probeIsVideo(item);
    let virtualPath;
    if (file && item.Path) {
      virtualPath = loaded.context?.accessPath ?? this.identityMap.resolve({ itemId: item.Id, identityPath: item.Path, style: /^[A-Za-z]:[\\/]|^\\\\/u.test(item.Path) ? 'windows' : 'posix' });
      if (!video || ['VideoFile', 'Iso', 0, 1, undefined, null].includes(item.VideoType)) {
        try { if (probeFileChanged(item, (await this.vfs.stat(virtualPath, { signal })).modified)) return true; }
        catch (error) { if (probeFailureCode(error) !== 'not-found') throw error; }
      }
    }
    if (missingProbeInfo(item)) return true;
    if (probeItemType(item) === 'Book') return false;
    if (!file || item.SupportsLocalMetadata === false || video && item.IsPlaceHolder) return false;
    let candidates: Awaited<ReturnType<typeof externalCandidates>>;
    try { candidates = await this.#externalCandidates(item, loaded, virtualPath, signal); }
    catch (error) { if (probeFailureCode(error) !== 'not-found') throw error; candidates = []; }
    return video ? probeExternalFilesChanged(item.SubtitleFiles, candidates.filter(entry => entry.type === 'Subtitle').map(entry => entry.identityPath))
      || probeExternalFilesChanged(item.AudioFiles, candidates.filter(entry => entry.type === 'Audio').map(entry => entry.identityPath))
      : probeExternalFilesChanged(item.LyricFiles, candidates.map(entry => entry.identityPath));
  }

  async refreshMetadata(loaded: ProbeInput, options: ProbeMetadataOptions = {},
    { onCommitted, externalDataInvalidated = false }: Pick<ProbeRefreshOptions, 'onCommitted' | 'externalDataInvalidated'> = {}) {
    checkAbort(options.signal);
    const reason = probeFetchDecision(loaded.item, options);
    if (reason) return { changed: false, reason, UpdateType: 1 };
    if (probeItemType(loaded.item) === 'Book') {
      const { Id, Path } = loaded.item;
      if (!this.openBookArchive || !Path || !probeFileProtocol(loaded.item)) return { changed: false, reason: 'not-probeable', UpdateType: ItemUpdateType.None };
      const resolveAccess = () => loaded.context?.accessPath ?? this.identityMap.resolve({ itemId: Id, identityPath: Path, style: identityPathStyle(Path) });
      const signal = options.signal ? AbortSignal.any([options.signal, this.#lifetime.signal]) : this.#lifetime.signal;
      const ticks = await bookRuntimeTicks(path.win32.extname(Path).slice(1).toLowerCase(), { Id, Path }, resolveAccess, this.vfs, this.openBookArchive, signal);
      if (ticks === undefined) return { changed: false, reason: 'unsupported-format', UpdateType: ItemUpdateType.None };
      // The enclosing metadata refresh saves this item together with the other providers' results.
      loaded.item.RunTimeTicks = ticks;
      return { changed: false, reason: 'book-runtime', UpdateType: ItemUpdateType.MetadataImport };
    }
    if (audioShortcut(loaded.item) && !options.EnableRemoteContentProbe) {
      await this.#readShortcut(loaded.item, { signal: options.signal, virtualPath: loaded.context?.accessPath });
      // FetchShortcutInfo mutates the live item; the owning MetadataService
      // performs its ordinary final save. No technical data is replaced.
      return { changed: false, reason: 'shortcut-read', UpdateType: ItemUpdateType.MetadataImport };
    }
    const result = await this.refresh(loaded.item.Id, { force: true, signal: options.signal, virtualPath: loaded.context?.accessPath, notify: false,
      onCommitted, externalDataInvalidated, replaceAllMetadata: options.ReplaceAllMetadata ?? false, metadataRefreshMode: options.MetadataRefreshMode ?? 'FullRefresh',
      enableRemoteContentProbe: options.EnableRemoteContentProbe ?? false,
      onShortcutRead: target => { loaded.item.ShortcutPath = target; } });
    return { ...result, UpdateType: result.UpdateType ?? (result.changed ? 2 : 1) };
  }

  async #readShortcut(item: ShortcutItem, { signal, virtualPath, before }: ShortcutOptions = {}) {
    this.#lifetime.signal.throwIfAborted();
    signal = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
    const work = (async () => {
      checkAbort(signal);
      virtualPath ??= this.identityMap.resolve({ itemId: item.Id, identityPath: item.Path,
        style: /^[A-Za-z]:[\\/]|^\\\\/u.test(item.Path!) ? 'windows' : 'posix' });
      before ??= await this.vfs.stat(virtualPath, { signal });
      if (before.kind !== 'file') throw new StorageError('is-directory', 'Shortcut source must be a file.');
      if (before.size != null && exceedsShortcutFileLimit(before.size)) {
        throw new StorageError('too-large', 'Shortcut file exceeds maximum size.');
      }
      const version = this.vfs.capabilities(virtualPath).reliableVersion === true ? before.version : undefined;
      const handle = await this.vfs.openRead(virtualPath, { signal, ifMatch: version ?? undefined });
      let text;
      try {
        const chunks = [];
        let total = 0;
        for await (const chunk of handle.stream) {
          checkAbort(signal);
          const bytes = Buffer.from(chunk);
          total += bytes.length;
          if (total > maxShortcutFileBytes) throw new StorageError('too-large', 'Shortcut file exceeds maximum size.');
          chunks.push(bytes);
        }
        text = decodeNativeText(Buffer.concat(chunks));
      } finally { await handle.close(); }
      if (version != null && (await this.vfs.stat(virtualPath, { signal })).version !== version) {
        throw new StorageError('version-changed', 'The shortcut changed during its read.');
      }
      checkAbort(signal);
      const target = text.split(/\r\n|\r|\n/u).map(line => clrTrim(line.replaceAll('\t', '')))
        .find(line => line && !line.startsWith('#'));
      if (target) {
        let valid = false;
        try { valid = !target.includes('\0') && ['http:', 'https:', 'rtsp:', 'rtp:'].includes(new URL(target).protocol); }
        catch { /* Invalid first entries do not select a later line. */ }
        if (valid) item.ShortcutPath = target;
        else this.logger.warn?.('Ignoring an invalid or non-remote shortcut target.');
      }
      return item.ShortcutPath;
    })();
    this.#reads.add(work);
    try { return await work; } finally { this.#reads.delete(work); }
  }

  async #externalCandidates(item: ExternalProbeItem, loaded: ProbeInput | null, virtualPath: string | undefined, signal?: AbortSignal) {
    if (!probeFileProtocol(item) || item.SupportsLocalMetadata === false) return [];
    const video = probeIsVideo(item), mapping = this.externalData.identityMap ?? this.identityMap;
    // Lyric sidecars are metadata I/O. Their explicit metadata mount can be
    // independent of the audio body, whose actual probe still uses identityMap.
    if (!video) virtualPath = mapping.resolve({ identityPath: item.Path,
      style: /^[A-Za-z]:[\\/]|^\\\\/u.test(item.Path!) ? 'windows' : 'posix' });
    const additionalDirectories = [...loaded?.context?.externalStreamDirectories ?? []];
    if (loaded?.metadataPath) {
      const identityPath = internalImagePath(loaded.item, loaded.metadataPath);
      try {
        const accessPath = mapping.resolve({ identityPath, style: /^[A-Za-z]:[\\/]|^\\\\/u.test(identityPath) ? 'windows' : 'posix' });
        if ((await this.vfs.stat(accessPath, { signal })).kind === 'directory') additionalDirectories.push({ identityPath, virtualPath: accessPath });
      } catch (error) { if (probeFailureCode(error) !== 'not-found') throw error; }
    }
    const directoryVideo = video && ['Dvd', 'BluRay', 2, 3].includes(item.VideoType!);
    return externalCandidates(this.vfs, virtualPath!, item.Path!, { signal, additionalDirectories,
      sourceIsDirectory: directoryVideo && !item.IsPlaceHolder && !item.AdditionalParts?.length,
      useFullFileName: directoryVideo, types: video ? ['Subtitle', 'Audio'] : ['Lyric'] });
  }

  async refresh(itemId: string, options: ProbeRefreshOptions = {}): Promise<ProbeRefreshResult> {
    this.#lifetime.signal.throwIfAborted();
    options = { ...options, signal: options.signal ? AbortSignal.any([options.signal, this.#lifetime.signal]) : this.#lifetime.signal };
    itemId = nativeGuid(itemId);
    // A cancelled caller never cancels another caller's successful refresh.
    const pending = this.#active.get(itemId);
    if (pending) {
      await waitForActiveProbe(pending, options.signal);
      checkAbort(options.signal);
      return this.refresh(itemId, options);
    }
    const active = this.#refresh(itemId, options);
    this.#active.set(itemId, active);
    try { return await active; }
    finally { if (this.#active.get(itemId) === active) this.#active.delete(itemId); }
  }

  async #refresh(itemId: string, { force = false, signal, virtualPath, replaceAllMetadata = false, metadataRefreshMode = 'Default', notify = true, onCommitted,
    externalDataInvalidated = false, enableRemoteContentProbe = false, onShortcutRead }: ProbeRefreshOptions): Promise<ProbeRefreshResult> {
    checkAbort(signal);
    const candidatesById = await this.store.run(database => loadPostgresRowsByIds(database, [itemId], { signal }), { signal });
    const item = candidatesById.find(candidate => candidate.Id === itemId) ?? candidatesById[0];
    if (!item) throw new StorageError('not-found', 'The media item does not exist.');
    itemId = item.Id;
    const data = dataOf(item);
    const loaded = this.loadContext ? await this.loadContext(itemId) : null;
    let operationFailed = false, operationError;
    try {
    const libraryOptions = loaded?.libraryOptions ?? defaultLibraryOptions();
    if (item.IsFolder || item.IsVirtualItem || data!.IsPlaceHolder || !['Video', 'Audio'].includes(item.MediaType!)) return { changed: false, reason: 'not-probeable' };
    if (loaded && item.MediaType === 'Video' && !probeCompleteMedia(loaded.item)) return { changed: false, reason: 'incomplete-media' };
    const shortcut = Boolean(failureProperty(loaded?.item ?? { ...data, ...item }, 'IsShortcut'));
    const videoType = data!.VideoType;
    const dvd = videoType === 'Dvd' || videoType === 2;
    const bluray = videoType === 'BluRay' || videoType === 3;
    const directoryDisc = dvd || bluray;
    if (videoType && !mediaVideoTypes.has(videoType)) throw new StorageError('not-supported', 'Unsupported video source kind.');
    const identityPath = loaded?.item.Path ?? item.Path;
    virtualPath ??= loaded?.context.accessPath ?? this.identityMap.resolve({ itemId, identityPath, style: /^[A-Za-z]:[\\/]|^\\\\/u.test(identityPath!) ? 'windows' : 'posix' });
    const before = await this.vfs.stat(virtualPath, { signal });
    if (before.kind !== (directoryDisc ? 'directory' : 'file')) throw new StorageError(directoryDisc ? 'not-directory' : 'is-directory', 'Probe source has the wrong media kind.');
    let shortcutPath: string | null | undefined;
    if (shortcut) {
      shortcutPath = await this.#readShortcut(loaded?.item ?? { ...data, ...item }, { signal, virtualPath, before });
      onShortcutRead?.(shortcutPath);
      if (!enableRemoteContentProbe && item.MediaType === 'Audio') {
        const committed = await this.store.transaction(async database => {
          const current = (await database.rows('BaseItems', { where: { Id: itemId } }))[0];
          if (!current || current.Data !== item.Data || current.Path !== item.Path || current.DateModified !== item.DateModified) {
            throw new StorageError('version-changed', 'The media item changed during shortcut reading.');
          }
          if (loaded) await persistMetadataInDatabase(database, loaded, { Item: loaded.item }, { signal });
          else await database.update('BaseItems', { Id: itemId }, { Data: persistData({ ...data, ShortcutPath: shortcutPath ?? null }) });
          checkAbort(signal);
          return { Item: mapRecord((await database.rows('BaseItems', { where: { Id: itemId } }))[0]), Parent: loaded?.parent ?? null };
        });
        this.#reportCommit(committed, notify, onCommitted);
        return { changed: true, reason: 'shortcut-read' };
      }
    }
    const videoSourceModified = probeIsVideo(item) && probeFileChanged(item, before.modified);
    if (videoSourceModified && !externalDataInvalidated) {
      // BeforeSave prunes extracted files and all four data sets before probing.
      await this.externalData.invalidateChangedVideo(loaded?.item ?? { ...data, ...item, Type: item.Type.split('.').at(-1)! }, before.modified, { loaded, expectedSnapshot: item });
      checkAbort(signal);
    }
    // A directory version does not bind the selected media or playlist contents.
    const reliable = !directoryDisc && this.vfs.capabilities(virtualPath).reliableVersion === true && before.version != null;
    const candidates = await this.#externalCandidates(loaded?.item ?? { ...data, ...item, Path: identityPath }, loaded, virtualPath, signal);
    const candidatesReliable = candidates.every(candidate => candidate.version != null && this.vfs.capabilities(candidate.virtualPath).reliableVersion === true);
    let cacheKey = !shortcut && reliable && candidatesReliable ? `${virtualPath}\0${before.version}\0${item.Path}\0${item.MediaType}\0${persistData(candidates)}\0${persistData(libraryOptions)}\0${replaceAllMetadata}\0${metadataRefreshMode}` : null;
    const cached = this.#cache.get(itemId);
    if (!force && cacheKey && cached?.key === cacheKey) return { changed: false, reason: 'unchanged-version', mediaInfo: structuredClone(cached.info), sourceConsistency: 'versioned' };
    const missing = item.RunTimeTicks == null && item.TotalBitrate == null;
    if (!shortcut && !force && !cached && !missing && item.MediaType !== 'Video'
      && (item.DateModified == null || !probeFileChanged(item, before.modified))) {
      return { changed: false, reason: 'native-fields-present' };
    }
    const probeOptions = { ...this.probeOptions, extractChapters: item.MediaType === 'Video' || item.Type.endsWith('.AudioBook'), signal };
    let info: ProbeInfo | null | undefined;
    let dvdFiles: Awaited<ReturnType<typeof getDvdMediaFiles>> | undefined;
    let blurayPlan: Awaited<ReturnType<typeof readBlurayDiscInfo>> | undefined;
    if (bluray) {
      try { blurayPlan = await readBlurayDiscInfo(this.vfs, virtualPath, { signal }); }
      catch (error) {
        checkAbort(signal);
        if (unavailableDiscErrors.has(probeFailureCode(error))) throw error;
        this.logger.error(error, 'Error getting Blu-ray disc information.');
        return { changed: false, reason: 'bluray-info-unavailable', UpdateType: ItemUpdateType.MetadataImport };
      }
      // A scanned disc without a valid playlist is not Fetch(null), which would
      // clear attachments and refresh external streams as a shortcut does.
      if (!blurayPlan) throw new StorageError('invalid-response', 'The Blu-ray disc contains no valid playlist.');
      const firstFile = blurayPlan.files[0];
      let reference;
      if (blurayPlan.referenceFile.virtualPath !== firstFile.virtualPath) {
        try { reference = await this.probe(this.bridge, blurayPlan.referenceFile.virtualPath, { ...probeOptions, extractChapters: false }); }
        catch (error) {
          // BDROM.Scan rethrows elementary stream read failures to GetBDInfo,
          // which logs and returns without running Fetch. Keep source failures
          // distinct from the later, ordinary first-file ffprobe failure.
          checkAbort(signal);
          if (unavailableDiscErrors.has(probeFailureCode(error))) throw error;
          await verifyBlurayDiscInfo(this.vfs, blurayPlan, { signal });
          this.logger.error(error, 'Error reading Blu-ray reference media information.');
          return { changed: false, reason: 'bluray-reference-unavailable', UpdateType: ItemUpdateType.MetadataImport };
        }
      }
      checkAbort(signal);
      // GetBDInfo finishes before the ordinary first-file probe. When both use
      // the same source, its single ordinary probe retains the failure boundary.
      const result = await this.probe(this.bridge, firstFile.virtualPath, probeOptions);
      reference ??= result;
      const api = /^[A-Za-z]:[\\/]|^\\\\/u.test(identityPath!) ? path.win32 : path.posix;
      const firstInfo: NormalizedProbe = normalizeProbe(rawProbeResult(result),
        { path: api.join(identityPath!, firstFile.virtualPath.slice(virtualPath.length + 1)), isAudio: false });
      if (timestampContainers.has(firstInfo.Container?.toLowerCase())) {
        firstInfo.Timestamp = await transportTimestamp(this.vfs, firstFile.virtualPath, { signal, version: firstFile.version ?? undefined });
      }
      checkAbort(signal);
      info = mergeBlurayProbe(blurayPlan, firstInfo, rawProbeResult(reference));
    } else if (dvd) {
      dvdFiles = await getDvdMediaFiles(this.vfs, virtualPath, { signal });
      const api = /^[A-Za-z]:[\\/]|^\\\\/u.test(identityPath!) ? path.win32 : path.posix;
      for (const file of dvdFiles) {
        checkAbort(signal);
        const result = await this.probe(this.bridge, file.virtualPath, probeOptions);
        const fileIdentity = api.join(identityPath!, file.virtualPath.slice(virtualPath.length + 1));
        const current = normalizeProbe(rawProbeResult(result), { path: fileIdentity, isAudio: false });
        if (!info) {
          info = current;
          if (timestampContainers.has(info.Container?.toLowerCase())) {
            info.Timestamp = await transportTimestamp(this.vfs, file.virtualPath, { signal, version: file.reliable ? file.version : undefined });
          }
        } else info.RunTimeTicks = info.RunTimeTicks == null || current.RunTimeTicks == null ? null : info.RunTimeTicks + current.RunTimeTicks;
      }
    } else {
      const result = shortcut && (!enableRemoteContentProbe || !shortcutPath) ? null
        : shortcut ? await this.#probeShortcut(shortcutPath!, probeOptions) : await this.probe(this.bridge, virtualPath, probeOptions);
      info = result ? normalizeProbe(result.raw, { path: identityPath, isAudio: item.MediaType === 'Audio' }) : null;
    }
    if (!shortcut && item.MediaType === 'Video' && ordinaryVideoTypes.has(videoType)
      && timestampContainers.has(info!.Container?.toLowerCase())) {
        info!.Timestamp = await transportTimestamp(this.vfs, virtualPath, { signal, version: reliable ? before.version : undefined });
    }
    const externalOptions = { probe: this.probe, bridge: this.bridge, probeOptions: this.probeOptions, signal };
    const external = item.MediaType === 'Video' ? await discoverExternalStreams(candidates, externalOptions) : null;
    if (external && loaded && this.downloadSubtitles && libraryOptions.SubtitleDownloadLanguages?.length
      && (metadataRefreshMode === 'Default' || metadataRefreshMode === 'FullRefresh')
      && ordinaryVideoTypes.has(videoType) && ordinaryVideoTypes.has(loaded.item.VideoType)
      && probeFileProtocol(loaded.item) && loaded.item.SupportsLocalMetadata !== false) {
      // FFProbeVideoInfo evaluates the edition before applying AllowEmbeddedSubtitles.
      // A shortcut without a fresh probe retains its previously stored streams.
      const internal = info?.MediaStreams ?? (await this.store.run(db => db.rows('MediaStreamInfos', { where: { ItemId: itemId } }), { signal }))
        .filter(row => !row.IsExternal).sort((a, b) => a.StreamIndex - b.StreamIndex)
        .map(row => ({ ...row, Type: streamTypes[row.StreamType] }));
      const sourcePath = virtualPath;
      const checkVersion = async () => {
        checkAbort(signal);
        const [current] = await this.store.run(db => db.rows('BaseItems', {
          columns: ['Path', 'Data', 'DateModified'], where: { Id: itemId }, limit: 1,
        }), { signal });
        if (!current || current.Path !== item.Path || current.Data !== item.Data || current.DateModified !== item.DateModified) {
          throw new StorageError('version-changed', 'Media item changed during subtitle download.');
        }
        if (reliable && (await this.vfs.stat(sourcePath, { signal })).version !== before.version) {
          throw new StorageError('version-changed', 'Media changed during subtitle download.');
        }
      };
      const downloaded = await this.downloadSubtitles({ ...loaded.item, VideoType: 'VideoFile' }, libraryOptions,
        [...external.Audio, ...internal, ...external.Subtitle], signal, checkVersion);
      if (downloaded) {
        // The metadata directory can have been created by the first download.
        // Resolve it again, including its VFS mapping, without running a second video probe.
        const subtitles = (await this.#externalCandidates(loaded.item, loaded, virtualPath, signal))
          .filter(candidate => candidate.type === 'Subtitle');
        const refreshed = await discoverExternalStreams(subtitles, externalOptions);
        external.Subtitle = refreshed.Subtitle;
        const previous = new Set(candidates.filter(candidate => candidate.type === 'Subtitle').map(candidate => candidate.identityPath));
        external.failures = [...external.failures.filter(failure => !previous.has(failure.path)), ...refreshed.failures];
        for (const candidate of subtitles) {
          if (candidate.version != null && this.vfs.capabilities(candidate.virtualPath).reliableVersion === true
            && (await this.vfs.stat(candidate.virtualPath, { signal })).version !== candidate.version) {
            throw new StorageError('version-changed', 'A subtitle changed during probing.');
          }
        }
        cacheKey = null;
      }
    }
    if (candidatesReliable) for (const candidate of candidates) if ((await this.vfs.stat(candidate.virtualPath, { signal })).version !== candidate.version) throw new StorageError('version-changed', 'An external stream changed during probing.');
    if (dvdFiles) await verifyDvdMediaFiles(this.vfs, virtualPath, dvdFiles, { signal });
    if (blurayPlan) await verifyBlurayDiscInfo(this.vfs, blurayPlan, { signal });
    const after = await this.vfs.stat(virtualPath, { signal });
    if (reliable && after.version !== before.version) throw new StorageError('version-changed', 'Media changed during probing.');
    checkAbort(signal);
    // FFProbeVideoInfo.Fetch(null) still refreshes local streams and chapters,
    // but does not import embedded metadata or replace scalar media information.
    const metadata: MetadataSaveResult<NativeItemEntity> | null = loaded
      && (info ? applyProbeMetadata(loaded, info, { replaceAllMetadata }) : { Item: cloneNativeItemEntity(loaded.item) });
    // Both native probers call synchronous UpdatePeople (CancellationToken.None)
    // before persisting streams. A later technical save failure retains credits
    // and any completed Person creation/saver writes.
    if (metadata?.People != null) await this.updates.updatePeople(loaded!, metadata.People);
    const newVersions = loaded ? await loaded.videoVersionDiscovery?.prepare({ ...loaded, item: metadata!.Item },
      { baseline: loaded, reportRemoved: (item, parent) => this.updates.reportItemRemoved(item, parent) }) ?? [] : [];
    const committed = await this.store.transaction(async database => {
      const current = (await database.rows('BaseItems', { where: { Id: itemId } }))[0];
      if (!current || current.Path !== item.Path || current.Data !== item.Data || current.DateModified !== item.DateModified) throw new StorageError('version-changed', 'The media item changed during probing.');
      if (loaded) {
        await insertVideoVersions(database, loaded, newVersions, { signal });
        await persistMetadataInDatabase(database, loaded, metadata!, { signal });
      }
      const existingRows = info ? null : await database.rows('MediaStreamInfos', { where: { ItemId: itemId } });
      const existingInternal = existingRows ? existingRows.filter(row => !row.IsExternal).sort((a, b) => a.StreamIndex - b.StreamIndex) : null;
      const firstInternalIndex = existingInternal?.[0]?.StreamIndex;
      const previousExternalCount = existingRows
        ? existingRows.filter(row => row.IsExternal && (firstInternalIndex === undefined || row.StreamIndex < firstInternalIndex)).length
        : 0;
      const internalStreams = info ? info.MediaStreams : existingInternal!
        .map(row => ({ ...row, Index: Math.max(0, row.StreamIndex - previousExternalCount), Type: streamTypes[row.StreamType], IsAVC: row.IsAvc }));
      const externalStreams = external ? [...external.Subtitle, ...external.Audio] : [];
      const hasMonotonicInternalIndexes = internalStreams.every((stream, position) =>
        typeof stream.Index === 'number' && Number.isInteger(stream.Index) && stream.Index >= 0
        && (position === 0 || stream.Index > (internalStreams[position - 1].Index as number)));
      const streams: ProbeStream[] = external
        ? [
            ...externalStreams.map((stream, Index) => ({ ...stream, Index })),
            ...internalStreams.map((stream, position) => ({
              ...stream,
              Index: externalStreams.length + (hasMonotonicInternalIndexes ? (stream.Index as number) : position),
            })),
          ]
        : [...internalStreams];
      if (!external && candidates.length) streams.push({ Type: 'Lyric', Path: candidates[0].identityPath, Language: candidates[0].parsed.Language,
        Index: streams.length ? Math.max(...streams.map(stream => stream.Index)) + 1 : 0 });
      const allowance = libraryOptions.AllowEmbeddedSubtitles;
      const isText = (stream: ProbeStream) => /microdvd/iu.test(stream.Codec ?? '') || !(/pgs|dvdsub|vobsub|dvbsub/iu.test(stream.Codec ?? '') || /^(?:sup|sub)$/iu.test(stream.Codec ?? ''));
      const filtered = streams.filter(stream => stream.Type !== 'Subtitle' || stream.IsExternal ||
        allowance !== 'AllowNone' && !(allowance === 'AllowImage' && isText(stream)) && !(allowance === 'AllowText' && !isText(stream)));
      const reversePath = loaded?.capturePathScope().reversePath;
      const rows = filtered.map(stream => probeStreamRow(itemId, reversePath && stream.Path != null
        ? { ...stream, Path: reversePath(stream.Path) } : stream));
      await database.deleteWhere('MediaStreamInfos', { ItemId: itemId });
      await database.insertBatch('MediaStreamInfos', rows);
      await database.deleteWhere('AttachmentStreamInfos', { ItemId: itemId });
      const attachmentRows = (info?.MediaAttachments ?? []).map(attachment => values('AttachmentStreamInfos', {
        ...attachment, ItemId: itemId, Filename: attachment.FileName,
      }));
      await database.insertBatch('AttachmentStreamInfos', attachmentRows);
      const chapters = item.MediaType === 'Video' ? normalizeProbeChapters(info?.Chapters ?? [], { runtime: info ? info.RunTimeTicks : item.RunTimeTicks, dummyChapterDuration: loaded?.globalOptions?.DummyChapterDuration,
        hasVideo: rows.some(row => row.StreamType === 1), localization: this.localization, mode: metadataRefreshMode }) : item.Type.endsWith('.AudioBook') && info?.Chapters?.length ? info.Chapters : null;
      if (chapters) {
        const oldChapters = await database.rows('Chapters', { where: { ItemId: itemId } });
        await database.deleteWhere('Chapters', { ItemId: itemId });
        const chapterRows = chapters.map((chapter, index) => {
          const old = oldChapters.find(row => row.StartPositionTicks === chapter.StartPositionTicks);
          return values('Chapters', { ...old, ...chapter, ItemId: itemId, ChapterIndex: index });
        });
        await database.insertBatch('Chapters', chapterRows);
      }
      const video = rows.find(row => row.StreamType === 1);
      const refreshed = (await database.rows('BaseItems', { where: { Id: itemId } }))[0];
      const nextData = { ...dataOf(refreshed) };
      if (info) nextData.Container = info.Container;
      if (shortcut) nextData.ShortcutPath = shortcutPath;
      if (item.MediaType === 'Video') Object.assign(nextData, { DefaultVideoStreamIndex: video?.StreamIndex ?? null, HasSubtitles: rows.some(row => row.StreamType === 2),
        SubtitleFiles: [...new Set(external!.Subtitle.map(stream => stream.Path))], AudioFiles: [...new Set(external!.Audio.map(stream => stream.Path))],
        ...(info ? { Timestamp: info.Timestamp } : {}) });
      else Object.assign(nextData, { LyricFiles: [...new Set(candidates.map(candidate => candidate.identityPath))], HasLyrics: rows.some(row => row.StreamType === 5) });
      const changes: Record<string, unknown> = {
        Data: itemRequiresJson(item) ? persistData(nextData) : null, Size: directoryDisc ? info!.Size : before.size ?? item.Size,
      };
      if (info) Object.assign(changes, { RunTimeTicks: info.RunTimeTicks, TotalBitrate: info.Bitrate });
      if (item.MediaType === 'Video') Object.assign(changes, { Width: video?.Width ?? 0, Height: video?.Height ?? 0 });
      if (before.modified != null) changes.DateModified = nativeDate(normalizeProbeFileDate(before.modified));
      await database.update('BaseItems', { Id: itemId }, changes);
      checkAbort(signal);
      const updated = (await database.rows('BaseItems', { where: { Id: itemId } }))[0];
      const parent = nonemptyId(updated?.ParentId)
        ? (await loadPostgresRowsByIds(database, [updated.ParentId], { signal }))[0]
        : null;
      return { Item: updated && mapRecord(updated), Parent: parent && mapRecord(parent) };
    });
    invalidateVideoParent(loaded?.parent);
    if (this.chapterImages && committed.Item && info && item.MediaType === 'Video' && loaded?.libraryOptions?.EnableChapterImageExtraction) {
      try { await this.chapterImages.refresh(committed.Item, { libraryOptions: loaded.libraryOptions, signal }); }
      catch (error) {
        if (signal?.aborted) throw error;
        loaded.logger?.error?.(error, 'Error extracting chapter images');
      }
    }
    this.#reportCommit(committed, notify, onCommitted);
    if (cacheKey) this.#cache.set(itemId, { key: cacheKey, info: structuredClone(info) });
    else this.#cache.delete(itemId);
    return { changed: true, reason: force ? 'forced' : missing ? 'missing-media-info' : 'source-changed', mediaInfo: info, externalStreamFailures: external?.failures ?? [], sourceConsistency: !shortcut && reliable ? 'versioned' : 'unversioned' };
    } catch (error) {
      operationFailed = true; operationError = error; throw error;
    } finally {
      const cleanupErrors = [];
      // Releasing the context schedules unreachable Folder resources on the
      // relation owner. Settle those callbacks before collecting their links;
      // ordinary cache roots remain reachable and keep their live relations.
      for (const release of [() => loaded?.dispose(), () => loaded?.linkedChildren?.resourceGraph?.flush(),
        () => loaded?.linkedChildren?.flushReleases()]) {
        try { await release(); } catch (error) { cleanupErrors.push(error); }
      }
      if (cleanupErrors.length) {
        const failures = operationFailed ? [operationError, ...cleanupErrors] : cleanupErrors;
        if (failures.length === 1) throw failures[0];
        const primary = failures[0];
        const message = failureProperty(primary, 'message');
        throw new AggregateError(failures, message === undefined ? undefined : `${message}`, { cause: primary });
      }
    }
  }

  #reportCommit({ Item, Parent }: ProbeCommit, notify: boolean, onCommitted?: ProbeReportCommit) {
    if (!Item) return;
    let pending = true;
    const reportCommitted = () => {
      if (!pending) return;
      pending = false;
      this.library?.reportItemUpdated!(Item, Parent, ItemUpdateType.MetadataImport);
    };
    if (notify) reportCommitted();
    else onCommitted?.(reportCommitted);
  }

  async close() {
    this.#lifetime.abort();
    await Promise.allSettled([...this.#active.values(), ...this.#reads]);
    if (this.ownsBridge) await this.bridge.close();
    await this.ownedMetadataImages?.close();
    this.#cache.clear();
  }
}
