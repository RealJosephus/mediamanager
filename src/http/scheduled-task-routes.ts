import { booleanValue, httpError, noContent, notFound, queryValue } from './binding.js';
import { bindTaskTriggerInfos } from '../tasks/scheduled-task-binding.js';
import { failureProperty } from '../core/operation-failure.js';
import { configurationCheck, configurationSnapshot, entityTag } from './configuration-revision.js';
import type { TaskExecutionIdentity } from '../tasks/refresh-library-task.js';
import type { ScheduledTaskManager } from '../tasks/scheduled-task-manager.js';
import type { QueryValues } from './binding.js';
import type { RouteRegistrar } from './route-contracts.js';

function filter(context: { query: QueryValues }, name: string) {
  const value = queryValue(context.query, name);
  return value === undefined ? undefined : booleanValue(value, name);
}

function triggerBody(value: unknown, source: string) {
  return bindTaskTriggerInfos(value, source);
}

interface ScheduledTaskRouteServices {
  tasks?: Pick<ScheduledTaskManager, 'list' | 'get' | 'has' | 'execute' | 'cancel' | 'updateTriggers'>;
  onError?(error: unknown): unknown;
}

export function registerScheduledTaskRoutes(add: RouteRegistrar, { tasks, onError = () => {} }: ScheduledTaskRouteServices) {
  const required = () => {
    if (!tasks) throw httpError(501, 'Scheduled tasks are not configured.');
    return tasks;
  };
  const report = (error: unknown) => {
    try { void Promise.resolve(onError(error)).catch(() => {}); }
    catch { /* Background reporting cannot change an acknowledged response. */ }
  };

  add('GET', '/ScheduledTasks', context => required().list({
    isHidden: filter(context, 'isHidden'),
    isEnabled: filter(context, 'isEnabled')
  }), { policy: 'RequiresElevation' });

  add('GET', '/ScheduledTasks/{taskId}', async context => {
    const review = !context.embyClient && filter(context, 'includeExecutionRevision');
    let execution: TaskExecutionIdentity | undefined;
    const task = await required().get(context.params.taskId, review ? current => { execution = current; } : undefined);
    if (task && review) {
      if (!execution || execution.state !== task.State) throw httpError(412, 'Task execution changed.');
      return configurationSnapshot(context, 'scheduled-task', {
        ...task, ExecutionRevision: entityTag(context.request, 'task-execution', execution)
      });
    }
    return task ? configurationSnapshot(context, 'scheduled-task', task) : notFound();
  }, { policy: 'RequiresElevation', corsExposeHeaders: ['ETag'] });

  add('POST', '/ScheduledTasks/Running/{taskId}', context => {
    const manager = required();
    if (!manager.has(context.params.taskId)) return notFound();
    let execution;
    try { execution = manager.execute(context.params.taskId, undefined,
      configurationCheck(context.request, 'task-execution', current => current)); }
    catch (error) {
      // Native starts this worker fire-and-forget, so an already-running task
      // still produces the controller's acknowledged response.
      if (failureProperty(error, 'code') === 'task-running') return noContent();
      throw error;
    }
    void Promise.resolve(execution).catch(report);
    return noContent();
  }, { policy: 'RequiresElevation' });

  for (const [method, path] of [['DELETE', '/ScheduledTasks/Running/{taskId}'], ['POST', '/ScheduledTasks/Running/{taskId}/Delete']] as const) add(method, path, context => {
    const manager = required();
    if (!manager.has(context.params.taskId)) return notFound();
    let cancellation;
    try { cancellation = manager.cancel(context.params.taskId,
      configurationCheck(context.request, 'task-execution', current => current)); }
    catch (error) {
      // ScheduledTaskWorker.Cancel throws InvalidOperationException when the
      // task is Idle or Cancelling; ExceptionMiddleware exposes that as 500.
      if (failureProperty(error, 'code') === 'task-not-running') {
        const message = failureProperty(error, 'message');
        throw new Error(message === undefined ? undefined : `${message}`, { cause: error });
      }
      throw error;
    }
    void Promise.resolve(cancellation).catch(report);
    return noContent();
  }, { policy: 'RequiresElevation' });

  add('POST', '/ScheduledTasks/{taskId}/Triggers', async context => {
    const manager = required();
    if (!manager.has(context.params.taskId)) return notFound();
    await manager.updateTriggers(context.params.taskId, context.body, configurationCheck(context.request, 'scheduled-task', task => task));
    return noContent();
  }, { policy: 'RequiresElevation', body: true, bindBody: triggerBody, bodyParameter: 'triggerInfos' });
}
