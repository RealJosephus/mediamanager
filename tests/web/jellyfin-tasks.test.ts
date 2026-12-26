import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { pluginUpdateTaskId } from '../../src/tasks/plugin-update-task.js';
import { waitForTaskCompletion } from '../helpers/wait-for-reviewed-scan.ts';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

const id = 'a4a95c645f2c48728cf66c4ca3ba578f';
const name = 'Verify archive integrity';
const endpoint = '/ScheduledTasks/' + id;
const execution = '/ScheduledTasks/Running/' + id;
const triggers = endpoint + '/Triggers';

interface Task {
  Id: string; Name: string; State: string; CurrentProgressPercentage?: number;
  LastExecutionResult?: { Status: string };
}

test('Jellyfin Web controls a plugin task live and round-trips a weekly trigger with a time limit', {
  timeout: 240000,
}, async t => {
  let phase = 'install plugin and sign in';
  const snapshots = new Set<string>();
  const writes: number[] = [];
  t.after(() => t.diagnostic(JSON.stringify({ phase, snapshots: [...snapshots], writes })));
  const { fixture, client, page, signIn, check } = await administrator(t, async server => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'web-task-'));
    try {
      await writeFile(path.join(directory, 'package.json'), JSON.stringify({
        name: 'web-task', version: '1.0.0', license: 'GPL-3.0-only', type: 'module',
        dependencies: { '@mediamanager/plugin-sdk': '0.1.0' },
        mediamanager: { id: 'web-task', name: 'Archive integrity', entry: 'index.js' },
      }));
      await writeFile(path.join(directory, 'index.js'), [
        'import { setTimeout as delay } from "node:timers/promises";',
        'import { ScheduledTaskWorker } from "@mediamanager/plugin-sdk/tasks/refresh-library-task";',
        'export async function activate(context) {',
        '  await context.register("task", { create: options => new ScheduledTaskWorker({',
        '    ...options, definition: ' + JSON.stringify({
          id, name, key: 'VerifyArchive', category: 'Maintenance', description: 'Verify archive contents.', defaultTriggers: [],
        }) + ',',
        '    async run({ signal, reportProgress }) {',
        '      for (let attempt = 0; attempt < 240; attempt++) {',
        '        reportProgress(37);',
        '        await delay(250, undefined, { signal });',
        '      }',
        '    }',
        '  }) });',
        '}',
      ].join('\n'));
      assert.equal((await server.application.plugins.install(directory)).status, 'active');
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, false, browser => browser.on('websocket', socket => {
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.includes('ScheduledTasksInfo')) return;
      const message = JSON.parse(payload);
      if (message.MessageType !== 'ScheduledTasksInfo' || !Array.isArray(message.Data)) return;
      const task = message.Data.find((entry: Task) => entry.Id === id);
      if (task) snapshots.add([task.State, task.CurrentProgressPercentage, task.LastExecutionResult?.Status].join('/'));
    });
  }));
  const response = (method: string, route: string, browser = page) => browser.waitForResponse(item => {
    const url = new URL(item.url());
    return url.origin === fixture.origin && url.pathname.toLowerCase() === route.toLowerCase() && item.request().method() === method;
  });
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin === fixture.origin && url.pathname.toLowerCase() === triggers.toLowerCase() && request.method() === 'POST') {
      writes.push(request.postDataJSON().length);
    }
  });
  phase = 'visible tasks';
  const [list] = await Promise.all([response('GET', '/ScheduledTasks'), page.goto(client.origin + '/index.html#/dashboard/tasks')]);
  assert.equal(list.status(), 200);
  assert.equal(new URL(list.url()).searchParams.get('isHidden'), 'false');
  const task = (await list.json()).find((value: Task) => value.Id === id);
  assert.equal(task.Name, name);
  assert.equal(task.State, 'Idle');
  assert.equal('ExecutionRevision' in task, false);
  const link = page.locator('#scheduledTasksPage a[href="#/dashboard/tasks/' + id + '"]');
  const row = page.locator('#scheduledTasksPage li').filter({ hasText: name });
  phase = 'start and observe progress';
  const [started] = await Promise.all([response('POST', execution), row.getByRole('button').click()]);
  assert.equal(started.status(), 204);
  assert.equal(started.request().headers()['if-match'], undefined);
  await link.getByText('37%', { exact: true }).waitFor();
  assert.ok(snapshots.has('Running/37/'));
  phase = 'cancel and observe completion';
  const [stopped] = await Promise.all([response('DELETE', execution), row.getByRole('button').click()]);
  assert.equal(stopped.status(), 204);
  await link.getByText(/Cancelled/u).waitFor();
  assert.ok(snapshots.has('Idle//Cancelled'));
  phase = 'review history';
  const [details] = await Promise.all([response('GET', endpoint), link.click()]);
  const initial = await details.json();
  assert.deepEqual(initial.Triggers, []);
  assert.equal(initial.LastExecutionResult.Status, 'Cancelled');
  assert.equal('ExecutionRevision' in initial, false);
  phase = 'add weekly trigger';
  const editor = page.locator('#scheduledTaskPage');
  await editor.getByRole('button', { name: 'Add Trigger' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: /Trigger type/iu }).click();
  await page.getByRole('option', { name: 'Weekly' }).click();
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(Date.now() + 3 * 86400000);
  await dialog.getByRole('combobox', { name: /Day of week/iu }).click();
  await page.getByRole('option', { name: day }).click();
  await dialog.getByRole('combobox', { name: /^Time/iu }).click();
  await page.getByRole('option').nth(7).click();
  await dialog.locator('input[name="TimeLimit"]').fill('1.5');
  const [added, refreshed] = await Promise.all([response('POST', triggers), response('GET', endpoint),
    dialog.getByRole('button', { name: 'Add', exact: true }).click()]);
  const schedule = [{ Type: 'WeeklyTrigger', DayOfWeek: day, TimeOfDayTicks: 63000000000, MaxRuntimeTicks: 54000000000 }];
  assert.equal(added.status(), 204);
  assert.deepEqual(added.request().postDataJSON(), schedule);
  assert.deepEqual((await refreshed.json()).Triggers, schedule);
  const weekly = editor.getByRole('row').filter({ hasText: 'Time limit: 1.5 hours' });
  assert.ok((await weekly.innerText()).includes(day));
  phase = 'decline removal';
  const remove = weekly.getByRole('button', { name: 'Remove' });
  await remove.click();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(writes, [1]);
  assert.deepEqual((await (await fixture.administratorRequest(endpoint)).json()).Triggers, schedule);
  phase = 'confirm removal';
  await remove.click();
  const [deleted, reset] = await Promise.all([response('POST', triggers), response('GET', endpoint),
    dialog.getByRole('button', { name: 'Remove' }).click()]);
  assert.equal(deleted.status(), 204);
  assert.deepEqual(deleted.request().postDataJSON(), []);
  assert.deepEqual((await reset.json()).Triggers, []);
  await weekly.waitFor({ state: 'hidden' });
  assert.deepEqual(writes, [1, 0]);
  // Jellyfin Web persists fresh query results in IndexedDB across reloads.
  // Check that view and use a separate login to require a real server read.
  phase = 'reload task in the original profile';
  await page.reload();
  await editor.getByRole('heading', { name, exact: true }).waitFor();
  await weekly.waitFor({ state: 'hidden' });
  phase = 'verify saved task in a fresh browser profile';
  const { page: fresh } = await signIn(fixture.username, fixture.password, fixture.userId, true);
  assert.notEqual(fresh.context(), page.context());
  const [reopened] = await Promise.all([response('GET', endpoint, fresh),
    fresh.goto(client.origin + '/index.html#/dashboard/tasks/' + id)]);
  assert.equal(reopened.status(), 200);
  const saved = await reopened.json();
  assert.deepEqual(saved.Triggers, []);
  assert.equal(saved.State, 'Idle');
  assert.deepEqual(saved.LastExecutionResult, initial.LastExecutionResult);
  const taskPage = fresh.locator('#scheduledTaskPage');
  await taskPage.getByRole('heading', { name, exact: true }).waitFor();
  assert.equal(await taskPage.getByRole('button', { name: 'Remove', exact: true }).count(), 0);
  phase = 'checked';
  check({ snapshots: [...snapshots], writes });
});

