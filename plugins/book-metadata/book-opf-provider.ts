import { imagePathApi } from '@mediamanager/plugin-sdk/metadata/image-assets';
import { dateTicks } from '@mediamanager/plugin-sdk/library/records';
import { parseOpfDocument, readOpfMetadata } from './opf-reader.js';
import { failureProperty } from '@mediamanager/plugin-sdk/core/operation-failure';
import type { StorageFileSystem } from '@mediamanager/plugin-sdk/storage/files';
import type { MetadataLogger } from '@mediamanager/plugin-sdk/metadata/contract';
import type { BookProviderContext, BookProviderItem } from './book-epub-provider.js';

const missing = (error: unknown) => {
  const code = failureProperty(error, 'code');
  return typeof code === 'string' && ['ENOENT', 'ENOTDIR', 'not-found', 'not-directory'].includes(code);
};
const noMetadata = () => ({ HasMetadata: false, Item: null, People: null, ResultLanguage: null });
interface BookOpfOptions { fileSystem?: Pick<StorageFileSystem, 'stat' | 'readFile'>; logger?: MetadataLogger }
export function createBookOpfPlugin({ fileSystem, logger = { error() {} } }: BookOpfOptions = {}) {
  if (!fileSystem?.stat || !fileSystem?.readFile) throw new TypeError('Book OPF requires metadata filesystem access.');
  const locate = async (item: BookProviderItem, context: BookProviderContext) => {
    if (typeof context.fileSystemMetadata !== 'function') throw new TypeError('Book OPF requires original file shape metadata.');
    const shape = await context.fileSystemMetadata(), api = imagePathApi(item.Path);
    const directory = shape?.kind === 'directory' ? item.Path : api.dirname(item.Path);
    for (const name of [api.basename(item.Path, api.extname(item.Path)) + '.opf', 'content.opf', 'metadata.opf']) {
      const filename = api.join(directory, name);
      try { const info = await fileSystem.stat(filename, { bigint: true }); if (info.isFile()) return { filename, info }; }
      catch (error) { if (!missing(error)) throw error; }
    }
    return { filename: api.join(directory, 'metadata.opf'), info: null };
  };
  const provider = { id: 'book-opf', name: 'Open Packaging Format', kind: 'local', order: 50, itemTypes: ['Book'],
    async hasChanged(item: BookProviderItem, context: BookProviderContext = {}) {
      const file = await locate(item, context); if (!file.info) return false;
      const mtimeNs = 'mtimeNs' in file.info ? file.info.mtimeNs : undefined;
      const modified = mtimeNs != null ? 621355968000000000n + mtimeNs / 100n : dateTicks(file.info.mtime);
      return modified > dateTicks(item.DateLastSaved);
    },
    async getMetadata(item: BookProviderItem, context: BookProviderContext = {}) {
      const file = await locate(item, context);
      context.signal?.throwIfAborted();
      try {
        const bytes = await fileSystem.readFile(file.filename, { signal: context.signal, maxBytes: 16 * 1024 * 1024 });
        return readOpfMetadata(parseOpfDocument(bytes), { signal: context.signal, logger });
      }
      catch (error) {
        const code = failureProperty(error, 'code');
        if (code !== 'ENOENT' && code !== 'not-found') throw error;
        if (!(await fileSystem.stat(imagePathApi(file.filename).dirname(file.filename))).isDirectory()) throw error;
        return noMetadata();
      }
    }
  };
  return { id: 'book-opf', name: 'Book Open Packaging Format', providers: [provider] };
}
