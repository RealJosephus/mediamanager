import path from 'node:path';
import { Reader, Uint8ArrayWriter, ZipReader, type FileEntry } from '../storage/zip-node.mjs';
import { PDFDocument } from 'pdf-lib';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { nativeDate, type UserDataService } from '../sessions/user-data.js';
import type { StorageReadHandle, StorageStat, StorageAdapter } from '../storage/contracts.js';
import type { BookArchiveService } from '../storage/archive-reader.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import { identityPathStyle } from '../storage/uri.js';
import { domainError } from '../users/native.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { LibraryService } from './library-service.js';

const formats = new Map([
  ['epub', 'application/epub+zip'], ['cbz', 'application/vnd.comicbook+zip'],
  ['cbr', 'application/vnd.comicbook-rar'], ['cb7', 'application/x-7z-compressed'],
  ['cbt', 'application/x-tar'], ['pdf', 'application/pdf'],
]);
const pageTypes: Readonly<Record<string, string>> = Object.freeze({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp',
});
const fractionTicks = 10_000_000;
const pageTicks = 10_000;
const maxPageBytes = 64 * 1024 * 1024;
const maxPdfBytes = 256 * 1024 * 1024;
const maxZipReadBytes = 32 * 1024 * 1024;
const maxEntries = 65_536;
const naturalOrder = new Intl.Collator('en-US', { numeric: true, sensitivity: 'base' });
const comparePages = (left: string, right: string) => naturalOrder.compare(left, right) || (left < right ? -1 : left > right ? 1 : 0);
const noRange = () => Object.assign(new Error('The storage does not provide byte ranges for this book.'), { code: 'book-range-unavailable' });

function pageMime(name: string | null) {
  if (!name || name.split(/[\\/]/u).some(part => part === '__MACOSX' || part.startsWith('.'))) return;
  return pageTypes[path.posix.extname(name).toLowerCase()];
}

async function collect(handle: StorageReadHandle, maxBytes: number, signal: AbortSignal, expected?: number) {
  return withCleanup(async () => {
    if (handle.contentLength != null && BigInt(handle.contentLength) > BigInt(maxBytes)) throw domainError(413, 'The book entry is too large.');
    const parts: Uint8Array[] = [];
    let length = 0;
    for await (const chunk of handle.stream) {
      signal.throwIfAborted();
      length += chunk.byteLength;
      if (length > maxBytes) throw domainError(413, 'The book entry is too large.');
      parts.push(chunk);
    }
    if (expected !== undefined && length !== expected) throw domainError(502, 'The book byte range was incomplete.');
    return Buffer.concat(parts, length);
  }, [() => handle.close()], 'Book read cleanup failed.');
}

class BookZipReader extends Reader<StorageStat> {
  #open: (start: bigint, end: bigint) => Promise<StorageReadHandle>;
  #signal: AbortSignal;
  constructor(stat: StorageStat, open: (start: bigint, end: bigint) => Promise<StorageReadHandle>, signal: AbortSignal) {
    super(stat);
    this.#open = open;
    this.#signal = signal;
    this.size = Number(stat.size);
    if (!Number.isSafeInteger(this.size) || this.size <= 0) throw noRange();
  }
  override async readUint8Array(offset: number, length: number) {
    const available = Math.min(length, this.size - offset);
    if (available <= 0) return new Uint8Array(0);
    if (available > maxZipReadBytes) throw domainError(413, 'The archive directory is too large.');
    const start = BigInt(offset), end = BigInt(offset + available - 1);
    this.#signal.throwIfAborted();
    const source = await this.#open(start, end);
    if (source.rangeHonored !== true || source.range?.start !== start || source.range.end !== end) {
      await source.close();
      throw noRange();
    }
    return collect(source, available, this.#signal, available);
  }
}

interface ComicPage {
  name: string;
  type: string;
  read(): Promise<Uint8Array>;
}

interface BookLocation {
  Id: string;
  Path: string;
  format: string;
  mimeType: string;
  access: string;
}

interface BookReadingOptions {
  library: Pick<LibraryService, 'getItemRecord'>;
  userData: Pick<UserDataService, 'readTransient' | 'mutate' | 'clock'>;
  archives: Pick<BookArchiveService, 'openArchive'>;
  vfs: Pick<StorageAdapter, 'stat' | 'openRead'> & Pick<VirtualFileSystem, 'openResponse'>;
  identityMap: Pick<IdentityAccessMap, 'resolve'>;
}

export class BookReadingService {
  readonly vfs: BookReadingOptions['vfs'];
  #options: BookReadingOptions;
  #pageCounts = new Map<string, { version: string; count: number | undefined }>();
  constructor(options: BookReadingOptions) { this.#options = options; this.vfs = options.vfs; }

  async locate(itemId: string, user: UserSnapshot) {
    if (!user.Policy.EnableMediaPlayback) throw domainError(403, 'Media playback is not allowed.');
    const item = await this.#options.library.getItemRecord(itemId, { user });
    if (item.Type !== 'Book' || !item.Path || item.IsFolder) throw domainError(404, 'Book not found.');
    const Path = item.Path, style = identityPathStyle(Path);
    const filename = style === 'uri' ? new URL(Path).pathname : Path;
    const format = (style === 'windows' ? path.win32 : path.posix).extname(filename).slice(1).toLowerCase();
    const mimeType = formats.get(format);
    if (!mimeType) throw domainError(415, 'This book format is unavailable to the reader.');
    const access = this.#options.identityMap.resolve({ itemId: item.Id, identityPath: Path, style });
    return { ...item, Path, format, mimeType, access };
  }

  async #comic<T>(book: BookLocation, signal: AbortSignal, usePages: (pages: ComicPage[]) => T, knownStat?: StorageStat): Promise<Awaited<T>> {
    if (book.format === 'cbz') {
      const stat = knownStat ?? await this.vfs.stat(book.access, { signal });
      const ifMatch = stat.versionReliability === 'strong' ? stat.version ?? undefined : undefined;
      try {
        const reader = new BookZipReader(stat, (start, end) => Promise.resolve(this.vfs.openRead(book.access, {
          range: { start, end }, ifMatch, signal,
        })), signal);
        const archive = new ZipReader(reader, { useWebWorkers: false });
        return await withCleanup(async () => {
          const pages: ComicPage[] = [];
          let count = 0;
          for await (const entry of archive.getEntriesGenerator()) {
            signal.throwIfAborted();
            if (++count > maxEntries) throw domainError(413, 'The archive contains too many entries.');
            const type = pageMime(entry.filename);
            if (!entry.directory && type) pages.push({ name: entry.filename, type, read: () => readZipPage(entry, signal) });
          }
          return await usePages(pages.sort((a, b) => comparePages(a.name, b.name)));
        }, [() => archive.close()]);
      } catch (error) {
        if (failureProperty(error, 'code') !== 'book-range-unavailable') throw error;
      }
    }
    const archive = await this.#options.archives.openArchive(book, { signal, zipOnly: book.format === 'cbz' });
    return withCleanup(() => usePages(archive.entries.flatMap(entry => {
      const type = pageMime(entry.key);
      return !entry.isDirectory && entry.key && type ? [{ name: entry.key, type,
        read: () => archive.read(entry, { signal, maxBytes: maxPageBytes }) }] : [];
    }).sort((a, b) => comparePages(a.name, b.name))), [() => archive.close()], 'Comic reader cleanup failed.');
  }

