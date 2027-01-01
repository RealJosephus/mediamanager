import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

interface Device { Id: string; Name: string; CustomName?: string; LastUserId: string; LastUserName: string }

test('Jellyfin Web discovers a second browser on the live dashboard and sends it a temporary message', {
  timeout: 180000,
}, async t => {
  const recipients: string[] = [], events: { id: string; control: boolean; message: boolean }[] = [];
  let phase = 'dashboard';
  t.after(() => t.diagnostic(JSON.stringify({ phase, events, recipients })));
  const { fixture, client, page, signIn, check } = await administrator(t, async server => {
    const user = await (await server.administratorRequest('/Users/' + server.userId)).json();
    assert.equal((await server.administratorRequest('/Users/' + server.userId + '/Policy', {
      method: 'POST', body: { ...user.Policy, EnableRemoteControlOfOtherUsers: true },
    })).status, 204);
  }, false, (browser, id) => {
    browser.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string' || !/Sessions|DisplayMessage/u.test(payload)) return;
      const { MessageType, Data } = JSON.parse(payload);
      if (MessageType === 'Sessions' && Array.isArray(Data)) {
        const row = Data.find(item => item.UserName === 'Cinema viewer');
        if (row) events.push({ id, control: row.SupportsRemoteControl === true, message: row.SupportedCommands?.includes('DisplayMessage') === true });
      }
      if (MessageType === 'GeneralCommand' && Data?.Name === 'DisplayMessage') recipients.push(id);
    }));
  });
  const Name = 'Cinema viewer', Password = randomUUID();
  fixture.secrets.add(Password);
  const added = await fixture.administratorRequest('/Users/New', { method: 'POST', body: { Name, Password } });
  assert.equal(added.status, 200);
  const viewerId = (await added.json()).Id;
  const [initial] = await Promise.all([
    page.waitForResponse(item => {
      const url = new URL(item.url());
      return url.origin === fixture.origin && url.pathname.toLowerCase() === '/sessions'
        && [...url.searchParams].some(([name, value]) => name.toLowerCase() === 'activewithinseconds' && value === '960');
    }),
    page.goto(client.origin + '/index.html#/dashboard'),
  ]);
  assert.equal(initial.status(), 200);
  assert.ok(!(await initial.json()).some((row: { UserId: string }) => row.UserId === viewerId));
  const dashboard = page.locator('#dashboardPage');
  await dashboard.getByText(fixture.username, { exact: true }).first().waitFor();
  phase = 'viewer login and live discovery';
  const { page: viewer } = await signIn(Name, Password, viewerId);
  assert.notEqual(viewer.context(), page.context());
  const card = dashboard.locator('.MuiCard-root').filter({ has: page.getByText(Name, { exact: true }) });
  const send = card.getByRole('button');
  await send.waitFor();
  assert.ok(events.some(row => row.id === fixture.userId && row.control && row.message));
  const sessions = await (await fixture.administratorRequest('/Sessions')).json();
  const matches = sessions.filter((row: { UserId: string }) => row.UserId === viewerId);
  assert.equal(matches.length, 1);
  assert.ok(matches[0].SupportedCommands.includes('DisplayMessage'));
  phase = 'send live message';
  await send.click();
  const dialog = page.getByRole('dialog', { name: 'Send Message' });
  const text = 'Screening room 2 & lounge · five minutes';
  await dialog.getByRole('textbox').fill(text);
  const [sent] = await Promise.all([
    page.waitForResponse(item => {
      const url = new URL(item.url());
      return url.origin === fixture.origin && item.request().method() === 'POST'
        && url.pathname.toLowerCase() === '/sessions/' + matches[0].Id.toLowerCase() + '/message';
    }),
    dialog.getByRole('button', { name: 'Send', exact: true }).click(),
  ]);
  assert.equal(sent.status(), 204);
  assert.deepEqual(sent.request().postDataJSON(), { Text: text, TimeoutMs: 5000 });
  const notice = viewer.locator('.toast').filter({ hasText: text });
  await notice.waitFor();
  assert.equal(await notice.textContent(), text);
  await notice.waitFor({ state: 'detached' });
  assert.deepEqual(recipients, [viewerId]);
  assert.equal(await page.getByText(text, { exact: true }).count(), 0);
  phase = 'checked';
  check({ target: matches[0].Id, recipients, liveUpdates: events.length });
});

