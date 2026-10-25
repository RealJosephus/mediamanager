import { spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';

export function forceKillProcessTree(child: ChildProcess) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    try {
      const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
      if (result.status === 0) return;
    } catch { /* try terminating the owned process directly */ }
  }
  try { child.kill('SIGKILL'); } catch { /* best effort */ }
}

export interface NativeShutdownOutcome {
  pid?: number;
  shutdownStatus: number | null;
  forced: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stopped: boolean;
}

/** Reclaim an owned oracle process; forced or unsuccessful shutdown never verifies a write barrier. */
export async function stopNativeReference(child: ChildProcess, requestShutdown: () => number | Promise<number>,
  record: (outcome: NativeShutdownOutcome) => unknown, { timeoutMilliseconds = 10000, killTimeoutMilliseconds = 5000 } = {}) {
  let shutdownStatus: number | null = null, forced = false, failure: unknown;
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    const ended = once(child, 'exit');
    ended.catch(() => {});
    let killTimer: NodeJS.Timeout | undefined, finalTimer: NodeJS.Timeout | undefined, requestTimer: NodeJS.Timeout | undefined;
    const { promise: hardDeadline, resolve: resolveFinal } = Promise.withResolvers<void>();
    const primaryTimer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      forced = true;
      // On Windows SIGTERM terminates the parent and loses its process tree.
      if (process.platform === 'win32') forceKillProcessTree(child);
      else try { child.kill('SIGTERM'); } catch { /* continue to escalation */ }
      killTimer = setTimeout(() => {
        forceKillProcessTree(child);
        finalTimer = setTimeout(() => {
          failure ??= new Error('Native reference did not exit after forced termination.');
          resolveFinal();
        }, killTimeoutMilliseconds);
        finalTimer.unref();
      }, killTimeoutMilliseconds);
      killTimer.unref();
    }, timeoutMilliseconds);
    primaryTimer.unref();
    try {
      const requestTimeout = new Promise<never>((_resolve, reject) => {
        requestTimer = setTimeout(() => reject(new Error('Shutdown HTTP request timed out.')), timeoutMilliseconds);
      });
      shutdownStatus = await Promise.race([Promise.resolve().then(() => requestShutdown()), requestTimeout]);
    } catch (error) {
      failure = error;
    } finally {
      clearTimeout(requestTimer);
    }
    try {
      await Promise.race([ended, hardDeadline]);
    } catch (error) {
      failure ??= error;
    } finally {
      clearTimeout(primaryTimer);
      clearTimeout(killTimer);
      clearTimeout(finalTimer);
    }
  }
  const outcome = { pid: child.pid, shutdownStatus, forced, exitCode: child.exitCode, signalCode: child.signalCode,
    stopped: child.exitCode !== null || child.signalCode !== null };
  await record(outcome);
  if (failure || shutdownStatus !== 204 || forced || child.exitCode !== 0 || child.signalCode !== null) {
    throw new Error('Native reference did not complete an HTTP 204 shutdown with exit code 0.', { cause: failure });
  }
  return outcome;
}
