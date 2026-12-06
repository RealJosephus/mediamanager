import assert from 'node:assert/strict';
import { createHash, type BinaryLike } from 'node:crypto';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { failureProperty } from '../../../../src/core/operation-failure.js';
import { validationExecutable } from '../../../../tools/validation/paths.ts';
import { describeFile } from '../../../../tools/validation/inventory.ts';
import type { FileDescription } from '../../../../tools/validation/file-inputs.ts';
import { fixtureObject, fixtureRows, fixtureString, requireFixture } from '../../../helpers/required-fixture.ts';
import type { FileAdmission } from './observations.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const inside = (root: string, filename: string) => {
  const relative = path.relative(root, filename);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
const errorFields = (error: unknown) => ({ code: failureProperty(error, 'code'), message: failureProperty(error, 'message') });

type FileMode = 'write' | 'delete';
type HolderCompletion = { code: number | null; signal: NodeJS.Signals | null } | { error: string };
export interface FileHolderReceipt {
  pid?: number;
  beforeSha256?: string;
  admission?: FileAdmission;
  completion?: HolderCompletion;
  stderr?: string;
  loadedAssemblies?: object[];
  helperAfter?: FileDescription;
  afterFile?: FileDescription;
  error?: unknown;
}

async function nodeAccess(filename: string, mode: FileMode, deletionProbePath?: string): Promise<FileAdmission> {
  let read: FileAdmission['read'];
  let operation: FileAdmission['operation'];
  try { read = { succeeded: true, bytes: (await fs.readFile(filename)).toString('base64') }; }
  catch (error) { read = { succeeded: false, error: errorFields(error) }; }
  try {
    if (mode === 'delete') await fs.unlink(requireFixture(deletionProbePath, 'owned deletion admission file'));
    else { const handle = await fs.open(filename, 'r+'); await handle.close(); }
    operation = { succeeded: true };
  } catch (error) { operation = { succeeded: false, error: errorFields(error) }; }
  return { read, operation };
}

/** Real current Native handles; Node measures its own admission before mutation. */
export async function holdMutationFile({ record, filename, mode, receipt }: {
  record: { dotnet: FileDescription; oracleAssembly: FileDescription | null };
  filename: string;
  mode: FileMode;
  receipt: FileHolderReceipt;
}) {
  assert.ok(['write', 'delete'].includes(mode));
  const executable = validationExecutable('dotnet');
  const assembly = requireFixture(record.oracleAssembly, 'current native holder assembly');
  assert.equal(hash(await fs.readFile(executable)), record.dotnet.sha256);
  assert.equal(hash(await fs.readFile(assembly.filename)), assembly.sha256);
  const helperDirectory = path.dirname(assembly.filename), helperBefore = await describeFile(helperDirectory);
  const args = [assembly.filename, 'hold-file', filename, mode];
  const messages: Record<string, unknown>[] = [];
  Object.assign(receipt, { executable, args, filename, mode, beforeSha256: hash(await fs.readFile(filename)), messages, helperBefore });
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
      const message = fixtureObject(JSON.parse(line) as unknown);
      messages.push(message);
      if (pending) { pending.resolve(message); pending = undefined; }
      else queue.push(message);
    } catch (error) { fail(error); }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text: string) => { stderr += text; });
  child.stdin.on('error', fail);
  const completion = new Promise<HolderCompletion>(resolve => {
    child.once('error', error => { completed = { error: error.message }; fail(error); resolve(completed); });
    child.once('close', (code, signal) => {
      completed ??= { code, signal };
      resolve(completed);
      if (pending) fail(new Error('Native holder ended before acknowledging the request.'));
    });
  });
  async function response(phase: 'ready' | 'held' | 'released') {
    if (failure) throw failure;
    let message = queue.shift();
    if (!message) {
      if (completed) throw new Error('Native holder ended before acknowledging the request.');
      pending = Promise.withResolvers<Record<string, unknown>>();
      const timer = setTimeout(() => fail(new Error('Native holder did not acknowledge ' + phase + '.')), 5000);
      timer.unref();
      try { message = await pending.promise; }
      finally { clearTimeout(timer); }
    }
    assert.equal(message.phase, phase);
    assert.equal(path.resolve(fixtureString(message, 'filename')), path.resolve(filename));
    assert.equal(message.mode, mode);
    assert.equal(message.pid, child.pid);
    return message;
  }
  function alive() { assert.equal(completed, undefined); assert.equal(child.exitCode, null); assert.equal(child.signalCode, null); }
  async function stop() {
    if (!completed) child.kill();
    receipt.completion = await completion;
    receipt.stderr = stderr;
    lines.close();
  }
  try {
    const ready = await response('ready');
    alive();
    let deletionProbePath;
    if (mode === 'delete') {
      deletionProbePath = fixtureString(ready, 'deletionProbePath');
      assert.equal(deletionProbePath, filename + '.admission-probe');
    }
    receipt.admission = await nodeAccess(filename, mode, deletionProbePath);
  } catch (error) { receipt.error = failureProperty(error, 'message'); await stop(); throw error; }
  let released: Promise<FileHolderReceipt> | undefined;
  return {
    async inspect() { alive(); child.stdin.write('inspect\n'); await response('held'); alive(); },
    release() {
      return released ??= (async () => {
        try {
          alive(); child.stdin.end('release\n'); await response('released');
          receipt.completion = await completion;
          assert.deepEqual(receipt.completion, { code: 0, signal: null });
          const loadedAssemblies = fixtureRows(JSON.parse(stderr.trim()) as unknown);
          receipt.loadedAssemblies = loadedAssemblies;
          const dotnetRoot = path.dirname(executable);
          for (const assembly of loadedAssemblies) {
            const filename = fixtureString(assembly, 'filename');
            assert.ok(inside(helperDirectory, filename) || inside(dotnetRoot, filename), filename);
            assert.equal((await describeFile(filename)).sha256, assembly.sha256, filename);
          }
          assert.equal(hash(await fs.readFile(executable)), record.dotnet.sha256);
          receipt.helperAfter = await describeFile(helperDirectory);
          assert.deepEqual(receipt.helperAfter, helperBefore);
          receipt.afterFile = await describeFile(filename);
        } catch (error) { receipt.error = failureProperty(error, 'message'); throw error; }
        finally { await stop(); }
        return receipt;
      })();
    },
  };
}
