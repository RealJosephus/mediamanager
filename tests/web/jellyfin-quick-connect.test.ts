import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page, Request, WebSocket } from 'playwright';
import { WebSocket as Socket } from 'ws';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web pairs a separate browser as the selected viewer and revokes the pairing when that viewer signs out', {
  timeout: 180000,
}, async t => {
  const calls: string[] = [];
  const pending = new Set<Request>(), logouts: number[] = [];
  const authenticated = new Set<WebSocket>();
  const connected = (token: string) => [...authenticated].some(socket => !socket.isClosed() &&
    new URL(socket.url()).searchParams.get('ApiKey') === token);
  const waitForSocket = async (token: string, open: boolean) => {
    const signal = AbortSignal.any([t.signal, AbortSignal.timeout(20000)]);
    while (connected(token) !== open) await delay(50, undefined, { signal });
  };
  let lastRead = 0;
  const settled = async () => {
    const start = Date.now();
    while (pending.size || Date.now() - Math.max(start, lastRead) < 750) {
      assert.ok(Date.now() - start < 30000, 'Pending viewer API requests: ' +
        [...pending].map(request => new URL(request.url()).pathname).join(', '));
      await delay(50, undefined, { signal: t.signal });
    }
  };
  let phase = 'administrator login';
  t.after(() => t.diagnostic(JSON.stringify({ phase, calls, logouts })));
  const { fixture, page, openLogin, check, observeSignOut } = await administrator(t, undefined, false, (browser, id) => {
    if (id !== 'living-room') return;
    browser.on('websocket', socket => {
      const url = new URL(socket.url());
      if (url.origin !== fixture.origin.replace(/^http/u, 'ws') || url.pathname !== '/socket') return;
      socket.on('framereceived', ({ payload }) => {
        if (typeof payload === 'string' && /"MessageType"\s*:\s*"ForceKeepAlive"/u.test(payload)) authenticated.add(socket);
      });
    });
    browser.on('request', request => {
      const { origin, pathname } = new URL(request.url());
      if (origin !== fixture.origin) return;
      pending.add(request);
      lastRead = Date.now();
      if (/\/(?:QuickConnect|Users\/Authenticate|Sessions\/Logout)/iu.test(pathname)) {
        calls.push(request.method() + ' ' + pathname);
      }
    });
    const done = (request: Request) => { if (pending.delete(request)) lastRead = Date.now(); };
    browser.on('requestfinished', done);
    browser.on('requestfailed', done);
    browser.on('response', reply => {
      const { origin, pathname } = new URL(reply.url());
      if (origin !== fixture.origin) return;
      if (reply.status() >= 400) calls.push([phase, reply.request().method(), pathname, reply.status()].join(' '));
      if (pathname.toLowerCase() === '/sessions/logout') logouts.push(reply.status());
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
  const userMenu = async (browser: Page) => {
    await browser.locator('button[aria-controls="app-user-menu"]').click();
    return browser.locator('#app-user-menu');
  };
  const quickConnect = async (browser: Page) => {
    await (await userMenu(browser)).locator('a[href="#/quickconnect"]').click();
    await browser.locator('#quickConnectPreferencesPage #txtQuickConnectCode').waitFor();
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
  // The login controller polls independently of the dialog. Acknowledge it
  // before authorization so dialog.show resolves with the chosen button.
  await dialog.getByRole('button', { name: 'Got It', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  phase = 'select a non-administrator account';
  await quickConnect(page);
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
  await editor.locator('a[href="#/home"]').click();
  await page.locator('#indexPage').waitFor();
  await display.waitForURL(/#\/home(?:[?]|$)/u);
  await display.locator('#indexPage').waitFor();
  // The home shell becomes visible before its personalized sections have
  // finished loading. Do not revoke the new token halfway through those reads.
  await settled();
  const me = await fetch(fixture.origin + '/Users/Me', {
    headers: { 'X-Emby-Token': session.AccessToken }, signal: t.signal,
  });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).Id, guest.Id);
  assert.equal(calls.some(path => /AuthenticateByName/iu.test(path)), false);
  phase = 'paired account sign-out';
  await quickConnect(display);
  assert.equal(await display.locator('#quickConnectPreferencesPage #userId').count(), 0);
  const menu = await userMenu(display);
  // HTTP can go quiet before the Web client's delayed socket connection.
  // Require a real authenticated viewer connection before revoking it.
  phase = 'paired viewer socket';
  await waitForSocket(session.AccessToken, true);
  await settled();
  assert.ok(connected(session.AccessToken));
  phase = 'revoke paired session';
  const finishSignOut = observeSignOut(display, session.AccessToken);
  await Promise.all([
    response(display, '/Sessions/Logout', 'POST'), menu.getByRole('menuitem', { name: 'Sign Out', exact: true }).click(),
  ]);
  await display.locator('#selectServerPage:visible, #loginPage:visible').first().waitFor();
  await waitForSocket(session.AccessToken, false);
  await settled();
  await finishSignOut();
  assert.equal(connected(session.AccessToken), false);
  // The legacy and SDK calls race. One must succeed. The other may reach
  // authentication after the same token has already been revoked.
  assert.equal(logouts.length, 2);
  assert.equal(logouts.includes(204), true);
  assert.ok(logouts.every(status => status === 204 || status === 401));
  const retired = await fetch(fixture.origin + '/Users/Me', {
    headers: { 'X-Emby-Token': session.AccessToken }, signal: t.signal,
  });
  assert.equal(retired.status, 401);
  await retired.body?.cancel();
  const reconnect = new Socket(fixture.origin.replace(/^http/u, 'ws') + '/socket?ApiKey=' +
    encodeURIComponent(session.AccessToken), { handshakeTimeout: 5000 });
  const handshake = await new Promise<number | undefined>((resolve, reject) => {
    reconnect.once('unexpected-response', (_, response) => {
      response.resume();
      resolve(response.statusCode);
      reconnect.terminate();
    });
    reconnect.once('open', () => {
      reconnect.terminate();
      reject(new Error('The revoked viewer opened another socket.'));
    });
    reconnect.once('error', reject);
  });
  assert.equal(handshake, 403);
  const again = await fetch(fixture.origin + '/Users/AuthenticateWithQuickConnect', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ Secret: device.Secret }), signal: t.signal,
  });
  assert.equal(again.status, 404);
  assert.equal(again.headers.get('content-type'), 'text/plain');
  assert.equal(await again.text(), 'Error processing request.');
  phase = 'administrator still connected';
  await quickConnect(page);
  await page.locator('#quickConnectPreferencesPage #userId').waitFor();
  check({ pairedViewer: guest.Id, loginClient: session.SessionInfo.Client, rejectedAfterLogout: again.status,
    viewerSockets: authenticated.size, retiredSocketStatus: handshake });
});
