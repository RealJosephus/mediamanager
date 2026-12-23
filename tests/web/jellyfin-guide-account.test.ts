import assert from 'node:assert/strict';
import test from 'node:test';
import { jellyfinWebInputs } from '../../tools/validation/jellyfin-web-inputs.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { accountFixture } from './fixtures/live-tv/account.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'postgres'];
const discovery = declareFileTestResource('hdhomerun-discovery-65001');

test('Jellyfin Web verifies a guide account and subscribes the same source to a postal lineup', {
  timeout: 180000,
}, t => discovery.run(async () => {
  const { page, origin, username, password, account, secret, submit, failures } =
    await accountFixture(t, (await jellyfinWebInputs()).runtime);
  await page.locator('#selectServerPage .btnAddServer').click();
  await page.locator('#txtServerHost').fill(origin);
  await page.locator('.addServerForm button[type="submit"]').click();
  const login = page.locator('#loginPage:visible');
  const card = login.locator('#divUsers button.card:visible').first();
  const manual = login.locator('#txtManualName:visible');
  await manual.or(card).first().waitFor();
  if (await card.isVisible()) await login.locator('.btnManual').click();
  await manual.fill(username);
  await login.locator('#txtManualPassword').fill(password);
  await login.locator('.manualLoginForm button[type="submit"]').click();
  await page.waitForURL(/#\/home(?:[?]|$)/u);
  await page.locator('#indexPage').waitFor({ state: 'visible' });

  const guide = new URL(page.url());
  guide.hash = '/dashboard/livetv/guide?type=schedulesdirect';
  await page.goto(guide.href);
  const editor = page.locator('#liveTvGuideProviderPage:visible');
  // The initial configuration read resets both inputs before it loads countries.
  await editor.locator('#selectCountry option[value="USA"]').waitFor({ state: 'attached' });
  await editor.locator('.txtUser').fill(account);
  await editor.locator('.txtPass').fill(secret);
  const id = await submit(editor.locator('.formLogin button[type="submit"]'), 'ValidateLogin');
  await editor.locator('#selectCountry').selectOption('USA');
  assert.equal(await editor.locator('#selectCountry option[value="OLD"]').count(), 0);
  assert.equal(await editor.locator('.txtPass').inputValue(), '');
  await editor.locator('.txtZipCode').fill('12345');
  await editor.locator('.txtZipCode').press('Tab');
  await editor.locator('#selectListing').selectOption({ label: 'Community' });
  assert.equal(await submit(editor.locator('.formListings button[type="submit"]'), 'ValidateListings'), id);
  await page.waitForURL(/#\/dashboard\/livetv(?:\?|$)/u);
  guide.hash += '&id=' + id;
  await page.goto(guide.href);
  await editor.locator('#selectListing option[value="LOCAL"]').waitFor({ state: 'attached' });
  assert.equal(await editor.locator('#selectListing').inputValue(), 'LOCAL');
  assert.equal(await editor.locator('.txtPass').inputValue(), '');
  assert.deepEqual(failures, []);
}, { signal: t.signal }));
