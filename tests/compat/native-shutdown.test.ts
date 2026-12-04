import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { stopNativeReference } from '../../tools/compat/native-shutdown.ts';

async function ownedProcess(t: import('node:test').TestContext, { status, exit, withDescendant = false, ignoreTerminate = false }: { status: number; exit: boolean; withDescendant?: boolean; ignoreTerminate?: boolean }) {
  const source = `const http=require('node:http');
  ${ignoreTerminate ? "process.on('SIGTERM', () => {});" : ''}
  const descendant = ${withDescendant ? `require('node:child_process').spawn(process.execPath,
    ['-e', 'setTimeout(() => {}, 15000)'], { windowsHide: true, stdio: 'ignore' })` : 'null'};
  const server=http.createServer((req,res)=>{
    res.writeHead(${status});res.end();${exit ? 'setTimeout(()=>server.close(()=>process.exit(0)),10);' : ''}
  });server.listen(0,'127.0.0.1',()=>process.stdout.write(JSON.stringify({ port: server.address().port, descendantPid: descendant?.pid })+'\\n'));`;
  const child = spawn(process.execPath, ['-e', source], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { const ended = once(child, 'exit'); child.kill(); await ended; } });
  const [bytes] = await once(child.stdout, 'data');
  const { port, descendantPid } = JSON.parse(bytes.toString());
  const origin = 'http://127.0.0.1:' + port;
  return { child, descendantPid, request: async () => {
    const response = await fetch(origin + '/System/Shutdown', { method: 'POST', signal: AbortSignal.timeout(1000) });
    await response.body?.cancel(); return response.status;
  } };
}

test('owned process verifies a successful HTTP shutdown and a normal exit', async t => {
  const { child, request } = await ownedProcess(t, { status: 204, exit: true });
  let record;
  await stopNativeReference(child, request, value => { record = value; }, { timeoutMilliseconds: 2000 });
  assert.deepEqual({ status: record!.shutdownStatus, forced: record!.forced, code: record!.exitCode, signal: record!.signalCode },
    { status: 204, forced: false, code: 0, signal: null });
});

test('an error HTTP response cannot verify a write barrier even when the process exits normally', async t => {
  const { child, request } = await ownedProcess(t, { status: 500, exit: true });
  let record;
  await assert.rejects(stopNativeReference(child, request, value => { record = value; }, { timeoutMilliseconds: 2000 }), /HTTP 204/u);
  assert.equal(record!.shutdownStatus, 500); assert.equal(record!.exitCode, 0); assert.equal(record!.stopped, true);
});

test('forced shutdown reclaims the process and rejects a successful HTTP response as a write barrier', async t => {
  const withDescendant = process.platform === 'win32';
  const { child, descendantPid, request } = await ownedProcess(t,
    { status: 204, exit: false, withDescendant, ignoreTerminate: !withDescendant });
  let record;
  await assert.rejects(stopNativeReference(child, request, value => { record = value; },
    { timeoutMilliseconds: 500, killTimeoutMilliseconds: 100 }), /HTTP 204/u);
  assert.equal(record!.shutdownStatus, 204); assert.equal(record!.forced, true); assert.equal(record!.stopped, true);
  if (withDescendant) {
    assert.ok(descendantPid);
    const deadline = AbortSignal.timeout(5000);
    for (;;) {
      try { process.kill(descendantPid, 0); }
      catch (error) { assert.equal(failureProperty(error, 'code'), 'ESRCH'); break; }
      await delay(20, undefined, { signal: deadline });
    }
  } else assert.equal(record!.signalCode, 'SIGKILL');
});

test('D14-06: stopNativeReference bounds a pending shutdown response after normal process exit', async t => {
  const { child, request } = await ownedProcess(t, { status: 204, exit: true });
  let recorded;
  await assert.rejects(
    stopNativeReference(
      child,
      async () => { await request(); return new Promise(() => {}); },
      outcome => { recorded = outcome; },
      { timeoutMilliseconds: 500 },
    ),
    error => failureProperty(failureProperty(error, 'cause'), 'message') === 'Shutdown HTTP request timed out.',
  );
  assert.equal(recorded!.forced, false);
  assert.equal(recorded!.stopped, true);
  assert.equal(recorded!.exitCode, 0);
  assert.equal(recorded!.shutdownStatus, null);
});
