import { spawn } from 'node:child_process';
import type { ChildProcess, ChildProcessByStdio, StdioOptions } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { setPriority } from 'node:os';
import path from 'node:path';
import { debuglog } from 'node:util';
import { operationFailure } from '../core/operation-failure.js';
import { StorageError } from '../storage/errors.js';

type FileDescriptor = Extract<StdioOptions, unknown[]>[number];
interface ProcessStartOptions {
  environment?: NodeJS.ProcessEnv;
  cwd?: string | URL;
  input?: FileDescriptor;
  output?: FileDescriptor;
}

export interface MediaProcessCaptureOptions {
  signal?: AbortSignal;
  environment?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  priority?: number;
  progress?: { intervalMs: number; advanced(): Promise<boolean> };
  maxOutputBytes: number;
  onCleanupError?(error: unknown): unknown;
  retainStderrTail?: boolean;
}

type PipeDescriptor = 'pipe' | 'overlapped' | null;
type CapturedChildProcess = ChildProcessByStdio<Writable | null, Readable, Readable>;
type MediaChildProcess = ChildProcessByStdio<Writable | null, Readable | null, Readable>;
const debug = debuglog('mediamanager-media');

export function mediaHttpHeaderArguments(headers: object | null = {}) {
  const entries = Object.entries(headers ?? {});
  if (entries.some(([name, value]) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name)
    || typeof value !== 'string' || /[\r\n\0]/u.test(value))) throw new TypeError('Invalid media input HTTP headers.');
  return entries.length ? ['-headers', entries.map(([name, value]) => `${name}: ${value}\r\n`).join('')] : [];
}

export function startMediaProcess(executable: string | null, args: readonly string[],
  options: ProcessStartOptions & { input: PipeDescriptor; output?: PipeDescriptor }): ChildProcessByStdio<Writable, Readable, Readable>;
export function startMediaProcess(executable: string | null, args: readonly string[],
  options?: ProcessStartOptions & { output?: PipeDescriptor }): CapturedChildProcess;
export function startMediaProcess(executable: string | null, args: readonly string[], options: ProcessStartOptions): MediaChildProcess;
export function startMediaProcess(executable: string | null, args: readonly string[],
  { environment, cwd, input = 'ignore', output = 'pipe' }: ProcessStartOptions = {}): ChildProcess {
  // An unset probe path follows the same startup failure path as Node spawn.
  if (executable === null) {
    throw Object.assign(new TypeError('The "file" argument must be of type string. Received null'), { code: 'ERR_INVALID_ARG_TYPE' });
  }
  if (cwd && /[\\/]/u.test(executable) && !path.isAbsolute(executable)) executable = path.resolve(executable);
  // HTTP media reaches FFmpeg through a loopback bridge. Only the server
  // decides the upstream route, never an inherited proxy for a local URL.
  const env = Object.fromEntries(Object.entries(environment ?? process.env)
    .filter(([name]) => !/^(?:http|https|all|no)_proxy$/iu.test(name)));
  return spawn(executable, args, { shell: false, windowsHide: true, env, cwd, stdio: [input, output, 'pipe'] });
}

const failure = (code: string, message: string, cause?: unknown) =>
  Object.assign(new StorageError(code, message), cause === undefined ? {} : { cause });
const checkAbort = (signal?: AbortSignal) => {
  if (signal?.aborted) throw failure('cancelled', 'Media probing was cancelled.', signal.reason);
};

function redactSensitiveString(value: string) {
  if (typeof value !== 'string') return value;
  return value
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@:]+):([^/\s@]+)@/giu, '$1***:***@')
    .replace(/(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/)[a-f0-9]{32,}/giu, '$1[redacted]');
}

function redactArgs(args: readonly string[]) {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (arg === '-headers' && i + 1 < args.length) {
      result.push(arg, '[redacted]');
      i++;
    } else {
      result.push(redactSensitiveString(arg));
    }
  }
  return result;
}

