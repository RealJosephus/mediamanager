import assert from 'node:assert/strict';
import type { Page } from 'playwright';

export async function connectHostedServer(page: Page, address: string) {
  await page.locator('.btnWelcomeNext').click();
  await page.locator('.btnSkipConnect').click();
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
