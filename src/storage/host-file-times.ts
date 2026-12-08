import { lstat } from 'node:fs/promises';
import type { BigIntStats, StatOptions, Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { endianness } from 'node:os';
import path from 'node:path';
import { getSystemErrorName } from 'node:util';
import koffi from 'koffi';

const second = 1_000_000_000n;
const millisecond = 1_000_000n;
const linux32 = process.platform === 'linux' && koffi.sizeof('long') === 4;
const windowsEpochTicks = 116_444_736_000_000_000n;
const windowsCodes = new Map([[2, 'ENOENT'], [3, 'ENOENT'], [5, 'EACCES'], [32, 'EBUSY'], [87, 'EINVAL']]);
type SetTimes = (fd: number | undefined, filename: string, accessed: bigint, modified: bigint) => Promise<void>;
type ReadStatx = (filename: string, fd?: number) => Promise<DataView | null>;
interface NativeAsyncFunction<Args extends unknown[], Result> {
  readonly name: string;
  async(...args: [...Args, (error: unknown, result: Result) => void]): void;
}
let setTimes: SetTimes | undefined;
let readStatx: ReadStatx | null | undefined;

function nativeFailure(filename: string, syscall: string, code: string, errno: number) {
  return Object.assign(new Error(`${code}: cannot set times on '${filename}'.`), { code, errno, syscall, path: filename });
}

function bindPosix(): SetTimes {
  const library = koffi.load(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : null);
  let time64: string | undefined;
  if (linux32) {
    const dlsym: (handle: null, name: string) => unknown = library.func('void *dlsym(void *handle, const char *name)');
    time64 = ['__futimens_time64', '__futimens64'].find(symbol => dlsym(null, symbol));
  }
  const time32 = linux32 && !time64;
  let layout: Record<string, string> = { tv_sec: 'long', tv_nsec: 'long' };
  if (time64) {
    // Both time64 ABIs keep a 32-bit nanosecond field in an eight-byte slot.
    layout = endianness() === 'BE' ? { tv_sec: 'int64_t', padding: 'int32_t', tv_nsec: 'long' }
      : { tv_sec: 'int64_t', tv_nsec: 'long', padding: 'int32_t' };
  }
  const timespec = koffi.struct(layout);
  const futimens = library.func(time64 ?? 'futimens', 'int', ['int', koffi.pointer(timespec)]);
  const asTimespec = (value: bigint) => {
    const tv_nsec = (value % second + second) % second;
    const tv_sec = (value - tv_nsec) / second;
    if (time32 && (tv_sec < -2147483648n || tv_sec > 2147483647n)) {
      throw new RangeError('Local file timestamp is outside the 32-bit time range.');
    }
    return time64 ? { tv_sec, tv_nsec, padding: 0 } : { tv_sec, tv_nsec };
  };
  return (fd, filename, accessed, modified) => new Promise<void>((resolve, reject) => {
    futimens.async(fd, [asTimespec(accessed), asTimespec(modified)], (error: unknown, status: number) => {
      if (error) return reject(error);
      if (status === 0) return resolve();
      const errno = -koffi.errno();
      reject(nativeFailure(filename, 'futimens', errno < 0 ? getSystemErrorName(errno) : 'EIO', errno));
    });
  });
}

function bindStatx(): ReadStatx | null {
  const library = koffi.load(null);
  const dlsym: (handle: null, name: string) => unknown = library.func('void *dlsym(void *handle, const char *name)');
  if (!dlsym(null, 'statx')) return null;
  const statx = library.func('int statx(int dirfd, const char *name, int flags, unsigned int mask, void *result)');
  const currentDirectory = -100, noFollow = 0x100, emptyPath = 0x1000, basicAndBirthTime = 0xfff;
  return (filename, fd) => new Promise<DataView | null>((resolve, reject) => {
    const bytes = Buffer.alloc(256);
    statx.async(fd ?? currentDirectory, filename, fd === undefined ? noFollow : emptyPath, basicAndBirthTime, bytes, (error: unknown, status: number) => {
      if (error) return reject(error);
      if (status === 0) return resolve(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      const errno = -koffi.errno();
      const code = errno < 0 ? getSystemErrorName(errno) : 'EIO';
      if (code === 'ENOSYS' || code === 'ENOTSUP' || code === 'EPERM') return resolve(null);
      reject(Object.assign(new Error(`${code}: cannot read local file timestamps.`), { code, errno, syscall: 'statx', path: filename }));
    });
  });
}

// libuv's 32-bit stat ABI uses signed long seconds. The Linux statx layout uses 64-bit seconds.
async function restoreStatTimes<T extends Stats | BigIntStats>(info: T, filename: string, fd?: number): Promise<T> {
  if (!linux32 || !info) return info;
  if (readStatx === undefined) readStatx = bindStatx();
  const data = await readStatx?.(filename, fd);
  if (!data) return info;

  const littleEndian = endianness() === 'LE', bigint = 'mtimeNs' in info && info.mtimeNs !== undefined;
  const mask = data.getUint32(0, littleEndian);
  const changed = () => Object.assign(new Error('The local file changed while reading its timestamps.'), { code: 'EAGAIN', path: filename });
  for (const [field, bits, offset, wide] of [['mode', 3, 28, false], ['ino', 0x100, 32, true], ['size', 0x200, 40, true]] as const) {
    if ((mask & bits) !== bits) continue;
    const value = wide ? data.getBigUint64(offset, littleEndian) : BigInt(data.getUint16(offset, littleEndian));
    if (info[field] !== (bigint ? value : Number(value))) throw changed();
  }
  const clockFields = [['atime', 0x20, 64], ['birthtime', 0x800, 80], ['ctime', 0x80, 96], ['mtime', 0x40, 112]] as const;
  for (const [field, bit, offset] of clockFields) {
    if (!(mask & bit)) continue;
    const seconds = data.getBigInt64(offset, littleEndian), fraction = BigInt(data.getUint32(offset + 8, littleEndian));
    const value = seconds * second + fraction;
    if (bigint) {
      const prior = info[`${field}Ns`];
      if ((field === 'mtime' || field === 'ctime') && prior !== value && prior !== BigInt.asIntN(32, seconds) * second + fraction) {
        throw changed();
      }
      info[`${field}Ns`] = value;
      info[`${field}Ms`] = value / millisecond;
    } else {
      info[`${field}Ms`] = Number(value) / Number(millisecond);
    }
    info[field] = new Date(Number(value / millisecond));
  }
  return info;
}

type FileStatOptions = StatOptions & { signal?: AbortSignal };

export function lstatHostFile(filename: string, options: FileStatOptions & { bigint: true }): Promise<BigIntStats>;
export function lstatHostFile(filename: string, options?: FileStatOptions & { bigint?: false }): Promise<Stats>;
export function lstatHostFile(filename: string, options?: FileStatOptions): Promise<Stats | BigIntStats>;
export async function lstatHostFile(filename: string, options?: FileStatOptions) {
  return restoreStatTimes(await lstat(filename, options), filename);
}

export function statHostFileHandle(file: FileHandle, options: StatOptions & { bigint: true }): Promise<BigIntStats>;
export function statHostFileHandle(file: FileHandle, options?: StatOptions & { bigint?: false }): Promise<Stats>;
export function statHostFileHandle(file: FileHandle, options?: StatOptions): Promise<Stats | BigIntStats>;
export async function statHostFileHandle(file: FileHandle, options?: StatOptions) {
  return restoreStatTimes(await file.stat(options), '', file.fd);
}

function bindWindows(): SetTimes {
  const library = koffi.load('kernel32.dll');
  type Handle = number | bigint;
  type WinFileTime = { low: number; high: number };
  const createFile: NativeAsyncFunction<[string, number, number, null, number, number, number], Handle> =
    library.func('intptr_t __stdcall CreateFileW(const char16_t *, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)');
  const fileTime = koffi.struct({ low: 'uint32_t', high: 'uint32_t' });
  const timePointer = koffi.pointer(fileTime);
  const setFileTime: NativeAsyncFunction<[Handle, null, WinFileTime, WinFileTime], number> =
    library.func('__stdcall', 'SetFileTime', 'int', ['intptr_t', timePointer, timePointer, timePointer]);
  const closeHandle: NativeAsyncFunction<[Handle], number> = library.func('int __stdcall CloseHandle(intptr_t)');
  const lastError: () => number = library.func('uint32_t __stdcall GetLastError()');
  const openExisting = 3, shareReadWriteDelete = 7, writeAttributes = 0x100, openReparsePoint = 0x00200000;
  const backupSemantics = 0x02000000; // Permit opening directory handles as well as files.
  const asFileTime = (nanoseconds: bigint): WinFileTime => {
    const remainder = (nanoseconds % 100n + 100n) % 100n;
    const ticks = (nanoseconds - remainder) / 100n + windowsEpochTicks;
    if (ticks < 0n || ticks >= (1n << 63n)) throw new RangeError('Local file timestamp is outside the Windows range.');
    return { low: Number(ticks & 0xffffffffn), high: Number(ticks >> 32n) };
  };
  const call = <Args extends unknown[], Result>(
    method: NativeAsyncFunction<Args, Result>, args: Args, filename: string, failed: (result: Result) => boolean = result => !result
  ) => new Promise<Result>((resolve, reject) => {
    method.async(...args, (error, result) => {
      if (error) return reject(error);
      if (!failed(result)) return resolve(result);
      const errno = lastError();
      reject(nativeFailure(filename, method.name, windowsCodes.get(errno) ?? 'EIO', errno));
    });
  });
  return async (_fd, filename, accessed, modified) => {
    const times = [asFileTime(accessed), asFileTime(modified)] as const;
    const handle = await call(createFile, [path.toNamespacedPath(filename), writeAttributes, shareReadWriteDelete,
      null, openExisting, openReparsePoint | backupSemantics, 0], filename, result => result === -1 || result === -1n);
    let failure: unknown;
    try { await call(setFileTime, [handle, null, ...times], filename); }
    catch (error) { failure = error; }
    try { await call(closeHandle, [handle], filename); }
    catch (error) {
      if (failure) throw new AggregateError([failure, error], failure instanceof Error ? failure.message : undefined, { cause: failure });
      throw error;
    }
    if (failure) throw failure;
  };
}

// The SDK timestamps have 100 ns resolution. A JavaScript Date or a double
// containing absolute Unix seconds can discard part of that value.
export async function setHostFileTimes(fd: number | undefined, filename: string, modified: bigint, accessed = BigInt(Date.now()) * 1_000_000n) {
  setTimes ??= process.platform === 'win32' ? bindWindows() : bindPosix();
  return setTimes(fd, filename, accessed, modified);
}
