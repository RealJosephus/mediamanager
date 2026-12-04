import { lstat } from 'node:fs/promises';
import { endianness } from 'node:os';
import path from 'node:path';
import { getSystemErrorName } from 'node:util';
import koffi from 'koffi';

const second = 1_000_000_000n;
const millisecond = 1_000_000n;
const linux32 = process.platform === 'linux' && koffi.sizeof('long') === 4;
const windowsEpochTicks = 116_444_736_000_000_000n;
const windowsCodes = new Map([[2, 'ENOENT'], [3, 'ENOENT'], [5, 'EACCES'], [32, 'EBUSY'], [87, 'EINVAL']]);
let setTimes, readStatx;

function nativeFailure(filename, syscall, code, errno) {
  return Object.assign(new Error(`${code}: cannot set times on '${filename}'.`), { code, errno, syscall, path: filename });
}

function bindPosix() {
  const library = koffi.load(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : null);
  let time64;
  if (linux32) {
    const dlsym = library.func('void *dlsym(void *handle, const char *name)');
    time64 = ['__futimens_time64', '__futimens64'].find(symbol => dlsym(null, symbol));
  }
  const time32 = linux32 && !time64;
  let layout = { tv_sec: 'long', tv_nsec: 'long' };
  if (time64) {
    // Both time64 ABIs keep a 32-bit nanosecond field in an eight-byte slot.
    layout = endianness() === 'BE' ? { tv_sec: 'int64_t', padding: 'int32_t', tv_nsec: 'long' }
      : { tv_sec: 'int64_t', tv_nsec: 'long', padding: 'int32_t' };
  }
  const timespec = koffi.struct(layout);
  const futimens = library.func(time64 ?? 'futimens', 'int', ['int', koffi.pointer(timespec)]);
  const asTimespec = value => {
    const tv_nsec = (value % second + second) % second;
    const tv_sec = (value - tv_nsec) / second;
    if (time32 && (tv_sec < -2147483648n || tv_sec > 2147483647n)) {
      throw new RangeError('Local file timestamp is outside the 32-bit time range.');
    }
    return time64 ? { tv_sec, tv_nsec, padding: 0 } : { tv_sec, tv_nsec };
  };
  return (fd, filename, accessed, modified) => new Promise((resolve, reject) => {
    futimens.async(fd, [asTimespec(accessed), asTimespec(modified)], (error, status) => {
      if (error) return reject(error);
      if (status === 0) return resolve();
      const errno = -koffi.errno();
      reject(nativeFailure(filename, 'futimens', errno < 0 ? getSystemErrorName(errno) : 'EIO', errno));
    });
  });
}

