import { MIMEType } from 'node:util';
import { quoteIdentifier as q, tableDefinition } from '../database/model.js';
import { decodeValue } from '../database/values.js';
import { nativeTextBytes } from '../database/native-text.js';
import { nativeGuid } from '../users/native.js';
import { decodeNativeText, decodeNativeTextEncoding } from '../core/native-text.js';
import { failureProperty } from '../core/operation-failure.js';
import { identityPathStyle } from '../storage/uri.js';
import { nativeFileName, sameNativePath } from '../library/native-path.js';
import { libraryError, nonemptyId } from '../library/records.js';
import { StorageFileSystem } from '../storage/files.js';
import { maximumLyricBytes, parseLyrics } from './parser.js';
import { saveLyricBytes, deleteLyricFiles, queueLyricRefresh } from './mutations.js';
import { lyricFailure } from './failure.js';
import { searchRemoteLyrics, readRemoteLyrics, downloadRemoteLyrics } from './providers.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { LyricExtension } from './contract.js';
import type { LyricItem, LyricLibrary, LyricMutationService, LyricRefreshService, LyricSignalOptions, LyricWriteOptions, LyricDownloadOptions } from './mutations.js';
import type { LyricSearchOptions } from './providers.js';

type Awaitable<Result> = Result | PromiseLike<Result>;
type LyricUser = UserSnapshot | null | undefined;
type LyricProof = { user?: LyricUser };
type LyricStore = Pick<PostgresStore<PostgresDatabase>, 'run'>;
type LyricIdentityMap = Pick<IdentityAccessMap, 'resolve'>;
type StorageGeneration = <Result>(operation: () => Result) => Result | PromiseLike<Awaited<Result>>;
interface LyricPathRow { Path: unknown; StreamIndex: number }
interface LyricAudioLibrary extends LyricLibrary {
  options: LyricLibrary['options'] & { expandPath?(path: string | null): string | null | undefined };
  withItemRecord<Result>(itemId: string, options: { user?: LyricUser },
    operation: (item: LyricItem) => Awaitable<Result>): Awaitable<Result>;
}
interface LyricServiceOptions extends Omit<LyricMutationService, 'library' | 'vfs'>, LyricRefreshService {
  store?: LyricStore;
  library?: LyricAudioLibrary;
  vfs?: VirtualFileSystem;
  identityMap?: LyricIdentityMap;
  metadataIdentityMap?: LyricIdentityMap;
  withStorageGeneration?: StorageGeneration;
  providers?(): readonly LyricExtension[];
}
export interface LyricRuntimeServices {
  store?: LyricStore;
  library?: LyricAudioLibrary;
  storage?: Pick<LyricServiceOptions, 'vfs' | 'identityMap' | 'metadataIdentityMap'> & { withGeneration?: StorageGeneration };
  playback?: Pick<LyricServiceOptions, 'vfs' | 'identityMap'>;
  fileSystem?: LyricMutationService['fileSystem'];
  libraryMonitor?: LyricMutationService['monitor'];
  libraryMonitorHost?: LyricMutationService['directoryService'];
  metadata?: LyricRefreshService['metadata'];
  plugins?: { entries(kind: 'lyric'): readonly LyricExtension[] };
  onError?(error: unknown, detail?: unknown): unknown;
}

const mediaStreamPathColumn = tableDefinition('MediaStreamInfos').columns.find(column => column.name === 'Path');
if (!mediaStreamPathColumn) throw new Error('Native media streams require a Path column.');
const pathColumn = mediaStreamPathColumn;
const prefix = (bytes: Uint8Array, values: readonly number[]) => values.every((value, index) => bytes[index] === value);
const encodings = new Map([['unicode', 'utf-16le'], ['utf-16', 'utf-16le'], ['unicodefffe', 'utf-16be'],
  ['utf-32', 'utf-32le'], ['utf8', 'utf-8']]);