export async function captureMediaProcess(executable: string | null, args: readonly string[],
  { signal, environment, timeoutMs, priority, progress, maxOutputBytes, onCleanupError, retainStderrTail = false }: MediaProcessCaptureOptions) {
  checkAbort(signal);
  let child: CapturedChildProcess | undefined, timer: NodeJS.Timeout | undefined, killTimer: NodeJS.Timeout | undefined;
  let probeTimer: NodeJS.Timeout | undefined, checking: Promise<void> | undefined;
  let primary: unknown;
  const cleanupErrors: unknown[] = [], stdout: Buffer[] = [], stderr: Buffer[] = [];
  let stdoutSize = 0, stderrSize = 0;
  const maxStderrBytes = 1024 * 1024;
  const stop = (error: unknown) => {
    primary ??= error;
    const running = child;
    if (!running || running.exitCode !== null || running.signalCode !== null) return;
    try { running.kill(); } catch (error) { cleanupErrors.push(error); }
    if (!killTimer) {
      killTimer = setTimeout(() => {
        if (running.exitCode === null && running.signalCode === null) {
          try { running.kill('SIGKILL'); } catch (error) { cleanupErrors.push(error); }
        }
      }, 1000); killTimer.unref();
    }
  };
  const onAbort = () => stop(failure('cancelled', 'Media probing was cancelled.', signal?.reason));
  try {
    try { child = startMediaProcess(executable, args, { environment }); }
    catch (error) { throw failure('unavailable', 'The media process could not start.', error); }
    const running = child;
    if (priority !== undefined && running.pid !== undefined) {
      // Some platforms require additional privileges to raise priority. The
      // native encoder still runs the job with its inherited priority.
      try { setPriority(running.pid, priority); }
      catch { debug('Could not set priority %d for media process %d', priority, running.pid); }
    }
    const done = new Promise<number | null>(resolve => {
      running.once('error', error => {
        const startup = failure('unavailable', 'The media process could not start.', error);
        if (primary === undefined) primary = startup; else cleanupErrors.push(startup);
      });
      running.once('close', resolve);
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    if (timeoutMs !== undefined) { timer = setTimeout(() => stop(failure('timeout', 'Media probing timed out.')), timeoutMs); timer.unref(); }
    if (progress) {
      const active = () => primary === undefined && running.exitCode === null && running.signalCode === null;
      const poll = () => {
        probeTimer = setTimeout(() => {
          if (!active()) return;
          checking = Promise.resolve().then(() => progress.advanced()).then(advanced => {
            if (!active()) return;
            if (advanced) poll();
            else stop(failure('timeout', 'The media process stopped making progress.'));
          }, error => { if (active()) stop(error); });
        }, progress.intervalMs);
        probeTimer.unref();
      };
      poll();
    }
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutSize += chunk.length;
      if (stdoutSize > maxOutputBytes) stop(failure('invalid-response', 'Media process output exceeded the configured limit.'));
      else stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (maxOutputBytes === Infinity) {
        stderrSize += chunk.length;
        stderr.push(chunk);
        return;
      }
      if (retainStderrTail) {
        if (chunk.length >= maxStderrBytes) {
          stderr.length = 0;
          stderr.push(chunk.subarray(chunk.length - maxStderrBytes));
          stderrSize = maxStderrBytes;
          return;
        }
        stderr.push(chunk);
        stderrSize += chunk.length;
        while (stderrSize > maxStderrBytes && stderr.length > 1) {
          const removed = stderr[0];
          stderr.shift();
          stderrSize -= removed.length;
        }
        if (stderrSize > maxStderrBytes && stderr.length === 1) {
          const excess = stderrSize - maxStderrBytes;
          stderr[0] = stderr[0].subarray(excess);
          stderrSize = maxStderrBytes;
        }
        return;
      }
      stderrSize += chunk.length;
      if (stderrSize <= maxStderrBytes) stderr.push(chunk);
    });
    const readError = (error: Error) => { if (primary !== undefined) cleanupErrors.push(error); stop(error); };
    child.stdout.once('error', readError); child.stderr.once('error', readError);
    await done;
  } catch (error) { primary ??= error; }
  finally {
    clearTimeout(timer); clearTimeout(killTimer); clearTimeout(probeTimer);
    signal?.removeEventListener('abort', onAbort);
    // A caller may delete the output directory immediately after capture.
    await checking;
  }
  if (onCleanupError) for (const error of [...cleanupErrors]) {
    try { onCleanupError(error); } catch (error) { cleanupErrors.push(error); }
  }
  const errors = primary === undefined ? cleanupErrors : [primary, ...cleanupErrors];
  if (errors.length) {
    const error = operationFailure(errors, 'Media process cleanup failed.');
    const diagnostic = { executable, args: redactArgs(args), pid: child?.pid ?? null, exitCode: child?.exitCode ?? null, signal: child?.signalCode ?? null,
      stdout: redactSensitiveString(Buffer.concat(stdout).toString('utf8')), stderr: redactSensitiveString(Buffer.concat(stderr).toString('utf8')) };
    if ((typeof error === 'object' && error !== null) || typeof error === 'function') Object.assign(error, { process: diagnostic });
    throw error;
  }
  // All started processes have emitted close before their result is exposed.
  if (!child) throw failure('unavailable', 'The media process could not start.');
  return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exitCode: child.exitCode,
    signal: child.signalCode, pid: child.pid };
}
