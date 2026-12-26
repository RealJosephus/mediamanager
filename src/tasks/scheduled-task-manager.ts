import { EventEmitter } from 'node:events';
import { RefreshLibraryTaskWorker, refreshLibraryTaskId } from './refresh-library-task.js';
import { operationFailure } from '../core/operation-failure.js';
import type { RefreshLibraryTaskOptions, ScheduledTaskAdmission, ScheduledTaskEvent, ScheduledTaskEventName,
  ScheduledTaskEvents, ScheduledTaskExecutionOptions, ScheduledTaskInfo, ScheduledTaskWorker,
  TaskExecutionIdentity } from './refresh-library-task.js';

type TaskListener = (event: ScheduledTaskEvent) => void;
type TaskWorkersRead = Pick<ScheduledTaskWorker, 'id' | 'name' | 'admitInfo'>;
type TaskWorkersExecute = Pick<ScheduledTaskWorker, 'initialize' | 'close' | 'execute' | 'queueScheduled'
  | 'cancelIfRunningAndQueue' | 'cancel' | 'updateTriggers' | 'beginClose' | 'drainShutdown'>;
type RegisteredTaskWorker = TaskWorkersRead & TaskWorkersExecute & {
  executionIdentity?(): TaskExecutionIdentity;
  on(event: ScheduledTaskEventName, listener: TaskListener): unknown;
  off(event: ScheduledTaskEventName, listener: TaskListener): unknown;
  configurable?: boolean;
  isHidden?(): boolean | PromiseLike<boolean>;
  isEnabled?(): boolean | PromiseLike<boolean>;
  cancelForShutdown?(): void;
};
interface ScheduledTaskExtension { create(options: RefreshLibraryTaskOptions): RegisteredTaskWorker }
interface TaskFilters { isHidden?: boolean | null; isEnabled?: boolean | null }

const taskEvents = ['started', 'progress', 'completed'] as const;
const workerMethods = ['on', 'off', 'admitInfo', 'initialize', 'close', 'execute', 'queueScheduled',
  'cancelIfRunningAndQueue', 'cancel', 'updateTriggers', 'beginClose', 'drainShutdown'] as const satisfies readonly (keyof RegisteredTaskWorker)[];

function taskError(status: number, code: string, message: string) {
  return Object.assign(new Error(message), { status, statusCode: status, code });
}
function nullableBoolean(value: unknown, name: string) {
  if (value !== undefined && value !== null && typeof value !== 'boolean') {
    throw new TypeError(`${name} must be a boolean, null or undefined.`);
  }
  return value;
}
function readVisibility(worker: RegisteredTaskWorker, property: 'isHidden' | 'isEnabled') {
  const getter = worker[property];
  if (typeof getter !== 'function') throw new TypeError(`worker.${property} is not a function`);
  return getter.call(worker);
}

export class ScheduledTaskManager extends EventEmitter<ScheduledTaskEvents> {
  #closePromise: Promise<void> | undefined;
  #workers: RegisteredTaskWorker[] = [];
  #admissions = new WeakMap<RegisteredTaskWorker, ScheduledTaskAdmission>();
  #reads = new Set<Promise<unknown>>();
  #shutdownRequested = false;
  options: RefreshLibraryTaskOptions;
  declare initialized?: boolean;

  constructor(options: RefreshLibraryTaskOptions = {}) {
    super({ captureRejections: true });
    this.on('error', error => {
      try { void Promise.resolve(options.onError?.(error)).catch(() => {}); }
      catch { /* Event reporting cannot change task state. */ }
    });
    this.#workers.push(new RefreshLibraryTaskWorker(options));
    this.options = options;
    for (const worker of this.#workers) for (const name of taskEvents) {
      worker.on(name, event => this.emit(name, event));
    }
  }

