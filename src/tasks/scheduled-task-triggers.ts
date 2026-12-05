import { parseJsonDateTime } from '../http/json-date-time.js';
import { epochTicks, maximumDateTicks } from '../syncplay/time.js';

const ticksPerMillisecond = 10_000n;
const ticksPerDay = 24n * 60n * 60n * 10_000_000n;
const maximumTicks = 9_223_372_036_854_775_807n;
const minimumTicks = -9_223_372_036_854_775_808n;
const maximumTimerDelayMs = 7 * 24 * 60 * 60 * 1000;
const ticksPerMinute = 60n * 10_000_000n;
const triggerTypes = Object.freeze(['DailyTrigger', 'WeeklyTrigger', 'IntervalTrigger', 'StartupTrigger'] as const);
const dayNames = Object.freeze(['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const);

type TriggerType = typeof triggerTypes[number];
type DayOfWeek = typeof dayNames[number];
interface TriggerFields {
  Type: TriggerType;
  TimeOfDayTicks?: bigint;
  IntervalTicks?: bigint;
  DayOfWeek?: DayOfWeek;
  MaxRuntimeTicks?: bigint;
}
export type ScheduledTaskTrigger = TriggerFields & (
  | { Type: 'StartupTrigger' }
  | { Type: 'IntervalTrigger'; IntervalTicks: bigint }
  | { Type: 'DailyTrigger'; TimeOfDayTicks: bigint }
  | { Type: 'WeeklyTrigger'; TimeOfDayTicks: bigint; DayOfWeek: DayOfWeek }
);
export type ScheduledTaskClock = () => Date | string | number;
export interface ScheduledTaskTimerApi {
  set(callback: () => void, delay: number): unknown;
  clear(handle: unknown): void;
}
export type ScheduledTaskTimerOptions = Partial<ScheduledTaskTimerApi> & { now?: () => number };
interface TriggerRuntime {
  info: Readonly<ScheduledTaskTrigger>;
  active: boolean;
  timer: unknown;
  restart: unknown;
  lastStart: Date | null;
}
interface TriggerSchedulerOptions {
  clock?: ScheduledTaskClock;
  timers?: ScheduledTaskTimerOptions;
  getLastResult?(): { EndTimeUtc: string } | null | undefined;
  canTrigger?(): unknown;
  onTrigger?(trigger: ScheduledTaskTrigger): unknown;
  onError?(error: unknown): unknown;
}

function taskError(message: string) {
  return Object.assign(new TypeError(message), { status: 400, statusCode: 400, code: 'invalid-trigger' });
}

function integer(value: unknown, name: string, { nullable = true } = {}) {
  if (value == null && nullable) return null;
  try {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
    if (typeof value === 'string' && /^-?\d+$/u.test(value)) return BigInt(value);
  } catch { /* Fall through to a stable binding failure. */ }
  throw taskError(`${name} must be a 64-bit integer${nullable ? ' or null' : ''}.`);
}

function boundedTicks(value: unknown, name: string, { minimum = 0n, maximum = maximumTicks, nullable = true } = {}) {
  const ticks = integer(value, name, { nullable });
  if (ticks == null) return null;
  if (ticks < minimum || ticks > maximum) throw taskError(`${name} is outside the supported range.`);
  return ticks;
}

function enumeration<Name extends string>(value: unknown, names: readonly Name[], name: string) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < names.length) return names[value];
  if (typeof value === 'bigint' && value >= 0n && value < BigInt(names.length)) return names[Number(value)];
  if (typeof value === 'string') {
    const byName = names.find(entry => entry.toLowerCase() === value.toLowerCase());
    if (byName) return byName;
    if (/^\d+$/u.test(value) && Number(value) < names.length) return names[Number(value)];
  }
  throw taskError(`${name} is invalid.`);
}

function requireNormalizedTrigger(result: TriggerFields): asserts result is ScheduledTaskTrigger {
  const { Type, IntervalTicks, TimeOfDayTicks, DayOfWeek } = result;
  if (Type === 'IntervalTrigger' && IntervalTicks == null) throw taskError('IntervalTicks must be a 64-bit integer.');
  if ((Type === 'DailyTrigger' || Type === 'WeeklyTrigger') && TimeOfDayTicks == null) {
    throw taskError('TimeOfDayTicks must be a 64-bit integer.');
  }
  if (Type === 'WeeklyTrigger' && DayOfWeek == null) throw taskError('DayOfWeek is invalid.');
}

