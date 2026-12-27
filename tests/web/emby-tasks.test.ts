import assert from 'node:assert/strict';
import test from 'node:test';
import { embyDashboard } from './fixtures/dashboard/emby.mts';
import { id, name, endpoint, execution, triggers, installArchiveTask, type Task } from './fixtures/dashboard/archive-task.mts';

export const requiredValidationServices = ['browser', 'embyWeb', 'currentNativeSqlite', 'postgres'];

test('Emby Web runs and cancels an installed task, then manages its interval and time limit', {
  timeout: 240000,
}, async t => {
  const starts: string[] = [], snapshots = new Set<string>();
  t.after(() => t.diagnostic(JSON.stringify({ starts, snapshots: [...snapshots] })));
  const { fixture, page, settled, progress, reply, administratorRequest, inspectOnFailure, check } =
    await embyDashboard(t, { hasTouch: false }, async (server, browser) => {
      await installArchiveTask(server);
      browser.on('websocket', socket => {
        socket.on('framesent', ({ payload }) => {
          if (typeof payload !== 'string' || !payload.includes('ScheduledTasksInfoStart')) return;
          const message = JSON.parse(payload);
          if (message.MessageType === 'ScheduledTasksInfoStart') starts.push(message.Data);
        });
        socket.on('framereceived', ({ payload }) => {
          if (typeof payload !== 'string' || !payload.includes('ScheduledTasksInfo')) return;
          const message = JSON.parse(payload);
          if (message.MessageType !== 'ScheduledTasksInfo' || !Array.isArray(message.Data)) return;
          const row = message.Data.find((entry: Task) => entry.Id === id);
          if (row) snapshots.add([row.State, row.CurrentProgressPercentage, row.LastExecutionResult?.Status].join('/'));
        });
      });
    });
  // A rejected promise without an Error object loses its origin in pageerror.
  // Observe Chromium's source locations without changing the hosted page.
  const runtime = await page.context().newCDPSession(page);
  runtime.on('Runtime.exceptionThrown', ({ exceptionDetails: error }) => {
    const sources = error.stackTrace?.callFrames.slice(0, 8).map(frame => ({
      script: frame.url.split(/[?#]/u)[0].split('/').pop(), line: frame.lineNumber, column: frame.columnNumber,
    }));
    t.diagnostic(JSON.stringify({ phase: progress.phase, type: error.exception?.type, sources,
      line: error.lineNumber, column: error.columnNumber }));
  });
  await runtime.send('Runtime.enable');
  const task = page.locator('.listItem:visible').filter({ hasText: name });
  const trigger = page.locator('.listItem:visible:has(button[data-action="delete"])');
  inspectOnFailure(async () => t.diagnostic(JSON.stringify({
    task: await task.allTextContents(), triggers: await trigger.allTextContents(),
    actions: await page.locator('.listItem:visible button[data-action], .btnOption:visible').evaluateAll(elements =>
      [...new Set(elements.map(item => item.getAttribute('data-action') ?? item.getAttribute('data-id')))]),
  })));
  const read = async () => {
    const current = await administratorRequest(endpoint);
    assert.equal(current.status, 200);
    return current.json();
  };
  progress.phase = 'scheduled tasks';
  await settled();
  const url = new URL(page.url());
  url.hash = '!/scheduledtasks?serverId=' + fixture.source.serverId;
  const [inventory] = await Promise.all([reply('/ScheduledTasks'), page.goto(url.href)]);
  assert.equal(inventory.status(), 200);
  assert.equal(new URL(inventory.url()).searchParams.get('isHidden'), 'false');
  const row = (await inventory.json()).find((item: Task) => item.Id === id);
  assert.equal(row.Name, name);
  assert.equal(row.State, 'Idle');
  assert.equal('ExecutionRevision' in row, false);
  await task.waitFor();
  assert.ok(starts.includes('1000,1000'));
  progress.phase = 'start task and observe progress';
  const [started] = await Promise.all([reply(execution, 'POST'), task.locator('[data-action="scheduledtask_start"]').click()]);
  assert.equal(started.status(), 204);
  await task.getByText(/37\.0%/u).first().waitFor();
  const bar = task.locator('.itemProgressBar[title="37.0%"] .itemProgressBarForeground');
  await bar.waitFor();
  assert.equal(await bar.evaluate(element => (element as HTMLElement).style.width), '37%');
  assert.ok(snapshots.has('Running/37/'));
  progress.phase = 'cancel from task list';
  const [stopped] = await Promise.all([reply(execution + '/Delete', 'POST'), task.locator('[data-action="scheduledtask_stop"]').click()]);
  assert.equal(stopped.status(), 204);
  await task.getByText(/Cancelled/u).first().waitFor();
  assert.ok(snapshots.has('Idle//Cancelled'));
  progress.phase = 'open task details';
  const [detail] = await Promise.all([reply(endpoint), task.getByText(name, { exact: true }).click()]);
  assert.equal(detail.status(), 200);
  const initial = await detail.json();
  assert.equal(initial.LastExecutionResult.Status, 'Cancelled');
  assert.deepEqual(initial.Triggers, []);
  await page.locator('.btnAddTrigger:visible').click();
  progress.phase = 'add a two-hour interval with a ninety-minute limit';
  const form = page.locator('form:visible:has(.selectTriggerType)');
  await form.locator('.selectTriggerType').selectOption('IntervalTrigger');
  await form.locator('.selectInterval').selectOption('72000000000');
  await form.locator('.txtTimeLimit').fill('1.5');
  const [stored] = await Promise.all([reply(triggers, 'POST'), form.locator('.btnSubmit').click()]);
  assert.equal(stored.status(), 204);
  const [posted] = stored.request().postDataJSON();
  assert.equal(posted.Type, 'IntervalTrigger');
  assert.equal(posted.IntervalTicks, '72000000000');
  assert.equal(posted.MaxRuntimeTicks, 54000000000);
  await form.waitFor({ state: 'hidden' });
  await trigger.waitFor();
  assert.match(await trigger.innerText(), /1\.5/u);
  assert.deepEqual((await read()).Triggers, [{ Type: 'IntervalTrigger', IntervalTicks: 72000000000, MaxRuntimeTicks: 54000000000 }]);
  progress.phase = 'remove trigger and verify both protocols';
  await trigger.locator('button[data-action="delete"]').click();
  progress.phase = 'confirm trigger removal';
  const [removed] = await Promise.all([reply(triggers, 'POST'), page.locator('.btnOption[data-id="ok"]:visible').click()]);
  assert.equal(removed.status(), 204);
  assert.deepEqual(removed.request().postDataJSON(), []);
  await trigger.waitFor({ state: 'hidden' });
  assert.deepEqual((await read()).Triggers, []);
  await settled();
  await check();
});
