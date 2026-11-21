import path from 'node:path';
import { getSystemErrorName } from 'node:util';
import { MessageChannel, Worker } from 'node:worker_threads';
import koffi from 'koffi';
import type { LinuxRenameReply, LinuxRenameRequest, LinuxRenameWorkerData } from './linux-rename-worker.js';

type RenameCompletion = (error?: unknown, code?: string, errno?: number) => void;
type Rename = (source: string, target: string, complete: RenameCompletion) => void;
const windowsCodes = new Map([
  [2, 'ENOENT'], [3, 'ENOENT'], [5, 'EACCES'], [17, 'EXDEV'], [32, 'EBUSY'],
  [80, 'EEXIST'], [145, 'ENOTEMPTY'], [183, 'EEXIST'], [267, 'ENOTDIR'],
]);
let rename: Rename | undefined;

function unixFailure(errno: number | undefined, complete: RenameCompletion) {
  const number = -(errno ?? Number.NaN);
  complete(null, number < 0 ? getSystemErrorName(number) : 'EIO', number);
}

function bindLinuxRename(): Rename {
  const library = koffi.load(null);
  const dlsym: (handle: null, name: string) => unknown = library.func('void *dlsym(void *handle, const char *name)');
  const currentDirectory = -100, renameNoReplace = 1;
  if (dlsym(null, 'renameat2')) {
    const move = library.func('int renameat2(int fromDir, const char *from, int toDir, const char *to, unsigned int flags)');
    return (source, target, complete) => move.async(currentDirectory, source, currentDirectory, target, renameNoReplace,
      (error: unknown, status: number) => error || status === 0 ? complete(error) : unixFailure(koffi.errno(), complete));
  }

  // Linux UAPI syscall tables for the architectures with Koffi Linux builds.
  const numbers: Readonly<Partial<Record<NodeJS.Architecture, number>>> = {
    arm: 382, arm64: 276, ia32: 353, loong64: 276, ppc64: 357, riscv64: 276, x64: 316
  };
  const number = numbers[process.arch];
  if (number === undefined) throw Object.assign(new Error(`Exclusive rename is unavailable on Linux ${process.arch}.`), { code: 'ENOSYS' });
  let worker: Worker | undefined;
  return (source, target, complete) => {
    if (!worker) {
      const current = new Worker(new URL('./linux-rename-worker.js', import.meta.url), { workerData: { number, currentDirectory, renameNoReplace } satisfies LinuxRenameWorkerData });
      const retire = () => { if (worker === current) worker = undefined; };
      current.once('error', retire);
      current.once('exit', retire);
      current.unref();
      worker = current;
    }
    const { port1: reply, port2: channel } = new MessageChannel();
    const lost = () => complete(new Error('The Linux exclusive rename worker stopped before returning a result.'));
    const close = () => { reply.off('close', lost); reply.close(); };
    reply.once('close', lost);
    reply.once('message', ({ error, status, errno }: LinuxRenameReply) => {
      close();
      if (error || status === 0) complete(error);
      else unixFailure(errno, complete);
    });
    reply.ref();
    try { worker.postMessage({ source, target, channel } satisfies LinuxRenameRequest, [channel]); }
    catch (error) { close(); channel.close(); complete(error); }
  };
}

function bindRename(): Rename {
  if (process.platform === 'win32') {
    const library = koffi.load('kernel32.dll');
    const move = library.func('int __stdcall MoveFileExW(const char16_t *from, const char16_t *to, uint32_t flags)');
    const lastError: () => number = library.func('uint32_t __stdcall GetLastError()');
    return (source, target, complete) => move.async(path.toNamespacedPath(source), path.toNamespacedPath(target), 0, (error: unknown, moved: number) => {
      if (error || moved) return complete(error);
      const errno = lastError();
      complete(null, windowsCodes.get(errno) ?? 'EIO', errno);
    });
  }
  if (process.platform === 'darwin') {
    const move = koffi.load('/usr/lib/libSystem.B.dylib').func('int renamex_np(const char *from, const char *to, unsigned int flags)');
    const renameExcl = 0x4;
    return (source, target, complete) => move.async(source, target, renameExcl,
      (error: unknown, status: number) => error || status === 0 ? complete(error) : unixFailure(koffi.errno(), complete));
  }
  if (process.platform === 'linux') return bindLinuxRename();
  throw new Error('Exclusive file rename is unavailable on this platform.');
}

/** Move a file or directory in one filesystem operation, failing on an existing target. */
export function renameExclusive(source: string, destination: string) {
  return new Promise<void>((resolve, reject) => {
    rename ??= bindRename();
    rename(source, destination, (error, code, errno) => {
      if (error) reject(error);
      else if (code) reject(Object.assign(new Error(`${code}: cannot rename '${source}' to '${destination}'.`), {
        code, errno, syscall: 'rename', path: source, dest: destination,
      }));
      else resolve();
    });
  });
}
