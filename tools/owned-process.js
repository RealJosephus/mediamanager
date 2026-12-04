import { spawnSync } from 'node:child_process';

export const detachedProcessGroup = process.platform !== 'win32';

export function windowsBatchArguments(entry, args) {
  const command = [entry, ...args];
  if (command.some(value => /[&|<>^%!"\r\n]/u.test(value))) throw new Error('Unsupported characters in a Windows batch argument.');
  return ['/d', '/v:off', '/s', '/c', '"' + command.map(value => `"${value}"`).join(' ') + '"'];
}

export function stopOwnedProcessTree(child) {
  if (!child.pid) return () => {};
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    if (result.status !== 0) child.kill('SIGKILL');
    return () => {};
  }

  const signalGroup = signal => {
    try { process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') child.kill(signal); }
  };
  signalGroup('SIGTERM');
  const escalation = setTimeout(() => signalGroup('SIGKILL'), 5000);
  escalation.unref();
  return () => {
    clearTimeout(escalation);
    signalGroup('SIGKILL');
  };
}
