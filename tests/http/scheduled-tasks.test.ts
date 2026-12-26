import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { ScheduledTaskWorker, type ScheduledTaskResult } from '../../src/tasks/refresh-library-task.js';
import { ScheduledTaskManager } from '../../src/tasks/scheduled-task-manager.js';
import { MediaSegmentExtractionTaskWorker, RefreshChannelsTaskWorker, refreshChannelsTaskId, segmentExtractionTaskId } from '../../src/tasks/provider-tasks.js';
import { createTestApplication } from '../helpers/application.ts';

const taskId = '7738148ffcd07979c7ceb148e06b3aed';
const task = Object.freeze({
  Name: 'Scan Media Library',
  State: 'Idle',
  Id: taskId,
  Triggers: [{ Type: 'IntervalTrigger' as const, IntervalTicks: 432000000000n }],
  Description: 'Scans your media library for new files and refreshes metadata.',
  Category: 'Library',
  IsHidden: false,
  Key: 'RefreshLibrary'
});

async function fixture({ tasks, administrator = true, onError = () => {} }: { tasks?: ScheduledTaskManager; administrator?: boolean; onError?: (error: unknown) => unknown } = {}) {
  const application = await createTestApplication({
    configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true },
    authentication: {
      async authenticate() { return { IsAuthenticated: true, IsAdministrator: administrator }; },
      authorize(auth, { policy }) {
        assert.equal(policy, 'RequiresElevation');
        if (!auth.IsAdministrator) throw Object.assign(new Error('Forbidden'), { status: 403 });
      }
    },
    tasks,
    onError
  });
  await new Promise<void>(resolve => application.server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${listeningPort(application.server)}`,
    close: () => new Promise<void>((resolve, reject) => application.server.close(error => error ? reject(error) : resolve()))
  };
}

test('the dashboard runs active segment providers and changes channel task visibility with the inventory', async () => {
  const manager = new ScheduledTaskManager();
  const application = await fixture({ tasks: manager });
  let channelsInstalled = false, channelRuns = 0;
  const calls: string[] = [], progress: number[] = [];
  try {
    await manager.register({ create: options => new MediaSegmentExtractionTaskWorker({ ...options, providers: () => [
      { name: 'Existing segments only' },
      { name: 'Chapters', extractMissing({ reportProgress }) { calls.push('chapters'); reportProgress(50); } },
      { name: 'Credits', extractMissing({ reportProgress }) { calls.push('credits'); reportProgress(50); } },
    ] }) });
    await manager.register({ create: options => new RefreshChannelsTaskWorker({ ...options, channels: {
      hasProviders: () => channelsInstalled,
      async refreshChannels({ signal }) { signal.throwIfAborted(); channelRuns++; },
    } }) });
    const url = application.origin + '/ScheduledTasks/';
    const scan = await (await fetch(url + segmentExtractionTaskId)).json();
    assert.equal(scan.Key, 'TaskExtractMediaSegments');
    assert.equal(scan.Name, 'Media Segment Scan');
    assert.equal(scan.Category, 'Library');
    assert.deepEqual(scan.Triggers, [{ Type: 'IntervalTrigger', IntervalTicks: 432000000000 }]);
    manager.on('progress', event => { if (event.Progress != null) progress.push(event.Progress); });
    const completed = once(manager, 'completed');
    assert.equal((await fetch(url + 'Running/' + segmentExtractionTaskId, { method: 'POST' })).status, 204);
    assert.equal((await completed)[0].Result.Status, 'Completed');
    assert.deepEqual(calls, ['chapters', 'credits']);
    assert.ok(progress.includes(25) && progress.includes(75) && progress.includes(100));
    const channel = await manager.get(refreshChannelsTaskId);
    assert.equal(channel?.Key, 'RefreshInternetChannels');
    assert.equal(channel?.IsHidden, true);
    assert.deepEqual(channel?.Triggers, [{ Type: 'IntervalTrigger', IntervalTicks: 864000000000n }]);
    assert.ok(!(await manager.list({ isHidden: false })).some(item => item.Id === refreshChannelsTaskId));
    channelsInstalled = true;
    assert.equal((await manager.get(refreshChannelsTaskId))?.IsHidden, false);
    await manager.execute(refreshChannelsTaskId);
    assert.equal(channelRuns, 1);
  } finally { await application.close(); await manager.close(); }
});

test('scheduled task routes expose complete task DTOs and bind native filters', async () => {
  const filters: unknown[] = [];
  const manager = {
    async list(options?: Parameters<ScheduledTaskManager['list']>[0]) { filters.push(options); return [task]; },
    has(id: string) { return id.toLowerCase() === taskId; },
    async get(id: string) { return id.toLowerCase() === taskId ? task : null; },
    execute() { throw new Error('Unexpected start'); },
    cancel() { throw new Error('Unexpected cancel'); }
  };
  const application = await fixture({ tasks: testDouble<ScheduledTaskManager>(manager) });
  try {
    const listed = await fetch(`${application.origin}/ScheduledTasks?isHidden=false&isEnabled=true`);
    assert.equal(listed.status, 200);
    assert.deepEqual(await listed.json(), [{ ...task, Triggers: [{ Type: 'IntervalTrigger', IntervalTicks: 432000000000 }] }]);
    assert.deepEqual(filters, [{ isHidden: false, isEnabled: true }]);

    const found = await fetch(`${application.origin}/ScheduledTasks/${taskId.toUpperCase()}`);
    assert.equal(found.status, 200);
    assert.deepEqual(await found.json(), { ...task, Triggers: [{ Type: 'IntervalTrigger', IntervalTicks: 432000000000 }] });
    assert.equal((await fetch(`${application.origin}/ScheduledTasks/missing`)).status, 404);
    assert.equal((await fetch(`${application.origin}/ScheduledTasks?isHidden=invalid`)).status, 400);
  } finally {
    await application.close();
  }
});

test('one reviewed task permits a single trigger replacement and distinguishes adjacent Int64 limits', async () => {
  const manager = new ScheduledTaskManager();
  const application = await fixture({ tasks: manager });
  const url = application.origin + '/ScheduledTasks/' + taskId;
  const save = (tag: string, value: bigint) => fetch(url + '/Triggers', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'If-Match': tag },
    body: '[{"Type":"StartupTrigger","MaxRuntimeTicks":' + value + '}]',
  });
  try {
    await manager.initialize();
    const first = await fetch(url);
    const tag = first.headers.get('etag');
    assert.ok(tag);
    assert.equal((await first.json()).Id, taskId);
    assert.equal((await fetch(url, { headers: { 'If-None-Match': tag } })).status, 304);
    const limits = [9223372036854775806n, 9223372036854775807n] as const;
    const results = await Promise.all(limits.map(limit => save(tag, limit)));
    assert.deepEqual(results.map(result => result.status).sort(), [204, 412]);
    const winner = results[0]!.status === 204 ? 0 : 1;
    const current = await fetch(url);
    const currentTag = current.headers.get('etag');
    assert.ok(currentTag && currentTag !== tag);
    assert.ok((await current.text()).includes('"MaxRuntimeTicks":' + limits[winner]));
    const next = limits[winner === 0 ? 1 : 0];
    assert.equal((await save('W/' + currentTag, next)).status, 412);
    assert.deepEqual((await manager.get(taskId))!.Triggers, [{ Type: 'StartupTrigger', MaxRuntimeTicks: limits[winner] }]);
    assert.equal((await save(currentTag, next)).status, 204);
    const latest = await fetch(url);
    assert.notEqual(latest.headers.get('etag'), currentTag);
    assert.ok((await latest.text()).includes('"MaxRuntimeTicks":' + next));
    assert.equal((await save(currentTag, limits[winner])).status, 412);
  } finally {
    await application.close();
    await manager.close();
  }
});

test('execution reviews survive progress but cannot start or cancel another run of the same task', { timeout: 20000 }, async () => {
  const manager = new ScheduledTaskManager();
  const application = await fixture({ tasks: manager });
  const id = 'a447b4ddefc44e86b34cad6812933dfe';
  const started = [Promise.withResolvers<(percent: number) => boolean>(), Promise.withResolvers<(percent: number) => boolean>()];
  let runs = 0;
  const extension = { create: () => new ScheduledTaskWorker({
    clock: () => new Date('2026-01-01T10:00:00Z'),
    definition: { id, key: 'Owned', name: 'Owned', category: 'Tests', defaultTriggers: [] },
    run: async ({ signal, reportProgress }) => {
      started[runs++].resolve(reportProgress);
      if (!signal.aborted) await once(signal, 'abort');
      signal.throwIfAborted();
    },
  }) };
  const root = application.origin + '/ScheduledTasks/';
  const read = async () => {
    const response = await fetch(root + id + '?includeExecutionRevision=true');
    assert.equal(response.status, 200);
    const task = await response.json();
    assert.match(task.ExecutionRevision, /^"[0-9a-f]{64}"$/u);
    return task.ExecutionRevision as string;
  };
  const send = async (method: string, revision: string, suffix = '') => (await fetch(root + 'Running/' + id.toUpperCase() + suffix,
    { method, headers: { 'If-Match': revision } })).status;
  try {
    const dispose = await manager.register(extension);
    await manager.initialize();
    const idle = await read();
    assert.equal((await (await fetch(root + id)).json()).ExecutionRevision, undefined);
    assert.equal((await (await fetch(application.origin + '/emby/ScheduledTasks/' + id + '?includeExecutionRevision=true')).json()).ExecutionRevision, undefined);
    assert.ok((await (await fetch(root)).json()).every((row: Record<string, unknown>) => !('ExecutionRevision' in row)));
    assert.equal(await send('POST', 'W/' + idle), 412);
    assert.equal(await send('POST', 'bad'), 400);
    assert.deepEqual((await Promise.all([send('POST', idle), send('POST', idle)])).sort(), [204, 412]);
    const progress = await started[0].promise;
    const running = await read();
    assert.notEqual(running, idle);
    assert.equal(progress(33), true);
    assert.equal(await read(), running);
    assert.equal(await send('DELETE', idle), 412);
    const done = once(manager, 'completed');
    assert.equal(await send('DELETE', running), 204);
    assert.equal((await done)[0].Result.Status, 'Cancelled');
    const next = await read();
    assert.notEqual(next, idle);
    assert.equal(await send('POST', idle), 412);
    assert.equal(await send('POST', next), 204);
    await started[1].promise;
    assert.equal(await send('DELETE', running), 412);
    assert.equal((await manager.get(id))?.State, 'Running');
    const second = once(manager, 'completed');
    assert.equal(await send('POST', await read(), '/Delete'), 204);
    assert.equal((await second)[0].Result.Status, 'Cancelled');
    const old = await read();
    await dispose();
    await manager.register(extension);
    assert.equal(await send('POST', old), 412);
    assert.notEqual(await read(), old);
    assert.equal(runs, 2);
  } finally {
    await application.close();
    await manager.close();
  }
});

test('plugin tasks use case-insensitive GUIDs for registration and every HTTP operation', { timeout: 10000 }, async t => {
  const programDataPath = await mkdtemp(path.join(os.tmpdir(), 'mm-plugin-task-case-'));
  t.after(() => rm(programDataPath, { recursive: true, force: true }));
  const manager = new ScheduledTaskManager();
  const id = 'ABCDEF0123456789ABCDEF0123456789', key = 'PluginCase';
  const began = Promise.withResolvers<void>();
  const extension = (requestedId: string, taskKey: string) => ({ create: () => new ScheduledTaskWorker({
    programDataPath,
    definition: { id: requestedId, key: taskKey, name: taskKey, category: 'Plugins', description: taskKey, defaultTriggers: [] },
    run: async ({ signal }) => {
      began.resolve();
      if (!signal.aborted) await once(signal, 'abort');
      signal.throwIfAborted();
    },
  }) });
  const application = await fixture({ tasks: manager });
  const request = (suffix: string, options?: { method: string; headers: { 'content-type': string; }; body: string; } | { method: string; }) => fetch(`${application.origin}/ScheduledTasks${suffix}`, options);
  try {
    const dispose = await manager.register(extension(id, key));
    await assert.rejects(manager.register(extension(id.toLowerCase(), 'CaseAlias')), /Duplicate or invalid plugin task/u);
    const listed = (await (await request('')).json()).filter((value: { Id: string }) => value.Id.toLowerCase() === id.toLowerCase());
    assert.deepEqual(listed.map((value: { Id: unknown; Key: unknown }) => [value.Id, value.Key]), [[id, key]]);
    const [{ Id: listedId }] = listed;
    const found = await request(`/${listedId.toLowerCase()}`);
    assert.equal(found.status, 200);
    assert.equal((await found.json()).Id, listedId);
    assert.equal((await request(`/${listedId.slice(0, 16).toLowerCase() + listedId.slice(16)}/Triggers`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: '[{"Type":"IntervalTrigger","IntervalTicks":432000000000}]',
    })).status, 204);
    const triggers = [{ Type: 'IntervalTrigger', IntervalTicks: 432000000000n }];
    assert.deepEqual((await manager.get(listedId))!.Triggers, triggers);
    assert.equal((await request(`/Running/${listedId}`, { method: 'POST' })).status, 204);
    await began.promise;
    const completed = once(manager, 'completed');
    assert.equal((await request(`/Running/${listedId.toLowerCase()}`, { method: 'DELETE' })).status, 204);
    const [{ Result }] = await completed;
    assert.equal(Result.Id, listedId);
    assert.equal(Result.Status, 'Cancelled');
    await dispose();
    assert.equal((await request(`/${listedId}`)).status, 404);
    await manager.register(extension(listedId, key));
    await manager.initialize();
    const reloaded = await manager.get(listedId.toLowerCase());
    assert.deepEqual(reloaded!.Triggers, triggers);
    assert.deepEqual(reloaded!.LastExecutionResult, Result);
  } finally {
    await application.close();
    await manager.close();
  }
});

test('scheduled task start acknowledges registered background work and cancellation is explicit', async t => {
  const calls: Array<unknown[]> = [];
  const completion = Promise.withResolvers<ScheduledTaskResult>();
  const completedFinally = { start: Promise.withResolvers<void>(), cancel: Promise.withResolvers<void>() };
  const failureValue = (error: Error & { code: string; }) => ({ message: error?.message, code: error?.code ?? null,
    status: failureProperty(error, 'status') ?? failureProperty(error, 'statusCode') ?? null });
  const cancellationFailure = Object.assign(new Error('Synthetic cancellation failure'), { code: 'controlled-task-cancel' });
  const failures: Array<{ operation: string; value: { message: string; code: string; status: {} | null; }; error: unknown }> = [] as Array<{ operation: string; value: { message: string; code: string; status: {} | null; }; error: unknown; }>;
  const runWorker = async <Result>(operation: keyof typeof completedFinally, work: () => Result | PromiseLike<Result>): Promise<Result> => {
    try { return await work(); }
    catch (error) { failures.push({ operation, value: failureValue((error as Error & { code: string; })), error }); throw error; }
    finally { completedFinally[operation].resolve(); }
  };
  let execution: Promise<ScheduledTaskResult> | undefined, cancellation: Promise<never> | undefined;
  const manager = {
    async list() { return [task]; },
    has(id: string) { return id.toLowerCase() === taskId; },
    async get(id: string) { return id.toLowerCase() === taskId ? task : null; },
    execute(id: unknown) { calls.push(['start', id]); execution = runWorker('start', () => completion.promise); return execution; },
    cancel(id: unknown) { calls.push(['cancel', id]); cancellation = runWorker('cancel', async () => { throw cancellationFailure; }); return cancellation; }
  };
  const errors: Array<{ duringClose: boolean; error: unknown }> = [];
  let closing = false;
  const application = await fixture({ tasks: testDouble<ScheduledTaskManager>(manager), onError: <Value>(error: Value) => errors.push({ duringClose: closing, error }) });
  try {
    const response = await Promise.race([
      fetch(`${application.origin}/ScheduledTasks/Running/${taskId}`, { method: 'POST' }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Task start waited for completion.')), 1000))
    ]);
    assert.equal(response.status, 204);
    assert.ok(response.headers.get('date'));
    assert.deepEqual(calls, [['start', taskId]]);

    const failure = Object.assign(new Error('Synthetic background failure'), { code: 'controlled-task-start' });
    completion.reject(failure);
    await assert.rejects(execution!, (error: Error & { code: string; }) => { assert.deepEqual(failureValue(error), failureValue(failure)); return true; });
    await completedFinally.start.promise;

    assert.equal((await fetch(`${application.origin}/ScheduledTasks/Running/${taskId.toUpperCase()}`, { method: 'DELETE' })).status, 204);
    assert.deepEqual(calls, [['start', taskId], ['cancel', taskId.toUpperCase()]]);
    await assert.rejects(cancellation!, (error: Error & { code: string; }) => { assert.deepEqual(failureValue(error), failureValue(cancellationFailure)); return true; });
    await completedFinally.cancel.promise;
    assert.equal((await fetch(`${application.origin}/ScheduledTasks/Running/missing`, { method: 'POST' })).status, 404);
    assert.equal((await fetch(`${application.origin}/ScheduledTasks/Running/missing`, { method: 'DELETE' })).status, 404);
    assert.equal((await fetch(`${application.origin}/emby/ScheduledTasks/Running/missing/Delete`, { method: 'POST' })).status, 404);
  } finally {
    completion.resolve({
      Id: taskId, Name: task.Name, Key: task.Key, Status: 'Completed',
      StartTimeUtc: '2026-10-04T00:00:00Z', EndTimeUtc: '2026-10-04T00:00:00Z',
    });
    await Promise.allSettled([execution, cancellation].filter((value): value is NonNullable<typeof value> => Boolean(value)));
    closing = true;
    try { await application.close(); }
    finally { t.diagnostic(inspect({ failures, errors }, { depth: null })); }
  }
  for (const { duringClose, error } of errors) {
    assert.equal(duringClose, false, 'Normal application close must not report a background task failure.');
    assert.ok(failures.some(failure => {
      const value = failureValue((error as Error & { code: string; }));
      return value.message === failure.value.message && value.code === failure.value.code && value.status === failure.value.status;
    }), 'Only a failure from an actual task worker may classify its diagnostic.');
  }
});

test('scheduled task routes require elevation and report missing task configuration honestly', async () => {
  const reader = await fixture({
    administrator: false,
    tasks: testDouble<ScheduledTaskManager>({ list() { throw new Error('Unauthorized list ran'); } })
  });
  try {
    assert.equal((await fetch(`${reader.origin}/ScheduledTasks`)).status, 403);
    assert.equal((await fetch(`${reader.origin}/ScheduledTasks/${taskId}`)).status, 403);
    assert.equal((await fetch(`${reader.origin}/ScheduledTasks/Running/${taskId}`, { method: 'POST' })).status, 403);
    assert.equal((await fetch(`${reader.origin}/emby/ScheduledTasks/Running/${taskId}/Delete`, { method: 'POST' })).status, 403);
    assert.equal((await fetch(`${reader.origin}/ScheduledTasks/${taskId}/Triggers`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '[]'
    })).status, 403);
  } finally {
    await reader.close();
  }

  const missing = await fixture();
  try {
    assert.equal((await fetch(`${missing.origin}/ScheduledTasks`)).status, 501);
    assert.equal((await fetch(`${missing.origin}/ScheduledTasks/${taskId}`)).status, 501);
  } finally {
    await missing.close();
  }
});

test('scheduled trigger updates accept native arrays, bind casing and reject malformed transport input', async () => {
  const updates: Array<unknown[]> = [];
  const manager = {
    async list() { return [task]; },
    has(id: string) { return id.toLowerCase() === taskId; },
    async get(id: string) { return id.toLowerCase() === taskId ? task : null; },
    async updateTriggers(id: unknown, triggers: unknown) {
      if (!Array.isArray(triggers)) throw Object.assign(new TypeError('Triggers must be an array.'), { status: 400 });
      updates.push([id, triggers]);
      return triggers;
    }
  };
  const application = await fixture({ tasks: testDouble<ScheduledTaskManager>(manager) });
  try {
    const updated = await fetch(`${application.origin}/ScheduledTasks/${taskId.toUpperCase()}/Triggers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ type: 'StartupTrigger', INTERVALTICKS: 42, maxRuntimeTicks: -1, Ignored: 'native binder ignores this' }])
    });
    assert.equal(updated.status, 204);
    assert.deepEqual(updates, [[taskId.toUpperCase(), [{
      Type: 'StartupTrigger', IntervalTicks: 42n, MaxRuntimeTicks: -1n
    }]]]);

    const nativeNumericStrings = await fetch(`${application.origin}/ScheduledTasks/${taskId}/Triggers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '[{"Type":"+2","IntervalTicks":"+1","MaxRuntimeTicks":"+3"},{"Type":" 1 ","TimeOfDayTicks":"+2","DayOfWeek":" Tuesday "}]'
    });
    assert.equal(nativeNumericStrings.status, 204);
    assert.deepEqual(updates.at(-1), [taskId, [
      { Type: 'IntervalTrigger', IntervalTicks: 1n, MaxRuntimeTicks: 3n },
      { Type: 'WeeklyTrigger', TimeOfDayTicks: 2n, DayOfWeek: 'Tuesday' }
    ]]);

    for (const body of [
      '[{"Type":"IntervalTrigger","IntervalTicks":1.0}]',
      '[{"Type":"IntervalTrigger","IntervalTicks":1e0}]',
      '[{"Type":2.0,"IntervalTicks":1}]',
      '[{"Type":"WeeklyTrigger","TimeOfDayTicks":1,"DayOfWeek":1.0}]'
    ]) {
      assert.equal((await fetch(`${application.origin}/ScheduledTasks/${taskId}/Triggers`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body
      })).status, 400, `${body} must retain System.Text.Json integer-token strictness`);
    }

    assert.equal((await fetch(`${application.origin}/ScheduledTasks/missing/Triggers`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '[]'
    })).status, 404);
    assert.equal((await fetch(`${application.origin}/ScheduledTasks/${taskId}/Triggers`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '[]'
    })).status, 415);
    assert.equal((await fetch(`${application.origin}/ScheduledTasks/${taskId}/Triggers`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ''
    })).status, 400);
    assert.equal((await fetch(`${application.origin}/ScheduledTasks/${taskId}/Triggers`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    })).status, 400);
  } finally {
    await application.close();
  }
});

test('scheduled task mutation edge statuses match the native fire-and-forget controller', async () => {
  const manager = {
    async list() { return [task]; },
    has(id: string) { return id.toLowerCase() === taskId; },
    async get(id: string) { return id.toLowerCase() === taskId ? task : null; },
    execute() { throw Object.assign(new Error('Already running'), { status: 409, code: 'task-running' }); },
    cancel() { throw Object.assign(new Error('Not running'), { status: 409, code: 'task-not-running' }); }
  };
  const application = await fixture({ tasks: testDouble<ScheduledTaskManager>(manager) });
  try {
    assert.equal((await fetch(`${application.origin}/ScheduledTasks/Running/${taskId}`, { method: 'POST' })).status, 204);
    assert.equal((await fetch(`${application.origin}/ScheduledTasks/Running/${taskId}`, { method: 'DELETE' })).status, 500);
  } finally {
    await application.close();
  }
});
