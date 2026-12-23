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
  await login.locator('button[type="submit"]').click();
  await page.waitForURL(/#.*\/home(?:[?]|$)/u);
}
