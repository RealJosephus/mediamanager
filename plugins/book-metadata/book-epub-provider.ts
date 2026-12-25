import path from 'node:path';
import { withCleanup } from '@mediamanager/plugin-sdk/core/operation-failure';
import { imagePathApi } from '@mediamanager/plugin-sdk/metadata/image-assets';
import { parseOpfDocument, readOpfMetadata, readOpfCoverPath, readEpubContentPath } from './opf-reader.js';
import type { PluginArchiveCapability } from '@mediamanager/plugin-sdk/storage/archives';
import type { StorageStat } from '@mediamanager/plugin-sdk/storage/contracts';
import type { MetadataLogger } from '@mediamanager/plugin-sdk/metadata/contract';

export type BookArchiveLoader = PluginArchiveCapability['open'];
export type BookProviderItem = Parameters<BookArchiveLoader>[0] & { DateLastSaved?: unknown };
export interface BookProviderContext {
  fileSystemMetadata?(): BookFileShape | null | undefined | PromiseLike<BookFileShape | null | undefined>;
  signal?: AbortSignal;
}
interface BookFileShape extends Pick<StorageStat, 'kind' | 'modified'> { exists?: boolean }
interface BookEpubOptions {
  openArchive?: BookArchiveLoader;
  logger?: MetadataLogger;
}

const noMetadata = () => ({ HasMetadata: false, Item: null, People: null, ResultLanguage: null });
const isEpub = (item: BookProviderItem) => imagePathApi(item.Path).extname(item.Path ?? '').toLowerCase() === '.epub';
const formatMimeType = (mimeType: string) => /gif$/iu.test(mimeType) ? 'image/gif' : /bmp$/iu.test(mimeType) ? 'image/bmp' : /png$/iu.test(mimeType) ? 'image/png' : 'image/jpeg';
const directoryName = (filename: string) => {
  if (!filename || filename === path.parse(filename).root) return null;
  if (process.platform !== 'win32') {
    const separator = filename.lastIndexOf('/');
    if (separator < 0) return '';
    return filename.slice(0, separator).replace(/\/+/gu, '/').replace(/\/$/u, '') || '/';
  }
  const separator = Math.max(filename.lastIndexOf('/'), filename.lastIndexOf('\\'));
  return separator < 0 ? '' : filename.slice(0, separator).replaceAll('/', '\\');
};
const containerKey = 'META-INF/container.xml';
const archiveCleanupMessage = 'EPUB archive cleanup failed.';
const maxEpubXmlBytes = 16 * 1024 * 1024;
async function readArchiveXml(archive: Awaited<ReturnType<BookArchiveLoader>>, entry: NonNullable<ReturnType<Awaited<ReturnType<BookArchiveLoader>>['findEntry']>>, signal?: AbortSignal) {
  const bytes = await archive.read(entry, { signal, maxBytes: maxEpubXmlBytes });
  if (bytes.byteLength > maxEpubXmlBytes) throw new RangeError('EPUB XML entry exceeds the maximum supported size.');
  return bytes;
}

export function createBookEpubPlugin({ openArchive, logger = { error() {} } }: BookEpubOptions = {}) {
  if (typeof openArchive !== 'function') throw new TypeError('Book EPUB requires original-media archive access.');
  const metadata = { id: 'book-epub', name: 'EPUB Metadata', kind: 'local', order: 50, itemTypes: ['Book'],
    async getMetadata(item: BookProviderItem, context: BookProviderContext = {}) {
      if (typeof context.fileSystemMetadata !== 'function') throw new TypeError('Book EPUB requires original file shape metadata.');
      const shape = await context.fileSystemMetadata();
      if (shape?.kind === 'directory' || !isEpub(item)) return noMetadata();
      // The synchronous native metadata prefix does not use the request token.
      // Cancellation is first checked by OpfReader after XML loading.
      const archive = await openArchive(item, { zipOnly: true });
      return withCleanup(async () => {
        const container = archive.findEntry(containerKey); if (!container) return noMetadata();
        const filename = readEpubContentPath(parseOpfDocument(await readArchiveXml(archive, container)));
        if (filename == null) return noMetadata();
        const entry = archive.findEntry(filename.replaceAll('\\', '/')) ?? archive.findEntry(filename); if (!entry) return noMetadata();
        return readOpfMetadata(parseOpfDocument(await readArchiveXml(archive, entry)), { signal: context.signal, logger });
      }, [() => archive.close()], archiveCleanupMessage);
    }
  };
  const cover = { id: 'book-epub-cover', name: 'EPUB Metadata', kind: 'image', imageSource: 'dynamic', order: 50,
    itemTypes: ['Book'], imageTypes: ['Primary'],
    async getImage(item: BookProviderItem, { signal }: Pick<BookProviderContext, 'signal'> = {}) {
      if (!isEpub(item)) return null;
      signal?.throwIfAborted();
      const archive = await openArchive(item, { signal, zipOnly: true });
      return withCleanup(async () => {
        const container = archive.findEntry(containerKey); if (!container) return null;
        const filename = readEpubContentPath(parseOpfDocument(await readArchiveXml(archive, container, signal)));
        if (filename == null) return null;
        const directory = directoryName(filename); if (directory == null) return null;
        const entry = archive.findEntry(filename.replaceAll('\\', '/')) ?? archive.findEntry(filename); if (!entry) return null;
        const reference = readOpfCoverPath(parseOpfDocument(await readArchiveXml(archive, entry, signal)), directory);
        if (!reference) return null;
        const image = archive.findEntry(reference.path.replaceAll('\\', '/')); if (!image) return null;
        return { bytes: await archive.read(image, { signal }), mimeType: formatMimeType(reference.mimeType) };
      }, [() => archive.close()], archiveCleanupMessage);
    }
  };
  return { id: 'book-epub', name: 'Book EPUB', providers: [metadata, cover] satisfies [typeof metadata, typeof cover] };
}