const preambles = new Map([
  ['utf-8', [239, 187, 191]], ['utf-16le', [255, 254]], ['utf-16be', [254, 255]],
  ['utf-32le', [255, 254, 0, 0]], ['utf-32be', [0, 0, 254, 255]],
]);

function failures(primary: unknown, cleanup: unknown, label: string) {
  return lyricFailure([primary, cleanup], label);
}

// HttpContent chooses a declared charset before examining BOMs. Unlike
// StreamReader, its automatic detection does not recognize UTF-32BE.
export function decodeHttpLyrics(bytes: Uint8Array, contentType?: string | null) {
  let charset: string | null | undefined;
  if (contentType) { try { charset = new MIMEType(contentType).params.get('charset'); } catch { } }
  if (charset == null) {
    if (!prefix(bytes, [0, 0, 254, 255])) return decodeNativeText(bytes);
    charset = 'utf-8';
  }
  const label = charset.toLowerCase(), name = encodings.get(label) ?? label;
  const marker = preambles.get(name);
  if (marker && prefix(bytes, marker)) bytes = bytes.subarray(marker.length);
  return decodeNativeTextEncoding(bytes, name, { detectBom: false });
}

function storedPath(value: unknown): string | null {
  const decoded = decodeValue(pathColumn, value, 'postgres');
  if (decoded !== null && typeof decoded !== 'string') throw new TypeError('Expected native media stream path text.');
  return decoded;
}

/** Reads stored lyric stream descriptors only. Discovery/refresh and remote
 * provider installation are independent owners; no probe or generator runs. */
export class LyricService {
  declare readonly store?: LyricStore;
  declare readonly library?: LyricAudioLibrary;
  declare readonly vfs?: VirtualFileSystem;
  declare readonly identityMap?: LyricIdentityMap;
  declare readonly fileSystem?: LyricServiceOptions['fileSystem'];
  declare readonly monitor?: LyricServiceOptions['monitor'];
  declare readonly directoryService?: LyricServiceOptions['directoryService'];
  declare readonly metadata?: LyricServiceOptions['metadata'];
  declare readonly withStorageGeneration: StorageGeneration;
  declare readonly providers: NonNullable<LyricServiceOptions['providers']>;
  declare readonly logger: NonNullable<LyricServiceOptions['logger']>;

  constructor({ store, library, vfs, identityMap, metadataIdentityMap = identityMap, fileSystem, monitor, directoryService, metadata,
    withStorageGeneration = operation => operation(), providers = () => [], logger = {} }: LyricServiceOptions) {
    Object.assign(this, { store, library, vfs, identityMap: metadataIdentityMap, monitor, directoryService, metadata, withStorageGeneration, providers, logger });
    this.fileSystem = fileSystem ?? (vfs && metadataIdentityMap ? new StorageFileSystem({ vfs, identityMap: metadataIdentityMap }) : undefined);
  }

