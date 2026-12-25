import { imagePathApi } from '@mediamanager/plugin-sdk/metadata/image-assets';
import { failureProperty, withCleanup } from '@mediamanager/plugin-sdk/core/operation-failure';
import { nativeFileNameWithoutExtension } from '@mediamanager/plugin-sdk/library/native-path';
import { dateTicks, MIN_DATE } from '@mediamanager/plugin-sdk/library/records';
import { formatUtcTicks } from '@mediamanager/plugin-sdk/core/format';
import { comicHasText, parseComicInfoXml, readComicInfo } from './comic-info-reader.js';
import { readComicBookInfo } from './comic-book-info-reader.js';
import type { ArchiveEntry } from '@mediamanager/plugin-sdk/storage/archives';
import type { StorageTimestamp } from '@mediamanager/plugin-sdk/storage/contracts';
import type { ExactInteger } from '@mediamanager/plugin-sdk/storage/range';
import type { MetadataLogger } from '@mediamanager/plugin-sdk/metadata/contract';
import type { BookArchiveLoader, BookProviderContext, BookProviderItem } from './book-epub-provider.js';
import type { MetadataImageAssets } from '@mediamanager/plugin-sdk/metadata/image-assets';

type ComicLogLevel = 'debug' | 'warn' | 'error';
interface ComicStat {
  modified?: StorageTimestamp | null;
  mtimeNs?: ExactInteger | null;
  mtime?: Date | null;
  kind?: string;
  isFile?(): boolean;
}
type Awaitable<Value> = Value | PromiseLike<Value>;
interface BookComicOptions {
  fileSystem?: {
    stat(identity: string): Awaitable<ComicStat>;
    readFile(identity: string, options: { signal?: AbortSignal; maxBytes?: number }): Awaitable<Uint8Array | string>;
  };
  openArchive?: BookArchiveLoader;
  logger?: Partial<Record<ComicLogLevel, MetadataLogger['error']>>;
  culture?: string | string[] | (() => string | string[] | undefined);
}
interface ComicProviderContext extends BookProviderContext { imageAssets?: Pick<MetadataImageAssets, 'openRead'> }
const noMetadata = () => ({ HasMetadata: false as const });
const missing = (error: unknown) => {
  const code = failureProperty(error, 'code');
  return typeof code === 'string' && ['ENOENT', 'ENOTDIR', 'not-found', 'not-directory'].includes(code);
};
const comicExtensions = new Set(['.cb7', '.cbr', '.cbt', '.cbz']);
const coverExtensions = ['.png', '.jpeg', '.jpg', '.webp', '.bmp', '.gif'];
const mimeTypes: Readonly<Record<string, string | undefined>> = { '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.bmp': 'image/bmp', '.gif': 'image/gif' };
const archiveCleanupMessage = 'Comic archive cleanup failed.';
const entryExtension = (key: string | null) => {
  if (typeof key !== 'string') return '';
  const dot = key.lastIndexOf('.'), separator = Math.max(key.lastIndexOf('/'), process.platform === 'win32' ? key.lastIndexOf('\\') : -1);
  return dot > separator && dot < key.length - 1 ? key.slice(dot).toLowerCase() : '';
};
const modified = (stat: ComicStat) => stat.modified ?? (stat.mtimeNs != null ? formatUtcTicks(621355968000000000n + BigInt(stat.mtimeNs) / 100n)
  : stat.mtime?.toISOString() ?? MIN_DATE);

