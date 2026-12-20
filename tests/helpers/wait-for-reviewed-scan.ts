import { on } from 'node:events';
import { refreshLibraryTaskId } from '../../src/tasks/index.js';

export async function waitForTaskCompletion(tasks: NodeJS.EventEmitter, id: string, options?: { signal?: AbortSignal }) {
  for await (const event of on(tasks, 'completed', options)) {
    if (event[0].Result?.Id === id) return event;
  }
}

export function waitForLibraryScan(tasks: NodeJS.EventEmitter, options?: { signal?: AbortSignal }) {
  return waitForTaskCompletion(tasks, refreshLibraryTaskId, options);
}