  async register(extension: ScheduledTaskExtension, admission?: ScheduledTaskAdmission) {
    if (this.#closePromise || this.#shutdownRequested) throw taskError(503, 'task-unavailable', 'Scheduled tasks are closing.');
    const worker = extension.create(admission ? { ...this.options, pluginAdmission: admission } : this.options);
    const listeners: [ScheduledTaskEventName, TaskListener][] = [];
    let disposing: Promise<void> | undefined, forwarding = false;
    const dispose = () => disposing ??= (async () => {
      this.#workers = this.#workers.filter(value => value !== worker);
      const failures = [];
      if (typeof worker?.close === 'function') {
        try { await worker.close(); } catch (error) { failures.push(error); }
      }
      forwarding = false;
      for (const [name, listener] of listeners) {
        try { worker.off(name, listener); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw operationFailure(failures, 'Scheduled task could not be disposed.');
    })();
    if (this.#workers.includes(worker)) throw new TypeError('Duplicate or invalid plugin task.');
    try {
      if (typeof worker?.id !== 'string' || !worker.id || this.#find(worker.id, true)
        || !workerMethods.every(name => typeof worker[name] === 'function')
        || worker.configurable && (typeof worker.isHidden !== 'function' || typeof worker.isEnabled !== 'function')) {
        throw new TypeError('Duplicate or invalid plugin task.');
      }
      for (const name of taskEvents) {
        const listener: TaskListener = event => { if (forwarding && this.#isAdmitted(worker)) this.emit(name, event); };
        listeners.push([name, listener]);
        worker.on(name, listener);
      }
      if (admission) this.#admissions.set(worker, admission);
      this.#workers.push(worker);
      forwarding = true;
      if (this.initialized) await worker.initialize();
    } catch (error) {
      forwarding = false;
      try { await dispose(); }
      catch (cleanup) { throw operationFailure([error, cleanup], 'Scheduled task registration and disposal failed.'); }
      throw error;
    }
    return dispose;
  }

  #read<Result>(operation: () => Promise<Result>) {
    if (this.#closePromise) return Promise.reject(taskError(503, 'task-unavailable', 'Scheduled tasks are closing.'));
    const pending = operation(); this.#reads.add(pending);
    const release = () => this.#reads.delete(pending); pending.then(release, release);
    return pending;
  }

  list({ isHidden, isEnabled }: TaskFilters = {}) { return this.#read(async () => {
    nullableBoolean(isHidden, 'isHidden');
    nullableBoolean(isEnabled, 'isEnabled');
    const owners: { worker: RegisteredTaskWorker; owner: ReturnType<RegisteredTaskWorker['admitInfo']> }[] = [];
    try {
      for (const worker of this.#workers) if (this.#isAdmitted(worker)) owners.push({ worker, owner: worker.admitInfo() });
      const ordered = owners.map(entry => ({ ...entry, name: entry.worker.name })).sort((left, right) => left.name.localeCompare(right.name));
      const result: ScheduledTaskInfo[] = [];
      for (const { worker, owner } of ordered) {
        // Native filters only IConfigurableScheduledTask and evaluates hidden
        // before enabled. The final DTO reads hidden again after those gates.
        if (worker.configurable) {
          if (isHidden != null && isHidden !== await readVisibility(worker, 'isHidden')) continue;
          if (isEnabled != null && isEnabled !== await readVisibility(worker, 'isEnabled')) continue;
        }
        result.push(await owner.info());
      }
      return result;
    } finally { for (const { owner } of owners) owner.release(); }
  }); }

  #isAdmitted(worker: RegisteredTaskWorker) { return this.#admissions.get(worker)?.isAdmitted() !== false; }

  #find(id: unknown, includePending = false) {
    if (typeof id !== 'string') return undefined;
    const key = id.toLowerCase();
    return this.#workers.find(worker => worker.id.toLowerCase() === key && (includePending || this.#isAdmitted(worker)));
  }

  has(id: unknown) { return this.#find(id) !== undefined; }

  get(id: unknown, capture?: (current: TaskExecutionIdentity) => void) { return this.#read(async () => {
    const worker = this.#find(id);
    if (!worker) return null;
    const owner = worker.admitInfo();
    try {
      // Read from the same registered worker, before a visibility provider
      // can yield while preparing the public task details.
      if (capture && worker.executionIdentity) capture(worker.executionIdentity());
      return await owner.info();
    } finally { owner.release(); }
  }); }

  #required(id: unknown) {
    const worker = this.#find(id);
    if (!worker) {
      throw taskError(404, 'task-not-found', 'Scheduled task not found.');
    }
    return worker;
  }

  #reviewed(id: unknown, check?: (current: TaskExecutionIdentity) => void) {
    const worker = this.#required(id);
    if (check) {
      if (!worker.executionIdentity) throw taskError(412, 'task-changed', 'Task execution identity unavailable.');
      check(worker.executionIdentity());
    }
    return worker;
  }

  execute(id: unknown, options?: ScheduledTaskExecutionOptions, check?: (current: TaskExecutionIdentity) => void) {
    return this.#reviewed(id, check).execute(options);
  }
  queueScheduled(id: unknown, options?: ScheduledTaskExecutionOptions) { return this.#required(id).queueScheduled(options); }
  cancelIfRunningAndQueue(id: unknown, options?: ScheduledTaskExecutionOptions) { return this.#required(id).cancelIfRunningAndQueue(options); }
  cancel(id: unknown, check?: (current: TaskExecutionIdentity) => void) { return this.#reviewed(id, check).cancel(); }
  updateTriggers(id: unknown, triggers: unknown, check?: (current: ScheduledTaskInfo) => void) {
    return this.#required(id).updateTriggers(triggers, check);
  }
  initialize() { this.initialized = true; return Promise.all(this.#workers.map(worker => worker.initialize())).then(() => undefined); }

  cancelForShutdown() {
    if (this.#shutdownRequested || this.#closePromise) return;
    this.#shutdownRequested = true;
    for (const worker of this.#workers) {
      if (worker.id === refreshLibraryTaskId) {
        if (typeof worker.cancelForShutdown !== 'function') throw new TypeError('worker.cancelForShutdown is not a function');
        worker.cancelForShutdown();
      }
      // Live task snapshots still read these workers until WebSocket delivery
      // drains. Stop their execution now and close information/storage later.
      else worker.beginClose();
    }
  }

  async drainShutdown() {
    this.cancelForShutdown();
    // Execution has already been cancelled in every worker. Finish their
    // real history/events while live information readers are still admitted.
    const results = await Promise.allSettled(this.#workers.map(worker => worker.drainShutdown()));
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, 'Scheduled task shutdown did not drain every execution.');
  }

  close() {
    if (!this.#closePromise) {
      const completion = Promise.withResolvers<void>();
      this.#closePromise = completion.promise;
      void this.#close().then(completion.resolve, completion.reject);
    }
    return this.#closePromise;
  }

  async #close() {
    const results = await Promise.allSettled(this.#workers.map(worker => worker.close()));
    while (this.#reads.size) await Promise.allSettled([...this.#reads]);
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, 'Scheduled tasks could not all close.');
  }
}