export function createBookComicPlugin({ fileSystem, openArchive, logger = {}, culture }: BookComicOptions = {}) {
  const log = (level: ComicLogLevel, error: unknown, message: string) => logger[level]?.(error, message);
  const requireFileSystem = () => {
    if (!fileSystem) throw new TypeError('Comic metadata requires a filesystem.');
    return fileSystem;
  };
  const open: BookArchiveLoader = (item, options) => {
    if (!openArchive) throw new TypeError('Comic metadata requires original-media archive access.');
    return openArchive(item, options);
  };
  const mediaInfo = async (context: ComicProviderContext) => {
    if (typeof context.fileSystemMetadata !== 'function') throw new TypeError('Comic metadata requires the scoped original-media file lookup.');
    return await context.fileSystemMetadata() ?? { exists: false, kind: 'file', modified: MIN_DATE };
  };
  const cbzFile = async (item: BookProviderItem, context: ComicProviderContext) => {
    const file = await mediaInfo(context);
    return file.kind !== 'directory' && imagePathApi(item.Path).extname(item.Path).toLowerCase() === '.cbz' ? file : null;
  };
  const sidecar = async (item: BookProviderItem, context: ComicProviderContext) => {
    const file = await mediaInfo(context), api = imagePathApi(item.Path);
    const directory = file.kind === 'directory' ? item.Path : api.dirname(item.Path);
    const lookup = async (identity: string) => {
      try { const info = await requireFileSystem().stat(identity); return { path: identity, exists: info.isFile?.() ?? info.kind === 'file', modified: modified(info) }; }
      catch (error) { if (missing(error)) return { path: identity, exists: false, modified: MIN_DATE }; throw error; }
    };
    const sameStem = await lookup(api.join(directory, nativeFileNameWithoutExtension(item.Path) + '.xml'));
    return sameStem.exists ? sameStem : lookup(api.join(directory, 'ComicInfo.xml'));
  };
  const commentMetadata = async (item: BookProviderItem, context: ComicProviderContext) => {
    if (!await cbzFile(item, context)) { log('debug', null, 'No ComicBookInfo metadata found.'); return noMetadata(); }
    try {
      const archive = await open(item, { signal: context.signal, zipOnly: true });
      return await withCleanup(() => {
        context.signal?.throwIfAborted();
        const comment = Buffer.from(archive.comment).toString('utf8');
        if (!comicHasText(comment)) { log('debug', null, 'Missing ComicBookInfo in archive comment.'); return noMetadata(); }
        return readComicBookInfo(comment);
      }, [() => archive.close()], archiveCleanupMessage);
    } catch (error) {
      log(error instanceof SyntaxError ? 'debug' : 'error', error, 'Could not read ComicBookInfo.');
      return noMetadata();
    }
  };
  const maxComicInfoBytes = 16 * 1024 * 1024;
  const externalMetadata = async (item: BookProviderItem, context: ComicProviderContext) => {
    const file = await sidecar(item, context);
    if (!file.exists) { log('debug', null, 'No external ComicInfo metadata found.'); return noMetadata(); }
    let document: ReturnType<typeof parseComicInfoXml>;
    try {
      let bytes: Uint8Array | string;
      if (context.imageAssets?.openRead) {
        const handle = await context.imageAssets.openRead(file.path, { signal: context.signal });
        bytes = await withCleanup(async () => {
          context.signal?.throwIfAborted();
          const chunks: Buffer[] = [];
          let total = 0;
          for await (const chunk of handle.stream) {
            context.signal?.throwIfAborted();
            total += chunk.byteLength;
            if (total > maxComicInfoBytes) throw new RangeError('External ComicInfo.xml exceeds the maximum supported size.');
            chunks.push(Buffer.from(chunk));
          }
          return Buffer.concat(chunks, total);
        }, [() => handle.close()], 'Comic sidecar cleanup failed.');
      } else {
        bytes = await requireFileSystem().readFile(file.path, { signal: context.signal, maxBytes: maxComicInfoBytes });
        const byteLength = typeof bytes === 'string' ? Buffer.byteLength(bytes, 'utf8') : bytes.byteLength;
        if (byteLength > maxComicInfoBytes) throw new RangeError('External ComicInfo.xml exceeds the maximum supported size.');
      }
      context.signal?.throwIfAborted();
      document = parseComicInfoXml(bytes);
    } catch (error) {
      log('warn', error, 'Could not load external ComicInfo XML.'); log('debug', null, 'No external ComicInfo metadata found.');
      return noMetadata();
    }
    return readComicInfo(document);
  };
  const internalMetadata = async (item: BookProviderItem, context: ComicProviderContext) => {
    if (!await cbzFile(item, context)) { log('debug', null, 'No internal ComicInfo metadata found.'); return noMetadata(); }
    let document: ReturnType<typeof parseComicInfoXml> | null;
    try {
      const archive = await open(item, { signal: context.signal, zipOnly: true });
      document = await withCleanup(async () => {
        const entry = archive.findEntry('ComicInfo.xml');
        if (!entry) { log('debug', null, 'No internal ComicInfo metadata found.'); return null; }
        const bytes = await archive.read(entry, { signal: context.signal, maxBytes: maxComicInfoBytes });
        if (bytes.byteLength > maxComicInfoBytes) throw new RangeError('Internal ComicInfo.xml exceeds the maximum supported size.');
        context.signal?.throwIfAborted();
        return parseComicInfoXml(bytes, { allowDtd: true, preserveWhitespace: false });
      }, [() => archive.close()], archiveCleanupMessage);
    } catch (error) {
      log('error', error, 'Could not load internal ComicInfo XML.'); log('debug', null, 'No internal ComicInfo metadata found.');
      return noMetadata();
    }
    if (document === null) return noMetadata();
    return readComicInfo(document);
  };
  const metadataProvider = { id: 'comic-metadata', name: 'Comic Provider', kind: 'local', itemTypes: ['Book'],
    async hasChanged(item: BookProviderItem, context: ComicProviderContext = {}) {
      const file = await cbzFile(item, context);
      if (file?.exists && dateTicks(file.modified) > dateTicks(item.DateLastSaved)) return true;
      const xml = await sidecar(item, context);
      if (xml.exists && dateTicks(xml.modified) > dateTicks(item.DateLastSaved)) return true;
      // The native third monitor checks the same CBZ file again.
      const internal = await cbzFile(item, context);
      return Boolean(internal?.exists && dateTicks(internal.modified) > dateTicks(item.DateLastSaved));
    },
    async getMetadata(item: BookProviderItem, context: ComicProviderContext = {}) {
      for (const read of [commentMetadata, externalMetadata, internalMetadata]) {
        const result = await read(item, context);
        if (result.HasMetadata) return result;
      }
      return noMetadata();
    }
  };
  const coverProvider = { id: 'comic-cover', name: 'Comic Book Archive Cover Extractor', kind: 'image', imageSource: 'dynamic',
    itemTypes: ['Book'], imageTypes: ['Primary'],
    async getImage(item: BookProviderItem, { signal }: Pick<ComicProviderContext, 'signal'> = {}) {
      if (typeof item.Path !== 'string' || !comicExtensions.has(imagePathApi(item.Path).extname(item.Path).toLowerCase())) return null;
      try {
        const archive = await open(item, { signal });
        return await withCleanup(async () => {
          let cover: ArchiveEntry | null | undefined = null;
          for (const extension of coverExtensions) { cover = archive.findEntry('cover' + extension); if (cover) break; }
          if (!cover) {
            const comparer = new Intl.Collator(typeof culture === 'function' ? culture() : culture, { sensitivity: 'variant', numeric: false });
            cover = archive.entries.filter((entry): entry is ArchiveEntry & { key: string } =>
              typeof entry.key === 'string' && coverExtensions.includes(entryExtension(entry.key)))
              .toSorted((a, b) => comparer.compare(a.key, b.key))[0];
          }
          if (!cover) throw new Error('No supported comic cover found.');
          const bytes = await archive.read(cover, { signal });
          signal?.throwIfAborted();
          return { bytes, mimeType: mimeTypes[entryExtension(cover.key)] };
        }, [() => archive.close()], archiveCleanupMessage);
      } catch (error) {
        log('error', error, 'Could not load comic cover.');
        return null;
      }
    }
  };
  return { id: 'book-comic', name: 'Comic Books', providers: [metadataProvider, coverProvider] satisfies [typeof metadataProvider, typeof coverProvider] };
}
