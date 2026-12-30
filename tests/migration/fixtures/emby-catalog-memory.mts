import { channel } from 'node:diagnostics_channel';
import { statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { getHeapStatistics } from 'node:v8';
import { isMainThread, Worker, workerData } from 'node:worker_threads';

const intervalMs = 20;
if (isMainThread) {
  const output = dirname(process.argv[process.argv.indexOf('--output') + 1]);
  function free(folder: string) {
    const fs = statfsSync(folder, { bigint: true });
    return fs.bavail * fs.bsize;
  }
  const start = free(output), temp = free(tmpdir());
  const peak = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const sampler = new Worker(new URL(import.meta.url), { workerData: peak.buffer, execArgv: [] });
  sampler.unref();
  function sample(stage: string) {
    const { heapUsed, rss } = process.memoryUsage();
    const currentKiB = Math.ceil(rss / 1024);
    const phasePeakRssKiB = Math.max(currentKiB, Atomics.exchange(peak, 0, currentKiB));
    process.stderr.write('EXCHANGE_MEMORY ' + JSON.stringify({
      stage, heapUsed, rss, phasePeakRssKiB, intervalMs,
      // Free-space deltas include other jobs and open temporary files.
      // Workspace and temp may share a volume. Never add the two figures.
      workspaceDelta: String(start - free(output)), temporaryDelta: String(temp - free(tmpdir())),
      peakRssKiB: process.resourceUsage().maxRSS, heapLimit: getHeapStatistics().heap_size_limit,
    }) + '\n');
  }
  channel('mediamanager.emby.exchange.phase').subscribe(stage => {
    if (typeof stage !== 'string') throw new TypeError('An exchange phase must be a string');
    sample(stage);
  });
  process.once('exit', () => sample('exit'));
} else if (workerData instanceof SharedArrayBuffer) {
  // Synchronous SQLite scans block the CLI event loop. Sample the whole
  // process from a separate thread while each phase is actually running.
  const peak = new Int32Array(workerData);
  setInterval(() => {
    const rssKiB = Math.ceil(process.memoryUsage.rss() / 1024);
    let seen = Atomics.load(peak, 0);
    while (seen < rssKiB) {
      const previous = Atomics.compareExchange(peak, 0, seen, rssKiB);
      if (previous === seen) break;
      seen = previous;
    }
  }, intervalMs);
}
