import assert from 'node:assert/strict';
import { constants, getPriority } from 'node:os';
import test from 'node:test';
import { captureMediaProcess } from '../../src/media-execution/process.js';
import { trickplayPriority } from '../../src/media-execution/trickplay.js';

const waiting = ['-e', 'setInterval(() => {}, 1000)'];
const options = { timeoutMs: 10000, maxOutputBytes: 1024 };

test('trickplay uses native priority classes and lowers only the encoder process', async () => {
  const priority = constants.priority;
  for (const [name, code, target] of [
    ['Idle', 64, priority.PRIORITY_LOW], ['BelowNormal', 16384, priority.PRIORITY_BELOW_NORMAL],
    ['Normal', 32, priority.PRIORITY_NORMAL], ['AboveNormal', 32768, priority.PRIORITY_ABOVE_NORMAL],
    ['High', 128, priority.PRIORITY_HIGH], ['RealTime', 256, priority.PRIORITY_HIGHEST],
  ] as const) {
    assert.equal(trickplayPriority(name), target);
    assert.equal(trickplayPriority(code), target);
  }
  assert.equal(trickplayPriority(undefined), undefined);
  assert.equal(trickplayPriority(-5), undefined);
  const initial = getPriority();
  const captured = await captureMediaProcess(process.execPath, ['-e', 'console.log(require("node:os").getPriority())'],
    { ...options, priority: trickplayPriority('Idle') });
  assert.equal(captured.exitCode, 0);
  assert.equal(captured.stdout.toString().trim(), String(priority.PRIORITY_LOW));
  assert.equal(getPriority(), initial);
});

test('progress extends extraction until an entire interval passes without output', async () => {
  let probes = 0;
  await assert.rejects(captureMediaProcess(process.execPath, waiting, {
    ...options, progress: { intervalMs: 50, async advanced() { return ++probes < 3; } },
  }), { code: 'timeout', message: /stopped making progress/ });
  assert.equal(probes, 3);
});

test('a progress read failure stops the child and retains the original error', async () => {
  const failed = new Error('Cannot list output directory');
  await assert.rejects(captureMediaProcess(process.execPath, waiting, {
    ...options, progress: { intervalMs: 10, advanced() { throw failed; } },
  }), error => error === failed);
});

test('cancellation drains the current progress read before the caller can release its directory', async () => {
  const controller = new AbortController();
  const pending = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<boolean>();
  let probes = 0;
  let drained = false;
  const result = captureMediaProcess(process.execPath, waiting, {
    ...options, signal: controller.signal, progress: { intervalMs: 10, async advanced() {
      probes++;
      pending.resolve();
      const advanced = await ready.promise;
      drained = true;
      return advanced;
    } },
  });
  await pending.promise;
  controller.abort();
  ready.resolve(false);
  await assert.rejects(result, { code: 'cancelled' });
  assert.ok(drained);
  assert.equal(probes, 1);
});
