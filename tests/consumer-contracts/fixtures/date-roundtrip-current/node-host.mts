import assert from 'node:assert/strict';
import { startProductionInstance, type RunningProductionInstance } from '../../../../src/main.js';

let runtime: RunningProductionInstance | undefined;
const send = (value: object) => new Promise<void>((resolve, reject) => {
  assert.ok(process.send, 'The fixture host requires its parent IPC channel.');
  process.send(value, error => error ? reject(error) : resolve());
});
const payload = (value: unknown): unknown => value == null || typeof value !== 'object' ? value : Array.isArray(value)
  ? value.map(payload) : { ...(value instanceof Error ? { name: value.name } : {}),
    ...Object.fromEntries(Object.getOwnPropertyNames(value).map(name => [name, payload(Reflect.get(value, name))])) };
const listeners = (value: RunningProductionInstance) => value.networkHost.listeners.map(entry => ({ scheme: entry.scheme,
  address: entry.address, port: entry.port, bound: entry.bound, listening: entry.server.listening }));
try {
  runtime = await startProductionInstance({ onError: error => send({ kind: 'runtime-error', error: payload(error) }) });
  process.on('message', async message => {
    const current = runtime;
    if (message !== 'close' || !current) return;
    try {
      await current.close();
      const closedListeners = listeners(current); runtime = undefined;
      await send({ kind: 'closed', listeners: closedListeners }); process.disconnect?.();
    } catch (error) {
      await send({ kind: 'failure', error: payload(error) });
      process.exitCode = 1; process.disconnect?.();
    }
  });
  const http = runtime.networkHost.listeners.find(entry => entry.scheme === 'http');
  assert.ok(http, 'The production fixture must open its HTTP listener.');
  await send({ kind: 'ready', origin: `http://127.0.0.1:${http.port}`,
    listeners: listeners(runtime),
    requestedTimezone: process.env.TZ });
} catch (error) {
  await send({ kind: 'failure', error: payload(error) });
  await runtime?.close(); process.exitCode = 1; process.disconnect?.();
}
