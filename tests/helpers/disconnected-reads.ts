import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';

type Read = string | { route: string; body: Record<string, unknown> };
type Request = (route: string, options: { method: string; signal: AbortSignal; body?: Record<string, unknown> }) => Promise<{ status: number }>;

// The observer owns the lock until each disconnected backend has left its wait queue.
export async function assertDisconnectedReads(t: TestContext, relation: string, request: Request, reads: readonly Read[]) {
  const lock = new pg.Client({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES });
  await lock.connect();
  async function waitForReaders(expected: number, route: string, response?: () => string | number | undefined) {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const { rows } = await lock.query(`SELECT DISTINCT pid FROM pg_locks WHERE NOT granted
        AND relation = $1::regclass AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`, [relation]);
      const status = response?.();
      if (status !== undefined) assert.fail(`${route}: returned ${status} before acquiring the lock`);
      if (rows.length === expected) return;
      assert.ok(Date.now() < deadline, `${route}: expected ${expected} blocked reader(s), saw ${rows.length}`);
      await delay(25, undefined, { signal: t.signal });
    }
  }
  try {
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE ' + relation + ' IN ACCESS EXCLUSIVE MODE');
    for (const read of reads) {
      const { route, body } = typeof read === 'string' ? { route: read, body: undefined } : read;
      const controller = new AbortController();
      const method = body ? 'POST' : 'GET', label = method + ' ' + route;
      let received: string | number | undefined;
      const pending = request(route, { signal: controller.signal, method, body })
        .then(response => response.status, (error: Error) => error.name)
        .then(status => { received = status; return status; });
      try {
        await waitForReaders(1, label, () => received);
      } finally {
        controller.abort();
      }
      assert.equal(await pending, 'AbortError');
      await waitForReaders(0, label);
    }
  } finally {
    await lock.query('ROLLBACK').finally(() => lock.end());
  }
}
