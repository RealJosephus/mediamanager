import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { createWebServerFixture } from '../../web-fixture.ts';

export const id = 'a4a95c645f2c48728cf66c4ca3ba578f';
export const name = 'Verify archive integrity';
export const endpoint = '/ScheduledTasks/' + id;
export const execution = '/ScheduledTasks/Running/' + id;
export const triggers = endpoint + '/Triggers';

export interface Task {
  Id: string; Name: string; State: string; CurrentProgressPercentage?: number;
  LastExecutionResult?: { Status: string };
}

export async function installArchiveTask(server: Awaited<ReturnType<typeof createWebServerFixture>>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'web-task-'));
  try {
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({
      name: 'web-task', version: '1.0.0', license: 'GPL-3.0-only', type: 'module',
      dependencies: { '@mediamanager/plugin-sdk': '0.1.0' },
      mediamanager: { id: 'web-task', name: 'Archive integrity', entry: 'index.js' },
    }));
    await writeFile(path.join(directory, 'index.js'), [
      'import { setTimeout as delay } from "node:timers/promises";',
      'import { ScheduledTaskWorker } from "@mediamanager/plugin-sdk/tasks/refresh-library-task";',
      'export async function activate(context) {',
      '  await context.register("task", { create: options => new ScheduledTaskWorker({',
      '    ...options, definition: ' + JSON.stringify({
        id, name, key: 'VerifyArchive', category: 'Maintenance', description: 'Verify archive contents.', defaultTriggers: [],
      }) + ',',
      '    async run({ signal, reportProgress }) {',
      '      for (let attempt = 0; attempt < 240; attempt++) {',
      '        reportProgress(37);',
      '        await delay(250, undefined, { signal });',
      '      }',
      '    }',
      '  }) });',
      '}',
    ].join('\n'));
    assert.equal((await server.application.plugins.install(directory)).status, 'active');
  } finally { await rm(directory, { recursive: true, force: true }); }
}
