import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { workerData } from 'node:worker_threads';

const faults = new Int32Array(workerData.faults);
const read = fs.readSync, unlink = fs.unlinkSync;
fs.readSync = function (...args: [number, NodeJS.ArrayBufferView, fs.ReadOptions?]
  | [number, NodeJS.ArrayBufferView, number, number, fs.ReadPosition | null]) {
  const [fd, bytes, options, length, position] = args;
  if (!Buffer.isBuffer(bytes) && length === 65536 && Atomics.exchange(faults, 0, 0)) {
    throw Object.assign(new Error('Source read interrupted'), { code: 'EIO' });
  }
  return typeof options === 'number' ? read(fd, bytes, options, length!, position!) : read(fd, bytes, options);
};
fs.unlinkSync = function (filename) {
  unlink(filename);
  if (filename === workerData.filename + '.entry' && Atomics.exchange(faults, 1, 0)) {
    throw Object.assign(new Error('Derived file cleanup interrupted'), { code: 'EBUSY' });
  }
};
syncBuiltinESMExports();
await import('../../../../src/storage/archive-worker.js');