function bindStatx() {
  const library = koffi.load(null);
  const dlsym = library.func('void *dlsym(void *handle, const char *name)');
  if (!dlsym(null, 'statx')) return null;
  const statx = library.func('int statx(int dirfd, const char *name, int flags, unsigned int mask, void *result)');
  const currentDirectory = -100, noFollow = 0x100, emptyPath = 0x1000, basicAndBirthTime = 0xfff;
  return (filename, fd) => new Promise((resolve, reject) => {
    const bytes = Buffer.alloc(256);
    statx.async(fd ?? currentDirectory, filename, fd === undefined ? noFollow : emptyPath, basicAndBirthTime, bytes, (error, status) => {
      if (error) return reject(error);
      if (status === 0) return resolve(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      const errno = -koffi.errno();
      const code = errno < 0 ? getSystemErrorName(errno) : 'EIO';
      if (code === 'ENOSYS' || code === 'ENOTSUP') return resolve(null);
      reject(Object.assign(new Error(`${code}: cannot read local file timestamps.`), { code, errno, syscall: 'statx', path: filename }));
    });
  });
}

// libuv's 32-bit stat ABI uses signed long seconds. The Linux statx layout uses 64-bit seconds.
async function restoreStatTimes(info, filename, fd) {
  if (!linux32 || !info) return info;
  if (readStatx === undefined) readStatx = bindStatx();
  const data = await readStatx?.(filename, fd);
  if (!data) return info;

  const littleEndian = endianness() === 'LE', bigint = info.mtimeNs !== undefined;
  const mask = data.getUint32(0, littleEndian);
  const changed = () => Object.assign(new Error('The local file changed while reading its timestamps.'), { code: 'EAGAIN', path: filename });
  for (const [field, bit, offset, wide] of [['mode', 2, 28, false], ['ino', 0x100, 32, true], ['size', 0x200, 40, true]]) {
    if (!(mask & bit)) continue;
    const value = wide ? data.getBigUint64(offset, littleEndian) : BigInt(data.getUint16(offset, littleEndian));
    if (info[field] !== (bigint ? value : Number(value))) throw changed();
  }
  const clockFields = [['atime', 0x20, 64], ['birthtime', 0x800, 80], ['ctime', 0x80, 96], ['mtime', 0x40, 112]];
  for (const [field, bit, offset] of clockFields) {
    if (!(mask & bit)) continue;
    const seconds = data.getBigInt64(offset, littleEndian), fraction = BigInt(data.getUint32(offset + 8, littleEndian));
    const value = seconds * second + fraction;
    if (bigint) {
      const prior = info[field + 'Ns'];
      if ((field === 'mtime' || field === 'ctime') && prior !== value && prior !== BigInt.asIntN(32, seconds) * second + fraction) {
        throw changed();
      }
      info[field + 'Ns'] = value;
    }
    info[field + 'Ms'] = bigint ? value / millisecond : Number(value) / Number(millisecond);
    info[field] = new Date(Number(value / millisecond));
  }
  return info;
}

export async function lstatHostFile(filename, options) {
  return restoreStatTimes(await lstat(filename, options), filename);
}

export async function statHostFileHandle(file, options) {
  return restoreStatTimes(await file.stat(options), '', file.fd);
}

function bindWindows() {
  const library = koffi.load('kernel32.dll');
  const createFile = library.func('intptr_t __stdcall CreateFileW(const char16_t *, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)');
  const fileTime = koffi.struct({ low: 'uint32_t', high: 'uint32_t' });
  const timePointer = koffi.pointer(fileTime);
  const setFileTime = library.func('__stdcall', 'SetFileTime', 'int', ['intptr_t', timePointer, timePointer, timePointer]);
  const closeHandle = library.func('int __stdcall CloseHandle(intptr_t)');
  const lastError = library.func('uint32_t __stdcall GetLastError()');
  const openExisting = 3, shareReadWriteDelete = 7, writeAttributes = 0x100, openReparsePoint = 0x00200000;
  const backupSemantics = 0x02000000; // Permit opening directory handles as well as files.
  const asFileTime = nanoseconds => {
    const remainder = (nanoseconds % 100n + 100n) % 100n;
    const ticks = (nanoseconds - remainder) / 100n + windowsEpochTicks;
    if (ticks < 0n || ticks >= (1n << 63n)) throw new RangeError('Local file timestamp is outside the Windows range.');
    return { low: Number(ticks & 0xffffffffn), high: Number(ticks >> 32n) };
  };
  const call = (method, args, filename, failed = result => !result) => new Promise((resolve, reject) => {
    method.async(...args, (error, result) => {
      if (error) return reject(error);
      if (!failed(result)) return resolve(result);
      const errno = lastError();
      reject(nativeFailure(filename, method.name, windowsCodes.get(errno) ?? 'EIO', errno));
    });
  });
  return async (_fd, filename, accessed, modified) => {
    const times = [asFileTime(accessed), asFileTime(modified)];
    const handle = await call(createFile, [path.toNamespacedPath(filename), writeAttributes, shareReadWriteDelete,
      null, openExisting, openReparsePoint | backupSemantics, 0], filename, result => result === -1 || result === -1n);
    let failure;
    try { await call(setFileTime, [handle, null, ...times], filename); }
    catch (error) { failure = error; }
    try { await call(closeHandle, [handle], filename); }
    catch (error) {
      if (failure) throw new AggregateError([failure, error], failure.message, { cause: failure });
      throw error;
    }
    if (failure) throw failure;
  };
}

// The SDK timestamps have 100 ns resolution. A JavaScript Date or a double
// containing absolute Unix seconds can discard part of that value.
export async function setHostFileTimes(fd, filename, modified, accessed = BigInt(Date.now()) * 1_000_000n) {
  setTimes ??= process.platform === 'win32' ? bindWindows() : bindPosix();
  return setTimes(fd, filename, accessed, modified);
}
