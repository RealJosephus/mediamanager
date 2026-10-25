import assert from 'node:assert/strict';
import { createHash, type BinaryLike } from 'node:crypto';
import { spawn } from 'node:child_process';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { validationExecutable } from '../../tools/validation/paths.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { FileDescription } from '../../tools/validation/file-inputs.ts';
import { fixtureObject, fixtureString, requireFixture } from '../helpers/required-fixture.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');

type HolderCompletion = { code: number | null; signal: NodeJS.Signals | null } | { error: string };
type FileAccess = { succeeded: boolean; bytes?: string; error?: { code: unknown; message: unknown } };
type AccessObservation = { phase: 'before-operation' | 'after-operation'; read: FileAccess; write: FileAccess };

export interface NativeFileReceipt {
  name?: string;
  pid?: number;
  nodeAccess?: AccessObservation[];
  completion?: HolderCompletion;
  stderr?: string;
  completed?: string;
  afterSha256?: string;
  error?: unknown;
}

async function nodeAccess(filename: string) {
  let read: FileAccess, write: FileAccess;
  try { read = { succeeded: true, bytes: (await readFile(filename)).toString('base64') }; }
  catch (error) { read = { succeeded: false, error: { code: failureProperty(error, 'code'), message: failureProperty(error, 'message') } }; }
  try { const handle = await open(filename, 'r+'); try { write = { succeeded: true }; } finally { await handle.close(); } }
  catch (error) { write = { succeeded: false, error: { code: failureProperty(error, 'code'), message: failureProperty(error, 'message') } }; }
  return { read, write };
}

export async function holdNativeFile({ record, filename, mode, receipt }: {
  record: { dotnet: FileDescription; oracleAssembly: FileDescription | null };
  filename: string;
  mode: string;
  receipt: NativeFileReceipt;
}) {
  assert.ok(mode === 'read' || mode === 'none');
  const executable = validationExecutable('dotnet');
  assert.equal(hash(await readFile(executable)), record.dotnet.sha256);
  const assembly = requireFixture(record.oracleAssembly, 'current native holder assembly');
  assert.equal(hash(await readFile(assembly.filename)), assembly.sha256);
  const args = [assembly.filename, 'hold-file', filename, mode];
  const messages: Record<string, unknown>[] = [];
  const access: AccessObservation[] = [];
  Object.assign(receipt, { executable, args, filename, mode, started: new Date().toISOString(),
    beforeSha256: hash(await readFile(filename)), messages, nodeAccess: access });
  const child = spawn(executable, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  receipt.pid = child.pid;
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let pending: PromiseWithResolvers<Record<string, unknown>> | undefined;
  let failure: unknown;
  let completed: HolderCompletion | undefined;
  let stderr = '';
  const queue: Record<string, unknown>[] = [];
  const fail = (error: unknown) => { failure ??= error; pending?.reject(error); pending = undefined; };
  lines.on('line', line => {
    try {
      const message = fixtureObject(JSON.parse(line) as unknown); messages.push(message);
      if (pending) { pending.resolve(message); pending = undefined; } else queue.push(message);
    } catch (error) { fail(error); }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text: string) => { stderr += text; });
  child.stdin.on('error', fail);
  const completion = new Promise<HolderCompletion>(resolve => {
    child.once('error', error => { completed = { error: error.message }; fail(error); resolve(completed); });
    child.once('close', (code, signal) => {
      completed = { code, signal }; resolve(completed);
      if (pending) fail(new Error('Native file holder exited before acknowledging the request.'));
    });
  });
  async function response(phase: 'ready' | 'held' | 'released') {
    if (failure) throw failure;
    let message = queue.shift();
    if (!message) {
      if (completed) throw new Error('Native file holder exited before acknowledging the request.');
      pending = Promise.withResolvers<Record<string, unknown>>();
      const timer = setTimeout(() => fail(new Error('Native file holder did not acknowledge ' + phase + '.')), 5000);
      timer.unref();
      try { message = await pending.promise; }
      finally { clearTimeout(timer); }
    }
    assert.equal(message.phase, phase);
    assert.equal(path.resolve(fixtureString(message, 'filename')), path.resolve(filename));
    assert.equal(message.mode, mode);
    assert.equal(message.pid, child.pid);
  }
  async function stop() {
    if (!completed) child.kill();
    receipt.completion = await completion; receipt.stderr = stderr;
    receipt.completed = new Date().toISOString(); lines.close();
  }
  function assertAlive(message: string) {
    assert.equal(completed, undefined, message);
    assert.equal(child.exitCode, null, message);
    assert.equal(child.signalCode, null, message);
  }
  try {
    await response('ready');
    assertAlive('Native file holder must remain alive after readiness.');
    access.push({ phase: 'before-operation', ...await nodeAccess(filename) });
  } catch (error) { receipt.error = failureProperty(error, 'message'); await stop(); throw error; }
  let released: Promise<NativeFileReceipt> | undefined;
  return {
    async inspect() {
      assertAlive('Native file holder must remain alive throughout the operation.');
      child.stdin.write('inspect\n'); await response('held');
      access.push({ phase: 'after-operation', ...await nodeAccess(filename) });
    },
    release() {
      return released ??= (async () => {
        try {
          assertAlive('Native file holder must remain alive until release.');
          child.stdin.end('release\n'); await response('released');
          receipt.completion = await completion;
          assert.deepEqual(receipt.completion, { code: 0, signal: null });
          receipt.afterSha256 = hash(await readFile(filename));
        } catch (error) { receipt.error = failureProperty(error, 'message'); throw error; }
        finally { await stop(); }
        return receipt;
      })();
    },
  };
}