function normalizeTrigger(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw taskError('Every scheduled task trigger must be an object.');
  const fields: Readonly<Record<string, unknown>> = Object(value);
  if (Object.hasOwn(fields, 'Type') && fields.Type == null) throw taskError('Type is invalid.');
  const Type = enumeration(Object.hasOwn(fields, 'Type') ? fields.Type : 0, triggerTypes, 'Type');
  const TimeOfDayTicks = boundedTicks(fields.TimeOfDayTicks, 'TimeOfDayTicks', { maximum: ticksPerDay });
  const IntervalTicks = boundedTicks(fields.IntervalTicks, 'IntervalTicks');
  const DayOfWeek = fields.DayOfWeek == null ? null : enumeration(fields.DayOfWeek, dayNames, 'DayOfWeek');
  const MaxRuntimeTicks = boundedTicks(fields.MaxRuntimeTicks, 'MaxRuntimeTicks', { minimum: minimumTicks });
  const result: TriggerFields = { Type };
  if (TimeOfDayTicks != null) result.TimeOfDayTicks = TimeOfDayTicks;
  if (IntervalTicks != null) result.IntervalTicks = IntervalTicks;
  if (DayOfWeek != null) result.DayOfWeek = DayOfWeek;
  if (MaxRuntimeTicks != null) result.MaxRuntimeTicks = MaxRuntimeTicks;
  requireNormalizedTrigger(result);
  return Object.freeze(result);
}

export function normalizeTaskTriggers(value: unknown) {
  if (!Array.isArray(value)) throw taskError('Scheduled task triggers must be an array.');
  return Object.freeze(value.filter((entry: unknown) => entry != null).map(normalizeTrigger));
}

export function cloneTaskTriggers(value: readonly Readonly<ScheduledTaskTrigger>[]) {
  return value.map(trigger => ({ ...trigger }));
}

function date(value: ReturnType<ScheduledTaskClock>, label: string) {
  const result = value instanceof Date ? new Date(value.valueOf()) : new Date(value);
  if (!Number.isFinite(result.valueOf())) throw new TypeError(`The scheduled task ${label} is invalid.`);
  return result;
}

function isNativeTimer(value: unknown): value is ReturnType<typeof setTimeout> {
  return value != null && typeof value === 'object' && 'hasRef' in value && typeof value.hasRef === 'function'
    && 'refresh' in value && typeof value.refresh === 'function';
}

export function taskTimerApi(value: ScheduledTaskTimerOptions = {}): ScheduledTaskTimerApi {
  return {
    set: value.set ?? ((callback, delay) => {
      const handle = setTimeout(callback, delay);
      handle.unref?.();
      return handle;
    }),
    clear: value.clear ?? (handle => {
      if (typeof handle === 'number' || typeof handle === 'string' || isNativeTimer(handle)) clearTimeout(handle);
    })
  };
}

function ticksToMilliseconds(ticks: bigint) {
  const milliseconds = ticks / ticksPerMillisecond;
  return milliseconds > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(milliseconds);
}

export class ScheduledTaskTriggerScheduler {
  #closed = false;
  #runtimes: TriggerRuntime[] = [];
  declare clock: ScheduledTaskClock;
  declare timers: ScheduledTaskTimerApi;
  declare getLastResult: NonNullable<TriggerSchedulerOptions['getLastResult']>;
  declare canTrigger: NonNullable<TriggerSchedulerOptions['canTrigger']>;
  declare onTrigger: NonNullable<TriggerSchedulerOptions['onTrigger']>;
  declare onError: NonNullable<TriggerSchedulerOptions['onError']>;

  constructor({ clock = () => new Date(), timers, getLastResult = () => null, canTrigger = () => true,
    onTrigger = () => {}, onError = () => {} }: TriggerSchedulerOptions = {}) {
    Object.assign(this, { clock, timers: taskTimerApi(timers), getLastResult, canTrigger, onTrigger, onError });
  }

