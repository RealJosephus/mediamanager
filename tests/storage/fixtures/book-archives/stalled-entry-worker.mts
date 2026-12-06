import assert from 'node:assert/strict';
import { parentPort, workerData } from 'node:worker_threads';
import { openSync } from 'node:fs';
import { prepareRar4Entry } from '../../../../src/storage/rar-entry.js';

const port = parentPort;
assert.ok(port, 'The fixture is owned by a parent worker');
const { filename, size }: { filename: string; size: number } = workerData;
const fd = openSync(filename, 'r');
port.on('message', ({ ordinal }: { ordinal: number }) => {
  const derived = prepareRar4Entry(fd, size, ordinal, filename + '.entry');
  if (!derived) throw new Error('Expected an actual encrypted selected-entry spool.');
  port.postMessage({ notice: 'derived-ready' });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});
port.postMessage({ id: 0, result: {
  entries: [{ key: 'exe\\test.exe', size: 45056 }, { key: 'jpg\\test.jpg', size: 40372 }], comment: []
} });
