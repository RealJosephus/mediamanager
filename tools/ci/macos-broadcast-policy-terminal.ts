import type { BinaryLike } from 'node:crypto';
import type { PathLike } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { darwinProcessInspector, sameProcessBirth, sameProcessIdentity as sameIdentity } from './macos-process-identity.ts';
import { signalProcess } from './macos-process-signal.ts';

const inspector = await darwinProcessInspector(), identity = inspector.identity;

// The proof keeps the existing actual Terminal/ordinary UID admission boundary.
// It does not add a mode or alter the formal network-context/CI runner.
// https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy
export const terminalBundle = '/System/Applications/Utilities/Terminal.app';
export const terminalProgram = terminalBundle + '/Contents/MacOS/Terminal';
export const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
export const failure = (error: unknown): Record<string, unknown> => {
  const errorFields = error as Record<string, unknown> & { errors: readonly unknown[] };
  return ({ name: errorFields.name, message: errorFields.message, code: errorFields.code, status: errorFields.status,
  signal: errorFields.signal, stack: errorFields.stack, errors: errorFields.errors?.map(failure) });
};
const shellQuote = (value: string | Buffer<ArrayBuffer | SharedArrayBuffer> | URL | FileHandle) => "'" + (value as string).replaceAll("'", "'\\''") + "'";
export const command = (file: string, args: string[]) => execFileSync(file, args, { encoding: 'utf8', timeout: 15000,
  env: { ...process.env, LANG: 'C', LC_ALL: 'C', TZ: 'UTC' }, stdio: ['ignore', 'pipe', 'pipe'] });
