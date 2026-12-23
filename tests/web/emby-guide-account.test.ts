import assert from 'node:assert/strict';
import test from 'node:test';
import { embyWebInputs } from '../../tools/validation/emby-web-inputs.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { accountFixture } from './fixtures/live-tv/account.mts';

export const requiredValidationServices = ['browser', 'embyWeb', 'postgres'];
const discovery = declareFileTestResource('hdhomerun-discovery-65001');

test('hosted Emby Web activates the registered guide editor and saves an account and lineup', {
  timeout: 180000,
}, t => discovery.run(async () => {
  const { page, origin, serverId, username, password, account, secret, submit, read, failures } =
    await accountFixture(t, (await embyWebInputs()).runtime, true);
  await page.locator('.btnWelcomeNext').click();
  await page.locator('.btnSkipConnect').click();
  const host = page.locator('.txtServerHost:visible');
  const add = page.getByText('Add Server', { exact: true }).filter({ visible: true });
  await host.or(add).first().waitFor();
  if (!await host.count()) await add.click();
  await host.fill(origin + '/emby');
  await page.locator('.txtServerPort').fill('');
  await page.locator('.manualServerForm button[type="submit"]').click();
  const login = page.locator('form:visible:has(.txtUserName)');
  await login.locator('.txtUserName').fill(username);
  await login.locator('.txtPassword').fill(password);
  await login.locator('button[type="submit"]').click();
  await page.waitForURL(/#.*\/home(?:[?]|$)/u);

  const entries: { Id: string; SetupUrl: string }[] = await read('/emby/LiveTv/ListingProviders/Available?Country=USA');
  const provider = entries.find(item => item.Id === 'SchedulesDirect');
  assert.ok(provider);
  const url = new URL(page.url());
  url.hash = '!/' + provider.SetupUrl + '&country=USA&serverId=' + serverId;
  await page.goto(url.href);
  const editor = page.locator('.schedules-direct-setup:visible');
  const user = editor.locator('input[name="user"]:enabled');
  const pass = editor.locator('input[name="password"]:enabled');
  await user.fill(account);
  await pass.fill(secret);
  const id = await submit(editor.locator('.account button[type="submit"]'), 'ValidateLogin');
  const country = editor.locator('select[name="country"]:enabled');
  assert.equal(await country.inputValue(), 'USA');
  assert.equal(await country.locator('option[value="OLD"]').count(), 0);
  assert.equal(await user.inputValue(), '');
  assert.equal(await pass.inputValue(), '');
  const postal = editor.locator('input[name="postal"]');
  const search = editor.locator('.search button[type="submit"]');
  const lineup = editor.locator('select[name="lineup"]:enabled');
  await postal.fill('12345');
  await search.click();
  await lineup.selectOption({ label: 'Community' });
  await postal.fill('54321');
  assert.equal(await editor.locator('.lineups').isVisible(), false);
  await postal.fill('12345');
  await search.click();
  await lineup.selectOption({ label: 'Community' });
  assert.equal(await submit(editor.locator('.lineups button[type="submit"]'), 'ValidateListings'), id);
  await editor.getByText('Guide saved.', { exact: true }).waitFor();
  url.hash += '&id=' + id;
  await page.goto(url.href);
  await page.reload();
  assert.equal(await lineup.inputValue(), 'LOCAL');
  assert.equal(await postal.inputValue(), '12345');
  assert.equal(await user.inputValue(), '');
  assert.equal(await pass.inputValue(), '');
  assert.ok(!(await editor.innerText()).includes(account));
  assert.deepEqual(failures, []);
}, { signal: t.signal }));
