import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocket } from 'ws';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web creates an API key, cancels and then confirms revoking it while the application is connected', {
  timeout: 180000,
}, async t => {
  let phase = 'administrator login';
  t.after(() => t.diagnostic(JSON.stringify({ phase })));
  const { fixture, client, page, check } = await administrator(t);
  const response = (method: string) => page.waitForResponse(item => {
    const url = new URL(item.url());
    return url.origin === fixture.origin && item.request().method() === method &&
      (method === 'DELETE' ? /^\/Auth\/Keys\/[^/]+$/iu : /^\/Auth\/Keys$/iu).test(url.pathname);
  });
  phase = 'registered applications';
  const [first] = await Promise.all([response('GET'), page.goto(client.origin + '/index.html#/dashboard/keys')]);
  assert.equal(first.status(), 200);
  const count = (await first.json()).TotalRecordCount;
  const name = 'Library & desk + TV';
  const row = page.getByRole('row').filter({ hasText: name });
  const dialog = page.getByRole('dialog');
  phase = 'issue a key';
  await page.getByRole('button', { name: 'New API Key' }).click();
  await dialog.getByRole('textbox').fill(name);
  const [issued, updated] = await Promise.all([response('POST'), response('GET'),
    dialog.getByRole('button', { name: 'Create', exact: true }).click()]);
  assert.equal(issued.status(), 200);
  assert.equal(new URL(issued.url()).searchParams.get('app'), name);
  const application = await issued.json();
  const token: string = application.AccessToken;
  assert.ok(typeof token === 'string' && token.length > 0);
  fixture.secrets.add(token);
  assert.equal(application.AppName, name);
  const applications = await updated.json();
  assert.equal(applications.TotalRecordCount, count + 1);
  assert.equal(applications.Items.filter((item: { AccessToken: string }) => item.AccessToken === token).length, 1);
  assert.ok((await row.innerText()).includes(token));
  const access = async () => {
    const result = await fetch(fixture.origin + '/Devices', {
      headers: { Authorization: 'MediaBrowser Token="' + token + '"' }, signal: t.signal,
    });
    await result.arrayBuffer();
    return result.status;
  };
  phase = 'application connects';
  assert.equal(await access(), 200);
  const socket = new WebSocket(fixture.origin.replace('http:', 'ws:') + '/socket?' + new URLSearchParams({ ApiKey: token }));
  t.after(() => { socket.terminate(); });
  await once(socket, 'message', { signal: t.signal });
  phase = 'cancel revocation';
  const revoke = row.getByRole('button', { name: 'Revoke', exact: true });
  await revoke.click();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await access(), 200);
  assert.equal(socket.readyState, WebSocket.OPEN);
  phase = 'confirm revocation';
  await revoke.click();
  const [deleted, remaining] = await Promise.all([response('DELETE'), response('GET'),
    once(socket, 'close', { signal: t.signal }), dialog.getByRole('button', { name: 'Delete', exact: true }).click()]);
  assert.equal(deleted.status(), 204);
  assert.ok(new URL(deleted.url()).pathname.endsWith('/' + token));
  assert.equal(socket.readyState, WebSocket.CLOSED);
  await row.waitFor({ state: 'detached' });
  const list = await remaining.json();
  assert.equal(list.TotalRecordCount, count);
  assert.equal(JSON.stringify(list).includes(token), false);
  assert.equal(await access(), 401);
  assert.equal((await fixture.administratorRequest('/Devices')).status, 200);
  phase = 'checked';
  check({ count, revoked: true });
});
