import { PDFDocument } from 'pdf-lib';
import { withCleanup } from '../core/operation-failure.js';
import type { BookArchiveService } from '../storage/archive-reader.js';
import { StorageError } from '../storage/errors.js';
import type { VirtualFileSystem } from '../storage/vfs.js';

const comicFormats = new Set(['cbz', 'cbr', 'cb7', 'cbt']);
const maxPdfBytes = 256 * 1024 * 1024;

export async function bookRuntimeTicks(format: string, item: { Id: string; Path: string }, resolveAccess: () => string,
  vfs: VirtualFileSystem, openArchive: BookArchiveService['openArchive'], signal?: AbortSignal) {
  if (format === 'epub') return 10_000_000n;
  if (format !== 'pdf' && !comicFormats.has(format)) return undefined;
  const access = resolveAccess();
  const before = await vfs.stat(access, { signal });
  let ticks: bigint | null;
  if (format === 'pdf') {
    ticks = await pdfRuntimeTicks(vfs, access, signal);
  } else {
    const archive = await openArchive(item, { signal, zipOnly: format === 'cbz' });
    ticks = await withCleanup(() => {
      // The reference probe counts every non-directory entry, including sidecars.
      const count = archive.entries.reduce((total, entry) => total + Number(!entry.isDirectory), 0);
      return BigInt(count) * 10_000n;
    }, [() => archive.close()], 'Book archive probe cleanup failed.');
  }
  if (before.versionReliability === 'strong' && before.version !== (await vfs.stat(access, { signal })).version) {
    throw new StorageError('version-changed', 'The book changed during its page probe.');
  }
  return ticks;
}

async function pdfRuntimeTicks(vfs: VirtualFileSystem, access: string, signal?: AbortSignal) {
  const file = await vfs.openRead(access, { signal });
  return withCleanup(async () => {
    const parts: Uint8Array[] = [];
    let length = 0;
    if (file.contentLength != null && BigInt(file.contentLength) > BigInt(maxPdfBytes)) {
      throw new StorageError('too-large', 'PDF exceeds the page probe size limit.');
    }
    for await (const part of file.stream) {
      signal?.throwIfAborted();
      length += part.byteLength;
      if (length > maxPdfBytes) throw new StorageError('too-large', 'PDF exceeds the page probe size limit.');
      parts.push(part);
    }
    const document = await PDFDocument.load(Buffer.concat(parts, length), { ignoreEncryption: true, updateMetadata: false });
    return document.isEncrypted ? null : BigInt(document.getPageCount()) * 10_000n;
  }, [() => file.close()], 'PDF probe cleanup failed.');
}
