import type { TestRuntime } from './runtime.ts';
import assert from 'node:assert/strict';
import { refreshLibraryTaskId } from '../../src/tasks/refresh-library-task.js';
import { errorObservation } from './error-observation.ts';

export async function prepareCollectionFixture(runtime: Pick<TestRuntime, 'tasks' | 'metadata' | 'collections' | 'plugins'>, report: { scheduledScans: Array<{ id: string; status: string; } & { error?: ReturnType<typeof errorObservation>; result?: unknown; }>; setup: string[]; drains: Array<{ stage: string; status: string; } & { collection?: string; metadata?: string; saver?: string; queuedRefreshes?: unknown; }> }) {
  const { tasks, collections, metadata } = runtime;
  assert.ok(collections && metadata);
  // Keep the real scan, metadata queue and saver, without contacting TMDB for synthetic collections.
  await runtime.plugins.setEnabled('tmdb', false);
  assert.equal(runtime.plugins.get('tmdb').enabled, false);
  const monitor = collections.monitor;
  assert.ok('close' in monitor && typeof monitor.close === 'function');
  const queueScheduled = tasks.queueScheduled;
  const scheduled: Array<ReturnType<typeof tasks.queueScheduled>> = [];
  const scanAdmitted = Promise.withResolvers<void>();
  tasks.queueScheduled = function (id, ...args) {
    assert.ok(typeof id === 'string');
    const initialRecord = { id, status: 'admitted' };
    const record: typeof initialRecord & { error?: ReturnType<typeof errorObservation>; result?: unknown } = initialRecord;
    report.scheduledScans.push(record);
    let completion: ReturnType<typeof queueScheduled>;
    try { completion = queueScheduled.call(this, id, ...args); }
    catch (error) { record.status = 'failed'; record.error = errorObservation(error); throw error; }
    const observed = completion.then(result => {
      record.status = 'completed'; record.result = result; return result;
    }, (error: unknown) => {
      record.status = 'failed'; record.error = errorObservation(error); throw error;
    });
    scheduled.push(observed);
    // Setup may fail before joining the observer; the task manager still owns the scan.
    void observed.catch(() => {});
    if (id === refreshLibraryTaskId) scanAdmitted.resolve();
    return completion;
  };

  let timer: NodeJS.Timeout | undefined;
  try {
    // The first virtual folder schedules a full scan outside Collection's queue.
    // Complete it before creating any members that could race its refreshes.
    assert.ok(await collections.getCollectionsFolder(true));
    await Promise.race([scanAdmitted.promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('The initial Collections library scan was not admitted.')), 15000);
    })]);
    for (const completion of scheduled) {
      assert.equal((await completion).Status, 'Completed', 'The real fixture setup scan must finish before member mutations.');
    }
    report.setup.push('initial-scans-completed');
    await monitor.close(); report.setup.push('monitor-closed');
    await tasks.close(); report.setup.push('scheduled-tasks-closed');
  } finally {
    clearTimeout(timer);
    tasks.queueScheduled = queueScheduled;
  }

  const drain = async (stage: string) => {
    const initialRecord = { stage, status: 'running' };
    const record: typeof initialRecord & {
      collection?: string;
      metadata?: string;
      saver?: string;
      queuedRefreshes?: unknown;
    } = initialRecord; report.drains.push(record);
    await collections.drainForItem(); record.collection = 'completed';
    await metadata.drain(); record.metadata = 'completed';
    await metadata.saver.drain(); record.saver = 'completed';
    record.queuedRefreshes = [...metadata.getRefreshQueue()];
    assert.deepEqual(record.queuedRefreshes, []);
    record.status = 'completed';
  };
  await drain('setup-producers-closed');
  return drain;
}
