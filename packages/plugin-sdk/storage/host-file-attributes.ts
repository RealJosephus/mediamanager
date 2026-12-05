import path from 'node:path';
import koffi from 'koffi';

interface WindowsAttributes {
  get(filename: string): number;
  set(filename: string, attributes: number): number;
  lastError(): number;
}

let api: WindowsAttributes | undefined;
const hiddenAttribute = 2, readOnlyAttribute = 1, normalAttribute = 128;
const codes = new Map([[2, 'ENOENT'], [3, 'ENOENT'], [5, 'EACCES'], [32, 'EBUSY']]);

export function setWindowsMetadataAttributes(
  filename: string, { hidden, writable = false, missingOk = false }: { hidden?: boolean; writable?: boolean; missingOk?: boolean }
) {
  if (process.platform !== 'win32') return;
  if (!api) {
    const kernel = koffi.load('kernel32.dll');
    api = {
      get: kernel.func('uint32_t __stdcall GetFileAttributesW(const char16_t *)'),
      set: kernel.func('int __stdcall SetFileAttributesW(const char16_t *, uint32_t)'),
      lastError: kernel.func('uint32_t __stdcall GetLastError()'),
    };
  }
  const target = path.toNamespacedPath(filename);
  const failure = (syscall: string, errno: number) => Object.assign(new Error(`Cannot update attributes for '${filename}'.`),
    { code: codes.get(errno) ?? 'EIO', errno, path: filename, syscall });
  const attributes = api.get(target);
  if (attributes === 0xffffffff) {
    const errno = api.lastError();
    if (missingOk && [2, 3].includes(errno)) return;
    throw failure('GetFileAttributesW', errno);
  }
  let next = hidden ? attributes | hiddenAttribute : attributes & ~hiddenAttribute;
  if (writable) next &= ~readOnlyAttribute;
  next = (next & ~normalAttribute) || normalAttribute;
  if (next !== attributes && !api.set(target, next)) throw failure('SetFileAttributesW', api.lastError());
}
