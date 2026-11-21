import { spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

export const detachedProcessGroup = process.platform !== 'win32';

export function windowsBatchArguments(entry: string, args: readonly string[]): string[] {
  const command = [entry, ...args];
  if (command.some(value => /[&|<>^%!"\r\n]/u.test(value))) throw new Error('Unsupported characters in a Windows batch argument.');
  return ['/d', '/v:off', '/s', '/c', '"' + command.map(value => `"${value}"`).join(' ') + '"'];
}

export function stopOwnedProcessTree(child: ChildProcess): () => void {
  const pid = child.pid;
  if (!pid) return () => {};
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    if (result.status !== 0) child.kill('SIGKILL');
    return () => {};
  }

  const signalGroup = (signal: NodeJS.Signals) => {
    try { process.kill(-pid, signal); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) child.kill(signal); }
  };
  signalGroup('SIGTERM');
  const escalation = setTimeout(() => signalGroup('SIGKILL'), 5000);
  escalation.unref();
  return () => {
    clearTimeout(escalation);
    signalGroup('SIGKILL');
  };
}