export async function save(filename: PathLike | FileHandle, value: unknown) {
  await writeFile(filename, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}
export async function maybeJson(filename: string | Buffer<ArrayBuffer | SharedArrayBuffer> | URL | FileHandle) {
  try { return JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) { if ((error as { code: unknown }).code === 'ENOENT') return null; throw error; }
}
function terminals() {
  return inspector.namedProcesses('Terminal', process.getuid!()).map(value => value.pid);
}
async function waitGone(value: null | import('./macos-process-identity.ts').ProcessIdentity, milliseconds: number) {
  const deadline = Date.now() + milliseconds;
  while (sameProcessBirth(identity(value!.pid), value) && Date.now() < deadline) await delay(100);
  return !sameProcessBirth(identity(value!.pid), value);
}
export async function runPolicyTerminal(scope: { uid: number; terminalSha256: string; repository: string; nodeExecutable: string; workerFile: string; stdoutFile: string; stderrFile: string; nonce: string; head: string; actualCloseFile: string | PathLike | FileHandle; terminalHelperSha256: unknown; exitFile: PathLike | FileHandle; startedFile: PathLike | FileHandle; admissionFile: PathLike | FileHandle; aliveFile: PathLike | FileHandle; terminalRecordFile: PathLike | FileHandle }, scopeFile: string, onAlive: (arg: { allSocketsClosed: unknown; }) => unknown, signal: AbortSignal) {
  assert.equal(process.getuid!(), scope.uid); assert.notEqual(scope.uid, 0);
  assert.deepEqual(terminals(), [], 'An existing Terminal prevents isolated proof ownership.');
  const consoleOwner = command('/usr/bin/stat', ['-f', '%Su:%u', '/dev/console']).trim();
  assert.equal(Number(consoleOwner.split(':').at(-1)), scope.uid);
  command('/bin/launchctl', ['print', 'gui/' + scope.uid]);
  command('/usr/bin/codesign', ['--verify', '--strict', terminalBundle]);
  assert.equal(hash(await readFile(terminalProgram)), scope.terminalSha256);
  const privateRoot = await mkdtemp(path.join(process.env.RUNNER_TEMP!, 'mediamanager-policy-terminal-'));
  await chmod(privateRoot, 0o700);
  const executable = path.join(privateRoot, 'proof.command');
  // The shell's wait result is independent of the packet worker's own report.
  // Normal success requires both; no signal handler targets an unbound PID.
  const script = '#!/bin/sh\numask 077\ncd ' + shellQuote(scope.repository) + '\n' + shellQuote(scope.nodeExecutable)
    + ' ' + shellQuote(scope.workerFile) + ' ' + shellQuote(scopeFile)
    + ' >' + shellQuote(scope.stdoutFile) + ' 2>' + shellQuote(scope.stderrFile) + ' &\nchild=$!\nwait "$child"\nstatus=$?\n'
    + '(set -C; printf \'{"kind":"actual-shell-wait","pid":%s,"code":%s,"nonce":"' + scope.nonce + '","head":"' + scope.head
    + '"}\\n\' "$child" "$status" >' + shellQuote(scope.actualCloseFile + '.pending') + ')\n'
    + '/bin/ln ' + shellQuote(scope.actualCloseFile + '.pending') + ' ' + shellQuote(scope.actualCloseFile)
    + ' && /bin/rm ' + shellQuote(scope.actualCloseFile + '.pending') + '\nexit "$status"\n';
  await writeFile(executable, script, { flag: 'wx', mode: 0o700 });
  const initialRecord = { context: 'actual-terminal-session', uid: scope.uid, head: scope.head, nonce: scope.nonce,
    wrapperSha256: scope.terminalHelperSha256, commandSha256: hash(Buffer.from(script)), consoleOwner,
    environmentWrittenToArtifact: false, cleanupCompleted: false, cleanupErrors: [] as Record<string, unknown>[], createdAt: new Date().toISOString() };
  const record: typeof initialRecord & {
    ownedProcesses?: import('./macos-process-identity.ts').ProcessIdentity[];
    terminal?: { pid: number; parentPid: number; uid: number; gid: number; executable: string; uniqueId: string; parentUniqueId: string; pidVersion: number; originalParentPidVersion: number; executableUuid: string; };
    worker?: unknown;
    startedReceipt?: unknown;
    admittedAt?: string;
    actualChildWait?: typeof actualClose;
    workerExitReceipt?: typeof complete;
    error?: ReturnType<typeof failure>;
    descendantsBeforeClose?: unknown;
    workerAfterClose?: null | import('./macos-process-identity.ts').ProcessIdentity;
    terminalAfterClose?: null | import('./macos-process-identity.ts').ProcessIdentity;
    privateDirectoryRemoved?: boolean;
    finishedAt?: string;
  } = initialRecord;
  let launched = false, terminal: { pid: number; parentPid: number; uid: number; gid: number; executable: string; uniqueId: string; parentUniqueId: string; pidVersion: number; originalParentPidVersion: number; executableUuid: string; } | undefined, worker, complete: Awaited<ReturnType<typeof maybeJson>>, actualClose: Awaited<ReturnType<typeof maybeJson>>, problem, phaseAdmitted = false;
  const owned = new Map<number, import('./macos-process-identity.ts').ProcessIdentity>();
  const observeOwned = () => {
    for (const [pid, original] of owned) {
      const current = identity(pid);
      if (current && sameProcessBirth(current, original)) owned.set(pid, current); else owned.delete(pid);
    }
    for (const root of [...owned.values()].filter((value) => !owned.has(value.parentPid))) {
      for (const child of inspector.descendants(root)) owned.set(child.pid, child);
    }
    record.ownedProcesses = [...owned.values()]; return record.ownedProcesses;
  };
  const signalOwned = (expected: null | import('./macos-process-identity.ts').ProcessIdentity, requested: string) => {
    observeOwned(); const current = owned.get(expected!.pid);
    if (!sameProcessBirth(current!, expected)) return false;
    return signalProcess(inspector, current!, requested);
  };
  const bindTerminal = () => {
    if (terminal) return;
    const candidates = inspector.namedProcesses('Terminal', scope.uid).filter(value => value.executable === terminalProgram);
    assert.ok(candidates.length <= 1, 'New Terminal ownership is ambiguous.');
    if (candidates.length) { record.terminal = terminal = candidates[0]; owned.set(terminal.pid, terminal); }
  };
  try {
    signal?.throwIfAborted();
    command('/usr/bin/open', ['-n', '-a', terminalBundle, executable]); launched = true;
    const deadline = Date.now() + 60000;
    while (!(complete = await maybeJson(scope.exitFile)) || !(actualClose = await maybeJson(scope.actualCloseFile))) {
      signal?.throwIfAborted(); assert.ok(Date.now() < deadline, 'The bounded policy proof did not complete.');
      bindTerminal();
      observeOwned();
      const started = await maybeJson(scope.startedFile);
      if (started && !worker) {
        assert.equal(started.nonce, scope.nonce); assert.equal(started.head, scope.head); assert.equal(started.uid, scope.uid);
        assert.ok(sameIdentity(terminal!, started.terminal));
        assert.equal(hash(await readFile(started.terminal.executable)), scope.terminalSha256);
        assert.ok(sameIdentity(identity(started.identity.pid), started.identity));
        assert.ok(inspector.descendants(terminal!).some(value => sameIdentity(value, started.identity)));
        owned.set(started.identity.pid, started.identity);
        record.worker = worker = started.identity; record.startedReceipt = started;
        await save(scope.admissionFile, { nonce: scope.nonce, head: scope.head, worker, terminal });
        record.admittedAt = new Date().toISOString();
      }
      const alive = await maybeJson(scope.aliveFile);
      if (alive && !phaseAdmitted) {
        assert.ok(worker && alive.nonce === scope.nonce && sameIdentity(alive.identity, worker));
        phaseAdmitted = true; await onAlive(alive);
      }
      await delay(100);
    }
    assert.equal(complete.nonce, scope.nonce); assert.equal(complete.head, scope.head);
    assert.ok(sameIdentity(complete.identity, worker));
    assert.equal(actualClose.nonce, scope.nonce); assert.equal(actualClose.head, scope.head);
    assert.equal(actualClose.pid, worker.pid); assert.equal(actualClose.code, 0); record.actualChildWait = actualClose;
    record.workerExitReceipt = complete;
    assert.equal(complete.code, 0); assert.equal(complete.signal, null); assert.equal(complete.allSocketsClosed, true);
  } catch (error) { problem = error; record.error = failure(error); }
  finally {
    const errors: Array<Error> = [];
    try {
      if (launched && !terminal) {
        const bindDeadline = Date.now() + 5000;
        while (!terminal && Date.now() < bindDeadline) { bindTerminal(); if (!terminal) await delay(100); }
        assert.ok(terminal, 'The launched Terminal has no bound identity; its cleanup cannot be certified.');
      }
    } catch (error) { errors.push((error as Error)); }
    try {
      if (worker && sameProcessBirth(identity(worker.pid), worker)) {
        if (problem) signalOwned(worker, 'SIGTERM');
        if (!(await waitGone(worker, 10000))) {
          signalOwned(worker, 'SIGKILL'); await waitGone(worker, 3000);
          throw new Error('The proof worker required forced termination.');
        }
      }
    } catch (error) { errors.push((error as Error)); }
    try {
      if (terminal && sameProcessBirth(identity(terminal.pid), terminal)) {
        const children = observeOwned().filter((value) => value.pid !== terminal!.pid); record.descendantsBeforeClose = children;
        signalOwned(terminal, 'SIGTERM');
        if (!(await waitGone(terminal, 5000))) {
          signalOwned(terminal, 'SIGKILL'); await waitGone(terminal, 3000);
          throw new Error('The proof Terminal required forced termination.');
        }
        for (const value of children) assert.ok(await waitGone(value, 3000), 'An owned Terminal descendant survived.');
      }
    } catch (error) { errors.push((error as Error)); }
    try {
      for (const child of (observeOwned() as { toReversed: () => Array<null | import('./macos-process-identity.ts').ProcessIdentity> }).toReversed()) {
        signalOwned(child, 'SIGTERM');
        if (!(await waitGone(child, 3000))) {
          signalOwned(child, 'SIGKILL'); await waitGone(child, 3000);
          errors.push(new Error('An owned proof descendant required forced termination.'));
        }
      }
      assert.ok(!launched || terminal || terminals().length === 0, 'The launched Terminal could not be bound.');
      record.workerAfterClose = worker ? identity(worker.pid) : null;
      record.terminalAfterClose = terminal ? identity(terminal.pid) : null;
      assert.ok(!worker || !sameProcessBirth(record.workerAfterClose, worker));
      assert.ok(!terminal || !sameProcessBirth(record.terminalAfterClose, terminal));
      assert.deepEqual(observeOwned(), [], 'Bound proof processes remained after cleanup.');
      await unlink(executable); assert.deepEqual(await readdir(privateRoot), []); await rmdir(privateRoot);
      await assert.rejects(lstat(privateRoot), { code: 'ENOENT' }); record.privateDirectoryRemoved = true;
    } catch (error) { errors.push((error as Error)); }
    record.cleanupErrors = errors.map(failure); record.cleanupCompleted = errors.length === 0;
    record.finishedAt = new Date().toISOString();
    await save(scope.terminalRecordFile, record);
    if (errors.length) problem = new AggregateError([...(problem ? [problem] : []), ...errors], 'Policy Terminal cleanup failed.');
  }
  if (problem) throw problem;
  return complete;
}
