import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from 'playwright';
import type { createWebServerFixture } from '../../web-fixture.ts';

export async function recoverDirectoryLogin(fixture: Awaited<ReturnType<typeof createWebServerFixture>>,
  openLogin: (id: string) => Promise<Page>, id: string, username: string, password: string) {
  const declaration = `MediaBrowser Client="Directory", Device="Tablet", DeviceId="${randomUUID()}", Version="1"`;
  const previous = await fetch(fixture.origin + '/Users/AuthenticateByName', {
    method: 'POST', headers: { Authorization: declaration, 'Content-Type': 'application/json' },
    body: JSON.stringify({ Username: username, Pw: password }),
  });
  assert.equal(previous.status, 200);
  const { User, AccessToken } = await previous.json();
  fixture.secrets.add(AccessToken);
  assert.equal(User.Id, id);
  const who = async () => {
    const result = await fetch(fixture.origin + '/Users/Me', { headers: { 'X-Emby-Token': AccessToken } });
    await result.arrayBuffer();
    return result.status;
  };
  assert.equal(await who(), 200);
  const page = await openLogin(id);
  const submit = async (form: string, route: string) => {
    const [response] = await Promise.all([
      page.waitForResponse(item => {
        const url = new URL(item.url());
        return url.origin === fixture.origin && url.pathname === route && item.request().method() === 'POST';
      }),
      page.locator(form + ':visible button[type="submit"]').click(),
    ]);
    assert.equal(response.status(), 200);
    return response.json();
  };
  // Restore the selected server for the legacy PIN controller.
  await page.locator('#loginPage .btnForgotPassword').waitFor();
  await page.reload();
  await page.locator('#loginPage .btnForgotPassword').click();
  await page.locator('.forgotPasswordForm #txtName').fill(username);
  const started = await submit('.forgotPasswordForm', '/Users/ForgotPassword');
  assert.equal(started.Action, 'PinCode');
  const root = fixture.application.plugins.directory;
  assert.ok(root);
  const inbox = path.join(root, 'data', 'directory-login', 'inbox.json');
  const { account, code } = JSON.parse(await readFile(inbox, 'utf8'));
  assert.equal(account.Username, username);
  assert.equal(account.Id.replaceAll('-', '').toLowerCase(), id.replaceAll('-', '').toLowerCase());
  assert.deepEqual(Object.keys(account).sort(), ['Id', 'Username']);
  const pin: string = code.Pin;
  assert.ok(typeof pin === 'string' && pin.length > 0);
  fixture.secrets.add(pin);
  assert.ok(!JSON.stringify(started).includes(pin));
  assert.equal(Date.parse(code.ExpirationDate), Date.parse(started.PinExpirationDate));
  await page.locator('.dialog:visible').filter({ hasText: started.PinFile }).locator('button[data-id="ok"]').click();
  await page.locator('.forgotPasswordPinForm #txtPin').fill(pin);
  const done = await submit('.forgotPasswordPinForm', '/Users/ForgotPassword/Pin');
  assert.deepEqual(done, { Success: true, UsersReset: [username] });
  await page.locator('.dialog:visible').filter({ hasText: username }).waitFor();
  await assert.rejects(stat(started.PinFile), { code: 'ENOENT' });
  assert.equal(await who(), 401);
  return pin;
}
