import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page, Request } from 'playwright';

type RegistrationRequest = { origin?: string; path?: string; method?: string; status?: number };

// The hosted application checks its own external registration service.
// Match each console diagnostic to one observed response at that exact URL.
export function embyRegistrationPolicy(requests: readonly RegistrationRequest[],
  errors: readonly { origin: string; path: string; text: string }[]) {
  const isRegistration = (entry: RegistrationRequest) => entry.origin === 'https://mb3admin.com'
    && entry.path === '/admin/service/registration/validateDevice';
  const allowedHttpError = (entry: RegistrationRequest) => isRegistration(entry) && entry.method === 'POST'
    && (entry.status === 401 || entry.status === 404);
  const pending = requests.filter(allowedHttpError);
  const consoleErrors = errors.filter(entry => {
    if (!isRegistration(entry)) return true;
    const status = entry.text === 'Failed to load resource: the server responded with a status of 401 (Unauthorized)' ? 401
      : entry.text === 'Failed to load resource: the server responded with a status of 404 (Not Found)' ? 404 : undefined;
    if (status === undefined) return true;
    const index = pending.findIndex(response => response.status === status);
    if (index < 0) return true;
    pending.splice(index, 1);
    return false;
  });
  return { allowedHttpError, consoleErrors };
}

// Emby mounts controls before the view's delayed data reads finish.
// Navigating away during those reads aborts the view's promises. Track
// only view data, so keepalives and media transfers cannot stall the test.
export function trackEmbyView(page: Page, origin: string, paths = /\/(?:Views|ThemeMedia)$/iu) {
  const viewReads = new Set<Request>();
  let lastViewRead = 0;
  page.on('request', request => {
    // A hard reload can discard a document without terminal request events.
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) viewReads.clear();
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.origin === origin && paths.test(url.pathname)) {
      viewReads.add(request);
      lastViewRead = Date.now();
    }
  });
  const finished = (request: Request) => { if (viewReads.delete(request)) lastViewRead = Date.now(); };
  page.on('requestfinished', finished);
  page.on('requestfailed', finished);
  return async () => {
    const started = Date.now();
    while (viewReads.size || Date.now() - Math.max(started, lastViewRead) < 500) {
      assert.ok(Date.now() - started < 30000, 'Pending Emby view paths: ' +
        [...viewReads].map(request => new URL(request.url()).pathname).join(', '));
      await delay(50);
    }
  };
}

export async function connectHostedServer(page: Page, address: string) {
  await page.locator('.btnWelcomeNext').click();
  // The desktop wizard offers TV display mode before choosing a server.
  // Leave the native default unchanged. Touch layouts go straight to Connect.
  const display = page.locator('form:has(.chkTVDisplayMode) .btnWelcomeNext:visible');
  const skipConnect = page.locator('.btnSkipConnect:visible');
  await display.or(skipConnect).first().waitFor();
  if (await display.isVisible()) await display.click();
  await skipConnect.click();
  const host = page.locator('.txtServerHost:visible');
  const add = page.getByText('Add Server', { exact: true }).filter({ visible: true });
  await host.or(add).first().waitFor();
  if (!await host.count()) await add.click();
  await host.fill(address);
  await page.locator('.txtServerPort').fill('');
  await page.locator('.manualServerForm button[type="submit"]').click();
  const login = page.locator('form:visible:has(.txtUserName)');
  await login.locator('.txtUserName').waitFor();
  return login;
}

export async function signInHostedServer(page: Page, address: string, username: string, password: string) {
  const login = await connectHostedServer(page, address);
  await login.locator('.txtUserName').fill(username);
  await login.locator('.txtPassword').fill(password);
  // The new hash appears before the session and the home controller finish
  // their first reads. Leaving on the hash alone cancels these requests.
  const origin = new URL(address).origin;
  const response = (method: string, route: RegExp) => page.waitForResponse(item => {
    const url = new URL(item.url());
    return url.origin === origin && item.request().method() === method && route.test(url.pathname);
  });
  const [capabilities, settings, views] = await Promise.all([
    response('POST', /\/Sessions\/Capabilities\/Full$/iu),
    response('GET', /\/UserSettings\/[^/]+$/iu),
    response('GET', /\/Users\/[^/]+\/Views$/iu),
    page.waitForURL(/#.*\/home(?:[?]|$)/u),
    login.locator('button[type="submit"]').click(),
  ]);
  assert.deepEqual([capabilities.status(), settings.status(), views.status()], [204, 200, 200]);
  for (const reply of [capabilities, settings, views]) assert.equal(await reply.finished(), null);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}