  #getStore(): LyricStore {
    if (!this.store) throw new TypeError("Cannot read properties of undefined (reading 'run')");
    return this.store;
  }
  #getLibrary(method: 'options' | 'withItemRecord'): LyricAudioLibrary {
    if (!this.library) throw new TypeError(`Cannot read properties of undefined (reading '${method}')`);
    return this.library;
  }

  async withAudio<Result>(itemId: string | undefined, { user = null }: LyricProof = {}, operation: (item: LyricItem) => Awaitable<Result>) {
    if (itemId === undefined || !nonemptyId(itemId)) throw libraryError(400, "Guid can't be empty. (Parameter 'id')");
    let item: LyricItem;
    try { item = await this.#getLibrary('withItemRecord').withItemRecord(itemId, { user }, record => record); }
    catch (error) { if (failureProperty(error, 'status') === 404) return null; throw error; }
    return item.Type === 'Audio' || item.Type === 'AudioBook' ? await operation(item) : null;
  }

  save(item: LyricItem, format: string, bytes: Uint8Array, options?: LyricWriteOptions) { return saveLyricBytes(this, item, format, bytes, options); }
  delete(item: LyricItem, options?: LyricWriteOptions) { return deleteLyricFiles(this, item, options); }
  deleteSidecar(item: LyricItem, streamIndex: number, options?: LyricWriteOptions) {
    // Resolve the exact stream inside the reviewed write, never fall back
    // to the native whole-song operation for a missing selection.
    return deleteLyricFiles(this, item, options, () => this.#sidecar(item, streamIndex, options?.signal));
  }
  queueRefresh(item: LyricItem) { return queueLyricRefresh(this, item); }
  search(item: LyricItem, options?: LyricSearchOptions) { return searchRemoteLyrics(this, item, options); }
  readRemote(id: string, options?: LyricSignalOptions) { return readRemoteLyrics(this, id, options); }
  download(item: LyricItem, id: string, options?: LyricDownloadOptions) { return downloadRemoteLyrics(this, item, id, options); }

  // WITH HOLD freezes the Native stream selection while file operations run
  // outside the read transaction. The later real metadata refresh can write.
  streamPaths<Result>(itemId: string, consume: (pages: AsyncIterable<readonly string[]>) => Awaitable<Result>,
    { signal }: LyricSignalOptions = {}) {
    return this.#getStore().run(async database => {
      await database.transaction(() => database.client.query({ text: `DECLARE lyric_mutation_paths NO SCROLL CURSOR WITH HOLD FOR
        SELECT "Path" FROM ${q(database.schemaName)}."MediaStreamInfos"
        WHERE "ItemId"=$1::bytea AND "StreamType"=5 ORDER BY "StreamIndex"`,
        values: [nativeTextBytes(nativeGuid(itemId))], signal,
      }), { readOnly: true, signal });
      let failed = false, primary: unknown;
      const service = this;
      async function* pages() {
        for (;;) {
          const rows = (await database.client.query<Pick<LyricPathRow, 'Path'>>({ text: 'FETCH FORWARD 128 FROM lyric_mutation_paths', signal })).rows;
          if (!rows.length) return;
          yield rows.map(row => {
            if (row.Path == null) return null;
            const value = storedPath(row.Path);
            return service.#getLibrary('options').options.expandPath?.(value) ?? value;
          }).filter(value => value != null);
        }
      }
      try { return await consume(pages()); }
      catch (error) { failed = true; primary = error; throw error; }
      finally {
        try { await database.client.query('CLOSE lyric_mutation_paths'); }
        catch (error) { database.discardConnection(error); if (failed) throw failures(primary, error, 'Lyric mutation and cursor cleanup failed.'); throw error; }
      }
    }, { signal });
  }

  async read(itemId: string | undefined, { user = null, signal, streamIndex }: LyricProof & LyricSignalOptions & { streamIndex?: number } = {}) {
    signal?.throwIfAborted();
    const selected = await this.withAudio(itemId, { user }, item => item.Id);
    if (selected === null) return null;
    const id = nativeTextBytes(nativeGuid(selected));
    for (let after: number | null = null; ;) {
      const { rows } = await this.#getStore().run(database => database.client.query<LyricPathRow>({
        text: `/* lyric-read-path-page */ SELECT "Path", "StreamIndex" FROM ${q(database.schemaName)}."MediaStreamInfos"
          WHERE "ItemId"=$1::bytea AND "StreamType"=5 AND ($2::integer IS NULL OR "StreamIndex">$2)
          AND ($3::integer IS NULL OR "StreamIndex"=$3)
          ORDER BY "StreamIndex" LIMIT 128`, values: [id, after, streamIndex ?? null], signal,
      }), { signal });
      // The database session has been released before opening a VFS stream.
      for (const { Path } of rows) {
        signal?.throwIfAborted();
        const stored = storedPath(Path);
        if (stored == null) continue;
        const identity = this.#getLibrary('options').options.expandPath?.(stored) ?? stored;
        if (identity == null) continue;
        const lyrics = await this.#readFile(identity, signal);
        if (lyrics !== null) return lyrics;
      }
      if (rows.length < 128) return null;
      after = rows[rows.length - 1].StreamIndex;
    }
  }

  async #sidecar(item: LyricItem, index: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const rows = await this.#getStore().run(database => database.rows('MediaStreamInfos', {
      where: { ItemId: item.Id, StreamType: 5, StreamIndex: index }, columns: ['Path'], limit: 2,
    }), { signal });
    const stored = rows.length === 1 && rows[0]!.Path;
    if (typeof stored !== 'string' || !stored) throw libraryError(404, 'Lyrics not found.');
    const path = this.#getLibrary('options').options.expandPath?.(stored) ?? stored;
    // Native lyric discovery records Type 5 and a path, even when the
    // optional IsExternal flag was never set by the probe.
    if (!/\.(?:e?lrc|txt)$/iu.test(path) || sameNativePath(path, item.Path)) throw libraryError(404, 'Lyrics not found.');
    return path;
  }

  async readSidecar(itemId: string, index: number, format: string, { user, signal }: LyricProof & LyricSignalOptions) {
    return this.withAudio(itemId, { user }, async item => {
      const path = await this.#sidecar(item, index, signal);
      const filename = nativeFileName(path);
      if (!filename.toLowerCase().endsWith('.' + format.toLowerCase())) return null;
      const { bytes } = await this.#readBytes(path, signal);
      return { bytes, filename };
    });
  }

  async #readFile(identity: string, signal?: AbortSignal) {
    const { bytes, contentType } = await this.#readBytes(identity, signal);
    // Native reads file paths through its HTTP proxy, which also defines
    // the default character set when a Local handle has no Content-Type.
    return parseLyrics(nativeFileName(identity, { windows: identityPathStyle(identity) === 'windows' }),
      decodeHttpLyrics(bytes, contentType));
  }

  async #readBytes(identity: string, signal?: AbortSignal) {
    if (identity === '') throw libraryError(400, "The value cannot be an empty string. (Parameter 'path')");
    const style = identityPathStyle(identity);
    if (!this.identityMap) throw new TypeError("Cannot read properties of undefined (reading 'resolve')");
    const access = this.identityMap.resolve({ identityPath: identity, style });
    if (!this.vfs) throw new TypeError("Cannot read properties of undefined (reading 'openRead')");
    const handle = await this.vfs.openRead(access, { signal });
    let readFailed = false, readFailure: unknown;
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of handle.stream) {
        signal?.throwIfAborted();
        const buffer = Buffer.from(chunk);
        total += buffer.length;
        if (total > maximumLyricBytes) throw libraryError(413, 'The lyric file exceeds the maximum supported size.');
        chunks.push(buffer);
      }
      return { bytes: Buffer.concat(chunks, total), contentType: handle.contentType };
    } catch (error) { readFailed = true; readFailure = error; throw error; }
    finally {
      try { await handle.close(); }
      catch (error) { if (readFailed) throw failures(readFailure, error, 'Lyric read and storage cleanup failed.'); throw error; }
    }
  }
}

export function createLyricService(services: LyricRuntimeServices) {
  return new LyricService({ store: services.store, library: services.library,
    vfs: services.storage?.vfs ?? services.playback?.vfs,
    identityMap: services.storage?.identityMap ?? services.playback?.identityMap,
    metadataIdentityMap: services.storage?.metadataIdentityMap, fileSystem: services.fileSystem,
    withStorageGeneration: services.storage?.withGeneration,
    monitor: services.libraryMonitor, directoryService: services.libraryMonitorHost, metadata: services.metadata,
    providers: () => services.plugins?.entries('lyric') ?? [], logger: { error: services.onError ?? (() => {}) } });
}