test('Jellyfin Web runs Update Plugins and loads only the authorized replacement', { timeout: 240000 }, async t => {
  const repository = await mkdtemp(path.join(os.tmpdir(), 'dashboard-updates-'));
  t.after(() => rm(repository, { recursive: true, force: true }));
  const items = ['reviewed', 'manual'];
  async function publish(version: string) {
    for (const slug of items) {
      const source = path.join(repository, slug);
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, 'package.json'), JSON.stringify({
        name: '@example/' + slug, version, type: 'module', mediamanager: { id: slug, name: 'Books-' + slug, entry: 'index.js' },
      }));
      await writeFile(path.join(source, 'index.js'), `export async function activate(context) {
        await context.register('configurationPage', {
          name: 'Books-${slug}', displayName: 'Books ${slug}', isMainConfigPage: true,
          content: '<div id="bookSettings-${slug}" class="page type-interior pluginConfigurationPage" data-role="page">' +
            '<div class="content-primary"><h2>${slug} edition ${version}</h2></div></div>'
        });
      }`);
    }
  }
  await publish('1.0.0');
  const { fixture, client, page, signIn, check } = await administrator(t);
  const post = async (path: string, body?: unknown) => {
    const reply = await fixture.administratorRequest(path, { method: 'POST', body });
    assert.equal(reply.status, 204, path);
  };
  const get = async (route: string) => {
    const reply = await fixture.administratorRequest(route);
    assert.equal(reply.status, 200);
    return reply.json();
  };
  const endpoint = '/ScheduledTasks/' + pluginUpdateTaskId;
  // Wait for the startup run before offering any release to this test server.
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(30000)]);
  while (!(await get(endpoint)).LastExecutionResult) await delay(50, undefined, { signal });
  const repositoryUrl = pathToFileURL(repository).href;
  await post('/Repositories', [{ Name: 'Book plugins', Url: repositoryUrl, Enabled: true }]);
  for (const slug of items) await post('/Packages/Installed/Books-' + slug + '?' + new URLSearchParams({ repositoryUrl, version: '1.0.0' }));
  type Row = { Name: string; Id: string; Version: string; NodePackage: { enabled: boolean; digest: string; updates: { source: string } } };
  const installed: Row[] = await get('/Plugins?includeNodeDetails=true');
  const revised = installed.find(item => item.Name === 'Books-reviewed');
  assert.ok(revised);
  await post('/Plugins/' + revised.Id + '/UpdatePolicy', { autoUpdate: true, source: revised.NodePackage.updates.source,
    installedDigest: revised.NodePackage.digest, enabled: revised.NodePackage.enabled });
  await publish('1.1.0');
  const observed = (method: string, route: string) => page.waitForResponse(item => {
    const url = new URL(item.url());
    return url.origin === fixture.origin && url.pathname.toLowerCase() === route.toLowerCase() && item.request().method() === method;
  });
  const [inventory] = await Promise.all([
    observed('GET', '/ScheduledTasks'), page.goto(client.origin + '/index.html#/dashboard/tasks'),
  ]);
  assert.equal(inventory.status(), 200);
  const current = (await inventory.json()).find((task: Task) => task.Id === pluginUpdateTaskId);
  assert.equal(current.Name, 'Update Plugins');
  assert.equal(current.State, 'Idle');
  const target = page.locator('#scheduledTasksPage li').filter({ hasText: current.Name });
  const watch = new AbortController();
  try {
    const [completion, start] = await Promise.all([
      waitForTaskCompletion(fixture.application.tasks, pluginUpdateTaskId, {
        signal: AbortSignal.any([watch.signal, t.signal, AbortSignal.timeout(60000)]),
      }),
      observed('POST', '/ScheduledTasks/Running/' + pluginUpdateTaskId),
      target.getByRole('button').click(),
    ]);
    assert.equal(start.status(), 204);
    assert.ok(completion);
    assert.equal(completion[0].Result.Status, 'Completed');
  } finally { watch.abort(); }
  const [history] = await Promise.all([observed('GET', endpoint),
    target.locator('a[href="#/dashboard/tasks/' + pluginUpdateTaskId + '"]').click()]);
  assert.equal((await history.json()).LastExecutionResult.Status, 'Completed');
  await page.locator('#scheduledTaskPage').getByRole('heading', { name: current.Name, exact: true }).waitFor();
  const after: Row[] = await get('/Plugins');
  // Inspect the installed pages outside the original profile's retained catalog.
  const { page: viewer } = await signIn(fixture.username, fixture.password, fixture.userId, true);
  for (const slug of items) {
    const item = after.find(row => row.Name === 'Books-' + slug);
    assert.ok(item);
    const expected = slug === 'reviewed' ? '1.1.0' : '1.0.0';
    assert.equal(item.Version, expected);
    await viewer.goto(client.origin + '/index.html#/dashboard/plugins/' + item.Id + '?name=' + item.Name);
    await viewer.locator('#addPluginPage').getByRole('link', { name: 'Settings', exact: true }).click();
    await viewer.locator('#bookSettings-' + slug).getByRole('heading', { name: slug + ' edition ' + expected, exact: true }).waitFor();
  }
  check({ updated: revised.Name });
});
