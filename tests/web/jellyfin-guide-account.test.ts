import assert from 'node:assert/strict';
import test from 'node:test';
import { jellyfinWebInputs } from '../../tools/validation/jellyfin-web-inputs.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { waitForDashboardQueryExpiry } from './fixtures/dashboard/administrator.mts';
import { accountFixture } from './fixtures/live-tv/account.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'postgres'];
const discovery = declareFileTestResource('hdhomerun-discovery-65001');

test('Jellyfin Web verifies a guide account and subscribes the same source to a postal lineup', {
  timeout: 180000,
}, t => discovery.run(async () => {
  const web = await jellyfinWebInputs();
  const { page, origin, username, password, account, secret, submit, failures } =
    await accountFixture(t, web.runtime);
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
  // The home shell becomes visible while the toolbar and home sections
  // still share a UserViews query. Leaving now cancels the section loader.
  await page.locator('#indexPage #button-createLibrary, #indexPage .homeSectionsContainer .verticalSection')
    .first().waitFor({ state: 'attached' });

  const guide = new URL(page.url());
  guide.hash = '/dashboard/livetv';
  await page.goto(guide.href);
  const dashboard = page.locator('#liveTvStatusPage:visible');
  await dashboard.getByRole('button', { name: 'Add Provider', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Schedules Direct', exact: true }).click();
  const editor = page.locator('#liveTvGuideProviderPage:visible');
  // The initial configuration read resets both inputs before it loads countries.
  const firstCountry = await editor.locator('#selectCountry option[value="USA"]').elementHandle();
  await editor.locator('.txtUser').fill(account);
  await editor.locator('.txtPass').fill(secret);
  // Login repopulates the editor and resets its country selection. Wait
  // for this second response before changing any of the new form values.
  const [id, countries] = await Promise.all([
    submit(editor.locator('.formLogin button[type="submit"]'), 'ValidateLogin'),
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === origin && /\/SchedulesDirect\/Countries$/iu.test(url.pathname) && response.request().method() === 'GET';
    }),
  ]);
  assert.equal(countries.status(), 200);
  await page.waitForFunction(option => !option.isConnected, firstCountry);
  await firstCountry.dispose();
  await editor.locator('.listingsSection').waitFor();
  await editor.locator('#selectCountry').selectOption('USA');
  assert.equal(await editor.locator('#selectCountry option[value="OLD"]').count(), 0);
  assert.equal(await editor.locator('.txtPass').inputValue(), '');
  await editor.locator('.txtZipCode').fill('12345');
  await editor.locator('.txtZipCode').press('Tab');
  await editor.locator('#selectListing').selectOption({ label: 'Community' });
  assert.equal(await submit(editor.locator('.formListings button[type="submit"]'), 'ValidateListings'), id);
  await page.waitForURL(/#\/dashboard\/livetv(?:\?|$)/u);
  // The dashboard persists the pre-edit query in IndexedDB across reloads.
  // Observe the actual network read once the client's freshness window ends.
  await dashboard.waitFor();
  t.diagnostic(JSON.stringify(await waitForDashboardQueryExpiry(web.root, t.signal)));
  const [readback] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === origin && /\/System\/Configuration\/livetv$/iu.test(url.pathname) && response.request().method() === 'GET';
    }),
    page.reload(),
  ]);
  assert.equal(readback.status(), 200);
  const providers = (await readback.json()).ListingProviders;
  assert.equal(providers.length, 1);
  assert.equal(providers[0].Id, id);
  assert.equal(providers[0].ListingsId, 'LOCAL');
  await dashboard.locator('a[href*="&id=' + id + '"]').filter({ hasText: 'LOCAL' }).click();
  await editor.locator('#selectListing option[value="LOCAL"]').waitFor({ state: 'attached' });
  assert.equal(await editor.locator('#selectListing').inputValue(), 'LOCAL');
  assert.equal(await editor.locator('.txtPass').inputValue(), '');
  assert.deepEqual(failures, []);
}, { signal: t.signal }));
