import { MIMEType } from 'node:util';
import { quoteIdentifier as q, tableDefinition } from '../database/model.js';
import { decodeValue } from '../database/values.js';
import { nativeTextBytes } from '../database/native-text.js';
import { nativeGuid } from '../users/native.js';
import { decodeNativeText, decodeNativeTextEncoding } from '../core/native-text.js';
import { identityPathStyle } from '../storage/uri.js';
import { nativeFileName } from '../library/native-path.js';
import { libraryError, nonemptyId } from '../library/records.js';
import { StorageFileSystem } from '../storage/files.js';
import { parseLyrics } from './parser.js';
import { saveLyricBytes, deleteLyricFiles, queueLyricRefresh } from './mutations.js';
import { lyricFailure } from './failure.js';
import { searchRemoteLyrics, readRemoteLyrics, downloadRemoteLyrics } from './providers.js';

const pathColumn = tableDefinition('MediaStreamInfos').columns.find(column => column.name === 'Path');
const prefix = (bytes, values) => values.every((value, index) => bytes[index] === value);
const encodings = new Map([['unicode', 'utf-16le'], ['utf-16', 'utf-16le'], ['unicodefffe', 'utf-16be'],
  ['utf-32', 'utf-32le'], ['utf8', 'utf-8']]);
const preambles = new Map([
  ['utf-8', [239, 187, 191]], ['utf-16le', [255, 254]], ['utf-16be', [254, 255]],
  ['utf-32le', [255, 254, 0, 0]], ['utf-32be', [0, 0, 254, 255]],
]);

function failures(primary, cleanup, label) {
  return lyricFailure([primary, cleanup], label);
}

// HttpContent chooses a declared charset before examining BOMs. Unlike
// StreamReader, its automatic detection does not recognize UTF-32BE.
export function decodeHttpLyrics(bytes, contentType) {
  let charset;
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

/** Reads stored lyric stream descriptors only. Discovery/refresh and remote
 * provider installation are independent owners; no probe or generator runs. */
export class LyricService {
  constructor({ store, library, vfs, identityMap, metadataIdentityMap = identityMap, fileSystem, monitor, directoryService, metadata,
    withStorageGeneration = operation => operation(), providers = () => [], logger = {} }) {
    Object.assign(this, { store, library, vfs, identityMap: metadataIdentityMap, monitor, directoryService, metadata, withStorageGeneration, providers, logger });
    this.fileSystem = fileSystem ?? new StorageFileSystem({ vfs, identityMap: metadataIdentityMap });
  }

  async withAudio(itemId, { user = null } = {}, operation) {
    if (!nonemptyId(itemId)) throw libraryError(400, "Guid can't be empty. (Parameter 'id')");
    let entered = false;
    try { return await this.library.withItemRecord(itemId, { user }, async item => {
      entered = true; return ['Audio', 'AudioBook'].includes(item.Type) ? await operation(item) : null;
    }); } catch (error) { if (!entered && error?.status === 404) return null; throw error; }
  }

  save(item, format, bytes, options) { return saveLyricBytes(this, item, format, bytes, options); }
  delete(item, options) { return deleteLyricFiles(this, item, options); }
  queueRefresh(item) { return queueLyricRefresh(this, item); }
  search(item, options) { return searchRemoteLyrics(this, item, options); }
  readRemote(id, options) { return readRemoteLyrics(this, id, options); }
  download(item, id, options) { return downloadRemoteLyrics(this, item, id, options); }

  // WITH HOLD freezes the Native stream selection while file operations run
  // outside the read transaction. The later real metadata refresh can write.
  streamPaths(itemId, consume, { signal } = {}) {
    return this.store.run(async database => {
      await database.transaction(() => database.client.query({ text: `DECLARE lyric_mutation_paths NO SCROLL CURSOR WITH HOLD FOR
        SELECT "Path" FROM ${q(database.schemaName)}."MediaStreamInfos"
        WHERE "ItemId"=$1::bytea AND "StreamType"=5 ORDER BY "StreamIndex"`,
        values: [nativeTextBytes(nativeGuid(itemId))], signal,
      }), { readOnly: true, signal });
      let failed = false, primary;
      const service = this;
      async function* pages() {
        for (;;) {
          const rows = (await database.client.query({ text: 'FETCH FORWARD 128 FROM lyric_mutation_paths', signal })).rows;
          if (!rows.length) return;
          yield rows.map(row => {
            if (row.Path == null) return null;
            const value = decodeValue(pathColumn, row.Path, 'postgres');
            return service.library.options.expandPath?.(value) ?? value;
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

  async read(itemId, { user = null, signal } = {}) {
    signal?.throwIfAborted();
    const selected = await this.withAudio(itemId, { user }, item => item.Id);
    if (selected === null) return null;
    const id = nativeTextBytes(nativeGuid(selected));
    for (let after = null; ;) {
      const { rows } = await this.store.run(database => database.client.query({
        text: `/* lyric-read-path-page */ SELECT "Path", "StreamIndex" FROM ${q(database.schemaName)}."MediaStreamInfos"
          WHERE "ItemId"=$1::bytea AND "StreamType"=5 AND ($2::integer IS NULL OR "StreamIndex">$2)
          ORDER BY "StreamIndex" LIMIT 128`, values: [id, after], signal,
      }), { signal });
      // The database session has been released before opening a VFS stream.
      for (const { Path } of rows) {
        signal?.throwIfAborted();
        const stored = decodeValue(pathColumn, Path, 'postgres');
        const identity = this.library.options.expandPath?.(stored) ?? stored;
        const lyrics = await this.#readFile(identity, signal);
        if (lyrics !== null) return lyrics;
      }
      if (rows.length < 128) return null;
      after = rows.at(-1).StreamIndex;
    }
  }

  async #readFile(identity, signal) {
    if (identity === '') throw libraryError(400, "The value cannot be an empty string. (Parameter 'path')");
    const style = identityPathStyle(identity), access = this.identityMap.resolve({ identityPath: identity, style });
    const handle = await this.vfs.openRead(access, { signal });
    let readFailed = false, readFailure;
    try {
      const chunks = [];
      let total = 0;
      for await (const chunk of handle.stream) {
        signal?.throwIfAborted();
        const buffer = Buffer.from(chunk);
        total += buffer.length;
        if (total > 16 * 1024 * 1024) throw libraryError(413, 'The lyric file exceeds the maximum supported size.');
        chunks.push(buffer);
      }
      // Native reads file paths through its HTTP proxy, which also defines
      // the default character set when a Local handle has no Content-Type.
      const content = decodeHttpLyrics(Buffer.concat(chunks, total), handle.contentType);
      return parseLyrics(nativeFileName(identity, { windows: style === 'windows' }), content);
    } catch (error) { readFailed = true; readFailure = error; throw error; }
    finally {
      try { await handle.close(); }
      catch (error) { if (readFailed) throw failures(readFailure, error, 'Lyric read and storage cleanup failed.'); throw error; }
    }
  }
}

export function createLyricService(services) {
  return new LyricService({ store: services.store, library: services.library,
    vfs: services.storage?.vfs ?? services.playback?.vfs,
    identityMap: services.storage?.identityMap ?? services.playback?.identityMap,
    metadataIdentityMap: services.storage?.metadataIdentityMap, fileSystem: services.fileSystem,
    withStorageGeneration: services.storage?.withGeneration,
    monitor: services.libraryMonitor, directoryService: services.libraryMonitorHost, metadata: services.metadata,
    providers: () => services.plugins?.entries('lyric') ?? [], logger: { error: services.onError ?? (() => {}) } });
}