test('Jellyfin Web renames a second browser, restores its original name and revokes only the reviewed device', {
  timeout: 240000,
}, async t => {
  let phase = 'administrator login';
  const actions: string[] = [];
  t.after(() => t.diagnostic(JSON.stringify({ phase, actions })));
  const { fixture, client, page, signIn, check } = await administrator(t);
  page.on('response', reply => {
    const url = new URL(reply.url());
    if (url.origin === fixture.origin && /^\/Devices(?:\/|$)/iu.test(url.pathname)) {
      actions.push([reply.request().method(), url.pathname, reply.status()].join(' '));
    }
  });
  const password = randomUUID(), Name = 'Guest screen';
  fixture.secrets.add(password);
  const added = await fixture.administratorRequest('/Users/New', { method: 'POST', body: { Name, Password: password } });
  assert.equal(added.status, 200);
  const reader = await added.json();
  phase = 'separate viewer session';
  const { page: viewer, views } = await signIn(Name, password, reader.Id);
  assert.ok(views && views.ok());
  assert.notEqual(page.context(), viewer.context());
  const headers = Object.fromEntries(Object.entries(await views.request().allHeaders()).filter(([name]) =>
    /^(?:authorization|x-emby-authorization|x-emby-token|x-mediabrowser-token)$/iu.test(name)));
  const who = () => fetch(fixture.origin + '/Users/Me', { headers, signal: t.signal });
  const user = await who();
  assert.equal(user.status, 200);
  assert.equal((await user.json()).Id, reader.Id);
  await viewer.waitForLoadState('networkidle');
  await viewer.context().close();
  const response = (method: string, route: string) => page.waitForResponse(item => {
    const url = new URL(item.url());
    return url.origin === fixture.origin && url.pathname.toLowerCase() === route.toLowerCase() && item.request().method() === method;
  });
  phase = 'device list';
  const [list] = await Promise.all([response('GET', '/Devices'), page.goto(client.origin + '/index.html#/dashboard/devices')]);
  assert.equal(list.status(), 200);
  const devices: Device[] = (await list.json()).Items;
  assert.ok(devices.every(item => !('Revision' in item)));
  const targets = devices.filter(item => item.LastUserId === reader.Id);
  assert.equal(targets.length, 1);
  const [target] = targets;
  assert.equal(target.LastUserName, Name);
  const row = page.getByRole('row').filter({ hasText: Name });
  await row.getByText(target.Name, { exact: true }).waitFor();
  const info = async () => {
    const reply = await fixture.administratorRequest('/Devices/Info?' + new URLSearchParams({ id: target.Id }));
    assert.equal(reply.status, 200);
    return await reply.json() as Device;
  };
  const rename = async (value: string) => {
    await row.getByRole('button', { name: 'Edit', exact: true }).click();
    const modal = page.getByRole('dialog');
    // Activity, application and last user are disabled textboxes in this dialog.
    const editable = modal.getByRole('textbox', { name: 'Device', exact: true });
    assert.equal(await editable.getAttribute('name'), 'Name');
    await editable.fill(value);
    const [post, reload] = await Promise.all([response('POST', '/Devices/Options'), response('GET', '/Devices'),
      modal.getByRole('button', { name: 'Save', exact: true }).click()]);
    assert.equal(post.status(), 204);
    assert.equal(reload.status(), 200);
    assert.equal(new URL(post.url()).searchParams.get('id'), target.Id);
    assert.deepEqual(post.request().postDataJSON(), value.trim() ? { CustomName: value.trim() } : {});
    assert.equal(await post.request().headerValue('if-match'), null);
    await modal.waitFor({ state: 'hidden' });
    await row.getByText(value.trim() || target.Name, { exact: true }).waitFor();
    const actual = await info();
    assert.equal(actual.LastUserId, reader.Id);
    assert.equal(actual.CustomName ?? '', value.trim());
  };
  phase = 'rename target browser';
  await rename('  Den & library  ');
  phase = 'return to reported name';
  await rename('');
  phase = 'cancel removal';
  const open = async () => {
    await row.getByRole('button', { name: 'Delete', exact: true }).click();
    const dialog = page.getByRole('dialog').filter({ hasText: 'Delete Device' });
    await dialog.waitFor();
    return dialog;
  };
  await (await open()).getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.ok(!actions.some(value => value.startsWith('DELETE')));
  assert.equal((await who()).status, 200);
  phase = 'confirm removal';
  const dialog = await open();
  const [deleted, refreshed] = await Promise.all([response('DELETE', '/Devices'), response('GET', '/Devices'),
    dialog.getByRole('button', { name: 'Delete', exact: true }).click()]);
  assert.equal(deleted.status(), 204);
  assert.deepEqual(new URL(deleted.url()).searchParams.getAll('id'), [target.Id]);
  await row.waitFor({ state: 'detached' });
  const remaining: Device[] = (await refreshed.json()).Items;
  assert.deepEqual(remaining.map(item => item.Id).sort(), devices.filter(item => item.Id !== target.Id).map(item => item.Id).sort());
  assert.equal((await who()).status, 401);
  assert.equal((await fixture.administratorRequest('/Users/Me')).status, 200);
  assert.equal(actions.filter(value => value.startsWith('DELETE')).length, 1);
  phase = 'checked';
  check({ actions });
});