  async #pageCount(book: BookLocation, signal: AbortSignal) {
    if (book.format === 'epub') return undefined;
    const stat = await this.vfs.stat(book.access, { signal });
    const version = stat.versionReliability === 'strong' ? stat.version ?? undefined : undefined;
    const cached = this.#pageCounts.get(book.access);
    if (cached && cached.version === version) return cached.count;
    const count = book.format === 'pdf' ? await this.#pdfPages(book, signal, version)
      : await this.#comic(book, signal, pages => pages.length, stat);
    if (version) {
      this.#pageCounts.delete(book.access);
      if (this.#pageCounts.size >= 256) this.#pageCounts.delete(this.#pageCounts.keys().next().value!);
      this.#pageCounts.set(book.access, { version, count });
    }
    return count;
  }

  async #pdfPages(book: BookLocation, signal: AbortSignal, version?: string) {
    const file = await this.vfs.openRead(book.access, { signal, ifMatch: version });
    const bytes = await collect(file, maxPdfBytes, signal);
    try {
      const document = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: true });
      return document.isEncrypted ? undefined : document.getPageCount();
    } catch { throw domainError(422, 'The PDF page tree could not be read.'); }
  }

  async manifest(itemId: string, user: UserSnapshot, signal: AbortSignal) {
    const book = await this.locate(itemId, user);
    const pageCount = await this.#pageCount(book, signal);
    const runtime = book.format === 'epub' ? fractionTicks : (pageCount ?? 0) * pageTicks;
    const state = await this.#options.userData.readTransient(user.Id, book);
    const position = Math.max(0, Math.min(Number(state.PlaybackPositionTicks ?? 0n), book.format === 'epub' ? runtime : Math.max(0, runtime - pageTicks)));
    return { Id: book.Id.replaceAll('-', ''), Name: book.Name, Container: book.format, PageCount: pageCount,
      RunTimeTicks: runtime || undefined, PlaybackPositionTicks: position, Played: state.Played === true };
  }

  async page(itemId: string, user: UserSnapshot, index: number, signal: AbortSignal) {
    const book = await this.locate(itemId, user);
    if (book.format === 'epub' || book.format === 'pdf') throw domainError(404, 'Image page not found.');
    return this.#comic(book, signal, async pages => {
      const page = pages[index];
      if (!page) throw domainError(404, 'Image page not found.');
      return { bytes: await page.read(), contentType: page.type };
    });
  }

  async progress(itemId: string, user: UserSnapshot, progress: { page?: number; fraction?: number; finished: boolean }, signal: AbortSignal) {
    const book = await this.locate(itemId, user);
    let ticks: number;
    if (book.format === 'epub') {
      const { fraction } = progress;
      if (progress.page !== undefined || fraction === undefined || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
        throw domainError(400, 'An EPUB position must be a fraction from zero to one.');
      }
      ticks = Math.round(fraction * fractionTicks);
    } else {
      const { page } = progress;
      if (progress.fraction !== undefined || page === undefined || !Number.isSafeInteger(page) || page < 0) {
        throw domainError(400, 'A fixed-layout book position must be a zero-based page number.');
      }
      const count = await this.#pageCount(book, signal);
      if (!count || page >= count) throw domainError(422, 'The page is outside the book.');
      ticks = page * pageTicks;
    }
    signal.throwIfAborted();
    await this.#options.userData.mutate(user.Id, book, state => {
      state.PlaybackPositionTicks = BigInt(ticks);
      state.LastPlayedDate = nativeDate(this.#options.userData.clock());
      if (progress.finished && !state.Played) { state.Played = true; state.PlayCount = Math.min(2147483647, (state.PlayCount ?? 0) + 1); }
    }, 'UpdateUserData');
  }
}

function readZipPage(file: FileEntry, signal: AbortSignal) {
  if (file.uncompressedSize > maxPageBytes) throw domainError(413, 'The comic page is too large.');
  return file.getData(new Uint8ArrayWriter(), { signal, checkSignature: true });
}