  replace(triggers: unknown, { isApplicationStartup = false } = {}) {
    if (this.#closed) throw new Error('Scheduled task triggers are closed.');
    const normalized = normalizeTaskTriggers(triggers);
    const runtimes: TriggerRuntime[] = normalized.map(info => ({ info, active: true, timer: null, restart: null, lastStart: null }));
    try {
      for (const runtime of runtimes) this.#schedule(runtime, isApplicationStartup);
      if (this.#closed) throw new Error('Scheduled task triggers are closed.');
      this.#disposeRuntimes(this.#runtimes);
      if (this.#closed) throw new Error('Scheduled task triggers are closed.');
    } catch (error) {
      this.#disposeRuntimes(runtimes);
      throw error;
    }
    this.#runtimes = runtimes;
    return normalized;
  }

  #now() { return date(this.clock(), 'trigger clock'); }

  #delay(runtime: TriggerRuntime, isApplicationStartup: boolean) {
    const now = this.#now();
    const { info } = runtime;
    if (info.Type === 'StartupTrigger') return isApplicationStartup ? 3000 : null;
    if (info.Type === 'IntervalTrigger') {
      const last = this.getLastResult();
      if (!last) return 60 * 60 * 1000;
      const nowTicks = epochTicks + BigInt(now.valueOf()) * ticksPerMillisecond;
      const endTicks = parseJsonDateTime(last.EndTimeUtc).ticks;
      const lastStartTicks = runtime.lastStart == null
        ? -1n
        : epochTicks + BigInt(runtime.lastStart.valueOf()) * ticksPerMillisecond;
      const minimumTriggerTicks = nowTicks + ticksPerMinute;
      if (minimumTriggerTicks > maximumDateTicks) throw new RangeError('Interval trigger date is outside the native DateTime range.');
      const baseline = [endTicks, lastStartTicks, minimumTriggerTicks]
        .reduce((left, right) => left > right ? left : right);
      const triggerTicks = baseline + info.IntervalTicks;
      if (triggerTicks > maximumDateTicks) throw new RangeError('Interval trigger date is outside the native DateTime range.');
      const dueTicks = triggerTicks - nowTicks;
      const delay = ticksToMilliseconds(dueTicks);
      return Math.min(Math.max(delay, 0), maximumTimerDelayMs);
    }
    const nowTimeTicks = BigInt(now.getHours() * 3_600_000 + now.getMinutes() * 60_000
      + now.getSeconds() * 1000 + now.getMilliseconds()) * ticksPerMillisecond;
    if (info.Type === 'DailyTrigger') {
      const dueTicks = (nowTimeTicks > info.TimeOfDayTicks ? ticksPerDay : 0n)
        + info.TimeOfDayTicks - nowTimeTicks;
      return ticksToMilliseconds(dueTicks);
    }
    const desiredDay = dayNames.indexOf(info.DayOfWeek);
    let days = (desiredDay - now.getDay() + 7) % 7;
    if (days === 0 && nowTimeTicks >= info.TimeOfDayTicks) days = 7;
    return ticksToMilliseconds(BigInt(days) * ticksPerDay + info.TimeOfDayTicks - nowTimeTicks);
  }

  #schedule(runtime: TriggerRuntime, isApplicationStartup: boolean) {
    if (this.#closed || !runtime.active) return;
    const delay = this.#delay(runtime, isApplicationStartup);
    if (this.#closed || !runtime.active || delay == null) return;
    const handle = this.timers.set(() => this.#fire(runtime), delay);
    if (this.#closed || !runtime.active) {
      try { this.timers.clear(handle); }
      catch (error) { this.#report(error); }
      return;
    }
    runtime.timer = handle;
  }

  #reschedule(runtime: TriggerRuntime) {
    if (this.#closed || !runtime.active) return;
    try {
      const handle = this.timers.set(() => {
        runtime.restart = null;
        if (this.#closed || !runtime.active) return;
        try { this.#schedule(runtime, false); }
        catch (error) { this.#report(error); }
      }, 1000);
      if (this.#closed || !runtime.active) {
        try { this.timers.clear(handle); }
        catch (error) { this.#report(error); }
        return;
      }
      runtime.restart = handle;
    } catch (error) { this.#report(error); }
  }

  #finishFire(runtime: TriggerRuntime, allowed: boolean) {
    if (this.#closed || !runtime.active) return;
    if (allowed) {
      try { void Promise.resolve(this.onTrigger({ ...runtime.info })).catch(error => this.#report(error)); }
      catch (error) { this.#report(error); }
    }
    this.#reschedule(runtime);
  }

  #fire(runtime: TriggerRuntime) {
    if (this.#closed || !runtime.active) return;
    runtime.timer = null;
    if (runtime.info.Type === 'IntervalTrigger') {
      try { runtime.lastStart = this.#now(); }
      catch (error) { this.#report(error); }
    }
    if (this.#closed || !runtime.active) return;
    let allowed: unknown;
    try { allowed = this.canTrigger(); }
    catch (error) { this.#report(error); this.#reschedule(runtime); return; }
    if (isThenable(allowed)) {
      void allowed.then(
        value => this.#finishFire(runtime, Boolean(value)),
        (error: unknown) => { this.#report(error); this.#reschedule(runtime); }
      );
      return;
    }
    this.#finishFire(runtime, Boolean(allowed));
  }

  #report(error: unknown) {
    try { void Promise.resolve(this.onError(error)).catch(() => {}); }
    catch { /* Trigger error reporting cannot replace scheduler state. */ }
  }

  #disposeRuntimes(runtimes: readonly TriggerRuntime[]) {
    for (const runtime of runtimes) {
      runtime.active = false;
      if (runtime.timer != null) {
        try { this.timers.clear(runtime.timer); }
        catch (error) { this.#report(error); }
        runtime.timer = null;
      }
      if (runtime.restart != null) {
        try { this.timers.clear(runtime.restart); }
        catch (error) { this.#report(error); }
        runtime.restart = null;
      }
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#disposeRuntimes(this.#runtimes);
    this.#runtimes = [];
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  if (value == null) return false;
  const candidate: { then?: unknown } = Object(value);
  return typeof candidate.then === 'function';
}

export const taskTriggerTypes = triggerTypes;
export const taskDayNames = dayNames;
