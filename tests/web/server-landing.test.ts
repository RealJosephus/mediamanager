import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { chromium } from 'playwright';
import { browserInputs } from '../../tools/validation/browser-inputs.ts';
import { freshInstance } from '../helpers/fresh-instance.ts';

export const requiredValidationServices = ['browser', 'postgres'];

test('browser landing copies just the public base and follows first-run state without affecting discovery', {
  timeout: 90000,
}, async t => {
  const client = 'https://client.example/app/';
  const instance = await freshInstance(t, { webClientUrl: client + '#add-source' }), supply = await browserInputs();
  const browser = await chromium.launch({ executablePath: supply.executable, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 320, height: 480 } });
  page.setDefaultTimeout(10000);
  const errors: string[] = [], writes: string[] = [];
  page.on('pageerror', error => errors.push(error.name));
  page.on('request', request => {
    if (request.method() !== 'GET' || new URL(request.url()).origin !== instance.origin) writes.push(request.method());
  });
  const base = instance.origin! + '/media';
  await page.context().grantPermissions(['clipboard-write', 'clipboard-read'], { origin: instance.origin! });
  const initial = await page.goto(base + '/');
  assert.equal(initial?.status(), 200);
  assert.match(initial!.headers()['content-security-policy'], /script-src 'sha256-/u);
  assert.match(initial!.headers().vary, /Accept-Language/iu);
  assert.equal(initial!.headers()['cache-control'], 'no-store');
  await page.locator('main[data-state="setup"]').waitFor();
  assert.equal(await page.getByRole('heading').innerText(), '完成服务器设置');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.goto(base + '/web/?returnUrl=https://invalid.example&private=discard#ignore');
  const address = page.locator('#server');
  assert.equal(await address.inputValue(), base);
  const link = page.getByRole('link');
  assert.equal(await link.getAttribute('href'), client + '#add-source=' + encodeURIComponent(base));
  assert.equal(await link.getAttribute('rel'), 'noreferrer');
  await page.locator('#copy').click();
  await page.locator('output').filter({ hasText: '已复制' }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), base);
  assert.doesNotMatch(await page.content(), /invalid\.example|discard|#ignore/);
  for (const prefix of ['', '/emby', '/mediabrowser']) {
    await page.goto(base + prefix + '/web/index.html');
    assert.equal(await address.inputValue(), base);
    assert.equal(await link.getAttribute('href'), client + '#add-source=' + encodeURIComponent(base));
    const info = await page.evaluate(async url => (await fetch(url, { headers: { Accept: 'text/html' } })).json(), base + prefix + '/web/');
    assert.equal(info.ProductName, 'MediaManager');
    assert.equal(info.StartupWizardCompleted, false);
  }
  assert.equal((await instance.request!('/Startup/User')).status, 200);
  assert.equal((await instance.request!('/Startup/User', { method: 'POST', body: { Name: 'Owner', Password: randomUUID() } })).status, 204);
  assert.equal((await instance.request!('/Startup/Complete', { method: 'POST' })).status, 204);
  await page.goto(base + '/web');
  await page.locator('main[data-state="ready"]').waitFor();
  assert.equal(await page.getByRole('heading').innerText(), '服务器已就绪');
  assert.deepEqual(errors, []);
  assert.deepEqual(writes, []);
});
