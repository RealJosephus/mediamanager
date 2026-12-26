import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Page } from 'playwright';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web pairs a separate browser as the selected viewer and revokes the pairing when that viewer signs out', {
  timeout: 180000,
}, async t => {
  const calls: string[] = [];
  let phase = 'administrator login';
  t.after(() => t.diagnostic(JSON.stringify({ phase, calls })));
  const { fixture, page, openLogin, check } = await administrator(t, undefined, false, (browser, id) => {
    if (id !== 'living-room') return;
    browser.on('request', request => {
      const { pathname } = new URL(request.url());
      if (/\/(?:QuickConnect|Users\/Authenticate|Sessions\/Logout)/iu.test(pathname)) {
        calls.push(request.method() + ' ' + pathname);
      }
    });
  });
  const password = randomUUID();
  fixture.secrets.add(password);
  const created = await fixture.administratorRequest('/Users/New', { method: 'POST', body: { Name: 'Living room viewer', Password: password } });
  assert.equal(created.status, 200);
  const guest = await created.json();
  assert.equal(guest.Policy.IsAdministrator, false);
  const response = (browser: Page, path: string, method: string) => browser.waitForResponse(item => {
    const url = new URL(item.url());
    return url.origin === fixture.origin && url.pathname.toLowerCase() === path.toLowerCase() && item.request().method() === method;
  });
  const preferences = async (browser: Page) => {
    await browser.locator('button[aria-controls="app-user-menu"]').click();
    await browser.locator('#app-user-menu a[href="#/mypreferencesmenu"]').click();
    await browser.locator('#myPreferencesMenuPage').waitFor();
  };
  phase = 'visible code and unauthenticated poll';
  const display = await openLogin('living-room');
  assert.notEqual(display.context(), page.context());
  const [initiated, initial] = await Promise.all([
    response(display, '/QuickConnect/Initiate', 'POST'), response(display, '/QuickConnect/Connect', 'GET'),
    display.locator('#loginPage .btnQuick:visible').click(),
  ]);
  assert.equal(initiated.status(), 200);
  assert.equal(initial.status(), 200);
  const device = await initiated.json(), waiting = await initial.json();
  fixture.secrets.add(device.Secret);
  fixture.secrets.add(device.Code);
  assert.equal(waiting.Authenticated, false);
  assert.ok(waiting.Secret === device.Secret && waiting.Code === device.Code);
  const dialog = display.locator('#quickConnectAlert');
  const code = /\b([0-9]{6})\b/u.exec(await dialog.innerText())?.[1];
  assert.ok(code && code === device.Code, 'The displayed code must match the pending request.');
  phase = 'select a non-administrator account';
  await preferences(page);
  await page.locator('#myPreferencesMenuPage .lnkQuickConnectPreferences').click();
  const editor = page.locator('#quickConnectPreferencesPage');
  await editor.locator('#userId').selectOption({ label: guest.Name });
  await editor.locator('#txtQuickConnectCode').fill(code.slice(0, 3) + ' ' + code.slice(3));
  phase = 'authorize and complete the login';
  const [authorized, login] = await Promise.all([
    response(page, '/QuickConnect/Authorize', 'POST'), response(display, '/Users/AuthenticateWithQuickConnect', 'POST'),
    editor.locator('button[type="submit"]').click(),
  ]);
  assert.equal(authorized.status(), 200);
  assert.equal(await authorized.json(), true);
  assert.equal(login.status(), 200);
  const session = await login.json();
  fixture.secrets.add(session.AccessToken);
  assert.equal(session.User.Id, guest.Id);
  assert.equal(session.User.Policy.IsAdministrator, false);
  assert.equal(session.SessionInfo.DeviceId, device.DeviceId);
  assert.equal(session.SessionInfo.Client, device.AppName);
  assert.equal(session.SessionInfo.DeviceName, device.DeviceName);
  await editor.locator('a[href="#/home"]').waitFor();
  await dialog.waitFor({ state: 'hidden' });
  await display.waitForURL(/#\/home(?:[?]|$)/u);
  await display.locator('#indexPage').waitFor();
  assert.equal(calls.some(path => /AuthenticateByName/iu.test(path)), false);
  phase = 'paired account sign-out';
  await preferences(display);
  await display.locator('#myPreferencesMenuPage .lnkQuickConnectPreferences').click();
  await display.locator('#txtQuickConnectCode').waitFor();
  assert.equal(await display.locator('#quickConnectPreferencesPage #userId').count(), 0);
  await preferences(display);
  const [logout] = await Promise.all([
    response(display, '/Sessions/Logout', 'POST'), display.locator('#myPreferencesMenuPage .btnLogout').click(),
  ]);
  assert.equal(logout.status(), 204);
  await display.locator('#selectServerPage:visible, #loginPage:visible').first().waitFor();
  const again = await fetch(fixture.origin + '/Users/AuthenticateWithQuickConnect', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ Secret: device.Secret }), signal: t.signal,
  });
  assert.equal(again.status, 404);
  assert.equal((await again.text()).includes(session.AccessToken), false);
  phase = 'administrator still connected';
  await preferences(page);
  await page.locator('#myPreferencesMenuPage .lnkQuickConnectPreferences').click();
  await page.locator('#quickConnectPreferencesPage #userId').waitFor();
  check({ pairedViewer: guest.Id, loginClient: session.SessionInfo.Client, rejectedAfterLogout: again.status });
});
